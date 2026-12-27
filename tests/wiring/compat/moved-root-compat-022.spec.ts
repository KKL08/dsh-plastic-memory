import { lstat, mkdir, readlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { isNewItem, newItemIndex } from '../../../client/checkup/seen.ts'
import { commitChange } from '../../../src/commit-change.ts'
import { pendingItemKey, type PendingItem } from '../../../src/gui/contract.ts'
import { runOrganize } from '../../../src/gui/organize-run.ts'
import { collectGlobalViews } from '../../../src/gui/view-writer.ts'
import { checkupResults } from '../../../src/gui/views.ts'
import { locateRoots } from '../../../src/hosts/dsh/relocation.ts'
import { premiseDigest } from '../../../src/links.ts'
import type { MemoryRecord } from '../../../src/record-schema.ts'
import type { Scope } from '../../../src/scope.ts'
import { layerOf } from '../../../src/storage/history.ts'
import { ARCHIVE_DIR, DERIVED_INDEX_FILE, HISTORY_DIR, INDEX_FILE, OP_JOURNAL_FILE, workspaceDirName } from '../../../src/storage/paths.ts'
import { createCrossProcessLock } from '../../../src/storage/root-lock.ts'
import { UNSORTED_TITLE, readIndex } from '../../../src/topic-index.ts'
import { premiseBlockOf } from '../../../src/tools/undo-premise.ts'
import { movedHome, type MovedHome } from '../../helpers/moved-root.ts'
import { canRenameDirInUse } from '../../helpers/platform.ts'
import { record } from '../../helpers/record.ts'
import { loadRelease022PendingContract, openRelease022Storage, type StorageRelease } from '../../helpers/release-022.ts'
import { installWriteFaults, writeFaults } from '../../helpers/write-faults.ts'

// 记忆库搬到新位置之后，0.2.2 从老位置（指过来的链接）打开的是同一份：它和从新位置打开的这个版本读到同样的记忆、用同一把写锁，
// 一边写到一半留下的行另一边补得上，一边记下的链接、搁置和条目身份另一边认得。0.2.2 那一侧全是发布包自己的代码。

const GLOBAL: Scope = { kind: 'global' }
const WS = '/projects/demo'
const PROJECT: Scope = { kind: 'workspace', workspacePath: WS }
const ID = 'mem_x'
const T0 = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {} }

let home: MovedHome
let opened: StorageRelease[]
let oldWarnings: string[]
let uninstall: () => void
beforeAll(() => { uninstall = installWriteFaults() })
afterAll(() => { uninstall() })
beforeEach(() => {
  home = movedHome()
  opened = []
  oldWarnings = []
})
afterEach(async () => {
  writeFaults.before = undefined
  for (const release of opened.splice(0)) release.close()
  await home.remove()
  expect(oldWarnings).toEqual([])
})

/** 0.2.2 的一个进程，记忆根是它自己的缺省位置。 */
async function openOld(): Promise<StorageRelease> {
  const release = await openRelease022Storage(home.oldRoot, oldWarnings)
  opened.push(release)
  return release
}

/** 这个版本的一个进程，记忆根是新位置。 */
async function openNew(): Promise<StorageRelease> {
  const core = home.open(home.newRoot)
  const { store, sidecar, snapshots, decisions, checkups, holds, scanCache: cache, ignores, registry } = core
  return {
    store, sidecar, snapshots, decisions, checkups, holds,
    commitChange, runOrganize, premiseBlockOf, pendingItemKey, checkupResults, createCrossProcessLock,
    pendingView: async () => (await collectGlobalViews({ store, decisions, cache, ignores, holds, registry, memoryRoot: home.newRoot, log: quiet })).pending,
    close: () => { void core.close() },
  }
}

const inProject = { scope: 'workspace', workspacePath: WS } as const
const change = (from: StorageRelease, content: string, { scope = GLOBAL, at = T0 }: { scope?: Scope; at?: number } = {}) => from.store.get(ID, scope).then(target => from.commitChange(
  { target: target!, scope, kind: 'state-change', fields: { content, summary: `摘要：${content}` }, by: 'main', sessionId: 's1', reason: '换了', at },
  { store: from.store, snapshots: from.snapshots, mergeWindowMs: 60 * 60_000 },
))
const versionsOf = async (from: StorageRelease, scope: Scope) =>
  (await from.store.history.list(layerOf((await from.store.locate(ID, scope))!), ID)).versions.map(v => v.record.content)

/** 新位置本机状态目录里的一个库，用完就关。 */
function withDatabase<T>(file: string, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(home.stateOf(home.newRoot), file))
  try { return work(db) } finally { db.close() }
}
const storedRows = () => withDatabase(OP_JOURNAL_FILE, db => (db.prepare('SELECT body FROM ops ORDER BY seq').all() as Array<{ body: string }>).map(r => r.body))

describe.skipIf(!canRenameDirInUse)('0.2.2 用过的记忆库搬到新位置', () => {
  it('0.2.2 从老位置的链接读到的和搬之前一样，这个版本从新位置读到的也一样；两边新写的互相看得到', async () => {
    const readAll = async (from: StorageRelease) => {
      const records: MemoryRecord[] = []
      for (const scope of [GLOBAL, PROJECT]) records.push(...(await from.store.queryScope({ scope, status: ['active', 'deleted', 'superseded'] })).records)
      return {
        memories: records.map(r => [r.id, r.content, r.status, r.workspacePath]).sort(),
        versions: await versionsOf(from, GLOBAL),
        topics: readIndex((await from.store.readIndex(GLOBAL))!),
      }
    }
    const before = await openOld()
    await before.store.create(record({ id: ID, name: '部署方式', content: '蓝绿发布' }))
    await before.store.create(record({ id: 'mem_p', name: '项目约定', content: '只用 pnpm', ...inProject }))
    await before.store.create(record({ id: 'mem_gone', name: '用不着的', content: '删掉的一条' }))
    await before.store.softDelete({ id: 'mem_gone', workspacePath: undefined })
    await change(before, '滚动发布')
    await before.store.maintain(GLOBAL)
    const asBefore = await readAll(before)
    expect(asBefore.memories.map(([id]) => id)).toEqual(['mem_gone', 'mem_p', ID])
    expect(asBefore.versions).toEqual(['蓝绿发布'])
    before.close()

    const [newState, oldState] = [home.stateOf(home.newRoot), home.stateOf(home.oldRoot)]
    expect(await locateRoots('', quiet)).toEqual({ memoryRoot: home.newRoot, localStateDir: newState })
    expect((await lstat(home.newRoot)).isDirectory()).toBe(true)
    expect([await readlink(home.oldRoot), await readlink(oldState)]).toEqual([home.newRoot, newState])

    const [old, current] = [await openOld(), await openNew()]
    expect(await readAll(old)).toEqual(asBefore)
    expect(await readAll(current)).toEqual(asBefore)
    await old.store.create(record({ id: 'mem_old', name: '旧版本新记的', content: '从链接写的' }))
    await current.store.create(record({ id: 'mem_new', name: '新版本新记的', content: '从新位置写的' }))
    expect((await current.store.get('mem_old', GLOBAL))?.content).toBe('从链接写的')
    expect((await old.store.get('mem_new', GLOBAL))?.content).toBe('从新位置写的')
  })
})

describe('同一把写锁', () => {
  it.each([['这个版本', '0.2.2'], ['0.2.2', '这个版本']])('%s 占着的时候 %s 等不到，放开之后拿得到', async (first) => {
    home.linkOld()
    const [old, current] = [await openOld(), await openNew()]
    // 等锁的退避不真的等
    const timers = { setTimeout: (fn: () => void) => setImmediate(fn) }
    const locks = [
      current.createCrossProcessLock({ root: home.newRoot, log: quiet, timers }),
      old.createCrossProcessLock({ root: home.oldRoot, log: quiet, timers }),
    ]
    const [holder, waiter] = first === '0.2.2' ? locks.reverse() : locks
    await holder!.run(async () => {
      await expect(waiter!.run(async () => '进来了')).rejects.toMatchObject({ code: 'root-lock-timeout' })
    })
    expect(await waiter!.run(async () => '进来了')).toBe('进来了')
    expect([holder!.isExclusive(), waiter!.isExclusive()]).toEqual([true, true])
  })

  it('两边同时改同一条（各 10 次，交错发起）：一次都不丢', async () => {
    home.linkOld()
    const [old, current] = [await openOld(), await openNew()]
    await current.store.create(record({ id: ID, name: '交替写入', tags: [] }))
    const addTag = (from: StorageRelease, tag: string) => from.store.update({ id: ID, workspacePath: undefined }, r => ({ ...r, tags: [...r.tags, tag] }), GLOBAL)
    await Promise.all(Array.from({ length: 10 }, (_, i) => [addTag(old, `old-${i}`), addTag(current, `new-${i}`)]).flat())
    const expected = Array.from({ length: 10 }, (_, i) => [`new-${i}`, `old-${i}`]).flat().sort()
    for (const from of [old, current]) expect([...(await from.store.get(ID, GLOBAL))!.tags].sort()).toEqual(expected)
  })
})

/** 顶层目录里的一个记忆文件（不是索引、历史版本、归档）。 */
const isMemoryPath = (path: string) => path.endsWith('.md') && basename(path) !== INDEX_FILE
  && ![HISTORY_DIR, ARCHIVE_DIR].some(name => path.includes(name)) && !path.includes('_index')
const isIndexPath = (path: string) => path.endsWith('.md') && path.includes('_index')

/**
 * 做完 last 说的那次写盘为止，后面的一律不落盘：那个进程没了；不给 last 就是一次都没写成。留下一行待补做的，里面的目录是老位置的写法。
 */
async function interrupted(writer: StorageRelease, last: ((op: string, path: string) => boolean) | undefined, run: () => Promise<unknown>): Promise<void> {
  let isLastWritten = last === undefined
  let isDead = false
  writeFaults.before = (op, path) => {
    // 建锁库目录不算：在这里失败会被当成「写锁不可用」，那是另一条路
    if (op === 'mkdir' && basename(path) === 'lock') return
    isDead ||= isLastWritten
    if (isDead) throw new Error('进程已经退出')
    isLastWritten = last!(op, path)
  }
  await run().catch(() => {})
  writeFaults.before = undefined
  expect(isDead, '注入点走到了').toBe(true)
  writer.close()
  // 它没走完的步骤会记告警，不是这里要核对的
  oldWarnings.length = 0
  const targets = storedRows().map(body => (JSON.parse(body) as { target: { dir: string } }).target.dir)
  expect(targets).toHaveLength(1)
  expect(dirname(targets[0]!)).toBe(home.oldRoot)
}
const isPut = (match: (path: string) => boolean) => (op: string, path: string) => (op === 'rename' || op === 'link' || op === 'writeFile') && match(path)

describe.each([
  { name: '这个版本从新位置写到一半，0.2.2 从老位置的链接补做', openWriter: openNew, openNext: openOld },
  { name: '0.2.2 从老位置的链接写到一半，这个版本从新位置补做', openWriter: openOld, openNext: openNew },
])('$name', ({ openWriter, openNext }) => {
  beforeEach(() => { home.linkOld() })

  /** 换另一个版本的进程，进一次写入段触发补做；补完不留行，也没有告警。 */
  const recovered = async () => {
    const next = await openNext()
    await next.store.writeSection(async () => {})
    expect(storedRows()).toEqual([])
    return next
  }

  describe.each([['全局写入', GLOBAL], ['项目写入', PROJECT]] as const)('%s', (_label, scope) => {
    it.each([['已标提交', true], ['未标提交', false]] as const)('%s：历史版本和主题索引里的行都补上了', async (_mark, isMarked) => {
      const writer = await openWriter()
      await writer.store.create(record({ id: ID, name: '部署方式', summary: '蓝绿发布', content: '第一版', ...(scope.kind === 'workspace' ? inProject : {}) }))
      await writer.store.maintain(scope)
      await interrupted(writer, isPut(isMemoryPath), () => change(writer, '第二版', { scope }))
      // 未标提交：文件写好了、还没来得及在行上记一笔
      if (!isMarked) withDatabase(OP_JOURNAL_FILE, db => {
        expect(db.prepare("UPDATE ops SET body = json_remove(body, '$.isCommitted') WHERE json_extract(body, '$.isCommitted') = 1").run().changes).toBe(1)
      })

      const next = await recovered()
      expect((await next.store.get(ID, scope))?.content).toBe('第二版')
      expect(await versionsOf(next, scope)).toEqual(['第一版'])
      const index = Object.values((await next.store.readIndex(scope))!.pages).join('\n')
      expect(index).toContain('摘要：第二版')
      expect(index).not.toContain('蓝绿发布')
    })
  })

  it('彻底删除删掉文件就退出：召回统计和主题索引里的行都清掉', async () => {
    const writer = await openWriter()
    await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
    await writer.store.maintain(GLOBAL)
    await writer.sidecar.recallStats.put(ID, { id: ID, recallCount: 3, lastRecalledAt: T0 })
    await interrupted(writer, (op, path) => (op === 'rm' || op === 'unlink') && isMemoryPath(path), () => writer.store.hardDelete({ id: ID, workspacePath: undefined }, { at: GLOBAL }))

    const next = await recovered()
    expect(await next.store.get(ID, GLOBAL)).toBeUndefined()
    expect(await next.sidecar.recallStats.get(ID)).toBeUndefined()
    expect(readIndex((await next.store.readIndex(GLOBAL))!).unsorted).toEqual([])
  })

  it('彻底删除还没删文件就退出：不当成删成了，记忆和召回统计都在', async () => {
    const writer = await openWriter()
    await writer.store.create(record({ id: ID, name: '部署方式', content: '第一版' }))
    await writer.store.maintain(GLOBAL)
    const stats = { id: ID, recallCount: 3, lastRecalledAt: T0 }
    await writer.sidecar.recallStats.put(ID, stats)
    await interrupted(writer, undefined, () => writer.store.hardDelete({ id: ID, workspacePath: undefined }, { at: GLOBAL }))

    const next = await recovered()
    expect((await next.store.get(ID, GLOBAL))?.content).toBe('第一版')
    expect(await next.sidecar.recallStats.get(ID)).toEqual(stats)
  })

  it('整理主题索引写到一半：归好主题、回执确认了，主题说明里提到记忆目录的字样没换', async () => {
    const writer = await openWriter()
    await writer.store.create(record({ id: ID, name: '发版步骤' }))
    await writer.store.maintain(GLOBAL)
    const about = `记忆在 ${join(home.newRoot, 'global')} 和 ${join(home.oldRoot, 'global')} 下。`
    const answer = JSON.stringify({ operations: [{ op: 'assign', memoryIds: [ID], from: UNSORTED_TITLE, to: '发版', about }] })
    let isAsked = false
    const run = () => writer.runOrganize(
      { scope: GLOBAL, llm: { model: 'stub', complete: async () => { isAsked = true; return answer } } },
      { store: writer.store, decisions: writer.decisions, checkups: writer.checkups, interval: () => () => {}, maxTopics: 30, now: () => T0, log: quiet },
    )
    await interrupted(writer, isPut(path => isAsked && isIndexPath(path)), run)

    const next = await recovered()
    expect(readIndex((await next.store.readIndex(GLOBAL))!).topics.map(t => [t.name, t.about, t.memberIds])).toEqual([['发版', about, [ID]]])
    const [settled] = (await next.decisions.listSettled()).map(e => e.indexRun)
    expect(settled!.receipts).toMatchObject([{ isConfirmed: true }])
  })
})

describe.each([
  { name: '这个版本先核对过，0.2.2 从老位置的链接新增', openFirst: openNew, openSecond: openOld, root: () => home.newRoot },
  { name: '0.2.2 先核对过，这个版本从新位置新增', openFirst: openOld, openSecond: openNew, root: () => home.oldRoot },
])('派生索引，$name', ({ openFirst, openSecond, root }) => {
  it.each([['全局', GLOBAL], ['项目', PROJECT]] as const)('%s里的一条前提：先核对过的那边立即查得到，撤销被挡住，再改一次时另存一版', async (_label, scope) => {
    home.linkOld()
    const [first, second] = [await openFirst(), await openSecond()]
    await first.store.create(record({ id: ID, name: '包管理', content: '用 npm。' }))
    if (scope.kind === 'workspace') await first.store.create(record({ id: 'mem_z', name: '旁观', ...inProject }))
    const original = (await first.store.get(ID, GLOBAL))!
    await change(first, '用 yarn。')
    const changed = (await first.store.get(ID, GLOBAL))!
    expect(await first.store.indexedLinksTo(ID, GLOBAL)).toEqual({ refs: [], isComplete: true })
    expect(await first.premiseBlockOf(first.store, changed, original)).toBeUndefined()

    const premises = [{ id: ID, digest: premiseDigest((await second.store.get(ID, GLOBAL))!) }]
    await second.store.create(record({ id: 'mem_y', name: '依赖它的决定', premises, ...(scope.kind === 'workspace' ? inProject : {}) }))

    const sourceDir = join(root(), scope.kind === 'global' ? 'global' : workspaceDirName(WS))
    expect(await first.store.indexedLinksTo(ID, GLOBAL)).toMatchObject({ refs: [{ sourceId: 'mem_y', kind: 'premise', sourceDir }], isComplete: true })
    expect(await first.premiseBlockOf(first.store, changed, original)).toMatchObject({ reason: 'premise', dependents: [{ id: 'mem_y' }] })
    await change(first, '用 pnpm。', { at: T0 + 60_000 })
    expect(await versionsOf(first, GLOBAL)).toEqual(['用 npm。', '用 yarn。'])
    // 两个版本记的是同一套层，不会各存一份
    const levels = withDatabase(DERIVED_INDEX_FILE, db => ['level_scans', 'id_hints', 'link_files', 'links', 'link_levels']
      .flatMap(table => (db.prepare(`SELECT DISTINCT level FROM ${table}`).all() as Array<{ level: string }>).map(r => r.level)))
    expect(levels).toContain(join(home.oldRoot, 'global'))
    expect(levels.filter(level => !level.startsWith(home.oldRoot))).toEqual([])
  })
})

describe('读不出的文件', () => {
  type UnreadableItem = Extract<PendingItem, { kind: 'unreadable-file' }>
  const cardsOf = async (from: StorageRelease) => (await from.pendingView()).items.filter((i): i is UnreadableItem => i.kind === 'unreadable-file')
  const writeBroken = async () => {
    await mkdir(join(home.newRoot, 'global'), { recursive: true })
    await writeFile(join(home.newRoot, 'global', 'broken.md'), '---\nname: [\n---\n正文\n')
  }
  beforeEach(() => { home.linkOld() })

  it.each([
    ['0.2.2 从老位置的链接', openOld, openNew],
    ['这个版本从新位置', openNew, openOld],
  ])('%s点过「暂不处理」：另一个版本里卡也不再出现', async (_label, openHolder, openOther) => {
    await writeBroken()
    const [holder, other] = [await openHolder(), await openOther()]
    const [card] = await cardsOf(holder)
    expect(await cardsOf(other)).toHaveLength(1)
    await holder.holds.holdUnreadable(card!.filePath, card!.error, T0)
    expect(await cardsOf(holder)).toEqual([])
    expect(await cardsOf(other)).toEqual([])
  })

  it('0.2.2 从老位置的链接体检记下的新增、浏览器里看过的，这个版本从新位置认得是同一张卡', async () => {
    const [old, current] = [await openOld(), await openNew()]
    const before = await old.pendingView()
    await writeBroken()
    const run = { target: GLOBAL, checkupId: 'c1', by: 'manual', completedAt: T0, notes: [] } as const
    await old.checkups.recordResults(old.checkupResults(before, await old.pendingView(), run))
    const [oldCard] = await cardsOf(old)

    const [card] = await cardsOf(current)
    expect(card!.filePath).toBe(join(home.newRoot, 'global', 'broken.md'))
    const key = current.pendingItemKey(card!)
    expect(key).toBe(old.pendingItemKey(oldCard!))
    const [{ lastResult } = {}] = await current.checkups.list()
    expect(lastResult!.added.keys).toEqual([key])
    const index = newItemIndex({ allResult: null, scopes: [{ scope: GLOBAL, lastResult }] } as never)
    expect(isNewItem(index, { checkups: [] }, key)).toBe(true)
    expect(isNewItem(index, { checkups: [{ id: 'c1', keys: [old.pendingItemKey(oldCard!)], scopes: [] }] }, key)).toBe(false)
  })

  it('这个版本从新位置写的待处理视图，0.2.2 的界面照常读得出来', async () => {
    await writeBroken()
    const view = await (await openNew()).pendingView()
    const read = (await loadRelease022PendingContract()).pendingViewSchema.safeParse(JSON.parse(JSON.stringify(view)))
    expect(read.error).toBeUndefined()
    expect(read.data?.items).toMatchObject([{ kind: 'unreadable-file', filePath: join(home.newRoot, 'global', 'broken.md') }])
  })
})
