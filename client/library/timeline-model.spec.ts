// 时间线的纯逻辑：哪些泳道显示（只看变过的、固定最近 30 天）、横轴的起止和每月 1 日的刻度、摘要的条数和次数、主题收起时的竖线。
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
  const changed20 = lane({ changedAt: [NOW - 20 * DAY], segments: [{ versionId: 'v1', startedAt: NOW - 200 * DAY, endedAt: NOW - 20 * DAY }, { startedAt: NOW - 20 * DAY }] })
  const neverChanged = lane()
  const newIn10 = lane({ segments: [{ startedAt: NOW - 10 * DAY }] })

  it('只看变过的（默认）：最近 30 天内有变过的时刻才显示；没变过的、新记的都不显示', () => {
    expect(isLaneShown(changed20, { onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(changed40, { onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(neverChanged, { onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(newIn10, { onlyChanged: true }, NOW)).toBe(false)
  })

  it('只追加过、没有历史版本的记忆：变化记录的时刻在 30 天内就算变过', () => {
    const appended = lane({ segments: [{ startedAt: NOW - 200 * DAY }], changedAt: [NOW - 3 * DAY] })
    expect(isLaneShown(appended, { onlyChanged: true }, NOW)).toBe(true)
  })

  it('关掉只看变过的：当前版在 30 天内开始的也显示；30 天前开始、之后没变过的仍不显示', () => {
    expect(isLaneShown(newIn10, { onlyChanged: false }, NOW)).toBe(true)
    expect(isLaneShown(neverChanged, { onlyChanged: false }, NOW)).toBe(false)
    expect(isLaneShown(changed40, { onlyChanged: false }, NOW)).toBe(false)
    expect(isLaneShown(changed20, { onlyChanged: false }, NOW)).toBe(true)
  })

  it('历史读不全的泳道：读不到变化不等于没变过，开不开「只看变过的」都显示', () => {
    const partial = lane({ isHistoryComplete: false })
    for (const onlyChanged of [true, false]) expect(isLaneShown(partial, { onlyChanged }, NOW)).toBe(true)
  })

  it('30 天的上界是此刻：晚于此刻的变化、晚于此刻才开始的当前版不算；正好是此刻的算', () => {
    expect(isLaneShown(lane({ changedAt: [NOW + DAY] }), { onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(lane({ segments: [{ startedAt: NOW + DAY }] }), { onlyChanged: false }, NOW)).toBe(false)
    expect(isLaneShown(lane({ changedAt: [NOW] }), { onlyChanged: true }, NOW)).toBe(true)
  })

  it('30 天的下界：正好 30 天前变过的算在里面，再早 1 毫秒的不算', () => {
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY] }), { onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY - 1] }), { onlyChanged: true }, NOW)).toBe(false)
  })
})

describe('摘要', () => {
  it('数最近 30 天内变过的记忆和变化次数：次数按每条的变化时刻数（服务端已把同一次的版本结束和变化记录并成一刻），30 天前的不算', () => {
    const lanes = [
      lane({ changedAt: [NOW - 100 * DAY, NOW - 20 * DAY, NOW - 2 * DAY] }),
      lane({ changedAt: [NOW - 5 * DAY] }),
      lane({ changedAt: [] }),
      lane({ changedAt: [NOW - 95 * DAY] }),
    ]
    expect(changeSummary(lanes, NOW)).toEqual({ memories: 2, changes: 3 })
  })

  it('一次状态变化：1 条、1 次', () => {
    expect(changeSummary([lane({ changedAt: [NOW - DAY] })], NOW)).toEqual({ memories: 1, changes: 1 })
  })
})

describe('横轴', () => {
  it('横轴固定是最近 30 天：从 30 天前画到此刻，不随各段的起止撑开', () => {
    const lanes = [
      lane({ segments: [{ startedAt: NOW - 50 * DAY }] }),
      lane({ segments: [{ versionId: 'v1', startedAt: NOW - 70 * DAY, endedAt: NOW - 20 * DAY }, { startedAt: NOW - 20 * DAY }] }),
    ]
    expect(timelineAxis(lanes, NOW)).toEqual({ start: NOW - 30 * DAY, end: NOW })
    expect(timelineAxis([lane({ segments: [{ startedAt: NOW - DAY }] })], NOW)).toEqual({ start: NOW - 30 * DAY, end: NOW })
  })

  it('晚于此刻的时间（本机时钟慢了、手改过）：横轴延到最晚的那一刻，不挤在右边缘', () => {
    const future = lane({ segments: [{ versionId: 'v1', startedAt: NOW - 10 * DAY, endedAt: NOW + 2 * DAY }, { startedAt: NOW + 2 * DAY }] })
    expect(timelineAxis([future], NOW)).toEqual({ start: NOW - 30 * DAY, end: NOW + 2 * DAY })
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
  it('只画各泳道在横轴里变过的时刻，按先后；不画出处；横轴起点之前的不画，正好在起点上的画', () => {
    const axis = { start: NOW - 30 * DAY, end: NOW }
    const lanes = [lane({ changedAt: [NOW - 3 * DAY, NOW - DAY, NOW - 40 * DAY] }), lane({ changedAt: [NOW - 4 * DAY, NOW - 30 * DAY] })]
    expect(topicMarks(lanes, axis)).toEqual([NOW - 30 * DAY, NOW - 4 * DAY, NOW - 3 * DAY, NOW - DAY])
  })
})
