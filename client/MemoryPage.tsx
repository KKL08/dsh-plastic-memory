/**
 * 左栏记忆页：左栏选范围（全部、全局、各项目），右栏看这个范围——标题行（范围名、记忆条数）、顶部概况、
 * 视图切换（待处理 / 记忆体检 / 记忆梦境 / 记忆查看 / 最近删除）、视图内容。
 * 没有工作区在用的项目，标题行右侧多一个「关联到工作区」（见 LinkWorkspace.tsx）。
 * 视图按全库各一份，这里按范围筛选、算件数：待处理条目属于哪些范围、条目身份用 pending/items.ts 里同一份函数（todoItemScopes、todoItemKey）。
 * 一个会话都没有 → 空态；有会话 → 全功能。当前范围与视图在导航 store 里，入口直达时先写 store 再切面板。
 * 落点：不是入口打开的（点左栏图标、宿主恢复上次的面板）落在「全部」的处理视图；从对话进来没写范围的落在那个对话的项目，
 * 只说「去处理」而项目既没有待处理也没有建议关注时改落记忆查看。
 * 容器窄于 720px 时左栏收起，换成「范围」下拉和「其他范围还有 N 件待处理 ›」（两套都在 DOM 里，由容器查询切换）。
 * 这次打开期间记着记忆查看、最近删除里各组的折叠状态和每个「范围|视图」滚到哪，离开记忆页就没了。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent, type MutableRefObject, type ReactNode, type RefObject } from 'react'
import {
  checkupKey, isAwaitingDecision, sameScope, scopeOfMemory,
  type DeletedView, type LibraryView, type PendingLevel, type PendingView, type Scope,
} from '../src/gui/contract.ts'
import { isViewLoading, useGateway, viewData } from './gateway.ts'
import { formatCalendarDay, formatNumber, useT, type Translate } from './i18n.tsx'
import {
  ALL_SCOPE, MEMORY_VIEWS, allScopesSub, compareScopes, isInScope, samePageScope, scopeLabel, useCanOpen, useNavTarget, useSectionJump,
  type MemoryView, type NavStore, type NavTarget, type PageScope,
} from './nav.ts'
import { shortFolder } from './path.ts'
import { ProjectTitle, projectOf } from './project-name.tsx'
import { todoItemKey, todoItems, todoItemScopes } from './pending/items.ts'
import { PendingTab } from './pending/PendingTab.tsx'
import { useCheckupRuns } from './checkup/runs.ts'
import { markSeen, unseenResults, useVisitSeen } from './checkup/seen.ts'
import { scoreOf } from './checkup/score.ts'
import { ScopeOverview, type OverviewPending } from './checkup/ScopeOverview.tsx'
import { partialOf } from './checkup/coverage.ts'
import { CheckupPage } from './checkup/CheckupPage.tsx'
import { LinkWorkspace, useUnlinkedProject } from './LinkWorkspace.tsx'
import { Button } from './ui/Button.tsx'
import { Chip } from './ui/Chip.tsx'
import { EmptyState } from './ui/EmptyState.tsx'
import { Icon } from './ui/Icon.tsx'
import { StatusMarker } from './ui/StatusMarker.tsx'
import { DeletedTab } from './deleted/DeletedTab.tsx'
import { useRunNowState } from './dreams/DreamsControls.tsx'
import { DreamsTab } from './dreams/DreamsTab.tsx'
import { useDreamsReport } from './dreams/report.ts'
import { LibraryTab } from './library/LibraryTab.tsx'
import type { FoldMemory, GroupingMemory } from './library/groups.tsx'
import { SegmentedTabs, type SegmentedTab } from './ui/Segmented.tsx'

const VIEW_LABEL = { todo: 'tab.todo', checkup: 'tab.checkup', library: 'tab.library', deleted: 'tab.deleted', dreams: 'tab.dreams' } as const satisfies Record<MemoryView, string>

/**
 * 一个范围里的件数：todo = 算待处理的（严重加需处理，口径见 isAwaitingDecision），advice = 建议关注，byLevel = 三档各自的件数；
 * 按条目身份去重。isIncomplete：待决账本这次没读全，件数只是读到的，界面写「读不到」、不当成 0（不知道坏的是哪个范围，所有范围都算）。
 */
interface TodoCount { todo: number; advice: number; byLevel: Record<PendingLevel, number>; hasSecret: boolean; isIncomplete: boolean }

/** 范围里的件数；outside = 反过来数不在这个范围里的（窄屏「其他范围还有 N 件待处理」）。 */
function countTodo(pending: PendingView | undefined, scope: PageScope, outside = false): TodoCount {
  const seen = new Set<string>()
  const count: TodoCount = { todo: 0, advice: 0, byLevel: { 'must-fix': 0, 'your-call': 0, 'advice': 0 }, hasSecret: false, isIncomplete: pending?.isIncomplete === true }
  for (const item of pending === undefined ? [] : todoItems(pending)) {
    if (isInScope(todoItemScopes(item), scope) === outside) continue
    const key = todoItemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    count.byLevel[item.level] += 1
    if (isAwaitingDecision(item)) count.todo += 1
    else count.advice += 1
    if (item.kind === 'secret') count.hasSecret = true
  }
  return count
}

/**
 * 左栏列出的作用域：全局在前，项目按名字，没有工作区在用的排最后（见 compareProjects）。项目取有记忆的、只剩最近删除的、有待处理的；
 * extra 是另外要列出的项目（当前对话的项目，没有记忆也列）。同一个项目只列一次（末尾带不带分隔符都算同一个），取视图里的写法。
 */
function listScopes(library: LibraryView | undefined, deleted: DeletedView | undefined, pending: PendingView | undefined, extra: readonly string[], t: Translate): Scope[] {
  const projects: Scope[] = []
  const add = (workspacePath: string) => {
    const project: Scope = { kind: 'workspace', workspacePath }
    if (!projects.some(p => sameScope(p, project))) projects.push(project)
  }
  for (const { layer: scope } of library?.layers ?? []) if (scope.kind === 'workspace') add(scope.workspacePath)
  for (const { memory } of deleted?.items ?? []) if (memory.workspacePath !== undefined && memory.scope === 'workspace') add(memory.workspacePath)
  for (const item of pending === undefined ? [] : todoItems(pending)) for (const scope of todoItemScopes(item)) if (scope.kind === 'workspace') add(scope.workspacePath)
  for (const workspacePath of extra) add(workspacePath)
  return [{ kind: 'global' }, ...projects.sort((a, b) => compareScopes(a, b, t))]
}

export function MemoryPage({ nav }: { nav: NavStore }) {
  const t = useT()
  const gateway = useGateway()
  const target = useNavTarget(nav)
  const current = gateway.useCurrentWorkspace()
  // 从对话进来的那个对话的项目（不在项目里时是全局）；归属对照还在读时为 undefined
  const chat: Scope | undefined = target.fromChat === true && current.status === 'ready'
    ? current.workspacePath === undefined ? { kind: 'global' } : { kind: 'workspace', workspacePath: current.workspacePath }
    : undefined
  const resolved: PageScope | undefined = target.scope ?? (target.fromChat === true ? chat : ALL_SCOPE)
  const session = gateway.useSession(resolved?.kind === 'workspace' ? resolved.workspacePath : undefined)
  // 视图没有文件监听：每次打开请服务端按磁盘现状重写一次，外面改过的文件才显示得出来
  gateway.useFreshViews(session)
  // 待处理、健康、体检三份视图（含加载状态）只在这里读，体检页、梦境页和它们的「需要你决策的事」都从这里往下传
  const pendingState = gateway.useView(session, 'pending')
  const library = viewData(gateway.useView(session, 'library'))
  const deleted = viewData(gateway.useView(session, 'deleted'))
  const healthState = gateway.useView(session, 'health')
  const checkupsState = gateway.useView(session, 'checkups')
  const health = viewData(healthState)
  const checkups = viewData(checkupsState)
  const pending = viewData(pendingState)
  const runs = useCheckupRuns(session, checkups)
  const unlinked = useUnlinkedProject(session, resolved, library?.generatedAt)
  // 记忆梦境「立即运行」的状态，键是 checkupKey(范围)：放在页面上，切范围、切视图再回来，在途的仍显示运行中或排队中、不能再点，
  // 没运行的原因也还在
  const dreamsRunNow = useRunNowState(session)
  // 记忆梦境的报告只在打开那个视图时取（不给每次打开记忆页多发一条命令）；放在页面上，切走再回来不重新闪「正在读」。
  // 视图开着时体检、待处理、全部记忆任一视图重写就重取
  const dreamsReport = useDreamsReport(
    session, resolved ?? ALL_SCOPE, `${checkups?.generatedAt}|${pending?.generatedAt}|${library?.generatedAt}`, target.view === 'dreams',
  )
  // 「新」和概览卡上的新增按这次停留进入范围时的记录显示：换范围、重开页面才算离开，同一范围里切视图不算
  const seen = useVisitSeen(resolved === undefined ? '' : checkupKey(resolved))
  // 在待处理页签里看过就算看过这次结果（换范围再回来不再写新增）。体检关着时卡上没有结果；本窗口正在体检或整理这个范围时
  // 卡上写的是进行中：这两种都不记
  useEffect(() => {
    if (resolved === undefined || target.view !== 'todo' || checkups === undefined || !checkups.governanceEnabled || runs.busyScope(resolved) !== undefined) return
    markSeen(checkups, unseenResults(resolved, seen, checkups))
  })
  const tabsId = useId()
  const entry = useLanding(nav)
  useChatLanding(nav, entry, target, resolved, pending)
  const canOpenSettings = useCanOpen(nav, 'settings')
  const [fold] = useState<FoldMemory>(() => new Map())
  const [grouping] = useState<GroupingMemory>(() => ({ current: 'topic' }))
  const scroll = useScrollMemory(
    resolved === undefined ? '' : `${target.view}|${checkupKey(resolved)}`,
    target.memoryId !== undefined || target.level !== undefined || target.newItem !== undefined || target.decisionId !== undefined,
  )
  // 顶部「治理策略」的落点。放在 useScrollMemory 后面：这次跳转滚到顶部，不留在还原的位置
  const strategy = useRef<HTMLElement>(null)
  useSectionJump(nav, 'settings', strategy, scroll.ref)
  // 旧目标「全部」带着记忆（改版前的入口）：落到这条记忆自己的范围，查不到的留在「全部」
  const ownScope = resolved?.kind === 'all' && target.view === 'library' && target.memoryId !== undefined
    ? library?.layers.find(l => l.items.some(m => m.id === target.memoryId))?.layer
    : undefined
  useLayoutEffect(() => { if (ownScope !== undefined) nav.update({ scope: ownScope }) })

  if (session.kind === 'none') {
    return (
      <div className="pm-page pm-page--empty">
        <header className="pm-page-head">
          <h1 className="pm-page-title">{t('page.title')}</h1>
          {canOpenSettings ? <Button onClick={() => { nav.openSettings() }}>{t('page.settings')}</Button> : null}
        </header>
        <EmptyState variant="daily" title={t('session.none.title')}>{t('session.none.body')}</EmptyState>
      </div>
    )
  }
  if (resolved === undefined) return <div className="pm-page-frame" aria-busy="true" />
  const scope = resolved
  /** 标「当前对话」的项目：从对话进来、对话在项目里时。 */
  const chatPath = chat?.kind === 'workspace' ? chat.workspacePath : undefined

  const scopes = listScopes(library, deleted, pending, [chatPath, scope.kind === 'workspace' ? scope.workspacePath : undefined].filter(p => p !== undefined), t)
  const isChat = (s: PageScope) => chat?.kind === 'workspace' && samePageScope(s, chat)
  const projectCount = scopes.length - 1
  const project = scope.kind === 'workspace' ? projectOf(scope.workspacePath, t) : undefined
  const now = Date.now()
  const select = (next: PageScope) => { nav.update({ scope: next, memoryId: undefined }) }
  const counts = countTodo(pending, scope)
  const libraryCount = library?.layers.filter(l => isInScope([l.layer], scope)).reduce((n, l) => n + l.items.length, 0)
  const deletedCount = deleted?.items.filter(item => isInScope([scopeOfMemory(item.memory)].filter(s => s !== undefined), scope)).length

  // 「记忆梦境」不带数：梦境交来的稿算在待处理的建议关注里
  const tabLabel = (view: MemoryView): ReactNode => {
    const count = view === 'todo' ? (pending === undefined ? undefined : counts.todo) : view === 'library' ? libraryCount
      : view === 'deleted' ? deletedCount || undefined : undefined
    const isUnread = view === 'todo' && counts.isIncomplete
    return (
      <>
        {t(VIEW_LABEL[view])}
        {isUnread ? <span className="pm-tab-count">{t('count.unread')}</span> : count !== undefined ? <span className="pm-tab-count">{formatNumber(count)}</span> : null}
      </>
    )
  }
  const items = MEMORY_VIEWS.map((view): SegmentedTab<MemoryView> => ({
    value: view, label: tabLabel(view), id: `${tabsId}-${view}`, panelId: `${tabsId}-${view}-panel`,
  })) as [SegmentedTab<MemoryView>, ...SegmentedTab<MemoryView>[]]
  const scopeHealth = scope.kind === 'all' ? undefined : health?.layers.find(l => sameScope(l.layer, scope))
  const isGovernanceEnabled = (checkups ?? health)?.governanceEnabled !== false
  // 「全部」体检实际会查的项目数（有活跃记忆的项目：健康视图的作用域、体检视图里可体检的）；左栏还列只剩最近删除、只有待处理的项目，不算
  const checkupScopes = health?.layers.map(l => l.layer) ?? checkups?.scopes.filter(s => s.isCheckable).map(s => s.scope)
  const checkupProjectCount = checkupScopes?.filter(s => s.kind === 'workspace').length ?? projectCount
  // 标题行右侧的条数：记忆查看的数据还没读到时取健康视图的条数；都没读到不写
  const memoryCount = libraryCount ?? (scope.kind === 'all' ? health?.layers : scopeHealth === undefined ? undefined : [scopeHealth])?.reduce((n, l) => n + l.totalMemories, 0)
  const headCount = memoryCount === undefined
    ? null
    : (
      <span className="pm-head-count">
        {scope.kind === 'all'
          ? t(memoryCount === 1 ? 'checkup.status.all.count.one' : 'checkup.status.all.count', { scopes: allScopesSub(projectCount, t), n: formatNumber(memoryCount) })
          : t(memoryCount === 1 ? 'checkup.status.count.one' : 'checkup.status.count', { n: formatNumber(memoryCount) })}
      </span>
    )
  const overviewPending: OverviewPending = pending !== undefined ? { kind: 'ready', byLevel: counts.byLevel, isIncomplete: counts.isIncomplete }
    : isViewLoading(pendingState) ? { kind: 'loading' } : { kind: 'unread' }

  return (
    <div className="pm-page-frame">
      <div className="pm-page">
        <aside className="pm-rail">
          <h1 className="pm-page-title">{t('page.title')}</h1>
          <ScopeRail
            scopes={[ALL_SCOPE, ...scopes]}
            selected={scope}
            onSelect={select}
            row={(s) => {
              const count = countTodo(pending, s)
              if (s.kind === 'all') return { sub: allScopesSub(projectCount, t), count }
              // 记忆还没读到或读取失败：不写条数，免得写成「0 条」
              const n = library === undefined ? undefined : library.layers.find(l => sameScope(l.layer, s))?.items.length ?? 0
              const countText = n === undefined ? [] : [t(n === 1 ? 'rail.count.one' : 'rail.count', { n: formatNumber(n) })]
              const { sharedBy, updatedAt } = s.kind === 'workspace' ? projectOf(s.workspacePath, t) : {}
              const chatText = isChat(s) ? [t('scope.currentChat')] : []
              // 没有工作区在用、几个工作区共用的，写认出它要用的，不写分数
              const usage = updatedAt !== undefined ? t('rail.updated', { date: formatCalendarDay(updatedAt, now, t) })
                : sharedBy !== undefined ? t('scope.shared', { n: formatNumber(sharedBy.length) }) : undefined
              if (usage !== undefined) return { sub: [...countText, usage, ...chatText].join(' · '), count }
              // 体检在配置文件里关了：只写条数，不打分（和体检页一致）
              const layer = health?.layers.find(l => sameScope(l.layer, s))
              const score = isGovernanceEnabled ? scoreOf(layer, checkups?.scopes.find(e => sameScope(e.scope, s))) : undefined
              const parts = [...countText]
              if (score === 'secret') parts.push(t('rail.unscored'))
              else if (score !== undefined) parts.push(t('health.score', { score: formatNumber(score) }))
              // 上次体检的内容检查没覆盖全：写还有几条没查
              const partial = isGovernanceEnabled && layer !== undefined && layer.lastCheckupAt !== null ? partialOf([layer]) : undefined
              if (partial !== undefined && partial.scopes > 0) parts.push(partial.unchecked > 0 ? t('rail.unchecked', { n: formatNumber(partial.unchecked) }) : t('rail.partial'))
              return { sub: [...parts, ...chatText].join(' · '), count }
            }}
          />
          {canOpenSettings
            ? (
              <div className="pm-rail-foot">
                <button type="button" className="pm-rail-settings" onClick={() => { nav.openSettings() }}>
                  {t('rail.settings')}
                  <Icon name="chevronRight" />
                </button>
              </div>
            )
            : null}
        </aside>
        <main ref={scroll.ref} className="pm-main" onScroll={scroll.onScroll}>
          <NarrowScope
            scopes={[ALL_SCOPE, ...scopes]}
            selected={scope}
            onSelect={select}
            others={scope.kind === 'all' ? undefined : countTodo(pending, scope, true)}
            onSettings={canOpenSettings ? () => { nav.openSettings() } : undefined}
          />
          <header className="pm-head">
            <div className="pm-head-main">
              <h2 className="pm-head-title">{project === undefined ? scopeLabel(scope, t) : <ProjectTitle {...project} />}</h2>
              {project?.isUnlinked ? <Chip variant="neutral">{t('scope.unlinked')}</Chip> : null}
              {project?.sharedBy !== undefined ? <Chip variant="neutral">{t('scope.shared', { n: formatNumber(project.sharedBy.length) })}</Chip> : null}
              {isChat(scope) ? <Chip variant="neutral">{t('scope.currentChat')}</Chip> : null}
              {scope.kind === 'global' ? <span className="pm-head-path">{t('scope.global.sub')}</span> : null}
            </div>
            {unlinked === undefined ? headCount : <LinkWorkspace key={unlinked.projectKey} project={unlinked} session={session}>{headCount}</LinkWorkspace>}
            {project?.updatedAt !== undefined
              ? <p className="pm-head-note">{t('scope.unlinked.from', { folder: shortFolder(project.folder), date: formatCalendarDay(project.updatedAt, now, t) })}</p>
              : null}
            {project?.sharedBy !== undefined
              ? <p className="pm-head-note">{t('scope.shared.by', { names: project.sharedBy.map((name, i) => t(i === 0 ? 'scope.shared.name' : 'scope.shared.name.next', { name })).join('') })}</p>
              : null}
          </header>
          {isGovernanceEnabled ? (
            <ScopeOverview
              scope={scope}
              nav={nav}
              session={session}
              health={health}
              checkups={checkups}
              pending={overviewPending}
              isLoading={{ health: isViewLoading(healthState), checkups: isViewLoading(checkupsState) }}
              strategyRef={strategy}
            />
          ) : null}
          <SegmentedTabs label={t('tabs.label')} items={items} value={target.view} onChange={(view) => { nav.update({ view, memoryId: undefined }) }} />
          <div role="tabpanel" id={`${tabsId}-${target.view}-panel`} aria-labelledby={`${tabsId}-${target.view}`} className="pm-page-panel">
            {target.view === 'todo'
              // 按范围给 key：换范围就收起上一个范围刚处理的结果卡和说明
              ? <PendingTab key={checkupKey(scope)} nav={nav} session={session} scope={scope} seen={seen} workspacePath={scope.kind === 'workspace' ? scope.workspacePath : undefined} />
              : target.view === 'checkup'
                // 按范围给 key：换范围就收起展开的档、刚处理的结果卡和菜单
                ? (
                  <CheckupPage
                    key={checkupKey(scope)}
                    scope={scope}
                    nav={nav}
                    session={session}
                    runs={runs}
                    seen={seen}
                    healthState={healthState}
                    checkupsState={checkupsState}
                    pendingState={pendingState}
                    isGovernanceEnabled={isGovernanceEnabled}
                    checkupProjectCount={checkupProjectCount}
                  />
                )
              // 换范围同样重挂：搜索、刚删的结果行、直达高亮不跟过来；折叠状态在 fold 里、分组方式在 grouping 里，还在
              : ownScope !== undefined
                ? null
                : target.view === 'library'
                  ? <LibraryTab key={checkupKey(scope)} nav={nav} scope={scope} session={session} fold={fold} grouping={grouping} runs={runs} />
                  : target.view === 'deleted'
                    ? <DeletedTab key={checkupKey(scope)} nav={nav} scope={scope} session={session} fold={fold} isGovernanceEnabled={isGovernanceEnabled} />
                    : <DreamsTab key={checkupKey(scope)} nav={nav} scope={scope} session={session} checkupsState={checkupsState} pendingState={pendingState} isGovernanceEnabled={isGovernanceEnabled} report={dreamsReport} runNow={dreamsRunNow} seen={seen} />}
          </div>
        </main>
      </div>
    </div>
  )
}

/**
 * 落点：挂载时取走入口标记，入口写过目标就照目标走；没有（点左栏图标、宿主恢复上次的面板）就落在「全部」的处理视图。
 * 页面开着时入口写的目标当场生效，标记随即作废，免得下次从图标进来被误当成入口。返回入口写的那个目标（处理完由调用方清掉）。
 */
function useLanding(nav: NavStore): MutableRefObject<NavTarget | undefined> {
  const entry = useRef<NavTarget | undefined>(undefined)
  const [fromEntry] = useState(() => {
    const was = nav.takeEntry()
    if (was) entry.current = nav.get()
    return was
  })
  useLayoutEffect(() => {
    const drain = nav.subscribe(() => { if (nav.takeEntry()) entry.current = nav.get() })
    if (!fromEntry) nav.navigate({ view: 'todo' })
    return drain
  }, [nav])
  return entry
}

/**
 * 主区的滚动位置按「视图|范围」记：换过去时还原那里上次离开时的位置，没去过的从顶部开始（下钻后点左栏「全部」回到原处）。
 * 带着记忆、组或「新」过来的不还原，滚动交给目标。离开时的位置在滚动时随手记下：换过去之后内容变短、浏览器收紧的那一下不算。
 */
function useScrollMemory(key: string, isJump: boolean): { ref: RefObject<HTMLElement>; onScroll: () => void } {
  const ref = useRef<HTMLElement>(null)
  const saved = useRef(new Map<string, number>())
  const current = useRef(key)
  current.current = key
  useLayoutEffect(() => {
    if (ref.current !== null && !isJump) ref.current.scrollTop = saved.current.get(key) ?? 0
  }, [key])
  return { ref, onScroll: () => { if (ref.current !== null) saved.current.set(current.current, ref.current.scrollTop) } }
}

/**
 * 从对话进来、只说「去处理」（没带组、记忆和要定位的卡）：等范围和待处理视图都到了看一次，范围里既没有待处理也没有建议关注就改落记忆查看。
 * 只看入口写的那一次，之后用户自己切回处理视图不再改。
 */
function useChatLanding(
  nav: NavStore,
  entry: MutableRefObject<NavTarget | undefined>,
  target: NavTarget,
  scope: PageScope | undefined,
  pending: PendingView | undefined,
): void {
  useEffect(() => {
    if (entry.current === undefined) return
    if (entry.current !== target || target.fromChat !== true || target.view !== 'todo' || target.level !== undefined || target.memoryId !== undefined || target.decisionId !== undefined) {
      entry.current = undefined
      return
    }
    if (scope === undefined || pending === undefined) return
    entry.current = undefined
    const count = countTodo(pending, scope)
    // 账本没读全时 0 条不等于没有要处理的，留在处理视图
    if (count.todo === 0 && count.advice === 0 && !count.isIncomplete) nav.update({ view: 'library' })
  })
}

/**
 * 窄屏（容器 720px 以下）顶部：「范围」下拉加「设置」；别的范围还有待处理时下面一行「其他范围还有 N 件待处理 ›」，点了回到「全部」。
 * 宽屏时由样式藏起来。
 */
function NarrowScope({ scopes, selected, onSelect, others, onSettings }: {
  scopes: readonly PageScope[]
  selected: PageScope
  onSelect: (scope: PageScope) => void
  /** 不在当前范围里的件数；当前是「全部」时不给。 */
  others: TodoCount | undefined
  onSettings: (() => void) | undefined
}) {
  const t = useT()
  const onChange = (event: ChangeEvent<HTMLSelectElement>) => {
    const next = scopes.find(s => checkupKey(s) === event.target.value)
    if (next !== undefined && !samePageScope(next, selected)) onSelect(next)
  }
  return (
    <div className="pm-narrow">
      <div className="pm-narrow-bar">
        <label className="pm-narrow-scope">
          {t('rail.label')}
          <select value={checkupKey(scopes.find(s => samePageScope(s, selected)) ?? selected)} onChange={onChange}>
            {scopes.map(s => <option key={checkupKey(s)} value={checkupKey(s)}>{scopeLabel(s, t)}</option>)}
          </select>
        </label>
        {onSettings !== undefined ? <Button variant="ghost" onClick={onSettings}>{t('page.settings')}</Button> : null}
      </div>
      {others !== undefined && (others.todo > 0 || others.isIncomplete)
        ? (
          <button type="button" className="pm-narrow-others" onClick={() => { onSelect(ALL_SCOPE) }}>
            {others.todo > 0 ? <StatusMarker kind={others.hasSecret ? 'secret' : 'pending'} /> : null}
            {others.isIncomplete ? t('narrow.others.incomplete') : t('narrow.others', { n: formatNumber(others.todo) })}
          </button>
        )
        : null}
    </div>
  )
}

/**
 * 左栏范围列表：每行名称、副行（条数 · 分数）、右侧待处理标记加件数（密钥红三角，其余琥珀圆点；读屏念件数）。
 * 没有工作区在用的项目排在最后，前面一行小标题「未关联」。上下键在范围间移动并选中，只有选中行在 Tab 序列里。
 */
function ScopeRail({ scopes, selected, onSelect, row }: {
  scopes: readonly PageScope[]
  selected: PageScope
  onSelect: (scope: PageScope) => void
  row: (scope: PageScope) => { sub: string; count: TodoCount }
}) {
  const t = useT()
  const list = useRef<HTMLUListElement>(null)
  const firstUnlinked = scopes.findIndex(s => s.kind === 'workspace' && projectOf(s.workspacePath, t).isUnlinked)
  const index = Math.max(0, scopes.findIndex(s => samePageScope(s, selected)))
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    const next = Math.min(scopes.length - 1, Math.max(0, index + step))
    list.current?.querySelectorAll<HTMLButtonElement>('.pm-rail-scope').item(next).focus()
    if (next !== index) onSelect(scopes[next]!)
  }
  return (
    <nav aria-label={t('rail.label')} className="pm-rail-nav">
      <ul ref={list} className="pm-rail-list">
        {scopes.map((scope, i) => {
          const isSelected = i === index
          const { sub, count } = row(scope)
          return (
            <li key={checkupKey(scope)} className={scope.kind === 'all' ? 'pm-rail-item pm-rail-item--all' : 'pm-rail-item'}>
              {i === firstUnlinked ? <p className="pm-rail-group">{t('scope.unlinked')}</p> : null}
              <button
                type="button"
                className="pm-rail-scope"
                aria-current={isSelected ? 'true' : undefined}
                tabIndex={isSelected ? 0 : -1}
                onClick={() => { if (!isSelected) onSelect(scope) }}
                onKeyDown={onKeyDown}
              >
                <span className="pm-rail-name" title={scopeLabel(scope, t)}>{scope.kind === 'workspace' ? <ProjectTitle {...projectOf(scope.workspacePath, t)} /> : scopeLabel(scope, t)}</span>
                <span className="pm-rail-sub">{sub}</span>
                {count.isIncomplete
                  ? (
                    // 账本没读全：不写件数；圆点按读到的条目定
                    <span className="pm-rail-badge pm-rail-badge--unread">
                      {count.todo > 0 ? <StatusMarker kind={count.hasSecret ? 'secret' : 'pending'} /> : null}
                      <span aria-hidden="true">{t('count.unread')}</span>
                      <span className="pm-sr-only">{t('rail.badge.incomplete')}</span>
                    </span>
                  )
                  : count.todo > 0
                  ? (
                    <span className="pm-rail-badge">
                      <StatusMarker kind={count.hasSecret ? 'secret' : 'pending'} />
                      <span aria-hidden="true">{formatNumber(count.todo)}</span>
                      <span className="pm-sr-only">{t(count.hasSecret ? 'rail.badge.secret' : 'rail.badge', { n: formatNumber(count.todo) })}</span>
                    </span>
                  )
                  : null}
              </button>
            </li>
          )
        })}
      </ul>
    </nav>
  )
}

export const memoryPageCss = `
/* 宿主中栏是纵向 flex：根要占满中栏、允许压缩，页面里的滚动区才有固定高度可滚。 */
.pm-root--page { flex: 1 1 0; height: 100%; min-height: 0; }
/* 顶部留白都加上宿主窗口顶带的下沉量（对齐宿主入口页；普通浏览器里为 0），侧栏收起时内容不压在红绿灯和侧栏开关下。 */
.pm-page-frame { height: 100%; min-height: 0; container: pm-page / inline-size; background: var(--pm-bg); }
.pm-page { height: 100%; min-height: 0; display: grid; grid-template-columns: 240px minmax(0, 1fr); background: var(--pm-bg); }
.pm-page--empty { display: flex; flex-direction: column; gap: 16px; padding: calc(20px + var(--dsh-frame-top-clearance, 0px)) 32px 48px; overflow: auto; scrollbar-gutter: stable; }
.pm-page-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.pm-page-title { margin: 0; font-size: 20px; font-weight: 600; line-height: 28px; color: var(--pm-text); }
.pm-rail {
  min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: calc(20px + var(--dsh-frame-top-clearance, 0px)) 12px 12px;
  border-right: .5px solid var(--pm-line);
}
.pm-rail > .pm-page-title { padding: 0 10px; }
.pm-rail-nav { flex: 1; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
.pm-rail-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 2px; }
.pm-rail-item--all { padding-bottom: 6px; margin-bottom: 4px; border-bottom: .5px solid var(--pm-line); }
.pm-rail-scope {
  width: 100%; display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 8px; align-items: center;
  padding: 7px 10px; border: 0; border-radius: 10px; background: transparent; font: inherit; text-align: left; color: var(--pm-text); cursor: pointer;
}
.pm-rail-scope:hover { background: var(--pm-hover); }
.pm-rail-scope[aria-current='true'] { background: var(--pm-pressed); }
.pm-rail-name { grid-column: 1; font-size: 14px; line-height: 1.5; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-rail-scope[aria-current='true'] .pm-rail-name { font-weight: 600; }
.pm-rail-name .pm-project { display: flex; }
.pm-rail-group { margin: 10px 0 2px; padding: 10px 10px 0; border-top: .5px solid var(--pm-line); font-size: 12px; font-weight: 600; line-height: 1.5; color: var(--pm-text-2); }
.pm-rail-sub { grid-column: 1; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-rail-badge { grid-column: 2; grid-row: 1 / span 2; display: inline-flex; align-items: center; gap: 4px; font-size: 12px; font-weight: 600; }
/* 件数读不到：普通次文字 */
.pm-rail-badge--unread { font-weight: 400; color: var(--pm-text-2); }
.pm-rail-foot { padding-top: 8px; border-top: .5px solid var(--pm-line); }
.pm-rail-settings {
  width: 100%; display: flex; align-items: center; justify-content: space-between; padding: 7px 10px; border: 0; border-radius: 10px;
  background: transparent; font: inherit; font-size: 13px; color: var(--pm-text-2); cursor: pointer;
}
.pm-rail-settings:hover { background: var(--pm-hover); color: var(--pm-text); }
/* 主区单独作容器（pm-main）：主区里按可用宽度排版的规则查它，宽度不含左栏。 */
.pm-main {
  min-height: 0; overflow: auto; scrollbar-gutter: stable; container: pm-main / inline-size;
  display: flex; flex-direction: column; gap: 16px; padding: calc(20px + var(--dsh-frame-top-clearance, 0px)) 32px 48px;
}
.pm-main > * { max-width: 840px; }
.pm-narrow { display: none; flex-direction: column; gap: 8px; }
.pm-narrow-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.pm-narrow-scope {
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 4px 0 12px; border-radius: 10px;
  background: var(--pm-bg-block); font-size: 13px; font-weight: 600; color: var(--pm-text-2);
}
.pm-narrow-scope select {
  max-width: 220px; height: 100%; border: 0; outline: none; background: transparent; font: inherit; font-weight: 600; color: var(--pm-text); cursor: pointer;
}
.pm-narrow-scope:focus-within { outline: var(--dsw-focus-ring-width, 2px) solid var(--pm-focus); outline-offset: 0; }
.pm-narrow-others {
  align-self: flex-start; display: inline-flex; align-items: center; gap: 6px; padding: 0; border: 0; background: transparent;
  font: inherit; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); cursor: pointer;
}
.pm-narrow-others:hover { color: var(--pm-text); }
@container pm-page (max-width: 720px) {
  .pm-page { grid-template-columns: minmax(0, 1fr); }
  .pm-rail { display: none; }
  .pm-narrow { display: flex; }
  .pm-main { padding: calc(16px + var(--dsh-frame-top-clearance, 0px)) 16px 40px; }
}
.pm-head { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px 12px; }
.pm-head-main { flex: 1 1 200px; min-width: 0; display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 8px; }
.pm-head-title { min-width: 0; overflow-wrap: anywhere; margin: 0; font-size: 20px; font-weight: 600; line-height: 28px; color: var(--pm-text); }
/* 标题完整显示，放不下折行，上级目录跟着折到下一行 */
.pm-head-title .pm-project { flex-wrap: wrap; }
.pm-head-title .pm-project-name { white-space: normal; }
/* 标题行下面一行：以前在哪、哪几个工作区共用 */
.pm-head-note { flex: 1 0 100%; margin: -4px 0 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow-wrap: anywhere; }
.pm-head-path { min-width: 0; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
/* 标题行右侧的记忆条数：放不下时折到下一行靠右 */
.pm-head-count { margin-left: auto; font-size: 12px; line-height: 1.5; color: var(--pm-text-2); }
/* 视图切换五格：宽时等分，格里的名称和计数放不下就折行 */
.pm-main > .pm-tabs .pm-tab { min-width: 0; height: auto; min-height: 34px; padding: 7px 12px; flex-wrap: wrap; white-space: normal; text-align: center; }
.pm-tab-count { font-weight: 400; color: var(--pm-text-2); }
/* 主区 640 以下五格等分放不下：改成横向滚动，每格按字宽、不折行；滑块按等分宽度算位置，这时藏起来，选中格自己画底。
   主区是内滚的竖排 flex，带了横向滚动的页签条不能被压扁 */
@container pm-main (max-width: 640px) {
  .pm-main > .pm-tabs { display: flex; flex-shrink: 0; overflow-x: auto; scrollbar-width: none; }
  .pm-main > .pm-tabs .pm-tab { flex: none; padding: 7px 14px; white-space: nowrap; }
  .pm-main > .pm-tabs .pm-tabs-indicator { display: none; }
  .pm-main > .pm-tabs .pm-tab[aria-selected='true'] { background: var(--pm-bg-raised); box-shadow: inset 0 0 0 .5px var(--pm-line-card); }
}
.pm-page-panel { min-height: 0; }
`
