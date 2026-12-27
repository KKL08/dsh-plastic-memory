/** 宿主搜索服务的错误：调用方按 code 认。 */
export class HostSearchError extends Error {
  readonly code: string
  constructor(code: string) {
    super(code)
    this.code = code
  }
}

interface HostMatch { field: string; seq: number | null; time: number; snippet: string; highlights: unknown[] }
interface HostHit { sessionId: string; title?: string; cwd?: string; createdAt: number; match: HostMatch }
type HostFrame =
  | { type: 'matches'; items: HostHit[] }
  | { type: 'done'; hasMore: boolean; complete: boolean; progress?: { state: string; counts?: { indexed: number; total: number } } }
interface HostRange { from?: number; to?: number }
interface HostRequest { query: string; limit: number; fields?: readonly string[]; seq?: HostRange; time?: HostRange; sessionId?: string }
interface HostOptions { signal?: AbortSignal; continuation?: boolean }

/** 假的宿主搜索服务：带 this 的类，请求的校验照宿主 0.4.0-rc.1 的 query-plan 写；记下收到的请求，回放用例给的结果。 */
export class FakeSessionSearch {
  enabled = true
  indexedFields = ['title', 'prompt', 'response', 'thinking', 'tool-call']
  maxLimit = 100
  /** 收到的请求，按先后。 */
  readonly requests: { method: 'stream' | 'searchSession'; query: Record<string, unknown>; options: HostOptions | undefined }[] = []
  /** 跨会话查询回放的帧。 */
  frames: HostFrame[] = [{ type: 'done', hasMore: false, complete: true }]
  /** 单会话查询回放的结果。 */
  within: { items: HostMatch[]; hasMore: boolean; complete: boolean } = { items: [], hasMore: false, complete: true }
  /** 设了就在给完 matches 帧之后（单会话查询是一开始）抛它。 */
  error: Error | undefined
  /** 宿主收下请求之后、给结果之前发生的事。 */
  onRequest: () => void = () => {}

  capabilities() {
    return { enabled: this.enabled, indexedFields: this.indexedFields, maxLimit: this.maxLimit }
  }

  async *stream(query: HostRequest, options?: HostOptions): AsyncGenerator<HostFrame> {
    this.accept('stream', query, options)
    for (const frame of this.frames) {
      if (frame.type === 'done' && this.error) throw this.error
      yield frame
    }
  }

  /** 和宿主一样只留三项，结束帧里的 progress 不带出来。 */
  async search(query: HostRequest, options?: HostOptions) {
    const items: HostHit[] = []
    for await (const frame of this.stream(query, options)) {
      if (frame.type === 'done') return { items, hasMore: frame.hasMore, complete: frame.complete }
      items.push(...frame.items)
    }
    throw new HostSearchError('SESSION_SEARCH_INDEX_FAILED')
  }

  async searchSession(query: HostRequest & { sessionId: string }, options?: HostOptions) {
    this.accept('searchSession', query, options)
    if (this.error) throw this.error
    return { sessionId: query.sessionId, ...this.within }
  }

  private accept(method: 'stream' | 'searchSession', query: HostRequest, options: HostOptions | undefined): void {
    this.requests.push({ method, query: { ...query }, options })
    if (options?.signal?.aborted) throw new HostSearchError('SESSION_SEARCH_ABORTED')
    if (method === 'searchSession' && (typeof query.sessionId !== 'string' || query.sessionId.trim() === '')) throw new HostSearchError('SESSION_SEARCH_INVALID_FILTER')
    if (query.query.includes('\0') || query.query.trim() === '') throw new HostSearchError('SESSION_SEARCH_INVALID_QUERY')
    if (!Number.isSafeInteger(query.limit) || query.limit < 1 || query.limit > this.maxLimit) throw new HostSearchError('SESSION_SEARCH_INVALID_LIMIT')
    if (query.fields?.length === 0) throw new HostSearchError('SESSION_SEARCH_INVALID_FILTER')
    for (const range of [query.seq, query.time]) {
      for (const edge of [range?.from, range?.to]) {
        if (edge !== undefined && (!Number.isSafeInteger(edge) || edge < 0)) throw new HostSearchError('SESSION_SEARCH_INVALID_FILTER')
      }
    }
    this.onRequest()
  }
}
