import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { memoryRecordSchema, anchorsOf, type MemoryRecord } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { maintainStep, runDreams, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { mergeFragmentsStep } from '../../src/tools/dreams-merge.ts'
import { sessionReviewStep } from '../../src/tools/dreams-review.ts'
import {
  ENGLISH, GLOBAL, NOW, PNPM, SAY_ENGLISH, W, activeOf, assistant, dream, dropWorld, enableReview, entry, entryOf, intercept, ledgerEntry, logOf, markOf,
  newWorld, relate, reportOf, reviewDeps, runDeps, sec, seed, turn, undo, user, REVIEW_SYSTEM, type ReviewWorld,
} from '../helpers/session-review-world.ts'
import { REVIEW_RELATION_SYSTEM_PROMPT } from '../../src/governance/session-review.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { RESTORE_NOTE, expectRestoreNoteAtEnd, snapshotsWithNote } from '../helpers/restore-note.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { findMemoryCandidates } from '../../src/search/memory-candidates.ts'

// 模型给的结论怎么处置、和已有记忆的关系、写下的样子、水位怎么推

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
})
afterEach(async () => { await dropWorld(w) })

const reviewOf = async (entryId: string | undefined) => (await reportOf(w, entryId!))!
const draftsOf = async (entryId: string | undefined) => (await reviewOf(entryId)).items.filter(i => i.draft !== undefined)

describe('模型输出逐条处置', () => {
  const rows: Array<[string, Record<string, unknown>, 'none' | 'created' | 'handed']> = [
    ['依据编号不在这批里：拒收，不写也不交给用户', { ...ENGLISH, evidence: [9] }, 'none'],
    ['名称为空：跳过', { ...ENGLISH, name: '' }, 'none'],
    ['文字里有遮盖占位：跳过', { ...ENGLISH, content: `密码是 ${SECRET_MASK}` }, 'none'],
    ['事实时间不认得：跳过', { ...ENGLISH, factTime: '昨天' }, 'none'],
    ['正文带密钥：跳过，不写也不交给用户', { ...ENGLISH, content: `用这个 key：${FAKE_SECRET.sk}` }, 'none'],
    ['类型不在场景里：跳过', { ...ENGLISH, type: 'no-such-type' }, 'none'],
    ['直接陈述、依据全是用户原话：自动写', ENGLISH, 'created'],
    ['推断：交给用户', { ...ENGLISH, kind: 'inferred' }, 'handed'],
    ['不认识的种类：交给用户', { ...ENGLISH, kind: 'guess' }, 'handed'],
    ['依据为空：交给用户', { ...ENGLISH, evidence: [] }, 'handed'],
    ['依据里有助手的话：交给用户', { ...ENGLISH, evidence: [1, 2] }, 'handed'],
  ]
  for (const [name, item, expected] of rows) {
    it(name, async () => {
      w.reviewReplies.push({ items: [item] })
      const r = await dream(w)
      expect(await activeOf(w)).toHaveLength(expected === 'created' ? 1 : 0)
      expect(await draftsOf(r.entryId)).toHaveLength(expected === 'handed' ? 1 : 0)
      expect((await markOf(w))?.seq).toBe(6)
    })
  }

  it('回看时原话没读完，邮件末尾的限制没看到，只出稿不新建', async () => {
    const text = '以后提交信息一律用英文写。下面是邮件原文：' + '文'.repeat(4100) + '只限这封邮件'
    w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, text, sec(1))]))
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    expect(w.reviewPrompts[0]).toContain(SAY_ENGLISH)
    expect(w.reviewPrompts[0]).not.toContain('只限这封邮件')
    expect(await activeOf(w)).toEqual([])
    expect(await draftsOf(r.entryId)).toMatchObject([{ action: 'handed', draftState: 'open', draft: { content: ENGLISH.content } }])
    expect((await markOf(w))?.seq).toBe(1)
  })

  it.each(['用户', '助手'])('回看时后面的%s长消息没读完，只有用户的话影响前一句', async speaker => {
    const tail = speaker === '用户' ? user : assistant
    w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, SAY_ENGLISH, sec(1)),
      tail(2, '文'.repeat(4100) + '仅限这次', sec(2))]))
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    expect(await activeOf(w)).toHaveLength(speaker === '用户' ? 0 : 1)
    expect(await draftsOf(r.entryId)).toHaveLength(speaker === '用户' ? 1 : 0)
  })

  it('坏一条只丢一条：同一批里好的照写', async () => {
    w.reviewReplies.push({ items: [{ ...ENGLISH, name: '' }, PNPM] })
    await dream(w)
    expect((await activeOf(w)).map(r => r.name)).toEqual([PNPM.name])
  })

  it('类型不在场景里、带密钥、字段坏各跳过一条：运行记录按步骤和原因各计 1 处，总数是 3', async () => {
    w.reviewReplies.push({ items: [{ ...ENGLISH, type: 'no-such-type' }, { ...ENGLISH, content: `用这个 key：${FAKE_SECRET.sk}` }, { ...ENGLISH, name: '' }] })
    await dream(w)
    const skipped = (await w.dreams.read()).records.get('/proj/a')?.lastResult?.skipped
    expect(skipped?.total).toBe(3)
    expect(skipped?.counts).toHaveLength(3)
    expect(skipped?.counts).toEqual(expect.arrayContaining([
      { step: 'session-review', reason: 'unknown-type', n: 1 },
      { step: 'session-review', reason: 'has-secret', n: 1 },
      { step: 'session-review', reason: 'draft-unusable', n: 1 },
    ]))
  })

  it('新建前复核发现会话标了不回看：这个会话停下，新建那条跳过照记明细，处数不计（停下是整段的事，不算这一条没做成）', async () => {
    w.stepDreams = intercept(w.dreams, 'addReviewConclusions', async () => { await w.noReview.mark('s1', sec(100)) })
    w.reviewReplies.push({ items: [ENGLISH] })
    expect((await dream(w)).kind).toBe('completed')
    expect(await activeOf(w)).toEqual([])
    const skipped = (await w.dreams.read()).records.get('/proj/a')?.lastResult?.skipped
    expect(skipped?.items).toEqual([expect.objectContaining({ step: 'session-review', kind: 'create', reason: 'no-review' })])
    expect(skipped?.counts).toEqual([])
  })

  it('整份不是 JSON：这一批失败，这个会话水位不动', async () => {
    w.reviewReplies.push('不是 JSON')
    const r = await dream(w)
    expect(await activeOf(w)).toEqual([])
    expect(await markOf(w)).toBeUndefined()
    expect((await reviewOf(r.entryId)).sessions).toEqual([expect.objectContaining({ sessionId: 's1', state: 'failed' })])
  })
})

describe('写下的新记忆', () => {
  it('经新建写下，记录合格式，出处是依据区间、用户明说、时间取依据里最早的；回执在批次条目上', async () => {
    w.reviewReplies.push({ items: [{ ...ENGLISH, evidence: [3, 1], factTime: '2025-03', isGlobal: true }] })
    const r = await dream(w)
    const [created] = await activeOf(w)
    expect(memoryRecordSchema.safeParse(created).success).toBe(true)
    expect(created).toMatchObject({
      scope: 'workspace', workspacePath: '/proj/a', type: 'preference', name: ENGLISH.name, content: ENGLISH.content, factTime: '2025-03',
      confidence: 0.9, globalCandidate: true,
      source: { sessionId: 's1', eventRange: [1, 5], sourceMode: 'user-explicit' },
    })
    expect(anchorsOf(created!)[0]).toMatchObject({ initiator: 'user', evidence: { user: true, tool: false }, at: sec(1), change: 'create', by: 'dreams' })
    const receipts = (await ledgerEntry(w, r.entryId!))!.changes!
    expect(receipts).toEqual([expect.objectContaining({ kind: 'create', memoryId: created!.id, fields: ['name', 'summary', 'content', 'tags', 'factTime'] })])
    const items = (await reviewOf(r.entryId)).items
    expect(items).toEqual([expect.objectContaining({ action: 'created', memoryId: created!.id, receiptOp: receipts[0]!.op })])
    expect(items[0]!.excerpts.map(e => e.seq)).toEqual([1, 5])
  })

  it('写下之后、提交后步骤做完之前进程退出：下次进写入段补上回执和结论身份', async () => {
    let isCrashed = false
    w.runStore = intercept(w.store, 'finishOp', () => {
      if (isCrashed) return
      isCrashed = true
      return 'throw'
    })
    w.reviewReplies.push({ items: [ENGLISH] })
    const r = await dream(w)
    expect(r.kind).toBe('failed')
    const [created] = await activeOf(w)
    expect(created).toBeDefined()
    expect(await markOf(w)).toBeUndefined()
    await w.store.writeSection(async () => {})
    expect((await ledgerEntry(w, r.entryId!))!.changes!.map(c => c.memoryId)).toEqual([created!.id])
    expect((await entryOf(w))?.conclusions).toEqual([expect.objectContaining({ state: 'committed', memoryId: created!.id, seqs: [1] })])
    // 重跑同一段：同一个结论不再写一遍
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(await activeOf(w)).toHaveLength(1)
  })
})

describe('和已有记忆的关系', () => {
  const near = { type: 'preference', name: '提交信息语言', summary: ENGLISH.summary, content: ENGLISH.content }
  const similar = { type: 'knowledge', name: '提交信息格式', summary: '提交信息的格式约定', content: '提交信息标题不超过七十二个字符。' }

  it('没有近似、相近：不问第二次，直接新建', async () => {
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(w.relationPrompts).toEqual([])
    expect(await activeOf(w)).toHaveLength(1)
  })

  // 护的是行为：回看补记比的是已有记忆现在的内容。选项默认关由 search-prior-state.spec.ts 里「默认不看旧状态」那条护
  it('旧状态命中进不了近似和相近：已有记忆只在变化记录的旧状态里含结论的词时，不问第二次，直接新建', async () => {
    const previous = `${ENGLISH.name} ${ENGLISH.summary} ${ENGLISH.content}`
    const [old] = await seed(w, [{ type: 'knowledge', name: '代码托管', summary: '代码放哪里', content: '代码放在自建 Gitea 上。', stateSince: NOW - 1000, changeTrail: [{ at: NOW - 1000, kind: 'state-change', previous }] }])
    // 对照：普通检索打开旧状态补召回时，同样的查询能补进这条
    const prior = await findMemoryCandidates({ query: `${ENGLISH.name}\n${ENGLISH.summary}\n${ENGLISH.content}`, scope: { kind: 'visible', workspacePath: '/proj/a', usesGlobal: true }, includesPriorState: true }, { store: w.store })
    expect(prior.candidates.map(c => c.record.id)).toEqual([old!.id])
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(w.relationPrompts).toEqual([])
    expect(await activeOf(w)).toHaveLength(2)
  })

  it('上一次还原写下了意见：找结论、问关系两次调用的系统提示词末尾单独一节都带着它，用户消息里没有', async () => {
    await seed(w, [similar])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'new' }] })
    const preRunSnapshots = await snapshotsWithNote(w.root, W, { store: w.store, decisions: w.decisions })
    expect((await runDreams(W, { by: 'manual' }, { ...runDeps(w), preRunSnapshots })).kind).toBe('completed')
    expect([w.reviewSystems.length, w.relationSystems.length]).toEqual([1, 1])
    expectRestoreNoteAtEnd(w.reviewSystems[0]!, REVIEW_SYSTEM)
    expectRestoreNoteAtEnd(w.relationSystems[0]!, REVIEW_RELATION_SYSTEM_PROMPT)
    for (const user of [...w.reviewPrompts, ...w.relationPrompts]) expect(user).not.toContain(RESTORE_NOTE)
  })

  it('没有还原时写下的意见：找结论、问关系两次调用的系统提示词和常量全等，末尾不多一节', async () => {
    await seed(w, [similar])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'new' }] })
    expect((await runDreams(W, { by: 'manual' }, runDeps(w))).kind).toBe('completed')
    expect(w.reviewSystems).toEqual([REVIEW_SYSTEM])
    expect(w.relationSystems).toEqual([REVIEW_RELATION_SYSTEM_PROMPT])
  })

  it('只有相近、模型判 new：新建', async () => {
    await seed(w, [similar])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'new' }] })
    await dream(w)
    expect(w.relationPrompts).toHaveLength(1)
    expect(await activeOf(w)).toHaveLength(2)
  })

  it('近似、模型判 new：不新建，交给用户', async () => {
    await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'new' }] })
    const r = await dream(w)
    expect(await activeOf(w)).toHaveLength(1)
    expect((await draftsOf(r.entryId))[0]!.draft!.adopt).toEqual({ kind: 'create' })
  })

  it('same-holds、目标精确属于本项目：补证那一条，不新建', async () => {
    const [target] = await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const r = await dream(w)
    const all = await activeOf(w)
    expect(all).toHaveLength(1)
    expect(anchorsOf(all[0]!)[0]).toMatchObject({ sessionId: 's1', eventRange: [1, 1], change: 'corroborate' })
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'corroborated', memoryId: target!.id })])
  })

  it('same-holds、目标是全局记忆：交给用户，采纳是对它补证', async () => {
    const [target] = await seed(w, [near], GLOBAL)
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const r = await dream(w)
    expect(anchorsOf((await w.store.get(target!.id, GLOBAL))!)).toHaveLength(1)
    expect((await draftsOf(r.entryId))[0]!.draft!.adopt).toMatchObject({ kind: 'corroborate', memoryId: target!.id, scopeKey: 'global' })
  })

  for (const relation of ['conflict', 'unsure', 'whatever']) {
    it(`模型判 ${relation}：交给用户，采纳是新建`, async () => {
      await seed(w, [near])
      w.reviewReplies.push({ items: [ENGLISH] })
      w.relationReplies.push({ relations: [{ item: 1, relation, target: 1 }] })
      const r = await dream(w)
      expect(await activeOf(w)).toHaveLength(1)
      expect((await draftsOf(r.entryId))[0]!.draft!.adopt).toEqual({ kind: 'create' })
    })
  }

  it('模型没回这一条：交给用户', async () => {
    await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [] })
    const r = await dream(w)
    expect(await draftsOf(r.entryId)).toHaveLength(1)
  })

  it('目标编号不在这次的编号表里：不自动写，交给用户，采纳是新建', async () => {
    await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 7 }] })
    const r = await dream(w)
    expect(anchorsOf((await activeOf(w))[0]!)).toHaveLength(1)
    expect((await draftsOf(r.entryId))[0]!.draft!.adopt).toEqual({ kind: 'create' })
  })

  it('第二次调用读不出：这一批失败，水位不动', async () => {
    await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push('坏的')
    await dream(w)
    expect(await markOf(w)).toBeUndefined()
    expect(await activeOf(w)).toHaveLength(1)
  })

  it('目标的出处是别的宿主的同名会话、同一个步骤号：不算已有这处出处，照常补证', async () => {
    const [target] = await seed(w, [{ ...near, sourceTrail: [{ sessionId: 's1', eventRange: [1, 1], sourceMode: 'user-explicit', at: sec(1), change: 'create', host: 'antigravity', digest: 'ab'.repeat(32) }] }])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const r = await dream(w)
    expect(anchorsOf((await w.store.get(target!.id, W))!).map(a => a.host)).toEqual([undefined, 'antigravity'])
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'corroborated' })])
  })

  it('目标已有同会话同区间的出处：不再补证，算处理过', async () => {
    const [target] = await seed(w, [{ ...near, sourceTrail: [{ sessionId: 's1', eventRange: [1, 1], sourceMode: 'user-explicit', at: sec(1), change: 'create' }] }])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'same-holds', target: 1 }] })
    const r = await dream(w)
    expect(anchorsOf((await w.store.get(target!.id, W))!)).toHaveLength(1)
    expect((await markOf(w))?.seq).toBe(6)
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'already-anchored' })])
  })

  it('关系判断给目标的完整正文和事实时间，疑似密钥遮盖', async () => {
    const body = `${'很长的正文'.repeat(200)} 提交信息 ${FAKE_SECRET.github}`
    await seed(w, [{ ...near, content: body, factTime: '2024-06' }])
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(w.relationPrompts[0]).toContain('很长的正文'.repeat(200))
    expect(w.relationPrompts[0]).toContain('2024-06')
    expect(w.relationPrompts[0]).not.toContain(FAKE_SECRET.github)
  })

  it('取候选时读不全：这条延后，挡住水位', async () => {
    w.stepStore = intercept(w.store, 'readRaw', () => {}, (_call, result) => {
      (result as { quarantined: unknown[] }).quarantined.push({ path: 'x', reason: 'parse' })
    })
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(await activeOf(w)).toEqual([])
    expect((await markOf(w))?.seq ?? -1).toBeLessThan(1)
  })

  it('补证之前前台又写下一条相近的：候选变了，不补证，这条延后挡住水位', async () => {
    const [target] = await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push(async () => {
      await seed(w, [{ type: 'preference', name: '前台新写的', summary: '提交信息的语言', content: '用户要求提交信息一律用英文写，标题也一样。' }])
      return { relations: [{ item: 1, relation: 'same-holds', target: 1 }] }
    })
    await dream(w)
    expect(anchorsOf((await w.store.get(target!.id, W))!)).toHaveLength(1)
    expect((await markOf(w))?.seq ?? -1).toBeLessThan(1)
  })

  it('同一批前面新建的一条成了补证那条的候选：补证复核不过、延后，运行记录按原因计 1 处，和新建路同一口径', async () => {
    const [target] = await seed(w, [near])
    const titled = { ...ENGLISH, name: '提交标题也用英文', summary: '提交信息的语言', content: '用户要求提交信息一律用英文写，标题也一样。' }
    w.reviewReplies.push({ items: [titled, ENGLISH] })
    w.relationReplies.push({ relations: [{ item: 1, relation: 'new' }, { item: 2, relation: 'same-holds', target: 1 }] })
    await dream(w)
    expect((await activeOf(w)).map(m => m.name).sort()).toEqual([near.name, titled.name].sort())
    expect(anchorsOf((await w.store.get(target!.id, W))!)).toHaveLength(1)
    const skipped = (await w.dreams.read()).records.get('/proj/a')?.lastResult?.skipped
    expect(skipped?.counts).toEqual([{ step: 'session-review', reason: 'candidates-changed', n: 1 }])
  })

  it('补证目标在判断之后被改过：不补证，这条延后挡住水位', async () => {
    const [target] = await seed(w, [near])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push(async () => {
      await w.store.update(target!, cur => ({ ...cur, content: `${cur.content}（改过）` }))
      return { relations: [{ item: 1, relation: 'same-holds', target: 1 }] }
    })
    await dream(w)
    expect(anchorsOf((await w.store.get(target!.id, W))!)).toHaveLength(1)
    expect((await markOf(w))?.seq ?? -1).toBeLessThan(1)
  })
})

describe('结论身份', () => {
  it('同一句话支持的两条不同结论都写', async () => {
    // 两条结论各自不和对方相近：写下前一条不改变后一条的候选
    w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, '前端框架是 Svelte，单测工具选 Vitest', sec(1))]))
    const svelte = { ...ENGLISH, type: 'knowledge', name: '前端框架', summary: '前端框架是 Svelte', content: '前端框架是 Svelte。' }
    const vitest = { ...ENGLISH, type: 'knowledge', name: '单测工具', summary: '单测工具选 Vitest', content: '单测工具选 Vitest。' }
    w.reviewReplies.push({ items: [svelte, vitest] })
    await dream(w)
    expect(await activeOf(w)).toHaveLength(2)
  })

  it('换了说法的同一结论（相似度过阈值）重跑时排除，不写也不交给用户', async () => {
    w.stepDreams = intercept(w.dreams, 'commitReviewMark', () => 'throw')
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    w.stepDreams = w.dreams
    w.reviewReplies.push({ items: [{ ...ENGLISH, content: `${ENGLISH.content}`.replace('。', '！') }] })
    const r = await dream(w)
    expect(await activeOf(w)).toHaveLength(1)
    expect(await draftsOf(r.entryId)).toEqual([])
    expect((await markOf(w))?.seq).toBe(6)
  })

  it('部分写入后失败重跑：新建、补证、交给用户的都不重复', async () => {
    const near = { type: 'knowledge', name: '包管理', summary: PNPM.summary, content: PNPM.content }
    const [target] = await seed(w, [near])
    const inferred = { ...ENGLISH, kind: 'inferred', name: '可能喜欢英文', content: '用户可能偏好英文界面。', summary: '可能偏好英文' }
    const reply = { items: [ENGLISH, PNPM, inferred] }
    // 只有 pnpm 那条和已有的是同一件事
    const rule = relate((item, memories) => {
      const hit = memories.find(m => m.name === near.name)
      return item.content === PNPM.content && hit !== undefined ? { relation: 'same-holds', target: hit.index } : { relation: 'new' }
    })
    w.stepDreams = intercept(w.dreams, 'commitReviewMark', () => 'throw')
    w.reviewReplies.push(reply)
    w.relationReplies.push(rule)
    const first = await dream(w)
    expect(first.kind).toBe('failed')
    w.stepDreams = w.dreams
    w.reviewReplies.push(reply)
    w.relationReplies.push(rule)
    const second = await dream(w)
    expect((await activeOf(w)).map(r => r.name).sort()).toEqual([ENGLISH.name, near.name].sort())
    expect(anchorsOf((await w.store.get(target!.id, W))!).filter(a => a.sessionId === 's1')).toHaveLength(1)
    const drafts = [...await draftsOf(first.entryId), ...await draftsOf(second.entryId)]
    expect(drafts).toHaveLength(1)
  })

  it('水位越过之后结论身份删掉', async () => {
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect((await entryOf(w))?.conclusions).toEqual([])
    expect((await markOf(w))?.seq).toBe(6)
  })
})

describe('水位', () => {
  it('会话 A 做完、B 失败：A 推，B 不推', async () => {
    w.sessions.set('s2', logOf('s2', [turn(0, sec(50)), user(1, '另一段话', sec(51))]))
    w.entries = [entry('s1'), entry('s2')]
    w.reviewReplies.push({ items: [] }, '坏的')
    await dream(w)
    expect((await markOf(w, 's1'))?.seq).toBe(6)
    expect(await markOf(w, 's2')).toBeUndefined()
  })

  it('报告段写不上：水位不动，运行按出错收', async () => {
    const put = w.ledgerTable.put.bind(w.ledgerTable)
    vi.spyOn(w.ledgerTable, 'put').mockImplementation(async (id, value) => {
      if (value.sessionReview !== undefined) throw new Error('注入的失败')
      return put(id, value)
    })
    w.reviewReplies.push({ items: [{ ...ENGLISH, kind: 'inferred' }] })
    const r = await dream(w)
    expect(r.kind).toBe('failed')
    expect(await markOf(w)).toBeUndefined()
  })

  // 前 FACTS.length 条是用户说的那件事，之后的是闲话
  const many = (n: number) => logOf('s1', [turn(0, sec(0)), ...Array.from({ length: n }, (_, i) => user(i + 1, FACTS[i] ?? `第 ${i + 1} 件事`, sec(i + 1)))])
  const FACTS = [
    '部署走 GitHub Actions', '数据库用 PostgreSQL 十六', '前端框架选 Svelte', '周报每周五下午交', '测试覆盖率不设硬指标',
    '日志统一输出成 JSON', '接口超时定为三十秒', '图标库换成 Lucide', '版本号按语义化规则', '代码评审至少一人通过',
    '分支名用短横线连接', '时区统一用新加坡时间', '文档放在 docs 目录', '密钥放进钥匙串', '构建产物不进仓库',
    '提交前跑类型检查', '依赖升级每月一次', '错误码用四位数字', '缓存过期一小时', '图片统一转成 WebP', '会议纪要当天发',
  ]
  const stated = (i: number) => ({ kind: 'stated', type: 'knowledge', name: FACTS[i - 1]!, summary: FACTS[i - 1]!, content: `${FACTS[i - 1]!}。`, evidence: [i] })

  it('一批 9 条直接陈述全部写下：写下的条数不设上限，不延后，水位推到批末', async () => {
    w.sessions.set('s1', many(10))
    w.reviewReplies.push({ items: Array.from({ length: 9 }, (_, i) => stated(i + 1)) })
    await dream(w)
    expect(await activeOf(w)).toHaveLength(9)
    expect((await markOf(w))?.seq).toBe(10)
    expect((await w.dreams.read()).records.get('/proj/a')?.reviewPending).toBeUndefined()
  })

  it('一批 21 条推断全部交给用户（含一条空依据的）：份数不设上限，不延后，水位推到批末', async () => {
    w.sessions.set('s1', many(21))
    const items = Array.from({ length: 21 }, (_, i) => ({ ...stated(i + 1), kind: 'inferred' }))
    items[20]!.evidence = []
    w.reviewReplies.push({ items })
    const r = await dream(w)
    expect(await draftsOf(r.entryId)).toHaveLength(21)
    expect((await markOf(w))?.seq).toBe(21)
    expect((await w.dreams.read()).records.get('/proj/a')?.reviewPending).toBeUndefined()
  })

  it('一个会话两批：第二批失败时，第一批的写入和稿留着，水位推到第一批处理完的位置', async () => {
    w.sessions.set('s1', many(70))
    w.reviewReplies.push({ items: [stated(2), { ...stated(3), kind: 'inferred' }] }, '坏的')
    const r = await dream(w)
    expect(await activeOf(w)).toHaveLength(1)
    expect(await draftsOf(r.entryId)).toHaveLength(1)
    expect((await markOf(w))?.seq).toBe(60)
  })
})

describe('不占改动量', () => {
  it('新建不占这次运行的改动量：先新建一条，同一次运行里的补证照样有名额', async () => {
    // 在用的只有一条：这次运行的改动量上限是 1
    w.config = { ...w.config, maxChangeRatio: 0.01 }
    const deploy = { kind: 'stated', type: 'knowledge', name: '部署方式', summary: '部署走 GitHub Actions', content: '项目部署走 GitHub Actions。', evidence: [1] }
    const near = { type: 'knowledge', name: '部署方式', summary: deploy.summary, content: deploy.content }
    const [target] = await seed(w, [near])
    // 新建在会话 s1、补证在会话 s2，两条互不相近：补证那条的候选不因新建而变
    w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, SAY_ENGLISH, sec(1))]))
    w.sessions.set('s2', logOf('s2', [turn(0, sec(20)), user(1, '部署走 GitHub Actions', sec(21))]))
    w.entries = [entry('s1'), entry('s2')]
    w.reviewReplies.push({ items: [ENGLISH] }, { items: [deploy] })
    w.relationReplies.push(relate((item, memories) => {
      const hit = memories.find(m => m.name === near.name)
      return item.content === deploy.content && hit !== undefined ? { relation: 'same-holds', target: hit.index } : { relation: 'new' }
    }))
    await dream(w)
    expect((await activeOf(w)).map(r => r.name).sort()).toEqual([ENGLISH.name, near.name].sort())
    expect(anchorsOf((await w.store.get(target!.id, W))!)[0]).toMatchObject({ sessionId: 's2', change: 'corroborate' })
  })
})

describe('同一次运行里刚合并的保留方', () => {
  // 两条同义记忆：A 和回看要补证的结论说的是同一件事，B 是 A 的零碎重复
  const KEEPER = { id: 'mem_a', type: 'preference', name: '提交信息语言', summary: ENGLISH.summary, content: ENGLISH.content }
  const PIECE = { id: 'mem_b', type: 'preference', name: '提交说明用英文', summary: '提交说明写英文', content: '提交说明也要写英文。' }
  const FUSED = { name: KEEPER.name, summary: KEEPER.summary, tags: ['commit'], content: '用户要求提交信息一律用英文写，提交说明也一样。' }
  /** 合并的模型替身：第一次把 B 并进 A，之后不再合并；其余提示词照回看补记的替身回。 */
  function mergeOnce() {
    const base = w.llm
    let merges: unknown[] = [{ keep: KEEPER.id, merge: [PIECE.id], ...FUSED }]
    w.llm = {
      model: base.model,
      complete: async (prompt, signal, onUsage) => {
        if (!prompt.system.includes('合并成一条')) return base.complete(prompt, signal, onUsage)
        const reply = JSON.stringify({ merges })
        merges = []
        return reply
      },
    }
  }
  /** 计划：维护 → 合并零碎记忆 → 回看补记（插件计划里的先后），合并做完时记下 A 的文件原文。 */
  async function dreamWithMerge(onMerged: (text: string) => void = () => {}) {
    const merge = mergeFragmentsStep({ store: w.store, dreams: w.dreams, decisions: w.decisions, tier: () => 'trust', focusTypes: () => [], minActive: 1 })
    const watched: DreamsStep = { ...merge, async run(ctx) { await merge.run(ctx); onMerged(await fileOf(KEEPER.id)) } }
    return runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: [maintainStep({ store: w.store, maxTopics: () => 30 }), watched, sessionReviewStep(reviewDeps(w))] })
  }
  const fileOf = async (id: string) => readFile((await w.store.locate(id, W))!.filePath, 'utf8')
  const onKeeper = relate((_item, memories) => {
    const hit = memories.find(m => m.name === KEEPER.name)
    return hit === undefined ? { relation: 'new' } : { relation: 'same-holds', target: hit.index }
  })
  const fromS1 = async (id: string) => anchorsOf((await w.store.get(id, W))!).filter(a => a.sessionId === 's1')
  const stable = ({ lastWriteOp: _op, recallCount: _c, lastRecalledAt: _a, ...rest }: MemoryRecord) => rest

  it('回看读到重复 A 的聊天：这次运行不改 A 的文件，结论延后、水位停在它之前；运行结束后单撤合并成功', async () => {
    const [a, b] = await seed(w, [KEEPER, PIECE])
    mergeOnce()
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push(onKeeper)
    let merged: string | undefined
    const r = await dreamWithMerge(text => { merged = text })
    expect(r.kind).toBe('completed')
    expect(merged).toContain(FUSED.content)
    expect(await fileOf(KEEPER.id)).toBe(merged)
    expect(await fromS1(KEEPER.id)).toEqual([])
    expect((await reviewOf(r.entryId)).items).toEqual([])
    // 依据是 #1：水位停在它前面那条事件上
    expect((await markOf(w))?.seq).toBe(0)
    // 按延后收，不列进这次运行跳过的操作
    expect((await w.dreams.read()).records.get('/proj/a')?.lastResult?.skipped?.items ?? []).toEqual([])
    const forget = (await ledgerEntry(w, r.entryId!))!.changes!.find(c => c.kind === 'forget')!
    // 自动合并的回执撤销不收：这里看的是合并这一组撤得回去，先标成采纳稿留下的
    await markAdopted(w.decisions, r.entryId!, [forget.op])
    expect(await undo(w, r.entryId!, forget.op)).toMatchObject({ kind: 'undone' })
    expect(stable((await w.store.get(KEEPER.id, W))!)).toEqual(stable(a!))
    expect(stable((await w.store.get(PIECE.id, W))!)).toEqual(stable(b!))
  })

  it('下一次运行：A 不再留给下次，补证照常写上', async () => {
    await seed(w, [KEEPER, PIECE])
    mergeOnce()
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push(onKeeper)
    await dreamWithMerge()
    expect(await fromS1(KEEPER.id)).toEqual([])
    w.reviewReplies.push({ items: [ENGLISH] })
    w.relationReplies.push(onKeeper)
    const r = await dreamWithMerge()
    expect(await fromS1(KEEPER.id)).toEqual([expect.objectContaining({ eventRange: [1, 1], change: 'corroborate' })])
    expect((await w.store.get(KEEPER.id, W))!.content).toBe(FUSED.content)
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'corroborated', memoryId: KEEPER.id })])
    expect((await markOf(w))?.seq).toBe(6)
  })
})

describe('同一次运行里刚新建的记忆', () => {
  // 两个会话说同一件事：s1 那句在 #1，s2 先说了句别的，那句在 seq 2
  const SAID = /\[#(\d+)\][^\n]*以后提交信息一律用英文写/
  /** 补记的模型替身：按提示词里那句话的编号给结论（每次运行里谁先被问都一样）。 */
  const sayEnglish = (user: string) => {
    const hit = SAID.exec(user)
    return { items: hit === null ? [] : [{ ...ENGLISH, evidence: [Number(hit[1])] }] }
  }
  const onCreated = relate((_item, memories) => {
    const hit = memories.find(m => m.name === ENGLISH.name)
    return hit === undefined ? { relation: 'new' } : { relation: 'same-holds', target: hit.index }
  })
  /** 跑一次：两个会话各问一次补记，有近似时问一次关系。 */
  async function dreamTwoSessions() {
    w.reviewReplies.push(sayEnglish, sayEnglish)
    w.relationReplies.push(onCreated)
    return dream(w)
  }
  beforeEach(() => {
    w.sessions.set('s2', logOf('s2', [turn(0, sec(20)), user(1, '先看一下构建日志', sec(21)), user(2, SAY_ENGLISH, sec(22))]))
    w.entries = [entry('s1'), entry('s2')]
  })
  const anchorsBy = (r: MemoryRecord, sessionId: string) => anchorsOf(r).filter(a => a.sessionId === sessionId)

  it('第一个会话新建，第二个会话说同一件事：补证延后，新建的那条不变、不进报告、不记跳过，第二个会话水位不越过它；新建能单独撤销', async () => {
    const r = await dreamTwoSessions()
    expect(r.kind).toBe('completed')
    const [created] = await activeOf(w)
    const receipt = (await ledgerEntry(w, r.entryId!))!.changes!.find(c => c.kind === 'create')!
    expect(receipt.memoryId).toBe(created!.id)
    // 新建之后没有别的写入：文件的提交标记还是新建那一次
    expect((await w.store.locate(created!.id, W))!.writeOp).toBe(receipt.op)
    expect(anchorsBy(created!, 's2')).toEqual([])
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'created', memoryId: created!.id })])
    expect((await w.dreams.read()).records.get('/proj/a')?.lastResult?.skipped?.items ?? []).toEqual([])
    expect((await markOf(w, 's1'))?.seq).toBe(6)
    expect((await markOf(w, 's2'))?.seq).toBe(1)
    // 自动新建的回执撤销不收：这里看的是新建这一条撤得回去，先标成采纳稿留下的
    await markAdopted(w.decisions, r.entryId!, [receipt.op])
    expect(await undo(w, r.entryId!, receipt.op)).toMatchObject({ kind: 'undone' })
    expect(await activeOf(w)).toEqual([])
  })

  it('下一次运行：新建的那条不再留给下次，第二个会话的补证照常写上', async () => {
    await dreamTwoSessions()
    const [created] = await activeOf(w)
    expect(anchorsBy(created!, 's2')).toEqual([])
    const r = await dreamTwoSessions()
    const after = (await w.store.get(created!.id, W))!
    expect(anchorsBy(after, 's2')).toEqual([expect.objectContaining({ eventRange: [2, 2], change: 'corroborate' })])
    expect((await reviewOf(r.entryId)).items).toEqual([expect.objectContaining({ action: 'corroborated', memoryId: created!.id })])
    expect((await markOf(w, 's2'))?.seq).toBe(2)
  })
})
