import { historyWithMerged } from '../merged-history.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { Scope } from '../scope.ts'
import { maskSecretSurface } from '../secrets.ts'
import type { VersionListing } from '../storage/history.ts'
import type { MemoryStore } from '../store.ts'
import type { Timeline, TimelineLane, TimelineSegment, TimelineTopic } from './contract.ts'
import { readScopeTopics } from './topic-groups.ts'
import { changedAtOf, versionEntryKind, versionSpans } from './version-spans.ts'

/**
 * 记忆查看「时间线」（实验）的读取：按主题分泳道，一条记忆按状态变化切成段。只读，打开时现取，同按主题分组和记忆详情。
 * 时间线只回答哪些记忆、什么时候变过、现在是哪一版；每一版的内容、出处由记忆详情给。名称先遮盖密钥再给界面。
 */

/**
 * 一条记忆的泳道：自己的状态版本各一段（起止取版本的 startedAt、endedAt，带版本种类），最后一段是当前版；
 * 并进来的、补回的版本不画（见 versionSpans）。空档、当前版的起点同记忆详情。
 */
export function timelineLane(record: MemoryRecord, listing: VersionListing): TimelineLane {
  const { states, currentStartedAt, gaps } = versionSpans(record, listing)
  const segments: TimelineSegment[] = [
    ...states.map((v): TimelineSegment => {
      const kind = versionEntryKind(v)
      return { versionId: v.versionId, startedAt: v.startedAt, endedAt: v.endedAt, ...(kind !== undefined ? { kind } : {}) }
    }),
    { startedAt: currentStartedAt },
  ]
  return { id: record.id, name: maskSecretSurface(record).name, segments, gaps, changedAt: changedAtOf(record, states), isHistoryComplete: listing.isComplete }
}

type TimelineStore = Pick<MemoryStore, 'readIndex' | 'readRaw' | 'history' | 'get'>

/**
 * 一个作用域的时间线：主题、成员同 readScopeTopics（只有在用、不是待确认的记忆，软删中的不进），每条读它带并进来的历史。
 * 主题索引读不出回 unreadable。每条记忆的历史都要按全库读一遍最近删除里并进来的（historyWithMerged），这一次读取里全库只读一次、各条共用。
 */
export async function readTimeline(store: TimelineStore, layer: Scope): Promise<Timeline> {
  const topics = await readScopeTopics(store, layer)
  if (topics === 'unreadable') return { status: 'unreadable' }
  let wholeRoot: ReturnType<MemoryStore['readRaw']> | undefined
  const shared: Pick<MemoryStore, 'history' | 'readRaw' | 'get'> = {
    history: store.history,
    get: (id, scope) => store.get(id, scope),
    readRaw: (scope, opts) => (scope === undefined ? (wholeRoot ??= store.readRaw(undefined, opts)) : store.readRaw(scope, opts)),
  }
  const timelineTopics: TimelineTopic[] = []
  for (const group of topics.groups) {
    const lanes: TimelineLane[] = []
    for (const member of group.members) {
      if (member.isUnreadable === true) continue
      const found = topics.located.get(member.id)!
      lanes.push(timelineLane(found.record, await historyWithMerged(shared, found)))
    }
    timelineTopics.push({ fileName: group.fileName, name: group.name, isUnsorted: group.isUnsorted, lanes, unreadable: group.members.filter(m => m.isUnreadable === true).length })
  }
  return { status: 'ready', topics: timelineTopics, isComplete: topics.isComplete }
}
