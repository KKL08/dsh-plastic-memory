import { describe, expect, it } from 'vitest'
import { rankSegments, rankMessages, fuseLanes, RRF_K } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { buildWindows, DIALOGUE_MAX_WINDOWS } from '../src/search/dialogue-windows.ts'
import { estimateTokens } from '../src/snapshot.ts'
import type { DialogueNeighbors, DialogueHit } from '../src/storage/dialogue-records.ts'
import * as format from '../src/search/dialogue-format.ts'

const hit = (sessionId: string, seq: number, text: string, score = -1, segment = 0): DialogueHit => ({
  sessionId, turnSeq: seq - 1, seq, segment, text, score, speaker: 'user', at: undefined, cwd: '/p', isSubagent: false,
})

function rank(candidates: DialogueHit[], tokenizer: DialogueTokenizer, query = 'alpha beta', all = candidates) {
  return rankMessages({
    candidates, tokenizer, query,
    messageOf: target => all.filter(row => row.sessionId === target.sessionId && row.seq === target.seq),
  })
}

function fill(order: ReturnType<typeof rank>, budgetTokens: number, neighbors = new Map<string, DialogueNeighbors>()) {
  return buildWindows({
    messages: order.map((message, rank) => ({ ...message, rank, via: ['original'], originalMatched: message.matched })),
    neighbors, budgetTokens, attachedTurns: new Set(), given: new Set(), alreadyGiven: new Set(),
    costOf: segment => estimateTokens(segment.text), maxWindows: DIALOGUE_MAX_WINDOWS,
  })
}

it('六段按档位和相关度排列，强命中排在弱命中前', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = ['alpha', 'alpha beta', 'beta', 'other', 'alpha beta alpha', 'neither'].map(text => ({ text }))
  const ranked = rankSegments(rows, 'alpha beta', tokenizer)
  expect(ranked.map(r => r.segment.text)).toEqual(['alpha beta', 'alpha beta alpha', 'alpha', 'beta', 'other', 'neither'])
  expect(ranked[0]!.matched).toEqual(['alpha', 'beta'])
})
it('消息分数取最好的候选段，同消息多段的分数不累加', async () => {
  const tokenizer = await dialogueTokenizer()
  const order = rank([hit('a', 20, 'alpha beta', -2), hit('a', 10, 'alpha beta'), hit('b', 10, 'alpha beta', -3), hit('a', 20, 'alpha beta', -2, 1)], tokenizer)
  expect(order.map(m => [m.sessionId, m.seq, m.score])).toEqual([['b', 10, -3], ['a', 20, -2], ['a', 10, -1]])
  expect(order[1]!.segments.map(segment => segment.segment)).toEqual([0, 1])
})

it('第一名的下一段装不下时保留已装命中，后续消息全计省略', async () => {
  const tokenizer = await dialogueTokenizer()
  const first = hit('a', 10, 'alpha beta', -3)
  const rows = [first, hit('a', 10, 'alpha beta ' + '长'.repeat(100), -2, 1), hit('a', 20, 'alpha beta', -2), hit('b', 10, 'alpha beta')]
  const result = fill(rank(rows, tokenizer), 2 * estimateTokens(first.text))
  expect(result.units.map(row => [row.seq, row.segment, row.text])).toEqual([[10, 0, first.text]])
  expect(result.windows[0]!.messages[0]).toMatchObject({ givenSegments: 1, segmentCount: 2 })
  expect(result.omitted).toBe(2)
})

it('第一名首个候选段装不下时不跳到短段，消息计为未装入', async () => {
  const tokenizer = await dialogueTokenizer()
  const result = fill(rank([hit('a', 10, 'alpha beta ' + '长'.repeat(100), -2), hit('a', 10, 'alpha beta', -1, 1)], tokenizer), estimateTokens('alpha beta'))
  expect(result.units).toEqual([])
  expect(result.windows).toEqual([])
  expect(result.omitted).toBe(1)
})

it('命中按候选段分数争预算，窗口里再按段号排列', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('s', 10, 'alpha beta', -3, 2), hit('s', 10, 'alpha beta', -2, 0), hit('s', 10, '无关段', -1, 1)]
  const order = rank(rows.slice(0, 2), tokenizer, 'alpha beta', rows)
  const budget = estimateTokens('alpha beta')
  expect(fill(order, budget).windows[0]!.messages[0]).toMatchObject({ givenSegments: 1, segmentCount: 3, segments: [{ segment: 2 }] })
  const result = fill(order, 2 * budget)
  expect(result.units.map(segment => segment.segment)).toEqual([2, 0])
  expect(result.windows[0]!.messages[0]!.segments.map(segment => [segment.segment, segment.gapBefore])).toEqual([[0, false], [2, true]])
  expect(result.omitted).toBe(0)
})

it('一条长消息的三段弱命中排在另一条强命中之后', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('weak', 1, 'alpha', -100), hit('weak', 1, 'alpha', -100, 1), hit('weak', 1, 'alpha', -100, 2), hit('strong', 1, 'alpha beta', -1)]
  expect(rank(rows, tokenizer).map(message => message.sessionId)).toEqual(['strong', 'weak'])
})

it('窗口消息按序号呈现，时间倒序不改变对话顺序', async () => {
  const tokenizer = await dialogueTokenizer()
  const earlier = { ...hit('s', 10, 'alpha beta'), at: 2000 }
  const later = { ...hit('s', 20, 'alpha beta', -2), at: 1000 }
  const result = fill(rank([earlier, later], tokenizer), 20, new Map([
    [JSON.stringify(['s', 20]), { before: { ...earlier, segmentCount: 1 } }],
    [JSON.stringify(['s', 10]), { after: { ...later, segmentCount: 1 } }],
  ]))
  expect(result.units.map(segment => segment.seq)).toEqual([20, 10])
  expect(result.windows[0]!.messages.map(message => message.seq)).toEqual([10, 20])
})

it('命中用完预算时不给邻居', async () => {
  const tokenizer = await dialogueTokenizer()
  const result = fill(rank([hit('s', 1, 'alpha beta')], tokenizer), estimateTokens('alpha beta'),
    new Map([[JSON.stringify(['s', 1]), { after: { ...hit('s', 2, '邻'), segmentCount: 1 } }]]))
  expect(result.units.map(segment => [segment.seq, segment.isHit])).toEqual([[1, true]])
})

it('中文跨词二元组命中按子串档，完整词命中排在前面', async () => {
  const tokenizer = await dialogueTokenizer()
  const result = rankSegments([{ text: '抄写锁定' }, { text: '写锁' }], '写锁', tokenizer)
  expect(result.map(r => r.tier)).toEqual(['all', 'substring'])
})

it('第一名的八个命中段超预算时只给装得下的命中，后续会话没有保留预算', async () => {
  const tokenizer = await dialogueTokenizer()
  const text = 'alpha beta ' + '甲'.repeat(480)
  const rows = [...Array.from({ length: 8 }, (_, i) => hit('a', 10, text, -10 + i, i)), hit('b', 10, text)]
  const result = fill(rank(rows, tokenizer), 5 * estimateTokens(text))
  expect(result.units.map(s => [s.sessionId, s.segment])).toEqual([['a', 0], ['a', 1], ['a', 2], ['a', 3], ['a', 4]])
  expect(result.windows[0]!.messages[0]).toMatchObject({ givenSegments: 5, segmentCount: 8 })
  expect(result.omitted).toBe(1)
})

it('不自动补入第一名未匹配的段，后续按名次继续装命中', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('a', 10, 'alpha beta', -10), hit('a', 10, '乙', -100, 1), hit('b', 10, 'alpha beta', -2), hit('b', 20, 'alpha beta')]
  const order = rank(rows.filter(row => row.segment === 0), tokenizer, 'alpha beta', rows)
  const result = fill(order, 3 * estimateTokens('alpha beta'))
  expect(result.units.map(s => [s.sessionId, s.seq, s.segment])).toEqual([['a', 10, 0], ['b', 10, 0], ['b', 20, 0]])
})

it('装入邻居不会抢占后续命中的预算', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('a', 10, 'alpha beta', -3), hit('a', 20, 'alpha beta'), hit('b', 10, 'alpha beta')]
  const order = rank(rows, tokenizer)
  const budget = 3 * estimateTokens('alpha beta')
  const plain = fill(order, budget)
  const withNeighbor = fill(order, budget, new Map([
    [JSON.stringify(['a', 10]), { before: { ...hit('a', 5, '邻'), segmentCount: 1 } }],
  ]))
  expect(plain.units.map(unit => [unit.sessionId, unit.seq, unit.isHit])).toEqual([['a', 10, true], ['a', 20, true], ['b', 10, true]])
  expect(withNeighbor.units).toEqual(plain.units)
})

it('子串提示说明关键词都出现且不判命中弱', () => {
  expect(format.DIALOGUE_SUBSTRING_FALLBACK_NOTE).toContain('关键词都出现了，但有的不是完整的词')
  expect(format.DIALOGUE_SUBSTRING_FALLBACK_NOTE).not.toContain('命中弱')
})
it('逐词计数以消息为单位并列出常见词和当前会话范围', () => {
  expect(format.dialogueTermHitNote([{ label: '部署', count: 2 }, { label: '写锁', count: 0 }])).toBe('各关键词在范围内出现的消息条数：部署 2 条、写锁 0 条。范围内一条都没命中的：写锁。')
  expect(format.dialogueTermHitNote([{ label: '部署', count: 2 }], ['部署'], true)).toBe('各关键词在范围内出现的消息条数：部署 2 条（含这次对话）。太常见、没有用来放宽的：部署。')
  expect(format.dialogueTermHitNote([])).toBeUndefined()
})
it('缺口标记独占一行以区分原文连续段', () => {
  expect(format.DIALOGUE_SEGMENT_GAP).toBe('\n……\n')
})

describe('多路按名次融合', () => {
  const lane = (name: string, targets: string[]) => ({ name, items: targets.map((target, i) => ({ id: `${name}-${i}`, target, rank: i + 1 })) })

  it('只用名次合并（k=60）：两路都命中的消息排在只有一路命中的前面', () => {
    expect(RRF_K).toBe(60)
    const fused = fuseLanes([lane('dialogue', ['a', 'b', 'c']), lane('memory', ['c'])])
    expect(fused.map(f => f.target)).toEqual(['c', 'a', 'b'])
    expect(fused[0]!.score).toBeCloseTo(1 / 63 + 1 / 61)
    expect(fused[0]!.sources).toEqual([{ lane: 'memory', id: 'memory-0' }, { lane: 'dialogue', id: 'dialogue-2' }])
  })

  it('一路里同一目标有几个候选：按最好的那个算一次名次，不累加', () => {
    const dialogue = { name: 'dialogue', items: [{ id: 'x0', target: 'a', rank: 1 }, { id: 'x1', target: 'a', rank: 2 }, { id: 'y', target: 'b', rank: 3 }] }
    const fused = fuseLanes([dialogue])
    expect(fused.map(f => [f.target, f.score])).toEqual([['a', 1 / 61], ['b', 1 / 63]])
  })

  it('按候选给的名次算分：并列的分数相同，名次有空缺时不往前挪', () => {
    const tied = fuseLanes([{ name: 'memory', items: [{ id: 'x', target: 'a', rank: 1 }, { id: 'y', target: 'b', rank: 1 }] }])
    expect(tied.map(f => f.score)).toEqual([1 / 61, 1 / 61])
    const sparse = fuseLanes([{ name: 'memory', items: [{ id: 'z', target: 'c', rank: 10 }] }])
    expect(sparse[0]!.score).toBe(1 / 70)
  })

  it('三路以上照样合并，原始分数不参与', () => {
    const fused = fuseLanes([lane('dialogue', ['a', 'b']), lane('memory', ['b', 'c']), lane('expansion', ['c', 'b'])])
    expect(fused.map(f => f.target)).toEqual(['b', 'c', 'a'])
    expect(fused.find(f => f.target === 'b')!.sources.map(s => s.lane)).toEqual(['memory', 'dialogue', 'expansion'])
  })

  it('哪一路的前几名固定是参数：换固定的那一路，头部跟着变', () => {
    const lanes = [lane('dialogue', ['a', 'b', 'c']), lane('memory', ['c', 'b'])]
    expect(fuseLanes(lanes).map(f => f.target)).toEqual(['c', 'b', 'a'])
    expect(fuseLanes(lanes, { lane: 'dialogue', count: 1 }).map(f => f.target)).toEqual(['a', 'c', 'b'])
    expect(fuseLanes(lanes, { lane: 'memory', count: 1 }).map(f => f.target)).toEqual(['c', 'b', 'a'])
  })
})
