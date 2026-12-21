import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION, RETENTION_MS,
  type AutoCheckupFrequency, type CheckupView, type HealthView, type LibraryView, type PendingView, type Scope,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createNavStore, openMemoryPage, type NavTarget } from '../nav.ts'
import { slotCss } from '../styles.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
const DAY = 86_400_000

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const a2 = memory({ id: 'a2', name: 'a2' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })

/** 夹具：app 一条冲突（需处理）、一条提升候选（需处理）、两条建议（建议关注）；全局一条冲突。 */
const items: PendingView['items'] = [
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: 'app 里两条说法相反', left: a1, right: a2 },
  { kind: 'promote-candidate', level: 'your-call', decisionId: 'p1', firstSeenAt: 3, memory: a2 },
  { kind: 'advice', level: 'advice', type: 'stale', memories: [a1] },
  { kind: 'advice', level: 'advice', type: 'expired', memories: [a2] },
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c2', firstSeenAt: 2, summary: '全局两条打架', left: g1, right: g1 },
]
const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', typeLabels: {}, items }
const library: LibraryView = {
  version: GUI_VIEW_VERSION, memoryRoot: '/h/memories', directoryIssues: [],
  layers: [{ layer: GLOBAL, items: [g1] }, { layer: APP, items: [a1, a2] }, { layer: BLOG, items: [b1] }],
}

type ScopeHealth = HealthView['layers'][number]
function healthScope(scope: Scope, total: number, overrides: Partial<ScopeHealth> = {}): ScopeHealth {
  return {
    layer: scope, totalMemories: total, score: 91, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW - DAY, ignored: [],
    deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } }, ...overrides,
  }
}
function health(overrides: { global?: Partial<ScopeHealth>; app?: Partial<ScopeHealth>; blog?: Partial<ScopeHealth> } = {}): HealthView {
  return {
    version: GUI_VIEW_VERSION, governanceEnabled: true,
    layers: [healthScope(GLOBAL, 1, { score: 95, ...overrides.global }), healthScope(APP, 2, overrides.app), healthScope(BLOG, 1, { score: 88, ...overrides.blog })],
  }
}

type ScopeEntry = CheckupView['scopes'][number]
/** 体检视图夹具：每个范围默认普通职责、跟随默认频率、昨天体检过；scopes 按范围键（global 或项目路径）覆盖字段。 */
function checkups({ all = 7, scopes = {} }: { all?: AutoCheckupFrequency; scopes?: Record<string, Partial<ScopeEntry>> } = {}): CheckupView {
  const entry = (scope: Scope): ScopeEntry => ({
    checkupDuty: 'full', scope, isCheckable: true, frequency: all, isOwn: false, lastCheckupAt: NOW - DAY, nextCheckupAt: null, isDue: false,
    isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
    ...scopes[scope.kind === 'global' ? 'global' : scope.workspacePath],
  })
  return { version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: all, allResult: null, model: null, scopes: [entry(GLOBAL), entry(APP), entry(BLOG)] }
}
/** 开了记忆梦境的范围：职责是梦境，上次运行在 run.at。 */
const dreamsOn = (at: number): Partial<ScopeEntry> => ({
  checkupDuty: 'dreams', dreamsCoverage: 'ok', dreams: { enabled: true, isOwn: true, run: { state: 'completed', at } },
})

const views = { pending, library, health: health(), checkups: checkups() }

function open(target: NavTarget | Scope = APP, init: FakeGatewayInit = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, 'view' in target ? target : { view: 'todo', scope: target })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { ...views, ...init.views } })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

const overview = () => screen.getByRole('region', { name: '概况' })
/** 概况里某一格：小标题加内容的文字。 */
const cell = (title: string) => within(overview()).getByText(title, { selector: '.pm-overview-title' }).closest<HTMLElement>('.pm-overview-cell')!
const cellBody = (title: string) => cell(title).querySelector<HTMLElement>('.pm-overview-body')!
/** 格里的灰字（不含粗体那部分）。 */
const softTexts = (el: HTMLElement) => [...el.querySelectorAll('.pm-overview-soft')].map(s => s.textContent)
const markersIn = (el: HTMLElement) => [...el.querySelectorAll('[data-pm-marker]')].map(m => m.getAttribute('data-pm-marker'))
const tabNames = () => screen.getAllByRole('tab').map(tab => tab.textContent)
const head = () => document.querySelector<HTMLElement>('.pm-head')!

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('页签', () => {
  it('五个页签依次是待处理、记忆体检、记忆梦境、记忆查看、最近删除；待处理带严重加需处理的件数，记忆查看带条数，体检和梦境不带数', () => {
    open(APP)
    expect(tabNames()).toEqual(['待处理2', '记忆体检', '记忆梦境', '记忆查看2', '最近删除'])
  })

  it('点「记忆体检」切到体检页，「立即体检」在这一页里', () => {
    const { nav } = open(APP)
    fireEvent.click(screen.getByRole('tab', { name: '记忆体检' }))
    expect(nav.get().view).toBe('checkup')
    expect(within(screen.getByRole('tabpanel')).getByRole('button', { name: '立即体检' })).toBeInTheDocument()
  })
})

describe('标题行', () => {
  it('记忆条数在标题行右侧；标题行里不再有体检按钮和自动体检菜单，页签上方不再有状态条', () => {
    open(APP)
    expect(within(head()).getByText('2 条记忆')).toHaveClass('pm-head-count')
    expect(within(head()).queryByRole('button')).toBeNull()
    expect(screen.queryByRole('region', { name: '记忆状况' })).toBeNull()
  })

  it('「全部」：标题行右侧写范围数和总条数', () => {
    open({ view: 'todo', scope: { kind: 'all' } })
    expect(within(head()).getByText('2 个项目和全局记忆，共 4 条记忆')).toHaveClass('pm-head-count')
  })
})

describe('概况：健康分', () => {
  it('打了分：分档圆点、分数、评语', () => {
    open(APP)
    expect(cellBody('健康分')).toHaveTextContent(/^91 分\s*良好$/)
    expect(markersIn(cellBody('健康分'))).toEqual(['ok'])
  })

  it('有密钥不打分：只写红三角「暂不打分」', () => {
    open(APP, { views: { health: health({ app: { score: null, gate: { secret: true } } }) } })
    expect(cellBody('健康分')).toHaveTextContent(/^暂不打分$/)
    expect(markersIn(cellBody('健康分'))).toEqual(['secret'])
  })

  it('从没体检过：写「还没体检过，体检后打分」，不画圆点', () => {
    open(APP, { views: { health: health({ app: { lastCheckupAt: null } }) } })
    expect(cellBody('健康分')).toHaveTextContent(/^还没体检过，体检后打分$/)
    expect(markersIn(cellBody('健康分'))).toEqual([])
  })

  it('第一次体检没查完：写「体检查完后打分」，不写还没体检过；「全部」里都没查完过时同样', () => {
    const lastResult = { checkupId: 'ck1', by: 'manual' as const, completedAt: NOW - 60 * 60_000, added: { keys: [], pending: 0, advice: 0 }, notes: [{ code: 'model-unavailable' as const }] }
    const base = health({ app: { lastCheckupAt: null } })
    const views = { health: { ...base, layers: base.layers.map(l => ({ ...l, lastCheckupAt: null })) }, checkups: checkups({ all: 'manual', scopes: { '/w/app': { lastCheckupAt: null, lastResult } } }) }
    open(APP, { views })
    expect(cellBody('健康分')).toHaveTextContent(/^体检查完后打分$/)
    cleanup()
    open({ view: 'todo', scope: { kind: 'all' } }, { views })
    expect(cellBody('健康分')).toHaveTextContent(/^体检查完后打分$/)
  })

  it('开了梦境、只有梦境里的体检查成过：顶部格和左栏照常写分数；梦境也没查成过时仍写还没体检过', () => {
    const railRow = (name: string) => within(screen.getByRole('navigation', { name: '范围' })).getByRole('button', { name: new RegExp(`^${name}`) })
    const dreamsOnly = (dreamsCheckedAt: number | undefined) => checkups({ scopes: { '/w/app': { ...dreamsOn(NOW - DAY), lastCheckupAt: null, ...(dreamsCheckedAt === undefined ? {} : { dreamsCheckedAt }) } } })
    const { gateway } = open(APP, { views: { health: health({ app: { lastCheckupAt: null } }), checkups: dreamsOnly(NOW - DAY) } })
    expect(cellBody('健康分')).toHaveTextContent(/^91 分\s*良好$/)
    expect(railRow('app')).toHaveTextContent('91 分')
    act(() => { gateway.setView('checkups', dreamsOnly(undefined)) })
    expect(cellBody('健康分')).toHaveTextContent(/^还没体检过，体检后打分$/)
    expect(railRow('app')).not.toHaveTextContent('91 分')
  })

  it('「全部」：只有梦境里的体检查成过的项目算进分数区间', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, { views: {
      health: health({ app: { lastCheckupAt: null, score: 70 } }),
      checkups: checkups({ scopes: { '/w/app': { ...dreamsOn(NOW - DAY), lastCheckupAt: null, dreamsCheckedAt: NOW - DAY } } }),
    } })
    expect(cellBody('健康分')).toHaveTextContent(/^70–95 分$/)
  })

  it('这个项目没有记忆（体检不查它）：写「暂无记忆」，不画分数圆点', () => {
    const base = health()
    open(APP, { views: {
      health: { ...base, layers: base.layers.filter(l => l.layer.kind === 'global' || l.layer.workspacePath !== '/w/app') },
      checkups: checkups({ scopes: { '/w/app': { isCheckable: false, lastCheckupAt: null } } }),
    } })
    expect(cellBody('健康分')).toHaveTextContent(/^暂无记忆$/)
    expect(markersIn(cellBody('健康分'))).toEqual([])
  })

  it('当前对话的项目连目录都没有（体检视图里没有它）：同样写「暂无记忆」', () => {
    open({ kind: 'workspace', workspacePath: '/w/new' })
    expect(cellBody('健康分')).toHaveTextContent(/^暂无记忆$/)
  })

  it('「全部」有项目不打分：红三角「1 个项目暂不打分」，其余写分数区间', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, { views: { health: health({ app: { score: null, gate: { secret: true } } }) } })
    expect(cellBody('健康分')).toHaveTextContent(/^1 个项目暂不打分\s*其余 88–95 分$/)
    expect(markersIn(cellBody('健康分'))).toEqual(['secret'])
  })

  it('「全部」不打分的里面有全局记忆时写「N 个范围」；只有全局记忆不打分时写「全局记忆暂不打分」', () => {
    const secret = { score: null, gate: { secret: true } }
    const { gateway } = open({ view: 'todo', scope: { kind: 'all' } }, { views: { health: health({ global: secret, app: secret }) } })
    expect(cellBody('健康分')).toHaveTextContent(/^2 个范围暂不打分\s*其余 88 分$/)
    act(() => { gateway.setView('health', health({ global: secret })) })
    expect(cellBody('健康分')).toHaveTextContent(/^全局记忆暂不打分\s*其余 88–91 分$/)
  })

  it('「全部」都打了分：只写分数区间，不画标记', () => {
    open({ view: 'todo', scope: { kind: 'all' } })
    expect(cellBody('健康分')).toHaveTextContent(/^88–95 分$/)
    expect(markersIn(cellBody('健康分'))).toEqual([])
  })
})

describe('概况：待处理', () => {
  it('各档图标加件数，没有的档不写', () => {
    open(APP)
    expect(cellBody('待处理')).toHaveTextContent(/^2\s*需处理\s*2\s*建议关注$/)
    expect(markersIn(cellBody('待处理'))).toEqual(['pending', 'notice'])
  })

  it('有严重的事：红三角在最前', () => {
    open(APP, { views: { pending: { ...pending, items: [{ kind: 'secret', level: 'must-fix', memory: a1 }, ...items] } } })
    expect(cellBody('待处理')).toHaveTextContent(/^1\s*严重\s*2\s*需处理\s*2\s*建议关注$/)
    expect(markersIn(cellBody('待处理'))).toEqual(['secret', 'pending', 'notice'])
  })

  it('三档都没有：写「没有要你决定的事」', () => {
    open(APP, { views: { pending: { ...pending, items: [] } } })
    expect(cellBody('待处理')).toHaveTextContent(/^没有要你决定的事$/)
  })

  it('待处理还在读：写「正在读取…」；读不到：写「读不到」，不当成没有事', () => {
    const { gateway } = open(APP, { views: { pending: { status: 'loading' } } })
    expect(cellBody('待处理')).toHaveTextContent(/^正在读取…$/)
    act(() => { gateway.setView('pending', { status: 'error', message: 'EACCES' }) })
    expect(cellBody('待处理')).toHaveTextContent(/^读不到$/)
    expect(cellBody('待处理')).not.toHaveTextContent('没有要你决定的事')
  })

  it('待决记录没读全：读到的件数照写，后面跟一句件数可能不全；健康分不画表示正常的绿点、不写良好', () => {
    open(APP, { views: { pending: { ...pending, isIncomplete: true } } })
    expect(cellBody('待处理')).toHaveTextContent(/^2\s*需处理\s*2\s*建议关注\s*待处理记录有读不出的，件数可能不全$/)
    expect(cellBody('健康分')).toHaveTextContent(/^91 分$/)
    expect(markersIn(cellBody('健康分'))).toEqual([])
  })

  it('「全部」写合计，同一件事算一次', () => {
    open({ view: 'todo', scope: { kind: 'all' } })
    expect(cellBody('待处理')).toHaveTextContent(/^3\s*需处理\s*2\s*建议关注$/)
  })
})

describe('概况：治理策略', () => {
  it('没开梦境：自动体检的频率和上次体检的日期；频率是按钮，日期不在按钮里', () => {
    open(APP)
    expect(cellBody('治理策略')).toHaveTextContent(/^自动体检\s*每 7 天\s*上次 10 月 16 日$/)
    const button = within(cell('治理策略')).getByRole('button', { name: 'app 的自动体检：每 7 天，跟随默认' })
    expect(button).toHaveAttribute('aria-haspopup', 'menu')
    expect(button).not.toHaveTextContent('上次')
  })

  it('仅手动：粗体写「手动体检」，灰字写上次体检的日期', () => {
    open(APP, { views: { checkups: checkups({ all: 'manual' }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^手动体检\s*上次 10 月 16 日$/)
    expect(softTexts(cellBody('治理策略'))).toEqual(['上次 10 月 16 日'])
  })

  it('仅手动、从没体检过：灰字写「还没体检过」', () => {
    open(APP, { views: { health: health({ app: { lastCheckupAt: null } }), checkups: checkups({ all: 'manual', scopes: { '/w/app': { lastCheckupAt: null } } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^手动体检\s*还没体检过$/)
    expect(softTexts(cellBody('治理策略'))).toEqual(['还没体检过'])
  })

  it('仅手动、只有一次没查完的手动体检（没写完成记录）：写那次的日期，不写还没体检过', () => {
    const lastResult = { checkupId: 'ck1', by: 'manual' as const, completedAt: NOW - 60 * 60_000, added: { keys: [], pending: 0, advice: 0 }, notes: [{ code: 'model-unavailable' as const }] }
    open(APP, { views: { health: health({ app: { lastCheckupAt: null } }), checkups: checkups({ all: 'manual', scopes: { '/w/app': { lastCheckupAt: null, lastResult } } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^手动体检\s*上次 10 月 17 日$/)
  })

  it('开了梦境：记忆梦境已开启和上次运行的日期，没有按钮', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': dreamsOn(NOW - 3 * DAY) } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^记忆梦境\s*已开启 · 上次 10 月 14 日$/)
    expect(within(cell('治理策略')).queryByRole('button')).toBeNull()
  })

  it('梦境正在运行：不把这次的开始时间当成上次', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { ...dreamsOn(0), dreams: { enabled: true, isOwn: true, run: { state: 'running', at: NOW } } } } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^记忆梦境\s*已开启$/)
  })

  it('开了梦境还没运行过：不写上次', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { ...dreamsOn(0), dreams: { enabled: true, isOwn: true, run: { state: 'never' } } } } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^记忆梦境\s*已开启$/)
  })

  it('「全部」默认每 N 天：按钮写「默认自动体检」和频率；没有项目开梦境时不出第二行', () => {
    open({ view: 'todo', scope: { kind: 'all' } })
    expect(cellBody('治理策略')).toHaveTextContent(/^默认自动体检\s*每 7 天$/)
    expect(within(cell('治理策略')).getByRole('button', { name: '自动体检的默认频率：每 7 天' })).toHaveTextContent(/^默认自动体检\s*每 7 天$/)
    expect(cellBody('治理策略').querySelector('.pm-overview-sub')).toBeNull()
  })

  it('「全部」默认仅手动：粗体「默认手动体检」，不跟频率', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, { views: { checkups: checkups({ all: 'manual' }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^默认手动体检$/)
    expect(softTexts(cellBody('治理策略'))).toEqual([])
  })

  it('「全部」有项目开了梦境：第二行灰字写开了梦境的项目数', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, { views: { checkups: checkups({ scopes: { '/w/app': dreamsOn(NOW) } }) } })
    expect(cellBody('治理策略')).toHaveTextContent(/^默认自动体检\s*每 7 天\s*1 个项目已开启记忆梦境$/)
    expect(cellBody('治理策略').querySelector('.pm-overview-sub')).toHaveTextContent(/^1 个项目已开启记忆梦境$/)
  })
})

describe('从设置页的链接跳到治理策略', () => {
  const ALL: NavTarget = { view: 'checkup', scope: { kind: 'all' }, section: 'settings' }
  const button = () => within(cell('治理策略')).getByRole('button')
  const strategyTitle = () => within(cell('治理策略')).getByText('治理策略')

  it('焦点落在频率按钮上，原本就停在这一页、往下滚过也回到顶部；只对那一次导航有效', () => {
    const { nav } = open({ view: 'checkup', scope: { kind: 'all' } })
    const main = document.querySelector<HTMLElement>('.pm-main')!
    main.scrollTop = 400
    act(() => { nav.navigate(ALL) })
    expect(button()).toHaveFocus()
    expect(main.scrollTop).toBe(0)
    act(() => { nav.update({ view: 'todo' }) })
    expect(nav.get().section).toBeUndefined()
  })

  it('从别的页签、别的范围跳来：切到总览的体检页，焦点落在频率按钮上', () => {
    const { nav } = open(APP)
    act(() => { nav.navigate(ALL) })
    expect(screen.getByRole('tab', { name: '记忆体检' })).toHaveAttribute('aria-selected', 'true')
    expect(button()).toHaveAccessibleName(/^自动体检的默认频率/)
    expect(button()).toHaveFocus()
  })

  it('开了梦境的范围没有按钮：焦点落在「治理策略」小标题上', () => {
    open({ view: 'checkup', scope: APP, section: 'settings' }, { views: { checkups: checkups({ scopes: { '/w/app': dreamsOn(NOW) } }) } })
    expect(strategyTitle()).toHaveFocus()
  })

  it('体检视图还在读：先不动焦点，读完落在按钮上', () => {
    const { gateway } = open(ALL, { views: { checkups: { status: 'loading' } } })
    expect(document.body).toHaveFocus()
    act(() => { gateway.setView('checkups', checkups()) })
    expect(button()).toHaveFocus()
  })

  it('体检视图还在读、读完发现开了梦境：落在小标题上', () => {
    const { gateway } = open({ view: 'checkup', scope: APP, section: 'settings' }, { views: { checkups: { status: 'loading' } } })
    expect(document.body).toHaveFocus()
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': dreamsOn(NOW) } })) })
    expect(strategyTitle()).toHaveFocus()
  })
})

describe('概况：读取中和读不到', () => {
  it('健康视图、体检视图还在读：健康分、治理策略写「正在读取…」', () => {
    open(APP, { views: { health: { status: 'loading' }, checkups: { status: 'loading' } } })
    expect(cell('健康分')).toHaveTextContent(/^健康分\s*正在读取…$/)
    expect(cell('治理策略')).toHaveTextContent(/^治理策略\s*正在读取…$/)
  })

  it.each([['出错', { status: 'error', message: 'boom' }], ['没生成', { status: 'missing' }], ['版本过期', { status: 'outdated' }]] as const)('健康视图、体检视图%s：写「读不到」，不一直写正在读取', (_label, state) => {
    open(APP, { views: { health: state, checkups: state } })
    expect(cell('健康分')).toHaveTextContent(/^健康分\s*读不到$/)
    expect(cell('治理策略')).toHaveTextContent(/^治理策略\s*读不到$/)
  })
})

describe('窄宽度', () => {
  const css = slotCss('page')
  it('主区 640 以下概况三格上下排、格间改横线；页签横向滚动', () => {
    const narrow = css.slice(css.indexOf('@container pm-main (max-width: 640px)'))
    expect(narrow).toMatch(/\.pm-overview \{[^}]*flex-direction: column/)
    expect(narrow).toMatch(/\.pm-overview-cell \+ \.pm-overview-cell \{[^}]*border-top:/)
    expect(narrow).toMatch(/\.pm-main > \.pm-tabs \{[^}]*overflow-x: auto/)
    // 主区是内滚的竖排 flex：页签条带了横向滚动后不能被压扁
    expect(narrow).toMatch(/\.pm-main > \.pm-tabs \{[^}]*flex-shrink: 0/)
  })
})
