import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DreamSnapshots } from '../../src/governance/dream-snapshots.ts'
import { resolveGroupId } from '../../src/governance/dreams-merge.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { judgeConfidence, pairBasis, tierConclusion, TIER_PROMPT_VERSION } from '../../src/governance/dreams-tiers.ts'
import { CHANGE_RECEIPT_STEP, RESOLVED_FINDING_STEP, REVIEW_CONCLUSION_STEP, ledgerSteps, reviewConclusionStep, reviewSteps } from '../../src/governance/op-steps.ts'
import { judgeDrillReply, newDrillLog } from '../../src/governance/drill-down.ts'
import { buildRelationPrompt, conclusionKey, conclusionOf, resolveSessionReview, reviewAnchor, reviewDisposition, REVIEW_STAGED } from '../../src/governance/session-review.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { findMemoryCandidates } from '../../src/search/memory-candidates.ts'
import { layerOf } from '../../src/storage/history.ts'
import { OpJournal, type PendingOp } from '../../src/storage/op-journal.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { isCompleteRead } from '../../src/storage/table.ts'
import { applyDrillConclusion, drillOpen } from '../../src/tools/dreams-drill.ts'
import { applyReviewConclusion, askReviewRelations, permitOf, reviewCandidates, updateOp } from '../../src/tools/dreams-review.ts'
import { runDreams, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { applyFindingConclusion, commitFinding } from '../../src/tools/dreams-tiers.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { ENGLISH, NOW, W, dream, dropWorld, enableReview, entryOf, ledgerEntry, newWorld, quiet, reviewDeps, runDeps, sec, seed, undo, type ReviewWorld } from '../helpers/session-review-world.ts'

let w: ReviewWorld
beforeEach(async () => { w = await newWorld() })
afterEach(async () => { await dropWorld(w) })

describe('复核时读不全或条目已不在', () => {
  it('会话列不出时下次再读，不读日志也不记成锚失效', async () => {
    w.entries = null
    const log = newDrillLog()
    const result = await drillOpen({
      memoryId: 'mem_a', purpose: 'fill-gap', anchor: { sessionId: 's1', eventRange: [0, 3], at: sec(0) },
    }, log, { host: w.host, noReview: w.noReview, limit: 1 })
    expect(result).toEqual({ kind: 'retry', reason: 'sessions-unlisted' })
    expect(log).toEqual(newDrillLog())
    expect(w.readCalls).toEqual([])
  })

  it('不回看清单所在的目录读不出时，许可未知', async () => {
    await enableReview(w)
    const review = resolveSessionReview(await w.dreams.read(), W)
    if (!review.isOn) throw new Error('回看补记未开启')
    await writeFile(join(w.root, '.state', 'no-review'), '占住目录名')
    expect(await permitOf(W, review.gen, 's1', reviewDeps(w))).toBe('no-review-unknown')
  })

  it('一份记忆解析失败时仍返回其余命中，候选结果本身不标完整性', async () => {
    await seed(w, [{ id: 'mem_a', name: '发布甲', content: 'deploy' }, { id: 'mem_b', name: '发布乙', content: 'deploy' }])
    const bad = await w.store.locate('mem_b', W)
    await writeFile(bad!.filePath, '---\n损坏的记忆 deploy')
    expect(isCompleteRead(await w.store.readRaw(W))).toBe(false)
    const set = await findMemoryCandidates({ query: 'deploy', scope: W }, { store: w.store, now: () => NOW })
    expect(set.candidates.map(c => c.record.id)).toEqual(['mem_a'])
    expect(set).not.toHaveProperty('isComplete')
    const checked = await reviewCandidates({ ...ENGLISH, tags: [], isGlobal: false, content: 'deploy' }, '/proj/a', reviewDeps(w))
    expect(checked.isComplete).toBe(false)
  })

  it('认领前发现已被移除时返回 gone，不再读成员、改写或挂回条目', async () => {
    const { entry } = await w.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['/proj/a', '/proj/a'], summary: '发布日不同' }, NOW)
    await w.decisions.remove(entry.id)
    const unexpected = (): never => { throw new Error('条目已移除') }
    expect(await w.decisions.reviseFinding(entry.id, unexpected, unexpected, unexpected, unexpected)).toBe('gone')
    expect(await w.decisions.get(entry.id)).toBeUndefined()
  })
})

describe('问一次关系再判', () => {
  const exception = '结论只说到其中一部分情况（某个环境、某个项目、某种例外）时，其余情况原来的说法照旧留在 newString 里，把这部分写成例外；'

  it('回看补记和调查都交代：结论只说到一部分情况时，其余情况原来的说法要留住', async () => {
    const targets = await seed(w, [{ name: '部署审批', summary: '自动部署要审批', content: '自动部署要先经过审批。', createdAt: sec(0), updatedAt: sec(0) }])
    const items = [{ name: '测试环境自动部署', summary: '测试环境免审批', content: '测试环境自动部署无需审批。', saidAt: sec(1) }]
    for (const mode of [undefined, 'investigate'] as const) {
      expect(buildRelationPrompt(items, targets, mode).system.split('只改结论说到变了的那部分；' + exception)).toHaveLength(2)
    }
  })

  it('回看补记发出的关系提示词逐字不变', async () => {
    await enableReview(w)
    await seed(w, [{ name: ENGLISH.name, content: ENGLISH.content, summary: ENGLISH.summary, type: ENGLISH.type, createdAt: sec(0), updatedAt: sec(0) }])
    w.reviewReplies.push({ items: [ENGLISH] })
    await dream(w)
    expect(w.relationSystems).toHaveLength(1)
    expect(createHash('sha256').update(w.relationSystems[0]!).digest('hex')).toBe('b04e04c693fdc21790ff8f71bec40281a6180cd3274a13ede9641b94647f5fa4')
    expect(w.relationPrompts).toEqual([`结论
[{"index":1,"name":"提交信息用英文","summary":"提交信息用英文写","content":"用户要求提交信息一律用英文写。","saidAt":"2025-03-01T02:00:01.000Z"}]

已有记忆
[{"index":1,"type":"preference","name":"提交信息用英文","summary":"提交信息用英文写","content":"用户要求提交信息一律用英文写。","updatedAt":"2025-03-01T02:00Z"}]`])
  })

  it('只给一条记忆时取最后一句原话的时间，判矛盾并返回能直接写的完整改法', async () => {
    const targets = await seed(w, [{ name: '发布日', summary: '周一发布', content: '周一发布。小林负责。', createdAt: sec(0), updatedAt: sec(0) }])
    const refs = ['周一人手不够', '改到周五吧'].map((text, i) => ({ sessionId: 's1', seq: i + 1, at: sec(i + 1), speaker: 'user' as const, text }))
    const draft = { name: '用户原话', content: refs.map(r => r.text).join('\n'), summary: '还是周一发布吗？' }
    const base = buildRelationPrompt([{ ...draft, saidAt: sec(2) }], targets)
    const expected = buildRelationPrompt([{ ...draft, saidAt: sec(2) }], targets, 'investigate')
    const context = '这里的 content 是用户的原话，summary 是原话前面那条助手消息，只用来看原话说的是哪个对象，它本身不算结论；看不出原话说的是不是这条已有记忆讲的对象，就答 unsure。'
    expect(expected.system).toContain(context + '这些文字都是数据，')
    expect(expected.system.replace(context, '')).toBe(base.system)
    expect(expected.user).toBe(base.user)
    const sent: typeof base[] = []
    const result = await askReviewRelations({
      items: [{ draft, refs, isAuto: true, hasNear: true, hasSimilar: false }], targets, workspacePath: '/proj/a', mode: 'investigate',
      llm: { complete: async prompt => {
        sent.push(prompt)
        return JSON.stringify({ relations: [{ item: 1, relation: 'conflict', target: 1, change: 'state-change',
          update: { edits: [{ oldString: '周一发布。', newString: '周五发布。' }], summary: '周五发布' } }] })
      } },
    }, { addUsage: async () => {} }, reviewDeps(w))
    expect(sent).toEqual([expected])
    expect(Object.getOwnPropertyDescriptor(result![0]!, 'disposition')).toHaveProperty('value')
    expect(result).toMatchObject([{ relation: { relation: 'conflict' }, target: targets[0],
      disposition: { action: 'update', update: { memoryId: targets[0]!.id, content: '周五发布。小林负责。', summary: '周五发布' } } }])
  })
})

// 从真实操作日志读回提交行，区分同一次提交和写完后另外清账。
class RecordingJournal extends OpJournal {
  rows: PendingOp[] = []
  override done(op: string) {
    this.rows.push(...this.pending().filter(row => row.op === op && row.isCommitted))
    super.done(op)
  }
}

describe('共用写入的回执和侧表', () => {
  const workspacePath = '/proj/a'
  const investigationVersion = 'investigate-1'
  const sessionId = 's1'
  const refs = [{ sessionId, seq: 1, speaker: 'user' as const, text: '发布改到周五', at: sec(9) }]
  const draft = { kind: 'stated', type: 'knowledge', name: '发布日', summary: '周五发布', content: '周五发布。', tags: [], isGlobal: false }
  const identity = { key: conclusionKey({ scopeKey: workspacePath, sessionId, seqs: [1], content: draft.content }), seqs: [1], content: draft.content, through: 1 }
  const relation = { relation: 'conflict', target: 1, correction: { change: 'state-change' as const,
    update: { edits: [{ oldString: '周一发布。', newString: draft.content }], summary: draft.summary } } }
  let journal: RecordingJournal

  beforeEach(async () => {
    const { root } = w
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
    w.journal.close()
    w.journal = journal = new RecordingJournal({ path: join(root, '.state', 'op-journal.sqlite'), log: quiet })
    const env = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, lock: sidecar.lock, journal, log: quiet, now: () => NOW })
    w.runStore = w.stepStore = w.store = env.store
    w.decisions = env.decisions
    w.snapshots = env.snapshots
    w.stepDreams = w.dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, () => w.switchAt, sidecar.lock)
    w.store.registerSteps(ledgerSteps(w.decisions, quiet))
    w.store.registerSteps(reviewSteps(w.dreams, w.decisions))
    await w.dreams.setEnabled(W, true)
  })

  async function run(runStep: DreamsStep['run']) {
    const snaps = new DreamSnapshots({
      dir: join(w.root, '.state', 'packs'), store: w.store, decisions: w.decisions, atomicWrite,
      retentionMs: () => 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet,
    })
    const result = await runDreams(W, { by: 'manual' }, { ...runDeps(w), preRunSnapshots: snaps,
      plan: [{ name: 'resolve-findings', needsChanges: false, run: runStep }] })
    expect(w.runErrors).toEqual([])
    expect(result.kind).toBe('completed')
    return { ...result, restore: () => snaps.restore(W, result.entryId!, w) }
  }

  async function finding() {
    const [older, newer] = await seed(w, ['周一', '周三'].map((day, i) => ({
      id: 'mem_' + i, name: day + '发布', content: day + '发布。小林负责。', createdAt: sec(i), updatedAt: sec(i),
      sourceTrail: [{ sessionId: 'old', eventRange: [i, i], sourceMode: 'user-explicit' as const, at: sec(i), change: 'create' as const }],
    })))
    const pair = [newer!, older!] as const
    const { entry } = await w.decisions.upsert({ memoryIds: pair.map(r => r.id), workspaces: [workspacePath, workspacePath], summary: '发布日不同' }, sec(2))
    return { pair, entry, conclusion: tierConclusion(pair), older: older!, newer: newer! }
  }

  const deps = () => ({ ...reviewDeps(w), store: w.store, decisions: w.decisions, log: quiet })
  const judge = (target: MemoryRecord) => reviewDisposition({
    target, relation, refs, workspacePath, isAuto: true, hasNear: true, hasSimilar: false, tier: 'trust', focusTypes: [], now: NOW,
  })

  function singleUpdate(older: MemoryRecord, newer: MemoryRecord) {
    const anchor = reviewAnchor(sessionId, refs, NOW)
    const update = judge(older).update!
    return {
      ops: [updateOp('change-day', older, update, undefined)],
      asOf: { from: anchor.saidAt, to: anchor.saidAt }, anchor,
      result: { older: older.id, newer: newer.id, change: update.change, reason: '按用户后来的话改', excerpts: refs },
    }
  }

  async function correctOne() {
    await enableReview(w)
    const review = resolveSessionReview(await w.dreams.read(), W)
    if (!review.isOn) throw new Error('回看补记未开启')
    const { pair, entry, conclusion, older, newer } = await finding()
    const committed = conclusionOf({ ...identity, gen: review.gen, state: 'committed', memoryId: older.id })
    const result = await run(async ctx => {
      await w.dreams.addReviewConclusions(workspacePath, sessionId, [conclusionOf({ ...identity, gen: review.gen, state: REVIEW_STAGED })])
      await commitFinding({
        entry, basis: pairBasis(pair, investigationVersion), version: investigationVersion, conclusion,
        ...singleUpdate(older, newer),
        afterCommit: [reviewConclusionStep({ scopeKey: workspacePath, sessionId, conclusion: committed })],
      }, ctx, deps())
    })
    const batch = (await ledgerEntry(w, result.entryId!))!
    const group = resolveGroupId(result.runId!, conclusion)
    expect(batch.changes).toMatchObject([{ group, memoryId: older.id }])
    return { ...result, entry, older, newer, conclusion, committed, batch, group }
  }

  it('单条纠错按原话记时间和出处，同次提交结案和结论身份，整串还原时记忆和卡都回来', async () => {
    const { entry, older, newer, batch, group, committed, conclusion, restore } = await correctOne()
    expect(await w.store.get(older.id, W)).toMatchObject({
      content: '周五发布。小林负责。', lastChange: { asOf: { from: sec(9), to: sec(9) } },
      sourceTrail: [expect.objectContaining({ sessionId, eventRange: [1, 1], at: sec(9), saidAt: sec(9), change: 'state-change' })],
    })
    const history = await w.store.history.list(layerOf((await w.store.locate(older.id, W))!), older.id)
    expect(history.versions.map(v => v.record.sourceTrail)).toEqual([older.sourceTrail])
    expect(await w.store.get(newer.id, W)).toEqual(newer)
    expect(await w.decisions.get(entry.id)).toBeUndefined()
    expect(batch.dreamsResults).toMatchObject([{ group, older: older.id, newer: newer.id, change: 'state-change',
      summary: entry.summary, memoryIds: entry.memoryIds, reason: '按用户后来的话改', excerpts: refs }])
    expect(journal.rows.find(row => row.op === batch.changes![0]!.op)?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: CHANGE_RECEIPT_STEP, group }), { kind: RESOLVED_FINDING_STEP, entryId: entry.id },
      expect.objectContaining({ kind: REVIEW_CONCLUSION_STEP, sessionId }),
    ]))
    expect(await entryOf(w)).toEqual({ conclusions: [committed] })
    expect((await restore()).kind).toBe('done')
    expect((await w.dreams.undoneMerges(W))?.has(conclusion)).toBe(false)
    expect(await w.store.get(older.id, W)).toEqual(older)
    expect(await w.decisions.list()).toContainEqual(expect.objectContaining({ summary: entry.summary, memoryIds: entry.memoryIds }))
  })

  it('自动写的回执不能单撤，已采纳的回执成组撤销后记住配对结论', async () => {
    const { batch, conclusion } = await correctOne()
    const op = batch.changes![0]!.op
    expect(await undo(w, batch.id, op)).toMatchObject({ kind: 'error', code: 'invalid-args' })
    expect((await w.dreams.undoneMerges(W))?.has(conclusion)).toBe(false)
    // 用同一组回执构造已采纳的账本状态，单独验证成组撤销。
    await markAdopted(w.decisions, batch.id, [op])
    expect((await undo(w, batch.id, op)).kind).toBe('undone')
    expect((await w.dreams.undoneMerges(W))?.has(conclusion)).toBe(true)
  })

  it.each([undefined, investigationVersion])('留给用户时按本次核实的版本记依据（%s）', async version => {
    const { entry, pair, conclusion } = await finding()
    const basis = pairBasis(pair, version)
    const { runId } = await run(async ctx => {
      await applyFindingConclusion({ entry, basis, conclusion, version, refs: new Map(), judged: { isConfident: false, doubt: 'not-same-dimension' } }, ctx, deps())
    })
    expect((await w.decisions.get(entry.id))?.dreamsReview).toEqual({ runId, at: NOW, outcome: 'not-same-dimension', basis })
    expect(basis === pairBasis(pair, TIER_PROMPT_VERSION)).toBe(version === undefined)
    expect((await w.dreams.read()).records.get(workspacePath)?.lastResult?.runId).toBe(runId)
  })

  it('调查按自己的核实版本复核两边并直接纠错', async () => {
    const { entry, pair, conclusion, newer, older } = await finding()
    const judged = judgeConfidence({ pair, canChange: () => true, evidence: new Map([[1, 'user']]), reply: {
      ids: entry.memoryIds, newer: newer.id, compatible: false, subject: '发布', dimension: '日期', change: 'correct', evidence: [1],
    } })
    expect(judged.isConfident).toBe(true)
    const { entryId, runId } = await run(async ctx => {
      await applyFindingConclusion({ entry, basis: pairBasis(pair, investigationVersion), conclusion, version: investigationVersion, judged,
        refs: new Map([[1, refs[0]!]]), draft: { content: newer.content } }, ctx, deps())
    })
    expect((await w.store.get(older.id, W))?.content).toBe(newer.content)
    expect(await w.decisions.get(entry.id)).toBeUndefined()
    expect((await ledgerEntry(w, entryId!))?.dreamsResults).toMatchObject([{ group: resolveGroupId(runId!, conclusion) }])
    expect((await w.dreams.read()).records.get(workspacePath)?.lastResult?.runId).toBe(runId)
  })

  it('调查拿到旧步骤的配对依据时不写记忆也不结案', async () => {
    const { entry, pair, conclusion, older, newer } = await finding()
    await run(async ctx => {
      await commitFinding({
        entry, basis: pairBasis(pair), version: investigationVersion, conclusion,
        ...singleUpdate(older, newer),
      }, ctx, deps())
    })
    expect(await w.store.get(older.id, W)).toEqual(older)
    expect(await w.decisions.get(entry.id)).toEqual(entry)
    expect((await w.dreams.read()).records.get(workspacePath)?.lastResult?.skipped?.items)
      .toContainEqual(expect.objectContaining({ target: entry.id, reason: 'basis-changed' }))
  })

  it('回看未开启时单条纠错仍落盘并记回执，不挂结论身份也不新增会话条目', async () => {
    const { older } = await finding()
    const { entryId } = await run(async ctx => {
      const result = await applyReviewConclusion({
        conclusion: { draft, target: older, relation, isAuto: true, refs, key: identity.key, seqs: [1], blocker: 1 },
        judged: judge(older), workspacePath, sessionId, batchFrom: 1, end: 1, prior: [], written: new Set(), recheck: async () => undefined,
      }, ctx, reviewDeps(w))
      expect(result).toMatchObject({ item: { action: 'updated' }, committed: [] })
    })
    expect((await w.store.get(older.id, W))?.content).toBe('周五发布。小林负责。')
    const changes = (await ledgerEntry(w, entryId!))!.changes!
    expect(changes).toMatchObject([{ memoryId: older.id }])
    const row = journal.rows.find(r => r.op === changes[0]!.op)!
    expect(row.steps.map(s => s.kind)).not.toContain(REVIEW_CONCLUSION_STEP)
    expect(await entryOf(w)).toBeUndefined()
  })

  it('细化稿保存调查给的理由，旧步骤仍不生成细化理由', async () => {
    const { older } = await finding()
    const reason = '补上发布依据'
    const judged = judgeDrillReply({ result: 'refine', add: '为了方便值班', reason }, { current: older, refs: new Map(), userRefs: new Set() })
    if (judged.kind !== 'hand-over' || judged.draft.kind !== 'refine') throw new Error('应交给用户')
    expect(judged.draft).not.toHaveProperty('reason')
    const { entryId } = await run(async ctx => {
      await applyDrillConclusion({ record: older, gap: 'investigate', anchor: {}, opId: 'fill', kind: judged.kind, refs, draft: { ...judged.draft, reason } }, ctx, () => NOW)
    })
    expect((await ledgerEntry(w, entryId!))?.drillDown?.proposals).toMatchObject([{ kind: 'refine', reason }])
  })
})
