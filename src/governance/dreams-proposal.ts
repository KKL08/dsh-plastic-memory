import { copyKey, scanFingerprint, scopeKeyOf, type ChangeOp } from './changeset.ts'
import { entryCopies } from './decisions.ts'
import type { PendingDecision } from './schema.ts'
import type { MemoryRecord } from '../record-schema.ts'

/** 纠错方案的补丁里允许出现的字段：正文必有，名称、摘要可选。 */
const CORRECT_PATCH_FIELDS: ReadonlySet<string> = new Set(['content', 'name', 'summary'])

/**
 * 「重要、等你定」上能完整展示、能采纳的记忆梦境方案：state-change 是一条把旧成员并进较新成员（版本）的 forget，
 * correct 是一条改写某个成员的 edit。op 就是方案里那一条操作。
 */
export type StandardDreamsProposal =
  | { change: 'state-change'; op: ChangeOp & { kind: 'forget' } }
  | { change: 'correct'; op: ChangeOp & { kind: 'edit' } }

/**
 * 方案是不是标准形状（视图出卡和采纳共用这一个判断）。账本能手改，所以每一项都按条目核对：
 * 恰好一条带组号的操作；操作目标、并入的去向、依据里的每一份副本（作用域加 id）都是条目记下的成员；
 * 状态变化是 forget 且 into.as 为 version、去向是方案的较新一方、目标是另一方；纠错是 edit、补丁有正文且只含正文、名称、摘要。
 * 条目的改动性质（change）必须和操作种类对得上。不是标准形状、成员身份定不了、没有方案时为 undefined。
 */
export function standardDreamsProposal(entry: Pick<PendingDecision, 'memoryIds' | 'workspaces' | 'change' | 'dreamsHold'>): StandardDreamsProposal | undefined {
  const proposal = entry.dreamsHold?.proposal
  const copies = entryCopies(entry)
  if (proposal === undefined || copies.kind !== 'copies' || proposal.ops.length !== 1) return undefined
  const op = proposal.ops[0]!
  const members = new Set(copies.members.map(m => copyKey({ scopeKey: m.label, memoryId: m.memoryId })))
  const isMember = (ref: { scopeKey: string; memoryId: string }) => members.has(copyKey(ref))
  if (op.group === undefined || !isMember(op) || !op.basis.every(isMember)) return undefined
  if (op.kind === 'forget' && entry.change === 'state-change') {
    const into = op.into
    if (into?.as !== 'version' || !isMember(into) || into.memoryId !== proposal.newer || op.memoryId === proposal.newer) return undefined
    return { change: 'state-change', op: op as ChangeOp & { kind: 'forget' } }
  }
  if (op.kind === 'edit' && entry.change === 'correct') {
    const patch = op.patch
    if (patch?.content === undefined || !Object.keys(patch).every(field => CORRECT_PATCH_FIELDS.has(field))) return undefined
    return { change: 'correct', op: op as ChangeOp & { kind: 'edit' } }
  }
  return undefined
}

/**
 * 条目上的梦境方案此刻仍成立：方案是标准形状（standardDreamsProposal），方案的每一项依据（作用域 + id）在 records 里都有那一份、
 * 在用、扫描指纹等于依据里记的。锁定通知（没有方案）、依据已变的都不成立。records 是调用方这次读到的成员（用户点名建卡时是锁内读到的两条）。
 */
export function isHoldCurrent(entry: PendingDecision, records: readonly MemoryRecord[]): boolean {
  const standard = standardDreamsProposal(entry)
  return standard !== undefined && standard.op.basis.every(basis => {
    const r = records.find(x => x.id === basis.memoryId && scopeKeyOf(x) === basis.scopeKey)
    return r?.status === 'active' && scanFingerprint(r) === basis.fingerprint
  })
}
