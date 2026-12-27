import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyFile, mkdtemp, readFile, rm, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { SNAPSHOTS_DIR } from '../../src/storage/paths.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore, type SnapshotStoreOptions } from '../../src/governance/snapshots.ts'
import type { MemorySnapshot } from '../../src/governance/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakDirectory, breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead, type ReadFault } from '../helpers/read-faults.ts'

// 改快照要先在写锁内重读那一份。重读时有一份读取失败：只跳过它，其余照改，调用方的事接着做。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
let root: string
let warnings: string[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-snapshot-update-unreadable-'))
  warnings = []
})
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

const pathOf = (id: string) => join(root, STATE_DIR, SNAPSHOTS_DIR, `${id}.json`)
const SECRET = record({ id: 'mem_s', content: FAKE_SECRET.sk })

function open(options: SnapshotStoreOptions = {}) {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots, { log: { warn: (message) => { warnings.push(message) } }, ...options })
  return { sidecar, store, snapshots }
}

/** 三份都含 mem_s 的快照，按列举顺序排；第一份列举时读得出，之后读取一直失败。 */
async function withFailing(snapshots: SnapshotStore, make: (path: string) => ReadFault | Promise<ReadFault> = path => failRead(path, Infinity)) {
  const ids: string[] = []
  for (const description of ['甲', '乙', '丙']) ids.push((await snapshots.capture({ operation: 'manual', description, records: [SECRET] }, 100)).id)
  const [failing, ...others] = ids.sort()
  const fault = breakMidway({ read: pathOf(failing!), nth: 2 }, () => make(pathOf(failing!)))
  return { failing: failing!, others, fault }
}
const contentsIn = async (snapshots: SnapshotStore, ids: readonly string[]) => Promise.all(ids.map(async id => (await snapshots.get(id))?.data.map(r => r.content)))

describe('有一份快照在改它之前读取失败', () => {
  it('脱敏：跳过这一份、返回它的 id、记日志，其余照常脱敏；恢复后再脱敏一次，这一份也脱敏', async () => {
    const { snapshots } = open()
    const { failing, others, fault } = await withFailing(snapshots)
    expect(await snapshots.redact(new Set(['mem_s']))).toEqual({ ids: [failing], isUnlisted: false })
    expect(fault.isBroken()).toBe(true)
    expect(warnings.filter(m => m.includes(failing))).toHaveLength(1)
    await fault.restore()
    expect((await contentsIn(snapshots, others)).flat()).not.toContain(FAKE_SECRET.sk)
    expect(await contentsIn(snapshots, [failing])).toEqual([[FAKE_SECRET.sk]])
    expect(await snapshots.redact(new Set(['mem_s']))).toEqual({ ids: [], isUnlisted: false })
    expect((await contentsIn(snapshots, [failing])).flat()).not.toContain(FAKE_SECRET.sk)
  })

  it('清除：跳过这一份、返回它的 id，其余的抹空后整份删掉', async () => {
    const { snapshots } = open()
    const { failing, fault } = await withFailing(snapshots)
    expect(await snapshots.purge(r => r.id === 'mem_s')).toEqual({ ids: [failing], isUnlisted: false })
    expect(fault.isBroken()).toBe(true)
    await fault.restore()
    expect((await snapshots.list()).map(s => s.id)).toEqual([failing])
  })

  it('遗忘含密钥的记忆不中止：记忆已物理删除，其余快照已脱敏', async () => {
    const { sidecar, store, snapshots } = open()
    await store.create(SECRET)
    const { failing, others, fault } = await withFailing(snapshots)
    const result = await executeForget({ ids: ['mem_s'], reason: '用户要求' }, { workspacePath: undefined }, {
      store, snapshots, decisions: new PendingDecisionsStore(sidecar.pending), now: () => 200, log: quiet,
    })
    expect(fault.isBroken()).toBe(true)
    expect(result.hardDeleted).toEqual(['mem_s'])
    expect(await store.copiesOf('mem_s')).toEqual([])
    await fault.restore()
    expect((await contentsIn(snapshots, others)).flat()).not.toContain(FAKE_SECRET.sk)
    expect(await contentsIn(snapshots, [failing])).toEqual([[FAKE_SECRET.sk]])
  })
})

describe('列快照时就有读不到的', () => {
  const actions: Array<[string, (s: SnapshotStore) => ReturnType<SnapshotStore['purge']>]> = [
    ['脱敏', s => s.redact(new Set(['mem_s']))],
    ['清除', s => s.purge(r => r.id === 'mem_s')],
  ]
  it.each(actions)('%s：一份解析不了，返回它的 id，其余照做', async (_name, act) => {
    const { snapshots } = open()
    const [bad, good] = [await snapshots.capture({ operation: 'manual', description: '甲', records: [SECRET] }, 100), await snapshots.capture({ operation: 'manual', description: '乙', records: [SECRET] }, 100)]
    const fault = await corruptFile(pathOf(bad.id))
    expect(await act(snapshots)).toEqual({ ids: [bad.id], isUnlisted: false })
    await fault.restore()
    expect((await contentsIn(snapshots, [good.id])).flat()).not.toContain(FAKE_SECRET.sk)
    expect(await contentsIn(snapshots, [bad.id])).toEqual([[FAKE_SECRET.sk]])
  })

  it.each(actions)('%s：整个目录是断掉的链接，说没列出来', async (_name, act) => {
    const { snapshots } = open()
    const { id } = await snapshots.capture({ operation: 'manual', description: '甲', records: [SECRET] }, 100)
    const fault = await breakDirectory(join(root, STATE_DIR, SNAPSHOTS_DIR))
    expect(await act(snapshots)).toEqual({ ids: [], isUnlisted: true })
    await fault.restore()
    expect(await contentsIn(snapshots, [id])).toEqual([[FAKE_SECRET.sk]])
  })

  it.each(actions)('%s：列举之后那份才变得解析不了，也算没处理到', async (_name, act) => {
    const { snapshots } = open()
    const { failing, fault } = await withFailing(snapshots, path => corruptFile(path))
    expect(await act(snapshots)).toEqual({ ids: [failing], isUnlisted: false })
    expect(fault.isBroken()).toBe(true)
  })
})

it('遗忘含密钥的记忆：删之前那一遍一时读不出，删完再扫时读得出、脱敏了：照说副本已脱敏', async () => {
  const { sidecar, store, snapshots } = open()
  await store.create(SECRET)
  const { id } = await snapshots.capture({ operation: 'manual', description: '甲', records: [SECRET] }, 100)
  const fault = failRead(pathOf(id))
  const result = await executeForget({ ids: ['mem_s'], reason: '用户要求' }, { workspacePath: undefined }, {
    store, snapshots, decisions: new PendingDecisionsStore(sidecar.pending), now: () => 200, log: quiet,
  })
  expect(fault.failed).toBe(1)
  expect((await contentsIn(snapshots, [id])).flat()).not.toContain(FAKE_SECRET.sk)
  expect(result.leftovers).toEqual([])
  expect(result.message).toContain('快照里的副本已脱敏')
})

it('快照写不进去和读不出不同：照旧抛错，不当成跳过', async () => {
  class FullDisk extends InMemoryKvTable<MemorySnapshot> {
    override async update(): Promise<boolean> { throw new Error('磁盘满了') }
  }
  const snapshots = new SnapshotStore(new FullDisk())
  await snapshots.capture({ operation: 'manual', description: '一份', records: [SECRET] }, 100)
  await expect(snapshots.redact(new Set(['mem_s']))).rejects.toThrow('磁盘满了')
  await expect(snapshots.purge(r => r.id === 'mem_s')).rejects.toThrow('磁盘满了')
})

it('刚拍的快照在复核改写前读取失败：快照照样算拍成，记日志说没脱敏', async () => {
  // 复核查出 mem_s 已不在盘上，要改写这份之前它读不出了
  const { snapshots } = open({ findGone: async (records) => {
    const [name] = (await snapshots.list()).map(s => s.id)
    failRead(pathOf(name!), Infinity)
    return new Set(records)
  } })
  const taken = await snapshots.capture({ operation: 'manual', description: '一份', records: [SECRET] }, 100)
  expect(warnings.filter(m => m.includes(taken.id) && m.includes('没脱敏'))).toHaveLength(1)
  await clearReadFaults()
  expect((await snapshots.list()).map(s => s.id)).toEqual([taken.id])
})

it('刚拍的快照在复核改写前只有一次读取失败：接着复核，盘上没有已被彻底删除的密钥原文，不记没脱敏', async () => {
  let fault: FailingRead | undefined
  const { snapshots } = open({ findGone: async (records) => {
    if (fault === undefined) {
      const [name] = (await snapshots.list()).map(s => s.id)
      fault = failRead(pathOf(name!))
    }
    return new Set(records)
  } })
  const taken = await snapshots.capture({ operation: 'manual', description: '一份', records: [SECRET] }, 100)
  expect(fault?.failed).toBe(1)
  expect(await readFile(pathOf(taken.id), 'utf8')).not.toContain(FAKE_SECRET.sk)
  expect((await snapshots.get(taken.id))?.data).toMatchObject([{ id: 'mem_s', redacted: true }])
  expect(warnings).toEqual([])
})

describe('快照目录里有改过名的副本：按 id 改不到它，按实际文件数报', () => {
  const acts: Array<[string, (s: SnapshotStore) => ReturnType<SnapshotStore['purge']>]> = [
    ['脱敏', s => s.redact(new Set(['mem_s']))],
    ['清除', s => s.purge(r => r.id === 'mem_s')],
  ]
  const captured = async (snapshots: SnapshotStore) => (await snapshots.capture({ operation: 'manual', description: '一份', records: [SECRET] }, 100)).id

  it.each(acts)('%s：标准文件已不在，只剩改名副本还是明文，报这 1 份', async (_name, act) => {
    const { snapshots } = open()
    const id = await captured(snapshots)
    await copyFile(pathOf(id), pathOf(`${id} 2`))
    await unlink(pathOf(id))
    expect(await act(snapshots)).toEqual({ ids: [`${id} 2`], isUnlisted: false })
  })

  it.each(acts)('%s：标准文件里的已脱敏，改名副本还是明文，报这 1 份', async (_name, act) => {
    const { snapshots } = open()
    const id = await captured(snapshots)
    await copyFile(pathOf(id), pathOf(`${id} 2`))
    await snapshots.redact(new Set(['mem_s']))
    expect(await readFile(pathOf(id), 'utf8')).not.toContain(FAKE_SECRET.sk)
    expect(await act(snapshots)).toEqual({ ids: [`${id} 2`], isUnlisted: false })
  })

  it.each(acts)('%s：标准文件之外还有两份明文副本，标准的处理掉、报 2 份', async (_name, act) => {
    const { snapshots } = open()
    const id = await captured(snapshots)
    for (const n of [2, 3]) await copyFile(pathOf(id), pathOf(`${id} ${n}`))
    const { ids, isUnlisted } = await act(snapshots)
    expect({ ids: ids.sort(), isUnlisted }).toEqual({ ids: [`${id} 2`, `${id} 3`], isUnlisted: false })
    expect((await contentsIn(snapshots, [id])).flat()).not.toContain(FAKE_SECRET.sk)
  })

  it.each(acts)('%s：标准文件和改名副本都已脱敏，不报', async (_name, act) => {
    const { snapshots } = open()
    const id = await captured(snapshots)
    await snapshots.redact(new Set(['mem_s']))
    await copyFile(pathOf(id), pathOf(`${id} 2`))
    expect(await act(snapshots)).toEqual({ ids: [], isUnlisted: false })
  })

  it('遗忘含密钥的记忆：结果里的份数是实际留着明文的文件数', async () => {
    const { sidecar, store, snapshots } = open()
    await store.create(SECRET)
    const id = await captured(snapshots)
    for (const n of [2, 3]) await copyFile(pathOf(id), pathOf(`${id} ${n}`))
    const result = await executeForget({ ids: ['mem_s'], reason: '用户要求' }, { workspacePath: undefined }, {
      store, snapshots, decisions: new PendingDecisionsStore(sidecar.pending), now: () => 200, log: quiet,
    })
    expect(result.message).toContain('有 2 份快照')
  })
})
