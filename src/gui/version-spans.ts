import { stateStartOf } from '../change.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { byVersionEnd, MERGED_VERSION, RECOVERED_VERSION, STATE_CHANGE_VERSION, type HistoryVersion, type VersionListing } from '../storage/history.ts'
import type { VersionGap } from './contract.ts'

/**
 * 一条记忆各版的时段，时间线和记忆详情共用：自己的状态版本、当前版的开始时刻、空档。只读、纯函数。
 * 时段可能重叠（整份还原后，还原回来的版本和之后留下的版本），这里不假定各版首尾相接。
 */
export interface VersionSpans {
  /** 这条记忆自己的状态版本：不含并进来的（mergedFrom）和补回的（起止是回忆起它的那一刻，不是那个状态的时段）；按结束时刻先后。 */
  states: HistoryVersion[]
  /** 当前版的开始时刻：没有状态起点时取自己上一个状态版本的结束时刻，再没有取创建时间。 */
  currentStartedAt: number
  /** 状态版本和当前版都没覆盖到的时段，按先后；历史读不全时为空（分不出是清掉的还是没读出来的）。 */
  gaps: VersionGap[]
}

export function versionSpans(record: MemoryRecord, listing: VersionListing): VersionSpans {
  const states = listing.versions.filter(v => v.mergedFrom === undefined && v.kind !== RECOVERED_VERSION).sort(byVersionEnd)
  const currentStartedAt = stateStartOf(record, states.at(-1)?.endedAt)
  return { states, currentStartedAt, gaps: listing.isComplete ? uncovered(states, currentStartedAt) : [] }
}

/** 按开始时刻扫一遍，记着已覆盖到的最晚时刻，下一段开始得更晚就是一个空档。当前版画到此刻，覆盖到它开始以后的全部。 */
function uncovered(states: readonly HistoryVersion[], currentStartedAt: number): VersionGap[] {
  const spans = [...states.map(v => ({ start: v.startedAt, end: v.endedAt })), { start: currentStartedAt, end: Infinity }]
    .sort((a, b) => a.start - b.start)
  const gaps: VersionGap[] = []
  let reach = spans[0]!.end
  for (const span of spans.slice(1)) {
    if (span.start > reach) gaps.push({ startedAt: reach, endedAt: span.start })
    reach = Math.max(reach, span.end)
  }
  return gaps
}

/** 一版给界面的种类（见契约 historyEntrySchema）：并进来的是 merged，自己的普通状态版本缺省，其余照存下的种类原样给。 */
export function versionEntryKind(version: Pick<HistoryVersion, 'kind' | 'mergedFrom'>): string | undefined {
  if (version.mergedFrom !== undefined) return MERGED_VERSION
  return version.kind === STATE_CHANGE_VERSION ? undefined : version.kind
}

/** 这条记忆变过的时刻：自己每个状态版本的结束时刻并上变化记录的时刻（两者对同一次变化是同一刻），去重后按先后。 */
export function changedAtOf(record: MemoryRecord, states: readonly HistoryVersion[]): number[] {
  return [...new Set([...states.map(v => v.endedAt), ...(record.changeTrail ?? []).map(entry => entry.at)])].sort((a, b) => a - b)
}
