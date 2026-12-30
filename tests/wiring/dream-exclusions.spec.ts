import { mkdir, readdir, readFile, realpath, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../../src/index.ts'
import { ActivityBoard, isIdle } from '../../src/governance/session-activity.ts'
import { createCordisHostSession } from '../../src/hosts/dsh/cordis-host-session.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { createDreamAgentHost } from '../../src/hosts/dsh/dream-session.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { DREAM_NOTICE_KIND, lastVisibleSnapshot, SNAPSHOT_SOURCE_KIND } from '../../src/snapshot-message.ts'
import { DialogueCallCap } from '../../src/tools/dialogue-call-cap.ts'
import { countUnreviewed } from '../../src/tools/dreams-review.ts'
import { attributionBy } from '../helpers/attribution.ts'
import { hostSession } from '../helpers/host-session.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, sidecarAt, startupViewsWritten } from '../helpers/plugin-host.ts'
import { dialogueTimer, setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { dream, dropWorld, enableReview, newWorld, quiet, reviewDeps, S1, W } from '../helpers/session-review-world.ts'
import { FakeSessionSearch } from '../helpers/session-search-host.ts'
import { eventReadText, okResult } from '../helpers/session-tools.ts'
import { fakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 实现照原样跑，只记下 apply 交给它的会话保留
const handed = vi.hoisted(() => [] as (() => object)[])
vi.mock('../../src/hosts/dsh/dream-session.ts', async (original) => {
  const real = await original<typeof import('../../src/hosts/dsh/dream-session.ts')>()
  const createDreamAgentHost: typeof real.createDreamAgentHost = (...args) => {
    handed.push(args[3])
    return real.createDreamAgentHost(...args)
  }
  return { ...real, createDreamAgentHost }
})

registerPluginCleanup()
afterEach(() => { vi.restoreAllMocks() })

const DREAM = 'plastic-dream-spring-1'
const agentOf = (id: string, cwd?: string) => ({ id, session: hostSession(id, cwd === undefined ? {} : { cwd }), status: 'running' })

it('会话清单在认项目之前就排除梦境，保留同目录里用户新开的对话', async () => {
  const cwd = '/work/dreams-workspace'
  const query = { listSessions: async () => [DREAM, 'user-' + DREAM].map(id => ({ header: { id, cwd }, live: true })) }
  const host = createCordisHostSession({ lookup: () => query, logger: quiet, attribution: attributionBy() })
  expect(await host.listSessions()).toMatchObject([{ id: 'user-' + DREAM, cwd, isLive: true }])
})

it('同一目录里只收录普通会话的原话，交给宿主检索的清单也只含普通会话', async () => {
  const time = 1_700_000_000_000
  const reads: string[] = []
  const sessionSearch = new FakeSessionSearch()
  sessionSearch.enabled = false
  // 不触发后台收录，检索只追活跃会话；自建索引没建完时才查宿主
  const { timer } = dialogueTimer()
  const t = await setup({}, {
    timer,
    sessionSearch,
    sessionQuery: {
      listSessions: async () => [DREAM, 'sess-a', 'sess-hot'].map(id => ({ header: { id, cwd: t.session.header.cwd }, live: true })),
      readSession: async (id: string) => {
        reads.push(id)
        return {
          session: { id, cwd: t.session.header.cwd }, inheritedEventCount: 0,
          events: [{ type: 'turn/start', seq: 0, time }, messageFrom('user', 1, '周末去海边看日出', time)],
        }
      },
    },
  })
  const search = () => t.tool('memory_search').execute({ source: 'dialogue', query: '海边' }, t.exec)
  const found = JSON.stringify(await search())
  expect(found).toContain('sess-a#1')
  expect(found).not.toContain(DREAM)
  expect(reads).not.toContain(DREAM)
  sessionSearch.enabled = true
  await search()
  expect(sessionSearch.requests[0]?.query.includeSessionIds).toEqual(['sess-a', 'sess-hot'])
})

it('梦境会话里用户的追问不计入未回看数，回看也不读这场对话', async () => {
  const w = await newWorld()
  try {
    await enableReview(w)
    const read = vi.fn(async (id: string) => {
      const { header, ...rest } = S1(id)
      return { session: header, ...rest }
    })
    const query = {
      listSessions: async () => [DREAM, 's1'].map(id => ({ header: { id, cwd: '/proj/a' } })),
      readSession: read,
    }
    w.host = createCordisHostSession({
      lookup: name => name === 'sessionQuery' ? query : { archivedSessionIds: [] },
      logger: quiet, attribution: attributionBy(),
    })
    expect(await countUnreviewed(W, await w.dreams.read(), reviewDeps(w))).toBe(2)
    read.mockClear()
    await dream(w)
    expect(w.reviewPrompts).toHaveLength(1)
    expect(read).toHaveBeenCalledWith('s1')
    expect(read).not.toHaveBeenCalledWith(DREAM)
  } finally {
    await dropWorld(w)
  }
})

it.each(['启动清单', '状态事件'])('活动表从%s收到正在运行的梦境时仍空闲，普通对话会让它转为忙碌', async source => {
  const start = vi.spyOn(ActivityBoard.prototype, 'start')
  const agent = agentOf(DREAM)
  const ctx = mockCtx({
    timer: dialogueTimer().timer,
    agents: { list: () => source === '启动清单' ? [agent] : [] },
  })
  await apply(ctx as never, new Config({ memoryRoot: await makeTmpRoot() } as never))
  const board = start.mock.contexts[0] as ActivityBoard
  const status = ctx.listeners.get('agent/status')!
  if (source === '状态事件') status({ agent, status: 'running' })
  expect(isIdle(await board.view(), { kind: 'global' }, 0, 0)).toBe(true)
  status({ agent: agentOf('user-' + DREAM), status: 'running' })
  expect(isIdle(await board.view(), { kind: 'global' }, 0, 0)).toBe(false)
})

it('梦境会话最先创建时仍写全局视图，跳过归属预热和会话头缓存', async () => {
  const memoryRoot = await makeTmpRoot()
  const ctx = mockCtx({ commands: { register: () => () => {} } })
  await apply(ctx as never, new Config({ memoryRoot } as never))
  // 预热会取目录，缓存会话头要取委派深度。只认前缀时，两项都用不上。
  const cwd = vi.fn(() => '/work/project')
  const depth = vi.fn(() => 0)
  const header = { id: DREAM, get cwd() { return cwd() }, get delegationDepth() { return depth() } }
  await startupViewsWritten(memoryRoot, () => ctx.listeners.get('session/created')!({ header }))
  expect(cwd).not.toHaveBeenCalled()
  expect(depth).not.toHaveBeenCalled()
})

it('梦境第一步保留发起消息，不组装快照和变化通知，发起消息也不参与快照比对', async () => {
  const t = await setup()
  const tools = { setRoot() {}, register() {}, guard() {}, getAll: () => [] }
  const systemPrompt = { section() {}, suppressRuntimeContext() {}, getSectionOrder: () => 100 }
  const followup = vi.fn<(message: UserMessage) => void>()
  const agent = { ...agentOf(DREAM), ctx: { tools, systemPrompt, on() {} }, followup, whenIdle: async () => {} }
  const workspace = { sessionIds: [], attachSession: async () => {} }
  const services = {
    agents: {
      async create({ setup }: { setup(ctx: object, agent: object): void }) {
        setup(agent.ctx, agent)
        return { agent, dispose: async () => {} }
      },
    },
    workspaceRegistry: {
      create: async () => workspace, findByMainDirectory: async () => [workspace], archiveSession() {},
      archivedSessionIds: [], environments: { mainDirectory() {} },
    },
    sessionTitle: { rename() {} },
  }
  const ctx = { tools, get: (name: keyof typeof services) => services[name] }
  const host = createDreamAgentHost(ctx as never, localStateDir(t.memoryRoot), quiet, () => ({ mode: 'recent', kept: 5 }))
  const result = await host.run({
    runId: 'spring', batch: 1, model: { provider: 'local', model: 'small' }, system: '整理记忆', prompt: '核对记忆',
    timeoutMs: 900_000, signal: new AbortController().signal, tools: [], guard: () => undefined,
    onStart: async () => {}, onRequest: () => undefined, submitted: () => true, reminder: () => undefined,
  })
  expect(result).toMatchObject({ kind: 'ended', sessionId: agent.id })
  const [first] = followup.mock.calls[0]!
  expect(lastVisibleSnapshot([first])).toBeUndefined()
  expect(first.source).toMatchObject({ kind: SNAPSHOT_SOURCE_KIND, form: 'notice', notice: DREAM_NOTICE_KIND })
  const decision = { kind: 'enter', messages: [first] }
  const assemble = vi.spyOn(SnapshotCache.prototype, 'assemble')
  const notice = vi.spyOn(SnapshotCache.prototype, 'changeNotice')
  const payload = { agent, messages: [first], turn: 1, step: 1, signal: new AbortController().signal }
  expect(await t.listeners.get('agent/pre-step')!(payload, async () => decision)).toBe(decision)
  expect(assemble).not.toHaveBeenCalled()
  expect(notice).not.toHaveBeenCalled()
  expect(agent.session.surface.nodes).toEqual([])
})

it.each(['agent/request-error', 'agent/request-finish'])('梦境经 %s 重试时保留宿主动作，不补快照和变化通知', async event => {
  const t = await setup()
  const agent = agentOf(DREAM)
  const assemble = vi.spyOn(SnapshotCache.prototype, 'assemble')
  const notice = vi.spyOn(SnapshotCache.prototype, 'changeNotice')
  const beforeResend = vi.fn(async () => {})
  const retry = { kind: 'retry', ...(event === 'agent/request-finish' ? { beforeResend } : {}) }
  const action = await t.listeners.get(event)!({ agent, signal: new AbortController().signal }, async () => retry) as typeof retry
  expect(action).toBe(retry)
  if (event === 'agent/request-finish') {
    await action.beforeResend!()
    expect(beforeResend).toHaveBeenCalledOnce()
  }
  expect(assemble).not.toHaveBeenCalled()
  expect(notice).not.toHaveBeenCalled()
  expect(agent.session.surface.nodes).toEqual([])
})

it('梦境会话的事件不参与检索计数，普通会话仍计数', async () => {
  const t = await setup()
  const observe = vi.spyOn(DialogueCallCap.prototype, 'observe')
  const onEvent = t.listeners.get('session/event')!
  const start = { type: 'turn/start', data: { turn: 1 } }
  onEvent(hostSession(DREAM), start)
  expect(observe).not.toHaveBeenCalled()
  onEvent(t.session, start)
  expect(observe).toHaveBeenCalledWith(t.session, start)
})

it('梦境会话的工具结果不计入旁听，普通会话的同一结果照常识别', async () => {
  const threshold = vi.fn(() => 8192)
  const t = await setup({}, { toolResultPruner: { config: { get thresholdChars() { return threshold() } } } })
  const report = (id: string) => t.listeners.get('tools/result')!({
    ...t.exec, agent: agentOf(id), name: 'session_event_read', definition: { name: 'session_event_read' }, arguments: { seq: 1 },
  }, okResult(eventReadText(id, messageFrom('user', 1))))
  const heard = async () => (await t.command('/memory search-output-state')).body.hasHostSessionTools
  // 判断要不要记整条原话时会先问宿主裁剪阈值，查询设置也会问，分开核对。
  threshold.mockClear()
  report(DREAM)
  expect(threshold).not.toHaveBeenCalled()
  expect(await heard()).toBe(false)
  threshold.mockClear()
  report('sess-a')
  expect(threshold).toHaveBeenCalled()
  expect(await heard()).toBe(true)
})

// 宿主登记的是解析软链接后的路径，会话头也可能直接沿用这个主目录。
async function linkedHome() {
  const dir = await makeTmpRoot()
  const link = join(await makeTmpRoot(), 'home')
  await symlink(dir, link, 'junction')
  vi.stubEnv('DSH_HOME', link)
}

it.each(['梦境编号', '梦境目录', '宿主解析后的梦境目录'])('按%s认出没有项目，先于宿主挂账，普通对话仍注入全局记忆', async reason => {
  await linkedHome()
  const host = fakeWorkspaceHost('0.4.0')
  const t = await setup({}, { workspaceRegistry: host.ctx.get('workspaceRegistry') })
  const dir = join(localStateDir(t.memoryRoot), 'dreams-workspace')
  await mkdir(dir, { recursive: true })
  const id = reason === '梦境编号' ? DREAM : 'user-' + DREAM
  const cwd = reason === '梦境编号' ? t.session.header.cwd! : reason === '梦境目录' ? dir : await realpath(dir)
  const workspace = host.createWorkspace(cwd)
  host.createSession(id)
  host.attachSession(workspace, id)
  const agent = agentOf(id, cwd)
  const found = await t.tool('memory_search').execute({ query: '项目', scope: 'workspace' }, { ...t.exec, agent })
  expect(found).toMatchObject({ hits: [], noteCode: 'no-workspace' })
  expect(await sidecarAt(t.memoryRoot).workspaceBindings.get(workspace)).toBeUndefined()
  if (reason === '梦境目录') {
    await t.putGlobal({ id: 'mem_global', type: 'preference', content: '回答先给结论' })
    const messages = [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]
    const payload = { agent, messages, turn: 1, step: 1, signal: new AbortController().signal }
    const result = await t.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages })) as { messages: typeof messages }
    expect(lastVisibleSnapshot(result.messages)).toContain('回答先给结论')
  }
})

it('工作区更名后仍按主目录排除梦境，登记清单和对照都保留别处的同名目录', async () => {
  await linkedHome()
  const host = fakeWorkspaceHost('0.4.0')
  const clock = dialogueTimer()
  const t = await setup({}, { timer: clock.timer, workspaceRegistry: host.ctx.get('workspaceRegistry') })
  const folder = join(localStateDir(t.memoryRoot), 'dreams-workspace')
  await mkdir(folder, { recursive: true })
  host.createWorkspace(folder, '改过的标题')
  const other = host.createWorkspace('/work/dreams-workspace', '记忆梦境 · Brewing Dreams')
  await clock.step()
  await t.dispose()
  const dir = join(t.memoryRoot, '.state', 'registries')
  const [name] = await readdir(dir)
  const manifest = JSON.parse(await readFile(join(dir, name!), 'utf8'))
  expect(manifest.workspaces).toEqual([{ id: other, mainFolder: '/work/dreams-workspace' }])
  expect((await sidecarAt(t.memoryRoot).workspaceBindings.list()).map(([id]) => id)).toEqual([other])
})

it('会话保留接的是配置：选项、场数传到归档那一步，坏值换成缺省', async () => {
  const retentionOf = async (brewingDreams: object) => {
    await apply(mockCtx({}) as never, new Config({ memoryRoot: await makeTmpRoot(), brewingDreams } as never))
    return handed.at(-1)!()
  }
  expect(await retentionOf({ sessionRetention: 'all', keepSessions: 2 })).toMatchObject({ mode: 'all', kept: 2 })
  expect(await retentionOf({ sessionRetention: 'never', keepSessions: 0 })).toMatchObject({ mode: 'recent', kept: 5 })
})
