/**
 * 记忆梦境视图的数据：从体检视图读开关、运行状态和用量（dreamsSetting），打开视图时现取运行报告（useDreamsReport）。
 * 体检视图没有 dreams（上一个发布版的进程写的）、开关表读不全、视图里没有这个范围时一律按读不到，不当成关、0、跟随。
 */
import { useEffect, useRef, useState } from 'react'
import { checkupKey, sameScope, type CheckupView, type DreamsOverview, type DreamsReport, type DreamsRunReport, type Scope, type ScopeDreams } from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT } from '../i18n.tsx'
import { isInScope, type PageScope } from '../nav.ts'

export type ReadyReport = Extract<DreamsReport, { status: 'ready' }>
export type ReviewItem = NonNullable<DreamsRunReport['review']>['items'][number]

/** 报告读到哪一步：unreadable 是账本读不出，failed 是命令没做成（原话或本地文案）。 */
export type ReportLoad = { kind: 'loading' } | { kind: 'ready'; report: ReadyReport } | { kind: 'unreadable' } | { kind: 'failed'; detail: string }

export interface DreamsReportHandle {
  load: ReportLoad
  /** 自己的命令做成后重取。 */
  reload: () => void
}

/**
 * 取一个范围的运行报告：只在 isActive（记忆梦境视图开着）时取，换范围、refreshKey 变了（体检、待处理、全部记忆任一视图重写）、
 * 调了 reload 都重取。重取期间、切走视图之后仍给上一次读到的，不闪「正在读」；换了范围才回到读取中。没有会话时不取。
 */
export function useDreamsReport(session: BorrowedSession, scope: PageScope, refreshKey: string, isActive = true): DreamsReportHandle {
  const gateway = useGateway()
  const t = useT()
  const [loaded, setLoaded] = useState<{ key: string; load: ReportLoad }>()
  const [nonce, setNonce] = useState(0)
  const sessionId = session.kind === 'ready' ? session.sessionId : undefined
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  const key = checkupKey(scope)
  useEffect(() => {
    const id = sessionRef.current
    if (id === undefined || !isActive) return
    let isCurrent = true
    void gateway.execute(id, { cmd: 'dreams-report', scope }).then((r) => {
      if (!isCurrent) return
      const load: ReportLoad = !r.ok
        ? { kind: 'failed', detail: r.notRun !== undefined ? t(NOT_RUN_KEYS[r.notRun]) : r.detail ?? r.code }
        : r.dreamsReport === undefined ? { kind: 'failed', detail: r.cmd }
          : r.dreamsReport.status === 'ready' ? { kind: 'ready', report: r.dreamsReport } : { kind: 'unreadable' }
      setLoaded({ key, load })
    })
    return () => { isCurrent = false }
  }, [key, refreshKey, nonce, sessionId !== undefined, isActive])
  return { load: loaded !== undefined && loaded.key === key ? loaded.load : { kind: 'loading' }, reload: () => { setNonce(n => n + 1) } }
}

/** 一个范围的记忆梦境设置和状态（来自体检视图）。「全部」的 enabled、review 是默认值，没有 run。 */
export type DreamsSetting =
  | { kind: 'unreadable' }
  | {
    kind: 'ready'
    overview: DreamsOverview
    enabled: boolean
    isOwn: boolean
    /** 回看补记：只在项目和「全部」上。 */
    review: { enabled: boolean; isOwn: boolean; isEffective: boolean } | undefined
    run: ScopeDreams['run'] | undefined
    hasReviewTail: boolean
  }

export function dreamsSetting(view: CheckupView | undefined, scope: PageScope): DreamsSetting {
  const overview = view?.dreams
  if (overview === undefined || !overview.isComplete) return { kind: 'unreadable' }
  if (scope.kind === 'all') {
    return {
      kind: 'ready', overview, enabled: overview.defaultEnabled, isOwn: true,
      review: { enabled: overview.defaultSessionReview, isOwn: true, isEffective: overview.defaultEnabled },
      run: undefined, hasReviewTail: false,
    }
  }
  // 视图里没有这个范围的记录（还没写进视图）：不知道它是跟随还是单独设了，按读不到
  const dreams: ScopeDreams | undefined = view!.scopes.find(s => sameScope(s.scope, scope))?.dreams
  if (dreams === undefined) return { kind: 'unreadable' }
  return {
    kind: 'ready', overview, enabled: dreams.enabled, isOwn: dreams.isOwn,
    review: scope.kind === 'workspace' ? dreams.sessionReview : undefined,
    run: dreams.run, hasReviewTail: dreams.hasReviewTail === true,
  }
}

/** 页面范围里有没有开着记忆梦境的（「全部」：任一范围开着）。读不到开关的不算开着。 */
export function isDreamsOnIn(view: CheckupView | undefined, scope: PageScope): boolean {
  return (view?.scopes ?? []).some(s => isInScope([s.scope], scope) && s.dreams?.enabled === true)
}

/** 本周用量到了上限（上限 0 为不限）。 */
export const isCapped = (overview: DreamsOverview) => overview.weekCap > 0 && overview.weekTokens >= overview.weekCap

export type Proposal = NonNullable<DreamsRunReport['drill']>['proposals'][number]

/**
 * 一次运行里等你看、能采纳或忽略的稿有几份（运行记录的「有 N 份稿等你看」）：回看补记交给你的、梦境推断出的补充都算。
 * 已还原的、批次整批撤销过的没有；回看补记的稿要能采纳，推断补充要此刻能采纳（同服务端出卡的判断，没有 id 的旧补充不算）。
 */
export function draftCount(run: DreamsRunReport): number {
  if (run.state === 'undone' || run.state === 'restored' || run.undoneAt !== undefined) return 0
  return (run.review?.items ?? []).filter(item => item.draft !== undefined && item.isAdoptable).length
    + (run.drill?.proposals ?? []).filter(proposal => proposal.isAdoptable === true).length
}

/**
 * 运行记录的一项：一串运行（同一个 chain）合成的一份报告。entryIds 是这一串的批次条目（新到旧），
 * entryOf 按回执 op 找到它所在的批次条目（撤销按条目发）。没有串的、串里只有一次的原样一项。
 */
export interface RunItem {
  run: DreamsRunReport
  entryIds: readonly string[]
  entryOf: (op: string) => string
}

/** 把报告里同一串的几次合成一项，按最后一次的时刻倒序。 */
export function runItems(runs: readonly DreamsRunReport[]): RunItem[] {
  const groups = new Map<string, DreamsRunReport[]>()
  for (const run of runs) {
    const key = run.chain ?? run.entryId
    groups.set(key, [...(groups.get(key) ?? []), run])
  }
  return [...groups].map(([key, group]): RunItem => {
    const sorted = group.map(uniqueSuggestions).sort((a, b) => b.at - a.at)
    if (sorted.length === 1) return { run: sorted[0]!, entryIds: [sorted[0]!.entryId], entryOf: () => sorted[0]!.entryId }
    const owner = new Map<string, string>()
    for (const run of sorted) for (const op of receiptOps(run)) owner.set(op, run.entryId)
    return { run: mergeChain(key, sorted), entryIds: sorted.map(r => r.entryId), entryOf: op => owner.get(op)! }
  }).sort((a, b) => b.run.at - a.run.at)
}

/**
 * 从「全部」的报告里挑出开过某场会话的那次运行，连同它的范围和那场会话的状态。report 只留这一项（同一串的几次都在），
 * 还原没做完的提示只留这个范围的。
 */
export function reportOfSession(report: ReadyReport, sessionId: string): { report: ReadyReport; scope: Scope; state: string } | undefined {
  for (const { run, entryIds } of runItems(report.runs)) {
    const session = run.investigation?.sessions.find(s => s.sessionId === sessionId)
    if (session === undefined) continue
    const { scope } = run
    const inScope = <T extends { scope: Scope }>(list: readonly T[] | undefined) => list?.filter(x => sameScope(x.scope, scope))
    return {
      scope, state: session.state,
      report: {
        ...report, runs: report.runs.filter(r => entryIds.includes(r.entryId)),
        runningRestores: inScope(report.runningRestores), interruptedRestores: inScope(report.interruptedRestores), interruptedUndos: inScope(report.interruptedUndos),
        restoreUndos: inScope(report.restoreUndos)?.filter(u => u.chain === run.chain),
      },
    }
  }
  return undefined
}

type Suggestion = NonNullable<DreamsRunReport['suggestions']>[number]

/** 动作相同、说的是同样几条记忆（不管先后）的建议只列一次：留有重要记忆或会漏内容的那条，别的留后一条。 */
function dedupe(suggestions: readonly Suggestion[]): Suggestion[] {
  const isGuarded = (s: Suggestion) => s.cause === 'important' || s.cause === 'lost-content'
  const byKey = new Map<string, Suggestion>()
  for (const s of suggestions) {
    const key = [s.kind, ...[...s.memoryIds].sort()].join('|')
    const seen = byKey.get(key)
    if (seen === undefined || isGuarded(s) || !isGuarded(seen)) byKey.set(key, s)
  }
  return [...byKey.values()]
}

const uniqueSuggestions = (run: DreamsRunReport): DreamsRunReport => (run.suggestions === undefined ? run : { ...run, suggestions: dedupe(run.suggestions) })

/** 一次运行里能按 op 撤的回执。 */
function receiptOps(run: DreamsRunReport): string[] {
  const own = (x: { receiptOp?: string | undefined }) => (x.receiptOp === undefined ? [] : [x.receiptOp])
  return [
    ...run.changes.flatMap(c => [c.op, ...(c.ops ?? [])]),
    ...run.results.flatMap(r => [...(r.op === undefined ? [] : [r.op]), ...(r.ops ?? [])]),
    ...(run.undoneChanges ?? []).flatMap(u => [u.op, ...u.ops]),
    ...(run.drill?.filled ?? []).flatMap(own), ...(run.drill?.proposals ?? []).flatMap(own), ...(run.review?.items ?? []).flatMap(own),
  ]
}

/**
 * 合成一串（sorted 新到旧）：时刻取最后一次；状态取最后一次没被整批撤销的那次，都撤了才是已整批撤销；改动、结果、补上的、稿按先后接起来，
 * 用量、索引操作数、下钻数相加。被整批撤销过的那几次，稿不再算能采纳。处理矛盾的组号加上条目 id（各次的组号可能重）。
 * 还原按整串算：还原的时刻、还原时写下的意见、能不能还原原样带过来（同一串的每次运行都带）。
 */
function mergeChain(chain: string, sorted: readonly DreamsRunReport[]): DreamsRunReport {
  const latest = sorted[0]!
  const live = sorted.filter(r => r.state !== 'undone' && r.undoneAt === undefined)
  const head = live[0]
  const ordered = [...sorted].reverse().map(r => (live.includes(r) ? r : closeDrafts(r)))
  const drills = ordered.flatMap(r => (r.drill === undefined ? [] : [r.drill]))
  const reviews = ordered.flatMap(r => (r.review === undefined ? [] : [r.review]))
  const tokens = sorted.flatMap(r => (r.usageTokens === undefined ? [] : [r.usageTokens]))
  const topics = [...new Set(ordered.flatMap(r => r.indexTopics ?? []))]
  const undone = ordered.flatMap(r => r.undoneChanges ?? [])
  const investigations = ordered.flatMap(r => (r.investigation === undefined ? [] : [r.investigation]))
  // 让路后接着做的那次可能再提一遍同样的建议
  const suggestions = dedupe(ordered.flatMap(r => r.suggestions ?? []))
  const skipped = sorted.find(r => r.skipped !== undefined)?.skipped
  return {
    entryId: chain, chain, scope: latest.scope, at: latest.at,
    state: head?.state ?? 'undone',
    ...(head?.stopReason !== undefined ? { stopReason: head.stopReason } : {}),
    ...(head?.stopCause !== undefined ? { stopCause: head.stopCause } : {}),
    ...(head?.restoredAt !== undefined ? { restoredAt: head.restoredAt } : {}),
    ...(head?.restoreNote !== undefined ? { restoreNote: head.restoreNote } : {}),
    ...(sorted.some(r => r.isRestorable === true) ? { isRestorable: true as const } : {}),
    ...(head === undefined && latest.undoneAt !== undefined ? { undoneAt: latest.undoneAt } : {}),
    ...(head !== undefined && (live.length < sorted.length || sorted.some(r => r.isUndoIncomplete === true)) ? { isUndoIncomplete: true as const } : {}),
    ...(tokens.length > 0 ? { usageTokens: tokens.reduce((a, b) => a + b, 0) } : {}),
    // 跳过的操作只有最近一次运行带（梦境记录只存最近一次）
    ...(skipped !== undefined ? { skipped } : {}),
    names: Object.assign({}, ...ordered.map(r => r.names)) as Record<string, string>,
    ...(investigations.length > 0
      ? {
        investigation: {
          sessions: investigations.flatMap(i => i.sessions), kept: investigations.flatMap(i => i.kept), rejected: investigations.flatMap(i => i.rejected),
          ...(investigations.at(-1)!.fallback !== undefined ? { fallback: investigations.at(-1)!.fallback } : {}),
        },
      }
      : {}),
    ...(suggestions.length > 0 ? { suggestions } : {}),
    changes: ordered.flatMap(r => r.changes),
    results: ordered.flatMap(r => r.results.map(x => ({ ...x, group: `${r.entryId}|${x.group}` }))),
    ...(undone.length > 0 ? { undoneChanges: undone } : {}),
    indexOps: ordered.reduce((n, r) => n + r.indexOps, 0),
    ...(topics.length > 0 ? { indexTopics: topics } : {}),
    ...(drills.length > 0
      ? {
        drill: {
          drills: drills.reduce((n, d) => n + d.drills, 0), archivedSessionsRead: drills.reduce((n, d) => n + d.archivedSessionsRead, 0),
          unreadable: drills.flatMap(d => d.unreadable), filled: drills.flatMap(d => d.filled), proposals: drills.flatMap(d => d.proposals),
        },
      }
      : {}),
    ...(reviews.length > 0
      ? {
        review: {
          ...(reviews.at(-1)!.unavailable !== undefined ? { unavailable: reviews.at(-1)!.unavailable } : {}),
          // 同一个会话在后面几次又看过：留最后一次的
          sessions: [...new Map(reviews.flatMap(v => v.sessions).map(s => [s.sessionId, s])).values()],
          items: reviews.flatMap(v => v.items),
        },
      }
      : {}),
  }
}

/** 被整批撤销过的一次：它的稿不再能采纳（同 draftCount 对整批撤销过的运行的口径）。 */
function closeDrafts(run: DreamsRunReport): DreamsRunReport {
  return {
    ...run,
    ...(run.review !== undefined ? { review: { ...run.review, items: run.review.items.map(i => ({ ...i, isAdoptable: false })) } } : {}),
    ...(run.drill !== undefined ? { drill: { ...run.drill, proposals: run.drill.proposals.map(p => ({ ...p, isAdoptable: false })) } } : {}),
  }
}
