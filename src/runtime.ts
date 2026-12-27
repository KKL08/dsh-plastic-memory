import { realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { MemoryLogger, MemoryStore } from './store.ts'
import type { MemoryRecord } from './record-schema.ts'
import { errorLogLine, maskDiagnostic } from './secrets.ts'
import { resolveLiveFirst, type DirectoryNote } from './storage/table.ts'
import { classifyListedUnread } from './storage/listed-unread.ts'
import { memoryRelativePath } from './storage/paths.ts'
import type { TypeRegistry } from './type-registry.ts'
import { thinHistory, type ThinSnapshots } from './history-thinning.ts'
import { DAY_MS, resolveHistoryRetention, type RawHistoryRetention } from './retention.ts'
import type { EvidenceLookupLevel } from './evidence-guidance.ts'
import { assembleSnapshot, overflowLevel, type IndexRead, type OverflowMode, type SnapshotUsage } from './snapshot.ts'
import type { OverflowLevel, SearchSource } from './contract-codes.ts'
import { relaxedCap, type FrozenSnapshot, type SnapshotOrigin } from './base/shapes.ts'
import { ledgerLabel, scopeOfLedger, scopeKey, scopeOfMemory, sameScope, scopeAt, sessionScopeOf, visibleScope, type Scope } from './scope.ts'
import type { RecentChangeLog, RecentChangeRow } from './storage/recent-changes.ts'
import type { CallerIdentity } from './capabilities/caller-identity.ts'
import type { SessionProjectSource } from './capabilities/project-attribution.ts'
import { formatChangeNotice, NOTICE_ITEM_LIMIT, type ChangeNotice, type ChangeNoticeItem } from './snapshot-message.ts'

/** 每次冻结最多清这么多条过期的改前快照：平时过期的没几条，积了很多时分几次清完，不让一次冻结等太久。 */
const SNAPSHOT_SWEEP_BATCH = 50

/**
 * 快照的预读：global + 当前 workspace 顶层的 active 记录（同 id 按取舍规则留一份，口径同 queryScope 的默认查询），
 * 外加 id → 文件路径（相对记忆根目录：`<目录名>/<文件名>`），索引行末尾用它。走 readRaw 是为了拿到文件路径——
 * queryScope 只回记录。同一次读取的读不出的文件数（坏文件加断链等，见 classifyListedUnread）给冷启动文案用；读不出的目录（unreadableNotes）给注入说明和日志用。
 * 再读两个作用域的主题索引（只读，不核对、不写）：读不出的那一层记下原因，注入里这一层不按主题分组。
 * usesGlobal：会话用不用全局记忆，不给按用；不用时全局的记录和索引都不读，没有项目就什么都不读。
 */
export async function prereadSnapshot(store: MemoryStore, workspacePath: string | undefined, usesGlobal?: boolean): Promise<{
  records: MemoryRecord[]; files: Map<string, string>; quarantinedCount: number; unreadable: boolean; unreadableNotes: DirectoryNote[]
  indexes: { global?: IndexRead; workspace?: IndexRead }; indexErrors: unknown[]
}> {
  const session = sessionScopeOf({ workspacePath, usesGlobal })
  const read = await store.readRaw(visibleScope(session))
  const unreadableNotes = read.directoryNotes.filter(note => note.code === 'dir-unreadable')
  const located = resolveLiveFirst(read.records, { workspacePath }).filter(l => l.record.status === 'active')
  const indexErrors: unknown[] = []
  const readIndexOf = async (scope: Scope): Promise<IndexRead> => {
    try {
      return { kind: 'read', files: await store.readIndex(scope) }
    } catch (err) {
      indexErrors.push(err)
      return { kind: 'unreadable' }
    }
  }
  const indexes = {
    ...(session.usesGlobal ? { global: await readIndexOf({ kind: 'global' }) } : {}),
    ...(workspacePath === undefined ? {} : { workspace: await readIndexOf({ kind: 'workspace', workspacePath }) }),
  }
  return {
    records: located.map(l => l.record),
    files: new Map(located.map(l => [l.record.id, memoryRelativePath(l.dir, l.filePath)])),
    // 读不出的文件数和待处理卡同一口径：坏文件，加上分类后留下的断链、不是普通文件的
    quarantinedCount: read.quarantined.length + (await classifyListedUnread(read.listedUnread ?? [])).length,
    unreadable: unreadableNotes.length > 0, unreadableNotes, indexes, indexErrors,
  }
}

/**
 * session 内冻结的 snapshot 缓存，按 session 隔离（WeakMap）。
 * 构建只发生在 assemble（hosts/dsh/apply.ts 的发送点调用：pre-step、请求重试）：等 workspace 解析落定或超时 →
 * 缓存缺失或已过期则先做维护点（global + 当前 workspace，含整份核对主题索引；同一个冻结点最多一次）→
 * 预读可见记录和两层主题索引、组装、冻结 → 带入全文的 core 记忆计召回（每会话每条一次）。
 * 冷启动文案由组装在可见集合为空时产出。发送点只在需要时调 assemble，冻结即等于模型可见。
 * compaction 成功结束只标过期（markCompacted）不清空，失败的不标；过期的冻结内容留到下一次组装覆盖，期间 injectedCore 照常可读，
 * 中途被作废的构建也不会覆盖它（见 build 的代次核对）。
 * 每次冻结记下快照来历（会话视图的 origin）：首次冻结是对话开始时，会话已有更早的轮时（重启后续上、插件重载）是重新带入；
 * 成功压缩后的下一次冻结是压缩后；其他重建沿用上一次。
 * workspacePath 走 pull + memoize：assemble 发现某 session 未解析时触发一次解析并限时等待（同 session 去重），
 * HMR 后存量 session 也能自愈；session/created 只做 eager 预热（prewarm）。
 * 缓存存原文，出口不转义：快照走自有消息，不经宿主模板插值。
 */
/** 超限提醒的账本（PendingDecisionsStore 满足它）：按项目同步当前档位，返回账本是否有变化。 */
export interface OverflowLedger {
  syncOverflow(scope: string, level: OverflowLevel | undefined, now: number, summary: string): Promise<boolean>
}

/** 快照冻结时交给 onFrozen 的信息：会话视图除 sessionId、savedIds 外的全部字段，外加超限账本这次有没有变（变了要重写待处理 / 健康视图）。 */
export type FrozenSnapshotInfo = FrozenSnapshot & { overflowChanged: boolean }

/** 写进账本的超限说明（给 agent 和日志看；界面文案由客户端按结构渲染）。 */
function overflowSummary(level: OverflowLevel, usage: SnapshotUsage, budget: number): string {
  return level.mode === 'relax'
    ? `带入记忆约 ${usage.usedTokens} token，超出上限 ${budget}，已自动放宽到 ${relaxedCap(budget, level.tier)}`
    : `带入记忆约 ${usage.usedTokens} token，已用到上限 ${budget} 的 95%${usage.omittedCount > 0 ? `，${usage.omittedCount} 条没带入` : ''}`
}

/**
 * 快照缓存读宿主会话要的三样。hasEarlierTurns 在本实例第一次冻结某会话时问一次（已有更早的轮，来历记为重新带入）；
 * ownSessionIdOf 每次构建现问（注入带上持久型子会话自己创建的待确认记录）；workspaceOf 在未解析的会话自愈时问一次。
 */
export type SnapshotHost = Pick<CallerIdentity, 'hasEarlierTurns' | 'ownSessionIdOf'> & SessionProjectSource

/** 冻结时维护和疏化的范围。后台清理，不看会话的开关，全局恒算在内：跟着开关走，不用全局的宿主里全局那层就没人维护。 */
const cleanupScope = (workspacePath: string | undefined) => visibleScope({ workspacePath, usesGlobal: true })

/** 冻结点疏化同一个范围的最短间隔。 */
export const THIN_INTERVAL_MS = DAY_MS

export interface SnapshotCacheDeps {
  store: MemoryStore
  registry: TypeRegistry
  budget: number
  memoryRoot?: string
  evidenceLookup?: EvidenceLookupLevel
  /** 记忆带原话、检索来源：下钻引导按它们选文案（见 evidenceGuidance）。 */
  memoryQuotes?: boolean
  searchSource?: SearchSource
  /** 超出上限的处理，缺省 relax（与配置默认一致）。 */
  overflow?: OverflowMode
  /** 宿主的会话搜索工具已启用：注入说明补一句。宿主目前不告诉插件这个工具是否启用，先不提：核心装配不传，恒为缺省。 */
  sessionSearch?: boolean
  /** 给出时，每次冻结按会话所属项目（无项目为 'global'）同步超限提醒。 */
  overflowLedger?: OverflowLedger
  /**
   * history.* 配置原值（接线层给 getter，每个冻结点现读）。给了就在冻结点的维护做成、快照冻结交出之后，在后台疏化历史版本
   * （thinHistory），同一个范围真疏化完之后一天内不再做（THIN_INTERVAL_MS）；缺省不疏化。疏化要看快照里的前提：snapshots 不带 listChecked 时这次推迟。
   */
  historyRetention?: RawHistoryRetention
  /** 改前快照的清扫口：每次冻结清一批过了保留窗口的。listChecked 给疏化看快照记录里的前提。 */
  snapshots?: { sweep(now: number, limit?: number): Promise<void> } & Partial<ThinSnapshots>
  /** 记忆梦境运行前快照的清扫口（governance/dream-snapshots.ts）：每次冻结清各范围过了保留期的包、用完的说明、崩溃留下的临时包。 */
  dreamSnapshots?: { sweep(now: number): Promise<void> }
  /** 冻结之后调用（会话视图的写入口，接线在 hosts/dsh/apply.ts）。失败只记日志。 */
  onFrozen?: (session: object, info: FrozenSnapshotInfo) => void | Promise<void>
  /** 宿主会话。缺省（纯测试场景）时不自愈解析项目、来历按新开、不带本会话的待确认记录。 */
  host?: SnapshotHost
  /** 会话用不用全局记忆，预读按它（宿主统一定，不随会话变）；不给按用（见 sessionScopeOf）。 */
  usesGlobal?: boolean
  /** 日志注入口，缺省回退 console（见 store.ts MemoryLogger）。 */
  log?: MemoryLogger
  /** 组装（有效期判定）、超限同步、计召回用的时钟，缺省取当前时间。 */
  now?: () => number
  /**
   * 最近改动记录（操作日志库）：冻结时记下起点序号，发送点按它查之后别处改了哪几条（changeNotice）。
   * 缺省（纯测试场景）时不记起点，changeNotice 恒为 undefined。
   */
  recentChanges?: RecentChangeLog
  /**
   * 项目 workspacePath 里另有规定的全局记忆：全局记忆 id → 标注。接线层读例外表、按这次预读的记录 records 和 now 核对；
   * 冻结和超限重算都在组装之前调，只在项目解析出来、目录都读得出时调。缺省（纯测试场景）没有标注。
   */
  exceptionNotesOf?: (workspacePath: string, records: readonly MemoryRecord[], now: number) => ReadonlyMap<string, string>
}

/** 冻结快照的来历（会话视图的 origin、compactedAt）。 */
type Origin = { origin: SnapshotOrigin; compactedAt?: number }

export class SnapshotCache {
  /** 冻结快照与冻结时的代次；代次落后于 generations 即为过期（下一次组装才覆盖）。
   *  core：快照里带入全文的 core 记忆，id → 带入时的正文（检索据此省略重复正文）。 */
  private cache = new WeakMap<object, { text: string; generation: number; core: ReadonlyMap<string, string>; origin: Origin }>()
  /** 成功压缩结束、还没被冻结认领的会话 → 压缩结束时刻。下一次冻结的来历记为压缩后，随即清掉。 */
  private compactions = new WeakMap<object, number>()
  /** 每次 markStale 加一（缺省 0）。构建开始时记下代次，写缓存前核对：中途被标过期的构建结果不进缓存。 */
  private generations = new WeakMap<object, number>()
  /** 全体代次：每次 markAllStale 加一，计入每个会话的代次。 */
  private epoch = 0
  /** 值为 undefined 表示"已解析、无工作目录"（无 cwd 或目录已不存在）；键不存在表示"还没解析完" */
  private workspacePaths = new WeakMap<object, string | undefined>()
  /** 每个 session 已计过召回的记忆 id（快照冻结与检索命中共用）。语义是"每会话每条计一次"：
   * markStale 不清它，压缩重建、重复检索都不重复计数，否则 recallCount 会从"被多少会话用过"膨胀成
   * "组装、检索过多少次"。随 session 对象回收；进程重启或热重载后从空开始，续上的会话会再计一次。 */
  private recalled = new WeakMap<object, Set<string>>()
  /** 在途 lazy 解析（按 session memoize 的 Promise）：防同一 session 重发解析，且可被 awaitResolved 等待。 */
  private resolving = new WeakMap<object, Promise<void>>()
  /** 本运行期记过日志、还没恢复的读不出目录：路径 → 当时的说明、哪些读取范围（账本标签）看到过它。
   *  同一目录同一原因不重复记；看到过它的范围再读时它不在了，记一行恢复。 */
  private unreadableDirs = new Map<string, { text: string; scopes: Set<string> }>()
  /** 会话 → 这个冻结点（首次、压缩后、配置变化之间）的那次维护：代次和它的 Promise。同代次的组装共用它，进行中的等它做完；
   *  做完了就算维护过，有目录读不出、文本没冻结时后面的发送点重读重组但不再维护。失败的清掉，下一次构建再试；代次一变就又可以维护。 */
  private maintenance = new WeakMap<object, { generation: number; run: Promise<void>; isThinDue: boolean }>()
  /** 在后台跑着的疏化（thinningIdle、dispose 等它们）。 */
  private thinning = new Set<Promise<void>>()
  /** 正在疏化的范围：同一范围同时只跑一次，别的冻结点这时跳过。 */
  private thinningScopes = new Set<string>()
  /**
   * 每个范围（冻结点维护的那个可见范围）上次真疏化完的时刻：只在本进程内记，跳过一次只会多留版本。
   * 没有真正疏化的（全部保留、配置坏了、有推迟或中途停下、抛错）不记；history.* 变了由 resetThinning 清空，
   * 当时在途的那次做完也不记回去。
   */
  private thinnedAt = new Map<string, number>()
  /** resetThinning 每调一次加一：疏化开始时记下，做完时变了就不记 thinnedAt（按旧配置做的那次不占新配置的额度）。 */
  private thinGeneration = 0
  /** dispose 之后为真：不再启动疏化，在途的在下一个删除之前停下。 */
  private isDisposed = false

  private notices = new WeakMap<object, { after: number | undefined; injected: Map<string, number>; scopes: string[]; departed: Map<string, RecentChangeRow> }>()

  private deps: SnapshotCacheDeps
  private readonly log: MemoryLogger

  constructor(deps: SnapshotCacheDeps) {
    this.deps = deps
    this.log = deps.log ?? console
  }

  setWorkspacePath(session: object, path: string | undefined): void {
    this.workspacePaths.set(session, path)
  }

  /** 未解析 session 的自愈：触发一次异步解析并落缓存（同 session 去重、可等待）。
   *  纯测试场景（未注入 host）时不做事，维持"等 setWorkspacePath 显式喂"的现行为。 */
  private ensureResolving(session: object): Promise<void> | undefined {
    const host = this.deps.host
    if (!host || this.workspacePaths.has(session)) return undefined
    let pending = this.resolving.get(session)
    if (!pending) {
      pending = host.workspaceOf(session)
        .then(path => this.setWorkspacePath(session, path))
        .catch(() => this.setWorkspacePath(session, undefined))
        .finally(() => this.resolving.delete(session))
      this.resolving.set(session, pending)
    }
    return pending
  }

  /** session/created 的 eager 预热：只触发 workspace 解析（与 awaitResolved 共用同一份 memoize），
   *  不组装——快照仍在首个发送点组装时冻结。 */
  prewarm(session: object): void {
    this.ensureResolving(session)
  }

  /** 只等 workspace 解析落定或超时，不组装。 */
  async awaitResolved(session: object, timeoutMs = 1500): Promise<void> {
    const pending = this.ensureResolving(session)
    if (!pending) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([pending, new Promise<void>(r => { timer = setTimeout(r, timeoutMs) })])
    clearTimeout(timer)
  }

  /** 发送点的入口，返回本次的快照文本（原文）。
   *  解析落定：缓存存在且未过期直接用；否则读盘组装、冻结、计召回（每会话每条一次）。
   *  解析超时（或未注入 resolver 且未显式喂）：global-only 临时文本，只给本次用，不冻结、不计召回。
   *  有目录读不出：同样只给本次用，不冻结、不计召回、不做超限同步，下一个发送点重读；这个冻结点维护过就不再维护。
   *  组装失败只记日志、回 undefined（这次不发），已冻结的旧快照不动，不拖垮宿主这一步。
   *  构建期间被标过期就按新代次重建，连续作废到上限回 undefined（这次不发），保证发出去的都冻结过。 */
  async assemble(session: object, timeoutMs = 1500): Promise<string | undefined> {
    await this.awaitResolved(session, timeoutMs)
    try {
      return await this.build(session)
    } catch (err) {
      this.log.error('[plastic-memory] 快照组装失败:', err)
      return undefined
    }
  }

  /** 会话的当前代次：本会话的 markStale 次数加全体的 markAllStale 次数。 */
  private generationOf(session: object): number {
    return (this.generations.get(session) ?? 0) + this.epoch
  }

  private async build(session: object, retries = 2, isRebuild = false): Promise<string | undefined> {
    const generation = this.generationOf(session)
    const cached = this.cache.get(session)
    if (cached && cached.generation === generation) return cached.text
    const isResolved = this.workspacePaths.has(session)
    const workspacePath = isResolved ? this.workspacePaths.get(session) : undefined
    // 上限、超限处理、溯源档位可能是用时读配置的 getter：一次构建只取一次值，组装与冻结后的超限同步用同一份
    const deps = { ...this.deps }
    const now = deps.now?.() ?? Date.now()
    // 快照冻结是维护点（写入只处理自己动到的文件，读路径不写盘；手编回写、归档搬家、过期清扫、整份核对索引都在这里做）：
    // 先对 global + 当前 workspace 做维护，再读索引和记忆组装，注入看到的是刚核对过的索引。工作目录没解析出来时不维护；
    // 维护失败只记日志，照常读索引组装。同一个冻结点的并发组装等同一次维护做完；这个冻结点已经维护过
    // （目录读不出没冻结、下一个发送点重建）时不再维护。作废重建不另起维护，但等这一代已经在跑的那次做完再读
    if (isResolved) await (isRebuild ? this.maintenanceOf(session, generation) : this.maintainOnce(session, generation, workspacePath))
    // 预读范围：只读 active，global + 当前 workspace（未解析时 global-only）；同一次读取的隔离文件数给冷启动文案用
    const changeStart = isResolved ? deps.recentChanges?.latestChangeSeq() : undefined
    const preread = await prereadSnapshot(deps.store, workspacePath, deps.usesGlobal)
    this.reportUnreadable(workspacePath, preread.unreadableNotes)
    this.reportIndexErrors(preread.indexErrors)
    const exceptionNotes = isResolved && !preread.unreadable ? this.exceptionNotesFor(workspacePath, preread.records, now) : undefined
    const { text, coreIds, indexArea: _indexArea, ...usage } = assembleSnapshot({ ...deps, ...preread, workspacePath, now, ownSessionId: deps.host?.ownSessionIdOf(session), exceptionNotes })
    // 有目录读不出时这份不完整：冻结了会一直挂在会话里，计召回、超限同步也会按缺了的用量算
    if (!isResolved || preread.unreadable) return text
    // 构建期间被标过期（压缩、配置热更新）：这份作废，按新代次重建，冻结后再交出去，模型看到的就是冻结的那份。
    // 连续作废到上限还不稳定，这次不给文本，下一个发送点再来；不交出没冻结的文本
    if (this.generationOf(session) !== generation) return retries > 0 ? this.build(session, retries - 1, true) : undefined
    // 同代次的并发构建：先落定的那份为准，保证冻结内容一致
    const landed = this.cache.get(session)
    if (landed && landed.generation === generation) return landed.text
    const contentOf = new Map(preread.records.map(r => [r.id, r.content]))
    // 来历：有没认领的成功压缩就是压缩后；其他重建文本变了（发送点会补发）是对话中重新带入，没变就沿用上一份冻结的；
    // 本实例第一次冻结时看会话有没有更早的轮
    const compactedAt = this.compactions.get(session)
    const origin: Origin = compactedAt !== undefined ? { origin: 'compacted', compactedAt }
      : landed === undefined ? { origin: this.deps.host?.hasEarlierTurns(session) ? 'resumed' : 'start' }
        : landed.text === text ? landed.origin : { origin: 'refreshed' }
    this.compactions.delete(session)
    this.cache.set(session, { text, generation, core: new Map(coreIds.map(id => [id, contentOf.get(id)!])), origin })
    const records = new Map(preread.records.map(record => [record.id, record]))
    const injected = new Map<string, number>()
    const scopes = new Set<string>()
    for (const [order, id] of usage.injectedIds.entries()) {
      const scope = scopeKey(scopeOfMemory(records.get(id)!)!)
      scopes.add(scope)
      injected.set(JSON.stringify([scope, id]), order)
    }
    this.notices.set(session, { after: changeStart, injected, scopes: [...scopes], departed: new Map() })
    await this.markRecalled(session, coreIds)
    // 冻结之后清一批过期的改前快照，再清各范围过期的运行前快照；两样各自失败只记日志，互不耽误，也不拖垮注入
    try {
      await this.deps.snapshots?.sweep(now, SNAPSHOT_SWEEP_BATCH)
    } catch (err) {
      this.log.error('[plastic-memory] 清理过期的改前快照失败:', err)
    }
    try {
      await this.deps.dreamSnapshots?.sweep(now)
    } catch (err) {
      this.log.error('[plastic-memory] 清理过期的运行前快照失败:', err)
    }
    await this.afterFreeze(deps, session, workspacePath, now, { ...usage, ...origin, coreIds })
    this.thinAfterFreeze(session, generation, workspacePath)
    return text
  }

  /** 这一代已经开始的那次维护（在跑的等它，跑完的立即返回）；这一代还没有维护时立即返回。 */
  private maintenanceOf(session: object, generation: number): Promise<void> {
    const current = this.maintenance.get(session)
    return current?.generation === generation ? current.run : Promise.resolve()
  }

  /**
   * 这个冻结点的维护：同会话同代次只跑一次，并发的组装等同一次做完。失败只记日志，并清掉记录，下一次构建再试。
   * 维护（含整份核对）做成了才记下这一代该疏化（isThinDue），由冻结之后的 thinAfterFreeze 接着做；维护抛错就不疏化。
   */
  private maintainOnce(session: object, generation: number, workspacePath: string | undefined): Promise<void> {
    const current = this.maintenance.get(session)
    if (current?.generation === generation) return current.run
    const scope = cleanupScope(workspacePath)
    const entry = { generation, run: Promise.resolve(), isThinDue: false }
    const run = this.deps.store.maintain(scope).then(() => { entry.isThinDue = true }).catch((err: unknown) => {
      this.log.error('[plastic-memory] 记忆目录维护失败:', err)
      if (this.maintenance.get(session)?.run === run) this.maintenance.delete(session)
    })
    entry.run = run
    this.maintenance.set(session, entry)
    return run
  }

  /**
   * 快照冻结交出之前调：这一代的维护做成了就在后台疏化同一范围，不等它（疏化要拿写锁、可能读很多历史，不拖住这次注入）。
   * 一代只疏化一次；作废重建的那次不疏化，下一个冻结点再做。疏化抛错只记日志，不按维护失败处理（维护记录照留）。
   */
  private thinAfterFreeze(session: object, generation: number, workspacePath: string | undefined): void {
    if (this.isDisposed) return
    const entry = this.maintenance.get(session)
    if (entry?.generation !== generation || !entry.isThinDue) return
    entry.isThinDue = false
    const run = this.thinAfterMaintain(cleanupScope(workspacePath)).catch((err: unknown) => {
      this.log.error('[plastic-memory] 疏化历史版本失败:', err)
    })
    this.thinning.add(run)
    void run.then(() => { this.thinning.delete(run) })
  }

  /** 在后台跑着的疏化都做完（没有在跑的立即返回）。 */
  async thinningIdle(): Promise<void> {
    while (this.thinning.size > 0) await Promise.all(this.thinning)
  }

  /**
   * 插件卸载时调：之后不再启动疏化；在途的疏化在下一个删除之前停下，返回时它们都已停下，卸载完成后不会再删文件。
   * 卸载要等的最多是在途疏化走到下一个检查点（当前这一个删除，或核对途中正在读的那一段）。
   */
  dispose(): Promise<void> {
    this.isDisposed = true
    return this.thinningIdle()
  }

  /** history.* 配置变了：清掉节流记录，各范围的下一次冻结按新配置疏化。 */
  resetThinning(): void {
    this.thinGeneration += 1
    this.thinnedAt.clear()
  }

  /**
   * 冻结之后的疏化：同一个范围距上次真疏化完不到一天就跳过（时钟往回拨了不算跳过），同一范围正在疏化也跳过。
   * 配置先校验：打开清理而天数坏了，这次不疏化、记 warn；没打开清理（全部保留）什么都不做。这两种和有推迟、中途停下的一样不记节流，下一次冻结再来。
   * 真去疏化时 thinHistory 从头完整核对，不沿用上次的核对结果。快照表没给 listChecked 时按快照读不全算：这次推迟，记 warn。
   */
  private async thinAfterMaintain(scope: ReturnType<typeof cleanupScope>): Promise<void> {
    const raw = this.deps.historyRetention
    if (raw === undefined) return
    const resolved = resolveHistoryRetention(raw)
    if (!resolved.ok) {
      this.log.warn(resolved.problem)
      return
    }
    if (resolved.retention.mode === 'keep-all') return
    const now = this.deps.now?.() ?? Date.now()
    const key = scope.workspacePath ?? ''
    const last = this.thinnedAt.get(key)
    if (last !== undefined && now >= last && now - last < THIN_INTERVAL_MS) return
    if (this.thinningScopes.has(key)) return
    this.thinningScopes.add(key)
    const generation = this.thinGeneration
    try {
      const listChecked = this.deps.snapshots?.listChecked?.bind(this.deps.snapshots)
      const snapshots: ThinSnapshots = { listChecked: listChecked ?? (async () => ({ snapshots: [], isComplete: false })) }
      const outcome = await thinHistory({ store: this.deps.store, snapshots, shouldStop: () => this.isDisposed }, scope, resolved.retention, now, this.log)
      if (generation === this.thinGeneration && outcome.deferred.every(d => d.reason === 'remove-failed')) this.thinnedAt.set(key, now)
    } finally {
      this.thinningScopes.delete(key)
    }
  }

  /** 冻结之后：同步超限提醒、交出会话视图的原料。都是旁路，失败只记日志。 */
  private async afterFreeze(
    deps: SnapshotCacheDeps, session: object, workspacePath: string | undefined, now: number,
    usage: SnapshotUsage & Origin & { coreIds: string[] },
  ): Promise<void> {
    const { budget, overflowLedger, onFrozen } = deps
    const mode = deps.overflow ?? 'relax'
    let overflowChanged = false
    try {
      if (overflowLedger) {
        const level = overflowLevel(mode, usage.usedTokens, budget)
        const scope: Scope = workspacePath === undefined ? { kind: 'global' } : { kind: 'workspace', workspacePath }
        overflowChanged = await overflowLedger.syncOverflow(ledgerLabel(scope), level, now, level ? overflowSummary(level, usage, budget) : '')
      }
      await onFrozen?.(session, {
        ...(workspacePath !== undefined ? { workspacePath } : {}),
        frozenAt: now, budget, overflowMode: mode, ...usage, overflowChanged,
      })
    } catch (err) {
      this.log.error('[plastic-memory] 快照冻结后的超限同步或会话视图失败:', err)
    }
  }

  /**
   * 上限或超限处理改了：按当前配置与磁盘内容重算这些项目（无项目为 'global'）的用量、同步超限提醒，不等下一次冻结。
   * 用量的算法与冻结时同一条路（预读可见记录 → 组装），回到上限以内的提醒当场了结。
   */
  async resyncOverflow(scopes: Iterable<string>): Promise<void> {
    const deps = { ...this.deps }
    if (!deps.overflowLedger) return
    const mode = deps.overflow ?? 'relax'
    const now = deps.now?.() ?? Date.now()
    for (const scope of new Set(scopes)) {
      const own = scopeOfLedger(scope)
      const workspacePath = own.kind === 'global' ? undefined : own.workspacePath
      // 同一套组装：只读，不维护
      const preread = await prereadSnapshot(deps.store, workspacePath, deps.usesGlobal)
      this.reportUnreadable(workspacePath, preread.unreadableNotes)
      this.reportIndexErrors(preread.indexErrors)
      // 读不出时用量不准：不动这个范围的提醒，等目录恢复后的下一次冻结或重算
      if (preread.unreadable) continue
      const exceptionNotes = this.exceptionNotesFor(workspacePath, preread.records, now)
      const { text: _text, coreIds: _coreIds, indexArea: _indexArea, ...usage } = assembleSnapshot({ ...deps, ...preread, workspacePath, now, exceptionNotes })
      const level = overflowLevel(mode, usage.usedTokens, deps.budget)
      await deps.overflowLedger.syncOverflow(scope, level, now, level ? overflowSummary(level, usage, deps.budget) : '')
    }
  }

  /** 本项目另有规定的标注（见 SnapshotCacheDeps.exceptionNotesOf）。没有项目时没有；读表、核对出错按没有标注处理，记日志。 */
  private exceptionNotesFor(workspacePath: string | undefined, records: readonly MemoryRecord[], now: number): ReadonlyMap<string, string> | undefined {
    if (workspacePath === undefined || this.deps.exceptionNotesOf === undefined) return undefined
    try {
      return this.deps.exceptionNotesOf(workspacePath, records, now)
    } catch (err) {
      this.log.warn('[plastic-memory] 读例外表失败，这次注入不带「本项目另有规定」的标注:', errorLogLine(err))
      return undefined
    }
  }

  /** 主题索引读不出：记一行日志（遮盖密钥），注入里那一层不按主题分组。 */
  private reportIndexErrors(errors: readonly unknown[]): void {
    for (const err of errors) this.log.warn('[plastic-memory] 主题索引读取失败，这一层的注入没按主题分组:', maskDiagnostic(String(err)).replace(/[\r\n]+/g, ' '))
  }

  /** 读不出的目录记日志（遮盖密钥）：新出现或原因变了的记一行失败；这个读取范围看到过、这次不在了的记一行恢复。 */
  private reportUnreadable(workspacePath: string | undefined, notes: readonly DirectoryNote[]): void {
    const scope = ledgerLabel(workspacePath === undefined ? { kind: 'global' } : { kind: 'workspace', workspacePath })
    const changed: DirectoryNote[] = []
    for (const note of notes) {
      const seen = this.unreadableDirs.get(note.path)
      if (seen?.text === note.text) { seen.scopes.add(scope); continue }
      this.unreadableDirs.set(note.path, { text: note.text, scopes: new Set([scope]) })
      changed.push(note)
    }
    const failing = new Set(notes.map(n => n.path))
    const recovered = [...this.unreadableDirs].filter(([path, seen]) => !failing.has(path) && seen.scopes.has(scope)).map(([path]) => path)
    for (const path of recovered) this.unreadableDirs.delete(path)
    const oneLine = (text: string) => maskDiagnostic(text).replace(/[\r\n]+/g, ' ')
    if (changed.length > 0) this.log.warn('[plastic-memory] 记忆目录读取失败:', oneLine(changed.map(n => n.text).join('；')))
    if (recovered.length > 0) this.log.info('[plastic-memory] 记忆目录恢复可读:', oneLine(recovered.join('；')))
  }

  /** 该会话当前冻结快照（过期的也算，下一次组装前它仍是模型最后看到的那份）里带入全文的 core 记忆；没有冻结快照回 undefined。 */
  injectedCore(session: object): ReadonlyMap<string, string> | undefined {
    return this.cache.get(session)?.core
  }

  /**
   * 发送点的变化通知：这个会话最近一次冻结（过期的也算，直到下一次冻结覆盖它）注入过的记忆里，起点序号之后被别的会话或后台改过的，
   * 拼成一条通知；没有要说的、没有冻结过、最近改动记录读不出时回 undefined。
   * sessionId 是这个会话的 id（宿主 header.id）：最近一行是它自己写的记忆跳过；缺省时不跳过任何行。
   * 只读：读最近改动记录、按「作用域 + id」读当下的记忆，不写盘。读成了就把本会话的起点推到这次读到的位置，
   * 读不出不推进（下个发送点再试）。规则：
   *  - 注入过的 = 冻结时必读全文和成员行带入的记忆，按「作用域 + id」认，全文的排前，其余按注入顺序；最多列 NOTICE_ITEM_LIMIT 条。
   *    注入清单为空时不发；只查注入清单里出现过的作用域。
   *  - 每条记忆按它在本作用域里最新的那一行定说法；最新一行是本会话写的跳过。
   *  - 内容改动读当下的记忆给名称和摘要；读不出、找不到、已不在用时说读不到，不说已删除。
   *  - 起点早于这些作用域挤掉的最大序号、库里最大序号小于起点（库换了新的）、冻结时没读到起点、注入过的记忆碰上读不出的行
   *    （不认识的改动、缺去向的移走）：末尾说另有改动未列出。
   *  - 库换了新的：起点直接改成新库的最大序号（可以变小）；其余情形起点只往大推。
   */
  async changeNotice(session: object, sessionId: string | undefined): Promise<ChangeNotice | undefined> {
    const state = this.notices.get(session)
    const log = this.deps.recentChanges
    if (state === undefined || state.injected.size === 0 || log === undefined) return undefined
    const after = state.after
    let read = log.changesSince(state.scopes, after ?? 0)
    if (read === undefined) return undefined
    const replaced = after !== undefined && read.latestSeq < after
    if (replaced) {
      read = log.changesSince(state.scopes, 0)
      if (read === undefined) return undefined
    }
    // 在读取记忆让出执行权之前认领本批序号，旧库的慢读取不能覆盖新库起点。
    if (this.notices.get(session) === state) {
      state.after = replaced ? read.latestSeq : Math.max(state.after ?? 0, read.latestSeq)
    }
    let hasUnlisted = after === undefined || replaced || state.scopes.some(scope => read!.prunedThrough[scope]! > after)
    const latest = new Map<string, RecentChangeRow>()
    if (after !== undefined) {
      for (const row of read.rows) {
        const key = JSON.stringify([row.scope, row.memoryId])
        if (state.injected.has(key)) latest.set(key, row)
      }
    }
    // 恢复不新增改动行；已通知离开在用的条目要继续核对，才能更正旧通知。
    const departed = state.departed
    if (replaced) departed.clear()
    for (const key of latest.keys()) departed.delete(key)
    const selected: Array<{ row: RecentChangeRow; order: number }> = []
    for (const [key, row] of latest) {
      if (sessionId !== undefined && row.session === sessionId) continue
      if (!['content', 'deleted', 'superseded', 'moved'].includes(row.change) || (row.change === 'moved' && row.movedTo === undefined)) {
        hasUnlisted = true
        continue
      }
      selected.push({ row, order: state.injected.get(key)! })
    }
    selected.sort((a, b) => a.order - b.order)
    const freshCount = selected.length
    for (const [key, row] of departed) selected.push({ row, order: state.injected.get(key)! })
    const items: ChangeNoticeItem[] = []
    for (const { row } of selected.slice(0, NOTICE_ITEM_LIMIT)) {
      const id = row.memoryId
      const key = JSON.stringify([row.scope, id])
      const isPreviouslyNotified = departed.has(key)
      let record: MemoryRecord | undefined
      let isUnreadable = false
      try { record = await this.deps.store.get(id, scopeOfLedger(row.scope)) } catch { isUnreadable = true }
      departed.delete(key)
      if (row.change !== 'content' && record?.status !== 'active') departed.set(key, row)
      if (record?.status === 'active') {
        items.push({ kind: 'content', record })
      } else if (isPreviouslyNotified) {
        continue
      } else if (isUnreadable || row.change === 'content') {
        items.push({ kind: 'unreadable', id })
      } else if (row.change === 'moved') {
        const target = scopeOfLedger(row.movedTo!)
        items.push({ kind: 'moved', id, to: target.kind === 'global' ? 'global' : sameScope(target, scopeAt(this.workspacePaths.get(session))) ? 'this-project' : 'other-project' })
      } else {
        items.push({ kind: row.change as 'deleted' | 'superseded', id })
      }
    }
    return formatChangeNotice(items, { more: Math.max(0, freshCount - NOTICE_ITEM_LIMIT), hasUnlisted })
  }

  /** 计召回：同一 session 里已计过的 id 跳过，其余先记下再写侧表（并发调用也不重复计）。 */
  async markRecalled(session: object, ids: readonly string[]): Promise<void> {
    let counted = this.recalled.get(session)
    if (!counted) this.recalled.set(session, counted = new Set())
    const fresh = [...new Set(ids)].filter(id => !counted.has(id))
    if (fresh.length === 0) return
    for (const id of fresh) counted.add(id)
    await this.deps.store.markRecalled(fresh, this.deps.now?.() ?? Date.now())
  }

  /** compaction 结束：标记过期，不清空缓存，也不清召回记录。失败的压缩只走这里，不改来历。 */
  markStale(session: object): void {
    this.generations.set(session, (this.generations.get(session) ?? 0) + 1)
  }

  /** 压缩成功结束：同 markStale，另记下压缩时刻，下一次冻结的来历是压缩后重新带入。 */
  markCompacted(session: object, at: number): void {
    this.compactions.set(session, at)
    this.markStale(session)
  }

  /** 配置热更新：所有会话一起标过期（会话按 WeakMap 存、无法枚举，改为抬全体代次），语义同 markStale。 */
  markAllStale(): void {
    this.epoch++
  }
}

/**
 * 从 cwd 解析记忆归属目录，三级：
 * 1) cwd（realpath 规范化后）精确命中注册 workspace，归属该 workspace；
 * 2) 逐级向上探测祖先目录——registry.resolveByPath 只做精确规范路径匹配、不解析子树，
 *    没有这步，在项目子目录里开的会话会解析不到所属 workspace；
 * 3) 都不中则用规范化后的 cwd 本身当目录作用域。dsh 的 Ungrouped 会话（cwd 不属任何注册
 *    workspace）是一等状态，没注册不等于没有项目边界——落 global 会跨项目污染，还会让
 *    global 直写闸（依赖 workspacePath 存在才降级为候选）随之蒸发。将来该目录注册成
 *    workspace，realpath 一致，记忆自动接上。
 * 返回 undefined 仅当 cwd 缺失或目录已不存在（此时 memory_save 拒存，见 pipeline）。
 * onRegistered：归属的是注册 workspace（前两级）时调一次，返回的路径本身分不出是不是命中的。
 */
export async function resolveWorkspacePath(
  ctx: { get(name: string): unknown },
  cwd: string | undefined,
  onRegistered?: () => void,
): Promise<string | undefined> {
  if (!cwd) return undefined
  let canonical: string
  try {
    canonical = await realpath(cwd)
  } catch {
    return undefined
  }
  const registry = ctx.get('workspaceRegistry') as
    | { resolveByPath(path: string): Promise<{ path?: string } | undefined> }
    | undefined
  if (registry) {
    for (let dir = canonical; ; dir = dirname(dir)) {
      const workspace = await registry.resolveByPath(dir).catch(() => undefined)
      if (workspace) {
        onRegistered?.()
        // 0.4.0 起宿主的工作区不带 path；它按工作区的主目录精确匹配，命中的 dir 就是主目录
        return workspace.path ?? dir
      }
      if (dirname(dir) === dir) break
    }
  }
  return canonical
}
