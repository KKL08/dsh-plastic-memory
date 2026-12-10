/**
 * 记忆页的处理视图：条目按级别分组（先处理 → 等你决定 → 可以整理），组标题带条数，没有内容的组不画；
 * 组内按服务端排好的顺序各出一张卡，建议整理先显示前 5 张，其余收进「展开其余 N 条」（直达的那条在折叠里时整组展开）。视图不含刚处理完的条目，所以列表在本地记住最近一次处理（原条目 + 结果 + 原位置），在原位显示结果卡；
 * 撤销成功后等视图把条目带回来，再去掉本地那张。离开页面、换范围就收起。
 * 动作碰上这一条正在别处处理或刚处理完（什么都没动）：在原位留一行说明，那边的结果写进视图、卡片消失后也还在，
 * 列表空了就留在空状态上面；之后哪张卡做成了一件事就收起。
 * 留下的只剩结果卡时，组上方写「都处理完了」。「可以整理」组底部是这个范围的「不再提醒的 N 条」，展开逐条恢复提醒。
 * 空状态两种：配置文件关掉体检（写明在配置文件里改，界面上不提供打开）、三组都空（写上次体检时间，不放体检按钮）；「不再提醒的 N 条」那一行跟在空状态下面。
 * 入口带记忆 id 打开时，含这条记忆的卡（冲突任一方、提升候选、密钥）滚入视野并高亮一次。
 * 带组标识进来时（健康页「去处理 ›」）焦点落在那一组的标题上，组已不在（处理完了）落在待处理顶部；每次导航只定位一次。
 * 「新」：最近一次界面手动或自动体检新增、这一趟进来时还没显示过的条目，标题后带「新」、排在组内最前（记录见 checkup/seen.ts）。
 * 按进入这个范围时读的记录标（记忆页给出，同一范围里切视图不重读）；显示出来的随即记下，换范围再回来就不标了。
 * 「等你决定」标题下两条以上没有建议时有「全部补上」那一行（SuggestAll）；它正在生成的那一条，卡上的建议块写「正在生成」。
 * 带 newItem 进来时（状态条结果行的链接）跳到第一条带「新」的条目：滚到视野中间、闪一次、接住焦点；没有就落在顶部。
 */
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react'
import { PENDING_LEVELS, pendingItemKey, pendingItemScopes, retentionDays, scopeOfMemory, type CheckupView, type HealthView, type LibraryView, type PendingItem, type PendingLevel, type PendingView } from '../../src/gui/contract.ts'
import { isNewItem, markSeen, newItemIndex, readSeen, type Seen } from '../checkup/seen.ts'
import { partialOf } from '../checkup/coverage.ts'
import { useGateway, type BorrowedSession } from '../gateway.ts'
import { baseName, formatDay, formatNumber, useT } from '../i18n.tsx'
import { ItemSending } from '../command/useCommandRunner.ts'
import { FlashRow, useFlashTarget, useTypeLabel, ViewMessage } from '../library/shared.tsx'
import type { LocaleKey } from '../locales.ts'
import { compareScopes, isInScope, scopeLabel, useNavTarget, type NavStore, type NavTarget, type NewItemJump, type PageScope } from '../nav.ts'
import { Button } from '../ui/Button.tsx'
import { Chip } from '../ui/Chip.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { Icon } from '../ui/Icon.tsx'
import { Arrival, useArrivals } from '../ui/motion.tsx'
import { StatusMarker } from '../ui/StatusMarker.tsx'
import {
  AdviceCard, adviceTitle, HorizontalCard, isPartialOutcome, ItemIsNew, ItemScopeNames, OverflowCard, PromoteCard, ResultCard, SecretCard, titleOf, UnreadableCard, useCardAction, VerticalCard, type Outcome,
} from './cards.tsx'
import { CrossDuplicateCard, ExceptionCard, MissedChangeCard, PremiseCard } from './findings.tsx'
import { GlobalDefaultCard } from './global-default.tsx'
import { ImportantPendingCard } from './important.tsx'
import { RequestSlotsContext, useRequestSlots } from './proposal.tsx'
import { RetentionDays } from './unified.tsx'
import { BatchSuggesting, isMissingSuggestion, SuggestAll } from './suggestion.tsx'

/** 建议整理先显示的行数，其余收进「展开其余 N 条」；要紧的两组全部显示。 */
const GROUP_PREVIEW = 5
const FOLDED_LEVEL: PendingLevel = 'advice'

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
    default: return []
  }
}

/**
 * 刚处理完、留在原位的结果卡。isGone：处理之后视图里已经没有这一条（视图跟上了），之后同一条目再出现就是新挂出的。
 * viewAtUndo：撤销生效时手上的那份待处理视图（「重要、等你定」用它分辨视图里的这一条是撤销前的旧数据还是撤销后带回的；
 * 「几个项目另有规定」用它认撤销之后才到的视图）。
 */
interface Recent { item: PendingItem; index: number; outcome: Outcome; undone: boolean; isGone?: true; viewAtUndo?: PendingView }

/** 没有生效的那次动作：哪一条（标题写进说明，卡片没了也认得出）、在列表里的位置、在哪一组。 */
interface Refused { key: string; index: number; title: string; level: PendingLevel }

const LEVEL_LABEL = {
  'must-fix': 'pending.level.must-fix',
  'your-call': 'pending.level.your-call',
  'advice': 'pending.level.advice',
} as const satisfies Record<PendingLevel, LocaleKey>

/** 一行：待处理项的卡，或原位的结果卡、没有生效的说明。isItem 的行才算进组标题的条数；isNew 的行带「新」。 */
/** endFlash：这一行闪完时只结束让它闪的那几个来源，不动别的来源正在闪的卡。 */
interface Row { key: string; node: ReactElement; level: PendingLevel; isItem: boolean; isNew?: boolean; flashing?: boolean; endFlash?: () => void }

/** 结果行链接跳到的组：等你决定那条链接管先处理和等你决定，可以整理那条只管可以整理。 */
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
  const library = gateway.useView(session, 'library')
  const checkupState = gateway.useView(session, 'checkups')
  const checkups = checkupState.status === 'ready' ? checkupState.data : undefined
  const current = gateway.useCurrentWorkspace()
  const config = gateway.useConfig()
  // 「移到项目…」默认选当前页面的项目，页面在全局时选借来的会话所在的项目
  const defaultProject = workspacePath ?? (current.status === 'ready' ? current.workspacePath : undefined)
  const projects = knownProjects(defaultProject, session, library.status === 'ready' ? library.data : undefined)
  // 删除后「N 天内可恢复」的天数：取卡片所在的待处理视图带的保留期，和别的视图读没读到无关。
  // 结果卡、命令进行中的卡在视图变成不就绪后还留着（见下面提前返回的条件），它们都出自之前就绪过的一份，按最近那份写
  const lastRetentionMs = useRef<number | undefined>(undefined)
  if (pending.status === 'ready') lastRetentionMs.current = pending.data.retentionMs
  const days = lastRetentionMs.current === undefined ? undefined : retentionDays(lastRetentionMs.current)
  const [recent, setRecent] = useState<Recent | undefined>(undefined)
  /** 此刻手上的待处理视图：撤销生效时记下这一份（点撤销时的那份在命令挂起期间可能已经换过，不能拿它当界线）。 */
  const latestPending = useRef(pending)
  latestPending.current = pending
  const [refused, setRefused] = useState<Refused | undefined>(undefined)
  /** 命令正在进行中的卡（按条目 key）：视图先刷新掉它时留在原位。index 同 Recent。 */
  const [sending, setSending] = useState<ReadonlyMap<string, { item: PendingItem; index: number }>>(new Map())
  /** 点过「展开其余 N 条」的组。 */
  const [expanded, setExpanded] = useState<ReadonlySet<PendingLevel>>(new Set())
  /** 「全部补上」正在给哪一条生成。 */
  const [batchCurrent, setBatchCurrent] = useState<string | undefined>(undefined)
  /** 横向冲突卡「补充要求」的输入区同一时刻只展开一个。 */
  const requestSlots = useRequestSlots()
  const root = useRef<HTMLDivElement>(null)
  const revealFocus = useRevealFocus(root)
  const [mountSeen] = useState(readSeen)
  const seen = visitSeen ?? mountSeen
  const newIndex = newItemIndex(checkups)
  const isNew = (item: PendingItem) => isNewItem(newIndex, seen, pendingItemKey(item))
  /** 这次渲染里显示出来的「新」条目，渲染后记下。 */
  const shownNew = useRef<string[]>([])
  shownNew.current = []
  useEffect(() => {
    if (checkups === undefined) return
    markSeen(checkups, shownNew.current.flatMap(key => (newIndex.get(key) ?? []).map(checkupId => ({ checkupId, keys: [key] }))))
  })
  const done = (next: Recent) => { setRecent(next); setRefused(undefined) }
  const refuse = (item: PendingItem, index: number) => () => { setRefused({ key: pendingItemKey(item), index, title: titleOf(item, t, session), level: item.level }) }

  // 带「新」的排在组内最前（各组按级别分开画，整体稳定排序即可）
  const viewItems = (pending.status === 'ready' ? pending.data.items.filter(item => isInScope(pendingItemScopes(item), scope)) : [])
    .map(item => ({ item, isNew: isNew(item) }))
    .sort((a, b) => Number(b.isNew) - Number(a.isNew))
    .map(({ item }) => item)
  const scopeNames = (item: PendingItem): readonly string[] => scope.kind !== 'all' ? [] : pendingItemScopes(item).map(s => scopeLabel(s, t))
  const healthScopes = health.status === 'ready' ? health.data.layers.filter(h => isInScope([h.layer], scope)) : []
  const ignored = [...healthScopes].sort((a, b) => compareScopes(a.layer, b.layer))
    .flatMap(h => h.ignored.map(item => ({ item, scopeLabel: scope.kind === 'all' ? scopeLabel(h.layer, t) : undefined })))
  const ignoredBlock = ignored.length === 0 ? null : <Ignored entries={ignored} session={session} />
  const typeLabel = useTypeLabel(session)
  const decision = useDecisionJump(nav, root, pending.status === 'ready', viewItems.map(pendingItemKey))
  // 要定位某一张卡时，按记忆找到的别的卡不闪
  const { flashId: memoryFlashId, clear } = useFlashTarget(nav, decision.isTargeted ? [] : viewItems.flatMap(memoryIdsOf))
  // 按记忆定位的闪烁也只属于那一次导航：换成定位某一张卡、跳到新的或别的记忆，旧的不再闪
  const navTarget = useNavTarget(nav)
  const flashId = navTarget.memoryId === memoryFlashId && navTarget.decisionId === undefined ? memoryFlashId : undefined
  useGroupFocus(nav, root, pending.status === 'ready')
  const jump = useNewItemJump(nav, root, pending.status === 'ready' && checkupState.status !== 'loading', (to) => {
    const levels: readonly PendingLevel[] = JUMP_LEVELS[to]
    const hit = levels.flatMap(level => viewItems.filter(item => item.level === level && isNew(item)))[0]
    return hit === undefined ? undefined : pendingItemKey(hit)
  })
  // 体检、对话在页面开着时带来的新条目：撑开位置再落进来
  const arrivals = useArrivals(pending.status === 'ready' ? viewItems.map(pendingItemKey) : undefined)
  const recentKey = recent === undefined ? undefined : pendingItemKey(recent.item)
  // 按整份视图找（不按范围过滤）：换范围不算视图跟上了
  const recentInView = recentKey === undefined || pending.status !== 'ready' ? undefined : pending.data.items.find(i => pendingItemKey(i) === recentKey)
  // 「重要、等你定」撤销后不拿缓存的旧条目恢复原卡（方案和裁决可能已经变了），等视图带回再按视图出卡。
  // 视图刷掉过这一条之后再出现、或撤销之后换了一份视图，才算带回；撤销时手上那份没刷掉过它，是撤销前的旧数据
  const isHeldUndo = recent !== undefined && recent.undone && recent.item.kind === 'important-pending'
  const backInView = recentInView !== undefined
    && !(isHeldUndo && recent.isGone !== true && pending.status === 'ready' && pending.data === recent.viewAtUndo)
  // 处理之后视图里又有同一条目：视图刷掉过它，或种类变了（体检改判、旧命令迟到成功），都是新挂出的，结果卡让位给新卡。
  // 「几个项目另有规定」卡同一条目换了卡指纹也是新挂出的（体检把保留过的条目原地转回未决，中间不一定有不含它的视图）。
  // 同一种类、视图还没刷掉过的是命令成功前的旧视图，照旧藏起来、留着结果卡
  const isSuperseded = recent !== undefined && !recent.undone && recentInView !== undefined && (recent.isGone === true || recentInView.kind !== recent.item.kind
    || (recentInView.kind === 'global-default' && recent.item.kind === 'global-default' && recentInView.cardFingerprint !== recent.item.cardFingerprint))
  // 撤销「保留」之后换来的新视图里没有这张卡（体检同步刚把它撤了）：不再拿缓存的旧卡占位。
  // 只认读全的、撤销生效之后才到的那份（撤销挂起期间到的、生效那一刻手上的都还是撤销前的）
  const isUndoneAway = recent !== undefined && recent.undone && recent.item.kind === 'global-default' && recentInView === undefined
    && pending.status === 'ready' && pending.data.isIncomplete !== true && recent.viewAtUndo !== undefined && pending.data !== recent.viewAtUndo
  useEffect(() => {
    if (recent === undefined || pending.status !== 'ready') return
    // 撤销后视图把条目带回来了（或撤销后的新视图里没有它）、或有了新挂出的同一条目：本地那张让位
    if (recent.undone ? backInView || isUndoneAway : isSuperseded) setRecent(undefined)
    else if (!recent.undone && !backInView && recent.isGone !== true) setRecent({ ...recent, isGone: true })
  }, [recent, backInView, isSuperseded, isUndoneAway, pending.status])

  if (pending.status !== 'ready' && recent === undefined) return <ViewMessage state={pending} idle={t('session.none.title')} className="pm-page-placeholder" />

  // 视图还没重写时刚处理的条目仍在里面：先藏起来，原位放结果卡
  const items = viewItems.filter(i => recent === undefined || (recent.undone && (!isHeldUndo || backInView)) || isSuperseded || pendingItemKey(i) !== recentKey)
  const cardRow = (item: PendingItem, index: number): Row => {
    const key = pendingItemKey(item)
    const isNewRow = isNew(item)
    const onSending = (isSending: boolean) => {
      setSending((prev) => {
        const next = new Map(prev)
        if (isSending) next.set(key, { item, index })
        else next.delete(key)
        return next
      })
    }
    const byMemory = flashId !== undefined && memoryIdsOf(item).includes(flashId)
    const byJump = jump.isFlashing && jump.key === key
    const byDecision = decision.isFlashing && decision.key === key
    return {
      key,
      level: item.level,
      isItem: true,
      isNew: isNewRow,
      flashing: byMemory || byJump || byDecision,
      endFlash: () => {
        if (byMemory) clear()
        if (byJump) jump.end()
        if (byDecision) decision.end()
      },
      node: (
        <ItemSending.Provider value={onSending}>
          <ItemIsNew.Provider value={isNewRow}>
            <ItemScopeNames.Provider value={scopeNames(item)}><BatchSuggesting.Provider value={batchCurrent}><RequestSlotsContext.Provider value={requestSlots}><RetentionDays.Provider value={days}>
              {/* 体检改判时同一条目原地换种类（id 不变）：按种类重挂，上一种卡里的本地状态（补充要求的草稿、展开的面板）不带过去 */}
              <Fragment key={item.kind}>{renderCard(item, (outcome) => { done({ item, index, outcome, undone: false }) }, refuse(item, index))}</Fragment>
            </RetentionDays.Provider></RequestSlotsContext.Provider></BatchSuggesting.Provider></ItemScopeNames.Provider>
          </ItemIsNew.Provider>
        </ItemSending.Provider>
      ),
    }
  }
  const rows: Row[] = items.map(cardRow)
  // 命令还在进行中、视图已经没有它的卡：同一个 key 留在原位，卡片不重挂，焦点不丢
  for (const { item, index } of sending.values()) {
    const key = pendingItemKey(item)
    if (key !== recentKey && !items.some(i => pendingItemKey(i) === key)) rows.splice(Math.min(index, rows.length), 0, cardRow(item, index))
  }
  if (recent !== undefined && !(recent.undone && (backInView || isUndoneAway)) && !isSuperseded && !isHeldUndo) {
    rows.splice(Math.min(recent.index, rows.length), 0, recent.undone
      // 撤销已生效、视图还没带回来：按原样显示，可以接着处理；和视图带回的那张同 key 同结构，带回时不重挂，焦点不丢
      ? cardRow(recent.item, recent.index)
      : {
        key: `recent:${recentKey}`,
        level: recent.item.level,
        isItem: false,
        node: (
          <ItemScopeNames.Provider value={scopeNames(recent.item)}><RetentionDays.Provider value={days}>
            <ResultCard
              item={recent.item}
              outcome={recent.outcome}
              session={session}
              now={now}
              typeLabel={typeLabel}
              onUndone={() => {
                const atUndo = latestPending.current
                done({ ...recent, undone: true, ...(atUndo.status === 'ready' ? { viewAtUndo: atUndo.data } : {}) })
              }}
              onRefused={refuse(recent.item, recent.index)}
            />
          </RetentionDays.Provider></ItemScopeNames.Provider>
        ),
      })
  }

  // 待决账本没读全：读到的照常列，但不下「没有要处理的事」「都处理完了」的结论，组标题写「已读到 N 件」
  const isIncomplete = pending.status === 'ready' && pending.data.isIncomplete === true
  // 「重要、等你定」撤销后还在等视图带回：那张卡马上会回来，不下「没有要处理的事」「都处理完了」的结论
  const isAwaitingHeld = isHeldUndo && !backInView
  const isEmpty = rows.length === 0
  // 刚处理的那张只完成了一部分：留下的事要用户去看，不下「都处理完了」的结论
  const isRecentPartial = recent !== undefined && !recent.undone && isPartialOutcome(recent.outcome)
  // 留下的只剩结果卡：这个范围处理完了
  const isAllDone = !isEmpty && !isIncomplete && !isAwaitingHeld && !isRecentPartial && !rows.some(row => row.isItem)
  const refusedRow: Row | undefined = refused === undefined ? undefined : {
    key: `refused:${refused.key}`,
    level: refused.level,
    isItem: false,
    node: <p className="pm-pending-refused" role="alert" tabIndex={-1}>{t('pending.refused', { title: refused.title })}</p>,
  }
  if (refused !== undefined && refusedRow !== undefined && !isEmpty) rows.splice(Math.min(refused.index, rows.length), 0, refusedRow)

  function renderCard(item: PendingItem, onDone: (outcome: Outcome) => void, onRefused: () => void): ReactElement {
    const props = { session, now, typeLabel, onDone, onRefused }
    switch (item.kind) {
      case 'secret': return <SecretCard item={item} {...props} />
      case 'conflict-horizontal': return <HorizontalCard item={item} {...props} />
      case 'conflict-vertical': return <VerticalCard item={item} {...props} />
      case 'promote-candidate': {
        const target = config === undefined ? undefined : config.globalPromoteTarget === 'agents-md' ? 'agents-md' : 'global'
        return <PromoteCard item={item} {...props} promoteTarget={target} />
      }
      case 'overflow': return (
        <OverflowCard
          item={item}
          {...props}
          budget={config?.snapshotTokenBudget}
          onCleanup={(target) => { nav.update({ view: 'library', scope: target, memoryId: undefined }) }}
        />
      )
      case 'unreadable-file': return <UnreadableCard item={item} {...props} />
      case 'advice': return <AdviceCard item={item} {...props} projects={projects} defaultProject={defaultProject} />
      case 'missed-change': return <MissedChangeCard item={item} {...props} />
      case 'exception': return <ExceptionCard item={item} {...props} />
      case 'premise-changed': return (
        <PremiseCard item={item} {...props} onEditDecision={(decision) => { nav.update({ view: 'library', scope: scopeOfMemory(decision), memoryId: decision.id }) }} />
      )
      case 'cross-duplicate': return <CrossDuplicateCard item={item} {...props} />
      case 'important-pending': return <ImportantPendingCard item={item} {...props} />
      case 'global-default': return (
        <GlobalDefaultCard item={item} {...props} onEdit={(memoryId) => { nav.update({ view: 'library', scope: { kind: 'global' }, memoryId }) }} />
      )
    }
  }

  return (
    <div ref={root} className="pm-pending" tabIndex={-1}>
      {isIncomplete ? <p className="pm-pending-incomplete">{t('pending.incomplete')}</p> : null}
      {isEmpty && (isIncomplete || isAwaitingHeld)
        ? <>{refusedRow?.node}{ignoredBlock}</>
        : isEmpty
        ? (
          <>
            {refusedRow?.node}
            <PendingEmpty
              isOff={health.status === 'ready' && !health.data.governanceEnabled}
              lastCheckupAt={health.status === 'ready' && checkupState.status !== 'loading' ? lastScanAt(healthScopes, checkups?.scopes.filter(s => isInScope([s.scope], scope)) ?? []) : undefined}
              partial={partialOf(healthScopes)}
              now={now}
            />
            {ignoredBlock}
          </>
        )
        : (
          <>
            {isAllDone ? <p className="pm-pending-all-done"><StatusMarker kind="ok" />{t('pending.allDone')}</p> : null}
            {PENDING_LEVELS.map((level) => {
              const group = rows.filter(row => row.level === level)
              const isOpen = level !== FOLDED_LEVEL || expanded.has(level) || group.slice(GROUP_PREVIEW).some(row => row.flashing === true)
              const shown = isOpen ? group : group.slice(0, GROUP_PREVIEW)
              for (const row of shown) if (row.isNew === true) shownNew.current.push(row.key)
              const tail = level === 'advice' ? ignoredBlock : null
              return group.length === 0 && tail === null ? null : (
                <PendingGroup key={level} level={level} count={group.filter(row => row.isItem).length} isIncomplete={isIncomplete}>
                  {level === 'your-call' ? <SuggestAll items={items.filter(item => isMissingSuggestion(item))} session={session} onCurrent={setBatchCurrent} /> : null}
                  {shown.map(row => (
                    <FlashRow
                      key={row.key}
                      as="div"
                      className="pm-pending-row"
                      flashing={row.flashing ?? false}
                      takesFocus={row.key === jump.key || row.key === decision.key}
                      onFlashEnd={() => { row.endFlash?.() }}
                    >
                      <Arrival arrivals={arrivals} id={row.key}>{row.node}</Arrival>
                    </FlashRow>
                  ))}
                  {shown.length < group.length
                    ? (
                      <button type="button" className="pm-pending-more" onClick={() => { revealFocus(level); setExpanded(prev => new Set(prev).add(level)) }}>
                        {t('pending.more', { n: formatNumber(group.length - shown.length) })}
                      </button>
                    )
                    : null}
                  {tail}
                </PendingGroup>
              )
            })}
          </>
        )}
    </div>
  )
}

/**
 * 点「展开其余 N 条」后按钮没了：焦点落在那一组新露出的第一条整行上（不落到它的按钮上），不掉回页首。
 * 行本来不可聚焦，只在接住焦点期间临时可聚焦。返回的函数在点击时记下是哪一组，展开后的那次渲染里定位。
 */
function useRevealFocus(root: RefObject<HTMLDivElement | null>): (level: PendingLevel) => void {
  const pending = useRef<PendingLevel | undefined>(undefined)
  useLayoutEffect(() => {
    const level = pending.current
    pending.current = undefined
    if (level === undefined) return
    const group = root.current?.querySelector(`[data-level="${level}"]`)?.closest('section')
    const row = [...(group?.children ?? [])].filter(el => el.classList.contains('pm-pending-row'))[GROUP_PREVIEW]
    if (!(row instanceof HTMLElement)) return
    if (!row.hasAttribute('tabindex')) {
      row.tabIndex = -1
      row.addEventListener('blur', () => { row.removeAttribute('tabindex') }, { once: true })
    }
    row.focus()
  })
  return (level) => { pending.current = level }
}

/**
 * 导航目标带组标识时定位一次：焦点落在那一组的标题上并滚到顶，组不在了落在待处理顶部。
 * 按目标对象认「一次」（视图刷新不重播）；视图还没到就等它到。
 */
function useGroupFocus(nav: NavStore, root: RefObject<HTMLDivElement | null>, isReady: boolean): void {
  const target = useNavTarget(nav)
  const handled = useRef<NavTarget | undefined>(undefined)
  useEffect(() => {
    if (target.level === undefined || target.decisionId !== undefined || !isReady || root.current === null || handled.current === target) return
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
    if (target.newItem === undefined || target.decisionId !== undefined || !isReady || handled.current === target) return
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
  const wanted = target.decisionId === undefined ? undefined : `decision:${target.decisionId}`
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

/**
 * 「移到项目…」列出的已知项目：会话归属对照里的项目，加上全部记忆里有记忆的项目（同作用域下拉）。
 * 默认项排第一，其余按项目名。
 */
function knownProjects(defaultProject: string | undefined, session: BorrowedSession, library: LibraryView | undefined): string[] {
  const paths = new Set<string>(session.kind === 'ready' ? Object.values(session.workspaces ?? {}) : [])
  for (const { layer: scope } of library?.layers ?? []) if (scope.kind === 'workspace') paths.add(scope.workspacePath)
  if (defaultProject !== undefined) paths.delete(defaultProject)
  const rest = [...paths].sort((a, b) => baseName(a).localeCompare(baseName(b)) || a.localeCompare(b))
  return defaultProject === undefined ? rest : [defaultProject, ...rest]
}

/** 一级一组：组标题写级别和还在等你的条数（只剩结果卡时不写 0；账本没读全时写「已读到 N 件」）；「可以整理」标题后写处理它有什么用。 */
function PendingGroup({ level, count, isIncomplete, children }: { level: PendingLevel; count: number; isIncomplete: boolean; children: ReactNode }) {
  const t = useT()
  const titleId = useId()
  return (
    <section className="pm-pending-group" aria-labelledby={titleId}>
      <header className="pm-pending-group-head">
        <h2 id={titleId} className="pm-pending-group-title" data-level={level} tabIndex={-1}>
          {t(LEVEL_LABEL[level])}
          {count > 0
            ? <>{' '}<span className="pm-pending-group-count">{isIncomplete ? t('pending.group.readCount', { n: formatNumber(count) }) : formatNumber(count)}</span></>
            : null}
        </h2>
        {level === 'advice'
          ? <p className="pm-pending-group-note"><i className="pm-sep" aria-hidden="true">·</i><span>{t('pending.level.advice.note')}</span></p>
          : null}
      </header>
      {children}
    </section>
  )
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
 * 三组都空。体检开关取健康视图（和状态条同一来源），视图还没到时按开着处理、不写上次体检。
 * 不放体检按钮：体检入口在标题行。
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
.pm-pending-group { display: flex; flex-direction: column; }
.pm-pending-group + .pm-pending-group { margin-top: 24px; }
.pm-pending-group-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0 6px; margin-top: 4px; }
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
.pm-pending-row { position: relative; }
.pm-pending-row + .pm-pending-row { border-top: .5px solid var(--pm-line); }
.pm-pending-row.pm-flash { margin-inline: -12px; padding-inline: 12px; border-radius: 10px; }
.pm-pending-row.pm-flash::before { left: 2px; }
.pm-pending-item { padding: 16px 0 18px; }
/* 冲突卡：底部间距由这一层给，裁决外壳自己的底部内边距清掉；后面的确认块、报错和其它卡的正文一样从 22px 起（右侧栏的冲突卡不在这一层，不受影响） */
.pm-pending-item > .pm-conflict { padding-bottom: 0; }
.pm-pending-item > .pm-conflict ~ * { margin-left: 22px; margin-top: 10px; }
.pm-pending-item > .pm-conflict ~ .pm-pending-error { margin-top: 16px; }
.pm-pending-head { display: flex; align-items: center; gap: 8px; min-height: 24px; margin-bottom: 12px; }
/* 标记列 14px（密钥三角的宽度）：圆点、三角、灰点的标题都从 22px 起，和状态条的缩进一致 */
.pm-pending-mark { display: inline-flex; justify-content: center; flex: 0 0 14px; }
.pm-pending-title { margin: 0; flex: 0 1 auto; min-width: 0; font-size: 14px; font-weight: 600; line-height: 1.5; color: var(--pm-text); overflow-wrap: anywhere; }
/* 标题折成两行时叉仍在右上角 */
.pm-pending-aside { position: relative; flex: 0 0 24px; align-self: flex-start; height: 24px; margin-left: auto; }
/* 范围胶囊可收缩：标题、项目名很长时不把胶囊和右上角的叉挤出视口（同记忆卡元信息行的胶囊） */
.pm-pending-scope { display: inline-flex; flex: 0 0 auto; max-width: 50%; min-width: 0; }
.pm-pending-scope .pm-chip { min-width: 0; overflow: hidden; }
.pm-pending-body { display: flex; flex-direction: column; gap: 10px; padding-left: 16px; }
.pm-pending-item--marked .pm-pending-body { padding-left: 22px; }
.pm-pending-hint { margin: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
.pm-pending-hint .pm-link { margin-left: 8px; font-size: 12px; }
.pm-pending-item .pm-pending-error { margin-top: 6px; }
.pm-pending-refused { margin: 0; padding: 12px 0; font-size: 12px; line-height: 1.5; color: var(--pm-text); }
.pm-pending-item--result { transition: opacity 120ms ease-out; }
@starting-style { .pm-pending-item--result { opacity: 0; } }
@media (prefers-reduced-motion: reduce) { .pm-pending-item--result { transition: none; } }
.pm-pending-path { margin: 0; font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; color: var(--pm-text); overflow-wrap: anywhere; }
.pm-pending-error-text {
  margin: 0; padding: 8px 12px; border-radius: var(--dsw-radius-sm, 8px); background: var(--pm-bg-block);
  font-family: var(--dsw-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace); font-size: 12px; line-height: 1.5;
  color: var(--pm-text); white-space: pre-wrap; overflow-wrap: anywhere;
}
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
