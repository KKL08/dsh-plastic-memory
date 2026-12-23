import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS } from '../../../src/retention.ts'
import { FileTable } from '../../../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR } from '../../../src/storage/paths.ts'
import type { RecallStats } from '../../../src/storage/schema.ts'
import { InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { record } from '../../helpers/record.ts'
import { openRelease020Config, openRelease020Runtime, openRelease020Table } from '../../helpers/release-020.ts'
import { SidecarStore } from '../../../src/storage/sidecar.ts'
import { MemoryStore } from '../../../src/store.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../../src/governance/decisions.ts'
import { AdviceIgnoreStore } from '../../../src/governance/advice-ignores.ts'
import { executeUndo } from '../../../src/tools/undo.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { noInstructions } from '../../helpers/instructions.ts'

// 新旧版本共用一个记忆根（兼容表「拍快照、整目录维护、清账本」那一行）：retention.days 调大之后，
// 新版本按配置的天数清最近删除，0.2.0 仍按它写死的 14 天清。不承诺两边一致，这里锁住的就是这个差别。

const NOW = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const GLOBAL = { kind: 'global' } as const

let root: string
let stats: InMemoryKvTable<RecallStats>
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-retention-compat-020-'))
  stats = new InMemoryKvTable<RecallStats>()
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const archived = async () => (await readdir(join(root, GLOBAL_DIR, ARCHIVE_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.md'))

describe('保留天数可调与 0.2.0', () => {
  it('保留天数调成 30：20 天前删的，新版本维护后留着；0.2.0 维护时按 14 天清掉', async () => {
    const current = new FileTable({ root, stats, log: quiet, now: () => NOW, retentionMs: () => 30 * DAY_MS })
    await current.create(record({ id: 'mem_x', name: '删掉的', createdAt: NOW - 60 * DAY_MS, updatedAt: NOW - 60 * DAY_MS }))
    await current.update('mem_x', GLOBAL, r => ({ ...r, status: 'deleted', updatedAt: NOW - 20 * DAY_MS, deletedAt: NOW - 20 * DAY_MS }))
    const dirs = [join(root, GLOBAL_DIR)]
    await current.maintain(dirs)
    await current.maintain(dirs)
    expect(await archived()).toHaveLength(1)
    const old = await openRelease020Table({ root, stats, now: () => NOW })
    await old.maintain(dirs)
    expect(await archived()).toEqual([])
    expect(await current.locate('mem_x', GLOBAL)).toBeUndefined()
  })

  it('保留天数调成 30：20 天前拍的快照、结清的账本条目，新版本清扫后都留着；0.2.0 按 14 天清掉，新版本再读、再撤不报错', async () => {
    const retentionMs = () => 30 * DAY_MS
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => NOW })
    const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => NOW, retentionMs })
    const store = new MemoryStore(table, quiet, sidecar.recallStats, undefined, { retentionMs })
    const snapshots = new SnapshotStore(sidecar.snapshots, { retentionMs })
    const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock, { retentionMs })
    const ago = NOW - 20 * DAY_MS
    for (const id of ['mem_a', 'mem_b', 'mem_c', 'mem_d']) await table.create(record({ id, name: id, createdAt: NOW - 60 * DAY_MS, updatedAt: NOW - 60 * DAY_MS }))
    const located = async (id: string) => (await table.locate(id, GLOBAL))!.record
    /** 一次结清：按结清时刻拍改前快照，记进条目。 */
    const settled = async (pair: [string, string], at: number) => {
      const snap = await snapshots.capture({ operation: 'pre-update', description: '裁决前', records: [await located(pair[1])] }, at)
      const { entry } = await decisions.upsert({ memoryIds: pair, summary: `${pair.join('+')} 矛盾`, fingerprint: `fp-${pair.join('+')}` }, at)
      expect(await decisions.settle(entry.id, 'keep-left', at, { snapshotId: snap.id })).toBe(true)
      return { entryId: entry.id, snapshotId: snap.id }
    }
    // 20 天前结清的一条、5 天前结清的一条：后一条两边都不该清
    const old20 = await settled(['mem_a', 'mem_b'], ago)
    const recent = await settled(['mem_c', 'mem_d'], NOW - 5 * DAY_MS)
    await snapshots.sweep(NOW)
    await decisions.sweep(NOW)
    const snapshotIds = async () => (await snapshots.list()).map(s => s.id).sort()
    const settledIds = async () => (await decisions.listSettled()).map(d => d.id).sort()
    expect(await snapshotIds()).toEqual([old20.snapshotId, recent.snapshotId].sort())
    expect(await settledIds()).toEqual([old20.entryId, recent.entryId].sort())

    const old = await openRelease020Runtime({ root, now: () => NOW })
    await old.snapshots.sweep(NOW)
    await old.decisions.sweep(NOW)
    expect(await snapshotIds()).toEqual([recent.snapshotId])
    expect(await settledIds()).toEqual([recent.entryId])

    const undo = (decisionId: string) => executeUndo({ decisionId }, { workspacePath: undefined }, { store, decisions, snapshots, ignores: new AdviceIgnoreStore(sidecar.adviceIgnores), now: () => NOW, instructions: noInstructions })
    expect(await undo(old20.entryId)).toMatchObject({ kind: 'error', code: 'not-found', reason: 'no-entry' })
    expect(await snapshots.get(old20.snapshotId)).toBeUndefined()
    expect(await undo(recent.entryId)).toMatchObject({ kind: 'undone', decisionId: recent.entryId })
  })

  it('0.2.0 读到 retention.days、history.* 这些新键照常加载、不报错', async () => {
    const Release020Config = await openRelease020Config()
    expect(() => new Release020Config({ retention: { days: 30 }, history: { mergeWindowMinutes: 60, cleanupOldVersions: true, keepAllDays: 3 } })).not.toThrow()
  })
})
