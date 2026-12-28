import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { commitChange } from '../../src/commit-change.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { GLOBAL_DIR, SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { goneCopies } from '../../src/tools/workspace-gate.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, type MidwayFault, type ReadFault } from '../helpers/read-faults.ts'

// 按快照恢复，写回之后收尾再读一次快照，看途中有没有被彻底删除：这一次读不出不等于快照没了，
// 不能把刚写回的记忆当成已彻底删除的撤掉。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const T0 = 1_700_000_000_000

describe.each<[string, (snapshotPath: string) => ReadFault | Promise<ReadFault>]>([
  ['快照读取失败', path => failRead(path, Infinity)],
  ['快照解析不了', path => corruptFile(path)],
  ['快照目录是断掉的链接', path => breakDirectory(dirname(path))],
])('恢复开始时快照读得出，记忆写回之后%s', (_name, make) => {
  let root: string
  let versionsBefore: string[]
  let versionsAfter: string[]
  let restored: MemoryRecord | undefined
  let isSnapshotLeft: boolean
  let midway: MidwayFault
  let warnings: string[]
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-restore-unreadable-'))
    let now = T0
    warnings = []
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => now })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => now }), quiet, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store), log: { warn: (message) => { warnings.push(message) } } })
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

    midway = breakMidway({ written: path => path === filePath }, () => make(join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshot.id}.json`)))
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
    expect(warnings).toContainEqual(expect.stringContaining('分不清恢复途中有没有记忆被彻底删除'))
    expect(isSnapshotLeft).toBe(true)
  })

  it('刚写回的记忆还在', () => {
    expect(restored).toMatchObject({ content: '第二版', status: 'active' })
  })

  it('它的历史版本还在', () => {
    expect(versionsAfter).toEqual(['第一版'])
  })
})

describe('用快照工具恢复一次状态变化之前的快照', () => {
  /** 改过一版之后恢复改前的快照；收尾时快照读取失败（isBroken）。看正文和改前那一版历史还在不在。 */
  async function restoredBy(isBroken: boolean) {
    const root = await mkdtemp(join(tmpdir(), 'pm-restore-version-'))
    try {
      const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
      const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 }), quiet, sidecar.recallStats)
      const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store), log: quiet })
      const versions = async () => (await store.history.list({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }, 'mem_a')).versions.map(v => v.record.content)
      await store.create(record({ id: 'mem_a', content: '第一版', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
      await commitChange({ target: (await store.get('mem_a'))!, kind: 'state-change', fields: { content: '第二版' }, by: 'main', reason: '换了', at: T0 + 1000 }, { store, snapshots })
      expect(await versions()).toEqual(['第一版'])
      const [snapshot] = await snapshots.list()
      const { filePath } = (await store.locate('mem_a'))!
      const midway = isBroken ? breakMidway({ written: path => path === filePath }, () => failRead(join(root, STATE_DIR, SNAPSHOTS_DIR, `${snapshot!.id}.json`), Infinity)) : undefined
      const result = await executeSnapshotTool({ action: 'restore', snapshotId: snapshot!.id, overwriteChanged: true }, { workspacePath: undefined }, { store, snapshots, now: () => T0 + 2000 })
      expect(midway?.isBroken()).toBe(isBroken ? true : undefined)
      await clearReadFaults()
      expect(result).toMatchObject({ kind: 'restored', restored: ['mem_a'] })
      return { content: (await store.get('mem_a'))?.content, versions: await versions() }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  it('收尾读得出：正文回到改前，改前那一版历史撤掉', async () => {
    expect(await restoredBy(false)).toEqual({ content: '第一版', versions: [] })
  })

  it('收尾读不出快照：正文回到改前，历史版本留着', async () => {
    expect(await restoredBy(true)).toEqual({ content: '第一版', versions: ['第一版'] })
  })
})

it('恢复途中这条被彻底删除，收尾撤回刚写回的那份时有一个文件读不出：结果说有 1 处没处理、在哪个目录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pm-restore-withdraw-'))
  try {
    const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, now: () => T0 })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, now: () => T0 }), quiet, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store), log: quiet })
    for (const id of ['mem_a', 'mem_b']) await store.create(record({ id, name: id }))
    const [target, other] = [(await store.locate('mem_a'))!, (await store.locate('mem_b'))!]
    const snapshot = await snapshots.capture({ operation: 'manual', description: '拍过的', records: [target.record] }, T0)
    await store.hardDelete(target.record)
    const midway = breakMidway({ written: path => path === target.filePath }, async () => {
      await snapshots.redact(new Set(['mem_a']))
      return failRead(other.filePath, Infinity)
    })
    const result = await executeSnapshotTool({ action: 'restore', snapshotId: snapshot.id }, { workspacePath: undefined }, { store, snapshots, now: () => T0 })
    expect(midway.isBroken()).toBe(true)
    expect(result).toMatchObject({ kind: 'restored', restored: [], redacted: ['mem_a'] })
    expect(await store.get('mem_a')).toBeUndefined()
    expect(result.message.split('。')).toContainEqual(expect.stringMatching(/^有 1 处.*可能还有同 id 的副本/))
    expect(result.message).toContain(join(root, GLOBAL_DIR))
    expect(result.message).not.toContain('不可恢复')
    expect(result.message).not.toContain(basename(other.filePath))
  } finally {
    await clearReadFaults()
    await rm(root, { recursive: true, force: true })
  }
})
