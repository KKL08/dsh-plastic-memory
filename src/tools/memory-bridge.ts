import { sessionScopeOf, visibleScope } from '../scope.ts'
import type { TimeRange } from '../search/search-conditions.ts'
import { findMemoryCandidates, type MemoryCandidate, type MemoryCandidateDeps } from '../search/memory-candidates.ts'

/** 只查原话时，语义桥取几条记忆候选（同记忆检索缺省返回的条数）。 */
export const MEMORY_BRIDGE_LIMIT = 10
/**
 * 只查原话时，语义桥最晚在检索开始后多少毫秒取完；到点没取完、或第一轮查完时已过这个点，就不要这一路。
 * 要小于 QUERY_TIMEOUT_MS：语义桥慢了只丢它自己，已经取到的语义结果照常用。
 * 原话这一路剩下的时间留给融合、装填和读标题。
 */
export const MEMORY_BRIDGE_DEADLINE_MS = 2500

/**
 * 只查原话时语义桥用的记忆候选：按记忆检索同一套关键词规则取，只取前 MEMORY_BRIDGE_LIMIT 条。
 * 只读记忆、不读主题索引、不记召回；范围同记忆检索（scope 为 global 查全局，workspace 查本项目，其余查可见的），
 * scope 为 workspace 而当前会话没有工作目录、或为 global 而会话不用全局记忆时不读，返回空。出错照常抛，由调用方丢掉这一路。
 */
export async function memoryBridgeCandidates(
  q: { query: string; types?: readonly string[]; scope?: 'global' | 'workspace' | 'all-visible'; time?: TimeRange },
  workspacePath: string | undefined,
  deps: MemoryCandidateDeps,
  /** 这场会话用不用全局记忆；不给按用（见 sessionScopeOf）。 */
  usesGlobal?: boolean,
): Promise<readonly MemoryCandidate[]> {
  const session = sessionScopeOf({ workspacePath, usesGlobal })
  if (q.scope === 'workspace' && workspacePath === undefined) return []
  if (q.scope === 'global' && !session.usesGlobal) return []
  const scope = q.scope === 'global' ? { kind: 'global' as const }
    : q.scope === 'workspace' ? { kind: 'workspace' as const, workspacePath: workspacePath! }
      : visibleScope(session)
  return (await findMemoryCandidates({ ...q, scope }, deps)).candidates.slice(0, MEMORY_BRIDGE_LIMIT)
}
