import { mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { GUI_VIEW_DIR, GUI_WORKSPACE_MAP_FILE, encodeMemoryCommand, workspaceMapViewSchema } from '../../src/gui/contract.ts'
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
import { openUserTurn } from '../helpers/session-log.ts'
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

/** 在这个宿主上装好插件，登记表已挂上、启动时的对照已建好。 */
async function pluginOn(host: FakeWorkspaceHost, memoryRoot: string) {
  const tools = new Map<string, Tool>()
  const commands: Command[] = []
  const base = mockCtx({ commands: { register: def => { commands.push(def as Command); return () => {} } } })
  let mount = () => {}
  await apply({
    ...base, logger: { info() {}, warn() {}, error() {} },
    tools: { register: (def: Tool) => { tools.set(def.name, def); return () => {} } },
    get: (name: string) => (name === 'workspaceRegistry' ? host.ctx.get(name) : base.get(name)),
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('workspaceRegistry')) mount = () => { callback({}) }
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
    bindings: workspaceBindings, keyOf,
    /** 宿主建会话并发事件，这时还没挂到工作区上。 */
    create(id: string, meta: HostSessionMeta): Session {
      const session = hostSession(id, meta)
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
    /** 用户借这场对话在记忆页确认一条记忆还对：不是这场对话项目里的会被拦下。 */
    async confirm(session: Session, memoryId: string, workspacePath: string): Promise<{ ok: boolean; code?: string }> {
      const input = encodeMemoryCommand({ cmd: 'confirm', memoryId, layer: { kind: 'workspace', workspacePath } })
      return JSON.parse((await commands[0]!.handler({ rawInput: input.slice('/memory'.length), agent: agentOf(session) })).text!) as { ok: boolean; code?: string }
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

describe('一轮当中归属变了', () => {
  /** 甲上的工作区删掉后重建，两份记忆各有一条；在重建的工作区里开了一场对话，走过第一轮。 */
  async function rebuiltWorld() {
    const { memoryRoot, a } = await folders()
    const host = fakeWorkspaceHost('0.4.0')
    const old = host.createWorkspace(a)
    const p = await pluginOn(host, memoryRoot)
    const { id: oldMemory } = await p.save(p.open(old, 's-old', a), '旧工作区里的偏好')
    host.deleteWorkspace(old)
    const id = host.createWorkspace(a)
    const session = p.open(id, 's1', a)
    await p.send(session, 1)
    const key = (await p.keyOf(id))!
    expect((await p.save(session, '新工作区里的偏好')).workspacePath).toBe(key)
    return { memoryRoot, a, host, p, id, session, key, oldMemory }
  }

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
