import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../../src/storage/file-table.ts'
import { SidecarStore, STATE_DIR } from '../../../src/storage/sidecar.ts'
import { GLOBAL_DIR, SNAPSHOTS_DIR } from '../../../src/storage/paths.ts'
import { SnapshotStore } from '../../../src/governance/snapshots.ts'
import { MemoryStore } from '../../../src/store.ts'
import { InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { record } from '../../helpers/record.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, markUnreadable } from '../../helpers/read-faults.ts'

// 每种造法：造出来之后，真实的读取接口确实答读不出；恢复之后读得出。真实记忆根。
vi.mock('node:fs/promises', async importOriginal => (await import('../../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-read-faults-')) })
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

function open() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
  return { store, snapshots: new SnapshotStore(sidecar.snapshots) }
}
type World = ReturnType<typeof open>

/** 全局里一条记忆，和它的文件路径。 */
async function withMemory(w: World) {
  await w.store.create(record({ id: 'mem_a' }))
  return (await w.store.locate('mem_a'))!.filePath
}
/** 一份快照，和它的文件路径。 */
async function withSnapshot(w: World) {
  const snap = await w.snapshots.capture({ operation: 'manual', description: '恢复点', records: [record({ id: 'mem_a' })] }, 1)
  return { id: snap.id, path: join(root, STATE_DIR, SNAPSHOTS_DIR, `${snap.id}.json`) }
}
/** 按完整性读一次全局：读到哪些记忆、哪些文件被隔离、哪些目录读不了。 */
async function readGlobal(w: World) {
  const read = await w.store.readRaw(GLOBAL)
  return { ids: read.records.map(r => r.record.id), quarantined: read.quarantined.map(q => q.path), notes: read.directoryNotes.map(n => n.code) }
}
const READABLE = { ids: ['mem_a'], quarantined: [], notes: [] }

describe('写成解析不了的内容', () => {
  it('记忆文件：读取时被隔离；恢复后读得出', async () => {
    const w = open()
    const path = await withMemory(w)
    const fault = await corruptFile(path)
    expect(await readGlobal(w)).toEqual({ ids: [], quarantined: [path], notes: [] })
    await fault.restore()
    expect(await readGlobal(w)).toEqual(READABLE)
  })

  it('记忆文件只弄坏一个字段：同样被隔离，id 行还在', async () => {
    const w = open()
    const path = await withMemory(w)
    const fault = await corruptFile(path, original => original.replace(/^type: .*$/m, 'type: ['))
    expect(await readGlobal(w)).toEqual({ ids: [], quarantined: [path], notes: [] })
    expect(await readFile(path, 'utf8')).toMatch(/^id: mem_a$/m)
    await fault.restore()
    expect(await readGlobal(w)).toEqual(READABLE)
  })

  it('侧表文件：列举报没读全、单条读不到；恢复后读得出', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const fault = await corruptFile(snap.path)
    expect(await w.snapshots.listChecked()).toEqual({ snapshots: [], isComplete: false, unread: [`${snap.id}.json`] })
    expect(await w.snapshots.get(snap.id)).toBeUndefined()
    await fault.restore()
    expect(await w.snapshots.listChecked()).toMatchObject({ snapshots: [{ id: snap.id }], isComplete: true })
  })

  it('坏文件已被改写或删掉：恢复时报错，不盖回去', async () => {
    const w = open()
    const path = await withMemory(w)
    const rewritten = await corruptFile(path)
    await writeFile(path, '别处写下的')
    await expect(rewritten.restore()).rejects.toThrow('坏文件已被改写')
    expect(await readFile(path, 'utf8')).toBe('别处写下的')
    const deleted = await corruptFile(path)
    await unlink(path)
    await expect(deleted.restore()).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('目录换成断掉的链接：读取报目录读不了；恢复后读得出', async () => {
  const w = open()
  await withMemory(w)
  const fault = await breakDirectory(join(root, GLOBAL_DIR))
  expect(await readGlobal(w)).toMatchObject({ ids: [], notes: ['dir-unreadable'] })
  await fault.restore()
  expect(await readGlobal(w)).toEqual(READABLE)
})

it('断链已被换成普通文件：恢复时报错，那个文件还在', async () => {
  const w = open()
  await withMemory(w)
  const dir = join(root, GLOBAL_DIR)
  const fault = await breakDirectory(dir)
  await unlink(dir)
  await writeFile(dir, '别处写下的')
  await expect(fault.restore()).rejects.toThrow('断链已被换掉')
  expect(await readFile(dir, 'utf8')).toBe('别处写下的')
})

describe('读取失败', () => {
  it('只失败给定的次数，记下失败了几次；之后不用恢复也读得出', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const fault = failRead(snap.path)
    expect((await w.snapshots.listChecked()).isComplete).toBe(false)
    expect(fault.failed).toBe(1)
    expect((await w.snapshots.listChecked()).isComplete).toBe(true)
    expect(fault.failed).toBe(1)
  })

  it('一直失败的：别的文件照常读；恢复后读得出', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const other = await withSnapshot(w)
    const fault = failRead(snap.path, Infinity)
    for (let i = 0; i < 2; i++) expect(await w.snapshots.listChecked()).toMatchObject({ snapshots: [{ id: other.id }], isComplete: false })
    await fault.restore()
    expect(await w.snapshots.listChecked()).toMatchObject({ snapshots: { length: 2 }, isComplete: true })
  })
})

describe('操作中途才读不出', () => {
  it('第 N 次读之前造坏：前几次读得出，从这一次起读不出；恢复后读得出', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const fault = breakMidway({ read: snap.path, nth: 2 }, () => corruptFile(snap.path))
    expect(await w.snapshots.get(snap.id)).toBeDefined()
    expect(fault.isBroken()).toBe(false)
    expect(await w.snapshots.get(snap.id)).toBeUndefined()
    expect(fault.isBroken()).toBe(true)
    expect(await w.snapshots.get(snap.id)).toBeUndefined()
    await fault.restore()
    expect(await w.snapshots.get(snap.id)).toBeDefined()
  })

  it('某次写入之后造坏：写之前读得出，写的一方返回时已经读不出；恢复后读得出', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const fault = breakMidway({ written: path => path.startsWith(join(root, GLOBAL_DIR)) && path.endsWith('.md') }, () => failRead(snap.path, Infinity))
    expect(await w.snapshots.get(snap.id)).toBeDefined()
    expect(fault.isBroken()).toBe(false)
    await w.store.create(record({ id: 'mem_a' }))
    expect(fault.isBroken()).toBe(true)
    expect(await w.snapshots.get(snap.id)).toBeUndefined()
    await fault.restore()
    expect(await w.snapshots.get(snap.id)).toBeDefined()
  })

  it('还没到时候就恢复：之后不再造坏', async () => {
    const w = open()
    const snap = await withSnapshot(w)
    const fault = breakMidway({ read: snap.path, nth: 1 }, () => corruptFile(snap.path))
    await fault.restore()
    expect(await w.snapshots.get(snap.id)).toBeDefined()
    expect(fault.isBroken()).toBe(false)
  })
})

it('内存表标记一个键：单条和列举都报读不出；恢复后读得出', async () => {
  const table = new InMemoryKvTable<{ id: string }>()
  await table.put('a', { id: 'a' })
  const fault = markUnreadable(table, 'a')
  expect(await table.getChecked('a')).toEqual({ value: undefined, isReadable: false, reason: 'corrupt' })
  expect(await table.listChecked()).toEqual({ entries: [], isComplete: false, unread: ['a.json'] })
  await fault.restore()
  expect(await table.getChecked('a')).toEqual({ value: { id: 'a' }, isReadable: true })
  expect(await table.listChecked()).toEqual({ entries: [['a', { id: 'a' }]], isComplete: true, unread: [] })
})
