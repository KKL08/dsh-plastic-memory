import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RootLockTimeoutError } from '../../src/errors.ts'
import type { RootLock } from '../../src/root-lock.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DAY_MS, HISTORY_RETENTION_DEFAULTS, type RawHistoryRetention } from '../../src/retention.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { STATE_CHANGE_VERSION, newVersionId, type HistoryLayer } from '../../src/storage/history.ts'
import { GLOBAL_DIR, workspaceDirName } from '../../src/storage/paths.ts'
import { defaultRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { THIN_HISTORY_STEP, thinHistoryStep } from '../../src/tools/dreams-thin.ts'
import type { DreamsStepContext } from '../../src/tools/dreams-run.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { premiseDigest } from '../../src/links.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 清理的两个入口：快照冻结（维护做完、快照冻结交出之后在后台清理，范围同维护）和记忆梦境运行计划里的清理一步。
// 默认全部保留，两个入口都不删；配置原值在入口校验，打开清理时天数坏了这次不清理、记一条 warn。真实临时目录上的文件表，固定时钟。

const HOUR = 3_600_000
const at = (day: number, hour = 0) => day * DAY_MS + hour * HOUR
const NOW = at(1001)
const WS = '/tmp/pm-history-thinning-entries-ws'
const GLOBAL = { kind: 'global' } as const
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const CLEANUP: RawHistoryRetention = { cleanupOldVersions: true, keepAllDays: 14 }
const BAD: RawHistoryRetention = { cleanupOldVersions: true, keepAllDays: -1 }
/** 版本链：只有第 2 版（第 946 天）在 14 天的保留期之外，其余三版都在期内。清理删第 2 版。 */
const CHAIN: ReadonlyArray<[n: number, endedAt: number]> = [[1, at(988, 1)], [2, at(946, 12)], [3, at(990)], [4, at(1000)]]

let root: string
let warns: string[]
const log = { info() {}, error() {}, warn: (message: string) => { warns.push(message) } }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-history-thinning-entries-')); warns = [] })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const globalLayer = (): HistoryLayer => ({ dir: join(root, GLOBAL_DIR), loc: { scope: 'global' } })
const wsLayer = (): HistoryLayer => ({ dir: join(root, workspaceDirName(WS)), loc: { scope: 'workspace', workspacePath: WS } })

function env() {
  // 进程边界：记忆根写锁。armed 时下一次拿锁按超时失败（别的进程一直占着），fn 不执行
  const real = defaultRootLock(root, log)
  const lockFault = { armed: false }
  const lock: RootLock = {
    run: fn => {
      if (!lockFault.armed) return real.run(fn)
      lockFault.armed = false
      return Promise.reject(new RootLockTimeoutError(5_000))
    },
    isExclusive: () => real.isExclusive(),
  }
  const sidecar = new SidecarStore({ root, log, now: () => NOW, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log, now: () => NOW, lock }), log, sidecar.recallStats)
  return { store, snapshots: new SnapshotStore(sidecar.snapshots), lockFault }
}
type Env = ReturnType<typeof env>

const pageAt = (id: string, n: number | string, partial: Partial<MemoryRecord>) =>
  record({ id, name: `状态页 ${id}`, content: `第 ${n} 版`, createdAt: at(900), updatedAt: at(900), lastConfirmedAt: at(900), ...partial })

async function withChain(e: Env, id: string, layer: HistoryLayer, partial: Partial<MemoryRecord> = {}) {
  await e.store.create(pageAt(id, '现在', { updatedAt: NOW, lastConfirmedAt: NOW, ...partial }))
  for (const [n, endedAt] of CHAIN) {
    await e.store.history.write(layer, { versionId: newVersionId(endedAt, []), record: pageAt(id, n, partial), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
  }
}
const left = async (e: Env, id: string, layer: HistoryLayer) => (await e.store.history.list(layer, id)).versions.map(v => v.record.content)
const CLEANED_LEFT = ['第 1 版', '第 3 版', '第 4 版']
/** 一版没删时按结束时间列出：第 2 版最早。 */
const UNTOUCHED = ['第 2 版', '第 1 版', '第 3 版', '第 4 版']
/** 30 天前起每 8 天一版（第 971、979、987、995 天），返回按结束时间排的正文。 */
async function withEveryEightDays(e: Env, id: string) {
  await e.store.create(pageAt(id, '现在', { updatedAt: NOW, lastConfirmedAt: NOW }))
  const days = [971, 979, 987, 995]
  for (const day of days) {
    const endedAt = at(day)
    await e.store.history.write(globalLayer(), { versionId: newVersionId(endedAt, []), record: pageAt(id, `第 ${day} 天`, {}), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [{ op: 'update', at: endedAt }] })
  }
  return days.map(day => `第 第 ${day} 天 版`)
}

describe('默认配置：两个入口都一版不删', () => {
  it('30 天前起每 8 天一版的记忆：快照冻结后的维护和梦境最后一步各跑一次，一个不少', async () => {
    const e = env()
    const versions = await withEveryEightDays(e, 'mem_g')
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, historyRetention: HISTORY_RETENTION_DEFAULTS })
    const session = {}
    cache.setWorkspacePath(session, WS)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(versions)
    const step = thinHistoryStep({ store: e.store, snapshots: e.snapshots, historyRetention: () => HISTORY_RETENTION_DEFAULTS, now: () => NOW, log })
    const notDone: string[] = []
    await step.run({ scope: GLOBAL, shouldStop: () => false, notDone: (reason: string) => { notDone.push(reason) } } as unknown as DreamsStepContext)
    expect(await left(e, 'mem_g', globalLayer())).toEqual(versions)
    expect(notDone).toEqual([])
    expect(warns).toEqual([])
  })
})

describe('快照冻结', () => {
  it('冻结点维护之后接着疏化：全局和当前项目两层的历史都按配置疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    await withChain(e, 'mem_p', wsLayer(), { scope: 'workspace', workspacePath: WS })
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, historyRetention: CLEANUP })
    const maintain = vi.spyOn(e.store, 'maintain')
    const session = {}
    cache.setWorkspacePath(session, WS)
    expect(await cache.assemble(session)).toBeTypeOf('string')
    await cache.thinningIdle()
    expect(maintain).toHaveBeenCalledTimes(1)
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
    expect(warns).toEqual([])
  })

  it('整份核对（冻结点的维护）没做成：这次不疏化；下一次构建维护做成了再疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const errors: unknown[] = []
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log: { ...log, error: (_m: string, err?: unknown) => { errors.push(err) } }, historyRetention: CLEANUP })
    const session = {}
    cache.setWorkspacePath(session, WS)
    e.lockFault.armed = true
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(errors).toEqual([expect.any(RootLockTimeoutError)])
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    cache.markStale(session)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('打开清理、天数坏了：维护照做，这次不清理，记一条 warn', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, historyRetention: BAD })
    const maintain = vi.spyOn(e.store, 'maintain')
    const session = {}
    cache.setWorkspacePath(session, WS)
    expect(await cache.assemble(session)).toBeTypeOf('string')
    await cache.thinningIdle()
    expect(maintain).toHaveBeenCalledTimes(1)
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    expect(warns).toHaveLength(1)
  })

  it('疏化不挡冻结：疏化卡在删文件上时快照照常交出；放开之后在后台做完', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, historyRetention: CLEANUP })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let isEntered = false
    const remove = e.store.history.remove.bind(e.store.history)
    vi.spyOn(e.store.history, 'remove').mockImplementation(async (...args) => {
      isEntered = true
      await gate
      return remove(...args)
    })
    const session = {}
    cache.setWorkspacePath(session, WS)
    expect(await cache.assemble(session)).toBeTypeOf('string')
    await vi.waitFor(() => { expect(isEntered).toBe(true) })
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    release()
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('疏化抛错只记日志：快照照常交出，不按维护失败记；满一天后照常再疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const errors: Array<[string, unknown]> = []
    let clock = NOW
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => clock, log: { ...log, error: (m: string, err?: unknown) => { errors.push([m, err]) } }, historyRetention: CLEANUP })
    const census = vi.spyOn(e.store, 'census').mockRejectedValueOnce(new Error('注入的核对失败'))
    const session = {}
    cache.setWorkspacePath(session, WS)
    expect(await cache.assemble(session)).toBeTypeOf('string')
    await cache.thinningIdle()
    expect(errors).toEqual([[expect.stringContaining('疏化历史版本失败'), expect.objectContaining({ message: '注入的核对失败' })]])
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    census.mockRestore()
    clock = NOW + DAY_MS
    cache.markStale(session)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })
})

describe('快照冻结的疏化节流（同一个范围一天最多一次）', () => {
  /** 在用的记忆补一版要删的历史（和第 3 版同一个间隔、比它早），返回它的正文。 */
  const addStale = async (e: Env, id: string, layer: HistoryLayer) => {
    const endedAt = at(947)
    await e.store.history.write(layer, { versionId: newVersionId(endedAt, []), record: pageAt(id, '补的', {}), extras: {}, startedAt: endedAt - HOUR, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
    return '第 补的 版'
  }

  it('一天之内同一范围再冻结：不再疏化（只会多留）；满一天再冻结，重新完整核对后疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let clock = NOW
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => clock, log, historyRetention: CLEANUP })
    const session = {}
    cache.setWorkspacePath(session, WS)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
    const stale = await addStale(e, 'mem_g', globalLayer())
    clock = NOW + DAY_MS - 1
    cache.markStale(session)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toContain(stale)
    const other = {}
    cache.setWorkspacePath(other, WS)
    await cache.assemble(other)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toContain(stale)
    clock = NOW + DAY_MS
    cache.markStale(session)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('满一天再疏化不沿用上次的核对：期间新加的前提照样保住它引用的版本', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let clock = NOW
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => clock, log, historyRetention: CLEANUP })
    const session = {}
    cache.setWorkspacePath(session, WS)
    await cache.assemble(session)
    await cache.thinningIdle()
    const stale = await addStale(e, 'mem_g', globalLayer())
    await e.store.create(record({ id: 'mem_dec', name: '决定', type: 'decision', premises: [{ id: 'mem_g', digest: premiseDigest(pageAt('mem_g', '补的', {})) }] }))
    clock = NOW + 2 * DAY_MS
    cache.markStale(session)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toContain(stale)
  })

  it('别的项目的范围不受这个范围的节流影响；时钟往回拨了不算在间隔里', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let clock = NOW
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => clock, log, historyRetention: CLEANUP })
    const first = {}
    cache.setWorkspacePath(first, WS)
    await cache.assemble(first)
    await cache.thinningIdle()
    const stale = await addStale(e, 'mem_g', globalLayer())
    const elsewhere = {}
    cache.setWorkspacePath(elsewhere, `${WS}-other`)
    await cache.assemble(elsewhere)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).not.toContain(stale)
    await addStale(e, 'mem_g', globalLayer())
    clock = NOW - HOUR
    cache.markStale(first)
    await cache.assemble(first)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('没有真正疏化的那次不占一天一次的额度：配置坏了、核实不了（推迟）之后，同一天的下一次冻结照常疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let raw: RawHistoryRetention = BAD
    let isSnapshotsReadable = false
    const snapshots = {
      sweep: (now: number, batch: number) => e.snapshots.sweep(now, batch),
      listChecked: async () => (isSnapshotsReadable ? e.snapshots.listChecked() : { snapshots: [], isComplete: false }),
    }
    const cache = new SnapshotCache({ store: e.store, snapshots, registry, budget: 4000, now: () => NOW, log, get historyRetention() { return raw } })
    const freeze = async () => {
      const session = {}
      cache.setWorkspacePath(session, WS)
      await cache.assemble(session)
      await cache.thinningIdle()
    }
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    raw = CLEANUP
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    expect(warns.some(w => w.includes('snapshots-incomplete'))).toBe(true)
    isSnapshotsReadable = true
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('全部保留不占额度；resetThinning 清掉节流记录后，同一天的下一次冻结重新疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let raw: RawHistoryRetention = HISTORY_RETENTION_DEFAULTS
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, get historyRetention() { return raw } })
    const freeze = async () => {
      const session = {}
      cache.setWorkspacePath(session, WS)
      await cache.assemble(session)
      await cache.thinningIdle()
    }
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    raw = CLEANUP
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
    // 保留期改成 1 天：第 1、3 版也超期了，但同一天已清理过一次
    raw = { cleanupOldVersions: true, keepAllDays: 1 }
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
    cache.resetThinning()
    await freeze()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(['第 4 版'])
  })

  it('dispose 之后：在途的疏化停在下一个删除之前、dispose 等它停下才返回；之后的冻结不再启动疏化', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const cache = new SnapshotCache({ store: e.store, snapshots: e.snapshots, registry, budget: 4000, now: () => NOW, log, historyRetention: { cleanupOldVersions: true, keepAllDays: 1 } })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let entered!: () => void
    const isEntered = new Promise<void>(resolve => { entered = resolve })
    const remove = e.store.history.remove.bind(e.store.history)
    const removeSpy = vi.spyOn(e.store.history, 'remove').mockImplementation(async (...args) => {
      entered()
      await gate
      return remove(...args)
    })
    const session = {}
    cache.setWorkspacePath(session, WS)
    await cache.assemble(session)
    await isEntered
    let isDisposed = false
    const disposing = cache.dispose().then(() => { isDisposed = true })
    await Promise.resolve()
    expect(isDisposed).toBe(false)
    release()
    await disposing
    expect(removeSpy).toHaveBeenCalledTimes(1)
    expect(await left(e, 'mem_g', globalLayer())).toEqual(['第 1 版', '第 3 版', '第 4 版'])
    // 之后的冻结：维护照常（这里换成立即做成），疏化连写入段都不进
    vi.spyOn(e.store, 'maintain').mockResolvedValue(undefined)
    const section = vi.spyOn(e.store, 'writeSection')
    const later = {}
    cache.setWorkspacePath(later, WS)
    await cache.assemble(later)
    await cache.thinningIdle()
    expect(section).not.toHaveBeenCalled()
    expect(removeSpy).toHaveBeenCalledTimes(1)
  })

  it('快照表没给 listChecked：这次不疏化，记 warn', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const cache = new SnapshotCache({ store: e.store, snapshots: { sweep: async () => {} }, registry, budget: 4000, now: () => NOW, log, historyRetention: CLEANUP })
    const session = {}
    cache.setWorkspacePath(session, WS)
    await cache.assemble(session)
    await cache.thinningIdle()
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    expect(warns.filter(w => w.includes('历史版本'))).toHaveLength(1)
  })
})

describe('记忆梦境的疏化一步', () => {
  const ctxOf = (scope: DreamsStepContext['scope'], extra: Partial<DreamsStepContext> = {}) =>
    ({ scope, shouldStop: () => false, notDone: () => {}, ...extra }) as unknown as DreamsStepContext

  it('名字是 thin-history，不看有没有新变化；对这次运行的范围疏化，别的范围不动', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    await withChain(e, 'mem_p', wsLayer(), { scope: 'workspace', workspacePath: WS })
    const step = thinHistoryStep({ store: e.store, snapshots: e.snapshots, historyRetention: () => CLEANUP, now: () => NOW, log })
    expect(step.name).toBe(THIN_HISTORY_STEP)
    expect(step.name).toBe('thin-history')
    expect(step.needsChanges).toBe(false)
    await step.run(ctxOf({ kind: 'workspace', workspacePath: WS }))
    expect(await left(e, 'mem_p', wsLayer())).toEqual(CLEANED_LEFT)
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    await step.run(ctxOf(GLOBAL))
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('每次运行现读配置；打开清理、天数坏了这一步照常结束（不抛错），不清理，记一条 warn', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    let raw = BAD
    const step = thinHistoryStep({ store: e.store, snapshots: e.snapshots, historyRetention: () => raw, now: () => NOW, log })
    await step.run(ctxOf(GLOBAL))
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    expect(warns).toHaveLength(1)
    raw = CLEANUP
    await step.run(ctxOf(GLOBAL))
    expect(await left(e, 'mem_g', globalLayer())).toEqual(CLEANED_LEFT)
  })

  it('打开清理、保留期 3 天：超期的删、被引用为前提的留、今天补回的（结束时间在 30 天前）留', async () => {
    const e = env()
    const versions = await withEveryEightDays(e, 'mem_g')
    const backfilledAt = at(971, 12)
    await e.store.history.write(globalLayer(), { versionId: newVersionId(backfilledAt, []), record: pageAt('mem_g', '补回', {}), extras: {}, startedAt: backfilledAt - HOUR, endedAt: backfilledAt, kind: 'recovered', writes: [{ op: 'recover', at: NOW }] })
    await e.store.create(record({ id: 'mem_dec', name: '决定', type: 'decision', premises: [{ id: 'mem_g', digest: premiseDigest(pageAt('mem_g', '第 979 天', {})) }] }))
    const step = thinHistoryStep({ store: e.store, snapshots: e.snapshots, historyRetention: () => ({ cleanupOldVersions: true, keepAllDays: 3 }), now: () => NOW, log })
    await step.run(ctxOf(GLOBAL))
    expect(await left(e, 'mem_g', globalLayer())).toEqual(['第 补回 版', versions[1]])
  })

  it('该停了（让路、卸载）：在下一个删除之前停下，一份版本都不删；不另记跳过（整次已按让路收，这一步留 not-run）', async () => {
    const e = env()
    await withChain(e, 'mem_g', globalLayer())
    const notDone: string[] = []
    const step = thinHistoryStep({ store: e.store, snapshots: e.snapshots, historyRetention: () => CLEANUP, now: () => NOW, log })
    await step.run(ctxOf(GLOBAL, { shouldStop: () => true, notDone: (reason: string) => { notDone.push(reason) } }))
    expect(await left(e, 'mem_g', globalLayer())).toEqual(UNTOUCHED)
    expect(notDone).toEqual([])
  })
})
