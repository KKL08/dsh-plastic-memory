import type { DialogueRecordStore } from '../storage/dialogue-records.ts'

/**
 * 一条消息里要建向量的段：用户和助手说的话，整条都算，不受全文索引的长度上限限制。
 * 工具输出一律不建，和检索要不要搜工具输出的设置无关。回填和设置页的统计都按这里算。
 */
export function vectorSegmentsOf(store: Pick<DialogueRecordStore, 'segmentsOf'>, gen: number, sessionId: string, seq: number) {
  return store.segmentsOf(gen, sessionId, seq, seq).filter(s => s.speaker === 'user' || s.speaker === 'assistant')
}
