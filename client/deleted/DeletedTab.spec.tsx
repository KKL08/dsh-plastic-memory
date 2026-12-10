// 「最近删除」tab：对假网关断言每行的清除时刻、裁决来源、恢复与彻底删除命令、空状态。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type DeletedView, type LibraryView, type MemoryCommandResult, type PendingView, RETENTION_MS } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createNavStore } from '../nav.ts'
import { memory, mockMemoryTextOverflow, NOW, renderInShell, levelCountsOf } from '../test-utils.tsx'
import { DeletedTab } from './DeletedTab.tsx'
import { FLASH_MS } from '../library/shared.tsx'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { PanelShell } from '../ui/PanelShell.tsx'

const DAY = 24 * 60 * 60 * 1000
const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const blog = { kind: 'workspace', workspacePath: '/w/blog' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }

const plain = { memory: memory({ id: 'd1', name: 'pnpm-only', content: '用 pnpm 不用 npm' }), deletedAt: NOW - 2 * DAY, purgeAt: NOW + 12 * DAY }
const ruledA = {
  memory: memory({ id: 'd2', content: '测试用 sqlite' }), deletedAt: NOW - 13.5 * DAY, purgeAt: NOW + 0.5 * DAY,
  cause: { decisionId: 'pd1', verdict: 'keep-left' as const, counterpartId: 'm9', snapshotId: 'snap1' },
}
const ruledB = { memory: memory({ id: 'd3', content: '缩进用 tab' }), deletedAt: NOW, purgeAt: NOW + 14 * DAY, cause: { decisionId: 'pd2', verdict: 'keep-right' as const, counterpartId: 'd1' } }
const ruledBaseline = { memory: memory({ id: 'd4', content: '分支直接推 main' }), deletedAt: NOW, purgeAt: NOW + 14 * DAY, cause: { decisionId: 'pd3', verdict: 'keep-right' as const, baselineRef: 'AGENTS.md#L12' } }
const otherProject = { memory: memory({ id: 'd5', content: '博客用 Astro', workspacePath: '/w/blog' }), deletedAt: NOW, purgeAt: NOW + 14 * DAY }

const deleted: DeletedView = { version: GUI_VIEW_VERSION, items: [ruledB, ruledBaseline, otherProject, plain, ruledA] }
/** 裁决的胜方 m9 还在全部记忆里。 */
const library: LibraryView = {
  version: GUI_VIEW_VERSION, memoryRoot: '/m', directoryIssues: [],
  layers: [{ layer: app, items: [memory({ id: 'm9', name: 'postgres-in-tests', content: '测试用真实 Postgres' })] }],
}
const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], levelCounts: levelCountsOf([]), typeLabels: { preference: '行为偏好' } }

function rowOf(text: string): HTMLElement {
  return screen.getByText(text).closest('li')!
}

describe('最近删除英文单复数', () => {
  it('还剩 1 天写 1 day，多天写 days；不到一天单独写', () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [
      { memory: memory({ id: 'e1', content: 'one day left' }), deletedAt: NOW - 13 * DAY, purgeAt: NOW + DAY },
      { memory: memory({ id: 'e2', content: 'many days left' }), deletedAt: NOW - 2 * DAY, purgeAt: NOW + 12 * DAY },
      { memory: memory({ id: 'e3', content: 'hours left' }), deletedAt: NOW - 14 * DAY, purgeAt: NOW + DAY / 2 },
    ] }
    render(<PanelShell gateway={createFakeGateway({ views: { deleted: view } })} t={createTranslator(en)}><DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    expect(within(rowOf('one day left')).getByText('1 day left')).toBeInTheDocument()
    expect(within(rowOf('many days left')).getByText('12 days left')).toBeInTheDocument()
    expect(within(rowOf('hours left')).getByText('Less than a day left')).toBeInTheDocument()
  })

  it('保留期配成 1 天：保留规则那行和空状态写 1 day；多天写 days', () => {
    const one = (items: DeletedView['items']): DeletedView => ({ version: GUI_VIEW_VERSION, items, retentionMs: DAY })
    const item = { memory: memory({ id: 'e1', content: 'just deleted' }), deletedAt: NOW, purgeAt: NOW + DAY }
    const shell = (view: DeletedView, scope: typeof app | { kind: 'global' }) =>
      render(<PanelShell gateway={createFakeGateway({ views: { deleted: view } })} t={createTranslator(en)}><DeletedTab nav={createNavStore()} scope={scope} session={session} now={NOW} /></PanelShell>)
    shell(one([item]), app)
    expect(screen.getByText('Deleted memories are kept for 1 day and can be restored in that time.')).toBeInTheDocument()
    cleanup()
    shell(one([]), { kind: 'global' })
    expect(screen.getByRole('status')).toHaveTextContent('Deleted memories stay here for 1 day and can be restored')
    cleanup()
    shell({ ...one([item]), retentionMs: 2 * DAY }, app)
    expect(screen.getByText('Deleted memories are kept for 2 days and can be restored in that time.')).toBeInTheDocument()
  })
})

describe('最近删除剩余天数', () => {
  it('按天向上取整：刚删除的写「还能恢复 14 天」（和保留 14 天对得上），剩 1.5 天写 2 天，不到 1 天单独写', () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [
      { memory: memory({ id: 'f1', content: 'just deleted' }), deletedAt: NOW - 60_000, purgeAt: NOW + 14 * DAY - 60_000 },
      { memory: memory({ id: 'f2', content: 'a day and a half' }), deletedAt: NOW - 12.5 * DAY, purgeAt: NOW + 1.5 * DAY },
      { memory: memory({ id: 'f3', content: 'hours' }), deletedAt: NOW - 13.9 * DAY, purgeAt: NOW + 0.1 * DAY },
    ] }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: view } }))
    expect(within(rowOf('just deleted')).getByText('还能恢复 14 天')).toBeInTheDocument()
    expect(within(rowOf('a day and a half')).getByText('还能恢复 2 天')).toBeInTheDocument()
    expect(within(rowOf('hours')).getByText('还能恢复不到 1 天')).toBeInTheDocument()
  })
})

describe('最近删除', () => {
  it('很长的记忆折叠、可「展开」；搜索时整段显示', () => {
    mockMemoryTextOverflow()
    try {
      renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted } }))
      expect(screen.getAllByRole('button', { name: '展开' })).toHaveLength(4)
      fireEvent.change(screen.getByRole('searchbox', { name: '搜索已删除的记忆' }), { target: { value: 'pnpm' } })
      expect(screen.queryByRole('button', { name: '展开' })).toBeNull()
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('只列范围里的；搜索框下一行写保留规则；每行写何时删，行尾依次是「还能恢复 N 天 · 彻底删除… · 恢复」', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted } }))
    expect(screen.getAllByRole('listitem')).toHaveLength(4)
    expect(screen.queryByText('博客用 Astro')).toBeNull()
    expect(screen.getByRole('searchbox', { name: '搜索已删除的记忆' })).toBeInTheDocument()
    expect(screen.getByText('删除的记忆保留 14 天，期间可以恢复。')).toBeInTheDocument()
    expect(rowOf('用 pnpm 不用 npm').querySelector('.pm-del-meta')).toHaveTextContent(/^已删除·10 月 15 日$/)
    const tail = rowOf('用 pnpm 不用 npm').querySelector('.pm-row-actions')!
    expect(tail).toHaveTextContent(/^还能恢复 12 天彻底删除…恢复$/)
    expect(rowOf('测试用 sqlite').querySelector('.pm-row-actions')).toHaveTextContent(/^还能恢复不到 1 天/)
    expect(within(rowOf('用 pnpm 不用 npm')).queryByText('恢复后这条冲突会回到「等你决定」')).toBeNull()
  })

  it('「全部记忆总览」按删除那天分「今天 / 近 7 天 / 更早」三段，都展开；卡片写范围名；搜索按内容筛', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={{ kind: 'all' }} session={session} now={NOW} />, createFakeGateway({ views: { deleted } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['今天3', '近 7 天1', '更早1'])
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    expect(rowOf('博客用 Astro').querySelector('.pm-mc-meta')).toHaveTextContent('blog')
    expect(rowOf('用 pnpm 不用 npm').querySelector('.pm-mc-meta')).toHaveTextContent('app')
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索已删除的记忆' }), { target: { value: 'astro' } })
    expect(screen.getAllByRole('listitem').map(li => li.querySelector('.pm-mc-text')?.textContent)).toEqual(['博客用 Astro'])
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['今天1'])
  })

  it('保留期配成 30 天：8 天前删的落在「更早」，标题不写天数（不说 7 天内彻底删除），行尾照旧写还能恢复 22 天；英文同样', () => {
    const thirty: DeletedView = {
      version: GUI_VIEW_VERSION, retentionMs: 30 * DAY,
      items: [{ memory: memory({ id: 'o1', content: '八天前删的' }), deletedAt: NOW - 8 * DAY, purgeAt: NOW + 22 * DAY }],
    }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: thirty } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['更早1'])
    expect(screen.queryByText(/7 天内/)).toBeNull()
    expect(rowOf('八天前删的').querySelector('.pm-row-actions')).toHaveTextContent(/^还能恢复 22 天/)
    cleanup()
    render(<PanelShell gateway={createFakeGateway({ views: { deleted: thirty } })} t={createTranslator(en)}><DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Earlier1'])
    expect(screen.queryByText(/within 7 days/)).toBeNull()
    expect(rowOf('八天前删的').querySelector('.pm-row-actions')).toHaveTextContent(/^22 days left/)
  })

  it('单个范围同样按删除那天分段，卡片不写范围；段里条数再多也不截断', () => {
    const many: DeletedView = { version: GUI_VIEW_VERSION, items: [1, 2, 3, 4, 5].map(n => ({ memory: memory({ id: `w${n}`, content: `删了 ${n} 天` }), deletedAt: NOW - n * DAY, purgeAt: NOW + (14 - n) * DAY })) }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: many } }))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['近 7 天5'])
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
    expect(rowOf('删了 1 天').querySelector('.pm-mc-meta')).not.toHaveTextContent(/本项目|app/)
  })

  it('点段标题收起、再展开；折叠状态记在记忆页给的那一份里，重挂还在', () => {
    const fold = new Map()
    const gateway = createFakeGateway({ views: { deleted } })
    const { unmount } = renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} fold={fold} now={NOW} />, gateway)
    const toggle = () => screen.getByRole('button', { name: /^今天\d/ })
    fireEvent.click(toggle())
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('缩进用 tab')).toBeNull()
    unmount()
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} fold={fold} now={NOW} />, gateway)
    expect(toggle()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle())
    expect(rowOf('缩进用 tab')).toBeInTheDocument()
  })

  it('直达的那一条在收起的段里：段展开、那一行高亮；高亮播完段照样展开着', () => {
    vi.useFakeTimers()
    Element.prototype.scrollIntoView = vi.fn()
    try {
      const fold = new Map([[`deleted|${app.workspacePath}|week`, { isOpen: false }]])
      renderInShell(<DeletedTab nav={createNavStore({ view: 'deleted', scope: app, memoryId: 'd1' })} scope={app} session={session} fold={fold} now={NOW} />, createFakeGateway({ views: { deleted } }))
      expect(rowOf('用 pnpm 不用 npm')).toHaveClass('pm-flash')
      act(() => { vi.advanceTimersByTime(FLASH_MS) })
      expect(rowOf('用 pnpm 不用 npm')).not.toHaveClass('pm-flash')
      expect(screen.getByRole('button', { name: /^近 7 天\d/ })).toHaveAttribute('aria-expanded', 'true')
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
      vi.useRealTimers()
    }
  })

  it('裁决删掉的标来源，写出胜方的名字（全部记忆或最近删除里找；次文字色的元信息行，不用 chip），元信息下一行提示恢复后冲突会回到待处理', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted, library } }))
    const a = rowOf('测试用 sqlite')
    expect(a.querySelector('.pm-del-meta')).toHaveTextContent(/^以「postgres-in-tests」为准时删除/)
    expect(a.querySelector('.pm-del-meta .pm-chip')).toBeNull()
    expect(within(a).getByText('恢复后这条冲突会回到「等你决定」')).toHaveClass('pm-del-hint')
    expect(rowOf('缩进用 tab').querySelector('.pm-del-meta')).toHaveTextContent(/^以「pnpm-only」为准时删除·刚刚/)
    expect(rowOf('分支直接推 main').querySelector('.pm-del-meta')).toHaveTextContent(/^以基线为准时删除/)
  })

  it('融合时并入删掉的：来源写并进了哪条，提示恢复只带回这一条、那条保持融合后的样子；恢复后只说已恢复', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: true, cmd: command.cmd, memoryIds: ['d3'], snapshotId: 'snap2' }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    expect(row.querySelector('.pm-del-meta')).toHaveTextContent(/^融合进「postgres-in-tests」时删除/)
    expect(row.querySelector('.pm-del-hint')).toHaveTextContent(/^恢复只带回这一条，「postgres-in-tests」保持融合后的样子。/)
    expect(within(row).queryByText('恢复后这条冲突会回到「等你决定」')).toBeNull()
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '恢复' })) })
    expect(await screen.findByText('已恢复。')).toBeInTheDocument()
  })

  it('融合时并入删掉的：离开处理视图、刷新后，这一行仍能「撤销本次融合」，发 undo 带这次融合的条目和改前快照，成功后说两条回到融合前', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: true, cmd: command.cmd, memoryIds: ['m9', 'd3'], snapshotId: 'snap2' }) })
    // 新挂载即刷新后的样子：入口只靠视图里的来源，不靠处理视图留在本地的结果卡
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    expect(row.querySelector('.pm-del-hint')).toHaveTextContent('恢复只带回这一条，「postgres-in-tests」保持融合后的样子。撤销本次融合会把两条都退回融合前。')
    const undo = within(row).getByRole('button', { name: '撤销本次融合' })
    expect(undo).toHaveClass('pm-btn--ghost')
    await act(async () => { fireEvent.click(undo) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'undo', decisionId: 'pd2', snapshotId: 'snap2' }])
    expect(screen.getByRole('status')).toHaveTextContent('已撤销融合，两条回到融合前，这条冲突回到了「等你决定」。')
  })

  it('撤销融合回 stale（保留的那条之后又被改过，或冲突已重新处理）：点名保留的那条，说这一条仍可单独恢复，恢复照旧可点', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: false, cmd: command.cmd, code: 'stale', detail: '记忆之后又被改过，未做任何改动' }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '撤销本次融合' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('没有成功：「postgres-in-tests」在融合之后又被改过，或这条冲突已经重新处理，没有撤销。这一条仍可单独恢复。')
    expect(within(row).getByRole('button', { name: '恢复' })).not.toHaveAttribute('aria-disabled')
  })

  it('撤销融合时保留的那条也在最近删除里：点名保留的那条，说先恢复它，不说之后又被改过', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: false, cmd: command.cmd, code: 'stale', detail: 'x', undoBlock: { memoryId: 'm9', reason: 'deleted' } }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '撤销本次融合' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('「postgres-in-tests」也在最近删除里，先恢复它才能撤销本次融合。')
    expect(screen.getByRole('alert')).not.toHaveTextContent('之后又被改过')
  })

  it('撤销融合时有文件读不出：照通用失败说出读不出的位置，不说保留的那条之后又被改过', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: false, cmd: command.cmd, code: 'stale', detail: 'x', undoBlock: { memoryId: 'm9', reason: 'unreadable', path: '/root/proj' } }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '撤销本次融合' })) })
    expect(screen.getByRole('alert')).toHaveTextContent('有记忆读不出（/root/proj），查不全哪些记忆把这条当作依据，没有撤销。把读不出的地方修好后再撤。')
    expect(screen.getByRole('alert')).not.toHaveTextContent('postgres-in-tests')
  })

  it('新的替换旧的时删掉的旧那条：来源写被哪条替换，提示恢复等于撤销整次新的替换旧的、这一对回到处理；不给「撤销本次融合」；恢复成功照这个说', async () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd3', verdict: 'as-versions', counterpartId: 'm9' } }] }
    const gateway = createFakeGateway({ views: { deleted: view, library }, respond: command => ({ ok: true, cmd: command.cmd, memoryIds: ['d3'], decisionId: 'pd3' }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('缩进用 tab')
    expect(row.querySelector('.pm-del-meta')).toHaveTextContent(/^被「postgres-in-tests」替换时删除/)
    expect(row.querySelector('.pm-del-hint')).toHaveTextContent(/^恢复等于撤销这次用新的替换旧的，这一对会回到「待处理」里。$/)
    expect(within(row).queryByRole('button', { name: '撤销本次融合' })).toBeNull()
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '恢复' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'restore', memoryId: 'd3', layer: app }])
    expect(screen.getByRole('status')).toHaveTextContent('已恢复，这次用新的替换旧的已撤销，这一对回到了「待处理」。')
  })

  it('体检关闭时：融合时并入删掉的那一行不给「撤销本次融合」，提示也不提撤销融合，照旧可以单独恢复', () => {
    const view: DeletedView = { version: GUI_VIEW_VERSION, items: [{ ...ruledB, cause: { decisionId: 'pd2', verdict: 'plan-applied', counterpartId: 'm9', snapshotId: 'snap2' } }] }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} isGovernanceEnabled={false} />, createFakeGateway({ views: { deleted: view, library } }))
    const row = rowOf('缩进用 tab')
    expect(row.querySelector('.pm-del-hint')).toHaveTextContent(/^恢复只带回这一条，「postgres-in-tests」保持融合后的样子。$/)
    expect(within(row).queryByRole('button', { name: '撤销本次融合' })).toBeNull()
    expect(within(row).getByRole('button', { name: '恢复' })).toBeInTheDocument()
  })

  it('删一方的裁决删掉的：恢复就等于撤销那次裁决，不另给「撤销本次融合」', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted, library } }))
    expect(screen.queryByRole('button', { name: '撤销本次融合' })).toBeNull()
  })

  it('胜方哪里都找不到时写它的 id；没记对方是谁（旧条目）时按裁决写 A / B', () => {
    const view: DeletedView = {
      version: GUI_VIEW_VERSION,
      items: [
        { ...ruledA, cause: { decisionId: 'pd1', verdict: 'keep-left', counterpartId: 'mem_gone' } },
        { ...ruledB, cause: { decisionId: 'pd2', verdict: 'keep-right' } },
      ],
    }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: view, library } }))
    expect(rowOf('测试用 sqlite').querySelector('.pm-del-meta')).toHaveTextContent(/^以「mem_gone」为准时删除/)
    expect(rowOf('缩进用 tab').querySelector('.pm-del-meta')).toHaveTextContent(/^以 B 为准时删除/)
  })

  it('类型写显示名（待处理视图的 typeLabels），不写类型 id', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted, pending } }))
    expect(rowOf('用 pnpm 不用 npm').querySelector('.pm-mc-meta')).toHaveTextContent(/^行为偏好/)
  })

  it('待处理视图还没到时，类型显示名取最近删除视图自带的 typeLabels', () => {
    const view = { ...deleted, typeLabels: { preference: '行为偏好' } }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: view, pending: { status: 'loading' } } }))
    expect(rowOf('用 pnpm 不用 npm').querySelector('.pm-mc-meta')).toHaveTextContent(/^行为偏好/)
  })

  it('恢复发 /memory restore；被裁决删掉的恢复后提示冲突回到「等你决定」', async () => {
    const gateway = createFakeGateway({
      views: { deleted },
      respond: command => ({ ok: true, cmd: command.cmd, memoryIds: ['d2'], decisionId: 'pd1' }),
    })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => { fireEvent.click(within(rowOf('测试用 sqlite')).getByRole('button', { name: '恢复' })) })
    expect(gateway.executed).toEqual([{ sessionId: 's1', command: { cmd: 'restore', memoryId: 'd2', layer: app } }])
    expect(screen.getByRole('status')).toHaveTextContent('已恢复，这条冲突回到了「等你决定」。')
  })

  it('恢复时这条正在别处处理（claimed）：提示已在别处处理，不显示失败，这一行照旧可用', async () => {
    const gateway = createFakeGateway({
      views: { deleted },
      respond: command => ({ ok: false, cmd: command.cmd, code: 'claimed', detail: '待决项 pd1 正在被另一次操作处理，未做任何改动' }),
    })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const row = rowOf('测试用 sqlite')
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '恢复' })) })
    expect(screen.getByRole('status')).toHaveTextContent('这次操作没有生效：这一条正在别处处理，或者刚在别处处理完。')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/没有成功|正在被另一次操作处理/)).toBeNull()
    expect(within(row).getByRole('button', { name: '恢复' })).not.toHaveAttribute('aria-disabled')
  })

  it('恢复失败时这一行已经不在了（别处彻底删掉）：失败提示挪到列表上方，不跟着那一行消失', async () => {
    let release: ((result: MemoryCommandResult) => void) | undefined
    const gateway = createFakeGateway({ views: { deleted }, respond: () => new Promise((resolve) => { release = resolve }) })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => { fireEvent.click(within(rowOf('用 pnpm 不用 npm')).getByRole('button', { name: '恢复' })) })
    act(() => { gateway.setView('deleted', { ...deleted, items: deleted.items.filter(item => item.memory.id !== 'd1') }) })
    await act(async () => { release!({ ok: false, cmd: 'restore', code: 'not-found', detail: '记忆 d1 不存在' }) })
    expect(screen.queryByText('用 pnpm 不用 npm')).toBeNull()
    expect(screen.getByRole('alert')).toHaveTextContent('没有成功：这条记忆已经不在了，可能在别处删掉了。列表已更新。')
  })

  it('恢复别的项目里的：服务端拒后在行里确认，「取消」不重发，「继续处理」带 allowCrossWorkspace 重发；普通恢复只说已恢复', async () => {
    const gateway = createFakeGateway({
      views: { deleted },
      respond: command => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
        ? { ok: true, cmd: command.cmd, memoryIds: ['d5'] }
        : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'd5', workspacePath: '/w/blog' }] },
    })
    renderInShell(<DeletedTab nav={createNavStore()} scope={{ kind: 'workspace', workspacePath: '/w/blog' }} session={session} now={NOW} />, gateway)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '恢复' })) })
    expect(screen.getByText('这条记忆属于 blog 项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(screen.queryByText(/属于 blog 项目/)).toBeNull()
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'restore', memoryId: 'd5', layer: blog }])

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '恢复' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([
      { cmd: 'restore', memoryId: 'd5', layer: blog },
      { cmd: 'restore', memoryId: 'd5', layer: blog },
      { cmd: 'restore', memoryId: 'd5', layer: blog, allowCrossWorkspace: true },
    ])
    expect(screen.getByRole('status')).toHaveTextContent('已恢复。')
  })

  it('恢复的是作用域里最后一条：空状态出来后结果提示还在，焦点落在提示上', async () => {
    const gateway = createFakeGateway({
      views: { deleted: { version: GUI_VIEW_VERSION, items: [otherProject] } },
      respond: command => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
        ? { ok: true, cmd: command.cmd, memoryIds: ['d5'], decisionId: 'pd9' }
        : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'd5', workspacePath: '/w/blog' }] },
    })
    renderInShell(<DeletedTab nav={createNavStore()} scope={blog} session={session} now={NOW} />, gateway)
    const restore = screen.getByRole('button', { name: '恢复' })
    restore.focus()
    await act(async () => { fireEvent.click(restore) })
    const confirm = screen.getByRole('button', { name: '继续处理' })
    confirm.focus()
    await act(async () => { fireEvent.click(confirm) })
    act(() => { gateway.setView('deleted', { version: GUI_VIEW_VERSION, items: [] }) })
    expect(screen.getByText('最近没有删除过记忆')).toBeInTheDocument()
    const notice = screen.getByText('已恢复，这条冲突回到了「等你决定」。')
    await waitFor(() => { expect(notice).toHaveFocus() })
  })

  it('不用确认的恢复：这一行没了焦点落到下一行的「恢复」；恢复的是最后一条时落到提示上', async () => {
    const two: DeletedView = { version: GUI_VIEW_VERSION, items: [plain, ruledA] }
    const gateway = createFakeGateway({ views: { deleted: two } })
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    const restore = within(rowOf('用 pnpm 不用 npm')).getByRole('button', { name: '恢复' })
    restore.focus()
    await act(async () => { fireEvent.click(restore) })
    act(() => { gateway.setView('deleted', { version: GUI_VIEW_VERSION, items: [ruledA] }) })
    const next = within(rowOf('测试用 sqlite')).getByRole('button', { name: '恢复' })
    await waitFor(() => { expect(next).toHaveFocus() })

    await act(async () => { fireEvent.click(next) })
    act(() => { gateway.setView('deleted', { version: GUI_VIEW_VERSION, items: [] }) })
    await waitFor(() => { expect(screen.getByText('已恢复。')).toHaveFocus() })
  })

  describe('彻底删除', () => {
    const confirmText = '现在就彻底删除这条记忆？删除后不能恢复，以前快照里的副本也一起抹掉。'

    const renderDeleted = () => {
      const gateway = createFakeGateway({ views: { deleted } })
      renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      return { gateway, row: rowOf('用 pnpm 不用 npm') }
    }

    it('「彻底删除…」是 ghost 按钮、在「恢复」左边', () => {
      const { row } = renderDeleted()
      const buttons = within(row.querySelector('.pm-del-actions') as HTMLElement).getAllByRole('button')
      expect(buttons.map(b => b.textContent)).toEqual(['彻底删除…', '恢复'])
      // 「彻底删除…」是无边框、次文字色的 ghost 按钮，和「恢复」区分开
      expect(buttons[0]).toHaveClass('pm-btn--ghost')
      expect(buttons[1]).not.toHaveClass('pm-btn--ghost')
    })

    it('点了只在这一行展开确认、不开对话框，两个按钮都暂不可用，悬停提示「等你先确认」', () => {
      const { row } = renderDeleted()
      fireEvent.click(within(row).getByRole('button', { name: '彻底删除…' }))
      expect(within(row).getByText(confirmText)).toBeInTheDocument()
      expect(screen.getAllByText(confirmText)).toHaveLength(1)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(within(row).getByRole('button', { name: '恢复' })).toHaveAttribute('aria-disabled', 'true')
      expect(within(row).getByRole('button', { name: '彻底删除…' })).toHaveAttribute('aria-disabled', 'true')
      expect(within(row).getByRole('button', { name: '恢复' })).toHaveAttribute('title', '等你先确认')
    })

    it('点了「彻底删除…」不发命令', () => {
      const { gateway, row } = renderDeleted()
      fireEvent.click(within(row).getByRole('button', { name: '彻底删除…' }))
      expect(gateway.executed).toEqual([])
    })

    it('取消后确认收起、按钮复原，不发命令也没有结果提示', () => {
      const { gateway, row } = renderDeleted()
      fireEvent.click(within(row).getByRole('button', { name: '彻底删除…' }))
      fireEvent.click(within(row).getByRole('button', { name: '取消' }))
      expect(screen.queryByText(confirmText)).toBeNull()
      expect(within(row).getByRole('button', { name: '恢复' })).not.toHaveAttribute('aria-disabled')
      expect(gateway.executed).toEqual([])
      expect(screen.queryByRole('status')).toBeNull()
    })

    it('确认后发 /memory hard-delete（带这一份的层），提示已彻底删除', async () => {
      const gateway = createFakeGateway({ views: { deleted }, respond: command => ({ ok: true, cmd: command.cmd, memoryIds: ['d2'] }) })
      renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      const row = rowOf('测试用 sqlite')
      fireEvent.click(within(row).getByRole('button', { name: '彻底删除…' }))
      await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '彻底删除' })) })
      expect(gateway.executed).toEqual([{ sessionId: 's1', command: { cmd: 'hard-delete', memoryId: 'd2', layer: app } }])
      expect(screen.queryByText(confirmText)).toBeNull()
      expect(screen.getByRole('status')).toHaveTextContent('已彻底删除。')
      expect(screen.queryByText('去最近删除 ›')).toBeNull()
    })

    it('失败写原因，这一行和「恢复」照旧可用', async () => {
      const gateway = createFakeGateway({ views: { deleted }, respond: command => ({ ok: false, cmd: command.cmd, code: 'failed', detail: '不存在或已处理：d1' }) })
      renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
      const row = rowOf('用 pnpm 不用 npm')
      fireEvent.click(within(row).getByRole('button', { name: '彻底删除…' }))
      await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '彻底删除' })) })
      expect(within(row).getByRole('alert')).toHaveTextContent('没有成功：不存在或已处理：d1')
      expect(within(row).getByRole('button', { name: '恢复' })).not.toHaveAttribute('aria-disabled')
      expect(within(row).getByRole('button', { name: '彻底删除…' })).not.toHaveAttribute('aria-disabled')
    })

    it('别的项目里的：服务端拒后在行里确认，「继续处理」带 allowCrossWorkspace 重发', async () => {
      const gateway = createFakeGateway({
        views: { deleted },
        respond: command => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
          ? { ok: true, cmd: command.cmd, memoryIds: ['d5'] }
          : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'd5', workspacePath: '/w/blog' }] },
      })
      renderInShell(<DeletedTab nav={createNavStore()} scope={blog} session={session} now={NOW} />, gateway)
      fireEvent.click(screen.getByRole('button', { name: '彻底删除…' }))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '彻底删除' })) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
      expect(gateway.executed.map(e => e.command)).toEqual([
        { cmd: 'hard-delete', memoryId: 'd5', layer: blog },
        { cmd: 'hard-delete', memoryId: 'd5', layer: blog, allowCrossWorkspace: true },
      ])
      expect(screen.getByRole('status')).toHaveTextContent('已彻底删除。')
    })
  })

  it('空状态写保留规则和密钥例外，上面不再重复保留规则那行', () => {
    renderInShell(<DeletedTab nav={createNavStore()} scope={{ kind: 'global' }} session={session} now={NOW} />, createFakeGateway({ views: { deleted } }))
    const empty = screen.getByRole('status')
    expect(empty).toHaveClass('pm-empty--daily')
    expect(screen.queryByText('删除的记忆保留 14 天，期间可以恢复。')).toBeNull()
    expect(empty).toHaveTextContent('最近没有删除过记忆')
    expect(empty).toHaveTextContent('保留 14 天')
    expect(empty).toHaveTextContent('含密钥的记忆删除时直接抹掉，不进这里。')
  })

  it('保留天数取视图里配置的保留期：配了 30 天，保留规则那行和空状态都写 30 天', () => {
    const thirty = { ...deleted, retentionMs: 30 * 86_400_000 }
    renderInShell(<DeletedTab nav={createNavStore()} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted: thirty } }))
    expect(screen.getByText('删除的记忆保留 30 天，期间可以恢复。')).toBeInTheDocument()
    cleanup()
    renderInShell(<DeletedTab nav={createNavStore()} scope={{ kind: 'global' }} session={session} now={NOW} />, createFakeGateway({ views: { deleted: thirty } }))
    expect(screen.getByRole('status')).toHaveTextContent('删除的记忆在这里保留 30 天')
  })

  describe('带 memoryId 打开', () => {
    const scrollIntoView = vi.fn()
    beforeEach(() => { scrollIntoView.mockClear(); Element.prototype.scrollIntoView = scrollIntoView })
    afterEach(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })

    it('目标行滚入视野并高亮一次', () => {
      renderInShell(<DeletedTab nav={createNavStore({ view: 'deleted', memoryId: 'd1' })} scope={app} session={session} now={NOW} />, createFakeGateway({ views: { deleted } }))
      expect(rowOf('用 pnpm 不用 npm')).toHaveClass('pm-flash')
      expect(screen.getAllByRole('listitem').filter(li => li.classList.contains('pm-flash'))).toHaveLength(1)
      expect(scrollIntoView).toHaveBeenCalledTimes(1)
    })
  })
})
