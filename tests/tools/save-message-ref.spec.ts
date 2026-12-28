import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore, DialogueStoreUnavailable } from '../../src/storage/dialogue-records.ts'
import { intakeOf } from '../../src/search/dialogue-intake.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { executeSave, renderSaveResult, type SaveArgs, type SaveContext, type SaveToolDeps } from '../../src/tools/save.ts'
import { createSaveTool } from '../../src/tools/save-tool.ts'
import type { PipelineResult } from '../../src/pipeline.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { anchorsOf, type MemoryRecord } from '../../src/record-schema.ts'
import { SOURCE_TRAIL_CAP } from '../../src/change.ts'
import { scanFingerprint, scanLineFingerprint } from '../../src/governance/changeset.ts'
import { layerOf } from '../../src/storage/history.ts'
import { drillAnchorsOf } from '../../src/tools/dreams-drill.ts'
import { quoteMemories } from '../../src/tools/memory-quotes.ts'
import { quoteTurnKey } from '../../src/search/memory-quotes.ts'
import { createContextFilter } from '../../src/tools/dialogue-search.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { fakeExec } from '../helpers/exec.ts'
import { SOURCE_TIME, assistant, event, user } from '../helpers/source-host.ts'
import { candidate } from '../helpers/record.ts'
import { runSavePipeline, type SaveInput } from '../../src/pipeline.ts'
import { createDialogueEvidence, type DialogueEvidence } from '../../src/search/dialogue-evidence.ts'

const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

const toolCall = (seq: number, callId: string, name: string, args = '{}') => event(seq, 'tool/call', { callId, name, arguments: args })
const toolResult = (seq: number, callId: string, text: string, isError = false) =>
  event(seq, 'tool/result', { message: { role: 'tool', toolCallId: callId, ...(isError ? { isError: true } : {}), content: [{ type: 'text', text }] } })

/** 一份从 0 起连续的会话日志：specials 里给的序号用给的事件，其余填结构事件。 */
function logOf(id: string, lastSeq: number, specials: Record<number, RawEvent>): SessionLog {
  const events: RawEvent[] = []
  for (let seq = 0; seq <= lastSeq; seq++) events.push(specials[seq] ?? event(seq, 'step/start'))
  return { header: { id, isSeeded: false }, inheritedEventCount: 0, events }
}

/**
 * 原话会话 B：第一轮从 0 开始，第二轮从 40 开始。41 用户说了端口，43 是 shell 的结果，45 是记忆检索的结果，
 * 46 是配不到调用的工具结果，47 是助手的话，49 是失败的 shell 结果。
 */
const logB = () => logOf('B', 50, {
  0: event(0, 'turn/start'), 1: user(1, '早先的话'),
  40: event(40, 'turn/start'), 41: user(41, '端口定为 3000'),
  42: toolCall(42, 'c1', 'shell', '{"cmd":"cat port"}'), 43: toolResult(43, 'c1', '3000'),
  44: toolCall(44, 'c2', 'memory_search', '{"query":"端口"}'), 45: toolResult(45, 'c2', '记忆里的端口'),
  46: toolResult(46, 'c9', '来源不明的结果'),
  47: assistant(47, '那就定 3000'),
  48: toolCall(48, 'c3', 'shell', '{"cmd":"false"}'), 49: toolResult(49, 'c3', '命令失败', true),
})
/** 保存所在的会话 A：第一轮从 0 开始（1 是早先的用户原话），这一轮从 10 开始，保存点 13。 */
const logA = () => logOf('A', 13, {
  0: event(0, 'turn/start'), 1: user(1, 'A 里早先的话'),
  10: event(10, 'turn/start'), 11: user(11, '记下来'),
  12: toolCall(12, 'c5', 'memory_search', '{"query":"端口"}'), 13: toolResult(13, 'c5', '检索结果'),
})

let dir: string
let db: DialogueRecordStore

/** 把日志按入库规则收进对话记录库。 */
function ingest(logs: readonly SessionLog[], options: { complete?: boolean; queued?: string[] } = {}) {
  const state = db.prepare({ segmentRule: 1, tokenizer: 1, intake: 1 }, 'dict', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  for (const log of logs) {
    const intake = intakeOf(log, -1)
    if (intake.kind !== 'rows') throw new Error('日志没有收录')
    const sessionId = log.header.id!
    const s = db.startSession(gen, sessionId, { cwd: '/proj', isSubagent: false })!
    db.commitBatch({
      gen, sessionId, revision: s.revision, dictionary: 'dict', fromWatermark: -1, watermark: intake.watermark,
      segments: intake.rows.map(r => ({ ...r, segment: r.segment })),
      index: [...new Set(intake.rows.map(r => r.seq))].map(seq => ({ seq, w: 'w', b: '', c: '' })),
      turns: intake.turns,
    })
  }
  if (options.queued !== undefined) db.enqueue(gen, options.queued)
  if (options.complete !== false) db.completeBuild(gen)
  return gen
}

const CONTEXT: SaveContext = { workspacePath: '/proj', session: { id: 'A', lastSeq: 13, turnStartSeq: 10 } }
const SESSIONS = [
  { id: 'A', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: true },
  { id: 'B', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false },
  { id: 'O', cwd: '/other', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false },
]

function setup(options: { context?: SaveContext; logs?: Record<string, SessionLog | null>; now?: number; hasLedger?: boolean } = {}) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const logs: Record<string, SessionLog | null> = { A: logA(), B: logB(), ...options.logs }
  const context = options.context ?? CONTEXT
  const host = {
    saveContextOf: async () => context,
    readSessionLog: vi.fn(async (id: string) => logs[id] ?? null),
    listSessions: vi.fn(async (): Promise<typeof SESSIONS | null> => SESSIONS),
    sessionTitleOf: async () => undefined,
  }
  const noReview = new NoReviewList(dir)
  // 账本只给撤销的用例：接上它，改写会多记一笔撤销记录
  const decisions = options.hasLedger === true ? new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()) : undefined
  const deps = {
    store, registry, host, noReview, decisions,
    snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()),
    workspacesOf: ownDirectory,
    dialogueEvidence: createDialogueEvidence(db) as DialogueEvidence | undefined,
    isDialogueEnabled: (): boolean => true,
    memoryRoot: '/mem',
  } satisfies SaveToolDeps
  const sourceDeps = { store, host, noReview, workspacesOf: deps.workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true }
  const save = (args: SaveArgs) => executeSave(args, fakeExec(), deps)
  const source = (args: { memoryId: string; anchor?: number }) => executeSource(args, { workspacePath: context.workspacePath, session: context.session, ...(context.delegation ? { delegation: context.delegation } : {}) }, sourceDeps)
  const sourceByRef = (messageRef: string) => executeSource({ messageRef }, { workspacePath: context.workspacePath, session: context.session }, sourceDeps)
  const undo = (decisionId: string) => executeUndo({ decisionId }, { workspacePath: context.workspacePath }, {
    store, decisions: decisions!, snapshots: deps.snapshots, ignores: { unignoreIfSame: async () => false }, instructions: noInstructions,
  })
  return { store, host, noReview, deps, save, source, sourceByRef, undo }
}

const create = (extra: Partial<SaveArgs> = {}): SaveArgs => ({
  action: 'create', type: 'project', scope: 'workspace', sourceMode: 'user-explicit',
  name: '端口', content: '项目定了端口用 3000。', summary: '端口用 3000', tags: [], ...extra,
})

async function saved(result: Awaited<ReturnType<typeof executeSave>>): Promise<MemoryRecord> {
  if (result.kind !== 'saved' && result.kind !== 'updated') throw new Error(`${result.kind}: ${renderSaveResult(result)}`)
  return result.record
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'save-ref-'))
  db = new DialogueRecordStore({ path: join(dir, 'records.sqlite'), log: { info() {}, warn() {}, error() {} } })
})
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

describe('新建带 messageRef', () => {
  // 不承诺：原话那一轮的发起方参与 sourceMode 判定。原话出处锚的 sourceMode 沿用这次声明的，发起方和证据只记下来
  it('引用会话 B 第 47 条：清单两项，第一项和不带参数时相同，第二项是那一轮的原话出处', async () => {
    ingest([logA(), logB()])
    const plain = await saved(await setup().save(create()))
    const record = await saved(await setup().save(create({ messageRef: 'B#47' })))
    expect(record.sourceTrail).toHaveLength(2)
    expect(record.sourceTrail![0]).toEqual(plain.sourceTrail![0])
    expect(record.sourceTrail![1]).toEqual({
      sessionId: 'B', eventRange: [40, 47], at: SOURCE_TIME + 40, change: 'create', by: 'main', sourceMode: 'user-explicit',
      initiator: 'user', evidence: { user: true, tool: true }, kind: 'quote',
    })
    expect(record.source).toEqual({ sessionId: 'A', eventRange: [10, 13], sourceMode: 'user-explicit' })
  })
})

describe('memory_source 按记忆回查原话出处', () => {
  // 不承诺：清单里给出的引用一定能按 messageRef 读（那要原话检索开着、库已建好）；按记忆回查走的是读日志这条路
  it('列出写入处和原话出处，anchor=2 回会话 B、窗口从那一轮起点开始并含引用那条', async () => {
    ingest([logA(), logB()])
    const { save, source } = setup()
    const record = await saved(await save(create({ messageRef: 'B#47' })))
    const result = await source({ memoryId: record.id, anchor: 2 })
    expect(result).toMatchObject({ kind: 'ok', sessionId: 'B' })
    if (result.kind !== 'ok') throw new Error(result.kind)
    // 那一轮起点 40 是结构事件，第一条可读的是 41 用户的话
    expect(result.lines[0]).toBe('- [41] user: 端口定为 3000')
    expect(result.lines).toContain('- [47] assistant: 那就定 3000')
    const lines = renderSourceResult(result).split('\n')
    expect(lines[1]).not.toContain('原话出处')
    expect(lines[2]).toContain('原话出处 B#47')
    expect(lines[2]).toContain('← 这次读的')
  })

  it('保存后把原话会话标成不回看（不承诺保存时能读的出处以后一直能读）：anchor=2 回这个会话不可回看，anchor=1 照常读', async () => {
    ingest([logA(), logB()])
    const { save, source, noReview } = setup()
    const record = await saved(await save(create({ messageRef: 'B#47' })))
    await noReview.mark('B', SOURCE_TIME)
    expect(renderSourceResult(await source({ memoryId: record.id, anchor: 2 }))).toBe('这个会话不可回看。')
    expect(await source({ memoryId: record.id, anchor: 1 })).toMatchObject({ kind: 'ok', sessionId: 'A' })
  })

  it('会话表这次读不全时，anchor=2 回稍后再试，anchor=1 照常读', async () => {
    ingest([logA(), logB()])
    const { save, source, host } = setup()
    const record = await saved(await save(create({ messageRef: 'B#47' })))
    host.listSessions.mockResolvedValue(null)
    expect(renderSourceResult(await source({ memoryId: record.id, anchor: 2 }))).toContain('稍后再试')
    expect(await source({ memoryId: record.id, anchor: 1 })).toMatchObject({ kind: 'ok', sessionId: 'A' })
  })

  it('原话会话在宿主里删掉了：anchor=2 说出处的会话已不在，anchor=1 照常读', async () => {
    ingest([logA(), logB()])
    const { save, source, host } = setup()
    const record = await saved(await save(create({ messageRef: 'B#47' })))
    host.listSessions.mockResolvedValue(SESSIONS.filter(s => s.id !== 'B'))
    expect(renderSourceResult(await source({ memoryId: record.id, anchor: 2 })))
      .toBe('原始出处这次读不到（出处的会话已不在），这条记忆现在没法回到原对话核对。')
    expect(await source({ memoryId: record.id, anchor: 1 })).toMatchObject({ kind: 'ok', sessionId: 'A' })
  })

  it.each([
    ['会话清单这次读不全', { listed: null }, '原始出处这次读不到（这次读不到会话信息，稍后再试），这条记忆现在没法回到原对话核对。'],
    ['会话还在，属于别的项目', { listed: SESSIONS.map(s => s.id === 'B' ? { ...s, cwd: '/other' } : s) }, '这个会话不可回看。'],
    ['会话还在，标了不回看', { listed: SESSIONS, isMarked: true }, '这个会话不可回看。'],
  ])('按记忆回查，%s：不说会话已不在', async (_, world: { listed: typeof SESSIONS | null; isMarked?: boolean }, expected) => {
    ingest([logA(), logB()])
    const { save, source, host, noReview } = setup()
    const record = await saved(await save(create({ messageRef: 'B#47' })))
    host.listSessions.mockResolvedValue(world.listed)
    if (world.isMarked === true) await noReview.mark('B', SOURCE_TIME)
    expect(renderSourceResult(await source({ memoryId: record.id, anchor: 2 }))).toBe(expected)
  })

  it('不经记忆、直接拿引用来问：会话删掉了、属于别的项目、从来没有过，答复都一样', async () => {
    ingest([logA(), logB()])
    const { host, sourceByRef } = setup()
    host.listSessions.mockResolvedValue(SESSIONS.filter(s => s.id !== 'B'))
    for (const ref of ['B#47', 'O#1', 'never#1']) expect(renderSourceResult(await sourceByRef(ref))).toBe('这个会话不可回看。')
  })
})

/** 引用本身用不了时的两条出路。 */
const OTHER_REF = '，换成原话检索结果里给的引用，或不带 messageRef 保存'
/** 这次核对不了时，重发之外的出路。 */
const IF_STILL = '；再不行就先不带 messageRef 保存，之后用 corroborate 补上'
const ORGANIZING = `这个会话的原话还在整理，稍后重发${IF_STILL}`
const NOT_MATCHING = `引用对不上现有的原话${OTHER_REF}`
const STORE_DOWN = `原话暂不可用，稍后重发${IF_STILL}`
const TABLE_DOWN = `这次读不到会话信息，稍后重发${IF_STILL}`

/** 保存被拒，码和原因如期，什么都没写。 */
async function expectRejected(f: ReturnType<typeof setup>, args: SaveArgs, code: string, reason: string) {
  const result = await f.save(args)
  expect(result).toMatchObject({ kind: 'rejected', code, reason })
  expect(await f.store.query({})).toEqual([])
  return result
}

describe('核对 messageRef：按顺序，前一步不过就停，核不过整次不写', () => {
  // 不承诺：核对之后、落盘之前那个会话被删、被标不回看、被宿主改写或库被重建，这次照常落盘（核对在写入段外，只做一次）
  it('原话检索开关关着：拒绝，原因说不带 messageRef 保存', async () => {
    ingest([logA(), logB()])
    const f = setup()
    f.deps.isDialogueEnabled = () => false
    await expectRejected(f, create({ messageRef: 'B#47' }), 'message-ref-invalid', '原话检索没开，不带 messageRef 保存')
  })

  it('格式不对：拒绝，原因说取检索结果里给的引用', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: 'B47' }), 'message-ref-invalid', 'messageRef 取原话检索结果里给的引用')
  })

  it('引用这一轮里的消息：照常保存，不另记出处，不查会话表和库', async () => {
    const f = setup()
    const record = await saved(await f.save(create({ messageRef: 'A#11' })))
    expect(record.sourceTrail).toEqual([expect.objectContaining({ sessionId: 'A', eventRange: [10, 13] })])
    expect(f.host.listSessions).not.toHaveBeenCalled()
  })

  it('引用当前会话还没出现的序号：拒绝', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: 'A#14' }), 'message-ref-invalid', `这条消息还不存在${OTHER_REF}`)
  })

  it('（不承诺）宿主给不出本轮起点时，写入处范围退回整个会话，引用当前会话已有消息按不另记处理', async () => {
    ingest([logA(), logB()])
    const record = await saved(await setup({ context: { workspacePath: '/proj', session: { id: 'A', lastSeq: 13 } } }).save(create({ messageRef: 'A#1' })))
    expect(record.sourceTrail).toEqual([expect.objectContaining({ sessionId: 'A', eventRange: [0, 13] })])
  })

  it('引用当前会话更早一轮（已压缩出上下文）的消息：记成原话出处', async () => {
    ingest([logA(), logB()])
    const record = await saved(await setup().save(create({ messageRef: 'A#1' })))
    expect(record.sourceTrail!.map(a => [a.sessionId, a.eventRange, a.kind])).toEqual([['A', [10, 13], undefined], ['A', [0, 1], 'quote']])
  })

  it('会话表这次读不全：拒绝，原因说稍后重发', async () => {
    ingest([logA(), logB()])
    const f = setup()
    f.host.listSessions.mockResolvedValue(null)
    await expectRejected(f, create({ messageRef: 'B#47' }), 'message-ref-unavailable', TABLE_DOWN)
  })

  it.each([
    ['别的项目的会话', 'O#1'],
    ['不在会话列表里（已删除）', 'D#1'],
    ['标了不回看的会话', 'B#47'],
  ])('%s：拒绝，原因说不在能引用的范围里', async (_, messageRef) => {
    ingest([logA(), logB()])
    const f = setup()
    await f.noReview.mark('B', SOURCE_TIME)
    await expectRejected(f, create({ messageRef }), 'message-ref-invalid', `这个会话不在能引用的范围里（别的项目、已删除或标了不回看）${OTHER_REF}`)
  })

  it('对话记录库不可用：拒绝，原因说稍后重发', async () => {
    const f = setup()
    f.deps.dialogueEvidence = undefined
    await expectRejected(f, create({ messageRef: 'B#47' }), 'message-ref-unavailable', STORE_DOWN)
  })

  it('对话记录库还没建：拒绝，原因说稍后重发', async () => {
    await expectRejected(setup(), create({ messageRef: 'B#47' }), 'message-ref-unavailable', STORE_DOWN)
  })

  it.each([
    ['看库的状态时', { state: () => { throw new DialogueStoreUnavailable('被别的连接占着', true) } }],
    ['查那一行时', { segmentsOf: () => { throw new DialogueStoreUnavailable('读失败') } }],
  ])('对话记录库%s报这次用不了：拒绝，原因说稍后重发', async (_, broken) => {
    ingest([logA(), logB()])
    const f = setup()
    f.deps.dialogueEvidence = createDialogueEvidence(Object.assign(Object.create(db) as DialogueRecordStore, broken))
    await expectRejected(f, create({ messageRef: 'B#47' }), 'message-ref-unavailable', STORE_DOWN)
  })

  it('库只收到引用之前（会话还在写，这条还没收进库、会话也不在待建队列里）：回还在整理，不说对不上', async () => {
    const early = logB()
    early.events = early.events.slice(0, 44)
    const gen = ingest([logA(), early])
    expect(db.session(gen, 'B')!.watermark).toBe(43)
    await expectRejected(setup(), create({ messageRef: 'B#47' }), 'message-ref-unavailable', ORGANIZING)
  })

  it('那个会话还没收进库、也不在待建队列里：回还在整理', async () => {
    ingest([logA()])
    await expectRejected(setup(), create({ messageRef: 'B#47' }), 'message-ref-unavailable', ORGANIZING)
  })

  it('那个会话被移出过库（标过不回看、后来取消了），还没重收：回还在整理', async () => {
    ingest([logA(), logB()])
    db.removeSession('B')
    await expectRejected(setup(), create({ messageRef: 'B#47' }), 'message-ref-unavailable', ORGANIZING)
  })

  it.each([
    ['这一代还没建完', { complete: false }],
    ['那个会话还在待建队列里', { queued: ['B'] }],
  ])('库里查不到而%s：回还在整理，不说对不上', async (_, options) => {
    ingest([logA()], options)
    await expectRejected(setup(), create({ messageRef: 'B#47' }), 'message-ref-unavailable', ORGANIZING)
  })

  it('库里没有这一行（结构事件）：拒绝，原因说对不上', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: 'B#2' }), 'message-ref-invalid', `引用对不上现有的原话${OTHER_REF}`)
  })

  it('归属分不清的会话整段不进库：拒绝，说对不上（按引用读同样说对不上）', async () => {
    const gen = ingest([logA(), logB()])
    const unclear: SessionLog = { header: { id: 'U', isSeeded: true }, inheritedEventCount: undefined, events: [event(0, 'turn/start'), user(1, '分不清归属')] }
    expect(intakeOf(unclear, -1)).toMatchObject({ kind: 'skipped' })
    // 收录时认出分不清就整个不收，水位记成不收
    db.markSkipped(gen, 'U', db.startSession(gen, 'U', { cwd: '/proj', isSubagent: false })!.revision)
    const f = setup({ logs: { U: unclear } })
    f.host.listSessions.mockResolvedValue([...SESSIONS, { id: 'U', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
    await expectRejected(f, create({ messageRef: 'U#1' }), 'message-ref-invalid', `引用对不上现有的原话${OTHER_REF}`)
    const read = await executeSource({ messageRef: 'U#1' }, { workspacePath: '/proj' }, { store: f.store, host: f.host, noReview: f.noReview, workspacesOf: f.deps.workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
    expect(read).toMatchObject({ kind: 'rejected', reason: '引用对不上现有的原话' })
  })

  const LOG_INCOMPLETE = '这次读不全那个会话，稍后重发；再不行就先不带 messageRef 保存，之后用 corroborate 补上'
  it('那个会话的日志读不到：回稍后重发，末尾说先不带 messageRef 保存、之后用 corroborate 补上', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup({ logs: { B: null } }), create({ messageRef: 'B#47' }), 'message-ref-unavailable', LOG_INCOMPLETE)
  })

  it('那个会话的日志只读到引用之前的前缀：回稍后重发，不说对不上', async () => {
    ingest([logA(), logB()])
    const prefix = logB()
    prefix.events = prefix.events.slice(0, 46)
    await expectRejected(setup({ logs: { B: prefix } }), create({ messageRef: 'B#47' }), 'message-ref-unavailable', LOG_INCOMPLETE)
  })

  it('库按原来的日志收录（47 是助手的话），现读的日志被宿主改写成记忆检索的调用和结果：回对不上，不记成出处', async () => {
    ingest([logA(), logB()])
    const rewritten = logB()
    rewritten.events[46] = toolCall(46, 'c8', 'memory_search', '{"query":"端口"}')
    rewritten.events[47] = toolResult(47, 'c8', '记忆里的端口')
    await expectRejected(setup({ logs: { B: rewritten } }), create({ messageRef: 'B#47' }), 'message-ref-invalid', NOT_MATCHING)
  })

  it('库里记的是用户的话，现读的日志里那条换成了插件投递的消息：回对不上', async () => {
    ingest([logA(), logB()])
    const rewritten = logB()
    rewritten.events[41] = user(41, '端口定为 3000', 'plugin')
    await expectRejected(setup({ logs: { B: rewritten } }), create({ messageRef: 'B#41' }), 'message-ref-invalid', NOT_MATCHING)
  })

  it('现读的日志里，库记的那一轮起点不再是一轮起点：回对不上', async () => {
    ingest([logA(), logB()])
    const shifted = logB()
    shifted.events[40] = event(40, 'step/start')
    await expectRejected(setup({ logs: { B: shifted } }), create({ messageRef: 'B#47' }), 'message-ref-invalid', NOT_MATCHING)
  })

  it('引用本插件工具的结果：对话记录库不收它，按对不上拒绝', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: 'B#45' }), 'message-ref-invalid', NOT_MATCHING)
  })

  it('引用配不到调用的工具结果：拒绝，原因说换成对话里的原话', async () => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: 'B#46' }), 'message-ref-invalid', '这条工具结果来自记忆工具本身或认不出来源，换成对话里的原话')
  })

  it.each([
    ['别的工具的结果', 'B#43', [40, 43]],
    ['失败的工具结果', 'B#49', [40, 49]],
  ])('引用%s：记成原话出处', async (_, messageRef, range) => {
    ingest([logA(), logB()])
    const record = await saved(await setup().save(create({ messageRef })))
    expect(record.sourceTrail![1]).toMatchObject({ sessionId: 'B', eventRange: range, kind: 'quote' })
  })

  it('那一轮起点事件没有时间：拒绝，原因说不带 messageRef 保存', async () => {
    ingest([logA(), logB()])
    const untimed = logB()
    delete untimed.events[40]!.time
    await expectRejected(setup({ logs: { B: untimed } }), create({ messageRef: 'B#47' }), 'message-ref-invalid', '这条原话那一轮没有时间记录，记不成出处，不带 messageRef 保存')
  })
})

/**
 * 子 agent 会话 S：委派任务在第一轮（0–5），第二轮 6–12（12 是第二轮最后一条），这一轮从 13 开始、保存点 16。
 */
const logS = () => ({
  ...logOf('S', 16, {
    0: event(0, 'turn/start'), 1: user(1, '委派的任务'),
    2: assistant(2, '第一轮的观察'), 5: assistant(5, '第一轮的结论'),
    6: event(6, 'turn/start'), 7: user(7, '接着查'),
    8: assistant(8, '查到第一处'), 10: assistant(10, '查到第二处'), 12: assistant(12, '端口是 3000'),
    13: event(13, 'turn/start'), 14: user(14, '记下来'),
    15: toolCall(15, 'c7', 'memory_search', '{}'), 16: toolResult(16, 'c7', '检索结果'),
  }),
  header: { id: 'S', isSeeded: false, delegationDepth: 1 },
})
const SUBAGENT: SaveContext = {
  workspacePath: '/proj', session: { id: 'S', lastSeq: 16, turnStartSeq: 13 },
  delegation: { depth: 1, parentSessionId: 'A', mode: 'one-shot' },
}
function subagentSetup() {
  const f = setup({ context: SUBAGENT, logs: { S: logS() } })
  f.host.listSessions.mockResolvedValue([...SESSIONS, { id: 'S', cwd: '/proj', parentSessionId: undefined, delegationDepth: 1, isSubagent: true, isLive: true }])
  return f
}
const observed = (extra: Partial<SaveArgs> = {}) => create({ type: 'knowledge', sourceMode: 'environment-observed', ...extra })

describe('子 agent', () => {
  it('引用别的会话：回子 agent 写入约束，原因说带回主会话', async () => {
    ingest([logA(), logB(), logS()])
    const f = subagentSetup()
    const args = observed({ messageRef: 'B#47' })
    const result = await expectRejected(f, args, 'subagent-restricted', '子 agent 只能引用自己会话里的原话，别的会话里的出处带回主会话')
    expect(renderSaveResult(result, args)).not.toContain('重发时带上同一个 messageRef')
  })

  it('主会话按记忆回查子 agent 写的记忆：hop 不读选中的锚，原话出处所在会话标了不回看也照常追溯父会话', async () => {
    ingest([logA(), logB(), logS()])
    const f = subagentSetup()
    const record = await saved(await f.save(observed({ messageRef: 'S#12' })))
    await f.noReview.mark('S', SOURCE_TIME)
    const main = setup()
    main.host.listSessions.mockResolvedValue([...SESSIONS, { id: 'S', cwd: '/proj', parentSessionId: undefined, delegationDepth: 1, isSubagent: true, isLive: false }])
    const read = (args: { anchor: number; hop?: 'parent' }) => executeSource({ memoryId: record.id, ...args }, { workspacePath: '/proj', session: CONTEXT.session },
      { store: f.store, host: { ...f.host, readSessionLog: vi.fn(async (id: string) => ({ A: logA(), S: logS() } as Record<string, SessionLog>)[id] ?? null) }, noReview: f.noReview, workspacesOf: f.deps.workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true })
    expect(renderSourceResult(await read({ anchor: 2 }))).toBe('这个会话不可回看。')
    expect(await read({ anchor: 2, hop: 'parent' })).toMatchObject({ kind: 'ok', sessionId: 'A' })
  })

  it('引用自己会话更早一轮：记成原话出处；anchor=2 从引用那条往前开窗、不越过那一轮起点', async () => {
    ingest([logA(), logB(), logS()])
    const f = subagentSetup()
    const record = await saved(await f.save(observed({ messageRef: 'S#12' })))
    expect(record.sourceTrail![1]).toMatchObject({ sessionId: 'S', eventRange: [6, 12], kind: 'quote', by: 'subagent' })
    const result = await f.source({ memoryId: record.id, anchor: 2 })
    if (result.kind !== 'ok') throw new Error(renderSourceResult(result))
    expect(result.lines).toEqual(['- [7] user: 接着查', '- [8] assistant: 查到第一处', '- [10] assistant: 查到第二处', '- [12] assistant: 端口是 3000'])
  })
})

describe('参数组合', () => {
  it.each([null, '', '  '])('messageRef 给 %j：按没带处理，照常保存、只记写入处；被判疑似重复时也不加重发提示', async empty => {
    ingest([logA(), logB()])
    const f = setup()
    const args = create({ messageRef: empty as unknown as string })
    const record = await saved(await f.save(args))
    expect(record.sourceTrail).toEqual([expect.objectContaining({ sessionId: 'A', eventRange: [10, 13] })])
    expect(f.host.listSessions).not.toHaveBeenCalled()
    const again = await f.save(args)
    expect(again.kind).toBe('duplicate-suspected')
    expect(renderSaveResult(again, args)).not.toContain('重发时带上同一个 messageRef')
  })

  it.each([null, ''])('update 只改主题、messageRef 给 %j：按没带处理，照常改主题', async empty => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await saved(await f.save(create()))
    const result = await f.save({ action: 'update', id, sourceMode: 'user-explicit', topic: '部署', messageRef: empty as unknown as string })
    expect(result).toMatchObject({ kind: 'updated' })
  })

  it.each([47, ['B#47'], { sessionId: 'B', seq: 47 }])('messageRef 不是字符串（%j）：按格式不对拒绝', async messageRef => {
    ingest([logA(), logB()])
    await expectRejected(setup(), create({ messageRef: messageRef as unknown as string }), 'message-ref-invalid', 'messageRef 取原话检索结果里给的引用')
  })

  it('管线没接核对函数：带 messageRef 的保存不写，原因说这次核对不了', async () => {
    const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
    const input = { ...candidate(), messageRef: 'B#47' } as SaveInput
    const result = await runSavePipeline(input, { store, registry, workspacePath: '/proj', session: { id: 'A', lastSeq: 13 }, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()) })
    expect(result).toEqual({ kind: 'rejected', code: 'message-ref-invalid', reason: '这次核对不了 messageRef，不带 messageRef 保存' })
    expect(await store.query({})).toEqual([])
  })

  async function existing(f: ReturnType<typeof setup>) {
    return saved(await f.save(create()))
  }

  it.each(['refine', 'correct', 'state-change'] as const)('update 带内容参数、change=%s 和 messageRef：写入处和原话出处都记下', async change => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await existing(f)
    const record = await saved(await f.save({ action: 'update', id, change, sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '3000（和网关一致）' }], messageRef: 'B#47' }))
    expect(record.sourceTrail!.slice(0, 2).map(a => [a.sessionId, a.eventRange, a.change, a.kind])).toEqual([['A', [10, 13], change, undefined], ['B', [40, 47], change, 'quote']])
  })

  it('update 带 change=corroborate 和 messageRef：照旧忽略内容参数和关联并说明', async () => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await existing(f)
    const result = await f.save({ action: 'update', id, change: 'corroborate', sourceMode: 'user-explicit', content: '别的', related: ['mem_x'], messageRef: 'B#47' })
    const record = await saved(result)
    expect(record.content).toBe('项目定了端口用 3000。')
    expect(record.sourceTrail![1]).toMatchObject({ sessionId: 'B', change: 'corroborate', kind: 'quote' })
    expect(renderSaveResult(result)).toContain('content、related 没有生效')
  })

  it('update 带内容参数和 messageRef、没有 change：回改动性质引导，末尾提醒重发时带上同一个 messageRef', async () => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await existing(f)
    const args: SaveArgs = { action: 'update', id, sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }], messageRef: 'B#47' }
    const result = await f.save(args)
    expect(result).toMatchObject({ kind: 'rejected', code: 'change-kind-missing' })
    expect(renderSaveResult(result, args).endsWith('\n重发时带上同一个 messageRef。')).toBe(true)
  })

  it.each([
    ['只挂关联', { related: ['mem_x'] }],
    ['只改主题', { topic: '部署' }],
    ['关联配 change=refine', { related: ['mem_x'], change: 'refine' as const }],
    ['只带 change=refine', { change: 'refine' as const }],
  ])('update 带 messageRef 却不改内容也不是补证（%s）：直接拒绝，不读会话', async (_, extra) => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await existing(f)
    f.host.readSessionLog.mockClear()
    const result = await f.save({ action: 'update', id, sourceMode: 'user-explicit', messageRef: 'B#47', ...extra })
    expect(result).toEqual({ kind: 'rejected', code: 'message-ref-invalid', reason: 'messageRef 要配改内容或补证；只补原话出处、内容不动时用 change=corroborate' })
    expect(f.host.listSessions).not.toHaveBeenCalled()
    expect(f.host.readSessionLog).not.toHaveBeenCalledWith('B')
  })
})

describe('疑似重复的引导按原话检索开关提 messageRef', () => {
  /** 按注册时的开关建出工具，用它自己的 render 出给模型的文字。 */
  const rendered = (result: PipelineResult, args: SaveArgs, allowMessageRef: boolean): string => {
    const tool = createSaveTool({ registry } as unknown as SaveToolDeps, { allowMessageRef })
    const [part] = tool.output!.render!(args as never, result as never) as Array<{ text: string }>
    return part!.text
  }

  it('原话检索关着（参数里没有 messageRef）：补证那条只说传 id 和 sourceMode，不提 messageRef', async () => {
    ingest([logA(), logB()])
    const f = setup()
    await saved(await f.save(create()))
    const result = await f.save(create())
    expect(result.kind).toBe('duplicate-suspected')
    const text = rendered(result, create(), false)
    expect(text).toContain('只传 id 和 sourceMode。')
    expect(text).not.toContain('messageRef')
  })

  it('原话检索开着：补证那条带「有原话出处时加上 messageRef」', async () => {
    ingest([logA(), logB()])
    const f = setup()
    await saved(await f.save(create()))
    const result = await f.save(create())
    expect(rendered(result, create(), true)).toContain('只传 id 和 sourceMode（有原话出处时加上 messageRef）。')
  })
})

describe('带 messageRef 被拒时的重发提示', () => {
  it('疑似重复：末尾提醒重发时带上同一个 messageRef', async () => {
    ingest([logA(), logB()])
    const f = setup()
    await saved(await f.save(create()))
    const args = create({ messageRef: 'B#47' })
    const result = await f.save(args)
    expect(result.kind).toBe('duplicate-suspected')
    const text = renderSaveResult(result, args, { allowMessageRef: true })
    expect(text).toContain('只传 id 和 sourceMode（有原话出处时加上 messageRef）')
    expect(text.endsWith('\n重发时带上同一个 messageRef。')).toBe(true)
    expect(renderSaveResult(result)).not.toContain('重发时带上同一个 messageRef')
  })

  it('全局记忆确认码：末尾提醒重发时带上同一个 messageRef', async () => {
    ingest([logA(), logB()])
    const f = setup()
    await f.store.put({ ...await saved(await f.save(create())), id: 'mem_g', scope: 'global', workspacePath: undefined })
    const args: SaveArgs = { action: 'update', id: 'mem_g', change: 'refine', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '3000（和网关一致）' }], messageRef: 'B#47' }
    const result = await f.save(args)
    expect(result).toMatchObject({ kind: 'rejected', code: 'global-update-unconfirmed' })
    expect(renderSaveResult(result, args).endsWith('\n重发时带上同一个 messageRef。')).toBe(true)
  })

  it('messageRef 本身的两种拒绝不加这一行', async () => {
    ingest([logA(), logB()])
    const f = setup()
    for (const args of [create({ messageRef: 'B#2' }), create({ messageRef: 'B#47' })]) {
      if (args.messageRef === 'B#47') f.host.listSessions.mockResolvedValue(null)
      const result = await f.save(args)
      expect(result.kind === 'rejected' && result.code.startsWith('message-ref-')).toBe(true)
      expect(renderSaveResult(result, args)).not.toContain('重发时带上同一个 messageRef')
    }
  })
})

describe('补证、封顶、状态变化', () => {
  it('补证带 messageRef：多两个补证锚，确认时间刷新，正文不变；体检的两个指纹和不带参数的补证相同', async () => {
    ingest([logA(), logB()])
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const corroborated = async (messageRef?: string) => {
        vi.setSystemTime(SOURCE_TIME + 1_000_000)
        const f = setup()
        const created = await saved(await f.save(create()))
        vi.setSystemTime(SOURCE_TIME + 2_000_000)
        return { created, after: await saved(await f.save({ action: 'update', id: created.id, change: 'corroborate', sourceMode: 'user-explicit', ...(messageRef ? { messageRef } : {}) })) }
      }
      const plain = await corroborated()
      const { created, after } = await corroborated('B#47')
      expect(after.sourceTrail!.slice(0, 2).map(a => [a.sessionId, a.change, a.kind])).toEqual([['A', 'corroborate', undefined], ['B', 'corroborate', 'quote']])
      expect(after.sourceTrail).toHaveLength(3)
      expect(after.lastConfirmedAt).toBe(SOURCE_TIME + 2_000_000)
      expect(after.content).toBe(created.content)
      expect(scanFingerprint(after)).toBe(scanFingerprint(plain.after))
      expect(scanLineFingerprint(after)).toBe(scanLineFingerprint(plain.after))
    } finally {
      vi.useRealTimers()
    }
  })

  it(`新建记下写入处和原话出处后补证 7 次：清单 ${SOURCE_TRAIL_CAP} 项，最近一个原话出处和写入处锚都还在`, async () => {
    ingest([logA(), logB()])
    const f = setup()
    const { id } = await saved(await f.save(create({ messageRef: 'B#47' })))
    let record: MemoryRecord | undefined
    for (let i = 0; i < 7; i++) record = await saved(await f.save({ action: 'update', id, change: 'corroborate', sourceMode: 'user-explicit' }))
    expect(record!.sourceTrail).toHaveLength(SOURCE_TRAIL_CAP)
    expect(record!.sourceTrail).toContainEqual(expect.objectContaining({ sessionId: 'B', change: 'create', kind: 'quote' }))
    expect(record!.sourceTrail!.filter(a => a.change === 'create' && a.kind === undefined)).toHaveLength(1)
  })

  it('状态变化带 messageRef：当前版只有这次两个锚，旧清单随历史版本走，回查先列当前两个、再列历史的并标历史版本', async () => {
    ingest([logA(), logB()])
    const f = setup()
    const before = await saved(await f.save(create()))
    const after = await saved(await f.save({ action: 'update', id: before.id, change: 'state-change', changeReason: '换端口', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }], messageRef: 'B#41' }))
    expect(after.sourceTrail!.map(a => [a.sessionId, a.eventRange, a.change, a.kind])).toEqual([['A', [10, 13], 'state-change', undefined], ['B', [40, 41], 'state-change', 'quote']])
    const found = await f.store.locate(before.id, { workspacePath: '/proj' })
    const { versions } = await f.store.history.list(layerOf(found!), before.id)
    expect(versions.map(v => v.record.sourceTrail)).toEqual([before.sourceTrail])
    // 历史版本的写入处锚和当前的同会话同范围，按会话加范围去重后只剩当前的两个
    const result = await f.source({ memoryId: before.id, anchor: 2 })
    if (result.kind !== 'ok') throw new Error(renderSourceResult(result))
    expect(result.anchors.map(a => [a.sessionId, a.quoteRef, a.isFromHistory])).toEqual([['A', undefined, false], ['B', 'B#41', false]])
  })

  it('历史版本里的原话出处照样列出、标历史版本', async () => {
    ingest([logA(), logB()])
    const f = setup()
    const before = await saved(await f.save(create({ messageRef: 'B#47' })))
    f.host.saveContextOf = async () => ({ ...CONTEXT, session: { id: 'B', lastSeq: 50, turnStartSeq: 40 } })
    await saved(await f.save({ action: 'update', id: before.id, change: 'state-change', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }] }))
    const text = renderSourceResult(await f.source({ memoryId: before.id }))
    expect(text).toMatch(/2\. .*会话 A（历史版本）/)
    expect(text).toMatch(/3\. .*会话 B 原话出处 B#47（历史版本）/)
  })
})

describe('撤销', () => {
  for (const change of ['correct', 'state-change'] as const) {
    it(`撤销一次带 messageRef 的改写（${change}）：原话出处随这次改动一起撤掉，记忆和出处回查都回到改前`, async () => {
      ingest([logA(), logB()])
      const f = setup({ hasLedger: true })
      const before = await saved(await f.save(create()))
      const after = await saved(await f.save({ action: 'update', id: before.id, change, changeReason: '换端口', sourceMode: 'user-explicit', edits: [{ oldString: '3000', newString: '8080' }], messageRef: 'B#47' }))
      expect(after.sourceTrail).toContainEqual(expect.objectContaining({ sessionId: 'B', kind: 'quote' }))
      const entries = (await f.deps.decisions!.listSettled()).filter(d => d.kind === 'rewrite')
      expect(entries).toHaveLength(1)
      expect((await f.undo(entries[0]!.id)).kind).toBe('undone')
      const now = (await f.store.get(before.id, { workspacePath: '/proj' }))!
      expect({ content: now.content, source: now.source, sourceTrail: now.sourceTrail }).toEqual({ content: before.content, source: before.source, sourceTrail: before.sourceTrail })
      const result = await f.source({ memoryId: before.id })
      if (result.kind !== 'ok') throw new Error(renderSourceResult(result))
      expect(result.anchors.map(a => [a.sessionId, a.quoteRef])).toEqual([['A', undefined]])
    })
  }
})

describe('撤销替代', () => {
  // 有意的行为：替代的撤销只让旧的那条回到在用，不撤新建那一步，新记录和它的原话出处都留着
  it('撤销一次带 messageRef 并替代旧记忆的新建：旧记忆回到替代前；新记录不撤，仍在用、原话出处 B 还在', async () => {
    ingest([logA(), logB()])
    const f = setup({ hasLedger: true })
    const old = await saved(await f.save(create({ name: '旧端口', content: '项目的服务原先跑在 8080。', summary: '旧端口 8080' })))
    const newer = await saved(await f.save(create({ supersedes: [old.id], messageRef: 'B#47' })))
    expect((await f.store.get(old.id, { workspacePath: '/proj' }))!.status).toBe('superseded')
    const entries = (await f.deps.decisions!.listSettled()).filter(d => d.kind === 'supersede')
    expect(entries).toHaveLength(1)
    expect((await f.undo(entries[0]!.id)).kind).toBe('undone')
    const restored = (await f.store.get(old.id, { workspacePath: '/proj' }))!
    expect({ status: restored.status, content: restored.content, source: restored.source, sourceTrail: restored.sourceTrail })
      .toEqual({ status: 'active', content: old.content, source: old.source, sourceTrail: old.sourceTrail })
    const kept = (await f.store.get(newer.id, { workspacePath: '/proj' }))!
    expect(kept.status).toBe('active')
    expect(kept.sourceTrail).toContainEqual(expect.objectContaining({ sessionId: 'B', eventRange: [40, 47], kind: 'quote' }))
    const result = await f.source({ memoryId: newer.id })
    if (result.kind !== 'ok') throw new Error(renderSourceResult(result))
    expect(result.anchors.map(a => [a.sessionId, a.quoteRef])).toEqual([['A', undefined], ['B', 'B#47']])
  })
})

describe('其余读取方', () => {
  // 不承诺：全局记忆的原话出处在别的项目里不露面。记忆带原话对全局记忆的锚允许跨项目附原话，原话出处锚同样会被带出
  it('记忆带原话（全文档位）：附的原话里能出现原话出处那一轮', async () => {
    ingest([logA(), logB()])
    const record = await saved(await setup().save(create({ messageRef: 'B#47' })))
    const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
    const context = { workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } }
    const result = await quoteMemories([{ record, tier: 'all' }], '端口', context, {
      evidence: createDialogueEvidence(db), tokenizer: async () => tokenizer, isOutOfScope: () => false,
      sessionTable: async () => ({ isComplete: true, get: () => ({ workspacePath: '/proj', isSubagent: false }), isMarkedNoReview: () => false }),
    }, createContextFilter(context))
    expect(result.quotes[0]!.turns.map(t => t.key)).toContain(quoteTurnKey('B', 40))
  })

  it('梦境下钻的候选锚：给写入处和原话出处两个', async () => {
    ingest([logA(), logB()])
    const record = await saved(await setup().save(create({ messageRef: 'B#47' })))
    expect(drillAnchorsOf(record, []).map(a => [a.sessionId, a.eventRange])).toEqual([['A', [10, 13]], ['B', [40, 47]]])
    expect(anchorsOf(record)).toHaveLength(2)
  })
})
