import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { assembleCore } from '../../src/assembly/core.ts'
import type { commitChange } from '../../src/commit-change.ts'
import type { pendingItemKey } from '../../src/gui/contract.ts'
import type { runOrganize } from '../../src/gui/organize-run.ts'
import type { collectGlobalViews } from '../../src/gui/view-writer.ts'
import type { checkupResults } from '../../src/gui/views.ts'
import type { createCrossProcessLock } from '../../src/storage/root-lock.ts'
import type { premiseBlockOf } from '../../src/tools/undo-premise.ts'
import { sidecarSchemas } from './sidecar-schemas.ts'

/**
 * 已发布的 0.2.2 包（开发依赖里的别名），扮演共用一个记忆根的旧版本：它的界面怎么读新版写的视图，它的存储怎么读写同一份数据。
 * 只按文件路径加载它编译好的各个模块：入口要有宿主在跑才装配得起来。
 */
const require = createRequire(import.meta.url)
const releaseDir = dirname(require.resolve('dsh-plastic-memory-0.2.2/package.json'))

export interface Release022PendingContract {
  /** 它解析待处理视图用的 schema。 */
  pendingViewSchema: {
    safeParse(value: unknown): { success: boolean; data?: { items: unknown[] }; error?: { issues: Array<{ path: PropertyKey[] }> } }
  }
  /** 它的视图版本号。 */
  viewVersion: number
}

export async function loadRelease022PendingContract(): Promise<Release022PendingContract> {
  const url = pathToFileURL(join(releaseDir, 'lib', 'gui', 'contract.js')).href
  const mod = await import(url) as { pendingViewSchema: Release022PendingContract['pendingViewSchema']; GUI_VIEW_VERSION: number }
  return { pendingViewSchema: mod.pendingViewSchema, viewVersion: mod.GUI_VIEW_VERSION }
}

type Core = ReturnType<typeof assembleCore>

/** 一个版本在一个记忆根上的存储，和要拿它对照的几个函数：换成另一个版本，用例照样跑。 */
export interface StorageRelease extends Pick<Core, 'store' | 'sidecar' | 'snapshots' | 'decisions' | 'checkups' | 'holds'> {
  commitChange: typeof commitChange
  runOrganize: typeof runOrganize
  premiseBlockOf: typeof premiseBlockOf
  pendingItemKey: typeof pendingItemKey
  checkupResults: typeof checkupResults
  createCrossProcessLock: typeof createCrossProcessLock
  /** 收一遍全局视图，返回待处理那一份。 */
  pendingView(): Promise<Awaited<ReturnType<typeof collectGlobalViews>>['pending']>
  /** 关掉操作日志库和派生索引库的连接。 */
  close(): void
}

/**
 * 0.2.2 在一个记忆根上的存储，照它入口里的接线搭；本机状态目录由它自己按记忆根的路径算。warnings 收下它的告警。
 * 用到的方法和函数，名字、参数都和现在的一样，所以借现在的类型；做的事全是发布包自己的。
 */
export async function openRelease022Storage(root: string, warnings: string[] = []): Promise<StorageRelease> {
  type Module = Record<string, any>
  const load = async (...path: string[]) => await import(pathToFileURL(join(releaseDir, 'lib', ...path)).href) as Module
  const [
    paths, rootLock, sidecarModule, opJournal, derivedIndex, fileTable, storeModule, decisionsModule, opSteps, snapshotsModule, change, ignoresModule, holdsModule, checkupsModule,
    typeRegistry, viewWriter, views, contract, organizeRun, undoPremise,
  ] = await Promise.all([
    load('storage', 'paths.js'), load('storage', 'root-lock.js'), load('storage', 'sidecar.js'), load('storage', 'op-journal.js'), load('storage', 'derived-index.js'),
    load('storage', 'file-table.js'), load('store.js'), load('governance', 'decisions.js'), load('governance', 'op-steps.js'), load('governance', 'snapshots.js'),
    load('commit-change.js'), load('governance', 'advice-ignores.js'), load('governance', 'pending-holds.js'), load('governance', 'checkup-records.js'), load('type-registry.js'),
    load('gui', 'view-writer.js'), load('gui', 'views.js'), load('gui', 'contract.js'), load('gui', 'organize-run.js'), load('tools', 'undo-premise.js'),
  ])
  const log = { info() {}, warn: (message: string) => { warnings.push(message) }, error: (message: string) => { warnings.push(message) } }
  const stateDir = paths.localStateDir(root) as string
  const lock = rootLock.createRootLock({ root, log })
  const sidecar = new sidecarModule.SidecarStore({ root, lock, schemas: sidecarSchemas, log })
  const journal = new opJournal.OpJournal({ path: join(stateDir, paths.OP_JOURNAL_FILE), log })
  const index = new derivedIndex.DerivedIndex({ path: join(stateDir, paths.DERIVED_INDEX_FILE), log })
  const table = new fileTable.FileTable({ root, lock, journal, index, stats: sidecar.recallStats, log })
  const store = new storeModule.MemoryStore(table, log, sidecar.recallStats, journal)
  const decisions = new decisionsModule.PendingDecisionsStore(sidecar.pending, lock)
  const snapshots = new snapshotsModule.SnapshotStore(sidecar.snapshots)
  store.registerSteps(opSteps.ledgerSteps(decisions, log))
  store.registerSteps(change.historySteps(store, snapshots, log))
  const ignores = new ignoresModule.AdviceIgnoreStore(sidecar.adviceIgnores)
  const holds = new holdsModule.PendingHoldStore(sidecar.pendingHolds)
  const checkups = new checkupsModule.CheckupRecordStore(sidecar.checkups, { views: sidecar.scanCache, lock: sidecar.lock, log })
  const registry = typeRegistry.buildTypeRegistry({ template: 'custom', customTypes: {}, scenes: {}, removedPresetTypes: [] })
  return {
    store, sidecar, snapshots, decisions, checkups, holds,
    commitChange: change.commitChange, runOrganize: organizeRun.runOrganize, premiseBlockOf: undoPremise.premiseBlockOf,
    pendingItemKey: contract.pendingItemKey, checkupResults: views.checkupResults, createCrossProcessLock: rootLock.createCrossProcessLock,
    pendingView: async () => (await viewWriter.collectGlobalViews({ store, decisions, cache: sidecar.scanCache, ignores, holds, registry, memoryRoot: root, log })).pending,
    close: () => { journal.close(); index.close() },
  }
}
