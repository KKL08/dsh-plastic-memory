/**
 * 记忆查看「整理一次索引」和它的「撤销」：命令、在途状态和结果挂在记忆页这一层，按范围记，切分组、切视图回来还在，
 * 命令回来时记忆查看不在也照样记下（回来时显示），主题按 revision 重取。
 * 同一范围的整理（或撤销）还没回来时再发起，什么都不做，在发起时同步判断（渲染之前连点两下也只发一条）；在途的整理按次记。
 * 命令回来后，服务端重写的体检视图还没读到时，视图里这个范围仍是整理占着时的进行中：网关会为这次命令重读视图的
 * （成功、界面落后于磁盘的几种失败），这一次照旧算在整理，体检视图读到新内容就收起，以视图为准。
 * 其余结果（别的失败、别处已处理、命令抛错）、回来时没有体检视图、或借来的会话已不是发起时那个的，当场收起；
 * 等视图期间借来的会话换了（或没了），同样收起：换了会话网关未必再读这份视图。
 */
import { useEffect, useRef, useState } from 'react'
import { checkupKey, isViewRewrittenAfterFailure, type CheckupView, type MemoryCommand, type Scope } from '../../src/gui/contract.ts'
import { interpret, type Failure, type Outcome } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import type { PageScope } from '../nav.ts'
import { keepFocusInPlace } from '../ui/focus-return.ts'

/** 整理之后的结果。organized：decisionId 给了就能撤销；isStale 是撤销时动过的主题都又被改过、什么都没撤。undone：撤销了，skipped 是没撤的几处。 */
export type OrganizeResult =
  | { kind: 'organized'; applied: number; isPartial: boolean; decisionId: string | undefined; isStale: boolean }
  | { kind: 'undone'; skipped: number }

/** 整理、撤销没做成时原位写的那一句。 */
export type OrganizeFeedback = Failure | { kind: 'handled-elsewhere' }

export interface OrganizeState {
  /** 本窗口这个范围有整理命令还没回来。 */
  isRunning: boolean
  /** 本窗口这个范围有撤销命令还没回来。 */
  isUndoing: boolean
  result: OrganizeResult | undefined
  feedback: OrganizeFeedback | undefined
  /** 整理做完、撤销做完各加一：记忆查看据此重取主题。 */
  revision: number
}

export interface OrganizeRuns {
  stateOf(scope: Scope): OrganizeState
  /** 发起这个范围的整理；没有会话、这个范围的整理还没回来时什么都不做。 */
  organize(scope: Scope): void
  /** 撤销这个范围上一次整理（decisionId 是那次的记录）；没有会话、这个范围的撤销还没回来时什么都不做。 */
  undo(scope: Scope, decisionId: string): void
  /** 本窗口算作在整理这个范围：整理命令还没回来，或回来了、体检视图还没读到新内容。 */
  isMarked(scope: PageScope): boolean
  /** isMarked 为真的范围，先发起的在前。 */
  markedScopes(): Scope[]
}

/** 撤销回 busy、整理回 busy：范围正被体检或整理认领着，换成本地的说法（服务端原话只有中文）。 */
const BUSY: Failure = { kind: 'failed', code: 'busy', detail: 'library.topics.busy', isLocalized: true }

/** 一次命令：sending = 还没回来；returned = 整理回来了，经 sessionId 那个会话等体检视图读到 view 之后的新内容。 */
type Run = { scope: Scope; kind: 'organize' | 'undo'; state: 'sending' } | { scope: Scope; kind: 'organize'; state: 'returned'; view: CheckupView; sessionId: string }
type Shown = Pick<OrganizeState, 'result' | 'feedback' | 'revision'>

const NOTHING: Shown = { result: undefined, feedback: undefined, revision: 0 }

/** 没做成时原位写什么：busy 换成本地的说法；带了原因的 busy 照协议给的说法（已按原因换成本地说法）。 */
function feedbackOf(outcome: Outcome): OrganizeFeedback | undefined {
  if (outcome.kind === 'failed') return outcome.code === 'busy' && outcome.busyReason === undefined ? BUSY : outcome
  return outcome.kind === 'handled-elsewhere' ? outcome : undefined
}

export function useOrganizeRuns(session: BorrowedSession, checkups: CheckupView | undefined): OrganizeRuns {
  const gateway = useGateway()
  const [runs, setRuns] = useState<ReadonlyMap<number, Run>>(new Map())
  const [shown, setShown] = useState<ReadonlyMap<string, Shown>>(new Map())
  const nextId = useRef(0)
  /** 在途的动作，键是动作和范围：发起时同步查，不等渲染。 */
  const inFlight = useRef(new Set<string>())
  const view = useRef(checkups)
  view.current = checkups
  const currentId = session.kind === 'ready' ? session.sessionId : undefined
  const current = useRef(currentId)
  current.current = currentId
  // 体检视图读到新内容、或借来的会话换了：回来了的整理不再算，以视图为准
  useEffect(() => {
    const isWaiting = (r: Run) => r.state === 'returned' && r.view === checkups && r.sessionId === currentId
    setRuns(prev => ([...prev.values()].some(r => r.state === 'returned' && !isWaiting(r))
      ? new Map([...prev].filter(([, r]) => r.state !== 'returned' || isWaiting(r)))
      : prev))
  }, [checkups, currentId])

  const show = (scope: Scope, change: (prev: Shown) => Shown) => {
    const key = checkupKey(scope)
    setShown(prev => new Map(prev).set(key, change(prev.get(key) ?? NOTHING)))
  }
  const flightKey = (kind: Run['kind'], scope: Scope) => `${kind}|${checkupKey(scope)}`
  const finish = (id: number, key: string) => {
    inFlight.current.delete(key)
    setRuns(prev => (prev.get(id)?.state === 'sending' ? new Map([...prev].filter(([k]) => k !== id)) : prev))
  }
  /** 发一条命令：回来按协议解释交给 onOutcome；抛错没回结果时只收起在途。 */
  const send = (sessionId: string, scope: Scope, kind: Run['kind'], command: MemoryCommand, onOutcome: (outcome: Outcome) => void) => {
    const id = nextId.current++
    const key = flightKey(kind, scope)
    inFlight.current.add(key)
    keepFocusInPlace()
    setRuns(prev => new Map(prev).set(id, { scope, kind, state: 'sending' }))
    void gateway.execute(sessionId, command).then((result) => {
      const seen = view.current
      // 网关为这次命令重读体检视图：读到之前仍算在整理（借来的会话还是发起时那个）
      if (kind === 'organize' && seen !== undefined && current.current === sessionId && (result.ok || isViewRewrittenAfterFailure(command.cmd, result.code))) {
        setRuns(prev => new Map(prev).set(id, { scope, kind: 'organize', state: 'returned', view: seen, sessionId }))
      }
      onOutcome(interpret(command, result))
      finish(id, key)
    }, () => { finish(id, key) })
  }

  const organize = (scope: Scope) => {
    if (session.kind !== 'ready' || inFlight.current.has(flightKey('organize', scope))) return
    show(scope, prev => ({ ...prev, result: undefined, feedback: undefined }))
    send(session.sessionId, scope, 'organize', { cmd: 'organize-index', scope }, (outcome) => {
      if (outcome.kind === 'ok') {
        const { result } = outcome
        const applied = result.organized?.applied ?? 0
        const organized: OrganizeResult = { kind: 'organized', applied, isPartial: result.isPartial === true, decisionId: applied > 0 ? result.decisionId : undefined, isStale: false }
        show(scope, prev => ({ result: organized, feedback: undefined, revision: prev.revision + 1 }))
        return
      }
      show(scope, prev => ({ ...prev, feedback: feedbackOf(outcome) }))
    })
  }
  const undo = (scope: Scope, decisionId: string) => {
    if (session.kind !== 'ready' || inFlight.current.has(flightKey('undo', scope))) return
    show(scope, prev => ({ ...prev, feedback: undefined }))
    send(session.sessionId, scope, 'undo', { cmd: 'undo', decisionId }, (outcome) => {
      if (outcome.kind === 'ok') {
        show(scope, prev => ({ result: { kind: 'undone', skipped: outcome.result.undoSkipped ?? 0 }, feedback: undefined, revision: prev.revision + 1 }))
        return
      }
      if (outcome.kind === 'failed' && outcome.code === 'stale') {
        show(scope, prev => ({ ...prev, result: prev.result?.kind === 'organized' ? { ...prev.result, decisionId: undefined, isStale: true } : prev.result }))
        return
      }
      show(scope, prev => ({ ...prev, feedback: feedbackOf(outcome) }))
    })
  }

  const all = [...runs.values()]
  const ofScope = (scope: PageScope) => all.filter(r => checkupKey(r.scope) === checkupKey(scope))
  return {
    stateOf(scope) {
      const mine = ofScope(scope)
      return {
        ...(shown.get(checkupKey(scope)) ?? NOTHING),
        isRunning: mine.some(r => r.kind === 'organize' && r.state === 'sending'),
        isUndoing: mine.some(r => r.kind === 'undo'),
      }
    },
    organize,
    undo,
    isMarked: scope => ofScope(scope).some(r => r.kind === 'organize'),
    markedScopes: () => all.filter(r => r.kind === 'organize').map(r => r.scope),
  }
}
