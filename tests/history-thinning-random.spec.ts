import { afterEach, beforeEach, expect, it } from 'vitest'
import fc from 'fast-check'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commitChange } from '../src/commit-change.ts'
import { SnapshotStore } from '../src/governance/snapshots.ts'
import { thinHistory } from '../src/history-thinning.ts'
import { premiseDigest } from '../src/links.ts'
import { DAY_MS, type HistoryRetention } from '../src/retention.ts'
import { FileTable } from '../src/storage/file-table.ts'
import type { HistoryLayer } from '../src/storage/history.ts'
import { GLOBAL_DIR } from '../src/storage/paths.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { MemoryStore } from '../src/store.ts'
import { interleaveRuns, interleaveSeed } from './helpers/interleave.ts'
import { record } from './helpers/record.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'

// 疏化和插件自己的写入随机交错：几路同时发起（状态变化留新版本、新决定引用当前版、时钟前进、疏化），
// 做完之后：被任何决定引用为前提的那一版都还在（或就是当前版），第一版还在，全留期内的都在，每个间隔里最新的那版都在。
// 疏化和写入都在写入段里，交错的粒度是写入段；不拿锁的手改不在这里（不承诺的窗口）。

const GLOBAL = { kind: 'global' } as const
const THINNED: HistoryRetention = { mode: 'thinned', keepAllDays: 14, thinEveryDays: 7 }
const T0 = 900 * DAY_MS

type Step =
  | { kind: 'change' }
  | { kind: 'cite' }
  | { kind: 'advance'; days: number }
  | { kind: 'thin' }

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: 'change' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'cite' as const }) },
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 9 }).map(days => ({ kind: 'advance' as const, days })) },
  { weight: 2, arbitrary: fc.constant({ kind: 'thin' as const }) },
)

let base: string
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'pm-history-thinning-random-')) })
afterEach(async () => { await rm(base, { recursive: true, force: true }) })

// 种子：缺省固定（helpers/interleave.ts），PM_INTERLEAVE_SEED 覆盖；轮数缺省 60，PM_INTERLEAVE_RUNS 覆盖
const RUNS = interleaveRuns(60)

it('疏化和状态变化、引用、时钟前进随机交错：被引用的版本、第一版、全留期内的、每个间隔里最新的都还在', async () => {
  await fc.assert(fc.asyncProperty(fc.array(fc.array(stepArb, { minLength: 1, maxLength: 4 }), { minLength: 2, maxLength: 6 }), async (waves) => {
    // 每轮一个新目录：上一轮的东西不影响这一轮
    const root = await mkdtemp(join(base, 'run-'))
    const warns: string[] = []
    const log = { info() {}, error() {}, warn: (message: string) => { warns.push(message) } }
    const clock = { now: T0 }
    const sidecar = new SidecarStore({ root, log, now: () => clock.now, schemas: sidecarSchemas })
    const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, now: () => clock.now }), log, sidecar.recallStats)
    const snapshots = new SnapshotStore(sidecar.snapshots)
    const layer: HistoryLayer = { dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } }
    await store.create(record({ id: 'mem_s', name: '部署方式', content: '起点', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    let sessions = 0
    let decisions = 0
    /** 看到过的每一版（版本 id → 结束时刻）：疏化删掉之后从这里核对该留的还在。 */
    const seen = new Map<string, number>()
    const note = async () => { for (const v of (await store.history.list(layer, 'mem_s')).versions) seen.set(v.versionId, v.endedAt) }

    const run = async (step: Step): Promise<void> => {
      switch (step.kind) {
        case 'change': {
          const n = ++sessions
          const target = (await store.get('mem_s', GLOBAL))!
          await commitChange({ target, scope: GLOBAL, kind: 'state-change', fields: { content: `第 ${n} 版` }, by: 'main', sessionId: `s${n}`, reason: `第 ${n} 次变化`, at: clock.now }, { store, snapshots })
          await note()
          return
        }
        case 'cite': {
          const n = ++decisions
          await store.writeSection(async () => {
            const current = (await store.get('mem_s', GLOBAL))!
            await store.create(record({ id: `mem_dec_${n}`, name: `决定 ${n}`, type: 'decision', premises: [{ id: 'mem_s', digest: premiseDigest(current) }] }))
          })
          return
        }
        case 'advance': clock.now += step.days * DAY_MS; return
        case 'thin': await thinHistory({ store, snapshots }, GLOBAL, THINNED, clock.now, log)
      }
    }
    // 一波里的几步同时发起；等每一步都落定再看结果，出错的步骤不留下还在跑的写入
    for (const wave of waves) {
      const settled = await Promise.allSettled(wave.map(run))
      const failed = settled.find(r => r.status === 'rejected')
      if (failed !== undefined) throw (failed as PromiseRejectedResult).reason
    }
    await note()
    await thinHistory({ store, snapshots }, GLOBAL, THINNED, clock.now, log)

    const present = new Map((await store.history.list(layer, 'mem_s')).versions.map(v => [v.versionId, v]))
    const current = (await store.get('mem_s', GLOBAL))!
    // 被引用为前提的：要么是当前版，要么在历史里
    const presentDigests = new Set([...present.values()].map(v => premiseDigest(v.record)))
    for (const r of (await store.readRaw(GLOBAL, { includeArchive: true })).records) {
      for (const p of r.record.premises ?? []) {
        expect(p.digest === premiseDigest(current) || presentDigests.has(p.digest), `${r.record.id} 引用的那一版不见了`).toBe(true)
      }
    }
    const byEnd = [...seen.entries()].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : 1))
    if (byEnd.length > 0) expect(present.has(byEnd[0]![0]), '第一版不见了').toBe(true)
    for (const [id, endedAt] of byEnd) if (endedAt >= clock.now - 14 * DAY_MS) expect(present.has(id), `全留期内的 ${id} 不见了`).toBe(true)
    const newestOfBucket = new Map<number, string>()
    for (const [id, endedAt] of byEnd) newestOfBucket.set(Math.floor(endedAt / (7 * DAY_MS)), id)
    for (const id of newestOfBucket.values()) expect(present.has(id), `间隔里最新的 ${id} 不见了`).toBe(true)
    // 反过来：最后那次疏化之后，留着的每一版都有留下的理由（真的疏化了，不是一版都不删）
    const cited = new Set((await store.readRaw(GLOBAL, { includeArchive: true })).records.flatMap(r => (r.record.premises ?? []).map(p => p.digest)))
    const keepers = new Set([byEnd[0]?.[0], ...newestOfBucket.values()])
    for (const v of present.values()) {
      const isKept = keepers.has(v.versionId) || v.endedAt >= clock.now - 14 * DAY_MS || cited.has(premiseDigest(v.record))
      expect(isKept, `${v.versionId} 该疏化掉却还在`).toBe(true)
    }
    expect(warns).toEqual([])
  }), { seed: interleaveSeed(), numRuns: RUNS })
}, Math.max(60_000, RUNS * 2_000))
