import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import type { DreamMarks, DreamsRecord, RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { ledgerSteps, reviewSteps } from '../../src/governance/op-steps.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { DREAMS_DEFAULTS, type DreamsConfig } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { REVIEW_RELATION_SYSTEM_PROMPT, reviewSystemPrompt } from '../../src/governance/session-review.ts'
import { BUILTIN_TYPES } from '../../src/type-registry.ts'
import type { Scope } from '../../src/scope.ts'
import { maintainStep, runDreams, type DreamsRunDeps, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { countUnreviewed, sessionReviewStep, type SessionReviewDeps } from '../../src/tools/dreams-review.ts'
import type { HostSessionEntry, SessionLogs } from '../../src/capabilities/session-logs.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import type { MemoryRecord, SourceAnchor } from '../../src/record-schema.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { ownDirectory } from './attribution.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from './in-memory-kv.ts'
import { record } from './record.ts'
import { messageFrom } from './session-log.ts'
import { isStepSystem } from './restore-note.ts'
import { removeTree } from './remove-tree.ts'

/** 测试世界场景（通用五类）里找结论那次调用的系统提示词。 */
export const REVIEW_SYSTEM = reviewSystemPrompt(BUILTIN_TYPES)

// 回看补记的测试世界：真文件、真操作日志、真写锁、真「不回看」清单、真侧表；宿主会话和模型是边界上的替身。

export const quiet = { info() {}, warn() {}, error() {} }
/** 项目范围。 */
export const W: Scope = { kind: 'workspace', workspacePath: '/proj/a' }
export const OTHER = '/proj/b'
export const GLOBAL: Scope = { kind: 'global' }
export const NOW = 1_800_000_000_000
/** 会话里的事件时刻：一个固定的过去时刻。 */
export const T0 = Date.UTC(2025, 2, 1, 2, 0)
export const sec = (n: number) => T0 + n * 1000
/** 补记开关打开的时刻：缺省在会话之前。 */
export const OPENED_AT = T0 - 60_000

export const turn = (seq: number, time: number): RawEvent => ({ type: 'turn/start', seq, time })
export const user = (seq: number, text: string, time: number): RawEvent => messageFrom('user', seq, text, time)
export const assistant = (seq: number, text: string, time: number): RawEvent => ({ type: 'assistant/message', seq, time, data: { message: { content: [{ type: 'text', text }] } } })
export const tool = (seq: number, text: string, time: number): RawEvent => ({ type: 'tool/result', seq, time, data: { message: { content: [{ type: 'text', text }] } } })
export const logOf = (id: string, events: RawEvent[], header: Partial<SessionLog['header']> = {}, inherited: number | undefined = 0): SessionLog => ({ header: { id, isSeeded: false, ...header }, inheritedEventCount: inherited, events })

export const SAY_ENGLISH = '以后提交信息一律用英文写'
export const SAY_PNPM = '我们定了用 pnpm，不用 npm'
/** s1：两轮。#1 用户（提交信息）、#2 助手、#3 用户（pnpm）、#4 助手；工具结果不编号。 */
export const S1 = (id = 's1') => logOf(id, [
  turn(0, sec(0)), user(1, SAY_ENGLISH, sec(1)), assistant(2, '好的', sec(2)), tool(3, 'ok', sec(3)),
  turn(4, sec(10)), user(5, SAY_PNPM, sec(11)), assistant(6, '明白', sec(12)),
])

/** 直接陈述、依据是 #1 用户那句。 */
export const ENGLISH = { kind: 'stated', type: 'preference', name: '提交信息用英文', summary: '提交信息用英文写', content: '用户要求提交信息一律用英文写。', evidence: [1] }
/** 直接陈述、依据是 #3 用户那句（正文的实义内容在那句里）。 */
export const PNPM = { kind: 'stated', type: 'knowledge', name: '包管理用 pnpm', summary: '项目用 pnpm', content: '项目定了用 pnpm，不用 npm。', evidence: [3] }

type Reply = unknown | ((user: string) => unknown | Promise<unknown>)

export interface ReviewWorld {
  root: string
  store: MemoryStore
  decisions: PendingDecisionsStore
  snapshots: SnapshotStore
  dreams: DreamsStore
  noReview: NoReviewList
  journal: OpJournal
  /** 宿主替身的状态。 */
  sessions: Map<string, SessionLog | null>
  entries: HostSessionEntry[] | null
  archived: Set<string> | null
  isNoReviewBroken: boolean
  readCalls: string[]
  archivedCalls: number
  onArchived?: (call: number) => void | Promise<void>
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds' | 'sessionTitleOf'>
  noReviewView: { isMarkedNoReview(id: string): Promise<boolean>; sessionIds(): Promise<Set<string>> }
  /** 模型替身：按系统提示词分两段，按次取回复。 */
  reviewReplies: Reply[]
  relationReplies: Reply[]
  reviewPrompts: string[]
  relationPrompts: string[]
  /** 两段调用各自的系统提示词（按次记）。 */
  reviewSystems: string[]
  relationSystems: string[]
  llm: SemanticLlm
  /** 步骤用的存储、侧表（可替换来插屏障）。 */
  stepStore: MemoryStore
  stepDreams: DreamsStore
  /** 运行用的存储（ctx.create、ctx.apply 经它写；可替换来注入崩溃点）。 */
  runStore: MemoryStore
  /** 梦境侧表、账本的底层表（在存储边界注入失败、手改用）。 */
  dreamsTable: InMemoryKvTable<DreamsRecord>
  ledgerTable: InMemoryKvTable<PendingDecision>
  config: DreamsConfig
  isBusy: boolean
  polls: Array<() => void>
  runSeq: number
  runErrors: unknown[]
  /** 开关写入时刻（DreamsStore 的时钟）。 */
  switchAt: number
  /** 范围认领（运行占着、采纳时查运行还在不在跑共用）。 */
  claims: InMemoryKvTable<{ id: string }>
  /** 运行计划里排在回看补记之后的步骤（缺省没有）。 */
  after: DreamsStep[]
}

export async function newWorld(): Promise<ReviewWorld> {
  const root = await mkdtemp(join(tmpdir(), 'pm-session-review-'))
  const journal = new OpJournal({ path: join(root, '.state', 'op-journal.sqlite'), log: quiet })
  const lock = createRootLock({ root, log: quiet })
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const ledgerTable = new InMemoryKvTable<PendingDecision>()
  const decisions = new PendingDecisionsStore(ledgerTable, lock)
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const store = new MemoryStore(new FileTable({ root, stats, log: quiet, lock, journal, now: () => NOW }), quiet, stats)
  const noReview = new NoReviewList(root)
  const dreamsTable = new InMemoryKvTable<DreamsRecord>()
  const w = {
    root, store, decisions, snapshots, noReview, journal, dreamsTable, ledgerTable, runStore: store,
    sessions: new Map<string, SessionLog | null>([['s1', S1()]]),
    entries: [entry('s1')],
    archived: new Set<string>(),
    isNoReviewBroken: false,
    readCalls: [], archivedCalls: 0,
    reviewReplies: [], relationReplies: [], reviewPrompts: [], relationPrompts: [], reviewSystems: [], relationSystems: [],
    stepStore: store,
    config: { ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 },
    isBusy: false, polls: [], runSeq: 0, runErrors: [], switchAt: OPENED_AT, after: [], claims: new InMemoryKvTable<{ id: string }>(),
  } as unknown as ReviewWorld
  w.dreams = new DreamsStore(dreamsTable, new InMemoryKvTable<DreamMarks>(), () => w.switchAt, lock)
  w.stepDreams = w.dreams
  store.registerSteps(ledgerSteps(decisions, quiet))
  store.registerSteps(reviewSteps(w.dreams, decisions))
  w.host = {
    readSessionLog: async (id: string) => {
      w.readCalls.push(id)
      return w.sessions.get(id) ?? null
    },
    listSessions: async () => (w.entries === null ? null : w.entries.map(e => ({ ...e }))),
    archivedSessionIds: async () => {
      const call = ++w.archivedCalls
      await w.onArchived?.(call)
      return w.archived === null ? null : new Set(w.archived)
    },
    sessionTitleOf: async (id: string) => `标题 ${id}`,
  }
  w.noReviewView = {
    isMarkedNoReview: async (id: string) => {
      if (w.isNoReviewBroken) throw new Error('清单读不出')
      return noReview.isMarkedNoReview(id)
    },
    sessionIds: async () => {
      if (w.isNoReviewBroken) throw new Error('清单读不出')
      return noReview.sessionIds()
    },
  }
  const reply = async (queue: Reply[], user: string, fallback: unknown): Promise<string> => {
    const next = queue.length > 0 ? queue.shift() : fallback
    const value = typeof next === 'function' ? await (next as (u: string) => unknown)(user) : next
    return typeof value === 'string' ? value : JSON.stringify(value)
  }
  // 找结论的调用按测试世界场景（通用五类）的系统提示词认（带着还原时写下的意见时，它接在末尾；认法见 isStepSystem）
  w.llm = {
    model: 'stub',
    complete: async (prompt, _signal, onUsage) => {
      onUsage?.(10)
      if (isStepSystem(prompt.system, REVIEW_SYSTEM)) {
        w.reviewPrompts.push(prompt.user)
        w.reviewSystems.push(prompt.system)
        return reply(w.reviewReplies, prompt.user, { items: [] })
      }
      if (isStepSystem(prompt.system, REVIEW_RELATION_SYSTEM_PROMPT)) {
        w.relationPrompts.push(prompt.user)
        w.relationSystems.push(prompt.system)
        return reply(w.relationReplies, prompt.user, { relations: [] })
      }
      return '{}'
    },
  }
  return w
}

export async function dropWorld(w: ReviewWorld): Promise<void> {
  w.journal.close()
  removeTree(w.root)
}

/** 宿主会话列表里的一项：缺省属于项目 /proj/a、不是子 agent。 */
export function entry(id: string, extra: Partial<HostSessionEntry> = {}): HostSessionEntry {
  return { id, cwd: '/proj/a', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false, ...extra }
}

export function reviewDeps(w: ReviewWorld): SessionReviewDeps {
  return {
    store: w.stepStore, dreams: w.stepDreams, host: w.host, noReview: w.noReviewView,
    workspacesOf: ownDirectory, types: () => BUILTIN_TYPES, tier: () => 'gatekeep', focusTypes: () => [], config: () => w.config, now: () => NOW,
  }
}

export function runDeps(w: ReviewWorld): DreamsRunDeps {
  const runLog = { info() {}, error() {}, warn(_m: string, err?: unknown) { if (err !== undefined) w.runErrors.push(err) } }
  return {
    store: w.runStore, snapshots: w.snapshots, decisions: w.decisions, dreams: w.dreams, log: runLog,
    claimScope: async (scope) => {
      const release = await w.claims.claim(scope.kind === 'global' ? 'global' : scope.workspacePath)
      return release === undefined ? { busy: scope } : { release }
    },
    activity: async () => ({ isComplete: !w.isBusy, workspaces: new Map() }),
    resolveLlm: async () => ({ llm: w.llm, isSelected: true, fellBack: false }),
    config: () => w.config,
    changeFloor: 1,
    isGovernanceEnabled: () => true,
    plan: [maintainStep({ store: w.store, maxTopics: () => 30 }), sessionReviewStep(reviewDeps(w)), ...w.after],
    countUnreviewed: (scope, state) => countUnreviewed(scope, state, reviewDeps(w)),
    interval: (callback) => {
      w.polls.push(callback)
      return () => { w.polls.splice(w.polls.indexOf(callback), 1) }
    },
    now: () => NOW,
    newRunId: () => `run_${++w.runSeq}`,
  }
}

/** 跑一次梦境（缺省手动、项目范围）。桩上抛的「未实现」原样抛出来。 */
export async function dream(w: ReviewWorld, scope: Scope = W, by: 'auto' | 'manual' = 'manual') {
  w.runErrors = []
  const r = await runDreams(scope, { by }, runDeps(w))
  const missing = w.runErrors.find(e => e instanceof Error && e.message.startsWith('未实现'))
  if (missing !== undefined) throw missing
  return r
}

/** 项目开着梦境和回看补记（开关在 OPENED_AT 那一刻打开）。 */
export async function enableReview(w: ReviewWorld, scope: Scope = W) {
  if (scope.kind !== 'workspace') return
  await w.dreams.setEnabled(scope, true)
  await w.dreams.setSessionReview(scope, true)
}

/** 叫停：活动表报这个范围有会话在跑，现跑一次定时检查，等它记下。 */
export async function yieldNow(w: ReviewWorld) {
  w.isBusy = true
  for (const poll of w.polls) poll()
  await new Promise(resolve => setImmediate(resolve))
}

export async function seed(w: ReviewWorld, rows: Array<Partial<MemoryRecord>>, scope: Scope = W): Promise<MemoryRecord[]> {
  const out: MemoryRecord[] = []
  for (const row of rows) {
    const at = (row.scope ?? (scope.kind === 'workspace' ? 'workspace' : 'global')) === 'workspace'
      ? { scope: 'workspace' as const, workspacePath: row.workspacePath ?? (scope.kind === 'workspace' ? scope.workspacePath : '/proj/a') }
      : { scope: 'global' as const, workspacePath: undefined }
    const trail: SourceAnchor[] = row.sourceTrail ?? [{ sessionId: 'old', eventRange: [0, 1], sourceMode: 'user-explicit', at: T0 - 100_000, change: 'create' }]
    const first = trail[0]!
    const rec = record({ createdAt: NOW - 1000, updatedAt: NOW - 1000, lastConfirmedAt: NOW - 1000, tags: [], ...row, ...at, sourceTrail: trail, source: { sessionId: first.sessionId, eventRange: first.eventRange, sourceMode: 'user-explicit' } })
    await w.store.create(rec)
    const located = await w.store.get(rec.id, at.scope === 'global' ? GLOBAL : { kind: 'workspace', workspacePath: at.workspacePath! })
    out.push(located!)
  }
  return out
}

/** 这个项目在用的记忆（按 id 排）。 */
export async function activeOf(w: ReviewWorld, scope: Scope = W): Promise<MemoryRecord[]> {
  const read = await w.store.readRaw(scope)
  return read.records.map(l => l.record).filter(r => r.status === 'active').sort((a, b) => (a.id < b.id ? -1 : 1))
}

/** 一个会话的水位条目（原样）。 */
export async function entryOf(w: ReviewWorld, sessionId = 's1', scope: Scope = W): Promise<Record<string, unknown> | undefined> {
  const key = scope.kind === 'workspace' ? scope.workspacePath : 'global'
  return (await w.dreams.read()).records.get(key)?.reviewSessions?.[sessionId] as Record<string, unknown> | undefined
}

export const markOf = async (w: ReviewWorld, sessionId = 's1') => (await entryOf(w, sessionId))?.mark as { seq: number; time: number; gen: number } | undefined

export const ledgerEntry = async (w: ReviewWorld, id: string) => (await w.decisions.listSettled()).find(d => d.id === id)

export const reportOf = async (w: ReviewWorld, id: string) => (await ledgerEntry(w, id))?.sessionReview

/** 采纳、忽略稿用的依赖。 */
export function draftDeps(w: ReviewWorld) {
  return {
    store: w.store, decisions: w.decisions, snapshots: w.snapshots, dreams: w.dreams, log: quiet, now: () => NOW,
    // 这些用例不拍运行前快照，没有串，都算没还原
    isRunRestored: async () => false,
    checkups: { isInProgress: (scope: Scope) => w.claims.isClaimed(scope.kind === 'global' ? 'global' : scope.workspacePath) },
  }
}

/**
 * 包一层对象：调 name 方法之前先跑 before（第几次调用从 1 数），before 返回 'throw' 时这次抛错不调原方法。
 * 用来在存储、侧表的边界上插屏障和崩溃点。
 */
export function intercept<T extends object>(target: T, name: keyof T & string, before: (call: number, args: unknown[]) => void | 'throw' | Promise<void | 'throw'>, after?: (call: number, result: unknown) => void | Promise<void>): T {
  let calls = 0
  return new Proxy(target, {
    get(obj, key, receiver) {
      const value = Reflect.get(obj, key, receiver) as unknown
      if (typeof value !== 'function') return value
      if (key !== name) return (value as (...a: unknown[]) => unknown).bind(obj)
      return async (...args: unknown[]) => {
        const call = ++calls
        if ((await before(call, args)) === 'throw') throw new Error(`注入的失败：${name} 第 ${call} 次`)
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(obj, args)
        await after?.(call, result)
        return result
      }
    },
  })
}

export function undo(w: ReviewWorld, decisionId: string, op?: string) {
  return executeUndo(
    { decisionId, ...(op !== undefined ? { op } : {}) }, { workspacePath: '/proj/a' },
    { store: w.store, decisions: w.decisions, snapshots: w.snapshots, dreams: w.dreams, log: quiet, ignores: { unignoreIfSame: async () => false }, now: () => NOW },
  )
}

/**
 * 第二次调用的回复：按提示词里列出的结论逐条定关系（rule 拿到结论的 name、content 和已有记忆列表，返回 undefined 是不回这一条）。
 * 结论在一批里排第几个由程序定，测试按内容认。
 */
export function relate(rule: (item: { name: string; content: string }, memories: Array<{ index: number; name: string; content: string }>) => { relation: string; target?: number } | undefined) {
  return (user: string) => {
    const [, items, memories] = /^结论\n(.*)\n\n已有记忆\n(.*)$/s.exec(user)!
    const list = JSON.parse(items!) as Array<{ index: number; name: string; content: string }>
    const shown = JSON.parse(memories!) as Array<{ index: number; name: string; content: string }>
    return { relations: list.flatMap(item => { const r = rule(item, shown); return r === undefined ? [] : [{ item: item.index, ...r }] }) }
  }
}

/** 第 i 次补记调用的提示词里给出的原对话那一段。 */
export function dialogueOf(w: ReviewWorld, i = 0): string {
  const user = w.reviewPrompts[i]!
  return user.slice(user.indexOf('原对话'))
}
