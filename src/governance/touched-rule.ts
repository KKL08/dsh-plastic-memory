import { isDeepStrictEqual } from 'node:util'
import type { MemoryRecord } from '../record-schema.ts'
import { copyKey, type ChangeReceipt, type UndoRevertCheck, type RevertBlock } from './changeset.ts'
import { editFingerprint } from './snapshots.ts'

// 撤销的「动过」口径只有这一份：处理之后目标怎样算被动过、撤销不能盖掉。快照引擎（按指纹判的撤销）和回执引擎（变更集、梦境的撤销）
// 都从这里取，口径要改只改这里。共用的指纹算法（editFingerprint）不在这里改：账本、处理建议的依据、界面卡片都存着它算的值。

/**
 * 处理之后只改了这些字段不算动过：撤销照常，写回时它们保留现状的值。处理本身改了它们的（梦境改档位）不在此列，撤销照常改回，
 * 之后又被改过照旧算动过。依据：用户定只改注入档位不挡撤销，撤销也不盖掉之后定的档位。
 */
const LATER_ONLY_FIELDS = ['recall'] as const satisfies ReadonlyArray<keyof MemoryRecord>

/**
 * 回执引擎另比的关系（回执的字段摘要不含它们）：处理之后改了就算动过，按集合比，不看顺序（撤回来的关联追加在末尾）。
 * 前提也算关系，按「id 加摘要」的集合比（relationBlock）。快照引擎的指纹本来就含这些字段，改了自然对不上。
 * 依据：用户要照顾溯源的关系链。
 */
const TOUCHED_SET_FIELDS = ['related', 'supersedes'] as const satisfies ReadonlyArray<keyof MemoryRecord>
/** 回执引擎另比的锁：处理之后上了锁、改了到期就算动过，按值整体比。依据：锁就是「手改之后恢复不能悄悄盖掉」。 */
const TOUCHED_VALUE_FIELDS = ['locked', 'lockedUntil'] as const satisfies ReadonlyArray<keyof MemoryRecord>

/** 这条记录换上 from 的「只改了不算动过」那几个字段（from 没有的就去掉这个键，不留值为 undefined 的键，整条比较时才和盘上读回的一致）。 */
function withLaterFieldsOf<T extends MemoryRecord>(r: T, from: MemoryRecord): T {
  const next: Record<string, unknown> = { ...r }
  for (const field of LATER_ONLY_FIELDS) {
    if (from[field] === undefined) delete next[field]
    else next[field] = from[field]
  }
  return next as T
}

/** 快照引擎判「还是不是那次写下的」的结果：'exact' 原样没动；'later-only' 之后只改了不算动过的字段（档位）。 */
export type OwnWriteMatch = 'exact' | 'later-only'

/**
 * 快照引擎的「还是不是那次写下的」：现状指纹就是存的指纹为 'exact'；对不上、但把 LATER_ONLY_FIELDS 换回改前那份的之后对上为
 * 'later-only'：这次处理没改这几个字段，之后只有它们被改过，不算动过，撤销写回时保留现状的值（writtenBack）。
 * 两式都不成立为 undefined。before 是改前快照里这条，没有时只比第一式；fingerprint 没有时一律对不上。
 */
export function matchOwnWrite(current: MemoryRecord, fingerprint: string | undefined, before: MemoryRecord | undefined): OwnWriteMatch | undefined {
  if (fingerprint === undefined) return undefined
  if (editFingerprint(current) === fingerprint) return 'exact'
  return before !== undefined && editFingerprint(withLaterFieldsOf(current, before)) === fingerprint ? 'later-only' : undefined
}

/**
 * 撤销实际写回的那一份：'later-only' 的写回快照记录、不算动过的那几个字段保留现状的值；其余照写快照记录。
 * 裁决时间只由裁决和它自己的撤销增减，一律保留现状的值，已经撤掉的裁决不会跟着快照回来。
 */
export function writtenBack<T extends MemoryRecord>(rec: T, current: MemoryRecord, match: OwnWriteMatch | undefined): T {
  const { ruledAt: _ruledAt, ...back } = match === 'later-only' ? withLaterFieldsOf(rec, current) : rec
  return { ...back, ...(current.ruledAt !== undefined ? { ruledAt: current.ruledAt } : {}) } as T
}

/** 关系和锁的样子：集合比的按排好序的数组放，按值比的原样，前提按「id 加摘要」（idOnlyPremises 里的只按 id）。 */
function relationsOf(r: Partial<MemoryRecord>, idOnlyPremises: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const field of TOUCHED_SET_FIELDS) out[field] = [...new Set(r[field] ?? [])].sort()
  for (const field of TOUCHED_VALUE_FIELDS) out[field] = r[field]
  out.premises = [...new Set((r.premises ?? []).map(p => (idOnlyPremises.has(p.id) ? p.id : JSON.stringify([p.id, p.digest]))))].sort()
  return out
}

/**
 * 回执引擎的关系和锁：这条回执写完时应有的样子和 current（逆序推演到这一条时的现状）比，不一样就是之后动过（'relation-changed'）。
 * 应有的样子：新建的回执都没有（新建的记录从不继承关系和锁，它也没有改前快照）；其余回执从改前快照起（回执所指快照就是这一步之前的样子），
 * 建关联的回执再按这次加减的 id 推。laterKept 是同一条目里排在它后面、这次不撤的同一份记忆的回执：也是这次处理自己写的，
 * 它们加减的关联和前提接着推进去，不当成之后动过。回执里新加的前提只记了 id，这几条按 id 比。
 * 拍过快照、快照却不在的回执由 revertBlock 判过期，这里没有基线，不判。
 */
function relationBlock(receipt: ChangeReceipt, current: MemoryRecord, before: MemoryRecord | undefined, laterKept: readonly ChangeReceipt[]): RevertBlock | undefined {
  const base: Partial<MemoryRecord> | undefined = receipt.kind === 'create' ? {} : before
  if (base === undefined) return undefined
  let related = base.related ?? []
  let premises: Array<{ id: string; digest: string }> = [...(base.premises ?? [])]
  const idOnly = new Set<string>()
  for (const { links } of [receipt, ...laterKept]) {
    if (links === undefined) continue
    related = [...related.filter(id => !links.removed.related.includes(id)), ...links.added.related]
    premises = [...premises.filter(p => !links.removed.premises.includes(p.id)), ...links.added.premises.map(id => ({ id, digest: '' }))]
    for (const id of links.added.premises) idOnly.add(id)
  }
  return isDeepStrictEqual(relationsOf(current, idOnly), relationsOf({ ...base, related, premises }, idOnly)) ? undefined : 'relation-changed'
}

/**
 * 撤销一个条目里的这几条回执（selected，取自条目此刻的全部回执 all）时用的关系和锁判定，交给 firstRevertBlock 和 revertChange。
 * 只在撤销路径上用：收拾中断的半个组要照旧撤回去，不能被它挡住。只撤其中一项时，排在后面、这次不撤的回执按 relationBlock 的 laterKept 算。
 */
export function relationCheckAmong(all: readonly ChangeReceipt[], selected: readonly ChangeReceipt[]): UndoRevertCheck {
  const isSelected = (r: ChangeReceipt) => selected.some(s => s.op === r.op)
  return (receipt, current, before) => {
    const later = all.slice(all.findIndex(r => r.op === receipt.op) + 1)
    return relationBlock(receipt, current, before, later.filter(r => copyKey(r) === copyKey(receipt) && !isSelected(r)))
  }
}
