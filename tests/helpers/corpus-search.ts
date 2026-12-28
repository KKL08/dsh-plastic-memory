import type { SessionSearch, SessionSearchCoverage, SessionSearchField, SessionsQuery, WithinSessionQuery } from '../../src/capabilities/session-search.ts'

/** 宿主索引里的一条消息。 */
export interface CorpusMessage { sessionId: string; seq: number; text: string; field?: SessionSearchField }

/** 假的宿主全文搜索能力：在给的几条消息里找全部词都在的，先后就是相关度的先后。 */
export class CorpusSearch implements SessionSearch {
  indexedFields: SessionSearchField[] = ['title', 'prompt', 'response', 'thinking', 'tool-call']
  /** 一次查询最多给几条。 */
  maxLimit = 100
  /** 每次查询搜了哪些字段。 */
  readonly askedFields: (readonly SessionSearchField[])[] = []
  /** 收到的单会话查询。 */
  readonly within: WithinSessionQuery[] = []
  /** 跨会话查询报的覆盖情况。 */
  coverage: SessionSearchCoverage = { isComplete: true }
  /** 历史没法全搜的会话。 */
  readonly partial = new Set<string>()
  /** 宿主没按放行清单过滤。 */
  ignoresAllowList = false
  /** 收下查询之后、给结果之前发生的事。 */
  beforeAnswer: () => void = () => {}
  private readonly corpus: readonly CorpusMessage[]

  constructor(corpus: readonly CorpusMessage[]) {
    this.corpus = corpus
  }

  status() {
    return { isAvailable: true, indexedFields: this.indexedFields, maxLimit: this.maxLimit, matching: 'substring' as const, canFilterSessions: true }
  }

  async searchSessions(query: SessionsQuery) {
    const allowed = (id: string) => this.ignoresAllowList || (query.includeSessionIds.includes(id) && !query.excludeSessionIds.includes(id))
    const found = this.find(query).filter(m => allowed(m.sessionId))
    const hits = found.filter((m, i) => found.findIndex(other => other.sessionId === m.sessionId) === i)
    return { kind: 'answered' as const, hits: hits.slice(0, query.limit), hasMore: hits.length > query.limit, coverage: this.coverage }
  }

  async searchWithin(query: WithinSessionQuery) {
    this.within.push(query)
    const { from = 0, to = Infinity } = query.seqRange ?? {}
    const matches = this.find(query).filter(m => m.sessionId === query.sessionId && m.seq >= from && m.seq <= to)
    return { kind: 'answered' as const, matches: matches.slice(0, query.limit), hasMore: matches.length > query.limit, isComplete: !this.partial.has(query.sessionId) }
  }

  private find({ terms, fields }: SessionsQuery | WithinSessionQuery) {
    this.askedFields.push(fields)
    this.beforeAnswer()
    return this.corpus.map(({ field = 'prompt', ...m }) => ({ ...m, field, time: m.seq, snippet: m.text }))
      .filter(m => fields.includes(m.field) && terms.every(term => m.text.toLowerCase().includes(term.toLowerCase())))
  }
}
