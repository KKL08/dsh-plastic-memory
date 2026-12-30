import type { MemoryStore } from '../store.ts'
import { dispositionOf, isImportant, resolveTier } from '../governance/dreams-tiers.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import {
  DECISION_ALTERNATIVES_MARKS, DECISION_BASIS_MARKS, DRILL_CANDIDATES_MAX, DRILL_FIND_HITS, DRILL_READ_MAX_CHARS, DRILL_REASON_MAX, DRILL_WINDOW_MESSAGES,
  buildDrillFillPrompt, buildDrillRequestPrompt, checkDrillRequest, drillAnchorKey, drillExcerpts, drillReadGate, factDay, isFactGap, judgeDrillReply,
  parseDrillReply, parseDrillRequests, recoveredAnchor, resolveMaxDrillDowns,
  type DrillAnchor, type DrillCandidate, type DrillDraft, type DrillGapKind, type DrillGateRefusal, type DrillLog, type DrillRequest,
} from '../governance/drill-down.ts'
import { anchorSourceMode, anchorsOf, isDshAnchor, type MemoryRecord, type SourceAnchor } from '../record-schema.ts'
import { RECOVERED_VERSION, REPLACED_VERSION, STATE_CHANGE_VERSION, byVersionEnd, layerOf, newVersionId, versionReason, type HistoryVersion } from '../storage/history.ts'
import { anchorTimeMatches, isOwnEvent, isRealUserMessage, messageText, relocateByTime, type RawEvent, type SessionLog } from '../session-log.ts'
import type { NoReviewList } from '../storage/no-review.ts'
import { isCompleteRead, type LocatedRecord } from '../storage/table.ts'
import { numberDialogue, type DialogueRef } from '../governance/session-excerpt.ts'
import { basisOf, scopeKeyOf, type ChangeOp, type FieldPatch, type OpBasis } from '../governance/changeset.ts'
import { droppedText, oneLine } from '../governance/dreams-tidy.ts'
import { GLOBAL_SCOPE_KEY, ledgerLabel, scopeKey, scopeOfLedger, type Scope } from '../scope.ts'
import { clipText } from '../save-signals.ts'
import { hasSecret, maskSecrets } from '../secrets.ts'
import { DreamsEntryGone, incompleteScopeError, recoverBlock, recoveredVersionAt, writeRecoveredVersion, type DreamsStep, type DreamsStepContext, type RecoverVersionInput } from './dreams-run.ts'
import { batchUndoneAt, isDreamsRunning, type ReviewDraftDeps } from './dreams-review.ts'
import { applyChangeset } from './changeset.ts'
import { CHANGE_RECEIPT_STEP, drillProposalAdoptedStep, ledgerSteps } from '../governance/op-steps.ts'
import type { DrillDownReport, PendingDecision, RecoveredVersionReceipt } from '../governance/schema.ts'
import { ask } from './dreams-tidy.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import type { RevisedDraft } from '../base/shapes.ts'

/**
 * 记忆梦境整理中的下钻补全（执行器）：读锚指向的会话，和运行计划里的下钻一步。
 * 读到的消息和工具结果原样交给模型，不遮盖；写下的记忆照常过写入时的密钥拦截（细化经变更集，补回版本经 recoverVersion）。
 */

// 下面三个是纯函数，但要用历史版本的取值（版本种类常量、按结束时间排序、版本原因），治理层只能按类型引用存储层，所以放在执行器这一层。

/**
 * 这条记忆能下钻的锚：当前出处清单（anchorsOf，新的在前），再接各历史版本记录的出处（版本按结束时间从新到旧，
 * 每版内同样 anchorsOf 的顺序，带 fromVersion）。并进来的别的记忆的版本（mergedFrom）不算；替换留下的版本（REPLACED_VERSION）
 * 当时成不成立没核实过，也不算，免得模型照着它的出处把被替换的旧内容补成一个过去的状态。按身份键去重，留第一次出现的。
 */
export function drillAnchorsOf(record: MemoryRecord, versions: readonly HistoryVersion[]): DrillAnchor[] {
  const out: DrillAnchor[] = []
  const seen = new Set<string>()
  const push = (a: SourceAnchor, fromVersion?: string) => {
    const d: DrillAnchor = { sessionId: a.sessionId, eventRange: [a.eventRange[0], a.eventRange[1]], at: a.at, ...(a.change !== undefined ? { change: a.change } : {}), ...(a.kind !== undefined ? { kind: a.kind } : {}), ...(a.host !== undefined ? { host: a.host } : {}), ...(a.digest !== undefined ? { digest: a.digest } : {}), ...(fromVersion !== undefined ? { fromVersion } : {}) }
    const key = drillAnchorKey(d)
    if (seen.has(key)) return
    seen.add(key)
    out.push(d)
  }
  for (const a of anchorsOf(record)) push(a)
  for (const v of versions.filter(v => v.mergedFrom === undefined && v.kind !== REPLACED_VERSION).sort(byVersionEnd).reverse()) for (const a of anchorsOf(v.record)) push(a, v.versionId)
  return out
}

/**
 * 代码标出这条记忆的缺口，按 DRILL_GAP_KINDS 的顺序给出：
 * - missing-reason：最近一次状态变化在自己的历史版本和对应的变化记录里都没有原因；
 * - missing-basis / missing-alternatives：类型是 decision，正文里没有对应的标记（DECISION_BASIS_MARKS / DECISION_ALTERNATIVES_MARKS）；
 * - fact-gap：按事实时间轴比相邻两项，有一对 isFactGap 就标。基础序列是自己的历史版本里补回的（RECOVERED_VERSION）以外那些，
 *   按结束时间排好、最后接上当前记录。替换留下的（REPLACED_VERSION）当时成不成立没核实过，不当事实排：序列在它那一位断开（占位 undefined），
 *   不跨过它比较，它两侧各自照常比。补回的版本结束时间是回忆起它的那次会话的时间，不是那个状态的时间，所以按 factDay 插进去：
 *   几个补回版本按 factDay 先后，各插在序列里第一个 factDay 晚于它的那一项之前，没有就接在最后；factDay 为 undefined 的不参与；
 * - premise-changed：类型是 decision，且调用方说它有未决的依据已变条目。
 * versions 是这一层这条记忆的历史（调用方确认读全了才给）。
 */
export function markGaps(input: { record: MemoryRecord; versions: readonly HistoryVersion[]; hasOpenPremiseChange: boolean }): DrillGapKind[] {
  const { record } = input
  const own = input.versions.filter(v => v.mergedFrom === undefined).sort(byVersionEnd)
  const gaps: DrillGapKind[] = []
  const lastState = own.findLast(v => v.kind === STATE_CHANGE_VERSION)
  // 追加正文只记变化、不留档；合并窗口内的连续修改共用一版，最后一次写入的时间才和变化记录对应。
  const trail = record.changeTrail?.find(c => c.kind === STATE_CHANGE_VERSION)
  const versionAt = lastState?.writes.at(-1)?.at ?? lastState?.endedAt
  const hasVersionReason = lastState !== undefined && (trail === undefined || versionAt! >= trail.at) && versionReason(lastState) !== ''
  const hasTrailReason = trail !== undefined && (versionAt === undefined || trail.at >= versionAt) && (trail.reason?.trim() ?? '') !== ''
  if ((lastState || trail) && !hasVersionReason && !hasTrailReason) gaps.push('missing-reason')
  const isDecision = record.type === 'decision'
  if (isDecision && !DECISION_BASIS_MARKS.some(m => record.content.includes(m))) gaps.push('missing-basis')
  if (isDecision && !DECISION_ALTERNATIVES_MARKS.some(m => record.content.includes(m))) gaps.push('missing-alternatives')
  const chain: Array<string | undefined> = [...own.filter(v => v.kind !== RECOVERED_VERSION).map(v => v.kind === REPLACED_VERSION ? undefined : v.record.factTime), record.factTime]
  const recovered = own.filter(v => v.kind === RECOVERED_VERSION && factDay(v.record.factTime) !== undefined)
    .sort((a, b) => factDay(a.record.factTime)! - factDay(b.record.factTime)!)
  for (const v of recovered) {
    const day = factDay(v.record.factTime)!
    const at = chain.findIndex(t => { const d = factDay(t); return d !== undefined && d > day })
    chain.splice(at < 0 ? chain.length : at, 0, v.record.factTime)
  }
  if (chain.some((t, i) => i > 0 && isFactGap(chain[i - 1], t))) gaps.push('fact-gap')
  if (isDecision && input.hasOpenPremiseChange) gaps.push('premise-changed')
  return gaps
}

/**
 * 补回的历史版本：record 取 current 的全部字段，换掉 content、summary、factTime（取稿），sourceTrail 换成 [anchor]，
 * source 换成这个锚的旧三项（sessionId、eventRange、sourceMode），去掉 lastChange 和 stateSince；extras 为空。
 * startedAt、endedAt 都是 anchor.at；kind recovered；writes 只有一项 { op, at, reason? }，reason 是稿里的原因
 * 遮盖疑似密钥（maskSecrets 疑似级）、折成一行、截到 DRILL_REASON_MAX。
 */
export function recoveredVersion(current: MemoryRecord, input: {
  draft: Extract<DrillDraft, { kind: 'recovered' }>
  anchor: SourceAnchor
  versionId: string
  op: string
  at: number
}): HistoryVersion {
  const { lastChange: _l, stateSince: _s, ...rest } = current
  const { draft, anchor } = input
  const reason = draft.reason === undefined ? '' : clipText(oneLine(maskSecrets(draft.reason, { severity: 'suspected' })), DRILL_REASON_MAX)
  return {
    versionId: input.versionId,
    record: { ...rest, content: draft.content, summary: draft.summary, factTime: draft.factTime, sourceTrail: [anchor], source: { sessionId: anchor.sessionId, eventRange: anchor.eventRange, sourceMode: anchorSourceMode(anchor) } },
    extras: {}, startedAt: anchor.at, endedAt: anchor.at, kind: RECOVERED_VERSION,
    writes: [{ op: input.op, at: input.at, ...(reason !== '' ? { reason } : {}) }],
  }
}

/** 读会话要的：宿主的会话日志、会话列表、存档状态，「不回看」清单，这次运行的下钻上限。 */
export interface DrillSourceDeps {
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds'>
  noReview: Pick<NoReviewList, 'isMarkedNoReview'>
  limit: number
}

/** 这次跳过、下次重试的原因（不列进报告、不占名额）：列不出会话、会话在列表里但日志读不出、存档状态读不出、不回看清单读不出。 */
export type DrillRetryReason = 'sessions-unlisted' | 'log-unreadable' | 'archive-unknown' | 'no-review-unknown'
/** 确认读不到的原因（列进报告）：出处是别的宿主写下的、会话不在宿主的会话列表里、标了不回看、锚失效（按时间也找不回）、锚那一段没有可读的消息。 */
export type DrillUnreadableReason = 'other-host' | 'session-gone' | 'no-review' | 'anchor-lost' | 'empty'
/**
 * 按关键词找没给出消息的原因（不列进报告、不算试过这个锚：关键词没找到不说明锚那一段读不到）：没命中；会话分不清哪些事件是自己的
 * （seeded 会话给不出继承边界，整个会话找会把继承来的当成自己的）。
 */
export type DrillMissReason = 'no-hits' | 'boundary-unknown'

/** 只计本次命中或锚范围内因条数、字数没给出的消息。后面有用户原话时，前面的说法可能已被撤回。 */
export type DrillOmission = 'before' | 'after' | 'after-user'

/**
 * 一处下钻的结果。read：读到了，events 是交给 numberDialogue 的那一段（按日志顺序），userSeqs 是其中用户本人原话
 * （isRealUserMessage）的序号；refused：放行没过（drillReadGate）；unreadable：确认读不到；retry：这次跳过；missed：按关键词找没给出消息。
 */
export type DrillOutcome =
  | { kind: 'read'; sessionId: string; isArchived: boolean; events: readonly RawEvent[]; userSeqs: ReadonlySet<number>; omission?: DrillOmission
    /** 按词命中、后面却有用户原话没给出的消息。后面那句可能撤回它，不能单独作写入依据，userSeqs 里也没有。 */
    unsettled: ReadonlySet<number> }
  | { kind: 'refused'; reason: DrillGateRefusal }
  | { kind: 'unreadable'; reason: DrillUnreadableReason }
  | { kind: 'retry'; reason: DrillRetryReason }
  | { kind: 'missed'; reason: DrillMissReason }

/** 读之前的四步走完：读到了这个会话的整份日志，isArchived 是放行时按存档名单判的。 */
export type DrillOpened = { kind: 'opened'; log: SessionLog; isArchived: boolean }

/**
 * 读一处下钻的前四步（下钻补全和核实矛盾共用，见 drillRead 的 1 到 4）：放行、列会话、查不回看、读日志。
 * 别的宿主写下的锚在这之前就记 unreadable other-host：它的会话 id 不拿来问这边的宿主。
 * refused、retry 不记账；unreadable 记进 log.unreadable 和 log.attempted；读到日志时 used 加一、存档的会话记进 archivedSessions，
 * 锚不记进 attempted（读到之后能不能用由调用方定）。
 */
export async function drillOpen(
  request: Pick<DrillRequest, 'memoryId' | 'purpose' | 'anchor'> & { pairAnchors?: readonly DrillAnchor[] }, log: DrillLog, deps: DrillSourceDeps,
): Promise<DrillOpened | Exclude<DrillOutcome, { kind: 'read' | 'missed' }>> {
  const { anchor, memoryId } = request
  if (!isDshAnchor(anchor)) return noteUnreadable(log, memoryId, anchor, 'other-host')
  const sid = anchor.sessionId
  const archived = log.used >= deps.limit ? null : await deps.host.archivedSessionIds()
  const gate = drillReadGate({
    purpose: request.purpose, anchor, archivedOf: id => (archived === null ? undefined : archived.has(id)), used: log.used, limit: deps.limit,
    ...(request.pairAnchors !== undefined ? { pairAnchors: request.pairAnchors } : {}), attempted: log.attempted,
  })
  if (gate.kind !== 'ok') return gate
  const list = await deps.host.listSessions()
  if (list === null) return { kind: 'retry', reason: 'sessions-unlisted' }
  if (!list.some(e => e.id === sid)) return noteUnreadable(log, memoryId, anchor, 'session-gone')
  let isMarked: boolean
  try {
    isMarked = await deps.noReview.isMarkedNoReview(sid)
  } catch {
    return { kind: 'retry', reason: 'no-review-unknown' }
  }
  if (isMarked) return noteUnreadable(log, memoryId, anchor, 'no-review')
  const sl = await deps.host.readSessionLog(sid)
  if (sl === null) return { kind: 'retry', reason: 'log-unreadable' }
  log.used++
  if (gate.isArchived) log.archivedSessions.add(sid)
  return { kind: 'opened', log: sl, isArchived: gate.isArchived }
}

/** 记下一处确认读不到的锚：同一记忆、锚和原因只记一次，锚照常进 log.attempted。 */
export function noteUnreadable(log: DrillLog, memoryId: string, anchor: DrillAnchor, reason: DrillUnreadableReason): { kind: 'unreadable'; reason: DrillUnreadableReason } {
  log.attempted.add(drillAnchorKey(anchor))
  // 报告的行不记宿主和摘要，按记下的几项比
  const row = { memoryId, sessionId: anchor.sessionId, eventRange: [anchor.eventRange[0], anchor.eventRange[1]] satisfies [number, number], at: anchor.at, reason }
  if (log.unreadable.some(item => item.memoryId === memoryId && item.reason === reason && drillAnchorKey(item) === drillAnchorKey(row))) return { kind: 'unreadable', reason }
  log.unreadable.push(row)
  return { kind: 'unreadable', reason }
}

/**
 * 读一处下钻，记进 log。顺序（有先后约束）：
 * 1. 放行：archivedSessionIds 为 null 时存档状态按「不知道」交给 drillReadGate（核实矛盾时 pairAnchors 的会话同样按这份名单判）。
 *    refused、retry 原样返回，不记账；这时不列会话、不读「不回看」清单和日志（名额满了在这一步就拒掉）。
 * 2. listSessions 为 null → retry sessions-unlisted；锚的会话不在列表里 → unreadable session-gone（不读日志）。
 * 3. isMarkedNoReview 抛错 → retry no-review-unknown；为真 → unreadable no-review（不读日志）。
 * 4. readSessionLog 为 null → retry log-unreadable。读到了：used 加一，存档的会话记进 archivedSessions。
 * 5. 往下只看这个会话自己的事件：带数字序号、isOwnEvent 不为 false 的（fork 继承来的前缀不算）。其中有 isOwnEvent 为 unknown 的，
 *    这个会话算「分不清归属」。「可读」的事件：messageText 取得出文字，角色是 user、assistant、tool 之一，user/message 事件的角色
 *    还得是 user（别的来源开的消息不算，同 numberDialogue）。
 * 6. 按关键词找（request.query 给了）：分不清归属 → missed boundary-unknown；否则取 isOwnEvent 为真、可读、正文含关键词（不分大小写）的事件，
 *    取最近的 DRILL_FIND_HITS 条，一条都没有 → missed no-hits。不定位锚。
 * 7. 开窗（没给 query）：锚起点事件（在第 5 步的事件里找）的时间和 at 对不上（anchorTimeMatches），或会话分不清归属时，带 change 的锚
 *    在第 5 步的事件里按 relocateByTime 找回那一轮，整段平移（终点不超过这些事件的最后一条）；找不回 → unreadable anchor-lost。
 *    不带 change 的旧锚按序号原样读。取范围里可读的事件，最多 DRILL_WINDOW_MESSAGES 条；一条都没有 → unreadable empty。
 * 8. 正文合计到 DRILL_READ_MAX_CHARS 为止。按关键词找从最近一条往前取，开窗从第一条往后取。整条地给，起始那条总给，最后按日志顺序交出。
 * 9. unreadable 记进 log.unreadable（{ memoryId, sessionId, eventRange（锚原来的）, at, reason }）和 log.attempted；read 的锚记进 attempted；
 *    missed 两样都不记。
 * 前四步是 drillOpen。只读：不写任何文件、侧表。
 */
export async function drillRead(request: DrillRequest & { pairAnchors?: readonly DrillAnchor[] }, log: DrillLog, deps: DrillSourceDeps): Promise<DrillOutcome> {
  const { anchor, memoryId } = request
  const sid = anchor.sessionId
  const opened = await drillOpen(request, log, deps)
  if (opened.kind !== 'opened') return opened
  const sl = opened.log
  const own = sl.events.filter(e => typeof e.seq === 'number' && isOwnEvent(sl, e) !== false)
  const isUnknown = own.some(e => isOwnEvent(sl, e) === 'unknown')
  let picked: RawEvent[]
  if (request.query !== undefined) {
    if (isUnknown) return { kind: 'missed', reason: 'boundary-unknown' }
    const q = request.query.toLowerCase()
    picked = own.filter(e => isOwnEvent(sl, e) === true && readableText(e)?.toLowerCase().includes(q) === true).reverse()
    if (picked.length === 0) return { kind: 'missed', reason: 'no-hits' }
  } else {
    let [start, end] = anchor.eventRange
    const startTime = own.find(e => e.seq === start)?.time
    const nextTime = own.find(e => e.seq! > end && typeof e.time === 'number')?.time
    if (anchor.change !== undefined && (isUnknown || !anchorTimeMatches(anchor.at, startTime, nextTime))) {
      const relocated = relocateByTime(anchor, own)
      if (relocated === null) return noteUnreadable(log, memoryId, anchor, 'anchor-lost')
      if (relocated !== start) {
        end = Math.min(relocated + end - start, own.at(-1)!.seq!)
        start = relocated
      }
    }
    picked = own.filter(e => e.seq! >= start && e.seq! <= end && readableText(e) !== undefined)
    if (picked.length === 0) return noteUnreadable(log, memoryId, anchor, 'empty')
  }
  let chars = 0
  const events: RawEvent[] = []
  const limit = request.query !== undefined ? DRILL_FIND_HITS : DRILL_WINDOW_MESSAGES
  for (const e of picked) {
    if (events.length === limit) break
    const len = readableText(e)!.length
    if (events.length > 0 && chars + len > DRILL_READ_MAX_CHARS) break
    chars += len
    events.push(e)
  }
  let omission: DrillOmission | undefined
  if (picked.length > events.length) {
    // 可读事件已经筛过来源。按展示时的说话方判遗漏，和能否单独用作写入依据分开。
    omission = request.query !== undefined ? 'before'
      : picked.some((e, i) => i >= events.length && e.type === 'user/message') ? 'after-user' : 'after'
  }
  const unsettled = new Set<number>()
  if (request.query !== undefined) {
    events.reverse()
    const given = new Set(events.map(e => e.seq))
    const [start, end] = anchor.eventRange
    const skipped = own.filter(e => e.type === 'user/message' && !given.has(e.seq) && readableText(e) !== undefined)
    for (const e of events) {
      // 命中在出处范围里的看到范围末尾，和读整处一样；范围外的没有边界可依，看到会话末尾。
      const to = e.seq! >= start && e.seq! <= end ? end : Infinity
      if (skipped.some(s => s.seq! > e.seq! && s.seq! <= to)) unsettled.add(e.seq!)
    }
  }
  log.attempted.add(drillAnchorKey(anchor))
  return { kind: 'read', sessionId: sid, isArchived: opened.isArchived, events, userSeqs: userSeqsOf(sl, events.filter(e => !unsettled.has(e.seq!))), omission, unsettled }
}

/** 可读的消息正文（见 drillRead 第 5 步）；不可读为 undefined。 */
function readableText(e: RawEvent): string | undefined {
  const m = messageText(e)
  if (m === null || !['user', 'assistant', 'tool'].includes(m.role) || (e.type === 'user/message' && m.role !== 'user')) return undefined
  return m.text
}

const userSeqsOf = (log: SessionLog, events: readonly RawEvent[]) => new Set(events.filter(e => isRealUserMessage(log, e)).map(e => e.seq!))

export interface DrillDownStepDeps {
  store: Pick<MemoryStore, 'readRaw' | 'history' | 'locateChecked' | 'writeSection'>
  /** 从未决的「依据已变」找缺口，在批次条目上标出重要改动和待采纳稿。 */
  decisions: Pick<PendingDecisionsStore, 'list' | 'appendDreamsImportantIds'>
  tier: () => unknown
  focusTypes: () => readonly string[]
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds'>
  noReview: Pick<NoReviewList, 'isMarkedNoReview'>
  /** 配置里的下钻上限原值（brewingDreams.maxDrillDowns），用时经 resolveMaxDrillDowns。 */
  maxDrillDowns: () => unknown
  now: () => number
}

/**
 * 运行计划里的下钻补全一步（排在合并零碎记忆之后、处理矛盾之前）。没有新变化、上次也做完了的时候跳过；上限为 0 时不做。
 * 1. 候选：本范围这一层在用、id 唯一、上次以来变过、没留给下次、不含密钥（疑似级也算）、至少有一个锚的记忆。
 *    只列这边写下的锚；锚全是别的宿主写下的不交给模型，有缺口的进报告的读不到。历史读不全的不交给模型，
 *    记跳过、留到下次。按代码标出的缺口多少、再按 id 排，最多 DRILL_CANDIDATES_MAX 条，排不进去又有缺口的留到下次。没有候选就不调模型。
 * 2. 请求：一次模型调用（没有代码标出的缺口时也问，让模型自己提）。回复读不出时有缺口的候选留到下次，这一步照常结束。
 * 3. 逐个请求核对（这一步只做补缺口）、读锚指向的会话；读不到的进报告，这次读不出的留到下次，名额满了的记跳过并留到下次。
 * 4. 补写：一次模型调用。依据全是用户本人原话且档位允许的直接写（细化走变更集，补回的过去状态写成历史版本），其余的稿遮盖后进报告交给用户。
 * 每次模型调用之后、每个请求之前看要不要让路。
 */
export const drillDownStep = (deps: DrillDownStepDeps): DreamsStep => ({
  name: 'drill-down',
  needsChanges: true,
  async run(ctx) {
    if (ctx.isInvestigated) return
    const limit = resolveMaxDrillDowns(deps.maxDrillDowns())
    if (limit === 0) return
    const read = await deps.store.readRaw(ctx.scope)
    if (!isCompleteRead(read)) throw incompleteScopeError(read)
    const byId = new Map<string, LocatedRecord>()
    const doubled = new Set<string>()
    for (const found of read.records) {
      if (found.record.status !== 'active') continue
      if (byId.has(found.record.id)) doubled.add(found.record.id)
      byId.set(found.record.id, found)
    }
    for (const id of doubled) byId.delete(id)
    const label = ledgerLabel(ctx.scope)
    const premise = new Set((await deps.decisions.list())
      .filter(e => e.kind === 'premise-changed' && (e.workspaces === undefined || e.workspaces[0] === label))
      .flatMap(e => e.memoryIds.slice(0, 1)))
    const all: Array<DrillCandidate & { versions: readonly HistoryVersion[] }> = []
    for (const [id, found] of byId) {
      // 文件格式允许空 id，这样的记忆不会有历史版本（历史存储也不收空 id），不是候选
      if (id === '' || !ctx.isChanged(id) || ctx.isHeldForNextRun(id) || hasSecret(found.record)) continue
      const listing = await deps.store.history.list(layerOf(found), id)
      if (!listing.isComplete) {
        ctx.skip({ kind: 'drill-down', target: id, reason: 'history-unreadable' })
        ctx.markUnprocessed([id])
        continue
      }
      const recorded = drillAnchorsOf(found.record, listing.versions)
      if (recorded.length === 0) continue
      // 别的宿主写下的读不了，不列给模型选；一个都读不了、又有缺口的记一处读不到
      const anchors = recorded.filter(isDshAnchor)
      const gaps = markGaps({ record: found.record, versions: listing.versions, hasOpenPremiseChange: premise.has(id) })
      if (anchors.length === 0) {
        if (gaps.length > 0) noteUnreadable(ctx.drillLog, id, recorded[0]!, 'other-host')
        continue
      }
      all.push({ record: found.record, gaps, anchors, versions: listing.versions })
    }
    all.sort((a, b) => b.gaps.length - a.gaps.length || (a.record.id < b.record.id ? -1 : 1))
    const offered = all.slice(0, DRILL_CANDIDATES_MAX)
    ctx.markUnprocessed(all.slice(DRILL_CANDIDATES_MAX).filter(c => c.gaps.length > 0).map(c => c.record.id))
    if (offered.length === 0) return
    const llm = await ctx.llm()
    const requests = await ask(llm, buildDrillRequestPrompt(offered), parseDrillRequests, ctx)
    if (ctx.shouldStop()) return
    if (requests === undefined) {
      ctx.markUnprocessed(offered.filter(c => c.gaps.length > 0).map(c => c.record.id))
      return
    }
    const byCandidate = new Map(offered.map(c => [c.record.id, c]))
    const candidates = new Map(offered.map(c => [c.record.id, c.anchors]))
    const seen = new Set<string>()
    let seq = 0
    for (const raw of requests) {
      if (ctx.shouldStop()) return
      const check = checkDrillRequest({ request: raw, candidates, purposes: ['fill-gap'], seen })
      if (!check.ok) {
        ctx.skip({ kind: 'drill-down', target: droppedText(check.memoryId ?? '', candidates), reason: check.reason })
        continue
      }
      const { request } = check
      seen.add(request.memoryId)
      const outcome = await drillRead(request, ctx.drillLog, { host: deps.host, noReview: deps.noReview, limit })
      if (outcome.kind === 'refused' || outcome.kind === 'missed') {
        // 关键词没命中：找了没有、没东西可补，只记明细
        ctx.skip({ kind: 'drill-down', target: request.memoryId, reason: outcome.reason, isCounted: outcome.reason !== 'no-hits' })
        if (outcome.reason === 'over-limit') ctx.markUnprocessed([request.memoryId])
        continue
      }
      if (outcome.kind === 'retry') {
        ctx.markUnprocessed([request.memoryId])
        continue
      }
      if (outcome.kind === 'unreadable') continue
      const cand = byCandidate.get(request.memoryId)!
      const numbered = numberDialogue([{ sessionId: outcome.sessionId, events: outcome.events }], 1, { numberSpeakers: ['user', 'assistant'] })
      const userRefs = outcome.omission === 'after-user' ? new Set<number>() : new Set([...numbered.refs].filter(([, r]) => outcome.userSeqs.has(r.seq)).map(([n]) => n))
      const reply = await ask(llm, buildDrillFillPrompt({ record: cand.record, versions: cand.versions, gap: request.gap, dialogue: numbered.blocks[0]! }), parseDrillReply, ctx)
      if (ctx.shouldStop()) return
      if (reply === undefined) continue
      const judged = judgeDrillReply(reply, { current: cand.record, refs: numbered.refs, userRefs })
      if (judged.kind === 'none') continue
      if (judged.kind === 'skip') {
        ctx.skip({ kind: 'drill-down', target: request.memoryId, reason: judged.reason })
        continue
      }
      const current = await deps.store.locateChecked(request.memoryId, ctx.scope)
      // 分档时读不全也走候选读取的错误路径，不能让一次读取失败变成直接写的许可。
      if (current.unread.length > 0) throw incompleteScopeError({ listedUnread: current.unread.map(p => p.path) })
      const important = current.value !== undefined && isImportant(current.value.record, deps.focusTypes())
      const disposition = dispositionOf({ isLocked: false, isConfident: judged.kind === 'direct', isImportant: important, tier: resolveTier(deps.tier()) })
      const opId = `${ctx.runId}:drill:${++seq}`
      // 现读的记录只用来分档。出稿和直接写都要按提问时的依据复核。
      await applyDrillConclusion({
        record: cand.record, gap: request.gap, anchor: request.anchor, opId,
        kind: disposition === 'apply' ? 'direct' : 'hand-over', draft: judged.draft, refs: judged.refs.map(n => numbered.refs.get(n)!),
      }, ctx, deps.now)
      if (important && (ctx.drillLog.proposals.at(-1)?.id === opId || ctx.drillLog.filled.at(-1)?.opId === opId)) {
        // 只出稿时还没写过记忆，用空变更集建立这次运行的条目。
        if (ctx.entryId() === undefined) await ctx.apply([])
        if (!await deps.store.writeSection(() => deps.decisions.appendDreamsImportantIds(ctx.runId, [opId]))) throw new DreamsEntryGone()
      }
    }
  },
})

/**
 * 按判好的去向补写一条或留下采纳稿，结果记在这次运行的下钻账里。refs 是判定采信的依据，按引用顺序给。
 * opId 由调用方在整次运行内分配，补回历史版本和采纳稿都用它认回执。
 */
export async function applyDrillConclusion(input: {
  record: MemoryRecord; gap: string; anchor: Pick<DrillAnchor, 'kind'>; opId: string
  kind: 'direct' | 'hand-over'; draft: DrillDraft; refs: readonly DialogueRef[]
}, ctx: DreamsStepContext, now: () => number): Promise<void> {
  const { record: r, gap, anchor: anchorFrom, opId, kind, draft, refs } = input
  const excerpts = drillExcerpts(refs)
  const mask = (text: string) => maskSecrets(text, { severity: 'suspected' })
  if (kind === 'hand-over') {
    // 采纳时照自动补写的同一条路写：细化按出稿时的正文、摘要核对，补回按出稿时的扫描指纹核对，操作 id 就是稿的 id
    ctx.drillLog.proposals.push({
      id: opId, state: 'open', memoryId: r.id, gap, kind: draft.kind, content: mask(draft.content),
      ...(draft.summary !== undefined ? { summary: mask(draft.summary) } : {}),
      ...(draft.kind === 'recovered' ? { factTime: draft.factTime } : {}),
      ...(draft.reason !== undefined ? { reason: mask(draft.reason) } : {}),
      excerpts, basis: basisOf(r),
      ...(draft.kind === 'refine' ? { expect: refineExpect(r, draft.summary !== undefined) } : { anchor: recoveredAnchor(refs, r.updatedAt, anchorFrom) }),
    })
    return
  }
  if (draft.kind === 'refine') {
    const op: ChangeOp = {
      id: opId, kind: 'edit', memoryId: r.id, scopeKey: scopeKeyOf(r), basis: [basisOf(r)], change: 'refine',
      patch: { content: draft.content, ...(draft.summary !== undefined ? { summary: draft.summary } : {}) },
      expect: refineExpect(r, draft.summary !== undefined),
    }
    const o = (await ctx.apply([op])).outcomes.find(x => x.opId === opId)
    if (o?.kind === 'applied') ctx.drillLog.filled.push({ memoryId: r.id, gap, kind: 'refine', opId, excerpts })
    else if (o?.kind === 'skipped' && o.reason === 'quota') ctx.markUnprocessed([r.id])
  } else {
    const anchor = recoveredAnchor(refs, r.updatedAt, anchorFrom)
    const done = await ctx.recoverVersion({ op: opId, basis: basisOf(r), endedAt: anchor.at, build: (current, versionId) => recoveredVersion(current, { draft, anchor, versionId, op: opId, at: now() }) })
    if (done.kind === 'applied') ctx.drillLog.filled.push({ memoryId: r.id, gap, kind: 'recovered', opId, excerpts })
    else if (done.reason === 'history-unreadable') ctx.markUnprocessed([r.id])
  }
}

/** 细化要核对的原值：正文，稿带摘要时连同摘要。 */
const refineExpect = (r: MemoryRecord, hasSummary: boolean): FieldPatch => ({ content: r.content, ...(hasSummary ? { summary: r.summary } : {}) })

/**
 * 采纳一份下钻稿的结果（同回看补记稿的采纳）：adopted 写下了，receiptOp 是回执的 op（可单撤）；
 * failed 什么都没写、稿还待定：这次运行的条目读不出、补回稿要读的历史读不全，或稿本身不完整（见 isDrillProposalWellFormed）。
 */
export type AdoptDrillResult = { kind: 'adopted'; memoryId: string; receiptOp: string } | { kind: 'stale' } | { kind: 'gone' } | { kind: 'busy' } | { kind: 'failed' }

type DrillProposal = DrillDownReport['proposals'][number]

/**
 * 一份下钻稿此刻能不能采纳：有 id（上一个发布版写的稿没有）、还是待定的、稿本身完整（isDrillProposalWellFormed），
 * 所在的运行没有整次撤销过（batchUndoneAt，撤没撤干净都算），所在的那一串也没有还原过（isRestored）。
 * 报告里的按钮和稿数用它；采纳在写入段里按它复核。
 */
export function isDrillProposalAdoptable(proposal: DrillProposal, entry: Pick<PendingDecision, 'batchUndoneAt' | 'sessionReview' | 'workspaces'>, isRestored: boolean): boolean {
  return isDrillProposalOpen(proposal, entry, isRestored) && isDrillProposalWellFormed(proposal, entry)
}

/** 稿还待定、有 id，所在的运行没有整次撤销过、没有还原过。 */
function isDrillProposalOpen(proposal: Pick<DrillProposal, 'id' | 'state'>, entry: Pick<PendingDecision, 'batchUndoneAt' | 'sessionReview'>, isRestored: boolean): boolean {
  return proposal.id !== undefined && proposal.state === 'open' && batchUndoneAt(entry) === undefined && !isRestored
}

/**
 * 稿本身完整、对得上：种类是细化或补回；依据（basis）指着卡上那条记忆，作用域是这次运行的范围或全局；
 * 细化带出稿时的原值（expect）；补回带摘要、事实时间和那一版的出处（自动补写写版本时用的几项）。
 */
function isDrillProposalWellFormed(p: DrillProposal, entry: Pick<PendingDecision, 'workspaces'>): boolean {
  const label = entry.workspaces?.[0]
  const basis = p.basis
  if (label === undefined || basis === undefined || basis.memoryId !== p.memoryId) return false
  if (basis.scopeKey !== GLOBAL_SCOPE_KEY && basis.scopeKey !== scopeKey(scopeOfLedger(label))) return false
  if (p.kind === 'refine') return p.expect !== undefined
  return p.kind === 'recovered' && p.summary !== undefined && p.factTime !== undefined && p.anchor !== undefined
}

/**
 * 交给用户的一份下钻稿此刻在条目上的样子：failed 条目读不出（不能当成不在），或稿不完整（isDrillProposalWellFormed）；
 * gone 条目或稿不在（没有 id 的旧稿认不出）；stale 已不是待定的，或运行整次撤销过、还原过。
 * receipt：条目上已有的这份稿的补回回执（op 就是稿的 id），上次采纳记下了、没走完时才有。
 * 只读、不占条目：界面交给模型改稿时也用它取账本里那份。
 */
export async function proposalOf(entryId: string, proposalId: string, deps: Pick<ReviewDraftDeps, 'decisions' | 'isRunRestored'>): Promise<
  { kind: 'ok'; proposal: DrillProposal & Required<Pick<DrillProposal, 'basis'>>; label: string; receipt: RecoveredVersionReceipt | undefined } | { kind: 'stale' } | { kind: 'gone' } | { kind: 'failed' }
> {
  const checked = await deps.decisions.getChecked(entryId)
  if (checked.kind === 'unreadable') return { kind: 'failed' }
  const entry = checked.kind === 'found' ? checked.entry : undefined
  const proposal = entry?.drillDown?.proposals.find(p => p.id === proposalId)
  const label = entry?.workspaces?.[0]
  if (proposal === undefined || label === undefined) return { kind: 'gone' }
  if (!isDrillProposalOpen(proposal, entry!, await deps.isRunRestored(entryId))) return { kind: 'stale' }
  if (!isDrillProposalWellFormed(proposal, entry!)) return { kind: 'failed' }
  return { kind: 'ok', proposal: { ...proposal, basis: proposal.basis! }, label, receipt: entry!.recoveredVersions?.find(r => r.op === proposalId) }
}

/**
 * 采纳交给用户的一份下钻稿（界面里用户点的）：占住这批条目，在写入段里复核稿还待定、这次运行已结束，再照自动补写的同一条路写：
 * 细化是带 expect 的 edit 操作（经变更集，回执记进同一条目，稿改成已采纳是同一个操作日志行里的一步），
 * 补回是 writeRecoveredVersion（回执先记、再写版本，写成后把稿改成已采纳）；条目上已有这份稿的补回回执时（上次没走完）
 * 不再记回执、不另取版本标识，见 finishRecovered。目标出稿后改过回 stale、不在了回 gone，什么都不写。
 * 「稿已采纳」步骤的处理器要已登记（reviewSteps）。
 * 带 revised 时细化的正文取它；稿带摘要时摘要取它（不带用稿的），稿不带摘要时不写摘要（补丁多出摘要会被当成目标改过）。
 * 补回稿写的是过去的一版，带 revised 回 failed、什么都不写。
 */
export async function adoptDrillProposal(entryId: string, proposalId: string, deps: ReviewDraftDeps, revised?: RevisedDraft): Promise<AdoptDrillResult> {
  const release = await deps.decisions.hold(entryId)
  if (release === undefined) return { kind: 'busy' }
  try {
    if (!deps.store.hasStep(CHANGE_RECEIPT_STEP)) deps.store.registerSteps(ledgerSteps(deps.decisions, deps.log))
    return await deps.store.writeSection(async (): Promise<AdoptDrillResult> => {
      const found = await proposalOf(entryId, proposalId, deps)
      if (found.kind !== 'ok') return found
      if (revised !== undefined && found.proposal.kind !== 'refine') return { kind: 'failed' }
      const scope = scopeOfLedger(found.label)
      if (await isDreamsRunning(scope, deps)) return { kind: 'busy' }
      const { proposal: p } = found
      const { basis } = p
      if (p.kind === 'refine') {
        const op: ChangeOp = {
          id: proposalId, kind: 'edit', memoryId: basis.memoryId, scopeKey: basis.scopeKey, basis: [basis], change: 'refine',
          patch: { content: revised?.content ?? p.content, ...(p.summary !== undefined ? { summary: revised?.summary ?? p.summary } : {}) }, expect: p.expect!,
        }
        const r = await applyChangeset([op], {
          entryId, by: 'gui', at: deps.now(), isSecretChecked: false, isUserConfirmed: true,
          // 原样采纳只是补了原因，内容仍是原来那时定下的；带补充要求的是用户当场定的
          ...(revised === undefined ? { asOf: 'inherit' as const } : {}),
          afterCommit: () => [drillProposalAdoptedStep({ entryId, proposalId })],
        }, { store: deps.store, snapshots: deps.snapshots, decisions: deps.decisions, ...(deps.log !== undefined ? { log: deps.log } : {}) })
        const o = r.outcomes[0]!
        if (o.kind === 'applied') return { kind: 'adopted', memoryId: o.memoryId, receiptOp: o.writeOp }
        return o.kind === 'skipped' && (o.reason === 'gone' || o.reason === 'moved') ? { kind: 'gone' } : { kind: 'stale' }
      }
      const anchor = p.anchor!
      const draft = { kind: 'recovered' as const, content: p.content, summary: p.summary!, factTime: p.factTime!, ...(p.reason !== undefined ? { reason: p.reason } : {}) }
      const input = {
        op: proposalId, basis, endedAt: anchor.at,
        build: (current: MemoryRecord, versionId: string) => recoveredVersion(current, { draft, anchor, versionId, op: proposalId, at: deps.now() }),
      }
      const written = await adoptRecovered(entryId, found.receipt, scope, input, deps)
      if (written !== 'written') return { kind: written }
      await deps.decisions.markDrillProposalAdopted(entryId, proposalId, proposalId)
      return { kind: 'adopted', memoryId: basis.memoryId, receiptOp: proposalId }
    })
  } finally {
    await release().catch(() => {})
  }
}

/** 采纳一份补回稿（补缺口、回看补记共用）：首次照自动补写的路写；条目上已有这份稿的回执时接着上次没走完的做。written 之后由调用方标已采纳。 */
export async function adoptRecovered(
  entryId: string, receipt: RecoveredVersionReceipt | undefined, scope: Scope, input: RecoverVersionInput, deps: ReviewDraftDeps,
): Promise<'written' | 'failed' | 'gone' | 'stale'> {
  if (receipt !== undefined) return finishRecovered(entryId, receipt, scope, input, deps)
  const written = await writeRecoveredVersion(entryId, scope, input, 'gui', deps)
  if (written.kind === 'applied') return 'written'
  if (written.kind === 'entry-gone' || written.reason === 'gone') return 'gone'
  return written.reason === 'history-unreadable' ? 'failed' : 'stale'
}

/**
 * 上次采纳补回稿已记下回执、没走完（版本写失败，或标已采纳没写成）：这一层已有这份稿写的版本（writes 里的 op 是稿的 id）就不再写；
 * 没有就按首次采纳同一个比较（recoverBlock）复核再写。回执里的版本标识已被别的版本占了（另一份稿刚好取到同一个），
 * 换一个没人用的标识、先把回执改成它再写，撤销按回执找到的就是这份稿写的那一版。这一层历史读不全回 failed，什么都不写。
 * written 之后由调用方标已采纳。
 */
async function finishRecovered(
  entryId: string, receipt: RecoveredVersionReceipt, scope: Scope, input: { basis: OpBasis; endedAt: number; build: RecoverVersionInput['build'] }, deps: ReviewDraftDeps,
): Promise<'written' | 'failed' | 'gone' | 'stale'> {
  const found = await deps.store.locate(receipt.memoryId, scope)
  if (found === undefined || scopeKeyOf(found.record) !== receipt.scopeKey) return 'gone'
  const layer = layerOf(found)
  const listing = await deps.store.history.list(layer, found.record.id)
  if (!listing.isComplete) return 'failed'
  if (listing.versions.some(v => v.writes.some(w => w.op === receipt.op))) return 'written'
  // 读完历史再定位一次复核（同 writeRecoveredVersion），版本按这次读到的拼
  const again = await deps.store.locate(receipt.memoryId, scope)
  const blocked = recoverBlock(again, input.basis, 'gui', deps.now())
  if (blocked !== undefined) return blocked === 'gone' ? 'gone' : 'stale'
  const taken = listing.versions.map(v => v.versionId)
  const versionId = taken.includes(receipt.versionId) ? newVersionId(input.endedAt, taken) : receipt.versionId
  const version = recoveredVersionAt(again!, versionId, input.build)
  if (version === undefined) return 'stale'
  if (versionId !== receipt.versionId) await deps.decisions.updateRecoveredVersion(entryId, { ...receipt, versionId })
  await deps.store.history.write(layer, version)
  return 'written'
}

/** 不用交给用户的一份下钻稿：只改稿的状态。dismissed 改了；stale 已不是待定的；gone 条目或稿不在；busy 这批条目正被别处处理。 */
export async function dismissDrillProposal(entryId: string, proposalId: string, deps: Pick<ReviewDraftDeps, 'store' | 'decisions'>): Promise<'dismissed' | 'stale' | 'gone' | 'busy'> {
  const release = await deps.decisions.hold(entryId)
  if (release === undefined) return 'busy'
  try {
    return await deps.store.writeSection(() => deps.decisions.dismissDrillProposal(entryId, proposalId))
  } finally {
    await release().catch(() => {})
  }
}
