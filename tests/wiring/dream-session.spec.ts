import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DreamAgentInput } from '../../src/capabilities/dream-agent.ts'
import { apply } from '../../src/hosts/dsh/apply.ts'
import type { DreamSessionRetention } from '../../src/retention.ts'
import { createDreamAgentHost, installDreamSessionIsolation, isDreamSession } from '../../src/hosts/dsh/dream-session.ts'

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dream-session-')) })
afterEach(async () => {
  vi.useRealTimers()
  await rm(dir, { recursive: true, force: true })
})

const input = (): DreamAgentInput => ({
  runId: 'spring', batch: 1, projectName: '文档', prompt: '核对资料', system: '你负责整理记忆。',
  model: { provider: 'local', model: 'small', reasoningEffort: 'low' }, timeoutMs: 900_000,
  tools: [{ name: 'read', description: '读取资料', parameters: { type: 'object' }, execute: async () => '资料' }],
  signal: new AbortController().signal, onStart: vi.fn(), onRequest: vi.fn(), guard: () => undefined,
  shouldStop: () => false, submitted: () => false, reminder: () => undefined,
})

function fixture(retention: { mode: DreamSessionRetention; kept: number } = { mode: 'recent', kept: 5 }) {
  const order: string[] = []
  const workspace = {
    id: 'work', title: '工作区', sessionIds: [] as string[], setTitle: vi.fn(),
    attachSession: vi.fn(async (id: string) => { workspace.sessionIds.push(id) }),
    detachSession: vi.fn(async () => { order.push('解除挂载') }),
  }
  const tools = {
    register: vi.fn(), setRoot: vi.fn(), guard: vi.fn(),
    getAll: vi.fn(() => [{ name: 'read' }]),
  }
  const listeners = new Map<string, (...args: any[]) => any>()
  const on = (name: string, fn: () => void) => {
    listeners.set(name, fn)
    return () => { listeners.delete(name) }
  }
  const systemPrompt = { section: vi.fn(), suppressRuntimeContext: vi.fn(), getSectionOrder: () => 100 }
  const agent = {
    id: 'plastic-dream-spring-1', session: {}, ctx: { tools, systemPrompt, on },
    followup: vi.fn(), whenIdle: vi.fn(async () => {}), cancel: vi.fn(),
  }
  const dispose = vi.fn(async () => { order.push('释放') })
  const services = {
    agents: {
      create: vi.fn(async ({ setup }) => { await setup(agent.ctx, agent); return { agent, dispose } }),
      list: () => [agent], get: vi.fn(),
    },
    workspaceRegistry: {
      create: vi.fn(async () => workspace), findByMainDirectory: async () => [workspace], insertBefore: vi.fn(),
      environments: { mainDirectory: vi.fn() }, archiveSession: vi.fn(async (_id: string) => {}), archivedSessionIds: [] as string[],
      resolveBySession: (id: string) => workspace.sessionIds.includes(id) ? workspace : undefined,
    },
    sessionTitle: { rename: vi.fn() }, tools,
    sessionQuery: { filterSessions: vi.fn(async () => [] as { header: { id: string; createdAt: number } }[]), readSession: async (_id: string) => ({ events: [] as object[] }) },
  }
  const log = { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
  let unload: () => void
  const ctx = {
    logger: log, on, tools, agents: services.agents, get: (key: keyof typeof services) => services[key],
    inject: (_deps: string[], fn: (child: unknown) => () => void) => { unload = fn(ctx) },
    effect: (fn: () => unknown) => fn(),
  } as unknown as Context
  const host = createDreamAgentHost(ctx, dir, log, () => retention)
  const end = (turn: number, reason: object) => listeners.get('session/event')!(agent.session, { type: 'turn/end', data: { turn, reason } })
  return { host, ctx, services, agent, end, unload: () => unload(), dispose, order, tools, workspace, listeners, log }
}

it('只认会话编号开头的完整梦境前缀', () => {
  expect(['plastic-dream-s-1', 'x-plastic-dream-s-1', 'plastic-dream'].map(isDreamSession)).toEqual([true, false, false])
})

describe('按宿主能力选路', () => {
  it.each([
    'agents.create', 'workspaceRegistry.create', 'workspaceRegistry.findByMainDirectory',
    'workspaceRegistry.archiveSession', 'workspaceRegistry.environments.mainDirectory', 'sessionTitle.rename',
    'tools.setRoot', 'tools.guard', 'tools.register', 'tools.getAll',
  ])('缺少 %s 时不可用，也不建会话', async key => {
    const { host, services } = fixture()
    expect(host.isAvailable()).toBe(true)
    const parts = key.split('.')
    const member = parts.pop()!
    const owner = parts.reduce<Record<string, unknown>>((obj, k) => obj[k] as Record<string, unknown>, services)
    delete owner[member]
    expect(host.isAvailable()).toBe(false)
    expect(await host.run(input())).toMatchObject({ kind: 'not-started' })
    if (services.agents.create) expect(services.agents.create).not.toHaveBeenCalled()
  })
  it('没有恢复归档和已读服务仍可用', () => {
    expect(fixture().host.isAvailable()).toBe(true)
  })
})

it('重载时给已打开的梦境会话补空根和拒绝规则，同一实例只装一次', () => {
  const { ctx, agent, tools, listeners } = fixture()
  installDreamSessionIsolation(ctx)
  expect(tools.setRoot).toHaveBeenCalledOnce()
  listeners.get('agent/created')!({ agent })
  listeners.get('agent/created')!({ agent: { ...agent, id: 'ordinary' } })
  expect(tools.setRoot).toHaveBeenCalledOnce()
  const root = tools.setRoot.mock.calls[0]![0]
  root.include({ get: () => ({}), getAll: () => [{ name: 'read' }] })
  expect(root.getAll()).toEqual([])
  expect(root.get('read')).toBeUndefined()
  expect(tools.guard.mock.calls[0]![0]({ name: 'read' })).toBeTruthy()
})

it.each(['创建', '核对', '挂载', '命名'])('%s失败时不发消息，已挂的先解除，已建的再释放', async stage => {
  const { host, services, workspace, agent, tools, order, log } = fixture()
  const error = new Error(stage)
  const fail = () => { throw error }
  if (stage === '创建') services.agents.create.mockImplementation(fail)
  if (stage === '核对') tools.getAll.mockReturnValue([{ name: 'other' }])
  if (stage === '挂载') workspace.attachSession.mockImplementation(async id => { workspace.sessionIds.push(id); fail() })
  if (stage === '命名') services.sessionTitle.rename.mockImplementation(fail)
  expect(await host.run(input())).toMatchObject({ kind: 'not-started', reason: stage === '核对' ? 'tool-mismatch' : 'session-setup' })
  if (stage !== '核对') expect(log.warn).toHaveBeenCalledWith(expect.any(String), error)
  expect(order).toEqual(stage === '创建' ? [] : stage === '核对' ? ['释放'] : ['解除挂载', '释放'])
  expect(agent.followup).not.toHaveBeenCalled()
})

it('挂载后记账失败沿原错误路径抛出，解除挂载再释放', async () => {
  const { host, agent, order } = fixture()
  await expect(host.run({ ...input(), onStart: async () => { throw new Error('记账失败') } })).rejects.toThrow('记账失败')
  expect(order).toEqual(['解除挂载', '释放'])
  expect(agent.followup).not.toHaveBeenCalled()
})

it.each(['时长', '让路'])('%s中断在途请求，等空闲才释放', async cause => {
  vi.useFakeTimers()
  const { host, agent, dispose } = fixture()
  const controller = new AbortController()
  const options = { ...input(), signal: controller.signal }
  agent.whenIdle.mockImplementation(async () => {
    if (cause === '时长') vi.advanceTimersByTime(options.timeoutMs)
    else controller.abort()
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'hook', reason: expect.any(String) })
    expect(dispose).not.toHaveBeenCalled()
  })
  expect(await host.run(options)).toMatchObject({ kind: 'ended', outcome: cause === '时长' ? 'limit' : 'cancelled' })
  expect(dispose).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

it('每次结束都通知，含缓存的用量照实给，越线后等到下一步才取消', async () => {
  const { host, listeners, agent } = fixture()
  const onRequest = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce('pre-step')
  agent.whenIdle.mockImplementation(async () => {
    const finish = listeners.get('agent/request-finish')!
    await finish({ reason: { kind: 'stop' } }, vi.fn())
    await finish({ usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 7, cacheWriteTokens: 1 }, reason: { kind: 'stop' } }, vi.fn())
    expect(onRequest.mock.calls).toEqual([[0], [13]])
    expect(agent.cancel).not.toHaveBeenCalled()
    const next = vi.fn()
    await listeners.get('agent/pre-step')!({}, next)
    expect(next).not.toHaveBeenCalled()
    expect(agent.cancel).toHaveBeenCalledOnce()
  })
  expect(await host.run({ ...input(), onRequest })).toMatchObject({ kind: 'ended', outcome: 'limit' })
})

it('归档失败记日志，仍会继续处理后面的旧会话', async () => {
  const { services, workspace, log, host } = fixture()
  const rows = Array.from({ length: 7 }, (_, i) => ({ header: { id: 'plastic-dream-old-' + i, createdAt: i } }))
  workspace.sessionIds.push(...rows.map(row => row.header.id))
  services.sessionQuery.filterSessions.mockResolvedValue(rows)
  services.workspaceRegistry.archiveSession.mockRejectedValueOnce(new Error('归档失败'))
  await host.run(input())
  expect(log.warn).toHaveBeenCalledOnce()
  expect(services.workspaceRegistry.archiveSession.mock.calls).toEqual([['plastic-dream-old-1'], ['plastic-dream-old-0']])
})

it('归档清单读取失败只记日志，不改变已结束的结果', async () => {
  const { services, workspace, log, host } = fixture()
  workspace.sessionIds.push(...Array.from({ length: 10 }, (_, i) => 'plastic-dream-old-' + i))
  services.sessionQuery.filterSessions.mockRejectedValueOnce(new Error('清单不可读'))
  expect(await host.run(input())).toMatchObject({ kind: 'ended' })
  expect(log.warn).toHaveBeenCalledOnce()
})

it.each([
  { name: '默认留最近五场', retention: { mode: 'recent', kept: 5 }, archived: [2, 1, 0] },
  { name: '按填的数留', retention: { mode: 'recent', kept: 2 }, archived: [5, 4, 3, 2, 1, 0] },
  { name: '跑完就归档，含刚跑完的这一场', retention: { mode: 'archive', kept: 5 }, archived: [7, 6, 5, 4, 3, 2, 1, 0] },
  { name: '全部保留', retention: { mode: 'all', kept: 5 }, archived: [] },
] as const)('会话保留：$name', async ({ retention, archived }) => {
  const { services, workspace, host } = fixture(retention)
  const old = Array.from({ length: 7 }, (_, i) => 'plastic-dream-old-' + i)
  workspace.sessionIds.push(...old)
  const ids = [...old, 'plastic-dream-spring-1']
  services.sessionQuery.filterSessions.mockResolvedValue(ids.map((id, i) => ({ header: { id, createdAt: i } })))
  await host.run(input())
  expect(services.workspaceRegistry.archiveSession.mock.calls.map(([id]) => ids.indexOf(id))).toEqual(archived)
})

it('跑完就归档时，用户说过话的会话留着', async () => {
  const { services, workspace, host } = fixture({ mode: 'archive', kept: 5 })
  workspace.sessionIds.push('plastic-dream-old-0')
  services.sessionQuery.filterSessions.mockResolvedValue(['plastic-dream-old-0', 'plastic-dream-spring-1'].map((id, i) => ({ header: { id, createdAt: i } })))
  services.sessionQuery.readSession = async (id: string) => ({ events: id === 'plastic-dream-old-0' ? [{ type: 'user/message', data: { source: { kind: 'user' } } }] : [] })
  await host.run(input())
  expect(services.workspaceRegistry.archiveSession.mock.calls).toEqual([['plastic-dream-spring-1']])
})

it('会话保留在归档那一刻才读：跑的时候改了，这一场就按新的来', async () => {
  const retention: { mode: DreamSessionRetention; kept: number } = { mode: 'all', kept: 5 }
  const { services, host, agent } = fixture(retention)
  services.sessionQuery.filterSessions.mockResolvedValue([{ header: { id: agent.id, createdAt: 0 } }])
  agent.whenIdle.mockImplementation(async () => { retention.mode = 'archive' })
  await host.run(input())
  expect(services.workspaceRegistry.archiveSession.mock.calls).toEqual([[agent.id]])
})

it('新建工作区才移到末尾、校正标题，创建时只带给定的模型选项', async () => {
  const { services, workspace, host } = fixture()
  services.workspaceRegistry.findByMainDirectory = async () => []
  await host.run(input())
  expect(services.workspaceRegistry.insertBefore).toHaveBeenCalledWith(workspace.id)
  expect(workspace.setTitle).toHaveBeenCalledWith('记忆梦境 · Brewing Dreams')
  expect(services.agents.create.mock.calls[0]![0]).toEqual({
    sessionId: 'plastic-dream-spring-1', meta: { cwd: join(dir, 'dreams-workspace') },
    agentOptions: input().model, setup: expect.any(Function),
  })
})

it('自然结束没交只追问一次，第二轮结束再释放', async () => {
  const { host, agent, dispose } = fixture()
  const reminder = vi.fn(() => '请提交计划')
  expect(await host.run({ ...input(), reminder })).toMatchObject({ kind: 'ended', outcome: 'unsubmitted' })
  expect(reminder).toHaveBeenCalledOnce()
  expect(agent.followup).toHaveBeenCalledTimes(2)
  expect(agent.whenIdle).toHaveBeenCalledTimes(2)
  expect(agent.whenIdle).toHaveBeenCalledBefore(dispose)
})

it('同一步要重发时，越线的响应交回宿主执行工具', async () => {
  const { host, agent, listeners } = fixture()
  agent.whenIdle.mockImplementation(async () => {
    const retry = vi.fn(() => ({ kind: 'retry' }))
    expect(await listeners.get('agent/request-finish')!({ reason: { kind: 'stop' } }, retry)).toBeUndefined()
    expect(retry).not.toHaveBeenCalled()
    expect(agent.cancel).not.toHaveBeenCalled()
  })
  expect(await host.run({ ...input(), onRequest: () => 'pre-step' })).toMatchObject({ kind: 'ended', outcome: 'limit' })
})

it('只放行本场工具，后来在同层加的工具按名字和清单都取不到', async () => {
  const { host, tools, agent } = fixture()
  const guard = vi.fn(() => '读取已停，请整理后提交')
  agent.whenIdle.mockImplementation(async () => {
    const root = tools.setRoot.mock.calls[0]![0]
    const registered = tools.register.mock.calls[0]![0]
    expect(registered.isConcurrencySafe).toBeUndefined()
    const all = [registered]
    root.include({ get: (name: string) => all.find(t => t.name === name), getAll: () => all })
    all.push({ name: 'other' })
    expect(root.getAll()).toEqual([registered])
    expect(root.get('read')).toBe(registered)
    expect(root.get('other')).toBeUndefined()
    const check = tools.guard.mock.calls[0]![0]
    expect(check({ name: 'other' })).toBeTruthy()
    expect(guard).not.toHaveBeenCalled()
    expect(check({ name: 'read' })).toBe('读取已停，请整理后提交')
  })
  await host.run({ ...input(), guard })
})

it('卸载再加载时先撤掉旧根，同一场已打开的会话可以再装空根', () => {
  const { ctx, tools, agent, unload } = fixture()
  let installed = false
  tools.setRoot.mockImplementation(() => {
    if (installed) throw new Error('同一作用域只能有一个根')
    installed = true
    return () => { installed = false }
  })
  const removeGuard = vi.fn()
  const removeSection = vi.fn()
  tools.guard.mockReturnValue(removeGuard)
  agent.ctx.systemPrompt.section.mockReturnValue(removeSection)
  installDreamSessionIsolation(ctx)
  expect(installed).toBe(true)
  unload()
  expect(installed).toBe(false)
  expect(removeGuard).toHaveBeenCalledOnce()
  expect(removeSection).toHaveBeenCalledOnce()
  installDreamSessionIsolation(ctx)
  expect(installed).toBe(true)
  expect(tools.setRoot).toHaveBeenCalledTimes(2)
})

it('请求失败后用量已到上限，不进宿主的重试等待，仍保留模型错误分类', async () => {
  const { host, agent, listeners } = fixture()
  const retry = vi.fn(async () => ({ kind: 'retry' }))
  agent.whenIdle.mockImplementation(async () => {
    const reason = { kind: 'error', failure: { code: 'NETWORK', message: '连接中断' } }
    await listeners.get('agent/request-finish')!({ reason }, retry)
  })
  expect(await host.run({ ...input(), onRequest: () => 'pre-step' })).toMatchObject({
    kind: 'ended', outcome: { kind: 'model-error', hostCode: 'NETWORK', message: '连接中断' },
  })
  expect(retry).not.toHaveBeenCalled()
})

it('开始定位记忆目录之前，已打开和新恢复的梦境会话都受到限制', async () => {
  const { ctx, tools, listeners } = fixture()
  const locating = new Error('开始定位目录')
  const config = { get memoryRoot(): string { throw locating } }
  await expect(apply(ctx, config as Parameters<typeof apply>[1])).rejects.toBe(locating)
  expect(tools.setRoot).toHaveBeenCalledOnce()
  expect(listeners.has('agent/created')).toBe(true)
})

it('创建会话期间收到让路信号，直接释放，不挂载、不记账、不发消息', async () => {
  const { host, services, agent, workspace, dispose } = fixture()
  const controller = new AbortController()
  const options = { ...input(), signal: controller.signal }
  services.agents.create.mockImplementation(async ({ setup }) => {
    await setup(agent.ctx, agent)
    controller.abort()
    return { agent, dispose }
  })
  expect(await host.run(options)).toEqual({ kind: 'not-started', reason: 'cancelled' })
  expect(workspace.attachSession).not.toHaveBeenCalled()
  expect(options.onStart).not.toHaveBeenCalled()
  expect(agent.followup).not.toHaveBeenCalled()
  expect(dispose).toHaveBeenCalledOnce()
})

it.each(['用户停止', '模型出错'])('计划封存后第二轮追问遇到%s，仍返回已提交', async cause => {
  const { host, agent, listeners, end } = fixture()
  let sealed = false
  agent.whenIdle.mockImplementation(async () => {
    sealed = true
    end(1, { kind: 'completed' })
    if (cause === '用户停止') end(2, { kind: 'aborted', reason: { kind: 'user' } })
    else {
      const failure = { code: 'NETWORK', message: '连接中断' }
      await listeners.get('agent/request-finish')!({ reason: { kind: 'error', failure } }, vi.fn())
      end(2, { kind: 'error', error: failure })
    }
  })
  expect(await host.run({ ...input(), submitted: () => sealed })).toMatchObject({ kind: 'ended', outcome: 'submitted' })
})

it('计划封存后收到让路信号，仍按让路结束', async () => {
  const { host, agent, end } = fixture()
  const controller = new AbortController()
  agent.whenIdle.mockImplementation(async () => {
    end(1, { kind: 'completed' })
    controller.abort()
  })
  expect(await host.run({ ...input(), submitted: () => true, signal: controller.signal })).toMatchObject({ kind: 'ended', outcome: 'cancelled' })
})

it('发请求前提供方已移除，从轮次结束事件保留错误分类，不追问', async () => {
  const { host, agent, end } = fixture()
  const options = { ...input(), reminder: vi.fn(() => '请提交计划') }
  const error = { code: 'NO_ADAPTER', message: '提供方已移除' }
  agent.whenIdle.mockImplementation(async () => { end(1, { kind: 'error', error }) })
  expect(await host.run(options)).toMatchObject({
    kind: 'ended', outcome: { kind: 'model-error', hostCode: error.code, message: error.message },
  })
  expect(options.onRequest).not.toHaveBeenCalled()
  expect(options.reminder).not.toHaveBeenCalled()
  expect(agent.followup).toHaveBeenCalledOnce()
})

it('报告写完时会话已删除，标已读失败只记日志', async () => {
  const { host, agent, end, services, log } = fixture()
  const error = new Error('会话已删除')
  const mark = vi.fn().mockRejectedValue(error)
  Object.assign(services, { sessionStatus: { mark } })
  agent.whenIdle.mockImplementation(async () => { end(1, { kind: 'completed' }) })
  const result = await host.run({ ...input(), submitted: () => true })
  if (result.kind !== 'ended') throw new Error(result.reason)
  await expect(result.acknowledge(false)).resolves.toBeUndefined()
  expect(mark).toHaveBeenCalledWith(agent.id, { type: 'acknowledge', throughTurn: 1 })
  expect(log.warn).toHaveBeenCalledWith(expect.any(String), error)
})

it.each(['下一步', '自然结束'])('第三次退回后遇到%s，保留工具返回，不再发请求或追问', async stage => {
  const { host, agent, listeners } = fixture()
  const reminder = vi.fn(() => '请提交计划')
  let rejected = false
  agent.whenIdle.mockImplementation(async () => {
    await listeners.get('agent/request-finish')!({ reason: { kind: 'stop' } }, vi.fn())
    rejected = true
    expect(agent.cancel).not.toHaveBeenCalled()
    if (stage === '下一步') {
      const next = vi.fn()
      expect(await listeners.get('agent/pre-step')!({}, next)).toEqual({ kind: 'reject' })
      expect(next).not.toHaveBeenCalled()
      expect(agent.cancel).toHaveBeenCalledOnce()
    }
  })
  expect(await host.run({ ...input(), shouldStop: () => rejected, reminder })).toMatchObject({ kind: 'ended', outcome: 'limit' })
  expect(reminder).not.toHaveBeenCalled()
  expect(agent.followup).toHaveBeenCalledOnce()
})

it('报告按工作区登记查归档，只有活动会话和持久化记录都不存在才写已删除', async () => {
  const { host, services, workspace, agent } = fixture()
  const status = host.investigationSessionStatus
  const stat = vi.fn().mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('读取失败')).mockResolvedValue(undefined)
  workspace.sessionIds.push(agent.id)
  expect(await status(agent.id)).toEqual({})
  services.workspaceRegistry.archivedSessionIds.push(agent.id)
  expect(await status(agent.id)).toEqual({ isArchived: true })
  services.workspaceRegistry.archivedSessionIds.pop()
  workspace.sessionIds.pop()
  expect(await status(agent.id)).toEqual({})
  Object.assign(services, { sessions: { get: vi.fn().mockReturnValueOnce(agent.session) }, sessionPersistence: { stat } })
  expect(await status(agent.id)).toEqual({})
  expect(stat).not.toHaveBeenCalled()
  expect(await status(agent.id)).toEqual({})
  expect(await status(agent.id)).toEqual({})
  expect(await status(agent.id)).toEqual({ isGone: true })
  expect(stat).toHaveBeenCalledWith(agent.id)
  expect(services.sessionQuery.filterSessions).not.toHaveBeenCalled()
})

it('调查期间恢复同编号会话，只有发起调查的实例能用本场工具', async () => {
  const { ctx, host, agent, services, listeners, tools } = fixture()
  services.agents.list = () => []
  installDreamSessionIsolation(ctx)
  agent.whenIdle.mockImplementation(async () => {
    const created = listeners.get('agent/created')!
    created({ agent })
    expect(tools.setRoot).toHaveBeenCalledOnce()
    const restored = fixture()
    created({ agent: restored.agent })
    expect(restored.tools.setRoot.mock.calls[0]![0].get('read')).toBeUndefined()
    expect(restored.tools.guard.mock.calls[0]![0]({ name: 'read' })).toBeTruthy()
    expect(tools.guard.mock.calls[0]![0]({ name: 'read' })).toBeUndefined()
  })
  await host.run(input())
})

it('封存后用户追问，工具仍被拒绝，到时取消追问并保留提交', async () => {
  vi.useFakeTimers()
  const { host, tools, agent, end } = fixture()
  let sealed = false
  const options = { ...input(), submitted: () => sealed, guard: () => sealed ? '已提交' : undefined }
  agent.whenIdle.mockImplementation(async () => {
    sealed = true
    end(1, { kind: 'completed' })
    expect(tools.guard.mock.calls[0]![0]({ name: 'read' })).toBe('已提交')
    vi.advanceTimersByTime(options.timeoutMs)
    expect(agent.cancel).toHaveBeenCalledWith({ kind: 'hook', reason: '调查时间已到' })
    end(2, { kind: 'aborted', reason: { kind: 'hook' } })
  })
  expect(await host.run(options)).toMatchObject({ kind: 'ended', outcome: 'submitted' })
})
