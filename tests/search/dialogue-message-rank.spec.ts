import { beforeAll, describe, expect, it } from 'vitest'
import { createSegmentRanker, termMatchesOf, rankSegments, createDialoguePicker, dialogueLaneOf, projectMemoryLane, fuseMessages, fuseLanes } from '../../src/search/dialogue-rank.ts'
import type { DialogueMessageCandidate, DialogueMessageSegment, FuseMessagesInput, FusionLane } from '../../src/search/dialogue-rank.ts'
import { dialogueTokenizer, words } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueSegmentRecord } from '../../src/storage/dialogue-records.ts'
import type { SearchTier } from '../../src/search/ranking.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'
import { estimateTokens } from '../../src/snapshot.ts'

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
const message = (seq: number, overrides: Partial<DialogueMessageCandidate> = {}): DialogueMessageCandidate => ({ sessionId: 's', seq, turnSeq: seq, at: undefined, speaker: 'user', tier: 'all', matched: ['alpha'], matchedTermCount: 1, score: -1, segments: [{ ...part(0), seq, turnSeq: seq }], segmentCount: 1, ...overrides })
const key = (row: { sessionId: string; seq: number }) => JSON.stringify([row.sessionId, row.seq])
const memory = (turns: number[]): FusionLane => ({ name: 'memory', items: turns.map((turnSeq, i) => ({ id: `m${i}`, target: JSON.stringify(['s', turnSeq]), rank: i + 1 })) })
const fuse = (original: DialogueMessageCandidate[], rest: Partial<FuseMessagesInput> = {}) => fuseMessages({ original, promotedFillKeys: new Set(), ...rest })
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
describe('挑段', () => {
  const rows = [hit(1, 0, 'beta'), hit(1, 1, 'alpha'), hit(1, 2, 'alpha beta'), hit(1, 3, 'other')]
  const pickOf = (maxTokens = 200_000) => {
    const pick = createDialoguePicker<string>(maxTokens, words => [...words])
    return (hits: string[], kept?: string[]) => pick(rows, hits, word => rows.flatMap((row, i) => row.text.includes(word) ? [i] : []), kept)
      .map(segment => [segment.segment, segment.matched])
  }
  it('命中项多的段在前，再按段号，对不上的段不给', () => {
    expect(pickOf()(['alpha', 'beta'])).toEqual([[2, ['alpha', 'beta']], [0, ['beta']], [1, ['alpha']]])
  })
  it('缺词时先后只数保留的项，标注仍给全部命中', () => {
    expect(pickOf()(['alpha', 'beta'], ['alpha'])).toEqual([[1, ['alpha']], [2, ['alpha', 'beta']], [0, ['beta']]])
  })
  it('文字量用完后，后面的消息只给第 0 段', () => {
    const pick = pickOf(1)
    expect(pick(['alpha'])).toEqual([[1, ['alpha']], [2, ['alpha']]])
    expect(pick(['alpha'])).toEqual([[0, []]])
  })
})
it('融合接受没有命中词的消息', () => {
  const empty = message(1, { tier: 'partial', matched: [], matchedTermCount: 0, segments: [part(0, 'other', [])] })
  for (const result of [fuse([], { semantic: [empty] }), fuse([empty]), fuse([empty], { semantic: [empty] })]) {
    expect(result).toHaveLength(1)
    expect(result[0]).toMatchObject({ matched: [], originalMatched: [], segments: [{ matched: [] }] })
  }
})
it('原话路从一递增名次并保留指定权重和消息身份', () => {
  const order = [message(2), message(1)]
  expect(dialogueLaneOf(order, 'semantic', 0.5)).toEqual({ name: 'semantic', weight: 0.5, items: order.map((m, i) => ({ id: key(m), target: key(m), rank: i + 1 })) })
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
it('向量能把后排抬到最前，向量独有消息也进入结果', () => {
  const original = [1, 2, 3, 4, 5].map(n => message(n))
  const result = fuse(original, { semantic: [message(5), message(6), message(4)] })
  expect(result.map(m => m.seq)).toEqual([5, 4, 1, 2, 6, 3])
  expect(result.find(m => m.seq === 6)!.via).toEqual(['semantic'])
})
it('首轮为空时记忆投到向量命中的轮', () => {
  const result = fuse([], { semantic: [message(1), message(2)], memory: memory([2, 99]) })
  expect(result.map(m => [m.seq, m.via])).toEqual([[2, ['memory', 'semantic']], [1, ['semantic']]])
})
it('同轮第五条经向量超过第四条时记忆投给第五条', () => {
  const original = [1, 2, 3, 4, 5].map(n => message(n, { turnSeq: n >= 4 ? 4 : n }))
  const result = fuse(original, { semantic: [original[4]!], memory: memory([4]) })
  expect(result.map(m => m.seq)).toEqual([5, 1, 2, 3, 4])
  expect(result.find(m => m.seq === 5)!.via).toContain('memory')
  expect(result.find(m => m.seq === 4)!.via).not.toContain('memory')
})
it('跨路段按归属路在前追加，保留归属判档并合并同段的命中词', () => {
  const owner = message(1, { tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, segments: [part(2), part(0, 'alpha')] })
  const vectorHit = message(1, { tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7, segments: [part(1, 'beta', ['beta']), part(0, 'alpha', ['beta'])] })
  const last = message(1, { segments: [part(3), part(1)] })
  const input = { semantic: [vectorHit, last] }
  const snapshot = structuredClone({ owner, input })
  const result = fuse([owner], input)
  expect(result).toHaveLength(1)
  expect(result[0]).toMatchObject({ tier: 'partial', score: -1, matched: ['alpha'], matchedTermCount: 1, segmentCount: 5, originalMatched: ['alpha'] })
  expect(result[0]!.segments.map(s => s.segment)).toEqual([2, 0, 1, 3])
  expect(result[0]!.segments[1]).toMatchObject({ matched: ['alpha', 'beta'] })
  expect(result[0]!.segments[2]!.matched).toEqual(['beta', 'alpha'])
  expect({ owner, input }).toEqual(snapshot)
  const semanticOnly = fuse([], input)[0]!
  expect(semanticOnly).toMatchObject({ tier: 'all', score: -100, matched: ['beta'], matchedTermCount: 9, segmentCount: 7 })
  expect(semanticOnly.segments.map(s => s.segment)).toEqual([1, 0, 3])
})
it.each([1, 2, 3, 4, 5])('种子 %i 的 200 组融合保持消息唯一、集合完整和结果确定', seed => {
  const next = nextOf(seed)
  for (let i = 0; i < 200; i++) {
    const pool = Array.from({ length: 1 + next(12) }, (_, seq) => message(seq, { sessionId: next(2) ? 's' : 'other', turnSeq: Math.floor(seq / 2) }))
    const order = () => pool.filter(() => next(3) > 0).map(m => ({ m, sort: next(1000) })).sort((a, b) => a.sort - b.sort).map(x => x.m)
    const original = order()
    const semantic = order()
    // 这批消息都有关键词证据，原查询之外的按向量也找到的补位消息传入，全部参与融合。
    const promotedFillKeys = new Set(semantic.filter(m => !original.includes(m)).map(key))
    const input = { semantic, promotedFillKeys, ...(next(2) ? { memory: memory([0, 1, 99]) } : {}) }
    const result = fuse(original, input)
    const identities = result.map(key)
    expect(new Set(identities).size).toBe(identities.length)
    expect(new Set(identities)).toEqual(new Set([...original, ...semantic].map(key)))
    expect(fuse(original, input)).toEqual(result)
  }
})
