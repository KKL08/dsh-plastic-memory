/**
 * 网关：组件与宿主之间唯一的边。组件只认 MemoryGateway 接口（借哪个会话、订阅视图、执行命令），
 * DSH 的实现在 hosts/dsh/gateway-dsh.ts，内存假实现在 gateway.fake.ts（测试唯一的 mock 边界）。
 * 这个文件不 import 任何一份实现。
 */
import { createContext, useContext } from 'react'
import {
  GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, GUI_WORKSPACE_MAP_FILE, MEMORY_COMMAND_NAME, sessionViewFile,
  checkupViewSchema, deletedViewSchema, healthViewSchema, libraryViewSchema, pendingViewSchema, projectsViewSchema, sessionViewSchema, sessionWorkspaceMapViewSchema, workspaceMapViewSchema,
  type HostEnvironment, type MemoryCommand, type MemoryCommandResult, type ProjectName,
} from '../src/gui/contract.ts'
import type { Deletions } from './deletions.ts'
import { workspaceOf, type BorrowedSession, type WorkspaceMap } from './session-pick.ts'
import type { PluginConfig } from './plugin-config.ts'

export type { BorrowedSession, Deletions, PluginConfig, WorkspaceMap }

/** 凭据库里一个引用名的状态：configured 有值；writable 能不能在这里写；source 值从哪来（file 是凭据文件，env、project-env、user-env 是环境变量或 .env，宿主对它们也报 writable）。 */
export interface HostCredentialState {
  configured: boolean
  writable: boolean
  source?: string
}

/** 宿主凭据库里一个引用名：state 是读到的状态（凭据通道还没到、读不出时为 undefined），写、删宿主接受为 true，之后重读一次状态。 */
export interface Credential {
  state: HostCredentialState | undefined
  /** 重新向宿主查询状态，读不到时把 state 更新为 undefined。 */
  refresh(): Promise<void>
  set(value: string): Promise<boolean>
  unset(): Promise<boolean>
}

/** 视图清单 → 视图名到内容类型的对照。 */
export type ViewMapOf<T extends Record<string, ViewEntry>> = { [N in keyof T]: ReturnType<T[N]['schema']['parse']> }
/** 每份视图读到的内容类型，从视图清单推出来。 */
export type ViewMap = ViewMapOf<typeof VIEWS>
export type ViewName = keyof ViewMap

/** 当前选中会话所属的项目。loading：归属对照还没读到，不拿原始 cwd 先顶上。 */
export type CurrentWorkspace =
  | { status: 'loading' }
  | { status: 'ready'; workspacePath: string | undefined }

export type ViewState<V> =
  | { status: 'idle' } // 没有会话，什么都读不到
  | { status: 'loading' }
  | { status: 'ready'; data: V }
  | { status: 'missing' } // 视图文件还没生成
  | { status: 'outdated' } // 版本号不认识，需要 refresh-views
  | { status: 'error'; message: string }

/** 视图还在读（没有会话、正在读）；其余没读到的（出错、没生成、版本过期）都算读不到。 */
export function isViewLoading(state: ViewState<unknown>): boolean {
  return state.status === 'idle' || state.status === 'loading'
}

/** 读到的视图内容；没读到（还在读或读不到）为 undefined。 */
export function viewData<V>(state: ViewState<V>): V | undefined {
  return state.status === 'ready' ? state.data : undefined
}

export interface MemoryGateway {
  /**
   * hook：借哪个会话。优先属于 workspacePath 的会话里最近更新的，其次当前选中的会话，再其次最近更新的任一会话；
   * 同一档里先借空闲的，都在跑才借正在跑的。子 agent 会话不借（它们只读）。归属规则见 belongsTo。
   */
  useSession(workspacePath: string | undefined): BorrowedSession
  /**
   * hook：当前选中会话所属的项目，作用域下拉的默认项。按归属对照定（见 workspaceOf）；对照还在读时是 loading，
   * 读到了、或确认读不到（文件还没有、读失败）之后才 ready。没有选中的会话时直接 ready / undefined。
   */
  useCurrentWorkspace(): CurrentWorkspace
  /** hook：订阅一份视图，版本变化再读。 */
  useView<N extends ViewName>(session: BorrowedSession, name: N): ViewState<ViewMap[N]>
  /** hook：各项目在界面上的名字。只读不催：没读到时为 undefined，界面写文件夹名。 */
  useProjectNames(): readonly ProjectName[] | undefined
  /**
   * hook：记忆页每次打开请服务端按磁盘现状重写一次视图（视图没有文件监听，外面改过的文件靠它显示出来）。
   * 同一次打开只发一次；根还没问到时不另发，拿到根之后那次刷新就算这次的。
   */
  useFreshViews(session: BorrowedSession): void
  /**
   * 执行一条 `/memory` 命令，结果按契约解析；宿主或解析层面的失败折成 `failed`，什么都没执行的几种另带 notRun。
   * 删除、恢复成功后记进删除状态（见 useDeletions）。
   */
  execute(sessionId: string, command: MemoryCommand): Promise<ExecutionResult>
  /** hook：删过的记忆（见 createDeletionStore），各处显示同一条记忆时读它。 */
  useDeletions(): Deletions
  /**
   * hook：借来的会话能不能用模型、用的是哪个（「让模型改」面板的提示与「生成修改」）。打开面板时才问，每个会话在页面里只问一次 model-info。
   * shouldAsk 为 false 时只读这个会话已知的状态（别处问过才知道）、自己不问：页面加载就显示的地方用，问一次会在借来的会话日志里留一条记录。
   */
  useModel(session: BorrowedSession, options?: { shouldAsk?: boolean }): ModelState
  /** hook：插件配置里界面要用的几项；宿主还没给出（或不服务这份配置）时为 undefined。 */
  useConfig(): PluginConfig | undefined
  /** 写一个配置字段（`configForms.set`，单字段快捷写入）；宿主接受为 true。 */
  setConfig(field: 'snapshotTokenBudget', value: number): Promise<boolean>
  /** 读一个文件的全文（借会话的文件通道，只在本机内存里用）；读不到为 undefined。 */
  readFile(sessionId: string, path: string): Promise<string | undefined>
  /** 用默认应用打开宿主上的文件，或在文件管理器中显示；宿主接受为 true。 */
  openPath(path: string, action?: 'open' | 'reveal'): Promise<boolean>
  /** 宿主版本和操作系统，经插件自己的通道查，不借会话；没有连接服务或查询失败时为 undefined。 */
  readEnvironment(): Promise<HostEnvironment | undefined>
  /** hook：宿主凭据库里一个引用名的状态和写、删（值从不回传，也不经 `/memory` 命令）。 */
  useCredential(ref: string): Credential
}

/** unknown：还没问到、或没有会话，按可用处理；unavailable：服务端说借来的会话拿不到模型；model 缺省 = 不知道名字。 */
export type ModelState = { status: 'unknown' } | { status: 'ready'; model: string | undefined } | { status: 'unavailable' }

const GatewayContext = createContext<MemoryGateway | null>(null)

export const GatewayProvider = GatewayContext.Provider

export function useGateway(): MemoryGateway {
  const gateway = useContext(GatewayContext)
  if (gateway === null) throw new Error('plastic-memory: useGateway outside GatewayProvider')
  return gateway
}

/** hook：这场对话属于哪个项目，按服务端记下的归属对照认（见 workspaceOf）；对照读不到时按目录判断。 */
export function useSessionWorkspace(session: BorrowedSession & { kind: 'ready' }): string | undefined {
  const gateway = useGateway()
  const workspaces = viewData(gateway.useView(session, 'workspaces'))?.cwds
  const sessionWorkspaces = viewData(gateway.useView(session, 'sessionWorkspaces'))?.sessions
  return workspaceOf({ ...session, workspaces, sessionWorkspaces })
}

/** 带着没保存的 key 的命令遇到插件通道不通时的错误码（客户端自己给的）：什么都没发出去。 */
export const OWN_CHANNEL_ONLY = 'client/own-channel-only'

/** 什么都没执行的几种失败：会话在别的窗口打开着、会话正忙（宿主拒绝时带的错误码），通道探活没走完。界面换成本地说法。 */
export type NotRunReason = 'writer-held' | 'agent-busy' | 'probe-incomplete'

/** 契约里的失败结果，不带客户端自己加的 notRun。 */
export type FailedResult = Extract<MemoryCommandResult, { ok: false }>

/** 网关给界面的结果：契约结果；什么都没执行的失败另带 notRun（只在客户端，不进契约）。 */
export type ExecutionResult = Extract<MemoryCommandResult, { ok: true }> | (FailedResult & { notRun?: NotRunReason })

/** 清单里的一份视图。 */
interface ViewEntry {
  schema: ViewSchema
  /** 视图目录里的文件名；每个会话各一份的带会话 id。 */
  file: (sessionId: string) => string
  /** 缺失、版本不认识时，refresh-views 能不能把它写出来。写不出的标 false：为它们发刷新，只会在借来的会话里白留一行。 */
  isRewritable: boolean
}

/** 视图契约里网关用到的两个方法（契约都是 zod schema，这里不为类型引 zod）。 */
interface ViewSchema {
  parse(json: unknown): unknown
  safeParse(json: unknown): { success: true; data: unknown } | { success: false; error: { message: string } }
}

/** 视图清单：加一份视图文件只在这里加一项，内容类型、解析、路径、能不能重写都从它推出来。 */
export const VIEWS = {
  pending: { schema: pendingViewSchema, file: () => GUI_VIEW_FILES.pending, isRewritable: true },
  health: { schema: healthViewSchema, file: () => GUI_VIEW_FILES.health, isRewritable: true },
  library: { schema: libraryViewSchema, file: () => GUI_VIEW_FILES.library, isRewritable: true },
  deleted: { schema: deletedViewSchema, file: () => GUI_VIEW_FILES.deleted, isRewritable: true },
  /** 各范围的自动体检设置、进行中、上次与下次体检（所有窗口共用一份）。 */
  checkups: { schema: checkupViewSchema, file: () => GUI_CHECKUP_VIEW_FILE, isRewritable: true },
  /** 各项目在界面上的名字，和同名、没有工作区在用时的区分信息。 */
  projects: { schema: projectsViewSchema, file: () => GUI_PROJECTS_VIEW_FILE, isRewritable: true },
  /** 借来的那个会话自己的「这次对话」视图：快照冻结时才写，新对话发第一条消息前一定缺。 */
  session: { schema: sessionViewSchema, file: sessionViewFile, isRewritable: false },
  /** 会话归属对照（原始 cwd → 服务端解析出的项目）：解析会话归属时才写。 */
  workspaces: { schema: workspaceMapViewSchema, file: () => GUI_WORKSPACE_MAP_FILE, isRewritable: false },
  /** 按对话 id 的归属对照（对话 id → 项目）：和上一份同时写。 */
  sessionWorkspaces: { schema: sessionWorkspaceMapViewSchema, file: () => GUI_SESSION_WORKSPACE_MAP_FILE, isRewritable: false },
} as const satisfies Record<string, ViewEntry>

/**
 * 视图文件内容 → ViewState。版本号不认识按「需要刷新」处理。
 * 「这次对话」视图例外：它要等这个对话的下一条消息才重写，refresh-views 不管它，所以升级前写的按现在的形状读，读得懂就照常显示。
 */
export function parseView<N extends ViewName>(name: N, text: string): ViewState<ViewMap[N]> {
  let json: unknown
  try { json = JSON.parse(text) } catch (err) { return { status: 'error', message: String(err) } }
  if (name === 'session') {
    const written = (json as { version?: unknown } | null)?.version
    if (typeof written === 'number' && written < GUI_VIEW_VERSION) {
      const earlier = sessionViewSchema.safeParse({ ...(json as object), version: GUI_VIEW_VERSION })
      return earlier.success ? { status: 'ready', data: earlier.data as ViewMap[N] } : { status: 'outdated' }
    }
  }
  if (typeof json !== 'object' || json === null || (json as { version?: unknown }).version !== GUI_VIEW_VERSION) {
    return { status: 'outdated' }
  }
  const parsed = VIEWS[name].schema.safeParse(json)
  if (!parsed.success) return { status: 'error', message: parsed.error.message }
  return { status: 'ready', data: parsed.data as ViewMap[N] }
}

/** 视图文件的绝对路径。 */
export function viewPath(memoryRoot: string, name: ViewName, sessionId: string): string {
  return `${memoryRoot.replace(/[\\/]+$/, '')}/${GUI_VIEW_DIR}/${VIEWS[name].file(sessionId)}`
}

/** 命令整行的开头（`/` 加命令名），后面接子命令和参数。 */
export const COMMAND_PREFIX = `/${MEMORY_COMMAND_NAME}`
