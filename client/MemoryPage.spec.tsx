import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, sameScope, type DeletedView, type HealthView, type LibraryView, type MemoryCommand, type MemoryCommandResult, type PendingItem, type PendingView, type Scope } from '../src/gui/contract.ts'
import { createFakeGateway } from './gateway.fake.ts'
import { openMemoryPage } from './hosts/dsh/nav.ts'
import { createTranslator } from './i18n.tsx'
import { en } from './locales.ts'
import { MemoryPage } from './MemoryPage.tsx'
import { createNavStore, PANEL_ID } from './nav.ts'
import { slotCss } from './styles.ts'
import { memory, NOW, renderInShell } from './test-utils.tsx'
import { healthLayer, healthView, libraryView, pendingView, projectSwitch } from './test-views.ts'
import { PanelShell } from './ui/PanelShell.tsx'
import { BLOG, checkups, draftItem, reportResult, reviewOf, run, scopeDreams } from './dreams/test-fixtures.tsx'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const ZETA: Scope = { kind: 'workspace', workspacePath: '/w/zeta' }

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const a2 = memory({ id: 'a2', name: 'a2' })
const z1 = memory({ id: 'z1', name: 'z1', workspacePath: '/w/zeta' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })

/** 夹具：全局和 app 之间一条冲突，app 一条提升候选，zeta 一条密钥；建议整理 app、全局各一条；blog 只剩最近删除。 */
const items: PendingView['items'] = [
  { kind: 'secret', level: 'must-fix', memory: z1 },
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: '全局和 app 说法相反', left: g1, right: a1 },
  { kind: 'promote-candidate', level: 'your-call', decisionId: 'p1', firstSeenAt: 2, memory: a2 },
  { kind: 'advice', level: 'advice', type: 'stale', memories: [a1] },
  { kind: 'advice', level: 'advice', type: 'expired', memories: [g1] },
]
const pending: PendingView = pendingView({ dot: 'red', items })
const library: LibraryView = libraryView({
  memoryRoot: '/h/memories',
  layers: [
    { layer: GLOBAL, items: [g1] },
    { layer: APP, items: [a1, a2] },
    { layer: ZETA, items: [z1] },
  ],
})
const deleted: DeletedView = { version: GUI_VIEW_VERSION, items: [{ memory: b1, deletedAt: NOW - 1000, purgeAt: NOW + 5 * 86_400_000 }] }

function healthScope(scope: Scope, score: number | null, tier: 'green' | 'amber' | 'red', totalMemories = 1): HealthView['layers'][number] {
  return healthLayer({
    layer: scope, totalMemories, score, tier, gate: { secret: score === null }, lastCheckupAt: NOW - 86_400_000,
  })
}
const health: HealthView = healthView({ layers: [healthScope(GLOBAL, 85, 'green'), healthScope(APP, 60, 'amber', 2), healthScope(ZETA, null, 'red')] })

const views = { pending, library, deleted, health }

/** 主题索引：每个范围的记忆都还在「未整理」里。记忆查看默认按主题，打开时取它。 */
const respondTopics = (command: MemoryCommand): MemoryCommandResult => (command.cmd !== 'topic-groups' ? { ok: true, cmd: command.cmd } : {
  ok: true, cmd: command.cmd,
  topics: {
    status: 'ready', isComplete: true, organizedAt: null,
    groups: [{
      fileName: '_unsorted.md', name: '未整理', about: '', aliases: [], isUnsorted: true,
      members: (library.layers.find(l => sameScope(l.layer, command.layer))?.items ?? []).map(m => ({ id: m.id })),
    }],
  },
})

const rail = () => within(screen.getByRole('navigation', { name: '范围' }))
const railRow = (name: RegExp | string) => rail().getByRole('button', { name: typeof name === 'string' ? new RegExp(`^${name}`) : name })
const rowParts = (button: HTMLElement) => ({
  name: button.querySelector('.pm-rail-name')?.textContent,
  sub: button.querySelector('.pm-rail-sub')?.textContent,
  badge: button.querySelector('.pm-rail-badge')?.textContent ?? '',
})
const tab = (name: RegExp) => screen.getByRole('tab', { name })
// 记忆页的视图面板（记忆查看里另有分组方式的面板，嵌在它里面）
const panel = () => document.querySelector<HTMLElement>('.pm-page-panel[role="tabpanel"]')!
const cardTitles = () => within(panel()).queryAllByRole('heading', { level: 3 }).map(h => h.textContent)

function open(target: Parameters<typeof openMemoryPage>[2] = { view: 'todo' }, gateway = createFakeGateway({ currentWorkspace: '/w/app', views, respond: respondTopics })) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, target)
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

describe('左栏范围', () => {
  it('依次是「总览」「全局记忆」、各项目按显示名的字母序；只剩最近删除的项目也列出', () => {
    open()
    const names = rail().getAllByRole('button').map(b => rowParts(b).name)
    expect(names).toEqual(['总览', '全局记忆', 'app', 'blog', 'zeta'])
  })

  it('工作区的切换卡算一件待处理：归在工作区现在用的项目，那个项目还没有记忆也列出；页签、总览、别的范围各算各的', () => {
    const card = projectSwitch({ projectKey: '/w/new', memoryCount: 0 })
    open({ view: 'todo', scope: { kind: 'all' } }, createFakeGateway({ views: { ...views, pending: pendingView({ extraItems: [card] }) } }))
    expect(rail().getAllByRole('button').map(b => { const { name, badge } = rowParts(b); return [name, badge] })).toEqual([
      ['总览', '1，1 件待处理'], ['全局记忆', ''], ['app', ''], ['blog', ''], ['new', '1，1 件待处理'], ['zeta', ''],
    ])
    expect(tab(/^待处理/)).toHaveTextContent('待处理1')
    fireEvent.click(railRow('app'))
    expect(tab(/^待处理/)).toHaveTextContent('待处理0')
    fireEvent.click(railRow('new'))
    expect(tab(/^待处理/)).toHaveTextContent('待处理1')
    expect(cardTitles()).toEqual(['这个文件夹以前留下了一份记忆，要切换吗？'])
  })

  it('每行副行写条数和分数，有密钥写「暂不打分」；「总览」写「N 个项目和全局记忆」', () => {
    open()
    expect(rail().getAllByRole('button').map(b => rowParts(b).sub)).toEqual([
      '3 个项目和全局记忆', '1 条 · 85 分', '2 条 · 60 分', '0 条', '1 条 · 暂不打分',
    ])
  })

  it('一个项目都没有：「总览」的副行、标题行写「只有全局记忆」，体检页概览卡只写全局记忆，不写「0 个项目」', () => {
    const globalOnly = {
      pending: { ...pending, dot: 'none' as const, items: [] },
      library: { ...library, layers: [{ layer: GLOBAL, items: [g1] }] },
      deleted: { ...deleted, items: [] },
      health: { ...health, layers: [healthScope(GLOBAL, 85, 'green')] },
    }
    open({ view: 'todo', scope: { kind: 'all' } }, createFakeGateway({ views: globalOnly }))
    expect(rowParts(railRow('总览')).sub).toBe('只有全局记忆')
    expect(document.querySelector('.pm-head')).toHaveTextContent('只有全局记忆')
    // 概览卡在记忆体检页签里：只写全局记忆；体检视图没给，最后一行是读不到的原因
    fireEvent.click(tab(/^记忆体检/))
    expect([...document.querySelectorAll('.pm-summary p')].map(p => p.textContent)).toEqual(['立即体检会检查全局记忆。', '还没有生成这份数据。'])
    expect(document.body).not.toHaveTextContent('0 个项目')
  })

  it.each([
    ['还没读到', { status: 'loading' as const }],
    ['读取失败', { status: 'error' as const, message: 'boom' }],
  ])('记忆%s时副行不写条数，分数照写', (_label, libraryState) => {
    open({ view: 'todo' }, createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, library: libraryState } }))
    expect(rowParts(railRow('全局记忆')).sub).toBe('85 分')
    expect(rowParts(railRow('app')).sub).toBe('60 分')
    expect(rowParts(railRow('zeta')).sub).toBe('暂不打分')
    expect(rail().getAllByRole('button').map(b => rowParts(b).sub).join('|')).not.toMatch(/\d+ 条/)
  })

  it('配置文件关掉体检：副行只写条数，不写分数', () => {
    open({ view: 'todo' }, createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, health: { ...health, governanceEnabled: false } } }))
    expect(rail().getAllByRole('button').map(b => rowParts(b).sub)).toEqual([
      '3 个项目和全局记忆', '1 条', '2 条', '0 条', '1 条',
    ])
  })

  it('配置文件关掉体检：最近删除里融合时并入删掉的那一行不给「撤销本次融合」', () => {
    const merged: DeletedView = { version: GUI_VIEW_VERSION, items: [{ memory: a1, deletedAt: NOW - 1000, purgeAt: NOW + 5 * 86_400_000, cause: { decisionId: 'c1', verdict: 'plan-applied', counterpartId: 'g1', snapshotId: 's1' } }] }
    const gateway = (governanceEnabled: boolean) => createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, deleted: merged, health: { ...health, governanceEnabled } } })
    open({ view: 'deleted' }, gateway(true))
    expect(within(panel()).getByRole('button', { name: '撤销本次融合' })).toBeInTheDocument()
    cleanup()
    open({ view: 'deleted' }, gateway(false))
    expect(within(panel()).queryByRole('button', { name: '撤销本次融合' })).toBeNull()
  })

  it('有事要处理的行带标记和件数：密钥红三角，其余琥珀圆点；读屏念「N 件待处理」，含密钥时说明；「总览」按条目去重', () => {
    open()
    const marker = (name: string) => railRow(name).querySelector('.pm-marker')?.getAttribute('data-pm-marker')
    expect(rowParts(railRow('总览')).badge).toBe('3，3 件待处理，含密钥')
    expect(marker('总览')).toBe('secret')
    expect(rowParts(railRow('全局记忆')).badge).toBe('1，1 件待处理')
    expect(marker('全局记忆')).toBe('pending')
    expect(rowParts(railRow('app')).badge).toBe('2，2 件待处理')
    expect(rowParts(railRow('blog')).badge).toBe('')
    expect(rowParts(railRow('zeta')).badge).toBe('1，1 件待处理，含密钥')
    expect(marker('zeta')).toBe('secret')
  })

  it('加上一张「几个项目另有规定」卡（列着 app、zeta 和一个没有记忆的项目）：各行件数和列出的范围都不变', () => {
    open()
    const rows = () => rail().getAllByRole('button').map(b => [rowParts(b).name, rowParts(b).badge])
    const before = rows()
    cleanup()
    const card: PendingView['items'][number] = {
      kind: 'global-default', level: 'advice', decisionId: 'gd1', cardFingerprint: 'cf', memory: g1,
      projects: ['/w/app', '/w/zeta', '/w/other'].map(workspace => ({ workspace, counterparts: [{ kind: 'memory' as const, quote: '' }], moreCount: 0 })),
    }
    const withCard = [...items, card]
    open({ view: 'todo' }, createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, pending: { ...pending, items: withCard } }, respond: respondTopics }))
    expect(rows()).toEqual(before)
  })

  it('点一行：写回导航、标为当前，右栏只看这个范围，按它借会话', () => {
    const { nav, gateway } = open()
    fireEvent.click(railRow('zeta'))
    expect(nav.get().scope).toEqual(ZETA)
    expect(railRow('zeta')).toHaveAttribute('aria-current', 'true')
    expect(railRow('总览')).not.toHaveAttribute('aria-current')
    expect(gateway.sessionRequests.at(-1)).toBe('/w/zeta')
    fireEvent.click(railRow('全局记忆'))
    expect(gateway.sessionRequests.at(-1)).toBeUndefined()
  })

  it('每次打开请求刷新一次视图（外面改过的文件靠它显示出来）；页内换范围、换借来的会话不再请求', () => {
    const { gateway } = open()
    expect(gateway.freshRequests).toEqual(['fake-session'])
    fireEvent.click(railRow('zeta'))
    act(() => { gateway.setSession({ kind: 'ready', sessionId: 'other', cwd: '/w/zeta' }) })
    expect(gateway.freshRequests).toEqual(['fake-session'])
    cleanup()
    open(undefined, gateway)
    expect(gateway.freshRequests).toEqual(['fake-session', 'other'])
  })

  it('上下键在范围间移动并选中，焦点跟着走；只有选中行在 Tab 序列里', () => {
    const { nav } = open()
    railRow('总览').focus()
    fireEvent.keyDown(railRow('总览'), { key: 'ArrowDown' })
    expect(nav.get().scope).toEqual(GLOBAL)
    expect(railRow('全局记忆')).toHaveFocus()
    fireEvent.keyDown(railRow('全局记忆'), { key: 'ArrowDown' })
    expect(railRow('app')).toHaveFocus()
    fireEvent.keyDown(railRow('app'), { key: 'ArrowUp' })
    fireEvent.keyDown(railRow('全局记忆'), { key: 'ArrowUp' })
    expect(nav.get().scope).toEqual({ kind: 'all' })
    fireEvent.keyDown(railRow('总览'), { key: 'ArrowUp' })
    expect(railRow('总览')).toHaveFocus()
    expect(rail().getAllByRole('button').map(b => b.tabIndex)).toEqual([0, -1, -1, -1, -1])
  })

  it('底部「插件设置」跳插件页里本插件的配置', () => {
    const openSettings = vi.fn()
    const nav = createNavStore(undefined, { openSettings })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ views }))
    fireEvent.click(screen.getByRole('button', { name: '插件设置' }))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })
})

describe('标题行与顶部概况', () => {
  const heading = () => document.querySelector<HTMLElement>('.pm-head-title')!
  /** 顶部概况的健康分格。 */
  const statusBar = () => document.querySelector<HTMLElement>('.pm-overview-cell .pm-overview-body')

  it('标题行：项目只写名称、不露路径，全局写「所有项目共用」，总览写「N 个项目和全局记忆」', () => {
    open({ view: 'todo', scope: APP })
    expect(heading()).toHaveTextContent('app')
    expect(heading().parentElement).not.toHaveTextContent('/w/app')
    expect(heading().parentElement!.querySelector('[title="/w/app"]')).toBeNull()
    fireEvent.click(railRow('全局记忆'))
    expect(heading()).toHaveTextContent('全局记忆')
    expect(heading().parentElement).toHaveTextContent('所有项目共用')
    fireEvent.click(railRow('总览'))
    expect(heading()).toHaveTextContent('总览')
    expect(document.querySelector('.pm-head')).toHaveTextContent('3 个项目和全局记忆')
  })

  it('分数分档：85 / 60 / 40 分别是绿、琥珀、红圆点，写良好 / 需要留意 / 有问题', () => {
    const scored: HealthView = { ...health, layers: [healthScope(GLOBAL, 85, 'green'), healthScope(APP, 60, 'amber'), healthScope(ZETA, 40, 'red')] }
    open({ view: 'checkup', scope: GLOBAL }, createFakeGateway({ views: { ...views, health: scored } }))
    const check = (text: RegExp, marker: string) => {
      expect(statusBar()).toHaveTextContent(text)
      expect(statusBar()!.querySelector('.pm-marker')).toHaveClass(marker)
    }
    check(/^85 分\s*良好$/, 'pm-marker--ok')
    fireEvent.click(railRow('app'))
    check(/^60 分\s*需要留意$/, 'pm-marker--pending')
    fireEvent.click(railRow('zeta'))
    check(/^40 分\s*有问题$/, 'pm-marker--error')
  })

  it('有密钥的范围：健康分格红三角、不打分，写「暂不打分」；条目在严重一档', () => {
    open({ view: 'checkup', scope: ZETA })
    expect(statusBar()).toHaveTextContent(/^暂不打分$/)
    expect(statusBar()).not.toHaveTextContent(/\d+ 分/)
    expect(statusBar()!.querySelector('.pm-marker')).toHaveAttribute('data-pm-marker', 'secret')
    fireEvent.click(tab(/^待处理/))
    expect(within(panel()).getByRole('heading', { level: 2 })).toHaveTextContent('严重')
  })

  it('「总览」的顶部概况不打总分，写不打分的范围数和其余的分数区间', () => {
    open({ view: 'checkup', scope: { kind: 'all' } })
    expect(statusBar()).toHaveTextContent(/^1 个项目暂不打分\s*其余 60–85 分$/)
  })
})

describe('视图切换与按范围筛选', () => {
  it('五个视图依次是待处理、记忆体检、记忆梦境、记忆查看、最近删除；计数跟着范围，最近删除为 0 时不写数；待处理只写严重和需处理的件数，不另写建议关注', () => {
    open({ view: 'todo', scope: APP })
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['待处理2', '记忆体检', '记忆梦境', '记忆查看2', '最近删除'])
    fireEvent.click(railRow('总览'))
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['待处理3', '记忆体检', '记忆梦境', '记忆查看4', '最近删除1'])
  })

  it('「记忆梦境」页签不带稿数：待处理视图里有梦境稿、打开过记忆梦境也一样（稿算在待处理的建议关注里）', async () => {
    const draftCard: PendingItem = {
      kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'i1', source: 'review' }, draftKind: 'create',
      runAt: NOW - 1000, scopes: [APP], name: '提交信息用英文', content: '提交信息一律用英文。', excerpts: [],
    }
    const report = reportResult([run({ review: reviewOf([draftItem()]) })])
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views: { ...views, pending: { ...pending, items: [...pending.items, draftCard] } },
      respond: c => (c.cmd === 'dreams-report' ? report : respondTopics(c)),
    })
    open({ view: 'dreams', scope: APP }, gateway)
    await waitFor(() => { expect(gateway.executed.some(e => e.command.cmd === 'dreams-report')).toBe(true) })
    expect(tab(/^记忆梦境/)).toHaveTextContent(/^记忆梦境$/)
  })

  it.each([
    ['读取出错', { status: 'error', message: '读不出' }],
    ['缺失', { status: 'missing' }],
    ['版本过旧', { status: 'outdated' }],
    ['就绪、没带保留期', { status: 'ready', data: library }],
  ] as const)('采纳稿改前版本过期的说明按运行报告带的保留期写（报告带 7 天），和记忆查看视图%s无关', async (_state, libraryState) => {
    const adopted = draftItem({ draftState: 'adopted', receiptOp: 'op1', memoryId: 'm1', isAdoptable: false, blockReason: 'expired' })
    const report = reportResult([run({ names: { m1: '包管理' }, review: reviewOf([adopted]) })], true, 7 * 86_400_000)
    const gateway = createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, library: libraryState }, respond: c => (c.cmd === 'dreams-report' ? report : respondTopics(c)) })
    open({ view: 'dreams', scope: APP }, gateway)
    expect(await screen.findByText('改前版本已超过 7 天，撤不了')).toBeInTheDocument()
  })

  it('记忆梦境开着时，待处理、记忆查看视图重写也重取报告（采纳、撤销会改这两份）', async () => {
    const { gateway } = open({ view: 'dreams', scope: APP })
    const reports = () => gateway.executed.filter(e => e.command.cmd === 'dreams-report').length
    await waitFor(() => { expect(reports()).toBe(1) })
    act(() => { gateway.setView('pending', { ...pending, generatedAt: NOW + 1 }) })
    await waitFor(() => { expect(reports()).toBe(2) })
    act(() => { gateway.setView('library', { ...library, generatedAt: NOW + 2 }) })
    await waitFor(() => { expect(reports()).toBe(3) })
  })

  it('blog 的记忆梦境一直在跑，在 app 点立即运行、排队中：切到全局，按钮「立即运行」能点、没有排队说明；切回 app 仍「排队中…」、概览卡小字仍是排队说明；只发了一次 run-dreams', async () => {
    const dreamsView = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { run: { state: 'running', at: NOW - 60_000, entryId: 'pd_blog' } }) } })
    const held = new Promise<MemoryCommandResult>(() => {})
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views: { ...views, checkups: dreamsView },
      respond: c => c.cmd === 'run-dreams' ? held : c.cmd === 'dreams-report' ? reportResult([]) : respondTopics(c),
    })
    open({ view: 'dreams', scope: APP }, gateway)
    const dreamsStatus = () => document.querySelectorAll('.pm-summary p')[1]!
    const QUEUED = '排队中：一次只运行一个范围。「blog」正在运行，轮到这里时自动开始。'
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(screen.getByRole('button', { name: '排队中…' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(railRow('全局记忆'))
    expect(screen.getByRole('button', { name: '立即运行' })).not.toHaveAttribute('aria-disabled')
    expect(panel()).not.toHaveTextContent('排队中')
    fireEvent.click(railRow('app'))
    expect(screen.getByRole('button', { name: '排队中…' })).toHaveAttribute('aria-disabled', 'true')
    expect(dreamsStatus()).toHaveTextContent(QUEUED)
    fireEvent.click(screen.getByRole('button', { name: '排队中…' }))
    expect(gateway.executed.filter(e => e.command.cmd === 'run-dreams')).toHaveLength(1)
  })

  it('app 排在 blog 后面时切到全局，命令这时回 not-due；切回 app：按钮回到「立即运行」，下面仍写这次为什么没运行', async () => {
    const dreamsView = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { run: { state: 'running', at: NOW - 60_000, entryId: 'pd_blog' } }) } })
    let settle!: (result: MemoryCommandResult) => void
    const held = new Promise<MemoryCommandResult>((resolve) => { settle = resolve })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views: { ...views, checkups: dreamsView },
      respond: c => c.cmd === 'run-dreams' ? held : c.cmd === 'dreams-report' ? reportResult([]) : respondTopics(c),
    })
    open({ view: 'dreams', scope: APP }, gateway)
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(screen.getByRole('button', { name: '排队中…' })).toBeInTheDocument()
    fireEvent.click(railRow('全局记忆'))
    await act(async () => { settle({ ok: true, cmd: 'run-dreams', dreams: { kind: 'not-due' } }) })
    fireEvent.click(railRow('app'))
    expect(screen.getByRole('button', { name: '立即运行' })).not.toHaveAttribute('aria-disabled')
    const note = within(panel()).getByText('记忆梦境的记录读不全，这次没运行。')
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toHaveTextContent(/^记忆梦境的记录读不全，这次没运行。$/)
    expect(within(panel()).queryByRole('alert')).toBeNull()
  })

  it('五格视图切换等分宽度，格里的名称和计数能折行', () => {
    open({ view: 'todo', scope: APP })
    expect(document.querySelector('.pm-main > .pm-tabs')).not.toBeNull()
    expect(screen.getByRole('tablist', { name: '记忆视图' }).style.gridTemplateColumns).toBe('repeat(5, minmax(0, 1fr))')
    const rule = (selector: string) => slotCss('page').match(new RegExp(`(?:^|\\n)${selector.replace(/[.>-]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('.pm-main > .pm-tabs .pm-tab')).toMatch(/white-space: normal/)
    expect(rule('.pm-main > .pm-tabs .pm-tab')).toMatch(/height: auto/)
    expect(rule('.pm-main > .pm-tabs .pm-tab')).toMatch(/min-width: 0/)
  })

  it('英文界面：To do、Checkup、Brewing Dreams、Browse、Recently deleted', () => {
    const nav = createNavStore()
    render(<PanelShell gateway={createFakeGateway({ views })} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['To do3', 'Checkup', 'Brewing Dreams', 'Browse4', 'Recently deleted1'])
  })

  it('左栏件数和视图切换里的「处理 N」一致', () => {
    open()
    for (const name of ['总览', '全局记忆', 'app', 'zeta']) {
      fireEvent.click(railRow(name))
      const n = rowParts(railRow(name)).badge.split('，')[0]
      expect(tab(/^待处理/).querySelector('.pm-tab-count')?.textContent).toBe(n)
    }
  })

  it('只有一个读不出的文件：待处理页签和左栏都写 1（读不出的文件算待处理）', () => {
    const unreadable: PendingItem = { kind: 'unreadable-file', level: 'your-call', layer: APP, filePath: '/h/memories/app/bad.md', relativePath: 'bad.md', error: 'bad yaml' }
    open({ view: 'todo', scope: APP }, createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, pending: { ...pending, dot: 'amber', items: [unreadable] } }, respond: respondTopics }))
    expect(tab(/^待处理/).querySelector('.pm-tab-count')?.textContent).toBe('1')
    expect(rowParts(railRow('app')).badge).toBe('1，1 件待处理')
    expect(rowParts(railRow('总览')).badge).toBe('1，1 件待处理')
  })

  it('选 app：处理视图只出现和 app 有关的条目；全局和 app 之间的冲突在全局、app 里都出现，在「总览」里只出现一次', () => {
    open({ view: 'todo', scope: APP })
    expect(cardTitles()).toEqual(['全局和 app 说法相反', '这条适合所有项目', '很久没确认'])
    fireEvent.click(railRow('全局记忆'))
    expect(cardTitles()).toEqual(['全局和 app 说法相反', '已过有效期'])
    fireEvent.click(railRow('总览'))
    expect(cardTitles().filter(title => title === '全局和 app 说法相反')).toHaveLength(1)
  })

  it('「总览」里每条带范围胶囊（跨两个范围的带两个），选了具体范围就不带', () => {
    open()
    const chips = (title: string) => {
      const card = within(panel()).getByRole('heading', { level: 3, name: title }).closest('header')!
      return [...card.querySelectorAll('.pm-pending-scope')].map(c => c.textContent)
    }
    expect(chips('全局和 app 说法相反')).toEqual(['全局记忆', 'app'])
    expect(chips('这条记忆里有密钥')).toEqual(['zeta'])
    fireEvent.click(railRow('app'))
    expect(chips('全局和 app 说法相反')).toEqual([])
  })

  it('换范围：上一个范围刚处理的结果卡不跟过来，也不写「都处理完了」', async () => {
    open({ view: 'todo', scope: GLOBAL })
    fireEvent.click(within(panel()).getByRole('button', { name: '不再提醒' }))
    await within(panel()).findByText('不再扣分；内容改了会重新提醒。')
    fireEvent.click(railRow('blog'))
    expect(within(panel()).queryByText('不再扣分；内容改了会重新提醒。')).toBeNull()
    expect(within(panel()).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(within(panel()).queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
  })

  it('左右键切视图，写回导航', () => {
    const { nav } = open()
    tab(/^待处理/).focus()
    fireEvent.keyDown(tab(/^待处理/), { key: 'ArrowRight' })
    expect(nav.get().view).toBe('checkup')
    expect(tab(/^记忆体检/)).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(tab(/^记忆体检/), { key: 'ArrowRight' })
    expect(nav.get().view).toBe('dreams')
    expect(tab(/^记忆梦境/)).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(tab(/^记忆梦境/), { key: 'ArrowRight' })
    expect(nav.get().view).toBe('library')
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(tab(/^记忆查看/), { key: 'ArrowRight' })
    expect(nav.get().view).toBe('deleted')
  })

  it('视图切换：右键到头绕回第一个、左键绕回最后一个，Home / End 到首尾，焦点跟着走', () => {
    const { nav } = open()
    tab(/^待处理/).focus()
    fireEvent.keyDown(tab(/^待处理/), { key: 'End' })
    expect(nav.get().view).toBe('deleted')
    expect(tab(/^最近删除/)).toHaveFocus()
    fireEvent.keyDown(tab(/^最近删除/), { key: 'ArrowRight' })
    expect(nav.get().view).toBe('todo')
    expect(tab(/^待处理/)).toHaveFocus()
    fireEvent.keyDown(tab(/^待处理/), { key: 'ArrowLeft' })
    expect(nav.get().view).toBe('deleted')
    expect(tab(/^最近删除/)).toHaveFocus()
    fireEvent.keyDown(tab(/^最近删除/), { key: 'Home' })
    expect(nav.get().view).toBe('todo')
    expect(tab(/^待处理/)).toHaveFocus()
    fireEvent.keyDown(tab(/^待处理/), { key: 'ArrowRight' })
    expect(tab(/^记忆体检/)).toHaveFocus()
    fireEvent.keyDown(tab(/^记忆体检/), { key: 'ArrowLeft' })
    expect(tab(/^待处理/)).toHaveFocus()
  })

  it('入口直达：先写目标再切面板，页面跟着目标走', () => {
    const nav = createNavStore()
    const order: string[] = []
    const selectPanel = vi.fn(() => { order.push('select') })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ views }))
    nav.subscribe(() => { order.push('nav') })
    act(() => { openMemoryPage({ layout: { selectPanel } }, nav, { view: 'library', scope: APP, memoryId: 'a2' }) })
    expect(order).toEqual(['nav', 'select'])
    expect(selectPanel).toHaveBeenCalledWith(PANEL_ID)
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
  })
})

describe('落点与旧导航目标', () => {
  const titleRow = () => document.querySelector<HTMLElement>('.pm-head-main')!

  it('从左栏图标进（没有入口写目标）落在「总览」的处理视图', () => {
    const nav = createNavStore({ view: 'library', scope: APP })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ currentWorkspace: '/w/app', views }))
    expect(nav.get()).toEqual({ view: 'todo' })
    expect(railRow('总览')).toHaveAttribute('aria-current', 'true')
    expect(tab(/^待处理/)).toHaveAttribute('aria-selected', 'true')
  })

  it('从对话进来落在那个对话的项目，标题行和左栏都标「当前对话」', () => {
    open({ view: 'todo', fromChat: true })
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
    expect(tab(/^待处理/)).toHaveAttribute('aria-selected', 'true')
    expect(within(titleRow()).getAllByText(/./).map(el => el.textContent)).toEqual(['app', '当前对话'])
    expect(rowParts(railRow('app')).sub).toMatch(/· 当前对话$/)
    expect(rowParts(railRow('全局记忆')).sub).not.toMatch(/当前对话/)
  })

  it('对话的项目路径带末尾分隔符、视图里不带：认成同一个项目，左栏只列一次，件数照算，选它仍写视图里的路径', () => {
    const { nav } = open({ view: 'todo', fromChat: true }, createFakeGateway({ currentWorkspace: '/w/app/', views }))
    expect(rail().getAllByRole('button').map(b => rowParts(b).name)).toEqual(['总览', '全局记忆', 'app', 'blog', 'zeta'])
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
    expect(rowParts(railRow('app')).sub).toMatch(/· 当前对话$/)
    expect(screen.getAllByRole('tab').map(t => t.textContent)).toEqual(['待处理2', '记忆体检', '记忆梦境', '记忆查看2', '最近删除'])
    fireEvent.click(railRow('zeta'))
    fireEvent.click(railRow('app'))
    expect(nav.get().scope).toEqual(APP)
  })

  it('不是从对话进来的不标「当前对话」', () => {
    open({ view: 'todo', scope: APP })
    expect(titleRow()).not.toHaveTextContent('当前对话')
    expect(rowParts(railRow('app')).sub).not.toMatch(/当前对话/)
  })

  it('对话的项目没有待处理也没有建议关注：落在记忆查看；没有记忆也列进左栏', () => {
    open({ view: 'todo', fromChat: true }, createFakeGateway({ currentWorkspace: '/w/new', views }))
    expect(railRow('new')).toHaveAttribute('aria-current', 'true')
    expect(rail().getAllByRole('button').map(b => rowParts(b).name)).toEqual(['总览', '全局记忆', 'app', 'blog', 'new', 'zeta'])
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    // 落点只改一次：用户自己切回处理视图就停在处理
    fireEvent.click(tab(/^待处理/))
    expect(tab(/^待处理/)).toHaveAttribute('aria-selected', 'true')
  })

  it('从对话进来带了组或记忆：照目标落，不改去记忆查看', () => {
    open({ view: 'todo', fromChat: true, level: 'your-call' }, createFakeGateway({ currentWorkspace: '/w/blog', views }))
    expect(tab(/^待处理/)).toHaveAttribute('aria-selected', 'true')
  })

  it('对话不在项目里：落在全局', () => {
    open({ view: 'todo', fromChat: true }, createFakeGateway({ currentWorkspace: undefined, views }))
    expect(railRow('全局记忆')).toHaveAttribute('aria-current', 'true')
  })

  it('「查看详情」落在那条记忆所在范围的记忆查看，主题读到后高亮那一行', async () => {
    open({ view: 'library', scope: APP, memoryId: 'a2', fromChat: true })
    await act(async () => {})
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    expect(within(panel()).getAllByRole('listitem').filter(li => li.classList.contains('pm-flash'))).toHaveLength(1)
  })

  it('旧目标「健康」落在记忆体检页', () => {
    const { nav } = open({ tab: 'health', level: 'must-fix' })
    expect(nav.get()).toEqual({ view: 'checkup', level: 'must-fix' })
    expect(tab(/^记忆体检/)).toHaveAttribute('aria-selected', 'true')
  })

  it('旧目标「待处理」「全部记忆」「最近删除」分别落在待处理、记忆查看、最近删除', () => {
    for (const [legacy, name] of [['pending', /^待处理/], ['library', /^记忆查看/], ['deleted', /^最近删除/]] as const) {
      open({ tab: legacy })
      expect(tab(name)).toHaveAttribute('aria-selected', 'true')
      cleanup()
    }
  })
})

describe('记忆查看：落点、折叠与滚动', () => {
  const groupToggle = (title: string) => within(panel()).getByRole('button', { name: new RegExp(`^${title}\\d`) })
  const main = () => document.querySelector<HTMLElement>('.pm-main')!
  const scrollTo = (top: number) => { main().scrollTop = top; fireEvent.scroll(main()) }

  it('旧目标「总览」带记忆：落到这条记忆所在的范围，高亮那一行；查不到的留在「总览」', async () => {
    const { nav } = open({ tab: 'library', memoryId: 'a2' })
    await act(async () => {})
    expect(nav.get().scope).toEqual(APP)
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
    expect(within(panel()).getAllByRole('listitem').filter(li => li.classList.contains('pm-flash'))).toHaveLength(1)
    cleanup()
    const { nav: other } = open({ tab: 'library', memoryId: 'gone' })
    expect(other.get().scope).toBeUndefined()
    expect(railRow('总览')).toHaveAttribute('aria-current', 'true')
  })

  it('折叠状态和分组方式切到处理再切回来、换范围再回来都还在；换范围清空搜索', async () => {
    open({ view: 'library', scope: APP })
    await act(async () => {})
    fireEvent.click(within(panel()).getByRole('tab', { name: '按类型' }))
    fireEvent.click(groupToggle('行为偏好'))
    fireEvent.click(tab(/^待处理/))
    fireEvent.click(tab(/^记忆查看/))
    expect(groupToggle('行为偏好')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.change(within(panel()).getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '没有这种东西' } })
    fireEvent.click(railRow('全局记忆'))
    fireEvent.click(railRow('app'))
    expect(within(panel()).getByRole('searchbox', { name: '搜索记忆' })).toHaveValue('')
    expect(within(panel()).getByRole('tab', { name: '按类型' })).toHaveAttribute('aria-selected', 'true')
    expect(groupToggle('行为偏好')).toHaveAttribute('aria-expanded', 'false')
  })

  it('换范围、切视图再回来，滚动位置还原；没来过的从顶部开始', () => {
    open({ view: 'library', scope: APP })
    scrollTo(300)
    fireEvent.click(railRow('全局记忆'))
    expect(main().scrollTop).toBe(0)
    scrollTo(50)
    fireEvent.click(railRow('app'))
    expect(main().scrollTop).toBe(300)
    fireEvent.click(tab(/^最近删除/))
    expect(main().scrollTop).toBe(0)
    fireEvent.click(tab(/^记忆查看/))
    expect(main().scrollTop).toBe(300)
    fireEvent.click(railRow('全局记忆'))
    expect(main().scrollTop).toBe(50)
  })

  it('处理视图里点「几个项目另有规定」卡的「去改这条记忆」：落到全局的记忆查看，主题读到后这条全局记忆那一行高亮并接住焦点，不发处理命令', async () => {
    const card: PendingView['items'][number] = {
      kind: 'global-default', level: 'advice', decisionId: 'gd1', cardFingerprint: 'cf', memory: g1,
      projects: ['/w/app', '/w/zeta'].map(workspace => ({ workspace, counterparts: [{ kind: 'memory' as const, quote: '' }], moreCount: 0 })),
    }
    const withCard = [...items, card]
    const { gateway } = open({ view: 'todo' }, createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, pending: { ...pending, items: withCard } }, respond: respondTopics }))
    fireEvent.click(within(panel()).getByRole('button', { name: '去改这条记忆' }))
    await act(async () => {})
    expect(railRow('全局记忆')).toHaveAttribute('aria-current', 'true')
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    const flashing = within(panel()).getAllByRole('listitem').filter(li => li.classList.contains('pm-flash'))
    expect(flashing).toHaveLength(1)
    expect(flashing[0]).toHaveFocus()
    expect(gateway.executed.map(e => e.command.cmd).filter(cmd => cmd !== 'topic-groups')).toEqual([])
  })

  it('在「总览」点卡片上的范围名：落到那个范围的记忆查看，主题读到后那一行高亮并接住焦点，不还原那个范围上次的滚动；点左栏「总览」回到原处', async () => {
    open({ view: 'library', scope: APP })
    await act(async () => {})
    scrollTo(80)
    fireEvent.click(railRow('总览'))
    fireEvent.click(groupToggle('更早'))
    scrollTo(200)
    fireEvent.click(within(panel()).getAllByRole('button', { name: '到「app」查看这条' })[1]!)
    await act(async () => {})
    expect(railRow('app')).toHaveAttribute('aria-current', 'true')
    expect(tab(/^记忆查看/)).toHaveAttribute('aria-selected', 'true')
    const flashing = within(panel()).getAllByRole('listitem').filter(li => li.classList.contains('pm-flash'))
    expect(flashing).toHaveLength(1)
    expect(flashing[0]).toHaveFocus()
    expect(main().scrollTop).toBe(200)
    fireEvent.click(railRow('总览'))
    expect(main().scrollTop).toBe(200)
    expect(groupToggle('更早')).toHaveAttribute('aria-expanded', 'true')
  })
})

describe('窄屏', () => {
  const select = () => screen.getByRole('combobox', { name: '范围' })

  it('「范围」下拉列出全部、全局、各项目，选了就换范围；旁边「设置」跳插件页', () => {
    const openSettings = vi.fn()
    const nav = createNavStore(undefined, { openSettings })
    renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ views }))
    expect(within(select()).getAllByRole('option').map(o => o.textContent)).toEqual(['总览', '全局记忆', 'app', 'blog', 'zeta'])
    expect(select()).toHaveDisplayValue('总览')
    fireEvent.change(select(), { target: { value: within(select()).getByRole('option', { name: 'zeta' }).getAttribute('value') } })
    expect(nav.get().scope).toEqual(ZETA)
    expect(document.querySelector('.pm-head-title')).toHaveTextContent('zeta')
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    expect(openSettings).toHaveBeenCalledTimes(1)
  })

  it('别的范围还有待处理时下拉下面一行「其他范围还有 N 件待处理 ›」，带密钥时是红三角；点了回到「总览」', () => {
    const { nav } = open({ view: 'todo', scope: APP })
    const others = screen.getByRole('button', { name: /^其他范围还有/ })
    expect(others).toHaveTextContent('其他范围还有 1 件待处理 ›')
    expect(others.querySelector('.pm-marker')).toHaveAttribute('data-pm-marker', 'secret')
    fireEvent.click(others)
    expect(nav.get().scope).toEqual({ kind: 'all' })
    expect(screen.queryByRole('button', { name: /^其他范围还有/ })).toBeNull()
  })

  it('其他范围按条目去重：跨全局和 app 的冲突在 app 里算本范围', () => {
    open({ view: 'todo', scope: ZETA })
    expect(screen.getByRole('button', { name: /^其他范围还有/ })).toHaveTextContent('其他范围还有 2 件待处理 ›')
  })
})

describe('「重要、等你定」与待处理记录读不全', () => {
  const held = (over: Partial<Extract<PendingView['items'][number], { kind: 'important-pending' }>> = {}): PendingView['items'][number] => ({
    kind: 'important-pending', level: 'your-call', decisionId: 'h1', firstSeenAt: 3, summary: '端口改了', left: g1, right: a1,
    fromKind: 'conflict', cause: 'locked', verdicts: ['dismiss'], scopes: [GLOBAL, APP], ...over,
  })
  const withPending = (heldItems: PendingView['items'], isIncomplete = false) => {
    const view: PendingView = { ...pending, dot: 'amber', items: heldItems, ...(isIncomplete ? { isIncomplete: true as const } : {}) }
    return createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, pending: view }, respond: respondTopics })
  }
  const count = () => tab(/^待处理/).querySelector('.pm-tab-count')?.textContent

  it('跨全局和 app 的一条：「总览」只计一次，全局、app 各计一次，带琥珀圆点', () => {
    open({ view: 'todo' }, withPending([held()]))
    expect(rowParts(railRow('总览')).badge).toBe('1，1 件待处理')
    expect(rowParts(railRow('全局记忆')).badge).toBe('1，1 件待处理')
    expect(rowParts(railRow('app')).badge).toBe('1，1 件待处理')
    expect(railRow('app').querySelector('.pm-marker')?.getAttribute('data-pm-marker')).toBe('pending')
    expect(rowParts(railRow('zeta')).badge).toBe('')
    expect(count()).toBe('1')
  })

  it('两个成员都读不到：仍按账本记下的范围计数', () => {
    open({ view: 'todo' }, withPending([held({ left: null, right: null, scopes: [ZETA] })]))
    expect(rowParts(railRow('zeta')).badge).toBe('1，1 件待处理')
    expect(rowParts(railRow('全局记忆')).badge).toBe('')
  })

  it('读不全、一条都没读到：处理的件数和每个范围行都写「读不到」，不写 0 也不留空', () => {
    open({ view: 'todo' }, withPending([], true))
    expect(count()).toBe('读不到')
    for (const name of ['总览', '全局记忆', 'app', 'blog', 'zeta']) expect(rowParts(railRow(name)).badge).toBe('读不到，待处理件数读不到')
    expect(railRow('全局记忆').querySelector('.pm-marker')).toBeNull()
  })

  it('读不全、读到了条目：件数仍写「读不到」，有读到的范围照常带圆点；有密钥时是红三角', () => {
    open({ view: 'todo' }, withPending([held(), { kind: 'secret', level: 'must-fix', memory: z1 }], true))
    expect(count()).toBe('读不到')
    expect(rowParts(railRow('app')).badge).toBe('读不到，待处理件数读不到')
    expect(railRow('app').querySelector('.pm-marker')?.getAttribute('data-pm-marker')).toBe('pending')
    expect(railRow('zeta').querySelector('.pm-marker')?.getAttribute('data-pm-marker')).toBe('secret')
    expect(railRow('总览').querySelector('.pm-marker')?.getAttribute('data-pm-marker')).toBe('secret')
  })

  it('窄屏：读不全时下拉下面一行写其他范围读不到，0 条也出现，点了回到「总览」', () => {
    const { nav } = open({ view: 'todo', scope: APP }, withPending([], true))
    const others = screen.getByRole('button', { name: /^其他范围的待处理/ })
    expect(others).toHaveTextContent('其他范围的待处理件数读不到 ›')
    expect(others.querySelector('.pm-marker')).toBeNull()
    fireEvent.click(others)
    expect(nav.get().scope).toEqual({ kind: 'all' })
  })

  it('从对话进来、读不全且一条都没读到：停在处理视图，不改去记忆查看', () => {
    open({ view: 'todo', fromChat: true }, withPending([], true))
    expect(tab(/^待处理/)).toHaveAttribute('aria-selected', 'true')
    expect(within(panel()).getByText('待处理记录有读不出的，件数可能不全')).toBeInTheDocument()
  })

  it('读全之后回到原样：件数写数字，没有「读不到」', () => {
    const gateway = withPending([held()], true)
    open({ view: 'todo' }, gateway)
    act(() => { gateway.setView('pending', { ...pending, dot: 'amber', items: [held()] }) })
    expect(count()).toBe('1')
    expect(rowParts(railRow('app')).badge).toBe('1，1 件待处理')
    // 这份夹具没有体检视图，概况的治理策略一格照实写读不到；待处理相关的地方都不再写
    expect(screen.getByText('待处理', { selector: '.pm-overview-title' }).closest('.pm-overview-cell')).not.toHaveTextContent('读不到')
    expect(panel()).not.toHaveTextContent('读不到')
    expect(screen.queryByText(/待处理件数读不到/)).toBeNull()
  })
})

describe('没有会话', () => {
  it('显示空态和「开始一次对话后，这里会显示记忆和体检结果。」；没有左栏、标题行、视图切换和顶部概况', () => {
    renderInShell(<MemoryPage nav={createNavStore()} />, createFakeGateway({ session: { kind: 'none' }, views }))
    expect(screen.getByRole('status')).toHaveTextContent('开始一次对话后，这里会显示记忆和体检结果。')
    expect(screen.queryByRole('navigation', { name: '范围' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: '范围' })).toBeNull()
    expect(document.querySelector('.pm-head-title')).toBeNull()
    expect(screen.queryByRole('tab')).toBeNull()
    expect(document.querySelector('.pm-overview')).toBeNull()
  })
})
