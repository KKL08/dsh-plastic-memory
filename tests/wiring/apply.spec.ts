import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { TurnBoundaryProjection } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { hostSession } from '../helpers/host-session.ts'
import { createSystemMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'

// 真实 dsh-tools / dsh-storage-domain 包已从 npm 装好，此处不 mock 任何框架包。
import { apply, Config, inject } from '../../src/index.ts'
import { SidecarStore, STATE_DIR, RECALL_STATS_FILE } from '../../src/storage/sidecar.ts'
import { KV_IMPORT_MARKER } from '../../src/storage/legacy-kv-import.ts'
import { kvImportMarkerSchema } from '../../src/storage/schema.ts'
import { checkupVectorFixture, useVectorClock, writeMemoryFile } from '../helpers/vector.ts'
import { vectorPath } from '../../src/vector/identity.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { WORKSPACE_MARKER, workspaceDirName, localStateDir } from '../../src/storage/paths.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { indexedIds, isIndexPath } from '../helpers/topic-index.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { TypeRegistryError } from '../../src/errors.ts'
import { buildSemanticPrompt } from '../../src/governance/semantic-scan.ts'
import { SOURCE_CHECK_SYSTEM_PROMPT } from '../../src/tools/finding-sources.ts'
import { record } from '../helpers/record.ts'
import { MemoryStore } from '../../src/store.ts'
import { overflowLevel } from '../../src/snapshot.ts'
import { SNAPSHOT_SOURCE_KIND, lastVisibleSnapshot, snapshotTextOf } from '../../src/snapshot-message.ts'
import { BUILTIN_TYPES, PRESET_SCENES } from '../../src/type-registry.ts'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { scopeCacheKey } from '../../src/scope.ts'
import { IN_SNAPSHOT_NOTE } from '../../src/tools/search.ts'
import { STALENESS_NOTE } from '../../src/record-freshness.ts'
import { type MemorySnapshot, type PendingDecision, type ScanCacheEntry } from '../../src/governance/schema.ts'
import { INSTRUCTION_MAX_BYTES, createInstructionReader, instructionPrompt } from '../../src/governance/instructions.ts'
import { EVIDENCE_GUIDANCE, evidenceGuidance } from '../../src/evidence-guidance.ts'
import { DIALOGUE_QUOTE_TAG } from '../../src/search/dialogue-format.ts'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_WORKSPACE_MAP_FILE, checkupViewSchema, deletedViewSchema, libraryViewSchema, pendingViewSchema, sessionViewFile, sessionViewSchema, workspaceMapViewSchema, type LibraryView, type PendingView } from '../../src/gui/contract.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { AutoCheckupSettingStore } from '../../src/governance/auto-checkups.ts'
import { ModelSelectionStore } from '../../src/governance/background-llm.ts'
import { defaultJiebaLoader } from '../../src/search/jieba-segmenter.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { encodeMemoryCommand } from '../../src/gui/contract.ts'
import { fireUntilSettled, manualTimers } from '../helpers/manual-timers.ts'
import { openUserTurn, readUserTurn, USER_TURN_BOUNDARY } from '../helpers/session-log.ts'
import { MEMORY_TOOL_NAMES } from '../../src/contract-codes.ts'
import { LOAD_TOOLS_NAME } from '../../src/tools/load-tools-tool.ts'
import { breakModelSelection } from '../helpers/model-selection-file.ts'
import { AutoCheckupScheduler } from '../../src/gui/auto-checkup.ts'
import { DreamsScheduler } from '../../src/tools/dreams-scheduler.ts'
import { CheckupSuggestions } from '../../src/gui/checkup-suggestions.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { removeTree } from '../helpers/remove-tree.ts'

// 进程边界的观察：fsTrace.on 期间记下插件对 node:fs、node:fs/promises 的每次调用（函数名 + 第一个参数）。平时原样透传。
// fsTrace.hold：给了就先问它一次（参数形如 `readFile(<路径>)`），返回 promise 的那次 node:fs/promises 调用等它落定再执行。
const { fsTrace } = vi.hoisted(() => ({ fsTrace: { on: false, calls: [] as string[], hold: undefined as ((call: string) => Promise<void> | undefined) | undefined } }))
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' && /^[a-z]/.test(key)
    ? (...args: unknown[]) => {
      if (fsTrace.on) fsTrace.calls.push(`fs/promises.${key}(${String(args[0])})`)
      const call = () => (value as (...a: unknown[]) => unknown)(...args)
      const held = fsTrace.hold?.(`${key}(${String(args[0])})`)
      return held === undefined ? call() : held.then(call)
    }
    : value]))
})
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<Record<string, unknown>>()
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => [key, typeof value === 'function' && /^[a-z]/.test(key)
    ? (...args: unknown[]) => { if (fsTrace.on) fsTrace.calls.push(`fs.${key}(${String(args[0])})`); return (value as (...a: unknown[]) => unknown)(...args) }
    : value]))
})

/** 宿主 storageDomain 表的替身（@deepseek-ai/dsh-storage-domain KvTable 的形状）：读同步、写异步。 */
class HostKvTable<T = unknown> {
  private map = new Map<string, T>()
  get(key: string) { return this.map.get(key) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  async put(key: string, value: T) { this.map.set(key, value) }
  async delete(key: string) { return this.map.delete(key) }
}

/** 放一条全局记忆：语义检查只在层里有记忆时才调用模型。 */
async function seedMemory(memoryRoot: string): Promise<string> {
  await mkdir(join(memoryRoot, 'global'), { recursive: true })
  await writeFile(join(memoryRoot, 'global', 'seed.md'), encodeRecord(record({ id: 'mem_seed' }), {}), 'utf8')
  return memoryRoot
}

/** 给会话所在的项目放一条它自己的记忆：没有自己记忆的项目，体检不查内容。 */
async function seedProjectMemory(memoryRoot: string, cwd: string): Promise<void> {
  const workspacePath = await realpath(cwd)
  const dir = join(memoryRoot, workspaceDirName(workspacePath))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, WORKSPACE_MARKER), workspacePath + '\n')
  await writeFile(join(dir, 'seed.md'), encodeRecord(record({ id: 'mem_project_seed', scope: 'workspace', workspacePath }), {}), 'utf8')
}

/** 本文件建出的全部替身 ctx 的卸载入口：afterEach 先卸载插件、等它的写入收尾，再删临时目录。 */
const liveCtxs: Array<() => Promise<void>> = []

/**
 * inject 仿 cordis 的 ctx.inject(deps, cb)：依赖齐了才同步回调、把服务放进 child。
 * effect 和 inject 回调返回的 disposer 都记下来，dispose() 仿插件卸载逆序逐个 await。
 */
function mockCtx(opts: {
  storageDomain?: boolean; commands?: { register(def: unknown): () => void }
  /** 宿主计时服务（ctx.inject(['timer'], …) 的 child 上的 timeout / interval）；缺省服务缺席。 */
  timer?: { timeout(callback: () => void, delayMs: number): () => void; interval(callback: () => void, delayMs: number): () => void }
  /** 宿主默认模型选择（ctx.get('agentDefaultModel')）；缺省服务缺席。 */
  agentDefaultModel?: { currentSelection(): { provider: string; model: string } }
  /** 宿主会话查询（ctx.get('sessionQuery')）；缺省只有 readSession（每个会话都是用户本人开的一轮，保存照常能填用户明说）。 */
  sessionQuery?: unknown
  /** 宿主的 agent 列表（ctx.get('agents')）；缺省服务缺席，判不了有没有会话在跑。 */
  agents?: { list(): Array<{ status: string }> }
} = {}) {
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
      if (deps.includes('timer') && opts.timer !== undefined) collect(callback({ timeout: opts.timer.timeout, interval: opts.timer.interval }))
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
function mockCtxWithThrowingGet() {
  const ctx = mockCtx()
  return {
    ...ctx,
    get: (name: string) => { throw new Error(`no such service: ${name}`) },
  }
}

// 用户词典热生效的用例要真实 @node-rs/jieba（可选依赖没装上或平台二进制缺失时 skip）。
const hasRealJieba = await defaultJiebaLoader.importJieba().then(() => true, () => false)

// FileTable 是纯 fs 类，vitest 下用 mkdtemp 真实落盘跑；afterEach 统一清理，
// 避免任何用例（包括抛错用例）碰到缺省 memoryRoot 从而落到真实 ~/.dsh/memories。
const tmpDirs: string[] = []
async function makeTmpRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'plastic-memory-apply-'))
  tmpDirs.push(dir)
  return dir
}
// 体检读宿主的全局指令文件：全局层指到空的临时目录，不读真实家目录（用例要全局层时自己再指）
beforeEach(async () => {
  const homes = await makeTmpRoot()
  vi.stubEnv('DSH_HOME', join(homes, 'dsh'))
  vi.stubEnv('DSH_AGENTS_HOME', join(homes, 'agents'))
})
afterEach(async () => {
  vi.unstubAllEnvs()
  fsTrace.hold = undefined
  await Promise.all(liveCtxs.splice(0).map(dispose => dispose()))
  for (const d of tmpDirs.splice(0)) removeTree(d)
})

/** 同一 memoryRoot 上的另一个侧表实例：用例经它预置或读回插件落在 .state/ 的数据（文件是唯一真相）。 */
function sidecarAt(memoryRoot: string) {
  return new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas })
}

describe('apply', () => {
  it('治理默认开启、按需加载：注册六个常驻工具和入口，体检、健康分、提升三个不在', async () => {
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect(ctx.registered.sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools',
      'memory_save', 'memory_search', 'memory_snapshot', 'memory_source',
    ])
  })

  it('全加载配置：注册九个工具，没有入口；不算工具证据的工具名清单是两种配置注册过的全部工具', async () => {
    const eager = mockCtx()
    await apply(eager as never, new Config({ memoryRoot: await makeTmpRoot(), governance: { toolLoading: 'eager' } } as never))
    expect(eager.registered.sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_health', 'memory_promote',
      'memory_save', 'memory_scan', 'memory_search', 'memory_snapshot', 'memory_source',
    ])
    const onDemand = mockCtx()
    await apply(onDemand as never, new Config({ memoryRoot: await makeTmpRoot() } as never))
    // 加工具时一起改：入口的结果同样来自记忆本身，对话库、保存证据、梦境分档都要认得它
    expect([...MEMORY_TOOL_NAMES].sort()).toEqual([...new Set([...eager.registered, ...onDemand.registered])].sort())
    expect(MEMORY_TOOL_NAMES).toContain(LOAD_TOOLS_NAME)
  })

  it('governance.enabled=false 时只注册治理以外的工具 + memory_snapshot（快照写入/恢复必须成对）', async () => {
    // Config 的 governance 嵌套对象会自动取默认值 {enabled:true,onWrite:true}（已实测），
    // 显式传 false 才关闭治理工具。forget 仍持有快照能力这一点不由本测试断言——
    // 是 mockCtx 的 tools.register 只记 name 把 deps 丢了（defineTool 的 stub 本身是原样返回的）——
    // 该保证靠读 src/index.ts 里 forget 注册位于治理开关之上确认。
    // memory_snapshot 同样放在治理开关之外：治理关闭时 forget 仍会拍快照，
    // 没有恢复入口的话 14 天保留窗口的快照就是死存储。
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    const config = new Config({ memoryRoot, governance: { enabled: false, onWrite: false } } as never)
    await apply(ctx as never, config)
    expect(ctx.registered.sort()).toEqual(['memory_forget', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source'])
  })

  it('卸载时逆序执行插件经 effect 注册的全部清理', async () => {
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    // 给每个 effect 的清理函数编号，卸载时记下执行顺序
    let registered = 0
    const ran: number[] = []
    const effect = (fn: () => unknown) => ctx.effect(() => {
      const index = registered++
      const cleanup = fn() as () => unknown
      return async () => { ran.push(index); await cleanup() }
    })
    await apply({ ...ctx, effect } as never, new Config({ memoryRoot } as never))
    expect(registered).toBeGreaterThan(0)
    await ctx.dispose()
    expect(ran).toEqual(Array.from({ length: registered }, (_, i) => registered - 1 - i))
  })

  it('监听 session/created、session/event、loader/volatile-update（配置热生效）、agent/pre-step、agent/request-error（快照的发送点）与 agent/disposed（按需加载的记账）', async () => {
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect([...ctx.listeners.keys()].sort()).toEqual([
      'agent/disposed', 'agent/pre-step', 'agent/request-error', 'loader/volatile-update', 'session/created', 'session/event',
    ])
    // 两个监听都排在最外层：next() 返回时压缩已经做完；compaction-basic 恢复时返回 retry 不调 next()，里层看不到
    expect(ctx.listenerOptions.get('agent/pre-step')).toEqual({ prepend: true })
    expect(ctx.listenerOptions.get('agent/request-error')).toEqual({ prepend: true })
  })

  it('Fix 1 回归：ctx.get 对任意服务名抛错也不拖垮插件加载，默认的工具照常注册', async () => {
    // 真实 cordis 的 Context 是 proxy：对未 inject 的服务名走属性访问会抛错，且不会退化为
    // undefined。mockCtx() 的 get() 对未知服务名返回 undefined，测不出这种抛错——这里用会抛错的
    // get() 逼近 cordis 行为，钉住"服务解析失败/抛错不能让 apply() 整体失败"这条回归。
    const ctx = mockCtxWithThrowingGet()
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect(ctx.registered.sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools',
      'memory_save', 'memory_search', 'memory_snapshot', 'memory_source',
    ])
  })

  it('全部工具（两种加载方式注册的合在一起）的描述与参数说明里不出现「桶」', async () => {
    type ToolDef = { name: string; description: string; parameters: unknown }
    const defs = new Map<string, ToolDef>()
    for (const toolLoading of ['on-demand', 'eager']) {
      const ctx = { ...mockCtx(), tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } } }
      await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot(), governance: { toolLoading } } as never))
    }
    expect(defs.size).toBe(10)
    for (const def of defs.values()) expect(JSON.stringify([def.description, def.parameters]), def.name).not.toContain('桶')
  })

  it('接线集成：apply 注册后的 memory_search 能看见之后外部新写入的文件（每次调用直接读目录）', async () => {
    // 留住真实 ToolDefinition，经注册后的 execute 走一遍：apply 之后外部落盘的记忆必须能被检索到。
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const ctx = { ...mockCtx(), tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } } }
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    await mkdir(join(memoryRoot, 'global'), { recursive: true })   // 加载期零 I/O：global/ 由首次写或外部建
    await writeFile(join(memoryRoot, 'global', 'external.md'),
      encodeRecord(record({ id: 'mem_ext', content: '外部落盘的记忆 zebra' }), {}), 'utf8')
    const out = await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec()) as { hits: Array<{ id: string }> }
    expect(out.hits.map(h => h.id)).toEqual(['mem_ext'])
  })

  it('自定义类型与内置重名时加载即抛错', async () => {
    // profile 与内置类型同名，触发 buildTypeRegistry 的碰撞检查。
    // decayDays 用数字而非 null：Config 的 customTypes.decayDays 是 .required() 的 nullable
    // 联合，schemastery 会把传入的 null 当成"缺失必填值"拒绝（Task 1 schema 的既有行为）。
    const memoryRoot = await makeTmpRoot()
    const config = new Config({
      memoryRoot,
      customTypes: { profile: { label: 'x', description: 'x', whenToSave: 'x', recall: 'core', decayDays: 90, governancePriority: 'low' } },
    } as never)
    // 该用例在 buildTypeRegistry 阶段就抛错，FileTable 根本没构造——传 memoryRoot 只是
    // 确保就算未来实现顺序调整，也不会有路径意外落到默认值指向的真实 ~/.dsh/memories。
    await expect(apply(mockCtx() as never, config)).rejects.toThrow(TypeRegistryError)
  })

  it('场景配置写错（指向不存在的场景）时加载不失败，按通用运行并打警告', async () => {
    type ToolDef = { name: string; parameters: { properties: { type?: { enum?: string[] } } } }
    const defs = new Map<string, ToolDef>()
    const warnings: string[] = []
    const ctx = {
      ...mockCtx(),
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} },
    }
    await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot(), template: 'scene-9' } as never))
    expect(defs.get('memory_save')!.parameters.properties.type!.enum).toEqual(BUILTIN_TYPES.map(t => t.name))
    expect(warnings.join('\n')).toContain('scene-9')
  })

  it('磁盘上有坏 md（无 frontmatter）时 apply 仍正常完成且加载期零 I/O（插件加载不受记忆坏文件影响）', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const ctx = { ...mockCtx(), tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } } }
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'broken.md'), '这是一段没有 frontmatter 的纯文本\n', 'utf8')
    await writeFile(join(memoryRoot, 'global', 'good.md'),
      encodeRecord(record({ id: 'mem_good', content: '坏文件旁边的好记忆 zebra' }), {}), 'utf8')
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect([...defs.keys()].sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools',
      'memory_save', 'memory_search', 'memory_snapshot', 'memory_source',
    ])
    // 加载期零 I/O：apply 不建索引、不建 .state/，目录里只有测试放的两个文件
    expect((await readdir(join(memoryRoot, 'global'))).sort()).toEqual(['broken.md', 'good.md'])
    expect(await readdir(memoryRoot)).toEqual(['global'])
    // 钉住 root 真的来自 config：经注册后的 memory_search 读到 config 指定目录里的好记忆，坏文件不碍事
    const out = await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec()) as { hits: Array<{ id: string }> }
    expect(out.hits.map(h => h.id)).toEqual(['mem_good'])
  })

  it('加载期零磁盘 I/O：带齐 commands、计时、旧 KV 域时，apply 及其随后排进队列的工作都不读、不列、不写文件；第一次工具调用才碰磁盘', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx({
      storageDomain: true,
      commands: { register: () => () => {} },
      timer: { timeout: () => () => {}, interval: () => () => {} },
    })
    const ctx = { ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } }, logger: { info() {}, warn() {}, error() {} } }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await mkdir(join(memoryRoot, STATE_DIR), { recursive: true })
    await writeFile(join(memoryRoot, STATE_DIR, RECALL_STATS_FILE), '{}', 'utf8')

    fsTrace.calls = []
    fsTrace.on = true
    try {
      await apply(ctx as never, new Config({ memoryRoot } as never))
      // apply 里不 await 就排出去的工作也算加载期：让微任务与一轮 I/O 回调跑完
      for (let i = 0; i < 3; i++) await new Promise<void>(resolve => { setImmediate(resolve) })
    } finally {
      fsTrace.on = false
    }
    expect(fsTrace.calls).toEqual([])

    // 观察本身是灵的：第一次工具调用就读到了记忆目录
    fsTrace.on = true
    try {
      await defs.get('memory_search')!.execute({ query: '内容' }, fakeExec())
    } finally {
      fsTrace.on = false
    }
    expect(fsTrace.calls.some(c => c.includes(memoryRoot))).toBe(true)
  })
})

/** 启动时那遍视图写入是旁路（不 await）：等四个全局视图都落盘，免得它和用例的后续写入、afterEach 的清理交错。
 *  只是等它写完，不是在量快慢。上限 3 秒短于用例的 5 秒超时：真等不到时报的是视图没落盘，不是笼统的用例超时。 */
async function startupViews(memoryRoot: string): Promise<void> {
  await vi.waitFor(async () => {
    for (const file of Object.values(GUI_VIEW_FILES)) await stat(join(memoryRoot, GUI_VIEW_DIR, file))
  }, { timeout: 3_000 })
}

/** 启动那遍视图写入的完成信号：触发时经原型上的透传 spy 拿到那次请求的返回值（写完或写失败记日志后兑现），等它之后再核对四个全局视图都在。 */
async function startupViewsWritten(memoryRoot: string, trigger: () => unknown): Promise<void> {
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
async function workspaceMapWritten(cwd: string, trigger: () => unknown): Promise<void> {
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

/** GUI 半侧的服务端接线：commands 服务在时注册 /memory 命令处理器，缺席时静默跳过；加载期都不碰磁盘。 */
describe('GUI 命令接线', () => {
  type CommandDef = { name: string; handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }
  async function withCommands(o: { sessionQuery?: unknown } = {}) {
    const memoryRoot = await makeTmpRoot()
    const defs: CommandDef[] = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as CommandDef); return () => {} } }, ...o })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    await startupViewsWritten(memoryRoot, () => ctx.listeners.get('session/created')!({ id: 'sess-x' }))
    // 借来的会话：没有 cwd（只有 global 可见），会话 id 来自 header
    const agent = { session: { header: { id: 'sess-x' }, seq: 1 } }
    const exec = async (line: string) => {
      const r = await defs[0]!.handler({ rawInput: line.slice('/memory'.length), agent })
      return { kind: r.kind, body: JSON.parse(r.text!) as Record<string, unknown> }
    }
    return { memoryRoot, defs, exec, ctx }
  }

  it('宿主有 commands：注册一条 memory 命令；第一个会话出现后不等调用就写一遍全局视图（首次打开记忆页要有内容）', async () => {
    const { memoryRoot, defs } = await withCommands()
    expect(defs.map(d => d.name)).toEqual(['memory'])
    expect(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8'))).toMatchObject({ items: [] })
  })

  it('执行回调：info 返回配置的 memoryRoot 与该会话的视图路径', async () => {
    const { memoryRoot, exec } = await withCommands()
    const { kind, body } = await exec('/memory info')
    expect(kind).toBe('success')
    expect(body).toMatchObject({ ok: true, cmd: 'info', info: { memoryRoot, views: { session: join(memoryRoot, '.state', 'gui', 'session-sess-x.json') } } })
  })

  it('执行回调：delete-dialogue-records 在没建过对话记录库时也成功', async () => {
    const { exec } = await withCommands()
    expect((await exec('/memory delete-dialogue-records')).body).toEqual({ ok: true, cmd: 'delete-dialogue-records' })
  })

  it('执行回调：refresh-views 写出视图文件；改记忆的子命令落盘后也重写视图', async () => {
    const { memoryRoot, exec } = await withCommands()
    expect((await exec('/memory refresh-views')).body).toEqual({ ok: true, cmd: 'refresh-views' })
    const pendingPath = join(memoryRoot, '.state', 'gui', 'pending.json')
    expect(JSON.parse(await readFile(pendingPath, 'utf8'))).toMatchObject({ items: [] })

    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'gone.md'), encodeRecord(record({ id: 'mem_gone', name: '要删的' }), {}), 'utf8')
    const forgot = await exec('/memory forget {"memoryId":"mem_gone"}')
    expect(forgot.body).toMatchObject({ ok: true, cmd: 'forget', memoryIds: ['mem_gone'] })
    const deleted = JSON.parse(await readFile(join(memoryRoot, '.state', 'gui', 'deleted.json'), 'utf8')) as { items: Array<{ memory: { id: string } }> }
    expect(deleted.items.map(i => i.memory.id)).toEqual(['mem_gone'])
  })

  describe('让模型改：经宿主 llm 服务', () => {
    // 会话带 provider/model（makeSemanticLlm 三层解析的第二层），模型才解析得到
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-v4-flash' } }
    async function withMemory(o: { sessionQuery?: unknown } = {}) {
      const t = await withCommands(o)
      await mkdir(join(t.memoryRoot, 'global'), { recursive: true })
      const file = join(t.memoryRoot, 'global', 'long.md')
      await writeFile(file, encodeRecord(record({ id: 'mem_long', name: '发版流程', content: '先跑测试，再打包，再发版。', summary: '发版步骤' }), {}), 'utf8')
      const run = async (line: string, agent: unknown = routed) => {
        const r = await t.defs[0]!.handler({ rawInput: line.slice('/memory'.length), agent })
        return JSON.parse(r.text!) as Record<string, unknown>
      }
      return { ...t, file, run }
    }
    const DRAFT_LINE = '/memory draft-edit {"adviceType":"bloat","memories":[{"memoryId":"mem_long","layer":{"kind":"global"}}]}'

    it('model-info 回会话解析出的模型名；会话没有路由时 llm-unavailable，不猜默认模型', async () => {
      const t = await withMemory()
      expect(await t.run('/memory model-info')).toEqual({ ok: true, cmd: 'model-info', model: 'deepseek-v4-flash' })
      expect(await t.run('/memory model-info', { session: { header: { id: 'sess-x' }, seq: 1 } })).toMatchObject({ ok: false, code: 'llm-unavailable' })
      expect(t.ctx.llmRequests).toEqual([])
    })

    it('draft-edit 只发一次不进会话的请求（RequestUserInput：只有 role 与 content），只累加 text-delta；记忆文件不动', async () => {
      const t = await withMemory()
      const before = await readFile(t.file, 'utf8')
      t.ctx.llmScript.push([
        { type: 'reasoning-delta', index: 0, text: '先想想' },
        { type: 'text-delta', index: 1, text: '{"content":"测试、打包、发版。",' },
        { type: 'text-delta', index: 1, text: '"summary":"发版三步"}' },
        { type: 'finish', reason: { kind: 'stop' } },
      ] as StreamChunk[])
      expect(await t.run(DRAFT_LINE)).toEqual({ ok: true, cmd: 'draft-edit', draft: { content: '测试、打包、发版。', summary: '发版三步' }, model: 'deepseek-v4-flash' })
      expect(t.ctx.llmRequests).toHaveLength(1)
      const [request] = t.ctx.llmRequests
      expect(request).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash' })
      expect(request!.messages).toHaveLength(1)
      expect(Object.keys(request!.messages[0] as object).sort()).toEqual(['content', 'role'])
      expect(await readFile(t.file, 'utf8')).toBe(before)
    })

    it('补上建议经宿主 sessionQuery 回查两条的出处：没有会话也照常读，用户原话进提示词，建议记回查过出处', async () => {
      const reads: string[] = []
      const sessionQuery = {
        readEvent: async ({ sessionId }: { sessionId: string }) => {
          reads.push(sessionId)
          return { events: [{ type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: `${sessionId} 里的原话` }], source: { kind: 'user' } } }] }
        },
      }
      const t = await withMemory({ sessionQuery })
      for (const id of ['mem_pa', 'mem_pb']) {
        const r = record({ id, name: id, content: id === 'mem_pa' ? '用 pnpm' : '用 npm', source: { sessionId: `sess-${id}`, eventRange: [0, 2], sourceMode: 'user-explicit' } })
        await writeFile(join(t.memoryRoot, 'global', `${id}.md`), encodeRecord(r, {}), 'utf8')
      }
      const { entry } = await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending)
        .upsert({ memoryIds: ['mem_pa', 'mem_pb'], summary: '包管理器矛盾', workspaces: ['global', 'global'], fingerprint: 'fp' }, 1)
      t.ctx.llmScript.push([{ type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' }, { type: 'finish', reason: { kind: 'stop' } }])
      expect(await t.run(`/memory suggest ${JSON.stringify({ decisionId: entry.id })}`)).toMatchObject({ ok: true, cmd: 'suggest' })
      expect(reads.sort()).toEqual(['sess-mem_pa', 'sess-mem_pb'])
      expect(JSON.stringify(t.ctx.llmRequests[0]!.messages)).toContain('sess-mem_pa 里的原话')
      expect((await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending).get(entry.id))!.suggestion).toMatchObject({ action: 'keep-a', isSourced: true })
    })

    it('流已吐出合法 JSON 却以 error 收尾：按失败返回（llm-failed），不重试', async () => {
      const t = await withMemory()
      t.ctx.llmScript.push([
        { type: 'text-delta', index: 0, text: '{"content":"短","summary":"短"}' },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'stream ended before message_stop' } } },
      ])
      expect(await t.run(DRAFT_LINE)).toMatchObject({ ok: false, code: 'llm-failed', detail: 'stream ended before message_stop' })
      expect(t.ctx.llmRequests).toHaveLength(1)
    })
  })

  it('会话归属对照：在会话里执行 /memory 命令时，记下原始 cwd → 服务端解析出的项目（软链接、子目录都按 realpath）', async () => {
    const { memoryRoot, defs } = await withCommands()
    const real = await makeTmpRoot()
    await mkdir(join(real, 'sub'))
    const link = join(await makeTmpRoot(), 'link')
    await symlink(real, link)
    const sub = join(link, 'sub')
    await workspaceMapWritten(sub, () => defs[0]!.handler({ rawInput: ' info', agent: { session: { header: { id: 'sess-sub', cwd: sub }, seq: 1 } } }))
    const file = join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(file, 'utf8'))).cwds).toEqual({ [sub]: await realpath(sub) })
  })

  it('会话归属对照：session/created 预热解析时也记下', async () => {
    const memoryRoot = await makeTmpRoot()
    const ctx = mockCtx({ commands: { register: () => () => {} } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const real = await makeTmpRoot()
    const link = join(await makeTmpRoot(), 'link')
    await symlink(real, link)
    await workspaceMapWritten(link, () => ctx.listeners.get('session/created')!({ header: { id: 'sess-link', cwd: link } }))
    const file = join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE)
    expect(workspaceMapViewSchema.parse(JSON.parse(await readFile(file, 'utf8'))).cwds).toEqual({ [link]: await realpath(real) })
  })

  it('执行回调：未知子命令返回 error 与 invalid-args', async () => {
    const { exec } = await withCommands()
    const { kind, body } = await exec('/memory ping')
    expect(kind).toBe('error')
    expect(body).toMatchObject({ ok: false, code: 'invalid-args' })
  })

  it('插件卸载：等进行中的视图写入落完才算卸载完，之后不再有视图落盘', async () => {
    const memoryRoot = await makeTmpRoot()
    const ctx = mockCtx({ commands: { register: () => () => {} } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const guiFiles = async () => {
      const dir = join(memoryRoot, GUI_VIEW_DIR)
      const names = (await readdir(dir).catch(() => [] as string[])).sort()
      return Promise.all(names.map(async name => [name, await readFile(join(dir, name), 'utf8')]))
    }
    // 配置热生效触发的全量重写：让出一个微任务，它已开始收集（还没落盘），这时开始卸载
    const rewriting = ctx.listeners.get('loader/volatile-update')!([['governance', 'enabled']]) as Promise<void>
    await Promise.resolve()
    await ctx.dispose()
    const atDispose = await guiFiles()
    expect(atDispose.map(([name]) => name).sort()).toEqual([...Object.values(GUI_VIEW_FILES), GUI_CHECKUP_VIEW_FILE].sort())
    // 卸载后的事件不再写视图
    ctx.listeners.get('session/created')!({ header: { id: 'sess-late' } })
    await rewriting
    for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(await guiFiles()).toEqual(atDispose)
  })

  it('卸载契约（真 cordis）：inject 回调返回的异步 disposer，重启（改配置）与删插件（热重载）都先 await 完它', async () => {
    const host = new Context()
    host.provide('commands' as never, {} as never)
    const order: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let applies = 0
    const probe = {
      name: 'probe',
      apply(p: Context) {
        const n = ++applies
        order.push(`apply ${n}`)
        p.inject(['commands' as never], () => async () => { order.push(`dispose ${n}`); await gate; order.push(`disposed ${n}`) })
      },
    }
    const fiber = await host.plugin(probe)
    const restarting = fiber.restart()
    for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve))
    expect(order).toEqual(['apply 1', 'dispose 1'])
    release()
    await restarting
    expect(order).toEqual(['apply 1', 'dispose 1', 'disposed 1', 'apply 2'])
    // 热重载先删插件、await 旧 fiber 再装新实现：await 返回时 disposer 已跑完
    host.registry.delete(probe)
    await fiber.await()
    expect(order.slice(-2)).toEqual(['dispose 2', 'disposed 2'])
    await host.fiber.dispose()
  })

  it('宿主没有 commands（旧宿主）：apply 照常完成，不注册、不写 .state/', async () => {
    const memoryRoot = await makeTmpRoot()
    await apply(mockCtx() as never, new Config({ memoryRoot } as never))
    await expect(stat(join(memoryRoot, '.state'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

/**
 * 侧表落文件与旧 KV 导入：storageDomain 退出必需注入，只在首次侧表访问时
 * 经 ctx.get 探测、惰性打开旧域导入 snapshots 与 pending；apply 期间 .state/ 不出现。
 */
/** 自动体检：宿主有计时服务时创建调度器；没有会话，用宿主默认模型；插件卸载时停。 */
describe('自动体检接线', () => {
  const DEFAULT_ROUTE = { provider: 'deepseek', model: 'deepseek-v4-pro' }
  function fakeTimer() {
    const timers: Array<{ delayMs: number; every: boolean; callback: () => void; isLive: boolean }> = []
    const add = (every: boolean) => (callback: () => void, delayMs: number) => {
      const t = { delayMs, every, callback, isLive: true }
      timers.push(t)
      return () => { t.isLive = false }
    }
    return { timers, timeout: add(false), interval: add(true) }
  }
  /**
   * 到点触发第一次检查（一次性定时器触发后就不在了），分别触发体检和梦境的首拍，等两边各自收尾。
   * 定时器回调不交出 promise：经原型上原样透传的 spy 拿到这两轮各自的返回值，不另调一次 recheck（会多补查一遍）。
   */
  async function fireFirstCheck(first: Array<{ callback: () => void; isLive: boolean }>) {
    const checkupRounds = vi.spyOn(AutoCheckupScheduler.prototype, 'recheck')
    const dreamsRounds = vi.spyOn(DreamsScheduler.prototype, 'recheck')
    try {
      for (const timer of first) { timer.isLive = false; timer.callback() }
      expect(checkupRounds).toHaveBeenCalledTimes(1)
      expect(dreamsRounds).toHaveBeenCalledTimes(1)
      await checkupRounds.mock.results[0]!.value
      await Promise.all(dreamsRounds.mock.results.map(r => r.value))
    } finally {
      checkupRounds.mockRestore()
      dreamsRounds.mockRestore()
    }
  }

  it('后台嵌入遇到意外错误时只警告，这一拍正常结束，下一拍继续', async () => {
    const timer = fakeTimer()
    const ctx = mockCtx({ timer })
    const warn = vi.fn()
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
    const timeout = useVectorClock(1_700_000_000_000)
    const fetcher = vi.spyOn(globalThis, 'fetch')
      .mockImplementationOnce(() => { throw new Error('外部异常原文') })
      .mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    try {
      await apply({ ...ctx, logger: { info() {}, warn, error() {} } } as never,
        new Config({ memoryRoot, search: { semantic, source: 'memory', memoryQuotes: false } } as never))
      const tick = timer.timers.find(t => t.every && t.isLive && t.delayMs === 5000)!
      warn.mockClear()
      await tick.callback()
      expect(warn.mock.calls).toEqual([[expect.stringContaining('后台嵌入')]])
      expect(warn.mock.calls[0][0]).not.toContain('外部异常原文')
      await tick.callback()
      expect(fetcher).toHaveBeenCalledTimes(2)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      await ctx.dispose()
      fetcher.mockRestore()
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('只查记忆时五秒首拍回填，注册的检索工具复用同一来源，每次请求现取凭据', async () => {
    const timer = fakeTimer()
    const base = mockCtx({ timer })
    const resolve = vi.fn(async (_ref: string) => ({ value: 'test' }))
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const ctx = {
      ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => name === 'credentials' ? { resolve } : base.get(name),
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test', apiKeyRef: 'TEST_REF' }
    const timeout = useVectorClock(1_700_000_000_000)
    const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
    try {
      await apply(ctx as never, new Config({ memoryRoot, search: { semantic, source: 'memory', memoryQuotes: false } } as never))
      const search = () => defs.get('memory_search')!.execute({ query: 'release' }, fakeExec())
      expect(await search()).toMatchObject({ hits: [] })
      expect(fetcher).not.toHaveBeenCalled()
      const ticks = timer.timers.filter(t => t.every && t.isLive && t.delayMs === 5000)
      for (const tick of ticks) await tick.callback()
      expect(await search()).toMatchObject({ hits: [{ id: 'mem_seed', basis: 'semantic' }] })
      expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input)).toEqual([['条目\n摘要\n内容'], ['release']])
      expect(resolve.mock.calls).toEqual([['TEST_REF'], ['TEST_REF']])
      await ctx.dispose()
      expect(ticks.every(t => !t.isLive)).toBe(true)
    } finally {
      fetcher.mockRestore()
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('语义检索默认关闭：填了地址和模型、有记忆可嵌，推进多轮计时器后仍没有向量文件或外发请求', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const timer = fakeTimer()
    const ctx = mockCtx({ timer })
    const fetcher = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('意外外发'))
    try {
      const semantic = { baseUrl: 'https://embed.test', model: 'test' }
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, search: { semantic } } as never))
      const intervals = timer.timers.filter(t => t.every && t.isLive)
      expect(intervals.length).toBeGreaterThan(0)
      for (let i = 0; i < 3; i++) for (const t of intervals) await t.callback()
      await ctx.dispose()
      const dir = localStateDir(memoryRoot)
      await mkdir(dir, { recursive: true })
      expect((await readdir(dir)).filter(name => name.startsWith('vectors-'))).toEqual([])
      expect(fetcher).not.toHaveBeenCalled()
    } finally { fetcher.mockRestore() }
  })

  it('到期的范围在后台体检：不借会话，用宿主当前的默认模型，写自动体检的完成记录；卸载后定时器停掉', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, 1)
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    // 自动体检在启动后 8 分钟首次检查，梦境先在 3 分钟检查
    const first = timer.timers.filter(t => !t.every)
    expect(first.map(t => t.delayMs).sort((a, b) => a - b)).toEqual([3 * 60_000, 8 * 60_000])
    // 到点：一次性定时器触发后就不在了
    await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
    expect((await new CheckupRecordStore(sidecar.checkups).list()).map(r => r.completed?.by)).toEqual(['auto'])
    expect(ctx.llmRequests).toHaveLength(1)
    expect(ctx.llmRequests[0]).toMatchObject(DEFAULT_ROUTE)
    // 不借会话：请求带的是这次体检另起的 id，不是哪个对话的
    expect(ctx.llmRequests[0]).toHaveProperty('sessionId', expect.stringMatching(/^plastic-memory-checkup-/))
    // 完成记录由执行器写；之后还要重写视图、放掉认领，认领的心跳停了只剩每 10 分钟的检查
    expect(timer.timers.filter(t => t.isLive).map(t => [t.delayMs, t.every])).toEqual([[5_000, true], [10 * 60_000, false], [10 * 60_000, true]])
    await ctx.dispose()
    expect(timer.timers.filter(t => t.isLive)).toEqual([])
  })

  it.each([
    ['到期的范围马上体检，不等 10 分钟一次的检查', 1, ['auto']],
    ['自动体检是仅手动：查一次，不体检', 'manual', []],
  ] as const)('关掉记忆梦境后自动体检接手：%s', async (_, frequency, completedBy) => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, frequency)
    await new DreamsStore(sidecar.dreams, sidecar.dreamMarks).setEnabled('all', true)
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      timer: fakeTimer(), agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] },
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
    })
    const rounds = vi.spyOn(AutoCheckupScheduler.prototype, 'recheck')
    const dreamsRounds = vi.spyOn(DreamsScheduler.prototype, 'recheck')
    try {
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
      const agent = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined } }
      const out = await defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'set-dreams', scope: { kind: 'all' }, enabled: false }).slice('/memory'.length), agent })
      expect(JSON.parse(out.text!)).toMatchObject({ ok: true })
      // 一个定时器都没触发过：这一轮只能是关梦境叫起来的
      expect(rounds).toHaveBeenCalledTimes(1)
      expect(dreamsRounds).toHaveBeenCalledTimes(1)
      await rounds.mock.results[0]!.value
      expect((await new CheckupRecordStore(sidecar.checkups).list()).map(r => r.completed?.by)).toEqual(completedBy)
      expect(ctx.llmRequests).toHaveLength(completedBy.length)
    } finally {
      rounds.mockRestore()
      dreamsRounds.mockRestore()
      await ctx.dispose()
    }
  })

  it('记忆梦境的下钻上限写坏了：梦境查一轮时坏配置告警点名这个键；写对了不点名', async () => {
    const DREAMS_BAD_CONFIG = '记忆梦境的配置有不能用的值'
    const badConfigWarning = async (brewingDreams: Record<string, number>) => {
      const memoryRoot = await seedMemory(await makeTmpRoot())
      await new AutoCheckupSettingStore(sidecarAt(memoryRoot).autoCheckups).set({ kind: 'all' }, 1)
      const warnings: string[] = []
      const timer = fakeTimer()
      const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
      await apply({ ...ctx, logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} } } as never, new Config({ memoryRoot, brewingDreams } as never))
      // 梦境独立首拍查门槛，配置有坏值时记一条告警
      await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
      expect(warnings.some(w => w.includes(DREAMS_BAD_CONFIG))).toBe(true)
      await ctx.dispose()
      return warnings.find(w => w.includes(DREAMS_BAD_CONFIG))!
    }
    expect(await badConfigWarning({ maxDrillDowns: -1 })).toContain('maxDrillDowns')
    // 另一个键写坏了，告警照样出，但不点名写对了的下钻上限
    const other = await badConfigWarning({ maxDrillDowns: 3, minIntervalDays: -1 })
    expect(other).toContain('minIntervalDays')
    expect(other).not.toContain('maxDrillDowns')
  })

  it('记忆梦境跑完一次、放掉认领之后，重写待处理视图', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const sidecar = sidecarAt(memoryRoot)
    await new AutoCheckupSettingStore(sidecar.autoCheckups).set({ kind: 'all' }, 1)
    await new DreamsStore(sidecar.dreams, sidecar.dreamMarks).setEnabled('all', true)
    const timer = fakeTimer()
    const ctx = mockCtx({ timer, agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] }, commands: { register: () => () => {} } })
    const finished = vi.spyOn(DreamsStore.prototype, 'complete')
    const stopped = vi.spyOn(DreamsStore.prototype, 'stop')
    const requests = vi.spyOn(ViewWriter.prototype, 'request')
    try {
      await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, brewingDreams: { minChanges: 1, idleMinutes: 1 } } as never))
      await fireFirstCheck(timer.timers.filter(t => !t.every && t.isLive))
      // 梦境这次运行收了尾（做完或没做完）
      const ended = [...finished.mock.invocationCallOrder, ...stopped.mock.invocationCallOrder]
      expect(ended).toHaveLength(1)
      const pendingAfter = requests.mock.calls.flatMap((args, i) => (args[0]?.includes('pending') === true && requests.mock.invocationCallOrder[i]! > ended[0]! ? [i] : []))
      expect(pendingAfter).not.toEqual([])
    } finally {
      finished.mockRestore()
      stopped.mockRestore()
      requests.mockRestore()
      await ctx.dispose()
    }
  })

  it('立即运行记忆梦境：第一步还没做完时体检视图已写着这次正在运行，运行结束后写着这次的结局', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      timer: fakeTimer(), agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE }, agents: { list: () => [] },
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    // 第一步（维护）挂起，等测试读完视图再放行
    let reached!: () => void
    const isReached = new Promise<void>(resolve => { reached = resolve })
    let proceed!: () => void
    const gate = new Promise<void>(resolve => { proceed = resolve })
    const maintain = MemoryStore.prototype.maintain
    const held = vi.spyOn(MemoryStore.prototype, 'maintain').mockImplementation(async function (this: MemoryStore, scope) {
      reached()
      await gate
      return maintain.call(this, scope)
    })
    const globalScope = async () => checkupViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE), 'utf8')))
      .scopes.find(s => s.scope.kind === 'global')
    const globalRun = async () => (await globalScope())?.dreams?.run
    try {
      const agent = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined } }
      const ran = defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'run-dreams', scope: { kind: 'global' }, force: true }).slice('/memory'.length), agent })
      await isReached
      const during = await globalRun()
      const claimedBy = (await globalScope())?.claimedBy
      proceed()
      // 结局取决于替身模型的回复，这里只认它是这次运行收成的那个
      const out = JSON.parse((await ran).text!) as { ok: boolean; dreams: { kind: string; runId: string } }
      expect(out.ok).toBe(true)
      expect(out.dreams.runId).toEqual(expect.any(String))
      expect(during).toMatchObject({ state: 'running', entryId: out.dreams.runId })
      // 梦境的认领不写占用者，界面才照运行状态说
      expect(claimedBy).toBeUndefined()
      expect(await globalRun()).toMatchObject({ state: out.dreams.kind })
    } finally {
      // 断言没过时也要放行：卸载插件会等这次运行收尾
      proceed()
      held.mockRestore()
      await ctx.dispose()
    }
  })

  it('没有计时服务的宿主：不创建调度器，插件照常挂载', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await new AutoCheckupSettingStore(sidecarAt(memoryRoot).autoCheckups).set({ kind: 'all' }, 1)
    const ctx = mockCtx({ agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE } })
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    expect(ctx.registered).toContain('memory_scan')
    expect(ctx.llmRequests).toEqual([])
  })

  it('手动体检用设置里选的模型：没选时用宿主默认模型，都不借发命令那个会话的模型', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    // 宿主 llm 服务带上列模型的部分：选的模型查得到才会用它
    const models = [{ id: 'deepseek-v4-flash', name: 'flash' }, { id: 'deepseek-v4-pro', name: 'pro' }]
    const hostLlm = { ...(ctx.get('llm') as object), listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }], listModels: async () => models, resolveModelInfo: async () => ({}) }
    const get = (name: string) => (name === 'llm' ? hostLlm : ctx.get(name))
    await apply({ ...ctx, get, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const scan = async (agent: unknown) => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent })).text!) as Record<string, unknown>
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const modelsOf = (from: number) => ctx.llmRequests.slice(from).map(r => (r as { model?: string }).model)

    expect(await scan(routed)).toMatchObject({ ok: true, cmd: 'scan' })
    expect(modelsOf(0)).not.toHaveLength(0)
    expect(new Set(modelsOf(0))).toEqual(new Set([DEFAULT_ROUTE.model]))

    await new ModelSelectionStore(sidecarAt(memoryRoot).modelSelections).set('checkup', { provider: 'deepseek', model: 'deepseek-v4-flash' })
    const before = ctx.llmRequests.length
    expect(await scan(routed)).toMatchObject({ ok: true, cmd: 'scan' })
    expect(modelsOf(before)).not.toHaveLength(0)
    expect(new Set(modelsOf(before))).toEqual(new Set(['deepseek-v4-flash']))
  })

  it('没选体检的模型、宿主也没有默认模型：手动体检回 llm-unavailable，不改用发命令那个会话的模型', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const r = JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    expect(r).toMatchObject({ ok: false, cmd: 'scan', code: 'llm-unavailable' })
    expect(ctx.llmRequests).toEqual([])
  })

  it('体检选的模型读不出：手动体检回失败并说明原因，不调任何模型（不退回宿主默认模型，也不借会话的模型）；选择文件原样留着', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const broken = await breakModelSelection(memoryRoot, 'checkup', 'bad-json')
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
    const r = JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    expect(r).toMatchObject({ ok: false, code: 'selection-unreadable', detail: expect.stringContaining('读不出来') })
    expect(ctx.llmRequests).toEqual([])
    expect(await readFile(broken.path, 'utf8')).toBe(broken.text)
  })

  it('界面全库体检：用体检的模型，不随发命令的会话变；全局与各项目的记忆都交给内容检查', async () => {
    const memoryRoot = await seedMemory(await makeTmpRoot())
    for (const [ws, id] of [['/tmp/pm-wire-proj-a', 'mem_wire_a'], ['/tmp/pm-wire-proj-b', 'mem_wire_b']] as const) {
      const dir = join(memoryRoot, workspaceDirName(ws))
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, WORKSPACE_MARKER), ws, 'utf8')
      await writeFile(join(dir, `${id}.md`), encodeRecord(record({ id, scope: 'workspace', workspacePath: ws }), {}), 'utf8')
    }
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }> = []
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } },
      agentDefaultModel: { currentSelection: () => DEFAULT_ROUTE },
    })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const agentOn = (sessionId: string, model: string) =>
      ({ session: { header: { id: sessionId }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model } })
    const scan = async (agent: unknown) => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {}', agent })).text!) as Record<string, unknown>

    expect(await scan(agentOn('sess-a', 'session-model'))).toMatchObject({ ok: true, cmd: 'scan' })
    expect(ctx.llmRequests.length).toBeGreaterThan(0)
    expect(ctx.llmRequests.every(r => (r as { model?: string }).model === DEFAULT_ROUTE.model)).toBe(true)
    const sent = JSON.stringify(ctx.llmRequests)
    for (const id of ['mem_seed', 'mem_wire_a', 'mem_wire_b']) expect(sent).toContain(id)

    // 换一个路由到别的模型的会话再体检：添一条记忆，免得内容检查全走缓存、一次请求都不发
    await writeFile(join(memoryRoot, 'global', 'mem_wire_new.md'), encodeRecord(record({ id: 'mem_wire_new' }), {}), 'utf8')
    const before = ctx.llmRequests.length
    expect(await scan(agentOn('sess-b', 'other-session-model'))).toMatchObject({ ok: true, cmd: 'scan' })
    expect(ctx.llmRequests.length).toBeGreaterThan(before)
    expect(ctx.llmRequests.slice(before).every(r => (r as { model?: string }).model === DEFAULT_ROUTE.model)).toBe(true)
  })
})

/** 体检后续段：手动体检之后在后台给新冲突生成处理建议；插件卸载时取消它，视图文件里不留「正在生成」。 */
describe('体检后续段接线', () => {
  type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }
  const routed = { session: { header: { id: 'sess-x' }, seq: 1, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'session-model' } }
  const CHECKUP_ROUTE = { provider: 'deepseek', model: 'deepseek-v4-flash' }
  const conflictFound: StreamChunk[] = [
    { type: 'text-delta', index: 0, text: JSON.stringify({ findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', suggestedAction: '裁决' }] }) },
    { type: 'finish', reason: { kind: 'stop' } },
  ]

  /**
   * 两条互相矛盾的全局记忆；llm 缺省用替身 ctx 的脚本化假模型，给了就换成它。
   * sessionQuery：宿主会话查询的替身（缺省缺席）；给了时两条记忆各带一段出处（会话 sess-<记忆 id>）。
   */
  async function boot(llm?: { stream(req: unknown): AsyncIterable<StreamChunk> }, o: { sessionQuery?: unknown } = {}) {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    for (const [id, content] of [['mem_a', '用 pnpm'], ['mem_b', '用 npm']] as const) {
      const source = o.sessionQuery === undefined ? {} : { source: { sessionId: `sess-${id}`, eventRange: [0, 2] as [number, number], sourceMode: 'user-explicit' as const } }
      await writeFile(join(memoryRoot, 'global', `${id}.md`), encodeRecord(record({ id, name: id, content, ...source }), {}), 'utf8')
    }
    const defs: CommandDef[] = []
    // 体检用宿主默认模型（没选体检模型）：和下面借来的会话的模型不是同一个
    const ctx = mockCtx({
      commands: { register: (def) => { defs.push(def as CommandDef); return () => {} } }, agentDefaultModel: { currentSelection: () => CHECKUP_ROUTE },
      ...(o.sessionQuery !== undefined ? { sessionQuery: o.sessionQuery } : {}),
    })
    const get = (name: string) => (name === 'llm' && llm !== undefined ? llm : ctx.get(name))
    const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<unknown> }>()
    const register = (def: { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }) => { tools.set(def.name, def); return ctx.tools.register(def) }
    await apply({ ...ctx, get, tools: { register }, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const scanGlobal = async () => JSON.parse((await defs[0]!.handler({ rawInput: ' scan {"layer":{"kind":"global"}}', agent: routed })).text!) as Record<string, unknown>
    const pendingView = async () => pendingViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8')))
    const ledger = () => new PendingDecisionsStore(sidecarAt(memoryRoot).pending).list()
    return { ctx, tools, scanGlobal, pendingView, ledger, memoryRoot }
  }
  /**
   * 后续段在后台跑（手动体检不等它）：经原型上原样透传的 spy 记下之后每一段的返回值，用例结束时恢复。
   * settled() 确认只起了一段，等它跑完（写完账本、重写完待处理视图）。
   */
  let suggestionRuns: { mockRestore(): void } | undefined
  afterEach(() => {
    suggestionRuns?.mockRestore()
    suggestionRuns = undefined
  })
  function watchSuggestionRuns() {
    const runs = vi.spyOn(CheckupSuggestions.prototype, 'run')
    suggestionRuns = runs
    return {
      async settled() {
        expect(runs).toHaveBeenCalledTimes(1)
        await runs.mock.results[0]!.value
      },
    }
  }

  it('手动体检扫出横向冲突后，后续段在后台用同一个模型生成建议：账本条目记上建议，待处理视图带着它', async () => {
    const t = await boot()
    t.ctx.llmScript.push(conflictFound, [
      { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const suggestions = watchSuggestionRuns()
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    const [entry] = await t.ledger()
    expect(entry).toMatchObject({ memoryIds: ['mem_a', 'mem_b'], suggestion: { action: 'keep-a' } })
    const item = (await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')
    expect(item).toMatchObject({ decisionId: entry!.id, suggestion: { action: 'keep-a' } })
    expect(item).not.toHaveProperty('isGeneratingSuggestion')
    expect(t.ctx.llmRequests).toHaveLength(2)
    expect(t.ctx.llmRequests[1]).toMatchObject({ provider: 'deepseek', model: 'deepseek-v4-flash' })
  })

  it('体检复判与后续建议各回查双方出处：三次模型调用按序执行，原话进入两段提示词并记下回查状态', async () => {
    const reads: string[] = []
    const sessionQuery = {
      readEvent: async ({ sessionId }: { sessionId: string }) => {
        reads.push(sessionId)
        return { events: [{ type: 'user/message', seq: 1, data: { id: `u-${sessionId}`, role: 'user', content: [{ type: 'text', text: `${sessionId} 里的原话` }], source: { kind: 'user' } } }] }
      },
    }
    const t = await boot(undefined, { sessionQuery })
    t.ctx.llmScript.push(conflictFound, [
      { type: 'text-delta', index: 0, text: '{"verdict":"conflict","summary":"出处确认包管理器矛盾","suggestedAction":"裁决"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ], [
      { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
    const suggestions = watchSuggestionRuns()
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    expect((await t.ledger())[0]).toMatchObject({ sourceCheck: 'checked', suggestion: { action: 'keep-a', isSourced: true } })
    expect(reads.sort()).toEqual(['sess-mem_a', 'sess-mem_a', 'sess-mem_b', 'sess-mem_b'])
    expect(t.ctx.llmRequests).toHaveLength(3)
    expect(t.ctx.llmRequests[1]).toMatchObject({ system: SOURCE_CHECK_SYSTEM_PROMPT })
    expect(t.ctx.llmRequests[2]).toMatchObject({
      system: expect.stringContaining('给出一个处理结论和一句理由。用户看过结论和理由后，再决定是否采纳。'),
    })
    for (const request of t.ctx.llmRequests.slice(1)) {
      const prompt = JSON.stringify(request.messages)
      expect(prompt).toContain('sess-mem_a 里的原话')
      expect(prompt).toContain('sess-mem_b 里的原话')
    }
  })

  it('对话里 agent 调 memory_scan 扫出冲突：不跟着生成建议；之后在记忆页手动体检才生成，用的是体检的模型', async () => {
    /** 生成建议的那几次调用各用了哪个模型；体检的内容检查一律回一条横向冲突。 */
    const suggestionModels: string[] = []
    const llm = {
      async *stream(req: { model?: string; messages: unknown[] }): AsyncIterable<StreamChunk> {
        if (!JSON.stringify(req.messages).includes('## 记忆 A')) {
          yield* conflictFound
          return
        }
        suggestionModels.push(req.model ?? '')
        yield { type: 'text-delta', index: 0, text: '{"action":"keep-a","reason":"A 是明确说过的"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const t = await boot(llm)
    const cwd = await makeTmpRoot()
    await seedProjectMemory(t.memoryRoot, cwd)
    const exec = fakeExec({
      agent: { session: { header: { id: 'sess-chat', cwd }, seq: 0, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'chat-model' } } as unknown as ToolRunContext['agent'],
    })
    const suggestions = watchSuggestionRuns()
    await t.tools.get('memory_scan')!.execute({ layers: 'semantic' }, exec)
    const [entry] = await t.ledger()
    expect(entry).toMatchObject({ memoryIds: ['mem_a', 'mem_b'] })
    expect(entry!.suggestion).toBeUndefined()
    // 对话里那次如果也跟出一段，会先于下面这段用对话的模型生成；这里只该有记忆页这一段、用体检的模型
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestions.settled()
    expect((await t.ledger())[0]).toMatchObject({ id: entry!.id, suggestion: { action: 'keep-a' } })
    expect(suggestionModels).toEqual(['deepseek-v4-flash'])
  })

  it('建议生成到一半（模型调用一直不返回）时卸载插件：卸载照常完成，落盘的待处理视图里不留「正在生成」标记', async () => {
    let calls = 0
    let markStarted!: () => void
    const suggestionStarted = new Promise<void>(resolve => { markStarted = resolve })
    // 第一次调用是体检的内容检查，回一条横向冲突；之后是生成建议，挂住不返回，也不理取消信号
    const llm = {
      async *stream(): AsyncIterable<StreamChunk> {
        if (++calls === 1) {
          yield* conflictFound
          return
        }
        markStarted()
        await new Promise<never>(() => {})
      },
    }
    const t = await boot(llm)
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    await suggestionStarted
    // 前提：生成开始前已写出带标记的视图
    expect((await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')).toMatchObject({ isGeneratingSuggestion: true })

    await t.ctx.dispose()

    const items = (await t.pendingView()).items
    expect(items.map(i => i.kind)).toContain('conflict-horizontal')
    expect(items.filter(i => 'isGeneratingSuggestion' in i)).toEqual([])
  })

  it('卸载时后续段正卡在读账本（读盘不受取消管，收不了尾）：卸载不等它，自己清掉标记、重写待处理视图，文件里不留「正在生成」', async () => {
    const t = await boot()
    t.ctx.llmScript.push(conflictFound)
    expect(await t.scanGlobal()).toMatchObject({ ok: true, cmd: 'scan' })
    // 体检返回后，待处理视图的下一次替换是后续段写出标记；紧接着它重读这条冲突的账本文件，在这里挂住（只挂这一次）
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let markHeld!: () => void
    const held = new Promise<void>(resolve => { markHeld = resolve })
    let isArmed = false
    const ledgerDir = `${join(STATE_DIR, 'pending')}${sep}`
    fsTrace.hold = call => {
      if (call.startsWith('rename(') && call.includes(`${GUI_VIEW_FILES.pending}.tmp-`)) isArmed = true
      else if (isArmed && call.startsWith('readFile(') && call.includes(ledgerDir) && call.endsWith('.json)')) {
        isArmed = false
        fsTrace.hold = undefined
        markHeld()
        return gate
      }
      return undefined
    }
    try {
      await held
      // 前提：后续段挂住时，盘上的视图带着标记
      expect((await t.pendingView()).items.find(i => i.kind === 'conflict-horizontal')).toMatchObject({ isGeneratingSuggestion: true })

      await t.ctx.dispose()

      const items = (await t.pendingView()).items
      expect(items.map(i => i.kind)).toContain('conflict-horizontal')
      expect(items.filter(i => 'isGeneratingSuggestion' in i)).toEqual([])
    } finally {
      release()
    }
  })
})

describe('侧表与旧 KV 导入接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  function withTools(base: ReturnType<typeof mockCtx>) {
    const defs = new Map<string, ToolDef>()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    return { ctx, defs }
  }
  // 含一条 global 记忆：list 只列含可见记录的快照
  const snap = (id: string): MemorySnapshot => {
    const r = record({ id: `mem_${id}` })
    return { id, createdAt: Date.now(), operation: 'manual', description: id, memoryIds: [r.id], data: [r] }
  }
  const pd = (id: string): PendingDecision => ({ id, memoryIds: ['mem_a', 'mem_b'], summary: id, firstSeenAt: 1 })
  async function readMarker(memoryRoot: string) {
    return kvImportMarkerSchema.parse(JSON.parse(await readFile(join(memoryRoot, STATE_DIR, KV_IMPORT_MARKER), 'utf8')))
  }

  it('注册列表只要求 tools：不要求 storageDomain，快照走自己的消息、不要求 systemPrompt', () => {
    expect(inject).toEqual(['tools'])
  })

  it('加载期零侧表 I/O：apply 返回时 .state/ 不存在，旧域没被打开（即使已有记忆文件）', async () => {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'a.md'), encodeRecord(record({ id: 'mem_a' }), {}), 'utf8')
    const base = mockCtx({ storageDomain: true })
    await apply(withTools(base).ctx as never, new Config({ memoryRoot } as never))
    await expect(stat(join(memoryRoot, STATE_DIR))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(base.domain.opens).toBe(0)
  })

  it('有 storageDomain：首次侧表访问时导入 snapshots 与 pending（不导 recall_stats / scan_cache），写 kv 标记、删掉旧行并关域', async () => {
    const memoryRoot = await makeTmpRoot()
    const base = mockCtx({ storageDomain: true })
    const kv = (name: string) => { const t = new HostKvTable(); base.tables.set(name, t); return t }
    await kv('snapshots').put('snap_old', snap('snap_old'))
    await kv('pending_decisions').put('pd_old', pd('pd_old'))
    await kv('recall_stats').put('mem_a', { id: 'mem_a', recallCount: 3, lastRecalledAt: 1 })
    await kv('scan_cache').put('cache_all', { id: 'cache_all', scannedAt: 1, scope: 'all', findings: [] })
    const { ctx, defs } = withTools(base)
    await apply(ctx as never, new Config({ memoryRoot } as never))

    const out = await defs.get('memory_snapshot')!.execute({ action: 'list' }, fakeExec()) as { snapshots: Array<{ id: string }> }
    expect(out.snapshots.map(s => s.id)).toEqual(['snap_old'])
    const state = join(memoryRoot, STATE_DIR)
    expect(await readdir(join(state, 'snapshots'))).toEqual(['snap_old.json'])
    expect(await readdir(join(state, 'pending'))).toEqual(['pd_old.json'])
    await expect(stat(join(state, 'scan-cache'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(state, RECALL_STATS_FILE))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readMarker(memoryRoot)).toMatchObject({ version: 1, source: 'kv', counts: { snapshots: 1, pending: 1 } })
    // 读一次、删一次，各自开关域
    expect(base.domain).toEqual({ opens: 2, closes: 2 })
    // 导入的两张表清空，不再留副本；另两张表不碰
    expect([...base.tables.get('snapshots')!.keys()]).toEqual([])
    expect([...base.tables.get('pending_decisions')!.keys()]).toEqual([])
    expect([...base.tables.get('recall_stats')!.keys()]).toEqual(['mem_a'])
    expect([...base.tables.get('scan_cache')!.keys()]).toEqual(['cache_all'])
  })

  it('标记已存在：不再打开旧域', async () => {
    const memoryRoot = await makeTmpRoot()
    await sidecarAt(memoryRoot).snapshots.list() // 无旧 KV 的实例先写下 none 标记
    const base = mockCtx({ storageDomain: true })
    base.tables.set('snapshots', new HostKvTable())
    await base.tables.get('snapshots')!.put('snap_old', snap('snap_old'))
    const { ctx, defs } = withTools(base)
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const out = await defs.get('memory_snapshot')!.execute({ action: 'list' }, fakeExec()) as { snapshots: unknown[] }
    expect(out.snapshots).toEqual([])
    expect(base.domain.opens).toBe(0)
  })

  it('storageDomain 缺席：照常挂载默认的工具，侧表照常可用；不写标记、本进程只探测一次（服务可能只是暂时没挂上，下次启动再探）', async () => {
    const memoryRoot = await makeTmpRoot()
    const base = mockCtx()
    let probes = 0
    const get = base.get
    const { ctx, defs } = withTools({ ...base, get: (name: string) => { if (name === 'storageDomain') probes++; return get(name) } })
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect([...defs.keys()].sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools',
      'memory_save', 'memory_search', 'memory_snapshot', 'memory_source',
    ])
    await defs.get('memory_snapshot')!.execute({ action: 'create' }, fakeExec())
    await defs.get('memory_snapshot')!.execute({ action: 'list' }, fakeExec())
    expect(probes).toBe(1)
    await expect(stat(join(memoryRoot, STATE_DIR, KV_IMPORT_MARKER))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await sidecarAt(memoryRoot).snapshots.list())).toHaveLength(1)
  })

  it('storageDomain 在但两张表都空：写 source: none 的标记，只开关一次域', async () => {
    const memoryRoot = await makeTmpRoot()
    const base = mockCtx({ storageDomain: true })
    const { ctx, defs } = withTools(base)
    await apply(ctx as never, new Config({ memoryRoot } as never))
    await defs.get('memory_snapshot')!.execute({ action: 'list' }, fakeExec())
    expect(await readMarker(memoryRoot)).toMatchObject({ source: 'none', counts: { snapshots: 0, pending: 0 } })
    expect(base.domain).toEqual({ opens: 1, closes: 1 })
  })

  it('memory_search 命中只写 .state/recall-stats.json', async () => {
    const memoryRoot = await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', 'a.md'), encodeRecord(record({ id: 'mem_a', content: '斑马 zebra' }), {}), 'utf8')
    const { ctx, defs } = withTools(mockCtx())
    await apply(ctx as never, new Config({ memoryRoot } as never))
    await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec())
    expect(await sidecarAt(memoryRoot).recallStats.get('mem_a')).toMatchObject({ recallCount: 1 })
  })
})

const userSaid = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** 会话可见历史里本插件的快照文本，按出现顺序。 */
const visibleSnapshots = (session: Session) =>
  session.deriveMessages().map(snapshotTextOf).filter((text): text is string => text !== undefined)

/**
 * 注入链：快照是本插件自己的一条 user 消息，发送点只有 agent/pre-step 与
 * agent/request-error 两个监听，发不发只看会话可见历史里最后一份快照。测试台按宿主回合循环的顺序走一步：
 * pre-step（next 里先做里层监听的事，如压缩）→ 第一步没有消息时宿主直接收尾 → 否则先写系统提示词、再按序写入 decision 的消息。
 */
describe('注入链接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  type Decision = { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true } | { kind: 'reject' }

  async function boot(opts: { memories?: Array<Parameters<typeof record>[0]>; memoryRoot?: string; get?: (name: string) => unknown } = {}) {
    const defs = new Map<string, ToolDef>()
    const errors: unknown[][] = []
    const base = mockCtx({ commands: { register: () => () => {} } })
    const ctx = {
      ...base,
      ...(opts.get === undefined ? {} : { get: opts.get }),
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error: (...args: unknown[]) => { errors.push(args) } },
    }
    const memoryRoot = opts.memoryRoot ?? await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    for (const m of opts.memories ?? [{ id: 'mem_old', type: 'preference', content: '压缩前就有的偏好' }]) {
      await writeFile(join(memoryRoot, 'global', `${m!.id}.md`), encodeRecord(record(m), {}), 'utf8')
    }
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const preStep = ctx.listeners.get('agent/pre-step')!
    const requestError = ctx.listeners.get('agent/request-error')!
    const onEvent = ctx.listeners.get('session/event')!

    /** 宿主走一步：pre-step 的 next 先做 inner（里层监听，如压缩）再交出 decision；返回 pre-step 的结果。 */
    const step = async (session: Session, n: number, o: { messages?: UserMessage[]; decision?: Decision; inner?: () => void; signal?: AbortSignal; turn?: number } = {}) => {
      const messages = o.messages ?? []
      const proposed: Decision = o.decision ?? { kind: 'enter', messages }
      const signal = o.signal ?? new AbortController().signal
      const turn = o.turn ?? 1
      const decision = await preStep({ agent: { session }, messages, turn, step: n, signal }, async () => { o.inner?.(); return proposed }) as Decision
      if (decision.kind !== 'enter' || signal.aborted || (n === 1 && decision.messages.length === 0)) return decision
      if (session.surface.nodes.length === 0) {
        session.append('system/message', { turn, step: n, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
      }
      for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
      return decision
    }
    /** 一次请求失败：里层监听先做 inner（如压缩）再交出 action。 */
    const failRequest = (session: Session, action: { kind: 'retry' } | undefined, o: { inner?: () => void; signal?: AbortSignal } = {}) =>
      requestError({
        agent: { session }, turn: 1, step: 2, provider: 'deepseek', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' },
        retryPolicy: undefined, signal: o.signal ?? new AbortController().signal,
      }, async () => { o.inner?.(); return action })
    /**
     * 宿主压缩，顺序同压缩插件：summary、带 replace 的 checkpoint 遮蔽系统提示词之后的全部节点、compaction/end。
     * 失败的压缩什么都不遮蔽，只有带 error 的 compaction/end。
     */
    const compact = (session: Session, o: { error?: string; time?: number } = {}) => {
      const time = o.time ?? Date.now()
      if (o.error !== undefined) {
        onEvent(session, { type: 'compaction/end', time, data: { compactionId: 'cmp', turn: 1, error: o.error } })
        return
      }
      const shadowed = session.surface.nodes.slice(1)
      // compaction 事件的类型由压缩插件增广，不在本插件的类型图里，按最小结构写入
      const appendCompaction = (type: string, data: unknown) =>
        (session.append as unknown as (type: string, data: unknown) => { seq: (typeof shadowed)[number] }).call(session, type, data)
      const start = appendCompaction('compaction/start', { compactionId: 'cmp', turn: 1 })
      const summary = appendCompaction('compaction/summary', {
        compactionId: 'cmp', summary: '压缩摘要', shadowedRange: { start: shadowed[0], end: shadowed.at(-1) }, shadowedSeqs: shadowed,
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>压缩摘要</compacted-summary>' }], source: { kind: 'compaction' } as never,
      }), { surfaceOp: { op: 'replace', startSeq: shadowed[0]!, endSeq: shadowed.at(-1)! }, sourceEventSeqs: [start.seq, summary.seq, ...shadowed] })
      onEvent(session, { type: 'compaction/end', time, data: { compactionId: 'cmp', turn: 1 } })
    }
    /** 外部落一条新记忆，经工具入口刷新进内存（注入路径本身不刷新）。 */
    const addMemory = async () => {
      await writeFile(join(memoryRoot, 'global', 'new.md'),
        encodeRecord(record({ id: 'mem_new', type: 'preference', content: '压缩后新增的偏好 zebra' }), {}), 'utf8')
      await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec())
    }
    const search = async (session: Session, query: string) =>
      (await defs.get('memory_search')!.execute({ query }, fakeExec({ agent: { session } as unknown as ToolRunContext['agent'] }))) as { hits: Array<{ id: string; content: string }> }
    const recallStats = () => readFile(join(memoryRoot, STATE_DIR, RECALL_STATS_FILE), 'utf8').catch(() => '')
    const sessionView = (sessionId: string) => vi.waitFor(async () =>
      sessionViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, sessionViewFile(sessionId)), 'utf8'))))
    const listens = (name: string) => ctx.listeners.has(name)
    const tool = (name: string) => defs.get(name)!
    return { memoryRoot, errors, preStep, step, failRequest, compact, addMemory, search, recallStats, sessionView, listens, tool }
  }

  it('新会话第一步：快照放在 decision 最前返回，pre-step 里不直接写会话；宿主先写系统提示词再写 decision，快照落在系统提示词之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const hello = userSaid('你好')
    const decision = await t.preStep({ agent: { session }, messages: [hello], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [hello] })) as Extract<Decision, { kind: 'enter' }>
    expect(decision.messages.map(m => m.source.kind)).toEqual([SNAPSHOT_SOURCE_KIND, 'user'])
    expect(decision.messages[1]).toBe(hello)
    expect(session.surface.nodes).toEqual([])

    // 按宿主 step() 的顺序写入：系统提示词仍是 node 0
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
    expect(session.deriveMessages().map(m => [m.role, m.source.kind])).toEqual([['system', 'system-prompt'], ['user', SNAPSHOT_SOURCE_KIND], ['user', 'user']])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
  })

  it('第一步 decision 没有消息（宿主不调模型、直接收尾）：decision 原样返回，不写会话', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 1, { decision: empty })).toBe(empty)
    expect(session.surface.nodes).toEqual([])
  })

  it('之后的步 decision 没有消息、可见历史里没有快照（升级后续上的老会话）：直接追加一份，decision 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    session.append('user/message', userSaid('你好'), { surfaceOp: 'append' })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'user', SNAPSHOT_SOURCE_KIND])
  })

  it('可见历史里已有同文本快照：轮中的步、溢出重试、下一轮第一步都不再发，decision 与 action 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(await t.step(session, 3, { decision: empty })).toBe(empty)
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry)).toBe(retry)
    const nextTurn: Decision = { kind: 'enter', messages: [userSaid('继续')] }
    expect(await t.step(session, 1, { decision: nextTurn, turn: 2 })).toBe(nextTurn)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })

  it('pre-step 不吞 decision：reject 原样返回；带 startsRequestSeries 的 decision 原样返回（快照照常判断）', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const reject: Decision = { kind: 'reject' }
    expect(await t.step(session, 2, { decision: reject })).toBe(reject)
    const series: Decision = { kind: 'enter', messages: [], startsRequestSeries: true }
    expect(await t.step(session, 2, { decision: series })).toBe(series)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })

  it('轮中自动压缩：next 里遮蔽了快照，返回后同一步补发一份最新的，排在 checkpoint 之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty, inner: () => t.compact(session) })).toBe(empty)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('轮首自动压缩：decision 带用户消息时补发的快照放进 decision 最前，落在 checkpoint 之后、用户消息之前', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    await t.step(session, 1, { messages: [userSaid('继续')], turn: 2, inner: () => t.compact(session) })
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND, 'user'])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('失败的压缩（compaction/end 带 error，什么都没遮蔽）：不发，可见的仍是原来那份', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const [before] = visibleSnapshots(session)
    await t.addMemory()
    await t.step(session, 2, { inner: () => t.compact(session, { error: 'summary is not smaller than the shadowed content' }) })
    expect(visibleSnapshots(session)).toEqual([before])
  })

  it('溢出恢复：request-error 的 next 压缩后返回 retry，直接追加一份最新的，action 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry, { inner: () => t.compact(session) })).toBe(retry)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('request-error 不重试或已中止：不发，返回值原样透传', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    expect(await t.failRequest(session, undefined, { inner: () => t.compact(session) })).toBeUndefined()
    expect(visibleSnapshots(session)).toEqual([])
    const controller = new AbortController()
    controller.abort()
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry, { signal: controller.signal })).toBe(retry)
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('pre-step 的 signal 已中止：decision 原样返回，不发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const controller = new AbortController()
    controller.abort()
    const hello: Decision = { kind: 'enter', messages: [userSaid('你好')] }
    expect(await t.step(session, 1, { decision: hello, signal: controller.signal })).toBe(hello)
  })

  /** 一个已经写过系统提示词和用户消息、可见历史里还没有快照的会话：之后的空 decision 会直接追加快照。 */
  const sessionWithoutSnapshot = () => {
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    session.append('user/message', userSaid('你好'), { surfaceOp: 'append' })
    return session
  }

  it('pre-step 的 signal 已中止、本来会直接追加快照的那一步：不组装、不写会话、不计召回，decision 原样返回；之后没中止的步照常发', async () => {
    const t = await boot()
    const session = sessionWithoutSnapshot()
    const nodesBefore = [...session.surface.nodes]
    const statsBefore = await t.recallStats()
    const controller = new AbortController()
    controller.abort()
    const empty: Decision = { kind: 'enter', messages: [] }
    const readRaw = vi.spyOn(MemoryStore.prototype, 'readRaw')
    try {
      // 直接调监听：测试台的 step 遇到中止会自己提前返回，看不出插件做没做
      expect(await t.preStep({ agent: { session }, messages: [], turn: 1, step: 2, signal: controller.signal }, async () => empty)).toBe(empty)
      expect(readRaw).not.toHaveBeenCalled()
    } finally {
      readRaw.mockRestore()
    }
    expect(session.surface.nodes).toEqual(nodesBefore)
    expect(await t.recallStats()).toBe(statsBefore)

    await t.step(session, 3, { decision: empty })
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
  })

  it('pre-step 拿到 reject：可见历史里没有快照、本来该发的时候也不发，不组装，reject 原样返回', async () => {
    const t = await boot()
    const session = sessionWithoutSnapshot()
    const reject: Decision = { kind: 'reject' }
    const readRaw = vi.spyOn(MemoryStore.prototype, 'readRaw')
    try {
      expect(await t.step(session, 2, { decision: reject })).toBe(reject)
      expect(readRaw).not.toHaveBeenCalled()
    } finally {
      readRaw.mockRestore()
    }
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('组装失败：这一步不发、只记日志；下一个发送点恢复后发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const spy = vi.spyOn(MemoryStore.prototype, 'readRaw').mockRejectedValueOnce(new Error('disk gone'))
    try {
      const hello: Decision = { kind: 'enter', messages: [userSaid('你好')] }
      expect(await t.step(session, 1, { decision: hello })).toBe(hello)
      expect(t.errors).toHaveLength(1)
      expect(visibleSnapshots(session)).toEqual([])
      await t.step(session, 2)
      expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
    } finally {
      spy.mockRestore()
    }
  })

  // 解析超时放行要等满组装的超时（1.5 秒）：假的 setTimeout 推过去，不真等
  it('工作区解析超时：两步拿到同一份临时文本只发一次；解析落定后冻结的完整版不同，再发一次', async () => {
    const memoryRoot = await makeTmpRoot()
    const cwd = await makeTmpRoot() // resolveWorkspacePath 走 realpath，cwd 须真实存在
    const workspacePath = await realpath(cwd)
    const wsDir = join(memoryRoot, workspaceDirName(workspacePath))
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, WORKSPACE_MARKER), workspacePath, 'utf8')
    const now = Date.now()
    await writeFile(join(wsDir, 'local.md'), encodeRecord(record({
      id: 'mem_local', type: 'preference', scope: 'workspace', workspacePath, content: '仅本仓库生效的偏好',
      createdAt: now, updatedAt: now, lastConfirmedAt: now,
    }), {}), 'utf8')
    let settle!: () => void
    const gate = new Promise<void>(resolve => { settle = resolve })
    const workspaceRegistry = { resolveByPath: async () => { await gate; return { path: workspacePath } } }
    const t = await boot({ memoryRoot, get: name => (name === 'workspaceRegistry' ? workspaceRegistry : undefined) })
    const session = hostSession('sess-1', { cwd })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // 一直推到这一步做完：超时之外，路上的视图替换间隔等也用 setTimeout
      const settled = async (step: Promise<unknown>) => {
        let isDone = false
        const tracked = step.finally(() => { isDone = true })
        while (!isDone) await vi.advanceTimersByTimeAsync(100)
        await tracked
      }
      await settled(t.step(session, 1, { messages: [userSaid('你好')] }))
      await settled(t.step(session, 2))
      expect(visibleSnapshots(session)).toEqual([expect.not.stringContaining('仅本仓库生效的偏好')])

      settle()
      await settled(t.step(session, 3))
    } finally {
      vi.useRealTimers()
    }
    const [provisional, full] = visibleSnapshots(session)
    expect(provisional).toContain('压缩前就有的偏好')
    expect(full).toContain('仅本仓库生效的偏好')
    expect(visibleSnapshots(session)).toHaveLength(2)
  })

  it('记忆里的 {{ 原样出现在快照消息里（自有消息不过宿主的变量插值）', async () => {
    const t = await boot({ memories: [{ id: 'mem_vue', type: 'preference', content: 'Vue 模板写 {{ msg }}，CI 里写 ${{ secrets.NPM_TOKEN }}' }] })
    const session = hostSession('sess-1')
    const decision = await t.step(session, 1, { messages: [userSaid('你好')] }) as Extract<Decision, { kind: 'enter' }>
    const block = decision.messages[0]!.content[0] as { type: 'text'; text: string }
    expect(block.text).toContain('Vue 模板写 {{ msg }}，CI 里写 ${{ secrets.NPM_TOKEN }}')
    expect(visibleSnapshots(session)[0]).toContain('Vue 模板写 {{ msg }}')
  })

  it('子 agent 与 fork：各会话按自己的可见历史判断；fork 出的会话继承了同文本快照，不重发', async () => {
    const t = await boot()
    const parent = hostSession('sess-1')
    await t.step(parent, 1, { messages: [userSaid('你好')] })
    const child = hostSession('sess-sub', { delegationDepth: 1 })
    await t.step(child, 1, { messages: [userSaid('子任务')] })
    expect(visibleSnapshots(child)).toHaveLength(1)
    expect(visibleSnapshots(parent)).toHaveLength(1)

    const fork = hostSession('sess-fork', { parentSession: 'sess-1' as SessionId }, parent.snapshotEvents())
    const again: Decision = { kind: 'enter', messages: [userSaid('换个说法')] }
    expect(await t.step(fork, 1, { decision: again, turn: 2 })).toBe(again)
    expect(visibleSnapshots(fork)).toHaveLength(1)
  })

  it('待确认记录：持久型子会话的快照带自己创建的，不带兄弟的；一次性子会话与主会话都不带（mode 现读 subagent 投影）', async () => {
    const delegated = (sessionId: string) => ({ sessionId, depth: 1, parentSessionId: 'sess-1' })
    const memories = [
      { id: 'mem_main', type: 'preference', content: '主会话的偏好' },
      { id: 'mem_mine', type: 'preference', content: '子级自己存的偏好', delegation: delegated('sess-sub') },
      { id: 'mem_sib', type: 'preference', content: '兄弟子级存的偏好', delegation: delegated('sess-sib') },
    ]
    const snapshotOf = async (mode: 'continuable' | 'one-shot', session: Session) => {
      const projections = { stateOf: (_s: object, key: string) => (key === 'subagent' ? { identity: { mode, seq: 0 } } : undefined) }
      const t = await boot({ memories, get: name => (name === 'sessionProjections' ? projections : undefined) })
      await t.step(session, 1, { messages: [userSaid('子任务')] })
      return visibleSnapshots(session)[0]!
    }
    const continuable = await snapshotOf('continuable', hostSession('sess-sub', { delegationDepth: 1, parentSession: 'sess-1' as SessionId }))
    expect(continuable).toContain('主会话的偏好')
    expect(continuable).toContain('子级自己存的偏好')
    expect(continuable).not.toContain('兄弟子级存的偏好')
    const oneShot = await snapshotOf('one-shot', hostSession('sess-sub', { delegationDepth: 1, parentSession: 'sess-1' as SessionId }))
    expect(oneShot).toContain('主会话的偏好')
    expect(oneShot).not.toContain('子级自己存的偏好')
    // 主会话：投影即使给出持久型身份也不看（深度 0 不是子会话）
    const main = await snapshotOf('continuable', hostSession('sess-sub'))
    expect(main).not.toContain('子级自己存的偏好')
  })

  it('冻结只发生在发送点：第一步空 decision 不冻结、不计召回，检索照常给全文；发出之后计召回一次，检索换成说明', async () => {
    const t = await boot({ memories: [{ id: 'mem_core', type: 'preference', content: '测试里不要 mock 数据库' }] })
    const session = hostSession('sess-1')
    await t.step(session, 1)
    expect(await t.recallStats()).not.toContain('mem_core')
    expect((await t.search(session, '数据库')).hits[0]!.content).toBe('测试里不要 mock 数据库')

    await t.step(session, 1, { messages: [userSaid('你好')] })
    expect(JSON.parse(await t.recallStats())).toMatchObject({ mem_core: { recallCount: 1 } })
    expect((await t.search(session, '数据库')).hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
  })

  it('宿主压掉运行时上下文（极简模式、会话中途关掉）不影响快照：不挂组装；压缩后照常补发、冻结，检索新记忆换成说明', async () => {
    const t = await boot({ memories: [{ id: 'mem_core', type: 'preference', content: '测试里不要 mock 数据库' }] })
    expect(t.listens('system-prompt/assemble')).toBe(false)
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    await t.step(session, 2, { inner: () => t.compact(session) })
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
    expect((await t.search(session, 'zebra')).hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
    await vi.waitFor(async () => expect(await t.sessionView('sess-1')).toMatchObject({ origin: 'compacted' }))
  })

  it('快照来历：首次发送是对话开始时；成功压缩后补发是压缩后、带压缩时刻；失败的压缩不改', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await vi.waitFor(async () => expect(await t.sessionView('sess-1')).toMatchObject({ origin: 'start' }))
    await t.step(session, 2, { inner: () => t.compact(session, { error: 'summarizer failed', time: 4_000 }) })
    expect((await t.sessionView('sess-1')).compactedAt).toBeUndefined()
    await t.step(session, 3, { inner: () => t.compact(session, { time: 5_000 }) })
    await vi.waitFor(async () => expect(await t.sessionView('sess-1')).toMatchObject({ origin: 'compacted', compactedAt: 5_000 }))
  })

  it('快照来历读 turnBoundary 投影：本实例首次冻结时会话已过第 1 轮记为重新带入，即使可见历史里已有同文本快照、这次没发', async () => {
    const first = await boot()
    const session = hostSession('sess-1')
    await first.step(session, 1, { messages: [userSaid('你好')] })

    // 插件重载（新实例、同一记忆目录），续上同一段历史，已到第 3 轮
    const projections = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? { openTurnStartSeq: 1, lastTurn: 3 } : undefined) }
    const second = await boot({ memoryRoot: first.memoryRoot, get: name => (name === 'sessionProjections' ? projections : undefined) })
    const resumed = hostSession('sess-1', {}, session.snapshotEvents())
    const next: Decision = { kind: 'enter', messages: [userSaid('继续')] }
    expect(await second.step(resumed, 1, { decision: next, turn: 3 })).toBe(next)
    await vi.waitFor(async () => expect(await second.sessionView('sess-1')).toMatchObject({ origin: 'resumed' }))
  })

  it('同一记忆目录上的两个插件实例（两个进程）：一边 memory_save 存下的记忆，另一边新开的会话第一步就带入、能搜到', async () => {
    const a = await boot()
    const b = await boot({ memoryRoot: a.memoryRoot })
    const cwd = await realpath(await makeTmpRoot())
    // b 先跑过一个会话：读过一遍记忆目录
    const earlier = hostSession('sess-b1', { cwd })
    await b.step(earlier, 1, { messages: [userSaid('你好')] })
    expect(visibleSnapshots(earlier).join('')).not.toContain('kiwi')

    const writer = openUserTurn(hostSession('sess-a1', { cwd }))
    const saved = await a.tool('memory_save').execute(
      { action: 'create', scope: 'workspace', type: 'preference', name: '代码评审', content: '代码评审先看测试 kiwi', summary: '评审先看测试', sourceMode: 'user-explicit' },
      fakeExec({ agent: { session: writer, options: {} } } as never)) as { kind: string; record?: { id: string } }
    expect(saved.kind).toBe('saved')

    const fresh = hostSession('sess-b2', { cwd })
    await b.step(fresh, 1, { messages: [userSaid('开始')] })
    expect(visibleSnapshots(fresh)).toEqual([expect.stringContaining('代码评审先看测试 kiwi')])
    expect((await b.search(hostSession('sess-b3', { cwd }), 'kiwi')).hits.map(h => h.id)).toEqual([saved.record!.id])
  })

  it('投影读不到（服务缺席或读取抛错）按对话开始时', async () => {
    const t = await boot({ get: () => { throw new Error('no such service') } })
    const session = hostSession('sess-none')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await vi.waitFor(async () => expect(await t.sessionView('sess-none')).toMatchObject({ origin: 'start' }))
  })

  it('快照消息写进会话失败：只记日志，decision 原样返回；下一个发送点再发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    const spy = vi.spyOn(session, 'append').mockImplementationOnce(() => { throw new Error('log closed') })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(t.errors).toHaveLength(1)
    spy.mockRestore()
    await t.step(session, 3)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })
})

/**
 * 语义扫描发给宿主 llm 的请求形状：只发一次、不进会话的辅助请求用宿主的 RequestUserInput
 * （只有 role + content，没有 id/source）。exec 里的假 agent 带 options.provider/model，
 * makeSemanticLlm 走三层解析的第二层拿到路由，才会真的调 stream。
 */
describe('语义扫描请求形状', () => {
  it.each([false, true])('语义检索开关为 %s 时，注册的体检工具按开关选取已有向量', async enabled => {
    const memoryRoot = await makeTmpRoot()
    const { records, source, seed } = checkupVectorFixture(localStateDir(memoryRoot))
    for (const r of records) await writeMemoryFile(memoryRoot, r)
    seed()
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const search = { semantic: { ...source, enabled } }
    await apply(ctx as never, new Config({ memoryRoot, search, governance: { toolLoading: 'eager' } } as never))
    const session = { header: { id: 'sess-1', cwd: await makeTmpRoot() }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({ agent: { session, options: { provider: 'stub', model: 'test' } } as unknown as ToolRunContext['agent'] })
    await defs.get('memory_scan')!.execute({ scope: 'all', layers: 'semantic' }, exec)
    const batches = base.llmRequests.map(req => JSON.stringify(req.messages).match(/mem_(?:alpha|bravo|charlie)/g))
    expect(batches).toEqual(enabled ? [['mem_alpha', 'mem_charlie'], ['mem_bravo']] : [['mem_alpha', 'mem_bravo'], ['mem_charlie']])
  })

  it('memory_scan 语义层发出的 messages[0] 是 RequestUserInput：只有 role 与 content', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)

    expect(base.llmRequests).toHaveLength(1)
    const [request] = base.llmRequests
    expect(request).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat' })
    const msg = request!.messages[0]
    expect(msg).toEqual({ role: 'user', content: [{ type: 'text', text: expect.stringContaining('id=mem_seed') }] })
    expect(msg).not.toHaveProperty('id')
    expect(msg).not.toHaveProperty('source')
  })

  it('流已吐出可解析 JSON 后以 error 收尾：按失败处理（重试一次后 semantic-failed），语义缓存保持原样', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const cacheId = scopeCacheKey({ kind: 'workspace', workspacePath: await realpath(cwd) }) // 无 workspaceRegistry 时规范化 cwd 即目录作用域
    const prior: ScanCacheEntry = {
      id: cacheId, scannedAt: 1, scope: await realpath(cwd),
      findings: [{
        type: 'conflict', layer: 'semantic', severity: 'critical', memoryIds: ['mem_a', 'mem_b'],
        summary: '先前缓存的冲突', suggestedAction: '裁决',
      }],
    }
    const cache = sidecarAt(memoryRoot).scanCache
    await cache.put(cacheId, prior)
    // 首次与重试都是：先吐完整 JSON，再以 error 终止（DeepSeek 适配器在 message_stop 前断流）
    const brokenStream = (): StreamChunk[] => [
      { type: 'text-delta', index: 0, text: '{"findings":[]}' },
      { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'stream ended before message_stop' } } },
    ]
    base.llmScript.push(brokenStream(), brokenStream())

    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const out = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec) as { notes?: Array<{ code: string }> }

    expect(base.llmRequests).toHaveLength(2)
    expect(out.notes?.map(n => n.code)).toContain('semantic-failed')
    expect(await cache.get(cacheId)).toEqual(prior)
  })

  it('流以 aborted 收尾而 signal 未触发：按取消拒绝（AbortError、不重试），不当成功', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    base.llmScript.push([
      { type: 'text-delta', index: 0, text: '{"findings":[]}' },
      { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'request aborted' } } },
    ])
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    await expect(defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)).rejects.toMatchObject({ name: 'AbortError' })
    expect(base.llmRequests).toHaveLength(1)
    expect(await sidecarAt(memoryRoot).scanCache.get(scopeCacheKey({ kind: 'workspace', workspacePath: await realpath(cwd) }))).toBeUndefined()
  })

  it('用量取每条流最后一个 usage 块，宿主在出错收尾前报了用量的也计入；一次都没报时结果不带用量', async () => {
    type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error() {} },
    }
    base.llmScript.push(
      // 首次：报了用量后断流（error），进重试
      [
        { type: 'text-delta', index: 0, text: '{"findings":[]}' },
        { type: 'usage', usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000 } },
        { type: 'finish', reason: { kind: 'error', failure: { code: 'STREAM_CLOSED', message: 'closed' } } },
      ],
      // 重试：两个 usage 块，以最后一个为准
      [
        { type: 'text-delta', index: 0, text: '{"findings":[]}' },
        { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
        { type: 'usage', usage: { inputTokens: 1000, outputTokens: 300, totalTokens: 2600 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ],
    )
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const cwd = await makeTmpRoot()
    await seedProjectMemory(memoryRoot, cwd)
    const session = { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }
    const exec = fakeExec({
      agent: { session, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const metered = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec) as { usageTokens?: number }
    expect(base.llmRequests).toHaveLength(2)
    expect(metered.usageTokens).toBe(4200 + 2600)

    // 脚本用完回默认流：没有 usage 块
    const silent = await defs.get('memory_scan')!.execute({ layers: 'semantic' }, exec)
    expect(silent).not.toHaveProperty('usageTokens')
  })
})

/**
 * 子 agent 的委派信息：深度、直接父会话取自宿主 header，mode 现读宿主 subagent 投影。
 * 会话是宿主真 Session；sessionProjections、sessionQuery 是进程边界上的替身。
 */
describe('子 agent 委派信息', () => {
  type ToolDef = { name: string; parameters: { properties: Record<string, unknown> }; execute(args: unknown, exec: unknown): Promise<unknown> }
  type SaveOut = { kind: string; record: { id: string; delegation?: Record<string, unknown> }; code?: string }
  const SAVE_ARGS = { action: 'create', type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed', tags: [] }

  async function boot(o: { sessionQuery?: unknown } = {}) {
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => (name === 'sessionQuery' ? o.sessionQuery : undefined),
      logger: { info() {}, warn() {}, error() {} }, // 没有投影服务：mode 与证据锚的退化告警在适配器测试里断言
    }
    const memoryRoot = await makeTmpRoot()
    const cwd = await makeTmpRoot() // resolveWorkspacePath 走 realpath，cwd 必须真实存在
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const session = (id: string, header: { delegationDepth?: number; parentSession?: string } = {}) =>
      hostSession(id, { cwd, ...header } as Parameters<typeof hostSession>[1])
    const save = async (s: Session, name: string, extra: object = {}) => await defs.get('memory_save')!.execute(
      { ...SAVE_ARGS, name, summary: `${name}摘要`, content: `子会话里看到「${name}」`, ...extra }, // 引号短语是实体：各条互不撞重复
      fakeExec({ agent: { session: s, options: {} } as unknown as ToolRunContext['agent'] }),
    ) as SaveOut
    return { defs, session, save, created: (s: Session) => base.listeners.get('session/created')!(s) }
  }

  it('深度 1：delegation 带创建者会话、深度、直接父会话', async () => {
    const t = await boot()
    const out = await t.save(t.session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' }), '子观察')
    expect(out.kind).toBe('saved')
    expect(out.record.delegation).toMatchObject({ sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' })
  })

  /** sessionQuery 替身：filterSessions 按 id 给出 header（宿主 SessionRecord 形状），记下问过哪些 id；readEvent 记次数（不该被调）。 */
  function fakeQuery(headers: Array<{ id: string; delegationDepth?: number; parentSession?: string }>) {
    const asked: string[] = []
    const reads: unknown[] = []
    return {
      asked, reads,
      filterSessions: async (filters: Array<{ kind: string; values: string[] }>) => {
        const ids = filters.find(f => f.kind === 'id')?.values ?? []
        asked.push(...ids)
        return headers.filter(h => ids.includes(h.id))
          .map(h => ({ header: { version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, ...h }, live: false, persisted: true }))
      },
      readEvent: async (request: unknown) => { reads.push(request); return { events: [] } },
    }
  }

  it('三层嵌套：深度 1、2、3 各存一条，深度、直接父会话逐层正确，根都是主会话；只读 header 不读事件', async () => {
    const query = fakeQuery([
      { id: 'sess-main' },
      { id: 'sess-d1', delegationDepth: 1, parentSession: 'sess-main' },
      { id: 'sess-d2', delegationDepth: 2, parentSession: 'sess-d1' },
    ])
    const t = await boot({ sessionQuery: query })
    const chain = [['sess-d1', 'sess-main'], ['sess-d2', 'sess-d1'], ['sess-d3', 'sess-d2']] as const
    for (const [i, [id, parent]] of chain.entries()) {
      const out = await t.save(t.session(id, { delegationDepth: i + 1, parentSession: parent }), `第${i + 1}层观察`)
      expect(out.kind).toBe('saved')
      expect(out.record.delegation).toEqual({ sessionId: id, depth: i + 1, parentSessionId: parent, rootSessionId: 'sess-main' })
    }
    expect(query.reads).toEqual([])
  })

  it('进程内见过的会话走缓存，不问 sessionQuery', async () => {
    const query = fakeQuery([])
    const t = await boot({ sessionQuery: query })
    t.created(t.session('sess-main'))
    const d1 = await t.save(t.session('sess-d1', { delegationDepth: 1, parentSession: 'sess-main' }), '一层')
    const d2 = await t.save(t.session('sess-d2', { delegationDepth: 2, parentSession: 'sess-d1' }), '两层') // sess-d1 刚调过工具
    expect(d1.record.delegation).toMatchObject({ rootSessionId: 'sess-main' })
    expect(d2.record.delegation).toMatchObject({ rootSessionId: 'sess-main' })
    expect(query.asked).toEqual([])
  })

  it('memory_save 的参数里没有委派字段；模型传了同名字段被忽略，委派信息只认宿主 header', async () => {
    const t = await boot()
    const params = Object.keys(t.defs.get('memory_save')!.parameters.properties)
    expect(params.filter(p => /deleg|parent|root|depth|session/i.test(p))).toEqual([])

    const forged = { delegation: { sessionId: 'sess-x', depth: 9, parentSessionId: 'sess-y', reviewed: { by: 'main', at: 1 } }, delegationDepth: 0, parentSession: 'sess-y' }
    const main = await t.save(t.session('sess-main'), '主会话伪造', forged)
    expect(main.kind).toBe('saved')
    expect(main.record.delegation).toBeUndefined()
    const child = await t.save(t.session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' }), '子会话伪造', forged)
    // sess-main 刚调过工具，根会话从缓存解析
    expect(child.record.delegation).toEqual({ sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main', rootSessionId: 'sess-main' })
  })
})

/**
 * 证据锚（这条记忆出自会话的哪段事件）在宿主 0.1.5 上的读法：起点来自 agent-loop 注册的 turnBoundary
 * 投影（openTurnStartSeq = 当轮 turn/start 的 seq），终点是 session.seq - 1。投影是宿主
 * 按事件增量折叠的状态，插件按调用经 ctx.get('sessionProjections') 探测，缺席一律退回整会话锚。
 * 这里用 apply 注册后的真 ToolDefinition 走一遍 memory_save，只看落到记录上的 eventRange。
 */
describe('证据锚：读 turnBoundary 投影', () => {
  type SaveOut = { kind: string; record?: { source: { eventRange: [number, number] } } }
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  const SAVE_ARGS = { action: 'create', name: 'anchor', summary: '锚', content: '证据锚探针', type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [] }

  /** 起一个带 sessionProjections 桩的 ctx，并留住注册后的工具定义。 */
  async function boot(projections: { stateOf: (session: object, key: string) => unknown } | undefined) {
    const defs = new Map<string, ToolDef>()
    const warnings: string[] = []
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => (name === 'sessionProjections' ? projections : name === 'sessionQuery' ? { readSession: readUserTurn } : undefined),
      logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} },
    }
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const cwd = await makeTmpRoot() // 会话 cwd 必须真实存在（resolveWorkspacePath 走 realpath）
    const session = (seq: number) => ({ header: { id: 'sess-1', cwd }, seq, requestHeader: () => undefined })
    const save = async (s: ReturnType<typeof session>, name = 'anchor'): Promise<[number, number]> => {
      const exec = fakeExec({ agent: { session: s, options: {} } as unknown as ToolRunContext['agent'] })
      const out = await defs.get('memory_save')!.execute({ ...SAVE_ARGS, name, force: true }, exec) as SaveOut
      expect(out.kind).toBe('saved')
      return out.record!.source.eventRange
    }
    return { session, save, warnings }
  }
  const projectionWith = (state: Partial<TurnBoundaryProjection> | undefined) => ({
    stateOf: (_session: object, key: string) => (key === 'turnBoundary' ? state : undefined),
  })

  it('投影给出 openTurnStartSeq 时，eventRange = [openTurnStartSeq, seq - 1]，不打 warn', async () => {
    const { session, save, warnings } = await boot(projectionWith({ openTurnStartSeq: 3 as TurnBoundaryProjection['openTurnStartSeq'] }))
    expect(await save(session(7))).toEqual([3, 6])
    expect(warnings).toEqual([])
  })
})

/**
 * 指令文件按项目现读：apply() 把宿主的指令文件包接到体检上。全局层指到临时目录（DSH_HOME、DSH_AGENTS_HOME），
 * 项目层在会话 cwd 里放 AGENTS.md；断言发给模型的指令文件段和宿主函数直接取到的渲染一致。
 */
describe('指令文件：体检按项目读宿主的指令文件', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  type ScanOut = { notes?: Array<{ code: string }> }

  async function boot() {
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = { ...base, tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } }, logger: { info() {}, warn() {}, error() {} } }
    const memoryRoot = await seedMemory(await makeTmpRoot())
    await apply(ctx as never, new Config({ memoryRoot, governance: { toolLoading: 'eager' } } as never))
    const execIn = (cwd: string) => fakeExec({
      agent: { session: { header: { id: 'sess-1', cwd }, seq: 0, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-chat' } } as unknown as ToolRunContext['agent'],
    })
    const scan = async (cwd: string) => await defs.get('memory_scan')!.execute({ layers: 'semantic' }, execIn(cwd)) as ScanOut
    const confirm = async (args: unknown, cwd: string) => await defs.get('memory_confirm')!.execute(args, execIn(cwd))
    return { scan, confirm, memoryRoot, llmRequests: base.llmRequests }
  }
  /** prompt 里的指令文件段（记忆列表之前的部分）。 */
  const instructionPart = (user: string) => user.split('\n\n## 记忆列表')[0]!
  const promptOf = (request: { messages: unknown[] } | undefined) =>
    instructionPart((request?.messages[0] as { content: Array<{ text: string }> }).content[0]!.text)

  it('会话所在项目和全局层的两条规则原文都外发，提示词与读取结果一致且没有基线缺失或截断说明', async () => {
    const dshHome = process.env.DSH_HOME!
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    const project = await realpath(await makeTmpRoot())
    await writeFile(join(project, 'AGENTS.md'), '项目：不要 mock 数据库')
    const { scan, llmRequests, memoryRoot } = await boot()
    await seedProjectMemory(memoryRoot, project)
    const out = await scan(project)
    const { loadBaselineInstructions } = await import('@deepseek-ai/dsh-agent-instructions')
    const direct = await loadBaselineInstructions({ cwd: project, maxBytes: INSTRUCTION_MAX_BYTES })
    expect(direct?.text).toContain('不要 mock 数据库')
    expect(direct?.text).toContain('注释用英文')
    expect(llmRequests).toHaveLength(1)
    const files = await createInstructionReader(() => import('@deepseek-ai/dsh-agent-instructions'))({ kind: 'workspace', workspacePath: project })
    expect(promptOf(llmRequests[0])).toBe(instructionPart(buildSemanticPrompt([], instructionPrompt(files), project).user))
    expect(promptOf(llmRequests[0])).toContain('全局：注释用英文')
    expect(promptOf(llmRequests[0])).toContain('项目：不要 mock 数据库')
    expect(out.notes?.map(n => n.code) ?? []).not.toContain('baseline-truncated')
    expect(out.notes?.map(n => n.code) ?? []).not.toContain('baseline-missing')
  })

  it('agent 裁决没有指纹的旧垂直条目「保留」：按这条全局记忆对应的全局层现算指纹记下', async () => {
    const dshHome = process.env.DSH_HOME!
    await mkdir(dshHome, { recursive: true })
    await writeFile(join(dshHome, 'AGENTS.md'), '全局：注释用英文')
    const { confirm, memoryRoot } = await boot()
    const ledger = new PendingDecisionsStore(sidecarAt(memoryRoot).pending)
    const { entry } = await ledger.upsert({ memoryIds: ['mem_seed'], workspaces: ['global'], baselineRef: 'AGENTS.md：注释语言', summary: '与全局指令矛盾' }, 1)
    expect(entry.fingerprint).toBeUndefined()
    await confirm({ action: 'resolve', decisionId: entry.id, verdict: 'keep-left' }, await realpath(await makeTmpRoot()))
    const settled = await ledger.listSettled()
    expect(settled.map(d => [d.id, d.settled?.verdict])).toEqual([[entry.id, 'keep-left']])
    expect(settled[0]!.fingerprint).toEqual(expect.any(String))
  })
})

/**
 * 配置热生效：宿主 Loader 只把 volatile 字段的新值写进运行中的引用、再向本插件发一次 loader/volatile-update
 * （载荷是变化路径的键数组），不重挂插件。这里用 commitVolatile 当 Loader 的替身，其余全走 apply 注册出来的真实接线。
 */
describe('配置热生效（loader/volatile-update）', () => {
  type ToolDef = { name: string; description: string; parameters: { properties: Record<string, { enum?: string[]; description?: string }> }; execute(args: unknown, exec: unknown): Promise<unknown> }
  type CommandDef = { name: string; handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }
  const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
  const GOVERNANCE_TOOLS = ['memory_confirm', 'memory_health', 'memory_promote', 'memory_scan']
  const regulation = { label: '合规要求', description: '行业法规', whenToSave: '出现合规要求时', recall: 'core', decayDays: null, governancePriority: 'high' }

  /** Loader 替身：按 schema 校验候选配置，值变了的 volatile 引用写入新值，返回变化路径（等值不报）。 */
  function commitVolatile(config: Config, raw: object): string[][] {
    const next = new Config(raw as never)
    const paths: string[][] = []
    const visit = (current: unknown, candidate: unknown, path: string[]) => {
      if (typeof current !== 'object' || current === null) return
      if (VOLATILE_WRITE in current) {
        const ref = current as unknown as { get(): unknown; [VOLATILE_WRITE](v: unknown): void }
        const value = (candidate as { get(): unknown }).get()
        if (JSON.stringify(ref.get()) === JSON.stringify(value)) return
        ref[VOLATILE_WRITE](value)
        paths.push(path)
        return
      }
      for (const [key, child] of Object.entries(current)) visit(child, (candidate as Record<string, unknown>)[key], [...path, key])
    }
    visit(config, next, [])
    return paths
  }

  /** services：额外的宿主服务（按名字给 ctx.get），如工具结果裁剪服务；其余照 mockCtx。 */
  async function setup(raw: object = {}, services: Record<string, unknown> = {}) {
    const memoryRoot = await makeTmpRoot()
    const workDir = await realpath(await makeTmpRoot())
    const defs = new Map<string, ToolDef>()
    const commands: CommandDef[] = []
    const base = mockCtx({ commands: { register: def => { commands.push(def as CommandDef); return () => {} } } })
    const ctx = {
      ...base,
      get: (name: string) => name in services ? services[name] : base.get(name),
      logger: { info() {}, warn() {}, error() {} },
      // 同名重复注册在宿主里直接抛错：重注册必须先注销
      tools: {
        register: (def: ToolDef) => {
          if (defs.has(def.name)) throw new Error(`tool "${def.name}" already registered`)
          defs.set(def.name, def)
          return () => { defs.delete(def.name) }
        },
      },
    }
    const config = new Config({ memoryRoot, ...raw } as never)
    await apply(ctx as never, config)
    const session = hostSession('sess-hot', { cwd: workDir })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    ctx.listeners.get('session/created')!(session)
    await startupViews(memoryRoot)

    /** 走一个轮中的发送点（decision 没有消息、直接追加），返回模型此后看到的快照文本。 */
    const assembleOnce = async () => {
      const payload = { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }
      await ctx.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [] }))
      return lastVisibleSnapshot(session.deriveMessages())
    }
    /** 改配置并发事件；监听器返回的 promise（含视图重写）等它跑完。 */
    const update = async (next: object) => {
      const paths = commitVolatile(config, { memoryRoot, ...next })
      await ctx.listeners.get('loader/volatile-update')!(paths)
      return paths
    }
    const tool = (name: string) => defs.get(name)!
    const exec = fakeExec({ agent: { session, options: {} } } as never)
    const save = (args: object) => tool('memory_save').execute(
      { action: 'create', scope: 'workspace', summary: '摘要', sourceMode: 'user-explicit', ...args }, exec) as Promise<{ kind: string; code?: string; record?: { id: string } }>
    const command = async (line: string) => {
      const r = await commands[0]!.handler({ rawInput: line.slice('/memory'.length), agent: { session } })
      return { kind: r.kind, body: JSON.parse(r.text!) as Record<string, unknown> }
    }
    const sessionViewPath = join(memoryRoot, GUI_VIEW_DIR, sessionViewFile('sess-hot'))
    /** 会话视图是旁路写入：等它满足条件。 */
    const sessionView = (check: (v: ReturnType<typeof sessionViewSchema.parse>) => void) =>
      vi.waitFor(async () => {
        const v = sessionViewSchema.parse(JSON.parse(await readFile(sessionViewPath, 'utf8')))
        check(v)
        return v
      })
    const putGlobal = async (r: Parameters<typeof record>[0]) => {
      await mkdir(join(memoryRoot, 'global'), { recursive: true })
      await writeFile(join(memoryRoot, 'global', `${r!.id}.md`), encodeRecord(record(r), {}), 'utf8')
    }
    /** 宿主压缩结束（成功不带 error，失败带 error）。 */
    const endCompaction = (time: number, error?: string) => ctx.listeners.get('session/event')!(session,
      { type: 'compaction/end', time, data: { compactionId: 'cmp_1', turn: 1, ...(error === undefined ? {} : { error }) } })
    /** 会话里一共发过几份快照消息（含已被后来那份取代的）。 */
    const snapshotCount = () => session.deriveMessages().filter(m => m.source.kind === SNAPSHOT_SOURCE_KIND).length
    return { memoryRoot, defs, config, session, listeners: ctx.listeners, dispose: base.dispose, assembleOnce, snapshotCount, update, tool, exec, save, command, sessionView, putGlobal, endCompaction }
  }

  /** 缺省设置（检索来源两者、记忆带原话开）下各档的下钻引导。 */
  const defaultGuidance = (level: 'strict' | 'active') => evidenceGuidance(level, { memoryQuotes: true, searchSource: 'both' })

  it('处理配置变化时出错（重注册工具时宿主抛错）：只记日志，监听器返回的 promise 不 reject（宿主发事件不接它）', async () => {
    const errors: unknown[][] = []
    let isRegisterBroken = false
    const base = mockCtx()
    const ctx = {
      ...base,
      logger: { info() {}, warn() {}, error: (...args: unknown[]) => { errors.push(args) } },
      tools: {
        register: (def: { name: string }) => {
          if (isRegisterBroken) throw new Error('宿主拒绝注册工具')
          return base.tools.register(def)
        },
      },
    }
    await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot() } as never))
    isRegisterBroken = true
    await expect(ctx.listeners.get('loader/volatile-update')!([['governance', 'enabled']])).resolves.toBeUndefined()
    expect(errors.some(args => args.some(a => a instanceof Error && a.message === '宿主拒绝注册工具'))).toBe(true)
  })

  it('热更新换模型、关语义检索时，即使本次启动还没打开向量库也删除旧文件', async () => {
    const semantic = { enabled: true, model: 'a', baseUrl: 'http://localhost/v1' }
    const t = await setup({ search: { semantic } })
    const dir = localStateDir(t.memoryRoot)
    const next = { ...semantic, model: 'b' }
    for (const source of [semantic, next]) {
      const store = new VectorStore(dir, source)
      store.setMode({ dimensions: 2, sendDimensions: false })
      store.close()
    }
    await t.update({ search: { semantic: next } })
    await expect(stat(vectorPath(dir, semantic))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(vectorPath(dir, next))).isFile()).toBe(true)
    await t.update({ search: { semantic: { ...next, enabled: false } } })
    await expect(stat(vectorPath(dir, next))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('改上限、超限处理、溯源档位后，同一会话下一次组装就按新值（不等压缩）', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    expect(first).toContain(defaultGuidance('strict'))
    expect(first).toContain('mem_k')
    await t.sessionView(v => expect(v).toMatchObject({ budget: 4000, overflowMode: 'relax', injectedIds: ['mem_k'], omittedCount: 0 }))
    expect(await t.assembleOnce()).toBe(first) // 没改配置：冻结快照不动

    const paths = await t.update({ snapshotTokenBudget: 1.5, snapshotOverflow: 'strict', evidenceLookup: 'active' })
    expect(paths).toEqual([['snapshotTokenBudget'], ['snapshotOverflow'], ['evidenceLookup']])
    const second = await t.assembleOnce()
    expect(second).toContain(defaultGuidance('active'))
    expect(second).not.toContain(defaultGuidance('strict'))
    expect(second).not.toContain('- [mem_k]') // 严格按 1.5 token 的上限：这条装不下
    // 上限是 number（配置就是 number），会话视图原样带出
    await t.sessionView(v => expect(v).toMatchObject({ budget: 1.5, overflowMode: 'strict', injectedIds: [], omittedCount: 1 }))
  })

  it('改记忆带原话或检索来源后，下一次组装换下钻引导的文案；不改设置时冻结的快照不动', async () => {
    // 从只查记忆、不带原话起步，逐个打开
    const t = await setup({ search: { source: 'memory', memoryQuotes: false } })
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    expect(first).toContain(EVIDENCE_GUIDANCE.strict)
    expect(await t.assembleOnce()).toBe(first)

    expect(await t.update({ search: { source: 'memory', memoryQuotes: true } })).toEqual([['search', 'memoryQuotes']])
    const quoted = await t.assembleOnce()
    expect(quoted).toContain(evidenceGuidance('strict', { memoryQuotes: true, searchSource: 'memory' }))
    expect(quoted).not.toContain(EVIDENCE_GUIDANCE.strict)
    expect(await t.assembleOnce()).toBe(quoted)

    expect(await t.update({ search: { memoryQuotes: true, source: 'both' } })).toEqual([['search', 'source']])
    expect(await t.assembleOnce()).toContain(evidenceGuidance('strict', { memoryQuotes: true, searchSource: 'both' }))
  })

  it('改检索输出上限后，下一次 memory_search 按新值收尾，工具不重注册', async () => {
    // 没有裁剪服务：预算就是配置的上限
    const t = await setup({ search: { source: 'memory', outputCharBudget: 4000 } })
    for (let i = 0; i < 12; i++) await t.putGlobal({ id: `mem_b${String(i).padStart(2, '0')}`, content: '用来撑长度的说明文字。'.repeat(150), lastConfirmedAt: 10_000 - i })
    const searchTool = t.tool('memory_search')
    const search = async () => (await t.tool('memory_search').execute({ query: '', limit: 12 }, fakeExec()) as { budgetNote?: string }).budgetNote
    expect(await search()).toContain('本次输出上限 4000 字')

    expect(await t.update({ search: { source: 'memory', outputCharBudget: 6000 } })).toEqual([['search', 'outputCharBudget']])
    expect(await search()).toContain('本次输出上限 6000 字')
    expect(t.tool('memory_search')).toBe(searchTool)
  })

  it('memory_health 按配置的检索输出上限判上限偏低，改了下一次就按新值', async () => {
    // 阈值 5000 推出 4750：配置 3000 时上限是用户自己设的，不列；改成 8000 后是阈值在压，列 4750
    const eager = { governance: { toolLoading: 'eager' } }
    const t = await setup({ ...eager, search: { outputCharBudget: 3000 } }, { toolResultPruner: { config: { thresholdChars: 5000 } } })
    const health = async () => (await t.tool('memory_health').execute({}, t.exec) as { lowSearchBudget?: unknown }).lowSearchBudget
    expect(await health()).toBeUndefined()

    expect(await t.update({ ...eager, search: { outputCharBudget: 8000 } })).toEqual([['search', 'outputCharBudget']])
    expect(await health()).toEqual({ thresholdChars: 5000, budgetChars: 4750 })
  })

  it('记忆带原话开着：注入快照里不带原话', async () => {
    const t = await setup({ search: { memoryQuotes: true } })
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日', source: { sessionId: 'sess-hot', eventRange: [1, 2], sourceMode: 'user-explicit' } })
    const text = await t.assembleOnce()
    expect(text).toContain('mem_k')
    expect(text).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
  })

  it('热更新后组装出的文本没变就不发：只在文本变了时恰好多一份', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    expect(t.snapshotCount()).toBe(1)

    // 放宽上限：这条本来就装得下，文本不变；会话视图换成新上限，说明这次热更新确实重新组装过
    expect(await t.update({ snapshotTokenBudget: 8000 })).toEqual([['snapshotTokenBudget']])
    expect(await t.assembleOnce()).toBe(first)
    await t.sessionView(v => expect(v).toMatchObject({ budget: 8000, injectedIds: ['mem_k'] }))
    expect(t.snapshotCount()).toBe(1)

    expect(await t.update({ snapshotTokenBudget: 8000, evidenceLookup: 'active' })).toEqual([['evidenceLookup']])
    expect(await t.assembleOnce()).toContain(defaultGuidance('active'))
    expect(t.snapshotCount()).toBe(2)
    expect(await t.assembleOnce()).toContain(defaultGuidance('active'))
    expect(t.snapshotCount()).toBe(2)
  })

  it('改主题色、提升路径、体检灵敏度这类不进快照的设置：冻结快照不重建；改进快照的设置才重建', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日' })
    const first = await t.assembleOnce()
    // 盘上新增一条记忆（绕过 memory_save，不标过期）：快照只有重建时才会带上它
    await t.putGlobal({ id: 'mem_new', type: 'knowledge', name: '差旅标准', content: '差旅住宿每晚不超过 500 元', summary: '差旅标准' })

    expect(await t.update({
      accent: 'blue-whale',
      governance: { globalPromoteTarget: 'agents-md', health: { sensitivity: 'proactive' } },
      subagent: { maxSavesPerSession: 9 },
    })).toEqual([['governance', 'health', 'sensitivity'], ['governance', 'globalPromoteTarget'], ['subagent', 'maxSavesPerSession'], ['accent']])
    expect(await t.assembleOnce()).toBe(first)

    await t.update({ accent: 'blue-whale', governance: { globalPromoteTarget: 'agents-md', health: { sensitivity: 'proactive' } }, subagent: { maxSavesPerSession: 9 }, evidenceLookup: 'active' })
    expect(await t.assembleOnce()).toContain('mem_new')
  })

  it('改场景与自定义类型：memory_save 重注册（类型枚举重算），写时只认新场景，带入按类型池定义', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_reg', type: 'regulation', content: '数据出境要先过安全评估', summary: '数据出境' })
    const saveDef = t.tool('memory_save')
    expect(saveDef.parameters.properties.type!.enum).toContain('procedure')
    expect(saveDef.parameters.properties.type!.enum).not.toContain('regulation')
    expect(await t.assembleOnce()).not.toContain('【记忆·合规要求】')
    await expect(t.save({ type: 'regulation', name: '合规', content: '某条合规' })).rejects.toThrow(/type/) // 宿主按枚举校验参数

    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'decision', 'regulation'] } }
    expect(await t.update({ template: 'scene-1', customTypes: { regulation }, scenes })).toEqual([['template'], ['customTypes'], ['scenes']])
    const resaved = t.tool('memory_save')
    expect(resaved).not.toBe(saveDef)
    expect(resaved.parameters.properties.type!.enum).toEqual(['preference', 'decision', 'regulation'])
    expect(resaved.description).toContain('regulation（合规要求）')
    // 自定义类型是全文（core）：下一次组装就以完整正文带入；旧场景独有类型的记忆照常带入成员行
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', summary: '发版步骤' })
    const switched = await t.assembleOnce()
    expect(switched).toContain('【记忆·合规要求】数据出境要先过安全评估')
    expect(switched).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    await expect(t.save({ type: 'procedure', name: '流程', content: '旧场景的类型' })).rejects.toThrow(/type/)
    await expect(t.save({ type: 'profile', name: '画像', content: '场景去掉的通用类型' })).rejects.toThrow(/type/)
    expect(await t.save({ type: 'decision', name: '定了用 A', content: '周会定了选型用 A 方案' })).toMatchObject({ kind: 'saved' })
  })

  it('类型配置变化：memory_search 注销再注册，types 说明换成新场景的类型', async () => {
    const t = await setup()
    const searchDef = t.tool('memory_search')
    expect(searchDef.parameters.properties.types!.description).not.toContain('regulation')
    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } }
    await t.update({ template: 'scene-1', customTypes: { regulation }, scenes })
    const researched = t.tool('memory_search')
    expect(researched).not.toBe(searchDef)
    expect(researched.parameters.properties.types!.description).toContain('regulation（合规要求，通常已在开头带入）')
    expect(researched.parameters.properties.types!.description).not.toContain('procedure')
    // 只删预设类型也是类型键：说明里随之去掉
    await t.update({ template: 'coding' })
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('procedure')
    await t.update({ removedPresetTypes: ['procedure'] })
    expect(t.tool('memory_search').parameters.properties.types!.description).not.toContain('procedure')
  })

  it('改通用类型的说明和召回档位：类型表重建，memory_save 说明换成用户写的，memory_search 类型清单跟着档位变', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    const searchDef = t.tool('memory_search')
    expect(searchDef.parameters.properties.types!.description).toContain('project（项目信息）')

    expect(await t.update({ builtinTypeOverrides: { project: { description: '我手上各件事的进度', recall: 'core' } } })).toEqual([['builtinTypeOverrides']])
    const resaved = t.tool('memory_save')
    expect(resaved).not.toBe(saveDef)
    expect(resaved.description).toContain('- project（项目信息）：我手上各件事的进度')
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('project（项目信息，通常已在开头带入）')
    // 召回改成全文：下一次组装就以完整正文带入
    await t.putGlobal({ id: 'mem_proj', type: 'project', name: '答辩提前', content: '答辩提前到 12 月 10 日', summary: '答辩提前' })
    expect(await t.assembleOnce()).toContain('【记忆·项目信息】答辩提前到 12 月 10 日')

    await t.update({ builtinTypeOverrides: {} })
    expect(t.tool('memory_save').description).not.toContain('我手上各件事的进度')
    expect(t.tool('memory_search').parameters.properties.types!.description).toContain('project（项目信息）')
  })

  it('类型表重建失败（自定义类型与内置重名）：memory_save 与 memory_search 都保持原样', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    const searchDef = t.tool('memory_search')
    // decayDays 用数字：schema 把 null 当缺失必填值（同加载即抛错那条用例）
    await t.update({ customTypes: { profile: { ...regulation, decayDays: 90 } } })
    expect(t.tool('memory_save')).toBe(saveDef)
    expect(t.tool('memory_search')).toBe(searchDef)
  })

  it('关掉原话检索（检索来源只查记忆、记忆不带原话）：memory_save 重注册，参数和说明里都没有 messageRef', async () => {
    const t = await setup()
    const saveDef = t.tool('memory_save')
    expect(Object.keys(saveDef.parameters.properties)).toContain('messageRef')
    expect(saveDef.description).toContain('可带 messageRef')

    expect(await t.update({ search: { source: 'memory', memoryQuotes: false } })).toEqual([['search', 'source'], ['search', 'memoryQuotes']])
    const off = t.tool('memory_save')
    expect(off).not.toBe(saveDef)
    expect(Object.keys(off.parameters.properties)).not.toContain('messageRef')
    expect(off.description).not.toContain('messageRef')
  })

  it('打开原话检索（只开记忆带原话）：memory_save 重注册，参数和说明里出现 messageRef', async () => {
    const t = await setup({ search: { source: 'memory', memoryQuotes: false } })
    const saveDef = t.tool('memory_save')
    expect(Object.keys(saveDef.parameters.properties)).not.toContain('messageRef')
    expect(saveDef.description).not.toContain('messageRef')

    expect(await t.update({ search: { source: 'memory', memoryQuotes: true } })).toEqual([['search', 'memoryQuotes']])
    const on = t.tool('memory_save')
    expect(on).not.toBe(saveDef)
    expect(Object.keys(on.parameters.properties)).toContain('messageRef')
    expect(on.description).toContain('补证：update 带 id 和 change=corroborate，可带 messageRef。')
  })

  it('只变 governance.enabled：memory_search 不重注册', async () => {
    const t = await setup()
    const searchDef = t.tool('memory_search')
    await t.update({ governance: { enabled: false } })
    expect(t.tool('memory_search')).toBe(searchDef)
  })

  it('删掉预设类型：memory_save 重注册、不能再新增；已有记忆照常带入', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', summary: '发版步骤' })
    expect(await t.update({ template: 'coding', removedPresetTypes: ['procedure'] })).toEqual([['removedPresetTypes']])
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('procedure')
    await expect(t.save({ type: 'procedure', name: '流程', content: '删掉的预设' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    await t.update({ template: 'coding', removedPresetTypes: [] })
    expect(t.tool('memory_save').parameters.properties.type!.enum).toContain('procedure')
  })

  /** 按 query（可带 types）检索，回命中的 id、类型和陈旧说明。 */
  const searchHits = async (t: Awaited<ReturnType<typeof setup>>, args: { query: string; types?: string[] }) =>
    ((await t.tool('memory_search').execute(args, fakeExec())) as { hits: Array<{ id: string; type: string; stalenessNote: string }> })
      .hits.map(h => ({ id: h.id, type: h.type, stalenessNote: h.stalenessNote }))
  const DAY_MS = 24 * 60 * 60 * 1000

  it('切场景后旧场景独有类型的记忆：不能再新增，照常带入、按类型和关键词都能搜到，中文名与衰退天数不变', async () => {
    const t = await setup({ template: 'coding' })
    // 可复用流程不设确认周期，切换场景后也不按未知类型标注
    await t.putGlobal({ id: 'mem_proc', type: 'procedure', name: '发版流程', content: '发版先跑测试再打包', summary: '发版步骤', lastConfirmedAt: Date.now() - 200 * DAY_MS })
    const before = await searchHits(t, { query: '发版', types: ['procedure'] })
    expect(before).toEqual([{ id: 'mem_proc', type: 'procedure', stalenessNote: '' }])

    await t.update({ template: 'scene-1', scenes: { ...PRESET_SCENES, 'scene-1': { label: '写作', types: ['preference', 'decision'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('procedure')
    await expect(t.save({ type: 'procedure', name: '流程', content: '旧场景的类型' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toMatch(/^- \[mem_proc\] 发版流程（发版步骤）/m)
    expect(await searchHits(t, { query: '发版', types: ['procedure'] })).toEqual(before)
    expect(await searchHits(t, { query: '打包' })).toEqual(before)
  })

  it('当前场景去掉通用类型 profile：不能再新增，已有的画像照常带入、能搜到', async () => {
    const t = await setup({ template: 'coding' })
    await t.putGlobal({ id: 'mem_prof', type: 'profile', name: '常驻城市', content: '用户住在杭州，周末带孩子去西湖', summary: '住杭州' })
    await t.update({ template: 'scene-1', scenes: { ...PRESET_SCENES, 'scene-1': { label: '写作', types: ['preference', 'knowledge'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('profile')
    await expect(t.save({ type: 'profile', name: '画像', content: '场景去掉的通用类型' })).rejects.toThrow(/type/)
    expect(await t.assembleOnce()).toContain('【记忆·用户画像】用户住在杭州，周末带孩子去西湖')
    expect((await searchHits(t, { query: '杭州', types: ['profile'] })).map(h => h.id)).toEqual(['mem_prof'])
  })

  it('删掉自建类型、选保留记忆：不能再新增；已有的照常带入、能搜到，类型显示英文名，按 90 天衰退', async () => {
    const scenes = { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } }
    const t = await setup({ template: 'scene-1', customTypes: { regulation }, scenes })
    await t.putGlobal({ id: 'mem_reg', type: 'regulation', name: '数据出境', content: '数据出境要先过安全评估', summary: '数据出境', lastConfirmedAt: Date.now() - 100 * DAY_MS })
    expect(await t.assembleOnce()).toContain('【记忆·合规要求】数据出境要先过安全评估')
    // 删除前按自建定义不衰退
    expect(await searchHits(t, { query: '出境' })).toEqual([{ id: 'mem_reg', type: 'regulation', stalenessNote: '' }])

    // 保留记忆：只改配置，不动记忆
    await t.update({ template: 'scene-1', customTypes: {}, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference'] } } })
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('regulation')
    await expect(t.save({ type: 'regulation', name: '合规', content: '删掉的类型' })).rejects.toThrow(/type/)
    const after = await t.assembleOnce()
    expect(after).not.toContain('合规要求')
    expect(after).toMatch(/^- \[mem_reg\] 数据出境/m)
    expect(await searchHits(t, { query: '出境', types: ['regulation'] })).toEqual([{ id: 'mem_reg', type: 'regulation', stalenessNote: expect.stringMatching(/\S/) }])
  })

  it('改场景、删类型、退回出厂场景：已有记忆文件逐字节不变', async () => {
    const t = await setup({ template: 'coding' })
    const seeds = [
      { id: 'mem_prof', type: 'profile', content: '用户住在杭州' },
      { id: 'mem_pref', type: 'preference', content: '测试里不要 mock 数据库' },
      { id: 'mem_proc', type: 'procedure', content: '发版先跑测试再打包' },
      { id: 'mem_ref', type: 'reference', content: '设计稿在共享盘' },
      { id: 'mem_reg', type: 'regulation', content: '数据出境要先过安全评估' },
    ]
    for (const s of seeds) await t.putGlobal(s)
    const files = seeds.map(s => join(t.memoryRoot, 'global', `${s.id}.md`))
    const read = () => Promise.all(files.map(f => readFile(f, 'utf8')))
    const before = await read()

    await t.assembleOnce()
    await t.update({ template: 'scene-1', customTypes: { regulation }, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference', 'regulation'] } } })
    await t.assembleOnce()
    await t.update({ template: 'scene-1', customTypes: {}, scenes: { ...PRESET_SCENES, 'scene-1': { label: '合规', types: ['preference'] } } })
    await t.assembleOnce()
    await t.update({ template: 'coding', removedPresetTypes: ['procedure'] })
    await t.assembleOnce()
    await searchHits(t, { query: '测试' })
    expect(await read()).toEqual(before)
  })

  it('自定义类型只加进类型池不生效；勾进当前场景后不重启就能 memory_save', async () => {
    const t = await setup({ template: 'coding' })
    await t.update({ template: 'coding', customTypes: { regulation } })
    await expect(t.save({ type: 'regulation', name: '合规', content: '某条合规' })).rejects.toThrow(/type/)
    expect(await t.update({ template: 'coding', customTypes: { regulation }, scenes: { ...PRESET_SCENES, coding: { label: '编码', types: [...PRESET_SCENES.coding.types, 'regulation'] } } }))
      .toEqual([['scenes']])
    const saved = await t.save({ type: 'regulation', name: '数据出境', content: '数据出境要先过安全评估' })
    expect(saved).toMatchObject({ kind: 'saved' })
    const files = (await readdir(t.memoryRoot, { recursive: true })).filter(f => f.endsWith('.md') && !f.startsWith('.state'))
    const texts = await Promise.all(files.map(f => readFile(join(t.memoryRoot, f), 'utf8')))
    const written = texts.find(text => text.includes(`id: ${saved.record!.id}`))
    expect(written).toBeDefined()
    expect(written).toMatch(/^type: regulation$/m)
    expect(written).toContain('数据出境要先过安全评估')
  })

  it('退役的承诺记忆照常按原定义带入（全文、中文名），但办公场景不能再新增', async () => {
    const t = await setup({ template: 'office' })
    await t.putGlobal({ id: 'mem_promise', type: 'commitment', content: '周五前给客户回方案', summary: '周五回方案' })
    expect(await t.assembleOnce()).toContain('【记忆·承诺】周五前给客户回方案')
    expect(t.tool('memory_save').parameters.properties.type!.enum).not.toContain('commitment')
    await expect(t.save({ type: 'commitment', name: '承诺', content: '下周交付' })).rejects.toThrow(/type/)
  })

  it('关闭体检：四个治理工具注销、治理类子命令返回 governance-disabled、其余照常；重开后恢复，记忆不变', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    await t.putGlobal({ id: 'mem_keep', content: '一直都在的记忆' })
    const before = await readFile(join(t.memoryRoot, 'global', 'mem_keep.md'), 'utf8')
    expect([...t.defs.keys()]).toEqual(expect.arrayContaining(GOVERNANCE_TOOLS))

    expect(await t.update({ governance: { enabled: false, toolLoading: 'eager' } })).toEqual([['governance', 'enabled']])
    expect([...t.defs.keys()].sort()).toEqual(['memory_forget', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source'])
    for (const line of [
      '/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}', '/memory undo {"decisionId":"pd_x"}',
      '/memory promote {"decisionId":"pd_x","target":"global"}', '/memory promote-memory {"memoryId":"mem_keep"}',
      '/memory keep-local {"decisionId":"pd_x"}',
      '/memory scan',
    ]) {
      expect(await t.command(line)).toMatchObject({ kind: 'error', body: { ok: false, code: 'governance-disabled' } })
    }
    // 超限提醒在体检关闭时照样入账，忽略它不属于治理动作
    expect((await t.command('/memory dismiss-overflow {"decisionId":"pd_x"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    expect((await t.command('/memory info')).body).toMatchObject({ ok: true, cmd: 'info' })
    expect((await t.command('/memory refresh-views')).body).toEqual({ ok: true, cmd: 'refresh-views' })
    expect((await t.command('/memory restore {"memoryId":"mem_keep"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    // 「仍然有效」在体检关闭时照常可用：很久没确认的建议不靠模型，关闭时照样列出
    expect((await t.command('/memory confirm {"memoryId":"mem_none"}')).body).toMatchObject({ ok: false, code: 'not-found' })

    await t.update({ governance: { enabled: true, toolLoading: 'eager' } })
    expect([...t.defs.keys()]).toEqual(expect.arrayContaining(GOVERNANCE_TOOLS))
    expect((await t.command('/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}')).body).toMatchObject({ ok: false, code: 'not-found' })
    expect(await readFile(join(t.memoryRoot, 'global', 'mem_keep.md'), 'utf8')).toBe(before)
  })

  it('全局视图已出现时体检视图仍可能在写，刷新命令等待它收尾', async () => {
    let release!: () => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { entered = resolve })
    fsTrace.hold = call => {
      if (call.startsWith('rename(') && call.includes(`${GUI_CHECKUP_VIEW_FILE}.tmp-`)) {
        entered()
        return held
      }
      return undefined
    }
    let pending: Promise<unknown> | undefined
    try {
      const t = await setup()
      await reached
      let finished = false
      pending = t.command('/memory refresh-views').then(result => { finished = true; return result })
      // 排队的命令不能越过尚未放行的文件系统调用。
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(finished).toBe(false)
      release()
      await pending
      await stat(join(t.memoryRoot, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE))
    } finally {
      release()
      await pending
      fsTrace.hold = undefined
    }
  })

  it('配置热更新之后重写一遍全局视图', async () => {
    const t = await setup()
    // 文件出现不代表启动写入收尾；刷新命令排在写入器队列后面，等整次写入结束再删目录。
    await t.command('/memory refresh-views')
    await rm(join(t.memoryRoot, GUI_VIEW_DIR), { recursive: true })
    await t.update({ governance: { health: { sensitivity: 'proactive' } } })
    for (const file of Object.values(GUI_VIEW_FILES)) await stat(join(t.memoryRoot, GUI_VIEW_DIR, file))
  })

  it('配置热更新一次：每个全局视图文件恰好替换一次（在文件系统边界数 rename）', async () => {
    const t = await setup()
    const viewDir = join(t.memoryRoot, GUI_VIEW_DIR)
    fsTrace.calls = []
    fsTrace.on = true
    try {
      await t.update({ governance: { health: { sensitivity: 'proactive' } } })
    } finally {
      fsTrace.on = false
    }
    const replaced = (file: string) => fsTrace.calls.filter(c => c.startsWith(`fs/promises.rename(${join(viewDir, file)}.tmp-`)).length
    expect(Object.fromEntries(Object.values(GUI_VIEW_FILES).map(f => [f, replaced(f)]))).toEqual(Object.fromEntries(Object.values(GUI_VIEW_FILES).map(f => [f, 1])))
  })

  // 观察切法：查询「插件记忆」，记录只写了「插件的记忆」。只用主词典时查询切成 插件 / 记忆，记录全命中；
  // 用户词典加了「插件记忆」后查询多出这个整词，记录只部分命中，结果带 or-fallback。
  it.skipIf(!hasRealJieba)('改 search.userDictionaryPath：下一次 memory_search 按新词典切分，清空回到只用主词典', async () => {
    const t = await setup()
    const dict = join(t.memoryRoot, 'user.dict.txt')
    await writeFile(dict, '插件记忆 10 n\n')
    await t.putGlobal({ id: 'mem_plugin', content: '插件的记忆放在这里' })
    const search = () => t.tool('memory_search').execute({ query: '插件记忆' }, fakeExec()) as Promise<{ hits: Array<{ id: string }>; noteCode?: string }>

    expect(await search()).toMatchObject({ hits: [{ id: 'mem_plugin' }] })
    expect((await search()).noteCode).toBeUndefined()

    expect(await t.update({ search: { userDictionaryPath: dict } })).toEqual([['search', 'userDictionaryPath']])
    expect(await search()).toMatchObject({ hits: [{ id: 'mem_plugin' }], noteCode: 'or-fallback' })

    expect(await t.update({})).toEqual([['search', 'userDictionaryPath']])
    expect((await search()).noteCode).toBeUndefined()
  })

  it('快照冻结写该会话的视图；这次对话 memory_save 新记的 id 追加进去', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_p', type: 'preference', content: '测试里不要 mock 数据库' })
    await t.assembleOnce()
    const frozen = await t.sessionView(v => expect(v).toMatchObject({ sessionId: 'sess-hot', injectedIds: ['mem_p'], savedIds: [] }))
    const saved = await t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' })
    expect(saved.kind).toBe('saved')
    await t.sessionView(v => expect(v).toEqual({ ...frozen, savedIds: [saved.record!.id] }))
  })

  it('快照来历：首次冻结是对话开始时；失败的压缩不改；配置热更新后文本变了是对话中重新带入；成功压缩后重建是压缩后，压缩前新写入的进了带入', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_p', type: 'preference', content: '测试里不要 mock 数据库' })
    await t.assembleOnce()
    await t.sessionView(v => expect(v).toMatchObject({ origin: 'start', coreIds: ['mem_p'], injectedIds: ['mem_p'] }))
    const saved = await t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' })
    const id = saved.record!.id

    // 失败的压缩不标过期、不重建，视图还是首次冻结那份
    t.endCompaction(4_000, 'summarizer failed')
    await t.assembleOnce()
    const unchanged = await t.sessionView(v => expect(v).toMatchObject({ origin: 'start', savedIds: [id] }))
    expect(unchanged.compactedAt).toBeUndefined()

    // 配置热更新重建：期间新记了一条，文本变了要补发，来历是对话中重新带入。会话视图是旁路节流写入，条件都放进等待里
    await t.update({ evidenceLookup: 'active' })
    await t.assembleOnce()
    await t.sessionView(v => {
      expect(v).toMatchObject({ origin: 'refreshed', savedIds: [id] })
      expect(v.compactedAt).toBeUndefined()
    })

    t.endCompaction(5_000)
    await t.assembleOnce()
    await t.sessionView(v => {
      expect(v).toMatchObject({ origin: 'compacted', compactedAt: 5_000, savedIds: [id] })
      expect(v.injectedIds).toContain(id)
    })
  })

  /** 全局视图是旁路写入：等它满足条件。 */
  const globalView = <T>(t: Awaited<ReturnType<typeof setup>>, name: keyof typeof GUI_VIEW_FILES, schema: { parse(v: unknown): T }, check: (v: T) => void) =>
    vi.waitFor(async () => {
      const v = schema.parse(JSON.parse(await readFile(join(t.memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')))
      check(v)
      return v
    })
  const libraryIds = (v: LibraryView) => v.layers.flatMap(l => l.items.map(m => m.id))

  it('模型 memory_save 后全部记忆里就有这条：右侧栏「这次对话新记的」按会话视图的 savedIds 到全部记忆里取卡片，两边都要到位', async () => {
    const t = await setup()
    await t.assembleOnce()
    const saved = await t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' })
    const id = saved.record!.id
    await t.sessionView(v => expect(v.savedIds).toEqual([id]))
    const library = await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    // 右侧栏的取法：savedIds 里的每个 id 都能在全部记忆里找到卡片
    const byId = new Map(library.layers.flatMap(l => l.items.map(m => [m.id, m])))
    expect(byId.get(id)).toMatchObject({ name: '冻结到 3 月', scope: 'workspace' })
  })

  it('模型 memory_forget / memory_snapshot 恢复后，全部记忆与最近删除跟着变', async () => {
    const t = await setup()
    const saved = await t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' })
    const id = saved.record!.id
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    const forgot = await t.tool('memory_forget').execute({ ids: [id], reason: '不再需要' }, t.exec) as { snapshotId: string }
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).not.toContain(id))
    await globalView(t, 'deleted', deletedViewSchema, v => expect(v.items.map(i => i.memory.id)).toEqual([id]))
    await t.tool('memory_snapshot').execute({ action: 'restore', snapshotId: forgot.snapshotId, memoryIds: [id] }, t.exec)
    await globalView(t, 'library', libraryViewSchema, v => expect(libraryIds(v)).toContain(id))
    await globalView(t, 'deleted', deletedViewSchema, v => expect(v.items).toEqual([]))
  })

  it('模型 memory_scan / memory_promote / memory_confirm 后，待处理与全部记忆跟着变', async () => {
    const t = await setup({ governance: { toolLoading: 'eager' } })
    // 在项目会话里存 global：管线降级为本项目 + 提升候选
    const saved = await t.save({ type: 'preference', scope: 'global', name: '都用 vitest', content: '所有项目都用 vitest' })
    const id = saved.record!.id
    await t.tool('memory_scan').execute({ layers: 'rule' }, t.exec)
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items.map(i => i.kind)).toEqual(['promote-candidate']))
    await t.tool('memory_promote').execute({ ids: [id], target: 'global' }, t.exec)
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items).toEqual([]))
    await globalView(t, 'library', libraryViewSchema, v => expect(v.layers.find(l => l.layer.kind === 'global')!.items.map(m => m.id)).toEqual([id]))

    await t.putGlobal({ id: 'mem_a', content: '用 pnpm' })
    await t.putGlobal({ id: 'mem_b', content: '用 npm' })
    const { entry } = await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending)
      .upsert({ memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '包管理器矛盾', fingerprint: 'fp-ab' }, 1)
    await t.command('/memory refresh-views')
    // 这两条的确认时间很早，另有「很久没确认」的建议整理，与账本无关，不看
    const ledgerKinds = (v: PendingView) => v.items.filter(i => i.kind !== 'advice').map(i => i.kind)
    await globalView(t, 'pending', pendingViewSchema, v => expect(ledgerKinds(v)).toEqual(['conflict-horizontal']))
    await t.tool('memory_confirm').execute({ action: 'resolve', decisionId: entry.id, verdict: 'keep-both' }, t.exec)
    await globalView(t, 'pending', pendingViewSchema, v => expect(ledgerKinds(v)).toEqual([]))
  })

  it('调高上限：超限提醒当场按新上限重算（不等下一次组装），用量回到上限以内就了结，视图跟着重写', async () => {
    const t = await setup({ snapshotTokenBudget: 20 })
    await t.putGlobal({ id: 'mem_long', type: 'preference', name: '长偏好', summary: '长偏好', content: '回答先给结论再讲理由，'.repeat(30) })
    await t.assembleOnce()
    const { usedTokens, workspacePath } = await t.sessionView(v => expect(v.usedTokens).toBeGreaterThan(40))
    await globalView(t, 'pending', pendingViewSchema, v => expect(v.items.map(i => i.kind)).toEqual(['overflow']))
    const readNow = async <T>(name: keyof typeof GUI_VIEW_FILES, schema: { parse(v: unknown): T }) =>
      schema.parse(JSON.parse(await readFile(join(t.memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')))

    // 还超，但档位按新上限算：用量约为新上限的 1.1 倍，落在第 1 档
    const mid = Math.ceil(usedTokens / 1.1)
    await t.update({ snapshotTokenBudget: mid })
    const expected = overflowLevel('relax', usedTokens, mid)!
    expect((await readNow('pending', pendingViewSchema)).items).toEqual([
      expect.objectContaining({ kind: 'overflow', mode: 'relax', tier: expected.tier, workspacePath }),
    ])
    expect(expected.tier).toBe(1)

    await t.update({ snapshotTokenBudget: usedTokens + 1000 })
    const pending = await readNow('pending', pendingViewSchema)
    expect([pending.items, pending.dot]).toEqual([[], 'none'])
    expect(await new PendingDecisionsStore(sidecarAt(t.memoryRoot).pending).listOverflow()).toEqual([])
  })

  it('改通用类型的确认周期：带入和检索的可能过时说明、待处理的很久没确认都按新周期', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_proj', type: 'project', name: '答辩提前', content: '答辩提前到 12 月 10 日', summary: '答辩提前', lastConfirmedAt: Date.now() - 31 * DAY_MS })
    const staleIds = (v: PendingView) => v.items.flatMap(i => i.kind === 'advice' && i.type === 'stale' ? i.memories.map(m => m.id) : [])
    // 出厂 30 天：31 天没确认就算很久没确认（注入里在主题行上计数）
    expect(await t.assembleOnce()).toContain('### 未整理（1 条，其中 1 条很久未确认）')
    expect(await searchHits(t, { query: '答辩' })).toEqual([{ id: 'mem_proj', type: 'project', stalenessNote: STALENESS_NOTE(31) }])
    await t.command('/memory refresh-views')
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual(['mem_proj']))

    expect(await t.update({ builtinDecayDays: { project: 60 } })).toEqual([['builtinDecayDays']])
    const after = await t.assembleOnce()
    expect(after).toContain('[mem_proj]')
    expect(after).toContain('### 未整理（1 条）')
    expect(await searchHits(t, { query: '答辩' })).toEqual([{ id: 'mem_proj', type: 'project', stalenessNote: '' }])
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual([]))

    // 调短到 5 天：知识类 10 天没确认也算很久没确认
    await t.putGlobal({ id: 'mem_know', type: 'knowledge', name: '报销截止', content: '报销每月 25 日截止', summary: '报销截止', lastConfirmedAt: Date.now() - 10 * DAY_MS })
    await t.update({ builtinDecayDays: { project: 60, knowledge: 5 } })
    expect(await searchHits(t, { query: '报销' })).toEqual([{ id: 'mem_know', type: 'knowledge', stalenessNote: STALENESS_NOTE(10) }])
    await globalView(t, 'pending', pendingViewSchema, v => expect(staleIds(v)).toEqual(['mem_know']))
  })

  describe('治理工具按需加载', () => {
    const ON_DEMAND = ['memory_confirm', 'memory_forget', 'memory_load_tools', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source']
    const EAGER = ['memory_confirm', 'memory_forget', 'memory_health', 'memory_promote', 'memory_save', 'memory_scan', 'memory_search', 'memory_snapshot', 'memory_source']
    const LOADED = ['memory_health', 'memory_promote', 'memory_scan']
    type LoadOut = { kind: string; message: string }
    const memoryTools = (defs: Map<string, unknown>) => [...defs.keys()].filter(name => name.startsWith('memory_')).sort()

    type Setup = Awaited<ReturnType<typeof setup>>
    /** 宿主 agent 的替身：带自己作用域的 ctx.tools.register，同一作用域里重名注册直接抛错（宿主同样如此）。load 在这个 agent 里调一次入口。 */
    function scopedAgent(t: Setup, session: Session) {
      const scoped = new Map<string, ToolDef>()
      const agent = {
        session, options: {},
        ctx: {
          tools: {
            register: (def: ToolDef) => {
              if (scoped.has(def.name)) throw new Error(`tool "${def.name}" is already registered in this scope`)
              scoped.set(def.name, def)
              return () => { scoped.delete(def.name) }
            },
          },
        },
      }
      const exec = fakeExec({ agent } as never)
      return { agent, scoped, exec, load: async () => await t.tool('memory_load_tools').execute({}, exec) as LoadOut }
    }
    it('默认配置：常驻六个工具加入口，没有体检、健康分、提升', async () => {
      const t = await setup()
      expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
    })

    it('调入口后三个工具注册进这个 agent 的作用域，health 能调通，回执写明下一步起可用；插件作用域里照旧没有', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      const out = await main.load()
      expect(out.kind).toBe('loaded')
      expect(out.message).toContain('下一步')
      expect([...main.scoped.keys()].sort()).toEqual(LOADED)
      expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
      expect(await main.scoped.get('memory_health')!.execute({}, main.exec)).toMatchObject({ kind: 'single', score: expect.any(Number) })
    })

    it('拿不到会话的调用：报错，不加载', async () => {
      const t = await setup()
      await expect(t.tool('memory_load_tools').execute({}, fakeExec())).rejects.toThrow('拿不到会话')
    })

    it('同一 agent 再调一次入口：不报错、不再注册，回执是已加载', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      await main.load()
      const again = await main.load()
      expect(again.kind).toBe('already-loaded')
      expect(again.message).toContain('已加载过')
      expect([...main.scoped.keys()].sort()).toEqual(LOADED)
    })

    it('另一个 agent 里没有这三个工具，要自己调入口；子会话里 scan、promote 只读拒绝，health 可用', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      await main.load()
      const other = scopedAgent(t, hostSession('sess-other', { cwd: t.session.header.cwd }))
      expect(other.scoped.size).toBe(0)
      expect((await other.load()).kind).toBe('loaded')

      const childSession = hostSession('sess-child', { cwd: t.session.header.cwd, delegationDepth: 1, parentSession: 'sess-hot' as never })
      t.listeners.get('session/created')!(childSession)
      const child = scopedAgent(t, childSession)
      expect(child.scoped.size).toBe(0)
      expect((await child.load()).kind).toBe('loaded')
      expect(await child.scoped.get('memory_scan')!.execute({ layers: 'rule' }, child.exec)).toMatchObject({ code: 'subagent-readonly' })
      expect(await child.scoped.get('memory_promote')!.execute({ ids: ['mem_x'] }, child.exec)).toMatchObject({ code: 'subagent-readonly' })
      expect(await child.scoped.get('memory_health')!.execute({}, child.exec)).toMatchObject({ kind: 'single', score: expect.any(Number) })
    })

    it('全加载配置：九个工具都在，没有入口', async () => {
      const t = await setup({ governance: { toolLoading: 'eager' } })
      expect(memoryTools(t.defs)).toEqual(EAGER)
    })

    it('热更新：按需改全加载，三个工具进插件作用域、入口消失、agent 作用域的登记清空；改回来反过来', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      await main.load()
      expect(await t.update({ governance: { toolLoading: 'eager' } })).toEqual([['governance', 'toolLoading']])
      expect(memoryTools(t.defs)).toEqual(EAGER)
      expect(main.scoped.size).toBe(0)

      await t.update({ governance: { toolLoading: 'on-demand' } })
      expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
      // 切回按需后记账表也是空的：再调入口重新注册
      expect((await main.load()).kind).toBe('loaded')
      expect([...main.scoped.keys()].sort()).toEqual(LOADED)
    })

    it('关掉治理：入口、confirm、agent 作用域里加载的三个工具都没了；重开回到按需', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      await main.load()
      await t.update({ governance: { enabled: false } })
      expect(memoryTools(t.defs)).toEqual(['memory_forget', 'memory_save', 'memory_search', 'memory_snapshot', 'memory_source'])
      expect(main.scoped.size).toBe(0)
      await t.update({ governance: { enabled: true } })
      expect(memoryTools(t.defs)).toEqual(ON_DEMAND)
    })

    it('agent 销毁后移出记账表，同一个 agent 再调入口重新注册；插件卸载时撤掉表里剩下的注册', async () => {
      const t = await setup()
      const main = scopedAgent(t, t.session)
      await main.load()
      // 宿主销毁 agent 时先撤掉它作用域里的注册，再发 agent/disposed
      main.scoped.clear()
      t.listeners.get('agent/disposed')!({ agent: main.agent })
      expect((await main.load()).kind).toBe('loaded')
      expect([...main.scoped.keys()].sort()).toEqual(LOADED)

      const other = scopedAgent(t, hostSession('sess-other', { cwd: t.session.header.cwd }))
      await other.load()
      await t.dispose()
      expect(main.scoped.size).toBe(0)
      expect(other.scoped.size).toBe(0)
    })
  })
})

/**
 * 写锁的接线：插件实例在接线层建一把写锁，注入文件表、侧表、待决账本。在文件系统边界把某次写入挂住，
 * 再用同一记忆根上另一个写锁实例去拿锁：拿不到（挂上退避计时器）就说明挂住的那次写入在写锁内。
 */
describe('写锁接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }

  /** 另一个写锁实例此刻拿不到锁；返回它的那次 run，用例最后推进计时器让它拿到。 */
  async function expectLockHeld(memoryRoot: string) {
    const timers = manualTimers()
    const probe = createRootLock({ root: memoryRoot, log: { info() {}, warn() {}, error() {} }, timers })
    const probed = probe.run(async () => {})
    await timers.scheduled()
    return () => fireUntilSettled(probed, timers).then(() => probed)
  }

  it('接线层：旧实例卸载时还有没写完的写入，新实例同时写入：每次写入都在写锁内，新旧实例互斥，结果和串行一致', async () => {
    const memoryRoot = await makeTmpRoot()
    const config = new Config({ memoryRoot, governance: { enabled: false, onWrite: false } } as never)
    const cwd = await realpath(await makeTmpRoot())
    const boot = async () => {
      const defs = new Map<string, ToolDef>()
      const ctx = { ...mockCtx(), tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } }, logger: { info() {}, warn() {}, error() {} } }
      await apply(ctx as never, config)
      const save = (name: string) => defs.get('memory_save')!.execute(
        { action: 'create', scope: 'workspace', type: 'preference', name, content: `${name} 的正文`, summary: name, sourceMode: 'user-explicit' },
        fakeExec({ agent: { session: openUserTurn(hostSession(`sess-${name}`, { cwd })), options: {} } } as never)) as Promise<{ kind: string; record?: { id: string } }>
      return { ctx, save }
    }
    // 挂住每一次记忆文件的写入（写临时文件那一步，主题索引和 MEMORY.md 不算），按到达顺序排队；另记下拿写锁时建锁库目录的调用（每次尝试拿锁都会建一次）
    const memoryDir = join(memoryRoot, workspaceDirName(cwd))
    const prefix = `writeFile(${memoryDir}${sep}`
    const lockDir = join(memoryRoot, STATE_DIR, 'lock')
    const arrivals: Array<{ name: string; release: () => void }> = []
    let lockAttempts = 0
    let onLockAttempt: (() => void) | undefined
    let onArrive: (() => void) | undefined
    fsTrace.hold = call => {
      if (call === `mkdir(${lockDir})`) {
        lockAttempts++
        onLockAttempt?.()
      }
      if (!call.startsWith(prefix) || !call.includes('.md.tmp-') || isIndexPath(call.slice('writeFile('.length).split('.tmp-')[0]!)) return undefined
      return new Promise<void>(release => {
        arrivals.push({ name: call.slice(prefix.length).split('.md.tmp-')[0]!, release })
        onArrive?.()
      })
    }
    const nextArrival = async (n: number) => { while (arrivals.length < n) await new Promise<void>(resolve => { onArrive = resolve }) }
    const lockAttemptsReach = async (n: number) => { while (lockAttempts < n) await new Promise<void>(resolve => { onLockAttempt = resolve }) }

    const old = await boot()
    const alpha = old.save('alpha')
    const beta = old.save('beta')
    // 先到文件表的那次写入挂在锁里，另一次排在它后面，卸载时都还没写完
    await nextArrival(1)
    const first = arrivals[0]!.name
    expect(['alpha', 'beta']).toContain(first)
    const probes = [await expectLockHeld(memoryRoot)]

    await old.ctx.dispose()
    const fresh = await boot()
    const attemptsBefore = lockAttempts
    const gamma = fresh.save('gamma')
    // 新实例拿锁撞上旧实例正持着的锁、退避后又试了一次；这期间它的写入没有落盘
    await lockAttemptsReach(attemptsBefore + 2)
    expect(lockAttempts - attemptsBefore).toBeGreaterThanOrEqual(2)
    expect(arrivals.map(a => a.name)).toEqual([first])

    for (let n = 1; n <= 3; n++) {
      await nextArrival(n)
      if (n > 1) probes.push(await expectLockHeld(memoryRoot))
      arrivals[n - 1]!.release()
    }
    const saved = await Promise.all([alpha, beta, gamma])
    expect(saved.map(r => r.kind)).toEqual(['saved', 'saved', 'saved'])
    expect(arrivals.map(a => a.name).sort()).toEqual(['alpha', 'beta', 'gamma'])
    fsTrace.hold = undefined
    for (const probe of probes) await probe()

    const files = (await readdir(memoryDir)).sort()
    expect(files).toEqual([WORKSPACE_MARKER, 'alpha.md', 'beta.md', 'gamma.md'])
    // 维护一次，索引收敛到磁盘上的三条
    await new FileTable({ root: memoryRoot, stats: new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas }).recallStats }).maintain([memoryDir])
    expect((await indexedIds(memoryDir)).sort()).toEqual(saved.map(r => r.record!.id).sort())
  })

  it('接线层：界面裁决命令认领之后整段在写锁内', async () => {
    const memoryRoot = await makeTmpRoot()
    const defs: Array<{ handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }> = []
    const ctx = mockCtx({ commands: { register: (def) => { defs.push(def as (typeof defs)[number]); return () => {} } } })
    await apply({ ...ctx, logger: { info() {}, warn() {}, error() {} } } as never, new Config({ memoryRoot } as never))
    const { entry } = await new PendingDecisionsStore(sidecarAt(memoryRoot).pending).upsert({ kind: 'overflow', memoryIds: [], summary: '超出上限', fingerprint: '1' }, 1)
    // 认领文件建好之后，裁决段里第一次读这条待决项时挂住
    const pendingDir = join(memoryRoot, STATE_DIR, 'pending')
    let isClaimed = false
    let release!: () => void
    let markHeld!: () => void
    const held = new Promise<void>(resolve => { markHeld = resolve })
    fsTrace.hold = call => {
      if (call.startsWith(`writeFile(${join(pendingDir, `${entry.id}.claim`)}`)) isClaimed = true
      else if (isClaimed && call === `readFile(${join(pendingDir, `${entry.id}.json`)})`) {
        fsTrace.hold = undefined
        markHeld()
        return new Promise<void>(resolve => { release = resolve })
      }
      return undefined
    }
    const agent = { session: { header: { id: 'sess-x' }, seq: 1 } }
    const ran = defs[0]!.handler({ rawInput: encodeMemoryCommand({ cmd: 'dismiss-overflow', decisionId: entry.id }).slice('/memory'.length), agent })
    await held
    const probe = await expectLockHeld(memoryRoot)
    release()
    expect(JSON.parse((await ran).text!)).toMatchObject({ ok: true, cmd: 'dismiss-overflow', decisionId: entry.id })
    await probe()
  })
})
