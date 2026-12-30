import type { MemoryStore } from '../store.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { isCompleteRead, newWriteOp } from '../storage/table.ts'
import { anchorsOf, isDshAnchor, newMemoryId, type MemoryRecord } from '../record-schema.ts'
import { initialProvenance, type ChangeAnchor } from '../change.ts'
import { historyWithMerged } from '../merged-history.ts'
import type { MemoryTypeDefinition } from '../types.ts'
import { ledgerLabel, scopeKey, scopeOfLedger, visibleScope, type Scope } from '../scope.ts'
import { maskSecrets } from '../secrets.ts'
import { isOwnEvent, isRealUserMessage, reviewLogProblem, type SessionLog } from '../session-log.ts'
import { findMemoryCandidates } from '../search/memory-candidates.ts'
import { findNearDuplicate, listSimilar } from '../create-gate.ts'
import { isRunUnstopped, type DreamsStore, type DreamsState } from '../governance/dreams-records.ts'
import type { CheckupRecordStore } from '../governance/checkup-records.ts'
import { usageWithin, type DreamsConfig } from '../governance/dreams-gate.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import { CREATE_RECEIPT_FIELDS, basisOf, copyKey, fieldDigest, scanFingerprint, scopeKeyOf, type ChangeOp } from '../governance/changeset.ts'
import { CHANGE_RECEIPT_STEP, changeReceiptStep, ledgerSteps, reviewConclusionStep, reviewDraftAdoptedStep } from '../governance/op-steps.ts'
import { genId, type PendingDecision, type RecoveredVersionReceipt, type ReviewDraftRecord, type ReviewReportItem, type SessionReviewReport } from '../governance/schema.ts'
import type { SemanticLlm } from '../governance/semantic-scan.ts'
import { numberDialogue, type DialogueRef } from '../governance/session-excerpt.ts'
import { drillExcerpts } from '../governance/drill-down.ts'
import { rulingsOf, settledAt } from '../governance/memory-timeline.ts'
import { DREAMS_INITIATOR } from '../governance/write-gate.ts'
import {
  REVIEW_BATCHES_PER_RUN, REVIEW_CREATE_CONFIDENCE, REVIEW_STAGED,
  buildRelationPrompt, buildReviewPrompt, conclusionKey, conclusionOf, currentMark, findSameConclusion, isExactProjectTarget, judgeReviewItem, mergeConclusions, nextMarkSeq,
  parseRelationReply, parseReviewEntry, parseReviewReply, resolveSessionReview, reviewAnchor, reviewBatch, reviewDisposition, reviewMessages,
  reviewStart, type ReviewConclusion, type ReviewDraft, type ReviewRelation,
} from '../governance/session-review.ts'
import { applyChangeset, type ChangesetDeps } from './changeset.ts'
import { copyRefOf, locateCopy } from './workspace-gate.ts'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { HostSessionEntry, SessionLogs } from '../capabilities/session-logs.ts'
import type { RevisedDraft } from '../base/shapes.ts'
import { DreamsRunTakenOver, withRestoreNote, type RecoverVersionInput, type DreamsStep, type DreamsStepContext } from './dreams-run.ts'

/**
 * 记忆梦境的回看补记：按会话水位往后读用户最近的对话，把漏记的内容补下来，按说法的先后给已有记忆补出处、更新正文或补回历史版本。
 * 纯规则在 governance/session-review.ts；这里是运行计划里的那一步、未回看计数和交给界面的三个函数（会话清单、采纳稿、忽略稿）。
 * 读到的会话原文原样交给模型。宁可不写也不错写：读不全、复核不过、候选变了一律不写，水位停在没处理的那条之前。
 */

/** 回看补记一步和未回看计数要用的。 */
export interface SessionReviewDeps {
  /** 取候选和历史，自动改动已有记忆时在同一个写入段里复核、写入。 */
  store: Pick<MemoryStore, 'readRaw' | 'get' | 'locate' | 'history' | 'writeSection'>
  dreams: Pick<DreamsStore, 'read' | 'commitReviewMark' | 'commitReviewIdle' | 'addReviewConclusions' | 'commitReviewConclusion' | 'noteReviewPending'>
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds' | 'sessionTitleOf'>
  /** 「不回看」清单；两个读口读不出时都抛错。 */
  noReview: { isMarkedNoReview(sessionId: string): Promise<boolean>; sessionIds(): Promise<ReadonlySet<string>> }
  /** 列到的会话各归哪个项目。 */
  workspacesOf: ProjectAttributor['ofListed']
  /** 当前场景的类型（补记只写这些类型）。 */
  types: () => readonly MemoryTypeDefinition[]
  /** 和处理矛盾共用实时档位和重点类型，按目标记忆的来源判重要性。 */
  tier: () => unknown
  focusTypes: () => readonly string[]
  config: () => DreamsConfig
  now: () => number
}

/** 按关系判断给出的改法生成精确更新，写入时核对目标原值。出处和内容时间由调用方交给写入段。 */
export function updateOp(id: string, target: MemoryRecord, update: NonNullable<ReviewDraftRecord['update']>, factTime: string | undefined): ChangeOp {
  const { memoryId, scopeKey, content, summary, name, change, previous, reason } = update
  const writesDate = factTime !== undefined || change === 'state-change'
  return {
    id, kind: 'edit', memoryId, scopeKey, basis: [basisOf(target)], change, previous, reason, givenFactTime: factTime,
    patch: { content, summary, ...(name !== undefined ? { name } : {}), ...(writesDate ? { factTime: factTime ?? null } : {}) },
    expect: { content: target.content, summary: target.summary, ...(name !== undefined ? { name: target.name } : {}), ...(writesDate ? { factTime: target.factTime ?? null } : {}) },
  }
}

async function recoveryInput(op: string, target: MemoryRecord, draft: Pick<ReviewDraft, 'content' | 'summary' | 'factTime'>, anchor: ReturnType<typeof reviewAnchor>, by: string, at: number): Promise<RecoverVersionInput> {
  // 补缺口的采纳也依赖这里的运行状态检查，等实际补回时再取拼版本的函数。
  const { recoveredVersion } = await import('./dreams-drill.ts')
  const source = { ...anchor, change: 'state-change', by }
  return {
    op, basis: basisOf(target), endedAt: source.at,
    build: (current, versionId) => recoveredVersion(current, {
      draft: { kind: 'recovered', content: draft.content, summary: draft.summary, factTime: draft.factTime! },
      anchor: source, versionId, op, at,
    }),
  }
}

/** 本项目可回看的会话（含标了不回看的，isMarked 为真）；三个读口任一读不出时是读不出的原因。 */
type Listing = { state: 'ok'; sessions: Array<HostSessionEntry & { isMarked: boolean }> } | { state: 'sessions-unlisted' | 'archive-unknown' | 'no-review-unknown' }

/** 会话清单：宿主列出的、归这个项目、不是子 agent、没存档的。会话列表、存档名单、不回看清单任一返回 null 或抛错时给原因。 */
async function listSessionsOf(workspacePath: string, deps: Pick<SessionReviewDeps, 'host' | 'noReview' | 'workspacesOf'>): Promise<Listing> {
  const entries = await deps.host.listSessions().catch(() => null)
  if (entries === null) return { state: 'sessions-unlisted' }
  const archived = await deps.host.archivedSessionIds().catch(() => null)
  if (archived === null) return { state: 'archive-unknown' }
  const marked = await deps.noReview.sessionIds().catch(() => null)
  if (marked === null) return { state: 'no-review-unknown' }
  const reviewable = entries.filter(e => !e.isSubagent && !archived.has(e.id))
  const workspacePaths = await deps.workspacesOf(reviewable)
  return { state: 'ok', sessions: reviewable.filter((_, i) => workspacePaths[i] === workspacePath).map(e => ({ ...e, isMarked: marked.has(e.id) })) }
}

/** 一个会话这次读到的：日志、起点、要给模型的消息；读不全、条目坏了时是原因。 */
type SessionRead =
  | { kind: 'ok'; log: SessionLog; from: number; messages: SessionLog['events']; conclusions: ReviewConclusion[] }
  | { kind: 'incomplete'; reason: string }
  | { kind: 'invalid' }

/** 读一个会话：水位条目、日志、读全检查（checkMark 为假时不核对水位那条的时间，计数用）。 */
async function readSession(sessionId: string, raw: unknown, review: { gen: number; since: number }, checkMark: boolean, deps: Pick<SessionReviewDeps, 'host'>): Promise<SessionRead> {
  const parsed = parseReviewEntry(raw)
  if (parsed.kind === 'invalid') return { kind: 'invalid' }
  const entry = parsed.kind === 'ok' ? parsed.entry : undefined
  const log = await deps.host.readSessionLog(sessionId)
  if (log === null) return { kind: 'incomplete', reason: 'log-unreadable' }
  const from = reviewStart(entry, review, log.events)
  const problem = reviewLogProblem(log, sessionId, checkMark ? currentMark(entry, review.gen) : undefined, from)
  if (problem !== undefined) return { kind: 'incomplete', reason: problem }
  return { kind: 'ok', log, from, messages: reviewMessages(log, from), conclusions: (entry?.conclusions ?? []).filter(c => c.gen === review.gen && c.state !== REVIEW_STAGED) }
}

/**
 * 未回看的用户消息数（调度预查和认领后复查共用，见 DreamsRunDeps.countUnreviewed）：补记不生效（含开关表读不全）为 0；有「没处理完」的续跑标记时为
 * Infinity（绕过新消息数和变化数门槛，间隔照常）；会话清单读不出为 0（补记那一步同样读不了）。逐个可回看、没标不回看的会话，
 * 读日志之前同补记那一步复核许可（permitOf）：这个会话存档了、标了不回看就跳过它；补记不生效、换了开启期、读不全就停，按 0。
 * 读全的（不核对水位那条的时间）数起点之后用户本人说的话，数到 minNewMessages 就停。
 */
export async function countUnreviewed(scope: Scope, state: DreamsState, deps: SessionReviewDeps): Promise<number> {
  const review = resolveSessionReview(state, scope)
  if (!review.isOn || scope.kind !== 'workspace') return 0
  const record = state.records.get(scopeKey(scope))
  if (record?.reviewPending !== undefined) return Infinity
  const threshold = deps.config().minNewMessages
  const listing = await listSessionsOf(scope.workspacePath, deps)
  if (listing.state !== 'ok') return 0
  let count = 0
  for (const session of listing.sessions) {
    if (session.isMarked) continue
    const permit = await permitOf(scope, review.gen, session.id, deps)
    if (permit !== undefined) {
      if (SESSION_STOPS.has(permit)) continue
      return 0
    }
    const read = await readSession(session.id, record?.reviewSessions?.[session.id], review, false, deps)
    if (read.kind !== 'ok') continue
    count += read.log.events.filter(e => e.seq! >= read.from && e.type === 'user/message' && isOwnEvent(read.log, e) === true && isRealUserMessage(read.log, e)).length
    if (count >= threshold) return threshold
  }
  return count
}

/** 一条结论这次的去向：写下了、交给用户了、跳过（算处理过）、延后（挡水位）。 */
interface Settled { item?: ReviewReportItem; handed?: ReviewConclusion[]; deferredAt?: number; deferredReason?: string }

/**
 * 一条待处置的结论。parts：几条改同一条记忆的合成了一条时，原来的那几条（结论身份仍按它们记，重读时才认得出）；
 * signature 缺省时不按候选复核（候选没读全的不会走到写入，合成的只看要改的那条，写入段里比它的正文和时间）。
 */
interface PendingConclusion {
  draft: ReviewDraft; isAuto: boolean; refs: DialogueRef[]; seqs: number[]; key: string; blocker: number
  candidates?: Candidates; signature?: string; relation?: ReviewRelation; target?: MemoryRecord; parts?: PendingConclusion[]
}

/** 一批的结果：failed 这一批没处理（模型回复读不出）；stopped 复核不过或该停了（reason 见 recheck，这个会话水位不动）。 */
type BatchOutcome = { kind: 'done' | 'failed' | 'stopped'; reason?: string }

/** 一条结论在锁外取到的候选：读全没有、近似的那条、相近的、给写入段里复核用的签名。 */
interface Candidates { isComplete: boolean; near?: MemoryRecord; similar: MemoryRecord[] }

/** 复核不过只停这个会话的原因：存档了、标了不回看（这个会话不读、不发、不写，接着看下一个）。 */
const SESSION_STOPS: ReadonlySet<string> = new Set(['archived', 'no-review'])
/** 复核时读不全的原因：开关表、存档名单、「不回看」清单读不出（整步停下，这次运行按出错收）。 */
const UNKNOWN_STOPS: ReadonlySet<string> = new Set(['review-unknown', 'archive-unknown', 'no-review-unknown'])
/** 整步停下的原因：该让路了、补记不生效或换了开启期。 */
const STEP_STOPS: ReadonlySet<string> = new Set(['stopped', 'review-off'])

/** 复核不过、该停了（不是写入本身的原因）：这个会话水位不动。 */
function isStopReason(reason: string): boolean {
  return SESSION_STOPS.has(reason) || UNKNOWN_STOPS.has(reason) || STEP_STOPS.has(reason)
}

/**
 * 按当前状态复核这个会话的许可（补记一步每次读日志、外发、写入、推水位之前，未回看计数每次读日志之前，共用这一处）：
 * 补记不生效或换了开启期（review-off）、开关表读不全（review-unknown）、存档了（archived）、标了不回看（no-review）、
 * 存档名单或「不回看」清单读不出（archive-unknown、no-review-unknown）。都过为 undefined。
 */
export async function permitOf(scope: Scope, gen: number, sessionId: string, deps: Pick<SessionReviewDeps, 'dreams' | 'host' | 'noReview'>): Promise<string | undefined> {
  const now = resolveSessionReview(await deps.dreams.read(), scope)
  if (!now.isOn) return now.isUnknown === true ? 'review-unknown' : 'review-off'
  if (now.gen !== gen) return 'review-off'
  const archived = await deps.host.archivedSessionIds().catch(() => null)
  if (archived === null) return 'archive-unknown'
  if (archived.has(sessionId)) return 'archived'
  const marked = await deps.noReview.isMarkedNoReview(sessionId).catch(() => undefined)
  if (marked === undefined) return 'no-review-unknown'
  return marked ? 'no-review' : undefined
}

/** 两个闭区间有交集（端点相接也算）。 */
function isOverlapping(a: readonly [number, number], b: readonly [number, number]): boolean {
  return a[0] <= b[1] && b[0] <= a[1]
}

/**
 * 问一次模型、解析一次，不重问（每批的两次调用各最多一次）：回复读不出为 undefined。模型出错原样抛出。用量随回调记进这一步。
 * 这次运行带着还原时写下的意见时，接在系统提示词末尾。
 */
async function askOnce<T>(llm: SemanticLlm, prompt: { system: string; user: string }, parse: (raw: string) => T | undefined, ctx: Pick<DreamsStepContext, 'restoreNote' | 'signal' | 'addUsage'>): Promise<T | undefined> {
  return parse(await llm.complete(withRestoreNote(prompt, ctx.restoreNote), ctx.signal, (tokens) => { void ctx.addUsage(tokens) }))
}

interface RelationItem {
  draft: Pick<ReviewDraft, 'name' | 'summary' | 'content' | 'factTime'>
  refs: readonly DialogueRef[]
  isAuto: boolean
  hasNear: boolean
  hasSimilar: boolean
}

type RelationDeps = Pick<SessionReviewDeps, 'tier' | 'focusTypes' | 'now'>

function judgeRelation(item: RelationItem, relation: ReviewRelation | undefined, target: MemoryRecord | undefined, workspacePath: string, deps: RelationDeps) {
  return reviewDisposition({
    isAuto: item.isAuto, hasNear: item.hasNear, hasSimilar: item.hasSimilar, refs: item.refs, factTime: item.draft.factTime,
    relation, target, workspacePath, tier: deps.tier(), focusTypes: deps.focusTypes(), now: deps.now(),
  })
}

/**
 * 只问一次，按结论顺序返回关系、指到的记忆和处置（含能用的改法）。整份读不出返回 undefined，调用出错原样抛出。
 * 调查每次只给一条目标记忆，结论填原话。调用方在提问前复核许可和让路状态。
 */
export async function askReviewRelations(input: {
  llm: SemanticLlm; items: readonly RelationItem[]; targets: readonly MemoryRecord[]; workspacePath: string; mode?: 'investigate'
}, ctx: Pick<DreamsStepContext, 'restoreNote' | 'signal' | 'addUsage'>, deps: RelationDeps) {
  const answers = await askRelationsOnce(input.llm, input.items, input.targets, ctx, input.mode)
  return answers?.map(({ relation, target }, i) => ({
    relation, target, disposition: judgeRelation(input.items[i]!, relation, target, input.workspacePath, deps),
  }))
}

// 回看补记还要合并同一目标的几条结论，等分组、排序和落笔时才按当时的档位和时间判。
async function askRelationsOnce(
  llm: SemanticLlm, items: readonly RelationItem[], targets: readonly MemoryRecord[],
  ctx: Pick<DreamsStepContext, 'restoreNote' | 'signal' | 'addUsage'>, mode?: 'investigate',
) {
  const prompt = buildRelationPrompt(items.map(p => {
    const times = p.refs.flatMap(r => r.at ?? [])
    return { ...p.draft, saidAt: times.length ? Math.max(...times) : undefined }
  }), targets, mode)
  const relations = await askOnce(llm, prompt, parseRelationReply, ctx)
  return relations && items.map((_, i) => {
    const relation = relations.get(i + 1)
    const target = targets[(relation?.target ?? 0) - 1]
    return { relation, target }
  })
}

/**
 * 运行计划里的回看补记一步（处理矛盾之后、逐条整理之前；不因记忆没变跳过）。只在项目范围、补记生效时做：
 * 1. 列可回看的会话（三个读口任一读不出：整步不读，报告记原因，这次运行按出错收）；按上次处理的时间从旧到新、没处理过的在前、同时按会话 id 排。
 * 2. 逐个会话：读日志之前核读取总量（一次运行最多读 REVIEW_BATCHES_PER_RUN 批，周用量到上限不再读），到了就停、留续跑标记，同一轮下次接着读；
 *    再按当前状态复核许可（同写前复核），存档了、标了不回看的这个会话不读。读全才往下；没有新消息的不占批数，水位能推时推到最后一个事件，
 *    水位不动、条目已在的只攒进清单，收尾一次写下处理时刻。
 * 3. 一批一次模型调用（回复读不出也算一批），每批开始前核读取总量，在会话中途读满时水位推到读完的那批、留下的算尾巴；
 *    和已有记忆有近似、相近的，一批合起来再问一次关系。每次外发前复核许可；两次调用都不重问，回复读不出这一批失败。
 * 4. 逐条处置：自动新建、补证、更新、补回历史，或交给用户（报告里的稿），条数不设上限。
 *    目标这次已留给下次运行（合并留下的、纠错改过的旧一方、这次新建的）时延后，避免改动刚写下的内容。
 *    重读时认上次写下的：补证目标上已有同会话、区间重叠的锚就不补证；条目里上次写下、依据区间重叠的结论还在，就不自动新建、交给用户。
 *    自动写之前先把结论身份（完整正文）存成 staged，写成后改成 committed。
 * 5. 一个会话处理完：报告段（含稿）记进批次条目，再记交给用户的结论身份，再推水位（核对运行 id 和开关代次），推成了在报告里记推到哪。
 *    批次中途失败（回复读不出、抛错）：已处理的批照样按这个顺序落盘，水位推到它们处理完、不越过延后项的位置。
 * 收尾：先一次写下空闲会话的处理时刻（打断、停下、出错时同样写；之前抛错的不写）。有延后、读到上限没做完的，留续跑标记，
 * 标记带一个轮次：每个会话推水位时记上这一轮。这一轮里每个待补会话都处理过、没有延后、一次读不完的尾巴、停下、出错时清掉；
 * 有这些时从现在起重开一轮。清单读不出、有会话读不全、条目坏了、回复读不出的，这次运行按出错收；抛错的会话落盘之后原样抛出。
 */
export const sessionReviewStep = (deps: SessionReviewDeps): DreamsStep => ({
  name: 'session-review',
  needsChanges: false,
  async run(ctx) {
    const scope = ctx.scope
    if (scope.kind !== 'workspace') return
    const workspacePath = scope.workspacePath
    const state = await deps.dreams.read()
    const review = resolveSessionReview(state, scope)
    if (!review.isOn) {
      // 开关表读不全：不知道生不生效，不读，这次按出错收
      if (review.isUnknown === true) ctx.fail('review-unknown')
      return
    }
    const { gen } = review
    const listing = await listSessionsOf(workspacePath, deps)
    if (listing.state !== 'ok') {
      // 清单读不出：不知道有哪些会话、哪些不能读，一个都不读，这次按出错收（走现有的退避重试）
      await ctx.recordReview({ sessions: [], items: [], unavailable: { reason: listing.state, at: deps.now() } })
      ctx.fail(listing.state)
      return
    }
    const record = state.records.get(scopeKey(scope))
    const config = deps.config()
    const usageAtStart = usageWithin(state.usageRuns, deps.now())
    let stepUsage = 0
    // 只多记一份这一步用了多少：周用量按「开始时七天用量 + 这一步已用」看
    const stepCtx: DreamsStepContext = Object.assign(Object.create(ctx) as DreamsStepContext, {
      addUsage: (tokens: number) => { stepUsage += tokens; return ctx.addUsage(tokens) },
    })
    const types = deps.types()
    const typeNames = new Set(types.map(t => t.name))
    // 这次已读的批数（调了一次找结论的模型就算一批，回复读不出的也算）
    let batches = 0
    /** 读取总量到顶：批数到了上限，或周用量到了上限。读会话日志前和每批开始前共用。 */
    const isReadFull = () => batches >= REVIEW_BATCHES_PER_RUN || (config.weeklyTokenCap > 0 && usageAtStart + stepUsage >= config.weeklyTokenCap)
    // 续跑的这一轮：接着上次留下的那一轮，没有就从这次运行开始
    const round = record?.reviewPending?.round ?? ctx.runId
    // 这次运行处理完的会话（推成了水位），和不用再处理的（存档了、标了不回看）
    const handledSessions = new Set<string>()
    // 这次读到、水位不动、条目已在的空闲会话和读到它的时刻：不逐个推水位，收尾一次写下处理时刻
    const idle: Array<{ sessionId: string; at: number }> = []
    // 有会话留了尾巴（一次读不完的消息、延后的结论）：这一轮不算数，重开一轮
    let isTailed = false
    // 整步停下了（让路、补记关了、读不全）：没看完的会话还在，不清续跑标记
    let isStopped = false
    // 有会话没处理完（读不全、条目坏了、回复读不出）：这次运行按出错收
    let failure: string | undefined
    const stopFor = (reason: string) => {
      if (UNKNOWN_STOPS.has(reason)) failure ??= reason
      isStopped = true
    }
    const reviewedAt = (sessionId: string) => {
      const parsed = parseReviewEntry(record?.reviewSessions?.[sessionId])
      return parsed.kind === 'ok' ? parsed.entry.reviewedAt : undefined
    }
    const sessions = listing.sessions.filter(s => !s.isMarked).map(s => ({ s, at: reviewedAt(s.id) }))
      .sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity) || (a.s.id < b.s.id ? -1 : a.s.id > b.s.id ? 1 : 0))

    for (const { s } of sessions) {
      if (ctx.shouldStop()) { isStopped = true; break }
      // 读日志之前核读取总量，到了就停，后面的会话留给下次（轮转保证轮得到；这一轮没做完，收尾时留续跑标记，同一轮接着读）
      if (isReadFull()) break
      const sessionId = s.id
      const permit = await recheck(sessionId)
      if (permit !== undefined) {
        if (SESSION_STOPS.has(permit)) { handledSessions.add(sessionId); continue }
        stopFor(permit)
        break
      }
      const read = await readSession(sessionId, record?.reviewSessions?.[sessionId], review, true, deps)
      const at = deps.now()
      if (read.kind === 'invalid') {
        await ctx.recordReview({ sessions: [{ sessionId, state: 'invalid', reason: 'entry-invalid', at }], items: [] })
        failure ??= 'entry-invalid'
        continue
      }
      if (read.kind === 'incomplete') {
        await ctx.recordReview({ sessions: [{ sessionId, state: 'incomplete', reason: read.reason, at }], items: [] })
        failure ??= read.reason
        continue
      }
      const { log, from, messages } = read
      const lastSeq = log.events.length - 1
      if (messages.length === 0) {
        const markSeq = nextMarkSeq({ end: lastSeq, from, deferred: [] })
        const reason = await recheck(sessionId)
        if (reason !== undefined) {
          if (SESSION_STOPS.has(reason)) { handledSessions.add(sessionId); continue }
          stopFor(reason)
          break
        }
        // 水位推不动的空闲会话不记报告（不然每次运行都给每个空闲会话留一行，批次条目永远收不掉），只记处理时刻，轮转时排到后面。
        // 条目已在的攒到收尾一次写：逐个推水位每次都整条重写这个范围的记录（记录里存着所有会话的条目）
        if (markSeq === undefined && record?.reviewSessions?.[sessionId] !== undefined) {
          handledSessions.add(sessionId)
          idle.push({ sessionId, at })
          continue
        }
        const row = markSeq === undefined ? undefined : { sessionId, state: 'no-new-messages', at }
        if (row !== undefined) await ctx.recordReview({ sessions: [row], items: [] })
        const committed = await commitMark(sessionId, log, markSeq, at, row)
        if (committed === undefined || committed === 'entry-invalid') continue
        stopFor(committed)
        break
      }

      const known = [...read.conclusions]
      const items: ReviewReportItem[] = []
      const handed: ReviewConclusion[] = []
      const deferred: number[] = []
      let start = 0
      let batchFrom = from
      let safeEnd: number | undefined
      let outcome: BatchOutcome = { kind: 'done' }
      let thrown: { error: unknown } | undefined
      // 每批开始前核读取总量：在会话中途读满，水位推到读完的最后一批，留下的消息算尾巴、下次接着读
      while (start < messages.length && !isReadFull()) {
        const batch = reviewBatch(messages, start)
        const end = batch.next >= messages.length ? lastSeq : batch.events.at(-1)!.seq!
        const settled: Settled[] = []
        try {
          outcome = await reviewOneBatch({ sessionId, batch, batchFrom, end, known, prior: read.conclusions, settled })
        } catch (error) {
          // 模型出错、写入抛错：这一批已处置的和前面的批照样落盘，之后原样抛出
          thrown = { error }
          outcome = { kind: 'failed' }
        }
        for (const one of settled) {
          if (one.item !== undefined) items.push(one.item)
          if (one.handed !== undefined) handed.push(...one.handed)
          if (one.deferredAt !== undefined) deferred.push(one.deferredAt)
        }
        if (outcome.kind !== 'done') break
        safeEnd = end
        batchFrom = end + 1
        start = batch.next
      }
      if ((outcome.kind === 'done' && start < messages.length) || deferred.length > 0) isTailed = true

      if (outcome.kind === 'stopped') {
        const reason = outcome.reason ?? 'stopped'
        // 复核不过或该停了：写下的照记报告，水位不动
        if (items.length > 0) await ctx.recordReview({ sessions: [{ sessionId, state: 'stopped', reason, at }], items })
        if (handed.length > 0) await deps.dreams.addReviewConclusions(workspacePath, sessionId, handed)
        if (SESSION_STOPS.has(reason)) { handledSessions.add(sessionId); continue }
        stopFor(reason)
        break
      }
      const markSeq = safeEnd === undefined ? undefined : nextMarkSeq({ end: safeEnd, from, deferred })
      const reason = await recheck(sessionId)
      const row = { sessionId, state: reason !== undefined ? 'stopped' : outcome.kind === 'failed' ? 'failed' : 'reviewed', ...(reason !== undefined ? { reason } : {}), at }
      await ctx.recordReview({ sessions: [row], items })
      if (handed.length > 0) await deps.dreams.addReviewConclusions(workspacePath, sessionId, handed)
      if (reason !== undefined) {
        if (thrown !== undefined) throw thrown.error
        if (SESSION_STOPS.has(reason)) { handledSessions.add(sessionId); continue }
        stopFor(reason)
        break
      }
      if (outcome.kind === 'failed') failure ??= 'review-failed'
      const committed = await commitMark(sessionId, log, markSeq, at, row)
      if (thrown !== undefined) throw thrown.error
      if (committed === undefined || committed === 'entry-invalid') continue
      stopFor(committed)
      break
    }

    // 空闲会话的处理时刻：打断、按原因停、出错收都经过这里；被接手抛出，开关关了或判不出按原因停
    if (idle.length > 0) {
      const outcome = await deps.dreams.commitReviewIdle(scope, ctx.runId, gen, idle, round)
      if (outcome === 'lost') throw new DreamsRunTakenOver()
      if (outcome !== 'written') stopFor(outcome === 'unknown' ? 'review-unknown' : 'review-off')
    }

    // 续跑标记：这一轮里每个会话都处理过、没有尾巴、没停下、没出错才清掉；有尾巴、停下、出错时从现在起重开一轮
    // （之前处理过的会话要在新的一轮里再轮到）；只是到了读取上限，同一轮下次接着读
    const roundOf = (sessionId: string) => {
      const parsed = parseReviewEntry(record?.reviewSessions?.[sessionId])
      return parsed.kind === 'ok' ? parsed.entry.round : undefined
    }
    const isRoundDone = sessions.every(({ s }) => handledSessions.has(s.id) || roundOf(s.id) === round)
    if (isTailed || isStopped || failure !== undefined) {
      if (isTailed || record?.reviewPending !== undefined) await deps.dreams.noteReviewPending(scope, ctx.runId, { at: deps.now(), round: genId('round') })
    } else if (!isRoundDone) await deps.dreams.noteReviewPending(scope, ctx.runId, { at: deps.now(), round })
    else if (record?.reviewPending !== undefined) await deps.dreams.noteReviewPending(scope, ctx.runId, undefined)
    if (failure !== undefined) ctx.fail(failure)

    /**
     * 推一个会话的水位（markSeq 为 undefined 时只记处理时刻）；推成了把推到哪记进报告的这一行（row 是已记下的那一行）。
     * 推不成时报告的这一行改成没推进，返回原因：review-off、review-unknown（整步停下）、entry-invalid（这次运行按出错收）。
     * 被别的运行接手时抛 DreamsRunTakenOver。
     */
    async function commitMark(sessionId: string, log: SessionLog, markSeq: number | undefined, at: number, row: SessionReviewReport['sessions'][number] | undefined): Promise<string | undefined> {
      const mark = markSeq === undefined ? undefined : { seq: markSeq, time: log.events[markSeq]!.time! }
      const outcome = await deps.dreams.commitReviewMark(scope as Scope, ctx.runId, gen, sessionId, mark, at, round)
      if (outcome === 'lost') throw new DreamsRunTakenOver()
      if (outcome === 'written') {
        handledSessions.add(sessionId)
        if (row !== undefined && markSeq !== undefined) await ctx.recordReview({ sessions: [{ ...row, throughSeq: markSeq }], items: [] })
        return undefined
      }
      const reason = outcome === 'invalid' ? 'entry-invalid' : outcome === 'unknown' ? 'review-unknown' : 'review-off'
      if (outcome === 'invalid') failure ??= reason
      if (row !== undefined) await ctx.recordReview({ sessions: [{ ...row, state: outcome === 'invalid' ? 'invalid' : 'stopped', reason }], items: [] })
      return reason
    }

    /**
     * 复核（每个会话读日志前、每次外发前、每次写入前、推水位前）：该停了（stopped），其余同 permitOf。
     * 各原因怎么收见 SESSION_STOPS、UNKNOWN_STOPS、STEP_STOPS。
     */
    async function recheck(sessionId: string): Promise<string | undefined> {
      if (ctx.shouldStop()) return 'stopped'
      return permitOf(scope as Scope, gen, sessionId, deps)
    }

    /**
     * 处理一批：问模型、核对、和已有记忆比、逐条处置。settled 收各条的结果（失败、停下、抛错时已处置的照样收）。
     * prior 是这一步开始时条目里的结论身份（只含之前的运行写下的），重读时认上次写下的用。
     */
    async function reviewOneBatch(input: { sessionId: string; batch: ReturnType<typeof reviewBatch>; batchFrom: number; end: number; known: ReviewConclusion[]; prior: readonly ReviewConclusion[]; settled: Settled[] }): Promise<BatchOutcome> {
      const { sessionId, batch, batchFrom, end, known, prior, settled } = input
      const lastUnreadUserSeq = batch.events.findLast(e => e.type === 'user/message' && batch.clipped.has(e.seq!))?.seq
      const numbered = numberDialogue([{ sessionId, events: batch.events, clipped: batch.clipped, lastUnreadUserSeq }], 1, { numberSpeakers: ['user', 'assistant'] })
      const userRefs = new Set([...numbered.refs].flatMap(([n, ref]) => (ref.speaker === 'user' && !ref.truncated ? [n] : [])))
      const beforeAsk = await recheck(sessionId)
      if (beforeAsk !== undefined) return { kind: 'stopped', reason: beforeAsk }
      const llm = await ctx.llm()
      batches++
      const prompt = buildReviewPrompt({ types, handled: known.map(c => c.text), dialogue: numbered.blocks[0] ?? '' })
      const raw = await askOnce(llm, prompt, parseReviewReply, stepCtx)
      if (raw === undefined) return ctx.shouldStop() ? { kind: 'stopped', reason: 'stopped' } : { kind: 'failed' }

      // 核对、排除已处理的结论、取候选（锁外）
      const pending: PendingConclusion[] = []
      const seen: ReviewConclusion[] = []
      for (const item of raw) {
        const judged = judgeReviewItem(item, { refs: numbered.refs, userRefs, types: typeNames })
        if (!('draft' in judged)) {
          ctx.skip({ kind: 'review', target: sessionId, reason: judged.reason })
          continue
        }
        // 依据按日志顺序：节选、稿里的依据和出处区间都按它
        const refs = judged.evidence.map(n => numbered.refs.get(n)!).sort((a, b) => a.seq - b.seq)
        const seqs = [...new Set(refs.map(r => r.seq))]
        const key = conclusionKey({ scopeKey: workspacePath, sessionId, seqs, content: judged.draft.content })
        const probe = { key, seqs, content: judged.draft.content }
        // 已处理过的、这一批里前面已有的同一结论都不再提
        if (findSameConclusion([...known, ...seen], probe, gen) !== undefined) continue
        seen.push(conclusionOf({ key, seqs, through: 0, content: judged.draft.content, state: 'handed', gen }))
        pending.push({ draft: judged.draft, isAuto: judged.kind === 'auto', refs, seqs, key, blocker: seqs[0] ?? batchFrom })
      }
      for (const p of pending) {
        const c = await reviewCandidates(p.draft, workspacePath, deps)
        if (!c.isComplete) continue
        p.candidates = c
        p.signature = c.signature
      }

      // 有近似、相近的合起来问一次关系
      const relationItem = (p: PendingConclusion): RelationItem => ({
        draft: p.draft, refs: p.refs, isAuto: p.isAuto, hasNear: p.candidates!.near !== undefined, hasSimilar: p.candidates!.similar.length > 0,
      })
      const askRelations = async (items: readonly PendingConclusion[], targets: readonly MemoryRecord[]): Promise<BatchOutcome | undefined> => {
        const beforeRelation = await recheck(sessionId)
        if (beforeRelation !== undefined) return { kind: 'stopped', reason: beforeRelation }
        const answers = await askRelationsOnce(llm, items.map(relationItem), targets, stepCtx)
        if (answers === undefined) return ctx.shouldStop() ? { kind: 'stopped', reason: 'stopped' } : { kind: 'failed' }
        for (const [i, p] of items.entries()) {
          p.relation = answers[i]!.relation
          p.target = answers[i]!.target
        }
      }
      const judge = (p: PendingConclusion) => judgeRelation(relationItem(p), p.relation, p.target, workspacePath, deps)
      const asked = pending.filter(p => p.candidates !== undefined && (p.candidates.near !== undefined || p.candidates.similar.length > 0))
      const targets: MemoryRecord[] = []
      for (const p of asked) for (const r of [...(p.candidates!.near !== undefined ? [p.candidates!.near] : []), ...p.candidates!.similar]) {
        if (!targets.some(t => scopeKeyOf(t) === scopeKeyOf(r) && t.id === r.id)) targets.push(r)
      }
      if (asked.length > 0) {
        const failed = await askRelations(asked, targets)
        if (failed !== undefined) return failed
      }

      // 几条都改同一条记忆：各写各的，后写的会对不上，摘要也只说得到自己那处。合成一条再问一次，一起写或一起交给用户。
      // 补说的过去情况同一时间的也合成一版，不用再问
      const groups = new Map<string, PendingConclusion[]>()
      for (const p of asked) {
        const kind = p.relation?.relation
        if (p.target === undefined || (kind !== 'conflict' && (kind !== 'past' || p.draft.factTime === undefined)) || judge(p).action === 'older') continue
        const key = JSON.stringify([scopeKeyOf(p.target), p.target.id, kind, kind === 'past' ? p.draft.factTime : ''])
        groups.set(key, [...(groups.get(key) ?? []), p])
      }
      for (const parts of groups.values()) {
        if (parts.length === 1) continue
        const { target, relation } = parts[0]!
        const merged: PendingConclusion = { ...mergeConclusions(parts, { scopeKey: workspacePath, sessionId }), candidates: { isComplete: true, near: target!, similar: [] }, target, relation, parts }
        if (relation!.relation === 'conflict') {
          const failed = await askRelations([merged], [target!])
          if (failed !== undefined) return failed
          // 分开问都说变了、合起来又说没变：按没答清算，交给用户
          if (merged.relation?.relation !== 'conflict') merged.relation = undefined
        }
        pending.splice(pending.indexOf(parts[0]!), 1, merged)
        for (const p of parts.slice(1)) pending.splice(pending.indexOf(p), 1)
      }

      // 这一批已经写过的记忆：还要对它出稿的延后，下次对着新的内容判，免得稿一出来就对不上
      const written = new Set<string>()
      // 同一条记忆在一批里只写得了一次，先后按谁延后会出错排：补历史不动现在的内容，最先；更新先于补证，
      // 后面还有原话确认现在内容的更新除外；要出稿的放最后，按写完之后的内容出
      const ranked = pending.map(p => ({ p, judged: p.candidates === undefined ? undefined : judge(p) }))
      const rankOf = ({ p, judged }: typeof ranked[number]) => {
        switch (judged?.action) {
          case 'recover': return 0
          case 'update': return ranked.some(o => o.judged?.action === 'corroborate' && o.p.target === p.target && o.p.seqs.at(-1)! > p.seqs.at(-1)!) ? 3 : 1
          case 'hand': return 4
          default: return 2
        }
      }
      for (const { p } of ranked.toSorted((a, b) => rankOf(a) - rankOf(b))) {
        if (p.candidates === undefined) {
          settled.push({ deferredAt: p.blocker })
          ctx.skip({ kind: 'review', target: sessionId, reason: 'candidates-unreadable' })
          continue
        }
        const result = await applyReviewConclusion({
          conclusion: p, judged: judge(p), workspacePath, sessionId, gen, batchFrom, end, prior, written, recheck,
        }, ctx, deps)
        if ('kind' in result) return result
        known.push(...(result.committed ?? result.handed ?? []))
        settled.push(result)
      }
      return { kind: 'done' }
    }
  },
})

/** 锁外（或写入段里重算）取一条结论的候选：同新建闸的查询和可见范围。读全时才给签名，读不全时不能据此新建。 */
export async function reviewCandidates(draft: ReviewDraft, workspacePath: string, deps: Pick<SessionReviewDeps, 'store' | 'now'>): Promise<Candidates & { signature?: string }> {
  let isComplete = true
  const store = {
    readRaw: async (...args: Parameters<MemoryStore['readRaw']>) => {
      const r = await deps.store.readRaw(...args)
      if (!isCompleteRead(r)) isComplete = false
      return r
    },
  }
  // 后台整理，和哪场会话无关：不看会话的开关，全局恒算在内
  const set = await findMemoryCandidates({ query: `${draft.name}\n${draft.summary}\n${draft.content}`, scope: visibleScope({ workspacePath, usesGlobal: true }), includesNotYetInEffect: true }, { store, now: deps.now })
  const opts = { excludeIds: new Set<string>() }
  const full = (m: { id: string; scope: string }) => set.candidates.find(c => c.record.id === m.id && c.record.scope === m.scope)?.record
  const nearShown = findNearDuplicate(draft, set, opts)
  const near = nearShown === undefined ? undefined : full(nearShown)
  const similar = listSimilar(draft, set, opts).flatMap(m => { const r = full(m); return r === undefined || r.id === near?.id ? [] : [r] })
  const candidates = { isComplete, ...(near !== undefined ? { near } : {}), similar }
  return isComplete ? { ...candidates, signature: signature(candidates) } : candidates
}

/** 候选的签名：近似的那条、相近的各条（作用域键、id、扫描指纹）。这一步自己刚写下的也算：写下之后候选变了，后面的结论延后再判。 */
function signature(c: Candidates): string {
  const rows = [...(c.near !== undefined ? [c.near] : []), ...c.similar].map(r => `${scopeKeyOf(r)}|${r.id}|${scanFingerprint(r)}`)
  return JSON.stringify([c.near === undefined ? null : `${scopeKeyOf(c.near)}|${c.near.id}`, rows.sort()])
}

/**
 * 按已经判好的去向复核并处理一条结论。自动写在写入段里再查许可和候选；合并的结论只按目标正文和时间复核。
 * 回看未开启时省略 gen，不登记结论身份。written 在同一批内共用。调用方收下返回的报告行和结论身份，遇到 stopped 时保留已处理的结果。
 */
export async function applyReviewConclusion(input: {
  /** 调查按场号和计划序号分配更新操作号，回看补记按结论身份分配。 */
  opId?: string
  conclusion: PendingConclusion; judged: ReturnType<typeof reviewDisposition>
  workspacePath: string; sessionId: string; gen?: number; batchFrom: number; end: number
  prior: readonly ReviewConclusion[]; written: Set<string>; recheck: (sessionId: string) => Promise<string | undefined>
}, ctx: DreamsStepContext, deps: Pick<SessionReviewDeps, 'store' | 'dreams' | 'now'>): Promise<(Settled & { committed?: ReviewConclusion[] }) | { kind: 'stopped'; reason: string }> {
  const { conclusion: p, judged, workspacePath, sessionId, gen, batchFrom, end, prior, written, recheck } = input
  const through = p.seqs.length > 0 ? p.seqs.at(-1)! : end
  const excerpts = drillExcerpts(p.refs)
  const { relation, target } = p
  const base = {
    id: p.key, sessionId, kind: p.draft.kind, excerpts,
    ...(judged.target !== undefined && relation !== undefined ? { target: { memoryId: judged.target.id, scopeKey: scopeKeyOf(judged.target), relation: relation.relation } } : {}),
  }
  // 说的是更早的情况：报告里留一条明细，不计进跳过的处数
  const settleOlder = (memoryId: string): Settled => {
    ctx.skip({ kind: 'review', target: memoryId, reason: 'older-than-update', isCounted: false })
    return { item: { ...base, action: 'skipped', reason: 'older-than-update' } }
  }
  if (relation?.relation === 'past' && target && isExactProjectTarget(target, workspacePath)) {
    const found = await deps.store.locate(target.id, ctx.scope)
    const listing = found && await historyWithMerged(deps.store, found)
    if (!listing?.isComplete) {
      ctx.skip({ kind: 'review', target: target.id, reason: found ? 'history-unreadable' : 'basis-changed' })
      return { deferredAt: p.blocker }
    }
    if (listing.versions.some(v => v.record.content === p.draft.content || (p.draft.factTime !== undefined && v.record.factTime === p.draft.factTime))) {
      return settleOlder(target.id)
    }
  }
  if (judged.action === 'older') {
    return settleOlder(judged.target!.id)
  }
  // 重读时上次写下的、依据区间重叠的结论还在（换了说法认不出是不是同一件）：不自动新建，交给用户
  const isWrittenBefore = judged.action === 'create' && prior.some(c => c.state === 'committed' && c.memoryId !== undefined
    && isOverlapping([Math.min(...c.seqs), Math.max(...c.seqs)], [Math.min(...p.seqs), Math.max(...p.seqs)]))
  const disposition = isWrittenBefore ? { ...judged, action: 'hand' as const } : judged
  const identities = (state: 'committed' | 'handed' | typeof REVIEW_STAGED, memoryId?: string) => gen === undefined ? [] : (p.parts ?? [p]).map(c =>
    conclusionOf({ key: c.key, seqs: c.seqs, through, content: c.draft.content, state, gen, ...(memoryId !== undefined ? { memoryId } : {}) }))

  if (disposition.action === 'hand') {
    if (disposition.target && written.has(copyKey(copyRefOf(disposition.target)))) {
      ctx.skip({ kind: 'review', target: disposition.target.id, reason: 'candidates-changed' })
      return { deferredAt: p.blocker }
    }
    const draft: ReviewDraftRecord = {
      type: p.draft.type, name: p.draft.name, summary: p.draft.summary, content: p.draft.content, tags: p.draft.tags,
      ...(p.draft.factTime !== undefined ? { factTime: p.draft.factTime } : {}), ...(p.draft.isGlobal ? { isGlobalCandidate: true } : {}),
      evidence: p.refs.map(r => ({ seq: r.seq, ...(r.at !== undefined ? { at: r.at } : {}) })),
      range: p.seqs.length > 0 ? [p.seqs[0]!, p.seqs.at(-1)!] : [batchFrom, end],
      adopt: disposition.adopt, ...(disposition.update ? { update: disposition.update } : {}), ...(disposition.recover ? { recover: disposition.recover } : {}),
    }
    const conclusions = identities('handed')
    return { item: { ...base, action: 'handed', draft, draftState: 'open' }, handed: conclusions }
  }

  // 自动写：已有目标这次已留给下次运行（合并留下的、纠错改过的旧一方、这次新建的）时延后
  if (disposition.target && ctx.isHeldForNextRun(disposition.target.id)) return { deferredAt: p.blocker }
  if (ctx.shouldStop()) return { kind: 'stopped', reason: 'stopped' }
  const pre = await recheck(sessionId)
  if (pre !== undefined) return { kind: 'stopped', reason: pre }
  const anchor = reviewAnchor(sessionId, p.refs, deps.now())
  const sameCandidates = async (): Promise<string | undefined> => {
    if (p.signature === undefined) return undefined
    const again = await reviewCandidates(p.draft, workspacePath, deps)
    if (!again.isComplete) return 'candidates-unreadable'
    return again.signature === p.signature ? undefined : 'candidates-changed'
  }
  // 写之前先存下结论身份的完整正文：提交后步骤按键把它改成 committed（操作日志里不放正文）
  if (gen !== undefined) await deps.dreams.addReviewConclusions(workspacePath, sessionId, identities(REVIEW_STAGED))

  if (disposition.action === 'create') {
    const at = deps.now()
    const created: MemoryRecord = {
      id: newMemoryId(at), type: p.draft.type, name: p.draft.name, summary: p.draft.summary, content: p.draft.content, tags: p.draft.tags,
      ...(p.draft.factTime !== undefined ? { factTime: p.draft.factTime } : {}), ...(p.draft.isGlobal ? { globalCandidate: true } : {}),
      scope: 'workspace', workspacePath, status: 'active', confidence: REVIEW_CREATE_CONFIDENCE,
      createdAt: at, updatedAt: at, lastConfirmedAt: at, lastRecalledAt: null, recallCount: 0,
      ...initialProvenance(anchor, DREAMS_INITIATOR, at),
    }
    const conclusions = identities('committed', created.id)
    const r = await ctx.create({
      record: created,
      recheck: async () => (await recheck(sessionId)) ?? (await sameCandidates()),
      // 复核不过、该停了：这个会话（或整步）停下，原因由会话那一行或这一步的出错交代，这一条不计处数
      isCounted: reason => !isStopReason(reason),
      afterCommit: () => conclusions.map(conclusion => reviewConclusionStep({ scopeKey: workspacePath, sessionId, conclusion })),
    })
    if (r.kind === 'created') {
      return { committed: conclusions, item: { ...base, action: 'created', receiptOp: r.receiptOp, memoryId: r.memoryId, scopeKey: workspacePath } }
    }
    if (isStopReason(r.reason)) return { kind: 'stopped', reason: r.reason }
    if (r.reason === 'candidates-changed' || r.reason === 'candidates-unreadable') return { deferredAt: p.blocker, deferredReason: r.reason }
    return { item: { ...base, action: 'skipped', reason: r.reason } }
  }

  // 写入段里复核候选。补证可以按同锚去重，矛盾的内容却未必已写下。
  const goal = disposition.target!
  const scopeOfGoal = scopeKeyOf(goal)
  const conclusions = identities('committed', goal.id)
  const result = await deps.store.writeSection(async (): Promise<{ kind: 'applied'; op: string } | { kind: 'already-anchored' } | { kind: 'rechecked' | 'skipped'; reason: string }> => {
    const reason = (await recheck(sessionId)) ?? (await sameCandidates())
    if (reason !== undefined) return { kind: 'rechecked', reason }
    const current = await deps.store.get(goal.id, scopeOfLedger(scopeOfGoal))
    const update = disposition.update
    const planned = update ?? disposition.recover
    if (planned && (current?.content !== goal.content || settledAt(current).to !== planned.before.to)) return { kind: 'rechecked', reason: 'candidates-changed' }
    if (disposition.recover) {
      const op = `${ctx.runId}:review:${p.key}`
      const written = await ctx.recoverVersion(await recoveryInput(op, goal, p.draft, anchor, DREAMS_INITIATOR, deps.now()))
      if (written.kind === 'skipped') return written
      for (const c of conclusions) await deps.dreams.commitReviewConclusion(workspacePath, sessionId, c)
      return { kind: 'applied', op }
    }
    if (!update && current !== undefined && anchorsOf(current).some(a => isDshAnchor(a) && a.sessionId === sessionId && isOverlapping(a.eventRange, anchor.eventRange))) return { kind: 'already-anchored' }
    const id = input.opId ?? `review-${p.key.slice(0, 12)}`
    const op: ChangeOp = update ? updateOp(id, goal, update, p.draft.factTime)
      : { id, kind: 'corroborate', memoryId: goal.id, scopeKey: scopeOfGoal, basis: [basisOf(goal)] }
    const applied = await ctx.apply([op], {
      ...(update ? { asOf: { from: anchor.saidAt, to: anchor.saidAt } } : {}),
      anchor, afterCommit: () => conclusions.map(conclusion => reviewConclusionStep({ scopeKey: workspacePath, sessionId, conclusion })),
    })
    const o = applied.outcomes[0]
    if (o?.kind === 'applied') return { kind: 'applied', op: o.writeOp }
    return { kind: 'skipped', reason: o?.kind === 'skipped' ? o.reason : 'not-applied' }
  })
  if (result.kind === 'applied') {
    if (!disposition.recover) written.add(copyKey(copyRefOf(goal)))
    const action = disposition.update ? 'updated' : disposition.recover ? 'recovered' : 'corroborated'
    return { committed: conclusions, item: { ...base, action, ...(disposition.isImportant ? { isImportant: true } : {}), receiptOp: result.op, memoryId: goal.id, scopeKey: scopeOfGoal } }
  }
  if (result.kind === 'already-anchored') {
    return { item: { ...base, action: 'already-anchored', memoryId: goal.id, scopeKey: scopeOfGoal } }
  }
  if (isStopReason(result.reason)) return { kind: 'stopped', reason: result.reason }
  // 复核不过（候选变了、读不全）：ctx.apply 没走到，这里计一处，口径同新建路；ctx.apply 跳过的它自己已记
  if (result.kind === 'rechecked') ctx.skip({ kind: disposition.action, target: goal.id, reason: result.reason })
  // 依据变了、目标不在、换了作用域、锁定、落盘时被改、候选变了、改动量名额用完，以及没列出的：都延后，下次再判
  return { deferredAt: p.blocker, deferredReason: result.reason }
}

// ---- 交给界面的三个函数 ----

/** 会话清单里的一行：标题按疑似级遮盖；isMarked 是标了不回看。 */
export interface ReviewSessionRow { sessionId: string; title?: string; isMarked: boolean }

/** 会话清单：ok 时给本项目可回看的会话（含标了不回看的）；读不出时只给原因，不给空清单。全局范围没有会话。 */
export interface ReviewSessionList { state: 'ok' | 'sessions-unlisted' | 'archive-unknown' | 'no-review-unknown'; sessions?: ReviewSessionRow[] }

/** 本项目可回看的会话清单（设置页勾选「不回看」用）：口径同回看补记那一步，现读不存。 */
export async function listReviewSessions(scope: Scope, deps: Pick<SessionReviewDeps, 'host' | 'noReview' | 'workspacesOf'>): Promise<ReviewSessionList> {
  if (scope.kind !== 'workspace') return { state: 'ok', sessions: [] }
  const listing = await listSessionsOf(scope.workspacePath, deps)
  if (listing.state !== 'ok') return { state: listing.state }
  const sessions: ReviewSessionRow[] = []
  for (const s of listing.sessions) {
    const title = await deps.host.sessionTitleOf(s.id)
    sessions.push({ sessionId: s.id, ...(title !== undefined ? { title: maskSecrets(title, { severity: 'suspected' }) } : {}), isMarked: s.isMarked })
  }
  return { state: 'ok', sessions }
}

/** 采纳、忽略稿要用的。 */
export interface ReviewDraftDeps extends Pick<ChangesetDeps, 'store' | 'relatedRecheck'> {
  decisions: PendingDecisionsStore
  snapshots: SnapshotStore
  /** 梦境侧表和范围认领：采纳前在写入段里查这个范围有没有梦境在跑（见 isDreamsRunning）。 */
  dreams: Pick<DreamsStore, 'read'>
  checkups: Pick<CheckupRecordStore, 'isInProgress'>
  /** 这次运行所在的那一串已还原（运行前快照的说明上有 restoredAt）：已还原的运行留下的稿不能再采纳。 */
  isRunRestored: (runId: string) => Promise<boolean>
  log?: MemoryLogger
  now: () => number
}

/**
 * 采纳一份稿的结果：adopted 写下了，receiptOp 可单撤；stale 稿已不是待定的或目标已变；
 * gone 条目、稿或目标不在；busy 这批条目正被别处处理；failed 条目或历史读不全，或稿不支持改写。
 */
export type AdoptReviewResult = { kind: 'adopted'; memoryId: string; receiptOp: string } | { kind: 'stale' } | { kind: 'gone' } | { kind: 'busy' } | { kind: 'failed' }

/**
 * 采纳回看补记交给用户的一份稿（界面里用户点的）：占住这批条目，按稿里定好的动作新建、补证、更新或补回历史版本。
 * 带 revised 时新建、更新的正文、摘要取它（不带摘要用稿的）；补证、补回历史版本不接受改稿。
 * 这个范围有梦境在跑时回 busy（isDreamsRunning）：在写入段里复核，运行的两次追加之间条目没人占着，不能只看占不占得到条目。
 * 改记忆文件时，回执和标采纳在同一个操作日志行里；补回历史版本走版本回执，写成后标采纳。
 * 「稿已采纳」步骤的处理器要已登记（接线层启动时登记 reviewSteps）。
 */
export async function adoptReviewDraft(entryId: string, itemId: string, deps: ReviewDraftDeps, revised?: RevisedDraft): Promise<AdoptReviewResult> {
  const release = await deps.decisions.hold(entryId)
  if (release === undefined) return { kind: 'busy' }
  try {
    const found = await draftOf(entryId, itemId, deps)
    if (found.kind !== 'ok') return found
    const { item, draft } = found
    if (revised !== undefined && (draft.adopt.kind !== 'create' || draft.recover)) return { kind: 'failed' }
    const now = deps.now()
    const atAdoption = revised !== undefined || !draft.evidence.some(e => e.at !== undefined)
    const evidence = draft.evidence.length ? draft.evidence : draft.range.map(seq => ({ seq }))
    const anchor = reviewAnchor(item.sessionId, evidence, now)
    if (atAdoption) anchor.saidAt = now
    if (!deps.store.hasStep(CHANGE_RECEIPT_STEP)) deps.store.registerSteps(ledgerSteps(deps.decisions, deps.log))
    if (draft.adopt.kind === 'create' && !draft.update && !draft.recover) {
      return await adoptAsCreate(entryId, itemId, revised === undefined ? draft : { ...draft, content: revised.content, summary: revised.summary ?? draft.summary }, anchor, deps)
    }
    return await deps.store.writeSection(async (): Promise<AdoptReviewResult> => {
      const again = await draftOf(entryId, itemId, deps)
      if (again.kind !== 'ok') return again
      if (await isDreamsRunning(scopeOfLedger(again.label), deps)) return { kind: 'busy' }
      const id = `adopt-${itemId.slice(0, 12)}`
      const { adopt } = draft
      let op: ChangeOp
      let settledTo = 0
      if (adopt.kind === 'corroborate') {
        op = { id, kind: 'corroborate', memoryId: adopt.memoryId, scopeKey: adopt.scopeKey,
          basis: [{ memoryId: adopt.memoryId, scopeKey: adopt.scopeKey, fingerprint: adopt.fingerprint }] }
      } else {
        const { memoryId, scopeKey, before } = (draft.update ?? draft.recover)!
        const scope = scopeOfLedger(scopeKey)
        const target = await locateCopy(deps.store, memoryId, scope)
        if (target?.status !== 'active') return { kind: 'gone' }
        // 整理摘要不影响改法。出稿之后又定过现在的内容（补证、裁决），而且晚于稿的依据，改法才过时；只点过「仍然有效」的，照用户现在的意思采纳。补回过去的一版只看正文。
        const { to } = settledAt({ ...target, ruledAt: rulingsOf(target) })
        if (fieldDigest(target, 'content') !== before.digest || (draft.update && to !== before.to && to >= anchor.saidAt)) return { kind: 'stale' }
        settledTo = to
        if (draft.recover) {
          const input = await recoveryInput(itemId, target, draft, anchor, 'gui', now)
          const { adoptRecovered } = await import('./dreams-drill.ts')
          const written = await adoptRecovered(entryId, again.receipt, scope, input, deps)
          if (written !== 'written') return { kind: written }
          await deps.decisions.markReviewDraftAdopted(entryId, itemId, itemId, memoryId)
          return { kind: 'adopted', memoryId, receiptOp: itemId }
        }
        const update = draft.update!
        op = updateOp(id, target, revised === undefined ? update : { ...update, content: revised.content, summary: revised.summary ?? update.summary }, draft.factTime)
      }
      const r = await applyChangeset([op], {
        entryId, by: 'gui', at: now, isSecretChecked: false, isUserConfirmed: true, anchor,
        // 稿的依据可能早于目标里别的内容定下来的时间，上限不往回退
        ...(draft.update ? { asOf: { from: anchor.saidAt, to: Math.max(anchor.saidAt, settledTo), ...(atAdoption ? { by: 'gui' as const } : {}) } } : {}),
        afterCommit: () => [reviewDraftAdoptedStep({ entryId, itemId })],
      }, deps)
      const o = r.outcomes[0]
      return o?.kind === 'applied' ? { kind: 'adopted', memoryId: o.memoryId, receiptOp: o.writeOp } : { kind: 'stale' }
    })
  } finally {
    await release().catch(() => {})
  }
}

/**
 * 这次运行整次撤销过的时刻（不管撤没撤干净）：条目上的标记，上一版只在回看补记报告上记。没撤过为 undefined。
 * 整次撤销过的运行留下的稿（回看补记的、推断补充的）都不能再采纳。
 */
export function batchUndoneAt(entry: Pick<PendingDecision, 'batchUndoneAt' | 'sessionReview'>): number | undefined {
  return entry.batchUndoneAt ?? entry.sessionReview?.undoneAt
}

/** 正等用户看更新稿的记忆。涉及它们的矛盾先不核实，等稿处理完再查，免得改动让稿失效。 */
export async function openUpdateTargets(scope: Scope, deps: { decisions: Pick<PendingDecisionsStore, 'listSettledChecked'>; isRunRestored: ReviewDraftDeps['isRunRestored'] }): Promise<Set<string>> {
  const targets = new Set<string>()
  for (const row of (await deps.decisions.listSettledChecked()).entries) {
    if (row.kind !== 'brewing-dreams-run' || row.workspaces?.[0] !== ledgerLabel(scope) || batchUndoneAt(row) !== undefined) continue
    const open = row.sessionReview?.items.flatMap(i => i.draftState === 'open' && i.draft?.update ? [i.draft.update.memoryId] : []) ?? []
    if (open.length && !await deps.isRunRestored(row.id)) for (const id of open) targets.add(id)
  }
  return targets
}

/**
 * 一份稿此刻能不能采纳：还是待定的，所在的批次没有整次撤销过（旧版本的整批撤销），所在的那一串也没有还原过（isRestored）：
 * 用户把一整次运行退回去了，它留下的稿也不再写入。采纳在写入段里按它复核，报告里的「能采纳」也用它。
 */
export function isDraftAdoptable(item: Pick<ReviewReportItem, 'draft' | 'draftState'>, entry: Pick<PendingDecision, 'batchUndoneAt' | 'sessionReview'>, isRestored: boolean): boolean {
  return item.draft !== undefined && item.draftState === 'open' && batchUndoneAt(entry) === undefined && !isRestored
}

/**
 * 这个范围此刻有记忆梦境在跑（不管是哪一次运行）：范围被认领，且记录里有一次运行开始了、还没停下。
 * 认领着时侧表读不全，分不清是不是梦境，按在跑算。采纳稿（回看补记的、推断补充的）都在写入段里按它复核，在跑时回 busy。
 */
export async function isDreamsRunning(scope: Scope, deps: Pick<ReviewDraftDeps, 'dreams' | 'checkups'>): Promise<boolean> {
  if (!(await deps.checkups.isInProgress(scope))) return false
  const state = await deps.dreams.read()
  const unfinished = state.records.get(scopeKey(scope))?.unfinished
  return !state.isComplete || (unfinished !== undefined && isRunUnstopped({ unfinished }, unfinished.runId))
}

/**
 * 一份稿此刻在条目上的样子：failed 条目读不出（不能当成不在）；gone 条目或稿不在；stale 已不能采纳（见 isDraftAdoptable，已还原按 deps.isRunRestored）。
 * receipt：条目上已有的这份稿的补回回执（op 就是稿的 id），上次采纳记下了、没走完时才有。
 * 只读、不占条目：界面交给模型改稿时也用它取账本里那份（未遮盖、带标签）。
 */
export async function draftOf(entryId: string, itemId: string, deps: Pick<ReviewDraftDeps, 'decisions' | 'isRunRestored'>): Promise<{ kind: 'ok'; item: ReviewReportItem; draft: ReviewDraftRecord; label: string; receipt: RecoveredVersionReceipt | undefined } | { kind: 'stale' } | { kind: 'gone' } | { kind: 'failed' }> {
  const checked = await deps.decisions.getChecked(entryId)
  if (checked.kind === 'unreadable') return { kind: 'failed' }
  const entry = checked.kind === 'found' ? checked.entry : undefined
  const item = entry?.sessionReview?.items.find(i => i.id === itemId)
  const label = entry?.workspaces?.[0]
  if (item?.draft === undefined || label === undefined) return { kind: 'gone' }
  return isDraftAdoptable(item, entry!, await deps.isRunRestored(entryId)) ? { kind: 'ok', item, draft: item.draft, label, receipt: entry!.recoveredVersions?.find(r => r.op === itemId) }
    : { kind: 'stale' }
}

async function adoptAsCreate(entryId: string, itemId: string, draft: ReviewDraftRecord, anchor: ChangeAnchor, deps: ReviewDraftDeps): Promise<AdoptReviewResult> {
  return deps.store.writeSection(async (): Promise<AdoptReviewResult> => {
    // 段内再看一眼：别的进程刚采纳、忽略过就不写；这个范围有梦境在跑就等它结束
    const again = await draftOf(entryId, itemId, deps)
    if (again.kind !== 'ok') return again
    if (await isDreamsRunning(scopeOfLedger(again.label), deps)) return { kind: 'busy' }
    const workspacePath = await workspaceOfEntry(entryId, deps)
    if (workspacePath === undefined) return { kind: 'gone' }
    const at = deps.now()
    const record: MemoryRecord = {
      id: newMemoryId(at), type: draft.type, name: draft.name, summary: draft.summary, content: draft.content, tags: draft.tags,
      ...(draft.factTime !== undefined ? { factTime: draft.factTime } : {}), ...(draft.isGlobalCandidate === true ? { globalCandidate: true } : {}),
      scope: 'workspace', workspacePath, status: 'active', confidence: REVIEW_CREATE_CONFIDENCE,
      createdAt: at, updatedAt: at, lastConfirmedAt: at, lastRecalledAt: null, recallCount: 0,
      ...initialProvenance(anchor, 'gui', at),
    }
    const op = newWriteOp({
      initiator: 'gui',
      steps: [changeReceiptStep({ entryId, opId: `${entryId}:adopt:${itemId.slice(0, 12)}`, opKind: 'create', fields: [...CREATE_RECEIPT_FIELDS] }), reviewDraftAdoptedStep({ entryId, itemId })],
    })
    await deps.store.create(record, op)
    await deps.store.finishOp(op, record)
    return { kind: 'adopted', memoryId: record.id, receiptOp: op.id }
  })
}

/** 批次条目所在的项目（补记的条目只记在项目范围）。 */
async function workspaceOfEntry(entryId: string, deps: Pick<ReviewDraftDeps, 'decisions'>): Promise<string | undefined> {
  const entry = (await deps.decisions.listSettled()).find(d => d.id === entryId)
  const label = entry?.workspaces?.[0]
  if (label === undefined) return undefined
  const scope = scopeOfLedger(label)
  return scope.kind === 'workspace' ? scope.workspacePath : undefined
}

/** 忽略一份稿：只改稿的状态。dismissed 改了；stale 已不是待定的；gone 条目或稿不在；busy 这批条目正被别处处理。 */
export async function dismissReviewDraft(entryId: string, itemId: string, deps: Pick<ReviewDraftDeps, 'store' | 'decisions'>): Promise<'dismissed' | 'stale' | 'gone' | 'busy'> {
  const release = await deps.decisions.hold(entryId)
  if (release === undefined) return 'busy'
  try {
    return await deps.store.writeSection(() => deps.decisions.dismissReviewDraft(entryId, itemId))
  } finally {
    await release().catch(() => {})
  }
}
