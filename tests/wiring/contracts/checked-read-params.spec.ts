import { expect, it } from 'vitest'
import { PendingDecisionsStore, type CheckedLedger, type PendingTable } from '../../../src/governance/decisions.ts'
import type { DreamSnapshots } from '../../../src/governance/dream-snapshots.ts'
import type { PendingDecision } from '../../../src/governance/schema.ts'
import type { CheckedSnapshots, SnapshotStore } from '../../../src/governance/snapshots.ts'
import type { ThinDeps } from '../../../src/history-thinning.ts'
import type { CheckedGet, CheckedList } from '../../../src/kv-table.ts'
import type { MemoryRecord } from '../../../src/record-schema.ts'
import type { Scope } from '../../../src/scope.ts'
import type { CheckedLocate } from '../../../src/storage/table.ts'
import type { unreadableTarget } from '../../../src/tools/unreadable-target.ts'

// 会删、清、还原的函数只收读取的一方给出的结果。靠类型检查守：手拼一个「读全了」、拿另一种读取结果展开来拼，都传不进去；
// 去掉 @ts-expect-error 就报错，函数的入参放宽了则是多余的标记报错。只查类型，下面的函数都不真的调。

declare const GLOBAL: Scope
declare const listed: CheckedList<PendingDecision>
declare const got: CheckedGet<PendingDecision>
declare const located: CheckedLocate<MemoryRecord>
declare const ledger: CheckedLedger
declare const allSnapshots: CheckedSnapshots

const typeOnly = (shapes: () => unknown) => { expect(shapes).toBeTypeOf('function') }

it('还原记忆梦境、清掉用完的说明：只收账本给出的列举', () => {
  typeOnly((snapshots: DreamSnapshots = null!) => {
    void snapshots.restorableChains(GLOBAL, ledger)
    // @ts-expect-error 手拼的「读全了」
    void snapshots.restorableChains(GLOBAL, { entries: [], isComplete: true })
    // @ts-expect-error 拿整表列举拼的
    void snapshots.restorableChains(GLOBAL, { ...listed, entries: [] })
    // 清说明时账本由构造时给的这个口现读
    type Ledger = Pick<PendingDecisionsStore, 'listAllChecked' | 'listSettledChecked'>
    // @ts-expect-error 手拼的「读全了」
    const all: Pick<Ledger, 'listAllChecked'> = { listAllChecked: async () => ({ entries: [], isComplete: true }) }
    // @ts-expect-error 拿整表列举拼的
    const settled: Pick<Ledger, 'listSettledChecked'> = { listSettledChecked: async () => ({ ...listed, entries: [] }) }
    // 清说明的那一步自己的参数
    type SweepLedger = Parameters<DreamSnapshots['sweepDir']>[2]
    // @ts-expect-error 手拼的「读全了」
    const forSweep: SweepLedger = { entries: [], isComplete: true }
    return [all, settled, forSweep]
  })
})

it('清理旧的历史版本：快照只收快照表给出的列举', () => {
  typeOnly(() => {
    const read: ThinDeps['snapshots'] = { listChecked: async () => allSnapshots }
    // @ts-expect-error 手拼的「读全了」
    const made: ThinDeps['snapshots'] = { listChecked: async () => ({ snapshots: [], isComplete: true, unread: [] }) }
    // @ts-expect-error 拿整表列举拼的
    const spread: ThinDeps['snapshots'] = { listChecked: async () => ({ ...listed, snapshots: [] }) }
    return [read, made, spread]
  })
})

it('同步提升候选、去掉「留在本项目」的结论：要给三值的定位', () => {
  typeOnly((decisions: PendingDecisionsStore = null!) => {
    const read = async () => undefined
    void decisions.syncPromoteCandidates('/w', [], new Set(), 0, { read, locate: async () => located })
    // @ts-expect-error 不给定位
    void decisions.syncPromoteCandidates('/w', [], new Set(), 0)
    // @ts-expect-error 手拼的「确认没有」
    void decisions.syncPromoteCandidates('/w', [], new Set(), 0, { read, locate: async () => ({ value: undefined, isReadable: true, unread: [] }) })
    // @ts-expect-error 拿单条读取拼的
    void decisions.syncPromoteCandidates('/w', [], new Set(), 0, { read, locate: async () => ({ ...got, value: undefined, isReadable: true, unread: [] }) })
  })
})

it('账本的收尾、撤销、清账：表要带分得开「没有」和「读不出」的单条读取', () => {
  typeOnly((table: PendingTable = null!) => {
    const { getChecked: _getChecked, ...binary } = table
    // @ts-expect-error 没有带可读性的单条读取
    void new PendingDecisionsStore(binary)
    // @ts-expect-error 手拼的「确认没有」
    void new PendingDecisionsStore({ ...table, getChecked: async () => ({ value: undefined, isReadable: true }) })
    // @ts-expect-error 拿三值定位拼的
    void new PendingDecisionsStore({ ...table, getChecked: async () => ({ ...located, value: undefined, isReadable: true }) })
  })
})

it('彻底删除、快照脱敏：只收快照表给出的列举；判断目标是不是读不出，只收三值的定位', () => {
  typeOnly((snapshots: SnapshotStore = null!, unreadable: typeof unreadableTarget = null!) => {
    void snapshots.redact(new Set(), () => true, allSnapshots)
    // @ts-expect-error 手拼的「读全了」
    void snapshots.redact(new Set(), () => true, { snapshots: [], isComplete: true, unread: [] })
    // @ts-expect-error 拿账本的列举拼的
    void snapshots.purge(() => true, { ...ledger, snapshots: [], unread: [] })
    // @ts-expect-error 手拼的「确认没有」
    void unreadable('mem_a', { value: undefined, isReadable: true, unread: [] }, true)
    // @ts-expect-error 拿单条读取拼的
    void unreadable('mem_a', { ...got, unread: [] }, true)
  })
})
