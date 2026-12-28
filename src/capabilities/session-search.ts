/** 宿主能按哪些内容搜：标题、用户的话、助手的回复、思考、工具调用的参数、工具输出。 */
export type SessionSearchField = 'title' | 'prompt' | 'response' | 'thinking' | 'tool-call' | 'tool-result'

/** 宿主搜索的能力。只报能力；索引建没建完看每次查询的结果。 */
export interface SessionSearchStatus {
  isAvailable: boolean
  /** 建了索引的字段；不可用时可能为空。 */
  indexedFields: readonly SessionSearchField[]
  /** 一次查询最多给几条；没有搜索服务时为 0。 */
  maxLimit: number
  /** 怎么算命中。substring：每个词按子串比对，全部词出现在同一段文字里才算。 */
  matching: 'substring'
  /** 能不能按会话清单过滤。 */
  canFilterSessions: boolean
}

/** 会话里的一处命中。节选只用来定候选，给模型的正文另外读。 */
export interface SessionSearchMatch {
  field: SessionSearchField
  /** 命中的那条消息在会话日志里的序号；命中标题时可能为 null。 */
  seq: number | null
  /** 毫秒时间戳。 */
  time: number
  snippet: string
}

/** 跨会话查询命中的一个会话，带一处代表命中；同一个会话的其余命中用 searchWithin 取。 */
export interface SessionSearchHit extends SessionSearchMatch {
  sessionId: string
}

/** 答这次查询时索引覆盖了多少。和 hasMore 是两回事：那个说返回的条数。 */
export interface SessionSearchCoverage {
  /** 全部会话的历史是不是都在索引里。 */
  isComplete: boolean
  /** 没覆盖全的原因，宿主给了才有；counts 是已建索引的会话数和总数，宿主不知道时不带。 */
  progress?: {
    state: 'indexing' | 'settled' | 'failed'
    counts?: { indexed: number; total: number }
  }
}

/** 两种查询共用的条件。 */
interface SessionSearchConditions {
  /** 全部词都要出现在同一段文字里。词可以带空格；词里的双引号会去掉，去掉后空了的词不算。 */
  terms: readonly string[]
  /** 至少一个；宿主没建索引的字段不会有命中。 */
  fields: readonly SessionSearchField[]
  /** 最多要几条，至少 1；超过宿主上限的按上限取。 */
  limit: number
  signal?: AbortSignal
}

export interface SessionsQuery extends SessionSearchConditions {
  /** 放行清单：只在这些会话里搜，空的就什么都不搜。 */
  includeSessionIds: readonly string[]
  excludeSessionIds: readonly string[]
  /** 是不是同一次检索的后续查询；是的话宿主可以不再重新列一遍会话。 */
  isContinuation: boolean
}

export interface WithinSessionQuery extends SessionSearchConditions {
  sessionId: string
  /** 消息序号的范围，两头都含；缺的一头不限。 */
  seqRange?: { from?: number; to?: number }
}

/** answered：查成了；aborted：调用方自己的 signal 取消了，已收到的命中不给。 */
export type SessionsOutcome =
  | { kind: 'answered'; hits: SessionSearchHit[]; hasMore: boolean; coverage: SessionSearchCoverage }
  | { kind: 'aborted' }

/** isComplete：这个会话的历史是不是都能搜。session-missing：宿主存储里没有这个会话，这次没查成。 */
export type WithinSessionOutcome =
  | { kind: 'answered'; matches: SessionSearchMatch[]; hasMore: boolean; isComplete: boolean }
  | { kind: 'session-missing' }
  | { kind: 'aborted' }

/**
 * 宿主全文搜索：命中按宿主给的先后排，只承诺名次。
 * 一个词都没有、放行清单为空时不查，直接答没有命中、覆盖全。宿主没有搜索服务或查询出错时照常抛出，由调用方按这一路这次不可用处理。
 */
export interface SessionSearch {
  status(): SessionSearchStatus
  /** 跨会话查，每个会话一处代表命中。 */
  searchSessions(query: SessionsQuery): Promise<SessionsOutcome>
  /** 在一个会话里查，给多处命中。 */
  searchWithin(query: WithinSessionQuery): Promise<WithinSessionOutcome>
}

/** 原话检索此刻走哪条路：插件自建的、宿主的、宿主的但当前不可用。 */
export type DialogueRoute = 'self-built' | 'host' | 'host-unavailable'

/** 原话走哪条路的判定，每次用之前都现问。答过一次 host 之后不再答 self-built。 */
export interface DialogueRouting {
  current(): DialogueRoute
}
