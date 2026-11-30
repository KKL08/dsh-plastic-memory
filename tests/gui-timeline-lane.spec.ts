import { describe, expect, it } from 'vitest'
import { timelineLane } from '../src/gui/timeline.ts'
import type { MemoryRecord, SourceAnchor } from '../src/record-schema.ts'
import { SECRET_MASK } from '../src/secrets.ts'
import type { HistoryVersion, VersionWrite } from '../src/storage/history.ts'
import { record } from './helpers/record.ts'
import { FAKE_SECRET } from './helpers/secrets.ts'

// 时间线的一条泳道怎么从记忆和它的历史版本切出来：段的起止、空当的种类、并进来的和补回的版本、出处锚。纯函数，不碰文件。

const DAY = 86_400_000
const T0 = Date.UTC(2026, 9, 1)
const at = (day: number) => T0 + day * DAY

const anchor = (sessionId: string, day: number, patch: Partial<SourceAnchor> = {}): SourceAnchor =>
  ({ sessionId, eventRange: [day, day + 1], sourceMode: 'user-explicit', at: at(day), change: 'state-change', by: 'main', ...patch })

const write = (day: number, reason?: string): VersionWrite => ({ op: `op-${day}`, at: at(day), ...(reason !== undefined ? { reason } : {}) })

function version(versionId: string, startDay: number, endDay: number, patch: Partial<HistoryVersion> & { anchors?: SourceAnchor[] } = {}): HistoryVersion {
  const { anchors, ...rest } = patch
  const trail = anchors ?? [anchor(`s-${versionId}`, startDay)]
  return {
    versionId, extras: {}, startedAt: at(startDay), endedAt: at(endDay), kind: 'state-change', writes: [write(endDay, `换掉 ${versionId}`)],
    record: record({ id: 'mem_a', sourceTrail: trail, source: { sessionId: trail[0]!.sessionId, eventRange: trail[0]!.eventRange, sourceMode: 'user-explicit' } }),
    ...rest,
  }
}

/** 当前这条：source 跟着出处清单的头一个（同新版本写下的样子）。 */
function current(patch: Partial<MemoryRecord> = {}): MemoryRecord {
  const trail = patch.sourceTrail ?? [anchor('s-now', 40)]
  const head = trail[0]!
  return record({ id: 'mem_a', name: '部署方式', createdAt: at(0), stateSince: at(40), source: { sessionId: head.sessionId, eventRange: head.eventRange, sourceMode: 'user-explicit' }, ...patch, sourceTrail: trail })
}

const spans = (lane: ReturnType<typeof timelineLane>) => lane.segments.map(s => [s.versionId ?? 'now', s.startedAt, s.endedAt ?? null])

describe('切段', () => {
  it('中间版本疏化掉之后，剩下每一段的起点仍是它实际成为当前版的时刻，清掉的那段留成「疏化」空当', () => {
    // 原本 v1 [0,10) v2 [10,20) v3 [20,30) 当前 [30,…)；疏化清掉了 v2
    const lane = timelineLane(current({ stateSince: at(30) }), {
      versions: [version('v1', 0, 10), version('v3', 20, 30)], isComplete: true,
    })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['v3', at(20), at(30)], ['now', at(30), null]])
    expect(lane.gaps).toEqual([{ startedAt: at(10), endedAt: at(20), cause: 'thinned' }])
    expect(lane.changedAt).toEqual([at(10), at(30)])
    expect(lane.isHistoryComplete).toBe(true)
  })

  it('一版有合并窗口并进来的写入：它后面的空当注明「合并窗口并掉的中间状态」', () => {
    // v1 在第 10 天被换掉，同一窗口里第 11、12 天又改了两次，中间状态不留档，当前版从第 12 天起
    const v1 = version('v1', 0, 10, { writes: [write(10, '甲'), write(11, '乙'), write(12, '丙')] })
    const lane = timelineLane(current({ stateSince: at(12) }), { versions: [v1], isComplete: true })
    expect(lane.gaps).toEqual([{ startedAt: at(10), endedAt: at(12), cause: 'merge-window' }])
    expect(lane.segments[0]!.reason).toBe('甲 乙 丙')
  })

  it('首尾相接的两段之间没有空当', () => {
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [version('v1', 0, 10)], isComplete: true })
    expect(lane.gaps).toEqual([])
  })

  it('历史列表读不全：照读到的画段，不画空当，整条标部分历史读不到', () => {
    const lane = timelineLane(current({ stateSince: at(30) }), { versions: [version('v1', 0, 10)], isComplete: false })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(30), null]])
    expect(lane.gaps).toEqual([])
    expect(lane.isHistoryComplete).toBe(false)
  })

  it('当前版的起点取状态起点；旧文件没有时取自己上一版的结束时刻（并进来的、补回的不算），没有上一版取创建时间', () => {
    const own = version('v1', 0, 10)
    const merged = version('m1', 5, 25, { mergedFrom: 'mem_b', mergedFromScope: '__global__' })
    const recovered = version('r1', 26, 26, { kind: 'recovered', record: { ...own.record, factTime: '2025-06' } })
    const legacy = current({ stateSince: undefined, createdAt: at(0) })
    expect(timelineLane(legacy, { versions: [own, merged, recovered], isComplete: true }).segments.at(-1)!.startedAt).toBe(at(10))
    expect(timelineLane(legacy, { versions: [merged], isComplete: true }).segments.at(-1)!.startedAt).toBe(at(0))
  })

  it('并进来的版本不画成这条自己的段，不算变过，它的锚也不上这条泳道', () => {
    const merged = version('m1', 5, 25, { mergedFrom: 'mem_b', mergedFromScope: '__global__', anchors: [anchor('s-merged', 5)] })
    const lane = timelineLane(current({ stateSince: at(0) }), { versions: [merged], isComplete: true })
    expect(spans(lane)).toEqual([['now', at(0), null]])
    expect(lane.changedAt).toEqual([])
    expect(lane.anchors.map(a => a.session)).toEqual(['s-now'])
  })

  it('补回的版本不进段、不切出空当，按事实时间列进补回；算变过', () => {
    const recovered = version('r1', 35, 35, {
      kind: 'recovered', writes: [write(35, '想起来以前用过乙')],
      record: { ...version('r1', 35, 35).record, factTime: '2025-06' }, anchors: [anchor('s-old', 35, { by: 'dreams', change: 'state-change' })],
    })
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [version('v1', 0, 10), recovered], isComplete: true })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(10), null]])
    expect(lane.gaps).toEqual([])
    expect(lane.recovered).toEqual([{ versionId: 'r1', factTime: '2025-06', reason: '想起来以前用过乙', source: { session: 's-r1', at: at(35) } }])
    expect(lane.changedAt).toEqual([at(10), at(35)])
  })

  it('补回的版本没有事实时间：没有地方画，不列', () => {
    const recovered = version('r1', 35, 35, { kind: 'recovered' })
    expect(timelineLane(current(), { versions: [recovered], isComplete: true }).recovered).toEqual([])
  })

  it('不认识的版本种类照普通的段画，不特殊处理', () => {
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [version('v1', 0, 10, { kind: 'from-the-future' })], isComplete: true })
    expect(spans(lane)).toEqual([['v1', at(0), at(10)], ['now', at(10), null]])
  })

  it('一段带这一版的事实时间；变化原因遮盖密钥、折成一行；名称遮盖密钥', () => {
    const v1 = version('v1', 0, 10, { writes: [write(10, `换了\n密钥 ${FAKE_SECRET.sk}`)], record: { ...version('v1', 0, 10).record, factTime: '2026-03' } })
    const lane = timelineLane(current({ stateSince: at(10), name: `部署 ${FAKE_SECRET.github}`, factTime: '2026-10-20' }), { versions: [v1], isComplete: true })
    expect(lane.segments[0]).toMatchObject({ factTime: '2026-03', reason: `换了 密钥 ${SECRET_MASK}` })
    expect(lane.segments[1]).toEqual({ startedAt: at(10), factTime: '2026-10-20', source: { session: 's-now', at: at(40) } })
    expect(lane.name).toBe(`部署 ${SECRET_MASK}`)
  })
})

describe('出处锚', () => {
  it('当前版和各版的锚都上泳道，按时间先后；版本的锚带版本标识；记忆梦境补的标出来', () => {
    const v1 = version('v1', 0, 10, { anchors: [anchor('s-b', 3, { change: 'corroborate', by: 'dreams' }), anchor('s-a', 0, { change: 'create' })] })
    const lane = timelineLane(current({ stateSince: at(10), sourceTrail: [anchor('s-now', 12)] }), { versions: [v1], isComplete: true })
    expect(lane.anchors).toEqual([
      { at: at(0), session: 's-a', change: 'create', isDreams: false, versionId: 'v1' },
      { at: at(3), session: 's-b', change: 'corroborate', isDreams: true, versionId: 'v1' },
      { at: at(12), session: 's-now', change: 'state-change', isDreams: false },
    ])
  })

  it('同一会话同一事件范围的锚只画一次（留新的那一版的）', () => {
    const shared = anchor('s-same', 5)
    const v1 = version('v1', 0, 10, { anchors: [shared] })
    const lane = timelineLane(current({ stateSince: at(10), sourceTrail: [shared] }), { versions: [v1], isComplete: true })
    expect(lane.anchors).toEqual([{ at: at(5), session: 's-same', change: 'state-change', isDreams: false }])
  })

  it('每一版的出处各自留着：旧版和当前版是同一个出处时，点上只画一次，两版都还记得自己的出处', () => {
    const shared = anchor('s-same', 5)
    const v1 = version('v1', 0, 10, { anchors: [shared] })
    const lane = timelineLane(current({ stateSince: at(10), sourceTrail: [shared] }), { versions: [v1], isComplete: true })
    expect(lane.anchors).toHaveLength(1)
    expect(lane.segments.map(s => s.source)).toEqual([{ session: 's-same', at: at(5) }, { session: 's-same', at: at(5) }])
  })

  it('一版的出处是它记录上的出处（出处清单的头一个）；补回的版本也带；会话 id 遮盖密钥', () => {
    const v1 = version('v1', 0, 10, { anchors: [anchor('s-new', 8), anchor('s-old', 2)] })
    const recovered = version('r1', 35, 35, { kind: 'recovered', record: { ...version('r1', 35, 35, { anchors: [anchor(`s ${FAKE_SECRET.github}`, 35)] }).record, factTime: '2025-06' } })
    const lane = timelineLane(current({ stateSince: at(10) }), { versions: [v1, recovered], isComplete: true })
    expect(lane.segments[0]!.source).toEqual({ session: 's-new', at: at(8) })
    expect(lane.recovered[0]!.source).toEqual({ session: `s ${SECRET_MASK}`, at: at(35) })
  })

  it('出处会话 id 里手写的密钥遮盖后才给界面', () => {
    const lane = timelineLane(current({ sourceTrail: [anchor(`s ${FAKE_SECRET.github}`, 40)] }), { versions: [], isComplete: true })
    expect(lane.anchors[0]!.session).toBe(`s ${SECRET_MASK}`)
  })
})
