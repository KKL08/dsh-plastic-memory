import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, renderHook, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type MemoryCommand, type MemoryCommandResult, type ProjectName, type ProjectsView, type Scope } from '../src/gui/contract.ts'
import { overview, scopeDreams } from './dreams/test-fixtures.tsx'
import { createHostGateway, fileAddress, MEMORY_ROOT_KEY } from './hosts/dsh/gateway-dsh.ts'
import { createFakeGateway, type FakeGatewayInit } from './gateway.fake.ts'
import { viewPath } from './gateway.ts'
import { openMemoryPage } from './hosts/dsh/nav.ts'
import { createTranslator } from './i18n.tsx'
import { en, zh } from './locales.ts'
import { MemoryPage } from './MemoryPage.tsx'
import { ALL_SCOPE, createNavStore, type MemoryView, type PageScope } from './nav.ts'
import { projectLabel } from './project-name.tsx'
import { SidebarTab } from './hosts/dsh/sidebar/SidebarTab.tsx'
import { fakeHostContext, memory, NOW, renderInShell } from './test-utils.tsx'
import { checkupScope, checkupView, healthLayer, healthView, libraryView, pendingView } from './test-views.ts'

// 项目在界面上的名字：服务端给的名字和区分信息在各处怎么写。

const at = (workspacePath: string): Extract<Scope, { kind: 'workspace' }> => ({ kind: 'workspace', workspacePath })
const PAY = '/home/someone/work/pay-service'
const COMPANY = '/home/someone/work/company/api'
const SITE = '/home/someone/work/site'
const OLD = '/home/someone/old-blog'
const FORKED = '/home/someone/legacy/api#0c1d2e3f'

const projects: ProjectName[] = [
  { projectKey: PAY, name: '支付服务', folder: PAY },
  { projectKey: COMPANY, name: 'api', hint: 'company', folder: COMPANY },
  { projectKey: SITE, name: 'site', folder: SITE, sharedBy: ['官网', '活动页'] },
  { projectKey: OLD, name: 'old-blog', folder: OLD, isUnlinked: true, updatedAt: new Date(2025, 7, 20).getTime() },
  { projectKey: FORKED, name: 'api', hint: 'legacy', folder: '/home/someone/legacy/api', isUnlinked: true, updatedAt: new Date(2025, 4, 9).getTime() },
]
const names = (list: ProjectName[] = projects): ProjectsView => ({ version: GUI_VIEW_VERSION, projects: list })
const keys = projects.map(p => p.projectKey)
const card = (projectKey: string) => memory({ id: `m-${keys.indexOf(projectKey)}`, name: `记忆 ${keys.indexOf(projectKey)}`, workspacePath: projectKey })

const views = {
  projects: names(),
  library: libraryView({ layers: keys.map(key => ({ layer: at(key), items: [card(key)] })) }),
  health: healthView({ layers: keys.map(key => healthLayer({ layer: at(key), score: 90, lastCheckupAt: NOW })) }),
  checkups: checkupView({ scopes: [checkupScope(), ...keys.map(key => checkupScope({ scope: at(key), lastCheckupAt: NOW }))] }),
  pending: pendingView({ items: [{ kind: 'advice', level: 'advice', type: 'stale', memories: [card(PAY)] }] }),
} satisfies FakeGatewayInit['views']

const respond = (command: MemoryCommand): MemoryCommandResult => ({ ok: true, cmd: command.cmd })

async function open(view: MemoryView, scope: PageScope = ALL_SCOPE, init: FakeGatewayInit = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view, scope })
  const page = renderInShell(<MemoryPage nav={nav} />, createFakeGateway({ views, respond, ...init }))
  await act(async () => {})
  return { nav, ...page }
}
const rail = () => screen.getByRole('navigation', { name: '范围' })
const rows = () => [...rail().querySelectorAll('.pm-rail-scope')].map(b => [b.querySelector('.pm-rail-name')!.textContent, b.querySelector('.pm-rail-sub')!.textContent])
const head = () => document.querySelector<HTMLElement>('.pm-head')!
const panel = () => document.querySelector<HTMLElement>('.pm-page-panel')!

describe('写成一段字', () => {
  const label = (dict: typeof zh, key: string, list: ProjectName[] | null = projects) => projectLabel(key, Object.assign(createTranslator(dict), { projects: list ?? undefined }))

  it('有工作区在用写标题，同名的带上级目录，没有工作区在用的写未关联，两样都有的都带；几个工作区共用的只写名字', () => {
    expect(keys.map(key => label(zh, key))).toEqual(['支付服务', 'api（company）', 'site', 'old-blog（未关联）', 'api（legacy，未关联）'])
    expect(keys.map(key => label(en as typeof zh, key))).toEqual(['支付服务', 'api (company)', 'site', 'old-blog (unlinked)', 'api (legacy, unlinked)'])
  })

  it('没读到名字、或不在里面：写文件夹名，另起的键不带后缀；末尾多一个分隔符认作同一个项目', () => {
    expect([PAY, FORKED, '/w/none'].map(key => label(zh, key, null))).toEqual(['pay-service', 'api', 'none'])
    expect(label(zh, '/w/new#0c1d2e3f')).toBe('new')
    expect(label(zh, `${PAY}/`)).toBe('支付服务')
  })
})

describe('同一个项目在记忆页各处的名字一致', () => {
  /** 整页（含悬停、读屏文字）都写工作区的标题，没有一处露出文件夹名。 */
  const expectNamed = (el: HTMLElement) => {
    expect(el.textContent).toContain('支付服务')
    expect(el.innerHTML.replace(/value="[^"]*"/g, '')).not.toContain('pay-service')
  }

  it.each(['todo', 'checkup', 'dreams', 'library'] as const)('%s：总览和项目自己的页面', async (view) => {
    const { nav } = await open(view)
    expectNamed(rail())
    expect(document.body.innerHTML.replace(/value="[^"]*"/g, '')).not.toMatch(/pay-service|#0c1d2e3f/)
    await act(async () => { nav.update({ scope: at(PAY) }) })
    expect(within(head()).getByRole('heading', { level: 2 })).toHaveTextContent(/^支付服务$/)
    expect(document.body.innerHTML.replace(/value="[^"]*"/g, '')).not.toContain('pay-service')
  })

  it.each(['checkup', 'dreams'] as const)('%s：项目自己的菜单标题', async (view) => {
    const dreams = checkupView({ dreams: overview(), scopes: [checkupScope(), checkupScope({ scope: at(PAY), dreams: scopeDreams(at(PAY)) })] })
    await open(view, at(PAY), view === 'dreams' ? { views: { ...views, checkups: dreams } } : {})
    fireEvent.click(screen.getAllByRole('button').find(b => b.getAttribute('aria-haspopup') === 'menu')!)
    expectNamed(screen.getByRole('menu').parentElement!)
  })

  it('待处理的卡', async () => {
    await open('todo')
    const tier = panel().querySelector<HTMLButtonElement>('.pm-tier-row[aria-expanded="false"]')
    if (tier !== null) fireEvent.click(tier)
    expectNamed(panel())
  })

  it('记忆详情', async () => {
    const detail = { memory: card(PAY), status: 'active' as const, history: { versions: [], isComplete: true }, links: { edges: [], isComplete: true } }
    const { nav } = await open('library', at(PAY), { respond: c => (c.cmd === 'memory-detail' ? { ok: true, cmd: c.cmd, detail } : respond(c)) })
    await act(async () => { nav.update({ view: 'library', memoryId: 'm-0', detail: true }) })
    const info = document.querySelector<HTMLElement>('.pm-detail .pm-mc-meta')
    expect(info).toHaveTextContent('支付服务')
  })

  it('右侧栏的面包屑', async () => {
    renderInShell(<SidebarTab sessionId="s1" workspacePath={PAY} openPage={vi.fn()} />, createFakeGateway({ currentWorkspace: PAY, views, respond }))
    await act(async () => {})
    expect(document.querySelector('.pm-side-crumb')).toHaveTextContent('支付服务')
  })
})

describe('左栏', () => {
  it('没有工作区在用的排在最后、前面写「未关联」；副行写条数和认得出它的那一样，有一个工作区在用的照常写分数', async () => {
    await open('library')
    expect(rows()).toEqual([
      ['总览', '5 个项目和全局记忆'], ['全局记忆', '0 条'],
      ['api company', '1 条 · 90 分'], ['site', '1 条 · 2 个工作区共用'], ['支付服务', '1 条 · 90 分'],
      ['api legacy', '1 条 · 2025 年 5 月 9 日更新'], ['old-blog', '1 条 · 2025 年 8 月 20 日更新'],
    ])
    const group = within(rail()).getByText('未关联')
    expect(within(rail()).getAllByText('未关联')).toHaveLength(1)
    expect(group.closest('li')!.querySelector('.pm-rail-name')).toHaveTextContent('api legacy')
  })

  it('项目都有工作区在用：没有「未关联」这一行', async () => {
    const linked = [{ projectKey: PAY, name: '支付服务', folder: PAY }]
    await open('library', ALL_SCOPE, { views: { projects: names(linked), library: libraryView({ layers: [{ layer: at(PAY), items: [card(PAY)] }] }) } })
    expect(within(rail()).queryByText('未关联')).toBeNull()
  })

  it('名字晚到：先写文件夹名，读到后换成工作区的标题', async () => {
    const { gateway } = await open('library', at(PAY), { views: { ...views, projects: { status: 'missing' } } })
    expect(head()).toHaveTextContent('pay-service')
    act(() => { gateway.setView('projects', names()) })
    expect(within(head()).getByRole('heading', { level: 2 })).toHaveTextContent(/^支付服务$/)
  })
})

describe('标题行', () => {
  const chips = () => [...head().querySelectorAll('.pm-chip')].map(c => c.textContent)
  const note = () => head().querySelector('.pm-head-note')?.textContent

  it.each([
    ['一个工作区在用', PAY, '支付服务', [], undefined],
    ['同名', COMPANY, 'api company', [], undefined],
    ['几个工作区共用', SITE, 'site', ['2 个工作区共用'], '工作区「官网」「活动页」都在用这份记忆。'],
    ['没有工作区在用', OLD, 'old-blog', ['未关联'], '以前在 ~/old-blog，2025 年 8 月 20 日更新'],
    ['没有工作区在用，还有同名', FORKED, 'api legacy', ['未关联'], '以前在 ~/legacy/api，2025 年 5 月 9 日更新'],
  ])('%s', async (_label, key, title, marks, line) => {
    await open('library', at(key))
    expect(within(head()).getByRole('heading', { level: 2 }).textContent).toBe(title)
    expect(chips()).toEqual(marks)
    expect(note()).toBe(line)
  })

  it('没有工作区在用、也没有在用的记忆：不写以前在哪', async () => {
    await open('library', at(OLD), { views: { projects: names([{ projectKey: OLD, name: 'old-blog', folder: OLD, isUnlinked: true }]) } })
    expect(chips()).toEqual(['未关联'])
    expect(note()).toBeUndefined()
  })
})

it('跨项目的确认带上区分信息', async () => {
  const refused = { ok: false as const, cmd: 'confirm', code: 'cross-workspace' as const, rejected: [{ id: 'm-4', workspacePath: FORKED }] }
  const item = { kind: 'advice' as const, level: 'advice' as const, type: 'stale' as const, memories: [card(FORKED)] }
  await open('todo', at(FORKED), { views: { ...views, pending: pendingView({ items: [item] }) }, respond: c => (c.cmd === 'confirm' ? refused : respond(c)) })
  const tier = panel().querySelector<HTMLButtonElement>('.pm-tier-row[aria-expanded="false"]')
  if (tier !== null) fireEvent.click(tier)
  await act(async () => { fireEvent.click(within(panel()).getByRole('button', { name: '按建议处理' })) })
  expect(screen.getByText('这条记忆属于「api（legacy，未关联）」项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
})

it('读宿主上的名字视图：经选中的会话读，不为它发命令', async () => {
  localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
  const path = viewPath('/h/memories', 'projects', 's1')
  const execute = vi.fn()
  const ctx = fakeHostContext({
    remote: {
      commands: { execute },
      workspaceFiles: { read: async () => ({ ok: true as const, value: { absolutePath: path, version: 'v1', text: JSON.stringify(names()) } }) },
    },
  })
  const sessions = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, updatedAt: 1, retainedBy: { mainView: 1 } } }, phase: 'ready' as const }
  const bound = createHostGateway(ctx)({
    useSessions: selector => selector(sessions),
    useResource: address => address === fileAddress('s1', path)
      ? { status: 'live', value: { absolutePath: path, version: 'v1' }, failure: undefined }
      : { status: 'none', value: undefined, failure: undefined },
  })
  const { result } = renderHook(() => bound.useProjectNames())
  expect(result.current).toBeUndefined()
  await waitFor(() => { expect(result.current).toEqual(projects) })
  expect(execute).not.toHaveBeenCalled()
})

describe('中文句子里的项目名', () => {
  // 工作区的标题多是中文：嵌进句子时带「」、两边不留空格
  it.each([
    ['checkup.run.hint.workspace', 'name'],
    ['checkup.run.busy.workspace', 'name'],
    ['checkup.run.busy.dreams.workspace', 'name'],
    ['checkup.run.busy.organize.workspace', 'name'],
    ['checkup.run.busy.restore.workspace', 'name'],
    ['checkup.auto.title.workspace', 'name'],
    ['checkup.auto.own.backAria', 'name'],
    ['checkup.auto.dreams.goAria', 'name'],
    ['checkup.auto.foot.workspace', 'name'],
    ['checkup.card.running.workspace', 'name'],
    ['checkup.card.organizing.workspace', 'name'],
    ['checkup.card.restoring.workspace', 'name'],
    ['dreams.menu.title.workspace', 'name'],
    ['dreams.status.queued.workspace', 'name'],
    ['dreams.menu.title.review.workspace', 'name'],
    ['pending.promote.titleIn', 'name'],
    ['pending.result.moved', 'name'],
    ['pending.unified.crossDup.plan', 'project'],
    ['pending.unified.crossDup.promoteIn', 'project'],
    ['pending.unified.misplaced.toGlobalWhy', 'project'],
    ['pending.unified.misplaced.toProjectPlan', 'project'],
  ] as const)('%s', (key, param) => {
    const text = zh[key]
    expect(text).toContain(`「{${param}}」`)
    expect(text).not.toMatch(new RegExp(` 「\\{${param}\\}」|「\\{${param}\\}」 `))
  })

  it('移到别的项目前的确认，英文和中文一样给项目名加引号', () => {
    expect(en['pending.cross.moveBody']).toContain('“{name}”')
  })
})
