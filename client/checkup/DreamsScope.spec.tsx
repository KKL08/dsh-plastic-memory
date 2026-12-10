import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import {
  checkupViewSchema, GUI_VIEW_VERSION,
  type AutoCheckupFrequency, type CheckupView, type HealthView, type LibraryView, type PendingView, type Scope, RETENTION_MS,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { titleControlsCss } from './TitleControls.tsx'
import { createNavStore, openMemoryPage, type NavStore } from '../nav.ts'
import { levelCountsOf, memory, NOW, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'

// 开了记忆梦境的范围：标题行控件、状态条、「全部」的菜单和状态条、分数说明。

const DAY = 86_400_000
const GLOBAL: Scope = { kind: 'global' }
const ws = (name: string): Scope => ({ kind: 'workspace', workspacePath: `/w/${name}` })
const APP = ws('app')
const keyOf = (s: Scope) => (s.kind === 'global' ? 'global' : s.workspacePath)

type Entry = CheckupView['scopes'][number]
type Health = HealthView['layers'][number]

/** 范围清单：全局在前，项目按名字；每个范围一条记忆。 */
function world(names: readonly string[]) {
  const scopes = [GLOBAL, ...names.map(ws)]
  const items = scopes.map(s => memory({ id: `m-${keyOf(s)}`, name: `m-${keyOf(s)}`, ...(s.kind === 'global' ? { scope: 'global' as const, workspacePath: undefined } : { workspacePath: s.workspacePath }) }))
  const library: LibraryView = { version: GUI_VIEW_VERSION, memoryRoot: '/h/memories', directoryIssues: [], layers: scopes.map((s, i) => ({ layer: s, items: [items[i]!] })) }
  const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', typeLabels: {}, items: [], levelCounts: levelCountsOf([]) }
  const healthOf = (s: Scope, extra: Partial<Health> = {}): Health => ({
    layer: s, totalMemories: 1, score: 90, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW - DAY, ignored: [],
    deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } }, ...extra,
  })
  const health: HealthView = { version: GUI_VIEW_VERSION, governanceEnabled: true, layers: scopes.map(s => healthOf(s)) }
  return { scopes, library, pending, health }
}

/** 体检视图：每个范围默认普通职责、跟随「全部」；entries 按范围键覆盖字段。 */
function checkups(scopes: readonly Scope[], { all = 7, entries = {} }: { all?: AutoCheckupFrequency; entries?: Record<string, Partial<Entry>> } = {}): CheckupView {
  const entry = (s: Scope): Entry => ({
    checkupDuty: 'full', scope: s, isCheckable: true, frequency: all, isOwn: false, lastCheckupAt: NOW - DAY, nextCheckupAt: NOW + 6 * DAY, isDue: false,
    isInProgress: false, failure: null, modelUnavailable: null, lastResult: null, ...entries[keyOf(s)],
  })
  return { version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: all, allResult: null, model: null, scopes: scopes.map(entry) }
}

const DREAMS: Partial<Entry> = { checkupDuty: 'dreams', dreamsCoverage: 'ok', dreamsCheckedAt: NOW - 2 * DAY }

function open(scope: Scope | { kind: 'all' }, view: CheckupView, base = world(['app', 'blog']), init: FakeGatewayInit = {}, lang: 'zh' | 'en' = 'zh') {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'todo', scope })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { pending: base.pending, library: base.library, health: base.health, checkups: view } })
  if (lang === 'en') render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
  else renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

const head = () => document.querySelector<HTMLElement>('.pm-head')!
const bar = () => document.querySelector<HTMLElement>('.pm-status')!
const second = () => bar().querySelector<HTMLElement>('.pm-status-meta')!
const dreamsButton = () => within(head()).getByRole('button', { name: /已开启记忆梦境/ })
/** 频率菜单的按钮（梦境范围的按钮名也带「的自动体检：」，按弹出的是菜单区分）。 */
const autoButton = () => within(head()).queryAllByRole('button', { name: /的自动体检：/ }).find(b => b.getAttribute('aria-haspopup') === 'menu') ?? null
const note = () => screen.getByRole('dialog')
const menu = () => screen.getByRole('menu')
const section = (title: RegExp) => within(menu()).getByRole('group', { name: title })
const rowsOf = (group: HTMLElement) => [...group.querySelectorAll('.pm-auto-own-label')].map(el => el.textContent)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  localStorage.clear()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('标题行：开了记忆梦境的范围', () => {
  const base = world(['app', 'blog'])

  it('项目单独设了频率：写「已开启记忆梦境」，点开说明不再按频率另跑、原来的频率留着，没有频率选项', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, isOwn: true, frequency: 3 } } }))
    expect(autoButton()).toBeNull()
    expect(dreamsButton()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(dreamsButton())
    expect(dreamsButton()).toHaveAttribute('aria-expanded', 'true')
    expect(note()).toHaveTextContent('这个项目开了记忆梦境，它每次运行时会先体检一遍，所以不再按频率另跑自动体检。')
    expect(note()).toHaveTextContent('原来设的「每 3 天」留着，关掉记忆梦境后恢复。')
    expect(within(note()).queryAllByRole('menuitemradio')).toEqual([])
    expect(within(note()).getByRole('button', { name: '查看记忆梦境 ›' })).toBeInTheDocument()
  })

  it('全局记忆跟随默认：写全局记忆，关掉后按默认频率查', () => {
    open(GLOBAL, checkups(base.scopes, { entries: { global: DREAMS } }))
    fireEvent.click(dreamsButton())
    expect(note()).toHaveTextContent('全局记忆开了记忆梦境，它每次运行时会先体检一遍，所以不再按频率另跑自动体检。')
    expect(note()).toHaveTextContent('关掉记忆梦境后，按默认频率查。')
  })

  it('点「查看记忆梦境」切到本范围的记忆梦境视图，浮层收起', () => {
    const { nav } = open(APP, checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    fireEvent.click(dreamsButton())
    fireEvent.click(within(note()).getByRole('button', { name: '查看记忆梦境 ›' }))
    expect(nav.get()).toMatchObject({ view: 'dreams', scope: APP })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Esc 关掉浮层、焦点回按钮', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    fireEvent.click(dreamsButton())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(dreamsButton()).toHaveFocus()
  })

  it.each([['普通范围', { checkupDuty: 'full' }], ['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)(
    '%s：控件照旧写自动体检频率，不提记忆梦境', (_label, extra) => {
      open(APP, checkups(base.scopes, { entries: { '/w/app': extra } }))
      expect(autoButton()).toHaveTextContent('每 7 天')
      expect(within(head()).queryByText(/记忆梦境/)).toBeNull()
    })

  it('导航带来的项目路径末尾多一个分隔符：标题行和状态条同样认出是梦境范围', () => {
    open(ws('app/'), checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    expect(dreamsButton()).toBeInTheDocument()
    expect(autoButton()).toBeNull()
    expect(second().querySelector('.pm-status-dreams')).not.toBeNull()
  })

  it('导航带来的项目路径末尾多一个分隔符、项目单独设了频率：浮层写原来设的频率留着', () => {
    open(ws('app/'), checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, isOwn: true, frequency: 3 } } }))
    fireEvent.click(dreamsButton())
    expect(note()).toHaveTextContent('原来设的「每 3 天」留着，关掉记忆梦境后恢复。')
    expect(note()).not.toHaveTextContent('按默认频率查')
  })

  it.each([[APP, 'app 的自动体检：已开启记忆梦境'], [GLOBAL, '全局记忆的自动体检：已开启记忆梦境']] as const)('按钮的无障碍名带范围名：%j', (scope, name) => {
    open(scope, checkups(base.scopes, { entries: { [keyOf(scope)]: DREAMS } }))
    expect(within(head()).getByRole('button', { name })).toHaveAttribute('aria-haspopup', 'dialog')
  })

  it('浮层的名称是第一句，第二句接成描述', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, isOwn: true, frequency: 3 } } }))
    fireEvent.click(dreamsButton())
    expect(note()).toHaveAccessibleName('这个项目开了记忆梦境，它每次运行时会先体检一遍，所以不再按频率另跑自动体检。')
    expect(note()).toHaveAccessibleDescription('原来设的「每 3 天」留着，关掉记忆梦境后恢复。')
  })

  it('「立即体检」「全部重查」和悬停提示不变', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    expect(within(head()).getByRole('button', { name: '立即体检' })).toHaveAttribute('title', '检查 app 的记忆；记忆越多，用的 token 越多')
    expect(within(head()).getByRole('button', { name: '全部重查' })).toBeInTheDocument()
  })
})

describe('状态条：开了记忆梦境的范围', () => {
  const base = world(['app', 'blog'])
  const openWith = (extra: Partial<Entry>, lang: 'zh' | 'en' = 'zh') => open(APP, checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, ...extra } } }), base, {}, lang)
  const dreamsLine = () => second().querySelector<HTMLElement>('.pm-status-dreams')

  it.each([
    ['ok', '记忆梦境 10 月 15 日查过', false],
    ['stale', '记忆梦境 10 月 15 日之后没再查成，可以手动体检一次', true],
    ['never', '记忆梦境还没查过这里，可以先手动体检一次', true],
    ['incomplete', '记忆梦境上次没查全，下次接着查', false],
    ['failed', '记忆梦境上次没查成，下次运行时再试', false],
    ['quota', '记忆梦境本周用量已到上限，这周不再自动查，需要时手动体检', true],
    ['unknown', '记忆梦境的检查情况暂时看不出来', false],
  ] as const)('%s：写「%s」，琥珀圆点 %s', (coverage, text, hasDot) => {
    openWith({ dreamsCoverage: coverage })
    expect(dreamsLine()).toHaveTextContent(text)
    expect(dreamsLine()!.querySelector('.pm-marker--pending') !== null).toBe(hasDot)
  })

  it.each([
    ['ok', 'Brewing Dreams checked Oct 15'],
    ['stale', "Brewing Dreams hasn't completed a check since Oct 15; consider a manual checkup"],
    ['never', "Brewing Dreams hasn't checked here yet; you can run a checkup now"],
    ['incomplete', "Brewing Dreams' last check was partial; it continues next run"],
    ['failed', "Brewing Dreams' last check failed; it retries next run"],
    ['quota', "Brewing Dreams hit this week's cap and won't check again this week; run a checkup if needed"],
    ['unknown', "Brewing Dreams' check status isn't available yet"],
  ] as const)('英文 %s', (coverage, text) => {
    openWith({ dreamsCoverage: coverage }, 'en')
    expect(dreamsLine()).toHaveTextContent(text)
  })

  it('没有上次查成的时间：正常时写「记忆梦境在查」，超过 21 天没查成也不带日期', () => {
    const { gateway } = openWith({ dreamsCoverage: 'ok', dreamsCheckedAt: undefined })
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境在查$/)
    act(() => { gateway.setView('checkups', checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, dreamsCoverage: 'stale', dreamsCheckedAt: undefined } } })) })
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境超过 21 天没再查成，可以手动体检一次$/)
  })

  it('不写到期、下次自动体检和自动体检失败；上次体检是手动的写明手动', () => {
    const failure = { count: 1, retryAt: NOW + 2 * 3_600_000, isRetryLimitReached: false, cause: { kind: 'model-error' as const } }
    openWith({ lastCheckupBy: 'manual', isDue: true, nextCheckupAt: NOW + DAY, failure, modelUnavailable: { kind: 'no-default-model' } })
    expect(second()).toHaveTextContent(/^1 条记忆\s*·\s*上次手动体检 10 月 16 日\s*·\s*记忆梦境 10 月 15 日查过\s*·\s*分数怎么来的$/)
    expect(bar()).not.toHaveTextContent(/自动体检/)
  })

  it.each([['已到期', { isDue: true }], ['没到期、有下次时间', { isDue: false, nextCheckupAt: NOW + DAY }]] as const)('频率照旧、%s：也不写到期和下次自动体检', (_label, extra) => {
    openWith({ lastCheckupBy: 'manual', frequency: 1, isOwn: true, ...extra })
    expect(second()).toHaveTextContent(/^1 条记忆\s*·\s*上次手动体检 10 月 16 日\s*·\s*记忆梦境 10 月 15 日查过\s*·\s*分数怎么来的$/)
  })

  it.each([['自动体检', { lastCheckupBy: 'auto' }], ['对话里 agent 发起的体检', { lastCheckupBy: 'agent' }], ['看不出是谁发起的', {}]] as const)('上次是%s：写「上次体检」，不说手动', (_label, extra) => {
    openWith(extra)
    expect(second()).toHaveTextContent(/^1 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*记忆梦境 10 月 15 日查过\s*·\s*分数怎么来的$/)
  })

  it.each([1e20, -1])('上次查成的时间超出日期能表示的范围（%s）：经视图读端读出后不出错，写不带日期的那句', (at) => {
    open(APP, checkupViewSchema.parse(checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, dreamsCheckedAt: at } } })), base)
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境在查$/)
  })

  it('职责看不出：到期、下次自动体检、梦境状态都不写', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: undefined, isDue: true } } }), base)
    expect(second()).toHaveTextContent(/^1 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*分数怎么来的$/)
  })

  it('梦境设置读不到：普通范围也写这一句，不写下次自动体检', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' } } }), base)
    expect(dreamsLine()).toHaveTextContent('读不到记忆梦境的设置，自动体检先暂停，手动体检照常')
    expect(dreamsLine()!.querySelector('.pm-marker')).toBeNull()
    expect(second()).not.toHaveTextContent('下次自动体检')
  })

  it('英文：梦境设置读不到', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' } } }), base, {}, 'en')
    expect(dreamsLine()).toHaveTextContent("Can't read Brewing Dreams settings, so automatic checkups are paused; manual checkups still work")
  })

  it.each([['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)('%s：带着旧的自动体检失败，也不写什么时候再试', (_label, extra) => {
    const failure = { count: 1, retryAt: NOW + 2 * 3_600_000, isRetryLimitReached: false, cause: { kind: 'model-error' as const } }
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...extra, failure } } }), base)
    expect(bar()).not.toHaveTextContent('自动体检没做完')
  })

  it.each([['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)('%s：带着上次自动体检碰上模型用不了，也不写那一行', (_label, extra) => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...extra, modelUnavailable: { kind: 'no-default-model' } } } }), base)
    expect(bar()).not.toHaveTextContent('现在用不了')
  })

  it('普通范围：上次自动体检碰上模型用不了，照旧写那一行', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } }), base)
    expect(bar()).toHaveTextContent('现在用不了')
  })

  it('梦境状态是不认识的取值：经视图读端读出后按看不出来写', () => {
    const raw = checkups(base.scopes, { entries: { '/w/app': DREAMS } })
    const view = checkupViewSchema.parse({ ...raw, scopes: raw.scopes.map(s => (keyOf(s.scope) === '/w/app' ? { ...s, dreamsCoverage: 'from-the-future' } : s)) })
    open(APP, view, base)
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境的检查情况暂时看不出来$/)
  })

  it('普通范围照旧写下次自动体检，不提梦境', () => {
    open(APP, checkups(base.scopes), base)
    expect(second()).toHaveTextContent(/^1 条记忆\s*·\s*上次体检 10 月 16 日\s*·\s*下次自动体检 10 月 23 日 10:00 后\s*·\s*分数怎么来的$/)
    expect(dreamsLine()).toBeNull()
  })

  it('分数怎么来的：梦境范围末尾多一行说明矛盾由记忆梦境处理、处理前照样计入分数；普通范围没有', () => {
    const { gateway } = openWith({})
    fireEvent.click(within(bar()).getByRole('button', { name: /分数怎么来的/ }))
    const list = within(bar()).getByRole('list', { name: '分数怎么来的' })
    expect([...list.querySelectorAll('li')].at(-1)).toHaveTextContent('记忆之间的矛盾由记忆梦境处理，处理前照样计入分数。')
    act(() => { gateway.setView('checkups', checkups(base.scopes)) })
    expect(within(bar()).getByRole('list', { name: '分数怎么来的' })).not.toHaveTextContent('记忆梦境')
  })
})

describe('「全部记忆总览」：自动体检菜单', () => {
  const NAMES = ['a1', 'a2', 'a3', 'a4', 'a5', 'b1', 'b2', 'c1']
  const many = world(NAMES)
  const own = (f: AutoCheckupFrequency): Partial<Entry> => ({ isOwn: true, frequency: f })

  it('两节各带个数；梦境范围不进「单独设置的」；个数为 0 的节不显示', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/blog': own(1), '/w/app': { ...DREAMS, ...own(3) } } }), base)
    fireEvent.click(autoButtonAll())
    expect(rowsOf(section(/^单独设置的，不跟这里 · 1 个$/))).toEqual(['blog · 每天'])
    expect(rowsOf(section(/^已开启记忆梦境，不按这里的频率 · 1 个$/))).toEqual(['app'])
    const empty = open2(base, {})
    expect(within(empty).queryByRole('group')).toBeNull()
  })

  it('每节最多列 3 个，其余收成「还有 N 个」，点了原处展开、aria-expanded 跟着变', () => {
    const entries: Record<string, Partial<Entry>> = {}
    for (const n of ['a1', 'a2', 'a3', 'a4', 'a5']) entries[`/w/${n}`] = own(1)
    for (const n of ['b1', 'b2', 'c1']) entries[`/w/${n}`] = DREAMS
    entries.global = DREAMS
    open({ kind: 'all' }, checkups(many.scopes, { entries }), many)
    fireEvent.click(autoButtonAll())
    const owned = section(/^单独设置的，不跟这里 · 5 个$/)
    expect(rowsOf(owned)).toEqual(['a1 · 每天', 'a2 · 每天', 'a3 · 每天'])
    const more = within(owned).getByRole('menuitem', { name: '还有 2 个' })
    expect(more).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(more)
    expect(rowsOf(owned)).toEqual(['a1 · 每天', 'a2 · 每天', 'a3 · 每天', 'a4 · 每天', 'a5 · 每天'])
    expect(within(owned).getByRole('menuitem', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
    expect(menu()).toBeInTheDocument()
    const dreams = section(/^已开启记忆梦境，不按这里的频率 · 4 个$/)
    expect(rowsOf(dreams)).toEqual(['全局记忆', 'b1', 'b2'])
    expect(within(dreams).getByRole('menuitem', { name: '还有 1 个' })).toHaveAttribute('aria-expanded', 'false')
  })

  it('菜单最高到视口底边，长了在菜单里滚动', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes), base)
    fireEvent.click(autoButtonAll())
    expect(menu().style.maxHeight).toBe(`${window.innerHeight - 8}px`)
  })

  it('按钮贴近视口底边：菜单最高只到视口里剩下的高度，不再抬到固定的最小高度', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes), base)
    const rect = { top: window.innerHeight - 100, bottom: window.innerHeight - 70, left: 900, right: 1000, width: 100, height: 30, x: 900, y: window.innerHeight - 100 }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...rect, toJSON: () => rect } as DOMRect)
    fireEvent.click(autoButtonAll())
    expect(menu().style.maxHeight).toBe('92px')
  })

  it.each([['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)('%s的范围单独设了频率：两节都不进', (_label, extra) => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/app': { ...extra, ...own(1) }, '/w/blog': own(3) } }), base)
    fireEvent.click(autoButtonAll())
    expect(rowsOf(section(/^单独设置的，不跟这里 · 1 个$/))).toEqual(['blog · 每 3 天'])
    expect(within(menu()).queryByRole('group', { name: /^已开启记忆梦境/ })).toBeNull()
  })

  it('菜单在里面滚动时给滚动条留好位置，内容不跟着左右挪', () => {
    expect(titleControlsCss).toMatch(/\.pm-auto-menu\[role='menu'\] \{[^}]*overflow-y: auto;[^}]*scrollbar-gutter: stable/)
  })

  describe('「单独设置的」一节里点「改回跟随」，焦点留在菜单里仍在的一项', () => {
    const FOUR = world(['a1', 'a2', 'a3', 'a4'])
    const ownAll = (names: readonly string[]) => Object.fromEntries(names.map(n => [`/w/${n}`, own(1)]))
    const back = (name: string) => within(section(/^单独设置的/)).getByRole('menuitem', { name: `${name} 改回跟随` })
    const unfollow = async (name: string) => {
      const button = back(name)
      button.focus()
      await act(async () => { fireEvent.click(button) })
    }

    it('收起状态下 4 条点第三条：剩 3 条、「还有 1 个」没了，焦点落到顶上来的下一行；Esc 和方向键照常', async () => {
      open({ kind: 'all' }, checkups(FOUR.scopes, { entries: ownAll(['a1', 'a2', 'a3', 'a4']) }), FOUR)
      fireEvent.click(autoButtonAll())
      expect(within(section(/^单独设置的/)).getByRole('menuitem', { name: '还有 1 个' })).toBeInTheDocument()
      await unfollow('a3')
      expect(rowsOf(section(/^单独设置的/))).toEqual(['a1 · 每天', 'a2 · 每天', 'a4 · 每天'])
      expect(within(menu()).queryByRole('menuitem', { name: /^还有/ })).toBeNull()
      expect(back('a4')).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
      expect(back('a2')).toHaveFocus()
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(autoButtonAll()).toHaveFocus()
    })

    it('点的是最后一行：焦点落到上一行', async () => {
      const three = world(['a1', 'a2', 'a3'])
      open({ kind: 'all' }, checkups(three.scopes, { entries: ownAll(['a1', 'a2', 'a3']) }), three)
      fireEvent.click(autoButtonAll())
      await unfollow('a3')
      expect(rowsOf(section(/^单独设置的/))).toEqual(['a1 · 每天', 'a2 · 每天'])
      expect(back('a2')).toHaveFocus()
    })

    it('这一节空了：焦点落到选中的频率选项，Esc 照常关菜单', async () => {
      const one = world(['a1'])
      open({ kind: 'all' }, checkups(one.scopes, { entries: ownAll(['a1']) }), one)
      fireEvent.click(autoButtonAll())
      await unfollow('a1')
      expect(within(menu()).queryByRole('group')).toBeNull()
      expect(document.activeElement).toHaveAttribute('data-checked', 'true')
      expect(menu()).toContainElement(document.activeElement as HTMLElement)
      fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
    })
  })

  it('「去看」切到那个范围的记忆梦境视图；「改回跟随」照旧发命令', async () => {
    const base = world(['app', 'blog'])
    const { nav, gateway } = open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/blog': own(1), '/w/app': DREAMS } }), base)
    fireEvent.click(autoButtonAll())
    fireEvent.click(within(section(/^单独设置的/)).getByRole('menuitem', { name: 'blog 改回跟随' }))
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: ws('blog'), frequency: 'follow' }])
    fireEvent.click(within(section(/^已开启记忆梦境/)).getByRole('menuitem', { name: '去看 app 的记忆梦境' }))
    expect(nav.get()).toMatchObject({ view: 'dreams', scope: APP })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('没有记忆的范围两节都不列，和状态条同一个口径', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/blog': { ...own(1), isCheckable: false }, '/w/app': { ...DREAMS, isCheckable: false } } }), base)
    expect(second()).not.toHaveTextContent(/blog|app/)
    fireEvent.click(autoButtonAll())
    expect(within(menu()).queryByRole('group')).toBeNull()
  })

  /** 「全部」的自动体检按钮。 */
  function autoButtonAll() {
    return within(head()).getByRole('button', { name: /^自动体检的默认频率：/ })
  }
  /** 另开一页「全部」，返回它的菜单。 */
  function open2(base: ReturnType<typeof world>, entries: Record<string, Partial<Entry>>): HTMLElement {
    document.body.innerHTML = ''
    open({ kind: 'all' }, checkups(base.scopes, { entries }), base)
    fireEvent.click(autoButtonAll())
    return menu()
  }
})

describe('「全部记忆总览」：状态条末尾', () => {
  it('3 个以内写名字', () => {
    const base = world(['app', 'blog', 'notes'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/blog': { isOwn: true, frequency: 1 }, '/w/app': DREAMS } }), base)
    expect(second()).toHaveTextContent(/每 7 天自动体检，blog 单独设置\s*·\s*app 已开启记忆梦境$/)
  })

  it('超过 3 个只报数；全局算在内时写「范围」', () => {
    const base = world(['a1', 'a2', 'a3', 'a4', 'b1', 'b2', 'b3'])
    const entries: Record<string, Partial<Entry>> = { global: DREAMS }
    for (const n of ['a1', 'a2', 'a3', 'a4']) entries[`/w/${n}`] = { isOwn: true, frequency: 1 }
    for (const n of ['b1', 'b2', 'b3']) entries[`/w/${n}`] = DREAMS
    open({ kind: 'all' }, checkups(base.scopes, { entries }), base)
    expect(second()).toHaveTextContent(/每 7 天自动体检\s*·\s*4 个项目单独设置\s*·\s*4 个范围已开启记忆梦境$/)
  })

  it('全局和各项目都开了记忆梦境：写一句，不逐个列', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { global: DREAMS, '/w/app': DREAMS, '/w/blog': DREAMS } }), base)
    expect(second()).toHaveTextContent(/全局记忆和各项目都已开启记忆梦境$/)
    expect(second()).not.toHaveTextContent('自动体检')
  })

  it('梦境设置读不到：写暂停那一句，不写按频率自动体检全部记忆，也不列单独设置的和开了梦境的', () => {
    const base = world(['app', 'blog'])
    const unreadable: Partial<Entry> = { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }
    open({ kind: 'all' }, checkups(base.scopes, { entries: { global: unreadable, '/w/app': { ...unreadable, ...{ isOwn: true, frequency: 1 } }, '/w/blog': unreadable } }), base)
    expect(second()).toHaveTextContent(/·\s*读不到记忆梦境的设置，自动体检先暂停，手动体检照常$/)
    expect(second()).not.toHaveTextContent('每 7 天')
    expect(second()).not.toHaveTextContent('单独设置')
  })

  it('只有全局有记忆、全局开了记忆梦境：写「全局记忆已开启记忆梦境」', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { global: DREAMS, '/w/app': { isCheckable: false }, '/w/blog': { isCheckable: false } } }), base)
    expect(second()).toHaveTextContent(/·\s*全局记忆已开启记忆梦境$/)
    expect(second()).not.toHaveTextContent('各项目')
  })

  it('英文：只有全局有记忆、全局开了记忆梦境', () => {
    const base = world(['app'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { global: DREAMS, '/w/app': { isCheckable: false } } }), base, {}, 'en')
    expect(second()).toHaveTextContent(/Brewing Dreams is on for global memories$/)
  })

  it('没有梦境范围、没有单独设置：照旧', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes), base)
    expect(second()).toHaveTextContent(/每 7 天自动体检全部记忆$/)
  })
})

describe('设置页体检小节的说明', () => {
  it('小节说明写开了记忆梦境的范围不跑自动体检，「自动体检」一项写在哪里设频率', () => {
    const t = createTranslator(en)
    expect(t('settings.section.checkupDesc')).toBe("Checks memories for conflicts and staleness and reminds you when something's wrong. Scopes with Brewing Dreams on are tidied by it regularly and skip automatic checkups.")
    expect(t('settings.autoCheckup.hint')).toBe('Set how often automatic checkups run per scope in the Memory page header.')
  })
})

export type { NavStore }
