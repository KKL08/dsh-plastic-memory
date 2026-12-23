import { expect, it } from 'vitest'
import { buildWindows, trimWindows, DIALOGUE_MAX_WINDOWS, NEIGHBOR_MAX_CHARS } from '../../src/search/dialogue-windows.ts'
import type { BuildWindowsInput, DialogueWindowFill } from '../../src/search/dialogue-windows.ts'
import { segmentKey } from '../../src/search/dialogue-rank.ts'
import type { DialogueMessageSegment, FusedDialogueMessage } from '../../src/search/dialogue-rank.ts'
import type { DialogueNeighbor, DialogueNeighbors } from '../../src/storage/dialogue-records.ts'

const messageKey = (row: { sessionId: string; seq: number }) => JSON.stringify([row.sessionId, row.seq])
const turnKey = (row: { sessionId: string; turnSeq: number }) => JSON.stringify([row.sessionId, row.turnSeq])
const part = (seq: number, segment = 0, text = '甲', sessionId = 's', matched = ['甲']): DialogueMessageSegment => ({ sessionId, seq, turnSeq: seq, segment, text, speaker: 'user', at: undefined, matched })
const message = (seq: number, rank = 0, sessionId = 's', overrides: Partial<FusedDialogueMessage> = {}): FusedDialogueMessage => ({ sessionId, seq, rank, turnSeq: seq, at: undefined, speaker: 'user', tier: 'all', matched: ['甲'], matchedTermCount: 1, score: -1, segments: [part(seq, 0, '甲', sessionId)], segmentCount: 1, via: ['original'], isPureSemantic: false, originalMatched: ['甲'], ...overrides })
const neighbor = (seq: number, sessionId = 's', text = '旁'): DialogueNeighbor => ({ ...part(seq, 0, text, sessionId), segmentCount: 1 })
function neighborsFor(messages: readonly FusedDialogueMessage[], sequences: Record<string, number[]>): Map<string, DialogueNeighbors> {
  return new Map(messages.map(m => {
    const rows = sequences[m.sessionId]!
    const before = rows.filter(seq => seq < m.seq).reverse()
    const after = rows.filter(seq => seq > m.seq)
    return [messageKey(m), { before: before[0] === undefined ? undefined : neighbor(before[0], m.sessionId), beforeBeyond: before[1], after: after[0] === undefined ? undefined : neighbor(after[0], m.sessionId), afterBeyond: after[1] }]
  }))
}
const inputOf = (messages: readonly FusedDialogueMessage[], rest: Partial<BuildWindowsInput> = {}): BuildWindowsInput => ({ messages, fillMessages: [], neighbors: new Map(), budgetTokens: 1000, attachedTurns: new Set(), given: new Set(), alreadyGiven: new Set(), costOf: s => [...s.text].length, maxWindows: DIALOGUE_MAX_WINDOWS, ...rest })
const hitsOf = (fill: DialogueWindowFill) => fill.units.filter(u => u.isHit).map(u => [u.sessionId, u.seq, u.segment])
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

it('覆盖重叠和紧邻的消息合窗，隔一条和不同会话的消息分窗', () => {
  for (const [seq, expected] of [[4, 1], [5, 1], [6, 2]] as const) {
    const messages = [message(2), message(seq, 1)]
    expect(buildWindows(inputOf(messages, { neighbors: neighborsFor(messages, { s: range(0, 8) }) })).windows).toHaveLength(expected)
  }
  const messages = [message(2), message(2, 1, 'other')]
  expect(buildWindows(inputOf(messages, { neighbors: neighborsFor(messages, { s: range(0, 5), other: range(0, 5) }) })).windows).toHaveLength(2)
})
it('靠后的桥接消息把两侧连成一个窗口', () => {
  const messages = [message(2), message(8, 1), message(5, 19)]
  const fill = buildWindows(inputOf(messages, { neighbors: neighborsFor(messages, { s: range(0, 10) }) }))
  expect(fill.windows).toHaveLength(1)
  expect(fill.windows[0]!.rank).toBe(0)
  expect(fill.windows[0]!.messages.filter(m => m.isHit).map(m => m.seq)).toEqual([2, 5, 8])
})
it('只留最好的几个窗口，靠后的同窗命中不另占名额', () => {
  const spaced = Array.from({ length: DIALOGUE_MAX_WINDOWS + 1 }, (_, i) => 2 + i * 10)
  const messages = [...spaced, 3].map((seq, rank) => message(seq, rank))
  const fill = buildWindows(inputOf(messages, { neighbors: neighborsFor(messages, { s: range(0, spaced.at(-1)! + 3) }) }))
  expect(fill.windows.map(w => w.rank)).toEqual(Array.from({ length: DIALOGUE_MAX_WINDOWS }, (_, i) => i))
  expect(hitsOf(fill).map(h => h[1])).toEqual([...spaced.slice(0, DIALOGUE_MAX_WINDOWS), 3])
  expect(fill.omitted).toBe(1)
})
it('三十条相邻命中只占一窗，另一会话的第二名先装', () => {
  const messages = [message(1), message(1, 1, 'other'), ...range(2, 30).map(seq => message(seq, seq))]
  const neighbors = neighborsFor(messages, { s: range(0, 31), other: range(0, 2) })
  const full = buildWindows(inputOf(messages, { neighbors }))
  expect(full.windows).toHaveLength(2)
  expect(full.windows[0]!.messages.filter(m => m.isHit)).toHaveLength(30)
  expect(hitsOf(buildWindows(inputOf(messages, { neighbors, budgetTokens: 2 })))).toEqual([['s', 1, 0], ['other', 1, 0]])
})
it('两个名额预算按全局名次装，第二十名的同窗消息不挤占第二名', () => {
  const messages = [message(3), message(1, 1, 'other'), message(2, 19)]
  const neighbors = neighborsFor(messages, { s: range(0, 5), other: range(0, 2) })
  const fill = buildWindows(inputOf(messages, { neighbors, budgetTokens: 2 }))
  expect(hitsOf(fill)).toEqual([['s', 3, 0], ['other', 1, 0]])
  expect(fill.omitted).toBe(1)
})
it('命中先于邻居装，同窗输出按对话顺序并保留各自融合信息', () => {
  const messages = [message(3), message(1, 1, 'other'), message(2, 19, 's', { tier: 'partial', via: ['expanded'], originalMatched: [] })]
  const neighbors = neighborsFor(messages, { s: range(0, 5), other: range(0, 2) })
  const full = buildWindows(inputOf(messages, { neighbors }))
  expect(full.windows[0]!.messages.filter(m => m.isHit).map(m => m.seq)).toEqual([2, 3])
  expect(full.windows[0]!.messages.find(m => m.seq === 2)).toMatchObject({ rank: 19, tier: 'partial', via: ['expanded'], originalMatched: [] })
  const tight = buildWindows(inputOf(messages, { neighbors, budgetTokens: 3 }))
  expect(tight.units).toHaveLength(3)
  expect(tight.units.every(u => u.isHit)).toBe(true)
})
it('已附消息和独立命中按同一名次争预算', () => {
  const first = message(1), attached = message(3, 1)
  const fill = buildWindows(inputOf([first, attached], { attachedTurns: new Set([turnKey(attached)]), budgetTokens: 1 }))
  expect(hitsOf(fill)).toEqual([['s', 1, 0]])
  expect(fill.merged).toEqual([])
  expect(fill.omitted).toBe(1)
})
it('已附全词消息只合并正文，缺词消息和已附轮邻居都不输出', () => {
  const independent = message(1), attached = message(10, 1), partial = message(20, 2, 's', { tier: 'partial' })
  const neighborInAttached = { ...neighbor(2), turnSeq: attached.turnSeq }
  const neighbors = new Map<string, DialogueNeighbors>([[messageKey(independent), { after: neighborInAttached }], [messageKey(attached), { before: neighbor(9), after: neighbor(11) }]])
  const fill = buildWindows(inputOf([independent, attached, partial], { neighbors, attachedTurns: new Set([turnKey(attached), turnKey(partial)]) }))
  expect(hitsOf(fill)).toEqual([['s', 1, 0]])
  expect(fill.units.filter(u => !u.isHit)).toEqual([])
  expect(fill.merged).toEqual([{ ...attached.segments[0], hitTurnSeq: 10, isHit: true, isClipped: false, rank: 1, tier: 'all', via: ['original'], originalMatched: ['甲'], segmentCount: 1, costTokens: 1 }])
  expect(fill.omitted).toBe(0)
})
it('本次给过的段不计费，零费用段仍能在零预算里装入', () => {
  const a = message(1, 0, 's', { segments: [part(1), part(1, 1, '免')], segmentCount: 2 }), b = message(2, 1)
  const charged: string[] = []
  const fill = buildWindows(inputOf([a, b], { given: new Set([segmentKey(a.segments[0]!)]), budgetTokens: 0, costOf: s => { charged.push(s.text); return s.text === '免' ? 0 : 1 } }))
  expect(hitsOf(fill)).toEqual([['s', 1, 1]])
  expect(charged).toEqual(['免', '甲'])
  expect(fill.usedTokens).toBe(0)
  expect(fill.omitted).toBe(1)
})
it('第二名命中装不下时停止装填，不再装更便宜的第三名', () => {
  const messages = [message(1), message(2, 1, 's', { segments: [part(2, 0, '长命中')] }), message(3, 2)]
  const fill = buildWindows(inputOf(messages, { budgetTokens: 2 }))
  expect(hitsOf(fill)).toEqual([['s', 1, 0]])
  expect(fill.windows.map(w => w.messages.map(m => m.seq))).toEqual([[1]])
  expect(fill.usedTokens).toBe(1)
  expect(fill.omitted).toBe(2)
})
it('未装入命中的消息不带短邻居，邻居装不下后停止后续邻居', () => {
  const a = message(1), b = message(10, 1, 's', { segments: [part(10, 0, '很长的命中')] })
  const neighbors = new Map<string, DialogueNeighbors>([[messageKey(b), { before: neighbor(9) }]])
  const fill = buildWindows(inputOf([a, b], { neighbors, budgetTokens: 2 }))
  expect(fill.units.map(u => u.seq)).toEqual([1])
  expect(fill.omitted).toBe(1)
  const stopped = buildWindows(inputOf([a], { neighbors: new Map([[messageKey(a), { before: neighbor(0, 's', '很长的邻居'), after: neighbor(2) }]]), budgetTokens: 2 }))
  expect(stopped.units.map(u => u.seq)).toEqual([1])
})
it('非候选邻居的段在 given 里时不输出也不计费', () => {
  const hit = message(2), before = neighbor(1)
  const charged: string[] = []
  const fill = buildWindows(inputOf([hit], {
    neighbors: new Map([[messageKey(hit), { before }]]), given: new Set([segmentKey(before)]),
    costOf: s => { charged.push(s.text); return [...s.text].length },
  }))
  expect(fill.units.map(u => [u.seq, u.isHit])).toEqual([[2, true]])
  expect(fill.windows[0]!.messages.map(m => m.seq)).toEqual([2])
  expect(charged).toEqual(['甲'])
  expect(fill.usedTokens).toBe(1)
})
it('任何候选消息都不当邻居，包括未装入和名额之外的候选', () => {
  const a = message(1), b = message(2, 1, 's', { segments: [part(2, 0, '很长的命中')] })
  const fill = buildWindows(inputOf([a, b], { neighbors: new Map([[messageKey(a), { after: neighbor(2) }]]), budgetTokens: 2 }))
  expect(fill.units.map(u => u.seq)).toEqual([1])
  const attached = message(2, 1, 's', { tier: 'partial' })
  expect(buildWindows(inputOf([a, attached], { neighbors: new Map([[messageKey(a), { after: neighbor(2) }]]), attachedTurns: new Set([turnKey(attached)]) })).units.map(u => u.seq)).toEqual([1])
})
it('名额之外的窗口含相邻候选时，两条候选都不以邻居输出', () => {
  const others = range(1, DIALOGUE_MAX_WINDOWS)
  const messages = [...others.map((seq, rank) => message(seq, rank, `other${seq}`)), message(10, DIALOGUE_MAX_WINDOWS), message(11, DIALOGUE_MAX_WINDOWS + 1)]
  const neighbors = neighborsFor(messages.filter(m => m.sessionId === 's'), { s: range(9, 12) })
  const fill = buildWindows(inputOf(messages, { neighbors }))
  expect(fill.windows.map(w => w.sessionId)).toEqual(others.map(seq => `other${seq}`))
  expect(fill.units.filter(u => u.sessionId === 's')).toEqual([])
  expect(fill.omitted).toBe(2)
})
it('直接收尾独立段时保留前缀、重算命中词和费用', () => {
  const first = part(1, 0, '甲', 's', ['甲']), second = part(1, 1, '乙', 's', ['乙'])
  const fill: DialogueWindowFill = {
    windows: [{ sessionId: 's', rank: 0, messages: [{
      sessionId: 's', seq: 1, turnSeq: 1, at: undefined, speaker: 'user',
      isHit: true, rank: 0, tier: 'all', via: ['original'], originalMatched: ['甲', '乙'],
      segments: [first, second].map(s => ({ ...s, originalText: s.text, isClipped: false, gapBefore: false })),
      matched: ['甲', '乙'], segmentCount: 2, givenSegments: 2, gapBefore: false, adjacentSeqs: [],
    }] }],
    units: [first, second].map((s, i) => ({ ...s, isHit: true, isFull: true, windowRank: 0, ownerSeq: 1, costTokens: i })),
    merged: [], attachedHits: [], givenBefore: [{ sessionId: 'old', seq: 9 }], omitted: 0, omittedMerged: new Set(), usedTokens: 1, fillKeys: new Set(), fillUnits: 0,
  }
  const trimmed = trimWindows(fill, 1)
  expect(trimmed.units).toEqual([fill.units[0]])
  expect(trimmed.windows[0]!.messages[0]).toMatchObject({ matched: ['甲'], givenSegments: 1 })
  expect(trimmed.usedTokens).toBe(0)
  expect(trimmed.givenBefore).toEqual(fill.givenBefore)
  expect(trimWindows(fill, 0)).toEqual({ ...fill, windows: [], units: [], omitted: 1, usedTokens: 0 })
})
it('收尾裁掉的段先从补位那批扣，补位段数跟着减', () => {
  const full = message(1, 0, 's'), partial = message(1, 1, 't')
  const fill = buildWindows(inputOf([full], { fillMessages: [partial] }))
  expect(fill).toMatchObject({ units: [{ sessionId: 's' }, { sessionId: 't' }], fillUnits: 1 })
  expect(trimWindows(fill, 2).fillUnits).toBe(1)
  expect(trimWindows(fill, 1).fillUnits).toBe(0)
  expect(trimWindows(fill, 0).fillUnits).toBe(0)
})
it.each([199, 200, 201, 400])('邻居有 %i 个码点时只给前二百码点，按输出文字计费', length => {
  const a = message(2), raw = '😀'.repeat(length)
  const fill = buildWindows(inputOf([a], { neighbors: new Map([[messageKey(a), { before: neighbor(1, 's', raw) }]]) }))
  const output = fill.windows[0]!.messages[0]!.segments[0]!
  expect(NEIGHBOR_MAX_CHARS).toBe(200)
  expect(output.text).toBe(length <= 200 ? raw : '😀'.repeat(200) + '…')
  expect(output.originalText).toBe(raw)
  expect(output.isClipped).toBe(length > 200)
  expect(fill.units[1]).toMatchObject({ text: raw, isFull: length <= 200, costTokens: length <= 200 ? length : 201 })
  expect(fill.usedTokens).toBe(1 + (length <= 200 ? length : 201))
})
it('全文给过的第一名不占窗口，部分给过的消息只装剩余段', () => {
  const messages = range(1, 6).map((seq, rank) => message(seq, rank, `s${seq}`))
  const fill = buildWindows(inputOf(messages, { alreadyGiven: new Set(messages[0]!.segments.map(segmentKey)) }))
  expect(fill.givenBefore).toEqual([{ sessionId: 's1', seq: 1 }])
  expect(fill.windows.map(w => w.sessionId)).toEqual(['s2', 's3', 's4', 's5', 's6'])
  expect(fill.omitted).toBe(0)
  const a = message(2, 0, 's', { segments: [part(2), part(2, 1)], segmentCount: 2 })
  const partial = buildWindows(inputOf([a], { neighbors: new Map([[messageKey(a), { before: neighbor(1) }]]), alreadyGiven: new Set([segmentKey(a.segments[0]!), segmentKey(neighbor(1))]) }))
  expect(hitsOf(partial)).toEqual([['s', 2, 1]])
  expect(partial.units).toHaveLength(1)
  expect(partial.windows[0]!.messages[0]!.givenSegments).toBe(1)
})
it('已附轮中上次给完的回答进入说明，本次给完的回答不重复说明', () => {
  const a = message(2, 0, 's', { turnSeq: 1, segments: [{ ...part(2), turnSeq: 1 }] }), b = message(3, 1, 's', { turnSeq: 1, segments: [{ ...part(3), turnSeq: 1 }] })
  const given = new Set([segmentKey(part(1)), segmentKey(a.segments[0]!)])
  const attachedTurns = new Set([turnKey(a)])
  const fill = buildWindows(inputOf([a, b], { given, attachedTurns, alreadyGiven: new Set(b.segments.map(segmentKey)) }))
  expect(fill.givenBefore).toEqual([{ sessionId: 's', seq: 3 }])
  expect(fill.merged).toEqual([])
  expect(fill.windows).toEqual([])
  expect(fill.omitted).toBe(0)
  expect([...given]).toEqual([segmentKey(part(1)), segmentKey(a.segments[0]!)])
  expect([...attachedTurns]).toEqual([turnKey(a)])
})
it('已附轮里缺词且命中段全给过的消息仍隐藏，不进入已给说明', () => {
  const partial = message(2, 0, 's', { tier: 'partial' })
  const fill = buildWindows(inputOf([partial], {
    attachedTurns: new Set([turnKey(partial)]), alreadyGiven: new Set(partial.segments.map(segmentKey)),
  }))
  expect(fill.givenBefore).toEqual([])
  expect(fill.merged).toEqual([])
  expect(fill.windows).toEqual([])
  expect(fill.units).toEqual([])
  expect(fill.omitted).toBe(0)
  expect(fill.usedTokens).toBe(0)
})
it('省略只数有待装段且一段未装的消息', () => {
  const messages = [message(1, 0, 's', { segments: [part(1), part(1, 1, '长段')], segmentCount: 2 }), message(10, 1), message(20, 2), message(30, 3, 's', { tier: 'partial' }), message(40, 4)]
  const fill = buildWindows(inputOf(messages, { budgetTokens: 1, maxWindows: 2, attachedTurns: new Set([turnKey(messages[3]!)]), alreadyGiven: new Set(messages[4]!.segments.map(segmentKey)) }))
  expect(fill.omitted).toBe(2)
  expect(fill.windows[0]!.messages[0]!.givenSegments).toBe(1)
  expect(fill.givenBefore).toEqual([{ sessionId: 's', seq: 40 }])
})
it('收尾按装入顺序去掉邻居再去命中，合并段与说明保持不变', () => {
  const a = message(2), b = message(10, 1), attached = message(20, 2)
  const fill = buildWindows(inputOf([a, b, attached], { neighbors: neighborsFor([a, b], { s: range(0, 12) }), attachedTurns: new Set([turnKey(attached)]) }))
  expect(fill.units.map(u => [u.seq, u.isHit])).toEqual([[2, true], [10, true], [1, false], [3, false], [9, false], [11, false]])
  const hits = trimWindows(fill, 2)
  expect(hits.units.every(u => u.isHit)).toBe(true)
  expect(hits.windows).toHaveLength(2)
  const first = trimWindows(fill, 1)
  expect(hitsOf(first)).toEqual([['s', 2, 0]])
  expect(first.windows).toHaveLength(1)
  expect(first.omitted).toBe(1)
  expect(first.merged).toEqual(fill.merged)
  expect(first.givenBefore).toEqual(fill.givenBefore)
  expect(first.usedTokens).toBe(2)
  expect(trimWindows(first, 0).omitted).toBe(2)
})
it('去尾按实际费用重算预算并按剩余段重算消息命中词', () => {
  const a = message(1, 0, 's', { segments: [part(1, 0, '免', 's', ['甲']), part(1, 1, '收费', 's', ['乙'])], segmentCount: 2 })
  const b = message(2, 1, 'other', { segments: [part(2, 0, '免', 'other')], matched: [] })
  const fill = buildWindows(inputOf([a, b], { costOf: s => s.text === '免' ? 0 : 3 }))
  expect(fill.usedTokens).toBe(3)
  expect(trimWindows(fill, 2).usedTokens).toBe(3)
  const first = trimWindows(fill, 1)
  expect(first.usedTokens).toBe(0)
  expect(first.windows[0]!.messages[0]).toMatchObject({ matched: ['甲'], givenSegments: 1, segmentCount: 2 })
})
it('去掉桥接正文后保留原窗口和断点，不补入第六个窗口', () => {
  const messages = [message(2), message(8, 1), ...range(1, 5).map((seq, i) => message(seq, i + 2, `other${seq}`)), message(5, 7)]
  const neighbors = neighborsFor(messages.filter(m => m.sessionId === 's'), { s: range(0, 10) })
  const fill = buildWindows(inputOf(messages, { neighbors }))
  const trimmed = trimWindows(fill, 6)
  expect(trimmed.windows).toHaveLength(5)
  expect(trimmed.windows[0]!.messages.map(m => [m.seq, m.gapBefore])).toEqual([[2, false], [8, true]])
  expect(trimmed.windows.some(w => w.sessionId === 'other5')).toBe(false)
  expect(trimmed.omitted).toBe(2)
})
it('相邻消息没有间隔，跳过中间消息后标记间隔', () => {
  const messages = [message(2), message(3, 1), message(5, 2)]
  const fill = buildWindows(inputOf(messages, { neighbors: neighborsFor(messages, { s: range(0, 6) }), budgetTokens: 3 }))
  expect(fill.windows[0]!.messages.map(m => [m.seq, m.gapBefore])).toEqual([[2, false], [3, false], [5, true]])
})
it.each(['装填', '收尾'])('%s时相邻工具命中之间没有用户或助手消息，不标间隔', stage => {
  const messages = [4, 5].map((seq, rank) => message(seq, rank, 's', {
    speaker: 'tool', segments: [{ ...part(seq), speaker: 'tool' }],
  }))
  const neighbors = new Map(messages.map(m => [messageKey(m), {
    before: { ...neighbor(3), speaker: 'assistant' }, after: { ...neighbor(6), speaker: 'assistant' },
  }]))
  const full = buildWindows(inputOf(messages, { neighbors }))
  const fill = stage === '收尾' ? trimWindows(full, 2) : full
  expect(fill.windows).toHaveLength(1)
  expect(fill.windows[0]!.messages.map(m => [m.seq, m.gapBefore])).toEqual(stage === '收尾'
    ? [[4, false], [5, false]] : [[3, false], [4, false], [5, false], [6, false]])
})
it.each(['装填', '收尾'])('%s时两条命中之间漏掉助手消息，仍标间隔', stage => {
  const messages = [4, 6].map((seq, rank) => message(seq, rank, 's', {
    speaker: 'tool', segments: [{ ...part(seq), speaker: 'tool' }],
  }))
  const neighbors = neighborsFor(messages, { s: [3, 5, 7] })
  for (const sides of neighbors.values()) {
    if (sides.before) sides.before.speaker = 'assistant'
    if (sides.after) sides.after.speaker = 'assistant'
  }
  const full = buildWindows(inputOf(messages, { neighbors, budgetTokens: stage === '收尾' ? 1000 : 2 }))
  const fill = stage === '收尾' ? trimWindows(full, 2) : full
  expect(fill.windows).toHaveLength(1)
  expect(fill.windows[0]!.messages.map(m => [m.seq, m.gapBefore])).toEqual([[4, false], [6, true]])
})
it('没有邻居表或条目时命中各自成窗，空输入交回空结果', () => {
  const fill = buildWindows(inputOf([message(1), message(2, 1)]))
  expect(fill.windows).toHaveLength(2)
  expect(fill.units.every(u => u.isHit)).toBe(true)
  expect(buildWindows(inputOf([]))).toEqual({ windows: [], units: [], merged: [], attachedHits: [], givenBefore: [], omitted: 0, omittedMerged: new Set(), usedTokens: 0, fillKeys: new Set(), fillUnits: 0 })
})
it('多段按输入顺序争预算，输出按段号并标记不连续处', () => {
  const a = message(1, 0, 's', { segments: [part(1, 2, '乙', 's', ['乙']), part(1, 0, '甲')], segmentCount: 3 })
  const fill = buildWindows(inputOf([a]))
  expect(fill.windows[0]!.messages[0]).toMatchObject({ segmentCount: 3, givenSegments: 2, matched: ['甲', '乙'] })
  expect(fill.windows[0]!.messages[0]!.segments.map(s => [s.segment, s.gapBefore, s.matched])).toEqual([[0, false, ['甲']], [2, true, ['乙']]])
  expect(hitsOf(buildWindows(inputOf([a], { budgetTokens: 1 })))).toEqual([['s', 1, 2]])
})
it('候选段没有匹配词时仍按命中装入', () => {
  const a = message(1, 0, 's', { matched: [], originalMatched: [], segments: [part(1, 0, '正文', 's', [])] })
  expect(buildWindows(inputOf([a])).windows[0]!.messages[0]).toMatchObject({ isHit: true, matched: [], givenSegments: 1 })
})
const nextOf = (seed: number) => (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
const randomInputs = [1, 2, 3, 4, 5].flatMap(seed => {
  const next = nextOf(seed)
  return range(1, 200).map(group => {
    const sequences = { s: 0, other: 0 }
    const messages = range(1, 1 + next(20)).map(() => {
      const sessionId = next(2) ? 's' : 'other'
      return { sessionId, seq: ++sequences[sessionId] }
    }).filter(() => next(3) > 0).map(({ sessionId, seq }, rank) => {
      const segments = range(0, next(4)).map(segment => part(seq, segment, '字'.repeat(1 + next(5)), sessionId, next(3) ? ['甲'] : []))
      return message(seq, rank, sessionId, { segments, segmentCount: segments.length, tier: next(3) ? 'all' : 'partial' })
    })
    const neighbors = neighborsFor(messages, { s: range(0, 25), other: range(0, 25) })
    const candidateKeys = new Set(messages.map(messageKey))
    const neighborMessages = [...neighbors.values()].flatMap(({ before, after }) => [before, after])
      .filter(n => n !== undefined).filter(n => !candidateKeys.has(messageKey(n)))
      .map(n => ({ ...n, segments: [n] }))
    const given = new Set<string>(), alreadyGiven = new Set<string>(), attachedTurns = new Set<string>()
    for (const m of [...messages, ...neighborMessages]) {
      if (next(5) === 0) attachedTurns.add(turnKey(m))
      for (const s of m.segments) {
        if (next(6) === 0) given.add(segmentKey(s))
        if (next(6) === 0) alreadyGiven.add(segmentKey(s))
      }
    }
    const input = inputOf(messages, { neighbors, given, alreadyGiven, attachedTurns, budgetTokens: next(50), maxWindows: 1 + next(5), costOf: s => s.seq % 7 === 0 ? 0 : [...s.text].length })
    return { seed, group, input }
  })
})
it.each(randomInputs)('种子 $seed 的第 $group 组（每种子 200 组）保持段唯一、预算和名额上限、邻居归属与确定性', ({ input }) => {
  const fill = buildWindows(input)
  const keys = [...fill.units, ...fill.merged].map(segmentKey)
  expect(new Set(keys).size).toBe(keys.length)
  for (const key of keys) {
    expect(input.given.has(key)).toBe(false)
    expect(input.alreadyGiven.has(key)).toBe(false)
  }
  expect(fill.usedTokens).toBeLessThanOrEqual(input.budgetTokens)
  expect(fill.windows.length).toBeLessThanOrEqual(input.maxWindows)
  expect(fill.usedTokens).toBe([...fill.units, ...fill.merged].reduce((sum, unit) => sum + unit.costTokens, 0))
  for (const unit of fill.units.filter(u => !u.isHit)) {
    expect(fill.units.some(hit => hit.isHit && hit.sessionId === unit.sessionId && hit.seq === unit.ownerSeq)).toBe(true)
    expect(input.messages.some(m => messageKey(m) === messageKey(unit))).toBe(false)
    expect(input.attachedTurns.has(turnKey(unit))).toBe(false)
  }
  const firstNeighbor = fill.units.findIndex(u => !u.isHit)
  if (firstNeighbor >= 0) expect(fill.units.slice(firstNeighbor).every(u => !u.isHit)).toBe(true)
  expect(buildWindows(input)).toEqual(fill)
  expect(trimWindows(fill, fill.units.length)).toEqual(fill)
})

it('已附轮的缺词消息已有段也不进入合并命中', () => {
  const hit = message(1, 0, 's', { tier: 'partial' })
  const fill = buildWindows(inputOf([hit], { attachedTurns: new Set([turnKey(hit)]), given: new Set(hit.segments.map(segmentKey)) }))
  expect(fill.attachedHits).toEqual([])
  expect(fill.merged).toEqual([])
  expect(fill.windows).toEqual([])
  expect(fill.omitted).toBe(0)
})

// 并到记忆下面的段按写进结果的字数限：正文加每条消息一份标注（固定按 150 字估）。
const mergeOf = (messages: readonly FusedDialogueMessage[], chars: number, rest: Partial<BuildWindowsInput> = {}, annotated: readonly string[] = []) =>
  buildWindows(inputOf(messages, { attachedTurns: new Set(messages.filter(m => m.sessionId === 's').map(turnKey)), mergeLimit: { chars, annotated: new Set(annotated) }, ...rest }))
const mergedOf = (fill: DialogueWindowFill) => fill.merged.map(s => [s.seq, s.segment])
const long = (seq: number, rank: number, sizes: readonly number[]) => message(seq, rank, 's', { segments: sizes.map((size, i) => part(seq, i, '长'.repeat(size))), segmentCount: sizes.length })

it('并入的段连同标注正好到上限时装得下，多一个字就不并', () => {
  expect(mergedOf(mergeOf([long(1, 0, [100])], 250))).toEqual([[1, 0]])
  const over = mergeOf([long(1, 0, [101])], 250)
  expect(mergedOf(over)).toEqual([])
  expect(over.omitted).toBe(1)
})

it('正文按写进结果的量数：续行的缩进也算', () => {
  const lines = message(1, 0, 's', { segments: [part(1, 0, '行\n'.repeat(50))] })
  expect(mergedOf(mergeOf([lines], 350))).toEqual([[1, 0]])
  expect(mergedOf(mergeOf([lines], 349))).toEqual([])
})

it('一条消息的标注只算一次；出处原话里已经有这条消息时不再算', () => {
  expect(mergedOf(mergeOf([long(1, 0, [100, 100])], 350))).toEqual([[1, 0], [1, 1]])
  expect(mergedOf(mergeOf([long(1, 0, [100])], 100, {}, [messageKey(message(1))]))).toEqual([[1, 0]])
})

it('一条消息的某一段装不下：它剩下的段都不并、算一条没有列出，后面的消息照常判', () => {
  const fill = mergeOf([long(1, 0, [100, 500, 10]), long(2, 1, [100])], 600)
  expect(mergedOf(fill)).toEqual([[1, 0], [2, 0]])
  expect(fill.omitted).toBe(1)
  expect([...fill.omittedMerged]).toEqual([messageKey(message(1))])
})

it('并入的段装不下时，独立原话照装、不受这个上限影响', () => {
  const fill = mergeOf([long(1, 0, [900]), message(5, 1, 'other', { segments: [part(5, 0, '独'.repeat(800), 'other')] })], 200)
  expect(mergedOf(fill)).toEqual([])
  expect(hitsOf(fill)).toEqual([['other', 5, 0]])
})
