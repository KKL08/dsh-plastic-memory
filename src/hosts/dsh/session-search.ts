import type {
  DialogueRouting, SessionSearch, SessionSearchCoverage, SessionSearchField, SessionSearchHit, SessionSearchMatch, SessionSearchStatus, SessionsOutcome, SessionsQuery,
  WithinSessionOutcome, WithinSessionQuery,
} from '../../capabilities/session-search.ts'

interface HostCapabilities { enabled: boolean; indexedFields: readonly SessionSearchField[]; maxLimit: number }
type HostFrame =
  | { type: 'matches'; items: readonly { sessionId: string; match: SessionSearchMatch }[] }
  | { type: 'done'; hasMore: boolean; complete: boolean; progress?: SessionSearchCoverage['progress'] }
interface HostQuery { query: string; fields: readonly SessionSearchField[]; limit: number }

/** 插件用的几个成员（宿主 ctx.sessionSearch 的结构子集）；0.4.0-alpha.2 起才有这个服务。 */
interface HostSearchService {
  capabilities(): HostCapabilities
  stream(
    query: HostQuery & { includeSessionIds: readonly string[]; excludeSessionIds: readonly string[] },
    options: { signal: AbortSignal | undefined; continuation: boolean },
  ): AsyncIterable<HostFrame>
  searchSession(
    query: HostQuery & { sessionId: string; seq: WithinSessionQuery['seqRange'] },
    options: { signal: AbortSignal | undefined },
  ): Promise<{ items: readonly SessionSearchMatch[]; hasMore: boolean; complete: boolean }>
}

type HostContext = { get(name: string): unknown }

const lookup = (ctx: HostContext) => ctx.get('sessionSearch') as HostSearchService | undefined

function requireService(ctx: HostContext): HostSearchService {
  const service = lookup(ctx)
  if (service === undefined) throw new Error('宿主没有会话搜索服务')
  return service
}

/** 宿主把一对双引号里的内容当一个词，没有转义的写法，词里的双引号只能去掉。一个词都没剩时为空串，宿主拒绝空查询。 */
function queryText(terms: readonly string[]): string {
  return terms.map(term => term.replaceAll('"', '').trim()).filter(term => term !== '').map(term => `"${term}"`).join(' ')
}

const matchOf = ({ field, seq, time, snippet }: SessionSearchMatch): SessionSearchMatch => ({ field, seq, time, snippet })

const isHostError = (error: unknown, code: string) => (error as { code?: unknown } | null)?.code === code

/** 自己的 signal 取消引起的错误答成已取消，别的照常抛出。 */
function abortedOrThrow(error: unknown, signal: AbortSignal | undefined): { kind: 'aborted' } {
  if (signal?.aborted && isHostError(error, 'SESSION_SEARCH_ABORTED')) return { kind: 'aborted' }
  throw error
}

/** DSH 上的宿主全文搜索。ctx 只用来现取宿主的搜索服务：它可能比插件晚挂上，也可能中途撤下。 */
export function createDshSessionSearch(ctx: HostContext): SessionSearch {
  return {
    status(): SessionSearchStatus {
      const { enabled, indexedFields, maxLimit } = lookup(ctx)?.capabilities() ?? { enabled: false, indexedFields: [], maxLimit: 0 }
      // 匹配方式和按清单过滤宿主不报，是它固定的行为
      return { isAvailable: enabled, indexedFields, maxLimit, matching: 'substring', canFilterSessions: true }
    },
    async searchSessions({ terms, includeSessionIds, excludeSessionIds, fields, limit, signal, isContinuation }: SessionsQuery): Promise<SessionsOutcome> {
      const query = queryText(terms)
      if (query === '' || includeSessionIds.length === 0) return { kind: 'answered', hits: [], hasMore: false, coverage: { isComplete: true } }
      const service = requireService(ctx)
      const hits: SessionSearchHit[] = []
      // 宿主的 search() 会丢掉结束帧里的 progress，所以自己收 stream()
      const frames = service.stream(
        { query, includeSessionIds, excludeSessionIds, fields, limit: Math.min(limit, service.capabilities().maxLimit) },
        { signal, continuation: isContinuation },
      )
      try {
        for await (const frame of frames) {
          if (frame.type === 'matches') {
            hits.push(...frame.items.map(({ sessionId, match }) => ({ sessionId, ...matchOf(match) })))
            continue
          }
          const { hasMore, complete, progress } = frame
          return { kind: 'answered', hits, hasMore, coverage: { isComplete: complete, ...progress && { progress } } }
        }
      } catch (error) {
        return abortedOrThrow(error, signal)
      }
      throw new Error('宿主的会话搜索没给结束帧')
    },
    async searchWithin({ sessionId, terms, fields, seqRange, limit, signal }: WithinSessionQuery): Promise<WithinSessionOutcome> {
      const query = queryText(terms)
      if (query === '') return { kind: 'answered', matches: [], hasMore: false, isComplete: true }
      const service = requireService(ctx)
      try {
        const { items, hasMore, complete } = await service.searchSession(
          { sessionId, query, fields, seq: seqRange, limit: Math.min(limit, service.capabilities().maxLimit) },
          { signal },
        )
        return { kind: 'answered', matches: items.map(matchOf), hasMore, isComplete: complete }
      } catch (error) {
        if (isHostError(error, 'SESSION_SEARCH_SESSION_NOT_FOUND')) return { kind: 'session-missing' }
        return abortedOrThrow(error, signal)
      }
    },
  }
}

/**
 * DSH 上原话检索走哪条路，每次现查。搜索服务要等会话存储挂上才可用，可能晚于插件启动，所以不在启动时定死。
 * 查到过一次可用就一直走宿主：走宿主时收进来的消息没有自建的全文索引，换回去搜不到。记在返回的对象里，全插件共用一个。
 */
export function createDshDialogueRouting(ctx: HostContext): DialogueRouting {
  let hasBeenAvailable = false
  return {
    current() {
      const isAvailable = lookup(ctx)?.capabilities().enabled === true
      hasBeenAvailable ||= isAvailable
      if (isAvailable) return 'host'
      return hasBeenAvailable ? 'host-unavailable' : 'self-built'
    },
  }
}
