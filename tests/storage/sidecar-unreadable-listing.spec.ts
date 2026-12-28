import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import type { LegacyKvTables } from '../../src/storage/legacy-kv-import.ts'
import { SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile } from '../helpers/read-faults.ts'

// 侧表列条目时，有东西没读到就要答没读全：目录是断链、旧数据还没导进来都算。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }

const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})
async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'pm-sidecar-unreadable-'))
  roots.push(root)
  return root
}

const open = (root: string, openLegacyKv?: () => Promise<LegacyKvTables | undefined>) =>
  new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, ...(openLegacyKv === undefined ? {} : { openLegacyKv }) })
const snapshotsOf = (sidecar: ReturnType<typeof open>) => new SnapshotStore(sidecar.snapshots)
const capture = (snapshots: SnapshotStore) => snapshots.capture({ operation: 'manual', description: '一份', records: [record({ id: 'mem_a' })] }, 100)

type Listed = Awaited<ReturnType<SnapshotStore['listChecked']>>

describe('侧表目录是断掉的链接', () => {
  let broken: Listed
  let restored: Listed
  beforeAll(async () => {
    const root = await newRoot()
    await capture(snapshotsOf(open(root)))
    const fault = await breakDirectory(join(root, STATE_DIR, SNAPSHOTS_DIR))
    broken = await snapshotsOf(open(root)).listChecked()
    await fault.restore()
    restored = await snapshotsOf(open(root)).listChecked()
  })

  it('前提：断开时一条都读不到，链接恢复后那份快照还在', () => {
    expect(broken.snapshots).toEqual([])
    expect(restored.snapshots).toHaveLength(1)
  })

  it('答没读全', () => {
    expect(broken.isComplete).toBe(false)
  })

  it('目录根本不存在：答空，算读全', async () => {
    expect(await snapshotsOf(open(await newRoot())).listChecked()).toMatchObject({ snapshots: [], isComplete: true })
  })
})

it('有条目读不出：给出它们的文件名，读得出的照常列', async () => {
  const root = await newRoot()
  const snapshots = snapshotsOf(open(root))
  const [a, b, c] = [await capture(snapshots), await capture(snapshots), await capture(snapshots)]
  for (const { id } of [a, c]) await corruptFile(join(root, STATE_DIR, SNAPSHOTS_DIR, `${id}.json`))
  const listed = await snapshots.listChecked()
  expect(listed.snapshots.map(s => s.id)).toEqual([b.id])
  expect({ isComplete: listed.isComplete, unread: listed.unread }).toEqual({ isComplete: false, unread: [`${a.id}.json`, `${c.id}.json`].sort() })
})

it('列出文件名之后、逐个读之前，目录变成断掉的链接：给出没读到的文件名，不当成都删掉了', async () => {
  const root = await newRoot()
  const snapshots = snapshotsOf(open(root))
  const { id } = await capture(snapshots)
  const dir = join(root, STATE_DIR, SNAPSHOTS_DIR)
  const fault = breakMidway({ read: join(dir, `${id}.json`), nth: 1 }, () => breakDirectory(dir))
  const listed = await snapshots.listChecked()
  expect(fault.isBroken()).toBe(true)
  await fault.restore()
  expect({ isComplete: listed.isComplete, unread: listed.unread }).toEqual({ isComplete: false, unread: [`${id}.json`] })
})

describe('旧数据导入失败', () => {
  let legacy: MemorySnapshot
  let opened = 0
  let isSettled: boolean
  let snapshots: Listed
  let isPendingComplete: boolean
  let importedLater: string[]
  beforeAll(async () => {
    const root = await newRoot()
    legacy = await capture(new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()))
    const sidecar = open(root, async () => { opened++; throw new Error('旧数据库打不开') })
    snapshots = await snapshotsOf(sidecar).listChecked()
    isPendingComplete = (await sidecar.pending.listChecked()).isComplete
    isSettled = await sidecar.isLegacyImportSettled()
    // 下一个进程打得开旧数据库
    const next = open(root, async () => ({ snapshots: [[legacy.id, legacy]], pending: [], discard: async () => {} }))
    importedLater = (await snapshotsOf(next).listChecked()).snapshots.map(s => s.id)
  })

  it('前提：导入试过一次、没成、没结清，列不到那份旧快照；之后打得开旧数据库时照常导进来', () => {
    expect({ opened, isSettled, listed: snapshots.snapshots }).toEqual({ opened: 1, isSettled: false, listed: [] })
    expect(importedLater).toEqual([legacy.id])
  })

  it.fails('快照和待决账本都答没读全', () => {
    expect([snapshots.isComplete, isPendingComplete]).toEqual([false, false])
  })
})
