/**
 * 待处理卡片列表：条目按级别分三档（严重 → 需处理 → 建议关注），档名前是档位图标、后面带条数和一句小字，档与档之间一条细线；
 * 档里没有行（卡、刚处理的结果行、没生效的说明）就不画这一档。
 * 档内按传进来的顺序各出一张卡，建议关注先显示前 5 张，其余收进「展开其余 N 条」，点开后露出来的卡播一次入场
 * （要定位的那条在折叠里时整档直接展开，不播）。
 * 视图不含刚处理完的条目，所以列表在本地记住最近一次处理（原条目 + 结果 + 原位置），在原位显示结果卡；
 * 撤销成功后等视图把条目带回来，再去掉本地那张。列表卸下（离开页面、换范围）就收起。
 * 动作碰上这一条正在别处处理或刚处理完（什么都没动）：在原位留一行说明，那边的结果写进视图、卡片消失后也还在，
 * 列表空了就留在空状态上面；之后哪张卡做成了一件事就收起。
 * 留下的只剩结果卡时，档上方写「都处理完了」。建议关注一档底部接调用方给的 adviceTail（「不再提醒」列表）；这一档不画时它接在最后一档下面。
 * 需处理档名下两条以上没有建议时有「全部补上」那一行（SuggestAll）；它正在生成的那一条，卡上的建议块写「正在生成」。
 * 列表只管卡怎么出、怎么处理：哪张卡闪、谁接焦点、哪些算「新」、空了显示什么，都由调用方给。
 */
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode, type RefObject } from 'react'
import { PENDING_LEVELS, pendingItemKey, pendingItemScopes, retentionDays, scopeOfMemory, type LibraryView, type PendingItem, type PendingLevel, type PendingView } from '../../src/gui/contract.ts'
import { useGateway, type BorrowedSession, type ViewState } from '../gateway.ts'
import { baseName, formatNumber, useT } from '../i18n.tsx'
import { ItemSending } from '../command/useCommandRunner.ts'
import { FlashRow, useTypeLabel, ViewMessage } from '../library/shared.tsx'
import type { LocaleKey } from '../locales.ts'
import { scopeLabel, type NavStore, type PageScope } from '../nav.ts'
import { Arrival, useArrivals } from '../ui/motion.tsx'
import { StatusMarker, TIER_MARKER, TierLevel } from '../ui/StatusMarker.tsx'
import {
  AdviceCard, HorizontalCard, isPartialOutcome, ItemBusy, ItemIsNew, ItemScopeNames, OverflowCard, PromoteCard, ResultCard, SecretCard, titleOf, UnreadableCard, VerticalCard, type Outcome,
} from './cards.tsx'
import { DreamDraftCard, DreamDraftResult } from './dream-draft.tsx'
import { CrossDuplicateCard, ExceptionCard, MissedChangeCard, PremiseCard } from './findings.tsx'
import { GlobalDefaultCard } from './global-default.tsx'
import { ImportantPendingCard } from './important.tsx'
import { RequestSlotsContext, useRequestSlots } from './proposal.tsx'
import { RetentionDays } from './unified.tsx'
import { BatchSuggesting, isMissingSuggestion, SuggestAll } from './suggestion.tsx'

/** 建议关注先显示的张数，其余收进「展开其余 N 条」；严重、需处理全部显示。 */
const GROUP_PREVIEW = 5
const FOLDED_LEVEL: PendingLevel = 'advice'

/**
 * 刚处理完、留在原位的结果卡。isGone：处理之后视图里已经没有这一条（视图跟上了），之后同一条目再出现就是新挂出的。
 * viewAtUndo：撤销生效时手上的那份待处理视图（「重要、等你定」用它分辨视图里的这一条是撤销前的旧数据还是撤销后带回的；
 * 「几个项目另有规定」用它认撤销之后才到的视图）。
 */
interface Recent { item: PendingItem; index: number; outcome: Outcome; undone: boolean; isGone?: true; viewAtUndo?: PendingView }

/** 没有生效的那次动作：哪一条（标题写进说明，卡片没了也认得出）、在列表里的位置、在哪一组。 */
interface Refused { key: string; index: number; title: string; level: PendingLevel }

/** 三档的档名、档名后的小字、图标。 */
const TIER = {
  'must-fix': { label: 'pending.tier.must-fix', note: 'pending.tier.must-fix.note' },
  'your-call': { label: 'pending.tier.your-call', note: 'pending.tier.your-call.note' },
  'advice': { label: 'pending.tier.advice', note: 'pending.tier.advice.note' },
} as const satisfies Record<PendingLevel, { label: LocaleKey; note: LocaleKey }>

/**
 * 一行：待处理项的卡，或原位的结果卡、没有生效的说明。isItem 的行才算进组标题的条数；isNew 的行带「新」。
 * 卡和结果卡各是一张独立的卡片（底、圆角、边缘画在行上）；isPlain 的行（没有生效的说明）只是一句话，不画卡片。
 * endFlash：这一行闪完时只结束让它闪的那几个来源，不动别的来源正在闪的卡。
 */
interface Row { key: string; node: ReactElement; level: PendingLevel; isItem: boolean; isPlain?: boolean; isNew?: boolean; flashing?: boolean; endFlash?: () => void }

/** 一张卡此刻闪不闪：flashing 为真时闪一次，闪完调 end（只结束让它闪的那几个来源）。 */
export interface RowFlash { flashing: boolean; end: () => void }

/**
 * 待处理卡片列表。卡种分发、命令进行中的卡、刚处理的结果卡和撤销、展开其余、入场动效都在这里；
 * 调用方给出要列的条目、哪些算「新」、哪张卡闪，以及空了显示什么。
 */
export function PendingList({ nav, session, scope, workspacePath, pending, items, now, rootRef, isNew, flashOf, takesFocus, onShownNew, empty, adviceTail }: {
  nav: NavStore
  session: BorrowedSession
  /** 左栏选中的范围：「全部」里每张卡带范围名胶囊。 */
  scope: PageScope
  /** 页面当前范围的项目（「移到项目…」默认选它）；全局、全部为 undefined。 */
  workspacePath: string | undefined
  /** 整份待处理视图：认刚处理的条目有没有被视图带回、刷掉时不按范围过滤（换范围不算视图跟上了）。 */
  pending: ViewState<PendingView>
  /** 要列出的条目，已按范围筛好、排好序。 */
  items: readonly PendingItem[]
  now: number
  /** 列表的根节点：调用方按它定位组标题、接住焦点。 */
  rootRef: RefObject<HTMLDivElement>
  /** 这一条是否带「新」。 */
  isNew: (item: PendingItem) => boolean
  /** 这张卡此刻闪不闪。 */
  flashOf: (item: PendingItem) => RowFlash
  /** 这一行闪的时候是否接住焦点。 */
  takesFocus: (key: string) => boolean
  /** 每次渲染后报一次这次显示出来的「新」条目的键（收在折叠里的不算）。 */
  onShownNew: (keys: readonly string[]) => void
  /** 列表一行都没有时显示的内容；待决账本没读全、「重要、等你定」撤销后还在等视图带回时不显示。 */
  empty: ReactNode
  /** 接在建议关注一档底部的内容，没有为 null；这一档不画时接在最后一档下面，列表一行都没有时接在空状态下面。 */
  adviceTail: ReactElement | null
}) {
  const t = useT()
  const gateway = useGateway()
  const library = gateway.useView(session, 'library')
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
  /** 点过「展开其余 N 条」的档。 */
  const [expanded, setExpanded] = useState<ReadonlySet<PendingLevel>>(new Set())
  /** 刚点「展开其余 N 条」露出来的行：挂上时播一次入场，渲染完就清掉（之后撤销、重挂都不再播）。 */
  const revealed = useRef<ReadonlySet<string>>(new Set())
  useEffect(() => { revealed.current = new Set() })
  /** 「全部补上」正在给哪一条生成。 */
  const [batchCurrent, setBatchCurrent] = useState<string | undefined>(undefined)
  /** 横向冲突卡「补充要求」的输入区同一时刻只展开一个。 */
  const requestSlots = useRequestSlots()
  const revealFocus = useRevealFocus(rootRef)
  /** 这次渲染里显示出来的「新」条目，渲染后报给调用方（列表自己重渲染时也报，展开其余露出的也算显示过）。 */
  const shownNew = useRef<string[]>([])
  shownNew.current = []
  useEffect(() => { onShownNew(shownNew.current) })
  const typeLabel = useTypeLabel(session)
  const done = (next: Recent) => { setRecent(next); setRefused(undefined) }
  const refuse = (item: PendingItem, index: number) => () => { setRefused({ key: pendingItemKey(item), index, title: titleOf(item, t, session), level: item.level }) }
  const scopeNames = (item: PendingItem): readonly string[] => scope.kind !== 'all' ? [] : pendingItemScopes(item).map(s => scopeLabel(s, t))

  // 体检、对话在页面开着时带来的新条目：撑开位置再落进来
  const arrivals = useArrivals(pending.status === 'ready' ? items.map(pendingItemKey) : undefined)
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
  const listed = items.filter(i => recent === undefined || (recent.undone && (!isHeldUndo || backInView)) || isSuperseded || pendingItemKey(i) !== recentKey)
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
    const flash = flashOf(item)
    return {
      key,
      level: item.level,
      isItem: true,
      isNew: isNewRow,
      flashing: flash.flashing,
      endFlash: flash.end,
      node: (
        <ItemSending.Provider value={onSending}><ItemBusy.Provider value={sending.has(key)}>
          <ItemIsNew.Provider value={isNewRow}>
            <ItemScopeNames.Provider value={scopeNames(item)}><BatchSuggesting.Provider value={batchCurrent}><RequestSlotsContext.Provider value={requestSlots}><RetentionDays.Provider value={days}>
              {/* 体检改判时同一条目原地换种类（id 不变）：按种类重挂，上一种卡里的本地状态（补充要求的草稿、展开的面板）不带过去 */}
              <Fragment key={item.kind}>{renderCard(item, (outcome) => { done({ item, index, outcome, undone: false }) }, refuse(item, index))}</Fragment>
            </RetentionDays.Provider></RequestSlotsContext.Provider></BatchSuggesting.Provider></ItemScopeNames.Provider>
          </ItemIsNew.Provider>
        </ItemBusy.Provider></ItemSending.Provider>
      ),
    }
  }
  const rows: Row[] = listed.map(cardRow)
  // 命令还在进行中、视图已经没有它的卡：同一个 key 留在原位，卡片不重挂，焦点不丢
  for (const { item, index } of sending.values()) {
    const key = pendingItemKey(item)
    if (key !== recentKey && !listed.some(i => pendingItemKey(i) === key)) rows.splice(Math.min(index, rows.length), 0, cardRow(item, index))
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
            {/* 梦境的稿撤销后不回到等你定：结果卡自己写已撤销，不交回列表 */}
            {recent.item.kind === 'dreams-draft' && (recent.outcome.kind === 'draft-adopted' || recent.outcome.kind === 'draft-dismissed')
              ? <DreamDraftResult item={recent.item} outcome={recent.outcome} session={session} now={now} nav={nav} onRefused={refuse(recent.item, recent.index)} />
              : (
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
              )}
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
    isPlain: true,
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
      case 'dreams-draft': return <DreamDraftCard item={item} {...props} />
    }
  }

  return (
    <div ref={rootRef} className="pm-pending" tabIndex={-1}>
      {isIncomplete ? <p className="pm-pending-incomplete">{t('pending.incomplete')}</p> : null}
      {isEmpty && (isIncomplete || isAwaitingHeld)
        ? <>{refusedRow?.node}{adviceTail}</>
        : isEmpty
        ? <>{refusedRow?.node}{empty}{adviceTail}</>
        : (
          <>
            {isAllDone ? <p className="pm-pending-all-done"><StatusMarker kind="ok" />{t('pending.allDone')}</p> : null}
            {PENDING_LEVELS.map((level) => {
              const group = rows.filter(row => row.level === level)
              const isOpen = level !== FOLDED_LEVEL || expanded.has(level) || group.slice(GROUP_PREVIEW).some(row => row.flashing === true)
              const shown = isOpen ? group : group.slice(0, GROUP_PREVIEW)
              for (const row of shown) if (row.isNew === true) shownNew.current.push(row.key)
              return group.length === 0 ? null : (
                <PendingGroup key={level} level={level} count={group.filter(row => row.isItem).length} isIncomplete={isIncomplete}>
                  {level === 'your-call' ? <SuggestAll items={listed.filter(item => isMissingSuggestion(item))} session={session} onCurrent={setBatchCurrent} /> : null}
                  {/* 入场包在整张卡外面：卡片的底和边缘跟内容一起撑开、落进来 */}
                  {shown.map(row => (
                    <Arrival key={row.key} arrivals={arrivals} id={row.key} isForced={revealed.current.has(row.key)}>
                      <FlashRow
                        as="div"
                        className={row.isPlain === true ? 'pm-pending-row pm-pending-row--plain' : 'pm-pending-row'}
                        flashing={row.flashing ?? false}
                        takesFocus={takesFocus(row.key)}
                        onFlashEnd={() => { row.endFlash?.() }}
                      >
                        <TierLevel.Provider value={row.level}>{row.node}</TierLevel.Provider>
                      </FlashRow>
                    </Arrival>
                  ))}
                  {shown.length < group.length
                    ? (
                      <button
                        type="button"
                        className="pm-pending-more"
                        onClick={() => {
                          revealed.current = new Set(group.slice(shown.length).map(row => row.key))
                          revealFocus(level)
                          setExpanded(prev => new Set(prev).add(level))
                        }}
                      >
                        {t('pending.more', { n: formatNumber(group.length - shown.length) })}
                      </button>
                    )
                    : null}
                  {level === 'advice' ? adviceTail : null}
                </PendingGroup>
              )
            })}
            {rows.some(row => row.level === 'advice') ? null : adviceTail}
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
    // 刚露出的行包在入场的外层里，不是组的直接子元素
    const row = group?.querySelectorAll('.pm-pending-row')[GROUP_PREVIEW]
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

/**
 * 一档：档名行是图标、档名、还在等你的条数（只剩结果行时不写 0；账本没读全时写「已读到 N 件」）和一句小字。
 * 图标只是装饰，档名已经说清是哪一档。
 */
function PendingGroup({ level, count, isIncomplete, children }: { level: PendingLevel; count: number; isIncomplete: boolean; children: ReactNode }) {
  const t = useT()
  const titleId = useId()
  const tier = TIER[level]
  return (
    <section className="pm-pending-group" aria-labelledby={titleId}>
      <header className="pm-pending-group-head">
        <span className="pm-pending-mark"><StatusMarker kind={TIER_MARKER[level]} /></span>
        <h2 id={titleId} className="pm-pending-group-title" data-level={level} tabIndex={-1}>
          {t(tier.label)}
          {count > 0
            ? <>{' '}<span className="pm-pending-group-count">{isIncomplete ? t('pending.group.readCount', { n: formatNumber(count) }) : formatNumber(count)}</span></>
            : null}
        </h2>
        <p className="pm-pending-group-note"><i className="pm-sep" aria-hidden="true">·</i><span>{t(tier.note)}</span></p>
      </header>
      {children}
    </section>
  )
}
