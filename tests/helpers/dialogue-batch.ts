import type { DialogueSpeaker } from '../../src/contract-codes.ts'
import type { DialogueCandidates, DialogueContextFilter } from '../../src/search/dialogue-candidates.ts'
import { keywordText } from '../../src/search/dialogue-keyword-text.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { createKeywordCandidates } from '../../src/search/keyword-candidates.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import type { DialogueBatch, DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import type { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { evidenceReadOf } from './dialogue-evidence.ts'

/** 手工造库用。和收录一样，把同一条消息的全部段原样接起来再写索引。 */
export function indexBatch(index: DialogueKeywordStore, batch: DialogueBatch): void {
  const grouped = new Map<number, { speaker: DialogueSpeaker; parts: string[] }>()
  for (const row of batch.segments) {
    if (!grouped.has(row.seq)) grouped.set(row.seq, { speaker: row.speaker as DialogueSpeaker, parts: [] })
    grouped.get(row.seq)!.parts[row.segment] = row.text
  }
  const messages = [...grouped].map(([seq, { speaker, parts }]) => ({ seq, speaker, ...keywordText(parts.join('')) }))
  if (!index.commitBatch({ ...batch, messages })) throw new Error('关键词索引进度不符')
}

/** 绕过追赶直接造数据时，正文提交成功才写同一代的关键词索引。 */
export function commitIndexedBatch(dir: string, records: DialogueRecordStore, batch: DialogueBatch): boolean {
  if (!records.commitBatch(batch)) return false
  const index = new DialogueKeywordStore(dir, batch.gen)
  try { indexBatch(index, batch) } finally { index.close() }
  return true
}

/** 测试直接查自建索引，沿用追赶打开的连接。 */
export function keywordCandidates(catchup: DialogueCatchup, tokenizer: DialogueTokenizer) {
  return createKeywordCandidates({
    store: gen => {
      const status = catchup.keywordStatus(gen, [])
      if (!status.available) throw new Error('关键词索引不可用')
      return status.store
    },
    tokenizer: async () => tokenizer,
  })
}

/** 验证追赶结果时，直接用追赶持有的索引和同一代正文。 */
export async function searchAfterCatchup(catchup: DialogueCatchup, gen: number, tokenizer: DialogueTokenizer, query: string) {
  const evidence = catchup.evidence.open()
  if (evidence.status === 'none' || evidence.gen !== gen) throw new Error('没有这一代记录')
  const lookup = await keywordCandidates(catchup, tokenizer).prepare()
  const result = await lookup({ query, evidence, sessionIds: catchup.readStore.sessionIds(gen), includeTools: false,
    contextFilter: { excludeMessages: undefined, isInContext: () => false } })
  if ('kind' in result) throw new Error('关键词检索不可用')
  return result.messages
}

/** 查指定代的真实候选，换代导致本次不可用时让用例失败。 */
export async function findKeywords(
  index: DialogueKeywordStore, records: DialogueRecordStore, gen: number, tokenizer: DialogueTokenizer, query: string,
  sessionIds: string[], includeTools = false, contextFilter: DialogueContextFilter = { excludeMessages: undefined, isInContext: () => false },
): Promise<DialogueCandidates> {
  const lookup = await createKeywordCandidates({ store: () => index, tokenizer: async () => tokenizer }).prepare()
  const result = await lookup({ query, sessionIds, includeTools, contextFilter, evidence: evidenceReadOf(records, gen) })
  if ('kind' in result) throw new Error('关键词检索不可用')
  return result
}
