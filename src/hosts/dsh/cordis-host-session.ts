import { randomUUID } from 'node:crypto'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CallContext, CallHandle, SaveDelegation } from '../../capabilities/call.ts'
import type { CallerIdentity, CommandContextHost } from '../../capabilities/caller-identity.ts'
import type { HostModelCatalog, HostModelRoute, ModelSource, SemanticLlm } from '../../capabilities/models.ts'
import type { ProjectAttribution, ProjectAttributor, SessionFacts, SessionProjectSource } from '../../capabilities/project-attribution.ts'
import type { HostSessionEntry, SessionLogs } from '../../capabilities/session-logs.ts'
import type { ToolResultLimit } from '../../capabilities/tool-result-limit.ts'
import { delegationDepthOf, inContextSeqsOf, resolveRootSessionId, subagentModeOf, type DelegationHeader, type ProjectionReader } from './cordis-session-reads.ts'
import { UNKNOWN_SESSION_ID } from '../../session-id.ts'
import type { RawEvent, SessionHeaderLike, SessionLog } from '../../session-log.ts'
import { createTurnAttribution, type TurnAttributionDeps } from '../../turn-attribution.ts'
import { logLine } from '../../secrets.ts'
import { isDreamSession } from './dream-session.ts'
import { hostSemanticLlm, type HostLlmService } from './host-llm.ts'

export interface CordisHostSessionDeps {
  /** 按名字查宿主服务：生产传 name => ctx.get(name)，测试传假查找。 */
  lookup: (name: string) => unknown
  logger: { warn(message: string): void }
  /** 认会话归哪个项目。 */
  attribution: Pick<ProjectAttributor, 'ofSession'>
  /**
   * 认出归属时交出认它用的会话事实和结果，暂定的也交；装配入口据此记会话归属对照。记忆页的命令认一次交一次；
   * 每一轮的定下来才交，沿用上一轮的不重交；预热的在已经有一轮定下之后就不交：晚回来的旧结果不能盖掉新的。
   */
  onAttributed?: (session: SessionFacts, attribution: ProjectAttribution) => void
  /** 对话的一轮定下归哪个项目时交出，见 TurnAttributionDeps.onSettled。 */
  onTurnSettled?: (session: object, attribution: ProjectAttribution) => void
  timers?: TurnAttributionDeps['timers']
}

/** 预热时凭这几种依据认出的只是暂定：对话这时多半还没挂到工作区的账上。 */
const PROVISIONAL_WHEN_PREWARMED: ReadonlySet<ProjectAttribution['basis']> = new Set(['primary-folder', 'session-folder', 'none'])

type SessionHeader = { id?: string; cwd?: string; delegationDepth?: number; parentSession?: string; origin?: string }

/** dsh-agent turnBoundary 投影里插件读的两个字段（宿主形状的子集）。 */
type TurnBoundaryState = { lastTurn?: number; openTurnStartSeq?: number | null }

/** sessionQuery.readSession 的最小契约：下界和钉版宿主都返回 header、继承前缀长度和全部事件。 */
type LogQuery = { readSession?(sessionId: string): Promise<{ session?: SessionHeaderLike; inheritedEventCount?: number; events?: RawEvent[] }> }

type HeaderQuery = { filterSessions?(filters: ReadonlyArray<{ kind: 'id'; values: readonly string[] }>): Promise<Array<{ header: DelegationHeader }>> }

/**
 * 适配器给出的对象：同时满足几组能力接口，外加只有接线层自己用的几样。
 * 服务缺席、键未注册、读取抛错时各方法自己退化（null、0、按一次性），同一会话同一类退化只警告一次。
 */
export interface CordisHostSession extends CallerIdentity, CommandContextHost<CallContext>, SessionLogs, ModelSource, ToolResultLimit, SessionProjectSource {
  /** 子会话是一次性还是持久型。 */
  modeOf(session: Session): SaveDelegation['mode']
  /** 记下见过的会话 header，根会话解析先查这里。 */
  remember(header: Partial<DelegationHeader> | undefined): void
  /** 按 id 读会话 header；读不到为 undefined。 */
  headerOf(sessionId: string): Promise<DelegationHeader | undefined>
  /** 对话一建出来就先认一次，已经挂在工作区上的早些建好对照、补上归属记录。结果不当这场对话的归属用，每一轮开头另认。 */
  prewarm(session: object): Promise<ProjectAttribution>
  /** 按对话 id 查它正在进行的这一轮已经定下的归属，见 TurnAttribution.of。 */
  turnAttributionOf(sessionId: string): ProjectAttribution | undefined
  /** 对话的一轮结束、对话结束时都调，见 TurnAttribution.endTurn。 */
  endTurn(session: object): void
}

/** DSH 的会话都用全局记忆。只在这里定：contextOf 填进上下文，装配入口另交给核心。 */
export const DSH_USES_GLOBAL = true

/** 从宿主的会话头取出认归属要的事实。 */
export const factsOf = (header: SessionHeader | undefined): SessionFacts => ({
  sessionId: header?.id, cwd: header?.cwd, parentSessionId: header?.parentSession, delegationDepth: header?.delegationDepth ?? 0,
})

/** 调用句柄就是宿主给工具的执行上下文，核心原样交回来，这里读它的 agent。 */
const agentOf = (call: CallHandle): ToolRunContext['agent'] => (call as ToolRunContext).agent

/**
 * 宿主会话适配器（cordis 宿主）。服务一律按调用经 lookup 探测、不进 inject：cordis 的 Context 是 proxy，
 * 未 inject 的服务名走属性访问会抛错，ctx.get 是安全查找、未注册返回 undefined；下面的 try/catch 防宿主行为变化。
 * 服务缺席（如不带 agent-loop 的 profile）、投影未注册、读取抛错都退化，但不能悄无声息：同一会话同一原因第一次退化时打 warn。
 */
export function createCordisHostSession(deps: CordisHostSessionDeps): CordisHostSession {
  const { logger, attribution } = deps
  const probe = <T>(name: string): T | undefined => {
    try {
      return deps.lookup(name) as T | undefined
    } catch {
      return undefined
    }
  }

  const warned = new WeakMap<object, Set<string>>()
  const warnOnce = (session: object, key: string, message: string) => {
    let keys = warned.get(session)
    if (keys === undefined) warned.set(session, keys = new Set())
    if (keys.has(key)) return
    keys.add(key)
    logger.warn(message)
  }

  // 有会话（memory_scan、借用会话的 /memory 命令）：用这个会话的模型。解析顺序对齐宿主 compaction 摘要器：
  // session.requestHeader()?.config（最近一次路由请求的配置）→ agent.options.provider/model；拿不到就是 null，
  // 体检和「让模型改」回 llm-unavailable——用户在那个会话里选的模型才是这次该用的。
  // 会话 id 由借用会话派生、不用原 id：宿主按原 id 会把这次请求当成那个对话的一轮（附带上传它的会话日志、往里追加事件），
  // 派生 id 查不到会话，这些都不发生；同一对话里的请求仍共用一个 id，路由和缓存照样认得。
  const llmOf = (call: CallHandle): SemanticLlm | null => {
    const agent = agentOf(call)
    const session = agent?.session as { header?: SessionHeader; requestHeader?: () => { config?: { provider?: string; model?: string } } | undefined } | undefined
    const routed = session?.requestHeader?.()?.config
    return hostSemanticLlm(probe<HostLlmService>('llm'), {
      provider: routed?.provider ?? agent?.options?.provider,
      model: routed?.model ?? agent?.options?.model,
      sessionId: session?.header?.id === undefined ? undefined : `plastic-memory-${session.header.id}`,
    })
  }

  // 无会话（自动体检）：用宿主的默认模型选择（agentDefaultModel 的当前选择：新建 agent 用它，
  // 用户在对话里换模型时它通常跟着变）。每次开跑现读、不缓存；服务缺席或读取抛错就是 null，自动体检记「模型用不了」。
  // 没有会话 id 可借，每次开跑另起一个，满足要求带会话头的提供方。
  const defaultLlm = (): SemanticLlm | null => {
    let route: HostModelRoute | undefined
    try {
      route = probe<{ currentSelection(): HostModelRoute }>('agentDefaultModel')?.currentSelection()
    } catch {
      return null
    }
    return hostSemanticLlm(probe<HostLlmService>('llm'), route && { ...route, sessionId: `plastic-memory-checkup-${randomUUID()}` })
  }

  // 无会话、按选中的模型（自动体检、梦境选了模型时）：同默认模型，每次另起一个派生的会话 id
  const llmForRoute = (route: Pick<HostModelRoute, 'provider' | 'model' | 'reasoningEffort'>): SemanticLlm | null =>
    hostSemanticLlm(probe<HostLlmService>('llm'), { ...route, sessionId: `plastic-memory-background-${randomUUID()}` })

  // 列模型：宿主 llm 服务的 listProviders / listModels / resolveModelInfo，缺一个就当没有
  const modelCatalog = (): HostModelCatalog | undefined => {
    const llm = probe<Partial<HostModelCatalog>>('llm')
    return typeof llm?.listProviders === 'function' && typeof llm.listModels === 'function' && typeof llm.resolveModelInfo === 'function'
      ? llm as HostModelCatalog
      : undefined
  }

  /**
   * 读不到 turnBoundary 投影一律 undefined：锚退回整会话，判发起方时按保存点找当轮，不把 0 当成轮起点。
   * 证据锚终点 = session.seq - 1（seq 是下一条事件的位置）。
   */
  const openTurnStartSeq = (session: Session): number | undefined => {
    let reason: string
    try {
      const projections = deps.lookup('sessionProjections') as ProjectionReader | undefined
      if (projections === undefined) {
        reason = 'sessionProjections service is absent'
      } else {
        const turn = projections.stateOf(session, 'turnBoundary') as TurnBoundaryState | undefined
        if (turn === undefined) reason = 'turnBoundary projection is not registered'
        else if (typeof turn.openTurnStartSeq === 'number') return turn.openTurnStartSeq
        else reason = `openTurnStartSeq is ${String(turn.openTurnStartSeq)} (no open turn)`
      }
    } catch (error) {
      reason = `projection read threw: ${String(error)}`
    }
    warnOnce(session, 'turn-anchor', `[plastic-memory] 会话 "${session.header.id}" 读不到 turnBoundary 投影，出处锚到整个会话：${reason}`)
    return undefined
  }

  /** 子会话的 mode：读不到按一次性。 */
  const modeOf = (session: Session): SaveDelegation['mode'] => {
    const { mode, fallback } = subagentModeOf(probe<ProjectionReader>('sessionProjections'), session)
    if (fallback !== undefined) {
      warnOnce(session, 'subagent-mode', `[plastic-memory] 会话 "${session.header.id}" 读不到 subagent 投影，按一次性子会话（one-shot）处理：${fallback}`)
    }
    return mode
  }

  /** 读 turnBoundary 投影的 lastTurn（宿主按事件增量折叠，不读日志）；读不到按没有。 */
  const hasEarlierTurns = (session: object): boolean => {
    try {
      const projections = deps.lookup('sessionProjections') as ProjectionReader | undefined
      return ((projections?.stateOf(session as Session, 'turnBoundary') as TurnBoundaryState | undefined)?.lastTurn ?? 0) > 1
    } catch {
      return false
    }
  }

  // 进程内见过的会话 header（委派三项宿主写入后不变）：根会话解析先查这里，查不到再问 sessionQuery
  const knownHeaders = new Map<string, DelegationHeader>()
  const remember = (header: Partial<DelegationHeader> | undefined) => {
    if (header?.id === undefined) return
    knownHeaders.set(header.id, { id: header.id, delegationDepth: header.delegationDepth, parentSession: header.parentSession })
  }
  /** 缓存优先，再问 sessionQuery（filterSessions 按 id，只读 header、不读事件）；读不到返回 undefined（根会话留空）。 */
  const headerOf = async (id: string): Promise<DelegationHeader | undefined> => {
    const known = knownHeaders.get(id)
    if (known !== undefined) return known
    try {
      const records = await probe<HeaderQuery>('sessionQuery')?.filterSessions?.([{ kind: 'id', values: [id] }])
      const header = records?.find(r => r.header.id === id)?.header
      remember(header)
      return header
    } catch {
      return undefined
    }
  }

  type AttributedSession = { header?: SessionHeader } | undefined
  const identify = (session: AttributedSession) => attribution.ofSession(factsOf(session?.header))
  const record = (session: AttributedSession, result: ProjectAttribution) => { deps.onAttributed?.(factsOf(session?.header), result) }
  const attribute = async (session: AttributedSession): Promise<ProjectAttribution> => {
    const result = await identify(session)
    record(session, result)
    return result
  }
  const turns = createTurnAttribution({
    resolve: identify, idOf: (session: { header?: SessionHeader }) => session.header?.id, log: logger, timers: deps.timers,
    onSettled: (session, result, isCarriedOver) => {
      if (!isCarriedOver) record(session, result)
      deps.onTurnSettled?.(session, result)
    },
  })
  const attributionAt = turns.at
  const prewarm = async (session: object): Promise<ProjectAttribution> => {
    const found = await identify(session)
    const result = PROVISIONAL_WHEN_PREWARMED.has(found.basis) ? { ...found, isProvisional: true } : found
    if (!turns.hasSettled(session)) record(session, result)
    return result
  }

  // 子 agent 会话（深度 ≥ 1）另带委派上下文：直接父会话取 header.parentSession（深度 0 的会话也可能带它，那是用户 fork，不算委派）
  const contextWith = async (call: CallHandle, attributionOf: (session: Session | undefined) => Promise<ProjectAttribution>): Promise<CallContext> => {
    const session = agentOf(call)?.session
    remember(session?.header)
    const delegationDepth = delegationDepthOf(session)
    const delegation: SaveDelegation | undefined = session && delegationDepth >= 1
      ? { depth: delegationDepth, parentSessionId: session.header.parentSession ?? UNKNOWN_SESSION_ID, mode: modeOf(session) }
      : undefined
    return {
      workspacePath: (await attributionOf(session)).projectKey,
      usesGlobal: DSH_USES_GLOBAL,
      delegationDepth,
      ...(delegation ? { delegation } : {}),
      session: {
        id: session?.header.id ?? UNKNOWN_SESSION_ID,
        lastSeq: session ? Math.max(session.seq - 1, 0) : 0,
        turnStartSeq: session ? openTurnStartSeq(session) : undefined,
        ...(session ? { handle: session, inContextSeqs: () => inContextSeqsOf(session) } : {}),
      },
    }
  }

  // 模型这一轮的输出照着已经发出去的快照生成，它调用的工具要和快照用同一个项目
  const contextOf = (call: CallHandle) => contextWith(call, session => (session === undefined ? attribute(session) : turns.current(session)))
  // 记忆页的命令每次现认：用户刚在记忆页改过归属，紧接着的操作要按新的走
  const commandContextOf = (call: CallHandle) => contextWith(call, session => attribute(session))

  const saveContextOf = async (call: CallHandle): Promise<CallContext> => {
    const context = await contextOf(call)
    const header = agentOf(call)?.session?.header
    if (context.delegation === undefined || header === undefined) return context
    const rootSessionId = await resolveRootSessionId(header, headerOf)
    return rootSessionId === undefined ? context : { ...context, delegation: { ...context.delegation, rootSessionId } }
  }

  const sessionOf = (call: CallHandle): object | undefined => agentOf(call)?.session

  // 持久型子会话的注入带上它自己创建的待确认记录；mode 每次现读 subagent 投影
  const ownSessionIdOf = (session: object): string | undefined => {
    const s = session as Session
    return delegationDepthOf(s) >= 1 && modeOf(s) === 'continuable' ? s.header.id : undefined
  }

  // 读整份日志：继承前缀长度原样交回，宿主没给就留空——调用方据此判「分不清归属」，不能补成 0 当成都是自己的。
  // 读不到的原因按会话 id 只警告一次：保存时每次都读，坏掉的服务不该刷屏
  const warnedLogs = new Set<string>()
  const readSessionLog = async (sessionId: string): Promise<SessionLog | null> => {
    if (sessionId === UNKNOWN_SESSION_ID) return null
    let reason: string
    try {
      const query = probe<LogQuery>('sessionQuery')
      if (query === undefined) reason = 'sessionQuery service is absent'
      else if (typeof query.readSession !== 'function') reason = 'sessionQuery has no readSession'
      else {
        const read = await query.readSession(sessionId)
        if (Array.isArray(read?.events)) {
          return {
            header: read.session ?? {},
            inheritedEventCount: typeof read.inheritedEventCount === 'number' ? read.inheritedEventCount : undefined,
            events: read.events,
          }
        }
        reason = 'readSession returned no event list'
      }
    } catch (error) {
      reason = `readSession threw: ${String(error)}`
    }
    const key = `${sessionId}\u0000${reason}`
    if (!warnedLogs.has(key)) {
      warnedLogs.add(key)
      logger.warn(`[plastic-memory] 读不到会话 "${sessionId}" 的日志：${reason}`)
    }
    return null
  }

  const sessionTitleOf = async (sessionId: string): Promise<string | undefined> => {
    try {
      return (await probe<{ readTitle?(id: string): Promise<{ title: string } | undefined> }>('sessionQuery')?.readTitle?.(sessionId))?.title || undefined
    } catch {
      return undefined
    }
  }

  const listSessions = async (): Promise<HostSessionEntry[] | null> => {
    try {
      const records = await probe<{ listSessions?(): Promise<Array<{ header?: Partial<SessionHeader>; live?: boolean }>> }>('sessionQuery')?.listSessions?.()
      if (!Array.isArray(records)) return null
      return records.flatMap((r): HostSessionEntry[] => (typeof r.header?.id !== 'string' || isDreamSession(r.header.id) ? [] : [{
        id: r.header.id,
        cwd: typeof r.header.cwd === 'string' ? r.header.cwd : undefined,
        parentSessionId: r.header.parentSession,
        delegationDepth: r.header.delegationDepth ?? 0,
        isSubagent: (r.header.delegationDepth ?? 0) >= 1 || r.header.origin === 'subagent',
        isLive: r.live === true,
      }]))
    } catch {
      return null
    }
  }

  let warnedSizes = false
  const sessionLogSizes = async (): Promise<ReadonlyMap<string, number> | null> => {
    let reason: string
    try {
      const persistence = probe<{ list?(): Promise<Array<{ header: { id: unknown }; sizeBytes?: unknown }>> }>('sessionPersistence')
      if (typeof persistence?.list !== 'function') reason = 'sessionPersistence.list is unavailable'
      else {
        const sizes = new Map<string, number>()
        for (const snapshot of await persistence.list()) {
          if (typeof snapshot.header?.id === 'string' && typeof snapshot.sizeBytes === 'number' && Number.isSafeInteger(snapshot.sizeBytes) && snapshot.sizeBytes >= 0) {
            sizes.set(snapshot.header.id, snapshot.sizeBytes)
          }
        }
        return sizes
      }
    } catch (error) {
      reason = `sessionPersistence.list threw: ${String(error)}`
    }
    if (!warnedSizes) {
      warnedSizes = true
      logger.warn(`[plastic-memory] 读不到会话日志大小：${reason}`)
    }
    return null
  }

  // 每次对账都会再问，同一个会话同一个原因只警告一次
  const warnedUnknown = new Set<string>()
  const isUnlistedSessionGone = async (sessionId: string): Promise<boolean> => {
    try {
      const persistence = deps.lookup('sessionPersistence') as { stat?(id: string): Promise<unknown> } | undefined
      return typeof persistence?.stat !== 'function' || await persistence.stat(sessionId) === undefined
    } catch (error) {
      const message = logLine(`[plastic-memory] 会话 "${sessionId}" 不在 DeepSeek Harness 的会话清单里，也查不出它还在不在，它的原话记录先留着：${String(error)}`)
      if (!warnedUnknown.has(message)) {
        warnedUnknown.add(message)
        logger.warn(message)
      }
      return false
    }
  }

  // 存档状态在宿主的 workspaceRegistry 服务上（archivedSessionIds，字符串数组）
  const archivedSessionIds = async (): Promise<ReadonlySet<string> | null> => {
    try {
      const ids = probe<{ archivedSessionIds?: unknown }>('workspaceRegistry')?.archivedSessionIds
      return Array.isArray(ids) && ids.every(id => typeof id === 'string') ? new Set(ids as string[]) : null
    } catch {
      return null
    }
  }

  // 宿主把裁剪服务挂在 agent 预设的隔离分组里，插件根上的 ctx.get 看不到，要经预设登记表按 agent 取；
  // 不经预设装配的 profile 里它在根上。查找抛错照常抛出：调用方按「阈值读不出」处理，和「没有裁剪服务」区分开
  const toolResultPrunerOf = (call: CallHandle): unknown => {
    const agent = agentOf(call)
    const presets = deps.lookup('agentPresets') as { serviceFor?(agent: unknown, name: string): unknown } | undefined
    const scoped = agent === undefined ? undefined : presets?.serviceFor?.(agent, 'toolResultPruner')
    return scoped ?? deps.lookup('toolResultPruner')
  }

  return { toolResultPrunerOf, archivedSessionIds, sessionLogSizes, isUnlistedSessionGone, listSessions, sessionTitleOf, contextOf, commandContextOf, saveContextOf, sessionOf, llmOf, defaultLlm, llmForRoute, modelCatalog, modeOf, hasEarlierTurns, remember, headerOf, prewarm, attributionAt, turnAttributionOf: turns.of, endTurn: turns.endTurn, ownSessionIdOf, readSessionLog }
}
