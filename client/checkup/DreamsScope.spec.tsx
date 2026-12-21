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
import { scopeMenuCss } from './ScopeMenu.tsx'
import { createNavStore, openMemoryPage, type NavStore } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'

// 开了记忆梦境的范围：治理策略、概览卡、「全部」的菜单、健康分明细。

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
  const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', typeLabels: {}, items: [] }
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
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { pending: base.pending, library: base.library, health: base.health, checkups: view } })
  if (lang === 'en') render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
  else renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

/** 体检页（概览卡、需要你决策的事、健康分明细）。 */
const controls = () => document.querySelector<HTMLElement>('.pm-subpage')!
const card = () => document.querySelector<HTMLElement>('.pm-summary')!
const cardTitle = () => within(card()).getByRole('heading').textContent
/** 顶部概况（自动体检的频率按钮在「治理策略」一格里）。 */
const overview = () => screen.getByRole('region', { name: '概况' })
const autoButton = () => within(overview()).queryByRole('button', { name: /的自动体检：/ })
const menu = () => screen.getByRole('menu')
const section = (title: RegExp) => within(menu()).getByRole('group', { name: title })
const rowsOf = (group: HTMLElement) => [...group.querySelectorAll('.pm-auto-own-label')].map(el => el.textContent)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('治理策略：开了记忆梦境的范围', () => {
  const base = world(['app', 'blog'])

  it.each([['项目', APP, '/w/app'], ['全局记忆', GLOBAL, 'global']] as const)('%s单独设了频率：没有频率按钮，写记忆梦境已开启；关掉以后怎么查写在概览卡上', (_label, scope, key) => {
    open(scope, checkups(base.scopes, { entries: { [key]: { ...DREAMS, isOwn: true, frequency: 3 } } }))
    expect(within(overview()).queryByRole('button')).toBeNull()
    expect(overview()).toHaveTextContent('记忆梦境已开启')
    expect(cardTitle()).toBe('自动体检由记忆梦境代替')
    expect(card()).toHaveTextContent('关掉梦境后，恢复每 3 天自动体检')
  })

  it.each([['普通范围', { checkupDuty: 'full' }], ['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)(
    '%s：照旧是自动体检频率按钮，不提记忆梦境', (_label, extra) => {
      open(APP, checkups(base.scopes, { entries: { '/w/app': extra } }))
      expect(autoButton()).toHaveTextContent('每 7 天')
      expect(overview()).not.toHaveTextContent('记忆梦境')
    })

  it('导航带来的项目路径末尾多一个分隔符：治理策略和概览卡同样认出是梦境范围', () => {
    open(ws('app/'), checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    expect(autoButton()).toBeNull()
    expect(card().querySelector('.pm-result-dreams')).not.toBeNull()
  })

  it('路径末尾多一个分隔符、单独设过频率：按钮写它自己的频率，改动记在原来的范围上', () => {
    const { gateway } = open(ws('app/'), checkups(base.scopes, { entries: { '/w/app': { isOwn: true, frequency: 3 } } }))
    expect(autoButton()).toHaveTextContent('每 3 天')
    fireEvent.click(autoButton()!)
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: '每天' }))
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'set-auto-checkup', scope: APP, frequency: 1 }])
  })

  it('「立即体检」「⋯」和悬停提示不变', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': DREAMS } }))
    expect(within(controls()).getByRole('button', { name: '立即体检' })).toHaveAttribute('title', '检查 app 的记忆；记忆越多，用的 token 越多')
    expect(within(controls()).getByRole('button', { name: '更多体检操作' })).toBeInTheDocument()
  })
})

describe('概览卡：开了记忆梦境的范围', () => {
  const base = world(['app', 'blog'])
  const openWith = (extra: Partial<Entry>, lang: 'zh' | 'en' = 'zh') => open(APP, checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, ...extra } } }), base, {}, lang)
  const dreamsLine = () => card().querySelector<HTMLElement>('.pm-result-dreams')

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

  it('标题写由记忆梦境代替，旧的自动体检失败、模型用不了都不提', () => {
    const failure = { count: 1, retryAt: NOW + 2 * 3_600_000, isRetryLimitReached: false, cause: { kind: 'model-error' as const } }
    openWith({ lastCheckupBy: 'manual', isDue: true, nextCheckupAt: NOW + DAY, failure, modelUnavailable: { kind: 'no-default-model' } })
    expect(cardTitle()).toBe('自动体检由记忆梦境代替')
    expect(card()).not.toHaveTextContent(/没做完|已暂停|现在用不了/)
  })

  it.each([1e20, -1])('上次查成的时间超出日期能表示的范围（%s）：经视图读端读出后不出错，写不带日期的那句', (at) => {
    open(APP, checkupViewSchema.parse(checkups(base.scopes, { entries: { '/w/app': { ...DREAMS, dreamsCheckedAt: at } } })), base)
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境在查$/)
  })

  it('职责看不出：照最近一次体检写，不写梦境状态', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: undefined, isDue: true } } }), base)
    expect(cardTitle()).toBe('体检完成')
    expect(dreamsLine()).toBeNull()
  })

  it('梦境设置读不到：普通范围也写这一句', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' } } }), base)
    expect(dreamsLine()).toHaveTextContent('读不到记忆梦境的设置，自动体检先暂停，手动体检照常')
    expect(dreamsLine()!.querySelector('.pm-marker')).toBeNull()
  })

  it('英文：梦境设置读不到', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' } } }), base, {}, 'en')
    expect(dreamsLine()).toHaveTextContent("Can't read Brewing Dreams settings, so automatic checkups are paused; manual checkups still work")
  })

  it.each([['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)('%s：带着旧的自动体检失败，也不写什么时候再试', (_label, extra) => {
    const failure = { count: 1, retryAt: NOW + 2 * 3_600_000, isRetryLimitReached: false, cause: { kind: 'model-error' as const } }
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...extra, failure } } }), base)
    expect(card()).not.toHaveTextContent('自动体检没做完')
  })

  it.each([['职责看不出', { checkupDuty: undefined }], ['梦境设置读不到', { checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }]] as const)('%s：带着上次自动体检碰上模型用不了，也不写那一行', (_label, extra) => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { ...extra, modelUnavailable: { kind: 'no-default-model' } } } }), base)
    expect(card()).not.toHaveTextContent('现在用不了')
  })

  it('普通范围：上次自动体检碰上模型用不了，照旧写那一行', () => {
    open(APP, checkups(base.scopes, { entries: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } }), base)
    expect(card()).toHaveTextContent('现在用不了')
  })

  it('梦境状态是不认识的取值：经视图读端读出后按看不出来写', () => {
    const raw = checkups(base.scopes, { entries: { '/w/app': DREAMS } })
    const view = checkupViewSchema.parse({ ...raw, scopes: raw.scopes.map(s => (keyOf(s.scope) === '/w/app' ? { ...s, dreamsCoverage: 'from-the-future' } : s)) })
    open(APP, view, base)
    expect(dreamsLine()).toHaveTextContent(/^记忆梦境的检查情况暂时看不出来$/)
  })

  it('普通范围不提梦境', () => {
    open(APP, checkups(base.scopes), base)
    expect(card()).not.toHaveTextContent('梦境')
  })

  it('健康分明细：梦境范围末尾多一行说明矛盾由记忆梦境处理、处理前照样计入分数；普通范围没有', () => {
    const { gateway } = openWith({})
    fireEvent.click(within(within(controls()).getByRole('region', { name: '健康分明细' })).getByRole('button'))
    const list = () => controls().querySelector<HTMLElement>('.pm-health-deductions')!
    expect([...list().querySelectorAll('li')].at(-1)).toHaveTextContent('记忆之间的矛盾由记忆梦境处理，处理前照样计入分数。')
    act(() => { gateway.setView('checkups', checkups(base.scopes)) })
    expect(controls().querySelector('.pm-health-deductions')).toBeNull()
    expect(within(controls()).getByRole('region', { name: '健康分明细' })).not.toHaveTextContent('记忆梦境')
  })

  it('健康分明细：梦境范围没有扣分时，分数行写「没有扣分」，展开只列补充说明，不再重复「没有扣分」', () => {
    openWith({})
    const box = within(controls()).getByRole('region', { name: '健康分明细' })
    expect(within(box).getByRole('button')).toHaveTextContent(/^90 分没有扣分$/)
    fireEvent.click(within(box).getByRole('button'))
    expect([...box.querySelectorAll('.pm-health-deductions li')].map(li => li.textContent)).toEqual(['记忆之间的矛盾由记忆梦境处理，处理前照样计入分数。'])
    expect(box.textContent!.split('没有扣分')).toHaveLength(2)
  })
})

describe('「总览」：自动体检菜单', () => {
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
    expect(scopeMenuCss).toMatch(/\.pm-auto-menu\[role='menu'\] \{[^}]*overflow-y: auto;[^}]*scrollbar-gutter: stable/)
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

  it('没有记忆的范围两节都不列', () => {
    const base = world(['app', 'blog'])
    open({ kind: 'all' }, checkups(base.scopes, { entries: { '/w/blog': { ...own(1), isCheckable: false }, '/w/app': { ...DREAMS, isCheckable: false } } }), base)
    fireEvent.click(autoButtonAll())
    expect(within(menu()).queryByRole('group')).toBeNull()
  })

  /** 「全部」的自动体检按钮。 */
  function autoButtonAll() {
    return within(overview()).getByRole('button', { name: /^自动体检的默认频率：/ })
  }
  /** 另开一页「全部」，返回它的菜单。 */
  function open2(base: ReturnType<typeof world>, entries: Record<string, Partial<Entry>>): HTMLElement {
    document.body.innerHTML = ''
    open({ kind: 'all' }, checkups(base.scopes, { entries }), base)
    fireEvent.click(autoButtonAll())
    return menu()
  }
})

describe('设置页体检小节的说明', () => {
  it('小节说明写开了记忆梦境的范围不跑自动体检，「自动体检」一项写在哪里设频率', () => {
    const t = createTranslator(en)
    expect(t('settings.section.checkupDesc')).toBe("Checks memories for conflicts and staleness and reminds you when something's wrong. Scopes with Brewing Dreams on are tidied by it regularly and skip automatic checkups.")
    expect(t('settings.autoCheckup.hint')).toBe('Set how often automatic checkups run for each scope under Upkeep at the top of the Memory page.')
  })
})

export type { NavStore }
