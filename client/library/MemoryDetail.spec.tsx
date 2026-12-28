// 记忆查看里的记忆详情：行尾「详情」打开，历史版本区、一层关联图；对假网关断言画出什么、发了哪些命令。
import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  HistoryEntry, LibraryView, LinkEdge, MemoryCommand, MemoryCommandResult, MemoryDetail, PendingView,
  RecentAction, VersionDetail,
} from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { ALL_SCOPE, createNavStore, type NavStore, type PageScope } from '../nav.ts'
import { PanelShell } from '../ui/PanelShell.tsx'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { libraryView, pendingView } from '../test-views.ts'
import { LibraryTab } from './LibraryTab.tsx'
import { relationGraphCss } from './RelationGraph.tsx'
import type { GroupingMemory } from './groups.tsx'

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const DAY = 24 * 60 * 60 * 1000
/** 这里测的是按类型分组下的行为：记忆页这一次打开里选了按类型。按主题见 LibraryTopics.spec.tsx。 */
const byType = (): GroupingMemory => ({ current: 'type' })

const deploy = memory({ id: 'a1', name: '部署方式', content: '部署走 release 分支', digest: 'd1' })

function library(): LibraryView {
  return libraryView({ layers: [{ layer: app, items: [deploy, memory({ id: 'a2', content: '提交前跑 typecheck', digest: 'd2' })] }] })
}

const version = (patch: Partial<HistoryEntry> = {}): HistoryEntry => ({
  versionId: '20261010T000000000Z', startedAt: NOW - 20 * DAY, endedAt: NOW - 7 * DAY, reason: '从 main 分支改成 release 分支', ...patch,
})

function detail(patch: Partial<MemoryDetail> = {}): MemoryDetail {
  return {
    memory: deploy, status: 'active',
    history: { versions: [version()], isComplete: true },
    links: { edges: [], isComplete: true },
    ...patch,
  }
}

type Respond = (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>

function setup(respond: Respond, nav: NavStore = createNavStore({ view: 'library', scope: app }), pending?: PendingView | { status: 'loading' | 'missing' | 'outdated' } | { status: 'error'; message: string }, scope: PageScope = app) {
  const gateway = createFakeGateway({ session, views: { library: library(), ...(pending === undefined ? {} : { pending }) }, respond })
  return { nav, ...renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={scope} session={session} now={NOW} />, gateway) }
}

/** 空的待处理视图：读到了、没有矛盾。 */
const noPending = (): PendingView => pendingView()

const okDetail = (d: MemoryDetail): Respond => command =>
  command.cmd === 'memory-detail' ? { ok: true, cmd: command.cmd, detail: d } : { ok: true, cmd: command.cmd }

async function openDetail(text = '部署走 release 分支') {
  const row = screen.getByText(text).closest('li')!
  await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '详情' })) })
}

const history = () => screen.getByRole('region', { name: '历史版本' })

describe('打开详情', () => {
  it('点「详情」：按这一条的作用域发 memory-detail，列表原位换成详情（名称、卡片）；「返回列表」回到列表，来的那一行高亮', async () => {
    const { gateway } = setup(okDetail(detail()))
    await openDetail()
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'memory-detail', memoryId: 'a1', layer: app }])
    expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
    expect(screen.queryByText('提交前跑 typecheck')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(screen.getByText('提交前跑 typecheck')).toBeInTheDocument()
    expect(screen.getByText('部署走 release 分支').closest('li')).toHaveClass('pm-flash')
  })

  it('读取中写「正在读取」；这一条已经不在（not-found）：如实说已经不在了', async () => {
    let answer!: (r: MemoryCommandResult) => void
    setup(() => new Promise((resolve) => { answer = resolve }))
    await openDetail()
    expect(screen.getByRole('status')).toHaveTextContent('正在读取…')
    await act(async () => { answer({ ok: false, cmd: 'memory-detail', code: 'not-found' }) })
    expect(screen.getByRole('status')).toHaveTextContent('这条记忆已经不在了。')
  })

  it('这一条读不出（作用域没读全，failed）：说读不出来，不说已经不在', async () => {
    setup(command => ({ ok: false, cmd: command.cmd, code: 'failed', detail: '这个作用域有读不出的文件或目录' }))
    await openDetail()
    expect(screen.getByRole('status')).toHaveTextContent('没有读出来：这个作用域有读不出的文件或目录')
    expect(screen.getByRole('status')).not.toHaveTextContent('已经不在')
  })

  it('这一条读不出、服务端只有中文原话：英文界面写英文原因，原话在悬停提示里', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: command => ({ ok: false, cmd: command.cmd, code: 'failed', detail: '这个作用域有读不出的文件或目录' }) })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Details' })[0]!) })
    expect(screen.getByRole('status')).toHaveTextContent(/^Could not read it: Something went wrong\. Hover for the original message\.$/)
    expect(screen.getByRole('status')).toHaveAttribute('title', '这个作用域有读不出的文件或目录')
  })

  it('被取代的记忆：名称旁标「已被取代」', async () => {
    setup(okDetail(detail({ status: 'superseded' })))
    await openDetail()
    expect(screen.getByRole('heading', { name: '部署方式' }).parentElement).toHaveTextContent('已被取代')
  })

  it('修改面板里有没保存的输入时点「详情」：先原位问，确认放弃才打开', async () => {
    const { gateway } = setup(okDetail(detail()))
    const row = screen.getByText('提交前跑 typecheck').closest('li')!
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '修改' })) })
    fireEvent.change(within(row).getByRole('textbox'), { target: { value: '写了一半' } })
    await openDetail()
    expect(gateway.executed).toEqual([])
    const ask = within(screen.getByText('部署走 release 分支').closest('li')!).getByRole('group', { name: '放弃刚写的内容？' })
    await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: '放弃' })) })
    expect(gateway.executed.map(e => e.command.cmd)).toEqual(['memory-detail'])
  })

  it('详情开着时，从别的入口导航到同一范围里的另一条（不带 detail）：关掉详情，回到列表并定位到那一条', async () => {
    const { nav } = setup(okDetail(detail()))
    await openDetail()
    await act(async () => { nav.update({ view: 'library', memoryId: 'a2' }) })
    expect(screen.queryByRole('button', { name: '返回列表' })).toBeNull()
    expect(screen.getByText('提交前跑 typecheck').closest('li')).toHaveClass('pm-flash')
  })

  it('从「总览」打开详情再返回列表：不往导航里写，左栏范围不动；来的那一行照样高亮', async () => {
    const nav = createNavStore({ view: 'library', scope: ALL_SCOPE })
    const { gateway } = setup(okDetail(detail()), nav, undefined, ALL_SCOPE)
    // 「全部」按最近更新分段，早的那段默认收起：让这一条落在展开的那段里
    await act(async () => { gateway.setView('library', { ...library(), layers: [{ layer: app, items: [{ ...deploy, updatedAt: NOW }] }] }) })
    const before = nav.get()
    await openDetail()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(nav.get()).toBe(before)
    expect(screen.getByText('部署走 release 分支').closest('li')).toHaveClass('pm-flash')
  })

  it('焦点：打开详情落在「返回列表」；返回时落在来的那一行，那一行已经不在列表里就落在搜索框', async () => {
    const { gateway } = setup(okDetail(detail()))
    await openDetail()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '返回列表' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(document.activeElement).toBe(screen.getByText('部署走 release 分支').closest('li'))
    await openDetail()
    await act(async () => { gateway.setView('library', { ...library(), layers: [{ layer: app, items: [memory({ id: 'a2', content: '提交前跑 typecheck', digest: 'd2' })] }] }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(document.activeElement).toBe(screen.getByRole('searchbox'))
  })

  it('借来的会话换了一个（都就绪）：详情不重新读取，展开着的一版还开着', async () => {
    const read: VersionDetail = { status: 'found', versionId: 'v1', name: '部署方式', summary: '摘要', content: '旧的写法', tags: [] }
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: command => command.cmd === 'read-version' ? { ok: true, cmd: command.cmd, version: read } : okDetail(detail({ history: { versions: [version({ versionId: 'v1' })], isComplete: true } }))(command) })
    const nav = createNavStore({ view: 'library', scope: app })
    const tree = (s: BorrowedSession) => <PanelShell gateway={gateway} t={createTranslator(zh)}><LibraryTab grouping={byType()} nav={nav} scope={app} session={s} now={NOW} /></PanelShell>
    const { rerender } = renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, gateway)
    rerender(tree(session))
    await openDetail()
    await act(async () => { fireEvent.click(within(history()).getByRole('button', { expanded: false })) })
    const sent = gateway.executed.length
    await act(async () => { rerender(tree({ kind: 'ready', sessionId: 's2', cwd: '/w/app' })) })
    expect(gateway.executed).toHaveLength(sent)
    expect(within(history()).getByText('旧的写法')).toBeInTheDocument()
  })

  it('导航目标带 detail：一挂载就打开那一条的详情', async () => {
    const nav = createNavStore({ view: 'library', scope: app, memoryId: 'a1', detail: true })
    const { gateway } = setup(okDetail(detail()), nav)
    await act(async () => {})
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'memory-detail', memoryId: 'a1', layer: app }])
    expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
  })
})

describe('历史版本区', () => {
  it('每版一行，新的在前：时段、状态、变化原因、事实时间、出处会话（露前 8 位，悬停看全）；并进来的只标「并入自」', async () => {
    const versions = [
      version({ versionId: 'v3', reason: '并进来的那条换了', mergedFrom: { id: 'a9', name: '旧部署记录' } }),
      version({ versionId: 'v2', factTime: '2026-03', sourceSessionId: 'sess-1234567890' }),
      version({ versionId: 'v1', reason: '' }),
    ]
    setup(okDetail(detail({ history: { versions, isComplete: true } })))
    await openDetail()
    const rows = within(history()).getAllByRole('listitem')
    expect(rows.map(r => r.textContent)).toEqual([
      '9 月 27 日 – 10 月 10 日并进来的那条换了并入自「旧部署记录」',
      '9 月 27 日 – 10 月 10 日旧版从 main 分支改成 release 分支事实时间 2026-03出处会话 sess-123…',
      '9 月 27 日 – 10 月 10 日旧版没有记下变化原因',
    ])
    expect(within(rows[1]!).getByText('出处会话 sess-123…')).toHaveAttribute('title', 'sess-1234567890')
    expect(within(history()).queryByText('还没有历史版本。')).toBeNull()
  })

  it('点开一版：发 read-version 读它的内容，按纯文本显示；再点收起', async () => {
    const read: VersionDetail = { status: 'found', versionId: 'v1', name: '部署方式', summary: '摘要', content: '旧的写法 <b>不加粗</b>', tags: [] }
    const { gateway } = setup(command => command.cmd === 'read-version' ? { ok: true, cmd: command.cmd, version: read } : okDetail(detail({ history: { versions: [version({ versionId: 'v1' })], isComplete: true } }))(command))
    await openDetail()
    const toggle = within(history()).getByRole('button', { expanded: false })
    await act(async () => { fireEvent.click(toggle) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'read-version', memoryId: 'a1', layer: app, versionId: 'v1' })
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(history()).getByText('旧的写法 <b>不加粗</b>')).toBeInTheDocument()
    expect(history().querySelector('b')).toBeNull()
    await act(async () => { fireEvent.click(toggle) })
    expect(within(history()).queryByText('旧的写法 <b>不加粗</b>')).toBeNull()
  })

  it('点开一版读不出、已不在、历史不全时没找到：各说各的，不显示内容', async () => {
    const answers: VersionDetail[] = [{ status: 'unreadable' }, { status: 'missing', isComplete: true }, { status: 'missing', isComplete: false }]
    const versions = [version({ versionId: 'v3' }), version({ versionId: 'v2' }), version({ versionId: 'v1' })]
    setup(command => command.cmd === 'read-version'
      ? { ok: true, cmd: command.cmd, version: answers[['v3', 'v2', 'v1'].indexOf(command.versionId)]! }
      : okDetail(detail({ history: { versions, isComplete: true } }))(command))
    await openDetail()
    for (const toggle of within(history()).getAllByRole('button')) await act(async () => { fireEvent.click(toggle) })
    const rows = within(history()).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('这一版读不出来。')
    expect(rows[1]).toHaveTextContent('这一版已经不在了，可能已被清理或撤销。')
    expect(rows[2]).toHaveTextContent('这次没找到这一版；历史还有读不出的部分，不能确定它已经不在。')
  })

  it('点开、收起、再点开一版：只收最后一次读取的结果，前一次晚到的不覆盖', async () => {
    const answers: Array<(r: MemoryCommandResult) => void> = []
    const found = (content: string): MemoryCommandResult => ({ ok: true, cmd: 'read-version', version: { status: 'found', versionId: 'v1', name: '部署方式', summary: '', content, tags: [] } })
    setup(command => command.cmd === 'read-version'
      ? new Promise((resolve) => { answers.push(resolve) })
      : okDetail(detail({ history: { versions: [version({ versionId: 'v1' })], isComplete: true } }))(command))
    await openDetail()
    const toggle = within(history()).getByRole('button')
    await act(async () => { fireEvent.click(toggle) })
    await act(async () => { fireEvent.click(toggle) })
    await act(async () => { fireEvent.click(toggle) })
    expect(answers).toHaveLength(2)
    await act(async () => { answers[1]!(found('后一次读到的')) })
    await act(async () => { answers[0]!(found('前一次读到的')) })
    expect(within(history()).getByText('后一次读到的')).toBeInTheDocument()
    expect(within(history()).queryByText('前一次读到的')).toBeNull()
  })

  it('还没有历史：写「还没有历史版本」', async () => {
    setup(okDetail(detail({ history: { versions: [], isComplete: true } })))
    await openDetail()
    expect(history()).toHaveTextContent('还没有历史版本。')
  })

  it('最上面一行是当前版本：「起」加「现行」标签和当前版本的小样，不能展开；出处列在这一行', async () => {
    const anchors = [
      { at: NOW - 10 * DAY, session: 'sess-now', change: 'state-change', isDreams: false },
      { at: NOW - 9 * DAY, session: 'sess-dream', change: 'corroborate', isDreams: true },
      { at: NOW - 30 * DAY, session: 'sess-old', change: 'create', isDreams: false, versionId: '20261010T000000000Z' },
    ]
    setup(okDetail(detail({ history: { versions: [version()], isComplete: true, currentStartedAt: NOW - 10 * DAY, gaps: [], anchors, sessionTitles: { 'sess-now': '讨论发版' } } })))
    await openDetail()
    const [current] = within(history()).getAllByRole('listitem')
    expect(within(current!).getByText('10 月 7 日 起')).toBeInTheDocument()
    expect(within(current!).getByText('现行').closest('.pm-chip')!.querySelector('.pm-tl-swatch')).toHaveClass('pm-tl-look--current')
    expect(within(current!).queryByRole('button')).toBeNull()
    // 当前版的出处：会话标题、改动性质、日期；记忆梦境补的标出来；别的版本的出处不列在这里
    expect(within(within(current!).getByRole('list', { name: '出处' })).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '状态变化 · 10 月 7 日 · 会话「讨论发版」',
      '补证 · 10 月 8 日 · 会话 sess-dre… · 记忆梦境补记',
    ])
  })

  it('宿主给不出会话标题时：当前版本行的出处写截短的会话 id（同历史行），悬停看全；给得出标题的照写标题', async () => {
    const anchors = [
      { at: NOW - 10 * DAY, session: 'sess-untitled-0001', change: 'state-change', isDreams: false },
      { at: NOW - 9 * DAY, session: 'sess-now', change: 'corroborate', isDreams: false },
    ]
    setup(okDetail(detail({ history: { versions: [], isComplete: true, currentStartedAt: NOW - 10 * DAY, gaps: [], anchors, sessionTitles: { 'sess-now': '讨论发版' } } })))
    await openDetail()
    const [current] = within(history()).getAllByRole('listitem')
    const sources = within(within(current!).getByRole('list', { name: '出处' })).getAllByRole('listitem')
    expect(sources.map(li => li.textContent)).toEqual(['状态变化 · 10 月 7 日 · 会话 sess-unt…', '补证 · 10 月 8 日 · 会话「讨论发版」'])
    expect(sources[0]).toHaveAttribute('title', 'sess-untitled-0001')
  })

  it('别的宿主写下的出处：写来自哪里、在这里看不到原文，不套用这边同名会话的标题', async () => {
    const anchors = [
      { at: NOW - 10 * DAY, session: 'sess-now', change: 'create', isDreams: false, fromHost: 'Antigravity' },
      { at: NOW - 9 * DAY, session: 'sess-now', change: 'corroborate', isDreams: false },
    ]
    setup(okDetail(detail({ history: { versions: [], isComplete: true, currentStartedAt: NOW - 10 * DAY, gaps: [], anchors, sessionTitles: { 'sess-now': '讨论发版' } } })))
    await openDetail()
    const [current] = within(history()).getAllByRole('listitem')
    const sources = within(within(current!).getByRole('list', { name: '出处' })).getAllByRole('listitem')
    expect(sources.map(li => li.textContent)).toEqual(['新记 · 10 月 7 日 · 来自 Antigravity，在这里看不到原文', '补证 · 10 月 8 日 · 会话「讨论发版」'])
  })

  it('当前版本那一行：已被取代、已删除、已过有效期的不写「现行」，沿用卡片上的状态说法', async () => {
    const cases: Array<[Partial<MemoryDetail>, string]> = [
      [{ status: 'superseded' }, '已被取代'],
      [{ status: 'deleted' }, '已删除'],
      [{ memory: { ...deploy, validTo: NOW - DAY } }, '不再带入对话'],
    ]
    for (const [patch, text] of cases) {
      const { unmount } = setup(okDetail(detail({ history: { versions: [], isComplete: true, currentStartedAt: NOW - 10 * DAY }, ...patch })))
      await openDetail()
      const [current] = within(history()).getAllByRole('listitem')
      expect(within(current!).queryByText('现行')).toBeNull()
      expect(within(current!).getByText(text)).toHaveClass('pm-chip')
      unmount()
    }
  })

  it('各标各的：替换留下的标「未核实」、不展开也有一句说明；补回的标「补回」并写事实时间；并入的只带「并入自」；不认识的种类标「旧版」', async () => {
    const versions = [
      version({ versionId: 'r', reason: '说不清对不对', kind: 'replaced' }),
      version({ versionId: 'b', reason: '想起来以前用 npm', kind: 'recovered', factTime: '2024-03' }),
      version({ versionId: 'm', reason: '', kind: 'merged', mergedFrom: { id: 'a9', name: '旧部署记录' } }),
      version({ versionId: 'x', reason: '以后的版本加的', kind: 'from-the-future' }),
    ]
    setup(okDetail(detail({ history: { versions, isComplete: true } })))
    await openDetail()
    const [replaced, recovered, merged, odd] = within(history()).getAllByRole('listitem')
    expect(within(replaced!).getByText('未核实').closest('.pm-chip')!.querySelector('.pm-tl-swatch')).toHaveClass('pm-tl-look--replaced')
    expect(within(replaced!).getByText('这一版是被替换掉的，当时是否成立没有核实。')).toBeVisible()
    expect(within(replaced!).getByRole('button')).toHaveAttribute('aria-expanded', 'false')
    expect(within(recovered!).getByText('补回')).toHaveClass('pm-chip')
    expect(within(recovered!).getByText('事实时间 2024-03')).toHaveClass('pm-history-span')
    expect(recovered!).not.toHaveTextContent('9 月 27 日')
    expect(merged!.querySelectorAll('.pm-chip')).toHaveLength(1)
    expect(merged!).toHaveTextContent('并入自「旧部署记录」')
    expect(within(odd!).getByText('旧版').closest('.pm-chip')!.querySelector('.pm-tl-swatch')).toHaveClass('pm-tl-look--old')
    expect(history()).not.toHaveTextContent(/未确认/)
  })

  it('空档是列表里的一行，排在它前后两版之间，不能点', async () => {
    const versions = [
      version({ versionId: 'v2', startedAt: NOW - 10 * DAY, endedAt: NOW - 5 * DAY, reason: '第二次' }),
      version({ versionId: 'v1', startedAt: NOW - 40 * DAY, endedAt: NOW - 30 * DAY, reason: '第一次' }),
    ]
    setup(okDetail(detail({ history: { versions, isComplete: true, gaps: [{ startedAt: NOW - 30 * DAY, endedAt: NOW - 10 * DAY }] } })))
    await openDetail()
    const rows = within(history()).getAllByRole('listitem')
    expect(rows.map(r => r.textContent!.slice(0, 40))).toEqual([
      expect.stringContaining('第二次'),
      '9 月 17 日 – 10 月 7 日：这段时间没有单独留存的版本',
      expect.stringContaining('第一次'),
    ])
    expect(within(rows[1]!).queryByRole('button')).toBeNull()
  })

  it('起止在同一天的版本：日期后带时刻', async () => {
    const start = new Date(2026, 9, 10, 9, 5).getTime()
    setup(okDetail(detail({ history: { versions: [version({ startedAt: start, endedAt: start + 6 * 60 * 60 * 1000 + 25 * 60 * 1000 })], isComplete: true } })))
    await openDetail()
    expect(within(history()).getByText('10 月 10 日 09:05 – 10 月 10 日 15:30')).toBeInTheDocument()
  })

  it('点开一版：出处列在内容下面，只列这一版的；改动性质含「替换」', async () => {
    const read: VersionDetail = { status: 'found', versionId: 'v1', name: '部署方式', summary: '', content: '旧的写法', tags: [] }
    const anchors = [
      { at: NOW - 20 * DAY, session: 'sess-old', change: 'replace', isDreams: false, versionId: 'v1' },
      { at: NOW - 5 * DAY, session: 'sess-now', change: 'state-change', isDreams: false },
    ]
    setup(command => command.cmd === 'read-version' ? { ok: true, cmd: command.cmd, version: read } : okDetail(detail({ history: { versions: [version({ versionId: 'v1' })], isComplete: true, anchors } }))(command))
    await openDetail()
    await act(async () => { fireEvent.click(within(history()).getByRole('button', { expanded: false })) })
    expect(within(within(history()).getByRole('list', { name: '出处' })).getAllByRole('listitem').map(li => li.textContent)).toEqual(['替换 · 9 月 27 日'])
  })

  it('历史列不全：写「部分历史读不到」，不写「没有历史版本」；读到的照列', async () => {
    const { unmount } = setup(okDetail(detail({ history: { versions: [], isComplete: false } })))
    await openDetail()
    expect(history()).toHaveTextContent('部分历史读不到，这次一版也没有读出来。')
    expect(history()).not.toHaveTextContent('还没有历史版本')
    unmount()
    setup(okDetail(detail({ history: { versions: [version()], isComplete: false } })))
    await openDetail()
    expect(history()).toHaveTextContent('部分历史读不到，下面只列出读到的版本。')
    expect(within(history()).getAllByRole('listitem')).toHaveLength(1)
  })
})

const global = { kind: 'global' } as const
const edge = (kind: LinkEdge['kind'], direction: LinkEdge['direction'], node: LinkEdge['node']): LinkEdge => ({ kind, direction, node })
const graph = () => screen.getByRole('region', { name: '关联' })
const node = (name: string) => within(graph()).getByRole('button', { name })

/** 待处理视图里一组「等你决定」的矛盾：这一条和另一条。 */
function conflictWith(other: ReturnType<typeof memory> | null): PendingView {
  const items: PendingView['items'] = [{ kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: NOW, summary: '两条说法相反', left: deploy, right: other }]
  return pendingView({ dot: 'amber', items })
}

/** 节点在图里的横坐标（节点组的 translate）。 */
const xOf = (el: Element) => Number(/translate\(([-\d.]+)/.exec(el.getAttribute('transform') ?? '')![1])
const yOf = (el: Element) => Number(/translate\([-\d.]+ ([-\d.]+)/.exec(el.getAttribute('transform') ?? '')![1])

describe('关联图', () => {
  const edges = [
    edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: '发布流程' }),
    edge('supersedes', 'out', { id: 'b2', scope: app, state: 'superseded', name: '旧部署方式' }),
    edge('related', 'out', { id: 'b3', scope: global, state: 'active', name: '全局分支约定' }),
    edge('premise', 'in', { id: 'c1', scope: app, state: 'active', name: '上线检查' }),
    edge('supersedes', 'in', { id: 'c2', scope: app, state: 'deleted', name: '删掉的新写法' }),
    edge('related', 'in', { id: 'c3', scope: app, state: 'active', name: '回滚办法' }),
  ]

  it('中间是这一条；依据、取代、相关两个方向各画成一个邻居，标出关系、状态和跨作用域；待你决定的矛盾也画上', async () => {
    setup(okDetail(detail({ links: { edges, isComplete: true } })), undefined, conflictWith(memory({ id: 'd1', name: '部署走 main', digest: 'd9' })))
    await openDetail()
    expect(within(graph()).getByRole('img', { name: '部署方式，这条' })).toBeInTheDocument()
    expect(node('发布流程，依据')).toBeInTheDocument()
    expect(node('旧部署方式，被这条取代，已被取代')).toBeInTheDocument()
    expect(node('全局分支约定，相关，全局记忆')).toBeInTheDocument()
    expect(node('上线检查，依据这条')).toBeInTheDocument()
    expect(within(graph()).getByRole('img', { name: '删掉的新写法，取代了这条，已删除' })).toBeInTheDocument()
    expect(node('回滚办法，关联到这条')).toBeInTheDocument()
    expect(node('部署走 main，矛盾，待你决定')).toBeInTheDocument()
  })

  it('这条指出去的画在左边、指向这条的画在右边；连线带箭头，矛盾是不带箭头的虚线，节点上一个等你决定的圆点', async () => {
    setup(okDetail(detail({ links: { edges, isComplete: true } })), undefined, conflictWith(memory({ id: 'd1', name: '部署走 main', digest: 'd9' })))
    await openDetail()
    const centerX = xOf(within(graph()).getByRole('img', { name: '部署方式，这条' }))
    for (const name of ['发布流程，依据', '旧部署方式，被这条取代，已被取代', '全局分支约定，相关，全局记忆']) expect(xOf(node(name))).toBeLessThan(centerX)
    for (const name of ['上线检查，依据这条', '回滚办法，关联到这条']) expect(xOf(node(name))).toBeGreaterThan(centerX)
    const lines = [...graph().querySelectorAll('.pm-graph-edge')]
    expect(lines).toHaveLength(7)
    const conflictLines = lines.filter(l => l.classList.contains('pm-graph-edge--conflict'))
    expect(conflictLines).toHaveLength(1)
    expect(conflictLines[0]).not.toHaveAttribute('marker-end')
    expect(conflictLines[0]).not.toHaveAttribute('marker-start')
    // 连线都从中间画到邻居：指出去的箭头在邻居那头（marker-end），指向这条的箭头在中间那头（marker-start）
    const arrows = lines.filter(l => !l.classList.contains('pm-graph-edge--conflict')).map(l => [l.hasAttribute('marker-end'), l.hasAttribute('marker-start')])
    expect(arrows.filter(([end, start]) => end && !start)).toHaveLength(3)
    expect(arrows.filter(([end, start]) => !end && start)).toHaveLength(3)
    for (const line of lines.filter(l => !l.classList.contains('pm-graph-edge--conflict'))) expect(line.getAttribute('marker-end') ?? line.getAttribute('marker-start')).toMatch(/^url\(#/)
    expect(node('部署走 main，矛盾，待你决定').querySelector('.pm-graph-dot')).not.toBeNull()
    expect(graph().querySelectorAll('.pm-graph-dot')).toHaveLength(1)
  })

  it('被取代、已删除的画成灰色；读不到的标「读不到」、已不在的标「已不在」，和已删除分开，点不了', async () => {
    const odd = [
      edge('premise', 'out', { id: 'b2', scope: app, state: 'superseded', name: '旧部署方式' }),
      edge('premise', 'in', { id: 'c2', scope: app, state: 'deleted', name: '删掉的新写法' }),
      edge('related', 'out', { id: 'gone1', state: 'missing' }),
      edge('related', 'in', { id: 'bad1', state: 'unreadable' }),
    ]
    setup(okDetail(detail({ links: { edges: odd, isComplete: true } })))
    await openDetail()
    expect(node('旧部署方式，依据，已被取代')).toHaveClass('pm-graph-node--faded')
    const deleted = within(graph()).getByRole('img', { name: '删掉的新写法，依据这条，已删除' })
    expect(deleted).toHaveClass('pm-graph-node--faded')
    const unreadable = within(graph()).getByRole('img', { name: 'bad1，关联到这条，读不到' })
    expect(unreadable).toHaveClass('pm-graph-node--unreadable')
    expect(unreadable).not.toHaveClass('pm-graph-node--faded')
    expect(unreadable).toHaveTextContent('读不到')
    expect(unreadable).not.toHaveTextContent('已删除')
    expect(within(graph()).getByRole('img', { name: 'gone1，相关，已不在' })).toHaveClass('pm-graph-node--unreadable')
    for (const el of [deleted, unreadable]) expect(el).not.toHaveAttribute('tabindex')
  })

  it('点同一作用域的邻居（含被取代的）：以它为中心重画，按它的作用域重新发 memory-detail；键盘回车同样', async () => {
    const neighbour: MemoryDetail = detail({
      memory: memory({ id: 'b1', name: '发布流程', content: '发布按清单走' }),
      links: { edges: [edge('premise', 'in', { id: 'a1', scope: app, state: 'active', name: '部署方式' })], isComplete: true },
    })
    const { gateway } = setup(command => command.cmd === 'memory-detail' && command.memoryId === 'b1'
      ? { ok: true, cmd: command.cmd, detail: neighbour }
      : okDetail(detail({ links: { edges: [edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: '发布流程' })], isComplete: true } }))(command))
    await openDetail()
    await act(async () => { fireEvent.click(node('发布流程，依据')) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'b1', layer: app })
    expect(screen.getByRole('heading', { name: '发布流程' })).toBeInTheDocument()
    await act(async () => { fireEvent.keyDown(node('部署方式，依据这条'), { key: 'Enter' }) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'a1', layer: app })
    expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '返回列表' }))
  })

  it('被取代的邻居也能点：点击、回车都以它为中心重画', async () => {
    const old = (id: string, name: string) => detail({ memory: memory({ id, name, content: `${name}的正文` }), status: 'superseded', links: { edges: [edge('supersedes', 'in', { id: 'a1', scope: app, state: 'active', name: '部署方式' })], isComplete: true } })
    const { gateway } = setup(command => command.cmd === 'memory-detail' && command.memoryId !== 'a1'
      ? { ok: true, cmd: command.cmd, detail: old(command.memoryId, command.memoryId === 'b2' ? '旧部署方式' : '更旧的部署方式') }
      : okDetail(detail({ links: { edges: [
        edge('supersedes', 'out', { id: 'b2', scope: app, state: 'superseded', name: '旧部署方式' }),
        edge('supersedes', 'out', { id: 'b4', scope: app, state: 'superseded', name: '更旧的部署方式' }),
      ], isComplete: true } }))(command))
    await openDetail()
    await act(async () => { fireEvent.click(node('旧部署方式，被这条取代，已被取代')) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'b2', layer: app })
    expect(screen.getByRole('heading', { name: '旧部署方式' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    await openDetail()
    await act(async () => { fireEvent.keyDown(node('更旧的部署方式，被这条取代，已被取代'), { key: 'Enter' }) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'b4', layer: app })
    expect(screen.getByRole('heading', { name: '更旧的部署方式' })).toBeInTheDocument()
  })

  it('同一条记忆和中间有几种关系：只画一个节点，写出全部关系；有指出去的就放左边', async () => {
    setup(okDetail(detail({ links: { edges: [
      edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: '发布流程' }),
      edge('related', 'in', { id: 'b1', scope: app, state: 'active', name: '发布流程' }),
      edge('related', 'in', { id: 'c3', scope: app, state: 'active', name: '回滚办法' }),
    ], isComplete: true } })))
    await openDetail()
    expect(within(graph()).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['发布流程，依据，关联到这条', '回滚办法，关联到这条'])
    const centerX = xOf(within(graph()).getByRole('img', { name: '部署方式，这条' }))
    expect(xOf(node('发布流程，依据，关联到这条'))).toBeLessThan(centerX)
    expect(node('发布流程，依据，关联到这条')).toHaveTextContent('依据 · 关联到这条')
    const lines = [...graph().querySelectorAll('.pm-graph-edge')]
    expect(lines).toHaveLength(2)
    expect(lines.filter(l => l.hasAttribute('marker-end') && l.hasAttribute('marker-start'))).toHaveLength(1)
  })

  it('英文界面：节点的读屏名称按英文的分隔符拼', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: okDetail(detail({ links: { edges: [edge('premise', 'out', { id: 'b1', scope: app, state: 'superseded', name: 'Release flow' })], isComplete: true } })) })
    const nav = createNavStore({ view: 'library', scope: app })
    renderInShell(<span />, gateway).unmount()
    const { container } = render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} /></PanelShell>)
    const row = within(container).getByText('部署走 release 分支').closest('li')!
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: 'Details' })) })
    expect(within(container).getByRole('button', { name: 'Release flow, Based on, Replaced' })).toBeInTheDocument()
    expect(within(container).getByRole('img', { name: '部署方式, This memory' })).toBeInTheDocument()
  })

  it('可点节点的焦点框只有一层：盖掉全局的 outline，只留节点自己的描边', () => {
    expect(relationGraphCss).toMatch(/\.pm-root \.pm-graph-node:focus-visible\s*\{\s*outline: none;\s*\}/)
    expect(relationGraphCss).toMatch(/\.pm-graph-node--pickable:focus-visible rect\s*\{[^}]*stroke: var\(--pm-focus\)/)
  })

  it('点别的作用域的邻居：左栏范围切到它的作用域，记忆查看直接打开它的详情', async () => {
    const { nav, gateway, unmount } = setup(okDetail(detail({ links: { edges: [edge('related', 'out', { id: 'g1', scope: global, state: 'active', name: '全局分支约定' })], isComplete: true } })))
    await openDetail()
    const sent = gateway.executed.length
    await act(async () => { fireEvent.click(node('全局分支约定，相关，全局记忆')) })
    expect(nav.get()).toMatchObject({ view: 'library', scope: global, memoryId: 'g1', detail: true })
    // 还在原范围的这一页不接别的范围的目标；换到全局范围后新挂载的一页按全局打开它
    expect(gateway.executed).toHaveLength(sent)
    unmount()
    renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} />, gateway)
    await act(async () => {})
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'g1', layer: global })
  })

  it('点待你决定的矛盾：去处理视图，定位到这一条', async () => {
    const { nav } = setup(okDetail(detail()), undefined, conflictWith(memory({ id: 'd1', name: '部署走 main', digest: 'd9' })))
    await openDetail()
    await act(async () => { fireEvent.click(node('部署走 main，矛盾，待你决定')) })
    expect(nav.get()).toMatchObject({ view: 'todo', scope: app, memoryId: 'a1' })
    expect(nav.get().detail).toBeUndefined()
  })

  it('别处的矛盾、这条在别的作用域的同 id 副本参与的矛盾都不画', async () => {
    const elsewhere = conflictWith(memory({ id: 'd1', name: '部署走 main', digest: 'd9' }))
    const twin = { ...deploy, scope: 'global' as const, workspacePath: undefined }
    elsewhere.items.push({ kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c2', firstSeenAt: NOW, summary: '别处', left: twin, right: memory({ id: 'e1', name: '不相干', scope: 'global', workspacePath: undefined }) })
    setup(okDetail(detail()), undefined, elsewhere)
    await openDetail()
    expect(within(graph()).getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual(['部署走 main，矛盾，待你决定'])
  })

  it('邻居名称按纯文本画，过长截断，悬停提示里是全名', async () => {
    const long = '<b>很长很长的一条记忆名称，超过节点宽度也不撑破图</b>'
    setup(okDetail(detail({ links: { edges: [edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: long })], isComplete: true } })))
    await openDetail()
    const el = node(`${long}，依据`)
    expect(el.querySelector('b')).toBeNull()
    expect(el.querySelector('title')).toHaveTextContent(long)
    const label = el.querySelector('.pm-graph-name')!.textContent!
    expect(label.endsWith('…')).toBe(true)
    expect(long.startsWith(label.slice(0, -1))).toBe(true)
  })

  describe('窄面板', () => {
    it('不够两栏宽时上下排：这一条在上，邻居依次缩进排在下面，不分左右', async () => {
      vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
      vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) {
        return this.classList.contains('pm-graph') ? 360 : 0
      })
      setup(okDetail(detail({ links: { edges: edges.slice(0, 4), isComplete: true } })))
      await openDetail()
      expect(graph().querySelector('svg')).toHaveAttribute('width', '360')
      const center = within(graph()).getByRole('img', { name: '部署方式，这条' })
      const below = ['发布流程，依据', '旧部署方式，被这条取代，已被取代', '全局分支约定，相关，全局记忆', '上线检查，依据这条'].map(node)
      for (const el of below) expect(xOf(el)).toBeGreaterThan(xOf(center))
      expect(new Set(below.map(xOf)).size).toBe(1)
      expect(below.map(yOf)).toEqual([...below.map(yOf)].sort((a, b) => a - b))
      expect(yOf(below[0]!)).toBeGreaterThan(yOf(center))
    })
  })

  it('关联读得全但一条也没有：写「还没有记下」，不画图；反向查询不全：标「关联可能不全」，读到的照画', async () => {
    const { unmount } = setup(okDetail(detail({ links: { edges: [], isComplete: true } })), undefined, noPending())
    await openDetail()
    expect(graph()).toHaveTextContent('还没有记下和其他记忆的依据、相关或取代。')
    expect(graph().querySelector('svg')).toBeNull()
    unmount()
    const second = setup(okDetail(detail({ links: { edges: [], isComplete: false } })), undefined, noPending())
    await openDetail()
    expect(graph()).toHaveTextContent('关联可能不全：有的记忆读不出来，这次一条也没有列出。')
    expect(graph()).not.toHaveTextContent('还没有记下')
    second.unmount()
    setup(okDetail(detail({ links: { edges: [edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: '发布流程' })], isComplete: false } })), undefined, noPending())
    await openDetail()
    expect(graph()).toHaveTextContent('关联可能不全：有的记忆读不出来，指向这条的可能没列全。')
    expect(node('发布流程，依据')).toBeInTheDocument()
  })

  it('待处理视图读不出（出错、还没生成、版本不认识）：不说没有关联，标「待你决定的矛盾读不到」；读到的链接照画', async () => {
    const states = [{ status: 'error', message: '坏了' }, { status: 'missing' }, { status: 'outdated' }] as const
    for (const state of states) {
      const { unmount } = setup(okDetail(detail({ links: { edges: [], isComplete: true } })), undefined, state)
      await openDetail()
      expect(graph()).toHaveTextContent('待你决定的矛盾这次读不到，图里没有画。')
      expect(graph()).not.toHaveTextContent('还没有记下')
      unmount()
    }
    setup(okDetail(detail({ links: { edges: [edge('premise', 'out', { id: 'b1', scope: app, state: 'active', name: '发布流程' })], isComplete: false } })), undefined, { status: 'error', message: '坏了' })
    await openDetail()
    expect(graph()).toHaveTextContent('关联可能不全：有的记忆读不出来，指向这条的可能没列全。待你决定的矛盾这次读不到，图里没有画。')
    expect(node('发布流程，依据')).toBeInTheDocument()
  })

  it('待处理视图还在读：先不下「没有关联」的结论', async () => {
    setup(okDetail(detail({ links: { edges: [], isComplete: true } })), undefined, { status: 'loading' })
    await openDetail()
    expect(graph()).toHaveTextContent('正在读取…')
    expect(graph()).not.toHaveTextContent('还没有记下')
  })
})

describe('最近的处理', () => {
  const at = NOW - 3 * DAY
  const day = '10 月 14 日'
  const row = (patch: Partial<RecentAction> = {}): RecentAction => ({ decisionId: 'd1', kind: 'edit', at, others: [], isUndoable: true, ...patch })
  const recent = () => screen.getByRole('region', { name: '最近的处理' })
  const rows = () => within(recent()).getAllByRole('listitem')

  /** 第 n 次 memory-detail 回 details[n]（用完后一直回最后一份），undo 交给 onUndo。 */
  function respondWith(details: MemoryDetail[], onUndo: Respond = command => ({ ok: true, cmd: command.cmd })): Respond {
    let n = 0
    return (command) => {
      if (command.cmd === 'memory-detail') return { ok: true, cmd: command.cmd, detail: details[Math.min(n++, details.length - 1)]! }
      return onUndo(command)
    }
  }

  async function openConfirm(r: HTMLElement) {
    const button = within(r).getByRole('button', { name: '撤销' })
    button.focus()
    await act(async () => { fireEvent.click(button) })
  }

  async function confirmUndo(r: HTMLElement) {
    await openConfirm(r)
    const group = within(r).getByRole('group')
    await act(async () => { fireEvent.click(within(group).getByRole('button', { name: '撤销' })) })
  }

  it('没有 recentActions（一条都没有、或旧后端）：整块不出现', async () => {
    setup(okDetail(detail()))
    await openDetail()
    expect(screen.queryByRole('region', { name: '最近的处理' })).toBeNull()
  })

  it('有处理时在卡片下、关联上出现，按服务端给的顺序（新的在前）一行一行列出，处理几次列几行', async () => {
    setup(okDetail(detail({ recentActions: [row({ decisionId: 'd2', at: NOW - DAY }), row({ decisionId: 'd1' })] })), undefined, noPending())
    await openDetail()
    const sections = [...document.querySelectorAll('.pm-detail-section')].map(s => s.querySelector('h4')!.textContent)
    expect(sections).toEqual(['最近的处理', '关联', '历史版本'])
    expect(rows().map(r => r.querySelector('.pm-recent-meta')!.textContent)).toEqual(['10 月 16 日', day])
  })

  it('能撤的各类：写处理种类，元信息写日期和有的来源（按建议、按要求、就地提升），行尾一个「撤销」', async () => {
    const kinds: Array<[Partial<RecentAction>, string, string]> = [
      [{ kind: 'plan-merge', proposalSource: 'suggestion' }, '冲突融合', `${day}按模型建议`],
      [{ kind: 'plan-rewrite', proposalSource: 'request' }, '按方案改写', `${day}按你的要求`],
      [{ kind: 'adopt' }, '采纳记忆梦境的方案', day],
      [{ kind: 'promote', isBornSettled: true }, '提升为全局', `${day}在对话或右侧栏里提升`],
      [{ kind: 'move' }, '移到项目', day],
      [{ kind: 'edit' }, '修改', day],
      [{ kind: 'merge' }, '合并两条', day],
      [{ kind: 'batch-edit' }, '整理所选', day],
      [{ kind: 'something-new' }, '一次处理', day],
    ]
    setup(okDetail(detail({ recentActions: kinds.map(([patch], i) => row({ decisionId: `d${i}`, ...patch })) })))
    await openDetail()
    expect(rows().map(r => r.querySelector('.pm-recent-what')!.textContent)).toEqual(kinds.map(k => k[1]))
    expect(rows().map(r => r.querySelector('.pm-recent-meta')!.textContent)).toEqual(kinds.map(k => k[2]))
    for (const r of rows()) expect(within(r).getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('保留一方、新的替换旧的：不给「撤销」，写在最近删除里恢复对方就撤销了这次决定；「去最近删除 ›」跳到最近删除、定位到对方', async () => {
    const other = { id: 'b1', scope: app, name: '部署走 main' }
    const respond = okDetail(detail({ recentActions: [
      row({ decisionId: 'k1', kind: 'keep-one', isUndoable: false, others: [other], restoreTarget: { memoryId: 'b1', scope: app } }),
      row({ decisionId: 'k2', kind: 'as-versions', isUndoable: false, others: [{ id: 'g9', scope: global, name: '旧部署' }], restoreTarget: { memoryId: 'g9', scope: global } }),
      row({ decisionId: 'k3', kind: 'keep-one', isUndoable: false, others: [{ id: 'b2', scope: app }] }),
    ] }))
    const { nav, unmount } = setup(respond)
    await openDetail()
    const [keep, versions, bare] = rows()
    expect(keep!.querySelector('.pm-recent-what')).toHaveTextContent('冲突里保留这条')
    expect(keep!.querySelector('.pm-recent-reason')).toHaveTextContent('在最近删除里恢复「部署走 main」，就撤销了这次决定。去最近删除 ›')
    expect(versions!.querySelector('.pm-recent-what')).toHaveTextContent('新的替换旧的')
    expect(versions!.querySelector('.pm-recent-reason')).toHaveTextContent('在最近删除里恢复「旧部署」，就撤销了这次决定。去最近删除 ›')
    // 改前快照不在、没有恢复目标：仍说怎么撤，链接只到最近删除
    expect(bare!.querySelector('.pm-recent-reason')).toHaveTextContent('在最近删除里恢复被删掉的那条，就撤销了这次决定。去最近删除 ›')
    for (const r of rows()) expect(within(r).queryByRole('button', { name: '撤销' })).toBeNull()
    await act(async () => { fireEvent.click(within(versions!).getByRole('button', { name: '去最近删除 ›' })) })
    expect(nav.get()).toMatchObject({ view: 'deleted', memoryId: 'g9', scope: global })
    unmount()
    const second = setup(respond)
    await openDetail()
    await act(async () => { fireEvent.click(within(rows()[2]!).getByRole('button', { name: '去最近删除 ›' })) })
    expect(second.nav.get()).toMatchObject({ view: 'deleted', scope: app })
    expect(second.nav.get().memoryId).toBeUndefined()
  })

  it('之后被改过内容：写日期和发起方。你改的写「你」，记忆梦境改的写「记忆梦境」并接「去运行记录 ›」，其余只写日期；挡住的是另一条时点名它', async () => {
    const later = NOW - DAY
    const { nav } = setup(okDetail(detail({ recentActions: [
      row({ decisionId: 'c1', isUndoable: false, blockReason: 'changed', laterChange: { at: later, by: 'gui' } }),
      row({ decisionId: 'c2', kind: 'promote', isUndoable: false, blockReason: 'changed', laterChange: { at: later, by: 'dreams' } }),
      row({ decisionId: 'c3', isUndoable: false, blockReason: 'changed', laterChange: { at: later } }),
      row({ decisionId: 'c4', kind: 'batch-edit', isUndoable: false, blockReason: 'changed', blockedBy: { id: 'y1', name: '发布流程' }, laterChange: { at: later, by: 'gui' } }),
    ] })))
    await openDetail()
    const reasons = rows().map(r => r.querySelector('.pm-recent-reason')!.textContent)
    expect(reasons).toEqual([
      '你在 10 月 16 日又改过这条，撤销会冲掉那次改动，撤不了。',
      '记忆梦境在 10 月 16 日改过这条，撤销会冲掉那次改动，撤不了。去运行记录 ›',
      '这条在 10 月 16 日又被改过，撤销会冲掉那次改动，撤不了。',
      '你在 10 月 16 日又改过「发布流程」，撤销会冲掉那次改动，撤不了。',
    ])
    for (const r of rows()) expect(within(r).queryByRole('button', { name: '撤销' })).toBeNull()
    await act(async () => { fireEvent.click(within(rows()[1]!).getByRole('button', { name: '去运行记录 ›' })) })
    expect(nav.get()).toMatchObject({ view: 'dreams' })
  })

  it('之后只动了关联或锁：回执类写「关联或锁定之后改过」，快照类写不带日期的「之后又被动过」；点名挡住的另一条', async () => {
    setup(okDetail(detail({ recentActions: [
      row({ decisionId: 'r1', kind: 'plan-merge', isUndoable: false, blockReason: 'relation-changed' }),
      row({ decisionId: 'r2', kind: 'batch-edit', isUndoable: false, blockReason: 'relation-changed', blockedBy: { id: 'y1', name: '发布流程' } }),
      row({ decisionId: 'r3', kind: 'move', isUndoable: false, blockReason: 'changed' }),
      row({ decisionId: 'r4', kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: { id: 'y2', name: '旧部署' } }),
    ] })))
    await openDetail()
    expect(rows().map(r => r.querySelector('.pm-recent-reason')!.textContent)).toEqual([
      '这条的关联或锁定之后改过，撤不了。',
      '「发布流程」的关联或锁定之后改过，撤不了。',
      '这条之后又被动过（内容、关联或锁定），撤不了。',
      '「旧部署」之后又被动过（内容、关联或锁定），撤不了。',
    ])
  })

  it('成员在最近删除里：说恢复后才能撤，点名在最近删除里的那条；过期按种类说，天数按保留期', async () => {
    setup(okDetail(detail({ recentActions: [
      row({ decisionId: 'x1', kind: 'batch-edit', isUndoable: false, blockReason: 'deleted', blockedBy: { id: 'y1', name: '发布流程' } }),
      row({ decisionId: 'x2', isUndoable: false, blockReason: 'deleted' }),
      row({ decisionId: 'x3', isUndoable: false, blockReason: 'expired' }),
      row({ decisionId: 'x4', kind: 'promote', isUndoable: false, blockReason: 'expired' }),
      row({ decisionId: 'x5', isUndoable: false, blockReason: 'brand-new' }),
    ] })))
    await openDetail()
    expect(rows().map(r => r.querySelector('.pm-recent-reason')!.textContent)).toEqual([
      '「发布流程」在最近删除里，恢复后才能撤。',
      '这条在最近删除里，恢复后才能撤。',
      '改前的版本已经不在了（最多保留 14 天），撤不了。',
      '搬动前的版本已经不在了（最多保留 14 天），撤不了。',
      '这次处理现在撤不了。',
    ])
  })

  it('挡住撤销的那一条读不到名称：每种原因都换成不点名的句子（「其中一条记忆」），句子里不出现它的 id', async () => {
    const later = NOW - DAY
    const unnamed = { id: 'mem_hidden9' }
    setup(okDetail(detail({ recentActions: [
      row({ decisionId: 'u1', kind: 'batch-edit', isUndoable: false, blockReason: 'deleted', blockedBy: unnamed }),
      row({ decisionId: 'u2', kind: 'batch-edit', isUndoable: false, blockReason: 'relation-changed', blockedBy: unnamed }),
      row({ decisionId: 'u3', kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: unnamed }),
      row({ decisionId: 'u4', kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: unnamed, laterChange: { at: later, by: 'gui' } }),
      row({ decisionId: 'u5', kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: unnamed, laterChange: { at: later, by: 'dreams' } }),
      row({ decisionId: 'u6', kind: 'merge', isUndoable: false, blockReason: 'changed', blockedBy: unnamed, laterChange: { at: later, by: 'main' } }),
    ] })))
    await openDetail()
    const reasons = rows().map(r => r.querySelector('.pm-recent-reason')!.textContent)
    expect(reasons).toEqual([
      '其中一条记忆在最近删除里，恢复后才能撤。',
      '其中一条记忆的关联或锁定之后改过，撤不了。',
      '其中一条记忆之后又被动过（内容、关联或锁定），撤不了。',
      '你在 10 月 16 日又改过其中一条记忆，撤销会冲掉那次改动，撤不了。',
      '记忆梦境在 10 月 16 日改过其中一条记忆，撤销会冲掉那次改动，撤不了。去运行记录 ›',
      '其中一条记忆在 10 月 16 日又被改过，撤销会冲掉那次改动，撤不了。',
    ])
    for (const reason of reasons) expect(reason).not.toContain('mem_hidden9')
  })

  it('点「撤销」先原位确认，焦点在「取消」；Esc、「取消」、点别处都收起，焦点回到「撤销」，什么都不发', async () => {
    const { gateway } = setup(okDetail(detail({ recentActions: [row()] })))
    await openDetail()
    const r = rows()[0]!
    await openConfirm(r)
    const group = within(r).getByRole('group', { name: '撤销这次修改？这条会退回处理前的内容。' })
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(['撤销', '取消'])
    expect(within(group).getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.keyDown(within(group).getByRole('button', { name: '取消' }), { key: 'Escape' })
    expect(within(r).queryByRole('group')).toBeNull()
    await waitFor(() => { expect(within(r).getByRole('button', { name: '撤销' })).toHaveFocus() })
    await openConfirm(r)
    fireEvent.click(within(r).getByRole('button', { name: '取消' }))
    expect(within(r).queryByRole('group')).toBeNull()
    await openConfirm(r)
    act(() => { fireEvent.pointerDown(screen.getByRole('button', { name: '返回列表' })) })
    expect(within(r).queryByRole('group')).toBeNull()
    expect(gateway.executed.map(e => e.command.cmd)).toEqual(['memory-detail'])
  })

  it('确认问句：只动这一条、提升和移到项目、融合和合并两条、整理所选和采纳方案，各按 spec 的句式点名一起退回的另几条', async () => {
    const cases: Array<[Partial<RecentAction>, string]> = [
      [{ kind: 'plan-rewrite' }, '撤销这次改写？这条会退回处理前的内容。'],
      [{ kind: 'adopt' }, '撤销这次方案？这条会退回处理前的内容。'],
      [{ kind: 'promote', returnScope: app }, '撤销这次提升？这条会搬回项目「app」，放进「未整理」。'],
      [{ kind: 'promote' }, '撤销这次提升？这条会搬回原来的位置，放进「未整理」。'],
      [{ kind: 'move', returnScope: global }, '撤销这次移动？这条会搬回全局，放进「未整理」。'],
      [{ kind: 'plan-merge', others: [{ id: 'b1', scope: app, name: '锁文件提交规则' }] }, '撤销本次融合？「锁文件提交规则」会从最近删除恢复，两条都退回融合前。'],
      [{ kind: 'plan-merge', others: [{ id: 'b1', scope: app }] }, '撤销本次融合？被并进来的那条会从最近删除恢复，两条都退回融合前。'],
      [{ kind: 'merge', others: [{ id: 'b1', scope: app, name: '旧部署' }] }, '撤销这次合并？「旧部署」会从最近删除恢复，两条都退回合并前。'],
      [{ kind: 'batch-edit', others: [{ id: 'b1', scope: app, name: '发布流程' }, { id: 'b2', scope: app, name: '上线检查' }] }, '撤销这次整理？「发布流程」、「上线检查」也会一起退回处理前。'],
      [{ kind: 'adopt', others: [{ id: 'b1', scope: app, name: '发布流程' }] }, '撤销这次方案？「发布流程」也会一起退回处理前。'],
      [{ kind: 'batch-edit', others: [{ id: 'b1', scope: app, name: '发布流程' }, { id: 'b2', scope: app }] }, '撤销这次整理？另外 2 条也会一起退回处理前。'],
    ]
    for (const [patch, question] of cases) {
      const { unmount } = setup(okDetail(detail({ recentActions: [row(patch)] })))
      await openDetail()
      await openConfirm(rows()[0]!)
      expect(within(rows()[0]!).getByRole('group')).toHaveAccessibleName(question)
      unmount()
    }
  })

  it('确认后发 undo（带 decisionId 和 snapshotId）；成功后重读详情：卡片换成撤销后的内容，那一行换成结果行；离开再回来这一行不在了', async () => {
    const before = detail({ recentActions: [row({ snapshotId: 's9' })] })
    const after = detail({ memory: { ...deploy, content: '部署走 main 分支' } })
    const { gateway, unmount } = setup(respondWith([before, after]))
    await openDetail()
    await confirmUndo(rows()[0]!)
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'memory-detail', memoryId: 'a1', layer: app },
      { cmd: 'undo', decisionId: 'd1', snapshotId: 's9' },
      { cmd: 'memory-detail', memoryId: 'a1', layer: app },
    ])
    expect(screen.getByText('部署走 main 分支')).toBeInTheDocument()
    const done = rows()[0]!
    expect(done.querySelector('.pm-recent-what')).toHaveTextContent('修改')
    expect(done).toHaveTextContent('已撤销这条已退回处理前的内容。')
    expect(within(done).queryByRole('button', { name: '撤销' })).toBeNull()
    unmount()
    setup(respondWith([after]))
    await openDetail('部署走 release 分支')
    expect(screen.queryByRole('region', { name: '最近的处理' })).toBeNull()
  })

  it('撤销成功的结果行按种类写：两条都退回、一起处理的几条也退回', async () => {
    const cases: Array<[Partial<RecentAction>, string]> = [
      [{ kind: 'plan-merge', others: [{ id: 'b1', scope: app, name: '锁文件提交规则' }] }, '两条都已退回处理前。'],
      [{ kind: 'batch-edit', others: [{ id: 'b1', scope: app, name: '发布流程' }, { id: 'b2', scope: app, name: '上线检查' }] }, '这条和一起处理的另外 2 条都已退回处理前。'],
    ]
    for (const [patch, text] of cases) {
      const { unmount } = setup(respondWith([detail({ recentActions: [row(patch)] }), detail()]))
      await openDetail()
      await confirmUndo(rows()[0]!)
      expect(rows()[0]!).toHaveTextContent(`已撤销${text}`)
      unmount()
    }
  })

  it('同一条处理过两次：撤掉上面那次后重读，下面那行能撤了', async () => {
    const first = detail({ recentActions: [row({ decisionId: 'top', at: NOW - DAY }), row({ decisionId: 'low', isUndoable: false, blockReason: 'changed' })] })
    const second = detail({ recentActions: [row({ decisionId: 'low' })] })
    setup(respondWith([first, second]))
    await openDetail()
    expect(within(rows()[1]!).queryByRole('button', { name: '撤销' })).toBeNull()
    await confirmUndo(rows()[0]!)
    expect(rows()).toHaveLength(2)
    expect(rows()[0]!).toHaveTextContent('已撤销')
    expect(within(rows()[1]!).getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('撤销提升、移到项目：成功后换到搬回的位置打开详情；新位置上卡片还在、结果行可见，不出现「已经不在了」', async () => {
    const cases: Array<[Partial<RecentAction>, PageScope, string]> = [
      [{ kind: 'promote', returnScope: global }, global, '提升为全局'],
      [{ kind: 'move', returnScope: global }, global, '移到项目'],
    ]
    for (const [patch, back, title] of cases) {
      const { nav, gateway, unmount } = setup(respondWith([detail({ recentActions: [row(patch)] }), detail()], command => ({ ok: true, cmd: command.cmd, droppedLinks: [{ id: 'a1', related: ['r1', 'r2'], premises: ['p1'] }] })))
      await openDetail()
      await confirmUndo(rows()[0]!)
      expect(nav.get()).toMatchObject({ view: 'library', scope: back, memoryId: 'a1', detail: true })
      unmount()
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={back} session={session} now={NOW} />, gateway)
      await act(async () => {})
      expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'a1', layer: back })
      expect(screen.queryByText('这条记忆已经不在了。')).toBeNull()
      expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
      const done = rows()[0]!
      expect(done.querySelector('.pm-recent-what')).toHaveTextContent(title)
      expect(done).toHaveTextContent('已撤销这条已搬回这里，放在「未整理」里。另去掉了 3 个够不着的关联或依据。')
      cleanup()
    }
  })

  it('搬回位置上的结果行只显示一次：那边读失败、或读成功后离开再打开，都不再出现', async () => {
    const promoted = detail({ recentActions: [row({ kind: 'promote', returnScope: global })] })
    // 新位置第一次读失败，之后再打开读成功
    {
      const failed: Respond = command => ({ ok: false, cmd: command.cmd, code: 'not-found', detail: '没有这条' })
      let reads = 0
      const respond: Respond = command => (command.cmd === 'memory-detail' ? (reads++ === 1 ? failed(command) : { ok: true, cmd: command.cmd, detail: reads === 1 ? promoted : detail() }) : { ok: true, cmd: command.cmd })
      const { nav, gateway, unmount } = setup(respond)
      await openDetail()
      await confirmUndo(rows()[0]!)
      unmount()
      const first = renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} />, gateway)
      await act(async () => {})
      expect(screen.queryByRole('region', { name: '最近的处理' })).toBeNull()
      first.unmount()
      nav.update({ view: 'library', scope: global, memoryId: 'a1', detail: true })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} />, gateway)
      await act(async () => {})
      expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: '最近的处理' })).toBeNull()
      cleanup()
    }
    // 新位置读成功、显示过一次；离开后从别处再打开这一条
    {
      const { nav, gateway, unmount } = setup(respondWith([promoted, detail()]))
      await openDetail()
      await confirmUndo(rows()[0]!)
      unmount()
      const shown = renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} />, gateway)
      await act(async () => {})
      expect(rows()[0]).toHaveTextContent('已撤销')
      shown.unmount()
      nav.update({ view: 'todo' })
      nav.update({ view: 'library', scope: global, memoryId: 'a1', detail: true })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} />, gateway)
      await act(async () => {})
      expect(screen.getByRole('heading', { name: '部署方式' })).toBeInTheDocument()
      expect(screen.queryByRole('region', { name: '最近的处理' })).toBeNull()
      cleanup()
    }
  })

  it('撤销提升还在路上时离开了详情：撤销成功后不把人拉回搬回的位置', async () => {
    let finish: (r: MemoryCommandResult) => void = () => {}
    const { nav } = setup(respondWith([detail({ recentActions: [row({ kind: 'promote', returnScope: global })] })], command => new Promise(resolve => { finish = resolve }).then(() => ({ ok: true, cmd: command.cmd }))))
    await openDetail()
    await confirmUndo(rows()[0]!)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    const before = nav.get()
    await act(async () => { finish({ ok: true, cmd: 'undo' }) })
    expect(nav.get()).toBe(before)
    expect(nav.get().detail).toBeUndefined()
    expect(screen.queryByRole('button', { name: '返回列表' })).toBeNull()
  })

  it('点击时复核不过：被当成依据、读不出（带路径）、移到项目时全局已有、正在别处处理，都在原位换成原因句，什么都不重读', async () => {
    const block = (undoBlock: NonNullable<Extract<MemoryCommandResult, { ok: false }>['undoBlock']>): Respond => command => ({ ok: false, cmd: command.cmd, code: 'stale', undoBlock })
    const cases: Array<[Partial<RecentAction>, Respond, string]> = [
      [{}, block({ memoryId: 'a1', reason: 'premise', dependents: [{ id: 'y1', name: '依赖 x 的决定' }], dependentCount: 1 }), '「依赖 x 的决定」把这条记忆现在的内容当作依据，撤销会让它的依据对不上，没有撤销。'],
      [{}, block({ memoryId: 'a1', reason: 'unreadable', path: '/m/billing' }), '有记忆读不出（/m/billing），查不全哪些记忆把这条当作依据，没有撤销。把读不出的地方修好后再撤。'],
      [{ kind: 'move', returnScope: global }, command => ({ ok: false, cmd: command.cmd, code: 'target-taken' }), '全局记忆里已经有同一条，没有撤销。'],
      [{}, command => ({ ok: false, cmd: command.cmd, code: 'claimed' }), '你对「部署方式」的选择没有生效：它正在别处处理，或者刚在别处处理完。'],
    ]
    for (const [patch, onUndo, text] of cases) {
      const { gateway, nav, unmount } = setup(respondWith([detail({ recentActions: [row(patch)] })], onUndo))
      const where = nav.get()
      await openDetail()
      await confirmUndo(rows()[0]!)
      const r = rows()[0]!
      expect(r.querySelector('.pm-recent-reason')).toHaveTextContent(text)
      expect(within(r).queryByRole('button', { name: '撤销' })).toBeNull()
      expect(gateway.executed.map(e => e.command.cmd)).toEqual(['memory-detail', 'undo'])
      expect(nav.get()).toBe(where)
      unmount()
    }
  })

  it('打开后才过保留期、或在别处已撤过（not-found）：原位换成「已经撤销或已过期」，再重读详情；重读后这一行不在了也留着这句', async () => {
    const { gateway } = setup(respondWith([detail({ recentActions: [row()] }), detail()], command => ({ ok: false, cmd: command.cmd, code: 'not-found' })))
    await openDetail()
    await confirmUndo(rows()[0]!)
    expect(gateway.executed.map(e => e.command.cmd)).toEqual(['memory-detail', 'undo', 'memory-detail'])
    expect(rows()[0]!.querySelector('.pm-recent-reason')).toHaveTextContent('这次操作已经撤销或已过期，没有再撤销。')
  })

  it('记忆在当前会话以外的项目里：先原位过跨项目确认，确认后带 allowCrossWorkspace 重发，成功', async () => {
    const other = { kind: 'workspace', workspacePath: '/w/billing' } as const
    const { gateway } = setup(respondWith([detail({ recentActions: [row()] }), detail()], command => (command.cmd === 'undo' && command.allowCrossWorkspace !== true
      ? { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'a1', workspacePath: other.workspacePath }] }
      : { ok: true, cmd: command.cmd })))
    await openDetail()
    await confirmUndo(rows()[0]!)
    const cross = within(rows()[0]!).getByRole('group', { name: '继续处理' })
    expect(cross).toHaveTextContent('billing')
    await act(async () => { fireEvent.click(within(cross).getByRole('button', { name: '继续处理' })) })
    expect(gateway.executed.map(e => e.command).filter(c => c.cmd === 'undo')).toEqual([
      { cmd: 'undo', decisionId: 'd1' },
      { cmd: 'undo', decisionId: 'd1', allowCrossWorkspace: true },
    ])
    expect(rows()[0]!).toHaveTextContent('已撤销')
  })

  it('英文界面：种类、元信息、原因句、问句、结果行都是英文全句', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: respondWith([detail({ recentActions: [
      row({ decisionId: 'e1', kind: 'batch-edit', proposalSource: 'suggestion', others: [{ id: 'b1', scope: app, name: 'Release flow' }] }),
      row({ decisionId: 'e2', isUndoable: false, blockReason: 'changed', laterChange: { at: NOW - DAY, by: 'dreams' } }),
      row({ decisionId: 'e3', kind: 'keep-one', isUndoable: false, others: [{ id: 'b2', scope: app, name: 'Deploy from main' }], restoreTarget: { memoryId: 'b2', scope: app } }),
      row({ decisionId: 'e4', kind: 'merge', isUndoable: false, blockReason: 'deleted', blockedBy: { id: 'b3', name: 'Old deploy' } }),
      row({ decisionId: 'e5', isUndoable: false, blockReason: 'relation-changed' }),
      row({ decisionId: 'e6', isUndoable: false, blockReason: 'changed' }),
      row({ decisionId: 'e7', isUndoable: false, blockReason: 'expired' }),
      row({ decisionId: 'e8', kind: 'promote', isUndoable: false, blockReason: 'expired' }),
      row({ decisionId: 'e9', kind: 'batch-edit', isUndoable: false, blockReason: 'deleted', blockedBy: { id: 'mem_hidden9' } }),
    ] }), detail()]) })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab grouping={byType()} nav={createNavStore({ view: 'library', scope: app })} scope={app} session={session} now={NOW} /></PanelShell>)
    const line = screen.getByText('部署走 release 分支').closest('li')!
    await act(async () => { fireEvent.click(within(line).getByRole('button', { name: 'Details' })) })
    const region = screen.getByRole('region', { name: 'Recent actions' })
    const items = within(region).getAllByRole('listitem')
    expect(items.map(r => r.querySelector('.pm-recent-what')!.textContent)).toEqual(['Tidied selected', 'Edited', 'Kept this one in a conflict', 'Merged two', 'Edited', 'Edited', 'Edited', 'Promoted to global', 'Tidied selected'])
    expect(items[0]!.querySelector('.pm-recent-meta')).toHaveTextContent('Oct 14As suggested')
    expect(items.slice(1).map(r => r.querySelector('.pm-recent-reason')!.textContent)).toEqual([
      "Brewing Dreams changed this memory on Oct 16. Undoing would overwrite that change, so it can't be undone.Go to runs ›",
      'Restoring “Deploy from main” from Recently deleted undoes this decision.Go to Recently deleted ›',
      '“Old deploy” is in Recently deleted. Restore it first, then undo.',
      "The links or lock of this memory changed afterwards, so this can't be undone.",
      "This memory was changed afterwards (content, links or lock), so this can't be undone.",
      "The earlier version is no longer kept (versions are kept up to 14 days), so this can't be undone.",
      "The version from before the move is no longer kept (versions are kept up to 14 days), so this can't be undone.",
      'One of the memories is in Recently deleted. Restore it first, then undo.',
    ])
    const undo = within(items[0]!).getByRole('button', { name: 'Undo' })
    await act(async () => { fireEvent.click(undo) })
    expect(within(items[0]!).getByRole('group')).toHaveAccessibleName('Undo this tidy-up? “Release flow” also goes back to how it was before.')
    await act(async () => { fireEvent.click(within(within(items[0]!).getByRole('group')).getByRole('button', { name: 'Undo' })) })
    expect(within(region).getAllByRole('listitem')[0]!).toHaveTextContent('UndoneThis memory and the other one handled with it are back to how they were before.')
  })

  it('英文界面：撤销提升的问句写回 Global memories，采纳方案叫 adopted plan；去掉了够不着的关联或依据时结果句照 Based on 的说法', async () => {
    const nav = createNavStore({ view: 'library', scope: app })
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: respondWith([detail({ recentActions: [
      row({ decisionId: 'g1', kind: 'promote', returnScope: global }),
      row({ decisionId: 'g2', kind: 'adopt', others: [{ id: 'b1', scope: app, name: 'Release flow' }] }),
    ] }), detail()], command => ({ ok: true, cmd: command.cmd, droppedLinks: [{ id: 'a1', related: ['r1'], premises: ['p1', 'p2'] }] })) })
    const tr = createTranslator(en)
    const view = render(<PanelShell gateway={gateway} t={tr}><LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} /></PanelShell>)
    const line = screen.getByText('部署走 release 分支').closest('li')!
    await act(async () => { fireEvent.click(within(line).getByRole('button', { name: 'Details' })) })
    const items = () => within(screen.getByRole('region', { name: 'Recent actions' })).getAllByRole('listitem')
    await act(async () => { fireEvent.click(within(items()[1]!).getByRole('button', { name: 'Undo' })) })
    expect(within(items()[1]!).getByRole('group')).toHaveAccessibleName('Undo this adopted plan? “Release flow” also goes back to how it was before.')
    await act(async () => { fireEvent.click(within(items()[0]!).getByRole('button', { name: 'Undo' })) })
    expect(within(items()[0]!).getByRole('group')).toHaveAccessibleName('Undo this promotion? This memory moves back to Global memories and goes into Unsorted.')
    await act(async () => { fireEvent.click(within(within(items()[0]!).getByRole('group')).getByRole('button', { name: 'Undo' })) })
    view.unmount()
    render(<PanelShell gateway={gateway} t={tr}><LibraryTab grouping={byType()} nav={nav} scope={global} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    expect(items()[0]!).toHaveTextContent('Also removed 3 links or Based on references it can no longer reach.')
  })
})
