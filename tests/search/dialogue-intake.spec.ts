import { describe, expect, it } from 'vitest'
import { interruptedTurnClosers, TOOL_OUTCOME_UNKNOWN, TOOL_NOT_STARTED, type SessionEvent } from '@deepseek-ai/dsh-session'
import { readFile } from 'node:fs/promises'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { messageText } from '../../src/session-log.ts'
import { DIALOGUE_INTAKE_VERSION, intakeOf, pendingTailStart, UNKNOWN_TOOL_OUTCOME, UNSTARTED_TOOL } from '../../src/search/dialogue-intake.ts'
import { SEGMENT_MAX_TOKENS } from '../../src/search/segments.ts'
import { MEMORY_TOOL_NAMES } from '../../src/contract-codes.ts'
import { estimateTokens } from '../../src/snapshot.ts'

const T0 = 1_000
const at = (seq: number, type: string, data: unknown = {}): RawEvent => ({ seq, type, time: T0 + seq * 10, data })
const text = (value: string) => [{ type: 'text', text: value }]
const user = (seq: number, value: string, kind = 'user') =>
  at(seq, 'user/message', { id: `u${seq}`, role: 'user', content: text(value), source: { kind } })
const assistant = (seq: number, value: string) =>
  at(seq, 'assistant/message', { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content: text(value) }, stream: [] })
const tool = (seq: number, value: string, isError = false) =>
  at(seq, 'tool/result', { message: { role: 'tool', toolCallId: `c${seq}`, content: text(value), isError } })
const log = (events: RawEvent[], header: SessionLog['header'] = { id: 's1', isSeeded: false }, inheritedEventCount: number | undefined = 0): SessionLog =>
  ({ header, inheritedEventCount, events })
const rowsOf = (value: SessionLog, watermark = -1) => {
  const result = intakeOf(value, watermark)
  if (result.kind !== 'rows') throw new Error('预期返回收录行')
  return result
}
const longText = ` \n${'正文。\n'.repeat(300)} 尾部\n `

const mixedLog = () => log([
  at(0, 'turn/start'), user(1, '运行环境', 'runtime-context'), user(2, '巡检', 'schedule'),
  user(3, '委派任务'), user(4, '用户补充'), assistant(5, '保存前正文'),
  at(6, 'tool/call', { callId: 'save', name: 'memory_save', arguments: '{}' }),
  assistant(7, '保存后正文'), assistant(8, longText), user(9, '', 'retry'),
  tool(10, longText, true), tool(11, '短结果'), tool(12, longText),
  user(13, '另一位代理的消息', 'agent'), user(14, '插件投递', 'plugin'),
  at(15, 'assistant/message', { message: { content: [{ type: 'reasoning', text: '推理' }] } }),
  user(16, '有效重试', 'retry'), at(17, 'turn/end'),
], { id: 's1', delegationDepth: 1 })

describe('对话记录收录', () => {
  it('按来源和工具结果长度逐类收录正文，保存点前后都保留', () => {
    const result = rowsOf(mixedLog())
    expect(DIALOGUE_INTAKE_VERSION).toBe(1)
    expect(estimateTokens(longText)).toBeGreaterThan(SEGMENT_MAX_TOKENS)
    for (const seq of [1, 2, 3, 6, 9, 12, 13, 14, 15, 17]) expect(result.rows.filter(row => row.seq === seq)).toEqual([])
    for (const [seq, speaker] of [[4, 'user'], [5, 'assistant'], [7, 'assistant'], [8, 'assistant'], [10, 'tool'], [11, 'tool'], [16, 'user']] as const) {
      const rows = result.rows.filter(row => row.seq === seq)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.every(row => row.speaker === speaker && row.turnSeq === 0 && row.sessionId === 's1' && row.at === T0 + seq * 10)).toBe(true)
    }
    for (const seq of [8, 10]) expect(result.rows.filter(row => row.seq === seq).length).toBeGreaterThan(1)
    expect(result.watermark).toBe(17)
  })

  it('继承前缀不出行和轮边界，自己的首轮之前也不收消息', () => {
    const result = rowsOf(log([
      at(0, 'turn/start'), user(1, '父用户'), assistant(2, '父助手'),
      assistant(3, '子会话首轮前'), at(4, 'turn/start'), user(5, '子用户'),
    ], { id: 'child', isSeeded: true }, 3))
    expect(result.turns).toEqual([{ sessionId: 'child', turnSeq: 4, at: T0 + 40 }])
    expect(result.rows).toEqual([{ sessionId: 'child', turnSeq: 4, seq: 5, segment: 0, at: T0 + 50, speaker: 'user', text: '子用户' }])
    expect(rowsOf(log([at(0, 'turn/start'), user(1, '继承消息')], { id: 'child' }, 2)).watermark).toBe(-1)
  })

  it('带序号的事件归属不明时整份跳过，即使事件在水位之前', () => {
    for (const header of [{ id: 's1', isSeeded: true }, { id: 's1' }]) {
      const value = { ...log([at(0, 'turn/start'), assistant(1, '正文')], header), inheritedEventCount: undefined }
      expect(intakeOf(value, 9)).toEqual({ kind: 'skipped', reason: 'unknown-boundary' })
    }
  })

  it('从助手消息的嵌套正文取文本，忽略推理块', () => {
    const result = rowsOf(log([at(0, 'turn/start'), at(1, 'assistant/message', {
      message: { content: [{ type: 'reasoning', text: '隐藏推理' }, ...text('可见正文')] },
    })]))
    expect(result.rows.map(row => row.text)).toEqual(['可见正文'])
  })

  it('没有正文的空轮仍返回边界，缺少时间就省略时间字段', () => {
    const result = rowsOf(log([{ seq: 0, type: 'turn/start' }, { ...assistant(1, '正文'), time: undefined }, at(2, 'turn/start')]))
    expect(result.turns).toEqual([{ sessionId: 's1', turnSeq: 0 }, { sessionId: 's1', turnSeq: 2, at: T0 + 20 }])
    expect(result.turns[0]).not.toHaveProperty('at')
    expect(result.rows[0]).not.toHaveProperty('at')
  })

  for (const [cut, label] of [[4, '轮次中间'], [8, '多段消息之后']] as const) {
    it(`水位落在${label}时分两次收录与整份收录相同`, () => {
      const value = mixedLog()
      value.events.push(at(18, 'turn/start'), assistant(19, '下一轮'))
      const whole = rowsOf(value)
      const first = rowsOf({ ...value, events: value.events.filter(event => event.seq! <= cut) })
      const second = rowsOf(value, first.watermark)
      expect(first.watermark).toBe(cut)
      expect([...first.rows, ...second.rows]).toEqual(whole.rows)
      expect([...first.turns, ...second.turns]).toEqual(whole.turns)
      expect(second.watermark).toBe(whole.watermark)
    })
  }

  it('所有收录消息逐段拼回原文，保留首尾空白和换行且按序输出', () => {
    const value = mixedLog()
    const result = rowsOf(value)
    for (const seq of new Set(result.rows.map(row => row.seq))) {
      const rows = result.rows.filter(row => row.seq === seq)
      expect(rows.map(row => row.segment)).toEqual(rows.map((_, index) => index))
      expect(rows.map(row => row.text).join('')).toBe(messageText(value.events.find(event => event.seq === seq)!)!.text)
    }
    expect(result.rows).toEqual([...result.rows].sort((a, b) => a.seq - b.seq || a.segment - b.segment))
    expect(result.turns).toEqual([...result.turns].sort((a, b) => a.turnSeq - b.turnSeq))
  })

  it('会话标识缺失或不是非空字符串时跳过', () => {
    for (const id of [undefined, '', 12, null]) {
      expect(intakeOf(log([], { id } as SessionLog['header']), -1)).toEqual({ kind: 'skipped', reason: 'no-session-id' })
    }
  })

  it('正常工具结果恰好达到上限时收录，超过上限则整条跳过', () => {
    const exact = 'a'.repeat(1_000)
    expect(estimateTokens(exact)).toBe(SEGMENT_MAX_TOKENS)
    const result = rowsOf(log([at(0, 'turn/start'), tool(1, exact), tool(2, exact + 'a')]))
    expect(result.rows.map(row => [row.seq, row.text])).toEqual([[1, exact]])
    expect(result.watermark).toBe(2)
  })

  it('跳过无序号事件并保持水位单调，没有新事件时返回原水位', () => {
    const value = { ...log([
      { type: 'turn/start' }, assistant(0, '没有自己的轮起点'),
      at(1, 'turn/start'), { ...assistant(2, '无序号'), seq: undefined }, at(3, 'turn/end'),
    ]), inheritedEventCount: undefined }
    expect(rowsOf(value)).toEqual({ kind: 'rows', rows: [], turns: [{ sessionId: 's1', turnSeq: 1, at: T0 + 10 }], watermark: 3 })
    expect(rowsOf(value, 20)).toEqual({ kind: 'rows', rows: [], turns: [], watermark: 20 })
    expect(rowsOf(log([]), 20).watermark).toBe(20)
    expect(rowsOf({ ...log([{ type: 'turn/start' }], { id: 's1' }), inheritedEventCount: undefined }).watermark).toBe(-1)
  })

  it('序号或时间不是正常数字的事件不进水位和时间字段', () => {
    const value = log([
      at(0, 'turn/start'), { ...assistant(1, '序号无效'), seq: Number.NaN }, { ...assistant(1, '序号无穷'), seq: Number.POSITIVE_INFINITY },
      { ...assistant(2, '时间缺值'), time: null as unknown as number }, { ...assistant(3, '时间无效'), time: Number.NaN },
    ])
    const result = rowsOf(value)
    expect(result.watermark).toBe(3)
    expect(result.rows.map(row => [row.seq, 'at' in row])).toEqual([[2, false], [3, false]])
    expect(rowsOf(value, result.watermark).rows).toEqual([])
  })

  it('工具结果的出错标记只认布尔真，其余按长度上限处理', () => {
    const marked = (seq: number, isError: unknown) => at(seq, 'tool/result', { message: { role: 'tool', toolCallId: `c${seq}`, content: text(longText), ...(isError === undefined ? {} : { isError }) } })
    const result = rowsOf(log([at(0, 'turn/start'), marked(1, undefined), marked(2, 1), marked(3, 'true'), marked(4, true)]))
    expect([...new Set(result.rows.map(row => row.seq))]).toEqual([4])
  })

  it('派生出来的子会话：继承的用户消息和委派任务都不收，之后用户说的话才收', () => {
    const result = rowsOf(log([
      at(0, 'turn/start'), user(1, '父会话里用户说的'), assistant(2, '父助手'),
      at(3, 'turn/start'), user(4, '委派任务'), user(5, '   \n\t'), user(6, '用户接着说'),
    ], { id: 'child', isSeeded: true, delegationDepth: 1 }, 3))
    expect(result.rows.map(row => [row.seq, row.text])).toEqual([[6, '用户接着说']])
  })

  it('模块不导入存储、数据库或宿主模块', async () => {
    const source = await readFile(new URL('../../src/search/dialogue-intake.ts', import.meta.url), 'utf8')
    const imports = [...source.matchAll(/(?:from\s*|import\s*\(\s*|import\s*)['"]([^'"]+)['"]/g)].map(match => match[1]!)
    expect(imports.filter(path => /stor|sqlite|node:|@deepseek-ai/.test(path))).toEqual([])
  })
})

/** 截断日志的收尾由宿主生成，保留其序号、错误码和正文。 */
const repaired = (events: RawEvent[]) => [...events, ...interruptedTurnClosers(events as SessionEvent[])]
const openTurn = (calls = 0): RawEvent[] => [
  at(0, 'turn/start', { turn: 1 }), at(1, 'step/start', { turn: 1, step: 1 }), user(2, '问题'),
  at(3, 'assistant/message', { turn: 1, step: 1, message: { role: 'assistant', content: [
    ...text('开始处理'), ...Array.from({ length: calls }, (_, i) => ({ type: 'tool-call', id: `call${i}`, name: 'read', arguments: '{}' })),
  ] } }),
  ...(calls > 0 ? [at(4, 'tool/call', { callId: 'call0', turn: 1, step: 1 })] : []),
]

describe('待确认尾部', () => {
  it('错误码与宿主导出的值相同', () => {
    expect(UNKNOWN_TOOL_OUTCOME).toBe(TOOL_OUTCOME_UNKNOWN)
    expect(UNSTARTED_TOOL).toBe(TOOL_NOT_STARTED)
  })

  it.each([
    ['只有轮收尾', [at(0, 'turn/start', { turn: 1 })]],
    ['步收尾和轮收尾', openTurn()],
    ['一条工具结果和收尾', openTurn(1)],
    ['两条工具结果和收尾', openTurn(2)],
  ] as const)('%s从第一条补出事件开始', (_name, events) => {
    expect(pendingTailStart(log(repaired([...events])))).toBe(events.at(-1)!.seq! + 1)
  })

  it('尾部前的其他报错保留，同码真实结果延后到后续事件到来再收', () => {
    const events = openTurn(2)
    const closers = interruptedTurnClosers(events as SessionEvent[])
    const real = { ...closers[0]!, data: { ...closers[0]!.data, error: { code: 'READ_FAILED' } } }
    expect(pendingTailStart(log([...events, real, ...closers.slice(1)]))).toBe(real.seq + 1)
    expect(pendingTailStart(log([...events, ...closers]))).toBe(real.seq)
    const before = rowsOf(log([...events, ...closers]))
    const after = rowsOf(log([...events, ...closers, at(closers.at(-1)!.seq + 1, 'turn/start')]), before.watermark)
    expect(after.rows.filter(r => r.speaker === 'tool')).toHaveLength(2)
  })

  it('正常结束、中断请求、尾部之后有事件和继承收尾都不算待确认尾部', () => {
    for (const reason of [{ kind: 'aborted' }, { kind: 'completed' }, undefined, null, 'interrupted']) {
      expect(pendingTailStart(log([...openTurn(), at(4, 'turn/end', { reason })]))).toBeUndefined()
    }
    const events = repaired(openTurn())
    expect(pendingTailStart(log([...events, at(events.at(-1)!.seq! + 1, 'turn/start')]))).toBeUndefined()
    expect(pendingTailStart(log(events, { id: 'child', isSeeded: true }, events.length))).toBeUndefined()
    expect(pendingTailStart({ ...log(events), inheritedEventCount: undefined, header: { id: 's1', isSeeded: true } })).toBeUndefined()
    expect(intakeOf({ ...log(events), inheritedEventCount: undefined, header: { id: 's1', isSeeded: true } }, -1)).toEqual({ kind: 'skipped', reason: 'unknown-boundary' })
  })

  it('错误字段缺失或错误码不同的工具结果不并入尾部', () => {
    const events = openTurn(1)
    const closers = interruptedTurnClosers(events as SessionEvent[])
    for (const error of [undefined, null, {}, { code: 'OTHER' }]) {
      const result = { ...closers[0]!, data: { ...closers[0]!.data, error } }
      expect(pendingTailStart(log([...events, result, ...closers.slice(1)]))).toBe(result.seq + 1)
    }
  })

  it('尾部不产出正文和轮边界，水位只到真实事件', () => {
    const events = openTurn(2)
    expect(rowsOf(log(repaired(events)))).toEqual(rowsOf(log(events)))
    const full = repaired(events)
    for (const watermark of [events.at(-1)!.seq! + 1, full.at(-1)!.seq!, full.at(-1)!.seq! + 10]) {
      expect(rowsOf(log(full), watermark)).toEqual({ kind: 'rows', rows: [], turns: [], watermark })
    }
  })

  it.each([0, 1])('先读补出收尾再读真实日志时助手和工具正文不重不漏，工具调用数为 %i', calls => {
    const events = openTurn(calls)
    const first = rowsOf(log(repaired(events)))
    const seq = events.at(-1)!.seq! + 1
    const result: RawEvent = at(seq, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', source: { callId: 'call0' }, content: text('实际结果') } })
    const full = [...events, ...(calls ? [result] : []), assistant(seq + calls, '真实回答'), at(seq + calls + 1, 'step/end'), at(seq + calls + 2, 'turn/end', { reason: { kind: 'completed' } })]
    const second = rowsOf(log(full), first.watermark)
    expect([...first.rows, ...second.rows]).toEqual(rowsOf(log(full)).rows)
    expect([...first.turns, ...second.turns]).toEqual(rowsOf(log(full)).turns)
    expect(second.rows.map(r => r.text)).toEqual(calls ? ['实际结果', '真实回答'] : ['真实回答'])
  })

  it.each([1, 2, 3, 4, 5])('随机截断后补收与整份收录相同，种子为 %i', seed => {
    let state = seed
    const random = (n: number) => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n }
    for (let sample = 0; sample < 200; sample += 1) {
      const events: RawEvent[] = [at(0, 'turn/start', { turn: 1 }), at(1, 'step/start', { turn: 1, step: 1 }), user(2, `问题${sample}`)]
      for (let i = 0, count = 1 + random(5); i < count; i += 1) {
        events.push(assistant(events.length, `正文${random(1000)}${'长文'.repeat(random(800))}`))
        if (random(2)) {
          const callId = `c${i}`
          events.push(at(events.length, 'assistant/message', { turn: 1, step: 1, message: { content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }] } }))
          events.push(at(events.length, 'tool/call', { callId, turn: 1, step: 1 }))
          events.push({ ...at(events.length, 'tool/result', { turn: 1, step: 1, message: { source: { callId }, content: text(`结果${random(1000)}`) } }), surfaceOp: 'append' } as RawEvent)
        }
      }
      events.push(at(events.length, 'step/end'), at(events.length + 1, 'turn/end', { reason: { kind: 'completed' } }))
      const first = rowsOf(log(repaired(events.slice(0, random(events.length + 1)))))
      const second = rowsOf(log(events), first.watermark)
      const whole = rowsOf(log(events))
      const project = (rows: typeof whole.rows) => rows.map(({ seq, segment, text }) => ({ seq, segment, text }))
      expect(project([...first.rows, ...second.rows]), `样本${sample}`).toEqual(project(whole.rows))
      expect([...first.turns, ...second.turns], `样本${sample}`).toEqual(whole.turns)
    }
  })
})

describe('按工具名跳过的结果', () => {
  /** 一次工具调用和它的结果：结果按 toolCallId 配调用，宿主的结果事件本身不带工具名。 */
  const call = (seq: number, callId: string, name: string) => at(seq, 'tool/call', { callId, name, arguments: '{}' })
  const result = (seq: number, callId: string, value: string, isError = false) =>
    at(seq, 'tool/result', { message: { role: 'tool', toolCallId: callId, content: text(value), isError } })
  /** 一个工具调两次：一次短结果、一次报错，之后助手说一句。 */
  const toolLog = (name: string) => log([
    at(0, 'turn/start'), call(1, 'k1', name), result(2, 'k1', '没有匹配的记忆。'),
    call(3, 'k2', name), result(4, 'k2', '参数不对', true), assistant(5, '好'),
  ])
  const seqsOf = (value: SessionLog, watermark = -1) => [...new Set(rowsOf(value, watermark).rows.map(row => row.seq))]

  it.each(MEMORY_TOOL_NAMES)('%s 的短结果和报错都不收', name => {
    expect(seqsOf(toolLog(name))).toEqual([5])
  })

  it.each(['session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read'])('宿主的会话工具 %s 的短结果和报错都不收：里面是别的消息的原文，收了同一段原话就有两份', name => {
    expect(seqsOf(toolLog(name))).toEqual([5])
  })

  it.each(['read', 'memory_custom', 'session_custom'])('别的工具 %s 的短结果和报错照旧收：只按工具名清单认，不按前缀', name => {
    expect(seqsOf(toolLog(name))).toEqual([2, 4, 5])
    expect(rowsOf(toolLog(name)).rows.filter(row => row.seq !== 5).every(row => row.speaker === 'tool')).toBe(true)
  })

  it('调用在上次水位之前、结果在之后：第二次收录照样认出是记忆工具的结果', () => {
    const split = (name: string) => log([at(0, 'turn/start'), user(1, '查一下'), call(2, 'k', name), result(3, 'k', '没有匹配的记忆。'), assistant(4, '好')])
    expect(seqsOf(split('memory_search'), 2)).toEqual([4])
    expect(seqsOf(split('read'), 2)).toEqual([3, 4])
  })

  it('收录规则版本不变：旧行不重建', () => {
    expect(DIALOGUE_INTAKE_VERSION).toBe(1)
  })
})
