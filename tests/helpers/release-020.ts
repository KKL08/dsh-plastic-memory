import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { runInThisContext } from 'node:vm'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { Scope } from '../../src/scope.ts'

/**
 * 已发布的 0.2.0 包（开发依赖里的别名），在同一个记忆根上扮演旧版本，逐行对照新旧版本共用的兼容表。
 * 只按文件路径加载它编译好的存储层：入口要有宿主在跑才加载得起来。
 */
const require = createRequire(import.meta.url)
const releaseDir = dirname(require.resolve('dsh-plastic-memory-0.2.0/package.json'))

export interface Release020Table {
  create(record: MemoryRecord): Promise<void>
  update(id: string, from: Scope, fn: (current: MemoryRecord) => MemoryRecord): Promise<MemoryRecord>
  /** 整条替换：0.2.0 的 memory_save 改写走这条，记录由调用方给全（它读出来的记录不带新键） */
  put(value: MemoryRecord, from: Scope | undefined): Promise<unknown>
  locate(id: string, target: Scope): Promise<{ record: MemoryRecord } | undefined>
  /** 物理删除（0.2.0 的彻底删除、密钥硬删走这条）。 */
  delete(id: string, at: Scope): Promise<boolean>
  /** 0.2.0 的维护点：最近删除按它写死的 14 天清。 */
  maintain(dirs: string[]): Promise<void>
}

const quiet = { info() {}, warn() {}, error() {}, debug() {} }

export async function openRelease020Table(opts: { root: string; stats: unknown; now?: () => number }): Promise<Release020Table> {
  const url = pathToFileURL(join(releaseDir, 'lib', 'storage', 'file-table.js')).href
  const mod = await import(url) as { FileTable: new (options: object) => Release020Table }
  return new mod.FileTable({ ...opts, log: quiet })
}

/** 0.2.0 的待决账本表（它自己的侧表实现和条目 schema）：list 读出它认得的条目，解析不了的跳过并记日志。 */
export interface Release020Pending { list(): Promise<Array<[string, { id: string }]>> }

export async function openRelease020Pending(opts: { root: string; warnings: string[] }): Promise<Release020Pending> {
  const load = async <T>(...path: string[]) => await import(pathToFileURL(join(releaseDir, 'lib', ...path)).href) as T
  const sidecar = await load<{ SidecarStore: new (options: object) => { pending: Release020Pending } }>('storage', 'sidecar.js')
  const schema = await load<Record<string, unknown>>('governance', 'schema.js')
  const log = { ...quiet, warn: (message: string) => { opts.warnings.push(message) } }
  return new sidecar.SidecarStore({
    root: opts.root, log,
    schemas: { snapshots: schema.memorySnapshotSchema, pending: schema.pendingDecisionSchema, scanCache: schema.scanCacheSchema, adviceIgnores: schema.adviceIgnoreSchema },
  }).pending
}

/**
 * 0.2.0 的待决账本（它自己的店，套在它自己的侧表上）：挂账、收拢重复、全局体检的清遗留垂直条目、删除记忆时的悬空引用清理，
 * 都按它认得的条目做（解析不了的跳过）。
 */
export interface Release020Decisions {
  list(): Promise<Array<{ id: string; memoryIds: string[]; baselineRef?: string }>>
  upsert(input: { memoryIds: string[]; summary: string; baselineRef?: string; workspaces?: string[]; fingerprint?: string }, now: number): Promise<{ created: boolean; entry: { id: string } }>
  dropStaleGlobalVertical(globalBaseline: readonly string[] | null, read: (id: string) => MemoryRecord | undefined): Promise<void>
  removeByMemoryIds(memoryIds: string[], keepId?: string): Promise<number>
  /** 按冲突身份认领后执行 fn（它的挂账就在这把认领里做）；认领不到不等待。 */
  withPairClaim<R>(entry: { memoryIds: string[]; baselineRef?: string }, fn: () => Promise<R>): Promise<{ isClaimed: true; value: R } | { isClaimed: false }>
}

export async function openRelease020Decisions(opts: { root: string; warnings: string[] }): Promise<Release020Decisions> {
  const pending = await openRelease020Pending(opts)
  const mod = await import(pathToFileURL(join(releaseDir, 'lib', 'governance', 'decisions.js')).href) as { PendingDecisionsStore: new (table: unknown) => Release020Decisions }
  return new mod.PendingDecisionsStore(pending)
}

/**
 * 0.2.0 在同一个记忆根上的一整套存储（按它入口里的接线搭）：文件表、侧表、待决账本、快照、体检记录、视图写入器。
 * 体检的模型是替身（照它要的格式回「没有问题」）；指令文件读成「没有」，不读本机家目录。视图写入器的替换间隔不真等。
 */
export interface Release020Runtime {
  table: Release020Table
  decisions: Release020Decisions & {
    /** 按它写死的 14 天清已结清条目的撤销信息。 */
    sweep(now: number): Promise<void>
  }
  snapshots: {
    capture(input: { operation: string; description: string; records: MemoryRecord[] }, now: number): Promise<{ id: string }>
    /** 按它写死的 14 天清快照。 */
    sweep(now: number): Promise<void>
  }
  /**
   * 全局体检做规则和内容检查，跑完写完成记录，按全局指令文件清遗留的纵向条目。
   * 发起方是 manual（它认得的手动体检），完成记录它自己读得回来。
   */
  checkupGlobal(): Promise<{ kind: string }>
  views: {
    rewriteAll(): Promise<unknown>
    requestWorkspace(cwd: string, workspacePath: string): Promise<void>
  }
  /** 它的视图版本号。 */
  viewVersion: number
}

/** 0.2.0 内容检查的模型替身：每批都按它要的 JSON 格式回没有发现。 */
const noFindingsModel = { complete: async () => '{"findings":[]}' }

/** warnings：给了就收下存储层和视图写入器的告警（写失败它只记日志、不往外抛）。 */
export async function openRelease020Runtime(opts: { root: string; now: () => number; warnings?: string[] }): Promise<Release020Runtime> {
  const load = async <T>(...path: string[]) => await import(pathToFileURL(join(releaseDir, 'lib', ...path)).href) as T
  type Ctor = new (...args: unknown[]) => never
  const [sidecarMod, governanceSchema, fileTableMod, storeMod, decisionsMod, snapshotsMod, ignoresMod, checkupsMod, autoMod, registryMod, scanMod, viewsMod, contractMod] = await Promise.all([
    load<{ SidecarStore: Ctor }>('storage', 'sidecar.js'),
    load<Record<string, unknown>>('governance', 'schema.js'),
    load<{ FileTable: Ctor }>('storage', 'file-table.js'),
    load<{ MemoryStore: Ctor }>('store.js'),
    load<{ PendingDecisionsStore: Ctor }>('governance', 'decisions.js'),
    load<{ SnapshotStore: Ctor }>('governance', 'snapshots.js'),
    load<{ AdviceIgnoreStore: Ctor }>('governance', 'advice-ignores.js'),
    load<{ CheckupRecordStore: Ctor }>('governance', 'checkup-records.js'),
    load<{ AutoCheckupSettingStore: Ctor }>('governance', 'auto-checkups.js'),
    load<{ buildTypeRegistry(config: object): unknown }>('type-registry.js'),
    load<{ runScan(input: object, deps: object, run?: object): Promise<{ kind: string }> }>('tools', 'scan.js'),
    load<{ ViewWriter: Ctor; collectGlobalViews(deps: object): Promise<unknown>; collectCheckupView(deps: object): Promise<unknown> }>('gui', 'view-writer.js'),
    load<{ GUI_VIEW_VERSION: number }>('gui', 'contract.js'),
  ])
  const log = { ...quiet, warn: (...args: unknown[]) => { opts.warnings?.push(args.map(String).join(' ')) } }
  const { root, now } = opts
  const sidecar = new sidecarMod.SidecarStore({
    root, log, now,
    schemas: { snapshots: governanceSchema.memorySnapshotSchema, pending: governanceSchema.pendingDecisionSchema, scanCache: governanceSchema.scanCacheSchema, adviceIgnores: governanceSchema.adviceIgnoreSchema },
  }) as unknown as Record<'snapshots' | 'pending' | 'scanCache' | 'recallStats' | 'adviceIgnores' | 'checkups' | 'autoCheckups' | 'lock', unknown>
  const table = new fileTableMod.FileTable({ root, stats: sidecar.recallStats, log, now }) as Release020Table
  const store = new storeMod.MemoryStore(table, log, sidecar.recallStats)
  const decisions = new decisionsMod.PendingDecisionsStore(sidecar.pending, sidecar.lock) as Release020Runtime['decisions']
  const snapshots = new snapshotsMod.SnapshotStore(sidecar.snapshots) as Release020Runtime['snapshots']
  const ignores = new ignoresMod.AdviceIgnoreStore(sidecar.adviceIgnores)
  const checkups = new checkupsMod.CheckupRecordStore(sidecar.checkups)
  const autoCheckups = new autoMod.AutoCheckupSettingStore(sidecar.autoCheckups)
  const registry = registryMod.buildTypeRegistry({ template: 'coding', customTypes: {}, scenes: {}, removedPresetTypes: [] })
  const instructions = async () => ({ kind: 'none' })
  const cache = sidecar.scanCache
  const viewDeps = { store, decisions, snapshots, cache, ignores, checkups, autoCheckups, registry, memoryRoot: root, now, log }
  const views = new viewsMod.ViewWriter({
    memoryRoot: root, now, sleep: async () => {}, lock: sidecar.lock,
    log,
    collect: () => viewsMod.collectGlobalViews(viewDeps),
    collectCheckups: () => viewsMod.collectCheckupView({ store, checkups, autoCheckups, cache }),
  }) as Release020Runtime['views']
  return {
    table, decisions, snapshots, views, viewVersion: contractMod.GUI_VIEW_VERSION,
    checkupGlobal: () => scanMod.runScan(
      { target: { kind: 'scope', scope: { kind: 'global' } }, layers: 'full', llm: noFindingsModel, startedAt: now() },
      { store, registry, decisions, cache, ignores, checkups, instructions, now },
      { by: 'manual' },
    ),
  }
}

/** 0.2.0 的插件配置 schema：从它的入口模块取，构造出来就是宿主按它加载配置时拿到的值。 */
export async function openRelease020Config(): Promise<new (raw: unknown) => { search: Record<string, unknown> }> {
  const mod = await import(pathToFileURL(join(releaseDir, 'lib', 'index.js')).href) as { Config: new (raw: unknown) => { search: Record<string, unknown> } }
  return mod.Config
}

/** 0.2.0 读侧表条目用的 schema（体检记录、语义缓存、待决条目）：新版写的东西拿它解析，看旧版能不能照读。 */
export interface Release020Schemas {
  checkupRecord: { safeParse(value: unknown): { success: boolean; data?: unknown } }
  scanCache: { safeParse(value: unknown): { success: boolean; data?: unknown } }
  pendingDecision: { safeParse(value: unknown): { success: boolean; data?: unknown } }
}

export async function loadRelease020Schemas(): Promise<Release020Schemas> {
  const load = async (...path: string[]) => await import(pathToFileURL(join(releaseDir, 'lib', ...path)).href) as Record<string, Release020Schemas['checkupRecord']>
  const storage = await load('storage', 'schema.js')
  const governance = await load('governance', 'schema.js')
  return { checkupRecord: storage.checkupRecordSchema!, scanCache: governance.scanCacheSchema!, pendingDecision: governance.pendingDecisionSchema! }
}

/** 0.2.0 浏览器半侧读视图文件的结果：ready 读得懂；outdated 版本号不是它的，它会请服务端重写；error 读不懂。 */
export type Release020ViewRead = { status: 'ready'; data: unknown } | { status: 'outdated' } | { status: 'error'; message: string }

/**
 * 0.2.0 浏览器半侧读视图文件的那个函数。它打包在界面包里、包没有导出它：按宿主的加载方式执行整个界面包
 * （包把自己交给 window.__ModuleLoader__，工厂函数拿宿主给的 require 取 react、zod），执行前在工厂函数末尾把它挂到导出上。
 * 跑的是包里原样的代码，只多这一处导出。
 */
export async function loadRelease020ParseView(): Promise<(name: string, text: string) => Release020ViewRead> {
  const text = await readFile(join(releaseDir, 'lib', 'client.js'), 'utf8')
  const tail = text.lastIndexOf('return module.exports;')
  const patched = `${text.slice(0, tail)}module.exports.__parseView = parseView;\n${text.slice(tail)}`
  let factory: ((req: NodeJS.Require) => { __parseView: (name: string, text: string) => Release020ViewRead }) | undefined
  const run = runInThisContext(`(function (window) {\n${patched}\n})`) as (window: unknown) => void
  run({ __ModuleLoader__: { load: (def: { factory: typeof factory }) => { factory = def.factory } } })
  return factory!(require).__parseView
}
