import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  DAY_MS, HISTORY_RETENTION_DEFAULTS, RETENTION_MS, resolveDreamSessionRetention, resolveHistoryRetention, resolveRetentionMs, retentionMsReader, versionsToThin,
  type HistoryRetention, type ThinCandidate,
} from '../../src/retention.ts'
import { interleaveRuns, interleaveSeed } from '../helpers/interleave.ts'

// 保留天数、历史保留规则的校验和清理规则：纯函数，固定时钟（时刻都按「第几天」写，不碰真实时间）。

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const v = (versionId: string, endedAt: number, isPremise = false, writtenAt?: number): ThinCandidate => ({ versionId, endedAt, writtenAt, isPremise })
const cleanup = (keepAllDays = 14): HistoryRetention => ({ mode: 'cleanup', keepAllDays })
const KEEP_ALL: HistoryRetention = { mode: 'keep-all' }

describe('梦境会话的保留（brewingDreams.sessionRetention、keepSessions）', () => {
  it.each(['archive', 'recent', 'all'])('认得的留法 %s 和正整数的场数原样用', (mode) => {
    expect(resolveDreamSessionRetention(mode, 3)).toEqual({ mode, kept: 3, badKeys: [] })
  })
  it.each(['never', '', undefined, 1])('不认识的留法 %s 按只留最近几场，场数照用', (mode) => {
    expect(resolveDreamSessionRetention(mode, 3)).toEqual({ mode: 'recent', kept: 3, badKeys: ['sessionRetention'] })
  })
  it.each([0, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, '3', undefined])('场数 %s 不能用，按 5 场', (kept) => {
    expect(resolveDreamSessionRetention('recent', kept)).toEqual({ mode: 'recent', kept: 5, badKeys: ['keepSessions'] })
  })
  it.each([[100, 100], [101, 100], [5000, 100]])('场数 %s 按 %s 场，超过上限不算坏值', (kept, used) => {
    expect(resolveDreamSessionRetention('recent', kept)).toEqual({ mode: 'recent', kept: used, badKeys: [] })
  })
})

describe('保留天数（retention.days）', () => {
  it('有限的数且不小于 1：按它折算成毫秒，小数天照算，不带说明', () => {
    expect(resolveRetentionMs(30)).toEqual({ ms: 30 * 86_400_000 })
    expect(resolveRetentionMs(1)).toEqual({ ms: 86_400_000 })
    expect(resolveRetentionMs(1.5)).toEqual({ ms: 1.5 * 86_400_000 })
  })

  it('0、负数、小于 1、NaN、无穷、字符串、缺省：按 14 天并给出说明', () => {
    for (const bad of [0, -3, 0.5, Number.NaN, Number.POSITIVE_INFINITY, '30', undefined, null]) {
      const resolved = resolveRetentionMs(bad)
      expect(resolved.ms).toBe(1_209_600_000)
      expect(resolved.problem).toEqual(expect.stringContaining('retention.days'))
    }
    expect(RETENTION_MS).toBe(14 * DAY_MS)
  })

  it('读取器每次现读配置；同一个坏值只记一次 warn，换成别的坏值再记一次', () => {
    const warns: string[] = []
    let days: unknown = 30
    const read = retentionMsReader(() => days, message => { warns.push(message) })
    expect(read()).toBe(30 * DAY_MS)
    days = 0
    expect(read()).toBe(RETENTION_MS)
    expect(read()).toBe(RETENTION_MS)
    expect(warns).toHaveLength(1)
    days = -1
    expect(read()).toBe(RETENTION_MS)
    expect(warns).toHaveLength(2)
    days = 7
    expect(read()).toBe(7 * DAY_MS)
    days = 0
    read()
    expect(warns).toHaveLength(3)
  })
})

describe('历史保留配置（history.*）', () => {
  it('缺省全部保留：清理开关默认关，保留期默认 14 天', () => {
    expect(HISTORY_RETENTION_DEFAULTS).toEqual({ cleanupOldVersions: false, keepAllDays: 14 })
    expect(resolveHistoryRetention(HISTORY_RETENTION_DEFAULTS)).toEqual({ ok: true, retention: { mode: 'keep-all' } })
  })

  it('开关关着：天数写坏了也照样全部保留，不报问题', () => {
    expect(resolveHistoryRetention({ cleanupOldVersions: false, keepAllDays: -1 })).toEqual({ ok: true, retention: { mode: 'keep-all' } })
  })

  it('开关打开：按配置的天数清理，小数天照用', () => {
    expect(resolveHistoryRetention({ cleanupOldVersions: true, keepAllDays: 3 })).toEqual({ ok: true, retention: { mode: 'cleanup', keepAllDays: 3 } })
    expect(resolveHistoryRetention({ cleanupOldVersions: true, keepAllDays: 2.5 })).toEqual({ ok: true, retention: { mode: 'cleanup', keepAllDays: 2.5 } })
  })

  it('开关打开、天数不是有限正数：不能用，不退回缺省', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '7', null, undefined]) {
      expect(resolveHistoryRetention({ cleanupOldVersions: true, keepAllDays: bad })).toEqual({ ok: false, problem: expect.stringContaining('history.keepAllDays') })
    }
  })
})

describe('清理规则', () => {
  const NOW = at(100)

  it('全部保留：一版都不删', () => {
    expect(versionsToThin([v('a', at(1)), v('b', at(50))], KEEP_ALL, NOW)).toEqual([])
  })

  it('打开清理：超过保留期的删，期内的留，不再特殊保留第一版或每段时间的代表，按先后列出', () => {
    // 30 天前起每 8 天一版：第 70、78、86、94 天；保留期 14 天，边界在第 86 天
    const candidates = [v('d70', at(70)), v('d78', at(78)), v('d86', at(86, 1)), v('d94', at(94))]
    expect(versionsToThin(candidates, cleanup(), NOW)).toEqual(['d70', 'd78'])
  })

  it('保留期按配置的天数算：3 天时第 97 天以前的都删', () => {
    const candidates = [v('d70', at(70)), v('d96', at(96)), v('d97', at(97, 1)), v('d99', at(99))]
    expect(versionsToThin(candidates, cleanup(3), NOW)).toEqual(['d70', 'd96'])
  })

  it('被引用为前提的版本不删', () => {
    expect(versionsToThin([v('old', at(10), true), v('older', at(5))], cleanup(), NOW)).toEqual(['older'])
  })

  it('保留期边界上（恰好 now − 保留期）的那版留下', () => {
    expect(versionsToThin([v('edge', NOW - 14 * DAY_MS), v('before', NOW - 14 * DAY_MS - 1)], cleanup(), NOW)).toEqual(['before'])
  })

  it('年龄从结束时间和写下时间里较晚的那个算：今天写下、结束时间在 30 天前的补回版本不删', () => {
    const backfilled = v('backfilled', at(70), false, at(100))
    const oldWrite = v('old-write', at(70), false, at(75))
    expect(versionsToThin([backfilled, oldWrite], cleanup(), NOW)).toEqual(['old-write'])
  })

  it('写下时间早于结束时间时按结束时间算', () => {
    expect(versionsToThin([v('x', at(95), false, at(10))], cleanup(), NOW)).toEqual([])
  })

  it('同一刻结束的几版按版本 id 排；候选没排序也一样', () => {
    const candidates = [v('x-03', at(50)), v('y', at(99)), v('x-01', at(50)), v('x-02', at(50))]
    expect(versionsToThin(candidates, cleanup(), NOW)).toEqual(['x-01', 'x-02', 'x-03'])
  })

  it('没有候选：返回空', () => {
    expect(versionsToThin([], cleanup(), NOW)).toEqual([])
  })
})

describe('清理规则的不变量（随机版本链）', () => {
  // 种子：缺省固定（helpers/interleave.ts），PM_INTERLEAVE_SEED 覆盖；轮数缺省 60，PM_INTERLEAVE_RUNS 覆盖
  const RUNS = interleaveRuns(60)
  const chainArb = fc.uniqueArray(
    fc.record({ day: fc.integer({ min: 0, max: 120 }), hour: fc.integer({ min: 0, max: 23 }), isPremise: fc.boolean(), writtenDay: fc.option(fc.integer({ min: 0, max: 160 }), { nil: undefined }) }),
    { minLength: 0, maxLength: 24, selector: c => `${c.day}-${c.hour}` },
  ).map(items => items.map((c, i) => v(`v${String(i).padStart(2, '0')}`, at(c.day, c.hour), c.isPremise, c.writtenDay === undefined ? undefined : at(c.writtenDay))))
  const daysArb = fc.integer({ min: 1, max: 30 })
  const ruleArb = daysArb.map(cleanup)
  const earlier = (a: ThinCandidate, b: ThinCandidate) => a.endedAt - b.endedAt || (a.versionId < b.versionId ? -1 : 1)

  it('删的都在候选里、按先后排；恰好删掉不是前提、结束时间和写下时间都早于保留期的那些', () => {
    fc.assert(fc.property(chainArb, daysArb, fc.integer({ min: 60, max: 160 }), (candidates, days, nowDay) => {
      const now = at(nowDay)
      const removed = versionsToThin(candidates, cleanup(days), now)
      const removedSet = new Set(removed)
      expect(removedSet.size).toBe(removed.length)
      const sorted = [...candidates].sort(earlier).map(c => c.versionId)
      expect(removed).toEqual(sorted.filter(id => removedSet.has(id)))
      const keepFrom = now - days * DAY_MS
      for (const c of candidates) {
        const isExpired = !c.isPremise && c.endedAt < keepFrom && (c.writtenAt === undefined || c.writtenAt < keepFrom)
        expect(removedSet.has(c.versionId), c.versionId).toBe(isExpired)
      }
    }), { seed: interleaveSeed(), numRuns: RUNS })
  })

  it('先在 t1 清理、再在 t2 ≥ t1 清理剩下的，等于直接在 t2 清理一次；同一时刻再算一次什么都不删', () => {
    fc.assert(fc.property(chainArb, ruleArb, fc.integer({ min: 60, max: 120 }), fc.integer({ min: 0, max: 40 }), (candidates, rule, day1, gap) => {
      const [t1, t2] = [at(day1), at(day1 + gap)]
      const afterFirst = new Set(versionsToThin(candidates, rule, t1))
      const remaining = candidates.filter(c => !afterFirst.has(c.versionId))
      const afterSecond = new Set(versionsToThin(remaining, rule, t2))
      const twoStep = remaining.filter(c => !afterSecond.has(c.versionId)).map(c => c.versionId).sort()
      const oneShotRemoved = new Set(versionsToThin(candidates, rule, t2))
      const oneShot = candidates.filter(c => !oneShotRemoved.has(c.versionId)).map(c => c.versionId).sort()
      expect(twoStep).toEqual(oneShot)
      const settled = candidates.filter(c => !oneShotRemoved.has(c.versionId))
      expect(versionsToThin(settled, rule, t2)).toEqual([])
    }), { seed: interleaveSeed(), numRuns: RUNS })
  })
})
