// 记忆页的「记忆梦境」页：概览卡 → 需要你决策的事 → 运行记录 → 梦境设置；没开时只有一张说明卡；只在打开时取报告。
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CheckupView, MemoryCommand, MemoryCommandResult, PendingItem, PendingView, Scope } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { openMemoryPage } from '../hosts/dsh/nav.ts'
import { createNavStore, type PageScope } from '../nav.ts'
import { memory, renderInShell, stubPrototype } from '../test-utils.tsx'
import { pendingView } from '../test-views.ts'
import { APP, BLOG, GLOBAL, NOW, checkups, draftItem, overview, reportResult, reviewOf, run, scopeDreams } from './test-fixtures.tsx'

type Draft = Extract<PendingItem, { kind: 'dreams-draft' }>
const DAY = 86_400_000

const draft = (itemId: string, scopes: Scope[] = [APP]): Draft => ({
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_run1', itemId, source: 'review' }, draftKind: 'create',
  runAt: NOW - DAY, scopes, name: `稿 ${itemId}`, type: 'preference', content: `内容 ${itemId}`, provenance: 'inferred', excerpts: [],
})
/** 体检来的一条（不该出现在梦境页）。 */
const checkupAdvice: PendingItem = { kind: 'advice', level: 'advice', type: 'stale', memories: [memory({ id: 'a1', name: 'a1' })] }
const pendingOf = (items: PendingItem[]): PendingView => pendingView({ items })

/** 一次做完了的运行：改了两条记忆，交来两份稿。 */
const finished = run({
  entryId: 'pd_run1', at: NOW - 2 * 3_600_000, names: { m1: '提交规范', m2: '部署流程' },
  changes: [
    { op: 'op1', kind: 'edit', memoryId: 'm1', isUndoable: true },
    { op: 'op2', kind: 'edit', memoryId: 'm2', isUndoable: true },
  ] as never,
  review: reviewOf([draftItem({ id: 'a' }), draftItem({ id: 'b' })]),
})

function open({ view = 'dreams', scope = APP, checkup = checkups(), pending = pendingOf([]), report = reportResult([]), respond }: {
  view?: 'todo' | 'dreams'
  scope?: PageScope
  checkup?: CheckupView
  pending?: PendingView
  report?: MemoryCommandResult
  respond?: (command: MemoryCommand) => MemoryCommandResult | undefined
} = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view, scope })
  const gateway = createFakeGateway({
    currentWorkspace: '/w/app',
    views: { checkups: checkup, pending },
    respond: c => (c.cmd === 'dreams-report' ? report : respond?.(c) ?? { ok: true, cmd: c.cmd }),
  })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway, reports: () => gateway.executed.filter(e => e.command.cmd === 'dreams-report'), commands: () => gateway.executed.map(e => e.command) }
}

const panel = () => screen.getByRole('tabpanel')
const tab = () => screen.getByRole('tab', { name: /^记忆梦境/ })
const card = () => panel().querySelector<HTMLElement>('.pm-summary')!
const cardTitle = () => card().querySelector<HTMLElement>('.pm-summary-title')!
/** 标题下的小字，一行一项。 */
const lines = () => [...card().querySelectorAll('p')].map(p => p.textContent)
const RESTORE = '对整理结果不满意，可以在运行记录里还原到运行之前。'
const WEEK = '本周用量约 48,000 / 2,000,000 token'
const modules = () => [...panel().querySelectorAll('.pm-module-title')].map(h => h.textContent)
const module = (name: string) => within(panel()).getByRole('region', { name })
/** 梦境设置里各行的名称。 */
const settingLabels = () => [...module('梦境设置').querySelectorAll('.pm-pref-label')].map(el => el.textContent)
const tierRow = (name: string) => within(module('需要你决策的事')).getByRole('button', { name: new RegExp(`^${name}`) })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  // 任何情形的概览卡都不说有几件要决策，这件事由下面那一块说
  expect(document.querySelector('.pm-summary')?.textContent ?? '').not.toMatch(/需要你决策|没有要你决定的事/)
})

describe('取报告', () => {
  it('别的视图里不取报告，格上不写数', async () => {
    const { reports } = open({ view: 'todo' })
    await waitFor(() => { expect(tab()).toBeInTheDocument() })
    expect(reports()).toHaveLength(0)
    expect(tab().querySelector('.pm-tab-count')).toBeNull()
  })

  it('打开时按范围取报告；报告里有稿，格上也不写数', async () => {
    const { reports } = open({ report: reportResult([finished]) })
    await waitFor(() => { expect(within(panel()).getByText(/有 2 份稿等你看/)).toBeInTheDocument() })
    expect(reports().map(e => e.command)).toEqual([{ cmd: 'dreams-report', scope: APP }])
    expect(tab().querySelector('.pm-tab-count')).toBeNull()
  })
})

describe('读取中', () => {
  it('体检视图还在读：概览卡写「正在读取…」，不先写读不到设置', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'dreams', scope: APP })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ currentWorkspace: '/w/app', views: { checkups: { status: 'loading' }, pending: pendingOf([]) } }))
    expect(cardTitle()).toHaveTextContent(/^正在读取…$/)
    expect(card()).not.toHaveTextContent('读不到')
  })

  it('体检视图读到后：从「正在读取…」换成正常的页面，不出错', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'dreams', scope: APP })
    const gateway = createFakeGateway({ currentWorkspace: '/w/app', views: { checkups: { status: 'loading' }, pending: pendingOf([]) } })
    renderInShell(<MemoryPage nav={nav} />, gateway)
    expect(cardTitle()).toHaveTextContent(/^正在读取…$/)
    act(() => { gateway.setView('checkups', checkups()) })
    expect(cardTitle()).not.toHaveTextContent('正在读取')
    expect(modules()).toContain('梦境设置')
  })

  it('体检视图读不到：照旧写读不到记忆梦境的设置', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'dreams', scope: APP })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ currentWorkspace: '/w/app', views: { checkups: { status: 'error', message: 'boom' }, pending: pendingOf([]) } }))
    expect(cardTitle()).toHaveTextContent('读不到记忆梦境的设置和记录')
  })
})

describe('开着、这个项目没有记忆', () => {
  /** app 没有可体检的记忆（体检视图标成不可体检）。 */
  const empty = (): CheckupView => {
    const base = checkups()
    return { ...base, scopes: base.scopes.map(s => (s.scope.kind === 'workspace' && s.scope.workspacePath === '/w/app' ? { ...s, isCheckable: false } : s)) }
  }

  it('概览卡只写一句「这个项目暂时没有记忆，记忆梦境没有可整理的内容。」，不出状态、需要你决策的事、运行记录，只留梦境设置', async () => {
    const { reports } = open({ checkup: empty(), report: reportResult([finished]) })
    await waitFor(() => { expect(reports()).toHaveLength(1) })
    expect(cardTitle()).toHaveTextContent(/^这个项目暂时没有记忆，记忆梦境没有可整理的内容。$/)
    expect(lines()).toEqual([])
    expect(modules()).toEqual(['梦境设置'])
  })

  it('有梦境交来的事：需要你决策的事照常出', () => {
    open({ checkup: empty(), pending: pendingOf([draft('a')]) })
    expect(modules()).toEqual(['需要你决策的事', '梦境设置'])
  })

  it('最后一件处理完、待处理里没有这个项目的事了：需要你决策的事留到离开', () => {
    const { gateway } = open({ checkup: empty(), pending: pendingOf([draft('a')]) })
    act(() => { gateway.setView('pending', pendingOf([])) })
    expect(modules()).toEqual(['需要你决策的事', '梦境设置'])
  })
})

describe('开着：四块', () => {
  it('依次是概览卡、需要你决策的事、运行记录、梦境设置', async () => {
    open({ report: reportResult([finished]) })
    await waitFor(() => { expect(within(panel()).getByText(/有 2 份稿等你看/)).toBeInTheDocument() })
    expect(card()).toBeInTheDocument()
    expect(modules()).toEqual(['需要你决策的事', '运行记录', '梦境设置'])
  })

  /** app 最近一次运行；entryId 指向报告里的哪一次。 */
  const ran = (o: Partial<NonNullable<CheckupView['scopes'][number]['dreams']>['run']> = {}) =>
    checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'completed', at: NOW - 2 * 3_600_000, entryId: 'pd_run1', usageTokens: 12_300, ...o } }) } })
  /** 报告先不回，release 之后才回。 */
  const openWithLateReport = (checkup: CheckupView) => {
    let release!: (r: MemoryCommandResult) => void
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'dreams', scope: APP })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({
      currentWorkspace: '/w/app', views: { checkups: checkup, pending: pendingOf([]) },
      respond: c => (c.cmd === 'dreams-report' ? new Promise<MemoryCommandResult>((r) => { release = r }) : { ok: true, cmd: c.cmd }),
    }))
    return { nav, release: (r: MemoryCommandResult) => act(async () => { release(r) }) }
  }

  it('做完了：写整理了几条、这次和本周的用量，最后一行说能还原；右上「立即运行」', async () => {
    open({ checkup: ran(), pending: pendingOf([draft('a'), draft('b')]), report: reportResult([finished]) })
    await waitFor(() => { expect(lines()).toEqual([`整理了 2 条记忆·用了约 12,300 token·${WEEK}`, RESTORE]) })
    expect(cardTitle()).toHaveTextContent(/^上次运行完成$/)
    expect(within(card()).getByRole('button', { name: '立即运行' })).toBeInTheDocument()
  })

  it('报告还没读到：先不写整理了几条，做完过就照样说能还原', async () => {
    const { release } = openWithLateReport(ran())
    expect(cardTitle()).toHaveTextContent(/^上次运行完成$/)
    expect(lines()).toEqual([`用了约 12,300 token·${WEEK}`, RESTORE])
    await release(reportResult([finished]))
    expect(lines()[0]).toBe(`整理了 2 条记忆·用了约 12,300 token·${WEEK}`)
  })

  it('上次有改动、这次没改动：不把上一次的条数写成这一次的', async () => {
    const { release } = openWithLateReport(ran({ entryId: undefined }))
    await release(reportResult([finished]))
    expect(within(panel()).getByText(/有 2 份稿等你看/)).toBeInTheDocument()
    expect(lines()[0]).toBe(`用了约 12,300 token·${WEEK}`)
  })

  it('还没运行过：只写本周用量，不说能还原', async () => {
    open()
    await waitFor(() => { expect(module('运行记录')).toHaveTextContent('还没有运行记录。') })
    expect(cardTitle()).toHaveTextContent(/^还没运行过$/)
    expect(lines()).toEqual([WEEK])
  })

  it('正在运行、以前做完过：照样说能还原；一次都没收尾过就不说', async () => {
    const running = ran({ state: 'running', entryId: undefined, usageTokens: undefined })
    const { release } = openWithLateReport(running)
    expect(lines()).not.toContain(RESTORE)
    await release(reportResult([{ ...finished, entryId: 'pd_now', state: 'running' }]))
    expect(lines()).not.toContain(RESTORE)
  })

  it('正在运行、报告里有收了尾的运行：说能还原', async () => {
    open({ checkup: ran({ state: 'running', entryId: undefined, usageTokens: undefined }), report: reportResult([finished]) })
    await waitFor(() => { expect(lines()).toEqual([WEEK, '记忆梦境正在运行，有会话开始时会停下。', RESTORE]) })
    expect(cardTitle()).toHaveTextContent(/^正在运行$/)
  })

  it('正在运行、报告里已有这次的改动：不写整理了几条', async () => {
    open({ checkup: ran({ state: 'running', entryId: 'pd_now', usageTokens: undefined }), report: reportResult([finished, { ...finished, entryId: 'pd_now', at: finished.at + 1, state: 'running' }]) })
    await waitFor(() => { expect(lines()).toContain(RESTORE) })
    expect(lines()[0]).toBe(WEEK)
  })

  it('运行前快照关着时不说能还原', async () => {
    const view = ran()
    open({ checkup: { ...view, dreams: overview({ restoreSnapshots: false }) }, report: reportResult([finished]) })
    await waitFor(() => { expect(lines()).toEqual([`整理了 2 条记忆·用了约 12,300 token·${WEEK}`]) })
  })

  it('视图里没有运行前快照这一项（旧进程写的）按开着，照样说能还原', () => {
    const { restoreSnapshots: _dropped, ...legacy } = overview({ restoreSnapshots: true })
    open({ checkup: { ...ran(), dreams: legacy } })
    expect(lines()).toContain(RESTORE)
  })

  it('需要你决策的事：只列梦境来源，三档各一行默认收起；点开「建议关注」原位出稿卡，带「全选」', async () => {
    open({ pending: pendingOf([draft('a'), draft('b'), checkupAdvice]) })
    expect(within(module('需要你决策的事')).getAllByRole('button', { expanded: false }).map(b => b.querySelector('.pm-tier-name')?.textContent)).toEqual(['建议关注'])
    expect(tierRow('建议关注')).toHaveTextContent('2')
    fireEvent.click(tierRow('建议关注'))
    expect(module('需要你决策的事')).toHaveTextContent('内容 a')
    expect(module('需要你决策的事')).not.toHaveTextContent('很久没确认')
    expect(within(module('需要你决策的事')).getByRole('button', { name: '全选' })).toBeInTheDocument()
  })

  it('运行记录里点「有 N 份稿等你看」：留在梦境页，展开「建议关注」并滚过去、焦点落在档名行', async () => {
    const scrolled: Element[] = []
    stubPrototype(Element.prototype, 'scrollIntoView', { value: function (this: Element) { scrolled.push(this) } })
    const { nav } = open({ pending: pendingOf([draft('a'), draft('b')]), report: reportResult([finished]) })
    fireEvent.click(await within(panel()).findByRole('button', { name: /有 2 份稿等你看/ }))
    expect(nav.get().view).toBe('dreams')
    expect(tierRow('建议关注')).toHaveAttribute('aria-expanded', 'true')
    expect(tierRow('建议关注')).toHaveFocus()
    expect(scrolled).toContain(tierRow('建议关注'))
  })

  it('从待处理的「看原因 ›」过来：展开并滚到那一次运行，焦点落在它的标题行；排在前五次以外的先把列表展开', async () => {
    const scrolled: Element[] = []
    stubPrototype(Element.prototype, 'scrollIntoView', { value: function (this: Element) { scrolled.push(this) } })
    const past = Array.from({ length: 7 }, (_, i) => run({ entryId: `pd_r${i}`, at: NOW - (i + 1) * DAY }))
    const { nav } = open({ report: reportResult(past) })
    const items = () => [...module('运行记录').querySelectorAll<HTMLElement>('.pm-dreams-run-item')]
    await waitFor(() => { expect(items()).toHaveLength(5) })
    const toggle = (i: number) => items()[i]!.querySelector<HTMLElement>('.pm-dreams-run-toggle')!
    act(() => { nav.update({ view: 'dreams', section: 'runs', runId: 'pd_r2' }) })
    expect(items()).toHaveLength(5)
    expect(toggle(2)).toHaveAttribute('aria-expanded', 'true')
    expect(toggle(1)).toHaveAttribute('aria-expanded', 'false')
    expect(toggle(2)).toHaveFocus()
    expect(scrolled.at(-1)).toBe(items()[2])
    act(() => { nav.update({ view: 'dreams', section: 'runs', runId: 'pd_r6' }) })
    expect(items()).toHaveLength(7)
    expect(toggle(6)).toHaveAttribute('aria-expanded', 'true')
    expect(toggle(6)).toHaveFocus()
    expect(scrolled.at(-1)).toBe(items()[6])
  })

  it('从「看原因 ›」过来只滚一次：之后切走再回来、关掉梦境再开启，都不再滚过去、不抢焦点', async () => {
    const scrolled: Element[] = []
    stubPrototype(Element.prototype, 'scrollIntoView', { value: function (this: Element) { scrolled.push(this) } })
    const { nav, gateway } = open({ checkup: ran(), report: reportResult([finished, run({ entryId: 'pd_run0', at: NOW - 3 * DAY })]) })
    const target = () => module('运行记录').querySelectorAll<HTMLElement>('.pm-dreams-run-item')[1]
    const landed = () => scrolled.filter(e => e.classList.contains('pm-dreams-run-item')).length
    await waitFor(() => { expect(target()).toBeDefined() })
    act(() => { nav.update({ view: 'dreams', section: 'runs', runId: 'pd_run0' }) })
    expect(landed()).toBe(1)
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false }) } })) })
    expect(within(panel()).queryByRole('region', { name: '运行记录' })).toBeNull()
    act(() => { gateway.setView('checkups', ran()) })
    await waitFor(() => { expect(target()).toBeDefined() })
    expect(landed()).toBe(1)
    expect(target()!.querySelector('.pm-dreams-run-toggle')).not.toHaveFocus()
    fireEvent.click(screen.getByRole('tab', { name: /^待处理/ }))
    expect(nav.get().runId).toBeUndefined()
    fireEvent.click(tab())
    await waitFor(() => { expect(target()).toBeDefined() })
    expect(landed()).toBe(1)
  })

  it('报告还没读到时点「看原因 ›」过来：读到以后再展开、滚到那一次运行', async () => {
    const { nav, release } = openWithLateReport(ran())
    act(() => { nav.update({ view: 'dreams', section: 'runs', runId: 'pd_run0' }) })
    await release(reportResult([finished, run({ entryId: 'pd_run0', at: NOW - 3 * DAY })]))
    const target = module('运行记录').querySelectorAll<HTMLElement>('.pm-dreams-run-item')[1]!.querySelector('.pm-dreams-run-toggle')
    expect(target).toHaveAttribute('aria-expanded', 'true')
    expect(target).toHaveFocus()
  })

  it('运行记录：标题带次数，「还原到这次运行之前」在展开后的末尾', async () => {
    open({ report: reportResult([{ ...finished, chain: 'pd_run1', isRestorable: true }, run({ entryId: 'pd_run0', chain: 'pd_run0', isRestorable: true, at: NOW - 3 * DAY, changes: [{ op: 'op9', kind: 'edit', memoryId: 'm1', isUndoable: true }] as never })]) })
    const runs = module('运行记录')
    await waitFor(() => { expect(runs.querySelector('.pm-module-count')).toHaveTextContent('2') })
    const [first, second] = [...runs.querySelectorAll<HTMLElement>('.pm-dreams-run-item')]
    const restore = within(first!).getByRole('button', { name: '还原到这次运行之前' })
    expect(first!.querySelector('.pm-dreams-run-body')!.lastElementChild).toContainElement(restore)
    // 收着的那次不出还原入口
    expect(within(second!).queryByRole('button', { name: '还原到这次运行之前' })).toBeNull()
  })

  it('最近一次运行已还原：不写整理了几条', async () => {
    const { release } = openWithLateReport(ran())
    await release(reportResult([{ ...finished, chain: 'pd_run1', state: 'restored', restoredAt: NOW - 3_600_000 }]))
    expect(module('运行记录').querySelector('.pm-module-count')).toHaveTextContent('1')
    expect(lines()[0]).toBe(`用了约 12,300 token·${WEEK}`)
  })

  it('同一串的几次运行：运行记录标题的次数按串算，概览卡按整串数整理了几条', async () => {
    const segment = (entryId: string, at: number, op: string, memoryId: string) => run({
      entryId, chain: 'pd_a', at, names: { m1: '提交规范', m2: '部署流程', m3: '发版' }, changes: [{ op, kind: 'edit', memoryId, isUndoable: true }] as never,
    })
    open({ checkup: ran({ at: NOW - 3_600_000, entryId: 'pd_c' }), report: reportResult([segment('pd_c', NOW - 3_600_000, 'op3', 'm3'), segment('pd_b', NOW - 4_000_000, 'op2', 'm2'), segment('pd_a', NOW - 5_000_000, 'op1', 'm1')]) })
    await waitFor(() => { expect(lines()[0]).toMatch(/^整理了 3 条记忆·/) })
    expect(module('运行记录').querySelector('.pm-module-count')).toHaveTextContent('1')
  })

  it('梦境设置：项目三行（记忆梦境、回看补记、选择读哪些会话），两个下拉各发各的命令', () => {
    const { commands } = open()
    expect(settingLabels()).toEqual(['记忆梦境', '回看补记', '选择读哪些会话'])
    expect(module('梦境设置')).toHaveTextContent('运行时回看最近的对话，补记漏掉的')
    fireEvent.click(within(module('梦境设置')).getByRole('button', { name: /^「app」的记忆梦境：/ }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: '关' }))
    fireEvent.click(within(module('梦境设置')).getByRole('button', { name: /^「app」的回看补记：/ }))
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemradio', { name: '开' }))
    expect(commands().filter(c => c.cmd === 'set-dreams' || c.cmd === 'set-session-review')).toEqual<MemoryCommand[]>([
      { cmd: 'set-dreams', scope: APP, enabled: false },
      { cmd: 'set-session-review', scope: APP, enabled: true },
    ])
  })

  it('梦境设置：全局记忆只有「记忆梦境」一行', () => {
    open({ scope: GLOBAL })
    expect(settingLabels()).toEqual(['记忆梦境'])
  })

  it('梦境设置：下面一句写什么时候自动运行', () => {
    open({ checkup: checkups({ dreams: overview({ minIntervalDays: 7 }) }) })
    expect(module('梦境设置').querySelector('.pm-module-foot')).toHaveTextContent('没有会话在跑、记忆有变化、距上次满 7 天时自动运行。')
  })
})

describe('没开', () => {
  const off = checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } })

  it('只出一张说明卡和「开启」，不出其余三块；点了发 set-dreams 开', () => {
    const { commands } = open({ checkup: off, pending: pendingOf([draft('a')]) })
    expect(cardTitle()).toHaveTextContent(/^记忆梦境没有开启$/)
    expect(card()).toHaveTextContent('开启后，没有会话在跑时它会自己整理这个项目的记忆：合并重复、处理有把握的矛盾，拿不准的交给你。')
    expect(panel()).toHaveTextContent('开启后这个项目不再自动体检，改由记忆梦境每次运行时检查。')
    expect(modules()).toEqual([])
    expect(within(card()).queryByRole('button', { name: '立即运行' })).toBeNull()
    fireEvent.click(within(card()).getByRole('button', { name: '开启' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: APP, enabled: true })
  })

  it('全局记忆写全局记忆那两句', () => {
    open({ scope: GLOBAL, checkup: checkups({ scopes: { global: scopeDreams(GLOBAL, { enabled: false, isOwn: true }) } }) })
    expect(card()).toHaveTextContent('开启后，没有会话在跑时它会自己整理全局记忆：合并重复、处理有把握的矛盾，拿不准的交给你。')
    expect(panel()).toHaveTextContent('开启后全局记忆不再自动体检，改由记忆梦境每次运行时检查。')
  })

  it('开启没存上：卡里写一句，值仍按视图', async () => {
    open({ checkup: off, respond: c => (c.cmd === 'set-dreams' ? { ok: false, code: 'failed', detail: 'x' } : undefined) })
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: '开启' })) })
    expect(within(card()).getByRole('status')).toHaveTextContent('没存上，再试一次。')
    expect(cardTitle()).toHaveTextContent('记忆梦境没有开启')
  })
})

describe('「全部」', () => {
  it('排四块；标题写最近一次运行在哪、什么时候，小字写本周用量和默认开着还是关着，没有「立即运行」', () => {
    const view = checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'completed', at: NOW - 3 * DAY } }), '/w/blog': scopeDreams(BLOG, { run: { state: 'failed', at: NOW - DAY } }) } })
    open({ scope: { kind: 'all' }, checkup: view, pending: pendingOf([draft('a'), draft('b', [BLOG])]) })
    expect(modules()).toEqual(['需要你决策的事', '运行记录', '梦境设置'])
    expect(cardTitle()).toHaveTextContent(/^最近一次运行：10 月 16 日 10:00 · blog$/)
    expect(within(card()).queryByRole('button', { name: '立即运行' })).toBeNull()
    expect(lines()).toEqual([WEEK, '记忆梦境默认开着，没有会话运行时在后台整理记忆；各范围可以单独设置。'])
  })

  it('一次都没运行过；默认关着', () => {
    open({ scope: { kind: 'all' }, checkup: checkups({ dreams: overview({ defaultEnabled: false }) }) })
    expect(cardTitle()).toHaveTextContent(/^还没运行过$/)
    expect(lines()[1]).toBe('记忆梦境默认关着。打开后，没有会话运行时它在后台整理记忆；各范围可以单独设置。')
  })

  it('梦境设置两行设的是默认值，没有跟随项；单独设置了的列在各自的下拉里', () => {
    const view = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { enabled: false, isOwn: true }) } })
    const { commands } = open({ scope: { kind: 'all' }, checkup: view })
    expect(settingLabels()).toEqual(['记忆梦境', '回看补记'])
    fireEvent.click(within(module('梦境设置')).getByRole('button', { name: /^记忆梦境的默认设置：/ }))
    expect(within(screen.getByRole('menu')).getAllByRole('menuitemradio').map(i => i.getAttribute('aria-label'))).toEqual(['开', '关'])
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: '「blog」改回跟随' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: BLOG, enabled: 'follow' })
  })
})

describe('待处理页底部那一行', () => {
  const LINE = '记忆梦境自己处理掉的事不出现在这里，在运行记录里能看到，也能还原。'

  it('这个范围开着梦境：写那一行，点「看运行记录」跳到梦境页，焦点落在运行记录的标题上', async () => {
    const { nav } = open({ view: 'todo' })
    expect(panel()).toHaveTextContent(LINE)
    fireEvent.click(within(panel()).getByRole('button', { name: '看运行记录 ›' }))
    expect(nav.get().view).toBe('dreams')
    await waitFor(() => { expect(within(module('运行记录')).getByRole('heading', { name: '运行记录' })).toHaveFocus() })
  })

  it('这个范围没开梦境：不写', () => {
    open({ view: 'todo', checkup: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } }) })
    expect(panel()).not.toHaveTextContent(LINE)
  })
})
