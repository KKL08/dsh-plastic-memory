import { beforeAll, describe, expect, it } from 'vitest'
import { createSegmentRanker, termMatchesOf, rankSegments, rankMessages, compareDialogueMessages, isWeakOrder, dialogueLaneOf, projectMemoryLane, fuseMessages, fuseLanes } from '../src/search/dialogue-rank.ts'
import type { DialogueMessageCandidate, DialogueMessageSegment, FuseMessagesInput, FusionLane } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer, words } from '../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import type { DialogueHit } from '../src/storage/dialogue-records.ts'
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
const hit = (seq: number, segment: number, text: string, score = -1, sessionId = 's'): DialogueHit => ({ sessionId, seq, turnSeq: seq, segment, text, score, at: undefined, speaker: 'user', cwd: undefined, isSubagent: false })
const part = (segment: number, text = 'alpha', isCandidate = true, matched = ['alpha']): DialogueMessageSegment => ({ ...hit(1, segment, text), isCandidate, matched })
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
    const score = 'score' in segment && typeof segment.score === 'number' ? segment.score : -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort((a, b) => tiers[a.tier] - tiers[b.tier] || a.score - b.score).map(({ score: _score, ...row }) => row)
}
it.each([1, 2, 3])('种子 %i 的 100 组随机段和查询逐项保持段排序结果', seed => {
  const next = nextOf(seed)
  const vocabulary = ['alpha', 'beta', '写锁', '抄写锁定', '山', '山水', 'getUserName', 'get_user_name', 'café_name', 'ＡＬＰＨＡ', 'q́bar', 'foo_q́bar', '不存在', '的', '"', '\0']
  for (let i = 0; i < 100; i++) {
    const text = () => Array.from({ length: 1 + next(6) }, () => vocabulary[next(vocabulary.length)]!).join(' ')
    const query = text()
    const rows = Array.from({ length: 1 + next(8) }, (_, id) => ({ id, text: text(), ...(i % 2 === 0 ? { score: -next(4) } : {}) }))
    for (const tokenizer of [dictionary, degraded]) expect(rankSegments(rows, query, tokenizer)).toEqual(referenceRankSegments(rows, query, tokenizer))
  }
})
it('五十条四段消息共用一次查询分词，扩查消息对首轮也只分词一次', () => {
  let calls = 0
  const tokenizer = { ...dictionary, match(query: string) { calls++; return dictionary.match(query) } }
  const rows = Array.from({ length: 50 }, (_, seq) => Array.from({ length: 4 }, (_, segment) => hit(seq, segment, segment % 2 ? 'beta' : 'alpha')))
  const ranked = rankMessages({ candidates: rows.map(row => row[0]!), messageOf: row => rows[row.seq]!, query: 'alpha beta', tokenizer })
  expect(calls).toBe(1)
  expect(ranked).toHaveLength(50)
  expect(ranked.every(row => row.segments.length === 4)).toBe(true)
  calls = 0
  expect(fuse([], { tokenizer, expansions: [{ name: 'expanded', order: ranked }] })).toHaveLength(50)
  expect(calls).toBe(1)
})

it('同一消息的两个整词段合成全中，各段只记录自己的命中词', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, 'beta')]
  const result = rankMessages({ candidates: rows, messageOf: () => rows, query: 'alpha beta alpha', tokenizer: dictionary })
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ tier: 'all', matched: ['alpha', 'beta'], matchedTermCount: 2 })
  expect(result[0]!.segments.map(s => s.matched)).toEqual([['alpha'], ['beta']])
})
it('补读段补齐检索项，候选按分数排在补读段之前且补读不打分', () => {
  const rows = [hit(1, 0, 'beta', -100), hit(1, 1, 'alpha', -2), hit(1, 2, 'alpha', -5), hit(1, 3, 'beta', -200)]
  const result = rankMessages({ candidates: [rows[1]!, rows[2]!], messageOf: () => [rows[3]!, rows[1]!, rows[0]!, rows[2]!], query: 'alpha beta', tokenizer: dictionary })[0]!
  expect(result.matched).toEqual(['alpha', 'beta'])
  expect(result.score).toBe(-5)
  expect(result.segments.map(s => [s.segment, s.isCandidate])).toEqual([[2, true], [1, true], [0, false], [3, false]])
})
it('三段消息只有一段命中时总段数仍为三', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, 'other'), hit(1, 2, 'other')]
  const result = rankMessages({ candidates: [rows[0]!], messageOf: () => rows, query: 'alpha', tokenizer: dictionary })[0]!
  expect(result.segments.map(s => s.segment)).toEqual([0])
  expect(result.segmentCount).toBe(3)
})
it('补读里消失的候选不贡献分数或命中段', () => {
  const rows = [hit(1, 0, 'alpha', -100), hit(1, 1, 'beta', -2)]
  const result = rankMessages({ candidates: rows, messageOf: () => [rows[1]!], query: 'alpha beta', tokenizer: dictionary })[0]!
  expect(result.score).toBe(-2)
  expect(result.matched).toEqual(['beta'])
  expect(result.segments.map(s => s.segment)).toEqual([1])
})
it('候选段逐项全不匹配时仍保留，补读命中参与判档且融合接受空命中词', () => {
  const candidate = hit(1, 1, 'İstanbul', -2)
  const query = 'istanbul'
  expect(termMatchesOf(candidate.text, query, dictionary)).toEqual(['none'])
  const ranked = rankMessages({ candidates: [candidate], messageOf: () => [candidate], query, tokenizer: dictionary })
  expect(ranked).toHaveLength(1)
  expect(ranked[0]).toMatchObject({ tier: 'partial', matched: [], matchedTermCount: 0, score: -2, segmentCount: 1 })
  expect(ranked[0]!.segments).toEqual([{ ...candidate, matched: [], isCandidate: true }])

  const supplement = hit(1, 0, 'istanbul', -100)
  const supplemented = rankMessages({ candidates: [candidate], messageOf: () => [supplement, candidate], query, tokenizer: dictionary })
  expect(supplemented).toHaveLength(1)
  expect(supplemented[0]).toMatchObject({ tier: 'all', matched: ['istanbul'], matchedTermCount: 1, score: -2, segmentCount: 2 })
  expect(supplemented[0]!.segments).toEqual([
    { ...candidate, matched: [], isCandidate: true },
    { ...supplement, matched: ['istanbul'], isCandidate: false },
  ])

  const expansions = [{ name: 'expanded', order: ranked }]
  const expanded = fuse([], { originalQuery: query, expansions })
  const original = fuse(ranked, { originalQuery: query })
  const shared = fuse(ranked, { originalQuery: query, expansions })
  for (const result of [expanded, original, shared]) {
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ tier: 'partial', matched: [], matchedTermCount: 0, originalMatched: [] })
    expect(result[0]!.segments).toEqual([{ ...candidate, matched: [], isCandidate: true }])
  }
})
it('候选段全部从补读中消失时，即使补读段命中也不返回消息', () => {
  const candidates = [hit(1, 0, 'alpha', -2), hit(1, 1, 'beta', -3)]
  const remaining = hit(1, 2, 'alpha beta')
  expect(rankMessages({ candidates, messageOf: () => [remaining], query: 'alpha beta', tokenizer: dictionary })).toEqual([])
})
it('整词与二元组合并在词典档为子串档，在降级档为全中', () => {
  const rows = [hit(1, 0, 'alpha'), hit(1, 1, '抄写锁定')]
  for (const tokenizer of [dictionary, degraded]) {
    const result = rankMessages({ candidates: rows, messageOf: () => rows, query: 'alpha 写锁', tokenizer })[0]!
    expect(result.tier).toBe(tokenizer.degraded ? 'all' : 'substring')
    expect(result.segments.map(s => s.matched)).toEqual([['alpha'], ['写锁']])
  }
})
it('补读为空时丢掉消息，补读抛错时原样抛出', () => {
  const input = { candidates: [hit(1, 0, 'alpha')], query: 'alpha', tokenizer: dictionary }
  expect(rankMessages({ ...input, messageOf: () => [] })).toEqual([])
  const error = new Error('补读失败')
  expect(() => rankMessages({ ...input, messageOf: () => { throw error } })).toThrow(error)
  try { rankMessages({ ...input, messageOf: () => { throw error } }) } catch (actual) { expect(actual).toBe(error) }
})

describe('消息原话顺序', () => {
  it.each([
    ['档位', { tier: 'all', score: 0 }, { tier: 'substring', score: -100 }],
    ['子串优于缺词', { tier: 'substring', score: 0 }, { tier: 'partial', score: -100 }],
    ['缺词数', { tier: 'partial', matchedTermCount: 2, score: 0 }, { tier: 'partial', matchedTermCount: 1, score: -100 }],
    ['分数', { score: -2, at: 1 }, { score: -1, at: 2 }],
    ['时间', { at: 2, sessionId: 'z' }, { at: 1, sessionId: 'a' }],
    ['缺失时间', { at: 1, sessionId: 'z' }, { at: undefined, sessionId: 'a' }],
    ['会话', { sessionId: 'a', seq: 1 }, { sessionId: 'b', seq: 2 }],
    ['消息序号', { seq: 2 }, { seq: 1 }],
    ['全中不比命中数', { matchedTermCount: 1, score: -2 }, { matchedTermCount: 2, score: -1 }],
  ] as Array<[string, Partial<DialogueMessageCandidate>, Partial<DialogueMessageCandidate>]>)('%s 决定先后时不受后续排序键影响', (_label, a, b) => {
    const first = message(1, a), second = message(1, b)
    expect(compareDialogueMessages(first, second)).toBeLessThan(0)
    expect(compareDialogueMessages(second, first)).toBeGreaterThan(0)
    expect(compareDialogueMessages(first, first)).toBe(0)
  })
  it('放宽命中数只计参与词，消息按原话顺序输出', () => {
    const rows = [hit(1, 0, 'alpha beta', -100), hit(2, 0, 'gamma', -1)]
    const ranked = rankMessages({ candidates: rows, messageOf: s => rows.filter(r => r.seq === s.seq), query: 'alpha beta gamma', relaxedTerms: ['gamma'], tokenizer: dictionary })
    expect(ranked.map(r => [r.seq, r.matchedTermCount])).toEqual([[2, 1], [1, 0]])
    expect(ranked[1]!.matched).toEqual(['alpha', 'beta'])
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
it('跨路段按归属路在前追加，保留归属判档并合并同段的候选标记和命中词', () => {
  const owner = message(1, { tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, segments: [part(2), part(0, 'alpha', false)] })
  const expanded = message(1, { tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7, segments: [part(1, 'beta', true, ['beta']), part(0, 'alpha', true, ['beta'])] })
  const last = message(1, { segments: [part(3), part(1)] })
  const input = { expansions: [{ name: 'first', order: [expanded] }, { name: 'second', order: [last] }] }
  const snapshot = structuredClone({ owner, input })
  const result = fuse([owner], input)
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, originalMatched: ['alpha'] })
  expect(result[0]!.segments.map(s => s.segment)).toEqual([2, 0, 1, 3])
  expect(result[0]!.segments[1]).toMatchObject({ isCandidate: true, matched: ['alpha', 'beta'] })
  expect(result[0]!.segments[2]!.matched).toEqual(['beta', 'alpha'])
  expect({ owner, input }).toEqual(snapshot)
  const expansionOnly = fuse([], input)[0]!
  expect(expansionOnly).toMatchObject({ tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7 })
  expect(expansionOnly.segments.map(s => s.segment)).toEqual([1, 0, 3])
})
it('扩查全中保留自己的档位，相对首轮只记录实际出现的检索项', () => {
  const expanded = message(1, { matched: ['gamma', 'delta'], matchedTermCount: 2, segments: [part(0, 'gamma delta alpha', true, ['gamma', 'delta'])] })
  const result = fuse([], { expansions: [{ name: 'expanded', order: [expanded] }] })[0]!
  expect(result.tier).toBe('all')
  expect(result.matched).toEqual(['gamma', 'delta'])
  expect(result.originalMatched).toEqual(['alpha'])
})
it('扩查两路各命中一段时，首轮命中词取全部段的并集并按首轮查询排序', () => {
  const rows = [hit(1, 0, 'gamma beta'), hit(1, 1, 'delta alpha')]
  const first = rankMessages({ candidates: [rows[0]!], messageOf: () => rows, query: 'gamma', tokenizer: dictionary })
  const second = rankMessages({ candidates: [rows[1]!], messageOf: () => rows, query: 'delta', tokenizer: dictionary })
  const result = fuse([], { originalQuery: 'alpha beta', expansions: [{ name: 'first', order: first }, { name: 'second', order: second }] })
  expect(result).toHaveLength(1)
  expect(result[0]!.segments).toEqual([
    { ...rows[0]!, matched: ['gamma'], isCandidate: true },
    { ...rows[1]!, matched: ['delta'], isCandidate: true },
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
