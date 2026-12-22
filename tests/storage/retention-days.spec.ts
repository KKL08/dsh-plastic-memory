import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS, RETENTION_MS } from '../../src/retention.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { ARCHIVE_DIR, GLOBAL_DIR } from '../../src/storage/paths.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { isUndoExpired } from '../../src/governance/undo-rules.ts'
import type { MemorySnapshot, PendingDecision } from '../../src/governance/schema.ts'
import { collectGlobalViews } from '../../src/gui/view-writer.ts'
import { deletedViewSchema, dreamsReportSchema, libraryViewSchema, pendingViewSchema } from '../../src/gui/contract.ts'
import { readDreamsReport } from '../../src/gui/dreams-report.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { executeForget } from '../../src/tools/forget.ts'
import { executeSnapshotTool } from '../../src/tools/snapshot.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 保留天数可调：软删清扫、改前快照过期、账本里留作撤销的条目、最近删除视图、工具结果里的天数都按配置值走，
// 不再写死 14 天。真实临时目录上的文件表和侧表，固定时钟。

const NOW = 1_700_000_000_000
const THIRTY_DAYS = 30 * DAY_MS
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const GLOBAL = { kind: 'global' } as const
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-retention-days-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const archiveFiles = async () => (await readdir(join(root, GLOBAL_DIR, ARCHIVE_DIR)).catch(() => [] as string[])).filter(f => f.endsWith('.md'))

function env(retentionMs?: number) {
  const clock = { now: NOW }
  const now = () => clock.now
  const sidecar = new SidecarStore({ root, log: quiet, now, schemas: sidecarSchemas })
  const days = retentionMs === undefined ? {} : { retentionMs: () => retentionMs }
  const table = new FileTable({ root, stats: sidecar.recallStats, log: quiet, now, ...days })
  const store = new MemoryStore(table, quiet, sidecar.recallStats, undefined, days)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock, days)
  const snapshots = new SnapshotStore(sidecar.snapshots, days)
  return { clock, now, table, store, decisions, snapshots, sidecar }
}

/** 建一条记忆、在 deletedAt 那一刻软删，再维护一次把它搬进 .archive/。 */
async function deletedAgo(e: ReturnType<typeof env>, id: string, daysAgo: number) {
  await e.store.create(record({ id, name: id, createdAt: NOW - 60 * DAY_MS, updatedAt: NOW - 60 * DAY_MS }))
  await e.store.softDelete({ id, workspacePath: undefined }, { at: GLOBAL, now: NOW - daysAgo * DAY_MS })
}

describe('软删清扫按配置的天数', () => {
  it('保留 30 天：20 天前删的留在最近删除，31 天前删的清掉', async () => {
    const e = env(THIRTY_DAYS)
    await deletedAgo(e, 'mem_recent', 20)
    await deletedAgo(e, 'mem_old', 31)
    await e.store.maintain(GLOBAL)
    await e.store.maintain(GLOBAL)
    expect((await e.store.get('mem_recent', GLOBAL))?.status).toBe('deleted')
    expect(await e.store.get('mem_old', GLOBAL)).toBeUndefined()
    expect(await archiveFiles()).toHaveLength(1)
  })

  it('不给保留期时按 14 天：同样 20 天前删的清掉', async () => {
    const e = env()
    await deletedAgo(e, 'mem_recent', 20)
    await e.store.maintain(GLOBAL)
    await e.store.maintain(GLOBAL)
    expect(await e.store.get('mem_recent', GLOBAL)).toBeUndefined()
  })

  it('从最近删除复活的资格按配置的天数判：保留 30 天时 20 天前删的能恢复', async () => {
    const e = env(THIRTY_DAYS)
    await deletedAgo(e, 'mem_back', 20)
    await e.store.maintain(GLOBAL)
    expect(await e.store.restoreArchived({ id: 'mem_back', workspacePath: undefined }, { at: GLOBAL, now: NOW })).toBe(true)
    expect((await e.store.get('mem_back', GLOBAL))?.status).toBe('active')
  })
})

describe('改前快照和账本按配置的天数', () => {
  it('快照清扫：保留 30 天时 20 天前的留着、31 天前的清掉；retentionMs() 报配置的值', async () => {
    const snapshots = new SnapshotStore(new InMemoryKvTable<MemorySnapshot>(), { retentionMs: () => THIRTY_DAYS })
    expect(snapshots.retentionMs()).toBe(THIRTY_DAYS)
    const young = await snapshots.capture({ operation: 'manual', description: '20 天前', records: [] }, NOW - 20 * DAY_MS)
    await snapshots.capture({ operation: 'manual', description: '31 天前', records: [] }, NOW - 31 * DAY_MS)
    await snapshots.sweep(NOW)
    expect((await snapshots.list()).map(s => s.id)).toEqual([young.id])
  })

  it('快照不给保留期时 retentionMs() 是 14 天', () => {
    expect(new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()).retentionMs()).toBe(RETENTION_MS)
  })

  it('留作撤销的已结清条目：保留 30 天时 20 天前结清的不算过期，31 天前的算', () => {
    const settledAt = (at: number) => ({
      id: 'pd_1', memoryIds: ['mem_a', 'mem_b'], summary: '', fingerprint: 'f', createdAt: at, updatedAt: at,
      settled: { verdict: 'keep-left', at, snapshotId: 'snap_1' },
    }) as unknown as PendingDecision
    expect(isUndoExpired(settledAt(NOW - 20 * DAY_MS), NOW, THIRTY_DAYS)).toBe(false)
    expect(isUndoExpired(settledAt(NOW - 31 * DAY_MS), NOW, THIRTY_DAYS)).toBe(true)
    expect(isUndoExpired(settledAt(NOW - 20 * DAY_MS), NOW)).toBe(true)
  })

  it('账本清扫按配置的天数：保留 30 天时 20 天前结清的删一方条目留着', async () => {
    const e = env(THIRTY_DAYS)
    const entry = (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '', fingerprint: 'f1' }, NOW - 20 * DAY_MS)).entry
    await e.decisions.settle(entry.id, 'keep-right', NOW - 20 * DAY_MS, { snapshotId: 'snap_old' })
    expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
    await e.decisions.sweep(NOW)
    expect((await e.decisions.listSettled()).map(d => d.id)).toEqual([entry.id])
  })
})

describe('最近删除视图按配置的保留期', () => {
  it('最近删除：清除时刻 = 删除时刻 + 配置的保留期，20 天前删的仍列出', async () => {
    const e = env(THIRTY_DAYS)
    await deletedAgo(e, 'mem_x', 20)
    const views = await collectGlobalViews({
      store: e.store, decisions: e.decisions, cache: e.sidecar.scanCache, registry, memoryRoot: root, now: e.now,
      retentionMs: () => THIRTY_DAYS,
    })
    expect(views.deleted.items.map(i => [i.memory.id, i.deletedAt, i.purgeAt])).toEqual([['mem_x', NOW - 20 * DAY_MS, NOW - 20 * DAY_MS + THIRTY_DAYS]])
  })

  it('全部记忆和最近删除两个视图带上配置的保留期（界面按它写天数），过视图 schema；不给保留期时两个视图都不带这一项', async () => {
    const e = env(THIRTY_DAYS)
    const deps = { store: e.store, decisions: e.decisions, cache: e.sidecar.scanCache, registry, memoryRoot: root, now: e.now }
    const views = await collectGlobalViews({ ...deps, retentionMs: () => THIRTY_DAYS })
    expect(libraryViewSchema.parse(views.library).retentionMs).toBe(THIRTY_DAYS)
    expect(deletedViewSchema.parse(views.deleted).retentionMs).toBe(THIRTY_DAYS)
    const plain = await collectGlobalViews(deps)
    expect('retentionMs' in plain.library).toBe(false)
    expect('retentionMs' in plain.deleted).toBe(false)
  })
})

describe('待处理视图和梦境运行报告带上保留期（写「N 天内可恢复」的界面按它写）', () => {
  it('待处理视图带配置的保留期，过视图 schema；不给保留期时带缺省的 14 天', async () => {
    const e = env(THIRTY_DAYS)
    const deps = { store: e.store, decisions: e.decisions, cache: e.sidecar.scanCache, registry, memoryRoot: root, now: e.now }
    expect(pendingViewSchema.parse((await collectGlobalViews({ ...deps, retentionMs: () => THIRTY_DAYS })).pending).retentionMs).toBe(THIRTY_DAYS)
    expect(pendingViewSchema.parse((await collectGlobalViews(deps)).pending).retentionMs).toBe(14 * DAY_MS)
  })

  it('梦境运行报告读到时带改前快照所用的保留期（配置的值），过报告 schema', async () => {
    const e = env(THIRTY_DAYS)
    const report = await readDreamsReport({ kind: 'all' }, { store: e.store, decisions: e.decisions, snapshots: e.snapshots, checkups: new CheckupRecordStore(e.sidecar.checkups) })
    const parsed = dreamsReportSchema.parse(report)
    expect(parsed.status === 'ready' ? parsed.retentionMs : undefined).toBe(THIRTY_DAYS)
  })
})

describe('工具结果里的天数', () => {
  it('遗忘：结果说「30 天内可用 memory_snapshot 恢复」，不出现 14 天', async () => {
    const e = env(THIRTY_DAYS)
    await e.store.create(record({ id: 'mem_f', name: '要忘的' }))
    const result = await executeForget({ ids: ['mem_f'], reason: '用户要求' }, { workspacePath: undefined }, { store: e.store, snapshots: e.snapshots, decisions: e.decisions, now: e.now })
    expect(result.ok).toBe(true)
    expect(result.message).toContain('已遗忘 1 条记忆')
    expect(result.message).toContain('30 天')
    expect(result.message).not.toContain('14 天')
  })

  it('快照清单为空：说明里的保留天数是配置的值', async () => {
    const e = env(THIRTY_DAYS)
    const result = await executeSnapshotTool({ action: 'list' }, { workspacePath: undefined }, { store: e.store, snapshots: e.snapshots, now: e.now })
    expect(result.kind).toBe('listed')
    expect(result.message).toContain('30 天')
    expect(result.message).not.toContain('14 天')
  })
})

describe('面向用户的说明不把保留期写死', () => {
  const read = (path: string) => readFile(new URL(`../../${path}`, import.meta.url), 'utf8')
  const DOCS = ['README.md', 'README.en.md', 'locale/detail.zh.md', 'locale/detail.en.md', 'guide/interface.md', 'guide/how-it-works.md', 'guide/files.md']

  it('插件介绍、README、使用指南里写到 14 天的每一行都说明这是默认值', async () => {
    for (const path of DOCS) {
      const lines = (await read(path)).split('\n').filter(line => /14 ?天|14 days?\b/.test(line))
      for (const line of lines) expect(line, `${path}: ${line}`).toMatch(/默认|by default/)
    }
  })

  it('配置参考列了 retention.days：缺省 14，写明调小后超过新天数的已删记忆和撤销记录不能再恢复、下一次清理时清掉', async () => {
    const row = (await read('guide/configuration.md')).split('\n').find(line => line.includes('`retention.days`'))
    expect(row).toBeDefined()
    expect(row).toContain('`14`')
    expect(row).toContain('调小后，已超过新天数的已删记忆和撤销记录不能再恢复，下一次清理时清掉')
  })
})
