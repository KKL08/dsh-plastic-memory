import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readdir, readFile, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import { commitChange } from '../../src/commit-change.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES } from '../../src/gui/contract.ts'
import { locateRoots } from '../../src/hosts/dsh/relocation.ts'
import type { Scope } from '../../src/scope.ts'
import { layerOf } from '../../src/storage/history.ts'
import { writeFormatVersion } from '../../src/storage/root-contract.ts'
import { createCrossProcessLock } from '../../src/storage/root-lock.ts'
import { writePointerCandidate } from '../../src/storage/user-pointer.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
import { canRenameDirInUse } from '../helpers/platform.ts'
import { registerPluginCleanup, sidecarAt } from '../helpers/plugin-host.ts'
import { record } from '../helpers/record.ts'
import { openRelease022Storage } from '../helpers/release-022.ts'
import { boot, exists, expectMovedIn, markerAt, relocationHome, rememberAt, treeOf, useOnce, withPlugin, type Booted, type RelocationHome } from '../helpers/relocation-world.ts'
import { fakeWorkspaceHost } from '../helpers/workspace-host.ts'
import { writeFaults } from '../helpers/write-faults.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))

// 老用户的记忆库从 ~/.dsh 下（O 和 S）搬到用户目录下（N 和 T）：什么时候搬、搬完是什么样、断在半路怎么接着做。
// 盘上的东西由真实的插件写出来；中断和失败在写盘的调用上注入，别的进程用另一把真实的锁、另一个装上的插件代替。

registerPluginCleanup()

let w: RelocationHome
beforeEach(async () => { w = await relocationHome() })
afterEach(() => {
  revive()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const text = '周末去海边看日出'
const otherText = '下周去山里拍星空'
const GLOBAL: Scope = { kind: 'global' }
const MARKER = '.state/relocation.json'
const quiet = { info() {}, warn() {}, error() {} }

const pointerFile = () => join(w.userDir, 'pointer.json')
const candidateFile = () => join(w.userDir, 'candidates/dsh.json')
const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown
const pair = (memoryRoot: string, localStateDir: string) => ({ memoryRoot, localStateDir })
const errno = (code: string) => Object.assign(new Error(`${code}: 用例注入的`), { code })
/** 只定位置（要搬就搬），不装配：盘上只有搬家自己动过的东西。 */
const locate = () => locateRoots('', quiet)
const without = (tree: Record<string, string>, ...paths: string[]) => Object.fromEntries(Object.entries(tree).filter(([path]) => !paths.includes(path)))
const strays = () => readdir(join(w.userDir, 'stray')).catch(() => [] as string[])

/** 从 at 说的那次写盘起，后面的一律不落盘：那个进程没了。建锁目录不算，在那里失败是另一条路（锁用不了）。 */
function dieBefore(at: (op: string, path: string, from: string | undefined) => boolean) {
  let isDead = false
  writeFaults.before = (op, path, from) => {
    if (op === 'mkdir' && basename(path) === 'lock') return
    isDead ||= at(op, path, from)
    if (isDead) throw errno('EIO')
  }
  return () => isDead
}
function revive() {
  writeFaults.before = undefined
  writeFaults.devOf = undefined
}

/** 等锁的退避不真的等。 */
function skipWaits() {
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => setImmediate(fn)) as never)
}

/** 另一个进程占着 root 的写锁，跑完 work 才放。 */
const whileLocked = <T>(root: string, work: () => Promise<T>) => createCrossProcessLock({ root, log: quiet }).run(work)

/** 搬完了：两个真实目录在新位置，老位置是两个链接，指针和标记都是新的一对。 */
const expectMoved = () => expectMovedIn(w)

/** 缺省启动，读得到那条、能接着记。 */
let launches = 0
const expectUsable = (id: string) => withPlugin({}, async t => {
  expect(await t.search('海边')).toMatchObject([{ id, content: text }])
  await t.remember(`第 ${++launches} 次启动记的`)
})

/** 直接打开一对目录的核心装配：造操作日志里写到一半的行、核对补做的结果。 */
async function withCore<T>(memoryRoot: string, localStateDir: string, work: (core: ReturnType<typeof assembleCore>) => Promise<T>): Promise<T> {
  const inputs = coreInputs(w.home)
  const core = assembleCore({ ...inputs, environment: { ...inputs.environment, memoryRoot, localStateDir } })
  try {
    return await work(core)
  } finally {
    for (const { run } of [...core.cleanups].reverse()) await run()
  }
}

/** 在老位置改一条全局记忆，文件写好之后进程就没了：历史版本还没留，操作日志里剩一行待补做。 */
async function leavePendingRow() {
  await withCore(w.O, w.S, async core => {
    await core.store.create(record({ id: 'mem_pending', name: '部署方式', content: '第一版' }))
    const target = (await core.store.get('mem_pending', GLOBAL))!
    let isWritten = false
    const isDead = dieBefore((op, path) => {
      if (isWritten) return true
      isWritten = (op === 'rename' || op === 'link') && dirname(path) === join(w.O, 'global') && path.endsWith('.md') && basename(path) !== 'MEMORY.md'
      return false
    })
    await commitChange({ target, scope: GLOBAL, kind: 'state-change', fields: { content: '第二版' }, by: 'main', sessionId: 's1', reason: '换了', at: Date.now() }, core).catch(() => {})
    expect(isDead(), '走到了注入点').toBe(true)
    revive()
  })
  expect(rowsIn(w.S)).toBe(1)
}
function rowsIn(stateDir: string): number {
  const db = new DatabaseSync(join(stateDir, 'op-journal.sqlite'))
  try {
    return (db.prepare('SELECT count(*) AS n FROM ops').get() as { n: number }).n
  } finally { db.close() }
}
/** 那一行真的补做了：改之前的那一版留进了历史，行也销了。 */
async function expectReplayed() {
  await withCore(w.N, w.T, async core => {
    await core.store.writeSection(async () => {})
    const { versions } = await core.store.history.list(layerOf((await core.store.locate('mem_pending', GLOBAL))!), 'mem_pending')
    expect(versions.map(v => v.record.content)).toEqual(['第一版'])
    expect((await core.store.get('mem_pending', GLOBAL))?.content).toBe('第二版')
  })
  expect(rowsIn(w.T)).toBe(0)
}

describe('不能搬的时候照旧用老位置', () => {
  /** 没搬：老位置原样、照常能读能写，新位置什么都没建，日志里有一行为什么。 */
  async function expectKept(reason: string, { isRootLink = false } = {}) {
    const id = await rememberAt(w.O, text)
    const before = await treeOf(w.O)
    const reasons: string[] = []
    expect(await locateRoots('', { ...quiet, info: message => { reasons.push(message) } })).toEqual(pair(w.O, w.S))
    expect(reasons).toEqual([expect.stringMatching(/没有搬到新位置/)])
    expect(reasons[0]).toContain(reason)
    expect(without(await treeOf(w.O), '.state/lock', '.state/lock/write-lock.sqlite')).toEqual(without(before, '.state/lock', '.state/lock/write-lock.sqlite'))
    await withPlugin({}, async t => {
      // 同一种原因，这个进程里再启动不重复记
      expect(t.logs.filter(line => line.includes('没有搬到新位置'))).toEqual([])
      expect(await t.search('海边')).toMatchObject([{ id, content: text }])
      await t.remember(otherText)
      expect(await t.search('星空')).toHaveLength(1)
    })
    expect((await lstat(w.O)).isSymbolicLink()).toBe(isRootLink)
    expect(await exists(w.N)).toBe(false)
  }

  it('~/.dsh 是接到别处的链接', async () => {
    const dotfiles = join(w.home, 'dotfiles/dsh')
    await mkdir(dotfiles, { recursive: true })
    await symlink(dotfiles, join(w.home, '.dsh'), 'junction')
    await expectKept('上级目录是链接')
    expect((await lstat(join(w.home, '.dsh'))).isSymbolicLink()).toBe(true)
  })

  it('全局层里有一个相对路径的文件链接', async () => {
    const outside = join(w.home, '笔记.md')
    await writeFile(outside, '接过来的笔记')
    await mkdir(join(w.O, 'global'), { recursive: true })
    await symlink('../../../笔记.md', join(w.O, 'global/笔记.txt'))
    await expectKept('里面有链接')
    expect(await readFile(join(w.O, 'global/笔记.txt'), 'utf8')).toBe('接过来的笔记')
  })

  it('本机状态目录是接到别处的链接', async () => {
    const elsewhere = join(w.home, '别处/state')
    await mkdir(elsewhere, { recursive: true })
    await mkdir(dirname(w.S), { recursive: true })
    await symlink(elsewhere, w.S, 'junction')
    await expectKept('本机状态目录')
    expect(await readlink(w.S)).toBe(elsewhere)
    expect(await exists(join(elsewhere, 'op-journal.sqlite'))).toBe(true)
  })

  it('老位置和用户目录不在同一个盘', async () => {
    writeFaults.devOf = path => (path === w.userDir ? -1 : undefined)
    await expectKept('同一个盘')
  })

  it.each([
    ['老记忆根', () => dirname(w.O)],
    ['老本机状态目录', () => dirname(w.S)],
  ])('%s旁边建不了链接（那个盘不支持）', async (_label, dir) => {
    writeFaults.before = (op, path) => { if (op === 'symlink' && dirname(path) === dir()) throw errno('ENOTSUP') }
    await expectKept(`${dir()} 里建不了链接（ENOTSUP）`)
    expect(await exists(w.T)).toBe(false)
    expect((await lstat(w.S)).isDirectory()).toBe(true)
  })

  it('建不了链接，操作日志里有一行待补做：0.2.2 接着从老位置写，历史版本照样补上', async () => {
    await leavePendingRow()
    writeFaults.before = op => { if (op === 'symlink') throw errno('ENOTSUP') }
    expect(await locate()).toEqual(pair(w.O, w.S))
    const warnings: string[] = []
    const old = await openRelease022Storage(w.O, warnings)
    await old.store.create(record({ id: 'mem_old', name: '旧版本新记的', content: '从老位置写的' }))
    old.close()
    expect(warnings).toEqual([])
    revive()
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectReplayed()
  })

  it('试建的链接用完就删；删不掉的记一行，照样搬', async () => {
    const id = await rememberAt(w.O, text)
    const trials = async () => (await readdir(join(w.home, '.dsh'))).filter(name => name.startsWith('.'))
    writeFaults.before = (op, path) => { if (['unlink', 'rmdir'].includes(op) && dirname(path) === dirname(w.O)) throw errno('EACCES') }
    const warnings: string[] = []
    expect(await locateRoots('', { ...quiet, warn: message => { warnings.push(message) } })).toEqual(pair(w.N, w.T))
    const [left, ...rest] = await trials()
    expect(rest).toEqual([])
    expect(warnings).toEqual([expect.stringContaining(join(w.home, '.dsh', left!))])
    await expectMoved()
    await expectUsable(id)
  })

  it('新位置的本机状态目录已经在：不知道是哪一份记忆的，它也不动', async () => {
    await mkdir(w.T, { recursive: true })
    await writeFile(join(w.T, '留下的'), '以前的')
    await expectKept(w.T)
    expect(await treeOf(w.T)).toEqual({ 留下的: expect.any(String) })
  })

  it('有对话在跑', async () => {
    await sidecarAt(w.O).activity.put('proc_other', { id: 'proc_other', at: Date.now(), workspaces: { '/work/app': { isRunning: true, lastActiveAt: Date.now() } } })
    await expectKept('还有对话在跑')
  })

  it('活动表读不全：按有对话在跑算', async () => {
    await mkdir(join(w.O, '.state/activity'), { recursive: true })
    await writeFile(join(w.O, '.state/activity/坏的.json'), '{ 坏的')
    await expectKept('还有对话在跑')
  })

  it.each([
    ['用户目录', () => w.userDir],
    ['老记忆根', () => w.O],
  ])('%s的锁库坏了、锁不住：不当成拿到了', async (_label, root) => {
    await mkdir(join(root(), '.state/lock'), { recursive: true })
    await writeFile(join(root(), '.state/lock/write-lock.sqlite'), '不是数据库'.repeat(200))
    await expectKept('锁用不了')
  })

  it.each([
    ['用户目录', () => w.userDir],
    ['老记忆根', () => w.O],
  ])('%s的锁一直被别的进程占着：等到上限就用老位置', async (_label, root) => {
    const id = await rememberAt(w.O, text)
    await whileLocked(root(), async () => {
      skipWaits()
      expect(await locate()).toEqual(pair(w.O, w.S))
    })
    vi.restoreAllMocks()
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await exists(w.N)).toBe(false)
    await withPlugin({ memoryRoot: w.O }, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
  })

  it('等锁的时候条件变了：以拿到锁之后看到的为准', async () => {
    await rememberAt(w.O, text)
    let located!: ReturnType<typeof locate>
    await whileLocked(w.O, async () => {
      const isWaiting = new Promise<void>(resolve => {
        writeFaults.before = (op, path) => { if (op === 'mkdir' && path === join(w.O, '.state/lock')) resolve() }
      })
      located = locate()
      await isWaiting
      await mkdir(w.T)
    })
    expect(await located).toEqual(pair(w.O, w.S))
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await exists(w.N)).toBe(false)
  })

  it('等锁的时候记忆库被更新的版本升了格式：不搬，不启动，盘上不动', async () => {
    await rememberAt(w.O, text)
    let located!: Promise<unknown>
    await whileLocked(w.O, async () => {
      const isWaiting = new Promise<void>(resolve => {
        writeFaults.before = (op, path) => { if (op === 'mkdir' && path === join(w.O, '.state/lock')) resolve() }
      })
      located = locate().then(() => undefined, (err: unknown) => err)
      await isWaiting
      await writeFormatVersion(w.O, { version: 1, read: 2, write: 2 })
    })
    expect(await located).toBeInstanceOf(Error)
    expect(await exists(join(w.O, '.state/relocation.json'))).toBe(false)
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await exists(w.N)).toBe(false)
  })

  it('改名改不成：两处都原样，用老位置，照常能写', async () => {
    const id = await rememberAt(w.O, text)
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    writeFaults.before = (op, path) => { if (op === 'rename' && path === w.N) throw errno('EPERM') }
    expect(await locate()).toEqual(pair(w.O, w.S))
    expect(without(await treeOf(w.O), MARKER)).toEqual(root)
    expect(await treeOf(w.S)).toEqual(state)
    expect(await exists(w.N)).toBe(false)
    expect(await exists(w.T)).toBe(false)
    await withPlugin({}, async t => {
      expect(await t.search('海边')).toMatchObject([{ id }])
      await t.remember(otherText)
      await t.sync()
      // 标记还在老位置里，说明没有搬：指针照常写老的一对
      expect(await readJson(pointerFile())).toMatchObject(pair(w.O, w.S))
    })
    // 下次启动改得成了，照样搬
    revive()
    await expectUsable(id)
    await expectMoved()
  })
})

describe('搬', () => {
  const semantic = { search: { semantic: { enabled: true, baseUrl: 'https://embed.test', model: 'test' } } }

  /** 检索（带关联的、只按意思相近的）、关联、出处各问一遍。 */
  async function ask(t: Booted, id: string) {
    const [memories, dialogue] = [await t.call('memory_search', { query: '海边 长焦' }), await t.call('memory_search', { source: 'dialogue', query: '原话' })]
    return { memories, dialogue, source: await t.call('memory_source', { memoryId: id }), other: await t.readOther() }
  }

  /** 每样都用过的记忆库：记忆、历史、关联、改前快照、归档、不回看、工作区对照、搁置记录、对话记录、向量、派生索引、体检记录。 */
  async function fullLibrary() {
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body)) as { input: string[] }
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [3, 4] })) })
    })
    const host = fakeWorkspaceHost('0.4.0')
    host.createWorkspace(join(w.home, 'work'))
    const services = { workspaceRegistry: host.ctx.get('workspaceRegistry'), environments: host.ctx.get('environments') }
    const t = await boot({ memoryRoot: w.O, ...semantic }, { services })
    const id = await t.remember(text)
    const saved = await t.call('memory_save', {
      action: 'create', scope: 'workspace', type: 'knowledge', name: '带什么相机', summary: '带相机', content: '看日出那天带长焦', sourceMode: 'user-explicit', premises: [id],
    }) as { record: { id: string } }
    const changed = await t.remember('发布走蓝绿')
    expect(await t.call('memory_save', { action: 'update', id: changed, change: 'state-change', name: '发布方式', type: 'knowledge', content: '发布走滚动', summary: '滚动发布', sourceMode: 'user-explicit' })).toMatchObject({ kind: 'updated' })
    await t.call('memory_forget', { ids: [await t.remember('用不着的一条')], reason: '不要了' })
    await mkdir(join(w.O, 'global'), { recursive: true })
    await writeFile(join(w.O, 'global/broken.md'), '---\nname: [\n---\n正文\n')
    expect(await t.command({ cmd: 'refresh-views' })).toMatchObject({ ok: true })
    const { items } = await readJson(join(w.O, GUI_VIEW_DIR, GUI_VIEW_FILES.pending)) as { items: { kind: string; filePath: string; error: string }[] }
    const { filePath, error } = items.find(item => item.kind === 'unreadable-file')!
    expect(await t.command({ cmd: 'hold-unreadable', layer: GLOBAL, filePath, error })).toMatchObject({ ok: true })
    expect(await t.readOther()).toMatchObject({ kind: 'ok' })
    await t.freeze()
    await t.sync()
    await t.dispose()
    // 换一个进程再问：同一场对话里给过全文的原话，第二次不再给
    const answers = await withPlugin({ memoryRoot: w.O, ...semantic }, next => ask(next, id))
    await withCore(w.O, w.S, core => core.checkups.recordOrganized(GLOBAL, 1234))
    return { id, relatedId: saved.record.id, changed, answers }
  }

  it('每样都用过的记忆库：文件一个字节都没变，老位置是两个链接；检索、出处、关联、撤销、体检记录照旧', async () => {
    const { id, relatedId, changed, answers } = await fullLibrary()
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    // 夹具里的确样样都有
    for (const part of [/\.history[\\/].*\.md$/, /\.archive[\\/].*\.md$/, /^\.state[\\/]snapshots[\\/]/, /^\.state[\\/]workspace-bindings[\\/]/, /^\.state[\\/]pending-holds[\\/]/, /^\.state[\\/]checkups[\\/]/, /_index[\\/]/]) {
      expect(Object.keys(root).filter(path => part.test(path)), String(part)).not.toEqual([])
    }
    expect(Object.keys(state)).toEqual(expect.arrayContaining(['op-journal.sqlite', 'derived-index.sqlite', 'dialogue-records.sqlite', expect.stringMatching(/vector/)]))

    expect(await locate()).toEqual(pair(w.N, w.T))
    expect(without(await treeOf(w.N), MARKER)).toEqual(root)
    expect(await treeOf(w.T)).toEqual(state)
    await expectMoved()
    expect(await strays()).toEqual([])

    await withPlugin(semantic, async t => {
      // 除了路径，和搬之前答的一样
      const inJson = (path: string) => JSON.stringify(path).slice(1, -1)
      const asBefore = JSON.parse(JSON.stringify(answers).replaceAll(inJson(w.O), inJson(w.N))) as typeof answers
      const now = await ask(t, id)
      expect(JSON.parse(JSON.stringify(now))).toEqual(asBefore)
      expect((now.memories as { hits: object[] }).hits).toEqual(expect.arrayContaining([
        expect.objectContaining({ id, content: text }), expect.objectContaining({ id: relatedId }), expect.objectContaining({ id: changed, basis: 'semantic' }),
      ]))
      expect(now.source).toMatchObject({ kind: 'ok' })
      expect(now.other).toMatchObject({ kind: 'ok' })
      const undoable = (await sidecarAt(w.N).pending.list()).map(([, d]) => d).find(d => JSON.stringify(d).includes(changed))!
      expect(await t.command({ cmd: 'undo', decisionId: undoable.id })).toMatchObject({ ok: true })
      expect((await t.search('发布')).find(hit => hit.id === changed)).toMatchObject({ content: '发布走蓝绿' })
    })
    await withCore(w.N, w.T, async core => {
      expect(await core.checkups.list()).toMatchObject([expect.objectContaining({ organizedAt: 1234 })])
      expect((await core.store.indexedLinksTo(id, { kind: 'workspace', workspacePath: await realpath(join(w.home, 'work')) }))).toMatchObject({ refs: [{ sourceId: relatedId, kind: 'premise' }], isComplete: true })
    })
  })

  it('搬成了记一行，带新老两个位置；老位置的路径照样打得开同一份', async () => {
    const id = await rememberAt(w.O, text)
    await withPlugin({}, async t => {
      expect(t.logs.filter(line => line.startsWith('info') && line.includes('搬到了新位置') && line.includes(w.O) && line.includes(w.N))).toHaveLength(1)
      const added = await t.remember(otherText)
      await withPlugin({ memoryRoot: w.O }, async old => {
        expect(await old.search('海边')).toMatchObject([{ id }])
        expect(await old.search('星空')).toMatchObject([{ id: added }])
      })
    })
    await expectMoved()
    // 搬完之后再启动：不再搬，也不再记
    await withPlugin({}, async t => { expect(t.logs.filter(line => line.includes(w.O))).toEqual([]) })
  })

  it('改名和建链接挨着，中间没有别的写盘，也不让出去', async () => {
    await rememberAt(w.O, text)
    const writes: string[] = []
    writeFaults.before = (op, path) => {
      writes.push(`${op} ${path}`)
      if (op === 'rename' && [w.N, w.T].includes(path)) queueMicrotask(() => { writes.push('让出去了') })
    }
    await locate()
    expect(writes[writes.indexOf(`rename ${w.N}`) + 1]).toBe(`symlink ${w.O}`)
    expect(writes[writes.indexOf(`rename ${w.T}`) + 1]).toBe(`symlink ${w.S}`)
  })

  it('老记忆根里有一份以前没搬完的标记（用户把新位置的那份挪了回来）：换成这次的，本机状态照常搬', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    await writeFile(join(w.O, MARKER), JSON.stringify({ version: 1, from: pair(w.O, w.S), to: pair(w.N, w.T), startedAt: 1, stateMovedAt: 2 }))
    expect(await locate()).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    expect(await strays()).toEqual([])
    expect((await markerAt(w.N)).startedAt).toBeGreaterThan(1)
    await expectMoved()
    await expectUsable(id)
  })

  it('改名的时候拿着记忆根的写锁：别的进程写不进去', async () => {
    await rememberAt(w.O, text)
    const isLocked = (root: string) => {
      const db = new DatabaseSync(join(root, '.state/lock/write-lock.sqlite'))
      try {
        db.exec('BEGIN IMMEDIATE')
        return false
      } catch { return true } finally { db.close() }
    }
    const seen: boolean[] = []
    writeFaults.before = (op, path) => {
      // 里面有库开着就改不了名的系统上，记忆根改名时锁已经放开，由打开的文件挡住别的进程
      if (op === 'rename' && path === w.N && canRenameDirInUse) seen.push(isLocked(w.O))
      if (op === 'rename' && path === w.T) seen.push(isLocked(w.N))
    }
    await locate()
    await expectMoved()
    expect(seen).toEqual(canRenameDirInUse ? [true, true] : [true])
  })

  it('没有本机状态目录的：新位置建一个空的，老位置照样留链接', async () => {
    const id = await rememberAt(w.O, text)
    await rm(dirname(w.S), { recursive: true })
    expect(await locate()).toEqual(pair(w.N, w.T))
    expect(await readdir(w.T)).toEqual([])
    await expectMoved()
    await expectUsable(id)
  })

  it('在跑的对话超过三分钟没有心跳：那个进程当作没了，照常搬', async () => {
    await rememberAt(w.O, text)
    const at = Date.now() - 4 * 60_000
    await sidecarAt(w.O).activity.put('proc_gone', { id: 'proc_gone', at, workspaces: { '/work/app': { isRunning: true, lastActiveAt: at } } })
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
  })

  describe('路径指针', () => {
    const custom = () => ({ version: 1, memoryRoot: join(w.home, '另一份'), localStateDir: join(w.home, '另一份状态'), writtenBy: 'dsh' })
    async function seedPointer(value: object | string | undefined) {
      await rememberAt(w.O, text)
      await rm(pointerFile(), { force: true })
      if (value !== undefined) await writeFile(pointerFile(), typeof value === 'string' ? value : JSON.stringify(value))
    }

    it.each([
      ['老的一对', () => ({ version: 1, ...pair(w.O, w.S), writtenBy: 'dsh', 以后的字段: 1 })],
      ['新记忆根配老的本机状态目录', () => ({ version: 1, ...pair(w.N, w.S), writtenBy: 'dsh', 以后的字段: 1 })],
    ])('指着%s：换成新的一对，不认识的字段留着', async (_label, value) => {
      await seedPointer(value())
      await locate()
      expect(await readJson(pointerFile())).toEqual({ version: 1, ...pair(w.N, w.T), writtenBy: 'dsh', 以后的字段: 1 })
    })

    it('没有指针：补上新的一对', async () => {
      await seedPointer(undefined)
      await locate()
      expect(await readJson(pointerFile())).toEqual({ version: 1, ...pair(w.N, w.T), writtenBy: 'dsh' })
    })

    it.each([
      ['指着别的记忆根', () => JSON.stringify(custom())],
      ['读不出', () => '{ 坏的'],
    ])('%s：一个字节都不动', async (_label, value) => {
      await seedPointer(value())
      await locate()
      expect(await readFile(pointerFile(), 'utf8')).toBe(value())
    })

    it('看的时候没有、写的时候别的 Profile 抢先建了：留它那一份', async () => {
      await seedPointer(undefined)
      let raced = 0
      writeFaults.before = (op, path) => {
        if (op !== 'link' || path !== pointerFile() || raced++ > 0) return
        writeFileSync(pointerFile(), JSON.stringify(custom()))
      }
      await locate()
      expect(raced).toBe(1)
      expect(await readFile(pointerFile(), 'utf8')).toBe(JSON.stringify(custom()))
      expect(await markerAt(w.N)).toMatchObject({ completedAt: expect.any(Number) })
    })

    it.each([
      ['老的一对', () => pair(w.O, w.S), false],
      ['新记忆根配老的本机状态目录', () => pair(w.N, w.S), false],
      ['新的一对', () => pair(w.N, w.T), false],
      ['别的记忆根', () => custom(), true],
    ])('候选是%s', async (_label, value, isKept) => {
      await rememberAt(w.O, text)
      await writePointerCandidate('dsh', { version: 1, ...value() })
      await locate()
      expect(await exists(candidateFile())).toBe(isKept)
    })
  })
})

describe('几个进程', () => {
  it('同时启动：一个搬，另一个等它搬完用新位置', async () => {
    const id = await rememberAt(w.O, text)
    let lockTries = 0
    let release!: () => void
    const isWaiting = new Promise<void>(resolve => { release = resolve })
    writeFaults.before = (op, path) => {
      // 先到的停在写标记之前，等到另一个来要过搬家锁
      if (op === 'mkdir' && path === join(w.userDir, '.state/lock') && ++lockTries >= 3) release()
      return op === 'writeFile' && path.includes('relocation.json') && !path.startsWith(w.N) ? isWaiting : undefined
    }
    const both = await Promise.all([boot(), boot()])
    expect(both.flatMap(t => t.logs).filter(line => line.includes('搬到了新位置'))).toHaveLength(1)
    for (const t of both) expect(await t.search('海边')).toMatchObject([{ id }])
    for (const t of both) await t.dispose()
    await expectMoved()
    expect(await strays()).toEqual([])
  })

  it('等搬家锁的时候别的进程搬到一半，锁一直等不到：不启动，没有另建一份本机状态', async () => {
    await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    await whileLocked(w.userDir, async () => {
      skipWaits()
      let tries = 0
      writeFaults.before = (op, path) => {
        if (op !== 'mkdir' || path !== join(w.userDir, '.state/lock') || ++tries !== 3) return
        writeFaults.before = undefined
        writeFileSync(join(w.O, MARKER), JSON.stringify({ version: 1, from: pair(w.O, w.S), to: pair(w.N, w.T), startedAt: 1 }))
        renameSync(w.O, w.N)
        symlinkSync(w.N, w.O, 'junction')
      }
      await expect(boot()).rejects.toThrow('只做了一半')
      expect(tries).toBe(3)
    })
    expect(await exists(w.T)).toBe(false)
    expect(await treeOf(w.S)).toEqual(state)
  })

  it('等搬家锁的时候，正在搬的进程改了名、没来得及建链接就没了：接着做完，不会自己把老位置重建出来', async () => {
    const id = await rememberAt(w.O, text)
    let located!: ReturnType<typeof locate>
    await whileLocked(w.userDir, async () => {
      const isWaiting = new Promise<void>(resolve => {
        writeFaults.before = (op, path) => { if (op === 'mkdir' && path === join(w.userDir, '.state/lock')) resolve() }
      })
      located = locate()
      await isWaiting
      revive()
      writeFileSync(join(w.O, MARKER), JSON.stringify({ version: 1, from: pair(w.O, w.S), to: pair(w.N, w.T), startedAt: 1 }))
      renameSync(w.O, w.N)
    })
    expect(await located).toEqual(pair(w.N, w.T))
    await expectMoved()
    expect(await strays()).toEqual([])
    await expectUsable(id)
  })

  it('没重启的旧进程留下的指针候选：用新位置的进程启动后删掉，别的候选不动', async () => {
    await rememberAt(w.O, text)
    await locate()
    await useOnce({ memoryRoot: w.O })
    expect(await readJson(candidateFile())).toMatchObject(pair(w.O, w.S))
    await useOnce()
    expect(await exists(candidateFile())).toBe(false)
    const custom = join(w.home, '另一份')
    await useOnce({ memoryRoot: custom })
    const candidate = await readFile(candidateFile(), 'utf8')
    expect(JSON.parse(candidate)).toMatchObject({ memoryRoot: custom })
    await useOnce()
    expect(await readFile(candidateFile(), 'utf8')).toBe(candidate)
    expect(await readJson(pointerFile())).toMatchObject(pair(w.N, w.T))
  })

  it('指针不在时，旧进程留下的候选照样删', async () => {
    await rememberAt(w.O, text)
    await locate()
    await useOnce({ memoryRoot: w.O })
    await rm(pointerFile())
    await useOnce()
    expect(await exists(candidateFile())).toBe(false)
    expect(await readJson(pointerFile())).toMatchObject(pair(w.N, w.T))
  })

  it('老位置是另一份独立的记忆：它的候选留着', async () => {
    await withPlugin({}, t => t.remember(text))
    await useOnce()
    await rememberAt(w.O, otherText)
    expect(await readJson(candidateFile())).toMatchObject(pair(w.O, w.S))
    await useOnce()
    expect(await readJson(candidateFile())).toMatchObject(pair(w.O, w.S))
  })
})

/** 搬家的写盘，按先后。每一项是「在它之前断掉」。 */
const steps: [string, (op: string, path: string, from: string | undefined) => boolean][] = [
  ['写标记', (op, path) => op === 'writeFile' && path.includes('relocation.json')],
  ['记忆根改名', (op, path) => op === 'rename' && path === w.N],
  ['记忆根改了名、建链接', (op, path) => op === 'symlink' && path === w.O],
  ['本机状态目录改名', (op, path) => op === 'rename' && path === w.T],
  ['本机状态目录改了名、建链接', (op, path) => op === 'symlink' && path === w.S],
  ['本机状态目录建了链接、记下搬过', (op, path) => op === 'writeFile' && path.startsWith(join(w.N, MARKER))],
  ['换指针', (op, path) => op === 'writeFile' && path.includes('pointer.json')],
  ['删候选', (op, path) => op === 'rm' && path === candidateFile()],
  ['标记写完成', (op, path) => op === 'writeFile' && path.startsWith(join(w.N, MARKER)) && readFileSync(join(w.N, MARKER), 'utf8').includes('stateMovedAt')],
]

/** 从哪里断掉：在某一项之前。 */
async function interruptBefore(step: string) {
  const isDead = dieBefore(steps.find(([name]) => name === step)![1])
  await locateRoots('', quiet).catch(() => {})
  expect(isDead(), '走到了注入点').toBe(true)
  revive()
}

describe('搬到一半进程没了', () => {
  it.each(steps.map(([name]) => name))('断在「%s」之前：下次启动做完，和一次做完一样', async step => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    await writePointerCandidate('dsh', { version: 1, ...pair(w.O, w.S) })
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    await interruptBefore(step)
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
    expect(without(await treeOf(w.N), MARKER)).toEqual(root)
    expect(await treeOf(w.T)).toEqual(state)
    expect(await exists(candidateFile())).toBe(false)
    expect(await strays()).toEqual([])
    await expectReplayed()
    await expectUsable(id)
  })

  it.each(['记忆根改了名、建链接', '本机状态目录改名'])('本来就没有本机状态目录，断在「%s」之前：做完后新的在、老位置是链接', async step => {
    const id = await rememberAt(w.O, text)
    await rm(w.S, { recursive: true })
    const isDead = dieBefore(step === '本机状态目录改名' ? (op, path) => op === 'mkdir' && path === w.T : steps[2]![1])
    await locate()
    expect(isDead()).toBe(true)
    revive()
    expect(await exists(w.T)).toBe(false)
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
    await expectUsable(id)
  })

  it('之后用户删掉了整个 ~/.dsh：两个链接连上级目录一起补上', async () => {
    const id = await rememberAt(w.O, text)
    await interruptBefore('换指针')
    await rm(join(w.home, '.dsh'), { recursive: true })
    await locate()
    await expectMoved()
    await expectUsable(id)
  })

  it('配置里明写新位置的先启动：同样接着做完', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    await interruptBefore('记忆根改了名、建链接')
    expect(await locateRoots(w.N, quiet)).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    await expectMoved()
    await expectUsable(id)
  })

  describe.each([
    ['搬家锁', () => w.userDir],
    ['新位置的写锁', () => w.N],
  ])('别的进程一直占着%s', (_label, root) => {
    it.each([
      ['缺省', () => ({})],
      ['配置里明写新位置', () => ({ memoryRoot: w.N })],
    ])('%s：不启动，两个本机状态目录都没动；放开之后做完', async (_case, raw) => {
      const id = await rememberAt(w.O, text)
      await interruptBefore('记忆根改了名、建链接')
      const state = await treeOf(w.S)
      await whileLocked(root(), async () => {
        skipWaits()
        await expect(boot(raw())).rejects.toThrow(w.N)
      })
      vi.restoreAllMocks()
      expect(await exists(w.T)).toBe(false)
      expect(await exists(w.O)).toBe(false)
      expect(await treeOf(w.S)).toEqual(state)
      await expectUsable(id)
      await expectMoved()
    })
  })

  it('新位置的锁库坏了、锁不住：不启动', async () => {
    await rememberAt(w.O, text)
    await interruptBefore('记忆根改了名、建链接')
    await writeFile(join(w.N, '.state/lock/write-lock.sqlite'), '不是数据库'.repeat(200))
    await expect(boot()).rejects.toThrow('锁用不了')
    expect(await exists(w.T)).toBe(false)
    expect((await lstat(w.S)).isDirectory()).toBe(true)
  })
})

describe('记忆根搬了，后面有一步做不成', () => {
  /** 每次写到这个位置都失败。 */
  const failAt = ([op, path]: readonly [string, string]) => {
    writeFaults.before = (o, p) => { if (o === op && p === path) throw errno('EACCES') }
  }

  it.each([
    ['本机状态目录改名', (): readonly [string, string] => ['rename', w.T], () => w.S],
    ['老记忆根的链接', (): readonly [string, string] => ['symlink', w.O], () => w.S],
    ['老本机状态目录的链接', (): readonly [string, string] => ['symlink', w.S], () => w.T],
  ])('%s：标记没写完成，本机状态只有原来那一份；下次启动做完，待补做的操作补上了', async (_label, fault, stateDir) => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    const state = await treeOf(w.S)
    failAt(fault())
    expect(await locate()).toEqual(pair(w.N, stateDir()))
    expect(await markerAt(w.N)).not.toHaveProperty('completedAt')
    expect(await exists(stateDir() === w.S ? w.T : w.S)).toBe(false)
    expect(await treeOf(stateDir())).toEqual(state)

    revive()
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
    expect(await strays()).toEqual([])
    await expectReplayed()
    await expectUsable(id)
  })

  // 它开着老的本机状态目录里的库，那个目录能不能改名看系统
  it.skipIf(!canRenameDirInUse)('用着新记忆根和老本机状态的进程：照常能用，例行同步不写指针；别的进程做完之后，它也不把这一对写出去', async () => {
    const id = await rememberAt(w.O, text)
    await rm(pointerFile())
    failAt(['rename', w.T])
    const t = await boot()
    expect(await t.search('海边')).toMatchObject([{ id }])
    await t.remember(otherText)
    await t.sync()
    expect(await exists(pointerFile())).toBe(false)
    expect(await exists(candidateFile())).toBe(false)
    expect(await exists(w.T)).toBe(false)

    revive()
    await locate()
    await expectMoved()
    await t.sync()
    expect(await readJson(pointerFile())).toMatchObject(pair(w.N, w.T))
    expect(await exists(candidateFile())).toBe(false)
    await t.dispose()
  })

  it('搬到一半时例行同步不写指针和候选；别的进程做完之后，它的下一拍照常看一遍', async () => {
    await rememberAt(w.O, text)
    await rm(pointerFile())
    failAt(['symlink', w.S])
    const t = await boot()
    await t.sync()
    expect(await exists(pointerFile())).toBe(false)
    expect(await exists(candidateFile())).toBe(false)
    revive()
    await locate()
    await rm(pointerFile())
    await t.sync()
    expect(await readJson(pointerFile())).toMatchObject(pair(w.N, w.T))
    expect(await exists(candidateFile())).toBe(false)
  })

  it('搬到一半时经老位置打开的进程：也不写指针和候选', async () => {
    await rememberAt(w.O, text)
    await rm(pointerFile())
    failAt(['symlink', w.S])
    await locate()
    await useOnce({ memoryRoot: w.O })
    expect(await exists(pointerFile())).toBe(false)
    expect(await exists(candidateFile())).toBe(false)
    revive()
    await locate()
    expect(await readJson(pointerFile())).toMatchObject(pair(w.N, w.T))
  })
})

describe('改名之后老位置又被旧进程重建出来', () => {
  /** 断在记忆根改名之后、建链接之前。 */
  async function rootMovedOnly() {
    const id = await rememberAt(w.O, text)
    await interruptBefore('记忆根改了名、建链接')
    return id
  }

  it('里面没有用户的东西：挪到一边，建成链接，本机状态是原来那一份', async () => {
    const id = await rootMovedOnly()
    await useOnce({ memoryRoot: w.O })
    expect(await exists(join(w.O, 'global/MEMORY.md'))).toBe(true)
    const rebuilt = await treeOf(w.O)
    await withPlugin({}, async t => {
      expect(t.logs.filter(line => line.includes('stray'))).toHaveLength(1)
      expect(await t.search('海边')).toMatchObject([{ id }])
    })
    await expectMoved()
    const [stray, ...rest] = await strays()
    expect(rest).toEqual([])
    expect(stray).toMatch(/-memories$/)
    expect(await treeOf(join(w.userDir, 'stray', stray!))).toEqual(rebuilt)
  })

  it('正好在改名和建链接之间：同一次启动就处理完，不重复拿锁', async () => {
    const id = await rememberAt(w.O, text)
    let rebuilt = 0
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.O || rebuilt++ > 0) return
      mkdirSync(join(w.O, '.state/lock'), { recursive: true })
    }
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
    expect(await strays()).toEqual([expect.stringMatching(/-memories$/)])
    await expectUsable(id)
  })

  it('挪走的那一刻有对话被标成「不回看」（这一步不拿写锁）：放回去，两份各用各的', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    let rebuilt = 0
    writeFaults.before = (op, path, from) => {
      if (op === 'symlink' && path === w.O && rebuilt++ === 0) mkdirSync(w.O)
      if (op === 'rename' && from === w.O && path !== w.N) {
        mkdirSync(join(w.O, '.state/no-review'), { recursive: true })
        writeFileSync(join(w.O, '.state/no-review/一场对话.json'), '{}')
      }
    }
    expect(await locate()).toEqual(pair(w.N, w.T))
    revive()
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await readdir(join(w.O, '.state/no-review'))).toEqual(['一场对话.json'])
    expect(await treeOf(w.S)).toEqual(state)
    expect(await strays()).toEqual([])
    await expectUsable(id)
  })

  it('正好在本机状态目录改名和建链接之间：重建出来的挪到一边', async () => {
    const id = await rememberAt(w.O, text)
    const state = await treeOf(w.S)
    let rebuilt = 0
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.S || rebuilt++ > 0) return
      mkdirSync(w.S)
      writeFileSync(join(w.S, '重建的'), '')
    }
    expect(await locate()).toEqual(pair(w.N, w.T))
    expect(await treeOf(w.T)).toEqual(state)
    await expectMoved()
    const [stray] = await strays()
    expect(await readdir(join(w.userDir, 'stray', stray!))).toEqual(['重建的'])
    await expectUsable(id)
  })

  /** 搬过来的那一份接着用：原来的内容和待补做的行都在，指针、标记、链接齐全。 */
  async function expectStateKept(id: string) {
    expect(await locate()).toEqual(pair(w.N, w.T))
    await expectMoved()
    await expectReplayed()
    await expectUsable(id)
  }

  it('本机状态目录改名那一刻被重建，又断在记下搬过之前，旧进程接着跑：用搬过来的，重建的挪到一边', async () => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    let rebuilt = 0
    const isDead = dieBefore((op, path) => {
      if (op === 'symlink' && path === w.S && rebuilt++ === 0) {
        mkdirSync(w.S)
        writeFileSync(join(w.S, '重建的'), '')
      }
      return op === 'writeFile' && path.startsWith(join(w.N, MARKER))
    })
    await locate()
    expect(isDead()).toBe(true)
    revive()
    expect(await markerAt(w.N)).not.toHaveProperty('stateMovedAt')
    await useOnce({ memoryRoot: w.O })
    await expectStateKept(id)
    const [stray, ...rest] = await strays()
    expect(rest).toEqual([])
    expect(await readdir(join(w.userDir, 'stray', stray!))).toEqual(['重建的'])
  })

  it('本机状态目录搬好了，标记写不进去，旧进程接着跑：下次启动用搬过来的，补上标记', async () => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    let failed = 0
    writeFaults.before = (op, path) => {
      if (op === 'writeFile' && path.startsWith(join(w.N, MARKER)) && failed++ === 0) throw errno('ENOSPC')
    }
    expect(await locate()).toEqual(pair(w.N, w.T))
    expect(failed).toBe(1)
    revive()
    expect(await markerAt(w.N)).not.toHaveProperty('stateMovedAt')
    await useOnce({ memoryRoot: w.O })
    await expectStateKept(id)
    expect(await strays()).toEqual([])
  })

  it('记下搬过之后断掉，老位置的链接又被删了、旧进程重建了一个：挪到一边', async () => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    await interruptBefore('换指针')
    expect(await markerAt(w.N)).toMatchObject({ stateMovedAt: expect.any(Number) })
    await rm(w.S)
    await useOnce({ memoryRoot: w.O })
    expect((await lstat(w.S)).isDirectory()).toBe(true)
    await expectStateKept(id)
    expect(await strays()).toEqual([expect.stringContaining(basename(w.S))])
  })

  it.each([
    ['有记忆', () => rememberAt(w.O, otherText)],
    ['只有「不回看」的会话', () => withPlugin({ memoryRoot: w.O }, t => t.markNoReview())],
    ['有一条记忆，它的项目目录里没有标记文件', async () => {
      await rememberAt(w.O, otherText)
      const project = (await readdir(w.O)).find(name => name.startsWith('work-'))!
      await rm(join(w.O, project, '.workspace'))
    }],
  ])('里面%s：两个老目录都不动，新位置用新的本机状态目录；再启动也不挪', async (_label, arrange) => {
    const id = await rootMovedOnly()
    await arrange()
    const [root, state] = [await treeOf(w.O), await treeOf(w.S)]
    await withPlugin({}, async t => {
      expect(t.logs.filter(line => line.startsWith('warn') && line.includes(w.O) && line.includes(w.N))).toHaveLength(1)
      expect(await t.search('海边')).toMatchObject([{ id }])
      expect(await t.search('星空')).toEqual([])
    })
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    expect(await markerAt(w.N)).toMatchObject({ completedAt: expect.any(Number) })
    for (let i = 0; i < 2; i++) {
      expect(await treeOf(w.O)).toEqual(root)
      expect(await treeOf(w.S)).toEqual(state)
      expect((await lstat(w.O)).isDirectory()).toBe(true)
      expect((await lstat(w.S)).isDirectory()).toBe(true)
      expect(await strays()).toEqual([])
      await expectUsable(id)
    }
  })

  it('变成了指向别处的链接：不动它，用新位置', async () => {
    const id = await rootMovedOnly()
    const elsewhere = join(w.home, '别处')
    await mkdir(elsewhere)
    await symlink(elsewhere, w.O, 'junction')
    const state = await treeOf(w.S)
    await expectUsable(id)
    expect(await readlink(w.O)).toBe(elsewhere)
    expect(await treeOf(w.S)).toEqual(state)
    expect(await markerAt(w.N)).toMatchObject({ completedAt: expect.any(Number) })
  })

  it('重建出来的那个，锁被旧进程占着：不启动，哪一处都不动', async () => {
    const id = await rootMovedOnly()
    await useOnce({ memoryRoot: w.O })
    const state = await treeOf(w.S)
    await whileLocked(w.O, async () => {
      skipWaits()
      await expect(boot()).rejects.toThrow(w.O)
    })
    vi.restoreAllMocks()
    expect((await lstat(w.O)).isDirectory()).toBe(true)
    expect(await treeOf(w.S)).toEqual(state)
    expect(await exists(w.T)).toBe(false)
    expect(await strays()).toEqual([])
    await expectUsable(id)
    await expectMoved()
  })

  it.each([
    ['有', true],
    ['没有', false],
  ])('改名的那一刻被重建、锁也被占着（%s本机状态目录）：这次不启动，不去用没定下来的一对', async (_label, hasState) => {
    const id = await rememberAt(w.O, text)
    if (!hasState) await rm(w.S, { recursive: true })
    let held: DatabaseSync | undefined
    writeFaults.before = (op, path) => {
      if (op !== 'symlink' || path !== w.O || held !== undefined) return
      mkdirSync(join(w.O, '.state/lock'), { recursive: true })
      held = new DatabaseSync(join(w.O, '.state/lock/write-lock.sqlite'))
      held.exec('BEGIN IMMEDIATE')
    }
    skipWaits()
    await expect(boot()).rejects.toThrow(w.O)
    held!.close()
    revive()
    vi.restoreAllMocks()
    expect(await exists(w.T)).toBe(false)
    expect(await exists(w.S)).toBe(hasState)
    await expectUsable(id)
    await expectMoved()
  })
})

describe('记忆根搬了、本机状态目录还没搬时，别的进程先把新的本机状态目录建了出来', () => {
  /** 配置里明写新位置的进程，在新记忆根出现之前就装配好了：它写登记清单之前会建这个目录。 */
  const intrude = () => {
    mkdirSync(w.T)
    writeFileSync(join(w.T, '别的进程写的.json'), '{}')
  }

  it.each([
    ['同一次启动里', async () => {
      let times = 0
      writeFaults.before = (op, path) => { if (op === 'symlink' && path === w.O && times++ === 0) intrude() }
    }],
    ['断在半路之后', async () => {
      await interruptBefore('本机状态目录改名')
      intrude()
    }],
  ])('%s：挪到一边的是它，原来那一份搬过来，待补做的操作补上了', async (_label, arrange) => {
    const id = await rememberAt(w.O, text)
    await leavePendingRow()
    const state = await treeOf(w.S)
    await arrange()
    expect(await locate()).toEqual(pair(w.N, w.T))
    revive()
    expect(await treeOf(w.T)).toEqual(state)
    await expectMoved()
    const [stray, ...rest] = await strays()
    expect(rest).toEqual([])
    expect(stray).toMatch(/-state$/)
    expect(await readdir(join(w.userDir, 'stray', stray!))).toEqual(['别的进程写的.json'])
    await expectReplayed()
    await expectUsable(id)
  })

  it('本来就没有老的本机状态目录：用它，不挪', async () => {
    const id = await rememberAt(w.O, text)
    await rm(w.S, { recursive: true })
    writeFaults.before = (op, path) => { if (op === 'symlink' && path === w.O) intrude() }
    expect(await locate()).toEqual(pair(w.N, w.T))
    revive()
    expect(await readdir(w.T)).toEqual(['别的进程写的.json'])
    await expectMoved()
    expect(await strays()).toEqual([])
    await expectUsable(id)
  })
})

describe('搬完之后', () => {
  async function moved() {
    const id = await rememberAt(w.O, text)
    await locate()
    return id
  }

  it('用户删掉整个 ~/.dsh：删的是链接，重启后记忆都在', async () => {
    const id = await moved()
    await rm(join(w.home, '.dsh'), { recursive: true })
    await expectUsable(id)
    expect((await lstat(w.T)).isDirectory()).toBe(true)
  })

  it('用户删掉用户目录：在新位置重新建，照常能写，老位置的链接恢复可用', async () => {
    await moved()
    await rm(w.userDir, { recursive: true })
    const id = await withPlugin({}, async t => {
      expect(await t.search('海边')).toEqual([])
      return t.remember(text)
    })
    expect(await exists(join(w.T, 'op-journal.sqlite'))).toBe(true)
    await withPlugin({ memoryRoot: w.O }, async t => { expect(await t.search('海边')).toMatchObject([{ id }]) })
    await expectUsable(id)
  })
})

it('两个 Profile，一个缺省、一个明写老位置，两处各有记忆：各用各的，互不相干', async () => {
  const id = await withPlugin({}, t => t.remember(text))
  const oldId = await rememberAt(w.O, otherText)
  const [mine, theirs] = [await boot(), await boot({ memoryRoot: w.O })]
  const [added, theirAdded] = [await mine.remember('缺省的这份记的苹果'), await theirs.remember('明写的那份记的香蕉')]
  expect(await mine.search('苹果')).toMatchObject([{ id: added }])
  expect(await mine.search('海边')).toMatchObject([{ id }])
  expect(await mine.search('香蕉')).toEqual([])
  expect(await theirs.search('香蕉')).toMatchObject([{ id: theirAdded }])
  expect(await theirs.search('星空')).toMatchObject([{ id: oldId }])
  expect(await theirs.search('苹果')).toEqual([])
  await mine.dispose()
  await theirs.dispose()
  for (const dir of [w.O, w.S, w.N, w.T]) expect((await lstat(dir)).isDirectory()).toBe(true)
  expect(await strays()).toEqual([])
})
