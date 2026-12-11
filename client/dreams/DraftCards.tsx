/**
 * 等你看的稿：回看补记交给用户的稿和梦境推断出的补充，还能采纳的才进来（批次整批撤销过的不进来）。没有稿时整块不画。
 * 按运行从新到旧，同一次运行里按记忆名排；两种稿同一种卡、同样能选中批量处理。
 * 稿卡同处理视图的容器：稿名一行（行尾「忽略」叉）→ 记忆卡（稿的正文、类型、范围、来源）→ 建议区（来由和采纳的后果）→ 依据原话节选 →
 * 按钮行「采纳」「其他处理」（同待处理卡的骨架）。稿名行尾的「忽略」平时只露出叉，悬停或聚焦展开成「忽略 ×」；选择模式、面板打开、命令在途、采纳以后收起；
 * 点了直接忽略，不出带「撤销」的结果行（忽略只改稿的状态，没有改回待定的命令）。
 * 「其他处理」原位换成面板：新建稿、细化稿有「直接处理」（忽略）和「交给模型处理」（写要求 → draft-edit 带 dreamDraft 出改写稿 → 对照 →
 * 「应用」发带 revised 的采纳）；补证稿、补回稿只有一句原因和「忽略」。各卡的面板互不协调。按要求改过再采纳的卡，结果句写按要求改过，
 * 记忆卡画写下的改后稿（只在这次停留期间本地知道，撤销后画回梦境的稿）。
 * 推断补充的卡：记忆卡写补上后的内容（超过 4 行收起），建议区写补什么和理由，原来的内容收在「对照原文」里，不放依据引文；
 * 没有 id 的旧补充只显示内容、没有按钮，也不计数。推断补充采纳时目标改过或读不到：没有按钮行，只剩「忽略」叉（忽略不写记忆）。
 * 模型写的正文、节选一律按纯文本显示。采纳、忽略发 review-drafts，逐份的结果原位换成结果行；处理过的卡这次停留期间留在原处，
 * 离开视图后从这一块消失（运行记录里照列）。单份忽略不确认，批量忽略先原位确认。
 * 连接断了、结果不明：不写逐份的结果，在这一块标题下写一句中性说法（单卡、批量同一处，同时只有一句），下一次发送时收起；
 * 批量的同时退出选择模式。稿在不在以重取的报告为准。
 * 卡的状态每次都以最新的报告为准（别的窗口采纳、撤销、忽略后跟着变；报告里稿不在了卡就拿掉）；报告还说等着定时才看本地的结果。
 * 本地只记卡的位置和内容、自己命令的结果。采纳之后给「去修改 ›」跳到记忆查看那一条。
 * 「选择」进入选择模式：卡片左边复选框，底部浮条一次处理所选（服务端逐份处理、不整批回滚），完成后浮条写结果汇总。
 * 运行记录里点「有 N 份稿等你看」（revealNonce 换新）：焦点落到第一份还在等的稿，它在折叠里就先展开。
 * 焦点：展开后落到新露出的第一份；卡上点采纳、忽略时落到这张卡本身（按钮行随之换掉）；批量的留在原位；
 * 进出选择模式落到浮条第一个控件、回到「选择」（稿都处理完、「选择」不在了就落到这一块的标题）；批量结果不明退出选择时，焦点在浮条上就落到标题。
 * 单卡结果不明、重取后这张卡拿掉了：焦点就近接住。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { REVIEW_DRAFT_OUTCOMES, sameScope, type DreamsRunReport, type MemoryCard as MemoryCardData, type ReviewDraftOutcome, type RevisedDraft, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { isOutcomeUnknown } from '../command/protocol.ts'
import { useCommandRunner } from '../command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import type { EditDraft } from '../pending/edit.tsx'
import { ModelEditPanel } from '../pending/model-edit.tsx'
import { ActionRow, COMMON_REQUESTS, OptionsPanel, type Option } from '../pending/unified.tsx'
import { typeLabel } from '../type-label.ts'
import { AdviceNote, ResultLine } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { DismissButton } from '../ui/DismissButton.tsx'
import { Icon } from '../ui/Icon.tsx'
import { focusRevealed, keepFocusInPlace } from '../ui/focus-return.ts'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { allDraftsOf, draftOrder, isActionableDraft, openDrafts, type OpenDraft, type Proposal, type ReadyReport, type ReviewItem } from './report.ts'

/** 先露几份。 */
const SHOWN = 5
/** review-drafts 一次最多几份（契约上限）。 */
const MAX_BATCH = 100
/** 推断补充的内容超过几行收起。 */
const PROPOSAL_LINES = 4

type ReviewDraft = Extract<OpenDraft, { kind: 'review' }> & { item: ReviewItem & { draft: NonNullable<ReviewItem['draft']> } }
type DrillDraft = Extract<OpenDraft, { kind: 'drill' }>
type Draft = ReviewDraft | DrillDraft
type Action = 'adopt' | 'dismiss'
type Outcome = { outcome: ReviewDraftOutcome; action: Action; receiptOp?: string | undefined; memoryId?: string | undefined }
/**
 * 一张卡此刻怎样：最新的报告说处理过了以报告为准，还等着定时看本地的结果。
 * open 的 canAdopt：推断补充采纳时回了目标改过、读不到，稿还开着，只能忽略。
 */
type CardState =
  | { kind: 'open'; local: Outcome | undefined; canAdopt: boolean }
  | { kind: 'adopted'; receiptOp: string | undefined; memoryId: string | undefined; isUndone: boolean }
  | { kind: 'dismissed' }
  | { kind: 'elsewhere'; outcome: 'stale' | 'gone'; action: Action }

/** 还能再点采纳、忽略的结果：没有结果、忙、没处理成。 */
const isActionable = (o: Outcome | undefined) => o === undefined || o.outcome === 'busy' || o.outcome === 'failed'

export function DraftCards({ scope, session, nav, report, now, revealNonce, onChanged }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  report: ReadyReport
  now: number
  /** 运行记录里点了「有 N 份稿等你看」：每点一次换新（0 是还没点过）。 */
  revealNonce: number
  /** 采纳或忽略做成了：重取报告。 */
  onChanged: () => void
}) {
  const t = useT()
  const gateway = useGateway()
  const config = gateway.useConfig()
  const undo = useCommandRunner(session)
  // 开着「其他处理」面板的卡；按要求改过再采纳成了的卡写下的改后稿
  const [others, setOthers] = useState<ReadonlySet<string>>(new Set())
  const [revisedOf, setRevisedOf] = useState<ReadonlyMap<string, RevisedDraft>>(new Map())
  const closeOther = (key: string) => { setOthers((prev) => { const next = new Set(prev); next.delete(key); return next }) }
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map())
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set())
  // 推断补充采纳时回过目标改过、读不到的：之后的忽略没处理成也不再给采纳（那一次的判断还成立）
  const [adoptRefused, setAdoptRefused] = useState<ReadonlySet<string>>(new Set())
  const [sending, setSending] = useState<ReadonlyMap<string, Action>>(new Map())
  // ref 同步拦截在途（同 useCommandRunner），state 只管渲染
  const inFlight = useRef(new Set<string>())
  const [isExpanded, setExpanded] = useState(false)
  const [isSelecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [isConfirming, setConfirming] = useState(false)
  const [summary, setSummary] = useState<string>()
  /** 上一次发送（单卡或批量）结果不明：标题下写一句中性说法，下一次发送时收起。 */
  const [isUnknown, setUnknown] = useState(false)
  const titleId = useId()
  const root = useRef<HTMLElement>(null)
  const bar = useRef<HTMLDivElement>(null)
  const isFocusingDismiss = useRef(false)
  useEffect(() => {
    if (!isFocusingDismiss.current || isConfirming) return
    isFocusingDismiss.current = false
    bar.current?.querySelector<HTMLButtonElement>('.pm-dreams-dismiss-picked')?.focus()
  })
  // 展开、进出选择模式之后要落焦点的地方：这次提交把新内容放进 DOM 后再落
  const focusAfter = useRef<(() => void) | undefined>(undefined)
  useLayoutEffect(() => {
    const focus = focusAfter.current
    focusAfter.current = undefined
    focus?.()
  })
  const cardEl = (key: string) => [...(root.current?.querySelectorAll<HTMLElement>('.pm-dreams-draft') ?? [])].find(el => el.dataset.draftKey === key)

  // 处理过的卡这次停留期间留在原处（位置和内容按上一次见到的画）；状态取最新的报告
  const seen = useRef(new Map<string, Draft>())
  const open = openDrafts(report) as Draft[]
  for (const d of open) seen.current.set(d.key, d)
  const openKeys = new Set(open.map(d => d.key))
  const latest = new Map(report.runs.flatMap(allDraftsOf).map(d => [d.key, d as Draft] as const))
  const stateOf = ({ key, kind }: Draft): CardState => {
    const local = outcomes.get(key)
    const reported = reportedOf(latest.get(key))
    if (reported?.state === 'adopted') {
      return { kind: 'adopted', receiptOp: reported.receiptOp ?? local?.receiptOp, memoryId: reported.memoryId ?? local?.memoryId, isUndone: reported.isUndone || undone.has(key) }
    }
    if (reported?.state === 'dismissed') return { kind: 'dismissed' }
    if (local?.outcome === 'adopted') return { kind: 'adopted', receiptOp: local.receiptOp, memoryId: local.memoryId, isUndone: undone.has(key) }
    if (local?.outcome === 'dismissed') return { kind: 'dismissed' }
    if (local?.outcome === 'stale' || local?.outcome === 'gone') {
      // 推断补充采纳时目标改过、读不到：服务端没动稿的状态，稿还开着，只停用采纳
      if (kind === 'drill' && local.action === 'adopt' && openKeys.has(key)) return { kind: 'open', local, canAdopt: false }
      return { kind: 'elsewhere', outcome: local.outcome, action: local.action }
    }
    // 报告里不能再采纳了（整批撤销、状态读不懂）：当别处处理过
    return openKeys.has(key) ? { kind: 'open', local, canAdopt: !adoptRefused.has(key) } : { kind: 'elsewhere', outcome: 'stale', action: 'adopt' }
  }
  // 按排好的先后画（同 openDrafts），不按见到的先后：重取后多出的更新的运行排在前面
  const list = [...seen.current]
    .filter(([key]) => latest.has(key) && (openKeys.has(key) || outcomes.has(key)))
    .map(([, d]) => ({ ...d, state: stateOf(d) }))
    .sort(draftOrder)
  // 挂载时已有的点击次数：报告重取失败再恢复时这一块重新挂上，那次点击已经落过焦点，不再抢
  const mountedNonce = useRef(revealNonce)
  // 「有 N 份稿等你看」：落到第一份还在等、能处理的稿（同那句里数的），在折叠里就先展开
  useEffect(() => {
    if (revealNonce === mountedNonce.current) return
    const target = list.find(d => d.state.kind === 'open' && isActionableDraft(d))
    if (target === undefined) return
    const reveal = () => {
      const el = cardEl(target.key)
      el?.scrollIntoView?.({ block: 'start' })
      el?.focus({ preventScroll: true })
    }
    if (isExpanded || isSelecting || list.indexOf(target) < SHOWN) { reveal(); return }
    focusAfter.current = reveal
    setExpanded(true)
  }, [revealNonce])
  // 结果不明后稿都按重取的报告拿掉了：这一块留着那句中性说法，不整块消失
  if (list.length === 0 && !isUnknown) return null
  const shown = isExpanded || isSelecting ? list : list.slice(0, SHOWN)
  const isPickable = (d: (typeof list)[number]) => d.state.kind === 'open' && isActionable(d.state.local) && !sending.has(d.key) && isActionableDraft(d)
  const selectable = list.filter(isPickable)
  const noSession = session.kind === 'ready' ? undefined : t('session.none.hint')

  /**
   * 发 review-drafts。card 是点了卡上按钮的那张：按钮行随发送卸载，焦点先落到卡本身（卡一直能接焦点），结算后也还在。
   * 回来的是逐份的结果；结果不明时为 undefined，什么都不记。revised：从面板「应用」的单卡采纳，带上对照过的改后稿；
   * 采纳成了记下它，处理过了（不再是忙、没处理成）面板收起。
   */
  const send = (action: Action, drafts: readonly Draft[], card?: string, revised?: RevisedDraft): Promise<ReadonlyMap<string, Outcome> | undefined> => {
    const fresh = drafts.filter(d => !inFlight.current.has(d.key))
    if (session.kind !== 'ready' || fresh.length === 0) return Promise.resolve(new Map<string, Outcome>())
    const cardRoot = card === undefined ? undefined : cardEl(card)
    if (cardRoot?.contains(document.activeElement) === true) cardRoot.focus({ preventScroll: true })
    else keepFocusInPlace()
    for (const d of fresh) inFlight.current.add(d.key)
    // 重试前收起上一次的结果句，免得和「正在采纳…」同时出现
    setOutcomes((prev) => { const next = new Map(prev); for (const d of fresh) next.delete(d.key); return next })
    setSending(prev => new Map([...prev, ...fresh.map(d => [d.key, action] as const)]))
    setUnknown(false)
    // 请求被拒和命令没做成一样：每份都按没处理成写
    const items = fresh.map(d => (revised === undefined ? commandItem(d) : { ...commandItem(d), revised }))
    return gateway.execute(session.sessionId, { cmd: 'review-drafts', action, items }).catch(() => undefined).then((r) => {
      if (r !== undefined && isOutcomeUnknown(r)) {
        for (const d of fresh) inFlight.current.delete(d.key)
        setSending((prev) => { const next = new Map(prev); for (const d of fresh) next.delete(d.key); return next })
        setUnknown(true)
        // 焦点还在卡上时盯住它：重取后这张卡拿掉了就近接住
        if (card !== undefined) keepFocusInPlace()
        return undefined
      }
      const results = r?.ok === true ? r.reviewDrafts : undefined
      const got = new Map<string, Outcome>()
      for (const d of fresh) {
        inFlight.current.delete(d.key)
        const { itemId } = commandItem(d)
        const one = results?.find(x => x.decisionId === d.run.entryId && x.itemId === itemId)
        const outcome = one !== undefined && (REVIEW_DRAFT_OUTCOMES as readonly string[]).includes(one.outcome) ? one.outcome : 'failed'
        got.set(d.key, { outcome, action, ...(one?.receiptOp !== undefined ? { receiptOp: one.receiptOp } : {}), ...(one?.memoryId !== undefined ? { memoryId: one.memoryId } : {}) })
      }
      setSending((prev) => { const next = new Map(prev); for (const d of fresh) next.delete(d.key); return next })
      setOutcomes(prev => new Map([...prev, ...got]))
      if (revised !== undefined) {
        for (const d of fresh) {
          const { outcome } = got.get(d.key)!
          if (outcome === 'adopted') setRevisedOf(prev => new Map(prev).set(d.key, revised))
          if (isActionable({ outcome, action })) continue
          closeOther(d.key)
        }
      }
      const refused = fresh.filter(d => d.kind === 'drill' && action === 'adopt' && ['stale', 'gone'].includes(got.get(d.key)!.outcome))
      if (refused.length > 0) setAdoptRefused(prev => new Set([...prev, ...refused.map(d => d.key)]))
      if ([...got.values()].some(o => o.outcome === 'adopted' || o.outcome === 'dismissed')) onChanged()
      return got
    })
  }
  const runBatch = (action: Action) => {
    // 从批量忽略的确认里提交：确认收起、按钮卸载，焦点回到「忽略所选」；「采纳所选」还在原处，不挪
    if (isConfirming) isFocusingDismiss.current = true
    setConfirming(false)
    const drafts = selectable.filter(d => picked.has(d.key))
    setPicked(new Set())
    void send(action, drafts).then((got) => {
      if (got !== undefined) { setSummary(summaryText(t, [...got.values()])); return }
      // 结果不明：退出选择，那句话写在标题下。焦点还在浮条上就落到标题（稿可能随重取拿掉，「选择」跟着不在）
      if (bar.current?.contains(document.activeElement) === true) {
        focusAfter.current = () => { focusRevealed(root.current?.querySelector<HTMLElement>('.pm-dreams-block-title') ?? undefined) }
      }
      setSelecting(false)
      setPicked(new Set())
      setSummary(undefined)
    })
  }
  const toggle = (key: string) => {
    setSummary(undefined)
    setPicked((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  const pickedCount = selectable.filter(d => picked.has(d.key)).length
  const blocked = noSession ?? (pickedCount === 0 ? '' : pickedCount > MAX_BATCH ? t('dreams.select.tooMany', { n: formatNumber(pickedCount), max: MAX_BATCH }) : undefined)
  const count = list.filter(d => openKeys.has(d.key) && isActionableDraft(d)).length
  const dismissConfirm = t(pickedCount === 1 ? 'dreams.select.dismissConfirm.one' : 'dreams.select.dismissConfirm', { n: formatNumber(pickedCount) })

  return (
    <section ref={root} className="pm-dreams-block" aria-labelledby={titleId}>
      <div className="pm-dreams-block-head">
        <h2 id={titleId} className="pm-dreams-block-title">{t('dreams.drafts.title')}</h2>
        {count > 0 ? <span className="pm-tab-count">{formatNumber(count)}</span> : null}
        <span className="pm-dreams-block-sub">{t('dreams.drafts.sub')}</span>
        {isSelecting || selectable.length === 0
          ? null
          : (
            <Button variant="ghost" size="sm" className="pm-dreams-select" onClick={() => {
              focusAfter.current = () => { bar.current?.querySelector<HTMLButtonElement>('button')?.focus() }
              setOthers(new Set())
              setSelecting(true)
              setSummary(undefined)
            }}
            >
              {t('dreams.drafts.select')}
            </Button>
          )}
      </div>
      {isUnknown ? <p className="pm-pending-error" role="status">{t('command.outcomeUnknown')}</p> : null}
      <div className="pm-dreams-drafts">
        {shown.map((d) => {
          const { key, run, state } = d
          const name = draftName(t, d)
          const notDone = ({ outcome, action }: { outcome: ReviewDraftOutcome; action: Action }) => t(
            action === 'dismiss' ? (outcome === 'stale' ? 'dreams.drafts.stale.dismiss' : `dreams.drafts.${outcome}`)
              : d.kind === 'drill' && outcome === 'stale' ? 'dreams.drafts.stale.drill'
                : d.kind === 'drill' && outcome === 'gone' ? 'dreams.drafts.gone.drill'
                  : `dreams.drafts.${outcome}`,
            { name },
          )
          const isOther = others.has(key)
          const revised = revisedOf.get(key)
          const isRevised = state.kind === 'adopted' && !state.isUndone && revised !== undefined
          const card = cardOf(d, name)
          const shownCard = isRevised ? { ...card, content: revised.content, ...(revised.summary !== undefined ? { summary: revised.summary } : {}) } : card
          const isOpen = state.kind === 'open' && !isSelecting && isActionableDraft(d)
          const busy = sending.has(key) ? t(sending.get(key) === 'adopt' ? 'dreams.drafts.adopting' : 'dreams.drafts.dismissing') : undefined
          const dismiss = () => { void send('dismiss', [d], key) }
          return (
            <article key={key} className="pm-dreams-draft" aria-label={name} tabIndex={-1} data-draft-key={key}>
              {isSelecting && isPickable(d)
                ? <input type="checkbox" className="pm-dreams-pick" aria-label={t('dreams.select.pick', { name })} checked={picked.has(key)} disabled={isConfirming} onChange={() => { toggle(key) }} />
                : null}
              <div className="pm-dreams-draft-body">
                <div className="pm-dreams-draft-head">
                  <h3 className="pm-dreams-draft-name">{name}</h3>
                  {isOpen && !isOther && busy === undefined
                    ? <div className="pm-pending-aside"><DismissButton label={t('dreams.drafts.dismiss')} unavailable={noSession} onClick={dismiss} /></div>
                    : null}
                </div>
                <MemoryCard
                  memory={shownCard}
                  now={now}
                  {...cardTypeProps(t, d, config?.customTypes)}
                  projectName={scope.kind === 'all' ? scopeLabel(run.scope, t) : undefined}
                  collapsible
                />
                {d.kind === 'drill' && d.proposal.summary !== undefined
                  ? <p className="pm-dreams-draft-summary">{t(d.proposal.kind === 'recovered' ? 'dreams.drafts.summary.recovered' : 'dreams.drafts.summary.refine', { summary: isRevised && revised.summary !== undefined ? revised.summary : d.proposal.summary })}</p>
                  : null}
                {state.kind === 'dismissed'
                  ? <ResultLine chip={t('dreams.drafts.dismissed')}>{t('dreams.drafts.dismissed.text')}</ResultLine>
                  : state.kind === 'adopted'
                    ? (
                      <>
                        <ResultLine
                          chip={t(state.isUndone ? 'dreams.drafts.undone' : 'dreams.drafts.adopted')}
                          undo={(
                            <>
                              {state.receiptOp === undefined || state.isUndone
                                ? null
                                : (
                                  <Button variant="ghost" size="sm" unavailable={undo.unavailable(key)} onClick={() => {
                                    undo.run(key, { cmd: 'undo', decisionId: run.entryId, op: state.receiptOp! }, { onOk: () => { setUndone(prev => new Set(prev).add(key)); onChanged() } })
                                  }}
                                  >
                                    {t('dreams.drafts.undo')}
                                  </Button>
                                )}
                              {state.memoryId === undefined || state.isUndone
                                ? null
                                : (
                                  <button type="button" className="pm-link" onClick={() => { nav.navigate({ view: 'library', scope: targetScope(d), memoryId: state.memoryId!, detail: true }) }}>
                                    {t('dreams.drafts.edit')}
                                  </button>
                                )}
                            </>
                          )}
                        >
                          {state.isUndone ? t('dreams.drafts.adopted.undone')
                            : isRevised ? t(d.kind === 'drill' ? 'dreams.drafts.adopted.refineRevised' : 'dreams.drafts.adopted.createRevised', { name })
                              : adoptedText(t, d, name)}
                        </ResultLine>
                        <CommandFeedback runner={undo} id={key} />
                      </>
                    )
                    : state.kind === 'elsewhere'
                      ? <p className="pm-pending-error" role="status">{notDone(state)}</p>
                      : (
                        <>
                          <AdviceNote>{d.kind === 'review' ? adviceText(t, run, d.item) : proposalAdvice(t, d.proposal, name)}</AdviceNote>
                          {d.kind === 'review' ? <Evidence run={run} item={d.item} now={now} /> : d.proposal.original !== undefined ? <OriginalFold text={d.proposal.original} /> : null}
                          {state.local !== undefined ? <p className="pm-pending-error" role="status">{notDone(state.local)}</p> : null}
                          {busy !== undefined && !isOther
                            ? (
                              <p className="pm-dreams-sending" role="status">
                                <span className="pm-run-spinner" aria-hidden="true" />
                                {busy}
                              </p>
                            )
                            : !isOpen ? null
                              : isOther
                                ? (
                                  <DraftOther
                                    d={d}
                                    card={card}
                                    session={session}
                                    unavailable={busy ?? noSession}
                                    onClose={() => { closeOther(key) }}
                                    onDismiss={() => { closeOther(key); dismiss() }}
                                    onApply={(draft) => { void send('adopt', [d], key, revisedFor(d, draft)) }}
                                  />
                                )
                                : state.canAdopt
                                  ? (
                                    <ActionRow
                                      primary={{ label: t('dreams.drafts.adopt'), onClick: () => { void send('adopt', [d], key) } }}
                                      onOther={() => { setOthers(prev => new Set(prev).add(key)) }}
                                      unavailable={noSession}
                                    />
                                  )
                                  : null}
                        </>
                      )}
              </div>
            </article>
          )
        })}
      </div>
      {!isExpanded && !isSelecting && list.length > SHOWN
        ? (
          <button type="button" className="pm-link pm-link--muted pm-dreams-more" onClick={() => {
            const key = list[SHOWN]!.key
            focusAfter.current = () => { focusRevealed(cardEl(key)) }
            setExpanded(true)
          }}
          >
            {t('dreams.drafts.more', { n: formatNumber(list.length - SHOWN) })}
          </button>
        )
        : null}
      {isSelecting
        ? (
          <div ref={bar} className="pm-lib-selbar pm-dreams-selbar" role="group" aria-label={t('dreams.select.bar')}>
            <p className="pm-lib-selbar-count" role="status">
              {summary ?? (pickedCount > MAX_BATCH
                ? t('dreams.select.tooMany', { n: formatNumber(pickedCount), max: MAX_BATCH })
                : t('dreams.select.count', { n: formatNumber(pickedCount) }))}
            </p>
            {isConfirming
              ? (
                <div className="pm-pending-confirm" role="group" aria-label={dismissConfirm}>
                  <p className="pm-pending-text">{dismissConfirm}</p>
                  <div className="pm-pending-actions">
                    <Button variant="ghost" autoFocus onClick={() => { isFocusingDismiss.current = true; setConfirming(false) }}>{t('dreams.select.cancel')}</Button>
                    <Button unavailable={noSession} onClick={() => { runBatch('dismiss') }}>{t('dreams.drafts.dismiss')}</Button>
                  </div>
                </div>
              )
              : (
                <>
                  <Button onClick={() => { setSummary(undefined); setPicked(new Set(selectable.map(d => d.key))) }}>{t('dreams.select.all')}</Button>
                  <Button variant="ghost" onClick={() => {
                    // 回到「选择」；稿都处理完了「选择」就不画了，落到这一块的标题
                    focusAfter.current = () => {
                      const select = root.current?.querySelector<HTMLButtonElement>('.pm-dreams-select') ?? undefined
                      if (select !== undefined) select.focus()
                      else focusRevealed(root.current?.querySelector<HTMLElement>('.pm-dreams-block-title') ?? undefined)
                    }
                    setSelecting(false)
                    setPicked(new Set())
                    setSummary(undefined)
                  }}
                  >
                    {t('dreams.select.cancel')}
                  </Button>
                  <Button className="pm-dreams-dismiss-picked" unavailable={blocked} onClick={() => { setConfirming(true) }}>{t('dreams.select.dismiss')}</Button>
                  <Button variant="primary" unavailable={blocked} onClick={() => { runBatch('adopt') }}>{t('dreams.select.adopt')}</Button>
                </>
              )}
          </div>
        )
        : null}
    </section>
  )
}

/** 报告里这份稿处理过没有：回看补记的看 draftState，推断补充看 state。 */
function reportedOf(d: Draft | undefined): { state: string | undefined; receiptOp: string | undefined; memoryId: string | undefined; isUndone: boolean } | undefined {
  if (d === undefined) return undefined
  return d.kind === 'review'
    ? { state: d.item.draftState, receiptOp: d.item.receiptOp, memoryId: d.item.memoryId, isUndone: d.item.isUndone === true }
    : { state: d.proposal.state, receiptOp: d.proposal.receiptOp, memoryId: d.proposal.memoryId, isUndone: d.proposal.isUndone === true }
}

/** review-drafts 里的一项：推断补充带来源。 */
const commandItem = (d: Draft) => (d.kind === 'review'
  ? { decisionId: d.run.entryId, itemId: d.item.id }
  : { decisionId: d.run.entryId, itemId: d.proposal.id!, source: 'drill' as const })

/** 「应用」时那一项的 revised：采纳只写正文、摘要；细化稿不带摘要时也不写摘要，不带 summary。 */
const revisedFor = (d: Draft, draft: EditDraft): RevisedDraft => (d.kind === 'drill' && d.proposal.summary === undefined
  ? { content: draft.content }
  : { content: draft.content, summary: draft.summary })

/** 能交给模型改的稿：新建稿、细化稿。补证稿只补出处、补回稿只记进历史，没有可改的稿。 */
const canHandOff = (d: Draft) => (d.kind === 'review' ? d.item.draft.adopt.kind === 'create' : d.proposal.kind === 'refine')

/**
 * 「其他处理」面板：能交给模型的挂 ModelEditPanel（直接处理一项「忽略」，常用要求「纠正内容」「补充信息」，对照左栏「梦境的稿」），
 * 生成发 draft-edit 带这份稿（dreamDraft），对照里原来的一侧是卡上的稿；不能交给模型的挂 OptionsPanel，只有一句原因和「忽略」。
 * unavailable：这张卡命令在途（「正在采纳…」）或没有会话，面板标不可用。
 */
function DraftOther({ d, card, session, unavailable, onClose, onDismiss, onApply }: {
  d: Draft
  card: MemoryCardData
  session: BorrowedSession
  unavailable: string | undefined
  onClose: () => void
  onDismiss: () => void
  onApply: (draft: EditDraft) => void
}) {
  const t = useT()
  const ask = t('dreams.drafts.ask')
  const options: Option[] = [{ id: 'dismiss', text: t('dreams.drafts.dismiss'), onPick: onDismiss }]
  if (!canHandOff(d)) {
    const reason = t(d.kind === 'review' ? 'dreams.drafts.noModel.corroborate' : 'dreams.drafts.noModel.recovered')
    return <OptionsPanel label={ask} options={options} note={reason} unavailable={unavailable} onClose={onClose} />
  }
  return (
    <ModelEditPanel
      memories={[card]}
      base={{ content: card.content, summary: card.summary, name: card.name, tags: [] }}
      session={session}
      unavailable={unavailable}
      other={{ ask, options, requests: COMMON_REQUESTS.dreamDraft }}
      dreamDraft={commandItem(d)}
      beforeLabel={t('dreams.drafts.compare.before')}
      onClose={onClose}
      onApply={onApply}
    />
  )
}

/** 卡上的名字：回看补记的稿写稿名，推断补充写给哪条记忆。 */
const draftName = (t: Translate, d: Draft) => (d.kind === 'review' ? d.item.draft.name : nameOf(t, d.run, d.proposal.memoryId))

/** 记忆卡的类型和折叠：推断补充按目标这条的类型（读不到时不写），内容超过 4 行收起。 */
function cardTypeProps(t: Translate, d: Draft, customTypes: Parameters<typeof typeLabel>[2]['customTypes']) {
  if (d.kind === 'review') return { typeLabel: typeLabel(t, d.item.draft.type, { customTypes }) }
  return { collapsedLines: PROPOSAL_LINES, ...(d.proposal.type === undefined ? { hideType: true } : { typeLabel: typeLabel(t, d.proposal.type, { customTypes }) }) }
}

/**
 * 稿画成记忆卡：正文、类型、范围（批次的范围），来源按来历（原话算你，推断算 agent），时间是这次运行。
 * 推断补充写补上后的内容和摘要，来源算 agent。
 */
function cardOf(d: Draft, name: string): MemoryCardData {
  const { run } = d
  const common = {
    name, scope: run.scope.kind === 'global' ? 'global' as const : 'workspace' as const, ...(run.scope.kind === 'workspace' ? { workspacePath: run.scope.workspacePath } : {}),
    tags: [], createdAt: run.at, updatedAt: run.at, lastConfirmedAt: run.at, filePath: '',
  }
  return d.kind === 'review'
    ? {
      ...common, id: d.item.id, type: d.item.draft.type, summary: d.item.draft.summary, content: d.item.draft.content,
      sourceMode: d.item.kind === 'stated' ? 'user-explicit' : 'agent-inferred',
    }
    : { ...common, id: d.key, type: d.proposal.type ?? '', summary: d.proposal.summary ?? '', content: d.proposal.content, sourceMode: 'agent-inferred' }
}

/** 推断补充的建议区：补内容还是补回历史版本，后接模型写的理由。 */
function proposalAdvice(t: Translate, proposal: Proposal, name: string): string {
  const advice = t(proposal.kind === 'recovered' ? 'dreams.drafts.advice.recovered' : 'dreams.drafts.advice.refine', { name })
  return proposal.reason === undefined ? advice : t('dreams.drafts.advice.withReason', { advice, reason: proposal.reason })
}

/** 「对照原文」：目标这条现在的正文，默认收起。 */
function OriginalFold({ text }: { text: string }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const id = useId()
  return (
    <>
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} aria-controls={id} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.drafts.original')}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen ? <p id={id} className="pm-dreams-original">{text}</p> : null}
    </>
  )
}

/** 报告里记忆的名称；找不到写「一条已不在的记忆」。 */
export const nameOf = (t: Translate, run: DreamsRunReport, memoryId: string | undefined) =>
  (memoryId === undefined ? undefined : run.names[memoryId]) ?? t('dreams.runs.gone')

/**
 * 一条记忆的名字，按它所在的范围：报告带了名字用它；没带时只有它就在这次运行的范围里（名称表按这个范围取的）才查名称表，
 * 别的范围的写名字读不到并写明在哪，不借名称表里同 id 那条的名字。
 */
export function scopedName(t: Translate, run: DreamsRunReport, memoryId: string | undefined, scope: Scope | undefined, name: string | undefined): string {
  if (name !== undefined) return name
  if (scope === undefined || sameScope(scope, run.scope)) return nameOf(t, run, memoryId)
  return scope.kind === 'global' ? t('dreams.runs.nameUnreadable.global') : t('dreams.runs.nameUnreadable.workspace', { scope: baseName(scope.workspacePath) })
}

/** 采纳会写到的那一条在哪个范围：补证的是目标所在的范围（可能是全局），新建的、推断补充的是这次运行的范围。 */
function targetScope(d: Draft): Scope {
  return d.kind === 'review' && d.item.draft.adopt.kind === 'corroborate' ? d.item.draft.adopt.scope ?? d.run.scope : d.run.scope
}

/** 补证目标的名字（见 scopedName）；目标是全局记忆时另写全局的说法，全局那条的名字读不到时写明。 */
function corroborateText(t: Translate, run: DreamsRunReport, item: ReviewDraft['item'], keys: { local: LocaleKey; global: LocaleKey; globalUnnamed: LocaleKey }): string {
  const { adopt } = item.draft
  if (adopt.scope?.kind === 'global' && run.scope.kind !== 'global') {
    return adopt.name === undefined ? t(keys.globalUnnamed) : t(keys.global, { name: adopt.name })
  }
  return t(keys.local, { name: scopedName(t, run, adopt.memoryId, adopt.scope, adopt.name) })
}

/** 建议区：按采纳动作和来历写来由和后果；全局候选补一句。 */
function adviceText(t: Translate, run: DreamsRunReport, item: ReviewDraft['item']): string {
  const { adopt } = item.draft
  const base = adopt.kind === 'corroborate' ? corroborateText(t, run, item, { local: 'dreams.drafts.advice.corroborate', global: 'dreams.drafts.advice.corroborateGlobal', globalUnnamed: 'dreams.drafts.advice.corroborateGlobalUnnamed' })
    : item.kind !== 'stated' ? t('dreams.drafts.advice.inferred')
      : item.target === undefined ? t('dreams.drafts.advice.nearUnknown')
        : t(item.target.relation === 'conflict' ? 'dreams.drafts.advice.conflict' : 'dreams.drafts.advice.near', { name: scopedName(t, run, item.target.memoryId, item.target.scope, item.target.name) })
  return item.draft.isGlobalCandidate === true ? `${base}${t('dreams.drafts.advice.global')}` : base
}

function adoptedText(t: Translate, d: Draft, name: string): string {
  if (d.kind === 'drill') return t(d.proposal.kind === 'recovered' ? 'dreams.drafts.adopted.recovered' : 'dreams.drafts.adopted.refine', { name })
  return d.item.draft.adopt.kind === 'corroborate'
    ? corroborateText(t, d.run, d.item, { local: 'dreams.drafts.adopted.corroborate', global: 'dreams.drafts.adopted.corroborateGlobal', globalUnnamed: 'dreams.drafts.adopted.corroborateGlobalUnnamed' })
    : t('dreams.drafts.adopted.create', { name })
}

/** 会话的显示名：标题，没有时「未命名会话」加 id 前 8 位。 */
export function sessionTitle(t: Translate, run: DreamsRunReport, sessionId: string): string {
  return run.review?.sessions.find(s => s.sessionId === sessionId)?.title ?? t('dreams.review.untitled', { id: sessionId.slice(0, 8) })
}

/** 依据行：第一条节选，用户说的写「依据是你的原话」，后接会话标题和日期。 */
function Evidence({ run, item, now }: { run: DreamsRunReport; item: ReviewItem; now: number }) {
  const t = useT()
  const [first] = item.excerpts
  if (first === undefined) return null
  return (
    <p className="pm-dreams-evidence">
      {t(first.speaker === 'user' ? 'dreams.drafts.evidence.user' : 'dreams.drafts.evidence.other')}
      {t('dreams.quoted', { text: first.text })}
      <span className="pm-dreams-evidence-source">{` — ${sessionTitle(t, run, first.sessionId)} · ${formatDay(run.at, now, t)}`}</span>
    </p>
  )
}

/** 批量处理之后的汇总：采纳了几份、忽略了几份；在别处处理过的（stale、gone）、没处理成的（busy、failed）另写。 */
function summaryText(t: Translate, results: readonly Outcome[]): string {
  const count = (...kinds: ReviewDraftOutcome[]) => results.filter(r => kinds.includes(r.outcome)).length
  const elsewhere = count('stale', 'gone')
  const failed = count('busy', 'failed')
  return t('dreams.select.result', { a: formatNumber(count('adopted')), b: formatNumber(count('dismissed')) })
    + (elsewhere > 0 ? t('dreams.select.result.elsewhere', { n: formatNumber(elsewhere) }) : '')
    + (failed > 0 ? t('dreams.select.result.failed', { n: formatNumber(failed) }) : '')
    + t('dreams.select.result.end')
}

export const draftCardsCss = `
.pm-dreams-drafts { display: flex; flex-direction: column; gap: 16px; }
.pm-dreams-draft { display: flex; gap: 10px; align-items: flex-start; }
.pm-dreams-draft-body { display: flex; flex-direction: column; gap: 8px; flex: 1; min-width: 0; }
.pm-dreams-pick { flex: none; margin: 4px 0 0; }
.pm-dreams-draft-head { display: flex; align-items: center; gap: 8px; min-height: 24px; }
.pm-dreams-draft-name { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-dreams-evidence { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-dreams-evidence-source { color: var(--pm-text-2); }
.pm-dreams-sending { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-more { align-self: flex-start; font-size: 12px; }
.pm-dreams-draft:focus { outline: none; }
.pm-dreams-draft + .pm-dreams-draft { padding-top: 16px; border-top: .5px solid var(--pm-line); }
.pm-dreams-draft-summary { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-dreams-original { margin: 0; padding-left: 12px; font-size: 12px; line-height: 1.6; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-dreams-selbar .pm-pending-confirm { flex-basis: 100%; }
`
