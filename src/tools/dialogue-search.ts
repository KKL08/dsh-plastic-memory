import type { DialogueSpeaker } from '../contract-codes.ts'
import type { DialogueRecordStore, DialogueSearchOptions, DialogueMessageCounts, DialogueMessageHit } from '../storage/dialogue-records.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { DIALOGUE_BM25_WEIGHTS } from '../search/dialogue-tokenizer.ts'
import { createMessageRanker, createSegmentRanker, fuseMessages, messageKey, segmentKey, dialogueTerms } from '../search/dialogue-rank.ts'
import type { DialogueSegment, DialogueMessageCandidate, DialogueQueryCandidate, FusedDialogueMessage, FusionLane } from '../search/dialogue-rank.ts'
import { MESSAGE_INDEX_RULE } from '../search/segments.ts'
import { isSameAsMemory, quoteTurnKey } from '../search/memory-quotes.ts'
import { dialogueBudgetOf, excludedMessagesNote, dialogueNote, coverageNote, omittedNote, excerptNote, formatMessageRef, messageReferenceNote, renderDialogueLine, wrapDialogueQuote, dialogueSessionHeading, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, dialogueTermHitNote, relatedMemoryNote, SAME_AS_MEMORY_NOTE, DIALOGUE_SEGMENT_GAP, DIALOGUE_SESSIONS_UNAVAILABLE, DIALOGUE_NO_HIT, DIALOGUE_REREAD_EMPTY_NOTE, DIALOGUE_COVERAGE_PENDING, givenBeforeNote } from '../search/dialogue-format.ts'
import { buildWindows, trimWindows, DIALOGUE_MAX_WINDOWS } from '../search/dialogue-windows.ts'
import type { DialogueWindow, DialogueWindowMessage, DialogueWindowFill, MergeLimit } from '../search/dialogue-windows.ts'
import { groupQueryTerms, judgeTopHit } from '../search/coverage.ts'
import { estimateTokens } from '../snapshot.ts'
import type { SearchContext } from './search.ts'
import type { HostSession, HostSessionEntry } from './host-session.ts'
import { sessionTable, sessionReadPolicy, type SessionTable } from './session-access.ts'
import { CATCHUP_FOCUS_BUDGET_MS, CATCHUP_QUEUE_BUDGET_MS } from './dialogue-catchup.ts'
import type { DialogueCatchup, DialogueReadiness } from './dialogue-catchup.ts'
import type { SegmentGiven } from '../search/full-text-ledger.ts'

/** 原话检索和附原话合计最多占六秒，从检索开始算；到点丢弃结果，不拖累记忆一路。 */
export const DIALOGUE_PATH_BUDGET_MS = 6000
/** 原话执行器的边界，配置均在每次请求时读取。 */
export interface DialogueSearchDeps {
  store: Pick<DialogueRecordStore, 'state' | 'search' | 'termHits' | 'countMessages' | 'countExcluded' | 'segmentsOf' | 'indexedSegmentsOf' | 'turnsOf' | 'session' | 'isQueued' | 'neighborsOf'>
  catchup: Pick<DialogueCatchup, 'beforeSearch' | 'isOutOfScope'>
  host: Pick<HostSession, 'listSessions' | 'sessionTitleOf'>
  noReview: { sessionIds(): Promise<Set<string>> }
  workspaceOf(cwd: string | undefined): Promise<string | undefined>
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
function isVisibleSegment(segment: DialogueSegment, includeTools: boolean): boolean {
  return includeTools || segment.speaker !== 'tool'
}

/** 读取不到上下文序号时，说明当前会话的旧消息也未参与。 */
export const DIALOGUE_CONTEXT_UNAVAILABLE = '这次没查当前会话更早的内容'

/** 一次检索的上下文快照；SQL 排除和内存过滤使用同一组消息身份。 */
export interface DialogueContextFilter {
  excludeMessages: DialogueSearchOptions['excludeMessages']
  isInContext(segment: Pick<DialogueSegment, 'sessionId' | 'seq'>): boolean
}

/** 在异步读库前记下宿主给的序号；清单不可用时，当前会话整段不参与。 */
export function createContextFilter(context: SearchContext): DialogueContextFilter {
  const nodes = (context.session.handle as { surface?: { nodes?: unknown } } | undefined)?.surface?.nodes
  const seqs = Array.isArray(nodes) && nodes.every(Number.isInteger) ? [...nodes] as number[] : undefined
  const inContext = new Set(seqs)
  const sessionId = context.session.id
  return {
    excludeMessages: seqs === undefined ? undefined : { sessionId, seqs },
    isInContext: segment => segment.sessionId === sessionId && (seqs === undefined || inContext.has(segment.seq)),
  }
}

/** 一条消息进索引的可见段和总段数。 */
export type MessageOf = (message: Pick<DialogueSegment, 'sessionId' | 'seq'>) => { segments: DialogueSegment[]; segmentCount: number }

/** 按会话和消息缓存进索引的可见段，每次检索新建读取器。 */
export function messageReader(store: DialogueSearchDeps['store'], gen: number, includeTools: boolean, isInContext: DialogueContextFilter['isInContext']): MessageOf {
  const messages = new Map<string, ReturnType<MessageOf>>()
  return message => {
    const key = JSON.stringify([message.sessionId, message.seq])
    let read = messages.get(key)
    if (!read) {
      const { segments, segmentCount } = store.indexedSegmentsOf(gen, message.sessionId, message.seq, MESSAGE_INDEX_RULE)
      read = { segments: segments.filter(s => isVisibleSegment(s, includeTools) && !isInContext(s)), segmentCount }
      messages.set(key, read)
    }
    return read
  }
}

/** 现查一次会话表，留下宿主列出的清单。 */
export async function listSessionTable(deps: Pick<DialogueSearchDeps, 'host' | 'noReview' | 'workspaceOf'>): Promise<ListedSessions> {
  let entries: HostSessionEntry[] = []
  const table = await sessionTable({ listSessions: async () => { const listed = await deps.host.listSessions(); entries = listed ?? []; return listed } }, deps.noReview, deps.workspaceOf)
  return { table, entries }
}

async function allowedSessions(context: SearchContext, deps: DialogueSearchDeps): Promise<string[] | undefined> {
  const { table, entries } = await (deps.sessions?.() ?? listSessionTable(deps))
  return table.isComplete ? entries.filter(e => sessionReadPolicy(table, e.id, context).ok).map(e => e.id) : undefined
}

/** 检索前追库：当前会话先追，没有后台计时器时顺带推进待建队列。原话检索和附原话走同一个入口。 */
export function catchUpFor(context: SearchContext, deps: Pick<DialogueSearchDeps, 'catchup' | 'hasBackgroundTimer'>): Promise<DialogueReadiness> {
  const handle = context.session.handle as { header?: { cwd?: string } } | undefined
  const cwd = handle?.header === undefined ? context.workspacePath : handle.header.cwd
  return deps.catchup.beforeSearch({ sessionId: context.session.id, cwd, isSubagent: context.delegation !== undefined }, CATCHUP_FOCUS_BUDGET_MS, deps.hasBackgroundTimer?.() ? 0 : CATCHUP_QUEUE_BUDGET_MS)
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

/** 放宽时剔除覆盖三成消息的常见词，避免常见单字占满候选。 */
export const COMMON_TERM_RATIO = 0.3
/** 全中查询和放宽查询各取最多这么多条消息。 */
export const DIALOGUE_CANDIDATE_LIMIT = 100
/** 消息命中项数排序的项数上限，由基准定。 */
export const COVERAGE_ORDER_MAX_TERMS = 8
/** 按码点限制原话查询长度，控制计数和全文表达式的大小。 */
export const DIALOGUE_QUERY_MAX_CHARS = 2048
/**
 * 首轮挑段时重新分词的文字量上限（token）。挑段的耗时和文字量成正比，用这个上限控制一次检索在本机挑段的耗时；
 * 到了上限，后面的消息给第 0 段、不丢。它不管送给模型的原话量（那由原话 token 上限和整次输出字数上限管）。
 */
export const DIALOGUE_EVIDENCE_MAX_TOKENS = 100_000

/** 首轮放宽信息供输出说明使用；全词命中或空查询时 counts 为 undefined（全词命中且补位时也计数，但只用来挑补位的保留项，不放进这里）。 */
export interface DialogueRelaxation {
  isRelaxed: boolean
  /** 实际参与放宽的检索项，按原查询顺序。 */
  terms: string[]
  /** 没有用于放宽的常见词，不含剔光后加回的那一项。 */
  commonTerms: string[]
  /** 条数顺序对应原查询去重后的检索项。 */
  counts: DialogueMessageCounts | undefined
  isLimited: boolean
  /** 首轮候选中的缺词消息数。 */
  partialMessages: number
}

type CandidateQuery = Pick<DialogueSearchOptions, 'limit' | 'weights' | 'excludeMessages'> & { sessionIds: readonly string[]; speakers: readonly string[] }
const toCandidate = (hit: DialogueMessageHit, rest: Pick<DialogueQueryCandidate, 'tier' | 'matched' | 'matchedTermCount'>): DialogueQueryCandidate =>
  ({ sessionId: hit.sessionId, seq: hit.seq, turnSeq: hit.turnSeq, at: hit.at, speaker: hit.speaker, score: hit.score, ...rest })

/** 一次放宽查询的结果：缺词档候选、实际参与放宽的项和剔掉的常见词，以及实际发出的 OR 表达式。 */
interface RelaxedQuery {
  candidates: DialogueQueryCandidate[]
  terms: string[]
  commonTerms: string[]
  isLimited: boolean
  /** 保留项 OR 起来的表达式；一项都没保留时没有，也不发查询。 */
  match: string | undefined
}

/**
 * 放宽查询：出现在三成以上消息里的项算常见词剔掉（剔光时加回条数最少的一项），保留项 OR 起来查，最多取候选上限条；
 * 保留项不超过八个时按每条消息覆盖的保留项数排序，否则在取回的候选里按命中数重排。交回的候选都是缺词档。
 */
function relaxedQuery(store: DialogueSearchDeps['store'], gen: number, terms: string[], expressions: string[], counts: DialogueMessageCounts, opts: CandidateQuery): RelaxedQuery {
  const threshold = Math.max(Math.ceil(counts.total * COMMON_TERM_RATIO), 2)
  const common = terms.map((_, i) => i).filter(i => counts.terms[i]! >= threshold)
  const kept = terms.map((_, i) => i).filter(i => counts.terms[i]! > 0 && counts.terms[i]! < threshold)
  if (kept.length === 0 && common.length > 0) kept.push(common.reduce((best, i) => counts.terms[i]! < counts.terms[best]! ? i : best))
  const coverage = kept.map(i => expressions[i]!)
  const match = kept.length === 0 ? undefined : coverage.join(' OR ')
  const isCoverageOrder = kept.length <= COVERAGE_ORDER_MAX_TERMS
  const rows = match === undefined ? [] : store.search(gen, match, { ...opts, ...isCoverageOrder ? { coverage } : {} })
  // 消息的命中项按原查询全部去重项算：计数不为 0 的项里，带 coverage 时保留项读每行的布尔，其余项在候选行号上补齐
  const present = terms.map((_, i) => i).filter(i => counts.terms[i]! > 0)
  const looked = present.filter(i => !isCoverageOrder || !kept.includes(i))
  const hits = store.termHits(gen, looked.map(i => expressions[i]!), rows.map(row => row.rowId))
  const candidates = rows.map(row => {
    const isHit = (i: number) => isCoverageOrder && kept.includes(i) ? row.coverage![kept.indexOf(i)]! : looked.includes(i) && hits.get(row.rowId)![looked.indexOf(i)]!
    const matched = terms.filter((_, i) => isHit(i))
    return toCandidate(row, { tier: 'partial', matched, matchedTermCount: kept.filter(isHit).length })
  })
  // 保留项太多时 SQL 只按 bm25 取回，在取回的候选里按保留项命中数重排，同数保持 bm25 的顺序
  if (!isCoverageOrder) candidates.sort((a, b) => b.matchedTermCount - a.matchedTermCount)
  return {
    candidates, match, isLimited: rows.length === DIALOGUE_CANDIDATE_LIMIT,
    terms: kept.map(i => terms[i]!), commonTerms: common.filter(i => !kept.includes(i)).map(i => terms[i]!),
  }
}

/**
 * 所有读库同步完成。档位由查询定：全中查询交回的消息，整词式也命中的是全中、其余是仅子串；
 * 放宽查询交回的是缺词。之后挑段不改档位。isRereadEmpty：查询本身（不含补位）找到过候选、补读之后一条都不剩，说明里不能下「没有命中」的结论；
 * 补位消息读到了也照样是 true，全中那批的说明和不补位时一样。
 * fill：首轮原查询传 true。检索项至少两个、全中查询交回了消息且不到候选上限时，照放宽的做法再查一次含部分检索项的消息，
 * 去掉和全中重复的，接在全中那批后面（缺词档，交回的 fillCount 是条数）；全中那批的名次、挑段和 relaxation 都和不补时一样。
 */
export function queryAndRank(
  query: string, tokenizer: DialogueTokenizer, store: DialogueSearchDeps['store'], gen: number, sessionIds: string[], includeTools: boolean,
  excludeMessages: DialogueSearchOptions['excludeMessages'], messageOf: MessageOf, fill: boolean,
) {
  query = [...query].slice(0, DIALOGUE_QUERY_MAX_CHARS).join('')
  const match = tokenizer.match(query)
  const originalTerms = dialogueTerms(query, tokenizer)
  const terms = [...new Set(originalTerms)]
  // 去重后的项取它第一次出现时的表达式
  const expressions = terms.map(term => match!.terms[originalTerms.indexOf(term)]!)
  const opts: CandidateQuery = { limit: DIALOGUE_CANDIDATE_LIMIT, weights: DIALOGUE_BM25_WEIGHTS, sessionIds, speakers: includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'], excludeMessages }
  // 分词器降级时没有整词式，全中查询交回的都算全中
  const all = match ? store.search(gen, match.all, { ...opts, ...match.whole === undefined ? {} : { whole: match.whole } }) : []
  let candidates = all.map(hit => toCandidate(hit, { tier: hit.isWhole === false ? 'substring' : 'all', matched: terms, matchedTermCount: terms.length }))
  // 全中已取满候选上限时补位消息排在这一批之后、进不了输出，不再多花一次放宽查询和计数
  const shouldFill = fill && terms.length >= 2 && all.length > 0 && all.length < DIALOGUE_CANDIDATE_LIMIT
  const counts = match && (all.length === 0 || shouldFill) ? store.countMessages(gen, expressions, opts) : undefined
  const relaxation: DialogueRelaxation = {
    isRelaxed: terms.length >= 2 && all.length === 0,
    terms: [], commonTerms: [], counts: all.length === 0 ? counts : undefined, isLimited: false, partialMessages: 0,
  }
  let actualMatch = match?.all
  let fillCandidates: DialogueQueryCandidate[] = []
  let fillTerms: string[] = []
  const relaxed = relaxation.isRelaxed || shouldFill ? relaxedQuery(store, gen, terms, expressions, counts!, opts) : undefined
  if (relaxed && relaxation.isRelaxed) {
    Object.assign(relaxation, { terms: relaxed.terms, commonTerms: relaxed.commonTerms, isLimited: relaxed.isLimited })
    actualMatch = relaxed.match
    candidates = relaxed.candidates
  } else if (relaxed) {
    const fullHits = new Set(all.map(messageKey))
    fillCandidates = relaxed.candidates.filter(candidate => !fullHits.has(messageKey(candidate)))
    fillTerms = relaxed.terms
  }
  // 全中那批先挑段，补位那批按保留项挑、只用剩下的文字量
  const ranker = createMessageRanker({ messageOf, query, tokenizer, evidenceMaxTokens: DIALOGUE_EVIDENCE_MAX_TOKENS })
  const ranked = ranker.rank(candidates, relaxation.isRelaxed ? relaxation.terms : undefined)
  const fillMessages = ranker.rank(fillCandidates, fillTerms)
  if (relaxation.isRelaxed) relaxation.partialMessages = ranked.length
  const messages = [...ranked, ...fillMessages]
  return { messages, fillCount: fillMessages.length, relaxation, actualMatch, query, isRereadEmpty: candidates.length > 0 && ranked.length === 0 }
}

/** 这一段和它那一轮对应的记忆正文相同：输出时从略，不占预算。 */
function isSameAsRelated(s: DialogueSegment, related: ReadonlyMap<string, Pick<RelatedMemory, 'content'>>): boolean {
  const memory = related.get(quoteTurnKey(s.sessionId, s.turnSeq))
  return memory !== undefined && isSameAsMemory(s.text, memory.content)
}

/** 原话这一路这次用不了（功能关了、库或会话表读不到）。 */
export type DialogueUnready = DialogueSearchResult & { kind: 'off' | 'unavailable' }

/** 查库、排好分档的一次原话检索：融合和装填之前的那一半，都出自同一次读库。 */
export interface DialogueRetrieval {
  kind: 'ready'
  /** 首轮原查询和分词器。 */
  query: string
  tokenizer: DialogueTokenizer
  gen: number
  notes: string[]
  isComplete: boolean
  contextFilter: DialogueContextFilter
  /** 这次检索现查会话表放行的会话。 */
  allowed: ReadonlySet<string>
  messages: DialogueMessageCandidate[]
  /** messages 最后这么多条是补位补进的缺词消息，前面的是首轮查询本身交回的（全中，或没有全中时放宽查到的）。 */
  fillCount: number
  /** 首轮查询本身（不含补位）找到过候选，补读之后一条都不剩（期间会话被移出或重收）。 */
  isRereadEmpty: boolean
  /** 当前会话在统计范围内，含已在上下文中的消息。 */
  includesCurrent: boolean
  relaxation: DialogueRelaxation
  messageOf: MessageOf
}

/** 追水位、放行、查库、排序；上下文快照由调用方在检索开始时读取，不从日志取正文。 */
export async function retrieveDialogue(args: { query: string }, context: SearchContext, deps: DialogueSearchDeps, contextFilter: DialogueContextFilter): Promise<DialogueRetrieval | DialogueUnready> {
  const readiness = await catchUpFor(context, deps)
  if (readiness.kind === 'off') return { kind: 'off', notes: [], windows: [] }
  if (readiness.kind === 'unavailable') return { kind: 'unavailable', notes: [], windows: [] }
  const tokenizer = await deps.tokenizer()
  let sessionIds = await allowedSessions(context, deps)
  if (!sessionIds) return { kind: 'unavailable', notes: [DIALOGUE_SESSIONS_UNAVAILABLE], windows: [] }
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], windows: [] }
  // 异步等待期间可能删库或切代；复核之后到全部取段结束都不让出。
  const current = deps.store.state()
  if (current.status === 'none') return { kind: 'unavailable', notes: [], windows: [] }
  const gen = current.read.gen
  const notes: string[] = []
  const isComplete = current.status === 'ready' && readiness.isCaughtUp && readiness.coverage.queued === 0 && gen === readiness.gen
  if (current.status !== 'ready') notes.push(dialogueNote('dialogue-index-building', readiness.coverage.sessions))
  if (!isComplete) notes.push(readiness.coverage.coveredUntil === undefined ? DIALOGUE_COVERAGE_PENDING : coverageNote(readiness.coverage.coveredUntil))
  if (tokenizer.degraded) notes.push(dialogueNote('dialogue-tokenizer-basic'))
  if (sessionIds.includes(context.session.id) && contextFilter.excludeMessages === undefined) {
    sessionIds = sessionIds.filter(id => id !== context.session.id)
    notes.push(DIALOGUE_CONTEXT_UNAVAILABLE)
  }
  const includeTools = deps.includeTools?.() ?? false
  const messageOf = messageReader(deps.store, gen, includeTools, contextFilter.isInContext)
  const { messages, fillCount, relaxation, actualMatch, query, isRereadEmpty } = queryAndRank(args.query, tokenizer, deps.store, gen, sessionIds, includeTools, contextFilter.excludeMessages, messageOf, true)
  if (query !== args.query) notes.push('检索词超过 2048 字符，原话只按前 2048 字符查。')
  if (actualMatch !== undefined && contextFilter.excludeMessages !== undefined && sessionIds.includes(context.session.id)) {
    const excluded = deps.store.countExcluded(gen, actualMatch, { speakers: includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'], excludeMessages: contextFilter.excludeMessages })
    if (excluded > 0) notes.push(excludedMessagesNote(excluded))
  }
  return { kind: 'ready', query, tokenizer, gen, notes, isComplete, contextFilter, allowed: new Set(sessionIds), messages, fillCount, isRereadEmpty, relaxation, includesCurrent: sessionIds.includes(context.session.id), messageOf }
}

/** 融合和装填时别的路带来的东西；只查原话时都没有。 */
export interface DialogueFusionInput {
  /** 记忆的名次仍按轮传入，融合时投到该轮最靠前的命中消息。 */
  memory?: FusionLane
  /** 向量只提供名次和定位，补读前核对会话修订号。 */
  semantic?: { deadline: number; hits: Array<{ sessionId: string; revision: number; seq: number; segment: number }> }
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
   * 交回的 givenBefore 是已给过说明行：分窗定下的，加上附原话最终没显示、全部命中段都给过的并入消息，按名次排。
   */
  reassemble(keep: number, isShownInFull: (memory: { content: string }) => boolean, shownQuotes: ReadonlySet<string>, hasQuoteInFull: boolean): {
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
 * 按产品口径重算融合的脚本也用这一份。
 */
export function fusionInputOf(retrieval: Pick<DialogueRetrieval, 'messages' | 'fillCount'>, semantic: DialogueMessageCandidate[] = []) {
  const main = new Set(semantic.map(messageKey))
  const filled = new Map(retrieval.messages.slice(retrieval.messages.length - retrieval.fillCount).map(m => [messageKey(m), m]))
  const fillKeys = new Set<string>()
  const promotedFillKeys = new Set<string>()
  for (const key of filled.keys()) (main.has(key) ? promotedFillKeys : fillKeys).add(key)
  return {
    original: retrieval.messages.filter(m => !promotedFillKeys.has(messageKey(m))),
    fillKeys,
    promotedFillKeys,
    semantic: semantic.map(m => filled.get(messageKey(m)) ?? m),
  }
}

function fusedOrder(retrieval: DialogueRetrieval, deps: DialogueSearchDeps, input: DialogueFusionInput) {
  const fuse = (semantic: DialogueMessageCandidate[]) => {
    const lanes = fusionInputOf(retrieval, semantic)
    const messages = fuseMessages({ ...lanes, memory: input.memory })
    return { messages, fillKeys: lanes.fillKeys }
  }
  const { semantic } = input
  if (!semantic) return fuse([])
  try {
    const keywordKeys = new Set(retrieval.messages.map(messageKey))
    const ranker = createSegmentRanker(retrieval.query, retrieval.tokenizer)
    const terms = [...new Set(ranker.terms)]
    const reads = semantic.hits.flatMap(hit => {
      const session = deps.store.session(retrieval.gen, hit.sessionId)
      if (!session || session.isRemoved || session.revision !== hit.revision) return []
      const { segments, segmentCount } = retrieval.messageOf(hit)
      const segment = segments.find(s => s.segment === hit.segment)
      return segment ? [{ hit, segments, segment, segmentCount }] : []
    })
    // 截止时间按补读完成那一刻判，补算命中词不占向量一路的预算。
    if (Date.now() >= semantic.deadline) return fuse([])
    const candidates = reads.map(({ hit, segments, segment, segmentCount }) => {
      const { sessionId, seq, turnSeq, at, speaker } = segment
      let matched: string[] = []
      let segmentMatched: string[] = []
      if (!keywordKeys.has(messageKey(hit))) {
        const matches = ranker.termMatches(segments.map(s => s.text).join(''))
        matched = terms.filter((_, i) => matches[i] !== 'none')
        const selected = segments.length === 1 ? matches : ranker.termMatches(segment.text)
        segmentMatched = terms.filter((_, i) => matches[i] !== 'none' && selected[i] !== 'none')
      }
      return { sessionId, seq, turnSeq, at, speaker, tier: 'partial' as const, matched, matchedTermCount: matched.length, score: 0,
        segments: [{ ...segment, matched: segmentMatched }], segmentCount }
    })
    return fuse(candidates)
  } catch {
    // 向量命中补读或融合失败，仍用已算好的关键词候选装填。
  }
  return fuse([])
}

/** 按消息融合、一次取邻居，再分窗装填；取邻居失败只舍弃邻居。 */
export async function finishDialogue(retrieval: DialogueRetrieval, deps: DialogueSearchDeps, input: DialogueFusionInput = {}): Promise<FinishedDialogue> {
  const related = input.related ?? new Map<string, RelatedMemory>()
  const { messages, fillKeys } = fusedOrder(retrieval, deps, input)
  const pure = new Map(messages.filter(m => m.isPureSemantic).map(m => [messageKey(m), m]))
  const hasKeywords = messages.length > pure.size
  let neighbors: ReturnType<DialogueSearchDeps['store']['neighborsOf']> = new Map()
  try {
    neighbors = deps.store.neighborsOf(retrieval.gen, messages.map(({ sessionId, seq }) => ({ sessionId, seq })), { excludeMessages: retrieval.contextFilter.excludeMessages })
  } catch { /* 邻居不可读时仍给出命中消息。 */ }
  // 命中段和邻居里本会话给过全文的：在分窗之前筛掉，不进窗口、不占名额
  const wasGiven = input.wasGiven ?? (() => false)
  const alreadyGiven = new Set([...messages.flatMap(message => message.segments), ...[...neighbors.values()].flatMap(n => [n.before, n.after])]
    .flatMap(segment => segment !== undefined && wasGiven(segment) ? [segmentKey(segment)] : []))
  const isFill = (message: FusedDialogueMessage) => fillKeys.has(messageKey(message))
  const fill = buildWindows({ messages: messages.filter(message => !isFill(message)), fillMessages: messages.filter(isFill), neighbors, budgetTokens: dialogueBudgetOf(deps.budget?.()),
    attachedTurns: input.attached ?? new Set(), given: input.given ?? new Set(), alreadyGiven,
    costOf: segment => isSameAsRelated(segment, related) ? 0 : estimateTokens(segment.text), maxWindows: DIALOGUE_MAX_WINDOWS,
    ...(input.mergeLimit === undefined ? {} : { mergeLimit: input.mergeLimit }) })
  const titles = new Map(await Promise.all([...new Set(fill.windows.map(window => window.sessionId))].map(async id => [id, await deps.host.sessionTitleOf(id)] as const)))
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], windows: [], merged: [] }
  const reassemble: DialogueRefit['reassemble'] = (keep, isShownInFull, shownQuotes, hasQuoteInFull) => {
    const trimmed = trimWindows(fill, keep)
    const finalRelated = new Map([...related].map(([turn, memory]) => [turn, memory.memory === undefined ? memory : {
      label: memory.label, content: isShownInFull(memory.memory) ? memory.memory.content : undefined,
    }]))
    const windows = trimmed.windows.map(window => ({ ...window, title: titles.get(window.sessionId), messages: window.messages.map(message => ({
      ...message,
      relatedMemory: finalRelated.get(quoteTurnKey(message.sessionId, message.turnSeq))?.label,
      segments: message.segments.map(segment => ({ ...segment, text: isSameAsRelated(segment, finalRelated) ? SAME_AS_MEMORY_NOTE : segment.text })),
    })) }))
    // 说明只看全中那批（补位消息之外的）：补位消息被记忆抬到最前、或全中那批一条没给出时，说明和不补位时一样
    const hits = windows.flatMap(window => window.messages.filter(message => message.isHit)).filter(message => !fill.fillKeys.has(messageKey(message)))
    const mergedHits = trimmed.attachedHits.filter(segment => shownQuotes.has(segmentKey(segment)))
    const shown = [...hits, ...mergedHits]
    const first = shown.filter(m => !pure.has(messageKey(m))).sort((a, b) => a.rank - b.rank)[0]
    const notes = [...retrieval.notes]
    const canRetry = input.canRetry?.() !== false
    const { relaxation, tokenizer, query } = retrieval
    const terms = [...new Set(dialogueTerms(query, tokenizer))]
    if (first !== undefined) {
      // 向量或记忆可能把子串命中排到整词命中之前，说明按给出的消息里关键词名次最前的一条判。
      const keywordRank = new Map(retrieval.messages.map((message, i) => [messageKey(message), i]))
      const lead = shown.filter(m => keywordRank.has(messageKey(m))).sort((a, b) => keywordRank.get(messageKey(a))! - keywordRank.get(messageKey(b))!)[0]
      if (!relaxation.isRelaxed && lead?.tier === 'substring') notes.push(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
      if (relaxation.isRelaxed && messages.length > 0) {
        const weak = judgeTopHit(groupQueryTerms(query, terms, text => dialogueTerms(text, tokenizer)), terms, terms.map(term => first.originalMatched.includes(term))).weak
        notes.push(!weak ? DIALOGUE_OR_FALLBACK_NOTE : canRetry ? DIALOGUE_LOW_COVERAGE_NOTE : DIALOGUE_LOW_COVERAGE)
      }
    }
    // 找到过候选、补读后一路不剩：库里有过命中，不下「没有」的结论；全中那批最终一条原话都没给出（独立的和附在记忆下面的）时说明原因
    if (retrieval.isRereadEmpty) {
      if (hits.every(m => pure.has(messageKey(m))) && !hasQuoteInFull) notes.push(DIALOGUE_REREAD_EMPTY_NOTE)
    } else if (!hasKeywords && retrieval.isComplete) {
      notes.push(pure.size ? '按查询词没有找到原话。' : DIALOGUE_NO_HIT)
    }
    const semanticRefs: string[] = []
    const outsideRefs: string[] = []
    for (const hit of shown) {
      const message = pure.get(messageKey(hit))
      if (message) (message.matched.length ? outsideRefs : semanticRefs).push(formatMessageRef(hit))
    }
    if (semanticRefs.length) notes.push(`这几条按意思相近（向量近似）找到，没有命中查询词（${semanticRefs.join('、')}）。`)
    if (outsideRefs.length) notes.push(`这几条按意思相近（向量近似）找到，按查询词没有排进候选（${outsideRefs.join('、')}）。`)
    if (relaxation.counts && (retrieval.isComplete || hasKeywords) && (relaxation.isRelaxed || !hasKeywords)) {
      const termNote = dialogueTermHitNote(terms.map((label, i) => ({ label, count: relaxation.counts!.terms[i]! })), relaxation.commonTerms, retrieval.includesCurrent)
      if (termNote) notes.push(termNote)
    }
    const shownMessages = new Set([...trimmed.units, ...mergedHits].map(segment => JSON.stringify([segment.sessionId, segment.seq])))
    const droppedMerged = new Set(trimmed.attachedHits.filter(segment => !shownMessages.has(JSON.stringify([segment.sessionId, segment.seq]))).map(segment => JSON.stringify([segment.sessionId, segment.seq])))
    // 附原话最终没显示的并入消息，全部命中段本会话都给过全文的：改列进已给过说明，不算没有列出
    const droppedGiven = new Set(messages.filter(message => droppedMerged.has(JSON.stringify([message.sessionId, message.seq])) &&
      message.segments.every(segment => alreadyGiven.has(segmentKey(segment)))).map(message => JSON.stringify([message.sessionId, message.seq])))
    // 这次一段都没给出时没有新登记的段，再搜接不上
    const canContinue = input.canContinue === true && canRetry && (windows.length > 0 || hasQuoteInFull)
    const omitted = omittedNote(trimmed.omitted + [...droppedMerged].filter(key => !trimmed.omittedMerged.has(key) && !droppedGiven.has(key)).length, canContinue)
    const givenKeys = new Set([...trimmed.givenBefore.map(row => JSON.stringify([row.sessionId, row.seq])), ...droppedGiven])
    const givenRefs = messages.filter(message => givenKeys.has(JSON.stringify([message.sessionId, message.seq]))).map(formatMessageRef)
    const givenBefore = givenRefs.length > 0 ? givenBeforeNote(givenRefs) : undefined
    const fullSegments = trimmed.units.filter(unit => unit.isFull && !isSameAsRelated(unit, finalRelated)).map(unit => ({ key: segmentKey(unit), text: unit.text }))
    const hasCutHit = fill.units.slice(keep, fill.units.length - fill.fillUnits).some(unit => unit.isHit)
    return { windows, notes, omitted, givenBefore, fullSegments, canContinue, hasCutHit }
  }
  // 草稿：收尾时按最终的附原话重组，那时才分得出附原话里哪些段从略
  const drafted = new Set([...input.given ?? [], ...fill.merged.map(segmentKey)])
  const initial = reassemble(fill.units.length, memory => [...related.values()].some(r => r.memory === memory && r.content !== undefined), drafted, drafted.size > 0)
  return { kind: 'ready', notes: initial.notes, windows: initial.windows, omitted: initial.omitted, ...(initial.givenBefore === undefined ? {} : { givenBefore: initial.givenBefore }), fill, relaxation: retrieval.relaxation,
    merged: fill.merged, refit: { segments: fill.units.length, fillSegments: fill.fillUnits, fill, reassemble } }
}

/** 只查原话也走消息融合和窗口装填。 */
export async function searchDialogue(args: { query: string }, context: SearchContext, deps: DialogueSearchDeps): Promise<FinishedDialogue> {
  const retrieval = await retrieveDialogue(args, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready') return { ...retrieval, merged: [] }
  return finishDialogue(retrieval, deps)
}
/** 窗口按融合名次排列，紧邻同会话窗口共用标题，间断处明确标记。 */
export function renderDialogueSearch(result: DialogueSearchResult): string {
  const body = result.windows.map((window, i) => {
    const heading = result.windows[i - 1]?.sessionId === window.sessionId ? DIALOGUE_SEGMENT_GAP : dialogueSessionHeading(window.title, window.messages[0]?.at)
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
