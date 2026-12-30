import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, CreateAgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { adviceIgnoreSchema, memorySnapshotSchema, pendingDecisionSchema, scanCacheSchema } from '../../src/governance/schema.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { memoryCommandResultSchema } from '../../src/gui/contract.ts'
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
  // 已归档的会话宿主不再跑模型步，后面还要重开它们；归档另有一条用例
  const keepAll = () => ({ mode: 'all', kept: 5 }) as const
  const host = createDreamAgentHost(ctx, root, ctx.logger, keepAll)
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
      const bad = createDreamAgentHost(broken, root, ctx.logger, keepAll)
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
      const runner = label === 'absent' ? createDreamAgentHost(noStatus, root, ctx.logger, keepAll) : host
      const result = ended(await runner.run(options(label)))
      cancel = undefined
      if (label === 'error') assert.deepEqual(result.outcome, { kind: 'model-error', hostCode: 'AUTH' })
      else assert.equal(result.outcome, label === 'user' ? 'user' : label === 'empty' ? 'unsubmitted' : 'submitted')
      assert.equal(await unread(result.sessionId), true)
      await result.acknowledge(label === 'pending')
      assert.equal(await unread(result.sessionId), label !== 'done')
    }
  })

  await check('按设置归档：第六场归档最早一场，恢复后重查，用户接手或运行中保留，跑完就归档含这一场', async () => {
    const state = join(root, 'archive')
    mkdirSync(state, { recursive: true })
    const retention: { mode: 'archive' | 'recent' | 'all'; kept: number } = { mode: 'recent', kept: 5 }
    const isolated = createDreamAgentHost(ctx, state, ctx.logger, () => retention)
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
    for (let i = 4; i <= 5; i++) await add(i)
    assert.ok(!registry.archivedSessionIds.includes(oldest))
    await add(6)
    assert.ok(registry.archivedSessionIds.includes(oldest))
    await registry.unarchiveSession(oldest)
    await (await resume(oldest)).dispose()
    await add(7)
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
      await add(8)
      assert.ok(!registry.archivedSessionIds.includes(busy))
    } finally {
      release()
      await running.agent.whenIdle()
      await running.dispose()
    }
    await add(9)
    assert.ok(registry.archivedSessionIds.includes(busy))
    assert.ok(!registry.archivedSessionIds.includes(taken))
    retention.mode = 'all'
    const kept = [await add(10), await add(11)]
    assert.ok(kept.every(id => !registry.archivedSessionIds.includes(id)))
    retention.mode = 'archive'
    const last = await add(12)
    assert.ok([...kept, last].every(id => registry.archivedSessionIds.includes(id)))
    assert.ok(!registry.archivedSessionIds.includes(taken))
  })

  if (preset === 'standard') {
    const permissions = ctx.get('permissionPresets') as { set(session: unknown, name: string): void }
    for (const auto of [false, true]) {
      await check((auto ? '自动审查' : '默认') + '档六个工具都不请求用户审批', async () => {
        script(...names.filter(name => name !== 'dream_submit'), 'dream_submit')
        const mode = fixture.mode
        assert.ok(typeof mode === 'object' && mode.kind === 'dream')
        let reviews = 0
        fixture.mode = { kind: 'dream', reply(request) {
          if (!declared(request).length && JSON.stringify(request.system).includes('final authorization reviewer')) {
            reviews++
            return JSON.stringify({ risk: 'low', decision: 'allow' })
          }
          // 0.4.1-alpha.1 起一次审一条回复里的全部调用，用 verdict 工具作答，序号从会话开头连着数；这里每条回复只有一个调用
          if (declared(request).join() === 'verdict') {
            reviews++
            return { tool: 'verdict', input: { verdicts: [{ index: reviews, risk: 'low', userApproval: 'direct', outcome: 'allow' }] } }
          }
          return mode.reply(request)
        } }
        const result = await run(auto ? 'auto' : 'default', { async onStart(id) {
          if (auto) permissions.set(agents.get(id as SessionId)!.session, 'auto')
        } })
        assert.equal(result.outcome, 'submitted')
        assert.deepEqual(executed.sort(), names)
        assert.equal(reviews, auto ? names.length : 0)
        const log = await query.readSession(result.sessionId)
        assert.ok(!log.events.some(e => e.type === 'approval/asked'))
      })
    }

    await check('工具执行途中停止，结束并释放会话', async () => {
      script('dream_read_memory', 'dream_submit')
      const input = options('stop-tool')
      const result = ended(await host.run({ ...input, tools: input.tools.map(t => t.name !== 'dream_read_memory' ? t : {
        ...t, async execute() {
          agents.get('plastic-dream-standard-stop-tool-1' as SessionId)!.cancel({ kind: 'user' })
          return '已停止'
        },
      }) }))
      assert.equal(result.outcome, 'user')
      assert.equal(requests.length, 1)
    })
  }

  if (preset === 'ptc') {
    await check('重启后只打开旧调查不发请求，工具为空', async () => {
      script()
      const opened = await resume('plastic-dream-standard-literal-1')
      try {
        await opened.agent.whenIdle()
        assert.deepEqual(visible(opened.agent), [])
        assert.equal(requests.length, 0)
      } finally { await opened.dispose() }
    })
    return
  }

  await check('立即运行直接纠错和补缺，重要矛盾待确认，释放后卡片仍能取报告', async () => {
    const plan = await seedPlan(ctx, join(root, 'manual'))
    const result = await plan.run()
    const { sessions } = result.report.investigation!
    assert.deepEqual(sessions.map(s => s.state), ['executed'])
    const [session] = sessions
    assert.equal(await unread(session.sessionId), true)
    assert.deepEqual(result.legacy, [])
    assert.deepEqual(result.contents, expected)
    const entry = await plan.ledger.getIncludingSettled(result.report.entryId)
    assert.deepEqual(entry!.changes!.map(c => c.memoryId).sort(), [plan.ids[0], plan.ids[4]].sort())
    assert.equal(await plan.ledger.get(plan.pairs[0]), undefined)
    const pending = await plan.ledger.get(plan.pairs[1])
    assert.equal(pending?.kind, 'important-pending')
    assert.equal(pending.dreamsHold?.proposal?.ops.length, 1)
    assert.deepEqual(result.report.results.map(r => r.older), [plan.ids[0]])
    assert.deepEqual(result.report.changes.map(c => c.memoryId), [plan.ids[4]])
    assert.equal(agents.get(session.sessionId as SessionId), undefined)
    const before = fixture.requests.length
    const opened = await resume(session.sessionId)
    try {
      assert.deepEqual(visible(opened.agent), [])
      const card = await plan.command('dreams-report', { scope: { kind: 'all' } }, opened.agent)
      assert.equal(card.dreamsReport?.status, 'ready')
      assert.deepEqual(card.dreamsReport.runs.find(r => r.entryId === result.report.entryId), result.report)
    } finally { await opened.dispose() }
    assert.equal(fixture.requests.length, before)
  })

  await check('缺少工具根时立即运行仍下钻和核实矛盾，报告没有调查', async () => {
    const plan = await seedPlan(ctx, join(root, 'legacy'))
    const result = await plan.run('legacy')
    assert.equal(result.report.investigation, undefined)
    assert.deepEqual(result.legacy, ['挑缺口', '补缺口', '核实', '核实'])
    assert.deepEqual(result.contents, expected)
    assert.equal((await plan.ledger.get(plan.pairs[1]))?.kind, 'important-pending')
  })

  await check('读完出处后用户停止，未封存不写，下次立即运行另开会话', async () => {
    const plan = await seedPlan(ctx, join(root, 'stop'))
    const stopped = await plan.run('stop')
    const [first] = stopped.report.investigation!.sessions
    assert.equal(stopped.report.investigation!.sessions.length, 1)
    assert.equal(first.state, 'stopped')
    assert.equal(first.reason, 'user')
    assert.equal(agents.get(first.sessionId as SessionId), undefined)
    assert.deepEqual(stopped.contents, original)
    assert.deepEqual(stopped.report.changes, [])
    assert.deepEqual(stopped.report.results, [])
    assert.equal((await plan.ledger.get(plan.pairs[1]))?.dreamsHold, undefined)
    assert.deepEqual(stopped.legacy, [])
    const next = await plan.run('again')
    const [second] = next.report.investigation!.sessions
    assert.notEqual(second.sessionId, first.sessionId)
    assert.equal(second.state, 'executed')
  })
}

const original = ['星港周一发布。', '星港周三发布。', '星港简报用英文。', '星港简报用中文。', '星港缓存放内存。']
const basis = '依据：离线演示不能访问远程缓存。'
const expected = [original[1], original[1], original[2], original[3], original[4] + '\n' + basis]

/** 在独立项目里保存带真实会话出处的五条记忆，两对矛盾直接按体检格式挂账。 */
export async function seedPlan(ctx: Context, workspacePath: string) {
  mkdirSync(workspacePath, { recursive: true })
  workspacePath = realpathSync(workspacePath)
  const agents = ctx.get('agents')!
  const ids: string[] = []
  const pairs: string[] = []
  const ledger = planLedger()
  const save = ctx.tools.get('memory_save') as unknown as { execute(input: object, exec: object): Promise<{ record: { id: string } }> }
  for (const [i, content] of original.entries()) {
    const handle = await agents.create({ sessionId: randomUUID() as SessionId, meta: { cwd: workspacePath } })
    try {
      const { agent } = handle
      const text = i === 4 ? content + basis : (i % 2 ? '更正之前的记录，以这条为准。' : '') + content
      agent.session.append('turn/start', { turn: 1 })
      agent.session.append('user/message', createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }), { surfaceOp: 'append' })
      const result = await save.execute({
        action: 'create', scope: 'workspace', force: true, name: content.slice(0, -1), summary: content, content, tags: [],
        type: i < 2 ? 'knowledge' : i < 4 ? 'preference' : 'decision', sourceMode: i === 4 ? 'agent-inferred' : 'user-explicit',
        factTime: i % 2 ? '2025-06-01' : '2025-01-01',
      }, { agent, signal: new AbortController().signal })
      assert.ok(result.record, JSON.stringify(result))
      ids.push(result.record.id)
      agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    } finally { await handle.dispose() }
    if (i % 2) {
      const { entry } = await ledger.upsert({
        memoryIds: ids.slice(-2), workspaces: [workspacePath, workspacePath], summary: i === 1 ? '发布日期不同' : '简报语言不同',
      }, Date.now())
      pairs.push(entry.id)
    }
  }
  return manualPlan(ctx, workspacePath, ids, pairs)
}

function planLedger() {
  const sidecar = new SidecarStore({ root: join(process.env.DSH_HOME!, 'memories'), schemas: {
    snapshots: memorySnapshotSchema, pending: pendingDecisionSchema, scanCache: scanCacheSchema, adviceIgnores: adviceIgnoreSchema,
  } })
  return new PendingDecisionsStore(sidecar.pending)
}

/** 从宿主命令读回报告和正文，按本次运行的条目编号定位，避免读到上一场。 */
export function manualPlan(ctx: Context, workspacePath: string, ids: string[], pairs: string[]) {
  const scope = { kind: 'workspace', workspacePath }
  const commands = ctx.get('commands') as {
    execute(agent: Agent, line: string, attachments: [], signal: AbortSignal): Promise<{ result: { text: string } }>
  }
  async function command(name: string, args: object, agent?: Agent) {
    const handle = agent ? undefined : await ctx.get('agents')!.create({ sessionId: randomUUID() as SessionId, meta: { cwd: workspacePath } })
    try {
      const response = await commands.execute(agent ?? handle!.agent, '/memory ' + name + ' ' + JSON.stringify(args), [], new AbortController().signal)
      const r = memoryCommandResultSchema.parse(JSON.parse(response.result.text))
      assert.ok(r.ok, JSON.stringify(r))
      return r
    } finally { await handle?.dispose() }
  }
  async function report(entryId: string) {
    const { dreamsReport } = await command('dreams-report', { scope: { kind: 'all' } })
    assert.equal(dreamsReport?.status, 'ready')
    const run = dreamsReport.runs.find(r => r.entryId === entryId)
    assert.ok(run, JSON.stringify(dreamsReport))
    return run
  }
  async function runNow(legacy: boolean) {
    // 插件持有自己的宿主作用域。仅在这次命令执行期间遮住作用域共用的接口。
    const proto = Object.getPrototypeOf(ctx.tools)
    const setRoot = proto.setRoot
    if (legacy) proto.setRoot = undefined
    try {
      return await command('run-dreams', { scope })
    } finally {
      if (legacy) proto.setRoot = setRoot
    }
  }
  async function run(mode: 'legacy' | 'stop' | 'again' | 'normal' = 'normal') {
    const legacy: string[] = []
    let active: Agent | undefined
    const off = ctx.on('agent/created', ({ agent }): undefined => {
      if (agent.id.startsWith('plastic-dream-')) active = agent
    }, { global: true })
    // 停止后下次收到的线索可能不同，只提交核对结论，不重复引用上一场的编号。
    httpFixture!.mode = mode === 'again' ? {
      kind: 'dream', reply: r => declared(r).includes('dream_submit') ? { tool: 'dream_submit', input: submit } : emptySteps,
    } : planReplies(legacy, () => {
      if (mode === 'stop') active!.cancel({ kind: 'user' })
    })
    try {
      const r = await runNow(mode === 'legacy')
      assert.ok(r.dreams?.runId, JSON.stringify(r))
      const row = await report(r.dreams.runId)
      const contents = []
      for (const memoryId of ids) {
        const { detail } = await command('memory-detail', { memoryId, layer: scope })
        assert.equal(detail?.status, 'active')
        contents.push(detail.memory.content)
      }
      return { report: row, contents, legacy }
    } finally {
      off()
    }
  }
  return { run, runNow, command, ledger: planLedger(), ids, pairs }
}

const emptySteps = JSON.stringify({ operations: [], merges: [], findings: [] })

function planReplies(legacy: string[], beforeSubmit: () => void) {
  let step = 0
  return { kind: 'dream' as const, reply(request: DreamRequest) {
    const text = (request.messages as { content: { text?: string }[] }[])[0].content.map(b => b.text).join('')
    if (declared(request).includes('dream_submit')) {
      const callId = 'read_' + ++step
      if (step <= 4) return { tool: 'dream_read_source', input: { memory: 'm' + step }, callId }
      if (step === 5) return { tool: 'dream_read_memory', input: { memory: 'm5' }, callId }
      if (step === 6) return { tool: 'dream_read_source', input: { memory: 'm5' }, callId }
      beforeSubmit()
      const items = [1, 2].map(i => ({
        action: 'correct', finding: 'f' + i, newer: 'm' + i * 2, change: 'correct', subject: '星港',
        dimension: i === 1 ? '发布日期' : '简报语言', draft: { content: original[i * 2 - 1] },
        evidence: ['e' + i * 2], reason: '用户明确更正了旧说法',
      }))
      return { tool: 'dream_submit', callId, input: { outcome: 'changes', note: '核实了两处更正和缓存依据', items: [
        ...items, { action: 'refine', memory: 'm5', add: basis, evidence: ['e5'], source: 'stated', reason: '原话说明了原因' },
      ] } }
    }
    if (text.startsWith('候选记忆')) {
      legacy.push('挑缺口')
      const [{ id }] = JSON.parse(text.split('\n')[1])
      return JSON.stringify({ requests: [{ id, gap: 'missing-basis', anchor: 1, purpose: 'fill-gap' }] })
    }
    if (text.startsWith('记忆\n')) {
      legacy.push('补缺口')
      return JSON.stringify({ result: 'refine', add: basis, evidence: [1] })
    }
    if (text.startsWith('发现种类')) {
      legacy.push('核实')
      const [a, b] = JSON.parse(text.split('\n')[1])
      return JSON.stringify({ ids: [a.id, b.id], subject: '星港', dimension: a.name.includes('发布') ? '发布日期' : '简报语言',
        compatible: false, newer: b.id, change: 'correct', uncertain: false, evidence: [2], reason: '用户明确更正了旧说法', draft: { content: b.content } })
    }
    return emptySteps
  } }
}
