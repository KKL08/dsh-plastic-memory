import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import type { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { indexBatch } from './dialogue-batch.ts'

/** 从指定连接可见的记录建独立索引，避免跨进程升级用例把另一条连接的索引当成本连接读到的记录。 */
export function snapshotIndex(dir: string, records: DialogueRecordStore, gen: number) {
  const path = mkdtempSync(join(dir, 'snapshot-'))
  const index = new DialogueKeywordStore(path, gen)
  for (const session of records.keywordSessions(gen)) {
    const segments = records.segmentsOf(gen, session.sessionId, 0, Number.MAX_SAFE_INTEGER)
    indexBatch(index, { ...session, gen, fromWatermark: -1, dictionary: '', turns: [], segments })
  }
  return index
}

/** 用于断言记录可见性的单个英文整词，按消息返回命中。 */
export function wordHits(dir: string, records: DialogueRecordStore, gen: number, word: string) {
  const index = snapshotIndex(dir, records, gen)
  try {
    const scope = { sessions: index.sessions(), speakers: ['user', 'assistant', 'tool'] as const }
    return index.messages(index.search([{ table: 'shorts', match: '"' + word + '"' }], scope).docIds)
  } finally { index.close() }
}

/** 将指定的上下文消息排除在候选以外，保留排除条数。 */
export function excluding(sessionId: string, seqs: number[]) {
  return {
    excludeMessages: { sessionId, seqs },
    isInContext: (message: { sessionId: string; seq: number }) => sessionId === message.sessionId && seqs.includes(message.seq),
  }
}
