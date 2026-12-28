import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { basename, dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { commitChange } from '../../src/commit-change.ts'
import { runOrganize } from '../../src/gui/organize-run.ts'
import type { Scope } from '../../src/scope.ts'
import { ARCHIVE_DIR, HISTORY_DIR, INDEX_FILE, OP_JOURNAL_FILE } from '../../src/storage/paths.ts'
import { layerOf } from '../../src/storage/history.ts'
import { UNSORTED_TITLE, readIndex } from '../../src/topic-index.ts'
import { movedHome, type MovedHome } from '../helpers/moved-root.ts'
import { record } from '../helpers/record.ts'

// 记忆根换了位置，操作日志里被打断的行还要补得上：从新位置打开的进程和从老位置（指过来的链接）打开的进程共用一个操作日志，
// 行里的路径是同一种写法。真实装配出来的存储，写入中途退出在文件写调用上注入：某一次写调用做完之后，后面的一律不落盘。

const fault = vi.hoisted(() => ({ diesAfter: undefined as ((path: string) => boolean) | undefined, isDead: false }))
class Crash extends Error {}

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const writes = new Set(['appendFile', 'copyFile', 'cp', 'link', 'mkdir', 'rename', 'rm', 'rmdir', 'symlink', 'truncate', 'unlink', 'utimes', 'writeFile'])
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' && writes.has(key)
    ? async (...args: unknown[]) => {
        const run = () => (value as (...a: unknown[]) => Promise<unknown>)(...args)
        // 建锁库目录不算：在这里失败会被当成「写锁不可用」，那是另一条路
        if (key === 'mkdir' && /[\\/]\.state[\\/]lock$/.test(String(args[0]))) return run()
        if (fault.isDead) throw new Crash(`进程在 ${key} 之前退出`)
        const result = await run()
        if (fault.diesAfter?.(String(key === 'rename' || key === 'link' ? args[1] : args[0])) === true) fault.isDead = true
        return result
      }
    : value]))
})

const GLOBAL: Scope = { kind: 'global' }
const WS = '/projects/demo'
const PROJECT: Scope = { kind: 'workspace', workspacePath: WS }
const T0 = 1_700_000_000_000
const ID = 'mem_a'
type Core = ReturnType<MovedHome['open']>

let home: MovedHome
beforeEach(() => { home = movedHome() })
afterEach(async () => {
  revive()
  await home.remove()
})

function revive(): void {
  fault.diesAfter = undefined
  fault.isDead = false
}

/** 顶层目录里的一个记忆文件（不是索引、历史版本、归档）。 */
const isMemoryPath = (path: string) => path.endsWith('.md') && basename(path) !== INDEX_FILE
  && ![HISTORY_DIR, ARCHIVE_DIR].some(name => path.includes(name)) && !path.includes('_index')
/** 主题索引里的一个文件。 */
const isIndexPath = (path: string) => path.endsWith('.md') && path.includes('_index')

/** 做到第一次写成 after 说的文件为止，这个「进程」就没了。 */
async function interrupted(core: Core, after: (path: string) => boolean, run: () => Promise<unknown>): Promise<void> {
  fault.diesAfter = after
  await run().catch((err: unknown) => { if (!(err instanceof Crash)) throw err })
  expect(fault.isDead, '注入点走到了').toBe(true)
  revive()
  // 它的连接也断了；不跑清理，留在日志里的行不动
  await core.close()
}

/** 直接看操作日志库里存着的行。 */
function storedRows(): string[] {
  const db = new DatabaseSync(join(home.stateOf(home.newRoot), OP_JOURNAL_FILE))
  try {
    return (db.prepare('SELECT body FROM ops ORDER BY seq').all() as Array<{ body: string }>).map(r => r.body)
  } finally { db.close() }
}

/** 退回到「文件写好了、还没来得及在行上记一笔」的那一刻。 */
function forgetCommitted(): void {
  const db = new DatabaseSync(join(home.stateOf(home.newRoot), OP_JOURNAL_FILE))
  try {
    expect(db.prepare("UPDATE ops SET body = json_remove(body, '$.isCommitted') WHERE json_extract(body, '$.isCommitted') = 1").run().changes).toBe(1)
  } finally { db.close() }
}

const inJson = (path: string) => JSON.stringify(path).slice(1, -1)

const DIRECTIONS = [
  // 从老位置写到一半，数据搬到新位置，从新位置补
  { name: '搬之前写到一半，从新位置补做', writer: 'old', isLinkLeft: true },
  { name: '搬之前写到一半，老位置的链接也删了，从新位置补做', writer: 'old', isLinkLeft: false },
  { name: '从新位置写到一半，从老位置的链接补做', writer: 'new', isLinkLeft: true },
  { name: '从新位置写到一半，再从新位置补做', writer: 'new-again', isLinkLeft: false },
] as const
type Direction = (typeof DIRECTIONS)[number]

/** 写到一半的那个进程。 */
function openWriter(d: Direction): Core {
  if (d.writer !== 'old') home.linkOld()
  return home.open(d.writer === 'old' ? home.oldRoot : home.newRoot)
}

/** 换一个进程，进一次写入段触发补做。 */
async function recovered(d: Direction): Promise<Core> {
  if (!d.isLinkLeft) home.unlinkOld()
  const next = home.open(d.writer === 'new' ? home.oldRoot : home.newRoot)
  await next.store.writeSection(async () => {})
  return next
}

/** 写到一半之后的盘面：数据搬到新位置（如果还没搬），行里都是老位置的写法。 */
function settleRoots(d: Direction): void {
  if (d.writer === 'old') home.moveToNew()
  const rows = storedRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toContain(inJson(home.oldRoot))
  expect(rows[0]).not.toContain(inJson(home.newRoot))
}

const versionsOf = async (core: Core, scope: Scope) => (await core.store.history.list(layerOf((await core.store.locate(ID, scope))!), ID)).versions.map(v => v.record.content)
const indexText = async (core: Core, scope: Scope) => Object.values((await core.store.readIndex(scope))!.pages).join('\n')

describe.each(DIRECTIONS)('$name', (d) => {
  describe.each([['全局写入', GLOBAL], ['项目写入', PROJECT]] as const)('%s', (_label, scope) => {
    it.each([['已标提交', true], ['未标提交', false]] as const)('%s：历史版本和主题索引里的行都补上了', async (_mark, isMarked) => {
      const writer = openWriter(d)
      await writer.store.create(record({ id: ID, name: '部署方式', summary: '蓝绿发布', content: '第一版', ...(scope.kind === 'workspace' ? { scope: 'workspace', workspacePath: WS } : {}) }))
      await writer.store.maintain(scope)
      const target = (await writer.store.get(ID, scope))!
      await interrupted(writer, isMemoryPath, () => commitChange(
        { target, scope, kind: 'state-change', fields: { content: '第二版', summary: '滚动发布' }, by: 'main', sessionId: 's1', reason: '换了', at: T0 }, writer,
      ))
      settleRoots(d)
      if (!isMarked) forgetCommitted()

      const next = await recovered(d)
      expect((await next.store.get(ID, scope))?.content).toBe('第二版')
      expect(await versionsOf(next, scope)).toEqual(['第一版'])
      expect(await indexText(next, scope)).toContain('滚动发布')
      expect(await indexText(next, scope)).not.toContain('蓝绿发布')
      expect(storedRows()).toEqual([])
    })
  })

  it('搬到项目里、原来那份还没删就退出：原来那份删掉，历史版本和主题索引里的行都跟过去', async () => {
    const writer = openWriter(d)
    await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
    await writer.store.create(record({ id: 'mem_p', name: '旁观', scope: 'workspace', workspacePath: WS }))
    await writer.store.maintain(GLOBAL)
    await writer.store.maintain(PROJECT)
    await commitChange({ target: (await writer.store.get(ID, GLOBAL))!, scope: GLOBAL, kind: 'state-change', fields: { content: '第二版' }, by: 'main', sessionId: 's1', at: T0 }, writer)
    await interrupted(writer, isMemoryPath, () => writer.store.update({ id: ID, workspacePath: undefined }, r => ({ ...r, scope: 'workspace', workspacePath: WS }), GLOBAL))
    settleRoots(d)

    const next = await recovered(d)
    expect(await next.store.get(ID, GLOBAL)).toBeUndefined()
    expect(await versionsOf(next, PROJECT)).toEqual(['第一版'])
    expect(readIndex((await next.store.readIndex(GLOBAL))!).unsorted).toEqual([])
    expect(readIndex((await next.store.readIndex(PROJECT))!).unsorted).toContain(ID)
    expect(storedRows()).toEqual([])
  })

  it('彻底删除还没删文件就退出：不当成删成了，记忆、召回统计和主题索引里的行都在', async () => {
    const writer = openWriter(d)
    await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
    await writer.store.maintain(GLOBAL)
    const stats = { id: ID, recallCount: 3, lastRecalledAt: T0 }
    await writer.sidecar.recallStats.put(ID, stats)
    // 召回统计写完之后的第一次写调用就是删除自己的
    fault.isDead = true
    await expect(writer.store.hardDelete({ id: ID, workspacePath: undefined }, { at: GLOBAL })).rejects.toThrow(Crash)
    revive()
    await writer.close()
    settleRoots(d)

    const next = await recovered(d)
    expect((await next.store.get(ID, GLOBAL))?.content).toBe('第一版')
    expect(await next.sidecar.recallStats.get(ID)).toEqual(stats)
    expect(readIndex((await next.store.readIndex(GLOBAL))!).unsorted).toEqual([ID])
    expect(storedRows()).toEqual([])
  })

  it('彻底删除删掉文件就退出：召回统计和主题索引里的行都清掉', async () => {
    const writer = openWriter(d)
    await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
    await writer.store.maintain(GLOBAL)
    await writer.sidecar.recallStats.put(ID, { id: ID, recallCount: 3, lastRecalledAt: T0 })
    await interrupted(writer, isMemoryPath, () => writer.store.hardDelete({ id: ID, workspacePath: undefined }, { at: GLOBAL }))
    settleRoots(d)

    const next = await recovered(d)
    expect(await next.sidecar.recallStats.get(ID)).toBeUndefined()
    expect(readIndex((await next.store.readIndex(GLOBAL))!).unsorted).toEqual([])
    expect(storedRows()).toEqual([])
  })

  it('整理主题索引写到一半：归好主题、回执确认了；主题说明里提到记忆目录的字样一个字都没换', async () => {
    const writer = openWriter(d)
    await writer.store.create(record({ id: ID, name: '发版步骤' }))
    const about = `记忆在 ~/.dsh/memories、${join(home.newRoot, 'global')} 和 ${join(home.oldRoot, 'global')} 下。`
    const answer = JSON.stringify({ operations: [{ op: 'assign', memoryIds: [ID], from: UNSORTED_TITLE, to: '发版', about }] })
    await writer.store.maintain(GLOBAL)
    let isAsked = false
    await interrupted(writer, path => isAsked && isIndexPath(path), () => runOrganize(
      { scope: GLOBAL, llm: { model: 'stub', complete: async () => { isAsked = true; return answer } } },
      { store: writer.store, decisions: writer.decisions, checkups: writer.checkups, interval: () => () => {}, maxTopics: 30, now: () => T0, log: { info() {}, warn() {}, error() {} } },
    ))
    if (d.writer === 'old') home.moveToNew()
    const [row, ...rest] = storedRows()
    expect(rest).toEqual([])
    const { target, steps } = JSON.parse(row!) as { target: { dir: string }; steps: Array<{ kind: string; dir?: string; plan?: { about?: string } }> }
    expect(target.dir).toBe(join(home.oldRoot, 'global'))
    expect(steps[0]).toMatchObject({ kind: 'index-plan', dir: join(home.oldRoot, 'global'), plan: { about } })

    const next = await recovered(d)
    const { topics } = readIndex((await next.store.readIndex(GLOBAL))!)
    expect(topics.map(t => [t.name, t.about, t.memberIds])).toEqual([['发版', about, [ID]]])
    const [run] = (await next.decisions.listSettled()).map(e => e.indexRun)
    expect(run!.receipts).toHaveLength(1)
    expect(run!.receipts[0]!.isConfirmed).toBe(true)
    expect(storedRows()).toEqual([])
  })

  it('撤销主题改名写到一半：补做后名字换回原来的', async () => {
    const writer = openWriter(d)
    await writer.store.create(record({ id: ID, name: '发版步骤' }))
    await writer.store.maintain(GLOBAL)
    const opts = { maxTopics: 30 }
    await writer.store.applyIndexOp(GLOBAL, { kind: 'assign', memoryIds: [ID], from: UNSORTED_TITLE, to: '发版' }, opts)
    const renamed = await writer.store.applyIndexOp(GLOBAL, { kind: 'rename', topic: '发版', name: '上线' }, opts)
    if (renamed.kind !== 'applied') throw new Error(renamed.kind)
    await interrupted(writer, isIndexPath, () => writer.store.undoIndexPlan(GLOBAL, renamed.plan))
    settleRoots(d)
    expect(storedRows()[0]).toContain('index-write')

    const next = await recovered(d)
    expect(readIndex((await next.store.readIndex(GLOBAL))!).topics.map(t => [t.name, t.memberIds])).toEqual([['发版', [ID]]])
    expect(storedRows()).toEqual([])
  })
})

it('记忆根是自定义的路径：行里照原样存', async () => {
  const root = join(home.home, 'custom')
  const writer = home.open(root)
  await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
  await interrupted(writer, isMemoryPath, async () => commitChange({ target: (await writer.store.get(ID, GLOBAL))!, scope: GLOBAL, kind: 'state-change', fields: { content: '第二版' }, by: 'main', sessionId: 's1', at: T0 }, writer))
  const db = new DatabaseSync(join(home.stateOf(root), OP_JOURNAL_FILE))
  const { body } = db.prepare('SELECT body FROM ops').get() as { body: string }
  db.close()
  expect((JSON.parse(body) as { target: { dir: string } }).target.dir).toBe(join(root, 'global'))
})

it('记忆根写成相对路径、末尾带斜杠，指的是新位置：行里的写法一样，自己也补得上', async () => {
  home.linkOld()
  const root = `${relative(process.cwd(), home.newRoot)}/`
  const writer = home.open(root)
  await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
  const target = (await writer.store.get(ID, GLOBAL))!
  expect(dirname((await writer.store.locate(ID, GLOBAL))!.filePath)).not.toBe(join(home.newRoot, 'global'))
  await interrupted(writer, isMemoryPath, () => commitChange({ target, scope: GLOBAL, kind: 'state-change', fields: { content: '第二版' }, by: 'main', sessionId: 's1', at: T0 }, writer))
  const db = new DatabaseSync(join(home.stateOf(home.newRoot), OP_JOURNAL_FILE))
  const { body } = db.prepare('SELECT body FROM ops').get() as { body: string }
  db.close()
  expect((JSON.parse(body) as { target: { dir: string } }).target.dir).toBe(join(home.oldRoot, 'global'))
  const next = home.open(root)
  await next.store.writeSection(async () => {})
  expect(await versionsOf(next, GLOBAL)).toEqual(['第一版'])
})
