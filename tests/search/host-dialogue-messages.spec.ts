import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { intakeOf } from '../../src/search/dialogue-intake.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { readHostMessages, type HostMessagesQuery } from '../../src/search/host-dialogue-messages.ts'
import { MESSAGE_INDEX_MAX_TOKENS } from '../../src/search/segments.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { CorpusSearch, type CorpusMessage } from '../helpers/corpus-search.ts'
import { assistant, event, SOURCE_TIME, user } from '../helpers/source-host.ts'

// 把宿主的命中读回成可以交给模型的消息：对话记录库是真的、按真实的收录规则写入，宿主搜索能力是假的

const LOG = { info() {}, warn() {}, error() {} }
const tokenizer = await dialogueTokenizer()
let dir: string
let db: DialogueRecordStore
let gen: number

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-host-messages-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
  gen = prepare(1)
  db.completeBuild(gen)
})
afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(dir, { recursive: true, force: true }) })

function prepare(intake: number): number {
  const state = db.prepare({ segmentRule: 1, tokenizer: 1, intake }, '', '/sessions')
  if (state.status === 'none') throw new Error('没建成库')
  return state.write.gen
}

const start = event(0, 'turn/start')
const tool = (seq: number, name: string, text: string): RawEvent[] => [
  event(seq, 'tool/call', { callId: `c${seq}`, name, arguments: '{}' }),
  event(seq + 1, 'tool/result', { message: { role: 'tool', toolCallId: `c${seq}`, content: [{ type: 'text', text }], isError: false } }),
]

/** 照收录规则把一个会话的日志收进库。 */
function collect(sessionId: string, events: RawEvent[], rest: { inheritedEventCount?: number; header?: SessionLog['header'] } = {}): void {
  const session = db.startSession(gen, sessionId, { cwd: undefined, isSubagent: false })!
  const intake = intakeOf({ header: { id: sessionId, isSeeded: true, ...rest.header }, inheritedEventCount: rest.inheritedEventCount ?? 0, events }, -1)
  if (intake.kind !== 'rows') throw new Error('预期收录')
  expect(db.commitBatch({ gen, sessionId, revision: session.revision, dictionary: '', fromWatermark: -1, watermark: intake.watermark, segments: intake.rows, turns: intake.turns })).toBe(true)
}

/** 命中就是 corpus 里含查询词的那些；放行的会话缺省是 corpus 里的全部。 */
function read(corpus: readonly CorpusMessage[] | CorpusSearch, over: Partial<HostMessagesQuery> = {}) {
  const search = corpus instanceof CorpusSearch ? corpus : new CorpusSearch(corpus)
  const evidence = createDialogueEvidence(db).open()
  if (evidence.status === 'none') throw new Error('没有库')
  const sessionIds = corpus instanceof CorpusSearch ? ['s'] : [...new Set(corpus.map(m => m.sessionId))]
  return readHostMessages({ query: '部署', sessionIds, current: { sessionId: 'now', inContextSeqs: [] }, includeTools: false, deadline: Date.now() + 60_000, ...over }, { search, tokenizer, evidence })
}
async function ready(...args: Parameters<typeof read>) {
  const found = await read(...args)
  if (found.kind !== 'ready') throw new Error('预期能用')
  return found
}
const refsOf = (found: { messages: readonly { sessionId: string; seq: number }[] }) => found.messages.map(m => `${m.sessionId}#${m.seq}`)

it('命中读回整条正文，超过进索引上限的部分也在，带着命中的词和总段数', async () => {
  const text = `${'这是一段很长的铺垫。'.repeat(1500)}最后才说到部署`
  expect(estimateTokens(text)).toBeGreaterThan(MESSAGE_INDEX_MAX_TOKENS)
  collect('s', [start, assistant(1, text), user(2, '别的话')])
  const found = await ready([{ sessionId: 's', seq: 1, text, field: 'response' }])
  expect(refsOf(found)).toEqual(['s#1'])
  const [message] = found.messages
  expect(message!.segments.map(s => s.text).join('')).toBe(text)
  expect(message).toMatchObject({ words: ['部署'], segmentCount: message!.segments.length })
  expect(found).toMatchObject({ words: [{ literal: '部署', sessionCount: 1 }], incomplete: [], lostCount: 0 })
})

describe('一处命中能不能返回', () => {
  const prompt = (sessionId: string, seq: number): CorpusMessage => ({ sessionId, seq, text: '部署到测试环境' })

  it('命中的会话不在放行清单里：丢掉，不算没查全，正文没有被读', async () => {
    collect('open', [start, user(1, '部署到测试环境')])
    collect('closed', [start, user(1, '部署到测试环境')])
    const reads = [vi.spyOn(db, 'indexedSegmentsOf'), vi.spyOn(db, 'segmentsOf')]
    const search = new CorpusSearch([prompt('closed', 1), prompt('open', 1), prompt('never-collected', 1)])
    search.ignoresAllowList = true
    const found = await ready(search, { sessionIds: ['open'] })
    expect(refsOf(found)).toEqual(['open#1'])
    expect(found.incomplete).toEqual([])
    const readSessions = reads.flatMap(spy => spy.mock.calls.map(call => call[1]))
    expect(new Set(readSessions)).toEqual(new Set(['open']))
  })

  it('读不出当前会话有哪些消息在上下文里：宿主照样给了它的命中也不返回', async () => {
    collect('s', [start, user(1, '部署到测试环境')])
    const search = new CorpusSearch([prompt('s', 1)])
    search.ignoresAllowList = true
    expect(await ready(search, { current: { sessionId: 's', inContextSeqs: undefined } })).toMatchObject({ messages: [], incomplete: [] })
  })

  it('仍在上下文里的丢掉，记录库还没收到它也不算没查全', async () => {
    collect('s', [start, user(1, '部署到测试环境'), user(2, '部署到测试环境')])
    const found = await ready([prompt('s', 1), prompt('s', 2), prompt('s', 9)], { current: { sessionId: 's', inContextSeqs: [2, 9] } })
    expect(refsOf(found)).toEqual(['s#1'])
    expect(found.incomplete).toEqual([])
  })

  it('读不到、会话在记录库里还没有行：没追上，算没查全', async () => {
    expect(await ready([prompt('s', 1)])).toMatchObject({ messages: [], incomplete: ['not-caught-up'], lostCount: 0 })
  })

  it('读不到、序号在水位之后：没追上，算没查全；水位之内的照常返回', async () => {
    collect('s', [start, user(1, '部署到测试环境'), event(2, 'turn/end')])
    const found = await ready([prompt('s', 1), prompt('s', 3)])
    expect(refsOf(found)).toEqual(['s#1'])
    expect(found.incomplete).toEqual(['not-caught-up'])
  })

  it('读不到、会话整个不收：丢掉，不算没查全', async () => {
    db.markSkipped(gen, 's', db.startSession(gen, 's', { cwd: undefined, isSubagent: false })!.revision)
    expect(await ready([prompt('s', 1)])).toMatchObject({ messages: [], incomplete: [] })
  })

  it('读不到、序号在水位之内：丢掉，不算没查全；正好等于水位的也是', async () => {
    collect('s', [start, user(1, '部署到测试环境'), user(2, '部署到测试环境')], { header: { delegationDepth: 1 } })
    const found = await ready([prompt('s', 1), prompt('s', 2)])
    expect(refsOf(found)).toEqual(['s#2'])
    expect(found.incomplete).toEqual([])
    collect('ended', [start, event(1, 'turn/end')])
    expect(await ready([prompt('ended', 1)])).toMatchObject({ messages: [], incomplete: [] })
  })

  it('分叉出来的子会话名下、继承自父会话的丢掉，不算没查全；父会话名下的同一条照常返回', async () => {
    const parent = [start, user(1, '部署到测试环境'), assistant(2, '好')]
    collect('parent', parent)
    collect('child', [...parent, event(3, 'turn/start'), user(4, '换个话题')], { inheritedEventCount: 3 })
    const found = await ready([prompt('child', 1), prompt('parent', 1)])
    expect(refsOf(found)).toEqual(['parent#1'])
    expect(found.incomplete).toEqual([])
  })
})

describe('搜哪些字段', () => {
  const long = '部署日志。'.repeat(400)
  const collectTools = () => collect('s', [start, user(1, '部署到测试环境'), ...tool(2, 'bash', '部署完成'), ...tool(4, 'memory_search', '部署的记忆'), ...tool(6, 'bash', long)])
  const corpus: CorpusMessage[] = [
    { sessionId: 's', seq: 1, text: '部署到测试环境' }, { sessionId: 's', seq: 3, text: '部署完成', field: 'tool-result' },
    { sessionId: 's', seq: 5, text: '部署的记忆', field: 'tool-result' }, { sessionId: 's', seq: 7, text: long, field: 'tool-result' },
  ]

  it('搜工具输出、宿主也索引了：短的工具输出可以返回，记忆工具的结果和超长的输出丢掉，不算没查全', async () => {
    collectTools()
    const search = new CorpusSearch(corpus)
    search.indexedFields.push('tool-result')
    const found = await ready(search, { includeTools: true })
    expect(refsOf(found)).toEqual(['s#1', 's#3'])
    expect(found).toMatchObject({ incomplete: [], isToolOutputUnindexed: false })
    expect(search.askedFields.every(fields => fields.join() === 'prompt,response,tool-result')).toBe(true)
  })

  it('搜工具输出而宿主没索引：不搜这个字段，交代没搜', async () => {
    collectTools()
    const search = new CorpusSearch(corpus)
    const found = await ready(search, { includeTools: true })
    expect(refsOf(found)).toEqual(['s#1'])
    expect(found.isToolOutputUnindexed).toBe(true)
    expect(search.askedFields.every(fields => fields.join() === 'prompt,response')).toBe(true)
  })

  it('不搜工具输出：宿主索引了也不搜这个字段，不用交代', async () => {
    collectTools()
    const search = new CorpusSearch(corpus)
    search.indexedFields.push('tool-result')
    const found = await ready(search)
    expect(refsOf(found)).toEqual(['s#1'])
    expect(found.isToolOutputUnindexed).toBe(false)
    expect(search.askedFields.every(fields => fields.join() === 'prompt,response')).toBe(true)
  })
})

describe('等宿主查询期间记录库有变动', () => {
  const corpus: CorpusMessage[] = [{ sessionId: 's', seq: 1, text: '部署到测试环境' }, { sessionId: 't', seq: 1, text: '部署到生产环境' }]
  /** 最后一次宿主查询给结果之前做一件事；那时前面的命中都判过了。 */
  const during = (change: () => void) => {
    const search = new CorpusSearch(corpus)
    search.beforeAnswer = () => { if (search.askedFields.length === 3) change() }
    return search
  }
  beforeEach(() => {
    for (const { sessionId, text } of corpus) collect(sessionId, [start, user(1, text)])
  })

  it('换了代：这一路按不可用返回，不读正文', async () => {
    const segmentsOf = vi.spyOn(db, 'segmentsOf')
    const search = during(() => { db.completeBuild(prepare(2)) })
    expect(await read(search, { sessionIds: ['s', 't'] })).toEqual({ kind: 'unavailable' })
    expect(search.askedFields).toHaveLength(3)
    expect(segmentsOf).not.toHaveBeenCalled()
  })

  it('库被删了：按不可用返回', async () => {
    expect(await read(during(() => { db.destroy() }), { sessionIds: ['s', 't'] })).toEqual({ kind: 'unavailable' })
  })

  it('查到一半库被删了：之后的命中不再读库，库文件不会重新出现', async () => {
    const search = new CorpusSearch(corpus)
    search.beforeAnswer = () => { if (search.askedFields.length === 1) db.destroy() }
    expect(await read(search, { sessionIds: ['s', 't'] })).toEqual({ kind: 'unavailable' })
    expect(existsSync(join(dir, 'db'))).toBe(false)
  })

  it('判过可以返回的会话随后被移出：不给它的正文，报出少了几条', async () => {
    const found = await ready(during(() => { db.removeSession('s') }), { sessionIds: ['s', 't'] })
    expect(refsOf(found)).toEqual(['t#1'])
    expect(found.lostCount).toBe(1)
  })

  it('查完再核一次代，之后到取完正文不让出', async () => {
    const segmentsOf = vi.spyOn(db, 'segmentsOf')
    const state = vi.spyOn(db, 'state')
    const pending = ready(corpus)
    const reads: number[] = []
    const checks: number[] = []
    // 每个微任务看一眼读到了几条、核过几次代：只会看到还没读、全读完两种
    for (let i = 0; i < 200; i++) { await Promise.resolve(); reads.push(segmentsOf.mock.calls.length); checks.push(state.mock.calls.length) }
    expect((await pending).messages).toHaveLength(2)
    expect(new Set(reads)).toEqual(new Set([0, 2]))
    // 最后一次核代在读正文之前，中间没有让出：上一眼还没读到正文时，也还没核这一次
    expect(checks[reads.indexOf(2) - 1]).toBeLessThan(checks.at(-1)!)
    expect(state.mock.invocationCallOrder.at(-1)).toBeLessThan(segmentsOf.mock.invocationCallOrder[0]!)
  })
})

describe('查没查全', () => {
  const corpus: CorpusMessage[] = [{ sessionId: 's', seq: 1, text: '部署到测试环境' }]
  beforeEach(() => collect('s', [start, user(1, '部署到测试环境')]))

  it('宿主索引没建完、有会话没查成、和没追上的原因一起交回', async () => {
    const search = new CorpusSearch([...corpus, { sessionId: 's', seq: 9, text: '刚说的部署' }])
    search.coverage = { isComplete: false, progress: { state: 'indexing', counts: { indexed: 1, total: 5 } } }
    search.partial.add('s')
    const found = await ready(search)
    expect(refsOf(found)).toEqual(['s#1'])
    expect(new Set(found.incomplete)).toEqual(new Set(['index-incomplete', 'session-incomplete', 'not-caught-up']))
  })

  it('到了截止时间：照样交回，说明没查完', async () => {
    expect(await ready(corpus, { deadline: Date.now() - 1 })).toMatchObject({ messages: [], incomplete: ['timed-out'] })
  })
})

describe('带时间、说话人条件', () => {
  const corpus: CorpusMessage[] = [{ sessionId: 's', seq: 1, text: '部署甲' }, { sessionId: 's', seq: 2, text: '部署乙', field: 'response' }, { sessionId: 's', seq: 3, text: '部署丙' }]
  const save = () => collect('s', [start, user(1, '部署甲'), assistant(2, '部署乙'), user(3, '部署丙')])

  it('按命中那条消息的时刻和说话人筛，一律算没查全', async () => {
    save()
    const timed = await ready(corpus, { conditions: { after: SOURCE_TIME + 2, before: SOURCE_TIME + 3 } })
    expect(refsOf(timed)).toEqual(['s#2'])
    expect(timed.incomplete).toEqual(['conditioned'])
    expect(refsOf(await ready(corpus, { conditions: { role: 'user' } }))).toEqual(['s#1', 's#3'])
    expect((await ready(corpus)).incomplete).toEqual([])
  })

  it('带 role 时只搜那一方的字段，不搜工具输出', async () => {
    save()
    const search = new CorpusSearch(corpus)
    search.indexedFields = ['prompt', 'response', 'tool-result']
    await ready(search, { includeTools: true, conditions: { role: 'assistant' } })
    expect(new Set(search.askedFields.map(String))).toEqual(new Set(['response']))
    search.indexedFields = ['prompt', 'response']
    expect((await ready(search, { includeTools: true, conditions: { role: 'assistant' } })).isToolOutputUnindexed).toBe(false)
  })

  it.each([[60, ['s#61']], [200, []]])('同一会话里范围外有 %i 条更靠前的：宿主给得出就找得到，给不出也说没查全', async (count, refs) => {
    const texts = Array.from({ length: count + 1 }, (_, i) => ({ sessionId: 's', seq: i + 1, text: `部署${i}` }))
    collect('s', [start, ...texts.map(m => user(m.seq, m.text))])
    const found = await ready(texts, { conditions: { after: SOURCE_TIME + count + 1 } })
    expect(refsOf(found)).toEqual(refs)
    expect(found.incomplete).toEqual(['conditioned'])
  })

  it('上下文里的命中也按条件数', async () => {
    save()
    const current = { sessionId: 's', inContextSeqs: [1, 2, 3] }
    expect((await ready(corpus, { current })).inContext.count).toBe(3)
    expect((await ready(corpus, { current, conditions: { after: SOURCE_TIME + 3 } })).inContext.count).toBe(1)
  })
})
