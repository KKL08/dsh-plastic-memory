import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle, AgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { DreamAgentHost, DreamAgentInput, DreamAgentResult } from '../../capabilities/dream-agent.ts'
import { modelError, reportedTokens, type ReportedUsage } from '../../governance/semantic-scan.ts'
import type { DreamSessionRetention } from '../../retention.ts'
import { sourceKindOf, type RawEvent } from '../../session-log.ts'
import { DREAM_NOTICE_KIND, SNAPSHOT_SOURCE_KIND } from '../../snapshot-message.ts'
import type { MemoryLogger } from '../../store.ts'
import { formatValidity } from '../../validity.ts'

const PREFIX = 'plastic-dream-'
const TITLE = '记忆梦境 · Brewing Dreams'
const investigating = new WeakSet<Agent>()

/** 即使已归档、已释放或上次整理中断，也按同一前缀认梦境会话。 */
export function isDreamSession(id: string): boolean {
  return id.startsWith(PREFIX)
}

interface Workspace {
  id: string
  title: string
  sessionIds: readonly string[]
  setTitle(title: string): Promise<void>
  attachSession(id: string): Promise<void>
  detachSession(id: string): Promise<void>
}
interface Registry {
  resolveBySession?(id: string): Workspace | undefined
  create(path: string, title: string): Promise<Workspace>
  findByMainDirectory(path: string): Promise<readonly Workspace[]>
  insertBefore(id: string): Promise<unknown>
  environments: { mainDirectory(id: string): string }
  archivedSessionIds: readonly string[]
  archiveSession(id: string): Promise<void>
}
interface Query {
  filterSessions(filters: { kind: 'id'; values: string[] }[]): Promise<{ header: { id: SessionId; createdAt: number } }[]>
  readSession(id: string): Promise<{ events: RawEvent[] }>
}
interface Status {
  mark(id: string, action: { type: 'acknowledge'; throughTurn: number }): Promise<void>
}

// 下界宿主没有工具根和请求结束事件，只声明调查用到的部分。
interface ToolSource {
  get(name: string, scope?: object): ToolDefinition | undefined
  getAll(scope?: object): readonly ToolDefinition[]
}
interface ToolRoot extends ToolSource {
  include(source: ToolSource): () => void
  register(tool: ToolDefinition): () => void
}
const toolsOf = (ctx: Context) => ctx.tools as Context['tools'] & ToolSource & { setRoot(root: ToolRoot): () => void }

type Retry = { kind: 'retry' } | undefined
type Finish = { usage?: ReportedUsage; reason: Extract<StreamChunk, { type: 'finish' }>['reason'] }
interface Requests {
  on(name: 'agent/request-finish', fn: (event: Finish, next: () => Promise<Retry>) => Promise<Retry>, options: { prepend: true }): void
}

function services(ctx: Context) {
  const agents = ctx.get('agents')
  const registry = ctx.get('workspaceRegistry') as Registry | undefined
  const title = ctx.get('sessionTitle') as { rename(session: Session, title: string): void } | undefined
  const tools = toolsOf(ctx)
  if (typeof agents?.create !== 'function' || typeof registry?.create !== 'function'
    || typeof registry.findByMainDirectory !== 'function' || typeof registry.archiveSession !== 'function'
    || typeof registry.environments?.mainDirectory !== 'function' || typeof title?.rename !== 'function'
    || typeof tools?.setRoot !== 'function' || typeof tools.guard !== 'function'
    || typeof tools.register !== 'function' || typeof tools.getAll !== 'function') return
  return { agents, registry, title }
}

// 根直接读宿主交来的注册表。再从作用域读工具会绕回这个根。
function installRoot(ctx: Context, names: Set<string>) {
  let source: ToolSource
  return toolsOf(ctx).setRoot({
    include(registry) {
      source = registry
      return () => {}
    },
    register() { throw new Error('梦境工具只在会话创建时注册') },
    get: (name, scope) => names.has(name) ? source.get(name, scope) : undefined,
    getAll: scope => source.getAll(scope).filter(tool => names.has(tool.name)),
  })
}

const COMPUTER_USE = 'computer-use:dsh-cua'

// 创建和切换预设时都可能加进电脑操作说明，等各插件组装完再置空。
function muteComputerUse(ctx: Context) {
  return ctx.on('system-prompt/assemble', async (_, _context, next) => {
    const assembly = await next()
    const sections = assembly.sections.map(s => s.name === COMPUTER_USE ? { ...s, text: '' } : s)
    return { ...assembly, sections }
  }, { prepend: true })
}

/** 恢复的实例只供追问。重载时先卸下自己装的根，新的监听器再接管已打开的实例。 */
export function installDreamSessionIsolation(ctx: Context): void {
  if (typeof toolsOf(ctx).setRoot !== 'function') return
  ctx.inject(['agents'], child => {
    const locked = new Map<Agent, (() => void)[]>()
    const lock = (agent: Agent) => {
      if (!isDreamSession(agent.id) || investigating.has(agent) || locked.has(agent)) return
      const c = agent.ctx
      const ended = '这场整理已经结束，这里不能再改记忆；要改请在项目里开新对话。'
      locked.set(agent, [
        installRoot(c, new Set()), c.tools.guard(() => ended), muteComputerUse(c),
        c.systemPrompt.section({
          name: 'plastic-memory:dream-ended', order: c.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
          text: () => ended,
        }),
      ])
    }
    child.on('agent/created', ({ agent }): undefined => { lock(agent) }, { global: true })
    child.on('agent/disposed', ({ agent }) => { locked.delete(agent) }, { global: true })
    for (const agent of child.agents.list()) lock(agent)
    return () => {
      for (const disposers of locked.values()) for (const dispose of disposers) dispose()
    }
  })
}

async function prepareWorkspace(registry: Registry, cwd: string) {
  await mkdir(cwd, { recursive: true, mode: 0o700 })
  const existing = await registry.findByMainDirectory(cwd)
  const workspace = await registry.create(cwd, TITLE)
  if (!existing.length) {
    await registry.insertBefore(workspace.id)
    if (workspace.title !== TITLE) await workspace.setTitle(TITLE)
  }
  return workspace
}

/** 只留最近 keep 场，用户接手的和仍在跑的另留。 */
async function archiveOld(ctx: Context, registry: Registry, workspace: Workspace, keep: number, log: MemoryLogger) {
  const archived = new Set(registry.archivedSessionIds)
  const ids = workspace.sessionIds.filter(id => isDreamSession(id) && !archived.has(id))
  if (ids.length <= keep) return
  const query = ctx.get('sessionQuery') as Query
  const records = await query.filterSessions([{ kind: 'id', values: ids }])
  records.sort((a, b) => b.header.createdAt - a.header.createdAt)
  for (const { header: { id } } of records.slice(keep)) {
    if (ctx.get('agents')!.get(id)?.status === 'running') continue
    try {
      const { events } = await query.readSession(id)
      if (!events.some(event => sourceKindOf(event) === 'user')) await registry.archiveSession(id)
    } catch (error) {
      log.warn('[plastic-memory] 归档梦境会话失败', error)
    }
  }
}

function notice(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SNAPSHOT_SOURCE_KIND, form: 'notice', notice: DREAM_NOTICE_KIND, summary: '核对记忆并提交整理计划' },
  })
}

type Outcome = Extract<DreamAgentResult, { kind: 'ended' }>['outcome']

function investigation(input: DreamAgentInput) {
  const names = new Set(input.tools.map(tool => tool.name))
  let throughTurn = 0
  let outcome: Outcome | undefined
  let stopBeforeRequest = false
  const atLimit = () => stopBeforeRequest || input.shouldStop?.()
  function setup(c: Context, agent: Agent) {
    investigating.add(agent)
    const cancel = () => {
      outcome = 'limit'
      agent.cancel({ kind: 'hook', reason: '调查达到上限' })
    }
    for (const { name, description, parameters, execute } of input.tools) {
      c.tools.register({
        name, description, parameters,
        output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value as string }] },
        execute: (args, exec) => execute(args, { signal: exec.signal, concludeTurn: () => exec.concludeTurn() }),
      })
    }
    installRoot(c, names)
    c.tools.guard(({ name }) => names.has(name) ? input.guard(name) : '请使用本场整理提供的工具。')
    const prompt = c.systemPrompt
    prompt.section({ name: 'deployment:persona-prefix', order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'), interpolate: false, text: () => input.system })
    prompt.suppressRuntimeContext()
    muteComputerUse(c)
    const requests = c as unknown as Requests
    requests.on('agent/request-finish', async ({ usage, reason }, next) => {
      const stop = input.onRequest(usage ? reportedTokens(usage) ?? 0 : 0)
      if (stop === 'pre-step') stopBeforeRequest = true
      // 同一步重发不经过 pre-step，且下游会先等待退避。越线就直接保留响应，交给宿主执行工具。
      if (!stop) {
        const action = await next()
        if (action?.kind === 'retry') return action
      }
      if (reason.kind === 'error') outcome ??= modelError(Object.assign(new Error(reason.failure.message), { code: reason.failure.code }))
      return undefined
    }, { prepend: true })
    c.on('agent/pre-step', async (_, next) => {
      if (!atLimit()) return next()
      cancel()
      return { kind: 'reject' }
    })
    c.on('session/event', (session, event) => {
      if (session !== agent.session || event.type !== 'turn/end') return
      const { turn, reason } = event.data
      // 用户可能已经排入下一轮，只确认到封存计划的这一轮。
      if (!throughTurn && input.submitted()) throughTurn = turn
      if (reason.kind === 'aborted') outcome = reason.reason.kind === 'user' ? 'user' : outcome ?? 'cancelled'
      if (reason.kind === 'error') outcome ??= modelError(Object.assign(new Error(reason.error.message), { code: reason.error.code }))
    })
  }
  async function send(agent: Agent) {
    const abort = () => agent.cancel({ kind: 'hook', reason: '整理中断' })
    const timer = setTimeout(() => {
      outcome = 'limit'
      agent.cancel({ kind: 'hook', reason: '调查时间已到' })
    }, input.timeoutMs)
    input.signal.addEventListener('abort', abort)
    try {
      if (input.signal.aborted) return 'cancelled'
      agent.followup(notice(input.prompt))
      await agent.whenIdle()
      if (!outcome && !atLimit() && !input.submitted() && !input.signal.aborted) {
        const reminder = input.reminder()
        if (reminder) {
          agent.followup(notice(reminder))
          await agent.whenIdle()
        }
      }
      if (input.signal.aborted) return 'cancelled'
      // 用户停止或模型出错的可能是排队的追问，上一轮已经封存的提交仍然有效。
      if (input.submitted()) return 'submitted'
      return outcome ?? (atLimit() ? 'limit' : 'unsubmitted')
    } finally {
      clearTimeout(timer)
      input.signal.removeEventListener('abort', abort)
    }
  }
  return { setup, names, send, throughTurn: () => throughTurn }
}

/** 独立工作区里一场一实例。只有发起前的宿主准备失败能回退，账本写入失败照常抛给治理层。 */
export function createDreamAgentHost(ctx: Context, localStateDir: string, log: MemoryLogger,
  retention: () => { mode: DreamSessionRetention; kept: number }): DreamAgentHost {
  return {
    isAvailable: () => services(ctx) !== undefined,
    async investigationSessionStatus(sessionId) {
      try {
        const registry = ctx.get('workspaceRegistry') as Registry | undefined
        if (registry?.archivedSessionIds.includes(sessionId)) return { isArchived: true }
        // 解除挂载也会移出登记。和宿主删除时一样，再核对活动会话和持久化记录。
        if (!registry?.resolveBySession || registry.resolveBySession(sessionId)) return {}
        const sessions = ctx.get('sessions') as { get(id: string): unknown } | undefined
        if (!sessions || sessions.get(sessionId) !== undefined) return {}
        const persistence = ctx.get('sessionPersistence') as { stat(id: string): Promise<unknown> } | undefined
        if (persistence?.stat && await persistence.stat(sessionId) === undefined) return { isGone: true }
      } catch {
        // 宿主还没就绪或读不到记录时，报告省略状态。
      }
      return {}
    },
    async run(input) {
      const host = services(ctx)
      if (!host) return { kind: 'not-started', reason: 'unavailable' }
      const { agents, registry, title } = host
      const sessionId = `${PREFIX}${input.runId}-${input.batch}` as SessionId
      const cwd = join(localStateDir, 'dreams-workspace')
      const task = investigation(input)
      let workspace: Workspace | undefined
      let handle: AgentHandle | undefined
      let started = false
      try {
        try {
          workspace = await prepareWorkspace(registry, cwd)
          const { provider, model, reasoningEffort } = input.model
          handle = await agents.create({
            sessionId, meta: { cwd }, setup: task.setup,
            agentOptions: { provider, model, reasoningEffort: reasoningEffort as AgentOptions['reasoningEffort'] },
          })
          if (input.signal.aborted) return { kind: 'not-started', reason: 'cancelled' }
          const { agent } = handle
          const visible = toolsOf(agent.ctx).getAll(agent)
          if (visible.length !== task.names.size || visible.some(t => !task.names.has(t.name))) {
            return { kind: 'not-started', reason: 'tool-mismatch' }
          }
          await workspace.attachSession(sessionId)
          const suffix = input.batch > 1 ? ` (${input.batch})` : ''
          title.rename(agent.session, `${input.projectName ?? '全局'} · ${formatValidity(Date.now()).slice(5)}${suffix}`)
        } catch (error) {
          log.warn('[plastic-memory] 创建梦境会话失败', error)
          return { kind: 'not-started', reason: 'session-setup' }
        }
        await input.onStart(sessionId)
        started = true
        const outcome = await task.send(handle.agent)
        const throughTurn = task.throughTurn()
        return {
          kind: 'ended', sessionId, outcome,
          async acknowledge(hasPending) {
            if (hasPending || outcome !== 'submitted') return
            const status = ctx.get('sessionStatus') as Status | undefined
            try {
              await status?.mark?.(sessionId, { type: 'acknowledge', throughTurn })
            } catch (error) {
              log.warn('[plastic-memory] 将梦境会话标为已读失败', error)
            }
          },
        }
      } finally {
        if (handle && workspace) {
          try {
            if (!started && workspace.sessionIds.includes(sessionId)) await workspace.detachSession(sessionId)
          } finally {
            await handle.dispose()
          }
          const { mode, kept } = retention()
          if (mode !== 'all') await archiveOld(ctx, registry, workspace, mode === 'archive' ? 0 : kept, log).catch((error: unknown) => {
            log.warn('[plastic-memory] 读取待归档的梦境会话失败', error)
          })
        }
      }
    },
  }
}
