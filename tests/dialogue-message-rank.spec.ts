import { beforeAll, describe, expect, it } from 'vitest'
import { createSegmentRanker, termMatchesOf, rankSegments, rankMessages, isWeakOrder, dialogueLaneOf, projectMemoryLane, fuseMessages, fuseLanes } from '../src/search/dialogue-rank.ts'
import type { DialogueMessageCandidate, DialogueMessageSegment, DialogueQueryCandidate, FuseMessagesInput, FusionLane } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer, words } from '../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import type { DialogueSegmentRecord } from '../src/storage/dialogue-records.ts'
import type { SearchTier } from '../src/search/ranking.ts'
import { resetJieba } from '../src/search/jieba-segmenter.ts'
import { estimateTokens } from '../src/snapshot.ts'

let dictionary: DialogueTokenizer
let degraded: DialogueTokenizer
beforeAll(async () => {
  dictionary = await dialogueTokenizer()
  expect(dictionary.degraded).toBe(false)
  try {
    resetJieba({ async importJieba() { throw new Error('词典不可用') }, readMainDictionary() { return Buffer.from('') } })
    degraded = await dialogueTokenizer({ log: { warn() {} } })
    expect(degraded.degraded).toBe(true)
  } finally { resetJieba() }
})
const hit = (seq: number, segment: number, text: string, sessionId = 's'): DialogueSegmentRecord => ({ sessionId, seq, turnSeq: seq, segment, text, at: undefined, speaker: 'user' })
const part = (segment: number, text = 'alpha', matched = ['alpha']): DialogueMessageSegment => ({ ...hit(1, segment, text), matched })
/** 查询交回的一条候选：档位、命中项、分数由查询定。 */
const candidate = (seq: number, overrides: Partial<DialogueQueryCandidate> = {}): DialogueQueryCandidate => ({ sessionId: 's', seq, turnSeq: seq, at: undefined, speaker: 'user', tier: 'all', matched: ['alpha'], matchedTermCount: 1, score: -1, ...overrides })
const read = (segments: DialogueSegmentRecord[], segmentCount = segments.length) => () => ({ segments, segmentCount })
const EVIDENCE = 200_000
const message = (seq: number, overrides: Partial<DialogueMessageCandidate> = {}): DialogueMessageCandidate => ({ sessionId: 's', seq, turnSeq: seq, at: undefined, speaker: 'user', tier: 'all', matched: ['alpha'], matchedTermCount: 1, score: -1, segments: [{ ...part(0), seq, turnSeq: seq }], segmentCount: 1, ...overrides })
const key = (row: { sessionId: string; seq: number }) => JSON.stringify([row.sessionId, row.seq])
const memory = (turns: number[]): FusionLane => ({ name: 'memory', items: turns.map((turnSeq, i) => ({ id: `m${i}`, target: JSON.stringify(['s', turnSeq]), rank: i + 1 })) })
const fuse = (original: DialogueMessageCandidate[], rest: Partial<FuseMessagesInput> = {}) => fuseMessages({ original, originalQuery: 'alpha beta', tokenizer: dictionary, expansionWeight: 0.5, pinnedCount: 3, ...rest })
const nextOf = (seed: number) => (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }

it('逐项匹配区分整词、二元组、单字、标识符和降级词', () => {
  expect(termMatchesOf('alpha', 'alpha beta', dictionary)).toEqual(['whole', 'none'])
  expect(termMatchesOf('抄写锁定', '写锁', dictionary)).toEqual(['part'])
  expect(termMatchesOf('山水', '山', dictionary)).toEqual(['part'])
  expect(termMatchesOf('get_user_name', 'getUserName', dictionary)).toEqual(['whole'])
  expect(termMatchesOf('抄写锁定', '写锁', degraded)).toEqual(['part'])
})
it('重复检索项按首次位置匹配，段排序保留重复命中词', () => {
  const ranker = createSegmentRanker('alpha alpha beta', dictionary)
  expect(ranker.termMatches('beta')).toEqual(['none', 'whole'])
  expect(ranker.terms).toEqual(['alpha', 'alpha', 'beta'])
  expect(ranker.rank([{ text: 'alpha beta' }])[0]!.matched).toEqual(['alpha', 'alpha', 'beta'])
})

const phraseIn = (column: string, phrase: string) => ` ${words(column).join(' ')} `.includes(` ${words(phrase).join(' ')} `)
function referenceRankSegments<T extends { text: string }>(segments: readonly T[], query: string, tokenizer: DialogueTokenizer) {
  const expressions = tokenizer.match(query)?.all.split(' AND ') ?? []
  const terms = expressions.map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
  const groups = expressions.map(group => [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => ({ column: match[1]!, phrase: match[2]! })))
  const tiers = { all: 0, substring: 1, partial: 2 }
  return segments.map(segment => {
    const columns = tokenizer.columns(segment.text)
    const whole = groups.map(forms => forms.some(({ column, phrase }) => column !== 'b' && phraseIn(columns.w, phrase)))
    const present = groups.map((forms, i) => whole[i] || forms.some(({ column, phrase }) => (column === 'b' && phraseIn(columns.b, phrase)) || (column === 'c' && words(phrase).length === 1 && [...phrase].length === 1 && phraseIn(columns.c, phrase))))
    const tier: SearchTier = terms.length > 0 && present.every(Boolean) ? (tokenizer.degraded || whole.every(Boolean) ? 'all' : 'substring') : 'partial'
    const matched = terms.filter((_, i) => present[i])
    const score = -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort((a, b) => tiers[a.tier] - tiers[b.tier] || a.score - b.score).map(({ score: _score, ...row }) => row)
}
it.each([1, 2, 3])('种子 %i 的 100 组随机段和查询逐项保持段排序结果', seed => {
  const next = nextOf(seed)
  const vocabulary = ['alpha', 'beta', '写锁', '抄写锁定', '山', '山水', 'getUserName', 'get_user_name', 'café_name', 'ＡＬＰＨＡ', 'q́bar', 'foo_q́bar', '不存在', '的', '"', '\0']
  for (let i = 0; i < 100; i++) {
    const text = () => Array.from({ length: 1 + next(6) }, () => vocabulary[next(vocabulary.length)]!).join(' ')
    const query = text()
    const rows = Array.from({ length: 1 + next(8) }, (_, id) => ({ id, text: text() }))
    for (const tokenizer of [dictionary, degraded]) expect(rankSegments(rows, query, tokenizer)).toEqual(referenceRankSegments(rows, query, tokenizer))
  }
})
it('五十条四段消息共用一次查询分词，扩查消息对首轮也只分词一次', () => {
  let calls = 0
  const tokenizer = { ...dictionary, match(query: string) { calls++; return dictionary.match(query) } }
  const rows = Array.from({ length: 50 }, (_, seq) => Array.from({ length: 4 }, (_, segment) => hit(seq, segment, segment % 2 ? 'beta' : 'alpha')))
  const ranked = rankMessages({ candidates: rows.map(row => candidate(row[0]!.seq, { matched: ['alpha', 'beta'], matchedTermCount: 2 })), messageOf: row => ({ segments: rows[row.seq]!, segmentCount: 4 }), query: 'alpha beta', tokenizer, evidenceMaxTokens: EVIDENCE })
  expect(calls).toBe(1)
  expect(ranked).toHaveLength(50)
  expect(ranked.every(row => row.segments.length === 4)).toBe(true)
  calls = 0
  expect(fuse([], { tokenizer, expansions: [{ name: 'expanded', order: ranked }] })).toHaveLength(50)
  expect(calls).toBe(1)
})

it('档位、命中项和分数照查询给的，各段只记录自己命中、且消息也命中的词', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, 'beta')]
  for (const given of [candidate(1, { tier: 'all', matched: ['alpha', 'beta'], matchedTermCount: 2, score: -7 }), candidate(1, { tier: 'substring', matched: ['alpha', 'beta'], matchedTermCount: 2, score: -7 })]) {
    const result = rankMessages({ candidates: [given], messageOf: read(rows), query: 'alpha beta alpha', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ tier: given.tier, matched: ['alpha', 'beta'], matchedTermCount: 2, score: -7 })
    expect(result[0]!.segments.map(s => s.matched)).toEqual([['alpha'], ['beta']])
  }
  const onlyAlpha = rankMessages({ candidates: [candidate(1, { tier: 'partial', matched: ['alpha'] })], messageOf: read(rows), query: 'alpha beta', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })[0]!
  expect(onlyAlpha.segments.map(s => [s.segment, s.matched])).toEqual([[0, ['alpha']]])
})
it('给出的段按命中项数从多到少、再按段号排，对不上的段不给', () => {
  const rows = [hit(1, 0, 'beta'), hit(1, 1, 'alpha'), hit(1, 2, 'alpha beta'), hit(1, 3, 'other')]
  const result = rankMessages({ candidates: [candidate(1, { matched: ['alpha', 'beta'], matchedTermCount: 2, score: -5 })], messageOf: read(rows), query: 'alpha beta', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })[0]!
  expect(result.score).toBe(-5)
  expect(result.segments.map(s => [s.segment, s.matched])).toEqual([[2, ['alpha', 'beta']], [0, ['beta']], [1, ['alpha']]])
})
it('三段消息只有一段命中时总段数仍为三；总段数取补读交回的，不是读到的段数', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, 'other'), hit(1, 2, 'other')]
  const result = rankMessages({ candidates: [candidate(1)], messageOf: read(rows), query: 'alpha', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })[0]!
  expect(result.segments.map(s => s.segment)).toEqual([0])
  expect(result.segmentCount).toBe(3)
  expect(rankMessages({ candidates: [candidate(1)], messageOf: read(rows, 40), query: 'alpha', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })[0]!.segmentCount).toBe(40)
})
it('补读只剩一部分段时在剩下的段里挑，分数和命中项不变', () => {
  const result = rankMessages({ candidates: [candidate(1, { matched: ['alpha', 'beta'], matchedTermCount: 2, score: -100 })], messageOf: read([hit(1, 1, 'beta')]), query: 'alpha beta', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })[0]!
  expect(result.score).toBe(-100)
  expect(result.matched).toEqual(['alpha', 'beta'])
  expect(result.segments.map(s => [s.segment, s.matched])).toEqual([[1, ['beta']]])
})
it('段逐项全不匹配时给第 0 段、段的命中词为空，档位和命中项不变；融合接受空命中词', () => {
  const only = hit(1, 0, 'İstanbul')
  const query = 'istanbul'
  expect(termMatchesOf(only.text, query, dictionary)).toEqual(['none'])
  const ranked = rankMessages({ candidates: [candidate(1, { tier: 'partial', matched: [], matchedTermCount: 0, score: -2 })], messageOf: read([only]), query, tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
  expect(ranked).toHaveLength(1)
  expect(ranked[0]).toMatchObject({ tier: 'partial', matched: [], matchedTermCount: 0, score: -2, segmentCount: 1 })
  expect(ranked[0]!.segments).toEqual([{ ...only, matched: [] }])
  const indexed = rankMessages({ candidates: [candidate(1, { tier: 'all', matched: ['istanbul'], score: -2 })], messageOf: read([only, hit(1, 1, 'other')]), query, tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
  expect(indexed[0]).toMatchObject({ tier: 'all', matched: ['istanbul'], matchedTermCount: 1, score: -2, segmentCount: 2 })
  expect(indexed[0]!.segments).toEqual([{ ...only, matched: [] }])

  const supplement = hit(1, 1, 'istanbul')
  const supplemented = rankMessages({ candidates: [candidate(1, { tier: 'all', matched: ['istanbul'], score: -2 })], messageOf: read([only, supplement]), query, tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
  expect(supplemented[0]!.segments).toEqual([{ ...supplement, matched: ['istanbul'] }])

  const expansions = [{ name: 'expanded', order: ranked }]
  const expanded = fuse([], { originalQuery: query, expansions })
  const original = fuse(ranked, { originalQuery: query })
  const shared = fuse(ranked, { originalQuery: query, expansions })
  for (const result of [expanded, original, shared]) {
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ tier: 'partial', matched: [], matchedTermCount: 0, originalMatched: [] })
    expect(result[0]!.segments).toEqual([{ ...only, matched: [] }])
  }
})
it('挑段的文字量到上限后，后面的候选给第 0 段、命中词为空，一条不丢；第一条一定挑段', () => {
  const rows = (seq: number) => [hit(seq, 0, 'other ' + '字'.repeat(90)), hit(seq, 1, 'alpha ' + '字'.repeat(90))]
  const candidates = [1, 2, 3].map(seq => candidate(seq, { score: -seq }))
  const ranked = rankMessages({ candidates, messageOf: target => ({ segments: rows(target.seq), segmentCount: 2 }), query: 'alpha', tokenizer: dictionary, evidenceMaxTokens: 1 })
  expect(ranked.map(m => [m.seq, m.tier, m.matched, m.score])).toEqual([[1, 'all', ['alpha'], -1], [2, 'all', ['alpha'], -2], [3, 'all', ['alpha'], -3]])
  expect(ranked.map(m => m.segments.map(s => [s.segment, s.matched]))).toEqual([[[1, ['alpha']]], [[0, []]], [[0, []]]])
})
it('词典档和降级档都照查询给的档位，段的命中词照逐项匹配', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, '抄写锁定')]
  for (const tokenizer of [dictionary, degraded]) {
    const result = rankMessages({ candidates: [candidate(1, { tier: 'substring', matched: ['alpha', '写锁'], matchedTermCount: 2 })], messageOf: read(rows), query: 'alpha 写锁', tokenizer, evidenceMaxTokens: EVIDENCE })[0]!
    expect(result.tier).toBe('substring')
    expect(result.segments.map(s => s.matched)).toEqual([['alpha'], ['写锁']])
  }
})
it('补读为空时丢掉消息、后面的照常，补读抛错时原样抛出', () => {
  const input = { candidates: [candidate(1), candidate(2)], query: 'alpha', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE }
  expect(rankMessages({ ...input, messageOf: target => target.seq === 1 ? { segments: [], segmentCount: 0 } : { segments: [hit(2, 0, 'alpha')], segmentCount: 1 } }).map(m => m.seq)).toEqual([2])
  const error = new Error('补读失败')
  expect(() => rankMessages({ ...input, messageOf: () => { throw error } })).toThrow(error)
  try { rankMessages({ ...input, messageOf: () => { throw error } }) } catch (actual) { expect(actual).toBe(error) }
})

describe('消息原话顺序', () => {
  it('放宽时消息按查询给的顺序输出，段的先后只数保留项', () => {
    const rows = [hit(1, 0, 'alpha beta'), hit(1, 1, 'gamma'), hit(2, 0, 'gamma')]
    const candidates = [candidate(2, { tier: 'partial', matched: ['gamma'], matchedTermCount: 1 }), candidate(1, { tier: 'partial', matched: ['alpha', 'beta', 'gamma'], matchedTermCount: 1 })]
    const ranked = rankMessages({ candidates, messageOf: s => ({ segments: rows.filter(r => r.seq === s.seq), segmentCount: 2 }), query: 'alpha beta gamma', relaxedTerms: ['gamma'], tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
    expect(ranked.map(r => [r.seq, r.matchedTermCount])).toEqual([[2, 1], [1, 1]])
    expect(ranked[1]!.matched).toEqual(['alpha', 'beta', 'gamma'])
    expect(ranked[1]!.segments.map(s => [s.segment, s.matched])).toEqual([[1, ['gamma']], [0, ['alpha', 'beta']]])
  })
})
it('空顺序和无全中消息为弱，任一全中消息使首轮不弱', () => {
  expect(isWeakOrder([])).toBe(true)
  expect(isWeakOrder([{ tier: 'substring' }, { tier: 'partial' }])).toBe(true)
  expect(isWeakOrder([{ tier: 'substring' }, { tier: 'all' }])).toBe(false)
})
it('原话路从一递增名次并保留指定权重和消息身份', () => {
  const order = [message(2), message(1)]
  expect(dialogueLaneOf(order, 'expanded', 0.5)).toEqual({ name: 'expanded', weight: 0.5, items: order.map((m, i) => ({ id: key(m), target: key(m), rank: i + 1 })) })
  expect(dialogueLaneOf(order, 'original').weight ?? 1).toBe(1)
})
it('记忆投给同轮最前消息，丢掉无候选轮且同路重复只计最好名次', () => {
  const order = [message(2, { turnSeq: 0 }), message(1, { turnSeq: 0 })]
  const lane = memory([0, 99, 0])
  const projected = projectMemoryLane(lane, order)
  expect(projected).toEqual({ ...lane, items: [{ ...lane.items[0]!, target: key(order[0]!) }, { ...lane.items[2]!, target: key(order[0]!) }] })
  const result = fuseLanes([projected])
  expect(result).toHaveLength(1)
  expect(result[0]!.score).toBe(1 / 61)
  expect(result[0]!.sources).toHaveLength(2)
})
it('只有首轮时顺序不变，加入记忆时按记忆名次融合且无固定头部', () => {
  const order = [message(1), message(2), message(3)]
  expect(fuse(order).map(m => [m.seq, m.rank, m.via, m.originalMatched])).toEqual(order.map((m, rank) => [m.seq, rank, ['original'], m.matched]))
  expect(fuse(order, { memory: memory([3]) }).map(m => m.seq)).toEqual([3, 1, 2])
})
it('扩查把后排抬高时仍固定首轮前三条，扩查独有消息也进入结果', () => {
  const original = [1, 2, 3, 4, 5].map(n => message(n))
  const result = fuse(original, { expansions: [{ name: 'expanded', order: [message(5), message(6), message(4)] }] })
  expect(result.map(m => m.seq)).toEqual([1, 2, 3, 5, 4, 6])
  expect(result.find(m => m.seq === 6)!.via).toEqual(['expanded'])
})
it('首轮为空时记忆投到扩查命中的轮', () => {
  const result = fuse([], { expansions: [{ name: 'expanded', order: [message(1), message(2)] }], memory: memory([2, 99]) })
  expect(result.map(m => [m.seq, m.via])).toEqual([[2, ['memory', 'expanded']], [1, ['expanded']]])
})
it('同轮第五条经扩查超过第四条时记忆投给第五条', () => {
  const original = [1, 2, 3, 4, 5].map(n => message(n, { turnSeq: n >= 4 ? 4 : n }))
  const result = fuse(original, { expansions: [{ name: 'expanded', order: [original[4]!] }], memory: memory([4]) })
  expect(result.map(m => m.seq)).toEqual([1, 2, 3, 5, 4])
  expect(result.find(m => m.seq === 5)!.via).toContain('memory')
  expect(result.find(m => m.seq === 4)!.via).not.toContain('memory')
})
it('跨路段按归属路在前追加，保留归属判档并合并同段的命中词', () => {
  const owner = message(1, { tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, segments: [part(2), part(0, 'alpha')] })
  const expanded = message(1, { tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7, segments: [part(1, 'beta', ['beta']), part(0, 'alpha', ['beta'])] })
  const last = message(1, { segments: [part(3), part(1)] })
  const input = { expansions: [{ name: 'first', order: [expanded] }, { name: 'second', order: [last] }] }
  const snapshot = structuredClone({ owner, input })
  const result = fuse([owner], input)
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, originalMatched: ['alpha'] })
  expect(result[0]!.segments.map(s => s.segment)).toEqual([2, 0, 1, 3])
  expect(result[0]!.segments[1]).toMatchObject({ matched: ['alpha', 'beta'] })
  expect(result[0]!.segments[2]!.matched).toEqual(['beta', 'alpha'])
  expect({ owner, input }).toEqual(snapshot)
  const expansionOnly = fuse([], input)[0]!
  expect(expansionOnly).toMatchObject({ tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7 })
  expect(expansionOnly.segments.map(s => s.segment)).toEqual([1, 0, 3])
})
it('扩查全中保留自己的档位，相对首轮只记录实际出现的检索项', () => {
  const expanded = message(1, { matched: ['gamma', 'delta'], matchedTermCount: 2, segments: [part(0, 'gamma delta alpha', ['gamma', 'delta'])] })
  const result = fuse([], { expansions: [{ name: 'expanded', order: [expanded] }] })[0]!
  expect(result.tier).toBe('all')
  expect(result.matched).toEqual(['gamma', 'delta'])
  expect(result.originalMatched).toEqual(['alpha'])
})
it('扩查两路各命中一段时，首轮命中词取全部段的并集并按首轮查询排序', () => {
  const rows = [hit(1, 0, 'gamma beta'), hit(1, 1, 'delta alpha')]
  const first = rankMessages({ candidates: [candidate(1, { matched: ['gamma'] })], messageOf: read(rows), query: 'gamma', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
  const second = rankMessages({ candidates: [candidate(1, { matched: ['delta'] })], messageOf: read(rows), query: 'delta', tokenizer: dictionary, evidenceMaxTokens: EVIDENCE })
  const result = fuse([], { originalQuery: 'alpha beta', expansions: [{ name: 'first', order: first }, { name: 'second', order: second }] })
  expect(result).toHaveLength(1)
  expect(result[0]!.segments).toEqual([
    { ...rows[0]!, matched: ['gamma'] },
    { ...rows[1]!, matched: ['delta'] },
  ])
  expect(result[0]!.matched).toEqual(['gamma'])
  expect(result[0]!.originalMatched).toEqual(['alpha', 'beta'])
})
it.each([1, 2, 3, 4, 5])('种子 %i 的 200 组融合保持消息唯一、集合完整和结果确定', seed => {
  const next = nextOf(seed)
  for (let i = 0; i < 200; i++) {
    const pool = Array.from({ length: 1 + next(12) }, (_, seq) => message(seq, { sessionId: next(2) ? 's' : 'other', turnSeq: Math.floor(seq / 2) }))
    const order = () => pool.filter(() => next(3) > 0).map(m => ({ m, sort: next(1000) })).sort((a, b) => a.sort - b.sort).map(x => x.m)
    const original = order()
    const expansions = Array.from({ length: next(4) }, (_, j) => ({ name: `expanded-${j}`, order: order() }))
    const input = { expansions, ...(next(2) ? { memory: memory([0, 1, 99]) } : {}) }
    const result = fuse(original, input)
    const identities = result.map(key)
    expect(new Set(identities).size).toBe(identities.length)
    expect(new Set(identities)).toEqual(new Set([...original, ...expansions.flatMap(e => e.order)].map(key)))
    expect(fuse(original, input)).toEqual(result)
  }
})
