import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import { errorLogLine, logLine } from '../../secrets.ts'
import type { MemoryLogger } from '../../store.ts'
import { resolveDreamSessionRetention } from '../../retention.ts'
import { assembleCore } from '../../assembly/core.ts'
import { assertFormatSupported } from '../../storage/root-contract.ts'
import { agentsMdPath, defaultDshDataDir, localStateDir as localStateDirOf } from './data-dir.ts'
import { VectorBackfill } from '../../vector/backfill.ts'
import { createSemanticSettings } from '../../gui/semantic-settings.ts'
import { CATCHUP_BACKGROUND_BUDGET_MS, CATCHUP_BACKGROUND_INTERVAL_MS } from '../../tools/dialogue-catchup.ts'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { saveDefinition } from '../../tool-defs/save.ts'
import { searchDefinition } from '../../tool-defs/search.ts'
import { forgetDefinition } from '../../tool-defs/forget.ts'
import { confirmDefinition } from '../../tool-defs/confirm.ts'
import { scanDefinition } from '../../tool-defs/scan.ts'
import { healthDefinition } from '../../tool-defs/health.ts'
import { promoteDefinition } from '../../tool-defs/promote.ts'
import { AgentToolLoads, createLoadToolsTool } from '../../tools/load-tools-tool.ts'
import { snapshotDefinition } from '../../tool-defs/snapshot.ts'
import { sourceDefinition } from '../../tool-defs/source.ts'
import { toRegistrableTool } from '../../tools/dsh-tool.ts'
import type { WriteGateDeps } from '../../tool-defs/subagent-gate.ts'
import { UNKNOWN_SESSION_ID } from '../../tools/host-session.ts'
import { createCordisHostSession, DSH_USES_GLOBAL, factsOf } from './cordis-host-session.ts'
import { createDshAttributor, createProjectLookup } from './attribution.ts'
import { RegistryManifest } from './registry-manifest.ts'
import { fixedRoots, locateRoots } from './relocation.ts'
import { RootSync } from './root-sync.ts'
import { createListedAttribution } from './listed-attribution.ts'
import { createSessionAttribution } from './session-attribution.ts'
import { createWorkspaceBindings } from './workspace-bindings.ts'
import { createDshDialogueRouting, createDshSessionSearch } from './session-search.ts'
import { createSessionToolsDetector, recordSessionToolDialogue } from './session-tools.ts'
import { createDreamAgentHost, installDreamSessionIsolation, isDreamSession } from './dream-session.ts'
import { createDshWorkspaces } from './workspaces.ts'
import { readEnvironment } from './environment.ts'
import type { Config } from './config.ts'
import type { ProjectAttribution, ProjectAttributor, SessionFacts } from '../../capabilities/project-attribution.ts'
import type { ReadEventFn } from '../../tools/source.ts'
import { changeNoticeMessageBody, lastVisibleSnapshot, shouldSendSnapshot, snapshotMessageBody, type CHANGE_NOTICE_KIND, type DREAM_NOTICE_KIND } from '../../snapshot-message.ts'
import { createBackgroundLlmResolver } from '../../governance/background-llm.ts'
import { isKnownTier } from '../../governance/dreams-tiers.ts'
import { isKnownMaxDrillDowns } from '../../governance/drill-down.ts'
import { dreamsPlan } from '../../tools/dreams-plan.ts'
import { countUnreviewed, type SessionReviewDeps } from '../../tools/dreams-review.ts'
import { DreamsScheduler } from '../../tools/dreams-scheduler.ts'
import { ActivityBoard } from '../../governance/session-activity.ts'
import { genId } from '../../governance/schema.ts'
import { createUserMessage, type ContextFormed, type UserMessage } from '@deepseek-ai/dsh-llm'
import { createMemoryCommand, type MemoryCommandDefinition } from '../../gui/commands.ts'
import { MEMORY_RPC_CHANNEL } from '../../gui/contract.ts'
import { createMemoryRpcHandler, type MemoryRpcHandler } from '../../gui/rpc.ts'
import { ViewWriter, collectCheckupView, collectGlobalViews } from '../../gui/view-writer.ts'
import { AutoCheckupScheduler, type AutoCheckupTimer } from '../../gui/auto-checkup.ts'
import { holdCheckups } from '../../gui/checkup-run.ts'
import { GLOBAL_SCOPE_KEY } from '../../scope.ts'
import { CheckupSuggestions } from '../../gui/checkup-suggestions.ts'
import { buildSessionView } from '../../gui/views.ts'
import type { SessionView } from '../../gui/contract.ts'

export const name = 'dsh-plastic-memory'
export const inject = ['tools']

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    /**
     * 本插件的消息，两种形态：
     *  - snapshot：长期记忆快照，同一来源的新快照取代旧的；唯一一节的正文就是快照文本。
     *  - notice：变化通知或记忆梦境，summary 是宿主限 120 字的一句概括。快照比对不认它。
     */
    'plastic-memory': { kind: 'plastic-memory' } & (
      | Extract<ContextFormed, { form: 'snapshot' }>
      | (Extract<ContextFormed, { form: 'notice' }> & { notice: typeof CHANGE_NOTICE_KIND | typeof DREAM_NOTICE_KIND })
    )
  }
}

/** session/created 回调里用得到的最小 session 结构（真实类型是 dsh-session 的 Session）。 */
type SessionLike = object & { header?: { id?: string; cwd?: string; delegationDepth?: number; parentSession?: string } }

const isDream = (session: SessionLike | undefined) => session?.header?.id !== undefined && isDreamSession(session.header.id)

/** 宿主收到的文字和异常都遮盖密钥、折成一行。保留参数个数和其余参数的原值。 */
export function diagnosticLogger(host: MemoryLogger): MemoryLogger {
  const wrap = (level: keyof MemoryLogger) => (message: string, ...details: [unknown?]) =>
    host[level](logLine(message), ...details.map(value =>
      value instanceof Error ? errorLogLine(value) : typeof value === 'string' ? logLine(value) : value))
  return { info: wrap('info'), warn: wrap('warn'), error: wrap('error') }
}

export async function apply(ctx: Context, config: Config) {
  installDreamSessionIsolation(ctx)
  const log = diagnosticLogger(ctx.logger)
  // 插件本次加载的时刻：健康视图带给右侧栏，判断冻结快照是否早于这次启动
  const bootedAt = Date.now()
  // GUI 视图写入器：宿主有 commands 服务（GUI 半侧可用）时才有，见下方 ctx.inject(['commands'], …)
  let views: ViewWriter | undefined
  // 自动体检调度器：宿主有计时服务时才有，见下方 onTimerService
  let scheduler: AutoCheckupScheduler | undefined
  // 记忆梦境调度器：同上
  let dreamsScheduler: DreamsScheduler | undefined
  // 活动表：和梦境调度器一起在计时服务里建，界面的立即运行用它查这个范围有没有会话在跑
  let activityBoard: ActivityBoard | undefined
  // 会话归属对照（契约 GUI_WORKSPACE_MAP_FILE、GUI_SESSION_WORKSPACE_MAP_FILE）：宿主会话适配器每认一场对话，都按原始 cwd、按对话 id 各记一笔，暂定的不记；
  // 子 agent 的对话不按 id 记：记忆页不借它们，记了只让文件变大。
  // 写入器就位前认到的先留着，就位时补记
  const earlyWorkspaces = new Map<string, string>()
  const earlySessionWorkspaces = new Map<string, string>()
  const recordWorkspace = ({ cwd, sessionId, delegationDepth }: SessionFacts, { projectKey, isProvisional }: ProjectAttribution) => {
    if (projectKey === undefined || isProvisional) return
    if (cwd) {
      if (views) void views.requestWorkspace(cwd, projectKey)
      else earlyWorkspaces.set(cwd, projectKey)
    }
    if (sessionId !== undefined && delegationDepth === 0) {
      if (views) void views.requestSessionWorkspace(sessionId, projectKey)
      else earlySessionWorkspaces.set(sessionId, projectKey)
    }
  }
  // 项目归属：认项目都经它。按对话认要用工作区对照和归属记录，它们用核心建出的存储，在装配之后才建；装配期间没有对话来问
  const { ofDirectory } = createDshAttributor(ctx)
  const ofSession: ProjectAttributor['ofSession'] = facts => attributeSession(facts)
  // 宿主会话的读取集中在适配器：探测、退化、同一会话只警告一次是它的内部规则
  const host = createCordisHostSession({
    lookup: name => ctx.get(name), logger: log, attribution: { ofSession }, onAttributed: recordWorkspace,
    // 活动表跟着这一轮定下的项目走：它在对话开始跑时只查一次，之后每一轮归的项目可能变
    onTurnSettled: (session, { projectKey }) => { activityBoard?.rekey(agent => (agent as { session?: object }).session === session, projectKey ?? GLOBAL_SCOPE_KEY) },
  })
  // memory_source、体检回查出处、生成处理建议都用它读事件。sessionQuery 是 base bundle 默认服务，
  // 但按 llm 同款惯例 per-call 探测 + try/catch——某些 profile 缺席时工具内优雅降级，不挂载失败
  const getReadEvent = (): ReadEventFn | null => {
    try {
      const sq = ctx.get('sessionQuery') as { readEvent?: ReadEventFn } | undefined
      return sq?.readEvent ? sq.readEvent.bind(sq) as ReadEventFn : null
    } catch {
      return null
    }
  }
  // 会话视图（进程内存）：每个会话最近一次冻结的视图，与这次对话新记的 id（可能早于首次冻结）
  const frozenViews = new Map<string, SessionView>()
  const savedIds = new Map<string, string[]>()

  // 核心装配不认识宿主：DSH 上的位置和服务在这里换成它要的环境和能力。它同步跑完，返回时补做步骤的处理器都已登记
  // 位置不用看盘就能定时，apply 从头到尾同步跑完；要看盘的先等看完，宿主等 apply 返回才算装好
  const { memoryRoot, localStateDir } = fixedRoots(config.memoryRoot) ?? await locateRoots(config.memoryRoot, log)
  // 早于核心装配：格式不认识时抛错停用插件，盘上什么都不动
  assertFormatSupported(memoryRoot)
  const homeDir = homedir()
  const sessionStore = process.env.DSH_HOME ?? join(homeDir, '.dsh')
  const core = assembleCore({
    environment: {
      memoryRoot, localStateDir, homeDir, sessionStore,
      // 对话记录是从这个数据目录的会话日志收的。数据目录不是默认位置、记忆根又是新位置时，本机状态目录和默认位置的实例是同一个，
      // 库放一起两边会轮流把对方收的清掉：放回这个数据目录自己那一处
      ...(resolve(sessionStore) === defaultDshDataDir() ? {} : { dialogueRecordsDir: localStateDirOf(memoryRoot) }),
      // 从 DSH_HOME 独立解析（不从 memoryRoot 反推——自定义 root 时会指向 dsh 不读的文件）
      agentsMdFile: agentsMdPath(),
    },
    settings: config,
    usesGlobal: DSH_USES_GLOBAL,
    log,
    capabilities: {
      host,
      // 经它认的不进会话归属对照：建库、回看会列到大批会话。装配期间不列会话、不读指令文件、不跑工具，问不到这几个
      attribution: { ofListed: sessions => attributeListed(sessions), folderOf: projectKey => bindings.folderOf(projectKey), projectAt: folder => projectAt(folder) },
      resolveCredential: async ref => {
        const credentials = ctx.get('credentials') as { resolve(ref: string): Promise<{ value: string } | undefined> } | undefined
        return (await credentials?.resolve(ref))?.value
      },
      // 用到时才加载，解析到宿主那份
      loadInstructions: () => import('@deepseek-ai/dsh-agent-instructions'),
      getReadEvent,
      hostSearch: { search: createDshSessionSearch(ctx), routing: createDshDialogueRouting(ctx) },
    },
    callbacks: {
      onFrozen: (session, { overflowChanged, ...info }) => {
        const sessionId = (session as SessionLike).header?.id
        if (views === undefined || sessionId === undefined) return
        const view = buildSessionView({ sessionId, ...info, savedIds: savedIds.get(sessionId) ?? [] })
        frozenViews.set(sessionId, view)
        // 旁路写入：不拖住快照组装（写失败由写入器记日志）
        void views.requestSession(view)
        if (overflowChanged) void views.request(['pending', 'health'])
      },
      onSaved: (sessionId, memoryId) => {
        if (sessionId === UNKNOWN_SESSION_ID) return
        const ids = [...(savedIds.get(sessionId) ?? []), memoryId]
        savedIds.set(sessionId, ids)
        const last = frozenViews.get(sessionId)
        if (last === undefined) return
        const view = { ...last, savedIds: ids }
        frozenViews.set(sessionId, view)
        void views?.requestSession(view)
      },
      hasBackgroundTimer: () => scheduler !== undefined,
    },
  })
  // 宿主卸载插件时倒着跑这些清理，所以按创建顺序登记
  for (const { label, run } of core.cleanups) ctx.effect(() => run, `plastic-memory: ${label}`)
  const {
    rootLock, sidecar, store, registry, decisions, snapshots, dreamSnapshots, relatedRecheck, scanCache, ignores, holds, checkups, autoCheckups,
    dreams, dreamsConfig, selections, instructions, agentsMd, vectors, resolveEmbeddingKey, retentionMs, historyRetention,
    workspacesOf, noReview, isDialogueEnabled, dialogueStore, dialogueCatchup, snapshotCache, callCap, fullTextLedger, onRaiseFailed, incremental, isProjectGone, toolDeps, settingChanges,
  } = core
  // 工作区对照：每个工作区用哪份项目记忆，项目现在在哪个文件夹
  const dreamSessionRetention = () => resolveDreamSessionRetention(config.brewingDreams.sessionRetention.get(), config.brewingDreams.keepSessions.get())
  const dreamAgent = createDreamAgentHost(ctx, localStateDir, log, dreamSessionRetention)
  const workspaces = createDshWorkspaces(ctx, localStateDir)
  // 登记清单：例行同步和建对照共用这一个，同时只写一份
  const registryManifest = new RegistryManifest({ memoryRoot, localStateDir, workspaces })
  let isUnloading = false
  const bindings = createWorkspaceBindings({
    // 卸载之后还在跑的解析不再写清单，免得盖掉重载后新实例写的；拿不到清单，对照也就不建
    workspaces, registryManifest: { sync: async () => (isUnloading ? undefined : registryManifest.sync()) },
    table: sidecar.workspaceBindings, store, lock: rootLock, log,
  })
  ctx.effect(() => async () => {
    isUnloading = true
    await registryManifest.dispose()
  }, 'plastic-memory: registry manifest')
  const attributionDeps = { workspaces, bindings, records: sidecar.workspaceBindings, ofDirectory, headerOf: host.headerOf, log }
  const attributeSession = createSessionAttribution({ ...attributionDeps, turnAttributionOf: host.turnAttributionOf })
  const attributeListed = createListedAttribution(attributionDeps)
  const projectAt = createProjectLookup(ctx, { workspaces, bindings, table: sidecar.workspaceBindings })

  // 工具从定义投影；定义上写着要过写入门的一并套上：子 agent 会话（delegationDepth ≥ 1）调用即拒，定义带放行条件的才放行。
  // 门内的执行结束后请求重写全局视图：模型改了记忆或账本，记忆页跟着变。
  // 投影和注册分开：按需加载进 agent 作用域的工具和插件作用域里的用同一个投影
  const writeGate: WriteGateDeps = { host, onSettled: () => { void views?.request() } }
  // memory_save 的类型枚举与说明在注册时从类型表生成：模板或自定义类型热更新后注销重注册。
  // 子 agent 写入随治理开关：待确认记录的接受入口 memory_confirm 随开关注册，关着时子 agent 照旧只读（每次调用现读）；
  // 关着时说明里多一句子 agent 不可用，开关热更新时也重注册；messageRef 参数同样按注册时的原话检索开关写
  const allowSubagentSave = () => config.governance.enabled.get()
  const registerSave = () => ctx.tools.register(toRegistrableTool(
    saveDefinition(toolDeps.save, { allowSubagent: allowSubagentSave, allowMessageRef: isDialogueEnabled() }),
    writeGate,
  ))
  let disposeSave = registerSave()
  // memory_search 的 types 说明同样从类型表生成，类型配置热更新时随 memory_save 一起重注册；执行时仍经转发对象现读类型表
  const registerSearch = () => ctx.tools.register(toRegistrableTool(searchDefinition(toolDeps.search), writeGate))
  let disposeSearch = registerSearch()
  ctx.tools.register(toRegistrableTool(forgetDefinition(toolDeps.forget), writeGate))
  // memory_source：证据下钻（日常 + 治理都用，常驻）
  ctx.tools.register(toRegistrableTool(sourceDefinition(toolDeps.source), writeGate))
  const snapshotTool = () => toRegistrableTool(snapshotDefinition(toolDeps.snapshot), writeGate)
  // 快照、体检、健康分、提升四个工具：全加载时注册在插件作用域，按需时经 memory_load_tools 注册进调用方 agent 的作用域，两条路共用这份定义。
  // 灵敏度与提升目标不必重注册：工具执行时经 getter 现读配置。
  const loadableTools = (): ToolDefinition[] => [
    snapshotTool(),
    toRegistrableTool(scanDefinition(toolDeps.scan), writeGate),
    toRegistrableTool(healthDefinition(toolDeps.health), writeGate),
    // memory_promote：把用户确认的候选提升 global。确认由模型先调 ask_user_question 完成
    // （工具内部弹 userQuestions 会被 web 会话拒绝 "requires agent-owned session"），本工具纯执行。
    toRegistrableTool(promoteDefinition(toolDeps.promote), writeGate),
  ]
  // 按 agent 记下经入口加载的注册：agent 销毁时宿主撤掉它作用域里的注册，这里只移出表；插件卸载时逐个撤掉还在的
  const agentLoads = new AgentToolLoads(loadableTools)
  // 官方会话工具开没开：给设置页的提示用
  const sessionTools = createSessionToolsDetector(ctx.tools, log)
  ctx.on('tools/change', () => { sessionTools?.recheck() })
  ctx.on('agent/disposed', ({ agent }) => {
    agentLoads.forget(agent)
    sessionTools?.forget(agent)
  })
  ctx.effect(() => () => agentLoads.unloadAll(), 'plastic-memory: agent-scoped governance tools')
  // 治理工具随体检开关和加载方式注册 / 注销（两者热更新时再同步一次）：先撤掉各会话里加载的，再按新状态注册。
  // 关：只有快照工具——forget 照样删记忆、拍快照，又没有入口可调，不直接注册就没法恢复；
  // 开、按需：confirm 和入口；开、全加载：confirm 和四个工具
  let governanceTools: Array<() => void> = []
  const syncGovernanceTools = () => {
    for (const dispose of governanceTools.splice(0)) dispose()
    agentLoads.unloadAll()
    if (!config.governance.enabled.get()) {
      governanceTools = [ctx.tools.register(snapshotTool())]
      return
    }
    governanceTools = [
      ctx.tools.register(toRegistrableTool(confirmDefinition(toolDeps.confirm), writeGate)),
      ...config.governance.toolLoading.get() === 'eager'
        ? loadableTools().map(tool => ctx.tools.register(tool))
        : [ctx.tools.register(createLoadToolsTool(agentLoads))],
    ]
  }
  syncGovernanceTools()

  // GUI（浏览器半侧）的动作通道：/memory 命令随 commands 服务注册，服务撤下时一并停写视图。
  // 首次视图写入推迟到第一个 session/created（见下方）：加载期不读取侧表、不写视图，
  // 而没有任何会话时浏览器半侧也读不到视图，早写没有意义。
  // 体检视图与自动体检调度共用的读法：设置表、完成记录、目录清单，不读记忆文件
  const checkupSource = { dreams, dreamsConfig: () => dreamsConfig().config, isRestoreSnapshotsOn: () => config.brewingDreams.restoreSnapshots.get(), store, checkups, autoCheckups, selections, cache: scanCache, isGovernanceEnabled: () => config.governance.enabled.get() }
  // 体检之后的后续段：给冲突逐条生成处理建议。手动体检、自动体检共用一份，进程内的「正在生成」标记随待处理视图写出
  const checkupSuggestions = new CheckupSuggestions({
    store, decisions, checkups, getReadEvent, instructions, dreams,
    views: { request: async names => { await views?.request(names) }, requestCheckups: async () => { await views?.requestCheckups() } },
    now: () => Date.now(), log,
  })
  // 四个全局视图的收集：视图写入器与自动体检（体检前后比出新增）共用
  const collectViews = () => collectGlobalViews({
    dreams, dreamsConfig: () => dreamsConfig().config, store, decisions, snapshots, cache: scanCache, ignores, holds, checkups, autoCheckups, registry, memoryRoot, isGovernanceEnabled: () => config.governance.enabled.get(), bootedAt, log,
    generatingSuggestions: () => checkupSuggestions.generatingIds(), retentionMs, dreamSnapshots, isProjectGone, workspaceProjects: bindings, homeDir,
  })
  // 面板动作的通道：宿主有连接服务（挂在 web 服务上）时才有。面板经它调命令处理器，不借会话执行命令，会话日志里不留记录
  let guiCommand: MemoryCommandDefinition['handler'] | undefined
  ctx.inject(['connection', 'webServer', 'typert'], child => {
    // 连接服务把通道挂到「读它的那个上下文」的 web 服务上，而可选注入的子上下文读不到 webServer（宿主报 without inject）：
    // 派生一个自带 webServer 的上下文再读 connection。通道随这个子上下文释放
    const scoped = (child as unknown as {
      get(name: string): unknown
      extend(members: object): { connection: { rpc: { handle(channel: string, handler: MemoryRpcHandler): unknown } } }
      typert: { lookups: { get(key: string): { resolve(value: string): Promise<unknown> } | undefined } }
    })
    const { lookups } = scoped.typert
    scoped.extend({ webServer: scoped.get('webServer') }).connection.rpc.handle(MEMORY_RPC_CHANNEL, createMemoryRpcHandler({
      command: () => guiCommand,
      agentOf: async id => await lookups.get('agent')?.resolve(id),
      environment: readEnvironment,
    }))
  })
  // 体检（手动、自动）和梦境用的模型：设置里选的，没选或选的用不了时用宿主默认模型（host.defaultLlm），不借会话的模型
  const resolveBackgroundLlm = createBackgroundLlmResolver({
    selections, catalog: host.modelCatalog, llmFor: selection => host.llmForRoute(selection), defaultLlm: host.defaultLlm,
  })
  ctx.inject(['commands'], child => {
    const commands = (child as unknown as { commands: { register(def: MemoryCommandDefinition): () => void } }).commands
    const writer = new ViewWriter({
      memoryRoot, log, lock: rootLock,
      collect: collectViews,
      collectCheckups: () => collectCheckupView(checkupSource),
    })
    views = writer
    for (const [cwd, workspacePath] of earlyWorkspaces) void writer.requestWorkspace(cwd, workspacePath)
    earlyWorkspaces.clear()
    for (const [sessionId, workspacePath] of earlySessionWorkspaces) void writer.requestSessionWorkspace(sessionId, workspacePath)
    earlySessionWorkspaces.clear()
    // 卸载时停下手动体检和它之后的后续段（不等在途的模型调用）
    const unload = new AbortController()
    const command = createMemoryCommand({
      memoryRoot, store, decisions, snapshots, relatedRecheck, cache: scanCache, checkups, autoCheckups, selections, ignores, holds, registry, agentsMd, views: writer, instructions, dreams, dreamsConfig: () => dreamsConfig().config, incremental,
      resolveCheckupLlm: () => resolveBackgroundLlm('checkup'),
      onAutoCheckupChanged: () => void scheduler?.recheck(),
      deleteDialogueRecords: () => { dialogueCatchup.destroy(); void vectors.removeDialogue() },
      dialogueRecords: dialogueCatchup.readStore,
      semantic: createSemanticSettings({
        vectors, store, dialogue: { store: dialogueCatchup.readStore, noReview, isEnabled: isDialogueEnabled },
        savedBaseUrl: () => config.search.semantic.baseUrl.get(), resolveKey: resolveEmbeddingKey,
      }),
      outputBudget: () => config.search.outputCharBudget.get(), onRaiseFailed,
      ...(sessionTools !== undefined ? { hasHostSessionTools: call => sessionTools.isOn((call as ToolRunContext).agent) } : {}),
      suggestions: checkupSuggestions, signal: unload.signal,
      host, log,
      isGovernanceEnabled: () => config.governance.enabled.get(),
      getReadEvent,
      maxTopics: () => config.index.maxTopics.get(),
      dreamsSwitches: dreams, dreamSnapshots, investigationSessionStatus: dreamAgent.investigationSessionStatus,
      // 关掉梦境后由自动体检接手，也叫它查一次，不等它自己的定时检查
      onDreamsChanged: () => {
        void dreamsScheduler?.recheck()
        void scheduler?.recheck()
      },
      dreamsRunner: () => {
        const runner = dreamsScheduler
        const board = activityBoard
        return runner === undefined || board === undefined ? undefined : { runNow: (scope, opts) => runner.runNow(scope, opts), activity: () => board.view() }
      },
      // 标上不回看时清掉对话记录由清单构造时接上的回调做，命令只调 mark
      noReview,
      reviewSessions: { host, noReview, workspacesOf },
      workspaceProjects: bindings,
      // 不等它写完：这时还在写入段里，写对照要另拿写锁。命令段后请求的视图重写排在它后面，命令返回时已写完
      onProjectReplaced: (from, to, sessionIds) => { void writer.replaceProject(from, to, sessionIds) },
    })
    commands.register(command)
    guiCommand = command.handler
    // 卸载时（插件重载、commands 服务撤下）停写视图：cordis 卸载会 await 这个 disposer，
    // 进行中的写入落完才轮到新实例加载，旧实例的迟到写入不会盖掉新视图
    return async () => {
      if (guiCommand === command.handler) guiCommand = undefined
      unload.abort(new DOMException('plugin unloaded', 'AbortError'))
      // 被取消的后续段要到之后的微任务才收尾，那时写入器已撤下：这里先清标记、重写一次待处理视图，文件里不留「正在生成」
      checkupSuggestions.clearMarks()
      await writer.request(['pending']).catch(() => {})
      if (views === writer) views = undefined
      await writer.dispose()
    }
  })
  let startupViewsPending = true

  // 自动体检调度：宿主有计时服务时才有（可选注册，同 commands）。计时器挂在 child 上，插件卸载时宿主停掉它们；
  // disposer 再取消正在跑的体检并等它收尾。无会话，用体检选的模型（见 resolveBackgroundLlm）。
  onTimerService(ctx, timer => {
    const created = new AutoCheckupScheduler({
      dreams,
      scan: { store, registry, decisions, cache: scanCache, ignores, holds, instructions, ...incremental },
      checkups,
      // 体检前只收集；体检后立刻重写全部视图（没有视图写入器时一次体检改为现收一份）
      views: { collectViews, rewriteAll: async () => views?.rewriteAll() },
      status: () => collectCheckupView(checkupSource),
      resolveLlm: () => resolveBackgroundLlm('checkup'),
      isGovernanceEnabled: () => config.governance.enabled.get(),
      timer: { timeout: (callback, delayMs) => timer.timeout(callback, delayMs), interval: (callback, delayMs) => timer.interval(callback, delayMs) },
      onChecked: async () => { await views?.requestCheckups() },
      onClaimChanged: async () => { await views?.requestCheckups() },
      dreamSnapshots,
      suggestions: checkupSuggestions,
      now: () => Date.now(),
      log,
    })
    scheduler = created
    // 活动表：本进程里哪些工作目录有会话在跑，写到侧表给别的进程看；记忆梦境据此判空闲、让路
    const board = new ActivityBoard({
      table: sidecar.activity, processId: genId('proc'), log, now: () => Date.now(),
      interval: (callback, delayMs) => timer.interval(callback, delayMs),
      source: {
        onStatus: listener => ctx.on('agent/status', ({ agent, status }) => {
          if (!isDream(agent.session)) listener(agent, status)
        }),
        list: () => {
          const agents = ctx.get('agents') as { list?(): Array<{ session: SessionLike; status: string }> } | undefined
          return agents?.list?.().filter(agent => !isDream(agent.session)).map(agent => ({ agent, status: agent.status }))
        },
        // 不经会话适配器：这里只为判空闲，不往会话归属对照里记
        workspaceKeyOf: async agent => (await attributeSession(factsOf((agent as { session?: SessionLike }).session?.header))).projectKey ?? GLOBAL_SCOPE_KEY,
      },
    })
    activityBoard = board
    void board.start().catch((err: unknown) => { log.warn('[plastic-memory] 活动表启动失败，记忆梦境不会自动运行', err) })
    const tiers = { tier: () => config.brewingDreams.tier.get(), focusTypes: () => config.brewingDreams.focusTypes.get() }
    // 回看补记（记忆梦境的一步）和它的未回看计数共用：不经会话适配器，列会话不往会话归属对照里记
    const reviewDeps: SessionReviewDeps = {
      store, dreams, host, noReview, workspacesOf, types: () => registry.all(),
      ...tiers,
      config: () => dreamsConfig().config, now: () => Date.now(),
    }
    // 记忆梦境：独立定时检查门槛
    const dreamsCreated = new DreamsScheduler({
      run: {
        store, snapshots, decisions, relatedRecheck, dreams, preRunSnapshots: dreamSnapshots, log,
        // 认领、记下开始和放掉时重写体检状态；放掉时另外重写待处理视图：梦境里的体检和处理矛盾改过账本
        claimScope: async (scope, onLost) => {
          const held = await holdCheckups(checkups, [scope], {
            interval: (callback, delayMs) => timer.interval(callback, delayMs), onLost, onChange: async () => { await views?.requestCheckups() }, log,
          })
          return 'busy' in held ? held : { release: async () => { await held.release(); await views?.request(['pending']) } }
        },
        onBegun: async () => { await views?.requestCheckups() },
        activity: maxAgeMs => board.view(maxAgeMs),
        resolveLlm: () => resolveBackgroundLlm('dreams'),
        config: () => dreamsConfig().config,
        isGovernanceEnabled: () => config.governance.enabled.get(),
        plan: dreamsPlan({
          tidy: { store, checkups, maxTopics: () => config.index.maxTopics.get(), now: () => Date.now(), typeRecall: type => registry.get(type).recall, log },
          merge: { store, dreams, decisions, ...tiers },
          // 体检一步沿用梦境模型，不写体检完成记录（这一步不传 checkups）
          checkup: { scan: { store, registry, decisions, dreams, cache: scanCache, ignores, holds, instructions, ...incremental, log } },
          investigate: {
            ...reviewDeps, agent: dreamAgent, store, dreams, decisions, memoryRoot, homeDir, log,
            isRunRestored: id => dreamSnapshots.isRunRestored(id), maxDrillDowns: () => config.brewingDreams.maxDrillDowns.get(),
            recordsEnabled: isDialogueEnabled, searchEnabled: () => toolDeps.search.searchSource!() !== 'memory', dialogue: toolDeps.search.dialogue,
            requestPending: async () => { await views?.request(['pending']) },
          },
          drill: { store, decisions, host, noReview, ...tiers, maxDrillDowns: () => config.brewingDreams.maxDrillDowns.get(), now: () => Date.now() },
          resolve: {
            store, decisions, dreams, host, noReview, memoryRoot, homeDir,
            isRunRestored: id => dreamSnapshots.isRunRestored(id), ...tiers, now: () => Date.now(), log,
          },
          thin: { store, snapshots, historyRetention, now: () => Date.now(), log },
          review: reviewDeps,
        }),
        countUnreviewed: (scope, state) => countUnreviewed(scope, state, reviewDeps),
        interval: (callback, delayMs) => timer.interval(callback, delayMs),
        now: () => Date.now(),
        // 运行 id 同时是这次运行在账本里的条目 id，和别的条目同一种写法
        newRunId: () => genId('pd'),
      },
      store, board,
      timeout: (callback, delayMs) => timer.timeout(callback, delayMs),
      badConfigKeys: () => [
        ...dreamsConfig().badKeys,
        ...(isKnownTier(config.brewingDreams.tier.get()) ? [] : ['tier']),
        ...(isKnownMaxDrillDowns(config.brewingDreams.maxDrillDowns.get()) ? [] : ['maxDrillDowns']),
        ...dreamSessionRetention().badKeys,
      ],
      log,
    })
    dreamsScheduler = dreamsCreated
    dreamsCreated.start()
    created.start()
    // 把别的宿主要读的几样（宿主自述、共享设置、登记清单、路径指针）写到位，再给新登记的工作区建对照，第一次在加载五秒后的第一拍
    const rootSync = new RootSync({
      memoryRoot, localStateDir, settings: config, typeSettings: core.typeSettings, registryManifest, bindings, log,
      profileName: () => (ctx.get('profileContext') as { name: string } | undefined)?.name,
    })
    // 三项工作共用宿主的五秒计时器，各自单飞。只查记忆也能回填，检索本身不触发回填。
    const backfill = new VectorBackfill(store, vectors, { store: dialogueStore, noReview, isEnabled: isDialogueEnabled }, log)
    let isAdvancing = false
    const stopAdvancing = timer.interval(() => {
      void rootSync.run()
      if (!isAdvancing && isDialogueEnabled()) {
        isAdvancing = true
        void dialogueCatchup.advance(CATCHUP_BACKGROUND_BUDGET_MS).finally(() => { isAdvancing = false })
      }
      // 宿主计时器不接收回调的返回值，异常要在这一拍内处理。
      if (vectors.isEnabled) return backfill.advance().catch(() => {
        log.warn('[plastic-memory] 后台嵌入出错，下一拍继续。')
      })
    }, CATCHUP_BACKGROUND_INTERVAL_MS)
    return async () => {
      stopAdvancing()
      if (scheduler === created) scheduler = undefined
      if (dreamsScheduler === dreamsCreated) dreamsScheduler = undefined
      if (activityBoard === board) activityBoard = undefined
      await rootSync.dispose()
      await created.dispose()
      await dreamsCreated.dispose()
      await board.dispose()
    }
  })

  // 登记表挂上（宿主读完登记才算挂上，可能晚于本插件）就给全部工作区建好对照，不等有对话。用户之后先换主文件夹、再开第一个对话，
  // 也还认得出原来那份记忆。没有登记表的入口（命令行、ACP）不触发
  ctx.inject(['workspaceRegistry'], () => { void bindings.bindAll() })

  // 配置热生效：宿主只在 volatile 字段变化时发本事件（载荷是变化路径，如 [['governance', 'enabled']]），已提交的新值经 .get() 读到。
  // 所有会话的快照标过期（宿主每一步都组装，同一轮的下一步就按新配置重建），按变化项重注册工具，最后重写视图。
  // 核心的部分按项交回，和重注册工具、重写视图穿插着调，先后有讲究：重注册在重算超限之前，重写视图在最后。
  // 事件的 Events 增广在 @deepseek-ai/cordis-plugin-loader（非直接依赖），按最小结构签名订阅，同下方 session/* 事件。
  const loaderEvents = ctx as unknown as {
    on(name: 'loader/volatile-update', fn: (paths: readonly (readonly string[])[]) => Promise<void>): () => void
  }
  const onVolatileUpdate = async (paths: readonly (readonly string[])[]) => {
    const changed = (...keys: string[]) => paths.some(path => keys.includes(path.join('.')))
    if (changed('search.semantic.enabled', 'search.semantic.baseUrl', 'search.semantic.model', 'search.semantic.dimensions')) settingChanges.semantic()
    // 决定类型表的配置：变了重建类型表，冻结快照也过期
    const typeKeys = ['template', 'customTypes', 'scenes', 'removedPresetTypes', 'builtinDecayDays', 'builtinTypeOverrides']
    if (changed(...typeKeys) && settingChanges.types()) {
      try {
        disposeSave()
        disposeSave = registerSave()
        disposeSearch()
        disposeSearch = registerSearch()
      } catch (err) {
        // 工具注册不上：同一次热更新的其余配置照常处理
        log.error('[plastic-memory] 类型配置热更新失败，沿用原类型表:', err)
      }
    }
    if (changed('governance.enabled', 'governance.toolLoading')) syncGovernanceTools()
    // memory_save 重注册：治理开关决定说明里要不要写子 agent 不可用，原话开关决定 messageRef 参数
    if (changed('governance.enabled', 'search.source', 'search.memoryQuotes')) {
      disposeSave()
      disposeSave = registerSave()
    }
    if (changed('search.source', 'search.memoryQuotes')) settingChanges.dialogueSource()
    // search.userDictionaryPath 不用在这里处理：memory_search 每次现读路径，变了下一次搜索就重建分词实例
    // 只有组装快照时读的字段变了才让冻结快照过期；主题色、提升路径、体检灵敏度这类改了不重建
    if (changed(...typeKeys, 'snapshotTokenBudget', 'snapshotOverflow', 'evidenceLookup', 'search.source', 'search.memoryQuotes')) settingChanges.snapshotContent()
    if (changed('history.cleanupOldVersions', 'history.keepAllDays')) settingChanges.historyRetention()
    if (changed('snapshotTokenBudget', 'snapshotOverflow')) await settingChanges.snapshotLimit()
    await views?.rewriteAll()
    // 体检开关变了：自动体检立刻重算（打开时到期的范围马上开始查）
    if (changed('governance.enabled')) void scheduler?.recheck()
    if (changed('governance.enabled') || changed('brewingDreams.minIntervalDays', 'brewingDreams.minChanges', 'brewingDreams.minNewMessages', 'brewingDreams.idleMinutes', 'brewingDreams.weeklyTokenCap')) void dreamsScheduler?.recheck()
  }
  // 宿主发这个事件不等监听器返回的 promise：它 reject 就成了未处理的 rejection，宿主会整个退出。在这里接住，只记日志
  loaderEvents.on('loader/volatile-update', paths => onVolatileUpdate(paths).catch((err: unknown) => { log.error('[plastic-memory] 处理配置热更新出错:', err) }))

  // frozen snapshot：按 session 隔离缓存，compaction 结束标过期、这一轮归的项目变了，都在下一次组装重建。
  // session/* 事件由常驻的 @deepseek-ai/dsh-session 提供，但其 cordis Events 增广不在本插件的
  // 类型图内（该包非直接依赖），故按最小结构签名订阅；运行时事件名只是字符串，行为不受影响。
  const lifecycle = ctx as unknown as {
    on(name: 'session/created' | 'session/disposed', fn: (session: SessionLike) => void): () => void
    on(name: 'session/event', fn: (session: SessionLike, event: { type: string; time?: number; data?: unknown }) => void): () => void
  }
  lifecycle.on('session/created', session => {
    if (!isDream(session)) {
      // 已经挂在工作区上的对话，早些建好对照、补上归属记录，不组装。新对话这时多半还没挂上，归哪个项目以每一轮开头认的为准，
      // 所以这次认不出来也不用管
      host.prewarm(session).catch(() => {})
      host.remember(session.header)
    }
    // 第一个会话出现时写一遍全局视图（不 await）：浏览器半侧首次打开记忆页要有内容。
    if (startupViewsPending && views) {
      startupViewsPending = false
      void views.request()
    }
  })
  lifecycle.on('session/disposed', session => { host.endTurn(session) })
  lifecycle.on('session/event', (session, event) => {
    if (!isDream(session)) callCap.observe(session, event)
    // 这一轮定下的项目只给这一轮派出的子 agent 跟着用，结束后会话对象可能还留着
    if (event.type === 'turn/end') host.endTurn(session)
    // 快照按 session 冻结，压缩结束后由下一个发送点重建。
    // 带 error 的结束是失败的压缩（如摘要不比被遮蔽内容小），什么都没遮蔽：旧快照还在可见面上，
    // 这时重建会让下一个发送点再发一份；阈值附近它几乎每步失败一次，所以只在成功时标过期。
    // error 在事件的 data 里（compaction-basic 以 `{ ...lifecycle, error }` 作为 payload append）。
    // 成功的压缩记下压缩时刻（markCompacted），下一次冻结记为压缩后重新带入。
    if (event.type !== 'compaction/end') return
    if ((event.data as { error?: unknown } | undefined)?.error !== undefined) return
    fullTextLedger.clear(session)
    snapshotCache.markCompacted(session, typeof event.time === 'number' ? event.time : Date.now())
  })
  // 用户在宿主里删除会话（宿主删完才发）：和标成不回看走同一条路，当场清掉它的原话，原话功能关着时也清；从它存下的记忆不动。
  // 宿主 0.4.0 起才有这个事件，更早的宿主由追库对账移出
  const deletions = ctx as unknown as { on(name: 'workspace/session-deleted', fn: (request: { sessionIds: readonly string[] }) => void): () => void }
  deletions.on('workspace/session-deleted', ({ sessionIds }) => { for (const id of sessionIds) dialogueCatchup.dropSession(id) })
  // 用户自己装了宿主的官方会话工具时，它给过模型的整条原话也算本会话给过。只旁听定稿后的结果，不改它
  ctx.on('tools/result', (exec, result) => {
    if (isDream(exec.agent?.session)) return
    sessionTools?.observe(exec, result)
    recordSessionToolDialogue(exec, result, { ledger: fullTextLedger, evidence: dialogueCatchup.evidence, host })
  })
  // 快照走本插件自己的 user 消息（source 为 plastic-memory 的 snapshot 形态），不经宿主的运行时上下文：
  // 那里各插件的段落拼成一条消息，任何一段变了就整条再发一次，本插件没变的快照也跟着多一份；极简模式还会把它整段压掉。
  // 发送点只有下面两处，组装（冻结、计召回、会话视图）也只在这里发生，所以冻结即模型可见。
  // 发不发看会话里模型最后能看到的那份快照：组装出的文本与它逐字相同就不发，前缀不动；
  // 压缩遮蔽了旧快照、记忆改过、配置热更新后，文本不同才补发一份，取代句告诉模型以最新这份为准。
  const snapshotMessages = async (session: Session, turnNumber?: number): Promise<UserMessage[]> => {
    const text = await snapshotCache.assemble(session, turnNumber)
    const messages = shouldSendSnapshot(text, lastVisibleSnapshot(session.deriveMessages())) ? [createUserMessage(snapshotMessageBody(text))] : []
    try {
      const notice = await snapshotCache.changeNotice(session, session.header.id)
      if (notice !== undefined) messages.push(createUserMessage(changeNoticeMessageBody(notice)))
    } catch (err) {
      log.error('[plastic-memory] 变化通知组装失败:', err)
    }
    return messages
  }
  const appendSnapshot = (session: Session, message: UserMessage) => {
    try {
      session.append('user/message', message, { surfaceOp: 'append' })
    } catch (err) {
      log.error('[plastic-memory] 快照消息写入会话失败:', err)
    }
  }
  // pre-step：等 next() 返回（compaction-basic 在里面压缩）再判断，补发的就排在 checkpoint 之后。
  // 快照必须排在系统提示词之后：宿主的压缩起点、node 0 保护、请求序列化都认定 node 0 是系统提示词，
  // 而新会话的系统提示词要到 step 里才写，晚于 pre-step。所以分三路：
  // decision 带消息：快照放进 decision 最前，宿主在 step 里先写系统提示词、再写 decision，快照落在两者之间；
  // 第 1 步且 decision 为空：宿主这一步本来就不调模型，塞快照会凭空发起一次只有快照的调用，不组装也不发；
  // 之后的空 decision：系统提示词已在 node 0，直接追加到会话尾部。
  // prepend 让本监听排在最外层，不依赖插件加载顺序。
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    if (isDream(agent.session)) return next()
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    if (decision.messages.length === 0 && step === 1) return decision
    const messages = await snapshotMessages(agent.session, turn)
    if (messages.length === 0) return decision
    if (decision.messages.length > 0) return { ...decision, messages: [...messages, ...decision.messages] }
    for (const message of messages) appendSnapshot(agent.session, message)
    return decision
  }, { prepend: true })
  // 输入超限或回复被输出上限截断时，宿主压缩后在同一步里重发，不再经过 pre-step：压缩遮蔽掉的快照在这里补发。
  beforeRetry(ctx, async (session, signal) => {
    if (signal.aborted) return
    for (const message of await snapshotMessages(session)) appendSnapshot(session, message)
  })
}

/**
 * 宿主的计时服务到位时调 start，返回的清理函数随插件卸载执行。服务名到 0.3.x 是 timer，0.4.0 起是 std:timer：
 * 分两次注入，一个宿主只会给其中一个；放进同一次注入就永远凑不齐。
 */
function onTimerService(ctx: Context, start: (timer: AutoCheckupTimer) => () => Promise<void>): void {
  for (const name of ['timer', 'std:timer']) ctx.inject([name], child => start(child as unknown as AutoCheckupTimer))
}

/** 宿主对一次请求的重试决定；beforeResend 只有 agent/request-finish 有，宿主重发前等它做完。 */
type RetryAction = { kind: 'retry'; beforeResend?: () => Promise<void> } | undefined

/**
 * 宿主压缩后、重发同一次请求之前调 appendLatest，此时压缩已经做完；不重试就不调。取消由 appendLatest 自己看 signal。
 * 宿主到 0.3.x 发 agent/request-error，0.4.0 起换成 agent/request-finish，两个都监听，宿主只会发其中一个。
 * 都要 prepend：compaction-basic 恢复时直接返回 retry、不调 next()，排在它里层就看不到这次重试。
 */
function beforeRetry(ctx: Context, appendLatest: (session: Session, signal: AbortSignal) => Promise<void>): void {
  // 两个事件在新旧宿主的 Events 里各缺一个，按最小结构签名订阅
  const requests = ctx as unknown as {
    on(
      name: 'agent/request-error' | 'agent/request-finish',
      fn: (payload: { agent: { session: Session }; signal: AbortSignal }, next: () => Promise<RetryAction>) => Promise<RetryAction>,
      options: { prepend: true },
    ): () => void
  }
  requests.on('agent/request-error', async ({ agent, signal }, next) => {
    if (isDream(agent.session)) return next()
    const action = await next()
    if (action?.kind === 'retry') await appendLatest(agent.session, signal)
    return action
  }, { prepend: true })
  // 回复被输出上限截断时，压缩放在下游的 beforeResend 里：要等它做完，才能按压缩后的可见历史判断发不发
  requests.on('agent/request-finish', async ({ agent, signal }, next) => {
    if (isDream(agent.session)) return next()
    const action = await next()
    if (action?.kind !== 'retry') return action
    return {
      ...action,
      beforeResend: async () => {
        await action.beforeResend?.()
        await appendLatest(agent.session, signal)
      },
    }
  }, { prepend: true })
}
