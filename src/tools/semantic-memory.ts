import { memberCopyKey } from '../governance/checkup-plan.ts'
import { fuseLanes } from '../search/dialogue-rank.ts'
import { isPendingDelegated } from '../record-schema.ts'
import { pendingLast } from '../search/ranking.ts'
import { withinValidity } from '../record-freshness.ts'
import { resolveLiveFirst } from '../storage/table.ts'
import { isInTime, memoryTimes } from '../search/search-conditions.ts'
import type { TopicCandidateSet } from '../search/topic-context.ts'
import type { MemoryCandidate, MemoryCandidateQuery } from '../search/memory-candidates.ts'
import type { MemoryStore } from '../store.ts'
import { memoryFingerprint } from '../vector/embedding.ts'
import type { VectorSearch } from '../vector/lifecycle.ts'

// 给纯语义补入和已有关键词命中都留出候选。
const VECTOR_LIMIT = 20
// 向量与关键词同权，纯语义命中只占部分名额。
const VECTOR_WEIGHT = 1
const SEMANTIC_LIMIT = 3

function laneItems(keys: readonly string[]) {
  return keys.map((target, i) => ({ target, id: target, rank: i + 1 }))
}

/** 向量命中按副本回到本次读取的记忆，接口不可用时保留关键词原序。 */
export async function semanticMemoryCandidates(
  { scope, types, time }: Pick<MemoryCandidateQuery, 'scope' | 'types' | 'time'>, found: TopicCandidateSet,
  store: MemoryStore, search: VectorSearch,
): Promise<readonly MemoryCandidate[]> {
  const byCopy = new Map<string, MemoryCandidate>()
  const result = await search(async () => {
    const workspacePath = scope.kind === 'global' ? undefined : scope.workspacePath
    const records = found.topicMembers ?? (await store.readRaw(scope)).records
    const filtered = types?.length ? records.filter(l => types.includes(l.record.type)) : records
    const selected = new Map(found.candidates.map(c => [c.record.id, c]))
    // 关键词预筛可能只留下另一层的副本。保留它的正文，也只允许它自己的向量加分。
    const tokenHits = found.diagnostics.tokens.map(() => false)
    for (const { record, filePath } of resolveLiveFirst(filtered, { workspacePath })) {
      if (selected.has(record.id) || record.status !== 'active' || !withinValidity(record, found.at)) continue
      if (time && !memoryTimes(record).some(at => isInTime(time, at))) continue
      selected.set(record.id, { record, filePath, tier: 'semantic', tokenHits })
    }
    const memories = [...selected.values()].map(candidate => {
      const copyKey = memberCopyKey(candidate.record)
      byCopy.set(copyKey, candidate)
      return { copyKey, fingerprint: memoryFingerprint(candidate.record) }
    })
    return { memories }
  }, VECTOR_LIMIT)
  if (!result?.memories.length) return found.candidates
  // 旧状态独立排在末尾。待确认的关键词命中保留原序，纯语义补入的再按委派深度归段。
  const prior = found.candidates.filter(c => c.tier === 'prior-state')
  const current = found.candidates.filter(c => c.tier !== 'prior-state')
  const keywords = current.map(c => memberCopyKey(c.record))
  const semantic = laneItems(result.memories).filter(({ target }) => {
    const c = byCopy.get(target)!
    return c.tier === 'semantic' || (c.tier !== 'prior-state' && !isPendingDelegated(c.record))
  })
  const fused = fuseLanes([
    { name: 'keyword', items: laneItems(keywords) },
    { name: 'semantic', items: semantic, weight: VECTOR_WEIGHT },
  ])
  let added = 0
  const ranked = pendingLast(fused.map(row => byCopy.get(row.target)!))
  return [...ranked.filter(c => c.tier !== 'semantic' || ++added <= SEMANTIC_LIMIT), ...prior]
}
