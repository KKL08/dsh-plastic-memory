import type { ProjectAttribution } from './capabilities/project-attribution.ts'
import { errorLogLine } from './secrets.ts'

/** 发送点最多等归属这么久：认归属要读盘、可能要等写锁，不能拖住宿主这一步。 */
const ATTRIBUTION_WAIT_MS = 1500

export interface TurnAttributionDeps {
  /** 现认一次这场对话的归属。 */
  resolve(session: object): Promise<ProjectAttribution>
  /** 这场对话的 id；没有为 undefined，这时 of 找不到它。 */
  idOf(session: object): string | undefined
  /** 一轮的归属定下来时交出一次，沿用上一轮的也交（isCarriedOver 为真）；这一轮已经定了、已经开了下一轮才回来的不交。 */
  onSettled?: (session: object, attribution: ProjectAttribution, isCarriedOver: boolean) => void
  log: { warn(message: string): void }
  /** 只为测试注入：等归属用的计时器。 */
  timers?: { setTimeout(fn: () => void, ms: number): unknown }
}

/** 一场对话每一轮只认一次归属，这一轮的快照和模型调用的工具都用它，轮中不变。按会话对象分开记。 */
export interface TurnAttribution {
  /** 发送点用，含义见 SessionProjectSource.attributionAt。 */
  at(session: object, turnNumber: number | undefined): Promise<ProjectAttribution | undefined>
  /** 工具用：这一轮的归属。这一轮还没认过（插件重载后续上的对话）就当场认并记下，认的时候出错照常抛出。 */
  current(session: object): Promise<ProjectAttribution>
  /** 按对话 id 查它正在进行的这一轮已经定下的归属，只查不认；对话不在这个进程里、这一轮还没定下或已经结束的为 undefined。 */
  of(sessionId: string): ProjectAttribution | undefined
  /** 这个会话对象有没有哪一轮定下过归属，正在认下一轮时也算。 */
  hasSettled(session: object): boolean
  /** 这一轮结束（对话结束也是）：of 找不到它，直到它开下一轮。at 认得慢时照旧沿用这一轮的。 */
  endTurn(session: object): void
}

interface Turn {
  /** 宿主给的轮号。由工具或重试先认出的还不知道是第几轮，等下一个发送点填上。 */
  turnNumber: number | undefined
  /** 定下来就不再变。 */
  attribution: ProjectAttribution | undefined
  /** 这一轮之前最近认出来的那次：这一轮认得慢或出错时沿用。 */
  previous: ProjectAttribution | undefined
  resolving: Promise<ProjectAttribution>
  /** 认的时候出了错，也没有上一轮可沿用：下一次问再认，轮号留着，同一轮的重试认出来的仍算这一轮。 */
  hasFailed: boolean
}

export function createTurnAttribution({ resolve, idOf, onSettled, log, timers = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref() } }: TurnAttributionDeps): TurnAttribution {
  const turns = new WeakMap<object, Turn>()
  /** 正在进行一轮的会话，按对话 id 找。 */
  const sessions = new Map<string, object>()

  function fix(session: object, turn: Turn, attribution: ProjectAttribution, isCarriedOver: boolean): void {
    turn.attribution = attribution
    if (turns.get(session) === turn) onSettled?.(session, attribution, isCarriedOver)
  }

  function turnOf(session: object, turnNumber: number | undefined): Turn {
    const id = idOf(session)
    if (id !== undefined) sessions.set(id, session)
    const last = turns.get(session)
    if (last !== undefined && !last.hasFailed && (turnNumber === undefined || last.turnNumber === undefined || last.turnNumber === turnNumber)) {
      last.turnNumber ??= turnNumber
      return last
    }
    const turn: Turn = {
      turnNumber: turnNumber ?? last?.turnNumber, attribution: undefined, previous: last?.attribution ?? last?.previous,
      resolving: resolve(session), hasFailed: false,
    }
    turns.set(session, turn)
    turn.resolving.then(attribution => { if (turn.attribution === undefined) fix(session, turn, attribution, false) }, (error: unknown) => {
      log.warn(`[plastic-memory] 这一轮没认出对话归哪个项目：${errorLogLine(error)}`)
      turn.hasFailed = turn.previous === undefined
    })
    return turn
  }

  /** 时限内定不下来就沿用上一轮的，晚回来的结果不改这一轮；没有上一轮的为 undefined，晚回来的结果记成这一轮的。 */
  async function settle(session: object, turn: Turn): Promise<ProjectAttribution | undefined> {
    if (turn.attribution === undefined) {
      await Promise.race([turn.resolving.catch(() => {}), new Promise<void>(done => { timers.setTimeout(done, ATTRIBUTION_WAIT_MS) })])
    }
    if (turn.attribution === undefined && turn.previous !== undefined) fix(session, turn, turn.previous, true)
    return turn.attribution
  }

  return {
    at: (session, turnNumber) => settle(session, turnOf(session, turnNumber)),
    async current(session) {
      const turn = turnOf(session, undefined)
      return await settle(session, turn) ?? await turn.resolving
    },
    of(sessionId) {
      const session = sessions.get(sessionId)
      return session && turns.get(session)?.attribution
    },
    hasSettled(session) {
      const turn = turns.get(session)
      return (turn?.attribution ?? turn?.previous) !== undefined
    },
    endTurn(session) {
      const id = idOf(session)
      if (id !== undefined && sessions.get(id) === session) sessions.delete(id)
    },
  }
}
