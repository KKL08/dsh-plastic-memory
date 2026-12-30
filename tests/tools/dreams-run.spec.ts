import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createGunzip } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { basisOf, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { receiptsOfEntry } from '../../src/tools/changeset.ts'
import { mergePlan } from '../../src/governance/changeset-plans.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { DREAMS_DEFAULTS, dreamContentFingerprint } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { DreamsModelUnavailable, maintainStep, readDreamMarks, runDreams, type DreamsRunDeps, type DreamsRunOptions, type DreamsStep } from '../../src/tools/dreams-run.ts'
import type { ActivityView, WorkspaceActivity } from '../../src/governance/session-activity.ts'
import { ModelSelectionStore, createBackgroundLlmResolver, type ResolvedLlm } from '../../src/governance/background-llm.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { sidecarSchemas } from '../helpers/plugin-env.ts'
import { breakModelSelection } from '../helpers/model-selection-file.ts'
import type { CheckupRecord, DreamMarks, DreamsRecord } from '../../src/storage/schema.ts'
import { RootLockTimeoutError } from '../../src/errors.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'
import { record } from '../helpers/record.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { dreamsPlan } from '../../src/tools/dreams-plan.ts'
import { ask } from '../../src/tools/dreams-tidy.ts'
import { restoreNoteSection } from '../helpers/restore-note.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { HISTORY_RETENTION_DEFAULTS } from '../../src/retention.ts'
import type { ScanCacheEntry } from '../../src/governance/schema.ts'
import { noInstructions } from '../helpers/instructions.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { DerivedIndex } from '../../src/storage/derived-index.ts'
import { DREAM_SNAPSHOTS_DIR, GLOBAL_DIR, INDEX_FILE, STATE_DIR } from '../../src/storage/paths.ts'
import { tarEntries } from '../../src/storage/tar-stream.ts'
import { DreamSnapshots, NEXT_RUN_NOTE_FILE, RESTORE_FILE, type NextRunNote } from '../../src/governance/dream-snapshots.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from '../../src/storage/index-store.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { organizeIndexStep } from '../../src/tools/dreams-tidy.ts'
import { readScopeTopics } from '../../src/gui/topic-groups.ts'
import { runOrganize } from '../../src/gui/organize-run.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { readIndex } from '../../src/topic-index.ts'
import { breakTopicIndex, writeTopicIndex } from '../helpers/topic-fixture.ts'
import { readDreamsReport } from '../../src/gui/dreams-report.ts'
import { ENGLISH, NOW, W, dropWorld, enableReview, newWorld, relate, reviewDeps, runDeps, seed as seedReview, type ReviewWorld } from '../helpers/session-review-world.ts'

// 记忆梦境的一次运行：认领、认领后确认、记开始、收尾上次的、读基线、逐步做、记结果、放认领

const DAY = 86_400_000
const T0 = 1_800_000_000_000
const GLOBAL: Scope = { kind: 'global' }
const WS: Scope = { kind: 'workspace', workspacePath: '/proj/a' }
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

function world(plan?: (w: { store: MemoryStore }) => DreamsStep[]) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  const pending = new InMemoryKvTable<PendingDecision>()
  const decisions = new PendingDecisionsStore(pending)
  const records = new InMemoryKvTable<DreamsRecord>()
  const marks = new InMemoryKvTable<DreamMarks>()
  const dreams = new DreamsStore(records, marks)
  const claims = new InMemoryKvTable<{ id: string }>()
  const state = {
    now: T0,
    isEnabled: true,
    activity: new Map<string, WorkspaceActivity>(),
    isActivityComplete: true,
    lose: undefined as (() => void) | undefined,
    resolved: { llm: { complete: async () => 'ok' }, isSelected: true, fellBack: false } as ResolvedLlm,
    resolveCalls: 0,
    runSeq: 0,
    // 变化数的门槛在门槛的单测里验；这里缺省放开，专门验它的用例自己设
    minChanges: 0,
    // 改动量上限在专门的用例里验；这里缺省放开
    maxChangeRatio: 1,
    polls: [] as Array<() => void>,
  }
  const deps: DreamsRunDeps = {
    store, snapshots, decisions, dreams, log: quiet,
    claimScope: async (scope, onLost) => {
      const release = await claims.claim(scope.kind === 'global' ? 'global' : scope.workspacePath)
      if (release === undefined) return { busy: scope }
      state.lose = onLost
      return { release }
    },
    activity: async (): Promise<ActivityView> => ({ isComplete: state.isActivityComplete, workspaces: state.activity }),
    resolveLlm: async () => { state.resolveCalls++; return state.resolved },
    config: () => ({ ...DREAMS_DEFAULTS, minChanges: state.minChanges, maxChangeRatio: state.maxChangeRatio }),
    changeFloor: 1,
    isGovernanceEnabled: () => state.isEnabled,
    plan: plan?.({ store }) ?? [maintainStep({ store, maxTopics: () => 30 })],
    interval: (callback) => { state.polls.push(callback); return () => { state.polls.splice(state.polls.indexOf(callback), 1) } },
    now: () => state.now++,
    newRunId: () => `run_${++state.runSeq}`,
  }
  return { store, snapshots, decisions, pending, records, marks, dreams, claims, state, deps }
}
type World = ReturnType<typeof world>

const auto: DreamsRunOptions = { by: 'auto' }
async function enable(w: World) { await w.dreams.setEnabled('all', true) }
async function seed(w: World, partial: Partial<MemoryRecord> = {}) {
  const rec = record({ id: 'mem_a', content: '旧正文', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial })
  await w.store.create(rec)
  return (await w.store.get(rec.id, { workspacePath: rec.workspacePath }))!
}
const editOp = (read: MemoryRecord, id: string, content: string, extra: Partial<ChangeOp> = {}): ChangeOp =>
  ({ id, memoryId: read.id, scopeKey: scopeKeyOf(read), basis: [basisOf(read)], kind: 'edit', patch: { content }, expect: { content: read.content }, ...extra })
const rec = async (w: World, key = 'global') => (await w.records.get(key))!
const running = (lastStartedAt: number): WorkspaceActivity => ({ isRunning: true, lastActiveAt: lastStartedAt, lastStartedAt })
/** 宿主模型调用抛的错：错误码挂在 code 上。 */
const hostError = (code: string, message = `宿主报 ${code}`) => Object.assign(new Error(message), { code })
const failingModel = (err: unknown): ResolvedLlm => ({ llm: { complete: async () => { throw err } }, isSelected: true, fellBack: false })

describe('正常做完', () => {
  it('只做维护：记完成、写基线、清掉没做完；不调模型，账本里不留条目，认领放掉', async () => {
    const w = world()
    await enable(w)
    const a = await seed(w)
    const maintain = vi.spyOn(w.store, 'maintain')
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r).toEqual({ kind: 'completed', runId: 'run_1', steps: [{ name: 'maintain', state: 'done' }], usageTokens: 0 })
    expect(maintain).toHaveBeenCalledWith(GLOBAL)
    const saved = await rec(w)
    expect(saved.completed?.runId).toBe('run_1')
    expect(saved.unfinished).toBeUndefined()
    expect(saved.lastResult).toMatchObject({ runId: 'run_1', kind: 'completed', by: 'auto' })
    expect(await w.marks.get('global')).toMatchObject({ runId: 'run_1', marks: { mem_a: dreamContentFingerprint(a) } })
    expect(w.state.resolveCalls).toBe(0)
    expect(await w.decisions.listSettled()).toEqual([])
    expect(await w.claims.isClaimed('global')).toBe(false)
  })

  it('项目范围只读自己这一层：全局记忆不进它的基线', async () => {
    const w = world()
    await enable(w)
    await seed(w)
    const own = await seed(w, { id: 'mem_p', scope: 'workspace', workspacePath: '/proj/a' })
    await runDreams(WS, auto, w.deps)
    expect((await w.marks.get('/proj/a'))?.marks).toEqual({ mem_p: dreamContentFingerprint(own) })
  })

  it('没有新变化、上次也做完了：要有变化才做的步骤跳过，维护照做', async () => {
    const ran: string[] = []
    const w = world(({ store }) => [maintainStep({ store, maxTopics: () => 30 }), { name: 'tidy', needsChanges: true, run: async () => { ran.push('tidy') } }])
    await enable(w)
    await seed(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).steps).toEqual([{ name: 'maintain', state: 'done' }, { name: 'tidy', state: 'done' }])
    w.state.now += 8 * DAY
    const second = await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(second.steps).toEqual([{ name: 'maintain', state: 'done' }, { name: 'tidy', state: 'skipped' }])
    expect(second.kind).toBe('completed')
    expect(ran).toEqual(['tidy'])
  })
})

describe('记下开始的通知', () => {
  it('记下开始之后、第一步之前通知恰好一次：通知时记录里已是这次没做完的运行', async () => {
    const order: string[] = []
    const w = world(() => [{ name: 'first', needsChanges: false, run: async () => { order.push('step') } }])
    await enable(w)
    w.deps.onBegun = async () => { order.push(`begun:${(await rec(w)).unfinished?.runId}`) }
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect(order).toEqual(['begun:run_1', 'step'])
  })

  it('走不到记开始（总开关关着、认领不到、不到时候、认领被接手、记开始写不进）：不通知', async () => {
    const w = world()
    let begun = 0
    w.deps.onBegun = async () => { begun++ }
    // 范围开关关着：自动的不跑
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('disabled')
    await enable(w)
    w.state.isEnabled = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('disabled')
    w.state.isEnabled = true
    const other = (await w.claims.claim('global'))!
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('busy')
    await other()
    w.records.isComplete = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    w.records.isComplete = true
    const claim = w.deps.claimScope
    w.deps.claimScope = async (scope, onLost) => {
      const held = await claim(scope, onLost)
      onLost()
      return held
    }
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('lost')
    w.deps.claimScope = claim
    const begin = vi.spyOn(w.dreams, 'begin').mockRejectedValue(new Error('disk'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    begin.mockRestore()
    expect(begun).toBe(0)
  })

  it('通知抛错：步骤不做，按出错收，记录停在没做完，认领放掉', async () => {
    const w = world()
    await enable(w)
    const maintain = vi.spyOn(w.store, 'maintain')
    w.deps.onBegun = async () => { throw new Error('view') }
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('failed')
    expect(r.steps).toEqual([{ name: 'maintain', state: 'not-run' }])
    expect(maintain).not.toHaveBeenCalled()
    const saved = await rec(w)
    expect(saved.completed).toBeUndefined()
    expect(saved.unfinished).toMatchObject({ runId: 'run_1', reason: 'failed' })
    expect(await w.claims.isClaimed('global')).toBe(false)
  })
})

describe('不开始', () => {
  it('治理总开关关着：两个入口都不跑，什么都不写', async () => {
    const w = world()
    await enable(w)
    w.state.isEnabled = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('disabled')
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('disabled')
    expect(await w.records.get('global')).toBeUndefined()
  })

  it('这个范围的开关关着：自动不跑，手动照样可以跑', async () => {
    const w = world()
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('disabled')
    expect(await w.records.get('global')).toBeUndefined()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
  })

  it('认领不到（体检、整理索引或别的梦境占着）：返回 busy，什么都不写', async () => {
    const w = world()
    await enable(w)
    await w.claims.claim('global')
    expect(await runDreams(GLOBAL, auto, w.deps)).toEqual({ kind: 'busy', steps: [], usageTokens: 0 })
    expect(await w.records.get('global')).toBeUndefined()
  })

  it('认领后确认：别的进程刚做完，不再跑，放掉认领；手动的不看间隔', async () => {
    const w = world()
    await enable(w)
    await runDreams(GLOBAL, auto, w.deps)
    const before = await rec(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    expect(await rec(w)).toEqual(before)
    expect(await w.claims.isClaimed('global')).toBe(false)
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
  })

  it('认领后确认再数一遍变化：调度预查之后前台删掉了一条，不够数了就不跑，也不记开始', async () => {
    const w = world()
    await enable(w)
    w.state.minChanges = 2
    await seed(w)
    await seed(w, { id: 'mem_b' })
    // 预查时两条都在；认领到之前前台删了一条
    await w.store.softDelete({ id: 'mem_b' }, { now: T0 })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    expect(await w.records.get('global')).toBeUndefined()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
  })

  it('认领到的那一刻已经被别的进程接手：不记开始，接手那次的记录原样留着', async () => {
    const w = world()
    await enable(w)
    const claim = w.deps.claimScope
    w.deps.claimScope = async (scope, onLost) => {
      const held = await claim(scope, onLost)
      await w.dreams.begin(GLOBAL, 'successor', T0 + 100)
      onLost()
      return held
    }
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('lost')
    expect((await rec(w)).unfinished?.runId).toBe('successor')
    expect(await w.claims.isClaimed('global')).toBe(false)
  })

  it('七天用量到了上限：自动和手动都不跑', async () => {
    const w = world()
    await enable(w)
    await w.dreams.addUsage('r0', T0 - DAY, DREAMS_DEFAULTS.weeklyTokenCap)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('not-due')
  })

  it('记录表读不全：不跑、不写', async () => {
    const w = world()
    await enable(w)
    w.records.isComplete = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    expect(await w.records.get('global')).toBeUndefined()
    expect(await w.claims.isClaimed('global')).toBe(false)
  })

  it('记开始写不进：返回出错，不往下做，放掉认领', async () => {
    const w = world()
    await enable(w)
    const maintain = vi.spyOn(w.store, 'maintain')
    vi.spyOn(w.dreams, 'begin').mockRejectedValue(new Error('disk'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(maintain).not.toHaveBeenCalled()
    expect(await w.claims.isClaimed('global')).toBe(false)
  })
})

describe('没做完', () => {
  it('读记忆不全：按出错收，不写基线、不记完成，连续出错加一', async () => {
    const w = world()
    await enable(w)
    const read = w.store.readRaw.bind(w.store)
    vi.spyOn(w.store, 'readRaw').mockImplementation(async (scope, opts) => ({ ...(await read(scope, opts)), quarantined: [{ path: '/x.md', reason: 'bad' }] as never }))
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('failed')
    const saved = await rec(w)
    expect(saved.completed).toBeUndefined()
    expect(saved.unfinished).toMatchObject({ runId: 'run_1', reason: 'failed' })
    expect(saved.failure?.count).toBe(1)
    expect(await w.marks.get('global')).toBeUndefined()
  })

  it('目录读不了、项目目录缺标记也算读不全', async () => {
    const w = world()
    for (const code of ['dir-unreadable', 'marker-missing']) {
      const spy = vi.spyOn(w.store, 'readRaw').mockResolvedValue({ records: [], listedCount: 0, quarantined: [], directoryNotes: [{ code, level: 'info', path: '/p' }] } as never)
      expect(await readDreamMarks(w.store, WS)).toBeUndefined()
      spy.mockRestore()
    }
  })

  it('步骤抛错：按出错收，后面的步骤不做；下一次重试成功后连续出错清零', async () => {
    let shouldThrow = true
    const w = world(({ store }) => [
      { name: 'boom', needsChanges: false, run: async () => { if (shouldThrow) throw new Error('x') } },
      maintainStep({ store, maxTopics: () => 30 }),
    ])
    await enable(w)
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r).toMatchObject({ kind: 'failed', steps: [{ name: 'boom', state: 'not-run' }, { name: 'maintain', state: 'not-run' }] })
    expect((await rec(w)).failure?.count).toBe(1)
    shouldThrow = false
    // 没到重试时间：认领后确认就挡下
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('not-due')
    w.state.now += 3_600_000
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    const saved = await rec(w)
    expect(saved.failure).toBeUndefined()
    expect(saved.unfinished).toBeUndefined()
  })

  it('步骤之前有会话在跑：让路，这一步和后面的都不做；不计连续出错，下次不看间隔接着做', async () => {
    const w = world()
    await enable(w)
    w.state.activity.set('/proj/b', running(T0 - 5))
    const maintain = vi.spyOn(w.store, 'maintain')
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r).toMatchObject({ kind: 'yielded', steps: [{ name: 'maintain', state: 'not-run' }] })
    expect(maintain).not.toHaveBeenCalled()
    const saved = await rec(w)
    expect(saved.unfinished).toMatchObject({ reason: 'yielded' })
    expect(saved.failure).toBeUndefined()
    expect(saved.lastResult?.kind).toBe('yielded')
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
  })

  it('活动表读不全：按有会话在跑处理，让路', async () => {
    const w = world()
    await enable(w)
    w.state.isActivityComplete = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('yielded')
  })

  it('一步里多个操作，中途该停了：后面的操作不做，这一步算没做完，已做的留着并有回执', async () => {
    let w!: World
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        const b = (await w.store.get('mem_b', {}))!
        const r = await ctx.apply([editOp(a, 'o1', '甲改'), editOp(b, 'o2', '乙改')])
        expect(r.outcomes.map(o => o.kind)).toEqual(['applied', 'skipped'])
      },
    }])
    await enable(w)
    await seed(w)
    await seed(w, { id: 'mem_b' })
    // 第一个操作落盘时认领被接手：后面的操作不做
    const applied: string[] = []
    const onWrite = vi.spyOn(w.decisions, 'appendChange')
    const realAppend = PendingDecisionsStore.prototype.appendChange
    onWrite.mockImplementation(async function (this: PendingDecisionsStore, id, receipt) {
      applied.push(receipt.id)
      w.state.lose?.()
      return realAppend.call(w.decisions, id, receipt)
    })
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(applied).toEqual(['o1'])
    expect(r.kind).toBe('lost')
    expect((await w.store.get('mem_a', {}))?.content).toBe('甲改')
    expect((await w.store.get('mem_b', {}))?.content).toBe('旧正文')
    expect((await receiptsOfEntry(w.decisions, 'run_1')).map(c => c.id)).toEqual(['o1'])
  })

  it('步骤进行中有会话开始跑（定时查到）：步骤查到该停，这一步算没做完，按让路收；定时随运行结束停掉', async () => {
    let w!: World
    const seen: boolean[] = []
    w = world(() => [{
      name: 'ask', needsChanges: false,
      run: async (ctx) => {
        seen.push(ctx.shouldStop())
        w.state.activity.set('/proj/b', running(w.state.now))
        for (const poll of w.state.polls) poll()
        await new Promise(resolve => setImmediate(resolve))
        seen.push(ctx.shouldStop())
      },
    }])
    await enable(w)
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(seen).toEqual([false, true])
    expect(r).toMatchObject({ kind: 'yielded', steps: [{ name: 'ask', state: 'not-run' }] })
    expect(w.state.polls).toEqual([])
  })

  it('拿不到模型：按没做完收，原因记成模型用不了，不计连续出错', async () => {
    const w = world(() => [{ name: 'ask', needsChanges: false, run: async (ctx) => { await ctx.llm() } }])
    await enable(w)
    w.state.resolved = { llm: null, isSelected: false, fellBack: false }
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('model-unavailable')
    const saved = await rec(w)
    expect(saved.unfinished?.reason).toBe('model-unavailable')
    expect(saved.failure).toBeUndefined()
    expect(new DreamsModelUnavailable().name).toBe('DreamsModelUnavailable')
  })

  it.each([
    ['梦境自己的选择读不出（自动体检选的还在）', 'dreams'],
    ['梦境没选、跟随的自动体检选择读不出', 'checkup'],
  ] as const)('%s：不调任何模型、不退回，按出错收、计连续出错；选择文件原样留着', async (_name, broken) => {
    const root = await mkdtemp(join(tmpdir(), 'pm-dreams-selection-'))
    try {
      const w = world(() => [{ name: 'ask', needsChanges: false, run: async (ctx) => { await ctx.llm() } }])
      await enable(w)
      // 真的选择表和解析器（同接线层），只把宿主建模型调用换成计数的替身
      const selections = new ModelSelectionStore(new SidecarStore({ root, schemas: sidecarSchemas }).modelSelections)
      if (broken === 'dreams') await selections.set('checkup', { provider: 'provider-x', model: 'model-a' })
      const file = await breakModelSelection(root, broken, 'bad-json')
      const models: string[] = []
      const llmOf = (name: string) => { models.push(name); return { complete: async () => 'ok' } }
      const resolve = createBackgroundLlmResolver({
        selections, catalog: () => undefined, llmFor: s => llmOf(s.model), defaultLlm: () => llmOf('default'),
      })
      w.deps.resolveLlm = () => resolve('dreams')
      const r = await runDreams(GLOBAL, auto, w.deps)
      expect(r).toMatchObject({ kind: 'failed', steps: [{ name: 'ask', state: 'not-run' }] })
      expect(models).toEqual([])
      const saved = await rec(w)
      expect(saved.unfinished?.reason).toBe('failed')
      expect(saved.failure?.count).toBe(1)
      expect(saved.lastResult?.cause).toMatchObject({ step: 'ask', kind: 'error', code: 'selection-unreadable', message: expect.stringContaining('可以在设置里重新选一次') })
      expect(await readFile(file.path, 'utf8')).toBe(file.text)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('记结果写不进：结果照常返回，记录停在记开始写的样子，下次按上次没做完处理', async () => {
    const w = world()
    await enable(w)
    vi.spyOn(w.dreams, 'complete').mockRejectedValue(new Error('disk'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect((await rec(w)).unfinished).toMatchObject({ runId: 'run_1', reason: 'lost' })
    expect(await w.claims.isClaimed('global')).toBe(false)
  })
})

describe('认领被接手、取消', () => {
  it('运行中认领被别的进程接手，对方已开始新的一次：旧的这次不改记录、不写基线', async () => {
    let w!: World
    w = world(() => [{
      name: 'slow', needsChanges: false,
      run: async () => {
        w.state.lose?.()
        await w.dreams.begin(GLOBAL, 'other', T0 + 500)
      },
    }])
    await enable(w)
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('lost')
    expect((await rec(w)).unfinished).toMatchObject({ runId: 'other' })
    expect((await rec(w)).lastResult).toBeUndefined()
    expect(await w.marks.get('global')).toBeUndefined()
  })

  it('心跳还没发现认领没了，对方已开始新的一次：收尾的写入核对运行 id，什么都不写', async () => {
    let w!: World
    w = world(() => [{ name: 'slow', needsChanges: false, run: async () => { await w.dreams.begin(GLOBAL, 'other', T0 + 500) } }])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('lost')
    expect((await rec(w)).completed).toBeUndefined()
    expect(await w.marks.get('global')).toBeUndefined()
  })

  it('取消信号（插件卸载）：在下一个检查点停，不写记录，记录停在没做完', async () => {
    const abort = new AbortController()
    const ran: string[] = []
    const w = world(() => [
      { name: 'one', needsChanges: false, run: async () => { ran.push('one'); abort.abort() } },
      { name: 'two', needsChanges: false, run: async () => { ran.push('two') } },
    ])
    await enable(w)
    expect((await runDreams(GLOBAL, { by: 'auto', signal: abort.signal }, w.deps)).kind).toBe('lost')
    expect(ran).toEqual(['one'])
    expect((await rec(w)).unfinished).toMatchObject({ runId: 'run_1', reason: 'lost' })
    expect((await rec(w)).lastResult).toBeUndefined()
  })
})

describe('手动立即运行', () => {
  it('只对开始之后才开始跑的会话让路：开始前就在跑的不让它停下，运行中新开的让它停下', async () => {
    let w!: World
    const ran: string[] = []
    w = world(() => [
      { name: 'one', needsChanges: false, run: async () => { ran.push('one'); w.state.activity.set('/proj/a', running(w.state.now)) } },
      { name: 'two', needsChanges: false, run: async () => { ran.push('two') } },
    ])
    w.state.activity.set('/proj/a', running(T0 - 60_000))
    const r = await runDreams(WS, { by: 'manual', yieldOnlyToNew: true }, w.deps)
    expect(ran).toEqual(['one'])
    expect(r).toMatchObject({ kind: 'yielded', steps: [{ name: 'one', state: 'done' }, { name: 'two', state: 'not-run' }] })
  })

  it('没要求只让新会话时：开始前就在跑的也让路', async () => {
    const w = world()
    w.state.activity.set('/proj/a', running(T0 - 60_000))
    expect((await runDreams(WS, { by: 'manual' }, w.deps)).kind).toBe('yielded')
  })

  it('别的项目的会话不影响这个项目', async () => {
    const w = world()
    w.state.activity.set('/proj/b', running(T0 - 1))
    expect((await runDreams(WS, { by: 'manual' }, w.deps)).kind).toBe('completed')
  })
})

describe('步骤写记忆、调模型', () => {
  const editing = (holder: { w?: World }, extra: (ctx: Parameters<DreamsStep['run']>[0]) => Promise<void> = async () => {}): DreamsStep => ({
    name: 'edit', needsChanges: false,
    run: async (ctx) => {
      const a = (await holder.w!.store.get('mem_a', {}))!
      await ctx.apply([editOp(a, 'o1', '梦境改的')])
      await extra(ctx)
    },
  })

  it('应用变更集：回执记在这次运行的批次条目上，发起方是梦境；做完后条目收尾留在账本里', async () => {
    const holder: { w?: World } = {}
    const w = holder.w = world(() => [editing(holder)])
    await enable(w)
    await seed(w)
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r).toMatchObject({ kind: 'completed', entryId: 'run_1' })
    const a = (await w.store.get('mem_a', {}))!
    expect(a.content).toBe('梦境改的')
    expect(a.lastChange?.by).toBe('dreams')
    const entry = (await w.decisions.listSettled()).find(d => d.id === 'run_1')!
    expect(entry.memoryIds).toEqual(['mem_a'])
    expect(entry.receipts).toHaveLength(1)
    expect((await rec(w)).lastResult?.entryId).toBe('run_1')
    // 条目的占用放掉了
    expect(await w.decisions.hold('run_1')).toBeTypeOf('function')
  })

  it('运行中途前台保存了另一条、又改了梦境读过的这一条：前台的两次写入都在，梦境对不上的那个操作跳过', async () => {
    let w!: World
    const outcomes: string[] = []
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        const b = (await w.store.get('mem_b', {}))!
        // 梦境读完之后、动手之前，前台新存了一条，并改了 mem_a
        await w.store.create(record({ id: 'mem_new', content: '前台新存的' }))
        await w.store.updateIfLive({ id: 'mem_a' }, cur => ({ ...cur, content: '前台改的', updatedAt: T0 + 5 }))
        const r = await ctx.apply([editOp(a, 'o1', '梦境改甲'), editOp(b, 'o2', '梦境改乙')])
        outcomes.push(...r.outcomes.map(o => o.kind))
      },
    }])
    await enable(w)
    await seed(w)
    await seed(w, { id: 'mem_b' })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect(outcomes).toEqual(['skipped', 'applied'])
    expect((await w.store.get('mem_a', {}))?.content).toBe('前台改的')
    expect((await w.store.get('mem_new', {}))?.content).toBe('前台新存的')
    expect((await w.store.get('mem_b', {}))?.content).toBe('梦境改乙')
  })

  it('用户上了锁的记忆：梦境的操作跳过，原样留着', async () => {
    let w!: World
    const reasons: unknown[] = []
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        const r = await ctx.apply([editOp(a, 'o1', '梦境改甲')])
        reasons.push(...r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind)))
      },
    }])
    await enable(w)
    await seed(w, { locked: true })
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('completed')
    expect(reasons).toEqual(['locked'])
    expect((await w.store.get('mem_a', {}))?.content).toBe('旧正文')
    // 一个操作都没做成：账本里不留条目
    expect(await w.decisions.listSettled()).toEqual([])
  })

  it('两次应用之间这次运行的条目被撤销、移出账本了：后面的不再写，这次按出错收', async () => {
    let w!: World
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        await ctx.apply([editOp((await w.store.get('mem_a', {}))!, 'o1', '第一批')])
        await w.decisions.remove(ctx.entryId()!)
        await ctx.apply([editOp((await w.store.get('mem_b', {}))!, 'o2', '第二批')])
      },
    }])
    await enable(w)
    await seed(w)
    await seed(w, { id: 'mem_b' })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await w.store.get('mem_b', {}))?.content).toBe('旧正文')
  })

  it('梦境自己写成的记忆记进这次的基线：下次不算内容变了；软删的从基线里拿掉', async () => {
    let w!: World
    const seen: Array<number | 'unknown'> = []
    let isEditing = true
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        seen.push(ctx.changes)
        if (!isEditing) return
        const a = (await w.store.get('mem_a', {}))!
        const b = (await w.store.get('mem_b', {}))!
        await ctx.apply([editOp(a, 'o1', '梦境改的'), { id: 'o2', kind: 'forget', memoryId: b.id, scopeKey: scopeKeyOf(b), basis: [basisOf(b)] }])
      },
    }])
    await enable(w)
    const a = await seed(w)
    await seed(w, { id: 'mem_b' })
    await runDreams(GLOBAL, auto, w.deps)
    expect((await w.marks.get('global'))?.marks).toEqual({ mem_a: dreamContentFingerprint({ ...a, content: '梦境改的' }) })
    isEditing = false
    w.state.now += 8 * DAY
    await runDreams(GLOBAL, auto, w.deps)
    expect(seen).toEqual([2, 0])
  })

  it('批次条目收尾没成：这次不记成做完，下次运行先把它收掉', async () => {
    const holder: { w?: World } = {}
    let isEditing = true
    const w = holder.w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => { if (isEditing) await ctx.apply([editOp((await w.store.get('mem_a', {}))!, 'o1', '梦境改的')]) },
    }])
    await enable(w)
    await seed(w)
    vi.spyOn(w.decisions, 'finishChangeRun').mockRejectedValueOnce(new Error('disk'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await rec(w)).unfinished?.entryIds).toEqual(['run_1'])
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')?.receipts).toBeUndefined()
    isEditing = false
    w.state.now += 3_600_000
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')?.receipts).toEqual([])
    expect((await rec(w)).unfinished).toBeUndefined()
  })

  it('应用期间占着批次条目：别处这时占不到', async () => {
    const holder: { w?: World } = {}
    let heldDuring: unknown = 'unset'
    const w = holder.w = world(() => [editing(holder)])
    await enable(w)
    await seed(w)
    const append = PendingDecisionsStore.prototype.appendChange
    vi.spyOn(w.decisions, 'appendChange').mockImplementation(async (id, receipt) => {
      heldDuring = await PendingDecisionsStore.prototype.hold.call(w.decisions, id)
      return append.call(w.decisions, id, receipt)
    })
    await runDreams(GLOBAL, auto, w.deps)
    expect(heldDuring).toBeUndefined()
  })

  it('一次应用的操作超过上限：这一步出错', async () => {
    let w!: World
    w = world(() => [{
      name: 'many', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        await ctx.apply(Array.from({ length: 21 }, (_, i) => editOp(a, `o${i}`, `v${i}`)))
      },
    }])
    await enable(w)
    await seed(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await w.store.get('mem_a', {}))?.content).toBe('旧正文')
  })

  it('模型一次运行只解析一次；退回了别的模型的记进结果', async () => {
    const w = world(() => [
      { name: 'a', needsChanges: false, run: async (ctx) => { await ctx.llm() } },
      { name: 'b', needsChanges: false, run: async (ctx) => { await ctx.llm() } },
    ])
    await enable(w)
    w.state.resolved = { llm: { complete: async () => 'ok' }, isSelected: true, fellBack: true, reason: 'model-gone' as never }
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(w.state.resolveCalls).toBe(1)
    expect(r.modelFallback).toEqual({ to: 'checkup', reason: 'model-gone' })
    expect((await rec(w)).lastResult?.modelFallback).toEqual({ to: 'checkup', reason: 'model-gone' })
  })

  it('退到默认模型的记成 default', async () => {
    const w = world(() => [{ name: 'a', needsChanges: false, run: async (ctx) => { await ctx.llm() } }])
    await enable(w)
    w.state.resolved = { llm: { complete: async () => 'ok' }, isSelected: false, fellBack: true, reason: 'model-gone' as never }
    expect((await runDreams(GLOBAL, auto, w.deps)).modelFallback).toEqual({ to: 'default', reason: 'model-gone' })
  })

  it('用量每次调用之后立刻记下：步骤随后出错也不漏', async () => {
    const w = world(() => [{ name: 'a', needsChanges: false, run: async (ctx) => { await ctx.addUsage(120); await ctx.addUsage(30); throw new Error('x') } }])
    await enable(w)
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r).toMatchObject({ kind: 'failed', usageTokens: 150 })
    expect((await w.dreams.read()).usageRuns).toMatchObject([{ runId: 'run_1', tokens: 150 }])
    expect((await rec(w)).lastResult?.usageTokens).toBe(150)
  })
})

describe('上次没做完的收尾', () => {
  it('进程中途退出（做了一组里的第一步就丢掉运行）：下次运行先把半个组撤掉，上次的批次条目收掉，并交给步骤', async () => {
    const holder: { w?: World; seenPrevious?: readonly string[]; isCrashing: boolean } = { isCrashing: true }
    const w = holder.w = world(() => [{
      name: 'pair', needsChanges: false,
      run: async (ctx) => {
        holder.seenPrevious = ctx.previousEntryIds
        if (!holder.isCrashing) return
        const a = (await w.store.get('mem_a', {}))!
        // 组里只做了第一步，进程就没了：组的标记和这一步的回执留在条目上
        await ctx.apply([editOp(a, 'o1', '半个组', { group: 'g1' })])
        await w.decisions.openGroup('run_1', 'g1')
        throw new Error('进程没了')
      },
    }])
    await enable(w)
    await seed(w)
    // 模拟进程退出：收尾和结果记录都没发生
    vi.spyOn(w.decisions, 'finishChangeRun').mockRejectedValue(new Error('进程没了'))
    vi.spyOn(w.dreams, 'stop').mockResolvedValue(false)
    await runDreams(GLOBAL, auto, w.deps)
    vi.restoreAllMocks()
    expect((await rec(w)).unfinished).toMatchObject({ runId: 'run_1', reason: 'lost', entryIds: ['run_1'] })
    expect((await w.store.get('mem_a', {}))?.content).toBe('半个组')
    expect((await w.decisions.withOpenGroups()).map(e => e.id)).toEqual(['run_1'])

    holder.isCrashing = false
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('completed')
    expect(holder.seenPrevious).toEqual(['run_1'])
    expect((await w.store.get('mem_a', {}))?.content).toBe('旧正文')
    expect(await w.decisions.withOpenGroups()).toEqual([])
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')).toBeUndefined()
    expect((await rec(w)).unfinished).toBeUndefined()
  })

  it('连着两次中断：第一次留下的条目一直带在记录里，收尾成了才拿掉；收尾出错的那次也不丢', async () => {
    const holder: { w?: World } = {}
    const seen: Array<readonly string[]> = []
    let mode: 'edit-then-lose' | 'noop' = 'edit-then-lose'
    const w = holder.w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        seen.push(ctx.previousEntryIds)
        if (mode === 'noop') return
        await ctx.apply([editOp((await w.store.get('mem_a', {}))!, 'o1', '梦境改的')])
        w.state.lose?.()
      },
    }])
    await enable(w)
    await seed(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('lost')
    mode = 'noop'
    // 第二次：记了开始就没了（收尾没来得及做）
    await w.dreams.begin(GLOBAL, 'restart', T0 + 100)
    expect((await rec(w)).unfinished?.entryIds).toEqual(['run_1', 'restart'])
    // 第三次：收尾时出错
    vi.spyOn(w.decisions, 'withOpenGroups').mockRejectedValueOnce(new Error('EIO'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await rec(w)).unfinished?.entryIds).toEqual(['run_1', 'restart'])
    // 第四次：收成了
    w.state.now += 3_600_000
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect(seen.at(-1)).toEqual(['run_1', 'restart'])
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')).toMatchObject({ memoryIds: ['mem_a'], receipts: [] })
    expect((await rec(w)).unfinished).toBeUndefined()
  })

  it('账本读不全：上次留下的条目不当成收过了，这次按出错收、引用留着，读得全了再收', async () => {
    const holder: { w?: World } = {}
    let mode: 'edit-then-lose' | 'noop' = 'edit-then-lose'
    const w = holder.w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        if (mode === 'noop') return
        await ctx.apply([editOp((await w.store.get('mem_a', {}))!, 'o1', '梦境改的')])
        w.state.lose?.()
      },
    }])
    await enable(w)
    await seed(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('lost')
    mode = 'noop'
    // 那条条目这次读不出：列表里没有它，完整性为假
    const held = (await w.pending.get('run_1'))!
    await w.pending.delete('run_1')
    w.pending.isComplete = false
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await rec(w)).unfinished?.entryIds).toEqual(['run_1'])
    expect((await rec(w)).completed).toBeUndefined()
    // 读得出了
    await w.pending.put('run_1', held)
    w.pending.isComplete = true
    w.state.now += 3_600_000
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')).toMatchObject({ memoryIds: ['mem_a'], receipts: [] })
    expect((await rec(w)).unfinished).toBeUndefined()
  })

  it('基线写了、完成记录没写上：下次变化数按不知道算（要有变化才做的步骤照做）', async () => {
    const seen: Array<number | 'unknown'> = []
    const w = world(() => [{ name: 'tidy', needsChanges: true, run: async (ctx) => { seen.push(ctx.changes) } }])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    // 做完过一次（run_1），随后的一次只写了基线
    await w.marks.put('global', { id: 'global', runId: 'run_x', takenAt: T0, marks: {} })
    w.state.now += 8 * DAY
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.steps).toEqual([{ name: 'tidy', state: 'done' }])
    expect(seen).toEqual([1, 'unknown'])
  })

  it('一层里同一个 id 有几份在用副本：几份的指纹排序后拼在一起', async () => {
    const w = world()
    const a = record({ id: 'mem_a', content: '甲' })
    const b = record({ id: 'mem_a', content: '乙' })
    vi.spyOn(w.store, 'readRaw').mockResolvedValue({ records: [{ record: a }, { record: b }, { record: record({ id: 'mem_c', status: 'deleted' }) }], listedCount: 3, quarantined: [], directoryNotes: [] } as never)
    expect(await readDreamMarks(w.store, GLOBAL)).toEqual({ mem_a: [dreamContentFingerprint(a), dreamContentFingerprint(b)].sort().join('+') })
  })
})

describe('批次条目与改动量上限', () => {
  const ids = Array.from({ length: 10 }, (_, i) => `mem_${String.fromCharCode(97 + i)}`)
  const recallOp = (read: MemoryRecord, id: string): ChangeOp =>
    ({ id, memoryId: read.id, scopeKey: scopeKeyOf(read), basis: [basisOf(read)], kind: 'set-recall', patch: { recall: 'passive' }, expect: { recall: null } })

  it('这次运行的批次条目是记忆梦境自己的种类，带两种回执的位置', async () => {
    let w!: World
    w = world(() => [{ name: 'edit', needsChanges: false, run: async (ctx) => { await ctx.apply([editOp((await w.store.get('mem_a', {}))!, 'o1', '梦境改的')]) } }])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')).toMatchObject({ kind: 'brewing-dreams-run', settled: { verdict: 'batch-edited' }, indexRun: { receipts: [] } })
  })

  it('上限是在用条数乘比例（10 条、0.2 是 2 条）：各步按先后共用，同一条做几个操作算一条，超出的跳过并列进结果', async () => {
    let w!: World
    const left: number[] = []
    const seen: string[][] = []
    const step = (name: string, targets: string[]): DreamsStep => ({
      name, needsChanges: false,
      run: async (ctx) => {
        left.push(ctx.quotaLeft())
        const reads = await Promise.all(targets.map(async id => (await w.store.get(id, {}))!))
        const ops = reads.map((read, i) => (i === 1 && targets[1] === targets[0] ? recallOp(read, `${name}${i}`) : editOp(read, `${name}${i}`, `${name}改${i}`)))
        const r = await ctx.apply(ops)
        seen.push(r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind)))
      },
    })
    w = world(() => [step('甲', ['mem_a', 'mem_a', 'mem_b', 'mem_c']), step('乙', ['mem_d', 'mem_b'])])
    w.state.maxChangeRatio = 0.2
    await enable(w)
    for (const id of ids) await seed(w, { id })
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.kind).toBe('completed')
    expect(left).toEqual([2, 0])
    expect(seen).toEqual([['applied', 'applied', 'applied', 'quota'], ['quota', 'applied']])
    expect((await w.store.get('mem_c', {}))?.content).toBe('旧正文')
    expect((await w.store.get('mem_d', {}))?.content).toBe('旧正文')
    expect((await w.store.get('mem_b', {}))?.content).toBe('乙改1')
    expect((await rec(w)).lastResult?.skipped).toEqual({
      items: [{ step: '甲', kind: 'edit', target: 'mem_c', reason: 'quota' }, { step: '乙', kind: 'edit', target: 'mem_d', reason: 'quota' }], total: 2,
      counts: [{ step: '甲', reason: 'quota', n: 1 }, { step: '乙', reason: 'quota', n: 1 }],
    })
  })

  it('只算做成了的：前一个操作对不上没写，后一个照样放得下', async () => {
    let w!: World
    const seen: string[] = []
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        const b = (await w.store.get('mem_b', {}))!
        await w.store.updateIfLive({ id: 'mem_a' }, cur => ({ ...cur, content: '前台改的', updatedAt: T0 + 5 }))
        const r = await ctx.apply([editOp(a, 'o1', '梦境改甲'), editOp(b, 'o2', '梦境改乙')])
        seen.push(...r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind)))
      },
    }])
    w.state.maxChangeRatio = 0.2
    await enable(w)
    for (const id of ids.slice(0, 5)) await seed(w, { id })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect(seen).toEqual(['basis-changed', 'applied'])
    expect((await rec(w)).lastResult?.skipped).toEqual({ items: [{ step: 'edit', kind: 'edit', target: 'mem_a', reason: 'basis-changed' }], total: 1, counts: [{ step: 'edit', reason: 'basis-changed', n: 1 }] })
  })

  it('一组放不进剩下的名额：整组跳过', async () => {
    let w!: World
    const seen: string[] = []
    w = world(() => [{
      name: 'merge', needsChanges: false,
      run: async (ctx) => {
        const [keeper, merged] = [(await w.store.get('mem_a', {}))!, (await w.store.get('mem_b', {}))!]
        const r = await ctx.apply(mergePlan({ group: 'g1', keeper, merged: [merged], fused: { content: '合并稿' } }))
        seen.push(...r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind)))
      },
    }])
    w.state.maxChangeRatio = 0.25
    await enable(w)
    for (const id of ids.slice(0, 4)) await seed(w, { id })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect(new Set(seen)).toEqual(new Set(['quota']))
    expect((await w.store.get('mem_b', {}))?.status).toBe('active')
    // 一组算一件事：两步各记一条明细，处数只计 1
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.total).toBe(2)
    expect(skipped?.counts).toEqual([{ step: 'merge', reason: 'quota', n: 1 }])
  })

  it('让路之后的续跑接着扣上次用掉的名额，做完清掉', async () => {
    let w!: World
    let round = 0
    const seen: string[][] = []
    w = world(() => [
      {
        name: 'edit', needsChanges: false,
        run: async (ctx) => {
          round++
          const targets = round === 1 ? ['mem_a'] : ['mem_b', 'mem_c']
          const reads = await Promise.all(targets.map(async id => (await w.store.get(id, {}))!))
          const r = await ctx.apply(reads.map((read, i) => editOp(read, `r${round}_${i}`, `第${round}次改`)))
          seen.push(r.outcomes.map(o => (o.kind === 'skipped' ? o.reason : o.kind)))
          // 第一次做完这一步有会话开始跑：下一步之前让路
          if (round === 1) w.state.activity.set('/proj/a', running(w.state.now))
        },
      },
      { name: 'after', needsChanges: false, run: async () => {} },
    ])
    w.state.maxChangeRatio = 0.2
    await enable(w)
    for (const id of ids) await seed(w, { id })
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    expect((await rec(w)).unfinished?.quotaUsed).toBe(1)
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(seen).toEqual([['applied'], ['applied', 'quota']])
    expect((await rec(w)).unfinished).toBeUndefined()
  })

  it('跳过的操作在结果里只列前若干条，总数照记', async () => {
    let w!: World
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const a = (await w.store.get('mem_a', {}))!
        for (let i = 0; i < 3; i++) await ctx.apply(Array.from({ length: 20 }, (_, j) => editOp({ ...a, content: '不是现在的' }, `o${i}_${j}`, '改')))
      },
    }])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.total).toBe(60)
    expect(skipped?.items).toHaveLength(50)
    expect(skipped?.counts).toEqual([{ step: 'edit', reason: 'basis-changed', n: 60 }])
  })

  it('步骤声明没做完、出错（notDone、fail）照旧计进总数，不计进按原因的处数', async () => {
    let w!: World
    w = world(() => [
      {
        name: 'edit', needsChanges: false,
        run: async (ctx) => {
          const a = (await w.store.get('mem_a', {}))!
          await ctx.apply([editOp({ ...a, content: '不是现在的' }, 'o1', '改')])
          ctx.notDone('history-incomplete')
        },
      },
      { name: 'boom', needsChanges: false, run: async (ctx) => { ctx.fail('review-unknown') } },
    ])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.total).toBe(3)
    expect(skipped?.counts).toEqual([{ step: 'edit', reason: 'basis-changed', n: 1 }])
  })

  it('一组算一件事：合并 1+2 第一步没过，其余两步记 group，明细逐条记，处数只计第一步的原因 1 处', async () => {
    let w!: World
    w = world(() => [{
      name: 'merge', needsChanges: false,
      run: async (ctx) => {
        const [keeper, b, c] = await Promise.all(['mem_a', 'mem_b', 'mem_c'].map(async id => (await w.store.get(id, {}))!))
        await ctx.apply(mergePlan({ group: 'g1', keeper: { ...keeper, content: '不是现在的' }, merged: [b, c], fused: { content: '合并稿' } }))
      },
    }])
    w.state.maxChangeRatio = 1
    await enable(w)
    for (const id of ids.slice(0, 4)) await seed(w, { id })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.items.map(i => i.reason)).toEqual(['basis-changed', 'group', 'group'])
    expect(skipped?.total).toBe(3)
    expect(skipped?.counts).toEqual([{ step: 'merge', reason: 'basis-changed', n: 1 }])
  })

  it('一组算一件事：真实原因不在第一步（并进来的那条有疑似密钥、删除那步拦下），第一步记 group 不计，只计第二步的原因 1 处', async () => {
    let w!: World
    w = world(() => [{
      name: 'merge', needsChanges: false,
      run: async (ctx) => {
        const [keeper, merged] = await Promise.all(['mem_a', 'mem_b'].map(async id => (await w.store.get(id, {}))!))
        await ctx.apply(mergePlan({ group: 'g1', keeper, merged: [merged], fused: { content: '合并稿' } }), { isSecret: r => r.id === 'mem_b' })
      },
    }])
    w.state.maxChangeRatio = 1
    await enable(w)
    for (const id of ids.slice(0, 4)) await seed(w, { id })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.items.map(i => i.reason)).toEqual(['group', 'has-secret'])
    expect(skipped?.counts).toEqual([{ step: 'merge', reason: 'has-secret', n: 1 }])
    expect((await w.store.get('mem_b', {}))?.status).toBe('active')
  })

  it('一组算一件事：同一组的操作不连续，各步都记 unsupported，处数只计 1；不分组的照旧一操作一处', async () => {
    let w!: World
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        const [a, b, c] = await Promise.all(['mem_a', 'mem_b', 'mem_c'].map(async id => (await w.store.get(id, {}))!))
        await ctx.apply([
          editOp(a, 'o1', '改甲', { group: 'g1' }), editOp({ ...b, content: '不是现在的' }, 'o2', '改乙'), editOp(c, 'o3', '改丙', { group: 'g1' }),
          editOp({ ...c, content: '不是现在的' }, 'o4', '再改丙'),
        ])
      },
    }])
    w.state.maxChangeRatio = 1
    await enable(w)
    for (const id of ids.slice(0, 4)) await seed(w, { id })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    const skipped = (await rec(w)).lastResult?.skipped
    expect(skipped?.items.map(i => i.reason)).toEqual(['unsupported', 'basis-changed', 'unsupported', 'basis-changed'])
    expect(skipped?.counts).toEqual([{ step: 'edit', reason: 'unsupported', n: 1 }, { step: 'edit', reason: 'basis-changed', n: 2 }])
  })

  it('连带结果、本来没事可做的跳过（isCounted 为假）：明细和总数照记，处数不计', async () => {
    const w = world(() => [{
      name: 'resolve-findings', needsChanges: false,
      run: async (ctx) => {
        ctx.skip({ kind: 'resolve', target: 'e1', reason: 'no-change', isCounted: false })
        ctx.skip({ kind: 'resolve', target: 'e2', reason: 'busy' })
      },
    }])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    expect((await rec(w)).lastResult?.skipped).toEqual({
      items: [{ step: 'resolve-findings', kind: 'resolve', target: 'e1', reason: 'no-change' }, { step: 'resolve-findings', kind: 'resolve', target: 'e2', reason: 'busy' }],
      total: 2,
      counts: [{ step: 'resolve-findings', reason: 'busy', n: 1 }],
    })
  })

  it('只有步骤没做完：总数照记，按原因的处数为空', async () => {
    const w = world(() => [{ name: 'thin', needsChanges: false, run: async (ctx) => { ctx.notDone('layer-incomplete') } }])
    await enable(w)
    await seed(w)
    await runDreams(GLOBAL, auto, w.deps)
    expect((await rec(w)).lastResult?.skipped).toEqual({ items: [{ step: 'thin', kind: 'step', target: 'thin', reason: 'layer-incomplete' }], total: 1, counts: [] })
  })
})

describe('单条撤销一组', () => {
  it('撤一组里的一条回执（采纳稿留下的）：同组的一起撤，组不留半个；回执拿空，条目因采纳稿的报告留着', async () => {
    let w!: World
    w = world(() => [{
      name: 'merge', needsChanges: false,
      run: async (ctx) => {
        const [keeper, merged] = [(await w.store.get('mem_a', {}))!, (await w.store.get('mem_b', {}))!]
        await ctx.apply(mergePlan({ group: 'g1', keeper, merged: [merged], fused: { content: '合并稿' } }))
      },
    }])
    await enable(w)
    await seed(w)
    await seed(w, { id: 'mem_b' })
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    const receipts = await receiptsOfEntry(w.decisions, 'run_1')
    expect(receipts).toHaveLength(2)
    // 撤销只收采纳稿的回执：组里的第二条标成采纳稿留下的（梦境自动的合并组本身撤不了，见 tests/gui/gui-commands-dreams-undo.spec.ts）
    await markAdopted(w.decisions, 'run_1', [receipts[1]!.op])
    const undoDeps = { store: w.store, decisions: w.decisions, snapshots: w.snapshots, ignores: { unignoreIfSame: async () => false }, now: w.deps.now }
    expect(await executeUndo({ decisionId: 'run_1', op: receipts[1]!.op }, { workspacePath: undefined }, undoDeps)).toMatchObject({ kind: 'undone' })
    expect(await w.store.get('mem_a', {})).toMatchObject({ content: '旧正文', status: 'active' })
    expect(await w.store.get('mem_b', {})).toMatchObject({ status: 'active' })
    // 原来条目里不剩回执就移出账本；采纳稿一定带着回看补记报告或下钻稿，条目留着给报告看
    expect((await w.decisions.listSettled()).find(d => d.id === 'run_1')?.changes ?? []).toEqual([])
  })
})

function fullPlan(r: ReviewWorld) {
  const host = r.host
  return dreamsPlan({
    tidy: { store: r.store, checkups: new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>()), maxTopics: () => 30, now: () => NOW, typeRecall: () => 'search' },
    merge: { store: r.store, dreams: r.dreams, decisions: r.decisions, tier: () => 'trust', focusTypes: () => [] },
    checkup: { scan: { store: r.store, decisions: r.decisions, dreams: r.dreams, cache: new InMemoryKvTable<ScanCacheEntry>(), instructions: noInstructions, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), log: quiet, now: () => NOW } },
    drill: { store: r.store, decisions: r.decisions, tier: () => 'trust', focusTypes: () => [], host, noReview: r.noReviewView, maxDrillDowns: () => 5, now: () => NOW },
    resolve: { store: r.store, decisions: r.decisions, dreams: r.dreams, isRunRestored: async () => false, host, noReview: r.noReviewView, memoryRoot: r.root, tier: () => 'trust', focusTypes: () => [], now: () => NOW, log: quiet },
    thin: { store: r.store, snapshots: r.snapshots, historyRetention: () => HISTORY_RETENTION_DEFAULTS, now: () => NOW, log: quiet },
    review: reviewDeps(r),
  })
}

it('没有新变化时手动运行，只有内置体检取模型，选择读不出时整次梦境失败', async () => {
  const r = await newWorld()
  try {
    await r.dreams.setEnabled(W, true)
    const selections = new ModelSelectionStore(new SidecarStore({ root: r.root, schemas: sidecarSchemas }).modelSelections)
    await breakModelSelection(r.root, 'dreams', 'bad-json')
    const resolve = createBackgroundLlmResolver({
      selections, catalog: () => undefined, llmFor: () => r.llm, defaultLlm: () => r.llm,
    })
    const result = await runDreams(W, { by: 'manual' }, { ...runDeps(r), plan: fullPlan(r), resolveLlm: () => resolve('dreams') })
    expect(result.kind).toBe('failed')
    expect(result.steps).toContainEqual({ name: 'organize-index', state: 'skipped' })
    const saved = (await r.dreams.read()).records.get(scopeKey(W))
    expect(saved?.checkup?.closing).toBe('failed')
    expect(saved?.lastResult?.cause).toEqual({ step: 'checkup', kind: 'error', code: 'selection-unreadable' })
    expect(saved?.lastResult?.skipped?.total).toBe(1)
  } finally {
    await dropWorld(r)
  }
})

describe('合并之后的步骤不碰留给下次的保留方', () => {
  it('整条运行计划跑一次：合并写下之后到运行结束，留下的那条记忆文件原文不变', async () => {
    const r = await newWorld()
    try {
      await enableReview(r)
      const keeper = { id: 'mem_a', type: 'preference', name: '提交信息语言', summary: ENGLISH.summary, content: ENGLISH.content }
      const piece = { id: 'mem_b', type: 'preference', name: '提交说明用英文', summary: '提交说明写英文', content: '提交说明也要写英文。' }
      // 在用记忆满 10 条才合并：再放几条不相干的凑够
      const others = Array.from({ length: 8 }, (_, i) => ({ id: `mem_o${i}`, type: 'knowledge', name: `端口${i}`, summary: `服务${i}的端口`, content: `服务${i}监听 ${8000 + i} 端口。` }))
      await seedReview(r, [keeper, piece, ...others])
      const fused = { keep: keeper.id, merge: [piece.id], name: keeper.name, summary: keeper.summary, tags: ['commit'], content: '用户要求提交信息一律用英文写，提交说明也一样。' }
      // 合并把 B 并进 A；逐条整理、回看补记的替身都去改 A（改摘要、补证）；别的步骤按缺省回复，各步照常跑完
      r.reviewReplies.push({ items: [ENGLISH] })
      r.relationReplies.push(relate((_item, memories) => {
        const hit = memories.find(m => m.name === keeper.name)
        return hit === undefined ? { relation: 'new' } : { relation: 'same-holds', target: hit.index }
      }))
      const base = r.llm
      r.llm = {
        model: base.model,
        complete: async (prompt, signal, onUsage) => {
          if (prompt.system.includes('合并成一条')) return JSON.stringify({ merges: [fused] })
          if (prompt.system.includes('"operations"')) return JSON.stringify({ operations: [{ op: 'refresh', id: keeper.id, summary: '整理写的摘要' }] })
          return base.complete(prompt, signal, onUsage)
        },
      }
      const plan = fullPlan(r)
      const fileOf = async () => readFile((await r.store.locate(keeper.id, W))!.filePath, 'utf8')
      // 合并写下之后，每一步做完记下保留方的文件原文
      const seen: Array<[string, string]> = []
      let isMerged = false
      const watched = plan.map((step): DreamsStep => ({
        ...step,
        async run(ctx) {
          await step.run(ctx)
          if (step.name === 'merge-fragments') isMerged = ctx.isHeldForNextRun(keeper.id)
          if (isMerged) seen.push([step.name, await fileOf()])
        },
      }))
      const result = await runDreams(W, { by: 'manual' }, { ...runDeps(r), plan: watched })
      expect(result.kind).toBe('completed')
      // 回看补记确实走到了问关系这一步（补证在它之后）
      expect(r.relationPrompts).toHaveLength(1)
      // 合并起的各步，和各自不改留给下次的那条记忆由什么保证。新增或调整步骤时这里会失败：先确认新步骤不改留给下次的记忆、
      // 配上测试，再更新名单。
      const after = [
        'merge-fragments', // 合并写下保留方之后才留给下次；本测试从它做完起记原文
        'checkup', // 只写账本和缓存，不写记忆文件：靠本测试
        'investigate', // 这次留给下次的保留方不在线索里，也不能作为修改目标
        'drill-down', // dreams-drill.spec.ts「留给下次运行的记忆这次不交给模型」
        'resolve-findings', // dreams-tiers.spec.ts「这次运行前面的步骤把一条留给下次」、dreams-checkup.spec.ts「体检查出的矛盾牵涉这次留给下次的那条」
        'session-review', // session-review-write.spec.ts「同一次运行里刚合并的保留方」两条，和本测试
        'tidy-memories', // dreams-merge.spec.ts「这次运行合并过的存活那条不进后面的逐条整理」、dreams-tiers.spec.ts「纠错：改写旧的一方」，和本测试
        'thin-history', // 只删历史版本文件，不写记忆文件：靠本测试
      ]
      expect(plan.slice(plan.findIndex(s => s.name === 'merge-fragments')).map(s => s.name)).toEqual(after)
      expect(seen.map(([name]) => name)).toEqual(after)
      const [, merged] = seen[0]!
      expect(merged).toContain(fused.content)
      expect(seen.filter(([, text]) => text !== merged).map(([name]) => name)).toEqual([])
    } finally {
      await dropWorld(r)
    }
  })
})

describe('维护这一步：主题数快到上限时去掉空主题', () => {
  let root = ''
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-dreams-empty-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  /** 真文件的存储，带派生库；运行计划是维护加整理主题索引，模型缺省回空操作。 */
  function fileWorld() {
    const w = world()
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const index = new DerivedIndex({ path: join(root, '.state', 'derived.sqlite'), log: quiet })
    const store = new MemoryStore(new FileTable({ root, stats, index, log: quiet, now: () => T0 }), quiet, stats)
    const limit = { maxTopics: 30 }
    const tidy = { store, checkups: new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>()), maxTopics: () => limit.maxTopics, now: () => T0, typeRecall: () => 'search' as const }
    w.state.resolved = { llm: { complete: async () => JSON.stringify({ operations: [] }) }, isSelected: true, fellBack: false } as ResolvedLlm
    const deps: DreamsRunDeps = { ...w.deps, store, plan: [maintainStep(tidy), organizeIndexStep(tidy)] }
    const dir = join(root, GLOBAL_DIR)
    const pages = async () => (await readdir(join(dir, INDEX_DIR, INDEX_TOPICS_DIR))).sort()
    const topicNames = async () => readIndex((await store.readIndex(GLOBAL))!).topics.map(t => t.name)
    return { ...w, store, index, limit, deps, dir, pages, topicNames }
  }
  type FileWorld = ReturnType<typeof fileWorld>
  async function seedMemories(w: FileWorld, ids: readonly string[]) {
    for (const id of ids) await w.store.create(record({ id, name: `${id}的名称`, summary: `${id}的摘要`, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  }

  it('软删、彻底删除、手删文件各删光一个主题：一次运行后三页和入口三节都没了，MEMORY.md、主题分组、派生库里也没有', async () => {
    const w = fileWorld()
    await enable(w)
    w.limit.maxTopics = 5
    await seedMemories(w, ['m_a', 'm_b', 'm_c', 'm_d', 'm_e'])
    await writeTopicIndex(w.dir, [
      { name: '甲', about: '甲的说明', members: ['m_a'] }, { name: '乙', about: '乙的说明', members: ['m_b'] }, { name: '丙', about: '丙的说明', members: ['m_c'] },
      { name: '丁', about: '丁的说明', members: ['m_d'] }, { name: '戊', about: '戊的说明', members: ['m_e'] },
    ])
    await w.store.maintain(GLOBAL)
    await w.store.softDelete({ id: 'm_b' })
    await w.store.hardDelete({ id: 'm_c' })
    await rm((await w.store.locate('m_d', {}))!.filePath)
    // 手删文件不经过插件：这一页在跑之前索引里还有它的行，只有维护能清掉
    expect(readIndex((await w.store.readIndex(GLOBAL))!).topics.find(t => t.name === '丁')?.memberIds).toEqual(['m_d'])
    const maintain = vi.spyOn(w.store, 'maintain')

    const r = await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(r.kind).toBe('completed')
    expect(await w.topicNames()).toEqual(['甲', '戊'])
    expect(await w.pages()).toEqual(['_unsorted.md', 't0.md', 't4.md'])
    const entry = await readFile(join(w.dir, INDEX_DIR, INDEX_ENTRY_FILE), 'utf8')
    for (const name of ['乙', '丙', '丁']) expect(entry).not.toContain(`${name}的说明`)
    const projection = await readFile(join(w.dir, INDEX_FILE), 'utf8')
    for (const name of ['乙', '丙', '丁']) expect(projection).not.toContain(`## [${name}]`)
    expect(projection).toContain('## [甲]')
    const groups = await readScopeTopics(w.store, GLOBAL)
    if (groups === 'unreadable') throw new Error('主题分组读不出')
    expect(groups.groups.map(g => g.name)).toEqual(['甲', '戊', '未整理'])
    expect(w.index.topicPages(w.dir).map(p => p.page).sort()).toEqual(['_unsorted.md', 't0.md', 't4.md'])
    // 去掉过页：再维护一次
    expect(maintain).toHaveBeenCalledTimes(2)
    // 不记回执：账本里没有条目
    expect(await w.decisions.listSettled()).toEqual([])
    expect(await w.decisions.list()).toEqual([])
    w.index.close()
  })

  it('没有新变化、上次也做完了、主题数已到线：自动运行照样去掉（整理主题索引那一步跳过），手动立即运行也一样', async () => {
    const w = fileWorld()
    await enable(w)
    w.limit.maxTopics = 3
    await seedMemories(w, ['m_a'])
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }])
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    // 只改主题：手建两个空主题，记忆内容一点没变
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', members: [] }, { name: '丙', members: [] }])
    w.state.now += 8 * DAY
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.steps).toEqual([{ name: 'maintain', state: 'done' }, { name: 'organize-index', state: 'skipped' }])
    expect(await w.topicNames()).toEqual(['甲'])

    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', members: [] }, { name: '丙', members: [] }])
    w.state.now += DAY
    const manual = await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(manual.steps).toEqual([{ name: 'maintain', state: 'done' }, { name: 'organize-index', state: 'skipped' }])
    expect(await w.topicNames()).toEqual(['甲'])
    w.index.close()
  })

  it('模型调用抛错、作用域里在用记忆为 0：到线时空页照样去掉，MEMORY.md 重新生成', async () => {
    const w = fileWorld()
    await enable(w)
    w.limit.maxTopics = 2
    w.state.resolved = { llm: { complete: async () => { throw new Error('模型不可用') } }, isSelected: true, fellBack: false } as ResolvedLlm
    await seedMemories(w, ['m_a'])
    await writeTopicIndex(w.dir, [{ name: '甲', about: '甲的说明', members: ['m_a'] }, { name: '乙', about: '乙的说明', members: [] }])
    await w.store.maintain(GLOBAL)
    await w.store.softDelete({ id: 'm_a' })
    expect(await readFile(join(w.dir, INDEX_FILE), 'utf8')).toContain('## [乙]')
    await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(await w.topicNames()).toEqual([])
    const projection = await readFile(join(w.dir, INDEX_FILE), 'utf8')
    expect(projection).not.toContain('## [甲]')
    expect(projection).not.toContain('## [乙]')
    w.index.close()
  })

  it('没到线、没去掉任何页：维护只跑一次，空主题留着', async () => {
    const w = fileWorld()
    await enable(w)
    await seedMemories(w, ['m_a'])
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', members: [] }])
    const maintain = vi.spyOn(w.store, 'maintain')
    await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(maintain).toHaveBeenCalledTimes(1)
    expect(await w.topicNames()).toEqual(['甲', '乙'])
    w.index.close()
  })

  it('索引读不出（主题页目录换成文件）：维护这一步照常做完，不抛', async () => {
    const w = fileWorld()
    await enable(w)
    w.limit.maxTopics = 1
    await seedMemories(w, ['m_a'])
    await breakTopicIndex(w.dir)
    const r = await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(r.steps[0]).toEqual({ name: 'maintain', state: 'done' })
    w.index.close()
  })

  it('梦境关着：自动运行不跑，主题数到线也不去', async () => {
    const w = fileWorld()
    w.limit.maxTopics = 2
    await seedMemories(w, ['m_a'])
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', members: [] }])
    const removeEmptyTopics = vi.spyOn(w.store, 'removeEmptyTopics')
    const r = await runDreams(GLOBAL, auto, w.deps)
    expect(r.steps).toEqual([])
    expect(removeEmptyTopics).not.toHaveBeenCalled()
    expect(await w.topicNames()).toEqual(['甲', '乙'])
    w.index.close()
  })

  it('手动「整理一次索引」：主题数到线也不去空主题', async () => {
    const w = fileWorld()
    await seedMemories(w, ['m_a'])
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', members: [] }])
    const llm = { model: 'stub', complete: async () => JSON.stringify({ operations: [] }) }
    const r = await runOrganize({ scope: GLOBAL, llm }, {
      store: w.store, decisions: w.decisions, checkups: new CheckupRecordStore(new InMemoryKvTable<CheckupRecord>()), interval: () => () => {}, maxTopics: 2, now: () => T0, log: quiet,
    })
    expect(r.kind).toBe('done')
    expect(await w.topicNames()).toEqual(['甲', '乙'])
    w.index.close()
  })

  it('去掉后用原名保存：建新页，上限按剩下的页算', async () => {
    const w = fileWorld()
    await enable(w)
    w.limit.maxTopics = 3
    await seedMemories(w, ['m_a', 'm_b'])
    await writeTopicIndex(w.dir, [{ name: '甲', members: ['m_a'] }, { name: '乙', about: '乙原来的说明', members: [] }, { name: '丙', members: ['m_b'] }])
    await runDreams(GLOBAL, { by: 'manual' }, w.deps)
    expect(await w.topicNames()).toEqual(['甲', '丙'])
    const outcome = await w.store.applyIndexOp(GLOBAL, { kind: 'assign', memoryIds: ['m_b'], from: '丙', to: '乙' }, { maxTopics: 3 })
    expect(outcome.kind).toBe('applied')
    const files = (await w.store.readIndex(GLOBAL))!
    const reborn = readIndex(files).topics.find(t => t.name === '乙')!
    expect(reborn.memberIds).toEqual(['m_b'])
    expect(reborn.about).toBe('')
    expect(files.entry).not.toContain('乙原来的说明')
    w.index.close()
  })
})

describe('没做完的原因', () => {
  /** 调一次模型的步骤；模型由 state.resolved 给。 */
  const asking = (name = 'ask'): DreamsStep => ({ name, needsChanges: false, run: async (ctx) => { await (await ctx.llm()).complete({ system: 's', user: 'u' }) } })
  const cause = async (w: World) => (await rec(w)).lastResult?.cause

  it('模型调用报 API key 无效（AUTH）：按出错收、连续出错加一，原因带宿主错误码、不留原话；补好凭据后立即运行当场恢复', async () => {
    const w = world(() => [asking()])
    await enable(w)
    w.state.resolved = failingModel(hostError('AUTH', `401 key ${FAKE_SECRET.sk}`))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    const saved = await rec(w)
    expect(saved.failure?.count).toBe(1)
    expect(saved.unfinished?.reason).toBe('failed')
    expect(saved.lastResult?.cause).toEqual({ step: 'ask', kind: 'model-error', hostCode: 'AUTH' })
    w.state.resolved = { llm: { complete: async () => 'ok' }, isSelected: true, fellBack: false }
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    const recovered = await rec(w)
    expect(recovered.failure).toBeUndefined()
    expect(recovered.lastResult?.cause).toBeUndefined()
  })

  describe('凭据类和网络类失败后的自动重试：1 小时、24 小时、等一个周期', () => {
    const HOUR = 3_600_000
    /** 把时钟拨到最近一次失败之后 offset 毫秒，自动跑一次。 */
    const autoAfter = async (w: World, offset: number) => {
      w.state.now = (await rec(w)).failure!.failedAt + offset
      return (await runDreams(GLOBAL, auto, w.deps)).kind
    }

    for (const code of ['AUTH', 'TRANSPORT']) {
      it(`模型连续报 ${code}：第 1 次失败后 1 小时再试，第 2 次失败后 23 小时还不到、24 小时再试，第 3 次失败后 24 小时还不到`, async () => {
        const w = world(() => [asking()])
        await enable(w)
        w.state.resolved = failingModel(hostError(code))
        expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
        expect(await autoAfter(w, HOUR)).toBe('failed')
        expect((await rec(w)).failure?.count).toBe(2)
        expect(await autoAfter(w, 23 * HOUR)).toBe('not-due')
        expect(await autoAfter(w, 24 * HOUR)).toBe('failed')
        expect((await rec(w)).failure?.count).toBe(3)
        // 第 3 次之后等一个周期（默认 7 天），24 小时还不到
        expect(await autoAfter(w, 24 * HOUR)).toBe('not-due')
      })
    }

    it('对照：模型连续被限流（RATE_LIMIT），第 2 次失败后照旧 1 小时再试', async () => {
      const w = world(() => [asking()])
      await enable(w)
      w.state.resolved = failingModel(hostError('RATE_LIMIT'))
      expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
      expect(await autoAfter(w, HOUR)).toBe('failed')
      expect((await rec(w)).failure?.count).toBe(2)
      expect(await autoAfter(w, HOUR)).toBe('failed')
      expect((await rec(w)).failure?.count).toBe(3)
    })
  })

  it('模型调用被限流、原话里带密钥：按出错收、连续出错加一，原因带宿主错误码，原话已遮盖并截到 200 字', async () => {
    const w = world(() => [asking()])
    await enable(w)
    w.state.resolved = failingModel(hostError('RATE_LIMIT', `429 too many requests for ${FAKE_SECRET.sk} ${'x'.repeat(400)}`))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect((await rec(w)).failure?.count).toBe(1)
    const saved = (await cause(w))!
    expect(saved).toMatchObject({ step: 'ask', kind: 'model-error', hostCode: 'RATE_LIMIT' })
    expect(saved.message).toMatch(/^429 too many requests for \[已隐藏\] x+$/)
    expect(saved.message).toHaveLength(200)
    expect(saved.message).not.toContain(FAKE_SECRET.sk)
  })

  it('第一步之前插件自己出错（范围读不全）：原因记成运行出错，原话已遮盖，不带步骤', async () => {
    const w = world(() => [asking()])
    await enable(w)
    const read = w.store.readRaw.bind(w.store)
    vi.spyOn(w.store, 'readRaw').mockImplementation(async (scope, opts) => ({ ...(await read(scope, opts)), listedUnread: [`/m/${FAKE_SECRET.sk}.md`], quarantined: [{ path: '/x.md', reason: 'bad' }] as never }))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    const saved = (await cause(w))!
    expect(saved).toEqual({ kind: 'error', message: '这个范围的记忆读不全，读不到：/m/[已隐藏].md' })
  })

  it('步骤报了没做成、之后没有异常：原因是第一处没做成，带步骤名', async () => {
    const w = world(() => [
      { name: 'session-review', needsChanges: false, run: async (ctx) => { ctx.fail('review-failed'); ctx.fail('second') } },
      { name: 'later', needsChanges: false, run: async (ctx) => { ctx.fail('third') } },
    ])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(await cause(w)).toEqual({ step: 'session-review', kind: 'error', code: 'review-failed' })
  })

  it('步骤先报没做成、后抛普通错误：原因是后抛的那个错误', async () => {
    const w = world(() => [
      { name: 'first', needsChanges: false, run: async (ctx) => { ctx.fail('review-failed') } },
      { name: 'boom', needsChanges: false, run: async () => { throw new Error('写坏了') } },
    ])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(await cause(w)).toEqual({ step: 'boom', kind: 'error', message: '写坏了' })
  })

  it('步骤先报没做成、后在模型调用里报 AUTH：按出错收，原因是 AUTH', async () => {
    const w = world(() => [
      { name: 'first', needsChanges: false, run: async (ctx) => { ctx.fail('review-failed') } },
      asking('second'),
    ])
    await enable(w)
    w.state.resolved = failingModel(hostError('AUTH'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(await cause(w)).toEqual({ step: 'second', kind: 'model-error', hostCode: 'AUTH' })
  })

  it('步骤先报没做成、之后让路：按让路收，不带原因', async () => {
    let w!: World
    w = world(() => [
      { name: 'first', needsChanges: false, run: async (ctx) => { ctx.fail('review-failed'); w.state.activity.set('/proj/b', running(w.state.now)) } },
      { name: 'second', needsChanges: false, run: async () => {} },
    ])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('yielded')
    const saved = await rec(w)
    expect(saved.lastResult?.kind).toBe('yielded')
    expect(saved.lastResult).not.toHaveProperty('cause')
  })

  it('没选过模型、宿主也没有默认模型：按模型用不了收，原因是没有模型，不带 code，不计连续出错', async () => {
    const w = world(() => [asking()])
    await enable(w)
    w.state.resolved = { llm: null, isSelected: false, fellBack: false }
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('model-unavailable')
    expect((await rec(w)).failure).toBeUndefined()
    expect(await cause(w)).toEqual({ step: 'ask', kind: 'no-model' })
  })

  it.each([
    ['写锁等超时', () => new RootLockTimeoutError(10_000)],
    ['磁盘满了', () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })],
  ])('步骤里（不在模型调用里）%s：原因记成运行出错，不带宿主错误码，按出错收', async (_name, make) => {
    const w = world(() => [{ name: 'write', needsChanges: false, run: async (ctx) => { await (await ctx.llm()).complete({ system: 's', user: 'u' }); throw make() } }])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    const saved = (await cause(w))!
    expect(saved).toMatchObject({ step: 'write', kind: 'error' })
    expect(saved).not.toHaveProperty('hostCode')
    expect(saved.message).toBeDefined()
  })

  it('前一步吞掉了模型调用的 AUTH、后一步抛同一个码的另一个错误：后者不在模型调用里，按出错收', async () => {
    const w = world(() => [
      { name: 'swallow', needsChanges: false, run: async (ctx) => { await (await ctx.llm()).complete({ system: 's', user: 'u' }).catch(() => undefined) } },
      { name: 'boom', needsChanges: false, run: async () => { throw hostError('AUTH', '不是模型调用') } },
    ])
    await enable(w)
    w.state.resolved = failingModel(hostError('AUTH'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(await cause(w)).toEqual({ step: 'boom', kind: 'error', message: '不是模型调用' })
  })

  it('插件自己的错误原话很长：已遮盖并截到 200 字', async () => {
    const w = world(() => [{ name: 'boom', needsChanges: false, run: async () => { throw new Error(`写坏了 ${FAKE_SECRET.sk} ${'y'.repeat(400)}`) } }])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    const saved = (await cause(w))!
    expect(saved).toMatchObject({ step: 'boom', kind: 'error' })
    expect(saved.message).toMatch(/^写坏了 \[已隐藏\] y+$/)
    expect(saved.message).toHaveLength(200)
  })

  it('模型调用抛的错不带错误码（宿主报 aborted 这类）：仍记成模型调用出错，带原话，按出错收', async () => {
    const w = world(() => [asking()])
    await enable(w)
    w.state.resolved = failingModel(new Error('aborted'))
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
    expect(await cause(w)).toEqual({ step: 'ask', kind: 'model-error', message: 'aborted' })
  })

  it('写进真实的梦境表后读回：原因还在，形状没被读端丢掉', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-dreams-cause-'))
    try {
      const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
      const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
      const w = world(() => [asking()])
      w.deps.dreams = dreams
      await dreams.setEnabled('all', true)
      w.state.resolved = failingModel(hostError('RATE_LIMIT', '429 too many requests'))
      expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('failed')
      expect((await dreams.read()).records.get('global')?.lastResult?.cause).toEqual({ step: 'ask', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' })
      w.state.now += 3_600_000
      w.state.resolved = { llm: null, isSelected: false, fellBack: true, reason: 'provider-gone' }
      expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('model-unavailable')
      const state = await dreams.read()
      expect(state.isComplete).toBe(true)
      expect(state.records.get('global')?.lastResult?.cause).toEqual({ step: 'ask', kind: 'no-model' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('做完的运行不带原因', async () => {
    const w = world(() => [asking()])
    await enable(w)
    expect((await runDreams(GLOBAL, auto, w.deps)).kind).toBe('completed')
    expect((await rec(w)).lastResult).not.toHaveProperty('cause')
  })
})

describe('每次运行的结局记在它自己的批次条目上', () => {
  const manual: DreamsRunOptions = { by: 'manual' }
  type Ctx = Parameters<DreamsStep['run']>[0]
  /**
   * 两步的运行：第一步先改一下 mem_a（条目因此建起来；isEditing 为假时不改），再做 afterEdit（缺省什么都不做）；
   * 第二步什么都不做，第一步里有会话开始跑时在它之前让路。
   */
  function staged() {
    const holder = { seq: 0, isEditing: true, afterEdit: async (_ctx: Ctx) => {} }
    let w!: World
    w = world(() => [{
      name: 'edit', needsChanges: false,
      run: async (ctx) => {
        if (holder.isEditing) {
          const a = (await w.store.get('mem_a', {}))!
          await ctx.apply([editOp(a, `o${++holder.seq}`, `第 ${holder.seq} 次改的`)])
        }
        await holder.afterEdit(ctx)
      },
    }, { name: 'after', needsChanges: false, run: async () => {} }])
    // 没做完的几次接着扣名额：这里每次都要改得下
    w.state.maxChangeRatio = 10
    return { w, holder }
  }
  const asksModel = async (ctx: Ctx) => { await (await ctx.llm()).complete({ system: 's', user: 'u' }) }
  const runOf = async (w: World, id: string) => {
    const r = await readDreamsReport({ kind: 'all' }, { store: w.store, decisions: w.deps.decisions, snapshots: w.snapshots, checkups: { isInProgress: async () => false }, dreams: w.dreams })
    if (r.status !== 'ready') throw new Error('报告应当读得出')
    return r.runs.find(run => run.entryId === id)
  }
  const endOf = async (w: World, id: string) => (await w.deps.decisions.listSettled()).find(d => d.id === id)?.dreamsEnd

  it('中途出错、下一次做完：前一次仍是中途停下、原因是出错，带具体原因', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    w.state.resolved = failingModel(hostError('RATE_LIMIT', '429 too many requests'))
    holder.afterEdit = asksModel
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    holder.afterEdit = async () => {}
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    const first = await runOf(w, 'run_1')
    expect(first).toMatchObject({ state: 'partial', stopReason: 'failed', stopCause: { step: 'edit', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' } })
    expect(await runOf(w, 'run_2')).toMatchObject({ state: 'finished' })
    expect(await runOf(w, 'run_2')).not.toHaveProperty('stopReason')
  })

  it('中途出错、下一次也出错且没建条目：前一次仍是中途停下、原因是出错', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async () => { throw new Error('写坏了') }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    holder.isEditing = false
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    expect((await rec(w)).unfinished?.entryIds).toEqual([])
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'failed', stopCause: { step: 'edit', kind: 'error', message: '写坏了' } })
  })

  it('让路后下一次做完：前一次是中途停下、原因是让路，不带具体原因', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async () => { w.state.activity.set('/proj/b', running(w.state.now)) }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('yielded')
    w.state.activity.clear()
    holder.afterEdit = async () => {}
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    const first = await runOf(w, 'run_1')
    expect(first).toMatchObject({ state: 'partial', stopReason: 'yielded' })
    expect(first).not.toHaveProperty('stopCause')
  })

  it('一步先报没做成、之后让路：结局是让路，条目上的结局和上次结果都不带原因', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async (ctx) => { ctx.fail('review-failed'); w.state.activity.set('/proj/b', running(w.state.now)) }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('yielded')
    const end = await endOf(w, 'run_1')
    expect(end).toMatchObject({ state: 'partial', reason: 'yielded' })
    expect(end).not.toHaveProperty('cause')
    expect((await rec(w)).lastResult).not.toHaveProperty('cause')
  })

  it('进程中途退出（只记了开始）：下一次收尾时补记成中途停下、原因是进程退出，时刻取上次停下的时刻', async () => {
    const { w } = staged()
    await enable(w)
    await seed(w)
    // 模拟进程退出：条目收尾和结果记录都没发生
    vi.spyOn(w.decisions, 'finishChangeRun').mockRejectedValue(new Error('进程没了'))
    vi.spyOn(w.dreams, 'stop').mockResolvedValue(false)
    await runDreams(GLOBAL, manual, w.deps)
    vi.restoreAllMocks()
    const stopped = (await rec(w)).unfinished!
    expect(stopped).toMatchObject({ runId: 'run_1', reason: 'lost' })
    expect(await endOf(w, 'run_1')).toBeUndefined()
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    expect(await endOf(w, 'run_1')).toEqual({ state: 'partial', reason: 'lost', at: stopped.stoppedAt })
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'lost' })
  })

  it('更早留下、一路带过来的条目：补记成中途停下，不带原因（真实原因已被后来的盖掉）', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async () => w.state.lose?.()
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('lost')
    // 又一次记了开始就没了：上一次的条目带进这一次的记录
    await w.dreams.begin(GLOBAL, 'restart', w.state.now)
    expect((await rec(w)).unfinished?.entryIds).toEqual(['run_1', 'restart'])
    holder.afterEdit = async () => {}
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    const end = await endOf(w, 'run_1')
    expect(end).toEqual({ state: 'partial', at: expect.any(Number) })
    const first = await runOf(w, 'run_1')
    expect(first).toMatchObject({ state: 'partial' })
    expect(first).not.toHaveProperty('stopReason')
  })

  it('中途出错写下了结局，之后单撤其中一项：结局还在，报告仍是中途停下', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    await seed(w, { id: 'mem_b' })
    holder.afterEdit = async (ctx) => {
      await ctx.apply([editOp((await w.store.get('mem_b', {}))!, 'ob', '梦境改的 b')])
      throw new Error('写坏了')
    }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    const end = await endOf(w, 'run_1')
    expect(end).toMatchObject({ state: 'partial', reason: 'failed' })
    const receipts = await receiptsOfEntry(w.decisions, 'run_1')
    await markAdopted(w.decisions, 'run_1', [receipts[1]!.op])
    const undoDeps = { store: w.store, decisions: w.decisions, snapshots: w.snapshots, ignores: { unignoreIfSame: async () => false }, now: w.deps.now }
    expect(await executeUndo({ decisionId: 'run_1', op: receipts[1]!.op }, { workspacePath: undefined }, undoDeps)).toMatchObject({ kind: 'undone' })
    expect(await endOf(w, 'run_1')).toEqual(end)
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'failed' })
  })

  it('旧条目（没有结局）：按梦境记录推，和升级前一样（下一次做完后变成做完了）', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async () => { throw new Error('写坏了') }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    const { dreamsEnd: _end, ...old } = (await w.pending.get('run_1'))!
    await w.pending.put('run_1', old)
    const before = await runOf(w, 'run_1')
    expect(before).toMatchObject({ state: 'partial', stopReason: 'failed' })
    expect(before).not.toHaveProperty('stopCause')
    holder.afterEdit = async () => {}
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'finished' })
  })

  it('做完的运行：条目上记做完了，不带原因，报告写做完了', async () => {
    const { w } = staged()
    await enable(w)
    await seed(w)
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    expect(await endOf(w, 'run_1')).toEqual({ state: 'finished', at: (await rec(w)).lastResult!.endedAt })
    const run = await runOf(w, 'run_1')
    expect(run).toMatchObject({ state: 'finished' })
    expect(run).not.toHaveProperty('stopReason')
  })

  it('下钻报告记不上：条目上记中途停下（出错），报告同样', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async (ctx) => { ctx.drillLog.used = 1 }
    vi.spyOn(w.decisions, 'recordDrillReport').mockRejectedValue(new Error('disk'))
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    expect(await endOf(w, 'run_1')).toMatchObject({ state: 'partial', reason: 'failed' })
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'failed' })
  })

  it('还有没做完的组、收尾原样返回不写：条目没有结局，报告按记录推；下次收尾时整条移出账本', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    holder.afterEdit = async () => {
      // 一组的第一步撤回了、组的标记还留着（拿掉标记那一步没做成）：条目上没有回执，只剩没做完的组
      const entry = (await w.pending.get('run_1'))!
      await w.pending.put('run_1', { ...entry, changes: [], openGroups: ['g1'] })
      throw new Error('写坏了')
    }
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    const entry = (await w.decisions.listSettled()).find(d => d.id === 'run_1')!
    expect(entry).toMatchObject({ changes: [], openGroups: ['g1'] })
    expect(entry.receipts).toBeUndefined()
    expect(entry.dreamsEnd).toBeUndefined()
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'failed' })
    // 下一次撤空这个组、关组，条目随之移出账本，不留下没有结局的条目
    holder.afterEdit = async () => {}
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
    expect(await w.pending.get('run_1')).toBeUndefined()
  })

  it('模型调用报 AUTH（之前改过一条）：报告里这次是中途停下、原因是出错，带具体原因', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    w.state.resolved = failingModel(hostError('AUTH'))
    holder.afterEdit = asksModel
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'failed', stopCause: { step: 'edit', kind: 'model-error', hostCode: 'AUTH' } })
  })

  it('解析不出模型、没选过模型（之前改过一条）：报告里这次是中途停下、原因是模型用不了，原因是没有模型', async () => {
    const { w, holder } = staged()
    await enable(w)
    await seed(w)
    w.state.resolved = { llm: null, isSelected: false, fellBack: false }
    holder.afterEdit = asksModel
    expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('model-unavailable')
    expect(await runOf(w, 'run_1')).toMatchObject({ state: 'partial', stopReason: 'model-unavailable', stopCause: { step: 'edit', kind: 'no-model' } })
  })

  it('写进真实的账本后读回：本次写的（做完、中途停下带原因）和补记的结局都还在', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-dreams-end-'))
    try {
      const sidecar = new SidecarStore({ root, schemas: sidecarSchemas })
      const { w, holder } = staged()
      w.deps.decisions = new PendingDecisionsStore(sidecar.pending)
      await enable(w)
      await seed(w)
      w.state.resolved = failingModel(hostError('RATE_LIMIT', '429 too many requests'))
      holder.afterEdit = asksModel
      expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('failed')
      holder.afterEdit = async () => w.state.lose?.()
      expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('lost')
      holder.afterEdit = async () => {}
      expect((await runDreams(GLOBAL, manual, w.deps)).kind).toBe('completed')
      const listing = await w.deps.decisions.listSettledChecked()
      expect(listing.isComplete).toBe(true)
      const endIn = (id: string) => listing.entries.find(d => d.id === id)?.dreamsEnd
      expect(endIn('run_1')).toEqual({ state: 'partial', reason: 'failed', at: expect.any(Number), cause: { step: 'edit', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' } })
      expect(endIn('run_2')).toEqual({ state: 'partial', reason: 'lost', at: expect.any(Number) })
      expect(endIn('run_3')).toEqual({ state: 'finished', at: expect.any(Number) })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('运行前快照：一串运行拍一份', () => {
  let root = ''
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-dreams-snap-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  /**
   * 真文件的存储；运行计划是「改一条」（shouldEdit 时改 mem_a，yieldsAfterEdit 时改完有会话开始跑；asksModel 时先经梦境各步共用的
   * ask 问一次模型，系统提示词是 STEP_SYSTEM；fails 时最后抛错；每次都记下拿到的注意事项）加一步空的（之前查让路）。
   */
  function snapWorld() {
    const w = world()
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const store = new MemoryStore(new FileTable({ root, stats, log: quiet, now: () => T0 }), quiet, stats)
    const switches = { isEnabled: true, shouldEdit: false, yieldsAfterEdit: 0, edits: 0, asksModel: false, fails: false, notes: [] as Array<string | undefined> }
    const preRunSnapshots = new DreamSnapshots({
      dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions: w.deps.decisions, atomicWrite,
      retentionMs: () => 14 * DAY, isEnabled: () => switches.isEnabled, now: () => w.state.now, log: quiet,
    })
    const edit: DreamsStep = {
      name: 'edit', needsChanges: false,
      async run(ctx) {
        switches.notes.push(ctx.restoreNote)
        if (switches.asksModel) await ask(await ctx.llm(), { system: STEP_SYSTEM, user: '这一批' }, raw => raw, ctx)
        if (switches.fails) throw new Error('这一步出错')
        if (!switches.shouldEdit) return
        // 改动量上限按一串累计：每次改还没改过的一条
        const target = (await store.get(EDIT_ORDER[switches.edits++ % EDIT_ORDER.length]!, {}))!
        await ctx.apply([editOp(target, `o_${w.state.now}`, `改于 ${w.state.now}`)])
        if (switches.yieldsAfterEdit > 0) {
          switches.yieldsAfterEdit--
          w.state.activity.set('/proj/b', running(T0 - 5))
        }
      },
    }
    const after: DreamsStep = { name: 'after', needsChanges: false, async run() {} }
    const deps = { ...w.deps, store, preRunSnapshots, plan: [edit, after] } satisfies DreamsRunDeps
    const dir = join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR, createHash('sha1').update('global').digest('hex'))
    const files = async () => (await readdir(dir).catch(() => [] as string[])).sort()
    const note = async (chainId: string) => JSON.parse(await readFile(join(dir, `${chainId}.json`), 'utf8')) as Record<string, unknown>
    return { ...w, store, switches, deps, dir, files, note, dreamSnapshots: () => preRunSnapshots }
  }
  const EDIT_ORDER = ['mem_a', 'mem_b', 'mem_c']
  /** 「改一条」那一步问模型时原样的系统提示词。 */
  const STEP_SYSTEM = '## 任务\n改一条记忆。'
  /** 一份解析不了的记忆文件：按范围读时读不全。 */
  const BROKEN = '---\nname: [\n---\n坏的'
  async function seedA(w: ReturnType<typeof snapWorld>) {
    for (const [id, name] of [['mem_a', '甲'], ['mem_b', '乙'], ['mem_c', '丙']] as const) {
      await w.store.create(record({ id, name, content: '原来的', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    }
  }

  it('改了一条之后让路、两次，再做完：三次运行只拍一份包，说明里是三个运行 id；包里是第一次运行开始前的样子', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    w.switches.shouldEdit = true
    w.switches.yieldsAfterEdit = 2
    const before = await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    expect(await w.note('run_1')).toMatchObject({ runIds: ['run_1', 'run_2', 'run_3'], count: 3 })
    const packed = new Map<string, string>()
    for await (const e of tarEntries(createReadStream(join(w.dir, 'run_1.tgz')).pipe(createGunzip()))) packed.set(e.path, e.data.toString('utf8'))
    expect(packed.get(`${GLOBAL_DIR}/甲.md`)).toBe(before)
    expect(await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')).not.toBe(before)
    // 运行报告给每个批次条目带上它那一串的 id（界面按它合成一项）
    const report = await readDreamsReport(GLOBAL, {
      store: w.store, decisions: w.deps.decisions, snapshots: w.snapshots, checkups: { isInProgress: async () => false }, dreams: w.dreams, chains: w.deps.preRunSnapshots!,
    })
    if (report.status !== 'ready') throw new Error('报告应当读得出')
    expect(report.runs.map(r => [r.entryId, r.chain])).toEqual([['run_3', 'run_1'], ['run_2', 'run_1'], ['run_1', 'run_1']])
    // 做完之后再跑是新的一串
    w.state.now += DAY
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect((await w.files()).filter(f => f.endsWith('.tgz'))).toEqual(['run_1.tgz', 'run_4.tgz'])
  })

  /** 甲的记忆文件改坏：frontmatter 里多一行不合法的 YAML，id 和别的字段照旧。返回改坏前的原文。 */
  async function breakA(): Promise<string> {
    const path = join(root, GLOBAL_DIR, '甲.md')
    const good = await readFile(path, 'utf8')
    await writeFile(path, good.replace(/^---\n/, '---\nbad: [unclosed\n'))
    return good
  }

  /** 这份包里甲的记忆文件原文。 */
  async function packedA(path: string): Promise<string | undefined> {
    for await (const e of tarEntries(createReadStream(path).pipe(createGunzip()))) if (e.path === `${GLOBAL_DIR}/甲.md`) return e.data.toString('utf8')
    return undefined
  }

  it('拍包前读全了、锁外复制之前甲被改坏：这次按读不全收掉，不留包（也不留临时包）；修好后下一次运行重拍，包里是好的', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    const readRaw = w.store.readRaw.bind(w.store)
    let good: string | undefined
    // 完整性检查（连归档整读一遍）刚读完，用户手改坏了甲
    vi.spyOn(w.store, 'readRaw').mockImplementation(async (...args: Parameters<typeof w.store.readRaw>) => {
      const out = await readRaw(...args)
      if (good === undefined && args[1]?.includeArchive === true) good = await breakA()
      return out
    })
    w.switches.shouldEdit = true
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
    expect(await w.files()).toEqual(['run_1.json'])
    expect(w.switches.edits).toBe(0)
    await writeFile(join(root, GLOBAL_DIR, '甲.md'), good!)
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    expect(await packedA(join(w.dir, 'run_1.tgz'))).toBe(good)
  })

  it('锁外复制时甲是好的、锁内复核之前被改坏（重读到的是坏的）：这次按读不全收掉，不留包（也不留临时包）', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    const writeSection = w.store.writeSection.bind(w.store)
    let isBroken = false
    // 复制完、进写入段做锁内复核之前（临时包已经写成）：用户手改坏了甲
    vi.spyOn(w.store, 'writeSection').mockImplementation(async (fn) => {
      if (!isBroken && (await readdir(w.dir).catch(() => [] as string[])).some(n => n.includes('.tgz.tmp-'))) {
        isBroken = true
        await breakA()
      }
      return writeSection(fn)
    })
    w.switches.shouldEdit = true
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
    expect(isBroken).toBe(true)
    expect(await w.files()).toEqual(['run_1.json'])
    expect(w.switches.edits).toBe(0)
  })

  it('第一次读不全：不拍、不往下做；修好后续跑时拍上', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    await writeFile(join(root, GLOBAL_DIR, '坏的.md'), BROKEN)
    const maintain = vi.spyOn(w.store, 'maintain')
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
    expect(await w.files()).toEqual(['run_1.json'])
    expect(maintain).not.toHaveBeenCalled()
    await rm(join(root, GLOBAL_DIR, '坏的.md'))
    w.switches.shouldEdit = true
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    expect(await w.note('run_1')).toMatchObject({ runIds: ['run_1', 'run_2'] })
  })

  it('第一次运行没写就让路：包留着；续跑改了一条、做完：包还在，是第一次运行开始前的样子', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    const before = await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    w.state.activity.clear()
    w.switches.shouldEdit = true
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    const packed = new Map<string, string>()
    for await (const e of tarEntries(createReadStream(join(w.dir, 'run_1.tgz')).pipe(createGunzip()))) packed.set(e.path, e.data.toString('utf8'))
    expect(packed.get(`${GLOBAL_DIR}/甲.md`)).toBe(before)
    expect(await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')).not.toBe(before)
  })

  it('一串做完时删包出错：运行照样记成做完，日志说的是运行前快照没删成', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    const warnings: string[] = []
    vi.spyOn(w.deps.preRunSnapshots, 'finish').mockRejectedValueOnce(new Error('EACCES'))
    const deps = { ...w.deps, log: { ...quiet, warn: (m: string) => { warnings.push(m) } } }
    expect((await runDreams(GLOBAL, { by: 'manual' }, deps)).kind).toBe('completed')
    expect(warnings).toEqual([expect.stringContaining('运行前快照没删成')])
    expect((await w.dreams.read()).records.get('global')?.completed?.runId).toBe('run_1')
  })

  it('续跑按梦境记录里的串 id 读说明：run_1 改了一条后让路，run_2 收尾 run_1、自己没写又让路，run_3 续跑——三次都在 run_1 那一串', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    const unfinished = async () => (await w.dreams.read()).records.get('global')?.unfinished
    w.switches.shouldEdit = true
    w.switches.yieldsAfterEdit = 1
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    w.state.activity.clear()
    w.switches.shouldEdit = false
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    // run_1 的条目收掉了、run_2 没写：要收尾的条目空了，串 id 还是 run_1
    expect(await unfinished()).toMatchObject({ runId: 'run_2', entryIds: [], chainId: 'run_1' })
    w.state.activity.clear()
    w.switches.shouldEdit = true
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    expect(await w.note('run_1')).toMatchObject({ runIds: ['run_1', 'run_2', 'run_3'] })
    expect(await unfinished()).toBeUndefined()
  })

  it('上一版写的没做完的记录没有串 id：续跑照常跑，不补拍', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    w.switches.shouldEdit = true
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    const rec = (await w.records.get('global'))!
    const { chainId: _chainId, ...old } = rec.unfinished!
    await w.records.put('global', { ...rec, unfinished: old })
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json', 'run_1.tgz'])
    expect(await w.note('run_1')).toMatchObject({ runIds: ['run_1'] })
  })

  it('同目录有别的串的坏说明、这一串没有说明（开串时开关关着）：续跑照常跑、不补拍', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    w.switches.isEnabled = false
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    await mkdir(w.dir, { recursive: true })
    await writeFile(join(w.dir, 'run_0.json'), '{坏的')
    w.switches.isEnabled = true
    w.switches.shouldEdit = true
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_0.json'])
  })

  it('这一串自己的说明坏了：续跑记不下开始，这次不跑', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    await writeFile(join(w.dir, 'run_1.json'), '{坏的')
    w.state.activity.clear()
    w.switches.shouldEdit = true
    const before = await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
    expect((await w.dreams.read()).records.get('global')?.unfinished?.runId).toBe('run_1')
    expect(await readFile(join(root, GLOBAL_DIR, '甲.md'), 'utf8')).toBe(before)
  })

  it('这个范围有做到一半的还原（记录写着进行中）：梦境回 busy，不开串、不记开始；还原处理完之后照常运行', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    await mkdir(w.dir, { recursive: true })
    const restoring = { formatVersion: 1, scopeKey: 'global', option: 'default', chains: ['run_0'], startedAt: T0, state: 'running', items: [], dreamOps: [], indexUndo: [], recovered: [] }
    await writeFile(join(w.dir, RESTORE_FILE), JSON.stringify(restoring))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('busy')
    expect((await w.records.get('global'))?.unfinished).toBeUndefined()
    expect(await w.files()).toEqual([RESTORE_FILE])
    await writeFile(join(w.dir, RESTORE_FILE), JSON.stringify({ ...restoring, state: 'completed' }))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
  })

  describe('还原时写下的注意事项', () => {
    const NOTE = '合并得太多，说的不是一回事的不要并'
    /** 上一次还原写下的注意事项（落盘格式见 nextRunNoteSchema）。 */
    async function plantNote(w: ReturnType<typeof snapWorld>) {
      await mkdir(w.dir, { recursive: true })
      const next: NextRunNote = { text: NOTE, chain: 'run_0', restoreStartedAt: T0 - 10, at: T0 - 5 }
      await writeFile(join(w.dir, NEXT_RUN_NOTE_FILE), JSON.stringify(next))
    }

    it('这一串做完：带过的注意事项用掉了，删掉；下一串不再带，系统提示词回到原样', async () => {
      const w = snapWorld()
      await enable(w)
      await seedA(w)
      await plantNote(w)
      const systems: string[] = []
      w.state.resolved = { llm: { complete: async (prompt: { system: string }) => { systems.push(prompt.system); return 'ok' } }, isSelected: true, fellBack: false } as ResolvedLlm
      w.switches.asksModel = true
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
      expect(w.switches.notes).toEqual([NOTE])
      expect(await w.files()).not.toContain(NEXT_RUN_NOTE_FILE)
      w.state.now += DAY
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
      expect(w.switches.notes).toEqual([NOTE, undefined])
      expect(systems).toEqual([`${STEP_SYSTEM}\n\n${restoreNoteSection(NOTE)}`, STEP_SYSTEM])
    })

    it('出错、拿不到模型、让路：注意事项留着，续跑照带；这一串做完才用掉', async () => {
      const w = snapWorld()
      await enable(w)
      await seedA(w)
      await plantNote(w)
      w.switches.fails = true
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
      expect(await w.dreamSnapshots().nextRunNote(GLOBAL)).toBe(NOTE)
      w.switches.fails = false
      w.switches.asksModel = true
      w.state.resolved = { llm: null, isSelected: false, fellBack: false }
      w.state.now += DAY
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('model-unavailable')
      expect(await w.dreamSnapshots().nextRunNote(GLOBAL)).toBe(NOTE)
      w.switches.asksModel = false
      w.switches.shouldEdit = true
      w.switches.yieldsAfterEdit = 1
      w.state.now += DAY
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
      expect(await w.dreamSnapshots().nextRunNote(GLOBAL)).toBe(NOTE)
      w.state.activity.clear()
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
      expect(w.switches.notes).toEqual([NOTE, NOTE, NOTE, NOTE])
      expect(await w.dreamSnapshots().nextRunNote(GLOBAL)).toBeUndefined()
    })

    it('运行前快照开关关着：注意事项照带、照样用掉（它不归这个开关管）', async () => {
      const w = snapWorld()
      await enable(w)
      await seedA(w)
      await plantNote(w)
      w.switches.isEnabled = false
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
      expect(w.switches.notes).toEqual([NOTE])
      expect(await w.files()).toEqual([])
    })

    it.each([['不是 JSON', '{坏的'], ['对不上格式', '{"text":1}']])('注意事项文件读不出（%s）：这次按出错收，不往下做；界面上的失败原因里带着这个文件的路径', async (_case, text) => {
      const w = snapWorld()
      await enable(w)
      await seedA(w)
      await mkdir(w.dir, { recursive: true })
      await writeFile(join(w.dir, NEXT_RUN_NOTE_FILE), text)
      expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
      expect(w.switches.notes).toEqual([])
      expect((await rec(w)).lastResult?.cause).toMatchObject({ kind: 'error', message: `下次运行的注意事项读不出：${join(w.dir, NEXT_RUN_NOTE_FILE)}` })
    })
  })

  it('一串做完一条都没改：删包，说明留着', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_1.json'])
  })

  it('开关只在一串的第一次看：关着开始的串不拍，中途打开也不补；开着开始的串中途关掉照样拍', async () => {
    const w = snapWorld()
    await enable(w)
    await seedA(w)
    w.switches.shouldEdit = true
    w.switches.isEnabled = false
    w.state.activity.set('/proj/b', running(T0 - 5))
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('yielded')
    w.switches.isEnabled = true
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual([])

    w.state.now += DAY
    w.state.activity.set('/proj/b', running(T0 - 5))
    // 第一次就读不全，包没拍成；续跑时开关已关，这一串照样拍
    await writeFile(join(root, GLOBAL_DIR, '坏的.md'), BROKEN)
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('failed')
    await rm(join(root, GLOBAL_DIR, '坏的.md'))
    w.switches.isEnabled = false
    w.state.activity.clear()
    expect((await runDreams(GLOBAL, { by: 'manual' }, w.deps)).kind).toBe('completed')
    expect(await w.files()).toEqual(['run_3.json', 'run_3.tgz'])
  })
})
