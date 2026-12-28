import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { libraryViewSchema } from '../../src/gui/contract.ts'
import { premiseDigest } from '../../src/links.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { premiseBlockOf } from '../../src/tools/undo-premise.ts'
import { err, env, ok, root } from '../helpers/gui-command-env.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 有记忆把现在这一版记成了依据，撤销要挡住。派生库说有这么一条依赖方，它的文件此刻读不出：不能当成不再依赖而放行。
// 走界面命令，真实目录、真实派生库。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const G = { kind: 'global' } as const
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  await clearReadFaults()
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

/** mem_x 改过一次，之后 mem_y 把新版记成依据；撤销那次修改时 mem_y 按 state 说的坏掉或删掉。 */
async function undone(state: 'readable' | 'corrupt' | 'no-content' | 'removed', other?: 'top-file' | 'archived-file') {
  const dir = await mkdtemp(join(tmpdir(), 'pm-undo-premise-'))
  const index = new DerivedIndex({ path: join(dir, 'derived-index.sqlite'), log: quiet })
  cleanups.push(async () => {
    index.close()
    await rm(dir, { recursive: true, force: true })
  })
  const e = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index }) })
  await e.store.create(record({ id: 'mem_x', name: '包管理', content: '项目用 npm。' }))
  ok(await e.run({ cmd: 'refresh-views' }))
  const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_x')!
  const { decisionId } = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: { updatedAt: card.updatedAt, digest: card.digest! }, content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
  const digest = premiseDigest((await e.store.get('mem_x', G))!)
  await e.store.create(record({ id: 'mem_y', name: '依赖它的决定', premises: [{ id: 'mem_x', digest }] }))
  if (other !== undefined) await e.store.create(record({ id: 'mem_z', name: '不相干的', ...(other === 'top-file' ? {} : { status: 'deleted' as const, deletedAt: 1 }) }))
  await e.store.indexedLinksTo('mem_x', G)   // 这一层核对过一遍，以后只查索引
  const path = (await e.store.locate('mem_y', G))!.filePath
  const fault = state === 'corrupt' ? await corruptFile(path, s => s.replace(/^type: .*$/m, 'type: [')) : state === 'no-content' ? failRead(path, Infinity) : undefined
  if (state === 'removed') await rm(path)
  const bystander = other === undefined ? undefined : (await e.store.locate('mem_z', G))!.filePath
  const otherFault = bystander === undefined ? undefined : failRead(bystander, Infinity)
  const { refs, isComplete } = await e.store.indexedLinksTo('mem_x', G)
  const isLocated = (await e.store.locate('mem_y', G)) !== undefined
  const result = await e.run({ cmd: 'undo', decisionId: decisionId! })
  await fault?.restore()
  await otherFault?.restore()
  return { result, isComplete, sources: refs.map(r => r.sourceId), isLocated, content: (await e.store.get('mem_x', G))!.content }
}

it('依赖方读得出时挡住', async () => {
  expect(await undone('readable')).toMatchObject({ result: { ok: false, undoBlock: { reason: 'premise' } }, content: '项目用 pnpm。' })
})

it('依赖方的文件确实删掉了：索引里还列着它，照样放行', async () => {
  expect(await undone('removed')).toMatchObject({ result: { ok: true }, sources: ['mem_y'], content: '项目用 npm。' })
})

describe('依赖方的文件确实删掉了，同一层又有不相干的读不出', () => {
  it('在用的那一层有个文件连内容都读不出，可能就是它：挡住', async () => {
    expect(await undone('removed', 'top-file')).toMatchObject({ result: { ok: false, undoBlock: { reason: 'unreadable' } }, isComplete: true, sources: ['mem_y'], content: '项目用 pnpm。' })
  })

  it('只有最近删除里的一个文件读不出，不会是在用的依赖方：照样放行', async () => {
    expect(await undone('removed', 'archived-file')).toMatchObject({ result: { ok: true }, isComplete: true, sources: ['mem_y'], content: '项目用 npm。' })
  })
})

describe.each([
  ['解析不了', 'corrupt'],
  ['连内容都读不出', 'no-content'],
] as const)('依赖方的文件%s', (_what, state) => {
  it('前提：反向查询读得全、列着这个依赖方，按 id 定位不到它', async () => {
    expect(await undone(state)).toMatchObject({ isComplete: true, sources: ['mem_y'], isLocated: false })
  })

  it('撤销没做，内容还是改过的那一版', async () => {
    expect((await undone(state)).content).toBe('项目用 pnpm。')
  })
})

/** 反向查询读不全（没接派生库，逐个文件读）：改过 mem_x 之后，at 说的那份文件坏掉，再撤销。返回失败结果和坏掉的那个文件。 */
async function blockedBy(other: NonNullable<Parameters<typeof record>[0]>) {
  const e = env()
  await e.store.create(record({ id: 'mem_x', name: '包管理', content: '项目用 npm。' }))
  await e.store.create(record({ id: 'mem_other', ...other }))
  ok(await e.run({ cmd: 'refresh-views' }))
  const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_x')!
  const { decisionId } = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: { updatedAt: card.updatedAt, digest: card.digest! }, content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
  const path = (await e.store.locate('mem_other', other.workspacePath === undefined ? G : { kind: 'workspace', workspacePath: other.workspacePath }))!.filePath
  await corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))
  return { body: err(await e.run({ cmd: 'undo', decisionId: decisionId! })), path }
}

describe('查依赖方时碰到解析不了的文件，说明里只给它所在的目录', () => {
  it('文件名来自记忆名：说明和挡住的位置都不带它', async () => {
    const { body, path } = await blockedBy({ name: '王小明的体检结果' })
    expect(path).toContain('王小明的体检结果')
    expect(body).toMatchObject({ code: 'stale', undoBlock: { memoryId: 'mem_x', reason: 'unreadable', path: dirname(path) } })
    expect(body.detail).toContain(`（${dirname(path)}）`)
    expect(JSON.stringify(body)).not.toContain('王小明')
  })

  it('目录名里有密钥：遮掉再给', async () => {
    const { body, path } = await blockedBy({ name: '别的项目里的', scope: 'workspace', workspacePath: `/tmp/${FAKE_SECRET.github}` })
    expect(path).toContain(FAKE_SECRET.github)
    expect(body.undoBlock?.path).toContain(SECRET_MASK)
    expect(JSON.stringify(body)).not.toContain(FAKE_SECRET.github)
  })
})

describe('依赖方在项目里，项目目录的标记读不出', () => {
  const WS = '/work/dependent'
  const IN_WS = { kind: 'workspace', workspacePath: WS } as const

  /** 全局的 mem_x 改过一次，项目里的 mem_y 把新版记成依据；项目目录是自己起名的链接，或插件建的真实目录。 */
  async function scene(kind: 'link' | 'directory') {
    const dir = await mkdtemp(join(tmpdir(), 'pm-undo-premise-'))
    const index = new DerivedIndex({ path: join(dir, 'derived-index.sqlite'), log: quiet })
    cleanups.push(async () => {
      index.close()
      await rm(dir, { recursive: true, force: true })
    })
    const e = env({ table: new FileTable({ root, stats: new InMemoryKvTable<RecallStats>(), log: quiet, index }) })
    await e.store.create(record({ id: 'mem_x', name: '包管理', content: '项目用 npm。' }))
    const before = (await e.store.get('mem_x', G))!
    ok(await e.run({ cmd: 'refresh-views' }))
    const card = libraryViewSchema.parse(await e.readView('library')).layers.flatMap(l => l.items).find(m => m.id === 'mem_x')!
    const { decisionId } = ok(await e.run({ cmd: 'edit-memory', memoryId: 'mem_x', layer: G, base: { updatedAt: card.updatedAt, digest: card.digest! }, content: '项目用 pnpm。', name: '包管理', summary: '用 pnpm', tags: [] }))
    const now = (await e.store.get('mem_x', G))!
    await e.store.create(record({ id: 'mem_y', name: '依赖它的决定', scope: 'workspace', workspacePath: WS, premises: [{ id: 'mem_x', digest: premiseDigest(now) }] }))
    const own = (await e.store.locate('mem_y', IN_WS))!.dir
    const project = kind === 'link' ? await linkProjectOutside(root, join(dir, 'volume'), WS, 'my-project') : own
    await e.store.indexedLinksTo('mem_x', G)
    return { e, project, check: () => premiseBlockOf(e.store, now, before), undo: () => e.run({ cmd: 'undo', decisionId: decisionId! }), content: async () => (await e.store.get('mem_x', G))!.content }
  }

  // 一次检查里认这个项目：反向查询列目录、读标记，还原依赖方的作用域时再列一次，最后按 id 定位
  it.each([
    ['自己起名的链接', 'link', 1], ['自己起名的链接', 'link', 2], ['自己起名的链接', 'link', 3], ['自己起名的链接', 'link', 4],
    ['插件建的目录', 'directory', 1], ['插件建的目录', 'directory', 2], ['插件建的目录', 'directory', 3], ['插件建的目录', 'directory', 4],
  ] as const)('%s（%s）：只有第 %i 次读标记失败，照样挡住', async (_what, kind, nth) => {
    const { project, check } = await scene(kind)
    expect(await check()).toMatchObject({ reason: 'premise', dependentCount: 1 })
    let fault: FailingRead | undefined
    const marker = join(project, WORKSPACE_MARKER)
    breakMidway({ read: marker, nth }, () => (fault = failRead(marker)))
    expect(await check()).toMatchObject({ memoryId: 'mem_x', reason: expect.stringMatching(/^(premise|unreadable)$/) })
    expect(fault?.failed).toBe(1)
  })

  it('还原依赖方的作用域时才读不出：说读不出，指出是哪个目录', async () => {
    const { project, check } = await scene('directory')
    const marker = join(project, WORKSPACE_MARKER)
    breakMidway({ read: marker, nth: 3 }, () => failRead(marker))
    expect(await check()).toEqual({ reason: 'unreadable', memoryId: 'mem_x', dir: project })
  })

  it('链接一直断着：撤销没做，指出是哪个目录；接好之后照常说有依赖方', async () => {
    const { project, undo, content } = await scene('link')
    const fault = await breakDirectory(project)
    expect(err(await undo())).toMatchObject({ code: 'stale', undoBlock: { reason: 'unreadable', path: project } })
    expect(await content()).toBe('项目用 pnpm。')
    await fault.restore()
    expect(err(await undo())).toMatchObject({ undoBlock: { reason: 'premise' } })
  })

  it('链接删掉了、根下又有不相干的坏链接：照样放行', async () => {
    const { project, undo, content } = await scene('link')
    await rm(project)
    await symlink(join(root, 'nowhere'), join(root, 'stray'))
    ok(await undo())
    expect(await content()).toBe('项目用 npm。')
  })
})
