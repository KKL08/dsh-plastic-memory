// 记忆详情里的主题节点和主题内的关系图：主题画成一个节点，点了切到按主题分组、进主题内的关系图；返回列表定位到这一条。
// 对假网关断言画出什么、发了哪些命令。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import type {
  LibraryView, LinkEdge, MemoryCommand, MemoryCommandResult, MemoryDetail, PendingView, TopicGraph, TopicGroups,
} from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { createNavStore } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { libraryView, pendingView } from '../test-views.ts'
import { PanelShell } from '../ui/PanelShell.tsx'
import type { GroupingMemory } from './groups.tsx'
import { LibraryTab } from './LibraryTab.tsx'

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const names = ['发版走 release 分支', '发版前跑 typecheck', '打 tag 用 v 前缀', '发版后通知群里', '回滚步骤', '版本号规则', '变更日志', '灰度发布']
const cards = names.map((content, i) => memory({ id: `r${i + 1}`, name: `发版${i + 1}`, content, digest: `d${i + 1}` }))

function library(): LibraryView {
  return libraryView({ layers: [{ layer: app, items: cards }] })
}
const noPending: PendingView = pendingView()

const TOPIC = { status: 'member', fileName: 'release.md', name: '发版', count: 8 } as const
const detail = (id: string, patch: Partial<MemoryDetail> = {}): MemoryDetail => ({
  memory: cards.find(c => c.id === id)!, status: 'active',
  history: { versions: [], isComplete: true },
  links: { edges: [], isComplete: true },
  topic: TOPIC,
  ...patch,
})
const edge = (kind: LinkEdge['kind'], direction: LinkEdge['direction'], id: string): LinkEdge => ({ kind, direction, node: { id, scope: app, state: 'active', name: `发版${id.slice(1)}` } })

/** 主题内：r1 依据 r2，r3 和 r1 相关；其余 5 条还没连上。 */
const graph = (patch: Partial<TopicGraph> = {}): TopicGraph => ({
  name: '发版', about: '发版的步骤和约定。',
  members: cards.map(c => ({ id: c.id, name: c.name })),
  edges: [{ from: 'r1', to: 'r2', kind: 'premise' }, { from: 'r3', to: 'r1', kind: 'related' }],
  isComplete: true,
  ...patch,
})
const groups: TopicGroups = {
  status: 'ready', isComplete: true, organizedAt: null,
  groups: [
    { fileName: 'release.md', name: '发版', about: '发版的步骤和约定。', aliases: [], isUnsorted: false, members: cards.map(c => ({ id: c.id })) },
    { fileName: '_unsorted.md', name: '未整理', about: '', aliases: [], isUnsorted: true, members: [] },
  ],
}

type Respond = (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>
function respondWith(opts: { detailOf?: (id: string) => MemoryDetail; graph?: MemoryCommandResult } = {}): Respond {
  return (c) => {
    if (c.cmd === 'memory-detail') return { ok: true, cmd: c.cmd, detail: (opts.detailOf ?? (id => detail(id)))(c.memoryId) }
    if (c.cmd === 'topic-graph') return opts.graph ?? { ok: true, cmd: c.cmd, topicGraph: graph() }
    if (c.cmd === 'topic-groups') return { ok: true, cmd: c.cmd, topics: groups }
    return { ok: true, cmd: c.cmd }
  }
}

async function setup(respond: Respond = respondWith(), grouping: GroupingMemory = { current: 'type' }) {
  const gateway = createFakeGateway({ session, views: { library: library(), pending: noPending }, respond })
  const rendered = renderInShell(<LibraryTab nav={createNavStore({ view: 'library', scope: app })} scope={app} session={session} now={NOW} grouping={grouping} />, gateway)
  await act(async () => {})
  return rendered
}

async function openDetail(content = '发版走 release 分支') {
  const row = screen.getByText(content).closest('li')!
  await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '详情' })) })
}

const topicNode = () => screen.getByRole('button', { name: /^发版 · 8 条/ })

describe('关联图里的主题节点', () => {
  it('在主题里：画一个「主题名 · N 条 ›」的节点，虚线连到中心', async () => {
    await setup()
    await openDetail()
    expect(topicNode()).toHaveAccessibleName('发版 · 8 条，主题')
    expect(topicNode()).toHaveTextContent('发版 · 8 条 ›')
    expect(document.querySelectorAll('.pm-graph-edge--topic')).toHaveLength(1)
  })

  it('记下的关系少：图下一句说明引导去看主题；关系够多时不说', async () => {
    const { unmount } = await setup()
    await openDetail()
    expect(screen.getByText('记下的关系还不多，可以点主题，看同主题的其他记忆。')).toBeInTheDocument()
    expect(screen.queryByText('还没有记下和其他记忆的依据、相关或取代。')).toBeNull()
    unmount()
    await setup(respondWith({ detailOf: id => detail(id, { links: { edges: [edge('premise', 'out', 'r2'), edge('related', 'in', 'r3')], isComplete: true } }) }))
    await openDetail()
    expect(screen.queryByText('记下的关系还不多，可以点主题，看同主题的其他记忆。')).toBeNull()
  })

  it('在「未整理」里：不画主题节点；主题索引读不到：写明没有画主题', async () => {
    const { unmount } = await setup(respondWith({ detailOf: id => detail(id, { topic: undefined }) }))
    await openDetail()
    expect(screen.queryByRole('button', { name: /条，主题$/ })).toBeNull()
    expect(screen.getByText('还没有记下和其他记忆的依据、相关或取代。')).toBeInTheDocument()
    unmount()
    await setup(respondWith({ detailOf: id => detail(id, { topic: { status: 'unreadable' } }) }))
    await openDetail()
    expect(screen.getByText('主题索引这次读不到，图里没有画主题。')).toBeInTheDocument()
  })
})

describe('主题内的关系图', () => {
  it('点主题节点：发 topic-graph，换成主题内的关系图；分组方式记成按主题', async () => {
    const grouping: GroupingMemory = { current: 'type' }
    const { gateway } = await setup(respondWith(), grouping)
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'topic-graph', layer: app, topic: 'release.md' })
    expect(grouping.current).toBe('topic')
    expect(screen.getByRole('heading', { name: '发版' })).toBeInTheDocument()
    expect(screen.getByText('发版的步骤和约定。')).toBeInTheDocument()
    const drawn = within(screen.getByRole('group', { name: '这个主题里记忆之间的关系图' }))
    // 每个节点写出它和主题里其他记忆的关系（同关联图的说法），读屏和图上第二行都是这些
    expect(drawn.getAllByRole('button').map(b => b.getAttribute('aria-label'))).toEqual([
      '发版1，从这条进来，依据：发版2，关联到这条：发版3',
      '发版2，依据这条：发版1',
      '发版3，相关：发版1',
    ])
    expect(document.querySelector('.pm-topic-graph .pm-graph-node .pm-graph-meta')).toHaveTextContent('从这条进来 · 依据：发版2 · 关联到这条：发版3')
    expect(document.querySelectorAll('.pm-topic-graph .pm-graph-edge')).toHaveLength(2)
  })

  it('还没连上的超过 5 条：只露 5 条，其余收在「展开其余 N 条」里，默认收起', async () => {
    await setup()
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    const unlinked = screen.getByRole('region', { name: '还没连上的 5 条' })
    expect(within(unlinked).getByText('它们和这个主题里的其他记忆之间还没记下依据或相关，保存时、记忆梦境整理时会补上。')).toBeInTheDocument()
    expect(within(unlinked).getAllByRole('listitem').map(li => li.textContent)).toEqual(['发版4', '发版5', '发版6', '发版7', '发版8'])
    expect(within(unlinked).queryByRole('button', { name: /展开其余/ })).toBeNull()
  })

  it('还没连上的 7 条：露 5 条，「展开其余 2 条」展开', async () => {
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: graph({ edges: [{ from: 'r1', to: 'r2', kind: 'premise' }] }) } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    const unlinked = screen.getByRole('region', { name: '还没连上的 6 条' })
    expect(within(unlinked).getAllByRole('listitem')).toHaveLength(5)
    fireEvent.click(within(unlinked).getByRole('button', { name: '展开其余 1 条' }))
    expect(within(unlinked).getAllByRole('listitem')).toHaveLength(6)
  })

  it('有成员读不出（isComplete 为假）：「还没连上的」标可能不全', async () => {
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: graph({ isComplete: false }) } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    expect(screen.getByRole('region', { name: /^还没连上的 5 条/ })).toHaveTextContent('可能不全')
  })

  it('有成员读不出、读到的都连上了：图上面写关系可能不全', async () => {
    const linked = graph({ members: cards.slice(0, 3).map(c => ({ id: c.id, name: c.name })), isComplete: false })
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: linked } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    expect(screen.queryByRole('region', { name: /^还没连上的/ })).toBeNull()
    expect(screen.getByText('有的成员读不出来，这个主题里的关系可能不全。')).toBeInTheDocument()
  })

  it('成员全都读不出：如实说，不说还没有记下关系', async () => {
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: graph({ members: [], edges: [], isComplete: false }) } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    expect(screen.getByText('这个主题里的记忆这次都读不出来。')).toBeInTheDocument()
    expect(screen.queryByText('这个主题里的记忆之间还没有记下依据或相关。')).toBeNull()
  })

  it('「展开其余」后焦点落在新露出的第一条', async () => {
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: graph({ edges: [{ from: 'r1', to: 'r2', kind: 'premise' }] }) } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    fireEvent.click(within(screen.getByRole('region', { name: '还没连上的 6 条' })).getByRole('button', { name: '展开其余 1 条' }))
    expect(screen.getByRole('button', { name: '发版8' })).toHaveFocus()
  })

  it('连线跨度很大时左侧弧线区封顶，节点不出图的宽度', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ id: `t${i}`, name: `成员${i}` }))
    // 40 条连成一串，首尾再连一条：最大跨度 39 行
    const chain = many.slice(1).map((m, i) => ({ from: many[i]!.id, to: m.id, kind: 'premise' as const }))
    const wide = graph({ members: many, edges: [...chain, { from: 't0', to: 't39', kind: 'related' }] })
    await setup(respondWith({ graph: { ok: true, cmd: 'topic-graph', topicGraph: wide } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    const svg = document.querySelector<SVGSVGElement>('.pm-topic-graph .pm-graph svg')!
    const width = Number(svg.getAttribute('width'))
    for (const node of document.querySelectorAll('.pm-topic-graph .pm-graph-node')) {
      const x = Number(/translate\(([\d.]+)/.exec(node.getAttribute('transform')!)![1])
      const w = Number(node.querySelector('rect')!.getAttribute('width'))
      expect(x + w).toBeLessThanOrEqual(width)
      expect(w).toBeGreaterThanOrEqual(width / 2)
    }
  })

  it('点图里或还没连上的一条：打开它的详情', async () => {
    const { gateway } = await setup()
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发版2，/ })) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'r2', layer: app })
    await act(async () => { fireEvent.click(topicNode()) })
    await act(async () => { fireEvent.click(within(screen.getByRole('region', { name: '还没连上的 5 条' })).getByRole('button', { name: '发版6' })) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'r6', layer: app })
  })

  it('「返回列表」：列表按主题分组，这一条所在的组展开，这一条高亮', async () => {
    const { gateway } = await setup(respondWith(), { current: 'type' })
    await openDetail('打 tag 用 v 前缀')
    await act(async () => { fireEvent.click(topicNode()) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'topic-groups', layer: app })
    expect(screen.getByRole('tab', { name: '按主题' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('button', { name: /^发版8/ })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('打 tag 用 v 前缀').closest('li')).toHaveClass('pm-flash')
  })

  it('这个主题已经不在了（not-found）：如实说', async () => {
    await setup(respondWith({ graph: { ok: false, cmd: 'topic-graph', code: 'not-found' } }))
    await openDetail()
    await act(async () => { fireEvent.click(topicNode()) })
    expect(screen.getByRole('status')).toHaveTextContent('这个主题已经不在了。')
  })

  it('读不出来、服务端只有中文原话：英文界面写英文原因，原话在悬停提示里', async () => {
    const respond = respondWith({ graph: { ok: false, cmd: 'topic-graph', code: 'failed', detail: '主题索引读不出' } })
    const gateway = createFakeGateway({ session, views: { library: library(), pending: noPending }, respond })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} grouping={{ current: 'type' }} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(within(screen.getByText('发版走 release 分支').closest('li')!).getByRole('button', { name: 'Details' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发版 · 8 memories/ })) })
    expect(screen.getByRole('status')).toHaveTextContent(/^Could not read it: Something went wrong\. Hover for the original message\.$/)
    expect(screen.getByRole('status')).toHaveAttribute('title', '主题索引读不出')
  })

  it('英文', async () => {
    const gateway = createFakeGateway({ session, views: { library: library(), pending: noPending }, respond: respondWith() })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} grouping={{ current: 'type' }} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(within(screen.getByText('发版走 release 分支').closest('li')!).getByRole('button', { name: 'Details' })) })
    expect(screen.getByRole('button', { name: /^发版 · 8 memories/ })).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^发版 · 8 memories/ })) })
    expect(screen.getByRole('region', { name: '5 not linked yet' })).toBeInTheDocument()
  })
})
