import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { anchorsOf } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { adoptReviewDraft, dismissReviewDraft, listReviewSessions } from '../../src/tools/dreams-review.ts'
import {
  ENGLISH, GLOBAL, NOW, OTHER, S1, W, activeOf, draftDeps, dream, dropWorld, enableReview, entry, intercept, ledgerEntry, newWorld,
  reportOf, reviewDeps, sec, seed, undo, type ReviewWorld,
} from '../helpers/session-review-world.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { useShortRandoms } from '../helpers/short-randoms.ts'

// 交给界面的三个函数：会话清单、采纳稿、忽略稿

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await dropWorld(w)
})

describe('会话清单', () => {
  it('只列本项目没存档、非子 agent 的会话，带不回看标记，标题遮盖疑似密钥', async () => {
    for (const id of ['s2', 's3', 's4', 's5']) w.sessions.set(id, S1(id))
    w.entries = [entry('s1'), entry('s2'), entry('s3'), entry('s4', { isSubagent: true }), entry('s5', { cwd: OTHER })]
    w.archived = new Set(['s3'])
    await w.noReview.mark('s2', NOW)
    w.host = { ...w.host, sessionTitleOf: async id => (id === 's1' ? `带 ${FAKE_SECRET.github} 的标题` : `标题 ${id}`) }
    const list = await listReviewSessions(W, reviewDeps(w))
    expect(list.state).toBe('ok')
    expect(list.sessions!.map(s => [s.sessionId, s.isMarked])).toEqual([['s1', false], ['s2', true]])
    expect(list.sessions![0]!.title).toContain(SECRET_MASK)
    expect(list.sessions![0]!.title).not.toContain(FAKE_SECRET.github)
  })

  for (const [state, breakIt] of [
    ['sessions-unlisted', (x: ReviewWorld) => { x.entries = null }],
    ['archive-unknown', (x: ReviewWorld) => { x.archived = null }],
    ['no-review-unknown', (x: ReviewWorld) => { x.isNoReviewBroken = true }],
  ] as const) {
    it(`读不到时给 ${state}，不给空清单`, async () => {
      breakIt(w)
      const list = await listReviewSessions(W, reviewDeps(w))
      expect(list).toEqual({ state })
    })
  }
})

async function handed(item: Record<string, unknown> = { ...ENGLISH, kind: 'inferred' }) {
  w.reviewReplies.push({ items: [item] })
  const r = await dream(w)
  const [draftItem] = (await reportOf(w, r.entryId!))!.items
  return { entryId: r.entryId!, itemId: draftItem!.id, item: draftItem! }
}

describe('稿里存着采纳要的数据', () => {
  it('来源会话、依据的序号和事件时间、出处区间、采纳动作', async () => {
    const { item } = await handed({ ...ENGLISH, kind: 'inferred', evidence: [3, 1] })
    expect(item).toMatchObject({ sessionId: 's1', draftState: 'open', action: 'handed' })
    expect(item.draft).toMatchObject({ evidence: [{ seq: 1, at: sec(1) }, { seq: 5, at: sec(11) }], range: [1, 5], adopt: { kind: 'create' } })
  })

  it('空依据的稿出处记成这一批的区间', async () => {
    const { item } = await handed({ ...ENGLISH, kind: 'stated', evidence: [] })
    expect(item.draft).toMatchObject({ evidence: [], range: [0, 6] })
  })
})

describe('采纳', () => {
  // NOW 的 36 进制是 mywpiww0
  it('新建的 id：随机段在前、补满 6 位，后 8 位是采纳时刻的 36 进制，总长 18', async () => {
    const { entryId, itemId } = await handed()
    useShortRandoms()
    const r = await adoptReviewDraft(entryId, itemId, draftDeps(w))
    expect(r).toMatchObject({ kind: 'adopted', memoryId: expect.stringMatching(/^mem_[0-9a-z]{6}mywpiww0$/) })
    const [memory] = await activeOf(w)
    expect(memory!.id).toHaveLength(18)
  })

  it('新建：回执进同一批次条目、能撤；再采纳一次回 stale', async () => {
    const { entryId, itemId } = await handed()
    const r = await adoptReviewDraft(entryId, itemId, draftDeps(w))
    expect(r).toMatchObject({ kind: 'adopted' })
    const [memory] = await activeOf(w)
    expect(memory).toMatchObject({ name: ENGLISH.name, source: { sessionId: 's1', eventRange: [1, 1] } })
    const entryAfter = (await ledgerEntry(w, entryId))!
    const receipt = entryAfter.changes!.find(c => c.memoryId === memory!.id)!
    expect(receipt.kind).toBe('create')
    expect(entryAfter.sessionReview!.items[0]).toMatchObject({ draftState: 'adopted', memoryId: memory!.id, receiptOp: receipt.op })
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'stale' })
    expect(await undo(w, entryId, receipt.op)).toMatchObject({ kind: 'undone' })
    expect(await activeOf(w)).toEqual([])
  })

  it('对全局记忆补证：出处加到那一条上', async () => {
    const [target] = await seed(w, [{ type: 'preference', name: '提交语言', summary: ENGLISH.summary, content: ENGLISH.content }], GLOBAL)
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const { entryId, itemId, item } = await handed(ENGLISH)
    expect(item.draft!.adopt).toMatchObject({ kind: 'corroborate', memoryId: target!.id })
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toMatchObject({ kind: 'adopted', memoryId: target!.id })
    expect(anchorsOf((await w.store.get(target!.id, GLOBAL))!)[0]).toMatchObject({ sessionId: 's1', eventRange: [1, 1] })
  })

  it('补证目标在交给用户之后被改过：回 stale，不写', async () => {
    const [target] = await seed(w, [{ type: 'preference', name: '提交语言', summary: ENGLISH.summary, content: ENGLISH.content }], GLOBAL)
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const { entryId, itemId } = await handed(ENGLISH)
    await w.store.update(target!, cur => ({ ...cur, content: `${cur.content}（改过）` }), GLOBAL)
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'stale' })
    expect(anchorsOf((await w.store.get(target!.id, GLOBAL))!)).toHaveLength(1)
  })

  it('忽略过的稿再采纳回 stale', async () => {
    const { entryId, itemId } = await handed()
    expect(await dismissReviewDraft(entryId, itemId, draftDeps(w))).toBe('dismissed')
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'stale' })
    expect(await activeOf(w)).toEqual([])
  })

  it('这批的运行还没结束：采纳回 busy、不写；运行收尾之后照常能采纳', async () => {
    const during: unknown[] = []
    w.after = [{
      name: 'probe', needsChanges: false,
      run: async (ctx) => {
        const entryId = ctx.entryId()!
        const [item] = (await reportOf(w, entryId))!.items
        during.push(await adoptReviewDraft(entryId, item!.id, draftDeps(w)))
      },
    }]
    w.reviewReplies.push({ items: [{ ...ENGLISH, kind: 'inferred' }] })
    const r = await dream(w)
    expect(during).toEqual([{ kind: 'busy' }])
    expect(await activeOf(w)).toEqual([])
    const [item] = (await reportOf(w, r.entryId!))!.items
    expect(await adoptReviewDraft(r.entryId!, item!.id, draftDeps(w))).toMatchObject({ kind: 'adopted' })
  })

  it('同范围另一次梦境正在跑：采纳之前那次运行的稿回 busy、不写', async () => {
    const { entryId, itemId } = await handed()
    const release = (await w.claims.claim('/proj/a'))!
    await w.dreams.begin(W, 'run_new', NOW + 10)
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'busy' })
    await release()
    expect(await activeOf(w)).toEqual([])
  })

  it('这次运行的条目读不出：采纳回 failed、不写，稿还待定', async () => {
    const { entryId, itemId } = await handed()
    w.ledgerTable.unreadable.add(entryId)
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'failed' })
    w.ledgerTable.unreadable.delete(entryId)
    expect(await activeOf(w)).toEqual([])
    expect((await reportOf(w, entryId))!.items.find(i => i.id === itemId)).toMatchObject({ draftState: 'open' })
  })

  it('运行中途停下、记下了停止（之后范围被体检占着）：不算还在跑，照常能采纳', async () => {
    const { entryId, itemId } = await handed()
    await w.dreams.begin(W, entryId, NOW)
    await w.dreams.stop(W, entryId, { stoppedAt: NOW + 10, reason: 'failed', entryIds: [entryId] }, { runId: entryId, entryId, kind: 'failed', by: 'manual', endedAt: NOW + 10, usageTokens: 0, steps: [] })
    const release = (await w.claims.claim('/proj/a'))!
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toMatchObject({ kind: 'adopted' })
    await release()
  })

  it('采纳写下之后、稿的状态改完之前进程退出：补做之后稿是已采纳，不会采纳两次', async () => {
    const { entryId, itemId } = await handed()
    let isCrashed = false
    const deps = { ...draftDeps(w), store: intercept(w.store, 'finishOp', () => { if (isCrashed) return; isCrashed = true; return 'throw' }) }
    await expect(adoptReviewDraft(entryId, itemId, deps)).rejects.toThrow()
    await w.store.writeSection(async () => {})
    expect((await reportOf(w, entryId))!.items[0]!.draftState).toBe('adopted')
    expect(await adoptReviewDraft(entryId, itemId, draftDeps(w))).toEqual({ kind: 'stale' })
    expect(await activeOf(w)).toHaveLength(1)
  })
})

describe('忽略', () => {
  it('只改稿的状态，不写记忆', async () => {
    const { entryId, itemId } = await handed()
    expect(await dismissReviewDraft(entryId, itemId, draftDeps(w))).toBe('dismissed')
    expect((await reportOf(w, entryId))!.items[0]!.draftState).toBe('dismissed')
    expect(await activeOf(w)).toEqual([])
    expect(await dismissReviewDraft(entryId, itemId, draftDeps(w))).toBe('stale')
  })
})

