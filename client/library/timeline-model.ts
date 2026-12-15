/**
 * 时间线（实验）的纯逻辑，不碰界面：哪些泳道显示、横轴的起止和刻度、摘要的条数和次数、主题收起时的竖线。
 * 泳道的段和空档由服务端按历史版本切好（src/gui/timeline.ts），这里只决定画哪些、画在哪里。
 */
import type { TimelineLane } from '../../src/gui/contract.ts'

const DAY_MS = 86_400_000

/** 时间线只画最近这么多天：它只做近期总览，更早的变化在详情的历史版本里看。摘要的「近 N 天」也用它。 */
export const TIMELINE_DAYS = 30

export interface TimelineFilter {
  /** 只看变过的：最近 30 天内有变过的时刻（版本结束或变化记录，见 TimelineLane.changedAt）。 */
  onlyChanged: boolean
}

/** 默认的筛选：只看变过的。 */
export const DEFAULT_TIMELINE_FILTER: TimelineFilter = { onlyChanged: true }

/** 这一刻在不在最近 30 天里：从起点到此刻（两端都算），晚于此刻的不算。 */
function isInWindow(t: number, now: number): boolean {
  return t >= now - TIMELINE_DAYS * DAY_MS && t <= now
}

/**
 * 一条泳道显示不显示：最近 30 天内变过的显示；关掉「只看变过的」时，当前版在 30 天内开始的（新记的、刚变过的）也显示。
 * 历史读不全的泳道总是显示：读不到变化不等于没变过，要让它的「部分历史读不到」露出来。
 */
export function isLaneShown(lane: TimelineLane, filter: TimelineFilter, now: number): boolean {
  if (!lane.isHistoryComplete) return true
  if (lane.changedAt.some(t => isInWindow(t, now))) return true
  return !filter.onlyChanged && isInWindow(lane.segments.at(-1)!.startedAt, now)
}

/** 摘要：最近 30 天内变过的记忆几条、一共变了几次（各条变过的时刻数相加）。 */
export function changeSummary(lanes: readonly TimelineLane[], now: number): { memories: number; changes: number } {
  const counts = lanes.map(l => l.changedAt.filter(t => isInWindow(t, now)).length).filter(n => n > 0)
  return { memories: counts.length, changes: counts.reduce((sum, n) => sum + n, 0) }
}

export interface TimelineAxis { start: number; end: number }

/**
 * 横轴：从 30 天前画到此刻，更早的历史截掉（段从左边界画起，整段在更早的不画）。
 * 有晚于此刻的（本机时钟慢了、文件手改过）就延到最晚的那一刻，不挤在右边缘。
 */
export function timelineAxis(lanes: readonly TimelineLane[], now: number): TimelineAxis {
  const times = lanes.flatMap(l => l.segments.flatMap(s => (s.endedAt === undefined ? [s.startedAt] : [s.startedAt, s.endedAt])))
  return { start: now - TIMELINE_DAYS * DAY_MS, end: Math.max(now, ...times) }
}

/** 离尾端不到这么多天的刻度不标：尾端写着「现在」或日期，挨得太近会叠在一起。 */
const TICK_END_MARGIN_DAYS = 10

/** 顶轴的刻度：横轴里每月 1 日零点（本机时区），起点上不标，离尾端太近的不标。 */
export function axisTicks(axis: TimelineAxis): number[] {
  const ticks: number[] = []
  const first = new Date(axis.start)
  for (let d = new Date(first.getFullYear(), first.getMonth() + 1, 1); d.getTime() < axis.end - TICK_END_MARGIN_DAYS * DAY_MS; d.setMonth(d.getMonth() + 1)) {
    ticks.push(d.getTime())
  }
  return ticks
}

/** 横轴每天占的宽度（px）：30 天约 120px，在 480px 宽的页面里减去名字一栏也放得下；横轴因晚于此刻的时间延长时在图里横向滚动。 */
export const TIMELINE_DAY_PX = 4

/** 条带一栏的最小宽度（px）：按天数撑开。 */
export const trackMinPx = (axis: TimelineAxis) => Math.round((axis.end - axis.start) / DAY_MS) * TIMELINE_DAY_PX

/** 一个时刻在横轴上的位置（百分比），落在轴外的贴到边上。 */
export function axisPercent(t: number, axis: TimelineAxis): number {
  return Math.min(100, Math.max(0, ((t - axis.start) / (axis.end - axis.start)) * 100))
}

/** 主题收起时的竖线：各泳道在横轴里变过的时刻，按先后；横轴起点之前的不画。 */
export function topicMarks(lanes: readonly TimelineLane[], axis: TimelineAxis): number[] {
  return lanes.flatMap(l => l.changedAt).filter(t => t >= axis.start).sort((a, b) => a - b)
}
