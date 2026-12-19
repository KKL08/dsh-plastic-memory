/**
 * 记忆页的处理视图：卡片列表本身（分组、结果卡、撤销、展开其余、入场）见 PendingList.tsx；这里管列哪些、跳到哪、记下看过的、空了写什么。
 * 空状态两种：配置文件关掉体检（写明在配置文件里改，界面上不提供打开）、三档都空（写上次体检时间，不放体检按钮）；「不再提醒的 N 条」那一行跟在空状态下面，
 * 有条目时接在建议关注一档底部（这一档不画时接在最后一档下面），展开逐条恢复提醒。
 * 入口带记忆 id 打开时，含这条记忆的卡（冲突任一方、提升候选、密钥）滚入视野并高亮一次。
 * 带档位标识进来时（健康页「去处理 ›」）焦点落在那一档的档名上，档已不在（处理完了）落在待处理顶部；每次导航只定位一次。
 * 「新」：最近一次界面手动或自动体检新增、这一趟进来时还没显示过的条目，标题后带「新」、排在档内最前（记录见 checkup/seen.ts）。
 * 按进入这个范围时读的记录标（记忆页给出，同一范围里切视图不重读）；显示出来的随即记下，换范围再回来就不标了。
 * 带 newItem 进来时（体检页结果行的链接）跳到第一条带「新」的条目：滚到视野中间、闪一次、接住焦点；没有就落在顶部。
 * 来源筛选：这个范围里体检、记忆梦境两种来源的事都有时，三档上方出小号分段「全部 / 记忆体检 / 记忆梦境」，各带三档合计的件数，
 * 选着「全部」时卡标题后标来源（筛到一种来源后不标）；只有一种来源时两样都不出。每次导航（换范围、从别处跳进来）回到「全部」，要定位的卡不会被筛掉。
 * 「建议关注」此刻全是梦境稿（筛到记忆梦境，或只有梦境来源）时，列表可以批量处理稿。
 */
import { useEffect, useId, useRef, useState, type RefObject } from 'react'
import { PENDING_LEVELS, pendingItemKey, pendingItemScopes, type CheckupView, type HealthView, type PendingItem, type PendingLevel, type PendingSource } from '../../src/gui/contract.ts'
import { readSeen, useNewItems, type Seen } from '../checkup/seen.ts'
import { partialOf } from '../checkup/coverage.ts'
import { isDreamsOnIn } from '../dreams/report.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { formatDay, formatNumber, useT } from '../i18n.tsx'
import { useFlashTarget } from '../library/shared.tsx'
import { compareScopes, isInScope, scopeLabel, useNavTarget, type NavStore, type NavTarget, type NewItemJump, type PageScope } from '../nav.ts'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { Icon } from '../ui/Icon.tsx'
import { SegmentedControl } from '../ui/Segmented.tsx'
import { adviceTitle, useCardAction } from './cards.tsx'
import { itemsFrom } from './DecisionBlock.tsx'
import { PendingList } from './PendingList.tsx'

/** 卡里出现的记忆 id（直达高亮用）；超限和读不出的文件不对应某条记忆。 */
function memoryIdsOf(item: PendingItem): string[] {
  switch (item.kind) {
    case 'secret': return [item.memory.id]
    case 'conflict-horizontal': return [item.left?.id, item.right?.id].filter((id): id is string => id !== undefined)
    case 'conflict-vertical':
    case 'promote-candidate': return item.memory === null ? [] : [item.memory.id]
    case 'advice': return item.memories.map(m => m.id)
    case 'missed-change':
    case 'important-pending': return [item.left?.id, item.right?.id].filter((id): id is string => id !== undefined)
    case 'exception':
    case 'cross-duplicate': return item.memories.flatMap(m => (m === null ? [] : [m.id]))
    case 'premise-changed': return [item.decision?.id, item.premise?.id].filter((id): id is string => id !== undefined)
    case 'global-default': return [item.memory.id]
    case 'dreams-draft': return item.target === undefined ? [] : [item.target.memoryId]
    case 'overflow':
    case 'unreadable-file': return []
    // 穷尽检查：新增卡种时这里编译不过，提醒补上
    default: return item satisfies never
  }
}

/** 结果行链接跳到的档：待处理那条链接管严重和需处理，建议关注那条只管建议关注。 */
const JUMP_LEVELS = {
  todo: ['must-fix', 'your-call'],
  advice: ['advice'],
  any: PENDING_LEVELS,
} as const satisfies Record<NewItemJump, readonly PendingLevel[]>

export function PendingTab({ nav, session, scope, workspacePath, seen: visitSeen, now = Date.now() }: {
  nav: NavStore
  session: BorrowedSession
  /** 左栏选中的范围：只列属于它的条目；「全部」里每张卡带范围名胶囊。 */
  scope: PageScope
  /** 页面当前范围的项目（「移到项目…」默认选它）；全局、全部为 undefined。 */
  workspacePath: string | undefined
  /** 进入这个范围时读的「显示过」记录；不给时按挂载时读的。 */
  seen?: Seen
  now?: number
}) {
  const t = useT()
  const gateway = useGateway()
  const pending = gateway.useView(session, 'pending')
  const health = gateway.useView(session, 'health')
  const checkupState = gateway.useView(session, 'checkups')
  const checkups = checkupState.status === 'ready' ? checkupState.data : undefined
  const root = useRef<HTMLDivElement>(null)
  const [mountSeen] = useState(readSeen)
  const seen = visitSeen ?? mountSeen
  const { isNew, newFirst, onShownNew } = useNewItems(checkups, seen)

  const navTarget = useNavTarget(nav)
  // 选的来源只属于选它时的那次导航：导航一换（换范围、从别处跳进来）当场回到「全部」，定位、落焦点按全部的卡算
  const [picked, setPicked] = useState<{ target: NavTarget; source: SourceFilter }>({ target: navTarget, source: 'all' })
  const pickedSource = picked.target === navTarget ? picked.source : 'all'
  const setSource = (next: SourceFilter) => { setPicked({ target: navTarget, source: next }) }
  const sourceId = useId()
  const all = pending.status === 'ready' ? pending.data.items : []
  const scoped = all.filter(item => isInScope(pendingItemScopes(item), scope))
  const sourceCount = { checkup: itemsFrom(all, 'checkup', scope).length, dreams: itemsFrom(all, 'dreams', scope).length }
  const hasBothSources = sourceCount.checkup > 0 && sourceCount.dreams > 0
  const source = hasBothSources ? pickedSource : 'all'
  // 带「新」的排在组内最前
  const viewItems = newFirst(source === 'all' ? scoped : itemsFrom(all, source, scope))
  const healthScopes = health.status === 'ready' ? health.data.layers.filter(h => isInScope([h.layer], scope)) : []
  const ignored = [...healthScopes].sort((a, b) => compareScopes(a.layer, b.layer))
    .flatMap(h => h.ignored.map(item => ({ item, scopeLabel: scope.kind === 'all' ? scopeLabel(h.layer, t) : undefined })))
  const ignoredBlock = ignored.length === 0 ? null : <Ignored entries={ignored} session={session} />
  const decision = useDecisionJump(nav, root, pending.status === 'ready', viewItems.map(pendingItemKey))
  // 要定位某一张卡时，按记忆找到的别的卡不闪
  const { flashId: memoryFlashId, clear } = useFlashTarget(nav, decision.isTargeted ? [] : viewItems.flatMap(memoryIdsOf))
  // 按记忆定位的闪烁也只属于那一次导航：换成定位某一张卡、跳到新的或别的记忆，旧的不再闪
  const flashId = navTarget.memoryId === memoryFlashId && cardKeyOf(navTarget) === undefined ? memoryFlashId : undefined
  useGroupFocus(nav, root, pending.status === 'ready')
  const jump = useNewItemJump(nav, root, pending.status === 'ready' && checkupState.status !== 'loading', (to) => {
    const levels: readonly PendingLevel[] = JUMP_LEVELS[to]
    const hit = levels.flatMap(level => viewItems.filter(item => item.level === level && isNew(item)))[0]
    return hit === undefined ? undefined : pendingItemKey(hit)
  })
  const flashOf = (item: PendingItem) => {
    const key = pendingItemKey(item)
    const byMemory = flashId !== undefined && memoryIdsOf(item).includes(flashId)
    const byJump = jump.isFlashing && jump.key === key
    const byDecision = decision.isFlashing && decision.key === key
    return {
      flashing: byMemory || byJump || byDecision,
      end: () => {
        if (byMemory) clear()
        if (byJump) jump.end()
        if (byDecision) decision.end()
      },
    }
  }

  const sourceLabel = (key: 'pending.source.all' | 'pending.source.checkup' | 'pending.source.dreams', n: number) => (
    <>{t(key)}{' '}<span className="pm-pending-sources-count">{formatNumber(n)}</span></>
  )
  // 列表外面这一层一直在（只在有来源筛选时当分段的面板）：来源筛选出现、消失时列表不重挂，刚处理的结果行留着
  return (
    <>
      {hasBothSources
        ? (
          <div className="pm-pending-sources">
            <span className="pm-pending-sources-label" aria-hidden="true">{t('pending.source.label')}</span>
            <SegmentedControl
              id={sourceId}
              size="sm"
              label={t('pending.source.filter')}
              value={source}
              onChange={setSource}
              options={[
                { value: 'all', label: sourceLabel('pending.source.all', scoped.length) },
                { value: 'checkup', label: sourceLabel('pending.source.checkup', sourceCount.checkup) },
                { value: 'dreams', label: sourceLabel('pending.source.dreams', sourceCount.dreams) },
              ]}
            />
          </div>
        )
        : null}
      <div {...(hasBothSources ? { role: 'tabpanel', id: `${sourceId}-${source}-panel`, 'aria-labelledby': `${sourceId}-${source}` } : {})}>
        <PendingList
          nav={nav}
          session={session}
          scope={scope}
          workspacePath={workspacePath}
          pending={pending}
          items={viewItems}
          now={now}
          rootRef={root}
          isNew={isNew}
          flashOf={flashOf}
          takesFocus={key => key === jump.key || key === decision.key}
          onShownNew={onShownNew}
          empty={(
            <PendingEmpty
              isOff={health.status === 'ready' && !health.data.governanceEnabled}
              lastCheckupAt={health.status === 'ready' && checkupState.status !== 'loading' ? lastScanAt(healthScopes, checkups?.scopes.filter(s => isInScope([s.scope], scope)) ?? []) : undefined}
              partial={partialOf(healthScopes)}
              now={now}
            />
          )}
          adviceTail={ignoredBlock}
          pickedSource={source}
          isSourceTagged={hasBothSources && source === 'all'}
          canPickDrafts={source === 'dreams' || (!hasBothSources && sourceCount.dreams > 0)}
        />
      </div>
      {isDreamsOnIn(checkups, scope)
        ? (
          <p className="pm-pending-dreams-line">
            {t('pending.dreamsLine')}
            <button type="button" className="pm-link" onClick={() => { nav.update({ view: 'dreams', section: 'runs' }) }}>{t('pending.dreamsLine.link')}</button>
          </p>
        )
        : null}
    </>
  )
}


/** 来源筛选的三个值：全部，或只看一种来源。 */
type SourceFilter = 'all' | PendingSource

/**
 * 导航目标带组标识时定位一次：焦点落在那一组的标题上并滚到顶，组不在了落在待处理顶部。
 * 按目标对象认「一次」（视图刷新不重播）；视图还没到就等它到。
 */
function useGroupFocus(nav: NavStore, root: RefObject<HTMLDivElement | null>, isReady: boolean): void {
  const target = useNavTarget(nav)
  const handled = useRef<NavTarget | undefined>(undefined)
  useEffect(() => {
    if (target.level === undefined || cardKeyOf(target) !== undefined || !isReady || root.current === null || handled.current === target) return
    handled.current = target
    const spot = root.current.querySelector<HTMLElement>(`[data-level="${target.level}"]`) ?? root.current
    spot.focus({ preventScroll: true })
    spot.scrollIntoView?.({ block: 'start' })
  }, [target, isReady, root])
}

/**
 * 导航目标带 newItem 时跳一次：firstNew 给出那一类里第一条带「新」的条目，它闪一次并接住焦点（key 留着，焦点不因闪完而丢）；
 * 没有就落在处理视图顶部。按目标对象认「一次」；视图还没到就等它到。
 */
function useNewItemJump(
  nav: NavStore,
  root: RefObject<HTMLDivElement | null>,
  isReady: boolean,
  firstNew: (to: NewItemJump) => string | undefined,
): { key: string | undefined; isFlashing: boolean; end: () => void } {
  const target = useNavTarget(nav)
  const handled = useRef<NavTarget | undefined>(undefined)
  /** 同 useDecisionJump：记着是哪一次导航带来的，导航换了旧卡就不再闪、不再拿焦点。 */
  const [jump, setJump] = useState<{ target: NavTarget; key: string | undefined; isFlashing: boolean } | undefined>(undefined)
  useEffect(() => {
    if (target.newItem === undefined || cardKeyOf(target) !== undefined || !isReady || handled.current === target) return
    handled.current = target
    const hit = firstNew(target.newItem)
    setJump({ target, key: hit, isFlashing: hit !== undefined })
    if (hit === undefined) root.current?.focus({ preventScroll: true })
  })
  const current = jump?.target === target ? jump : undefined
  return {
    key: current?.key,
    isFlashing: current?.isFlashing ?? false,
    end: () => { setJump(prev => (prev === undefined ? prev : { ...prev, isFlashing: false })) },
  }
}

/**
 * 导航目标带 decisionId 时定位那一张卡（按条目键认）：它滚入视野、闪一次并接住焦点；同时给的 memoryId、level、newItem 都让位。
 * 视图里还没有这张卡就先停在处理视图顶部、不算定位过，等视图带来再闪；按目标对象认「一次」。isTargeted：这次导航要定位某一张卡。
 */
function useDecisionJump(
  nav: NavStore,
  root: RefObject<HTMLDivElement | null>,
  isReady: boolean,
  keys: readonly string[],
): { isTargeted: boolean; key: string | undefined; isFlashing: boolean; end: () => void } {
  const target = useNavTarget(nav)
  const handled = useRef<NavTarget | undefined>(undefined)
  const waited = useRef<NavTarget | undefined>(undefined)
  /** 闪的那张卡记着是哪一次定位带来的：定位换了（含换成还没出现的卡），旧卡就不再闪、不再拿焦点。 */
  const [flash, setFlash] = useState<{ target: NavTarget; key: string; isFlashing: boolean } | undefined>(undefined)
  const wanted = cardKeyOf(target)
  useEffect(() => {
    if (wanted === undefined || !isReady || handled.current === target) return
    if (!keys.includes(wanted)) {
      if (waited.current === target) return
      waited.current = target
      root.current?.focus({ preventScroll: true })
      root.current?.scrollIntoView?.({ block: 'start' })
      return
    }
    handled.current = target
    setFlash({ target, key: wanted, isFlashing: true })
  })
  const current = flash?.target === target ? flash : undefined
  return {
    isTargeted: wanted !== undefined,
    key: current?.key,
    isFlashing: current?.isFlashing ?? false,
    end: () => { setFlash(prev => (prev === undefined ? prev : { ...prev, isFlashing: false })) },
  }
}

/** 导航目标要定位的那一张卡的条目键（账本条目按 decision 键）；没给时为 undefined。 */
function cardKeyOf(target: NavTarget): string | undefined {
  return target.decisionId === undefined ? undefined : `decision:${target.decisionId}`
}

type IgnoredItem = HealthView['layers'][number]['ignored'][number]

/** 不再提醒的一条：问题类型 · 记忆名（「全部」里带范围胶囊），「恢复提醒」发 unignore-advice；成功后视图重写，这一条随之消失。 */
function IgnoredRow({ item, scopeLabel, session }: { item: IgnoredItem; scopeLabel: string | undefined; session: BorrowedSession }) {
  const t = useT()
  const action = useCardAction(session, {})
  return (
    <li className="pm-ignored-row">
      <span className="pm-ignored-text">{[adviceTitle(item.type, item.memories.length, t), ...item.memories.map(m => m.name)].join(' · ')}</span>
      {scopeLabel !== undefined ? <Chip variant="neutral">{scopeLabel}</Chip> : null}
      <Button
        variant="ghost"
        size="sm"
        className="pm-ignored-undo"
        unavailable={action.unavailable}
        onClick={() => { action.run({ cmd: 'unignore-advice', type: item.type, memoryIds: item.memories.map(m => m.id) }) }}
      >
        {t('pending.ignored.unignore')}
      </Button>
      {action.feedback}
    </li>
  )
}

/** 「不再提醒的 N 条 查看 ⌄」：默认收起，展开逐条列出。数据取健康视图里这个范围各作用域的已忽略。 */
function Ignored({ entries, session }: { entries: ReadonlyArray<{ item: IgnoredItem; scopeLabel: string | undefined }>; session: BorrowedSession }) {
  const t = useT()
  const [isOpen, setOpen] = useState(false)
  const listId = useId()
  const label = t('pending.ignored.count', { n: formatNumber(entries.length) })
  return (
    <div className="pm-ignored">
      <p className="pm-ignored-line">
        <span>{label}</span>
        <button type="button" className="pm-ignored-toggle" aria-expanded={isOpen} aria-controls={listId} onClick={() => { setOpen(!isOpen) }}>
          {t(isOpen ? 'pending.ignored.hide' : 'pending.ignored.show')}
          <Icon name="chevronDownMedium" size={12} />
        </button>
      </p>
      {isOpen
        ? (
          <ul id={listId} className="pm-ignored-list" aria-label={label}>
            {entries.map(({ item, scopeLabel }) => (
              <IgnoredRow key={`${scopeLabel ?? ''}:${item.type}:${item.memories.map(m => m.id).join(',')}`} item={item} scopeLabel={scopeLabel} session={session} />
            ))}
          </ul>
        )
        : null}
    </div>
  )
}

/**
 * 这个范围最近一次体检的时间；一个作用域都没体检过为 null。
 * 体检视图也算上：记忆删光的项目不在健康视图里，上次体检只在体检视图里有。
 */
function lastScanAt(scopes: HealthView['layers'], entries: CheckupView['scopes']): number | null {
  const times = [...scopes, ...entries].map(l => l.lastCheckupAt).filter((v): v is number => v !== null)
  return times.length === 0 ? null : Math.max(...times)
}

/**
 * 三组都空。体检开关取健康视图（和体检页同一来源），视图还没到时按开着处理、不写上次体检。
 * 不放体检按钮：体检入口在体检页。
 */
function PendingEmpty({ isOff, lastCheckupAt, partial, now }: {
  isOff: boolean
  /** 这个范围的上次体检；null = 从没体检过，undefined = 健康视图还没到。 */
  lastCheckupAt: number | null | undefined
  /** 几个范围没查全、只有一个时还有几条没查（见 checkup/coverage.ts）：没查全时说明里写出来。 */
  partial: { scopes: number; unchecked: number }
  now: number
}) {
  const t = useT()

  if (isOff) return <EmptyState variant="daily" title={t('pending.off.title')}>{t('pending.off.body')}</EmptyState>
  return (
    <EmptyState variant="daily" title={t('pending.empty.title')}>
      {lastCheckupAt === undefined ? undefined
        : lastCheckupAt === null ? t('pending.empty.never')
          : partial.scopes === 0 ? t('pending.empty.lastScan', { date: formatDay(lastCheckupAt, now, t) })
            : partial.scopes > 1 ? t('pending.empty.partial.scopes', { date: formatDay(lastCheckupAt, now, t), n: formatNumber(partial.scopes) })
              : partial.unchecked > 0
                ? t(partial.unchecked === 1 ? 'pending.empty.partial.one' : 'pending.empty.partial', { date: formatDay(lastCheckupAt, now, t), n: formatNumber(partial.unchecked) })
                : t('pending.empty.partial.bare', { date: formatDay(lastCheckupAt, now, t) })}
    </EmptyState>
  )
}

export const pendingCss = `
.pm-pending { display: flex; flex-direction: column; }
.pm-root .pm-pending:focus-visible { outline: none; }
/* 档里的卡一张一张排，卡与卡之间 8px；入场撑开时按这个间距补回（见 ui/motion.tsx 的 --pm-arrive-gap） */
.pm-pending-group { display: flex; flex-direction: column; gap: 8px; --pm-arrive-gap: 8px; padding-bottom: 14px; }
/* 档与档之间一条细线：线上 14px（上一档的底部留白），线下 12px */
.pm-pending-group + .pm-pending-group { padding-top: 12px; border-top: .5px solid var(--pm-line); }
.pm-pending-group-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 6px; margin: 4px 0 4px; }
/* 档位图标占卡片标记列同样的 14px，再隔 8px 到档名：档名和卡片标题从同一处起；档名和小字按基线对齐，图标单独居中 */
.pm-pending-group-head .pm-pending-mark { align-self: center; margin-right: 2px; }
.pm-pending-group-title { margin: 0; font-size: 16px; font-weight: 600; line-height: 1.5; color: var(--pm-text); }
.pm-pending-group-note { display: inline-flex; gap: 6px; margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/* 点两侧的 6px 由标题行和这一行的 gap 给，点自己的外边距清掉 */
.pm-pending-group-note .pm-sep { margin: 0; }
.pm-pending-all-done { display: flex; align-items: center; gap: 8px; margin: 0 0 16px; font-size: 13px; line-height: 1.55; color: var(--pm-text); }
.pm-ignored { padding: 12px 0 4px; border-top: .5px solid var(--pm-line); font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-ignored-line { display: flex; align-items: center; gap: 8px; margin: 0; }
.pm-ignored-toggle {
  display: inline-flex; align-items: center; gap: 2px; padding: 0; border: 0; background: none;
  font: inherit; font-size: 12px; font-weight: 600; color: var(--pm-text); cursor: pointer;
}
.pm-ignored-toggle svg { transition: transform 120ms ease; }
.pm-ignored-toggle[aria-expanded='true'] svg { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .pm-ignored-toggle svg { transition: none; } }
.pm-ignored-list { margin: 8px 0 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.pm-ignored-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.pm-ignored-text { min-width: 0; overflow-wrap: anywhere; }
.pm-ignored-undo { margin-left: auto; }
.pm-ignored-row .pm-pending-error { flex-basis: 100%; margin: 0; }
.pm-pending-advice-memories .pm-mc-text { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.pm-pending-advice-group { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.pm-pending-advice-side { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.pm-finding-label { margin: 0; font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-advice-text .pm-link { margin-left: 8px; font-size: 12px; }
.pm-pending-group-count { font-weight: 400; color: var(--pm-text-2); }
/* 开着记忆梦境时最底下那一行：梦境自己处理掉的事去运行记录看 */
.pm-pending-dreams-line { margin: 16px 0 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-dreams-line .pm-link { margin-left: 4px; font-size: 12px; }
/* 来源筛选：三档上方一行，左边「来源」小字，右边小号分段；件数次文字色、常规字重（选中格的字加粗，件数不跟着） */
.pm-pending-sources { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-sources-count { font-weight: 400; color: var(--pm-text-2); }
/* 建议关注档名行右侧的批量操作：靠右，和档名同一行，窄时整组折到下一行 */
.pm-pending-batch { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 6px 8px; align-self: center; margin-left: auto; }
.pm-pending-batch-count, .pm-pending-batch-confirm { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-batch-confirm { color: var(--pm-text); }
/* 批量选择时卡上档位图标的位置换成勾选框：14px，勾上用主题色 */
.pm-pending-pick { width: 14px; height: 14px; margin: 0; accent-color: var(--pm-accent); cursor: pointer; }
/*
 * 每件事一张独立的卡：底、圆角、边缘画在行上；左内边距 10px 加 14px 的图标列，标题从 32px 起。
 * 定位到这一行时整张卡的底亮一下再回到卡底（不用通用的 pm-flash 那样褪成透明）。
 */
.pm-pending-row {
  position: relative; padding: 14px 16px 14px 10px;
  background: var(--pm-card); border-radius: var(--dsw-radius-md, 12px); box-shadow: var(--pm-card-edge);
}
.pm-pending-row.pm-flash { animation-name: pm-card-flash; }
@keyframes pm-card-flash { 0%, 60% { background: var(--pm-card-tint); } 100% { background: var(--pm-card); } }
/*
 * 处理后的结果卡矮一些：第一行图标、粗体结果接说明、右侧撤销，窄时自然换行；第二行原卡标题单行省略；
 * 结果带的记忆卡在下面，和卡片正文一样从标题列起。
 */
.pm-pending-row:has(> .pm-pending-item--result) { padding-block: 10px; }
.pm-result-row { display: flex; align-items: flex-start; gap: 8px; min-height: 28px; }
.pm-result-row > .pm-pending-mark { height: 28px; align-items: center; }
.pm-result-main { flex: 1 1 12em; min-width: 0; margin: 0; padding-top: 4px; font-size: 13px; line-height: 20px; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-result-title { margin-right: 6px; font-weight: 600; }
.pm-result-row > .pm-btn { flex: none; }
.pm-result-subject { margin: 0; font-size: 12px; font-weight: 400; line-height: 1.5; color: var(--pm-text-2); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pm-pending-item--result > .pm-pending-body > * + * { margin-top: 8px; }
/* 没有生效的说明只是一句话，不画卡片 */
.pm-pending-row--plain { padding: 0; background: none; box-shadow: none; border-radius: 0; }
/* 卡里的建议块：卡底已经是一层，建议块用卡专用的浅底（暗色下比通用浅底亮一档） */
.pm-pending-row .pm-suggestion { background: var(--pm-card-tint); }
/* 卡里的记忆不再套描边框：只留栏头、带左竖线的原文和信息行（右侧栏的冲突卡不在这一层，照旧） */
.pm-pending-row .pm-conflict-side.pm-unified-box { padding: 0; border: 0; border-radius: 0; }
/* 冲突卡：底部间距由这一层给，裁决外壳自己的底部内边距清掉；后面的确认块、报错和其它卡的正文一样从 22px 起（右侧栏的冲突卡不在这一层，不受影响） */
.pm-pending-item > .pm-conflict { padding-bottom: 0; }
.pm-pending-item > .pm-conflict ~ * { margin-left: 22px; margin-top: 10px; }
.pm-pending-item > .pm-conflict ~ .pm-pending-error { margin-top: 16px; }
.pm-pending-head { display: flex; align-items: center; gap: 8px; min-height: 24px; margin-bottom: 12px; }
/* 标记列 14px（密钥三角的宽度）：圆点、三角、灰点的标题都从 22px 起，和档名行的缩进一致 */
.pm-pending-mark { display: inline-flex; justify-content: center; flex: 0 0 14px; }
.pm-pending-title { margin: 0; flex: 0 1 auto; min-width: 0; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
/* 标题折成两行时叉仍在右上角 */
.pm-pending-aside { position: relative; flex: 0 0 24px; align-self: flex-start; height: 24px; margin-left: auto; }
/* 范围胶囊可收缩：标题、项目名很长时不把胶囊和右上角的叉挤出视口（同记忆卡元信息行的胶囊） */
.pm-pending-scope { display: inline-flex; flex: 0 0 auto; max-width: 50%; min-width: 0; }
.pm-pending-scope .pm-chip { min-width: 0; overflow: hidden; }
.pm-pending-body { display: flex; flex-direction: column; gap: 10px; padding-left: 16px; }
/* 标题下的一行说明：紧贴标题（抵掉标题行的下边距一半） */
.pm-pending-note { margin: -6px 0 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-pending-item--marked .pm-pending-body { padding-left: 22px; }
.pm-pending-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-hint .pm-link { margin-left: 8px; font-size: 12px; }
.pm-pending-item .pm-pending-error { margin-top: 6px; }
.pm-pending-refused { margin: 0; padding: 4px 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-pending-item--result { transition: opacity 120ms ease-out; }
@starting-style { .pm-pending-item--result { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-pending-item--result { transition: none; } }
.pm-pending-path { margin: 0; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-pending-error-text {
  margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-sm, 8px); background: var(--pm-bg-block);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.5;
  color: var(--pm-text); white-space: pre-wrap; overflow-wrap: anywhere;
}
/* 误报确认框：后果一段正文字号，小字紧贴在下面 */
.pm-misreport-text { display: flex; flex-direction: column; gap: 4px; }
.pm-misreport-consequence { margin: 0; font-size: 13px; line-height: 1.6; color: var(--pm-text); }
.pm-misreport-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-option { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.pm-pending-option-label { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--pm-text); }
.pm-pending-input {
  width: 96px; height: 28px; padding: 0 8px; font: inherit; font-size: 13px; color: var(--pm-text); background: var(--pm-bg);
  border: .5px solid var(--pm-line-input); border-radius: var(--dsw-radius-md, 12px);
}
.pm-pending-more {
  align-self: flex-start; margin-top: 4px; padding: 6px 0; border: 0; background: none;
  font: inherit; font-size: 13px; color: var(--pm-text-2); cursor: pointer;
}
.pm-pending-more:hover { color: var(--pm-text); }
/* 「重要、等你定」方案块里的改动和原话摘录：逐条一行，按纯文本保留换行 */
.pm-held-list { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; white-space: pre-wrap; }
/* 「依据：」折叠行和展开后的引用：出处一小行次文字，原话一行正文，工具输出等宽 */
.pm-plan-toggle { display: inline-flex; align-items: center; gap: 2px; padding: 0; border: 0; background: none; font: inherit; color: var(--pm-text-2); cursor: pointer; text-align: left; }
.pm-plan-toggle:hover { color: var(--pm-text); }
/* 折叠行的箭头：宿主图标（同别处的折叠），展开时转 90°，绕自身中心转，和文字垂直居中 */
.pm-plan-caret { flex: none; transition: transform 120ms ease; }
.pm-plan-toggle[aria-expanded='true'] .pm-plan-caret { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) { .pm-plan-caret { transition: none; } }
.pm-plan-evidence { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.pm-plan-evidence .pm-held-list { gap: 6px; }
.pm-plan-source { display: block; }
.pm-plan-quote { display: block; font-size: 13px; color: var(--pm-text); }
.pm-plan-quote--tool { font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; }
/* 待决账本没读全时顶上那一句：普通次文字 */
.pm-pending-incomplete { margin: 0 0 16px; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
`
