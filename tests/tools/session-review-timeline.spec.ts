import { mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { applyChange } from '../../src/change.ts'
import { GENERAL_SCENE } from '../../src/contract-codes.ts'
import { basisOf } from '../../src/governance/changeset.ts'
import { DreamSnapshots } from '../../src/governance/dream-snapshots.ts'
import { settledAt } from '../../src/governance/memory-timeline.ts'
import type { ScanCacheEntry } from '../../src/governance/schema.ts'
import { parseRelationReply, reviewDisposition } from '../../src/governance/session-review.ts'
import { createMemoryCommand } from '../../src/gui/commands.ts'
import { MEMORY_COMMAND_NAME, dreamsReportSchema, encodeMemoryCommand, memoryCommandResultSchema, pendingViewSchema, type MemoryCommand } from '../../src/gui/contract.ts'
import { readDreamsReport } from '../../src/gui/dreams-report.ts'
import { buildPendingView } from '../../src/gui/views.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { layerOf, newVersionId } from '../../src/storage/history.ts'
import { HISTORY_DIR } from '../../src/storage/paths.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { mergeFragmentsStep } from '../../src/tools/dreams-merge.ts'
import { adoptReviewDraft, sessionReviewStep } from '../../src/tools/dreams-review.ts'
import { runDreams } from '../../src/tools/dreams-run.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { candidate } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import {
  GLOBAL, NOW, W, activeOf, assistant, draftDeps, dream, dropWorld, enableReview, entry, logOf, markOf, newWorld, quiet, reportOf, reviewDeps, runDeps, sec, seed, turn, undo, user, type ReviewWorld,
} from '../helpers/session-review-world.ts'

const old = {
  name: '年假天数', summary: '年假 15 天', content: '员工年假每年 15 天。按自然年计算。', type: 'knowledge',
  tags: ['人事'], createdAt: sec(0), updatedAt: sec(0), factTime: '2025-01',
}
const item = { kind: 'stated', type: 'preference', name: old.name, summary: '年假 20 天', content: '员工年假每年 20 天。', evidence: [1, 2] }
const content = old.content.replace('15', '20')
const update = { edits: [{ oldString: '15 天', newString: '20 天' }], summary: item.summary }
const conflict = { item: 1, target: 1, relation: 'conflict', change: 'state-change', update, reason: '福利调整' }

let w: ReviewWorld
beforeEach(async () => {
  w = await newWorld()
  await enableReview(w)
  w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, '这次福利调整', sec(1)), user(2, item.content, sec(11))]))
})
afterEach(async () => { await dropWorld(w) })

function reply(conclusion: object = item, relation: object = conflict) {
  w.reviewReplies.push({ items: [conclusion] })
  w.relationReplies.push({ relations: [relation] })
}

async function history(id: string) {
  return (await w.store.history.list(layerOf((await w.store.locate(id, W))!), id)).versions
}

async function withSnapshot() {
  const preRunSnapshots = new DreamSnapshots({
    dir: join(w.root, '.state', 'packs'), store: w.store, decisions: w.decisions, atomicWrite,
    retentionMs: () => 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet,
  })
  const r = await runDreams(W, { by: 'manual' }, { ...runDeps(w), preRunSnapshots })
  expect(r.kind).toBe('completed')
  const entryId = r.entryId!
  return { entryId, restore: () => preRunSnapshots.restore(W, entryId, w) }
}

it('后来说年假改为二十天时原地更新，保留历史和出处，只能整次还原', async () => {
  const [before] = await seed(w, [old])
  const id = before!.id
  reply({ ...item, factTime: '2025-03' })
  const { entryId, restore } = await withSnapshot()
  const items = (await reportOf(w, entryId))!.items
  expect(items).toEqual([expect.objectContaining({ action: 'updated', memoryId: id })])
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{
    id, content, summary: item.summary, factTime: '2025-03', tags: old.tags, type: old.type,
    changeTrail: [{ kind: 'state-change', previous: '15 天', factTime: '2025-03', reason: conflict.reason }],
  }])
  expect(rows[0]!.sourceTrail![0]).toMatchObject({ sessionId: 's1', eventRange: [1, 2], at: sec(1), saidAt: sec(11) })
  expect(settledAt(rows[0]!)).toEqual({ from: sec(11), to: sec(11), isGui: false })
  expect(await history(id)).toMatchObject([{ record: { content: old.content }, writes: [{ reason: conflict.reason }] }])
  expect(await undo(w, entryId, items[0]!.receiptOp)).toMatchObject({ kind: 'error', code: 'invalid-args' })
  expect((await restore()).kind).toBe('done')
  expect(await activeOf(w)).toEqual([before])
  expect(await history(id)).toEqual([])
})

it('没说生效日期的变化清掉旧日期，关系判断同时看到说话时间和记忆的更新时间', async () => {
  await seed(w, [old])
  reply()
  await dream(w)
  expect((await activeOf(w))[0]!.factTime).toBeUndefined()
  const [, conclusions, , , memories] = w.relationPrompts[0]!.split('\n')
  expect(JSON.parse(conclusions!)).toMatchObject([{ saidAt: '2025-03-01T02:00:11.000Z' }])
  expect(JSON.parse(memories!)).toMatchObject([{ updatedAt: '2025-03-01T02:00Z', factTime: old.factTime }])
  expect(w.reviewSystems[0]).toContain('说到过去某个时候的情况时，单独写成一条，正文写明是什么时候，factTime 填那个时候；现在的情况另写一条。')
  expect(w.relationSystems[0]).toContain('3. past：')
})

it.each([undefined, '2024-09'])('纠错给的日期为 %s 时只改当前版本，没给就留原日期，旧出处保留', async factTime => {
  const [before] = await seed(w, [old])
  reply({ ...item, factTime }, { ...conflict, change: 'correct' })
  await dream(w)
  const [row] = await activeOf(w)
  expect(row).toMatchObject({ content, factTime: factTime ?? old.factTime, lastChange: { kind: 'correct' } })
  expect(row!.sourceTrail!.slice(1)).toEqual(before!.sourceTrail)
  expect(row!.changeTrail).toEqual(before!.changeTrail)
  expect(await history(before!.id)).toEqual([])
})

it.each([
  ['gatekeep', 'user-explicit', 'handed'],
  ['trust', 'user-explicit', 'updated'],
  ['gatekeep', 'agent-inferred', 'updated'],
])('自选重要类型在 %s 档按目标的 %s 来源决定是否先问', async (tier, sourceMode, action) => {
  const [before] = await seed(w, [{ ...old, sourceTrail: [{ sessionId: 'old', eventRange: [0, 1], at: sec(0), sourceMode }] }])
  if (sourceMode === 'agent-inferred') await w.store.update(before!, r => ({ ...r, source: { ...r.source!, sourceMode } }))
  const deps = { ...reviewDeps(w), tier: () => tier, focusTypes: () => [old.type] }
  reply()
  const r = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan: [sessionReviewStep(deps)] })
  const [result] = (await reportOf(w, r.entryId!))!.items
  expect(result!.action).toBe(action)
  expect(await activeOf(w)).toMatchObject([{ id: before!.id, content: action === 'updated' ? content : old.content }])
  if (action === 'handed') expect(result!.draft!.update).toMatchObject({ memoryId: before!.id, content })
  else {
    expect(result!.isImportant).toBe(sourceMode === 'user-explicit' ? true : undefined)
    expect((await reportItem()).isImportant).toBe(result!.isImportant)
  }
})

const lastChange = (to: number, from?: number) => ({
  at: NOW, kind: 'refine' as const, by: 'dreams', op: 'tidy', asOf: { from, to },
})
const skipped = async () => (await w.dreams.read()).records.get('/proj/a')!.lastResult!.skipped

it.each([
  ['用户裁决', { ruledAt: [sec(12)] }],
  ['界面采纳纠错', { lastChange: { ...lastChange(sec(12), sec(12)), asOf: { from: sec(12), to: sec(12), by: 'gui' as const } } }],
  ['全部早于起点', { lastChange: lastChange(sec(18), sec(12)) }],
] satisfies Array<[string, Partial<MemoryRecord>]>)('%s 之前的矛盾只留一条明细，水位推进后不再问', async (_, fields) => {
  const before = await seed(w, [{ ...old, ...fields }])
  reply(item, { ...conflict, update: undefined })
  const r = await dream(w)
  expect(await activeOf(w)).toEqual(before)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'skipped', reason: 'older-than-update' }])
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }], counts: [] })
  expect(await reportItem()).toMatchObject({ action: 'skipped', reason: 'older-than-update', target: { name: old.name }, isAdoptable: false })
  expect((await markOf(w))!.seq).toBe(2)
  await dream(w)
  expect(w.reviewPrompts).toHaveLength(1)
})

it.each([
  ['2025-01', '2024-03', 'handed'],
  [undefined, '2024-03', 'handed'],
  [undefined, '2026-12-01', 'handed'],
  [undefined, '2026-12', 'updated'],
  [undefined, new Date(Date.UTC(2026, 11, 22)).toISOString().slice(0, 10), 'updated'],
] as const)('目标日期为 %s 时按变化日期 %s 和内容起点判断能否自动更新', async (factTime, date, action) => {
  const from = Date.UTC(2026, 11, 10)
  w.sessions.set('s1', logOf('s1', [turn(0, from), user(1, item.content, from + 15 * 86_400_000)]))
  await seed(w, [{ ...old, factTime, lastChange: lastChange(from, from) }])
  reply({ ...item, evidence: [1], factTime: date })
  const r = await dream(w)
  expect(JSON.parse(w.relationPrompts[0]!.split('\n')[1]!)[0].factTime).toBe(date)
  const [result] = (await reportOf(w, r.entryId!))!.items
  expect(result!.action).toBe(action)
  if (action === 'handed') expect(result!.draft!.update!.content).toBe(content)
  expect(await activeOf(w)).toMatchObject([{ content: action === 'updated' ? content : old.content }])
})

async function handed() {
  const { entryId } = await dream(w)
  const [result] = (await reportOf(w, entryId!))!.items
  expect(result).toMatchObject({ action: 'handed', draftState: 'open', draft: { adopt: { kind: 'create' } } })
  return { draft: result!.draft!, adopt: (revised?: { content: string; summary?: string }) => adoptReviewDraft(entryId!, result!.id, draftDeps(w), revised), entryId: entryId! }
}

const unsure = { ...conflict, uncertain: true }
it.each([
  ['没有依据', [], undefined, conflict],
  ['跨过整个时间段', [1, 2], lastChange(sec(8), sec(4)), conflict],
  ['落在时间段里', [2], lastChange(sec(12), sec(3)), conflict],
  ['等于有宽度的起点', [2], lastChange(sec(12), sec(11)), conflict],
  ['等于有宽度的终点', [2], lastChange(sec(11), sec(2)), conflict],
  ['和内容同一刻', [2], lastChange(sec(11), sec(11)), conflict],
  ['只知道上限且不全晚于上限', [1, 2], lastChange(sec(8)), conflict],
  ['标了拿不准', [2], undefined, unsure],
  ['改完带角色行', [2], undefined, { ...conflict, update: { ...update, edits: [{ oldString: '15 天', newString: '\n助手：20 天' }] } }],
] as const)('%s 时出更新稿，采纳后原地更新', async (_, evidence, change, relation) => {
  const before = await seed(w, [{ ...old, lastChange: change }])
  reply({ ...item, evidence }, relation)
  const { draft, adopt } = await handed()
  expect(await activeOf(w)).toEqual(before)
  const id = before[0]!.id
  const expected = old.content.replace('15 天', relation.update.edits[0]!.newString)
  expect(draft.update).toMatchObject({ memoryId: id, content: expected, summary: item.summary, reason: conflict.reason })
  expect(await adopt()).toMatchObject({ kind: 'adopted', memoryId: id })
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ id, content: expected }])
  const at = evidence.length ? sec(11) : NOW
  // 稿的依据早于目标别处内容定下来的时间时，上限不往回退
  expect(rows[0]!.lastChange!.asOf).toEqual({ from: at, to: Math.max(at, change?.asOf.to ?? 0), ...(!evidence.length ? { by: 'gui' } : {}) })
  expect(rows[0]!.sourceTrail![0]!.saidAt).toBe(at)
})

it.each([
  ['改法对不上', { ...update, edits: [{ oldString: '16 天', newString: '20 天' }] }, W],
  ['改完为空', { ...update, edits: [{ oldString: old.content, newString: ' ' }] }, W],
  ['内容没变', { ...update, edits: [{ oldString: old.content, newString: old.content }] }, W],
  ['缺摘要', { edits: update.edits }, W],
  ['全局目标改法对不上', { ...update, edits: [] }, GLOBAL],
] as const)('%s 时保留结论稿，采纳在项目新建', async (_, update, scope) => {
  const [before] = await seed(w, [old], scope)
  reply(item, { ...conflict, update })
  const { draft, adopt } = await handed()
  expect(draft.update).toBeUndefined()
  expect((await activeOf(w))).toHaveLength(scope === W ? 1 : 0)
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w)).toContainEqual(expect.objectContaining({ content: item.content, workspacePath: '/proj/a' }))
  expect(await w.store.get(before!.id, scope)).toEqual(before)
})

it.each([{ lastChange: lastChange(sec(0)) }, { lastChange: { ...lastChange(sec(0)), by: 'gui', at: sec(0), asOf: undefined } }])('起点未知或界面改过，后来明确变了又没说生效日期就直接更新（%o）', async fields => {
  await seed(w, [{ ...old, ...fields }])
  reply()
  await dream(w)
  expect(await activeOf(w)).toMatchObject([{ content }])
})

it.each([W, GLOBAL])('上锁或全局记忆只出稿，用户采纳改原来的那条且能单撤（%o）', async scope => {
  const before = await seed(w, [{ ...old, locked: scope === W }], scope)
  reply()
  const { entryId, adopt } = await handed()
  expect(await activeOf(w, scope)).toEqual(before)
  const r = await adopt()
  expect(r).toMatchObject({ kind: 'adopted', memoryId: before[0]!.id })
  expect(await activeOf(w, scope)).toMatchObject([{ content }])
  if (scope === GLOBAL) expect(await activeOf(w)).toEqual([])
  expect((await undo(w, entryId, r.kind === 'adopted' ? r.receiptOp : undefined)).kind).toBe('undone')
  expect(await activeOf(w, scope)).toMatchObject([{ content: old.content, summary: old.summary }])
})

it.each([
  ['正文', { content: '现在只有十天' }, 'stale'],
  ['裁决', { ruledAt: [sec(13)] }, 'stale'],
  ['补证', { sourceTrail: [{ sessionId: 'later', eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at: sec(13), change: 'corroborate' as const }] }, 'stale'],
  ['补上稿的依据之前的一句原话', { sourceTrail: [{ sessionId: 'mid', eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at: sec(5), change: 'corroborate' as const }] }, 'adopted'],
  ['刷新确认时间', { lastConfirmedAt: NOW }, 'adopted'],
  ['只整理摘要', { summary: '假期规定' }, 'adopted'],
] satisfies Array<[string, Partial<MemoryRecord>, string]>)('出稿后改了%s（%o），采纳结果为 %s', async (_, fields, expected) => {
  const [before] = await seed(w, [old])
  reply(item, unsure)
  const { adopt } = await handed()
  await w.store.update(before!, r => ({ ...r, ...fields }))
  const original = await activeOf(w)
  expect((await adopt()).kind).toBe(expected)
  if (expected === 'stale') expect(await activeOf(w)).toEqual(original)
  else expect(await activeOf(w)).toMatchObject([{ id: before!.id, content }])
})

it('带补充要求采纳后按当场定的正文、摘要和时间算，旧会话不能改回去', async () => {
  await seed(w, [old])
  reply(item, unsure)
  const { adopt } = await handed()
  const revised = { content: '员工年假每年 25 天。', summary: '年假 25 天' }
  expect((await adopt(revised)).kind).toBe('adopted')
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ ...revised, lastChange: { by: 'gui', asOf: { from: NOW, to: NOW, by: 'gui' } } }])
  expect(rows[0]!.sourceTrail![0]!.saidAt).toBe(NOW)
  w.sessions.get('s1')!.events.push(user(3, item.content, sec(20)))
  reply({ ...item, evidence: [1] }, { ...conflict, update: { ...update, edits: [{ oldString: '25', newString: '20' }] } })
  await dream(w)
  expect(await activeOf(w)).toEqual(rows)
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }] })
})

const past = { item: 1, target: 1, relation: 'past' }
const earlier = { ...item, factTime: '2024-03', content: '2024 年 3 月员工年假每年 20 天。' }

it('补说过去的情况只加一版历史，整次还原时拿掉', async () => {
  const before = await seed(w, [old])
  const id = before[0]!.id
  reply(earlier, past)
  const { entryId, restore } = await withSnapshot()
  expect(await activeOf(w)).toEqual(before)
  const rows = (await reportOf(w, entryId))!.items
  expect(rows).toMatchObject([{ action: 'recovered', memoryId: id }])
  expect(rows[0]!.draft).toBeUndefined()
  expect((await reportItem()).isUndone).toBeUndefined()
  expect(await history(id)).toMatchObject([{
    kind: 'recovered', record: { content: earlier.content, summary: earlier.summary, factTime: earlier.factTime,
      sourceTrail: [{ sessionId: 's1', eventRange: [1, 2], at: sec(1), saidAt: sec(11) }] },
  }])
  expect((await restore()).kind).toBe('done')
  expect(await history(id)).toEqual([])
})

it.each([{ content: '员工年假每年有二十天。' }, { factTime: '2024-04' }])('过去的说法与历史日期或正文相同就不重复补、不出稿（%o）', async fields => {
  const [before] = await seed(w, [old])
  reply(earlier, past)
  await dream(w)
  w.sessions.get('s1')!.events.push(user(3, earlier.content, sec(20)))
  reply({ ...earlier, ...fields, evidence: [1] }, past)
  const r = await dream(w)
  expect(await history(before!.id)).toHaveLength(1)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'skipped', reason: 'older-than-update' }])
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }], counts: [] })
})

it.each([undefined, '2024-03'])('目标没有日期或区间重叠时由用户采纳补回稿，当前版本不变（%s）', async factTime => {
  const before = await seed(w, [{ ...old, factTime }])
  const id = before[0]!.id
  reply(earlier, past)
  const { draft, adopt, entryId } = await handed()
  expect(draft.recover).toMatchObject({ memoryId: id, scopeKey: '/proj/a' })
  expect(await history(id)).toEqual([])
  const r = await adopt()
  expect(r).toMatchObject({ kind: 'adopted', memoryId: id })
  expect(await history(id)).toMatchObject([{ record: { content: earlier.content, factTime: earlier.factTime } }])
  expect(await activeOf(w)).toEqual(before)
  expect((await undo(w, entryId, r.kind === 'adopted' ? r.receiptOp : undefined)).kind).toBe('undone')
  expect(await history(id)).toEqual([])
})

it.each([undefined, '2025-03-01'])('旧对话里的旧说法被判成过去的情况、又补不成历史时，不写、不出稿（结论日期 %s）', async factTime => {
  const before = await seed(w, [{ ...old, factTime: undefined, lastChange: lastChange(sec(18), sec(12)) }])
  reply({ ...item, factTime }, past)
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'skipped', reason: 'older-than-update' }])
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }], counts: [] })
  expect(await activeOf(w)).toEqual(before)
  expect(await history(before[0]!.id)).toEqual([])
  expect((await markOf(w))!.seq).toBe(2)
})

it('旧对话里的旧说法有日期、早于现在的内容定下来的时间：直接补进历史，不出稿', async () => {
  const before = await seed(w, [{ ...old, factTime: undefined, lastChange: lastChange(sec(18), sec(12)) }])
  reply({ ...item, factTime: '2025-02' }, past)
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items.map(i => i.action)).toEqual(['recovered'])
  expect(await activeOf(w)).toEqual(before)
  expect(await history(before[0]!.id)).toMatchObject([{ kind: 'recovered', record: { content: item.content, factTime: '2025-02' } }])
})

it('撤销了按对话改的内容：梦境再读到那段对话也不改回去，撤销之后又说的照常更新', async () => {
  const [before] = await seed(w, [old])
  const saved = await runSavePipeline(
    candidate({ scope: 'workspace', action: 'update', change: 'state-change', id: before!.id, name: old.name, summary: item.summary, content }),
    { store: w.store, registry: buildTypeRegistry({ template: GENERAL_SCENE, customTypes: {} }), workspacePath: '/proj/a', session: { id: 's1', lastSeq: 2 }, snapshots: w.snapshots, decisions: w.decisions, callId: 'call-1' },
  )
  expect(saved.kind).toBe('updated')
  expect((await undo(w, (await w.decisions.listSettled())[0]!.id)).kind).toBe('undone')
  const undone = await activeOf(w)
  expect(undone).toMatchObject([{ content: old.content, ruledAt: [NOW] }])
  reply()
  await dream(w)
  expect(await activeOf(w)).toEqual(undone)
  expect(await reportItem()).toMatchObject({ action: 'skipped', reason: 'older-than-update' })
  w.sessions.get('s1')!.events.push(user(3, item.content, NOW + 1000))
  reply({ ...item, evidence: [1] })
  await dream(w)
  expect(await activeOf(w)).toMatchObject([{ id: before!.id, content }])
})

it('撤销了采纳的更新稿：另一段撤销之前说的同样变化也不改回去', async () => {
  await seed(w, [old])
  reply(item, unsure)
  const { adopt, entryId } = await handed()
  const r = await adopt()
  expect((await undo(w, entryId, r.kind === 'adopted' ? r.receiptOp : undefined)).kind).toBe('undone')
  const undone = await activeOf(w)
  expect(undone).toMatchObject([{ content: old.content, ruledAt: [NOW] }])
  w.sessions.get('s1')!.events.push(user(3, item.content, sec(20)))
  reply({ ...item, evidence: [1] })
  await dream(w)
  expect(await activeOf(w)).toEqual(undone)
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }] })
})

it('同一段话既确认了现在的内容、又补说了过去：一次运行里补上出处，也补进历史', async () => {
  const [before] = await seed(w, [old])
  w.reviewReplies.push({ items: [{ ...item, content: old.content }, earlier] })
  w.relationReplies.push({ relations: [{ item: 1, target: 1, relation: 'same-holds' }, { ...past, item: 2 }] })
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items.map(i => i.action).toSorted()).toEqual(['corroborated', 'recovered'])
  expect(await history(before!.id)).toMatchObject([{ kind: 'recovered', record: { content: earlier.content } }])
  expect((await markOf(w))!.seq).toBe(2)
})

it('采纳补回稿时标已采纳写失败，再点一次只补标记，不补出第二份版本；撤销能拿掉', async () => {
  const [before] = await seed(w, [{ ...old, factTime: undefined }])
  reply(earlier, past)
  const { adopt, entryId } = await handed()
  const mark = w.decisions.markReviewDraftAdopted.bind(w.decisions)
  w.decisions.markReviewDraftAdopted = async () => { throw new Error('账本写不进') }
  await expect(adopt()).rejects.toThrow('账本写不进')
  w.decisions.markReviewDraftAdopted = mark
  const r = await adopt()
  expect(r).toMatchObject({ kind: 'adopted', memoryId: before!.id })
  expect(await history(before!.id)).toHaveLength(1)
  expect((await w.decisions.listSettled()).find(d => d.id === entryId)!.recoveredVersions).toHaveLength(1)
  expect((await undo(w, entryId, r.kind === 'adopted' ? r.receiptOp : undefined)).kind).toBe('undone')
  expect(await history(before!.id)).toEqual([])
})

it('补说过去但没给日期时只能采纳成新记忆', async () => {
  await seed(w, [old])
  reply(item, past)
  const { draft, adopt } = await handed()
  expect(draft.recover).toBeUndefined()
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w)).toHaveLength(2)
})

// 一条记忆写了两件事，用户在同一段对话里都改了
const pack = { ...old, name: '导出包', summary: '导出包保留 15 天，端口 8080', content: '导出包保留 15 天。导出服务端口是 8080。', factTime: undefined }
const keep = { kind: 'stated', type: 'knowledge', name: '导出包', summary: '导出包保留 20 天', content: '导出包保留 20 天。', evidence: [1] }
const port = { ...keep, summary: '导出服务端口 9090', content: '导出服务端口是 9090。' }
const bothEdits = [{ oldString: '15 天', newString: '20 天' }, { oldString: '8080', newString: '9090' }]
const both = '导出包保留 20 天。导出服务端口是 9090。'
const packRelation = (n: number, edits: object[]) => ({ ...conflict, item: n, update: { edits, summary: '导出包保留 20 天，端口 9090' } })

function replyBoth(items: object[], merged: object = packRelation(1, bothEdits)) {
  w.reviewReplies.push({ items })
  w.relationReplies.push({ relations: items.map((x, i) => packRelation(i + 1, [bothEdits[(x as typeof keep).content.includes('天') ? 0 : 1]!])) })
  w.relationReplies.push({ relations: [merged] })
}

it.each([
  ['同一句话', [user(1, '导出包改成保留 20 天，导出服务端口也换成 9090', sec(6))], [keep, port], sec(6)],
  ['前后两句，模型先列后一句', [user(1, '端口换成 9090', sec(6)), user(2, '保留改成 20 天', sec(30))], [{ ...keep, evidence: [2] }, port], sec(30)],
] as const)('%s改了同一条记忆的两处：合成一条问，一次都写下，再跑不重复处理', async (_, says, items, at) => {
  const [before] = await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), ...says]))
  replyBoth([...items])
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'updated', memoryId: before!.id }])
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ content: both, summary: '导出包保留 20 天，端口 9090', lastChange: { asOf: { from: at, to: at } } }])
  expect(await history(before!.id)).toHaveLength(1)
  // 第二次问的是按先后合起来的一条，只带要改的那条记忆
  const [, conclusions, , , memories] = w.relationPrompts[1]!.split('\n')
  const asked = JSON.parse(conclusions!)
  expect(asked).toHaveLength(1)
  expect(asked[0].content.split('\n').toSorted()).toEqual([keep.content, port.content].toSorted())
  if (says.length === 2) expect(asked[0].content).toBe(`${port.content}\n${keep.content}`)
  expect(JSON.parse(memories!)).toHaveLength(1)
  expect((await markOf(w))!.seq).toBe(says.length)
  await dream(w)
  expect(await activeOf(w)).toEqual(rows)
  expect(w.reviewPrompts).toHaveLength(1)
})

it.each([
  ['后一处是推断的', {}, { kind: 'inferred' }],
  ['前一处是推断的', { kind: 'inferred' }, {}],
])('同一条记忆的两处里%s：合成一份稿，采纳后两处都在', async (_, first, second) => {
  const [before] = await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出包改成保留 20 天', sec(6)), user(2, '端口按你说的换', sec(9))]))
  replyBoth([{ ...keep, ...first }, { ...port, ...second, evidence: [2] }])
  const { draft, adopt } = await handed()
  expect(await activeOf(w)).toEqual([before])
  expect(draft).toMatchObject({ content: `${keep.content}\n${port.content}`, update: { content: both } })
  expect((await reportItem()).kind).toBe('inferred')
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w)).toMatchObject([{ id: before!.id, content: both }])
  await dream(w)
  expect(w.reviewPrompts).toHaveLength(1)
})

it.each([
  ['合起来又说内容没变', [keep, port], { item: 1, target: 1, relation: 'same-holds' }],
  ['生效日期不止一个', [{ ...keep, factTime: '2025-02' }, { ...port, factTime: '2025-03' }], undefined],
])('%s时合成的一条交给用户', async (_, items, merged) => {
  const before = await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出包改成保留 20 天，导出服务端口也换成 9090', sec(6))]))
  replyBoth(items, merged)
  const { draft } = await handed()
  expect(draft.factTime).toBeUndefined()
  expect(draft.content).toBe(`${keep.content}\n${port.content}`)
  expect(await activeOf(w)).toEqual(before)
})

it('其中一处拿不准时，合起来问说得准也交给用户', async () => {
  const before = await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出包改成保留 20 天，导出服务端口也换成 9090', sec(6))]))
  w.reviewReplies.push({ items: [keep, port] })
  w.relationReplies.push({ relations: [{ ...packRelation(1, [bothEdits[0]!]), uncertain: true }, packRelation(2, [bothEdits[1]!])] }, { relations: [packRelation(1, bothEdits)] })
  expect((await handed()).draft.update).toMatchObject({ content: both })
  expect(await activeOf(w)).toEqual(before)
})

it('合成一条写下后，别的结论延后要重读这段对话：原来的两处都认得出，不再处理', async () => {
  await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '以前是 7 天。现在保留改成 20 天，端口也换成 9090', sec(6))]))
  const before = { ...keep, content: '导出包以前保留 7 天。' }
  w.reviewReplies.push({ items: [before, keep, port] })
  w.relationReplies.push({ relations: [past, packRelation(2, [bothEdits[0]!]), packRelation(3, [bothEdits[1]!])] }, { relations: [packRelation(1, bothEdits)] })
  await dream(w)
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ content: both }])
  w.reviewReplies.push({ items: [before, keep, port] })
  w.relationReplies.push({ relations: [past] })
  expect((await handed()).draft.content).toBe(before.content)
  expect(JSON.parse(w.relationPrompts.at(-1)!.split('\n')[1]!)).toHaveLength(1)
  expect(await activeOf(w)).toEqual(rows)
})

it('合起来再问时模型没给出可读的回复：这批不算处理过，什么都不写，下次重来', async () => {
  const before = await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出包改成保留 20 天，导出服务端口也换成 9090', sec(6))]))
  w.reviewReplies.push({ items: [keep, port] })
  w.relationReplies.push({ relations: [packRelation(1, [bothEdits[0]!]), packRelation(2, [bothEdits[1]!])] }, '不是 JSON')
  await dream(w)
  expect(await activeOf(w)).toEqual(before)
  expect(await markOf(w)).toBeUndefined()
  replyBoth([keep, port])
  await dream(w)
  expect(await activeOf(w)).toMatchObject([{ content: both }])
})

it('一句话补说同一时间过去的两处：合成一版历史，两处都在', async () => {
  const before = await seed(w, [{ ...pack, factTime: '2025-01' }])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '2024 年 3 月那会儿保留 20 天，端口是 7000', sec(6))]))
  const days = { ...keep, content: '2024 年 3 月导出包保留 20 天。', factTime: '2024-03' }
  const ports = { ...keep, content: '2024 年 3 月导出服务端口是 7000。', factTime: '2024-03' }
  w.reviewReplies.push({ items: [days, ports] })
  w.relationReplies.push({ relations: [past, { ...past, item: 2 }] })
  await dream(w)
  expect(await activeOf(w)).toEqual(before)
  expect(await history(before[0]!.id)).toMatchObject([{ kind: 'recovered', record: { content: `${days.content}\n${ports.content}`, factTime: '2024-03' } }])
  expect(w.relationPrompts).toHaveLength(1)
})

it('补说的过去不在同一时间：各补一版历史，不合成一条', async () => {
  const [before] = await seed(w, [{ ...pack, factTime: '2025-01' }])
  w.reviewReplies.push({ items: ['2024-03', '2023-03'].map((factTime, i) => ({ ...keep, content: `${factTime} 导出包保留 ${i + 20} 天。`, factTime })) })
  w.relationReplies.push({ relations: [past, { ...past, item: 2 }] })
  await dream(w)
  expect((await history(before!.id)).map(v => v.record.factTime).toSorted()).toEqual(['2023-03', '2024-03'])
})

it('早于最后更新的那处不和后来的合成一条：后来的照常更新，早的只留明细', async () => {
  await seed(w, [{ ...pack, lastChange: lastChange(sec(8), sec(8)) }])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出服务端口换成 7000', sec(6)), user(2, '导出包改成保留 20 天', sec(11))]))
  w.reviewReplies.push({ items: [{ ...port, content: '导出服务端口是 7000。', evidence: [1] }, { ...keep, evidence: [2] }] })
  w.relationReplies.push({ relations: [packRelation(1, [{ oldString: '8080', newString: '7000' }]), packRelation(2, [bothEdits[0]!])] })
  const r = await dream(w)
  expect(w.relationPrompts).toHaveLength(1)
  expect((await reportOf(w, r.entryId!))!.items.map(i => i.action).toSorted()).toEqual(['skipped', 'updated'])
  const [now] = await activeOf(w)
  expect(now!.content).toContain('20 天')
  expect(now!.content).toContain('8080')
})

it('合成一条的延后时，水位停在最早那句之前', async () => {
  await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '导出包改成保留 20 天', sec(6)), user(2, '导出服务端口也换成 9090', sec(7))]))
  w.reviewReplies.push({ items: [{ ...keep, evidence: [1] }, { ...port, evidence: [2] }] })
  const change = async () => {
    const [cur] = await activeOf(w)
    await w.store.update(cur!, r => ({ ...r, summary: '另一处刚改过' }))
    return { relations: [packRelation(1, bothEdits)] }
  }
  w.relationReplies.push({ relations: [packRelation(1, [bothEdits[0]!]), packRelation(2, [bothEdits[1]!])] }, change)
  await dream(w)
  expect((await activeOf(w))[0]!.content).toBe(pack.content)
  expect((await markOf(w))?.seq ?? 0).toBeLessThan(1)
})

it('同一批既更新了这条、又要出补回稿：先写更新，补回稿延后到下次按新内容出，能采纳', async () => {
  const [before] = await seed(w, [{ ...old, factTime: undefined }])
  w.reviewReplies.push({ items: [{ ...earlier, evidence: [2] }, { ...item, evidence: [1] }] })
  w.relationReplies.push({ relations: [past, { ...conflict, item: 2 }] })
  const first = await dream(w)
  expect((await reportOf(w, first.entryId!))!.items.map(i => i.action)).toEqual(['updated'])
  expect(await skipped()).toMatchObject({ items: [{ reason: 'candidates-changed' }] })
  expect((await markOf(w))!.seq).toBe(1)
  reply({ ...earlier, evidence: [1] }, past)
  const { adopt } = await handed()
  expect((await adopt()).kind).toBe('adopted')
  expect((await history(before!.id)).some(v => v.kind === 'recovered' && v.record.content === earlier.content)).toBe(true)
  expect(await activeOf(w)).toMatchObject([{ content }])
})

it.each([
  ['依据里有助手的话', { evidence: [2, 3] }],
  ['结论是推断的', { kind: 'inferred' }],
])('%s时不自动更新、不自动补历史，都交给用户', async (_, fields) => {
  const before = await seed(w, [old])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(0)), user(1, '这次福利调整', sec(1)), assistant(2, '那改成 20 天？', sec(10)), user(3, item.content, sec(11))]))
  reply({ ...item, evidence: [1, 3], ...fields })
  expect((await handed()).draft.update).toMatchObject({ content })
  expect(await activeOf(w)).toEqual(before)
  w.sessions.get('s1')!.events.push(user(4, earlier.content, sec(20)), assistant(5, '好', sec(21)))
  reply({ ...earlier, ...fields, evidence: 'evidence' in fields ? [1, 2] : [1] }, past)
  expect((await handed()).draft.recover).toBeDefined()
  expect(await history(before[0]!.id)).toEqual([])
})

it.each([
  ['上锁', { locked: true }],
  ['标签里有密钥', { tags: [FAKE_SECRET.sk] }],
])('目标%s时不自动更新、不自动补历史，都交给用户', async (_, fields) => {
  const [before] = await seed(w, [{ ...old, ...fields }])
  reply()
  expect((await handed()).draft.update).toMatchObject({ content })
  w.sessions.get('s1')!.events.push(user(3, earlier.content, sec(20)))
  reply({ ...earlier, evidence: [1] }, past)
  expect((await handed()).draft.recover).toBeDefined()
  expect(await activeOf(w)).toEqual([before])
  expect(await history(before!.id)).toEqual([])
})

it.each([['更新稿', item, unsure], ['补回稿', { ...item, factTime: '2024-03' }, past]])('这个范围有记忆梦境在跑时采纳%s回 busy、不写', async (_, conclusion, relation) => {
  const before = await seed(w, [{ ...old, factTime: undefined }])
  reply(conclusion, relation)
  const { adopt } = await handed()
  const release = (await w.claims.claim('/proj/a'))!
  await w.dreams.begin(W, 'run_new', NOW + 10)
  expect(await adopt()).toEqual({ kind: 'busy' })
  await release()
  expect(await activeOf(w)).toEqual(before)
  expect(await history(before[0]!.id)).toEqual([])
})

it('补回稿不接受改过的正文', async () => {
  const [before] = await seed(w, [{ ...old, factTime: undefined }])
  reply(earlier, past)
  const { adopt } = await handed()
  expect(await adopt({ content: '改过的正文' })).toEqual({ kind: 'failed' })
  expect(await history(before!.id)).toEqual([])
})

it('采纳更新稿后沿关联发复查信号', async () => {
  const [before] = await seed(w, [old])
  reply(item, unsure)
  const r = await dream(w)
  const [result] = (await reportOf(w, r.entryId!))!.items
  const relatedRecheck = vi.fn(async () => {})
  expect((await adoptReviewDraft(r.entryId!, result!.id, { ...draftDeps(w), relatedRecheck })).kind).toBe('adopted')
  expect(relatedRecheck).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: before!.id, content }), expect.anything())
})

async function reportItem() {
  const report = dreamsReportSchema.parse(await readDreamsReport(W, draftDeps(w)))
  if (report.status !== 'ready') throw new Error('报告不可读')
  return report.runs[0]!.review!.items[0]!
}

async function pendingDrafts() {
  const readScopes = [GLOBAL, W]
  const registry = buildTypeRegistry({ template: GENERAL_SCENE, customTypes: {} })
  const data = await prereadScopes({ store: w.store, decisions: w.decisions, cache: new InMemoryKvTable<ScanCacheEntry>() }, readScopes)
  const view = buildPendingView({
    now: NOW, memoryRoot: w.root, registry, data, readScopes, healthScopes: readScopes, open: [],
    settled: await w.decisions.listSettled(), listingNotes: [], governanceEnabled: true,
  })
  return pendingViewSchema.parse(view).items.filter(i => i.kind === 'dreams-draft')
}

it('待处理和报告都给出全局更新稿的目标、前后正文、依据时间和原因', async () => {
  const [before] = await seed(w, [old], GLOBAL)
  const name = '带薪年假'
  reply(item, { ...conflict, update: { ...update, name } })
  const { adopt } = await handed()
  const target = { memoryId: before!.id, name: old.name, scope: GLOBAL, original: old.content }
  const text = { name, summary: item.summary, content, reason: conflict.reason, type: old.type, conversationAt: sec(11) }
  expect(await pendingDrafts()).toMatchObject([{ ...text, target, draftKind: 'update', scopes: [W, GLOBAL] }])
  expect((await reportItem()).draft).toMatchObject({ ...text, adopt: { ...target, kind: 'update' } })
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w, GLOBAL)).toMatchObject([{ name, content }])
  expect(await pendingDrafts()).toEqual([])
})

it('两段对话各给同一条记忆出了一份更新稿时，待处理里说得更晚的排在前面', async () => {
  await seed(w, [old])
  w.entries = [entry('s1'), entry('s2')]
  w.sessions.set('s2', logOf('s2', [turn(0, sec(20)), user(1, '年假又调了', sec(21)), user(2, '员工年假每年 25 天。', sec(31))]))
  const later = { ...unsure, update: { edits: [{ oldString: '15 天', newString: '25 天' }], summary: '年假 25 天' } }
  reply(item, unsure)
  reply({ ...item, summary: '年假 25 天', content: '员工年假每年 25 天。' }, later)
  await dream(w)
  expect((await pendingDrafts()).map(d => d.conversationAt)).toEqual([sec(31), sec(11)])
})

async function runCommand(command: MemoryCommand, extra: object = {}, now = NOW) {
  const deps = { ...w, host: { commandContextOf: async () => ({ session: { id: 's1' }, workspacePath: '/proj/a', delegationDepth: 0 }) }, now: () => now, views: { request: async () => {} }, ...extra }
  const { handler } = createMemoryCommand(deps as unknown as Parameters<typeof createMemoryCommand>[0])
  const r = await handler({ rawInput: encodeMemoryCommand(command).slice(MEMORY_COMMAND_NAME.length + 1) } as Parameters<typeof handler>[0])
  const result = memoryCommandResultSchema.parse(JSON.parse((r as { text: string }).text))
  if (!result.ok) throw new Error(result.code)
  return result
}

async function settleByHand(how: string, target: MemoryRecord, at: number) {
  if (how === '手改文件') {
    const { filePath } = (await w.store.locate(target.id, W))!
    await writeFile(filePath, (await readFile(filePath, 'utf8')).replace('自然年', '工作年'))
    await utimes(filePath, at / 1000, at / 1000)
    await w.store.maintain(W)
  } else {
    const ref = { memoryId: target.id, layer: W }
    await runCommand(how === '点仍然有效' ? { cmd: 'confirm', ...ref } : { cmd: 'confirm-memories', items: [ref] }, {}, at)
  }
}

it.each(['手改文件', '点仍然有效', '批量确认'])('用户%s之后，之前说的变化不再改它，之后说的照常更新', async how => {
  const [before] = await seed(w, [old])
  await settleByHand(how, before!, sec(12))
  const settled = await activeOf(w)
  expect(settledAt(settled[0]!)).toMatchObject({ from: sec(12), to: sec(12) })
  reply()
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'skipped', reason: 'older-than-update' }])
  expect(await activeOf(w)).toEqual(settled)
  w.sessions.get('s1')!.events.push(user(3, item.content, sec(20)))
  reply({ ...item, evidence: [1] })
  await dream(w)
  expect((await activeOf(w))[0]!.content).toContain('每年 20 天')
})

it('出稿之后点过几次仍然有效，仍能采纳这份稿，记下的确认时间只留最后一次', async () => {
  const [before] = await seed(w, [{ ...old, ruledAt: [sec(3)] }])
  reply(item, unsure)
  const { adopt } = await handed()
  await settleByHand('点仍然有效', before!, sec(20))
  await settleByHand('批量确认', before!, sec(30))
  expect((await activeOf(w))[0]!.ruledAt).toEqual([sec(3), sec(30)])
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w)).toMatchObject([{ content, lastChange: { asOf: { from: sec(11), to: sec(11) } } }])
})

it('只补回了历史版本的运行，默认还原和撤回的条数里单独算一条，完整还原算在动过的里', async () => {
  await seed(w, [old])
  reply(earlier, past)
  const dreamSnapshots = new DreamSnapshots({
    dir: join(w.root, '.state', 'packs'), store: w.store, decisions: w.decisions, atomicWrite,
    retentionMs: () => 86_400_000, isEnabled: () => true, now: () => NOW, log: quiet,
  })
  const r = await runDreams(W, { by: 'manual' }, { ...runDeps(w), preRunSnapshots: dreamSnapshots })
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'recovered' }])
  const restore = { cmd: 'restore-dreams-run', scope: W, chain: r.entryId!, preview: true } as const
  expect((await runCommand(restore, { dreamSnapshots })).dreamsRestore).toMatchObject({ restored: 0, created: 0, skipped: 0, historyOnly: 1 })
  expect((await runCommand({ ...restore, option: 'full' }, { dreamSnapshots })).dreamsRestoreFull).toMatchObject({ restored: 1, created: 0 })
  expect((await dreamSnapshots.restore(W, r.entryId!, w)).kind).toBe('done')
  expect((await runCommand({ cmd: 'undo-dreams-restore', scope: W, preview: true }, { dreamSnapshots })).dreamsRestoreUndo).toEqual({ restored: 0, changedAfter: 0, historyOnly: 1 })
})

it('目标没有日期时两处展示补回历史的稿，采纳后报告不会误标已撤销', async () => {
  const [before] = await seed(w, [{ ...old, factTime: undefined }])
  reply(earlier, past)
  const { adopt } = await handed()
  expect(await pendingDrafts()).toMatchObject([{ draftKind: 'recovered', target: { memoryId: before!.id }, content: earlier.content }])
  expect((await reportItem()).draft!.adopt.kind).toBe('recovered')
  expect((await adopt()).kind).toBe('adopted')
  expect((await reportItem()).isUndone).toBeUndefined()
})

it('一句话里确认一处、改另一处：直接更新，不因为先补了出处变成要你确认', async () => {
  await seed(w, [pack])
  w.sessions.set('s1', logOf('s1', [turn(0, sec(5)), user(1, '端口还是 8080，导出包改成保留 20 天', sec(6))]))
  w.reviewReplies.push({ items: [{ ...port, content: '导出服务端口是 8080。' }, keep] })
  w.relationReplies.push({ relations: [{ item: 1, target: 1, relation: 'same-holds' }, packRelation(2, [bothEdits[0]!])] })
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items.map(i => i.action)).toEqual(['updated'])
  expect((await activeOf(w))[0]!.content).toContain('20 天')
})

it('同一批先补证第二十一秒的原话，第十一秒的变化延后重判，不会覆盖补证', async () => {
  const [before] = await seed(w, [old])
  w.sessions.get('s1')!.events.push(user(3, '仍按每年 15 天', sec(21)))
  const changed = { ...item, content: '员工年假每年 14 天。', evidence: [2] }
  const change = { ...conflict, update: { ...update, edits: [{ oldString: '15 天', newString: '14 天' }] } }
  w.reviewReplies.push({ items: [{ ...item, content: old.content, evidence: [3] }, changed] })
  w.relationReplies.push({ relations: [{ item: 1, target: 1, relation: 'same-holds' }, { ...change, item: 2 }] })
  const r = await dream(w)
  expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ action: 'corroborated' }])
  expect(await skipped()).toMatchObject({ items: [{ reason: 'candidates-changed' }] })
  expect((await markOf(w))!.seq).toBe(1)
  reply({ ...changed, evidence: [1] }, change)
  await dream(w)
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }] })
  expect(await activeOf(w)).toMatchObject([{ id: before!.id, content: old.content }])
  expect((await markOf(w))!.seq).toBe(3)
})

it('同一会话已有重叠的锚也照常更新，补旧原话的写入时间不压过新说法', async () => {
  const [before] = await seed(w, [old])
  const anchor = { sessionId: 's1', eventRange: [1, 2] as [number, number], sourceMode: 'user-explicit', at: sec(30) }
  await w.store.update(before!, r => applyChange(r, {
    kind: 'corroborate', fields: {}, by: 'main', at: sec(30), op: 'quote', anchor, quote: { ...anchor, sessionId: 'd1', at: sec(0) },
  }))
  reply()
  await dream(w)
  expect(await activeOf(w)).toMatchObject([{ content }])
  await dream(w)
  expect(await activeOf(w)).toMatchObject([{ content }])
})

it.each([true, false])('先读到二十五天再读到第五秒的二十天，两次运行都保留二十五天（回看新建 %s）', async create => {
  if (!create) await seed(w, [old])
  w.entries!.push(entry('s2'))
  const latest = { ...item, summary: '年假 25 天', content: '员工年假每年 25 天。' }
  w.sessions.get('s1')!.events[2] = user(2, latest.content, sec(11))
  w.sessions.set('s2', logOf('s2', [turn(0, sec(4)), user(1, item.content, sec(5))]))
  w.reviewReplies.push({ items: [latest] })
  if (!create) w.relationReplies.push({ relations: [{ ...conflict, update: { summary: latest.summary, edits: [{ oldString: '15', newString: '25' }] } }] })
  reply({ ...item, evidence: [1] }, { ...conflict, update: { ...update, edits: [{ oldString: '25 天', newString: '20 天' }] } })
  await dream(w)
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ summary: latest.summary }])
  expect(rows[0]!.sourceTrail![0]).toMatchObject({ at: sec(1), saidAt: sec(11) })
  expect(await skipped()).toMatchObject({ items: [{ reason: 'older-than-update' }] })
  await dream(w)
  expect(await activeOf(w)).toEqual(rows)
  expect(w.reviewPrompts).toHaveLength(2)
})

it('同次运行补过原因的记忆仍能接着更新，另一会话更晚的变化也能接上', async () => {
  const [before] = await seed(w, [old])
  const reason = '因福利调整。'
  const plan = [{
    name: 'drill-down', needsChanges: true,
    async run(ctx) {
      await ctx.apply([{ id: 'reason', kind: 'edit', memoryId: before!.id, scopeKey: '/proj/a', basis: [basisOf(before!)],
        patch: { content: old.content + reason }, expect: { content: old.content } }])
    },
  }, sessionReviewStep(reviewDeps(w))] satisfies ReturnType<typeof runDeps>['plan']
  w.entries!.push(entry('s2'))
  w.entries = [entry('s1'), entry('s2')]
  w.sessions.set('s2', logOf('s2', [turn(0, sec(20)), user(1, '年假升到 25 天', sec(21))]))
  reply()
  reply({ ...item, content: '员工年假每年 25 天。', evidence: [1] }, { ...conflict, update: { summary: '年假 25 天', edits: [{ oldString: '20 天', newString: '25 天' }] } })
  const r = await runDreams(W, { by: 'manual' }, { ...runDeps(w), plan })
  expect((await reportOf(w, r.entryId!))!.items.map(i => i.action)).toEqual(['updated', 'updated'])
  const rows = await activeOf(w)
  expect(rows).toMatchObject([{ content: content.replace('20', '25') + reason }])
  await dream(w)
  expect(await activeOf(w)).toEqual(rows)
})

it.each([[0, 5], [0, 15], [15, 0]])('合并保留第 %i 秒的原文并入第 %i 秒的记忆，中间的说法交给用户，更晚的延后更新', async (keepAt, mergeAt) => {
  const [keeper, piece] = await seed(w, [
    { ...old, lastChange: lastChange(sec(keepAt), sec(keepAt)) },
    { ...old, name: '年假规则', lastChange: lastChange(sec(mergeAt), sec(mergeAt)) },
  ])
  const base = w.llm
  w.llm = { ...base, complete: async (prompt, signal, onUsage) => prompt.system.includes('合并成一条')
    ? JSON.stringify({ merges: [{ keep: keeper!.id, merge: [piece!.id], name: old.name, content: old.content, summary: old.summary, tags: old.tags }] })
    : base.complete(prompt, signal, onUsage) }
  const deps = runDeps(w)
  const merge = mergeFragmentsStep({ store: w.store, dreams: w.dreams, decisions: w.decisions, tier: () => 'trust', focusTypes: () => [], minActive: 1 })
  reply({ ...item, evidence: [2] })
  const r = await runDreams(W, { by: 'manual' }, { ...deps, plan: [deps.plan[0]!, merge, sessionReviewStep(reviewDeps(w))] })
  expect(await activeOf(w)).toMatchObject([{ id: keeper!.id, content: old.content }])
  if (mergeAt === 5) {
    expect((await markOf(w))!.seq).toBe(1)
    reply({ ...item, evidence: [1] })
    await dream(w)
    expect(await activeOf(w)).toMatchObject([{ id: keeper!.id, content }])
  } else {
    expect((await reportOf(w, r.entryId!))!.items).toMatchObject([{ draft: { update: { memoryId: keeper!.id } } }])
    await dream(w)
    expect(await activeOf(w)).toMatchObject([{ id: keeper!.id, content: old.content }])
  }
})

it('历史读不全就延后补回，水位停在依据之前', async () => {
  const [before] = await seed(w, [old])
  const id = before!.id
  const dir = join((await w.store.locate(id, W))!.dir, HISTORY_DIR, id)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, newVersionId(sec(0), []) + '.md'), '读不出的版本')
  reply(earlier, past)
  await dream(w)
  expect((await markOf(w))!.seq).toBe(0)
  expect(await skipped()).toMatchObject({ items: [{ reason: 'history-unreadable' }] })
  expect(await history(id)).toEqual([])
})

it('出稿后目标进了最近删除，采纳回报目标不在，不新建', async () => {
  const [before] = await seed(w, [old])
  reply(item, unsure)
  const { adopt } = await handed()
  await w.store.softDelete(before!)
  expect(await adopt()).toEqual({ kind: 'gone' })
  expect(await activeOf(w)).toEqual([])
})

it.each([
  ['改名后为空', { update: { ...update, name: ' ' } }],
  ['改法有遮盖占位', { update: { ...update, summary: SECRET_MASK } }],
  ['原因有密钥', { reason: FAKE_SECRET.sk }],
  ['改动性质不明', { change: 'refine' }],
])('%s 时只交出原结论，稿里没有改法', async (_, fields) => {
  const before = await seed(w, [old])
  reply(item, { ...conflict, ...fields })
  const { draft } = await handed()
  expect(draft.update).toBeUndefined()
  expect(draft.content).toBe(item.content)
  expect(await activeOf(w)).toEqual(before)
})

it('待确认的委派记录不能作为更新目标，采纳仍在项目新建', async () => {
  const [before] = await seed(w, [{ ...old, delegation: { sessionId: 'child', depth: 1, parentSessionId: 'parent' } }])
  reply()
  const { draft, adopt } = await handed()
  expect(draft.update).toBeUndefined()
  expect((await adopt()).kind).toBe('adopted')
  expect(await activeOf(w)).toHaveLength(2)
  expect(await w.store.get(before!.id, W)).toEqual(before)
})

it('只要一条依据缺时间，即使另一句明显更早或更晚也交给用户', async () => {
  const [target] = await seed(w, [{ ...old, lastChange: lastChange(sec(5), sec(5)) }])
  const relation = parseRelationReply(JSON.stringify({ relations: [conflict] }))!.get(1)
  const ref = { sessionId: 's1', seq: 1, text: item.content, speaker: 'user' as const }
  for (const at of [sec(1), sec(11)]) {
    const result = reviewDisposition({
      target, relation, refs: [ref, { ...ref, seq: 2, at }], workspacePath: '/proj/a', hasNear: true, hasSimilar: false,
      isAuto: true, tier: 'trust', focusTypes: [], now: NOW,
    })
    expect(result).toMatchObject({ action: 'hand', update: { content } })
  }
})

it('界面改过后留下的日期不拿来自动补历史，关系提示标出界面修改', async () => {
  await seed(w, [{ ...old, lastChange: { kind: 'refine', by: 'gui', at: sec(0), op: 'manual' } }])
  reply(earlier, past)
  const { draft } = await handed()
  expect(draft.recover).toBeDefined()
  const [target] = JSON.parse(w.relationPrompts[0]!.split('\n')[4]!)
  expect(target.updatedBy).toBe('用户在界面里修改')
  expect(target.factTime).toBeUndefined()
})
