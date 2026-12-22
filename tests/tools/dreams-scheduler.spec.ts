import { runCheckup } from '../../src/gui/checkup-run.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { noInstructions } from '../helpers/instructions.ts'
import fc from 'fast-check'
import { interleaveSeed } from '../helpers/interleave.ts'
import { describe, expect, it, vi } from 'vitest'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemorySnapshot, PendingDecision, ScanCacheEntry } from '../../src/governance/schema.ts'
import { DREAMS_DEFAULTS, resolveDreamsConfig, type DreamsConfig } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import type { DreamsRunDeps, DreamsStep } from '../../src/tools/dreams-run.ts'
import { DreamsScheduler } from '../../src/tools/dreams-scheduler.ts'
import { scheduledScopes } from '../../src/governance/scope-health.ts'
import type { Scope } from '../../src/scope.ts'
import type { ActivityView, WorkspaceActivity } from '../../src/governance/session-activity.ts'
import type { DreamMarks, DreamsRecord } from '../../src/storage/schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'

// 记忆梦境的调度：一轮检查查哪些范围、按什么顺序过门槛、什么时候再查

const DAY = 86_400_000
const MINUTE = 60_000
const T0 = 1_800_000_000_000
const A = '/proj/a'
const B = '/proj/b'
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const config: DreamsConfig = { ...DREAMS_DEFAULTS, minChanges: 2 }

function world(opts: { plan?: (ran: string[]) => DreamsStep[] } = {}) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const records = new InMemoryKvTable<DreamsRecord>()
  const dreams = new DreamsStore(records, new InMemoryKvTable<DreamMarks>())
  const claims = new InMemoryKvTable<{ id: string }>()
  const ran: string[] = []
  const state = {
    now: T0, isEnabled: true, activity: new Map<string, WorkspaceActivity>(), isActivityComplete: true, runSeq: 0,
    quietListeners: [] as Array<() => void>, timeouts: [] as Array<{ fn: () => void; ms: number }>, viewReads: 0,
  }
  const run: DreamsRunDeps = {
    store, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), decisions: new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>()), dreams, log: quiet,
    claimScope: async (scope) => {
      const release = await claims.claim(scope.kind === 'global' ? 'global' : scope.workspacePath)
      return release === undefined ? { busy: scope } : { release }
    },
    activity: async (): Promise<ActivityView> => ({ isComplete: state.isActivityComplete, workspaces: state.activity }),
    resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
    config: () => config,
    isGovernanceEnabled: () => state.isEnabled,
    plan: opts.plan?.(ran) ?? [{ name: 'mark', needsChanges: false, run: async (ctx) => { ran.push(ctx.scope.kind === 'global' ? 'global' : ctx.scope.workspacePath) } }],
    interval: () => () => {},
    now: () => state.now++,
    newRunId: () => `run_${++state.runSeq}`,
  }
  const scheduler = new DreamsScheduler({
    run, store, log: quiet,
    board: {
      view: async () => { state.viewReads++; return { isComplete: state.isActivityComplete, workspaces: state.activity } },
      onQuiet: (listener) => { state.quietListeners.push(listener); return () => { state.quietListeners.splice(state.quietListeners.indexOf(listener), 1) } },
    },
    timeout: (fn, ms) => {
      const entry = { fn, ms }
      state.timeouts.push(entry)
      return () => { const i = state.timeouts.indexOf(entry); if (i >= 0) state.timeouts.splice(i, 1) }
    },
  })
  return { store, records, dreams, claims, ran, state, run, scheduler }
}
type World = ReturnType<typeof world>

/** 给一个范围放够数的记忆（变化数达到阈值）。 */
async function fill(w: World, workspacePath?: string, count = config.minChanges) {
  for (let i = 0; i < count; i++) {
    await w.store.create(record(workspacePath === undefined ? { content: `全局 ${i}` } : { scope: 'workspace', workspacePath, content: `${workspacePath} ${i}` }))
  }
}
const stopped = (lastActiveAt: number): WorkspaceActivity => ({ isRunning: false, lastActiveAt })
const running = (at: number): WorkspaceActivity => ({ isRunning: true, lastActiveAt: at, lastStartedAt: at })

describe('范围清单', () => {
  it('全局在前，项目按路径排序；没有自己的记忆、单独设了开关的项目也列出来，all、global 这类键不算项目', () => {
    expect(scheduledScopes([B, A], ['all', 'global', '/proj/c', A])).toEqual([
      { kind: 'global' }, { kind: 'workspace', workspacePath: A }, { kind: 'workspace', workspacePath: B }, { kind: 'workspace', workspacePath: '/proj/c' },
    ])
  })
})

describe('一轮检查', () => {
  it('默认值开着：跟随默认值的项目也查，全局先、项目按路径；单独关掉的不查', async () => {
    const w = world()
    await fill(w)
    await fill(w, B)
    await fill(w, A)
    await fill(w, '/proj/off')
    await w.dreams.setEnabled('all', true)
    await w.dreams.setEnabled({ kind: 'workspace', workspacePath: '/proj/off' }, false)
    await w.scheduler.recheck()
    expect(w.ran).toEqual(['global', A, B])
  })

  it('默认值关着、只有一个项目单独开了：只查它', async () => {
    const w = world()
    await fill(w)
    await fill(w, A)
    await w.dreams.setEnabled({ kind: 'workspace', workspacePath: A }, true)
    await w.scheduler.recheck()
    expect(w.ran).toEqual([A])
  })

  it('治理总开关关着：什么都不读', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.state.isEnabled = false
    const read = vi.spyOn(w.dreams, 'read')
    await w.scheduler.recheck()
    expect(read).not.toHaveBeenCalled()
    expect(w.ran).toEqual([])
  })

  it('一个开着的范围都没有：不列目录、不读记忆', async () => {
    const w = world()
    await fill(w)
    const list = vi.spyOn(w.store, 'listWorkspaceDirs')
    await w.scheduler.recheck()
    expect(list).not.toHaveBeenCalled()
  })

  it('记录表读不全：这一轮不运行', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.records.isComplete = false
    await w.scheduler.recheck()
    expect(w.ran).toEqual([])
  })

  it('按成本从低到高：没到间隔的不读记忆；变化不够的不读活动表', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    await w.scheduler.recheck()
    expect(w.ran).toEqual(['global'])
    await w.records.update('global', current => ({ ...current!, checkup: { runId: 'run_1', at: T0, closing: 'complete', succeededAt: T0, coverage: { isReadComplete: true, baseline: 'none', total: 2, checkedNow: 2, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'done' } } }))
    const readRaw = vi.spyOn(w.store, 'readRaw')
    // 刚做完：间隔没到
    await w.scheduler.recheck()
    expect(readRaw).not.toHaveBeenCalled()
    // 间隔到了、没有新变化：读了记忆，没读活动表
    w.state.now += 8 * DAY
    w.state.viewReads = 0
    await w.scheduler.recheck()
    expect(readRaw).toHaveBeenCalled()
    expect(w.state.viewReads).toBe(0)
    expect(w.ran).toEqual(['global'])
    // 又有够多的变化：跑
    await fill(w)
    await w.scheduler.recheck()
    expect(w.ran).toEqual(['global', 'global'])
  })

  it('空闲：项目只看自己的工作目录，全局要所有工作目录都空闲；未满空闲时间不跑', async () => {
    const w = world()
    await fill(w)
    await fill(w, A)
    await fill(w, B)
    await w.dreams.setEnabled('all', true)
    w.state.activity.set(B, running(T0 - 5))
    await w.scheduler.recheck()
    expect(w.ran).toEqual([A])
    // B 停了但没满空闲时间
    w.state.activity.set(B, stopped(w.state.now))
    await w.scheduler.recheck()
    expect(w.ran).toEqual([A])
    w.state.now += config.idleMinutes * MINUTE
    await w.scheduler.recheck()
    expect(w.ran).toEqual([A, 'global', B])
  })

  it('活动表读不全：不算空闲，都不跑', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.state.isActivityComplete = false
    await w.scheduler.recheck()
    expect(w.ran).toEqual([])
  })

  it('一个范围让路停下只停它自己：后面的范围照常跑', async () => {
    let w!: World
    w = world({
      plan: ran => [{
        name: 'mark', needsChanges: false,
        run: async (ctx) => {
          if (ctx.scope.kind === 'workspace' && ctx.scope.workspacePath === A) {
            // A 的会话这时开始跑：A 让路
            w.state.activity.set(A, running(w.state.now))
            ctx.shouldStop()
            return
          }
          ran.push(ctx.scope.kind === 'global' ? 'global' : ctx.scope.workspacePath)
        },
      }, { name: 'after', needsChanges: false, run: async () => {} }],
    })
    await fill(w, A)
    await fill(w, B)
    await w.dreams.setEnabled('all', true)
    await w.scheduler.recheck()
    expect(w.ran).toEqual([B])
    expect((await w.records.get(A))?.unfinished?.reason).toBe('yielded')
    expect((await w.records.get(B))?.completed).toBeDefined()
  })

  it('被体检或整理索引占着的范围跳过，别的照常', async () => {
    const w = world()
    await fill(w)
    await fill(w, A)
    await w.dreams.setEnabled('all', true)
    await w.claims.claim('global')
    await w.scheduler.recheck()
    expect(w.ran).toEqual([A])
  })

  it('这个范围的记忆读不全：照样交给运行，按出错记下（之后按出错的间隔重试）', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    const read = w.store.readRaw.bind(w.store)
    vi.spyOn(w.store, 'readRaw').mockImplementation(async (scope, o) => ({ ...(await read(scope, o)), quarantined: [{ path: '/x.md' }] as never }))
    await w.scheduler.recheck()
    expect(w.ran).toEqual([])
    expect((await w.records.get('global'))?.failure?.count).toBe(1)
    // 没到重试时间：这一轮不再试
    await w.scheduler.recheck()
    expect((await w.records.get('global'))?.failure?.count).toBe(1)
  })

  it('这个范围有列得出、读不到的文件（断掉的符号链接）：同样按出错记下，没到重试时间不再试，过了重试间隔再跑、再出错', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    const read = w.store.readRaw.bind(w.store)
    vi.spyOn(w.store, 'readRaw').mockImplementation(async (scope, o) => ({ ...(await read(scope, o)), listedUnread: ['/x/broken.md'] }))
    await w.scheduler.recheck()
    expect(w.ran).toEqual([])
    expect((await w.records.get('global'))?.failure?.count).toBe(1)
    await w.scheduler.recheck()
    expect((await w.records.get('global'))?.failure?.count).toBe(1)
    w.state.now += 2 * 60 * MINUTE
    await w.scheduler.recheck()
    expect(w.ran).toEqual([])
    expect((await w.records.get('global'))?.failure?.count).toBe(2)
  })

  it('正在查的时候又叫查：不另起一轮，这一轮做完再查一遍', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    const read = vi.spyOn(w.dreams, 'read')
    const first = w.scheduler.recheck()
    const second = w.scheduler.recheck()
    await Promise.all([first, second])
    expect(read.mock.calls.length).toBeGreaterThanOrEqual(2)
    expect(w.ran).toEqual(['global'])
  })
})

describe('什么时候再查', () => {
  it('本进程转安静：过了空闲时间再查一遍；期间又转安静就重新计时', async () => {
    const w = world()
    w.scheduler.start()
    w.state.quietListeners[0]!()
    w.state.quietListeners[0]!()
    expect(w.state.timeouts.map(t => t.ms)).toEqual([3 * MINUTE, config.idleMinutes * MINUTE + 1000])
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.state.timeouts[1]!.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toEqual(['global'])
  })

  it('治理关着时转安静不排检查', () => {
    const w = world()
    w.state.isEnabled = false
    w.scheduler.start()
    w.state.quietListeners[0]!()
    expect(w.state.timeouts.map(t => t.ms)).toEqual([3 * MINUTE])
  })

  it('卸载：退订、取消排着的检查，之后不再查；正在跑的运行在下一个检查点停，不写记录', async () => {
    let w!: World
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    w = world({ plan: ran => [
      { name: 'one', needsChanges: false, run: async () => { ran.push('one'); await gate } },
      { name: 'two', needsChanges: false, run: async () => { ran.push('two') } },
    ] })
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.scheduler.start()
    w.state.quietListeners[0]!()
    const round = w.scheduler.recheck()
    await vi.waitFor(() => expect(w.ran).toEqual(['one']))
    const disposing = w.scheduler.dispose()
    release()
    await disposing
    await round
    expect(w.ran).toEqual(['one'])
    expect(w.state.quietListeners).toEqual([])
    expect(w.state.timeouts).toEqual([])
    const saved = await w.records.get('global')
    expect(saved?.unfinished).toMatchObject({ reason: 'lost' })
    expect(saved?.lastResult).toBeUndefined()
    expect(await w.claims.isClaimed('global')).toBe(false)
    await w.scheduler.recheck()
    expect(w.ran).toEqual(['one'])
  })
})

describe('立即运行', () => {
  it('不看间隔、变化、空闲和范围开关；排在进行中的那一轮之后', async () => {
    const w = world()
    w.state.activity.set(A, stopped(T0 - 1))
    const r = await w.scheduler.runNow({ kind: 'workspace', workspacePath: A })
    expect(r.kind).toBe('completed')
    expect(w.ran).toEqual([A])
    expect((await w.records.get(A))?.lastResult?.by).toBe('manual')
  })

  it('有会话在跑时坚持要跑：只对之后新开的会话让路', async () => {
    const w = world()
    w.state.activity.set(A, running(T0 - 60_000))
    expect((await w.scheduler.runNow({ kind: 'workspace', workspacePath: A })).kind).toBe('yielded')
    expect((await w.scheduler.runNow({ kind: 'workspace', workspacePath: A }, { yieldOnlyToNew: true })).kind).toBe('completed')
  })

  it('治理总开关关着：不跑', async () => {
    const w = world()
    w.state.isEnabled = false
    expect((await w.scheduler.runNow({ kind: 'global' })).kind).toBe('disabled')
  })
})

/**
 * 计划两步：第一步记下跑了哪个范围，这个世界里第一次运行停在这一步的闸上，放闸后照常；
 * 第二步什么都不做，只为在两步之间现查一次让路。
 */
function heldWorld() {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let isHolding = true
  const w = world({ plan: ran => [
    { name: 'mark', needsChanges: false, run: async (ctx) => {
      ran.push(ctx.scope.kind === 'global' ? 'global' : ctx.scope.workspacePath)
      if (isHolding) { isHolding = false; await gate }
    } },
    { name: 'after', needsChanges: false, run: async () => {} },
  ] })
  return { ...w, release }
}

describe('立即运行按范围去重', () => {
  const scopeA: Scope = { kind: 'workspace', workspacePath: A }
  const scopeB: Scope = { kind: 'workspace', workspacePath: B }

  it('全局那次卡在闸上，A 排在后面连点两次：放闸后 A 只跑一次，两次拿到同一个结果', async () => {
    const w = heldWorld()
    const first = w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a1 = w.scheduler.runNow(scopeA)
    const a2 = w.scheduler.runNow(scopeA)
    w.release()
    await first
    const [r1, r2] = await Promise.all([a1, a2])
    expect(w.ran).toEqual(['global', A])
    expect(r1.kind).toBe('completed')
    expect(r1.runId).toBeDefined()
    expect(r2.runId).toBe(r1.runId)
  })

  it('A 已经开跑、卡在闸上时再点一次：不再跑，拿到同一个结果（正在跑也算）', async () => {
    const w = heldWorld()
    const a1 = w.scheduler.runNow(scopeA)
    await vi.waitFor(() => expect(w.ran).toEqual([A]))
    const a2 = w.scheduler.runNow(scopeA)
    w.release()
    const [r1, r2] = await Promise.all([a1, a2])
    expect(w.ran).toEqual([A])
    expect(r1.kind).toBe('completed')
    expect(r2.runId).toBe(r1.runId)
  })

  it('全局那次卡在闸上，A、B 各点一次：放闸后 A、B 都跑（按范围去重，不是一个进程只许一次）', async () => {
    const w = heldWorld()
    const first = w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a = w.scheduler.runNow(scopeA)
    const b = w.scheduler.runNow(scopeB)
    w.release()
    await first
    const [ra, rb] = await Promise.all([a, b])
    expect(w.ran).toEqual(['global', A, B])
    expect(ra.kind).toBe('completed')
    expect(rb.kind).toBe('completed')
    expect(rb.runId).not.toBe(ra.runId)
  })

  it('A 这次返回之后再点：重新跑一次，是新的一轮', async () => {
    const w = heldWorld()
    const first = w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a1 = w.scheduler.runNow(scopeA)
    w.release()
    await first
    const r1 = await a1
    const r2 = await w.scheduler.runNow(scopeA)
    expect(w.ran).toEqual(['global', A, A])
    expect(r2.kind).toBe('completed')
    expect(r2.runId).not.toBe(r1.runId)
  })

  it('A 排队时先到的没带 yieldOnlyToNew，排队期间 A 开了会话、又来一个带的：轮到 A 时不为这个会话让路，两次拿到同一个结果', async () => {
    const w = heldWorld()
    const first = w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a1 = w.scheduler.runNow(scopeA)
    w.state.activity.set(A, running(w.state.now))
    const a2 = w.scheduler.runNow(scopeA, { yieldOnlyToNew: true })
    w.release()
    await first
    const [r1, r2] = await Promise.all([a1, a2])
    expect(r1.kind).toBe('completed')
    expect(r2.runId).toBe(r1.runId)
    expect(w.ran).toEqual(['global', A])
  })

  it('反过来，A 排队时先到的带 yieldOnlyToNew，排队期间 A 开了会话、又来一个不带的：标志不降，轮到 A 时照样不为这个会话让路', async () => {
    const w = heldWorld()
    const first = w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a1 = w.scheduler.runNow(scopeA, { yieldOnlyToNew: true })
    w.state.activity.set(A, running(w.state.now))
    const a2 = w.scheduler.runNow(scopeA)
    w.release()
    await first
    const [r1, r2] = await Promise.all([a1, a2])
    expect(r1.kind).toBe('completed')
    expect(r2.runId).toBe(r1.runId)
    expect(w.ran).toEqual(['global', A])
  })

  it('A 没带 yieldOnlyToNew 已经开跑、卡在闸上，这时 A 有个开跑前就开始的会话，又来一个带的：并进这一次，让路照旧，两次都是让路', async () => {
    const w = heldWorld()
    const startedBefore = w.state.now
    const a1 = w.scheduler.runNow(scopeA)
    await vi.waitFor(() => expect(w.ran).toEqual([A]))
    w.state.activity.set(A, running(startedBefore))
    const a2 = w.scheduler.runNow(scopeA, { yieldOnlyToNew: true })
    w.release()
    const [r1, r2] = await Promise.all([a1, a2])
    expect(r1.kind).toBe('yielded')
    expect(r2.runId).toBe(r1.runId)
    expect(w.ran).toEqual([A])
  })

  it('全局那次卡在闸上，A 有两个请求在等；卸载调度器：两个都拿到 lost，A 没跑', async () => {
    const w = heldWorld()
    void w.scheduler.runNow({ kind: 'global' })
    await vi.waitFor(() => expect(w.ran).toEqual(['global']))
    const a1 = w.scheduler.runNow(scopeA)
    const a2 = w.scheduler.runNow(scopeA)
    const disposing = w.scheduler.dispose()
    w.release()
    await disposing
    const [r1, r2] = await Promise.all([a1, a2])
    expect(r1.kind).toBe('lost')
    expect(r2.kind).toBe('lost')
    expect(w.ran).toEqual(['global'])
  })
})

describe('配置取值', () => {
  it('坏值用默认值并报出是哪几项；用量上限可以是 0', () => {
    expect(resolveDreamsConfig({ minIntervalDays: 3, weeklyTokenCap: 0 })).toEqual({ config: { ...DREAMS_DEFAULTS, minIntervalDays: 3, weeklyTokenCap: 0 }, badKeys: [] })
    expect(resolveDreamsConfig({ minIntervalDays: 0, minChanges: -1, idleMinutes: Number.NaN, minNewMessages: '5', weeklyTokenCap: -1 })).toEqual({
      config: DREAMS_DEFAULTS, badKeys: ['minIntervalDays', 'minChanges', 'minNewMessages', 'idleMinutes', 'weeklyTokenCap'],
    })
  })
})


describe('独立定时唤醒', () => {
  it('没有自动体检也排首拍和周期，重复启动只订阅一次，卸载后不再触发', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.scheduler.start()
    w.scheduler.start()
    expect(w.state.quietListeners).toHaveLength(1)
    expect(w.state.timeouts.map(t => t.ms)).toEqual([3 * MINUTE])
    const first = w.state.timeouts.shift()!
    first.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toEqual(['global'])
    expect(w.state.timeouts.map(t => t.ms)).toEqual([10 * MINUTE])
    const next = w.state.timeouts[0]!
    await w.scheduler.dispose()
    expect(w.state.timeouts).toEqual([])
    next.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toEqual(['global'])
  })

  it('首拍被占不记运行，释放后下一拍满足门槛即启动', async () => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    const release = (await w.claims.claim('global'))!
    w.scheduler.start()
    w.state.timeouts.shift()!.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toEqual([])
    expect((await w.records.get('global'))?.unfinished).toBeUndefined()
    await release()
    w.state.timeouts.shift()!.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toEqual(['global'])
    await w.scheduler.dispose()
  })
})


it('固定种子六十轮交错争用，释放且不再争抢后下一拍启动', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom('auto', 'manual', 'dreams'), { minLength: 1, maxLength: 6 }), async turns => {
    const w = world()
    await fill(w)
    await w.dreams.setEnabled('all', true)
    w.scheduler.start()
    for (const actor of turns) {
      if (actor === 'dreams') {
        const result = await w.scheduler.runNow({ kind: 'global' })
        expect(result.kind).toBe('completed')
      } else {
        const checkups = new CheckupRecordStore(w.claims)
        const cache = new InMemoryKvTable<ScanCacheEntry>()
        const scan = { store: w.store, decisions: w.run.decisions, cache, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), instructions: noInstructions }
        let release!: () => void
        let reached!: () => void
        const pause = new Promise<void>(resolve => { release = resolve })
        const started = new Promise<void>(resolve => { reached = resolve })
        const collect = () => collectGlobalViews({ ...scan, checkups, memoryRoot: '/memory', now: () => w.state.now })
        const checking = runCheckup({ target: { kind: 'global' }, by: actor, llm: { complete: async () => JSON.stringify({ findings: [] }) } }, {
          scan, checkups, now: () => w.state.now, log: quiet, interval: () => () => {},
          views: { collectViews: async () => { reached(); await pause; return collect() }, rewriteAll: collect },
        })
        await started
        const before = await w.records.get('global')
        expect((await w.scheduler.runNow({ kind: 'global' })).kind).toBe('busy')
        expect(await w.records.get('global')).toEqual(before)
        release()
        expect((await checking).kind).toBe('done')
      }
    }
    w.state.now += 8 * DAY
    const count = w.ran.length
    w.state.timeouts.shift()!.fn()
    await w.scheduler.whenIdle()
    expect(w.ran).toHaveLength(count + 1)
    await w.scheduler.dispose()
  }), { seed: interleaveSeed(), numRuns: 60 })
})

it('等待期间改配置后下一拍按新门槛判断', async () => {
  const w = world()
  await fill(w)
  await w.dreams.setEnabled('all', true)
  w.scheduler.start()
  w.run.config = () => ({ ...config, minChanges: 100 })
  w.state.timeouts.shift()!.fn()
  await w.scheduler.whenIdle()
  expect(w.ran).toEqual([])
  w.run.config = () => config
  w.state.timeouts.shift()!.fn()
  await w.scheduler.whenIdle()
  expect(w.ran).toEqual(['global'])
  await w.scheduler.dispose()
})
