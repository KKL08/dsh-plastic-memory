import { describe, expect, it, vi } from 'vitest'
import { SnapshotStore, SNAPSHOT_RETENTION_MS, editFingerprint, isConflicting, restoreProjection } from '../../src/governance/snapshots.ts'
import { memorySnapshotSchema, type MemorySnapshot } from '../../src/governance/schema.ts'
import { isPendingDelegated, type MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { MemoryStore } from '../../src/store.ts'

function makeStore() {
  return new SnapshotStore(new InMemoryKvTable<MemorySnapshot>())
}
function memoryStore(...records: MemoryRecord[]) {
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  return Promise.all(records.map(r => store.put(r))).then(() => store)
}
/** 写入那一刻插进别处的动作：照常写，写完再跑 during（快照恢复收尾之前）。 */
function duringPut(store: MemoryStore, during: (rec: MemoryRecord) => Promise<void>) {
  const put = store.put.bind(store)
  return vi.spyOn(store, 'put').mockImplementation(async (rec, from, skipIf) => {
    const written = await put(rec, from, skipIf)
    await during(rec)
    return written
  })
}
const restoring = { target: 'exact', overwrite: false } as const

describe('SnapshotStore.capture', () => {
  it('capture 只存受影响记录，list 按 createdAt 倒序', async () => {
    const s = makeStore()
    await s.capture({ operation: 'pre-forget', description: '早', records: [record({ id: 'mem_a' })] }, 100)
    await s.capture({ operation: 'manual', description: '晚', records: [record({ id: 'mem_b' }), record({ id: 'mem_c' })] }, 200)
    const list = await s.list()
    expect(list.map(x => x.description)).toEqual(['晚', '早'])
    expect(list[0].memoryIds.sort()).toEqual(['mem_b', 'mem_c'])
    expect(list[0].data).toHaveLength(2)
  })

  it('capture 不清过期快照（每次写入不扫快照表）；sweep 清掉超过 14 天的', async () => {
    const s = makeStore()
    await s.capture({ operation: 'manual', description: '老', records: [] }, 0)
    await s.capture({ operation: 'manual', description: '新', records: [] }, SNAPSHOT_RETENTION_MS + 1)
    expect((await s.list()).map(x => x.description)).toEqual(['新', '老'])
    await s.sweep(SNAPSHOT_RETENTION_MS + 1)
    expect((await s.list()).map(x => x.description)).toEqual(['新'])
  })

  it('sweep 给了上限就分批清：一次最多清这么多条过期的，没过期的不动，剩下的下次清完', async () => {
    const s = makeStore()
    for (let i = 0; i < 5; i++) await s.capture({ operation: 'manual', description: `老${i}`, records: [] }, i)
    await s.capture({ operation: 'manual', description: '新', records: [] }, SNAPSHOT_RETENTION_MS + 10)
    await s.sweep(SNAPSHOT_RETENTION_MS + 10, 2)
    expect(await s.list()).toHaveLength(4)
    await s.sweep(SNAPSHOT_RETENTION_MS + 10, 2)
    await s.sweep(SNAPSHOT_RETENTION_MS + 10, 2)
    expect((await s.list()).map(x => x.description)).toEqual(['新'])
  })
})

describe('SnapshotStore.diff / restore', () => {
  it('diff 标出快照后被修改过的记录', async () => {
    const s = makeStore()
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [record({ id: 'mem_a', updatedAt: 50 })] }, 100)
    const changed = record({ id: 'mem_a', content: '改过', updatedAt: 150 })
    const entries = s.diff(snap, new Map([['mem_a', changed]]))
    expect(entries).toHaveLength(1)
    expect(entries[0].changedAfterSnapshot).toBe(true)
  })

  it('restore 默认跳过快照后被修改的记录，overwrite 时覆盖', async () => {
    const s = makeStore()
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50 })
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [original] }, 100)
    const store = await memoryStore(record({ id: 'mem_a', content: '改过', updatedAt: 150 }))

    const r1 = await s.restore(snap, undefined, store, restoring)
    expect(r1.skipped).toEqual(['mem_a'])
    expect((await store.get('mem_a'))?.content).toBe('改过')

    const r2 = await s.restore(snap, undefined, store, { ...restoring, overwrite: true })
    expect(r2.restored).toEqual(['mem_a'])
    expect((await store.get('mem_a'))?.content).toBe('原文')
  })

  it('强制覆盖一条快照后又改过的记录：内容回到快照，算现在的一次内容改动（修改时间、状态起点、最近一次改动按现在记，出处清单取快照的）', async () => {
    const s = makeStore()
    const trail = [{ sessionId: 's0', eventRange: [0, 1] as [number, number], sourceMode: 'user-explicit' as const, at: 40 }]
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50, stateSince: 50, sourceTrail: trail, lastChange: { kind: 'refine', at: 50, op: 'op_old' } })
    const snap = await s.capture({ operation: 'pre-update', description: 'd', records: [original] }, 100)
    const store = await memoryStore({ ...original, content: '改过', updatedAt: 150, stateSince: 150, lastChange: { kind: 'correct', at: 150, op: 'op_later' } })

    const r = await s.restore(snap, undefined, store, { ...restoring, overwrite: true, now: () => 900 })
    expect(r.restored).toEqual(['mem_a'])
    const after = (await store.get('mem_a'))!
    expect(after).toMatchObject({ content: '原文', updatedAt: 900, stateSince: 900, sourceTrail: trail, lastChange: { kind: 'correct', at: 900, by: 'snapshot-restore' } })
    expect(after.lastChange!.op).not.toBe('op_old')
  })

  it('现状没被改过（或已删除）时恢复：状态起点、最近一次改动回到快照里的值', async () => {
    const s = makeStore()
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50, stateSince: 50, lastChange: { kind: 'refine', at: 50, op: 'op_old' } })
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [original] }, 100)
    const store = await memoryStore({ ...original, status: 'deleted', deletedAt: 120, updatedAt: 120 })

    await s.restore(snap, undefined, store, { ...restoring, overwrite: true, now: () => 900 })
    expect(await store.get('mem_a')).toMatchObject({ status: 'active', stateSince: 50, lastChange: { kind: 'refine', at: 50, op: 'op_old' } })
  })

  it.each<[string, Partial<MemoryRecord>]>([
    ['事实时间', { factTime: '2026-12' }], ['关联', { related: ['mem_other'] }], ['前提', { premises: [{ id: 'mem_p', digest: 'd1' }] }],
    ['单条注入档位', { recall: 'unlisted' }], ['锁', { locked: true }], ['锁到期', { lockedUntil: 5000 }],
  ])('快照之后只改了%s：默认恢复跳过这条，不把改动盖掉', async (_label, change) => {
    const s = makeStore()
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50, factTime: '2026-11' })
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [original] }, 100)
    const store = await memoryStore({ ...original, ...change })

    const r = await s.restore(snap, undefined, store, restoring)
    expect(r.skipped).toEqual(['mem_a'])
    expect(await store.get('mem_a')).toMatchObject(change)
  })

  it('快照之后只手改了变化记录里的原因：默认恢复跳过这条，不把改动盖掉', async () => {
    const s = makeStore()
    const trail = [{ at: 50, kind: 'state-change', previous: '旧', reason: '迁了' }]
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50, stateSince: 50, changeTrail: trail })
    const snap = await s.capture({ operation: 'pre-update', description: 'd', records: [original] }, 100)
    const edited = { ...original, changeTrail: [{ ...trail[0]!, reason: '用户手改的原因' }] }
    const store = await memoryStore(edited)

    expect(isConflicting(edited, original)).toBe(true)
    expect(editFingerprint(edited)).not.toBe(editFingerprint(original))
    const r = await s.restore(snap, undefined, store, restoring)
    expect(r.skipped).toEqual(['mem_a'])
    expect((await store.get('mem_a'))!.changeTrail).toEqual(edited.changeTrail)
  })

  it('开放取值里的对象只换了键的顺序：深比较和指纹都视为没改', () => {
    const a = record({ id: 'mem_a', locked: { a: 1, b: { c: 1, d: 2 } }, premises: [{ id: 'mem_p', digest: 'd1', later: 1 }] })
    const b = record({ id: 'mem_a', locked: { b: { d: 2, c: 1 }, a: 1 }, premises: [{ later: 1, digest: 'd1', id: 'mem_p' }] })
    expect(isConflicting(a, b)).toBe(false)
    expect(editFingerprint(a)).toBe(editFingerprint(b))
  })

  it('没有新键的记录：恢复比较的投影和加新键之前一样（账本里存过的指纹照样对得上）', () => {
    const plain = record({ id: 'mem_a', content: '原文', validFrom: 60_000, source: { sessionId: 's1', eventRange: [1, 2], sourceMode: 'user-explicit' } })
    expect(Object.keys(JSON.parse(JSON.stringify(restoreProjection(plain))))).toEqual([
      'name', 'type', 'tags', 'summary', 'content', 'validFrom', 'confidence', 'source',
    ].filter(k => k !== 'summary' || plain.summary !== undefined))
  })

  it('restore 可指定 ids 只恢复部分；已消失的记录直接恢复', async () => {
    const s = makeStore()
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [record({ id: 'mem_a' }), record({ id: 'mem_b' })] }, 100)
    const store = await memoryStore()
    const r = await s.restore(snap, ['mem_b'], store, restoring)
    expect(r.restored).toEqual(['mem_b'])
    expect((await store.query({ status: ['active', 'deleted'] })).map(x => x.id)).toEqual(['mem_b'])
  })

  it('当前记录是软删除状态时不算冲突，默认即可恢复', async () => {
    const s = makeStore()
    const original = record({ id: 'mem_a', content: '原文', updatedAt: 50 })
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [original] }, 100)
    // softDelete 后记录仍在库里：status='deleted' 且 updatedAt 晚于快照
    const softDeleted = record({ id: 'mem_a', content: '原文', status: 'deleted', updatedAt: 150 })
    const store = await memoryStore(softDeleted)

    const r = await s.restore(snap, undefined, store, restoring)
    expect(r.restored).toEqual(['mem_a'])
    expect(r.skipped).toEqual([])
    expect((await store.get('mem_a'))?.status).toBe('active')

    // diff 也不应把它标成“快照后被修改过”
    expect(s.diff(snap, new Map([['mem_a', softDeleted]]))[0].changedAfterSnapshot).toBe(false)
  })
})

describe('SnapshotStore.restore：盘上快照的读取次数不随条数增长', () => {
  /** 从此刻起单条读取的次数，两种读法合在一起数。 */
  const readsOf = (kv: InMemoryKvTable<MemorySnapshot>) => {
    const spies = [vi.spyOn(kv, 'get'), vi.spyOn(kv, 'getChecked')]
    return () => spies.reduce((n, spy) => n + spy.mock.calls.length, 0)
  }

  it('恢复途中快照没变：20 条也只在写前、写后各读一次，逐条只比对版本标记', async () => {
    const kv = new InMemoryKvTable<MemorySnapshot>()
    const s = new SnapshotStore(kv)
    const records = Array.from({ length: 20 }, (_, i) => record({ id: `mem_${String(i).padStart(2, '0')}` }))
    const snap = await s.capture({ operation: 'manual', description: '大快照', records }, 100)
    const store = await memoryStore()
    const reads = readsOf(kv)
    const r = await s.restore(snap, undefined, store, restoring)
    expect(reads()).toBe(2)
    expect(r.restored).toEqual(records.map(x => x.id))
  })

  it('恢复途中别处脱敏两次：只在变了之后各重读一次；写后才脱敏的记录统一撤回，计入 redacted，顺序同快照', async () => {
    const kv = new InMemoryKvTable<MemorySnapshot>()
    const s = new SnapshotStore(kv)
    const records = Array.from({ length: 20 }, (_, i) => record({ id: `mem_${String(i).padStart(2, '0')}` }))
    const snap = await s.capture({ operation: 'manual', description: '大快照', records }, 100)
    const store = await memoryStore()
    // 写入的同时别的会话把它彻底删除
    duringPut(store, async rec => { if (rec.id === 'mem_03' || rec.id === 'mem_11') await s.redact(new Set([rec.id])) })
    const reads = readsOf(kv)
    const r = await s.restore(snap, undefined, store, restoring)
    expect(reads()).toBe(4)
    expect(r.redacted).toEqual(['mem_03', 'mem_11'])
    expect(r.skipped).toEqual(['mem_03', 'mem_11'])
    expect(r.restored).toEqual(records.map(x => x.id).filter(id => id !== 'mem_03' && id !== 'mem_11'))
    expect((await store.query({})).map(x => x.id).sort()).toEqual(r.restored)
  })
})

describe('SnapshotStore.restore：恢复途中别处动了快照', () => {
  it('写入 A 时别的会话彻底删除了 B（先从快照里清掉 B、再删文件）：B 写回后收尾撤回，计入 skipped', async () => {
    const s = makeStore()
    const snap = await s.capture({ operation: 'manual', description: 'd', records: [record({ id: 'mem_a' }), record({ id: 'mem_b' })] }, 100)
    const store = await memoryStore()
    duringPut(store, async rec => { if (rec.id === 'mem_a') await s.purge(x => x.id === 'mem_b') })
    const r = await s.restore(snap, undefined, store, restoring)
    expect(await store.get('mem_b')).toBeUndefined()
    expect(r.restored).toEqual(['mem_a'])
    expect(r.skipped).toEqual(['mem_b'])
    expect(r.redacted).toEqual([])
  })

  it('写入时整份快照刚过 14 天被清扫：刚写回的留着，不撤回', async () => {
    const s = makeStore()
    const clock = { now: 100 + SNAPSHOT_RETENTION_MS - 1 }
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [record({ id: 'mem_a' })] }, 100)
    const store = await memoryStore()
    duringPut(store, async () => {
      clock.now += 2
      await s.sweep(clock.now)   // 别的会话这时清扫过期快照
    })
    const r = await s.restore(snap, undefined, store, { ...restoring, now: () => clock.now })
    expect(await s.get(snap.id)).toBeUndefined()
    expect(await store.get('mem_a')).toBeDefined()
    expect(r.restored).toEqual(['mem_a'])
    expect(r.skipped).toEqual([])
  })

  it('写入时别的会话彻底删除了快照里唯一的一条（快照空了整份删掉）：仍在保留期内，刚写回的撤回', async () => {
    const s = makeStore()
    const snap = await s.capture({ operation: 'pre-forget', description: 'd', records: [record({ id: 'mem_a' })] }, 100)
    const store = await memoryStore()
    duringPut(store, async () => { await s.purge(x => x.id === 'mem_a') })
    const r = await s.restore(snap, undefined, store, { ...restoring, now: () => 200 })
    expect(await s.get(snap.id)).toBeUndefined()
    expect(await store.get('mem_a')).toBeUndefined()
    expect(r.restored).toEqual([])
    expect(r.skipped).toEqual(['mem_a'])
  })

  it('后一条写入抛错：已写入的照样收尾复核，写后才脱敏的撤回，再把错误抛出去', async () => {
    const s = makeStore()
    const snap = await s.capture({ operation: 'manual', description: 'd', records: [record({ id: 'mem_a' }), record({ id: 'mem_b' })] }, 100)
    const store = await memoryStore()
    const failure = new Error('ENOSPC')
    duringPut(store, async rec => {
      if (rec.id === 'mem_a') await s.redact(new Set(['mem_a']))   // 写入 A 的同时别的会话把它彻底删除
      else throw failure
    })
    await expect(s.restore(snap, undefined, store, restoring)).rejects.toBe(failure)
    expect(await store.get('mem_a')).toBeUndefined()
  })
})

describe('快照带着委派块', () => {
  const creator = { sessionId: 'child', depth: 1, parentSessionId: 'main', rootSessionId: 'main' }

  it('拍快照：落盘的 JSON 按快照 schema 读回，delegation 原样（含 reviewed）', async () => {
    const s = makeStore()
    const reviewed = record({ id: 'mem_r', delegation: { ...creator, reviewed: { by: 'user', at: 7 } } })
    const pending = record({ id: 'mem_p', delegation: creator })
    const snap = await s.capture({ operation: 'manual', description: 'd', records: [reviewed, pending] }, 100)
    const back = memorySnapshotSchema.parse(JSON.parse(JSON.stringify(snap)))   // 侧表读回时走这份 schema
    expect(back.data.map(r => r.delegation)).toEqual([reviewed.delegation, pending.delegation])
  })

  it('恢复升档前的快照：委派块不进恢复比较，默认即可恢复，写回的记录重新是待确认', async () => {
    const s = makeStore()
    const before = record({ id: 'mem_a', delegation: creator, updatedAt: 50 })
    const snap = await s.capture({ operation: 'pre-update', description: 'd', records: [before] }, 100)
    const promoted = { ...before, delegation: { ...creator, reviewed: { by: 'main' as const, at: 150 } }, updatedAt: 150, lastConfirmedAt: 150 }
    expect(isPendingDelegated(promoted)).toBe(false)
    const store = await memoryStore(promoted)
    const r = await s.restore(snap, undefined, store, restoring)
    expect(r.restored).toEqual(['mem_a'])
    const written = (await store.get('mem_a'))!
    expect(written.delegation).toEqual(creator)
    expect(isPendingDelegated(written)).toBe(true)
  })
})
