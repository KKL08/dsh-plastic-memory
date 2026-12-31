import type { SessionSearch, SessionSearchCoverage, SessionSearchField, SessionSearchMatch, WithinSessionQuery } from '../capabilities/session-search.ts'
import { DIALOGUE_QUERY_MAX_CHARS } from './dialogue-candidates.ts'
import { dialogueTerms } from './dialogue-rank.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import { messageKey } from './message-identity.ts'

/** 一次跨会话查询最多要多少个会话，也是常见词阈值的上限；宿主的单次上限更小时按宿主的要。 */
const HOST_SESSION_LIMIT = 100
/** 进去再取多处的会话数，当前会话有命中时另算。 */
const TOP_SESSIONS = 10
/** 每次在一个会话里取多少处，只数可以返回的。 */
const MATCHES_PER_SESSION = 20
/** 全部词都中的命中够这么多条，就不再逐词查。 */
const ENOUGH_WHOLE_HITS = 100
/** 查询的词超过这么多个，常见词才不参与挑会话。 */
const COMMON_WORDS_KEPT_UP_TO = 8
/** 命中的会话达到放行会话的这个比例，就算常见词。取一半：再低的话，只有几个会话的项目里，两个会话都提到的词就会被当成常见词剔掉。 */
const COMMON_WORD_SESSION_RATIO = 0.5

/** 一处命中：哪个会话的第几号消息、中在哪个字段。 */
export interface HostHitPlace {
  sessionId: string
  seq: number
  field: SessionSearchField
}

/** 一处命中能不能用：可以返回；按规则不给；对话记录库还没收到这条消息。 */
export type HostHitVerdict = 'returnable' | 'dropped' | 'not-caught-up'

export interface HostHitsQuery {
  query: string
  /** 放行清单：只在这些会话里查。 */
  sessionIds: readonly string[]
  /** 当前会话和仍在上下文里的消息序号，这些消息不参与；序号读不出时为 undefined，当前会话整段不参与。 */
  current: { sessionId: string; inContextSeqs: readonly number[] | undefined }
  /** 搜哪些正文字段，至少一个。标题不是原话，也没有可靠的消息序号，不能搜。 */
  fields: readonly Exclude<SessionSearchField, 'title'>[]
  /** 到这个时刻（毫秒时间戳）取消还没回来的查询，带着已拿到的命中返回。 */
  deadline: number
}

export interface HostHitsDeps {
  search: SessionSearch
  tokenizer: DialogueTokenizer
  /** 判断一处命中，terms 是这次查的词。仍在上下文里的已经先排除，不会问到；同一处可能问几次。 */
  judge(place: HostHitPlace, terms: readonly string[]): HostHitVerdict
  /** 仍在上下文里的一处命中算不算数；不给就都算。 */
  isCounted?(place: HostHitPlace): boolean
}

/** 发给宿主的一个词。几个检索项可以是同一个词。 */
export interface HostQueryWord {
  literal: string
  /** 命中的会话数，最多到单次上限；没有单独查过或没查成时没有。 */
  sessionCount: number | undefined
  /** 是不是常见词；没有会话数的词一律为 false。 */
  isCommon: boolean
}

export interface HostHit extends HostHitPlace {
  /** 已知命中的词（HostQueryWord 的 literal），按查询先后。这条消息可能还含别的词，要读正文才知道。 */
  words: string[]
}

/** 没查全的原因：宿主索引没建完或读不出；有会话没查成；到截止时间没查完；有命中对话记录库还没收到；带了条件，而宿主只给得出筛之前的一部分命中。 */
export type HostIncompleteReason = 'indexing' | 'index-incomplete' | 'session-incomplete' | 'timed-out' | 'not-caught-up' | 'conditioned'

export interface HostHits {
  /** 去重后的检索项，按查询先后，各带发给宿主的写法。 */
  terms: { term: string; literal: string }[]
  /** 去重后的词，按查询先后。 */
  words: HostQueryWord[]
  /** 可以返回的命中，一条消息一项，按宿主返回的先后。 */
  hits: HostHit[]
  /** 空的就是查全了。 */
  incomplete: HostIncompleteReason[]
}

/** 查询的检索项和各自发给宿主的写法：汉字用分词出来的词，其余用查询里的写法、去掉两头的标点。宿主比对不分大小写，统一转成小写，只差大小写的才算同一个词。 */
function hostTerms(query: string, tokenizer: DialogueTokenizer): HostHits['terms'] {
  const literals = new Map<string, string>()
  // 分词时控制字符和双引号当空格，这里在同样的地方断开，两边的切法才对得上
  for (const [piece] of query.normalize('NFKC').replace(/[\p{Cc}"]/gu, ' ').matchAll(/[^\s\p{Script=Han}]+/gu)) {
    const literal = piece.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').toLowerCase()
    for (const term of dialogueTerms(piece, tokenizer)) if (!literals.has(term)) literals.set(term, literal)
  }
  return [...new Set(dialogueTerms(query, tokenizer))].map(term => ({ term, literal: literals.get(term) ?? term }))
}

/** 不带计数的 indexing 常会短暂出现，只有要下没找到的结论时才算没查全。 */
const isIndexIncomplete = ({ isComplete, progress }: SessionSearchCoverage): boolean =>
  !isComplete && progress !== undefined && (progress.state === 'failed' || (progress.state === 'indexing' && progress.counts !== undefined))

// 只有命中标题时序号才可能为空，标题不在可搜的字段里
const placeOf = (sessionId: string, { seq, field }: SessionSearchMatch): HostHitPlace => ({ sessionId, seq: seq!, field })

/** 一次检索里发给宿主的全部查询：共用截止时间，边查边记没查全的原因。到点没回来的查询答 undefined。 */
class HostQueries {
  readonly incomplete = new Set<HostIncompleteReason>()
  private readonly query: HostHitsQuery
  private readonly deps: HostHitsDeps
  private readonly signal: AbortSignal
  private readonly maxLimit: number
  private readonly inContext: ReadonlySet<number>
  private isContinuation = false

  constructor(query: HostHitsQuery, deps: HostHitsDeps, signal: AbortSignal) {
    this.query = query
    this.deps = deps
    this.signal = signal
    this.maxLimit = deps.search.status().maxLimit
    this.inContext = new Set(query.current.inContextSeqs)
  }

  /** 查这几个词得到的一处命中能不能返回；对话记录库还没收到的顺带记下。 */
  canReturn(place: HostHitPlace, terms: readonly string[]): boolean {
    if (this.isInContext(place)) return false
    const verdict = this.deps.judge(place, terms)
    if (verdict === 'not-caught-up') this.incomplete.add(verdict)
    return verdict === 'returnable'
  }

  /** 跨会话查一次，每个会话一处代表命中，能不能返回还没判。 */
  async across(terms: readonly string[]): Promise<{ places: HostHitPlace[]; hasMore: boolean } | undefined> {
    const { sessionIds, current, fields } = this.query
    const isContinuation = this.isContinuation
    this.isContinuation = true
    const answer = await this.ask(() => this.deps.search.searchSessions({
      terms, fields, isContinuation, signal: this.signal,
      includeSessionIds: sessionIds, excludeSessionIds: current.inContextSeqs === undefined ? [current.sessionId] : [],
      limit: Math.min(HOST_SESSION_LIMIT, this.maxLimit),
    }))
    if (answer === undefined) return undefined
    if (isIndexIncomplete(answer.coverage)) this.incomplete.add('index-incomplete')
    else if (!answer.coverage.isComplete && answer.coverage.progress?.state === 'indexing') this.incomplete.add('indexing')
    return { places: answer.hits.map(hit => placeOf(hit.sessionId, hit)), hasMore: answer.hasMore }
  }

  /** 在一个会话里取多处可以返回的。名额被不能返回的占掉时，加大到单次上限重取一次；宿主没有翻页，再多就取不到了。 */
  async inside(sessionId: string, terms: readonly string[]): Promise<HostHitPlace[]> {
    const kept = new Map<string, HostHitPlace>()
    for (const seqRange of this.rangesOf(sessionId)) {
      for (const limit of new Set([Math.min(MATCHES_PER_SESSION, this.maxLimit), this.maxLimit])) {
        const answer = await this.within(sessionId, terms, limit, seqRange)
        if (answer === undefined) return [...kept.values()]
        for (const match of answer.matches) {
          const place = placeOf(sessionId, match)
          if (this.canReturn(place, terms)) kept.set(messageKey(place), place)
          if (kept.size === MATCHES_PER_SESSION) return [...kept.values()]
        }
        if (!answer.hasMore) break
      }
    }
    return [...kept.values()]
  }

  /** 当前会话里全部词都中的命中，不限序号范围取一次。 */
  async insideCurrent(terms: readonly string[]): Promise<{ places: HostHitPlace[]; hasMore: boolean }> {
    const { sessionId } = this.query.current
    const answer = await this.within(sessionId, terms, this.maxLimit)
    return { places: answer?.matches.map(match => placeOf(sessionId, match)) ?? [], hasMore: answer?.hasMore ?? false }
  }

  /** 是不是仍在上下文里的消息；序号读不出时没有这个信息，一律答否。 */
  isInContext({ sessionId, seq }: HostHitPlace): boolean {
    return sessionId === this.query.current.sessionId && this.inContext.has(seq)
  }

  /** 在一个会话里查一次；没查成的答 undefined。 */
  private async within(sessionId: string, terms: readonly string[], limit: number, seqRange?: WithinSessionQuery['seqRange']) {
    const answer = await this.ask(() => this.deps.search.searchWithin({ sessionId, terms, fields: this.query.fields, limit, signal: this.signal, ...seqRange && { seqRange } }))
    if (answer?.kind === 'session-missing' || answer?.isComplete === false) this.incomplete.add('session-incomplete')
    return answer?.kind === 'answered' ? answer : undefined
  }

  /**
   * 当前会话分两截查：最早一条仍在上下文里的消息之前的不会有无效命中，先查；从它开始的一截里也有不在上下文里的，
   * 接着查、逐条排除。合成一次查的话，上下文里的命中会占满单次上限，更早的原话取不到。
   */
  private rangesOf(sessionId: string): WithinSessionQuery['seqRange'][] {
    if (sessionId !== this.query.current.sessionId) return [undefined]
    const first = [...this.inContext].reduce((least, seq) => Math.min(least, seq), Infinity)
    return first === Infinity || first === 0 ? [undefined] : [{ to: first - 1 }, { from: first }]
  }

  /** 发一次查询。计时器可能还没来得及跑，所以发之前也看一眼时刻。 */
  private async ask<T extends { kind: string }>(send: () => Promise<T | { kind: 'aborted' }>): Promise<Exclude<T, { kind: 'aborted' }> | undefined> {
    const answer = Date.now() >= this.query.deadline ? { kind: 'aborted' as const } : await send()
    if (answer.kind !== 'aborted') return answer as Exclude<T, { kind: 'aborted' }>
    this.incomplete.add('timed-out')
    return undefined
  }
}

/** 收下的命中：一条消息一项，几个词都命中它时合在一起。 */
class HitPool {
  private readonly hits = new Map<string, HostHit>()
  private readonly order: readonly string[]

  constructor(order: readonly string[]) {
    this.order = order
  }

  get size(): number {
    return this.hits.size
  }

  /** 已经收下、而且全部词都中的。 */
  hasAll(place: HostHitPlace): boolean {
    return this.hits.get(messageKey(place))?.words.length === this.order.length
  }

  add(place: HostHitPlace, literals: readonly string[]): void {
    const key = messageKey(place)
    const known = this.hits.get(key)
    const words = this.order.filter(literal => literals.includes(literal) || known?.words.includes(literal))
    this.hits.set(key, { ...(known ?? place), words })
  }

  all(): HostHit[] {
    return [...this.hits.values()]
  }
}

/**
 * 把一次原话查询变成发给宿主全文搜索的一串查询，收回各会话的命中。不读正文、不打分。
 * 宿主要求全部词同在一条消息里、每个会话只给一处代表，所以先全部词一起查，不够再逐词查，挑出会话后进去取多处。
 * 没有搜索服务或查询出错时照常抛出。
 */
export async function queryHostHits(query: HostHitsQuery, deps: HostHitsDeps): Promise<HostHits> {
  const terms = hostTerms([...query.query].slice(0, DIALOGUE_QUERY_MAX_CHARS).join(''), deps.tokenizer)
  const literals = [...new Set(terms.map(({ literal }) => literal))]
  if (literals.length === 0) return { terms, words: [], hits: [], incomplete: [] }
  return withQueries(query, deps, async queries => {
    const { words, hits } = await collectHits(literals, query, queries)
    // 命中的消息核对正文后可能一条不剩，还在建这件事照实交出，由下结论的地方判。
    if (queries.incomplete.has('index-incomplete')) queries.incomplete.delete('indexing')
    return { terms, words, hits, incomplete: [...queries.incomplete] }
  })
}

/** 当前会话里全部词都中的消息：仍在上下文里的有几条，和补上其余之后的命中。 */
export interface HostHitsInCurrent {
  /** count 是仍在上下文里的条数；hasMore：宿主没给全，实际可能更多；到截止时间没查成的算 0 条。 */
  inContext: { count: number; hasMore: boolean }
  /** 传入的命中，后面接上这次找到的、不在上下文里又可以返回的。 */
  hits: HostHit[]
  incomplete: HostIncompleteReason[]
}

/**
 * 单独查一次当前会话，数还在上下文里的命中，words 和 hits 是 queryHostHits 交回的。当前会话要在放行清单里，它的上下文序号要读得出。
 * 宿主跨会话查询时可能还没索引到当前会话，单查它时才补齐，所以这里找到的旧消息也收进命中，全部词都中的连同已有的最多和每个会话取的一样多。
 */
export function queryCurrentHostHits(query: HostHitsQuery, { words, hits }: Pick<HostHits, 'words' | 'hits'>, deps: HostHitsDeps): Promise<HostHitsInCurrent> {
  const literals = words.map(({ literal }) => literal)
  return withQueries(query, deps, async queries => {
    const { places, hasMore } = await queries.insideCurrent(literals)
    const pool = new HitPool(literals)
    for (const hit of hits) pool.add(hit, hit.words)
    let room = MATCHES_PER_SESSION - hits.filter(hit => hit.sessionId === query.current.sessionId && hit.words.length === literals.length).length
    for (const place of places) {
      if (room <= 0) break
      if (pool.hasAll(place) || !queries.canReturn(place, literals)) continue
      pool.add(place, literals)
      room -= 1
    }
    return { inContext: { count: places.filter(place => queries.isInContext(place) && deps.isCounted?.(place) !== false).length, hasMore }, hits: pool.all(), incomplete: [...queries.incomplete] }
  })
}

/** 起一组共用截止时间的查询，到点取消还没回来的。 */
async function withQueries<T>(query: HostHitsQuery, deps: HostHitsDeps, run: (queries: HostQueries) => Promise<T>): Promise<T> {
  const canceller = new AbortController()
  const timer = setTimeout(() => canceller.abort(), query.deadline - Date.now())
  try {
    return await run(new HostQueries(query, deps, canceller.signal))
  } finally {
    clearTimeout(timer)
  }
}

async function collectHits(literals: readonly string[], { sessionIds, current }: HostHitsQuery, queries: HostQueries): Promise<Pick<HostHits, 'words' | 'hits'>> {
  const pool = new HitPool(literals)
  const allowedCount = current.inContextSeqs === undefined ? sessionIds.filter(id => id !== current.sessionId).length : sessionIds.length
  const commonAt = Math.min(Math.max(Math.ceil(allowedCount * COMMON_WORD_SESSION_RATIO), 2), HOST_SESSION_LIMIT)
  const wordOf = (literal: string, found: { places: HostHitPlace[]; hasMore: boolean } | undefined): HostQueryWord => ({
    literal,
    sessionCount: found?.places.length,
    // 宿主还有更多时，单次上限可能被部署调得比阈值小，数到的会话数够不着阈值
    isCommon: found !== undefined && (found.hasMore || found.places.length >= commonAt),
  })
  const drill = async (sessionId: string, terms: readonly string[]) => {
    for (const place of await queries.inside(sessionId, terms)) pool.add(place, terms)
  }

  // 当前会话的代表命中可能正好在上下文里，不进去取就拿不到它更早的原话，所以不占前几个的名额、另外带上
  const picked = (ids: readonly string[]) => ids.filter((id, i) => i < TOP_SESSIONS || id === current.sessionId)
  const whole = await queries.across(literals)
  const wholePlaces = whole?.places ?? []
  for (const place of wholePlaces.filter(p => queries.canReturn(p, literals))) pool.add(place, literals)
  for (const sessionId of picked(wholePlaces.map(place => place.sessionId))) await drill(sessionId, literals)
  if (literals.length === 1) return { words: [wordOf(literals[0]!, whole)], hits: pool.all() }
  if (pool.size >= ENOUGH_WHOLE_HITS) return { words: literals.map(literal => wordOf(literal, undefined)), hits: pool.all() }

  const found: { word: HostQueryWord; places: HostHitPlace[] }[] = []
  for (const literal of literals) {
    const answer = await queries.across([literal])
    found.push({ word: wordOf(literal, answer), places: answer?.places ?? [] })
  }
  const words = found.map(({ word }) => word)
  // 一个「有命中又不常见」的词都没有时不剔，否则挑不出会话
  const isDropping = words.length > COMMON_WORDS_KEPT_UP_TO && words.some(word => word.sessionCount !== undefined && word.sessionCount > 0 && !word.isCommon)
  const picking: { literal: string; sessions: Set<string> }[] = []
  const scores = new Map<string, number>()
  for (const { word, places } of found) {
    const returnable = places.filter(p => queries.canReturn(p, [word.literal]))
    if (isDropping && word.isCommon) continue
    for (const place of returnable) pool.add(place, [word.literal])
    picking.push({ literal: word.literal, sessions: new Set(places.map(p => p.sessionId)) })
    for (const { sessionId } of places) scores.set(sessionId, (scores.get(sessionId) ?? 0) + Math.log(1 + allowedCount / places.length))
  }
  const byScore = [...scores].sort(([, a], [, b]) => b - a).map(([sessionId]) => sessionId)
  for (const sessionId of picked(byScore)) {
    for (const { literal, sessions } of picking) if (sessions.has(sessionId)) await drill(sessionId, [literal])
  }
  return { words, hits: pool.all() }
}
