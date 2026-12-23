import { describe, expect, it } from 'vitest'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { CheckupCandidate } from '../../src/governance/checkup-candidates.ts'
import { evidenceOf, rulesToCarry } from '../../src/governance/checkup-evidence.ts'
import { batchMembers, memberCopyKey, modelContext, REFRESH_AFTER_MS, type FindingsRow } from '../../src/governance/checkup-plan.ts'
import { fitsCheckupBatch, packCheckupRound, planCheckupRun } from '../../src/governance/checkup-batches.ts'
import { semanticMemoryLine, SEMANTIC_BATCH_TOKEN_BUDGET, SEMANTIC_PROMPT_VERSION } from '../../src/governance/semantic-scan.ts'
import { estimateTokens, tokenTenths } from '../../src/snapshot.ts'
import { record } from '../helpers/record.ts'

function memory(id: string, tokens: number) {
  const base = record({ id, content: '' })
  // 按十分之一 token 补齐，单个汉字占六份，向下取整后整行恰好落在指定的 token 数。
  const missing = tokens * 10 - tokenTenths(semanticMemoryLine(base))
  return { ...base, content: '字'.repeat(Math.floor(missing / 6)) }
}

describe('一轮的可见记忆', () => {
  it('估算恰好装满一批仍走原路径，多一个 token 就改用候选', () => {
    const a = memory('a', 10_000)
    const b = memory('b', 20_000)
    expect([a, b].reduce((n, r) => n + estimateTokens(semanticMemoryLine(r)), 0)).toBe(SEMANTIC_BATCH_TOKEN_BUDGET)
    expect(fitsCheckupBatch([a, b])).toBe(true)
    expect(fitsCheckupBatch([a, memory('b', 20_001)])).toBe(false)
  })
})

const model = modelContext(SEMANTIC_PROMPT_VERSION, {})
const now = REFRESH_AFTER_MS + 100

function row(records: MemoryRecord[], checkedAt = now): FindingsRow {
  return {
    key: records.map(r => r.id).join(','), members: batchMembers(records), checkedAt,
    result: { model, rules: [], missed: [], findings: [], scanStartedAt: checkedAt },
  }
}

function pair(a: MemoryRecord, b: MemoryRecord, score: number, isRequired = false): CheckupCandidate {
  const [left, right] = [memberCopyKey(a), memberCopyKey(b)].sort()
  return { left, right, score, isRequired, sources: [isRequired ? 'link' : 'keyword'] }
}

function pack(records: MemoryRecord[], candidates: CheckupCandidate[], rows: FindingsRow[], recheckBefore = 0, delegated?: ReadonlySet<string>) {
  const current = new Map(batchMembers(records))
  const carry = rulesToCarry({
    records, current, scope: { kind: 'global' }, files: { kind: 'none' }, isRouteAllowed: true, entries: [], history: [],
  })
  const evidence = evidenceOf({ rows, current, carry, model, recheckBefore, rules: new Map() })
  return packCheckupRound({ records, candidates, evidence, now, delegated })
}

describe('按一轮的证据组批', () => {
  const [a, b, c, d, e] = [...'abcde'].map(id => memory(id, 10_000))
  const ids = (batches: ReturnType<typeof pack>) => batches.map(batch => [batch.kind, batch.records.map(r => r.id).sort().join('')])

  it('只改一条时必查先带必带对，再带高分候选，别人的待比另装', () => {
    const before = row([{ ...a, factTime: '2026-11' }, b, c])
    const candidates = [pair(d, e, 9), pair(a, b, 8), pair(a, e, 7), pair(a, c, 1, true)]
    expect(ids(pack([a, b, c, d, e], candidates, [before, row([d]), row([e])]))).toEqual([
      ['required', 'abc'], ['pending', 'ade'],
    ])
  })

  it('必带组合一批装不下时每批都带上共同一端，两端各自查过也要比', () => {
    const records = [a, b, c, d, e]
    const candidates = [pair(a, b, 4, true), pair(a, c, 3, true), pair(a, d, 2, true), pair(a, e, 1, true)]
    const rows = records.map(r => row([r]))
    expect(ids(pack(records, candidates, rows))).toEqual([['required', 'abc'], ['required', 'ade']])
    expect(ids(pack(records, candidates, [...rows, row([a, b, c])]))).toEqual([['required', 'ade']])
  })

  it('全部重查只认水位起的证据，冷启动先按候选聚在一起，每条自身只装一次', () => {
    const large = memory('z', 31_000)
    const records = [a, large, b, c, d, e]
    const candidates = [pair(a, d, 9), pair(a, e, 8), pair(a, c, 7), pair(d, e, 6), pair(b, c, 5)]
    const rows = [row([a, d, e], 100), row([a, b, c], 100), row([large], 100)]
    expect(ids(pack(records, candidates, rows, 100))).toEqual([])
    const cold = pack(records, candidates, rows, 101)
    expect(ids(cold).filter(([kind]) => kind === 'required').map(([, members]) => members).sort()).toEqual(['ade', 'bc', 'z'])
    expect(ids(cold).filter(([kind]) => kind === 'pending')).toEqual([['pending', 'ac']])
    expect(ids(cold)).toEqual(ids(pack(records, candidates, [])))
  })

  it('必查记忆合起来装得下一批时，先全部放进同一批，候选只补空位、装不下的进待比', () => {
    const candidates = [pair(a, d, 3), pair(c, d, 2), pair(b, e, 1)]
    expect(ids(pack([a, b, c, d, e], candidates, [row([d, e])]))).toEqual([['required', 'abc'], ['pending', 'acd'], ['pending', 'be']])
  })

  it('必查记忆合起来装得下一批时，必查批数和它们各自带多少候选无关', () => {
    const changed = [...'abcd'].map(id => memory(`m${id}`, 1_000))
    for (const count of [0, 4, 12]) {
      const others = changed.flatMap(m => Array.from({ length: count }, (_, i) => memory(`${m.id}-o${i}`, 2_500)))
      const candidates = changed.flatMap((m, k) => others.slice(k * count, (k + 1) * count).map((o, i) => pair(m, o, 100 - i)))
      const batches = pack([...changed, ...others], candidates, others.map(o => row([o])))
      expect(batches.filter(batch => batch.kind === 'required')).toHaveLength(1)
      expect(batches[0].records.slice(0, 4).map(r => r.id)).toEqual(changed.map(m => m.id))
    }
  })

  it('改过的记忆各带必带组合时，必查批数也和每条带多少候选无关', () => {
    const changed = [...'abcd'].map(id => memory(`m${id}`, 1_000))
    const links = changed.map(m => memory(`${m.id}-link`, 1_000))
    for (const count of [0, 4, 12]) {
      const others = changed.flatMap(m => Array.from({ length: count }, (_, i) => memory(`${m.id}-o${i}`, 2_500)))
      const candidates = changed.flatMap((m, k) => [
        pair(m, links[k], 200, true),
        ...others.slice(k * count, (k + 1) * count).map((o, i) => pair(m, o, 100 - i)),
      ])
      const batches = pack([...changed, ...links, ...others], candidates, [...links, ...others].map(o => row([o])))
      expect(batches.filter(batch => batch.kind === 'required')).toHaveLength(1)
    }
  })

  it('必带组合要换批时，后面的批只补本批成员自己的候选', () => {
    const s = memory('s', 1_000)
    const o = memory('o', 2_000)
    const [p, q, m, n] = [...'pqmn'].map(id => memory(id, 14_000))
    const candidates = [pair(p, q, 9, true), pair(m, n, 8, true), pair(s, o, 1)]
    const rows = [o, p, q, m, n].map(r => row([r]))
    expect(ids(pack([s, o, p, q, m, n], candidates, rows))).toEqual([['required', 'pqs'], ['required', 'mn'], ['pending', 'os']])
  })

  it('交给全局轮的副本不排自身检查、不刷新自身，它牵涉的组合照旧比', () => {
    const stale = now - REFRESH_AFTER_MS - 1
    const delegated = new Set([memberCopyKey(a), memberCopyKey(b)])
    expect(ids(pack([a, b, c], [], [row([b], stale)], 0, delegated))).toEqual([['required', 'c']])
    expect(ids(pack([a, b, c], [pair(a, c, 1)], [row([c])], 0, delegated))).toEqual([['pending', 'ac']])
  })

  it('没比过的必带组合，两端各自的其他候选也排在高分待比之前', () => {
    const [x, y, z, u, v] = [...'xyzuv'].map(id => memory(id, 15_000))
    const candidates = [pair(u, v, 9), pair(x, y, 5, true), pair(x, z, 1)]
    const rows = [x, y, z, u, v].map(r => row([r]))
    expect(ids(pack([x, y, z, u, v], candidates, rows))).toEqual([['required', 'xy'], ['pending', 'xz'], ['pending', 'uv']])
  })

  it('必查记忆装不下的普通组合排在高分待比之前，下一次按当时的证据重新排序', () => {
    const records = [...'abcdefg'].map(id => memory(id, 15_000))
    const [x, y, z, u, v, m, n] = records
    const candidates = [pair(u, v, 9), pair(m, n, 8), pair(x, y, 2), pair(x, z, 1)]
    const rows = records.slice(1).map(r => row([r]))
    const first = pack(records, candidates, rows)
    expect(ids(first)).toEqual([['required', 'ab'], ['pending', 'ac'], ['pending', 'de'], ['pending', 'fg']])
    expect(ids(pack(records, candidates, [...rows, row(first[0].records)]))).toEqual([
      ['pending', 'de'], ['pending', 'fg'], ['pending', 'ac'],
    ])
  })

  it('按最新的证据刷新超过三十天的组合和孤立记忆，刚满三十天的留到下次', () => {
    const z = memory('z', 30_000)
    const candidates = [pair(a, b, 3, true), pair(b, c, 2)]
    const rows = [row([a, b], 50), row([b, c], 10), row([b, c], 100), row([d], 99), row([e], 100), row([z], 1)]
    const batches = pack([a, b, c, d, e, z], candidates, rows)
    expect(ids(batches)).toEqual([['refresh', 'z'], ['refresh', 'abd']])
    expect(batches.map(batch => batch.kind === 'refresh' && batch.checkedAt)).toEqual([1, 50])
  })

  it('待比批先带同一条记忆的候选，同屏顺带比过的组合不再发', () => {
    const records = [a, b, c, d, e]
    const candidates = [pair(a, b, 4), pair(c, d, 3), pair(a, e, 2), pair(b, e, 1)]
    expect(ids(pack(records, candidates, records.map(r => row([r]))))).toEqual([['pending', 'abe'], ['pending', 'cd']])
  })

  it('必带两端都查过时也先放它们的候选，必查还有空位就接着放其他必查', () => {
    const records = [a, b, c, d, e]
    const rows = records.map(r => row([r]))
    const candidates = [pair(d, e, 9), pair(b, c, 2), pair(a, b, 1, true)]
    expect(ids(pack(records, candidates, rows))).toEqual([['required', 'abc'], ['pending', 'de']])
    expect(ids(pack(records, [pair(a, b, 1, true)], rows.slice(0, 4)))).toEqual([['required', 'abe']])
  })

  it('必查有空位也不填无关的待比，只按计划发出一部分后，每个没同屏的组合仍在下一轮', () => {
    const records = [a, b, c, d, e]
    const candidates = [pair(b, c, 4), pair(d, e, 3), pair(b, d, 2), pair(c, e, 1)]
    const rows = records.slice(1).map(r => row([r]))
    const batches = pack(records, candidates, rows)
    expect(ids(batches)[0]).toEqual(['required', 'a'])
    const rounds = [{ round: 'global', lastCompletedAt: null, batches: batches.map(batch => ({ ...batch, cost: 1 })) }]
    const plan = planCheckupRun({ rounds, cap: 2 })
    expect(plan.stoppedAt).toBe('pending')
    const sent = plan.steps.flatMap(step => step.kind === 'batch' ? [batches[step.index]] : [])
    const rest = pack(records, candidates, [...rows, ...sent.map(batch => row(batch.records))])
    expect(rest.length).toBeGreaterThan(0)
    expect(rest.every(batch => batch.kind === 'pending')).toBe(true)
    for (const list of [batches, [...sent, ...rest]]) {
      const screens = list.map(batch => {
        const copies = new Set(batch.records.map(memberCopyKey))
        expect(copies.size).toBe(batch.records.length)
        expect(batch.records.reduce((sum, r) => sum + estimateTokens(semanticMemoryLine(r)), 0)).toBeLessThanOrEqual(SEMANTIC_BATCH_TOKEN_BUDGET)
        return copies
      })
      for (const p of candidates) expect(screens.some(set => set.has(p.left) && set.has(p.right))).toBe(true)
    }
  })

  it('待比批顺带同屏的旧组合不再另发刷新批', () => {
    const candidates = [pair(a, b, 3), pair(a, c, 2), pair(b, c, 1)]
    const rows = [row([a, b], 1), row([c, d])]
    expect(ids(pack([a, b, c, d], candidates, rows))).toEqual([['pending', 'abc']])
  })

  it('共同端排在副本键右边时，待比批也先放它牵涉的组合', () => {
    const f = memory('f', 10_000)
    const records = [a, b, c, d, e, f]
    const candidates = [pair(a, b, 9), pair(c, f, 8), pair(d, f, 7), pair(a, f, 6), pair(e, f, 5)]
    expect(ids(pack(records, candidates, records.slice(0, 5).map(r => row([r]))))).toEqual([
      ['required', 'cdf'], ['pending', 'aef'], ['pending', 'ab'],
    ])
  })
})

describe('整次体检的计划', () => {
  const required = { kind: 'required', cost: 10 } as const
  const pending = { kind: 'pending', cost: 20 } as const
  const refresh = { kind: 'refresh', cost: 30, checkedAt: 2 } as const
  const crossWs = { isHit: false, cost: 5 }
  const rounds = [
    { round: '/z', lastCompletedAt: 1, batches: [required, pending, pending] },
    { round: '/b', lastCompletedAt: null, batches: [required, pending, { ...refresh, checkedAt: 1 }] },
    { round: 'global', lastCompletedAt: null, batches: [required, required, pending, pending, refresh] },
    { round: '/a', lastCompletedAt: null, batches: [required] },
  ]
  const step = (round: string, index: number, isRefresh = false) => ({ kind: 'batch', round, index, isRefresh })
  const steps = [
    step('global', 0), step('/a', 0), step('/b', 0), step('/z', 0), step('global', 1),
    { kind: 'cross-ws' },
    step('global', 2), step('/b', 1), step('/z', 1), step('global', 3), step('/z', 2),
    step('/b', 2, true), step('global', 4, true),
  ]

  it('必查和待比分别按轮交替取，中间排跨项目比较，最后按证据从旧到新刷新', () => {
    expect(planCheckupRun({ rounds, crossWs, cap: 215 })).toEqual({ steps, isCapped: false, stoppedAt: null })
  })

  it.each([
    [10, 1, 'required', true], [54, 5, 'cross-ws', true],
    [55, 6, 'pending', false], [95, 8, 'pending', false], [214, 12, 'refresh', false],
  ] as const)('累计上限为 %i 时只发前 %i 批，停在 %s，只有前两档算到上限', (cap, count, stoppedAt, isCapped) => {
    expect(planCheckupRun({ rounds, crossWs, cap })).toEqual({ steps: steps.slice(0, count), stoppedAt, isCapped })
  })

  it('整次只有首批豁免上限，跨项目命中不占首批，刷新从不豁免', () => {
    const cap = 1
    const one = (batches: (typeof pending | typeof refresh)[]) => [{ round: 'global', lastCompletedAt: null, batches }]
    expect(planCheckupRun({ rounds, cap })).toEqual({ steps: [steps[0]], stoppedAt: 'required', isCapped: true })
    expect(planCheckupRun({ rounds: one([pending]), crossWs, cap })).toEqual({
      steps: [{ kind: 'cross-ws' }], stoppedAt: 'pending', isCapped: false,
    })
    expect(planCheckupRun({ rounds: one([pending, pending]), crossWs: { ...crossWs, isHit: true }, cap })).toEqual({
      steps: [step('global', 0)], stoppedAt: 'pending', isCapped: false,
    })
    expect(planCheckupRun({ rounds: one([refresh]), cap })).toEqual({ steps: [], stoppedAt: 'refresh', isCapped: false })
  })
})
