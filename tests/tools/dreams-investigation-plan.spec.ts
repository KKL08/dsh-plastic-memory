import { afterEach, beforeEach, expect, it } from 'vitest'
import type { DreamAgentHost, DreamAgentInput, DreamAgentResult } from '../../src/capabilities/dream-agent.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { dreamsRetryAt } from '../../src/governance/dreams-gate.ts'
import { pairBasis } from '../../src/governance/dreams-tiers.ts'
import type { ScanCacheEntry } from '../../src/governance/schema.ts'
import { readDreamsReport } from '../../src/gui/dreams-report.ts'
import { HISTORY_RETENTION_DEFAULTS } from '../../src/retention.ts'
import type { CheckupRecord } from '../../src/storage/schema.ts'
import { dreamsPlan } from '../../src/tools/dreams-plan.ts'
import { runDreams, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { DreamsScheduler } from '../../src/tools/dreams-scheduler.ts'
import { buildTypeRegistry, BUILTIN_TYPES } from '../../src/type-registry.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { noInstructions } from '../helpers/instructions.ts'
import {
  NOW, W, dropWorld, ledgerEntry, logOf, user, newWorld, quiet, reviewDeps, runDeps, sec, seed, yieldNow, type ReviewWorld,
} from '../helpers/session-review-world.ts'

type End = Extract<DreamAgentResult, { kind: 'ended' }>
let w: ReviewWorld
let now: number
let sessions: DreamAgentInput[]
let acknowledged: Array<[string, boolean]>
let refreshed: string[]
let act: (input: DreamAgentInput) => Promise<End['outcome']>
let agent: Pick<DreamAgentHost, 'run' | 'isAvailable'>
let maxDrillDowns: number
let after: number

const sourceTrail = [{ sessionId: 's1', at: sec(1), eventRange: [1, 1] as [number, number], sourceMode: 'user-explicit' as const, change: 'create' as const }]
const refine = { action: 'refine', memory: 'm1', evidence: ['e1'], source: 'stated', reason: '你补充了要求', add: '使用英文' }
const entry = (id = 'run_1') => ledgerEntry(w, id)
const record = async () => (await w.dreams.read()).records.get('/proj/a')!
const clues = (input: DreamAgentInput) => JSON.parse(input.prompt.split('<past-dialogue>\n')[1].split('\n</past-dialogue>')[0])

async function call(input: DreamAgentInput, name: string, args: object) {
  const tool = input.tools.find(t => t.name === 'dream_' + name)!
  expect(input.guard(tool.name)).toBeUndefined()
  return tool.execute(args, { signal: input.signal, concludeTurn() {} })
}

async function submit(input: DreamAgentInput, ...items: object[]) {
  const result = await call(input, 'submit', { outcome: items.length ? 'changes' : 'no-change', items, note: '核对完毕' })
  expect(JSON.parse(result).status, result).toBe('submitted')
  return 'submitted' as const
}

beforeEach(async () => {
  w = await newWorld()
  await w.dreams.setEnabled(W, true)
  now = NOW
  sessions = []
  acknowledged = []
  refreshed = []
  maxDrillDowns = 5
  after = 0
  act = async input => {
    input.onRequest(100)
    return submit(input)
  }
  agent = {
    isAvailable: () => true,
    async run(input) {
      sessions.push(input)
      const sessionId = input.runId + '-' + input.batch
      await input.onStart(sessionId)
      expect((await entry(input.runId))?.investigation?.sessions.at(-1)).toMatchObject({ sessionId, state: 'running' })
      const outcome = await act(input)
      return { kind: 'ended', sessionId, outcome, async acknowledge(pending) { acknowledged.push([sessionId, pending]) } }
    },
  }
})
afterEach(async () => { await dropWorld(w) })

function plan() {
  const { store, decisions, dreams, host, noReview, snapshots } = w
  const tiers = { tier: () => 'trust', focusTypes: () => [] }
  const resolve = { store, decisions, dreams, isRunRestored: async () => false, host, noReview, memoryRoot: w.root, ...tiers, now: () => now, log: quiet }
  const drill = { ...resolve, maxDrillDowns: () => maxDrillDowns }
  return dreamsPlan({
    tidy: { store, checkups: new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>()), maxTopics: () => 30, now: () => now, typeRecall: () => 'search' },
    merge: { store, decisions, dreams, ...tiers },
    checkup: { scan: { store, decisions, dreams, cache: new InMemoryKvTable<ScanCacheEntry>(), instructions: noInstructions,
      registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), log: quiet, now: () => now } },
    investigate: { ...drill, agent, types: () => BUILTIN_TYPES, recordsEnabled: () => false, searchEnabled: () => true,
      async requestPending() { refreshed.push((await entry('run_' + w.runSeq))!.investigation!.sessions.at(-1)!.state) } },
    drill, resolve, thin: { store, snapshots, historyRetention: () => HISTORY_RETENTION_DEFAULTS, now: () => now, log: quiet },
    review: reviewDeps(w),
  })
}

function steps(): DreamsStep[] {
  return [...plan().filter(s => ['investigate', 'drill-down', 'resolve-findings'].includes(s.name)),
    { name: 'after', needsChanges: false, async run() { after++ } }]
}

async function run() {
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: steps() })
  if (w.runErrors.length) throw w.runErrors[0]
  return result
}

async function pairs(n: number) {
  const out = []
  for (let i = 1; i <= n; i++) {
    const rows = await seed(w, [0, 1].map(j => ({ id: 'mem_' + i + '_' + j, name: '发布日' + i + j })))
    const { entry } = await w.decisions.upsert({ memoryIds: rows.map(r => r.id), workspaces: ['/proj/a', '/proj/a'], summary: '矛盾' + i }, sec(i))
    out.push({ entry, rows })
  }
  return out
}

it.each(['auto', 'manual'])('%s 入口从变动线索走到报告，封存后工具全拒，写完报告才标已读', async by => {
  await seed(w, [{ id: 'mem_x', type: 'knowledge' }])
  maxDrillDowns = 0
  w.llm.complete = async () => JSON.stringify({ operations: [], findings: [], groups: [] })
  const scheduler = new DreamsScheduler({
    run: { ...runDeps(w), plan: plan() }, store: w.store,
    board: { view: async () => ({ isComplete: true, workspaces: new Map() }), onQuiet: () => () => {} }, timeout: () => () => {},
  })
  act = async input => {
    expect(clues(input)).toMatchObject({ findings: [], gaps: [], changed: [{ memory: 'm1' }] })
    expect(input.model.model).toBe('stub')
    expect(input.timeoutMs).toBe(900_000)
    input.onRequest(100)
    await submit(input, { action: 'keep', memory: 'm1', reason: '仍然有效' })
    expect(input.tools.every(t => !!input.guard(t.name))).toBe(true)
    expect(input.onRequest(420_000)).toBe('pre-step')
    return 'submitted'
  }
  if (by === 'auto') await scheduler.recheck()
  else await scheduler.runNow(W)
  expect(w.runErrors).toEqual([])
  expect(sessions).toHaveLength(1)
  expect(refreshed).toEqual(['executed'])
  expect(acknowledged).toEqual([['run_1-1', false]])
  const report = await readDreamsReport(W, { ...w, checkups: { isInProgress: async () => false } })
  expect(report).toMatchObject({ status: 'ready', runs: [{ investigation: {
    sessions: [{ sessionId: 'run_1-1', state: 'executed', note: '核对完毕', steps: 2, usageTokens: 420100 }], kept: [{ memoryId: 'mem_x' }],
  } }] })
})

it.each(['limit', 'unsubmitted', 'user', 'rejected', 'cancelled'])('没封存就以 %s 停下，记实际用量和原因，后续照做，下钻补全和处理矛盾不执行', async reason => {
  await pairs(1)
  act = async input => {
    input.onRequest(42)
    if (reason === 'rejected') {
      for (let i = 0; i < 3; i++) {
        expect(await call(input, 'submit', {})).toContain('rejected')
        expect(input.shouldStop?.()).toBe(i === 2)
      }
      return 'limit'
    }
    if (reason === 'unsubmitted') expect(input.reminder()).toContain('提交')
    return reason as End['outcome']
  }
  const result = await run()
  expect(result.kind).toBe('completed')
  expect(result.steps[0]).toEqual({ name: 'investigate', state: 'not-run' })
  expect(after).toBe(1)
  expect(w.readCalls).toEqual([])
  expect((await record()).lastResult?.skipped?.items).toContainEqual({ step: 'investigate', kind: 'step', target: 'investigate', reason })
  expect((await entry())?.investigation).toMatchObject({ chainId: 'run_1', sessions: [{ state: 'stopped', reason, steps: 1, usageTokens: 42 }] })
  expect(refreshed).toEqual(['stopped'])
  expect((await entry())?.changes ?? []).toEqual([])
})

it.each(['AUTH', 'TRANSPORT', 'OTHER'])('模型错误 %s 保留分类，连错两次按类别退避', async hostCode => {
  await pairs(1)
  act = async input => { input.onRequest(88); return { kind: 'model-error', hostCode, message: '错误' } }
  for (let i = 1; i <= 2; i++) {
    expect((await run()).kind).toBe('failed')
    expect((await entry('run_' + i))?.investigation?.sessions).toMatchObject([{ reason: 'model-error', usageTokens: 88 }])
  }
  expect(after).toBe(2)
  expect(w.readCalls).toEqual([])
  const r = await record()
  expect(r.lastResult?.cause).toMatchObject({ kind: 'model-error', step: 'investigate', hostCode })
  expect(dreamsRetryAt(r.failure!, r.lastResult, 7)).toBe(NOW + (hostCode === 'OTHER' ? 1 : 24) * 3600000)
})

it.each(['步数', '用量', '时长', '三倍'])('%s停读时只放行提交，越线的那一步交成仍然执行', async mode => {
  await seed(w, [{ id: 'mem_x' }])
  w.config.weeklyTokenCap = 300000
  act = async input => {
    expect(input.system + input.prompt).toMatch(/300,?000/)
    const read = () => input.guard('dream_read_memory')
    expect(read()).toBeUndefined()
    if (mode === '步数') for (let i = 1; i <= 16; i++) expect(input.onRequest(1)).toBeUndefined()
    if (mode === '用量') for (let i = 1; i <= 6; i++) input.onRequest(40000)
    if (mode === '三倍') { input.onRequest(75000); expect(read()).toBeUndefined(); input.onRequest(60000) }
    if (mode === '时长') now += 720000
    expect(read()).toBe('读取已停，请整理后提交')
    expect(input.guard('dream_search_memories')).toBe(read())
    if (mode === '步数') {
      for (let i = 17; i <= 19; i++) input.onRequest(1)
      expect(input.onRequest(1)).toBe('pre-step')
    } else expect(input.onRequest(500000)).toBe('pre-step')
    return submit(input, { action: 'keep', memory: 'm1', reason: '有效' })
  }
  const result = await run()
  expect((await entry())?.investigation?.kept).toHaveLength(1)
  expect((await entry())?.investigation?.sessions[0].usageTokens).toBe(result.usageTokens)
  expect(sessions).toHaveLength(1)
})

it('最近七天只剩不到半场时不建会话，处理矛盾照跑，报告记下原因', async () => {
  const [{ entry: finding }] = await pairs(1)
  w.config.weeklyTokenCap = 199999
  expect((await run()).kind).toBe('completed')
  expect(sessions).toHaveLength(0)
  expect((await w.dreams.resolveCursor(W))?.id).toBe(finding.id)
  expect(after).toBe(1)
  expect((await entry())?.investigation).toMatchObject({ fallback: 'weekly-limit', sessions: [] })
})

it('反复让路用完这一串的额度后，七天剩余也不够，仍不改走下钻补全和处理矛盾', async () => {
  await pairs(1)
  w.config.weeklyTokenCap = 800000
  act = async input => { input.onRequest(310000); await yieldNow(w); return 'cancelled' }
  for (let i = 0; i < 2; i++) {
    expect((await run()).kind).toBe('yielded')
    w.isBusy = false
  }
  expect((await run()).steps[0]).toEqual({ name: 'investigate', state: 'not-run' })
  expect(sessions).toHaveLength(2)
  expect(await w.dreams.resolveCursor(W)).toBeUndefined()
  expect((await entry('run_3'))?.investigation).toBeUndefined()
})

it('上次开过会话后让路，续跑时只是七天剩余不够，剩下的改走下钻补全和处理矛盾', async () => {
  await pairs(1)
  w.config.weeklyTokenCap = 300000
  act = async input => { input.onRequest(150000); await yieldNow(w); return 'cancelled' }
  expect((await run()).kind).toBe('yielded')
  w.isBusy = false
  expect((await run()).kind).toBe('completed')
  expect(sessions).toHaveLength(1)
  expect(await w.dreams.resolveCursor(W)).toBeDefined()
  expect((await entry('run_2'))?.investigation).toMatchObject({ fallback: 'weekly-limit', sessions: [] })
})

it.each(['用户回来', '卸载', '丢失认领'])('%s立即取消在途会话，整次运行停下', async mode => {
  await seed(w, [{}])
  const controller = new AbortController()
  const deps = runDeps(w)
  let lost: () => void
  act = async input => {
    input.onRequest(150000)
    if (mode === '用户回来') await yieldNow(w)
    else if (mode === '卸载') controller.abort()
    else lost()
    expect(input.signal.aborted).toBe(true)
    return 'cancelled'
  }
  const result = await runDreams(W, { by: 'manual', signal: controller.signal }, { ...deps, plan: steps(),
    claimScope: (scope, onLost) => { lost = onLost; return deps.claimScope(scope, onLost) } })
  expect(w.runErrors).toEqual([])
  expect(result.kind).toBe(mode === '用户回来' ? 'yielded' : 'lost')
  expect(after).toBe(0)
  expect(result.usageTokens).toBe(150000)
  if (mode === '用户回来') expect((await entry())?.investigation?.sessions).toMatchObject([{ state: 'stopped', reason: 'cancelled', usageTokens: 150000 }])
})

it('反复让路同串累计，不够半场时不建，做完再开新串', async () => {
  await seed(w, [{}])
  act = async input => { input.onRequest(310000); await yieldNow(w); return 'cancelled' }
  for (let i = 0; i < 2; i++) {
    expect((await run()).kind).toBe('yielded')
    w.isBusy = false
  }
  expect((await run()).steps[0]).toEqual({ name: 'investigate', state: 'not-run' })
  expect(after).toBe(1)
  expect(sessions).toHaveLength(2)
  await seed(w, [{ id: 'mem_new' }])
  await run()
  expect(sessions.map(s => s.runId)).toEqual(['run_1', 'run_2', 'run_4'])
  expect((await entry('run_4'))?.investigation?.chainId).toBe('run_4')
})

it.each(['unavailable', 'session-setup', 'tool-mismatch', '旧串'])('%s 时处理矛盾照跑，这几种里只有建场失败记回退原因', async reason => {
  await pairs(1)
  if (reason === '旧串') {
    await w.dreams.begin(W, 'old', sec(1))
    const r = await record()
    await w.dreamsTable.put('/proj/a', { ...r, unfinished: { ...r.unfinished!, chainId: undefined } })
  }
  agent.isAvailable = () => reason !== 'unavailable'
  agent.run = async input => {
    sessions.push(input)
    return { kind: 'not-started', reason: reason as 'session-setup' | 'tool-mismatch' }
  }
  await run()
  const fallback = reason === 'session-setup' || reason === 'tool-mismatch'
  expect(sessions).toHaveLength(fallback ? 1 : 0)
  expect(await w.dreams.resolveCursor(W)).toBeDefined()
  if (fallback) expect((await entry())?.investigation).toMatchObject({ fallback: reason, sessions: [] })
  else expect((await entry())?.investigation).toBeUndefined()
})

it('建场时让路不改走下钻补全和处理矛盾，也不记回退', async () => {
  await pairs(1)
  agent.run = async () => { await yieldNow(w); return { kind: 'not-started', reason: 'cancelled' } }
  expect((await run()).kind).toBe('yielded')
  expect(after).toBe(0)
  expect((await entry())?.investigation).toBeUndefined()
  expect(await w.dreams.resolveCursor(W)).toBeUndefined()
})

it('没有线索时不建会话，调查算做完', async () => {
  expect((await run()).steps[0]).toEqual({ name: 'investigate', state: 'done' })
  expect(sessions).toHaveLength(0)
})

it('回退时原步骤认调查的核实依据，保留原卡记录和续读位置', async () => {
  const [{ entry: card, rows }] = await pairs(1)
  const dreamsReview = { runId: 'previous', at: sec(1), basis: pairBasis([rows[0], rows[1]], 'investigate-1'), outcome: 'change-unclear' as const }
  await w.ledgerTable.put(card.id, { ...card, dreamsReview })
  agent.isAvailable = () => false
  await run()
  expect((await w.decisions.get(card.id))?.dreamsReview).toEqual(dreamsReview)
  expect(await w.dreams.resolveCursor(W)).toBeUndefined()
})

it.each(['没有交成', '让路', '不足开场额度'])('还有没给过的矛盾，首场%s时不开第二场', async mode => {
  await pairs(4)
  act = async input => {
    input.onRequest(mode === '不足开场额度' ? 600001 : 100)
    if (mode === '没有交成') return 'unsubmitted'
    const outcome = await submit(input)
    if (mode === '让路') await yieldNow(w)
    return outcome
  }
  const result = await run()
  expect(sessions).toHaveLength(1)
  expect(result.kind).toBe(mode === '让路' ? 'yielded' : 'completed')
})

it.each(['正常', '让路', '错误'])('第二场补读前面的一对后%s，续读位置仍是首场查过的第三对', async mode => {
  const rows = await pairs(7)
  act = async input => {
    input.onRequest(20)
    await call(input, 'read_source', { memory: input.batch === 1 ? 'm5' : 'm1' })
    if (input.batch === 2) {
      if (mode === '让路') { await yieldNow(w); return 'cancelled' }
      if (mode === '错误') return { kind: 'model-error', message: '错误' }
    }
    return submit(input)
  }
  await run()
  expect(sessions.map(i => clues(i).findings.map((f: { summary: string }) => f.summary))).toEqual([
    ['矛盾1', '矛盾2', '矛盾3'], ['矛盾1', '矛盾2', '矛盾3'],
  ])
  expect(await w.dreams.resolveCursor(W)).toEqual({ id: rows[2].entry.id, firstSeenAt: sec(3) })
})

it('每次只能查一对，十次都从上次查过的后继开始，读不到也往前走并绕回', async () => {
  await pairs(10)
  act = async input => {
    input.onRequest(100)
    await call(input, 'read_source', { memory: 'm1' })
    return 'limit'
  }
  for (let i = 0; i < 11; i++) await run()
  expect(sessions.map(s => clues(s).findings[0].summary)).toEqual(Array.from({ length: 11 }, (_, i) => '矛盾' + (i % 10 + 1)))
})

it.each(['先停读', '提交时才越线', '不够半场', '只剩变动'])('首场%s，按提交那次请求前的停读状态决定是否补查缺口', async mode => {
  await seed(w, [{ id: 'mem_x', type: mode === '只剩变动' ? 'knowledge' : 'decision', sourceTrail }])
  if (mode === '只剩变动') maxDrillDowns = 0
  if (mode === '不够半场') w.config.weeklyTokenCap = 500000
  act = async input => {
    if (input.batch === 1 && mode !== '提交时才越线') input.onRequest(320000)
    input.onRequest(mode === '提交时才越线' ? 410000 : 50)
    return submit(input)
  }
  const result = await run()
  expect(sessions).toHaveLength(mode === '先停读' ? 2 : 1)
  if (mode === '先停读') expect(clues(sessions[1])).toMatchObject({ gaps: [{ memory: 'm1' }], changed: [] })
  if (mode === '不够半场') expect(result.steps[0].state).toBe('not-run')
  expect(after).toBe(1)
})

it('两场各三对，第二场留下的稿让两场都保留未读，操作号和报告按场分开', async () => {
  await pairs(7)
  await seed(w, [{ id: 'mem_extra', type: 'decision', sourceTrail }])
  act = async input => {
    input.onRequest(100)
    for (let i = 1; i <= 6; i++) await call(input, 'read_source', { memory: 'm' + i })
    if (input.batch === 1) return submit(input)
    expect(acknowledged).toEqual([])
    await call(input, 'read_memory', { memory: 'm7' })
    await call(input, 'read_source', { memory: 'm7' })
    return submit(input, { ...refine, source: 'inferred', memory: 'm7' })
  }
  await run()
  expect(sessions.map(i => clues(i).findings.map((f: { summary: string }) => f.summary))).toEqual([
    ['矛盾1', '矛盾2', '矛盾3'], ['矛盾4', '矛盾5', '矛盾6'],
  ])
  expect(acknowledged).toEqual([['run_1-1', true], ['run_1-2', true]])
  expect(refreshed).toEqual(['executed', 'executed'])
  expect((await entry())?.drillDown?.proposals).toMatchObject([{ id: 'run_1:investigate:2:1', state: 'open' }])
})

it('第二场建不成不回退，第一场记录仍在，后续步骤照做', async () => {
  await pairs(4)
  const start = agent.run
  agent.run = async input => input.batch === 1 ? start(input) : { kind: 'not-started', reason: 'session-setup' }
  const result = await run()
  expect(result.steps[0]).toEqual({ name: 'investigate', state: 'not-run' })
  expect((await entry())?.investigation?.fallback).toBeUndefined()
  expect((await entry())?.investigation?.sessions).toMatchObject([{ state: 'executed' }])
  expect(await w.dreams.resolveCursor(W)).toBeUndefined()
  expect(after).toBe(1)
})

it('会话中途退出没有用量，下次收尾旧条目并沿用串号和单场上限，报告保留旧会话入口', async () => {
  await seed(w, [{}])
  await w.dreams.begin(W, 'crash', NOW - 3000)
  await w.decisions.addDreamsRun('crash', { summary: '梦境', workspace: '/proj/a' }, NOW - 3000)
  await w.decisions.recordInvestigation('crash', { chainId: 'crash', sessions: [
    { sessionId: 'first', at: NOW - 2000, state: 'executed', usageTokens: 150000 },
    { sessionId: 'interrupted', at: NOW - 1000, state: 'running' },
  ], kept: [], rejected: [] })
  await run()
  expect(sessions).toHaveLength(1)
  expect(sessions[0].prompt).toContain('250000')
  expect((await entry())?.investigation?.chainId).toBe('crash')
  const report = await readDreamsReport(W, { ...w, checkups: { isInProgress: async () => false } })
  if (report.status !== 'ready') throw new Error('报告读不到')
  expect(report.runs.find(r => r.entryId === 'crash')).toMatchObject({
    state: 'partial', investigation: { sessions: [{ sessionId: 'first', state: 'executed' }, { sessionId: 'interrupted', state: 'stopped' }] },
  })
})

it('执行中让路，关系判断也计入本场用量，已封存的会话保留提交状态', async () => {
  const [target] = await seed(w, [{ sourceTrail, createdAt: sec(0), updatedAt: sec(0) }])
  w.llm.complete = async (_, signal, usage) => {
    usage?.(123)
    await yieldNow(w)
    expect(signal?.aborted).toBe(true)
    return '{"relations":[]}'
  }
  act = async input => {
    input.onRequest(400)
    await call(input, 'read_memory', { memory: 'm1' })
    await call(input, 'read_source', { memory: 'm1' })
    return submit(input, { memory: 'm1', source: 'stated', evidence: ['e1'], action: 'correct', change: 'correct', content: '改成英文', summary: '英文', reason: '你有新要求' })
  }
  expect(await run()).toMatchObject({ kind: 'yielded', usageTokens: 523 })
  expect((await entry())?.investigation).toMatchObject({
    sessions: [{ state: 'submitted', usageTokens: 523, steps: 1 }], rejected: [{ memoryId: target.id, reason: 'yielded' }],
  })
  expect(await w.store.get(target.id, W)).toEqual(target)
  expect(refreshed).toEqual(['submitted'])
  expect(acknowledged).toEqual([['run_1-1', true]])
})

it('读过出处后宿主抛错，仍在收尾时记下续读位置和收到的用量', async () => {
  const [{ entry: card }] = await pairs(1)
  act = async input => {
    input.onRequest(1234)
    await call(input, 'read_source', { memory: 'm1' })
    throw new Error('宿主中断')
  }
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: steps() })
  expect(result).toMatchObject({ kind: 'failed', usageTokens: 1234 })
  expect(w.runErrors).toEqual([new Error('宿主中断')])
  expect((await entry())?.investigation?.sessions).toMatchObject([{ state: 'stopped', steps: 1, usageTokens: 1234 }])
  expect(refreshed).toEqual(['stopped'])
  expect(acknowledged).toEqual([])
  expect(await w.dreams.resolveCursor(W)).toEqual({ id: card.id, firstSeenAt: sec(1) })
})

it('两场都交了计划，后面的回看补记出稿，两场都等整次运行写好后才通知', async () => {
  await pairs(4)
  const runSteps = steps()
  runSteps.push({ name: 'session-review', needsChanges: false, async run(ctx) {
    expect(acknowledged).toEqual([])
    await ctx.recordReview({ sessions: [], items: [{
      id: 'new', kind: 'inferred', action: 'handed', draftState: 'open', sessionId: 's1', excerpts: [],
      draft: { type: 'decision', name: '决定', summary: '待定', content: '每周发布', tags: [], evidence: [], range: [1, 1], adopt: { kind: 'create' } },
    }] })
  } })
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: runSteps })
  expect(w.runErrors).toEqual([])
  expect(result.kind).toBe('completed')
  expect(acknowledged).toEqual([['run_1-1', true], ['run_1-2', true]])
})

it.each(['user', 'cancelled', 'limit', 'unsubmitted'])('没查缺口就以 %s 结束，取消或耗尽额度时下次仍给出，空闲结束不再给', async reason => {
  await seed(w, [{ type: 'decision', sourceTrail }])
  act = async input => { input.onRequest(reason === 'limit' ? 400000 : 10); return reason as End['outcome'] }
  await run()
  expect(sessions).toHaveLength(1)
  act = async input => submit(input)
  await run()
  expect(sessions).toHaveLength(reason === 'unsubmitted' ? 1 : 2)
})

it('对话正文额度用完才续查，第二场只拿没轮到的缺口并重发编号', async () => {
  await seed(w, [{ id: 'mem_a', type: 'decision', sourceTrail }, { id: 'mem_b', type: 'decision', sourceTrail }])
  w.sessions.set('s1', logOf('s1', [user(1, '文'.repeat(6000), sec(1))]))
  act = async input => {
    if (input.batch === 1) {
      for (let i = 0; i < 8; i++) await call(input, 'read_source', { memory: 'm1' })
      expect(await call(input, 'read_source', { memory: 'm2' })).toContain('额度已用完')
    } else {
      expect(clues(input).gaps).toMatchObject([{ memory: 'm1' }])
      await call(input, 'read_memory', { memory: 'm1' })
      await call(input, 'read_source', { memory: 'm1' })
      return submit(input, refine)
    }
    return submit(input)
  }
  await run()
  expect(sessions).toHaveLength(2)
  expect((await entry())?.changes).toMatchObject([{ memoryId: 'mem_b', id: 'run_1:investigate:2:1' }])
})

it('额度够却未处理缺口，只开一场，后续步骤也不再走原来的下钻', async () => {
  await seed(w, [{ type: 'decision', sourceTrail }])
  const prompts: string[] = []
  w.llm.complete = async p => { prompts.push(p.system); return '{}' }
  await run()
  expect(sessions).toHaveLength(1)
  expect(prompts).toEqual([])
})

it.each(['执行', '收尾'])('%s写报告时中断，留下实际用量，保持未读', async stage => {
  await seed(w, [{ sourceTrail }])
  act = async input => {
    input.onRequest(100)
    await call(input, 'read_memory', { memory: 'm1' })
    await call(input, 'read_source', { memory: 'm1' })
    return submit(input, refine)
  }
  const put = w.ledgerTable.put.bind(w.ledgerTable)
  let failed = false
  w.ledgerTable.put = async (key, value) => {
    if (!failed && (stage === '执行' ? value.drillDown?.filled.length : value.dreamsEnd)) {
      failed = true
      throw new Error('报告中断')
    }
    return put(key, value)
  }
  const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: steps() })
  expect(result.kind).toBe('failed')
  expect(w.runErrors).toEqual([new Error('报告中断')])
  expect((await entry())?.investigation?.sessions).toMatchObject([{
    state: stage === '执行' ? 'submitted' : 'executed', steps: 1, usageTokens: 100,
  }])
  expect(acknowledged).toEqual([])
})
