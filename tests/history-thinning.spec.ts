import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { thinHistory, type ThinOutcome } from '../src/history-thinning.ts'
import { premiseDigest } from '../src/links.ts'
import { historyWithMerged } from '../src/merged-history.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { DAY_MS, type HistoryRetention } from '../src/retention.ts'
import { DerivedIndex } from '../src/storage/derived-index.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { encodeRecord } from '../src/storage/frontmatter.ts'
import { STATE_CHANGE_VERSION, newVersionId, versionOfMerged, type HistoryLayer, type HistoryVersion } from '../src/storage/history.ts'
import { GLOBAL_DIR, HISTORY_DIR, workspaceDirName } from '../src/storage/paths.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { MemoryStore } from '../src/store.ts'
import { record } from './helpers/record.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'

// 进程边界：rmFailures 里的路径删的时候报权限错（删到一半出错），其余原样透传。
const { rmFailures } = vi.hoisted(() => ({ rmFailures: new Set<string>() }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rm = (async (...args: Parameters<typeof actual.rm>) => {
    if (rmFailures.has(String(args[0]))) throw Object.assign(new Error('注入的删除失败'), { code: 'EACCES' })
    return actual.rm(...args)
  }) as typeof actual.rm
  return { ...actual, rm }
})

// 历史版本的疏化：真实临时目录上的文件表（带派生索引库）和侧表，固定时钟。
// 时刻按「第几天」写：第 1001 天是 7 的倍数，间隔从固定原点按 7 天分；全留期 14 天的边界是第 987 天。

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const NOW = at(1001)
const THINNED: HistoryRetention = { mode: 'thinned', keepAllDays: 14, thinEveryDays: 7 }
const WS = '/tmp/pm-history-thinning-ws'
const WS2 = '/tmp/pm-history-thinning-ws2'
const GLOBAL = { kind: 'global' } as const
const IN_WS = { kind: 'workspace', workspacePath: WS } as const

let root: string
let indexDir: string
let index: DerivedIndex | undefined
let warns: Array<{ message: string; detail?: unknown }>
const log = { info() {}, error() {}, warn: (message: string, detail?: unknown) => { warns.push({ message, detail }) } }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-history-thinning-'))
  indexDir = await mkdtemp(join(tmpdir(), 'pm-history-thinning-index-'))
  warns = []
})
afterEach(async () => {
  rmFailures.clear()
  index?.close()
  index = undefined
  for (const dir of [globalDir(), wsDir(), ws2Dir()]) await chmod(dir, 0o755).catch(() => {})
  await rm(root, { recursive: true, force: true })
  await rm(indexDir, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
const wsDir = () => join(root, workspaceDirName(WS))
const ws2Dir = () => join(root, workspaceDirName(WS2))
const globalLayer = (): HistoryLayer => ({ dir: globalDir(), loc: { scope: 'global' } })
const wsLayer = (): HistoryLayer => ({ dir: wsDir(), loc: { scope: 'workspace', workspacePath: WS } })

function env() {
  const now = () => NOW
  const sidecar = new SidecarStore({ root, log, now, schemas: sidecarSchemas })
  index = new DerivedIndex({ path: join(indexDir, 'derived.sqlite'), log })
  const table = new FileTable({ root, stats: sidecar.recallStats, log, now, index })
  const store = new MemoryStore(table, log, sidecar.recallStats)
  return { store, deps: { store, snapshots: new SnapshotStore(sidecar.snapshots) } }
}
type Env = ReturnType<typeof env>

/** 一张状态页的第 n 版（改前那条记录原样）：名称、摘要不变，正文不同，内容摘要也就各不相同。 */
const pageAt = (id: string, n: number | string, partial: Partial<MemoryRecord> = {}) =>
  record({ id, name: `状态页 ${id}`, summary: '部署方式', content: `第 ${n} 版`, createdAt: at(900), updatedAt: at(900), lastConfirmedAt: at(900), ...partial })

/**
 * 一条记忆的版本链（结束时刻）：
 *  1–3 在第 945–951 天那个间隔（1 是第一版，3 是间隔里最新的）；4、5 在第 959–965 天（5 最新）；
 *  6、7 在第 980–986 天（7 最新，仍在全留期之外）；8、9 在全留期内。
 * 不看前提时疏化删 2、4、6。
 */
const CHAIN: ReadonlyArray<[n: number, endedAt: number]> = [
  [1, at(946, 1)], [2, at(946, 12)], [3, at(948)], [4, at(960)], [5, at(963)], [6, at(984)], [7, at(986)], [8, at(990)], [9, at(1000)],
]
const versionIdOf = (n: number) => newVersionId(CHAIN.find(([k]) => k === n)![1], [])

function version(rec: MemoryRecord, endedAt: number, extra: Partial<HistoryVersion> = {}): HistoryVersion {
  return { versionId: newVersionId(endedAt, []), record: rec, extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [], ...extra }
}

/** 建一张在用的状态页，再把它的版本链写进它那一层的历史目录。 */
async function withChain(e: Env, id: string, partial: Partial<MemoryRecord> = {}, layer = globalLayer()) {
  await e.store.create(pageAt(id, '现在', { updatedAt: NOW, lastConfirmedAt: NOW, ...partial }))
  for (const [n, endedAt] of CHAIN) await e.store.history.write(layer, version(pageAt(id, n, partial), endedAt))
}

/** 这一层里这条记忆还在的历史版本（按改前正文，从早到晚）。 */
const left = async (e: Env, id: string, layer = globalLayer()) => (await e.store.history.list(layer, id)).versions.map(v => v.record.content)
const all = (...ns: number[]) => ns.map(n => `第 ${n} 版`)
const versionFiles = async (dir: string, id: string) => (await readdir(join(dir, HISTORY_DIR, encodeURIComponent(id)))).sort()

/** 一条决定，以 target 的某一版为前提（插件写入：经存储写，派生库随写随记）。 */
async function citeBy(e: Env, decisionId: string, cited: MemoryRecord, partial: Partial<MemoryRecord> = {}) {
  await e.store.create(record({ id: decisionId, name: `决定 ${decisionId}`, type: 'decision', premises: [{ id: cited.id, digest: premiseDigest(cited) }], ...partial }))
}

/** 不经插件、直接放进目录的记忆文件（另一台机器同步过来的、用户手建的）。 */
async function placeFile(dir: string, name: string, rec: MemoryRecord) {
  await writeFile(join(dir, name), encodeRecord(rec, {}), 'utf8')
}

const BROKEN = '---\nid: mem_broken\nname: [没闭合\n---\n正文\n'

const removedOf = (outcome: ThinOutcome, memoryId: string) => outcome.removed.find(r => r.memoryId === memoryId)?.versionIds

describe('疏化规则落到文件上（固定时钟）', () => {
  it('历史版本超过全留期后疏化：第一版、每个间隔里最新的、被决定引用为前提的、全留期内的留下，其余删掉', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await citeBy(e, 'mem_dec', pageAt('mem_s', 4))
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(6)])
    expect(outcome.deferred).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(all(1, 3, 4, 5, 7, 8, 9))
    expect(warns).toEqual([])
  })

  it('同一时刻再疏化一次：什么都不删', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const first = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(first, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    const files = await versionFiles(globalDir(), 'mem_s')
    const second = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(second.removed).toEqual([])
    expect(await versionFiles(globalDir(), 'mem_s')).toEqual(files)
  })

  it('全部保留：一个文件都不删，结果为空', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    expect(await thinHistory(e.deps, GLOBAL, { mode: 'all' }, NOW, log)).toEqual({ removed: [], deferred: [] })
    expect(await left(e, 'mem_s')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
  })

  it('只留最近：留最新的几版，被引用为前提的另外留，第一版不特殊', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await citeBy(e, 'mem_dec', pageAt('mem_s', 1))
    const outcome = await thinHistory(e.deps, GLOBAL, { mode: 'recent', keepRecent: 3 }, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([2, 3, 4, 5, 6].map(versionIdOf))
    expect(await left(e, 'mem_s')).toEqual(all(1, 7, 8, 9))
  })

  it('读历史（列出版本、连同并进来的一起读）不删任何文件', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const files = await versionFiles(globalDir(), 'mem_s')
    const found = (await e.store.locate('mem_s', GLOBAL))!
    expect((await e.store.history.list(globalLayer(), 'mem_s')).versions).toHaveLength(9)
    expect((await historyWithMerged(e.store, found)).versions).toHaveLength(9)
    expect(await versionFiles(globalDir(), 'mem_s')).toEqual(files)
  })

  it('补回的版本和普通版本一起算：它最早时就是第一版，原来的第一版不再特殊', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.store.history.write(globalLayer(), version(pageAt('mem_s', '补回'), at(946), { kind: 'recovered' }))
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(1), versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    expect(await left(e, 'mem_s')).toEqual(['第 补回 版', ...all(3, 5, 7, 8, 9)])
  })

  it('并进来的版本（带来源的）不删，也不参与「第一版」「间隔里最新」的计算；自己的版本照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    // 比第一版还早、和第一版同一个间隔的两版，来自并进来的另一条记忆
    for (const [i, endedAt] of [at(945, 1), at(951, 23)].entries()) {
      await e.store.history.place(globalLayer(), 'mem_s', version(pageAt('mem_old', `并入 ${i}`), endedAt, { mergedFrom: 'mem_old', mergedFromScope: 'global' }))
    }
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    expect(await left(e, 'mem_s')).toEqual(['第 并入 0 版', ...all(1, 3), '第 并入 1 版', ...all(5, 7, 8, 9)])
  })

  it('放过来的那一版不删、不算第一版；recent 只留一版时它和最新的一版都在', async () => {
    for (const retention of [THINNED, { mode: 'recent', keepRecent: 1 }] as const) {
      const e = env()
      const id = `mem_s_${retention.mode}`
      await withChain(e, id)
      const gone = pageAt('mem_old', '并成的', { status: 'deleted', deletedAt: at(950), stateSince: at(940), mergedInto: { id, scopeKey: 'global', as: 'version', endedAt: at(945) } })
      await e.store.history.place(globalLayer(), id, versionOfMerged(gone))
      await thinHistory(e.deps, GLOBAL, retention, NOW, log)
      const kept = await left(e, id)
      expect(kept, retention.mode).toContain('第 并成的 版')
      expect(kept.at(-1), retention.mode).toBe('第 9 版')
      // 它比第一版还早；不算第一版，第一版照常留着
      if (retention.mode === 'thinned') expect(kept, retention.mode).toEqual(['第 并成的 版', ...all(1, 3, 5, 7, 8, 9)])
      else expect(kept, retention.mode).toEqual(['第 并成的 版', '第 9 版'])
    }
  })

  it('旧版本已搬过来的版本：详情原样列出、来源是原记忆、号就是文件名，疏化不删；之后另一条并成版本的撞号时换序号，清扫前后号一致', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const ended = at(945)
    // 一份写了来源，一份没写来源（原样搬来的形态，记录 id 是原记忆的）
    await e.store.history.place(globalLayer(), 'mem_s', version(pageAt('mem_old', '搬来甲'), ended, { mergedFrom: 'mem_old', mergedFromScope: 'global' }))
    await e.store.history.place(globalLayer(), 'mem_s', version(pageAt('mem_old', '搬来乙'), at(944)))
    const files = await versionFiles(globalDir(), 'mem_s')
    const carried = async () => (await historyWithMerged(e.store, (await e.store.locate('mem_s', GLOBAL))!)).versions.filter(v => v.mergedFrom !== undefined).map(v => [`${v.versionId}.md`, v.mergedFrom, v.record.content])
    expect((await carried()).sort()).toEqual([[`${newVersionId(at(944), [])}.md`, 'mem_old', '第 搬来乙 版'], [`${newVersionId(ended, [])}.md`, 'mem_old', '第 搬来甲 版']])
    for (const retention of [THINNED, { mode: 'recent', keepRecent: 1 }] as const) {
      await thinHistory(e.deps, GLOBAL, retention, NOW, log)
      expect((await versionFiles(globalDir(), 'mem_s')).filter(f => files.includes(f) && (f.startsWith(newVersionId(ended, [])) || f.startsWith(newVersionId(at(944), []))))).toHaveLength(2)
    }
    // 另一条并成它的版本，结束时刻和搬来的那份撞号
    await e.store.create(pageAt('mem_c', '并成的', { status: 'deleted', deletedAt: at(980), stateSince: at(940), mergedInto: { id: 'mem_s', scopeKey: 'global', as: 'version', endedAt: ended } }))
    await e.store.maintain(GLOBAL)
    const before = (await carried()).find(([, from]) => from === 'mem_c')!
    expect(before[0]).toBe(`${newVersionId(ended, [])}-02.md`)
    await e.store.maintain(GLOBAL)
    expect(await e.store.get('mem_c', GLOBAL)).toBeUndefined()
    expect(await versionFiles(globalDir(), 'mem_s')).toContain(before[0])
    expect((await carried()).find(([, from]) => from === 'mem_c')).toEqual(before)
  })

  it('软删中的记忆的历史不动；同一层在用的照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_gone')
    await e.store.softDelete({ id: 'mem_gone', workspacePath: undefined }, { at: GLOBAL, now: NOW })
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    expect(removedOf(outcome, 'mem_gone')).toBeUndefined()
    expect(await left(e, 'mem_gone')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
  })

  it('已被取代、在 .archive/ 里的记忆的历史也疏化', async () => {
    const e = env()
    await withChain(e, 'mem_old_page', { status: 'superseded' })
    await e.store.maintain(GLOBAL)
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_old_page')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
  })

  it('历史目录在、这一层却找不到这条记忆（孤儿）：不动，留给整份核对', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    for (const [n, endedAt] of CHAIN) await e.store.history.write(globalLayer(), version(pageAt('mem_orphan', n), endedAt))
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    expect(removedOf(outcome, 'mem_orphan')).toBeUndefined()
    expect(await left(e, 'mem_orphan')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
  })
})

describe('被前提引用的版本：查全部能指向它的目录，手改的、同步来的都算', () => {
  it('另一台机器同步来的新文件给全局记忆的旧版本加了前提，疏化不删那一版', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.store.create(record({ id: 'mem_p', name: '项目里的一条', scope: 'workspace', workspacePath: WS }))
    // 整份核对一遍：派生库里这几层都记成核对过，之后不经插件放进来的文件只有按文件签名核对才看得见
    await e.store.maintain({ kind: 'visible', workspacePath: WS })
    await placeFile(wsDir(), 'tong-bu-lai-de.md', record({
      id: 'mem_synced', name: '同步来的决定', type: 'decision', scope: 'workspace', workspacePath: WS,
      premises: [{ id: 'mem_s', digest: premiseDigest(pageAt('mem_s', 2)) }],
    }))
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(4), versionIdOf(6)])
    expect(await left(e, 'mem_s')).toEqual(all(1, 2, 3, 5, 7, 8, 9))
  })

  it('用户手改一条决定、给它加上前提：疏化不删被引用的那一版', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.store.create(record({ id: 'mem_dec', name: '一条决定', type: 'decision' }))
    await e.store.maintain(GLOBAL)
    const path = (await e.store.locate('mem_dec', GLOBAL))!.filePath
    const edited = { ...(await e.store.get('mem_dec', GLOBAL))!, premises: [{ id: 'mem_s', digest: premiseDigest(pageAt('mem_s', 6)) }] }
    await writeFile(path, encodeRecord(edited, {}), 'utf8')
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4)])
    expect(await left(e, 'mem_s')).toEqual(all(1, 3, 5, 6, 7, 8, 9))
  })

  it('引用它的决定已被取代、在 .archive/ 里：那一版照样留着', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await citeBy(e, 'mem_dec_old', pageAt('mem_s', 6), { status: 'superseded' })
    await e.store.maintain(GLOBAL)
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4)])
  })

  it('全局记忆：有项目目录里的记忆文件读不出时这条这次不疏化，一版不删；文件修好之后照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.store.create(record({ id: 'mem_p', name: '项目里的一条', scope: 'workspace', workspacePath: WS }))
    await writeFile(join(wsDir(), 'huai-le.md'), BROKEN, 'utf8')
    const deferred = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(deferred.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'links-incomplete' }])
    expect(deferred.removed).toEqual([])
    expect(await left(e, 'mem_s')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
    await rm(join(wsDir(), 'huai-le.md'))
    const done = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(done, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
  })

  it('全局记忆：有项目目录列不出时这条这次不疏化；目录恢复之后照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await e.store.create(record({ id: 'mem_p', name: '项目里的一条', scope: 'workspace', workspacePath: WS }))
    await chmod(wsDir(), 0o000)
    const deferred = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(deferred.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'links-incomplete' }])
    expect(await left(e, 'mem_s')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
    await chmod(wsDir(), 0o755)
    const done = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(done, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
  })

  it('项目记忆只看本项目：别的项目目录读不出不挡它疏化', async () => {
    const e = env()
    await withChain(e, 'mem_p', { scope: 'workspace', workspacePath: WS }, wsLayer())
    await e.store.create(record({ id: 'mem_q', name: '另一个项目的一条', scope: 'workspace', workspacePath: WS2 }))
    await writeFile(join(ws2Dir(), 'huai-le.md'), BROKEN, 'utf8')
    const outcome = await thinHistory(e.deps, IN_WS, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_p')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    expect(await left(e, 'mem_p', wsLayer())).toEqual(all(1, 3, 5, 7, 8, 9))
  })
})

describe('读不全不下结论', () => {
  it('这条记忆有版本文件读不出（手放的、缺结束时间）：这条这次一版不删；挪走那个文件之后照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const dir = join(globalDir(), HISTORY_DIR, 'mem_s')
    const sample = await readFile(join(dir, `${versionIdOf(9)}.md`), 'utf8')
    await writeFile(join(dir, '20000101T000000000Z.md'), sample.replace(/^versionEndedAt:.*\n/m, ''), 'utf8')
    const deferred = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(deferred.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'history-incomplete' }])
    expect(deferred.removed).toEqual([])
    expect((await versionFiles(globalDir(), 'mem_s'))).toHaveLength(10)
    await rm(join(dir, '20000101T000000000Z.md'))
    const done = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(done, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
  })

  it('这一层有记忆文件读不出：整层这次不疏化；修好之后照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await writeFile(join(globalDir(), 'huai-le.md'), BROKEN, 'utf8')
    const deferred = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(deferred).toEqual({ removed: [], deferred: [{ dir: globalDir(), reason: 'layer-incomplete' }] })
    expect(await left(e, 'mem_s')).toEqual(all(1, 2, 3, 4, 5, 6, 7, 8, 9))
    await rm(join(globalDir(), 'huai-le.md'))
    const done = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(done, 'mem_s')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
  })
})

describe('删到一半出错', () => {
  it('删第二版时出错：停在这条、记一条 warn（记忆 id、已删几版、原因），接着疏化下一条；下次重算到同样的结果', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    await withChain(e, 'mem_t')
    rmFailures.add(join(globalDir(), HISTORY_DIR, 'mem_s', `${versionIdOf(4)}.md`))
    const outcome = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(outcome, 'mem_s')).toEqual([versionIdOf(2)])
    expect(outcome.deferred).toEqual([{ dir: globalDir(), memoryId: 'mem_s', reason: 'remove-failed' }])
    expect(removedOf(outcome, 'mem_t')).toEqual([versionIdOf(2), versionIdOf(4), versionIdOf(6)])
    // 剩下的是应保留集合的超集：没删成的那版和还没轮到的那版都在
    expect(await left(e, 'mem_s')).toEqual(all(1, 3, 4, 5, 6, 7, 8, 9))
    expect(warns).toHaveLength(1)
    const text = `${warns[0]!.message} ${warns[0]!.detail instanceof Error ? warns[0]!.detail.message : String(warns[0]!.detail ?? '')}`
    expect(text).toContain('mem_s')
    expect(text).toContain('已删 1 版')
    expect(text).toContain('注入的删除失败')
    rmFailures.clear()
    const again = await thinHistory(e.deps, GLOBAL, THINNED, NOW, log)
    expect(removedOf(again, 'mem_s')).toEqual([versionIdOf(4), versionIdOf(6)])
    expect(await left(e, 'mem_s')).toEqual(all(1, 3, 5, 7, 8, 9))
    expect(await left(e, 'mem_t')).toEqual(all(1, 3, 5, 7, 8, 9))
  })
})
