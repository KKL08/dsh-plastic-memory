import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { GUI_PROJECTS_VIEW_FILE, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_WORKSPACE_MAP_FILE, encodeMemoryCommand, extraPendingItems, pendingViewSchema, projectsViewSchema, sessionWorkspaceMapViewSchema, workspaceMapViewSchema, type MemoryCommand } from '../../src/gui/contract.ts'
import { ViewWriter } from '../../src/gui/view-writer.ts'
import { apply, Config } from '../../src/index.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { lastVisibleSnapshot } from '../../src/snapshot-message.ts'
import { MemoryStore } from '../../src/store.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession, type HostSessionMeta } from '../helpers/host-session.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { makeTmpRoot, mockCtx, registerPluginCleanup, sidecarAt, workspaceMapWritten } from '../helpers/plugin-host.ts'
import { record } from '../helpers/record.ts'
import { openRelease020Table } from '../helpers/release-020.ts'
import { messageFrom, openUserTurn } from '../helpers/session-log.ts'
import { fakeWorkspaceHost, type FakeWorkspaceHost } from '../helpers/workspace-host.ts'

// 整个插件接在假宿主上：一场对话每一轮定一次归属，快照正文、工具写到哪、记忆页命令认哪个项目都对着看。
// 对话按宿主的顺序建：先建会话（预热），再挂到工作区的账上，再发第一轮。

registerPluginCleanup()

type Tool = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
type Command = { handler(call: object): Promise<{ text?: string }> }

/** 三个真实的文件夹：a、b 平级，lib 在 repo 里面；再给一个还没建的记忆根。 */
async function folders() {
  const dir = await realpath(await makeTmpRoot())
  const paths = { memoryRoot: join(dir, 'memories'), a: join(dir, 'a'), b: join(dir, 'b'), repo: join(dir, 'repo'), lib: join(dir, 'repo', 'lib'), dir }
  for (const folder of [paths.a, paths.b, paths.lib]) await mkdir(folder, { recursive: true })
  return paths
}

/** 宿主的会话查询：列得出这个插件上建过的全部会话，都开着（搜索前当场收录，不靠后台计时器）；每场对话的日志是用户说过一句部署的事、模型应了一句。 */
const queryOf = (sessions: ReadonlyMap<string, Session>) => ({
  listSessions: async () => [...sessions.values()].map(({ header }) => ({ header, live: true })),
  readSession: async (id: string) => ({
    session: { ...sessions.get(id)!.header }, inheritedEventCount: 0,
    events: [{ type: 'turn/start', seq: 0, time: 1 }, messageFrom('user', 1, `部署走流水线，来自 ${id}`, 1), { type: 'assistant/message', seq: 2, time: 1, data: { message: { content: [{ type: 'text', text: '记下了' }] } } }],
  }),
})

/** 在这个宿主上装好插件，登记表已挂上、启动时的对照已建好。canListSessions：宿主另给得出会话清单和各场对话的日志。hasLateCommands：命令服务等 mountCommands 才挂上。 */
async function pluginOn(host: FakeWorkspaceHost, memoryRoot: string, { canListSessions = false, hasLateCommands = false } = {}) {
  const sessions = new Map<string, Session>()
  const tools = new Map<string, Tool>()
  const commands: Command[] = []
  // 计时器从不走：只为让活动表就位，不让后台工作跑起来
  const agents = new Map<Session, { session: Session; status: string }>()
  const base = mockCtx({
    commands: { register: def => { commands.push(def as Command); return () => {} } },
    timer: { timeout: () => () => {}, interval: () => () => {} }, agents: { list: () => [...agents.values()] },
    ...(canListSessions ? { sessionQuery: queryOf(sessions) } : {}),
  })
  let mount = () => {}
  let mountCommands = () => {}
  await apply({
    ...base, logger: { info() {}, warn() {}, error() {} },
    tools: { register: (def: Tool) => { tools.set(def.name, def); return () => {} } },
    get: (name: string) => {
      if (name !== 'workspaceRegistry') return base.get(name)
      const registry = host.ctx.get(name)
      return registry && canListSessions ? Object.assign(registry, { archivedSessionIds: [] }) : registry
    },
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('workspaceRegistry')) mount = () => { callback({}) }
      else if (hasLateCommands && deps.includes('commands')) mountCommands = () => { base.inject(deps, callback) }
      else base.inject(deps, callback)
      return () => {}
    },
  } as never, new Config({ memoryRoot } as never))
  const { workspaceBindings } = sidecarAt(memoryRoot)
  const registry = host.ctx.get('workspaceRegistry') as { list(): Array<{ id: string }> } | undefined
  if (registry !== undefined) {
    mount()
    if ('resolveBySession' in registry) await vi.waitFor(async () => { expect(await workspaceBindings.list()).toHaveLength(registry.list().length) })
  }

  const agentOf = (session: Session) => ({ session, options: {} })
  const keyOf = async (workspaceId: string) => (await workspaceBindings.get(workspaceId))?.projectKey
  const plugin = {
    bindings: workspaceBindings, keyOf, mountCommands: () => { mountCommands() },
    /** 宿主建会话并发事件，这时还没挂到工作区上。 */
    create(id: string, meta: HostSessionMeta): Session {
      const session = hostSession(id, meta)
      sessions.set(id, session)
      session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
      openUserTurn(session)
      host.createSession(id)
      base.listeners.get('session/created')!(session)
      return session
    },
    /** 建会话、挂到工作区上。 */
    open(workspaceId: string, id: string, cwd: string): Session {
      const session = plugin.create(id, { cwd })
      host.attachSession(workspaceId, id)
      return session
    },
    /** 第 turn 轮走一个发送点，返回模型此后看到的快照正文。 */
    async send(session: Session, turn: number): Promise<string> {
      const payload = { agent: agentOf(session), messages: [], turn, step: 2, signal: new AbortController().signal }
      await base.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [] }))
      return lastVisibleSnapshot(session.deriveMessages()) ?? ''
    },
    /** 模型存一条项目记忆，返回它写进了哪个项目。 */
    async save(session: Session, content: string): Promise<{ id: string; workspacePath: string | undefined }> {
      const saved = await tools.get('memory_save')!.execute(
        { action: 'create', scope: 'workspace', type: 'preference', name: content, summary: content, content, sourceMode: 'user-explicit', force: true },
        fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] }),
      ) as { kind: string; record?: MemoryRecord }
      expect(saved).toMatchObject({ kind: 'saved' })
      return { id: saved.record!.id, workspacePath: saved.record!.workspacePath }
    },
    /** 子 agent 存一条项目记忆，留待父对话确认。 */
    async saveAsChild(session: Session, content: string): Promise<{ id: string; workspacePath: string | undefined }> {
      const saved = await tools.get('memory_save')!.execute(
        { action: 'create', scope: 'workspace', type: 'knowledge', name: content, summary: content, content, sourceMode: 'agent-inferred' },
        fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] }),
      ) as { kind: string; record?: MemoryRecord }
      expect(saved).toMatchObject({ kind: 'saved', record: { delegation: { sessionId: session.header.id } } })
      return { id: saved.record!.id, workspacePath: saved.record!.workspacePath }
    },
    /** 模型不带跨项目参数，接受子 agent 存的一条。 */
    accept: async (session: Session, memoryId: string) => await tools.get('memory_confirm')!.execute(
      { action: 'accept-subagent', memoryId }, fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] }),
    ) as { kind: string; code?: string },
    /** 宿主结束这一轮：会话对象还在。 */
    endTurn(session: Session, turn: number) {
      base.listeners.get('session/event')!(session, session.append('turn/end', { turn, reason: { kind: 'completed' } }))
    },
    /** 宿主报这场对话在跑、停了。 */
    status(session: Session, status: 'running' | 'idle') {
      const agent = agents.get(session) ?? { session, status }
      agent.status = status
      agents.set(session, agent)
      base.listeners.get('agent/status')!({ agent, status })
    },
    /** 活动表里此刻有对话在跑的项目键正好是这几个。 */
    async expectRunning(keys: string[]) {
      await vi.waitFor(async () => {
        const rows = await sidecarAt(memoryRoot).activity.list()
        expect(rows.flatMap(([, row]) => Object.entries(row.workspaces).filter(([, ws]) => ws.isRunning).map(([key]) => key)).sort()).toEqual([...keys].sort())
      })
    },
    /** 用户借这场对话在记忆页确认一条记忆还对：不是这场对话项目里的会被拦下。 */
    async confirm(session: Session, memoryId: string, workspacePath: string): Promise<{ ok: boolean; code?: string }> {
      const input = encodeMemoryCommand({ cmd: 'confirm', memoryId, layer: { kind: 'workspace', workspacePath } })
      return JSON.parse((await commands[0]!.handler({ rawInput: input.slice('/memory'.length), agent: agentOf(session) })).text!) as { ok: boolean; code?: string }
    },
    /** 用户借这场对话在记忆页发一条命令。 */
    async command(session: Session, command: MemoryCommand): Promise<{ ok: boolean }> {
      return JSON.parse((await commands[0]!.handler({ rawInput: encodeMemoryCommand(command).slice('/memory'.length), agent: agentOf(session) })).text!) as { ok: boolean }
    },
    /** 模型搜过往对话的原话，返回搜到了哪几场对话的。 */
    async searchDialogue(session: Session): Promise<string[]> {
      const found = await tools.get('memory_search')!.execute({ query: '部署', source: 'dialogue' }, fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] })) as { dialogueText?: string }
      return [...new Set([...(found.dialogueText ?? '').matchAll(/〔引用 ([^#〕]+)#/g)].map(([, id]) => id!))].sort()
    },
    /** 模型按引用读一场对话的原话。 */
    readQuote: async (session: Session, sessionId: string) => await tools.get('memory_source')!.execute(
      // 读模型应的那句：子 agent 会话里的第一条用户消息是委派来的任务，不收
      { messageRef: `${sessionId}#2` }, fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] }),
    ) as { kind: string },
    /** 模型带着一场对话的原话引用保存。 */
    saveQuoting: async (session: Session, sessionId: string) => await tools.get('memory_save')!.execute(
      { action: 'create', scope: 'workspace', type: 'knowledge', name: `引自 ${sessionId}`, summary: '部署走流水线', content: `部署走流水线，引自 ${sessionId}`, sourceMode: 'user-explicit', messageRef: `${sessionId}#1`, force: true },
      fakeExec({ agent: agentOf(session) as unknown as ToolRunContext['agent'] }),
    ) as { kind: string; code?: string },
    /** 用户借这场对话在设置页列一个项目可回看的对话。 */
    async reviewable(session: Session, workspacePath: string): Promise<string[]> {
      const input = encodeMemoryCommand({ cmd: 'list-review-sessions', scope: { kind: 'workspace', workspacePath } })
      const { reviewSessions } = JSON.parse((await commands[0]!.handler({ rawInput: input.slice('/memory'.length), agent: agentOf(session) })).text!) as { reviewSessions: { state: string; sessions: Array<{ sessionId: string }> } }
      expect(reviewSessions.state).toBe('ok')
      return reviewSessions.sessions.map(s => s.sessionId).sort()
    },
    /** 直接改对照文件，把一个工作区换成用另一个项目键。 */
    rebind: async (workspaceId: string, projectKey: string) => {
      await sidecarAt(memoryRoot).workspaceBindings.update(workspaceId, row => row && { ...row, projectKey, usage: [...row.usage, { projectKey, mainFolder: row.mainFolder }] })
    },
    raw: base,
    commands,
  }
  return plugin
}

/** 建会话，等预热查过它的账（查不到），之后再挂账才是宿主真实的先后。 */
async function prewarmed(host: FakeWorkspaceHost, create: () => Session): Promise<Session> {
  const looked = vi.spyOn(host.ctx.get('workspaceRegistry') as { resolveBySession(id: string): unknown }, 'resolveBySession')
  try {
    const session = create()
    await vi.waitFor(() => { expect(looked).toHaveReturnedWith(undefined) })
    return session
  } finally {
    looked.mockRestore()
  }
}

describe('第一轮', () => {
  it('预热时还没挂账、按目录认到别的项目：第一份快照和之后的保存都用挂上之后那个工作区的项目', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const old = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    expect((await p.save(p.open(old, 's-old', a), '旧工作区里的偏好')).workspacePath).toBe(a)
    host.deleteWorkspace(old)
    const rebuilt = host.createWorkspace(a)
    const session = await prewarmed(host, () => p.create('s-new', { cwd: a }))
    host.attachSession(rebuilt, 's-new')
    expect(await p.send(session, 1)).not.toContain('旧工作区里的偏好')
    const key = await p.keyOf(rebuilt)
    expect(key).toBe(`${a}#${rebuilt.slice(0, 8)}`)
    expect((await p.save(session, '新工作区里的偏好')).workspacePath).toBe(key)
    expect(await p.send(p.open(rebuilt, 's-next', a), 1)).toContain('新工作区里的偏好')
  })

  it('对话挂在工作区上、目录不在主文件夹里：读写的是工作区的记忆', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    await p.save(p.open(id, 's1', a), '工作区里的偏好')
    const elsewhere = p.open(id, 's2', b)
    expect(await p.send(elsewhere, 1)).toContain('工作区里的偏好')
    expect((await p.save(elsewhere, '另一条偏好')).workspacePath).toBe(a)
  })

  it('旧宿主、没挂登记表：仍按目录认，不建对照', async () => {
    for (const shape of ['legacy', 'unmounted'] as const) {
      const { memoryRoot, a, repo, lib } = await folders()
      const host = fakeWorkspaceHost(shape)
      for (const folder of [a, repo]) host.createWorkspace(folder)
      const p = await pluginOn(host, memoryRoot)
      const session = p.create('s1', { cwd: lib })
      await p.send(session, 1)
      expect((await p.save(session, '一条偏好')).workspacePath).toBe(shape === 'legacy' ? repo : lib)
      expect(await p.bindings.list()).toEqual([])
    }
  })
})

describe('换主文件夹、删掉重建', () => {
  it('换过主文件夹：新旧对话的快照都是原来那份记忆，保存也还进那一份', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const before = p.open(id, 's1', a)
    await p.send(before, 1)
    await p.save(before, '搬家前的偏好')
    host.moveMainDirectory(id, b)
    const after = p.open(id, 's2', b)
    expect(await p.send(after, 1)).toContain('搬家前的偏好')
    expect((await p.save(after, '搬家后的偏好')).workspacePath).toBe(a)
    expect((await p.save(before, '旧对话里又存的偏好')).workspacePath).toBe(a)
    expect(await p.send(p.open(id, 's3', b), 1)).toMatch(/搬家前的偏好[^]*搬家后的偏好|搬家后的偏好[^]*搬家前的偏好/)
  })

  it('旧版本写的记忆根：启动后先换主文件夹、再开第一个对话，旧记忆在快照里', async () => {
    const { memoryRoot, a, b } = await folders()
    const old = await openRelease020Table({ root: memoryRoot, stats: new InMemoryKvTable() })
    await old.create(record({ id: 'mem_old', type: 'preference', name: '旧偏好', content: '旧版本里存的偏好', scope: 'workspace', workspacePath: a }))
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    host.moveMainDirectory(id, b)
    expect(await p.send(p.open(id, 's1', b), 1)).toContain('旧版本里存的偏好')
  })

  it('一直在甲、存过一条、被删：甲上重建的工作区，第一份快照里没有那一条', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const old = p.open(id, 's1', a)
    await p.save(old, '被删工作区的偏好')
    host.deleteWorkspace(id)
    expect(await p.send(p.open(host.createWorkspace(a), 's2', a), 1)).not.toContain('被删工作区的偏好')
    // 对照：被删工作区的旧对话还认得出它那份记忆
    expect(await p.send(old, 1)).toContain('被删工作区的偏好')
  })

  it.each(['a', 'b'] as const)('从甲搬到乙、在乙存过一条、被删：在 %s 上重建的工作区，第一份快照里没有那一条', async where => {
    const paths = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(paths.a)
    const p = await pluginOn(host, paths.memoryRoot)
    host.moveMainDirectory(id, paths.b)
    const old = p.open(id, 's1', paths.b)
    await p.send(old, 1)
    await p.save(old, '被删工作区的偏好')
    host.deleteWorkspace(id)
    const rebuilt = p.open(host.createWorkspace(paths[where]), 's2', paths[where])
    expect(await p.send(rebuilt, 1)).not.toContain('被删工作区的偏好')
    expect((await p.save(rebuilt, '重建后的偏好')).workspacePath).not.toBe(paths.a)
  })

  it('乙不在工作区时自己存过一条，工作区从甲搬来、存过一条、被删：乙上重建的工作区读到乙自己的那条，读不到被删工作区的', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const loose = p.create('s-loose', { cwd: b })
    await p.send(loose, 1)
    expect((await p.save(loose, '乙自己的偏好')).workspacePath).toBe(b)
    host.moveMainDirectory(id, b)
    const moved = p.open(id, 's1', b)
    await p.send(moved, 1)
    expect((await p.save(moved, '被删工作区的偏好')).workspacePath).toBe(a)
    host.deleteWorkspace(id)
    const text = await p.send(p.open(host.createWorkspace(b), 's2', b), 1)
    expect(text).toContain('乙自己的偏好')
    expect(text).not.toContain('被删工作区的偏好')
  })
})

/** 甲上的工作区删掉后重建，两份记忆各有一条；在重建的工作区里开了一场对话，走过第一轮。 */
async function rebuiltWorld(opts: { canListSessions?: boolean } = {}) {
  const { memoryRoot, a, b } = await folders()
  const host = fakeWorkspaceHost('0.4.0')
  const old = host.createWorkspace(a)
  const p = await pluginOn(host, memoryRoot, opts)
  const { id: oldMemory } = await p.save(p.open(old, 's-old', a), '旧工作区里的偏好')
  host.deleteWorkspace(old)
  const id = host.createWorkspace(a)
  const session = p.open(id, 's1', a)
  await p.send(session, 1)
  const key = (await p.keyOf(id))!
  expect((await p.save(session, '新工作区里的偏好')).workspacePath).toBe(key)
  return { memoryRoot, a, b, host, p, id, session, key, oldMemory }
}

describe('一轮当中归属变了', () => {
  it('对照里的键换掉：这一轮的保存还进已发快照的那份，记忆页的命令立刻用新键，下一轮快照和保存都换', async () => {
    const { a, p, id, session, key, oldMemory } = await rebuiltWorld()
    expect(await p.confirm(session, oldMemory, a)).toMatchObject({ ok: false, code: 'cross-workspace' })
    await p.rebind(id, a)
    expect((await p.save(session, '这一轮里又存的偏好')).workspacePath).toBe(key)
    expect(await p.confirm(session, oldMemory, a)).toMatchObject({ ok: true })
    expect(await p.send(session, 1)).not.toContain('旧工作区里的偏好')
    expect((await p.save(session, '命令之后存的偏好')).workspacePath).toBe(key)

    const next = await p.send(session, 2)
    expect(next).toContain('旧工作区里的偏好')
    expect(next).not.toContain('新工作区里的偏好')
    expect((await p.save(session, '下一轮存的偏好')).workspacePath).toBe(a)
  })

  it('用户点了工作区卡上的切换：开着的对话下一轮的快照和保存都换过去，卡不再出现', async () => {
    const { memoryRoot, a, p, id, session, key } = await rebuiltWorld()
    const cards = async () => {
      expect(await p.command(session, { cmd: 'refresh-views' })).toMatchObject({ ok: true })
      return extraPendingItems(pendingViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES.pending), 'utf8'))))
    }
    expect(await cards()).toMatchObject([{ workspaceId: id, projectKey: key, candidates: [{ projectKey: a, latestNames: ['旧工作区里的偏好'] }] }])
    expect(await p.command(session, { cmd: 'switch-project', workspaceId: id, projectKey: a })).toMatchObject({ ok: true })
    const next = await p.send(session, 2)
    expect(next).toContain('旧工作区里的偏好')
    expect(next).not.toContain('新工作区里的偏好')
    expect((await p.save(session, '切换之后存的偏好')).workspacePath).toBe(a)
    expect(await cards()).toEqual([])
  })

  it('共用记忆根的另一个宿主进程改了对照：这边已经开着的对话下一轮就换，不用重建实例', async () => {
    const { memoryRoot, a, p, id, session, key } = await rebuiltWorld()
    const other = await pluginOn(fakeWorkspaceHost('unmounted'), memoryRoot)
    await other.rebind(id, a)
    expect((await p.save(session, '这一轮里又存的偏好')).workspacePath).toBe(key)
    expect(await p.send(session, 2)).toContain('旧工作区里的偏好')
    expect((await p.save(session, '下一轮存的偏好')).workspacePath).toBe(a)
  })

  it('按路径认的对话，上级目录建了工作区：这一轮不变，下一轮换', async () => {
    const { memoryRoot, repo, lib } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const p = await pluginOn(host, memoryRoot)
    const session = p.create('s1', { cwd: lib })
    await p.send(session, 1)
    host.createWorkspace(repo)
    expect((await p.save(session, '子目录里的偏好')).workspacePath).toBe(lib)
    expect(await p.send(session, 2)).not.toContain('子目录里的偏好')
    expect((await p.save(session, '下一轮的偏好')).workspacePath).toBe(repo)
  })
})

describe('子 agent 跟父对话这一轮', () => {
  it('一轮当中派出的和父对话同键，父对话直接接受它存的记忆', async () => {
    const { p, session, key } = await rebuiltWorld()
    const child = p.create('c1', { cwd: session.header.cwd, delegationDepth: 1, parentSession: 's1' })
    expect(await p.send(child, 1)).toContain('新工作区里的偏好')
    const saved = await p.saveAsChild(child, '子 agent 发现构建要两步')
    expect(saved.workspacePath).toBe(key)
    expect(await p.accept(session, saved.id)).toMatchObject({ kind: 'accepted' })
  })

  it('这一轮当中对照的键换掉之后才派出：仍和父对话同键，父对话直接接受', async () => {
    const { a, p, id, session, key } = await rebuiltWorld()
    await p.rebind(id, a)
    const child = p.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    const text = await p.send(child, 1)
    expect(text).toContain('新工作区里的偏好')
    expect(text).not.toContain('旧工作区里的偏好')
    const saved = await p.saveAsChild(child, '子 agent 发现构建要两步')
    expect(saved.workspacePath).toBe(key)
    expect(await p.accept(session, saved.id)).toMatchObject({ kind: 'accepted' })
  })

  it.each(['子 agent 先存、父对话再进下一轮', '父对话先进下一轮、子 agent 再存'])('结果跨轮送达，键在中间变了，%s：记忆留在子 agent 那一轮的键里，父对话按跨项目处理', async order => {
    const { a, p, id, session, key } = await rebuiltWorld()
    const child = p.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    await p.send(child, 1)
    await p.rebind(id, a)
    const saveIt = () => p.saveAsChild(child, '子 agent 发现构建要两步')
    let saved = order.startsWith('子 agent') ? await saveIt() : undefined
    expect(await p.send(session, 2)).toContain('旧工作区里的偏好')
    saved ??= await saveIt()
    expect(saved.workspacePath).toBe(key)
    expect(await p.accept(session, saved.id)).toMatchObject({ kind: 'error', code: 'cross-workspace' })
  })

  it('没挂登记表的入口：父对话记过属于用另起键的工作区，目录相同的子 agent 读写同一份，父对话直接接受', async () => {
    const { memoryRoot, a, p, key } = await rebuiltWorld()
    const plain = p.create('s-plain', { cwd: a })
    await p.send(plain, 1)
    expect((await p.save(plain, '按路径认的偏好')).workspacePath).toBe(a)
    const cli = await pluginOn(fakeWorkspaceHost('unmounted'), memoryRoot)
    const parent = cli.create('s1', { cwd: a })
    const child = cli.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    for (const session of [parent, child]) {
      const text = await cli.send(session, 1)
      expect(text).toContain('新工作区里的偏好')
      expect(text).not.toContain('按路径认的偏好')
    }
    expect((await cli.save(parent, '命令行里的偏好')).workspacePath).toBe(key)
    const saved = await cli.saveAsChild(child, '子 agent 发现构建要两步')
    expect(saved.workspacePath).toBe(key)
    expect(await cli.accept(parent, saved.id)).toMatchObject({ kind: 'accepted' })
  })

  it('父对话不在这个进程里跑、已经结束：现查它在哪个工作区，用对照现在的键', async () => {
    const { a, host, p, id, session } = await rebuiltWorld()
    await p.rebind(id, a)
    host.createSession('s-elsewhere')
    host.attachSession(id, 's-elsewhere')
    const orphan = p.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's-elsewhere' })
    expect(await p.send(orphan, 1)).toContain('旧工作区里的偏好')
    p.raw.listeners.get('session/disposed')!(session)
    const late = p.create('c2', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    expect(await p.send(late, 1)).toContain('旧工作区里的偏好')
    expect((await p.saveAsChild(late, '子 agent 发现构建要两步')).workspacePath).toBe(a)
  })
})

describe('父对话派出子 agent 之后，上级目录建了工作区，用户直接给子 agent 发消息', () => {
  /** 父子各走过一轮，都按路径认到 lib；父对话按 parentState 处置后，用户在 repo 上建工作区、在里面存过一条，再开子 agent 的第二轮。 */
  async function continued(parentState: '还在派出它的那一轮' | '那一轮已经结束，会话对象还在' | '会话销毁后重新打开，还没开新一轮') {
    const { memoryRoot, repo, lib } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const p = await pluginOn(host, memoryRoot)
    let parent = p.create('parent', { cwd: lib })
    await p.send(parent, 1)
    await p.save(parent, '子目录里的偏好')
    const childMeta = { cwd: lib, delegationDepth: 1, parentSession: 'parent' }
    const first = p.create('child', childMeta)
    expect(await p.send(first, 1)).toContain('子目录里的偏好')
    p.endTurn(first, 1)
    p.raw.listeners.get('session/disposed')!(first)
    if (parentState !== '还在派出它的那一轮') p.endTurn(parent, 1)
    if (parentState === '会话销毁后重新打开，还没开新一轮') {
      p.raw.listeners.get('session/disposed')!(parent)
      parent = p.create('parent', { cwd: lib })
    }
    const other = p.open(host.createWorkspace(repo), 'other', repo)
    await p.send(other, 1)
    await p.save(other, '整个项目的偏好')
    const child = p.create('child', childMeta)
    const text = await p.send(child, 2)
    return { p, repo, lib, parent, text, saved: await p.saveAsChild(child, '子 agent 发现构建要两步') }
  }

  it('父对话还在派出它的那一轮：和父对话同键，父对话直接接受', async () => {
    const { p, lib, parent, text, saved } = await continued('还在派出它的那一轮')
    expect(text).toContain('子目录里的偏好')
    expect(text).not.toContain('整个项目的偏好')
    expect(saved.workspacePath).toBe(lib)
    expect(await p.accept(parent, saved.id)).toMatchObject({ kind: 'accepted' })
  })

  it.each(['那一轮已经结束，会话对象还在', '会话销毁后重新打开，还没开新一轮'] as const)('父对话%s：子 agent 现查到新项目，父对话下一轮直接接受', async parentState => {
    const { p, repo, parent, text, saved } = await continued(parentState)
    expect(text).toContain('整个项目的偏好')
    expect(text).not.toContain('子目录里的偏好')
    expect(saved.workspacePath).toBe(repo)
    await p.send(parent, 2)
    expect(await p.accept(parent, saved.id)).toMatchObject({ kind: 'accepted' })
  })

  it('子 agent 这一轮开始之后父对话那一轮才结束：子 agent 这一轮的键不变', async () => {
    const { a, p, id, session, key } = await rebuiltWorld()
    const child = p.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    await p.send(child, 1)
    p.endTurn(session, 1)
    await p.rebind(id, a)
    expect(await p.send(child, 1)).toContain('新工作区里的偏好')
    expect((await p.saveAsChild(child, '子 agent 发现构建要两步')).workspacePath).toBe(key)
  })
})

describe('过往对话的原话按每场对话自己的归属放行', () => {
  it('工作区删掉后在原址重建：搜索、看出处、带引用保存、列可回看的对话都碰不到旧对话；对照换成旧键之后都碰得到', async () => {
    const { a, p, id, session, key } = await rebuiltWorld({ canListSessions: true })
    p.open(id, 's2', a)
    expect(await p.searchDialogue(session)).toEqual(['s2'])
    expect(await p.readQuote(session, 's-old')).toMatchObject({ kind: 'forbidden' })
    expect(await p.saveQuoting(session, 's-old')).toMatchObject({ kind: 'rejected', code: 'message-ref-invalid' })
    expect(await p.reviewable(session, key)).toEqual(['s1', 's2'])
    expect(await p.reviewable(session, a)).toEqual(['s-old'])

    await p.rebind(id, a)
    await p.send(session, 2)
    // s2 刚给过，这次只提一句
    expect(await p.searchDialogue(session)).toEqual(['s-old'])
    expect(await p.readQuote(session, 's-old')).toMatchObject({ kind: 'ok' })
    expect(await p.saveQuoting(session, 's-old')).toMatchObject({ kind: 'saved' })
    expect(await p.reviewable(session, a)).toEqual(['s-old', 's1', 's2'])
  })

  it('旧对话的目录已经不存在、还挂在工作区上：搜索、看出处、带引用保存、列可回看的对话都认原项目', async () => {
    const { memoryRoot, a, dir } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot, { canListSessions: true })
    p.open(id, 's-moved', join(dir, 'gone'))
    const session = p.open(id, 's1', a)
    await p.send(session, 1)
    expect(await p.searchDialogue(session)).toEqual(['s-moved'])
    expect(await p.readQuote(session, 's-moved')).toMatchObject({ kind: 'ok' })
    expect(await p.saveQuoting(session, 's-moved')).toMatchObject({ kind: 'saved' })
    expect(await p.reviewable(session, a)).toEqual(['s-moved', 's1'])
  })

  it('一轮当中对照换键：列出来的对话按新键认，不看它们这一轮的归属；这一轮的保存仍进旧键', async () => {
    const { a, p, id, session, key } = await rebuiltWorld({ canListSessions: true })
    const child = p.create('c1', { cwd: a, delegationDepth: 1, parentSession: 's1' })
    await p.send(child, 1)
    const other = p.create('s-other', { cwd: a })
    await p.send(other, 1)
    // 先收进库；换键之前读不到
    await p.searchDialogue(session)
    for (const sessionId of ['s1', 'c1']) expect(await p.readQuote(other, sessionId)).toMatchObject({ kind: 'forbidden' })
    await p.rebind(id, a)
    for (const sessionId of ['s1', 'c1']) expect(await p.readQuote(other, sessionId)).toMatchObject({ kind: 'ok' })
    expect((await p.save(session, '这一轮里又存的偏好')).workspacePath).toBe(key)
  })

  it('当前对话的目录和它的项目不是一回事：搜索前按它这一轮的项目收录，搜得到同项目的，搜不到同目录的', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot, { canListSessions: true })
    p.open(id, 's-peer', a)
    p.create('s-loose', { cwd: b })
    const session = p.open(id, 's1', b)
    await p.send(session, 1)
    expect(await p.searchDialogue(session)).toEqual(['s-peer'])
  })

  it('列出来的对话不往会话归属对照里记', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot, { canListSessions: true })
    // 预热时按目录认的只是暂定，本来就不记
    await prewarmed(host, () => p.create('s-listed', { cwd: b }))
    const session = p.open(id, 's1', a)
    await p.send(session, 1)
    const requested = vi.spyOn(ViewWriter.prototype, 'requestWorkspace')
    try {
      await p.searchDialogue(session)
      await p.readQuote(session, 's-listed')
      await p.saveQuoting(session, 's-listed')
      await p.reviewable(session, a)
      // 借这场对话执行的命令照常记它自己
      expect(requested.mock.calls).toEqual([[a, a]])
    } finally {
      requested.mockRestore()
    }
  })
})

describe('活动表记对话这一轮实际用的键', () => {
  it('对话目录已经不存在、对话还挂在工作区上：记在原来的项目上', async () => {
    const { memoryRoot, a, dir } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    p.status(p.open(id, 's1', join(dir, 'gone')), 'running')
    await p.expectRunning([a])
  })

  it('一直在跑，两轮之间键变了：改记到新键；停下后两边都没有在跑的', async () => {
    const { a, p, id, session, key } = await rebuiltWorld()
    p.status(session, 'running')
    await p.expectRunning([key])
    await p.send(session, 2)
    await p.rebind(id, a)
    await p.send(session, 2)
    await p.expectRunning([key])
    await p.send(session, 3)
    await p.expectRunning([a])
    p.status(session, 'idle')
    await p.expectRunning([])
  })

  it('先报在跑、再到第一轮，两次认到的不一样：第一轮就改记', async () => {
    const { a, host, p, id, key } = await rebuiltWorld()
    const session = p.create('s2', { cwd: a })
    p.status(session, 'running')
    await p.expectRunning([a])
    host.attachSession(id, 's2')
    await p.send(session, 1)
    await p.expectRunning([key])
  })

  it('活动表查键不往会话归属对照里记', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const p = await pluginOn(host, memoryRoot)
    const session = p.create('s1', { cwd: a })
    const requested = vi.spyOn(ViewWriter.prototype, 'requestWorkspace')
    try {
      p.status(session, 'running')
      await p.expectRunning([a])
      expect(requested).not.toHaveBeenCalled()
    } finally {
      requested.mockRestore()
    }
  })
})

it('同名项目写上级目录时，家目录那一级写成 ~', async () => {
  const { memoryRoot, a, dir } = await folders()
  for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, dir)
  const host = fakeWorkspaceHost('0.4.0')
  const id = host.createWorkspace(a, '应用')
  host.createWorkspace(join(dir, 'work', 'app'), '应用')
  const p = await pluginOn(host, memoryRoot)
  expect(await p.command(p.open(id, 's1', a), { cmd: 'refresh-views' })).toMatchObject({ ok: true })
  const { projects } = projectsViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_PROJECTS_VIEW_FILE), 'utf8')))
  expect(projects.map(({ hint }) => hint)).toEqual(['~', 'work'])
})

describe('每一轮只做一次', () => {
  it('并发的发送点和工具调用只查一次账；键没变的下一轮不重新组装快照', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const registry = host.ctx.get('workspaceRegistry') as { resolveBySession(id: string): unknown }
    const looked = vi.spyOn(registry, 'resolveBySession')
    const session = p.open(id, 's1', a)
    // 预热查过它那一次，不算在下面
    await vi.waitFor(() => { expect(looked).toHaveBeenCalledTimes(1) })
    looked.mockClear()
    const read = vi.spyOn(MemoryStore.prototype, 'maintain')
    try {
      await Promise.all([p.send(session, 1), p.save(session, '一条偏好'), p.send(session, 1)])
      await p.send(session, 1)
      expect(looked).toHaveBeenCalledTimes(1)
      const frozen = read.mock.calls.length
      await p.send(session, 2)
      await p.save(session, '另一条偏好')
      expect(looked).toHaveBeenCalledTimes(2)
      expect(read.mock.calls).toHaveLength(frozen)
    } finally {
      looked.mockRestore()
      read.mockRestore()
    }
  })
})

describe('会话归属对照记正式认出的键', () => {
  const mapAt = async (memoryRoot: string) => workspaceMapViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE), 'utf8'))).cwds

  it('预热时按目录认的只是暂定，不记；第一轮记下工作区的键', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const old = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    host.deleteWorkspace(old)
    const id = host.createWorkspace(a)
    const requested = vi.spyOn(ViewWriter.prototype, 'requestWorkspace')
    try {
      const session = await prewarmed(host, () => p.create('s1', { cwd: a }))
      host.attachSession(id, 's1')
      await workspaceMapWritten(a, () => p.send(session, 1))
      expect(requested.mock.calls).toEqual([[a, `${a}#${id.slice(0, 8)}`]])
    } finally {
      requested.mockRestore()
    }
    expect(await mapAt(memoryRoot)).toEqual({ [a]: await p.keyOf(id) })
  })

  const sessionsAt = async (memoryRoot: string) => sessionWorkspaceMapViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, GUI_SESSION_WORKSPACE_MAP_FILE), 'utf8'))).sessions

  it('按对话 id 记：同一个目录里归属不同的两场对话各记各的；预热时暂定的不记；开着的对话换了键，下一轮记成新键', async () => {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const old = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const requested = vi.spyOn(ViewWriter.prototype, 'requestSessionWorkspace')
    try {
      const s1 = p.open(old, 's1', a)
      await p.send(s1, 1)
      host.deleteWorkspace(old)
      const id = host.createWorkspace(a)
      const s2 = await prewarmed(host, () => p.create('s2', { cwd: a }))
      expect(requested.mock.calls.filter(([sessionId]) => sessionId === 's2')).toEqual([])
      host.attachSession(id, 's2')
      await p.send(s2, 1)
      const forked = await p.keyOf(id)
      expect(forked).not.toBe(a)
      await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toEqual({ s1: a, s2: forked }) })

      await p.rebind(id, a)
      await p.send(s2, 2)
      await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toEqual({ s1: a, s2: a }) })
    } finally {
      requested.mockRestore()
    }
  })

  it('切换了工作区用的记忆：同一工作区里没再说话的对话也改认换上的那份，目录对照一起改；别的工作区和原来就用那份的不动', async () => {
    const { memoryRoot, a, b, host, p, id, session, key } = await rebuiltWorld()
    for (const sessionId of ['s2', 's3']) await p.send(p.open(id, sessionId, a), 1)
    await p.send(p.open(host.createWorkspace(b), 's-b', b), 1)
    await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toEqual({ 's-old': a, s1: key, s2: key, s3: key, 's-b': b }) })
    expect(await mapAt(memoryRoot)).toEqual({ [a]: key, [b]: b })

    expect(await p.command(session, { cmd: 'switch-project', workspaceId: id, projectKey: a })).toMatchObject({ ok: true })
    expect(await sessionsAt(memoryRoot)).toEqual({ 's-old': a, s1: a, s2: a, s3: a, 's-b': b })
    expect(await mapAt(memoryRoot)).toEqual({ [a]: a, [b]: b })
    await p.send(session, 2)
    await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toMatchObject({ s1: a, s2: a, s3: a }) })
  })

  it('子 agent 的对话不按 id 记，父对话认不出项目、按自己目录认的也不记；目录照记', async () => {
    const { memoryRoot, a, b, dir } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    await p.send(p.open(id, 's1', a), 1)
    await p.send(p.create('c1', { cwd: b, delegationDepth: 1, parentSession: 's1' }), 1)
    await p.send(p.create('c-orphan', { cwd: join(dir, 'repo'), delegationDepth: 1, parentSession: 's-unknown' }), 1)
    // 用户分叉出来的也带父对话，不是子 agent
    await p.send(p.create('s-fork', { cwd: b, parentSession: 's1' }), 1)
    await vi.waitFor(async () => { expect(await mapAt(memoryRoot)).toEqual({ [a]: a, [b]: b, [join(dir, 'repo')]: join(dir, 'repo') }) })
    await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toEqual({ s1: a, 's-fork': b }) })
  })

  it('命令服务挂上之前认到的先留着，挂上就补写，两份对照都有', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot, { hasLateCommands: true })
    await p.send(p.open(id, 's1', b), 1)
    await expect(mapAt(memoryRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    p.mountCommands()
    await vi.waitFor(async () => { expect(await mapAt(memoryRoot)).toEqual({ [b]: a }) })
    await vi.waitFor(async () => { expect(await sessionsAt(memoryRoot)).toEqual({ s1: a }) })
  })

  it('会话事件发出时已经在账上（重启后续上）：预热就记下', async () => {
    const { memoryRoot, a, b } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const id = host.createWorkspace(a)
    host.createSession('s1')
    host.attachSession(id, 's1')
    const p = await pluginOn(host, memoryRoot)
    await workspaceMapWritten(b, () => p.raw.listeners.get('session/created')!(hostSession('s1', { cwd: b })))
    expect(await mapAt(memoryRoot)).toEqual({ [b]: a })
  })
})
