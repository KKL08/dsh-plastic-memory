import type { ProjectAttribution } from './capabilities/project-attribution.ts'

/** 发送点最多等归属这么久：认归属要读盘、可能要等写锁，不能拖住宿主这一步。 */
const ATTRIBUTION_WAIT_MS = 1500

export interface TurnAttributionDeps {
  /** 现认一次这场对话的归属。 */
  resolve(session: object): Promise<ProjectAttribution>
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

export function createTurnAttribution({ resolve, log, timers = { setTimeout: (fn, ms) => setTimeout(fn, ms).unref() } }: TurnAttributionDeps): TurnAttribution {
  const turns = new WeakMap<object, Turn>()

  function turnOf(session: object, turnNumber: number | undefined): Turn {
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
    turn.resolving.then(attribution => { turn.attribution ??= attribution }, (error: unknown) => {
      log.warn(`[plastic-memory] 这一轮没认出对话归哪个项目：${String(error)}`)
      turn.hasFailed = turn.previous === undefined
    })
    return turn
  }

  /** 时限内定不下来就沿用上一轮的，晚回来的结果不改这一轮；没有上一轮的为 undefined，晚回来的结果记成这一轮的。 */
  async function settle(turn: Turn): Promise<ProjectAttribution | undefined> {
    if (turn.attribution === undefined) {
      await Promise.race([turn.resolving.catch(() => {}), new Promise<void>(done => { timers.setTimeout(done, ATTRIBUTION_WAIT_MS) })])
    }
    return turn.attribution ??= turn.previous
  }

  return {
    at: (session, turnNumber) => settle(turnOf(session, turnNumber)),
    async current(session) {
      const turn = turnOf(session, undefined)
      return await settle(turn) ?? await turn.resolving
    },
  }
}
