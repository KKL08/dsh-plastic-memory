import { basename, dirname, join, sep } from 'node:path'
import type { CheckedSnapshotList } from './kv-table.ts'
import { premiseDigest } from './links.ts'
import type { MemoryRecord } from './record-schema.ts'
import { resolveHistoryRetention, versionsToThin, type HistoryRetention, type RawHistoryRetention, type ThinCandidate } from './retention.ts'
import { GLOBAL_SCOPE_KEY, scopeKey, scopeOfMemory } from './scope.ts'
import { logLine } from './secrets.ts'
import { isDigestShaped } from './storage/frontmatter.ts'
import { layerOf, type HistoryLayer, type HistoryVersion } from './storage/history.ts'
import { ARCHIVE_DIR, HISTORY_DIR, SNAPSHOTS_DIR, STATE_DIR } from './storage/paths.ts'
import { isIncompleteNote, type LocatedRecord, type ScopeReadResult } from './storage/table.ts'
import type { MemoryLogger, MemoryStore, QueryScope } from './store.ts'

/**
 * 历史版本的清理（代码里沿用「疏化」的叫法）：默认全部保留；用户打开 history.cleanupOldVersions 后，按保留规则删掉一条记忆自己
 * 超过保留期的版本。只在维护点调（快照冻结时维护做完之后、记忆梦境运行的最后一步），不在写入、读历史时做。整段在一个写入段里，不调模型。
 * 总则：证明不了一版没被引用、没被依赖，就不删。读不全、认不出、条件不满足，这次都不疏化（整条记忆或整层推迟），记 warn。
 */

/** 疏化用到的存储能力：都是 MemoryStore 的公开方法。 */
export type ThinStore = Pick<MemoryStore, 'writeSection' | 'readRaw' | 'history' | 'listWorkspaceDirs' | 'isExclusive' | 'census' | 'globalDir'>

/** 快照表：恢复快照会把记录连同它的前提带回来，所以快照记录里的前提也算引用。 */
export interface ThinSnapshots {
  listChecked(): Promise<CheckedSnapshotList<{ data: ReadonlyArray<CitingRecord> }>>
}

export interface ThinDeps {
  store: ThinStore
  /** 不给时按快照没读全算。 */
  snapshots?: ThinSnapshots
  /** 为真时停下（插件卸载、记忆梦境让路）：进段时、完整核对之前、每删一个版本文件之前各问一次。缺省不停。 */
  shouldStop?: () => boolean
}

type CitingRecord = Pick<MemoryRecord, 'premises' | 'scope' | 'workspacePath'>

/**
 * 一条记忆（或一整层、整次）这次没疏化的原因：
 *  - not-exclusive：写锁退回了进程内互斥，别的进程的写入拦不住；整次不疏化（不带 dir）。
 *  - layer-incomplete：这一层（记忆目录的顶层和 .archive/）列不出，或有读不出、解析不了的记忆文件，或 `.history/` 列不出；整层这次不疏化。
 *  - history-incomplete：这条记忆自己的历史目录列不出，或有版本文件读不出、解析不了（含缺 versionEndedAt、并入来源写着却解析不了的）。
 *  - links-incomplete：能指向这条记忆的目录没查全（有目录读不了、缺标记，有记忆文件读不出或漏读，根目录下有认不出是不是项目目录的条目，
 *    伴生文件形态的文件读不出），或这条记忆认不出作用域。
 *  - snapshots-incomplete：快照表读不全，或名单快照扫到的快照文件没有都读到。
 *  - premise-unrecognized：有前提指向这条记忆、摘要却不是认得出的写法（认不出它指哪一版）。
 *  - changed-during-scan：核对途中（第一次取名单快照到删除之前再取一次之间）记忆目录的名单或文件签名变了。
 *  - remove-failed：删到一半出错，已删的不回来，剩下的下次按同一规则再算。
 *  - stopped：shouldStop 为真，在下一个删除之前停下（不带 dir）；已删的不回来，剩下的下次按同一规则再算。
 */
export type ThinDeferReason =
  | 'not-exclusive' | 'layer-incomplete' | 'history-incomplete' | 'links-incomplete'
  | 'snapshots-incomplete' | 'premise-unrecognized' | 'changed-during-scan' | 'remove-failed' | 'stopped'

/** 一次疏化做了什么。removed 只列真删了版本的记忆；deferred 列这次没疏化（或没做完）的。 */
export interface ThinOutcome {
  /** dir：记忆目录（层）；versionIds 按（endedAt，versionId）从早到晚。 */
  removed: Array<{ dir: string; memoryId: string; versionIds: string[] }>
  /** not-exclusive、stopped 不带 dir；layer-incomplete 不带 memoryId（整层）；其余都带。 */
  deferred: Array<{ dir?: string; memoryId?: string; reason: ThinDeferReason }>
}

/** 读不全、挡住疏化的一处：dir 是挡路的目录（或根目录下核实不了的那一项），只进日志。 */
interface Blocker { dir: string; why: string }
const UNREAD_MEMORY = '有记忆文件读不出或解析不了'
const UNREAD_VERSION = '有历史版本读不出或解析不了'
const UNREAD_DIR = '目录读不了或缺标记'
const UNLISTED_HISTORY = '历史目录列不出'
const UNRECOGNIZED_DIR = '认不出是哪个项目的目录'

/** 预筛出来、有版本要删的一条记忆：layer 是它的历史所在。 */
interface Plan { dir: string; memoryId: string; layer: HistoryLayer }

const isUnder = (path: string, dir: string) => path === dir || path.startsWith(dir + sep)
const isLive = (l: LocatedRecord) => l.record.status !== 'deleted'
/** 记忆文件所在的记忆目录：顶层的是它的目录，.archive/ 里的再往上一层。 */
const memoryDirOf = (filePath: string) => {
  const level = dirname(filePath)
  return basename(level) === ARCHIVE_DIR ? dirname(level) : level
}
const historyDirOf = (dir: string, memoryId: string) => join(dir, HISTORY_DIR, encodeURIComponent(memoryId))
/** 一次读取里第一处没读全的；读全了为 undefined（同 isCompleteRead）。 */
function firstUnread(read: Pick<ScopeReadResult, 'quarantined' | 'directoryNotes' | 'listedUnread'>): Blocker | undefined {
  const file = read.quarantined[0]?.path ?? read.listedUnread?.[0]
  if (file !== undefined) return { dir: dirname(file), why: UNREAD_MEMORY }
  const note = read.directoryNotes.find(isIncompleteNote)
  return note === undefined ? undefined : { dir: note.path, why: UNREAD_DIR }
}

/**
 * 对 scope 涉及的每个记忆目录疏化历史版本（规则见 retention.ts 的 versionsToThin），整段在一个写入段里。
 * 参与疏化的：这一层里有历史目录、且这一层（顶层或 .archive/）有这个 id 的记忆、至少有一份不是已删除（在用或已取代）的。
 * 软删中的（只有已删除副本的）可能被恢复，不动；这一层找不到记忆的历史目录（孤儿）归属不明，不动，留给整份核对。
 *  0. 进段后先问写锁是不是跨进程互斥；不是就整次不疏化（not-exclusive）。
 *  1. 预筛：读这次的范围，每条记忆列它自己的历史（只看这一层这个目录；读不全 → history-incomplete），只拿自己的版本当候选
 *     （并进来的不动），先不看前提算一遍。没有一条要删就结束，不做下面的完整核对。
 *  2. 完整核对一遍（不管有多少条要删）：取名单快照（见 RootCensus）→ 读全部记忆目录（global 和所有项目，含 .archive/，逐个文件读）
 *     → 读快照表 → 读每个目录里每条记忆的全部历史版本。建一张「前提 → 指向哪个 id、哪个摘要、出自哪个作用域」的表（保护集合），
 *     记下每个作用域读没读全。保护集合按这次疏化之前的内容算：要删的版本里的前提也算。
 *     读不全的形态都记到所在作用域：目录读不了、缺标记（含点开头的目录），记忆文件读不出、解析不了（含伴生文件形态、却像记忆、
 *     没被读成记忆的），历史目录列不出、版本读不出或解析不了、目录名和文件名认不出，名单快照里核实不了的条目，
 *     名单快照扫到、这一遍却没读到的记忆文件和历史版本（读的那一次没认出一个项目，不会报）。
 *  3. 每条记忆按它的作用域判：项目记忆看本项目的引用，全局记忆看全局和所有项目的引用；快照记录、历史版本同样按各自的作用域算。
 *     要看的目录有读不全的 → links-incomplete；快照表读不全、或读到的比名单快照扫到的少 → snapshots-incomplete；指向它的前提里有认不出的摘要 → premise-unrecognized。
 *     某一版被引用 = 有前提指向这个 id、摘要等于这一版的 premiseDigest（和写入时「被引用的当前版一定留档」同一个摘要函数）。
 *     候选按第 2 步读到的版本算，不用预筛时读到的。
 *  4. 删之前再取一次名单快照，和第 2 步的不一样就全部推迟（changed-during-scan）。
 *  5. 按 versionsToThin 的先后逐个删版本文件；中途出错就停在这条，记一条 warn（记忆 id、已删几版、出错原因），
 *     记 remove-failed，接着做下一条。剩下的是应保留集合的超集，下次按同一规则重算到同样的结果。
 * 推迟的（remove-failed、stopped 之外）整次合记一条 warn，因读不全推迟的带上第一个挡路的目录和原因。retention 是 keep-all 时直接返回空结果，不读任何文件。
 * shouldStop 为真时在下一个检查点（进段、完整核对之前、每个删除之前）停下，记一条 stopped，不再往下做。
 */
export async function thinHistory(deps: ThinDeps, scope: QueryScope, retention: HistoryRetention, now: number, log: MemoryLogger): Promise<ThinOutcome> {
  const { store } = deps
  const outcome: ThinOutcome = { removed: [], deferred: [] }
  if (retention.mode === 'keep-all') return outcome
  const isStopped = () => {
    if (deps.shouldStop?.() !== true) return false
    outcome.deferred.push({ reason: 'stopped' })
    return true
  }
  return store.writeSection(async () => {
    if (isStopped()) return outcome
    if (!store.isExclusive()) {
      log.warn('[plastic-memory] 写锁这次只在本进程内互斥，别的进程的写入拦不住，历史版本这次不疏化')
      return { removed: [], deferred: [{ reason: 'not-exclusive' }] }
    }
    const blockers: Blocker[] = []
    const plans = await plansOf(store, await store.readRaw(scope, { includeArchive: true }), retention, now, outcome, blockers)
    if (plans.length > 0 && isStopped()) {
      warnDeferred(outcome, blockers, log)
      return outcome
    }
    const decided = plans.length === 0 ? [] : await decide(deps, plans, retention, now, outcome, blockers)
    for (const { plan, versionIds } of decided) {
      if (!await removeVersions(store, plan, versionIds, log, outcome, isStopped)) break
    }
    warnDeferred(outcome, blockers, log)
    return outcome
  })
}

async function plansOf(store: ThinStore, read: ScopeReadResult, retention: HistoryRetention, now: number, outcome: ThinOutcome, blockers: Blocker[]): Promise<Plan[]> {
  const byDir = new Map<string, LocatedRecord[]>()
  for (const located of read.records) {
    const inDir = byDir.get(located.dir)
    if (inDir === undefined) byDir.set(located.dir, [located])
    else inDir.push(located)
  }
  const plans: Plan[] = []
  for (const [dir, located] of [...byDir].sort(([a], [b]) => (a < b ? -1 : 1))) {
    // 这一层读不全：读不出的那份可能就是同 id 还在用的副本，或者就是引用某一版的决定
    const unread = firstUnread({
      quarantined: read.quarantined.filter(q => isUnder(q.path, dir)),
      directoryNotes: read.directoryNotes.filter(n => isUnder(n.path, dir)),
      listedUnread: read.listedUnread?.filter(path => isUnder(path, dir)),
    })
    const ids = unread === undefined ? await store.history.memoryIds(dir).catch(() => undefined) : undefined
    if (ids === undefined) {
      outcome.deferred.push({ dir, reason: 'layer-incomplete' })
      blockers.push(unread ?? { dir: join(dir, HISTORY_DIR), why: UNLISTED_HISTORY })
      continue
    }
    const liveById = new Map<string, LocatedRecord>()
    for (const l of located) if (isLive(l) && !liveById.has(l.record.id)) liveById.set(l.record.id, l)
    const lives = ids.sort().flatMap(memoryId => {
      const live = liveById.get(memoryId)
      return live === undefined ? [] : [{ memoryId, layer: layerOf(live) }]
    })
    const listings = await inBatches(lives, ({ memoryId, layer }) => store.history.list(layer, memoryId))
    for (const [i, { memoryId, layer }] of lives.entries()) {
      const listing = listings[i]!
      if (!listing.isComplete) {
        outcome.deferred.push({ dir, memoryId, reason: 'history-incomplete' })
        blockers.push({ dir: historyDirOf(dir, memoryId), why: UNREAD_VERSION })
        continue
      }
      const own = listing.versions.filter(v => v.mergedFrom === undefined)
      if (versionsToThin(candidatesOf(own, () => false), retention, now).length > 0) plans.push({ dir, memoryId, layer })
    }
  }
  return plans
}

/** 列历史是逐个读文件：一条一条等太慢，按 HISTORY_BATCH 条一批并发。结果和 items 一一对应。 */
const HISTORY_BATCH = 32
async function inBatches<T, R>(items: readonly T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = []
  for (let i = 0; i < items.length; i += HISTORY_BATCH) out.push(...await Promise.all(items.slice(i, i + HISTORY_BATCH).map(fn)))
  return out
}

/** 版本 → 候选：写下时间取 writes 里最晚的 at，没有 writes 的为 undefined（只按结束时间算）。 */
const candidatesOf = (own: readonly HistoryVersion[], isPremise: (v: HistoryVersion) => boolean): ThinCandidate[] =>
  own.map(v => ({
    versionId: v.versionId,
    endedAt: v.endedAt,
    writtenAt: v.writes.length === 0 ? undefined : Math.max(...v.writes.map(w => w.at)),
    isPremise: isPremise(v),
  }))

/** 第 2–4 步：完整核对一遍，逐条判出要删的版本；核对途中目录有变化就全部推迟。 */
async function decide(deps: ThinDeps, plans: readonly Plan[], retention: HistoryRetention, now: number, outcome: ThinOutcome, blockers: Blocker[]): Promise<Array<{ plan: Plan; versionIds: string[] }>> {
  const { store } = deps
  const before = await store.census()
  const listing = await store.listWorkspaceDirs()
  const everything = await store.readRaw(undefined, { includeArchive: true })
  const shots = await deps.snapshots?.listChecked()

  // 每个作用域读没读全：读不全的路径落在哪个已知记忆目录下，就记到那个作用域；落不进任何一个（根目录、认不出的目录）就全都算没读全
  const scopeOfDir = new Map<string, string>([[store.globalDir, GLOBAL_SCOPE_KEY]])
  for (const entry of [...listing.entries, ...(listing.unreadable ?? [])]) scopeOfDir.set(entry.dir, entry.workspacePath)
  // 作用域键 → 第一处没读全的；undefined 是对谁都算的
  const blocked = new Map<string | undefined, Blocker>()
  const root = dirname(store.globalDir)
  const markBad = (path: string, why: string) => {
    const dir = [...scopeOfDir.keys()].find(d => isUnder(path, d))
    const key = dir === undefined ? undefined : scopeOfDir.get(dir)
    // 日志只说到目录：文件换成它所在的目录，根下的条目就是它自己
    if (!blocked.has(key)) blocked.set(key, { dir: dirname(path) !== root && /\.(md|json)$/.test(path) ? dirname(path) : path, why })
  }
  if (before === undefined) markBad(root, '取不到名单快照')
  for (const q of everything.quarantined) markBad(q.path, UNREAD_MEMORY)
  for (const n of everything.directoryNotes) if (isIncompleteNote(n)) markBad(n.path, UNREAD_DIR)
  for (const path of everything.listedUnread ?? []) markBad(path, UNREAD_MEMORY)
  for (const path of before?.unverified ?? []) markBad(path, '核实不了：断链、读不了、缺标记或名字认不出')
  // 伴生文件形态、却像记忆的文件，读取层读不出、解析不了时不报（当它不是记忆）：没被读成记忆的，就算没读全
  const readPaths = new Set(everything.records.map(l => l.filePath))
  for (const path of before?.fencedCompanions ?? []) if (!readPaths.has(path)) markBad(path, UNREAD_MEMORY)
  // 列项目目录、读全部记忆各自认一遍根下的项目，有一次没认出来不会报：名单快照扫到的记忆文件都要读到，所在目录也都要在清单里
  for (const path of before?.memoryFiles ?? []) {
    if (!scopeOfDir.has(memoryDirOf(path))) markBad(memoryDirOf(path), UNRECOGNIZED_DIR)
    else if (!readPaths.has(path)) markBad(path, UNREAD_MEMORY)
  }

  // 前提表：目标 id → 摘要和出处作用域（undefined = 认不出作用域，对谁都算）。引用可能出现的位置都算：记忆文件（顶层、.archive/），
  // 快照记录，每个目录里每条记忆的每个历史版本（按这次疏化之前的算，删掉的版本里的前提也算）。同一条里的每个前提都算
  const cites = new Map<string, Array<{ digest: string; from: string | undefined }>>()
  const addCites = (r: CitingRecord) => {
    const at = scopeOfMemory(r)
    for (const premise of r.premises ?? []) {
      const list = cites.get(premise.id) ?? []
      list.push({ digest: premise.digest, from: at === undefined ? undefined : scopeKey(at) })
      cites.set(premise.id, list)
    }
  }
  for (const located of everything.records) addCites(located.record)
  for (const shot of shots?.snapshots ?? []) for (const r of shot.data) addCites(r)
  const versionsOf = new Map<string, HistoryVersion[]>()
  for (const [dir, key] of scopeOfDir) {
    const layer: HistoryLayer = { dir, loc: key === GLOBAL_SCOPE_KEY ? { scope: 'global' } : { scope: 'workspace', workspacePath: key } }
    const ids = await store.history.memoryIds(dir).catch(() => undefined)
    if (ids === undefined) {
      markBad(join(dir, HISTORY_DIR), UNLISTED_HISTORY)
      continue
    }
    const reads = await inBatches(ids, memoryId => store.history.list(layer, memoryId))
    for (const [i, memoryId] of ids.entries()) {
      const read = reads[i]!
      if (!read.isComplete) markBad(historyDirOf(dir, memoryId), UNREAD_VERSION)
      versionsOf.set(`${dir}\u0000${memoryId}`, read.versions)
      for (const v of read.versions) addCites(v.record)
    }
  }
  // 名单快照扫到的历史版本同样都要读到：没进清单的项目、有一次列成不存在的历史目录，上面都不会报
  for (const { dir, memoryId, versionIds } of before?.histories ?? []) {
    const readIds = new Set(versionsOf.get(`${dir}\u0000${memoryId}`)?.map(v => v.versionId))
    if (!scopeOfDir.has(dir)) markBad(dir, UNRECOGNIZED_DIR)
    else if (!versionIds.every(id => readIds.has(id))) markBad(historyDirOf(dir, memoryId), UNREAD_VERSION)
  }

  // 快照表每个文件读成一份：前后名单没变时，读到的份数不少于扫到的文件数就是都读到了。按份数比，不按文件名：同步冲突留下的副本名字和 id 对不上
  const areShotsRead = shots?.isComplete === true && shots.snapshots.length >= (before?.snapshotFiles.length ?? 0)
  const decided: Array<{ plan: Plan; versionIds: string[] }> = []
  for (const plan of plans) {
    const live = everything.records.find(l => l.dir === plan.dir && l.record.id === plan.memoryId && isLive(l))
    if (live === undefined) continue   // 预筛之后被删了：软删中的不动
    const target = scopeOfMemory(live.record)
    const key = target === undefined ? undefined : scopeKey(target)
    const deferAs = (reason: ThinDeferReason, blocker?: Blocker) => {
      outcome.deferred.push({ dir: plan.dir, memoryId: plan.memoryId, reason })
      if (blocker !== undefined) blockers.push(blocker)
    }
    if (key === undefined) { deferAs('links-incomplete', { dir: plan.dir, why: '有记忆认不出作用域' }); continue }
    const blocker = blocked.get(undefined) ?? (key === GLOBAL_SCOPE_KEY ? [...blocked.values()][0] : blocked.get(key))
    if (blocker !== undefined) { deferAs('links-incomplete', blocker); continue }
    if (!areShotsRead) { deferAs('snapshots-incomplete', { dir: join(root, STATE_DIR, SNAPSHOTS_DIR), why: '快照没有都读到' }); continue }
    const relevant = (cites.get(plan.memoryId) ?? []).filter(c => key === GLOBAL_SCOPE_KEY || c.from === undefined || c.from === key)
    if (relevant.some(c => !isDigestShaped(c.digest))) { deferAs('premise-unrecognized'); continue }
    const cited = new Set(relevant.map(c => c.digest))
    // 候选按核对时读到的版本算（预筛之后版本文件可能被换过）
    const own = (versionsOf.get(`${plan.dir}\u0000${plan.memoryId}`) ?? []).filter(v => v.mergedFrom === undefined)
    const versionIds = versionsToThin(candidatesOf(own, v => cited.has(premiseDigest(v.record))), retention, now)
    if (versionIds.length > 0) decided.push({ plan, versionIds })
  }
  if (decided.length === 0) return decided

  // 删之前再取一次名单快照：和核对开始时不一样，说明核对途中有文件进出或被改，核对结果不作数
  const after = await store.census()
  if (before === undefined || after === undefined || after.fingerprint !== before.fingerprint) {
    for (const { plan } of decided) outcome.deferred.push({ dir: plan.dir, memoryId: plan.memoryId, reason: 'changed-during-scan' })
    return []
  }
  return decided
}

/** 删这条记忆要删的版本；停下（isStopped）时返回 false，调用方不再删后面的记忆。 */
async function removeVersions(
  store: ThinStore, plan: Plan, versionIds: readonly string[], log: MemoryLogger, outcome: ThinOutcome, isStopped: () => boolean,
): Promise<boolean> {
  const removed: string[] = []
  let isGoingOn = true
  for (const versionId of versionIds) {
    if (isStopped()) { isGoingOn = false; break }
    try {
      await store.history.remove(plan.layer, plan.memoryId, versionId)
    } catch (err) {
      log.warn(`[plastic-memory] 疏化 ${plan.memoryId} 的历史版本时删到一半出错（已删 ${removed.length} 版），剩下的下次再算`, err)
      outcome.deferred.push({ dir: plan.dir, memoryId: plan.memoryId, reason: 'remove-failed' })
      break
    }
    removed.push(versionId)
  }
  if (removed.length > 0) outcome.removed.push({ dir: plan.dir, memoryId: plan.memoryId, versionIds: removed })
  return isGoingOn
}

/** 推迟的（删到一半出错的已经各记过）合成一条 warn：每种原因几处，读不全的说第一个挡路的目录和原因。 */
function warnDeferred(outcome: ThinOutcome, blockers: readonly Blocker[], log: MemoryLogger): void {
  const counts = new Map<ThinDeferReason, number>()
  for (const d of outcome.deferred) if (d.reason !== 'remove-failed' && d.reason !== 'stopped') counts.set(d.reason, (counts.get(d.reason) ?? 0) + 1)
  if (counts.size === 0) return
  const detail = [...counts].map(([reason, n]) => `${reason} ${n} 处`).join('，')
  const [first] = blockers
  const where = first === undefined ? '' : `。第一个挡路的目录：${logLine(first.dir)}（${first.why}）`
  log.warn(`[plastic-memory] 有历史版本这次没疏化（${detail}），下次维护再算${where}`)
}

/**
 * 维护点的入口：先按 resolveHistoryRetention 校验配置原值；坏值这次不疏化（会删文件的路径上不退回缺省），
 * 记一条 warn，返回 undefined，不读任何文件。能用就调 thinHistory。快照冻结和记忆梦境的疏化一步都走它。
 */
export async function thinHistoryWith(deps: ThinDeps, scope: QueryScope, raw: RawHistoryRetention, now: number, log: MemoryLogger): Promise<ThinOutcome | undefined> {
  const resolved = resolveHistoryRetention(raw)
  if (!resolved.ok) {
    log.warn(resolved.problem)
    return undefined
  }
  return thinHistory(deps, scope, resolved.retention, now, log)
}
