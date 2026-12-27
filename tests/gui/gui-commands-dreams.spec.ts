import { describe, expect, it } from 'vitest'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { STATE_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { sameScope } from '../../src/scope.ts'
import { basisOf, fieldDigest, scanFingerprint, scopeKeyOf } from '../../src/governance/changeset.ts'
import type { DreamsEnd, ReviewReportItem } from '../../src/governance/schema.ts'
import type { PendingTable } from '../../src/governance/decisions.ts'
import type { IndexPlan } from '../../src/topic-ops.ts'
import type { ActivityView } from '../../src/governance/session-activity.ts'
import type { DreamsRunResult } from '../../src/tools/dreams-run.ts'
import { applyChangeset } from '../../src/tools/changeset.ts'
import { mergePlan } from '../../src/governance/changeset-plans.ts'
import { tierConclusion, tierPlan } from '../../src/governance/dreams-tiers.ts'
import type { DreamsRunner } from '../../src/gui/commands.ts'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, healthViewSchema, pendingItemKey, pendingItemScopes, pendingViewSchema, RETENTION_MS, type MemoryCommand, type PendingItem, type ScopeOrAll } from '../../src/gui/contract.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { env, err, ok, root, seedPair, NOW } from '../helpers/gui-command-env.ts'
import { record } from '../helpers/record.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'

// 记忆梦境的界面命令：真实临时目录和侧表，只把调度器的立即运行、活动表、宿主的会话列表换成桩。
// 撤销只收用户采纳的稿留下的回执：要按 op 撤梦境直接改的那几条时，先用 markAdopted 把它们标成采纳稿留下的。

const WS = '/tmp/pm-dreams-ws'
const W = { kind: 'workspace', workspacePath: WS } as const
const GLOBAL = { kind: 'global' } as const
const quiet = { info() {}, warn() {}, error() {} }

const idle: ActivityView = { isComplete: true, workspaces: new Map() }
const busyHere: ActivityView = { isComplete: true, workspaces: new Map([[WS, { isRunning: true, lastActiveAt: NOW }]]) }

/** 立即运行的桩：按顺序回 results，记下每次调用的参数。 */
function runnerOf(results: Array<DreamsRunResult | ((scope: unknown) => Promise<DreamsRunResult>)>, view: ActivityView = idle) {
  const calls: Array<{ scope: unknown; opts: unknown }> = []
  let activityReads = 0
  const runner: DreamsRunner = {
    runNow: async (scope, opts = {}) => {
      calls.push({ scope, opts })
      const next = results.shift()!
      return typeof next === 'function' ? next(scope) : next
    },
    activity: async () => { activityReads++; return view },
  }
  return { runner, calls, activityReads: () => activityReads }
}
const result = (kind: DreamsRunResult['kind'], extra: Partial<DreamsRunResult> = {}): DreamsRunResult => ({ kind, steps: [], usageTokens: 0, ...extra })

async function seedWorkspace(e: ReturnType<typeof env>, partial: Partial<MemoryRecord> = {}) {
  await e.store.create(record({ id: 'mem_w', name: '包管理', summary: '用 pnpm', content: '项目用 pnpm。', scope: 'workspace', workspacePath: WS, ...partial }))
  return (await e.store.get('mem_w', { workspacePath: WS }))!
}

/** 一次梦境批次：在这条记忆上改一次摘要，回执记在批次条目上。 */
async function dreamsBatchWithEdit(e: ReturnType<typeof env>, id: string, memory: MemoryRecord) {
  await e.decisions.addDreamsRun(id, { summary: '记忆梦境整理 1 条', workspace: WS }, NOW)
  await applyChangeset([{
    id: 'o1', kind: 'edit', memoryId: memory.id, scopeKey: scopeKeyOf(memory),
    basis: [{ memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) }],
    patch: { summary: '梦境改过的摘要' }, expect: { summary: memory.summary },
  }], { entryId: id, by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
}

function draftItem(id: string, adopt: NonNullable<ReviewReportItem['draft']>['adopt'] = { kind: 'create' }): ReviewReportItem {
  return {
    id, sessionId: 's1', kind: 'inferred', action: 'handed', draftState: 'open', excerpts: [{ sessionId: 's1', seq: 1, speaker: 'user', text: '以后提交信息用英文' }],
    draft: { type: 'preference', name: `稿 ${id}`, summary: '提交信息用英文', content: '用户希望提交信息用英文写。', tags: [], evidence: [{ seq: 1, at: NOW }], range: [1, 1], adopt },
  }
}

/** 一次只有回看补记报告的梦境批次：items 里的稿都等用户定。 */
async function dreamsBatchWithDrafts(e: ReturnType<typeof env>, id: string, items: ReviewReportItem[]) {
  await e.decisions.addDreamsRun(id, { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
  await e.decisions.appendReviewReport(id, { sessions: [{ sessionId: 's1', state: 'reviewed', throughSeq: 3, at: NOW }], items })
}

/** 一次只有下钻报告的梦境批次：交给用户一份细化这条记忆的稿（出稿时的依据、原值都按此刻的这条记）。 */
async function dreamsBatchWithProposal(e: ReturnType<typeof env>, id: string, memory: MemoryRecord, extra: Record<string, unknown> = {}) {
  await e.decisions.addDreamsRun(id, { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
  await e.decisions.recordDrillReport(id, {
    drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
    proposals: [{
      id: `${id}:drill:1`, state: 'open', memoryId: memory.id, gap: 'missing-basis', kind: 'refine', content: '项目用 pnpm。依据：CI 装得快。', reason: '对话里说过',
      excerpts: [], basis: basisOf(memory), expect: { content: memory.content }, ...extra,
    }],
  })
}

/** 一对矛盾的两条，都在项目里：新的说 pnpm 9，旧的说 npm。 */
async function seedConflict(e: ReturnType<typeof env>): Promise<[MemoryRecord, MemoryRecord]> {
  const at = { scope: 'workspace' as const, workspacePath: WS }
  await e.store.create(record({ id: 'mem_new', name: '包管理（新）', content: '团队用 pnpm 9', ...at }))
  await e.store.create(record({ id: 'mem_old', name: '包管理（旧）', content: '团队用 npm', ...at }))
  return [(await e.store.get('mem_new', { workspacePath: WS }))!, (await e.store.get('mem_old', { workspacePath: WS }))!]
}

/** 梦境按真实的分级方案直接处理这一对：纠正时按稿改旧条，并成版本时把旧条并进新条；回执和结果记在批次条目上。 */
async function resolveConflict(e: ReturnType<typeof env>, id: string, change: 'correct' | 'state-change', newer: MemoryRecord, older: MemoryRecord) {
  await e.decisions.addDreamsRun(id, { summary: '记忆梦境整理 1 条', workspace: WS }, NOW)
  const ops = tierPlan({ runId: id, conclusion: tierConclusion([newer, older]), change, newer, older, draft: { content: '团队统一用 pnpm 9' } })!
  await applyChangeset(ops, { entryId: id, by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
  await e.decisions.appendDreamsResult(id, { group: ops[0]!.group!, fromKind: 'conflict', change, newer: newer.id, older: older.id, reason: '用户说过改用 pnpm 9', excerpts: [], at: NOW })
}

const activeIds = async (e: ReturnType<typeof env>) => (await e.store.readRaw(W)).records.filter(l => l.record.status === 'active').map(l => l.record.id)

describe('run-dreams', () => {
  it('没有会话在跑：直接运行（不带让路选项），回运行结果，有批次条目时带上它的 id', async () => {
    const r = runnerOf([result('completed', { runId: 'pd_run', entryId: 'pd_run', usageTokens: 1200 })])
    const e = env({ dreamsRunner: () => r.runner })
    const out = ok(await e.run({ cmd: 'run-dreams', scope: W }))
    expect(r.calls).toEqual([{ scope: W, opts: {} }])
    expect(out.dreams).toEqual({ kind: 'completed', runId: 'pd_run', usageTokens: 1200 })
    expect(out.decisionId).toBe('pd_run')
  })

  it('有会话在跑、不带 force：回 sessions-running，不运行', async () => {
    const r = runnerOf([result('completed')], busyHere)
    const e = env({ dreamsRunner: () => r.runner })
    expect(ok(await e.run({ cmd: 'run-dreams', scope: W })).dreams).toEqual({ kind: 'sessions-running' })
    expect(r.calls).toEqual([])
  })

  it('活动表读不全：按有会话在跑，不运行', async () => {
    const r = runnerOf([result('completed')], { isComplete: false, workspaces: new Map() })
    const e = env({ dreamsRunner: () => r.runner })
    expect(ok(await e.run({ cmd: 'run-dreams', scope: W })).dreams?.kind).toBe('sessions-running')
    expect(r.calls).toEqual([])
  })

  it('带 force：不再查活动表，以只对新开始的会话让路的方式运行', async () => {
    const r = runnerOf([result('yielded', { runId: 'pd_f' })], busyHere)
    const e = env({ dreamsRunner: () => r.runner })
    expect(ok(await e.run({ cmd: 'run-dreams', scope: W, force: true })).dreams).toMatchObject({ kind: 'yielded', runId: 'pd_f' })
    expect(r.calls).toEqual([{ scope: W, opts: { yieldOnlyToNew: true } }])
    expect(r.activityReads()).toBe(0)
  })

  it('运行没做完（failed）原样带回，不说成做完了', async () => {
    const r = runnerOf([result('failed', { runId: 'pd_x', entryId: 'pd_x' })])
    const e = env({ dreamsRunner: () => r.runner })
    const out = ok(await e.run({ cmd: 'run-dreams', scope: W }))
    expect(out.dreams).toEqual({ kind: 'failed', runId: 'pd_x', usageTokens: 0 })
    expect(out.decisionId).toBe('pd_x')
  })

  it('体检在配置文件里关着：先回 governance-disabled，有会话在跑也不回 sessions-running', async () => {
    const r = runnerOf([result('completed')], busyHere)
    const e = env({ dreamsRunner: () => r.runner, governanceEnabled: false })
    expect(err(await e.run({ cmd: 'run-dreams', scope: W })).code).toBe('governance-disabled')
    expect(r.activityReads()).toBe(0)
    expect(r.calls).toEqual([])
  })

  it('运行结果 busy 回 busy，disabled 回 governance-disabled', async () => {
    const r = runnerOf([result('busy'), result('disabled')])
    const e = env({ dreamsRunner: () => r.runner })
    const busy = err(await e.run({ cmd: 'run-dreams', scope: GLOBAL }))
    expect(busy.code).toBe('busy')
    expect(busy.detail).toContain('全局')
    expect(err(await e.run({ cmd: 'run-dreams', scope: GLOBAL })).code).toBe('governance-disabled')
  })

  it('其余结果原样带回：not-due、lost、model-unavailable、换了模型', async () => {
    const r = runnerOf([result('not-due'), result('lost'), result('model-unavailable'), result('completed', { modelFallback: { to: 'checkup', reason: '选的模型不在了' } })])
    const e = env({ dreamsRunner: () => r.runner })
    expect(ok(await e.run({ cmd: 'run-dreams', scope: GLOBAL })).dreams?.kind).toBe('not-due')
    expect(ok(await e.run({ cmd: 'run-dreams', scope: GLOBAL })).dreams?.kind).toBe('lost')
    expect(ok(await e.run({ cmd: 'run-dreams', scope: GLOBAL })).dreams?.kind).toBe('model-unavailable')
    expect(ok(await e.run({ cmd: 'run-dreams', scope: GLOBAL })).dreams?.modelFallback).toEqual({ to: 'checkup', reason: '选的模型不在了' })
  })

  it('有批次条目时带回 decisionId：拿它按 op 撤采纳稿留下的回执，梦境改的摘要回到改前；不带 op 的整批请求回参数不合法', async () => {
    let e!: ReturnType<typeof env>
    const r = runnerOf([async () => {
      const memory = (await e.store.get('mem_w', { workspacePath: WS }))!
      await dreamsBatchWithEdit(e, 'pd_run', memory)
      return result('completed', { runId: 'pd_run', entryId: 'pd_run' })
    }])
    e = env({ dreamsRunner: () => r.runner, workspacePath: WS })
    await seedWorkspace(e)
    const out = ok(await e.run({ cmd: 'run-dreams', scope: W }))
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.summary).toBe('梦境改过的摘要')
    expect(err(await e.run({ cmd: 'undo', decisionId: out.decisionId! })).code).toBe('invalid-args')
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.summary).toBe('梦境改过的摘要')
    const op = (await e.decisions.listSettled()).find(d => d.id === out.decisionId)!.changes![0]!.op
    await markAdopted(e.decisions, out.decisionId!, [op])
    ok(await e.run({ cmd: 'undo', decisionId: out.decisionId!, op }))
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.summary).toBe('用 pnpm')
  })

  it('调度器还没起好：回 failed；项目路径不是绝对路径：invalid-args；子 agent 会话：只读', async () => {
    expect(err(await env({ dreamsRunner: () => undefined }).run({ cmd: 'run-dreams', scope: W }))).toMatchObject({ code: 'failed', detail: '记忆梦境还没准备好' })
    expect(err(await env().run({ cmd: 'run-dreams', scope: W })).code).toBe('failed')
    const r = runnerOf([result('completed')])
    expect(err(await env({ dreamsRunner: () => r.runner }).run({ cmd: 'run-dreams', scope: { kind: 'workspace', workspacePath: 'rel/path' } })).code).toBe('invalid-args')
    expect(err(await env({ dreamsRunner: () => r.runner, delegationDepth: 1 }).run({ cmd: 'run-dreams', scope: W })).code).toBe('subagent-readonly')
    expect(r.calls).toEqual([])
  })
})

describe('set-dreams、set-session-review', () => {
  const scopeView = async (e: ReturnType<typeof env>, scope: typeof W | typeof GLOBAL) =>
    (await e.readCheckupView()).scopes.find(s => JSON.stringify(s.scope) === JSON.stringify(scope))?.dreams

  it.each([
    ['全局 开', GLOBAL, true], ['全局 关', GLOBAL, false], ['项目 开', W, true], ['项目 关', W, false],
  ] as const)('set-dreams %s：单独设置写进去，体检视图里这个范围的有效值跟着变', async (_label, scope, enabled) => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    ok(await e.run({ cmd: 'set-dreams', scope, enabled }))
    expect(await scopeView(e, scope)).toMatchObject({ enabled, isOwn: true })
    expect(e.dreamsChanges.count).toBe(1)
  })

  it('set-dreams 全部：改默认值，跟随的范围跟着变；项目 follow 改回跟随', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    ok(await e.run({ cmd: 'set-dreams', scope: W, enabled: false }))
    ok(await e.run({ cmd: 'set-dreams', scope: { kind: 'all' }, enabled: true }))
    const view = await e.readCheckupView()
    expect(view.dreams).toMatchObject({ isComplete: true, defaultEnabled: true })
    expect(await scopeView(e, GLOBAL)).toMatchObject({ enabled: true, isOwn: false })
    expect(await scopeView(e, W)).toMatchObject({ enabled: false, isOwn: true })
    ok(await e.run({ cmd: 'set-dreams', scope: W, enabled: 'follow' }))
    expect(await scopeView(e, W)).toMatchObject({ enabled: true, isOwn: false })
  })

  it('set-dreams 全部 + follow、set-session-review 全局、set-session-review 全部 + follow：invalid-args，什么都不写', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    expect(err(await e.runRaw(' set-dreams {"scope":{"kind":"all"},"enabled":"follow"}')).code).toBe('invalid-args')
    expect(err(await e.runRaw(' set-session-review {"scope":{"kind":"global"},"enabled":true}')).code).toBe('invalid-args')
    expect(err(await e.runRaw(' set-session-review {"scope":{"kind":"all"},"enabled":"follow"}')).code).toBe('invalid-args')
    expect((await e.dreams!.read()).settings.size).toBe(0)
    expect(e.dreamsChanges.count).toBe(0)
  })

  it('set-session-review 项目：显示值跟着变；梦境关着时不生效，梦境打开后生效', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    ok(await e.run({ cmd: 'set-session-review', scope: W, enabled: true }))
    expect((await scopeView(e, W))?.sessionReview).toEqual({ enabled: true, isOwn: true, isEffective: false })
    ok(await e.run({ cmd: 'set-dreams', scope: W, enabled: true }))
    expect((await scopeView(e, W))?.sessionReview).toEqual({ enabled: true, isOwn: true, isEffective: true })
    ok(await e.run({ cmd: 'set-session-review', scope: { kind: 'all' }, enabled: true }))
    expect((await e.readCheckupView()).dreams?.defaultSessionReview).toBe(true)
    ok(await e.run({ cmd: 'set-session-review', scope: W, enabled: 'follow' }))
    expect((await scopeView(e, W))?.sessionReview).toMatchObject({ enabled: true, isOwn: false })
    expect(await scopeView(e, GLOBAL)).not.toHaveProperty('sessionReview')
  })

  it('还没有记忆的项目单独打开梦境和补记：体检视图列出它、写着开着', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    ok(await e.run({ cmd: 'set-dreams', scope: W, enabled: true }))
    ok(await e.run({ cmd: 'set-session-review', scope: W, enabled: true }))
    expect(await scopeView(e, W)).toMatchObject({ enabled: true, isOwn: true, sessionReview: { enabled: true, isOwn: true, isEffective: true } })
  })

  it('还没有记忆的项目只设了补记：体检视图也列出它', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    ok(await e.run({ cmd: 'set-session-review', scope: W, enabled: false }))
    expect(await scopeView(e, W)).toMatchObject({ enabled: false, isOwn: false, sessionReview: { enabled: false, isOwn: true } })
  })

  it('体检在配置文件里关着：开关照样能改', async () => {
    const e = env({ withDreams: true, workspacePath: WS, governanceEnabled: false })
    ok(await e.run({ cmd: 'set-dreams', scope: GLOBAL, enabled: true }))
    expect(await scopeView(e, GLOBAL)).toMatchObject({ enabled: true })
  })

  it('开关表读不全：两个开关都回 failed、什么都不写，不通知调度器', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    ok(await e.run({ cmd: 'set-dreams', scope: { kind: 'all' }, enabled: true }))
    await writeFile(join(root, STATE_DIR, 'dreams', 'broken.json'), '{坏的')
    for (const command of [
      { cmd: 'set-dreams', scope: W, enabled: true }, { cmd: 'set-session-review', scope: W, enabled: true },
      { cmd: 'set-session-review', scope: { kind: 'all' }, enabled: true },
    ] as const) {
      expect(err(await e.run(command))).toMatchObject({ code: 'failed', detail: expect.stringContaining('读不全') })
    }
    expect(e.dreamsChanges.count).toBe(1)
    const state = await e.dreams!.read()
    expect(state.settings.has(scopeKeyOf({ scope: 'workspace', workspacePath: WS }))).toBe(false)
    expect(state.reviewSettings?.size ?? 0).toBe(0)
  })

  /** 待处理视图里的横向冲突卡。 */
  const horizontalCard = async (e: ReturnType<typeof env>) => {
    const card = pendingViewSchema.parse(await e.readView('pending')).items.find(i => i.kind === 'conflict-horizontal')
    if (card?.kind !== 'conflict-horizontal') throw new Error('待处理视图里没有横向冲突卡')
    return card
  }
  /** 健康视图里这个范围的体检职责。 */
  const healthDuty = async (e: ReturnType<typeof env>, layer: typeof W | typeof GLOBAL) =>
    healthViewSchema.parse(await e.readView('health')).layers.find(l => sameScope(l.layer, layer))?.checkupDuty

  describe.each([
    ['全部', { kind: 'all' } as const, undefined, GLOBAL],
    ['单个项目', W, WS, W],
  ] as const)('set-dreams 改%s的开关：待处理视图和健康视图跟着重写', (_label, scope, ws, layer) => {
    it('开着时卡上写梦境下一轮会处理；关掉后不经别的命令，卡上不再写，健康视图里这个范围改回普通体检', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      ok(await e.run({ cmd: 'set-dreams', scope, enabled: true }))
      await seedPair(e, ws)
      ok(await e.run({ cmd: 'refresh-views' }))
      expect((await horizontalCard(e)).dreamsNote).toBe('pending')
      expect(await healthDuty(e, layer)).toBe('dreams')
      ok(await e.run({ cmd: 'set-dreams', scope, enabled: false }))
      expect((await horizontalCard(e)).dreamsNote).toBeUndefined()
      expect(await healthDuty(e, layer)).toBe('full')
    })

    it('关着时卡上不写；打开后不经别的命令，卡上写梦境下一轮会处理，健康视图里这个范围归梦境', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      ok(await e.run({ cmd: 'set-dreams', scope, enabled: false }))
      await seedPair(e, ws)
      ok(await e.run({ cmd: 'refresh-views' }))
      expect((await horizontalCard(e)).dreamsNote).toBeUndefined()
      expect(await healthDuty(e, layer)).toBe('full')
      ok(await e.run({ cmd: 'set-dreams', scope, enabled: true }))
      expect((await horizontalCard(e)).dreamsNote).toBe('pending')
      expect(await healthDuty(e, layer)).toBe('dreams')
    })
  })

  it('开关表读不全时 set-dreams 回 failed：待处理、健康、体检视图都不重写', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    ok(await e.run({ cmd: 'set-dreams', scope: GLOBAL, enabled: true }))
    await seedPair(e)
    ok(await e.run({ cmd: 'refresh-views' }))
    const files = [GUI_VIEW_FILES.pending, GUI_VIEW_FILES.health, GUI_CHECKUP_VIEW_FILE]
    const readAll = () => Promise.all(files.map(f => readFile(join(root, GUI_VIEW_DIR, f), 'utf8')))
    const before = await readAll()
    // 开关表坏了、时钟往后走：此时若重写，三份视图的内容（生成时刻、梦境说明、开关总况）都会变
    await writeFile(join(root, STATE_DIR, 'dreams', 'broken.json'), '{坏的')
    e.clock.now += 60_000
    expect(err(await e.run({ cmd: 'set-dreams', scope: GLOBAL, enabled: false }))).toMatchObject({ code: 'failed', detail: expect.stringContaining('读不全') })
    expect(await readAll()).toEqual(before)
  })

  it('没接梦境侧表：回 failed；子 agent 会话：只读', async () => {
    expect(err(await env().run({ cmd: 'set-dreams', scope: GLOBAL, enabled: true })).code).toBe('failed')
    expect(err(await env({ withDreams: true, workspacePath: WS, delegationDepth: 1 }).run({ cmd: 'set-session-review', scope: W, enabled: true })).code).toBe('subagent-readonly')
  })
})

describe('体检视图里的记忆梦境', () => {
  it('开关表读不全：总况 isComplete 为假，各范围不写 dreams', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    await mkdir(join(root, STATE_DIR, 'dreams'), { recursive: true })
    await writeFile(join(root, STATE_DIR, 'dreams', 'broken.json'), '{坏的')
    ok(await e.run({ cmd: 'refresh-views' }))
    const view = await e.readCheckupView()
    expect(view.dreams?.isComplete).toBe(false)
    expect(view.scopes.every(s => s.dreams === undefined)).toBe(true)
  })

  it('没跑过为 never；用量取最近七天、上限和自动运行间隔取配置；选了梦境的模型写进 selections.dreams', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    ok(await e.run({ cmd: 'set-model-selection', key: 'dreams', selection: { provider: 'p', model: 'm' } }))
    const view = await e.readCheckupView()
    expect(view.dreams).toEqual({ isComplete: true, defaultEnabled: false, defaultSessionReview: false, weekTokens: 0, weekCap: 2_000_000, minIntervalDays: 7, restoreSnapshots: true })
    expect(view.scopes.find(s => s.scope.kind === 'global')?.dreams?.run).toEqual({ state: 'never' })
    expect(view.selections?.dreams).toEqual({ provider: 'p', model: 'm' })
  })

  it('最近七天的用量按真实运行累加：七天以前的不算', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.dreams!.addUsage('r_old', NOW - 8 * 86_400_000, 900)
    await e.dreams!.addUsage('r1', NOW - 86_400_000, 1200)
    await e.dreams!.addUsage('r2', NOW - 1000, 300)
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await e.readCheckupView()).dreams?.weekTokens).toBe(1500)
  })

  it('范围被认领、记录里有刚开始的运行：正在运行；放掉认领后留着没收尾的那次：中途停了', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.dreams!.begin(GLOBAL, 'pd_live', NOW)
    const held = await e.checkups.claim([GLOBAL])
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await e.readCheckupView()).scopes.find(s => s.scope.kind === 'global')?.dreams?.run).toEqual({ state: 'running', at: NOW, entryId: 'pd_live' })
    if ('claims' in held) for (const c of held.claims) await c.release()
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await e.readCheckupView()).scopes.find(s => s.scope.kind === 'global')?.dreams?.run).toMatchObject({ state: 'lost', entryId: 'pd_live' })
  })
})

describe('list-review-sessions', () => {
  const session = (id: string, cwd = WS) => ({ id, cwd, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })

  it('读得出：列本项目可回看的会话，带标题和是否标了不回看；子 agent 会话也能读、体检关着也能读', async () => {
    const noReview = new NoReviewList(root)
    await noReview.mark('s2', NOW)
    const e = env({
      noReview, delegationDepth: 1, governanceEnabled: false, sessionTitles: { s1: '重构 runner' },
      reviewHost: { sessions: [session('s1'), session('s2'), session('s3', '/elsewhere'), { ...session('s4'), isSubagent: true }], archived: new Set(['s5']) },
    })
    expect(ok(await e.run({ cmd: 'list-review-sessions', scope: W })).reviewSessions).toEqual({
      state: 'ok', sessions: [{ sessionId: 's1', title: '重构 runner', isMarked: false }, { sessionId: 's2', isMarked: true }],
    })
  })

  it.each([
    ['会话列表读不出', { sessions: null }, 'sessions-unlisted'],
    ['存档名单读不出', { archived: null }, 'archive-unknown'],
  ] as const)('%s：只给原因，不给会话', async (_label, reviewHost, state) => {
    const e = env({ noReview: new NoReviewList(root), reviewHost })
    expect(ok(await e.run({ cmd: 'list-review-sessions', scope: W })).reviewSessions).toEqual({ state })
  })

  it('「不回看」清单读不出：只给原因，不给会话', async () => {
    await mkdir(join(root, STATE_DIR), { recursive: true })
    await writeFile(join(root, STATE_DIR, 'no-review'), '不是目录')
    const e = env({ noReview: new NoReviewList(root), reviewHost: { sessions: [session('s1')] } })
    expect(ok(await e.run({ cmd: 'list-review-sessions', scope: W })).reviewSessions).toEqual({ state: 'no-review-unknown' })
  })

  it('全局：invalid-args', async () => {
    expect(err(await env({ noReview: new NoReviewList(root) }).run({ cmd: 'list-review-sessions', scope: GLOBAL })).code).toBe('invalid-args')
  })

  it('项目路径不是绝对路径：invalid-args，和写命令同一句说明', async () => {
    const e = env({ noReview: new NoReviewList(root), reviewHost: { sessions: [session('s1', 'rel/path')] } })
    const rel = { kind: 'workspace', workspacePath: 'rel/path' } as const
    const listed = err(await e.run({ cmd: 'list-review-sessions', scope: rel }))
    expect(listed).toMatchObject({ code: 'invalid-args', detail: '项目路径必须是绝对路径：rel/path' })
    expect(err(await e.run({ cmd: 'dreams-report', scope: rel }))).toEqual({ ...listed, cmd: 'dreams-report' })
    expect(err(await env({ withDreams: true }).run({ cmd: 'set-dreams', scope: rel, enabled: true }))).toEqual({ ...listed, cmd: 'set-dreams' })
  })
})

describe('mark-no-review', () => {
  it('标上只调清单的 mark：经它构造时接上的回调清掉这个会话的对话记录；取消标记后清单里不再标着', async () => {
    const dropped: string[] = []
    const noReview = new NoReviewList(root, id => { dropped.push(id) })
    const e = env({ noReview, reviewHost: { sessions: [{ id: 's1', cwd: WS, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }] } })
    expect(ok(await e.run({ cmd: 'mark-no-review', sessionIds: ['s1'], isMarked: true })).noReview).toEqual({ changed: ['s1'], failed: [] })
    expect(dropped).toEqual(['s1'])
    expect(await noReview.isMarkedNoReview('s1')).toBe(true)
    ok(await e.run({ cmd: 'mark-no-review', sessionIds: ['s1'], isMarked: false }))
    expect(await noReview.isMarkedNoReview('s1')).toBe(false)
    expect(dropped).toEqual(['s1'])
  })

  it('界面命令里不另调清掉对话记录的入口', () => {
    const dir = new URL('../../src/gui/', import.meta.url)
    const sources = readdirSync(dir).filter(name => /^commands.*\.ts$/.test(name)).map(name => readFileSync(new URL(name, dir), 'utf8'))
    expect(sources.join('\n')).not.toContain('dropSession')
  })

  it('一部分没改成：成功，没改成的列进 failed；都没改成回 failed', async () => {
    const real = new NoReviewList(root)
    const flaky = new Proxy(real, {
      get(target, key, receiver) {
        if (key === 'mark') return async (id: string, now: number) => { if (id.startsWith('bad')) throw new Error('写不进'); await target.mark(id, now) }
        return Reflect.get(target, key, receiver) as unknown
      },
    })
    const e = env({ noReview: flaky, log: quiet })
    expect(ok(await e.run({ cmd: 'mark-no-review', sessionIds: ['s1', 'bad1', 's2'], isMarked: true })).noReview).toEqual({ changed: ['s1', 's2'], failed: ['bad1'] })
    expect(err(await e.run({ cmd: 'mark-no-review', sessionIds: ['bad1', 'bad2'], isMarked: true })).code).toBe('failed')
  })

  it('一次最多 500 个、至少 1 个', async () => {
    const e = env({ noReview: new NoReviewList(root) })
    expect(err(await e.run({ cmd: 'mark-no-review', sessionIds: [], isMarked: true } as never)).code).toBe('invalid-args')
    expect(err(await e.run({ cmd: 'mark-no-review', sessionIds: Array.from({ length: 501 }, (_, i) => `s${i}`), isMarked: true })).code).toBe('invalid-args')
  })
})

describe('review-drafts', () => {
  it('采纳新建的稿：新建这一条，带回执 op，可以按 op 单撤；再采纳同一份回 stale', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    const [first] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts!
    expect(first).toMatchObject({ decisionId: 'pd_r', itemId: 'd1', outcome: 'adopted' })
    expect(await activeIds(e)).toEqual([first!.memoryId])
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts).toEqual([{ decisionId: 'pd_r', itemId: 'd1', outcome: 'stale' }])
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_r', op: first!.receiptOp! }))
    expect(await activeIds(e)).toEqual([])
  })

  it('采纳补出处的稿：给已有的那条补上出处，内容不变', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1', { kind: 'corroborate', memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) })])
    const [out] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts!
    expect(out).toMatchObject({ outcome: 'adopted', memoryId: memory.id })
    expect((await e.store.get(memory.id, { workspacePath: WS }))!.content).toBe(memory.content)
  })

  it('旧版整批撤销标过的批次：没处理的稿采纳回 stale', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    // 旧版整批撤销执行过就标上 batchUndoneAt；现在撤销不再标，旧数据还带着
    await e.store.writeSection(() => e.decisions.markBatchUndone('pd_r', NOW))
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts![0]!.outcome).toBe('stale')
    expect(await activeIds(e)).toEqual([])
  })

  it('忽略之后再采纳回 stale；不在的稿回 gone', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts![0]!.outcome).toBe('dismissed')
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }, { decisionId: 'pd_r', itemId: 'nope' }] })).reviewDrafts!.map(r => r.outcome))
      .toEqual(['stale', 'gone'])
  })

  it('跨两次批次混发：逐份各自的结果，顺序同命令', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1'), draftItem('a2')])
    await dreamsBatchWithDrafts(e, 'pd_b', [draftItem('b1')])
    const out = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_b', itemId: 'b1' }, { decisionId: 'pd_a', itemId: 'a2' }] })).reviewDrafts!
    expect(out.map(r => [r.decisionId, r.itemId, r.outcome])).toEqual([['pd_b', 'b1', 'adopted'], ['pd_a', 'a2', 'adopted']])
    expect((await activeIds(e)).sort()).toEqual([out[0]!.memoryId, out[1]!.memoryId].sort())
  })

  it('批次正被别处占着：回 busy，接着处理下一份', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1')])
    await dreamsBatchWithDrafts(e, 'pd_b', [draftItem('b1')])
    const release = (await e.decisions.hold('pd_a'))!
    const out = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_a', itemId: 'a1' }, { decisionId: 'pd_b', itemId: 'b1' }] })).reviewDrafts!
    expect(out.map(r => r.outcome)).toEqual(['busy', 'adopted'])
    await release()
  })

  it('一份处理时抛错：这份记 failed，前面的不回滚、后面的照样处理', async () => {
    const e = env({
      withDreams: true, log: quiet,
      wrapPending: table => new Proxy(table, {
        get(target, key, receiver) {
          if (key === 'get') return async (id: string) => { if (id === 'pd_bad') throw new Error('读不出'); return target.get(id) }
          return Reflect.get(target, key, receiver) as unknown
        },
      }),
    })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1')])
    await dreamsBatchWithDrafts(e, 'pd_c', [draftItem('c1')])
    const out = ok(await e.run({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_a', itemId: 'a1' }, { decisionId: 'pd_bad', itemId: 'x' }, { decisionId: 'pd_c', itemId: 'c1' }] })).reviewDrafts!
    expect(out.map(r => r.outcome)).toEqual(['dismissed', 'failed', 'dismissed'])
  })

  it('下钻稿（source drill）：采纳按稿里的内容细化这条，带回执 op 能单撤；不用之后再采纳回 stale；不在的稿回 gone', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    const item = { decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' as const }
    const [out] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [item, { ...item, itemId: 'nope' }] })).reviewDrafts!
    expect(out).toMatchObject({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', outcome: 'adopted', memoryId: 'mem_w' })
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.content).toBe('项目用 pnpm。依据：CI 装得快。')
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_d', op: out!.receiptOp! }))
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.content).toBe(memory.content)
    await dreamsBatchWithProposal(e, 'pd_e', memory)
    const other = { decisionId: 'pd_e', itemId: 'pd_e:drill:1', source: 'drill' as const }
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'dismiss', items: [other] })).reviewDrafts![0]!.outcome).toBe('dismissed')
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [other, { ...other, itemId: 'nope' }] })).reviewDrafts!.map(r => r.outcome)).toEqual(['stale', 'gone'])
  })

  it('下钻稿出稿后目标被手改过：采纳回 stale，不写', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    await e.store.update(memory, r => ({ ...r, content: '我自己改的。' }))
    expect(ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }] })).reviewDrafts![0]!.outcome).toBe('stale')
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.content).toBe('我自己改的。')
  })

  it('一次最多 100 份；子 agent 会话只读', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    expect(err(await e.run({ cmd: 'review-drafts', action: 'adopt', items: Array.from({ length: 101 }, (_, i) => ({ decisionId: 'pd', itemId: `i${i}` })) })).code).toBe('invalid-args')
    expect(err(await env({ withDreams: true, workspacePath: WS, delegationDepth: 1 }).run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd', itemId: 'i' }] })).code).toBe('subagent-readonly')
  })
})

/** 读得出的梦境报告。 */
const report = async (e: ReturnType<typeof env>, scope: ScopeOrAll = W) => {
  const r = ok(await e.run({ cmd: 'dreams-report', scope })).dreamsReport!
  if (r.status !== 'ready') throw new Error('报告应当读得出')
  return r
}

describe('draft-edit 拿梦境的稿作原记忆', () => {
  /** 记下收到的提示词，按顺序回答。 */
  function scripted(...answers: string[]) {
    const prompts: Array<{ system: string; user: string }> = []
    const llm: SemanticLlm = { model: 'deepseek-v4-flash', complete: async (prompt) => { prompts.push(prompt); return answers.shift() ?? '' } }
    return { llm, prompts }
  }
  /** 提示词里「原记忆」一段的 JSON。 */
  const originalIn = (user: string): unknown => JSON.parse(user.split('## 原记忆\n')[1]!.split('\n\n## ')[0]!)
  const modelSays = JSON.stringify({ content: '改后的正文', summary: '改后的摘要', name: '模型改的名', tags: ['模型加的'] })
  const editOf = (dreamDraft: { decisionId: string; itemId: string; source?: 'review' | 'drill' }, extra: object = {}) =>
    ({ cmd: 'draft-edit', dreamDraft, request: '改一处', ...extra }) as MemoryCommand

  it('新建稿：原记忆取账本里这份稿的名称、摘要、标签、正文；回的稿只有正文、摘要', async () => {
    const { llm, prompts } = scripted(modelSays)
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const item = draftItem('d1')
    await dreamsBatchWithDrafts(e, 'pd_r', [{ ...item, draft: { ...item.draft!, tags: ['git', '提交'] } }])
    const body = ok(await e.run(editOf({ decisionId: 'pd_r', itemId: 'd1' })))
    expect(originalIn(prompts[0]!.user)).toEqual([{ id: 'd1', name: '稿 d1', summary: '提交信息用英文', tags: ['git', '提交'], content: '用户希望提交信息用英文写。' }])
    expect(body).toEqual({ ok: true, cmd: 'draft-edit', draft: { content: '改后的正文', summary: '改后的摘要' }, model: 'deepseek-v4-flash' })
  })

  it('细化稿：正文取稿，名称、标签取目标；稿带摘要时摘要取稿、回改后的摘要', async () => {
    const { llm, prompts } = scripted(modelSays)
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const memory = await seedWorkspace(e, { tags: ['工具'] })
    await dreamsBatchWithProposal(e, 'pd_d', memory, { summary: '稿的摘要', expect: { content: memory.content, summary: memory.summary } })
    const body = ok(await e.run(editOf({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' })))
    expect(originalIn(prompts[0]!.user)).toEqual([{ id: 'mem_w', name: '包管理', summary: '稿的摘要', tags: ['工具'], content: '项目用 pnpm。依据：CI 装得快。' }])
    expect(body.draft).toEqual({ content: '改后的正文', summary: '改后的摘要' })
  })

  it('细化稿不带摘要：原记忆的摘要取目标的，回的摘要是空串', async () => {
    const { llm, prompts } = scripted(modelSays)
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const memory = await seedWorkspace(e, { tags: ['工具'] })
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    const body = ok(await e.run(editOf({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' })))
    expect(originalIn(prompts[0]!.user)).toEqual([{ id: 'mem_w', name: '包管理', summary: '用 pnpm', tags: ['工具'], content: '项目用 pnpm。依据：CI 装得快。' }])
    expect(body.draft).toEqual({ content: '改后的正文', summary: '' })
  })

  it('更新稿：原记忆取改完的正文、摘要，标签取目标，名称改名时取改后的', async () => {
    const { llm, prompts } = scripted(modelSays)
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const memory = await seedWorkspace(e, { tags: ['工具'] })
    const item = draftItem('d1')
    const update = {
      memoryId: memory.id, scopeKey: scopeKeyOf(memory), content: '项目用 bun。', summary: '用 bun', name: '包管理用 bun', change: 'state-change' as const, previous: 'pnpm',
      before: { digest: fieldDigest(memory, 'content'), to: NOW },
    }
    await dreamsBatchWithDrafts(e, 'pd_r', [{ ...item, draft: { ...item.draft!, update } }])
    const body = ok(await e.run(editOf({ decisionId: 'pd_r', itemId: 'd1' })))
    expect(originalIn(prompts[0]!.user)).toEqual([{ id: memory.id, name: '包管理用 bun', summary: '用 bun', tags: ['工具'], content: '项目用 bun。' }])
    expect(body.draft).toEqual({ content: '改后的正文', summary: '改后的摘要' })
  })

  it('补证稿、补回稿：invalid-args，不调模型', async () => {
    const { llm, prompts } = scripted(modelSays, modelSays)
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1', { kind: 'corroborate', memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) })])
    await dreamsBatchWithProposal(e, 'pd_v', memory, { kind: 'recovered', summary: '过去的一版', factTime: '2024-03', anchor: { sessionId: 's1', eventRange: [1, 1], sourceMode: 'user-explicit', at: NOW - 1000 }, expect: undefined })
    expect(err(await e.run(editOf({ decisionId: 'pd_r', itemId: 'd1' }))).code).toBe('invalid-args')
    expect(err(await e.run(editOf({ decisionId: 'pd_v', itemId: 'pd_v:drill:1', source: 'drill' }))).code).toBe('invalid-args')
    expect(prompts).toEqual([])
  })

  it('稿已采纳、已忽略、旧版整批撤销标过：stale；条目或稿不在、细化的目标不在用：not-found；条目读不出：failed。都不调模型', async () => {
    const { llm, prompts } = scripted()
    const e = env({ withDreams: true, workspacePath: WS, llm, log: quiet })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1'), draftItem('a2')])
    ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_a', itemId: 'a1' }] }))
    ok(await e.run({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_a', itemId: 'a2' }] }))
    await dreamsBatchWithDrafts(e, 'pd_u', [draftItem('u1')])
    await e.store.writeSection(() => e.decisions.markBatchUndone('pd_u', NOW))
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    await e.store.softDelete(memory)
    await writeFile(join(root, STATE_DIR, 'pending', 'pd_bad.json'), '{坏的')
    const codeOf = async (ref: { decisionId: string; itemId: string; source?: 'review' | 'drill' }) => err(await e.run(editOf(ref))).code
    expect(await codeOf({ decisionId: 'pd_a', itemId: 'a1' })).toBe('stale')
    expect(await codeOf({ decisionId: 'pd_a', itemId: 'a2' })).toBe('stale')
    expect(await codeOf({ decisionId: 'pd_u', itemId: 'u1' })).toBe('stale')
    expect(await codeOf({ decisionId: 'pd_a', itemId: 'nope' })).toBe('not-found')
    expect(await codeOf({ decisionId: 'pd_none', itemId: 'a1' })).toBe('not-found')
    expect(await codeOf({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' })).toBe('not-found')
    expect(await codeOf({ decisionId: 'pd_bad', itemId: 'x' })).toBe('failed')
    expect(prompts).toEqual([])
  })

  it('条目读不出、稿不在、稿已处理过：原话是人话，不带内部码和条目 id', async () => {
    const e = env({ withDreams: true, workspacePath: WS, llm: scripted().llm, log: quiet })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1')])
    ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_a', itemId: 'a1' }] }))
    await writeFile(join(root, STATE_DIR, 'pending', 'pd_bad.json'), '{坏的')
    const detailOf = async (ref: { decisionId: string; itemId: string; source?: 'review' | 'drill' }) => err(await e.run(editOf(ref))).detail ?? ''
    const failed = await detailOf({ decisionId: 'pd_bad', itemId: 'x' })
    expect(failed).toBe('这份稿读不出或内容不完整，没有交给模型')
    for (const ref of [{ decisionId: 'pd_bad', itemId: 'x' }, { decisionId: 'pd_bad', itemId: 'x', source: 'drill' as const }]) {
      const detail = await detailOf(ref)
      expect(detail).not.toContain('failed')
      expect(detail).not.toContain('pd_bad')
    }
    for (const ref of [{ decisionId: 'pd_a', itemId: 'nope' }, { decisionId: 'pd_a', itemId: 'a1' }, { decisionId: 'pd_none', itemId: 'x', source: 'drill' as const }]) {
      expect(await detailOf(ref)).not.toMatch(/gone|stale|pd_a|pd_none/)
    }
  })

  it('稿含高危密钥：has-secret；要求、此前的要求、上一稿含高危密钥：secret-critical。都不调模型', async () => {
    const { llm, prompts } = scripted()
    const e = env({ withDreams: true, workspacePath: WS, llm })
    const item = draftItem('d1')
    await dreamsBatchWithDrafts(e, 'pd_s', [{ ...item, draft: { ...item.draft!, content: `令牌是 ${FAKE_SECRET.github}` } }])
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    expect(err(await e.run(editOf({ decisionId: 'pd_s', itemId: 'd1' }))).code).toBe('has-secret')
    const ref = { decisionId: 'pd_r', itemId: 'd1' }
    expect(err(await e.run(editOf(ref, { request: `换成 ${FAKE_SECRET.github}` }))).code).toBe('secret-critical')
    expect(err(await e.run(editOf(ref, { priorRequests: [`换成 ${FAKE_SECRET.github}`] }))).code).toBe('secret-critical')
    expect(err(await e.run(editOf(ref, { previous: { content: `令牌 ${FAKE_SECRET.github}`, summary: '' } }))).code).toBe('secret-critical')
    expect(prompts).toEqual([])
  })
})

describe('review-drafts 采纳带改后稿', () => {
  const adoptRevised = (item: { decisionId: string; itemId: string; source?: 'drill' }, revised: { content: string; summary?: string }) =>
    ({ cmd: 'review-drafts', action: 'adopt', items: [{ ...item, revised }] }) satisfies MemoryCommand

  it('新建稿：正文、摘要取改后稿，名称、标签、类型、置信度照稿；稿标成已采纳；改后稿不带摘要时用稿的', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const item = draftItem('d1')
    await dreamsBatchWithDrafts(e, 'pd_r', [{ ...item, draft: { ...item.draft!, tags: ['git'] } }, draftItem('d2')])
    const [out] = ok(await e.run(adoptRevised({ decisionId: 'pd_r', itemId: 'd1' }, { content: '改后的正文', summary: '改后的摘要' }))).reviewDrafts!
    expect(out).toMatchObject({ outcome: 'adopted', receiptOp: expect.any(String) })
    const created = (await e.store.get(out!.memoryId!, { workspacePath: WS }))!
    expect(created).toMatchObject({ content: '改后的正文', summary: '改后的摘要', name: '稿 d1', tags: ['git'], type: 'preference', confidence: 0.9 })
    expect(created.source).toMatchObject({ sessionId: 's1', eventRange: [1, 1] })
    const [out2] = ok(await e.run(adoptRevised({ decisionId: 'pd_r', itemId: 'd2' }, { content: '只改正文' }))).reviewDrafts!
    expect((await e.store.get(out2!.memoryId!, { workspacePath: WS }))!).toMatchObject({ content: '只改正文', summary: '提交信息用英文' })
    const items = (await report(e)).runs[0]!.review!.items
    expect(items.map(i => i.draftState)).toEqual(['adopted', 'adopted'])
  })

  it('细化稿：正文取改后稿；稿带摘要时摘要取改后稿', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory, { summary: '稿的摘要', expect: { content: memory.content, summary: memory.summary } })
    const [out] = ok(await e.run(adoptRevised({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }, { content: '改后的正文', summary: '改后的摘要' }))).reviewDrafts!
    expect(out).toMatchObject({ outcome: 'adopted', memoryId: 'mem_w' })
    expect((await e.store.get('mem_w', { workspacePath: WS }))!).toMatchObject({ content: '改后的正文', summary: '改后的摘要' })
  })

  it.each(['改后的摘要', ''])('细化稿不带摘要：改后稿带了摘要「%s」也只写正文，摘要不变，回 adopted', async (summary) => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    const [out] = ok(await e.run(adoptRevised({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }, { content: '改后的正文', summary }))).reviewDrafts!
    expect(out!.outcome).toBe('adopted')
    expect((await e.store.get('mem_w', { workspacePath: WS }))!).toMatchObject({ content: '改后的正文', summary: '用 pnpm' })
  })

  it('细化稿出稿后目标被手改过：回 stale，什么都不写', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    await e.store.update(memory, r => ({ ...r, content: '我自己改的。' }))
    expect(ok(await e.run(adoptRevised({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }, { content: '改后的正文' }))).reviewDrafts![0]!.outcome).toBe('stale')
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.content).toBe('我自己改的。')
  })

  it('按回执撤销：新建的那条撤掉，细化的那条回到采纳前', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    const [created] = ok(await e.run(adoptRevised({ decisionId: 'pd_r', itemId: 'd1' }, { content: '改后的正文' }))).reviewDrafts!
    const [refined] = ok(await e.run(adoptRevised({ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }, { content: '改后的细化' }))).reviewDrafts!
    expect((await activeIds(e)).sort()).toEqual([created!.memoryId!, 'mem_w'].sort())
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_r', op: created!.receiptOp! }))
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_d', op: refined!.receiptOp! }))
    expect(await activeIds(e)).toEqual(['mem_w'])
    expect((await e.store.get('mem_w', { workspacePath: WS }))!).toMatchObject({ content: memory.content, summary: memory.summary })
  })

  it('补证稿、补回稿带改后稿：这一份回 failed、什么都不写；同一条命令里别的份照常', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('c1', { kind: 'corroborate', memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) }), draftItem('d1')])
    await dreamsBatchWithProposal(e, 'pd_v', memory, { kind: 'recovered', summary: '过去的一版', factTime: '2024-03', anchor: { sessionId: 's1', eventRange: [1, 1], sourceMode: 'user-explicit', at: NOW - 1000 }, expect: undefined })
    const before = (await e.store.get('mem_w', { workspacePath: WS }))!
    const out = ok(await e.run({
      cmd: 'review-drafts', action: 'adopt', items: [
        { decisionId: 'pd_r', itemId: 'c1', revised: { content: '不该写' } },
        { decisionId: 'pd_v', itemId: 'pd_v:drill:1', source: 'drill', revised: { content: '不该写' } },
        { decisionId: 'pd_r', itemId: 'd1', revised: { content: '改后的正文' } },
      ],
    })).reviewDrafts!
    expect(out.map(r => r.outcome)).toEqual(['failed', 'failed', 'adopted'])
    expect((await e.store.get('mem_w', { workspacePath: WS }))!).toEqual(before)
    const { runs } = await report(e)
    expect(runs.find(r => r.entryId === 'pd_r')!.review!.items.map(i => i.draftState)).toEqual(['open', 'adopted'])
    expect(runs.find(r => r.entryId === 'pd_v')!.drill!.proposals[0]!.state).toBe('open')
  })
})

describe('dreams-report', () => {
  it('直接做了的逐项列出、带名称和能撤；按 op 单撤之后这一项不再列出', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    const [run] = (await report(e)).runs
    expect(run).toMatchObject({ entryId: 'pd_run', scope: W, state: 'finished', names: { mem_w: '包管理' } })
    expect(run!.changes).toEqual([expect.objectContaining({ memoryId: 'mem_w', kind: 'edit', isUndoable: true })])
    await markAdopted(e.decisions, 'pd_run', [run!.changes[0]!.op])
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: run!.changes[0]!.op }))
    // 原来条目随之移出、运行不再列出；采纳稿带着报告，条目留着，这一项不再列在直接做了的里
    expect((await report(e)).runs.map(r => [r.entryId, r.changes])).toEqual([['pd_run', []]])
  })

  it('改前快照过了保留期：这一项不能撤，原因 expired', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    const snapshotId = (await e.decisions.listSettled())[0]!.changes![0]!.snapshotId!
    await e.snapshots.sweep(NOW + 365 * 86_400_000)
    expect(await e.snapshots.get(snapshotId)).toBeUndefined()
    expect((await report(e)).runs[0]!.changes[0]).toMatchObject({ isUndoable: false, blockReason: 'expired' })
  })

  it('只有回看补记报告的条目：列出会话（带标题）和稿，稿能采纳；旧版整批撤销标过后标已撤销、稿不能再采纳', async () => {
    const e = env({ withDreams: true, workspacePath: WS, sessionTitles: { s1: '重构 runner' } })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    const before = (await report(e)).runs[0]!
    expect(before.changes).toEqual([])
    expect(before.review?.sessions).toEqual([{ sessionId: 's1', title: '重构 runner', state: 'reviewed', throughSeq: 3 }])
    expect(before.review?.items[0]).toMatchObject({ id: 'd1', isAdoptable: true, draft: { name: '稿 d1', adopt: { kind: 'create' } } })
    // 旧版整批撤销执行过就标上 batchUndoneAt；现在撤销不再标，旧数据还带着
    await e.store.writeSection(() => e.decisions.markBatchUndone('pd_r', NOW))
    const after = (await report(e)).runs[0]!
    expect(after).toMatchObject({ state: 'undone', undoneAt: expect.any(Number) })
    expect(after.review?.items[0]?.isAdoptable).toBe(false)
  })

  it('采纳后又单撤：这一项标已撤', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    const [adopted] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_r', itemId: 'd1' }] })).reviewDrafts!
    expect((await report(e)).runs[0]!.review?.items[0]).toMatchObject({ draftState: 'adopted', isAdoptable: false })
    expect((await report(e)).runs[0]!.review?.items[0]?.isUndone).toBeUndefined()
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_r', op: adopted!.receiptOp! }))
    expect((await report(e)).runs[0]!.review?.items[0]?.isUndone).toBe(true)
  })

  it('正在跑的条目：state running；名称找不到时 names 里没有它', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.dreams!.begin(W, 'pd_live', NOW)
    await dreamsBatchWithDrafts(e, 'pd_live', [{ ...draftItem('d1'), memoryId: 'mem_gone' }])
    const held = await e.checkups.claim([W])
    const run = (await report(e)).runs[0]!
    expect(run.state).toBe('running')
    expect(run.names).toEqual({})
    if ('claims' in held) for (const c of held.claims) await c.release()
    expect((await report(e)).runs[0]!.state).toBe('partial')
  })

  it('运行写下了停止、之后范围被体检占着：不说成正在运行', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.dreams!.begin(W, 'pd_stop', NOW)
    await dreamsBatchWithDrafts(e, 'pd_stop', [draftItem('d1')])
    await e.dreams!.stop(W, 'pd_stop', { stoppedAt: NOW + 10, reason: 'failed', entryIds: ['pd_stop'] }, { runId: 'pd_stop', entryId: 'pd_stop', kind: 'failed', by: 'manual', endedAt: NOW + 10, usageTokens: 0, steps: [] })
    const held = await e.checkups.claim([W])
    expect((await report(e)).runs[0]).toMatchObject({ state: 'partial', stopReason: 'failed' })
    if ('claims' in held) for (const c of held.claims) await c.release()
  })

  describe('最近一次运行跳过的', () => {
    const items = [{ step: 'session-review', kind: 'review', target: 's1', reason: 'unknown-type' }]
    const counts = [{ step: 'session-review', reason: 'unknown-type', n: 2 }, { step: 'tidy-memories', reason: 'basis-changed', n: 1 }]
    const stopWith = async (e: ReturnType<typeof env>, id: string, skipped: Record<string, unknown>) => {
      await e.dreams!.begin(W, id, NOW)
      expect(await e.dreams!.stop(W, id, { stoppedAt: NOW + 10, reason: 'failed', entryIds: [id] }, { runId: id, entryId: id, kind: 'failed', by: 'manual', endedAt: NOW + 10, usageTokens: 0, steps: [], skipped: skipped as never })).toBe(true)
    }
    /** 手改梦境记录文件里这个项目那条的跳过（模拟写坏）。 */
    async function patchSkipped(patch: Record<string, unknown>) {
      const dir = join(root, STATE_DIR, 'dreams')
      for (const name of await readdir(dir)) {
        const file = join(dir, name)
        const value = JSON.parse(await readFile(file, 'utf8')) as { id: string; lastResult?: { skipped?: object } }
        if (value.id !== WS) continue
        value.lastResult!.skipped = { ...value.lastResult!.skipped, ...patch }
        await writeFile(file, JSON.stringify(value))
      }
    }

    it('带按原因的处数：报告给这一次带上处数和按处数合计的总数（步骤没做完的不算在内），更早的运行不带', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithEdit(e, 'pd_old', memory)
      await dreamsBatchWithDrafts(e, 'pd_run', [draftItem('d1')])
      // 总数 5 里有两处是步骤没做完
      await stopWith(e, 'pd_run', { items, total: 5, counts })
      const runs = (await report(e)).runs
      expect(runs.find(r => r.entryId === 'pd_run')?.skipped).toEqual({ total: 3, counts })
      expect(runs.find(r => r.entryId === 'pd_old')).not.toHaveProperty('skipped')
    })

    it('旧版写的记录没有按原因的处数：只带总数', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await dreamsBatchWithDrafts(e, 'pd_run', [draftItem('d1')])
      await stopWith(e, 'pd_run', { items, total: 5 })
      expect((await report(e)).runs[0]?.skipped).toEqual({ total: 5 })
    })

    it('按原因的处数写坏了：只带总数', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await dreamsBatchWithDrafts(e, 'pd_run', [draftItem('d1')])
      await stopWith(e, 'pd_run', { items, total: 5, counts })
      await patchSkipped({ counts: [{ step: 'edit', reason: 'basis-changed', n: -1 }] })
      expect((await report(e)).runs[0]?.skipped).toEqual({ total: 5 })
    })

    it('跳过的只有步骤没做完（按原因的处数为空）：不带跳过', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await dreamsBatchWithDrafts(e, 'pd_run', [draftItem('d1')])
      await stopWith(e, 'pd_run', { items: [{ step: 'thin-history', kind: 'step', target: 'thin-history', reason: 'layer-incomplete' }], total: 1, counts: [] })
      expect((await report(e)).runs[0]).not.toHaveProperty('skipped')
    })
  })

  describe('条目上记着的结局', () => {
    const settle = (e: ReturnType<typeof env>, id: string, dreamsEnd: DreamsEnd) =>
      e.store.writeSection(() => e.decisions.finishChangeRun(id, { writes: [], dreamsEnd }))
    const stopFailed = (e: ReturnType<typeof env>, id: string) =>
      e.dreams!.stop(W, id, { stoppedAt: NOW + 10, reason: 'failed', entryIds: [id] }, { runId: id, entryId: id, kind: 'failed', by: 'manual', endedAt: NOW + 10, usageTokens: 0, steps: [] })

    it('中途停下：按结局写停下的原因和具体原因，记录里推出来是做完了也不改', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithEdit(e, 'pd_run', memory)
      const cause = { step: 'edit', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' }
      await settle(e, 'pd_run', { state: 'partial', at: NOW + 10, reason: 'failed', cause })
      expect((await report(e)).runs[0]).toMatchObject({ state: 'partial', stopReason: 'failed', stopCause: cause })
    })

    it('做完了：盖过记录里还挂着的没做完，不带停下的原因', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await e.dreams!.begin(W, 'pd_run', NOW)
      await dreamsBatchWithEdit(e, 'pd_run', memory)
      await stopFailed(e, 'pd_run')
      await settle(e, 'pd_run', { state: 'finished', at: NOW + 10 })
      const [run] = (await report(e)).runs
      expect(run!.state).toBe('finished')
      expect(run).not.toHaveProperty('stopReason')
      expect(run).not.toHaveProperty('stopCause')
    })

    it('中途停下、没记原因：只写中途停下', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithEdit(e, 'pd_run', memory)
      await settle(e, 'pd_run', { state: 'partial', at: NOW + 10 })
      const [run] = (await report(e)).runs
      expect(run!.state).toBe('partial')
      expect(run).not.toHaveProperty('stopReason')
    })

    it('正在跑的照旧是 running，不被条目上的结局盖掉', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await e.dreams!.begin(W, 'pd_live', NOW)
      await dreamsBatchWithDrafts(e, 'pd_live', [draftItem('d1')])
      await settle(e, 'pd_live', { state: 'partial', at: NOW, reason: 'failed' })
      const held = await e.checkups.claim([W])
      expect((await report(e)).runs[0]!.state).toBe('running')
      if ('claims' in held) for (const c of held.claims) await c.release()
    })

    it('旧版整批撤完的照旧是 undone，不被条目上的结局盖掉', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
      await settle(e, 'pd_r', { state: 'partial', at: NOW, reason: 'failed' })
      await e.store.writeSection(() => e.decisions.markBatchUndone('pd_r', NOW))
      expect((await report(e)).runs[0]).toMatchObject({ state: 'undone' })
    })

    it('读不全梦境记录时照旧是 unknown', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
      await settle(e, 'pd_r', { state: 'finished', at: NOW })
      await mkdir(join(root, STATE_DIR, 'dreams'), { recursive: true })
      await writeFile(join(root, STATE_DIR, 'dreams', 'broken.json'), '{坏的')
      expect((await report(e)).runs[0]!.state).toBe('unknown')
    })
  })

  it('直接做了的每项带改了哪些字段、改前（取自快照）和改后，没有依据时依据为空', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    const [change] = (await report(e)).runs[0]!.changes
    expect(change).toMatchObject({
      details: [{ memoryId: 'mem_w', kind: 'edit', fields: ['summary'], before: { summary: '用 pnpm' }, after: { summary: '梦境改过的摘要' } }],
      excerpts: [],
    })
  })

  it('改后各字段带状态：清空了写 empty（改前照写原值），之后又改过写 changed；改前本来没有的字段写 empty', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e, { factTime: '2025-01-01' })
    await e.decisions.addDreamsRun('pd_f', { summary: '记忆梦境整理 2 条', workspace: WS }, NOW)
    const basis = [{ memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) }]
    await applyChangeset([
      { id: 'o1', kind: 'edit', memoryId: memory.id, scopeKey: scopeKeyOf(memory), basis, patch: { factTime: null }, expect: { factTime: '2025-01-01' } },
      { id: 'o2', kind: 'set-validity', memoryId: memory.id, scopeKey: scopeKeyOf(memory), basis, patch: { validTo: NOW + 86_400_000 }, expect: { validTo: null } },
    ], { entryId: 'pd_f', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    const details = () => report(e).then(r => r.runs[0]!.changes.flatMap(c => c.details ?? []))
    const [cleared, validity] = await details()
    expect(cleared).toMatchObject({ fields: ['factTime'], before: { factTime: '2025-01-01' }, after: {}, afterStates: { factTime: 'empty' } })
    expect(validity).toMatchObject({ fields: ['validTo'], before: {}, beforeStates: { validTo: 'empty' } })
    expect(validity!.after.validTo).toBeDefined()
    expect(validity!.afterStates).toBeUndefined()
    // 之后有人又改了有效期：只有它写 changed，清空的那项仍是 empty
    const now = (await e.store.get('mem_w', { workspacePath: WS }))!
    await e.store.put({ ...now, validTo: NOW + 2 * 86_400_000 })
    const [cleared2, validity2] = await details()
    expect(cleared2).toMatchObject({ afterStates: { factTime: 'empty' } })
    expect(validity2).toMatchObject({ after: {}, afterStates: { validTo: 'changed' } })
  })

  it('当前记录读不到（文件坏了）：改后写 unreadable，不说之后又改过', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    const file = (await e.store.readRaw(W)).records.find(l => l.record.id === 'mem_w')!.filePath
    await writeFile(file, '---\nid: [坏\n---\n')
    const [detail] = (await report(e)).runs[0]!.changes[0]!.details!
    expect(detail).toMatchObject({ before: { summary: '用 pnpm' }, after: {}, afterStates: { summary: 'unreadable' } })
  })

  it('矛盾处理组的改前快照过了保留期：这一组不能撤，原因 expired；和普通改动一样判', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await e.decisions.addDreamsRun('pd_g', { summary: '记忆梦境整理 1 条', workspace: WS }, NOW)
    await applyChangeset([{
      id: 'o1', kind: 'edit', group: 'g1', memoryId: memory.id, scopeKey: scopeKeyOf(memory),
      basis: [{ memoryId: memory.id, scopeKey: scopeKeyOf(memory), fingerprint: scanFingerprint(memory) }],
      patch: { summary: '新说法' }, expect: { summary: memory.summary },
    }], { entryId: 'pd_g', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    await e.decisions.appendDreamsResult('pd_g', { group: 'g1', fromKind: 'conflict', change: 'correct', newer: 'mem_w', older: 'mem_w', reason: '更正', excerpts: [], at: NOW })
    const op = (await e.decisions.listSettled())[0]!.changes![0]!.op
    expect((await report(e)).runs[0]!.results[0]).toMatchObject({ op, ops: [op], isUndoable: true })
    await e.snapshots.sweep(NOW + 365 * 86_400_000)
    expect((await report(e)).runs[0]!.results[0]).toMatchObject({ op, isUndoable: false, blockReason: 'expired' })
  })

  it('矛盾处理结果带出处上限的时刻：报告照带 olderBoundAt；只有整句说明的旧结果照带整句', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    await e.decisions.addDreamsRun('pd_b', { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
    const result = { fromKind: 'conflict' as const, change: 'state-change' as const, newer: 'mem_w', older: 'mem_w', reason: '更晚的说法', excerpts: [], at: NOW }
    await e.decisions.appendDreamsResult('pd_b', { ...result, group: 'g1', olderBoundAt: 1_700_000_000_000, olderBoundNote: '没填事实时间，出处显示最晚2023-11-15已经说过' })
    await e.decisions.appendDreamsResult('pd_b', { ...result, group: 'g2', olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' })
    const [bounded, legacy] = (await report(e)).runs[0]!.results
    expect(bounded).toMatchObject({ group: 'g1', olderBoundAt: 1_700_000_000_000 })
    expect(legacy).toMatchObject({ group: 'g2', olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' })
    expect(legacy).not.toHaveProperty('olderBoundAt')
  })

  it('纠正一对矛盾：结果组的 details 只有旧条一项（edit，带改前改后），targets 只有旧条；旧条之后被手改，单撤挡在旧条上', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const [newer, older] = await seedConflict(e)
    await resolveConflict(e, 'pd_c', 'correct', newer, older)
    const [result] = (await report(e)).runs[0]!.results
    expect(result!.details).toEqual([{ memoryId: 'mem_old', kind: 'edit', fields: ['content'], before: { content: '团队用 npm' }, after: { content: '团队统一用 pnpm 9' } }])
    expect(result!.targets).toEqual(['mem_old'])
    await e.store.update((await e.store.get('mem_old', { workspacePath: WS }))!, r => ({ ...r, content: '用户之后又改过' }))
    await markAdopted(e.decisions, 'pd_c', [result!.op!])
    const out = err(await e.run({ cmd: 'undo', decisionId: 'pd_c', op: result!.op! }))
    expect(out).toMatchObject({ code: 'stale', undoBlock: { op: result!.op, memoryId: 'mem_old' } })
  })

  it('并成历史版本：details 只有旧条一项（forget，改后为空），targets 只有旧条；组撤完后没有 details，旧版记下撤过的项时 targets 仍是旧条，也不另列成撤过的项', async () => {
    let table!: PendingTable
    const e = env({ withDreams: true, workspacePath: WS, wrapPending: (t) => { table = t; return t } })
    const [newer, older] = await seedConflict(e)
    await resolveConflict(e, 'pd_v', 'state-change', newer, older)
    // 同一次运行另改了一条：单撤这一组后条目还在
    const other = await seedWorkspace(e)
    await applyChangeset([{
      id: 'o1', kind: 'edit', memoryId: other.id, scopeKey: scopeKeyOf(other), basis: [basisOf(other)], patch: { summary: '梦境改过的摘要' }, expect: { summary: other.summary },
    }], { entryId: 'pd_v', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    const [result] = (await report(e)).runs[0]!.results
    expect(result!.details).toEqual([expect.objectContaining({ memoryId: 'mem_old', kind: 'forget', fields: [], after: {} })])
    expect(result!.targets).toEqual(['mem_old'])
    const group = (await e.decisions.listSettled()).find(d => d.id === 'pd_v')!.changes!.filter(c => c.group === result!.group)
    await markAdopted(e.decisions, 'pd_v', [result!.op!])
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_v', op: result!.op! }))
    // 现在的撤销不在条目上记撤过的回执：组撤完后 targets 无从取
    expect((await report(e)).runs[0]!.results[0]).not.toHaveProperty('targets')
    // 旧版撤销记下的撤过的回执（旧数据还带着）：报告靠它给组撤完之后的 targets
    const left = (await e.decisions.listSettled()).find(d => d.id === 'pd_v')!
    await table.put('pd_v', { ...left, undoneChanges: group.map(({ id, op, memoryId, scopeKey, kind, group: g }) => ({ id, op, memoryId, scopeKey, kind, ...(g !== undefined ? { group: g } : {}), at: NOW })) })
    const after = (await report(e)).runs[0]!.results[0]
    expect(after).toMatchObject({ group: result!.group, change: 'state-change' })
    expect(after).not.toHaveProperty('op')
    expect(after).not.toHaveProperty('details')
    expect(after!.targets).toEqual(['mem_old'])
    expect((await report(e)).runs[0]!.undoneChanges).toBeUndefined()
  })

  it('合并组被并进去的那条之后被恢复了：单撤挡在那一条上，不是保留的那条', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const [keeper, member] = await seedConflict(e)
    await e.decisions.addDreamsRun('pd_m', { summary: '记忆梦境整理 2 条', workspace: WS }, NOW)
    const ops = mergePlan({ group: 'g_m', keeper, merged: [member], fused: { content: '团队用 pnpm 9，以前用 npm' } })
    await applyChangeset(ops, { entryId: 'pd_m', by: 'dreams', at: NOW, isSecretChecked: false }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, log: quiet })
    const { deletedAt: _d, mergedInto: _m, ...merged } = (await e.store.readRaw(W, { includeArchive: true })).records.find(l => l.record.id === 'mem_old')!.record
    await e.store.put({ ...merged, status: 'active' })
    // 这一行按保留的那条列，单撤的提示要靠 undoBlock 才点名得对
    const [row] = (await report(e)).runs[0]!.changes
    expect(row).toMatchObject({ memoryId: 'mem_new', group: 'g_m' })
    await markAdopted(e.decisions, 'pd_m', [row!.op])
    const out = err(await e.run({ cmd: 'undo', decisionId: 'pd_m', op: row!.op }))
    expect(out).toMatchObject({ code: 'stale', undoBlock: { memoryId: 'mem_old' } })
  })

  it('只补回历史版本：下钻逐项带回执 op 能撤；回执拿掉之后写已撤', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await seedWorkspace(e)
    await e.decisions.addDreamsRun('pd_v', { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
    await e.decisions.appendRecoveredVersion('pd_v', { op: 'op_v1', memoryId: 'mem_w', scopeKey: WS, versionId: 'v1', at: NOW })
    await e.decisions.recordDrillReport('pd_v', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], proposals: [],
      filled: [{ memoryId: 'mem_w', gap: 'history', kind: 'recovered', opId: 'op_v1', excerpts: [{ sessionId: 's1', seq: 2, speaker: 'user', text: '以前用 npm' }] }],
    })
    const run = (await report(e)).runs[0]!
    expect(run.drill!.filled[0]).toMatchObject({ memoryId: 'mem_w', gap: 'history', kind: 'recovered', receiptOp: 'op_v1', excerpts: [{ text: '以前用 npm' }] })
    expect(run.drill!.filled[0]!.isUndone).toBeUndefined()
    await e.decisions.dropRecoveredVersion('pd_v', 'op_v1')
    expect((await report(e)).runs[0]!.drill!.filled[0]).toMatchObject({ isUndone: true })
  })

  it('下钻稿：带 id、状态、摘要、理由、目标现在的正文，能不能采纳；采纳后带回执 op，撤掉之后写已撤', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    const [p] = (await report(e)).runs[0]!.drill!.proposals
    expect(p).toMatchObject({ id: 'pd_d:drill:1', memoryId: 'mem_w', kind: 'refine', state: 'open', isAdoptable: true, reason: '对话里说过', original: memory.content, type: memory.type })
    const [out] = ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }] })).reviewDrafts!
    const adopted = (await report(e)).runs[0]!.drill!.proposals[0]!
    expect(adopted).toMatchObject({ state: 'adopted', receiptOp: out!.receiptOp, isAdoptable: false })
    expect(adopted.isUndone).toBeUndefined()
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_d', op: out!.receiptOp! }))
    expect((await report(e)).runs[0]!.drill!.proposals[0]).toMatchObject({ state: 'adopted', isUndone: true })
  })

  it('只有下钻稿的运行整次撤销过（没撤干净、条目留着）：标已撤销，稿不能再采纳', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    await e.decisions.markBatchUndone('pd_d', NOW + 5)
    const run = (await report(e)).runs[0]!
    expect(run).toMatchObject({ state: 'undone', undoneAt: NOW + 5 })
    expect(run.drill!.proposals[0]).toMatchObject({ state: 'open', isAdoptable: false })
  })

  it('整次撤销执行过、还剩回执（没撤完）：不标已撤销，标没撤完；剩下的改动照列能撤、能单撤，稿不能再采纳', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    await e.decisions.recordDrillReport('pd_run', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
      proposals: [{ id: 'pd_run:drill:1', state: 'open', memoryId: memory.id, gap: 'missing-basis', kind: 'refine', content: '项目用 pnpm。', excerpts: [], basis: basisOf(memory), expect: { content: memory.content } }],
    })
    await e.decisions.markBatchUndone('pd_run', NOW + 5)
    const run = (await report(e)).runs[0]!
    expect(run).toMatchObject({ state: 'finished', undoneAt: NOW + 5, isUndoIncomplete: true })
    expect(run.changes).toEqual([expect.objectContaining({ memoryId: 'mem_w', kind: 'edit', isUndoable: true })])
    expect(run.drill!.proposals[0]).toMatchObject({ state: 'open', isAdoptable: false })
    await markAdopted(e.decisions, 'pd_run', [run.changes[0]!.op])
    ok(await e.run({ cmd: 'undo', decisionId: 'pd_run', op: run.changes[0]!.op }))
    const after = (await report(e)).runs[0]!
    expect(after).toMatchObject({ state: 'undone', undoneAt: NOW + 5 })
    expect(after.isUndoIncomplete).toBeUndefined()
  })

  it('上一个发布版写的下钻稿（没有 id）：照列内容，不能采纳', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await e.decisions.addDreamsRun('pd_old', { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
    await e.decisions.recordDrillReport('pd_old', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
      proposals: [{ memoryId: memory.id, gap: 'missing-basis', kind: 'refine', content: '旧稿', excerpts: [] }],
    })
    const [p] = (await report(e)).runs[0]!.drill!.proposals
    expect(p).toMatchObject({ content: '旧稿', isAdoptable: false })
    expect(p!.id).toBeUndefined()
  })

  it('整理主题：按确认过的回执取主题名（改名取新名，只说页面的按前面的回执认），列进 indexTopics；有认不出名字的不给', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.decisions.addDreamsRun('pd_i', { summary: '记忆梦境整理 0 条', workspace: WS }, NOW)
    const plans = [
      { kind: 'assign', page: 'p1.md', name: '构建', isNew: true, moved: [] },
      { kind: 'merge', page: 'p2.md', name: '测试', moved: [], sources: [], aboutBefore: '', aliasesBefore: [] },
      { kind: 'rename', page: 'p1.md', from: '构建', to: '构建与发布', aboutBefore: '', aliasesBefore: [] },
      { kind: 'describe', page: 'p2.md', about: '跑测试', before: '' },
      { kind: 'order-topics', order: [], before: [] },
    ] satisfies IndexPlan[]
    for (const [i, plan] of plans.entries()) {
      await e.decisions.appendIndexReceipt('pd_i', { op: `op_i${i}`, plan })
      await e.decisions.confirmIndexReceipt('pd_i', `op_i${i}`)
    }
    // 没确认的回执不算
    await e.decisions.appendIndexReceipt('pd_i', { op: 'op_x', plan: { kind: 'assign', page: 'p9.md', name: '没做成', isNew: true, moved: [] } })
    const run = (await report(e)).runs[0]!
    expect(run.indexOps).toBe(5)
    expect(run.indexTopics).toEqual(['构建与发布', '测试'])
    await e.decisions.appendIndexReceipt('pd_i', { op: 'op_m', plan: { kind: 'order-members', page: 'p7.md', order: [], before: [] } })
    await e.decisions.confirmIndexReceipt('pd_i', 'op_m')
    const unnamed = (await report(e)).runs[0]!
    expect(unnamed.indexOps).toBe(6)
    expect(unnamed.indexTopics).toBeUndefined()
  })

  it('补出处的目标是全局记忆、项目里有同 id 的副本：稿上带全局范围和全局那条的名字', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await e.store.create(record({ id: 'mem_same', name: '全局那条', summary: '提交信息用英文', content: '提交信息用英文。' }))
    const global = (await e.store.get('mem_same', {}))!
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1', { kind: 'corroborate', memoryId: global.id, scopeKey: scopeKeyOf(global), fingerprint: scanFingerprint(global) })])
    expect((await report(e)).runs[0]!.review!.items[0]!.draft!.adopt).toEqual({ kind: 'corroborate', memoryId: 'mem_same', scope: GLOBAL, name: '全局那条' })
    await e.store.create(record({ id: 'mem_same', name: '项目副本', scope: 'workspace', workspacePath: WS }))
    const [run] = (await report(e)).runs
    expect(run!.review!.items[0]!.draft!.adopt).toMatchObject({ scope: GLOBAL, name: '全局那条' })
  })

  it('全部：列各范围的批次，按时间倒序；只看一个范围时不列别的范围', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_old', [draftItem('d1')])
    e.clock.now = NOW + 1000
    await e.decisions.addDreamsRun('pd_new', { summary: '全局', workspace: 'global' }, NOW + 1000)
    await e.decisions.appendReviewReport('pd_new', { sessions: [], items: [] })
    expect((await report(e, { kind: 'all' })).runs.map(r => r.entryId)).toEqual(['pd_new', 'pd_old'])
    expect((await report(e, W)).runs.map(r => r.entryId)).toEqual(['pd_old'])
  })

  it('账本有条目读不出：读到的照列，isComplete 为假', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('d1')])
    const dir = join(root, STATE_DIR, 'pending')
    await writeFile(join(dir, 'broken.json'), '{坏的')
    const r = await report(e)
    expect(r.isComplete).toBe(false)
    expect(r.runs.map(x => x.entryId)).toEqual(['pd_r'])
  })

  it('子 agent 会话也能读，体检关着也能读', async () => {
    const e = env({ withDreams: true, workspacePath: WS, delegationDepth: 1, governanceEnabled: false })
    expect(ok(await e.run({ cmd: 'dreams-report', scope: { kind: 'all' } })).dreamsReport).toEqual({ status: 'ready', isComplete: true, runs: [], retentionMs: RETENTION_MS })
  })
})

describe('待处理视图不再带按范围的稿数', () => {
  it('稿以卡的形式列在待处理里，视图里没有另外的 dreamsDrafts 计数', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1')])
    ok(await e.run({ cmd: 'refresh-views' }))
    const raw = await e.readView('pending') as Record<string, unknown>
    expect(raw).not.toHaveProperty('dreamsDrafts')
    expect(pendingViewSchema.parse(raw).items.filter(i => i.kind === 'dreams-draft')).toHaveLength(1)
  })
})

describe('撤销被挡', () => {
  it('整批请求回参数不合法；按 op 撤时结果里的 undoBlock 指到挡住的那一项；都什么都没动', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithEdit(e, 'pd_run', memory)
    const op = (await e.decisions.listSettled())[0]!.changes![0]!.op
    await markAdopted(e.decisions, 'pd_run', [op])
    await e.store.update((await e.store.get('mem_w', { workspacePath: WS }))!, r => ({ ...r, summary: '用户之后又改过' }))
    const entry = (await e.decisions.listSettled())[0]
    expect(err(await e.run({ cmd: 'undo', decisionId: 'pd_run' })).code).toBe('invalid-args')
    const out = err(await e.run({ cmd: 'undo', decisionId: 'pd_run', op }))
    expect(out).toMatchObject({ code: 'stale', undoBlock: { op, memoryId: 'mem_w', reason: 'changed' } })
    expect((await e.store.get('mem_w', { workspacePath: WS }))!.summary).toBe('用户之后又改过')
    expect((await e.decisions.listSettled())[0]).toEqual(entry)
  })
})

describe('待处理视图里的梦境稿卡', () => {
  type DraftCard = Extract<PendingItem, { kind: 'dreams-draft' }>
  const draftCards = async (e: ReturnType<typeof env>): Promise<DraftCard[]> =>
    pendingViewSchema.parse(await e.readView('pending')).items.filter((i): i is DraftCard => i.kind === 'dreams-draft')
  const recoveredOf = { kind: 'recovered', summary: '过去的一版', factTime: '2024-03', anchor: { sessionId: 's1', eventRange: [1, 1], sourceMode: 'user-explicit', at: NOW - 1000 }, expect: undefined }
  const corroborateOf = (m: MemoryRecord) => ({ kind: 'corroborate' as const, memoryId: m.id, scopeKey: scopeKeyOf(m), fingerprint: scanFingerprint(m) })
  async function seedGlobal(e: ReturnType<typeof env>) {
    await e.store.create(record({ id: 'mem_g', name: '全局规范', summary: '提交信息用英文', content: '提交信息一律用英文。' }))
    return (await e.store.get('mem_g', {}))!
  }

  it('四种稿各出一张卡：种类、稿的引用（带来源）、正文、目标原文、依据节选、运行和对话的时刻', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('c1'), draftItem('k1', corroborateOf(memory))])
    await dreamsBatchWithProposal(e, 'pd_d', memory)
    await dreamsBatchWithProposal(e, 'pd_v', memory, recoveredOf)
    ok(await e.run({ cmd: 'refresh-views' }))
    const cards = await draftCards(e)
    const of = (kind: string) => cards.find(c => c.draftKind === kind)
    expect(cards.map(c => c.draftKind).sort()).toEqual(['corroborate', 'create', 'recovered', 'refine'])
    expect(of('create')).toMatchObject({
      level: 'advice', ref: { decisionId: 'pd_r', itemId: 'c1', source: 'review' }, name: '稿 c1', type: 'preference', summary: '提交信息用英文',
      content: '用户希望提交信息用英文写。', provenance: 'inferred', runAt: NOW, conversationAt: NOW, scopes: [W], excerpts: [{ speaker: 'user', text: '以后提交信息用英文' }],
    })
    expect(of('create')!.target).toBeUndefined()
    expect(of('corroborate')).toMatchObject({ ref: { itemId: 'k1', source: 'review' }, target: { memoryId: 'mem_w', scope: W, name: '包管理', original: '项目用 pnpm。' }, scopes: [W] })
    expect(of('refine')).toMatchObject({
      ref: { decisionId: 'pd_d', itemId: 'pd_d:drill:1', source: 'drill' }, name: '包管理', content: '项目用 pnpm。依据：CI 装得快。', reason: '对话里说过',
      runAt: NOW, scopes: [W], target: { memoryId: 'mem_w', scope: W, name: '包管理', original: '项目用 pnpm。', type: memory.type },
    })
    expect(of('refine')!.conversationAt).toBeUndefined()
    expect(of('recovered')).toMatchObject({ ref: { decisionId: 'pd_v', source: 'drill' }, summary: '过去的一版', target: { original: '项目用 pnpm。' } })
  })

  it('依据消息没记时刻的回看补记稿不带对话时刻；几条消息取最晚的那一刻', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const bare = draftItem('b1')
    const spread = draftItem('s1')
    await dreamsBatchWithDrafts(e, 'pd_r', [
      { ...bare, draft: { ...bare.draft!, evidence: [{ seq: 1 }] } },
      { ...spread, draft: { ...spread.draft!, evidence: [{ seq: 1, at: NOW - 5000 }, { seq: 2, at: NOW - 1000 }, { seq: 3 }] } },
    ])
    ok(await e.run({ cmd: 'refresh-views' }))
    const cards = await draftCards(e)
    expect(cards.find(c => c.ref.itemId === 'b1')!.conversationAt).toBeUndefined()
    expect(cards.find(c => c.ref.itemId === 's1')!.conversationAt).toBe(NOW - 1000)
  })

  it('不能处理的稿不出卡：处理过的、所在运行整次撤销过的、上一版写的没有 id 的下钻稿', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [{ ...draftItem('done'), draftState: 'dismissed' }, draftItem('ok1')])
    await dreamsBatchWithDrafts(e, 'pd_u', [draftItem('u1')])
    await e.decisions.markBatchUndone('pd_u', NOW + 5)
    await dreamsBatchWithProposal(e, 'pd_old', memory, { id: undefined, state: undefined })
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await draftCards(e)).map(c => c.ref)).toEqual([{ decisionId: 'pd_r', itemId: 'ok1', source: 'review' }])
  })

  it('稿同时归运行所在的范围和目标所在的范围：给全局记忆补出处、细化全局记忆的稿两个范围都有', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const global = await seedGlobal(e)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('k1', corroborateOf(global))])
    await dreamsBatchWithProposal(e, 'pd_d', global)
    ok(await e.run({ cmd: 'refresh-views' }))
    const cards = await draftCards(e)
    expect(cards.map(c => pendingItemScopes(c))).toEqual([[W, GLOBAL], [W, GLOBAL]])
    expect(cards.find(c => c.draftKind === 'corroborate')!.target).toMatchObject({ memoryId: 'mem_g', scope: GLOBAL, name: '全局规范', original: '提交信息一律用英文。' })
    expect(cards.find(c => c.draftKind === 'refine')!.target).toMatchObject({ scope: GLOBAL, original: '提交信息一律用英文。' })
  })

  it('运行报告和待处理用同一套展开：目标是全局记忆的下钻稿，报告里也带它现在的原文', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const global = await seedGlobal(e)
    await dreamsBatchWithProposal(e, 'pd_d', global)
    expect((await report(e)).runs[0]!.drill!.proposals[0]).toMatchObject({ original: '提交信息一律用英文。', type: global.type, isAdoptable: true })
  })

  it('稿的文字出视图前遮盖，和运行报告里是同一份', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const item = draftItem('s1')
    await dreamsBatchWithDrafts(e, 'pd_s', [{ ...item, draft: { ...item.draft!, content: `令牌是 ${FAKE_SECRET.github}` } }])
    ok(await e.run({ cmd: 'refresh-views' }))
    const [card] = await draftCards(e)
    expect(JSON.stringify(card)).not.toContain(FAKE_SECRET.github)
    expect(card!.content).toBe((await report(e)).runs[0]!.review!.items[0]!.draft!.content)
  })

  describe('下钻稿的目标在不在', () => {
    it('目标那条的文件读不出：不算不在，只是没有名字和原文', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithProposal(e, 'pd_d', memory)
      const dir = join(root, workspaceDirName(WS))
      const [file] = (await readdir(dir)).filter(f => f.endsWith('.md'))
      await writeFile(join(dir, file!), '---\nname: [\n---\n正文\n')
      ok(await e.run({ cmd: 'refresh-views' }))
      const [card] = await draftCards(e)
      expect(card!.target).toEqual({ memoryId: 'mem_w', scope: W })
      expect(card!.name).toBeUndefined()
    })

    it('目标那条已进最近删除：算不在了', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithProposal(e, 'pd_d', memory)
      await e.store.softDelete(memory)
      ok(await e.run({ cmd: 'refresh-views' }))
      const [card] = await draftCards(e)
      expect(card!.target).toMatchObject({ memoryId: 'mem_w', scope: W, isGone: true })
    })

    it('目标所在的范围读全了也找不到它：算不在了', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      await seedWorkspace(e)
      const missing = record({ id: 'mem_x', name: '早没了', content: '已经没有这条。', scope: 'workspace', workspacePath: WS })
      await dreamsBatchWithProposal(e, 'pd_d', missing)
      ok(await e.run({ cmd: 'refresh-views' }))
      const [card] = await draftCards(e)
      expect(card!.target).toEqual({ memoryId: 'mem_x', scope: W, isGone: true })
    })

    it('目标在、还是当前的：不带不在的标记', async () => {
      const e = env({ withDreams: true, workspacePath: WS })
      const memory = await seedWorkspace(e)
      await dreamsBatchWithProposal(e, 'pd_d', memory)
      ok(await e.run({ cmd: 'refresh-views' }))
      const [card] = await draftCards(e)
      expect(card!.target!.isGone).toBeUndefined()
    })
  })

  it('账本里下钻稿的正文带着密钥（旧数据或漏网）：视图里出来是打码的', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithProposal(e, 'pd_k', memory, { content: `项目用 pnpm。令牌是 ${FAKE_SECRET.github}` })
    ok(await e.run({ cmd: 'refresh-views' }))
    const [card] = await draftCards(e)
    expect(card!.content).toContain('项目用 pnpm。')
    expect(card!.content).not.toContain(FAKE_SECRET.github)
  })

  it('梦境稿排在所有卡种的最后', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const [a, b] = await seedConflict(e)
    await e.decisions.upsert({ memoryIds: [a.id, b.id], workspaces: [WS, WS], summary: '矛盾', fingerprint: 'h' }, NOW)
    await dreamsBatchWithDrafts(e, 'pd_r', [draftItem('c1')])
    ok(await e.run({ cmd: 'refresh-views' }))
    const kinds = pendingViewSchema.parse(await e.readView('pending')).items.map(i => i.kind)
    expect(kinds.at(-1)).toBe('dreams-draft')
    expect(kinds.indexOf('conflict-horizontal')).toBeLessThan(kinds.indexOf('dreams-draft'))
  })

  it('同一批里回看补记的稿和下钻稿 id 相同也是两张卡；采纳一份后另一份还在，只少一张', async () => {
    const e = env({ withDreams: true, workspacePath: WS })
    const memory = await seedWorkspace(e)
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('x')])
    await e.decisions.recordDrillReport('pd_a', {
      drills: 1, archivedSessionsRead: 0, unreadable: [], filled: [],
      proposals: [{ id: 'x', state: 'open', memoryId: memory.id, gap: 'missing-basis', kind: 'refine', content: '项目用 pnpm 9。', excerpts: [], basis: basisOf(memory), expect: { content: memory.content } }],
    })
    ok(await e.run({ cmd: 'refresh-views' }))
    const cards = await draftCards(e)
    expect(cards).toHaveLength(2)
    expect(new Set(cards.map(pendingItemKey)).size).toBe(2)
    ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_a', itemId: 'x' }] }))
    expect((await draftCards(e)).map(c => c.ref)).toEqual([{ decisionId: 'pd_a', itemId: 'x', source: 'drill' }])
  })

  it('稿被采纳、忽略后卡跟着消失；梦境运行完新交来的稿跟着出现', async () => {
    let e!: ReturnType<typeof env>
    const r = runnerOf([async () => { await dreamsBatchWithDrafts(e, 'pd_b', [draftItem('b1')]); return result('completed', { runId: 'pd_b', entryId: 'pd_b' }) }])
    e = env({ withDreams: true, workspacePath: WS, dreamsRunner: () => r.runner })
    await dreamsBatchWithDrafts(e, 'pd_a', [draftItem('a1'), draftItem('a2')])
    ok(await e.run({ cmd: 'refresh-views' }))
    expect((await draftCards(e)).map(c => c.ref.itemId)).toEqual(['a1', 'a2'])
    ok(await e.run({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_a', itemId: 'a1' }] }))
    expect((await draftCards(e)).map(c => c.ref.itemId)).toEqual(['a2'])
    ok(await e.run({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_a', itemId: 'a2' }] }))
    expect(await draftCards(e)).toEqual([])
    ok(await e.run({ cmd: 'run-dreams', scope: W }))
    expect((await draftCards(e)).map(c => c.ref.itemId)).toEqual(['b1'])
  })
})
