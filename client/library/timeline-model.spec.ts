// 时间线的纯逻辑：哪些泳道显示（只看变过的、30 天 / 90 天 / 全部）、横轴的起止和每月 1 日的刻度、摘要的条数和次数、主题收起时的竖线。
import { describe, expect, it } from 'vitest'
import type { TimelineLane } from '../../src/gui/contract.ts'
import { NOW } from '../test-utils.tsx'
import { axisTicks, changeSummary, isLaneShown, timelineAxis, topicMarks } from './timeline-model.ts'

const DAY = 86_400_000

function lane(patch: Partial<TimelineLane> = {}): TimelineLane {
  return { id: 'a', name: '甲', segments: [{ startedAt: NOW - 200 * DAY }], gaps: [], changedAt: [], isHistoryComplete: true, ...patch }
}

describe('哪些泳道显示', () => {
  const changed40 = lane({ changedAt: [NOW - 40 * DAY], segments: [{ versionId: 'v1', startedAt: NOW - 200 * DAY, endedAt: NOW - 40 * DAY }, { startedAt: NOW - 40 * DAY }] })
  const neverChanged = lane()
  const newIn10 = lane({ segments: [{ startedAt: NOW - 10 * DAY }] })

  it('只看变过的（默认）：范围内有变过的时刻才显示', () => {
    expect(isLaneShown(changed40, { range: '90d', onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(changed40, { range: '30d', onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(changed40, { range: 'all', onlyChanged: true }, NOW)).toBe(true)
    // 没变过的：哪个范围都不显示，新记的也不算
    for (const range of ['30d', '90d', 'all'] as const) {
      expect(isLaneShown(neverChanged, { range, onlyChanged: true }, NOW)).toBe(false)
      expect(isLaneShown(newIn10, { range, onlyChanged: true }, NOW)).toBe(false)
    }
  })

  it('只追加过、没有历史版本的记忆：变化记录的时刻在范围内就算变过', () => {
    const appended = lane({ segments: [{ startedAt: NOW - 200 * DAY }], changedAt: [NOW - 3 * DAY] })
    expect(isLaneShown(appended, { range: '30d', onlyChanged: true }, NOW)).toBe(true)
  })

  it('关掉只看变过的：当前版在范围内开始的也显示；全部范围下每条都显示', () => {
    expect(isLaneShown(newIn10, { range: '30d', onlyChanged: false }, NOW)).toBe(true)
    expect(isLaneShown(neverChanged, { range: '90d', onlyChanged: false }, NOW)).toBe(false)
    expect(isLaneShown(neverChanged, { range: 'all', onlyChanged: false }, NOW)).toBe(true)
    expect(isLaneShown(changed40, { range: '90d', onlyChanged: false }, NOW)).toBe(true)
  })

  it('历史读不全的泳道：读不到变化不等于没变过，哪个范围、开不开「只看变过的」都显示', () => {
    const partial = lane({ isHistoryComplete: false })
    for (const range of ['30d', '90d', 'all'] as const) {
      for (const onlyChanged of [true, false]) expect(isLaneShown(partial, { range, onlyChanged }, NOW)).toBe(true)
    }
  })

  it('最近 30 天、90 天的上界是此刻：晚于此刻的变化、晚于此刻才开始的当前版不算；全部照算', () => {
    const futureChange = lane({ changedAt: [NOW + DAY] })
    expect(isLaneShown(futureChange, { range: '30d', onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(futureChange, { range: '90d', onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(futureChange, { range: 'all', onlyChanged: true }, NOW)).toBe(true)
    const futureStart = lane({ segments: [{ startedAt: NOW + DAY }] })
    expect(isLaneShown(futureStart, { range: '30d', onlyChanged: false }, NOW)).toBe(false)
    expect(isLaneShown(futureStart, { range: 'all', onlyChanged: false }, NOW)).toBe(true)
    // 正好是此刻的算在范围里
    expect(isLaneShown(lane({ changedAt: [NOW] }), { range: '30d', onlyChanged: true }, NOW)).toBe(true)
  })

  it('范围的边界：正好 30 天前变过的算在 30 天里', () => {
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY] }), { range: '30d', onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY - 1] }), { range: '30d', onlyChanged: true }, NOW)).toBe(false)
  })
})

describe('摘要', () => {
  it('数范围内变过的记忆和变化次数：次数按每条的变化时刻数（服务端已把同一次的版本结束和变化记录并成一刻）', () => {
    const lanes = [
      lane({ changedAt: [NOW - 100 * DAY, NOW - 20 * DAY, NOW - 2 * DAY] }),
      lane({ changedAt: [NOW - 5 * DAY] }),
      lane({ changedAt: [] }),
      lane({ changedAt: [NOW - 95 * DAY] }),
    ]
    expect(changeSummary(lanes, '30d', NOW)).toEqual({ memories: 2, changes: 3 })
    expect(changeSummary(lanes, '90d', NOW)).toEqual({ memories: 2, changes: 3 })
    expect(changeSummary(lanes, 'all', NOW)).toEqual({ memories: 3, changes: 5 })
  })

  it('一次状态变化：1 条、1 次', () => {
    expect(changeSummary([lane({ changedAt: [NOW - DAY] })], '30d', NOW)).toEqual({ memories: 1, changes: 1 })
  })
})

describe('横轴', () => {
  it('范围只筛选泳道，横轴按入选泳道各段的起止画：从最早的一刻画到此刻', () => {
    const lanes = [
      lane({ segments: [{ startedAt: NOW - 50 * DAY }] }),
      lane({ segments: [{ versionId: 'v1', startedAt: NOW - 70 * DAY, endedAt: NOW - 20 * DAY }, { startedAt: NOW - 20 * DAY }] }),
    ]
    expect(timelineAxis(lanes, NOW)).toEqual({ start: NOW - 70 * DAY, end: NOW })
    expect(timelineAxis([lane()], NOW)).toEqual({ start: NOW - 200 * DAY, end: NOW })
  })

  it('所有泳道都从此刻开始：横轴至少留一天，不缩成一个点', () => {
    expect(timelineAxis([lane({ segments: [{ startedAt: NOW }] })], NOW)).toEqual({ start: NOW - DAY, end: NOW })
  })

  it('晚于此刻的时间（本机时钟慢了、手改过）：横轴延到最晚的那一刻，不挤在右边缘', () => {
    const future = lane({ segments: [{ versionId: 'v1', startedAt: NOW - 10 * DAY, endedAt: NOW + 2 * DAY }, { startedAt: NOW + 2 * DAY }] })
    expect(timelineAxis([future], NOW)).toEqual({ start: NOW - 10 * DAY, end: NOW + 2 * DAY })
  })

  it('刻度在横轴里每月 1 日（本机时区）；离尾端不到 10 天的不标，免得和「现在」挤在一起', () => {
    const start = new Date(2026, 8, 20).getTime()
    expect(axisTicks({ start, end: new Date(2026, 11, 25).getTime() })).toEqual([
      new Date(2026, 9, 1).getTime(), new Date(2026, 10, 1).getTime(), new Date(2026, 11, 1).getTime(),
    ])
    expect(axisTicks({ start, end: new Date(2026, 11, 5).getTime() })).toEqual([new Date(2026, 9, 1).getTime(), new Date(2026, 10, 1).getTime()])
    // 起点正好是 1 日：不在起点上标
    expect(axisTicks({ start: new Date(2026, 9, 1).getTime(), end: new Date(2026, 10, 20).getTime() })).toEqual([new Date(2026, 10, 1).getTime()])
  })
})

describe('主题收起时的竖线', () => {
  it('只画各泳道变过的时刻，按先后；不画出处', () => {
    const lanes = [lane({ changedAt: [NOW - 3 * DAY, NOW - DAY] }), lane({ changedAt: [NOW - 4 * DAY] })]
    expect(topicMarks(lanes)).toEqual([NOW - 4 * DAY, NOW - 3 * DAY, NOW - DAY])
  })
})
