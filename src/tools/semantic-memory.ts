import { memberCopyKey } from '../governance/checkup-plan.ts'
import { fuseLanes } from '../search/dialogue-rank.ts'
import { isPendingDelegated } from '../record-schema.ts'
import { pendingLast } from '../search/ranking.ts'
import { withinValidity } from '../record-freshness.ts'
import { resolveLiveFirst } from '../storage/table.ts'
import type { TopicCandidateSet } from '../search/topic-context.ts'
import type { MemoryCandidate, MemoryCandidateQuery } from '../search/memory-candidates.ts'
import type { MemoryStore } from '../store.ts'
import { memoryFingerprint } from '../vector/embedding.ts'
import type { VectorLayer } from '../vector/lifecycle.ts'

// 给纯语义补入和已有关键词命中都留出候选。
const VECTOR_LIMIT = 20
// 单路相似度不足以压过靠前的关键词命中，纯语义补入还要限制总量。
const VECTOR_WEIGHT = 0.5
const SEMANTIC_LIMIT = 3
// 仅保护排在最前面的连续全中项，让后面的双路命中有机会靠前。
const PINNED_LIMIT = 3

function laneItems(keys: readonly string[]) {
  return keys.map((target, i) => ({ target, id: target, rank: i + 1 }))
}

/** 向量命中按副本回到本次读取的记忆，接口不可用时保留关键词原序。 */
export async function semanticMemoryCandidates(
  { query, scope, types }: MemoryCandidateQuery, found: TopicCandidateSet,
  store: MemoryStore, vectors: VectorLayer, signal: AbortSignal, deadline: number,
): Promise<readonly MemoryCandidate[]> {
  const byCopy = new Map<string, MemoryCandidate>()
  const result = await vectors.search(query, async () => {
    const workspacePath = scope.kind === 'global' ? undefined : scope.workspacePath
    const records = found.topicMembers ?? (await store.readRaw(scope)).records
    const filtered = types?.length ? records.filter(l => types.includes(l.record.type)) : records
    const selected = new Map(found.candidates.map(c => [c.record.id, c]))
    // 关键词预筛可能只留下另一层的副本。保留它的正文，也只允许它自己的向量加分。
    const tokenHits = found.diagnostics.tokens.map(() => false)
    for (const { record, filePath } of resolveLiveFirst(filtered, { workspacePath })) {
      if (selected.has(record.id) || record.status !== 'active' || !withinValidity(record, found.at)) continue
      selected.set(record.id, { record, filePath, tier: 'semantic', tokenHits })
    }
    const memories = [...selected.values()].map(candidate => {
      const copyKey = memberCopyKey(candidate.record)
      byCopy.set(copyKey, candidate)
      return { copyKey, fingerprint: memoryFingerprint(candidate.record) }
    })
    return { memories }
  }, VECTOR_LIMIT, signal, deadline)
  if (!result?.memories.length) return found.candidates
  // 旧状态独立排在末尾。待确认的关键词命中保留原序，纯语义补入的再按委派深度归段。
  const prior = found.candidates.filter(c => c.tier === 'prior-state')
  const current = found.candidates.filter(c => c.tier !== 'prior-state')
  const keywords = current.map(c => memberCopyKey(c.record))
  const semantic = laneItems(result.memories).filter(({ target }) => {
    const c = byCopy.get(target)!
    return c.tier === 'semantic' || (c.tier !== 'prior-state' && !isPendingDelegated(c.record))
  })
  let count = 0
  while (count < PINNED_LIMIT && current[count]?.tier === 'all' && !isPendingDelegated(current[count].record)) count++
  const fused = fuseLanes([
    { name: 'keyword', items: laneItems(keywords) },
    { name: 'semantic', items: semantic, weight: VECTOR_WEIGHT },
  ], { lane: 'keyword', count })
  let added = 0
  const ranked = pendingLast(fused.map(row => byCopy.get(row.target)!))
  return [...ranked.filter(c => c.tier !== 'semantic' || ++added <= SEMANTIC_LIMIT), ...prior]
}
