import { createSegmentRanker } from '../../src/search/dialogue-rank.ts'
import type { DialogueMessageCandidate, DialogueQueryCandidate, DialogueSegment } from '../../src/search/dialogue-rank.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { MessageIdentity } from '../../src/search/message-identity.ts'

interface PickInput {
  candidates: readonly DialogueQueryCandidate[]
  messageOf(message: MessageIdentity): { segments: readonly DialogueSegment[]; segmentCount: number }
  query: string
  tokenizer: DialogueTokenizer
}

/** 给排好序的候选配上命中的段，供测开窗和融合用：命中项多的段在前，再按段号。 */
export function withSegments({ candidates, messageOf, query, tokenizer }: PickInput): DialogueMessageCandidate[] {
  const ranker = createSegmentRanker(query, tokenizer)
  const terms = [...new Set(ranker.terms)]
  return candidates.map(candidate => {
    const { segments, segmentCount } = messageOf(candidate)
    const picked = segments.map(segment => {
      const matches = ranker.termMatches(segment.text)
      return { ...segment, matched: terms.filter((_, i) => matches[i] !== 'none') }
    }).filter(segment => segment.matched.length > 0).sort((a, b) => b.matched.length - a.matched.length || a.segment - b.segment)
    return { ...candidate, segments: picked.length > 0 ? picked : [{ ...segments[0]!, matched: [] }], segmentCount }
  })
}
