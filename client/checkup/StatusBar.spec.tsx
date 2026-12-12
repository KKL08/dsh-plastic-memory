import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION, pendingItemKey,
  type AutoCheckupFrequency, type CheckupResult, type CheckupView, type HealthView, type LibraryView, type MemoryCommandResult, type PendingView, type Scope, RETENTION_MS,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { PROBE_INCOMPLETE, type MemoryGateway } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createNavStore, openMemoryPage, type NavTarget } from '../nav.ts'
import { gatewayViaChannel, gatewayViaCommand, memory, NOW, PING_OK, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { FLASH_MS } from '../library/shared.tsx'
import { useCheckupRuns } from './runs.ts'
import { causeText } from './cause.ts'
import { StatusBar } from './StatusBar.tsx'
import { StatusCard, summarize } from '../settings/StatusCard.tsx'
import { coverageParts } from './coverage.ts'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
const DAY = 86_400_000
const HOUR = 3_600_000

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const g2 = memory({ id: 'g2', name: 'g2', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const a2 = memory({ id: 'a2', name: 'a2' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })

/** 夹具：全局和 app 之间一条冲突、两条全局记忆之间一条冲突、app 一条提升候选；建议整理 app 两条。 */
const items: PendingView['items'] = [
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: '全局和 app 说法相反', left: g1, right: a1 },
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c2', firstSeenAt: 2, summary: '两条全局记忆打架', left: g1, right: g2 },
  { kind: 'promote-candidate', level: 'your-call', decisionId: 'p1', firstSeenAt: 3, memory: a2 },
  { kind: 'advice', level: 'advice', type: 'stale', memories: [a1] },
  { kind: 'advice', level: 'advice', type: 'expired', memories: [a2] },
]
const KEY = {
  c1: pendingItemKey(items[0]!), c2: pendingItemKey(items[1]!), p1: pendingItemKey(items[2]!),
  stale: pendingItemKey(items[3]!), expired: pendingItemKey(items[4]!),
}
const TITLE = { c1: '全局和 app 说法相反', c2: '两条全局记忆打架', p1: '这条适合所有项目', stale: '很久没确认', expired: '已过有效期' }

const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', typeLabels: {}, items }
const library: LibraryView = {
  version: GUI_VIEW_VERSION, memoryRoot: '/h/memories', directoryIssues: [],
  layers: [{ layer: GLOBAL, items: [g1, g2] }, { layer: APP, items: [a1, a2] }, { layer: BLOG, items: [b1] }],
}

type Deductions = HealthView['layers'][number]['deductions']
const NO_DEDUCTIONS: Deductions = { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } }

function healthScope(scope: Scope, total: number, overrides: Partial<HealthView['layers'][number]> = {}): HealthView['layers'][number] {
  return {
    layer: scope, totalMemories: total, score: 90, tier: 'green', gate: { secret: false }, issues: [],
    lastCheckupAt: NOW - DAY, ignored: [], deductions: NO_DEDUCTIONS, ...overrides,
  }
}
function health({ governanceEnabled = true, app = {} }: { governanceEnabled?: boolean; app?: Partial<HealthView['layers'][number]> } = {}): HealthView {
  return { version: GUI_VIEW_VERSION, governanceEnabled, layers: [healthScope(GLOBAL, 2), healthScope(APP, 2, app), healthScope(BLOG, 1)] }
}

type ScopeEntry = CheckupView['scopes'][number]
function result(overrides: Partial<CheckupResult> = {}): CheckupResult {
  return { checkupId: 'ck1', by: 'manual', completedAt: NOW - HOUR, added: { keys: [], pending: 0, advice: 0 }, notes: [], ...overrides }
}
/** 体检视图夹具：每个范围默认普通职责、仅手动、昨天体检过；scopes 按范围键（global 或项目路径）覆盖字段。 */
function checkups({ all = 'manual', scopes = {}, allResult = null, governanceEnabled = true }: {
  all?: AutoCheckupFrequency
  scopes?: Record<string, Partial<ScopeEntry>>
  allResult?: CheckupResult | null
  governanceEnabled?: boolean
} = {}): CheckupView {
  const entry = (scope: Scope): ScopeEntry => ({
    checkupDuty: 'full', scope, isCheckable: true, frequency: all, isOwn: false, lastCheckupAt: NOW - DAY, nextCheckupAt: null, isDue: false,
    isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
    ...scopes[scope.kind === 'global' ? 'global' : scope.workspacePath],
  })
  return { version: GUI_VIEW_VERSION, governanceEnabled, defaultFrequency: all, allResult, model: null, scopes: [entry(GLOBAL), entry(APP), entry(BLOG)] }
}

const views = { pending, library, health: health(), checkups: checkups() }

/** 打开记忆页：给范围就落在它的记忆体检视图（状态条在那一页）。 */
function open(target: NavTarget | Scope = APP, init: FakeGatewayInit = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, 'view' in target ? target : { view: 'checkup', scope: target })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { ...views, ...init.views } })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

const bar = () => screen.getByRole('region', { name: '记忆状况' })
const lines = () => [...bar().querySelectorAll('p')].map(p => p.textContent)
const second = () => bar().querySelector<HTMLElement>('.pm-status-meta')!
const live = () => bar().querySelector<HTMLElement>('[aria-live]')!
const rail = () => within(screen.getByRole('navigation', { name: '范围' }))
const pick = (name: string) => { fireEvent.click(rail().getByRole('button', { name: new RegExp(`^${name}`) })) }
const tab = (name: RegExp) => screen.getByRole('tab', { name })
const panel = () => screen.getByRole('tabpanel')
const rowOf = (title: string) => within(panel()).getByText(title).closest<HTMLElement>('.pm-pending-row')!
const isNew = (title: string) => within(rowOf(title)).queryByText('新') !== null
/** 组里卡片标题的顺序。 */
const groupTitles = (group: string) => {
  const section = within(panel()).getByRole('heading', { level: 2, name: new RegExp(`^${group}`) }).closest('section')!
  return [...section.querySelectorAll('.pm-pending-row')].map(row => row.querySelector('h3')?.textContent)
}

function deferred() {
  let resolve!: (r: MemoryCommandResult) => void
  const promise = new Promise<MemoryCommandResult>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  localStorage.clear()
})
afterEach(() => {
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('状态条第二行', () => {
  it('条数 · 上次体检 · 下次自动体检 · 分数怎么来的', () => {
    open(APP, { views: { checkups: checkups({ all: 7, scopes: { '/w/app': { nextCheckupAt: NOW + 6 * DAY } } }) } })
    expect(second()).toHaveTextContent(/^2 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*下次自动体检 10 月 23 日 10:00 后\s*·\s*分数怎么来的$/)
  })

  it('仅手动时不写下次；已到期写「自动体检已到期，马上在后台查」', () => {
    const { gateway } = open(APP)
    expect(second()).toHaveTextContent(/^2 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*分数怎么来的$/)
    act(() => { gateway.setView('checkups', checkups({ all: 1, scopes: { '/w/app': { isDue: true, nextCheckupAt: NOW } } })) })
    expect(second()).toHaveTextContent(/上次体检 10 月 16 日\s*·\s*自动体检已到期，马上在后台查\s*·/)
  })

  it('从没体检过：不写上次体检，也没有「分数怎么来的」', () => {
    open(APP, {
      views: { health: health({ app: { lastCheckupAt: null } }), checkups: checkups({ scopes: { '/w/app': { lastCheckupAt: null } } }) },
    })
    expect(second()).toHaveTextContent(/^2 条记忆$/)
    // 首行没有标记：下面几行不再缩进去对一个不存在的标记
    expect(screen.getByRole('region', { name: '记忆状况' })).toHaveClass('pm-status--plain')
  })

  it('「分数怎么来的」展开三行里只列扣分不为 0 的项，写扣几分和包括哪些问题', () => {
    const deductions: Deductions = {
      rule: { points: 3.5, types: ['expired', 'bloat'] },
      content: { points: 0, types: [] },
      freshness: { points: 2, types: ['stale'] },
    }
    open(APP, { views: { health: health({ app: { deductions, score: 94.5 } }) } })
    const toggle = within(bar()).getByRole('button', { name: /分数怎么来的/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const list = within(bar()).getByRole('list', { name: '分数怎么来的' })
    expect(within(list).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '规则检查扣 3.5 分：已过有效期、内容过长',
      '新鲜度扣 2 分：很久没确认',
    ])
  })

  it('三项都是 0 写「没有扣分」', () => {
    open(APP)
    fireEvent.click(within(bar()).getByRole('button', { name: /分数怎么来的/ }))
    expect(within(bar()).getByRole('list', { name: '分数怎么来的' })).toHaveTextContent('没有扣分')
  })

  it('有密钥不打分时没有「分数怎么来的」', () => {
    open(APP, { views: { health: health({ app: { score: null, gate: { secret: true } } }) } })
    expect(within(bar()).queryByRole('button', { name: /分数怎么来的/ })).toBeNull()
  })
})

describe('「全部记忆总览」的状态条', () => {
  it('不打总分；首行写哪些范围要处理，第二行写范围数、总条数、最近一次体检', () => {
    open({ view: 'checkup', scope: { kind: 'all' } })
    expect(lines()[0]).toMatch(/^全局记忆有事等你决定\s*·\s*app 有事等你决定$/)
    expect(bar()).not.toHaveTextContent(/\d+ 分/)
    expect(second()).toHaveTextContent(/^2 个项目和全局记忆，共 5 条记忆\s*·\s*上次体检 10 月 16 日$/)
    expect(bar().querySelector('.pm-marker')).toHaveClass('pm-marker--pending')
  })

  it('有密钥的范围写「有密钥要先处理」，标记取红三角；都没有事时写「没有要你决定的事」、绿圆点', () => {
    const secret: PendingView['items'] = [{ kind: 'secret', level: 'must-fix', memory: b1 }, ...items]
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { pending: { ...pending, items: secret } } })
    expect(lines()[0]).toMatch(/^全局记忆有事等你决定\s*·\s*app 有事等你决定\s*·\s*blog 有密钥要先处理$/)
    expect(bar().querySelector('.pm-marker')).toHaveAttribute('data-pm-marker', 'secret')
    act(() => { gateway.setView('pending', { ...pending, items: [] }) })
    expect(lines()[0]).toBe('没有要你决定的事')
    expect(bar().querySelector('.pm-marker')).toHaveClass('pm-marker--ok')
  })

  it('第二行的自动体检概况：没有单独设置写「每 7 天自动体检全部记忆」；有单独设置写哪些；全是仅手动且没有单独设置不写', () => {
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ all: 7 }) } })
    expect(second()).toHaveTextContent(/上次体检 10 月 16 日\s*·\s*每 7 天自动体检全部记忆$/)
    act(() => { gateway.setView('checkups', checkups({ all: 7, scopes: { '/w/app': { isOwn: true, frequency: 1 } } })) })
    expect(second()).toHaveTextContent(/·\s*每 7 天自动体检，app 单独设置$/)
    act(() => { gateway.setView('checkups', checkups({ scopes: { global: { isOwn: true, frequency: 1 }, '/w/app': { isOwn: true, frequency: 3 } } })) })
    expect(second()).toHaveTextContent(/·\s*默认仅手动，全局记忆、app 单独设置$/)
    act(() => { gateway.setView('checkups', checkups()) })
    expect(second()).toHaveTextContent(/^2 个项目和全局记忆，共 5 条记忆\s*·\s*上次体检 10 月 16 日$/)
  })

  it('记忆删光的项目（不可体检）不进第二行：不写它的单独设置，也不拿它的体检时间当最近一次', () => {
    const OLD: Scope = { kind: 'workspace', workspacePath: '/w/old' }
    const withOld = (base: CheckupView): CheckupView => ({
      ...base,
      scopes: [...base.scopes, { ...base.scopes[1]!, scope: OLD, isCheckable: false, isOwn: true, frequency: 1, lastCheckupAt: NOW - HOUR }],
    })
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: withOld(checkups({ all: 7 })) } })
    expect(second()).toHaveTextContent(/^2 个项目和全局记忆，共 5 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*每 7 天自动体检全部记忆$/)
    expect(second()).not.toHaveTextContent('old')
    // 可体检的项目照常：单独设置写出来，更晚的体检时间当最近一次
    act(() => { gateway.setView('checkups', withOld(checkups({ all: 7, scopes: { '/w/app': { isOwn: true, frequency: 3, lastCheckupAt: NOW - HOUR } } }))) })
    expect(second()).toHaveTextContent(/上次体检 10 月 17 日\s*·\s*每 7 天自动体检，app 单独设置$/)
    expect(second()).not.toHaveTextContent('old')
  })
})

describe('体检在配置文件里关闭', () => {
  it('项目：状态条只写条数，不打分、不写上次和下次体检', () => {
    open(APP, { views: { health: health({ governanceEnabled: false }), checkups: checkups({ governanceEnabled: false, all: 7 }) } })
    expect(lines()).toEqual(['2 条记忆'])
  })

  it('「全部记忆总览」：只写范围数和总条数', () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { health: health({ governanceEnabled: false }), checkups: checkups({ governanceEnabled: false, all: 7 }) } })
    expect(lines()).toEqual(['2 个项目和全局记忆，共 5 条记忆'])
  })
})

describe('结果行：进行中', () => {
  it('本窗口发起的：写「正在体检 app 的记忆，可以先做别的」；结果行带 aria-live', async () => {
    const run = deferred()
    open(APP, { respond: () => run.promise })
    expect(live()).toHaveAttribute('aria-live', 'polite')
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    expect(live()).toHaveTextContent('正在体检 app 的记忆，可以先做别的')
    await act(async () => { run.resolve({ ok: true, cmd: 'scan' }) })
    expect(live()).not.toHaveTextContent('正在体检')
  })

  it('自动体检或别的窗口在查（视图里进行中）：同样写；「全部记忆总览」写正在体检谁；本窗口发起「全部记忆总览」写全部记忆', () => {
    const { gateway } = open(GLOBAL, { views: { checkups: checkups({ scopes: { global: { isInProgress: true } } }) } })
    expect(live()).toHaveTextContent('正在体检全局记忆，可以先做别的')
    pick('全部记忆总览')
    expect(live()).toHaveTextContent('正在体检全局记忆，可以先做别的')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isInProgress: true } } })) })
    expect(live()).toHaveTextContent('正在体检 app 的记忆，可以先做别的')
  })

  it('范围被记忆梦境占着（视图里进行中、梦境正在运行）：写「记忆梦境正在运行」，不写正在体检', () => {
    const dreams = { enabled: true, isOwn: false, run: { state: 'running' as const, at: NOW } }
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { isInProgress: true, dreams } } }) } })
    expect(live()).toHaveTextContent('记忆梦境正在运行')
    expect(live()).not.toHaveTextContent('正在体检')
  })

  it('本窗口发起「全部记忆总览」：写「正在体检全部记忆」', () => {
    const run = deferred()
    open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => run.promise })
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    expect(live()).toHaveTextContent('正在体检全部记忆，可以先做别的')
  })
})

describe('结果行：体检完成', () => {
  it('写新增几条等你决定、几条可以整理（链接），用量；说明各占一行', () => {
    const last = result({
      added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 }, usageTokens: 3120,
      notes: [{ code: 'semantic-batched' }, { code: 'baseline-truncated' }],
    })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    const rows = [...live().querySelectorAll('p')].map(p => p.textContent)
    expect(rows[0]).toMatch(/^体检完成：新增 1 条等你决定 ›\s*·\s*新增 1 条可以整理 ›\s*·\s*本次用了约 3,120 token$/)
    expect(rows.slice(1)).toEqual([
      '记忆较多，分批检查，不同批之间的冲突和重复可能查不出。',
      '指令文件未读全或规则超过发送上限，只对照了其中一部分。',
    ])
    expect(within(live()).getByRole('button', { name: '新增 1 条等你决定 ›' })).toBeInTheDocument()
  })

  it('选的模型用不了、这次改用默认模型：单独一行说明', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ by: 'auto', modelFallback: { reason: 'model-gone' } }) } } }) } })
    const rows = [...live().querySelectorAll('p')].map(p => p.textContent)
    expect(rows.slice(1)).toEqual(['选的模型现在用不了，这次改用了默认模型。'])
    expect(createTranslator(en)('checkup.result.note.modelFallback')).toBe('The chosen model is unavailable right now, so this checkup used the default model.')
  })

  it('为 0 的段省略，都为 0 写「没有发现新问题」；宿主没报用量不写；自动体检写「自动体检完成」', () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ added: { keys: [KEY.expired], pending: 0, advice: 1 } }) } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：新增 1 条可以整理 ›$/)
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', by: 'auto' }) } } })) })
    expect(live()).toHaveTextContent(/^自动体检完成：没有发现新问题$/)
  })

  it('内容检查没做完、模型用不了：说明写原因', () => {
    const last = result({
      notes: [
        { code: 'semantic-failed', cause: { kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429' } },
        { code: 'model-unavailable', cause: { kind: 'model-error', hostCode: 'ACCOUNT_SIGN_IN_REQUIRED' } },
      ],
    })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    const rows = [...live().querySelectorAll('p')].map(p => p.textContent)
    expect(rows.slice(1)).toEqual([
      '内容检查没有完成（请求太频繁，被限流了），这次只更新了规则检查。',
      '内容检查没有做：模型现在用不了（账号没登录），这次只更新了规则检查。',
    ])
  })

  it('读取指令文件失败：手动、自动体检都说一句，有原因时放进 title', () => {
    const MISSING = '这次没能读取指令文件，没有检查记忆和它的冲突。'
    const notes: CheckupResult['notes'] = [{ code: 'baseline-missing', cause: { kind: 'error', message: 'EACCES: permission denied' } }]
    const { gateway } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ by: 'auto', notes }) } } }) } })
    const lines = () => [...live().querySelectorAll('p')]
    expect(lines().map(p => p.textContent)).toEqual(['自动体检完成：没有发现新问题', MISSING])
    expect(lines()[1]).toHaveAttribute('title', 'EACCES: permission denied')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', notes: [{ code: 'baseline-missing' }] }) } } })) })
    expect(lines().map(p => p.textContent)).toEqual(['体检完成：没有发现新问题', MISSING])
    expect(lines()[1]).not.toHaveAttribute('title')
    // 「全部」体检里几个项目都读不到（原因各不相同）：只说一句，title 取第一个原因
    const twice: CheckupResult['notes'] = [{ code: 'baseline-missing', cause: { kind: 'error', message: 'EACCES' } }, { code: 'baseline-missing', cause: { kind: 'error', message: 'EIO' } }]
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck3', notes: twice }) } } })) })
    expect(lines().map(p => p.textContent)).toEqual(['体检完成：没有发现新问题', MISSING])
    expect(lines()[1]).toHaveAttribute('title', 'EACCES')
  })

  it('看过这个范围的处理视图后，离开再回来结果行收起；没看过处理视图的不收', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    const { nav } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    expect(live()).toHaveTextContent('体检完成')
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('体检完成')
    act(() => { nav.update({ view: 'todo' }) })
    // 同一个范围里待处理 → 记忆查看 → 记忆体检不算离开（结果行在记忆体检页签里）
    fireEvent.click(tab(/记忆查看/))
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('体检完成')
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('体检完成')
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent(/^$/)
    expect(second()).toHaveTextContent('上次体检 10 月 16 日')
  })
  it('本窗口正在体检这个范围时去待处理不算看过结果行；体检设置关了也不记', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    const run = deferred()
    const withLast = { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) }
    open(APP, { views: withLast, respond: () => run.promise })
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('正在体检 app 的记忆')
    cleanup()
    open({ view: 'todo', scope: APP }, { views: { ...withLast, health: health({ governanceEnabled: false }), checkups: checkups({ governanceEnabled: false, scopes: { '/w/app': { lastResult: last } } }) } })
    pick('全局记忆')
    pick('app')
    cleanup()
    open(APP, { views: withLast })
    expect(live()).toHaveTextContent('体检完成')
  })
})

describe('「新」', () => {
  const last = result({ added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 } })
  const withResult = { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } }

  it('最近一次体检新增的条目带「新」、排在组内最前；同一范围里切视图仍在，换范围再回来就不再标', () => {
    open({ view: 'todo', scope: APP }, withResult)
    expect(groupTitles('需处理')).toEqual([TITLE.p1, TITLE.c1])
    expect(groupTitles('建议关注')).toEqual([TITLE.expired, TITLE.stale])
    expect(isNew(TITLE.p1)).toBe(true)
    expect(isNew(TITLE.expired)).toBe(true)
    expect(isNew(TITLE.c1)).toBe(false)
    fireEvent.click(tab(/记忆查看/))
    fireEvent.click(tab(/处理/))
    expect(isNew(TITLE.p1)).toBe(true)
    expect(groupTitles('需处理')).toEqual([TITLE.p1, TITLE.c1])
    pick('全局记忆')
    pick('app')
    expect(isNew(TITLE.p1)).toBe(false)
    expect(groupTitles('需处理')).toEqual([TITLE.c1, TITLE.p1])
  })

  it('一条新条目在「全部记忆总览」里也标；在哪里显示过都算', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, withResult)
    expect(isNew(TITLE.p1)).toBe(true)
    pick('app')
    expect(isNew(TITLE.p1)).toBe(false)
  })

  it('浏览器本地存储不可用时照常显示「新」', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    open({ view: 'todo', scope: APP }, withResult)
    expect(isNew(TITLE.p1)).toBe(true)
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('体检完成')
  })

  it('本地记录只留体检视图里还在的那几次体检', () => {
    const { gateway } = open({ view: 'todo', scope: APP }, withResult)
    const stored = () => JSON.parse(localStorage.getItem('dsh-plastic-memory.gui.checkupSeen')!) as { checkups: Array<{ id: string }> }
    expect(stored().checkups.map(c => c.id)).toEqual(['ck1'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', added: { keys: [KEY.c1], pending: 1, advice: 0 } }) } } })) })
    expect(stored().checkups.map(c => c.id)).toEqual(['ck2'])
  })
})

describe('结果行的链接', () => {
  const last = result({ added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 } })
  const withResult = { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } }

  it('「新增 N 条等你决定 ›」切到处理视图，第一条带「新」的条目滚到视野中间、闪一次并接住焦点', () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 条等你决定 ›' }))
    expect(tab(/处理/)).toHaveAttribute('aria-selected', 'true')
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash')
    expect(rowOf(TITLE.p1)).toHaveFocus()
    expect(scroll).toHaveBeenCalledWith({ block: 'center' })
  })

  it('「新增 N 条可以整理 ›」跳到可以整理里第一条带「新」的', () => {
    Element.prototype.scrollIntoView = vi.fn()
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 条可以整理 ›' }))
    expect(rowOf(TITLE.expired)).toHaveClass('pm-flash')
  })

  it('系统减弱动态效果时不闪，改成焦点描边', () => {
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }))
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 条等你决定 ›' }))
    expect(rowOf(TITLE.p1)).not.toHaveClass('pm-flash')
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash-ring')
    expect(rowOf(TITLE.p1)).toHaveFocus()
  })

  it('减弱动态效果时描边跟着焦点走：闪烁时长过了仍在，焦点离开才去掉', () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(NOW)
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }))
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 条等你决定 ›' }))
    act(() => { vi.advanceTimersByTime(FLASH_MS + 100) })
    expect(rowOf(TITLE.p1)).toHaveFocus()
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash-ring')
    act(() => { tab(/^待处理/).focus() })
    expect(rowOf(TITLE.p1)).not.toHaveClass('pm-flash-ring')
  })

  it('项目体检顺带发现的全局新增另写「全局记忆新增 N 条 ›」，点了切到全局并看到这条带「新」', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const withGlobal = result({ added: { keys: [], pending: 0, advice: 0 }, globalAdded: { keys: [KEY.c2], pending: 1, advice: 0 } })
    const { nav } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: withGlobal } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：全局记忆新增 1 条 ›$/)
    expect(within(panel()).queryByText(TITLE.c2)).toBeNull()
    fireEvent.click(within(live()).getByRole('button', { name: '全局记忆新增 1 条 ›' }))
    expect(nav.get().scope).toEqual(GLOBAL)
    expect(isNew(TITLE.c2)).toBe(true)
    expect(rowOf(TITLE.c2)).toHaveClass('pm-flash')
  })
})

describe('结果行：自动体检没做完、模型用不了', () => {
  it('没做完写原因和什么时候再试；连续失败到上限时写「下次 {时间}」', () => {
    const { gateway } = open(APP, {
      views: { checkups: checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure: { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 Too Many Requests' } } } } }) },
    })
    expect(live()).toHaveTextContent('自动体检没做完：请求太频繁，被限流了。10 月 17 日 11:00 后再试')
    expect(live().querySelector('p')).toHaveAttribute('title', '429 Too Many Requests')
    // 第二行不再说马上在后台查
    expect(second()).not.toHaveTextContent('已到期')
    act(() => {
      gateway.setView('checkups', checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure: { count: 3, retryAt: NOW + 7 * DAY, isRetryLimitReached: true, cause: { kind: 'unparseable' } } } } }))
    })
    expect(live()).toHaveTextContent('自动体检没做完：模型的回复读不出结果。下次 10 月 24 日 10:00')
    // 改成仅手动：不再自动重试，不写什么时候再试
    act(() => {
      gateway.setView('checkups', checkups({ scopes: { '/w/app': { failure: { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'unparseable' } } } } }))
    })
    expect(live()).not.toHaveTextContent('自动体检没做完')
  })

  it('设置里存的模型选择读不出：原因写成界面文案（中英各一版），不只给服务端原话', () => {
    const failure = { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'error' as const, code: 'selection-unreadable' as const, message: '设置里为体检选的模型读不出来' } }
    open(APP, { views: { checkups: checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure } } }) } })
    expect(live()).toHaveTextContent('自动体检没做完：设置里保存的模型选择读不出，到设置页重新选一次就能恢复。10 月 17 日 11:00 后再试')
    const enT = createTranslator(en)
    expect(causeText(failure.cause, enT)).toBe("the model choice saved in settings couldn't be read; choose again on the Settings page to fix it")
  })

  it('不认识的原因码（以后版本写的）：当作没有，照 kind 写说明', () => {
    const t = createTranslator(en)
    expect(causeText({ kind: 'unparseable', code: 'later-version-cause' }, t)).toBe(causeText({ kind: 'unparseable' }, t))
  })

  it('默认模型用不了：写「默认模型现在用不了（原因），自动体检先暂停。」；仅手动的范围不写', () => {
    const { gateway } = open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'ACCOUNT_SIGN_IN_REQUIRED' } } } }) },
    })
    expect(live()).toHaveTextContent('默认模型现在用不了（账号没登录），自动体检先暂停。')
    act(() => { gateway.setView('checkups', checkups({ all: 1, scopes: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } })) })
    expect(live()).toHaveTextContent('默认模型现在用不了（dsh 还没有可用的默认模型），自动体检先暂停。')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } })) })
    expect(live()).toHaveTextContent(/^$/)
  })
  it('体检选的模型用不了：写「体检用的模型现在用不了（原因），自动体检先暂停。」，不说默认模型', () => {
    open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'AUTH', isSelectedModel: true } } } }) },
    })
    expect(live()).toHaveTextContent('体检用的模型现在用不了（API key 无效或没有权限），自动体检先暂停。')
    expect(live()).not.toHaveTextContent('默认模型')
  })

  it('提供方已不在（NO_ADAPTER）：原因写「提供方已不在」，不落到笼统的模型调用出错', () => {
    open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'NO_ADAPTER', isSelectedModel: true } } } }) },
    })
    expect(live()).toHaveTextContent('体检用的模型现在用不了（提供方已不在），自动体检先暂停。')
  })

  it('英文文案同一口径', () => {
    const enT = createTranslator(en)
    expect(enT('checkup.result.modelUnavailable.selected', { cause: 'x' })).toBe('The model for checkups is unavailable right now (x), so auto checkups are paused.')
    expect(enT('checkup.cause.noAdapter')).toBe('the provider has been removed')
  })
})

describe('结果行：没有宿主原话', () => {
  it('key 被拒（AUTH）不带原话：正文照常按码写原因，不出悬停提示', () => {
    open(APP, { views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'AUTH' } } } }) } })
    const line = live().querySelector('p')!
    expect(line).toHaveTextContent('默认模型现在用不了')
    expect(line).not.toHaveAttribute('title')
  })
})

describe('结果行：手动体检没做成', () => {
  it('拿不到模型：写原因和「可以在对话里让 agent 体检」；再体检一次就收起', async () => {
    let answer: MemoryCommandResult = { ok: false, cmd: 'scan', code: 'llm-unavailable' }
    open(APP, { respond: () => answer })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('这次没能体检：拿不到体检用的模型（所选模型或默认模型现在用不了）。可以在设置里选一个可用模型，或者在对话里让 agent 体检。')
    answer = { ok: true, cmd: 'scan' }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).not.toHaveTextContent('没能体检')
  })

  it('失败之后这个范围在别处体检成功（视图里出现更晚的上次体检或结果）：失败行收起；更早的完成不算', async () => {
    const { gateway } = open(APP, { respond: () => ({ ok: false, cmd: 'scan', code: 'llm-unavailable' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('这次没能体检')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastCheckupAt: NOW - HOUR } } })) })
    expect(live()).toHaveTextContent('这次没能体检')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastCheckupAt: NOW + 1000 } } })) })
    expect(live()).not.toHaveTextContent('这次没能体检')
  })

  it('「全部记忆总览」失败之后，视图里出现更晚的「全部记忆总览」结果：失败行收起', async () => {
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => ({ ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('体检没有完成：磁盘满了')
    act(() => { gateway.setView('checkups', checkups({ allResult: result({ checkupId: 'ck9', completedAt: NOW + 1000 }) })) })
    expect(live()).not.toHaveTextContent('体检没有完成')
  })

  it('设置里存的模型选择读不出：按码写本地说法，不写服务端原话', async () => {
    open(APP, { respond: () => ({ ok: false, cmd: 'scan', code: 'selection-unreadable', detail: '设置里为体检选的模型读不出来，这次没有调用模型' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('这次没能体检：设置里保存的模型选择读不出，到设置页重新选一次就能恢复。')
    expect(live()).not.toHaveTextContent('选的模型读不出来')
  })

  it('设置里存的模型选择读不出：英文界面写英文', async () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views,
      respond: () => ({ ok: false, cmd: 'scan', code: 'selection-unreadable', detail: '设置里为体检选的模型读不出来，这次没有调用模型' }),
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Check now/ })) })
    const status = screen.getByRole('region', { name: 'Memory status' })
    expect(status.querySelector('[aria-live]')).toHaveTextContent("Could not run the checkup: the model choice saved in settings couldn't be read. Choose again on the Settings page to fix it.")
  })

  it('别的错误写宿主原话', async () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => ({ ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('体检没有完成：磁盘满了')
  })
})

describe('「全部记忆总览」的结果行', () => {
  it('显示「全部记忆总览」手动体检的结果；另有没看过的自动体检结果时加一行按范围合计；看过后离开再回来收起', () => {
    const allResult = result({ checkupId: 'ck-all', added: { keys: [KEY.c1, KEY.p1], pending: 2, advice: 0 } })
    const auto = (id: string, pendingN: number, advice: number) => result({ checkupId: id, by: 'auto', added: { keys: [], pending: pendingN, advice } })
    open({ view: 'checkup', scope: { kind: 'all' } }, {
      views: { checkups: checkups({ allResult, scopes: { global: { lastResult: auto('ck-g', 1, 0) }, '/w/blog': { lastResult: auto('ck-b', 1, 2) } } }) },
    })
    const rows = () => [...live().querySelectorAll('p')].map(p => p.textContent)
    expect(rows()[0]).toMatch(/^体检完成：新增 2 条等你决定 ›$/)
    expect(rows()[1]).toMatch(/^自动体检新增 2 条等你决定 ›\s*·\s*2 条可以整理 ›$/)
    // 在待处理页签看过才算看过
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    pick('全局记忆')
    pick('全部记忆总览')
    expect(rows()).toEqual([])
  })

  it('指令文件被截断：「全部记忆总览」和单个项目的结果都写同一句', () => {
    const notes: CheckupResult['notes'] = [{ code: 'baseline-truncated' }]
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: result({ checkupId: 'ck-all', notes }) }) } })
    expect([...live().querySelectorAll('p')].map(p => p.textContent).slice(1)).toEqual(['指令文件未读全或规则超过发送上限，只对照了其中一部分。'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck-app', notes }) } } })) })
    pick('app')
    expect([...live().querySelectorAll('p')].map(p => p.textContent).slice(1)).toEqual(['指令文件未读全或规则超过发送上限，只对照了其中一部分。'])
  })

  it('自动体检的结果同样带「新」；在那个范围看过了，「全部记忆总览」里不再合计', () => {
    const auto = result({ checkupId: 'ck-a', by: 'auto', added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: auto } } }) } })
    expect(live()).toHaveTextContent('自动体检完成：新增 1 条等你决定 ›')
    fireEvent.click(tab(/处理/))
    expect(isNew(TITLE.p1)).toBe(true)
    pick('全部记忆总览')
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent(/^$/)
  })
})

describe('英文界面', () => {
  it('第二行、结果行和「新」用英文', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 }, globalAdded: { keys: [KEY.c2], pending: 1, advice: 0 }, usageTokens: 900 })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app',
      views: { ...views, checkups: checkups({ all: 7, scopes: { '/w/app': { nextCheckupAt: NOW + 6 * DAY, lastResult: last } } }) },
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    const status = screen.getByRole('region', { name: 'Memory status' })
    expect(status.querySelector('.pm-status-meta')).toHaveTextContent(/^2 memories\s*·\s*Last checkup Oct 16\s*·\s*Next auto checkup after Oct 23, 10:00\s*·\s*How the score is made$/)
    expect(status.querySelector('[aria-live]')).toHaveTextContent(/^Checkup finished: 1 new waiting on you ›\s*·\s*1 new in global memories ›\s*·\s*Used about 900 tokens this time$/)
    fireEvent.click(tab(/^To do/))
    expect(within(rowOf('This fits every project')).getByText('New')).toBeInTheDocument()
  })
})

describe('动效', () => {
  it('分数放在滚动数字里，体检改了分数时跟着换；结果行挂上后才标 data-live（之后出现的行才淡入）', () => {
    const { gateway } = open(APP)
    const roll = () => bar().querySelector<HTMLElement>('.pm-roll')!
    expect(roll().firstElementChild).toHaveTextContent(/^90$/)
    act(() => { gateway.setView('health', health({ app: { score: 76 } })) })
    expect(roll().firstElementChild).toHaveTextContent(/^76$/)
    expect(live()).toHaveAttribute('data-live')
  })
})

describe('结果行：手动体检什么都没执行（真网关，只假宿主的传输）', () => {

  /** 记忆页里的那一份：标题行发起、状态条读同一个 useCheckupRuns。 */
  function Bar() {
    const runs = useCheckupRuns({ kind: 'ready', sessionId: 's1', cwd: '/w/app' }, checkups())
    return (
      <>
        <button type="button" onClick={() => { runs.run(APP) }}>立即体检</button>
        <StatusBar
          scope={APP} nav={createNavStore()} runs={runs} seen={{ checkups: [] }} health={health()} checkups={checkups()}
          isGovernanceEnabled memoryCount={2} projectCount={2} needs={[]}
        />
      </>
    )
  }

  async function lineOf(gateway: MemoryGateway, dict: typeof zh | typeof en): Promise<HTMLElement> {
    const { container } = render(<PanelShell gateway={gateway} t={createTranslator(dict)}><Bar /></PanelShell>)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '立即体检' })) })
    await act(async () => {})
    return container.querySelector<HTMLElement>('.pm-status [aria-live] p')!
  }

  const cases = [
    {
      name: '会话在别的窗口打开着', gateway: () => gatewayViaCommand({ code: 'session/writer-held', message: 'session s1 is held by another writer' }),
      zh: '这次没能体检：会话正在别的窗口使用，到那个窗口操作，或关掉那个窗口再试。',
      en: 'Could not run the checkup. The session is open in another window. Use that window, or close it and try again.',
      raw: ['session/writer-held', 'session s1 is held by another writer'],
    },
    {
      name: '会话正忙', gateway: () => gatewayViaChannel(PING_OK, async () => ({ ok: false, error: { code: 'session/agent-busy', message: 'agent is busy' } })),
      zh: '这次没能体检：会话正忙，等这一轮结束再试。',
      en: 'Could not run the checkup. The session is busy. Try again when the current turn finishes.',
      raw: ['session/agent-busy', 'agent is busy'],
    },
    {
      name: '通道探活连着两次没走完', gateway: () => gatewayViaChannel(async () => { throw new TypeError('Failed to fetch') }),
      zh: '这次没能体检：连接中断，还没发出去，请重试。',
      en: 'Could not run the checkup. The connection was interrupted before anything was sent. Try again.',
      raw: [PROBE_INCOMPLETE, 'probe did not complete'],
    },
    {
      name: '请求发出后连接断了、结果不明', gateway: () => gatewayViaChannel(PING_OK, async () => { throw new TypeError('Failed to fetch') }),
      zh: '连接中断，这次操作可能已经完成，以页面上显示的为准。',
      en: 'The connection was interrupted. This action may have finished; the page shows the current state.',
      raw: ['thrown', 'Failed to fetch', '体检没有完成', 'did not finish', '没能体检', 'Could not run'],
    },
  ]

  for (const c of cases) {
    it(`${c.name}：中文、英文界面各说一句，悬停也不带错误码和原话`, async () => {
      const zhLine = await lineOf(c.gateway(), zh)
      expect(zhLine.textContent).toBe(c.zh)
      expect(zhLine).not.toHaveAttribute('title')
      cleanup()
      const enLine = await lineOf(c.gateway(), en)
      expect(enLine.textContent).toBe(c.en)
      expect(enLine).not.toHaveAttribute('title')
      for (const raw of c.raw) { expect(zhLine.textContent).not.toContain(raw); expect(enLine.textContent).not.toContain(raw) }
    })
  }

  it('别的失败照旧写原话，悬停是原话', async () => {
    const line = await lineOf(gatewayViaChannel(PING_OK, async () => ({ ok: false, error: { code: 'plastic-memory/no-session', message: 'session s1 cannot run commands' } })), zh)
    expect(line.textContent).toBe('体检没有完成：plastic-memory/no-session: session s1 cannot run commands')
    expect(line).toHaveAttribute('title', 'plastic-memory/no-session: session s1 cannot run commands')
  })

  const RUNNING = '正在体检 app 的记忆，可以先做别的'
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'

  /** 发起体检、首个请求回 pending；等结果时视图改成这个范围还在体检，再让领取回 claim。返回结果行和换视图的办法。 */
  async function busyWhileClaiming(claim: object) {
    const asReply = (r: object) => ({ ok: true as const, value: { result: { kind: 'error', text: JSON.stringify(r) } } })
    let releaseClaim!: () => void
    const claimed = new Promise<void>((resolve) => { releaseClaim = resolve })
    const gateway = gatewayViaChannel(PING_OK, async (_channel, _endpoint, payload) => {
      if (!(payload as { input: string }).input.startsWith('await-job')) return asReply({ ok: false, cmd: 'scan', code: 'pending', jobId: 'job_1' })
      await claimed
      return asReply(claim)
    })
    function BarOver({ view }: { view: CheckupView }) {
      const runs = useCheckupRuns({ kind: 'ready', sessionId: 's1', cwd: '/w/app' }, view)
      return (
        <>
          <button type="button" onClick={() => { runs.run(APP) }}>立即体检</button>
          <StatusBar
            scope={APP} nav={createNavStore()} runs={runs} seen={{ checkups: [] }} health={health()} checkups={view}
            isGovernanceEnabled memoryCount={2} projectCount={2} needs={[]}
          />
        </>
      )
    }
    const shell = (view: CheckupView) => <PanelShell gateway={gateway} t={createTranslator(zh)}><BarOver view={view} /></PanelShell>
    const { container, rerender } = render(shell(checkups()))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '立即体检' })) })
    rerender(shell(checkups({ scopes: { '/w/app': { isInProgress: true } } })))
    await act(async () => { releaseClaim() })
    await act(async () => {})
    return {
      resultLines: () => [...container.querySelectorAll<HTMLElement>('.pm-status [aria-live] p')].map(p => p.textContent),
      viewDone: async () => { rerender(shell(checkups())); await act(async () => {}) },
    }
  }

  it('等结果时视图说这个范围还在体检、页面取不回结果：运行中和结果不明两行都写；视图不再说在体检后，结果不明那行还在', async () => {
    const bar = await busyWhileClaiming({ ok: false, cmd: 'await-job', code: 'job-gone' })
    expect(bar.resultLines()).toEqual([RUNNING, UNKNOWN])
    await bar.viewDone()
    expect(bar.resultLines()).toEqual([UNKNOWN])
  })

  it('等结果时视图说还在体检、原命令回的是别的失败：仍只写运行中，视图不再说在体检后才写失败', async () => {
    const bar = await busyWhileClaiming({ ok: true, cmd: 'await-job', result: { ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' } })
    expect(bar.resultLines()).toEqual([RUNNING])
    await bar.viewDone()
    expect(bar.resultLines()).toEqual(['体检没有完成：磁盘满了'])
  })
})

describe('待处理记录读不全', () => {
  const INCOMPLETE = '待处理记录有读不出的，件数可能不全'
  const held: PendingView['items'][number] = {
    kind: 'important-pending', level: 'your-call', decisionId: 'h1', firstSeenAt: 4, summary: '端口改了', left: g1, right: null,
    fromKind: 'conflict', cause: 'locked', verdicts: ['dismiss'], scopes: [GLOBAL],
  }
  const viewOf = (heldItems: PendingView['items'], isIncomplete: boolean): PendingView => ({
    ...pending, items: heldItems, ...(isIncomplete ? { isIncomplete: true as const } : {}),
  })

  it('「全部记忆总览」一条都没读到：首行写读不全的那句，不写「没有要你决定的事」，不用绿圆点', () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { pending: viewOf([], true) } })
    expect(lines()[0]).toBe(INCOMPLETE)
    expect(bar()).not.toHaveTextContent('没有要你决定的事')
    expect(bar().querySelector('.pm-marker--ok')).toBeNull()
  })

  it('「全部记忆总览」读不全且一条都没读到（首行不画标记）：状态条带 pm-status--plain，第二行不缩进；读到条目、有标记时不带', () => {
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { pending: viewOf([], true) } })
    expect(bar()).toHaveClass('pm-status--plain')
    act(() => { gateway.setView('pending', viewOf([held], true)) })
    expect(bar()).not.toHaveClass('pm-status--plain')
    act(() => { gateway.setView('pending', viewOf([], false)) })
    expect(bar()).not.toHaveClass('pm-status--plain')
  })

  it('「全部记忆总览」读到了条目：照常写哪些范围要处理，后面跟读不全的那句', () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { pending: viewOf([held], true) } })
    expect(lines()[0]).toMatch(new RegExp(`^全局记忆有事等你决定\\s*·\\s*${INCOMPLETE}$`))
  })

  it('选了某个范围：状态条多一行读不全的那句；读全时没有', () => {
    const { gateway } = open(APP, { views: { pending: viewOf([], true) } })
    expect(bar()).toHaveTextContent(INCOMPLETE)
    act(() => { gateway.setView('pending', viewOf([], false)) })
    expect(bar()).not.toHaveTextContent(INCOMPLETE)
  })

  it('选了某个范围、读不全：分数照常，不画表示正常的绿点、不写「良好」；读全时照旧', () => {
    const { gateway } = open(APP, { views: { pending: viewOf([], true) } })
    expect(bar().querySelector('.pm-marker--ok')).toBeNull()
    expect(bar().querySelector('.pm-status-line')).toHaveTextContent(/^90 分$/)
    expect(bar()).toHaveTextContent(INCOMPLETE)
    act(() => { gateway.setView('pending', viewOf([], false)) })
    expect(bar().querySelector('.pm-marker--ok')).not.toBeNull()
    expect(bar().querySelector('.pm-status-line')).toHaveTextContent(/^90 分\s*·\s*良好$/)
  })

  it('待处理视图没就绪（加载中、出错、没生成、版本过期）：「全部记忆总览」和单个范围都不画绿点、不写「没有要你决定的事」，也不写读不全那句', () => {
    const states = [{ status: 'loading' }, { status: 'error', message: '读坏了' }, { status: 'missing' }, { status: 'outdated' }] as const
    for (const state of states) {
      open({ view: 'checkup', scope: { kind: 'all' } }, { views: { pending: state } })
      expect(bar().querySelector('.pm-marker--ok'), state.status).toBeNull()
      expect(bar(), state.status).not.toHaveTextContent('没有要你决定的事')
      expect(bar(), state.status).not.toHaveTextContent(INCOMPLETE)
      cleanup()
      open(APP, { views: { pending: state } })
      expect(bar().querySelector('.pm-marker--ok'), state.status).toBeNull()
      expect(bar().querySelector('.pm-status-line'), state.status).toHaveTextContent(/^90 分$/)
      expect(bar(), state.status).not.toHaveTextContent(INCOMPLETE)
      cleanup()
    }
  })

  it('设置页状态卡有密钥又读不全：密钥的结论和红标记不变，下面多一行普通次文字写读不全那句', () => {
    const items: PendingView['items'] = [{ kind: 'secret', level: 'must-fix', memory: b1 }]
    const gateway = createFakeGateway({ views: { pending: viewOf(items, true), health: health(), library } })
    const { container } = renderInShell(<StatusCard governanceEnabled onOpen={vi.fn()} now={NOW} />, gateway)
    const banner = container.querySelector<HTMLElement>('.pm-banner')!
    expect(banner.querySelector('.pm-banner-title')).toHaveTextContent(/^有密钥要处理$/)
    expect(banner.querySelector('[data-pm-marker="secret"]')).not.toBeNull()
    // 次文字那一段：条数和上次体检照旧，换一行写读不全那句
    const detail = banner.querySelector<HTMLElement>('.pm-banner-detail')!
    expect(detail.querySelector('br')).not.toBeNull()
    expect(detail.lastChild?.textContent).toBe(INCOMPLETE)
    expect(banner.querySelector('.pm-banner-title')).not.toHaveTextContent(INCOMPLETE)
  })

  it('设置页状态卡：读不全时不说「状态良好」也不报件数；有密钥仍先说密钥；读全时照旧', () => {
    const t = createTranslator(zh)
    const views = { library, health: health() }
    expect(summarize({ ...views, pending: viewOf([], true) }, true, NOW, t)).toMatchObject({ conclusion: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([], true) }, true, NOW, t).marker).toBeUndefined()
    expect(summarize({ ...views, pending: viewOf([held], true) }, true, NOW, t)).toMatchObject({ marker: 'pending', conclusion: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([{ kind: 'secret', level: 'must-fix', memory: b1 }], true) }, true, NOW, t))
      .toEqual({ marker: 'secret', conclusion: '有密钥要处理', detail: expect.any(String), note: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([{ kind: 'secret', level: 'must-fix', memory: b1 }], false) }, true, NOW, t).note).toBeUndefined()
    expect(summarize({ ...views, pending: viewOf([held], false) }, true, NOW, t)).toMatchObject({ marker: 'pending', conclusion: '有 1 件待处理' })
    expect(summarize({ ...views, pending: viewOf([], false) }, true, NOW, t).conclusion).toBe('状态良好')
  })
})

describe('内容检查覆盖', () => {
  const partial = { isReadComplete: true, baseline: 'none', total: 9, globalTotal: 2, checkedNow: 3, never: 4, changed: 1, awaiting: 1, oldestCheckedAt: NOW - 3 * DAY, stopped: 'cap' } as const
  const full = { ...partial, never: 0, changed: 0, awaiting: 0, stopped: 'done' } as const
  const empty: PendingView = { ...pending, items: [] }

  it('部分覆盖：状态条首行不说「良好」，第二行下面另起一行写覆盖；结果行只说查过的部分', () => {
    open(APP, { views: { health: health({ app: { coverage: partial } }), checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: partial }) } } }) } })
    expect(bar().querySelector('.pm-status-line')).toHaveTextContent(/^90 分\s*·\s*查过的部分良好$/)
    expect(bar().querySelector('.pm-status-coverage')).toHaveTextContent(/^内容检查共 9 条（含全局记忆 2 条）\s*·\s*这次查了 3 条\s*·\s*4 条从没查过\s*·\s*1 条改过还没重查\s*·\s*1 条等着重查\s*·\s*最久一次检查：10 月 14 日$/)
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题$/)
  })

  it('全覆盖、上一个发布版写的没有覆盖的记录：不写覆盖那一行，照常说「良好」「没有发现新问题」', () => {
    for (const coverage of [full, undefined]) {
      open(APP, { views: { health: health({ app: coverage !== undefined ? { coverage } : {} }), checkups: checkups({ scopes: { '/w/app': { lastResult: result(coverage !== undefined ? { coverage } : {}) } } }) } })
      expect(bar().querySelector('.pm-status-coverage')).toBeNull()
      expect(bar().querySelector('.pm-status-line')).toHaveTextContent(/^90 分\s*·\s*良好$/)
      expect(live()).toHaveTextContent(/^体检完成：没有发现新问题$/)
      // 处理视图里显示过的结果记为看过：下一轮从头来
      cleanup()
      localStorage.clear()
    }
  })

  it('指令文件取不到、范围没读全、库读不了：覆盖一行写出来，统称「还没查」', () => {
    const odd = { ...partial, baseline: 'unavailable', isReadComplete: false, never: 6, changed: 0, awaiting: 0, isHistoryUnknown: true, oldestCheckedAt: null } as const
    open(APP, { views: { health: health({ app: { coverage: odd } }) } })
    expect(bar().querySelector('.pm-status-coverage')).toHaveTextContent(/^内容检查共 9 条（含全局记忆 2 条）\s*·\s*这次查了 3 条\s*·\s*6 条还没查\s*·\s*指令文件取不到，没对照\s*·\s*有记忆没读出来$/)
  })

  it('从没体检过且没轮到：不显示分数和上次体检，结果行「这次没轮到」；体检过且没轮到：上次体检照旧，结果行同样', () => {
    const notReached = { ...partial, checkedNow: 0, stopped: 'not-reached' } as const
    open(APP, { views: {
      health: health({ app: { lastCheckupAt: null } }),
      checkups: checkups({ scopes: { '/w/app': { lastCheckupAt: null, lastResult: result({ coverage: notReached }) } } }),
    } })
    expect(bar().querySelector('.pm-status-line')).toHaveTextContent('还没体检')
    expect(second()).not.toHaveTextContent('上次体检')
    expect(live()).toHaveTextContent(/^体检完成：这次没轮到，下次接着查$/)
    cleanup()
    localStorage.clear()
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: notReached }) } } }) } })
    expect(second()).toHaveTextContent('上次体检')
    expect(live()).toHaveTextContent(/^体检完成：这次没轮到，下次接着查$/)
  })

  it('这次没写完成记录（读不全、批失败、模型用不了）：结果行带上原因和没查到的条数；写了完成记录的由覆盖一行说，结果行不重复', () => {
    const unread = { ...partial, isReadComplete: false, never: 0, changed: 0, awaiting: 0, stopped: 'done' } as const
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: unread }) } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题有记忆这次没读出来，这次的结果只覆盖读到的部分。$/)
    cleanup()
    localStorage.clear()
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: { ...partial, stopped: 'batch-failed' }, notes: [{ code: 'semantic-failed' }] }) } } }) } })
    expect(live()).toHaveTextContent('这次还有 6 条没查到。')
    cleanup()
    localStorage.clear()
    // 到上限停下：写了完成记录，覆盖一行已经写了还有几条没查
    open(APP, { views: { health: health({ app: { coverage: partial } }), checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: partial }) } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题$/)
  })

  it('没轮到、规则检查有新增：新增照写，「内容检查这次没轮到」另起一行，不被吞', () => {
    const notReached = { ...partial, checkedNow: 0, stopped: 'not-reached' } as const
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: notReached, added: { keys: ['k'], pending: 1, advice: 0 } }) } } }) } })
    expect(live()).toHaveTextContent('新增 1 条等你决定')
    expect(live()).toHaveTextContent('内容检查这次没轮到，下次接着查。')
  })

  it('「全部记忆总览」体检里有范围没读全：结果行写出有记忆这次没读出来', () => {
    const all = result({ checkupId: 'ck-all' })
    const unread = { ...full, isReadComplete: false } as const
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { '/w/blog': { lastResult: result({ checkupId: 'ck-all', coverage: unread }) } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题有记忆这次没读出来，这次的结果只覆盖读到的部分。$/)
  })

  it('「全部记忆总览」体检的结果拼不全（有范围的最近结果已换成之后那次体检的）：不说「没有发现新问题」，只说查过的部分', () => {
    const all = result({ checkupId: 'ck-all' })
    const mine = { lastResult: result({ checkupId: 'ck-all', coverage: full }) }
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { 'global': mine, '/w/app': mine, '/w/blog': mine } }) } })
    expect(live()).toHaveTextContent(/^体检完成：没有发现新问题$/)
    cleanup()
    localStorage.clear()
    const later = { lastResult: result({ checkupId: 'ck-later', by: 'auto', completedAt: NOW, coverage: full }) }
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { 'global': mine, '/w/app': later, '/w/blog': mine } }) } })
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题$/)
  })

  it('「全部记忆总览」体检里有范围没覆盖全：结果行只说查过的部分', () => {
    const all = result({ checkupId: 'ck-all' })
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { '/w/blog': { lastResult: result({ checkupId: 'ck-all', coverage: partial }) } } }) } })
    expect(live()).toHaveTextContent(/^体检完成：查过的部分没有发现新问题$/)
  })

  it('左栏：没覆盖全的范围写还有几条没查；只有指令文件没对照全时写「没查全」', () => {
    open(APP, { views: { health: { ...health({ app: { coverage: partial } }), layers: [healthScope(GLOBAL, 2, { coverage: { ...full, baseline: 'truncated' } }), healthScope(APP, 2, { coverage: partial }), healthScope(BLOG, 1, { coverage: full })] } } })
    expect(rail().getByRole('button', { name: /^app/ })).toHaveTextContent('6 条没查')
    expect(rail().getByRole('button', { name: /^全局记忆/ })).toHaveTextContent('没查全')
    expect(rail().getByRole('button', { name: /^blog/ })).not.toHaveTextContent('没查')
  })

  it('待处理空态：没覆盖全时说明里写还有几条没查到；全覆盖照旧', () => {
    open({ view: 'todo', scope: APP }, { views: { pending: empty, health: health({ app: { coverage: partial } }) } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，还有 6 条没查到，下次体检接着查。新的冲突和建议会出现在这里。')
    cleanup()
    open({ view: 'todo', scope: APP }, { views: { pending: empty, health: health({ app: { coverage: full } }) } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日。新的冲突和建议会出现在这里。')
  })

  it('「全部记忆总览」待处理空态：几个范围没查全（含有记忆、从没体检过的）时说有几个范围，不把各范围含全局的条数相加', () => {
    const layers = [healthScope(GLOBAL, 2, { coverage: partial }), healthScope(APP, 2, { lastCheckupAt: null }), healthScope(BLOG, 1, { coverage: full })]
    open({ view: 'todo', scope: { kind: 'all' } }, { views: { pending: empty, health: { ...health(), layers } } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，有 2 个范围没查全，下次体检接着查。')
  })

  it('设置页状态卡：有范围没覆盖全时不说「状态良好」', () => {
    const t = createTranslator(zh)
    const clear = { pending: empty, library, health: health() }
    expect(summarize(clear, true, NOW, t).conclusion).toBe('状态良好')
    expect(summarize({ ...clear, health: health({ app: { coverage: partial } }) }, true, NOW, t)).toMatchObject({ conclusion: '上次体检还有 6 条没查到' })
    expect(summarize({ ...clear, health: health({ app: { coverage: { ...full, baseline: 'truncated' } } }) }, true, NOW, t).conclusion).toBe('上次体检没查全')
  })

  it('健康视图这一层的覆盖是没读全的那次（每条都有结果）：首行、左栏、设置页状态卡、待处理空态都不说良好', () => {
    const unread = { ...full, isReadComplete: false } as const
    open(APP, { views: { pending: empty, health: health({ app: { coverage: unread } }) } })
    expect(bar().querySelector('.pm-status-line')).toHaveTextContent(/^90 分\s*·\s*查过的部分良好$/)
    expect(rail().getByRole('button', { name: /^app/ })).toHaveTextContent('没查全')
    fireEvent.click(tab(/处理/))
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，内容检查没查全。')
    expect(summarize({ pending: empty, library, health: health({ app: { coverage: unread } }) }, true, NOW, createTranslator(zh)).conclusion).toBe('上次体检没查全')
  })

  it('英文文案', () => {
    const t = createTranslator(en)
    expect(t('checkup.status.coverage.never', { n: '4' })).toBe('4 never checked')
    expect(t('checkup.result.nothingNew.partial')).toBe('No new issues in the part checked')
    expect(t('checkup.result.notReached')).toBe('Not reached this time; it continues next checkup')
    expect(t('health.tier.green.partial')).toBe('Good in the part checked')
  })

  it('覆盖一行：英文一条时用单数；最久一次检查刚查过时读得通', () => {
    const one = { ...partial, total: 1, checkedNow: 0, never: 1, changed: 0, awaiting: 0, oldestCheckedAt: NOW - 10_000 } as const
    const { globalTotal: _, ...own } = one
    expect(coverageParts(own, NOW, createTranslator(en))).toEqual(['Content check covers 1 memory', '0 checked this time', '1 never checked', 'oldest check: Just now'])
    expect(coverageParts({ ...one, globalTotal: 1 }, NOW, createTranslator(en))[0]).toBe('Content check covers 1 memory (1 in global memories)')
    expect(coverageParts(own, NOW, createTranslator(zh))).toEqual(['内容检查共 1 条', '这次查了 0 条', '1 条从没查过', '最久一次检查：刚刚'])
  })
})
