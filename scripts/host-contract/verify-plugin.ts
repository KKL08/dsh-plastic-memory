/**
 * R1 宿主契约检查：作为兄弟 cordis 插件挂进一个真实、全新安装的 dsh 宿主，经真实
 * `ctx.tools` 取 dsh-plastic-memory 的九个工具，用宿主真 Session（进宿主 SessionStore，见 sessionCreator；
 * cwd 走创建选项）搭 exec 直调，断言宿主层面的契约：工具注册、输出深度无损 JSON、
 * 会话/工作目录解析、落盘布局、规则层/语义层 note 码、快照回路、提升候选 dismiss、
 * 证据锚悬空降级（H9a 把落盘记录的 sessionId 改成不存在的会话）、真会话下钻（H9b 读回原文）、
 * 当轮锚来自宿主 turnBoundary 投影（H13）、定时任务开的轮只能按观察或推断写且锚记着发起方（H33）、外部直接写进记忆目录的文件出现在新会话第一步的快照消息里（H15）、
 * 宿主 grep 工具搜记忆根目录时顶层命中、.archive/ 不命中（H16）、
 * 带委派 header 的真子会话存入待确认记忆、检索排在主档后、能回查父会话的出处、父会话接受后进新会话的注入；用户本人在子会话里明说的存下就进注入，委派任务里转述的不行（H19）。
 * 父会话经 memoryIds 一次接受子会话存的一批待确认记忆，结果的分组和逐条结构过宿主无损 JSON，子会话带 memoryIds 照旧只读（H38）。
 * 无 key 也跑的宿主服务契约：经宿主 commands 服务执行 `/memory` 命令，结果过 GUI 契约 schema；自动体检调度器在宿主计时服务登记了定时器。
 * 对话记录库（H34，无 key）：从真会话的日志建库，用同一套分词搜到用户本人说的话，定时任务发的不收；按宿主的会话清单把库建完。
 * 原话检索的连续调用上限（H36，无 key）：连续、并行、和别的工具交错三种调用形态，清零靠宿主真会话的事件。
 * 宿主接口探针（H22–H30、H32，无 key）：sessionQuery 的会话列举、父子追溯、标题、事件时间与过滤；当轮用户消息的来源标记；本进程的空闲信号；
 * 指令文件的修改时间；会话存档状态（含跨进程，第二趟）；会话卸下后读事件、另一个进程写下的会话（第二趟）；fork 型子会话的快照；经插件自有来源的消息开一轮（含续接冷会话）；各种会话的继承前缀长度（H32）。
 * 有 DEEPSEEK_API_KEY（或 test-model.ts 的替代路由可用）且宿主能选出默认模型时再跑语义扫描与取消两项、
 * 一次带出处的处理建议（H20：两条记忆的出处从真会话读回，交给真模型）、一次整理索引再整批撤销（H35：真模型给操作，只验结构），否则标 SKIPPED。
 * run.sh 随后用同一个 DSH_HOME 再起一次宿主（HOST_CONTRACT_PHASE=restart）：第一趟把
 * 恢复的记录 id 写进交接文件，第二趟跑 H12，证明恢复结果过了进程重启仍可读。
 * 指令文件按项目现读（H14）：无 key 时装好的插件取到项目的 AGENTS.md，和宿主函数直接取到的一致（agent 工具裁决旧式条目时现算的指纹不用模型，
 * 无 key 也能比）；有 key 时再在真会话里跑一轮，
 * 模型收到的指令文件正文和宿主函数返回的逐字相同。
 * 前五趟都在全加载配置（governance.toolLoading: eager）下跑；第六趟（HOST_CONTRACT_PHASE=on-demand）改回缺省的按需加载，
 * 在真 agent 上查入口工具：调了之后这个 agent 取得到四个工具、调得通 memory_health 和 memory_snapshot，再调不报错，另一个会话里取不到。
 * 第六趟末尾经宿主改设置、停用再启用插件。第七趟关闭治理，启用自定义类型和记忆目录。
 * 第八趟起网页端，经真实 HTTP 查面板通道：登录后的读写命令、查到的宿主版本等于正在运行的版本、没登录和会话不存在时的拒绝。
 * 第九趟（HOST_CONTRACT_PHASE=search-raise）也起网页端，检索输出上限配成 12000，在按宿主自带预设起的会话里查：
 * 检索一次之后，这个预设里的裁剪阈值调到了够用。
 * 第十趟（HOST_CONTRACT_PHASE=workspaces）用自己的 DSH_HOME，查项目记忆跟着工作区走（workspaces.ts，无 key）；只跑这一趟用 HOST_CONTRACT_ONLY=workspaces。
 * 第十一、十二趟（HOST_CONTRACT_PHASE=relocation、relocation-restart）用自己的假家目录、不设 DSH_HOME，查老用户的记忆库搬到用户目录（relocation.ts，无 key）；
 * 只跑这两趟用 HOST_CONTRACT_ONLY=relocation。
 * 第十三到十五趟（HOST_CONTRACT_PHASE=host-search、host-search-off、host-search-partial）共用另一个 DSH_HOME，查原话检索走宿主搜索还是自建索引（host-search.ts，无 key），
 * 后两趟只在 0.4.0 起的宿主上跑；第十六趟（HOST_CONTRACT_PHASE=session-tools）装上宿主官方的会话工具（session-tools.ts，无 key）。只跑这几趟用 HOST_CONTRACT_ONLY=host-search。
 * 第十七趟（HOST_CONTRACT_PHASE=session-stat）用自己的 DSH_HOME，查宿主怎么答清单里没有的会话（session-stat.ts，无 key）；只跑这一趟用 HOST_CONTRACT_ONLY=session-stat。
 * run.sh 始终用合成凭据起第三趟（HOST_CONTRACT_PHASE=bad-key），仅替换 HTTP 响应：
 * 验证无会话的默认模型自动体检落盘、带出处的处理建议（H20b：先核对请求里两段出处，再回固定建议）、认证错误脱敏、普通 550 记失败，
 * 550 带认证类型时仍归 AUTH，选了别的体检模型时按所选模型发请求，以及工具结果经宿主派发后原样进入下一次请求。
 * H10、H11、H35、H14 的固定回复版也在这一趟（H10b、H11b、H35b、H14b，无 key）：取消传到模型请求且不留结果、完整体检的发现落盘、
 * 整理索引后整批撤销回到原样、实际请求带着完整的指令正文。
 * 在真会话里执行 /compact，下一轮请求在用户原话前带上完整快照（H39，无 key）。
 * 第二轮请求超出上下文窗口，宿主压缩后重试同一步，请求重新带上完整快照（H40，无 key）。
 * 工具执行后宿主自动压缩，下一步请求在检查点之后带上完整快照（H41，无 key）。
 *
 * 只用可擦除的 TypeScript 语法（engines 要求的 Node 22.19+/24 原生 strip-types 直接加载，不需要构建）。
 */
import { existsSync, readdirSync, readFileSync, mkdtempSync, mkdirSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { createAssistantMessage, createSystemMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import { checkupViewSchema, hostEnvironmentSchema, sessionViewFile, libraryViewSchema, memoryCommandResultSchema } from '../../src/gui/contract.ts'
import { scopeCacheKey } from '../../src/scope.ts'
import { renderHealthResult } from '../../src/tools/health.ts'
import type { SingleHealthResult } from '../../src/tools/health.ts'
import type { SingleScanResult } from '../../src/tools/scan.ts'
import { executeSearch } from '../../src/tools/search.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { CHANGE_KINDS } from '../../src/record-schema.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { createCordisHostSession, type CordisHostSessionDeps } from '../../src/hosts/dsh/cordis-host-session.ts'
import { PendingDecisionsStore, baselineFingerprint, conflictFingerprint } from '../../src/governance/decisions.ts'
import { INSTRUCTION_MAX_BYTES } from '../../src/governance/instructions.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../../src/governance/schema.ts'
import { readIndexFiles } from '../../src/storage/index-store.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import { readIndex } from '../../src/topic-index.ts'
import { DIALOGUE_INCOMPLETE_NOTES, dialogueNote } from '../../src/search/dialogue-format.ts'
import type { TestModelState } from './test-model.ts'
import { FIXED_SUGGESTION, fixedAssignments, fixedFinding, httpFixture } from './http-fixture.ts'
import { CheckupDiagnostics } from './checkup-diagnostics.ts'
import { createKeywordCandidates } from '../../src/search/keyword-candidates.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { clip, DialogueStage } from './dialogue-stage.ts'
import { runRelocationCases } from './relocation.ts'
import { quotedSessions, runWorkspaceCases } from './workspaces.ts'
import { HOST_SEARCH_PHASES, runHostSearchCases, type HostSearchPhase } from './host-search.ts'
import { runSessionStatCases, SESSION_STAT_PHASE } from './session-stat.ts'
import { runSessionToolCases, type SessionToolsDeps } from './session-tools.ts'

export const name = 'dsh-plastic-memory-host-contract'
export const inject = ['tools', 'sessions']

/** isObserved：只把看到的情况写出来，不算通过也不算失败。 */
interface Outcome { id: string; ok: boolean; skipped?: boolean; isObserved?: boolean; detail: string }
type ModelOpts = { provider?: string; model?: string }
export type Exec = { agent: { session: unknown; options: ModelOpts }; signal: AbortSignal }
type ToolDef = { execute(args: unknown, exec: unknown): Promise<unknown> }
/** get 不给 scope 时是插件作用域（全局）看到的工具，给了 agent 时是这个 agent 看到的（它作用域里注册的盖过全局）。 */
type Tools = { get(name: string, scope?: unknown): ToolDef | undefined; schemas?(): Array<{ name: string }>; getAll?(): readonly unknown[] }
/**
 * 模型看到的工具说明（名字、描述、参数）。宿主 0.2.x 由 tools.schemas() 给；0.3.0 起没有这个方法，
 * 改成列出定义再用宿主导出的 projectToolSchema 投影，和宿主发给模型时用的是同一个函数。
 */
const hostTools = await import('@deepseek-ai/dsh-tools') as unknown as { projectToolSchema?: (definition: unknown, detachParameters: boolean) => { name: string } }
const schemasOf = (tools: Tools): Array<{ name: string }> => {
  if (tools.schemas !== undefined) return tools.schemas()
  const project = hostTools.projectToolSchema
  if (tools.getAll === undefined || project === undefined) throw new Error('tools service offers neither schemas() nor getAll() with projectToolSchema')
  return tools.getAll().map(definition => project(definition, true))
}
/** 单独建会话适配器时用的项目归属：目录就是项目，不查工作区登记表。 */
const directoryAsProject: CordisHostSessionDeps['attribution'] = {
  ofSession: async ({ cwd }) => ({ projectKey: cwd, currentDir: cwd, basis: cwd === undefined ? 'none' : 'session-folder', isProvisional: false }),
}
/** 建会话时给的头部字段。H19 用委派 header 建子会话（宿主 childSessionMeta 写的同两项）。 */
type SessionMeta = { cwd?: string; delegationDepth?: number; parentSession?: string }
/**
 * 宿主 SessionStore 建会话用到的部分：宿主 0.2.x 有一步到位的 create（会话 id 由宿主分配）；
 * 0.3.0 起没有 create，只剩 prepare（建在会话数据上）→ enter → announce。
 */
type Sessions = {
  create?(id?: string, options?: { meta?: SessionMeta }): SessionLike
  prepare(data: unknown, options: { mode: 'create' }): SessionLike
  enter(session: SessionLike): () => void
  announce(session: SessionLike): void
}
/** 宿主 Session 的最小契约：工具上下文读 header；H9b 用 append 落一条用户消息；H15 读可见历史。 */
type SessionLike = {
  header: { id: string; cwd?: string; delegationDepth?: number; parentSession?: string }; seq: number
  append(type: string, data: unknown, opts?: unknown): { seq: number }
  deriveMessages(): Array<{ source: { kind: string; form?: string }; content?: Array<{ type: string; text?: string }> }>
}
/** H15 读 pre-step 返回的 decision：只看消息来源与正文文本。 */
export type DecisionLike = { kind: string; messages?: Array<{ source: { kind: string }; content: Array<{ type: string; text?: string }> }> }
/** 宿主真 Agent 的最小契约：H14 读状态、入队用户消息（followup）、读可见历史；H22–H30 另用 id 和等空闲。 */
type LiveAgent = { id: string; status: string; session: SessionLike; inbox: { nextTurn: readonly unknown[] }; followup(message: unknown): void; whenIdle(): Promise<void> }
export type AgentHandle = { agent: LiveAgent; dispose(): Promise<void> }
/**
 * 宿主 agent 工厂（agents 服务）的最小契约：建真 Agent 与它的会话，用完由持有者销毁。H14、H15、H19 只用 create；
 * H22–H30 另建带种子的会话、续接已落盘会话的 resume、按 id 取和列出活 agent。
 */
export type Agents = {
  create(options: {
    sessionId: string; meta?: { cwd?: string; parentSession?: string; isSeeded?: boolean; origin?: 'subagent'; delegationDepth?: number }
    seed?: readonly unknown[]; inheritedEventCount?: number; agentOptions?: ModelOpts
    setup?: (agentCtx: unknown) => Promise<void>
  }): Promise<AgentHandle>
  createFromData?(data: unknown, options: { mode: 'create' }): Promise<AgentHandle>
  resume(options: { resumeSessionId: string; agentOptions?: ModelOpts }): Promise<AgentHandle>
  get(id: string): LiveAgent | undefined
  list(): LiveAgent[]
}

// 带种子的会话先取可写数据。新建数据统一传 create，兼容要求显式指定模式的宿主。
async function openProbeAgent(ctx: Context, agents: Agents, options: Parameters<Agents['create']>[0]) {
  const { sessionId, meta, seed, inheritedEventCount } = options
  if (!seed || !agents.createFromData) return agents.create(options)
  const data = ctx.get('sessionData') as {
    create(id: string, header: typeof meta, options: { seed: readonly unknown[]; inheritedEventCount?: number }): Promise<unknown>
  }
  return agents.createFromData(await data.create(sessionId, meta, { seed, inheritedEventCount }), { mode: 'create' })
}

const MEMORY_BASE = { type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [] as string[] }

type SearchHitShape = { id: string; path?: unknown }
/** memory_search 每条命中都带 path：字符串、绝对路径、文件真实存在；没有命中算不通过。 */
const hitPathsAbsolute = (hits: SearchHitShape[] | undefined) =>
  (hits ?? []).length > 0 && (hits ?? []).every(h => typeof h.path === 'string' && isAbsolute(h.path) && existsSync(h.path))

/** 官方目录里与夹具默认项不同的模型，供面板写入和体检路由检查使用。 */
const CHECKUP_MODEL = 'deepseek-v4-pro'

/** 等 H14 真会话那一轮跑完的上限。 */
const H14_TURN_WAIT_MS = 120_000

/** 宿主 commands 服务的最小契约：按整行执行插件命令（同界面发 `/memory …`）。agent 只当作用域键和写命令生命周期事件的会话。 */
type Commands = {
  list(agent: unknown): readonly { name: string }[]
  execute(agent: unknown, line: string, attachments: readonly unknown[], signal: AbortSignal): Promise<{ result: { kind: string; text?: string } } | undefined>
}
/** 宿主加载器的公开入口，按配置项更新运行中的插件。 */
type Loader = {
  entries(): Iterable<{
    options: { id: string; config: Record<string, unknown> }
    fiber: unknown
    update(options: { config?: Record<string, unknown>; disabled?: boolean }): Promise<void>
  }>
  await(): Promise<void>
}
/** cordis 公开诊断接口的最小契约：注册表里每个插件的 fiber，fiber.getEffects() 列出它名下 effect 的标签树。 */
type EffectMeta = { label: string; children: EffectMeta[] }
type Registry = { values(): Iterable<{ fibers: Iterable<{ name: string; inject: Record<string, unknown>; getEffects(): EffectMeta[] }> }> }
/** 宿主 llm 服务的最小契约：H18 直调一次拿宿主给的原始错误（码与原话），再比对插件的输出里有没有原话。 */
type LlmService = { stream(req: unknown): AsyncIterable<{ type: string; reason?: { kind: string; failure?: { code?: string; message?: string } } }> }
type CheckupCauseShape = { kind: string; hostCode?: string; message?: string }
/** 体检视图里一个范围的最小形状（与 src/gui/contract.ts 的 checkupViewSchema 同步）。 */
type CheckupScopeShape = {
  scope: { kind: string; workspacePath?: string }
  lastCheckupAt: number | null
  failure: { cause: CheckupCauseShape } | null
  modelUnavailable: CheckupCauseShape | null
  lastResult: { by: string; notes: Array<{ code: string }> } | null
}
/** 体检视图文件（与 src/gui/contract.ts 的 GUI_VIEW_DIR、GUI_CHECKUP_VIEW_FILE 同步）。 */
const CHECKUP_VIEW_PATH = ['.state', 'gui', 'checkups.json']
/** 自动体检经真实宿主调度和落盘的等待上限，成功和失败响应共用同一预算。 */
const AUTO_CHECKUP_WAIT_MS = 180_000
const AUTO_CHECKUP_POLL_MS = 500

/**
 * 第一趟写、第二趟读的交接内容：重启后要重新读取的记录与它所属的 workspace；
 * H28 落盘后卸下的会话（第二趟当成另一个进程写下的会话来读，H27）；H26 存档后没取消的会话（第二趟看存档状态还在不在）。
 */
interface Handoff {
  savedId: string; wsA: string; snapshotId: string | undefined
  cold?: { sessionId: string; workspacePath: string; eventCount: number; lastEventTime: number }
  archivedSessionId?: string
}

// —— 宿主接口探针（H22–H30）用到的宿主形状：只取探针读的字段，宿主改了形状这些用例先红 ——
type SessionRecordShape = { header: { id: string }; live: boolean; persisted: boolean }
type EventRecordShape = { seq: number; type: string; time: number }
type RawEventShape = { seq: number; type: string; time: number; data: unknown }
/** 宿主 sessionQuery 的最小契约（@deepseek-ai/dsh-session-query 的 SessionQueryEngine，0.2.2-rc.1 与 rc.5 的这些方法签名相同）。 */
type SessionQueryShape = {
  listSessions(signal?: AbortSignal): Promise<SessionRecordShape[]>
  filterSessions(filters: readonly unknown[], signal?: AbortSignal): Promise<SessionRecordShape[]>
  listEvents(sessionId: string): Promise<EventRecordShape[]>
  filterEvents(sessionId: string, filters: readonly unknown[]): Promise<Array<EventRecordShape & { text: string }>>
  readEvent(request: { sessionId: string; seq: number; before?: number; after?: number }): Promise<{ target: RawEventShape; events: RawEventShape[] }>
  readSession(sessionId: string): Promise<{ events: RawEventShape[]; inheritedEventCount: number }>
  traceSession(sessionId: string): Promise<{ ancestors: SessionRecordShape[] }>
  readTitle(sessionId: string): Promise<{ title: string } | undefined>
  searchEvents(request: { sessionId: string; query: string }): Promise<unknown>
}
/** 宿主 SessionStore 里 H22–H30 额外用到的两项：按 id 取活会话、刷盘。 */
type SessionStoreExtra = { get(id: string): unknown; flush(session: unknown): Promise<boolean> }
/** 宿主 workspaceRegistry 的会话存档面（@deepseek-ai/dsh-workspace）。 */
type WorkspaceArchive = { readonly archivedSessionIds: readonly string[]; archiveSession(id: string): Promise<void>; unarchiveSession(id: string): Promise<void> }
const errorCode = (e: unknown): string => (e as { code?: string } | null)?.code ?? (e instanceof Error ? e.message : String(e))
const sourceKindOf = (data: unknown): string | undefined => (data as { source?: { kind?: string } } | undefined)?.source?.kind

/**
 * 建宿主真 Session 的函数：会话进宿主 SessionStore、发过 session/created，挂在调用方的 fiber 上，不落盘。
 * 宿主 0.2.x 由 sessions.create 一步做完。0.3.0 起会话建在会话数据上：数据在内存里造、绑宿主的 sessionData
 * 服务（走 sessionData.create 会经持久化后端落盘，0.2.x 的 create 不落盘），再照宿主建 agent 会话的顺序
 * prepare → enter → announce；内存数据的 flush 不做事，enter 前不用等它。
 * 下界宿主没有这几个导出，类型检查在下界上跳过导入那两行。
 */
async function sessionCreator(ctx: Context, sessions: Sessions): Promise<(meta?: SessionMeta) => SessionLike> {
  const { create } = sessions
  if (create !== undefined) return meta => create.call(sessions, undefined, meta === undefined ? undefined : { meta })
  // @ts-ignore 下界宿主没有 dsh-session-data
  const { ArraySessionData } = await import('@deepseek-ai/dsh-session-data')
  // @ts-ignore 下界宿主的 dsh-session 不导出 buildSessionHeader、checkSessionLog
  const { buildSessionHeader, checkSessionLog, SessionId } = await import('@deepseek-ai/dsh-session')
  const sessionData = ctx.get('sessionData')
  return (meta) => {
    const id = SessionId(randomUUID())
    const data = new ArraySessionData(checkSessionLog(id, buildSessionHeader(id, meta as never), undefined, undefined, 'snapshot'), sessionData as never)
    const session = sessions.prepare(data, { mode: 'create' })
    ctx.effect(function* () {
      yield sessions.enter(session)
      sessions.announce(session)
    }, 'host-contract session')
    return session
  }
}

async function run(ctx: Context, exit: (code: number) => void): Promise<void> {
  const outcomes: Outcome[] = []
  const push = (o: Outcome) => { outcomes.push(o) }
  const attempt = async (id: string, fn: () => Promise<{ ok: boolean; detail: string; skipped?: boolean }>) => {
    try { push({ id, ...(await fn()) }) } catch (e) { push({ id, ok: false, detail: `异常: ${e instanceof Error ? e.stack ?? e.message : String(e)}` }) }
  }
  const finish = () => {
    const out = process.env.HOST_CONTRACT_OUT
    if (out) writeFileSync(out, JSON.stringify(outcomes, null, 2))
    process.stdout.write(`\n===HOST-CONTRACT-RESULTS===\n${JSON.stringify(outcomes, null, 2)}\n===END===\n`)
    exit(outcomes.every(o => o.ok) ? 0 : 1)
  }
  const handoffPath = process.env.HOST_CONTRACT_HANDOFF
  let snapshotId: string | undefined
  try {
    await (ctx.get('loader') as { await(): Promise<void> } | undefined)?.await()
    const tools = ctx.get('tools') as Tools | undefined
    if (!tools) throw new Error('tools service unavailable after loader.await() — host boot incomplete (check credentials/plugin load errors above)')
    const call = (tool: string, args: unknown, exec: Exec) => {
      const def = tools.get(tool)
      if (!def) throw new Error(`tool not found: ${tool}`)
      return def.execute(args, exec)
    }
    const sessions = ctx.get('sessions') as Sessions | undefined
    if (!sessions) throw new Error('sessions service unavailable after loader.await() — host boot incomplete')
    const createSession = await sessionCreator(ctx, sessions)
    // 宿主真 Session 搭 exec：cwd 走创建选项，会话 id 由宿主分配、live 可读（sessionQuery 优先读活会话）。
    // 会话里先开一轮、落一条用户本人的消息：保存按当轮起点的来源判断发起方，用户本人开的轮才能填用户明说；
    // 当轮起点经宿主 turnBoundary 投影读到这个 turn/start
    const mkExec = (cwd: string | undefined, model: ModelOpts = {}, signal?: AbortSignal): Exec => {
      const session = createSession(cwd !== undefined ? { cwd } : undefined)
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '记一下' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      return { agent: { session, options: model }, signal: signal ?? new AbortController().signal }
    }
    const home = process.env.DSH_HOME ?? ''
    const memoriesRoot = join(home, 'memories')
    const wsRoot = mkdtempSync(join(tmpdir(), 'pm-host-ws-'))
    const mkWs = (label: string) => { const d = join(wsRoot, label); mkdirSync(d, { recursive: true }); return realpathSync(d) }
    const memoryFilePath = (id: string, root = memoriesRoot): string | undefined => {
      for (const d of readdirSync(root)) {
        for (const f of readdirSync(join(root, d))) {
          if (!f.endsWith('.md') || f === 'MEMORY.md') continue
          const path = join(root, d, f)
          if (readFileSync(path, 'utf8').includes(`id: ${id}`)) return path
        }
      }
      return undefined
    }
    const readMemoryFile = (id: string): string | undefined => {
      const path = memoryFilePath(id)
      return path === undefined ? undefined : readFileSync(path, 'utf8')
    }

    // 检索输出预算（SEARCH-BUDGET-*）：输出跟随宿主工具结果裁剪服务的阈值。真 Agent 上调用，裁剪服务按这个 agent 取（和插件同一取法）；
    // 渲染走工具自己的 output.render，即模型收到的那段文字
    type PrunerShape = { config: { thresholdChars: number }; pruneContent(blocks: Array<{ type: 'text'; text: string }>): unknown[] | null }
    const prunerOf = (agent: unknown): PrunerShape | undefined =>
      ((ctx.get('agentPresets') as { serviceFor?(a: unknown, n: string): unknown } | undefined)?.serviceFor?.(agent, 'toolResultPruner') ?? ctx.get('toolResultPruner')) as PrunerShape | undefined
    const renderedOf = (tool: string, args: unknown, value: unknown): string => {
      const def = tools.get(tool) as (ToolDef & { output?: { render?(a: unknown, v: unknown): Array<{ type: string; text?: string }> } }) | undefined
      return (def?.output?.render?.(args, value) ?? []).map(b => b.text ?? '').join('')
    }
    const codePoints = (text: string) => [...text].length
    /** 建一个项目并在它的记忆目录里直接写 count 条长记忆（绕过保存的相近检查），返回项目路径。正文各 chars 字、带关键词 预算探针。 */
    const seedLongMemories = async (label: string, count: number, chars: number): Promise<string> => {
      const ws = mkWs(label)
      const r = await call('memory_save', { action: 'create', name: `${label}-seed`, summary: '预算探针的目录', content: '预算探针', ...MEMORY_BASE }, mkExec(ws)) as { kind: string }
      if (r.kind !== 'saved') throw new Error(`建目录失败：${r.kind}`)
      const dir = readdirSync(memoriesRoot).map(d => join(memoriesRoot, d))
        .find(d => existsSync(join(d, '.workspace')) && readFileSync(join(d, '.workspace'), 'utf8').trim() === ws)
      if (dir === undefined) throw new Error(`找不到 ${ws} 的记忆目录`)
      for (let i = 0; i < count; i++) {
        const body = `预算探针 第 ${i} 条。${'这是一段用来撑长度的普通说明文字。'.repeat(Math.ceil(chars / 17))}`.slice(0, chars)
        writeFileSync(join(dir, `budget-${label}-${i}.md`), `---\nname: budget-${label}-${i}\nsummary: 预算探针第 ${i} 条\ntype: knowledge\n---\n\n${body}\n`)
      }
      return ws
    }
    /** 在 ws 里开一个真 Agent 跑 fn（工具上下文的 agent 就是它），用完销毁。 */
    const withAgent = async <T>(ws: string, label: string, fn: (exec: Exec) => Promise<T>): Promise<T> => {
      const agents = ctx.get('agents') as Agents | undefined
      if (!agents) throw new Error('agents service unavailable')
      const handle = await agents.create({ sessionId: `${label}-${Math.random().toString(36).slice(2, 8)}`, meta: { cwd: ws } })
      try { return await fn({ agent: handle.agent, signal: new AbortController().signal } as unknown as Exec) } finally { await handle.dispose() }
    }

    // 语义层用例的前提：凭证 + 宿主可选默认模型（agentDefaultModel，自动体检无会话时也用它）
    const readDefaultModel = (): ModelOpts => {
      try {
        const dm = ctx.get('agentDefaultModel') as { currentSelection?: () => ModelOpts } | undefined
        return dm?.currentSelection?.() ?? {}
      } catch { return {} /* 无默认模型服务 */ }
    }
    // run.sh 经状态文件告诉这次用哪个模型（test-model.ts）；没有状态文件时按官方 key 在不在定
    const modelState: TestModelState = process.env.HOST_CONTRACT_MODEL_STATE
      ? JSON.parse(readFileSync(process.env.HOST_CONTRACT_MODEL_STATE, 'utf8')) as TestModelState
      : { kind: process.env.DEEPSEEK_API_KEY ? 'official' : 'none' }
    const hasKey = modelState.kind !== 'none'

    /** 走界面同一条路执行一行 `/memory …`：宿主 commands 服务按整行执行。返回宿主的执行结果，宿主缺服务或命令没注册时返回原因。 */
    const runMemoryCommand = async (workspacePath: string, line: string, model: ModelOpts = {}): Promise<{ kind: string; text?: string } | string> => {
      const commands = ctx.get('commands') as Commands | undefined
      if (!commands) return '宿主缺 commands 服务'
      const agent = { session: createSession({ cwd: workspacePath }), options: model }
      const r = await commands.execute(agent, line, [], new AbortController().signal)
      return r === undefined ? '/memory 命令没有注册' : r.result
    }

    const sidecar = new SidecarStore({ root: memoriesRoot, schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema } })
    // 处理建议回查出处（H20 真模型、H20b 固定回复）共用的现场：两句用户原话各自说明了适用的目录
    const saidWeb = 'web/ 目录下的前端单元测试用 vitest，跑测试前不用起 5173 端口的 dev server'
    const saidScripts = 'scripts/ 目录里的老脚本测试还在用 jest，这批先别迁'
    /**
     * 两条项目记忆各在一个真会话里由用户先说一句再保存（出处里带着各自适用的目录），账本里挂一条冲突（同体检挂账：记下两条所属的项目）。
     * label 同时用作项目目录名和冲突指纹；保存失败时返回原因。
     */
    const seedSourcedConflict = async (label: string, model: ModelOpts) => {
      const ws = mkWs(label)
      // 两条说法相近，带 force 存，不让新建闸挡住
      const saveAfterSaying = async (said: string, name: string, content: string): Promise<string | undefined> => {
        const exec = mkExec(ws, model)
        const session = exec.agent.session as SessionLike
        session.append('user/message', createUserMessage({ content: [{ type: 'text', text: said }], source: { kind: 'user' } }), { surfaceOp: 'append' })
        const r = await call('memory_save', { action: 'create', name, summary: content, content, ...MEMORY_BASE, force: true }, exec) as { kind: string; record?: { id: string } }
        return r.record?.id
      }
      const a = await saveAfterSaying(saidWeb, '前端单测框架', '单元测试用 vitest')
      const b = await saveAfterSaying(saidScripts, '脚本单测框架', '单元测试用 jest')
      if (a === undefined || b === undefined) return `保存失败 a=${a} b=${b}`
      const ledger = new PendingDecisionsStore(sidecar.pending)
      const { entry } = await ledger.upsert({ memoryIds: [a, b], summary: '单元测试框架矛盾：一条说用 vitest，一条说用 jest', workspaces: [ws, ws], fingerprint: label }, Date.now())
      return { ws, ledger, entry }
    }
    /**
     * 建议没生成成时的结论：模型请求没成功（没发出去、传输失败或服务端报错，没拿到模型的输出）和模型回了但输出不合约定分开写，
     * 其余原因照 kind 写。只用于报告，不改判定。
     */
    const suggestionVerdict = (cause: { kind: string; hostCode?: string; stage?: string; fields?: string[] } | undefined): string => {
      if (cause === undefined) return '条目上没有记下原因'
      if (cause.kind === 'model-error') return `请求没发成或传输失败，没拿到模型的输出（hostCode=${cause.hostCode ?? '（无）'}）`
      if (cause.kind === 'unparseable') return `模型回了，但输出不合约定（stage=${cause.stage}${cause.fields !== undefined ? ` fields=${cause.fields.join(',')}` : ''}）`
      return `没生成建议（${cause.kind}）`
    }

    const seedMemories = async (ws: string, label: string, model: ModelOpts = {}) => {
      const ids: string[] = []
      for (const [n, c] of [[`${label}-1`, '部署统一跑 deploy.sh'], [`${label}-2`, '单测不 mock 数据库'], [`${label}-3`, '提交信息用英文祈使句']]) {
        const r = await call('memory_save', { action: 'create', name: n, summary: c, content: c, ...MEMORY_BASE }, mkExec(ws, model)) as { record: { id: string } }
        ids.push(r.record.id)
      }
      return ids
    }
    const parseIndexResponse = (r: { text?: string }) => {
      const parsed = memoryCommandResultSchema.safeParse(JSON.parse(r.text ?? 'null'))
      return parsed.success ? parsed.data : `结果不合 GUI 契约: ${r.text}`
    }
    const seedIndex = async (sel: ModelOpts) => {
      const ws = mkWs('organize')
      const ids: string[] = []
      for (const [n, c] of [
        ['发版前检查', '发版前跑 typecheck、test、build'], ['打 tag 的时机', 'tag 打在合并提交上，跟着 main 一起推'],
        ['回复语言', '回复一律用中文'], ['提交信息写法', '提交信息用英文祈使句，不加句号'],
        ['写锁超时', '拿写锁最多等 5 秒，超时报错不重试'], ['写锁的范围', '一条记忆的一次改动整段在一个写入段里'],
      ]) {
        const r = await call('memory_save', { action: 'create', name: n, summary: c, content: c, ...MEMORY_BASE, force: true }, mkExec(ws, sel)) as { record?: { id: string } }
        if (r.record === undefined) return `memory_save 没存下：${n}`
        ids.push(r.record.id)
      }
      const scope = { kind: 'workspace', workspacePath: ws }
      const lines = async () => {
        const files = await readIndexFiles(join(memoriesRoot, workspaceDirName(ws)))
        if (files === undefined) return undefined
        const { topics, unsorted } = readIndex(files)
        return { topics, unsorted, members: [...topics.flatMap(t => t.memberIds), ...unsorted].sort() }
      }
      const isExactlyOnce = (seen: { members: string[] } | undefined) => seen !== undefined && JSON.stringify(seen.members) === JSON.stringify([...ids].sort())
      const run = async (line: string) => {
        const r = await runMemoryCommand(ws, line, sel)
        return typeof r === 'string' ? r : parseIndexResponse(r)
      }
      return { ids, scope, lines, isExactlyOnce, run }
    }
    const loadInstructions = async (cwd: string) => {
      const { loadBaselineInstructions } = await import('@deepseek-ai/dsh-agent-instructions')
      return (await loadBaselineInstructions({ cwd, maxBytes: INSTRUCTION_MAX_BYTES }))?.text
    }
    const h14Probe = 'H14 指令文件探针：这个项目的包管理统一用 pnpm'
    const seedInstructions = (sel: ModelOpts) => {
      const wsH14 = mkWs('h14')
      mkdirSync(join(wsH14, '.git'), { recursive: true })
      writeFileSync(join(wsH14, 'AGENTS.md'), `${h14Probe}\n`)
      const ledger = new PendingDecisionsStore(sidecar.pending)
      const suggestIn = async (ws: string) => {
        const saved = await call('memory_save', { action: 'create', name: 'h14-npm', summary: '包管理用 npm', content: '包管理用 npm', ...MEMORY_BASE }, mkExec(ws)) as { record?: { id: string } }
        if (saved.record === undefined) return { error: 'memory_save 没存下' }
        const { entry } = await ledger.upsert({ memoryIds: [saved.record.id], baselineRef: 'AGENTS.md：包管理', summary: '记忆说 npm，AGENTS.md 说 pnpm', workspaces: [ws], fingerprint: `h14-${ws}` }, Date.now())
        const r = await runMemoryCommand(ws, `/memory suggest ${JSON.stringify({ decisionId: entry.id })}`, sel)
        if (typeof r === 'string') return { error: r }
        const parsed = memoryCommandResultSchema.safeParse(JSON.parse(r.text ?? 'null'))
        if (!parsed.success) return { error: `结果不合 GUI 契约: ${r.text}` }
        const after = await ledger.get(entry.id)
        return { result: parsed.data, basis: after?.suggestion?.basis ?? after?.suggestionFailure?.basis }
      }
      return { wsH14, ledger, suggestIn }
    }
    const instructionTurn = async (wsH14: string, sel: ModelOpts, fingerprint: string | undefined) => {
      const agents = ctx.get('agents') as Agents | undefined
      if (!agents) return { ok: false, detail: 'agents service unavailable' }
      // 建 agent 不带模型时这一轮在第一步之前就以「没有 provider/model」结束，指令文件也就不会进会话：用宿主默认模型
      const handle = await agents.create({ sessionId: `h14-${Math.random().toString(36).slice(2, 8)}`, meta: { cwd: wsH14 }, agentOptions: sel })
      try {
        const { agent } = handle
        // 预先命名，免得宿主另发一条只含用户原话的标题请求，混进指令正文的检查。
        if (httpFixture !== undefined) {
          const titles = ctx.get('sessionTitle') as { rename(session: unknown, title: string): unknown }
          titles.rename(agent.session, '项目指令')
        }
        agent.followup(createUserMessage({ content: [{ type: 'text', text: '只回复 ok' }], source: { kind: 'user' } }))
        const deadline = Date.now() + H14_TURN_WAIT_MS
        let hasStarted = false
        while (Date.now() < deadline) {
          if (agent.status === 'running') hasStarted = true
          else if (hasStarted) break
          await new Promise(resolve => setTimeout(resolve, AUTO_CHECKUP_POLL_MS))
        }
        const sent = agent.session.deriveMessages().filter(m => m.source.kind === 'agent-instructions')
          .map(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text ?? '').join(''))
        const direct = await loadInstructions(wsH14)
        const isSame = sent.length === 1 && direct !== undefined && sent[0] === direct
        const matchesPlugin = direct !== undefined && fingerprint === baselineFingerprint([direct])
        const turnFinished = hasStarted && agent.status !== 'running'
        return {
          ok: isSame && matchesPlugin && (httpFixture === undefined || turnFinished),
          detail: `turnFinished=${turnFinished} instructionMessages=${sent.length} sameAsHostFunction=${isSame} pluginFingerprintMatches=${matchesPlugin}`
            + ` messages=${agent.session.deriveMessages().map(m => m.source.kind).join(',')}`,
        }
      } finally {
        await handle.dispose()
      }
    }

    if (process.env.HOST_CONTRACT_PHASE?.startsWith('dream-')) {
      const { runDreamSessionCases } = await import('./dream-session.ts')
      await runDreamSessionCases(ctx, attempt)
      return finish()
    }

    if (process.env.HOST_CONTRACT_PHASE === 'panel') {
      await attempt('H45-PANEL', async () => {
        // 下界由连接服务签发登录链接，新版由网页服务收集入口。只在内存里换取本次登录的 Cookie。
        const server = ctx.get('webServer') as { getOrigin(): string }
        const origin = server.getOrigin()
        const connection = ctx.get('connection') as { authenticatedUrl?(url: string): string }
        const entries: { url: string }[] = []
        const web = ctx as unknown as { emit(server: unknown, event: string, origin: string, entries: { url: string }[]): void }
        web.emit(server, 'webserver/entry-url', origin, entries)
        const login = await fetch(connection.authenticatedUrl?.(origin) ?? entries[0].url, { redirect: 'manual' })
        const cookie = login.headers.get('set-cookie')!.split(';')[0]
        const post = (method: string, payload: unknown, auth: boolean) => fetch(origin + '/plastic-memory/' + method, {
          method: 'POST', headers: { origin, 'content-type': 'application/json', ...(auth ? { cookie } : {}) },
          body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method, payload }),
        })
        const rpc = async (method: string, payload: unknown) => {
          const response = await post(method, payload, true)
          if (!response.ok) throw new Error(`${method} HTTP ${response.status}`)
          const { result } = await response.json() as { result: { ok: boolean; value?: { ok?: boolean; result?: { kind: string; text: string } }; error?: { code: string } } }
          return result
        }
        const ws = mkWs('panel')
        const agents = ctx.get('agents') as Agents | undefined
        if (!agents) throw new Error('宿主缺 agents 服务')
        const handle = await agents.create({ sessionId: randomUUID(), meta: { cwd: ws } })
        try {
          const sessionId = handle.agent.id
          const ping = await rpc('ping', {})
          const anonymous = await post('ping', {}, false)
          const environment = hostEnvironmentSchema.parse((await rpc('environment', {})).value)
          const isHostVersion = environment.hostVersion === process.env.HOST_CONTRACT_HOST_VERSION
          const missing = await rpc('run', { sessionId: randomUUID(), input: 'info' })
          const run = async (input: string) => {
            const result = await rpc('run', { sessionId, input })
            const command = result.value?.result
            if (!result.ok || command?.kind !== 'success') throw new Error(`面板命令失败：${input}`)
            return memoryCommandResultSchema.parse(JSON.parse(command.text))
          }
          const info = await run('info')
          if (!info.ok || info.cmd !== 'info' || !info.info?.views.checkups) return { ok: false, detail: '缺少视图路径' }
          const ownSession = info.info.views.session === join(info.info.viewDir, sessionViewFile(sessionId))
          const selection = { provider: 'deepseek-official', model: CHECKUP_MODEL }
          const write = await run('set-model-selection ' + JSON.stringify({ key: 'checkup', selection }))
          const saved = checkupViewSchema.parse(JSON.parse(readFileSync(info.info.views.checkups, 'utf8'))).selections?.checkup
          const row = await sidecar.modelSelections.get('checkup')
          const persisted = isDeepStrictEqual(saved, selection) && isDeepStrictEqual(row, { id: 'checkup', ...selection })
          const { events } = await (ctx.get('sessionQuery') as SessionQueryShape).readSession(sessionId)
          const commands = events.filter(e => e.type === 'command/run' || e.type === 'command/done')
          return {
            ok: ping.ok && ping.value?.ok === true && anonymous.status === 401 && missing.ok === false && missing.error?.code === 'session/not-found'
              && isHostVersion && ownSession && write.ok && write.cmd === 'set-model-selection' && persisted === true && commands.length === 0,
            detail: `ping=${ping.value?.ok} hostVersion=${environment.hostVersion} expected=${process.env.HOST_CONTRACT_HOST_VERSION} anonymous=${anonymous.status} missing=${missing.error?.code} ownSession=${ownSession} persisted=${persisted} commands=${commands.length}`,
          }
        } finally {
          await handle.dispose()
        }
      })
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'workspaces') {
      const loader = ctx.get('loader') as Loader
      const entry = [...loader.entries()].find(e => e.options.id === 'plastic-memory')!
      await runWorkspaceCases({
        ctx: ctx as never, call, runCommand: runMemoryCommand, attempt, mkFolder: mkWs, memoriesRoot, bindings: sidecar.workspaceBindings,
        reloadPlugin: async () => {
          for (const disabled of [true, false]) {
            await entry.update({ disabled })
            await loader.await()
          }
        },
        hostVersion: process.env.HOST_CONTRACT_HOST_VERSION ?? '',
      })
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'relocation' || process.env.HOST_CONTRACT_PHASE === 'relocation-restart') {
      await runRelocationCases({
        call, attempt, mkExec, handoffPath: handoffPath ?? '',
        runCommand: async (cwd, line) => {
          const result = await runMemoryCommand(cwd, line)
          if (typeof result === 'string' || result.kind !== 'success') throw new Error(`命令没跑成：${JSON.stringify(result)}`)
          return JSON.parse(result.text ?? '')
        },
      }, process.env.HOST_CONTRACT_PHASE === 'relocation-restart')
      finish()
      return
    }
    const phase = process.env.HOST_CONTRACT_PHASE ?? ''
    const isHostSearch = (HOST_SEARCH_PHASES as readonly string[]).includes(phase)
    const dialogueDeps = {
      ctx: ctx as unknown as SessionToolsDeps['ctx'], call, renderedOf, attempt, mkFolder: mkWs, loader: ctx.get('loader') as SessionToolsDeps['loader'],
      observe: (id: string, detail: string) => push({ id, ok: true, isObserved: true, detail }),
      hostVersion: process.env.HOST_CONTRACT_HOST_VERSION ?? '', dataHome: home,
    }
    if (phase === SESSION_STAT_PHASE) {
      await runSessionStatCases(dialogueDeps)
      finish()
      return
    }
    if (isHostSearch || phase === 'session-tools') {
      if (isHostSearch) await runHostSearchCases({ ...dialogueDeps, phase: phase as HostSearchPhase, handoffPath: handoffPath! })
      else await runSessionToolCases(dialogueDeps)
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'bad-key') {
      if (httpFixture === undefined || globalThis.fetch !== httpFixture.fetch) throw new Error('HTTP 拦截器没有预加载')
      /**
       * 打开一个项目的自动体检（每天），走界面同一条路：宿主 commands 服务执行 `/memory set-auto-checkup`，
       * 插件写设置表后立刻重算调度，从没体检过的项目马上到期，后台无会话、用宿主默认模型去查。
       * 会话只是命令借来写生命周期事件、解析项目的，体检本身不经过它。返回 undefined 表示命令成功，否则是原因。
       */
      const enableAutoCheckup = async (workspacePath: string): Promise<string | undefined> => {
        if (!ctx.get('timer') && !ctx.get('std:timer')) return '宿主缺 timer 服务（插件的自动体检调度挂在它上面）'
        const r = await runMemoryCommand(workspacePath, `/memory set-auto-checkup ${JSON.stringify({ scope: { kind: 'workspace', workspacePath }, frequency: 1 })}`)
        if (typeof r === 'string') return r
        return r.kind === 'success' ? undefined : `set-auto-checkup → ${r.kind}: ${r.text}`
      }
      const checkupViewPath = join(memoriesRoot, ...CHECKUP_VIEW_PATH)
      /** 体检视图里这个项目的那一项；视图还没写出来或正在替换时为 undefined。 */
      const readCheckupScope = (workspacePath: string): CheckupScopeShape | undefined => {
        try {
          const view = JSON.parse(readFileSync(checkupViewPath, 'utf8')) as { scopes: CheckupScopeShape[] }
          return view.scopes.find(s => s.scope.kind === 'workspace' && s.scope.workspacePath === workspacePath)
        } catch { return undefined }
      }
      /** 等这个项目的自动体检有了结局：做完（lastResult.by === 'auto'）、没做完（failure）或模型用不了（modelUnavailable）。超时返回 undefined。 */
      const waitAutoCheckup = async (workspacePath: string): Promise<CheckupScopeShape | undefined> => {
        const deadline = Date.now() + AUTO_CHECKUP_WAIT_MS
        while (Date.now() < deadline) {
          const s = readCheckupScope(workspacePath)
          if (s !== undefined && (s.lastResult?.by === 'auto' || s.failure !== null || s.modelUnavailable !== null)) return s
          await new Promise(resolve => setTimeout(resolve, AUTO_CHECKUP_POLL_MS))
        }
        return undefined
      }
      const fixture = httpFixture
      const expected = fixture.config
      const sel = readDefaultModel()
      if (sel.provider !== expected.provider || sel.model !== expected.model) throw new Error(`默认模型不符：${JSON.stringify(sel)}`)
      const llm = ctx.get('llm') as LlmService | undefined
      if (!llm) throw new Error('宿主缺 llm 服务')
      const probe = async () => {
        let raw: { code?: string; message?: string } = {}
        try {
          for await (const chunk of llm.stream({ provider: sel.provider, model: sel.model, system: 'ping', messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] })) {
            if (chunk.type === 'finish' && chunk.reason?.kind === 'error') raw = { ...chunk.reason.failure }
          }
        } catch (e) {
          raw = { code: (e as { code?: string }).code, message: e instanceof Error ? e.message : String(e) }
        }
        return raw
      }
      // 每个调用阶段都必须真的发出对话请求；前一阶段的请求不能替后一阶段作证。
      const requestsSince = (start: number, status: number | null, model = expected.model) => {
        const records = fixture.requests.slice(start)
        return records.some(r => r.url === expected.messagesUrl && r.method === 'POST' && r.status === status)
          && records.every(r => r.matched && r.provider === expected.provider && r.credential === expected.credential && r.authorization === null
            && (r.url === expected.modelsUrl ? r.method === 'GET' && r.model === null && r.status === 401
              : r.url === expected.messagesUrl && r.method === 'POST' && r.model === model && r.status === status))
      }
      const disableAutoCheckup = async (workspacePath: string) => {
        const r = await runMemoryCommand(workspacePath, `/memory set-auto-checkup ${JSON.stringify({ scope: { kind: 'workspace', workspacePath }, frequency: 'manual' })}`)
        if (typeof r === 'string' || r.kind !== 'success') throw new Error(`关闭自动体检失败：${JSON.stringify(r)}`)
      }
      // 无会话的体检由真实调度器开跑；只观察宿主流和落盘，模型响应留在 HTTP 边界替换。
      await attempt('H17-AUTO-CHECKUP-DEFAULT-MODEL', async () => {
        fixture.mode = 'success'
        const ws = mkWs('auto-success')
        await seedMemories(ws, 'auto-success')
        const start = fixture.requests.length
        const diagnostics = new CheckupDiagnostics(memoriesRoot, ws)
        const stream = llm.stream
        llm.stream = async function* (request) {
          diagnostics.stages.scheduled = true
          diagnostics.stages.modelStarted = true
          diagnostics.sample()
          try {
            for await (const chunk of stream.call(this, request)) {
              if (chunk.type === 'finish') diagnostics.modelFinish = chunk.reason
              yield chunk
            }
          } finally {
            diagnostics.stages.modelEnded = true
            diagnostics.sample()
          }
        }
        try {
          diagnostics.stages.scheduleRequested = true
          const enabled = await enableAutoCheckup(ws)
          if (enabled !== undefined) return { ok: false, detail: `${enabled} | diagnostics=${diagnostics.detail()}` }
          const deadline = Date.now() + AUTO_CHECKUP_WAIT_MS
          let s: ReturnType<CheckupDiagnostics['sample']>
          while (Date.now() < deadline) {
            s = diagnostics.sample()
            if (s !== undefined && (s.lastResult?.by === 'auto' || s.failure !== null || s.modelUnavailable !== null)) break
            await new Promise(resolve => setTimeout(resolve, AUTO_CHECKUP_POLL_MS))
          }
          if (s === undefined || (s.lastResult?.by !== 'auto' && s.failure === null && s.modelUnavailable === null)) return { ok: false, detail: `${AUTO_CHECKUP_WAIT_MS / 1000}s 内自动体检没有结局 | diagnostics=${diagnostics.detail()}` }
          const codes = (s.lastResult?.notes ?? []).map(n => n.code)
          const health = await call('memory_health', {}, mkExec(ws)) as { breakdown: { semanticLayer: { unclear: number; cachedAt: number | null } } }
          const semantic = health.breakdown.semanticLayer
          const routeMatches = requestsSince(start, 200)
          const findingsPersisted = semantic.unclear === 1 && typeof semantic.cachedAt === 'number'
          return {
            ok: s.lastResult?.by === 'auto' && s.lastCheckupAt !== null && s.failure === null && s.modelUnavailable === null && !codes.includes('semantic-failed')
              && routeMatches && findingsPersisted && s.lastResult.usageTokens === 30,
            detail: `by=${s.lastResult?.by} lastCheckupAt=${s.lastCheckupAt} failure=${JSON.stringify(s.failure?.cause ?? null)} modelUnavailable=${JSON.stringify(s.modelUnavailable)} notes=${codes.join(',')}`
              + ` provider=${sel.provider} model=${sel.model} url=${expected.messagesUrl} requestsMatch=${routeMatches} findingsPersisted=${findingsPersisted} usageTokens=${s.lastResult?.usageTokens}`
              + ` | diagnostics=${diagnostics.detail()}`,
          }
        } finally {
          // 停掉已到期的范围，再切错误响应，免得后续调度串进下一组。
          await disableAutoCheckup(ws)
          llm.stream = stream
          fixture.mode = 'auth'
        }
      })
      const selected = { provider: expected.provider, model: CHECKUP_MODEL }
      const selectedRequests = new Set<typeof fixture.requests[number]>()
      await attempt('H46-CHECKUP-MODEL-SELECTION', async () => {
        fixture.mode = 'success'
        const selectModel = async (ws: string, selection: typeof selected | null) => {
          const command = await runMemoryCommand(ws, '/memory set-model-selection ' + JSON.stringify({ key: 'checkup', selection }))
          if (typeof command === 'string' || command.kind !== 'success') throw new Error(`设置体检模型失败：${JSON.stringify(command)}`)
        }
        // 两次各用一个没查过的项目，避免命中上次的体检缓存。
        const check = async (selection: typeof selected | null) => {
          const label = selection ? 'selected' : 'cleared'
          const ws = mkWs(label)
          await seedMemories(ws, label)
          await selectModel(ws, selection)
          const start = fixture.requests.length
          try {
            const error = await enableAutoCheckup(ws)
            if (error) throw new Error(error)
            const result = await waitAutoCheckup(ws)
            if (selection) for (const request of fixture.requests.slice(start)) selectedRequests.add(request)
            return result?.lastResult?.by === 'auto' && requestsSince(start, 200, selection?.model ?? expected.model)
          } finally {
            await disableAutoCheckup(ws)
          }
        }
        try {
          const chosen = await check(selected)
          const cleared = await check(null)
          return { ok: chosen && cleared, detail: `selected=${chosen} cleared=${cleared}` }
        } finally {
          // 中途出错时也清掉选择，后面的检查才按默认模型核对。
          await selectModel(mkWs('selected'), null)
          fixture.mode = 'auth'
        }
      })
      await attempt('H10b-SEMANTIC-SCAN-ABORT-FIXED-REPLY', async () => {
        const ws = mkWs('abort')
        const ids = await seedMemories(ws, 'abort', sel)
        const ac = new AbortController()
        const start = fixture.requests.length
        fixture.mode = { kind: 'abort', ids, cancel: () => ac.abort() }
        let rejected: unknown = null
        try { await call('memory_scan', { layers: 'semantic' }, mkExec(ws, sel, ac.signal)) } catch (e) { rejected = e }
        finally { fixture.mode = 'auth' }
        const messages = fixture.requests.slice(start).filter(r => r.url === expected.messagesUrl)
        const aborted = messages.length === 1 && messages[0].aborted === true
        const routeMatches = requestsSince(start, null)
        const cache = await sidecar.scanCache.get(scopeCacheKey({ kind: 'workspace', workspacePath: ws }))
        const health = await call('memory_health', {}, mkExec(ws, sel)) as SingleHealthResult
        const cachedAt = health.breakdown.semanticLayer.cachedAt
        const persisted = cachedAt !== null || cache !== undefined
        // 被取消的那批不能记成「查过、没有问题」：再查一次要重新问模型，并带回它这次报的发现。
        const again = fixture.requests.length
        fixture.mode = { kind: 'full', ids }
        let recheck: SingleScanResult
        try { recheck = await call('memory_scan', { layers: 'semantic' }, mkExec(ws, sel)) as SingleScanResult }
        finally { fixture.mode = 'auth' }
        const rechecked = requestsSince(again, 200) && isDeepStrictEqual(recheck.findings.map(f => f.memoryIds), [[ids[0]]])
        return {
          ok: rejected instanceof Error && rejected.name === 'AbortError' && aborted && routeMatches && !persisted && rechecked,
          detail: `rejected=${rejected instanceof Error ? rejected.name : String(rejected)} aborted=${aborted} cachedAt=${cachedAt} requestsMatch=${routeMatches} persisted=${persisted} rechecked=${rechecked}`,
        }
      })
      await attempt('H11b-SEMANTIC-SCAN-FULL-FIXED-REPLY', async () => {
        const ws = mkWs('full')
        const ids = await seedMemories(ws, 'full', sel)
        const start = fixture.requests.length
        fixture.mode = { kind: 'full', ids }
        try {
          const r = await call('memory_scan', { layers: 'full' }, mkExec(ws, sel)) as SingleScanResult
          const codes = r.notes.map(n => n.code)
          const findings = [{ ...fixedFinding(ids[0]), layer: 'semantic', severity: 'info' }]
          const cache = await sidecar.scanCache.get(scopeCacheKey({ kind: 'workspace', workspacePath: ws }))
          const persisted = cache?.scannedAt === r.semanticCachedAt && isDeepStrictEqual(cache?.findings, findings)
          const routeMatches = requestsSince(start, 200)
          return {
            ok: r.kind === 'single' && typeof r.semanticCachedAt === 'number' && isDeepStrictEqual(r.findings, findings) && persisted && routeMatches
              && !codes.some(code => ['semantic-failed', 'semantic-unavailable', 'model-unavailable', 'no-layer-executed', 'cross-ws-failed'].includes(code)),
            detail: `kind=${r.kind} cachedAt=${r.semanticCachedAt} notes=${codes.join(',')} findings=${JSON.stringify(r.findings)} persisted=${persisted} requestsMatch=${routeMatches}`,
          }
        } finally { fixture.mode = 'auth' }
      })
      await attempt('H35b-ORGANIZE-INDEX-FIXED-REPLY', async () => {
        const seeded = await seedIndex(sel)
        if (typeof seeded === 'string') return { ok: false, detail: seeded }
        const { ids, scope, lines, isExactlyOnce, run } = seeded
        // 保存只写记忆文件。先做一次和整理入口相同的维护，让六条记忆都进索引再取撤销基准。
        const table = new FileTable({ root: memoriesRoot, stats: sidecar.recallStats })
        await table.maintain([join(memoriesRoot, workspaceDirName(scope.workspacePath))])
        const before = await lines()
        if (!isExactlyOnce(before)) return { ok: false, detail: '整理前索引未收齐六条记忆' }
        const operations = fixedAssignments(ids)
        const start = fixture.requests.length
        fixture.mode = { kind: 'organize', ids }
        try {
          const organized = await run(`/memory organize-index ${JSON.stringify({ scope })}`)
          if (typeof organized === 'string') return { ok: false, detail: organized }
          if (!organized.ok) return { ok: false, detail: `organize-index → ${organized.code}: ${organized.detail ?? ''}` }
          const after = await lines()
          const routeMatches = requestsSince(start, 200)
          const matches = after?.topics.length === operations.length && operations.every(op =>
            after.topics.some(t => t.name === op.to && t.about === op.about && isDeepStrictEqual([...t.memberIds].sort(), [...op.memoryIds].sort())))
          const summary = `applied=${organized.organized?.applied} topicsMatch=${matches} once=${isExactlyOnce(after)} requestsMatch=${routeMatches}`
          if (organized.decisionId === undefined) return { ok: false, detail: summary }
          const undone = await run(`/memory undo ${JSON.stringify({ decisionId: organized.decisionId })}`)
          if (typeof undone === 'string') return { ok: false, detail: undone }
          const restored = await lines()
          const same = isDeepStrictEqual(before, restored)
          return {
            ok: organized.organized?.applied === operations.length && matches && isExactlyOnce(after) && routeMatches && undone.ok && same && isExactlyOnce(restored),
            detail: `${summary}；undo ok=${undone.ok} restored=${same} topics=${restored?.topics.length} once=${isExactlyOnce(restored)}`,
          }
        } finally { fixture.mode = 'auth' }
      })
      await attempt('H14b-INSTRUCTIONS-MODEL-INPUT-FIXED-REPLY', async () => {
        const { wsH14, suggestIn } = seedInstructions(sel)
        // 建议请求即使遇到认证失败，插件也会把这次对照的基线记在账本上。
        const basisStart = fixture.requests.length
        const found = await suggestIn(wsH14)
        if ('error' in found) return { ok: false, detail: String(found.error) }
        const basisMatches = requestsSince(basisStart, 401)
        const direct = await loadInstructions(wsH14)
        if (!direct?.includes(h14Probe)) return { ok: false, detail: '宿主未读到项目指令' }
        const start = fixture.requests.length
        fixture.mode = { kind: 'instructions', text: direct }
        try {
          const turn = await instructionTurn(wsH14, sel, found.basis?.baseline?.fingerprint)
          const routeMatches = requestsSince(start, 200)
          return { ok: turn.ok && basisMatches && routeMatches, detail: `${turn.detail} basisRequest=${basisMatches} requestsMatch=${routeMatches}` }
        } finally { fixture.mode = 'auth' }
      })
      // H20b 处理建议回查出处（固定回复）：现场同 H20，宿主真会话、保存工具、出处回查、命令路由、解析和落盘都是真的，
      // 只有模型的 HTTP 响应换成固定建议。夹具先核对请求里带着两段出处、各含那句说明目录的原话，缺了就不回建议。
      await attempt('H20b-SUGGESTION-SOURCES-FIXED-REPLY', async () => {
        const seeded = await seedSourcedConflict('h20b', sel)
        if (typeof seeded === 'string') return { ok: false, detail: seeded }
        const { ws, ledger, entry } = seeded
        fixture.mode = 'suggestion'
        fixture.expectedSources = [saidWeb, saidScripts]
        const start = fixture.requests.length
        const checksStart = fixture.sourceChecks.length
        try {
          const r = await runMemoryCommand(ws, `/memory suggest ${JSON.stringify({ decisionId: entry.id })}`, sel)
          if (typeof r === 'string') return { ok: false, detail: r }
          const saved = await ledger.get(entry.id)
          const suggestion = saved?.suggestion
          const checks = fixture.sourceChecks.slice(checksStart)
          const hasBothSources = checks.length === 1 && checks[0]!.length === 0
          const routeMatches = requestsSince(start, 200)
          const draft = suggestion?.ops.find(op => op.kind === 'edit')
          const isFixedReply = suggestion?.action === FIXED_SUGGESTION.action && draft !== undefined && draft.content === FIXED_SUGGESTION.content
          return {
            ok: r.kind === 'success' && suggestion !== undefined && suggestion.isSourced && isFixedReply && hasBothSources && routeMatches,
            detail: `suggest → ${r.kind} sourceChecks=${JSON.stringify(checks)} requestsMatch=${routeMatches} | `
              + (suggestion === undefined ? `结论：${suggestionVerdict(saved?.suggestionFailure?.cause)}` : `action=${suggestion.action} isSourced=${suggestion.isSourced} fixedReply=${isFixedReply}`),
          }
        } finally {
          fixture.mode = 'auth'
          fixture.expectedSources = undefined
        }
      })
      await attempt('H18-AUTH-ERROR-MASKED', async () => {
        const probeStart = fixture.requests.length
        const raw = await probe()
        if (raw.code !== 'AUTH') return { ok: false, detail: `前提不成立：401 下宿主报的错误码是 ${raw.code ?? '（无）'}，不是 AUTH` }
        const rawText = raw.message ?? ''
        const leaks = (text: string) => rawText !== '' && text.includes(rawText)
        const hasSentinel = (text: string) => text.includes(expected.sentinel)
        const probeOk = hasSentinel(rawText) && requestsSince(probeStart, 401)
        const isMaskedAuth = (cause: CheckupCauseShape | undefined) => cause?.kind === 'model-error' && cause.hostCode === 'AUTH' && cause.message === undefined

        const wsD = mkWs('d')
        await seedMemories(wsD, 'd')
        const scanStart = fixture.requests.length
        const scan = await call('memory_scan', { layers: 'full' }, mkExec(wsD, sel)) as { notes?: Array<{ code: string; cause?: CheckupCauseShape }> }
        const scanNote = (scan.notes ?? []).find(n => n.code === 'model-unavailable')
        const scanText = JSON.stringify(scan)
        const scanOk = isMaskedAuth(scanNote?.cause) && !leaks(scanText) && !hasSentinel(scanText) && requestsSince(scanStart, 401)

        const wsE = mkWs('e')
        await seedMemories(wsE, 'e')
        const autoStart = fixture.requests.length
        let auto: CheckupScopeShape | undefined
        let viewText = ''
        let autoOk = false
        try {
          const enabled = await enableAutoCheckup(wsE)
          if (enabled !== undefined) return { ok: false, detail: `scan: note=${JSON.stringify(scanNote)} | auto: ${enabled}` }
          auto = await waitAutoCheckup(wsE)
          viewText = existsSync(checkupViewPath) ? readFileSync(checkupViewPath, 'utf8') : ''
          autoOk = auto !== undefined && isMaskedAuth(auto.modelUnavailable ?? undefined) && auto.failure === null
            && viewText !== '' && !leaks(viewText) && !hasSentinel(viewText) && requestsSince(autoStart, 401)
        } finally {
          // AUTH 会在后续调度重试；下一组换响应前先停掉这个项目。
          await disableAutoCheckup(wsE)
        }
        return {
          ok: probeOk && scanOk && autoOk,
          detail: `raw: code=${raw.code} messageLength=${rawText.length} sentinelInRaw=${hasSentinel(rawText)} requestsMatch=${probeOk && requestsSince(scanStart, 401)}`
            + ` | scan: note=${JSON.stringify(scanNote)} rawInOutput=${leaks(scanText)} sentinelInOutput=${hasSentinel(scanText)}`
            + ` | auto: ${auto === undefined ? `${AUTO_CHECKUP_WAIT_MS / 1000}s 内没有结局` : `modelUnavailable=${JSON.stringify(auto.modelUnavailable)} failure=${JSON.stringify(auto.failure)} rawInView=${leaks(viewText)} sentinelInView=${hasSentinel(viewText)}`}`,
        }
      })
      await attempt('H18-550-SERVER', async () => {
        fixture.mode = 'server'
        const start = fixture.requests.length
        const raw = await probe()
        const probeOk = raw.code === 'SERVER' && requestsSince(start, 550)
        const ws = mkWs('server')
        await seedMemories(ws, 'server')
        const autoStart = fixture.requests.length
        try {
          const enabled = await enableAutoCheckup(ws)
          if (enabled !== undefined) return { ok: false, detail: enabled }
          const auto = await waitAutoCheckup(ws)
          const autoOk = auto !== undefined && auto.failure?.cause.kind === 'model-error' && auto.failure.cause.hostCode === 'SERVER'
            && auto.modelUnavailable === null && requestsSince(autoStart, 550)
          return {
            ok: probeOk && autoOk,
            detail: `raw: code=${raw.code} | auto: failure=${JSON.stringify(auto?.failure)} modelUnavailable=${JSON.stringify(auto?.modelUnavailable)} requestsMatch=${requestsSince(start, 550)}`,
          }
        } finally {
          await disableAutoCheckup(ws)
        }
      })
      await attempt('H18-550-AUTH-TYPE', async () => {
        fixture.mode = 'auth-type'
        const start = fixture.requests.length
        const raw = await probe()
        return { ok: raw.code === 'AUTH' && requestsSince(start, 550), detail: `raw: code=${raw.code} requestsMatch=${requestsSince(start, 550)}` }
      })
      const isSnapshot = (message: unknown) => {
        const { source } = message as { source: { kind: string; form?: string } }
        return source.kind === 'plastic-memory' && source.form === 'snapshot'
      }
      const checkCompaction = async (scenario: 'manual' | 'overflow' | 'pressure') => {
        fixture.mode = 'compaction'
        fixture.compactionInputs = []
        const ws = mkWs(scenario)
        const memory = '发布前先核对离线安装包的校验和'
        await call('memory_save', { action: 'create', ...MEMORY_BASE, type: 'preference', name: '发布约定', summary: memory, content: memory }, mkExec(ws))
        const agents = ctx.get('agents') as Agents | undefined
        const commands = ctx.get('commands') as Commands | undefined
        if (!agents || !commands) return { ok: false, detail: `前提缺失 agents=${!!agents} commands=${!!commands}` }
        const handle = await agents.create({ sessionId: randomUUID(), meta: { cwd: ws }, agentOptions: sel })
        try {
          const { agent } = handle
          const turn = async (text: string) => {
            agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
            await agent.whenIdle()
          }
          const snapshot = () => agent.session.deriveMessages().find(isSnapshot)
          const snapshotBody = () => snapshot()?.content?.map(b => b.text).join('')
          const hasCheckpoint = () => agent.session.deriveMessages().some(m => m.source.kind === 'compact-checkpoint')
          // 宿主压缩时按消息预算的 2% 保留尾部，约 20k tokens。首轮原话撑满这段预算，让旧快照落在压缩区。
          const notes = scenario === 'pressure' ? '项目资料'.repeat(22_000) : ''
          await turn('请整理项目约定' + notes)
          const original = snapshotBody()
          if (!original?.includes(memory)) return { ok: false, detail: '首轮快照缺少目标记忆' }
          const next = '继续整理发布步骤'
          if (scenario === 'manual') {
            const compact = await commands.execute(agent, '/compact', [], new AbortController().signal)
            // 没有可压缩的历史时命令也会成功，必须看到检查点替换了旧快照。
            if (compact?.result.kind !== 'success' || !hasCheckpoint() || snapshot()) {
              return { ok: false, detail: `旧快照未被替换：${compact?.result.text}` }
            }
            await turn(next)
            const input = fixture.compactionInputs.find(input => input.text.includes(next))?.text
            const isBeforeUser = input?.slice(0, input.indexOf(next)).includes(original)
            const isIntact = snapshotBody() === original
            return { ok: isIntact && isBeforeUser === true, detail: `快照一致=${isIntact} 完整快照在用户原话前=${isBeforeUser}` }
          }
          // 这两条路径的原话都已写入会话，补发的快照追加在它后面。
          fixture.mode = scenario
          const start = fixture.requests.length
          await turn(next)
          if (scenario === 'pressure') {
            const query = ctx.get('sessionQuery') as SessionQueryShape
            const { events } = await query.readSession(agent.id)
            const end = events.findIndex(e => e.type === 'compaction/end')
            const checkpoint = agent.session.deriveMessages().find(m => m.source.kind === 'compact-checkpoint')
            const compressed = checkpoint !== undefined && end >= 0
            const evidence = `检查点=${hasCheckpoint()} compaction/end=${end}`
            // 摘要请求也可能带着本轮原话。确认压缩完成后，只看最后一次请求。
            await attempt('H47-HEALTH-TOOL-RESULT', async () => {
              if (!compressed) return { ok: false, detail: evidence }
              // 按同一项目的只读结果独立渲染，工具注册时漏接渲染器也能检出。
              const health = await call('memory_health', {}, mkExec(ws)) as SingleHealthResult
              const text = renderHealthResult(health)
              const results = fixture.compactionInputs.at(-1)!.results
              const result = results[0]
              const exact = isDeepStrictEqual(result?.content, [{ type: 'text', text }])
              return {
                ok: results.length === 1 && result.tool_use_id === 'call_health' && result.is_error === false && exact,
                detail: `${evidence} results=${results.length} call=${result?.tool_use_id} error=${result?.is_error} exact=${exact}`,
              }
            })
            if (!compressed) return { ok: false, detail: evidence }
            const resumed = fixture.compactionInputs.at(-1)!.text
            // 夹具按换行拼接请求中的文本块，检查点的开场白、摘要和尾注各占一块。
            const summary = checkpoint.content!.map(b => b.text).join('\n')
            const isResent = snapshotBody() === original && resumed.includes(next) && resumed.indexOf(original) > resumed.indexOf(next)
              && summary.length > 0 && resumed.includes(summary) && resumed.indexOf(original) >= resumed.indexOf(summary) + summary.length
            // 空 decision 直接追加；带运行时上下文时，宿主先写系统提示词，再写插件前插的快照和上下文。
            const step = events.findIndex((e, i) => i > end && e.type === 'step/start')
            const stepEnd = events.findIndex((e, i) => i > step && e.type === 'step/end')
            const system = events.findIndex((e, i) => i > step && e.type === 'system/message')
            const context = events.findIndex((e, i) => i > step && i < stepEnd && e.type === 'user/message' && sourceKindOf(e.data) === 'runtime-context')
            const appended = events.findIndex((e, i) => i > end && e.type === 'user/message' && isSnapshot(e.data))
            const ordered = step > end && appended > end && (context < 0 ? appended < step : system > step && system < appended && appended < context)
            return {
              ok: isResent && ordered,
              detail: `${evidence} 快照=${appended} 步开始=${step} 系统提示词=${system} 运行时上下文=${context} 请求补发=${isResent}`,
            }
          }
          const attempts = fixture.compactionInputs.filter(input => input.text.includes(next))
          const resumed = attempts[1]?.text
          const isResent = hasCheckpoint() && snapshotBody() === original
            && resumed !== undefined && resumed.indexOf(original) > resumed.indexOf(next)
          const hasOverflow = fixture.requests.slice(start).some(r => r.status === 400)
          return {
            ok: hasOverflow && isResent,
            detail: `超限=${hasOverflow} 检查点=${hasCheckpoint()} 请求次数=${attempts.length} 重试补发=${isResent}`,
          }
        } finally {
          await handle.dispose()
        }
      }
      await attempt('H39-SNAPSHOT-AFTER-COMPACTION', () => checkCompaction('manual'))
      await attempt('H40-SNAPSHOT-AFTER-OVERFLOW', () => checkCompaction('overflow'))
      await attempt('H41-SNAPSHOT-AFTER-TOOL', () => checkCompaction('pressure'))
      await attempt('FORK-QUEUED-INPUT', async () => {
        const agents = ctx.get('agents') as Agents | undefined
        if (!agents) return { ok: false, detail: '宿主缺 agents 服务' }
        const query = ctx.get('sessionQuery') as SessionQueryShape
        const subagents = ctx.get('subagents') as {
          getProvider(name: string): { prepareContinuable?: unknown }
          startActivation(spec: unknown): Promise<{ childId: string; result: Promise<{ stopReason: string }>; dispose(): Promise<void> }>
        }
        const ws = mkWs('fork-queued')
        const memory = '发布包的文件清单放在仓库根目录'
        await call('memory_save', { action: 'create', ...MEMORY_BASE, name: '清单位置', summary: memory, content: memory }, mkExec(ws))
        const handle = await agents.create({ sessionId: randomUUID(), meta: { cwd: ws }, agentOptions: sel })
        const parent = handle.agent
        const say = (text: string) => parent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        const queued = '下一轮再检查发布说明'
        let queuedAtFork = false
        let child: Awaited<ReturnType<typeof subagents.startActivation>> | undefined
        let childInput = ''
        // 第一步调工具，让快照落在已完成的步骤里。第二步请求尚未结束时派发，父会话仍在第一轮。
        const prompt = '记录构建目录的观察结果'
        let sent = false
        fixture.mode = { kind: 'fork', reply: async (text, health) => {
          if (text.includes(prompt) && !childInput) {
            childInput = text
            return { tool: 'memory_save', input: {
              action: 'create', ...MEMORY_BASE, sourceMode: 'environment-observed', name: '构建目录', summary: '产物在 dist', content: '构建产物写入 dist 目录',
            } }
          }
          if (text.includes(memory) && !sent) {
            sent = true
            say(queued)
            return { tool: 'memory_health' }
          }
          if (health && !text.includes(prompt) && !child) {
            const { events } = await query.readSession(parent.id)
            queuedAtFork = parent.inbox.nextTurn.length === 1 && events.filter(e => e.type === 'turn/start').length === 1
              && !events.some(e => e.type === 'turn/end')
            const task = { parent, prompt: [{ type: 'text', text: prompt }] }
            // 由提供方准备种子的宿主把任务收在 request 里，由宿主管理分叉时直接传任务参数。
            child = await subagents.startActivation({
              provider: 'fork', label: '核对构建目录', delivery: 'caller', signal: new AbortController().signal,
              ...(subagents.getProvider('fork').prepareContinuable ? { request: task } : task),
            })
            await child.result
          }
          return '已核对。'
        } }
        try {
          say('检查项目约定')
          await parent.whenIdle()
          if (!child) return { ok: false, detail: '父会话没有派出 fork 子会话' }
          const { childId } = child
          const { stopReason } = await child.result
          const { events, inheritedEventCount: inherited } = await query.readSession(childId)
          const own = events.slice(inherited)
          const start = own.find(e => e.type === 'turn/start')?.seq
          const snapshots = events.filter(e => e.type === 'user/message' && isSnapshot(e.data))
          const table = new FileTable({ root: memoriesRoot, stats: sidecar.recallStats })
          const store = new MemoryStore(table, undefined, sidecar.recallStats)
          const { records } = await store.readRaw({ kind: 'workspace', workspacePath: ws })
          const saved = records.find(r => r.record.delegation?.sessionId === childId)?.record
          const source = saved?.source
          const anchored = start !== undefined && start > 0 && source?.sessionId === childId && source.eventRange[0] === start
          // 只继承完整轮次的宿主在首轮没有前缀，子会话自己发一份。继承了当前轮就只用前缀里的那份。
          const once = snapshots.length === 1 && (inherited === 0 || snapshots[0].seq < inherited)
            && childInput.split(memory).length === 2 && !childInput.includes(queued)
          return {
            ok: queuedAtFork && stopReason === 'completed' && anchored && once,
            detail: `排队=${queuedAtFork} 结束=${stopReason} 继承=${inherited} 子轮起点=${start} 出处=${source?.eventRange[0]} 快照序号=${snapshots.map(e => e.seq)} 只发一次=${once}`,
          }
        } finally {
          await child?.dispose()
          await handle.dispose()
        }
      })
      await attempt('H18-HTTP-REQUESTS', async () => {
        const records = fixture.requests
        const models = records.filter(r => r.url === expected.modelsUrl && r.method === 'GET')
        const messages = records.filter(r => r.url === expected.messagesUrl && r.method === 'POST')
        const unmatched = records.filter(r => !r.matched)
        const credentialsMatch = records.every(r => r.credential === expected.credential && r.authorization === null)
        const routeMatches = records.every(r => r.provider === expected.provider)
          && messages.every(r => r.model === (selectedRequests.has(r) ? selected.model : expected.model)) && models.every(r => r.model === null && r.status === 401)
        // 只记录合成凭据；保留日志时可逐条复核实际 HTTP 输入。
        writeFileSync(join(home, 'http-requests.json'), JSON.stringify(records, null, 2))
        return {
          ok: models.length > 0 && messages.length > 0 && unmatched.length === 0 && credentialsMatch && routeMatches,
          detail: `provider=${sel.provider} model=${sel.model} models=${models.length} messages=${messages.length} unmatched=${unmatched.length} credentialsMatch=${credentialsMatch} routeMatches=${routeMatches}`,
        }
      })
      finish()
      return
    }

    if (process.env.HOST_CONTRACT_PHASE === 'search-floor' || process.env.HOST_CONTRACT_PHASE === 'search-no-pruner') {
      // 第四、五趟：同一个 DSH_HOME，裁剪服务改了配置（阈值 2000、头 1000、尾 500）或关掉，只跑检索输出预算的两条
      const isFloor = process.env.HOST_CONTRACT_PHASE === 'search-floor'
      const ws = await seedLongMemories(isFloor ? 'floor' : 'nopruner', 12, 1500)
      await attempt(isFloor ? 'SEARCH-BUDGET-FLOOR' : 'SEARCH-BUDGET-NO-PRUNER', async () => withAgent(ws, 'budget', async exec => {
        const pruner = prunerOf(exec.agent)
        const budget = isFloor ? 3000 : 7500
        const args = { query: '预算探针', limit: 12 }
        const text = renderedOf('memory_search', args, await call('memory_search', args, exec))
        const health = renderedOf('memory_health', {}, await call('memory_health', {}, exec))
        const hasLowNote = text.includes('当前上限偏低')
        const hasHealthLine = health.includes('检索输出上限偏低') && health.includes('裁剪阈值是 2000 字')
        const isServiceOk = isFloor ? pruner?.config.thresholdChars === 2000 : pruner === undefined
        return {
          ok: isServiceOk && codePoints(text) <= budget && text.includes(`本次输出上限 ${budget} 字`) && hasLowNote === isFloor && hasHealthLine === isFloor && (isFloor || !health.includes('检索输出上限偏低')),
          detail: `pruner=${pruner === undefined ? '（没有）' : pruner.config.thresholdChars} length=${codePoints(text)}/${budget} lowNote=${hasLowNote} healthLine=${hasHealthLine}`,
        }
      }))
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'search-raise') {
      const ws = await seedLongMemories('raise', 12, 1500)
      await attempt('SEARCH-BUDGET-RAISE', async () => {
        const agents = ctx.get('agents') as Agents | undefined
        const presets = ctx.get('agentPresets') as { mount(agentCtx: unknown): Promise<{ id: string }>; serviceFor(agent: unknown, name: string): unknown } | undefined
        if (!agents || !presets) throw new Error('宿主缺 agents 或 agentPresets 服务')
        // 照宿主网页端建会话的做法，在 setup 里挂上缺省预设
        let preset = ''
        const handle = await agents.create({ sessionId: randomUUID(), meta: { cwd: ws }, setup: async (agentCtx) => { preset = (await presets.mount(agentCtx)).id } })
        try {
          const exec = { agent: handle.agent, signal: new AbortController().signal } as unknown as Exec
          const inPreset = () => presets.serviceFor(handle.agent, 'toolResultPruner') as PrunerShape | undefined
          const before = inPreset()?.config.thresholdChars
          const args = { query: '预算探针', limit: 12 }
          const text = renderedOf('memory_search', args, await call('memory_search', args, exec))
          const pruner = inPreset()
          const after = pruner?.config.thresholdChars
          // null 是没有超过阈值、不裁；多一个字的那条照样会裁，说明裁剪服务仍在工作
          const isKept = pruner?.pruneContent([{ type: 'text', text: '字'.repeat(12_000) }]) === null
          const isLongerPruned = Array.isArray(pruner?.pruneContent([{ type: 'text', text: '字'.repeat(12_633) }]))
          return {
            ok: before === 8192 && after === 12_632 && isKept && isLongerPruned && codePoints(text) > 7782 && codePoints(text) <= 12_000,
            detail: `preset=${preset} before=${before} after=${after} kept12000=${isKept} pruned12633=${isLongerPruned} length=${codePoints(text)}/12000`,
          }
        } finally {
          await handle.dispose()
        }
      })
      finish()
      return
    }
    // 不随治理开关和加载方式变的四个；治理关着时另有直接可用的快照工具
    const baseTools = ['memory_forget', 'memory_save', 'memory_search', 'memory_source']
    const governanceOff = [...baseTools, 'memory_snapshot'].sort()
    const memoryNames = () => schemasOf(tools).map(s => s.name).filter(n => n.startsWith('memory_')).sort()
    const save = async (ws: string, type: string, content: string) =>
      await call('memory_save', { ...MEMORY_BASE, action: 'create', type, name: content.slice(0, 6), summary: content, content }, mkExec(ws)) as { kind: string; record: { id: string } }
    const readBack = async (ws: string, id: string, type: string, content: string) => {
      const result = await call('memory_search', { query: id }, mkExec(ws)) as { hits: Array<{ id: string; type: string; content: string }> }
      return result.hits.some(h => h.id === id && h.type === type && h.content === content)
    }
    if (process.env.HOST_CONTRACT_PHASE === 'custom') {
      await attempt('H44-CUSTOM-CONFIG', async () => {
        const names = memoryNames()
        const content = '访客入楼前应在前台登记'
        const project = mkWs('custom')
        const saved = await save(project, 'regulation', content)
        // 视图在保存后异步写出，等全量刷新完成再数默认目录里的文件。
        const refresh = await runMemoryCommand(project, '/memory refresh-views')
        const refreshed = typeof refresh === 'string' ? refresh : refresh.kind
        const root = join(home, 'custom-memories')
        const path = saved.kind === 'saved' && existsSync(root) ? memoryFilePath(saved.record.id, root) : undefined
        const text = path === undefined ? '' : readFileSync(path, 'utf8')
        const inCustom = /^type: regulation$/m.test(text) && text.includes(content)
        const defaultFiles = existsSync(memoriesRoot) ? readdirSync(memoriesRoot, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).length : 0
        return {
          ok: isDeepStrictEqual(names, governanceOff) && inCustom && refreshed === 'success' && defaultFiles === 0,
          detail: `tools=${names.join(',')} save=${saved.kind} inCustom=${inCustom} refresh=${refreshed} defaultFiles=${defaultFiles}`,
        }
      })
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'on-demand') {
      const LOADED = ['memory_health', 'memory_promote', 'memory_scan', 'memory_snapshot']
      await attempt('H1-TOOLS-REGISTERED-ON-DEMAND', async () => {
        const names = schemasOf(tools).map(s => s.name).filter(n => n.startsWith('memory_')).sort()
        const expected = ['memory_confirm', 'memory_forget', 'memory_load_tools', 'memory_save', 'memory_search', 'memory_source']
        return { ok: JSON.stringify(names) === JSON.stringify(expected), detail: `memory_* ${names.length}: ${names.join(',')}` }
      })
      const ws = mkWs('on-demand')
      type LoadOut = { kind?: string; message?: string }
      await attempt('LOAD-TOOLS-NEXT-STEP', async () => withAgent(ws, 'load', async exec => {
        const before = LOADED.filter(n => tools.get(n, exec.agent) !== undefined)
        const out = await call('memory_load_tools', {}, exec) as LoadOut
        const after = LOADED.filter(n => tools.get(n, exec.agent) !== undefined)
        const health = await tools.get('memory_health', exec.agent)?.execute({}, exec) as { kind?: string; score?: unknown } | undefined
        const snapshot = await tools.get('memory_snapshot', exec.agent)?.execute({ action: 'list' }, exec) as { kind?: string } | undefined
        const inGlobal = LOADED.filter(n => tools.get(n) !== undefined)
        return {
          ok: before.length === 0 && out.kind === 'loaded' && (out.message ?? '').includes('下一步') && after.length === LOADED.length
            && health?.kind === 'single' && typeof health.score === 'number' && snapshot?.kind === 'listed' && inGlobal.length === 0,
          detail: `before=${before.join(',') || '（无）'} kind=${out.kind} after=${after.join(',')} health=${health === undefined ? '（取不到）' : `${health.kind} score=${String(health.score)}`} snapshot=${snapshot?.kind ?? '（取不到）'} global=${inGlobal.join(',') || '（无）'}`,
        }
      }))
      await attempt('LOAD-TOOLS-TWICE', async () => withAgent(ws, 'twice', async exec => {
        const first = await call('memory_load_tools', {}, exec) as LoadOut
        const second = await call('memory_load_tools', {}, exec) as LoadOut
        const after = LOADED.filter(n => tools.get(n, exec.agent) !== undefined)
        return { ok: first.kind === 'loaded' && second.kind === 'already-loaded' && after.length === LOADED.length, detail: `first=${first.kind} second=${second.kind} after=${after.join(',')}` }
      }))
      await attempt('LOAD-TOOLS-OTHER-SESSION', async () => withAgent(ws, 'loaded', async loaded => {
        await call('memory_load_tools', {}, loaded)
        return withAgent(ws, 'other', async other => {
          const seen = LOADED.filter(n => tools.get(n, other.agent) !== undefined)
          return { ok: seen.length === 0 && tools.get('memory_load_tools', other.agent) !== undefined, detail: `另一个会话里看得到：${seen.join(',') || '（无）'}` }
        })
      }))

      // 同一 fiber 也能重启。memory_forget 只在插件启动时注册，用它区分热更新和整次重装。
      const loader = ctx.get('loader') as Loader
      const entry = [...loader.entries()].find(e => e.options.id === 'plastic-memory')!
      let fiber: unknown
      let forget: unknown
      const onDemand = [...baseTools, 'memory_confirm', 'memory_load_tools'].sort()
      const eager = [...baseTools, 'memory_confirm', ...LOADED].sort()
      const update = async (enabled: boolean, toolLoading: string, template = 'coding') => {
        fiber = entry.fiber
        forget = tools.get('memory_forget')
        await entry.update({ config: { ...entry.options.config, template, governance: { enabled, toolLoading } } })
        await loader.await()
      }
      const checkUpdate = (expected: string[]) => {
        const names = memoryNames()
        const sameInstance = entry.fiber === fiber && forget !== undefined && tools.get('memory_forget') === forget
        return { ok: sameInstance && isDeepStrictEqual(names, expected), detail: `sameInstance=${sameInstance} tools=${names.join(',')}` }
      }
      await attempt('H42-GOVERNANCE-OFF', async () => {
        await update(false, 'on-demand')
        const state = checkUpdate(governanceOff)
        const saved = await save(ws, 'knowledge', '周报每周五交给项目负责人')
        return { ok: state.ok && saved.kind === 'saved', detail: `${state.detail} save=${saved.kind}` }
      })
      const checkLoad = async () => withAgent(ws, 'config', async exec => {
        const state = checkUpdate(onDemand)
        const result = await call('memory_load_tools', {}, exec) as LoadOut
        const loaded = LOADED.every(n => tools.get(n, exec.agent) !== undefined)
        return { ok: state.ok && result.kind === 'loaded' && loaded, detail: `${state.detail} load=${result.kind} loaded=${loaded}` }
      })
      await attempt('H42-GOVERNANCE-ON', async () => {
        await update(true, 'on-demand')
        return checkLoad()
      })
      await attempt('H42-LOADING-EAGER', async () => {
        await update(true, 'eager')
        const state = checkUpdate(eager)
        if (!state.ok) return state
        const health = await call('memory_health', {}, mkExec(ws)) as { kind: string; score?: number }
        return { ok: health.kind === 'single' && typeof health.score === 'number', detail: `${state.detail} health=${health.kind} score=${health.score}` }
      })
      await attempt('H42-LOADING-ON-DEMAND', async () => {
        await update(true, 'on-demand')
        return checkLoad()
      })
      await attempt('H42-TEMPLATE', async () => {
        const saveSchema = () => schemasOf(tools).find(s => s.name === 'memory_save') as
          { name: string; description: string; parameters: { properties: { type: { enum: string[] } } } }
        const matches = (schema: ReturnType<typeof saveSchema>, active: string, inactive: string) => {
          const types = schema.parameters.properties.type.enum
          return types.includes(active) && schema.description.includes(active) && !types.includes(inactive) && !schema.description.includes(inactive)
        }
        const before = saveSchema()
        const coding = matches(before, 'procedure', 'decision')
        await update(true, 'on-demand', 'office')
        const state = checkUpdate(onDemand)
        const after = saveSchema()
        const office = matches(after, 'decision', 'procedure')
        const detail = `${state.detail} coding=${coding} office=${office} types=${after.parameters.properties.type.enum.join(',')}`
        if (!coding || !office) return { ok: false, detail }
        const content = '财务组决定本季度暂停外包采购'
        const saved = await save(ws, 'decision', content)
        const readable = saved.kind === 'saved' && await readBack(ws, saved.record.id, 'decision', content)
        return { ok: state.ok && readable, detail: `${detail} save=${saved.kind} readable=${readable}` }
      })
      await attempt('H43-DISABLE-ENABLE', async () => {
        const project = mkWs('reactivate')
        const content = '仓库每月末盘点一次库存'
        const first = await save(project, 'knowledge', content)
        if (first.kind !== 'saved') return { ok: false, detail: `停用前保存失败：${first.kind}` }
        const commands = ctx.get('commands') as Commands
        const agent = mkExec(project).agent
        const count = () => commands.list(agent).filter(c => c.name === 'memory').length
        await entry.update({ disabled: true })
        await loader.await()
        const off = memoryNames()
        const offCount = count()
        const disabled = `disabledTools=${off.length} disabledCommands=${offCount}`
        if (off.length || offCount) return { ok: false, detail: disabled }
        await entry.update({ disabled: false })
        await loader.await()
        const names = memoryNames()
        const enabledCount = count()
        const detail = `${disabled} tools=${names.join(',')} enabledCommands=${enabledCount}`
        if (!isDeepStrictEqual(names, onDemand) || enabledCount !== 1) return { ok: false, detail }
        const readable = await readBack(project, first.record.id, 'knowledge', content)
        const second = await save(project, 'knowledge', '新员工入职培训安排在周二')
        if (second.kind !== 'saved') return { ok: false, detail: `${detail} save=${second.kind}` }
        // 保存后视图异步写出，先经命令等全量刷新完成，再从 info 返回的位置读取。
        const command = async (line: string) => {
          const r = await runMemoryCommand(project, line)
          if (typeof r === 'string') throw new Error(r)
          return memoryCommandResultSchema.parse(JSON.parse(r.text!))
        }
        const refresh = await command('/memory refresh-views')
        const info = await command('/memory info')
        const library = info.ok && info.cmd === 'info' && info.info
          ? libraryViewSchema.parse(JSON.parse(readFileSync(info.info.views.library, 'utf8'))) : undefined
        const visible = library?.layers.some(layer => layer.items.some(item => item.id === second.record.id))
        return {
          ok: readable && refresh.ok && refresh.cmd === 'refresh-views' && visible === true,
          detail: `${detail} readable=${readable} save=${second.kind} refresh=${refresh.ok} visible=${visible}`,
        }
      })
      finish()
      return
    }
    if (process.env.HOST_CONTRACT_PHASE === 'restart') {
      // 第二趟：同一 DSH_HOME 的全新宿主进程。第一趟 H7 恢复过的记录必须从磁盘重新加载出来，
      // 可检索、active，且快照（.state/ 侧表）也过了重启——内存态在这里不存在，只能靠持久化。
      const handoff = JSON.parse(readFileSync(handoffPath ?? '', 'utf8')) as Handoff
      await attempt('H12-RESTART-READ', async () => {
        const exec = mkExec(handoff.wsA)
        const searched = await call('memory_search', { query: 'host-contract-probe' }, exec) as { hits?: SearchHitShape[] }
        const searchable = (searched.hits ?? []).some(h => h.id === handoff.savedId)
        const pathsOk = hitPathsAbsolute(searched.hits)
        const text = readMemoryFile(handoff.savedId)
        const activeOnDisk = text !== undefined && text.includes('status: active')
        const shown = await call('memory_snapshot', { action: 'show', snapshotId: handoff.snapshotId }, exec) as { kind: string; entries?: Array<{ id: string }> }
        const snapshotKept = shown.kind === 'shown' && (shown.entries ?? []).some(e => e.id === handoff.savedId)
        return { ok: searchable && pathsOk && activeOnDisk && snapshotKept, detail: `restarted host: searchable=${searchable} pathsAbsolute=${pathsOk} activeOnDisk=${activeOnDisk} snapshotKept=${snapshotKept} (snap=${handoff.snapshotId})` }
      })
      // H26b 存档状态跨进程：第一趟存档后没取消的会话，重启后的宿主进程读 workspaceRegistry.archivedSessionIds 仍含它。
      await attempt('H26b-ARCHIVE-ACROSS-RESTART', async () => {
        const id = handoff.archivedSessionId
        if (id === undefined) return { ok: false, detail: '第一趟没有交接 H26 存档的会话' }
        const registry = ctx.get('workspaceRegistry') as WorkspaceArchive | undefined
        if (!registry) return { ok: false, detail: '宿主缺 workspaceRegistry 服务' }
        const isArchived = registry.archivedSessionIds.includes(id)
        return { ok: isArchived, detail: `archivedAfterRestart=${isArchived} archivedCount=${registry.archivedSessionIds.length}` }
      })
      // H27 另一个进程写下的会话：第一趟（另一个宿主进程）落盘后退出，这一趟同一 DSH_HOME 下经 sessionQuery 读得到它的事件和时间，
      // 但它不在本进程的 agents / sessions 里——跨进程只看得到落盘日志，看不到「正在跑」。
      await attempt('H27-CROSS-PROCESS-SESSIONS', async () => {
        const cold = handoff.cold
        if (cold === undefined) return { ok: false, detail: '第一趟没有交接 H28 的会话' }
        const sq = ctx.get('sessionQuery') as SessionQueryShape | undefined
        if (!sq) return { ok: false, detail: '宿主缺 sessionQuery 服务' }
        const byCwd = await sq.filterSessions([{ kind: 'cwd', values: [cold.workspacePath] }])
        const record = byCwd.find(r => r.header.id === cold.sessionId)
        const events = await sq.listEvents(cold.sessionId)
        const agents = ctx.get('agents') as Agents | undefined
        const isLiveHere = agents?.get(cold.sessionId) !== undefined || (sessions as unknown as SessionStoreExtra).get(cold.sessionId) !== undefined
        return {
          ok: record !== undefined && !record.live && record.persisted && events.length === cold.eventCount && events.at(-1)?.time === cold.lastEventTime && !isLiveHere,
          detail: `record=${record === undefined ? '（按 cwd 列不出）' : `live=${record.live} persisted=${record.persisted}`} events=${events.length}/${cold.eventCount}`
            + ` lastTime=${events.at(-1)?.time}/${cold.lastEventTime} liveInThisProcess=${isLiveHere}`,
        }
      })
      let logSizeBefore: number | undefined
      await attempt('SESSION-LOG-SIZE-COLD', async () => {
        const persistence = ctx.get('sessionPersistence') as { list(): Promise<Array<{ header: { id: string }; sizeBytes?: number }>> } | undefined
        if (persistence === undefined || handoff.cold === undefined) return { ok: false, detail: '缺少持久化服务或跨进程会话' }
        logSizeBefore = (await persistence.list()).find(item => item.header.id === handoff.cold!.sessionId)?.sizeBytes
        return { ok: Number.isSafeInteger(logSizeBefore) && logSizeBefore! > 0, detail: `sizeBytes=${logSizeBefore}` }
      })
      // H30b 没有会话在跑时投递：把上一个进程留下、本进程从没打开过的会话经 agents.resume 续上，
      // 插件自有来源的 user 消息经 followup 开一轮并落进它的日志。agents.create 对已落盘的 id 报 SessionAlreadyExistsError，这里一并锁住。
      await attempt('H30b-HANDOFF-RESUMED-SESSION', async () => {
        const cold = handoff.cold
        const agents = ctx.get('agents') as Agents | undefined
        const sq = ctx.get('sessionQuery') as SessionQueryShape | undefined
        if (cold === undefined || !agents || !sq) return { ok: false, detail: `前提缺失 cold=${cold !== undefined} agents=${!!agents} sessionQuery=${!!sq}` }
        const createOutcome = await agents.create({ sessionId: cold.sessionId, meta: { cwd: cold.workspacePath } })
          .then(async h => { await h.dispose(); return 'created' }, (e: unknown) => (e instanceof Error ? e.name : String(e)))
        const handle = await agents.resume({ resumeSessionId: cold.sessionId, agentOptions: { provider: 'probe-no-such-provider', model: 'probe-no-such-model' } })
        try {
          const before = handle.agent.session.seq
          const probe = `H30b 交给对话处理：${Math.random().toString(36).slice(2, 8)}`
          handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: probe }], source: { kind: 'plastic-memory', form: 'notice', summary: '交给对话处理' } as never }))
          await handle.agent.whenIdle()
          await (sessions as unknown as SessionStoreExtra).flush(handle.agent.session)
          const log = (await sq.readSession(cold.sessionId)).events
          const resumeAdded = log.slice(cold.eventCount, before).map(e => e.type).join(',') || '（无）'
          const after = log.slice(before)
          const delivered = after.find(e => e.type === 'user/message' && sourceKindOf(e.data) === 'plastic-memory' && JSON.stringify(e.data).includes(probe))
          return {
            // 续接时宿主可能先补一两条自己的事件（实测 rc.5 多 1 条），只要求原日志都在、新消息落在它们之后
            ok: createOutcome === 'SessionAlreadyExistsError' && before >= cold.eventCount && delivered !== undefined,
            detail: `createExisting=${createOutcome} resumedAt=${before}/${cold.eventCount} addedOnResume=${resumeAdded} newEvents=${after.map(e => e.type).join(',')} delivered=${delivered !== undefined}`,
          }
        } finally {
          await handle.dispose()
        }
      })
      await attempt('SESSION-LOG-SIZE-GROWS', async () => {
        const persistence = ctx.get('sessionPersistence') as { list(): Promise<Array<{ header: { id: string }; sizeBytes?: number }>> } | undefined
        if (persistence === undefined || handoff.cold === undefined) return { ok: false, detail: '缺少持久化服务或跨进程会话' }
        const after = (await persistence.list()).find(item => item.header.id === handoff.cold!.sessionId)?.sizeBytes
        return { ok: Number.isSafeInteger(after) && logSizeBefore !== undefined && after! > logSizeBefore, detail: `before=${logSizeBefore} after=${after}` }
      })
      finish()
      return
    }

    const wsA = mkWs('a')
    const execA = mkExec(wsA)
    /** H14 无 key 那条里插件记下的基线指纹，带 key 那条拿它和模型收到的正文比。 */
    let h14Fingerprint: string | undefined

    // H1 全加载配置下九个工具经真实 ctx.tools 可见，没有入口工具（按需加载那一趟另查）
    await attempt('H1-TOOLS-REGISTERED', async () => {
      const names = schemasOf(tools).map(s => s.name).filter(n => n.startsWith('memory_')).sort()
      return { ok: names.length === 9 && !names.includes('memory_load_tools'), detail: `memory_* ${names.length}: ${names.join(',')}` }
    })

    await attempt('SAVE-TOPIC-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_save') as
        { parameters?: { properties?: { topic?: { type?: string }; topicAbout?: { type?: string } }; required?: string[] } } | undefined
      const parameters = schema?.parameters
      return { ok: parameters?.properties?.topic?.type === 'string' && parameters?.properties?.topicAbout?.type === 'string'
        && !['topic', 'topicAbout'].some(key => (parameters?.required ?? []).includes(key)), detail: JSON.stringify(parameters) }
    })

    await attempt('SAVE-FACT-TIME-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_save') as
        { parameters?: { properties?: { factTime?: { type?: string } }; required?: string[] } } | undefined
      const parameters = schema?.parameters
      return { ok: parameters?.properties?.factTime?.type === 'string' && !(parameters?.required ?? []).includes('factTime'), detail: JSON.stringify(parameters) }
    })

    // 更新和新建闸的参数：change 是封闭枚举，其余都是可选参数，组合由管线按 action 校验。
    // confidence 照收但不列给模型。
    await attempt('SAVE-UPDATE-PARAMS-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_save') as
        { parameters?: { properties?: Record<string, { type?: string; enum?: string[]; items?: { type?: string } }>; required?: string[] } } | undefined
      const parameters = schema?.parameters
      const properties = parameters?.properties ?? {}
      const required = parameters?.required ?? []
      const isShaped = JSON.stringify(properties.change?.enum) === JSON.stringify(CHANGE_KINDS) && properties.changeReason?.type === 'string'
        && properties.previous?.type === 'string'
        && ['related', 'premises'].every(k => properties[k]?.type === 'array' && properties[k]?.items?.type === 'string')
        && properties.allowSecret?.type === 'boolean' && properties.force?.type === 'boolean' && properties.confirmGlobal?.type === 'string'
        && properties.confidence === undefined
      return { ok: isShaped && !['change', 'changeReason', 'previous', 'related', 'premises', 'allowSecret', 'force', 'confirmGlobal'].some(k => required.includes(k)), detail: JSON.stringify(parameters) }
    })

    // 引用入口需要两个可选标识，由执行器校验二选一。
    await attempt('SOURCE-MESSAGE-REF-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_source') as
        { name: string; parameters?: { properties?: Record<string, unknown>; required?: string[] } } | undefined
      const parameters = schema?.parameters
      return { ok: parameters?.properties?.messageRef !== undefined && !(parameters.required ?? []).includes('memoryId'), detail: JSON.stringify(parameters) }
    })

    // 来源参数始终注册，开关只影响执行分流。
    await attempt('SEARCH-SOURCE-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_search') as
        { parameters?: { properties?: { source?: { enum?: string[] } }; required?: string[] } } | undefined
      const parameters = schema?.parameters
      return { ok: JSON.stringify(parameters?.properties?.source?.enum) === JSON.stringify(['memory', 'dialogue', 'both']) && !(parameters?.required ?? []).includes('source'), detail: JSON.stringify(parameters) }
    })

    // 历史模式的参数：query 不再必填，id、history、version 都是可选参数，由执行器校验组合。
    await attempt('SEARCH-HISTORY-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_search') as
        { parameters?: { properties?: Record<string, { type?: string }>; required?: string[] } } | undefined
      const parameters = schema?.parameters
      const properties = parameters?.properties ?? {}
      const required = parameters?.required ?? []
      const isShaped = properties.id?.type === 'string' && properties.history?.type === 'boolean' && properties.version?.type === 'string'
      return { ok: isShaped && !['query', 'id', 'history', 'version'].some(k => required.includes(k)), detail: JSON.stringify(parameters) }
    })

    // 主题检索的参数：topic、offset 都是可选参数，由执行器校验组合。
    await attempt('SEARCH-TOPIC-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_search') as
        { parameters?: { properties?: Record<string, { type?: string }>; required?: string[] } } | undefined
      const parameters = schema?.parameters
      const properties = parameters?.properties ?? {}
      const required = parameters?.required ?? []
      const isShaped = properties.topic?.type === 'string' && properties.offset?.type === 'number'
      return { ok: isShaped && !['topic', 'offset'].some(k => required.includes(k)), detail: JSON.stringify(parameters) }
    })

    // 成组接受的参数：memoryIds 是可选的字符串数组，和 memoryId 都不必填，由执行器校验二选一。
    await attempt('CONFIRM-MEMORY-IDS-SCHEMA', async () => {
      const schema = schemasOf(tools).find(s => s.name === 'memory_confirm') as
        { parameters?: { properties?: Record<string, { type?: string; items?: { type?: string } }>; required?: string[] } } | undefined
      const parameters = schema?.parameters
      const memoryIds = parameters?.properties?.memoryIds
      const isShaped = memoryIds?.type === 'array' && memoryIds.items?.type === 'string'
      return { ok: isShaped && !['memoryId', 'memoryIds'].some(k => (parameters?.required ?? []).includes(k)), detail: JSON.stringify(parameters) }
    })

    // H2 无 cwd 会话 create 拒存（Ungrouped 会话不落 global）
    await attempt('H2-NO-CWD-REJECTED', async () => {
      const r = await call('memory_save', { action: 'create', name: 'no-cwd', summary: 's', content: 'c', ...MEMORY_BASE }, mkExec(undefined)) as { kind: string; code?: string }
      return { ok: r.kind === 'rejected' && r.code === 'no-workspace', detail: `kind=${r.kind} code=${r.code}` }
    })

    // H3 全新记忆根体检：项目还没有自己的记忆，不提示做第一次语义扫描（有记忆之后的提示见 H3b）
    await attempt('H3-HEALTH-FRESH', async () => {
      const r = await call('memory_health', {}, execA) as { kind: string; score?: number; tier?: string; recommendationKinds?: string[] }
      return { ok: r.kind === 'single' && typeof r.score === 'number' && !(r.recommendationKinds ?? []).includes('semantic-never-scanned'), detail: `kind=${r.kind} score=${r.score} tier=${r.tier} kinds=${JSON.stringify(r.recommendationKinds)}` }
    })

    // H4 有 cwd 会话 create 落到 workspace 作用域的 md 文件，不落 global
    let savedId = ''
    await attempt('H4-SAVE-LANDS-IN-WORKSPACE', async () => {
      const r = await call('memory_save', { action: 'create', name: 'host-contract-probe', summary: '契约探针', content: '由宿主契约检查写入的记录', ...MEMORY_BASE }, execA) as { kind: string; record?: { id: string; scope: string; workspacePath?: string } }
      if (r.kind !== 'saved' || !r.record) return { ok: false, detail: `kind=${r.kind}` }
      savedId = r.record.id
      const dirs = existsSync(memoriesRoot) ? readdirSync(memoriesRoot) : []
      const wsDirs = dirs.filter(d => d !== 'global')
      const found = wsDirs.filter(d => readdirSync(join(memoriesRoot, d)).some(f => f.endsWith('.md') && f !== 'MEMORY.md' && readFileSync(join(memoriesRoot, d, f), 'utf8').includes(`id: ${savedId}`)))
      const inGlobal = existsSync(join(memoriesRoot, 'global')) && readdirSync(join(memoriesRoot, 'global')).some(f => f.endsWith('.md') && readFileSync(join(memoriesRoot, 'global', f), 'utf8').includes(`id: ${savedId}`))
      return { ok: r.record.scope === 'workspace' && found.length === 1 && !inGlobal, detail: `scope=${r.record.scope} wsDirs=${wsDirs.join(',')} foundIn=${found.join(',')} inGlobal=${inGlobal}` }
    })

    await attempt('REGISTERED-WORKSPACE', async () => {
      const registry = ctx.get('workspaceRegistry') as { create(path: string): Promise<unknown> }
      const root = mkWs('registered')
      const subdir = mkWs('registered/src')
      await registry.create(root)
      const save = (cwd: string, name: string, content: string) => call('memory_save', {
        action: 'create', name, summary: content, content, ...MEMORY_BASE,
      }, mkExec(cwd)) as Promise<{ kind: string; record?: { scope: string; workspacePath?: string } }>
      const saves = [await save(root, 'build', '构建产物放在 dist 目录'), await save(subdir, 'test', '单元测试用例放在源码旁边')]
      return {
        ok: saves.every(r => r.kind === 'saved' && r.record?.scope === 'workspace' && r.record.workspacePath === root),
        detail: `登记目录=${root} 保存结果=${saves.map(r => r.kind + ' ' + r.record?.workspacePath).join(',')}`,
      }
    })

    // H3b 存下第一条记忆、还没扫过：提示做第一次语义扫描（在任何 scan 之前）
    await attempt('H3b-HEALTH-NEVER-SCANNED', async () => {
      const r = await call('memory_health', {}, execA) as { kind: string; recommendationKinds?: string[] }
      return { ok: r.kind === 'single' && (r.recommendationKinds ?? []).includes('semantic-never-scanned'), detail: `kind=${r.kind} kinds=${JSON.stringify(r.recommendationKinds)}` }
    })

    // H5 九个工具的典型输出都通过宿主同款深度无损校验（snapshotJsonValue）
    await attempt('H5-OUTPUTS-LOSSLESS', async () => {
      const probes: Array<[string, unknown]> = [
        ['memory_search', { query: '探针' }],
        ['memory_health', {}],
        ['memory_scan', { layers: 'rule' }],
        ['memory_snapshot', { action: 'list' }],
        ['memory_promote', { ids: [] }],
        ['memory_confirm', { action: 'resolve', decisionId: 'pd_missing', verdict: 'dismiss' }],
        ['memory_source', { memoryId: 'mem_missing' }],
        ['memory_forget', { ids: ['mem_missing'], reason: '探针' }],
        ['memory_save', { action: 'create', name: 'lossless-probe', summary: 's', content: 'c', ...MEMORY_BASE }],
      ]
      const bad: string[] = []
      for (const [tool, args] of probes) {
        const r = await call(tool, args, execA)
        if (snapshotJsonValue(r) === undefined) bad.push(tool)
      }
      return { ok: bad.length === 0, detail: bad.length === 0 ? `${probes.length} 个调用全部无损` : `不无损: ${bad.join(',')}` }
    })

    // H6 规则层扫描不带语义 note；全量扫描无 LLM/无凭证时以 note 码如实说明
    await attempt('H6-SCAN-RULE-LAYER', async () => {
      const r = await call('memory_scan', { layers: 'rule' }, execA) as { kind: string; findings?: unknown[]; notes?: Array<{ code: string }> }
      const codes = (r.notes ?? []).map(n => n.code)
      const semantic = codes.filter(c => c.startsWith('semantic') || c === 'no-layer-executed')
      return { ok: r.kind === 'single' && Array.isArray(r.findings) && semantic.length === 0, detail: `kind=${r.kind} findings=${r.findings?.length} notes=${codes.join(',')}` }
    })

    // H7 快照回路：create → forget → show → restore，恢复后记录重新可检索、磁盘文件回到 active
    await attempt('H7-SNAPSHOT-ROUNDTRIP', async () => {
      const snap = await call('memory_snapshot', { action: 'create', reason: '探针' }, execA) as { kind: string; snapshotId?: string; missing?: string[] }
      snapshotId = snap.snapshotId
      const forgot = await call('memory_forget', { ids: [savedId], reason: '探针清理' }, execA) as { ok: boolean }
      const shown = await call('memory_snapshot', { action: 'show', snapshotId: snap.snapshotId }, execA) as { kind: string; entries?: Array<{ id: string }> }
      const entry = (shown.entries ?? []).find(e => e.id === savedId)
      const restored = await call('memory_snapshot', { action: 'restore', snapshotId: snap.snapshotId, memoryIds: [savedId] }, execA) as { kind: string; restored?: string[] }
      const searched = await call('memory_search', { query: 'host-contract-probe' }, execA) as { hits?: SearchHitShape[] }
      const searchable = (searched.hits ?? []).some(h => h.id === savedId)
      const pathsOk = hitPathsAbsolute(searched.hits)
      const activeOnDisk = readMemoryFile(savedId)?.includes('status: active') === true
      const ok = snap.kind === 'created' && Array.isArray(snap.missing) && forgot.ok === true && shown.kind === 'shown' && !!entry && snapshotJsonValue(shown) !== undefined
        && restored.kind === 'restored' && (restored.restored ?? []).includes(savedId) && searchable && pathsOk && activeOnDisk
      return { ok, detail: `snap=${snap.kind}/${snap.snapshotId} missing=${JSON.stringify(snap.missing)} forget.ok=${forgot.ok} shown=${shown.kind} entries=${shown.entries?.length} restored=${restored.kind}/${JSON.stringify(restored.restored)} searchable=${searchable} pathsAbsolute=${pathsOk} activeOnDisk=${activeOnDisk}` }
    })

    // H8 模型填 global → 降级为 workspace + 提升候选；promote dismiss 清掉候选
    await attempt('H8-GLOBAL-CANDIDATE-DISMISS', async () => {
      const r = await call('memory_save', { action: 'create', name: 'global-wish', summary: '全局意图', content: '所有项目日志统一 JSON', ...MEMORY_BASE, scope: 'global' }, execA) as { kind: string; record?: { id: string; scope: string; globalCandidate?: boolean } }
      if (r.kind !== 'saved' || !r.record) return { ok: false, detail: `kind=${r.kind}` }
      const before = await call('memory_health', {}, execA) as { promoteCandidates: number }
      const p = await call('memory_promote', { ids: [r.record.id], dismiss: true }, execA) as { dismissed?: string[]; promoted?: string[] }
      const after = await call('memory_health', {}, execA) as { promoteCandidates: number }
      // health 的 promoteCandidates 直接数存储里的 globalCandidate 标记：dismiss 前 1、后 0 才算真清了
      return { ok: r.record.scope === 'workspace' && r.record.globalCandidate === true && before.promoteCandidates === 1 && (p.dismissed ?? []).includes(r.record.id) && after.promoteCandidates === 0, detail: `scope=${r.record.scope} candidate=${r.record.globalCandidate} candidatesBefore=${before.promoteCandidates} dismissed=${JSON.stringify(p.dismissed)} candidatesAfter=${after.promoteCandidates}` }
    })

    // H21 项目会话里改写全局记忆要先回引导：建一条、经 memory_promote 提升到全局；第一次 update 预先填 "true"
    // 也回 global-update-unconfirmed、全局文件不变，引导里给出这条的确认码；照引导里的码重发才写进去。
    // 顺带核对宿主参数 DSL 把这个字符串参数原样交给插件。
    await attempt('H21-GLOBAL-UPDATE-CONFIRM', async () => {
      const created = await call('memory_save', { action: 'create', name: 'h21-global', summary: '全局规范', content: 'H21 提交信息用英文', ...MEMORY_BASE }, execA) as { kind: string; record?: { id: string } }
      if (created.kind !== 'saved' || !created.record) return { ok: false, detail: `create kind=${created.kind}` }
      const id = created.record.id
      const promoted = await call('memory_promote', { ids: [id] }, execA) as { promoted?: Array<{ id: string }> }
      const globalText = () => {
        const dir = join(memoriesRoot, 'global')
        const file = existsSync(dir) ? readdirSync(dir).find(f => f.endsWith('.md') && readFileSync(join(dir, f), 'utf8').includes(`id: ${id}`)) : undefined
        return file === undefined ? undefined : readFileSync(join(dir, file), 'utf8')
      }
      const update = { action: 'update', id, change: 'refine', name: 'h21-global', summary: '全局规范', content: 'H21 所有项目的提交信息都用英文', ...MEMORY_BASE, scope: 'global' }
      const first = await call('memory_save', { ...update, confirmGlobal: 'true' }, execA) as { kind: string; code?: string; reason?: string }
      const keptOld = globalText()?.includes('H21 提交信息用英文') ?? false
      const code = /confirmGlobal: "(\d+)"/.exec(first.reason ?? '')?.[1]
      const confirmed = await call('memory_save', { ...update, confirmGlobal: code }, execA) as { kind: string; record?: { scope: string } }
      const wroteNew = globalText()?.includes('H21 所有项目的提交信息都用英文') ?? false
      return {
        ok: (promoted.promoted ?? []).some(p => p.id === id) && first.kind === 'rejected' && first.code === 'global-update-unconfirmed' && keptOld && code !== undefined
          && confirmed.kind === 'updated' && confirmed.record?.scope === 'global' && wroteNew,
        detail: `promoted=${JSON.stringify(promoted.promoted)} first=${first.kind}/${first.code} keptOld=${keptOld} code=${code} confirmed=${confirmed.kind}/${confirmed.record?.scope} wroteNew=${wroteNew}`,
      }
    })

    // H31 更新记忆要声明改动性质：没带 change 的 update 不落盘、回引导（带这条的当前内容），同一会话对同一条再缺一次照样不落盘；
    // 显式带 state-change 才写下，改前的内容在这条记忆所在目录的 .history 下留一版；补证带了正文也不改内容。
    await attempt('H31-CHANGE-KIND', async () => {
      type Saved = { kind: string; code?: string; reason?: string; record?: { id: string; content: string }; warnings?: Array<{ code: string }> }
      const created = await call('memory_save', { action: 'create', name: 'h31-deploy', summary: '部署方式', content: 'H31 部署用 Compose', ...MEMORY_BASE }, execA) as Saved
      if (created.kind !== 'saved' || !created.record) return { ok: false, detail: `create kind=${created.kind}` }
      const id = created.record.id
      const update = { action: 'update', id, name: 'h31-deploy', summary: '部署方式', content: 'H31 部署改用 Kubernetes', ...MEMORY_BASE }
      const filesOf = () => readdirSync(memoriesRoot, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.md'))
      const memoryText = () => filesOf().filter(f => !f.includes('.history')).map(f => readFileSync(join(memoriesRoot, f), 'utf8')).find(t => t.includes(`id: ${id}`))
      const original = memoryText()
      const first = await call('memory_save', update, execA) as Saved
      const isGuided = first.kind === 'rejected' && first.code === 'change-kind-missing' && (first.reason ?? '').includes('H31 部署用 Compose')
      const second = await call('memory_save', update, execA) as Saved
      const isStillGuided = second.kind === 'rejected' && second.code === 'change-kind-missing'
      const isUnchanged = original !== undefined && memoryText() === original && !filesOf().some(f => f.includes(join('.history', id)))
      const changed = await call('memory_save', { ...update, change: 'state-change' }, execA) as Saved
      const versions = filesOf().filter(f => f.includes(join('.history', id))).map(f => readFileSync(join(memoriesRoot, f), 'utf8'))
      const isArchived = versions.length === 1 && versions[0]!.includes('H31 部署用 Compose') && versions[0]!.includes(`versionOf: ${id}`)
      const third = await call('memory_save', { ...update, change: 'corroborate', content: 'H31 不该写进去' }, execA) as Saved
      const isKept = third.kind === 'updated' && third.record?.content === 'H31 部署改用 Kubernetes'
      return {
        ok: isGuided && isStillGuided && isUnchanged && changed.kind === 'updated' && isArchived && isKept,
        detail: `first=${first.kind}/${first.code} second=${second.kind}/${second.code} unchanged=${isUnchanged} changed=${changed.kind} versions=${versions.length} third=${third.kind}/${third.record?.content}`,
      }
    })

    // 历史模式经真宿主走一遍：状态变化留下一版，按 id 列出来、按版本标识读回改前的内容；两种结果都过宿主的无损校验。
    await attempt('SEARCH-HISTORY-MODE', async () => {
      type Saved = { kind: string; record?: { id: string } }
      type Listed = { noteCode?: string; history?: { versions?: Array<{ versionId: string; reason: string }>; isComplete?: boolean } }
      type Read = { noteCode?: string; hits?: Array<{ id: string; content: string }>; version?: { versionId: string } }
      const created = await call('memory_save', { action: 'create', name: 'history-probe', summary: '历史探针', content: '探针第一版', ...MEMORY_BASE }, execA) as Saved
      if (created.kind !== 'saved' || !created.record) return { ok: false, detail: `create kind=${created.kind}` }
      const id = created.record.id
      const changed = await call('memory_save', { action: 'update', id, change: 'state-change', changeReason: '探针换版', name: 'history-probe', summary: '历史探针', content: '探针第二版', ...MEMORY_BASE }, execA) as Saved
      const listed = await call('memory_search', { id, history: true }, execA) as Listed
      const [first] = listed.history?.versions ?? []
      const read = first === undefined ? undefined : await call('memory_search', { id, version: first.versionId }, execA) as Read
      const isListed = listed.noteCode === undefined && listed.history?.isComplete === true && first?.reason === '探针换版'
      const isRead = read?.version?.versionId === first?.versionId && read?.hits?.[0]?.content === '探针第一版'
      const isLossless = snapshotJsonValue(listed) !== undefined && read !== undefined && snapshotJsonValue(read) !== undefined
      return { ok: changed.kind === 'updated' && isListed && isRead && isLossless, detail: `update=${changed.kind} listed=${JSON.stringify(listed)} read=${JSON.stringify(read)}` }
    })

    // H9a 证据锚悬空：记忆文件是用户可编辑的 markdown——真 Session 正常保存后，把磁盘上那条记录的
    // sessionId 改成不存在的会话 id（磁盘是唯一真相，下一次工具调用直接读到），memory_source 须优雅降级不抛
    await attempt('H9a-SOURCE-DANGLING-ANCHOR', async () => {
      const exec = mkExec(wsA)
      const r = await call('memory_save', { action: 'create', name: 'dangling-probe', summary: '悬空锚', content: '指向不存在会话的证据锚', ...MEMORY_BASE }, exec) as { kind: string; record?: { id: string; source: { sessionId: string } } }
      if (r.kind !== 'saved' || !r.record) return { ok: false, detail: `save kind=${r.kind}` }
      const path = memoryFilePath(r.record.id)
      if (path === undefined) return { ok: false, detail: `record file not found for ${r.record.id}` }
      const dangling = `dangling-${Math.random().toString(36).slice(2, 8)}`
      writeFileSync(path, readFileSync(path, 'utf8').replace(`sessionId: ${r.record.source.sessionId}`, `sessionId: ${dangling}`), 'utf8')
      const s = await call('memory_source', { memoryId: r.record.id }, exec) as { kind: string; memoryId?: string; reason?: string }
      // 记录存在但原始会话读不到：适配器返回 null，工具须降级 unavailable
      // （not-found/forbidden 都是别的分支），且带回同一 memoryId
      return { ok: s.kind === 'unavailable' && s.memoryId === r.record.id && s.reason === '原始会话读不到（可能已删除）' && snapshotJsonValue(s) !== undefined, detail: `kind=${s.kind} memoryId=${s.memoryId} reason=${s.reason}` }
    })

    // H9b 证据锚下钻真会话：真 Session 里落一条用户消息，保存后 memory_source 读回原文
    await attempt('H9b-SOURCE-REAL-SESSION', async () => {
      const exec = mkExec(wsA)
      const session = exec.agent.session as SessionLike
      const probe = 'H9b 用户原话：证据锚下钻要能读到这句原文'
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: probe }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const r = await call('memory_save', { action: 'create', name: 'real-anchor', summary: '真会话锚', content: '真会话证据锚探针', ...MEMORY_BASE }, exec) as { kind: string; record?: { id: string } }
      if (r.kind !== 'saved' || !r.record) return { ok: false, detail: `save kind=${r.kind}` }
      // 会话里没有 turn/start，锚起点退回 0（整会话），默认窗口从 0 向后开到 save 时刻，覆盖到用户消息。
      const s = await call('memory_source', { memoryId: r.record.id }, exec) as { kind: string; memoryId?: string; sessionId?: string; lines?: string[] }
      // 真 live 会话可读：成功分支下钻，且能在窗口里读到落进去的用户原文
      const readOriginal = (s.lines ?? []).some(l => l.includes(probe))
      return { ok: s.kind === 'ok' && s.memoryId === r.record.id && readOriginal && snapshotJsonValue(s) !== undefined, detail: `kind=${s.kind} sessionId=${s.sessionId} readOriginal=${readOriginal} lines=${JSON.stringify(s.lines)}` }
    })

    await attempt('DIALOGUE-CONTEXT-NODES', async () => {
      const exec = mkExec(wsA)
      const session = exec.agent.session as SessionLike
      session.append('turn/start', { turn: 1 })
      const message = session.append('user/message', createUserMessage({ content: [{ type: 'text', text: '检索时这句已经在当前上下文里' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const host = createCordisHostSession({ lookup: key => ctx.get(key), logger: { warn() {} }, attribution: directoryAsProject })
      const context = await host.contextOf(exec as never)
      const nodes = context.session.inContextSeqs?.()
      return {
        ok: Array.isArray(nodes) && nodes.every(Number.isInteger) && nodes.includes(message.seq),
        detail: `userSeq=${message.seq} nodes=${JSON.stringify(nodes)}`,
      }
    })

    // H13 证据锚起点来自宿主 turnBoundary 投影：先开一轮并结束，再开第二轮，起点必须落在第二个
    // turn/start（seq > 0，区分「投影正常」与「服务缺席退回 0」）；终点是 save 时刻的 session.seq - 1；
    // 下钻从起点向后开窗，命中当轮用户原话。
    await attempt('H13-ANCHOR-TURN-BOUNDARY', async () => {
      const exec = mkExec(wsA)
      const session = exec.agent.session as SessionLike
      session.append('turn/start', { turn: 1 })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const second = session.append('turn/start', { turn: 2 })
      const probe = 'H13 当轮用户原话：证据锚起点必须落在第二轮'
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: probe }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const r = await call('memory_save', { action: 'create', name: 'turn-anchor', summary: '当轮锚', content: '当轮证据锚探针', ...MEMORY_BASE }, exec) as { kind: string; record?: { id: string; source: { eventRange: [number, number] } } }
      if (r.kind !== 'saved' || !r.record) return { ok: false, detail: `save kind=${r.kind}` }
      const [start, end] = r.record.source.eventRange
      const s = await call('memory_source', { memoryId: r.record.id }, exec) as { kind: string; lines?: string[] }
      const hit = (s.lines ?? []).some(l => l.includes(probe))
      return {
        ok: second.seq > 0 && start === second.seq && end === session.seq - 1 && s.kind === 'ok' && hit,
        detail: `eventRange=[${start},${end}] secondTurnStart=${second.seq} sessionSeq=${session.seq} source=${s.kind} hit=${hit}`,
      }
    })

    // H33 当轮发起方：定时任务开的一轮（起点消息的来源是 schedule），填用户明说退回；按观察写下时锚记着 schedule。
    // 读的是宿主真会话日志，验证来源标记、整份日志的读取在宿主上都对得上。
    await attempt('H33-TURN-INITIATOR', async () => {
      const session = createSession({ cwd: wsA })
      session.append('turn/start', { turn: 1 })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'H33 每天汇总构建结果' }], source: { kind: 'schedule' } as never }), { surfaceOp: 'append' })
      const exec: Exec = { agent: { session, options: {} }, signal: new AbortController().signal }
      const asUser = await call('memory_save', { action: 'create', name: 'h33-user', summary: '定时任务', content: 'H33 定时任务里填用户明说', ...MEMORY_BASE }, exec) as { kind: string; code?: string }
      const observed = await call('memory_save', { action: 'create', name: 'h33-observed', summary: '定时任务', content: 'H33 定时任务里按观察写', ...MEMORY_BASE, sourceMode: 'environment-observed' }, exec) as { kind: string; record?: { sourceTrail?: Array<{ initiator?: string }> } }
      const initiator = observed.record?.sourceTrail?.[0]?.initiator
      return {
        ok: asUser.kind === 'rejected' && asUser.code === 'not-user-initiated' && observed.kind === 'saved' && initiator === 'schedule',
        detail: `asUser=${asUser.kind}/${asUser.code} observed=${observed.kind} initiator=${initiator}`,
      }
    })

    // H15 外部写入可见、快照走本插件自己的消息：插件已在 wsA 上跑过多次操作之后，绕过工具直接往该 workspace 的记忆目录
    // 写一个手建文件（只有 name / type / 正文），再经宿主 agent 工厂建一个真 Agent（不跑模型），照 agent 循环的派发方式
    // 走第一步的 agent/pre-step（带一条用户消息；宿主其他插件的 pre-step 监听照常参与）：返回的 decision 里要有本插件的
    // 快照消息且含这条记忆，中间不经任何刷新调用。按宿主顺序先写系统提示词、再写 decision 后，可见历史第一条是系统提示词、
    // 第二条是快照；同一会话再走一次空 decision 的第二步，快照还是一份。按 .workspace 标记找目录，不依赖目录名算法。
    await attempt('H15-EXTERNAL-WRITE-INJECTED', async () => {
      const agents = ctx.get('agents') as Agents | undefined
      if (!agents) return { ok: false, detail: 'agents service unavailable' }
      const dir = readdirSync(memoriesRoot).map(d => join(memoriesRoot, d))
        .find(d => existsSync(join(d, '.workspace')) && readFileSync(join(d, '.workspace'), 'utf8').trim() === wsA)
      if (dir === undefined) return { ok: false, detail: `找不到 ${wsA} 的记忆目录` }
      const probe = 'H15 外部写入探针：新会话第一步的快照必须带上它'
      writeFileSync(join(dir, 'h15-external-probe.md'), `---\nname: h15-external-probe\ntype: preference\n---\n\n${probe}\n`)
      const handle = await agents.create({ sessionId: `h15-${Math.random().toString(36).slice(2, 8)}`, meta: { cwd: wsA } })
      try {
        const { agent } = handle
        const session = agent.session
        const bus = ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
        const preStep = (step: number, messages: unknown[]) => bus.waterfall('agent/pre-step', {
          agent, messages, turn: 1, step, signal: new AbortController().signal,
        }, async () => ({ kind: 'enter', messages })) as Promise<DecisionLike>
        const said = createUserMessage({ content: [{ type: 'text', text: 'H15 用户消息' }], source: { kind: 'user' } })
        // 照宿主的顺序先开轮、开步：系统提示词记在步外面，这份日志落盘后宿主读不回来，会话索引就一直建不完
        session.append('turn/start', { turn: 1 })
        const first = await preStep(1, [said])
        const snapshot = first.messages?.find(m => m.source.kind === 'plastic-memory')
        const hasProbe = snapshot?.content.some(b => b.text?.includes(probe)) ?? false
        session.append('step/start', { turn: 1, step: 1 })
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('H15 系统提示词') }, { surfaceOp: 'append' })
        for (const m of first.messages ?? []) session.append('user/message', m, { surfaceOp: 'append' })
        const order = session.deriveMessages().map(m => m.source.kind)
        await preStep(2, [])
        const snapshots = session.deriveMessages().filter(m => m.source.kind === 'plastic-memory').length
        return {
          ok: first.kind === 'enter' && hasProbe && order[0] === 'system-prompt' && order[1] === 'plastic-memory' && snapshots === 1,
          detail: `decision=${first.kind} hasProbe=${hasProbe} order=${order.join(',')} snapshotsAfterStep2=${snapshots}`,
        }
      } finally {
        await handle.dispose()
      }
    })

    // 真宿主发送点：先冻结、再接收别的会话的改动，随后空发送点不重复通知。
    await attempt('H37-CHANGE-NOTICE', async () => {
      const agents = ctx.get('agents') as Agents | undefined
      if (!agents) return { ok: false, detail: 'agents service unavailable' }
      const ws = mkWs('h37')
      const otherExec = mkExec(ws)
      const created = await call('memory_save', { action: 'create', ...MEMORY_BASE, type: 'preference', name: 'h37-preference', summary: '通知探针', content: '输出使用中文' }, otherExec) as { kind: string; record?: { id: string } }
      if (created.kind !== 'saved' || created.record === undefined) return { ok: false, detail: `create=${created.kind}` }
      const id = created.record.id
      const handle = await agents.create({ sessionId: `h37-${Math.random().toString(36).slice(2, 8)}`, meta: { cwd: ws } })
      try {
        const { agent } = handle
        const session = agent.session
        const bus = ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
        const preStep = (step: number, messages: unknown[]) => bus.waterfall('agent/pre-step', {
          agent, messages, turn: 1, step, signal: new AbortController().signal,
        }, async () => ({ kind: 'enter', messages })) as Promise<DecisionLike>
        const said = createUserMessage({ content: [{ type: 'text', text: '开始' }], source: { kind: 'user' } })
        // 先开轮、开步，原因同 H15
        session.append('turn/start', { turn: 1 })
        const first = await preStep(1, [said])
        const sourceOf = (message: { source: unknown }) => message.source as { kind: string; form?: string; notice?: string }
        const snapshot = first.messages?.find(m => sourceOf(m).kind === 'plastic-memory' && sourceOf(m).form === 'snapshot')
        const hasMemory = snapshot?.content.some(b => b.text?.includes(id)) ?? false
        session.append('step/start', { turn: 1, step: 1 })
        session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('通知检查') }, { surfaceOp: 'append' })
        for (const message of first.messages ?? []) session.append('user/message', message, { surfaceOp: 'append' })
        const changed = await call('memory_save', { action: 'update', ...MEMORY_BASE, type: 'preference', id, change: 'refine', name: 'h37-preference', summary: '新的通知摘要', content: '输出使用中文' }, otherExec) as { kind: string; record?: { id: string } }
        const followUp = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
        const second = await preStep(2, [followUp])
        const notice = second.messages?.[0]
        const hasNotice = notice !== undefined && sourceOf(notice).kind === 'plastic-memory' && sourceOf(notice).form === 'notice' && sourceOf(notice).notice === 'change' && notice.content.some(b => b.text?.includes(id))
        const isOrdered = second.messages?.length === 2 && second.messages[1] === followUp
        for (const message of second.messages ?? []) session.append('user/message', message, { surfaceOp: 'append' })
        const snapshots = session.deriveMessages().filter(m => sourceOf(m).kind === 'plastic-memory' && sourceOf(m).form === 'snapshot').length
        await preStep(3, [])
        const notices = session.deriveMessages().filter(m => sourceOf(m).kind === 'plastic-memory' && sourceOf(m).form === 'notice' && sourceOf(m).notice === 'change').length
        return {
          ok: first.kind === 'enter' && hasMemory && changed.kind === 'updated' && second.kind === 'enter' && hasNotice && isOrdered && snapshots === 1 && notices === 1,
          detail: `hasMemory=${hasMemory} changed=${changed.kind} hasNotice=${hasNotice} ordered=${isOrdered} snapshots=${snapshots} notices=${notices}`,
        }
      } finally {
        await handle.dispose()
      }
    })

    // H16 宿主 grep 工具搜记忆根目录：.archive/ 是隐藏目录，宿主 grep 基于 ripgrep 且不传 --hidden，所以顶层文件命中、
    // 归档文件不命中——归档不可见靠的是宿主 grep 工具不搜隐藏目录，这里在真机复核。grep 工具不在 ctx.tools 里则 SKIPPED。
    await attempt('H16-GREP-SKIPS-ARCHIVE', async () => {
      if (tools.get('grep') === undefined) return { ok: true, skipped: true, detail: 'SKIPPED: 宿主没有注册 grep 工具' }
      const dir = readdirSync(memoriesRoot).map(d => join(memoriesRoot, d))
        .find(d => existsSync(join(d, '.workspace')) && readFileSync(join(d, '.workspace'), 'utf8').trim() === wsA)
      if (dir === undefined) return { ok: false, detail: `找不到 ${wsA} 的记忆目录` }
      const token = `H16GREPPROBE${Math.random().toString(36).slice(2, 8)}`
      writeFileSync(join(dir, 'h16-top.md'), `---\nname: h16-top\ntype: knowledge\n---\n\n${token} 顶层\n`)
      mkdirSync(join(dir, '.archive'), { recursive: true })
      writeFileSync(join(dir, '.archive', 'h16-archived.md'), `---\nname: h16-archived\ntype: knowledge\nstatus: deleted\ndeletedAt: ${new Date().toISOString()}\n---\n\n${token} 归档\n`)
      // 不带 agent：宿主 grep 对带 agent 的 exec 会经 workingDirectory.ensure 取真 Agent 的 fiber（合成 exec 没有），
      // 无 agent 时按 process.cwd() 起搜；这里搜的是绝对路径，工作目录不影响结果
      const r = await call('grep', { pattern: token, path: memoriesRoot }, { signal: new AbortController().signal } as unknown as Exec) as { matches?: Array<{ path: string; line: string }> }
      const paths = (r.matches ?? []).map(m => m.path)
      const topHit = paths.some(p => p.endsWith('h16-top.md'))
      const archiveHit = paths.some(p => p.includes('.archive'))
      return { ok: topHit && !archiveHit, detail: `topHit=${topHit} archiveHit=${archiveHit} matches=${JSON.stringify(paths)}` }
    })

    // H19 真子会话写入待确认记忆：宿主真 Session 带委派 header（delegationDepth 1、parentSession 指向父会话，宿主 childSessionMeta
    // 写的同两项），不经 subagents 服务派发。子会话先落一轮里的一条宿主 tool/result（agent-loop 同款 createToolResultMessage），再存一条：
    // 文件带 delegation、根会话经宿主 sessionQuery 解析到父会话 → 父会话检索时排在主档之后、带待确认标注 → 子会话溯源自己的记录读到
    // 工具结果原文、溯源父会话的记录照常给出 → 接受前新会话第一步的快照不带它，父会话 accept-subagent 后带。
    // 另起一轮：委派任务（宿主也标成 user，会话自己的第一条）里填用户明说被拒；用户再发一条消息，同样的保存就通过，不用接受就进快照。
    await attempt('H19-SUBAGENT-PENDING-LIFECYCLE', async () => {
      const agents = ctx.get('agents') as Agents | undefined
      if (!agents) return { ok: false, detail: 'agents service unavailable' }
      const ws = mkWs('h19')
      const parent = createSession({ cwd: ws })
      const child = createSession({ cwd: ws, delegationDepth: 1, parentSession: parent.header.id })
      const execOf = (session: SessionLike): Exec => ({ agent: { session, options: {} }, signal: new AbortController().signal })
      /** 新会话第一步的快照消息正文（同 H15 的走法），用完销毁。 */
      const firstStepSnapshot = async (): Promise<string> => {
        const handle = await agents.create({ sessionId: `h19-${Math.random().toString(36).slice(2, 8)}`, meta: { cwd: ws } })
        try {
          const bus = ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }
          const said = createUserMessage({ content: [{ type: 'text', text: 'H19 用户消息' }], source: { kind: 'user' } })
          const decision = await bus.waterfall('agent/pre-step', { agent: handle.agent, messages: [said], turn: 1, step: 1, signal: new AbortController().signal },
            async () => ({ kind: 'enter', messages: [said] })) as DecisionLike
          return (decision.messages ?? []).filter(m => m.source.kind === 'plastic-memory').flatMap(m => m.content.map(b => b.text ?? '')).join('\n')
        } finally {
          await handle.dispose()
        }
      }

      const token = `H19PROBE${Math.random().toString(36).slice(2, 8)}`
      const observed = `H19 工具结果：${token} 在 main 上跑 pnpm test 会挂`
      child.append('turn/start', { turn: 1 })
      child.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({ callId: 'h19-call' as never, content: [{ type: 'text', text: observed }], isError: false }) }, { surfaceOp: 'append' })
      type Saved = { kind: string; record?: { id: string; delegation?: { sessionId: string; depth: number; parentSessionId: string; rootSessionId?: string } } }
      const saved = await call('memory_save', { action: 'create', name: 'h19-child', summary: '子会话观察', content: `子会话看到 ${token}「主干测试会挂」`, type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed', tags: [] }, execOf(child)) as Saved
      if (saved.kind !== 'saved' || !saved.record) return { ok: false, detail: `child save kind=${saved.kind}` }
      const id = saved.record.id
      const file = readMemoryFile(id) ?? ''
      const block = /^delegation:\n((?: {2}.*\n)+)/m.exec(file)?.[1] ?? ''
      const fileOk = block.includes(`sessionId: ${child.header.id}`) && block.includes('depth: 1') && block.includes(`parentSessionId: ${parent.header.id}`)
        && block.includes(`rootSessionId: ${parent.header.id}`) && !block.includes('reviewed')

      // 主会话这一轮由用户本人开启，主档按用户明说写
      parent.append('turn/start', { turn: 1 })
      parent.append('user/message', createUserMessage({ content: [{ type: 'text', text: `记下 ${token}` }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      const settled = await call('memory_save', { action: 'create', name: 'h19-main', summary: '主会话记下', content: `主会话记下 ${token}「主档」`, ...MEMORY_BASE }, execOf(parent)) as Saved
      const searched = await call('memory_search', { query: token }, execOf(parent)) as { hits?: Array<{ id: string; sourceNote: string }> }
      const order = (searched.hits ?? []).map(h => h.id)
      const pendingHit = (searched.hits ?? []).find(h => h.id === id)
      const searchOk = order.length === 2 && order[0] === settled.record?.id && order[1] === id && (pendingHit?.sourceNote ?? '').includes('子 agent 写入，未确认')

      // 子会话的观察在工具结果里，要带上工具调用和结果才看得到
      const own = await call('memory_source', { memoryId: id, include: 'all' }, execOf(child)) as { kind: string; lines?: string[] }
      const ownOk = own.kind === 'ok' && (own.lines ?? []).some(l => l.includes(observed) && l.includes('tool:'))
      const other = await call('memory_source', { memoryId: settled.record?.id }, execOf(child)) as { kind: string; code?: string; lines?: string[] }
      const otherOk = other.kind === 'ok' && (other.lines ?? []).some(l => l.includes(`记下 ${token}`))

      const beforeAccept = await firstStepSnapshot()
      const accepted = await call('memory_confirm', { action: 'accept-subagent', memoryId: id }, execOf(parent)) as { kind: string }
      const reviewedOnDisk = /^delegation:\n(?: {2}.*\n)*? {2}reviewed:\n {4}by: main\n/m.test(readMemoryFile(id) ?? '')
      const afterAccept = await firstStepSnapshot()
      const injectOk = !beforeAccept.includes(id) && afterAccept.includes(id)

      // 委派任务按宿主现在的样子造：来源是 agent-message；用户只说一句就要能存
      const sayInChild = (text: string, source: { kind: string; [field: string]: unknown }) =>
        child.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: source as Parameters<typeof createUserMessage>[0]['source'] }), { surfaceOp: 'append' })
      const saveStated = () => call('memory_save', { action: 'create', name: 'h19-stated', summary: '发版安排', content: `${token} 每周三发版「用户明说」`, type: 'project', scope: 'workspace', sourceMode: 'user-explicit', tags: [] }, execOf(child)) as Promise<Saved & { code?: string }>
      child.append('turn/start', { turn: 2 })
      sayInChild(`用户说每周三发版，记一下 ${token}`, { kind: 'agent-message', form: 'relay', senderSessionId: parent.header.id })
      const relayed = await saveStated()
      sayInChild('对，每周三发版', { kind: 'user' })
      const stated = await saveStated()
      const statedId = stated.record?.id ?? '(没存成)'
      const statedOk = relayed.kind === 'rejected' && relayed.code === 'subagent-restricted' && stated.kind === 'saved' && (await firstStepSnapshot()).includes(statedId)
      return {
        ok: fileOk && searchOk && ownOk && otherOk && accepted.kind === 'accepted' && reviewedOnDisk && injectOk && statedOk,
        detail: `file.delegation=${JSON.stringify(block.trim())} fileOk=${fileOk} | search order=${JSON.stringify(order)} pendingNote=${pendingHit?.sourceNote} | `
          + `source own=${own.kind} hasToolResult=${ownOk} other=${other.kind}/${other.code} | accept=${accepted.kind} reviewedOnDisk=${reviewedOnDisk} | `
          + `injected before=${beforeAccept.includes(id)} after=${afterAccept.includes(id)} | relayed=${relayed.kind}/${relayed.code} stated=${stated.kind} statedOk=${statedOk}`,
      }
    })

    // H38 成组接受：真子会话存三条待确认记忆（前两条几乎一样），父会话带 memoryIds（含一个重复 id）一次接受。
    // 结果过宿主无损 JSON；分组和逐条结果是结构化字段：三条都接受、各出现一次、前两条在同一组里成对标为近重复；
    // 文件里都记着 reviewed by main；memoryId 和 memoryIds 同时传回 invalid-args；子会话带 memoryIds 回 subagent-readonly。
    await attempt('H38-SUBAGENT-GROUP-ACCEPT', async () => {
      const ws = mkWs('h38')
      const parent = createSession({ cwd: ws })
      const child = createSession({ cwd: ws, delegationDepth: 1, parentSession: parent.header.id })
      const execOf = (session: SessionLike): Exec => ({ agent: { session, options: {} }, signal: new AbortController().signal })
      const token = `H38PROBE${Math.random().toString(36).slice(2, 8)}`
      child.append('turn/start', { turn: 1 })
      type Saved = { kind: string; record?: { id: string } }
      const childSave = (name: string, content: string) => call('memory_save', {
        action: 'create', name, summary: `${token} 子会话观察`, content, type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed', tags: [],
      }, execOf(child)) as Promise<Saved>
      const saved = [
        await childSave('h38-a', `子会话看到 ${token} 的部署脚本先发金丝雀主机再发整批机器`),
        await childSave('h38-b', `子会话看到 ${token} 的部署脚本先发金丝雀主机再发整批机器了`),
        await childSave('h38-c', `子会话看到 ${token} 的测试夹具放在用例旁边`),
      ]
      const ids = saved.map(x => x.record?.id ?? '')
      if (saved.some(x => x.kind !== 'saved' || x.record === undefined)) return { ok: false, detail: `child saves: ${saved.map(x => x.kind).join(',')}` }

      type Item = { memoryId: string; outcome: { kind: string } }
      type Grouped = { kind: string; grouping?: string; acceptedIds?: string[]; ungrouped?: unknown[]; groups?: Array<{ key: string; kind: string; items: Item[]; nearDuplicatePairs: string[][] }>; message?: string }
      const raw = await call('memory_confirm', { action: 'accept-subagent', memoryIds: [...ids, ids[0]] }, execOf(parent))
      const lossless = snapshotJsonValue(raw) !== undefined
      const out = raw as Grouped
      const items = (out.groups ?? []).flatMap(g => g.items)
      const groupOf = (id: string) => (out.groups ?? []).find(g => g.items.some(i => i.memoryId === id))
      const shapeOk = out.kind === 'group-accepted' && (out.grouping === 'topics' || out.grouping === 'unreadable')
        && JSON.stringify(out.acceptedIds) === JSON.stringify(ids) && (out.ungrouped ?? []).length === 0
        && JSON.stringify(items.map(i => i.memoryId).sort()) === JSON.stringify([...ids].sort()) && items.every(i => i.outcome.kind === 'accepted')
        && new Set((out.groups ?? []).map(g => g.key)).size === (out.groups ?? []).length && typeof out.message === 'string'
      const pairOk = groupOf(ids[0]!) !== undefined && groupOf(ids[0]!) === groupOf(ids[1]!)
        && JSON.stringify(groupOf(ids[0]!)!.nearDuplicatePairs) === JSON.stringify([[ids[0], ids[1]]])
      const reviewedOnDisk = ids.every(id => /^delegation:\n(?: {2}.*\n)*? {2}reviewed:\n {4}by: main\n/m.test(readMemoryFile(id) ?? ''))
      const both = await call('memory_confirm', { action: 'accept-subagent', memoryId: ids[2], memoryIds: [ids[2]] }, execOf(parent)) as { kind: string; code?: string }
      const fromChild = await call('memory_confirm', { action: 'accept-subagent', memoryIds: [ids[2]] }, execOf(child)) as { kind: string; code?: string }
      const gateOk = both.kind === 'error' && both.code === 'invalid-args' && fromChild.kind === 'rejected' && fromChild.code === 'subagent-readonly'
      return {
        ok: lossless && shapeOk && pairOk && reviewedOnDisk && gateOk,
        detail: `lossless=${lossless} shape=${shapeOk} pair=${pairOk} reviewedOnDisk=${reviewedOnDisk} | kind=${out.kind} grouping=${out.grouping} accepted=${JSON.stringify(out.acceptedIds)} `
          + `groups=${JSON.stringify((out.groups ?? []).map(g => [g.kind, g.items.map(i => i.memoryId), g.nearDuplicatePairs]))} | both=${both.kind}/${both.code} child=${fromChild.kind}/${fromChild.code}`,
      }
    })

    // 无 key 档的宿主服务契约：命令服务或计时服务变了，这两项先红，不必等第三趟自动体检
    await attempt('COMMANDS-GUI-CONTRACT', async () => {
      const ws = mkWs('commands-gui-contract')
      // 界面的解码同一套：结果正文是 JSON，过 GUI 契约的 memoryCommandResultSchema
      const decode = async (line: string) => {
        const r = await runMemoryCommand(ws, line)
        if (typeof r === 'string') return { error: r }
        let json: unknown
        try { json = JSON.parse(r.text ?? '') } catch { return { error: `${r.kind}: 正文不是 JSON: ${r.text}` } }
        const parsed = memoryCommandResultSchema.safeParse(json)
        return parsed.success ? { result: parsed.data } : { error: `不合 GUI 契约: ${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}` }
      }
      const info = await decode('/memory info')
      const resolve = await decode(`/memory resolve ${JSON.stringify({ decisionId: 'pd_host_contract_missing', verdict: 'keep-left' })}`)
      const isInfoOk = info.result?.ok === true && info.result.cmd === 'info' && info.result.info !== undefined
      const isNotFound = info.result !== undefined && resolve.result?.ok === false && resolve.result.code === 'not-found'
      return {
        ok: isInfoOk && isNotFound,
        detail: `info: ${info.error ?? `ok=${info.result?.ok} views=${Object.keys((info.result?.ok === true && info.result.info?.views) || {}).join(',')}`}`
          + ` | resolve(不存在的条目): ${resolve.error ?? (resolve.result?.ok === false ? `code=${resolve.result.code}` : 'ok=true')}`,
      }
    })
    // 调度器启动时在宿主计时服务登记第一次检查（之后换成周期检查），插件卸载时宿主替它停掉；不调模型。
    // 宿主计时服务把定时器登记成调用方 fiber 上的 effect，标签 ctx.timeout() / ctx.interval()，经诊断接口读出来
    await attempt('SCHEDULER-TIMER', async () => {
      const registry = (ctx as unknown as { registry: Registry }).registry
      const timers: Record<string, number[]> = { timer: [], 'std:timer': [] }
      const count = (effects: EffectMeta[]): number => effects.reduce((n, effect) =>
        n + Number(effect.label === 'ctx.timeout()' || effect.label === 'ctx.interval()') + count(effect.children), 0)
      for (const runtime of registry.values()) {
        for (const fiber of runtime.fibers) {
          if (fiber.name !== 'dsh-plastic-memory') continue
          for (const name of ['timer', 'std:timer'] as const) {
            if (name in fiber.inject) timers[name].push(count(fiber.getEffects()))
          }
        }
      }
      const counts = Object.values(timers)
      const ok = counts.every(list => list.length === 1) && counts.filter(([n]) => n > 0).length === 1
      return { ok, detail: JSON.stringify(timers) }
    })

    // —— 宿主接口探针（H22–H30）：直接读宿主接口，不经插件工具；结论写在本地报告里，这里只锁住探针依赖的形状和行为 ——
    let cold: Handoff['cold']
    let archivedSessionId: string | undefined
    const sq = ctx.get('sessionQuery') as SessionQueryShape | undefined
    const agentFactory = ctx.get('agents') as Agents | undefined
    const store = sessions as unknown as SessionStoreExtra
    const rand = () => Math.random().toString(36).slice(2, 8)
    const userMessage = (text: string, source: unknown = { kind: 'user' }) => createUserMessage({ content: [{ type: 'text', text }], source: source as never })
    const preStepOf = (agent: unknown, turn: number, step: number, messages: unknown[]) =>
      (ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<unknown> }).waterfall('agent/pre-step', {
        agent, messages, turn, step, signal: new AbortController().signal,
      }, async () => ({ kind: 'enter', messages })) as Promise<DecisionLike>
    const pluginTextOf = (decision: DecisionLike) => (decision.messages ?? []).filter(m => m.source.kind === 'plastic-memory').flatMap(m => m.content.map(b => b.text ?? '')).join('\n')

    // H22 会话查询：按工作目录列会话、按父会话列子会话、父子追溯、标题、事件时间、按序号范围 / 类型 / 时间过滤（只覆盖带文本的事件）；
    // 读窗口上限 50（翻页靠序号范围自己分段），全文搜索默认关着（base 包 openAt: never）。
    let probeParent: SessionLike | undefined
    await attempt('H22-SESSION-QUERY', async () => {
      if (!sq) return { ok: false, detail: '宿主缺 sessionQuery 服务' }
      const ws = mkWs('probe')
      const parent = createSession({ cwd: ws })
      probeParent = parent
      parent.append('turn/start', { turn: 1 })
      parent.append('user/message', userMessage('H22 用户本人发的消息 dialoguereferenceprobe'), { surfaceOp: 'append' })
      parent.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      parent.append('turn/start', { turn: 2 })
      parent.append('user/message', userMessage('H22 定时任务发的消息', { kind: 'schedule' }), { surfaceOp: 'append' })
      parent.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
      const child = createSession({ cwd: ws, delegationDepth: 1, parentSession: parent.header.id })
      let titleNote = ''
      try {
        (ctx.get('sessionTitle') as { rename(session: unknown, title: string): unknown } | undefined)?.rename(parent, 'H22 标题')
      } catch (e) { titleNote = ` renameThrew=${errorCode(e)}` }
      const pid = parent.header.id
      const byCwd = (await sq.filterSessions([{ kind: 'cwd', values: [ws] }])).map(r => r.header.id)
      const byParent = (await sq.filterSessions([{ kind: 'parent', values: [pid] }])).map(r => r.header.id)
      const listed = (await sq.listSessions()).some(r => r.header.id === child.header.id)
      const trace = await sq.traceSession(child.header.id)
      const title = (await sq.readTitle(pid))?.title
      const events = await sq.listEvents(pid)
      const hasTimes = events.length === parent.seq && events.every((e, i) => e.seq === i && Number.isFinite(e.time))
      // filterEvents 只过滤带语义文本的事件文档（turn/start、turn/end 这类结构事件不在里面），全量元数据用 listEvents
      const range = (await sq.filterEvents(pid, [{ kind: 'seq', from: 0, to: 4 }])).map(e => e.seq)
      const typed = (await sq.filterEvents(pid, [{ kind: 'type', values: ['user/message'] }])).map(e => e.seq)
      const timed = await sq.filterEvents(pid, [{ kind: 'time', from: events[0]?.time ?? 0, to: Date.now() }])
      const beforeFirst = await sq.filterEvents(pid, [{ kind: 'time', to: (events[0]?.time ?? 0) - 1 }])
      const windowCode = await sq.readEvent({ sessionId: pid, seq: 0, after: 51 }).then(() => 'accepted', errorCode)
      const searchCode = await sq.searchEvents({ sessionId: pid, query: 'H22' }).then(() => 'search-enabled', errorCode)
      const ok = byCwd.includes(pid) && byCwd.includes(child.header.id) && byParent.length === 1 && byParent[0] === child.header.id && listed
        && trace.ancestors[0]?.header.id === pid && title === 'H22 标题' && hasTimes
        && JSON.stringify(range) === '[1,4]' && JSON.stringify(typed) === '[1,4]' && timed.length === typed.length && beforeFirst.length === 0 && windowCode === 'SESSION_QUERY_INVALID_WINDOW'
      return {
        ok,
        detail: `byCwd=${byCwd.length} byParent=${JSON.stringify(byParent.map(id => id === child.header.id ? 'child' : id))} listSessions=${listed} ancestors=${trace.ancestors.map(a => a.header.id === pid ? 'parent' : a.header.id).join(',')}`
          + ` title=${title}${titleNote} events=${events.length} times=${hasTimes} seqRange=${JSON.stringify(range)} typeUserMessage=${JSON.stringify(typed)} timeRange=${timed.length} beforeFirstEvent=${beforeFirst.length}`
          + ` readEvent(after:51)=${windowCode} searchEvents=${searchCode}`,
      }
    })

    // H34 对话记录库：从宿主真会话的日志建库，再用同一套分词搜中文双字词。H22 的会话里用户本人发的那条要搜得到，
    // 定时任务发的那条不收；库里的文本和发出去的逐字相同。先在临时库核对，再从同项目的另一会话调用已安装插件的检索工具，用中文查到这条原话。
    // 关键词索引建完前可能走宿主搜索。宿主只收落盘的会话，有搜索服务时另开一场落盘的来说、来搜。
    await attempt('H34-DIALOGUE-RECORDS', async () => {
      if (!sq || probeParent?.header.cwd === undefined) return { ok: false, detail: '前提缺失：H22 没建出会话' }
      const pid = probeParent.header.id
      const cwd = probeParent.header.cwd
      const quiet = { info: () => {}, warn: () => {}, error: () => {} }
      const probeRoot = mkdtempSync(join(tmpdir(), 'h34-'))
      const records = new DialogueRecordStore({ path: join(probeRoot, 'dialogue-records.sqlite'), log: quiet })
      const probeHost = createCordisHostSession({ lookup: key => ctx.get(key), logger: quiet, attribution: directoryAsProject })
      const tokenizer = await dialogueTokenizer()
      const catchup = new DialogueCatchup({
        store: records, keywordDir: probeRoot, log: quiet,
        host: probeHost,
        noReview: { isMarkedNoReview: async () => false, sessionIds: async () => new Set<string>() },
        tokenizer: async () => tokenizer,
        workspacesOf: async sessions => sessions.map(s => s.cwd),
        knownWorkspaces: async () => [],
        isEnabled: () => true,
        sessionStore: 'host-contract',
      })
      try {
        const readiness = await catchup.beforeSearch({ sessionId: pid, workspacePath: cwd, isSubagent: false }, 5_000, 0)
        if (readiness.kind !== 'ready') return { ok: false, detail: `readiness=${readiness.kind}` }
        // 再把待建队列推完：建完的前提是宿主列得出会话清单（列不出就一直停在「在建」），同项目的其他会话也经清单收进来
        let built = await catchup.advance(5_000)
        for (let i = 0; i < 5 && built.kind === 'ready' && built.status !== 'ready'; i++) built = await catchup.advance(5_000)
        const builtStatus = built.kind === 'ready' ? built.status : built.kind
        const listed = built.kind === 'ready' ? built.coverage.sessions : 0
        const candidates = (gen: number, ids: readonly string[]) => {
          const status = catchup.keywordStatus(gen, ids)
          if (!status.available) return undefined
          return { ...status, provider: createKeywordCandidates({ store: () => status.store, tokenizer: async () => tokenizer }) }
        }
        const evidence = createDialogueEvidence(records)
        const read = evidence.open()
        const index = candidates(readiness.gen, [pid])
        if (read.status === 'none' || !index || index.builtAt === undefined || index.lagging) return { ok: false, detail: '关键词索引未建全' }
        const lookup = await index.provider.prepare()
        const search = async (query: string) => {
          const found = await lookup({ query, sessionIds: [pid], includeTools: true, evidence: read, currentSessionId: pid, contextFilter: { excludeMessages: undefined, isInContext: () => false } })
          if ('kind' in found) throw new Error('关键词索引不可用')
          return found.messages.filter(message => message.tier !== 'partial')
        }
        const hits = await search('dialoguereferenceprobe')
        const fromSchedule = await search('定时任务')
        const hit = hits.find(h => h.sessionId === pid)
        const hitText = hit === undefined ? undefined : records.segmentsOf(read.gen, hit.sessionId, hit.seq, hit.seq).map(s => s.text).join('')
        const sidecar = new SidecarStore({ root: probeRoot, schemas: { snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema } })
        const memoryStore = new MemoryStore(new FileTable({ root: probeRoot, stats: sidecar.recallStats }), quiet, sidecar.recallStats)
        const noReview = { sessionIds: async () => new Set<string>() }
        // 从同项目的另一会话检索，目标消息不在本次调用的上下文中。
        const searchSession = createSession({ cwd })
        const result = await executeSearch({ query: 'dialoguereferenceprobe', source: 'dialogue' }, { agent: { session: searchSession, options: {} }, signal: new AbortController().signal } as unknown as Parameters<typeof executeSearch>[1], {
          store: memoryStore, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host: probeHost, searchSource: () => 'dialogue',
          dialogue: { candidates, evidence, catchup, host: probeHost, noReview, workspacesOf: async sessions => sessions.map(s => s.cwd), tokenizer: async () => tokenizer, hasBackgroundTimer: () => true },
        })
        const ref = result.dialogueText?.match(/〔引用 ([^〕]+)〕/)?.[1]
        const source = ref === undefined ? undefined : await executeSource({ messageRef: ref }, { workspacePath: cwd, session: { id: pid } }, {
          store: memoryStore, host: probeHost, noReview, workspacesOf: async sessions => sessions.map(s => s.cwd), dialogueEvidence: createDialogueEvidence(records), isDialogueEnabled: () => true,
        })
        const searchInMemory = async () => {
          const installed = await call('memory_search', { query: '用户本人', source: 'dialogue' }, mkExec(cwd)) as { dialogueText?: string; pathNote?: string }
          return { chineseHit: installed.dialogueText?.includes('H22 用户本人发的消息 dialoguereferenceprobe') === true, returned: installed.dialogueText ?? installed.pathNote ?? '' }
        }
        const searchPersisted = async () => {
          const said = 'H34 用户本人发的消息，这场对话落了盘'
          const stage = new DialogueStage(dialogueDeps)
          const speaker = await stage.talk(cwd)
          try {
            await speaker.say(said)
            // 搜到了，而且没有一句「没查全」：索引建完了、每场会话都查成了
            const { isFound, text } = await stage.waitFor(cwd, '用户本人', found => quotedSessions(found.text).includes(speaker.id) && found.text.includes(said)
              && !Object.values(DIALOGUE_INCOMPLETE_NOTES).some(note => found.text.includes(note)))
            return { chineseHit: isFound, returned: text }
          } finally {
            await speaker.close()
          }
        }
        const hasHostSearch = (ctx.get('sessionSearch') as { capabilities(): { enabled: boolean } } | undefined)?.capabilities().enabled === true
        const { chineseHit, returned } = await (hasHostSearch ? searchPersisted : searchInMemory)()
        const expanded = source !== undefined && source.kind === 'ok' && renderSourceResult(source).includes('H22 用户本人发的消息 dialoguereferenceprobe')
        return {
          ok: hitText === 'H22 用户本人发的消息 dialoguereferenceprobe' && hit?.speaker === 'user' && fromSchedule.length === 0 && readiness.isCaughtUp && builtStatus === 'ready' && expanded && chineseHit,
          detail: `status=${builtStatus} sessions=${listed} caughtUp=${readiness.isCaughtUp} hit=${JSON.stringify(hitText)} speaker=${hit?.speaker} scheduleHits=${fromSchedule.length} degraded=${tokenizer.degraded} referenceExpanded=${expanded} hostSearch=${hasHostSearch} chineseHit=${chineseHit}${chineseHit ? '' : ` returned=${clip(returned)}`}`,
        }
      } finally {
        catchup.stop()
      }
    })

    // H36 原话检索的连续调用上限：装好的插件经真 ctx.tools 搜原话，清零靠宿主真会话的事件经插件的 session/event 监听送到。
    // 三种调用形态各一个新会话（mkExec 先落一条 turn/start）：连续、并行、和别的工具交错。
    const capLimit = dialogueNote('dialogue-search-limit')
    const capSearch = async (exec: Exec): Promise<boolean> =>
      JSON.stringify(await call('memory_search', { query: 'h36capprobe', source: 'dialogue' }, exec)).includes(capLimit)
    const capToolCall = (exec: Exec, name: string) => (exec.agent.session as SessionLike)
      .append('tool/call', { turn: 1, step: 1, callId: `h36-${name}-${rand()}`, name, arguments: '{}' })
    await attempt('H36-CALL-CAP-SERIAL', async () => {
      const exec = mkExec(mkWs('h36-serial'))
      const limited: boolean[] = []
      for (let i = 0; i < 8; i++) limited.push(await capSearch(exec))
      return { ok: JSON.stringify(limited) === JSON.stringify([false, false, false, false, false, false, true, true]), detail: `第几次用完=${JSON.stringify(limited)}` }
    })
    await attempt('H36b-CALL-CAP-PARALLEL', async () => {
      const exec = mkExec(mkWs('h36-parallel'))
      const limited = await Promise.all([0, 1, 2, 3, 4, 5, 6].map(() => capSearch(exec)))
      return { ok: JSON.stringify(limited) === JSON.stringify([false, false, false, false, false, false, true]), detail: `并行七次用完=${JSON.stringify(limited)}` }
    })
    await attempt('H36c-CALL-CAP-INTERLEAVED', async () => {
      const exec = mkExec(mkWs('h36-interleaved'))
      const steps: string[] = []
      const search = async (label: string) => { steps.push(`${label}:${await capSearch(exec) ? '用完' : '拿到'}`) }
      for (let i = 0; i < 6; i++) await search('连续')
      capToolCall(exec, 'memory_source')
      await search('memory_source 之后')
      capToolCall(exec, 'bash')
      for (let i = 0; i < 6; i++) await search('bash 之后')
      await search('bash 之后第七次')
      ;(exec.agent.session as SessionLike).append('turn/start', { turn: 2 })
      await search('新一轮')
      const expected = [...Array<string>(6).fill('连续:拿到'), 'memory_source 之后:用完', ...Array<string>(6).fill('bash 之后:拿到'), 'bash 之后第七次:用完', '新一轮:拿到']
      return { ok: JSON.stringify(steps) === JSON.stringify(expected), detail: steps.join(' → ') }
    })

    // H23 当轮起点用户消息的来源标记：宿主把 user 消息的 source 原样落进日志，sessionQuery 读回的事件带着它；
    // 用户本人是 { kind: 'user' }（界面发的另带 rpcId），定时任务是 { kind: 'schedule' }。过滤用的事件文档不带来源，要读事件本体。
    await attempt('H23-TURN-SOURCE-KIND', async () => {
      if (!sq || probeParent === undefined) return { ok: false, detail: '前提缺失：H22 没建出会话' }
      const pid = probeParent.header.id
      const docs = await sq.filterEvents(pid, [{ kind: 'type', values: ['user/message'] }])
      const kinds: string[] = []
      for (const d of docs) kinds.push(sourceKindOf((await sq.readEvent({ sessionId: pid, seq: d.seq })).target.data) ?? '（无）')
      const docHasSource = docs.some(d => 'source' in (d as object))
      return { ok: JSON.stringify(kinds) === '["user","schedule"]' && !docHasSource, detail: `turnOpenerKinds=${JSON.stringify(kinds)} filterDocCarriesSource=${docHasSource}` }
    })

    // H24 空闲信号：宿主没有「工作目录空闲」事件；本进程内能拿到的是 agents.list() 每个 agent 的 status（idle / running）、
    // agent/status 事件，以及归档前问「这个会话还有什么在跑」的 workspace/session-activity。这里锁住空闲一侧（空闲 agent 的活动为空）；
    // 跑着时 status、agent/status 和 session-activity 回 { kind: 'turn' } 在 H30 里验。
    await attempt('H24-IDLE-SIGNALS', async () => {
      if (!agentFactory) return { ok: false, detail: '宿主缺 agents 服务' }
      const ws = mkWs('probe-idle')
      const handle = await agentFactory.create({ sessionId: `probe-idle-${rand()}`, meta: { cwd: ws } })
      try {
        const listed = agentFactory.list().some(a => a.id === handle.agent.id)
        const activity = await (ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<readonly { kind: string }[]> })
          .waterfall('workspace/session-activity', { sessionId: handle.agent.id }, () => Promise.resolve([]))
        return { ok: listed && handle.agent.status === 'idle' && Array.isArray(activity) && activity.length === 0, detail: `listed=${listed} status=${handle.agent.status} sessionActivity=${JSON.stringify(activity)}` }
      } finally {
        await handle.dispose()
      }
    })

    // H25 指令文件的修改时间：宿主导出 discoverBaselineInstructionFiles，给出每个指令文件的绝对路径（宿主接口本身不带修改时间），
    // 插件对路径 stat 拿 mtime。这里把 AGENTS.md 的 mtime 设成固定值，比对读回的。
    await attempt('H25-INSTRUCTION-MTIME', async () => {
      const ws = mkWs('probe-instructions')
      mkdirSync(join(ws, '.git'), { recursive: true })
      const path = join(ws, 'AGENTS.md')
      writeFileSync(path, '探针 指令文件\n')
      const fixed = new Date('2026-01-02T03:04:05Z')
      utimesSync(path, fixed, fixed)
      const mod = await import('@deepseek-ai/dsh-agent-instructions') as { discoverBaselineInstructionFiles?: (options: { cwd: string; maxBytes: number }) => Promise<Array<{ absolutePath: string; displayPath: string }>> }
      if (typeof mod.discoverBaselineInstructionFiles !== 'function') return { ok: false, detail: '宿主指令文件包没有导出 discoverBaselineInstructionFiles' }
      const files = await mod.discoverBaselineInstructionFiles({ cwd: ws, maxBytes: INSTRUCTION_MAX_BYTES })
      const own = files.find(f => realpathSync(f.absolutePath) === realpathSync(path))
      const mtimeMs = own === undefined ? undefined : statSync(own.absolutePath).mtimeMs
      const { createInstructionReader } = await import('../../src/governance/instructions.ts')
      const { splitRules } = await import('../../src/governance/instruction-rules.ts')
      const read = await createInstructionReader(() => import('@deepseek-ai/dsh-agent-instructions'))({ kind: 'workspace', workspacePath: ws })
      const source = read.kind === 'found' ? read.files.find(f => realpathSync(f.path) === realpathSync(path)) : undefined
      const expected = splitRules('探针 指令文件\n')
      const rulesMatch = source?.read === 'ok' && JSON.stringify(source.rules) === JSON.stringify(expected)
        && read.kind === 'found' && read.prompt.targets.some(t => t.source === source && t.rule.ruleId === expected[0]?.ruleId)
      const sources = read.kind === 'found' ? read.files.map(file => ({ file: file.file, read: file.read, rules: file.rules.length, sent: read.prompt.targets.filter(t => t.source === file).length })) : []
      return { ok: own !== undefined && mtimeMs === fixed.getTime() && rulesMatch, detail: `files=${JSON.stringify(files.map(f => f.displayPath))} sources=${JSON.stringify(sources)} mtime=${mtimeMs === undefined ? '（没找到）' : new Date(mtimeMs).toISOString()}` }
    })

    // H26 会话存档状态：workspaceRegistry.archivedSessionIds 可读；存档、取消存档后跟着变（存档写在 DSH_HOME 的 storages 里，各进程共用）。
    await attempt('H26-ARCHIVE-STATE', async () => {
      const registry = ctx.get('workspaceRegistry') as WorkspaceArchive | undefined
      if (!registry) return { ok: false, detail: '宿主缺 workspaceRegistry 服务' }
      const session = createSession({ cwd: mkWs('probe-archive') })
      const id = session.header.id
      const before = registry.archivedSessionIds.includes(id)
      await registry.archiveSession(id)
      const archived = registry.archivedSessionIds.includes(id)
      await registry.unarchiveSession(id)
      const after = registry.archivedSessionIds.includes(id)
      // 另存档一个不取消的会话交给第二趟：重启后的宿主进程读回的存档状态里还有它（H26b）
      const kept = createSession({ cwd: mkWs('probe-archive-kept') }).header.id
      await registry.archiveSession(kept)
      if (registry.archivedSessionIds.includes(kept)) archivedSessionId = kept
      return {
        ok: Array.isArray(registry.archivedSessionIds) && !before && archived && !after && archivedSessionId === kept,
        detail: `before=${before} afterArchive=${archived} afterUnarchive=${after} keptForRestart=${archivedSessionId === kept}`,
      }
    })

    // 未结束的日志必须先卸下，再从持久化日志冷读，才能检验宿主补出的收尾。
    for (const isStarted of [false, true]) {
      await attempt(isStarted ? 'INTERRUPTED-STARTED-TOOL' : 'INTERRUPTED-UNSTARTED-TOOL', async () => {
        if (!sq || !agentFactory) return { ok: false, detail: '缺少会话查询或创建服务' }
        const id = `interrupted-${rand()}`
        const handle = await agentFactory.create({ sessionId: id, meta: { cwd: mkWs('interrupted') } })
        const session = handle.agent.session
        let lastSeq: number
        let flushed: boolean
        try {
          session.append('turn/start', { turn: 1 })
          session.append('step/start', { turn: 1, step: 1 })
          const message = createAssistantMessage({
            source: { provider: 'contract', model: 'contract' },
            content: [{ type: 'tool-call', id: 'pending-call' as never, name: 'read', arguments: '{}' }],
          })
          session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
          if (isStarted) session.append('tool/call', { turn: 1, step: 1, callId: 'pending-call', name: 'read', arguments: '{}' })
          lastSeq = session.seq - 1
          flushed = await store.flush(session)
        } finally {
          await handle.dispose()
        }
        const isDetached = store.get(id) === undefined && agentFactory.get(id) === undefined
        const events = (await sq.readSession(id)).events
        const tail = events.filter(e => e.seq > lastSeq)
        const tool = tail[0]?.data as { message?: { isError?: boolean }; error?: { code?: string } } | undefined
        const end = tail[2]?.data as { reason?: { kind?: string } } | undefined
        const expectedCode = isStarted ? 'TOOL_OUTCOME_UNKNOWN' : 'TOOL_NOT_STARTED'
        const lastTime = events.find(e => e.seq === lastSeq)?.time
        const isShapeValid = tail.map(e => e.type).join(',') === 'tool/result,step/end,turn/end'
          && tool?.message?.isError === true && tool.error?.code === expectedCode && end?.reason?.kind === 'interrupted'
          && tail.every((e, i) => e.seq === lastSeq + i + 1 && e.time === lastTime)
        return { ok: flushed && isDetached && isShapeValid, detail: `flushed=${flushed} detached=${isDetached} tail=${tail.map(e => e.type).join(',')} code=${tool?.error?.code} reason=${end?.reason?.kind}` }
      })
    }

    // H28 会话没打开时读事件：经 agents.create 建会话、写一轮、刷盘、卸下；不在 sessions 里之后，sessionQuery 从落盘日志读回
    // 记录（live=false、persisted=true）、事件和来源。卸下的会话交接给第二趟（H27：另一个进程写下的会话）。
    await attempt('H28-COLD-SESSION-READ', async () => {
      if (!sq || !agentFactory) return { ok: false, detail: `前提缺失 sessionQuery=${!!sq} agents=${!!agentFactory}` }
      const ws = mkWs('probe-cold')
      const id = `probe-cold-${rand()}`
      const handle = await agentFactory.create({ sessionId: id, meta: { cwd: ws } })
      const session = handle.agent.session
      session.append('turn/start', { turn: 1 })
      session.append('user/message', userMessage('探针 冷读：会话卸下后还要读得到'), { surfaceOp: 'append' })
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      const flushed = await store.flush(session)
      await handle.dispose()
      const isDetached = store.get(id) === undefined && agentFactory.get(id) === undefined
      const record = (await sq.filterSessions([{ kind: 'id', values: [id] }]))[0]
      const events = await sq.listEvents(id)
      const userSeq = events.find(e => e.type === 'user/message')?.seq
      const kind = userSeq === undefined ? undefined : sourceKindOf((await sq.readEvent({ sessionId: id, seq: userSeq })).target.data)
      // 读事件不会把会话重新打开
      const stillDetached = store.get(id) === undefined && agentFactory.get(id) === undefined
      const lastEventTime = events.at(-1)?.time
      if (lastEventTime !== undefined) cold = { sessionId: id, workspacePath: ws, eventCount: events.length, lastEventTime }
      return {
        ok: flushed && isDetached && stillDetached && record !== undefined && !record.live && record.persisted && events.length > 0 && kind === 'user',
        detail: `flushed=${flushed} detached=${isDetached} detachedAfterRead=${stillDetached} record=${record === undefined ? '（无）' : `live=${record.live} persisted=${record.persisted}`} events=${events.map(e => e.type).join(',')} userSource=${kind}`,
      }
    })

    // H29 fork 型子会话的快照：子 agent 带父会话已完成的那段日志当种子（同 fork 后端），它的第一步照样走 agent/pre-step、
    // 插件照样组装快照。种子里已有的快照和组装结果逐字相同就不再发；中间记忆变了，子会话第一步补发新的一份。
    await attempt('H29-FORK-SNAPSHOT', async () => {
      if (!sq || !agentFactory) return { ok: false, detail: `前提缺失 sessionQuery=${!!sq} agents=${!!agentFactory}` }
      const ws = mkWs('probe-fork')
      await call('memory_save', { action: 'create', name: 'probe-fork-base', summary: '探针 fork 基线记忆', content: '探针 fork 基线记忆', ...MEMORY_BASE }, mkExec(ws))
      const parent = await agentFactory.create({ sessionId: `probe-fork-parent-${rand()}`, meta: { cwd: ws } })
      const children: AgentHandle[] = []
      try {
        const ps = parent.agent.session
        const said = userMessage('探针 父会话第一轮')
        ps.append('turn/start', { turn: 1 })
        const first = await preStepOf(parent.agent, 1, 1, [said])
        ps.append('step/start', { turn: 1, step: 1 })
        ps.append('system/message', { turn: 1, step: 1, message: createSystemMessage('探针 系统提示词') }, { surfaceOp: 'append' })
        for (const m of first.messages ?? []) ps.append('user/message', m, { surfaceOp: 'append' })
        ps.append('step/end', { turn: 1, step: 1 })
        ps.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
        const parentSnapshot = pluginTextOf(first)
        const seed = (await sq.readSession(ps.header.id)).events
        const fork = async () => {
          const handle = await openProbeAgent(ctx, agentFactory, {
            sessionId: `probe-fork-child-${rand()}`, seed, inheritedEventCount: seed.length,
            meta: { cwd: ws, parentSession: ps.header.id, isSeeded: true, origin: 'subagent', delegationDepth: 1 },
          })
          children.push(handle)
          return pluginTextOf(await preStepOf(handle.agent, 1, 1, [userMessage('探针 子会话的任务')]))
        }
        const unchanged = await fork()
        const dir = readdirSync(memoriesRoot).map(d => join(memoriesRoot, d))
          .find(d => existsSync(join(d, '.workspace')) && readFileSync(join(d, '.workspace'), 'utf8').trim() === ws)
        if (dir === undefined) return { ok: false, detail: `找不到 ${ws} 的记忆目录` }
        const probe = `探针 fork 之后新写的记忆 ${rand()}`
        writeFileSync(join(dir, 'probe-fork-added.md'), `---\nname: probe-fork-added\ntype: preference\n---\n\n${probe}\n`)
        const changed = await fork()
        return {
          ok: parentSnapshot.includes('探针 fork 基线记忆') && unchanged === '' && changed.includes(probe),
          detail: `parentSnapshot=${parentSnapshot.length}字 seed=${seed.length} childUnchanged=${unchanged === '' ? '不重发' : `重发${unchanged.length}字`} childAfterChange=${changed.includes(probe) ? '补发含新记忆' : `没带上（${changed.length}字）`}`,
        }
      } finally {
        for (const c of children) await c.dispose()
        await parent.dispose()
      }
    })

    // H32 继承前缀的长度：readSession 读回的 inheritedEventCount 是判断「哪些事件是这个会话自己的」的唯一依据。
    // 四种会话各建一个：普通会话；用户 fork（同宿主 fork 命令：已完成的前缀加分界标记，header 只有 isSeeded）；
    // 子 agent fork（同 fork 后端：整份父日志当种子，带委派 header）；只回放种子、不标 isSeeded 的会话。
    // fork 的两种在活会话和刷盘卸下后各读一次，前缀里含父会话复制过来的 turn/start，分界处是标了 inherited 的标记。
    await attempt('H32-INHERITED-EVENT-COUNT', async () => {
      if (!sq || !agentFactory) return { ok: false, detail: `前提缺失 sessionQuery=${!!sq} agents=${!!agentFactory}` }
      const { buildForkSeed } = await import('@deepseek-ai/dsh-session') as unknown as { buildForkSeed(events: readonly unknown[], boundary: number): unknown[] }
      type LogShape = { session: { isSeeded?: boolean }; inheritedEventCount?: number; events: RawEventShape[] }
      const readLog = (id: string) => sq.readSession(id) as unknown as Promise<LogShape>
      const ws = mkWs('probe-inherited')
      const handles: AgentHandle[] = []
      const open = async (options: Parameters<Agents['create']>[0]) => { const h = await openProbeAgent(ctx, agentFactory, options); handles.push(h); return h }
      const oneTurn = (s: SessionLike, turn: number, text: string) => {
        s.append('turn/start', { turn })
        s.append('user/message', userMessage(text), { surfaceOp: 'append' })
        s.append('turn/end', { turn, reason: { kind: 'completed' } })
      }
      /** 读到的边界：isSeeded、inheritedEventCount、前缀里有没有 turn/start、分界处是不是 inherited 标记。 */
      const describe = (log: LogShape) => {
        const n = log.inheritedEventCount
        const cut = n === undefined ? undefined : log.events[n]
        return {
          isSeeded: log.session.isSeeded, count: n, events: log.events.length,
          prefixHasTurnStart: n !== undefined && log.events.slice(0, n).some(e => e.type === 'turn/start'),
          cutIsInheritedMarker: cut?.type === 'session/end-seed' && (cut.data as { inherited?: boolean } | undefined)?.inherited === true,
        }
      }
      try {
        const parent = await open({ sessionId: `probe-inherited-parent-${rand()}`, meta: { cwd: ws } })
        oneTurn(parent.agent.session, 1, '探针 父会话第一轮')
        oneTurn(parent.agent.session, 2, '探针 父会话第二轮')
        const normal = describe(await readLog(parent.agent.id))
        const parentEvents = (await readLog(parent.agent.id)).events

        // 用户 fork：继承到父会话最后一条事件为止，前缀长度 = 分界序号 + 1
        const boundary = parentEvents.length - 1
        const userFork = await open({
          sessionId: `probe-inherited-userfork-${rand()}`, seed: buildForkSeed(parentEvents, boundary), inheritedEventCount: boundary + 1,
          meta: { cwd: ws, isSeeded: true },
        })
        oneTurn(userFork.agent.session, 3, '探针 用户 fork 自己的一轮')
        const userForkLive = describe(await readLog(userFork.agent.id))

        // 子 agent fork：整份父日志当种子，宿主在种子后面补 inherited 标记
        const subFork = await open({
          sessionId: `probe-inherited-subfork-${rand()}`, seed: parentEvents, inheritedEventCount: parentEvents.length,
          meta: { cwd: ws, parentSession: parent.agent.id, isSeeded: true, origin: 'subagent', delegationDepth: 1 },
        })
        oneTurn(subFork.agent.session, 3, '探针 子 agent 的任务')
        const subForkLive = describe(await readLog(subFork.agent.id))

        // 只回放种子：不标 isSeeded，种子算这个会话自己的
        const replay = await open({ sessionId: `probe-inherited-replay-${rand()}`, seed: parentEvents, meta: { cwd: ws } })
        const replayLive = describe(await readLog(replay.agent.id))

        // 刷盘卸下后从日志文件读：前缀长度是落盘的，不是进程内的
        for (const h of [userFork, subFork]) {
          await store.flush(h.agent.session)
          await h.dispose()
          handles.splice(handles.indexOf(h), 1)
        }
        const userForkCold = describe(await readLog(userFork.agent.id))
        const subForkCold = describe(await readLog(subFork.agent.id))

        const parentCount = parentEvents.length
        const isFork = (d: ReturnType<typeof describe>) => d.isSeeded === true && d.count === parentCount && d.prefixHasTurnStart && d.cutIsInheritedMarker
        const ok = normal.isSeeded === false && normal.count === 0
          && isFork(userForkLive) && isFork(userForkCold) && isFork(subForkLive) && isFork(subForkCold)
          && replayLive.isSeeded === false && replayLive.count === 0
        return {
          ok,
          detail: `parentEvents=${parentCount} normal=${JSON.stringify(normal)} userFork=${JSON.stringify(userForkLive)} userForkCold=${JSON.stringify(userForkCold)}`
            + ` subagentFork=${JSON.stringify(subForkLive)} subagentForkCold=${JSON.stringify(subForkCold)} replaySeed=${JSON.stringify(replayLive)}`,
        }
      } finally {
        for (const h of handles) await h.dispose()
      }
    })

    // H30 经插件自有消息通道交给主模型：插件来源的 user 消息经 agent.followup 投给一个会话，宿主开一轮、把它作为当轮起点落进日志，
    // 这一步的 agent/pre-step 照常经过，插件的记忆快照落在投递的消息前面。跑着的这一轮里 workspace/session-activity 回 { kind: 'turn' }。
    // 路由指向不存在的提供方，模型调用在请求时失败，不出网；真模型收到后怎么处理不在这里验。
    // 这一轮跑过之后，插件的活动表（记忆根 .state/activity/）里有这个工作目录：开始跑的时刻记下了，现在标着不在跑。
    await attempt('H30-HANDOFF-OWN-CHANNEL', async () => {
      if (!sq || !agentFactory) return { ok: false, detail: `前提缺失 sessionQuery=${!!sq} agents=${!!agentFactory}` }
      const ws = mkWs('probe-handoff')
      await call('memory_save', { action: 'create', name: 'probe-handoff-base', summary: '探针 投递前已有的记忆', content: '探针 投递前已有的记忆', ...MEMORY_BASE }, mkExec(ws))
      const handle = await agentFactory.create({ sessionId: `probe-handoff-${rand()}`, meta: { cwd: ws }, agentOptions: { provider: 'probe-no-such-provider', model: 'probe-no-such-model' } })
      const statuses: string[] = []
      const off = (ctx as unknown as { on(name: string, fn: (payload: { agent: unknown; status: string }) => void): () => void })
        .on('agent/status', ({ agent, status }) => { if (agent === handle.agent) statuses.push(status) })
      try {
        const probe = `探针 交给对话处理：把 AGENTS.md 第 3 行改成 pnpm ${rand()}`
        handle.agent.followup(userMessage(probe, { kind: 'plastic-memory', form: 'notice', summary: '交给对话处理' }))
        // followup 之后、等空闲之前同步发起：这一刻 agent 在跑，宿主的 turn 存档准入回 { kind: 'turn' }
        const statusAfterFollowup = handle.agent.status
        const activityPending = (ctx as unknown as { waterfall(name: string, ...args: unknown[]): Promise<readonly { kind: string }[]> })
          .waterfall('workspace/session-activity', { sessionId: handle.agent.id }, () => Promise.resolve([]))
        const activity = await activityPending
        await handle.agent.whenIdle()
        await store.flush(handle.agent.session)
        const events = (await sq.readSession(handle.agent.id)).events
        const turnStart = events.find(e => e.type === 'turn/start')?.seq ?? -1
        const formOf = (data: unknown) => (data as { source?: { form?: string } } | undefined)?.source?.form
        const isPluginMessage = (e: RawEventShape) => e.type === 'user/message' && sourceKindOf(e.data) === 'plastic-memory'
        const delivered = events.find(e => isPluginMessage(e) && JSON.stringify(e.data).includes(probe))?.seq ?? -1
        const snapshot = events.find(e => isPluginMessage(e) && formOf(e.data) === 'snapshot')?.seq ?? -1
        const turnEnd = events.find(e => e.type === 'turn/end')?.data as { reason?: { kind?: string } } | undefined
        const hasTurnActivity = activity.some(a => a.kind === 'turn')
        // 活动表是异步写的：等到这个工作目录出现、并且已经标成不在跑
        type ActivityRow = { isRunning?: boolean; lastActiveAt?: number; lastStartedAt?: number }
        const readActivity = (): ActivityRow | undefined => {
          const dir = join(memoriesRoot, '.state', 'activity')
          if (!existsSync(dir)) return undefined
          for (const file of readdirSync(dir).filter(f => f.endsWith('.json'))) {
            try {
              const row = (JSON.parse(readFileSync(join(dir, file), 'utf8')) as { workspaces?: Record<string, ActivityRow> }).workspaces?.[ws]
              if (row !== undefined) return row
            } catch { /* 正在替换的文件：下一次再读 */ }
          }
          return undefined
        }
        let boardRow = readActivity()
        for (let i = 0; i < 50 && (boardRow === undefined || boardRow.isRunning !== false); i++) {
          await new Promise(resolve => setTimeout(resolve, 100))
          boardRow = readActivity()
        }
        const isOnBoard = boardRow?.isRunning === false && typeof boardRow.lastStartedAt === 'number' && typeof boardRow.lastActiveAt === 'number'
        return {
          ok: statuses.includes('running') && statuses.at(-1) === 'idle' && hasTurnActivity && isOnBoard
            && turnStart >= 0 && delivered > turnStart && snapshot >= 0 && snapshot < delivered,
          detail: `statuses=${statuses.join('→')} statusAfterFollowup=${statusAfterFollowup} sessionActivity=${JSON.stringify(activity)} activityBoard=${JSON.stringify(boardRow)}`
            + ` events=${events.map(e => `${e.seq}:${e.type}${isPluginMessage(e) ? `(${formOf(e.data)})` : ''}`).join(',')}`
            + ` turnStartSeq=${turnStart} snapshotSeq=${snapshot} deliveredSeq=${delivered} turnEnd=${turnEnd?.reason?.kind}`,
        }
      } finally {
        off()
        await handle.dispose()
      }
    })

    // 语义层两项：需要凭证 + 宿主可选默认模型
    const sel = readDefaultModel()
    const llmReady = hasKey && !!sel.provider && !!sel.model
    // 有 key 却选不出默认模型是宿主契约变了（agentDefaultModel 服务改名/消失），必须响亮失败，
    // 不能悄悄 SKIP 让绿色结果少验一段
    const semanticGate = (): { ok: boolean; skipped?: boolean; detail: string } | null => {
      if (modelState.kind === 'alternate') {
        const want = `${modelState.provider}/${modelState.model}`
        if (modelState.unavailable !== undefined) return { ok: true, skipped: true, detail: `SKIPPED: 替代模型 ${want} 不可用（${modelState.unavailable}）` }
        // 插件自己调模型（体检、建议、梦境）用宿主默认模型：它必须真的落在指定的那个模型上
        if (sel.provider !== modelState.provider || sel.model !== modelState.model) {
          return { ok: false, detail: `默认模型没有落到替代模型 ${want} 上（agentDefaultModel.currentSelection → ${JSON.stringify(sel)}）` }
        }
        return null
      }
      if (llmReady) return null
      if (!hasKey) return { ok: true, skipped: true, detail: 'SKIPPED: 无 DEEPSEEK_API_KEY' }
      return { ok: false, detail: `有 DEEPSEEK_API_KEY 但宿主未选出默认模型（agentDefaultModel.currentSelection → ${JSON.stringify(sel)}）` }
    }
    const wsB = mkWs('b')
    await seedMemories(wsB, 'b', sel)
    await attempt('H10-SEMANTIC-SCAN-ABORT', async () => {
      const gate = semanticGate(); if (gate) return gate
      const ac = new AbortController()
      // 规则层毫秒级完成，LLM 请求至少几百毫秒：100ms 取消落在语义请求进行中（库小时 800ms 已经扫完）
      const timer = setTimeout(() => ac.abort(new DOMException('user cancelled', 'AbortError')), 100)
      let rejected: unknown = null
      try { await call('memory_scan', { layers: 'semantic' }, mkExec(wsB, sel, ac.signal)) } catch (e) { rejected = e }
      clearTimeout(timer)
      const h = await call('memory_health', {}, mkExec(wsB, sel)) as { breakdown: { semanticLayer: { cachedAt: number | null } } }
      const isAbort = rejected instanceof Error && rejected.name === 'AbortError'
      return { ok: isAbort && h.breakdown.semanticLayer.cachedAt === null, detail: `rejected=${rejected instanceof Error ? rejected.name : String(rejected)} cachedAt=${h.breakdown.semanticLayer.cachedAt}` }
    })
    await attempt('H11-SEMANTIC-SCAN-FULL', async () => {
      const gate = semanticGate(); if (gate) return gate
      const r = await call('memory_scan', { layers: 'full' }, mkExec(wsB, sel)) as { kind: string; semanticCachedAt: number | null; notes?: Array<{ code: string }> }
      const codes = (r.notes ?? []).map(n => n.code)
      return { ok: r.kind === 'single' && typeof r.semanticCachedAt === 'number' && !codes.includes('semantic-failed') && !codes.includes('semantic-unavailable'), detail: `kind=${r.kind} cachedAt=${r.semanticCachedAt} notes=${codes.join(',')}` }
    })
    // H35 整理索引：一个项目里存六条记忆（三件事各两条），界面同一条路发 /memory organize-index，由真会话的模型给操作。
    // 模型怎么分不验，只验结构：命令成功、结果合契约；整理后每条记忆在索引里恰好一行；做成过操作就再发 undo，撤完同样每条恰好一行。
    await attempt('H35-ORGANIZE-INDEX', async () => {
      let stage = '准备'
      const fail = (detail: string, signal = '') => {
        const kind = /超时|\b(?:timeout(?:error)?|timed out|ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_\w+_TIMEOUT)\b/i.test(signal) ? '超时'
          : /传输错误|传输失败|\b(?:ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET|fetch failed|socket hang up)\b/i.test(signal) ? '传输错误'
          : '未知'
        return { ok: false, detail: `阶段=${stage} 类别=${kind}；${detail}` }
      }
      try {
        const gate = semanticGate(); if (gate) return gate.ok ? gate : fail(gate.detail)
        const seeded = await seedIndex(sel)
        if (typeof seeded === 'string') return fail(seeded)
        const { scope, lines, isExactlyOnce, run } = seeded
        stage = '命令执行'
        const response = await runMemoryCommand(scope.workspacePath, `/memory organize-index ${JSON.stringify({ scope })}`, sel)
        if (typeof response === 'string') return fail(response, response)
        stage = '响应解析'
        const organized = parseIndexResponse(response)
        if (typeof organized === 'string') return fail(organized)
        // 能解析的失败回执说明命令没做成。只按错误信息分类，原始响应里可能含有记忆正文。
        if (!organized.ok) {
          stage = '命令执行'
          const detail = `organize-index → ${organized.code}: ${organized.detail ?? ''}`
          return fail(detail, detail)
        }
        if (organized.organized === undefined) return fail('organize-index 回执缺少 organized')
        stage = '成员检查'
        const after = await lines()
        const summary = `applied=${organized.organized.applied} skipped=${organized.organized.skipped} partial=${organized.isPartial === true} topics=${after?.topics.length}`
        if (!isExactlyOnce(after)) return fail(`${summary} members=${JSON.stringify(after?.members)}`)
        stage = '撤销'
        if (organized.decisionId === undefined) {
          const detail = `${summary}（没有可撤的记录）`
          return organized.organized.applied === 0 ? { ok: true, detail } : fail(detail)
        }
        const undone = await run(`/memory undo ${JSON.stringify({ decisionId: organized.decisionId })}`)
        if (typeof undone === 'string') return fail(`${summary}；undo → ${undone}`)
        const restored = await lines()
        const detail = `${summary}；undo ok=${undone.ok} topics=${restored?.topics.length} undoSkipped=${undone.ok ? undone.undoSkipped ?? 0 : '—'}`
        if (!undone.ok) return fail(`${detail}；${undone.code}: ${undone.detail ?? ''}`, undone.detail)
        if (!isExactlyOnce(restored)) return fail(`${detail} members=${JSON.stringify(restored?.members)}`)
        return { ok: true, detail }
      } catch (e) {
        // JSON 语法错误会引用原文，其中的超时字样不能当作请求失败的依据。
        const signal = e instanceof SyntaxError ? ''
          : e instanceof Error ? `${e.name} ${e.message} ${errorCode(e)} ${errorCode(e.cause)}` : errorCode(e)
        return fail(`异常: ${e instanceof Error ? e.stack ?? e.message : String(e)}`, signal)
      }
    })
    // H20 处理建议回查出处（真模型）：现场见 seedSourcedConflict，界面同一条路发 /memory suggest，由真模型给建议。
    // 两条都回查到出处时建议记 isSourced；输出合格式。固定回复的那条是第三趟的 H20b。
    await attempt('H20-SUGGESTION-SOURCES', async () => {
      const gate = semanticGate(); if (gate) return gate
      const seeded = await seedSourcedConflict('d', sel)
      if (typeof seeded === 'string') return { ok: false, detail: seeded }
      const { ws, ledger, entry } = seeded
      // 每一次都记进 detail：第几次、命令结果、没生成成时的结论和条目上记的失败原因（读不出时带卡在哪一步；模型判断不了时说的理由不打印）
      const attempts: string[] = []
      const suggest = async () => {
        const r = await runMemoryCommand(ws, `/memory suggest ${JSON.stringify({ decisionId: entry.id })}`, sel)
        if (typeof r === 'string') return { r, saved: undefined }
        const saved = await ledger.get(entry.id)
        const { reason: _reason, ...cause } = saved?.suggestionFailure?.cause ?? { kind: null }
        attempts.push(`第 ${attempts.length + 1} 次 ${r.kind}：${saved?.suggestion !== undefined ? '有建议' : `没有建议，结论=${suggestionVerdict(saved?.suggestionFailure?.cause)}，失败原因=${JSON.stringify(cause)}`}`)
        return { r, saved }
      }
      let { r, saved } = await suggest()
      if (typeof r === 'string') return { ok: false, detail: r }
      // 模型偶尔给出读不出的回复，插件如实记成失败、不自动重试；这里同用户点一次「再试一次」，只试这一次
      const isRetried = saved?.suggestion === undefined && saved?.suggestionFailure?.cause.kind === 'unparseable'
      if (isRetried) {
        ({ r, saved } = await suggest())
        if (typeof r === 'string') return { ok: false, detail: `${attempts.join('；')}；第 2 次 ${r}` }
      }
      const suggestion = saved?.suggestion
      const tried = `${attempts.join('；')}${isRetried ? `；重试${suggestion !== undefined ? '救回了（第一次失败过）' : '没救回'}` : ''}`
      if (suggestion === undefined) return { ok: false, detail: `结论：${suggestionVerdict(saved?.suggestionFailure?.cause)}；suggest → ${r.kind}: ${r.text}；${tried}` }
      const draft = suggestion.ops.find(op => op.kind === 'edit')
      return {
        ok: r.kind === 'success' && suggestion.isSourced,
        detail: `action=${suggestion.action} isSourced=${suggestion.isSourced} reason=${suggestion.reason} draft=${draft === undefined ? '（无）' : draft.content}；${tried}`,
      }
    })
    // H14 指令文件按项目现读：一个项目根放 AGENTS.md，另一个什么都不放；各存一条记忆、账本里各挂一条和指令文件的冲突，
    // 界面同一条路发 /memory suggest。没有指令文件的回 no-baseline；有的那个，插件记下的基线指纹要和宿主函数直接取到的正文一致
    // （模型用不了时建议没生成，原因和依据照样记在条目上；拿不到模型时只能看到它过了缺基线那一关）。
    // 不用模型的那条证据：各再挂一条没有指纹的旧式条目，经 agent 工具 memory_confirm 裁决「保留」。插件按这条记忆所在项目的指令文件
    // 现算指纹记下，它要等于按宿主函数直接取到的正文算的；没有指令文件的那个算不出，条目移出账本、不记结论。
    const { wsH14, ledger, suggestIn } = seedInstructions(sel)
    await attempt('H14-INSTRUCTIONS-INSTALLED', async () => {
      const wsNone = mkWs('h14-none')
      mkdirSync(join(wsNone, '.git'), { recursive: true })
      const keepIn = async (ws: string) => {
        const saved = await call('memory_save', { action: 'create', name: 'h14-keep', summary: '注释用中文', content: '注释用中文', ...MEMORY_BASE }, mkExec(ws)) as { record?: { id: string; name: string; content: string } }
        if (saved.record === undefined) return undefined
        const { entry } = await ledger.upsert({ memoryIds: [saved.record.id], baselineRef: 'AGENTS.md：注释语言', summary: '旧式条目（没有指纹）', workspaces: [ws] }, Date.now())
        await call('memory_confirm', { action: 'resolve', decisionId: entry.id, verdict: 'keep-left' }, mkExec(ws))
        const settled = (await ledger.listSettled()).find(e => e.id === entry.id)
        return { record: saved.record, isOpen: await ledger.get(entry.id) !== undefined, settledFingerprint: settled?.fingerprint }
      }
      const none = await suggestIn(wsNone)
      const found = await suggestIn(wsH14)
      const keptNone = await keepIn(wsNone)
      const kept = await keepIn(wsH14)
      const direct = await loadInstructions(wsH14)
      const codeOf = (o: Awaited<ReturnType<typeof suggestIn>>) => ('error' in o ? o.error : o.result.ok ? 'ok' : o.result.code)
      const noneOk = codeOf(none) === 'no-baseline' && keptNone !== undefined && !keptNone.isOpen && keptNone.settledFingerprint === undefined
      const fingerprint = 'basis' in found ? found.basis?.baseline?.fingerprint : undefined
      h14Fingerprint = fingerprint
      const isSameText = direct !== undefined && direct.includes(h14Probe) && fingerprint === baselineFingerprint([direct])
      // 不用模型：插件现算的指纹和按宿主函数直接取到的正文算的一致，证明插件读到的就是这份 AGENTS.md
      const isKeptSame = kept !== undefined && direct !== undefined && direct.includes(h14Probe)
        && kept.settledFingerprint === conflictFingerprint([kept.record], [direct])
      const foundOk = isSameText || (fingerprint === undefined && codeOf(found) === 'llm-unavailable')
      return {
        ok: noneOk && foundOk && isKeptSame,
        detail: `without files: ${codeOf(none)} keep=${keptNone?.settledFingerprint === undefined && keptNone?.isOpen === false ? 'unrecorded' : 'recorded'}`
          + ` | with AGENTS.md: ${codeOf(found)} basisFingerprint=${fingerprint ?? '（没记依据）'} sameAsHostFunction=${isSameText} keepFingerprintSameAsHostFunction=${isKeptSame}`,
      }
    })
    // H14 有 key：在那个项目里开一个真会话跑一轮，宿主送进这一轮的指令文件消息正文要和宿主函数返回的逐字相同，
    // 也和插件记下的基线指纹对得上（插件对照的就是模型在这个项目里读到的那份）。
    await attempt('H14-INSTRUCTIONS-MODEL-INPUT', async () => {
      const gate = semanticGate(); if (gate) return gate
      return instructionTurn(wsH14, sel, h14Fingerprint)
    })
    // 检索输出预算，默认配置（阈值 8192、上限 7500）：连搜三次，每次的输出都在上限以内、宿主的裁剪服务不裁它；
    // 第一次以全文给出的那条，第二次关键词命中时给说明句，之后按 id 查照给全文；第三次按类型列出时不再给全文
    // （说明句，排在后面时按降级顺序可再降成只剩头行）。
    // 按 id 查一条 9000 字的记忆照给全文，说明超出上限、可能被裁
    await attempt('SEARCH-BUDGET-DEFAULT', async () => {
      const ws = await seedLongMemories('budget', 15, 1500)
      return withAgent(ws, 'budget', async exec => {
        const pruner = prunerOf(exec.agent)
        if (pruner === undefined) return { ok: false, detail: '宿主没有工具结果裁剪服务' }
        const rows: string[] = []
        let ok = pruner.config.thresholdChars === 8192
        type Hit = { id: string; content: string; isExcerpt?: boolean; isHeadOnly?: boolean }
        let firstFull: Hit | undefined
        // 那条在每次检索里的形态：F 全文、E 节选、N 说明句、H 只剩头行、-（不在这一页）
        const forms: string[] = []
        const formOf = (hit: Hit | undefined) => hit === undefined ? '-' : hit.isHeadOnly ? 'H' : hit.isExcerpt ? 'E'
          : hit.content === '本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。' ? 'N' : hit.content === firstFull?.content ? 'F' : '?'
        let isDirectFull = false
        for (const [i, args] of [{ query: '预算探针', limit: 15 }, { query: '预算探针 说明文字', limit: 15 }, { query: '', types: ['knowledge'], limit: 15 }].entries()) {
          const value = await call('memory_search', args, exec) as { hits: Hit[] }
          const text = renderedOf('memory_search', args, value)
          const isUnpruned = pruner.pruneContent([{ type: 'text', text }]) === null
          ok &&= codePoints(text) <= 7500 && isUnpruned
          if (i === 0) {
            firstFull = value.hits.find(h => !h.isExcerpt && !h.isHeadOnly && h.content.length >= 1500)
            ok &&= firstFull !== undefined && text.includes('本次输出上限 7500 字')
          }
          const form = formOf(value.hits.find(h => h.id === firstFull?.id))
          forms.push(form)
          ok &&= i === 0 ? form === 'F' : i === 1 ? form === 'N' : form === 'N' || form === 'H'
          rows.push(`${codePoints(text)}${isUnpruned ? '' : '（会被裁）'}`)
          if (i === 1 && firstFull !== undefined) {
            const directArgs = { query: firstFull.id }
            const direct = await call('memory_search', directArgs, exec) as { hits: Array<{ id: string; content: string }> }
            const directText = renderedOf('memory_search', directArgs, direct)
            isDirectFull = direct.hits[0]?.id === firstFull.id && direct.hits[0]?.content === firstFull.content
            ok &&= isDirectFull && codePoints(directText) <= 7500 && pruner.pruneContent([{ type: 'text', text: directText }]) === null
          }
        }
        return { ok, detail: `threshold=${pruner.config.thresholdChars} lengths=${rows.join(',')}/7500 firstFullForms=${forms.join(',')} directFull=${isDirectFull}` }
      })
    })
    await attempt('SEARCH-BUDGET-FULL-TEXT', async () => {
      const ws = mkWs('bigone')
      const content = `预算探针 长记忆。${'这是一段用来撑长度的普通说明文字。'.repeat(530)}`.slice(0, 9000)
      const saved = await call('memory_save', { action: 'create', name: '预算探针长记忆', summary: '九千字的长记忆', content, ...MEMORY_BASE }, mkExec(ws)) as { kind: string; record?: { id: string } }
      if (saved.record === undefined) return { ok: false, detail: `保存失败：${saved.kind}` }
      const id = saved.record.id
      return withAgent(ws, 'budget', async exec => {
        const args = { query: id }
        const value = await call('memory_search', args, exec) as { hits?: Array<{ id: string; content: string }> }
        const text = renderedOf('memory_search', args, value)
        const hit = value.hits?.[0]
        const isFull = hit?.id === id && hit.content === content
        const hasNote = text.includes('按 id 查的这条全文照给，超出本次输出上限 7500 字，DeepSeek Harness 压缩上下文时可能被裁掉中间部分。')
        return { ok: isFull && hasNote, detail: `first=${hit?.id} contentLength=${hit === undefined ? 0 : codePoints(hit.content)} note=${hasNote}` }
      })
    })
    // 交接给第二趟（重启验证）：恢复过的记录 id、它的 workspace、H7 拍的快照 id
    if (handoffPath) writeFileSync(handoffPath, JSON.stringify({ savedId, wsA, snapshotId, cold, archivedSessionId } satisfies Handoff))
  } catch (e) {
    push({ id: 'FATAL', ok: false, detail: `顶层异常: ${e instanceof Error ? e.stack : String(e)}` })
  }
  finish()
}

export function apply(ctx: Context): void {
  const exit = ctx.get('appExit') as ((code: number) => void) | undefined
  if (exit === undefined) throw new Error('host-contract: launcher must provide ctx.appExit')
  // 宿主进程看到的家目录：run.sh 拿它和假家目录比，证明假家目录确实交给了宿主
  const homeOut = process.env.HOST_CONTRACT_HOME_OUT
  if (homeOut) writeFileSync(homeOut, homedir())
  void run(ctx, exit).catch((e: unknown) => {
    process.stderr.write(`host-contract fatal: ${e instanceof Error ? e.stack : String(e)}\n`)
    exit(1)
  })
}
