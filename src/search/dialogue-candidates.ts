import type { DialogueSearchOptions } from '../storage/dialogue-records.ts'
import { groupQueryTerms, type TermGroup } from './coverage.ts'
import { createSegmentRanker, dialogueTerms, type DialogueMessageCandidate, type DialogueSegment } from './dialogue-rank.ts'
import type { DialogueEvidenceRead } from './dialogue-evidence.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { HostIncompleteReason } from './host-dialogue-hits.ts'
import type { MessageIdentity } from './message-identity.ts'
import type { OutsideMatch, SearchConditions } from './search-conditions.ts'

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
  /** 只要符合时间和说话人的消息；带 role 时不看工具段。 */
  conditions?: SearchConditions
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
  /** 带条件时才给：仍在上下文里的消息有没有含全部检索项的。 */
  hasAllInContext?: boolean
  /** 带条件、范围内确认没有全中时才给：条件之外有没有全中。下不了结论时不给。 */
  outside?: OutsideMatch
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

/** 放宽时剔除覆盖三成消息的常见词，避免常见单字占满候选。 */
export const COMMON_TERM_RATIO = 0.3
/** 带条件时范围可能很小，比例会把两三条就算成常见：范围内少于这么多条的词不剔。 */
export const CONDITIONED_COMMON_MIN = 20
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

/** 首轮放宽信息供输出说明使用。关键词索引给出各项条数，空查询时省略。 */
export interface DialogueRelaxation {
  isRelaxed: boolean
  /** 实际参与放宽的检索项，按原查询顺序。 */
  terms: string[]
  /** 没有用于放宽的常见词，不含剔光后加回的那一项。 */
  commonTerms: string[]
  /** 条数顺序对应原查询去重后的检索项；用宿主搜索的一路给不出条数，恒为 undefined。 */
  counts: {
    total: number
    terms: number[]
    /** 和 terms 同序，为真时该词只报索引条数的上界。 */
    upperBounds?: boolean[]
  } | undefined
  /** 给不出条数的一路：一条全中的都没有时，范围内一条都没命中的检索项。 */
  unmatchedTerms?: string[]
  isLimited: boolean
  /** 首轮候选中的缺词消息数。 */
  partialMessages: number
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
