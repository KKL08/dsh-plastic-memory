import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import type { DreamMarks, DreamsRecord, RecallStats } from '../../src/storage/schema.ts'
import { RECOVERED_VERSION, layerOf } from '../../src/storage/history.ts'
import { HISTORY_DIR, STATE_DIR } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { ledgerSteps, reviewSteps } from '../../src/governance/op-steps.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { undoRuleOf } from '../../src/governance/undo-rules.ts'
import {
  DRILL_CANDIDATES_MAX, DRILL_FILL_SYSTEM_PROMPT, DRILL_FIND_HITS, DRILL_READ_MAX_CHARS, DRILL_REQUEST_SYSTEM_PROMPT, DRILL_WINDOW_MESSAGES,
  drillAnchorKey, drillReportOf, newDrillLog, type DrillAnchor, type DrillRequest,
} from '../../src/governance/drill-down.ts'
import { settledAt } from '../../src/governance/memory-timeline.ts'
import type { Scope } from '../../src/scope.ts'
import { DIALOGUE_QUOTE_TAG } from '../../src/search/dialogue-format.ts'
import { maintainStep, runDreams, type DreamsRunDeps, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { adoptDrillProposal, dismissDrillProposal, drillDownStep, drillRead, isDrillProposalAdoptable, type DrillSourceDeps } from '../../src/tools/dreams-drill.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import type { HostSessionEntry, SessionLogs } from '../../src/capabilities/session-logs.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import type { MemoryRecord, SourceAnchor } from '../../src/record-schema.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { interleaveRuns, interleaveSeed } from '../helpers/interleave.ts'
import { investigationAttempt, oldStepHosts, oldStepReport } from '../helpers/dreams-old-steps.ts'
import { clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { RESTORE_NOTE, expectRestoreNoteAtEnd, isStepSystem, snapshotsWithNote } from '../helpers/restore-note.ts'

// 记忆梦境整理中的下钻补全。真文件、真操作日志、真写锁、真「不回看」清单；宿主会话和模型是边界上的替身。

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))
afterEach(clearReadFaults)

const quiet = { info() {}, warn() {}, error() {} }
/** 运行里被收成出错的异常：桩上抛的「未实现」原样抛出来，失败原因一眼看得出。 */
let runErrors: unknown[] = []
const runLog = { info() {}, error() {}, warn(_message: string, err?: unknown) { if (err !== undefined) runErrors.push(err) } }
const GLOBAL = { kind: 'global' } as const
/** 项目范围（会话里的项目路径和它一致才看得见）。 */
const W: Scope = { kind: 'workspace', workspacePath: '/proj/a' }
/** 疑似级密钥（库里的疑似密钥是用户确认放行的）：遮盖、拦截都要连它一起管。 */
const SUSPECTED = 'password=Abc12345xyz'
const SUSPECTED_VALUE = 'Abc12345xyz'
const NOW = 1_800_000_000_000
/** 会话里的事件时刻：一个固定的过去时刻，不是今天。 */
const T0 = Date.UTC(2025, 2, 1, 2, 0)
const sec = (n: number) => T0 + n * 1000

// ---- 会话日志的替身（宿主边界） ----
const turn = (seq: number, time: number): RawEvent => ({ type: 'turn/start', seq, time })
const user = (seq: number, text: string, time: number): RawEvent => messageFrom('user', seq, text, time)
const assistant = (seq: number, text: string, time: number): RawEvent => ({ type: 'assistant/message', seq, time, data: { message: { content: [{ type: 'text', text }] } } })
const tool = (seq: number, text: string, time: number): RawEvent => ({ type: 'tool/result', seq, time, data: { message: { content: [{ type: 'text', text }] } } })
const logOf = (events: RawEvent[]): SessionLog => ({ header: { isSeeded: false }, inheritedEventCount: 0, events })

const USER_REASON = '改用 pnpm，因为 CI 里缓存快、装得快'
const ASSISTANT_REPLY = '好的，那我把 lockfile 换掉'
const TOOL_OUTPUT = `pnpm 9.1.0 token=${FAKE_SECRET.sk}`
const USER_PAST = '去年三月我们还在用 npm 装依赖'
/** s1：第一轮说了改用 pnpm 的原因（助手回话、工具结果各一条），第二轮说了过去的状态。 */
const S1 = () => logOf([
  turn(0, sec(0)), user(1, USER_REASON, sec(1)), assistant(2, ASSISTANT_REPLY, sec(2)), tool(3, TOOL_OUTPUT, sec(3)),
  turn(4, sec(10)), user(5, USER_PAST, sec(11)), assistant(6, '明白', sec(12)),
])

// ---- 宿主替身 ----
let sessions: Map<string, SessionLog>
/** 宿主会话列表里有的会话；null 是列不出。 */
let listed: Set<string> | null
/** 宿主登记为已存档的会话；null 是读不出。 */
let archived: Set<string> | null
/** 在列表里、但日志读不出的会话。 */
let logFails: Set<string>
let readCalls: string[]
/** 宿主会话列表被列了几次。 */
let listCalls: number
const host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds'> = {
  readSessionLog: async (id: string) => {
    readCalls.push(id)
    return logFails.has(id) ? null : sessions.get(id) ?? null
  },
  listSessions: async () => (listCalls++, listed === null ? null : [...listed].map((id): HostSessionEntry => ({ id, cwd: undefined, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }))),
  archivedSessionIds: async () => (archived === null ? null : new Set(archived)),
}

// ---- 模型替身：按系统提示词分两段，按次取回复 ----
type Reply = unknown | (() => unknown | Promise<unknown>)
let requestReplies: Reply[]
let fillReplies: Reply[]
let requestPrompts: string[]
let fillPrompts: string[]
/** 两段调用各自的系统提示词（按次记）。 */
let requestSystems: string[]
let fillSystems: string[]
const reply = async (queue: Reply[]): Promise<string> => {
  const next = queue.shift()
  const value = typeof next === 'function' ? await (next as () => unknown)() : next
  return typeof value === 'string' ? value : JSON.stringify(value ?? { requests: [] })
}
const llm: SemanticLlm = {
  model: 'stub',
  complete: async (prompt, _signal, onUsage) => {
    onUsage?.(10)
    // 按系统提示词严格认（见 isStepSystem）：带着还原时写下的意见时，它接在末尾
    if (isStepSystem(prompt.system, DRILL_REQUEST_SYSTEM_PROMPT)) {
      requestPrompts.push(prompt.user)
      requestSystems.push(prompt.system)
      return reply(requestReplies)
    }
    if (isStepSystem(prompt.system, DRILL_FILL_SYSTEM_PROMPT)) {
      fillPrompts.push(prompt.user)
      fillSystems.push(prompt.system)
      return reply(fillReplies.length > 0 ? fillReplies : [{ result: 'none' }])
    }
    return '{}'
  },
}

let root: string
let lock: ReturnType<typeof createRootLock>
let journal: OpJournal
let store: MemoryStore
let decisions: PendingDecisionsStore
/** 账本的表：测试里拿它模拟条目读不出。 */
let decisionTable: InMemoryKvTable<PendingDecision>
let snapshots: SnapshotStore
let dreams: DreamsStore
let noReview: NoReviewList
let maxDrills: unknown
let tier: string
let runSeq = 0
/** 运行计划里排在下钻之前的步骤（缺省没有）。 */
let beforeDrill: DreamsStep[]
/** 运行计划里排在下钻之后的步骤（缺省没有）。 */
let afterDrill: DreamsStep[]
/** 改动量上限的比例（缺省放开）。 */
let changeRatio: number
/** 活动表报这个范围有会话在跑（梦境要让路）。 */
let isBusy: boolean
/** 运行里的定时检查（让路）：叫停时现跑一次。 */
let polls: Array<() => void>

async function setup() {
  root = await mkdtemp(join(tmpdir(), 'pm-dreams-drill-'))
  journal = new OpJournal({ path: join(root, '.state', 'op-journal.sqlite'), log: quiet })
  lock = createRootLock({ root, log: quiet })
  const stats = new InMemoryBatchKvTable<RecallStats>()
  decisionTable = new InMemoryKvTable<PendingDecision>()
  decisions = new PendingDecisionsStore(decisionTable, lock)
  snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  dreams = new DreamsStore(new InMemoryKvTable<DreamsRecord>(), new InMemoryKvTable<DreamMarks>())
  store = new MemoryStore(new FileTable({ root, stats, log: quiet, lock, journal, now: () => NOW }), quiet, stats)
  store.registerSteps(ledgerSteps(decisions, quiet))
  store.registerSteps(reviewSteps(dreams, decisions))
  noReview = new NoReviewList(root)
  sessions = new Map([['s1', S1()]])
  listed = new Set(['s1'])
  archived = new Set()
  logFails = new Set()
  readCalls = []
  listCalls = 0
  beforeDrill = []
  afterDrill = []
  changeRatio = 1
  isBusy = false
  polls = []
  requestReplies = []
  fillReplies = []
  requestPrompts = []
  fillPrompts = []
  requestSystems = []
  fillSystems = []
  maxDrills = 5
  tier = 'trust'
  runSeq = 0
}
async function teardown() {
  journal.close()
  await rm(root, { recursive: true, force: true })
}
beforeEach(setup)
afterEach(teardown)

const step = () => drillDownStep({ store, decisions, host, noReview, tier: () => tier, focusTypes: () => ['decision', 'project'], maxDrillDowns: () => maxDrills, now: () => NOW })
function deps(): DreamsRunDeps {
  const claims = new InMemoryKvTable<{ id: string }>()
  return {
    store, snapshots, decisions, dreams, log: runLog,
    claimScope: async (scope) => {
      const release = await claims.claim(scope.kind === 'global' ? 'global' : scope.workspacePath)
      return release === undefined ? { busy: scope } : { release }
    },
    activity: async () => ({ isComplete: !isBusy, workspaces: new Map() }),
    resolveLlm: async () => ({ llm, isSelected: true, fellBack: false }),
    config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: changeRatio }),
    changeFloor: 1,
    isGovernanceEnabled: () => true,
    plan: [maintainStep({ store, maxTopics: () => 30 }), ...beforeDrill, step(), ...afterDrill],
    interval: (callback) => {
      polls.push(callback)
      return () => { polls.splice(polls.indexOf(callback), 1) }
    },
    now: () => NOW,
    newRunId: () => `run_${++runSeq}`,
  }
}
async function dream(scope: Scope = GLOBAL) {
  runErrors = []
  const r = await runDreams(scope, { by: 'manual' }, deps())
  const missing = runErrors.find(e => e instanceof Error && e.message.startsWith('未实现'))
  if (missing !== undefined) throw missing
  return r
}

const anchor = (sessionId: string, eventRange: [number, number], at: number, extra: Partial<SourceAnchor> = {}): SourceAnchor =>
  ({ sessionId, eventRange, sourceMode: 'user-explicit', at, change: 'refine', ...extra })
/** 决定：只说了改用 pnpm，没写依据和没选的方案；出处是 s1 的第一轮。 */
const DECISION = { id: 'mem_d', type: 'decision', name: '包管理器', content: '项目改用 pnpm。', summary: '用 pnpm' }
/** 状态页：现在用 pnpm；出处是 s1 的两轮。 */
const PAGE = { id: 'mem_p', type: 'project', name: '包管理现状', content: '现在用 pnpm', summary: '用 pnpm', factTime: '2025-09' }

async function seed(rows: Array<Partial<MemoryRecord>>, scope: Scope = GLOBAL): Promise<MemoryRecord[]> {
  const out: MemoryRecord[] = []
  const at = scope.kind === 'workspace' ? { scope: 'workspace' as const, workspacePath: scope.workspacePath } : {}
  for (const row of rows) {
    const trail = row.sourceTrail ?? [anchor('s1', [0, 3], sec(0))]
    const first = trail[0]!
    const rec = record({ createdAt: NOW, updatedAt: NOW, lastConfirmedAt: NOW, tags: [], ...at, ...row, sourceTrail: trail, source: { sessionId: first.sessionId, eventRange: first.eventRange, sourceMode: 'user-explicit' } })
    await store.create(rec)
    out.push((await store.get(rec.id, scope))!)
  }
  await store.maintain(scope)
  return out
}
const get = async (id: string) => (await store.get(id, GLOBAL))!
const located = async (id: string, scope: Scope = GLOBAL) => (await store.locate(id, scope))!
const versionsOf = async (id: string, scope: Scope = GLOBAL) => (await store.history.list(layerOf(await located(id, scope)), id)).versions
const entryOf = async (id: string) => (await decisions.listSettled()).find(d => d.id === id)
const lastResult = async (key = 'global') => (await dreams.read()).records.get(key)?.lastResult
const skippedOf = async (key = 'global') => (await lastResult(key))?.skipped?.items ?? []
const undo = (decisionId: string, op?: string, context: { workspacePath: string | undefined } = { workspacePath: undefined }, allowCrossWorkspace?: boolean) => executeUndo(
  { decisionId, ...(op !== undefined ? { op } : {}), ...(allowCrossWorkspace !== undefined ? { allowCrossWorkspace } : {}) }, context,
  { store, decisions, snapshots, dreams, log: quiet, ignores: { unignoreIfSame: async () => false }, now: () => NOW },
)
/**
 * 下钻直接补上的（细化、补回）是梦境自动整理，撤销不收；测撤销机制的用例先把它们标成采纳稿留下的（markAdopted），
 * 这样条目上就有了回看补记报告，回执撤空后条目留着（真实的采纳稿同样带着报告或稿，见 helpers/adopted-ops.ts）。
 */
const adoptAll = async (decisionId: string) => {
  const entry = (await entryOf(decisionId))!
  await markAdopted(decisions, decisionId, [...(entry.changes ?? []), ...(entry.recoveredVersions ?? [])].map(r => r.op))
}
/** 第 i 次请求阶段交给模型的候选（提示词里第一个 [ 起是 JSON 数组）。 */
const requestRows = (i = 0) => JSON.parse(requestPrompts[i]!.slice(requestPrompts[i]!.indexOf('['))) as Array<{ id: string; gaps: string[] }>
/** 叫停：活动表报这个范围有会话在跑，现跑一次定时检查，等它记下（检查只走微任务，下一个宏任务时已经记下）。 */
async function yieldNow() {
  isBusy = true
  for (const poll of polls) poll()
  await new Promise(resolve => setImmediate(resolve))
}
/** 召回统计、提交标记之外的内容。 */
const stable = ({ lastWriteOp: _op, recallCount: _c, lastRecalledAt: _a, ...rest }: MemoryRecord) => rest

const ADD = '依据：CI 里缓存快、装得快。'
const REFINED = '项目改用 pnpm。\n依据：CI 里缓存快、装得快。'
const requestOf = (id: string, gap: string, extra: Record<string, unknown> = {}) => ({ id, gap, anchor: 1, purpose: 'fill-gap', ...extra })
/** 细化：依据是 s1 第一轮用户那句（编号 1）。 */
const REFINE_FROM_USER = { result: 'refine', add: ADD, evidence: [1] }
/** 补回：依据是 s1 第二轮用户那句（开窗 [0,6] 时编号 3：工具结果不编号）。 */
const RECOVER_FROM_USER = { result: 'recover', content: '用 npm', summary: '那时用 npm', factTime: '2024-03', reason: '后来换成 pnpm', evidence: [3] }

describe('补缺口：依据是用户原话的直接写', () => {
  it.each([true, false])('旧对话重提 14 天时，补写保留 15 天的原文并另起一行（直接写入 %s）', async direct => {
    const content = '导出包保留 15 天。\n  由清理任务删除。  '
    const add = '客户要求能回查两周，当时说的是 14 天。'
    await seed([{ ...PAGE, content, lastChange: { by: 'gui', kind: 'refine', at: sec(60), op: 'edit' } }])
    sessions.set('s1', logOf([turn(0, sec(0)), user(1, add, sec(1)), assistant(2, '明白', sec(2))]))
    requestReplies = [{ requests: [requestOf('mem_p', 'missing-reason')] }]
    fillReplies = [{ result: 'refine', add, evidence: direct ? [1] : [1, 2] }]
    expect((await dream()).kind).toBe('completed')
    const proposals = (await entryOf('run_1'))!.drillDown!.proposals
    expect((await get('mem_p')).content).toBe(direct ? `${content}\n${add}` : content)
    expect(proposals.map(p => p.content)).toEqual(direct ? [] : [`${content}\n${add}`])
  })

  it.each(['字数用完', '条数用完', '只漏助手'])('下钻窗口%s，漏掉撤回时出稿，只漏助手时照常补写', async mode => {
    const count = mode === '条数用完' ? DRILL_WINDOW_MESSAGES - 1 : 1
    const tail = count + 2
    const text = mode === '条数用完' ? '收到' : '文'.repeat(DRILL_READ_MAX_CHARS)
    sessions.set('s1', logOf([turn(0, sec(0)), user(1, USER_REASON, sec(1)),
      ...Array.from({ length: count }, (_, i) => assistant(i + 2, text, sec(i + 2))),
      mode === '只漏助手' ? assistant(tail, '明白', sec(tail)) : user(tail, '刚才的理由不对，先别补', sec(tail))]))
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [0, tail], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect(fillPrompts[0]).toContain(USER_REASON)
    expect(fillPrompts[0]).not.toContain('刚才的理由不对')
    const direct = mode === '只漏助手'
    expect((await get('mem_d')).content).toBe(direct ? REFINED : DECISION.content)
    const row = (await entryOf('run_1'))!
    expect(row.changes).toHaveLength(direct ? 1 : 0)
    expect(row.drillDown!.proposals).toMatchObject(direct ? [] : [{ state: 'open', memoryId: 'mem_d', content: REFINED }])
  })

  it.each(['后面撤回', '后面只有助手'])('按词只读到前一句，%s时按后面有没有没读到的用户原话决定出稿还是补写', async mode => {
    const retracted = mode === '后面撤回'
    sessions.set('s1', logOf([turn(0, sec(0)), user(1, USER_REASON, sec(1)),
      retracted ? user(2, '刚才的理由不对，先别补', sec(2)) : assistant(2, '明白', sec(2))]))
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [0, 2], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: 'pnpm' })] }]
    fillReplies = [REFINE_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect(fillPrompts[0]).toContain(USER_REASON)
    expect((await get('mem_d')).content).toBe(retracted ? DECISION.content : REFINED)
    expect((await entryOf('run_1'))!.drillDown!.proposals).toHaveLength(retracted ? 1 : 0)
  })

  it('下钻再交同一句补充时跳过，正文中间已有的段落也不重复写', async () => {
    const content = REFINED + '\n以后按月复查。'
    await seed([{ ...DECISION, content }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect((await get('mem_d')).content).toBe(content)
    expect(await skippedOf()).toEqual([{ step: 'drill-down', kind: 'drill-down', target: 'mem_d', reason: 'draft-unusable' }])
  })

  it('决定缺依据：读锚指向的那一段，按用户原话细化正文；回执和报告记在这次运行的批次条目上', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect(await get('mem_d')).toMatchObject({ content: REFINED, status: 'active', lastChange: { by: 'dreams', kind: 'refine' } })
    const entry = (await entryOf('run_1'))!
    expect(entry.changes!.map(c => [c.kind, c.memoryId])).toEqual([['edit', 'mem_d']])
    expect(entry.drillDown).toEqual({
      drills: 1, archivedSessionsRead: 0, unreadable: [], proposals: [],
      filled: [{ memoryId: 'mem_d', gap: 'missing-basis', kind: 'refine', opId: entry.changes![0]!.id, excerpts: [{ sessionId: 's1', seq: 1, speaker: 'user', text: USER_REASON }] }],
    })
    expect(readCalls).toEqual(['s1'])
  })

  it('上一次还原写下了意见：请求、补写两次调用的系统提示词末尾单独一节都带着它，用户消息里没有', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    const preRunSnapshots = await snapshotsWithNote(root, GLOBAL, { store, decisions })
    expect((await runDreams(GLOBAL, { by: 'manual' }, { ...deps(), preRunSnapshots })).kind).toBe('completed')
    expect([requestSystems.length, fillSystems.length]).toEqual([1, 1])
    expectRestoreNoteAtEnd(requestSystems[0]!, DRILL_REQUEST_SYSTEM_PROMPT)
    expectRestoreNoteAtEnd(fillSystems[0]!, DRILL_FILL_SYSTEM_PROMPT)
    for (const user of [...requestPrompts, ...fillPrompts]) expect(user).not.toContain(RESTORE_NOTE)
  })

  it('没有还原时写下的意见：请求、补写两次调用的系统提示词和常量全等，末尾不多一节', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    expect((await runDreams(GLOBAL, { by: 'manual' }, deps())).kind).toBe('completed')
    expect(requestSystems).toEqual([DRILL_REQUEST_SYSTEM_PROMPT])
    expect(fillSystems).toEqual([DRILL_FILL_SYSTEM_PROMPT])
  })

  it('请求阶段：代码标出的缺口交给模型；补写阶段：原对话原样（不遮盖）包在引用标签里、带编号', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(requestPrompts[0]).toContain('mem_d')
    expect(requestPrompts[0]).toContain('missing-basis')
    expect(requestPrompts[0]).toContain('missing-alternatives')
    expect(fillPrompts).toHaveLength(1)
    const fill = fillPrompts[0]!
    expect(fill).toContain(`<${DIALOGUE_QUOTE_TAG}>`)
    expect(fill).toContain(`[#1] `)
    for (const text of [USER_REASON, ASSISTANT_REPLY, TOOL_OUTPUT]) expect(fill).toContain(text)
    expect(fill).toContain(FAKE_SECRET.sk)
    // 只读锚的那一段：第二轮不在里面
    expect(fill).not.toContain(USER_PAST)
  })

  it('状态页补回过去的状态：写成这条记忆名下的 recovered 历史版本，记忆文件不动；回执记版本标识', async () => {
    const [page] = await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect(stable(await get('mem_p'))).toEqual(stable(page!))
    const versions = await versionsOf('mem_p')
    expect(versions).toHaveLength(1)
    const v = versions[0]!
    expect(v).toMatchObject({ kind: RECOVERED_VERSION, startedAt: sec(11), endedAt: sec(11) })
    expect(v.record).toMatchObject({ id: 'mem_p', content: '用 npm', summary: '那时用 npm', factTime: '2024-03', sourceTrail: [{ sessionId: 's1', eventRange: [5, 5], at: sec(11), by: 'dreams', change: 'state-change' }] })
    expect(v.writes[0]!.reason).toBe('后来换成 pnpm')
    const entry = (await entryOf('run_1'))!
    expect(entry.changes ?? []).toEqual([])
    expect(entry.recoveredVersions).toEqual([{ op: v.writes[0]!.op, memoryId: 'mem_p', scopeKey: 'global', versionId: v.versionId, at: NOW }])
    expect(entry.drillDown!.filled).toEqual([{ memoryId: 'mem_p', gap: 'fact-gap', kind: 'recovered', opId: v.writes[0]!.op, excerpts: [{ sessionId: 's1', seq: 5, speaker: 'user', text: USER_PAST }] }])
    // 撤销入口认得这条只有补回版本的条目
    expect(undoRuleOf(entry as Parameters<typeof undoRuleOf>[0]).targets).toEqual(['mem_p'])
    // 没有改记忆文件：条目的概述保留建条目时的原值，不写「整理 0 条」
    expect(entry.summary).toBe('记忆梦境')
  })

  it('同一次运行里细化和补回各写各的；操作 id 按运行 id 编号、互不相同', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [REFINE_FROM_USER, RECOVER_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    const entry = (await entryOf('run_1'))!
    const ops = [entry.changes![0]!.id, entry.recoveredVersions![0]!.op]
    expect(new Set(ops).size).toBe(2)
    for (const op of ops) expect(op.startsWith('run_1:drill:')).toBe(true)
    expect(entry.drillDown!.drills).toBe(2)
  })
})

it('补回没给依据时只跳过这份稿，后面有依据的细化照常写入', async () => {
  await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
  requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap'), requestOf('mem_d', 'missing-basis')] }]
  fillReplies = [{ ...RECOVER_FROM_USER, evidence: [] }, REFINE_FROM_USER]
  expect((await dream()).kind).toBe('completed')
  expect(await skippedOf()).toEqual([{ step: 'drill-down', kind: 'drill-down', target: 'mem_p', reason: 'draft-unusable' }])
  expect((await entryOf('run_1'))!.drillDown!.proposals).toEqual([])
  expect(await versionsOf('mem_p')).toEqual([])
  expect((await get('mem_d')).content).toBe(REFINED)
})

describe('推断的交给用户', () => {
  it('只给用户和助手的话编号：工具结果照样给模型看，但不带编号、不能当依据引用', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'refine', add: ADD, evidence: [1, 3] }]
    await dream()
    const lines = fillPrompts[0]!.split('\n')
    expect(lines.find(l => l.includes(USER_REASON))!.startsWith('[#1] ')).toBe(true)
    expect(lines.find(l => l.includes(ASSISTANT_REPLY))!.startsWith('[#2] ')).toBe(true)
    expect(lines.find(l => l.includes(TOOL_OUTPUT))!.includes('[#')).toBe(false)
    expect(fillPrompts[0]).not.toContain('[#3]')
    expect((await entryOf('run_1'))?.drillDown?.proposals ?? []).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'unknown-ref' }))
  })

  it('依据里有助手的话：不写，稿和依据节选进报告（已遮盖）', async () => {
    const [d] = await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'refine', add: `${ADD}版本见 ${FAKE_SECRET.sk}`, evidence: [1, 2] }]
    expect((await dream()).kind).toBe('completed')
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    const entry = (await entryOf('run_1'))!
    expect(entry.changes ?? []).toEqual([])
    const [proposal] = entry.drillDown!.proposals
    expect(proposal).toMatchObject({ memoryId: 'mem_d', gap: 'missing-basis', kind: 'refine' })
    expect(proposal!.content).not.toContain(FAKE_SECRET.sk)
    expect(proposal!.excerpts.map(e => [e.seq, e.speaker])).toEqual([[1, 'user'], [2, 'assistant']])
    expect(JSON.stringify(proposal!.excerpts)).not.toContain(FAKE_SECRET.sk)
    expect(entry.drillDown!.filled).toEqual([])
  })

  it('没给依据：交给用户；引用了没读到的编号：拒收，不写也不交给用户', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ result: 'refine', add: ADD }, { ...RECOVER_FROM_USER, evidence: [3, 99] }]
    expect((await dream()).kind).toBe('completed')
    const entry = (await entryOf('run_1'))!
    expect(entry.drillDown!.proposals.map(p => p.memoryId)).toEqual(['mem_d'])
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_p', reason: 'unknown-ref' }))
  })

  it('模型说补不上、回复读不出：这处不补，不写', async () => {
    const [d, p] = await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ result: 'none' }, '补不上', '还是补不上']
    expect((await dream()).kind).toBe('completed')
    // 两处都读了、都问了（第二处读不出的回复重问了一次）
    expect(fillPrompts).toHaveLength(3)
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    expect(stable(await get('mem_p'))).toEqual(stable(p!))
    expect(await versionsOf('mem_p')).toEqual([])
  })
})

describe('写入时的密钥拦截照常', () => {
  it('细化稿把会话里的疑似密钥带进正文：不写', async () => {
    const [d] = await seed([DECISION])
    sessions.set('s1', logOf([turn(0, sec(0)), user(1, `改用 pnpm，registry token 是 ${FAKE_SECRET.github}`, sec(1))]))
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'refine', add: `依据：token ${FAKE_SECRET.github}`, evidence: [1] }]
    await dream()
    // 交给模型的原文不遮盖
    expect(fillPrompts[0]).toContain(FAKE_SECRET.github)
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    expect((await entryOf('run_1'))?.changes ?? []).toEqual([])
  })

  it('补回版本带疑似密钥：不写版本、不记回执', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ ...RECOVER_FROM_USER, content: `用 npm，token ${FAKE_SECRET.sk}` }]
    await dream()
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))?.recoveredVersions ?? []).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ kind: 'recover-version', target: 'mem_p', reason: 'has-secret' }))
  })
})

describe('请求的核对（经整次运行）', () => {
  it('锚不属于这条记忆、不是交给模型的候选：不读，记进跳过清单', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [
      requestOf('mem_d', 'missing-basis', { anchor: 2 }),
      requestOf('mem_zz', 'missing-basis'),
    ] }]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(readCalls).toEqual([])
    expect(fillPrompts).toEqual([])
    const skipped = await skippedOf()
    expect(skipped).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'anchor-not-owned' }))
    expect(skipped).toContainEqual(expect.objectContaining({ target: 'mem_zz', reason: 'unknown-memory' }))
  })

  it('核实矛盾不在这一步做：拒绝，不读', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { purpose: 'verify-conflict' })] }]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(readCalls).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'purpose-elsewhere' }))
  })

  it('历史版本的锚也属于这条记忆：编号接在当前出处后面', async () => {
    const [d] = await seed([{ ...DECISION, sourceTrail: [anchor('s2', [0, 1], sec(100))] }])
    sessions.set('s2', logOf([turn(0, sec(100)), user(1, '记一下', sec(101))]))
    listed = new Set(['s1', 's2'])
    await store.history.write(layerOf(await located('mem_d')), {
      versionId: 'v-early', record: { ...d!, sourceTrail: [anchor('s1', [0, 3], sec(0))], source: { sessionId: 's1', eventRange: [0, 3], sourceMode: 'user-explicit' } }, extras: {}, startedAt: sec(0), endedAt: sec(50), kind: 'state-change', writes: [],
    })
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { anchor: 2 })] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(readCalls).toEqual(['s1'])
    expect((await get('mem_d')).content).toBe(REFINED)
  })

  it('按关键词找：读整个会话里含关键词的消息（不分大小写），不开窗', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: '用 NPM' })] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]).toContain(USER_PAST)
    expect(fillPrompts[0]).not.toContain(USER_REASON)
  })

  it(`按关键词找最多给 ${DRILL_FIND_HITS} 条`, async () => {
    await seed([DECISION])
    const many = Array.from({ length: DRILL_FIND_HITS + 3 }, (_, i) => user(i + 1, `命中-${String(i).padStart(2, '0')}`, sec(i + 1)))
    sessions.set('s1', logOf([turn(0, sec(0)), ...many]))
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: '命中' })] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]!.match(/命中-\d\d/g)).toHaveLength(DRILL_FIND_HITS)
    expect(fillPrompts[0]!.match(/命中-\d\d/g)).toEqual(['命中-03', '命中-04', '命中-05', '命中-06', '命中-07', '命中-08', '命中-09', '命中-10'])
  })

  it('关键词命中超出字符预算时，按日志顺序交出最近的整条消息', async () => {
    await seed([DECISION])
    const many = Array.from({ length: 11 }, (_, i) => user(i + 1, `命中-${i}`.padEnd(DRILL_READ_MAX_CHARS / 2, '长'), sec(i + 1)))
    sessions.set('s1', logOf([turn(0, sec(0)), ...many]))
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: '命中' })] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]!.match(/命中-\d+/g)).toEqual(['命中-9', '命中-10'])
  })
})

describe('下钻上限', () => {
  it('名额用完的请求不读、记进跳过清单；这条下次运行再提', async () => {
    maxDrills = 1
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(readCalls).toEqual(['s1'])
    expect((await entryOf('run_1'))!.drillDown!.drills).toBe(1)
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_p', reason: 'over-limit' }))
    requestReplies = []
    await dream()
    expect(requestPrompts).toHaveLength(2)
    expect(requestPrompts[1]).toContain('mem_p')
    // 补完的那条是梦境自己改的，不算上次以来的变化
    expect(requestPrompts[1]).not.toContain('mem_d')
  })

  it('上限是 0：这一步不调模型、不读会话', async () => {
    maxDrills = 0
    await seed([DECISION])
    expect((await dream()).kind).toBe('completed')
    expect(requestPrompts).toEqual([])
    expect(readCalls).toEqual([])
  })

  it('上限写坏了按缺省（5）', async () => {
    maxDrills = -3
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(readCalls).toEqual(['s1'])
  })

  it('没读到会话日志的不占名额', async () => {
    maxDrills = 1
    await seed([{ ...DECISION, sourceTrail: [anchor('s_gone', [0, 3], sec(0))] }, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    await dream()
    expect((await versionsOf('mem_p'))).toHaveLength(1)
    expect((await entryOf('run_1'))!.drillDown!.drills).toBe(1)
  })
})

describe('读不到的锚', () => {
  it('会话不在宿主的会话列表里：列进报告，不读日志', async () => {
    await seed([{ ...DECISION, sourceTrail: [anchor('s_gone', [0, 3], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(readCalls).toEqual([])
    expect((await entryOf('run_1'))!.drillDown).toEqual({
      drills: 0, archivedSessionsRead: 0, filled: [], proposals: [],
      unreadable: [{ memoryId: 'mem_d', sessionId: 's_gone', eventRange: [0, 3], at: sec(0), reason: 'session-gone' }],
    })
  })

  it('标了不回看的会话：列进报告，不读日志', async () => {
    await seed([DECISION])
    await noReview.mark('s1', NOW)
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(readCalls).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.unreadable).toEqual([{ memoryId: 'mem_d', sessionId: 's1', eventRange: [0, 3], at: sec(0), reason: 'no-review' }])
  })

  it('锚失效（序号对不上、按时间也找不回）：列进报告', async () => {
    // 锚的时间早于会话里的每一轮
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [20, 23], T0 - 60_000)] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.unreadable).toEqual([{ memoryId: 'mem_d', sessionId: 's1', eventRange: [20, 23], at: T0 - 60_000, reason: 'anchor-lost' }])
  })

  it('锚那一段没有可读的消息：列进报告', async () => {
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [0, 0], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.unreadable.map(u => u.reason)).toEqual(['empty'])
  })

  it('序号对不上、时间对得上别的一轮：按时间重新定位，整段平移', async () => {
    // 会话前面多了一轮：原来的 [0,3] 现在在 [5,8]；seq 0 起那一段的时间和锚对不上
    sessions.set('s1', logOf([
      turn(0, sec(-20)), user(1, '更早的一轮', sec(-19)), assistant(2, '更早的回答', sec(-18)), tool(3, '更早的工具结果', sec(-17)), assistant(4, '更早的收尾', sec(-16)),
      turn(5, sec(0)), user(6, USER_REASON, sec(1)), assistant(7, ASSISTANT_REPLY, sec(2)), tool(8, TOOL_OUTPUT, sec(3)),
      turn(9, sec(10)), user(10, USER_PAST, sec(11)),
    ]))
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]).toContain(USER_REASON)
    expect(fillPrompts[0]).not.toContain('更早的一轮')
    expect(fillPrompts[0]).not.toContain(USER_PAST)
  })

  it('没有改动性质的旧锚：序号对不上也按序号原样读，不按时间重新定位', async () => {
    sessions.set('s1', logOf([
      turn(0, sec(-20)), user(1, '更早的一轮', sec(-19)), assistant(2, '更早的回答', sec(-18)),
      turn(3, sec(0)), user(4, USER_REASON, sec(1)),
    ]))
    await seed([{ ...DECISION, sourceTrail: [{ sessionId: 's1', eventRange: [0, 1], sourceMode: 'user-explicit', at: sec(0) }] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]).toContain('更早的一轮')
    expect(fillPrompts[0]).not.toContain(USER_REASON)
  })
})

describe('这次读不出：不列报告、不占名额，下次重试', () => {
  const retried = async () => {
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))?.drillDown?.unreadable ?? []).toEqual([])
    expect((await entryOf('run_1'))?.drillDown?.drills ?? 0).toBe(0)
    // 下次运行（这条没再改过）仍交给模型、照常读
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    return async () => {
      await dream()
      expect(requestPrompts.at(-1)).toContain('mem_d')
      expect((await get('mem_d')).content).toBe(REFINED)
    }
  }

  it('宿主列不出会话列表', async () => {
    await seed([DECISION])
    listed = null
    const next = await retried()
    listed = new Set(['s1'])
    await next()
  })

  it('会话在列表里、日志读不出', async () => {
    await seed([DECISION])
    logFails = new Set(['s1'])
    const next = await retried()
    logFails = new Set()
    await next()
  })

  it('存档状态读不出：不当存档也不当没存档', async () => {
    await seed([DECISION])
    archived = null
    const next = await retried()
    expect(readCalls).toEqual([])
    archived = new Set()
    await next()
  })

  it('「不回看」清单读不出', async () => {
    await seed([DECISION])
    // 这个会话的标记文件位置上是个目录：读它报错，不是「不存在」
    const blocker = join(root, STATE_DIR, 'no-review', `${createHash('sha1').update('s1').digest('hex')}.json`)
    await mkdir(blocker, { recursive: true })
    const next = await retried()
    await rm(blocker, { recursive: true })
    await next()
  })
})

describe('存档会话', () => {
  it('补缺口不读存档会话：拒绝、不读、不列进读不到；报告里读了 0 个存档会话', async () => {
    await seed([DECISION])
    archived = new Set(['s1'])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(readCalls).toEqual([])
    expect((await entryOf('run_1'))?.drillDown?.unreadable ?? []).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'archived-fill-gap' }))
  })

  const pairDeps = (): DrillSourceDeps => ({ host, noReview, limit: 5 })
  const req = (a: DrillAnchor, purpose: DrillRequest['purpose'] = 'verify-conflict'): DrillRequest => ({ memoryId: 'mem_d', gap: 'conflict', purpose, anchor: a })
  const live: DrillAnchor = { sessionId: 's1', eventRange: [0, 3], at: sec(0), change: 'refine' }
  const old: DrillAnchor = { sessionId: 's_old', eventRange: [0, 1], at: sec(0), change: 'refine' }
  const old2: DrillAnchor = { sessionId: 's_old', eventRange: [4, 5], at: sec(10), change: 'refine' }

  it('核实矛盾：这一对没存档的锚都试过之后才读存档会话；读过的存档会话按会话去重计数', async () => {
    sessions.set('s_old', S1())
    listed = new Set(['s1', 's_old'])
    archived = new Set(['s_old'])
    const log = newDrillLog()
    const pairAnchors = [live, old, old2]
    expect(await drillRead({ ...req(old), pairAnchors }, log, pairDeps())).toEqual({ kind: 'refused', reason: 'archived-too-early' })
    expect(readCalls).toEqual([])
    expect((await drillRead({ ...req(live), pairAnchors }, log, pairDeps())).kind).toBe('read')
    expect(log.attempted.has(drillAnchorKey(live))).toBe(true)
    const first = await drillRead({ ...req(old), pairAnchors }, log, pairDeps())
    expect(first).toMatchObject({ kind: 'read', sessionId: 's_old', isArchived: true })
    expect((await drillRead({ ...req(old2), pairAnchors }, log, pairDeps())).kind).toBe('read')
    expect(log.used).toBe(3)
    expect([...log.archivedSessions]).toEqual(['s_old'])
  })

  it('读到的一段：给出交给编号的事件和其中用户原话的序号；只读，不写侧表', async () => {
    const log = newDrillLog()
    const out = await drillRead(req(live, 'fill-gap'), log, pairDeps())
    expect(out.kind).toBe('read')
    if (out.kind !== 'read') return
    expect(out.events.map(e => e.seq)).toEqual([1, 2, 3])
    expect([...out.userSeqs]).toEqual([1])
    expect(out.isArchived).toBe(false)
    expect(log.used).toBe(1)
    expect(log.unreadable).toEqual([])
  })

  it('别的宿主写下的锚：不查存档、不列会话、不读这边的同名会话，不占名额；报告里记来自别的宿主，同一行只记一次', async () => {
    const log = newDrillLog()
    const foreign = { ...live, host: 'antigravity', digest: 'ab'.repeat(32) }
    for (const a of [foreign, foreign, { ...foreign, digest: 'cd'.repeat(32) }]) {
      expect(await drillRead(req(a, 'fill-gap'), log, pairDeps())).toEqual({ kind: 'unreadable', reason: 'other-host' })
    }
    expect([listCalls, readCalls, log.used]).toEqual([0, [], 0])
    expect(log.attempted.has(drillAnchorKey(live))).toBe(false)
    expect(log.unreadable).toEqual([{ memoryId: 'mem_d', sessionId: 's1', eventRange: [0, 3], at: sec(0), reason: 'other-host' }])
  })

  const foreignAnchor = (extra: Partial<SourceAnchor> = {}) => anchor('s1', [0, 3], sec(0), { host: 'antigravity', digest: 'ab'.repeat(32), ...extra })

  it('补缺口：出处全是别的宿主写下的，不拿去问模型，也不读会话；报告里这条记忆记一处来自别的宿主', async () => {
    await seed([{ ...DECISION, sourceTrail: [foreignAnchor(), foreignAnchor({ digest: 'cd'.repeat(32) })] }])
    expect((await dream()).kind).toBe('completed')
    expect(requestPrompts).toEqual([])
    expect([listCalls, readCalls]).toEqual([0, []])
    expect((await entryOf('run_1'))?.drillDown?.unreadable.map(u => [u.memoryId, u.reason])).toEqual([['mem_d', 'other-host']])
  })

  it('补缺口：出处全是别的宿主写下的、代码没标出缺口的，报告里不记', async () => {
    await seed([{ id: 'mem_n', type: 'note', name: '缩进', content: '缩进用两个空格。', summary: '两个空格', sourceTrail: [foreignAnchor()] }])
    expect((await dream()).kind).toBe('completed')
    expect([requestPrompts, listCalls, readCalls]).toEqual([[], 0, []])
    expect((await entryOf('run_1'))?.drillDown?.unreadable ?? []).toEqual([])
  })

  it('补缺口：两种出处都有时只列这边读得了的，模型选第 1 个就读到原文，不为别的宿主那个记读不到', async () => {
    await seed([{ ...DECISION, sourceTrail: [foreignAnchor(), anchor('s1', [0, 3], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(readCalls).toEqual(['s1'])
    expect((await entryOf('run_1'))?.drillDown).toMatchObject({ drills: 1, unreadable: [] })
  })

  it('确认读不到的锚也算试过；名额满了拒绝（没读到日志的不算名额）', async () => {
    const log = newDrillLog()
    const gone: DrillAnchor = { sessionId: 's_gone', eventRange: [0, 1], at: sec(0) }
    expect(await drillRead(req(gone, 'fill-gap'), log, pairDeps())).toEqual({ kind: 'unreadable', reason: 'session-gone' })
    expect(log.attempted.has(drillAnchorKey(gone))).toBe(true)
    expect(log.used).toBe(0)
    const tight = { ...pairDeps(), limit: 1 }
    expect((await drillRead(req(live, 'fill-gap'), log, tight)).kind).toBe('read')
    expect(await drillRead(req(live, 'fill-gap'), log, tight)).toEqual({ kind: 'refused', reason: 'over-limit' })
  })
})

describe('从原话出处锚下钻补回的版本', () => {
  /** 状态页：写入处在 s0，原话出处是 s1 的两轮；请求读第 2 个锚（原话出处）。 */
  async function fromQuote(fill: unknown) {
    await seed([{ ...PAGE, sourceTrail: [anchor('s0', [0, 1], sec(0), { change: 'create' }), anchor('s1', [0, 6], sec(0), { kind: 'quote' })] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap', { anchor: 2 })] }]
    fillReplies = [fill]
    expect((await dream()).kind).toBe('completed')
  }
  /** 在项目 /proj/a 的会话里按记忆回查（宿主会话列表里的会话都在这个项目下）。 */
  const sourceOf = (anchorIndex: number) => executeSource({ memoryId: 'mem_p', anchor: anchorIndex }, { workspacePath: '/proj/a', session: { id: 'cur' } }, {
    store, noReview, workspacesOf: ownDirectory,
    host: { ...host, sessionTitleOf: async () => undefined, listSessions: async () => [...listed!].map(id => ({ id, cwd: '/proj/a', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })) },
  })

  it('直接写：锚标成原话出处；那个会话标了不回看后，按记忆回查这个锚被拒', async () => {
    await fromQuote(RECOVER_FROM_USER)
    const versions = await versionsOf('mem_p')
    expect(versions[0]!.record.sourceTrail).toEqual([{
      sessionId: 's1', eventRange: [5, 5], sourceMode: 'user-explicit', at: sec(11), evidence: { user: true, tool: false }, change: 'state-change', by: 'dreams', kind: 'quote',
    }])
    expect(await sourceOf(3)).toMatchObject({ kind: 'ok', sessionId: 's1' })
    await noReview.mark('s1', NOW)
    expect(renderSourceResult(await sourceOf(3))).toBe('这个会话不可回看。')
  })

  it('交给用户的补回稿：稿里的锚标成原话出处，采纳后写下的版本同样标着', async () => {
    await fromQuote({ ...RECOVER_FROM_USER, evidence: [3, 4] })
    const [proposal] = (await entryOf('run_1'))!.drillDown!.proposals
    expect(proposal!.anchor).toMatchObject({ sessionId: 's1', kind: 'quote' })
    const adoptDeps = { store, decisions, snapshots, dreams, checkups: { isInProgress: async () => false }, isRunRestored: async () => false, log: quiet, now: () => NOW }
    expect(await adoptDrillProposal('run_1', proposal!.id!, adoptDeps)).toMatchObject({ kind: 'adopted' })
    expect((await versionsOf('mem_p'))[0]!.record.sourceTrail).toEqual([expect.objectContaining({ sessionId: 's1', kind: 'quote' })])
  })

  it('从写入处锚补回的：锚和原来一样，不带原话出处标记', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    expect((await versionsOf('mem_p'))[0]!.record.sourceTrail).toEqual([{
      sessionId: 's1', eventRange: [5, 5], sourceMode: 'user-explicit', at: sec(11), evidence: { user: true, tool: false }, change: 'state-change', by: 'dreams',
    }])
  })
})

describe('推断补充的采纳', () => {
  /** 范围此刻有没有被认领（运行中为真）。 */
  let isClaimed = false
  const adoptDeps = () => ({ store, decisions, snapshots, dreams, checkups: { isInProgress: async () => isClaimed }, isRunRestored: async () => false, log: quiet, now: () => NOW })
  /** 跑一次，交给用户一份细化稿（依据里有助手的话）、一份补回稿（同样有助手的话）。 */
  async function handOver() {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ result: 'refine', add: ADD, evidence: [1, 2] }, { ...RECOVER_FROM_USER, evidence: [3, 4] }]
    await dream()
    const [refine, recovered] = (await entryOf('run_1'))!.drillDown!.proposals
    return { refine: refine!, recovered: recovered! }
  }
  beforeEach(() => { isClaimed = false })

  it('先问你时分档现读失败，后续读取恢复也不能直接改重要记忆', async () => {
    tier = 'gatekeep'
    const [original] = await seed([DECISION])
    const file = (await located('mem_d')).filePath
    let fault: FailingRead
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [() => { fault = failRead(file); return REFINE_FROM_USER }]
    const result = await dream()
    expect(fault!.failed).toBe(1)
    expect(await get('mem_d')).toEqual(original)
    expect(result.kind).toBe('failed')
  })

  describe.each(oldStepHosts)('%s时补写重要记忆', mode => {
    async function fill(setting: string) {
      tier = setting
      const initial = await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
      beforeDrill = [investigationAttempt(mode, root, store, decisions)]
      requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
      fillReplies = [REFINE_FROM_USER, RECOVER_FROM_USER]
      expect((await dream()).kind).toBe('completed')
      const report = await oldStepReport(mode, adoptDeps())
      if (setting === 'gatekeep') {
        expect([await get('mem_d'), await get('mem_p')]).toEqual(initial)
        expect(await versionsOf('mem_d')).toEqual([])
        expect(await versionsOf('mem_p')).toEqual([])
        expect(report.drill!.filled).toEqual([])
        expect(report.drill!.proposals).toMatchObject([
          { memoryId: 'mem_d', kind: 'refine', state: 'open', isAdoptable: true, content: REFINED },
          { memoryId: 'mem_p', kind: 'recovered', state: 'open', isAdoptable: true, content: '用 npm', factTime: '2024-03' },
        ])
      }
      return report.drill!
    }

    it.each(['gatekeep', 'trust'])('%s 档依据不足时也标出重要稿，普通稿不标', async setting => {
      tier = setting
      await seed([{ ...DECISION, type: 'knowledge' }, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
      beforeDrill = [investigationAttempt(mode, root, store, decisions)]
      requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
      fillReplies = [{ result: 'refine', add: ADD }, { ...RECOVER_FROM_USER, evidence: [3, 4] }]
      expect((await dream()).kind).toBe('completed')
      const entry = (await entryOf('run_1'))!
      expect(entry.dreamsImportantIds).toEqual([entry.drillDown!.proposals[1]!.id])
      const report = await oldStepReport(mode, adoptDeps())
      expect(report.drill!.proposals.map(p => [p.memoryId, p.isImportant])).toEqual([['mem_p', true], ['mem_d', undefined]])
    })

    it('先问你时细化和补回的稿号都记进账本，报告里两份稿都标重要', async () => {
      const { proposals } = await fill('gatekeep')
      expect((await entryOf('run_1'))!.dreamsImportantIds).toEqual(proposals.map(p => p.id))
      expect(proposals.map(p => p.isImportant)).toEqual([true, true])
    })

    it.each(['gatekeep', 'trust'])('%s 档细化和补回的采纳结果与直接写入相同，自主优化标重要', async setting => {
      const drill = await fill(setting)
      if (setting === 'gatekeep') {
        for (const p of drill.proposals) expect(await adoptDrillProposal('run_1', p.id!, adoptDeps())).toMatchObject({ kind: 'adopted', memoryId: p.memoryId })
      } else {
        expect(drill.proposals).toEqual([])
        expect(drill.filled).toMatchObject([{ kind: 'refine', isImportant: true }, { kind: 'recovered', isImportant: true }])
      }
      expect((await get('mem_d')).content).toBe(REFINED)
      expect(await get('mem_p')).toMatchObject(PAGE)
      expect(await versionsOf('mem_p')).toMatchObject([{ kind: 'recovered', record: {
        content: '用 npm', summary: '那时用 npm', factTime: '2024-03', sourceTrail: [{ sessionId: 's1', eventRange: [5, 5] }],
      } }])
    })

    it('先问你时用户明说但类型不在重点里的仍直接写', async () => {
      tier = 'gatekeep'
      await seed([{ ...DECISION, type: 'knowledge' }])
      beforeDrill = [investigationAttempt(mode, root, store, decisions)]
      requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
      fillReplies = [REFINE_FROM_USER]
      expect((await dream()).kind).toBe('completed')
      expect((await get('mem_d')).content).toBe(REFINED)
      const report = await oldStepReport(mode, adoptDeps())
      expect(report.drill!.proposals).toEqual([])
      expect(report.drill!.filled[0]).not.toHaveProperty('isImportant')
    })

    it('两份稿出完后用户改过记忆，采纳都不覆盖也不补历史', async () => {
      const drill = await fill('gatekeep')
      for (const p of drill.proposals) {
        await store.updateIfLive({ id: p.memoryId }, cur => ({ ...cur, content: '前台改过' }))
        expect(await adoptDrillProposal('run_1', p.id!, adoptDeps())).toEqual({ kind: 'stale' })
        expect((await get(p.memoryId)).content).toBe('前台改过')
      }
      expect(await versionsOf('mem_p')).toEqual([])
    })
  })

  it('交给用户的稿带稳定的 id、待定状态和采纳要用的依据', async () => {
    const { refine, recovered } = await handOver()
    expect(refine).toMatchObject({ state: 'open', basis: { memoryId: 'mem_d', scopeKey: 'global' }, expect: { content: DECISION.content } })
    expect(recovered).toMatchObject({ state: 'open', basis: { memoryId: 'mem_p', scopeKey: 'global' }, anchor: { sessionId: 's1' } })
    expect(refine.id).toMatch(/^run_1:/)
    expect(new Set([refine.id, recovered.id]).size).toBe(2)
  })

  it('采纳细化稿：正文换成稿里的，回执记进这次运行的条目、稿标已采纳；撤销后恢复原样', async () => {
    const { refine } = await handOver()
    const r = await adoptDrillProposal('run_1', refine.id!, adoptDeps())
    expect(r).toMatchObject({ kind: 'adopted', memoryId: 'mem_d' })
    expect((await get('mem_d')).content).toBe(REFINED)
    const entry = (await entryOf('run_1'))!
    const receipt = entry.changes!.find(c => c.memoryId === 'mem_d')!
    expect(r).toMatchObject({ receiptOp: receipt.op })
    expect(entry.drillDown!.proposals[0]).toMatchObject({ state: 'adopted', receiptOp: receipt.op })
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'stale' })
    expect(await undo('run_1', receipt.op)).toMatchObject({ kind: 'undone' })
    expect((await get('mem_d')).content).toBe(DECISION.content)
  })

  const later = NOW + 1000
  it('原样采纳细化稿：沿用原来的内容时间', async () => {
    const { refine } = await handOver()
    const before = settledAt(await get('mem_d'))
    const adopted = await adoptDrillProposal('run_1', refine.id!, { ...adoptDeps(), now: () => later })
    expect(await get('mem_d')).toMatchObject({ content: REFINED, updatedAt: later, lastChange: { by: 'gui' } })
    expect(settledAt(await get('mem_d'))).toEqual(before)
    expect(await undo('run_1', (adopted as { receiptOp: string }).receiptOp)).toMatchObject({ kind: 'undone' })
    expect(settledAt(await get('mem_d'))).toEqual(before)
  })

  it('带补充要求采纳细化稿：内容是用户当场定的，时间算采纳那一刻', async () => {
    const { refine } = await handOver()
    expect(await adoptDrillProposal('run_1', refine.id!, { ...adoptDeps(), now: () => later }, { content: '项目改用 pnpm 10。', summary: '用 pnpm 10' })).toMatchObject({ kind: 'adopted' })
    expect(settledAt(await get('mem_d'))).toEqual({ from: later, to: later, isGui: true })
  })

  it('采纳补回稿：写成这条记忆名下的历史版本，回执记进条目；能单撤', async () => {
    const { recovered } = await handOver()
    const r = await adoptDrillProposal('run_1', recovered.id!, adoptDeps())
    expect(r).toMatchObject({ kind: 'adopted', memoryId: 'mem_p' })
    const [v] = await versionsOf('mem_p')
    expect(v).toMatchObject({ kind: RECOVERED_VERSION, record: { content: '用 npm', factTime: '2024-03' } })
    const entry = (await entryOf('run_1'))!
    expect(entry.recoveredVersions!.map(x => x.op)).toEqual([v!.writes[0]!.op])
    expect(entry.drillDown!.proposals[1]).toMatchObject({ state: 'adopted', receiptOp: v!.writes[0]!.op })
    expect(r).toMatchObject({ receiptOp: v!.writes[0]!.op })
    expect(await undo('run_1', v!.writes[0]!.op)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
  })

  it('采纳补回稿时标已采纳写失败：重试不再写第二份版本，只补标已采纳；撤销能拿掉那一份', async () => {
    const { recovered } = await handOver()
    const mark = decisions.markDrillProposalAdopted.bind(decisions)
    decisions.markDrillProposalAdopted = async () => { throw new Error('账本写不进') }
    await expect(adoptDrillProposal('run_1', recovered.id!, adoptDeps())).rejects.toThrow('账本写不进')
    decisions.markDrillProposalAdopted = mark
    expect((await entryOf('run_1'))!.drillDown!.proposals[1]).toMatchObject({ state: 'open' })
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toMatchObject({ kind: 'adopted', memoryId: 'mem_p', receiptOp: recovered.id })
    const versions = await versionsOf('mem_p')
    expect(versions).toHaveLength(1)
    expect((await entryOf('run_1'))!.drillDown!.proposals[1]).toMatchObject({ state: 'adopted', receiptOp: recovered.id })
    expect(await undo('run_1', recovered.id!)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
  })

  /** 第一次采纳补回稿时版本文件写不进：回执已先记下、版本没落盘、稿还待定。 */
  async function adoptWithFailedWrite(id: string) {
    const history = store.history
    const write = history.write.bind(history)
    history.write = async () => { throw new Error('写不进') }
    await expect(adoptDrillProposal('run_1', id, adoptDeps())).rejects.toThrow('写不进')
    history.write = write
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.proposals[1]).toMatchObject({ state: 'open' })
    return (await entryOf('run_1'))!.recoveredVersions!.find(x => x.op === id)!
  }

  it('采纳补回稿时版本文件写不进：重试按回执里的版本标识写上，只有一份、不新记回执，稿标已采纳；撤销能拿掉', async () => {
    const { recovered } = await handOver()
    const receipt = await adoptWithFailedWrite(recovered.id!)
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toMatchObject({ kind: 'adopted', memoryId: 'mem_p', receiptOp: recovered.id })
    const versions = await versionsOf('mem_p')
    expect(versions.map(v => v.versionId)).toEqual([receipt.versionId])
    expect(versions[0]).toMatchObject({ kind: RECOVERED_VERSION, record: { content: '用 npm', factTime: '2024-03' } })
    const entry = (await entryOf('run_1'))!
    expect(entry.recoveredVersions).toEqual([receipt])
    expect(entry.drillDown!.proposals[1]).toMatchObject({ state: 'adopted', receiptOp: recovered.id })
    expect(await undo('run_1', recovered.id!)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
  })

  it('采纳补回稿重试时历史读不全：回 failed，不写版本、不标已采纳', async () => {
    const { recovered } = await handOver()
    await adoptWithFailedWrite(recovered.id!)
    const history = store.history
    const list = history.list.bind(history)
    history.list = async () => ({ versions: [], isComplete: false })
    const r = await adoptDrillProposal('run_1', recovered.id!, adoptDeps())
    history.list = list
    expect(r).toEqual({ kind: 'failed' })
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.proposals[1]).toMatchObject({ state: 'open' })
  })

  it('出稿后手改了目标：采纳回 stale，不写', async () => {
    const { refine, recovered } = await handOver()
    await store.updateIfLive({ id: 'mem_d' }, cur => ({ ...cur, content: '我自己改的', updatedAt: NOW + 5 }))
    await store.updateIfLive({ id: 'mem_p' }, cur => ({ ...cur, content: '我也改了', updatedAt: NOW + 5 }))
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'stale' })
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toEqual({ kind: 'stale' })
    expect((await get('mem_d')).content).toBe('我自己改的')
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.proposals.map(p => p.state)).toEqual(['open', 'open'])
  })

  it('目标不在了：采纳回 gone；稿不在回 gone', async () => {
    const { refine } = await handOver()
    await store.softDelete({ id: 'mem_d' })
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'gone' })
    expect(await adoptDrillProposal('run_1', 'no-such', adoptDeps())).toEqual({ kind: 'gone' })
    expect(await adoptDrillProposal('run_x', refine.id!, adoptDeps())).toEqual({ kind: 'gone' })
  })

  it('不用：稿标已不用，之后采纳回 stale；再点不用也回 stale', async () => {
    const { refine } = await handOver()
    expect(await dismissDrillProposal('run_1', refine.id!, adoptDeps())).toBe('dismissed')
    expect((await entryOf('run_1'))!.drillDown!.proposals[0]).toMatchObject({ state: 'dismissed' })
    expect(await dismissDrillProposal('run_1', refine.id!, adoptDeps())).toBe('stale')
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'stale' })
    expect((await get('mem_d')).content).toBe(DECISION.content)
  })

  it('目标改过或不在了：不用照常做成，稿标已不用，不碰记忆', async () => {
    const { refine, recovered } = await handOver()
    await store.updateIfLive({ id: 'mem_p' }, cur => ({ ...cur, content: '我自己改的', updatedAt: NOW + 5 }))
    await store.softDelete({ id: 'mem_d' })
    expect(await dismissDrillProposal('run_1', refine.id!, adoptDeps())).toBe('dismissed')
    expect(await dismissDrillProposal('run_1', recovered.id!, adoptDeps())).toBe('dismissed')
    expect((await entryOf('run_1'))!.drillDown!.proposals.map(p => p.state)).toEqual(['dismissed', 'dismissed'])
    expect((await get('mem_p')).content).toBe('我自己改的')
    expect(await versionsOf('mem_p')).toEqual([])
  })

  it('这次运行还在跑：采纳回 busy，不写', async () => {
    const during: unknown[] = []
    afterDrill = [{
      name: 'probe', needsChanges: false,
      run: async (ctx) => {
        // 运行收尾之前稿已在条目上（模拟收尾记报告和运行停下之间的那一刻）
        isClaimed = true
        await ctx.recordReview({ sessions: [], items: [] })
        const id = ctx.entryId()!
        await store.writeSection(() => decisions.recordDrillReport(id, drillReportOf(ctx.drillLog)))
        const [p] = ctx.drillLog.proposals
        during.push(await adoptDrillProposal(id, p!.id!, adoptDeps()))
      },
    }]
    await handOver()
    expect(during).toEqual([{ kind: 'busy' }])
    expect((await get('mem_d')).content).toBe(DECISION.content)
  })

  it('这次运行的条目读不出：采纳回 failed，什么都不写，稿还待定', async () => {
    const { refine, recovered } = await handOver()
    decisionTable.unreadable.add('run_1')
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'failed' })
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toEqual({ kind: 'failed' })
    decisionTable.unreadable.delete('run_1')
    expect((await get('mem_d')).content).toBe(DECISION.content)
    expect(await versionsOf('mem_p')).toEqual([])
    const entry = (await entryOf('run_1'))!
    expect(entry.changes ?? []).toEqual([])
    expect(entry.drillDown!.proposals.map(p => p.state)).toEqual(['open', 'open'])
  })

  it('条目在却读不出时，记回执、补回回执、标已采纳都报错，不当成功', async () => {
    const { refine } = await handOver()
    const receipt = { id: 'x', op: 'op_x', kind: 'edit', memoryId: 'mem_d', scopeKey: 'global', fields: [], at: NOW } as unknown as Parameters<typeof decisions.appendChange>[1]
    decisionTable.unreadable.add('run_1')
    await expect(decisions.appendChange('run_1', receipt)).rejects.toThrow()
    await expect(decisions.appendRecoveredVersion('run_1', { op: 'op_y', memoryId: 'mem_p', scopeKey: 'global', versionId: 'v1', at: NOW })).rejects.toThrow()
    await expect(decisions.markDrillProposalAdopted('run_1', refine.id!, 'op_z')).rejects.toThrow()
    decisionTable.unreadable.delete('run_1')
    expect(await decisions.appendChange('run_gone', receipt)).toBe(false)
  })

  it('两份补回稿取到同一个版本标识：重试先前那份时不把另一份的版本当成自己的，换一个标识写上、回执跟着改；撤销各拿各的', async () => {
    const { recovered } = await handOver()
    const label = (await entryOf('run_1'))!.workspaces![0]!
    await decisions.addDreamsRun('run_2', { summary: '记忆梦境整理 0 条', workspace: label }, NOW)
    await decisions.recordDrillReport('run_2', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
      proposals: [{ ...recovered, id: 'run_2:drill:1', content: '用 yarn' }],
    })
    const first = await adoptWithFailedWrite(recovered.id!)
    expect(await adoptDrillProposal('run_2', 'run_2:drill:1', adoptDeps())).toMatchObject({ kind: 'adopted' })
    // 另一份稿刚好拿到了先前那份回执里的标识
    expect((await versionsOf('mem_p')).map(v => [v.versionId, v.writes[0]!.op])).toEqual([[first.versionId, 'run_2:drill:1']])
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toMatchObject({ kind: 'adopted', receiptOp: recovered.id })
    const versions = await versionsOf('mem_p')
    const mine = versions.find(v => v.writes[0]!.op === recovered.id)!
    expect(mine).toMatchObject({ record: { content: '用 npm' } })
    expect(mine.versionId).not.toBe(first.versionId)
    expect((await entryOf('run_1'))!.recoveredVersions).toEqual([{ ...first, versionId: mine.versionId }])
    expect(await undo('run_1', recovered.id!)).toMatchObject({ kind: 'undone' })
    expect((await versionsOf('mem_p')).map(v => v.writes[0]!.op)).toEqual(['run_2:drill:1'])
  })

  it('旧版整次撤销标过、没撤干净的条目：这次运行剩下的稿不能再采纳', async () => {
    const { refine, recovered } = await handOver()
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toMatchObject({ kind: 'adopted' })
    // 补回的那一版读不清：撤销撤不掉它（skipped），回执和条目留着
    const loc = await located('mem_p')
    const [v] = await versionsOf('mem_p')
    await store.history.remove(layerOf(loc), 'mem_p', v!.versionId)
    await writeFile(join(loc.dir, HISTORY_DIR, 'mem_p', 'v-bad.md'), '读不出的版本文件')
    expect(await undo('run_1', recovered.id!)).toMatchObject({ kind: 'undone', skipped: 1 })
    // 旧版整次撤销执行过就标上 batchUndoneAt；现在撤销不再标，旧数据还带着
    await store.writeSection(() => decisions.markBatchUndone('run_1', NOW))
    const entry = (await entryOf('run_1'))!
    expect(isDrillProposalAdoptable(entry.drillDown!.proposals[0]!, entry, false)).toBe(false)
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'stale' })
    expect((await get('mem_d')).content).toBe(DECISION.content)
  })

  it('稿不完整或对不上：不能采纳，命令回 failed，什么都不写', async () => {
    const { refine, recovered } = await handOver()
    const entry = (await entryOf('run_1'))!
    const broken = [
      // 卡上写的是另一条，依据指着这条
      { ...refine, memoryId: 'mem_p' },
      { ...refine, kind: 'future-kind' },
      { ...refine, expect: undefined },
      { ...refine, basis: undefined },
      { ...recovered, summary: undefined },
      { ...recovered, factTime: undefined },
      { ...recovered, anchor: undefined },
      { ...recovered, basis: { ...recovered.basis!, scopeKey: '/proj/other' } },
    ]
    for (const bad of broken) {
      const proposal = { ...bad, id: 'run_1:drill:bad' }
      await decisionTable.put('run_1', { ...entry, drillDown: { ...entry.drillDown!, proposals: [proposal] } })
      expect(isDrillProposalAdoptable(proposal, entry, false)).toBe(false)
      expect(await adoptDrillProposal('run_1', proposal.id, adoptDeps())).toEqual({ kind: 'failed' })
    }
    expect((await get('mem_d')).content).toBe(DECISION.content)
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await versionsOf('mem_d')).toEqual([])
  })

  it('同范围另一次梦境正在跑：采纳之前那次运行的稿回 busy，不写', async () => {
    const { refine } = await handOver()
    isClaimed = true
    await dreams.begin(GLOBAL, 'run_new', NOW)
    expect(await adoptDrillProposal('run_1', refine.id!, adoptDeps())).toEqual({ kind: 'busy' })
    expect((await get('mem_d')).content).toBe(DECISION.content)
  })

  it('补回稿复核之后、写版本之前目标被直接手改：不记回执、不写版本，回 stale', async () => {
    const { recovered } = await handOver()
    const loc = await located('mem_p')
    const text = await readFile(loc.filePath, 'utf8')
    const history = store.history
    const list = history.list.bind(history)
    history.list = async (...args) => {
      const listing = await list(...args)
      await writeFile(loc.filePath, text.replace(PAGE.content, '我直接改的'))
      return listing
    }
    const r = await adoptDrillProposal('run_1', recovered.id!, adoptDeps())
    history.list = list
    expect(r).toEqual({ kind: 'stale' })
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))!.recoveredVersions ?? []).toEqual([])
  })

  it('首次采纳补回稿时历史读不全：回 failed，稿还待定，之后能再采纳', async () => {
    const { recovered } = await handOver()
    const history = store.history
    const list = history.list.bind(history)
    history.list = async () => ({ versions: [], isComplete: false })
    const r = await adoptDrillProposal('run_1', recovered.id!, adoptDeps())
    history.list = list
    expect(r).toEqual({ kind: 'failed' })
    expect((await entryOf('run_1'))!.drillDown!.proposals[1]).toMatchObject({ state: 'open' })
    expect(await adoptDrillProposal('run_1', recovered.id!, adoptDeps())).toMatchObject({ kind: 'adopted' })
  })
})

describe('撤销', () => {
  async function both() {
    const [d, p] = await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [REFINE_FROM_USER, RECOVER_FROM_USER]
    expect((await dream()).kind).toBe('completed')
    return { d: d!, p: p! }
  }

  it('逐条撤掉细化和补回：细化改回原样，补回的版本删掉，回执都拿掉；条目因采纳稿的报告留着', async () => {
    const { d, p } = await both()
    await adoptAll('run_1')
    const entry = (await entryOf('run_1'))!
    // 原来整批撤销；整批撤销已拿掉，按写下的逆序一条一条撤
    for (const op of [...entry.changes!, ...entry.recoveredVersions!].map(r => r.op).reverse()) expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
    expect(stable(await get('mem_d'))).toEqual(stable(d))
    expect(stable(await get('mem_p'))).toEqual(stable(p))
    expect(await versionsOf('mem_p')).toEqual([])
    const left = (await entryOf('run_1'))!
    expect([left.changes ?? [], left.recoveredVersions ?? []]).toEqual([[], []])
  })

  it('单撤补回的那一版：只删这一版，细化留着；条目还在、回执拿掉', async () => {
    await both()
    await adoptAll('run_1')
    const op = (await entryOf('run_1'))!.recoveredVersions![0]!.op
    expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await get('mem_d')).content).toBe(REFINED)
    const entry = (await entryOf('run_1'))!
    expect(entry.recoveredVersions ?? []).toEqual([])
    expect(entry.changes).toHaveLength(1)
  })

  it('只有补回版本的批次：那一版已被别处删掉时照样撤成、回执拿掉；条目因采纳稿的报告留着', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    await dream()
    await adoptAll('run_1')
    const op = (await entryOf('run_1'))!.recoveredVersions![0]!.op
    const [v] = await versionsOf('mem_p')
    await store.history.remove(layerOf(await located('mem_p')), 'mem_p', v!.versionId)
    expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
    expect((await entryOf('run_1'))!.recoveredVersions ?? []).toEqual([])
  })

  it('补回版本的历史读不全、又找不到那一版：回执留着，下次还能撤', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    await dream()
    const loc = await located('mem_p')
    const [v] = await versionsOf('mem_p')
    await store.history.remove(layerOf(loc), 'mem_p', v!.versionId)
    await writeFile(join(loc.dir, HISTORY_DIR, 'mem_p', 'v-bad.md'), '读不出的版本文件')
    await adoptAll('run_1')
    const r = await undo('run_1', (await entryOf('run_1'))!.recoveredVersions![0]!.op)
    expect(r).toMatchObject({ kind: 'undone', skipped: 1 })
    expect((await entryOf('run_1'))!.recoveredVersions).toHaveLength(1)
  })

  it('什么都没写、只有读不到的锚：条目留着给报告看，撤销时没有可撤的（整批请求回参数不合法，按 op 回不存在），条目不动', async () => {
    await seed([{ ...DECISION, sourceTrail: [anchor('s_gone', [0, 3], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    const entry = (await entryOf('run_1'))!
    expect(entry.drillDown!.unreadable).toHaveLength(1)
    expect(entry.changes ?? []).toEqual([])
    expect(entry.summary).toBe('记忆梦境')
    expect(await undo('run_1')).toMatchObject({ kind: 'error', code: 'invalid-args' })
    expect(await undo('run_1', 'run_1:没有这一条')).toMatchObject({ kind: 'error', code: 'not-found' })
    expect(await entryOf('run_1')).toEqual(entry)
  })

  it('什么都没做（没请求）：不留条目', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [] }]
    expect((await dream()).kind).toBe('completed')
    expect(requestPrompts).toHaveLength(1)
    expect(await entryOf('run_1')).toBeUndefined()
  })
})

describe('并发：模型调用期间前台改动', () => {
  const duringFill = (action: () => Promise<unknown>, then: unknown) => async () => { await action(); return then }

  it('细化：前台改过正文就跳过，前台的改动不被盖掉', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [duringFill(() => store.updateIfLive({ id: 'mem_d' }, cur => ({ ...cur, content: '前台改的', updatedAt: NOW + 5 })), REFINE_FROM_USER)]
    await dream()
    expect(fillPrompts).toHaveLength(1)
    expect((await get('mem_d')).content).toBe('前台改的')
    expect((await entryOf('run_1'))?.changes ?? []).toEqual([])
  })

  it('补回：前台改过就跳过，不写版本', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [duringFill(() => store.updateIfLive({ id: 'mem_p' }, cur => ({ ...cur, content: '前台改的', updatedAt: NOW + 5 })), RECOVER_FROM_USER)]
    await dream()
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ kind: 'recover-version', target: 'mem_p', reason: 'basis-changed' }))
  })

  it('补回：前台上了锁就跳过', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [duringFill(() => store.updateIfLive({ id: 'mem_p' }, cur => ({ ...cur, locked: true })), RECOVER_FROM_USER)]
    await dream()
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_p', reason: expect.stringMatching(/^(locked|basis-changed)$/) }))
  })

  it('补回：前台删了这条就跳过', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [duringFill(() => store.softDelete({ id: 'mem_p' }), RECOVER_FROM_USER)]
    await dream()
    expect((await store.history.list(layerOf((await store.locate('mem_p', GLOBAL))!), 'mem_p')).versions).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_p', reason: 'gone' }))
  })

  it('这次运行的条目中途没了：之后的补回不写，运行不算做完', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    // 原来靠整批撤销让条目中途消失；整批撤销已拿掉，直接把条目移出账本
    fillReplies = [REFINE_FROM_USER, duringFill(() => store.writeSection(() => decisions.remove('run_1')), RECOVER_FROM_USER)]
    const r = await dream()
    expect(fillPrompts).toHaveLength(2)
    expect(r.kind).not.toBe('completed')
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await entryOf('run_1')).toBeUndefined()
  })
})

describe('前台改动落在随机时刻', () => {
  // 种子：缺省固定（helpers/interleave.ts），PM_INTERLEAVE_SEED 覆盖；轮数缺省 60，PM_INTERLEAVE_RUNS 覆盖
  const RUNS = interleaveRuns(60)
  it('前台在下钻的某个写入段之前改、锁、删一条，或撤销这次运行：补回的版本和回执一一对应，前台的改动不丢，锁上的不再被改', async () => {
    await teardown()
    try {
      await fc.assert(fc.asyncProperty(
        fc.integer({ min: 0, max: 8 }), fc.constantFrom('mem_d', 'mem_p'), fc.constantFrom('edit', 'lock', 'delete', 'undo'),
        async (at, target, action) => {
          await setup()
          try {
            await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
            const pageBefore = await get('mem_p')
            const section = store.writeSection.bind(store)
            let depth = 0
            let count = 0
            let isInjecting = false
            let landed: MemoryRecord | undefined
            let isAfterRead = false
            store.writeSection = async <T>(fn: () => Promise<T>): Promise<T> => {
              if (!isInjecting && depth === 0 && count++ === at) {
                isInjecting = true
                try {
                  isAfterRead = fillPrompts.length > 0
                  if (action === 'undo') {
                    // 前台撤销这次运行写下的：整批撤销已拿掉，把此刻条目上的回执标成采纳稿留下的、逆序一条一条撤
                    const entry = await entryOf('run_1')
                    if (entry !== undefined) {
                      const ops = [...(entry.changes ?? []), ...(entry.recoveredVersions ?? [])].map(r => r.op)
                      await section(() => markAdopted(decisions, 'run_1', ops))
                      for (const op of ops.reverse()) expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
                    }
                  } else if (action === 'delete') {
                    if (await store.softDelete({ id: target })) landed = await store.get(target, GLOBAL)
                  } else {
                    landed = await store.updateIfLive({ id: target }, cur => (
                      action === 'edit' ? { ...cur, content: `前台改的${target}`, updatedAt: NOW + 5 }
                        : { ...cur, locked: true }))
                  }
                } finally {
                  isInjecting = false
                }
              }
              if (isInjecting) return section(fn)
              depth++
              try { return await section(fn) } finally { depth-- }
            }
            requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
            // 按这次补写的是哪条给回复：前台删掉的那条不再是候选，回复不能错配到另一条上
            const byMemory = () => (fillPrompts.at(-1)!.includes('mem_d') ? REFINE_FROM_USER : RECOVER_FROM_USER)
            fillReplies = [byMemory, byMemory]
            await dream()
            store.writeSection = section
            // 请求阶段在任何写入段之前：总会问一次
            expect(requestPrompts).toHaveLength(1)
            // 补回的版本和条目上的回执一一对应（按 op）
            const loc = await store.locate('mem_p', GLOBAL)
            const recovered = loc === undefined ? [] : (await store.history.list(layerOf(loc), 'mem_p')).versions.filter(v => v.kind === RECOVERED_VERSION)
            const receipts = (await entryOf('run_1'))?.recoveredVersions ?? []
            expect(recovered.map(v => v.writes[0]!.op).sort()).toEqual(receipts.map(r => r.op).sort())
            // 状态页的记忆文件梦境不动：只有前台改过的样子或原样
            const page = await store.get('mem_p', GLOBAL)
            if (!(landed !== undefined && target === 'mem_p')) expect(stable(page!)).toEqual(stable(pageBefore))
            // 模型读过之后前台写成的改动不被盖掉
            if (landed !== undefined && action === 'edit' && isAfterRead) expect((await get(target)).content).toBe(`前台改的${target}`)
            // 锁上之后梦境不再改它
            if (landed !== undefined && action === 'lock') expect(stable(await get(target))).toEqual(stable(landed))
            // 删掉的不再写补回的版本：有版本就一定写在删除之前（删除之后写的会被跳过）
            if (landed !== undefined && action === 'delete') expect((await get(target)).status).toBe('deleted')
            expect(await decisions.withOpenGroups()).toEqual([])
          } finally {
            await teardown()
          }
        },
      ), { seed: interleaveSeed(), numRuns: RUNS })
    } finally {
      await setup()
    }
  }, Math.max(60_000, RUNS * 2_000))
})

describe('会话归属与用户本人原话', () => {
  const forked = (events: RawEvent[], inherited: number | undefined): SessionLog => ({ header: { isSeeded: true }, inheritedEventCount: inherited, events })
  /** fork 出来的会话：seq 0–4 是从父会话继承的，5 起是自己的。 */
  const FORKED = () => [
    turn(0, sec(-30)), user(1, '父会话里也聊过 pnpm', sec(-29)), assistant(2, '父会话的回答', sec(-28)), turn(3, sec(-20)), user(4, '父会话第二轮', sec(-19)),
    turn(5, sec(0)), user(6, USER_REASON, sec(1)), assistant(7, ASSISTANT_REPLY, sec(2)),
  ]

  it('fork 会话开窗只读自己的事件，继承来的不给模型；自己的用户原话照常直接写', async () => {
    sessions.set('s1', forked(FORKED(), 5))
    await seed([{ ...DECISION, sourceTrail: [{ sessionId: 's1', eventRange: [0, 7], sourceMode: 'user-explicit', at: sec(-30) }] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(fillPrompts[0]).toContain(USER_REASON)
    for (const text of ['父会话里也聊过 pnpm', '父会话的回答', '父会话第二轮']) expect(fillPrompts[0]).not.toContain(text)
    expect((await get('mem_d')).content).toBe(REFINED)
  })

  it('fork 会话重新定位只在自己的事件里找：时间落在继承的轮里就算锚失效', async () => {
    sessions.set('s1', forked(FORKED(), 5))
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [20, 23], sec(-25))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    await dream()
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))!.drillDown!.unreadable.map(u => u.reason)).toEqual(['anchor-lost'])
  })

  it('fork 会话按关键词找只找自己的事件', async () => {
    sessions.set('s1', forked(FORKED(), 5))
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: 'pnpm' })] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]).toContain(USER_REASON)
    expect(fillPrompts[0]).not.toContain('父会话里也聊过 pnpm')
  })

  it('分不清哪些是继承来的（边界未知）：按关键词找不下「没有」的结论，不列报告、不算试过，记进跳过清单', async () => {
    sessions.set('s1', forked(S1().events, undefined))
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: 'pnpm' })] }]
    await dream()
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))?.drillDown?.unreadable ?? []).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'boundary-unknown' }))
    const log = newDrillLog()
    const a: DrillAnchor = { sessionId: 's1', eventRange: [0, 3], at: sec(0), change: 'refine' }
    expect(await drillRead({ memoryId: 'mem_d', gap: 'missing-basis', purpose: 'fill-gap', anchor: a, query: 'pnpm' }, log, { host, noReview, limit: 5 })).toEqual({ kind: 'missed', reason: 'boundary-unknown' })
    expect(log.attempted.has(drillAnchorKey(a))).toBe(false)
    expect(log.unreadable).toEqual([])
  })

  it('边界未知的会话开窗照读，但里面的话不算用户本人说的：只交给用户', async () => {
    sessions.set('s1', forked(S1().events, undefined))
    const [d] = await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(fillPrompts[0]).toContain(USER_REASON)
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    expect((await entryOf('run_1'))!.drillDown!.proposals.map(p => p.memoryId)).toEqual(['mem_d'])
  })

  it('子 agent 会话里委派来的任务、没有来源标记的消息：编进原文，但不算用户原话，只交给用户', async () => {
    sessions.set('s_sub', { header: { isSeeded: false, delegationDepth: 1 }, inheritedEventCount: 0, events: S1().events })
    sessions.set('s_raw', logOf([turn(0, sec(0)), { type: 'user/message', seq: 1, time: sec(1), data: { id: 'm1', role: 'user', content: [{ type: 'text', text: USER_REASON }] } }]))
    listed = new Set(['s_sub', 's_raw'])
    const [d, e] = await seed([
      { ...DECISION, sourceTrail: [anchor('s_sub', [0, 3], sec(0))] },
      { ...DECISION, id: 'mem_e', name: '锁文件', sourceTrail: [anchor('s_raw', [0, 1], sec(0))] },
    ])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_e', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER, REFINE_FROM_USER]
    await dream()
    for (const fill of fillPrompts) expect(fill).toContain(USER_REASON)
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    expect(stable(await get('mem_e'))).toEqual(stable(e!))
    const entry = (await entryOf('run_1'))!
    expect(entry.changes ?? []).toEqual([])
    expect(entry.drillDown!.proposals.map(p => p.memoryId)).toEqual(['mem_d', 'mem_e'])
  })
})

describe('读之前的顺序', () => {
  const sourceDeps = (limit = 5): DrillSourceDeps => ({ host, noReview, limit })
  const a: DrillAnchor = { sessionId: 's1', eventRange: [0, 3], at: sec(0), change: 'refine' }

  it('名额已满：直接拒绝，不列会话、不读日志', async () => {
    const log = newDrillLog()
    log.used = 2
    expect(await drillRead({ memoryId: 'mem_d', gap: 'missing-basis', purpose: 'fill-gap', anchor: a }, log, sourceDeps(2))).toEqual({ kind: 'refused', reason: 'over-limit' })
    expect(listCalls).toBe(0)
    expect(readCalls).toEqual([])
    expect(log.attempted.size).toBe(0)
  })

  it('补缺口碰上存档会话：先按存档拒绝，会话不在列表里也不报「会话没了」', async () => {
    archived = new Set(['s_gone'])
    const log = newDrillLog()
    const gone: DrillAnchor = { sessionId: 's_gone', eventRange: [0, 1], at: sec(0) }
    expect(await drillRead({ memoryId: 'mem_d', gap: 'missing-basis', purpose: 'fill-gap', anchor: gone }, log, sourceDeps())).toEqual({ kind: 'refused', reason: 'archived-fill-gap' })
    expect(listCalls).toBe(0)
    expect(log.unreadable).toEqual([])
    expect(log.attempted.size).toBe(0)
  })

  it('关键词没命中：读过日志（占名额），但不列进读不到、不算试过；整次运行里记进跳过清单', async () => {
    const log = newDrillLog()
    expect(await drillRead({ memoryId: 'mem_d', gap: 'missing-basis', purpose: 'fill-gap', anchor: a, query: '找不到的词' }, log, sourceDeps())).toEqual({ kind: 'missed', reason: 'no-hits' })
    expect(log.used).toBe(1)
    expect(log.unreadable).toEqual([])
    expect(log.attempted.has(drillAnchorKey(a))).toBe(false)
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis', { query: '找不到的词' })] }]
    await dream()
    expect(fillPrompts).toEqual([])
    expect((await entryOf('run_1'))?.drillDown?.unreadable ?? []).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'no-hits' }))
    // 找了没有、没东西可补：明细照记，处数不计
    expect((await lastResult())?.skipped?.counts ?? []).not.toContainEqual(expect.objectContaining({ reason: 'no-hits' }))
  })
})

describe('读出的量', () => {
  it(`开窗最多给 ${DRILL_WINDOW_MESSAGES} 条消息`, async () => {
    const many = Array.from({ length: DRILL_WINDOW_MESSAGES + 10 }, (_, i) => user(i + 1, `第${String(i).padStart(2, '0')}条`, sec(i + 1)))
    sessions.set('s1', logOf([turn(0, sec(0)), ...many]))
    await seed([{ ...DECISION, sourceTrail: [anchor('s1', [0, DRILL_WINDOW_MESSAGES + 10], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ result: 'none' }]
    await dream()
    expect(fillPrompts[0]!.match(/第\d\d条/g)).toHaveLength(DRILL_WINDOW_MESSAGES)
    expect(fillPrompts[0]).toContain('第00条')
  })

  it(`读出的正文合计到 ${DRILL_READ_MAX_CHARS} 字为止，整条整条地给；第一条再长也给`, async () => {
    const big = (i: number) => `段${i}${'长'.repeat(10_000)}`
    sessions.set('s1', logOf([turn(0, sec(0)), ...[1, 2, 3, 4].map(i => user(i, big(i), sec(i)))]))
    sessions.set('s2', logOf([turn(0, sec(0)), user(1, `段1${'长'.repeat(DRILL_READ_MAX_CHARS + 10)}`, sec(1)), user(2, '段2', sec(2))]))
    listed = new Set(['s1', 's2'])
    await seed([
      { ...DECISION, sourceTrail: [anchor('s1', [0, 4], sec(0))] },
      { ...DECISION, id: 'mem_e', name: '锁文件', sourceTrail: [anchor('s2', [0, 2], sec(0))] },
    ])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_e', 'missing-basis')] }]
    fillReplies = [{ result: 'none' }, { result: 'none' }]
    await dream()
    expect(fillPrompts[0]!.match(/段\d/g)).toEqual(['段1', '段2'])
    expect(fillPrompts[1]!.match(/段\d/g)).toEqual(['段1'])
    expect(fillPrompts[1]).toContain('长'.repeat(DRILL_READ_MAX_CHARS + 10))
  })
})

describe('候选与请求', () => {
  it(`候选按缺口多少、再按 id 排，最多交 ${DRILL_CANDIDATES_MAX} 条；排不进的有缺口的下次运行再交`, async () => {
    const ids = Array.from({ length: DRILL_CANDIDATES_MAX + 1 }, (_, i) => `mem_d${String(i).padStart(2, '0')}`)
    // 先建没有缺口的（id 排最前），决定倒着建
    await seed([{ ...PAGE, id: 'mem_a', type: 'knowledge', factTime: undefined }, ...[...ids].reverse().map(id => ({ ...DECISION, id }))])
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows(0).map(r => r.id)).toEqual(ids.slice(0, DRILL_CANDIDATES_MAX))
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows(1).map(r => r.id)).toEqual([ids.at(-1)])
  })

  it('含密钥的记忆（疑似级也算）不交给模型', async () => {
    await seed([DECISION, { ...DECISION, id: 'mem_s', name: '测试库', content: `测试库用 pnpm，本地账号 ${SUSPECTED}。` }])
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows().map(r => r.id)).toEqual(['mem_d'])
    expect(requestPrompts[0]).not.toContain(SUSPECTED_VALUE)
  })

  it('留给下次运行的记忆这次不交给模型', async () => {
    beforeDrill = [{ name: 'hold', needsChanges: false, run: async (ctx) => { ctx.holdForNextRun(['mem_d']) } }]
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows().map(r => r.id)).toEqual(['mem_p'])
  })

  it('同一条记忆：被拒的请求不占位，后面对的那条照读；对的请求重复了只读一次', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [
      requestOf('mem_d', 'missing-basis', { anchor: 9 }),
      requestOf('mem_d', 'missing-basis'),
      requestOf('mem_d', 'missing-alternatives'),
    ] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(readCalls).toEqual(['s1'])
    expect(fillPrompts).toHaveLength(1)
    expect((await get('mem_d')).content).toBe(REFINED)
    const skipped = await skippedOf()
    expect(skipped).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'anchor-not-owned' }))
    expect(skipped).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'duplicate' }))
  })

  it('请求阶段两次都读不出：这次不读会话，有缺口的候选下次运行再交', async () => {
    await seed([DECISION])
    requestReplies = ['读不出', '还是读不出']
    expect((await dream()).kind).toBe('completed')
    expect(requestPrompts).toHaveLength(2)
    expect(readCalls).toEqual([])
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestPrompts).toHaveLength(3)
    expect(requestRows(2).map(r => r.id)).toEqual(['mem_d'])
  })

  it('细化稿带着摘要：一起写', async () => {
    await seed([DECISION])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    fillReplies = [{ ...REFINE_FROM_USER, summary: '用 pnpm（缓存快）' }]
    await dream()
    expect(await get('mem_d')).toMatchObject({ content: REFINED, summary: '用 pnpm（缓存快）' })
  })

  it('改动量用完跳过的细化：下次运行再交', async () => {
    changeRatio = 0
    await seed([DECISION, { ...DECISION, id: 'mem_e', name: '锁文件' }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_e', 'missing-basis')] }]
    fillReplies = [REFINE_FROM_USER, REFINE_FROM_USER]
    await dream()
    expect((await get('mem_d')).content).toBe(REFINED)
    expect((await get('mem_e')).content).toBe(DECISION.content)
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_e', reason: 'quota' }))
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows(1).map(r => r.id)).toEqual(['mem_e'])
  })

  it('补回时历史读不全：这次不写，下次运行再交', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    const loc = await located('mem_p')
    const bad = join(loc.dir, HISTORY_DIR, 'mem_p', 'v-bad.md')
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [async () => {
      await mkdir(join(loc.dir, HISTORY_DIR, 'mem_p'), { recursive: true })
      await writeFile(bad, '读不出的版本文件')
      return RECOVER_FROM_USER
    }]
    await dream()
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ kind: 'recover-version', target: 'mem_p', reason: 'history-unreadable' }))
    await rm(bad)
    expect(await versionsOf('mem_p')).toEqual([])
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestRows(1).map(r => r.id)).toEqual(['mem_p'])
  })
})

describe('让路', () => {
  it('请求阶段的模型调用期间该让路了：不读会话，这次运行按让路收', async () => {
    await seed([DECISION])
    requestReplies = [async () => { await yieldNow(); return { requests: [requestOf('mem_d', 'missing-basis')] } }]
    expect((await dream()).kind).toBe('yielded')
    expect(readCalls).toEqual([])
    expect(fillPrompts).toEqual([])
  })

  it('补写阶段的模型调用期间该让路了：这一处不写，后面的不再读', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [async () => { await yieldNow(); return REFINE_FROM_USER }, RECOVER_FROM_USER]
    expect((await dream()).kind).toBe('yielded')
    expect(readCalls).toEqual(['s1'])
    expect(fillPrompts).toHaveLength(1)
    expect((await get('mem_d')).content).toBe(DECISION.content)
    expect(await versionsOf('mem_p')).toEqual([])
  })
})

describe('报告和跳过清单里的密钥', () => {
  it('交给用户的稿：正文、摘要、原因都遮盖疑似密钥，补回稿的事实时间留着', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [
      { result: 'refine', add: `${ADD}账号 ${SUSPECTED}`, summary: `用 pnpm ${SUSPECTED}`, evidence: [1, 2] },
      { result: 'recover', content: `用 npm ${SUSPECTED}`, summary: `那时用 npm ${SUSPECTED}`, factTime: '2024-03', reason: `后来换了 ${SUSPECTED}`, evidence: [3, 4] },
    ]
    await dream()
    const [refine, recovered] = (await entryOf('run_1'))!.drillDown!.proposals
    expect(JSON.stringify([refine, recovered])).not.toContain(SUSPECTED_VALUE)
    expect(refine).toMatchObject({ memoryId: 'mem_d', kind: 'refine' })
    expect(refine!.summary).toContain('用 pnpm')
    expect(recovered).toMatchObject({ memoryId: 'mem_p', kind: 'recovered', factTime: '2024-03' })
    expect(recovered!.summary).toContain('那时用 npm')
    expect(recovered!.reason).toContain('后来换了')
  })

  it('补回稿带疑似密钥：不写版本', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ ...RECOVER_FROM_USER, content: `用 npm，${SUSPECTED}` }]
    await dream()
    expect(await versionsOf('mem_p')).toEqual([])
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ kind: 'recover-version', target: 'mem_p', reason: 'has-secret' }))
  })

  it('模型写的缺口和认不出的 id：进报告、跳过清单前遮盖', async () => {
    await seed([DECISION])
    const strange = `mem_x ${FAKE_SECRET.sk} ${SUSPECTED} ${'x'.repeat(300)}`
    requestReplies = [{ requests: [requestOf(strange, 'missing-basis'), requestOf('mem_d', `missing-basis ${SUSPECTED}`)] }]
    fillReplies = [REFINE_FROM_USER]
    await dream()
    const [filled] = (await entryOf('run_1'))!.drillDown!.filled
    expect(filled!.gap).toContain('missing-basis')
    expect(filled!.gap).not.toContain(SUSPECTED_VALUE)
    const unknown = (await skippedOf()).find(i => i.reason === 'unknown-memory')!
    expect(unknown.target).not.toContain(FAKE_SECRET.sk)
    expect(unknown.target).not.toContain(SUSPECTED_VALUE)
    expect(unknown.target.length).toBeLessThan(strange.length)
  })
})

describe('补回版本的写入顺序与撤销', () => {
  const recoverOne = async (scope: Scope = GLOBAL) => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }], scope)
    requestReplies = [{ requests: [requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [RECOVER_FROM_USER]
    return dream(scope)
  }
  const recoveredIn = async (scope: Scope) => (await versionsOf('mem_p', scope)).filter(v => v.kind === RECOVERED_VERSION)

  it('写版本文件出错：回执已先记下，版本没落盘；之后撤销找不到那一版，照样拿掉回执', async () => {
    const history = store.history
    const write = history.write.bind(history)
    history.write = async () => { throw new Error('写不进') }
    const r = await recoverOne()
    history.write = write
    expect(r.kind).toBe('failed')
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))!.recoveredVersions).toHaveLength(1)
    await adoptAll('run_1')
    expect(await undo('run_1', (await entryOf('run_1'))!.recoveredVersions![0]!.op)).toMatchObject({ kind: 'undone' })
    expect((await entryOf('run_1'))!.recoveredVersions ?? []).toEqual([])
  })

  it('回执记不下：不写版本文件', async () => {
    const append = decisions.appendRecoveredVersion.bind(decisions)
    decisions.appendRecoveredVersion = async () => { throw new Error('账本写不进') }
    await recoverOne()
    decisions.appendRecoveredVersion = append
    expect(await versionsOf('mem_p')).toEqual([])
    expect((await entryOf('run_1'))?.recoveredVersions ?? []).toEqual([])
  })

  it('撤销时删版本文件出错：回执留着，之后再撤还能撤', async () => {
    await recoverOne()
    await adoptAll('run_1')
    const op = (await entryOf('run_1'))!.recoveredVersions![0]!.op
    const history = store.history
    const remove = history.remove.bind(history)
    history.remove = async () => { throw new Error('删不掉') }
    await undo('run_1', op).catch(() => undefined)
    history.remove = remove
    expect(await versionsOf('mem_p')).toHaveLength(1)
    expect((await entryOf('run_1'))!.recoveredVersions).toHaveLength(1)
    expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
  })

  it('全局和项目里有同 id 的两份：补回和撤销都只动这次运行的那一份', async () => {
    await seed([{ ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    expect((await recoverOne(W)).kind).toBe('completed')
    expect(await recoveredIn(W)).toHaveLength(1)
    expect(await versionsOf('mem_p', GLOBAL)).toEqual([])
    expect((await entryOf('run_1'))!.recoveredVersions![0]!.scopeKey).toBe('/proj/a')
    await adoptAll('run_1')
    expect(await undo('run_1', (await entryOf('run_1'))!.recoveredVersions![0]!.op, { workspacePath: '/proj/a' })).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p', W)).toEqual([])
    expect(await versionsOf('mem_p', GLOBAL)).toEqual([])
    expect((await entryOf('run_1'))!.recoveredVersions ?? []).toEqual([])
  })

  it('在别的项目里撤销：不放行就什么都不动；放行了照常撤', async () => {
    await recoverOne(W)
    await adoptAll('run_1')
    const op = (await entryOf('run_1'))!.recoveredVersions![0]!.op
    const elsewhere = { workspacePath: '/proj/b' }
    expect(await undo('run_1', op, elsewhere)).toMatchObject({ kind: 'error', code: 'cross-workspace' })
    expect(await recoveredIn(W)).toHaveLength(1)
    expect((await entryOf('run_1'))!.recoveredVersions).toHaveLength(1)
    expect(await undo('run_1', op, elsewhere, true)).toMatchObject({ kind: 'undone' })
    expect(await recoveredIn(W)).toEqual([])
  })

  it('补回之后这条提升到了全局：撤销到它现在所在的作用域里按 op 找到那一版删掉', async () => {
    await recoverOne(W)
    const { workspacePath: _w, ...rest } = (await store.get('mem_p', W))!
    await store.put({ ...rest, scope: 'global' }, W)
    expect(await recoveredIn(GLOBAL)).toHaveLength(1)
    await adoptAll('run_1')
    expect(await undo('run_1', (await entryOf('run_1'))!.recoveredVersions![0]!.op, { workspacePath: '/proj/a' })).toMatchObject({ kind: 'undone' })
    expect(await recoveredIn(GLOBAL)).toEqual([])
    expect((await entryOf('run_1'))!.recoveredVersions ?? []).toEqual([])
  })

  it('版本文件改了名：撤销按写入清单里的 op 认，照样删掉', async () => {
    await recoverOne()
    const layer = layerOf(await located('mem_p'))
    const [v] = await versionsOf('mem_p')
    await store.history.remove(layer, 'mem_p', v!.versionId)
    await store.history.write(layer, { ...v!, versionId: 'v-renamed' })
    await adoptAll('run_1')
    expect(await undo('run_1', (await entryOf('run_1'))!.recoveredVersions![0]!.op)).toMatchObject({ kind: 'undone' })
    expect(await versionsOf('mem_p')).toEqual([])
  })

  it('单撤补回的那一版后，条目上还有交给用户的稿：条目留着', async () => {
    await seed([DECISION, { ...PAGE, sourceTrail: [anchor('s1', [0, 6], sec(0))] }])
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis'), requestOf('mem_p', 'fact-gap')] }]
    fillReplies = [{ result: 'refine', add: ADD, evidence: [1, 2] }, RECOVER_FROM_USER]
    await dream()
    await adoptAll('run_1')
    const op = (await entryOf('run_1'))!.recoveredVersions![0]!.op
    expect(await undo('run_1', op)).toMatchObject({ kind: 'undone' })
    const left = (await entryOf('run_1'))!
    expect(left.recoveredVersions ?? []).toEqual([])
    expect(left.drillDown!.proposals.map(p => p.memoryId)).toEqual(['mem_d'])
  })

  it('收尾中断的组时移出空条目：带补回回执或下钻报告的条目留着', async () => {
    await store.writeSection(async () => {
      for (const id of ['run_a', 'run_b', 'run_c']) await decisions.addDreamsRun(id, { summary: '记忆梦境', workspace: 'global' }, NOW)
      await decisions.appendRecoveredVersion('run_a', { op: 'run_a:drill:1', memoryId: 'mem_p', scopeKey: 'global', versionId: 'v1', at: NOW })
      await decisions.recordDrillReport('run_b', {
        drills: 0, archivedSessionsRead: 0, filled: [], proposals: [],
        unreadable: [{ memoryId: 'mem_d', sessionId: 's_gone', eventRange: [0, 3], at: sec(0), reason: 'session-gone' }],
      })
      for (const id of ['run_a', 'run_b', 'run_c']) await decisions.removeEmptyRun(id)
    })
    expect(await entryOf('run_a')).toBeDefined()
    expect(await entryOf('run_b')).toBeDefined()
    expect(await entryOf('run_c')).toBeUndefined()
  })
})

describe('缺口线索', () => {
  it('有未决「依据已变」条目的决定：请求阶段带上 premise-changed', async () => {
    await seed([DECISION, { ...PAGE, id: 'mem_q' }])
    await decisions.upsert({ kind: 'premise-changed', memoryIds: ['mem_d', 'mem_q'], summary: '依据变了', fingerprint: 'fp-premise' }, NOW)
    requestReplies = [{ requests: [] }]
    await dream()
    expect(requestPrompts[0]).toContain('premise-changed')
  })

  it('依据已变只标条目里的那条决定（第一项），后面的前提记忆不标；别的项目的条目不算', async () => {
    await seed([DECISION, { ...DECISION, id: 'mem_e', name: '锁文件' }, { ...DECISION, id: 'mem_f', name: '镜像源' }])
    // mem_d 是决定、mem_e 是它的前提
    await decisions.upsert({ kind: 'premise-changed', memoryIds: ['mem_d', 'mem_e'], summary: '依据变了', fingerprint: 'fp-1' }, NOW)
    // 别的项目里的条目：成员 id 碰巧相同也不算
    await decisions.upsert({ kind: 'premise-changed', memoryIds: ['mem_f', 'mem_e'], summary: '依据变了', fingerprint: 'fp-2', workspaces: ['/proj/other'] }, NOW)
    requestReplies = [{ requests: [] }]
    await dream()
    const gaps = new Map(requestRows().map(r => [r.id, r.gaps]))
    expect(gaps.get('mem_d')).toContain('premise-changed')
    expect(gaps.get('mem_e')).not.toContain('premise-changed')
    expect(gaps.get('mem_f')).not.toContain('premise-changed')
  })

  it('历史版本读不全的记忆：这次不交给模型，下次再看', async () => {
    const [d] = await seed([DECISION])
    const loc = await located('mem_d')
    await mkdir(join(loc.dir, HISTORY_DIR, 'mem_d'), { recursive: true })
    await writeFile(join(loc.dir, HISTORY_DIR, 'mem_d', 'v-bad.md'), '读不出的版本文件')
    requestReplies = [{ requests: [requestOf('mem_d', 'missing-basis')] }]
    expect((await dream()).kind).toBe('completed')
    // 一条候选都没有：不调模型
    expect(requestPrompts).toEqual([])
    expect(readCalls).toEqual([])
    expect(stable(await get('mem_d'))).toEqual(stable(d!))
    expect(await skippedOf()).toContainEqual(expect.objectContaining({ target: 'mem_d', reason: 'history-unreadable' }))
    // 修好之后（这条没再改过）下次运行照常交给模型
    await rm(join(loc.dir, HISTORY_DIR, 'mem_d', 'v-bad.md'))
    fillReplies = [REFINE_FROM_USER]
    await dream()
    expect(requestPrompts).toHaveLength(1)
    expect(requestPrompts[0]).toContain('mem_d')
    expect((await get('mem_d')).content).toBe(REFINED)
  })
})
