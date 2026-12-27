import { join } from 'node:path'
import { historySteps } from '../commit-change.ts'
import { AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import { AutoCheckupSettingStore } from '../governance/auto-checkups.ts'
import { ModelSelectionStore } from '../governance/background-llm.ts'
import { CheckupRecordStore } from '../governance/checkup-records.ts'
import { PendingDecisionsStore } from '../governance/decisions.ts'
import { DreamSnapshots } from '../governance/dream-snapshots.ts'
import { resolveDreamsConfig } from '../governance/dreams-gate.ts'
import { DreamsStore } from '../governance/dreams-records.ts'
import { createInstructionReader, type InstructionsModule } from '../governance/instructions.ts'
import { ledgerSteps, reviewSteps } from '../governance/op-steps.ts'
import { PendingHoldStore } from '../governance/pending-holds.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../governance/schema.ts'
import { SnapshotStore } from '../governance/snapshots.ts'
import { stalenessNote } from '../record-freshness.ts'
import { retentionMsReader, type RawHistoryRetention } from '../retention.ts'
import { CheckupCache } from '../storage/checkup-cache.ts'
import { DerivedIndex } from '../storage/derived-index.ts'
import { FileTable } from '../storage/file-table.ts'
import type { LegacyKvTables } from '../storage/legacy-kv-import.ts'
import { OpJournal } from '../storage/op-journal.ts'
import { CHECKUP_CACHE_FILE, DERIVED_INDEX_FILE, DREAM_SNAPSHOTS_DIR, OP_JOURNAL_FILE, STATE_DIR, localStateDir } from '../storage/paths.ts'
import { createRootLock } from '../storage/root-lock.ts'
import { SidecarStore } from '../storage/sidecar.ts'
import { atomicWrite } from '../storage/state-files.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { MemoryStore } from '../store.ts'
import { relatedRecheckHook } from '../tools/related-recheck.ts'
import { goneCopies } from '../tools/workspace-gate.ts'
import { buildTypeRegistry, type TypeRegistry } from '../type-registry.ts'
import { VectorLayer } from '../vector/lifecycle.ts'
import type { CoreSettings } from './settings.ts'

/** 这台机器上各样东西的位置，由接线解析好。 */
export interface CoreEnvironment {
  memoryRoot: string
}

/** 核心要宿主提供的能力。 */
export interface CoreCapabilities {
  /** 按引用名取凭据的值；没有为 undefined。 */
  resolveCredential(ref: string): Promise<string | undefined>
  /** 加载宿主的指令文件包，用到时才调；加载不了就抛错，垂直冲突检测跳过，体检打 baseline-missing。 */
  loadInstructions(): Promise<InstructionsModule>
  /** 打开旧 KV，做一次性导入；没有旧 KV 的宿主不给。什么时候调、返回 undefined 的含义见 SidecarStoreOptions。 */
  openLegacyKv?: () => Promise<LegacyKvTables | undefined>
}

export interface CoreInputs {
  environment: CoreEnvironment
  settings: CoreSettings
  log: MemoryLogger
  capabilities: CoreCapabilities
}

/** 卸载时要跑的一步清理。 */
export interface CoreCleanup {
  label: string
  run(): void | Promise<void>
}

/**
 * 核心装配：建出存储和各用例的依赖，不认识宿主。从头到尾同步跑完、不碰磁盘；返回之前外面拿不到任何对象，
 * 所以补做步骤的处理器一定先于第一次写入登记好。
 */
export function assembleCore({ environment, settings, log, capabilities }: CoreInputs) {
  const { memoryRoot } = environment
  const cleanups: CoreCleanup[] = []

  // 类型表随 template / customTypes / scenes / removedPresetTypes / builtinDecayDays / builtinTypeOverrides 热更新重建；各处拿到的是转发到当前表的同一个对象。
  // 场景配置写错只警告（按通用或截断运行），不让插件加载失败
  const buildRegistry = () => {
    const built = buildTypeRegistry({
      template: settings.template.get(), customTypes: settings.customTypes.get(), scenes: settings.scenes.get(),
      removedPresetTypes: settings.removedPresetTypes.get(), builtinDecayDays: settings.builtinDecayDays.get(),
      builtinTypeOverrides: settings.builtinTypeOverrides.get(),
    })
    for (const warning of built.warnings) log.warn(`[plastic-memory] ${warning}`)
    return built
  }
  let currentRegistry = buildRegistry() // 重名内置类型在这里抛错，加载即失败
  const registry: TypeRegistry = {
    get: name => currentRegistry.get(name),
    has: name => currentRegistry.has(name),
    all: () => currentRegistry.all(),
    renderSaveDescription: () => currentRegistry.renderSaveDescription(),
  }

  // 记忆根写锁（写入段）：一个插件实例一把，注入文件表、侧表、待决账本、视图写入器、指令文件写入器（进程内也互斥，段内再进不等待）。
  // 漏传不报错：那个对象退回另一把锁，和别的写入不再互斥。
  // 懒打开，没有关闭步骤，卸载不用处理它：卸载后迟到的写入照样拿锁，和热重载后的新实例互斥
  const rootLock = createRootLock({ root: memoryRoot, log })
  // 侧表（快照、待决账本、扫描缓存、召回统计）住 <memoryRoot>/.state/，构造不做 I/O
  const sidecar = new SidecarStore({
    root: memoryRoot,
    lock: rootLock,
    schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema },
    openLegacyKv: capabilities.openLegacyKv,
    log,
  })
  // 操作日志库在记忆根之外、每台机器一份：懒打开，不可用时写入照常进行。卸载时关连接，迟到的写入会重新打开
  const journal = new OpJournal({ path: join(localStateDir(memoryRoot), OP_JOURNAL_FILE), log })
  cleanups.push({ label: 'op journal', run: () => { journal.close() } })
  // 派生索引库同样在记忆根之外、每台机器一份：存的都能从记忆文件重算，不可用时查找改回逐个读文件
  const derivedIndex = new DerivedIndex({ path: join(localStateDir(memoryRoot), DERIVED_INDEX_FILE), log })
  cleanups.push({ label: 'derived index', run: () => { derivedIndex.close() } })
  const { semantic } = settings.search
  const resolveEmbeddingKey = () => capabilities.resolveCredential(semantic.apiKeyRef.get())
  const vectors = new VectorLayer(localStateDir(memoryRoot), resolveEmbeddingKey, log)
  const configureVectors = () => vectors.configure({
    enabled: semantic.enabled.get(), baseUrl: semantic.baseUrl.get(), model: semantic.model.get(), dimensions: semantic.dimensions.get() ?? undefined,
  })
  configureVectors()
  cleanups.push({ label: 'vectors', run: () => { vectors.close() } })
  // 体检结果库也在记忆根之外、每台机器一份：存内容检查按批的结论，丢了只多花 token。token 上限每次体检现读配置
  const checkupCachePath = join(localStateDir(memoryRoot), CHECKUP_CACHE_FILE)
  const checkupCache = new CheckupCache({ path: checkupCachePath, log })
  cleanups.push({ label: 'checkup cache', run: () => { checkupCache.close() } })

  // 保留期（最近删除、改前快照、账本里留作撤销的条目共用）：每次用时现读 retention.days，坏值按缺省天数并记一次 warn
  const retentionMs = retentionMsReader(() => settings.retention.days.get(), message => log.warn(message))
  // 历史保留规则的原值：快照冻结点和记忆梦境每次疏化前现读，坏值由疏化那边按「这次不疏化」处理
  const historyRetention = (): RawHistoryRetention => ({
    cleanupOldVersions: settings.history.cleanupOldVersions.get(), keepAllDays: settings.history.keepAllDays.get(),
  })
  const fileTable = new FileTable({
    root: memoryRoot,
    lock: rootLock,
    retentionMs,
    journal,
    index: derivedIndex,
    stats: sidecar.recallStats,
    // MEMORY.md 和注入的主题行只数很久未确认的条数；逐条的陈旧度标注只出在注入的必读全文和检索结果上
    isStale: (r, now) => stalenessNote(r, registry.get(r.type).decayDays, now) !== '',
    log,
  })
  // 加载期零 I/O：FileTable 构造不碰磁盘，每个操作读它涉及的目录（磁盘是唯一真相，外部改动下次操作就能看到）
  const store = new MemoryStore(fileTable, log, sidecar.recallStats, journal, { retentionMs })
  // forget 的快照先行与待决账本清理需要这两个存储，治理关闭时也接线
  const decisions = new PendingDecisionsStore(sidecar.pending, rootLock, { retentionMs, completeCopiesOf: ids => store.completeCopiesOf(ids) })
  const relatedRecheck = relatedRecheckHook({
    decisions, isEnabled: () => settings.governance.enabled.get() && settings.governance.relatedRecheck.get(), log,
  })
  // 写成之后要补的账：启动时登记，上一个进程写到一半退出的，这里的第一次写入就能补上
  store.registerSteps(ledgerSteps(decisions, log))
  // 拍完快照落盘后复核：读完记录之后被彻底删除的那份在快照里脱敏
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store), retentionMs })
  // 记忆梦境的运行前快照：治理关闭时也接线，冻结时照样清过期的包
  const dreamSnapshots = new DreamSnapshots({
    dir: join(memoryRoot, STATE_DIR, DREAM_SNAPSHOTS_DIR), store, decisions, atomicWrite, retentionMs,
    isEnabled: () => settings.brewingDreams.restoreSnapshots.get(), now: () => Date.now(), log,
  })
  // 状态变化写成之后留历史版本：同样启动时登记，中断后按改前快照补上
  store.registerSteps(historySteps(store, snapshots, log))
  const { scanCache } = sidecar
  // 建议忽略表：健康分、体检、GUI 视图同一份剔除口径
  const ignores = new AdviceIgnoreStore(sidecar.adviceIgnores)
  // 搁置表：待处理里先放下的事，GUI 视图按它藏卡
  const holds = new PendingHoldStore(sidecar.pendingHolds)
  // 体检记录表：体检做完写完成记录（上次体检），健康分、GUI 视图从它读；写体检状态前在同一把写锁里核对视图
  const checkups = new CheckupRecordStore(sidecar.checkups, { views: scanCache, lock: sidecar.lock, log })
  // 自动体检设置表：记忆页经 /memory set-auto-checkup 改，几个宿主进程共用一份
  const autoCheckups = new AutoCheckupSettingStore(sidecar.autoCheckups)
  // 记忆梦境的侧表：范围开关、每个范围的运行记录、变化基线、七天用量，几个宿主进程共用一份
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, undefined, sidecar.lock)
  // 回看补记的提交后步骤（结论身份、稿已采纳）：中断后由下一个进写入段的进程补做，启动时登记
  store.registerSteps(reviewSteps(dreams, decisions))
  const dreamsConfig = () => resolveDreamsConfig({
    minIntervalDays: settings.brewingDreams.minIntervalDays.get(), minChanges: settings.brewingDreams.minChanges.get(), minNewMessages: settings.brewingDreams.minNewMessages.get(),
    idleMinutes: settings.brewingDreams.idleMinutes.get(), weeklyTokenCap: settings.brewingDreams.weeklyTokenCap.get(),
    maxChangeRatio: settings.brewingDreams.maxChangeRatio.get(),
  })
  // 后台模型的选择表：自动体检、梦境各一个键，设置页经 /memory set-model-selection 改，几个宿主进程共用一份
  const selections = new ModelSelectionStore(sidecar.modelSelections)
  // 指令文件（AGENTS.md / CLAUDE.md）按作用域现读，用宿主自己的指令文件包：
  // 体检、垂直冲突的建议与采纳都按记忆对应的那份，不随会话
  const instructions = createInstructionReader(capabilities.loadInstructions)

  return {
    rootLock, sidecar, journal, fileTable, store, registry, decisions, snapshots, dreamSnapshots, relatedRecheck, scanCache, ignores, holds, checkups, autoCheckups,
    dreams, dreamsConfig, selections, instructions, checkupCache, checkupCachePath, vectors, configureVectors, resolveEmbeddingKey, retentionMs, historyRetention,
    /** 按创建顺序排，卸载时倒着跑。 */
    cleanups,
    /** 按当前设置重建类型表；内置类型重名时抛错，原来的表不动。 */
    rebuildRegistry: () => { currentRegistry = buildRegistry() },
  }
}
