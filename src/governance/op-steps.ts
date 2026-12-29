import type { MemoryLogger } from '../store.ts'
import type { OpStep, OpStepHandler } from '../storage/table.ts'
import { ledgerLabel, scopeOfMemory } from '../scope.ts'
import { genId, type IndexReceipt, type LinkIds, type PendingDecision } from './schema.ts'
import { isScopeLabel, type PendingDecisionsStore } from './decisions.ts'
import { receiptOf, type ChangeOpKind, type ReceiptField } from './changeset.ts'
import type { DreamsStore } from './dreams-records.ts'
import type { ReviewConclusion } from './session-review.ts'

/**
 * 记忆文件写成之后要补的账：正常写完和中断后补做走同一个处理器（见 MemoryTable.registerStep）。
 * 步骤里只有 id、时刻和出处，记忆的名字和指纹到做的时候从写下的那条取。
 */

/** 模型改写、替代：记一条已结清的条目（撤销入口）。条目 id 写入前就定好，补做重来不会多记一条。 */
export const MODEL_CHANGE_STEP = 'ledger-model-change'

/** 整理索引：一个索引操作提交之后，确认它在那次整理的条目上的回执（回执动手前已记下）。步骤里只有条目 id。 */
export const INDEX_RECEIPT_STEP = 'ledger-index-receipt'
/** 整理索引的撤销：一个操作撤掉之后，把它的回执从条目里拿掉。 */
export const INDEX_RECEIPT_UNDONE_STEP = 'ledger-index-receipt-undone'

interface IndexReceiptStep extends OpStep { kind: typeof INDEX_RECEIPT_STEP; entryId: string }
interface IndexReceiptUndoneStep extends OpStep { kind: typeof INDEX_RECEIPT_UNDONE_STEP; entryId: string; receiptOp: string }

export function indexReceiptStep(entryId: string): IndexReceiptStep {
  return { kind: INDEX_RECEIPT_STEP, entryId }
}

/** 一个索引操作的回执没记上（那次整理的条目读不出、已不在、写不进去）。没有回执就撤不回来，这个操作不做，索引没动。 */
export class IndexReceiptUnrecorded extends Error {
  constructor(entryId: string, cause?: unknown) {
    super(`整理记录 ${entryId} 记不下这一步的撤销回执，主题索引没有接着改`, { cause })
    this.name = 'IndexReceiptUnrecorded'
  }
}

/** 一个索引操作写第一个文件之前记下它的回执（带撤销要用的改前数据），交回提交之后确认它的步骤。没记上抛 IndexReceiptUnrecorded。 */
export async function recordIndexReceipt(decisions: Pick<PendingDecisionsStore, 'appendIndexReceipt'>, entryId: string, receipt: Pick<IndexReceipt, 'op' | 'plan'>): Promise<IndexReceiptStep[]> {
  let isRecorded: boolean
  try {
    isRecorded = await decisions.appendIndexReceipt(entryId, receipt)
  } catch (error) {
    throw new IndexReceiptUnrecorded(entryId, error)
  }
  if (!isRecorded) throw new IndexReceiptUnrecorded(entryId)
  return [indexReceiptStep(entryId)]
}

export function indexReceiptUndoneStep(entryId: string, receiptOp: string): IndexReceiptUndoneStep {
  return { kind: INDEX_RECEIPT_UNDONE_STEP, entryId, receiptOp }
}

/** 只挂关联、前提的保存：记一条已结清的回执（撤销入口），带这次新加的 id。条目 id 写入前就定好，补做重来不会多记一条。 */
export const LINK_CHANGE_STEP = 'ledger-link-change'

type Origin = NonNullable<PendingDecision['origin']>

interface LinkChangeStep extends OpStep {
  kind: typeof LINK_CHANGE_STEP
  entryId: string
  added: LinkIds
  at: number
  origin: Origin
}

export function linkChangeStep(input: { added: LinkIds; at: number; origin: Origin }): LinkChangeStep {
  return { kind: LINK_CHANGE_STEP, entryId: genId('pd'), ...input }
}

/**
 * 撤销只挂关联的那次保存：去掉链接的那次写入提交之后，把回执标成已撤销。和写文件记在同一个操作里，中途断掉下次进写入段补上，
 * 重试的撤销看到回执已结清就不再动文件（不然会把之后重新挂上的同一个 id 也去掉）。
 */
export const LINK_UNDONE_STEP = 'ledger-link-undone'

/** 关联已去掉，条目没标成已撤销。抛出后操作日志保留这一步，供下次补做。 */
export class LinkUndoUnrecorded extends Error {}

interface LinkUndoneStep extends OpStep { kind: typeof LINK_UNDONE_STEP; entryId: string }

export function linkUndoneStep(entryId: string): LinkUndoneStep {
  return { kind: LINK_UNDONE_STEP, entryId }
}

/**
 * 变更集的一个操作提交之后记回执。步骤里只有 id、字段名和关联 id，写下的值的摘要到做的时候按写下的那条算。
 * 文件已不是这次写下的原样（提交之后、补做之前又被改过）就不记：按它算摘要会让撤销把别人的改动当成自己的。
 */
export const CHANGE_RECEIPT_STEP = 'ledger-change-receipt'
/** 变更集一个操作的撤销：还原写成之后，把它的回执从条目里拿掉。 */
export const CHANGE_UNDONE_STEP = 'ledger-change-undone'

interface ChangeReceiptStep extends OpStep {
  kind: typeof CHANGE_RECEIPT_STEP
  entryId: string
  opId: string
  opKind: ChangeOpKind
  fields: ReceiptField[]
  snapshotId?: string
  links?: { added: LinkIds; removed: LinkIds }
  group?: string
  /** 只有组里的最后一步带：前几步写成的那几次写入的操作 id。它们的回执都在，记这条回执的同一次写入里去掉组的「没做完」标记。 */
  groupOps?: string[]
}
interface ChangeUndoneStep extends OpStep { kind: typeof CHANGE_UNDONE_STEP; entryId: string; receiptOp: string }

export function changeReceiptStep(input: { entryId: string; opId: string; opKind: ChangeOpKind; fields: ReceiptField[]; snapshotId?: string; links?: { added: LinkIds; removed: LinkIds }; group?: string; groupOps?: string[] }): ChangeReceiptStep {
  return { kind: CHANGE_RECEIPT_STEP, ...input }
}

export function changeUndoneStep(entryId: string, receiptOp: string): ChangeUndoneStep {
  return { kind: CHANGE_UNDONE_STEP, entryId, receiptOp }
}

/**
 * 记忆梦境直接处理掉一对矛盾之后清账：这一对的发现条目（仍未结清才删），状态变化时另清成员里有旧的一方的其他未决发现
 * （见 PendingDecisionsStore.dropResolvedFinding）。挂在那一组唯一的那个操作上，排在回执步骤后面，和回执同一个操作日志行：
 * 写成之后、清账之前进程退出，下次进写入段补做。只在文件还是这次写下的原样（isIntact）时清，
 * 之后又被改过的不清。清账出错时这一步抛错，这一组按出错撤回；撤回之前进写入段的补做可能已经把账清了，这时记忆回到原样、
 * 发现不在了，下次体检会再报这一对。只保证不留「旧的已并掉、发现还挂着」，不保证撤回后发现还在。
 * olderScope 是旧的一方所在作用域的账本标签，只清成员里有这一份副本的条目；旧进程写的日志行没有它（或它不是还原得出作用域的标签），
 * 只清 entryId 那一条，不扩大删除。
 */
export const RESOLVED_FINDING_STEP = 'ledger-resolved-finding'

interface ResolvedFindingStep extends OpStep { kind: typeof RESOLVED_FINDING_STEP; entryId: string; olderId?: string; olderScope?: string }

export function resolvedFindingStep(input: { entryId: string; olderId?: string; olderScope?: string }): ResolvedFindingStep {
  return {
    kind: RESOLVED_FINDING_STEP, entryId: input.entryId,
    ...(input.olderId !== undefined ? { olderId: input.olderId } : {}), ...(input.olderScope !== undefined ? { olderScope: input.olderScope } : {}),
  }
}

interface ModelChangeStep extends OpStep {
  kind: typeof MODEL_CHANGE_STEP
  change: 'rewrite' | 'supersede'
  entryId: string
  snapshotId: string
  at: number
  origin: Origin
}

export function modelChangeStep(input: { change: 'rewrite' | 'supersede'; snapshotId: string; at: number; origin: Origin }): ModelChangeStep {
  return { kind: MODEL_CHANGE_STEP, entryId: genId('pd'), ...input }
}

/**
 * 回看补记自动写下一条之后记结论身份（committed）：挂在那次新建或补证的操作上，排在回执步骤后面，同一个操作日志行。
 * 写成之后、记身份之前进程退出，下次进写入段补做（别的进程也补得上，处理器在接线层启动时登记），重跑不会再写一遍同一个结论。
 * 结论的完整正文在写之前已先存进侧表（staged），这一步按键把它改成 committed。
 */
export const REVIEW_CONCLUSION_STEP = 'review-conclusion'
/** 回看补记交给用户的稿采纳了：采纳写成之后，把稿的状态改成 adopted（同一个操作日志行，崩溃后补做，不会重复采纳）。 */
export const REVIEW_DRAFT_ADOPTED_STEP = 'review-draft-adopted'

/** 交给用户的下钻细化稿采纳了：采纳写成之后，把稿的状态改成 adopted（同一个操作日志行，崩溃后补做，不会重复采纳）。 */
export const DRILL_PROPOSAL_ADOPTED_STEP = 'drill-proposal-adopted'

/** 步骤里不放记忆的文字（同别的步骤）：结论的归一正文在侧表里先存下的那条（staged）上，按键引用。 */
interface ReviewConclusionStep extends OpStep { kind: typeof REVIEW_CONCLUSION_STEP; scopeKey: string; sessionId: string; conclusion: Omit<ReviewConclusion, 'text' | 'memoryId'> }
interface ReviewDraftAdoptedStep extends OpStep { kind: typeof REVIEW_DRAFT_ADOPTED_STEP; entryId: string; itemId: string }
interface DrillProposalAdoptedStep extends OpStep { kind: typeof DRILL_PROPOSAL_ADOPTED_STEP; entryId: string; proposalId: string }

export function reviewConclusionStep(input: { scopeKey: string; sessionId: string; conclusion: ReviewConclusion }): ReviewConclusionStep {
  const { text: _text, memoryId: _memoryId, ...conclusion } = input.conclusion
  return { kind: REVIEW_CONCLUSION_STEP, scopeKey: input.scopeKey, sessionId: input.sessionId, conclusion }
}

export function reviewDraftAdoptedStep(input: { entryId: string; itemId: string }): ReviewDraftAdoptedStep {
  return { kind: REVIEW_DRAFT_ADOPTED_STEP, ...input }
}

export function drillProposalAdoptedStep(input: { entryId: string; proposalId: string }): DrillProposalAdoptedStep {
  return { kind: DRILL_PROPOSAL_ADOPTED_STEP, ...input }
}

/**
 * 回看补记的提交后步骤。结论身份在文件已不是这次写下的原样（之后被改过）时照样记：身份只用来不重复写，和撤销入口无关。
 * 归一正文用写之前先存下的结论原文（见 DreamsStore.commitReviewConclusion），补证时也不取目标的正文；文件已不在时不记记忆 id。
 * 稿的采纳记这次写入的操作 id（回执按它认）和写下的那条；文件已不在时不记（稿留在 open，可以重新采纳）。下钻细化稿的采纳同样只记操作 id。
 */
export function reviewSteps(dreams: Pick<DreamsStore, 'commitReviewConclusion'>, decisions: Pick<PendingDecisionsStore, 'markReviewDraftAdopted' | 'markDrillProposalAdopted'>): Record<string, OpStepHandler> {
  return {
    [REVIEW_CONCLUSION_STEP]: async (raw, { record }) => {
      const step = raw as ReviewConclusionStep
      await dreams.commitReviewConclusion(step.scopeKey, step.sessionId, { ...step.conclusion, ...(record !== undefined ? { memoryId: record.id } : {}) })
    },
    [REVIEW_DRAFT_ADOPTED_STEP]: async (raw, { op, record }) => {
      const step = raw as ReviewDraftAdoptedStep
      if (record === undefined) return
      await decisions.markReviewDraftAdopted(step.entryId, step.itemId, op, record.id)
    },
    [DRILL_PROPOSAL_ADOPTED_STEP]: async (raw, { op, record }) => {
      const step = raw as DrillProposalAdoptedStep
      if (record === undefined) return
      await decisions.markDrillProposalAdopted(step.entryId, step.proposalId, op)
    },
  }
}

export function ledgerSteps(decisions: PendingDecisionsStore, log: MemoryLogger = console): Record<string, OpStepHandler> {
  return {
    [MODEL_CHANGE_STEP]: async (raw, { op, record, isIntact }) => {
      const step = raw as ModelChangeStep
      if (record === undefined) return
      // 撤销按条目上的指纹确认「之后没被别处改过」：文件已不是这次写下的原样，按它记指纹会让撤销盖掉别人的改动，所以不记撤销入口
      if (!isIntact) {
        log.warn(`[plastic-memory] 操作 ${op} 写成之后记忆 ${record.id} 又被改过，没有补记撤销入口；改前的内容还在撤销快照 ${step.snapshotId} 里`)
        return
      }
      const scope = scopeOfMemory(record)
      await decisions.addModelChange(
        record, { kind: step.change, workspace: scope === undefined ? '' : ledgerLabel(scope), origin: step.origin }, step.snapshotId, step.at, step.entryId,
      )
    },
    [LINK_CHANGE_STEP]: async (raw, { record }) => {
      const step = raw as LinkChangeStep
      // 文件已不在（之后被彻底删除）：没有可撤的。撤销只看它加的 id 还在不在，写成之后又被改过也照记
      if (record === undefined) return
      const scope = scopeOfMemory(record)
      await decisions.addLinkChange(record, { added: step.added, workspace: scope === undefined ? '' : ledgerLabel(scope), origin: step.origin }, step.at, step.entryId)
    },
    [LINK_UNDONE_STEP]: async (raw) => {
      const { entryId } = raw as LinkUndoneStep
      if (!await decisions.markUndone(entryId)) throw new LinkUndoUnrecorded(`条目 ${entryId} 没能标成已撤销`)
    },
    [CHANGE_RECEIPT_STEP]: async (raw, { op, record, isIntact }) => {
      const step = raw as ChangeReceiptStep
      if (record === undefined) return
      if (!isIntact) {
        log.warn(`[plastic-memory] 操作 ${op} 写成之后记忆 ${record.id} 又被改过，没有补记撤销入口${step.snapshotId === undefined ? '' : `；改前的内容还在撤销快照 ${step.snapshotId} 里`}`)
        return
      }
      const receipt = receiptOf({
        id: step.opId, op, kind: step.opKind, fields: step.fields,
        ...(step.snapshotId !== undefined ? { snapshotId: step.snapshotId } : {}), ...(step.links !== undefined ? { links: step.links } : {}),
        ...(step.group !== undefined ? { group: step.group } : {}),
      }, record)
      const mark = step.group !== undefined && Array.isArray(step.groupOps) ? { closeGroup: { group: step.group, ops: step.groupOps } } : {}
      if (!(await decisions.appendChange(step.entryId, receipt, mark))) {
        log.warn(`[plastic-memory] 操作 ${op} 做成了，但它那次处理的记录已经不在，没有撤销入口`)
      }
    },
    [CHANGE_UNDONE_STEP]: async (raw) => {
      const step = raw as ChangeUndoneStep
      await decisions.dropChange(step.entryId, step.receiptOp)
    },
    [INDEX_RECEIPT_STEP]: async (raw, { op }) => {
      const step = raw as IndexReceiptStep
      if (!(await decisions.confirmIndexReceipt(step.entryId, op))) {
        log.warn(`[plastic-memory] 索引操作 ${op} 做成了，但它那次整理的记录已经不在，没有撤销入口`)
      }
    },
    [INDEX_RECEIPT_UNDONE_STEP]: async (raw) => {
      const step = raw as IndexReceiptUndoneStep
      await decisions.dropIndexReceipt(step.entryId, step.receiptOp)
    },
    [RESOLVED_FINDING_STEP]: async (raw, { isIntact }) => {
      if (!isIntact) return
      const step = raw as ResolvedFindingStep
      // 日志行是落盘的外部输入：olderScope 缺了、不是字符串、还原不出作用域，都按旧日志行只清 entryId
      const scope: unknown = step.olderScope
      const older = step.olderId !== undefined && typeof scope === 'string' && isScopeLabel(scope) ? { scopeKey: scope, memoryId: step.olderId } : undefined
      await decisions.dropResolvedFinding(step.entryId, older)
    },
  }
}
