import { describe, expect, it } from 'vitest'
import type { SessionsQuery, WithinSessionQuery } from '../../src/capabilities/session-search.ts'
import { createDshDialogueRouting, createDshSessionSearch } from '../../src/hosts/dsh/session-search.ts'
import { FakeSessionSearch, HostSearchError } from '../helpers/session-search-host.ts'

// DSH 上的宿主全文搜索：宿主的搜索服务是替身（宿主边界）

const ctxWith = (service: unknown) => ({ get: (name: string) => (name === 'sessionSearch' ? service : undefined) })

describe('宿主搜索的能力', () => {
  it('可不可用、索引字段、条数上限照宿主报的给，匹配方式和能不能按清单过滤是固定的', () => {
    const host = new FakeSessionSearch()
    host.indexedFields = ['prompt', 'tool-result']
    host.maxLimit = 20
    const expected = { isAvailable: true, indexedFields: ['prompt', 'tool-result'], maxLimit: 20, matching: 'substring', canFilterSessions: true }
    const search = createDshSessionSearch(ctxWith(host))
    expect(search.status()).toStrictEqual(expected)
    host.enabled = false
    expect(search.status()).toStrictEqual({ ...expected, isAvailable: false })
  })

  it('没有搜索服务时不可用；服务后来挂上了，再问就可用', () => {
    let service: FakeSessionSearch | undefined
    const search = createDshSessionSearch({ get: () => service })
    expect(search.status()).toStrictEqual({ isAvailable: false, indexedFields: [], maxLimit: 0, matching: 'substring', canFilterSessions: true })
    service = new FakeSessionSearch()
    expect(search.status().isAvailable).toBe(true)
  })
})

const hostMatch = (seq: number, snippet: string) => ({ field: 'prompt', seq, time: 1000 + seq, snippet, highlights: [{ start: 0, end: 1 }] })
const EMPTY = { kind: 'answered', hits: [], hasMore: false, coverage: { isComplete: true } }

describe('跨会话查询', () => {
  const query = (over: Partial<SessionsQuery> = {}): SessionsQuery =>
    ({ terms: ['缓存'], includeSessionIds: ['a', 'b'], excludeSessionIds: ['c'], fields: ['prompt', 'response'], limit: 10, isContinuation: false, ...over })

  it('按清单、字段、条数发给宿主；分批来的命中按先后收齐，每个会话只留代表命中的五样', async () => {
    const host = new FakeSessionSearch()
    host.frames = [
      { type: 'matches', items: [{ sessionId: 'b', title: '标题', cwd: '/w', createdAt: 1, match: hostMatch(7, '用缓存') }] },
      { type: 'matches', items: [{ sessionId: 'a', createdAt: 2, match: hostMatch(3, '清缓存') }] },
      { type: 'done', hasMore: true, complete: true },
    ]
    const { signal } = new AbortController()
    expect(await createDshSessionSearch(ctxWith(host)).searchSessions(query({ signal }))).toStrictEqual({
      kind: 'answered',
      hits: [
        { sessionId: 'b', field: 'prompt', seq: 7, time: 1007, snippet: '用缓存' },
        { sessionId: 'a', field: 'prompt', seq: 3, time: 1003, snippet: '清缓存' },
      ],
      hasMore: true,
      coverage: { isComplete: true },
    })
    expect(host.requests).toHaveLength(1)
    expect(host.requests[0]!.query).toStrictEqual({ query: '"缓存"', includeSessionIds: ['a', 'b'], excludeSessionIds: ['c'], fields: ['prompt', 'response'], limit: 10 })
    expect(host.requests[0]!.options!.signal).toBe(signal)
  })

  it.each([
    ['正在建索引，带会话数', { state: 'indexing', counts: { indexed: 3, total: 9 } }],
    ['正在建索引，不带会话数', { state: 'indexing' }],
    ['有会话读不出', { state: 'failed', counts: { indexed: 8, total: 9 } }],
    ['没给原因', undefined],
  ] as const)('索引没覆盖全：%s，照宿主说的给', async (_label, progress) => {
    const host = new FakeSessionSearch()
    host.frames = [{ type: 'done', hasMore: false, complete: false, ...progress && { progress } }]
    expect(await createDshSessionSearch(ctxWith(host)).searchSessions(query()))
      .toStrictEqual({ ...EMPTY, coverage: { isComplete: false, ...progress && { progress } } })
  })

  it('每个词各自用双引号包起来：带空格的还是一个词，词里的双引号去掉，去掉后空了的词不发', async () => {
    const host = new FakeSessionSearch()
    await createDshSessionSearch(ctxWith(host)).searchSessions(query({ terms: ['npm run build', '说"不"', '""', ' ', 'v1'] }))
    expect(host.requests[0]!.query.query).toBe('"npm run build" "说不" "v1"')
  })

  it.each([
    ['一个词都没有', { terms: [] }],
    ['词去掉双引号后全空了', { terms: ['', '"', ' '] }],
    ['放行清单是空的', { includeSessionIds: [] }],
  ])('%s：不查，答没有命中、覆盖全', async (_label, over) => {
    const host = new FakeSessionSearch()
    expect(await createDshSessionSearch(ctxWith(host)).searchSessions(query(over))).toStrictEqual(EMPTY)
    expect(host.requests).toEqual([])
  })

  it('要的条数超过宿主上限时按上限取', async () => {
    const host = new FakeSessionSearch()
    host.maxLimit = 20
    await createDshSessionSearch(ctxWith(host)).searchSessions(query({ limit: 100 }))
    expect(host.requests[0]!.query.limit).toBe(20)
  })

  it('同一次检索的后续查询告诉宿主，第一次不标', async () => {
    const host = new FakeSessionSearch()
    const search = createDshSessionSearch(ctxWith(host))
    await search.searchSessions(query())
    await search.searchSessions(query({ isContinuation: true }))
    expect(host.requests.map(request => request.options!.continuation)).toEqual([false, true])
  })

  it('自己取消的：答已取消，已收到的命中不给', async () => {
    const host = new FakeSessionSearch()
    const controller = new AbortController()
    host.frames = [{ type: 'matches', items: [{ sessionId: 'a', createdAt: 1, match: hostMatch(1, '缓存') }] }, { type: 'done', hasMore: false, complete: true }]
    host.error = new HostSearchError('SESSION_SEARCH_ABORTED')
    host.onRequest = () => { controller.abort() }
    expect(await createDshSessionSearch(ctxWith(host)).searchSessions(query({ signal: controller.signal }))).toStrictEqual({ kind: 'aborted' })
  })

  it.each([
    ['不是自己取消的，宿主却报已取消', 'SESSION_SEARCH_ABORTED', false],
    ['索引坏了', 'SESSION_SEARCH_INDEX_FAILED', false],
    ['取消的同时索引坏了', 'SESSION_SEARCH_INDEX_FAILED', true],
  ])('%s：错误原样抛出', async (_label, code, isAborted) => {
    const host = new FakeSessionSearch()
    host.error = new HostSearchError(code)
    const controller = new AbortController()
    host.onRequest = () => { if (isAborted) controller.abort() }
    await expect(createDshSessionSearch(ctxWith(host)).searchSessions(query({ signal: controller.signal }))).rejects.toBe(host.error)
  })

  it('没有搜索服务时抛错', async () => {
    await expect(createDshSessionSearch(ctxWith(undefined)).searchSessions(query())).rejects.toThrow('宿主没有会话搜索服务')
  })

  it('宿主不收的请求（词里带 NUL、字段清单是空的、条数不是整数）：宿主的错误原样抛出', async () => {
    const search = createDshSessionSearch(ctxWith(new FakeSessionSearch()))
    await expect(search.searchSessions(query({ terms: ['a\0b'] }))).rejects.toMatchObject({ code: 'SESSION_SEARCH_INVALID_QUERY' })
    await expect(search.searchSessions(query({ fields: [] }))).rejects.toMatchObject({ code: 'SESSION_SEARCH_INVALID_FILTER' })
    await expect(search.searchSessions(query({ limit: 1.5 }))).rejects.toMatchObject({ code: 'SESSION_SEARCH_INVALID_LIMIT' })
  })
})

describe('在一个会话里查', () => {
  const query = (over: Partial<WithinSessionQuery> = {}): WithinSessionQuery =>
    ({ sessionId: 'a', terms: ['npm run', '缓存'], fields: ['prompt'], limit: 20, ...over })

  it('按会话、字段、序号范围、条数发给宿主；给回多处命中，按宿主的先后', async () => {
    const host = new FakeSessionSearch()
    host.within = { items: [hostMatch(9, '九'), hostMatch(4, '四')], hasMore: true, complete: false }
    const { signal } = new AbortController()
    expect(await createDshSessionSearch(ctxWith(host)).searchWithin(query({ seqRange: { from: 2, to: 30 }, signal }))).toStrictEqual({
      kind: 'answered',
      matches: [{ field: 'prompt', seq: 9, time: 1009, snippet: '九' }, { field: 'prompt', seq: 4, time: 1004, snippet: '四' }],
      hasMore: true,
      isComplete: false,
    })
    expect(host.requests).toHaveLength(1)
    expect(host.requests[0]!.query).toStrictEqual({ sessionId: 'a', query: '"npm run" "缓存"', fields: ['prompt'], seq: { from: 2, to: 30 }, limit: 20 })
    expect(host.requests[0]!.options!.signal).toBe(signal)
  })

  it('要的条数超过宿主上限时按上限取', async () => {
    const host = new FakeSessionSearch()
    host.maxLimit = 5
    await createDshSessionSearch(ctxWith(host)).searchWithin(query())
    expect(host.requests[0]!.query.limit).toBe(5)
  })

  it('词全空了：不查，答没有命中、查全了', async () => {
    const host = new FakeSessionSearch()
    expect(await createDshSessionSearch(ctxWith(host)).searchWithin(query({ terms: ['""'] })))
      .toStrictEqual({ kind: 'answered', matches: [], hasMore: false, isComplete: true })
    expect(host.requests).toEqual([])
  })

  it('宿主存储里没有这个会话：答没查成，不抛错', async () => {
    const host = new FakeSessionSearch()
    host.error = new HostSearchError('SESSION_SEARCH_SESSION_NOT_FOUND')
    expect(await createDshSessionSearch(ctxWith(host)).searchWithin(query())).toStrictEqual({ kind: 'session-missing' })
  })

  it('自己取消的：答已取消', async () => {
    const host = new FakeSessionSearch()
    expect(await createDshSessionSearch(ctxWith(host)).searchWithin(query({ signal: AbortSignal.abort() }))).toStrictEqual({ kind: 'aborted' })
  })

  it.each(['SESSION_SEARCH_ABORTED', 'SESSION_SEARCH_SOURCE_UNAVAILABLE'])('不是自己取消的 %s：错误原样抛出', async (code) => {
    const host = new FakeSessionSearch()
    host.error = new HostSearchError(code)
    await expect(createDshSessionSearch(ctxWith(host)).searchWithin(query())).rejects.toBe(host.error)
  })

  it('宿主不收的请求（会话标识是空白、序号范围是负数）：宿主的错误原样抛出', async () => {
    const search = createDshSessionSearch(ctxWith(new FakeSessionSearch()))
    await expect(search.searchWithin(query({ sessionId: ' ' }))).rejects.toMatchObject({ code: 'SESSION_SEARCH_INVALID_FILTER' })
    await expect(search.searchWithin(query({ seqRange: { from: -1 } }))).rejects.toMatchObject({ code: 'SESSION_SEARCH_INVALID_FILTER' })
  })
})

describe('原话检索走哪条路', () => {
  it('没有搜索服务、服务还没就绪：走自建；就绪后走宿主', () => {
    let service: FakeSessionSearch | undefined
    const routing = createDshDialogueRouting({ get: name => (name === 'sessionSearch' ? service : undefined) })
    expect(routing.current()).toBe('self-built')
    service = new FakeSessionSearch()
    service.enabled = false
    expect(routing.current()).toBe('self-built')
    service.enabled = true
    expect(routing.current()).toBe('host')
  })

  it('走过宿主之后服务关了或撤下了：答宿主不可用，不回到自建；恢复后又可用', () => {
    const host = new FakeSessionSearch()
    let service: FakeSessionSearch | undefined = host
    const routing = createDshDialogueRouting({ get: name => (name === 'sessionSearch' ? service : undefined) })
    expect(routing.current()).toBe('host')
    host.enabled = false
    expect(routing.current()).toBe('host-unavailable')
    service = undefined
    expect(routing.current()).toBe('host-unavailable')
    service = new FakeSessionSearch()
    expect(routing.current()).toBe('host')
  })
})
