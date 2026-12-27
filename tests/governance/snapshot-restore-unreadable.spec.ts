import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitChange } from '../../src/commit-change.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR, SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { goneCopies } from '../../src/tools/workspace-gate.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead, type MidwayFault } from '../helpers/read-faults.ts'

// 按快照恢复，写回之后收尾再读一次快照，看途中有没有被彻底删除：这一次读不出不等于快照没了，
// 不能把刚写回的记忆当成已彻底删除的撤掉。真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const T0 = 1_700_000_000_000

describe('恢复开始时快照读得出，记忆写回之后快照读不出', () => {
  let root: string
  let versionsBefore: string[]
  let versionsAfter: string[]
  let restored: MemoryRecord | undefined
  let isSnapshotLeft: boolean
  let midway: MidwayFault
  let reads: FailingRead | undefined
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-restore-unreadable-'))
    let now = T0
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => now })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => now }), quiet, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store) })
    const versions = async () => (await store.history.list({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }, 'mem_a')).versions.map(v => v.record.content)

    // 有一版历史的记忆，拍了快照之后删进最近删除
    await store.create(record({ id: 'mem_a', content: '第一版', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    now += 1000
    const target = (await store.get('mem_a'))!
    await commitChange({ target, kind: 'state-change', fields: { content: '第二版' }, by: 'main', reason: '换了', at: now }, { store, snapshots })
    const { record: current, filePath } = (await store.locate('mem_a'))!
    const snapshot = await snapshots.capture({ operation: 'pre-forget', description: '遗忘前', records: [current] }, now)
    await store.softDelete(current, { now })
    versionsBefore = await versions()

    midway = breakMidway({ written: path => path === filePath }, () => (reads = failRead(join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshot.id}.json`), Infinity)))
    await snapshots.restore(snapshot, undefined, store, { target: 'exact', overwrite: false, now: () => now })
    await midway.restore()
    restored = await store.get('mem_a')
    versionsAfter = await versions()
    isSnapshotLeft = (await snapshots.get(snapshot.id)) !== undefined
  })
  afterAll(async () => {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  })

  it('前提：恢复前有一版历史；记忆写回之后快照才读不出，收尾读到了；快照其实还在', () => {
    expect(versionsBefore).toEqual(['第一版'])
    expect(midway.isBroken()).toBe(true)
    expect(reads?.failed).toBeGreaterThan(0)
    expect(isSnapshotLeft).toBe(true)
  })

  it.fails('刚写回的记忆还在', () => {
    expect(restored).toMatchObject({ content: '第二版', status: 'active' })
  })

  it.fails('它的历史版本还在', () => {
    expect(versionsAfter).toEqual(['第一版'])
  })
})
