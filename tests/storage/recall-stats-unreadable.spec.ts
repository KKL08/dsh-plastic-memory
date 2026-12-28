import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { RECALL_STATS_FILE, STATE_DIR, SidecarStore } from '../../src/storage/sidecar.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { clearReadFaults, corruptFile, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 召回统计整张表一个文件，记一次召回要读出整表再整份写回：文件一时读取失败，不能拿空表盖掉原有的行。
// 内容已经解析不了的是另一回事，回不来，照旧重建。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const IDS = ['mem_a', 'mem_b', 'mem_c']
const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

function open(root: string) {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  return new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet }), quiet, sidecar.recallStats)
}

/** 三条记忆各召回过一次的记忆根；store 是之后新开的一个，还没读过统计文件。 */
async function recalledWorld() {
  const root = await mkdtemp(join(tmpdir(), 'pm-recall-stats-'))
  roots.push(root)
  const before = open(root)
  for (const id of IDS) await before.create(record({ id }))
  await before.markRecalled(IDS, 100)
  const path = join(root, STATE_DIR, RECALL_STATS_FILE)
  const rows = async () => JSON.parse(await readFile(path, 'utf8')) as Record<string, RecallStats>
  return { root, store: open(root), path, rows }
}

describe('记召回的那一刻统计文件读取失败', () => {
  let fault: FailingRead
  let before: Record<string, RecallStats>
  let after: Record<string, RecallStats>
  beforeAll(async () => {
    const w = await recalledWorld()
    before = await w.rows()
    fault = failRead(w.path)
    await w.store.markRecalled(['mem_a'], 200)
    after = await w.rows()
  })

  it('前提：原来三行都在，记召回时统计文件读取失败了一次', () => {
    expect(Object.keys(before).sort()).toEqual(IDS)
    expect(fault.failed).toBe(1)
  })

  it('这次不记，文件内容不变', () => {
    expect(after).toEqual(before)
  })
})

describe('先有一次查询时统计文件读取失败，恢复后再记召回', () => {
  let fault: FailingRead
  let failedInQuery: number
  let queried: string[]
  let before: Record<string, RecallStats>
  let after: Record<string, RecallStats>
  beforeAll(async () => {
    const w = await recalledWorld()
    fault = failRead(w.path)
    queried = (await w.store.query({})).map(r => r.id)
    failedInQuery = fault.failed
    await fault.restore()
    before = await w.rows()
    await w.store.markRecalled(['mem_a'], 200)
    after = await w.rows()
  })

  it('前提：失败的只有查询时那一次，查询照常返回，记召回之前文件里三行都在', () => {
    expect(failedInQuery).toBe(1)
    expect(fault.failed).toBe(1)
    expect(queried.sort()).toEqual(IDS)
    expect(Object.keys(before).sort()).toEqual(IDS)
  })

  it('别的行内容不变，召回的那条在原来的次数上加一', () => {
    expect(after).toEqual({ ...before, mem_a: { id: 'mem_a', recallCount: before.mem_a!.recallCount + 1, lastRecalledAt: 200 } })
  })
})

it('统计文件一直读取失败：组装注入和搜索照常给出这些记忆，文件内容不变', async () => {
  const w = await recalledWorld()
  const before = await w.rows()
  const fault = failRead(w.path, Infinity)
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const cache = new SnapshotCache({
    store: w.store, registry, budget: 4000, memoryRoot: w.root, now: () => 200, log: quiet,
  })
  const session = {}
  cache.setWorkspacePath(session, undefined)
  const injected = await cache.assemble(session)
  const found = await executeSearch({ query: '内容' }, fakeExec(), { store: w.store, registry, now: () => 200, host: { contextOf: async () => ({ workspacePath: undefined, session: { id: 's', lastSeq: 0 } }) } })
  expect(fault.failed).toBeGreaterThan(0)
  await fault.restore()
  for (const id of IDS) {
    expect(injected).toContain(id)
    expect(JSON.stringify(found)).toContain(id)
  }
  expect(await w.rows()).toEqual(before)
})

describe('新建记忆时统计文件读取失败', () => {
  async function created() {
    const w = await recalledWorld()
    const before = await w.rows()
    const fault = failRead(w.path, Infinity)
    const saved = await w.store.create(record({ id: 'mem_new', content: '新建的' })).then(() => 'saved', String)
    const found = await w.store.get('mem_new')
    const { failed } = fault
    await fault.restore()
    return { w, before, failed, saved, found }
  }

  it('保存照常成功，记忆读得到，统计文件里原有的行都不变', async () => {
    const { w, before, failed, saved, found } = await created()
    expect(failed).toBeGreaterThan(0)
    expect(saved).toBe('saved')
    expect(found?.content).toBe('新建的')
    expect(await w.rows()).toEqual(before)
  })

  it('恢复之后召回这条新记忆：从一次记起，原有的行还在', async () => {
    const { w, before } = await created()
    await w.store.markRecalled(['mem_new'], 300)
    expect(await w.rows()).toEqual({ ...before, mem_new: { id: 'mem_new', recallCount: 1, lastRecalledAt: 300 } })
  })
})

it('统计文件内容解析不了：按空表重建，只剩这次召回的行', async () => {
  const w = await recalledWorld()
  await corruptFile(w.path)
  await w.store.markRecalled(['mem_a'], 200)
  expect(await w.rows()).toEqual({ mem_a: { id: 'mem_a', recallCount: 1, lastRecalledAt: 200 } })
})
