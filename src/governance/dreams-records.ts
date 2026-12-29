import type { CasKvTable, CheckedGet, CheckedGetKvTable, CheckedListKvTable } from '../kv-table.ts'
import type { RootLock } from '../root-lock.ts'
import type { DreamMarks, DreamsRecord, DreamsCheckup } from '../storage/schema.ts'
import { scopeKey, type Scope } from '../scope.ts'
import { DREAMS_ALL_KEY, type UsageRun } from './dreams-gate.ts'
import {
  REVIEW_STAGED, currentMark, isFollowingDefault, isReviewSwitchOn, mergedConclusions, nextReviewEpoch, parseReviewEntry, prunedConclusions, resolveSessionReview,
  type ReviewConclusion, type ReviewEpoch,
} from './session-review.ts'

/**
 * 记忆梦境的侧表读写：范围开关、每个范围的运行记录（含用户撤销过的梦境合并和矛盾处理的结论）、变化基线、用量。表由接线层注入（storage/sidecar.ts 的 dreams、dreamMarks）。
 *
 * 读一律带完整性（listChecked）：有条目读不出时不知道它是不是单独关掉的开关、是不是别的进程刚写的运行记录，
 * 梦境这一轮不跑。自动体检只需确认本范围的开关，可以按键复读。写都是单条的读改写（update），收尾的写入核对运行 id，认领过期后被别的进程接着跑时旧的那次不改记录。
 */

/** 用量记在这个键下（不是范围）。 */
export const DREAMS_USAGE_KEY = 'usage'
/** 每个范围最多记这么多个撤销过的合并结论，多了丢最早的（丢掉的那个结论以后可能再被提一次）。 */
export const UNDONE_MERGES_MAX = 500
const DAY_MS = 86_400_000

export type DreamsUnfinished = NonNullable<DreamsRecord['unfinished']>
export type DreamsLastResult = NonNullable<DreamsRecord['lastResult']>
export type ResolveCursor = NonNullable<DreamsRecord['resolveCursor']>

/**
 * 一次运行所在那一串的 id：上一次没有没做完的运行就是新的一串，取这次的运行 id；有就是续跑，沿用上一次记下的。
 * 上一版写的没做完的记录没有串 id，续跑也没有。
 */
export function chainIdOf(previous: DreamsUnfinished | undefined, runId: string): string | undefined {
  return previous === undefined ? runId : previous.chainId
}

export interface DreamsState {
  /** 为假：不能把没读到的开关和运行记录当成没有。 */
  isComplete: boolean
  /** 目录列得出，只有部分条目读不出。整表读不出时不给。 */
  hasUnreadEntries?: true
  /**
   * 开关目录里有文件名和里面的 id 对不上的条目（同一范围另有一份副本、改过名的文件）：读到的开关不一定是正式那份。
   * 只有挂账时直接忽略例外的授权按读不全看它（见 tools/scan.ts dreamsDismissal）；其余读开关的地方照 isComplete。
   */
  hasMisnamedRecords?: true
  /** 范围键 → 单独设的开关（含 all 的默认值）。 */
  settings: Map<string, boolean>
  /** 范围键 → 运行记录。 */
  records: Map<string, DreamsRecord>
  usageRuns: UsageRun[]
  /** 范围键 → 单独设的回看补记开关（含 all 的默认值）。 */
  reviewSettings?: Map<string, boolean>
  /** 范围键 → 回看补记的开关代次（含 all 的）。 */
  reviewEpochs?: Map<string, ReviewEpoch>
  /** 默认开关（all 那条）的改动次数。 */
  reviewSwitchRev?: number
}

/**
 * 写开关的结果：written 写下了；unknown 开关表读不全，什么都没写（读不出的那条可能就是默认值或这个范围自己的设置）；
 * partial 默认值写下了、已经生效，failures 里的范围（键是范围键）没能跟着推进开关代次，同一个设置再写一次就补齐。
 */
export type SwitchWriteOutcome = 'written' | 'unknown' | { kind: 'partial'; failures: Array<{ key: string; error: unknown }> }

/**
 * 推回看补记水位的结果：written 写下了；lost 记录里的没做完已不是这次运行；off 补记已不生效或换了开启期；
 * unknown 开关表读不全；invalid 这个会话的条目被改坏了。
 */
export type ReviewMarkOutcome = 'written' | 'lost' | 'off' | 'unknown' | 'invalid'

/**
 * 这次运行开始了、还没停下：记录里没做完的就是它，停下的时刻还等于开始的时刻（stop 写下停止时会改掉它）。
 * 范围认领是体检、整理、梦境共用的，「正在跑」还要加上范围此刻被认领；进程中途退出留下的没做完不会写停止，这时恰好在体检会被认成还在跑。
 */
export function isRunUnstopped(record: Pick<DreamsRecord, 'unfinished'> | undefined, runId: string): boolean {
  const unfinished = record?.unfinished
  return unfinished?.runId === runId && unfinished.stoppedAt === unfinished.startedAt
}

/** 变化基线的三种情形。unavailable：做完过，但基线读不出或对不上那次运行。 */
export type DreamsBaseline = { kind: 'none' } | { kind: 'unavailable' } | { kind: 'ok'; marks: Record<string, string> }

export class DreamsStore {
  private readonly records: CasKvTable<DreamsRecord> & CheckedGetKvTable<DreamsRecord>
  private readonly marks: CasKvTable<DreamMarks> & CheckedListKvTable<DreamMarks>
  private readonly now: () => number
  private readonly lock: Pick<RootLock, 'run'>

  /**
   * now：开关由关变开时记下回看补记的开启时刻用。lock：侧表那把写锁（接线层注入；表自己的读改写也在它里面，段内再进不等待）：
   * 开关写入（默认值连同各项目的代次）和推回看补记水位各在一段里做，推水位时读到的默认值和项目值是同一时刻的。不给时不加锁。
   */
  constructor(records: CasKvTable<DreamsRecord> & CheckedGetKvTable<DreamsRecord>, marks: CasKvTable<DreamMarks> & CheckedListKvTable<DreamMarks>, now: () => number = () => Date.now(), lock: Pick<RootLock, 'run'> = { run: fn => fn() }) {
    this.records = records
    this.marks = marks
    this.now = now
    this.lock = lock
  }

  async read(): Promise<DreamsState> {
    const { entries, isComplete, misnamed, unread } = await this.records.listChecked()
    const settings = new Map<string, boolean>()
    const records = new Map<string, DreamsRecord>()
    const reviewSettings = new Map<string, boolean>()
    const reviewEpochs = new Map<string, ReviewEpoch>()
    let usageRuns: UsageRun[] = []
    let reviewSwitchRev: number | undefined
    for (const [key, record] of entries) {
      if (key === DREAMS_USAGE_KEY) { usageRuns = record.runs ?? []; continue }
      if (record.enabled !== undefined) settings.set(key, record.enabled)
      if (record.sessionReview?.enabled !== undefined) reviewSettings.set(key, record.sessionReview.enabled)
      if (record.reviewEpoch !== undefined) reviewEpochs.set(key, record.reviewEpoch)
      if (key === DREAMS_ALL_KEY) reviewSwitchRev = record.reviewSwitchRev
      else records.set(key, record)
    }
    return {
      isComplete, settings, records, usageRuns, reviewSettings, reviewEpochs,
      ...(unread.length > 0 ? { hasUnreadEntries: true as const } : {}),
      ...(reviewSwitchRev !== undefined ? { reviewSwitchRev } : {}), ...(misnamed !== undefined ? { hasMisnamedRecords: true as const } : {}),
    }
  }

  /** 自动体检复读清单里缺的键，区分没设开关和开关读不出。 */
  getChecked(key: string): Promise<CheckedGet<DreamsRecord>> {
    return this.records.getChecked(key)
  }

  /** 写一个范围的开关（scope 给 'all' 是默认值）；follow 去掉单独设置。记录里的其他内容不动，回看补记的开关代次跟着有效值走。 */
  async setEnabled(scope: Scope | typeof DREAMS_ALL_KEY, value: boolean | 'follow'): Promise<SwitchWriteOutcome> {
    return this.writeSwitch(scope === DREAMS_ALL_KEY ? DREAMS_ALL_KEY : scopeKey(scope), (cur) => {
      const { enabled: _enabled, ...rest } = cur
      return value === 'follow' ? rest : { ...rest, enabled: value }
    })
  }

  /**
   * 写一个范围的回看补记开关（scope 给 'all' 是默认值）；follow 去掉单独设置。补记只在梦境开关也开着时生效。
   * 有效值由关变开时开关代次加一、开启时刻记这一刻（见 governance/session-review.ts nextReviewEpoch）。
   */
  async setSessionReview(scope: Scope | typeof DREAMS_ALL_KEY, value: boolean | 'follow'): Promise<SwitchWriteOutcome> {
    return this.writeSwitch(scope === DREAMS_ALL_KEY ? DREAMS_ALL_KEY : scopeKey(scope), (cur) => {
      const { sessionReview: _review, ...rest } = cur
      return value === 'follow' ? rest : { ...rest, sessionReview: { enabled: value } }
    })
  }

  /**
   * 改一条记录上的开关，并让回看补记的开关代次跟着两个开关合起来的有效值走（在写锁的一段里做）。改的是项目：按改前改后的有效值推进
   * 它自己的代次（没有自己的代次时从 all 的接着算）。改的是 all：先在 all 那条上推进它的代次、开关值有变时改动次数（reviewSwitchRev）加一，
   * 这一次写下就是原子的；再逐条推进有自己的开关或代次的项目（没有这些的项目直接用 all 的代次，不用动）。有效值一直关、又没有自己的代次时不写代次。
   * 项目的代次记着对齐到的改动次数（allRev）：后面逐条推进写到一半失败时，没跟上的项目对不上，生效判定按没生效（见 resolveSessionReview）；
   * 下一次开关写入（含重试）对齐它时按改前是关算，开着就开新的开启期，不把中间可能关着的那段读进来（见 withEpoch）。
   * 开关表读不全时什么都不写、回 unknown：读不出的默认值会被当成没有，项目就会接上默认值的旧开启期，把关着那段的消息读进来。
   * 核对和写入在同一段里，段内别的开关写入插不进来。要推进哪些项目按核对时读全的那份清单，不另列一遍：再列时漏读一条，
   * 那个项目就没推进，却答 written。默认值写下之后有一条没改成（读不出、写不进）时，其余的照常推进，最后回 partial：停在那一条的话，
   * 后面一直开着的项目也对不齐，重试时会开新的开启期，漏掉中间那段消息。
   */
  private async writeSwitch(key: string, change: (cur: DreamsRecord) => DreamsRecord): Promise<SwitchWriteOutcome> {
    return this.lock.run(async () => {
      const { entries, isComplete } = await this.records.listChecked()
      if (!isComplete) return 'unknown'
      const all = await this.records.getChecked(DREAMS_ALL_KEY)
      if (!all.isReadable) return 'unknown'
      // 清单里没有默认值、单独读却读到了：列的那一刻整张表看不见（放它的盘短暂断开），清单里没有的项目也不能当成没有
      if (all.value !== undefined && !entries.some(([k]) => k === DREAMS_ALL_KEY)) return 'unknown'
      const now = this.now()
      const allBefore = all.value
      if (key !== DREAMS_ALL_KEY) {
        const rev = allBefore?.reviewSwitchRev ?? 0
        await this.records.update(key, (cur) => {
          const before = cur ?? { id: key }
          const next = change(before)
          return withEpoch(next, allBefore?.reviewEpoch, isAligned(before, rev) && isReviewSwitchOn(before, allBefore), isReviewSwitchOn(next, allBefore), now, rev)
        })
        return 'written'
      }
      let allAfter: DreamsRecord | undefined
      await this.records.update(DREAMS_ALL_KEY, (cur) => {
        const before = cur ?? { id: DREAMS_ALL_KEY }
        const next = change(before)
        const isChanged = before.enabled !== next.enabled || before.sessionReview?.enabled !== next.sessionReview?.enabled
        const counted = isChanged ? { ...next, reviewSwitchRev: (before.reviewSwitchRev ?? 0) + 1 } : next
        allAfter = withEpoch(counted, undefined, isReviewSwitchOn(before, undefined), isReviewSwitchOn(next, undefined), now)
        return allAfter
      })
      const revBefore = allBefore?.reviewSwitchRev ?? 0
      const revAfter = allAfter?.reviewSwitchRev ?? 0
      const failures: Array<{ key: string; error: unknown }> = []
      for (const [k, rec] of entries) {
        if (k === DREAMS_ALL_KEY || k === DREAMS_USAGE_KEY) continue
        if (rec.enabled === undefined && rec.sessionReview?.enabled === undefined && rec.reviewEpoch === undefined) continue
        try {
          await this.records.update(k, cur => (cur === undefined
            ? undefined
            : withEpoch(cur, allBefore?.reviewEpoch, isAligned(cur, revBefore) && isReviewSwitchOn(cur, allBefore), isReviewSwitchOn(cur, allAfter), now, revAfter)))
        } catch (error) {
          failures.push({ key: k, error })
        }
      }
      return failures.length === 0 ? 'written' : { kind: 'partial', failures }
    })
  }

  /**
   * 一次运行开始：记成没做完（原因先写 lost，进程之后任何时候退出，下次都按上次没做完处理）。
   * 运行 id 就是它在账本里的批次条目 id（用不用得上都先记下）；上一次留下还没收尾的条目 id 接着带在这条记录里，
   * 收尾成了才由 stop / complete 去掉。上一次留下的已用名额（quotaUsed）同样接着带，做完才清。串 id 按 chainIdOf 记下，stop 不改它。
   * 返回上一次留下的没做完的运行（没有为 undefined）。持有这个范围的认领时调用。
   */
  async begin(scope: Scope, runId: string, startedAt: number): Promise<DreamsUnfinished | undefined> {
    const key = scopeKey(scope)
    let previous: DreamsUnfinished | undefined
    await this.records.update(key, (cur) => {
      previous = cur?.unfinished
      const quota = previous?.quotaUsed !== undefined ? { quotaUsed: previous.quotaUsed } : {}
      const chainId = chainIdOf(previous, runId)
      const chain = chainId !== undefined ? { chainId } : {}
      return { ...cur, id: key, unfinished: { runId, startedAt, stoppedAt: startedAt, reason: 'lost', entryIds: [...(previous?.entryIds ?? []), runId], ...quota, ...chain } }
    })
    return previous
  }

  /**
   * 一次运行做完：在同一写入段内核对运行 id、写基线、记完成并清掉没做完和连续出错，接手的新运行等这一段结束。
   * 写锁不可用时基线仍带运行 id，对不上完成记录时按不可用。记录里的没做完已经不是这次运行的
   * （认领过期后别的进程开始了新的一次）就什么都不写，返回 false。
   */
  async complete(scope: Scope, run: { runId: string; startedAt: number; endedAt: number }, marks: Record<string, string>, lastResult: DreamsLastResult, checkup?: DreamsCheckup): Promise<boolean> {
    return this.lock.run(async () => {
      const key = scopeKey(scope)
      if ((await this.records.get(key))?.unfinished?.runId !== run.runId) return false
      await this.marks.put(key, { id: key, runId: run.runId, takenAt: run.startedAt, marks })
      return this.records.update(key, (cur) => {
        if (cur?.unfinished?.runId !== run.runId) return undefined
        const { unfinished: _unfinished, failure: _failure, ...rest } = cur
        return { ...rest, completed: run, lastResult, ...(checkup === undefined ? {} : { checkup: mergeCheckup(cur.checkup, checkup) }) }
      })
    })
  }

  /**
   * 一次运行没做完：记下停在什么时候、为什么；出错的连续出错次数加一。同样核对运行 id。
   * entryIds：下次还要收尾的账本条目（这次的，加上这次没能收掉的以前的）。quotaUsed：到这次为止没做完的几次合起来用掉的名额，不给就不改。
   */
  async stop(scope: Scope, runId: string, stopped: { stoppedAt: number; reason: string; entryIds: string[]; quotaUsed?: number }, lastResult: DreamsLastResult, checkup?: DreamsCheckup): Promise<boolean> {
    const key = scopeKey(scope)
    return this.records.update(key, (cur) => {
      if (cur?.unfinished?.runId !== runId) return undefined
      const failure = stopped.reason === 'failed' ? { failure: { count: (cur.failure?.count ?? 0) + 1, failedAt: stopped.stoppedAt } } : {}
      return { ...cur, ...failure, lastResult, ...(checkup === undefined ? {} : { checkup: mergeCheckup(cur.checkup, checkup) }), unfinished: { ...cur.unfinished, ...stopped } }
    })
  }

  /** 这个范围的变化基线。completedRunId 是它最近一次做完的运行；没做完过就没有基线。 */
  async baseline(scope: Scope, completedRunId: string | undefined): Promise<DreamsBaseline> {
    if (completedRunId === undefined) return { kind: 'none' }
    const stored = await this.marks.get(scopeKey(scope))
    return stored?.runId === completedRunId ? { kind: 'ok', marks: stored.marks } : { kind: 'unavailable' }
  }

  /**
   * 这个范围里用户撤销过的梦境合并和矛盾处理的结论。侧表有条目读不出时返回 undefined：不知道撤销过哪些，这一轮不合并、不处理矛盾。
   */
  async undoneMerges(scope: Scope): Promise<ReadonlySet<string> | undefined> {
    const { entries, isComplete } = await this.records.listChecked()
    if (!isComplete) return undefined
    const record = entries.find(([key]) => key === scopeKey(scope))?.[1]
    return new Set((record?.undoneMerges ?? []).map(m => m.key))
  }

  /** 记下用户撤销了这几个梦境合并和矛盾处理的结论（同一个记过的挪到最后），只留最近的 UNDONE_MERGES_MAX 个。记录里的其他内容不动。 */
  async noteUndoneMerges(scope: Scope, keys: readonly string[], at: number): Promise<void> {
    if (keys.length === 0) return
    const key = scopeKey(scope)
    await this.records.update(key, (cur) => {
      const kept = (cur?.undoneMerges ?? []).filter(m => !keys.includes(m.key))
      return { ...cur, id: key, undoneMerges: [...kept, ...[...new Set(keys)].map(k => ({ key: k, at }))].slice(-UNDONE_MERGES_MAX) }
    })
  }

  /** 处理矛盾那一步的续读位置（见 dreamsRecordSchema 的 resolveCursor）；没有为 undefined。 */
  async resolveCursor(scope: Scope): Promise<ResolveCursor | undefined> {
    return (await this.records.get(scopeKey(scope)))?.resolveCursor
  }

  /**
   * 记下处理矛盾那一步的续读位置。核对运行 id（同 stop）：认领被别的进程接手、那边已经开始了新的一次时不写，返回 false。
   * 认领过期但没人接手时照写，这时写进去的仍是这次真实的进度。
   */
  async saveResolveCursor(scope: Scope, runId: string, cursor: ResolveCursor): Promise<boolean> {
    return this.records.update(scopeKey(scope), (cur) => {
      if (cur?.unfinished?.runId !== runId) return undefined
      return { ...cur, resolveCursor: cursor }
    })
  }

  /**
   * 记下回看补记的结论身份（交给用户的在稿记进批次条目之后记；自动写的在写之前先存成 staged，见 commitReviewConclusion）。
   * 按 mergedConclusions 并进已有的：先存下的可以换成交给用户；这个会话的条目被改坏了不记（那个会话已停止回看）。不核对运行 id。
   */
  async addReviewConclusions(scopeKeyOf: string, sessionId: string, conclusions: readonly ReviewConclusion[]): Promise<void> {
    await this.records.update(scopeKeyOf, (cur) => {
      const parsed = parseReviewEntry(cur?.reviewSessions?.[sessionId])
      if (parsed.kind === 'invalid') return undefined
      const entry = parsed.kind === 'ok' ? parsed.entry : { conclusions: [] }
      const merged = mergedConclusions(entry.conclusions, conclusions)
      if (merged === undefined) return undefined
      return { ...(cur ?? { id: scopeKeyOf }), reviewSessions: { ...cur?.reviewSessions, [sessionId]: { ...entry, conclusions: merged } } }
    })
  }

  /**
   * 自动写成之后（提交后步骤）把先存下的结论身份改成 committed、记上写下的那条：正文用写之前存下的结论原文，不从写下的记忆反推
   * （补证时那是目标的正文）。同键同代次已是别的状态的不动；先存下的那条不在（手改、条目坏了之外的情形）时补记一条只带键的。
   * 这个会话的条目被改坏了不记。不核对运行 id：提交后步骤可能由别的进程补做。
   */
  async commitReviewConclusion(scopeKeyOf: string, sessionId: string, conclusion: Omit<ReviewConclusion, 'text'>): Promise<void> {
    await this.records.update(scopeKeyOf, (cur) => {
      const parsed = parseReviewEntry(cur?.reviewSessions?.[sessionId])
      if (parsed.kind === 'invalid') return undefined
      const entry = parsed.kind === 'ok' ? parsed.entry : { conclusions: [] }
      const same = entry.conclusions.find(c => c.key === conclusion.key && c.gen === conclusion.gen)
      if (same !== undefined && same.state !== REVIEW_STAGED) return undefined
      const conclusions = same === undefined
        ? [...entry.conclusions, { ...conclusion, text: '' }]
        : entry.conclusions.map(c => (c === same ? { ...conclusion, text: same.text } : c))
      return { ...(cur ?? { id: scopeKeyOf }), reviewSessions: { ...cur?.reviewSessions, [sessionId]: { ...entry, conclusions } } }
    })
  }

  /**
   * 推一个会话的回看补记水位。在写锁的一段里先按整张开关表重新判生效（resolveSessionReview，和开关写入互斥），再在一次读改写里核对：
   * 记录里的没做完仍是这次运行（runId）、补记仍生效且仍是 gen 那个开启期。mark 为 undefined 时水位不动，只记处理时刻。
   * round 是这次处理所在的那一轮（续跑标记的轮次），记在条目上。写下时去掉别的代次的、水位已越过的结论身份。
   */
  async commitReviewMark(scope: Scope, runId: string, gen: number, sessionId: string, mark: { seq: number; time: number } | undefined, at: number, round?: string): Promise<ReviewMarkOutcome> {
    return this.lock.run(async () => {
      const state = await this.read()
      const review = resolveSessionReview(state, scope)
      if (!review.isOn && review.isUnknown === true) return 'unknown'
      if (state.records.get(scopeKey(scope))?.unfinished?.runId !== runId) return 'lost'
      if (!review.isOn || review.gen !== gen) return 'off'
      return this.writeReviewMark(scope, runId, gen, sessionId, mark, at, round)
    })
  }

  /**
   * 回看补记一步收尾时一次记下这次读到的空闲会话（没有新消息、水位不动、条目已在）的处理时刻和所在的那一轮：轮转靠处理时刻从旧到新，
   * 不逐个推水位，一次运行只整条重写一次这个范围的记录。和 commitReviewMark 一样在写锁里先判生效、核对运行 id 和开启期；
   * 水位和结论身份不动，条目坏了或不在的跳过这个会话。
   */
  async commitReviewIdle(scope: Scope, runId: string, gen: number, sessions: ReadonlyArray<{ sessionId: string; at: number }>, round: string): Promise<Exclude<ReviewMarkOutcome, 'invalid'>> {
    return this.lock.run(async () => {
      const state = await this.read()
      const review = resolveSessionReview(state, scope)
      if (!review.isOn && review.isUnknown === true) return 'unknown'
      if (state.records.get(scopeKey(scope))?.unfinished?.runId !== runId) return 'lost'
      if (!review.isOn || review.gen !== gen) return 'off'
      let outcome: 'written' | 'lost' = 'lost'
      await this.records.update(scopeKey(scope), (cur) => {
        if (cur?.unfinished?.runId !== runId) return undefined
        const next = { ...cur.reviewSessions }
        for (const { sessionId, at } of sessions) {
          const parsed = parseReviewEntry(next[sessionId])
          if (parsed.kind !== 'ok') continue
          next[sessionId] = { ...parsed.entry, reviewedAt: at, round }
        }
        outcome = 'written'
        return { ...cur, reviewSessions: next }
      })
      return outcome
    })
  }

  /** 推水位的那次读改写（在 commitReviewMark 的那一段里）：仍核对运行 id，条目坏了不写。 */
  private async writeReviewMark(scope: Scope, runId: string, gen: number, sessionId: string, mark: { seq: number; time: number } | undefined, at: number, round: string | undefined): Promise<ReviewMarkOutcome> {
    let outcome: ReviewMarkOutcome = 'lost'
    await this.records.update(scopeKey(scope), (cur) => {
      if (cur?.unfinished?.runId !== runId) return undefined
      const parsed = parseReviewEntry(cur.reviewSessions?.[sessionId])
      if (parsed.kind === 'invalid') {
        outcome = 'invalid'
        return undefined
      }
      const entry = parsed.kind === 'ok' ? parsed.entry : { conclusions: [] }
      const next = mark === undefined ? currentMark(entry, gen) : { ...mark, gen }
      const conclusions = next === undefined ? entry.conclusions.filter(c => c.gen === gen) : prunedConclusions(entry.conclusions, next, gen)
      outcome = 'written'
      const entryNext = { ...(next !== undefined ? { mark: next } : {}), conclusions, reviewedAt: at, ...(round !== undefined ? { round } : {}) }
      return { ...cur, reviewSessions: { ...cur.reviewSessions, [sessionId]: entryNext } }
    })
    return outcome
  }

  /** 记下或清掉回看补记「没处理完」的续跑标记（pending 为 undefined 是清掉；round 是这一轮的标识）。核对运行 id。 */
  async noteReviewPending(scope: Scope, runId: string, pending: { at: number; round: string } | undefined): Promise<boolean> {
    return this.records.update(scopeKey(scope), (cur) => {
      if (cur?.unfinished?.runId !== runId) return undefined
      const { reviewPending: _pending, ...rest } = cur
      return pending === undefined ? rest : { ...rest, reviewPending: pending }
    })
  }

  /** 这次运行又用了这么多：累加到它那一行，顺手丢掉七天前的。 */
  async addUsage(runId: string, at: number, tokens: number): Promise<void> {
    if (!(tokens > 0)) return
    await this.records.update(DREAMS_USAGE_KEY, (cur) => {
      const runs = (cur?.runs ?? []).filter(run => run.at > at - 7 * DAY_MS)
      const mine = runs.find(run => run.runId === runId)
      const next = mine === undefined ? [...runs, { runId, at, tokens }] : runs.map(run => (run === mine ? { ...run, at, tokens: run.tokens + tokens } : run))
      return { id: DREAMS_USAGE_KEY, runs: next }
    })
  }
}

/**
 * 开关改动之后的记录：按改前改后的有效值推进开关代次（自己没有时从 fallback 接着算）。有效值一直关、又没有自己的代次时原样返回。
 * 改前算开要开关和代次都记着开：代次记着关、或没对齐默认开关（调用方把 wasSwitchOn 给成假）时按关算，这次由关变开就开新的开启期。
 * allRev 给了就记进代次（项目的）：写下之后它对齐到这个改动次数。
 */
function withEpoch(next: DreamsRecord, fallback: ReviewEpoch | undefined, wasSwitchOn: boolean, isOn: boolean, now: number, allRev?: number): DreamsRecord {
  const previous = next.reviewEpoch ?? fallback
  const wasOn = wasSwitchOn && previous?.isOn === true
  if (!wasOn && !isOn && next.reviewEpoch === undefined) return next
  const epoch = nextReviewEpoch(previous, wasOn, isOn, now)
  return { ...next, reviewEpoch: allRev === undefined ? epoch : { ...epoch, allRev } }
}

/**
 * 项目的代次对齐到默认开关这一刻的改动次数：没有开关跟随默认（不受默认开关影响）、没有自己的代次（直接用 all 的）都算对齐；
 * 自己的代次没记 allRev（旧记录）按没对齐。
 */
function isAligned(record: DreamsRecord, rev: number): boolean {
  return !isFollowingDefault(record) || record.reviewEpoch === undefined || record.reviewEpoch.allRev === rev
}

/** 失败与中断保留前一次体检成功的时刻。 */
function mergeCheckup(previous: DreamsCheckup | undefined, current: DreamsCheckup): DreamsCheckup {
  const succeededAt = current.succeededAt ?? previous?.succeededAt
  return { ...current, ...(succeededAt === undefined ? {} : { succeededAt }) }
}
