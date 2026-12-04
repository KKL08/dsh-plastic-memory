/**
 * 记忆梦境视图的数据：从体检视图读开关、运行状态和用量（dreamsSetting），打开视图时现取运行报告（useDreamsReport）。
 * 体检视图没有 dreams（上一个发布版的进程写的）、开关表读不全、视图里没有这个范围时一律按读不到，不当成关、0、跟随。
 */
import { useEffect, useRef, useState } from 'react'
import { checkupKey, sameScope, type CheckupView, type DreamsOverview, type DreamsReport, type DreamsRunReport, type ScopeDreams } from '../../src/gui/contract.ts'
import { NOT_RUN_KEYS } from '../command/protocol.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { useT } from '../i18n.tsx'
import type { PageScope } from '../nav.ts'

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
 * 调了 reload 都重取。重取期间、切走视图之后仍给上一次读到的（格上的稿数用它），不闪「正在读」；换了范围才回到读取中。没有会话时不取。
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

/** 本周用量到了上限（上限 0 为不限）。 */
export const isCapped = (overview: DreamsOverview) => overview.weekCap > 0 && overview.weekTokens >= overview.weekCap

/** 稿的身份键：批次 id + 条目 id（推断补充是 drill: 加它的 id，没有 id 的旧补充用它在列表里的位置）。 */
export const draftKey = (decisionId: string, itemId: string) => `${decisionId}|${itemId}`

export type Proposal = NonNullable<DreamsRunReport['drill']>['proposals'][number]

/** 等你看的一份稿：回看补记交给你的（review），或梦境推断出的补充（drill）。 */
export type OpenDraft =
  | { kind: 'review'; key: string; run: DreamsRunReport; item: ReviewItem }
  | { kind: 'drill'; key: string; run: DreamsRunReport; proposal: Proposal }

/** 推断补充在一次运行里的条目键。 */
export const proposalItemKey = (proposal: Proposal, index: number) => `drill:${proposal.id ?? `#${index}`}`

/** 一次运行里的全部稿，不管处理过没有：回看补记里带稿的条目、推断补充。稿的键和对象只在这里拼。 */
export function allDraftsOf(run: DreamsRunReport): OpenDraft[] {
  return [
    ...(run.review?.items ?? []).flatMap(item => (item.draft === undefined ? [] : [{ kind: 'review' as const, key: draftKey(run.entryId, item.id), run, item }])),
    ...(run.drill?.proposals ?? []).map((proposal, i) => ({ kind: 'drill' as const, key: draftKey(run.entryId, proposalItemKey(proposal, i)), run, proposal })),
  ]
}

/**
 * 一次运行里等你看的稿：批次整批撤销过的没有；回看补记的稿要能采纳；推断补充要能采纳，
 * 没有 id 的旧补充（上一个发布版写的）也列，只是不能处理、不计数（见 isActionableDraft）。同一次运行里按记忆名排。
 */
export function draftsOf(run: DreamsRunReport): OpenDraft[] {
  if (run.state === 'undone' || run.undoneAt !== undefined) return []
  return allDraftsOf(run).filter(d => (d.kind === 'review'
    ? d.item.isAdoptable
    : d.proposal.isAdoptable === true || (d.proposal.id === undefined && d.proposal.state === undefined))).sort(draftOrder)
}

/**
 * 等你看的稿里能采纳、忽略，也算进稿数的：回看补记的稿都算；推断补充要此刻能采纳（同服务端页签计数的判断），
 * 没有 id 的旧补充只显示、不算。块标题、运行记录的「有 N 份稿等你看」、按钮和选择都用它。
 */
export const isActionableDraft = (d: OpenDraft) => d.kind === 'review' || d.proposal.isAdoptable === true

/** 稿在卡片里写的名字（排序用）：回看补记的稿写稿名，推断补充写目标记忆名。 */
const sortName = (d: OpenDraft) => (d.kind === 'review' ? d.item.draft?.name ?? '' : d.run.names[d.proposal.memoryId] ?? '')

/** 稿的先后：按运行从新到旧（同一时刻的按批次 id），同一次运行里按名字排。 */
export const draftOrder = (a: OpenDraft, b: OpenDraft) =>
  b.run.at - a.run.at || a.run.entryId.localeCompare(b.run.entryId) || sortName(a).localeCompare(sortName(b))

/** 等你看的稿：按运行从新到旧，同一次运行里按记忆名排。 */
export function openDrafts(report: ReadyReport): OpenDraft[] {
  return report.runs.flatMap(draftsOf).sort(draftOrder)
}
