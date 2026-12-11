import { copyKey } from '../governance/changeset.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import { isConflictKind, verdictLoser, type MemorySnapshot, type SnapshotRecord } from '../governance/schema.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import { relationCheckAmong } from '../governance/touched-rule.ts'
import { asUndoable, undoRuleOf, type UndoableEntry } from '../governance/undo-rules.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { sameScope, scopeAt, scopeOfLedger, type Scope } from '../scope.ts'
import { maskSecretSurface } from '../secrets.ts'
import type { MemoryStore } from '../store.ts'
import {
  movedCopyOf, ownWritesPrecheck, promotePrecheck, readOwnWriteCopies, readPromotedCopies, readReceiptCopies, receiptsPrecheck, relocatePrecheck,
  reopenedMemberDeleted, type UndoPrecheckBlock,
} from '../tools/undo.ts'
import { receiptsAfterOpenGroups } from '../tools/changeset.ts'
import { locateCopy } from '../tools/workspace-gate.ts'
import { LATER_CHANGE_BYS, type RecentAction, type RecentActionKind } from './contract.ts'

/**
 * 记忆详情里的「最近的处理」：保留期内你对这条点过的处理，和每一行此刻能不能撤。
 * 能不能撤和点下撤销时同一套判定：直接调 tools/undo.ts 各机制不带清扫的预检（…Precheck），撤销路径先清扫再调同一批函数。
 * 只读：不进写入段，不清扫账本和快照；过没过保留期按结清时刻自己判，不等账本清扫。两处例外在存储层、不由这里发起：
 * 副表第一次读时的旧 KV 导入屏障（只在升级后第一次，写 .state/kv-import.json），和 FileTable.locate 撞上写入时没找到、到锁内再找一次（只读）。
 * 被当成依据、记忆目录读不出要进写入段才查得了，不在这里算。
 */

export interface RecentActionsDeps {
  store: Pick<MemoryStore, 'get' | 'hasPendingStep'>
  decisions: Pick<PendingDecisionsStore, 'listSettled'>
  snapshots: Pick<SnapshotStore, 'get' | 'retentionMs'>
  /** 此刻（毫秒）：结清早于「此刻减保留期」的不列。 */
  now: number
}

/** 一条记忆的一份：id 和账本里记的作用域写法（旧条目没记作用域时没有，按 id 认）。 */
interface CopyRef { id: string; label: string | undefined }

/** 这一行撤不了：原因和挡住的那一条（current 是它此刻的样子，读不到为 undefined）。 */
type Block = Pick<UndoPrecheckBlock, 'reason' | 'memoryId' | 'current'>

/** 这条记忆（layer 里的这一份）上的「最近的处理」，新的在前；同一条处理几次列几行。 */
export async function readRecentActions(deps: RecentActionsDeps, layer: Scope, memoryId: string): Promise<RecentAction[]> {
  const cutoff = deps.now - deps.snapshots.retentionMs()
  const rows: RecentAction[] = []
  for (const raw of await deps.decisions.listSettled()) {
    const entry = asUndoable(raw)
    if (entry === undefined || entry.settled.at < cutoff) continue
    const kind = actionKindOf(entry)
    if (kind === undefined) continue
    const subject = subjectsOf(entry, kind).find(c => c.id === memoryId && (c.label === undefined || sameScope(scopeOfLedger(c.label), layer)))
    if (subject === undefined) continue
    rows.push(await rowOf(entry, kind, subject, deps))
  }
  return rows.sort((a, b) => b.at - a.at)
}

/**
 * 详情里列的处理种类；不列的（两边都留、记成例外、留在本项目、模型改写、梦境运行、只挂关联、整理索引、改指令文件这些）为 undefined。
 * 冲突按方案落盘的（plan-applied）有败方是融合，没有是改写；整理所选和梦境运行都结清成 batch-edited，只认种类 edit 的。
 */
function actionKindOf(entry: UndoableEntry): RecentActionKind | undefined {
  const { verdict } = entry.settled
  switch (verdict) {
    case 'plan-applied': return verdictLoser(entry, verdict) !== undefined ? 'plan-merge' : 'plan-rewrite'
    case 'adopt': return 'adopt'
    case 'promoted': return 'promote'
    case 'moved': return 'move'
    case 'edited': return 'edit'
    case 'merged': return 'merge'
    case 'batch-edited': return entry.kind === 'edit' ? 'batch-edit' : undefined
    case 'keep-left':
    case 'keep-right': return isConflictKind(entry.kind) && verdictLoser(entry, verdict) !== undefined ? 'keep-one' : undefined
    case 'as-versions': return 'as-versions'
    default: return undefined
  }
}

/**
 * 这次处理涉及的各份：按回执撤的（带 changes）按回执，同一份只算一次；其余按 memoryIds 和 workspaces。
 * 保留一方、新的替换旧的按 memoryIds：新的替换旧的只有旧那条的删除回执，留下的那条不在回执里。
 */
function copiesOf(entry: UndoableEntry, kind: RecentActionKind): CopyRef[] {
  if (entry.changes !== undefined && kind !== 'keep-one' && kind !== 'as-versions') {
    const byCopy = new Map(entry.changes.map(r => [copyKey(r), { id: r.memoryId, label: r.scopeKey }]))
    return [...byCopy.values()]
  }
  return entry.memoryIds.map((id, i) => ({ id, label: entry.workspaces?.[i] }))
}

/**
 * 这一行列在哪几份上：提升列在全局那一份；移到项目、修改、合并两条列在第一条（项目那份、保留的那条）；其余列在涉及的每一份上，败方除外
 * （融合里被并进来的、保留一方删掉的、新的替换旧的里旧的那条：它们在最近删除里，恢复它们本身就是撤销或另有入口）。
 */
function subjectsOf(entry: UndoableEntry, kind: RecentActionKind): CopyRef[] {
  const [first] = entry.memoryIds
  if (kind === 'promote') return first === undefined ? [] : [{ id: first, label: 'global' }]
  if (kind === 'move' || kind === 'edit' || kind === 'merge') return first === undefined ? [] : [{ id: first, label: entry.workspaces?.[0] }]
  const loser = verdictLoser(entry, entry.settled.verdict)
  return copiesOf(entry, kind).filter(c => c.id !== loser)
}

/** 按账本记的作用域读那一份（含不在用的）；没记作用域的旧条目按 id 读。 */
const readCopy = (store: RecentActionsDeps['store'], copy: CopyRef) =>
  (copy.label === undefined ? store.get(copy.id, {}) : locateCopy(store, copy.id, scopeOfLedger(copy.label)))

const nameOf = (record: MemoryRecord | undefined) => (record === undefined ? {} : { name: maskSecretSurface(record).name })

/** 这次处理的改前快照（不在为 undefined）。只读，不先清扫过期的：过没过保留期按结清时刻判。 */
const snapshotOf = async (deps: RecentActionsDeps, snapshotId: string | undefined): Promise<MemorySnapshot | undefined> =>
  (snapshotId === undefined ? undefined : deps.snapshots.get(snapshotId))

/**
 * 不给撤销按钮的两类，去最近删除恢复的那一条和它的作用域：保留一方取改前快照里败方的作用域（快照不在就不给），
 * 新的替换旧的取旧那条的删除回执（forget）的作用域。
 */
function restoreTargetOf(entry: UndoableEntry, kind: 'keep-one' | 'as-versions', snapshot: SnapshotRecord[]): Pick<RecentAction, 'restoreTarget'> {
  if (kind === 'as-versions') {
    const forget = entry.changes?.find(r => r.kind === 'forget')
    return forget === undefined ? {} : { restoreTarget: { memoryId: forget.memoryId, scope: scopeOfLedger(forget.scopeKey) } }
  }
  const loser = snapshot.find(r => r.id === verdictLoser(entry, entry.settled.verdict))
  return loser === undefined ? {} : { restoreTarget: { memoryId: loser.id, scope: scopeAt(loser.workspacePath) } }
}

/** 撤销成功后记忆搬回的位置：移到项目固定回全局；提升回快照记录的 workspacePath（撤销提升按它提示定位，快照不在就不给）。 */
function returnScopeOf(entry: UndoableEntry, kind: RecentActionKind, snapshot: SnapshotRecord[]): Pick<RecentAction, 'returnScope'> {
  if (kind === 'move') return { returnScope: { kind: 'global' } }
  if (kind !== 'promote') return {}
  const before = snapshot.find(r => r.id === entry.memoryIds[0])
  return before === undefined ? {} : { returnScope: scopeAt(before.workspacePath) }
}

async function rowOf(entry: UndoableEntry, kind: RecentActionKind, subject: CopyRef, deps: RecentActionsDeps): Promise<RecentAction> {
  const { settled } = entry
  const others = await Promise.all(copiesOf(entry, kind).filter(c => c.id !== subject.id).map(async c => ({
    id: c.id, ...(c.label !== undefined ? { scope: scopeOfLedger(c.label) } : {}), ...nameOf(await readCopy(deps.store, c)),
  })))
  const base = {
    decisionId: entry.id, ...(settled.snapshotId !== undefined ? { snapshotId: settled.snapshotId } : {}),
    kind, at: settled.at,
    ...(settled.proposal !== undefined ? { proposalSource: settled.proposal.source } : {}),
    ...(settled.isBornSettled === true ? { isBornSettled: true as const } : {}),
    others,
  }
  const snapshot = await snapshotOf(deps, settled.snapshotId)
  const data = snapshot?.data ?? []
  if (kind === 'keep-one' || kind === 'as-versions') return { ...base, isUndoable: false, ...restoreTargetOf(entry, kind, data) }
  const returnScope = returnScopeOf(entry, kind, data)
  const block = await blockOf(entry, snapshot, deps)
  if (block === undefined) return { ...base, ...returnScope, isUndoable: true }
  const blocker = block.memoryId === subject.id ? {} : { blockedBy: { id: block.memoryId, ...nameOf(block.current) } }
  return { ...base, ...returnScope, isUndoable: false, blockReason: block.reason, ...blocker, ...laterChangeOf(block, settled.at) }
}

/** 之后改过内容（修改时间晚于这次处理）：带那一条的修改时间，发起方只给界面单独说的几种。只改关联、锁、档位不动修改时间，不带。 */
function laterChangeOf(block: Block, settledAt: number): Pick<RecentAction, 'laterChange'> {
  const { current } = block
  if (block.reason !== 'changed' || current === undefined || current.updatedAt <= settledAt) return {}
  const by = current.lastChange?.by
  return { laterChange: { at: current.updatedAt, ...(by !== undefined && (LATER_CHANGE_BYS as readonly string[]).includes(by) ? { by } : {}) } }
}

/** 按撤销机制分开算（同 tools/undo.ts claimAndUndo 的分派），各机制的预检和撤销路径共用（tools/undo.ts 的 …Precheck）：能撤为 undefined。 */
async function blockOf(entry: UndoableEntry, snapshot: MemorySnapshot | undefined, deps: RecentActionsDeps): Promise<Block | undefined> {
  const data = snapshot?.data ?? []
  const rule = undoRuleOf(entry)
  if (rule.mechanism === 'revert-changes') {
    // 同撤销路径：中断留下的半个组先收掉（这里只算不写），再按剩下的回执预检
    const receipts = receiptsAfterOpenGroups(entry, deps.store)
    const blocked = receiptsPrecheck(receipts, await readReceiptCopies(receipts, deps), relationCheckAmong(receipts, receipts))
    return blocked ?? reopenBlockOf(entry, deps)
  }
  if (rule.mechanism === 'relocate') {
    return relocatePrecheck(entry, { before: data.find(r => r.id === entry.memoryIds[0]), current: await movedCopyOf(entry, deps.store) })
  }
  if (entry.settled.verdict === 'promoted') {
    const records = data.filter(r => rule.targets.includes(r.id))
    const blocked = promotePrecheck(entry, rule, { records, globals: await readPromotedCopies(rule, deps.store) })
    // 同撤销路径的次序：过期在前，再看回到待处理的成员，最后才是全局那份
    if (blocked?.reason === 'expired') return blocked
    return (await reopenBlockOf(entry, deps)) ?? blocked
  }
  return ownWritesPrecheck(entry, rule, await readOwnWriteCopies(rule, snapshot, deps.store))
}

/** 回到待处理的条目里，撤销目标之外在最近删除里的那个成员（按 id 读它，只为名称）。reopenedMemberDeleted 只回 changed、deleted 两种。 */
async function reopenBlockOf(entry: UndoableEntry, deps: RecentActionsDeps): Promise<Block | undefined> {
  const r = await reopenedMemberDeleted(entry, undoRuleOf(entry), deps)
  if (r === undefined) return undefined
  const { memoryId, reason } = r.undoBlock!
  return { reason: reason === 'deleted' ? 'deleted' : 'changed', memoryId, current: await deps.store.get(memoryId, {}) }
}
