import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { normalizeForDuplicate } from '../../src/text.ts'
import { anchorsOf } from '../../src/record-schema.ts'
import {
  ENGLISH, NOW, PNPM, W, activeOf, dream, dropWorld, enableReview, entry, entryOf, intercept, logOf, markOf, newWorld, sec, seed, turn, user,
  relate, yieldNow, type ReviewWorld,
} from '../helpers/session-review-world.ts'

// 读、判、写之间别处改了：复核不过不写，水位不越过没处理的

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
})
afterEach(async () => { await dropWorld(w) })

describe('取完候选、进写入段之前', () => {
  it('前台另建了同内容的一条（不同 id）：不新建，这条延后', async () => {
    w.stepStore = intercept(w.store, 'readRaw', async (call) => {
      // 第二次读是写入段里的复核：在它之前前台写下同内容的一条
      if (call === 2) await seed(w, [{ type: 'preference', name: '前台写的', summary: ENGLISH.summary, content: ENGLISH.content }])
    })
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect((await activeOf(w)).map(r => r.name)).toEqual(['前台写的'])
    expect((await markOf(w))?.seq ?? -1).toBeLessThan(1)
  })
})

describe('模型返回之后、第一条写入之前', () => {
  const interfere: Array<[string, (x: ReviewWorld) => Promise<void>]> = [
    ['标了不回看', async (x) => { await x.noReview.mark('s1', NOW) }],
    ['存档了', async (x) => { x.archived!.add('s1') }],
    ['关了补记', async (x) => { await x.dreams.setSessionReview(W, false) }],
    ['关了又开', async (x) => {
      x.switchAt = sec(100)
      await x.dreams.setSessionReview(W, false)
      x.switchAt = sec(101)
      await x.dreams.setSessionReview(W, true)
    }],
  ]
  for (const [name, act] of interfere) {
    it(`${name}：一条都不写，水位不动`, async () => {
      w.reviewReplies.push(async () => {
        await act(w)
        return { items: [ENGLISH, PNPM] }
      })
      await dream(w)
      expect(await activeOf(w)).toEqual([])
      expect(await markOf(w)).toBeUndefined()
    })
  }
})

describe('写完、推水位之前', () => {
  it('另一次运行接手了认领：不推水位，这次按被接手收', async () => {
    w.stepDreams = intercept(w.dreams, 'commitReviewMark', async () => {
      await w.dreams.begin(W, 'run_other', NOW)
    })
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    expect(r.kind).toBe('lost')
    expect(await activeOf(w)).toHaveLength(1)
    expect(await markOf(w)).toBeUndefined()
  })

  it('第二条写入之前有会话开始跑：让路，已写的身份在，重跑不重复', async () => {
    w.runStore = intercept(w.store, 'finishOp', () => {}, async (call) => {
      if (call === 1) await yieldNow(w)
    })
    w.reviewReplies.push({ items: [ENGLISH, PNPM] })
    const r = await dream(w)
    expect(r.kind).toBe('yielded')
    expect(await activeOf(w)).toHaveLength(1)
    expect((await entryOf(w))?.conclusions).toEqual([expect.objectContaining({ state: 'committed', seqs: [1] })])
    expect(await markOf(w)).toBeUndefined()
    w.isBusy = false
    w.runStore = w.store
    w.reviewReplies.push({ items: [ENGLISH, PNPM] })
    // 第一次写下的那条和 pnpm 那条只是相近
    w.relationReplies.push(relate(() => ({ relation: 'new' })))
    await dream(w)
    expect((await activeOf(w)).map(m => m.name).sort()).toEqual([ENGLISH.name, PNPM.name].sort())
  })
})

// ---- 随机交错 ----

/** 种子可复现的随机数（mulberry32）。 */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const SEED = 20251127
const ROUNDS = 60
const ACTIONS = ['foreground-create', 'foreground-edit', 'no-review', 'archive', 'switch-off', 'switch-cycle', 'yield'] as const
/** 六个崩溃点：写之前、写下之后提交后步骤之前、报告段、交给用户的身份、推水位、第二次调用。 */
const CRASHES = ['before-create', 'after-create', 'report', 'handed', 'mark', 'relation'] as const
type Action = typeof ACTIONS[number]
type Crash = typeof CRASHES[number] | 'none'

const SAY = ['以后提交信息一律用英文写', '我们定了用 pnpm，不用 npm', '部署走 GitHub Actions', '数据库用 PostgreSQL']
const ITEMS = [
  ENGLISH, PNPM,
  { kind: 'stated', type: 'knowledge', name: '部署方式', summary: '部署走 GitHub Actions', content: '项目部署走 GitHub Actions。', evidence: [5] },
  { kind: 'inferred', type: 'knowledge', name: '数据库', summary: '可能用 PostgreSQL', content: '项目的数据库可能是 PostgreSQL。', evidence: [7] },
]
/** 第 i 条结论依据的那句在日志里的序号。 */
const seqOf = (i: number) => 2 * i + 1
/** 按这一批提示词里的编号给出结论：只给依据那句在这一批里的，依据换成那句这次的编号。 */
const itemsFor = (prompt: string) => ITEMS.flatMap((item, i) => {
  const line = prompt.split('\n').find(l => l.endsWith(`用户：${SAY[i]}`))
  const n = line === undefined ? undefined : /^\[#(\d+)\]/.exec(line)?.[1]
  return n === undefined ? [] : [{ ...item, evidence: [Number(n)] }]
})

describe('随机交错（不变式）', () => {
  it(`种子 ${SEED} 跑 ${ROUNDS} 轮：结论至多一条记忆、水位不越过没处理的、复核不过不写、写下的都有回执`, async () => {
    const random = rng(SEED)
    for (let round = 0; round < ROUNDS; round++) {
      const schedule = {
        action: ACTIONS[Math.floor(random() * ACTIONS.length)]!,
        actionAt: Math.floor(random() * 3) as 0 | 1 | 2,
        crash: (random() < 0.5 ? 'none' : CRASHES[Math.floor(random() * CRASHES.length)]!) as Crash,
        hasNear: random() < 0.5,
      }
      await dropWorld(w)
      w = await newWorld()
      try {
        await oneRound(schedule)
      } catch (err) {
        throw new Error(`第 ${round} 轮失败，调度：${JSON.stringify(schedule)}\n${String(err)}`)
      }
    }
  }, 120_000)
})

async function oneRound(schedule: { action: Action; actionAt: 0 | 1 | 2; crash: Crash; hasNear: boolean }) {
  await enableReview(w)
  w.sessions.set('s1', logOf('s1', [
    turn(0, sec(0)), ...SAY.flatMap((text, i) => [user(2 * i + 1, text, sec(2 * i + 1)), { type: 'assistant/message', seq: 2 * i + 2, time: sec(2 * i + 2), data: { message: { content: [{ type: 'text', text: '好' }] } } }]),
  ]))
  w.entries = [entry('s1')]
  if (schedule.hasNear) await seed(w, [{ type: 'knowledge', name: '包管理', summary: PNPM.summary, content: PNPM.content }])
  let isActed = false
  let writesAfterRecheckFail = 0
  let isBlocked = false
  const act = async () => {
    if (isActed) return
    isActed = true
    switch (schedule.action) {
      case 'foreground-create': await seed(w, [{ type: 'preference', name: '前台写的', summary: ENGLISH.summary, content: ENGLISH.content }]); break
      case 'foreground-edit': {
        // 前台改的是运行前就有的那条（种下的「包管理」，补证的目标）；id 不表达先后，按名称点名，不取列表头
        const near = (await activeOf(w)).find(r => r.name === '包管理')
        if (near !== undefined) await w.store.update(near, cur => ({ ...cur, content: `${cur.content}（前台改过）` }))
        break
      }
      case 'no-review': await w.noReview.mark('s1', NOW); isBlocked = true; break
      case 'archive': w.archived!.add('s1'); isBlocked = true; break
      case 'switch-off': await w.dreams.setSessionReview(W, false); isBlocked = true; break
      case 'switch-cycle':
        w.switchAt = sec(500)
        await w.dreams.setSessionReview(W, false)
        w.switchAt = sec(501)
        await w.dreams.setSessionReview(W, true)
        isBlocked = true
        break
      case 'yield': await yieldNow(w); break
    }
  }
  // 交错点：0 模型返回时、1 第一条写下之后、2 推水位之前
  w.reviewReplies.push(async (prompt: string) => {
    if (schedule.actionAt === 0) await act()
    return { items: itemsFor(prompt) }
  })
  w.relationReplies.push(async (user: string) => {
    if (schedule.crash === 'relation') return '坏的'
    const memories = JSON.parse(/已有记忆\n(.*)$/s.exec(user)![1]!) as Array<{ index: number; name: string }>
    const hit = memories.find(m => m.name === '包管理')
    const list = JSON.parse(/^结论\n(.*)\n\n已有记忆/s.exec(user)![1]!) as Array<{ index: number; content: string }>
    return { relations: list.map(i => (i.content === PNPM.content && hit !== undefined ? { item: i.index, relation: 'same-holds', target: hit.index } : { item: i.index, relation: 'new' })) }
  })
  w.runStore = intercept(w.store, 'create', () => (schedule.crash === 'before-create' ? 'throw' : undefined), async (call) => {
    if (isBlocked) writesAfterRecheckFail++
    if (call === 1 && schedule.actionAt === 1) await act()
  })
  // 补证经 put 写：同样计入复核不过之后的写入
  w.runStore = intercept(w.runStore, 'put', () => undefined, () => { if (isBlocked) writesAfterRecheckFail++ })
  if (schedule.crash === 'after-create') {
    let isCrashed = false
    const base = w.runStore
    w.runStore = intercept(base, 'finishOp', () => {
      if (isCrashed) return
      isCrashed = true
      return 'throw'
    })
  }
  if (schedule.crash === 'report') {
    const put = w.ledgerTable.put.bind(w.ledgerTable)
    w.ledgerTable.put = async (id, value) => {
      if (value.sessionReview !== undefined) throw new Error('注入的失败')
      return put(id, value)
    }
  }
  w.stepDreams = intercept(w.dreams, 'commitReviewMark', async () => {
    if (schedule.actionAt === 2) await act()
    return schedule.crash === 'mark' ? 'throw' : undefined
  })
  if (schedule.crash === 'handed') w.stepDreams = intercept(w.stepDreams, 'addReviewConclusions', () => 'throw')

  await dream(w).catch(() => undefined)
  const blockedBefore = writesAfterRecheckFail
  // 收尾：进一次写入段补做提交后步骤，再恢复正常跑一次
  await w.store.writeSection(async () => {})
  w.isBusy = false
  w.runStore = w.store
  w.stepDreams = w.dreams
  w.reviewReplies.push((prompt: string) => ({ items: itemsFor(prompt) }))
  w.relationReplies.push(async (user: string) => {
    const memories = JSON.parse(/已有记忆\n(.*)$/s.exec(user)![1]!) as Array<{ index: number; name: string }>
    const hit = memories.find(m => m.name === '包管理')
    const list = JSON.parse(/^结论\n(.*)\n\n已有记忆/s.exec(user)![1]!) as Array<{ index: number; content: string }>
    return { relations: list.map(i => (i.content === PNPM.content && hit !== undefined ? { item: i.index, relation: 'same-holds', target: hit.index } : { item: i.index, relation: 'new' })) }
  })
  await dream(w).catch(() => undefined)
  await w.store.writeSection(async () => {})

  const active = await activeOf(w)
  // 1. 每个结论至多一条记忆（按归一正文认）
  for (const item of ITEMS) {
    const same = active.filter(r => normalizeForDuplicate(r.content) === normalizeForDuplicate(item.content) && r.name === item.name)
    expect(same.length).toBeLessThanOrEqual(1)
  }
  // 2. 复核不过之后没有写入
  expect(blockedBefore).toBe(0)
  // 3. 水位不越过没处理的：水位之前每条可自动写的结论都写下了、补证了、或交给用户了
  const mark = await markOf(w)
  // 标了不回看、存档、关开关之后那段本来就不再读，不算没处理
  if (mark !== undefined && !isBlocked) {
    const drafts = (await w.decisions.listSettled()).flatMap(d => d.sessionReview?.items ?? [])
    for (const [i, item] of ITEMS.entries()) {
      const seq = seqOf(i)
      if (seq > mark.seq) continue
      // 这一条本身的去向：按正文新建了，或某条记忆上有这个会话、这个区间的补证出处，或交给了用户
      const isCreated = active.some(r => r.content === item.content)
      const isCorroborated = active.some(r => anchorsOf(r).some(a => a.sessionId === 's1' && a.change === 'corroborate' && a.eventRange[0] === seq && a.eventRange[1] === seq))
      const isHanded = drafts.some(d => d.draft?.content === item.content)
      expect(isCreated || isCorroborated || isHanded).toBe(true)
    }
  }
  // 4. 每个落盘的补记新建都有回执
  const receipts = (await w.decisions.listSettled()).flatMap(d => d.changes ?? [])
  for (const r of active.filter(m => m.sourceTrail?.[0]?.sessionId === 's1' && m.sourceTrail[0].change === 'create')) {
    expect(receipts.some(c => c.memoryId === r.id && c.kind === 'create')).toBe(true)
  }
}
