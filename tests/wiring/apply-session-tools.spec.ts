import { describe, expect, it } from 'vitest'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { eventReadText, eventSearchText, okResult, sessionSearchText } from '../helpers/session-tools.ts'
import type { RawEvent } from '../../src/session-log.ts'

registerPluginCleanup()

type Plugin = Awaited<ReturnType<typeof setup>>

const TIME = Date.now()
const assistant = (seq: number, text: string): RawEvent => ({
  type: 'assistant/message', seq, time: TIME,
  data: { turn: 1, step: 1, message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'reasoning', text: '先想一想' }, { type: 'text', text }] }, stream: [] },
})

/** 宿主里的几个会话；sess-hot 是正在调工具的这个。 */
async function start(logs: Record<string, RawEvent[]>, raw: object = {}, services: object = {}) {
  const t: Plugin = await setup(raw, {
    ...services,
    sessionQuery: {
      listSessions: async () => Object.keys(logs).map(id => ({ header: { id, cwd: t.session.header.cwd }, live: id === 'sess-hot' })),
      readSession: async (id: string) => ({
        session: { id, cwd: t.session.header.cwd }, inheritedEventCount: 0, events: [{ type: 'turn/start', seq: 0, time: TIME }, ...logs[id] ?? []],
      }),
    },
  })
  return t
}

/** 查一次原话，返回给模型的原话部分。 */
async function search(t: Plugin, query: string) {
  const { dialogueText } = await t.tool('memory_search').execute({ source: 'dialogue', query }, t.exec) as { dialogueText: string }
  return dialogueText
}

/** 让记录库先收好各会话；查的词谁都不中，不会给出任何原话。 */
const collect = (t: Plugin) => search(t, '无人提过的词')

/** 官方会话工具在这个会话里返回一次结果。 */
const report = (t: Plugin, name: string, args: object, result: object = {}, exec: object = {}) =>
  t.listeners.get('tools/result')!({ ...t.exec, callId: 'call_1', name, arguments: args, ...exec }, result)

/** 只给引用、不给正文的那一行里列出的引用。 */
const givenRefs = (text: string) => text.match(/在本会话里已经给过全文.*带上引用再看：(.*)$/m)?.[1]?.split('、') ?? []

const SUNRISE = messageFrom('user', 1, '周末去海边看日出', TIME)

it('官方读取工具给过整条正文之后，memory_search 再遇到这条只给引用', async () => {
  const t = await start({ 'sess-a': [SUNRISE] })
  await collect(t)
  report(t, 'session_event_read', { session_id: 'sess-a', seq: 1 }, okResult(eventReadText('sess-a', SUNRISE)))
  const text = await search(t, '海边')
  expect(givenRefs(text)).toEqual(['sess-a#1'])
  expect(text).not.toContain('周末去海边看日出')
})

it('不写 session_id 时读的是调用方自己的会话，记在这个会话的消息上', async () => {
  const t = await start({ 'sess-hot': [messageFrom('user', 11, '帐篷借小林的那顶', TIME)], 'sess-a': [messageFrom('user', 11, '帐篷要双层的', TIME)] })
  await collect(t)
  report(t, 'session_event_read', { seq: 11 }, okResult(eventReadText('sess-hot', messageFrom('user', 11, '帐篷借小林的那顶', TIME))))
  const text = await search(t, '帐篷')
  expect(givenRefs(text)).toEqual(['sess-hot#11'])
  expect(text).toContain('帐篷要双层的')
})

it('带出的前后邻居给了整条正文的同样记：多行的、后面还跟着工具调用的都认得', async () => {
  const list = '露营清单：\n\n- 帐篷\n  - 地钉\n- 睡袋'
  const t = await start({ 'sess-a': [messageFrom('user', 1, list, TIME), assistant(2, '收到，露营那天我来开车'), assistant(3, '露营之前先查天气'), messageFrom('user', 5, '露营改到下周', TIME)] })
  await collect(t)
  report(t, 'session_event_read', { session_id: 'sess-a', seq: 2, before: 2, after: 2 }, okResult(eventReadText('sess-a', assistant(2, '收到，露营那天我来开车'), {
    before: [{ seq: 0, type: 'turn/start', text: '' }, { seq: 1, type: 'user/message', text: list }],
    after: [{ seq: 3, type: 'assistant/message', text: '露营之前先查天气\nweb_search\n{"query":"天气"}' }, { seq: 4, type: 'tool/call', text: 'web_search\n{"query":"天气"}' }],
  })))
  const text = await search(t, '露营')
  expect(givenRefs(text).sort()).toEqual(['sess-a#1', 'sess-a#2', 'sess-a#3'])
  expect(text).toContain('露营改到下周')
})

describe.each(['0.3', '0.4'] as const)('宿主 %s 的搜索工具', host => {
  const packing = '露营装备：\n\n  帐篷   一顶\n睡袋 两个'
  const long = `露营的路线${'，沿着河走一段再上山'.repeat(30)}`
  const logs = () => ({
    'sess-a': [messageFrom('user', 1, packing, TIME), messageFrom('user', 2, long, TIME), assistant(3, '露营')],
    'sess-b': [messageFrom('user', 1, '露营定在周六', TIME)],
  })

  it('session_event_search 的节选就是整条正文时记，正文里的换行和连续空格不影响；只给了一部分的照常给全文', async () => {
    const t = await start(logs())
    await collect(t)
    report(t, 'session_event_search', { session_id: 'sess-a', query: '露营' }, okResult(eventSearchText(host, 'sess-a', [
      { seq: 1, snippet: '露营装备： 帐篷 一顶 睡袋 两个' },
      { seq: 2, snippet: `${[...long].slice(0, 159).join('')}…` },
      // 0.4.0 起推理单独算一个字段，和正文同一个序号：节选以正文开头也不算给过正文
      ...host === '0.4' ? [{ seq: 3, field: 'thinking', snippet: '露营要先看天气再定' }] : [],
    ])))
    const text = await search(t, '露营')
    expect(givenRefs(text)).toEqual(['sess-a#1'])
    expect(text).toContain(long)
    expect(text).toMatch(/露营〔引用 sess-a#3〕/)
  })

  it('session_search 的节选按各条命中自己的会话记', async () => {
    const t = await start(logs())
    await collect(t)
    report(t, 'session_search', { query: '露营' }, okResult(sessionSearchText(host, [
      // 命中标题的没有序号，不能把它的会话和下一处命中拼在一起
      ...host === '0.4' ? [{ sessionId: 'sess-c', seq: null, snippet: '露营' }] : [],
      { sessionId: 'sess-b', seq: 1, snippet: '露营定在周六' }, { sessionId: 'sess-a', seq: 1, snippet: '露营装备： 帐篷 一顶 睡袋 两个' },
    ])))
    expect(givenRefs(await search(t, '露营')).sort()).toEqual(['sess-a#1', 'sess-b#1'])
  })
})

describe('不算给过的结果', () => {
  const text = eventReadText('sess-a', SUNRISE, { after: [{ seq: 2, type: 'assistant/message', text: '海边那天我来开车' }] })
  const notice = '(Omitted 4096 bytes. Full formatted result stored at: spill/session_event_read.txt. Use read to view it.)'
  it.each([
    // 失败的结果里正好带着原文，也不算
    ['调用失败', { ...okResult(text), isError: true, value: undefined, error: { message: 'aborted' } }, {}],
    // 截短的只留头尾：尾部那条邻居是完整的，整次也不记
    ['结果被截短', okResult(text, `${text.slice(0, 60)}\n\n[...]\n\n${text.slice(text.indexOf('After:'))}\n\n${notice}`), {}],
    ['结果被转存，只留一句存在哪', okResult(text, notice), {}],
    ['在程序里调用，结果没有直接给模型', okResult(text), { parent: { token: Symbol('run_code'), host: undefined } }],
  ])('%s：memory_search 照常给全文', async (_, result, exec) => {
    const t = await start({ 'sess-a': [SUNRISE, assistant(2, '海边那天我来开车')] })
    await collect(t)
    report(t, 'session_event_read', { session_id: 'sess-a', seq: 1, after: 1 }, result, exec)
    const found = await search(t, '海边')
    expect(givenRefs(found)).toEqual([])
    expect(found).toContain('周末去海边看日出')
    expect(found).toContain('海边那天我来开车')
  })

  it('记录库里还没有这条消息：之后收进来了，memory_search 照常给全文', async () => {
    const logs: Record<string, RawEvent[]> = { 'sess-hot': [], 'sess-a': [SUNRISE] }
    const t = await start(logs)
    await collect(t)
    const late = messageFrom('user', 11, '海边的民宿订好了', TIME)
    logs['sess-hot']!.push(late)
    report(t, 'session_event_read', { seq: 11 }, okResult(eventReadText('sess-hot', late)))
    const found = await search(t, '海边')
    expect(givenRefs(found)).toEqual([])
    expect(found).toContain('海边的民宿订好了')
  })
})

describe('结果长过宿主的裁剪阈值', () => {
  /** 目标是 SUNRISE，后面带一条很长的邻居，整个结果超过 8192 字。 */
  const long = eventReadText('sess-a', SUNRISE, { after: [{ seq: 2, type: 'assistant/message', text: '路上'.repeat(5000) }] })
  const read = (t: Plugin) => report(t, 'session_event_read', { session_id: 'sess-a', seq: 1, after: 1 }, okResult(long))

  it.each([['超过已知的阈值', 8192], ['阈值读不出', undefined]])('%s时不登记：宿主可能已经裁掉了它，之后阈值调高，memory_search 照常给全文', async (_, thresholdChars) => {
    const config = { thresholdChars }
    const t = await start({ 'sess-a': [SUNRISE] }, {}, { toolResultPruner: { config } })
    await collect(t)
    read(t)
    config.thresholdChars = 50_000
    const found = await search(t, '海边')
    expect(givenRefs(found)).toEqual([])
    expect(found).toContain('周末去海边看日出')
  })

  it('memory_search 先给过这一段：原来的登记不被盖掉，再查还是只给引用', async () => {
    const t = await start({ 'sess-a': [SUNRISE] }, {}, { toolResultPruner: { config: { thresholdChars: 8192 } } })
    expect(await search(t, '海边')).toContain('周末去海边看日出')
    read(t)
    expect(givenRefs(await search(t, '海边'))).toEqual(['sess-a#1'])
  })
})

it('压缩成功之后可以再给一次', async () => {
  const t = await start({ 'sess-a': [SUNRISE] })
  await collect(t)
  report(t, 'session_event_read', { session_id: 'sess-a', seq: 1 }, okResult(eventReadText('sess-a', SUNRISE)))
  expect(givenRefs(await search(t, '海边'))).toEqual(['sess-a#1'])
  t.endCompaction(TIME)
  expect(await search(t, '海边')).toContain('周末去海边看日出')
})

it('原话检索包含工具输出时：别的会话里官方读取工具留下的输出不作为原话给出，别的工具的短输出照常给', async () => {
  const toolResult = (seq: number, name: string, text: string): RawEvent[] => [
    { type: 'tool/call', seq, time: TIME, data: { callId: `c${seq}`, name, arguments: '{}' } },
    { type: 'tool/result', seq: seq + 1, time: TIME, data: { message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }], isError: false } } },
  ]
  const t = await start({
    'sess-a': [SUNRISE],
    'sess-b': [...toolResult(1, 'session_event_read', eventReadText('sess-a', SUNRISE)), ...toolResult(3, 'read', '海边民宿的电话在通讯录里')],
  }, { search: { dialogueToolResults: true } })
  const text = await search(t, '海边')
  expect([...text.matchAll(/〔引用 ([^〕]+)〕/g)].map(match => match[1]).sort()).toEqual(['sess-a#1', 'sess-b#4'])
})
