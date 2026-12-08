import { stateStartOf } from '../change.ts'
import { DREAMS_INITIATOR } from '../governance/write-gate.ts'
import { historyWithMerged } from '../merged-history.ts'
import { anchorsOf, isQuoteAnchor, type MemoryRecord } from '../record-schema.ts'
import type { Scope } from '../scope.ts'
import { maskSecretSurface } from '../secrets.ts'
import { byVersionEnd, RECOVERED_VERSION, versionReason, type HistoryVersion, type VersionListing } from '../storage/history.ts'
import type { MemoryStore } from '../store.ts'
import type { Timeline, TimelineAnchor, TimelineLane, TimelineSegment, TimelineSource, TimelineTopic } from './contract.ts'
import { maskedLine } from './memory-detail.ts'
import { readScopeTopics } from './topic-groups.ts'

/**
 * 记忆查看「时间线」（实验）的读取：按主题分泳道，一条记忆按状态变化切成段。只读，打开时现取，同按主题分组和记忆详情。
 * 文件里可手改的文字（名称、变化原因、出处会话 id）都先遮盖密钥再给界面。
 */

/**
 * 一条记忆的泳道。只画这条自己的历史版本：并进来的（mergedFrom）不画成它的段、不算它变过，锚也不上它的泳道。
 * 段的起止取版本的 startedAt、endedAt；补回的版本（recovered）起止都是回忆起它的那一刻，不是那个状态的时段，
 * 不进段、不参与切空当，按事实时间另列。当前版的起点按 stateStartOf：没有状态起点时取自己上一版（不含补回的）的结束时刻。
 * 相邻两段接不上就是空当：前一版的写入不止一次（合并窗口并进来过）是合并窗口并掉的中间状态，其余是疏化清掉的中间版本。
 * 历史读不全时不画空当：分不出是清掉的、并掉的，还是没读出来的。
 */
export function timelineLane(record: MemoryRecord, listing: VersionListing): TimelineLane {
  const own = listing.versions.filter(v => v.mergedFrom === undefined).sort(byVersionEnd)
  const states = own.filter(v => v.kind !== RECOVERED_VERSION)
  const segments: TimelineSegment[] = [
    ...states.map((v): TimelineSegment => ({
      versionId: v.versionId, startedAt: v.startedAt, endedAt: v.endedAt, reason: maskedLine(versionReason(v)), ...factTimeOf(v.record), ...sourceOf(v.record),
    })),
    { startedAt: stateStartOf(record, states.at(-1)?.endedAt), ...factTimeOf(record), ...sourceOf(record) },
  ]
  const gaps = listing.isComplete
    ? states.flatMap((v, i) => {
      const next = segments[i + 1]!
      return v.endedAt < next.startedAt ? [{ startedAt: v.endedAt, endedAt: next.startedAt, cause: v.writes.length > 1 ? 'merge-window' as const : 'thinned' as const }] : []
    })
    : []
  const recovered = own.flatMap(v => (v.kind === RECOVERED_VERSION && v.record.factTime !== undefined
    ? [{ versionId: v.versionId, factTime: v.record.factTime, reason: maskedLine(versionReason(v)), ...sourceOf(v.record) }]
    : []))
  return {
    id: record.id,
    name: maskSecretSurface(record).name,
    segments,
    gaps,
    recovered,
    anchors: laneAnchors(record, own),
    changedAt: own.map(v => v.endedAt),
    isHistoryComplete: listing.isComplete,
  }
}

type TimelineStore = Pick<MemoryStore, 'readIndex' | 'readRaw' | 'history' | 'get'>

/**
 * 一个作用域的时间线：主题、成员同 readScopeTopics（只有在用、不是待确认的记忆，软删中的不进），每条读它带并进来的历史。
 * 主题索引读不出回 unreadable。出处会话的标题经 sessionTitleOf 取，取不到的不列（界面只写日期）。
 * 每条记忆的历史都要按全库读一遍最近删除里并进来的（historyWithMerged），这一次读取里全库只读一次、各条共用。
 */
export async function readTimeline(
  store: TimelineStore, layer: Scope, sessionTitleOf: ((sessionId: string) => Promise<string | undefined>) | undefined,
): Promise<Timeline> {
  const topics = await readScopeTopics(store, layer)
  if (topics === 'unreadable') return { status: 'unreadable' }
  let wholeRoot: ReturnType<MemoryStore['readRaw']> | undefined
  const shared: Pick<MemoryStore, 'history' | 'readRaw' | 'get'> = {
    history: store.history,
    get: (id, scope) => store.get(id, scope),
    readRaw: (scope, opts) => (scope === undefined ? (wholeRoot ??= store.readRaw(undefined, opts)) : store.readRaw(scope, opts)),
  }
  const rawSessions = new Set<string>()
  const timelineTopics: TimelineTopic[] = []
  for (const group of topics.groups) {
    const lanes: TimelineLane[] = []
    for (const member of group.members) {
      if (member.isUnreadable === true) continue
      const found = topics.located.get(member.id)!
      const { record } = found
      for (const a of timelineAnchorsOf(record)) rawSessions.add(a.sessionId)
      const listing = await historyWithMerged(shared, found)
      for (const v of listing.versions) {
        if (v.mergedFrom !== undefined) continue
        for (const a of timelineAnchorsOf(v.record)) rawSessions.add(a.sessionId)
        // 补回的版本在详情里写着出自哪个会话（sourceOf 取第一个锚）：从原话出处锚补回的，那个会话不在上面收的锚里，标题另外查
        const head = anchorsOf(v.record)[0]
        if (v.kind === RECOVERED_VERSION && head !== undefined) rawSessions.add(head.sessionId)
      }
      lanes.push(timelineLane(record, listing))
    }
    timelineTopics.push({ fileName: group.fileName, name: group.name, isUnsorted: group.isUnsorted, lanes, unreadable: group.members.filter(m => m.isUnreadable === true).length })
  }
  const sessionTitles: Record<string, string> = {}
  if (sessionTitleOf !== undefined) {
    for (const id of rawSessions) {
      const title = await sessionTitleOf(id)
      if (title !== undefined) sessionTitles[maskedLine(id)] = maskedLine(title)
    }
  }
  return { status: 'ready', topics: timelineTopics, isComplete: topics.isComplete, sessionTitles }
}

const factTimeOf = (record: MemoryRecord) => (record.factTime !== undefined ? { factTime: record.factTime } : {})

/** 一版自己的出处：记录上的出处（anchorsOf 的头一个，同记忆详情的出处会话），不从去重后的点反推。 */
function sourceOf(record: MemoryRecord): { source?: TimelineSource } {
  const head = anchorsOf(record)[0]
  return head === undefined ? {} : { source: { session: maskedLine(head.sessionId), at: head.at } }
}

/** 时间线画的锚：原话出处锚这次不上时间线（点、范围、会话标题都只按写入处锚算）。 */
const timelineAnchorsOf = (record: MemoryRecord) => anchorsOf(record).filter(a => !isQuoteAnchor(a))

/** 泳道上的锚：当前版的、各版（新的在前）的，按会话 + 事件范围去重（留先看到的那份），再按时间先后排。 */
function laneAnchors(record: MemoryRecord, own: readonly HistoryVersion[]): TimelineAnchor[] {
  const seen = new Set<string>()
  const out: TimelineAnchor[] = []
  const sources: Array<{ record: MemoryRecord; versionId?: string }> = [{ record }, ...[...own].reverse().map(v => ({ record: v.record, versionId: v.versionId }))]
  for (const source of sources) {
    for (const a of timelineAnchorsOf(source.record)) {
      const key = JSON.stringify([a.sessionId, a.eventRange])
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        at: a.at, session: maskedLine(a.sessionId), ...(a.change !== undefined ? { change: a.change } : {}), isDreams: a.by === DREAMS_INITIATOR,
        ...(source.versionId !== undefined ? { versionId: source.versionId } : {}),
      })
    }
  }
  return out.sort((a, b) => a.at - b.at)
}
