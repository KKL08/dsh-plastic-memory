import { join } from 'node:path'
import type { CallerIdentity } from '../capabilities/caller-identity.ts'
import type { ModelSource } from '../capabilities/models.ts'
import type { ProjectAttributor, SessionProjectSource } from '../capabilities/project-attribution.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import type { DialogueRouting, SessionSearch } from '../capabilities/session-search.ts'
import type { ToolResultLimit } from '../capabilities/tool-result-limit.ts'
import { historySteps } from '../commit-change.ts'
import { AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import { AutoCheckupSettingStore } from '../governance/auto-checkups.ts'
import { ModelSelectionStore } from '../governance/background-llm.ts'
import { CheckupRecordStore } from '../governance/checkup-records.ts'
import { PendingDecisionsStore, overflowScopeOf } from '../governance/decisions.ts'
import { DreamSnapshots } from '../governance/dream-snapshots.ts'
import { resolveDreamsConfig } from '../governance/dreams-gate.ts'
import { DreamsStore } from '../governance/dreams-records.ts'
import { resolveHealthThresholds } from '../governance/health-presets.ts'
import { createInstructionReader, type InstructionsModule } from '../governance/instructions.ts'
import { ledgerSteps, reviewSteps } from '../governance/op-steps.ts'
import { PendingHoldStore } from '../governance/pending-holds.ts'
import { exceptionNotes } from '../governance/rule-exceptions.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../governance/schema.ts'
import { SnapshotStore } from '../governance/snapshots.ts'
import { stalenessNote } from '../record-freshness.ts'
import { retentionMsReader, type RawHistoryRetention } from '../retention.ts'
import { SnapshotCache, type SnapshotCacheDeps } from '../runtime.ts'
import { createSaveHints, type SaveHints } from '../save-signals.ts'
import { createIndexedCandidates } from '../search/dialogue-candidates.ts'
import { dialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { FullTextLedger } from '../search/full-text-ledger.ts'
import { createHostCandidates } from '../search/host-dialogue-candidates.ts'
import { createAgentsMdWriter, type AgentsMdWriter } from '../storage/agents-md.ts'
import { CheckupCache, readExceptionRows } from '../storage/checkup-cache.ts'
import { DerivedIndex } from '../storage/derived-index.ts'
import { DialogueRecordStore } from '../storage/dialogue-records.ts'
import { FileTable } from '../storage/file-table.ts'
import { NoReviewList } from '../storage/no-review.ts'
import { OpJournal } from '../storage/op-journal.ts'
import { createProjectGoneCheck } from '../storage/project-folder.ts'
import { CHECKUP_CACHE_FILE, DERIVED_INDEX_FILE, DIALOGUE_RECORDS_FILE, DREAM_SNAPSHOTS_DIR, OP_JOURNAL_FILE, STATE_DIR, persistedPathsOf } from '../storage/paths.ts'
import { createRootLock } from '../storage/root-lock.ts'
import { SidecarStore } from '../storage/sidecar.ts'
import { atomicWrite } from '../storage/state-files.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { MemoryStore } from '../store.ts'
import type { ConfirmToolBindingDeps } from '../tool-defs/confirm.ts'
import type { ForgetToolBindingDeps } from '../tool-defs/forget.ts'
import type { PromoteToolDeps } from '../tool-defs/promote.ts'
import type { SnapshotToolBindingDeps } from '../tool-defs/snapshot.ts'
import type { SourceToolBindingDeps } from '../tool-defs/source.ts'
import { DialogueCallCap } from '../tools/dialogue-call-cap.ts'
import { DialogueCatchup } from '../tools/dialogue-catchup.ts'
import type { HealthToolDeps } from '../tools/health.ts'
import type { PromoteTarget } from '../tools/promote.ts'
import { relatedRecheckHook } from '../tools/related-recheck.ts'
import type { SaveToolDeps } from '../tools/save.ts'
import type { ScanToolDeps } from '../tools/scan.ts'
import { thresholdRaiseWarner } from '../tools/search-budget.ts'
import type { SearchToolDeps } from '../tools/search.ts'
import type { ReadEventFn } from '../tools/source.ts'
import { goneCopies } from '../tools/workspace-gate.ts'
import { buildTypeRegistry, type TypeRegistry, type TypeRegistryConfig } from '../type-registry.ts'
import { VectorLayer } from '../vector/lifecycle.ts'
import type { CoreSettings } from './settings.ts'

/** 这台机器上各样东西的位置，由接线解析好。 */
export interface CoreEnvironment {
  memoryRoot: string
  /** 这个记忆根的本机状态目录：操作日志、派生索引、体检结果、对话记录和向量的库都在里面。 */
  localStateDir: string
  /** 宿主的会话日志存在哪：换了地方，对话记录库里的行就不是这批会话的了。不给就是没有原话来源：不建对话记录库，设置怎么写都只查记忆。 */
  sessionStore?: string
  /** 对话记录库放哪个目录，缺省在 localStateDir 里。本机状态目录是会话日志在别处的实例也在用的那一个时，由接线另给一处。 */
  dialogueRecordsDir?: string
  /** 用户级指令文件，提升为全局规则的记忆写进它。不给就没有写入器，只能提升到全局记忆。 */
  agentsMdFile?: string
  homeDir: string
}

/** 核心要宿主提供的能力。 */
export interface CoreCapabilities {
  /** 会话、模型和工具结果上限，一个对象满足全部几组：整个往下传，不挑方法另拼。 */
  host: CallerIdentity & SessionLogs & ModelSource & ToolResultLimit & SessionProjectSource
  /** 核心用它认列出来的会话各归哪个项目、在项目键和文件夹之间互查：给不往会话归属对照里记的那个。 */
  attribution: Pick<ProjectAttributor, 'ofListed' | 'folderOf' | 'projectAt'>
  /** 按引用名取凭据的值；没有为 undefined。 */
  resolveCredential(ref: string): Promise<string | undefined>
  /** 加载宿主的指令文件包，用到时才调；加载不了就抛错，垂直冲突检测跳过，体检打 baseline-missing。 */
  loadInstructions(): Promise<InstructionsModule>
  /** 现取按会话读一条事件的函数；宿主此刻没有为 null。 */
  getReadEvent(): ReadEventFn | null
  /** 宿主的全文搜索和原话走哪条路的判定；没有这组能力的宿主不给，原话一直用自建的索引。 */
  hostSearch?: { search: SessionSearch; routing: DialogueRouting }
}

/** 核心在这几处回头问接线、告诉接线。 */
export interface CoreCallbacks {
  /** 一份快照冻结之后。 */
  onFrozen: NonNullable<SnapshotCacheDeps['onFrozen']>
  /** 一次对话新记了一条记忆之后；没有会话时给的是「未知会话」。 */
  onSaved(sessionId: string, memoryId: string): void
  /** 后台计时器此刻在不在：在的话没收完的原话会接着收。 */
  hasBackgroundTimer(): boolean
}

export interface CoreInputs {
  environment: CoreEnvironment
  settings: CoreSettings
  /** 这个宿主的会话用不用全局记忆，快照按它带入；工具从调用上下文取同一个值。 */
  usesGlobal: boolean
  log: MemoryLogger
  capabilities: CoreCapabilities
  callbacks: CoreCallbacks
}

/** 卸载时要跑的一步清理。 */
export interface CoreCleanup {
  label: string
  run(): void | Promise<void>
}

/** 原话来源和指令文件都有的宿主给的输入。 */
type FullInputs = CoreInputs & { environment: { sessionStore: string; agentsMdFile: string } }
/** 装配的结果。对话记录和指令文件写入器在宿主没有时是 undefined。 */
type Core = ReturnType<typeof buildCore>

/**
 * 核心装配：建出存储和各用例的依赖，不认识宿主。从头到尾同步跑完、不碰磁盘；返回之前外面拿不到任何对象，
 * 所以补做步骤的处理器一定先于第一次写入登记好。
 */
export function assembleCore(inputs: FullInputs): Core & { dialogueStore: DialogueRecordStore; dialogueCatchup: DialogueCatchup; agentsMd: AgentsMdWriter }
export function assembleCore(inputs: CoreInputs): Core
export function assembleCore(inputs: CoreInputs): Core {
  return buildCore(inputs)
}

function buildCore({ environment, settings, usesGlobal, log, capabilities, callbacks }: CoreInputs) {
  const { memoryRoot, localStateDir, sessionStore, agentsMdFile } = environment
  const { host, getReadEvent, hostSearch } = capabilities
  const cleanups: CoreCleanup[] = []

  // 类型表随 template / customTypes / scenes / removedPresetTypes / builtinDecayDays / builtinTypeOverrides 热更新重建；各处拿到的是转发到当前表的同一个对象。
  // 场景配置写错只警告（按通用或截断运行），不让插件加载失败
  let typeSettings: TypeRegistryConfig
  const buildRegistry = () => {
    const from = {
      template: settings.template.get(), customTypes: settings.customTypes.get(), scenes: settings.scenes.get(),
      removedPresetTypes: settings.removedPresetTypes.get(), builtinDecayDays: settings.builtinDecayDays.get(),
      builtinTypeOverrides: settings.builtinTypeOverrides.get(),
    }
    const built = buildTypeRegistry(from)
    typeSettings = from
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
    log,
  })
  // 落盘数据里记忆根下的路径怎么写：操作日志、派生索引、搁置表同一份
  const paths = persistedPathsOf(memoryRoot)
  // 操作日志库在记忆根之外、每台机器一份：懒打开，不可用时写入照常进行。卸载时关连接，迟到的写入会重新打开
  const journal = new OpJournal({ path: join(localStateDir, OP_JOURNAL_FILE), paths, log })
  cleanups.push({ label: 'op journal', run: () => { journal.close() } })
  // 派生索引库同样在记忆根之外、每台机器一份：存的都能从记忆文件重算，不可用时查找改回逐个读文件
  const derivedIndex = new DerivedIndex({ path: join(localStateDir, DERIVED_INDEX_FILE), paths, log })
  cleanups.push({ label: 'derived index', run: () => { derivedIndex.close() } })
  const { semantic } = settings.search
  const resolveEmbeddingKey = () => capabilities.resolveCredential(semantic.apiKeyRef.get())
  const vectors = new VectorLayer(localStateDir, resolveEmbeddingKey, log)
  const configureVectors = () => vectors.configure({
    enabled: semantic.enabled.get(), baseUrl: semantic.baseUrl.get(), model: semantic.model.get(), dimensions: semantic.dimensions.get() ?? undefined,
  })
  configureVectors()
  cleanups.push({ label: 'vectors', run: () => { vectors.close() } })
  // 体检结果库也在记忆根之外、每台机器一份：存内容检查按批的结论，丢了只多花 token。token 上限每次体检现读配置
  const checkupCachePath = join(localStateDir, CHECKUP_CACHE_FILE)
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
  const snapshots = new SnapshotStore(sidecar.snapshots, { findGone: goneCopies(store), retentionMs, log })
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
  const holds = new PendingHoldStore(sidecar.pendingHolds, paths)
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
  const instructions = createInstructionReader(capabilities.loadInstructions, projectKey => capabilities.attribution.folderOf(projectKey))

  const workspacesOf = capabilities.attribution.ofListed
  const { projectAt } = capabilities.attribution
  const tokenizer = { userDictionaryPath: () => settings.search.userDictionaryPath.get(), log }
  const loadTokenizer = () => dialogueTokenizer(tokenizer)
  // 对话记录库：过往对话的本地副本，在记忆根之外、每台机器一份，能从会话日志整份重建。检索来源含原话或记忆带原话时才建、才读会话日志。
  // 「不回看」清单在记忆根里，几个进程同一份；标上之后把这个会话已经收进本机的对话记录清掉
  const noReview = new NoReviewList(memoryRoot, sessionId => { dialogueCatchup?.dropSession(sessionId) })
  const searchSource = () => sessionStore === undefined ? 'memory' : settings.search.source.get()
  const memoryQuotes = () => sessionStore !== undefined && settings.search.memoryQuotes.get()
  const isDialogueEnabled = () => searchSource() !== 'memory' || memoryQuotes()
  const dialogueStore = sessionStore === undefined ? undefined
    : new DialogueRecordStore({ path: join(environment.dialogueRecordsDir ?? localStateDir, DIALOGUE_RECORDS_FILE), log })
  const dialogueCatchup = sessionStore === undefined || dialogueStore === undefined ? undefined : new DialogueCatchup({
    store: dialogueStore,
    host,
    noReview,
    tokenizer: loadTokenizer,
    workspacesOf,
    knownWorkspaces: async () => [...new Set((await fileTable.listWorkspaceDirs()).entries.map(e => e.workspacePath))],
    isEnabled: isDialogueEnabled,
    // 走宿主那条路时用不上自建的全文索引，不写；和检索问同一个判定
    writeFullTextIndex: () => (hostSearch?.routing.current() ?? 'self-built') === 'self-built',
    sessionStore,
    log,
  })
  cleanups.push({ label: 'dialogue records', run: () => { dialogueCatchup?.stop() } })

  // 超限提醒进待决账本（治理关闭时也记：它是待处理里的提醒，不是体检结果）。
  // 上限、超限处理、溯源档位是 getter：每次构建快照时现读配置（SnapshotCache 一次构建只取一次）。
  const snapshotCache = new SnapshotCache({
    recentChanges: journal,
    store, registry, overflowLedger: decisions, snapshots, dreamSnapshots, memoryRoot, host, usesGlobal, log,
    get budget() { return settings.snapshotTokenBudget.get() },
    get overflow() { return settings.snapshotOverflow.get() },
    get evidenceLookup() { return settings.evidenceLookup.get() },
    get memoryQuotes() { return memoryQuotes() },
    get searchSource() { return searchSource() },
    get historyRetention() { return historyRetention() },
    // 冻结读例外表走只读连接（不等锁、不动体检用的那条连接），读到的行按这次预读的记录核对
    exceptionNotesOf: (workspacePath, records, now) => exceptionNotes(workspacePath, readExceptionRows(checkupCachePath, workspacePath), records, now),
    onFrozen: callbacks.onFrozen,
  })
  // 卸载时：不再启动疏化，在途的在下一个删除之前停下；等它停下再往下卸载，卸载完不会再删文件
  cleanups.push({ label: 'history thinning', run: () => snapshotCache.dispose() })

  // 工具和 /memory promote 共用一个写入器（进程内串行）
  const agentsMd = agentsMdFile === undefined ? undefined : createAgentsMdWriter(agentsMdFile, rootLock)
  const saveHints = new Map<string, SaveHints>()
  const saveHintsIn = (sessionId: string) => {
    let hints = saveHints.get(sessionId)
    if (hints === undefined) saveHints.set(sessionId, hints = createSaveHints())
    return hints
  }
  const callCap = new DialogueCallCap()
  const fullTextLedger = new FullTextLedger()
  // 检索和设置页共用一个：没调成宿主阈值时，同一种原因只记一次日志
  const onRaiseFailed = thresholdRaiseWarner(log)
  const outputBudget = () => settings.search.outputCharBudget.get()
  // 「项目还在不在」只有这一个判断：体检收尾和视图的清理都用它
  const isProjectGone = createProjectGoneCheck(sidecar.workspaceBindings, projectKey => capabilities.attribution.folderOf(projectKey))
  // 体检、手动和自动共用：结果库、近邻、token 上限、回查出处和收尾的清理口径
  const incremental = {
    checkupCache, vectors, tokenCap: () => settings.governance.scan.tokenCap.get(), sources: { readEvent: getReadEvent, noReview },
    isRelatedRecheckEnabled: () => settings.governance.relatedRecheck.get(), isProjectGone,
  }

  // 各工具执行器的依赖。带 getter 的几份用到时才读设置：接线原样传给工具定义，不展开、不复制
  const save: SaveToolDeps = {
    store, registry, host, snapshots, decisions, relatedRecheck, onSaved: callbacks.onSaved, memoryRoot, homeDir: environment.homeDir,
    maxTopics: () => settings.index.maxTopics.get(),
    maxSubagentSaves: () => settings.subagent.maxSavesPerSession.get(),
    saveHintsIn, tokenizer,
    mergeWindowMinutes: () => settings.history.mergeWindowMinutes.get(),
    // 核对 messageRef：和 memory_source 按引用读接同一组
    noReview, workspacesOf, dialogueEvidence: dialogueCatchup?.evidence, isDialogueEnabled,
  }
  const search: SearchToolDeps = {
    store, registry, host, sessionRecall: snapshotCache, callCap, fullTextLedger, vectors,
    searchSource, memoryQuotes,
    outputBudget, onRaiseFailed,
    dialogue: dialogueCatchup && {
      candidates: createIndexedCandidates({ store: dialogueCatchup.readStore, tokenizer: loadTokenizer }), evidence: dialogueCatchup.evidence, catchup: dialogueCatchup, host, noReview,
      ...hostSearch && { hostSearch: { candidates: createHostCandidates({ search: hostSearch.search, tokenizer: loadTokenizer }), routing: hostSearch.routing } },
      workspacesOf,
      tokenizer: loadTokenizer,
      hasBackgroundTimer: callbacks.hasBackgroundTimer,
      budget: () => settings.search.dialogueTokenBudget.get(), includeTools: () => settings.search.dialogueToolResults.get(),
    },
    tokenizer,
  }
  const forget: ForgetToolBindingDeps = { store, snapshots, decisions, dreamSnapshots, log, host }
  const source: SourceToolBindingDeps = {
    store, host, noReview, workspacesOf,
    dialogueEvidence: dialogueCatchup?.evidence, isDialogueEnabled, dialogueToolResults: () => settings.search.dialogueToolResults.get(),
  }
  const snapshot: SnapshotToolBindingDeps = { store, snapshots, host }
  // 垂直冲突对照每条记忆所在项目的指令文件，和触发调用的会话无关
  const scan: ScanToolDeps = {
    dreams, dreamsConfig: () => dreamsConfig().config,
    store, registry, decisions, cache: scanCache, ignores, holds, checkups, instructions, ...incremental, log,
    host, projectAt,
  }
  const health: HealthToolDeps = {
    dreams, dreamsConfig: () => dreamsConfig().config,
    store, registry, decisions, cache: scanCache, ignores, holds, checkups, autoCheckups,
    get thresholds() { return resolveHealthThresholds(settings.governance.health.sensitivity.get()) },
    host, projectAt, outputBudget,
  }
  const promote: PromoteToolDeps = {
    store, agentsMd, snapshots, host,
    get defaultTarget(): PromoteTarget { return settings.governance.globalPromoteTarget.get() === 'agents-md' ? 'agents-md' : 'global' },
  }
  const confirm: ConfirmToolBindingDeps = { store, decisions, snapshots, dreamSnapshots, relatedRecheck, log, host, instructions, exceptions: checkupCache, tokenizer }

  // 设置变化时各项的处理。按项交回，由接线排先后：它要在中间重注册工具
  const settingChanges = {
    semantic: () => {
      try {
        configureVectors()
      } catch (err) {
        // 旧来源的向量文件删不掉：新来源已经生效，同一次热更新的其余配置照常处理
        log.error('[plastic-memory] 删除旧的向量文件失败:', err)
      }
    },
    /** 重建类型表，返回成没成功。自定义类型与内置重名时不成功：原类型表照用，按它注册的工具也不用动。 */
    types: () => {
      try {
        currentRegistry = buildRegistry()
        return true
      } catch (err) {
        log.error('[plastic-memory] 类型配置热更新失败，沿用原类型表:', err)
        return false
      }
    },
    /** 原话功能关掉：在途的建库停下、关连接；库文件留着，要删走 delete-dialogue-records。 */
    dialogueSource: () => { if (!isDialogueEnabled()) dialogueCatchup?.stop() },
    snapshotContent: () => { snapshotCache.markAllStale() },
    /** 清掉疏化的节流记录，各范围的下一次冻结按新规则疏化（冻结的快照文本不受影响，不标过期）。 */
    historyRetention: () => { snapshotCache.resetThinning() },
    /** 已有的超限提醒按新配置当场重算（调高上限后不再提醒，档位按新上限算），重写视图时就是新结果。 */
    snapshotLimit: async () => {
      try {
        const scopes = (await decisions.listOverflow()).map(overflowScopeOf).filter(s => s !== undefined)
        await snapshotCache.resyncOverflow(scopes)
      } catch (err) {
        log.error('[plastic-memory] 按新上限重算超限提醒失败:', err)
      }
    },
  }

  return {
    rootLock, sidecar, store, registry, decisions, snapshots, dreamSnapshots, relatedRecheck, scanCache, ignores, holds, checkups, autoCheckups,
    dreams, dreamsConfig, selections, instructions, agentsMd, vectors, resolveEmbeddingKey, retentionMs, historyRetention,
    workspacesOf, noReview, isDialogueEnabled, dialogueStore, dialogueCatchup, snapshotCache, callCap, fullTextLedger, onRaiseFailed, incremental, isProjectGone,
    toolDeps: { save, search, forget, source, snapshot, scan, health, promote, confirm },
    /** 按创建顺序排，卸载时倒着跑。 */
    cleanups,
    settingChanges,
    /** 当前类型表是用哪份设置建的：改坏的类型配置重建不成功，这里仍是原来那份。 */
    typeSettings: () => typeSettings,
  }
}
