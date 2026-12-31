/**
 * 网关的 DSH 实现：借会话、订阅视图文件、选命令走哪条通道。组件不引这个文件，只有入口用它建网关。
 *
 * 数据通道：视图是 `<memoryRoot>/.state/gui/*.json`，经文件资源订阅版本、版本变了再读；
 * 动作是 `/memory` 会话命令。浏览器半侧不知道 memoryRoot：首次需要时借会话发一次 `info`，结果缓存到 localStorage；
 * 视图文件不存在、或读到不认识的版本（旧插件写的）时再发一次 `refresh-views` 让服务端生成；用的是缓存的根、刷新后还读不到时再问一次 `info`（根可能换了）。
 * 缓存根的同时记下当时配置里的 memoryRoot；宿主给了配置服务、且配置值和记下的不一样（用户改了存储位置，旧目录里
 * 视图文件还在，靠「读不到」发现不了）时丢掉缓存，按首次进入重来。没有配置服务时不比对。
 * 只有两态：一个会话都没有 → none；有会话（历史或在跑，宿主会自动 resume 冷会话）→ ready。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import {
  MEMORY_RPC_CHANNEL, MEMORY_RPC_ENVIRONMENT, MEMORY_RPC_PING, MEMORY_RPC_RUN, encodeMemoryCommand, hostEnvironmentSchema,
  memoryCommandResultSchema, isViewRewrittenAfterFailure,
  type DeletedView, type LibraryView, type MemoryCommandResult,
} from '../../../src/gui/contract.ts'
import { pickSession, selectedSessionId } from './session-pick.ts'
import type {
  BindGateway, CommandExecution, ConfigForm, ConfigFormSnapshot, HostContext, RemoteResult,
} from './host.ts'
import { createDeletionStore } from '../../deletions.ts'
import {
  COMMAND_PREFIX, OWN_CHANNEL_ONLY, parseView, viewData, viewPath, VIEWS,
  type CurrentWorkspace, type ExecutionResult, type FailedResult, type HostCredentialState, type MemoryGateway, type ModelState, type NotRunReason,
  type ViewMap, type ViewName, type ViewState,
} from '../../gateway.ts'
import { NS, type LocaleKey } from '../../locales.ts'
import { workspaceOf, type AttributionMaps, type BorrowedSession } from '../../session-pick.ts'
import { configuredRoot, ENTRY_ID, toPluginConfig } from './settings/config.ts'

// —— 纯函数（宿主实现用，单测直接测） ——

/** 通道探活连着两次没走完时，这一次失败用的错误码（客户端自己给的，宿主不会回）。 */
export const PROBE_INCOMPLETE = 'client/probe-incomplete'

/**
 * 请求发出之后连接断了（抛错），或转成任务的命令结果取不回来时用的错误码（客户端自己给的）：命令可能已经在服务端做完，
 * 解码成 outcome-unknown。探活没走完不算（那时什么都还没发出去，见 PROBE_INCOMPLETE）。
 */
export const CONNECTION_LOST = 'thrown'

/** 按错误码认，不看原话。 */
const NOT_RUN_CODES: ReadonlyMap<string, NotRunReason> = new Map([
  ['session/writer-held', 'writer-held'],
  ['session/agent-busy', 'agent-busy'],
  [PROBE_INCOMPLETE, 'probe-incomplete'],
])

function failed(detail: string, cmd?: string): FailedResult {
  return { ok: false, code: 'failed', detail, ...(cmd === undefined ? {} : { cmd }) }
}

/** 宿主执行结果 → 契约结果。命令处理器成功、失败都回契约 JSON；不是契约 JSON 的原文进 detail。 */
export function decodeExecution(cmd: string, r: RemoteResult<CommandExecution | undefined>): ExecutionResult {
  if (!r.ok) {
    if (r.error.code === CONNECTION_LOST) return { ok: false, cmd, code: 'outcome-unknown' }
    const notRun = NOT_RUN_CODES.get(r.error.code)
    return { ...failed(`${r.error.code}: ${r.error.message}`, cmd), ...(notRun === undefined ? {} : { notRun }) }
  }
  if (r.value === undefined) return failed('no command result', cmd)
  const text = r.value.result.text ?? ''
  let json: unknown
  try { json = JSON.parse(text) } catch { return failed(text, cmd) }
  const parsed = memoryCommandResultSchema.safeParse(json)
  return parsed.success ? parsed.data : failed(text, cmd)
}

/** 与宿主 sessionFileAddress 同一语法：逐段 encodeURIComponent，绝对路径的前导 / 留成空段。 */
export function fileAddress(sessionId: string, path: string): string {
  const enc = (s: string) => encodeURIComponent(s).replace(/%3A/gi, ':')
  return `dsh-resource://file/session/${enc(sessionId)}/${path.replace(/\\/g, '/').split('/').map(enc).join('/')}`
}

// —— 宿主实现 ——

export const MEMORY_ROOT_KEY = 'dsh-plastic-memory.gui.memoryRoot'
/** 缓存 memoryRoot 时配置里写的 memoryRoot（原样，空 = 默认位置）。 */
export const MEMORY_ROOT_CONFIG_KEY = 'dsh-plastic-memory.gui.memoryRootConfig'

interface ConfigBinding {
  form: ConfigForm | undefined
  get: () => ConfigFormSnapshot | undefined
  subscribe: (fn: () => void) => () => void
}

const NO_CONFIG: ConfigBinding = { form: undefined, get: () => undefined, subscribe: () => () => {} }

type ConfigFormsService = NonNullable<HostContext['configForms']>

/**
 * refreshes：refresh-views 成功的次数。文件资源起步就是 not-found 时，宿主在文件写出后未必再推一帧，靠它触发重读。
 * isRefreshFailed：最近一次 refresh-views 失败，版本不认识的视图不再等重写、直接显示过时。
 */
interface RootState { memoryRoot?: string; error?: string; refreshes: number; isRefreshFailed?: boolean }

/** ownChannelOnly：命令里带着还没保存的 key，通道不通时不借会话执行（借会话会在对话里留下命令原文）。 */
type RunLine = (sessionId: string, line: string, ownChannelOnly?: boolean) => Promise<RemoteResult<CommandExecution | undefined>>
type RpcCaller = NonNullable<HostContext['connection']>['rpc']

/** 通道的返回 → 命令执行结果的形状（之后和借会话执行命令走同一套解码）。形状不对按失败。 */
function decodeRpc(r: RemoteResult<unknown>): RemoteResult<CommandExecution | undefined> {
  if (!r.ok) return r
  const result = (r.value as { result?: { kind?: unknown; text?: unknown } } | null)?.result
  if ((result?.kind !== 'success' && result?.kind !== 'error') || (result.text !== undefined && typeof result.text !== 'string')) {
    return { ok: false, error: { code: 'bad-response', message: 'unexpected response from the memory channel' } }
  }
  return { ok: true, value: { commandId: '', result: result as CommandExecution['result'] } }
}

/** 领取失败之后隔多久再取：给断线、宿主正在重启留一点时间。 */
const CLAIM_RETRY_MS = 2_000
/** 连续几次领取没成就放弃（中间收到有效的 pending 清零）。 */
const CLAIM_ATTEMPTS = 3

const connectionLost = (message: string): RemoteResult<CommandExecution | undefined> => ({ ok: false, error: { code: CONNECTION_LOST, message } })

/** 命令处理器回应的正文按 JSON 解开；不是 JSON 为 undefined。 */
function jsonOf(r: RemoteResult<CommandExecution | undefined>): unknown {
  if (!r.ok || r.value === undefined) return undefined
  try { return JSON.parse(r.value.result.text ?? '') } catch { return undefined }
}

/** 命令处理器的回应 → 契约结果；不是契约 JSON 为 undefined。 */
const resultOf = (r: RemoteResult<CommandExecution | undefined>): MemoryCommandResult | undefined => memoryCommandResultSchema.safeParse(jsonOf(r)).data

/** 首个回应是不是「还在做」：是就给凭据，码是 pending 却没带凭据为 null，不是为 undefined。 */
function pendingJobOf(r: RemoteResult<CommandExecution | undefined>): string | null | undefined {
  const json = jsonOf(r)
  if ((json as { code?: unknown } | undefined)?.code !== 'pending') return undefined
  const result = memoryCommandResultSchema.safeParse(json).data
  return result !== undefined && !result.ok ? result.jobId! : null
}

/** 等 work 落定，连接撤下（网关卸载）就提前结束；卸载监听只挂这一轮，结束就摘掉。 */
async function untilUnloaded<T>(work: Promise<T>, unloaded: AbortSignal): Promise<T | 'unloaded'> {
  if (unloaded.aborted) return 'unloaded'
  let onUnload = () => {}
  const unloading = new Promise<'unloaded'>((resolve) => { onUnload = () => { resolve('unloaded') } })
  unloaded.addEventListener('abort', onUnload, { once: true })
  try {
    return await Promise.race([work, unloading])
  } finally {
    unloaded.removeEventListener('abort', onUnload)
  }
}

/**
 * 转成任务的命令：用发首个请求的那个通道接着发 await-job，直到拿到原命令的结果。拿到了就包成命令执行结果的形状交回，
 * 之后和普通命令走同一套解码；凭据查不到、连续 CLAIM_ATTEMPTS 次领取没成、或者连接撤下（网关卸载），回 CONNECTION_LOST。
 * 领取没成（调用抛错、宿主入口回失败、回应解不开或不合契约、回的 pending 不是这个凭据）只说明这次领取，不拿来判断原命令。
 */
async function awaitJob(caller: RpcCaller, unloaded: AbortSignal, sessionId: string, jobId: string): Promise<RemoteResult<CommandExecution | undefined>> {
  const input = encodeMemoryCommand({ cmd: 'await-job', jobId }).slice(COMMAND_PREFIX.length).trimStart()
  // 调用、解码、按契约校验都算这次领取：哪一步抛错都是领取没成
  const claim = async () => resultOf(decodeRpc(await caller.call(MEMORY_RPC_CHANNEL, MEMORY_RPC_RUN, { sessionId, input })))
  const lost = () => connectionLost(`job ${jobId}: the memory channel was unloaded`)
  let failures = 0
  while (!unloaded.aborted) {
    const result = await untilUnloaded(claim().catch(() => undefined), unloaded)
    if (result === 'unloaded') return lost()
    if (result?.ok === true && result.cmd === 'await-job') {
      const original = result.result as MemoryCommandResult
      return { ok: true, value: { commandId: '', result: { kind: original.ok ? 'success' : 'error', text: JSON.stringify(original) } } }
    }
    if (result?.ok === false && result.code === 'job-gone') return connectionLost(`job ${jobId} is gone`)
    if (result?.ok === false && result.code === 'pending' && result.jobId === jobId) {
      failures = 0
      continue
    }
    if (++failures >= CLAIM_ATTEMPTS) return connectionLost(`job ${jobId} could not be fetched`)
    let timer: ReturnType<typeof setTimeout> | undefined
    await untilUnloaded(new Promise((resolve) => { timer = setTimeout(resolve, CLAIM_RETRY_MS) }), unloaded)
    clearTimeout(timer)
  }
  return lost()
}

/**
 * info、refresh-views 因会话被占用、正忙而没执行（宿主刚重启时页面和左栏图标同时恢复同一个会话，抢输的一方被拒）：
 * 隔 SESSION_RETRY_MS 对同一会话再发，最多再发 SESSION_RETRIES 次，期间视图仍是读取中；info 发完仍不行，视图显示 SESSION_RETRY_TEXT 的说法。
 * 取值是推断：抢的窗口是宿主恢复一个冷会话的时间（百毫秒量级），一秒够；三次给慢机器留余量。
 */
const SESSION_RETRY_TEXT = {
  'writer-held': 'view.error.writerHeld',
  'agent-busy': 'view.error.agentBusy',
} as const satisfies Partial<Record<NotRunReason, LocaleKey>>
type SessionRetryReason = keyof typeof SESSION_RETRY_TEXT
const isSessionRetryReason = (reason: NotRunReason | undefined): reason is SessionRetryReason => reason !== undefined && reason in SESSION_RETRY_TEXT
const SESSION_RETRY_MS = 1_000
const SESSION_RETRIES = 3

/**
 * memoryRoot：localStorage 有就用；没有就借会话发一次 info（并发请求合并成一条），再发一次 refresh-views。
 * info 失败后同一会话不再重试（两个挂着不同会话的视图不能来回触发），换了会话可以试一次；会话被占用、正忙的先按上面再问几次，问完仍不行才算失败，错误换成本地说法。
 * 缓存的根在刷新后仍读不到视图时，由 revalidate 再问一次。refresh-views 带回的根和手上的不同（配置没变、服务端换了位置）时直接换过去。
 */
function createRootStore(run: RunLine, notRunText: (reason: SessionRetryReason) => string, isDisposed: () => boolean) {
  let state: RootState = { refreshes: 0 }
  let isCached = false
  /** 缓存的根对应的配置值；undefined = 不知道（旧缓存没记，或拿到根时配置还没到）。 */
  let cachedConfig: string | undefined
  /** 最近一次看到的配置值。 */
  let liveConfig: string | undefined
  /** 根是这个页面生命周期里从服务端拿到的（不是 localStorage 里的旧值）。 */
  let isFresh = false
  try {
    const saved = localStorage.getItem(MEMORY_ROOT_KEY)
    if (saved) { state = { ...state, memoryRoot: saved }; isCached = true }
    cachedConfig = localStorage.getItem(MEMORY_ROOT_CONFIG_KEY) ?? undefined
  } catch { /* 存储不可用：每次进入发一次 info */ }
  const listeners = new Set<() => void>()
  let infoInflight = false
  const failedSessions = new Set<string>()
  let refreshed = false
  let refreshing = false
  /** syncConfig 丢掉根的次数：之前发出的 refresh-views 回来时对不上就不算数，等着的重发也不再发。 */
  let rootResets = 0
  const set = (next: RootState) => { state = next; for (const fn of listeners) fn() }
  const rememberConfig = (configured: string | undefined) => {
    cachedConfig = configured
    try {
      if (configured === undefined) localStorage.removeItem(MEMORY_ROOT_CONFIG_KEY)
      else localStorage.setItem(MEMORY_ROOT_CONFIG_KEY, configured)
    } catch { /* 只在本页生效 */ }
  }
  const remember = (memoryRoot: string) => {
    try { localStorage.setItem(MEMORY_ROOT_KEY, memoryRoot) } catch { /* 只在本页生效 */ }
    rememberConfig(liveConfig)
    isFresh = true
    set({ ...state, memoryRoot, error: undefined })
  }
  /**
   * 发一次 refresh-views：成功后刷新次数加一（挂着的视图据此重读），失败了 ensureViews 下次再试。
   * 会话被占用、正忙时按 SESSION_RETRY_MS 对同一会话再发，期间 refreshed、refreshing 保持为真，别处不另发，过旧的视图仍是读取中。
   * 发出之后根被 syncConfig 丢掉：回来的结果是旧根的，不改新根的状态，也不再发。
   */
  const refresh = (sessionId: string) => {
    refreshed = true
    refreshing = true
    if (state.isRefreshFailed === true) set({ ...state, isRefreshFailed: false })
    const resets = rootResets
    const send = (retriesLeft: number) => void run(sessionId, encodeMemoryCommand({ cmd: 'refresh-views' })).then((r) => {
      if (resets !== rootResets) return
      const result = decodeExecution('refresh-views', r)
      if (!result.ok && isSessionRetryReason(result.notRun) && retriesLeft > 0) {
        // 等的时候根被丢掉，或插件已卸载（通道撤了，再发会借会话执行、在对话里留下命令）：不再发
        setTimeout(() => { if (resets === rootResets && !isDisposed()) send(retriesLeft - 1) }, SESSION_RETRY_MS)
        return
      }
      refreshing = false
      if (result.ok) {
        // 根是服务端刚给的，换过去之后视图仍缺失也不用再复核
        if (result.memoryRoot !== undefined && result.memoryRoot !== state.memoryRoot) { isCached = false; remember(result.memoryRoot) }
        set({ ...state, refreshes: state.refreshes + 1 })
      }
      else { refreshed = false; set({ ...state, isRefreshFailed: true }) }
    })
    send(SESSION_RETRIES)
  }
  const store = {
    get: () => state,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    /** 配置里的 memoryRoot（宿主还没给出或不服务配置时为 undefined，不比对）。和缓存时的值不同就丢掉缓存，useView 随后按首次进入发 info。 */
    syncConfig(configured: string | undefined) {
      if (configured === undefined) return
      liveConfig = configured
      if (state.memoryRoot === undefined || configured === cachedConfig) return
      // 根是本页刚问到的、当时配置还没到：配置值补记上，不再问
      if (isFresh && cachedConfig === undefined) { rememberConfig(configured); return }
      isCached = false
      isFresh = false
      refreshed = false
      // 旧根那条 refresh-views（在途或等着再发）作废，回来时不再清 refreshing：在这里清，
      // 新根若由缓存根的复核拿到（不经 ensureViews），之后打开记忆页照常能发
      refreshing = false
      rootResets++
      failedSessions.clear()
      try { localStorage.removeItem(MEMORY_ROOT_KEY) } catch { /* 只在本页生效 */ }
      rememberConfig(undefined)
      set({ ...state, memoryRoot: undefined, error: undefined })
    },
    ensureRoot(sessionId: string) {
      if (state.memoryRoot !== undefined || infoInflight || failedSessions.has(sessionId)) return
      infoInflight = true
      const ask = (retriesLeft: number) => void run(sessionId, encodeMemoryCommand({ cmd: 'info' })).then((r) => {
        const result = decodeExecution('info', r)
        const retryReason = !result.ok && isSessionRetryReason(result.notRun) ? result.notRun : undefined
        if (retryReason !== undefined && retriesLeft > 0) {
          // 等的时候根已经从别处拿到（缓存的根复核回来了），或插件已卸载（通道撤了，再问会借会话执行、在对话里留下命令）：不再问
          setTimeout(() => { if (state.memoryRoot === undefined && !isDisposed()) ask(retriesLeft - 1); else infoInflight = false }, SESSION_RETRY_MS)
          return
        }
        infoInflight = false
        if (result.ok && result.info !== undefined) {
          remember(result.info.memoryRoot)
          store.ensureViews(sessionId)
        } else if (state.memoryRoot === undefined) { // 问的时候根已经从别处拿到：这次失败不盖掉它
          failedSessions.add(sessionId)
          set({ ...state, error: result.ok ? 'info returned no paths' : retryReason !== undefined ? notRunText(retryReason) : (result.detail ?? result.code) })
        }
      })
      ask(SESSION_RETRIES)
    },
    /** 缓存的根刷新后仍读不到视图：再发一次 info（每个页面生命周期一次），根变了就换掉缓存，视图跟着换路径。 */
    revalidate(sessionId: string) {
      if (!isCached) return
      isCached = false
      void run(sessionId, encodeMemoryCommand({ cmd: 'info' })).then((r) => {
        const result = decodeExecution('info', r)
        if (result.ok && result.info !== undefined && result.info.memoryRoot !== state.memoryRoot) remember(result.info.memoryRoot)
      })
    },
    /** 让服务端把视图文件写出来：首次拿到 memoryRoot 之后、视图文件缺失或版本不认识时，每个页面生命周期成功一次；同一时间只发一条，失败了下次再试。 */
    ensureViews(sessionId: string) {
      if (refreshed) return
      refresh(sessionId)
    },
    /** 记忆页打开：根已知就再刷新一次（这次页面里刷新过也发）；根还没问到时由拿到根之后的 ensureViews 发；正在刷新时不重复发。 */
    refreshOnOpen(sessionId: string) {
      if (state.memoryRoot === undefined || refreshing) return
      refresh(sessionId)
    },
  }
  return store
}

const MODEL_UNKNOWN: ModelState = Object.freeze({ status: 'unknown' })

/** 各会话的模型：第一次用到时问一次 model-info，几处同时用只发一条，结果记到页面关掉。 */
function createModelStore(run: RunLine) {
  const states = new Map<string, ModelState>()
  const listeners = new Set<() => void>()
  return {
    get: (sessionId: string | undefined) => (sessionId === undefined ? undefined : states.get(sessionId)) ?? MODEL_UNKNOWN,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn) } },
    probe(sessionId: string) {
      if (states.has(sessionId)) return
      states.set(sessionId, MODEL_UNKNOWN)
      void run(sessionId, encodeMemoryCommand({ cmd: 'model-info' })).then((r) => {
        const result = decodeExecution('model-info', r)
        // 别的失败（宿主出错、旧插件不认这条命令）不当成拿不到模型：「生成修改」照常可点，真拿不到时生成会写原因
        states.set(sessionId, result.ok ? { status: 'ready', model: result.model }
          : result.code === 'llm-unavailable' ? { status: 'unavailable' } : { status: 'ready', model: undefined })
        for (const fn of listeners) fn()
      })
    },
  }
}

interface ReadState<V> { key: string; trigger: string; view: ViewState<V> }

/**
 * 宿主的调用方把非 2xx 的回应抛成错误，消息以 `: HTTP <状态码>` 结尾。404、405 是宿主那一半没注册上；
 * 别的状态码（登录失效、宿主正在重启、处理出错）和别的抛错（请求被中断、没发出去，或回应解不开）说明不了它在不在。
 */
const NOT_SERVED = /: HTTP 40[45]$/

/**
 * 文件位置按宿主认得的写法传：查得到带冒号的服务名就传 `{ path }`，查不到就传路径字符串。
 * 每次读取时现查，不用 `ctx.inject` 记下结果：它的回调晚于同步启动段，第一次读取会认错宿主。
 */
function workspaceLocation(ctx: HostContext, path: string) {
  return ctx.get('remote:workspaceFiles') !== undefined ? { path } : path
}

/** 视图是单行 JSON，超过文本上限时无法按行续读。 */
async function readViewText(ctx: HostContext, sessionId: string, path: string): Promise<RemoteResult<{ text: string }>> {
  const location = workspaceLocation(ctx, path)
  const r = await ctx.remote.workspaceFiles.read(sessionId, location, {})
  if (r.ok || r.error.code !== 'workspace-file/too-large') return r
  const bytes = await ctx.remote.workspaceFiles.readBytes!(sessionId, location, {})
  return bytes.ok ? { ok: true, value: { text: new TextDecoder().decode(bytes.value.data) } } : bytes
}

/**
 * 宿主网关。共享状态（memoryRoot、删除状态）在外层闭包里；每个插件实例只建一份（apply 里），所有插槽根共用，
 * 每个插槽根组件用自己的标准 props 绑定：`const gateway = useMemo(() => bind(props), [props.useSessions, props.useResource])`。
 */
export function createHostGateway(ctx: HostContext): BindGateway {
  const viaCommand: RunLine = async (sessionId, line) => {
    try {
      return await ctx.remote.commands.execute(sessionId, line, [])
    } catch (err) {
      return connectionLost(String(err))
    }
  }
  // 连接服务是可选的：就位时记下，离开时清掉（同下面的 configForms）。每个连接探一次通道通不通，探出结论才记住：
  // 宿主那一半没注册上时请求得到 404 或 405、调用抛错，和回了失败一样算探不通，这个连接之后都借会话执行命令；
  // 请求被中断、没发出去（页面正在卸载、断线）、回了别的状态码或回应解不开，说明不了通不通：当场再探一次，还是没走完就不记、也不改走命令，下一次动作重新探
  let rpc: RpcCaller | undefined
  /** 当前连接撤下时 abort：在等任务结果的领取跟着停。 */
  let rpcUnloaded: AbortSignal | undefined
  let reachable: Promise<'up' | 'down' | 'unknown'> | undefined
  const ping = (caller: RpcCaller) => caller.call(MEMORY_RPC_CHANNEL, MEMORY_RPC_PING, {}).then(
    r => r.ok ? 'up' as const : 'down' as const,
    (err: unknown) => err instanceof Error && NOT_SERVED.test(err.message) ? 'down' as const : 'unknown' as const,
  )
  const probe = async (caller: RpcCaller) => {
    const first = await ping(caller)
    return first === 'unknown' ? await ping(caller) : first
  }
  ctx.inject(['connection'], (scope) => {
    scope.effect(() => {
      const caller = scope.connection.rpc
      const unload = new AbortController()
      rpc = caller
      rpcUnloaded = unload.signal
      reachable = undefined
      return () => { unload.abort(); if (rpc !== caller) return; rpc = undefined; rpcUnloaded = undefined; reachable = undefined }
    })
  })
  /**
   * 面板的动作走插件自己的通道：不经过会话，对话里不留命令记录。宿主没有连接服务、或通道探不通时才借会话执行命令。
   * 通道通着之后的失败不改走命令：那一次可能已经在服务端执行了。
   */
  const route: RunLine = async (sessionId, line, ownChannelOnly) => {
    const caller = rpc
    const unloaded = rpcUnloaded
    const fallback = () => ownChannelOnly === true
      ? Promise.resolve({ ok: false as const, error: { code: OWN_CHANNEL_ONLY, message: 'memory channel is not available' } })
      : viaCommand(sessionId, line)
    if (caller === undefined || unloaded === undefined) return await fallback()
    const probing = reachable ??= probe(caller)
    const channel = await probing
    if (channel === 'unknown') {
      if (reachable === probing) reachable = undefined
      return { ok: false, error: { code: PROBE_INCOMPLETE, message: 'memory channel probe did not complete' } }
    }
    if (channel === 'down') return await fallback()
    let first: RemoteResult<CommandExecution | undefined>
    try {
      first = decodeRpc(await caller.call(MEMORY_RPC_CHANNEL, MEMORY_RPC_RUN, { sessionId, input: line.slice(COMMAND_PREFIX.length).trimStart() }))
    } catch (err) {
      return connectionLost(String(err))
    }
    // 跑得久的命令先回 pending：接着等它的结果，当作这次的结果交回
    const jobId = pendingJobOf(first)
    if (jobId === undefined) return first
    return jobId === null ? connectionLost('pending without a job id') : await awaitJob(caller, unloaded, sessionId, jobId)
  }
  /** 结果不明（连接断了）：挂着的视图都重读一次已有的文件，以视图为准；不请服务端重写，也不重发命令。 */
  const run: RunLine = async (sessionId, line, ownChannelOnly) => {
    const r = await route(sessionId, line, ownChannelOnly)
    if (!r.ok && r.error.code === CONNECTION_LOST) notifyReads()
    return r
  }
  const deletions = createDeletionStore()
  /**
   * 本页成功执行的命令次数（含因界面落后于磁盘而失败的、改指令文件里一句的两步命令失败的：服务端同样重写了视图；
   * 也含连接断了、结果不明的：命令可能已经做完，以视图为准）。命令回结果前服务端已写好视图，
   * 但宿主的文件观察会漏掉紧挨着的第二次替换、版本停在上一版，所以它也算进读视图的触发：本页的命令一成功，挂着的视图都重读一次。
   */
  let succeeded = 0
  const succeededListeners = new Set<() => void>()
  const subscribeSucceeded = (fn: () => void) => { succeededListeners.add(fn); return () => { succeededListeners.delete(fn) } }
  const getSucceeded = () => succeeded
  const notifyReads = () => { succeeded++; for (const fn of succeededListeners) fn() }
  const execute: MemoryGateway['execute'] = async (sessionId, command) => {
    const hasKey = command.cmd === 'semantic-test' && command.apiKey !== undefined
    const result = decodeExecution(command.cmd, await run(sessionId, encodeMemoryCommand(command), hasKey))
    deletions.record(command, result)
    // 结果不明时 run 已经通知过（见上面的 run），这里不再算一次
    if (result.ok || (result.code !== 'outcome-unknown' && isViewRewrittenAfterFailure(command.cmd, result.code))) notifyReads()
    return result
  }
  let isDisposed = false
  ctx.effect(() => () => { isDisposed = true }, 'plastic-memory: gateway root retries')
  const root = createRootStore(run, reason => ctx.locale.bind(NS)(SESSION_RETRY_TEXT[reason]), () => isDisposed)
  const models = createModelStore(run)
  /**
   * 同一份视图文件、同一次触发（版本 + 刷新次数）只读一次、解析一次：几处同时挂着同一视图（每张对话交付卡一个）时共用结果。
   * 每个文件只留最近一次触发；读失败的不留，下一个来读的再试。
   */
  const viewReads = new Map<string, { trigger: string; result: Promise<ViewState<unknown>> }>()
  /** 每个视图文件最近读到的可用内容：后挂上的（切视图、换范围时重挂的列表）第一帧就拿它画，不先闪读取中，同时照常按当前版本读。 */
  const lastReads = new Map<string, ReadState<unknown>>()
  const readView = <N extends ViewName>(sessionId: string, path: string, trigger: string, name: N): Promise<ViewState<ViewMap[N]>> => {
    const cached = viewReads.get(path)
    if (cached?.trigger === trigger) return cached.result as Promise<ViewState<ViewMap[N]>>
    const result = readViewText(ctx, sessionId, path).then((r): ViewState<ViewMap[N]> => {
      const view: ViewState<ViewMap[N]> = r.ok
        ? parseView(name, r.value.text)
        : r.error.code === 'workspace-file/not-found' ? { status: 'missing' } : { status: 'error', message: `${r.error.code}: ${r.error.message}` }
      if (view.status === 'ready' && name === 'deleted') deletions.settle({ name, data: view.data as DeletedView })
      if (view.status === 'ready' && name === 'library') deletions.settle({ name, data: view.data as LibraryView })
      if (view.status === 'ready') lastReads.set(path, { key: path, trigger, view })
      else lastReads.delete(path)
      return view
    }, (err: unknown): ViewState<ViewMap[N]> => ({ status: 'error', message: String(err) }))
    const entry = { trigger, result: result as Promise<ViewState<unknown>> }
    viewReads.set(path, entry)
    void result.then((view) => { if (view.status === 'error' && viewReads.get(path) === entry) viewReads.delete(path) })
    return result
  }
  /** 按对话 id 的归属对照读不出、解析不了时改按目录认，界面上不提示，只在这里留一条日志；同一个原因不重复记。 */
  let loggedMapError: string | undefined
  const logMapError = (message: string) => {
    if (message === loggedMapError) return
    loggedMapError = message
    console.warn('[plastic-memory] 按对话 id 的归属对照读不出，改按目录判断对话属于哪个项目：', message)
  }
  // configForms 是可选服务：就位时记下，离开时清掉（根上下文没 inject 它，不能直接读）。
  // 服务可能在组件读过之后才到、或运行中换新的：每次变动递增版本号，读配置的 hook 订阅它，重新绑定新表单
  let configForms: ConfigFormsService | undefined
  let binding: ConfigBinding | undefined
  let serviceVersion = 0
  const serviceListeners = new Set<() => void>()
  const serviceChanged = () => { serviceVersion++; for (const fn of serviceListeners) fn() }
  const subscribeService = (fn: () => void) => { serviceListeners.add(fn); return () => { serviceListeners.delete(fn) } }
  const getServiceVersion = () => serviceVersion
  // 打开和定位路径：DeepSeek Harness 0.3.0 起由 remote.desktopFiles 提供，要申请才读得到；0.2.x 没有它，用 session.openWorkspacePath
  type OpenRequest = { path: string; action?: 'reveal' }
  let openOnDesktop: ((request: OpenRequest) => Promise<RemoteResult<unknown>>) | undefined
  ctx.inject(['remote.desktopFiles'], (scope) => {
    scope.effect(() => {
      const open = (request: OpenRequest) => scope.remote.desktopFiles!.open(request)
      openOnDesktop = open
      return () => { if (openOnDesktop === open) openOnDesktop = undefined }
    }, 'plastic-memory: gateway desktop files')
  })
  // 凭据库（remote.credentials）要申请才读得到；就位、离开都递增版本号，读状态的 hook 跟着重读
  type Credentials = NonNullable<HostContext['remote']['credentials']>
  let credentials: Credentials | undefined
  let credentialsVersion = 0
  const credentialListeners = new Set<() => void>()
  const credentialsChanged = () => { credentialsVersion++; for (const fn of credentialListeners) fn() }
  const subscribeCredentials = (fn: () => void) => { credentialListeners.add(fn); return () => { credentialListeners.delete(fn) } }
  const getCredentialsVersion = () => credentialsVersion
  ctx.inject(['remote.credentials'], (scope) => {
    scope.effect(() => {
      const service = scope.remote.credentials!
      credentials = service
      credentialsChanged()
      return () => { if (credentials !== service) return; credentials = undefined; credentialsChanged() }
    }, 'plastic-memory: gateway credentials')
  })
  const describeCredential = async (ref: string): Promise<HostCredentialState | undefined> => {
    try {
      const r = await credentials?.describe([ref])
      return r?.ok === true ? r.value[ref] : undefined
    } catch { return undefined }
  }
  const writeCredential = async (write: (service: Credentials) => Promise<RemoteResult<void>>): Promise<boolean> => {
    try {
      return credentials !== undefined && (await write(credentials)).ok
    } catch { return false }
  }
  ctx.inject(['configForms'], (scope) => {
    scope.effect(() => {
      const service = scope.configForms
      configForms = service
      binding = undefined
      serviceChanged()
      // 只清自己那一份：新服务先就位、旧的后离开时，不把新的清掉
      return () => { if (configForms !== service) return; configForms = undefined; binding = undefined; serviceChanged() }
    }, 'plastic-memory: gateway config form')
  })
  // 第一次用到时才向宿主要表单（get 会触发配置镜像加载）；服务在时绑定一次，订阅函数身份稳定
  const config = (): ConfigBinding => {
    if (binding !== undefined) return binding
    if (configForms === undefined) return NO_CONFIG
    const form = configForms.get(ENTRY_ID)
    binding = { form, get: () => form.getSnapshot(), subscribe: fn => form.subscribe(fn) }
    return binding
  }
  /** 配置表单当前快照：服务换了就重新绑定，订阅新表单。 */
  function useConfigSnapshot() {
    useSyncExternalStore(subscribeService, getServiceVersion)
    const { get, subscribe } = config()
    return useSyncExternalStore(subscribe, get)
  }

  return ({ useSessions, useResource }) => {
    /** isPassive：只读不催，不为它发 info / refresh-views（读的会话可能正在跑；根由页面自己的视图问到）。 */
    function useViewState<N extends ViewName>(session: BorrowedSession, name: N, isPassive: boolean): ViewState<ViewMap[N]> {
      const rootState = useSyncExternalStore(root.subscribe, root.get)
      const configSnapshot = useConfigSnapshot()
      const configured = configSnapshot?.status === 'ready' ? configuredRoot(configSnapshot.value) : undefined
      useEffect(() => { root.syncConfig(configured) }, [configured])
      const sessionId = session.kind === 'ready' ? session.sessionId : undefined
      useEffect(() => { if (!isPassive && sessionId !== undefined) root.ensureRoot(sessionId) }, [isPassive, sessionId, rootState])
      const path = sessionId !== undefined && rootState.memoryRoot !== undefined ? viewPath(rootState.memoryRoot, name, sessionId) : undefined
      const stat = useResource(sessionId !== undefined && path !== undefined ? fileAddress(sessionId, path) : '')
      const version = stat.status === 'live' ? stat.value?.version : undefined
      const isMissing = stat.status === 'failed' && stat.failure?.code === 'workspace-file/not-found'
      // 缺失、版本不认识时，只为 refresh-views 写得出的视图请服务端重写
      const isRegenerable = !isPassive && VIEWS[name].isRewritable
      useEffect(() => { if (isRegenerable && sessionId !== undefined && isMissing) root.ensureViews(sessionId) }, [isRegenerable, sessionId, isMissing])
      // 读到的内容按文件认，不按经哪个会话读：借来的会话中途换了（它开始跑一轮、换了更新的会话），全局视图还是同一个文件，
      // 沿用已读到的内容，不回到读取中（否则整页列表重挂，卡片上正在进行的编辑、生成都丢了）；「这次对话」视图的路径带会话 id，换会话照样重读
      const key = path ?? ''
      // 有版本按版本读，refresh-views 或本页的命令成功后也重读一次（宿主推新版本之前、或漏推时先读到重写的内容）；
      // 资源还停在 not-found、但 refresh-views 已写过文件时，按刷新次数直接读一次；宿主之后未必再推版本，命令成功后同样重读
      const commands = useSyncExternalStore(subscribeSucceeded, getSucceeded)
      const trigger = version !== undefined ? `${version}#${rootState.refreshes}#${commands}` : isMissing && rootState.refreshes > 0 ? `refresh:${rootState.refreshes}#${commands}` : undefined
      const [read, setRead] = useState(() => (path === undefined ? undefined : lastReads.get(path)) as ReadState<ViewMap[N]> | undefined)
      // 刷新后仍读不到才说明缓存的根可能过期；刷新本来就写不出的视图仍缺失是常态，不据此再问 info
      const isStillMissing = isMissing && trigger !== undefined && read?.key === key && read.trigger === trigger && read.view.status === 'missing'
      useEffect(() => { if (isRegenerable && sessionId !== undefined && isStillMissing) root.revalidate(sessionId) }, [isRegenerable, sessionId, isStillMissing])
      // 版本不认识（旧插件写的、或刷新前留下的）：可重写的视图请服务端重写一次，这次页面里已全量重写过就不再发；
      // 重写完重读，仍不认识才显示过时。不轮询
      const isOutdated = read !== undefined && read.key === key && read.view.status === 'outdated'
      useEffect(() => { if (isRegenerable && sessionId !== undefined && isOutdated) root.ensureViews(sessionId) }, [isRegenerable, sessionId, isOutdated])
      const isAwaitingRewrite = isRegenerable && isOutdated
        && (rootState.refreshes === 0 ? rootState.isRefreshFailed !== true : read.trigger !== trigger)
      useEffect(() => {
        if (sessionId === undefined || path === undefined || trigger === undefined) return
        let live = true
        void readView(sessionId, path, trigger, name).then((view) => { if (live) setRead({ key, trigger, view }) })
        return () => { live = false }
      }, [sessionId, path, trigger, key, name])

      const statError = stat.status === 'failed' && !isMissing ? `${stat.failure?.code}: ${stat.failure?.message}` : undefined
      const readError = read?.key === key && read.view.status === 'error' ? read.view.message : undefined
      const mapError = name === 'sessionWorkspaces' ? statError ?? readError : undefined
      useEffect(() => { if (mapError !== undefined) logMapError(mapError) }, [mapError])

      if (sessionId === undefined) return { status: 'idle' }
      if (rootState.error !== undefined) return { status: 'error', message: rootState.error }
      // 根还没问到：还在读（不看空地址的资源状态）
      if (path === undefined) return { status: 'loading' }
      if (stat.status === 'failed') {
        if (statError !== undefined) return { status: 'error', message: statError }
        // 只认这次刷新触发的读：文件删掉后不拿旧内容顶上
        return read !== undefined && read.key === key && read.trigger === trigger ? read.view : { status: 'missing' }
      }
      if (isAwaitingRewrite) return { status: 'loading' }
      // 同一文件的新版本还在读时先留着旧内容
      return read !== undefined && read.key === key ? read.view : { status: 'loading' }
    }

    /** 和借哪个会话无关的视图（只读不催）：经选中的会话、没有就经最近的会话读，借会话的结果不会反过来改变读法。 */
    function useSharedView<N extends ViewName>(name: N): ViewState<ViewMap[N]> {
      const anchor = useSessions((s) => {
        const picked = pickSession(s, undefined)
        return picked.kind === 'ready' ? picked.sessionId : undefined
      })
      const session = useMemo<BorrowedSession>(
        () => anchor === undefined ? { kind: 'none' } : { kind: 'ready', sessionId: anchor, cwd: undefined }, [anchor])
      return useViewState(session, name, true)
    }

    /** 两份归属对照，由服务端在解析会话归属时写出；没读到的不带，判断时按路径。isLoading：认 sessionId 这场对话要用的还在读。 */
    function useAttributionMaps(sessionId?: string): { maps: AttributionMaps; isLoading: boolean } {
      const byCwd = useSharedView('workspaces')
      const bySession = useSharedView('sessionWorkspaces')
      const workspaces = viewData(byCwd)?.cwds
      const sessionWorkspaces = viewData(bySession)?.sessions
      const maps = useMemo(() => ({ workspaces, sessionWorkspaces }), [workspaces, sessionWorkspaces])
      const isKnown = sessionId !== undefined && sessionWorkspaces?.[sessionId] !== undefined
      return { maps, isLoading: bySession.status === 'loading' || (!isKnown && byCwd.status === 'loading') }
    }

    return {
      execute,
      useDeletions() {
        return useSyncExternalStore(deletions.subscribe, deletions.get)
      },
      useModel(session, options) {
        const sessionId = session.kind === 'ready' ? session.sessionId : undefined
        const shouldAsk = options?.shouldAsk !== false
        const state = useSyncExternalStore(models.subscribe, () => models.get(sessionId))
        useEffect(() => { if (sessionId !== undefined && shouldAsk) models.probe(sessionId) }, [sessionId, shouldAsk])
        return state
      },
      useConfig() {
        const snapshot = useConfigSnapshot()
        return useMemo(() => snapshot?.status === 'ready' ? toPluginConfig(snapshot.value) : undefined, [snapshot])
      },
      async setConfig(field, value) {
        try { return (await config().form?.set(field, value)) ?? false } catch { return false }
      },
      async readFile(sessionId, path) {
        try {
          const r = await ctx.remote.workspaceFiles.read(sessionId, workspaceLocation(ctx, path), {})
          return r.ok ? r.value.text : undefined
        } catch { return undefined }
      },
      useCredential(ref) {
        const version = useSyncExternalStore(subscribeCredentials, getCredentialsVersion)
        const [read, setRead] = useState<{ ref: string; state: HostCredentialState | undefined }>({ ref, state: undefined })
        const [reads, setReads] = useState(0)
        useEffect(() => {
          let isCurrent = true
          void describeCredential(ref).then((state) => { if (isCurrent) setRead({ ref, state }) })
          return () => { isCurrent = false }
        }, [ref, version, reads])
        const state = read.ref === ref ? read.state : undefined
        return useMemo(() => ({
          state,
          async refresh() {
            setRead({ ref, state: await describeCredential(ref) })
          },
          async set(value) {
            const ok = await writeCredential(service => service.set(ref, value))
            setReads(n => n + 1)
            return ok
          },
          async unset() {
            const ok = await writeCredential(service => service.unset(ref))
            setReads(n => n + 1)
            return ok
          },
        }), [ref, state])
      },
      async readEnvironment() {
        try {
          const r = await rpc?.call(MEMORY_RPC_CHANNEL, MEMORY_RPC_ENVIRONMENT, {})
          return r?.ok === true ? hostEnvironmentSchema.safeParse(r.value).data : undefined
        } catch { return undefined }
      },
      async openPath(path, action) {
        try {
          const request = action === 'reveal' ? { path, action } : { path }
          const r = openOnDesktop !== undefined ? await openOnDesktop(request) : await ctx.remote.session?.openWorkspacePath?.(request)
          return r?.ok ?? false
        } catch { return false }
      },
      useSession(workspacePath) {
        const list = useSessions(s => s)
        const { maps } = useAttributionMaps()
        const picked = pickSession(list, workspacePath, maps)
        // 选择结果每次是新对象，按身份字段稳定下来，避免下游 effect 每次渲染都重跑
        const sessionId = picked.kind === 'ready' ? picked.sessionId : undefined
        const cwd = picked.kind === 'ready' ? picked.cwd : undefined
        return useMemo(() => picked.kind === 'ready' ? { ...picked, ...maps } : picked, [sessionId, cwd, maps])
      },
      useCurrentWorkspace() {
        const id = useSessions(selectedSessionId)
        const cwd = useSessions(s => id === undefined ? undefined : s.byId[id]?.cwd)
        const attribution = useAttributionMaps(id)
        const isLoading = id !== undefined && attribution.isLoading
        const workspacePath = id === undefined ? undefined : workspaceOf({ sessionId: id, cwd, ...attribution.maps })
        return useMemo<CurrentWorkspace>(() => isLoading ? { status: 'loading' } : { status: 'ready', workspacePath }, [isLoading, workspacePath])
      },
      useView(session, name) {
        return useViewState(session, name, false)
      },
      useProjectNames() {
        return viewData(useSharedView('projects'))?.projects
      },
      useFreshViews(session) {
        const sessionId = session.kind === 'ready' ? session.sessionId : undefined
        // 借来的会话中途换了不算再打开一次
        const isRequested = useRef(false)
        useEffect(() => {
          if (sessionId === undefined || isRequested.current) return
          isRequested.current = true
          root.refreshOnOpen(sessionId)
        }, [sessionId])
      },
    }
  }
}
