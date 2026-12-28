import { describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type MemoryCommand, type MemoryCommandResult, type SwitchTarget, type UnlinkedProject } from '../src/gui/contract.ts'
import { createFakeGateway } from './gateway.fake.ts'
import { MemoryPage } from './MemoryPage.tsx'
import { openMemoryPage } from './hosts/dsh/nav.ts'
import { ALL_SCOPE, createNavStore, type PageScope } from './nav.ts'
import { deferred, memory, renderInShell } from './test-utils.tsx'
import { libraryView } from './test-views.ts'

// 没有工作区在用的项目页：标题行右侧的「关联到工作区」和它的弹框。

const OLD: PageScope = { kind: 'workspace', workspacePath: '/w/old' }
const APP: PageScope = { kind: 'workspace', workspacePath: '/w/app' }

const same: SwitchTarget = { workspaceId: 'ws-same', title: '重构', folder: '/home/someone/work/old', projectKey: '/home/someone/work/old#0c1d2e3f', memoryCount: 3, isSameFolder: true, hasUsed: false, isShared: false }
const empty: SwitchTarget = { workspaceId: 'ws-empty', title: '新项目', folder: '/data/new', projectKey: '/data/new', memoryCount: 0, isSameFolder: false, hasUsed: false, isShared: false }
const used: SwitchTarget = { workspaceId: 'ws-used', title: '搬走的', folder: '/data/moved', projectKey: '/data/moved', memoryCount: 2, isSameFolder: false, hasUsed: true, isShared: false }

const layers = [
  { layer: OLD, items: [memory({ id: 'o1', workspacePath: '/w/old' })] },
  { layer: APP, items: [memory({ id: 'a1' })] },
]

/** 打开一个范围的待处理页，清单里只有 /w/old 没人在用；reply 是「关联」的回复。 */
async function open(workspaces: SwitchTarget[], scope: PageScope = OLD, reply?: () => MemoryCommandResult | Promise<MemoryCommandResult>) {
  let unlinkedProjects: UnlinkedProject[] = [{ projectKey: '/w/old', memoryCount: 1, workspaces }]
  const respond = (c: MemoryCommand) => (c.cmd === 'list-unlinked-projects' ? { ok: true as const, cmd: c.cmd, unlinkedProjects }
    : c.cmd === 'switch-project' && reply !== undefined ? reply() : { ok: true as const, cmd: c.cmd })
  const gateway = createFakeGateway({ views: { library: libraryView({ layers, generatedAt: 1 }) }, respond })
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'todo', scope })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  await act(async () => {})
  return {
    gateway, nav,
    sent: (cmd: MemoryCommand['cmd']) => gateway.executed.map(e => e.command).filter(c => c.cmd === cmd),
    /** 服务端重写了视图，那份记忆已经有工作区在用。 */
    linked: async () => {
      unlinkedProjects = []
      await act(async () => { gateway.setView('library', libraryView({ layers, generatedAt: 2 })) })
    },
  }
}

const entry = () => screen.queryByRole('button', { name: '关联到工作区' })
const dialog = () => within(screen.getByRole('dialog', { name: '关联到哪个工作区？' }))
const openDialog = () => { entry()!.focus(); fireEvent.click(entry()!) }
const rows = () => dialog().getAllByRole('radio').map(r => [...r.closest('label')!.querySelectorAll('.pm-pick-name, .pm-chip, .pm-pick-count, .pm-pick-line')].map(el => el.textContent))
const confirm = () => dialog().getByRole('button', { name: '关联' })
const MOVES = '它现在用的 3 条会移到「未关联」。'

describe('关联到工作区：按钮', () => {
  it('没有工作区在用的项目：按钮在标题行，跟在记忆条数后面', async () => {
    await open([same])
    const head = entry()!.closest('.pm-head') as HTMLElement
    expect(within(head).getByText('1 条记忆').compareDocumentPosition(entry()!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('有工作区在用的项目、总览、全局记忆：没有按钮；总览和全局记忆不为它查清单', async () => {
    const { nav, sent } = await open([same], ALL_SCOPE)
    expect(entry()).toBeNull()
    act(() => { nav.update({ scope: { kind: 'global' } }) })
    expect(entry()).toBeNull()
    expect(sent('list-unlinked-projects')).toEqual([])
    await act(async () => { nav.update({ scope: APP }) })
    expect(entry()).toBeNull()
    await act(async () => { nav.update({ scope: OLD }) })
    expect(entry()).not.toBeNull()
    expect(sent('list-unlinked-projects')).toHaveLength(1)
  })
})

describe('关联到工作区：弹框', () => {
  it('每行写工作区标题、文件夹和条数；同一个文件夹的带胶囊、已经选上', async () => {
    await open([same, empty])
    openDialog()
    expect(rows()).toEqual([
      ['重构', '同一个文件夹', '3 条记忆', '~/work/old'],
      ['新项目', '还没有记忆', '/data/new'],
    ])
    expect(dialog().getAllByRole('radio').map(r => (r as HTMLInputElement).checked)).toEqual([true, false])
    expect(dialog().getAllByRole('button').map(b => b.textContent)).toEqual(['', '取消', '关联'])
  })

  it('和别的项目同名的工作区：标题后面写上级目录；它和别的工作区共用一份记忆时那是文件夹的，不写', async () => {
    const { gateway } = await open([same, { ...empty, isShared: true }])
    const named = (projectKey: string, name: string, hint: string) => ({ projectKey, name, hint, folder: projectKey })
    act(() => { gateway.setView('projects', { version: GUI_VIEW_VERSION, projects: [named(same.projectKey, '重构', 'work'), named(empty.projectKey, 'new', 'data')] }) })
    openDialog()
    expect(rows().map(([name]) => name)).toEqual(['重构 work', '新项目'])
  })

  it('选中的工作区现在有记忆：按钮左边写它们会移到「未关联」；换选还没有记忆的就不写', async () => {
    await open([same, empty])
    openDialog()
    expect(dialog().getByText(MOVES).compareDocumentPosition(dialog().getByRole('button', { name: '取消' }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    fireEvent.click(dialog().getAllByRole('radio')[1]!)
    expect(screen.queryByText(/会移到「未关联」/)).toBeNull()
  })

  it('选中的工作区和别的工作区共用一份记忆：不写会移到「未关联」', async () => {
    await open([{ ...same, isShared: true }])
    openDialog()
    expect(screen.queryByText(/会移到「未关联」/)).toBeNull()
  })

  it('以前用过这份、不在同一个文件夹的标「以前用过」；同一个文件夹又用过的只标「同一个文件夹」，选上的是它', async () => {
    await open([used, { ...same, hasUsed: true }, empty])
    openDialog()
    expect(rows()).toEqual([
      ['搬走的', '以前用过', '2 条记忆', '/data/moved'],
      ['重构', '同一个文件夹', '3 条记忆', '~/work/old'],
      ['新项目', '还没有记忆', '/data/new'],
    ])
    expect(dialog().getAllByRole('radio').map(r => (r as HTMLInputElement).checked)).toEqual([false, true, false])
  })

  it('没有同一个文件夹的、有以前用过的：选上第一个用过的，直接能关联', async () => {
    const { sent } = await open([empty, used, { ...used, workspaceId: 'ws-used-2' }])
    openDialog()
    expect(dialog().getAllByRole('radio').map(r => (r as HTMLInputElement).checked)).toEqual([false, true, false])
    await act(async () => { fireEvent.click(confirm()) })
    expect(sent('switch-project')).toEqual([{ cmd: 'switch-project', workspaceId: 'ws-used', projectKey: '/w/old' }])
  })

  it('同一个文件夹的、以前用过的都没有：不预选，「关联」不可点、写明先选一个；选了就能关联', async () => {
    const { sent } = await open([empty])
    openDialog()
    expect(dialog().getByRole('radio')).not.toBeChecked()
    expect(confirm()).toHaveAttribute('aria-disabled', 'true')
    expect(confirm()).toHaveAttribute('title', '先选一个工作区')
    fireEvent.click(dialog().getByRole('radio'))
    await act(async () => { fireEvent.click(confirm()) })
    expect(sent('switch-project')).toEqual([{ cmd: 'switch-project', workspaceId: 'ws-empty', projectKey: '/w/old' }])
  })

  it('一个能关联的都没有：只写一句，只有「取消」', async () => {
    const { sent } = await open([])
    openDialog()
    expect(dialog().getByText('没有可以关联的工作区。')).toBeInTheDocument()
    expect(dialog().queryByRole('button', { name: '关联' })).toBeNull()
    fireEvent.click(dialog().getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(entry()).toHaveFocus()
    expect(sent('switch-project')).toEqual([])
  })

  it('点「关联」直接做：弹框收起，做完之前按钮不可再点；视图重写后按钮消失，焦点留在记忆页里', async () => {
    const reply = deferred()
    const { sent, linked } = await open([same], OLD, () => reply.promise)
    openDialog()
    await act(async () => { fireEvent.click(confirm()) })
    expect(sent('switch-project')).toEqual([{ cmd: 'switch-project', workspaceId: 'ws-same', projectKey: '/w/old' }])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(entry()).toHaveAttribute('title', '正在处理…')
    expect(entry()).toHaveFocus()
    await act(async () => { reply.resolve({ ok: true, cmd: 'switch-project' }) })
    await linked()
    expect(entry()).toBeNull()
    expect(document.activeElement!.closest('.pm-main')).not.toBeNull()
  })

  it('刚被别的工作区用上：标题行写没有切换，按钮还能再点', async () => {
    await open([same], OLD, () => ({ ok: false, cmd: 'switch-project', code: 'stale', detail: '这份记忆或这个工作区刚变过，没有切换' }))
    openDialog()
    await act(async () => { fireEvent.click(confirm()) })
    expect(within(document.querySelector('.pm-head') as HTMLElement).getByRole('alert')).toHaveTextContent('没有成功：这份记忆或这个工作区刚变过，没有切换')
    expect(entry()).not.toHaveAttribute('aria-disabled')
  })
})
