// 时间线的纯逻辑：哪些泳道显示（只看变过的、30 天 / 90 天 / 全部）、横轴的起止、事实时间按精度占多长、主题收起时的那串标记。
import { describe, expect, it } from 'vitest'
import type { TimelineLane } from '../../src/gui/contract.ts'
import { NOW } from '../test-utils.tsx'
import { factSpan, isLaneShown, timelineAxis, topicMarks } from './timeline-model.ts'

const DAY = 86_400_000

function lane(patch: Partial<TimelineLane> = {}): TimelineLane {
  return {
    id: 'a', name: '甲', segments: [{ startedAt: NOW - 200 * DAY }], gaps: [], recovered: [], anchors: [], changedAt: [], isHistoryComplete: true, ...patch,
  }
}

describe('哪些泳道显示', () => {
  const changed40 = lane({ changedAt: [NOW - 40 * DAY], segments: [{ versionId: 'v1', startedAt: NOW - 200 * DAY, endedAt: NOW - 40 * DAY }, { startedAt: NOW - 40 * DAY }] })
  const neverChanged = lane()
  const newIn10 = lane({ segments: [{ startedAt: NOW - 10 * DAY }] })

  it('只看变过的（默认）：至少有一个自己的历史版本，且范围内有某一版结束', () => {
    expect(isLaneShown(changed40, { range: '90d', onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(changed40, { range: '30d', onlyChanged: true }, NOW)).toBe(false)
    expect(isLaneShown(changed40, { range: 'all', onlyChanged: true }, NOW)).toBe(true)
    // 没变过的：哪个范围都不显示，新记的也不算
    for (const range of ['30d', '90d', 'all'] as const) {
      expect(isLaneShown(neverChanged, { range, onlyChanged: true }, NOW)).toBe(false)
      expect(isLaneShown(newIn10, { range, onlyChanged: true }, NOW)).toBe(false)
    }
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

  it('范围的边界：正好 30 天前结束的那一版算在 30 天里', () => {
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY] }), { range: '30d', onlyChanged: true }, NOW)).toBe(true)
    expect(isLaneShown(lane({ changedAt: [NOW - 30 * DAY - 1] }), { range: '30d', onlyChanged: true }, NOW)).toBe(false)
  })
})

describe('横轴', () => {
  it('范围只筛选泳道，横轴按入选泳道的完整历史画：30 天、90 天、全部都从最早的一刻画到此刻', () => {
    const lanes = [
      lane({ segments: [{ startedAt: NOW - 50 * DAY }] }),
      lane({ segments: [{ startedAt: NOW - 20 * DAY }], anchors: [{ at: NOW - 70 * DAY, session: 's', isDreams: false }] }),
    ]
    expect(timelineAxis(lanes, NOW)).toEqual({ start: NOW - 70 * DAY, end: NOW })
    expect(timelineAxis([lane()], NOW)).toEqual({ start: NOW - 200 * DAY, end: NOW })
    const withRecovered = [lane({ segments: [{ startedAt: NOW - 5 * DAY }], recovered: [{ versionId: 'r1', factTime: '2020', reason: '' }] })]
    expect(timelineAxis(withRecovered, NOW).start).toBe(Date.UTC(2020, 0, 1))
  })

  it('所有泳道都从此刻开始：横轴至少留一天，不缩成一个点', () => {
    expect(timelineAxis([lane({ segments: [{ startedAt: NOW }] })], NOW)).toEqual({ start: NOW - DAY, end: NOW })
  })

  it('晚于此刻的时间（本机时钟慢了、手改过）：横轴延到最晚的那一刻，不挤在右边缘', () => {
    const future = lane({ segments: [{ versionId: 'v1', startedAt: NOW - 10 * DAY, endedAt: NOW + 2 * DAY }, { startedAt: NOW + 2 * DAY }], anchors: [{ at: NOW + 3 * DAY, session: 's', isDreams: false }] })
    expect(timelineAxis([future], NOW)).toEqual({ start: NOW - 10 * DAY, end: NOW + 3 * DAY })
  })
})

describe('事实时间按精度占多长', () => {
  it('只到年：画满那一年；只到月：画满那个月；到日：那一天；带时刻：那一刻', () => {
    expect(factSpan('2026')).toEqual({ start: Date.UTC(2026, 0, 1), end: Date.UTC(2027, 0, 1), precision: 'year' })
    expect(factSpan('2026-11')).toEqual({ start: Date.UTC(2026, 10, 1), end: Date.UTC(2026, 11, 1), precision: 'month' })
    expect(factSpan('2026-12')).toEqual({ start: Date.UTC(2026, 11, 1), end: Date.UTC(2027, 0, 1), precision: 'month' })
    expect(factSpan('2026-11-20')).toEqual({ start: Date.UTC(2026, 10, 20), end: Date.UTC(2026, 10, 21), precision: 'day' })
    const timed = Date.parse('2026-11-20T09:30:00+08:00')
    expect(factSpan('2026-11-20T09:30:00+08:00')).toEqual({ start: timed, end: timed, precision: 'time' })
    expect(factSpan('2026-11-20 09:30+08:00')).toEqual({ start: timed, end: timed, precision: 'time' })
  })
})

describe('主题收起时的一串标记', () => {
  it('各泳道的状态变化和出处锚合成一串，按时间先后；记忆梦境补的单独标出', () => {
    const lanes = [
      lane({ changedAt: [NOW - 3 * DAY], anchors: [{ at: NOW - 5 * DAY, session: 's', isDreams: true }] }),
      lane({ anchors: [{ at: NOW - 4 * DAY, session: 's', isDreams: false }] }),
    ]
    expect(topicMarks(lanes)).toEqual([
      { at: NOW - 5 * DAY, kind: 'dreams' },
      { at: NOW - 4 * DAY, kind: 'anchor' },
      { at: NOW - 3 * DAY, kind: 'change' },
    ])
  })
})
