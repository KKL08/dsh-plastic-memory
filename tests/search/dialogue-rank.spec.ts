import { describe, expect, it } from 'vitest'
import { fusionInputOf } from '../../src/tools/dialogue-search.ts'
import { fuseMessages, messageKey, rankSegments, rankMessages, fuseLanes, termMatchesOf, dialogueTerms, RRF_K, type DialogueQueryCandidate, type DialogueSegment } from '../../src/search/dialogue-rank.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { buildWindows, DIALOGUE_MAX_WINDOWS } from '../../src/search/dialogue-windows.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import type { DialogueNeighbors, DialogueSegmentRecord } from '../../src/storage/dialogue-records.ts'
import * as format from '../../src/search/dialogue-format.ts'

type Hit = DialogueSegmentRecord & { score: number }
const hit = (sessionId: string, seq: number, text: string, score = -1, segment = 0): Hit => ({
  sessionId, turnSeq: seq - 1, seq, segment, text, score, speaker: 'user', at: undefined,
})
const segmentOf = ({ score: _score, ...segment }: Hit): DialogueSegmentRecord => segment
const sameMessage = (a: { sessionId: string; seq: number }, b: { sessionId: string; seq: number }) => a.sessionId === b.sessionId && a.seq === b.seq
const EVIDENCE = 200_000

/** 查询那一步交回的消息顺序（夹具）：全中在前，缺词的命中项多的在前，再按分数、时间倒序（缺时间排最后）、会话、序号倒序。 */
const queryOrder = (a: DialogueQueryCandidate, b: DialogueQueryCandidate) => Number(a.tier !== 'all') - Number(b.tier !== 'all') ||
  b.matchedTermCount - a.matchedTermCount || a.score - b.score || (b.at ?? -Infinity) - (a.at ?? -Infinity) || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0) || b.seq - a.seq
/** 按查询那一步的口径造候选（夹具，不是被测代码）：同一消息的段归成一条，分数取最好的段，含全部检索项的算全中，按查询的顺序排；再交给挑段。 */
function rank(hits: Hit[], tokenizer: DialogueTokenizer, query = 'alpha beta', all = hits) {
  const terms = [...new Set(dialogueTerms(query, tokenizer))]
  const firsts = hits.filter((h, i) => hits.findIndex(other => sameMessage(other, h)) === i)
  const candidates = firsts.map((first): DialogueQueryCandidate => {
    const rows = all.filter(row => sameMessage(row, first))
    const matches = termMatchesOf(rows.map(row => row.text).join(' '), query, tokenizer)
    const matched = terms.filter((_, i) => matches[i] !== 'none')
    return { sessionId: first.sessionId, seq: first.seq, turnSeq: first.turnSeq, at: first.at, speaker: first.speaker,
      tier: matched.length === terms.length ? 'all' : 'partial', matched, matchedTermCount: matched.length,
      score: Math.min(...hits.filter(row => sameMessage(row, first)).map(row => row.score)) }
  }).sort(queryOrder)
  return rankMessages({
    candidates, tokenizer, query, evidenceMaxTokens: EVIDENCE,
    messageOf: target => {
      const segments = all.filter(row => sameMessage(row, target)).sort((a, b) => a.segment - b.segment).map(segmentOf)
      return { segments, segmentCount: segments.length }
    },
  })
}

function fill(order: ReturnType<typeof rank>, budgetTokens: number, neighbors = new Map<string, DialogueNeighbors>()) {
  return buildWindows({
    messages: order.map((message, rank) => ({ ...message, rank, via: ['original'], isPureSemantic: false, originalMatched: message.matched })), fillMessages: [],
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
it('挑段保持查询给的消息顺序和分数，同消息多段都挑出', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('a', 20, 'alpha beta'), hit('a', 20, 'alpha beta', -1, 1), hit('a', 10, 'alpha beta'), hit('b', 10, 'alpha beta')]
  const given = (sessionId: string, seq: number, score: number): DialogueQueryCandidate =>
    ({ sessionId, seq, turnSeq: seq - 1, at: undefined, speaker: 'user', tier: 'all', matched: ['alpha', 'beta'], matchedTermCount: 2, score })
  const order = rankMessages({ candidates: [given('a', 10, -1), given('b', 10, -3), given('a', 20, -2)], tokenizer, query: 'alpha beta', evidenceMaxTokens: EVIDENCE,
    messageOf: target => { const segments = rows.filter(row => sameMessage(row, target)).map(segmentOf); return { segments, segmentCount: segments.length } } })
  expect(order.map(m => [m.sessionId, m.seq, m.score])).toEqual([['a', 10, -1], ['b', 10, -3], ['a', 20, -2]])
  expect(order[2]!.segments.map(segment => segment.segment)).toEqual([0, 1])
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

it('第一名首个命中段装不下时不跳到短段，消息计为未装入', async () => {
  const tokenizer = await dialogueTokenizer()
  const result = fill(rank([hit('a', 10, 'alpha beta ' + '长'.repeat(100), -2), hit('a', 10, 'alpha beta', -1, 1)], tokenizer), estimateTokens('alpha beta'))
  expect(result.units).toEqual([])
  expect(result.windows).toEqual([])
  expect(result.omitted).toBe(1)
})

it('命中段按命中项数、再按段号争预算，窗口里再按段号排列', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('s', 10, 'alpha beta', -3, 2), hit('s', 10, 'alpha', -2, 0), hit('s', 10, '无关段', -1, 1)]
  const order = rank(rows.slice(0, 2), tokenizer, 'alpha beta', rows)
  const budget = estimateTokens('alpha beta')
  expect(fill(order, budget).windows[0]!.messages[0]).toMatchObject({ givenSegments: 1, segmentCount: 3, segments: [{ segment: 2 }] })
  const result = fill(order, 2 * budget)
  expect(result.units.map(segment => segment.segment)).toEqual([2, 0])
  expect(result.windows[0]!.messages[0]!.segments.map(segment => [segment.segment, segment.gapBefore])).toEqual([[0, false], [2, true]])
  expect(result.omitted).toBe(0)
})

it('挑段不按段数重排：三段命中的消息排在后面时仍在后面', async () => {
  const tokenizer = await dialogueTokenizer()
  const rows = [hit('strong', 1, 'alpha beta', -1), hit('weak', 1, 'alpha', -100), hit('weak', 1, 'alpha', -100, 1), hit('weak', 1, 'alpha', -100, 2)]
  const given = (sessionId: string, tier: DialogueQueryCandidate['tier'], matched: string[]): DialogueQueryCandidate =>
    ({ sessionId, seq: 1, turnSeq: 0, at: undefined, speaker: 'user', tier, matched, matchedTermCount: matched.length, score: -1 })
  const order = rankMessages({ candidates: [given('strong', 'all', ['alpha', 'beta']), given('weak', 'partial', ['alpha'])], tokenizer, query: 'alpha beta', evidenceMaxTokens: EVIDENCE,
    messageOf: target => { const segments = rows.filter(row => sameMessage(row, target)).map(segmentOf); return { segments, segmentCount: segments.length } } })
  expect(order.map(message => [message.sessionId, message.segments.length])).toEqual([['strong', 1], ['weak', 3]])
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

it.each([['正常分词', false], ['降级分词', true]] as const)('检索项切词后为空（部首补充区如 ⺀ 这类字符）时不算命中任何段（%s）', async (_mode, isDegraded) => {
  if (isDegraded) resetJieba({ async importJieba() { throw new Error('词典不可用') }, readMainDictionary() { return Buffer.from('') } })
  try {
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    expect(tokenizer.degraded).toBe(isDegraded)
    // ⺀ 照样出一个 c 列短语，短语里却切不出词；索引那边这样的短语一行都不中，挑段这边也不能把它当命中
    const texts = ['alpha', '部署 alpha', '!!!', '⺀']
    expect(texts.map(text => termMatchesOf(text, '⺀ alpha', tokenizer)[0])).toEqual(['none', 'none', 'none', 'none'])
    expect(rankSegments(texts.map(text => ({ text })), '⺀ alpha', tokenizer).map(r => [r.segment.text, r.tier, r.matched])).toEqual([
      ['alpha', 'partial', ['alpha']], ['部署 alpha', 'partial', ['alpha']], ['!!!', 'partial', []], ['⺀', 'partial', []],
    ])
  } finally { resetJieba() }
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
  expect(format.dialogueTermHitNote([{ label: '部署', count: 2 }], ['部署'], true)).toBe('各关键词在范围内出现的消息条数：部署 2 条（计数包含当前上下文里的消息）。太常见、没有用来放宽的：部署。')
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
    const fused = fuseLanes([lane('dialogue', ['a', 'b']), lane('memory', ['b', 'c']), lane('semantic', ['c', 'b'])])
    expect(fused.map(f => f.target)).toEqual(['b', 'c', 'a'])
    expect(fused.find(f => f.target === 'b')!.sources.map(s => s.lane)).toEqual(['memory', 'dialogue', 'semantic'])
  })

  it('任一路的第一名都能被双路命中超过', () => {
    const lanes = [lane('dialogue', ['a', 'b', 'c']), lane('memory', ['c', 'b'])]
    expect(fuseLanes(lanes).map(f => f.target)).toEqual(['c', 'b', 'a'])
  })
})

async function fuseSemantic(texts: string[], semanticIds: string, fillCount = 0) {
  const tokenizer = await dialogueTokenizer()
  const messages = rank(texts.map((text, i) => hit('abcdef'[i], 1, text)), tokenizer)
  const order = (ids: string, text: string) => [...ids].map(id => rank([hit(id, 1, text)], tokenizer)[0]!)
  const semantic = order(semanticIds, '相关原话')
  const retrieval = { messages, fillCount }
  const lanes = fusionInputOf(retrieval, semantic)
  const fused = fuseMessages(lanes)
  return { fused, ids: fused.map(m => m.sessionId).join(''), fillKeys: lanes.fillKeys }
}

it('向量可以把缺词第四条或全中第五条提到最前', async () => {
  const partial = Array(4).fill('alpha')
  expect((await fuseSemantic(partial, 'd')).ids).toBe('dabc')
  expect((await fuseSemantic(Array(5).fill('alpha beta'), 'e')).ids).toBe('eabcd')
})

it('向量也命中的补位消息只按新路计分，仍保留原来的关键词证据', async () => {
  const texts = ['alpha beta', 'alpha', 'alpha', 'alpha', 'alpha']
  const { fused, ids, fillKeys } = await fuseSemantic(texts, 'bc', 4)
  expect(ids).toBe('abdce')
  expect([...fillKeys]).toEqual([messageKey(fused[2]), messageKey(fused[4])])
  for (const i of [1, 3]) expect(fused[i]).toMatchObject({ via: ['semantic'], matched: ['alpha'] })
})

it('向量与原查询重合不占五条纯语义名额，纯语义消息没有关键词证据', async () => {
  const { fused, ids } = await fuseSemantic(['alpha'], 'abcdefg')
  expect(ids).toBe('abcdef')
  expect(fused[0].via).toEqual(['original', 'semantic'])
  expect(fused[3]).toMatchObject({ tier: 'partial', matched: [], originalMatched: [], via: ['semantic'] })
  expect((await fuseSemantic([], 'abcdefgh')).ids).toBe('abcde')
})

it('六条向量独有消息有的含查询词，仍只留记忆投影后排名前五的消息', async () => {
  const tokenizer = await dialogueTokenizer()
  const semantic = [...'abcdef'].map((id, i) => rank([hit(id, 1, i % 2 ? '相关原话' : 'alpha')], tokenizer)[0]!)
  const memory = { name: 'memory', items: [{ id: 'm', target: JSON.stringify(['f', 0]), rank: 1 }] }
  const fused = fuseMessages({ ...fusionInputOf({ messages: [], fillCount: 0 }, semantic), memory })
  expect(fused.map(m => m.sessionId)).toEqual(['f', 'a', 'b', 'c', 'd'])
  expect(fused.every(m => m.isPureSemantic && m.originalMatched.length === 0)).toBe(true)
  expect(fused[1].matched).toEqual(['alpha'])
})

it('向量找到、关键词一路漏给的命中按向量的先后接在关键词候选后面，不占五条纯语义名额', async () => {
  const tokenizer = await dialogueTokenizer()
  const of = (ids: string) => [...ids].map(id => rank([hit(id, 1, 'xyz'.includes(id) ? '漏给的 alpha' : '相关原话')], tokenizer)[0]!)
  const semantic = of('ybxcdefgz')
  const allSegments = (m: { sessionId: string }) => ({ segments: semantic.find(s => s.sessionId === m.sessionId)!.segments, segmentCount: 1 })
  const missedHit = (segments: readonly DialogueSegment[]) => segments[0]!.text.includes('漏给') ? { matched: ['alpha'], segments: [{ ...segments[0]!, segment: 7, matched: ['alpha'] }] } : undefined
  const lanes = fusionInputOf({ messages: of('ab'), fillCount: 0, evidence: { allSegments }, missedHit }, semantic)
  expect(lanes.original.map(m => m.sessionId).join('')).toBe('abyxz')
  const fused = fuseMessages(lanes)
  expect(fused.filter(m => m.isPureSemantic).map(m => m.sessionId).join('')).toBe('cdefg')
  expect(fused.map(m => m.sessionId)).toEqual(expect.arrayContaining(['x', 'y', 'z']))
  // 挑出的含词段排在向量命中的段前面
  expect(fused.find(m => m.sessionId === 'x')!.segments.map(s => s.segment)).toEqual([7, 0])
})

it('原话关键词和向量等权，同名次关键词在前，纯向量第一超过关键词第二', async () => {
  expect((await fuseSemantic(['alpha', 'alpha'], 'c')).ids).toBe('acb')
})

it('原话关键词第一全中，第二同时是向量第一时排到最前', async () => {
  expect((await fuseSemantic(['alpha beta', 'alpha beta'], 'b')).ids).toBe('ba')
})

describe('融合时各路的权重', () => {
  const lanes = (weight?: number) => [
    { name: 'dialogue', items: [{ id: 's1', target: 't1', rank: 2 }] },
    { name: 'semantic', items: [{ id: 's2', target: 't2', rank: 1 }], ...(weight === undefined ? {} : { weight }) },
  ]
  it('权重低的一路名次再靠前，也排在原查询那一路后面', () => {
    const fused = fuseLanes(lanes(0.5))
    expect(fused.map(f => f.target)).toEqual(['t1', 't2'])
    expect(fused[1]!.score).toBeCloseTo(0.5 / (RRF_K + 1), 12)
    expect(fused[0]!.score).toBeCloseTo(1 / (RRF_K + 2), 12)
  })
  it('不给权重和给 1 一样', () => {
    expect(fuseLanes(lanes())).toEqual(fuseLanes(lanes(1)))
    expect(fuseLanes(lanes()).map(f => f.target)).toEqual(['t2', 't1'])
  })
})
