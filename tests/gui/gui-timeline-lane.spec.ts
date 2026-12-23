import { describe, expect, it } from 'vitest'
import { timelineLane } from '../../src/gui/timeline.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import type { HistoryVersion, VersionWrite } from '../../src/storage/history.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 时间线的一条泳道怎么从记忆和它的历史版本切出来：段的起止和版本种类、空档、并进来的和补回的版本、变过的时刻。纯函数，不碰文件。

const DAY = 86_400_000
const T0 = Date.UTC(2026, 9, 1)
const at = (day: number) => T0 + day * DAY

const write = (day: number, reason?: string): VersionWrite => ({ op: `op-${day}`, at: at(day), ...(reason !== undefined ? { reason } : {}) })

function version(versionId: string, startDay: number, endDay: number, patch: Partial<HistoryVersion> = {}): HistoryVersion {
  return {
    versionId, extras: {}, startedAt: at(startDay), endedAt: at(endDay), kind: 'state-change', writes: [write(endDay, `换掉 ${versionId}`)],
    record: record({ id: 'mem_a' }), ...patch,
  }
}

function current(patch: Partial<MemoryRecord> = {}): MemoryRecord {
  return record({ id: 'mem_a', name: '部署方式', createdAt: at(0), stateSince: at(40), ...patch })
}

const spans = (lane: ReturnType<typeof timelineLane>) => lane.segments.map(s => [s.versionId ?? 'now', s.startedAt, s.endedAt ?? null])

describe('切段', () => {
  it('中间版本清掉之后，剩下每一段的起点仍是它实际成为当前版的时刻，清掉的那段留成一个空档', () => {
    // 原本 v1 [0,10) v2 [10,20) v3 [20,30) 当前 [30,…)；v2 被清掉了
    const lane = timelineLane(current({ stateSince: at(30) }), {
      versions: [version('v1', 0, 10), version('v3', 20, 30)], isComplete: true,
    })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['v3', at(20), at(30)], ['now', at(30), null]])
    expect(lane.gaps).toEqual([{ startedAt: at(10), endedAt: at(20) }])
    expect(lane.changedAt).toEqual([at(10), at(30)])
    expect(lane.isHistoryComplete).toBe(true)
  })

  it('空档不分成因：合并窗口并掉的中间状态和清掉的版本是同一种空档', () => {
    const v1 = version('v1', 0, 10, { writes: [write(10, '甲'), write(11, '乙'), write(12, '丙')] })
    const lane = timelineLane(current({ stateSince: at(12) }), { versions: [v1], isComplete: true })
    expect(lane.gaps).toEqual([{ startedAt: at(10), endedAt: at(12) }])
  })

  it('首尾相接的两段之间没有空档', () => {
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [version('v1', 0, 10)], isComplete: true })
    expect(lane.gaps).toEqual([])
  })

  it('历史列表读不全：照读到的画段，不画空档，整条标部分历史读不到', () => {
    const lane = timelineLane(current({ stateSince: at(30) }), { versions: [version('v1', 0, 10)], isComplete: false })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(30), null]])
    expect(lane.gaps).toEqual([])
    expect(lane.isHistoryComplete).toBe(false)
  })

  it('当前版的起点取状态起点；旧文件没有时取自己上一版的结束时刻（并进来的、补回的不算），没有上一版取创建时间', () => {
    const own = version('v1', 0, 10)
    const merged = version('m1', 5, 25, { mergedFrom: 'mem_b', mergedFromScope: '__global__' })
    const recovered = version('r1', 26, 26, { kind: 'recovered', record: record({ id: 'mem_a', factTime: '2025-06' }) })
    const legacy = current({ stateSince: undefined, createdAt: at(0) })
    expect(timelineLane(legacy, { versions: [own, merged, recovered], isComplete: true }).segments.at(-1)!.startedAt).toBe(at(10))
    expect(timelineLane(legacy, { versions: [merged], isComplete: true }).segments.at(-1)!.startedAt).toBe(at(0))
  })

  it('并进来的版本不画成这条自己的段，也不算变过', () => {
    const merged = version('m1', 5, 25, { mergedFrom: 'mem_b', mergedFromScope: '__global__' })
    const lane = timelineLane(current({ stateSince: at(0) }), { versions: [merged], isComplete: true })
    expect(spans(lane)).toEqual([['now', at(0), null]])
    expect(lane.changedAt).toEqual([])
  })

  it('补回的版本不进段、不切出空档、不算变过（图上不画补回的状态）', () => {
    const recovered = version('r1', 35, 35, { kind: 'recovered', record: record({ id: 'mem_a', factTime: '2025-06' }) })
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [version('v1', 0, 10), recovered], isComplete: true })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(10), null]])
    expect(lane.gaps).toEqual([])
    expect(lane.changedAt).toEqual([at(10)])
    expect(lane).not.toHaveProperty('recovered')
    expect(lane).not.toHaveProperty('anchors')
  })

  it('段带版本种类：替换留下的版本标 replaced，普通状态版本和当前版不带；不认识的种类原样带着、照样画段', () => {
    const lane = timelineLane(current({ stateSince: at(30) }), {
      versions: [version('v1', 0, 10), version('v2', 10, 20, { kind: 'replaced' }), version('v3', 20, 30, { kind: 'from-the-future' })], isComplete: true,
    })
    expect(lane.segments).toEqual([
      { versionId: 'v1', startedAt: at(0), endedAt: at(10) },
      { versionId: 'v2', startedAt: at(10), endedAt: at(20), kind: 'replaced' },
      { versionId: 'v3', startedAt: at(20), endedAt: at(30), kind: 'from-the-future' },
      { startedAt: at(30) },
    ])
  })

  it('名称遮盖密钥', () => {
    const lane = timelineLane(current({ name: `部署 ${FAKE_SECRET.github}` }), { versions: [], isComplete: true })
    expect(lane.name).toBe(`部署 ${SECRET_MASK}`)
  })
})

describe('两段时间重叠（整份还原后会出现）', () => {
  it('还原回来的版本和后来的版本时段重叠：段照各自的起止给出，空档只算谁都没覆盖的时段，不出负长度', () => {
    // v1 [0,20)；还原后又留了一版 v2 [5,15)，时段落在 v1 里面；当前版从第 25 天起
    const lane = timelineLane(current({ stateSince: at(25) }), {
      versions: [version('v1', 0, 20), version('v2', 5, 15)], isComplete: true,
    })
    expect(spans(lane)).toEqual([['v2', at(5), at(15)], ['v1', at(0), at(20)], ['now', at(25), null]])
    expect(lane.gaps).toEqual([{ startedAt: at(20), endedAt: at(25) }])
    for (const gap of lane.gaps) expect(gap.endedAt).toBeGreaterThan(gap.startedAt)
  })

  it('后一段的起点早于前一段的终点：两段之间不出空档', () => {
    const lane = timelineLane(current({ stateSince: at(8) }), {
      versions: [version('v1', 0, 10), version('v2', 3, 12)], isComplete: true,
    })
    expect(lane.gaps).toEqual([])
  })

  it('当前版的起点早于上一版的终点：不出空档', () => {
    const lane = timelineLane(current({ stateSince: at(5) }), { versions: [version('v1', 0, 10)], isComplete: true })
    expect(lane.gaps).toEqual([])
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(5), null]])
  })
})

describe('变过的时刻', () => {
  it('并上变化记录的时刻：只追加过、没有历史版本的记忆也算变过', () => {
    const lane = timelineLane(current({ stateSince: at(30), changeTrail: [{ at: at(30), kind: 'state-change' }] }), { versions: [], isComplete: true })
    expect(lane.changedAt).toEqual([at(30)])
  })

  it('同一次状态变化的版本结束时刻和变化记录的时刻是同一刻，只算一次；新的在后', () => {
    const trail = [{ at: at(20), kind: 'state-change' }, { at: at(10), kind: 'replace' }]
    const lane = timelineLane(current({ stateSince: at(20), changeTrail: trail }), {
      versions: [version('v1', 0, 10), version('v2', 10, 20)], isComplete: true,
    })
    expect(lane.changedAt).toEqual([at(10), at(20)])
  })
})
