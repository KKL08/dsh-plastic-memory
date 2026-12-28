/**
 * 记忆详情里的「最近的处理」：保留期内你对这条点过的处理，一次一行（服务端排好，新的在前），在卡片下、关联上。一行都没有时整块不画。
 * 每行写处理种类、日期和有的来源；能撤的行尾一个「撤销」，点了先原位确认（SoftDeleteConfirm），确认后发 undo。
 * 撤不了的不给按钮，原位写原因：打开时算的按 blockReason，点下后才查出的（被当成依据、读不出、全局已有、正在别处处理、已撤过或过期）
 * 按 undo 的结果换成现有的说法。保留一方、新的替换旧的不在这里撤：写在最近删除里恢复对方就撤销了，跟一个「去最近删除 ›」。
 * 撤销成功后重读详情，那一行换成结果行；重读后服务端不再列它，这里照原位置留着，直到离开详情。
 * 撤销提升、移到项目后记忆已搬回原位置，在原作用域重读会读不到：换到搬回的位置打开详情（左栏范围跟着切），
 * 结果行随那次导航带过去（NavTarget.recentResult），在那边显示一次；撤销还在路上时离开了详情就不跳。
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { RETENTION_MS, retentionDays, type MemoryCommandResult, type RecentAction, type RecentActionBlockReason, type RecentActionKind, type Scope } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatCalendarDay, formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import type { NavStore } from '../nav.ts'
import { projectLabel } from '../project-name.tsx'
import { CommandFeedback, SoftDeleteConfirm } from '../command/confirm.tsx'
import { droppedLinkCount } from '../command/dropped-links.ts'
import { useCommandRunner, type RunHandlers } from '../command/useCommandRunner.ts'
import { ResultLine } from '../ui/Advice.tsx'
import { Button } from '../ui/Button.tsx'
import type { DetailCenter } from './MemoryDetail.tsx'

/** 这一行在本次打开里已经有了结论：撤销成功（结果行），或点下后没撤成（原因句）。 */
type Settled = { kind: 'undone' | 'blocked'; text: string }
/** 留在原位的一行：服务端重读后不再列它时，按原来的序号插回去。 */
interface Kept { row: RecentAction; index: number; settled: Settled }

/** 打开时就撤不了、行尾不给按钮的两种（撤销在最近删除里恢复对方）。 */
const isRestoreKind = (kind: string) => kind === 'keep-one' || kind === 'as-versions'
const isRelocate = (kind: string) => kind === 'promote' || kind === 'move'
/** 撤销连带别的记忆一起退回的两种（问句、结果行要点名另几条）。 */
const isBatch = (row: RecentAction) => (row.kind === 'batch-edit' || row.kind === 'adopt') && row.others.length > 0

/** 每行第一行写的处理种类；种类是开放取值，界面不认识的写「一次处理」。 */
const KIND_KEYS: Record<string, LocaleKey> = {
  'plan-merge': 'detail.recent.kind.plan-merge', 'plan-rewrite': 'detail.recent.kind.plan-rewrite', 'adopt': 'detail.recent.kind.adopt',
  'promote': 'detail.recent.kind.promote', 'move': 'detail.recent.kind.move', 'edit': 'detail.recent.kind.edit', 'merge': 'detail.recent.kind.merge',
  'batch-edit': 'detail.recent.kind.batch-edit', 'keep-one': 'detail.recent.kind.keep-one', 'as-versions': 'detail.recent.kind.as-versions',
} satisfies Record<RecentActionKind, LocaleKey>
const kindTitle = (kind: string, t: Translate) => t(KIND_KEYS[kind] ?? 'detail.recent.kind.other')

/** 问句里的处理名：只动这一条的、整理所选和采纳方案用。 */
const ACTION_KEYS: Record<string, LocaleKey> = {
  'edit': 'detail.recent.action.edit', 'plan-rewrite': 'detail.recent.action.plan-rewrite', 'adopt': 'detail.recent.action.adopt', 'batch-edit': 'detail.recent.action.batch-edit',
} satisfies Partial<Record<RecentActionKind, LocaleKey>>
const actionName = (kind: string, t: Translate) => t(ACTION_KEYS[kind] ?? 'detail.recent.action.other')

/** 撤不了的原因句：挡住的就是打开的这条时用 self，是另一条时用 named（点名它），那一条读不到名称时用 unnamed（「其中一条记忆」）。 */
const BLOCK_KEYS = {
  deleted: { self: 'detail.recent.deleted', named: 'detail.recent.deleted.named', unnamed: 'detail.recent.deleted.unnamed' },
  relationChanged: { self: 'detail.recent.relationChanged', named: 'detail.recent.relationChanged.named', unnamed: 'detail.recent.relationChanged.unnamed' },
  changed: { self: 'detail.recent.changed', named: 'detail.recent.changed.named', unnamed: 'detail.recent.changed.unnamed' },
  byYou: { self: 'detail.recent.changedByYou', named: 'detail.recent.changedByYou.named', unnamed: 'detail.recent.changedByYou.unnamed' },
  byDreams: { self: 'detail.recent.changedByDreams', named: 'detail.recent.changedByDreams.named', unnamed: 'detail.recent.changedByDreams.unnamed' },
  on: { self: 'detail.recent.changedOn', named: 'detail.recent.changedOn.named', unnamed: 'detail.recent.changedOn.unnamed' },
} as const satisfies Record<string, { self: LocaleKey; named: LocaleKey; unnamed: LocaleKey }>

/** 另几条的名称：都读得到时逐个列出，有读不到的只说条数。 */
function namesOf(others: RecentAction['others'], t: Translate): string {
  if (others.some(o => o.name === undefined)) return t(others.length === 1 ? 'detail.recent.names.count.one' : 'detail.recent.names.count', { n: formatNumber(others.length) })
  return others.map(o => t('detail.recent.names.quoted', { name: o.name! })).join(t('detail.recent.names.sep'))
}

const placeOf = (scope: Scope | undefined, t: Translate) => (scope === undefined ? t('detail.recent.place.unknown')
  : scope.kind === 'global' ? t('detail.recent.place.global') : t('detail.recent.place.project', { name: projectLabel(scope.workspacePath, t) }))

/** 确认问句：只动这一条、提升和移到项目、融合和合并两条、整理所选和采纳方案（spec 的四种句式）。 */
function questionOf(row: RecentAction, t: Translate): string {
  if (row.kind === 'promote' || row.kind === 'move') return t(row.kind === 'promote' ? 'detail.recent.ask.promote' : 'detail.recent.ask.move', { place: placeOf(row.returnScope, t) })
  if (row.kind === 'plan-merge' || row.kind === 'merge') {
    const name = row.others[0]?.name
    if (row.kind === 'plan-merge') return name === undefined ? t('detail.recent.ask.planMergeUnnamed') : t('detail.recent.ask.planMerge', { name })
    return name === undefined ? t('detail.recent.ask.mergeUnnamed') : t('detail.recent.ask.merge', { name })
  }
  if (isBatch(row)) return t(row.others.length === 1 ? 'detail.recent.ask.batch.one' : 'detail.recent.ask.batch', { action: actionName(row.kind, t), names: namesOf(row.others, t) })
  return t('detail.recent.ask.self', { action: actionName(row.kind, t) })
}

/** 撤销成功的那一句：按种类说退回了什么，撤销提升、移到项目去掉了够不着的关联时接一句条数。 */
function undoneText(row: RecentAction, isMoved: boolean, result: Extract<MemoryCommandResult, { ok: true }>, t: Translate): string {
  const main = isMoved ? t('detail.recent.undoneMoved')
    : row.kind === 'plan-merge' || row.kind === 'merge' ? t('detail.recent.undonePair')
      : isBatch(row) ? t(row.others.length === 1 ? 'detail.recent.undoneBatch.one' : 'detail.recent.undoneBatch', { n: formatNumber(row.others.length) })
        : t('detail.recent.undoneSelf')
  const dropped = droppedLinkCount(result.droppedLinks)
  if (dropped === 0) return main
  return t('conflict.twoSentences', { first: main, second: t(dropped === 1 ? 'detail.recent.droppedLinks.one' : 'detail.recent.droppedLinks', { n: formatNumber(dropped) }) })
}

/** 按挡住的那条点名说一句（见 BLOCK_KEYS）。 */
type Say = (keys: { self: LocaleKey; named: LocaleKey; unnamed: LocaleKey }, params?: Record<string, string | number>) => string
type BlockText = (row: RecentAction, say: Say, at: { now: number; days: number; t: Translate }) => { text: string; toRuns?: true }

/** 各种原因的说法；原因是开放取值，界面不认识的写通用的一句。 */
const BLOCK_TEXTS: Record<string, BlockText> = {
  'expired': (row, _say, { days, t }) => ({ text: t(isRelocate(row.kind) ? 'detail.recent.expiredMove' : 'detail.recent.expired', { n: formatNumber(days) }) }),
  'deleted': (_row, say) => ({ text: say(BLOCK_KEYS.deleted) }),
  'relation-changed': (_row, say) => ({ text: say(BLOCK_KEYS.relationChanged) }),
  'changed': (row, say, { now, t }) => {
    const later = row.laterChange
    if (later === undefined) return { text: say(BLOCK_KEYS.changed) }
    const date = formatCalendarDay(later.at, now, t)
    if (later.by === 'gui') return { text: say(BLOCK_KEYS.byYou, { date }) }
    if (later.by === 'dreams') return { text: say(BLOCK_KEYS.byDreams, { date }), toRuns: true }
    return { text: say(BLOCK_KEYS.on, { date }) }
  },
} satisfies Record<RecentActionBlockReason, BlockText>

/**
 * 打开时就撤不了的原因句：挡住的是另一条时点名它（读不到名称时写「其中一条记忆」），日期和发起方取那一条的；
 * 之后改过内容的带日期，你改的、记忆梦境改的再写发起方（梦境的接「去运行记录 ›」）。
 */
function blockedText(row: RecentAction, now: number, days: number, t: Translate): { text: string; toRuns?: true } {
  const { blockedBy } = row
  const say: Say = (keys, params = {}) =>
    (blockedBy === undefined ? t(keys.self, params)
      : blockedBy.name === undefined ? t(keys.unnamed, params)
        : t(keys.named, { ...params, name: blockedBy.name }))
  const text = row.blockReason === undefined ? undefined : BLOCK_TEXTS[row.blockReason]
  return text === undefined ? { text: t('detail.recent.blocked') } : text(row, say, { now, days, t })
}

export function RecentActions({ center, memoryName, rows, session, now, nav, onReload }: {
  center: DetailCenter
  /** 这条记忆的名称：「正在别处处理」那句要点名。 */
  memoryName: string
  /** 服务端这次读到的行（没有时为空）。 */
  rows: readonly RecentAction[]
  session: BorrowedSession
  now: number
  nav: NavStore
  /** 撤销后重读详情（卡片、关联、历史和这一块一起换）。 */
  onReload: () => void
}) {
  const t = useT()
  const titleId = useId()
  const runner = useCommandRunner(session)
  const library = useGateway().useView(session, 'library')
  const days = retentionDays((library.status === 'ready' ? library.data.retentionMs : undefined) ?? RETENTION_MS)
  const [kept, setKept] = useState<ReadonlyMap<string, Kept>>(() => {
    const handed = center.recentResult
    return handed === undefined ? new Map() : new Map([[handed.row.decisionId, { row: handed.row, index: 0, settled: { kind: 'undone', text: handed.text } }]])
  })
  /** 撤销回来时这一块还在不在：离开详情后回来的成功不再跳去搬回的位置。 */
  const isMounted = useRef(true)
  useEffect(() => { isMounted.current = true; return () => { isMounted.current = false } }, [])
  const [asking, setAsking] = useState<string>()

  const keep = (row: RecentAction, settled: Settled) => {
    const index = rows.findIndex(r => r.decisionId === row.decisionId)
    setKept(prev => new Map(prev).set(row.decisionId, { row, index, settled }))
  }
  const undo = (row: RecentAction) => {
    setAsking(undefined)
    const handlers: RunHandlers = {
      onOk(result) {
        const { returnScope } = row
        if (isRelocate(row.kind) && returnScope !== undefined) {
          if (isMounted.current) nav.update({ view: 'library', scope: returnScope, memoryId: center.id, detail: true, recentResult: { row, text: undoneText(row, true, result, t) } })
          return
        }
        keep(row, { kind: 'undone', text: undoneText(row, false, result, t) })
        onReload()
      },
      onHandledElsewhere() { keep(row, { kind: 'blocked', text: t('pending.refused', { title: memoryName }) }) },
      // 复核不过、全局已有、已撤过或过期：原位换成现有的说法；已撤过或过期的再重读一次，其余什么都没动
      onFailed(failure) {
        if (!failure.isLocalized || (failure.code !== 'stale' && failure.code !== 'not-found' && failure.code !== 'target-taken')) return false
        keep(row, { kind: 'blocked', text: t(failure.detail, failure.params) })
        if (failure.code === 'not-found') onReload()
        return true
      },
    }
    runner.run(row.decisionId, { cmd: 'undo', decisionId: row.decisionId, ...(row.snapshotId !== undefined ? { snapshotId: row.snapshotId } : {}) }, handlers)
  }

  const shown: Array<{ row: RecentAction; settled?: Settled }> = rows.map(row => ({ row, ...(kept.has(row.decisionId) ? { settled: kept.get(row.decisionId)!.settled } : {}) }))
  for (const k of [...kept.values()].sort((a, b) => a.index - b.index)) {
    if (!rows.some(r => r.decisionId === k.row.decisionId)) shown.splice(Math.min(k.index, shown.length), 0, { row: k.row, settled: k.settled })
  }
  if (shown.length === 0) return null
  return (
    <section className="pm-detail-section" aria-labelledby={titleId}>
      <h4 id={titleId} className="pm-detail-title">{t('detail.recent.title')}</h4>
      <ol className="pm-recent">
        {shown.map(({ row, settled }) => (
          <RecentRow
            key={row.decisionId}
            row={row}
            settled={settled}
            now={now}
            days={days}
            isAsking={asking === row.decisionId}
            unavailable={runner.unavailable(row.decisionId)}
            feedback={<CommandFeedback runner={runner} id={row.decisionId} />}
            onAsk={() => { setAsking(row.decisionId) }}
            onCancel={() => { setAsking(undefined) }}
            onConfirm={() => { undo(row) }}
            onNav={(target) => { nav.update(target) }}
          />
        ))}
      </ol>
    </section>
  )
}

function RecentRow({ row, settled, now, days, isAsking, unavailable, feedback, onAsk, onCancel, onConfirm, onNav }: {
  row: RecentAction
  settled: Settled | undefined
  now: number
  days: number
  isAsking: boolean
  unavailable: string | undefined
  feedback: ReactNode
  onAsk: () => void
  onCancel: () => void
  onConfirm: () => void
  onNav: NavStore['update']
}) {
  const t = useT()
  const { restoreTarget } = row
  // 恢复目标缺（改前快照不在）时，另几条里只有被删掉的那一条
  const restoreName = (restoreTarget === undefined ? row.others[0] : row.others.find(o => o.id === restoreTarget.memoryId))?.name
  const canUndo = settled === undefined && row.isUndoable && !isRestoreKind(row.kind)
  let reason: { text: string; link?: { label: string; go: () => void } } | undefined
  if (settled?.kind === 'blocked') reason = { text: settled.text }
  else if (settled === undefined && isRestoreKind(row.kind)) {
    reason = {
      text: restoreName === undefined ? t('detail.recent.restoreUnnamed') : t('detail.recent.restore', { name: restoreName }),
      link: { label: t('detail.recent.goDeleted'), go: () => { onNav(restoreTarget === undefined ? { view: 'deleted', memoryId: undefined } : { view: 'deleted', memoryId: restoreTarget.memoryId, scope: restoreTarget.scope }) } },
    }
  } else if (settled === undefined && !row.isUndoable) {
    const blocked = blockedText(row, now, days, t)
    reason = { text: blocked.text, ...(blocked.toRuns === true ? { link: { label: t('detail.recent.goRuns'), go: () => { onNav({ view: 'dreams', memoryId: undefined }) } } } : {}) }
  }
  return (
    <li className="pm-recent-row">
      <div className="pm-recent-head">
        <div className="pm-recent-main">
          <p className="pm-recent-what">{kindTitle(row.kind, t)}</p>
          <p className="pm-recent-meta">
            <span>{formatCalendarDay(row.at, now, t)}</span>
            {row.proposalSource === 'suggestion' || row.proposalSource === 'request' ? <span>{t(`detail.recent.source.${row.proposalSource}`)}</span> : null}
            {row.isBornSettled === true ? <span>{t('detail.recent.bornSettled')}</span> : null}
          </p>
        </div>
        {canUndo && !isAsking ? <Button variant="ghost" size="sm" unavailable={unavailable} onClick={onAsk}>{t('pending.undo')}</Button> : null}
      </div>
      {canUndo && isAsking
        ? <div className="pm-recent-ask"><SoftDeleteConfirm question={questionOf(row, t)} confirmLabel={t('pending.undo')} onCancel={onCancel} onConfirm={onConfirm} /></div>
        : null}
      {reason !== undefined
        ? (
          <p className="pm-recent-reason" {...(settled?.kind === 'blocked' ? { role: 'alert' } : {})}>
            {reason.text}
            {reason.link !== undefined ? <button type="button" className="pm-link pm-recent-link" onClick={reason.link.go}>{reason.link.label}</button> : null}
          </p>
        )
        : null}
      {settled?.kind === 'undone' ? <ResultLine chip={t('detail.recent.undone')}>{settled.text}</ResultLine> : null}
      {feedback}
    </li>
  )
}

export const recentActionsCss = `
.pm-recent { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
.pm-recent-row { position: relative; display: flex; flex-direction: column; gap: 4px; padding: 10px 0; }
.pm-recent-row + .pm-recent-row::before { content: ''; position: absolute; left: 0; right: 0; top: 0; border-top: .5px solid var(--pm-line); }
.pm-recent-head { display: flex; align-items: flex-start; gap: 8px; }
.pm-recent-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pm-recent-what { margin: 0; font-size: 13px; line-height: 1.55; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-recent-meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-recent-reason { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-recent-link { margin-left: 6px; font-size: 12px; }
.pm-recent-ask { display: flex; justify-content: flex-end; }
.pm-recent-ask .pm-soft-confirm { flex: 0 1 auto; flex-wrap: wrap; min-width: 0; row-gap: 2px; white-space: normal; }
.pm-recent-ask .pm-soft-confirm-links { flex: none; white-space: nowrap; }
`
