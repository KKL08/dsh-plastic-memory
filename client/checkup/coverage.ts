/**
 * 体检覆盖的界面写法（左栏、设置页状态卡、待处理空态共用）。覆盖的口径见 src/gui/contract.ts checkupCoverageSchema；
 * 没覆盖全时这些地方都不说「没有发现问题」「良好」「状态良好」，改说还有几条没查到。上一个发布版写的记录没有覆盖，照旧。
 */
import { isCoverageClear, uncheckedCount, type CheckupCoverage } from '../../src/gui/contract.ts'

/**
 * 几个范围合起来：有几个范围没查全、还有几条没查。上次体检没覆盖全的算没查全，有记忆却从没体检过的也算（别的范围查过时，
 * 不能因此说「状态良好」）。条数只在恰好一个范围没查全时给（从没体检过的给 0）：项目的条数含全局记忆，几个范围相加会重复。
 */
export function partialOf(scopes: ReadonlyArray<{ totalMemories: number; lastCheckupAt: number | null; coverage?: CheckupCoverage | undefined }>): { scopes: number; unchecked: number } {
  const partial = scopes.filter(s => (s.lastCheckupAt === null ? s.totalMemories > 0 : !isCoverageClear(s.coverage)))
  const only = partial.length === 1 ? partial[0]!.coverage : undefined
  return { scopes: partial.length, unchecked: only !== undefined ? uncheckedCount(only) : 0 }
}
