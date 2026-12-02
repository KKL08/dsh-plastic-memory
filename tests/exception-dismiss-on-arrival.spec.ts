import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore, type UpsertInput } from '../src/governance/decisions.ts'
import { kindOf, type DreamsHold, type PendingDecision, type PendingKind } from '../src/governance/schema.ts'
import { InMemoryKvTable } from './helpers/in-memory-kv.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'

// 挂账时例外提示能直接记成已忽略的条件和写法：账本读全、同一对上没有受保护的未决条目、调用方给的判定回真，
// 三者都满足才在这次写入里带上已忽略；否则照常挂成未决卡。只对最终种类是例外的条目生效。

const NOW = 1_800_000_000_000
const PAIR = { memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'] }
const HOLD: DreamsHold = { runId: 'run_1', at: NOW, cause: 'important', fromKind: 'conflict', conclusion: 'c' }

function ledger() {
  const table = new InMemoryKvTable<PendingDecision>()
  return { table, s: new PendingDecisionsStore(table) }
}
const entry = (id: string, extra: Partial<PendingDecision> = {}): PendingDecision => ({ id, ...PAIR, summary: `${id} 的摘要`, firstSeenAt: NOW - 10, fingerprint: 'fp', ...extra })
const report = (canDismiss: boolean, extra: Partial<UpsertInput> = {}): UpsertInput => ({
  kind: 'exception', ...PAIR, summary: '这次报的例外', fingerprint: 'fp', canDismissOnArrival: async () => canDismiss, ...extra,
})
async function seed(table: InMemoryKvTable<PendingDecision>, ...entries: PendingDecision[]) {
  for (const e of entries) await table.put(e.id, e)
}
const all = async (table: InMemoryKvTable<PendingDecision>) => (await table.list()).map(([, e]) => e).sort((a, b) => (a.id < b.id ? -1 : 1))
const DISMISSED = { verdict: 'dismiss', at: NOW }

describe('状态转换：这一对在账本里的样子 × 这次报了能不能直接忽略', () => {
  it('没有条目：能忽略时新建一条已忽略的例外；不能时新建未决卡', async () => {
    const yes = ledger()
    const r = await yes.s.upsert(report(true), NOW)
    expect(r).toMatchObject({ created: true, isDismissedOnArrival: true })
    const [only] = await all(yes.table)
    expect(only).toMatchObject({ kind: 'exception', settled: DISMISSED, summary: '这次报的例外' })
    expect(await all(yes.table)).toHaveLength(1)
    const no = ledger()
    const r2 = await no.s.upsert(report(false), NOW)
    expect(r2.isDismissedOnArrival).toBeUndefined()
    expect(await all(no.table)).toEqual([expect.objectContaining({ kind: 'exception' })])
    expect((await all(no.table))[0]!.settled).toBeUndefined()
  })

  it('普通的未决例外：能忽略时合并后改成已忽略（沿用原 id）；不能时合并、卡留着', async () => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      await seed(table, entry('pd_open', { kind: 'exception' }))
      const r = await s.upsert(report(can), NOW)
      expect(r).toMatchObject({ created: false, entry: { id: 'pd_open' } })
      const rows = await all(table)
      expect(rows.map(e => e.id)).toEqual(['pd_open'])
      expect(rows[0]).toMatchObject({ kind: 'exception', summary: '这次报的例外' })
      expect(rows[0]!.settled).toEqual(can ? DISMISSED : undefined)
    }
  })

  it.each(['conflict', 'missed-change'] as const)('普通的未决 %s：改判成例外；能忽略时同时记成已忽略', async (kind) => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      await seed(table, entry('pd_open', kind === 'conflict' ? {} : { kind, plan: { kind: 'as-versions', current: 'mem_b' } }))
      await s.upsert(report(can), NOW)
      const rows = await all(table)
      expect(rows.map(e => [e.id, kindOf(e)])).toEqual([['pd_open', 'exception']])
      expect(rows[0]!.settled).toEqual(can ? DISMISSED : undefined)
    }
  })

  it('同一对有用户指出的未决卡：一定不忽略，合进用户那条，标记和说明留着，普通重复收掉', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', { kind: 'exception' }), entry('pd_user', { firstSeenAt: NOW - 5, via: 'user', summary: '用户写的说明' }))
    const r = await s.upsert(report(true), NOW)
    expect(r.isDismissedOnArrival).toBeUndefined()
    const rows = await all(table)
    expect(rows.map(e => e.id)).toEqual(['pd_user'])
    expect(rows[0]).toMatchObject({ kind: 'exception', via: 'user', summary: '用户写的说明' })
    expect(rows[0]!.settled).toBeUndefined()
  })

  it('有效的「重要、等你定」：不忽略，种类和方案留着，摘要照常更新', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_held', { kind: 'important-pending', dreamsHold: HOLD, summary: '旧摘要' }))
    const r = await s.upsert(report(true), NOW)
    expect(r.isDismissedOnArrival).toBeUndefined()
    const [held] = await all(table)
    expect(held).toMatchObject({ id: 'pd_held', kind: 'important-pending', dreamsHold: HOLD, summary: '这次报的例外' })
    expect(held!.settled).toBeUndefined()
  })

  it('方案失效、没有用户标记的「重要、等你定」连续重报两次：第一次改成未决例外、不忽略；第二次已无保护，直接忽略', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_held', { kind: 'important-pending', dreamsHold: HOLD, fingerprint: 'old' }))
    const first = await s.upsert(report(true), NOW)
    expect(first.isDismissedOnArrival).toBeUndefined()
    const [afterFirst] = await all(table)
    expect(afterFirst).toMatchObject({ id: 'pd_held', kind: 'exception' })
    expect(afterFirst).not.toHaveProperty('dreamsHold')
    expect(afterFirst!.settled).toBeUndefined()
    const second = await s.upsert(report(true), NOW + 1)
    expect(second).toMatchObject({ isDismissedOnArrival: true, entry: { id: 'pd_held' } })
    expect((await all(table))[0]!.settled).toEqual({ verdict: 'dismiss', at: NOW + 1 })
  })

  it('方案失效、带用户标记的「重要、等你定」连续重报两次：两次都不忽略，标记一直留着', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_held', { kind: 'important-pending', dreamsHold: HOLD, fingerprint: 'old', via: 'user' }))
    for (const at of [NOW, NOW + 1]) {
      const r = await s.upsert(report(true), at)
      expect(r.isDismissedOnArrival).toBeUndefined()
      const [row] = await all(table)
      expect(row).toMatchObject({ id: 'pd_held', via: 'user' })
      expect(row!.settled).toBeUndefined()
    }
  })

  it('同种类已忽略、依据没变：两种情况都不动', async () => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      const dismissed = entry('pd_dismissed', { kind: 'exception', settled: { verdict: 'dismiss', at: NOW - 1 } })
      await seed(table, dismissed)
      const r = await s.upsert(report(can), NOW)
      expect(r).toMatchObject({ settled: true, entry: { id: 'pd_dismissed' } })
      expect(await all(table)).toEqual([dismissed])
    }
  })

  it('同种类已忽略、依据变了：删旧；能忽略时新建一条已忽略的，不能时新建未决卡', async () => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      await seed(table, entry('pd_dismissed', { kind: 'exception', fingerprint: 'old', settled: { verdict: 'dismiss', at: NOW - 1 } }))
      const r = await s.upsert(report(can), NOW)
      expect(r.created).toBe(true)
      const rows = await all(table)
      expect(rows.map(e => e.id)).not.toContain('pd_dismissed')
      expect(rows).toHaveLength(1)
      expect(rows[0]!.settled).toEqual(can ? DISMISSED : undefined)
    }
  })

  it('同种类已忽略、依据变了，另有普通的未决卡：不能忽略时删旧、合进那张卡，不新建', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_dismissed', { kind: 'exception', fingerprint: 'old', settled: { verdict: 'dismiss', at: NOW - 1 } }), entry('pd_open'))
    const r = await s.upsert(report(false), NOW)
    expect(r).toMatchObject({ created: false, entry: { id: 'pd_open' } })
    expect((await all(table)).map(e => [e.id, kindOf(e), e.settled])).toEqual([['pd_open', 'exception', undefined]])
  })

  it.each([
    ['冲突的「不再提醒」', { settled: { verdict: 'dismiss', at: NOW - 1 } }],
    ['冲突的删一方', { settled: { verdict: 'keep-left', at: NOW - 1, snapshotId: 'snap' } }],
    ['冲突上依据已变的排除裁决', { fingerprint: 'old', settled: { verdict: 'keep-both', at: NOW - 1 } }],
  ] as const)('别的种类已结清（%s）：旧的不动，例外另建一条', async (_name, extra) => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      const old = entry('pd_old', extra as Partial<PendingDecision>)
      await seed(table, old)
      const r = await s.upsert(report(can), NOW)
      expect(r.created).toBe(true)
      const rows = await all(table)
      expect(rows.find(e => e.id === 'pd_old')).toEqual(old)
      const fresh = rows.find(e => e.id !== 'pd_old')!
      expect(kindOf(fresh)).toBe('exception')
      expect(fresh.settled).toEqual(can ? DISMISSED : undefined)
    }
  })

  it.each(['keep-both', 'not-conflict', 'exception'] as const)('依据没变的排除裁决（%s）：不挂，什么都不写', async (verdict) => {
    for (const can of [true, false]) {
      const { table, s } = ledger()
      const kept = entry('pd_kept', { settled: { verdict, at: NOW - 1 } })
      await seed(table, kept)
      const r = await s.upsert(report(can), NOW)
      expect(r).toMatchObject({ settled: true, entry: { id: 'pd_kept' } })
      expect(await all(table)).toEqual([kept])
    }
  })
})

describe('不能直接忽略的情形', () => {
  it('账本有读不出的条目：照常挂成未决卡', async () => {
    const { table, s } = ledger()
    table.isComplete = false
    const r = await s.upsert(report(true), NOW)
    expect(r).toMatchObject({ created: true })
    expect(r.isDismissedOnArrival).toBeUndefined()
    expect((await all(table))[0]!.settled).toBeUndefined()
  })

  it('同一对有「重要、等你定」：判定回真也不忽略，判定不会被问', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_held', { kind: 'important-pending', dreamsHold: HOLD }))
    const ask = vi.fn(async () => true)
    await s.upsert(report(true, { canDismissOnArrival: ask }), NOW)
    expect((await all(table))[0]!.settled).toBeUndefined()
    expect(ask).not.toHaveBeenCalled()
  })

  it('没给判定：照常挂成未决卡', async () => {
    const { table, s } = ledger()
    const { canDismissOnArrival: _c, ...plain } = report(true)
    await s.upsert(plain, NOW)
    expect((await all(table))[0]!.settled).toBeUndefined()
  })

  it.each([undefined, 'missed-change'] as Array<PendingKind | undefined>)('判定配在非例外的输入（%s）上不生效', async (kind) => {
    const { table, s } = ledger()
    const { kind: _k, ...rest } = report(true)
    await s.upsert({ ...rest, ...(kind !== undefined ? { kind } : {}) }, NOW)
    expect((await all(table))[0]!.settled).toBeUndefined()
  })
})

describe('一次写下', () => {
  it.each([
    ['新建', [] as PendingDecision[]],
    ['依据变了、删旧后新建', [entry('pd_dismissed', { kind: 'exception', fingerprint: 'old', settled: { verdict: 'dismiss', at: NOW - 1 } })]],
    ['合进已有未决条目', [entry('pd_open', { kind: 'exception' })]],
  ])('%s：这次写下的条目没有不带已忽略的版本，不调 settle', async (_name, seeded) => {
    const { table, s } = ledger()
    await seed(table, ...seeded)
    const writes: PendingDecision[] = []
    const put = table.put.bind(table)
    table.put = async (key, value) => { writes.push(value); await put(key, value) }
    const settle = vi.spyOn(s, 'settle')
    const r = await s.upsert(report(true), NOW)
    expect(r.isDismissedOnArrival).toBe(true)
    const mine = writes.filter(w => w.id === r.entry.id)
    expect(mine.length).toBeGreaterThan(0)
    expect(mine.every(w => w.settled?.verdict === 'dismiss')).toBe(true)
    expect(settle).not.toHaveBeenCalled()
  })
})

describe('并发', () => {
  it('竞争中的第二次挂账回跳过、什么都不写；前一次放开后再报命中已忽略、不写', async () => {
    const { table, s } = ledger()
    let enter!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const first = s.upsert(report(true, { canDismissOnArrival: async () => { enter(); await gate; return true } }), NOW)
    await entered
    const writes: string[] = []
    const put = table.put.bind(table)
    table.put = async (key, value) => { writes.push(key); await put(key, value) }
    const second = await s.upsert(report(true), NOW)
    expect(second.isSkipped).toBe(true)
    expect(writes).toEqual([])
    release()
    expect((await first).isDismissedOnArrival).toBe(true)
    writes.length = 0
    const third = await s.upsert(report(true), NOW + 1)
    expect(third).toMatchObject({ settled: true })
    expect(writes).toEqual([])
    expect(await all(table)).toHaveLength(1)
  })
})

describe('从开到关', () => {
  it('已直接忽略的例外，之后判定回假、依据没变：仍是已忽略', async () => {
    const { table, s } = ledger()
    await s.upsert(report(true), NOW)
    const r = await s.upsert(report(false), NOW + 1)
    expect(r.settled).toBe(true)
    const rows = await all(table)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.settled).toEqual(DISMISSED)
  })
})

describe('对规则条的例外', () => {
  const W = '/proj/w'
  const TARGET = { layer: W, file: 'AGENTS.md', ruleId: 'r1', path: join(W, 'AGENTS.md') }
  const ruleReport = (extra: Partial<UpsertInput> = {}): UpsertInput => ({
    kind: 'rule-exception', memoryIds: ['mem_a'], workspaces: ['global'], baselineRef: 'AGENTS.md', baselineTarget: TARGET, summary: '这次报的例外', fingerprint: 'fp', ...extra,
  })

  it('已有未决条目重报、能忽略时：沿用原 id，合并后记成已忽略（侧表上）', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pm-rule-exception-'))
    try {
      const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: { info() {}, warn() {}, error() {} } })
      const s = new PendingDecisionsStore(sidecar.pending)
      const first = await s.upsert(ruleReport(), NOW)
      expect(first.created).toBe(true)
      const r = await s.upsert(ruleReport({ summary: '再报的例外', canDismissOnArrival: async () => true }), NOW + 1)
      expect(r).toMatchObject({ created: false, isDismissedOnArrival: true, entry: { id: first.entry.id } })
      const rows = (await sidecar.pending.list()).map(([, e]) => e)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ id: first.entry.id, kind: 'rule-exception', summary: '再报的例外', settled: { verdict: 'dismiss', at: NOW + 1 } })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
