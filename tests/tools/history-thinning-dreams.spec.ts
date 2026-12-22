import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DAY_MS, type RawHistoryRetention } from '../../src/retention.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { STATE_CHANGE_VERSION, newVersionId, type HistoryLayer } from '../../src/storage/history.ts'
import { GLOBAL_DIR, HISTORY_DIR } from '../../src/storage/paths.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { maintainStep, runDreams, type DreamsStep } from '../../src/tools/dreams-run.ts'
import { THIN_HISTORY_STEP, thinHistoryStep } from '../../src/tools/dreams-thin.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 记忆梦境里的疏化一步没做完（有推迟）时：只有这一步留 not-run、跳过清单记一条原因，其余步骤和整次运行照常做完、照常推进；
// 删到一半出错只记 warn，照常算做完。真实临时目录上的文件表和侧表，固定时钟，计划是「维护 → 疏化 → 记一笔」三步（不调模型），
// 最后一步只记下自己跑过，用来看疏化没做完时后面的步骤照常做。
// 进程边界：rmFailures 里的路径删的时候报权限错（删到一半出错）。
const { rmFailures } = vi.hoisted(() => ({ rmFailures: new Set<string>() }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const rm = (async (...args: Parameters<typeof actual.rm>) => {
    if (rmFailures.has(String(args[0]))) throw Object.assign(new Error('注入的删除失败'), { code: 'EACCES' })
    return actual.rm(...args)
  }) as typeof actual.rm
  return { ...actual, rm }
})

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const NOW = at(1001)
const GLOBAL = { kind: 'global' } as const
const CLEANUP: RawHistoryRetention = { cleanupOldVersions: true, keepAllDays: 14 }
const CHAIN: ReadonlyArray<[n: number, endedAt: number]> = [[1, at(946, 1)], [2, at(946, 12)], [3, at(948)], [4, at(1000)]]

let root: string
let warns: string[]
const log = { info() {}, error() {}, warn: (message: string) => { warns.push(message) } }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-thinning-dreams-')); warns = [] })
afterEach(async () => {
  rmFailures.clear()
  await rm(root, { recursive: true, force: true })
})

const globalLayer = (): HistoryLayer => ({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } })
const pageAt = (id: string, n: number | string, partial: Partial<MemoryRecord> = {}) =>
  record({ id, name: `状态页 ${id}`, content: `第 ${n} 版`, createdAt: at(900), updatedAt: at(900), lastConfirmedAt: at(900), ...partial })

function env() {
  const sidecar = new SidecarStore({ root, log, now: () => NOW, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, now: () => NOW }), log, sidecar.recallStats)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
  let runs = 0
  const after = { runs: 0 }
  const afterStep: DreamsStep = { name: 'after-thin', needsChanges: false, run: async () => { after.runs++ } }
  const run = () => runDreams(GLOBAL, { by: 'manual' }, {
    store, snapshots, decisions: new PendingDecisionsStore(sidecar.pending, sidecar.lock), dreams,
    claimScope: async () => ({ release: async () => {} }),
    activity: async () => ({ isComplete: true, workspaces: new Map() }),
    resolveLlm: async () => { throw new Error('这份计划不调模型') },
    config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0 }),
    isGovernanceEnabled: () => true,
    plan: [maintainStep({ store, maxTopics: () => 30 }), thinHistoryStep({ store, snapshots, historyRetention: () => CLEANUP, now: () => NOW, log }), afterStep],
    interval: () => () => {}, now: () => NOW, newRunId: () => `run-${++runs}`, log,
  })
  return { store, dreams, run, after }
}
type Env = ReturnType<typeof env>

async function withChain(e: Env, id: string) {
  await e.store.create(pageAt(id, '现在', { updatedAt: NOW, lastConfirmedAt: NOW }))
  for (const [n, endedAt] of CHAIN) {
    await e.store.history.write(globalLayer(), { versionId: newVersionId(endedAt, []), record: pageAt(id, n), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
  }
}
const thinState = (result: Awaited<ReturnType<Env['run']>>) => result.steps.find(s => s.name === THIN_HISTORY_STEP)?.state

describe('记忆梦境的疏化一步没做完', () => {
  it('有版本文件解析不了（历史读不全）：只有疏化这一步留 not-run、跳过清单记一条原因；其余步骤和整次运行照常做完、写完成记录', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    const broken = join(globalLayer().dir, HISTORY_DIR, 'mem_s', 'broken.md')
    await writeFile(broken, '不是版本文件')
    const first = await e.run()
    expect(first.kind).toBe('completed')
    expect(first.steps).toEqual([
      { name: 'maintain', state: 'done' }, { name: THIN_HISTORY_STEP, state: 'not-run' }, { name: 'after-thin', state: 'done' },
    ])
    expect(e.after.runs).toBe(1)
    const record1 = (await e.dreams.read()).records.get('global')
    expect(record1?.completed?.runId).toBe('run-1')
    // 不按出错收：没有出错退避，也没有没做完的记录
    expect(record1?.unfinished).toBeUndefined()
    expect(record1?.failure).toBeUndefined()
    expect(record1?.lastResult?.kind).toBe('completed')
    expect(record1?.lastResult?.skipped).toEqual({ items: [{ step: THIN_HISTORY_STEP, kind: 'step', target: THIN_HISTORY_STEP, reason: 'history-incomplete' }], total: 1, counts: [] })
    await rm(broken)
    const second = await e.run()
    expect(second.kind).toBe('completed')
    expect(thinState(second)).toBe('done')
    const record2 = (await e.dreams.read()).records.get('global')
    expect(record2?.completed?.runId).toBe('run-2')
    expect(record2?.lastResult?.skipped).toBeUndefined()
  })

  it('删到一半出错：只记 warn，这一步照常算做完', async () => {
    const e = env()
    await withChain(e, 'mem_s')
    rmFailures.add(join(globalLayer().dir, HISTORY_DIR, 'mem_s', `${newVersionId(CHAIN[1]![1], [])}.md`))
    const result = await e.run()
    expect(result.kind).toBe('completed')
    expect(thinState(result)).toBe('done')
    expect(warns.some(w => w.includes('删到一半出错'))).toBe(true)
    expect((await e.dreams.read()).records.get('global')?.lastResult?.skipped).toBeUndefined()
  })
})
