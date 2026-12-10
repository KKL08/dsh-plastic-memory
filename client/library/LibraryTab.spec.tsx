// 「全部记忆」tab：对假网关断言渲染出什么、每个动作发出了哪条命令或宿主调用。
import { StrictMode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, MAX_BATCH_EDIT, checkupKey, type EditPlan, type LibraryView, type MemoryCard, type MemoryCommand, type MemoryCommandResult, type PendingView, RETENTION_MS } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createNavStore, type PageScope } from '../nav.ts'
import { EDIT_MODE_STORAGE_KEY } from '../pending/edit-modes.tsx'
import { expectFootButtonsGrouped, memory, mockMemoryTextOverflow, NOW, renderInShell, levelCountsOf } from '../test-utils.tsx'
import { LibraryTab, libraryTabCss } from './LibraryTab.tsx'
import type { FoldMemory, GroupingMemory } from './groups.tsx'
import { FLASH_MS } from './shared.tsx'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { PanelShell, PM_CSS } from '../ui/PanelShell.tsx'

/** 软删（进最近删除、可以找回）的提示，几处写法都算：含密钥的彻底删除不该出现它。 */
const SOFT_DELETE_NOTE = /也能在最近删除里找回|可在「最近删除」(找回|恢复)/

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const blog = { kind: 'workspace', workspacePath: '/w/blog' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
/** 这里测的是按类型分组下的行为：记忆页这一次打开里选了按类型。按主题见 LibraryTopics.spec.tsx。 */
const byType = (): GroupingMemory => ({ current: 'type' })

function library(patch: Partial<LibraryView> = {}): LibraryView {
  return {
    version: GUI_VIEW_VERSION, memoryRoot: '/m',
    layers: [
      { layer: { kind: 'global' }, items: [memory({ id: 'g1', scope: 'global', workspacePath: undefined, content: '回答用中文', filePath: '/m/global/zh.md' })] },
      { layer: app, items: [memory({ id: 'a1', filePath: '/m/app-1/a1.md' }), memory({ id: 'a2', content: '提交前跑 typecheck', filePath: '/m/app-1/a2.md' })] },
      { layer: { kind: 'workspace', workspacePath: '/w/blog' }, items: [memory({ id: 'b1', workspacePath: '/w/blog', filePath: '/m/blog-1/b1.md' })] },
    ],
    directoryIssues: [],
    ...patch,
  }
}

/** 一个项目按类型分组：偏好 1 条，事实与经验 5 条（第 4、5 条收在「展开其余」里），退役的人物 1 条。 */
function typed(): LibraryView {
  const k = (n: number) => memory({ id: `k${n}`, type: 'knowledge', content: `经验 ${n}`, updatedAt: NOW - n * HOUR })
  return library({
    layers: [{ layer: app, items: [memory({ id: 'p1', type: 'person', content: '人物 1', updatedAt: NOW - 10 * DAY }), k(1), k(2), k(3), k(4), k(5), memory({ id: 'f1', type: 'preference', content: '偏好 1', updatedAt: NOW - 30 * DAY })] }],
    typeOrder: ['preference', 'knowledge', 'person'],
    typeLabels: { preference: '行为偏好', knowledge: '事实与经验', person: '人物' },
  })
}

/** 跨范围、不同新旧：24 小时内 1 条，近 3 天 1 条，近 7 天 4 条，更早 1 条。 */
function recent(): LibraryView {
  return library({
    layers: [
      { layer: { kind: 'global' }, items: [memory({ id: 'g1', scope: 'global', workspacePath: undefined, content: '回答用中文', updatedAt: NOW - 100 * HOUR })] },
      { layer: app, items: [memory({ id: 'a1', content: '刚记的', updatedAt: NOW - HOUR }), memory({ id: 'a2', content: '前天改的', updatedAt: NOW - 30 * HOUR }), memory({ id: 'a3', content: '上个月的', updatedAt: NOW - 30 * DAY })] },
      { layer: blog, items: ['b1', 'b2', 'b3'].map((id, i) => memory({ id, workspacePath: '/w/blog', content: `博客 ${id}`, updatedAt: NOW - (120 + i) * HOUR })) },
    ],
  })
}

/** 列表里每行的记忆原文。 */
function texts(within_: HTMLElement | Document = document): string[] {
  return [...within_.querySelectorAll('.pm-list > li .pm-mc-text')].map(p => p.textContent ?? '')
}

/** 组标题按钮（名字以类型或时间段开头）。 */
function groupToggle(title: string): HTMLElement {
  return screen.getByRole('button', { name: new RegExp(`^${title}\\d`) })
}

/** 组体：组标题 aria-controls 指的那一块。 */
function groupBody(title: string): HTMLElement {
  return document.getElementById(groupToggle(title).getAttribute('aria-controls')!)!
}

function rowOf(text: string): HTMLElement {
  return screen.getByText(text).closest('li')!
}

/** 点这一行的「删除」，再点原位确认里的「删除」。 */
async function remove(row: HTMLElement) {
  await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '删除' })) })
  await act(async () => { fireEvent.click(within(within(row).getByRole('group', { name: '删除这条？' })).getByRole('button', { name: '删除' })) })
}

describe('全部记忆', () => {
  it('列出范围里的记忆卡；搜索框下一行存储说明「每条一个文件 · 打开目录」，不露目录路径', () => {
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    expect(screen.getAllByRole('listitem').map(li => li.querySelector('.pm-mc-text')?.textContent))
      .toEqual(['测试里不要 mock 数据库，用 testcontainers 起真实 Postgres。', '提交前跑 typecheck'])
    expect(screen.getByRole('searchbox', { name: '搜索记忆' })).toHaveAttribute('placeholder', '搜索记忆原文')
    const storage = document.querySelector('.pm-lib-storage')!
    expect(storage).toHaveTextContent(/^每条一个文件\s*·\s*打开目录$/)
    expect(storage.querySelector('[title]')).toBeNull()
    expect(screen.queryByText(/MEMORY\.md/)).toBeNull()
  })

  it('全局写全局目录、按类型分组；「全部记忆总览」不写存储说明，跨范围按更新时间分段，7 天前的收在「更早」里并说一句', () => {
    const { unmount } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'global' }} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    expect(document.querySelector('.pm-lib-storage')).toHaveTextContent(/^每条一个文件\s*·\s*打开目录$/)
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['行为偏好1'])
    expect(screen.queryByText('最近 7 天没有新记或改动的记忆。')).toBeNull()
    unmount()
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    expect(document.querySelector('.pm-lib-storage')).toBeNull()
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['更早4'])
    expect(screen.getByRole('button', { name: '更早4' })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
    expect(screen.getByText('最近 7 天没有新记或改动的记忆。')).toBeInTheDocument()
  })

  it('搜索按名称、摘要、正文和标签筛（不分大小写）；都不匹配时说没找到', () => {
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: 'TYPECHECK' } })
    expect(screen.getAllByRole('listitem').map(li => li.querySelector('.pm-mc-text')?.textContent)).toEqual(['提交前跑 typecheck'])
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['更早1'])
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '没有这种东西' } })
    expect(screen.queryByRole('list')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('没有找到匹配的记忆')
  })

  it('很长的记忆折叠成几行、可「展开」；搜索时整段显示，命中的字不会藏在折叠里', () => {
    mockMemoryTextOverflow()
    try {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
      expect(screen.getAllByRole('button', { name: '展开' })).toHaveLength(2)
      expect(document.querySelectorAll('.pm-mc-text--clamped')).toHaveLength(2)
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: 'typecheck' } })
      expect(screen.queryByRole('button', { name: '展开' })).toBeNull()
      expect(document.querySelector('.pm-mc-text--clamped')).toBeNull()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('没有版本（digest）的行尾只有「详情」「删除」（幽灵按钮）和「打开文件」（纯图标）；没有「在访达中显示」', () => {
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    const buttons = within(rowOf('提交前跑 typecheck')).getAllByRole('button')
    expect(buttons.map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['详情', '删除', '打开文件'])
    expect(buttons[0]).toHaveClass('pm-btn--ghost')
    expect(buttons[1]).toHaveClass('pm-btn--ghost')
  })

  it('类型写显示名（待处理视图的 typeLabels），认不出的类型写 id：单个范围写在组标题上、卡片不再写；「全部记忆总览」写在卡片上', () => {
    const view = library({
      layers: [{ layer: app, items: [memory({ id: 'a1', updatedAt: NOW - HOUR }), memory({ id: 'a2', type: 'mystery', content: '提交前跑 typecheck', updatedAt: NOW - 2 * HOUR })] }],
      typeOrder: ['preference'],
    })
    const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], levelCounts: levelCountsOf([]), typeLabels: { preference: '行为偏好' } }
    const { unmount } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: view, pending } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['行为偏好1', 'mystery1'])
    expect(document.querySelector('.pm-mc-meta .pm-chip')).toBeNull()
    unmount()
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: view, pending } }))
    expect(screen.getAllByRole('listitem').map(li => li.querySelector('.pm-mc-meta .pm-chip')?.textContent)).toEqual(['行为偏好', 'mystery'])
  })

  it('待处理视图没有这个类型时，用全部记忆视图自带的 typeLabels', () => {
    const view = library({ layers: [{ layer: app, items: [memory({ id: 'a1', type: 'domain-term' })] }], typeLabels: { 'domain-term': '术语' } })
    const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], levelCounts: levelCountsOf([]), typeLabels: {} }
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: view, pending } }))
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('术语1')
  })

  it('目录问题来自视图，灰色一行一条，路径相对存储目录', () => {
    const view = library({
      directoryIssues: [
        { code: 'duplicate-id', path: '/m/app-1/a1-copy.md', keptPath: '/m/app-1/a1.md' },
        { code: 'duplicate-id', path: '/m/app-1/a3-copy.md' },
        { code: 'reserved-keys', path: '/m/app-1/a2.md', keys: ['scope', 'content'] },
      ],
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: view } }))
    const issues = screen.getByRole('list', { name: '目录问题' })
    expect(within(issues).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '同一 id 有多份文件：在用 app-1/a1.md，未用 app-1/a1-copy.md',
      '目录有问题：app-1/a3-copy.md',
      '文件里写了插件自己管的字段（scope, content），已忽略：app-1/a2.md',
    ])
  })

  it('打开文件、打开目录都走宿主 openWorkspacePath；宿主拒绝时提示', async () => {
    const gateway = createFakeGateway({ views: { library: library() } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('提交前跑 typecheck')
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '打开文件' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '打开目录' })) })
    expect(gateway.opened).toEqual([{ path: '/m/app-1/a2.md' }, { path: '/m/app-1' }])
    expect(gateway.executed).toEqual([])

    const refusing = createFakeGateway({ views: { library: library() }, openOk: false })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'global' }} session={session} now={NOW} />, refusing)
    await act(async () => { fireEvent.click(within(rowOf('回答用中文')).getByRole('button', { name: '打开文件' })) })
    expect(screen.getByRole('status')).toHaveTextContent('没能打开，DeepSeek Harness 拒绝了这个路径。')
  })

  it('删除发 /memory forget（软删），这一行原位换成结果行，视图刷新后还在原处；「撤销」发 restore，没有去最近删除的链接', async () => {
    const gateway = createFakeGateway({ views: { library: library() } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library' })} scope={app} session={session} now={NOW} />, gateway)
    await remove(rowOf('提交前跑 typecheck'))
    expect(gateway.executed).toEqual([{ sessionId: 's1', command: { cmd: 'forget', memoryId: 'a2', layer: app } }])
    const result = () => screen.getAllByRole('listitem')[1]!
    expect(result()).toHaveTextContent('已删除，可在「最近删除」找回。')
    expect(screen.queryByRole('button', { name: '去最近删除 ›' })).toBeNull()

    const without = library()
    act(() => { gateway.setView('library', { ...without, layers: without.layers.map(l => ({ ...l, items: l.items.filter(m => m.id !== 'a2') })) }) })
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
    expect(result()).toHaveTextContent('已删除，可在「最近删除」找回。')
    await act(async () => { fireEvent.click(within(result()).getByRole('button', { name: '撤销' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'forget', memoryId: 'a2', layer: app },
      { cmd: 'restore', memoryId: 'a2', layer: app },
    ])
    expect(screen.queryByText('已删除，可在「最近删除」找回。')).toBeNull()
    expect(within(result()).getByRole('button', { name: '删除' })).toBeInTheDocument()
  })

  it('撤销删除时这条正在别处处理（claimed）：提示已在别处处理，不显示失败，结果行照旧', async () => {
    const gateway = createFakeGateway({
      views: { library: library() },
      respond: command => command.cmd === 'restore'
        ? { ok: false, cmd: command.cmd, code: 'claimed', detail: '待决项 pd1 正在被另一次操作处理，未做任何改动' }
        : { ok: true, cmd: command.cmd },
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library' })} scope={app} session={session} now={NOW} />, gateway)
    await remove(rowOf('提交前跑 typecheck'))
    const result = () => screen.getAllByRole('listitem')[1]!
    await act(async () => { fireEvent.click(within(result()).getByRole('button', { name: '撤销' })) })
    expect(screen.getByRole('status')).toHaveTextContent('这次操作没有生效：这一条正在别处处理，或者刚在别处处理完。')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/没有成功|正在被另一次操作处理/)).toBeNull()
    expect(result()).toHaveTextContent('已删除，可在「最近删除」找回。')
  })

  it('删掉一个项目的最后一条：视图里这一层没了，结果行照样留在原位、能撤销；组标题也还在', async () => {
    const onlyBlog = library({ layers: [{ layer: { kind: 'global' }, items: [memory({ id: 'g1', scope: 'global', workspacePath: undefined, content: '回答用中文' })] }, { layer: blog, items: [memory({ id: 'b1', workspacePath: '/w/blog', content: '博客用 Astro', updatedAt: NOW - HOUR })] }] })
    const blogGone = library({ layers: [onlyBlog.layers[0]!] })
    for (const scope of [blog, { kind: 'all' } as const]) {
      const gateway = createFakeGateway({ views: { library: onlyBlog } })
      const { unmount } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={scope} session={session} now={NOW} />, gateway)
      await remove(rowOf('博客用 Astro'))
      act(() => { gateway.setView('library', blogGone) })
      expect(rowOf('博客用 Astro')).toHaveTextContent('已删除，可在「最近删除」找回。')
      expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(scope.kind === 'all' ? ['24 小时内1', '更早1'] : ['行为偏好1'])
      await act(async () => { fireEvent.click(within(rowOf('博客用 Astro')).getByRole('button', { name: '撤销' })) })
      expect(gateway.executed.map(e => e.command)).toEqual([
        { cmd: 'forget', memoryId: 'b1', layer: blog },
        { cmd: 'restore', memoryId: 'b1', layer: blog },
      ])
      expect(within(rowOf('博客用 Astro')).getByRole('button', { name: '删除' })).toBeInTheDocument()
      unmount()
    }
  })

  it('确认开着时这一行从列表里没了（别处删了）：再回来时是「删除」按钮，不带着没收起的确认', async () => {
    const gateway = createFakeGateway({ views: { library: library() } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => { fireEvent.click(within(rowOf('提交前跑 typecheck')).getByRole('button', { name: '删除' })) })
    expect(screen.getByRole('group', { name: '删除这条？' })).toBeInTheDocument()
    const without = library()
    act(() => { gateway.setView('library', { ...without, layers: without.layers.map(l => ({ ...l, items: l.items.filter(m => m.id !== 'a2') })) }) })
    expect(screen.queryByText('提交前跑 typecheck')).toBeNull()
    act(() => { gateway.setView('library', library()) })
    expect(within(rowOf('提交前跑 typecheck')).queryByRole('group', { name: '删除这条？' })).toBeNull()
    expect(within(rowOf('提交前跑 typecheck')).getByRole('button', { name: '删除' })).toBeInTheDocument()
  })

  it('点「删除」不直接删：原位换成「删除这条？ 删除 · 取消」，焦点在「取消」；「取消」、Esc、焦点移走、点别处都收起，什么都不发', async () => {
    const gateway = createFakeGateway({ views: { library: library() } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = within(rowOf('提交前跑 typecheck'))
    const open = async () => {
      const del = row.getByRole('button', { name: '删除' })
      del.focus()
      await act(async () => { fireEvent.click(del) })
      return within(row.getByRole('group', { name: '删除这条？' }))
    }
    const confirm = await open()
    expect(confirm.getAllByRole('button').map(b => b.textContent)).toEqual(['删除', '取消'])
    expect(confirm.getByRole('button', { name: '取消' })).toHaveFocus()
    expect(row.getAllByRole('button', { name: '删除' })).toHaveLength(1)

    fireEvent.click(confirm.getByRole('button', { name: '取消' }))
    await waitFor(() => { expect(row.getByRole('button', { name: '删除' })).toHaveFocus() })
    fireEvent.keyDown((await open()).getByRole('button', { name: '取消' }), { key: 'Escape' })
    expect(row.queryByRole('group', { name: '删除这条？' })).toBeNull()
    await open()
    act(() => { row.getByRole('button', { name: '打开文件' }).focus() })
    expect(row.queryByRole('group', { name: '删除这条？' })).toBeNull()
    await open()
    act(() => { fireEvent.pointerDown(screen.getByRole('searchbox', { name: '搜索记忆' })) })
    expect(row.queryByRole('group', { name: '删除这条？' })).toBeNull()
    expect(row.getByRole('button', { name: '删除' })).toBeInTheDocument()
    expect(gateway.executed).toEqual([])
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('含密钥的记忆：forget 回 has-secret（什么都没动）后在行里确认、不提示可恢复；取消收起；「彻底删除」发 hard-delete，之后提示不可恢复、不带去最近删除的链接', async () => {
    const gateway = createFakeGateway({
      views: { library: library() },
      respond: command => command.cmd === 'forget'
        ? { ok: false, cmd: command.cmd, code: 'has-secret', detail: '记忆 a2 含密钥，删除后不可恢复，未做任何改动' }
        : { ok: true, cmd: command.cmd, memoryIds: ['a2'] },
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('提交前跑 typecheck')
    await remove(row)
    expect(within(row).getByText('彻底删除后不进最近删除、不能恢复，以前快照里的副本也会抹掉。')).toBeInTheDocument()
    expect(within(row).getByText('这条记忆里有密钥')).toBeInTheDocument()
    expect(within(row).getByRole('button', { name: '删除' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('status')).toBeNull()

    fireEvent.click(within(row).getByRole('button', { name: '取消' }))
    expect(screen.queryByText('彻底删除后不进最近删除、不能恢复，以前快照里的副本也会抹掉。')).toBeNull()
    await remove(row)
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '彻底删除' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'forget', memoryId: 'a2', layer: app },
      { cmd: 'forget', memoryId: 'a2', layer: app },
      { cmd: 'hard-delete', memoryId: 'a2', layer: app },
    ])
    expect(screen.queryByText('彻底删除后不进最近删除、不能恢复，以前快照里的副本也会抹掉。')).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('已彻底删除。如果它是真的凭证，记得去换一个新的。')
    expect(screen.queryByText(SOFT_DELETE_NOTE)).toBeNull()
  })

  it('删除失败时这一行已经不在了（别处删掉）：失败提示挪到列表上方，不跟着那一行消失', async () => {
    let release: ((result: MemoryCommandResult) => void) | undefined
    const gateway = createFakeGateway({ views: { library: library() }, respond: () => new Promise((resolve) => { release = resolve }) })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await remove(rowOf('提交前跑 typecheck'))
    act(() => { gateway.setView('library', library({ layers: library().layers.map(l => ({ ...l, items: l.items.filter(m => m.id !== 'a2') })) })) })
    await act(async () => { release!({ ok: false, cmd: 'forget', code: 'not-found', detail: '记忆 a2 不存在' }) })
    expect(screen.queryByText('提交前跑 typecheck')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('没有成功：这条记忆已经不在了，可能在别处删掉了。列表已更新。')
  })

  it('删别的项目里的记忆：服务端拒（cross-workspace）后在行里确认，「继续处理」才带 allowCrossWorkspace 重发；失败显示原话', async () => {
    const gateway = createFakeGateway({
      views: { library: library() },
      respond: command => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
        ? { ok: false, cmd: command.cmd, code: 'failed', detail: '记忆 b1 不存在' }
        : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'b1', workspacePath: '/w/blog' }] },
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'workspace', workspacePath: '/w/blog' }} session={session} now={NOW} />, gateway)
    await remove(screen.getByRole('listitem'))
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'forget', memoryId: 'b1', layer: blog }])
    expect(screen.getByText('这条记忆属于 blog 项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '删除' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByRole('status')).toBeNull()

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'forget', memoryId: 'b1', layer: blog },
      { cmd: 'forget', memoryId: 'b1', layer: blog, allowCrossWorkspace: true },
    ])
    expect(screen.queryByText(/属于 blog 项目/)).toBeNull()
    expect(within(screen.getByRole('listitem')).getByRole('alert')).toHaveTextContent('没有成功：记忆 b1 不存在')
  })

  it('别的项目里含密钥的记忆：先确认彻底删除，再确认跨项目，重发的是带 allowCrossWorkspace 的 hard-delete，最后提示不可恢复', async () => {
    const gateway = createFakeGateway({
      views: { library: library() },
      respond: command => command.cmd === 'forget'
        ? { ok: false, cmd: command.cmd, code: 'has-secret', detail: '记忆 b1 含密钥，删除后不可恢复，未做任何改动' }
        : 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
          ? { ok: true, cmd: command.cmd, memoryIds: ['b1'] }
          : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'b1', workspacePath: '/w/blog' }] },
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'workspace', workspacePath: '/w/blog' }} session={session} now={NOW} />, gateway)
    await remove(screen.getByRole('listitem'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '彻底删除' })) })
    expect(screen.getByText('这条记忆属于 blog 项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'forget', memoryId: 'b1', layer: blog },
      { cmd: 'hard-delete', memoryId: 'b1', layer: blog },
      { cmd: 'hard-delete', memoryId: 'b1', layer: blog, allowCrossWorkspace: true },
    ])
    expect(screen.getByRole('status')).toHaveTextContent('已彻底删除。如果它是真的凭证，记得去换一个新的。')
    expect(screen.queryByText(SOFT_DELETE_NOTE)).toBeNull()
    expect(screen.queryByRole('button', { name: '去最近删除 ›' })).toBeNull()
  })

  it('别的项目里含密钥的记忆，先确认了跨项目：彻底删除沿用那条命令的层与 allowCrossWorkspace，不再问一次', async () => {
    const gateway = createFakeGateway({
      views: { library: library() },
      respond: command => !('allowCrossWorkspace' in command && command.allowCrossWorkspace === true)
        ? { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'b1', workspacePath: '/w/blog' }] }
        : command.cmd === 'forget'
          ? { ok: false, cmd: command.cmd, code: 'has-secret' }
          : { ok: true, cmd: command.cmd, memoryIds: ['b1'] },
    })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={blog} session={session} now={NOW} />, gateway)
    await remove(screen.getByRole('listitem'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '彻底删除' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'forget', memoryId: 'b1', layer: blog },
      { cmd: 'forget', memoryId: 'b1', layer: blog, allowCrossWorkspace: true },
      { cmd: 'hard-delete', memoryId: 'b1', layer: blog, allowCrossWorkspace: true },
    ])
    expect(screen.getByRole('status')).toHaveTextContent('已彻底删除。如果它是真的凭证，记得去换一个新的。')
  })

  it('空状态：一条记忆都没有是首次空态「还没有记忆」；只是这一层空是日常空态', () => {
    const empty = library({ layers: [{ layer: { kind: 'global' }, items: [] }] })
    const { unmount } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'global' }} session={session} now={NOW} />, createFakeGateway({ views: { library: empty } }))
    expect(screen.getByRole('status')).toHaveClass('pm-empty--first')
    expect(screen.getByRole('status')).toHaveTextContent('还没有记忆')
    expect(document.querySelector('.pm-lib-storage')).toBeNull()
    unmount()

    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'workspace', workspacePath: '/w/none' }} session={session} now={NOW} />, createFakeGateway({ views: { library: library() } }))
    expect(screen.getByRole('status')).toHaveClass('pm-empty--daily')
    expect(screen.getByRole('status')).toHaveTextContent('这里还没有记忆')
  })

  it('视图还没生成：一行说明，不画列表', () => {
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway())
    expect(screen.getByText('还没有生成这份数据。')).toBeInTheDocument()
    expect(screen.queryByRole('list')).toBeNull()
  })

  describe('确认收起后的键盘焦点', () => {
    const A1 = '测试里不要 mock 数据库，用 testcontainers 起真实 Postgres。'
    const secretFirst = () => createFakeGateway({
      views: { library: library() },
      respond: command => command.cmd === 'forget'
        ? { ok: false, cmd: command.cmd, code: 'has-secret' }
        : { ok: true, cmd: command.cmd },
    })
    /** 键盘用户按回车：焦点先落在按钮上再触发点击。 */
    const press = async (button: HTMLElement) => {
      button.focus()
      await act(async () => { fireEvent.click(button) })
    }
    /** 这一行的「删除」（等确认时是确认里的那个）。 */
    const delOf = (text: string) => within(rowOf(text)).getByRole('button', { name: '删除' })
    /** 键盘点「删除」，再在原位确认里点「删除」。 */
    const pressRemove = async (text: string) => {
      await press(delOf(text))
      await press(delOf(text))
    }

    it('普通删除：确认后这一行换成结果行，焦点落在它的「撤销」上；视图刷新后焦点不动', async () => {
      const gateway = createFakeGateway({ views: { library: library() } })
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      await pressRemove(A1)
      const undo = () => within(screen.getAllByRole('listitem')[0]!).getByRole('button', { name: '撤销' })
      await waitFor(() => { expect(undo()).toHaveFocus() })
      act(() => { gateway.setView('library', library({ layers: [{ layer: app, items: [memory({ id: 'a2', content: '提交前跑 typecheck' })] }] })) })
      expect(undo()).toHaveFocus()
    })

    it('视图先于命令结果刷新（宿主先推了新版本）：这一行留在原位，结果回来后换成结果行，焦点照样落在「撤销」上', async () => {
      let answer: (() => void) | undefined
      const gateway = createFakeGateway({
        views: { library: library() },
        respond: command => new Promise((resolve) => { answer = () => { resolve({ ok: true, cmd: command.cmd }) } }),
      })
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      await pressRemove(A1)
      await waitFor(() => { expect(delOf(A1)).toHaveFocus() })
      act(() => { gateway.setView('library', library({ layers: [{ layer: app, items: [memory({ id: 'a2', content: '提交前跑 typecheck' })] }] })) })
      expect(delOf(A1)).toHaveFocus()
      await act(async () => { answer?.() })
      await waitFor(() => { expect(within(rowOf(A1)).getByRole('button', { name: '撤销' })).toHaveFocus() })
      expect(screen.getAllByRole('listitem')[0]).toBe(rowOf(A1))
    })

    it('含密钥确认点「取消」：焦点回到这一行的「删除」', async () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, secretFirst())
      await pressRemove(A1)
      await press(within(rowOf(A1)).getByRole('button', { name: '取消' }))
      await waitFor(() => { expect(delOf(A1)).toHaveFocus() })
    })

    it('彻底删除后这一行没了：焦点落到下一行的「删除」；删的是最后一条时落到提示上', async () => {
      const gateway = secretFirst()
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      await pressRemove(A1)
      await press(within(rowOf(A1)).getByRole('button', { name: '彻底删除' }))
      await waitFor(() => { expect(delOf(A1)).toHaveFocus() })
      act(() => { gateway.setView('library', library({ layers: [{ layer: app, items: [memory({ id: 'a2', content: '提交前跑 typecheck' })] }] })) })
      await waitFor(() => { expect(delOf('提交前跑 typecheck')).toHaveFocus() })

      await pressRemove('提交前跑 typecheck')
      await press(within(rowOf('提交前跑 typecheck')).getByRole('button', { name: '彻底删除' }))
      act(() => { gateway.setView('library', library({ layers: [{ layer: app, items: [] }, { layer: { kind: 'global' }, items: [memory({ id: 'g1' })] }] })) })
      await waitFor(() => { expect(screen.getByText('已彻底删除。如果它是真的凭证，记得去换一个新的。')).toHaveFocus() })
    })

    it('跨项目确认出现时焦点移进确认、落在「取消」上；直接回车取消后回到「删除」', async () => {
      const gateway = createFakeGateway({
        views: { library: library() },
        respond: command => ({ ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'a1', workspacePath: '/w/blog' }] }),
      })
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      await pressRemove(A1)
      const cancel = screen.getByRole('button', { name: '取消' })
      expect(cancel).toHaveFocus()
      await act(async () => { fireEvent.click(cancel) })
      await waitFor(() => { expect(delOf(A1)).toHaveFocus() })
    })

    it('跨项目确认：「取消」回到「删除」；「继续处理」删掉后这一行换成结果行，焦点落在「撤销」上', async () => {
      const gateway = createFakeGateway({
        views: { library: library() },
        respond: command => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
          ? { ok: true, cmd: command.cmd, memoryIds: ['a1'] }
          : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'a1', workspacePath: '/w/blog' }] },
      })
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      await pressRemove(A1)
      // 确认组打开时焦点在「取消」上
      await waitFor(() => { expect(screen.getByRole('button', { name: '取消' })).toHaveFocus() })
      await press(screen.getByRole('button', { name: '取消' }))
      await waitFor(() => { expect(delOf(A1)).toHaveFocus() })

      await pressRemove(A1)
      await press(screen.getByRole('button', { name: '继续处理' }))
      await waitFor(() => { expect(within(rowOf(A1)).getByRole('button', { name: '撤销' })).toHaveFocus() })
      expect(rowOf(A1)).toHaveTextContent('已删除，可在「最近删除」找回。')
    })
  })

  describe('单个范围按类型分组', () => {
    const scrollIntoView = vi.fn()
    beforeEach(() => { scrollIntoView.mockClear(); Element.prototype.scrollIntoView = scrollIntoView })
    afterEach(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })

    it('组按 typeOrder 排、退役类型在后，标题写类型和条数；每组先露 3 条（新的在前），其余收在「展开其余 N 条」里', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['行为偏好1', '事实与经验5', '人物1'])
      expect(texts(groupBody('事实与经验'))).toEqual(['经验 1', '经验 2', '经验 3'])
      expect(within(groupBody('事实与经验')).getByRole('button', { name: '展开其余 2 条' })).toBeInTheDocument()
      expect(within(groupBody('行为偏好')).queryByRole('button', { name: /展开其余|收起到/ })).toBeNull()
    })

    it('点组标题收起、再展开：aria-expanded 翻转，收起时组体藏起来、标题写最近一次更新；只有点标题展开的组体带撑开动效', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      const toggle = groupToggle('事实与经验')
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(groupBody('事实与经验').querySelector('.pm-arrive')).toBeNull()
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'false')
      expect(groupBody('事实与经验')).not.toBeVisible()
      expect(toggle).toHaveTextContent('事实与经验5最近 10 月 17 日')
      fireEvent.click(toggle)
      expect(toggle).toHaveAttribute('aria-expanded', 'true')
      expect(toggle).toHaveTextContent(/^事实与经验5$/)
      expect(groupBody('事实与经验').querySelector('.pm-arrive')).not.toBeNull()
      expect(groupBody('行为偏好').querySelector('.pm-arrive')).toBeNull()
    })

    it('「展开其余」露出全部、焦点落在新露出的第一条，不播撑开；「收起到 3 条」收回，组标题滚进视野、焦点回到标题', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      fireEvent.click(screen.getByRole('button', { name: '展开其余 2 条' }))
      expect(texts(groupBody('事实与经验'))).toEqual(['经验 1', '经验 2', '经验 3', '经验 4', '经验 5'])
      expect(rowOf('经验 4')).toHaveFocus()
      expect(rowOf('经验 5')).not.toHaveAttribute('tabindex')
      // 行只在接住焦点期间可聚焦：焦点走了，鼠标点它的正文不再把焦点落到整行
      act(() => { groupToggle('事实与经验').focus() })
      expect(rowOf('经验 4')).not.toHaveAttribute('tabindex')
      expect(groupBody('事实与经验').querySelector('.pm-arrive')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '收起到 3 条' }))
      expect(texts(groupBody('事实与经验'))).toEqual(['经验 1', '经验 2', '经验 3'])
      expect(groupToggle('事实与经验')).toHaveFocus()
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(groupToggle('事实与经验'))
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' })
    })

    it('搜索时组都展开、不截断，搜索里点标题只收起这一次；清空搜索回到原来的折叠状态', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      fireEvent.click(groupToggle('人物'))
      const search = screen.getByRole('searchbox', { name: '搜索记忆' })
      fireEvent.change(search, { target: { value: '经验' } })
      expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['事实与经验5'])
      expect(texts()).toHaveLength(5)
      expect(screen.queryByRole('button', { name: /展开其余|收起到/ })).toBeNull()
      fireEvent.change(search, { target: { value: '人物' } })
      expect(groupToggle('人物')).toHaveAttribute('aria-expanded', 'true')
      fireEvent.change(search, { target: { value: '1' } })
      fireEvent.click(groupToggle('事实与经验'))
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'false')
      fireEvent.change(search, { target: { value: '' } })
      expect(groupToggle('人物')).toHaveAttribute('aria-expanded', 'false')
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'true')
      expect(texts(groupBody('事实与经验'))).toHaveLength(3)
      // 上一次搜索里的收起清空搜索时就丢了：再搜索，组照样都展开
      fireEvent.change(search, { target: { value: '1' } })
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'true')
    })

    it('StrictMode 下分组行为不变：搜索里收起、清空复原、再搜都展开；「展开其余」焦点落在新露出的第一条', () => {
      renderInShell(<StrictMode><LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} /></StrictMode>, createFakeGateway({ views: { library: typed() } }))
      const search = screen.getByRole('searchbox', { name: '搜索记忆' })
      fireEvent.change(search, { target: { value: '1' } })
      fireEvent.click(groupToggle('事实与经验'))
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'false')
      fireEvent.change(search, { target: { value: '' } })
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'true')
      fireEvent.change(search, { target: { value: '1' } })
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'true')
      fireEvent.change(search, { target: { value: '' } })
      fireEvent.click(screen.getByRole('button', { name: '展开其余 2 条' }))
      expect(rowOf('经验 4')).toHaveFocus()
    })

    it('折叠状态记在记忆页给的那一份里：切走再回来（重挂）还在，另一个范围不受影响', () => {
      const fold: FoldMemory = new Map()
      const gateway = createFakeGateway({ views: { library: typed() } })
      const { unmount } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} fold={fold} now={NOW} />, gateway)
      fireEvent.click(groupToggle('行为偏好'))
      fireEvent.click(screen.getByRole('button', { name: '展开其余 2 条' }))
      unmount()
      const { unmount: unmountAgain } = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} fold={fold} now={NOW} />, gateway)
      expect(groupToggle('行为偏好')).toHaveAttribute('aria-expanded', 'false')
      expect(texts(groupBody('事实与经验'))).toHaveLength(5)
      expect(groupBody('事实与经验').querySelector('.pm-arrive')).toBeNull()
      unmountAgain()
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'workspace', workspacePath: '/w/app2' }} session={session} fold={fold} now={NOW} />, gateway)
      expect([...fold.keys()].every(key => key.startsWith(`library|${checkupKey(app)}|`))).toBe(true)
    })
  })

  describe('「全部记忆总览」跨范围按时间', () => {
    it('分「24 小时内 / 近 3 天 / 近 7 天 / 更早」四段，新的在前，都不截断；「更早」默认收起；卡片写类型和范围名', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: recent() } }))
      expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['24 小时内1', '近 3 天1', '近 7 天4', '更早1'])
      expect(texts()).toEqual(['刚记的', '前天改的', '回答用中文', '博客 b1', '博客 b2', '博客 b3'])
      expect(groupToggle('更早')).toHaveAttribute('aria-expanded', 'false')
      expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
      expect(screen.queryByText('最近 7 天没有新记或改动的记忆。')).toBeNull()
      const row = rowOf('博客 b1')
      expect(row.querySelector('.pm-chip')).toHaveTextContent('行为偏好')
      expect(within(row).getByRole('button', { name: '到「blog」查看这条' })).toHaveTextContent('blog›')
      expect(within(rowOf('回答用中文')).getByRole('button', { name: '到「全局记忆」查看这条' })).toBeInTheDocument()
    })

    it('搜索时四段都展开，「更早」也展开', () => {
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: recent() } }))
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '上个月' } })
      expect(groupToggle('更早')).toHaveAttribute('aria-expanded', 'true')
      expect(texts()).toEqual(['上个月的'])
    })

    it('点卡片上的范围名：落到那个范围、带上这条记忆，视图不变', () => {
      const nav = createNavStore({ view: 'library', scope: { kind: 'all' } })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { library: recent() } }))
      fireEvent.click(within(rowOf('博客 b2')).getByRole('button', { name: '到「blog」查看这条' }))
      expect(nav.get()).toEqual({ view: 'library', scope: blog, memoryId: 'b2' })
    })
  })

  describe('带 memoryId 打开', () => {
    const scrollIntoView = vi.fn()
    beforeEach(() => { vi.useFakeTimers(); scrollIntoView.mockClear(); Element.prototype.scrollIntoView = scrollIntoView })
    afterEach(() => { vi.useRealTimers(); delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })

    it('目标行滚入视野并高亮一次；视图刷新不重播，播完收起，入口再导航一次会重播', () => {
      const gateway = createFakeGateway({ views: { library: library() } })
      const nav = createNavStore({ view: 'library', scope: app, memoryId: 'a2' })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, gateway)
      const row = rowOf('提交前跑 typecheck')
      expect(row).toHaveClass('pm-flash')
      expect(rowOf('测试里不要 mock 数据库，用 testcontainers 起真实 Postgres。')).not.toHaveClass('pm-flash')
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      expect(scrollIntoView.mock.contexts[0]).toBe(row)

      act(() => { gateway.setView('library', library()) })
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
      act(() => { vi.advanceTimersByTime(FLASH_MS) })
      expect(row).not.toHaveClass('pm-flash')

      act(() => { nav.navigate({ view: 'library', scope: app, memoryId: 'a2' }) })
      expect(rowOf('提交前跑 typecheck')).toHaveClass('pm-flash')
      expect(scrollIntoView).toHaveBeenCalledTimes(2)
    })

    it('目标在收起的组、第 4 条以后：同一次渲染里展开组和其余，高亮那一行并接住焦点；高亮播完组照样展开着', () => {
      const fold: FoldMemory = new Map([[`library|${checkupKey(app)}|type:knowledge`, { isOpen: false }]])
      const nav = createNavStore({ view: 'library', scope: app, memoryId: 'k5' })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} fold={fold} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      const row = rowOf('经验 5')
      expect(row).toHaveClass('pm-flash')
      expect(row).toHaveFocus()
      expect(scrollIntoView.mock.contexts[0]).toBe(row)
      expect(groupBody('事实与经验').querySelector('.pm-arrive')).toBeNull()
      act(() => { vi.advanceTimersByTime(FLASH_MS) })
      expect(row).not.toHaveClass('pm-flash')
      expect(row).toHaveFocus()
      expect(rowOf('经验 4')).not.toHaveAttribute('tabindex')
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'true')
      expect(texts(groupBody('事实与经验'))).toHaveLength(5)
      expect(fold.get(`library|${checkupKey(app)}|type:knowledge`)).toEqual({ isOpen: true, isFull: true })
    })

    it('高亮期间目标行被搜索滤掉：高亮就此结束；清空搜索后不重播，不抢搜索框的焦点', () => {
      const nav = createNavStore({ view: 'library', scope: app, memoryId: 'k2' })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      const search = screen.getByRole('searchbox', { name: '搜索记忆' })
      act(() => { search.focus() })
      fireEvent.change(search, { target: { value: '经验 1' } })
      fireEvent.change(search, { target: { value: '' } })
      expect(rowOf('经验 2')).not.toHaveClass('pm-flash')
      expect(search).toHaveFocus()
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    })

    it('高亮期间删掉目标行（第 4 条以后）：高亮结束，结果行和撤销留在眼前；撤销后行回来不重播', async () => {
      const nav = createNavStore({ view: 'library', scope: app, memoryId: 'k5' })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      await remove(rowOf('经验 5'))
      const undo = within(rowOf('经验 5')).getByRole('button', { name: '撤销' })
      expect(texts(groupBody('事实与经验'))).toHaveLength(5)
      await act(async () => { fireEvent.click(undo) })
      expect(rowOf('经验 5')).not.toHaveClass('pm-flash')
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    })

    it('高亮期间点组标题收起：组收起，高亮一起结束', () => {
      const nav = createNavStore({ view: 'library', scope: app, memoryId: 'k5' })
      renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: typed() } }))
      fireEvent.click(groupToggle('事实与经验'))
      expect(groupToggle('事实与经验')).toHaveAttribute('aria-expanded', 'false')
      expect(document.querySelector('.pm-flash')).toBeNull()
    })

    it('目标行视图晚到时，到了再高亮', () => {
      const gateway = createFakeGateway({ views: { library: { status: 'loading' } } })
      renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library', memoryId: 'a1' })} scope={app} session={session} now={NOW} />, gateway)
      expect(scrollIntoView).not.toHaveBeenCalled()
      act(() => { gateway.setView('library', library()) })
      expect(rowOf('测试里不要 mock 数据库，用 testcontainers 起真实 Postgres。')).toHaveClass('pm-flash')
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    })
  })
})

describe('记忆查看：单条修改', () => {
  const target = memory({ id: 'a1', name: '发版流程', content: '每周三发版，先跑测试再打包。', summary: '发版的节奏', tags: ['发版'], digest: 'sha1:a1', updatedAt: 111, filePath: '/m/app-1/a1.md' })
  const other = memory({ id: 'a2', name: '提交前检查', content: '提交前跑 typecheck', summary: '提交前', digest: 'sha1:a2', updatedAt: 222, filePath: '/m/app-1/a2.md' })
  const base = { updatedAt: 111, digest: 'sha1:a1' }
  const view = (items = [target, other]) => library({ layers: [{ layer: app, items }] })
  const drafted = (draft: object = {}): MemoryCommandResult => ({ ok: true, cmd: 'draft-edit', draft: { content: '每周四发版，先跑测试再打包。', summary: '发版的节奏', ...draft }, model: 'deepseek-v4-flash' } as MemoryCommandResult)
  const edited: MemoryCommandResult = { ok: true, cmd: 'edit-memory', decisionId: 'pd_e', memoryIds: ['a1'], snapshotId: 'snap_e', filePath: '/m/app-1/a1.md' }
  const respondWith = (draft: object = {}) => (command: MemoryCommand): MemoryCommandResult | Promise<MemoryCommandResult> =>
    command.cmd === 'draft-edit' ? drafted(draft) : command.cmd === 'edit-memory' ? edited : { ok: true, cmd: command.cmd }
  const critical = `${'sk-' + 'TESTONLY'.padEnd(24, 'a')}`

  function setup({ items, respond = respondWith(), model, scope = app }: {
    items?: MemoryCard[]
    respond?: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>
    model?: string | null
    scope?: PageScope
  } = {}) {
    const gateway = createFakeGateway({ views: { library: view(items) }, respond, ...(model !== undefined ? { model } : {}) })
    const utils = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library' })} scope={scope} session={session} now={NOW} />, gateway)
    return { gateway, utils, commands: () => gateway.executed.map(e => e.command) }
  }
  /** 记忆卡原文是这一句的那一行（面板里的编辑框、对照也有同样的字，不能按全文找）。 */
  const row = (text = '每周三发版，先跑测试再打包。') => {
    const hit = [...document.querySelectorAll<HTMLElement>('.pm-list > li')].find(li => li.querySelector('.pm-mc-text')?.firstChild?.textContent === text)
    if (hit === undefined) throw new Error(`没有原文是「${text}」的行`)
    return hit
  }
  const open = (li = row()) => { fireEvent.click(within(li).getByRole('button', { name: '修改' })) }
  const ask = () => screen.getByRole('textbox', { name: '想怎么改这条？' })
  const write = (text: string) => { fireEvent.change(ask(), { target: { value: text } }) }
  const generate = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成修改' })) }) }
  const apply = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) }) }

  beforeEach(() => { localStorage.clear() })
  afterEach(() => { vi.useRealTimers(); localStorage.clear() })

  it('行尾依次是「修改」（小号次按钮）·「详情」「删除」（幽灵）·「打开文件」（纯图标，读屏名称和悬停提示都是「打开文件」）', () => {
    const { gateway } = setup()
    const buttons = within(row()).getAllByRole('button')
    expect(buttons.map(b => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['修改', '详情', '删除', '打开文件'])
    expect(buttons[0]).toHaveClass('pm-btn--secondary')
    expect(buttons[1]).toHaveClass('pm-btn--ghost')
    expect(buttons[2]).toHaveClass('pm-btn--ghost')
    expect(buttons[3]).toHaveClass('pm-btn--icon')
    expect(buttons[3]).toHaveAttribute('title', '打开文件')
    expect(buttons[3]).toHaveTextContent(/^$/)
    expect(buttons[3]!.querySelector('svg')).not.toBeNull()
    fireEvent.click(buttons[3]!)
    expect(gateway.opened).toEqual([{ path: '/m/app-1/a1.md' }])
  })

  it('含密钥或没有版本（digest）的不显示「修改」；「全部记忆总览」范围同样有「修改」', () => {
    const secret = memory({ id: 'a3', content: '部署 token [已隐藏]', digest: 'sha1:a3', hasSecret: true })
    const bare = memory({ id: 'a4', content: '没有版本的那条' })
    const { utils } = setup({ items: [target, secret, bare] })
    expect(within(row('部署 token [已隐藏]')).queryByRole('button', { name: '修改' })).toBeNull()
    expect(within(row('没有版本的那条')).queryByRole('button', { name: '修改' })).toBeNull()
    utils.unmount()
    setup({ items: [{ ...target, updatedAt: NOW - HOUR }], scope: { kind: 'all' } })
    expect(within(row()).getByRole('button', { name: '修改' })).toBeInTheDocument()
  })

  it('点「修改」在这一行下展开面板，行尾按钮收起；默认停在「让模型改」', () => {
    setup()
    open()
    const li = row()
    expect(within(li).getByRole('tablist', { name: '修改方式' })).toBeInTheDocument()
    expect(within(li).getByRole('tab', { name: '让模型改' })).toHaveAttribute('aria-selected', 'true')
    expect(within(li).queryByRole('button', { name: '删除' })).toBeNull()
    expect(within(li).queryByRole('button', { name: '打开文件' })).toBeNull()
    expect(within(li).getByRole('textbox', { name: '想怎么改这条？' })).toBeInTheDocument()
    // 写要求这一步的底栏：取消、生成包成一组，窄的时候一起折行
    expectFootButtonsGrouped(within(li).getByRole('textbox', { name: '想怎么改这条？' }).closest('.pm-edit')!.querySelector(':scope > .pm-edit-foot')!)
    // 别的行照常
    expect(within(row('提交前跑 typecheck')).getByRole('button', { name: '修改' })).toBeInTheDocument()
    fireEvent.click(within(li).getByRole('button', { name: '取消' }))
    expect(within(row()).getByRole('button', { name: '修改' })).toBeInTheDocument()
  })

  it('同一时刻只展开一个面板；没写东西时直接换过去', () => {
    setup()
    open()
    open(row('提交前跑 typecheck'))
    expect(screen.getAllByRole('tablist', { name: '修改方式' })).toHaveLength(1)
    expect(within(row('提交前跑 typecheck')).getByRole('tablist', { name: '修改方式' })).toBeInTheDocument()
    expect(within(row()).getByRole('button', { name: '修改' })).toBeInTheDocument()
  })

  it('已展开的面板有没发出的输入时，换行前先原位问「放弃刚写的内容？」；取消留在原处，确认后再换', () => {
    setup()
    open()
    write('再短一点')
    open(row('提交前跑 typecheck'))
    const question = within(row('提交前跑 typecheck')).getByRole('group', { name: '放弃刚写的内容？' })
    expect(ask()).toHaveValue('再短一点')
    fireEvent.click(within(question).getByRole('button', { name: '取消' }))
    expect(within(row('提交前跑 typecheck')).queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(ask()).toHaveValue('再短一点')
    open(row('提交前跑 typecheck'))
    fireEvent.click(within(within(row('提交前跑 typecheck')).getByRole('group', { name: '放弃刚写的内容？' })).getByRole('button', { name: '放弃' }))
    expect(screen.getAllByRole('tablist', { name: '修改方式' })).toHaveLength(1)
    expect(within(row('提交前跑 typecheck')).getByRole('tablist')).toBeInTheDocument()
    expect(ask()).toHaveValue('')
  })

  it('已出稿没应用也算没保存的内容，换行前先问', async () => {
    setup()
    open()
    write('改成周四')
    await generate()
    open(row('提交前跑 typecheck'))
    expect(within(row('提交前跑 typecheck')).getByRole('group', { name: '放弃刚写的内容？' })).toBeInTheDocument()
  })

  it('选过手动改，下次在别的行打开也停在手动改（和待处理共用偏好）', () => {
    setup()
    open()
    fireEvent.click(screen.getByRole('tab', { name: '手动改' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    open(row('提交前跑 typecheck'))
    expect(screen.getByRole('tab', { name: '手动改' })).toHaveAttribute('aria-selected', 'true')
    expect(localStorage.getItem(EDIT_MODE_STORAGE_KEY)).toBe('manual')
  })

  it('切换方式不丢输入；生成中切换控件置灰', async () => {
    setup({ respond: command => (command.cmd === 'draft-edit' ? new Promise<never>(() => {}) : { ok: true, cmd: command.cmd }) })
    open()
    write('改成周四')
    fireEvent.click(screen.getByRole('tab', { name: '手动改' }))
    fireEvent.click(screen.getByRole('tab', { name: '让模型改' }))
    expect(ask()).toHaveValue('改成周四')
    await generate()
    expect(screen.getByRole('tab', { name: '手动改' })).toBeDisabled()
  })

  it('手动改：正文预填，「更多」里是名称、摘要、标签；字数、说明；正文或名称为空时「保存」置灰', () => {
    localStorage.setItem(EDIT_MODE_STORAGE_KEY, 'manual')
    setup()
    open()
    const li = row()
    const content = within(li).getByRole('textbox', { name: '正文' })
    expect(content).toHaveValue('每周三发版，先跑测试再打包。')
    expect(within(li).getByText('直接改正文，保存后可以撤销。类型改不了：换类型要先删再记。')).toBeInTheDocument()
    expect(within(li).getByText('14 字 → 14 字')).toBeInTheDocument()
    fireEvent.click(within(li).getByRole('button', { name: /更多/ }))
    expect(within(li).getByRole('textbox', { name: '名称' })).toHaveValue('发版流程')
    expect(within(li).getByRole('textbox', { name: '摘要' })).toHaveValue('发版的节奏')
    expect(within(li).getByText('发版')).toBeInTheDocument()
    expect(within(li).getAllByRole('button').slice(-2).map(b => b.textContent)).toEqual(['取消', '保存'])
    fireEvent.change(content, { target: { value: '  ' } })
    expect(within(li).getByRole('button', { name: '保存' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('手动改保存发 edit-memory（带层和打开时的版本），行内换成新内容、标「已改写」，结果行「已保存修改 · 撤销」', async () => {
    localStorage.setItem(EDIT_MODE_STORAGE_KEY, 'manual')
    const { commands } = setup()
    open()
    fireEvent.change(screen.getByRole('textbox', { name: '正文' }), { target: { value: '每周四发版。' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存' })) })
    expect(commands()).toEqual([{ cmd: 'edit-memory', memoryId: 'a1', layer: app, base, content: '每周四发版。', name: '发版流程', summary: '发版的节奏', tags: ['发版'] }])
    const li = row('每周四发版。')
    expect(within(li).queryByRole('tablist')).toBeNull()
    expect(within(li).getByText('已改写')).toHaveClass('pm-chip--neutral')
    expect(within(li).getByText('已保存修改')).toBeInTheDocument()
    expect(within(li).getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('标签「想怎么改这条？」，要求框上面「常用要求」跟四个带加号的小标签，文本框有占位例句', () => {
    setup()
    open()
    const intents = screen.getByRole('group', { name: '常用要求' })
    expect(within(intents).getAllByRole('button').map(b => b.textContent)).toEqual(['压缩要点', '改清楚', '纠正内容', '补充信息'])
    expect(intents.compareDocumentPosition(ask()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    for (const chip of within(intents).getAllByRole('button')) {
      expect(chip).toHaveClass('pm-request-chip')
      expect(chip.querySelector('svg')).not.toBeNull()
    }
    expect(ask()).toHaveAttribute('placeholder', '也可以直接输入你的要求，例如：「每周三发版」已经不对了，现在改成每周四，以这个为准。')
  })

  it('点快捷意图把模板填进文本框（替换原有内容），按钮标成选中（样式，不是开关），选中第一个「___」', () => {
    setup()
    open()
    write('原来写的')
    const intents = screen.getByRole('group', { name: '常用要求' })
    fireEvent.click(within(intents).getByRole('button', { name: '纠正内容' }))
    const box = ask() as HTMLTextAreaElement
    expect(box).toHaveValue('「___」已经不对了，现在是「___」，以这个为准。')
    expect(within(intents).getByRole('button', { name: '纠正内容' })).toHaveClass('pm-intent--picked')
    expect(within(intents).getByRole('button', { name: '纠正内容' })).not.toHaveAttribute('aria-pressed')
    expect(box).toHaveFocus()
    expect([box.selectionStart, box.selectionEnd]).toEqual([1, 4])
    fireEvent.click(within(intents).getByRole('button', { name: '压缩要点' }))
    expect(box).toHaveValue('压缩成要点，保留 ___，可以删掉 ___。')
    expect([box.selectionStart, box.selectionEnd]).toEqual([9, 12])
    expect(within(intents).getByRole('button', { name: '纠正内容' })).not.toHaveClass('pm-intent--picked')
    expect(within(intents).getByRole('button', { name: '压缩要点' })).toHaveClass('pm-intent--picked')
    fireEvent.click(within(intents).getByRole('button', { name: '改清楚' }))
    expect(box).toHaveValue('「___」写得含糊，指的是 ___。')
    fireEvent.click(within(intents).getByRole('button', { name: '补充信息' }))
    expect(box).toHaveValue('补上：___（原文没有，按我写的加）。')
  })

  it('要求必填：空着或只有空白时「生成修改」置灰并提示怎么开头；有内容就能发（留着「___」也行），不带建议类型', async () => {
    const { commands } = setup({ model: 'deepseek-v4-flash' })
    open()
    const button = () => screen.getByRole('button', { name: '生成修改' })
    expect(button()).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByText('先写要求，或从常用要求开个头')).toBeInTheDocument()
    write('   ')
    expect(button()).toHaveAttribute('aria-disabled', 'true')
    await generate()
    expect(commands()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '补充信息' }))
    expect(button()).not.toHaveAttribute('aria-disabled')
    expect(screen.getByText('用当前模型 deepseek-v4-flash 生成，先给你看结果再决定')).toBeInTheDocument()
    await generate()
    expect(commands()).toEqual([{ cmd: 'draft-edit', memories: [{ memoryId: 'a1', layer: app }], request: '补上：___（原文没有，按我写的加）。' }])
  })

  it('要求框下面不再有带图标的说明脚注', () => {
    setup()
    open()
    const panel = ask().closest('.pm-edit') as HTMLElement
    expect(panel.querySelector('.pm-model-note')).toBeNull()
    for (const phrase of ['格式由它保持', '比手动改文件稳妥', '不会自己补充']) expect(panel.textContent).not.toContain(phrase)
  })

  it('生成中只锁这一行（别的行照常能点）；「停止」回到写要求，输入保留', async () => {
    setup({ respond: command => (command.cmd === 'draft-edit' ? new Promise<never>(() => {}) : { ok: true, cmd: command.cmd }) })
    open()
    write('改成周四')
    await generate()
    expect(within(row()).getByRole('status')).toHaveTextContent('正在生成修改……')
    const others = within(row('提交前跑 typecheck'))
    expect(others.getByRole('button', { name: '修改' })).not.toHaveAttribute('aria-disabled')
    expect(others.getByRole('button', { name: '删除' })).not.toHaveAttribute('aria-disabled')
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(ask()).toHaveValue('改成周四')
  })

  it('出稿后左右对照、字数变化，「放弃 · 再改改 · 应用」；再改改带上一稿和此前的要求', async () => {
    const { commands } = setup()
    open()
    write('「每周三发版」已经不对了，现在是「每周四」，以这个为准。')
    await generate()
    expect(screen.getByRole('region', { name: '原文' }).querySelector('del')).toHaveTextContent('三')
    expect(screen.getByRole('region', { name: '改后' }).querySelector('ins')).toHaveTextContent('四')
    expect(document.querySelector('.pm-model-stat')).toHaveTextContent('14 字 → 14 字')
    expect(within(row()).getAllByRole('button').slice(-3).map(b => b.textContent)).toEqual(['放弃', '再改改', '应用'])
    fireEvent.click(screen.getByRole('button', { name: '再改改' }))
    expect(ask()).toHaveValue('')
    write('再短一点')
    await generate()
    expect(commands().at(-1)).toEqual({
      cmd: 'draft-edit', memories: [{ memoryId: 'a1', layer: app }], request: '再短一点',
      priorRequests: ['「每周三发版」已经不对了，现在是「每周四」，以这个为准。'],
      previous: { content: '每周四发版，先跑测试再打包。', summary: '发版的节奏', name: '发版流程', tags: ['发版'] },
    })
  })

  it('应用发 edit-memory；行内换成新内容、高亮一次、标「已改写」（中性胶囊），结果行「已按你的要求改写这条 · 撤销」；撤销发 undo，结果行和「已改写」都收起', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { gateway, commands } = setup()
    open()
    write('改成周四')
    await generate()
    await apply()
    expect(commands().at(-1)).toEqual({ cmd: 'edit-memory', memoryId: 'a1', layer: app, base, content: '每周四发版，先跑测试再打包。', name: '发版流程', summary: '发版的节奏', tags: ['发版'] })
    // 视图还没推来：先按应用的稿子画
    const li = row('每周四发版，先跑测试再打包。')
    expect(li).toHaveClass('pm-flash')
    expect(within(li).getByText('已改写')).toHaveClass('pm-chip--neutral')
    expect(within(li).getByText('已按你的要求改写这条')).toBeInTheDocument()
    act(() => { vi.advanceTimersByTime(FLASH_MS) })
    expect(row('每周四发版，先跑测试再打包。')).not.toHaveClass('pm-flash')
    // 视图推来新版本：照视图画
    act(() => { gateway.setView('library', view([{ ...target, content: '每周四发版，先跑测试再打包。', updatedAt: 333, digest: 'sha1:a1b' }, other])) })
    expect(within(row('每周四发版，先跑测试再打包。')).getByText('已改写')).toBeInTheDocument()

    await act(async () => { fireEvent.click(within(row('每周四发版，先跑测试再打包。')).getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'pd_e' })
    act(() => { gateway.setView('library', view()) })
    expect(within(row()).queryByText('已按你的要求改写这条')).toBeNull()
    expect(within(row()).queryByText('已改写')).toBeNull()
  })

  it('结果行在展开别的面板后收起（「已改写」留着）；撤销被拒时写明原因', async () => {
    const { gateway } = setup({ respond: command => (command.cmd === 'undo' ? { ok: false, cmd: 'undo', code: 'stale' } : respondWith()(command)) })
    open()
    write('改成周四')
    await generate()
    await apply()
    act(() => { gateway.setView('library', view([{ ...target, content: '每周四发版，先跑测试再打包。', updatedAt: 333, digest: 'sha1:a1b' }, other])) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(within(row('每周四发版，先跑测试再打包。')).getByRole('alert')).toHaveTextContent('这条记忆之后又被改过')
    open(row('提交前跑 typecheck'))
    expect(screen.queryByText('已按你的要求改写这条')).toBeNull()
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
    expect(within(row('每周四发版，先跑测试再打包。')).getByText('已改写')).toBeInTheDocument()
  })

  it('要求里有高危密钥：不发送，面板里写明原因', async () => {
    const { commands } = setup()
    open()
    write(`把 ${critical} 删掉`)
    await generate()
    expect(commands()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent('要求里有高危密钥，没有发送。去掉密钥再生成。')
  })

  it('应用时这条已被别处改过（stale）：面板关闭，行内换成最新内容，结果行提示重新打开', async () => {
    const { gateway } = setup({ respond: command => (command.cmd === 'edit-memory' ? { ok: false, cmd: 'edit-memory', code: 'stale' } : respondWith()(command)) })
    open()
    write('改成周四')
    await generate()
    await apply()
    expect(screen.queryByRole('tablist', { name: '修改方式' })).toBeNull()
    expect(within(row()).getByText('这条刚被改过，已换成最新内容。要改请重新打开。')).toBeInTheDocument()
    expect(within(row()).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(within(row()).queryByText('已改写')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    act(() => { gateway.setView('library', view([{ ...target, content: '每周五发版。', updatedAt: 444, digest: 'sha1:a1c' }, other])) })
    expect(within(row('每周五发版。')).getByText('这条刚被改过，已换成最新内容。要改请重新打开。')).toBeInTheDocument()
  })

  it('改后稿像密钥（secret-suspected）：原位确认后带 allowSecret 重发', async () => {
    const { commands } = setup({ respond: command => (command.cmd === 'edit-memory' && command.allowSecret !== true ? { ok: false, cmd: 'edit-memory', code: 'secret-suspected' } : respondWith()(command)) })
    open()
    write('改成周四')
    await generate()
    await apply()
    const confirm = within(row()).getByRole('group', { name: '仍然保存' })
    expect(confirm).toHaveTextContent('内容里有像密钥的片段。确定不是密钥再保存。')
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '仍然保存' })) })
    expect(commands().filter(c => c.cmd === 'edit-memory').map(c => c.cmd === 'edit-memory' && c.allowSecret)).toEqual([undefined, true])
    expect(within(row('每周四发版，先跑测试再打包。')).getByText('已按你的要求改写这条')).toBeInTheDocument()
  })

  it('改后稿含高危密钥：发出前拦下，不保存', async () => {
    const { commands } = setup({ respond: respondWith({ content: `部署用 ${critical}` }) })
    open()
    write('加上部署 token')
    await generate()
    await apply()
    expect(commands().map(c => c.cmd)).toEqual(['draft-edit'])
    expect(within(row()).getByRole('alert')).toHaveTextContent('内容里有高危密钥，没有保存。')
  })
})

describe('记忆查看：多选', () => {
  const pick = (id: string, content: string, patch: Partial<MemoryCard> = {}) =>
    memory({ id, content, digest: `sha1:${id}`, updatedAt: 100 + Number(id.replace(/\D/g, '') || 0), filePath: `/m/app-1/${id}.md`, ...patch })
  // 分在三个类型里，每组不超过 3 条，都露在外面
  const a1 = pick('a1', '每周三发版，先跑测试再打包。')
  const a2 = pick('a2', '提交前跑 typecheck', { type: 'knowledge' })
  const a3 = pick('a3', '格式化用 prettier', { type: 'person' })
  const secret = pick('a8', '部署 token [已隐藏]', { type: 'knowledge', hasSecret: true })
  const bare = memory({ id: 'a9', type: 'person', content: '没有版本的那条', filePath: '/m/app-1/a9.md' })
  const view = (items: MemoryCard[] = [a1, a2, a3, secret, bare]) => library({ layers: [{ layer: app, items }] })

  function setup({ items, scope = app, config }: { items?: MemoryCard[]; scope?: PageScope; config?: FakeGatewayInit['config'] } = {}) {
    const gateway = createFakeGateway({ views: { library: view(items) }, ...(config !== undefined ? { config } : {}) })
    const utils = renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library' })} scope={scope} session={session} now={NOW} />, gateway)
    return { gateway, utils }
  }
  const row = (text: string) => {
    const hit = [...document.querySelectorAll<HTMLElement>('.pm-list > li')].find(li => li.querySelector('.pm-mc-text')?.firstChild?.textContent === text)
    if (hit === undefined) throw new Error(`没有原文是「${text}」的行`)
    return hit
  }
  const box = (text: string) => within(row(text)).getByRole('checkbox')
  const enter = () => { fireEvent.click(screen.getByRole('button', { name: '选择' })) }
  const check = (...texts: string[]) => { for (const text of texts) fireEvent.click(box(text)) }
  const bar = () => screen.getByRole('group', { name: '多选操作' })
  const tidy = () => within(bar()).getByRole('button', { name: '处理所选…' })

  beforeEach(() => { localStorage.clear() })
  afterEach(() => { localStorage.clear() })

  it('项目和全局范围的搜索框右侧有「选择」（次按钮）；「全部记忆总览」范围没有', () => {
    const { utils } = setup()
    const search = screen.getByRole('searchbox', { name: '搜索记忆' }).closest('.pm-search')!
    const select = screen.getByRole('button', { name: '选择' })
    expect(select).toHaveClass('pm-btn--secondary')
    expect(search.nextElementSibling).toBe(select)
    utils.unmount()
    const global = setup({ items: [pick('g1', '回答用中文', { scope: 'global', workspacePath: undefined })], scope: { kind: 'global' } })
    expect(screen.getByRole('button', { name: '选择' })).toBeInTheDocument()
    global.utils.unmount()
    setup({ items: [{ ...a1, updatedAt: NOW - HOUR }], scope: { kind: 'all' } })
    expect(screen.queryByRole('button', { name: '选择' })).toBeNull()
  })

  it('点「选择」变成按下态的「完成」；每行左侧出现勾选框，行尾按钮全部收起', () => {
    setup()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    enter()
    const done = screen.getByRole('button', { name: '完成' })
    expect(done).toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryByRole('button', { name: '选择' })).toBeNull()
    expect(screen.getAllByRole('checkbox')).toHaveLength(5)
    const li = row('提交前跑 typecheck')
    expect(li.firstElementChild).toContainElement(within(li).getByRole('checkbox'))
    expect(within(li).queryAllByRole('button')).toHaveLength(0)
    expect(document.querySelector('.pm-row-actions')).toBeNull()
  })

  it('含密钥、没有版本的行勾选框置灰，悬停写明原因；可选的行勾选框名字带上记忆名', () => {
    setup()
    enter()
    expect(box('部署 token [已隐藏]')).toHaveAttribute('aria-disabled', 'true')
    expect(box('部署 token [已隐藏]').closest('label')).toHaveAttribute('title', '含密钥的记忆不发给模型')
    expect(box('没有版本的那条')).toHaveAttribute('aria-disabled', 'true')
    expect(box('没有版本的那条').closest('label')).toHaveAttribute('title', '这条读不到版本，先刷新')
    expect(box('提交前跑 typecheck')).toBeEnabled()
    expect(box('提交前跑 typecheck')).not.toHaveAttribute('aria-disabled')
    expect(box('提交前跑 typecheck')).not.toHaveAccessibleDescription()
    expect(box('提交前跑 typecheck').closest('label')).not.toHaveAttribute('title')
    expect(box('提交前跑 typecheck')).toHaveAccessibleName(`选择「${a2.name}」`)
  })

  it('不可选的勾选框不用原生 disabled（读屏念得到原因），点了不勾上', () => {
    setup()
    enter()
    const secretBox = box('部署 token [已隐藏]')
    expect(secretBox).toBeEnabled()
    expect(secretBox).toHaveAccessibleDescription('含密钥的记忆不发给模型')
    expect(box('没有版本的那条')).toHaveAccessibleDescription('这条读不到版本，先刷新')
    fireEvent.click(secretBox)
    expect(secretBox).not.toBeChecked()
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 0 条')
  })

  it('选择模式下刚删掉的结果行左侧留出勾选框列的位置，和别的行对齐', async () => {
    setup()
    await remove(row('提交前跑 typecheck'))
    enter()
    const gone = row('提交前跑 typecheck')
    expect(within(gone).queryByRole('checkbox')).toBeNull()
    const slot = gone.firstElementChild!
    expect(slot).toHaveClass('pm-lib-check')
    expect(slot).toHaveAttribute('aria-hidden', 'true')
    expect(row('每周三发版，先跑测试再打包。').firstElementChild).toHaveClass('pm-lib-check')
  })

  it('已展开的单条面板没写东西时直接收起；有没发出的输入先原位问「放弃刚写的内容？」，取消留在原处，确认后进多选', () => {
    setup()
    fireEvent.click(within(row('提交前跑 typecheck')).getByRole('button', { name: '修改' }))
    enter()
    expect(screen.queryByRole('tablist', { name: '修改方式' })).toBeNull()
    expect(screen.getAllByRole('checkbox')).toHaveLength(5)
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    fireEvent.click(within(row('提交前跑 typecheck')).getByRole('button', { name: '修改' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么改这条？' }), { target: { value: '再短一点' } })
    enter()
    const question = screen.getByRole('group', { name: '放弃刚写的内容？' })
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    fireEvent.click(within(question).getByRole('button', { name: '取消' }))
    expect(screen.getByRole('textbox', { name: '想怎么改这条？' })).toHaveValue('再短一点')
    expect(screen.getByRole('button', { name: '选择' })).toBeInTheDocument()
    enter()
    fireEvent.click(within(screen.getByRole('group', { name: '放弃刚写的内容？' })).getByRole('button', { name: '放弃' }))
    expect(screen.queryByRole('tablist', { name: '修改方式' })).toBeNull()
    expect(screen.getAllByRole('checkbox')).toHaveLength(5)
  })

  it('勾选的行换选中行底色（--pm-accent-tint，跟随主题色）；底部操作条「已选 N 条 · 全选当前结果 · 取消 · 处理所选…」，不到 2 条时「处理所选…」置灰', () => {
    setup({ config: { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'plugin-global', customTypes: {}, accent: 'blue-whale' } })
    enter()
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 0 条')
    expect(within(bar()).getAllByRole('button').map(b => b.textContent)).toEqual(['全选当前结果', '取消', '处理所选…'])
    expect(tidy()).toHaveClass('pm-btn--primary')
    expect(tidy()).toHaveAttribute('aria-disabled', 'true')
    check('每周三发版，先跑测试再打包。')
    expect(row('每周三发版，先跑测试再打包。')).toHaveClass('pm-lib-row--selected')
    expect(row('提交前跑 typecheck')).not.toHaveClass('pm-lib-row--selected')
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 1 条')
    expect(tidy()).toHaveAttribute('aria-disabled', 'true')
    check('提交前跑 typecheck')
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 2 条')
    expect(tidy()).not.toHaveAttribute('aria-disabled')
    // 选中底色只用主题色令牌：银藤、大肥鱼两套主题色各自定义它，根上的 data-pm-accent 决定用哪套
    expect(libraryTabCss).toMatch(/\.pm-lib-row--selected \{[^}]*background: var\(--pm-accent-tint\);/)
    expect(libraryTabCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/)
    expect(document.querySelector('.pm-root')).toHaveAttribute('data-pm-accent', 'blue-whale')
    expect(PM_CSS).toMatch(/\.pm-root \{[^}]*--pm-accent-tint: #F2F0F9;/)
    expect(PM_CSS).toMatch(/\.pm-root\[data-pm-accent='blue-whale'\][^{]*\{[^}]*--pm-accent-tint: var\(--dsw-alias-state-business-tertiary\);/)
  })

  it('「全选当前结果」勾上当前搜索结果里所有可选的行（含收在「展开其余」里的），跳过置灰的', () => {
    setup()
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '发版' } })
    enter()
    fireEvent.click(within(bar()).getByRole('button', { name: '全选当前结果' }))
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 1 条')
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value: '' } })
    expect(box('每周三发版，先跑测试再打包。')).toBeChecked()
    expect(box('提交前跑 typecheck')).not.toBeChecked()
    fireEvent.click(within(bar()).getByRole('button', { name: '全选当前结果' }))
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 3 条')
    expect(box('部署 token [已隐藏]')).not.toBeChecked()
    expect(box('没有版本的那条')).not.toBeChecked()
  })

  it(`超过 ${MAX_BATCH_EDIT} 条时操作条文字换成上限提示，「处理所选…」置灰；回到上限以内恢复`, () => {
    const many = Array.from({ length: MAX_BATCH_EDIT + 1 }, (_, i) => pick(`k${i + 1}`, `经验 ${i + 1}`))
    setup({ items: many })
    enter()
    fireEvent.click(within(bar()).getByRole('button', { name: '全选当前结果' }))
    expect(within(bar()).getByRole('status')).toHaveTextContent(`已选 ${MAX_BATCH_EDIT + 1} 条 · 一次最多处理 ${MAX_BATCH_EDIT} 条，先用搜索缩小范围`)
    expect(tidy()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(screen.getByRole('button', { name: /^展开其余/ }))
    check('经验 1')
    expect(within(bar()).getByRole('status')).toHaveTextContent(new RegExp(`^已选 ${MAX_BATCH_EDIT} 条$`))
    expect(tidy()).not.toHaveAttribute('aria-disabled')
  })

  it('「取消」或「完成」退出多选、清空勾选，行尾按钮回来', () => {
    setup()
    enter()
    check('每周三发版，先跑测试再打包。', '提交前跑 typecheck')
    fireEvent.click(within(bar()).getByRole('button', { name: '取消' }))
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    expect(screen.queryByRole('group', { name: '多选操作' })).toBeNull()
    expect(within(row('提交前跑 typecheck')).getByRole('button', { name: '修改' })).toBeInTheDocument()
    enter()
    expect(screen.getAllByRole('checkbox').filter(c => (c as HTMLInputElement).checked)).toHaveLength(0)
    check('提交前跑 typecheck')
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    enter()
    expect(box('提交前跑 typecheck')).not.toBeChecked()
  })

  it('操作条的「取消」收起后，焦点回到「选择」，不掉到页面上', () => {
    setup()
    enter()
    const cancel = within(bar()).getByRole('button', { name: '取消' })
    cancel.focus()
    fireEvent.click(cancel)
    expect(screen.getByRole('button', { name: '选择' })).toHaveFocus()
  })

  it('别处删掉已选的记忆：按视图自动去掉勾选，撤销回来也不再勾上', () => {
    const { gateway } = setup()
    enter()
    check('每周三发版，先跑测试再打包。', '提交前跑 typecheck', '格式化用 prettier')
    act(() => { gateway.setView('library', view([a1, a3, secret, bare])) })
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 2 条')
    act(() => { gateway.setView('library', view()) })
    expect(box('提交前跑 typecheck')).not.toBeChecked()
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 2 条')
  })

  it('「处理所选…」换成整理工作区：标题「处理所选的 N 条」、右上「返回列表」、步骤条当前在「写要求」；返回列表回到多选、勾选还在', () => {
    setup()
    enter()
    check('每周三发版，先跑测试再打包。', '格式化用 prettier')
    fireEvent.click(tidy())
    expect(screen.queryByRole('searchbox')).toBeNull()
    expect(document.querySelector('.pm-memgroups')).toBeNull()
    const title = screen.getByRole('heading', { name: '处理所选的 2 条' })
    expect(title).toHaveFocus()
    const steps = screen.getByRole('list', { name: '步骤' })
    expect(within(steps).getAllByRole('listitem').map(li => li.textContent)).toEqual(['选处理方式', '看计划', '对照应用'])
    expect(within(steps).getByText('选处理方式').closest('li')).toHaveAttribute('aria-current', 'step')
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    expect(screen.getByRole('button', { name: '完成' })).toHaveAttribute('aria-pressed', 'true')
    expect(tidy()).toHaveFocus()
    expect(box('每周三发版，先跑测试再打包。')).toBeChecked()
    expect(box('格式化用 prettier')).toBeChecked()
    expect(box('提交前跑 typecheck')).not.toBeChecked()
  })

  it('工作区拿的是点「处理所选…」那一刻的快照：之后视图变了（已选的一条被删）标题不变，回到列表才按视图去掉勾选', () => {
    const { gateway } = setup()
    enter()
    check('每周三发版，先跑测试再打包。', '提交前跑 typecheck', '格式化用 prettier')
    fireEvent.click(tidy())
    act(() => { gateway.setView('library', view([a1, a3, secret, bare])) })
    expect(screen.getByRole('heading', { name: '处理所选的 3 条' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    expect(within(bar()).getByRole('status')).toHaveTextContent('已选 2 条')
  })
})

describe('记忆查看：整理所选的应用与撤销', () => {
  const pick = (id: string, name: string, content: string, type = 'knowledge') =>
    memory({ id, name, content, type, digest: `sha1:${id}`, updatedAt: 100 + Number(id.replace(/\D/g, '')), filePath: `/m/app-1/${id}.md` })
  // 分在三个类型里，都露在外面
  const p1 = pick('p1', '格式化用 prettier', '代码格式化统一用 prettier。')
  const c2 = pick('c2', '提交前检查', '提交前依次跑 pnpm lint && prettier --write .', 'workflow')
  const b4 = pick('b4', '格式化改用 biome', '11 月起格式化改用 biome。', 'decision')
  const ref = (m: MemoryCard) => ({ memoryId: m.id, layer: app, base: { updatedAt: m.updatedAt, digest: m.digest! } })
  const view = (items: MemoryCard[] = [p1, c2, b4]) => library({ layers: [{ layer: app, items }] })
  const PLAN: EditPlan = {
    understanding: '以 biome 为准。',
    ops: [
      { memoryId: 'p1', action: 'delete', reason: '已被取代。', into: 'b4' },
      { memoryId: 'c2', action: 'rewrite', reason: 'prettier 换成 biome。' },
      { memoryId: 'b4', action: 'keep', reason: '已是现在的说法。' },
    ],
  }
  const DRAFT = { content: '提交前依次跑 pnpm lint && biome format --write .', summary: '提交前先 lint 再格式化' }
  const applied: MemoryCommandResult = { ok: true, cmd: 'apply-edits', decisionId: 'pd_t', memoryIds: ['p1', 'c2'], snapshotId: 'snap_t' }
  const critical = `${'sk-' + 'TESTONLY'.padEnd(24, 'a')}`

  function setup({ plan = PLAN, draft = DRAFT, apply = () => applied, undo = () => ({ ok: true, cmd: 'undo', decisionId: 'pd_t' }), planned }: {
    plan?: EditPlan
    draft?: typeof DRAFT
    apply?: (command: Extract<MemoryCommand, { cmd: 'apply-edits' }>) => MemoryCommandResult | Promise<MemoryCommandResult>
    undo?: () => MemoryCommandResult
    /** 改写 plan-edits 的结果：返回 undefined 时照常回 plan。 */
    planned?: () => MemoryCommandResult | undefined
  } = {}) {
    const respond = (command: MemoryCommand): MemoryCommandResult | Promise<MemoryCommandResult> => {
      switch (command.cmd) {
        case 'plan-edits': return planned?.() ?? { ok: true, cmd: 'plan-edits', plan, model: 'deepseek-v4-flash' }
        case 'draft-plan': return { ok: true, cmd: 'draft-plan', drafts: command.ops.map(op => ({ memoryId: op.memoryId, draft })), model: 'deepseek-v4-flash' }
        case 'apply-edits': return apply(command)
        case 'undo': return undo()
        default: return { ok: true, cmd: command.cmd }
      }
    }
    const gateway = createFakeGateway({ views: { library: view() }, respond, model: 'deepseek-v4-flash' })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore({ view: 'library' })} scope={app} session={session} now={NOW} />, gateway)
    return { gateway, commands: () => gateway.executed.map(e => e.command) }
  }
  const row = (text: string) => {
    const hit = [...document.querySelectorAll<HTMLElement>('.pm-list > li')].find(li => li.querySelector('.pm-mc-text')?.firstChild?.textContent === text)
    if (hit === undefined) throw new Error(`没有原文是「${text}」的行`)
    return hit
  }
  const hasRow = (text: string) => [...document.querySelectorAll('.pm-list > li .pm-mc-text')].some(p => p.firstChild?.textContent === text)
  const tidyButton = () => within(screen.getByRole('group', { name: '多选操作' })).getByRole('button', { name: '处理所选…' })
  /** 选中三条、写要求、出计划、按计划出稿，停在对照应用。 */
  const toApply = async () => {
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    for (const m of [p1, c2, b4]) fireEvent.click(within(row(m.content)).getByRole('checkbox'))
    fireEvent.click(tidyButton())
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这几条？' }), { target: { value: '以 biome 为准' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成整理计划' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(按计划出稿|下一步)$/ })) })
  }
  const applyAll = async () => {
    fireEvent.click(screen.getByRole('button', { name: '应用全部' }))
    const confirm = screen.queryByRole('group', { name: /确认应用？$/ })
    if (confirm !== null) await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '确认应用' })) })
  }
  const resultBar = () => document.querySelector<HTMLElement>('.pm-lib-tidied')

  beforeEach(() => { localStorage.clear() })
  afterEach(() => { localStorage.clear() })

  it('有删除项时「应用全部」先原位确认；确认后发 apply-edits，按计划顺序带改写四个面和删除的承接，承接到不改写的那条进 keep', async () => {
    const { commands } = setup()
    await toApply()
    fireEvent.click(screen.getByRole('button', { name: '应用全部' }))
    const confirm = screen.getByRole('group', { name: '其中 1 项会删除「格式化用 prettier」，确认应用？' })
    expect(commands().map(c => c.cmd)).toEqual(['plan-edits', 'draft-plan'])
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '确认应用' })) })
    expect(commands()[2]).toEqual({
      cmd: 'apply-edits',
      ops: [
        { kind: 'forget', ...ref(p1), into: 'b4' },
        { kind: 'edit', ...ref(c2), content: DRAFT.content, summary: DRAFT.summary, name: c2.name, tags: c2.tags },
      ],
      keep: [ref(b4)],
    })
  })

  it('应用成功回到列表、退出多选；顶部结果条「已整理 N 条……」带副行和「撤销全部」，焦点接到结果条；改写的行换成新内容、高亮一次、标「已改写」，删掉的先不画', async () => {
    setup()
    await toApply()
    await applyAll()
    expect(screen.queryByRole('heading', { name: /^整理所选的/ })).toBeNull()
    expect(screen.getByRole('button', { name: '选择' })).not.toHaveAttribute('aria-pressed', 'true')
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    const bar = resultBar()!
    expect(within(bar).getByRole('status')).toHaveTextContent('已整理 3 条：删除 1 条、改写 1 条，1 条没动删掉的在最近删除，可以恢复')
    expect(within(bar).getByRole('button', { name: '撤销全部' })).toBeInTheDocument()
    expect(bar).toHaveFocus()
    const rewritten = row(DRAFT.content)
    expect(within(rewritten).getByText('已改写')).toHaveClass('pm-chip--neutral')
    expect(rewritten).toHaveClass('pm-flash')
    expect(row(b4.content)).not.toHaveClass('pm-flash')
    expect(within(row(b4.content)).queryByText('已改写')).toBeNull()
    expect(hasRow(p1.content)).toBe(false)
  })

  it('改写的行当时在收起的组里：结果条照常，之后展开那一组时这一行不再高亮', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    for (const m of [p1, b4]) fireEvent.click(within(row(m.content)).getByRole('checkbox'))
    // 收起改写那条所在的组，再用「全选当前结果」把它勾上
    const toggleOf = (li: HTMLElement) => li.closest('.pm-memgroup')!.querySelector<HTMLElement>('.pm-memgroup-toggle')!
    const toggle = toggleOf(row(c2.content))
    fireEvent.click(toggle)
    fireEvent.click(within(screen.getByRole('group', { name: '多选操作' })).getByRole('button', { name: '全选当前结果' }))
    fireEvent.click(tidyButton())
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这几条？' }), { target: { value: '以 biome 为准' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成整理计划' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按计划出稿' })) })
    await applyAll()
    expect(within(resultBar()!).getByRole('status')).toHaveTextContent(/^已整理 3 条/)
    expect(hasRow(DRAFT.content)).toBe(false)
    fireEvent.click(screen.getAllByRole('button', { expanded: false })[0]!)
    expect(row(DRAFT.content)).not.toHaveClass('pm-flash')
    expect(within(row(DRAFT.content)).getByText('已改写')).toBeInTheDocument()
  })

  it('应用在途时「返回列表」「全部放弃」不可用，点了不离开工作区；结果回来后照常回到列表', async () => {
    let release!: (r: MemoryCommandResult) => void
    setup({ apply: () => new Promise((r) => { release = r }) })
    await toApply()
    await applyAll()
    const back = screen.getByRole('button', { name: '返回列表' })
    const discard = screen.getByRole('button', { name: '全部放弃' })
    expect(back).toHaveAttribute('aria-disabled', 'true')
    expect(discard).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(back)
    fireEvent.click(discard)
    expect(screen.getByRole('heading', { name: '处理所选的 3 条' })).toBeInTheDocument()
    await act(async () => { release(applied) })
    expect(screen.queryByRole('heading', { name: /^整理所选的/ })).toBeNull()
    expect(within(resultBar()!).getByRole('status')).toHaveTextContent(/^已整理 3 条/)
  })

  it('没在应用时「返回列表」「全部放弃」照常可用', async () => {
    setup()
    await toApply()
    expect(screen.getByRole('button', { name: '返回列表' })).not.toHaveAttribute('aria-disabled')
    expect(screen.getByRole('button', { name: '全部放弃' })).not.toHaveAttribute('aria-disabled')
  })

  it('只有改写时直接应用，结果条没有「最近删除」的副行；开始下一次整理时结果条收起', async () => {
    const plan: EditPlan = { understanding: '只改写。', ops: [{ memoryId: 'p1', action: 'keep', reason: '不动。' }, PLAN.ops[1]!, { memoryId: 'b4', action: 'keep', reason: '不动。' }] }
    setup({ plan })
    await toApply()
    fireEvent.click(screen.getByRole('button', { name: '应用全部' }))
    await act(async () => {})
    expect(within(resultBar()!).getByRole('status')).toHaveTextContent(/^已整理 3 条：删除 0 条、改写 1 条，2 条没动$/)
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    for (const m of [p1, b4]) fireEvent.click(within(row(m.content)).getByRole('checkbox'))
    fireEvent.click(tidyButton())
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    expect(resultBar()).toBeNull()
  })

  it('「撤销全部」发 undo 撤整批，成功后结果条原位换成「已撤销这次整理」（不带按钮，焦点留在结果条），「已改写」收起', async () => {
    const { commands } = setup()
    await toApply()
    await applyAll()
    await act(async () => { fireEvent.click(within(resultBar()!).getByRole('button', { name: '撤销全部' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'pd_t' })
    const bar = resultBar()!
    expect(within(bar).getByRole('status')).toHaveTextContent(/^已撤销这次整理，2 条恢复原样$/)
    expect(within(bar).queryByRole('button')).toBeNull()
    expect(bar).toHaveFocus()
    expect(screen.queryByText('已改写')).toBeNull()
    // 删掉的那条回到列表，改写的那条按视图画
    expect(hasRow(p1.content)).toBe(true)
    expect(hasRow(DRAFT.content)).toBe(false)
  })

  const blockedUndo = (undoBlock: Record<string, unknown>) => () => ({ ok: false, cmd: 'undo', code: 'stale', detail: 'x', undoBlock }) as MemoryCommandResult
  const blockedCases: Array<[string, Record<string, unknown>, string]> = [
    ['被别的记忆当作依据', { memoryId: 'c2', reason: 'premise', dependents: [{ id: 'm9', name: '依赖它的决定' }], dependentCount: 1 }, '「依赖它的决定」把这条记忆现在的内容当作依据，撤销会让它的依据对不上，没有撤销。'],
    ['有记忆读不出', { memoryId: 'c2', reason: 'unreadable', path: '/root/proj' }, '有记忆读不出（/root/proj），查不全哪些记忆把这条当作依据，没有撤销。把读不出的地方修好后再撤。'],
    ['改写的那条在最近删除里', { memoryId: 'c2', reason: 'deleted' }, '「提交前检查」在最近删除里，恢复后才能撤销这次整理，没有撤销。'],
  ]
  for (const [label, undoBlock, text] of blockedCases) {
    it(`撤销全部被挡住（${label}）：不说之后又被改过，原位写明原因，结果条和「撤销全部」都留着`, async () => {
      setup({ undo: blockedUndo(undoBlock) })
      await toApply()
      await applyAll()
      await act(async () => { fireEvent.click(within(resultBar()!).getByRole('button', { name: '撤销全部' })) })
      expect(screen.getByRole('alert')).toHaveTextContent(text)
      expect(within(resultBar()!).queryByText('有记忆之后又被改过，没法一起撤销')).toBeNull()
      expect(within(resultBar()!).getByRole('button', { name: '撤销全部' })).toBeInTheDocument()
    })
  }

  it('有记忆之后又被改过（stale）：整批不动，结果条写明「没法一起撤销」，不再给撤销', async () => {
    setup({ undo: () => ({ ok: false, cmd: 'undo', code: 'stale', detail: '有记忆之后又被改过' }) })
    await toApply()
    await applyAll()
    await act(async () => { fireEvent.click(within(resultBar()!).getByRole('button', { name: '撤销全部' })) })
    const bar = resultBar()!
    expect(within(bar).getByRole('status')).toHaveTextContent('有记忆之后又被改过，没法一起撤销')
    expect(within(bar).queryByRole('button', { name: '撤销全部' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  describe('选中的记忆被别处改过或删了', () => {
    const c2New = { ...c2, content: '提交前跑 pnpm check', digest: 'sha1:c2-new', updatedAt: 999 }
    const picked = () => within(screen.getByRole('region', { name: '已选的记忆' }))
    const generateButton = () => screen.getByRole('button', { name: '生成整理计划' })
    const ask = () => screen.getByRole('textbox', { name: '想怎么处理这几条？' })
    const toRequest = async () => {
      fireEvent.click(screen.getByRole('button', { name: '选择' }))
      for (const m of [p1, c2, b4]) fireEvent.click(within(row(m.content)).getByRole('checkbox'))
      fireEvent.click(tidyButton())
      fireEvent.change(ask(), { target: { value: '以 biome 为准' } })
      await act(async () => { fireEvent.click(generateButton()) })
    }
    const stale = (cmd: 'plan-edits' | 'apply-edits', code: 'stale' | 'not-found', memoryIds: string[]): MemoryCommandResult => ({ ok: false, cmd, code, detail: '有记忆刚被改过', memoryIds })

    it('生成计划回 stale：顶部提示、回到写要求、要求保留；视图晚到前清单显示「正在换成最新内容……」、「生成整理计划」置灰，版本没变的视图推送不算；换了版本再重建，按新版本发', async () => {
      let calls = 0
      const { gateway, commands } = setup({ planned: () => (++calls === 1 ? stale('plan-edits', 'stale', ['c2']) : undefined) })
      await toRequest()
      expect(screen.getByText('有 1 条刚被改过，已换成最新内容。计划需要重新生成。')).toHaveAttribute('role', 'status')
      expect(ask()).toHaveValue('以 biome 为准')
      expect(screen.getByRole('list', { name: '步骤' }).querySelector('[aria-current="step"]')).toHaveTextContent('选处理方式')
      expect(picked().getByRole('status')).toHaveTextContent('正在换成最新内容……')
      expect(generateButton()).toHaveAttribute('aria-disabled', 'true')
      expect(screen.queryByRole('alert')).toBeNull()
      // 别的推送，c2 还是旧版本：不拿它重建
      act(() => { gateway.setView('library', view([p1, c2, b4])) })
      expect(picked().getByRole('status')).toHaveTextContent('正在换成最新内容……')
      act(() => { gateway.setView('library', view([p1, c2New, b4])) })
      expect(picked().queryByRole('status')).toBeNull()
      expect(picked().getByText(c2New.content)).toBeInTheDocument()
      expect(picked().queryByText(c2.content)).toBeNull()
      expect(generateButton()).not.toHaveAttribute('aria-disabled')
      await act(async () => { fireEvent.click(generateButton()) })
      expect(commands().at(-1)).toMatchObject({ cmd: 'plan-edits', memories: [ref(p1), ref(c2New), ref(b4)] })
      expect(screen.queryByText(/刚被改过/)).toBeNull()
    })

    it('视图比命令结果先到：直接按新版本重建，不出「正在换成最新内容……」', async () => {
      let push: (() => void) | undefined
      const { gateway } = setup({ planned: () => { push?.(); return stale('plan-edits', 'stale', ['c2']) } })
      push = () => { gateway.setView('library', view([p1, c2New, b4])) }
      await toRequest()
      expect(screen.getByText('有 1 条刚被改过，已换成最新内容。计划需要重新生成。')).toBeInTheDocument()
      expect(picked().queryByRole('status')).toBeNull()
      expect(picked().getByText(c2New.content)).toBeInTheDocument()
    })

    it('换成最新内容重建之后再应用：结果按重建后的版本画，改写的行按稿子画、删掉的行不画', async () => {
      const p1New = { ...p1, content: '代码格式化统一用 prettier（旧规则）。', digest: 'sha1:p1-new', updatedAt: 998 }
      let calls = 0
      const { gateway, commands } = setup({ planned: () => (++calls === 1 ? stale('plan-edits', 'stale', ['p1', 'c2']) : undefined) })
      await toRequest()
      act(() => { gateway.setView('library', view([p1New, c2New, b4])) })
      await act(async () => { fireEvent.click(generateButton()) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(按计划出稿|下一步)$/ })) })
      await applyAll()
      expect(commands().at(-1)).toMatchObject({ cmd: 'apply-edits', ops: [{ kind: 'forget', ...ref(p1New) }, { kind: 'edit', ...ref(c2New) }] })
      // 视图还没推来应用后的版本：改写的按稿子画，删掉的先不画
      expect(row(DRAFT.content)).toHaveClass('pm-flash')
      expect(hasRow(c2New.content)).toBe(false)
      expect(hasRow(p1New.content)).toBe(false)
      expect(hasRow(b4.content)).toBe(true)
    })

    it('应用回 not-found：留在工作区、回到写要求，不在底部报错；视图更新后已删的那条移出清单', async () => {
      const { gateway } = setup({ apply: () => stale('apply-edits', 'not-found', ['p1']) })
      await toApply()
      await applyAll()
      expect(screen.getByRole('heading', { name: '处理所选的 3 条' })).toBeInTheDocument()
      expect(screen.getByText('有 1 条刚被改过，已换成最新内容。计划需要重新生成。')).toBeInTheDocument()
      expect(ask()).toHaveValue('以 biome 为准')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(resultBar()).toBeNull()
      act(() => { gateway.setView('library', view([c2, b4])) })
      expect(screen.getByRole('heading', { name: '处理所选的 2 条' })).toBeInTheDocument()
      expect(picked().queryByText(p1.content)).toBeNull()
      expect(generateButton()).not.toHaveAttribute('aria-disabled')
    })
  })

  describe('只应用了一部分', () => {
    const partial = (patch: Partial<Extract<MemoryCommandResult, { ok: true }>>): MemoryCommandResult =>
      ({ ok: true, cmd: 'apply-edits', snapshotId: 'snap_t', isPartial: true, memoryIds: [], unrecordedIds: [], ...patch })

    it('结果条「只应用了其中 k 条，其余没有改动」，副行点名没退回的几条和原因；「撤销全部」撤的是仍是这次写下的那条', async () => {
      const { commands } = setup({ apply: () => partial({ decisionId: 'pd_t', memoryIds: ['c2'], unrecordedIds: ['p1'] }) })
      await toApply()
      await applyAll()
      const bar = resultBar()!
      const status = within(bar).getByRole('status')
      expect(status.querySelector('.pm-lib-tidied-title')).toHaveTextContent('只应用了其中 2 条，其余没有改动')
      expect([...status.querySelectorAll('.pm-lib-result-text')].map(p => p.textContent)).toEqual([
        '「提交前检查」退回时写盘出错，仍是这次改的样子，可以撤销',
        '「格式化用 prettier」退回前又被别处改过，停在那边的版本，不在撤销范围',
      ])
      expect(bar).toHaveFocus()
      // 留下的改写标「已改写」；没退回、停在别处版本的删除项照视图画，不藏
      expect(within(row(DRAFT.content)).getByText('已改写')).toBeInTheDocument()
      expect(hasRow(p1.content)).toBe(true)
      await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: '撤销全部' })) })
      expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'pd_t' })
      expect(within(resultBar()!).getByRole('status')).toHaveTextContent(/^已撤销这次整理，1 条恢复原样$/)
    })

    it('留下的都已被别处接着改过：没有可撤销的，不给「撤销全部」', async () => {
      setup({ apply: () => partial({ unrecordedIds: ['c2'] }) })
      await toApply()
      await applyAll()
      const bar = resultBar()!
      expect(within(bar).getByRole('status')).toHaveTextContent('只应用了其中 1 条，其余没有改动「提交前检查」退回前又被别处改过，停在那边的版本，不在撤销范围')
      expect(within(bar).queryByRole('button', { name: '撤销全部' })).toBeNull()
      expect(screen.queryByText('已改写')).toBeNull()
    })
  })

  it('应用的新内容像密钥（secret-suspected）：工作区里原位确认，「仍然保存」带 allowSecret 重发', async () => {
    let calls = 0
    const { commands } = setup({ apply: () => (++calls === 1 ? { ok: false, cmd: 'apply-edits', code: 'secret-suspected', detail: '像密钥' } : applied) })
    await toApply()
    await applyAll()
    const confirm = screen.getByRole('group', { name: '仍然保存' })
    expect(screen.getByRole('heading', { name: '处理所选的 3 条' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '仍然保存' })) })
    const sent = commands().filter(c => c.cmd === 'apply-edits')
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({ ...sent[0], allowSecret: true })
    expect(resultBar()).not.toBeNull()
  })

  it('改写项的新内容含高危密钥：不发 apply-edits，工作区里报原因', async () => {
    const { commands } = setup({ draft: { ...DRAFT, content: `token ${critical}` } })
    await toApply()
    await applyAll()
    expect(commands().map(c => c.cmd)).toEqual(['plan-edits', 'draft-plan'])
    expect(screen.getByRole('alert')).toHaveTextContent('内容里有高危密钥，没有保存。')
    expect(resultBar()).toBeNull()
  })
})

describe('类型显示名', () => {
  const config = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'plugin-global', accent: 'ella' } as const

  it('改过名的预设类型显示配置里的名字（和右侧栏、设置页同名）', () => {
    const view = library({ layers: [{ layer: app, items: [memory({ id: 'c1', type: 'procedure', content: '发版先跑全量测试' })] }], typeOrder: ['procedure'], typeLabels: { procedure: '可复用流程' } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />,
      createFakeGateway({ views: { library: view }, config: { ...config, customTypes: { procedure: { label: '发版手册' } } } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['发版手册1'])
  })

  it('英文界面下内置、退役类型都写英文名，不用视图里的中文名', () => {
    render(<PanelShell gateway={createFakeGateway({ views: { library: typed() } })} t={createTranslator(en)}><LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Preference1', 'Facts & lessons5', 'Person1'])
  })

  it('配置里没有、也不是内置类型（切模板前的旧类型）：用视图里的名字，再没有显示 id', () => {
    const view = library({ layers: [{ layer: app, items: [memory({ id: 'x1', type: 'term' }), memory({ id: 'x2', type: 'mystery' })] }], typeOrder: ['term', 'mystery'], typeLabels: { term: '术语' } })
    renderInShell(<LibraryTab grouping={byType()} nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { library: view } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['术语1', 'mystery1'])
  })
})
