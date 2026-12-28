// 组件测试的渲染入口：真实的面板外壳 + 内存假网关 + 中文字典，和宿主里组件拿到的上下文同构；另有只假宿主传输的真网关夹具。
import type { ReactElement } from 'react'
import { render } from '@testing-library/react'
import { expect, onTestFinished, vi } from 'vitest'
import {
  MEMORY_RPC_PING, parseMemoryCommand, type MemoryCard, type MemoryCommand, type MemoryCommandResult,
} from '../src/gui/contract.ts'
import { createFakeGateway, type FakeGateway } from './gateway.fake.ts'
import { viewPath, type MemoryGateway, type ViewName } from './gateway.ts'
import { createHostGateway, MEMORY_ROOT_KEY } from './hosts/dsh/gateway-dsh.ts'
import type { HostContext, RemoteResult, SessionListState, SidebarHost } from './hosts/dsh/host.ts'
import { createTranslator } from './i18n.tsx'
import { zh } from './locales.ts'
import { PanelShell } from './ui/PanelShell.tsx'

export function renderInShell(ui: ReactElement, gateway: FakeGateway = createFakeGateway()) {
  return { gateway, ...render(<PanelShell gateway={gateway} t={createTranslator(zh)}>{ui}</PanelShell>) }
}

/** 界面替用户发出的命令：记忆页选着项目时自己取一次「没有工作区在用的项目」，那条只读查询不算。 */
export const actionsOf = (gateway: FakeGateway): MemoryCommand[] => gateway.executed.map(e => e.command).filter(c => c.cmd !== 'list-unlinked-projects')

/**
 * 在原型上装替身（jsdom 缺的方法如 `Element.prototype.scrollIntoView`，或只读属性如 `scrollWidth`），这条用例结束时还原：
 * 原来有自有描述符的放回原描述符，原来没有的删掉。在用例或 beforeEach 里调，不能在 beforeAll 里调。
 */
export function stubPrototype(proto: object, key: string, descriptor: PropertyDescriptor) {
  const original = Object.getOwnPropertyDescriptor(proto, key)
  Object.defineProperty(proto, key, { configurable: true, ...descriptor })
  onTestFinished(() => {
    if (original === undefined) Reflect.deleteProperty(proto, key)
    else Object.defineProperty(proto, key, original)
  })
}

/**
 * jsdom 不排版：让记忆卡原文（.pm-mc-text）报告内容高度超出可见高度，好测长记忆折叠。
 */
export function mockMemoryTextOverflow(isLong = true) {
  vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pm-mc-text') && isLong ? 500 : 0
  })
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('pm-mc-text') ? 100 : 0
  })
}

/** 2026-10-17 10:00（本机时区）。 */
export const NOW = new Date(2026, 9, 17, 10, 0).getTime()

export function memory(overrides: Partial<MemoryCard> = {}): MemoryCard {
  return {
    id: 'm1', name: 'db-in-tests', type: 'preference', scope: 'workspace', workspacePath: '/w/app',
    summary: '测试不 mock 数据库', content: '测试里不要 mock 数据库，用 testcontainers 起真实 Postgres。', tags: [],
    sourceMode: 'user-explicit', createdAt: NOW, updatedAt: new Date(2026, 8, 12).getTime(), lastConfirmedAt: NOW,
    filePath: '/m/app/db-in-tests.md',
    ...overrides,
  }
}

/** 用例自己放行的结果：什么时候成、什么时候败由用例定。 */
export function deferred<T = MemoryCommandResult>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject })
  return { promise, resolve, reject }
}

export type FakeHost = HostContext & SidebarHost

/**
 * 假的宿主插件上下文（注册类测试用）：每个服务都是 vi.fn 间谍，slots.inject 立即执行，effect 立即执行。
 * `inject` 照 cordis 语义：依赖的服务都在才执行回调（回调拿到的就是这个上下文）。
 * `get` 只认带点的服务名，和宿主 0.3.x 一样；要测服务名带冒号的宿主，用例自己换掉它。
 * overrides 按顶层键替换；`remote` 按子服务合并，只改要断言的那一个。
 */
export function fakeHostContext<E extends object = object>(
  overrides: Partial<Omit<FakeHost, 'remote'>> & { remote?: Partial<FakeHost['remote']> } & E = {} as E,
): FakeHost & E {
  const { remote, ...rest } = overrides
  const t = createTranslator(zh) as (key: string) => string
  // 服务名可以带点（remote.desktopFiles）：照 cordis 的子服务逐段取
  const serviceOf = (ctx: unknown, name: string) => name.split('.').reduce<unknown>((at, key) => (at as Record<string, unknown> | undefined)?.[key], ctx)
  return {
    inject(deps: string[], fn: (scope: HostContext) => void) {
      if (deps.every(dep => serviceOf(this, dep) !== undefined)) fn(this)
    },
    get(name: string) { return serviceOf(this, name) },
    effect: vi.fn((execute: () => () => void) => { execute() }),
    slots: {
      inject: (_name: string, fn: () => (() => void) | void) => { fn(); return () => {} },
      register: vi.fn(() => () => {}),
    },
    locale: { register: vi.fn(() => () => {}), bind: () => t, getSnapshot: () => 0, subscribe: () => () => {} },
    layout: { selectPanel: vi.fn() },
    sidebarRight: { openTab: vi.fn() },
    sidebarRightTabs: { register: vi.fn(() => () => {}) },
    pluginNavigation: { openBundle: vi.fn() },
    remote: {
      commands: { execute: vi.fn(async () => ({ ok: false as const, error: { code: 'x', message: 'x' } })) },
      workspaceFiles: { read: vi.fn(async (_sid: string, path: string) => ({ ok: false as const, error: { code: 'workspace-file/not-found', message: path } })) },
      session: { openWorkspacePath: vi.fn(async () => ({ ok: true as const, value: {} })) },
      ...remote,
    },
    ...rest,
  } as FakeHost & E
}

/** 宿主通道的一次调用（`connection.rpc.call`）。 */
export type RpcCall = (channel: string, endpoint: string, payload: unknown) => Promise<RemoteResult<unknown>>

const HOST_SESSIONS: SessionListState = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, cwd: '/w/app', updatedAt: 0, retainedBy: {} } }, phase: 'ready' }
const HOST_PROPS = {
  useSessions: <S,>(selector: (s: SessionListState) => S) => selector(HOST_SESSIONS),
  useResource: () => ({ status: 'none' as const, value: undefined, failure: undefined }),
}

/** 真网关，只假宿主的传输：没有连接服务，借会话执行命令都回这个错误。会话 s1 在 /w/app。 */
export function gatewayViaCommand(error: { code: string; message: string }): MemoryGateway {
  return createHostGateway(fakeHostContext({ remote: { commands: { execute: vi.fn(async () => ({ ok: false as const, error })) } } }))(HOST_PROPS)
}

/** 真网关，只假宿主的传输：通道的探活走 ping，执行走 run（缺省时一执行就抛错）。会话 s1 在 /w/app。 */
export function gatewayViaChannel(ping: RpcCall, run: RpcCall = vi.fn<RpcCall>(async () => { throw new Error('不该执行') })): MemoryGateway {
  const call = vi.fn<RpcCall>((channel, endpoint, payload) => (endpoint === MEMORY_RPC_PING ? ping : run)(channel, endpoint, payload))
  return createHostGateway(fakeHostContext({ connection: { rpc: { call } } }))(HOST_PROPS)
}

/** 探活通着。 */
export const PING_OK: RpcCall = async () => ({ ok: true, value: { ok: true } })

/** 带视图文件的真网关夹具用的记忆根。 */
const VIEW_ROOT = '/h/memories'

/**
 * 真网关，只假宿主的传输，视图文件可读可改：记忆根预先记进本地存储（不发 info），视图文件按 views 读，资源版本固定，
 * 挂着的视图只因读取触发（命令做成、结果不明）重读；setView 改文件内容，下一次触发时读到。
 * 探活通着；每条命令交给 respond，回契约结果，或抛错（请求发出后连接断了）。sent 按到达顺序记下命令。会话 s1 在 /w/app。
 */
export function gatewayWithViews(
  respond: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>,
  views: Partial<Record<ViewName, unknown>> = {},
) {
  localStorage.setItem(MEMORY_ROOT_KEY, VIEW_ROOT)
  const files = new Map<string, string>()
  const setView = (name: ViewName, data: unknown) => { files.set(viewPath(VIEW_ROOT, name, 's1'), JSON.stringify(data)) }
  for (const [name, data] of Object.entries(views)) setView(name as ViewName, data)
  const sent: MemoryCommand[] = []
  const read = vi.fn(async (_sid: string, path: string) => {
    const text = files.get(path)
    return text === undefined
      ? { ok: false as const, error: { code: 'workspace-file/not-found', message: path } }
      : { ok: true as const, value: { absolutePath: path, version: 'v1', text } }
  })
  const call = vi.fn<RpcCall>(async (_channel, endpoint, payload) => {
    if (endpoint === MEMORY_RPC_PING) return { ok: true, value: { ok: true } }
    const parsed = parseMemoryCommand((payload as { input: string }).input)
    if (!parsed.ok) throw new Error(parsed.detail)
    sent.push(parsed.command)
    const result = await respond(parsed.command)
    return { ok: true, value: { result: { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result) } } }
  })
  const gateway = createHostGateway(fakeHostContext({ connection: { rpc: { call } }, remote: { workspaceFiles: { read } } }))({
    useSessions: HOST_PROPS.useSessions,
    useResource: () => ({ status: 'live' as const, value: { absolutePath: '', version: 'v1' }, failure: undefined }),
  })
  return { gateway, sent, setView }
}

/** 面板底栏的按钮都在同一个 `.pm-edit-actions` 组里、组排在底栏最后：窄的时候一起折到下一行、整组靠右，不会拆开。 */
export function expectFootButtonsGrouped(foot: Element) {
  const groups = foot.querySelectorAll(':scope > .pm-edit-actions')
  expect(groups).toHaveLength(1)
  expect(foot.lastElementChild).toBe(groups[0])
  const buttons = [...foot.querySelectorAll('button')]
  expect(buttons.length).toBeGreaterThan(0)
  expect(buttons.every(b => groups[0]!.contains(b))).toBe(true)
}
