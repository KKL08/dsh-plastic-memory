import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, type RaiseIo, type UpsertInput } from '../../src/governance/decisions.ts'
import type { DreamsHold, PendingDecision, PendingKind } from '../../src/governance/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 同一对上用户手动指出的卡（via 'user'）和「重要、等你定」的卡受保护：挂账选合并对象时排在前面，收拢重复卡时不被删。
// 这条规则不看记忆梦境开没开、也不看这次报的是哪种发现；成员删除、梦境处理后的连带清账照旧能删它们。

const PAIR = { memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'] }
const NOW = 1_800_000_000_000

function ledger() {
  const table = new InMemoryKvTable<PendingDecision>()
  return { table, s: new PendingDecisionsStore(table) }
}
const entry = (id: string, firstSeenAt: number, extra: Partial<PendingDecision> = {}): PendingDecision => ({ id, ...PAIR, summary: `${id} 的摘要`, firstSeenAt, fingerprint: 'fp', ...extra })
const userCard = (id: string, firstSeenAt: number, extra: Partial<PendingDecision> = {}) => entry(id, firstSeenAt, { via: 'user', missReason: { kind: 'not-flagged' }, summary: '用户写的说明', ...extra })
const report = (kind?: PendingKind, extra: Partial<UpsertInput> = {}): UpsertInput => ({ ...(kind !== undefined ? { kind } : {}), ...PAIR, summary: '体检报的', fingerprint: 'fp', ...extra })
const HOLD: DreamsHold = { runId: 'run_1', at: NOW, cause: 'important', fromKind: 'conflict', conclusion: 'c' }
async function seed(table: InMemoryKvTable<PendingDecision>, ...entries: PendingDecision[]) {
  for (const e of entries) await table.put(e.id, e)
}
const ids = async (table: InMemoryKvTable<PendingDecision>) => (await table.list()).map(([id]) => id).sort()

describe('挂账时受保护的卡优先合并，收拢不删它', () => {
  it('普通冲突重报：较早的普通卡和较晚的用户卡并存时合进用户那条，普通的收掉，标记和说明都留着', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', NOW), userCard('pd_user', NOW + 1))
    const r = await s.upsert(report(), NOW + 2)
    expect(r).toMatchObject({ created: false, entry: { id: 'pd_user' } })
    expect(await ids(table)).toEqual(['pd_user'])
    expect(await table.get('pd_user')).toMatchObject({ via: 'user', summary: '用户写的说明', missReason: { kind: 'not-flagged' } })
  })

  it('「重要、等你定」的卡同样优先合并，较早的普通卡收掉', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', NOW), entry('pd_held', NOW + 1, { kind: 'important-pending', dreamsHold: HOLD }))
    const r = await s.upsert(report(), NOW + 2)
    expect(r.entry.id).toBe('pd_held')
    expect(await ids(table)).toEqual(['pd_held'])
    expect(await table.get('pd_held')).toMatchObject({ kind: 'important-pending', dreamsHold: HOLD })
  })

  it('有效的配对排除命中：受保护的未决卡留着，普通重复照旧收掉', async () => {
    const { table, s } = ledger()
    await seed(table,
      entry('pd_kept', NOW, { settled: { verdict: 'keep-both', at: NOW } }),
      entry('pd_plain', NOW + 1), userCard('pd_user', NOW + 2))
    const r = await s.upsert(report('exception'), NOW + 3)
    expect(r).toMatchObject({ settled: true, entry: { id: 'pd_kept' } })
    expect(await ids(table)).toEqual(['pd_kept', 'pd_user'])
    expect(await table.get('pd_user')).toMatchObject({ via: 'user', summary: '用户写的说明' })
  })

  it('已忽略的例外重报（结论仍成立）：之后用户指出的冲突卡留着', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_dismissed', NOW, { kind: 'exception', settled: { verdict: 'dismiss', at: NOW } }), userCard('pd_user', NOW + 1))
    const r = await s.upsert(report('exception'), NOW + 2)
    expect(r).toMatchObject({ settled: true, entry: { id: 'pd_dismissed' } })
    expect(await ids(table)).toEqual(['pd_dismissed', 'pd_user'])
    expect(await table.get('pd_user')).toMatchObject({ via: 'user', summary: '用户写的说明' })
  })

  it('依据变了的同种类例外结清加用户的未决卡：删掉失效的结清，合进用户那条，不新建', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_dismissed', NOW, { kind: 'exception', fingerprint: 'old', settled: { verdict: 'dismiss', at: NOW } }), userCard('pd_user', NOW + 1))
    const r = await s.upsert(report('exception'), NOW + 2)
    expect(r).toMatchObject({ created: false, entry: { id: 'pd_user' } })
    expect(await ids(table)).toEqual(['pd_user'])
    expect(await table.get('pd_user')).toMatchObject({ kind: 'exception', via: 'user', summary: '用户写的说明' })
  })
})

describe('撤销收拢重复卡时受保护的卡留着', () => {
  const plainWrites = () => [{ memoryId: 'mem_a', op: 'edit' as const, written: record({ id: 'mem_a', content: '改写后' }) }]
  const proposal = { source: 'suggestion', action: 'rewrite' } as const

  it('普通卡按方案结清、用户再指出、撤销：用户卡和说明留着；再重报时合进用户卡，恢复的普通卡收掉', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', NOW))
    expect(await s.settlePlan('pd_plain', { writes: plainWrites(), proposal, snapshotId: 'snap_1', fingerprint: 'fp_after' }, NOW + 1)).toBe(true)
    const prepared = { kind: 'ok' as const, records: [record({ id: 'mem_a' }), record({ id: 'mem_b' })], input: { ...PAIR, summary: '用户写的说明', fingerprint: 'fp_changed', via: 'user' } }
    const io: RaiseIo = { prepare: async () => prepared, isHoldCurrent: () => false, hasModel: true, now: NOW + 2, log: { warn() {} } }
    const raised = await s.raiseByUser({ memoryIds: PAIR.memoryIds }, io)
    expect(raised.kind).toBe('created')
    const userId = raised.kind === 'created' ? raised.entry.id : ''
    expect(await s.unsettle('pd_plain')).toBe(true)
    expect(await ids(table)).toEqual([userId, 'pd_plain'].sort())
    expect(await table.get(userId)).toMatchObject({ via: 'user', summary: '用户写的说明' })
    const r = await s.upsert(report(), NOW + 3)
    expect(r.entry.id).toBe(userId)
    expect(await ids(table)).toEqual([userId])
    expect(await table.get(userId)).toMatchObject({ via: 'user', summary: '用户写的说明' })
  })

  it('带梦境方案的结清撤销后，同一对上「重要、等你定」以外的受保护卡也留着，普通重复收掉', async () => {
    const { table, s } = ledger()
    await seed(table,
      entry('pd_held', NOW, { dreamsHold: HOLD, settled: { verdict: 'keep-both', at: NOW } }),
      entry('pd_plain', NOW + 1), userCard('pd_user', NOW + 2))
    expect(await s.unsettle('pd_held')).toBe(true)
    expect(await ids(table)).toEqual(['pd_held', 'pd_user'])
    expect(await table.get('pd_user')).toMatchObject({ via: 'user', summary: '用户写的说明', missReason: { kind: 'not-flagged' } })
  })
})

describe('其余清账和手动指出照旧', () => {
  it('这一对已有未决卡时再手动指出：返回原卡，不补标记', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', NOW))
    const prepared = { kind: 'ok' as const, records: [record({ id: 'mem_a' }), record({ id: 'mem_b' })], input: { ...PAIR, summary: '', fingerprint: 'fp', via: 'user' } }
    const r = await s.raiseByUser({ memoryIds: PAIR.memoryIds }, { prepare: async () => prepared, isHoldCurrent: () => false, hasModel: true, now: NOW + 1, log: { warn() {} } })
    expect(r).toMatchObject({ kind: 'existing', entry: { id: 'pd_plain' } })
    expect(await table.get('pd_plain')).not.toHaveProperty('via')
  })

  it('没有删掉的副本时不清账：账本里有条目读不出也算清全了', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_plain', NOW), entry('pd_bad', NOW + 1))
    table.unreadable.add('pd_bad')
    expect(await s.removeByCopies([])).toEqual({ cleared: 0, isComplete: true })
    expect(await s.removeByCopies([{ scopeKey: 'global', memoryId: 'mem_a' }])).toEqual({ cleared: 1, isComplete: false })
  })

  it('成员被删后的清账照旧删掉用户卡和「重要、等你定」的卡', async () => {
    const { table, s } = ledger()
    await seed(table, userCard('pd_user', NOW), entry('pd_held', NOW + 1, { kind: 'important-pending', dreamsHold: HOLD }))
    expect(await s.removeByCopies([{ scopeKey: 'global', memoryId: 'mem_a' }])).toEqual({ cleared: 2, isComplete: true })
    expect(await ids(table)).toEqual([])
    await seed(table, userCard('pd_user2', NOW))
    expect(await s.removeByMemoryIds(['mem_b'])).toBe(1)
    expect(await ids(table)).toEqual([])
  })

  it('梦境处理掉一对后的连带清账照旧删掉含较旧副本的用户卡', async () => {
    const { table, s } = ledger()
    await seed(table, entry('pd_resolved', NOW), userCard('pd_user', NOW + 1, { memoryIds: ['mem_a', 'mem_c'], workspaces: ['global', 'global'] }))
    await s.dropResolvedFinding('pd_resolved', { scopeKey: 'global', memoryId: 'mem_a' })
    expect(await ids(table)).toEqual([])
  })
})
