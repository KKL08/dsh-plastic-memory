/**
 * 等你看的稿：回看补记交给用户的、还能采纳的稿（批次整批撤销过的不进来）。没有稿时整块不画。
 * 稿卡同处理视图的容器：记忆卡（稿的正文、类型、范围、来源）→ 建议区（来由和采纳的后果）→ 依据原话节选 → 「忽略」「采纳」。
 * 模型写的正文、节选一律按纯文本显示。采纳、忽略发 review-drafts，逐份的结果原位换成结果行；处理过的卡这次停留期间留在原处，
 * 离开视图后从这一块消失（运行记录里照列）。单份忽略不确认，批量忽略先原位确认。
 * 卡的状态每次都以最新的报告为准（别的窗口采纳、撤销、忽略后跟着变；报告里稿不在了卡就拿掉）；报告还说等着定时才看本地的结果。
 * 本地只记卡的位置和内容、自己命令的结果。采纳之后给「去修改 ›」跳到记忆查看那一条。
 * 「选择」进入选择模式：卡片左边复选框，底部浮条一次处理所选（服务端逐份处理、不整批回滚），完成后浮条写结果汇总。
 */
import { useEffect, useId, useRef, useState } from 'react'
import { REVIEW_DRAFT_OUTCOMES, sameScope, type DreamsRunReport, type MemoryCard as MemoryCardData, type ReviewDraftOutcome, type Scope } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { useCommandRunner } from '../command/useCommandRunner.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { typeLabel } from '../type-label.ts'
import { AdviceNote, ResultLine } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import { MemoryCard } from '../ui/MemoryCard.tsx'
import { draftKey, openDrafts, type ReadyReport, type ReviewItem } from './report.ts'

/** 先露几份。 */
const SHOWN = 5
/** review-drafts 一次最多几份（契约上限）。 */
const MAX_BATCH = 100

type Draft = { run: DreamsRunReport; item: ReviewItem & { draft: NonNullable<ReviewItem['draft']> } }
type Outcome = { outcome: ReviewDraftOutcome; receiptOp?: string | undefined; memoryId?: string | undefined }
/** 一张卡此刻怎样：最新的报告说处理过了以报告为准，还等着定时看本地的结果。 */
type CardState =
  | { kind: 'open'; local: Outcome | undefined }
  | { kind: 'adopted'; receiptOp: string | undefined; memoryId: string | undefined; isUndone: boolean }
  | { kind: 'dismissed' }
  | { kind: 'elsewhere'; outcome: 'stale' | 'gone' }

/** 还能再点采纳、忽略的结果：没有结果、忙、没处理成。 */
const isActionable = (o: Outcome | undefined) => o === undefined || o.outcome === 'busy' || o.outcome === 'failed'

export function DraftCards({ scope, session, nav, report, now, onChanged }: {
  scope: PageScope
  session: BorrowedSession
  nav: NavStore
  report: ReadyReport
  now: number
  /** 采纳或忽略做成了：重取报告。 */
  onChanged: () => void
}) {
  const t = useT()
  const gateway = useGateway()
  const config = gateway.useConfig()
  const undo = useCommandRunner(session)
  const [outcomes, setOutcomes] = useState<ReadonlyMap<string, Outcome>>(new Map())
  const [undone, setUndone] = useState<ReadonlySet<string>>(new Set())
  const [sending, setSending] = useState<ReadonlyMap<string, 'adopt' | 'dismiss'>>(new Map())
  const [isExpanded, setExpanded] = useState(false)
  const [isSelecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [isConfirming, setConfirming] = useState(false)
  const [summary, setSummary] = useState<string>()
  const titleId = useId()
  const bar = useRef<HTMLDivElement>(null)
  const isFocusingDismiss = useRef(false)
  useEffect(() => {
    if (!isFocusingDismiss.current || isConfirming) return
    isFocusingDismiss.current = false
    bar.current?.querySelector<HTMLButtonElement>('.pm-dreams-dismiss-picked')?.focus()
  })

  // 处理过的卡这次停留期间留在原处（位置和内容按上一次见到的画）；状态取最新的报告
  const seen = useRef(new Map<string, Draft>())
  const open = openDrafts(report) as Draft[]
  for (const d of open) seen.current.set(draftKey(d.run.entryId, d.item.id), d)
  const openKeys = new Set(open.map(d => draftKey(d.run.entryId, d.item.id)))
  const latest = new Map(report.runs.flatMap(r => (r.review?.items ?? []).map(item => [draftKey(r.entryId, item.id), { run: r, item }] as const)))
  const stateOf = (key: string): CardState => {
    const local = outcomes.get(key)
    const item = latest.get(key)?.item
    if (item?.draftState === 'adopted') {
      return { kind: 'adopted', receiptOp: item.receiptOp ?? local?.receiptOp, memoryId: item.memoryId ?? local?.memoryId, isUndone: item.isUndone === true || undone.has(key) }
    }
    if (item?.draftState === 'dismissed') return { kind: 'dismissed' }
    if (local?.outcome === 'adopted') return { kind: 'adopted', receiptOp: local.receiptOp, memoryId: local.memoryId, isUndone: undone.has(key) }
    if (local?.outcome === 'dismissed') return { kind: 'dismissed' }
    if (local?.outcome === 'stale' || local?.outcome === 'gone') return { kind: 'elsewhere', outcome: local.outcome }
    // 报告里不能再采纳了（整批撤销、状态读不懂）：当别处处理过
    return openKeys.has(key) ? { kind: 'open', local } : { kind: 'elsewhere', outcome: 'stale' }
  }
  const list = [...seen.current]
    .filter(([key]) => latest.has(key) && (openKeys.has(key) || outcomes.has(key)))
    .map(([key, d]) => ({ key, ...d, state: stateOf(key) }))
  if (list.length === 0) return null
  const shown = isExpanded || isSelecting ? list : list.slice(0, SHOWN)
  const selectable = list.filter(d => d.state.kind === 'open' && isActionable(d.state.local) && !sending.has(d.key))

  const send = (action: 'adopt' | 'dismiss', drafts: ReadonlyArray<{ key: string; run: DreamsRunReport; item: ReviewItem }>) => {
    if (session.kind !== 'ready' || drafts.length === 0) return Promise.resolve(new Map<string, Outcome>())
    setSending(prev => new Map([...prev, ...drafts.map(d => [d.key, action] as const)]))
    return gateway.execute(session.sessionId, { cmd: 'review-drafts', action, items: drafts.map(d => ({ decisionId: d.run.entryId, itemId: d.item.id })) }).then((r) => {
      const got = new Map<string, Outcome>()
      for (const d of drafts) {
        const one = r.ok ? r.reviewDrafts?.find(x => x.decisionId === d.run.entryId && x.itemId === d.item.id) : undefined
        const outcome = one !== undefined && (REVIEW_DRAFT_OUTCOMES as readonly string[]).includes(one.outcome) ? one.outcome : 'failed'
        got.set(d.key, { outcome, ...(one?.receiptOp !== undefined ? { receiptOp: one.receiptOp } : {}), ...(one?.memoryId !== undefined ? { memoryId: one.memoryId } : {}) })
      }
      setSending((prev) => { const next = new Map(prev); for (const d of drafts) next.delete(d.key); return next })
      setOutcomes(prev => new Map([...prev, ...got]))
      if ([...got.values()].some(o => o.outcome === 'adopted' || o.outcome === 'dismissed')) onChanged()
      return got
    })
  }
  const runBatch = (action: 'adopt' | 'dismiss') => {
    setConfirming(false)
    const drafts = selectable.filter(d => picked.has(d.key))
    setPicked(new Set())
    void send(action, drafts).then((got) => { setSummary(summaryText(t, [...got.values()])) })
  }
  const toggle = (key: string) => {
    setSummary(undefined)
    setPicked((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  const pickedCount = selectable.filter(d => picked.has(d.key)).length
  const blocked = pickedCount === 0 ? '' : pickedCount > MAX_BATCH ? t('dreams.select.tooMany', { n: formatNumber(pickedCount), max: MAX_BATCH }) : undefined

  return (
    <section className="pm-dreams-block" aria-labelledby={titleId}>
      <div className="pm-dreams-block-head">
        <h2 id={titleId} className="pm-dreams-block-title">{t('dreams.drafts.title')}</h2>
        <span className="pm-tab-count">{formatNumber(open.length)}</span>
        <span className="pm-dreams-block-sub">{t('dreams.drafts.sub')}</span>
        {isSelecting ? null : <Button variant="ghost" size="sm" onClick={() => { setSelecting(true); setSummary(undefined) }}>{t('dreams.drafts.select')}</Button>}
      </div>
      <div className="pm-dreams-drafts">
        {shown.map(({ key, run, item, state }) => {
          const isPickable = isSelecting && state.kind === 'open' && isActionable(state.local) && !sending.has(key)
          return (
            <article key={key} className="pm-dreams-draft" aria-label={item.draft.name}>
              {isPickable
                ? <input type="checkbox" className="pm-dreams-pick" aria-label={t('dreams.select.pick', { name: item.draft.name })} checked={picked.has(key)} onChange={() => { toggle(key) }} />
                : null}
              <div className="pm-dreams-draft-body">
                <h3 className="pm-dreams-draft-name">{item.draft.name}</h3>
                <MemoryCard
                  memory={cardOf(run, item)}
                  now={now}
                  typeLabel={typeLabel(t, item.draft.type, { customTypes: config?.customTypes })}
                  projectName={scope.kind === 'all' ? scopeLabel(run.scope, t) : undefined}
                  collapsible
                />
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
                                  <button type="button" className="pm-link" onClick={() => { nav.navigate({ view: 'library', scope: targetScope(run, item), memoryId: state.memoryId!, detail: true }) }}>
                                    {t('dreams.drafts.edit')}
                                  </button>
                                )}
                            </>
                          )}
                        >
                          {adoptedText(t, run, item)}
                        </ResultLine>
                        <CommandFeedback runner={undo} id={key} />
                      </>
                    )
                    : state.kind === 'elsewhere'
                      ? <p className="pm-pending-error" role="status">{t(`dreams.drafts.${state.outcome}`)}</p>
                      : (
                        <>
                          <AdviceNote>{adviceText(t, run, item)}</AdviceNote>
                          <Evidence run={run} item={item} now={now} />
                          {state.local !== undefined ? <p className="pm-pending-error" role="status">{t(`dreams.drafts.${state.local.outcome}`)}</p> : null}
                          {sending.has(key)
                            ? (
                              <p className="pm-dreams-sending" role="status">
                                <span className="pm-run-spinner" aria-hidden="true" />
                                {t(sending.get(key) === 'adopt' ? 'dreams.drafts.adopting' : 'dreams.drafts.dismissing')}
                              </p>
                            )
                            : isSelecting
                              ? null
                              : (
                                <div className="pm-pending-actions">
                                  <Button variant="ghost" onClick={() => { void send('dismiss', [{ key, run, item }]) }}>{t('dreams.drafts.dismiss')}</Button>
                                  <Button onClick={() => { void send('adopt', [{ key, run, item }]) }}>{t('dreams.drafts.adopt')}</Button>
                                </div>
                              )}
                        </>
                      )}
              </div>
            </article>
          )
        })}
      </div>
      {!isExpanded && !isSelecting && list.length > SHOWN
        ? <button type="button" className="pm-link pm-dreams-more" onClick={() => { setExpanded(true) }}>{t('dreams.drafts.more', { n: formatNumber(list.length - SHOWN) })}</button>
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
                <div className="pm-pending-confirm" role="group" aria-label={t('dreams.select.dismissConfirm', { n: formatNumber(pickedCount) })}>
                  <p className="pm-pending-text">{t('dreams.select.dismissConfirm', { n: formatNumber(pickedCount) })}</p>
                  <div className="pm-pending-actions">
                    <Button variant="ghost" autoFocus onClick={() => { isFocusingDismiss.current = true; setConfirming(false) }}>{t('dreams.select.cancel')}</Button>
                    <Button onClick={() => { runBatch('dismiss') }}>{t('dreams.drafts.dismiss')}</Button>
                  </div>
                </div>
              )
              : (
                <>
                  <Button onClick={() => { setSummary(undefined); setPicked(new Set(selectable.map(d => d.key))) }}>{t('dreams.select.all')}</Button>
                  <Button variant="ghost" onClick={() => { setSelecting(false); setPicked(new Set()); setSummary(undefined) }}>{t('dreams.select.cancel')}</Button>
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

/** 稿画成记忆卡：正文、类型、范围（批次的范围），来源按来历（原话算你，推断算 agent），时间是这次运行。 */
function cardOf(run: DreamsRunReport, item: Draft['item']): MemoryCardData {
  return {
    id: item.id, name: item.draft.name, type: item.draft.type,
    scope: run.scope.kind === 'global' ? 'global' : 'workspace', ...(run.scope.kind === 'workspace' ? { workspacePath: run.scope.workspacePath } : {}),
    summary: item.draft.summary, content: item.draft.content, tags: [],
    sourceMode: item.kind === 'stated' ? 'user-explicit' : 'agent-inferred',
    createdAt: run.at, updatedAt: run.at, lastConfirmedAt: run.at, filePath: '',
  }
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

/** 采纳会写到的那一条在哪个范围：补证的是目标所在的范围（可能是全局），新建的是这次运行的范围。 */
function targetScope(run: DreamsRunReport, item: Draft['item']): Scope {
  return item.draft.adopt.kind === 'corroborate' ? item.draft.adopt.scope ?? run.scope : run.scope
}

/** 补证目标的名字（见 scopedName）；目标是全局记忆时另写全局的说法，全局那条的名字读不到时写明。 */
function corroborateText(t: Translate, run: DreamsRunReport, item: Draft['item'], keys: { local: LocaleKey; global: LocaleKey; globalUnnamed: LocaleKey }): string {
  const { adopt } = item.draft
  if (adopt.scope?.kind === 'global' && run.scope.kind !== 'global') {
    return adopt.name === undefined ? t(keys.globalUnnamed) : t(keys.global, { name: adopt.name })
  }
  return t(keys.local, { name: scopedName(t, run, adopt.memoryId, adopt.scope, adopt.name) })
}

/** 建议区：按采纳动作和来历写来由和后果；全局候选补一句。 */
function adviceText(t: Translate, run: DreamsRunReport, item: Draft['item']): string {
  const { adopt } = item.draft
  const base = adopt.kind === 'corroborate' ? corroborateText(t, run, item, { local: 'dreams.drafts.advice.corroborate', global: 'dreams.drafts.advice.corroborateGlobal', globalUnnamed: 'dreams.drafts.advice.corroborateGlobalUnnamed' })
    : item.kind !== 'stated' ? t('dreams.drafts.advice.inferred')
      : item.target === undefined ? t('dreams.drafts.advice.nearUnknown')
        : t(item.target.relation === 'conflict' ? 'dreams.drafts.advice.conflict' : 'dreams.drafts.advice.near', { name: scopedName(t, run, item.target.memoryId, item.target.scope, item.target.name) })
  return item.draft.isGlobalCandidate === true ? `${base}${t('dreams.drafts.advice.global')}` : base
}

function adoptedText(t: Translate, run: DreamsRunReport, item: Draft['item']): string {
  return item.draft.adopt.kind === 'corroborate'
    ? corroborateText(t, run, item, { local: 'dreams.drafts.adopted.corroborate', global: 'dreams.drafts.adopted.corroborateGlobal', globalUnnamed: 'dreams.drafts.adopted.corroborateGlobalUnnamed' })
    : t('dreams.drafts.adopted.create', { name: item.draft.name })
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
      {`「${first.text}」`}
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
.pm-dreams-draft-name { margin: 0; font-size: 13px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-dreams-evidence { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-dreams-evidence-source { color: var(--pm-caption); }
.pm-dreams-sending { display: flex; align-items: center; justify-content: flex-end; gap: 6px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-more { align-self: flex-start; font-size: 12px; }
.pm-dreams-selbar .pm-pending-confirm { flex-basis: 100%; }
`
