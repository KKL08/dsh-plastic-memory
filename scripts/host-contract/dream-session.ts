import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { DreamAgentInput, DreamAgentResult } from '../../src/capabilities/dream-agent.ts'
import { resolveTestModel } from './test-model.ts'
import { httpFixture, type DreamRequest } from './http-fixture.ts'

type Attempt = (id: string, run: () => Promise<{ ok: boolean; detail: string; skipped?: boolean }>) => Promise<void>
type Workspace = { id: string; title: string; sessionIds: string[]; defaultEnvironmentId: string; setTitle(title: string): Promise<void> }
type Registry = {
  create(path: string, title: string): Promise<Workspace>
  list(): Workspace[]
  findByMainDirectory(path: string): Promise<Workspace[]>
  environments: { setResources(id: string, resources: { kind: 'dir'; path: string }[]): Promise<unknown> }
  archivedSessionIds: string[]
  unarchiveSession(id: string): Promise<void>
}
const names = ['dream_search_memories', 'dream_read_memory', 'dream_read_source', 'dream_search_dialogue', 'dream_read_dialogue', 'dream_submit'].sort()
const submit = { outcome: 'no-change', note: '已核对', items: [] }
// 契约只在支持工作区的宿主上跑，旧版宿主也会编译此文件。
type ToolSource = { getAll(scope?: object): readonly ToolDefinition[] }
const visible = (agent: Agent) => (agent.ctx.tools as Context['tools'] & ToolSource).getAll(agent).map(t => t.name).sort()
const declared = (r: DreamRequest) => (r.tools ?? []).map(t => t.name).sort()
const userMessage = () => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '为什么？' }] })

/** 用装进宿主的同一份模块发起调查，确保监听器和创建方按同一个实例判断。 */
export async function runDreamSessionCases(ctx: Context, attempt: Attempt): Promise<void> {
  const { createDreamAgentHost }: typeof import('../../src/hosts/dsh/dream-session.ts') = await import(process.env.HOST_CONTRACT_DREAM_MODULE!)
  const preset = process.env.HOST_CONTRACT_PHASE!.slice('dream-'.length)
  const agents = ctx.get('agents')!
  const registry = ctx.get('workspaceRegistry') as Registry
  const presets = ctx.get('agentPresets') as {
    defaultId: string; mount(ctx: Context): Promise<unknown>; select(agent: Agent, id: string): Promise<string>
  }
  const query = ctx.get('sessionQuery') as {
    readTitle(id: string): Promise<{ title: string }>
    readSession(id: string): Promise<{ session: { cwd: string; agentPreset?: string }; events: { type: string; data: { source?: { notice?: string } } }[] }>
  }
  const status = ctx.get('sessionStatus') as {
    follow(signal: AbortSignal): AsyncIterable<{ items: { sessionId: string; readTurn: number; completedTurn: number }[] }>
  }
  async function unread(id: string) {
    for await (const frame of status.follow(new AbortController().signal)) {
      const state = frame.items.find(item => item.sessionId === id)!
      assert.ok(state.completedTurn > 0)
      return state.readTurn < state.completedTurn
    }
    throw new Error('缺少已读基线')
  }
  assert.equal(resolveTestModel(process.env).kind, 'none')
  assert.equal(presets.defaultId, preset)
  const fixture = httpFixture!
  const { provider, model } = fixture.config
  const root = join(process.env.DSH_HOME!, preset)
  const cwd = join(root, 'dreams-workspace')
  const host = createDreamAgentHost(ctx, root, ctx.logger)
  const check = (id: string, fn: () => Promise<void>) => attempt('DREAM-' + preset + '-' + id, async () => {
    await fn()
    return { ok: true, detail: id }
  })
  const requests: DreamRequest[] = []
  const results: [string, boolean][] = []
  const executed: string[] = []
  const usage: number[] = []
  let replies: string[] = []
  let cancel: (() => void) | undefined
  let submitted = false
  function script(...calls: string[]) {
    requests.length = results.length = executed.length = usage.length = 0
    submitted = false
    replies = calls
    fixture.mode = { kind: 'dream', reply(request) {
      requests.push(request)
      cancel?.()
      const tool = replies.shift()
      return tool ? { tool, input: tool === 'dream_submit' ? submit : {}, callId: 'call_' + requests.length } : '整理结束'
    } }
  }
  ctx.on('tools/result', (exec, result) => { results.push([exec.name, !!result.isError]) }, { global: true })
  const options = (label: string): DreamAgentInput => ({
    runId: preset + '-' + label, batch: 1, projectName: '文档', system: '你负责整理记忆。', prompt: '核对资料。',
    model: { provider, model }, timeoutMs: 900_000, signal: new AbortController().signal,
    tools: names.map(name => ({
      name, description: '核对资料', parameters: { type: 'object', properties: name === 'dream_submit'
        ? { outcome: { type: 'string' }, note: { type: 'string' }, items: { type: 'array', items: { type: 'object' } } } : {} },
      async execute(args, control) {
        executed.push(name)
        if (name === 'dream_submit') {
          assert.deepEqual(JSON.parse(JSON.stringify(args)), submit)
          submitted = true
          control.concludeTurn()
        }
        return '核对完成'
      },
    })),
    onStart: async () => {}, onRequest(tokens) { usage.push(tokens); return undefined },
    submitted: () => submitted, reminder: () => undefined, guard: () => undefined,
  })
  function ended(result: DreamAgentResult) {
    assert.equal(result.kind, 'ended', JSON.stringify(result))
    assert.equal(agents.get(result.sessionId as SessionId), undefined)
    return result
  }
  const run = async (label: string, changes: Partial<DreamAgentInput> = {}) =>
    ended(await host.run({ ...options(label), ...changes }))

  let collision = false
  let foreignCalls = 0
  const foreign: ToolDefinition = {
    name: 'foreign_read', description: '外部读取', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    async execute() { foreignCalls++; return '外部资料' },
  }
  ctx.on('agent/created', ({ agent }): undefined => {
    if (!agent.id.includes('-isolation-')) return
    agent.ctx.tools.register(foreign)
    try { agent.ctx.tools.register({ ...foreign, name: 'dream_submit' }) }
    catch (error) { collision = String(error).includes('already registered') }
  }, { global: true })

  const desktop = preset === 'standard' && (process.platform === 'darwin' || process.platform === 'win32')
  const guidance = 'to observe and operate native applications'
  // 调查暂停在发请求前，普通对话结束后恢复调查的合成响应。
  async function ordinary(label: string) {
    const previous = fixture.mode
    const tool = preset === 'ptc' ? 'run_code' : 'memory_search'
    const input = preset === 'ptc' ? { code: 'inspect(42)', description: '输出数字' } : { query: '核对资料' }
    const calls: DreamRequest[] = []
    const handle = await agents.create({
      sessionId: ('ordinary-' + preset + '-' + label) as SessionId,
      meta: { cwd: root }, agentOptions: { provider, model },
      async setup(c) { await presets.mount(c) },
    })
    try {
      const { agent } = handle
      // 固定标题，避免自动取名的辅助请求混入本轮工具调用。
      const titles = ctx.get('sessionTitle') as { rename(session: unknown, title: string): void }
      titles.rename(agent.session, '普通会话')
      // 没装电脑操作插件时，用同名的普通提示段检验监听器只作用于梦境。
      if (!desktop) {
        const prompt = agent.ctx.systemPrompt
        prompt.section({ name: 'computer-use:dsh-cua', order: prompt.getSectionOrder('TOOL_COMPUTER_USE'), text: '普通会话的操作说明' })
      }
      fixture.mode = { kind: 'dream', reply(request) {
        calls.push(request)
        return calls.length === 1 ? { tool, input, callId: 'ordinary_read' } : '核对完成'
      } }
      const from = results.length
      agent.followup(userMessage())
      await agent.whenIdle()
      assert.equal(calls.length, 2)
      assert.ok(declared(calls[0]).includes(tool))
      assert.ok(results.slice(from).some(([name, failed]) => name === tool && !failed))
      return { tools: declared(calls[0]), system: calls[0].system }
    } finally {
      fixture.mode = previous
      await handle.dispose()
    }
  }
  mkdirSync(root, { recursive: true })
  const baseline = await ordinary('before')
  if (desktop) await check('普通会话的系统提示词包含电脑操作说明', async () => {
    assert.ok(JSON.stringify(baseline.system).includes(guidance))
  })
  else if (preset === 'standard') await attempt('DREAM-电脑操作说明', async () => ({
    ok: true, skipped: true, detail: 'SKIPPED: 当前平台未启用电脑操作插件',
  }))

  await check('限定工具根挡住继承和同层工具，原提交仍能执行', async () => {
    assert.ok(ctx.tools.get('memory_save'))
    script('memory_save', 'foreign_read', 'dream_submit')
    const result = await run('isolation')
    assert.equal(result.outcome, 'submitted')
    assert.equal(collision, true)
    assert.equal(foreignCalls, 0)
    assert.deepEqual(requests.map(declared), [names, names, names])
    assert.deepEqual(results, [['memory_save', true], ['foreign_read', true], ['dream_submit', false]])
    assert.deepEqual(executed, ['dream_submit'])
    assert.deepEqual(usage, [30, 30, 30])
    assert.match(JSON.stringify(requests[0].system), /你负责整理记忆/)
    if (desktop) assert.equal(JSON.stringify(requests[0].system).includes(guidance), false)
    assert.deepEqual(readdirSync(cwd), [])
    assert.equal(statSync(cwd).mode & 0o777, 0o700)
  })

  await check('身份里的双花括号原样发给模型', async () => {
    script('dream_submit')
    const result = await run('literal', { system: '请原样保留 {{dream_note}}。' })
    assert.equal(result.outcome, 'submitted')
    assert.ok(JSON.stringify(requests[0].system).includes('{{dream_note}}'))
  })

  if (preset === 'ptc') await check('没装电脑操作插件时组装提示词不改变其他段', async () => {
    assert.equal(ctx.get('cuaPrograms'), undefined)
    script('dream_submit')
    await run('no-section')
    const actual = requests[0].system
    const seen: string[] = []
    script('dream_submit')
    await run('muted', { async onStart(id) {
      const agent = agents.get(id as SessionId)!
      const prompt = agent.ctx.systemPrompt
      // 模拟创建之后才加进来的段，在外层观察组装结果，和完全没有该段的请求逐字比。
      prompt.section({ name: 'computer-use:dsh-cua', order: prompt.getSectionOrder('TOOL_COMPUTER_USE'), text: '后来加进来的操作说明' })
      agent.ctx.on('system-prompt/assemble', async (_, context, next) => {
        const assembly = await next()
        if (context.scope === agent) {
          for (const s of assembly.sections) if (s.name === 'computer-use:dsh-cua') seen.push(s.text)
        }
        return assembly
      }, { prepend: true })
    } })
    assert.deepEqual(seen, [''])
    assert.deepEqual(requests[0].system, actual)
  })

  for (const limit of [false, true]) {
    await check(limit ? '首次请求越线时不进入宿主重试' : '宿主重试成功，失败和成功的用量各通知一次', async () => {
      script()
      fixture.mode = { kind: 'dream', reply(request) {
        requests.push(request)
        if (requests.length === 1) return Response.json({ error: { type: 'api_error', message: '服务暂不可用' } },
          { status: 503, headers: { 'retry-after': '0.001' } })
        return { tool: 'dream_submit', input: submit }
      } }
      const result = await run(limit ? 'retry-limit' : 'retry', {
        onRequest(tokens) { usage.push(tokens); return limit ? 'pre-step' : undefined },
      })
      assert.equal(requests.length, limit ? 1 : 2)
      assert.deepEqual(usage, limit ? [0] : [0, 30])
      assert.deepEqual(executed, limit ? [] : ['dream_submit'])
      if (limit) assert.deepEqual(result.outcome, { kind: 'model-error', hostCode: 'SERVER', message: '服务暂不可用' })
      else assert.equal(result.outcome, 'submitted')
    })
  }

  // 在宿主服务边界注入缺失能力或错误的根，之后仍由宿主自己解析清单、创建和释放。
  for (const fault of ['缺少接口', '没装根', '多露一个']) {
    await check(fault + '时不发请求', async () => {
      script()
      const original = ctx.tools
      const scoped = (scope: Context) => new Proxy(scope, { get(target, key) {
        if (key !== 'tools') return Reflect.get(target, key)
        return new Proxy(target.tools, { get(tools, prop) {
          if (prop !== 'setRoot') return Reflect.get(tools, prop)
          if (fault === '缺少接口') return undefined
          return (root: ToolSource) => {
            if (fault === '没装根') return
            const getAll = root.getAll.bind(root)
            root.getAll = scope => [...getAll(scope), foreign]
            return Reflect.apply(Reflect.get(tools, 'setRoot'), tools, [root])
          }
        } })
      } })
      const broken = new Proxy(scoped(ctx), { get(target, key) {
        if (key !== 'get') return Reflect.get(target, key)
        return (service: string) => {
          if (service === 'tools') return target.tools
          if (service !== 'agents') return ctx.get(service)
          return { create: (opts: CreateAgentOptions) => agents.create({ ...opts, setup: (c, a) => opts.setup!(scoped(c), a) }) }
        }
      } })
      const opts = options('fault-' + ['缺少接口', '没装根', '多露一个'].indexOf(fault))
      const bad = createDreamAgentHost(broken, root, ctx.logger)
      assert.equal(bad.isAvailable(), fault !== '缺少接口')
      assert.deepEqual(await bad.run(opts), { kind: 'not-started', reason: fault === '缺少接口' ? 'unavailable' : 'tool-mismatch' })
      assert.equal(requests.length, 0)
      assert.equal(agents.get(('plastic-dream-' + opts.runId + '-1') as SessionId), undefined)
      assert.ok(original.get('memory_save'))
    })
  }

  for (const tool of ['dream_read_memory', 'dream_submit']) {
    await check('越线仍执行本步的' + (tool === 'dream_submit' ? '提交' : '读取') + '且不再请求', async () => {
      script(tool, 'dream_submit')
      const result = await run('limit-' + tool, {
        onRequest(tokens) { usage.push(tokens); return 'pre-step' },
        reminder: () => '请提交',
      })
      assert.deepEqual(usage, [30])
      assert.deepEqual(executed, [tool])
      assert.equal(requests.length, 1)
      assert.equal(result.outcome, tool === 'dream_submit' ? 'submitted' : 'limit')
    })
  }

  await check('越线步已提交，排队的用户追问不多发请求，也不丢提交', async () => {
    script('dream_submit', 'dream_read_memory')
    let active: Agent
    const result = await run('queued', {
      async onStart(id) { active = agents.get(id as SessionId)! },
      onRequest(tokens) {
        usage.push(tokens)
        if (usage.length === 1) active.followup(userMessage())
        return 'pre-step'
      },
    })
    assert.deepEqual(usage, [30])
    assert.deepEqual(executed, ['dream_submit'])
    assert.equal(requests.length, 1)
    assert.equal(result.outcome, 'submitted')
    await result.acknowledge(false)
    assert.equal(await unread(result.sessionId), true)
  })

  const resume = (id: string, early = false) => agents.resume({
    resumeSessionId: id as SessionId, agentOptions: { provider, model },
    async setup(c, agent) {
      await presets.mount(c)
      if (early) agent.followup(userMessage())
    },
  })
  await check('调查正在运行或已结束的梦境被打开时，普通会话声明和提示词不变，工具仍可执行', async () => {
    script('dream_submit')
    let during: typeof baseline | undefined
    const investigation = await run('parallel', { async onStart(id) {
      const active = agents.get(id as SessionId)!
      active.ctx.on('agent/pre-step', async (_, next) => {
        assert.equal(active.status, 'running')
        during = await ordinary('during')
        return next()
      })
    } })
    assert.equal(investigation.outcome, 'submitted')
    assert.deepEqual(during, baseline)
    const opened = await resume(investigation.sessionId)
    try {
      assert.deepEqual(visible(opened.agent), [])
      assert.deepEqual(await ordinary('after'), baseline)
    } finally { await opened.dispose() }
  })

  await check('重开和切换预设都没有工具，抢发的第一步也一样', async () => {
    const id = 'plastic-dream-standard-isolation-1'
    script('memory_save', 'dream_submit', 'run_code')
    const handle = await resume(id, preset === 'ptc')
    const { agent } = handle
    try {
      assert.deepEqual(visible(agent), [])
      if (preset === 'standard') {
        assert.equal(requests.length, 0)
        assert.equal(await presets.select(agent, 'ptc'), 'ptc')
        assert.deepEqual(visible(agent), [])
        agent.followup(userMessage())
      }
      await agent.whenIdle()
      assert.deepEqual(requests.map(declared), [[], [], [], []])
      assert.deepEqual(results, [['memory_save', true], ['dream_submit', true], ['run_code', true]])
      assert.match(JSON.stringify(requests[0]), /这场整理已经结束/)
      if (desktop) assert.equal(JSON.stringify(requests[0].system).includes(guidance), false)
    } finally { await handle.dispose() }
  })

  await check('同编号的第二个实例没有工具，原实例仍能提交', async () => {
    script('dream_submit')
    const other = await agents.create({ sessionId: ('other-' + preset) as SessionId, meta: { cwd } })
    try {
      // 宿主登记表拒绝同时发布同编号实例，只在创建事件里给第二个真实作用域同一个编号。
      const result = await run('twin', { async onStart(id) {
        const active = agents.get(id as SessionId)!
        const twin = new Proxy(other.agent, { get: (a, key) => key === 'id' ? id : Reflect.get(a, key) })
        await ctx.serial('agent/created', { agent: twin, source: 'resume' })
        assert.deepEqual(visible(other.agent), [])
        assert.deepEqual(visible(active), names)
      } })
      assert.equal(result.outcome, 'submitted')
    } finally { await other.dispose() }
  })

  await check('已存在的工作区保留名称和位置，同目录选最前的', async () => {
    const [ws] = await registry.findByMainDirectory(cwd)
    assert.equal(ws.title, '记忆梦境 · Brewing Dreams')
    assert.equal(registry.list().at(-1)?.id, ws.id)
    const first = ws.sessionIds[0]
    const log = await query.readSession(first)
    assert.equal(log.session.cwd, cwd)
    assert.equal(log.session.agentPreset, undefined)
    assert.ok(log.events.some(e => e.type === 'user/message' && e.data.source?.notice === 'dreams'))
    assert.match((await query.readTitle(first)).title, /^文档 · \d\d-\d\d \d\d:\d\d$/)
    await ws.setTitle('保留我的标题')
    const other = await registry.create(root, '另一个')
    await registry.environments.setResources(other.defaultEnvironmentId, [{ kind: 'dir', path: cwd }])
    const before = registry.list().map(w => [w.id, w.title])
    script('dream_submit')
    const result = await run('global', { batch: 2, projectName: undefined, async onStart(id) {
      assert.equal(requests.length, 0)
      assert.ok(other.sessionIds.includes(id))
      assert.match((await query.readTitle(id)).title, /^全局 · \d\d-\d\d \d\d:\d\d \(2\)$/)
    } })
    assert.ok(other.sessionIds.includes(result.sessionId))
    assert.deepEqual(registry.list().map(w => [w.id, w.title]), before)
    assert.deepEqual((await registry.findByMainDirectory(cwd)).map(w => w.id), [other.id, ws.id])
  })

  await check('成功才标已读，待处理、未交、出错、用户停止保留未读', async () => {
    for (const label of ['done', 'pending', 'empty', 'error', 'user', 'absent']) {
      script(...(['done', 'pending', 'absent'].includes(label) ? ['dream_submit'] : []))
      if (label === 'error') fixture.mode = 'auth'
      if (label === 'user') cancel = () => agents.get(('plastic-dream-' + preset + '-user-1') as SessionId)!.cancel({ kind: 'user' })
      const noStatus = new Proxy(ctx, { get: (c, key) => key === 'get'
        ? (service: string) => service === 'sessionStatus' ? undefined : c.get(service) : Reflect.get(c, key) })
      const runner = label === 'absent' ? createDreamAgentHost(noStatus, root, ctx.logger) : host
      const result = ended(await runner.run(options(label)))
      cancel = undefined
      if (label === 'error') assert.deepEqual(result.outcome, { kind: 'model-error', hostCode: 'AUTH' })
      else assert.equal(result.outcome, label === 'user' ? 'user' : label === 'empty' ? 'unsubmitted' : 'submitted')
      assert.equal(await unread(result.sessionId), true)
      await result.acknowledge(label === 'pending')
      assert.equal(await unread(result.sessionId), label !== 'done')
    }
  })

  await check('第十一场归档最早一场，恢复后重查，用户接手或运行中保留', async () => {
    const state = join(root, 'archive')
    mkdirSync(state, { recursive: true })
    const isolated = createDreamAgentHost(ctx, state, ctx.logger)
    const add = async (i: number) => {
      script('dream_submit')
      const result = ended(await isolated.run(options('archive-' + i)))
      assert.equal(result.outcome, 'submitted')
      return result.sessionId
    }
    const oldest = await add(1)
    const taken = await add(2)
    const busy = await add(3)
    script()
    const opened = await resume(taken)
    opened.agent.followup(userMessage())
    await opened.agent.whenIdle()
    await opened.dispose()
    for (let i = 4; i <= 10; i++) await add(i)
    assert.ok(!registry.archivedSessionIds.includes(oldest))
    await add(11)
    assert.ok(registry.archivedSessionIds.includes(oldest))
    await registry.unarchiveSession(oldest)
    await (await resume(oldest)).dispose()
    await add(12)
    assert.ok(registry.archivedSessionIds.includes(oldest))
    assert.ok(!registry.archivedSessionIds.includes(taken))
    const running = await resume(busy)
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const turn = new Promise<void>(resolve => {
      running.agent.ctx.on('agent/pre-step', async (_, next) => { resolve(); await held; return next() })
    })
    running.agent.followup(createUserMessage({ source: { kind: 'plastic-memory', form: 'notice', notice: 'dreams', summary: '继续核对' }, content: [{ type: 'text', text: '继续' }] }))
    try {
      await turn
      await add(13)
      assert.ok(!registry.archivedSessionIds.includes(busy))
    } finally {
      release()
      await running.agent.whenIdle()
      await running.dispose()
    }
    await add(14)
    assert.ok(registry.archivedSessionIds.includes(busy))
    assert.ok(!registry.archivedSessionIds.includes(taken))
  })
}
