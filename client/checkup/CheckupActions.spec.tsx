import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION,
  type AutoCheckupFrequency, type CheckupView, type HealthView, type LibraryView, type MemoryCommand, type MemoryCommandResult, type PendingView, type Scope,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { openMemoryPage } from '../hosts/dsh/nav.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createNavStore } from '../nav.ts'
import { slotCss } from '../styles.ts'
import { actionsOf, deferred, gatewayWithViews, memory, NOW, renderInShell } from '../test-utils.tsx'
import { checkupScope, checkupView, healthLayer, healthView, libraryView, pendingView } from '../test-views.ts'
import { PanelShell } from '../ui/PanelShell.tsx'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
const ZETA: Scope = { kind: 'workspace', workspacePath: '/w/zeta' }

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const a2 = memory({ id: 'a2', name: 'a2' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })
const z1 = memory({ id: 'z1', name: 'z1', workspacePath: '/w/zeta' })

const conflictItems: PendingView['items'] = [
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: '全局和 app 说法相反', left: g1, right: a1 },
]
const pending: PendingView = pendingView({ dot: 'amber', items: conflictItems })
const library: LibraryView = libraryView({
  memoryRoot: '/h/memories',
  layers: [{ layer: GLOBAL, items: [g1] }, { layer: APP, items: [a1, a2] }, { layer: BLOG, items: [b1] }, { layer: ZETA, items: [z1] }],
})

function healthScope(scope: Scope): HealthView['layers'][number] {
  return healthLayer({ layer: scope, totalMemories: 1, score: 90, lastCheckupAt: NOW - 86_400_000 })
}
const health = (governanceEnabled = true): HealthView => healthView({ governanceEnabled, layers: [healthScope(GLOBAL), healthScope(APP), healthScope(BLOG), healthScope(ZETA)] })

/** 体检视图夹具：own 是单独设置了的范围（键：global 或项目路径）；zeta 不在视图里，当作刚加的新项目。 */
function checkups({ all = 'manual', own = {}, inProgress = [], governanceEnabled = true, model = null }: {
  all?: AutoCheckupFrequency
  model?: CheckupView['model']
  own?: Record<string, AutoCheckupFrequency>
  inProgress?: readonly string[]
  governanceEnabled?: boolean
} = {}): CheckupView {
  const scope = (s: Scope): CheckupView['scopes'][number] => {
    const key = s.kind === 'global' ? 'global' : s.workspacePath
    const isOwn = own[key] !== undefined
    return checkupScope({
      checkupDuty: 'full', scope: s, frequency: own[key] ?? all, isOwn, lastCheckupAt: NOW - 86_400_000,
      isInProgress: inProgress.includes(key),
    })
  }
  return checkupView({ governanceEnabled, defaultFrequency: all, model, scopes: [scope(GLOBAL), scope(APP), scope(BLOG)] })
}

const views = { pending, library, health: health(), checkups: checkups() }

function open(scope: Scope | { kind: 'all' } = { kind: 'all' }, init: FakeGatewayInit = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', views, ...init, ...(init.views ? { views: { ...views, ...init.views } } : {}) })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

const rail = () => within(screen.getByRole('navigation', { name: '范围' }))
const pick = (name: string) => { fireEvent.click(rail().getByRole('button', { name: new RegExp(`^${name}`) })) }
/** 体检页（「立即体检」「⋯」在概览卡右上）。 */
const controls = () => document.querySelector<HTMLElement>('.pm-subpage')!
/** 顶部概况（自动体检的频率按钮在「治理策略」一格里）。 */
const overview = () => document.querySelector<HTMLElement>('.pm-overview')!
const runButton = () => within(controls()).getByRole('button', { name: /立即体检|体检中…|记忆梦境运行中…/ })
const autoButton = () => within(overview()).getByRole('button', { name: /(的自动体检|自动体检的默认频率)：/ })
const menu = () => screen.getByRole('menu')
const option = (name: RegExp | string) => within(menu()).getByRole('menuitemradio', { name })
const checkedOption = () => within(menu()).getAllByRole('menuitemradio').filter(el => el.getAttribute('aria-checked') === 'true')
const daysInput = () => within(menu()).getByRole('textbox')
const overrides = () => within(menu()).queryAllByRole('menuitem').map(el => el.closest('li')!.querySelector('.pm-auto-own-label')!.textContent)

describe('立即体检：按范围发出的 scan 目标', () => {
  it('「总览」不带参数；全局只查全局层；项目带它的路径', async () => {
    const { gateway } = open()
    await act(async () => { fireEvent.click(runButton()) })
    pick('全局记忆')
    await act(async () => { fireEvent.click(runButton()) })
    pick('app')
    await act(async () => { fireEvent.click(runButton()) })
    expect(actionsOf(gateway)).toEqual([
      { cmd: 'scan' },
      { cmd: 'scan', layer: { kind: 'global' } },
      { cmd: 'scan', workspacePath: '/w/app' },
    ])
  })

  it('悬停提示写清会查谁、记忆越多 token 越多；「总览」写逐个查全局记忆和 N 个项目', () => {
    open()
    expect(runButton()).toHaveAttribute('title', '逐个检查全局记忆和 3 个项目的记忆；记忆越多，用的 token 越多')
    pick('全局记忆')
    expect(runButton()).toHaveAttribute('title', '只检查全局记忆；记忆越多，用的 token 越多')
    pick('app')
    expect(runButton()).toHaveAttribute('title', '检查「app」的记忆；记忆越多，用的 token 越多')
  })

  it('「总览」提示里的项目数按会体检的范围算：只剩最近删除的项目列在左栏，不算进去', () => {
    const old = memory({ id: 'o1', name: 'o1', workspacePath: '/w/old' })
    open({ kind: 'all' }, { views: { deleted: { version: GUI_VIEW_VERSION, items: [{ memory: old, deletedAt: NOW - 1000, purgeAt: NOW + 86_400_000 }] } } })
    expect(document.querySelector('.pm-head')).toHaveTextContent('4 个项目和全局')
    expect(runButton()).toHaveAttribute('title', '逐个检查全局记忆和 3 个项目的记忆；记忆越多，用的 token 越多')
  })

  it('健康视图还没到、按体检视图数项目时：记忆删光的项目（不可体检）不算进去', () => {
    const base = checkups()
    const old = { ...base.scopes[1]!, scope: { kind: 'workspace' as const, workspacePath: '/w/old' }, isCheckable: false }
    open({ kind: 'all' }, { views: { health: undefined, checkups: { ...base, scopes: [...base.scopes, old] } } })
    expect(runButton()).toHaveAttribute('title', '逐个检查全局记忆和 2 个项目的记忆；记忆越多，用的 token 越多')
  })
})

describe('立即体检：范围里还没有记忆', () => {
  const NEW: Scope = { kind: 'workspace', workspacePath: '/w/new' }
  const emptyLibrary = (layers: LibraryView['layers']): LibraryView => ({ ...library, layers })
  const note = () => screen.getByRole('dialog')

  it('还没有记忆的项目：不发命令，在按钮处弹出提示；按钮不置灰、悬停提示照旧；Esc 关掉、焦点回按钮', async () => {
    const { gateway } = open(NEW)
    expect(runButton()).not.toHaveAttribute('aria-disabled')
    expect(runButton()).toHaveAttribute('title', '检查「new」的记忆；记忆越多，用的 token 越多')
    await act(async () => { fireEvent.click(runButton()) })
    expect(actionsOf(gateway)).toEqual([])
    expect(note()).toHaveTextContent('这个项目暂时没有记忆，没有可体检的内容。')
    expect(controls()).toContainElement(note())
    expect(note()).toContainElement(document.activeElement as HTMLElement)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(runButton()).toHaveFocus()
    expect(runButton()).toHaveTextContent('立即体检')
  })

  it('点外面关掉；再点按钮收起', () => {
    open(NEW)
    fireEvent.click(runButton())
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.click(runButton())
    expect(note()).toBeInTheDocument()
    fireEvent.click(runButton())
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('只剩一个读不出的文件的项目（体检视图里可体检、记忆查看里一条也没有）：照常发命令，不弹提示，「⋯」照常在', async () => {
    const { gateway } = open(APP, { views: { library: emptyLibrary([{ layer: GLOBAL, items: [g1] }, { layer: APP, items: [] }]) } })
    expect(within(controls()).getByRole('button', { name: '更多体检操作' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(runButton()) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(actionsOf(gateway)).toEqual([{ cmd: 'scan', workspacePath: '/w/app' }])
  })

  it('全局、「总览」按体检的口径总算有记忆：记忆查看里一条也没有也照常发命令；只剩最近删除的项目算没有记忆', async () => {
    const empty = emptyLibrary([{ layer: GLOBAL, items: [] }])
    const { gateway } = open(GLOBAL, { views: { library: empty } })
    await act(async () => { fireEvent.click(runButton()) })
    pick('总览')
    await act(async () => { fireEvent.click(runButton()) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'scan', layer: { kind: 'global' } }, { cmd: 'scan' }])
    cleanup()
    const gone = memory({ id: 'o1', name: 'o1', workspacePath: '/w/gone' })
    open({ kind: 'workspace', workspacePath: '/w/gone' }, { views: { deleted: { version: GUI_VIEW_VERSION, items: [{ memory: gone, deletedAt: NOW - 1000, purgeAt: NOW + 86_400_000 }] } } })
    fireEvent.click(runButton())
    expect(note()).toHaveTextContent('这个项目暂时没有记忆，没有可体检的内容。')
  })

  it('有记忆的范围照常发命令，不弹提示', async () => {
    const { gateway } = open(APP)
    await act(async () => { fireEvent.click(runButton()) })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(actionsOf(gateway)).toEqual([{ cmd: 'scan', workspacePath: '/w/app' }])
  })
})

describe('全部重查', () => {
  /** 概览卡右上的「⋯」。 */
  const moreButton = () => within(controls()).getByRole('button', { name: '更多体检操作' })

  it('「⋯」在「立即体检」右边', () => {
    open(APP)
    const buttons = [...document.querySelectorAll<HTMLElement>('.pm-summary-actions button')].map(b => b.getAttribute('aria-label') ?? b.textContent)
    expect(buttons).toEqual(['立即体检', '更多体检操作'])
  })
  /** 点「⋯」，再选菜单里的「全部重查」，弹层换成确认。 */
  const openRecheck = () => {
    fireEvent.click(moreButton())
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重查' }))
  }

  it('概览卡右上有「⋯」，菜单里是「全部重查」；选了先弹确认，确认后发带 isFullRecheck 的体检，作用于左栏选中的范围', async () => {
    const { gateway } = open(APP)
    fireEvent.click(moreButton())
    expect(screen.getByRole('dialog')).not.toHaveTextContent('全部重查会把没改过的也重新交给模型检查')
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重查' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('全部重查会把没改过的也重新交给模型检查')
    expect(actionsOf(gateway)).toEqual([])
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '全部重查' })) })
    expect(screen.queryByRole('dialog')).toBeNull()
    pick('全局记忆')
    openRecheck()
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重查' })) })
    pick('总览')
    openRecheck()
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重查' })) })
    expect(actionsOf(gateway)).toEqual([
      { cmd: 'scan', workspacePath: '/w/app', isFullRecheck: true },
      { cmd: 'scan', layer: { kind: 'global' }, isFullRecheck: true },
      { cmd: 'scan', isFullRecheck: true },
    ])
  })

  it('取消、Esc 不发命令，焦点回到「⋯」；体检进行中、范围没有记忆时不显示', async () => {
    const run = deferred()
    const { gateway } = open(APP, { respond: () => run.promise })
    openRecheck()
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '取消' }))
    expect(document.activeElement).toBe(moreButton())
    openRecheck()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(moreButton())
    expect(actionsOf(gateway)).toEqual([])
    fireEvent.click(runButton())
    expect(within(controls()).queryByRole('button', { name: '更多体检操作' })).toBeNull()
    cleanup()
    open({ kind: 'workspace', workspacePath: '/w/new' })
    expect(within(controls()).queryByRole('button', { name: '更多体检操作' })).toBeNull()
  })

  it('体检视图还没读到：先不画「⋯」，免得读到空范围时又消失', () => {
    open(APP, { views: { checkups: undefined } })
    expect(within(controls()).queryByRole('button', { name: '更多体检操作' })).toBeNull()
    expect(runButton()).toBeInTheDocument()
  })

  it('确认后焦点落到同一行的体检按钮上（显示「体检中…」），不掉到页面', async () => {
    const run = deferred()
    open(APP, { respond: () => run.promise })
    openRecheck()
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '全部重查' })) })
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveFocus()
  })

  it('英文文案', () => {
    const t = createTranslator(en)
    expect(t('checkup.recheck')).toBe('Recheck all')
    expect(t('checkup.more')).toBe('More checkup actions')
  })
})

describe('立即体检：体检中…', () => {
  it('本窗口发起的：点了就禁用、显示「体检中…」，再点不重发；切去别的范围再回来仍在体检；命令回来后恢复', async () => {
    const run = deferred()
    const { gateway } = open(APP, { respond: () => run.promise })
    fireEvent.click(runButton())
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(runButton())
    expect(actionsOf(gateway)).toHaveLength(1)
    pick('全局记忆')
    expect(runButton()).toHaveTextContent('立即体检')
    pick('总览')
    // 「全部」在任一范围进行中时置灰
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
    expect(runButton()).toHaveAttribute('title', '「app」正在体检，查完再来')
    pick('app')
    expect(runButton()).toHaveTextContent('体检中…')
    await act(async () => { run.resolve({ ok: true, cmd: 'scan' }) })
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).not.toHaveAttribute('aria-disabled')
  })

  it('体检中切到别的视图 tab、别的范围：完成后（含带新增的结果推来）停在用户切到的地方，不被带回发起体检的范围或处理视图', async () => {
    const run = deferred()
    const { nav, gateway } = open(APP, { respond: () => run.promise })
    fireEvent.click(runButton())
    // 同一范围先去别的视图 tab，按钮仍是体检中
    fireEvent.click(screen.getByRole('tab', { name: /^记忆查看/ }))
    expect(screen.getByRole('tab', { name: /^记忆查看/ })).toHaveAttribute('aria-selected', 'true')
    // 体检按钮只在记忆体检页签里：切回来看它仍是体检中
    fireEvent.click(screen.getByRole('tab', { name: /^记忆体检/ }))
    expect(runButton()).toHaveTextContent('体检中…')
    pick('blog')
    fireEvent.click(screen.getByRole('tab', { name: /^最近删除/ }))
    const where = { view: nav.get().view, scope: nav.get().scope }
    expect(where).toEqual({ view: 'deleted', scope: BLOG })

    await act(async () => { run.resolve({ ok: true, cmd: 'scan' }) })
    const added = { checkupId: 'ck-new', by: 'manual' as const, completedAt: NOW, added: { keys: ['k1'], pending: 1, advice: 0 }, notes: [] }
    const done = checkups()
    act(() => { gateway.setView('checkups', { ...done, scopes: done.scopes.map(s => (s.scope.kind === 'workspace' && s.scope.workspacePath === '/w/app' ? { ...s, lastResult: added } : s)) }) })
    expect({ view: nav.get().view, scope: nav.get().scope }).toEqual(where)
    expect(screen.getByRole('tab', { name: /^最近删除/ })).toHaveAttribute('aria-selected', 'true')
    expect(rail().getByRole('button', { name: /^blog/ })).toHaveAttribute('aria-current', 'true')
  })

  it('本窗口发起「总览」：各范围的按钮也显示「体检中…」', () => {
    const run = deferred()
    open({ kind: 'all' }, { respond: () => run.promise })
    fireEvent.click(runButton())
    expect(runButton()).toHaveTextContent('体检中…')
    pick('全局记忆')
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
  })

  it('视图里这个范围正在体检（别的窗口或自动体检）：显示「体检中…」并禁用，别的范围不受影响；「总览」置灰并写谁在体检', () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ inProgress: ['/w/app'] }) } })
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
    expect(runButton()).toHaveAttribute('title', '「app」正在体检，查完再来')
    fireEvent.click(runButton())
    expect(actionsOf(gateway)).toEqual([])
    pick('全局记忆')
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).not.toHaveAttribute('aria-disabled')
    pick('总览')
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
    expect(runButton()).toHaveAttribute('title', '「app」正在体检，查完再来')
    // 体检完、视图重写后恢复
    act(() => { gateway.setView('checkups', checkups()) })
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).toHaveAttribute('title', '逐个检查全局记忆和 3 个项目的记忆；记忆越多，用的 token 越多')
  })

  it('占着范围的是记忆梦境：标题行写记忆梦境运行中，不写体检中；「总览」的提示也说是记忆梦境', () => {
    const view = checkups({ inProgress: ['/w/app'] })
    const dreaming: CheckupView = {
      ...view,
      dreams: { isComplete: true, defaultEnabled: true, defaultSessionReview: false, weekTokens: 0, weekCap: 0 },
      scopes: view.scopes.map(s => (s.scope.kind === 'workspace' && s.scope.workspacePath === '/w/app'
        ? { ...s, dreams: { enabled: true, isOwn: false, run: { state: 'running', at: NOW, entryId: 'pd_live' } } }
        : s)),
    }
    open(APP, { views: { checkups: dreaming } })
    expect(runButton()).toHaveTextContent('记忆梦境运行中…')
    expect(runButton()).not.toHaveTextContent('体检中')
    expect(runButton()).toHaveAttribute('title', '「app」正在运行记忆梦境，做完再来')
    pick('总览')
    expect(runButton()).toHaveTextContent('记忆梦境运行中…')
    expect(runButton()).toHaveAttribute('title', '「app」正在运行记忆梦境，做完再来')
  })

  it('全局正在体检时「总览」的提示写「全局记忆正在体检」', () => {
    open({ kind: 'all' }, { views: { checkups: checkups({ inProgress: ['global'] }) } })
    expect(runButton()).toHaveAttribute('title', '全局记忆正在体检，查完再来')
  })

  it('命令回 busy：按「体检中…」显示，不报错；体检视图重写后恢复', async () => {
    const { gateway } = open(GLOBAL, { respond: () => ({ ok: false, cmd: 'scan', code: 'busy', detail: '全局 正在体检，查完再来' }) })
    await act(async () => { fireEvent.click(runButton()) })
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByText(/正在体检，查完再来/)).toBeNull()
    act(() => { gateway.setView('checkups', checkups()) })
    expect(runButton()).toHaveTextContent('立即体检')
  })

  it('命令回 busy、带还原没做完的原因：不显示「体检中…」，结果行写先去记忆梦境处理；体检视图重写后这句还在，再点一次照常发', async () => {
    const { gateway } = open(GLOBAL, { respond: () => ({ ok: false, cmd: 'scan', code: 'busy', detail: '服务端原话', busyReason: 'restore-unfinished' }) })
    await act(async () => { fireEvent.click(runButton()) })
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).not.toHaveAttribute('aria-disabled')
    const line = screen.getByText('上次的还原没做完。先到记忆梦境的运行记录里处理完，再回来。')
    expect(line).not.toHaveAttribute('title')
    act(() => { gateway.setView('checkups', checkups()) })
    expect(screen.getByText('上次的还原没做完。先到记忆梦境的运行记录里处理完，再回来。')).toBeTruthy()
    await act(async () => { fireEvent.click(runButton()) })
    expect(gateway.executed.filter(e => e.command.cmd === 'scan')).toHaveLength(2)
  })

  it('「总览」回 busy：只有「总览」显示「体检中…」，各范围照常可以体检', async () => {
    open({ kind: 'all' }, { respond: () => ({ ok: false, cmd: 'scan', code: 'busy', detail: '/w/blog 正在体检，查完再来' }) })
    await act(async () => { fireEvent.click(runButton()) })
    expect(runButton()).toHaveTextContent('体检中…')
    pick('全局记忆')
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).not.toHaveAttribute('aria-disabled')
    pick('app')
    expect(runButton()).toHaveTextContent('立即体检')
  })

  it('busy 与 claimed 分开：裁决回 claimed 写原有的「没有生效」，不让体检按钮变成「体检中…」；体检回别的错误也不显示体检中', async () => {
    const respond = (command: MemoryCommand): MemoryCommandResult => command.cmd === 'scan'
      ? { ok: false, cmd: 'scan', code: 'llm-unavailable' }
      : { ok: false, cmd: command.cmd, code: 'claimed', detail: '待决项 c1 正在被另一次裁决处理，未做任何改动。' }
    open(APP, { respond })
    // 卡片在待处理页签，体检按钮在记忆体检页签
    fireEvent.click(screen.getByRole('tab', { name: /^待处理/ }))
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '保留 B' }))
    await act(async () => { fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: '保留 B' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent('没有生效：它正在别处处理，或者刚在别处处理完。')
    fireEvent.click(screen.getByRole('tab', { name: /^记忆体检/ }))
    expect(runButton()).toHaveTextContent('立即体检')
    await act(async () => { fireEvent.click(runButton()) })
    expect(runButton()).toHaveTextContent('立即体检')
    expect(runButton()).not.toHaveAttribute('aria-disabled')
  })
})

/** 体检视图：scope 被认领着，认领写了占用者 by；isDreaming 时这个范围的梦境同时被认成正在运行。 */
function claimedView(scope: Scope, by: 'organize' | 'restore', isDreaming = false): CheckupView {
  const view = checkups({ inProgress: [scope.kind === 'global' ? 'global' : scope.workspacePath] })
  const dreams = { enabled: true, isOwn: false, run: { state: 'running' as const, at: NOW, entryId: 'pd_live' } }
  return { ...view, scopes: view.scopes.map(s => (s.isInProgress ? { ...s, claimedBy: by, ...(isDreaming ? { dreams } : {}) } : s)) }
}

describe('视图写着是谁占着范围、本窗口没有记录：按钮和悬停照着说', () => {
  const busyButton = () => within(controls()).getByRole('button', { name: /…$/ })
  it.each([
    ['项目在整理', APP, 'organize', '整理中…', '「app」正在整理主题索引，做完再来'],
    ['全局在整理', GLOBAL, 'organize', '整理中…', '全局记忆正在整理主题索引，做完再来'],
    ['项目在处理还原', APP, 'restore', '正在处理还原…', '「app」正在处理记忆梦境的还原，做完再来'],
    ['全局在处理还原', GLOBAL, 'restore', '正在处理还原…', '全局记忆正在处理记忆梦境的还原，做完再来'],
  ] as const)('%s：这个范围和「总览」都这么写，按钮点了不发命令', (_, scope, by, text, hover) => {
    const { gateway } = open(scope, { views: { checkups: claimedView(scope, by) } })
    for (const goTo of [() => {}, () => { pick('总览') }]) {
      goTo()
      expect(busyButton().textContent).toBe(text)
      expect(busyButton()).toHaveAttribute('title', hover)
      expect(busyButton()).toHaveAttribute('aria-disabled', 'true')
      fireEvent.click(busyButton())
    }
    expect(actionsOf(gateway)).toEqual([])
    pick('blog')
    expect(runButton()).toHaveTextContent('立即体检')
  })

  it('处理还原时梦境同时被认成正在运行：仍写还原', () => {
    open(APP, { views: { checkups: claimedView(APP, 'restore', true) } })
    expect(busyButton().textContent).toBe('正在处理还原…')
    expect(busyButton()).toHaveAttribute('title', '「app」正在处理记忆梦境的还原，做完再来')
  })

  it('本窗口的体检占着范围：视图里留着没收尾的梦境运行，也按体检说', async () => {
    const { gateway } = open(APP, { respond: () => new Promise(() => {}) })
    await act(async () => { fireEvent.click(runButton()) })
    const { claimedBy: _, ...entry } = claimedView(APP, 'restore', true).scopes[1]!
    act(() => { gateway.setView('checkups', { ...checkups(), scopes: [entry] }) })
    expect(runButton()).toHaveTextContent('体检中…')
    expect(runButton()).toHaveAttribute('title', '「app」正在体检，查完再来')
  })

  it('视图先写了是谁占着、体检命令随后才回正忙：按视图说，不写体检中', async () => {
    const scanning = deferred()
    const { gateway } = open(APP, { respond: () => scanning.promise })
    await act(async () => { fireEvent.click(runButton()) })
    act(() => { gateway.setView('checkups', claimedView(APP, 'organize')) })
    expect(busyButton().textContent).toBe('体检中…')
    await act(async () => { scanning.resolve({ ok: false, cmd: 'scan', code: 'busy', detail: '正忙' }) })
    expect(busyButton().textContent).toBe('整理中…')
  })

  it('在「总览」发起、视图先写了哪一处被占着、命令随后才回正忙：「总览」写那一处，不写全部在体检', async () => {
    const scanning = deferred()
    const { gateway } = open({ kind: 'all' }, { respond: () => scanning.promise })
    await act(async () => { fireEvent.click(runButton()) })
    act(() => { gateway.setView('checkups', claimedView(APP, 'organize')) })
    await act(async () => { scanning.resolve({ ok: false, cmd: 'scan', code: 'busy', detail: '正忙' }) })
    expect(busyButton().textContent).toBe('整理中…')
    expect(busyButton()).toHaveAttribute('title', '「app」正在整理主题索引，做完再来')
  })

  it('英文：处理还原时的按钮和悬停', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const gateway = createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, checkups: claimedView(APP, 'restore') } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    expect(busyButton().textContent).toBe('Restore in progress…')
    expect(busyButton()).toHaveAttribute('title', 'A Brewing Dreams restore is in progress on app; try again when it finishes')
    act(() => { gateway.setView('checkups', claimedView(GLOBAL, 'restore')); nav.update({ scope: GLOBAL }) })
    expect(busyButton()).toHaveAttribute('title', 'A Brewing Dreams restore is in progress on global memories; try again when it finishes')
  })
})

describe('整理索引时的标题行和状态条', () => {
  const topicsOf = (command: MemoryCommand): MemoryCommandResult => ({
    ok: true, cmd: command.cmd,
    topics: { status: 'ready', isComplete: true, organizedAt: null, groups: [{ fileName: '_unsorted.md', name: '未整理', about: '', aliases: [], isUnsorted: true, members: [{ id: 'a1' }, { id: 'a2' }] }] },
  })
  /** 打开 scope 的记忆查看（按主题）；整理一次索引、撤销、立即体检的结果先挂着，交给用例放行。 */
  function openTopics(init: FakeGatewayInit = {}, scope: Scope = APP) {
    const organizing = deferred()
    const undoing = deferred()
    const scanning = deferred()
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'library', scope })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views, ...init,
      respond: c => (c.cmd === 'organize-index' ? organizing.promise
        : c.cmd === 'undo' ? undoing.promise
          : c.cmd === 'scan' ? scanning.promise
            : c.cmd === 'topic-groups' ? topicsOf(c) : { ok: true, cmd: c.cmd }),
    })
    const { unmount } = renderInShell(<MemoryPage nav={nav} />, gateway)
    return { gateway, nav, organizing, undoing, scanning, unmount }
  }
  // 「整理一次索引」在记忆查看页签，体检按钮和概览卡在记忆体检页签：取之前先切到所在的页签。
  // 切回记忆查看要等主题重新读到，按钮才出来，所以用例里从体检页签回来时先 await 切换
  const showTab = (name: RegExp) => {
    const tab = screen.getByRole('tab', { name })
    if (tab.getAttribute('aria-selected') !== 'true') fireEvent.click(tab)
  }
  const backToLibrary = async () => { await act(async () => { showTab(/^记忆查看/) }) }
  const organizeButton = () => { showTab(/^记忆查看/); return screen.getByRole('button', { name: '整理一次索引' }) }
  const organize = async () => { await act(async () => { fireEvent.click(organizeButton()) }) }
  const undoButton = () => within(document.querySelector<HTMLElement>('.pm-lib-topics')!).getByRole('button', { name: '撤销' })
  /** 体检页概览卡的标题和小字。 */
  const statusBar = () => { showTab(/^记忆体检/); return document.querySelector<HTMLElement>('.pm-summary [aria-live]')! }
  const headButton = () => { showTab(/^记忆体检/); return within(controls()).getByRole('button', { name: /立即体检|体检中…|整理中…|记忆梦境运行中…/ }) }
  const topicReads = (gateway: { executed: Array<{ command: MemoryCommand }> }) => gateway.executed.filter(e => e.command.cmd === 'topic-groups').length
  const organized: MemoryCommandResult = { ok: true, cmd: 'organize-index', organized: { applied: 2, skipped: 0 }, decisionId: 'pd1' }

  it('本窗口在整理：标题行写「整理中…」并禁用体检，悬停提示和状态条写正在整理这个项目的主题索引；视图说这个范围在进行中也照样这么写', async () => {
    const { gateway } = openTopics()
    await act(async () => {})
    await organize()
    expect(headButton()).toHaveTextContent('整理中…')
    expect(headButton()).toHaveAttribute('aria-disabled', 'true')
    expect(headButton()).toHaveAttribute('title', '「app」正在整理主题索引，做完再来')
    expect(statusBar()).toHaveTextContent(/^正在整理「app」的主题索引可以先做别的。$/)
    expect(statusBar()).not.toHaveTextContent('正在体检')
    // 整理认领了范围，体检视图重写成进行中
    act(() => { gateway.setView('checkups', checkups({ inProgress: ['/w/app'] })) })
    expect(headButton()).toHaveTextContent('整理中…')
    expect(headButton()).toHaveAttribute('title', '「app」正在整理主题索引，做完再来')
    expect(statusBar()).toHaveTextContent(/^正在整理「app」的主题索引可以先做别的。$/)
  })

  it('整理时切到「总览」：标题行、悬停提示和状态条仍按整理说', async () => {
    openTopics()
    await act(async () => {})
    await organize()
    pick('总览')
    expect(headButton()).toHaveTextContent('整理中…')
    expect(headButton()).toHaveAttribute('title', '「app」正在整理主题索引，做完再来')
    expect(within(statusBar()).getByText('正在整理「app」的主题索引')).toBeInTheDocument()
  })

  it('整理没做完就离开记忆页再回来：视图写着是整理，按钮和状态条仍按整理说', async () => {
    const { gateway, nav, unmount } = openTopics()
    await act(async () => {})
    await organize()
    act(() => { gateway.setView('checkups', claimedView(APP, 'organize')) })
    unmount()
    renderInShell(<MemoryPage nav={nav} />, gateway)
    await act(async () => {})
    // 重新打开的记忆页停在「总览」
    pick('app')
    expect(headButton()).toHaveTextContent('整理中…')
    expect(headButton()).toHaveAttribute('title', '「app」正在整理主题索引，做完再来')
    expect(statusBar()).toHaveTextContent(/^正在整理「app」的主题索引可以先做别的。$/)
  })

  it('整理全局记忆：悬停提示和状态条写全局记忆', async () => {
    openTopics({}, GLOBAL)
    await act(async () => {})
    await organize()
    expect(headButton()).toHaveTextContent('整理中…')
    expect(headButton()).toHaveAttribute('title', '全局记忆正在整理主题索引，做完再来')
    expect(statusBar()).toHaveTextContent(/^正在整理全局记忆的主题索引可以先做别的。$/)
  })

  it('整理做完：体检视图读到新内容之前仍按整理说，不闪「体检中…」；读到之后标题行和状态条恢复', async () => {
    const { gateway, organizing } = openTopics()
    await act(async () => {})
    await organize()
    act(() => { gateway.setView('checkups', checkups({ inProgress: ['/w/app'] })) })
    await act(async () => { organizing.resolve(organized) })
    expect(headButton()).toHaveTextContent('整理中…')
    expect(statusBar()).toHaveTextContent(/^正在整理「app」的主题索引可以先做别的。$/)
    expect(statusBar()).not.toHaveTextContent('正在体检')
    act(() => { gateway.setView('checkups', checkups()) })
    expect(headButton()).toHaveTextContent('立即体检')
    expect(headButton()).not.toHaveAttribute('aria-disabled')
    expect(statusBar()).not.toHaveTextContent('正在整理')
  })

  it('整理做完后体检视图读到的这个范围仍在进行中（别处接着占了）：以视图为准写体检中', async () => {
    const { gateway, organizing } = openTopics()
    await act(async () => {})
    await organize()
    act(() => { gateway.setView('checkups', checkups({ inProgress: ['/w/app'] })) })
    await act(async () => { organizing.resolve(organized) })
    act(() => { gateway.setView('checkups', checkups({ inProgress: ['/w/app'] })) })
    expect(headButton()).toHaveTextContent('体检中…')
    expect(statusBar()).toHaveTextContent(/^正在体检「app」的记忆可以先做别的，做完在这里写结果。$/)
  })

  it('整理没做成（出错、回 busy）：不再写整理中；回 busy 时视图说这个范围在体检就写体检中', async () => {
    const failed = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { failed.organizing.resolve({ ok: false, cmd: 'organize-index', code: 'failed', detail: '模型没调成' }) })
    expect(headButton()).toHaveTextContent('立即体检')
    expect(statusBar()).not.toHaveTextContent('正在整理')
    cleanup()
    const busy = openTopics()
    await act(async () => {})
    await organize()
    act(() => { busy.gateway.setView('checkups', checkups({ inProgress: ['/w/app'] })) })
    await act(async () => { busy.organizing.resolve({ ok: false, cmd: 'organize-index', code: 'busy', detail: '/w/app 正在体检或整理，做完再来' }) })
    expect(headButton()).toHaveTextContent('体检中…')
    expect(statusBar()).toHaveTextContent(/^正在体检「app」的记忆可以先做别的，做完在这里写结果。$/)
  })

  it('整理时连接断了、结果不明：写一句中性说法，不说没有成功，不带原话；不再写整理中', async () => {
    const { organizing } = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { organizing.resolve({ ok: false, cmd: 'organize-index', code: 'outcome-unknown', detail: 'thrown: TypeError: Failed to fetch' }) })
    const line = screen.getByText('连接中断，这次操作可能已经完成，以页面上显示的为准。')
    for (const raw of ['没有成功', 'thrown', 'Failed to fetch']) expect(line.parentElement).not.toHaveTextContent(raw)
    expect(statusBar()).not.toHaveTextContent('正在整理')
  })

  it('整理回「别处已处理」、或命令抛错没回结果：同样不再写整理中，「整理一次索引」恢复可用', async () => {
    const claimed = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { claimed.organizing.resolve({ ok: false, cmd: 'organize-index', code: 'claimed', detail: 'claimed' }) })
    expect(screen.getByText('这次操作没有生效：这一条正在别处处理，或者刚在别处处理完。')).toBeInTheDocument()
    expect(headButton()).toHaveTextContent('立即体检')
    expect(statusBar()).not.toHaveTextContent('正在整理')
    await backToLibrary()
    expect(organizeButton()).not.toHaveAttribute('aria-disabled')
    cleanup()
    const thrown = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { thrown.organizing.reject(new Error('channel closed')) })
    expect(headButton()).toHaveTextContent('立即体检')
    expect(statusBar()).not.toHaveTextContent('正在整理')
    await backToLibrary()
    expect(organizeButton()).not.toHaveAttribute('aria-disabled')
  })

  it('整理回来、在等体检视图时借来的会话换了：标题行和状态条不再按整理说，「立即体检」恢复', async () => {
    const { gateway, organizing } = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { organizing.resolve(organized) })
    expect(headButton()).toHaveTextContent('整理中…')
    act(() => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: '/w/app' }) })
    expect(headButton()).toHaveTextContent('立即体检')
    expect(headButton()).not.toHaveAttribute('aria-disabled')
    expect(statusBar()).not.toHaveTextContent('正在整理')
  })

  it('本窗口没在整理、视图说这个范围在进行中：照旧写体检中', async () => {
    openTopics({ views: { ...views, checkups: checkups({ inProgress: ['/w/app'] }) } })
    await act(async () => {})
    expect(headButton()).toHaveTextContent('体检中…')
    expect(statusBar()).toHaveTextContent(/^正在体检「app」的记忆可以先做别的，做完在这里写结果。$/)
  })

  it('本窗口的体检在跑：「整理一次索引」不可用、点了不发；标题行和状态条照旧按体检说，切到「总览」也一样', async () => {
    const { gateway } = openTopics()
    await act(async () => {})
    const run = headButton()
    await act(async () => { fireEvent.click(run) })
    await backToLibrary()
    expect(organizeButton()).toHaveAttribute('aria-disabled', 'true')
    await organize()
    expect(gateway.executed.map(e => e.command.cmd)).not.toContain('organize-index')
    expect(headButton()).toHaveTextContent('体检中…')
    expect(statusBar()).toHaveTextContent(/^正在体检「app」的记忆可以先做别的，做完在这里写结果。$/)
    pick('总览')
    expect(headButton()).toHaveTextContent('体检中…')
    expect(within(statusBar()).getByText('正在体检「app」的记忆')).toBeInTheDocument()
  })

  it('整理在途时切到待处理再回来：「整理一次索引」仍不可用；整理做完后重取主题，结果行和「撤销」出现', async () => {
    const { gateway, nav, organizing } = openTopics()
    await act(async () => {})
    await organize()
    act(() => { nav.update({ view: 'todo' }) })
    await act(async () => { nav.update({ view: 'library' }) })
    expect(organizeButton()).toHaveAttribute('aria-disabled', 'true')
    const reads = topicReads(gateway)
    await act(async () => { organizing.resolve(organized) })
    expect(topicReads(gateway)).toBe(reads + 1)
    expect(screen.getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(undoButton()).not.toHaveAttribute('aria-disabled')
    expect(organizeButton()).not.toHaveAttribute('aria-disabled')
  })

  it('撤销在途时切换分组再切回：「撤销」和「整理一次索引」仍不可用；撤销做完后重取主题，写出结果', async () => {
    const { gateway, organizing, undoing } = openTopics()
    await act(async () => {})
    await organize()
    await act(async () => { organizing.resolve(organized) })
    await act(async () => { fireEvent.click(undoButton()) })
    expect(gateway.executed.map(e => e.command)).toContainEqual({ cmd: 'undo', decisionId: 'pd1' })
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '按类型' })) })
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '按主题' })) })
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true')
    expect(organizeButton()).toHaveAttribute('aria-disabled', 'true')
    const reads = topicReads(gateway)
    await act(async () => { undoing.resolve({ ok: true, cmd: 'undo', decisionId: 'pd1', memoryIds: [] }) })
    expect(topicReads(gateway)).toBe(reads + 1)
    expect(screen.getByText('已撤销这次整理。')).toBeInTheDocument()
    expect(organizeButton()).not.toHaveAttribute('aria-disabled')
  })

  it('英文：Organizing…、悬停提示和状态条的说法', async () => {
    const organizing = deferred()
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'library', scope: APP })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views,
      respond: c => (c.cmd === 'organize-index' ? organizing.promise : c.cmd === 'topic-groups' ? topicsOf(c) : { ok: true, cmd: c.cmd }),
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Organize index' })) })
    fireEvent.click(screen.getByRole('tab', { name: /^Checkup/ }))
    const button = within(controls()).getByRole('button', { name: /^Organizing…/ })
    expect(button).toHaveAttribute('title', 'The topic index of app is being organized; try again when it finishes')
    expect(document.querySelector('.pm-summary [aria-live]')).toHaveTextContent(/^Organizing the topic index of appYou can do something else meanwhile\.$/)
  })

  it('英文：整理时连接断了、结果不明，写同一句中性说法，不带原话', async () => {
    const organizing = deferred()
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'library', scope: APP })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views,
      respond: c => (c.cmd === 'organize-index' ? organizing.promise : c.cmd === 'topic-groups' ? topicsOf(c) : { ok: true, cmd: c.cmd }),
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Organize index' })) })
    await act(async () => { organizing.resolve({ ok: false, cmd: 'organize-index', code: 'outcome-unknown', detail: 'thrown: TypeError: Failed to fetch' }) })
    const line = screen.getByText('The connection was interrupted. This action may have finished; the page shows the current state.')
    for (const raw of ['Did not work', 'thrown', 'Failed to fetch']) expect(line.parentElement).not.toHaveTextContent(raw)
  })
})

describe('自动体检按钮与菜单：情况表', () => {
  const openMenu = () => { fireEvent.click(autoButton()) }

  it('菜单靠按钮右边展开；会盖住左栏时改成靠左', () => {
    // 主区从 232 开始，按钮右边在 right
    const at = (right: number) => vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const left = this.classList.contains('pm-main') ? 232 : right - 100
      return { left, right, top: 0, bottom: 20, width: right - left, height: 20, x: left, y: 0, toJSON: () => ({}) } as DOMRect
    })
    open()
    at(1000)
    openMenu()
    expect(menu()).not.toHaveClass('pm-auto-menu--start')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    at(400)
    openMenu()
    expect(menu()).toHaveClass('pm-auto-menu--start')
  })

  it('什么都没设：「总览」写默认手动体检；项目写手动体检（跟随），菜单第一项「跟随默认（仅手动）」打勾', () => {
    open()
    expect(autoButton()).toHaveTextContent(/^默认手动体检$/)
    expect(autoButton()).toHaveAccessibleName('自动体检的默认频率：仅手动')
    openMenu()
    expect(within(menu()).queryByRole('menuitemradio', { name: /跟随默认/ })).toBeNull()
    expect(checkedOption().map(el => el.getAttribute('aria-label'))).toEqual(['仅手动'])
    expect(overrides()).toEqual([])
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('app')
    expect(autoButton()).toHaveTextContent(/^手动体检$/)
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：仅手动，跟随默认')
    openMenu()
    expect(within(menu()).getAllByRole('menuitemradio')[0]).toHaveAccessibleName('跟随默认（仅手动）')
    expect(checkedOption().map(el => el.getAttribute('aria-label'))).toEqual(['跟随默认（仅手动）'])
  })

  it('在「总览」改成每 7 天：发 set-auto-checkup；视图更新后「总览」、跟随的项目、新项目都是每 7 天', async () => {
    const { gateway } = open()
    openMenu()
    fireEvent.change(daysInput(), { target: { value: '7' } })
    await act(async () => { fireEvent.keyDown(daysInput(), { key: 'Enter' }) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 7 }])
    expect(screen.queryByRole('menu')).toBeNull()
    act(() => { gateway.setView('checkups', checkups({ all: 7 })) })
    expect(autoButton()).toHaveTextContent(/^默认自动体检\s*每 7 天$/)
    pick('app')
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：每 7 天，跟随默认')
    pick('zeta')
    expect(autoButton()).toHaveAccessibleName('「zeta」的自动体检：每 7 天，跟随默认')
  })

  it('在项目里单独改成每天：项目每天（单独设置），「总览」菜单列出「app · 每天」，其他范围仍每 7 天', async () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ all: 7 }) } })
    openMenu()
    await act(async () => { fireEvent.click(option('每天')) })
    expect(actionsOf(gateway)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 1 }])
    act(() => { gateway.setView('checkups', checkups({ all: 7, own: { '/w/app': 1 } })) })
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：每天，单独设置')
    openMenu()
    expect(checkedOption().map(el => el.getAttribute('aria-label'))).toEqual(['每天'])
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('全局记忆')
    expect(autoButton()).toHaveAccessibleName('全局记忆的自动体检：每 7 天，跟随默认')
    pick('总览')
    expect(autoButton()).toHaveTextContent('每 7 天')
    openMenu()
    expect(within(menu()).getByText('单独设置的，不跟这里 · 1 个')).toBeInTheDocument()
    expect(overrides()).toEqual(['app · 每天'])
    expect(menu()).toHaveTextContent('其余范围和新项目都按这个频率查，各自计时。')
  })

  it('回到「总览」改成仅手动：单独设置的项目不跟，仍每天，列表里仍有它', async () => {
    const { gateway } = open({ kind: 'all' }, { views: { checkups: checkups({ all: 7, own: { '/w/app': 1 } }) } })
    openMenu()
    await act(async () => { fireEvent.click(option('仅手动')) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 'manual' }])
    act(() => { gateway.setView('checkups', checkups({ all: 'manual', own: { '/w/app': 1 } })) })
    expect(autoButton()).toHaveTextContent(/^默认手动体检$/)
    openMenu()
    expect(overrides()).toEqual(['app · 每天'])
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('app')
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：每天，单独设置')
    pick('blog')
    expect(autoButton()).toHaveAccessibleName('「blog」的自动体检：仅手动，跟随默认')
  })

  it('项目记忆删光了（只剩最近删除）：照样显示它自己的设置，不写成跟随默认', () => {
    const OLD: Scope = { kind: 'workspace', workspacePath: '/w/old' }
    const gone = memory({ id: 'o1', name: 'o1', workspacePath: '/w/old' })
    const base = checkups()
    const old = { ...base.scopes[1]!, scope: OLD, isCheckable: false, frequency: 7, isOwn: true }
    open(OLD, { views: {
      deleted: { version: GUI_VIEW_VERSION, items: [{ memory: gone, deletedAt: NOW - 1000, purgeAt: NOW + 86_400_000 }] },
      checkups: { ...base, scopes: [...base.scopes, old] },
    } })
    expect(autoButton()).toHaveAccessibleName('「old」的自动体检：每 7 天，单独设置')
  })

  it('项目里选「跟随默认」：发 follow；视图更新后跟随、列表清空', async () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ own: { '/w/app': 1 } }) } })
    openMenu()
    await act(async () => { fireEvent.click(option('跟随默认（仅手动）')) })
    expect(actionsOf(gateway)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 'follow' }])
    act(() => { gateway.setView('checkups', checkups()) })
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：仅手动，跟随默认')
    pick('总览')
    openMenu()
    expect(overrides()).toEqual([])
    expect(within(menu()).queryByText(/^单独设置的，不跟这里/)).toBeNull()
  })

  it('在「总览」点「改回跟随」：发 follow，这一行消失，菜单不关，焦点留在菜单里', async () => {
    const { gateway } = open({ kind: 'all' }, { views: { checkups: checkups({ own: { '/w/app': 1, global: 3 } }) } })
    openMenu()
    expect(overrides()).toEqual(['全局记忆 · 每 3 天', 'app · 每天'])
    const back = within(menu()).getByRole('menuitem', { name: '「app」改回跟随' })
    back.focus()
    await act(async () => { fireEvent.click(back) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 'follow' }])
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(overrides()).toEqual(['全局记忆 · 每 3 天'])
    expect(menu()).toContainElement(document.activeElement as HTMLElement)
    // 视图跟上后仍不出现
    act(() => { gateway.setView('checkups', checkups({ own: { global: 3 } })) })
    expect(overrides()).toEqual(['全局记忆 · 每 3 天'])
  })

  it('「改回跟随」失败：这一行回来', async () => {
    open({ kind: 'all' }, {
      views: { checkups: checkups({ own: { '/w/app': 1 } }) },
      respond: () => ({ ok: false, cmd: 'set-auto-checkup', code: 'failed', detail: 'x' }),
    })
    openMenu()
    await act(async () => { fireEvent.click(within(menu()).getByRole('menuitem', { name: '「app」改回跟随' })) })
    expect(overrides()).toEqual(['app · 每天'])
  })

  it('选一档失败：按钮下面写「没有保存成功，再试一次。」，按钮保持原值；下一次成功后消失', async () => {
    let isOk = false
    open({ kind: 'all' }, { respond: command => isOk ? { ok: true, cmd: command.cmd } : { ok: false, cmd: command.cmd, code: 'failed', detail: 'x' } })
    expect(within(overview()).queryByText('没有保存成功，再试一次。')).toBeNull()
    openMenu()
    await act(async () => { fireEvent.click(option('每天')) })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(within(overview()).getByRole('status')).toHaveTextContent('没有保存成功，再试一次。')
    expect(autoButton()).toHaveTextContent(/^默认手动体检$/)
    isOk = true
    openMenu()
    await act(async () => { fireEvent.click(option('每天')) })
    expect(within(overview()).queryByText('没有保存成功，再试一次。')).toBeNull()
  })

  it('窄窗口（主区约 400px）里提示不撑出横向滚动：设置行和自动体检控件都能折行', () => {
    /** 选择器正好是 selector 的那条规则的声明。 */
    const rule = (selector: string) => slotCss('page').match(new RegExp(`(?:^|\\n)${selector.replace(/[.-]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('.pm-pref-row')).toMatch(/flex-wrap: wrap/)
    expect(rule('.pm-pref-text')).toMatch(/min-width: 0/)
    expect(rule('.pm-auto')).toMatch(/flex-wrap: wrap/)
    expect(rule('.pm-auto')).toMatch(/min-width: 0/)
  })

  it('失败的提示关掉菜单后还在，下次打开菜单时收起；「改回跟随」失败也写这一句', async () => {
    open({ kind: 'all' }, {
      views: { checkups: checkups({ own: { '/w/app': 1 } }) },
      respond: command => ({ ok: false, cmd: command.cmd, code: 'failed', detail: 'x' }),
    })
    openMenu()
    await act(async () => { fireEvent.click(within(menu()).getByRole('menuitem', { name: '「app」改回跟随' })) })
    expect(screen.getByRole('menu')).toBeInTheDocument()
    expect(within(overview()).getByText('没有保存成功，再试一次。')).toBeInTheDocument()
    fireEvent.keyDown(menu(), { key: 'Escape' })
    expect(within(overview()).getByText('没有保存成功，再试一次。')).toBeInTheDocument()
    openMenu()
    expect(within(overview()).queryByText('没有保存成功，再试一次。')).toBeNull()
  })

  it('五个页签上都能打开菜单改频率', async () => {
    const { gateway } = open(APP)
    for (const name of [/^待处理/, /^记忆体检/, /^记忆梦境/, /^记忆查看/, /^最近删除/]) {
      await act(async () => { fireEvent.click(screen.getByRole('tab', { name })) })
      openMenu()
      await act(async () => { fireEvent.click(option('每天')) })
    }
    expect(gateway.executed.map(e => e.command).filter(c => c.cmd === 'set-auto-checkup'))
      .toEqual(Array.from({ length: 5 }, () => ({ cmd: 'set-auto-checkup', scope: APP, frequency: 1 })))
  })

  it('改了一半的天数、没存上的提示都不带到另一个范围', async () => {
    const { gateway } = open(APP, { respond: command => ({ ok: false, cmd: command.cmd, code: 'failed', detail: 'x' }) })
    openMenu()
    await act(async () => { fireEvent.click(option('每天')) })
    expect(within(overview()).getByRole('status')).toHaveTextContent('没有保存成功，再试一次。')
    pick('blog')
    expect(within(overview()).queryByRole('status')).toBeNull()
    openMenu()
    fireEvent.change(daysInput(), { target: { value: '12' } })
    // 直接换范围，没有先把焦点移出菜单
    pick('全局记忆')
    expect(screen.queryByRole('menu')).toBeNull()
    openMenu()
    expect(daysInput()).toHaveValue('7')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    expect(actionsOf(gateway)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 1 }])
  })

  it('填了天数去点左栏另一个范围：发给原来的范围', async () => {
    const { gateway } = open(APP)
    openMenu()
    fireEvent.change(daysInput(), { target: { value: '12' } })
    await act(async () => {
      fireEvent.pointerDown(rail().getByRole('button', { name: /^blog/ }))
      pick('blog')
    })
    expect(actionsOf(gateway)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 12 }])
    expect(autoButton()).toHaveAccessibleName('「blog」的自动体检：仅手动，跟随默认')
  })

  it('「总览」每 7 天时在项目里手动选每 7 天：算单独设置，之后改「总览」它不跟', async () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ all: 7 }) } })
    openMenu()
    expect(daysInput()).toHaveValue('7')
    await act(async () => { fireEvent.keyDown(daysInput(), { key: 'Enter' }) })
    expect(actionsOf(gateway)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 7 }])
    act(() => { gateway.setView('checkups', checkups({ all: 7, own: { '/w/app': 7 } })) })
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：每 7 天，单独设置')
    openMenu()
    expect(checkedOption().map(el => el.getAttribute('aria-label'))).toEqual(['每 7 天'])
    fireEvent.keyDown(menu(), { key: 'Escape' })
    act(() => { gateway.setView('checkups', checkups({ all: 'manual', own: { '/w/app': 7 } })) })
    expect(autoButton()).toHaveAccessibleName('「app」的自动体检：每 7 天，单独设置')
    pick('总览')
    openMenu()
    expect(overrides()).toEqual(['app · 每 7 天'])
  })

  it('新加的项目（体检视图里还没有）跟随当前的默认值', () => {
    open(ZETA, { views: { checkups: checkups({ all: 3, own: { '/w/app': 1 } }) } })
    expect(autoButton()).toHaveAccessibleName('「zeta」的自动体检：每 3 天，跟随默认')
  })

  it('菜单标题和底部说明随范围变', () => {
    open()
    fireEvent.click(autoButton())
    expect(menu()).toHaveAccessibleName('自动体检的默认频率')
    expect(menu()).toHaveTextContent('自动体检只查新的和改过的记忆。全局记忆和各项目都按这个频率查，各自计时；新项目也一样。用 dsh 当前的默认模型检查内容、给新冲突出处理建议，记忆越多，token 用得越多；dsh 没开时不查，打开后补上。')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('全局记忆')
    fireEvent.click(autoButton())
    expect(menu()).toHaveAccessibleName('全局记忆的自动体检')
    expect(menu()).toHaveTextContent('自动体检只查新的和改过的记忆。只查全局记忆。用 dsh 当前的默认模型检查内容')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('app')
    fireEvent.click(autoButton())
    expect(menu()).toHaveAccessibleName('「app」的自动体检')
    expect(menu()).toHaveTextContent('自动体检只查新的和改过的记忆。只查「app」的记忆。用 dsh 当前的默认模型检查内容')
  })

  it('设置页选了自动体检用的模型：底部说明写选的模型，不写默认模型', () => {
    open({ kind: 'all' }, { views: { checkups: checkups({ model: { provider: 'provider-x', model: 'model-x', reasoningEffort: 'high' } }) } })
    fireEvent.click(autoButton())
    expect(menu()).toHaveTextContent('自动体检只查新的和改过的记忆。全局记忆和各项目都按这个频率查，各自计时；新项目也一样。用你在设置里选的模型 model-x 检查内容、给新冲突出处理建议，记忆越多，token 用得越多；DeepSeek Harness 没开时不查，打开后补上。')
    expect(menu()).not.toHaveTextContent('默认模型')
  })

  it('设置里存的模型选择读不出：底部说明写体检先停下、去设置页重选，不说用默认模型', () => {
    open({ kind: 'all' }, { views: { checkups: { ...checkups(), selections: { checkup: 'unreadable', expansion: null } } } })
    fireEvent.click(autoButton())
    expect(menu()).toHaveTextContent('自动体检只查新的和改过的记忆。全局记忆和各项目都按这个频率查，各自计时；新项目也一样。设置里保存的模型选择读不出，自动体检先停下；到设置页重新选一次就能恢复。')
    expect(menu()).not.toHaveTextContent('默认模型')
  })

  it('体检视图里没有所选模型这一项（上一个发布版的进程写的）：照常打开菜单，按没选写默认模型', () => {
    const { model: _model, ...older } = checkups()
    open({ kind: 'all' }, { views: { checkups: older } })
    fireEvent.click(autoButton())
    expect(menu()).toHaveTextContent('用 dsh 当前的默认模型检查内容')
  })
})

describe('自动体检菜单：每 N 天的输入', () => {
  const setup = () => {
    const result = open()
    fireEvent.click(autoButton())
    return result
  }
  const hint = () => document.getElementById(daysInput().getAttribute('aria-describedby')!)

  it('边输边校验：0、91、小数、非数字、空都说明换成「填 1 到 90 的整数。」，回车不生效；带着错值失焦只收起不发', async () => {
    const { gateway } = setup()
    for (const value of ['0', '91', '2.5', 'abc', '']) {
      fireEvent.change(daysInput(), { target: { value } })
      expect(daysInput()).toHaveAttribute('aria-invalid', 'true')
      expect(hint()).toHaveTextContent('填 1 到 90 的整数。')
      await act(async () => { fireEvent.keyDown(daysInput(), { key: 'Enter' }) })
      expect(screen.getByRole('menu')).toBeInTheDocument()
    }
    fireEvent.change(daysInput(), { target: { value: '90' } })
    expect(daysInput()).not.toHaveAttribute('aria-invalid')
    expect(hint()).toHaveTextContent('dsh 开着时，距上次体检达到设定天数后，在后台检查一次。')
    fireEvent.change(daysInput(), { target: { value: '0' } })
    await act(async () => { fireEvent.blur(daysInput()) })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(gateway.executed).toEqual([])
  })

  it('失焦生效：改过的合法值在焦点离开菜单时发出去并收起；没改过只收起不发；在菜单里上下移动不算失焦', async () => {
    const { gateway } = setup()
    fireEvent.blur(daysInput())
    expect(screen.queryByRole('menu')).toBeNull()
    expect(gateway.executed).toEqual([])
    fireEvent.click(autoButton())
    fireEvent.change(daysInput(), { target: { value: '30' } })
    fireEvent.keyDown(daysInput(), { key: 'ArrowUp' })
    expect(option('每天')).toHaveFocus()
    expect(gateway.executed).toEqual([])
    daysInput().focus()
    await act(async () => { fireEvent.blur(daysInput()) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 30 }])
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('点菜单外：改过的合法值同样生效', async () => {
    const { gateway } = setup()
    fireEvent.change(daysInput(), { target: { value: '12' } })
    await act(async () => { fireEvent.pointerDown(document.body) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 12 }])
    expect(screen.queryByRole('menu')).toBeNull()
  })

  const returnToTrigger = () => {
    const { gateway } = setup()
    daysInput().focus()
    fireEvent.change(daysInput(), { target: { value: '12' } })
    // jsdom 不执行 Shift+Tab 的默认焦点移动。
    autoButton().focus()
    expect(autoButton()).toHaveFocus()
    expect(menu()).toBeInTheDocument()
    expect(gateway.executed).toEqual([])
    return gateway
  }

  it('Shift+Tab 回到按钮后按 Esc 关闭菜单，再点外面也不提交天数', () => {
    const gateway = returnToTrigger()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(autoButton()).toHaveFocus()
    fireEvent.pointerDown(document.body)
    expect(gateway.executed).toEqual([])
  })

  it('Shift+Tab 回到按钮后焦点继续移出组件，收起菜单并提交改过的合法天数', async () => {
    const gateway = returnToTrigger()
    await act(async () => { runButton().focus() })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(runButton()).toHaveFocus()
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 12 }])
  })

  it('Esc 放弃改了一半的天数', () => {
    const { gateway } = setup()
    fireEvent.change(daysInput(), { target: { value: '12' } })
    fireEvent.keyDown(daysInput(), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(gateway.executed).toEqual([])
  })

  it('选中每 1 天按每天发', async () => {
    const { gateway } = setup()
    fireEvent.change(daysInput(), { target: { value: '1' } })
    await act(async () => { fireEvent.keyDown(daysInput(), { key: 'Enter' }) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 1 }])
  })
})

describe('自动体检菜单：键盘与读屏', () => {
  it('打开时焦点落在选中项；上下键在各项间移动（含输入框和「改回跟随」，首尾循环）；Esc 关闭并把焦点还给按钮', () => {
    open({ kind: 'all' }, { views: { checkups: checkups({ all: 1, own: { '/w/app': 3 } }) } })
    fireEvent.click(autoButton())
    expect(option('每天')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(daysInput()).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(within(menu()).getByRole('menuitem', { name: '「app」改回跟随' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    expect(option('仅手动')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(within(menu()).getByRole('menuitem', { name: '「app」改回跟随' })).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(autoButton()).toHaveFocus()
    expect(autoButton()).toHaveAttribute('aria-expanded', 'false')
  })

  it('选中的是每 N 天时焦点落在输入框；项目菜单第一项是「跟随默认」', () => {
    open(APP, { views: { checkups: checkups({ all: 1, own: { '/w/app': 14 } }) } })
    fireEvent.click(autoButton())
    expect(daysInput()).toHaveFocus()
    expect(daysInput()).toHaveValue('14')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(option('跟随默认（每天）')).toHaveFocus()
  })

  it('每 N 天选中时，焦点在输入框上也念得出「已选中」；没选中时不念', () => {
    open(APP, { views: { checkups: checkups({ own: { '/w/app': 14 } }) } })
    fireEvent.click(autoButton())
    expect(daysInput()).toHaveFocus()
    expect(daysInput()).toHaveAccessibleName('天数，已选中')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    pick('全局记忆')
    fireEvent.click(autoButton())
    expect(daysInput()).toHaveAccessibleName('天数')
  })

  it('回车选中一档后关闭菜单、焦点还给按钮；点菜单外也关闭', async () => {
    const { gateway } = open()
    fireEvent.click(autoButton())
    expect(autoButton()).toHaveAttribute('aria-expanded', 'true')
    expect(autoButton()).toHaveAttribute('aria-haspopup', 'menu')
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await act(async () => { fireEvent.keyDown(document.activeElement!, { key: 'Enter' }) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: { kind: 'all' }, frequency: 1 }])
    expect(screen.queryByRole('menu')).toBeNull()
    expect(autoButton()).toHaveFocus()
    fireEvent.click(autoButton())
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('体检在配置文件里关闭', () => {
  it('标题行只写「体检已在配置文件里关闭」，没有两个控件', () => {
    open(APP, { views: { checkups: checkups({ governanceEnabled: false }), health: health(false) } })
    expect(controls()).toHaveTextContent('体检已在配置文件里关闭')
    expect(within(controls()).queryByRole('button')).toBeNull()
  })

  it('体检视图还没读到时按健康视图判断', () => {
    open({ kind: 'all' }, { views: { checkups: { status: 'loading' }, health: health(false) } })
    expect(controls()).toHaveTextContent('体检已在配置文件里关闭')
  })
})

describe('英文界面', () => {
  const openEn = (scope: Scope | { kind: 'all' }) => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope })
    const gateway = createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, checkups: checkups({ all: 7, own: { global: 1 } }) } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
  }

  it('项目：按钮和菜单项用英文译名', () => {
    openEn(APP)
    expect(within(controls()).getByRole('button', { name: /^Check now/ })).toBeInTheDocument()
    const auto = within(overview()).getByRole('button', { name: 'Auto checkup for app: Every 7 days, following the default' })
    expect(auto).toHaveTextContent(/^Auto checkup\s*Every 7 days$/)
    fireEvent.click(auto)
    const items = within(screen.getByRole('menu')).getAllByRole('menuitemradio').map(el => el.getAttribute('aria-label'))
    expect(items).toEqual(['Follow default (Every 7 days)', 'Manual only', 'Daily', 'Every 7 days'])
  })

  it('还没有记忆的范围：提示用英文', () => {
    openEn({ kind: 'workspace', workspacePath: '/w/new' })
    fireEvent.click(within(controls()).getByRole('button', { name: /^Check now/ }))
    expect(screen.getByRole('dialog')).toHaveTextContent('This project has no memories yet, so there is nothing to check.')
  })

  it('「总览」：单独设置列表和「改回跟随」', () => {
    openEn({ kind: 'all' })
    fireEvent.click(within(overview()).getByRole('button', { name: /Default auto checkup frequency/ }))
    expect(screen.getByRole('menu')).toHaveTextContent('Set separately')
    expect(screen.getByRole('menu')).toHaveTextContent('Auto checkups only look at new and changed memories.')
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Global memories: back to following' })).toHaveTextContent('Back to following')
  })
})

describe('自动体检：保存时连接断了、结果不明（真网关，只假宿主的传输）', () => {
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'
  const FAILED = '没有保存成功，再试一次。'

  /** 打开「总览」：set-auto-checkup 发出后先跑 onSend（改视图文件），再抛错；其余命令都成功。 */
  function openReal(onSend: (setView: ReturnType<typeof gatewayWithViews>['setView']) => void = () => {}, dict: typeof zh | typeof en = zh) {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: { kind: 'all' } })
    const real = gatewayWithViews((command) => {
      if (command.cmd !== 'set-auto-checkup') return { ok: true, cmd: command.cmd }
      onSend(real.setView)
      throw new TypeError('Failed to fetch')
    }, views)
    render(<PanelShell gateway={real.gateway} t={createTranslator(dict)}><MemoryPage nav={nav} /></PanelShell>)
    return { sent: () => real.sent.filter(c => c.cmd === 'set-auto-checkup') }
  }
  const choose = async (name: string) => {
    await act(async () => {})
    fireEvent.click(autoButton())
    await act(async () => { fireEvent.click(option(name)) })
    await act(async () => {})
  }

  it('服务端其实存好了：按钮下面写中性说法、不说没保存成功；按钮显示重读后的每天；命令只发一次', async () => {
    const { sent } = openReal(setView => setView('checkups', checkups({ all: 1 })))
    await choose('每天')
    expect(within(overview()).getByRole('status')).toHaveTextContent(UNKNOWN)
    expect(overview()).not.toHaveTextContent(FAILED)
    expect(autoButton()).toHaveTextContent(/^默认自动体检\s*每天$/)
    expect(sent()).toHaveLength(1)
  })

  it('服务端没存上：仍写中性说法，按钮显示重读后的仅手动', async () => {
    openReal()
    await choose('每天')
    expect(within(overview()).getByRole('status')).toHaveTextContent(UNKNOWN)
    expect(overview()).not.toHaveTextContent(FAILED)
    expect(autoButton()).toHaveTextContent(/^默认手动体检$/)
  })

  it('英文界面写同一句中性说法', async () => {
    openReal(() => {}, en)
    await act(async () => {})
    fireEvent.click(within(overview()).getByRole('button', { name: /Default auto checkup frequency/ }))
    await act(async () => { fireEvent.click(within(menu()).getByRole('menuitemradio', { name: 'Daily' })) })
    await act(async () => {})
    expect(within(overview()).getByRole('status')).toHaveTextContent('The connection was interrupted. This action may have finished; the page shows the current state.')
    expect(overview()).not.toHaveTextContent('Could not save. Try again.')
  })
})
