/**
 * 体检页、梦境页的「需要你决策的事」：只列一种来源（体检、记忆梦境）的待处理，和待处理页是同一份卡。
 * 三档各一行分档行（默认收起，件数为 0 的档不出，档里还有刚处理的结果行时照常出），点开在原位出卡、当场处理；
 * 档名行右侧一句概括：单个范围按卡种写（两种以内带件数，再多写前两种加「等 N 类」），「全部」按范围写各几件。三档都空时写一行「没有要你决定的事」。
 * 卡上的「新」和待处理页同一份记录：展开显示过的卡记已读。点开任一档时调 onTierOpen（体检页据此把这次结果记为看过）。
 * 调用方递增 expandAdvice 时展开「建议关注」并滚到这一档（梦境运行记录里的「有 N 份稿」）。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { checkupKey, pendingItemScopes, pendingItemSource, type CheckupView, type PendingItem, type PendingLevel, type PendingSource, type PendingView } from '../../src/gui/contract.ts'
import { useNewItems, type Seen } from '../checkup/seen.ts'
import type { BorrowedSession, ViewState } from '../gateway.ts'
import { formatNumber, useT, type Translate } from '../i18n.tsx'
import type { LocaleKey } from '../locales.ts'
import { isInScope, scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { Module } from '../ui/Module.tsx'
import { PendingList } from './PendingList.tsx'

/** 档名行概括里每种卡的说法（建议整理按建议的类型分）。 */
const KIND_PHRASE = {
  'secret': 'decision.kind.secret',
  'unreadable-file': 'decision.kind.unreadable-file',
  'important-pending': 'decision.kind.important-pending',
  'conflict-horizontal': 'decision.kind.conflict-horizontal',
  'conflict-vertical': 'decision.kind.conflict-vertical',
  'premise-changed': 'decision.kind.premise-changed',
  'cross-duplicate': 'decision.kind.cross-duplicate',
  'promote-candidate': 'decision.kind.promote-candidate',
  'overflow': 'decision.kind.overflow',
  'missed-change': 'decision.kind.missed-change',
  'exception': 'decision.kind.exception',
  'global-default': 'decision.kind.global-default',
  'dreams-draft': 'decision.kind.dreams-draft',
} as const satisfies Record<Exclude<PendingItem['kind'], 'advice'>, LocaleKey>
const ADVICE_PHRASE = {
  expired: 'decision.advice.expired',
  bloat: 'decision.advice.bloat',
  redundancy: 'decision.advice.redundancy',
  orphan: 'decision.advice.orphan',
  misplaced: 'decision.advice.misplaced',
  unclear: 'decision.advice.unclear',
  stale: 'decision.advice.stale',
} as const satisfies Record<Extract<PendingItem, { kind: 'advice' }>['type'], LocaleKey>

/** 概括里最多点名几种（几个范围），再多写「等 N 类」（「等 N 个范围」）。 */
const NAMED = 2

/** 这个范围里来源是 source 的待处理：「需要你决策的事」列的、概览卡标题里的 M 数的都是它。 */
export function itemsFrom(items: readonly PendingItem[], source: PendingSource, scope: PageScope): PendingItem[] {
  return items.filter(item => pendingItemSource(item) === source && isInScope(pendingItemScopes(item), scope))
}

/**
 * hook：没有记忆的项目里出不出「需要你决策的事」（体检页、梦境页共用）：有这一来源的事时出；出过之后最后一件处理完也留到离开这个范围，
 * 结果行和撤销不跟着消失。有记忆的范围总是出，由调用方判。
 */
export function useDecisionsShown(hasDecisions: boolean, scope: PageScope): boolean {
  const [shownIn, setShownIn] = useState<string>()
  const key = checkupKey(scope)
  useEffect(() => { if (hasDecisions) setShownIn(key) }, [hasDecisions, key])
  return hasDecisions || shownIn === key
}

/** 一档的概括：单个范围按卡种（建议整理按类型）数，「全部」按范围数；先出现的排前面。 */
function tierSummary(t: Translate, scope: PageScope, items: readonly PendingItem[]): string | undefined {
  if (items.length === 0) return undefined
  const counts = new Map<string, { n: number; text: (n: string) => string }>()
  const add = (key: string, text: (n: string) => string) => {
    const hit = counts.get(key)
    if (hit === undefined) counts.set(key, { n: 1, text })
    else hit.n += 1
  }
  for (const item of items) {
    if (scope.kind === 'all') {
      for (const s of pendingItemScopes(item)) add(scopeLabel(s, t), n => t('decision.byScope', { name: scopeLabel(s, t), n }))
    } else if (item.kind === 'advice') {
      add(`advice:${item.type}`, n => t(ADVICE_PHRASE[item.type], { n }))
    } else {
      add(item.kind, n => t(KIND_PHRASE[item.kind], { n }))
    }
  }
  const parts = [...counts.values()]
  const named = parts.slice(0, NAMED).map(({ n, text }) => text(formatNumber(n))).join(t('checkup.status.listSep'))
  if (parts.length <= NAMED) return named
  return t(scope.kind === 'all' ? 'decision.moreScopes' : 'decision.moreKinds', { list: named, n: formatNumber(parts.length) })
}

export function DecisionBlock({ nav, session, scope, source, pendingState: pending, checkups, seen, now, onTierOpen, expandAdvice = 0 }: {
  nav: NavStore
  session: BorrowedSession
  scope: PageScope
  source: PendingSource
  /** 待处理视图（含加载状态），由所在的页往下传。 */
  pendingState: ViewState<PendingView>
  /** 体检视图（「新」的记录对照它）。 */
  checkups: CheckupView | undefined
  /** 进入这个范围时读的「显示过」记录。 */
  seen: Seen
  now: number
  onTierOpen?: () => void
  /** 每次递增：展开「建议关注」并滚过去。 */
  expandAdvice?: number
}) {
  const t = useT()
  const root = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState<ReadonlySet<PendingLevel>>(new Set())
  const { isNew, newFirst, onShownNew } = useNewItems(checkups, seen)
  const items = pending.status === 'ready' ? newFirst(itemsFrom(pending.data.items, source, scope)) : []

  // 递增时展开「建议关注」，展开后滚到那一档、焦点落在档名行上
  const reveal = useRef(false)
  useEffect(() => {
    if (expandAdvice === 0) return
    reveal.current = true
    setOpen(prev => new Set(prev).add('advice'))
  }, [expandAdvice])
  useLayoutEffect(() => {
    if (!reveal.current) return
    reveal.current = false
    const row = root.current?.querySelector('[data-level="advice"]')?.closest('button') ?? null
    const spot = row ?? root.current
    spot?.scrollIntoView?.({ block: 'start' })
    row?.focus({ preventScroll: true })
  })

  const toggle = (level: PendingLevel) => {
    const isOpening = !open.has(level)
    setOpen((prev) => { const next = new Set(prev); if (next.has(level)) next.delete(level); else next.add(level); return next })
    if (isOpening) onTierOpen?.()
  }
  return (
    <Module
      title={t('decision.title')}
      count={pending.status === 'ready' ? formatNumber(items.length) : undefined}
      note={t('decision.note')}
    >
      <PendingList
        nav={nav}
        session={session}
        scope={scope}
        workspacePath={scope.kind === 'workspace' ? scope.workspacePath : undefined}
        pending={pending}
        items={items}
        now={now}
        rootRef={root}
        isNew={isNew}
        flashOf={() => ({ flashing: false, end: () => undefined })}
        takesFocus={() => false}
        onShownNew={onShownNew}
        empty={<p className="pm-decision-empty">{t('checkup.status.all.clear')}</p>}
        adviceTail={null}
        pickedSource={source}
        canPickDrafts={source === 'dreams'}
        tiers={{ open, onToggle: toggle, summary: level => tierSummary(t, scope, items.filter(item => item.level === level)) }}
      />
    </Module>
  )
}

export const decisionBlockCss = `
.pm-pending--tiers { gap: 0; }
.pm-pending--tiers > .pm-pending-incomplete, .pm-pending--tiers > .pm-pending-all-done { margin: 0; padding: 12px 16px 0; }
.pm-pending--tiers .pm-pending-group.pm-tier { gap: 0; padding: 0; }
.pm-pending--tiers .pm-pending-group.pm-tier + .pm-pending-group.pm-tier { padding-top: 0; border-top: 0; box-shadow: inset 0 .5px 0 var(--pm-line); }
.pm-tier-head { display: flex; align-items: center; flex-wrap: wrap; gap: 0 8px; }
.pm-tier-heading { flex: 1 1 240px; min-width: 0; margin: 0; font: inherit; }
.pm-tier-row .pm-pending-mark { display: inline-flex; justify-content: center; width: 14px; margin-right: 6px; }
.pm-tier-name { font-size: 14px; font-weight: 400; line-height: 1.5; }
.pm-tier-count { font-size: 13px; line-height: 1.5; color: var(--pm-text-2); font-variant-numeric: tabular-nums; }
.pm-tier-summary { flex: 1 1 0; min-width: 0; margin-left: 8px; font-size: 13px; line-height: 1.5; color: var(--pm-text-2); text-align: right; overflow-wrap: anywhere; }
.pm-tier-summary + .pm-disclosure-chevron { margin-left: 0; }
.pm-tier-body { display: flex; flex-direction: column; gap: 8px; --pm-arrive-gap: 8px; padding: 0 12px 12px; }
.pm-tier-tools { display: flex; justify-content: flex-end; margin-left: auto; padding: 0 12px 0 16px; }
.pm-tier-tools .pm-pending-batch { margin-left: 0; }
.pm-decision-empty { margin: 0; padding: 12px 16px; font-size: 14px; line-height: 1.5; color: var(--pm-text); }
@container pm-main (max-width: 640px) {
  .pm-tier-row { flex-wrap: wrap; }
  .pm-tier-summary { flex-basis: 100%; order: 5; margin: 0 0 0 28px; text-align: left; }
}
`
