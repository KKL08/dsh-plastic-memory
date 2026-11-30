import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  DAY_MS, RETENTION_MS, resolveHistoryRetention, resolveRetentionMs, retentionMsReader, versionsToThin,
  type HistoryRetention, type ThinCandidate,
} from '../src/retention.ts'
import { interleaveRuns, interleaveSeed } from './helpers/interleave.ts'

// 保留天数、历史保留规则的校验和疏化规则：纯函数，固定时钟（时刻都按「第几天」写，不碰真实时间）。

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const v = (versionId: string, endedAt: number, isPremise = false): ThinCandidate => ({ versionId, endedAt, isPremise })
const thinned = (keepAllDays = 14, thinEveryDays = 7): HistoryRetention => ({ mode: 'thinned', keepAllDays, thinEveryDays })
const raw = (partial: Partial<Record<'retention' | 'keepAllDays' | 'thinEveryDays' | 'keepRecent', unknown>> = {}) =>
  ({ retention: 'thinned', keepAllDays: 14, thinEveryDays: 7, keepRecent: 20, ...partial })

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
  it('缺省值是疏化：全留期 14 天、每 7 天留一版', () => {
    expect(resolveHistoryRetention(raw())).toEqual({ ok: true, retention: { mode: 'thinned', keepAllDays: 14, thinEveryDays: 7 } })
  })

  it('三种模式各自只带用得到的数', () => {
    expect(resolveHistoryRetention(raw({ retention: 'all' }))).toEqual({ ok: true, retention: { mode: 'all' } })
    expect(resolveHistoryRetention(raw({ retention: 'recent', keepRecent: 5 }))).toEqual({ ok: true, retention: { mode: 'recent', keepRecent: 5 } })
    expect(resolveHistoryRetention(raw({ keepAllDays: 2.5, thinEveryDays: 0.5 }))).toEqual({ ok: true, retention: { mode: 'thinned', keepAllDays: 2.5, thinEveryDays: 0.5 } })
  })

  it('不认识的模式（含不是字符串）：不能用，不退回缺省', () => {
    for (const mode of ['weekly', 'Thinned', '', 3, undefined]) {
      const resolved = resolveHistoryRetention(raw({ retention: mode }))
      expect(resolved).toEqual({ ok: false, problem: expect.stringContaining('history.retention') })
    }
  })

  it('疏化模式的全留期或间隔不是有限正数：不能用', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '7', null]) {
      expect(resolveHistoryRetention(raw({ keepAllDays: bad }))).toEqual({ ok: false, problem: expect.stringContaining('history.keepAllDays') })
      expect(resolveHistoryRetention(raw({ thinEveryDays: bad }))).toEqual({ ok: false, problem: expect.stringContaining('history.thinEveryDays') })
    }
  })

  it('只留最近模式的版数不是不小于 1 的整数：不能用', () => {
    for (const bad of [0, -2, 2.5, Number.NaN, '20', null]) {
      expect(resolveHistoryRetention(raw({ retention: 'recent', keepRecent: bad }))).toEqual({ ok: false, problem: expect.stringContaining('history.keepRecent') })
    }
  })

  it('只校验所选模式用得到的项：别的项写坏了不影响', () => {
    expect(resolveHistoryRetention(raw({ retention: 'recent', keepRecent: 3, keepAllDays: -1, thinEveryDays: 'x' })))
      .toEqual({ ok: true, retention: { mode: 'recent', keepRecent: 3 } })
    expect(resolveHistoryRetention(raw({ keepRecent: 0 }))).toEqual({ ok: true, retention: { mode: 'thinned', keepAllDays: 14, thinEveryDays: 7 } })
    expect(resolveHistoryRetention(raw({ retention: 'all', keepAllDays: 0, thinEveryDays: 0, keepRecent: 0 }))).toEqual({ ok: true, retention: { mode: 'all' } })
  })
})

describe('疏化规则', () => {
  // 间隔 7 天：第 49–55 天是一个间隔，56–62 天是下一个，84–90 天又一个；now 在第 100 天，全留期 14 天的边界是第 86 天
  const NOW = at(100)
  const chain = () => [
    v('a1', at(50, 1)), v('a2', at(50, 12)), v('a3', at(51)), v('a4', at(55)),
    v('b1', at(57)), v('b2', at(60)),
    v('c1', at(85)), v('c2', at(87)), v('c3', at(99)),
  ]

  it('全部保留：一版都不删', () => {
    expect(versionsToThin(chain(), { mode: 'all' }, NOW)).toEqual([])
  })

  it('疏化：第一版、全留期内的、每个间隔里最新的留下，其余按先后列出', () => {
    // a1 第一版；a4 是第 49–55 天里最新的；b2 是 56–62 天里最新的；c2、c3 在全留期内；
    // c1 所在的 84–90 天里最新的是 c2，c1 删掉
    expect(versionsToThin(chain(), thinned(), NOW)).toEqual(['a2', 'a3', 'b1', 'c1'])
  })

  it('疏化：被引用为前提的版本不删', () => {
    const candidates = chain().map(c => (c.versionId === 'b1' || c.versionId === 'a2' ? { ...c, isPremise: true } : c))
    expect(versionsToThin(candidates, thinned(), NOW)).toEqual(['a3', 'c1'])
  })

  it('疏化：全留期边界上（恰好 now − 全留期）的那版留下', () => {
    const candidates = [v('first', at(10)), v('edge', NOW - 14 * DAY_MS), v('after', NOW - 14 * DAY_MS + 1)]
    expect(versionsToThin(candidates, thinned(), NOW)).toEqual([])
  })

  it('疏化：间隔按固定原点分，不随 now 滑动——now 往后挪几天，已留下的代表不变', () => {
    expect(versionsToThin(chain(), thinned(), at(101))).toEqual(['a2', 'a3', 'b1', 'c1'])
    expect(versionsToThin(chain(), thinned(), at(103))).toEqual(['a2', 'a3', 'b1', 'c1'])
  })

  it('疏化：同一刻结束的几版，版本 id 小的算更早——第一版取它，间隔里最新的取 id 大的', () => {
    const candidates = [v('x-01', at(50)), v('x-02', at(50)), v('x-03', at(50)), v('y', at(99))]
    expect(versionsToThin(candidates, thinned(), NOW)).toEqual(['x-02'])
  })

  it('疏化：候选没排序也一样，结果按先后排', () => {
    const shuffled = [...chain()].reverse()
    expect(versionsToThin(shuffled, thinned(), NOW)).toEqual(['a2', 'a3', 'b1', 'c1'])
  })

  it('只留最近：留最新的几版，被引用为前提的另外留、不占名额，第一版不特殊', () => {
    const candidates = [v('r1', at(10)), v('r2', at(20)), v('r3', at(30), true), v('r4', at(40)), v('r5', at(50))]
    expect(versionsToThin(candidates, { mode: 'recent', keepRecent: 2 }, NOW)).toEqual(['r1', 'r2'])
  })

  it('只留最近：版数不超过名额时一版不删', () => {
    expect(versionsToThin([v('r1', at(10)), v('r2', at(20))], { mode: 'recent', keepRecent: 2 }, NOW)).toEqual([])
  })

  it('没有候选：返回空', () => {
    expect(versionsToThin([], thinned(), NOW)).toEqual([])
    expect(versionsToThin([], { mode: 'recent', keepRecent: 1 }, NOW)).toEqual([])
  })
})

describe('疏化规则的不变量（随机版本链）', () => {
  // 种子：缺省固定（helpers/interleave.ts），PM_INTERLEAVE_SEED 覆盖；轮数缺省 60，PM_INTERLEAVE_RUNS 覆盖
  const RUNS = interleaveRuns(60)
  const chainArb = fc.uniqueArray(
    fc.record({ day: fc.integer({ min: 0, max: 120 }), hour: fc.integer({ min: 0, max: 23 }), isPremise: fc.boolean() }),
    { minLength: 0, maxLength: 24, selector: c => `${c.day}-${c.hour}` },
  ).map(items => items.map((c, i) => v(`v${String(i).padStart(2, '0')}`, at(c.day, c.hour), c.isPremise)))
  const ruleArb = fc.oneof(
    fc.record({ mode: fc.constant('thinned' as const), keepAllDays: fc.integer({ min: 1, max: 30 }), thinEveryDays: fc.integer({ min: 1, max: 14 }) }),
    fc.record({ mode: fc.constant('recent' as const), keepRecent: fc.integer({ min: 1, max: 10 }) }),
  )
  const earlier = (a: ThinCandidate, b: ThinCandidate) => a.endedAt - b.endedAt || (a.versionId < b.versionId ? -1 : 1)

  it('删的都在候选里、按先后排；被引用为前提的一版不删；疏化模式下第一版、全留期内的不删，每个间隔恰好留下它最新的那版', () => {
    fc.assert(fc.property(chainArb, ruleArb, fc.integer({ min: 60, max: 160 }), (candidates, rule, nowDay) => {
      const now = at(nowDay)
      const removed = versionsToThin(candidates, rule, now)
      const removedSet = new Set(removed)
      expect(removedSet.size).toBe(removed.length)
      const sorted = [...candidates].sort(earlier).map(c => c.versionId)
      expect(removed).toEqual(sorted.filter(id => removedSet.has(id)))
      for (const c of candidates) if (c.isPremise) expect(removedSet.has(c.versionId)).toBe(false)
      if (rule.mode === 'thinned') {
        if (sorted.length > 0) expect(removedSet.has(sorted[0]!)).toBe(false)
        for (const c of candidates) if (c.endedAt >= now - rule.keepAllDays * DAY_MS) expect(removedSet.has(c.versionId)).toBe(false)
        const buckets = new Map<number, ThinCandidate[]>()
        for (const c of candidates) {
          const key = Math.floor(c.endedAt / (rule.thinEveryDays * DAY_MS))
          buckets.set(key, [...(buckets.get(key) ?? []), c])
        }
        for (const members of buckets.values()) {
          const newest = [...members].sort(earlier).at(-1)!
          expect(removedSet.has(newest.versionId)).toBe(false)
        }
      } else {
        const kept = candidates.filter(c => !removedSet.has(c.versionId))
        const newest = [...candidates].sort(earlier).slice(-rule.keepRecent)
        for (const c of newest) expect(removedSet.has(c.versionId)).toBe(false)
        expect(kept.length).toBe(newest.length + candidates.filter(c => c.isPremise && !newest.includes(c)).length)
      }
    }), { seed: interleaveSeed(), numRuns: RUNS })
  })

  it('先在 t1 疏化、再在 t2 ≥ t1 疏化剩下的，等于直接在 t2 疏化一次；同一时刻再算一次什么都不删', () => {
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
