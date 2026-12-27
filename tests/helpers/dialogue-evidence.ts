import type { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { createDialogueEvidence, type DialogueEvidenceRead } from '../../src/search/dialogue-evidence.ts'

/** 直接在库上开一次读取，给绕过检索入口、手里只有代号的用例用；开出来的不是 gen 这一代就报错。 */
export function evidenceReadOf(store: DialogueRecordStore, gen: number): DialogueEvidenceRead {
  const read = createDialogueEvidence(store).open()
  if (read.status === 'none' || read.gen !== gen) throw new Error(`库里现在读的不是第 ${gen} 代`)
  return read
}
