import { setImmediate } from 'node:timers/promises'
import type { KeywordMessage, KeywordReader, KeywordScope } from '../storage/dialogue-keywords.ts'
import { COMMON_TERM_RATIO, CONDITIONED_COMMON_MIN, COVERAGE_ORDER_MAX_TERMS, DIALOGUE_CANDIDATE_LIMIT, DIALOGUE_EVIDENCE_MAX_TOKENS, DIALOGUE_QUERY_MAX_CHARS, MISSED_HIT_MIN_WORDS, queryTermsOf } from './dialogue-candidates.ts'
import type { DialogueCandidateInput, DialogueCandidateLookup, DialogueCandidateProvider } from './dialogue-candidates.ts'
import { keywordBody, keywordFrequency, keywordHits, keywordTerms, keywordWhole } from './dialogue-keyword-text.ts'
import type { KeywordBody, KeywordTerm } from './dialogue-keyword-text.ts'
import { createDialoguePicker, dialogueTermScore, DIALOGUE_TIER_ORDER } from './dialogue-rank.ts'
import type { DialogueMessageCandidate, DialogueSegment } from './dialogue-rank.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import { identityOf } from './message-identity.ts'
import { SEARCH_ROLES, isInTime, matchesConditions, nearestTo, type OutsideMatch, type SearchConditions, type SearchRole } from './search-conditions.ts'
import { CJK } from './tokenizer.ts'

// 扩到四千条对前一百条的召回帮助很小，回读和规整正文却更慢。
const VERIFY_LIMIT = 1000
// 长句命中的并集可达数万条，每批只把能进前一千的带到下一批。
const RANK_BATCH = 5000
// 正文长度相差很大，除了限制一次读的消息数，还要在每条之后看连续占用的时间。
const READ_BATCH = 100
const SLICE_MS = 20
// 额外读正文只为给出条数，不能挤掉候选核对的时间。
const COUNT_LIMIT = 2000
// 条件之外只问有没有、最近的一条在哪天，回正文核对这么多条。
const OUTSIDE_LIMIT = 100
const singleCjk = new RegExp(`^[${CJK}ー]$`, 'u')

interface Word extends KeywordTerm {
  direct: Set<number>
  ids: Set<number>
  rarity: number
  /** 有整词命中的消息；一条都没有时不给，按子串条数算。 */
  wholeIds?: Set<number>
  /** 整词命中的稀有度，只夹在别的词里的仍用 rarity。 */
  wholeRarity: number
}

function rarityOf(word: KeywordTerm, total: number, count: number) {
  return Math.log(1 + total / Math.max(1, count)) * (singleCjk.test(word.literal) ? 0.5 : 1)
}

const termsOf = (words: readonly KeywordTerm[]) => words.map(word => word.term)
const matches = (doc: KeywordBody, word: KeywordTerm) => keywordFrequency(doc, word) > 0

/** 有多少条消息用到这个词。英文短词常夹在别的词里（age 在 manage 里），有整词命中时只数整词。 */
const spreadOf = (word: Word) => word.wholeIds?.size ?? word.direct.size
const rarityIn = (word: Word, docId: number) => word.wholeIds?.has(docId) ? word.wholeRarity : word.rarity

/** 常见词仍参与全中和标注。全剔光时加回命中最少的一项，同数按查询先后。 */
function retain(words: Word[], total: number, atLeast: number) {
  const threshold = Math.max(atLeast, Math.ceil(total * COMMON_TERM_RATIO))
  const present = words.filter(w => w.ids.size)
  const kept = present.filter(w => spreadOf(w) < threshold)
  if (!kept.length && present.length) kept.push(present.reduce((a, b) => spreadOf(a) <= spreadOf(b) ? a : b))
  return { kept, common: present.filter(w => !kept.includes(w)) }
}

interface Rough extends KeywordMessage {
  full: boolean
  separatedOnly: boolean
  count: number
  score: number
}

function newer(a: { at?: number; docId: number }, b: { at?: number; docId: number }) {
  return (b.at ?? 0) - (a.at ?? 0) || b.docId - a.docId
}

/** 全中优先占名额，余下的给保留词的并集。索引里的全中可能在核对正文后降档。 */
async function shortlist(store: KeywordReader, input: DialogueCandidateInput, words: Word[], kept: Word[], checked: ReadonlySet<number>) {
  const { evidence, contextFilter } = input
  const ids = new Set<number>()
  // 即使索引全中已满，排除上下文后也可能不足一千条。
  for (const word of kept) for (const id of word.ids) if (!checked.has(id)) ids.add(id)
  const compare = (a: Rough, b: Rough) => Number(b.full) - Number(a.full)
    || (words.length <= COVERAGE_ORDER_MAX_TERMS ? b.count - a.count : 0)
    || Number(a.separatedOnly) - Number(b.separatedOnly) || b.score - a.score || a.length - b.length || newer(a, b)
  const excluded: KeywordMessage[] = []
  const top: Rough[] = []
  let hasMore = false
  const candidates = [...ids]
  for (let start = 0; start < candidates.length; start += RANK_BATCH) {
    const batch = candidates.slice(start, start + RANK_BATCH)
    for (const row of store.messages(batch)) {
      if (contextFilter.isInContext(row)) {
        excluded.push(row)
        continue
      }
      const full = words.every(w => w.ids.has(row.docId))
      const hits = full ? words : kept.filter(w => w.ids.has(row.docId))
      // 倒排没有词频，长消息可能多次命中。长度只在稀有度相同时区分先后。
      const rarity = hits.reduce((sum, w) => sum + rarityIn(w, row.docId), 0)
      // 只靠分隔写法进来的短数字容易挤掉真正的版本号。已有直接命中时，多中一个词不能反而降位。
      const separatedOnly = hits.every(w => !w.direct.has(row.docId))
      top.push({ ...row, full, separatedOnly, count: hits.length, score: rarity })
    }
    top.sort(compare)
    if (top.length > VERIFY_LIMIT) {
      top.length = VERIFY_LIMIT
      hasMore = true
    }
    await setImmediate()
    if (!evidence.isCurrent()) return
  }
  return { top, excluded, hasMore }
}

interface Verified {
  row: KeywordMessage
  segments: DialogueSegment[]
  hits: Word[]
  tier: DialogueMessageCandidate['tier']
  scoring: { word: Word; frequency: number; discount: number }[]
  length: number
  at: number | undefined
  docId: number
}

function verify(row: KeywordMessage, segments: DialogueSegment[], doc: KeywordBody, words: Word[], kept: Word[], verified: Map<number, Word[]>): Verified | undefined {
  const frequencies = words.map(word => keywordFrequency(doc, word))
  const hits = words.filter((_, i) => frequencies[i])
  verified.set(row.docId, hits)
  const partial = hits.length < words.length
  const tier = partial ? 'partial' : hits.every(w => keywordWhole(doc, w)) ? 'all' : 'substring'
  const scoring: Verified['scoring'] = []
  for (const [i, word] of words.entries()) {
    const frequency = frequencies[i]!
    if (!frequency || (partial && !kept.includes(word))) continue
    // 全中已按整词分档。缺词时只在词内出现的项，按二元组和整词加二元组的列权重比折算。
    const discount = partial && !keywordWhole(doc, word) ? 1 / 3 : 1
    scoring.push({ word, frequency, discount })
  }
  if (!scoring.length) return
  return { row, segments, hits, tier, scoring, length: doc.bodyLength, at: segments[0]!.at, docId: row.docId }
}

/** 先逐段核对。切在词中间时把切口两侧拼回原文，再规整，避免丢掉驼峰和拼合写法。 */
function positions(segments: readonly DialogueSegment[], pieces: KeywordBody[], word: Word) {
  const whole = pieces.flatMap((piece, i) => matches(piece, word) ? [i] : [])
  if (whole.length) return whole
  const crossed = new Set<number>()
  for (let i = 1; i < segments.length; i++) {
    if (matches(keywordBody(segments[i - 1]!.text + segments[i]!.text, [word]), word)) {
      crossed.add(i - 1)
      crossed.add(i)
    }
  }
  return [...crossed]
}

/** 同一次查询里，核对候选和数条数共用时限，小批次之间连续占用的时间也要累计。 */
function createReader(evidence: DialogueCandidateInput['evidence'], deadline: number) {
  let since = Date.now()
  const state = { timedOut: since >= deadline, lost: new Set<string>() }
  // 排在一起的同会话消息共用一次修订号检查。让出后即使还在同一块，也要重新确认。
  async function read(rows: KeywordMessage[], visit: (row: KeywordMessage, segments: DialogueSegment[], raw: string) => void) {
    for (let start = 0; start < rows.length; start += READ_BATCH) {
      const batch = rows.slice(start, start + READ_BATCH).sort((a, b) => a.sessionId.localeCompare(b.sessionId) || a.seq - b.seq)
      let sessionId: string | undefined
      let revision: number | undefined
      for (const row of batch) {
        if (state.timedOut) return true
        if (row.sessionId !== sessionId) {
          const session = evidence.session(row.sessionId)
          sessionId = row.sessionId
          revision = session?.isRemoved ? undefined : session?.revision
        }
        const segments = row.revision === revision ? evidence.allSegments(row).segments : []
        if (segments.length) visit(row, segments, segments.map(s => s.text).join(''))
        else state.lost.add(row.sessionId)
        const now = Date.now()
        if (now >= deadline) state.timedOut = true
        else if (now - since >= SLICE_MS) {
          await setImmediate()
          if (!evidence.isCurrent()) return false
          sessionId = undefined
          since = Date.now()
          state.timedOut = since >= deadline
        }
      }
    }
    return true
  }
  return { read, state }
}

/**
 * 条件之外有没有含全部检索项的消息，会话的放行和检索一样。先看时间内另一方说的，再看说话人符合、时间在外的，最后是两样都不符合的；
 * 后两种各按离范围的远近。核对不上又没看完时答 undefined，不下结论。
 */
async function findOutside(store: KeywordReader, input: DialogueCandidateInput, conditions: SearchConditions, words: Word[], base: KeywordScope): Promise<OutsideMatch | undefined> {
  const { evidence, contextFilter, deadline = Infinity } = input
  const scope: KeywordScope = { sessions: base.sessions, speakers: conditions.role === undefined ? base.speakers : SEARCH_ROLES }
  let ids: number[] | undefined
  for (const word of words) {
    const found = store.search(word.expressions, scope).docIds
    const known = ids && new Set(ids)
    ids = known ? found.filter(id => known.has(id)) : found
    if (!ids.length) return { kind: 'none' }
    await setImmediate()
    if (!evidence.isCurrent()) return
  }
  const outside: { row: KeywordMessage; order: number; distance: number }[] = []
  for (let start = 0; start < ids!.length; start += RANK_BATCH) {
    for (const row of store.messages(ids!.slice(start, start + RANK_BATCH))) {
      // 索引里没有时刻的记成 0，说不出在范围内还是范围外
      const at = row.at || undefined
      const isTimed = isInTime(conditions, at)
      if (contextFilter.isInContext(row) || matchesConditions(conditions, { at, speaker: row.speaker }) || (!isTimed && at === undefined)) continue
      const isSpoken = conditions.role === undefined || row.speaker === conditions.role
      outside.push({ row, order: isTimed ? 0 : isSpoken ? 1 : 2, distance: isTimed ? 0 : nearestTo(conditions, [row.at]).distance })
    }
    await setImmediate()
    if (!evidence.isCurrent()) return
  }
  outside.sort((a, b) => a.order - b.order || a.distance - b.distance)
  const { read, state } = createReader(evidence, deadline)
  const verified = new Set<number>()
  const isRead = await read(outside.slice(0, OUTSIDE_LIMIT).map(({ row }) => row), (row, _segments, raw) => {
    if (keywordHits(raw, words).length === words.length) verified.add(row.docId)
  })
  if (!isRead || state.timedOut) return
  const best = outside.find(({ row }) => verified.has(row.docId) && !state.lost.has(row.sessionId))
  if (!best) return outside.length > OUTSIDE_LIMIT || state.lost.size ? undefined : { kind: 'none' }
  return {
    kind: 'found', ...best.order > 0 && { at: best.row.at },
    ...best.order !== 1 && { speaker: best.row.speaker as SearchRole },
  }
}

async function rank(found: Verified[], kept: Word[], average: number, evidence: DialogueCandidateInput['evidence']) {
  // 条数核完才知道精排的稀有度。词频和整词折扣在读正文时留好，不必重读。
  const ranked = found.map(item => ({
    item,
    score: item.scoring.reduce((sum, { word, frequency, discount }) =>
      sum + dialogueTermScore(rarityIn(word, item.docId), frequency, item.length, average) * discount, 0),
  })).sort((a, b) => DIALOGUE_TIER_ORDER[a.item.tier] - DIALOGUE_TIER_ORDER[b.item.tier]
    || (a.item.tier === 'partial' && kept.length <= COVERAGE_ORDER_MAX_TERMS ? b.item.scoring.length - a.item.scoring.length : 0)
    || b.score - a.score || newer(a.item, b.item))
  const pick = createDialoguePicker<Word>(DIALOGUE_EVIDENCE_MAX_TOKENS, termsOf)
  const messages: DialogueMessageCandidate[] = []
  let since = Date.now()
  for (const { item, score } of ranked.slice(0, DIALOGUE_CANDIDATE_LIMIT)) {
    const { row, segments, hits, tier } = item
    // 只有一段时整条核对的结果就是段命中。
    let pieces: KeywordBody[] | undefined
    const picked = pick(segments, hits, word => {
      if (segments.length === 1) return [0]
      pieces ??= segments.map(s => keywordBody(s.text, hits))
      return positions(segments, pieces, word)
    }, tier === 'partial' ? kept : undefined)
    messages.push({
      ...identityOf(row), turnSeq: segments[0]!.turnSeq, at: item.at, speaker: row.speaker, score, tier,
      matched: termsOf(hits), matchedTermCount: item.scoring.length, segmentCount: segments.length,
      segments: picked.length ? picked : [{ ...segments[0]!, matched: [] }],
    })
    if (Date.now() - since >= SLICE_MS) {
      await setImmediate()
      if (!evidence.isCurrent()) return
      since = Date.now()
    }
  }
  return messages
}

interface Dependencies {
  /** 按证据读取的代号选索引，分词器加载期间可能换代。 */
  store(gen: number): KeywordReader
  tokenizer(): Promise<DialogueTokenizer>
}

async function lookup(deps: Dependencies, tokenizer: DialogueTokenizer, input: DialogueCandidateInput): ReturnType<DialogueCandidateLookup> {
  const { evidence, includeTools, sessionIds, conditions, deadline = Infinity } = input
  const unavailable = { kind: 'unavailable' } as const
  const query = [...input.query].slice(0, DIALOGUE_QUERY_MAX_CHARS).join('')
  const store = deps.store(evidence.gen)
  const scope: KeywordScope = {
    sessions: evidence.vectorScope(sessionIds).sessions,
    speakers: conditions?.role ? [conditions.role] : includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'],
    ...conditions && { time: conditions },
  }
  const { total, averageLength } = store.stats(scope)
  const words: Word[] = []
  for (const term of keywordTerms(query, tokenizer)) {
    // 前几项与原写法、拼合写法一一对应。分隔写法扩充候选，不参与常见词判断。
    const direct = new Set(store.search(term.expressions.slice(0, term.forms.length), scope).docIds)
    const extra = term.expressions.slice(term.forms.length)
    let ids = direct
    if (extra.length) {
      await setImmediate()
      if (!evidence.isCurrent()) return unavailable
      ids = new Set([...direct, ...store.search(extra, scope).docIds])
    }
    const whole = term.whole ? store.search([term.whole], scope).docIds : []
    words.push({
      ...term, direct, ids, rarity: rarityOf(term, total, direct.size),
      ...whole.length > 0 && { wholeIds: new Set(whole) }, wholeRarity: rarityOf(term, total, whole.length),
    })
    await setImmediate()
    if (!evidence.isCurrent()) return unavailable
  }
  const commonAtLeast = conditions ? CONDITIONED_COMMON_MIN : 2
  let { kept, common } = retain(words, total, commonAtLeast)
  const { read, state } = createReader(evidence, deadline)
  const found: Verified[] = []
  const verified = new Map<number, Word[]>()
  /** 交回因为在上下文里而排除的消息。一条都没核对上时接着看一千名以后的，免得索引里的假命中挡住真的。 */
  const check = async () => {
    const checked = new Set<number>()
    const excluded: KeywordMessage[] = []
    // 每批最多核对一千条，批数按取到的条数封顶，不靠 hasMore 才停
    const rounds = Math.ceil(kept.reduce((sum, word) => sum + word.ids.size, 0) / VERIFY_LIMIT)
    for (let round = 0; round < rounds; round++) {
      const pool = await shortlist(store, input, words, kept, checked)
      if (!pool || !await read(pool.top, (row, segments, raw) => {
        // 短词和拼合形式都已入索引，只为直接命中的项还原位置。分隔写法仍在正文里逐项核对。
        const doc = keywordBody(raw, words.filter(w => w.direct.has(row.docId)))
        const item = verify(row, segments, doc, words, kept, verified)
        if (item) found.push(item)
      })) return
      excluded.push(...pool.excluded)
      if (found.length || !pool.hasMore || state.timedOut) break
      for (const row of [...pool.top, ...pool.excluded]) checked.add(row.docId)
    }
    return excluded
  }
  let excluded = await check()
  if (!excluded) return unavailable
  // 保留的词其实都没有：和索引里本来就查不到一样，从剔掉的常见词里加回一个
  if (!found.length && !excluded.length && common.length && !state.timedOut && !state.lost.size) {
    ({ kept, common } = retain(common, total, commonAtLeast))
    excluded = await check()
    if (!excluded) return unavailable
  }
  let excludedFull = 0
  let excludedAny = 0
  let checked = 0
  if (!await read(excluded, (row, _segments, raw) => {
    checked++
    const hits = keywordHits(raw, words)
    verified.set(row.docId, hits)
    if (hits.length === words.length) excludedFull++
    if (hits.some(w => kept.includes(w))) excludedAny++
  })) return unavailable
  // 数条数时只核对一部分词，有没有全中要在那之前判：索引里的全中都核对过、一条都不成立，才去看条件之外
  const needsOutside = conditions !== undefined && words.length > 0 && !state.timedOut && !state.lost.size
    && [...words[0]!.ids].filter(id => words.every(w => w.ids.has(id))).every(id => verified.has(id) && verified.get(id)!.length < words.length)

  // 已核对的候选有完整命中项，数长词时只补读其余消息。额度仍按该词的整份倒排扣。
  const counts = words.map(w => w.ids.size)
  const upperBounds = words.map(w => !w.exactCount && w.ids.size > 0)
  let left = COUNT_LIMIT
  for (const [i, word] of [...words.entries()].filter(([i]) => upperBounds[i]).sort((a, b) => a[1].ids.size - b[1].ids.size)) {
    if (state.timedOut) break
    // 一条都没核对上时，保留词的命中已经全部读过，不再占额度
    const isRead = !found.length && [...word.ids].every(id => verified.has(id))
    if (!isRead && word.ids.size > left) break
    if (!isRead) left -= word.ids.size
    let actual = 0
    const pending: number[] = []
    for (const id of word.ids) {
      const hits = verified.get(id)
      if (!hits) pending.push(id)
      else if (hits.includes(word)) actual++
    }
    if (pending.length && !await read(store.messages(pending), (row, _segments, raw) => {
      const hits = keywordHits(raw, words.filter(w => !w.exactCount && w.ids.has(row.docId)))
      verified.set(row.docId, hits)
      if (hits.includes(word)) actual++
    })) return unavailable
    if (!state.timedOut) {
      counts[i] = actual
      upperBounds[i] = false
    }
  }

  // 精排里未核实的词用包含分隔写法的索引上界。
  words.forEach((word, i) => { word.rarity = rarityOf(word, total, counts[i]!) })

  // 同一会话分块读时，后续块发现修订号变化，前面读过的旧正文也作废。
  const messages = await rank(found.filter(item => !state.lost.has(item.row.sessionId)), kept, averageLength, evidence)
  if (!messages) return unavailable
  const partial = messages.filter(m => m.tier === 'partial').length
  let outside: OutsideMatch | undefined
  if (needsOutside && !state.timedOut) {
    outside = await findOutside(store, input, conditions!, words, scope)
    if (!evidence.isCurrent()) return unavailable
  }
  const isRelaxed = words.length > 1 && messages.length === partial
  const missedHit = (segments: readonly DialogueSegment[]) => {
    const hits = keywordHits(segments.map(s => s.text).join(''), words)
    if (hits.length < MISSED_HIT_MIN_WORDS) return undefined
    const pieces = segments.map(s => keywordBody(s.text, hits))
    // 文字量每条单独算，不和候选共用额度。
    const pick = createDialoguePicker<Word>(DIALOGUE_EVIDENCE_MAX_TOKENS, termsOf)
    return { matched: termsOf(hits), segments: pick(segments, hits, word => positions(segments, pieces, word)) }
  }
  return {
    ...queryTermsOf(query, tokenizer), query, messages, fillCount: isRelaxed ? 0 : partial,
    matchedTerms: text => {
      const doc = keywordBody(text, words)
      return termsOf(words.filter(word => matches(doc, word)))
    },
    relaxation: {
      isRelaxed, terms: isRelaxed ? termsOf(kept) : [], commonTerms: isRelaxed ? termsOf(common) : [],
      counts: words.length ? { total, terms: counts, upperBounds } : undefined,
      isLimited: isRelaxed && partial === DIALOGUE_CANDIDATE_LIMIT, partialMessages: isRelaxed ? partial : 0,
    },
    excludedInContext: isRelaxed ? excludedAny : excludedFull,
    isExcludedAtLeast: state.timedOut && checked < excluded.length,
    ...isRelaxed && { missedHit },
    ...conditions && excludedFull > 0 && { hasAllInContext: true },
    ...outside && { outside },
    isRereadEmpty: state.lost.size > 0 && messages.length === 0, isTokenizerDegraded: tokenizer.degraded,
    incomplete: state.timedOut ? ['timed-out'] : [],
  }
}

/** 在同一代关键词索引里取候选，按记录库的实时修订号回读。调用方负责放行会话和选路。 */
export function createKeywordCandidates(deps: Dependencies): DialogueCandidateProvider {
  return {
    prepare: async () => {
      const tokenizer = await deps.tokenizer()
      return input => lookup(deps, tokenizer, input)
    },
  }
}
