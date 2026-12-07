import type { DialogueMessageIndexInput, DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { indexedSegmentCount } from '../../src/search/segments.ts'

/**
 * 测试造批用：段原样入库，每条消息按进索引的段算一行索引词。和真实收录一样，进索引的段原样相接：
 * 要段边界也是词边界的用例，把空格、换行写进段正文。
 */
export function messageBatch<T extends DialogueSegmentInput>(segments: readonly T[], tokenizer: Pick<DialogueTokenizer, 'columns'>): { segments: T[]; index: DialogueMessageIndexInput[] } {
  const bySeq = new Map<number, string[]>()
  for (const segment of [...segments].sort((a, b) => a.seq - b.seq || a.segment - b.segment)) bySeq.set(segment.seq, [...bySeq.get(segment.seq) ?? [], segment.text])
  return {
    segments: [...segments],
    index: [...bySeq].map(([seq, texts]) => ({ seq, ...tokenizer.columns(texts.slice(0, indexedSegmentCount(texts)).join('')) })),
  }
}
