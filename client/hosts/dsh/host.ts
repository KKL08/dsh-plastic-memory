/**
 * 宿主浏览器侧接口的最小结构子集（对照 dsh 0.2.1-rc.2 源码手写）。只列客户端用到的字段，
 * 不引宿主客户端契约包做开发依赖；组件不直接碰这些接口，只认 client/gateway.ts 的网关。
 */
import type { ComponentType } from 'react'
import type { HostCredentialState, MemoryGateway } from '../../gateway.ts'

/** Typert Remote 调用结果。 */
export type RemoteResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } }

/** dsh-commands 的 CommandExecution。 */
export interface CommandExecution {
  commandId: string
  result: { kind: 'success'; text?: string } | { kind: 'error'; text: string }
}

/** dsh-api-workspace-files 的 WorkspaceFileText（只列用到的字段）。 */
export interface WorkspaceFileText {
  absolutePath: string
  version: string
  text: string
}

/** dsh-api-workspace-files 的 WorkspaceFileStat。 */
export interface WorkspaceFileStat {
  absolutePath: string
  version: string
  bytes?: number
}

/** dsh-client-resources 的 ResourceSnapshot。 */
export interface ResourceSnapshot<V> {
  status: 'none' | 'loading' | 'live' | 'failed'
  value: V | undefined
  failure: { code: string; message: string } | undefined
}

/** dsh-api-session-controller 的 SessionSummary（只列用到的字段）。 */
export interface SessionSummary {
  id: string
  displayTitle: string
  running: boolean
  cwd?: string
  origin?: 'subagent'
  updatedAt: number
  /** 本地持有计数；mainView > 0 的那个就是当前选中（主视图里显示）的会话。 */
  retainedBy: Readonly<Record<string, number | undefined>>
}

export interface SessionListState {
  ids: string[]
  byId: Record<string, SessionSummary>
  phase: string
}

/** 根作用域插槽（main、sidebar.panellist）都拿得到的标准 props 子集。 */
export interface RootStandardProps {
  useResource: (address: string) => ResourceSnapshot<WorkspaceFileStat>
  useSessions: <S>(selector: (state: SessionListState) => S, equal?: (a: S, b: S) => boolean) => S
}

/** 网关绑定函数：插槽根组件用自己的标准 props 绑定一份网关。 */
export type BindGateway = (props: RootStandardProps) => MemoryGateway

/** dsh-token-meter 的 ContextPressureProjection：宿主 ContextMeter 的分母 contextWindow 从这里来。 */
export interface ContextPressureProjection {
  pressureTokens?: number
  projectedTokens?: number
  contextWindow?: number
}

/** 会话作用域插槽（如 conversation.composer.dock）在根作用域之外多拿到的标准 props 子集。 */
export interface SessionStandardProps extends RootStandardProps {
  sessionId: string
  useProjection: (key: 'contextPressure') => ContextPressureProjection | undefined
}

/** ui-sidebar-right 的 SidebarRightGuideEntry 子集（「开始」页入口）。 */
export interface SidebarGuideEntry {
  id: string
  order: number
  title: () => string
  description?: () => string
  icon?: ComponentType<{ size?: number | undefined; className?: string | undefined }>
}

/** ui-sidebar-right 的 SidebarRightTabDefinition 子集：页面类 tab（不认地址，按 kind 打开）。 */
export interface SidebarTabDefinition {
  /** 实现身份，也是正文与标题插槽的 key。 */
  id: string
  /** `openTab` 认的类型名。 */
  kind: string
  title: (address: string) => string
  guide?: readonly SidebarGuideEntry[]
}

export interface SlotRegisterOptions {
  name: string
  id?: string
  key?: string
  order?: number
  label?: string | (() => string)
}

/** 宿主 locale 服务（ui-slots LocaleFace 子集）。 */
export interface HostLocale {
  register(ns: string, dicts: { zh: Record<string, string>; en: Record<string, string> }): () => void
  bind(ns: string): (key: string, params?: Record<string, unknown>) => string
  getSnapshot(): unknown
  subscribe(fn: () => void): () => void
}

/** ui-settings 的配置写入操作（config-form-types.ts，0.2.1-rc.2）。 */
export type ConfigPathOp =
  | { op: 'set'; path: string[]; value: unknown }
  | { op: 'unset'; path: string[] }

/** ui-settings ConfigFormSnapshot 子集。 */
export interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  /** 按 schema 解析后的配置段（含默认值）；首次接受前为 undefined。 */
  value: unknown
  /**
   * 用户层：配置文件里用户存下的原样，没有用户层时宿主不给。某一项在这里出现才算用户设过；
   * value 里已经填上了默认值，靠比值分不出「没设」和「设成了默认值」。
   */
  user?: unknown
  /** 下一次写入用来防冲突的版本号。 */
  revision: number | undefined
  writable: boolean
}

/** ui-settings ConfigForm 子集：单字段快捷写入用 `set`，设置页整批提交用 `mutate`（宿主接受为 true）。 */
export interface ConfigForm {
  getSnapshot(): ConfigFormSnapshot
  subscribe(listener: () => void): () => void
  set(field: string, value: unknown): Promise<boolean>
  /** 一次原子提交；false = 宿主拒绝（版本冲突或校验不过），宿主已重读最新值。传输失败 reject。 */
  mutate(ops: readonly ConfigPathOp[], expectedRevision?: number): Promise<boolean>
}

/**
 * 可选的宿主服务：缺了插件照常加载，依赖它们的界面在 `ctx.inject([...], scope => …)` 里注册，
 * 服务不在就不注册（cordis：依赖不齐时回调不执行，服务离开时子上下文连同注册一起撤掉）。
 */
export interface OptionalServices {
  /** ui-sidebar-right：在当前会话的右侧栏打开（或聚焦）一个页面类 tab；kind 没注册、或没有会话在屏幕上时抛错。 */
  sidebarRight: {
    openTab(kind: string, options?: { params?: unknown }): void
  }
  /** ui-sidebar-right：静态登记 tab 类型；返回撤销函数。登记挂在宿主注册表自己的上下文上，所以调用方要包进自己的 effect。 */
  sidebarRightTabs: {
    register(definition: SidebarTabDefinition): () => void
  }
  /** ui-plugin-manager：切到插件页并打开某个包的详情，不换当前会话。 */
  pluginNavigation: {
    openBundle(packageName: string): void
  }
  /** ui-workspace：在主视图打开一场会话（同时离开记忆页）、取消归档（宿主拒绝时 reject）。 */
  uiWorkspace: {
    openSession(sessionId: string): void
    unarchiveSession?(sessionId: string): Promise<void>
  }
  /** ui-settings：插件配置（profile 行 id 即 entryId）。 */
  configForms: { get(entryId: string): ConfigForm }
  /** dsh-client-connection：按逻辑通道调宿主那一半注册的处理函数，不绑会话；传输失败 reject。 */
  connection: {
    rpc: { call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal): Promise<RemoteResult<unknown>> }
  }
}
export type OptionalServiceName = keyof OptionalServices

/** `ctx.inject(deps, …)` 回调里的子上下文：申请到的可选服务一定在。 */
export type ScopedContext<K extends string> = HostContext & Pick<OptionalServices, Extract<K, OptionalServiceName>>

/**
 * 插件根上下文。可选服务在这里标成可选，但根上下文没有 inject 它们，直接读会被 cordis 拒绝（抛错）：
 * 只在 `ctx.inject` 的回调里经子上下文使用。
 */
export interface HostContext extends Partial<OptionalServices> {
  /** cordis 可选依赖：服务全部就位后在子上下文里执行 fn，服务离开时子上下文连同其注册一起撤掉。 */
  inject<K extends string>(deps: K[], fn: (scope: ScopedContext<K>) => void): unknown
  /** cordis：按名字取服务，没有就是 undefined，不用先申请。远程服务的名字到宿主 0.3.x 为止是 `remote.x`，0.4.0 起是 `remote:x`（旧写法照样取得到）。 */
  get(name: string): unknown
  /** cordis：登记一个随（子）上下文卸载而撤销的副作用。 */
  effect(execute: () => () => void, label?: string): void
  slots: {
    inject(name: string, fn: () => (() => void) | void): () => void
    register<P>(options: SlotRegisterOptions, component: ComponentType<P>): () => void
  }
  locale: HostLocale
  layout: {
    /** 只收面板 id、不带参数；面板未注册会抛错。 */
    selectPanel(panelId: string | null): void
  }
  remote: {
    commands: {
      execute(sessionId: string, line: string, attachments: readonly unknown[]): Promise<RemoteResult<CommandExecution | undefined>>
    }
    workspaceFiles: {
      /** location 是文件的绝对路径：到宿主 0.3.x 为止只收字符串，0.4.0 起只收带 path 的对象。 */
      read(sessionId: string, location: string | { path: string }, range: { offset?: number; limit?: number }): Promise<RemoteResult<WorkspaceFileText>>
      /** 传空选项读取整份文件。宿主提供此方法，只读小文件的测试替身可省略。 */
      readBytes?(sessionId: string, location: string | { path: string }, options: Record<string, never>): Promise<RemoteResult<{ data: Uint8Array }>>
    }
    /**
     * 不带会话，宿主核对路径后交给本机打开或在文件管理器里显示。DeepSeek Harness 0.2.x 是 session.openWorkspacePath，
     * 0.3.0 起移到 desktopFiles.open，参数和结果相同；哪个在用哪个。
     */
    session?: {
      openWorkspacePath?(request: { path: string; action?: 'reveal' }): Promise<RemoteResult<unknown>>
    }
    desktopFiles?: {
      open(request: { path: string; action?: 'reveal' }): Promise<RemoteResult<unknown>>
    }
    /**
     * 宿主凭据库：按引用名写、删、读状态，值从不回传。
     * 要申请才读得到（`remote.credentials`）；客户端组装里一直挂着，宿主下界上已有。
     */
    credentials?: {
      describe(refs: string[]): Promise<RemoteResult<Record<string, HostCredentialState>>>
      set(ref: string, value: string): Promise<RemoteResult<void>>
      unset(ref: string): Promise<RemoteResult<void>>
    }
  }
}

/** 右侧栏 tab 注册时的子上下文（sidebarRightTabs + sidebarRight 都在）。 */
export type SidebarHost = ScopedContext<'sidebarRightTabs' | 'sidebarRight'>
