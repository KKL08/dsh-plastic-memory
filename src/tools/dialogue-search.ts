import type { DialogueSpeaker } from '../contract-codes.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { fuseMessages } from '../search/dialogue-rank.ts'
import type { DialogueSegment, DialogueMessageCandidate, FusedDialogueMessage, FusionLane } from '../search/dialogue-rank.ts'
import { identityOf, messageKey, segmentKey, turnKey, type MessageIdentity } from '../search/message-identity.ts'
import type { DialogueEvidence, DialogueEvidenceRead } from '../search/dialogue-evidence.ts'
import { onlyVisible, type DialogueCandidateProvider, type DialogueCandidates, type DialogueContextFilter, type DialogueRelaxation, type MessageOf } from '../search/dialogue-candidates.ts'
import { isSameAsMemory } from '../search/memory-quotes.ts'
import { dialogueBudgetOf, excludedMessagesNote, dialogueNote, coverageNote, omittedNote, excerptNote, formatMessageRef, messageReferenceNote, renderDialogueLine, wrapDialogueQuote, dialogueSessionHeading, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_PARTIAL_NOTE, DIALOGUE_PARTIAL_LOW_COVERAGE, DIALOGUE_PARTIAL_LOW_COVERAGE_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, dialogueTermHitNote, dialogueUnmatchedNote, relatedMemoryNote, SAME_AS_MEMORY_NOTE, DIALOGUE_SEGMENT_GAP, DIALOGUE_SESSIONS_UNAVAILABLE, DIALOGUE_NO_HIT, DIALOGUE_PARTIAL_EMPTY, keywordBuildingNote, DIALOGUE_REREAD_EMPTY_NOTE, DIALOGUE_COVERAGE_PENDING, DIALOGUE_INCOMPLETE_NOTES, DIALOGUE_TOOL_OUTPUT_UNINDEXED, givenBeforeNote } from '../search/dialogue-format.ts'
import { buildWindows, trimWindows, DIALOGUE_MAX_WINDOWS } from '../search/dialogue-windows.ts'
import type { DialogueWindow, DialogueWindowMessage, DialogueWindowFill, MergeLimit } from '../search/dialogue-windows.ts'
import { judgeTopHit } from '../search/coverage.ts'
import { estimateTokens } from '../snapshot.ts'
import { outsideHint, RANGE_NO_HIT, RANGE_NO_HIT_BESIDES_CONTEXT, type SearchConditions } from '../search/search-conditions.ts'
import type { SearchContext } from './search.ts'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { HostSessionEntry, SessionLogs } from '../capabilities/session-logs.ts'
import type { DialogueRoute, DialogueRouting } from '../capabilities/session-search.ts'
import { sessionTable, sessionReadPolicy, type SessionTable } from './session-access.ts'
import { CATCHUP_FOCUS_BUDGET_MS, CATCHUP_QUEUE_BUDGET_MS } from './dialogue-catchup.ts'
import type { DialogueCatchup, DialogueReadiness } from './dialogue-catchup.ts'
import type { SegmentGiven } from '../search/full-text-ledger.ts'

export { DIALOGUE_CANDIDATE_LIMIT, DIALOGUE_EVIDENCE_MAX_TOKENS, type DialogueContextFilter } from '../search/dialogue-candidates.ts'

/** 原话检索和附原话合计最多占七秒，从检索开始算；到点丢弃结果，不拖累记忆一路。 */
export const DIALOGUE_PATH_BUDGET_MS = 7000
/** 原话执行器的边界，配置均在每次请求时读取。 */
export interface DialogueSearchDeps {
  /** 固定提供方直接查；按代取关键词索引时，每次只对放行的会话判断落后。 */
  candidates: DialogueCandidateProvider | ((gen: number, sessionIds: readonly string[]) => {
    provider: DialogueCandidateProvider; builtAt: number | undefined; lagging: boolean; coveredSessions: number
  } | undefined)
  /** 用宿主全文搜索的一路，和这次走哪条路的判定；宿主没有这组能力就不给，一直用自建的。 */
  hostSearch?: { candidates: DialogueCandidateProvider; routing: DialogueRouting }
  /** 读正文、邻居、轮次和收录状态。 */
  evidence: DialogueEvidence
  catchup: Pick<DialogueCatchup, 'beforeSearch' | 'isOutOfScope'>
  host: Pick<SessionLogs, 'listSessions' | 'sessionTitleOf' | 'archivedSessionIds'>
  noReview: { sessionIds(): Promise<Set<string>> }
  workspacesOf: ProjectAttributor['ofListed']
  /** 记忆记到出处轮、附原话时给记忆正文重新打分用；查候选用的由提供方自己取。 */
  tokenizer(): Promise<DialogueTokenizer>
  hasBackgroundTimer?(): boolean
  /** 其他原话的 token 上限（配置里的原值）；没写时不单独限。 */
  budget?(): number | undefined
  includeTools?(): boolean
  /** 异步读取回来后复核开关，避免已关闭的原话仍被返回。 */
  isEnabled?(): boolean
  /** 同一次检索里共用的会话表；缺省每次现查。 */
  sessions?(): Promise<ListedSessions>
}
/** 现查的会话表，连同宿主列出的会话清单。 */
export interface ListedSessions { table: SessionTable; entries: HostSessionEntry[] }
/** 渲染用窗口保留装填信息，标题与对应记忆由执行器补齐。 */
export interface DialogueSearchWindow extends Omit<DialogueWindow, 'messages'> {
  title?: string
  /** 会话已归档。 */
  isArchived?: true
  messages: Array<DialogueWindowMessage & { relatedMemory?: string }>
}
/** 原话窗口与说明分开保存，收尾按结构重新计算。 */
export interface DialogueSearchResult {
  kind: 'ready' | 'off' | 'unavailable'
  notes: string[]
  windows: DialogueSearchWindow[]
  omitted?: string
  /** 命中段本会话里都给过全文、这次不再给正文的消息：一行带引用的说明，排在原话之后、没列出的那句之前。 */
  givenBefore?: string
  fill?: DialogueWindowFill
  relaxation?: DialogueRelaxation
  /** 这次按什么条件查的。 */
  conditions?: SearchConditions
}
/**
 * 一路失败不污染别路；既检查墙钟，也让未结束的异步读取在预算到期后让出。
 * 失败时 timedOut 区分两种：预算到期（计时器先到，或返回时墙钟已超）和这一路自己抛错。
 */
export async function runPath<T>(name: string, fn: () => Promise<T>, budgetMs: number, now: () => number): Promise<{ ok: true; value: T } | { ok: false; name: string; timedOut: boolean }> {
  const start = now()
  const expired = new Error(name)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(expired), budgetMs) })
    const value = await Promise.race([fn(), timeout])
    return now() - start > budgetMs ? { ok: false, name, timedOut: true } : { ok: true, value }
  } catch (error) { return { ok: false, name, timedOut: error === expired } }
  finally { clearTimeout(timer) }
}

/** 读取不到上下文序号时，说明当前会话的旧消息也未参与。 */
export const DIALOGUE_CONTEXT_UNAVAILABLE = '这次没查当前会话更早的内容'

/** 在异步读库前记下宿主给的序号；清单不可用时，当前会话整段不参与。 */
export function createContextFilter(context: SearchContext): DialogueContextFilter {
  const listed = context.session.inContextSeqs?.()
  const seqs = listed === undefined ? undefined : [...listed]
  const inContext = new Set(seqs)
  const sessionId = context.session.id
  return {
    excludeMessages: seqs === undefined ? undefined : { sessionId, seqs },
    isInContext: segment => segment.sessionId === sessionId && (seqs === undefined || inContext.has(segment.seq)),
  }
}

/** 现查一次会话表，留下宿主列出的清单。 */
export async function listSessionTable(deps: Pick<DialogueSearchDeps, 'host' | 'noReview' | 'workspacesOf'>): Promise<ListedSessions> {
  let entries: HostSessionEntry[] = []
  const table = await sessionTable({ listSessions: async () => { const listed = await deps.host.listSessions(); entries = listed ?? []; return listed } }, deps.noReview, deps.workspacesOf)
  return { table, entries }
}

async function allowedSessions(context: SearchContext, deps: DialogueSearchDeps): Promise<string[] | undefined> {
  const { table, entries } = await (deps.sessions?.() ?? listSessionTable(deps))
  return table.isComplete ? entries.filter(e => sessionReadPolicy(table, e.id, context).ok).map(e => e.id) : undefined
}

/** 检索前追库：当前会话先追，没有后台计时器时顺带推进待建队列。原话检索和附原话走同一个入口。 */
export function catchUpFor(context: SearchContext, deps: Pick<DialogueSearchDeps, 'catchup' | 'hasBackgroundTimer'>): Promise<DialogueReadiness> {
  return deps.catchup.beforeSearch({ sessionId: context.session.id, workspacePath: context.workspacePath, isSubagent: context.delegation !== undefined }, CATCHUP_FOCUS_BUDGET_MS, deps.hasBackgroundTimer?.() ? 0 : CATCHUP_QUEUE_BUDGET_MS)
}

/**
 * 一次检索里原话检索和附原话共用追库和会话表：各只做一次，先到的那路发起。
 * 追库这次对过账的话，会话表用对账列到的那份清单，不再列一次。
 */
export function shareDialogueReads(deps: DialogueSearchDeps): DialogueSearchDeps {
  let readiness: Promise<DialogueReadiness> | undefined
  let sessions: Promise<ListedSessions> | undefined
  const tableOf = async () => {
    const ready = await readiness
    const listed = ready?.kind === 'ready' ? ready.listed : undefined
    return listed !== undefined ? listSessionTable({ ...deps, host: { ...deps.host, listSessions: async () => listed } }) : deps.sessions?.() ?? listSessionTable(deps)
  }
  return {
    ...deps,
    catchup: { beforeSearch: (...args) => readiness ??= deps.catchup.beforeSearch(...args), isOutOfScope: id => deps.catchup.isOutOfScope(id) },
    sessions: () => sessions ??= tableOf(),
  }
}

/** 这一段和它那一轮对应的记忆正文相同：输出时从略，不占预算。 */
function isSameAsRelated(s: DialogueSegment, related: ReadonlyMap<string, Pick<RelatedMemory, 'content'>>): boolean {
  const memory = related.get(turnKey(s))
  return memory !== undefined && isSameAsMemory(s.text, memory.content)
}

/** 原话这一路这次用不了（功能关了、库或会话表读不到）。 */
export type DialogueUnready = DialogueSearchResult & { kind: 'off' | 'unavailable' }

/** 查库、排好分档的一次原话检索：融合和装填之前的那一半，候选、检索项和正文都出自同一次读取。 */
export interface DialogueRetrieval extends DialogueCandidates {
  kind: 'ready'
  /** 候选是走哪条路找到的。 */
  route: DialogueRoute
  /** 这次读取：之后补读、取邻居、核修订号、问换没换代都用它。 */
  evidence: DialogueEvidenceRead
  notes: string[]
  isComplete: boolean
  conditions?: SearchConditions
  contextFilter: DialogueContextFilter
  /** 这次检索现查会话表放行的会话。 */
  allowed: ReadonlySet<string>
  /** 当前会话在统计范围内，含已在上下文中的消息。 */
  includesCurrent: boolean
  /** 取一条消息的全部可见段，补读向量命中用：向量按整条消息建，不止开头那几段。 */
  messageOf: MessageOf
}

/** 查什么。hostDeadline：到这个时刻（毫秒时间戳）停止核对关键词或等待宿主查询。 */
export interface DialogueQueryArgs { query: string; conditions?: SearchConditions; hostDeadline?: number }

/** 追水位、选路、放行、定读哪一代，再交给候选提供方查；上下文快照由调用方在检索开始时读取，不从日志取正文。 */
export async function retrieveDialogue(args: DialogueQueryArgs, context: SearchContext, deps: DialogueSearchDeps, contextFilter: DialogueContextFilter): Promise<DialogueRetrieval | DialogueUnready> {
  const readiness = await catchUpFor(context, deps)
  if (readiness.kind === 'off') return { kind: 'off', notes: [], windows: [] }
  if (readiness.kind === 'unavailable') return { kind: 'unavailable', notes: [], windows: [] }
  let sessionIds = await allowedSessions(context, deps)
  if (!sessionIds) return { kind: 'unavailable', notes: [DIALOGUE_SESSIONS_UNAVAILABLE], windows: [] }
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], windows: [] }
  // 追库和列会话期间可能切代，按实际读取的这一代选索引。
  const evidence = deps.evidence.open()
  if (evidence.status === 'none') return { kind: 'unavailable', notes: [], windows: [] }
  const isContextUnknown = sessionIds.includes(context.session.id) && contextFilter.excludeMessages === undefined
  if (isContextUnknown) sessionIds = sessionIds.filter(id => id !== context.session.id)
  const index = typeof deps.candidates === 'function' ? deps.candidates(evidence.gen, sessionIds) : undefined
  const own = typeof deps.candidates === 'function' ? index?.provider : deps.candidates
  const useHost = (own === undefined || index && index.builtAt === undefined) && deps.hostSearch?.routing.isAvailable()
  const provider = useHost ? deps.hostSearch!.candidates : own
  if (!provider) return { kind: 'unavailable', notes: [], windows: [] }
  const findCandidates = await provider.prepare()
  if (!evidence.isCurrent()) return { kind: 'unavailable', notes: [], windows: [] }
  const includeTools = deps.includeTools?.() ?? false
  const found = await findCandidates({ query: args.query, sessionIds, contextFilter, includeTools, conditions: args.conditions, evidence, currentSessionId: context.session.id, deadline: args.hostDeadline })
  if ('kind' in found) return { kind: 'unavailable', notes: [], windows: [] }
  const notes: string[] = []
  // 对话记录库收全了，候选这一路自己也没说漏了什么，才算查全
  const incomplete = found.incomplete ?? []
  const isStoreComplete = evidence.status === 'ready' && readiness.isCaughtUp && readiness.coverage.queued === 0 && evidence.gen === readiness.gen
  const isBuilding = !useHost && index && (index.builtAt === undefined || index.lagging)
  const isComplete = isStoreComplete && !isBuilding && incomplete.every(reason => reason === 'indexing')
  if (isBuilding) notes.push(keywordBuildingNote(index.coveredSessions))
  if (evidence.status !== 'ready') notes.push(dialogueNote('dialogue-index-building', readiness.coverage.sessions))
  if (!isStoreComplete || incomplete.includes('not-caught-up')) notes.push(readiness.coverage.coveredUntil === undefined ? DIALOGUE_COVERAGE_PENDING : coverageNote(readiness.coverage.coveredUntil))
  for (const reason of incomplete) if (reason !== 'not-caught-up' && reason !== 'indexing') notes.push(DIALOGUE_INCOMPLETE_NOTES[reason])
  if (found.isToolOutputUnindexed) notes.push(DIALOGUE_TOOL_OUTPUT_UNINDEXED)
  if (found.isTokenizerDegraded) notes.push(dialogueNote('dialogue-tokenizer-basic'))
  if (isContextUnknown) notes.push(DIALOGUE_CONTEXT_UNAVAILABLE)
  if (found.query !== args.query) notes.push('检索词超过 2048 字符，原话只按前 2048 字符查。')
  if (found.excludedInContext > 0) notes.push(excludedMessagesNote(found.excludedInContext, found.isExcludedAtLeast))
  // 当前会话没查，条件之外有没有也就说不准
  const { outside, ...rest } = found
  return { ...rest, ...outside && !isContextUnknown && { outside }, kind: 'ready', route: useHost ? 'host' : 'self-built', evidence, notes, isComplete, conditions: args.conditions, contextFilter, allowed: new Set(sessionIds), includesCurrent: sessionIds.includes(context.session.id), messageOf: onlyVisible(evidence.allSegments, includeTools, contextFilter.isInContext) }
}

/** 融合和装填时别的路带来的东西；只查原话时都没有。 */
export interface DialogueFusionInput {
  /** 记忆的名次仍按轮传入，融合时投到该轮最靠前的命中消息。 */
  memory?: FusionLane
  /** 向量只提供名次和定位，补读前核对会话修订号。 */
  semantic?: { deadline: number; hits: Array<MessageIdentity & { revision: number; segment: number }> }
  /** 别处已经给出的段（附在记忆下面的原话）：不再给、不计费。 */
  given?: ReadonlySet<string>
  /** 已附在记忆下面的轮：这些轮里装进来的段并到记忆下面，不在原话段里出现，也不再带前后轮。 */
  attached?: ReadonlySet<string>
  /** 并到记忆下面的段还能用多少字；没传时不限。 */
  mergeLimit?: MergeLimit
  /**
   * 一轮对应的记忆：名称（已遮盖、折成一行）和正文。原话段里写对应记忆用名称；和正文相同的段从略、不占预算。已附在记忆下面的轮对应附它的那条。
   * 记忆这次只给了节选时正文是 undefined，不判从略。
   */
  related?: ReadonlyMap<string, RelatedMemory>
  /** 这一段原话本会话里给过全文（内容没变）：不再给正文。没传时都算没给过。 */
  wasGiven?: SegmentGiven
  /** 这次给出的段会登记，同样的查询再搜会接着给后面的。没传时按不能。 */
  canContinue?: boolean
  /** 接着再搜原话还有没有名额，写说明时现问；没有时说明里不劝再搜。没传时按有。 */
  canRetry?: () => boolean
}

/**
 * 一轮对应的记忆。memory 是这条记忆本身（检索里取的那份记录）：带了它时，最终组装按它这次是否给了全文重判从略，
 * content 只用于装填时估算费用；没带时按 content 判。
 */
export interface RelatedMemory { label: string; content: string | undefined; memory?: { content: string } }

/** 最终实际给出全文的原话段；text 保留原文，不含输出标记。 */
export interface FullDialogueSegment { key: string; text: string }
/** 收尾只缩减独立段，并按最终附原话重算说明和全文段。 */
export interface DialogueRefit {
  segments: number
  /** segments 里末尾补位那批的段数：整次输出字数上限先减它们，减掉不出上限说明。 */
  fillSegments: number
  fill: DialogueWindowFill
  /**
   * shownQuotes：最终还显示着的附原话段（含从略的），「第一条」和没列出的条数按它算。
   * hasQuoteInFull：其中有没有给了正文的段（本会话已给过、从略的不算）；判这次一条原话都没给出、能不能接着搜时按它。
   * quotedTexts：最终附在记忆下面的各条原话的正文，下「没有」的结论之前要看它们含哪些词。
   * 交回的 givenBefore 是已给过说明行：分窗定下的，加上附原话最终没显示、全部命中段都给过的并入消息，按名次排。
   */
  reassemble(keep: number, isShownInFull: (memory: { content: string }) => boolean, shownQuotes: ReadonlySet<string>, hasQuoteInFull: boolean, quotedTexts?: readonly string[]): {
    windows: DialogueSearchResult['windows']; notes: string[]; omitted?: string; givenBefore?: string; fullSegments: FullDialogueSegment[]
    /** 这次给出了原话正文、给过的段再搜会跳过：同样的查询再搜能接着给。 */
    canContinue: boolean
    /** 独立原话里因字数省掉的段有命中段。只省掉前后相邻的段时，再搜拿不回它们。 */
    hasCutHit: boolean
  }
}
/** 原话一路的输出，附带要并入记忆的段和收尾入口。 */
export type FinishedDialogue = DialogueSearchResult & { merged: DialogueWindowFill['merged']; refit?: DialogueRefit }

/**
 * 向量也找到的补位消息随主批装填，只计向量名次，保留补位挑出的关键词证据。
 * 向量找到、关键词一路漏给的命中按向量的先后接在关键词候选后面，当作两路都找到；判它要读整条正文。
 * 按产品口径重算融合的脚本也用这一份。
 */
export function fusionInputOf(retrieval: Pick<DialogueRetrieval, 'messages' | 'fillCount'> & Partial<Pick<DialogueRetrieval, 'missedHit'> & { evidence: Pick<DialogueEvidenceRead, 'allSegments'> }>, semantic: DialogueMessageCandidate[] = []) {
  const { evidence, missedHit } = retrieval
  const known = new Set(retrieval.messages.map(messageKey))
  const missed = evidence === undefined || missedHit === undefined ? [] : semantic.filter(m => !known.has(messageKey(m))).flatMap(message => {
    const found = missedHit(evidence.allSegments(message).segments)
    return found === undefined ? [] : [{ ...message, ...found, matchedTermCount: found.matched.length }]
  })
  const main = new Set(semantic.map(messageKey))
  const filled = new Map(retrieval.messages.slice(retrieval.messages.length - retrieval.fillCount).map(m => [messageKey(m), m]))
  const fillKeys = new Set<string>()
  const promotedFillKeys = new Set<string>()
  for (const key of filled.keys()) (main.has(key) ? promotedFillKeys : fillKeys).add(key)
  return {
    original: [...retrieval.messages.filter(m => !promotedFillKeys.has(messageKey(m))), ...missed],
    fillKeys,
    promotedFillKeys,
    semantic: semantic.map(m => filled.get(messageKey(m)) ?? m),
  }
}

function fusedOrder(retrieval: DialogueRetrieval, input: DialogueFusionInput) {
  const fuse = (semantic: DialogueMessageCandidate[]) => {
    const lanes = fusionInputOf(retrieval, semantic)
    const messages = fuseMessages({ ...lanes, memory: input.memory })
    return { messages, fillKeys: lanes.fillKeys }
  }
  const { semantic } = input
  if (!semantic) return fuse([])
  try {
    const keywordKeys = new Set(retrieval.messages.map(messageKey))
    const reads = semantic.hits.flatMap(hit => {
      const session = retrieval.evidence.session(hit.sessionId)
      if (!session || session.isRemoved || session.revision !== hit.revision) return []
      const { segments, segmentCount } = retrieval.messageOf(hit)
      const segment = segments.find(s => s.segment === hit.segment)
      return segment ? [{ hit, segments, segment, segmentCount }] : []
    })
    // 截止时间按补读完成那一刻判，补算命中词不占向量一路的预算。
    if (Date.now() >= semantic.deadline) return fuse([])
    const candidates = reads.map(({ hit, segments, segment, segmentCount }) => {
      const { turnSeq, at, speaker } = segment
      let matched: string[] = []
      let segmentMatched: string[] = []
      if (!keywordKeys.has(messageKey(hit))) {
        matched = retrieval.matchedTerms(segments.map(s => s.text).join(''))
        const selected = segments.length === 1 ? matched : retrieval.matchedTerms(segment.text)
        segmentMatched = matched.filter(term => selected.includes(term))
      }
      return { ...identityOf(segment), turnSeq, at, speaker, tier: 'partial' as const, matched, matchedTermCount: matched.length, score: 0,
        segments: [{ ...segment, matched: segmentMatched }], segmentCount }
    })
    return fuse(candidates)
  } catch {
    // 向量命中补读或融合失败，仍用已算好的关键词候选装填。
  }
  return fuse([])
}

/**
 * 把已归档会话的消息稳定地排到未归档的之后，按新顺序重编名次（开窗按名次排）。
 * attached 那些轮的消息留在原位：并到记忆下面的段按先后分字数，挪动会改变记忆下面附出哪些原话。
 */
function archivedLast(messages: readonly FusedDialogueMessage[], archived: ReadonlySet<string>, attached: ReadonlySet<string>): FusedDialogueMessage[] {
  const isMovable = (message: FusedDialogueMessage) => !attached.has(turnKey(message))
  const movable = messages.filter(isMovable)
  const sorted = [...movable.filter(m => !archived.has(m.sessionId)), ...movable.filter(m => archived.has(m.sessionId))].values()
  return messages.map((message, rank) => isMovable(message) ? { ...sorted.next().value!, rank } : message)
}

/** 按消息融合、一次取邻居，再分窗装填；取邻居失败只舍弃邻居。 */
export async function finishDialogue(retrieval: DialogueRetrieval, deps: DialogueSearchDeps, input: DialogueFusionInput = {}): Promise<FinishedDialogue> {
  const related = input.related ?? new Map<string, RelatedMemory>()
  const { messages: fused, fillKeys } = fusedOrder(retrieval, input)
  const pure = new Map(fused.filter(m => m.isPureSemantic).map(m => [messageKey(m), m]))
  const hasKeywords = fused.length > pure.size
  let neighbors: ReturnType<DialogueEvidenceRead['neighbors']> = new Map()
  try {
    neighbors = retrieval.evidence.neighbors(fused.map(identityOf), retrieval.contextFilter.excludeMessages)
  } catch { /* 邻居不可读时仍给出命中消息。 */ }
  const attached = input.attached ?? new Set<string>()
  // 读归档状态会让出，放在补读和取邻居之后；读不到就不排、不标
  const archived = await deps.host.archivedSessionIds().catch(() => null)
  const messages = archived === null ? fused : archivedLast(fused, archived, attached)
  // 命中段和邻居里本会话给过全文的：在分窗之前筛掉，不进窗口、不占名额
  const wasGiven = input.wasGiven ?? (() => false)
  const alreadyGiven = new Set([...messages.flatMap(message => message.segments), ...[...neighbors.values()].flatMap(n => [n.before, n.after])]
    .flatMap(segment => segment !== undefined && wasGiven(segment) ? [segmentKey(segment)] : []))
  const isFill = (message: FusedDialogueMessage) => fillKeys.has(messageKey(message))
  // 主批和补位批在这里分开装，上面排过的先后在两批里各自成立
  const fill = buildWindows({ messages: messages.filter(message => !isFill(message)), fillMessages: messages.filter(isFill), neighbors, budgetTokens: dialogueBudgetOf(deps.budget?.()),
    attachedTurns: attached, given: input.given ?? new Set(), alreadyGiven,
    costOf: segment => isSameAsRelated(segment, related) ? 0 : estimateTokens(segment.text), maxWindows: DIALOGUE_MAX_WINDOWS,
    ...(input.mergeLimit === undefined ? {} : { mergeLimit: input.mergeLimit }) })
  const titles = new Map(await Promise.all([...new Set(fill.windows.map(window => window.sessionId))].map(async id => [id, await deps.host.sessionTitleOf(id)] as const)))
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], windows: [], merged: [] }
  const { relaxation, terms, conditions } = retrieval
  // 带条件时，仍在上下文里的、向量补到的全中也算范围内有全中
  const hasAllInRange = conditions !== undefined && (retrieval.hasAllInContext === true || messages.some(message => terms.length > 0 && terms.every(term => message.matched.includes(term))))
  const outside = hasAllInRange ? undefined : retrieval.outside
  // 有 unmatchedTerms 的一路，哪些词没命中是宿主报的：向量找到的、前后相邻的、附在记忆下面的消息里可能有它漏掉的词。
  // 所以下「没有」的结论之前，先看核对过正文的消息各含哪些词，免得和给出的原话矛盾
  const isHostReported = relaxation.unmatchedTerms !== undefined
  const verifiedHere = !isHostReported ? [] : [
    ...messages.map(message => message.matched),
    ...fill.windows.flatMap(window => window.messages).filter(message => !message.isHit).map(message => retrieval.matchedTerms(message.segments.map(segment => segment.originalText).join(''))),
  ]
  const reassemble: DialogueRefit['reassemble'] = (keep, isShownInFull, shownQuotes, hasQuoteInFull, quotedTexts = []) => {
    const verified = isHostReported ? [...verifiedHere, ...quotedTexts.map(text => retrieval.matchedTerms(text))] : []
    const hasWholeMessage = verified.some(matched => terms.every(term => matched.includes(term)))
    const noHit = !retrieval.isRereadEmpty && !hasKeywords && !verified.some(matched => matched.length > 0)
    const indexing = noHit && retrieval.incomplete?.includes('indexing')
    const isComplete = retrieval.isComplete && !indexing
    const unmatchedTerms = isComplete ? (relaxation.unmatchedTerms ?? []).filter(term => !verified.some(matched => matched.includes(term))) : []
    const trimmed = trimWindows(fill, keep)
    const finalRelated = new Map([...related].map(([turn, memory]) => [turn, memory.memory === undefined ? memory : {
      label: memory.label, content: isShownInFull(memory.memory) ? memory.memory.content : undefined,
    }]))
    const windows = trimmed.windows.map(window => ({ ...window, title: titles.get(window.sessionId), ...archived?.has(window.sessionId) && { isArchived: true as const }, messages: window.messages.map(message => ({
      ...message,
      relatedMemory: finalRelated.get(turnKey(message))?.label,
      segments: message.segments.map(segment => ({ ...segment, text: isSameAsRelated(segment, finalRelated) ? SAME_AS_MEMORY_NOTE : segment.text })),
    })) }))
    // 说明只看全中那批（补位消息之外的）：补位消息被记忆抬到最前、或全中那批一条没给出时，说明和不补位时一样
    const hits = windows.flatMap(window => window.messages.filter(message => message.isHit)).filter(message => !fill.fillKeys.has(messageKey(message)))
    const mergedHits = trimmed.attachedHits.filter(segment => shownQuotes.has(segmentKey(segment)))
    const shown = [...hits, ...mergedHits]
    const first = shown.filter(m => !pure.has(messageKey(m))).sort((a, b) => a.rank - b.rank)[0]
    const notes = [...retrieval.notes]
    if (indexing) notes.push(DIALOGUE_INCOMPLETE_NOTES['index-incomplete'])
    const canRetry = input.canRetry?.() !== false
    if (first !== undefined) {
      // 向量或记忆可能把子串命中排到整词命中之前，说明按给出的消息里关键词名次最前的一条判。
      const keywordRank = new Map(retrieval.messages.map((message, i) => [messageKey(message), i]))
      const lead = shown.filter(m => keywordRank.has(messageKey(m))).sort((a, b) => keywordRank.get(messageKey(a))! - keywordRank.get(messageKey(b))!)[0]
      if (!relaxation.isRelaxed && lead?.tier === 'substring') notes.push(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
      if (relaxation.isRelaxed && messages.length > 0 && !hasWholeMessage) {
        const weak = judgeTopHit(retrieval.termGroups(), terms, terms.map(term => first.originalMatched.includes(term))).weak
        const [enough, low, lowWithRetry] = !isComplete || hasAllInRange
          ? [DIALOGUE_PARTIAL_NOTE, DIALOGUE_PARTIAL_LOW_COVERAGE, DIALOGUE_PARTIAL_LOW_COVERAGE_NOTE]
          : [DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE, DIALOGUE_LOW_COVERAGE_NOTE]
        notes.push(!weak ? enough : canRetry && !hasAllInRange && outside?.kind !== 'found' ? lowWithRetry : low)
      }
    }
    // 找到过候选、补读后一路不剩：库里有过命中，不下「没有」的结论；全中那批最终一条原话都没给出（独立的和附在记忆下面的）时说明原因
    if (retrieval.isRereadEmpty) {
      if (hits.every(m => pure.has(messageKey(m))) && !hasQuoteInFull) notes.push(DIALOGUE_REREAD_EMPTY_NOTE)
    } else if (noHit) {
      // 核对过正文的消息里已经有含查询词的，就不说没有找到
      if (isComplete) notes.push(pure.size ? '按查询词没有找到原话。' : !conditions ? DIALOGUE_NO_HIT : retrieval.excludedInContext ? RANGE_NO_HIT_BESIDES_CONTEXT : RANGE_NO_HIT)
      else if (!pure.size) notes.push(DIALOGUE_PARTIAL_EMPTY)
    }
    const semanticRefs: string[] = []
    const outsideRefs: string[] = []
    for (const hit of shown) {
      const message = pure.get(messageKey(hit))
      if (message) (message.matched.length ? outsideRefs : semanticRefs).push(formatMessageRef(hit))
    }
    if (semanticRefs.length) notes.push(`这几条按意思相近（向量近似）找到，没有命中查询词（${semanticRefs.join('、')}）。`)
    if (outsideRefs.length) notes.push(`这几条按意思相近（向量近似）找到，按查询词没有排进候选（${outsideRefs.join('、')}）。`)
    if ((relaxation.counts ?? relaxation.unmatchedTerms) && (isComplete || hasKeywords) && (relaxation.isRelaxed || !hasKeywords)) {
      const termNote = isComplete && relaxation.counts ? dialogueTermHitNote(terms.map((label, i) => ({ label, count: relaxation.counts!.terms[i]!, upperBound: relaxation.counts!.upperBounds?.[i] })), relaxation.commonTerms, retrieval.includesCurrent)
        : dialogueUnmatchedNote(unmatchedTerms, relaxation.commonTerms)
      if (termNote) notes.push(termNote)
    }
    const hint = conditions && isComplete ? outsideHint(conditions, outside, '原话', noHit && !pure.size, canRetry) : undefined
    if (hint) notes.push(hint)
    const shownMessages = new Set([...trimmed.units, ...mergedHits].map(messageKey))
    const droppedMerged = new Set(trimmed.attachedHits.filter(segment => !shownMessages.has(messageKey(segment))).map(messageKey))
    // 附原话最终没显示的并入消息，全部命中段本会话都给过全文的：改列进已给过说明，不算没有列出
    const droppedGiven = new Set(messages.filter(message => droppedMerged.has(messageKey(message)) &&
      message.segments.every(segment => alreadyGiven.has(segmentKey(segment)))).map(messageKey))
    // 这次一段都没给出时没有新登记的段，再搜接不上
    const canContinue = input.canContinue === true && canRetry && (windows.length > 0 || hasQuoteInFull)
    const omitted = omittedNote(trimmed.omitted + [...droppedMerged].filter(key => !trimmed.omittedMerged.has(key) && !droppedGiven.has(key)).length, canContinue, conditions)
    const givenKeys = new Set([...trimmed.givenBefore.map(messageKey), ...droppedGiven])
    const givenRefs = messages.filter(message => givenKeys.has(messageKey(message))).map(formatMessageRef)
    const givenBefore = givenRefs.length > 0 ? givenBeforeNote(givenRefs) : undefined
    const fullSegments = trimmed.units.filter(unit => unit.isFull && !isSameAsRelated(unit, finalRelated)).map(unit => ({ key: segmentKey(unit), text: unit.text }))
    const hasCutHit = fill.units.slice(keep, fill.units.length - fill.fillUnits).some(unit => unit.isHit)
    return { windows, notes, omitted, givenBefore, fullSegments, canContinue, hasCutHit }
  }
  // 草稿：收尾时按最终的附原话重组，那时才分得出附原话里哪些段从略
  const drafted = new Set([...input.given ?? [], ...fill.merged.map(segmentKey)])
  const initial = reassemble(fill.units.length, memory => [...related.values()].some(r => r.memory === memory && r.content !== undefined), drafted, drafted.size > 0)
  return { kind: 'ready', notes: initial.notes, windows: initial.windows, omitted: initial.omitted, ...(initial.givenBefore === undefined ? {} : { givenBefore: initial.givenBefore }), fill, relaxation: retrieval.relaxation, conditions,
    merged: fill.merged, refit: { segments: fill.units.length, fillSegments: fill.fillUnits, fill, reassemble } }
}

/** 只查原话也走消息融合和窗口装填。 */
export async function searchDialogue(args: DialogueQueryArgs, context: SearchContext, deps: DialogueSearchDeps): Promise<FinishedDialogue> {
  const retrieval = await retrieveDialogue(args, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready') return { ...retrieval, merged: [] }
  return finishDialogue(retrieval, deps)
}
/** 窗口按融合名次排列，紧邻同会话窗口共用标题，间断处明确标记。 */
export function renderDialogueSearch(result: DialogueSearchResult): string {
  const body = result.windows.map((window, i) => {
    const heading = result.windows[i - 1]?.sessionId === window.sessionId ? DIALOGUE_SEGMENT_GAP : dialogueSessionHeading(window.title, window.messages[0]?.at, window.isArchived)
    const lines = window.messages.map(message => {
      const text = message.segments.map(segment => (segment.gapBefore ? DIALOGUE_SEGMENT_GAP : '') + segment.text).join('')
      const ref = formatMessageRef(message)
      const line = renderDialogueLine({ ...message, speaker: message.speaker as DialogueSpeaker, text }) + (message.matched.length > 0 ? ` 命中：${message.matched.join('、')}` : '') +
        (message.segments.some(segment => segment.isClipped) || message.givenSegments < message.segmentCount ? excerptNote(message.segmentCount, ref) : messageReferenceNote(ref))
      return (message.gapBefore ? DIALOGUE_SEGMENT_GAP : '') + (message.relatedMemory === undefined ? '' : relatedMemoryNote(message.relatedMemory) + '\n') + line
    })
    return [heading, ...lines].filter(Boolean).join('\n')
  }).join('\n\n')
  return [...result.notes, ...(body ? [wrapDialogueQuote(body, '')] : []), ...[result.givenBefore, result.omitted].filter(line => line !== undefined)].join('\n')
}
