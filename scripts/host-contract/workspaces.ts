/**
 * 项目记忆跟着工作区走：在真实宿主上换主文件夹、移出文件夹、删工作区、原址重建，每一步都查同一件事——
 * 模型看到的快照带的是哪个项目的记忆，和这一轮保存进了哪个项目，两边得是同一个键。重建之后再发界面的切换命令，换回旧的那份。不调模型。
 * 对话按宿主的真实顺序建：先建会话，再挂到工作区的账上，再发第一轮。
 * 宿主不能按对话查工作区时（0.4.0 之前）改查另一组：照旧按目录认，不生成对照文件，也不改别的宿主留下的。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createSystemMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { WorkspaceBinding } from '../../src/base/shapes.ts'
import { memoryCommandResultSchema } from '../../src/gui/contract.ts'
import { lastVisibleSnapshot } from '../../src/snapshot-message.ts'
import { GLOBAL_DIR, isReservedFileName, workspaceDirName } from '../../src/storage/paths.ts'
import type { WorkspaceBindingTable } from '../../src/storage/sidecar.ts'
import type { AgentHandle, Agents, DecisionLike, Exec } from './verify-plugin.ts'

/** 存过的一条项目记忆：正文，和保存时返回的项目键。 */
export interface SavedMemory { content: string; projectKey: string | undefined }

/** 快照里「本项目记忆」那行写的目录名；这份快照没带项目，或一条记忆都没有时为 undefined。 */
export function projectDirOf(snapshot: string): string | undefined {
  const path = /^- 本项目记忆：(.+)$/m.exec(snapshot)?.[1]
  return path === undefined ? undefined : basename(dirname(path))
}

/** 检索结果里引到了哪几场对话的原话，去重、按 id 排。 */
export function quotedSessions(dialogueText: string | undefined): string[] {
  return [...new Set([...(dialogueText ?? '').matchAll(/〔引用 ([^#〕]+)#/g)].map(([, id]) => id!))].sort()
}

/**
 * 一步里对不上的地方，空数组即通过：保存进的项目是预期的那个；快照带的项目目录和保存进的是同一个项目；
 * 快照里有这个项目此前存的（known），没有别的项目存的。saved 是到这时为止存过的全部。
 */
export function stepProblems({ snapshot, savedIn, expected, known, saved }: {
  snapshot: string | undefined; savedIn: string | undefined; expected: string; known: readonly SavedMemory[]; saved: readonly SavedMemory[]
}): string[] {
  const problems = savedIn === expected ? [] : [`保存进了 ${savedIn}，应是 ${expected}`]
  if (snapshot === undefined) return [...problems, '会话里没有快照']
  const shownDir = projectDirOf(snapshot)
  const savedDir = savedIn === undefined ? undefined : workspaceDirName(savedIn)
  if (shownDir !== savedDir) problems.push(`快照带的是 ${shownDir} 的项目记忆，保存进了 ${savedDir}`)
  const missing = known.filter(m => m.projectKey === expected && !snapshot.includes(m.content))
  if (missing.length > 0) problems.push(`快照里缺：${missing.map(m => m.content).join('、')}`)
  const foreign = saved.filter(m => m.projectKey !== expected && snapshot.includes(m.content))
  if (foreign.length > 0) problems.push(`快照里有别的项目的：${foreign.map(m => m.content).join('、')}`)
  return problems
}

export interface HostWorkspace { readonly id: string; readonly defaultEnvironmentId?: string; attachSession(sessionId: string): Promise<void> }
/** 宿主工作区登记表里用户能做的几个动作（@deepseek-ai/dsh-workspace）。换文件夹和按对话查 0.4.0 起才有。 */
export interface HostRegistry {
  create(path: string): Promise<HostWorkspace>
  delete(id: string): Promise<boolean>
  resolveBySession?(sessionId: string): HostWorkspace | undefined
  environments?: { setResources(id: string, resources: ReadonlyArray<{ kind: 'dir'; path: string }>): Promise<unknown> }
}

/** 走一轮要用到的宿主上下文。 */
export interface TurnContext { get(name: string): unknown; waterfall(name: string, ...args: unknown[]): Promise<unknown> }

/** 一步里交给 act 的东西：模型这时看得到的最后一份快照、工具调用的上下文、用户这句话在会话日志里的序号。 */
export interface TurnStep { snapshot: string | undefined; exec: Exec; saidSeq: number }

/**
 * 照宿主的顺序写一轮：开轮、走发送点、开步、系统提示词（第一轮）、这一步的消息，做 act，再收尾。不调模型。
 */
export async function takeTurn<T>(ctx: TurnContext, agent: AgentHandle['agent'], turn: number, text: string, act: (step: TurnStep) => Promise<T>): Promise<T> {
  const { session } = agent
  const said = createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
  const signal = new AbortController().signal
  session.append('turn/start', { turn })
  const decision = await ctx.waterfall('agent/pre-step', { agent, messages: [said], turn, step: 1, signal }, async () => ({ kind: 'enter', messages: [said] })) as DecisionLike
  if (decision.kind !== 'enter') throw new Error(`宿主没放行这一步：${decision.kind}`)
  session.append('step/start', { turn, step: 1 })
  if (turn === 1) session.append('system/message', { turn, step: 1, message: createSystemMessage('契约用例的系统提示词') }, { surfaceOp: 'append' })
  let saidSeq = -1
  for (const message of decision.messages ?? []) {
    const { seq } = session.append('user/message', message, { surfaceOp: 'append' })
    if (message.source.kind === 'user') saidSeq = seq
  }
  const visible = session.deriveMessages() as unknown as Parameters<typeof lastVisibleSnapshot>[0]
  const result = await act({ snapshot: lastVisibleSnapshot(visible), exec: { agent, signal } as unknown as Exec, saidSeq })
  session.append('step/end', { turn, step: 1 })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
  return result
}

export interface WorkspaceCaseDeps {
  ctx: TurnContext
  call(tool: string, args: unknown, exec: Exec): Promise<unknown>
  /** 借一场在 cwd 里的对话执行一行 `/memory …`，和界面同一条路。宿主没有这个命令时返回原因。 */
  runCommand(cwd: string, line: string): Promise<{ kind: string; text?: string } | string>
  attempt(id: string, fn: () => Promise<{ ok: boolean; detail: string }>): Promise<void>
  /** 建一个真实的文件夹，返回解析过软链接的路径。 */
  mkFolder(label: string): string
  memoriesRoot: string
  bindings: Pick<WorkspaceBindingTable, 'update'>
  /** 停用再启用插件，和用户重启宿主时一样：登记表里已经有工作区。 */
  reloadPlugin(): Promise<void>
  /** 宿主版本号，用来核对它该不该能按对话查工作区。 */
  hostVersion: string
}

/** 原话检索里共用的词：哪几场对话说过它，由各条用例自己定。 */
const QUOTE_WORD = 'workspacequoteprobe'
/** 等一场对话的原话收进库的上限：插件最多每 60 秒按宿主的会话清单对一次账。 */
const QUOTE_WAIT_MS = 75_000
const QUOTE_POLL_MS = 2_000

/** 不看补丁号和预发布号：0.4 起宿主能按对话查工作区。 */
export const isAtLeast04 = (version: string) => {
  const [major = 0, minor = 0] = version.split('.').map(Number)
  return major > 0 || minor >= 4
}

export async function runWorkspaceCases({ ctx, call, runCommand, attempt, mkFolder, memoriesRoot, bindings, reloadPlugin, hostVersion }: WorkspaceCaseDeps): Promise<void> {
  const registry = ctx.get('workspaceRegistry') as HostRegistry | undefined
  const agents = ctx.get('agents') as Agents | undefined
  if (registry === undefined || agents === undefined) throw new Error(`宿主缺服务 workspaceRegistry=${registry !== undefined} agents=${agents !== undefined}`)
  const tracksSessions = registry.resolveBySession !== undefined
  // 走哪一组由宿主给不给这个查询定。新宿主改了名，这里先红，不会悄悄落到旧宿主那一组
  await attempt('WORKSPACE-SESSION-LOOKUP', async () => ({
    ok: tracksSessions === isAtLeast04(hostVersion), detail: `host=${hostVersion} resolveBySession=${tracksSessions}`,
  }))

  // 一条记忆都没有时快照只有一句冷启动的话，不写项目目录。放一条全局记忆，每份快照就都写着它带的是哪个项目
  mkdirSync(join(memoriesRoot, GLOBAL_DIR), { recursive: true })
  writeFileSync(join(memoriesRoot, GLOBAL_DIR, 'workspace-cases.md'), '---\nname: 工作区用例的全局记忆\ntype: preference\n---\n\n每份快照都带着这条全局记忆\n')

  const saved: SavedMemory[] = []
  const open: AgentHandle[] = []

  /** 一场对话。每一轮照宿主的顺序写日志（takeTurn）。 */
  class Conversation {
    readonly id: string
    private readonly agent: AgentHandle['agent']
    private readonly isSubagent: boolean
    private turn = 0
    /** 第一轮开始时已经存过的条数：快照从那时冻结，之后存的不要求在里面。 */
    private knownCount = 0
    constructor(handle: AgentHandle, isSubagent: boolean) {
      this.agent = handle.agent
      this.isSubagent = isSubagent
      this.id = handle.agent.id
    }

    /** 开一轮、说一句话，在这一轮里做 act，再收尾。snapshot 是模型这时看得到的最后一份快照。 */
    async say<T>(text: string, act: (snapshot: string | undefined, exec: Exec) => Promise<T>): Promise<T> {
      const turn = ++this.turn
      if (turn === 1) this.knownCount = saved.length
      return takeTurn(ctx, this.agent, turn, text, ({ snapshot, exec }) => act(snapshot, exec))
    }

    /** 走一轮：快照带的和保存进的都是 expected 这个项目。返回这一步对不上的地方。 */
    step(expected: string): Promise<string[]> {
      // 带序号和冒号，任何一条都不会是另一条的一部分
      const content = `工作区探针 ${saved.length + 1}：由 ${this.id} 存下`
      return this.say('记一下', async (snapshot, exec) => {
        const known = saved.slice(0, this.knownCount)
        // 用户说的偏好整条带进快照。子 agent 不能写偏好、不能填用户明说，也不能用 force 越过相近检查
        const kind = this.isSubagent ? { type: 'knowledge', sourceMode: 'agent-inferred' } : { type: 'preference', sourceMode: 'user-explicit', force: true }
        const result = await call('memory_save', {
          action: 'create', scope: 'workspace', ...kind, tags: [], name: content, summary: content, content,
        }, exec) as { kind: string; record?: { workspacePath?: string } }
        if (result.kind !== 'saved') return [`没存下：${JSON.stringify(result).slice(0, 200)}`]
        const savedIn = result.record?.workspacePath
        // 子 agent 存的要等父对话确认，别的对话的快照里没有。刚存的这条不会在冻结的快照里，不用从 saved 里剔
        if (!this.isSubagent) saved.push({ content, projectKey: savedIn })
        return stepProblems({ snapshot, savedIn, expected, known, saved })
      })
    }

    /** 走一轮，只看快照不保存：带的是 expected 这个项目，没有别的项目存的。 */
    look(expected: string): Promise<string[]> {
      return this.say('看一眼', async snapshot => stepProblems({ snapshot, savedIn: expected, expected, known: saved.slice(0, this.knownCount), saved }))
    }

    /** 说一句带检索词的话，给别的对话来搜。 */
    async quote(): Promise<void> {
      await this.say(`${QUOTE_WORD} 这场对话说过的话`, async () => {})
    }

    /**
     * 搜过往对话的原话，返回搜到了哪几场对话的。expected 是搜得到的那几场：等它们都收进库再比，
     * 这时别的没搜到才说明是不让看，不是还没收。同一场对话里给过的原话不再给第二次，所以一场对话只搜一次，几次轮询的结果合起来算。
     */
    async search(expected: readonly string[]): Promise<string[]> {
      const deadline = Date.now() + QUOTE_WAIT_MS
      const found = new Set<string>()
      for (;;) {
        // 每次另开一轮：同一轮里连着搜有次数上限
        await this.say('以前说过什么', async (_snapshot, exec) => {
          const { dialogueText } = await call('memory_search', { query: QUOTE_WORD, source: 'dialogue' }, exec) as { dialogueText?: string }
          for (const id of quotedSessions(dialogueText)) found.add(id)
        })
        if (expected.every(id => found.has(id)) || Date.now() >= deadline) return [...found].sort()
        await new Promise(resolve => setTimeout(resolve, QUOTE_POLL_MS))
      }
    }
  }

  /** 建会话，这时还没挂到任何工作区上。给了 parent 的是它派出的子 agent，会话头和宿主写的一样。 */
  const start = async (cwd: string, { id = randomUUID(), parent }: { id?: string; parent?: Conversation } = {}): Promise<Conversation> => {
    const delegation = parent && { parentSession: parent.id, isSeeded: false, origin: 'subagent' as const, delegationDepth: 1 }
    const handle = await agents.create({ sessionId: id, meta: { cwd, ...delegation } })
    open.push(handle)
    return new Conversation(handle, parent !== undefined)
  }
  /** 在工作区里开对话：先建，后挂。 */
  const startIn = async (workspace: HostWorkspace, cwd: string): Promise<Conversation> => {
    const conversation = await start(cwd)
    await workspace.attachSession(conversation.id)
    return conversation
  }
  /** 换成这几个文件夹，第一个是主文件夹。 */
  const setFolders = async (workspace: HostWorkspace, ...folders: string[]): Promise<void> => {
    await registry.environments!.setResources(workspace.defaultEnvironmentId!, folders.map(path => ({ kind: 'dir', path })))
  }
  /** 像界面那样发切换命令：让这个工作区改用 projectKey 这份记忆。结果不是 expected（换成了，或拒绝的原因）时返回对不上的地方。 */
  const switchTo = async (workspace: HostWorkspace, folder: string, projectKey: string, expected: 'done' | 'stale'): Promise<string[]> => {
    const ran = await runCommand(folder, `/memory switch-project ${JSON.stringify({ workspaceId: workspace.id, projectKey })}`)
    if (typeof ran === 'string') throw new Error(ran)
    const result = memoryCommandResultSchema.parse(JSON.parse(ran.text ?? ''))
    const outcome = result.ok ? 'done' : result.code
    return outcome === expected ? [] : [`切换的结果是 ${ran.text}，应是 ${expected}`]
  }
  /** 一个项目的记忆目录里现在的记忆文件，文件名和全文；索引不算。 */
  const memoryFiles = (projectKey: string): string[] => {
    const dir = join(memoriesRoot, workspaceDirName(projectKey))
    return readdirSync(dir).filter(file => file.endsWith('.md') && !isReservedFileName(file)).sort().map(file => `${file}\n${readFileSync(join(dir, file), 'utf8')}`)
  }
  const forkedKey = (folder: string, workspace: HostWorkspace) => `${folder}#${workspace.id.slice(0, 8)}`

  /** 一条用例：逐步记下对不上的地方，全部走完再下结论。会话用完就卸下。 */
  const run = (id: string, fn: (check: (label: string, problems: string[] | Promise<string[]>) => Promise<void>) => Promise<void>) => attempt(id, async () => {
    const steps: Array<{ label: string; problems: string[] }> = []
    try {
      await fn(async (label, problems) => { steps.push({ label, problems: await problems }) })
    } finally {
      for (const handle of open.splice(0)) await handle.dispose()
    }
    return {
      ok: steps.length > 0 && steps.every(s => s.problems.length === 0),
      detail: steps.map(s => `${s.label}=${s.problems.length === 0 ? '对' : s.problems.join('；')}`).join(' | '),
    }
  })
  const expectSame = (actual: readonly string[], expected: readonly string[]): string[] =>
    JSON.stringify(actual) === JSON.stringify([...expected].sort()) ? [] : [`搜到 ${JSON.stringify(actual)}，应是 ${JSON.stringify(expected)}`]

  if (!tracksSessions) {
    await run('WORKSPACE-OLD-HOST', async check => {
      const bindingsDir = join(memoriesRoot, '.state', 'workspace-bindings')
      const folder = mkFolder('old-host')
      const subfolder = mkFolder('old-host/src')
      const loose = mkFolder('old-host-loose')
      const workspace = await registry.create(folder)
      await check('工作区里的对话', (await startIn(workspace, folder)).step(folder))
      // 插件启动时登记表里已经有工作区、账上已经有对话
      await reloadPlugin()
      await check('重启插件后的新对话', (await startIn(workspace, folder)).step(folder))
      await check('子目录里没挂账的对话', (await start(subfolder)).step(folder))
      await check('没登记的目录', (await start(loose)).step(loose))
      await check('没有生成对照文件', existsSync(bindingsDir) ? [`有 ${readdirSync(bindingsDir).join(',')}`] : [])

      // 另一个能按对话查工作区的宿主共用这个记忆根，给同一个工作区留下了另起键的对照和两场对话的归属记录
      const [first, second] = [randomUUID(), randomUUID()]
      const key = forkedKey(folder, workspace)
      const at = Date.now()
      const row: WorkspaceBinding = {
        id: workspace.id, projectKey: key, mainFolder: folder, usage: [{ projectKey: key, mainFolder: folder }],
        sessions: [first, second].map(sessionId => ({ sessionId, recordedAt: at })), updatedAt: at,
      }
      await bindings.update(workspace.id, () => row)
      const read = () => readdirSync(bindingsDir).sort().map(file => {
        const path = join(bindingsDir, file)
        return `${file} ${statSync(path).ino} ${statSync(path).mtimeMs} ${readFileSync(path, 'utf8')}`
      })
      const before = read()
      await check('有别的宿主的对照时，新对话仍按目录', (await startIn(workspace, folder)).step(folder))
      await check('记录过归属的对话用记录里的项目', (await start(folder, { id: first })).step(key))
      const parent = await start(folder, { id: second })
      await check('记录过归属的另一场对话看得到上一场存的', parent.step(key))
      await check('它派出的子 agent 跟着它', (await start(folder, { parent })).step(key))
      await reloadPlugin()
      await check('再重启插件，新对话仍按目录', (await startIn(workspace, folder)).step(folder))
      await check('对照文件没有动过', before.length === 1 && JSON.stringify(read()) === JSON.stringify(before) ? [] : [`原有 ${before.length} 个，现在 ${read().length} 个，内容或修改时间变了`])
    })
    return
  }

  await run('WORKSPACE-MAIN-FOLDER-CHANGED', async check => {
    const [a, b] = [mkFolder('moved-a'), mkFolder('moved-b')]
    const workspace = await registry.create(a)
    const old = await startIn(workspace, a)
    await check('换之前', old.step(a))
    await setFolders(workspace, b, a)
    await check('换之后，旧对话', old.step(a))
    await check('换之后，在新主文件夹里新开的对话', (await startIn(workspace, b)).step(a))
  })

  await run('WORKSPACE-SESSION-OUTSIDE-MAIN-FOLDER', async check => {
    const [a, b, c] = [mkFolder('outside-a'), mkFolder('outside-b'), mkFolder('outside-c')]
    const workspace = await registry.create(a)
    await check('在第一个主文件夹里', (await startIn(workspace, a)).step(a))
    await setFolders(workspace, b, a)
    const talked = await startIn(workspace, b)
    await check('在第二个主文件夹里', talked.step(a))
    const untouched = await startIn(workspace, b)
    await setFolders(workspace, c, b, a)
    await check('主文件夹又换走，聊过的对话', talked.step(a))
    await check('主文件夹又换走，这时才发第一轮的对话', untouched.step(a))
  })

  await run('WORKSPACE-FOLDER-REMOVED', async check => {
    const [a, b] = [mkFolder('removed-a'), mkFolder('removed-b')]
    const workspace = await registry.create(a)
    const old = await startIn(workspace, a)
    await check('移出之前', old.step(a))
    await setFolders(workspace, b, a)
    await setFolders(workspace, b)
    await check('移出之后，目录在移出的文件夹里的旧对话', old.step(a))
    await check('移出之后，新开的对话', (await startIn(workspace, b)).step(a))
  })

  /** 一个工作区里有三场对话：一场说过检索词，一场搜得到它，剩下一场留到删掉工作区之后再搜。 */
  const deleted = async (check: (label: string, problems: string[] | Promise<string[]>) => Promise<void>, folder: string) => {
    const workspace = await registry.create(folder)
    const speaker = await startIn(workspace, folder)
    await check('删之前', speaker.step(folder))
    await speaker.quote()
    const searcher = await startIn(workspace, folder)
    await check('删之前，另一场对话', searcher.step(folder))
    await check('删之前搜得到原话', expectSame(await searcher.search([speaker.id]), [speaker.id]))
    const later = await startIn(workspace, folder)
    await check('删之前，第三场对话', later.step(folder))
    if (!await registry.delete(workspace.id)) throw new Error('宿主没删掉工作区')
    return { workspace, speaker, later }
  }

  await run('WORKSPACE-DELETED', async check => {
    const folder = mkFolder('deleted')
    const { speaker, later } = await deleted(check, folder)
    await check('删之后，旧对话', later.step(folder))
    await check('删之后，旧对话仍搜得到原话', expectSame(await later.search([speaker.id]), [speaker.id]))
    await check('删之后，在原文件夹里新开的不属于工作区的对话', (await start(folder)).step(folder))
  })

  await run('WORKSPACE-REBUILT', async check => {
    const folder = mkFolder('rebuilt')
    const { workspace, speaker, later } = await deleted(check, folder)
    const rebuilt = await registry.create(folder)
    await check('重建的是新工作区', rebuilt.id === workspace.id ? ['id 没变'] : [])
    const key = forkedKey(folder, rebuilt)
    const first = await startIn(rebuilt, folder)
    await check('重建后第一场对话，看不到旧记忆', first.step(key))
    const second = await startIn(rebuilt, folder)
    await check('重建后第二场对话，只看到第一场存的', second.step(key))
    await second.quote()
    await check('重建后只搜得到自己的原话', expectSame(await first.search([second.id]), [second.id]))
    await check('被删工作区的旧对话', later.step(folder))
    await check('被删工作区的旧对话只搜得到自己的原话', expectSame(await later.search([speaker.id]), [speaker.id]))

    const replaced = memoryFiles(key)
    const own = saved.filter(m => m.projectKey === key)
    await check('切换前，重建后两场对话存的都在自己的键下',
      own.length === 2 && replaced.length === 2 && own.every(m => replaced.some(file => file.includes(m.content))) ? [] : [`存过 ${own.length} 条，目录里有 ${replaced.length} 个文件`])
    await check('切换到原来那份', switchTo(rebuilt, folder, folder, 'done'))
    const switched = await startIn(rebuilt, folder)
    await check('切换后新开的对话，看得到旧记忆', switched.step(folder))
    await check('切换后搜得到旧对话的原话，重建后说过的也还搜得到', expectSame(await switched.search([speaker.id, second.id]), [speaker.id, second.id]))
    await check('换下来的那份一个文件都没动', JSON.stringify(memoryFiles(key)) === JSON.stringify(replaced) ? [] : [`原有 ${replaced.length} 个，现在 ${memoryFiles(key).length} 个，或内容变了`])
  })

  await run('WORKSPACE-REBUILT-AFTER-MOVE', async check => {
    const [a, b] = [mkFolder('moved-rebuilt-a'), mkFolder('moved-rebuilt-b')]
    await check('乙不属于工作区时', (await start(b)).step(b))
    const workspace = await registry.create(a)
    await check('在甲上', (await startIn(workspace, a)).step(a))
    await setFolders(workspace, b)
    const moved = await startIn(workspace, b)
    await check('搬到乙之后', moved.step(a))
    await moved.quote()
    if (!await registry.delete(workspace.id)) throw new Error('宿主没删掉工作区')
    const rebuilt = await registry.create(b)
    const first = await startIn(rebuilt, b)
    await check('在乙上重建，只看到乙自己的', first.step(b))
    const second = await startIn(rebuilt, b)
    await second.quote()
    await check('重建后只搜得到自己的原话', expectSame(await first.search([second.id]), [second.id]))
    await check('被删工作区的旧对话', moved.step(a))
    // 旧的那份不是在乙上建的，乙上又已经有记忆：不让换，两份都原样留着
    const [kept, former] = [memoryFiles(b), memoryFiles(a)]
    await check('乙上已有记忆，切换被拒', switchTo(rebuilt, b, a, 'stale'))
    await check('两份记忆的文件都没动', JSON.stringify([memoryFiles(b), memoryFiles(a)]) === JSON.stringify([kept, former]) ? [] : ['文件变了'])
    await check('被拒之后新开的对话，仍用乙自己的', (await startIn(rebuilt, b)).step(b))
  })

  // 换过主文件夹的工作区删掉后，在它最后的文件夹上重建；那里没存过记忆，才换得回原来那份
  await run('WORKSPACE-REBUILT-AFTER-MOVE-SWITCHED', async check => {
    const [a, b] = [mkFolder('moved-switched-a'), mkFolder('moved-switched-b')]
    const workspace = await registry.create(a)
    await check('在甲上', (await startIn(workspace, a)).step(a))
    await setFolders(workspace, b)
    const moved = await startIn(workspace, b)
    await check('搬到乙之后', moved.step(a))
    await moved.quote()
    if (!await registry.delete(workspace.id)) throw new Error('宿主没删掉工作区')
    const rebuilt = await registry.create(b)
    await check('重建的是新工作区', rebuilt.id === workspace.id ? ['id 没变'] : [])
    const first = await startIn(rebuilt, b)
    await check('在乙上重建，看不到旧记忆', first.look(b))
    await first.quote()
    const second = await startIn(rebuilt, b)
    await check('重建后只搜得到自己的原话', expectSame(await second.search([first.id]), [first.id]))
    const former = memoryFiles(a)
    await check('切换到原来那份', switchTo(rebuilt, b, a, 'done'))
    await check('切换没有搬动旧记忆', former.length === 2 && JSON.stringify(memoryFiles(a)) === JSON.stringify(former) ? [] : [`原有 ${former.length} 个，现在 ${memoryFiles(a).length} 个，或内容变了`])
    const switched = await startIn(rebuilt, b)
    await check('切换后新开的对话，看得到旧记忆', switched.step(a))
    await check('切换后搜得到旧对话的原话，重建后说过的也还搜得到', expectSame(await switched.search([moved.id, first.id]), [moved.id, first.id]))
  })

  await run('WORKSPACE-FOLDER-REUSED', async check => {
    const [a, b] = [mkFolder('reused-a'), mkFolder('reused-b')]
    const one = await registry.create(a)
    await check('工作区一在甲上', (await startIn(one, a)).step(a))
    await setFolders(one, b)
    const two = await registry.create(a)
    await check('甲上新建的工作区二', (await startIn(two, a)).step(forkedKey(a, two)))
    await check('工作区一还在用的那份，工作区二换不走', switchTo(two, a, a, 'stale'))
    await check('搬到乙的工作区一', (await startIn(one, b)).step(a))
    await check('工作区二的第二场对话', (await startIn(two, a)).step(forkedKey(a, two)))
  })

  await run('WORKSPACE-THIRD-ON-FOLDER', async check => {
    const [a, b] = [mkFolder('third-a'), mkFolder('third-b')]
    const one = await registry.create(a)
    await check('工作区一', (await startIn(one, a)).step(a))
    if (!await registry.delete(one.id)) throw new Error('宿主没删掉工作区')
    const two = await registry.create(a)
    const inTwo = await startIn(two, a)
    await check('重建的工作区二', inTwo.step(forkedKey(a, two)))
    await check('工作区二切换到工作区一那份', switchTo(two, a, a, 'done'))
    await check('换成用工作区一那份之后，新对话', (await startIn(two, a)).step(a))
    await check('换成用工作区一那份之后，开着的对话从下一轮起', inTwo.step(a))
    await setFolders(two, b)
    const three = await registry.create(a)
    await check('工作区二搬走后，在原处建的工作区三', (await startIn(three, a)).step(forkedKey(a, three)))
    await check('工作区二换上之后在用的那份，工作区三换不走', switchTo(three, a, a, 'stale'))
    await check('搬走的工作区二', (await startIn(two, b)).step(a))
  })
}
