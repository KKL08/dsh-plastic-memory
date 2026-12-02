/**
 * 运行记录：每次运行一行可折叠的标题「时间 · 状态」，行尾「撤销这次全部」；展开后一行计数，再按组逐项：
 * 直接做了的、直接处理的矛盾、整理索引、下钻、回看补记（按会话分小段）。最近一次展开，其余收起，超过 5 次的收进「展开更早的」。
 * - 撤销按钮能不能点只作提示，以点下时 undo 的结果为准；正在运行的那次显示、不能撤；改前快照过了保留期的不给按钮，写过期。
 *   直接做了的、矛盾处理组、补记写下的、采纳过的稿、下钻补上的都按报告里的回执 op 给单撤。
 * - 整批撤销先原位确认；全有或全无，被挡住时写卡在哪一项（失败结果的 undoBlock），名称点了展开这次运行、把焦点放到那一项。
 *   要动别的项目时同其他命令原位确认，确认后带 allowCrossWorkspace 重发。
 * - 直接做了的每项写一句后果，展开写依据（没有时写明没有）和逐字段的改前改后。
 *   没有补记报告的运行撤完后条目就没了，这次停留期间仍按上一次见到的列着、标已整批撤销。
 * - 模型写的理由、节选、会话标题按纯文本显示；不认识的种类、状态、原因走通用文案并带原文代码。
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react'
import type { DreamsRunReport } from '../../src/gui/contract.ts'
import { CommandFeedback } from '../command/confirm.tsx'
import { useCommandRunner, type CommandRunner } from '../command/useCommandRunner.ts'
import type { UndoBlock } from '../command/protocol.ts'
import type { BorrowedSession } from '../gateway.ts'
import { formatCalendarDay, formatDayTime, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type PageScope } from '../nav.ts'
import { FlashRow } from '../library/shared.tsx'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { Icon } from '../ui/Icon.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import { nameOf, scopedName, sessionTitle } from './DraftCards.tsx'
import type { ReportLoad, ReviewItem } from './report.ts'

/** 先列几次。 */
const SHOWN = 5

/** 整批撤销的结果：做成（没撤的处数）或被挡住。 */
type WholeUndo = { kind: 'undone'; skipped: number } | { kind: 'blocked'; block: UndoBlock | undefined }

export function RunReport({ scope, session, load, isOff, retentionDays, focus, now, onChanged }: {
  scope: PageScope
  session: BorrowedSession
  load: ReportLoad
  /** 这个范围的梦境关着（有记录时上方写一句）。 */
  isOff: boolean
  /** 改前版本、最近删除的保留天数（取配置）。 */
  retentionDays: number
  /** 立即运行刚做完的那次：展开并滚到它（nonce 每次运行换新，同一批次再跑一次也展开）。 */
  focus?: { entryId: string; nonce: number } | undefined
  now: number
  onChanged: () => void
}) {
  const t = useT()
  const runner = useCommandRunner(session)
  const [isMore, setMore] = useState(false)
  const [whole, setWhole] = useState<ReadonlyMap<string, WholeUndo>>(new Map())
  const seen = useRef(new Map<string, DreamsRunReport>())
  const runs = load.kind === 'ready' ? load.report.runs : []
  for (const r of runs) seen.current.set(r.entryId, r)
  // 撤完后条目没了的：按上一次见到的接着列
  const kept = [...whole].flatMap(([id, w]) => (w.kind === 'undone' && !runs.some(r => r.entryId === id) ? [seen.current.get(id)!] : []))
  const list = [...runs, ...kept].sort((a, b) => b.at - a.at)
  const shown = isMore ? list : list.slice(0, SHOWN)

  let body: ReactNode
  if (load.kind === 'loading') body = <p className="pm-tab-message" role="status">{t('dreams.runs.loading')}</p>
  else if (load.kind !== 'ready') body = <p className="pm-tab-message" role="status">{t('dreams.runs.unreadable')}</p>
  else {
    body = (
      <>
        {!load.report.isComplete ? <p className="pm-dreams-note">{t('dreams.runs.partial')}</p> : null}
        {isOff && list.length > 0 ? <p className="pm-dreams-note">{t('dreams.runs.offNote')}</p> : null}
        {list.length === 0
          ? (load.report.isComplete ? <p className="pm-tab-message">{t('dreams.runs.empty')}</p> : null)
          : (
            <ul className="pm-dreams-runs">
              {shown.map((r, i) => (
                <Run
                  key={r.entryId}
                  run={r}
                  scope={scope}
                  isFirst={i === 0}
                  runner={runner}
                  whole={whole.get(r.entryId)}
                  retentionDays={retentionDays}
                  focusNonce={focus?.entryId === r.entryId ? focus.nonce : undefined}
                  now={now}
                  onWhole={(w) => { setWhole(prev => new Map(prev).set(r.entryId, w)); if (w.kind === 'undone') onChanged() }}
                  onChanged={onChanged}
                />
              ))}
            </ul>
          )}
        {!isMore && list.length > SHOWN
          ? <button type="button" className="pm-link pm-dreams-more" onClick={() => { setMore(true) }}>{t('dreams.runs.more', { n: formatNumber(list.length - SHOWN) })}</button>
          : null}
      </>
    )
  }
  return (
    <section className="pm-dreams-block" aria-label={t('dreams.runs.title')}>
      <div className="pm-dreams-block-head"><h2 className="pm-dreams-block-title">{t('dreams.runs.title')}</h2></div>
      {body}
    </section>
  )
}

const STOP_REASONS: Record<string, LocaleKey> = {
  'yielded': 'dreams.runs.stop.yielded',
  'failed': 'dreams.runs.stop.failed',
  'lost': 'dreams.runs.stop.lost',
  'model-unavailable': 'dreams.runs.stop.modelUnavailable',
}

function stateText(t: Translate, run: DreamsRunReport, whole: WholeUndo | undefined): string {
  if (whole?.kind === 'undone' || run.state === 'undone') return t('dreams.runs.state.undone')
  switch (run.state) {
    case 'running': return t('dreams.runs.state.running')
    case 'finished': return t('dreams.runs.state.finished')
    case 'partial': {
      // 认不出的停止原因写通用说明，带上原文代码
      const known = STOP_REASONS[run.stopReason ?? '']
      const reason = known !== undefined ? t(known)
        : run.stopReason === undefined ? t('dreams.runs.stop.other') : t('dreams.runs.stop.otherCode', { code: run.stopReason })
      return t('dreams.runs.state.partial', { reason })
    }
    default: return t('dreams.runs.state.unknown')
  }
}

const CHANGE_KINDS = ['create', 'edit', 'forget', 'keep', 'corroborate', 'set-validity', 'set-recall', 'link'] as const
const changeChip = (t: Translate, change: DreamsRunReport['changes'][number]) =>
  t(change.group !== undefined ? 'dreams.change.group'
    : (CHANGE_KINDS as readonly string[]).includes(change.kind) ? `dreams.change.${change.kind as (typeof CHANGE_KINDS)[number]}` : 'dreams.change.other')

/** 一段文案里嵌一段原文代码（等宽字）：文案用 {code} 占位。 */
function withCode(text: string, code: string): ReactNode {
  const [before, after] = text.split('\u0000')
  return <>{before}<code className="pm-dreams-code">{code}</code>{after}</>
}

function Run({ run, scope, isFirst, runner, whole, retentionDays, focusNonce, now, onWhole, onChanged }: {
  run: DreamsRunReport
  scope: PageScope
  isFirst: boolean
  runner: CommandRunner
  whole: WholeUndo | undefined
  retentionDays: number
  focusNonce: number | undefined
  now: number
  onWhole: (w: WholeUndo) => void
  onChanged: () => void
}) {
  const t = useT()
  const [isOpen, setOpen] = useState(isFirst)
  const [isConfirming, setConfirming] = useState(false)
  const [flashOp, setFlashOp] = useState<string>()
  // 这次停留里单撤做成的：重取的报告里那一项没了（矛盾组没了 op），仍按上一次见到的列着、写已撤销，名字也用那时显示的
  const [undoneKeys, setUndoneKeys] = useState<ReadonlySet<string>>(new Set())
  const seenChanges = useRef(new Map<string, { change: DreamsRunReport['changes'][number]; name: string | undefined }>())
  for (const c of run.changes) seenChanges.current.set(c.op, { change: c, name: run.names[c.memoryId] })
  const root = useRef<HTMLLIElement>(null)
  const isFocusingUndo = useRef(false)
  useEffect(() => {
    if (!isFocusingUndo.current || isConfirming) return
    isFocusingUndo.current = false
    root.current?.querySelector<HTMLButtonElement>('.pm-dreams-undo-all')?.focus()
  })
  // 立即运行做完的是这一次：展开、滚进视野（折起过也重新展开）
  useEffect(() => {
    if (focusNonce === undefined) return
    setOpen(true)
    root.current?.scrollIntoView?.({ block: 'start' })
  }, [focusNonce])
  const isUndone = whole?.kind === 'undone' || run.state === 'undone'
  const isRunning = run.state === 'running'
  const review = run.review
  const filled = run.drill?.filled ?? []
  // 补记写下的回执在回看补记那一段列，不在「直接做了的」里重复
  const reviewOps = new Set((review?.items ?? []).flatMap(i => (i.receiptOp !== undefined ? [i.receiptOp] : [])))
  const gone = [...seenChanges.current.values()].map(s => s.change).filter(c => undoneKeys.has(opKey(run.entryId, c.op)) && !run.changes.some(x => x.op === c.op))
  const changes = [...run.changes, ...gone].filter(c => !reviewOps.has(c.op))
  // 下钻补写的回执也在「直接做了的」里：那里给撤销，下钻那一行只列内容
  const listedOps = new Set(changes.flatMap(c => c.ops ?? [c.op]))
  const hasUndoable = run.changes.length > 0 || run.indexOps > 0 || run.results.some(r => r.op !== undefined)
    || filled.some(f => f.receiptOp !== undefined && f.isUndone !== true)
  const created = run.changes.filter(c => c.kind === 'create').length
  const wholeKey = `whole|${run.entryId}`

  const undoOne = (key: string, op: string, memoryId: string | undefined) => {
    runner.run(key, { cmd: 'undo', decisionId: run.entryId, op }, {
      onOk: () => { setUndoneKeys(prev => new Set(prev).add(key)); onChanged() },
      onFailed: (failure) => failure.code === 'stale'
        ? { kind: 'failed', code: 'stale', detail: t('dreams.runs.undo.stale', { name: nameOf(t, run, memoryId) }), isLocalized: false }
        : failure.code === 'busy' ? { kind: 'failed', code: 'busy', detail: 'dreams.runs.undo.busy', isLocalized: true } : false,
    })
  }
  // 整批撤销：被挡住时卡在哪一项（undoBlock）另写；要动别的项目时同其他命令原位确认
  const undoWhole = () => {
    setConfirming(false)
    runner.run(wholeKey, { cmd: 'undo', decisionId: run.entryId }, {
      onOk: (r) => { onWhole({ kind: 'undone', skipped: r.undoSkipped ?? 0 }) },
      onFailed: (failure) => {
        if (failure.undoBlock !== undefined || failure.code === 'stale') { onWhole({ kind: 'blocked', block: failure.undoBlock }); return true }
        return failure.code === 'busy' ? { kind: 'failed', code: 'busy', detail: 'dreams.runs.undo.busy', isLocalized: true } : false
      },
    })
  }
  const undoButton = (key: string, op: string, memoryId: string | undefined) => {
    if (isUndone) return null
    return (
      <Button variant="ghost" size="sm" unavailable={isRunning ? t('dreams.runs.runningHint') : runner.unavailable(key)} onClick={() => { undoOne(key, op, memoryId) }}>
        {t('dreams.runs.undo')}
      </Button>
    )
  }
  const doneChip = <Chip variant="result">{t('dreams.runs.undone')}</Chip>
  const doneText = (key: string) => (undoneKeys.has(key) ? doneChip : null)
  const expiredNote = <span className="pm-dreams-row-note">{t('dreams.runs.expired', { n: formatNumber(retentionDays) })}</span>
  /** 一个回执的撤销位：做成了写已撤销，过了保留期写过期，否则给按钮。 */
  const undoSlot = (op: string, memoryId: string | undefined, blockReason: string | undefined) => {
    const key = opKey(run.entryId, op)
    return doneText(key) ?? (blockReason === 'expired' ? expiredNote : undoButton(key, op, memoryId))
  }
  const flashProps = (ops: readonly string[]) => {
    const isFlashing = flashOp !== undefined && ops.includes(flashOp)
    return { flashing: isFlashing, takesFocus: isFlashing, onFlashEnd: () => { setFlashOp(undefined) } }
  }

  const corroborated = review?.items.filter(i => i.action === 'corroborated').length ?? 0
  const counts = [
    changes.length > 0 ? t('dreams.runs.count.changes', { n: formatNumber(changes.length) }) : '',
    run.results.length > 0 ? t('dreams.runs.count.results', { n: formatNumber(run.results.length) }) : '',
    run.indexOps > 0 ? t('dreams.runs.count.index', { n: formatNumber(run.indexOps) }) : '',
    filled.length > 0 ? t('dreams.runs.count.filled', { n: formatNumber(filled.length) }) : '',
    (review?.items.filter(i => i.action === 'created').length ?? 0) > 0 ? t('dreams.runs.count.review', { n: formatNumber(review!.items.filter(i => i.action === 'created').length) }) : '',
    corroborated > 0 ? t('dreams.runs.count.corroborated', { n: formatNumber(corroborated) }) : '',
    (review?.items.filter(i => i.action === 'handed').length ?? 0) > 0 ? t('dreams.runs.count.handed', { n: formatNumber(review!.items.filter(i => i.action === 'handed').length) }) : '',
  ].filter(s => s !== '')
  const block = whole?.kind === 'blocked' ? whole.block : undefined
  const isBlocked = whole?.kind === 'blocked'
  const wholeBusy = runner.stateOf(wholeKey).kind === 'busy'

  return (
    <li ref={root} className="pm-dreams-run-item">
      <div className="pm-dreams-run-head">
        <button type="button" className="pm-dreams-run-toggle" aria-expanded={isOpen} onClick={() => { setOpen(!isOpen) }}>
          {t('dreams.runs.head', { time: formatDayTime(run.at, now, t), state: stateText(t, run, whole) })}
          {scope.kind === 'all' ? <Chip variant="neutral">{scopeLabel(run.scope, t)}</Chip> : null}
        </button>
        {isUndone || !hasUndoable || isConfirming
          ? null
          : (
            <Button variant="ghost" size="sm" className="pm-dreams-undo-all" unavailable={isRunning ? t('dreams.runs.runningHint') : runner.unavailable(wholeKey)} onClick={() => { setConfirming(true) }}>
              {t('dreams.runs.undoAll')}
            </Button>
          )}
      </div>
      {isConfirming
        ? (
          <div className="pm-pending-confirm" role="group" aria-label={confirmText(t, created, retentionDays)}>
            <p className="pm-pending-text">{confirmText(t, created, retentionDays)}</p>
            <div className="pm-pending-actions">
              <Button variant="ghost" autoFocus onClick={() => { isFocusingUndo.current = true; setConfirming(false) }}>{t('dreams.runs.undoAll.cancel')}</Button>
              <Button onClick={undoWhole}>{t('dreams.runs.undoAll.ok')}</Button>
            </div>
          </div>
        )
        : null}
      {whole?.kind === 'undone' && whole.skipped > 0 ? <p className="pm-dreams-note">{t('dreams.runs.undoAll.skipped', { n: formatNumber(whole.skipped) })}</p> : null}
      {isBlocked && !wholeBusy
        ? (
          <p className="pm-pending-error pm-dreams-blocked" role="alert">
            <StatusMarker kind="pending" />
            <span>
              {block === undefined
                ? t('dreams.runs.undoAll.blocked.unknown')
                : blockedText(t, block, nameOf(t, run, block.memoryId), retentionDays, () => {
                  setOpen(true)
                  setFlashOp(block.op)
                })}
            </span>
          </p>
        )
        : null}
      <CommandFeedback runner={runner} id={wholeKey} />
      {isOpen
        ? (
          <div className="pm-dreams-run-body">
            <p className="pm-dreams-note">{counts.length > 0 ? counts.join(t('dreams.runs.count.sep')) : t('dreams.runs.nothing')}</p>
            {changes.length > 0
              ? (
                <Group title={t('dreams.runs.group.changes')}>
                  {changes.map(c => (
                    <FlashRow key={c.op} className="pm-dreams-row" {...flashProps(c.ops ?? [c.op])}>
                      <div className="pm-dreams-row-main">
                        <Chip variant="result">{changeChip(t, c)}</Chip>
                        <span className="pm-dreams-row-text">{`「${seenChanges.current.get(c.op)?.name ?? t('dreams.runs.gone')}」`}</span>
                        {undoSlot(c.op, c.memoryId, c.blockReason)}
                      </div>
                      <p className="pm-dreams-row-sub">{effectText(t, c)}</p>
                      {c.details !== undefined || c.excerpts !== undefined ? <ChangeDetails change={c} /> : null}
                      <CommandFeedback runner={runner} id={opKey(run.entryId, c.op)} />
                    </FlashRow>
                  ))}
                </Group>
              )
              : null}
            {run.results.length > 0
              ? (
                <Group title={t('dreams.runs.group.results')}>
                  {run.results.map((r) => {
                    // 按组记：撤过的组重取后没有 op
                    const key = `group|${run.entryId}|${r.group}`
                    return (
                      <FlashRow key={r.group} className="pm-dreams-row" {...flashProps(r.ops ?? (r.op === undefined ? [] : [r.op]))}>
                        <div className="pm-dreams-row-main">
                          {r.isImportant === true ? <Chip variant="neutral">{t('dreams.result.important')}</Chip> : null}
                          <span className="pm-dreams-row-text">{t('dreams.result.replaced', { newer: nameOf(t, run, r.newer), older: nameOf(t, run, r.older) })}</span>
                          {r.op === undefined ? (isUndone ? null : doneChip)
                            : doneText(key) ?? (r.blockReason === 'expired' ? expiredNote : undoButton(key, r.op, r.newer))}
                        </div>
                        <p className="pm-dreams-row-sub">{r.reason}</p>
                        {r.excerpts.map(e => <p key={`${e.sessionId}|${e.seq}`} className="pm-dreams-evidence">{`「${e.text}」`}</p>)}
                        {/* 有上限的时刻就按界面语言拼句；旧报告只有服务端存的整句，照原样显示 */}
                        {r.olderBoundAt !== undefined ? <p className="pm-dreams-row-sub">{t('dreams.result.olderBound', { date: formatCalendarDay(r.olderBoundAt, now, t) })}</p>
                          : r.olderBoundNote !== undefined ? <p className="pm-dreams-row-sub">{r.olderBoundNote}</p> : null}
                        <CommandFeedback runner={runner} id={key} />
                      </FlashRow>
                    )
                  })}
                </Group>
              )
              : null}
            {run.indexOps > 0 ? <p className="pm-dreams-row-sub">{t('dreams.index.line', { n: formatNumber(run.indexOps) })}</p> : null}
            {run.drill !== undefined
              ? (
                <Drill
                  run={run}
                  renderFilled={(f) => {
                    const op = f.receiptOp
                    const isListed = op !== undefined && listedOps.has(op)
                    return {
                      flash: flashProps(op === undefined || isListed ? [] : [op]),
                      undo: f.isUndone === true ? doneChip : op === undefined || isListed ? null : undoSlot(op, f.memoryId, f.blockReason),
                      feedback: op === undefined || isListed ? null : <CommandFeedback runner={runner} id={opKey(run.entryId, op)} />,
                    }
                  }}
                />
              )
              : null}
            {review !== undefined
              ? (
                <ReviewPart
                  run={run}
                  isUndone={isUndone}
                  flashOf={item => flashProps(item.receiptOp === undefined ? [] : [item.receiptOp])}
                  renderUndo={(item) => {
                    if (item.receiptOp === undefined || item.isUndone === true) return null
                    return undoSlot(item.receiptOp, item.memoryId, item.blockReason)
                  }}
                  renderFeedback={item => item.receiptOp === undefined ? null : <CommandFeedback runner={runner} id={opKey(run.entryId, item.receiptOp)} />}
                />
              )
              : null}
          </div>
        )
        : null}
    </li>
  )
}

function confirmText(t: Translate, created: number, retentionDays: number): string {
  return created > 0
    ? t('dreams.runs.undoAll.confirmCreated', { n: formatNumber(created), days: formatNumber(retentionDays) })
    : t('dreams.runs.undoAll.confirm')
}

const EFFECT_KINDS = ['create', 'edit', 'forget', 'keep', 'corroborate', 'set-validity', 'set-recall', 'link'] as const
const FIELDS = ['name', 'summary', 'content', 'tags', 'factTime', 'validFrom', 'validTo', 'recall'] as const
const fieldName = (t: Translate, field: string) => ((FIELDS as readonly string[]).includes(field) ? t(`dreams.field.${field as (typeof FIELDS)[number]}`) : field)

/** 直接做了的一项的后果：成组的说一起撤；改写说改了哪些字段；不认识的种类写通用说明带原文代码。 */
function effectText(t: Translate, change: DreamsRunReport['changes'][number]): string {
  if (change.group !== undefined) return t('dreams.effect.group', { n: formatNumber(change.ops?.length ?? 1) })
  if (change.kind === 'edit') {
    const fields = change.details?.flatMap(d => d.fields) ?? []
    return fields.length === 0 ? t('dreams.effect.edit.unknown') : t('dreams.effect.edit', { fields: fields.map(f => fieldName(t, f)).join(t('dreams.effect.sep')) })
  }
  return (EFFECT_KINDS as readonly string[]).includes(change.kind)
    ? t(`dreams.effect.${change.kind as Exclude<(typeof EFFECT_KINDS)[number], 'edit'>}`)
    : t('dreams.effect.other', { code: change.kind })
}

/** 「依据和改前改后」：展开写依据节选（没有时写明没有），再逐条逐字段写改前 → 改后。 */
function ChangeDetails({ change }: { change: DreamsRunReport['changes'][number] }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const excerpts = change.excerpts ?? []
  // 没有值的字段按服务端写的原因说；原因不认识或没写（上一个发布版的进程）写读不到
  const value = (text: string | undefined, state: string | undefined) => text !== undefined ? t('dreams.details.value', { text })
    : state === 'empty' ? t('dreams.details.empty')
      : state === 'changed' ? t('dreams.details.afterChanged')
        : state === 'unreadable' ? t('dreams.details.afterUnreadable')
          : t('dreams.details.unknown')
  return (
    <>
      <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} onClick={() => { setOpen(!isOpen) }}>
        {t('dreams.details.toggle')}
        <Icon name="chevronDownMedium" size={12} />
      </button>
      {isOpen
        ? (
          <div className="pm-dreams-details">
            {excerpts.length === 0
              ? <p className="pm-dreams-row-sub">{t('dreams.details.noEvidence')}</p>
              : excerpts.map(e => <p key={`${e.sessionId}|${e.seq}`} className="pm-dreams-evidence">{`「${e.text}」`}</p>)}
            {(change.details ?? []).flatMap(d => d.fields.map(field => (
              <p key={`${d.memoryId}|${field}`} className="pm-dreams-row-sub">
                {t('dreams.details.row', {
                  field: fieldName(t, field),
                  before: d.before === undefined ? t('dreams.details.beforeGone') : value(d.before[field], d.beforeStates?.[field]),
                  after: value(d.after[field], d.afterStates?.[field]),
                })}
              </p>
            )))}
          </div>
        )
        : null}
    </>
  )
}

const opKey = (entryId: string, op: string) => `op|${entryId}|${op}`

function blockedText(t: Translate, block: UndoBlock, name: string, retentionDays: number, onPick: () => void): ReactNode {
  const key: LocaleKey = block.reason === 'changed' ? 'dreams.runs.undoAll.blocked.changed'
    : block.reason === 'expired' ? 'dreams.runs.undoAll.blocked.expired' : 'dreams.runs.undoAll.blocked.kept'
  const [before, after] = t(key, { name: '\u0000', n: formatNumber(retentionDays) }).split('\u0000')
  return (
    <>
      {before}
      <button type="button" className="pm-link" onClick={onPick}>{name}</button>
      {after}
    </>
  )
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pm-dreams-group">
      <h3 className="pm-dreams-group-title">{title}</h3>
      <ul className="pm-dreams-rows">{children}</ul>
    </div>
  )
}

const DRILL_REASONS = ['session-gone', 'no-review', 'anchor-lost', 'empty'] as const

type Filled = NonNullable<DreamsRunReport['drill']>['filled'][number]
type FlashProps = { flashing: boolean; takesFocus: boolean; onFlashEnd: () => void }

/** 下钻补上的一项写什么：补回历史版本、补写内容；不认识的种类写通用说明带原文代码。 */
function filledText(t: Translate, run: DreamsRunReport, f: Filled): string {
  const name = nameOf(t, run, f.memoryId)
  return f.kind === 'recovered' ? t('dreams.drill.recovered', { name })
    : f.kind === 'refine' ? t('dreams.drill.refine', { name })
      : t('dreams.drill.filledOther', { name, code: f.kind })
}

function Drill({ run, renderFilled }: {
  run: DreamsRunReport
  renderFilled: (f: Filled) => { flash: FlashProps; undo: ReactNode; feedback: ReactNode }
}) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const drill = run.drill!
  return (
    <div className="pm-dreams-group">
      <h3 className="pm-dreams-group-title">{t('dreams.runs.group.drill')}</h3>
      {drill.filled.length > 0
        ? (
          <ul className="pm-dreams-rows">
            {drill.filled.map((f) => {
              const { flash, undo, feedback } = renderFilled(f)
              return (
                <FlashRow key={f.opId} className="pm-dreams-row" {...flash}>
                  <div className="pm-dreams-row-main">
                    <span className="pm-dreams-row-text">{filledText(t, run, f)}</span>
                    {undo}
                  </div>
                  {f.excerpts.map(e => <p key={`${e.sessionId}|${e.seq}`} className="pm-dreams-evidence">{`「${e.text}」`}</p>)}
                  {feedback}
                </FlashRow>
              )
            })}
          </ul>
        )
        : null}
      {drill.archivedSessionsRead > 0 ? <p className="pm-dreams-row-sub">{t('dreams.drill.archived', { n: formatNumber(drill.archivedSessionsRead) })}</p> : null}
      {drill.unreadable.length > 0
        ? (
          <>
            <button type="button" className="pm-dreams-fold" aria-expanded={isOpen} onClick={() => { setOpen(!isOpen) }}>
              {t('dreams.drill.unreadable', { n: formatNumber(drill.unreadable.length) })}
              <Icon name="chevronDownMedium" size={12} />
            </button>
            {isOpen
              ? (
                <ul className="pm-dreams-rows">
                  {drill.unreadable.map((u, i) => (
                    <li key={i} className="pm-dreams-row-sub">
                      {t('dreams.drill.unreadableRow', {
                        name: nameOf(t, run, u.memoryId),
                        reason: (DRILL_REASONS as readonly string[]).includes(u.reason)
                          ? t(`dreams.drill.reason.${u.reason as (typeof DRILL_REASONS)[number]}`)
                          : t('dreams.drill.reason.other', { code: u.reason }),
                      })}
                    </li>
                  ))}
                </ul>
              )
              : null}
          </>
        )
        : null}
      {drill.proposals.length > 0
        ? (
          <>
            <p className="pm-dreams-row-sub">{t('dreams.drill.proposals')}</p>
            <ul className="pm-dreams-rows">
              {drill.proposals.map((p, i) => (
                <li key={i} className="pm-dreams-row">
                  <span className="pm-dreams-row-text pm-dreams-plain">{p.content}</span>
                  {p.reason !== undefined ? <p className="pm-dreams-row-sub">{p.reason}</p> : null}
                  {p.excerpts.map(e => <p key={`${e.sessionId}|${e.seq}`} className="pm-dreams-evidence">{`「${e.text}」`}</p>)}
                </li>
              ))}
            </ul>
          </>
        )
        : null}
    </div>
  )
}

/** 会话结果 → 文案；不认识的写「没读完」带原文代码。 */
function sessionStateText(t: Translate, s: NonNullable<DreamsRunReport['review']>['sessions'][number], items: readonly ReviewItem[]): ReactNode {
  const count = (action: string) => formatNumber(items.filter(i => i.sessionId === s.sessionId && i.action === action).length)
  switch (s.state) {
    case 'reviewed': return t('dreams.review.state.reviewed', { seq: formatNumber(s.throughSeq ?? 0), a: count('created'), b: count('corroborated'), c: count('handed') })
    case 'no-new-messages': return t('dreams.review.state.noNew')
    case 'invalid': return t('dreams.review.state.invalid')
    case 'failed': return t('dreams.review.state.failed')
    case 'incomplete':
      if (s.reason === 'log-unreadable') return t('dreams.review.state.logUnreadable')
      if (s.reason === 'mark-mismatch') return t('dreams.review.state.markMismatch')
      if (s.reason === 'header-mismatch' || s.reason === 'seq-gap' || s.reason === 'boundary-unknown') return t('dreams.review.state.logIncomplete')
      break
    case 'stopped':
      if (s.reason === 'archived') return t('dreams.review.state.archived')
      if (s.reason === 'no-review') return t('dreams.review.state.noReview')
      if (s.reason === 'stopped') return t('dreams.review.state.stopped')
      if (s.reason === 'review-off' || s.reason === 'review-unknown') return t('dreams.review.state.reviewOff')
      break
  }
  return withCode(t('dreams.review.state.otherCode', { code: '\u0000' }), s.reason === undefined ? s.state : `${s.state} · ${s.reason}`)
}

const UNAVAILABLE = ['sessions-unlisted', 'archive-unknown', 'no-review-unknown'] as const

function ReviewPart({ run, isUndone, flashOf, renderUndo, renderFeedback }: {
  run: DreamsRunReport
  isUndone: boolean
  flashOf: (item: ReviewItem) => FlashProps
  renderUndo: (item: ReviewItem) => ReactNode
  renderFeedback: (item: ReviewItem) => ReactNode
}) {
  const t = useT()
  const review = run.review!
  const reason = review.unavailable?.reason
  return (
    <div className="pm-dreams-group">
      <h3 className="pm-dreams-group-title">{t('dreams.runs.group.review')}</h3>
      {reason !== undefined
        ? <p className="pm-dreams-row-sub">{t((UNAVAILABLE as readonly string[]).includes(reason) ? `dreams.review.unavailable.${reason as (typeof UNAVAILABLE)[number]}` : 'dreams.review.unavailable.other')}</p>
        : null}
      {isUndone && review.items.some(i => i.action === 'handed') ? <p className="pm-dreams-row-sub">{t('dreams.runs.undoAll.undoneReview')}</p> : null}
      {review.sessions.map(s => (
        <Fragment key={s.sessionId}>
          <p className="pm-dreams-session">
            <span className="pm-dreams-row-text">{t('dreams.review.session', { title: sessionTitle(t, run, s.sessionId) })}</span>
            <span className="pm-dreams-row-sub">{sessionStateText(t, s, review.items)}</span>
          </p>
          <ul className="pm-dreams-rows">
            {review.items.filter(i => i.sessionId === s.sessionId).map(item => (
              <FlashRow key={item.id} className="pm-dreams-row" {...flashOf(item)}>
                <div className="pm-dreams-row-main">
                  <span className="pm-dreams-row-text">{reviewItemText(t, run, item)}</span>
                  {item.isUndone === true && item.action !== 'handed' ? <Chip variant="result">{t('dreams.runs.undone')}</Chip> : renderUndo(item)}
                </div>
                {item.action === 'handed' && item.draftState !== 'open' ? <p className="pm-dreams-row-sub">{handedState(t, item)}</p> : null}
                {/* 等你看的稿那一块已有正文；处理过的、状态读不懂的在这里照列 */}
                {item.action === 'handed' && item.draft !== undefined && !item.isAdoptable
                  ? <p className="pm-dreams-row-sub pm-dreams-plain">{item.draft.content}</p>
                  : null}
                {item.excerpts.slice(0, 1).map(e => <p key={`${e.sessionId}|${e.seq}`} className="pm-dreams-evidence">{`「${e.text}」`}</p>)}
                {renderFeedback(item)}
              </FlashRow>
            ))}
          </ul>
        </Fragment>
      ))}
    </div>
  )
}

/** 补记写下、补证的那一条的名字：报告按它所在的范围取的优先（可能是全局那条）。 */
const itemName = (t: Translate, run: DreamsRunReport, item: ReviewItem) => scopedName(t, run, item.memoryId, item.scope, item.name)

function reviewItemText(t: Translate, run: DreamsRunReport, item: ReviewItem): ReactNode {
  switch (item.action) {
    case 'created': return t('dreams.review.item.created', { name: itemName(t, run, item) })
    case 'corroborated': return t('dreams.review.item.corroborated', { name: itemName(t, run, item) })
    case 'already-anchored': return t('dreams.review.item.alreadyAnchored', { name: itemName(t, run, item) })
    case 'skipped': return t('dreams.review.item.skipped', { reason: item.reason ?? '' })
    case 'handed': return t('dreams.review.item.handed', { name: item.draft?.name ?? t('dreams.runs.gone') })
    default: return withCode(t('dreams.review.item.otherCode', { code: '\u0000' }), item.action)
  }
}

/** 交给你的稿处理过之后怎样：采纳了（又撤了）、忽略了；读不懂的状态写通用说明带原文代码。还开着的在「等你看的稿」里，调用方不列状态行。 */
function handedState(t: Translate, item: ReviewItem): ReactNode {
  if (item.draftState === 'adopted') return item.isUndone === true ? t('dreams.review.item.adoptedUndone') : t('dreams.review.item.adopted')
  if (item.draftState === 'dismissed') return t('dreams.review.item.dismissed')
  return withCode(t('dreams.review.item.stateOther', { code: '\u0000' }), item.draftState ?? '')
}

export const runReportCss = `
.pm-dreams-runs, .pm-dreams-rows { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 8px; }
.pm-dreams-run-item { display: flex; flex-direction: column; gap: 8px; padding: 8px 0; border-top: .5px solid var(--pm-line); }
.pm-dreams-run-head { display: flex; align-items: center; gap: 8px; }
.pm-dreams-run-toggle {
  flex: 1; min-width: 0; display: inline-flex; align-items: center; gap: 8px; padding: 4px 0; border: 0; background: transparent;
  font: inherit; font-size: 13px; font-weight: 600; line-height: 1.5; text-align: left; color: var(--pm-text); cursor: pointer;
}
.pm-dreams-run-body { display: flex; flex-direction: column; gap: 12px; padding-left: 12px; }
.pm-dreams-group { display: flex; flex-direction: column; gap: 6px; }
.pm-dreams-group-title { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-dreams-row { position: relative; display: flex; flex-direction: column; gap: 4px; border-radius: 8px; }
.pm-dreams-row-main { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.pm-dreams-row-text { flex: 1; min-width: 0; font-size: 13px; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-dreams-row-sub, .pm-dreams-row-note, .pm-dreams-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); white-space: pre-wrap; overflow-wrap: anywhere; }
.pm-dreams-plain { white-space: pre-wrap; }
.pm-dreams-session { display: flex; flex-direction: column; margin: 4px 0 0; }
.pm-dreams-fold {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 2px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); cursor: pointer;
}
.pm-dreams-fold:hover { color: var(--pm-text); }
.pm-dreams-fold svg { transition: transform 120ms ease; }
.pm-dreams-fold[aria-expanded='true'] svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .pm-dreams-fold svg { transition: none; } }
.pm-dreams-blocked { display: flex; align-items: flex-start; gap: 8px; padding-left: 12px; }
.pm-dreams-blocked .pm-marker { margin-top: 5px; }
.pm-dreams-details { display: flex; flex-direction: column; gap: 4px; padding-left: 12px; }
.pm-dreams-code { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 11px; }
`
