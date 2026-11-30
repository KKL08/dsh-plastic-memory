/**
 * 时间线（实验）的纯逻辑，不碰界面：哪些泳道显示、横轴的起止、事实时间按精度占多长、主题收起时的那串标记。
 * 泳道的段、空当、锚由服务端按历史版本切好（src/gui/timeline.ts），这里只决定画哪些、画在哪里。
 */
import type { TimelineLane } from '../../src/gui/contract.ts'

const DAY_MS = 86_400_000

/** 时间线的范围：最近 30 天、90 天、全部。 */
export const TIMELINE_RANGES = ['30d', '90d', 'all'] as const
export type TimelineRange = (typeof TIMELINE_RANGES)[number]

const RANGE_DAYS: Record<Exclude<TimelineRange, 'all'>, number> = { '30d': 30, '90d': 90 }

export interface TimelineFilter {
  range: TimelineRange
  /** 只看变过的：至少有一个自己的历史版本（并进来的不算）。 */
  onlyChanged: boolean
}

/** 范围是不是含着这一刻：最近 30 天、90 天是从起点到此刻（两端都算），晚于此刻的不算；全部不设边界。 */
function isInRange(t: number, range: TimelineRange, now: number): boolean {
  return range === 'all' || (t >= now - RANGE_DAYS[range] * DAY_MS && t <= now)
}

/**
 * 一条泳道显示不显示：范围内有某一版结束（发生过状态变化）的显示；关掉「只看变过的」时，当前版在范围内开始的（新记的、刚变过的）也显示。
 * 历史读不全的泳道总是显示：读不到变化不等于没变过，要让它的「部分历史读不到」露出来。显示时整条泳道照画，不按范围截掉段。
 */
export function isLaneShown(lane: TimelineLane, filter: TimelineFilter, now: number): boolean {
  if (!lane.isHistoryComplete) return true
  if (lane.changedAt.some(t => isInRange(t, filter.range, now))) return true
  return !filter.onlyChanged && isInRange(lane.segments.at(-1)!.startedAt, filter.range, now)
}

export interface TimelineAxis { start: number; end: number }

/**
 * 横轴：范围只筛选泳道，不裁历史。从显示的泳道里最早的一刻画到此刻，算上段、空当、锚和补回的事实时段；
 * 有晚于此刻的（本机时钟慢了、文件手改过）就延到最晚的那一刻，不挤在右边缘。都从此刻开始时留一天，不缩成一个点。
 */
export function timelineAxis(lanes: readonly TimelineLane[], now: number): TimelineAxis {
  const times = lanes.flatMap(l => [
    ...l.segments.flatMap(s => (s.endedAt === undefined ? [s.startedAt] : [s.startedAt, s.endedAt])),
    ...l.anchors.map(a => a.at),
    ...l.recovered.flatMap((r) => { const span = factSpan(r.factTime); return [span.start, span.end] }),
  ])
  return { start: Math.min(now - DAY_MS, ...times), end: Math.max(now, ...times) }
}

/** 横轴每天占的宽度（px）：90 天约 360px，在 480px 宽的页面里一屏放得下；更长的历史在泳道框里横向滚动。 */
export const TIMELINE_DAY_PX = 4

/** 泳道横轴的最小宽度：按天数撑开，比框窄时撑满框。 */
export const trackMinWidth = (axis: TimelineAxis) => `max(100%, ${Math.round((axis.end - axis.start) / DAY_MS) * TIMELINE_DAY_PX}px)`

/** 一个时刻在横轴上的位置（百分比），落在轴外的贴到边上。 */
export function axisPercent(t: number, axis: TimelineAxis): number {
  return Math.min(100, Math.max(0, ((t - axis.start) / (axis.end - axis.start)) * 100))
}

/** 事实时间的精度：只到年、到月、到日、带时刻。 */
export type FactPrecision = 'year' | 'month' | 'day' | 'time'

/**
 * 事实时间占的时段：只到年画满那一年，只到月画满那个月，到日是那一天，带时刻是那一刻（start 等于 end）。
 * 日期按 UTC 日历算（只到日的事实时间没有时区）；带时刻的按写下的偏移解析，没写偏移的按本机时区。
 * 传进来的写法已由服务端按记忆格式校验过（record-schema 的 isFactTime）。
 */
export function factSpan(text: string): { start: number; end: number; precision: FactPrecision } {
  const [, y, m, d, rest] = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(.*))?)?$/.exec(text)!
  const year = Number(y)
  if (m === undefined) return { start: Date.UTC(year, 0, 1), end: Date.UTC(year + 1, 0, 1), precision: 'year' }
  const month = Number(m) - 1
  if (d === undefined) return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1), precision: 'month' }
  if (rest === '') return { start: Date.UTC(year, month, Number(d)), end: Date.UTC(year, month, Number(d) + 1), precision: 'day' }
  const at = Date.parse(text.replace(' ', 'T'))
  return { start: at, end: at, precision: 'time' }
}

/** 主题收起时那串标记的一个：状态变化（某一版结束）、出处锚、记忆梦境补的锚。 */
export interface TopicMark { at: number; kind: 'change' | 'anchor' | 'dreams' }

/** 一个主题各泳道的状态变化和出处锚合成一串，按时间先后。 */
export function topicMarks(lanes: readonly TimelineLane[]): TopicMark[] {
  return lanes
    .flatMap(l => [
      ...l.changedAt.map((at): TopicMark => ({ at, kind: 'change' })),
      ...l.anchors.map((a): TopicMark => ({ at: a.at, kind: a.isDreams ? 'dreams' : 'anchor' })),
    ])
    .sort((a, b) => a.at - b.at)
}
