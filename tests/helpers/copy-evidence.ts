import type { CopyEvidence } from '../../src/governance/premise-check.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { MemoryStore } from '../../src/store.ts'
import { scopeOfLedger } from '../../src/scope.ts'
import { readCopyEvidenceForDeletion } from '../../src/tools/workspace-gate.ts'

/** 建议写后复读要的成员证据，按给定的这批记录给：有这个 id 就是找到了那一份，没有就是确认不在。 */
export const evidenceIn = (records: readonly (MemoryRecord | undefined)[]) => async (id: string): Promise<CopyEvidence> => {
  const r = records.find(x => x?.id === id)
  return r === undefined ? { kind: 'absent' } : { kind: 'found', record: r }
}

/** 建议写后复读要的成员证据，按真实存储取（同命令层）：条目记下的作用域里整读一遍。 */
export const storeEvidence = (store: Pick<MemoryStore, 'readRaw' | 'listWorkspaceDirs'>) =>
  (id: string, workspace: string | undefined) => readCopyEvidenceForDeletion(store, scopeOfLedger(workspace!), id)
