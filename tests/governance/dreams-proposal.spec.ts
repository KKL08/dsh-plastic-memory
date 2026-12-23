import { describe, expect, it } from 'vitest'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { versionPlan } from '../../src/governance/changeset-plans.ts'
import { basisOf, scopeKeyOf, type ChangeOp } from '../../src/governance/changeset.ts'
import { standardDreamsProposal } from '../../src/governance/dreams-proposal.ts'
import type { DreamsHold, MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { noInstructions } from '../helpers/instructions.ts'

// 记忆梦境方案的标准形状：视图和采纳共用一个判断。标准的两种（并成版本、纠错改写）照常展示、照常采纳；
// 其余形状一律不认，采纳回「依据已失效」，记忆和账本都不动。

const NOW = 1_700_000_000_000
const GLOBAL = { kind: 'global' as const }
const quiet = { info() {}, warn() {}, error() {} }

const OLD = record({ id: 'mem_old', name: '旧端口', content: '服务监听 8100', createdAt: 1, updatedAt: 1 })
const NEW = record({ id: 'mem_new', name: '新端口', content: '服务监听 8200', createdAt: 2, updatedAt: 2 })
const OTHER = record({ id: 'mem_other', name: '别的', content: '不相干', createdAt: 3, updatedAt: 3 })

const versionOps = (old: MemoryRecord = OLD, current: MemoryRecord = NEW): ChangeOp[] => versionPlan({ id: 'g-version', current, old, group: 'g' })
const correctOp = (patch: ChangeOp['patch'], target: MemoryRecord = OLD): ChangeOp => ({
  id: 'g-correct', kind: 'edit', memoryId: target.id, scopeKey: scopeKeyOf(target), change: 'correct',
  patch, expect: Object.fromEntries(Object.keys(patch ?? {}).map(field => [field, target[field as 'content']])), basis: [basisOf(OLD), basisOf(NEW)], group: 'g',
})

/** 一条「重要、等你定」：成员 OLD、NEW（全局），方案按给的操作和改动性质。 */
function held(ops: ChangeOp[], change: PendingDecision['change'] | undefined): PendingDecision {
  const hold: DreamsHold = {
    runId: 'run', at: NOW, cause: 'important', fromKind: 'conflict', conclusion: 'c',
    proposal: { ops, newer: NEW.id, reason: '后来改了端口', excerpts: [] },
  }
  return {
    id: 'dec_1', kind: 'important-pending', memoryIds: [OLD.id, NEW.id], workspaces: ['global', 'global'], summary: '端口不同',
    firstSeenAt: 1, ...(change !== undefined ? { change } : {}), dreamsHold: hold,
  }
}

/** 不标准的五种：缺改动性质、空操作、多条操作、没有组号、目标不是成员。 */
const NONSTANDARD: Array<[string, PendingDecision]> = [
  ['缺改动性质', held(versionOps(), undefined)],
  ['空操作', held([], 'state-change')],
  ['多条操作', held([...versionOps(), correctOp({ content: '服务监听 8200' })], 'state-change')],
  ['没有组号', held(versionOps().map(({ group: _group, ...op }) => op), 'state-change')],
  ['目标不是成员', held(versionOps(OTHER, NEW), 'state-change')],
]

describe('记忆梦境方案的标准形状', () => {
  it('恰好一条带组号、并进较新那条的版本合并，改动性质是状态变化：认作标准的并成版本', () => {
    expect(standardDreamsProposal(held(versionOps(), 'state-change'))).toMatchObject({ change: 'state-change', op: { kind: 'forget', memoryId: OLD.id } })
  })

  it('恰好一条带组号、改写成员的编辑，补丁只有正文、名称、摘要，改动性质是纠错：认作标准的纠错', () => {
    expect(standardDreamsProposal(held([correctOp({ content: '服务监听 8200', name: '端口', summary: '现在是 8200' })], 'correct')))
      .toMatchObject({ change: 'correct', op: { kind: 'edit', memoryId: OLD.id } })
    expect(standardDreamsProposal(held([correctOp({ content: '服务监听 8200' })], 'correct'))).toMatchObject({ change: 'correct' })
  })

  it.each(NONSTANDARD)('%s：不认', (_name, entry) => {
    expect(standardDreamsProposal(entry)).toBeUndefined()
  })

  it('改动性质和操作种类对不上、补丁缺正文或带别的字段、去向不是较新那条、依据里有成员以外的副本：不认', () => {
    expect(standardDreamsProposal(held(versionOps(), 'correct'))).toBeUndefined()
    expect(standardDreamsProposal(held([correctOp({ content: 'x' })], 'state-change'))).toBeUndefined()
    expect(standardDreamsProposal(held([correctOp({ name: '只改名' })], 'correct'))).toBeUndefined()
    expect(standardDreamsProposal(held([correctOp({ content: 'x', tags: ['t'] })], 'correct'))).toBeUndefined()
    expect(standardDreamsProposal(held(versionOps(NEW, OLD), 'state-change'))).toBeUndefined()
    const foreignBasis = versionOps().map(op => ({ ...op, basis: [...op.basis, basisOf(OTHER)] }))
    expect(standardDreamsProposal(held(foreignBasis, 'state-change'))).toBeUndefined()
    const otherScope = versionOps().map(op => ({ ...op, scopeKey: '/w/elsewhere' }))
    expect(standardDreamsProposal(held(otherScope, 'state-change'))).toBeUndefined()
  })

  it('并入的去向指向成员以外的第三条（即使它就是方案写的较新一方，依据也只有成员）：不认', () => {
    const intoStranger = versionOps().map(op => ({ ...op, into: { ...op.into!, memoryId: OTHER.id } }))
    const entry = held(intoStranger, 'state-change')
    const strangerNewer = { ...entry, dreamsHold: { ...entry.dreamsHold!, proposal: { ...entry.dreamsHold!.proposal!, newer: OTHER.id } } }
    expect(standardDreamsProposal(strangerNewer)).toBeUndefined()
  })

  it('条目的成员身份定不了（缺作用域）或没有方案：不认', () => {
    const { workspaces: _workspaces, ...unlocated } = held(versionOps(), 'state-change')
    expect(standardDreamsProposal(unlocated)).toBeUndefined()
    const { dreamsHold, ...rest } = held(versionOps(), 'state-change')
    const { proposal: _proposal, ...noProposal } = dreamsHold!
    expect(standardDreamsProposal({ ...rest, dreamsHold: noProposal })).toBeUndefined()
  })
})

/** 真实记忆表和账本：两条全局记忆加一条无关的，账本条目原样放进去（同用户手改或上一版写下的）。 */
async function world(entry: PendingDecision) {
  const store = new MemoryStore(new InMemoryTable('/in-memory', () => NOW), undefined, new InMemoryBatchKvTable())
  const ledger = new InMemoryKvTable<PendingDecision>()
  const decisions = new PendingDecisionsStore(ledger)
  const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
  for (const r of [OLD, NEW, OTHER]) await store.create(r)
  // 依据指纹按落盘后的样子取（创建时会补字段）
  const live = async (id: string) => (await store.get(id, GLOBAL))!
  const [old, newer, other] = [await live(OLD.id), await live(NEW.id), await live(OTHER.id)]
  const rebase = (op: ChangeOp): ChangeOp => ({
    ...op, basis: op.basis.map(b => basisOf(b.memoryId === old.id ? old : b.memoryId === newer.id ? newer : other)),
  })
  const proposal = entry.dreamsHold!.proposal!
  const stored: PendingDecision = { ...entry, dreamsHold: { ...entry.dreamsHold!, proposal: { ...proposal, ops: proposal.ops.map(rebase) } } }
  await ledger.put(stored.id, stored)
  const adopt = () => executeConfirm({ action: 'resolve', decisionId: stored.id, verdict: 'adopt' }, { workspacePath: undefined },
    { store, decisions, snapshots, instructions: noInstructions, now: () => NOW, log: quiet })
  const undo = () => executeUndo({ decisionId: stored.id }, { workspacePath: undefined },
    { store, decisions, snapshots, ignores: { unignoreIfSame: async () => false }, now: () => NOW, log: quiet })
  const memories = async () => Promise.all([OLD.id, NEW.id, OTHER.id].map(live))
  return { store, decisions, ledger, stored, adopt, undo, memories }
}

describe('采纳记忆梦境的方案：只认标准形状', () => {
  it.each(NONSTANDARD)('%s：采纳回依据已失效，记忆和账本条目逐字不变', async (_name, entry) => {
    const w = await world(entry)
    const before = await w.memories()
    expect(await w.adopt()).toMatchObject({ kind: 'error', code: 'stale', message: '梦境方案的依据已失效，保留条目，请重新体检。' })
    expect(await w.memories()).toEqual(before)
    expect(await w.ledger.get(w.stored.id)).toEqual(w.stored)
  })

  it('标准的并成版本照常采纳：旧的一条并进较新那条；撤销后条目回到「重要、等你定」，方案还在', async () => {
    const w = await world(held(versionOps(), 'state-change'))
    expect(await w.adopt()).toMatchObject({ kind: 'resolved', verdict: 'adopt' })
    expect((await w.store.get(OLD.id, GLOBAL))?.status).not.toBe('active')
    expect(await w.undo()).toMatchObject({ kind: 'undone' })
    expect((await w.store.get(OLD.id, GLOBAL))?.status).toBe('active')
    expect(await w.decisions.get(w.stored.id)).toMatchObject({ kind: 'important-pending', dreamsHold: w.stored.dreamsHold })
  })

  it('标准的纠错照常采纳：旧的一条改写成方案里的正文；撤销后改回原文，条目和方案都回来', async () => {
    const w = await world(held([correctOp({ content: '服务监听 8200', name: '端口' })], 'correct'))
    expect(await w.adopt()).toMatchObject({ kind: 'resolved', verdict: 'adopt' })
    expect(await w.store.get(OLD.id, GLOBAL)).toMatchObject({ content: '服务监听 8200', name: '端口' })
    expect(await w.undo()).toMatchObject({ kind: 'undone' })
    expect(await w.store.get(OLD.id, GLOBAL)).toMatchObject({ content: OLD.content, name: OLD.name })
    expect(await w.decisions.get(w.stored.id)).toMatchObject({ kind: 'important-pending', dreamsHold: w.stored.dreamsHold })
  })
})
