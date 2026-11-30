import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DAY_MS } from '../src/retention.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { ARCHIVE_DIR, GLOBAL_DIR } from '../src/storage/paths.ts'
import type { RecallStats } from '../src/storage/schema.ts'
import { InMemoryKvTable } from './helpers/in-memory-kv.ts'
import { record } from './helpers/record.ts'
import { openRelease020Config, openRelease020Table } from './helpers/release-020.ts'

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

  it('0.2.0 读到 retention.days、history.* 这些新键照常加载、不报错', async () => {
    const Release020Config = await openRelease020Config()
    expect(() => new Release020Config({ retention: { days: 30 }, history: { mergeWindowMinutes: 60, retention: 'recent', keepAllDays: 3, thinEveryDays: 1, keepRecent: 5 } })).not.toThrow()
  })
})
