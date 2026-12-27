import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import { apply, Config, inject } from '../../src/index.ts'
import { STATE_DIR, RECALL_STATS_FILE } from '../../src/storage/sidecar.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { TypeRegistryError } from '../../src/errors.ts'
import { record } from '../helpers/record.ts'
import { BUILTIN_TYPES } from '../../src/type-registry.ts'
import { MEMORY_TOOL_NAMES } from '../../src/contract-codes.ts'
import { LOAD_TOOLS_NAME } from '../../src/tools/load-tools-tool.ts'
import { fsTrace } from '../helpers/fs-trace.ts'
import { registerPluginCleanup, mockCtx, mockCtxWithThrowingGet, makeTmpRoot, seedMemory } from '../helpers/plugin-host.ts'

vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/fs-trace.ts')).tracePromises(await importOriginal()))
vi.mock('node:fs', async importOriginal => (await import('../helpers/fs-trace.ts')).traceFs(await importOriginal()))

registerPluginCleanup()

describe('apply', () => {
  it('治理默认开启、按需加载：注册五个工具和入口，快照、体检、健康分、提升四个不在', async () => {
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect(ctx.registered.sort()).toEqual([
      'memory_confirm', 'memory_forget', 'memory_load_tools',
      'memory_save', 'memory_search', 'memory_source',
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
    // 该保证靠读 src/hosts/dsh/apply.ts 里 forget 注册位于治理开关之上确认。
    // 治理关着时没有 memory_load_tools，而 forget 仍会拍快照：memory_snapshot 直接注册，
    // 否则 14 天保留窗口的快照就是死存储。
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

  it('监听 session/created、session/disposed（这一轮的归属不再按 id 找得到）、session/event、loader/volatile-update（配置热生效）、agent/pre-step、agent/request-error 与 agent/request-finish（快照的发送点）、agent/disposed（按需加载的记账）、tools/result（官方会话工具给过的原话记账）、tools/change（官方会话工具开没开）与 workspace/session-deleted（删会话时清原话）', async () => {
    const ctx = mockCtx()
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    expect([...ctx.listeners.keys()].sort()).toEqual([
      'agent/disposed', 'agent/pre-step', 'agent/request-error', 'agent/request-finish', 'loader/volatile-update', 'session/created', 'session/disposed', 'session/event',
      'tools/change', 'tools/result', 'workspace/session-deleted',
    ])
    // 三个监听都排在最外层：next() 返回时里层的压缩已经做完，或者放进了返回的 beforeResend；compaction-basic 恢复时返回 retry 不调 next()，里层看不到
    expect(ctx.listenerOptions.get('agent/pre-step')).toEqual({ prepend: true })
    expect(ctx.listenerOptions.get('agent/request-error')).toEqual({ prepend: true })
    expect(ctx.listenerOptions.get('agent/request-finish')).toEqual({ prepend: true })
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
      'memory_save', 'memory_search', 'memory_source',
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
      'memory_save', 'memory_search', 'memory_source',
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
    // 唯一的例外：装配之前认一次格式版本。文件不在，多看一眼那个位置上是不是断掉的软链接
    const format = join(memoryRoot, STATE_DIR, 'format.json')
    expect(fsTrace.calls).toEqual([`fs.readFileSync(${format})`, `fs.lstatSync(${format})`])

    // 观察本身是灵的：第一次工具调用就读到了记忆目录
    fsTrace.on = true
    try {
      await defs.get('memory_search')!.execute({ query: '内容' }, fakeExec())
    } finally {
      fsTrace.on = false
    }
    expect(fsTrace.calls.some(c => c.includes(memoryRoot))).toBe(true)
  })

  it('注册列表只要求 tools：不要求 storageDomain，快照走自己的消息、不要求 systemPrompt', () => {
    expect(inject).toEqual(['tools'])
  })
})
