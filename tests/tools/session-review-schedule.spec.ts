import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { REVIEW_BATCHES_PER_RUN } from '../../src/governance/session-review.ts'
import { dreamsPlan, type DreamsPlanDeps } from '../../src/tools/dreams-plan.ts'
import { DreamsScheduler } from '../../src/tools/dreams-scheduler.ts'
import { countUnreviewed } from '../../src/tools/dreams-review.ts'
import type { DreamsStep } from '../../src/tools/dreams-run.ts'
import {
  ENGLISH, W, activeOf, dream, dropWorld, enableReview, entry, logOf, markOf, newWorld, reviewDeps, runDeps, sec, turn, user, type ReviewWorld,
} from '../helpers/session-review-world.ts'

// 未回看的消息怎么计数、怎么让梦境跑起来；补记在计划里的位置和用量

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
})
afterEach(async () => { await dropWorld(w) })

const chatty = (id: string, n: number, at = 0) => logOf(id, [turn(0, sec(at)), ...Array.from({ length: n }, (_, i) => user(i + 1, `${id} 第 ${i + 1} 句`, sec(at + i + 1)))])
const count = async () => countUnreviewed(W, await w.dreams.read(), reviewDeps(w))

/** 这个范围的体检做全了：门槛只剩变化数和未回看数。 */
async function checkedUp() {
  const rec = (await w.dreamsTable.get('/proj/a'))!
  await w.dreamsTable.put('/proj/a', {
    ...rec,
    checkup: {
      runId: 'run_0', at: 0, closing: 'complete', succeededAt: 0,
      coverage: { isReadComplete: true, baseline: 'read', total: 0, checkedNow: 0, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'not-reached' },
    },
  })
}

describe('未回看计数', () => {
  it('数到门槛就停', async () => {
    w.sessions.set('s1', chatty('s1', 80))
    expect(await count()).toBe(DREAMS_DEFAULTS.minNewMessages)
  })

  it('只数起点之后、用户本人说的话', async () => {
    await dream(w)
    const log = w.sessions.get('s1')!
    w.sessions.set('s1', { ...log, events: [...log.events, user(7, '新的一句', sec(40)), { type: 'tool/result', seq: 8, time: sec(41), data: { message: { content: [{ type: 'text', text: 'x' }] } } }] })
    expect(await count()).toBe(1)
  })

  it('会话列表读不出：按 0 算', async () => {
    w.entries = null
    expect(await count()).toBe(0)
  })

  it('补记不生效：按 0 算，不读会话', async () => {
    await w.dreams.setSessionReview(W, false)
    expect(await count()).toBe(0)
    expect(w.readCalls).toEqual([])
  })

  it('读不全的会话不数', async () => {
    w.sessions.set('s1', { header: { id: 's1', isSeeded: true }, inheritedEventCount: undefined, events: chatty('s1', 80).events })
    expect(await count()).toBe(0)
  })
})

describe('调度', () => {
  function scheduler() {
    const run = runDeps(w)
    return new DreamsScheduler({
      run, store: w.store,
      board: { view: async () => ({ isComplete: true, workspaces: new Map() }), onQuiet: () => () => {} },
      timeout: () => () => {},
    })
  }

  it('变化为 0、未回看够数：调度预查和认领后复查都放行，补记那一步读了会话', async () => {
    w.config = { ...w.config, minChanges: 5 }
    await checkedUp()
    w.sessions.set('s1', chatty('s1', DREAMS_DEFAULTS.minNewMessages))
    await scheduler().recheck()
    expect(w.reviewPrompts).toHaveLength(1)
  })

  it('变化为 0、未回看不够数：不跑', async () => {
    w.config = { ...w.config, minChanges: 5 }
    await checkedUp()
    w.sessions.set('s1', chatty('s1', DREAMS_DEFAULTS.minNewMessages - 1))
    await scheduler().recheck()
    expect(w.reviewPrompts).toEqual([])
  })

  it('自动运行认领之后复查同样看未回看数', async () => {
    w.config = { ...w.config, minChanges: 5, minIntervalDays: 0 }
    await checkedUp()
    w.sessions.set('s1', chatty('s1', DREAMS_DEFAULTS.minNewMessages))
    expect((await dream(w, W, 'auto')).kind).toBe('completed')
    w.sessions.set('s1', chatty('s1', 3))
    w.reviewPrompts = []
    expect((await dream(w, W, 'auto')).kind).toBe('not-due')
  })

  it('因上限没做完时记下标记：调度预查绕过新消息和变化门槛，做完全部待补后清掉', async () => {
    w.config = { ...w.config, minChanges: 5, minIntervalDays: 0 }
    await checkedUp()
    w.entries = []
    for (let i = 0; i <= REVIEW_BATCHES_PER_RUN; i++) {
      const id = `s${String(i).padStart(2, '0')}`
      w.sessions.set(id, chatty(id, 1, i * 10))
      w.entries.push(entry(id))
    }
    await dream(w)
    expect((await w.dreams.read()).records.get('/proj/a')?.reviewPending).toBeDefined()
    expect(await count()).toBe(Infinity)
    await scheduler().recheck()
    expect(await markOf(w, 's20')).toBeDefined()
    expect((await w.dreams.read()).records.get('/proj/a')?.reviewPending).toBeUndefined()
  })

  it('会话按上次处理的时间轮转：没处理过的排在前面', async () => {
    w.entries = []
    for (let i = 0; i <= REVIEW_BATCHES_PER_RUN; i++) {
      const id = `s${String(i).padStart(2, '0')}`
      w.sessions.set(id, chatty(id, 1, i * 10))
      w.entries.push(entry(id))
    }
    await dream(w)
    // 每个会话都来了新消息：上次没轮到的 s20 先读
    for (const [id, log] of w.sessions) w.sessions.set(id, { ...log!, events: [...log!.events, user(2, `${id} 新的话`, sec(500))] })
    w.reviewPrompts = []
    await dream(w)
    expect(w.reviewPrompts[0]).toContain('s20 第 1 句')
  })
})

describe('计划位置和用量', () => {
  it('计划里排在处理矛盾之后、逐条整理之前', () => {
    const names = dreamsPlan({ tidy: {}, merge: {}, checkup: {}, drill: {}, resolve: {}, thin: {}, review: {} } as unknown as DreamsPlanDeps).map(s => s.name)
    expect(names.indexOf('session-review')).toBe(names.indexOf('resolve-findings') + 1)
    expect(names.indexOf('tidy-memories')).toBe(names.indexOf('session-review') + 1)
  })

  it('不因记忆没变就跳过：上次做完、这次没有变化照样回看', async () => {
    await dream(w)
    const log = w.sessions.get('s1')!
    w.sessions.set('s1', { ...log, events: [...log.events, user(7, '新的一句', sec(40))] })
    await dream(w)
    expect(w.reviewPrompts).toHaveLength(2)
  })

  it('这次新建的不交给后面的步骤，下次运行算变了', async () => {
    const seen: Array<{ id: string; isHeld: boolean; isChanged: boolean }> = []
    const probe: DreamsStep = {
      name: 'probe', needsChanges: false,
      async run(ctx) { for (const r of await activeOf(w)) seen.push({ id: r.id, isHeld: ctx.isHeldForNextRun(r.id), isChanged: ctx.isChanged(r.id) }) },
    }
    w.after = [probe]
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(seen).toEqual([expect.objectContaining({ isHeld: true })])
    seen.length = 0
    await dream(w)
    expect(seen).toEqual([expect.objectContaining({ isHeld: false, isChanged: true })])
  })

  it('周用量在运行中到上限：不开新会话，已开始的做完', async () => {
    w.config = { ...w.config, weeklyTokenCap: 10 }
    w.sessions.set('s2', chatty('s2', 2, 100))
    w.entries = [entry('s1'), entry('s2')]
    await dream(w)
    expect(w.reviewPrompts).toHaveLength(1)
    expect(await markOf(w, 's1')).toBeDefined()
    expect(await markOf(w, 's2')).toBeUndefined()
  })

  it('周用量上限为 0 是不设上限：照常回看', async () => {
    w.config = { ...w.config, weeklyTokenCap: 0 }
    await dream(w)
    expect(w.reviewPrompts).toHaveLength(1)
  })

  it('补记的读取不占下钻名额', async () => {
    let used = -1
    w.after = [{ name: 'probe', needsChanges: false, async run(ctx) { used = ctx.drillLog.used } }]
    await dream(w)
    expect(used).toBe(0)
  })
})
