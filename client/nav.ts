/**
 * 导航 store：宿主 `layout.selectPanel` 只收面板 id、不带参数，所以入口先把目标（视图 / 作用域 / 记忆 id）
 * 写进这里，再切面板；记忆页从这里读当前视图与作用域，页内切换也写回这里。
 * 另管两个依赖宿主可选服务的出口（插件页、右侧栏记忆 tab）：服务在才能用，不能用的入口不画。
 */
import { useLayoutEffect, useRef, useSyncExternalStore, type RefObject } from 'react'
import { sameScope, type PendingLevel, type RecentAction, type Scope, type ScopeOrAll } from '../src/gui/contract.ts'
import { formatNumber, type Translate } from './i18n.tsx'
import { compareProjects, projectLabel } from './project-name.tsx'

/** 左栏记忆页与左栏图标共用的 id（`main` 插槽的 key = `sidebar.panellist` 的 id）。 */
export const PANEL_ID = 'plastic-memory'

/** 右侧栏记忆 tab 的实现身份（宿主要求全局唯一，取包名），也是正文与标题插槽的 key。 */
export const SIDEBAR_TAB_ID = 'dsh-plastic-memory'
/** 右侧栏记忆 tab 的类型名（`openTab` 认它）。 */
export const SIDEBAR_TAB_KIND = 'plastic-memory'

/** 记忆页的五个视图，按显示顺序：待处理、记忆体检、记忆梦境、记忆查看、最近删除。标识本身不随显示名变。 */
export const MEMORY_VIEWS = ['todo', 'checkup', 'dreams', 'library', 'deleted'] as const
export type MemoryView = (typeof MEMORY_VIEWS)[number]

/** 记忆页左栏选中的范围：全部，或一个作用域（全局、某个项目）。即契约里的范围（ScopeOrAll）。 */
export type PageScope = ScopeOrAll
export const ALL_SCOPE: PageScope = { kind: 'all' }

export function samePageScope(a: PageScope, b: PageScope): boolean {
  if (a.kind === 'all' || b.kind === 'all') return a.kind === b.kind
  return sameScope(a, b)
}

/** 属于这些作用域的条目在不在这个范围里：「全部」包含一切。 */
export function isInScope(scopes: readonly Scope[], scope: PageScope): boolean {
  return scope.kind === 'all' || scopes.some(s => sameScope(s, scope))
}

/** 作用域的显示顺序：全局在前，项目按 compareProjects。左栏和「全部」里的分段都按它。 */
export function compareScopes(a: Scope, b: Scope, t: Translate): number {
  if (a.kind === 'global' || b.kind === 'global') return a.kind === b.kind ? 0 : a.kind === 'global' ? -1 : 1
  return compareProjects(a.workspacePath, b.workspacePath, t)
}

/** 范围的显示名：「全部」、「全局」，项目按 projectLabel。左栏、标题行、体检页、范围标签都用它。 */
export function scopeLabel(scope: PageScope, t: Translate): string {
  return scope.kind === 'all' ? t('scope.all') : scope.kind === 'global' ? t('scope.global') : projectLabel(scope.workspacePath, t)
}

/** 「全部」包含什么：「3 个项目和全局」；一个项目都没有时写「只有全局」，不写「0 个项目」。 */
export function allScopesSub(projects: number, t: Translate): string {
  if (projects === 0) return t('scope.all.sub.none')
  return t(projects === 1 ? 'scope.all.sub.one' : 'scope.all.sub', { n: formatNumber(projects) })
}

export interface NavTarget {
  view: MemoryView
  /** 缺省：从对话进来时是那个对话的项目（对话不在项目里时是全局），否则是「全部」。 */
  scope?: PageScope
  /** 要滚入视野并高亮的记忆。 */
  memoryId?: string
  /**
   * 处理视图要定位的组：焦点落在组标题上，组不在了落在处理视图顶部。
   * 只对写它的那次导航有效：update 没给出它就清掉，免得切走再切回来又被拉过去。
   */
  level?: PendingLevel
  /**
   * 处理视图要跳到的第一条带「新」的条目（体检页概览卡的链接）：todo = 严重或需处理里的，advice = 建议关注里的，any = 不限。
   * 滚到视野中间、闪一次并接住焦点；没有带「新」的落在处理视图顶部。和 level 一样只对写它的那次导航有效。
   */
  newItem?: NewItemJump
  /**
   * 记忆查看直接打开 memoryId 那一条的详情（关联图上点了别的作用域的邻居，左栏切过去接着看它）。和 level 一样只对写它的那次导航有效。
   */
  detail?: true
  /**
   * 和 detail 一起给：打开的详情在「最近的处理」里先显示这一行结果（撤销提升、移到项目后换到搬回的位置打开）。
   * 和 level 一样只对写它的那次导航有效，之后再打开这一条不再出现。
   */
  recentResult?: RecentResult
  /**
   * 处理视图要定位的那一张卡（按账本条目认）：滚入视野、闪一次；同时给了 memoryId、level、newItem 时只认它。
   * 卡还没在视图里就等它到，一直不来就停在处理视图顶部。和 level 一样只对写它的那次导航有效。
   */
  decisionId?: string
  /**
   * 页内要滚到的那一块，焦点落在它的标题上：runs 是记忆梦境页的运行记录，settings 是顶部「治理策略」里的自动体检频率按钮（设置页「自动体检」的链接），
   * 开了记忆梦境的范围没有这个按钮，落在「治理策略」小标题上。
   * 只对写它的那次导航有效。
   */
  section?: 'runs' | 'settings'
  /** 和 section: 'runs' 一起给：运行记录里要展开并滚到的那一次（运行报告的 entryId），焦点落在它的标题行上。只对写它的那次导航有效。 */
  runId?: string
  /**
   * 从对话（右侧栏、对话卡、输入框「记忆」按钮）进来。那个对话就是当前选中的会话：它的项目在标题行和左栏标「当前对话」，
   * 没有记忆也列进左栏。
   */
  fromChat?: true
}

export type NewItemJump = 'todo' | 'advice' | 'any'

/** 「最近的处理」里那一行，和撤销后的结果句。 */
export interface RecentResult { row: RecentAction; text: string }

/** 改版前指向四个 tab 的导航目标，照常可用（见 toNavTarget）。缺省作用域按「全部」。 */
export const LEGACY_TABS = ['pending', 'health', 'library', 'deleted'] as const
export interface LegacyNavTarget {
  tab: (typeof LEGACY_TABS)[number]
  scope?: Scope
  memoryId?: string
  level?: PendingLevel
}

const LEGACY_VIEW = { pending: 'todo', health: 'checkup', library: 'library', deleted: 'deleted' } as const satisfies Record<LegacyNavTarget['tab'], MemoryView>

/** 旧目标映射：待处理 → 处理（带组的照旧定位到组标题），健康 → 记忆体检，全部记忆 → 记忆查看，最近删除 → 最近删除。新目标原样返回。 */
export function toNavTarget(target: NavTarget | LegacyNavTarget): NavTarget {
  if (!('tab' in target)) return target
  const { tab, ...rest } = target
  return { view: LEGACY_VIEW[tab], ...rest }
}

/**
 * 依赖宿主可选服务的出口：插件页里本插件的配置（pluginNavigation）、当前会话右侧栏的记忆 tab（sidebarRightTabs + sidebarRight）、
 * 打开一场会话和先取消归档再打开（uiWorkspace，都按会话 id；没恢复成时 reject）。
 */
interface HostExits {
  settings: () => void
  sidebarTab: () => void
  session: (sessionId: string) => void
  archivedSession: (sessionId: string) => Promise<void>
}
export type HostExit = keyof HostExits

/** 插件设置页里能直达的项：checkupTokenCap 是「怎么管」体检小节的单次体检 token 上限。 */
export type SettingsFocus = 'checkupTokenCap'

export interface NavStore {
  get(): NavTarget
  subscribe(fn: () => void): () => void
  /** 整体替换目标。 */
  navigate(target: NavTarget): void
  /** 入口用：整体替换目标（旧目标先映射），并记下「这次打开来自入口」（openMemoryPage 先调它再切面板）。 */
  enter(target: NavTarget | LegacyNavTarget): void
  /**
   * 取走入口标记（取完即清）。记忆页挂载时据此判断：入口写过目标就照目标走，
   * 没有（点左栏图标、宿主恢复上次的面板）就按默认落点。
   */
  takeEntry(): boolean
  /** 页内用：只改给出的字段；组定位（level）、跳到「新」（newItem）、直接打开详情（detail）连同它的结果行（recentResult）、定位那一张卡（decisionId）、梦境页的那一块（section）和那一次运行（runId）不沿用。 */
  update(patch: Partial<NavTarget>): void
  /**
   * 跳到宿主插件页里本插件的配置（记忆页的「设置」）；出口不可用时什么都不做。
   * 给了 focus 时先记下，设置页挂上（或已挂着时收到通知）后取走、翻到那一项：宿主打开插件页只认包名，带不了别的。
   */
  openSettings(focus?: SettingsFocus): void
  /** 设置页用：取走 openSettings 记下的那一项（取完即清）；没有为 undefined。 */
  takeSettingsFocus(): SettingsFocus | undefined
  /** 打开当前会话右侧栏的记忆 tab；出口不可用时什么都不做。 */
  openSidebarTab(): void
  /** 出口现在能不能用（对应的宿主服务在不在）。 */
  canOpen(exit: HostExit): boolean
  /** 出口的打开函数；用不了时为 undefined。 */
  exit<E extends HostExit>(exit: E): HostExits[E] | undefined
  /** apply 用：服务就位时给出打开函数，离开时给 undefined；通知订阅者。 */
  provide<E extends HostExit>(exit: E, open: HostExits[E] | undefined): void
}

export function createNavStore(
  initial: NavTarget = { view: 'todo' },
  opts: { openSettings?: () => void; openSidebarTab?: () => void } = {},
): NavStore {
  let target = initial
  let entered = false
  let settingsFocus: SettingsFocus | undefined
  const exits: { [E in HostExit]?: HostExits[E] | undefined } = { settings: opts.openSettings, sidebarTab: opts.openSidebarTab }
  const listeners = new Set<() => void>()
  const notify = () => { for (const fn of listeners) fn() }
  const set = (next: NavTarget) => { target = next; notify() }
  return {
    get: () => target,
    subscribe(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    navigate: set,
    enter(next) { entered = true; set(toNavTarget(next)) },
    takeEntry() { const was = entered; entered = false; return was },
    update(patch) {
      const { level: _level, newItem: _newItem, detail: _detail, recentResult: _recentResult, decisionId: _decisionId, section: _section, runId: _runId, ...rest } = target
      set({ ...rest, ...patch })
    },
    openSettings(focus) {
      const open = exits.settings
      if (open === undefined) return
      // 不带要跳的项也覆盖一次，免得上一次没被取走的记号把这次带偏
      settingsFocus = focus
      if (focus !== undefined) notify()
      open()
    },
    takeSettingsFocus() { const focus = settingsFocus; settingsFocus = undefined; return focus },
    openSidebarTab: () => { exits.sidebarTab?.() },
    canOpen: exit => exits[exit] !== undefined,
    exit: exit => exits[exit],
    provide(exit, open) { (exits as Partial<Record<HostExit, unknown>>)[exit] = open; notify() },
  }
}

export function useNavTarget(nav: NavStore): NavTarget {
  return useSyncExternalStore(nav.subscribe, nav.get)
}

/**
 * 导航带这一块的 section 时（每次导航一次）：滚到这一块，焦点落在 landing 上；还没有落点（视图在读）就等到有了再跳。
 * 这一块在页面最上面的给 scroller，滚到它的顶部，不把上面的标题行滚出去。
 */
export function useSectionJump(nav: NavStore, section: NonNullable<NavTarget['section']>, landing: RefObject<HTMLElement | null>, scroller?: RefObject<HTMLElement | null>) {
  const target = useNavTarget(nav)
  const handled = useRef<NavTarget | undefined>(undefined)
  useLayoutEffect(() => {
    if (target.section !== section || handled.current === target || landing.current === null) return
    handled.current = target
    if (scroller?.current != null) scroller.current.scrollTop = 0
    else landing.current.scrollIntoView?.({ block: 'start' })
    landing.current.focus({ preventScroll: true })
  })
}

/** hook：出口的打开函数，用不了时为 undefined；服务来去时重渲染。 */
export function useExit<E extends HostExit>(nav: NavStore, exit: E): HostExits[E] | undefined {
  return useSyncExternalStore(nav.subscribe, () => nav.exit(exit))
}

/** hook：出口能不能用；服务来去时重渲染。 */
export function useCanOpen(nav: NavStore, exit: HostExit): boolean {
  return useSyncExternalStore(nav.subscribe, () => nav.canOpen(exit))
}
