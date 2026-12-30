import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDshSessionSearch } from '../../src/hosts/dsh/session-search.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { queryHostHits, type HostHitsQuery, type HostHitVerdict } from '../../src/search/host-dialogue-hits.ts'
import { FakeSessionSearch, HostSearchError } from '../helpers/session-search-host.ts'

// 用宿主搜索取原话候选：宿主的搜索服务是替身（宿主边界），分词器用真的

const fold = (text: string) => text.normalize('NFKC').toLowerCase()
const termsIn = (query: unknown) => [...String(query).matchAll(/"([^"]*)"/g)].map(m => m[1]!)

type Corpus = Record<string, { seq: number; text: string }[]>
type HostRequest = { method: 'stream' | 'searchSession'; sessionId?: string; terms: string[] }

/** 按语料现算命中的宿主：全部词同在一条消息里才算，会话和消息的先后就是相关度的先后。 */
class CorpusHost extends FakeSessionSearch {
  /** 会话不在宿主存储里。 */
  missing = new Set<string>()
  /** 历史没法全搜的会话。 */
  partial = new Set<string>()
  /** 跨会话查询的结束帧里另外带的东西，按第几次跨会话查询给。 */
  coverage: (nth: number) => { complete: boolean; progress?: { state: string; counts?: { indexed: number; total: number } } } = () => ({ complete: true })
  /** 一直不给结果、等到取消的请求。 */
  hangs: (request: HostRequest) => boolean = () => false
  cancelled: HostRequest[] = []

  constructor(corpus: Corpus) {
    super()
    this.onRequest = () => {
      const { method, query } = this.requests.at(-1)!
      const limit = query.limit as number
      const terms = termsIn(query.query).map(fold)
      const { from = 0, to = Infinity } = (query.seq ?? {}) as { from?: number; to?: number }
      const matchesOf = (sessionId: string) => (corpus[sessionId] ?? []).filter(m => m.seq >= from && m.seq <= to && terms.every(t => fold(m.text).includes(t)))
        .map(m => ({ field: 'prompt', seq: m.seq, time: m.seq, snippet: m.text, highlights: [] }))
      if (method === 'searchSession') {
        const id = query.sessionId as string
        this.error = this.missing.has(id) ? new HostSearchError('SESSION_SEARCH_SESSION_NOT_FOUND') : undefined
        const items = matchesOf(id)
        this.within = { items: items.slice(0, limit), hasMore: items.length > limit, complete: !this.partial.has(id) }
        return
      }
      this.error = undefined
      const excluded = query.excludeSessionIds as string[]
      const items = (query.includeSessionIds as string[]).filter(id => !excluded.includes(id)).flatMap(id => {
        const [match] = matchesOf(id)
        return match ? [{ sessionId: id, createdAt: 0, match }] : []
      })
      this.frames = [
        { type: 'matches', items: items.slice(0, limit) },
        { type: 'done', hasMore: items.length > limit, ...this.coverage(this.across.length) },
      ]
    }
  }

  /** 收到的跨会话查询，每次查的词。 */
  get across(): string[][] {
    return this.requests.filter(r => r.method === 'stream').map(r => termsIn(r.query.query))
  }

  /** 收到的单会话查询。 */
  get inside() {
    return this.requests.filter(r => r.method === 'searchSession').map(r => ({ sessionId: r.query.sessionId as string, terms: termsIn(r.query.query), limit: r.query.limit as number, seq: r.query.seq }))
  }

  override async *stream(...args: Parameters<FakeSessionSearch['stream']>) {
    const frames = []
    for await (const frame of super.stream(...args)) frames.push(frame)
    await this.hold({ method: 'stream', terms: termsIn(args[0].query) }, args[1]?.signal)
    yield* frames
  }

  override async searchSession(...args: Parameters<FakeSessionSearch['searchSession']>) {
    const found = await super.searchSession(...args)
    await this.hold({ method: 'searchSession', sessionId: args[0].sessionId, terms: termsIn(args[0].query) }, args[1]?.signal)
    return found
  }

  private async hold(request: HostRequest, signal: AbortSignal | undefined): Promise<void> {
    if (!this.hangs(request)) return
    await new Promise<never>((_, reject) => signal!.addEventListener('abort', () => {
      this.cancelled.push(request)
      reject(new HostSearchError('SESSION_SEARCH_ABORTED'))
    }))
  }
}

const tokenizer = await dialogueTokenizer()

function run(host: FakeSessionSearch, over: Partial<HostHitsQuery> & { sessionIds: string[] }, judge: (hit: { sessionId: string; seq: number }) => HostHitVerdict = () => 'returnable') {
  return queryHostHits(
    { query: '缓存', current: { sessionId: 'now', inContextSeqs: [] }, fields: ['prompt', 'response'], deadline: Date.now() + 60_000, ...over },
    { search: createDshSessionSearch({ get: () => host }), tokenizer, judge },
  )
}

/** n 个会话，每个一条消息。 */
const sessions = (n: number, text: string, prefix = 's'): Corpus => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, [{ seq: 1, text }]]))

describe('把查询拆成发给宿主的词', () => {
  it('汉字用分词出来的词，其余用查询里的写法、去掉两头的标点、转成小写', async () => {
    const host = new CorpusHost({ a: [] })
    const found = await run(host, { sessionIds: ['a'], query: '缓存失效 “getUserName”, src/app.ts。' })
    expect(host.across[0]).toEqual(['缓存', '失效', 'getusername', 'src/app.ts'])
    expect(found.terms).toEqual([
      { term: '缓存', literal: '缓存' }, { term: '失效', literal: '失效' },
      { term: 'get user name', literal: 'getusername' }, { term: 'src app ts', literal: 'src/app.ts' },
    ])
  })

  it('词里有双引号时在引号处断开', async () => {
    const host = new CorpusHost({ a: [] })
    await run(host, { sessionIds: ['a'], query: 'foo"bar' })
    expect(host.across[0]).toEqual(['foo', 'bar'])
  })

  it('只用前 2048 个码点', async () => {
    const host = new CorpusHost({ a: [] })
    await run(host, { sessionIds: ['a'], query: `${'😀'.repeat(2042)} alphabet` })
    expect(host.across).toEqual([['alpha']])
  })

  it('只差大小写、全角半角的写法是同一个词，只查一次，只算一个词', async () => {
    const host = new CorpusHost({ a: [{ seq: 3, text: '用 foo 试过' }] })
    const found = await run(host, { sessionIds: ['a'], query: 'Foo foo ＦＯＯ getUserName getusername' })
    expect(host.across[0]).toEqual(['foo', 'getusername'])
    expect(found.words).toEqual([{ literal: 'foo', sessionCount: 1, isCommon: false }, { literal: 'getusername', sessionCount: 0, isCommon: false }])
    expect(found.terms).toEqual([{ term: 'foo', literal: 'foo' }, { term: 'get user name', literal: 'getusername' }, { term: 'getusername', literal: 'getusername' }])
  })

  it('几个检索项是同一个词时只查一次，只算一个词', async () => {
    const host = new CorpusHost({ a: [{ seq: 3, text: '用 fooバー 试过' }] })
    const found = await run(host, { sessionIds: ['a'], query: 'fooバー' })
    expect(host.across).toEqual([['fooバー']])
    expect(found.terms).toEqual([{ term: 'foo', literal: 'fooバー' }, { term: 'バー', literal: 'fooバー' }])
    expect(found.words).toEqual([{ literal: 'fooバー', sessionCount: 1, isCommon: false }])
  })

  it('整句都是标点时不发查询，没有命中、算查全', async () => {
    const host = new CorpusHost(sessions(1, '，。！'))
    expect(await run(host, { sessionIds: ['s0'], query: '，。！？ …' })).toEqual({ terms: [], words: [], hits: [], incomplete: [] })
    expect(host.requests).toEqual([])
  })
})

const merge = (...parts: Corpus[]): Corpus => {
  const out: Corpus = {}
  for (const part of parts) for (const [id, messages] of Object.entries(part)) (out[id] ??= []).push(...messages.map(m => ({ ...m, seq: (out[id]?.length ?? 0) + m.seq })))
  return out
}
/** 会话 from 到 to-1，每个有一条写着 text 的消息。 */
const some = (from: number, to: number, text: string): Corpus => Object.fromEntries(Array.from({ length: to - from }, (_, i) => [`s${from + i}`, [{ seq: 1, text }]]))
const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`)
const seqsOf = (found: { hits: { sessionId: string; seq: number }[] }, sessionId: string) => found.hits.filter(h => h.sessionId === sessionId).map(h => h.seq)

describe('取候选', () => {
  it('一个词：跨会话查一次，再对交回的前 10 个会话各查一次；没进前 10 的会话留代表命中', async () => {
    const host = new CorpusHost(merge(sessions(12, '缓存失败'), sessions(12, '再说缓存')))
    const found = await run(host, { sessionIds: ids(12) })
    expect(host.across).toEqual([['缓存']])
    expect(host.inside.map(q => q.sessionId)).toEqual(ids(10))
    expect(host.inside.every(q => q.limit === 20)).toBe(true)
    expect(seqsOf(found, 's0')).toEqual([1, 2])
    expect(seqsOf(found, 's11')).toEqual([1])
    expect(found.hits[0]).toEqual({ sessionId: 's0', seq: 1, field: 'prompt', words: ['缓存'] })
    expect(found.words).toEqual([{ literal: '缓存', sessionCount: 12, isCommon: true }])
  })

  it('几个词、全中的不到 100 条：再逐词各查一次，命中记着是哪些词', async () => {
    const host = new CorpusHost({ a: [{ seq: 1, text: 'redis 缓存' }, { seq: 2, text: '只有缓存' }], b: [{ seq: 5, text: '只有 redis' }], c: [], d: [], e: [], f: [], g: [], h: [], i: [] })
    const found = await run(host, { sessionIds: [...'abcdefghi'], query: 'redis 缓存' })
    expect(host.across).toEqual([['redis', '缓存'], ['redis'], ['缓存']])
    expect(found.hits).toEqual([
      { sessionId: 'a', seq: 1, field: 'prompt', words: ['redis', '缓存'] },
      { sessionId: 'b', seq: 5, field: 'prompt', words: ['redis'] },
      { sessionId: 'a', seq: 2, field: 'prompt', words: ['缓存'] },
    ])
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: 2, isCommon: false }, { literal: '缓存', sessionCount: 1, isCommon: false }])
  })

  it('几个词、全中够 100 条：不逐词查，各词的会话数留空', async () => {
    const host = new CorpusHost(sessions(100, 'redis 缓存'))
    const found = await run(host, { sessionIds: ids(100), query: 'redis 缓存' })
    expect(host.across).toEqual([['redis', '缓存']])
    expect(found.hits).toHaveLength(100)
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: undefined, isCommon: false }, { literal: '缓存', sessionCount: undefined, isCommon: false }])
  })

  it('一个词、全中够 100 条：会话数是那次查询的会话数', async () => {
    const found = await run(new CorpusHost(sessions(100, '缓存')), { sessionIds: ids(100) })
    expect(found.words).toEqual([{ literal: '缓存', sessionCount: 100, isCommon: true }])
  })

  it('全中的只数可以返回的：被丢掉的不算进 100 条', async () => {
    const host = new CorpusHost(sessions(100, 'redis 缓存'))
    await run(host, { sessionIds: ids(100), query: 'redis 缓存' }, hit => hit.sessionId === 's50' ? 'dropped' : 'returnable')
    expect(host.across).toHaveLength(3)
  })

  it('命中少见的词的会话排在前面，只对得分最高的 10 个会话再取', async () => {
    const host = new CorpusHost(merge(some(0, 12, '缓存'), some(12, 13, 'redis')))
    await run(host, { sessionIds: ids(60), query: '缓存 redis' })
    expect(host.inside.map(q => q.sessionId)).toEqual(['s12', ...ids(9)])
  })

  it('会话按命中的各词得分之和排：中两个词的在前，中少见词的在中常见词的前面', async () => {
    const host = new CorpusHost(merge(some(0, 10, '缓存'), some(10, 11, '缓存 redis'), some(11, 12, '回滚')))
    await run(host, { sessionIds: ids(60), query: 'redis 缓存 回滚' })
    expect([...new Set(host.inside.map(q => q.sessionId))]).toEqual(['s10', 's11', ...ids(8)])
  })

  it('代表命中不能返回的会话，逐词查之后仍进去取它别处的命中', async () => {
    const host = new CorpusHost({ a: [{ seq: 1, text: 'redis' }, { seq: 2, text: '又说 redis' }] })
    const found = await run(host, { sessionIds: ['a'], query: 'redis 缓存' }, ({ seq }) => seq === 1 ? 'dropped' : 'returnable')
    expect(seqsOf(found, 'a')).toEqual([2])
  })

  it('词的会话数按宿主交回的全部会话算，代表命中不能返回的也算', async () => {
    const found = await run(new CorpusHost(some(0, 5, 'redis')), { sessionIds: ids(9), query: 'redis 缓存' }, ({ sessionId }) => sessionId === 's0' ? 'returnable' : 'dropped')
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: 5, isCommon: true }, { literal: '缓存', sessionCount: 0, isCommon: false }])
  })

  it('第二次起的跨会话查询都标成后续查询', async () => {
    const host = new CorpusHost(sessions(3, 'redis'))
    await run(host, { sessionIds: ids(3), query: 'redis 缓存' })
    expect(host.requests.filter(r => r.method === 'stream').map(r => r.options?.continuation)).toEqual([false, true, true])
  })
})

const NINE = 'alpha bravo charlie delta echo foxtrot golf hotel india'.split(' ')
/** 各词在会话里再取时查过的词。 */
const drilled = (host: CorpusHost) => new Set(host.inside.flatMap(q => q.terms))

describe('常见词', () => {
  it('超过 8 个词、放行 30 个会话：命中 15 个会话的词不参与挑会话，命中 14 个的参与', async () => {
    const host = new CorpusHost(merge(some(0, 15, 'alpha'), some(15, 29, 'bravo')))
    const found = await run(host, { sessionIds: ids(30), query: NINE.join(' ') })
    expect(host.inside.map(q => q.sessionId)).toEqual(ids(25).slice(15))
    expect(drilled(host)).toEqual(new Set(['bravo']))
    expect(new Set(found.hits.map(h => h.sessionId))).toEqual(new Set(ids(29).slice(15)))
    expect(found.words.slice(0, 3)).toEqual([{ literal: 'alpha', sessionCount: 15, isCommon: true }, { literal: 'bravo', sessionCount: 14, isCommon: false }, { literal: 'charlie', sessionCount: 0, isCommon: false }])
  })

  it('全部词都常见时一个不剔', async () => {
    const host = new CorpusHost(merge(...NINE.map(word => some(0, 15, word))))
    const found = await run(host, { sessionIds: ids(30), query: NINE.join(' ') })
    expect(found.words.every(w => w.isCommon)).toBe(true)
    expect(drilled(host)).toEqual(new Set(NINE))
  })

  it('8 个词时不剔，常见的照样报', async () => {
    const host = new CorpusHost(merge(some(0, 15, 'alpha'), some(20, 28, 'bravo')))
    const found = await run(host, { sessionIds: ids(30), query: NINE.slice(0, 8).join(' ') })
    expect(drilled(host)).toEqual(new Set(['alpha', 'bravo']))
    expect(found.words[0]).toEqual({ literal: 'alpha', sessionCount: 15, isCommon: true })
  })

  it('放行 3 个会话、一个词没有命中、其余都常见：一个不剔，挑得出会话', async () => {
    const host = new CorpusHost(merge(...NINE.slice(1).map(word => some(0, 2, word))))
    const found = await run(host, { sessionIds: ids(3), query: NINE.join(' ') })
    expect(found.words.map(w => w.isCommon)).toEqual([false, ...NINE.slice(1).map(() => true)])
    expect(new Set(host.inside.map(q => q.sessionId))).toEqual(new Set(['s0', 's1']))
  })

  it('只命中 1 个会话的词不算常见，放行的会话再少也一样', async () => {
    const found = await run(new CorpusHost(some(0, 1, '缓存')), { sessionIds: ids(3) })
    expect(found.words).toEqual([{ literal: '缓存', sessionCount: 1, isCommon: false }])
  })

  it('放行 6 个会话：两个会话里出现过的词不算常见，三个的算', async () => {
    const found = await run(new CorpusHost(merge(some(0, 2, 'redis'), some(2, 5, '缓存'))), { sessionIds: ids(6), query: 'redis 缓存' })
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: 2, isCommon: false }, { literal: '缓存', sessionCount: 3, isCommon: true }])
  })

  it('没有放行的会话时没有词算常见', async () => {
    const found = await run(new CorpusHost({}), { sessionIds: [], query: 'redis 缓存' })
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: 0, isCommon: false }, { literal: '缓存', sessionCount: 0, isCommon: false }])
  })

  it('放行的会话再多，命中够 100 个会话就算常见', async () => {
    const found = await run(new CorpusHost(some(0, 100, '缓存')), { sessionIds: ids(1000) })
    expect(found.words).toEqual([{ literal: '缓存', sessionCount: 100, isCommon: true }])
  })

  it('单次条数上限是 20：取满 20 个会话、宿主还有更多的词算常见，刚好 20 个的不算', async () => {
    const host = new CorpusHost(merge(some(0, 21, 'redis'), some(30, 50, '缓存')))
    host.maxLimit = 20
    const found = await run(host, { sessionIds: ids(200), query: 'redis 缓存' })
    expect(found.words).toEqual([{ literal: 'redis', sessionCount: 20, isCommon: true }, { literal: '缓存', sessionCount: 20, isCommon: false }])
  })
})

/** 一个会话，序号 1 到 n，每条都含「缓存」。 */
const long = (n: number, id = 'a'): Corpus => ({ [id]: Array.from({ length: n }, (_, i) => ({ seq: i + 1, text: '缓存' })) })
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

describe('每个会话取多处', () => {
  it('取够 20 处可以返回的就停，不加大条数', async () => {
    const host = new CorpusHost(long(50))
    const found = await run(host, { sessionIds: ['a'] })
    expect(host.inside.map(q => q.limit)).toEqual([20])
    expect(seqsOf(found, 'a')).toEqual(span(1, 20))
  })

  it('前 20 处里有不能返回的：加大到单次上限重取一次，去重后补足 20 处', async () => {
    const host = new CorpusHost(long(50))
    const found = await run(host, { sessionIds: ['a'] }, ({ seq }) => seq <= 5 ? 'dropped' : seq <= 8 ? 'not-caught-up' : 'returnable')
    expect(host.inside.map(q => q.limit)).toEqual([20, 100])
    expect(seqsOf(found, 'a')).toEqual(span(9, 28))
    expect(found.incomplete).toEqual(['not-caught-up'])
  })

  it('到了单次上限仍被占满就不再取', async () => {
    const host = new CorpusHost(long(150))
    const found = await run(host, { sessionIds: ['a'] }, ({ seq }) => seq <= 120 ? 'dropped' : 'returnable')
    expect(host.inside.map(q => q.limit)).toEqual([20, 100])
    expect(found.hits).toEqual([])
    expect(found.incomplete).toEqual([])
  })

  it('有不能返回的、宿主已经没有更多：不重取', async () => {
    const host = new CorpusHost(long(10))
    const found = await run(host, { sessionIds: ['a'] }, ({ seq }) => seq <= 5 ? 'dropped' : 'returnable')
    expect(host.inside.map(q => q.limit)).toEqual([20])
    expect(seqsOf(found, 'a')).toEqual(span(6, 10))
  })
})

describe('当前会话', () => {
  const now = (inContextSeqs: number[] | undefined) => ({ sessionId: 'a', inContextSeqs })

  it('仍在上下文里的序号不连续时逐条排除，前面、中间和后面不在上下文里的照常返回', async () => {
    const host = new CorpusHost(long(12))
    const judged: number[] = []
    const found = await run(host, { sessionIds: ['a'], current: now([9, 5, 6]) }, ({ seq }) => {
      judged.push(seq)
      return 'returnable'
    })
    expect(seqsOf(found, 'a').sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 7, 8, 10, 11, 12])
    expect(judged.filter(seq => [5, 6, 9].includes(seq))).toEqual([])
  })

  it('仍在上下文里的命中排在前面、超过单次上限，更早的原话仍取得到', async () => {
    const recent = Array.from({ length: 150 }, (_, i) => ({ seq: 200 + i, text: '缓存' }))
    const host = new CorpusHost({ a: [...recent, { seq: 3, text: '最早说的缓存' }] })
    const found = await run(host, { sessionIds: ['a'], current: now(recent.map(m => m.seq)) })
    expect(seqsOf(found, 'a')).toEqual([3])
  })

  it('更早的原话已经取够 20 处时，不再查后面那一截', async () => {
    const host = new CorpusHost(long(60))
    const found = await run(host, { sessionIds: ['a'], current: now([50, 60]) })
    expect(host.inside.map(q => q.seq)).toEqual([{ to: 49 }])
    expect(seqsOf(found, 'a')).toEqual(span(1, 20))
  })

  /** 当前会话 a 的代表命中是还在上下文里的 9 号，更早的 1 号不在。 */
  const earlier = (text: string): Corpus => ({ a: [{ seq: 9, text }, { seq: 1, text }] })

  it.each([
    ['一个词', '缓存', '缓存'],
    ['几个词、全部词一起查就命中', 'redis 缓存', 'redis 缓存'],
    ['几个词、逐词查才命中', 'redis 缓存', '缓存'],
  ])('没进前 10、代表命中又在上下文里时，更早的原话仍取得到，不占别的会话的名额：%s', async (_, query, text) => {
    const host = new CorpusHost(merge(sessions(11, text), earlier(text)))
    const found = await run(host, { sessionIds: [...ids(11), 'a'], query, current: now([9]) })
    expect(seqsOf(found, 'a')).toEqual([1])
    expect(new Set(host.inside.map(q => q.sessionId))).toEqual(new Set([...ids(10), 'a']))
  })

  it('前 10 个会话的命中都不能返回时，当前会话更早的原话仍取得到', async () => {
    const host = new CorpusHost(merge(sessions(10, '缓存'), earlier('缓存')))
    const found = await run(host, { sessionIds: [...ids(10), 'a'], current: now([9]) }, ({ sessionId }) => sessionId === 'a' ? 'returnable' : 'dropped')
    expect(found.hits.map(h => [h.sessionId, h.seq])).toEqual([['a', 1]])
  })

  it('读不出上下文里有哪些序号时当前会话一条都不返回，别的会话照常', async () => {
    const host = new CorpusHost({ ...long(3), ...long(2, 'b') })
    const found = await run(host, { sessionIds: ['a', 'b'], current: now(undefined) })
    expect(new Set(found.hits.map(h => h.sessionId))).toEqual(new Set(['b']))
    expect(host.requests[0]!.query).toMatchObject({ excludeSessionIds: ['a'] })
    expect(host.inside.map(q => q.sessionId)).toEqual(['b'])
  })

  it('读不出序号时，算常见词的放行会话数不含当前会话', async () => {
    const found = await run(new CorpusHost(some(0, 5, '缓存')), { sessionIds: [...ids(10), 'a'], current: now(undefined) })
    expect(found.words).toEqual([{ literal: '缓存', sessionCount: 5, isCommon: true }])
  })

  it('别的会话里序号相同的消息不受影响', async () => {
    const host = new CorpusHost({ ...long(3), ...long(3, 'b') })
    const found = await run(host, { sessionIds: ['a', 'b'], current: now([1, 2, 3]) })
    expect(seqsOf(found, 'a')).toEqual([])
    expect(seqsOf(found, 'b')).toEqual([1, 2, 3])
  })
})

describe('截止时间', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('到点取消没回来的查询，不再发后面的，已回来的命中都在结果里', async () => {
    const host = new CorpusHost({ a: [{ seq: 1, text: 'redis 缓存' }], b: [{ seq: 2, text: 'redis' }], c: [{ seq: 3, text: '缓存' }] })
    host.hangs = ({ method, terms }) => method === 'stream' && terms.length === 1 && terms[0] === '缓存'
    const running = run(host, { sessionIds: ['a', 'b', 'c'], query: 'redis 缓存', deadline: Date.now() + 500 })
    await vi.advanceTimersByTimeAsync(499)
    expect(host.cancelled).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    const found = await running
    expect(host.cancelled).toEqual([{ method: 'stream', terms: ['缓存'] }])
    expect(host.requests).toHaveLength(4)
    expect(found.hits.map(h => h.sessionId)).toEqual(['a', 'b'])
    expect(found.words[1]).toEqual({ literal: '缓存', sessionCount: undefined, isCommon: false })
    expect(found.incomplete).toEqual(['timed-out'])
  })

  it('单会话查询没回来时留着跨会话查询交回的代表命中', async () => {
    const host = new CorpusHost(long(5))
    host.hangs = ({ method }) => method === 'searchSession'
    const running = run(host, { sessionIds: ['a'], deadline: Date.now() + 500 })
    await vi.advanceTimersByTimeAsync(500)
    const found = await running
    expect(host.cancelled).toEqual([{ method: 'searchSession', sessionId: 'a', terms: ['缓存'] }])
    expect(seqsOf(found, 'a')).toEqual([1])
    expect(found.incomplete).toEqual(['timed-out'])
  })

  it('计时器没来得及跑、时刻已经过了：不再发新的查询', async () => {
    const host = new CorpusHost(long(5))
    const deadline = Date.now() + 500
    host.hangs = () => {
      vi.setSystemTime(deadline)
      return false
    }
    const found = await run(host, { sessionIds: ['a'], deadline })
    expect(host.requests).toHaveLength(1)
    expect(seqsOf(found, 'a')).toEqual([1])
    expect(found.incomplete).toEqual(['timed-out'])
  })

  it('截止前都查完了算查全，不留计时器', async () => {
    const found = await run(new CorpusHost(long(5)), { sessionIds: ['a'] })
    expect(found.incomplete).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('没查全的原因', () => {
  const counts = { indexed: 3, total: 9 }
  const reasons = async (setup: (host: CorpusHost) => void) => {
    const host = new CorpusHost({ a: [{ seq: 1, text: 'redis 缓存' }], b: [{ seq: 1, text: 'redis' }] })
    setup(host)
    return (await run(host, { sessionIds: ['a', 'b'], query: 'redis 缓存' })).incomplete
  }

  it.each([
    ['正在建索引、带计数', { state: 'indexing', counts }],
    ['有会话读不出', { state: 'failed' }],
    ['有会话读不出、带计数', { state: 'failed', counts }],
  ])('宿主索引没建完或读不出：%s', async (_, progress) => {
    expect(await reasons(host => { host.coverage = () => ({ complete: false, progress }) })).toEqual(['index-incomplete'])
  })

  it('几次跨会话查询里只有一次说没建完，也算', async () => {
    expect(await reasons(host => { host.coverage = nth => nth === 3 ? { complete: false, progress: { state: 'indexing', counts } } : { complete: true } })).toEqual(['index-incomplete'])
  })

  it.each([['indexing', ['indexing']], ['settled', []]])('只有不带计数的 %s：不算没建完，还在建的照实交出', async (state, expected) => {
    expect(await reasons(host => { host.coverage = () => ({ complete: false, progress: { state } }) })).toEqual(expected)
  })

  it('会话不在宿主存储里，或这个会话的历史没法全搜：有会话没查成', async () => {
    expect(await reasons(host => { host.missing.add('b') })).toEqual(['session-incomplete'])
    expect(await reasons(host => { host.partial.add('b') })).toEqual(['session-incomplete'])
  })

  it('几种原因同时有时各报一次', async () => {
    const host = new CorpusHost(long(5))
    host.partial.add('a')
    host.coverage = () => ({ complete: false, progress: { state: 'failed' } })
    const found = await run(host, { sessionIds: ['a'] }, ({ seq }) => seq === 1 ? 'returnable' : 'not-caught-up')
    expect(new Set(found.incomplete)).toEqual(new Set(['index-incomplete', 'session-incomplete', 'not-caught-up']))
    expect(found.incomplete).toHaveLength(3)
  })
})
