import { sidecarSchemas } from './sidecar-schemas.ts'
import { mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, vi } from 'vitest'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from './record.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { GUI_VIEW_DIR, GUI_VIEW_FILES } from '../../src/gui/contract.ts'
import { readUserTurn, USER_TURN_BOUNDARY } from './session-log.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { removeTree } from './remove-tree.ts'
import { fsTrace } from './fs-trace.ts'

/** 宿主 storageDomain 表的替身（@deepseek-ai/dsh-storage-domain KvTable 的形状）：读同步、写异步。 */
export class HostKvTable<T = unknown> {
  private map = new Map<string, T>()
  get(key: string) { return this.map.get(key) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  async put(key: string, value: T) { this.map.set(key, value) }
  async delete(key: string) { return this.map.delete(key) }
}

/** 放一条全局记忆：语义检查只在层里有记忆时才调用模型。 */
export async function seedMemory(memoryRoot: string): Promise<string> {
  await mkdir(join(memoryRoot, 'global'), { recursive: true })
  await writeFile(join(memoryRoot, 'global', 'seed.md'), encodeRecord(record({ id: 'mem_seed' }), {}), 'utf8')
  return memoryRoot
}

/** 给会话所在的项目放一条它自己的记忆：没有自己记忆的项目，体检不查内容。 */
export async function seedProjectMemory(memoryRoot: string, cwd: string): Promise<void> {
  const workspacePath = await realpath(cwd)
  const dir = join(memoryRoot, workspaceDirName(workspacePath))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, WORKSPACE_MARKER), workspacePath + '\n')
  await writeFile(join(dir, 'seed.md'), encodeRecord(record({ id: 'mem_project_seed', scope: 'workspace', workspacePath }), {}), 'utf8')
}

/** 当前测试文件建出的全部替身 ctx 的卸载入口：afterEach 先卸载插件、等它的写入收尾，再删临时目录。 */
const liveCtxs: Array<() => Promise<void>> = []

/**
 * inject 仿 cordis 的 ctx.inject(deps, cb)：依赖齐了才同步回调、把服务放进 child。
 * effect 和 inject 回调返回的 disposer 都记下来，dispose() 仿插件卸载逆序逐个 await。
 */
export function mockCtx(opts: {
  storageDomain?: boolean; commands?: { register(def: unknown): () => void }
  /** 宿主计时服务（ctx.inject([服务名], …) 的 child 上的 timeout / interval）；缺省服务缺席。 */
  timer?: { timeout(callback: () => void, delayMs: number): () => void; interval(callback: () => void, delayMs: number): () => void }
  /** 计时服务注册的名字：0.4.0 起的宿主是 std:timer，之前是 timer（缺省）。 */
  timerName?: 'timer' | 'std:timer'
  /** 宿主默认模型选择（ctx.get('agentDefaultModel')）；缺省服务缺席。 */
  agentDefaultModel?: { currentSelection(): { provider: string; model: string } }
  /** 宿主会话查询（ctx.get('sessionQuery')）；缺省只有 readSession（每个会话都是用户本人开的一轮，保存照常能填用户明说）。 */
  sessionQuery?: unknown
  /** 宿主的 agent 列表（ctx.get('agents')）；缺省服务缺席，判不了有没有会话在跑。 */
  agents?: { list(): Array<{ status: string }> }
} = {}) {
  requireRegistration()
  // 宿主投影只答 turnBoundary：当轮起点指到 readSession 读回的那个 turn/start
  const userTurnProjections = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? USER_TURN_BOUNDARY : undefined) }
  const registered: string[] = []
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  // ctx.on 的第三参数（cordis EventOptions，如 prepend）按事件名记下，没传的不记
  const listenerOptions = new Map<string, unknown>()
  // 假 llm：记下每次 stream 收到的请求对象；每次调用从 llmScript 取一段 chunk 序列，
  // 脚本用完回默认序列——语义扫描能解析的空结果，以 stop 收尾（宿主每条流都以 finish 结束）。
  const llmRequests: Array<{ messages: unknown[] }> = []
  const llmScript: StreamChunk[][] = []
  const llm = {
    async *stream(req: { messages: unknown[] }): AsyncIterable<StreamChunk> {
      llmRequests.push(req)
      yield* llmScript.shift() ?? [
        { type: 'text-delta', index: 0, text: '{"findings":[]}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ]
    },
  }
  // 旧宿主 KV 域（opts.storageDomain=true 时经 ctx.get('storageDomain') 给出，缺省服务缺席）。
  // 按表名复用同一张表：用例可以在 apply() 前预置；domainOpens / domainCloses 计数证明域开没开、关没关。
  const tables = new Map<string, HostKvTable>()
  const domain = { opens: 0, closes: 0 }
  const storageDomain = {
    open: async () => {
      domain.opens++
      return {
        table: (name: string) => {
          let table = tables.get(name)
          if (!table) tables.set(name, table = new HostKvTable())
          return table
        },
        global: {}, name: 'plastic_memory', close: async () => { domain.closes++ },
      }
    },
  }
  const disposers: Array<() => unknown> = []
  const dispose = async () => { for (const d of disposers.splice(0).reverse()) await d() }
  const collect = (dispose: unknown) => { if (typeof dispose === 'function') disposers.push(dispose as () => unknown) }
  liveCtxs.push(dispose)
  return {
    registered, listeners, listenerOptions, llmRequests, llmScript, tables, domain,
    tools: { register: (def: { name: string }) => { registered.push(def.name); return () => { registered.splice(registered.indexOf(def.name), 1) } } },
    on: (event: string, fn: (...args: unknown[]) => unknown, options?: unknown) => {
      listeners.set(event, fn)
      if (options !== undefined) listenerOptions.set(event, options)
      return () => {}
    },
    effect: (fn: () => unknown) => { collect(fn()) },
    // 按服务名分发：'llm' 给上面的假 llm，'storageDomain'
    // 按 opts.storageDomain 给旧 KV 域；其余（如 resolveWorkspacePath 的 workspaceRegistry）一律
    // undefined，判为服务缺席——这里不模拟 cordis proxy 对未知服务名的抛错行为。
    get: (name: string) => (name === 'llm' ? llm
      : name === 'storageDomain' && opts.storageDomain === true ? storageDomain
        : name === 'agentDefaultModel' ? opts.agentDefaultModel
          : name === 'sessionQuery' ? opts.sessionQuery ?? { readSession: readUserTurn }
            : name === 'sessionProjections' ? userTurnProjections
              : name === 'agents' ? opts.agents
                : undefined),
    // 按依赖名分发，像 cordis 一样只在依赖的服务都在时才回调
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('commands') && opts.commands !== undefined) collect(callback({ commands: opts.commands }))
      // 一个宿主只有一个计时服务名：把两个名字放进同一次注入，依赖永远凑不齐
      if (opts.timer !== undefined && deps.every(name => name === (opts.timerName ?? 'timer'))) collect(callback({ timeout: opts.timer.timeout, interval: opts.timer.interval }))
      return () => {}
    },
    dispose,
  }
}

/**
 * 让 get() 像 cordis 的 Context proxy 一样，对任何服务名都抛错（真实 cordis 对未 inject 的
 * 服务名抛 "cannot get property ... without inject"）。用于证明 apply() 不受 ctx.get 抛错影响：
 * 模型按调用解析，apply() 期间不会同步碰 ctx.get('llm')，这个 stub 对每个名字
 * 都抛错，正好把"任何服务解析失败/抛错都不该拖垮插件加载"这条钉死，而不只是 llm 这一个名字。
 */
export function mockCtxWithThrowingGet() {
  const ctx = mockCtx()
  return {
    ...ctx,
    get: (name: string) => { throw new Error(`no such service: ${name}`) },
  }
}

/** 清理钩子对正在跑的用例生效时才为真：漏注册，或只在别的 describe 里注册，都会当场报错。 */
let registered = false

function requireRegistration() {
  if (!registered) throw new Error('请先在测试文件顶层调用 registerPluginCleanup()')
}

const tmpDirs: string[] = []

/** 建临时目录，等插件卸载完再删。每条用例都用它当 memoryRoot，免得落到缺省的 ~/.dsh/memories。 */
export async function makeTmpRoot(): Promise<string> {
  requireRegistration()
  const dir = await mkdtemp(join(tmpdir(), 'plastic-memory-apply-'))
  tmpDirs.push(dir)
  return dir
}

/** 每份接线测试在顶层调用一次，确保插件写入收尾后再删临时目录。 */
export function registerPluginCleanup() {
  // 体检读宿主的全局指令文件：全局层指到空的临时目录，不读真实家目录（用例要全局层时自己再指）
  beforeEach(async () => {
    registered = true
    const homes = await makeTmpRoot()
    vi.stubEnv('DSH_HOME', join(homes, 'dsh'))
    vi.stubEnv('DSH_AGENTS_HOME', join(homes, 'agents'))
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    fsTrace.hold = undefined
    await Promise.all(liveCtxs.splice(0).map(dispose => dispose()))
    for (const d of tmpDirs.splice(0)) removeTree(d)
    registered = false
  })
}

/** 同一 memoryRoot 上的另一个侧表实例：用例经它预置或读回插件落在 .state/ 的数据（文件是唯一真相）。 */
export function sidecarAt(memoryRoot: string) {
  return new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas })
}

/** 启动时那遍视图写入是旁路（不 await）：等四个全局视图都落盘，免得它和用例的后续写入、afterEach 的清理交错。
 *  只是等它写完，不是在量快慢。上限 3 秒短于用例的 5 秒超时：真等不到时报的是视图没落盘，不是笼统的用例超时。 */
export async function startupViews(memoryRoot: string): Promise<void> {
  await vi.waitFor(async () => {
    for (const file of Object.values(GUI_VIEW_FILES)) await stat(join(memoryRoot, GUI_VIEW_DIR, file))
  }, { timeout: 3_000 })
}

/** 启动那遍视图写入的完成信号：触发时经原型上的透传 spy 拿到那次请求的返回值（写完或写失败记日志后兑现），等它之后再核对四个全局视图都在。 */
export async function startupViewsWritten(memoryRoot: string, trigger: () => unknown): Promise<void> {
  const requests = vi.spyOn(ViewWriter.prototype, 'request')
  let written: unknown[]
  try {
    trigger()
    written = requests.mock.results.map(r => r.value)
  } finally {
    requests.mockRestore()
  }
  expect(written).toHaveLength(1)
  await written[0]
  await startupViews(memoryRoot)
}

/** 会话归属对照是旁路写入（不 await）：触发之后，等登记这个 cwd 的那次请求落盘。经原型上的透传 spy 拿到那次请求的返回值。 */
export async function workspaceMapWritten(cwd: string, trigger: () => unknown): Promise<void> {
  const original = ViewWriter.prototype.requestWorkspace
  let markRequested!: (written: Promise<void>) => void
  const requested = new Promise<void>(resolve => { markRequested = resolve })
  const requests = vi.spyOn(ViewWriter.prototype, 'requestWorkspace').mockImplementation(function (this: ViewWriter, requestedCwd: string, workspacePath: string) {
    const written = original.call(this, requestedCwd, workspacePath)
    if (requestedCwd === cwd) markRequested(written)
    return written
  })
  try {
    await trigger()
    await requested
  } finally {
    requests.mockRestore()
  }
}
