import { DIALOGUE_INTAKE_VERSION, intakeOf, type DialogueRow, type DialogueTurn } from '../search/dialogue-intake.ts'
import { keywordText } from '../search/dialogue-keyword-text.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { createDialogueEvidence, type DialogueEvidence } from '../search/dialogue-evidence.ts'
import { MESSAGE_INDEX_RULE, SEGMENT_RULE_VERSION, indexedSegmentCount } from '../search/segments.ts'
import type { SessionLog } from '../session-log.ts'
import { estimateTokens } from '../snapshot.ts'
import { DialogueKeywordStore, listKeywordFiles, removeKeywordFiles } from '../storage/dialogue-keywords.ts'
import type { KeywordBatch } from '../storage/dialogue-keywords.ts'
import {
  DialogueStoreUnavailable, type DialogueCoverage, type DialogueRecordStore, type DialogueStoreState, type DialogueVersions,
} from '../storage/dialogue-records.ts'
import type { MemoryLogger } from '../storage/table.ts'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { HostSessionEntry, SessionLogs } from '../capabilities/session-logs.ts'

/**
 * 对话记录库的追赶编排：把宿主会话日志里的消息收进库。
 *
 * - 一次「追」分四步：按当前规则备好库 → 对账（库里有、现在不该有的会话移出；该有、还没收或日志变了的排队）→ 追点名的会话
 *   （检索前是当前会话和开着的会话）→ 在剩下的时间里推进待建队列。每一步都看时限，到点就停，剩下的留给下一次。
 * - 一个会话的日志整份读一次，按消息条数切批提交；批与批之间让出事件循环。每批提交前都看一眼：功能还开着、
 *   库没被删。同步检查之后紧接着同步提交，中间不让出，所以本进程里删库之后不会再写进去。
 * - 待建队列推进时一次没交完的批留在内存里（只留一个会话），下一次推进先接着交，不再整份重读；交完之后的那次推进
 *   照常整份读一次，收期间新增的事件、没有新事件就出队。库里的代、修订号和水位对不上就不用它，照常整份读。
 * - 几个进程、几次调用同时追同一个会话不加锁：提交时库核对代、修订号和起算水位，对不上的那一批作废，这次不再追它。
 * - 读不到日志的会话留在队尾，不当成会话没了；会话没了只由对账认定：宿主的清单里没有它，再按会话标识问，宿主也答没有。队里只剩读不到的，这一代照样算建完。
 * - 宿主读日志、列会话清单和日志大小、查一个会话还在不在，最多等 CATCHUP_LOG_READ_TIMEOUT_MS，超时按读不到、列不出、查不出处理：检索和后台推进都不会被一次挂住的读取卡住；
 *   超时的调用底层没结束前，同一项不再重新请求。
 * - 换了词典：库记下新词典和整词列重算到哪，之后只收按新词典算的批；重算的进度在库里，换进程接着算。
 * - 范围只管收不收：对账只移出宿主那边已经没有的（清单里没有但查不出还在不在的留着）和标了不回看的会话。别的进程按它自己的当前项目收进来的会话，这里不删。
 * - 重建期间新消息写进新的一代，查询读旧的一代，建完才切过去。
 */

/** 一批最多几条消息。 */
export const CATCHUP_BATCH_MESSAGES = 40
/** 长消息按整条规整，不能只靠条数限制连续占用。和检索核对一样，每条之后检查是否已满二十毫秒。 */
const KEYWORD_BATCH_MS = 20
/**
 * 换词典后重算 w 列，一批最多几条消息、累计多少 token（先到为准，至少一条）：一批在一个同步的事务里算完写完。
 * 200 条短消息、或十条进索引装满的消息（各 6000 token）为一批，单批的分词量有界，不长时间占住事件循环。
 */
const REWRITE_BATCH_MESSAGES = 200
const REWRITE_BATCH_TOKENS = 60_000
/**
 * 补算整词列期间这条连接的页缓存（KiB），停下就换回原值，平时不多占内存。整词列变了的行，提交时要到全文索引的旧段里
 * 抹掉旧词条；索引一条消息一行、行长，要碰的页装不进默认缓存（约 2 MB）时，每次提交都大量读盘。
 * 取值是在「每行都要改写」的补算上量出来的：总耗时和单次推进最长都不再被读盘拖长的最小一档。
 */
const REWRITE_CACHE_KIB = 64 * 1024
/**
 * 后台推进的节奏：每隔一段跑一小段，不和前台抢时间。数值先取保守的，等基准测出来再调。
 * 没有后台计时器时，检索自己花 CATCHUP_QUEUE_BUDGET_MS 推进队列。
 */
export const CATCHUP_BACKGROUND_INTERVAL_MS = 5_000
export const CATCHUP_BACKGROUND_BUDGET_MS = 150
/** 检索前追当前会话和开着的会话最多花这么久。 */
export const CATCHUP_FOCUS_BUDGET_MS = 300
export const CATCHUP_QUEUE_BUDGET_MS = 150
/** 两次对账至少隔这么久：对账要列全部会话，不必每次检索都做。 */
export const RECONCILE_INTERVAL_MS = 60_000
/**
 * 等宿主读一个会话的日志、列会话清单最多这么久，超时按读不到、列不出处理。这是硬截止：超过它才返回的结果也丢掉，
 * 哪怕底层最后读成功了。宿主接口不能取消，超时后底层调用照样跑。
 * 取值是暂定的：正常一次整份读加交批均摊几十毫秒（按内存里的假宿主测的，真宿主读磁盘的耗时还没核实）；
 * 要大于检索的 6 秒兜底，检索返回之后读完照样能交批；后台每 5 秒一拍，挂住一次最多跳过两拍。前台、后台用同一个值。
 */
export const CATCHUP_LOG_READ_TIMEOUT_MS = 10_000

/** 这一次原话能不能用。off：功能关着；unavailable：库这一次用不了，只查记忆。 */
export type DialogueReadiness =
  | { kind: 'off' }
  | { kind: 'unavailable'; isBusy: boolean }
  | {
    kind: 'ready'
    /** 查询读的那一代。 */
    gen: number
    status: 'building' | 'ready' | 'rebuilding'
    coverage: DialogueCoverage
    /** 点名的会话是不是都追到了这一刻；没追完时结果里可能缺最新的几条。 */
    isCaughtUp: boolean
    /** 这一次对过账时列到的会话清单，同一次检索里放行会话直接用它；这次没对账就没有。 */
    listed?: HostSessionEntry[]
  }

/** 一个会话在库里收到了哪：给按会话读原文的入口判断能不能直接用库。 */
export interface SessionCoverage {
  /** 读的那一代。 */
  gen: number
  /** 已经收到的最后一条事件的序号；一条都没收是 -1，整个不收是 SKIPPED_WATERMARK。 */
  watermark: number
  /** 规则变了正在重建：这一代是按旧规则收的，新消息不再进来。 */
  isRebuilding: boolean
}

/** 只对本次放行的会话判断落后。覆盖数按整代已追平的会话算，建完过的时刻不随新增消息改变。 */
export type DialogueKeywordStatus =
  | { available: false }
  | { available: true; builtAt: number | undefined; lagging: boolean; coveredSessions: number; store: Pick<DialogueKeywordStore, 'search' | 'messages' | 'stats'> }

export interface DialogueCatchupDeps {
  store: DialogueRecordStore
  /** 接入关键词索引时传对话记录库所在目录，读写两代各开一份。 */
  keywordDir?: string
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions'> & Partial<Pick<SessionLogs, 'sessionLogSizes' | 'isUnlistedSessionGone'>>
  noReview: { isMarkedNoReview(sessionId: string): Promise<boolean>; sessionIds(): Promise<Set<string>> }
  tokenizer(): Promise<DialogueTokenizer>
  /** 对账列到的会话各归哪个项目。 */
  workspacesOf: ProjectAttributor['ofListed']
  /** 这个记忆根见过的项目。 */
  knownWorkspaces(): Promise<readonly string[]>
  /** 原话功能现在是不是开着（检索来源含原话，或记忆带原话）。每次现读。 */
  isEnabled(): boolean
  /** 每批提交前现查，默认写全文行。停写期间换词典，补算留给写全文行的进程。 */
  writeFullTextIndex?(): boolean
  /** 会话日志存在哪：换了地方，库里的行就不是这批会话的了。 */
  sessionStore: string
  log: MemoryLogger
  now?: () => number
  /** 批与批之间让出事件循环；测试注入它来安排交错。 */
  pause?: () => Promise<void>
  batchMessages?: number
}

type CatchupEntry = Pick<HostSessionEntry, 'id' | 'cwd' | 'isSubagent' | 'isLive'> & { logSize?: number }

type SessionOutcome = 'done' | 'partial' | 'superseded' | 'unreadable' | 'removed' | 'stopped'

/** 一批：按消息分好组的行，每组是一条消息的全部段。 */
type Batch = { messages: DialogueRow[][]; watermark: number; isLast: boolean }

/**
 * 一个会话整份读过一次、切好但还没提交完的批。键是（代、会话 id、修订号）；next 之前的批都已提交成功，
 * from 是下一批的起算水位，end 是读到的日志末尾（最后一批提交到这里）。
 */
interface Pending {
  gen: number
  sessionId: string
  revision: number
  from: number
  end: number
  turns: DialogueTurn[]
  batches: Batch[]
  next: number
}

interface Prepared { state: Exclude<DialogueStoreState, { status: 'none' }>; tokenizer: DialogueTokenizer }

export class DialogueCatchup {
  private readonly deps: DialogueCatchupDeps
  private readonly now: () => number
  private readonly pause: () => Promise<void>
  private readonly batchMessages: number
  private readonly keywords = new Map<number, DialogueKeywordStore>()
  /** 删库、停用一次加一：在途的追赶据此知道自己该停了。 */
  private epoch = 0
  /** 上次对账列到的、范围里该收的会话。 */
  private eligible = new Map<string, CatchupEntry>()
  /** 上次对账时宿主列得出、没标不回看的全部会话：队里别的进程按它的范围排进来的会话，据此知道还在不在。 */
  private present = new Map<string, CatchupEntry>()
  private reconciledAt: number | undefined
  private reconciledGen: number | undefined
  /** 本进程里当过当前会话的项目：它们还没有记忆时也在范围里。 */
  private readonly currentWorkspaces = new Set<string>()
  /** 正在等结果的检索有几个：有的话后台让路。 */
  private foreground = 0
  /**
   * 这个实例里有一处正在补算整词列。同一时刻只让一处补算：两处交错会把同一批消息各算一遍，
   * 后进的还会把先进的调大后的页缓存当成原值，退出时恢复成调大的值。
   */
  private isRewriting = false
  /** 已经警告过的故障：后台每几秒跑一次，同一个故障只记一条。 */
  private readonly warned = new Set<string>()
  /** 检索前追赶上次开始追各个会话的时刻：开着的会话按它从早到晚轮，时限内追不完的下次接着排在前面。 */
  private readonly focusedAt = new Map<string, number>()
  /**
   * 待建队列推进时没交完的批，只留一个会话。推进一个会话时槽里是它的就取走接着交；同一进程里两次推进并发时，
   * 没取到的那一次照常整份读。放回见 keep。检索前追点名的会话不用它。
   */
  private snapshot: Pending | undefined
  /**
   * 超时之后底层还没结束的宿主调用有几笔，键是会话日志、会话还在不在（都按会话 id，与代无关）、会话清单或日志大小。宿主不能取消调用：
   * 有挂着的就不再发起新的，直接按超时处理；每笔底层调用结束（成功或失败）减一，归零才放行。
   */
  private readonly hung = new Map<string, number>()

  /** 同一个对话记录库的证据读取：按消息身份取正文、邻居、轮次和收录状态的都经它。 */
  readonly evidence: DialogueEvidence

  /** 共享同一个对话记录库，只提供查询方法：查候选，和设置页看库的状态、逐条统计。 */
  get readStore(): Pick<DialogueRecordStore, 'state' | 'probe' | 'search' | 'termHits' | 'countMessages' | 'countExcluded' | 'segmentsOf' | 'queued' | 'session' | 'sessionIds' | 'messageSeqsAfter'> {
    return this.deps.store
  }

  constructor(deps: DialogueCatchupDeps) {
    this.deps = deps
    this.evidence = createDialogueEvidence(deps.store)
    this.now = deps.now ?? Date.now
    this.pause = deps.pause ?? (() => new Promise(resolve => setImmediate(resolve)))
    this.batchMessages = deps.batchMessages ?? CATCHUP_BATCH_MESSAGES
  }

  /**
   * 检索前调：追当前会话（workspacePath 是它这一轮归的项目）和开着的会话（最多花 focusBudgetMs），再推进待建队列（最多再花 queueBudgetMs，
   * 有后台计时器在推进时传 0）。超时不等，用已有的，返回覆盖情况。
   */
  async beforeSearch(
    current: { sessionId: string; workspacePath: string | undefined; isSubagent: boolean }, focusBudgetMs: number, queueBudgetMs: number,
  ): Promise<DialogueReadiness> {
    this.foreground += 1
    try {
      return await this.guarded(async () => {
        const started = this.now()
        const alive = this.aliveCheck()
        const prepared = await this.prepare(alive)
        if (prepared === undefined) return { kind: 'off' }
        const gen = prepared.state.write.gen
        const workspace = current.workspacePath
        if (workspace !== undefined && !this.currentWorkspaces.has(workspace)) {
          this.currentWorkspaces.add(workspace)
          // 范围多了一个项目：上次对账没算它的会话，这一次重新对
          this.reconciledAt = undefined
        }
        const listed = await this.reconcile(prepared, alive)
        const isFocusOver = () => this.now() >= started + focusBudgetMs
        // 当前会话不等对账：对账这一次没做成时，它也要能搜到自己的原话
        // 当前会话没有项目时不在范围里，不收；结果里如实说没追到
        // 其余开着的会话按上次开始追的时刻从早到晚排，没追过的最前，同一时刻按宿主清单的顺序
        const focus = new Map<string, CatchupEntry>()
        if (workspace !== undefined) focus.set(current.sessionId, { id: current.sessionId, cwd: workspace, isSubagent: current.isSubagent, isLive: true })
        const live = [...this.eligible.values()].filter(e => e.isLive && !focus.has(e.id))
        const focusedAt = (id: string) => this.focusedAt.get(id) ?? Number.MIN_SAFE_INTEGER
        live.sort((a, b) => focusedAt(a.id) - focusedAt(b.id))
        for (const entry of live) focus.set(entry.id, entry)
        let isCaughtUp = workspace !== undefined
        for (const entry of focus.values()) {
          if (!alive()) return { kind: 'off' }
          if (isFocusOver()) { isCaughtUp = false; break }
          this.focusedAt.set(entry.id, this.now())
          const outcome = await this.catchUpSession(prepared, entry, isFocusOver, alive, false)
          if (outcome !== 'done' && outcome !== 'removed') isCaughtUp = false
          if (entry.id === current.sessionId) await this.advanceKeywords(isFocusOver, alive, entry.id)
        }
        if (queueBudgetMs > 0) {
          // 没有后台在推进：换词典的重算和待建队列都由检索自己带一段
          const queueDeadline = this.now() + queueBudgetMs
          const isQueueOver = () => this.now() >= queueDeadline
          await this.rewriteDictionary(prepared, isQueueOver, alive)
          await this.advanceQueue(prepared, isQueueOver, alive)
          await this.advanceKeywords(isQueueOver, alive)
        }
        if (!alive()) return { kind: 'off' }
        const state = this.deps.store.state()
        if (state.status === 'none') return { kind: 'unavailable', isBusy: false }
        // 重建期间点名的会话写进了新的一代，查询读的旧一代里没有它们的新消息
        return {
          kind: 'ready', gen: state.read.gen, status: state.status, coverage: this.deps.store.coverage(state.read.gen),
          isCaughtUp: isCaughtUp && state.read.gen === gen, ...(listed !== undefined ? { listed } : {}),
        }
      })
    } finally {
      this.foreground -= 1
    }
  }

  /** 后台调：对账，重算换了词典的 w 列，推进待建队列，最多花 budgetMs；有检索在等时提前停。 */
  async advance(budgetMs: number): Promise<DialogueReadiness> {
    return this.guarded(async () => {
      const deadline = this.now() + budgetMs
      // 有检索在等结果就让路，剩下的下一拍再做
      const isOver = () => this.now() >= deadline || this.foreground > 0
      const alive = this.aliveCheck()
      const prepared = await this.prepare(alive)
      if (prepared === undefined) return { kind: 'off' }
      await this.reconcile(prepared, alive)
      await this.rewriteDictionary(prepared, isOver, alive)
      await this.advanceQueue(prepared, isOver, alive)
      await this.advanceKeywords(isOver, alive)
      if (!alive()) return { kind: 'off' }
      const state = this.deps.store.state()
      if (state.status === 'none') return { kind: 'unavailable', isBusy: false }
      return { kind: 'ready', gen: state.read.gen, status: state.status, coverage: this.deps.store.coverage(state.read.gen), isCaughtUp: true }
    })
  }

  /** 一个会话在读的那一代里收到了哪；功能关着、库用不了、没收过都是 undefined。 */
  coverageOf(sessionId: string): SessionCoverage | undefined {
    if (!this.deps.isEnabled()) return undefined
    try {
      const state = this.deps.store.state()
      if (state.status === 'none') return undefined
      const session = this.deps.store.session(state.read.gen, sessionId)
      if (session === undefined || session.isRemoved) return undefined
      return { gen: state.read.gen, watermark: session.watermark, isRebuilding: state.status === 'rebuilding' }
    } catch (err) {
      if (err instanceof DialogueStoreUnavailable) return undefined
      throw err
    }
  }

  /** 上次对账时这个会话在宿主的会话清单里，但不属于收录范围里的项目。没对过账、清单里没有它（比如新开的会话）都不算。 */
  isOutOfScope(sessionId: string): boolean {
    return this.present.has(sessionId) && !this.eligible.has(sessionId)
  }

  /** 用户把一个会话标成不回看之后调：在途的批次作废，已收的行清掉。 */
  dropSession(sessionId: string): void {
    this.eligible.delete(sessionId)
    this.present.delete(sessionId)
    // 不回看的原文不留在内存里；在途的批放回前会查到它已经不在队里
    this.forget(sessionId)
    try {
      if (this.deps.store.state().status !== 'none') this.deps.store.removeSession(sessionId)
    } catch (err) {
      if (!(err instanceof DialogueStoreUnavailable)) throw err
    }
    const dir = this.deps.keywordDir
    if (dir === undefined) return
    for (const gen of new Set(listKeywordFiles(dir).filter(f => f.name.endsWith('.sqlite')).map(f => f.gen))) {
      try {
        const index = this.keywordStore(gen)
        index.dropSession(sessionId)
        if (!index.sessions().length) index.rebuild()
      } catch (err) {
        this.warnKeywordFailure(err)
      }
    }
  }

  /** 删库：在途的追赶先作废，再关连接、删文件。下次用到时从会话日志重建。 */
  destroy(): void {
    this.stop()
    const dir = this.deps.keywordDir
    try {
      this.deps.store.destroy()
    } finally {
      if (dir !== undefined) removeKeywordFiles(dir, [])
    }
    if (dir !== undefined && listKeywordFiles(dir).length) throw new Error('未能删除全部对话关键词索引文件')
  }

  /** 停用（功能关掉、插件卸载）：在途的追赶作废，关连接，库文件留着。 */
  stop(): void {
    this.epoch += 1
    this.snapshot = undefined
    this.eligible = new Map()
    this.present = new Map()
    this.reconciledAt = undefined
    this.reconciledGen = undefined
    for (const index of this.keywords.values()) index.close()
    this.keywords.clear()
    this.deps.store.close()
  }

  /** 追完之后现查，索引不可用不影响记录库自己的就绪状态。 */
  keywordStatus(gen: number, sessionIds: readonly string[]): DialogueKeywordStatus {
    if (this.deps.keywordDir === undefined || !this.deps.isEnabled()) return { available: false }
    try {
      const state = this.deps.store.state()
      if (state.status === 'none' || state.read.gen !== gen) return { available: false }
      const store = this.keywordStore(gen)
      const { records, pending } = this.keywordProgress(gen, store.sessions())
      return {
        available: true, store, builtAt: store.builtAt(), coveredSessions: records.size - pending.size,
        lagging: sessionIds.some(id => pending.has(id)),
      }
    } catch (err) {
      this.warnKeywordFailure(err)
      return { available: false }
    }
  }

  private warnKeywordFailure(err: unknown): void {
    if (!(err instanceof DialogueStoreUnavailable)) throw err
    if (err.isBusy || this.warned.has(err.message)) return
    this.warned.add(err.message)
    this.deps.log.warn(`[plastic-memory] 对话关键词索引读写失败，稍后补建（${err.message}）`)
  }

  private keywordStore(gen: number): DialogueKeywordStore {
    let index = this.keywords.get(gen)
    if (!index) {
      index = new DialogueKeywordStore(this.deps.keywordDir!, gen)
      this.keywords.set(gen, index)
    }
    return index
  }

  /** 两边只比会话进度。水位相同但修订号变过的，也得从头补。 */
  private keywordProgress(gen: number, indexed: ReturnType<DialogueKeywordStore['sessions']>) {
    const records = new Map(this.deps.store.keywordSessions(gen).map(s => [s.sessionId, s]))
    const pending = new Map([...records.keys()].map(id => [id, -1]))
    const stale: string[] = []
    for (const row of indexed) {
      const current = records.get(row.sessionId)
      if (current?.revision !== row.revision) stale.push(row.sessionId)
      else if (current.watermark === row.indexedThrough) pending.delete(row.sessionId)
      else pending.set(row.sessionId, row.indexedThrough)
    }
    return { records, pending, stale }
  }

  /** 点名时只补当前会话。其余时间先清过期行，再从最近的会话往前补，最后分步整理。 */
  private async advanceKeywords(isOver: () => boolean, alive: () => boolean, focus?: string): Promise<void> {
    const { keywordDir, store } = this.deps
    if (keywordDir === undefined || !alive() || isOver()) return
    const state = store.state()
    if (state.status === 'none') return
    const gens = new Set([state.write.gen, state.read.gen])
    for (const gen of gens) {
      if (!alive() || isOver()) return
      try {
        const index = this.keywordStore(gen)
        const indexed = index.sessions()
        const { records, pending, stale } = this.keywordProgress(gen, indexed)
        if (stale.length > 0 && stale.length === indexed.length) {
          index.rebuild()
          if (records.size === 0) continue
        } else {
          for (const id of stale) {
            if (!alive() || isOver()) return
            index.dropSession(id)
            await this.pause()
          }
        }
        if (!alive() || isOver()) return
        const ids = focus !== undefined ? [focus] : store.recentSessions(gen, [...pending.keys()])
        for (const id of ids) {
          if (!alive() || isOver()) return
          const from = pending.get(id)
          if (from === undefined) continue
          const target = records.get(id)!
          await this.backfill(gen, index, target, from, isOver, alive)
        }
        if (!alive() || isOver()) return
        const current = store.state()
        if (current.status === 'none') return
        const generation = current.write.gen === gen ? current.write : current.read
        if (generation.gen !== gen) return
        if (generation.isComplete && index.builtAt() === undefined && !this.keywordProgress(gen, index.sessions()).pending.size) {
          index.markBuilt(this.now())
        }
        if (focus !== undefined) continue
        if (current.read.gen === gen && current.write.gen === gen && index.builtAt() !== undefined) {
          for (const [old, connection] of this.keywords) {
            if (old === gen) continue
            connection.close()
            this.keywords.delete(old)
          }
          removeKeywordFiles(keywordDir, [gen])
        }
        while (alive() && !isOver() && index.tidyStep()) await this.pause()
      } catch (err) {
        this.warnKeywordFailure(err)
      }
    }
  }

  /** target 是开读时的水位，批间追加的消息留给下一次。空轮和末尾没有正文的事件也要推进。 */
  private async backfill(
    gen: number, index: DialogueKeywordStore, target: { sessionId: string; revision: number; watermark: number },
    from: number, isOver: () => boolean, alive: () => boolean,
  ): Promise<void> {
    const { store } = this.deps
    const { sessionId, revision, watermark } = target
    while (from < watermark && alive() && !isOver()) {
      const start = this.now()
      const seqs = store.messageSeqsAfter(gen, sessionId, from, this.batchMessages + 1).filter(seq => seq <= watermark)
      const messages: KeywordBatch['messages'][number][] = []
      for (const seq of seqs) {
        if (messages.length === this.batchMessages) break
        const rows = store.segmentsOf(gen, sessionId, seq, seq)
        if (!rows.length) return
        messages.push(keywordMessage(rows))
        if (this.now() - start >= KEYWORD_BATCH_MS || isOver()) break
      }
      const through = messages.length === seqs.length ? watermark : messages.at(-1)!.seq
      const committed = store.session(gen, sessionId)?.revision === revision
        && index.commitBatch({ sessionId, revision, fromWatermark: from, watermark: through, messages })
      // 别的进程抢先交了这批，规整花的时间也要算，不能连着处理后面一串过期的批。
      await this.pause()
      if (!committed) return
      from = through
    }
  }

  private aliveCheck(): () => boolean {
    const epoch = this.epoch
    return () => this.epoch === epoch && this.deps.isEnabled()
  }

  private async guarded(run: () => Promise<DialogueReadiness>): Promise<DialogueReadiness> {
    if (!this.deps.isEnabled()) return { kind: 'off' }
    try {
      return await run()
    } catch (err) {
      if (err instanceof DialogueStoreUnavailable) return { kind: 'unavailable', isBusy: err.isBusy }
      const reason = String(err)
      if (!this.warned.has(reason)) {
        this.warned.add(reason)
        this.deps.log.warn(`[plastic-memory] 收对话记录时出错，这一次只查记忆：${reason}`)
      }
      return { kind: 'unavailable', isBusy: false }
    }
  }

  /** 按当前的规则版本备好库。功能关了返回 undefined。 */
  private async prepare(alive: () => boolean): Promise<Prepared | undefined> {
    const tokenizer = await this.deps.tokenizer()
    // 加载分词器是异步的：回来之后再看一眼，关了就不打开、不新建库
    if (!alive()) return undefined
    const versions: DialogueVersions = { segmentRule: SEGMENT_RULE_VERSION, tokenizer: tokenizer.tokenizerVersion, intake: DIALOGUE_INTAKE_VERSION }
    const dictionary = dictionaryOf(tokenizer)
    let state = this.deps.store.prepare(versions, dictionary, this.deps.sessionStore)
    if (state.status === 'none') throw new DialogueStoreUnavailable('备好之后库仍是空的')
    // 词典换了：让库记下新词典，从此只收按它算的批，已有的段在后面分批重算。分词器降级时没有词典可换
    if (!tokenizer.degraded && state.write.dictionary !== dictionary) {
      this.deps.store.beginDictionary(state.write.gen, dictionary)
      state = this.deps.store.state()
      if (state.status === 'none') throw new DialogueStoreUnavailable('备好之后库仍是空的')
    }
    return { state, tokenizer }
  }

  /**
   * 对账：按宿主此刻的会话清单，把宿主那边已经没有的、标了不回看的会话移出，范围里没收过、开着或日志大小变了的排进待建队列。
   * 范围是记忆根见过的项目加上本进程里当过当前会话的项目。宿主列不出清单、或超时没列出来时这一次不对账。返回这次对账列到的会话清单。
   */
  private async reconcile(prepared: Prepared, alive: () => boolean): Promise<HostSessionEntry[] | undefined> {
    const { store } = this.deps
    const gen = prepared.state.write.gen
    const isDue = this.reconciledGen !== gen || this.reconciledAt === undefined || this.now() - this.reconciledAt >= RECONCILE_INTERVAL_MS
    if (!isDue) return undefined
    const [listed, known, marked, sizes] = await Promise.all([
      this.bounded('list', () => this.deps.host.listSessions()), this.deps.knownWorkspaces(), this.deps.noReview.sessionIds(),
      this.bounded('sizes', () => this.deps.host.sessionLogSizes?.() ?? Promise.resolve(null)),
    ])
    if (listed === null || listed === TIMED_OUT) return undefined
    const scope = new Set([...known, ...this.currentWorkspaces])
    const unmarked = listed.filter(entry => !marked.has(entry.id))
    const workspaces = await this.deps.workspacesOf(unmarked)
    const eligible = new Map<string, CatchupEntry>()
    const present = new Map<string, CatchupEntry>()
    for (const [i, entry] of unmarked.entries()) {
      const workspace = workspaces[i]
      // 每次对账另建条目，在途读取仍用它开始之前观察到的大小。
      const current = { ...entry, cwd: workspace, logSize: sizes === null || sizes === TIMED_OUT ? undefined : sizes.get(entry.id) }
      present.set(entry.id, current)
      if (workspace !== undefined && scope.has(workspace)) eligible.set(entry.id, current)
    }
    if (!alive()) return undefined
    const stored = store.sessionLogSizes(gen)
    const everStored = new Set([...stored.keys(), ...(prepared.state.read.gen === gen ? [] : store.sessionIds(prepared.state.read.gen))])
    const remove = (id: string) => {
      store.removeSession(id)
      this.forget(id)
    }
    const missing = [...everStored].filter(id => !present.has(id))
    // 标了不回看的不用问宿主，也不等别的会话的回答，当场移出
    for (const id of missing.filter(id => marked.has(id))) remove(id)
    const unlisted = missing.filter(id => !marked.has(id))
    const isGone = await Promise.all(unlisted.map(id => this.isGone(id)))
    if (!alive()) return undefined
    for (const id of unlisted.filter((_, i) => isGone[i])) remove(id)
    const toQueue = [...eligible.values()].filter(e => !stored.has(e.id) || e.isLive
      || (e.logSize !== undefined && e.logSize !== stored.get(e.id))
      || (e.logSize === undefined && !e.isLive && this.eligible.get(e.id)?.isLive)).map(e => e.id)
    if (toQueue.length > 0) store.enqueue(gen, toQueue)
    this.eligible = eligible
    this.present = present
    this.reconciledAt = this.now()
    this.reconciledGen = gen
    return listed
  }

  /** 宿主的清单里没有的会话是不是真的没了；超时没答的不算。 */
  private async isGone(sessionId: string): Promise<boolean> {
    const isGone = await this.bounded(`gone:${sessionId}`, () => this.deps.host.isUnlistedSessionGone?.(sessionId) ?? Promise.resolve(true))
    if (isGone !== TIMED_OUT) return isGone
    const reason = `gone-timeout:${sessionId}`
    if (!this.warned.has(reason)) {
      this.warned.add(reason)
      this.deps.log.warn(`[plastic-memory] 查会话 ${sessionId} 还在不在超过 ${CATCHUP_LOG_READ_TIMEOUT_MS / 1000} 秒没有返回，它的原话记录先留着`)
    }
    return false
  }

  /** 这一批写不写全文行：每次现查，没给这个开关就是写。 */
  private writesFullText(): boolean {
    return this.deps.writeFullTextIndex?.() ?? true
  }

  /** 整词列要重算的消息（换了词典，或分词器降级时收的）分批重算。进度记在库里，到点没算完下次、别的进程接着算。 */
  private async rewriteDictionary(prepared: Prepared, isOver: () => boolean, alive: () => boolean): Promise<void> {
    const { store } = this.deps
    const { tokenizer } = prepared
    const gen = prepared.state.write.gen
    // 分词器降级时算不出整词列：留给词典加载得起来的时候
    if (tokenizer.degraded || !this.writesFullText()) return
    // 这个实例里已经有一处在补算：这一次不读、不算、不碰页缓存
    if (this.isRewriting) return
    this.isRewriting = true
    const dictionary = dictionaryOf(tokenizer)
    let cacheBefore: number | undefined
    try {
      cacheBefore = this.setCacheSize(-REWRITE_CACHE_KIB)
      // 每次碰库之前都看一眼还该不该做：让出的时候库可能已经被删了，再碰会把空库建回来
      while (alive() && !isOver()) {
        const state = store.state()
        if (state.status === 'none' || state.write.gen !== gen || state.write.dictionary !== dictionary) return
        const after = state.write.wRewriteAfter
        if (after === undefined) return
        let messages = 0
        let tokens = 0
        const rows = store.messagesAfter(gen, after, MESSAGE_INDEX_RULE, text => {
          if (messages >= REWRITE_BATCH_MESSAGES || tokens >= REWRITE_BATCH_TOKENS) return false
          messages += 1
          tokens += estimateTokens(text)
          return true
        })
        if (rows.length === 0) {
          store.rewriteW(gen, dictionary, [])
          return
        }
        if (!store.rewriteW(gen, dictionary, rows.map(r => ({ id: r.id, w: tokenizer.columns(r.text).w })), rows[rows.length - 1]!.id)) return
        await this.pause()
        if (!this.writesFullText()) return
      }
    } finally {
      // 每个出口都放开标记、换回进入前的值。连接这时没开着（出错、删库、停用时关掉了）就什么都不做，不为恢复设置把删掉的库建回来
      this.isRewriting = false
      if (cacheBefore !== undefined) this.setCacheSize(cacheBefore)
    }
  }

  /**
   * 换这条连接的页缓存，返回原值。库出错设不上时返回 undefined，不改变补算的结果：出错的连接存储层已经关掉，
   * 重开的连接本来就是默认值，没有要补救的。
   */
  private setCacheSize(size: number): number | undefined {
    try {
      return this.deps.store.setCacheSize(size)
    } catch (err) {
      if (!(err instanceof DialogueStoreUnavailable)) throw err
      return undefined
    }
  }

  /**
   * 推进待建队列到时限为止。队列空了、或只剩这一趟读不到日志的会话，这一代还没标成建完的就标上
   * （重建出来的新一代从此接手查询）：读不到的留在队里以后再试，不让它们一直挡着切换。
   */
  private async advanceQueue(prepared: Prepared, isOver: () => boolean, alive: () => boolean): Promise<void> {
    const { store } = this.deps
    const gen = prepared.state.write.gen
    // 没对过账就不知道队里的会话该不该收、是谁的
    if (this.reconciledGen !== gen) return
    // 槽里的会话已经不在这一代的队里（别的进程建完或移出了它，或换了代）：原文不再留着
    const held = this.snapshot
    if (held !== undefined && (held.gen !== gen || !store.isQueued(gen, held.sessionId))) this.snapshot = undefined
    const isFresh = this.reconciledAt !== undefined && this.now() - this.reconciledAt < RECONCILE_INTERVAL_MS
    const unreadable = new Set<string>()
    let position = 0
    while (alive() && !isOver()) {
      const next = store.queuedAfter(gen, position, 1)[0]
      if (next === undefined) break
      position = next.position
      if (unreadable.has(next.sessionId)) continue
      // 队里也有别的进程按它的范围排进来的会话：宿主那边还在、没标不回看就照收
      const entry = this.eligible.get(next.sessionId) ?? this.present.get(next.sessionId)
      if (entry === undefined) {
        // 清单里没有它：清单是新的就是会话没了；清单旧了可能是刚开的会话，留着，下一次先对账
        if (isFresh) store.dequeue(gen, next.sessionId)
        else this.reconciledAt = undefined
        continue
      }
      const outcome = await this.catchUpSession(prepared, entry, isOver, alive, true)
      if (outcome === 'stopped') return
      if (outcome === 'unreadable') {
        unreadable.add(next.sessionId)
        // 读不到的挪到队尾，不挡后面的
        store.dequeue(gen, next.sessionId)
        store.enqueue(gen, [next.sessionId])
      }
    }
    if (!alive()) return
    const state = store.state()
    // 队里有没有别的会话由库在切换的同一个事务里看：别的进程刚排进来的不会被漏掉
    if (state.status !== 'none' && state.write.gen === gen && !state.write.isComplete && store.completeBuild(gen, [...unreadable])) {
      // 切换后旧代的正文已删除，旧代索引也可以删。只有旧版本文件要等新索引建完。
      if (this.deps.keywordDir !== undefined && state.read.gen !== gen) {
        this.keywordStore(state.read.gen).rebuild()
        this.keywords.delete(state.read.gen)
      }
    }
  }

  /**
   * 把一个会话追到日志此刻的末尾，或追到时限为止。isFromQueue：待建队列推进调的，先接着交上次没交完的批，
   * 没交完的留给下一次；交完上次的批返回 partial、不出队，下一次推进再整份读一次。
   */
  private async catchUpSession(
    prepared: Prepared, entry: CatchupEntry, isOver: () => boolean, alive: () => boolean, isFromQueue: boolean,
  ): Promise<SessionOutcome> {
    const { store } = this.deps
    const gen = prepared.state.write.gen
    // 先拿修订号，再看有没有标不回看，最后才读日志。拿到修订号之后会话被移出（标了不回看、宿主那边删了），
    // 修订号就换了，后面的提交对不上，不会把它写回来；在那之前标的，下面这一查查得到
    const session = store.startSession(gen, entry.id, { cwd: entry.cwd, isSubagent: entry.isSubagent })
    if (session === undefined) return 'superseded'
    if (await this.deps.noReview.isMarkedNoReview(entry.id)) {
      if (!alive()) return 'stopped'
      this.eligible.delete(entry.id)
      this.present.delete(entry.id)
      store.removeSession(entry.id)
      this.forget(entry.id)
      return 'removed'
    }
    const kept = isFromQueue ? this.takeSnapshot(gen, entry.id, session) : undefined
    if (kept !== undefined) {
      // 没付出读的成本：第一批也看时限
      const outcome = await this.commitPending(prepared, kept, isOver, alive, false)
      if (outcome === 'partial') this.keep(kept, alive)
      return outcome === 'done' ? 'partial' : outcome
    }
    const log = await this.readLog(entry.id)
    if (!alive()) return 'stopped'
    if (log === null) return 'unreadable'
    const intake = intakeOf(log, session.watermark)
    if (intake.kind === 'skipped') {
      // 分不清哪些消息是它自己的：整个会话不收，记下来（检索据此说没有收录），也不再排队
      if (!alive()) return 'stopped'
      if (entry.logSize !== undefined && entry.logSize !== session.logSize) store.recordLogSize(gen, entry.id, session.revision, entry.logSize)
      store.markSkipped(gen, entry.id, session.revision)
      store.dequeue(gen, entry.id)
      return 'done'
    }
    if (intake.rows.length === 0 && intake.turns.length === 0 && intake.watermark === session.watermark) {
      // 这次没有新事件：只记读前大小，在队里的照常出队
      if (entry.logSize !== undefined && entry.logSize !== session.logSize) store.recordLogSize(gen, entry.id, session.revision, entry.logSize)
      if (store.isQueued(gen, entry.id)) store.dequeue(gen, entry.id)
      return 'done'
    }
    const pending: Pending = {
      gen, sessionId: entry.id, revision: session.revision, from: session.watermark, end: intake.watermark,
      turns: intake.turns, batches: batchesOf(intake.rows, this.batchMessages), next: 0,
    }
    // 第一批不看时限：读日志已经花了时间，一批都不交的话，日志大的会话每次都白读
    const outcome = await this.commitPending(prepared, pending, isOver, alive, true)
    if (outcome === 'partial' && isFromQueue) this.keep(pending, alive)
    if (outcome !== 'done') return outcome
    if (!alive()) return 'stopped'
    if (entry.logSize !== undefined && entry.logSize !== session.logSize) store.recordLogSize(gen, entry.id, session.revision, entry.logSize)
    // 开着的会话留在队里的事由对账管：这里追完就出队，下次对账见它还开着会再排进来
    store.dequeue(gen, entry.id)
    return 'done'
  }

  /** 读一个会话的日志，最多等 CATCHUP_LOG_READ_TIMEOUT_MS；超时、或上一次超时的读取还没结束，按读不到返回 null。 */
  private async readLog(sessionId: string): Promise<SessionLog | null> {
    const log = await this.bounded(`log:${sessionId}`, () => this.deps.host.readSessionLog(sessionId))
    if (log !== TIMED_OUT) return log
    const reason = `read-timeout:${sessionId}`
    if (!this.warned.has(reason)) {
      this.warned.add(reason)
      this.deps.log.warn(`[plastic-memory] 读会话 ${sessionId} 的日志超过 ${CATCHUP_LOG_READ_TIMEOUT_MS / 1000} 秒没有返回，先跳过它，读完之后再收`)
    }
    return null
  }

  /**
   * 宿主调用最多等 CATCHUP_LOG_READ_TIMEOUT_MS，超时返回 TIMED_OUT；同一个键上次超时的调用还没结束时不发起，直接返回 TIMED_OUT。
   * 决议之后调用方只往下走一次，迟到的结果没有任何后续。
   */
  private async bounded<T>(key: string, start: () => Promise<T>): Promise<T | typeof TIMED_OUT> {
    if (this.hung.has(key)) return TIMED_OUT
    const call = start()
    let timer: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([call, new Promise<typeof TIMED_OUT>(resolve => { timer = setTimeout(resolve, CATCHUP_LOG_READ_TIMEOUT_MS, TIMED_OUT) })])
      .finally(() => clearTimeout(timer))
    if (result !== TIMED_OUT) return result
    this.hung.set(key, (this.hung.get(key) ?? 0) + 1)
    const release = () => {
      const left = this.hung.get(key)! - 1
      if (left === 0) this.hung.delete(key)
      else this.hung.set(key, left)
    }
    call.then(release, release)
    return TIMED_OUT
  }

  /** 槽里是这个会话的批就丢掉：本进程移出它时调。 */
  private forget(sessionId: string): void {
    if (this.snapshot?.sessionId === sessionId) this.snapshot = undefined
  }

  /**
   * 槽里是这个会话的批就取走。别的会话的批留着：队首的会话交完留下的批之后还要再读一次，期间不该丢掉排在它后面、
   * 已经留下批的会话。取走的批库里的代、修订号对不上，或水位不是下一批的起算水位（别人提交过），就丢掉、返回 undefined。
   */
  private takeSnapshot(gen: number, sessionId: string, session: { revision: number; watermark: number }): Pending | undefined {
    const held = this.snapshot
    if (held?.sessionId !== sessionId) return undefined
    this.snapshot = undefined
    return held.gen === gen && held.revision === session.revision && held.from === session.watermark ? held : undefined
  }

  /**
   * 一次推进没交完时把批放进槽，槽里别的会话的批被换掉。放之前向库核对会话此刻仍在这一代的待建队列里：
   * 别处移出它、标了不回看、换掉这一代，队列里那一行都跟着删了，这时不放。槽里已有同一会话、游标更靠后的
   * 一份（同一进程里并发的另一次推进留下的）也不放，不用旧游标盖掉新的。
   */
  private keep(pending: Pending, alive: () => boolean): void {
    if (!alive() || !this.deps.store.isQueued(pending.gen, pending.sessionId)) return
    const held = this.snapshot
    if (held?.sessionId === pending.sessionId && held.gen === pending.gen && held.from >= pending.from) return
    this.snapshot = pending
  }

  /**
   * 从 pending.next 起逐批提交，每提交成功一批才把 from、next 往后挪。到点停下返回 partial；
   * isFirstFree 时这一次的第一批不看时限。全部交完返回 done，被别人抢先（提交对不上）返回 superseded。
   */
  private async commitPending(
    prepared: Prepared, pending: Pending, isOver: () => boolean, alive: () => boolean, isFirstFree: boolean,
  ): Promise<'done' | 'partial' | 'superseded' | 'stopped'> {
    const { store } = this.deps
    const first = pending.next
    while (pending.next < pending.batches.length) {
      if ((!isFirstFree || pending.next !== first) && isOver()) return 'partial'
      const batch = pending.batches[pending.next]!
      const from = pending.from
      const watermark = batch.isLast ? pending.end : batch.watermark
      const segments = batch.messages.flat().map(r => ({
        turnSeq: r.turnSeq, seq: r.seq, segment: r.segment, ...(r.at === undefined ? {} : { at: r.at }), speaker: r.speaker, text: r.text,
      }))
      const writeFullTextIndex = this.writesFullText()
      // 索引列按进索引的段原样拼起来的文字算一次：分段算再拼会在硬切处造出原文没有的词，也找不回被切开的词
      const index = writeFullTextIndex ? batch.messages.map(rows => {
        const texts = rows.map(r => r.text)
        return { seq: rows[0]!.seq, ...prepared.tokenizer.columns(texts.slice(0, indexedSegmentCount(texts)).join('')) }
      }) : []
      const turns = pending.turns.filter(t => t.turnSeq > from && t.turnSeq <= watermark).map(t => ({ turnSeq: t.turnSeq, ...(t.at === undefined ? {} : { at: t.at }) }))
      // 检查和提交之间不让出：本进程里删库、关功能之后不会再写进去
      if (!alive()) return 'stopped'
      if (!store.commitBatch({ gen: pending.gen, sessionId: pending.sessionId, revision: pending.revision, dictionary: dictionaryOf(prepared.tokenizer), fromWatermark: from, watermark, segments, writeFullTextIndex, index, turns })) return 'superseded'
      // 正文已经提交。索引落后、正忙或写失败都留给补建，不能让这批正文再收一遍。
      if (this.deps.keywordDir !== undefined) {
        try {
          this.keywordStore(pending.gen).commitBatch({
            sessionId: pending.sessionId, revision: pending.revision, fromWatermark: from, watermark,
            messages: batch.messages.map(keywordMessage),
          })
        } catch (err) {
          this.warnKeywordFailure(err)
        }
      }
      pending.from = watermark
      pending.next += 1
      if (!batch.isLast) await this.pause()
    }
    return 'done'
  }
}

// 两条写入路径都拼整条，短词或三字符组可能跨段。核对正文才用的中间结果不留在批里。
function keywordMessage(rows: readonly { seq: number; speaker: string; at?: number | undefined; text: string }[]): KeywordBatch['messages'][number] {
  const { seq, speaker, at } = rows[0]!
  const { text, words, length } = keywordText(rows.map(row => row.text).join(''))
  return { seq, speaker: speaker as DialogueRow['speaker'], at, text, words, length }
}

const TIMED_OUT = Symbol('timed out')

/** 这个分词器算整词列用的词典；降级时没有，给空串。 */
const dictionaryOf = (tokenizer: DialogueTokenizer) => tokenizer.degraded ? '' : tokenizer.dictionaryVersion ?? ''

/**
 * 把一个会话待收的行按消息分组、切成批：一条消息的全部段在同一批里，一批最多 size 条消息。
 * 没有行也给一批空的：水位和没有文本的空轮照样要提交。
 */
function batchesOf(rows: readonly DialogueRow[], size: number): Batch[] {
  const messages: DialogueRow[][] = []
  for (const row of rows) {
    if (row.seq === messages.at(-1)?.[0]!.seq) messages.at(-1)!.push(row)
    else messages.push([row])
  }
  const batches: Batch[] = []
  for (let i = size; i < messages.length; i += size) batches.push({ messages: messages.slice(i - size, i), watermark: messages[i - 1]![0]!.seq, isLast: false })
  const last = messages.slice(Math.max(0, batches.length * size))
  batches.push({ messages: last, watermark: messages.at(-1)?.[0]!.seq ?? -1, isLast: true })
  return batches
}
