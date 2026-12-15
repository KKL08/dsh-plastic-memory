import type { PendingDecisionsStore } from '../../src/governance/decisions.ts'

/**
 * 把记忆梦境批次条目上的这几条回执记成「用户采纳的稿留下的」：往回看补记报告里追加 draftState 为 adopted、receiptOp 指向它的条目
 * （认法同 src/governance/dream-snapshots.ts 的 adoptedOpsOf）。撤销只收采纳稿的回执，梦境自动整理的回执和整批请求都回参数不合法；
 * 测撤销机制（成员已删、之后改过、过期、前提、跨项目门、成组撤……）的用例先用它让回执能按 op 撤，机制本身的断言照旧。
 * 注意：这样条目上就有了回看补记报告，回执撤空后条目留着、不移出账本（同真实的采纳稿）。
 * 回执的记忆和范围从条目上的回执取（记忆改动或补回的版本）；条目不在时报错，免得用例以为标上了。
 */
export async function markAdopted(decisions: Pick<PendingDecisionsStore, 'listSettled' | 'appendReviewReport'>, entryId: string, ops: readonly string[]): Promise<void> {
  const entry = (await decisions.listSettled()).find(d => d.id === entryId)
  if (entry === undefined) throw new Error(`账本里没有 ${entryId}，标不了采纳`)
  const receipts = [...(entry.changes ?? []), ...(entry.recoveredVersions ?? [])]
  const items = ops.map((op) => {
    const receipt = receipts.find(r => r.op === op)
    return {
      id: `adopted:${op}`, sessionId: 'adopted-session', kind: 'inferred', action: 'handed', draftState: 'adopted', receiptOp: op,
      ...(receipt !== undefined ? { memoryId: receipt.memoryId, scopeKey: receipt.scopeKey } : {}),
      excerpts: [],
    }
  })
  if (!(await decisions.appendReviewReport(entryId, { sessions: [], items }))) throw new Error(`${entryId} 不是记忆梦境的批次条目，标不了采纳`)
}
