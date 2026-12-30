import type { DialogueMessageCounts, DialogueMessageHit, DialogueRecordStore, DialogueSearchOptions } from '../storage/dialogue-records.ts'
import { groupQueryTerms, type TermGroup } from './coverage.ts'
import { createMessageRanker, createSegmentRanker, dialogueTerms, type DialogueMessageCandidate, type DialogueQueryCandidate, type DialogueSegment } from './dialogue-rank.ts'
import type { DialogueEvidenceRead } from './dialogue-evidence.ts'
import { DIALOGUE_BM25_WEIGHTS, type DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { HostIncompleteReason } from './host-dialogue-hits.ts'
import { identityOf, messageKey, type MessageIdentity } from './message-identity.ts'

/** 一次检索的上下文快照；SQL 排除和内存过滤使用同一组消息身份。 */
export interface DialogueContextFilter {
  excludeMessages: DialogueSearchOptions['excludeMessages']
  isInContext(message: MessageIdentity): boolean
}

/**
 * 消息候选：一次检索查出哪些消息、按什么名次。放行、追库、库状态和是否查全的判定、取邻居、分窗、排版都在调用方。
 */
export interface DialogueCandidateProvider {
  /**
   * 备好查询前要等的东西，交回查询。查询拿到的证据读取不能在等待中过期，所以先调它，再开证据读取、调查询。
   */
  prepare(): Promise<DialogueCandidateLookup>
}

/** 查一次候选。读库失败照原样抛；unavailable：等的时候记录库换了代或被删了，这一路这次用不了。 */
export type DialogueCandidateLookup = (input: DialogueCandidateInput) => Promise<DialogueCandidates | { kind: 'unavailable' }>

export interface DialogueCandidateInput {
  query: string
  /** 只在这些放行的会话里查。 */
  sessionIds: string[]
  /** 仍在当前上下文里的消息不参与。 */
  contextFilter: DialogueContextFilter
  /** 带不带工具段。 */
  includeTools: boolean
  /** 这次检索开的那次读取，挑段要读正文。 */
  evidence: DialogueEvidenceRead
  /** 当前会话；读不出它有哪些消息在上下文里时，contextFilter 里没有它。用宿主搜索的一路要，自建的不用。 */
  currentSessionId?: string
  /** 到这个时刻（毫秒时间戳）停止等待宿主或核对关键词，带着已核对的命中返回。 */
  deadline?: number
}

/** 一次查询里原话这一路自己的检索项，只管这一路的匹配。 */
export interface DialogueQueryTerms {
  /** 去重后的检索项，按查询先后。 */
  terms: string[]
  /** 这段文字命中了哪些检索项，按 terms 的先后。 */
  matchedTerms(text: string): string[]
  /** 判首条覆盖了查询的多少时用的分组，下标对着 terms。 */
  termGroups(): TermGroup[]
}

export interface DialogueCandidates extends DialogueQueryTerms {
  /** 按名次排好的候选，各带挑好的段。 */
  messages: DialogueMessageCandidate[]
  /** messages 最后这么多条是补位补进的缺词消息，前面的是首轮查询本身交回的（全中，或没有全中时放宽查到的）。 */
  fillCount: number
  /**
   * 向量找到、不在 messages 里的一条消息，按整条正文（segments 是它的全部段）算不算这一路漏给的命中：算的交回命中项和挑好的含词段，
   * 接在 messages 后面，当作两路都找到；不算的答 undefined。
   * 没有全中消息时才给：宿主一次只给有限个会话，自己的索引只交出排在前面的候选，都可能漏掉含词的消息。
   */
  missedHit?(segments: readonly DialogueSegment[]): Pick<DialogueMessageCandidate, 'matched' | 'segments'> | undefined
  /** 实际查的查询：超过长度上限时是截断后的。 */
  query: string
  /** 首轮查询本身（不含补位）找到过候选，补读之后一条都不剩（期间会话被移出或重收）。 */
  isRereadEmpty: boolean
  relaxation: DialogueRelaxation
  /** 当前会话有多少条命中因为还在上下文里没列出。 */
  excludedInContext: number
  /** excludedInContext 没数全，实际可能更多。 */
  isExcludedAtLeast?: boolean
  /** 分词器降级，只能按基本规则切词。 */
  isTokenizerDegraded: boolean
  /** 这一路自己知道没查全的原因；没给或是空的，就只看对话记录库收没收全。 */
  incomplete?: readonly HostIncompleteReason[]
  /** 要搜工具输出，但宿主没给它建索引，这次没搜。 */
  isToolOutputUnindexed?: boolean
}

function isVisibleSegment(segment: DialogueSegment, includeTools: boolean): boolean {
  return includeTools || segment.speaker !== 'tool'
}

/** 一条消息的可见段和总段数。 */
export type MessageOf = (message: MessageIdentity) => { segments: DialogueSegment[]; segmentCount: number }

/** 读出来的段只留可见的：不带工具段时去掉它们，仍在上下文里的也去掉。 */
export function onlyVisible(read: MessageOf, includeTools: boolean, isInContext: DialogueContextFilter['isInContext']): MessageOf {
  return message => {
    const { segments, segmentCount } = read(message)
    return { segments: segments.filter(s => isVisibleSegment(s, includeTools) && !isInContext(s)), segmentCount }
  }
}

/** 从一次证据读取里取进索引的可见段。 */
export function messageReader(evidence: Pick<DialogueEvidenceRead, 'indexedSegments'>, includeTools: boolean, isInContext: DialogueContextFilter['isInContext']): MessageOf {
  return onlyVisible(evidence.indexedSegments, includeTools, isInContext)
}

/** 查候选用的库方法。 */
export type DialogueCandidateStore = Pick<DialogueRecordStore, 'search' | 'termHits' | 'countMessages' | 'countExcluded'>

/** 放宽时剔除覆盖三成消息的常见词，避免常见单字占满候选。 */
export const COMMON_TERM_RATIO = 0.3
/** 全中查询和放宽查询各取最多这么多条消息。 */
export const DIALOGUE_CANDIDATE_LIMIT = 100
/** 消息命中项数排序的项数上限，由基准定。 */
export const COVERAGE_ORDER_MAX_TERMS = 8
/** 向量找到的消息里有这么多个查询词，才算候选漏给的命中：只有一个词时多半是「用」「做」这类常见词碰巧出现。 */
export const MISSED_HIT_MIN_WORDS = 2
/** 按码点限制原话查询长度，控制计数和全文表达式的大小。 */
export const DIALOGUE_QUERY_MAX_CHARS = 2048
/**
 * 首轮挑段时重新分词的文字量上限（token）。挑段的耗时和文字量成正比，用这个上限控制一次检索在本机挑段的耗时；
 * 到了上限，后面的消息给第 0 段、不丢。它不管送给模型的原话量（那由原话 token 上限和整次输出字数上限管）。
 */
export const DIALOGUE_EVIDENCE_MAX_TOKENS = 100_000

/** 首轮放宽信息供输出说明使用。关键词索引给出各项条数，空查询时省略；旧全文索引全中时也省略。 */
export interface DialogueRelaxation {
  isRelaxed: boolean
  /** 实际参与放宽的检索项，按原查询顺序。 */
  terms: string[]
  /** 没有用于放宽的常见词，不含剔光后加回的那一项。 */
  commonTerms: string[]
  /** 条数顺序对应原查询去重后的检索项；用宿主搜索的一路给不出条数，恒为 undefined。 */
  counts: (DialogueMessageCounts & {
    /** 和 terms 同序，为真时该词只报索引条数的上界。 */
    upperBounds?: boolean[]
  }) | undefined
  /** 给不出条数的一路：一条全中的都没有时，范围内一条都没命中的检索项。 */
  unmatchedTerms?: string[]
  isLimited: boolean
  /** 首轮候选中的缺词消息数。 */
  partialMessages: number
}

type CandidateQuery = Pick<DialogueSearchOptions, 'limit' | 'weights' | 'excludeMessages'> & { sessionIds: readonly string[]; speakers: readonly string[] }
const toCandidate = (hit: DialogueMessageHit, rest: Pick<DialogueQueryCandidate, 'tier' | 'matched' | 'matchedTermCount'>): DialogueQueryCandidate =>
  ({ ...identityOf(hit), turnSeq: hit.turnSeq, at: hit.at, speaker: hit.speaker, score: hit.score, ...rest })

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
function relaxedQuery(store: DialogueCandidateStore, gen: number, terms: string[], expressions: string[], counts: DialogueMessageCounts, opts: CandidateQuery): RelaxedQuery {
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
  query: string, tokenizer: DialogueTokenizer, store: DialogueCandidateStore, gen: number, sessionIds: string[], includeTools: boolean,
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

/** 一次查询的检索项。算命中项的匹配器到第一次用时才建，之后共用。 */
export function queryTermsOf(query: string, tokenizer: DialogueTokenizer): DialogueQueryTerms {
  const terms = [...new Set(dialogueTerms(query, tokenizer))]
  let ranker: ReturnType<typeof createSegmentRanker> | undefined
  return {
    terms,
    matchedTerms: text => {
      ranker ??= createSegmentRanker(query, tokenizer)
      const matches = ranker.termMatches(text)
      return [...new Set(ranker.terms)].filter((_, i) => matches[i] !== 'none')
    },
    termGroups: () => groupQueryTerms(query, terms, text => dialogueTerms(text, tokenizer)),
  }
}

/** 查对话记录库自己的全文索引得出候选。分词器在 prepare 里取好，查询从头到尾同步读库、中途不让出。 */
export function createIndexedCandidates(deps: { store: DialogueCandidateStore; tokenizer(): Promise<DialogueTokenizer> }): { prepare(): Promise<(input: DialogueCandidateInput) => Promise<DialogueCandidates>> } {
  return {
    prepare: async () => {
      const tokenizer = await deps.tokenizer()
      return async ({ query: asked, sessionIds, contextFilter: { excludeMessages, isInContext }, includeTools, evidence }) => {
        const { actualMatch, query, ...ranked } = queryAndRank(asked, tokenizer, deps.store, evidence.gen, sessionIds, includeTools, excludeMessages, messageReader(evidence, includeTools, isInContext), true)
        const excludedInContext = actualMatch !== undefined && excludeMessages !== undefined && sessionIds.includes(excludeMessages.sessionId)
          ? deps.store.countExcluded(evidence.gen, actualMatch, { speakers: includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'], excludeMessages }) : 0
        return { ...ranked, query, excludedInContext, isTokenizerDegraded: tokenizer.degraded, ...queryTermsOf(query, tokenizer) }
      }
    },
  }
}
