/**
 * 网关的内存假实现：组件测试唯一的 mock 边界（对应宿主远程调用，属于进程边界）。
 * 测试设定会话两态与视图内容，断言组件渲染出什么、发出了哪些命令。
 */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { encodeMemoryCommand, memoryCommandResultSchema, parseMemoryCommand, type HostEnvironment, type MemoryCommand, type MemoryCommandResult } from '../src/gui/contract.ts'
import { createDeletionStore } from './deletions.ts'
import { COMMAND_PREFIX, parseView, viewData } from './gateway.ts'
import type { BorrowedSession, CurrentWorkspace, HostCredentialState, MemoryGateway, ModelState, PluginConfig, ViewMap, ViewName, ViewState } from './gateway.ts'

export interface FakeGatewayInit {
  session?: BorrowedSession
  /** 当前项目；传 `{ status: 'loading' }` 模拟归属对照还没读到。 */
  currentWorkspace?: string | { status: 'loading' }
  views?: { [N in ViewName]?: ViewMap[N] | ViewState<ViewMap[N]> }
  /** 命令的返回；缺省一律 `{ ok: true, cmd }`。返回 Promise 可模拟进行中。 */
  respond?: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>
  /** openPath 的返回；缺省 true。 */
  openOk?: boolean
  /** setConfig 的返回；缺省 true。false 模拟宿主表单拒绝写入。 */
  configOk?: boolean
  /**
   * 不合契约的视图和回复原样交给界面，不判失败：只给测的就是「视图或回复坏了界面怎么办」的用例，用例名里写明。
   * 界面发出的命令照样按契约检查。
   */
  offContract?: true
  /** 插件配置；缺省 undefined（宿主还没给出）。 */
  config?: PluginConfig
  /** readFile 能读到的文件（绝对路径 → 全文）。 */
  files?: Record<string, string>
  /** 宿主版本和操作系统；缺省 undefined（查不到）。 */
  environment?: HostEnvironment
  /** 借来的会话的模型名；null = 拿不到模型；缺省 = 可用但不知道名字。 */
  model?: string | null
  /** 凭据库里已有的引用名状态；没列的按没设置、能写。null = 宿主没给凭据通道。 */
  credentials?: Record<string, HostCredentialState> | null
  /** 凭据写入、删除的返回；缺省 true。 */
  credentialOk?: boolean
  /** 每次写、删凭据时调用，等它返回（Promise 则等它完成）再改状态、交回结果：测试用来核对和别的写入谁先谁后。 */
  onCredentialWrite?: (write: CredentialWrite) => void | Promise<void>
}

/** 一次凭据写入或删除；set 带着写进去的测试值。 */
export type CredentialWrite = { op: 'set'; ref: string; value: string } | { op: 'unset'; ref: string }

export interface FakeGateway extends MemoryGateway {
  /** 发出过的命令，按顺序。 */
  readonly executed: Array<{ sessionId: string; command: MemoryCommand }>
  /** 每次 useSession 被问到的作用域（最近一次在最后）。 */
  readonly sessionRequests: Array<string | undefined>
  /** setConfig 写过的字段，按顺序。 */
  readonly configWrites: Array<{ field: string; value: unknown }>
  /** openPath 调用，按顺序（打开只记 path，显示目录带 action）。 */
  readonly opened: Array<{ path: string; action?: 'reveal' }>
  /** readFile 读过的路径。 */
  readonly reads: string[]
  /** 每次 useModel 被问到的会话 id（宿主实现在第一次问时发 model-info）。 */
  readonly modelRequests: string[]
  /** useFreshViews 请求刷新的会话 id：每次打开一次（宿主实现在这时发 refresh-views）。 */
  readonly freshRequests: string[]
  /** 主动重读的引用名，不含打开页面时的初始状态。 */
  readonly credentialReads: string[]
  /** 模拟另一窗口改了凭据，当前窗口到下次重读才看得到。 */
  setNextCredentialRead(result: Promise<HostCredentialState>): void
  /** 凭据写入、删除，按顺序。 */
  readonly credentialWrites: CredentialWrite[]
  setConfigValue(config: PluginConfig | undefined): void
  setSession(session: BorrowedSession): void
  /** 推一份新视图（等同文件版本变化后读到新内容）；传 ViewState 可模拟 loading / missing / error。 */
  setView<N extends ViewName>(name: N, value: ViewMap[N] | ViewState<ViewMap[N]>): void
}

function toState<V>(value: V | ViewState<V> | undefined): ViewState<V> {
  if (value === undefined) return { status: 'missing' }
  if (typeof value === 'object' && value !== null && 'status' in value) return value as ViewState<V>
  return { status: 'ready', data: value as V }
}

// 界面发出的命令、respond 给的回复不合契约时记在这里：调用方是组件，失败可能被组件自己接住，
// 所以不靠抛错，由 test-setup 在每个用例结束时取走，有就让这个用例失败。
const violations: string[] = []

/** 取走并清空到目前为止记下的契约违规（界面发出服务端会拒收的命令、respond 给了真网关会判失败的回复）。 */
export function takeContractViolations(): string[] {
  return violations.splice(0)
}

export function createFakeGateway(init: FakeGatewayInit = {}): FakeGateway {
  const toCurrent = (value: string | undefined | { status: 'loading' }): CurrentWorkspace =>
    typeof value === 'object' ? value : { status: 'ready', workspacePath: value }
  const currentWorkspace = toCurrent(init.currentWorkspace)
  let session: BorrowedSession = init.session
    ?? { kind: 'ready', sessionId: 'fake-session', cwd: currentWorkspace.status === 'ready' ? currentWorkspace.workspacePath : undefined }
  // 已读到的视图照真网关读文件那样过一遍契约（同一个 parseView）；读取中、没有、读坏了这几种状态不是文件内容，原样放行
  const checkView = <N extends ViewName>(name: N, value: ViewMap[N] | ViewState<ViewMap[N]> | undefined): ViewState<ViewMap[N]> => {
    const state = toState(value)
    if (state.status !== 'ready' || init.offContract) return state
    const parsed = parseView(name, JSON.stringify(state.data))
    if (parsed.status === 'ready') return parsed
    throw new Error(`假网关：${name} 视图不合契约，真网关会读成 ${parsed.status}${parsed.status === 'error' ? `：${parsed.message}` : '（版本不对）'}`)
  }
  const views = new Map<ViewName, ViewState<unknown>>()
  for (const [name, value] of Object.entries(init.views ?? {})) views.set(name as ViewName, checkView(name as ViewName, value))
  let revision = 0
  const listeners = new Set<() => void>()
  const bump = () => { revision += 1; for (const fn of listeners) fn() }
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const useRevision = () => useSyncExternalStore(subscribe, () => revision)

  const executed: FakeGateway['executed'] = []
  const sessionRequests: FakeGateway['sessionRequests'] = []
  const configWrites: FakeGateway['configWrites'] = []
  const opened: FakeGateway['opened'] = []
  const reads: string[] = []
  const modelRequests: string[] = []
  const freshRequests: string[] = []
  const credentialReads: string[] = []
  let nextCredentialRead: Promise<HostCredentialState> | undefined
  const credentialWrites: CredentialWrite[] = []
  const credentials = init.credentials === null ? undefined : new Map(Object.entries(init.credentials ?? {}))
  const writeCredential = async (write: CredentialWrite) => {
    await init.onCredentialWrite?.(write)
    credentialWrites.push(write)
    if (credentials === undefined || init.credentialOk === false) return false
    credentials.set(write.ref, { configured: write.op === 'set', writable: true })
    bump()
    return true
  }
  let config = init.config
  // 各会话已知的模型状态，同宿主实现：问过（useModel 默认会问）才知道
  const models = new Map<string, ModelState>()
  // 删除状态和宿主实现同一份逻辑：同一个假网关下的几个界面共用；推来的最近删除、全部记忆视图也进去，等同宿主读到它
  const deletions = createDeletionStore()
  const settle = (name: ViewName) => {
    const view = views.get(name)
    if (view?.status !== 'ready') return
    if (name === 'deleted') deletions.settle({ name, data: view.data as ViewMap['deleted'] })
    if (name === 'library') deletions.settle({ name, data: view.data as ViewMap['library'] })
  }
  settle('library')
  settle('deleted')

  return {
    executed,
    opened,
    sessionRequests,
    configWrites,
    reads,
    modelRequests,
    freshRequests,
    credentialReads,
    setNextCredentialRead(result) { nextCredentialRead = result },
    credentialWrites,
    useCredential(ref) {
      useRevision()
      const state = credentials === undefined ? undefined : credentials.get(ref) ?? { configured: false, writable: true }
      return {
        state,
        async refresh() {
          credentialReads.push(ref)
          const result = nextCredentialRead
          nextCredentialRead = undefined
          if (result !== undefined) {
            credentials?.set(ref, await result)
            bump()
          }
        },
        async set(value) { return writeCredential({ op: 'set', ref, value }) },
        async unset() { return writeCredential({ op: 'unset', ref }) },
      }
    },
    setConfigValue(next) { config = next; bump() },
    useConfig() {
      useRevision()
      return config
    },
    async setConfig(field, value) {
      configWrites.push({ field, value })
      return init.configOk ?? true
    },
    async readFile(_sessionId, path) {
      reads.push(path)
      return init.files?.[path]
    },
    setSession(next) { session = next; bump() },
    setView(name, value) {
      views.set(name, checkView(name, value))
      settle(name)
      bump()
    },
    useSession(workspacePath) {
      useRevision()
      sessionRequests.push(workspacePath)
      return session
    },
    useModel(borrowed, options) {
      useRevision()
      const sessionId = borrowed.kind === 'ready' ? borrowed.sessionId : undefined
      const isAsking = sessionId !== undefined && options?.shouldAsk !== false
      const answer: ModelState = init.model === null ? { status: 'unavailable' } : { status: 'ready', model: init.model }
      // 问到的结果记下来，只读不问的地方随后读到（宿主实现在 model-info 回来后通知）
      useEffect(() => {
        if (!isAsking || models.has(sessionId)) return
        models.set(sessionId, answer)
        bump()
      })
      if (sessionId === undefined) return { status: 'unknown' }
      if (!isAsking) return models.get(sessionId) ?? { status: 'unknown' }
      modelRequests.push(sessionId)
      return answer
    },
    useCurrentWorkspace() {
      useRevision()
      return currentWorkspace
    },
    useView(borrowed, name) {
      useRevision()
      if (borrowed.kind === 'none') return { status: 'idle' }
      return (views.get(name) ?? { status: 'missing' }) as ViewState<ViewMap[typeof name]>
    },
    useProjectNames() {
      useRevision()
      return session.kind === 'none' ? undefined : viewData((views.get('projects') ?? { status: 'missing' }) as ViewState<ViewMap['projects']>)?.projects
    },
    useFreshViews(borrowed) {
      const sessionId = borrowed.kind === 'ready' ? borrowed.sessionId : undefined
      const isRequested = useRef(false)
      useEffect(() => {
        if (sessionId === undefined || isRequested.current) return
        isRequested.current = true
        freshRequests.push(sessionId)
      }, [sessionId])
    },
    async execute(sessionId, command) {
      executed.push({ sessionId, command })
      // 照服务端：命令按整行文本解析，解析不过回 invalid-args，什么都不做
      const sent = parseMemoryCommand(encodeMemoryCommand(command).slice(COMMAND_PREFIX.length))
      if (!sent.ok) {
        violations.push(`界面发出的 ${command.cmd} 服务端会拒收：${sent.detail}`)
        return { ok: false, cmd: command.cmd, code: 'invalid-args', detail: sent.detail }
      }
      const raw = await (init.respond?.(command) ?? { ok: true, cmd: command.cmd })
      if (init.offContract) {
        deletions.record(command, raw)
        return raw
      }
      // 照真网关的 decodeExecution：回复按 JSON 文本过契约，不合的当失败交回、原文进 detail。不直接调它，是因为这里还要记下哪个字段不合
      const text = JSON.stringify(raw)
      const decoded = memoryCommandResultSchema.safeParse(JSON.parse(text))
      if (!decoded.success) violations.push(`respond 给 ${command.cmd} 的回复不合契约：${decoded.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`)
      const result: MemoryCommandResult = decoded.success ? decoded.data : { ok: false, cmd: command.cmd, code: 'failed', detail: text }
      deletions.record(command, result)
      return result
    },
    useDeletions() {
      return useSyncExternalStore(deletions.subscribe, deletions.get)
    },
    async readEnvironment() { return init.environment },
    async openPath(path, action) {
      opened.push(action === 'reveal' ? { path, action } : { path })
      return init.openOk ?? true
    },
  }
}
