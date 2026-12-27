import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RECALL_STATS_FILE, STATE_DIR, SidecarStore } from '../../../src/storage/sidecar.ts'
import { SNAPSHOTS_DIR } from '../../../src/storage/paths.ts'
import type { MemorySnapshot } from '../../../src/governance/schema.ts'
import type { RecallStats } from '../../../src/storage/schema.ts'
import type { BatchKvTable, CasKvTable } from '../../../src/kv-table.ts'
import { sidecarSchemas } from '../../helpers/sidecar-schemas.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../../helpers/in-memory-kv.ts'
import { clearReadFaults, corruptFile, failRead, markUnreadable, type ReadFault } from '../../helpers/read-faults.ts'

// 内存表标记读不出的键，要和文件侧表内容解析不了时做得一样：同一组操作在两种表上各跑一遍，对同一份期望。
vi.mock('node:fs/promises', async importOriginal => (await import('../../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-in-memory-kv-')) })
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})
const sidecar = () => new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })

const snapshot = (description: string): MemorySnapshot => ({ id: 'snap_a', createdAt: 1, operation: 'manual', description, memoryIds: [], data: [] })

const snapshotPath = () => join(root, STATE_DIR, SNAPSHOTS_DIR, 'snap_a.json')
const corrupted = () => ({ table: sidecar().snapshots, breakEntry: () => corruptFile(snapshotPath()) })
const marked = () => {
  const table = new InMemoryKvTable<MemorySnapshot>()
  return { table, breakEntry: async () => markUnreadable(table, 'snap_a') }
}
type EntryTable = () => { table: CasKvTable<MemorySnapshot>; breakEntry: () => Promise<ReadFault> }

describe.each<[string, EntryTable, isMarkLeft: boolean]>([
  ['文件侧表', corrupted, false],
  ['内存表', marked, true],
])('条目解析不了时的读改写：%s', (_name, open, isMarkLeft) => {
  it('update 把 undefined 交给回调，回调给了值就盖掉原来那份', async () => {
    const { table, breakEntry } = open()
    await table.put('snap_a', snapshot('原来'))
    const fault = await breakEntry()
    const seen: unknown[] = []
    expect(await table.update('snap_a', cur => { seen.push(cur); return snapshot('盖上去的') })).toBe(true)
    expect(seen).toEqual([undefined])
    // 文件盖写之后就是好的；内存表的标记要去掉才读得出
    if (isMarkLeft) await fault.restore()
    expect((await table.get('snap_a'))?.description).toBe('盖上去的')
  })

  it('update 的回调不给值就不写，恢复后还是原来那份', async () => {
    const { table, breakEntry } = open()
    await table.put('snap_a', snapshot('原来'))
    const fault = await breakEntry()
    expect(await table.update('snap_a', cur => cur)).toBe(false)
    await fault.restore()
    expect((await table.get('snap_a'))?.description).toBe('原来')
  })
})

it.each<[string, EntryTable]>([
  ['文件侧表，内容解析不了', corrupted],
  ['文件侧表，读取失败', () => ({ table: sidecar().snapshots, breakEntry: async () => failRead(snapshotPath(), Infinity) })],
  ['内存表', marked],
])('条目读不出时 deleteIf 不问条件、不删，恢复后还在：%s', async (_name, open) => {
  const { table, breakEntry } = open()
  await table.put('snap_a', snapshot('原来'))
  const fault = await breakEntry()
  expect(await table.get('snap_a')).toBeUndefined()
  const isStill = vi.fn(() => true)
  expect(await table.deleteIf('snap_a', isStill)).toBe(false)
  expect(isStill).not.toHaveBeenCalled()
  await fault.restore()
  expect((await table.get('snap_a'))?.description).toBe('原来')
})

// 读取失败和解析不了不同：文件里的内容是好的，盖掉就丢了。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
describe('文件侧表的条目读取失败时 update', () => {
  async function run() {
    const { snapshots: table } = sidecar()
    await table.put('snap_a', snapshot('原来'))
    const fault = failRead(snapshotPath(), Infinity)
    const seen: unknown[] = []
    const isThrown = await table.update('snap_a', cur => { seen.push(cur); return snapshot('盖上去的') }).then(() => false, () => true)
    const { failed } = fault
    await fault.restore()
    return { failed, isThrown, seen, after: (await table.get('snap_a'))?.description }
  }

  it('前提：update 时读这个文件失败过', async () => {
    expect((await run()).failed).toBeGreaterThan(0)
  })

  it.fails('抛错，不调用回调，恢复后还是原来那份', async () => {
    const { isThrown, seen, after } = await run()
    expect({ isThrown, seen, after }).toEqual({ isThrown: true, seen: [], after: '原来' })
  })
})

/** 整张表一个文件的召回统计：文件解析不了时每一行都读不出。heal 给盖写之后用：文件已经是好的，内存表还要去掉标记。 */
const batchTables: Array<[string, () => { table: BatchKvTable<RecallStats>; breakAll: () => Promise<ReadFault>; heal: () => void }]> = [
  ['文件侧表', () => ({ table: sidecar().recallStats, breakAll: () => corruptFile(join(root, STATE_DIR, RECALL_STATS_FILE)), heal: () => {} })],
  ['内存表', () => {
    const table = new InMemoryBatchKvTable<RecallStats>()
    const heal = () => { table.unreadable.clear() }
    return { table, breakAll: async () => { for (const id of ['mem_a', 'mem_b']) markUnreadable(table, id); return { restore: async () => heal() } }, heal }
  }],
]
const row = (id: string, recallCount: number): RecallStats => ({ id, recallCount, lastRecalledAt: 1 })

describe.each(batchTables)('整表读不出时 mergeMany：%s', (_name, open) => {
  it('按空表算，写回之后只剩这次的行', async () => {
    const { table, breakAll, heal } = open()
    await table.putMany([['mem_a', row('mem_a', 5)], ['mem_b', row('mem_b', 7)]])
    await breakAll()
    const seen: unknown[] = []
    await table.mergeMany(['mem_a', 'mem_a'], (cur, id) => { seen.push(cur?.recallCount); return row(id, (cur?.recallCount ?? 0) + 1) })
    expect(seen).toEqual([undefined, 1])
    heal()
    expect(await table.list()).toEqual([['mem_a', row('mem_a', 2)]])
  })

  it('回调中途抛错就什么都不写，恢复后原来的行都在', async () => {
    const { table, breakAll } = open()
    await table.putMany([['mem_a', row('mem_a', 5)], ['mem_b', row('mem_b', 7)]])
    const fault = await breakAll()
    const merging = table.mergeMany(['mem_c', 'mem_a'], (_cur, id) => {
      if (id === 'mem_a') throw new Error('算不出')
      return row(id, 1)
    })
    await expect(merging).rejects.toThrow('算不出')
    await fault.restore()
    expect(await table.list()).toEqual([['mem_a', row('mem_a', 5)], ['mem_b', row('mem_b', 7)]])
  })
})
