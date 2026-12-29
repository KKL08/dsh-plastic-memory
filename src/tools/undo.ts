import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { DreamsStore } from '../governance/dreams-records.ts'
import { conclusionOfGroup } from '../governance/dreams-merge.ts'
import { adoptedOpsOf } from '../governance/dream-snapshots.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { ReadInstructions } from '../governance/instructions.ts'
import type { RuleEditWriteFailure } from '../contract-codes.ts'
import type { RecentActionBlockReason } from '../base/shapes.ts'
import type { AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import { editFingerprint, restoreLocationOf, type RestoreOptions, type SnapshotStore } from '../governance/snapshots.ts'
import { matchOwnWrite, relationCheckAmong, writtenBack, type OwnWriteMatch } from '../governance/touched-rule.ts'
import { retentionDays } from '../retention.ts'
import { asUndoable, expectedFingerprints, isStillOwnWrite, ownWriteMatchOf, undoRuleOf, undoStateOf, undoStateOfAll, type TargetCopies, type UndoableEntry, type UndoRule } from '../governance/undo-rules.ts'
import { kindOf, snapshotIdFor, verdictLoser, type IndexReceipt, type MemorySnapshot, type PendingDecision, type SnapshotRecord } from '../governance/schema.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { RecordNotFoundError } from '../errors.ts'
import { sameScope, scopeAt, scopeOfLedger, scopeOfMemory, sessionScopeOf, writeTargetOf, type Scope } from '../scope.ts'
import { LINK_UNDONE_STEP, LinkUndoUnrecorded, indexReceiptUndoneStep, ledgerSteps, linkUndoneStep } from '../governance/op-steps.ts'
import { newWriteOp, type LocatedRecord, type UnprocessedPlace, type UnreadPlace } from '../storage/table.ts'
import { layerOf } from '../storage/history.ts'
import type { RecoveredVersionReceipt } from '../governance/schema.ts'
import { hasDropped, linksOutside, restoreLinks, withoutLinks, type DroppedLinks } from '../links.ts'
import { hasPendingReceiptsForFinish, receiptsOfEntry, recordedReceiptsOf, revertChange, settleOpenGroups, withdrawVersion } from './changeset.ts'
import { copyKey, firstRevertBlock, revertedAll, type ChangeReceipt, type UndoRevertCheck } from '../governance/changeset.ts'
import { updateRuling } from './confirm.ts'
import { leftoverSentences } from './leftovers.ts'
import { restoreBlocked, unreadableForRestore } from './unreadable-target.ts'
import { premiseBlockOf, type PremiseBlock } from './undo-premise.ts'
import { copyRefOf, crossWorkspaceNote, gateRecords, isCopyOf, isVisible, locateCopy, locateCopyChecked, targetStateOf, type CrossWorkspaceRejection, type GovernanceContext } from './workspace-gate.ts'

export interface UndoDeps {
  store: MemoryStore
  decisions: PendingDecisionsStore
  snapshots: SnapshotStore
  /** 撤销「留在本项目」时删掉当时顺带写的放错层忽略。 */
  ignores: Pick<AdviceIgnoreStore, 'unignoreIfSame'>
  /** 每次现读：恢复收尾要判快照是不是途中刚过期被清扫，用开头的时刻判不出来。 */
  now?: () => number
  /** 撤销记忆梦境的合并组时记下撤销过的结论，梦境以后不再提；缺省不记（没接记忆梦境）。 */
  dreams?: Pick<DreamsStore, 'noteUndoneMerges'>
  /** 现读指令文件清单（不带缓存）：撤销改指令文件里的一句时找回那一行。缺省时这种条目按不存在处理（没接指令文件）。 */
  instructions?: ReadInstructions
  log?: MemoryLogger
}

/**
 * stale：之后又被改过（六种撤销共用），什么都没动，或停在第三方的版本。failed：搬回全局之前看不出那里能不能放，什么都没动。
 * 真失败（读写出错）直接抛出，由调用方回 failed。
 */
export type UndoErrorCode = 'not-found' | 'claimed' | 'cross-workspace' | 'stale' | 'target-taken' | 'lock-unavailable' | 'write-failed' | 'invalid-args' | 'failed'
/**
 * 内部子码，只给测试和日志用，不进界面契约。no-entry：条目不在、未结清或已换了裁决；undone：已撤销过；
 * resettled：条目撤销后又重新结清过，已不是调用方看到的那次（改前快照对不上）；expired：改前快照已过保留窗口；
 * changed：目标之后被改过、删掉或搬走，什么都没动；redacted：目标之后含密钥被物理删除；kept-third-party：合并撤销写了一条之后停下，
 * 那一条已被第三方改过，没有写回，停在第三方的版本；member-deleted：记忆梦境的这一组有记忆已彻底删除，撤不了，什么都没动；
 * deleted：目标此刻在最近删除里（期望状态本来就是已删的不算），恢复后才能撤，什么都没动；premise：有在用的记忆把目标现在这一版记成了依据，
 * 撤销会让它对不上或够不着，什么都没动；unreadable：有记忆文件读不出，查不全有没有这样的依赖方，什么都没动（见 undo-premise.ts）。
 */
export type UndoReason = 'no-entry' | 'undone' | 'resettled' | 'expired' | 'changed' | 'redacted' | 'kept-third-party' | 'member-deleted' | 'deleted' | 'premise' | 'unreadable'

/**
 * 撤销被挡在哪条记忆、为什么（所有撤销入口的失败都带，界面按 reason 选说法）：memoryId 是挡住的那条；op 是挡住的那条回执，
 * 按回执撤的（记忆梦境、变更集）才有。reason 里 changed 是之后又改过、删掉或搬走，expired 是改前快照已过保留期，
 * kept-third-party 是逐条还原到它时被别处抢先改了（已还原的停在那里），member-deleted 是记忆梦境的这一组有记忆已彻底删除，
 * deleted 是它此刻在最近删除里，premise 是有在用的记忆把它现在这一版记成了依据（dependents 点名前几条、dependentCount 是总数），
 * unreadable 是有记忆文件读不出、查不全依赖方（path 是读不出的目录、或读不出的文件所在的目录）。
 */
export interface UndoBlock {
  op?: string
  memoryId: string
  reason: 'changed' | 'expired' | 'kept-third-party' | 'member-deleted' | 'deleted' | 'premise' | 'unreadable'
  dependents?: Array<{ id: string; name: string }>
  dependentCount?: number
  path?: string
}

export type UndoError = { kind: 'error'; code: UndoErrorCode; reason?: UndoReason; rejected?: CrossWorkspaceRejection[]; undoBlock?: UndoBlock; writeFailure?: RuleEditWriteFailure; message: string }
/** skipped：整理索引的撤销里，之后又被改过、没撤的操作数；它们的回执留在条目上。 */
/** isUnrecorded：记忆已还原，待处理条目此刻读不出、状态没改成（它仍显示为已处理，再撤一次会补上）。 */
/** droppedLinks：撤销换作用域时，放回原作用域后仍越界、去掉的关联和前提（撤销提升、撤销移到项目时才有，没去掉的不列）。 */
export type UndoResult = { kind: 'undone'; decisionId: string; restored: string[]; snapshotId?: string; skipped?: number; isUnrecorded?: true; droppedLinks?: Array<{ id: string } & DroppedLinks> } | UndoError
/** executeUndo 的结果：另有 reverted-unrecorded，改指令文件里的一句已换回原来的整行，但条目没能回到未决（fileName 是那份文件）。 */
export type UndoOutcome = UndoResult | { kind: 'reverted-unrecorded'; decisionId: string; fileName: string }

/** 最近删除的普通恢复（没有裁决条目覆盖）多一种 failed：快照后被修改过而跳过。 */
export type RestoreDeletedResult =
  | { kind: 'restored'; restored: string[]; snapshotId?: string; decisionId?: string }
  | UndoError
  | { kind: 'error'; code: 'failed'; message: string }

const error = (code: UndoErrorCode, message: string, reason?: UndoReason): UndoError => ({ kind: 'error', code, ...(reason !== undefined ? { reason } : {}), message })
const notFound = (what: string, reason: UndoReason) => error('not-found', `不存在或已处理：${what}`, reason)
/** 挡在 id 这条之后又动过（redacted 是含密钥被物理删除，界面上同样说之后又动过）。 */
const changed = (id: string, reason: 'changed' | 'kept-third-party' | 'redacted' = 'changed'): UndoError => ({
  ...error('stale', `记忆 ${id} 在这次操作之后又被改过、删除或搬走，撤销会冲掉之后的改动，${reason === 'kept-third-party' ? '已写回的一条停在之后的版本' : '未做任何改动'}`, reason),
  undoBlock: { memoryId: id, reason: reason === 'kept-third-party' ? 'kept-third-party' : 'changed' },
})
/** 按快照写回时，这条现在的文件或所在目录读不出，写了会多出一份。 */
const unreadableTarget = (id: string): UndoError => ({ ...error('stale', `记忆 ${id} 现在的文件或所在目录读不出，恢复可读后再撤销，未做任何改动`, 'unreadable'), undoBlock: { memoryId: id, reason: 'unreadable' } })
const inRecentlyDeleted = (id: string): UndoError => ({ ...error('stale', `记忆 ${id} 在最近删除里，恢复后才能撤销，未做任何改动`, 'deleted'), undoBlock: { memoryId: id, reason: 'deleted' } })
/** 撤不了时按目标此刻的样子给原因：在最近删除里（期望状态不是已删的）回 deleted，其余回 changed。 */
const blockedOn = (id: string, current: MemoryRecord | undefined, expected?: MemoryRecord['status']) =>
  (current?.status === 'deleted' && expected !== 'deleted' ? inRecentlyDeleted(id) : changed(id))

/**
 * 预检挡住撤销的那一条。下面几个 …Precheck 是各机制动手前的判定，撤销路径和记忆详情共用：它们不清扫、不写，
 * 撤销路径先清扫过期的快照再读再调，记忆详情直接读直接调。memoryId 是挡住的那条，current 是它此刻的样子（读不到为 undefined），
 * op 是按回执撤时挡住的那条回执。reason：expired 改前快照已不在；deleted 此刻在最近删除里（期望状态不是已删的）；
 * relation-changed 之后关系或锁改过（只有按回执撤的）；changed 其余之后被改过、删掉或搬走的。被当成依据、读不出要进写锁才查得了，不在预检里。
 */
export interface UndoPrecheckBlock { memoryId: string; reason: RecentActionBlockReason; current: MemoryRecord | undefined; op?: string }

/** 撤不了时按目标此刻的样子给原因（同 blockedOn）。 */
const blockAt = (memoryId: string, current: MemoryRecord | undefined, expected?: MemoryRecord['status']): UndoPrecheckBlock =>
  ({ memoryId, current, reason: current?.status === 'deleted' && expected !== 'deleted' ? 'deleted' : 'changed' })

/** 预检挡住（过期之外）时撤销回的错误：同 blockedOn，按回执撤的带上挡住的那条回执。过期的说法各机制不同，由它们自己写。 */
function precheckError(block: UndoPrecheckBlock): UndoError {
  const r = block.reason === 'deleted' ? inRecentlyDeleted(block.memoryId) : changed(block.memoryId)
  return block.op === undefined ? r : { ...r, undoBlock: { ...r.undoBlock!, op: block.op } }
}
/** 撤销会让依赖方的依据对不上，或查不全依赖方（见 premiseBlockOf）；op 是按回执撤时挡住的那条回执。 */
function premiseBlocked(block: PremiseBlock, op?: string): UndoError {
  const at = { ...(op !== undefined ? { op } : {}), memoryId: block.memoryId }
  if (block.reason === 'unreadable') {
    const where = block.dir === undefined ? '' : `（${block.dir}）`
    return { ...error('stale', `有记忆文件读不出${where}，查不全哪些记忆把 ${block.memoryId} 当作依据，修好之前不能撤销，未做任何改动`, 'unreadable'), undoBlock: { ...at, reason: 'unreadable', ...(block.dir !== undefined ? { path: block.dir } : {}) } }
  }
  const names = block.dependents.map(d => `「${d.name}」`).join('、')
  const more = block.dependentCount > block.dependents.length ? `等 ${block.dependentCount} 条记忆` : ''
  return {
    ...error('stale', `${names}${more}把记忆 ${block.memoryId} 现在这一版当作依据，撤销会让${block.dependentCount > 1 ? '它们' : '它'}的依据对不上，未做任何改动`, 'premise'),
    undoBlock: { ...at, reason: 'premise', dependents: block.dependents, dependentCount: block.dependentCount },
  }
}

/** 按快照写回的几条：逐条问前提挡不挡（now 是此刻的样子，after 是写回的那份），挡住就返回错误。 */
async function premiseGuard(store: MemoryStore, pairs: ReadonlyArray<readonly [MemoryRecord | undefined, MemoryRecord]>): Promise<UndoError | undefined> {
  for (const [now, after] of pairs) {
    const block = await premiseBlockOf(store, now, after)
    if (block !== undefined) return premiseBlocked(block)
  }
  return undefined
}

const crossWorkspace = (rejected: CrossWorkspaceRejection[]): UndoError => ({ kind: 'error', code: 'cross-workspace', rejected, message: crossWorkspaceNote(rejected, []) })

const GLOBAL: Scope = { kind: 'global' }
const UNDONE_MERGE_UNNOTED = '[plastic-memory] 撤销过的梦境合并没记上，以后可能再提一次'

/**
 * 撤销一条已结清的条目：认领 → 过跨项目门 → 预检 → 按种类的机制动手、锁内复核 → 条目去向（见 undoRuleOf）。
 * 机制三种：按改前快照恢复（直接改与合并、整理所选的应用、模型改写与替代、删一方的裁决、提升为全局）、搬回（移到项目）、放回标记（留在本项目）。
 * 之后被改过的一律回 stale；同一条同时只撤一次，撞上另一次操作回 claimed。
 */
export async function executeUndo(args: UndoArgs, context: GovernanceContext, deps: UndoDeps): Promise<UndoOutcome> {
  // 改指令文件里的一句：先这一对、再条目的认领由它自己的编排做，不进下面的条目认领
  const entry = (await deps.decisions.listSettled()).find(d => d.id === args.decisionId)
  // 带保留身份时，仍未决的别的种类也回参数不合法（不回找不到）：这个字段只属于「几个项目另有规定」卡
  const named = args.keepId === undefined ? undefined : entry ?? await deps.decisions.get(args.decisionId)
  if (named !== undefined && kindOf(named) !== 'global-default') return keepIdMisplaced(named.id)
  if (entry?.settled?.verdict === 'rule-edited') return await undoRuleEdit(entry, args, deps)
  return claimAndUndo(args, context, deps)
}

async function undoRuleEdit(entry: PendingDecision, args: UndoArgs, deps: UndoDeps): Promise<UndoOutcome> {
  const id = entry.id
  if (deps.instructions === undefined) return notFound(id, 'no-entry')
  const log = (message: string) => deps.log?.warn(message)
  const r = await deps.decisions.undoRuleEdit(id, args.operationId, { instructions: deps.instructions, log })
  switch (r.kind) {
    case 'undone': return { kind: 'undone', decisionId: id, restored: [] }
    case 'reverted-unrecorded': return { kind: 'reverted-unrecorded', decisionId: id, fileName: entry.settled!.ruleEdit!.file }
    case 'not-found': return notFound(id, 'no-entry')
    case 'claimed': return error('claimed', `待处理发现 ${id} 正在被另一次操作处理，未做任何改动`)
    case 'lock-unavailable': return error('lock-unavailable', '写锁此刻不可用，没有修改指令文件')
    case 'write-failed': return { ...error('write-failed', '那一行没能换回去，文件保持原样'), writeFailure: r.reason }
    case 'stale': return error('stale', '这一句之后又改过，撤销不了。没有修改', 'changed')
  }
}

/**
 * snapshotId：调用方看到的那次结清的改前快照，给了就在认领后核对，对不上（期间撤销后又重新裁决过）回 stale、什么都不动。
 * op：只撤条目里的这一条回执（回执上的 op，记忆梦境的批次条目才有，且只收采纳稿的）；属于一组的连同同组的一起撤。
 */
type UndoArgs = { decisionId: string; snapshotId?: string; allowCrossWorkspace?: boolean; op?: string; operationId?: string | undefined; keepId?: string | undefined }

const keepIdMisplaced = (id: string) => error('invalid-args', `待处理发现 ${id} 不是「几个项目另有规定」卡，不收保留的身份，未做任何改动`)

/**
 * 「几个项目另有规定」卡的撤销只认具体哪一次保留：没带 keepId 回 invalid-args，和条目上记的不一致回 stale（旧结果行撤不掉后来的保留）。
 * 别的种类带了 keepId 回 invalid-args。核对通过返回 undefined。
 */
function keepIdProblem(entry: PendingDecision, keepId: string | undefined): UndoError | undefined {
  if (kindOf(entry) !== 'global-default') return keepId === undefined ? undefined : keepIdMisplaced(entry.id)
  if (keepId === undefined) return error('invalid-args', `撤销待处理发现 ${entry.id} 的保留要带保留的身份，未做任何改动`)
  return entry.settled?.kept?.keepId === keepId ? undefined : error('stale', `待处理发现 ${entry.id} 在你看到之后撤销过、又重新保留了，未做任何改动`, 'resettled')
}

/**
 * 撤后回到待处理的条目（fate reopen）：撤销目标之外的成员（删一方的胜方这类）此刻在最近删除里，就不撤、回 deleted，
 * 撤了会挂出一张成员在最近删除里的卡。成员按条目记的作用域找，旧条目没记作用域的按 id 找。各机制判完过期之后、动手之前调。
 */
export async function reopenedMemberDeleted(entry: UndoableEntry, rule: UndoRule, deps: { store: Pick<MemoryStore, 'get'> }): Promise<UndoError | undefined> {
  if (rule.fate !== 'reopen') return undefined
  for (const [i, id] of entry.memoryIds.entries()) {
    if (rule.targets.includes(id)) continue
    const label = entry.workspaces?.[i]
    const current = label === undefined ? await deps.store.get(id, {}) : await locateCopy(deps.store, id, scopeOfLedger(label))
    if (current?.status === 'deleted') return inRecentlyDeleted(id)
  }
  return undefined
}

/** isExpected：认领后重读的条目还得是调用方看到的那条（最近删除的恢复：期间被撤销或重新裁决过的不再按旧裁决动手）。 */
async function claimAndUndo(
  args: UndoArgs, context: GovernanceContext, deps: UndoDeps, isExpected?: (entry: UndoableEntry) => boolean,
): Promise<UndoResult> {
  // 两个标签页或两个宿主进程同时撤同一条，或撤销撞上裁决、体检：只让一条执行，另一条什么都不动
  const claimed = await deps.decisions.withClaim(args.decisionId, async () => {
    const found = (await deps.decisions.listSettled()).find(d => d.id === args.decisionId)
    // 分流之后才被结清成改了指令文件那一句：这里的机制换不回文件，不动它
    if (found?.settled?.verdict === 'rule-edited') return error('stale', `待处理发现 ${found.id} 刚被处理过，未做任何改动`, 'changed')
    const entry = found === undefined ? undefined : asUndoable(found)
    if (entry === undefined || isExpected?.(entry) === false) return notFound(args.decisionId, 'no-entry')
    if (entry.settled.isUndone === true) return notFound(`${entry.id}（已撤销）`, 'undone')
    const keepProblem = keepIdProblem(entry, args.keepId)
    if (keepProblem !== undefined) return keepProblem
    if (args.snapshotId !== undefined && entry.settled.snapshotId !== args.snapshotId) {
      return error('stale', `待处理发现 ${entry.id} 在你看到之后撤销过、又重新处理了，未做任何改动`, 'resettled')
    }
    const rule = undoRuleOf(entry)
    const allow = args.allowCrossWorkspace
    if (rule.mechanism === 'undo-dreams') return await undoDreamsRun(entry, args.op, allow, context, deps)
    if (args.op !== undefined) return notFound(`${entry.id} 里的单条回执`, 'no-entry')
    if (rule.mechanism === 'undo-index') return await undoIndexRun(entry, deps)
    if (rule.mechanism === 'unlink') return await unlink(entry, allow, context, deps)
    if (rule.mechanism === 'revert-changes') return await revertChanges(entry, rule, allow, context, deps)
    if (rule.mechanism === 'relocate') return await relocate(entry, rule, allow, context, deps)
    if (rule.mechanism === 'reflag') return await reflag(entry, rule, allow, context, deps)
    return rule.expectedStatus !== undefined || rule.receipts !== undefined
      ? await restoreOwnWrites(entry, rule, allow, context, deps)
      : await restoreVerdict(entry, rule, allow, context, deps)
  })
  return claimed.isClaimed ? claimed.value : error('claimed', `待处理发现 ${args.decisionId} 正在被另一次操作处理，未做任何改动`)
}

/**
 * 撤销一次整理索引：按回执从后往前，每个操作各撤一次。撤得了的拿掉回执；效果已经不在的（主题之后又被改过）跳过、回执留着。
 * 全部撤掉就移出账本；一个都撤不了回 stale；撤了一部分照样算撤销成功，带上跳过的个数。索引不属于哪条记忆，不过跨项目门。
 */
async function undoIndexRun(entry: UndoableEntry, deps: UndoDeps): Promise<UndoResult> {
  const label = entry.workspaces?.[0]
  const all = entry.indexRun?.receipts ?? []
  // 上一次已经全部撤完、只差把条目移出账本：这次补上
  if (label !== undefined && entry.indexRun !== undefined && all.length === 0) {
    await deps.decisions.remove(entry.id)
    return { kind: 'undone', decisionId: entry.id, restored: [] }
  }
  const receipts = all.filter(r => r.isConfirmed === true)
  if (label === undefined || receipts.length === 0) return notFound(entry.id, 'no-entry')
  const scope = scopeOfLedger(label)
  let skipped = await undoIndexReceipts(entry.id, scope, receipts, deps)
  if (skipped === receipts.length) return error('stale', '这次整理动过的主题之后又被改过，撤销会冲掉之后的改动，未做任何改动', 'changed')
  // 还没确认的回执（操作提交了、等着补做确认）这次没撤：算在没撤的个数里，记录留着
  skipped += all.length - receipts.length
  if (skipped === 0) await deps.decisions.remove(entry.id)
  // 入口投影（MEMORY.md）跟着索引重新生成
  await deps.store.maintain(scope)
  return { kind: 'undone', decisionId: entry.id, restored: [], ...(skipped > 0 ? { skipped } : {}) }
}

/** 按索引操作的回执从后往前各撤一次，撤掉的回执随即拿掉。返回效果已经不在、没撤的个数。 */
async function undoIndexReceipts(entryId: string, scope: Scope, receipts: readonly IndexReceipt[], deps: UndoDeps): Promise<number> {
  let skipped = 0
  for (const receipt of [...receipts].reverse()) {
    const r = await deps.store.undoIndexPlan(scope, receipt.plan, { steps: () => [indexReceiptUndoneStep(entryId, receipt.op)] })
    if (r.kind === 'stale') skipped++
  }
  return skipped
}

/**
 * 撤销记忆梦境批次条目上用户采纳稿留下的一条回执（op 必带）：梦境自动整理的回执和不带 op 的整批请求回参数不合法，
 * 自动整理整体退回走「还原到这次运行之前」。采纳的回执认法同还原清单（adoptedOpsOf）。
 * 记忆字段的回执属于一组的连同同组的；补回的历史版本按回执删掉那一版。有成员已彻底删除的组撤不了，回 stale。
 * 撤过的回执拿掉，条目留着（采纳稿所在的报告还要显示）。
 * 记忆的改动过跨项目门。
 */
async function undoDreamsRun(entry: UndoableEntry, op: string | undefined, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  if (op === undefined) return error('invalid-args', `${entry.id} 是记忆梦境的一次运行，不能整批撤销；要退回这次运行，用「还原到这次运行之前」。未做任何改动`)
  // 中断留下的半个组先撤掉，撤完再按剩下的回执算
  if ((entry.openGroups?.length ?? 0) > 0) await settleOpenGroups(deps, { by: 'undo', own: entry.id })
  const current = (await deps.decisions.listSettled()).find(d => d.id === entry.id)
  if (current === undefined) return notFound(entry.id, 'no-entry')
  const all = current.changes ?? []
  const change = all.find(r => r.op === op)
  const rec = (current.recoveredVersions ?? []).find(r => r.op === op)
  if (change === undefined && rec === undefined) {
    if ((current.indexRun?.receipts ?? []).some(r => r.op === op)) return error('invalid-args', `${entry.id} 里的这一条是主题整理，主题整理不随撤销还原，未做任何改动`)
    return notFound(`${entry.id} 里的这一条`, 'no-entry')
  }
  if (!adoptedOpsOf(current).has(op)) return error('invalid-args', `${entry.id} 里的这一条是梦境自动整理的，不能单独撤销；要退回这次运行，用「还原到这次运行之前」。未做任何改动`)
  const gone = await goneMemberIds(all, deps.store)
  if (change !== undefined && memberDeletedOps(all, gone).has(change.op)) return memberDeleted(goneIn(all, change, gone))
  const changes = change === undefined ? [] : change.group === undefined ? [change] : all.filter(r => r.group === change.group)
  // 补回的版本和记忆的改动一起过跨项目门（补回的版本只看带着它的那份）：有一条不放行就都不动
  if (rec !== undefined) {
    const { target } = await recoveredTarget(rec, deps.store)
    const rejected = gateRecords(target === undefined ? [] : [target.found.record], context, allow).rejected
    if (rejected.length > 0) return crossWorkspace(rejected)
  }
  const restored: string[] = []
  if (changes.length > 0) {
    // 合并组的结论：这一组还有回执等着补记的，手里的回执不全、组没撤完，不记；操作日志读不出、看不出有没有的同样不记
    const r = await revertReceipts(entry, changes, allow, context, deps, async (unit) => {
      const { group } = unit[0]!
      if (group !== undefined && conclusionOfGroup(group) !== undefined && !hasUnsettledReceipts(entry.id, group, deps)) await noteUndoneMerges(unit, deps)
    })
    if (!Array.isArray(r)) return r
    restored.push(...r)
    // 采纳的更新稿来自对话：同撤销模型按对话写的改动，撤回来的内容算用户这一刻定的
    if (current.sessionReview?.items.some(i => i.receiptOp === op && i.draft?.update !== undefined)) await updateRuling(deps, change!, deps.now?.() ?? Date.now(), 'keep')
  }
  const skipped = rec !== undefined && !(await undoRecoveredVersion(entry.id, rec, allow, context, deps)) ? 1 : 0
  // 采纳的回执都带着回看补记或下钻报告（稿在上面），条目随报告留着，回执撤空了也不移出账本
  return { kind: 'undone', decisionId: entry.id, restored, ...(skipped > 0 ? { skipped } : {}) }
}

/** 这一组还有没有回执等着补记，给记不记「撤销过的合并」用：看不出的按有算，记一条日志。 */
function hasUnsettledReceipts(entryId: string, group: string, deps: UndoDeps): boolean {
  try {
    return hasPendingReceiptsForFinish(deps.store, entryId, group)
  } catch (err) {
    ;(deps.log ?? console).warn(UNDONE_MERGE_UNNOTED, err)
    return true
  }
}

/** 有成员已彻底删除的组撤不了：挡在哪一条回执（undoBlock）照带，界面据此说明。 */
const memberDeleted = ({ op, memoryId }: ChangeReceipt): UndoError => ({
  ...error('stale', `记忆 ${memoryId} 已经彻底删除，它所在的这一组撤不了，未做任何改动`, 'member-deleted'), undoBlock: { op, memoryId, reason: 'member-deleted' },
})

/** 这一项（成组的整组）里已彻底删除的那条记忆的回执。 */
const goneIn = (receipts: readonly ChangeReceipt[], change: ChangeReceipt, gone: ReadonlySet<string>) =>
  receipts.find(r => (r === change || (change.group !== undefined && r.group === change.group)) && gone.has(r.memoryId))!

/**
 * 已彻底删除的记忆：这几份副本里，在回执的作用域找不到、按读全的副本清单在所有作用域（含归档）都没有的 id。
 * 软删的还在归档里，被移到别的作用域的还有副本，都不算。副本清单读不全时一个都不算（不知道别处还有没有）。
 */
async function goneMemberIds(refs: readonly { scopeKey: string; memoryId: string }[], store: Pick<MemoryStore, 'get' | 'completeCopiesOf'>): Promise<Set<string>> {
  const missing = new Set<string>()
  for (const ref of refs) {
    if (!missing.has(ref.memoryId) && await locateCopy(store, ref.memoryId, scopeOfLedger(ref.scopeKey)) === undefined) missing.add(ref.memoryId)
  }
  if (missing.size === 0) return missing
  const copies = await store.completeCopiesOf([...missing])
  if (copies === undefined) return new Set()
  return new Set([...missing].filter(id => (copies.get(id) ?? []).length === 0))
}

/**
 * 这几条回执里落在「有成员已彻底删除」那一组里的 op（不成组的回执自成一组）：那条记忆找不回来，这一组撤不了。
 * 撤销（在认领里，已彻底删除的按 goneMemberIds）和梦境报告（读取时，不进写锁的读法）都按它判，不落盘。
 */
export function memberDeletedOps(receipts: readonly ChangeReceipt[], gone: ReadonlySet<string>): Set<string> {
  const ops = new Set<string>()
  for (const r of receipts) {
    if (!gone.has(r.memoryId)) continue
    for (const x of receipts) if (x === r || (r.group !== undefined && x.group === r.group)) ops.add(x.op)
  }
  return ops
}

/**
 * 补回版本回执对应的那一版在哪份副本（含已删）的历史里：回执作用域那份先找，找不到再找这个 id 在别的作用域里的各份
 * （之后换了作用域，原处又可能新建了同 id 的）。都没找到时，isGone 只在副本清单读全（completeCopiesOf）、至少有一份、
 * 每份都定位到了、历史都读全了且都没有那一版时为真：清单读不全、或一份副本都没有（没有历史可查），都不算确认没有。
 * 确认时某份里又找到了那一版（找的时候读不出、之后读得出了），照样返回它。
 */
async function recoveredTarget(receipt: RecoveredVersionReceipt, store: MemoryStore): Promise<{ target?: { found: LocatedRecord; versionId: string }; isGone: boolean }> {
  const search = async (found: LocatedRecord) => {
    const listing = await store.history.list(layerOf(found), receipt.memoryId)
    const version = listing.versions.find(v => v.writes.some(w => w.op === receipt.op))
    return { target: version === undefined ? undefined : { found, versionId: version.versionId }, isComplete: listing.isComplete }
  }
  const home = scopeOfLedger(receipt.scopeKey)
  const own = await store.locate(receipt.memoryId, home)
  const copies = own === undefined ? [] : [own]
  for (const scope of await store.copiesOf(receipt.memoryId)) {
    if (sameScope(scope, home)) continue
    const found = await store.locate(receipt.memoryId, scope)
    if (found !== undefined) copies.push(found)
  }
  for (const found of copies) {
    const { target } = await search(found)
    if (target !== undefined) return { target, isGone: false }
  }
  // 上面的枚举略过读不出的文件：确认已不在要按读全的副本清单，逐份定位、历史读全
  const scopes = (await store.completeCopiesOf([receipt.memoryId]))?.get(receipt.memoryId) ?? []
  if (scopes.length === 0) return { isGone: false }
  for (const scope of scopes) {
    const found = await store.locate(receipt.memoryId, scope)
    if (found === undefined) return { isGone: false }
    const { target, isComplete } = await search(found)
    if (target !== undefined) return { target, isGone: false }
    if (!isComplete) return { isGone: false }
  }
  return { isGone: true }
}

/** 删掉一个补回的历史版本（按写入清单里的 op 找）、再拿掉回执；没过跨项目门、或没找到那一版又确认不了它已不在时留着回执，返回 false。 */
async function undoRecoveredVersion(entryId: string, receipt: RecoveredVersionReceipt, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<boolean> {
  return deps.store.writeSection(async () => {
    const { target, isGone } = await recoveredTarget(receipt, deps.store)
    if (target === undefined) {
      if (!isGone) return false
      await deps.decisions.dropRecoveredVersion(entryId, receipt.op)
      return true
    }
    if (gateRecords([target.found.record], context, allow).rejected.length > 0) return false
    await deps.store.history.remove(layerOf(target.found), receipt.memoryId, target.versionId)
    await deps.decisions.dropRecoveredVersion(entryId, receipt.op)
    return true
  })
}

/**
 * 撤掉的回执里有记忆梦境发起的合并组（组号里编着结论身份）：记下这些结论，梦境以后不再提同样的合并。
 * 只在一组的回执全部撤成之后调用；同一个结论再记一次不多一条。记不下（侧表写不进）只记日志，撤销照样算成，那个结论以后可能再被提一次。
 */
async function noteUndoneMerges(receipts: readonly ChangeReceipt[], deps: UndoDeps): Promise<void> {
  if (deps.dreams === undefined) return
  const byScope = new Map<string, Set<string>>()
  for (const receipt of receipts) {
    const conclusion = receipt.group === undefined ? undefined : conclusionOfGroup(receipt.group)
    if (conclusion !== undefined) byScope.set(receipt.scopeKey, (byScope.get(receipt.scopeKey) ?? new Set()).add(conclusion))
  }
  const log = deps.log ?? console
  for (const [key, conclusions] of byScope) {
    try {
      await deps.dreams.noteUndoneMerges(scopeOfLedger(key), [...conclusions], deps.now?.() ?? Date.now())
    } catch (err) {
      log.warn(UNDONE_MERGE_UNNOTED, err)
    }
  }
}

/**
 * 按变更集应用的条目：按回执逆序逐个还原（只把那次改的字段改回去；期间别处只改了档位的照样能撤、档位留着，
 * 改了关联、前提、取代或上了锁的算动过，见 touched-rule.ts）。先整批推演一遍，有一条撤不了就整批不动；动手时每条在自己的写入段里再核对一次，中途被别处抢先改了就停在那里，撤掉的回执已拿掉、剩下的留着可再撤。
 */
async function revertChanges(entry: UndoableEntry, rule: UndoRule, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  // 中断留下的半个组先撤掉：它的几步本来就不该留着，撤完再按剩下的回执算
  if ((entry.openGroups?.length ?? 0) > 0) await settleOpenGroups(deps, { by: 'undo', own: entry.id })
  // 还有回执没补记上时抛错、什么都不动：按手里不全的回执撤完，条目一移走，剩下那几处改动就没有撤销入口了
  const receipts = await recordedReceiptsOf(deps, entry.id)
  // 上一次已经全部撤完、只差条目的去向：这次补上
  if (receipts.length === 0) return settleUndo(entry, rule, deps, [])
  const r = await revertReceipts(entry, receipts, allow, context, deps, undefined, () => reopenedMemberDeleted(entry, rule, deps))
  return Array.isArray(r) ? settleUndo(entry, rule, deps, r) : r
}

/** 按回执撤的各份：此刻的样子按副本（copyKey），改前快照里的按回执的 op（快照不在或只剩遮盖过的一份为 undefined）。 */
export interface ReceiptCopies { currents: Map<string, MemoryRecord | undefined>; befores: Map<string, MemoryRecord | undefined> }

/** 读这几条回执涉及的各份（不清扫快照）：现状按回执的作用域精确定位，改前取回执所指的快照。 */
export async function readReceiptCopies(
  receipts: readonly ChangeReceipt[], deps: { store: Pick<MemoryStore, 'get'>; snapshots: Pick<SnapshotStore, 'get'> },
): Promise<ReceiptCopies> {
  const currents = new Map<string, MemoryRecord | undefined>()
  const befores = new Map<string, MemoryRecord | undefined>()
  for (const receipt of receipts) {
    if (!currents.has(copyKey(receipt))) currents.set(copyKey(receipt), await locateCopy(deps.store, receipt.memoryId, scopeOfLedger(receipt.scopeKey)))
    const snapshot = receipt.snapshotId === undefined ? undefined : await deps.snapshots.get(receipt.snapshotId)
    befores.set(receipt.op, snapshot?.data.find(r => r.id === receipt.memoryId && r.redacted !== true))
  }
  return { currents, befores }
}

/**
 * 按回执撤（变更集、记忆梦境）的预检：过期优先、按整批判（同运行报告的口径：有一条的改前快照已不在，恢复了别的也撤不了，不让用户先去恢复）；
 * 再按回执逆序整批推演（firstRevertBlock，touched 是「动过」口径的关系和锁）。能撤为 undefined。回到待处理的条目另由调用方过 reopenedMemberDeleted。
 */
export function receiptsPrecheck(receipts: readonly ChangeReceipt[], read: ReceiptCopies, touched: UndoRevertCheck): UndoPrecheckBlock | undefined {
  const currentOf = (r: ChangeReceipt) => read.currents.get(copyKey(r))
  const expired = [...receipts].reverse().find(r => r.snapshotId !== undefined && read.befores.get(r.op) === undefined)
  if (expired !== undefined) return { memoryId: expired.memoryId, op: expired.op, reason: 'expired', current: currentOf(expired) }
  const blocked = firstRevertBlock(receipts, currentOf, r => read.befores.get(r.op), touched)
  if (blocked === undefined) return undefined
  const { block, receipt } = blocked
  const reason = block === 'expired' || block === 'deleted' || block === 'relation-changed' ? block : 'changed'
  return { memoryId: receipt.memoryId, op: receipt.op, reason, current: currentOf(receipt) }
}

/**
 * 按这几条回执逆序还原（见 revertChanges）。成了返回还原过的记忆 id，撤不了返回错误，带上挡住的那条回执（undoBlock）。
 * afterPrecheck：整批推演都过了、动手之前再判一次（回到待处理的条目看撤销目标之外的成员），挡住就原样返回它。
 * onUnitReverted：一个单位的回执全部还原了（还原已落盘、收尾出错的也算），交回这个单位的回执，按回执顺序：成组的整组一次，不成组的每条一次；
 * 在后面的回执动手之前、收尾出错往外抛之前调用。
 */
async function revertReceipts(
  entry: UndoableEntry, receipts: readonly ChangeReceipt[], allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps,
  onUnitReverted?: (unit: readonly ChangeReceipt[]) => Promise<void>,
  afterPrecheck?: () => Promise<UndoError | undefined>,
): Promise<string[] | UndoError> {
  await deps.snapshots.sweep(deps.now?.() ?? Date.now())
  const { currents, befores } = await readReceiptCopies(receipts, deps)
  const rejected = gateRecords([...currents.values()].filter(r => r !== undefined), context, allow).rejected
  if (rejected.length > 0) return crossWorkspace(rejected)
  // 「动过」口径的关系和锁只在撤销路径上判：推演时和动手时段内各判一次。条目此刻的全部回执在认领里读，只撤一项时据此认出同一次处理写的
  const touched = relationCheckAmong(await receiptsOfEntry(deps.decisions, entry.id), receipts)
  const blocked = receiptsPrecheck(receipts, { currents, befores }, touched)
  if (blocked !== undefined) {
    const { op, memoryId } = blocked
    if (blocked.reason === 'expired') return { ...notFound(`${entry.id} 改前的快照（可能已超过 ${retentionDays(deps.snapshots.retentionMs())} 天）`, 'expired'), undoBlock: { op: op!, memoryId, reason: 'expired' } }
    return precheckError(blocked)
  }
  const reopenBlock = await afterPrecheck?.()
  if (reopenBlock !== undefined) return reopenBlock
  // 前提按整批撤完后的样子算：每份记忆从它此刻的样子推到这批撤完，问一次；挡住时报这份记忆在这批里的最后一条回执
  const byCopy = new Map<string, ChangeReceipt[]>()
  for (const receipt of receipts) {
    const key = copyKey(receipt)
    byCopy.set(key, [...(byCopy.get(key) ?? []), receipt])
  }
  const afterAll = (own: readonly ChangeReceipt[], current: MemoryRecord) => revertedAll(own, current, r => befores.get(r.op))
  for (const own of byCopy.values()) {
    const current = currents.get(copyKey(own[0]!))!
    const premise = await premiseBlockOf(deps.store, current, afterAll(own, current))
    if (premise !== undefined) return premiseBlocked(premise, own.at(-1)!.op)
  }
  const restored: string[] = []
  const reverted = new Set<ChangeReceipt>()
  for (const receipt of [...receipts].reverse()) {
    // 段内只复核这份记忆的最后一条回执（逆序第一条）：拿段内读到的现状推到整批撤完
    const own = byCopy.get(copyKey(receipt))!
    const premiseCheck = own.at(-1) === receipt ? (current: MemoryRecord) => premiseBlockOf(deps.store, current, afterAll(own, current)) : undefined
    const r = await revertChange(entry.id, receipt, { undoCheck: touched, ...(premiseCheck !== undefined ? { premiseCheck } : {}) }, deps)
    if (r.kind !== 'reverted') {
      // 段内复核时撞上刚被软删的、刚被记成依据的：什么都还没写就照实说原因
      const blocked = restored.length > 0 ? changed(receipt.memoryId, 'kept-third-party')
        : r.block === 'premise' ? premiseBlocked(r.premise) : r.block === 'deleted' ? inRecentlyDeleted(receipt.memoryId) : changed(receipt.memoryId)
      return { ...blocked, undoBlock: { ...blocked.undoBlock!, op: receipt.op } }
    }
    reverted.add(receipt)
    const unit = receipt.group === undefined ? [receipt] : receipts.filter(other => other.group === receipt.group)
    if (onUnitReverted !== undefined && unit.every(other => reverted.has(other))) await onUnitReverted(unit)
    // 这一条已经还原、回执也拿掉了，只是收尾出了错：照实报出去，剩下的回执留着，修好后再撤
    if (r.error !== undefined) throw r.error
    if (!restored.includes(receipt.memoryId)) restored.push(receipt.memoryId)
  }
  return restored
}

/** 记忆已还原，条目状态没改成：照常算撤销做成（视图要跟着重写），结果里带上、日志记一行。 */
function noteUnrecorded(deps: UndoDeps, id: string): { isUnrecorded: true } {
  ;(deps.log ?? console).warn(`[plastic-memory] 撤销已还原记忆，待处理条目 ${id} 此刻读不出，状态没有更新`)
  return { isUnrecorded: true }
}

/** 撤后条目的去向：回到待处理、移出账本、标已撤销留到保留窗口结束。 */
async function settleUndo(entry: UndoableEntry, rule: UndoRule, deps: UndoDeps, restored: string[]): Promise<UndoResult> {
  let isRecorded = true
  if (rule.fate === 'remove') await deps.decisions.remove(entry.id)
  else if (rule.fate === 'mark-undone') isRecorded = await deps.decisions.markUndone(entry.id)
  else isRecorded = await deps.decisions.unsettle(entry.id)
  const { snapshotId, verdict, at } = entry.settled
  // 只删败方的融合没有保留方的改写回执。采纳纠错没有败方，内容时间已随回执还原。
  const loser = verdictLoser(entry, verdict)
  const isUnchangedMerge = verdict === 'plan-applied' && !entry.changes?.some(c => c.kind === 'edit')
  let kept: string | undefined
  if (verdict === 'keep-left') kept = entry.memoryIds[0]
  if (verdict === 'keep-right') kept = entry.memoryIds[1]
  if (loser !== undefined && (verdict === 'as-versions' || verdict === 'adopt' || isUnchangedMerge)) {
    kept = entry.memoryIds.find(id => id !== loser)
  }
  if (kept !== undefined) {
    const scopeKey = entry.workspaces?.[entry.memoryIds.indexOf(kept)]
    if (scopeKey !== undefined) await updateRuling(deps, { memoryId: kept, scopeKey }, at, 'undo')
  }
  return { kind: 'undone', decisionId: entry.id, restored, ...(snapshotId !== undefined ? { snapshotId } : {}), ...(isRecorded ? {} : noteUnrecorded(deps, entry.id)) }
}

/** 改前快照：先清一遍过了保留窗口的，过期的就当不在。 */
async function snapshotOf(entry: UndoableEntry, deps: UndoDeps): Promise<MemorySnapshot | undefined> {
  const { snapshotId } = entry.settled
  if (snapshotId === undefined) return undefined
  await deps.snapshots.sweep(deps.now?.() ?? Date.now())
  return deps.snapshots.get(snapshotId)
}

/**
 * 按快照恢复前的跨项目门：快照里的记录与它此刻的现状任一方落在其他项目，就按那个项目判定（写回快照里的位置）。
 * 现状按写回时的目标读（restoreLocationOf）。
 */
async function gateRestore(records: readonly SnapshotRecord[], at: Pick<RestoreOptions, 'target' | 'session'>, allow: boolean | undefined, context: GovernanceContext, store: MemoryStore) {
  const seen = await Promise.all(records.map(async (r) => {
    const current = await store.get(r.id, restoreLocationOf(r, at))
    return current !== undefined && !isVisible(current, context) ? current : r
  }))
  return gateRecords(seen, context, allow).rejected
}

/** 按指纹判的撤销的各目标：改前快照里的这几条（records），和每个目标的两份（copies：快照里的，和它此刻在快照里那个作用域的现状）。 */
export interface OwnWriteCopies { records: SnapshotRecord[]; copies: Map<string, TargetCopies> }

/** 读按指纹判的撤销的各目标（快照由调用方取，撤销路径先清扫再取）。快照不在时一项都没有。 */
export async function readOwnWriteCopies(rule: UndoRule, snapshot: MemorySnapshot | undefined, store: Pick<MemoryStore, 'get'>): Promise<OwnWriteCopies> {
  const records = snapshot?.data.filter(r => rule.targets.includes(r.id)) ?? []
  const copies = new Map<string, TargetCopies>()
  for (const id of rule.targets) {
    const before = records.find(r => r.id === id)
    copies.set(id, { before, current: before === undefined ? undefined : await locateCopy(store, id, scopeAt(before.workspacePath)) })
  }
  return { records, copies }
}

/**
 * 按指纹判的撤销（直接改与合并、整理所选的应用、模型改写与替代）的预检：主条不在快照里或快照缺项是 expired；
 * 主条（有回执的逐项）此刻不是那次写下的，挡在它；其余（合并删掉的那条）还在最近删除里的也比内容（软删进去的若是快照之后的版本，
 * 恢复会拿快照里的旧内容盖掉它），对不上算 changed。能撤为 undefined。
 */
export function ownWritesPrecheck(entry: UndoableEntry, rule: UndoRule, read: OwnWriteCopies): UndoPrecheckBlock | undefined {
  const { records, copies } = read
  const main = records.find(r => r.id === rule.targets[0])
  const state = undoStateOfAll(entry, copies)
  if (main === undefined || state === 'expired') return { memoryId: rule.targets[0]!, reason: 'expired', current: undefined }
  if (state !== 'undoable') {
    const id = rule.targets.find(t => undoStateOf(entry, copies.get(t)?.before, copies.get(t)?.current) !== 'undoable') ?? main.id
    return blockAt(id, copies.get(id)?.current, rule.receipts?.find(r => r.memoryId === id)?.expectedStatus ?? rule.expectedStatus)
  }
  const expected = expectedFingerprints(entry, records)
  for (const rec of records.filter(r => r.id !== main.id)) {
    const current = copies.get(rec.id)?.current
    if (current !== undefined && matchOwnWrite(current, expected.get(rec.id), rec) === undefined) return { memoryId: rec.id, reason: 'changed', current }
  }
  return undefined
}

/**
 * 按指纹判的种类（直接改与合并、整理所选的应用、模型改写与替代）：主条此刻仍是那次写下的，合并删掉的那条内容仍同快照
 * （在最近删除里或已恢复都行），才按改前快照恢复；整理所选的每一项都按回执比（删掉的那条单独恢复过也算对不上），一项不符整批不动，
 * 快照缺任一项就撤不了。不留半截：先写容易被争用的（合并、整理里删掉的：最近删除里能被恢复、恢复后能被改），再写其余的；
 * 写入那一刻各按锁内现状再核对一次，后一条被跳过时把已写的那几条写回预检时的样子——只在它仍是刚写回的那一版时写回，
 * 已被第三方改过就不写回，停在第三方的版本。结果只有三种：全成；全不动；停在第三方的版本。后两种都回 stale、条目留着。
 */
async function restoreOwnWrites(entry: UndoableEntry, rule: UndoRule, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  const snapshot = await snapshotOf(entry, deps)
  const { records, copies } = await readOwnWriteCopies(rule, snapshot, deps.store)
  const blocked = ownWritesPrecheck(entry, rule, { records, copies })
  if (snapshot === undefined || blocked?.reason === 'expired') return notFound(`${entry.id} 改前的快照（可能已超过 ${retentionDays(deps.snapshots.retentionMs())} 天）`, 'expired')
  // 先过跨项目门：放行一部分就恢复一部分，合并会只回来一半
  const rejected = await gateRestore(records, { target: 'exact' }, allow, context, deps.store)
  if (rejected.length > 0) return crossWorkspace(rejected)
  if (blocked !== undefined) return precheckError(blocked)
  const main = records.find(r => r.id === rule.targets[0])!
  const expected = expectedFingerprints(entry, records)
  const isByReceipt = rule.receipts !== undefined
  const others = records.filter(r => r.id !== main.id)
  const premise = await premiseGuard(deps.store, records.map(rec => [copies.get(rec.id)?.current, rec] as const))
  if (premise !== undefined) return premise
  const now = deps.now ?? Date.now
  // 写入那一刻锁内看到的现状：补偿退回它，而不是预检读到的那份（其间别处原样恢复、软删的不被冲掉）
  const seen = new Map<string, MemoryRecord | undefined>()
  const matchOf = (rec: SnapshotRecord, cur: MemoryRecord): OwnWriteMatch | undefined =>
    (rec === main || isByReceipt ? ownWriteMatchOf(entry, cur, rec) : matchOwnWrite(cur, expected.get(rec.id), rec))
  const isOwn = (rec: SnapshotRecord) => (cur: MemoryRecord | undefined) => {
    seen.set(rec.id, cur)
    // 定位不到的只在预检时就不在才写：预检之后被搬走、物理删除的不在原处重建
    if (cur === undefined) return !(rec === main || isByReceipt) && copies.get(rec.id)?.current === undefined
    return matchOf(rec, cur) !== undefined
  }
  // 实际写回的那一份：之后只改了不算动过的字段（档位）的，写回快照、这几个字段保留现状的
  const asWritten = (rec: SnapshotRecord, cur: MemoryRecord | undefined): SnapshotRecord =>
    (cur === undefined ? rec : writtenBack(rec, cur, matchOf(rec, cur)))
  // 整理所选：删掉的那几条先写（在最近删除里，最容易被单独恢复），再写改写的；其余按「合并删掉的在前、保留的在后」
  const isDeleted = (rec: SnapshotRecord) => rule.receipts?.find(r => r.memoryId === rec.id)?.expectedStatus === 'deleted'
  const order = isByReceipt ? [...records.filter(isDeleted), ...records.filter(r => !isDeleted(r))] : [...others, main]
  const written: SnapshotRecord[] = []
  let inFlight: SnapshotRecord | undefined
  let putVersionBack = async () => {}
  try {
    for (const rec of order) {
      inFlight = rec
      // 主条的历史版本和记忆文件在同一个写入段里动：别的写入插不进两步中间。前提在同一段里再核一次，预检之后才记下的依据也挡得住
      const r = await deps.store.writeSection(async () => {
        const premise = await premiseGuard(deps.store, [[await locateCopy(deps.store, rec.id, scopeAt(rec.workspacePath)), rec]])
        if (premise !== undefined) return premise
        if (rec === main) putVersionBack = await withdrawVersion(deps.store, rec, snapshot.id, deps.log)
        const restored = await deps.snapshots.restore(snapshot, [rec.id], deps.store, { target: 'exact', overwrite: isOwn(rec), asWritten, now })
        // 没恢复成，或收尾读不出快照、说不准恢复算不算数（isSettled 为假）：版本在同一段里放回去，别的写入看不到缺了它的那一刻
        if (rec === main && (restored.restored.length === 0 || restored.isSettled === false)) {
          await putVersionBack()
          putVersionBack = async () => {}
        }
        return restored
      })
      if ('kind' in r) {
        const { isAnyKept, unprocessed } = await withdraw(written, seen, deps.store)
        return withUnprocessed(isAnyKept ? changed(rec.id, 'kept-third-party') : r, unprocessed)
      }
      if (r.restored.length === 0) {
        const { isAnyKept, unprocessed } = await withdraw(written, seen, deps.store)
        const blocked = r.unreadable !== undefined && !isAnyKept ? unreadableTarget(rec.id) : changed(rec.id, r.redacted.length > 0 ? 'redacted' : isAnyKept ? 'kept-third-party' : 'changed')
        return withUnprocessed(blocked, unprocessed)
      }
      // 退回时按实际写下的那一份认「刚写回的那一版」
      written.push(asWritten(rec, seen.get(rec.id)))
      inFlight = undefined
    }
  } catch (err) {
    // 写盘出错同样不留半截：已写回的照样退回，再把错误抛出去。出错的那一项可能已写回、之后才抛（维护目录、写统计），
    // 一并交给 withdraw：它只退仍是刚写回那一版的，没写成的原样不动
    // 放回版本自己出错不盖掉原来的错
    await putVersionBack().catch(() => {})
    const { unprocessed } = await withdraw(inFlight === undefined ? written : [...written, asWritten(inFlight, seen.get(inFlight.id))], seen, deps.store)
    if (unprocessed.length > 0) (deps.log ?? console).warn(`[plastic-memory] 撤销没做成，退回写回的记忆时${leftoverSentences(unprocessed).join('；')}`)
    throw err
  }
  // 撤的是模型按对话写的：撤回来的内容算用户这一刻定的，梦境之后读到那段对话不会再改回去
  const isFromDialogue = kindOf(entry) === 'rewrite' || kindOf(entry) === 'supersede'
  for (const rec of isFromDialogue ? written : []) {
    const undone = seen.get(rec.id)
    if (undone?.content !== rec.content || undone.status !== rec.status) await updateRuling(deps, copyRefOf(rec), now(), 'keep')
  }
  return settleUndo(entry, rule, deps, entry.memoryIds.filter(id => written.some(r => r.id === id)))
}

/**
 * 把已写回的记录退回写入那一刻的样子（那时不在的删掉）。written 是实际写下的那一份（保留了现状档位的按换过档位的算），
 * 只退仍是刚写回那一版的：状态与内容指纹都对得上才算（召回统计不算内容）；对不上是第三方的版本，留着。
 * isAnyKept：有没有留下的；unprocessed：删掉的那几条没处理到的地方。
 */
async function withdraw(
  written: readonly SnapshotRecord[], seen: ReadonlyMap<string, MemoryRecord | undefined>, store: MemoryStore,
): Promise<{ isAnyKept: boolean; unprocessed: UnprocessedPlace[] }> {
  let isAnyKept = false
  const unprocessed: UnprocessedPlace[] = []
  let failure: unknown
  for (const rec of written) {
    const fingerprint = editFingerprint(rec)
    const isJustWritten = (cur: MemoryRecord | undefined) => cur !== undefined && cur.status === rec.status && editFingerprint(cur) === fingerprint
    const at = scopeAt(rec.workspacePath)
    const before = seen.get(rec.id)
    // 一项退回出错不中断其余：都退完再把第一个错误抛出去
    try {
      const isBack = before === undefined
        ? await store.hardDelete(rec, { at, unprocessed }, cur => !isJustWritten(cur))
        : (await store.put(before, at, cur => !isJustWritten(cur))) !== undefined
      if (!isBack) isAnyKept = true
    } catch (err) {
      failure ??= err
    }
  }
  if (failure !== undefined) throw failure
  return { isAnyKept, unprocessed }
}

/** 退回写回的记忆时有没处理到的地方：在错误里接着说清是哪里。 */
const withUnprocessed = (r: UndoError, unprocessed: readonly UnprocessedPlace[]): UndoError =>
  (unprocessed.length === 0 ? r : { ...r, message: [r.message, ...leftoverSentences(unprocessed)].join('。') })

/**
 * 撤销提升时全局那份还是不是提升写下的（撤销动手前、记忆详情打开时共用）：按「动过」口径比（之后只改了档位不算动过），
 * 对照改前快照里这条去掉提升时越界的关联和前提（settled.droppedLinks）的样子；快照恢复时它们随作用域一起回来。before 没有时对不上。
 */
function promotedMatchOf(entry: UndoableEntry, before: MemoryRecord | undefined, current: MemoryRecord): OwnWriteMatch | undefined {
  if (before === undefined) return undefined
  const dropped = entry.settled.droppedLinks
  return matchOwnWrite(current, editFingerprint(dropped === undefined ? before : withoutLinks(before, dropped)), before)
}

/**
 * 删一方的裁决恢复败方、提升为全局恢复原位，两边都留的只去掉结清。不比指纹，按快照恢复时的冲突判：现状与快照不同就跳过、回 stale。
 * 败方回到它自己的作用域；提升按原位提示写回，顺带清掉全局那一份。
 */
async function restoreVerdict(entry: UndoableEntry, rule: UndoRule, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  const { targets } = rule
  const isPromote = entry.settled.verdict === 'promoted'
  const snapshot = targets.length > 0 ? await snapshotOf(entry, deps) : undefined
  const records = snapshot?.data.filter(r => targets.includes(r.id)) ?? []
  // 过期与否按撤销规则 undoStateOf 判：快照里没有可恢复的那份就撤不了
  if (undoStateOf(entry, records[0], undefined) === 'expired') {
    return notFound(entry.settled.snapshotId === undefined
      ? '可恢复的快照（裁决时败方已不在用，没有拍快照）'
      : snapshot === undefined
        ? `快照 ${entry.settled.snapshotId}（可能已超过 ${retentionDays(deps.snapshots.retentionMs())} 天保留窗口）`
        : `快照 ${entry.settled.snapshotId} 里的这条记忆（已被彻底删除）`, 'expired')
  }
  const reopenBlock = await reopenedMemberDeleted(entry, rule, deps)
  if (reopenBlock !== undefined) return reopenBlock
  // 撤销提升不带会话：写回原项目要连带清掉全局那份，只有会话视角的目标会清
  const target = isPromote ? 'hint' : 'exact'
  const rejected = await gateRestore(records, { target }, allow, context, deps.store)
  if (rejected.length > 0) return crossWorkspace(rejected)
  // 撤销提升只搬全局那一份，且它得仍在用、内容同快照：之后又搬走、删掉、改过的不动。按提示定位恢复时比的可能是
  // 原项目里同 id 的另一份，顺带清掉的却是全局这份，所以全局这份在这里先比
  const promotedMatch = (cur: MemoryRecord) => promotedMatchOf(entry, records.find(r => r.id === cur.id), cur)
  if (isPromote) {
    const blocked = promotePrecheck(entry, rule, { records, globals: await readPromotedCopies(rule, deps.store) })
    if (blocked !== undefined) return precheckError(blocked)
  }
  // 恢复前各条此刻的样子：撤销提升是全局那份，其余是快照里那个作用域的
  const nowOf = (rec: SnapshotRecord) => locateCopy(deps.store, rec.id, isPromote ? GLOBAL : scopeAt(rec.workspacePath))
  const premiseOf = async () => premiseGuard(deps.store, await Promise.all(records.map(async rec => [await nowOf(rec), rec] as const)))
  const premise = await premiseOf()
  if (premise !== undefined) return premise
  let restored: string[] = []
  const stillOutside: Array<{ id: string } & DroppedLinks> = []
  if (snapshot !== undefined) {
    // 撤销提升：上面的核对在锁外，写回那一刻再按锁内现状核一次，核对之后才被删掉、改过的不复活
    const overwrite = isPromote
      ? (cur: MemoryRecord | undefined) => cur?.status === 'active' && promotedMatch(cur) !== undefined
      : false
    // 提升之后只改了不算动过的字段（档位）的：写回原位、这几个字段保留现状的
    const asWritten = isPromote ? (rec: SnapshotRecord, cur: MemoryRecord) => writtenBack(rec, cur, promotedMatch(cur)) : undefined
    const r = await deps.store.writeSection(async () => {
      // 前提在写回的同一段里再核一次：预检之后才记下的依据也挡得住
      const premise = await premiseOf()
      if (premise !== undefined) return premise
      // 撤销提升：快照里的关联和前提随作用域回到原项目，按原项目重验一次。期间被指向的记忆搬去了别的项目，这条就够不着了，去掉并列出
      const back = isPromote ? { ...snapshot, data: await Promise.all(snapshot.data.map(async (rec) => {
        const home = targets.includes(rec.id) ? scopeOfMemory(rec) : undefined
        if (home === undefined) return rec
        const outside = await linksOutside(deps.store, rec, home)
        if (!hasDropped(outside)) return rec
        stillOutside.push({ id: rec.id, ...outside })
        return withoutLinks(rec, outside)
      })) } : snapshot
      return deps.snapshots.restore(back, targets, deps.store, { target, overwrite, ...(asWritten !== undefined ? { asWritten } : {}), now: deps.now ?? Date.now })
    })
    if ('kind' in r) return r
    if (r.unreadable !== undefined) return unreadableTarget(r.unreadable[0]!)
    if (r.skipped.length > 0) return changed(r.skipped[0]!, r.redacted.length > 0 ? 'redacted' : 'changed')
    restored = r.restored
  }
  const result = await settleUndo(entry, rule, deps, restored)
  return result.kind === 'undone' && stillOutside.length > 0 ? { ...result, droppedLinks: stillOutside } : result
}

/** 撤销提升的各目标：改前快照里的这几条（records），和每个目标此刻在全局的那一份（globals）。 */
export interface PromotedCopies { records: SnapshotRecord[]; globals: Map<string, MemoryRecord | undefined> }

/** 读每个目标此刻在全局的那一份（快照里的由调用方取，撤销路径先清扫再取）。 */
export async function readPromotedCopies(rule: UndoRule, store: Pick<MemoryStore, 'get'>): Promise<Map<string, MemoryRecord | undefined>> {
  const globals = new Map<string, MemoryRecord | undefined>()
  for (const id of rule.targets) globals.set(id, await locateCopy(store, id, GLOBAL))
  return globals
}

/**
 * 撤销提升的预检：快照里没有可恢复的那份是 expired（同 undoStateOf）；全局那份得仍在用、还是提升写下的（promotedMatchOf），
 * 不然挡在它。能撤为 undefined。回到待处理的成员在不在最近删除里另由调用方过 reopenedMemberDeleted（撤销路径在过期之后、这一步之前）。
 */
export function promotePrecheck(entry: UndoableEntry, rule: UndoRule, read: PromotedCopies): UndoPrecheckBlock | undefined {
  if (undoStateOf(entry, read.records[0], undefined) === 'expired') return { memoryId: rule.targets[0]!, reason: 'expired', current: undefined }
  for (const id of rule.targets) {
    const promoted = read.globals.get(id)
    if (promoted?.status !== 'active' || promotedMatchOf(entry, read.records.find(r => r.id === id), promoted) === undefined) return blockAt(id, promoted)
  }
  return undefined
}

/**
 * 撤销移到项目的预检：项目那份此刻还是移过去时的（undoStateOf，before 是改前快照里的，过期了没有也照判），不然挡在它。
 * 全局又有了同一条（target-taken）不在预检里，点下时判。能撤为 undefined。
 */
export function relocatePrecheck(entry: UndoableEntry, read: { before: MemoryRecord | undefined; current: MemoryRecord | undefined }): UndoPrecheckBlock | undefined {
  return undoStateOf(entry, read.before, read.current) === 'undoable' ? undefined : blockAt(entry.memoryIds[0] ?? '', read.current)
}

/** 撤销移到项目时项目里的那一份（账本没记项目时没有）。 */
export const movedCopyOf = (entry: UndoableEntry, store: Pick<MemoryStore, 'get'>) => {
  const workspacePath = entry.workspaces?.[0]
  return workspacePath === undefined ? Promise.resolve(undefined) : locateCopy(store, entry.memoryIds[0] ?? '', { kind: 'workspace', workspacePath })
}

/**
 * 撤销一次只挂关联、前提的保存：按增量撤，它加的 id 现在还在的去掉，期间别处追加的、改的别的字段都留着，修改时间不动。
 * 记忆不在用了（期间被软删、取代）或换了作用域的不撤；它加的一个都不在了（已被别处去掉）回 stale。都什么都不动。
 * 去掉链接的写入带一步「回执标成已撤销」：写完断掉的，下次进写入段补上；进段后回执已结清（上一次其实撤成了）就不再动文件。
 */
async function unlink(entry: UndoableEntry, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  const memoryId = entry.memoryIds[0] ?? ''
  const label = entry.workspaces?.[0]
  const added = entry.links
  if (label === undefined || added === undefined) return notFound(entry.id, 'no-entry')
  const scope = scopeOfLedger(label)
  const current = await locateCopy(deps.store, memoryId, scope)
  const { rejected } = gateRecords(current === undefined ? [] : [current], context, allow)
  if (rejected.length > 0) return crossWorkspace(rejected)
  const stillThere = (r: MemoryRecord) => (r.related ?? []).some(id => added.related.includes(id)) || (r.premises ?? []).some(p => added.premises.includes(p.id))
  if (!deps.store.hasStep(LINK_UNDONE_STEP)) deps.store.registerSteps(ledgerSteps(deps.decisions))
  const outcome = await deps.store.writeSection(async (): Promise<'removed' | 'changed' | 'already-undone' | 'unrecorded'> => {
    // 进写入段时补做过被打断的撤销：回执已经结清，说明上一次去掉链接那步其实做成了
    const fresh = (await deps.decisions.listSettled()).find(d => d.id === entry.id)
    if (fresh?.settled?.isUndone === true) return 'already-undone'
    const op = newWriteOp({ steps: [linkUndoneStep(entry.id)] })
    try {
      const written = await deps.store.update({ id: memoryId }, (cur) => {
        // 锁内按磁盘上的现状再判一次；不撤就抛出、不写（同 updateIfLive）
        if (cur.status !== 'active' || !stillThere(cur)) throw new RecordNotFoundError(cur.id)
        return withoutLinks(cur, added)
      }, scope, op)
      await deps.store.finishOp(op, written)
      return 'removed'
    } catch (err) {
      if (err instanceof LinkUndoUnrecorded) return 'unrecorded'
      if (!(err instanceof RecordNotFoundError)) throw err
      return 'changed'
    }
  })
  if (outcome === 'already-undone') return notFound(`${entry.id}（已撤销）`, 'undone')
  if (outcome === 'changed') return blockedOn(memoryId, current)
  // 回执已由写入提交后的那一步结清，这里不再结第二次
  const { snapshotId } = entry.settled
  return { kind: 'undone', decisionId: entry.id, restored: [memoryId], ...(snapshotId !== undefined ? { snapshotId } : {}), ...(outcome === 'unrecorded' ? noteUnrecorded(deps, entry.id) : {}) }
}

/**
 * 撤销移到项目：项目里那份此刻还是移过去时的内容，才把它搬回全局。一次搬家，全局那份回来的同时项目里那份就不在了，
 * 不会只做成一半；之后被改过、删掉、搬走的回 stale，全局又有了这个 id 的回 target-taken，
 * 全局的目录读不出、看不出有没有的回 failed，都什么都不动。
 */
async function relocate(entry: UndoableEntry, rule: UndoRule, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  const memoryId = entry.memoryIds[0] ?? ''
  const workspacePath = entry.workspaces?.[0]
  const current = await movedCopyOf(entry, deps.store)
  const { rejected } = gateRecords(current === undefined ? [] : [current], context, allow)
  if (rejected.length > 0) return crossWorkspace(rejected)
  // 改前快照：判动过时换回它的档位（之后只改了档位不算动过），移过去时去掉的关联和前提也从它放回去（快照过期了就放不回，照原样搬回）
  const before = (await snapshotOf(entry, deps))?.data.find(r => r.id === memoryId)
  const blocked = relocatePrecheck(entry, { before, current })
  if (blocked !== undefined) return precheckError(blocked)
  const target = await targetStateOf(deps.store, memoryId, GLOBAL)
  if (target === 'taken') return error('target-taken', `全局已有记忆 ${memoryId}，搬回去会盖掉它，未做任何改动`)
  if (target === 'unlisted') return error('failed', `全局记忆的目录读不出，看不出那里有没有记忆 ${memoryId}，未做任何改动`)
  let isMoved = false
  let dropped: DroppedLinks = { related: [], premises: [] }
  const droppedAtMove = entry.settled.droppedLinks
  const withBack = (r: MemoryRecord): MemoryRecord => (before !== undefined && droppedAtMove !== undefined ? restoreLinks(r, before, droppedAtMove) : r)
  try {
    // 搬回全局前在写入段里按全局重验关联和前提（含放回来的）：越界的（指向项目记忆的）去掉
    await deps.store.writeSection(async () => {
      dropped = await linksOutside(deps.store, withBack(current!), GLOBAL)
      await deps.store.update(current!, (cur) => {
        // 锁内按磁盘上的现状再核对一次
        isMoved = isStillOwnWrite(entry, cur, before)
        if (!isMoved) return cur
        const { workspacePath: _workspacePath, ...rest } = withoutLinks(withBack(cur), dropped)
        return { ...rest, scope: 'global' }
      }, scopeAt(workspacePath))
    })
  } catch (err) {
    if (!(err instanceof RecordNotFoundError)) throw err
  }
  if (!isMoved) return changed(memoryId)
  const result = await settleUndo(entry, rule, deps, [memoryId])
  return result.kind === 'undone' && hasDropped(dropped) ? { ...result, droppedLinks: [{ id: memoryId, ...dropped }] } : result
}

/**
 * 撤销「留在本项目」：清掉候选标记时没拍快照，把标记放回去，否则条目回到待处理也找不到候选。只认留下的那一层：
 * 不带层定位会挑到别层同 id 的副本，写回时还会清掉其余副本。之后被删掉、搬走的回 stale。
 */
async function reflag(entry: UndoableEntry, rule: UndoRule, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps): Promise<UndoResult> {
  const memoryId = entry.memoryIds[0] ?? ''
  const workspacePath = entry.workspaces?.[0] ?? context.workspacePath
  const rec = workspacePath === undefined ? undefined : await locateCopy(deps.store, memoryId, { kind: 'workspace', workspacePath })
  const { rejected } = gateRecords(rec === undefined ? [] : [rec], context, allow)
  if (rejected.length > 0) return crossWorkspace(rejected)
  // 同 keep-local：不是内容编辑，updatedAt 不动
  if (rec?.status !== 'active' || !(await deps.store.updateIfLive(rec, r => ({ ...r, globalCandidate: true }), scopeAt(workspacePath)))) return blockedOn(memoryId, rec)
  // 留下时顺带写的放错层忽略：忽略表里还是那一条才删，用户之前自己忽略的、之后重新忽略的都不碰
  const ignored = entry.settled.misplacedIgnore
  if (ignored !== undefined) await deps.ignores.unignoreIfSame('misplaced', [memoryId], { ignoredAt: ignored.ignoredAt, fingerprints: [ignored.fingerprint] })
  return settleUndo(entry, rule, deps, [memoryId])
}

/**
 * 融合时并入删掉的那条从最近删除恢复：只恢复这一条，保留方的融合稿不退回；这次融合不能再整条撤销，条目清掉，
 * 两条仍然矛盾的下次体检重新报。认领条目后重读，期间被撤销、彻底删除过的不再动手；只写回此刻仍在最近删除里的那份。
 */
async function restoreMergedLoser(
  seen: { decisionId: string; at: number; memoryId: string }, snapshot: MemorySnapshot, allow: boolean | undefined, context: GovernanceContext, deps: UndoDeps,
): Promise<RestoreDeletedResult> {
  const { decisionId, at, memoryId } = seen
  const claimed = await deps.decisions.withClaim(decisionId, async (): Promise<RestoreDeletedResult> => {
    const current = (await deps.decisions.listSettled()).find(d => d.id === decisionId)
    if (current?.settled?.at !== at || current.settled.verdict !== 'plan-applied' || verdictLoser(current, 'plan-applied') !== memoryId) {
      return notFound(decisionId, 'no-entry')
    }
    const rejected = await gateRestore(snapshot.data.filter(r => r.id === memoryId), { target: 'exact' }, allow, context, deps.store)
    if (rejected.length > 0) return crossWorkspace(rejected)
    const r = await deps.snapshots.restore(snapshot, [memoryId], deps.store, { target: 'exact', overwrite: cur => cur?.status === 'deleted', now: deps.now ?? Date.now })
    if (r.unreadable !== undefined) return unreadableTarget(memoryId)
    if (r.restored.length === 0) return changed(memoryId, r.redacted.length > 0 ? 'redacted' : 'changed')
    await deps.decisions.remove(decisionId)
    return { kind: 'restored', restored: r.restored, snapshotId: snapshot.id }
  })
  return claimed.isClaimed ? claimed.value : error('claimed', `待处理发现 ${decisionId} 正在被另一次操作处理，未做任何改动`)
}

/**
 * 最近删除里的一条恢复。被裁决删掉的、裁决条目的快照覆盖着它：效果等于撤销那次裁决（转 executeUndo，冲突回到待处理、沿用原条目），
 * 认领后重读，期间被撤销或重新裁决过的不再按旧裁决动手；融合时并入删掉的只恢复它自己（见 restoreMergedLoser）。其余按最近一份含它的快照恢复；没有快照覆盖的
 * （不经插件删除的归档文件，或快照里只剩脱敏副本）恢复归档文件本身。带了作用域时裁决条目与快照都得覆盖那一份，同 id 别的副本的快照不拿来恢复它。
 */
export async function restoreDeleted(
  args: { memoryId: string; scope?: Scope; allowCrossWorkspace?: boolean }, context: GovernanceContext, deps: UndoDeps,
): Promise<RestoreDeletedResult> {
  const { memoryId, scope } = args
  const notRestored = (message: string): RestoreDeletedResult => ({ kind: 'error', code: 'failed', message })
  const found = await locateCopyChecked(deps.store, memoryId, scope ?? { workspacePath: context.workspacePath })
  const rec = found.value
  const unreadable = unreadableForRestore(memoryId, found)
  if (rec?.status !== 'deleted') return rec === undefined && unreadable !== undefined ? notRestored(unreadable) : notFound(memoryId, 'no-entry')
  const now = deps.now ?? Date.now
  await deps.snapshots.sweep(now())
  const snapshots = await deps.snapshots.list()
  const isCovered = (r: SnapshotRecord) => r.id === memoryId && (scope === undefined || isCopyOf(r, scope))
  const covers = (s: MemorySnapshot | undefined) => s?.data.some(r => isCovered(r) && r.redacted !== true) === true
  const entry = (await deps.decisions.listSettled())
    .filter(d => verdictLoser(d, d.settled!.verdict) === memoryId && covers(snapshots.find(s => s.id === snapshotIdFor(d, memoryId)))).at(-1)
  // 裁决的另一方（胜方）也在最近删除里：撤销那次裁决会挂出一张成员在最近删除里的卡（撤销本身也被挡住），只恢复这一条
  const undoable = entry === undefined ? undefined : asUndoable(entry)
  if (entry !== undefined && (await reopenedMemberDeleted(undoable!, undoRuleOf(undoable!), deps)) === undefined) {
    const at = entry.settled!.at
    if (entry.settled!.verdict === 'plan-applied') {
      return restoreMergedLoser({ decisionId: entry.id, at, memoryId }, snapshots.find(s => s.id === snapshotIdFor(entry, memoryId))!, args.allowCrossWorkspace, context, deps)
    }
    const r = await claimAndUndo({ decisionId: entry.id, allowCrossWorkspace: args.allowCrossWorkspace }, context, deps,
      current => current.settled.at === at && verdictLoser(current, current.settled.verdict) === memoryId)
    if (r.kind === 'error') return r
    return { kind: 'restored', restored: r.restored, decisionId: r.decisionId, ...(r.snapshotId !== undefined ? { snapshotId: r.snapshotId } : {}) }
  }
  const snapshot = snapshots.find(covers)
  if (snapshot === undefined) {
    const { rejected } = gateRecords([rec], context, args.allowCrossWorkspace)
    if (rejected.length > 0) return crossWorkspace(rejected)
    // 在用目录里另有它读不出的一份：搬回去会多出第二份
    if (unreadable !== undefined) return notRestored(unreadable)
    const unread: UnreadPlace[] = []
    if (!(await deps.store.restoreArchived(rec, { at: scope ?? writeTargetOf(rec, sessionScopeOf(context)), now: now(), unread }))) {
      return unread.length > 0 ? notRestored(restoreBlocked(memoryId)) : notFound(memoryId, 'no-entry')
    }
    return { kind: 'restored', restored: [memoryId] }
  }
  const at: Pick<RestoreOptions, 'target' | 'session'> = scope !== undefined ? { target: 'exact' } : { target: 'hint', session: sessionScopeOf(context) }
  const rejected = await gateRestore(snapshot.data.filter(r => r.id === memoryId), at, args.allowCrossWorkspace, context, deps.store)
  if (rejected.length > 0) return crossWorkspace(rejected)
  const r = await deps.snapshots.restore(snapshot, [memoryId], deps.store, { ...at, overwrite: false, now })
  if (r.skipped.length > 0) {
    if (r.unreadable !== undefined) return notRestored(restoreBlocked(memoryId))
    return notRestored(`记忆 ${memoryId} ${r.redacted.length > 0 ? '含密钥已物理删除，快照里只剩脱敏副本' : '快照后被修改过'}，没有恢复`)
  }
  return { kind: 'restored', restored: r.restored, snapshotId: snapshot.id }
}

export { withdrawVersion }
