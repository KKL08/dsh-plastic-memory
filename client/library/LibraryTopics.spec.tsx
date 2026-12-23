// 记忆查看「按主题」：分组切换、主题组的折叠与说明、概况行和「整理一次索引」、索引读不到时退回按类型、搜索命中主题整组列出。
// 对假网关断言画出什么、发了哪些命令。
import { describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type {
  CheckupView, LibraryView, MemoryCard, MemoryCommand, MemoryCommandResult, TopicGroup, TopicGroups,
} from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { createNavStore, type PageScope } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { checkupScope, checkupView, libraryView } from '../test-views.ts'
import { PanelShell } from '../ui/PanelShell.tsx'
import type { FoldMemory, GroupingMemory } from './groups.tsx'
import { LibraryTab } from './LibraryTab.tsx'

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

const card = (id: string, content: string, patch: Partial<MemoryCard> = {}) => memory({ id, content, filePath: `/m/app-1/${id}.md`, ...patch })

/** app 项目六条：发版四条（索引里的先后 r2、r1、r3、r4），回复语言一条，还有一条在「未整理」。 */
const cards = [
  card('r1', '发版前跑 typecheck', { updatedAt: NOW - 2 * DAY }),
  card('r2', '发版走 release 分支', { updatedAt: NOW - 10 * DAY }),
  card('r3', '打 tag 用 v 前缀', { updatedAt: NOW - 3 * DAY }),
  card('r4', '发版后通知群里', { updatedAt: NOW - 5 * DAY }),
  card('l1', '回答用中文', { type: 'knowledge', updatedAt: NOW - 20 * DAY }),
  card('u1', '数据库用 Postgres', { updatedAt: NOW - HOUR }),
]

function library(items: MemoryCard[] = cards): LibraryView {
  return libraryView({
    layers: [{ layer: app, items }],
    typeOrder: ['preference', 'knowledge'], typeLabels: { preference: '行为偏好', knowledge: '事实与经验' },
  })
}

const group = (name: string, ids: string[], patch: Partial<TopicGroup> = {}): TopicGroup => ({
  fileName: `${name}.md`, name, about: '', aliases: [], isUnsorted: false, members: ids.map(id => ({ id })), ...patch,
})
const unsorted = (ids: string[], patch: Partial<TopicGroup> = {}): TopicGroup => group('未整理', ids, { fileName: '_unsorted.md', isUnsorted: true, ...patch })

function topics(patch: Partial<Extract<TopicGroups, { status: 'ready' }>> = {}): TopicGroups {
  return {
    status: 'ready', isComplete: true, organizedAt: NOW - 3 * DAY,
    groups: [
      group('发版', ['r2', 'r1', 'r3', 'r4'], { about: '发版的步骤和约定。', aliases: ['release'] }),
      group('回复', ['l1'], { about: '怎么回复用户。' }),
      unsorted(['u1']),
    ],
    ...patch,
  }
}

type Respond = (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>
const answer = (value: TopicGroups, rest: Respond = c => ({ ok: true, cmd: c.cmd })): Respond => c => (c.cmd === 'topic-groups' ? { ok: true, cmd: c.cmd, topics: value } : rest(c))

function checkups(isInProgress: boolean): CheckupView {
  return checkupView({ scopes: [checkupScope({ scope: app, isInProgress })] })
}

async function setup(respond: Respond, opts: { scope?: PageScope; grouping?: GroupingMemory; fold?: FoldMemory; views?: FakeGatewayInit['views'] } = {}) {
  const gateway = createFakeGateway({ session, views: { library: library(), ...opts.views }, respond })
  const rendered = renderInShell(<LibraryTab nav={createNavStore()} scope={opts.scope ?? app} session={session} now={NOW} {...(opts.grouping !== undefined ? { grouping: opts.grouping } : {})} {...(opts.fold !== undefined ? { fold: opts.fold } : {})} />, gateway)
  await act(async () => {})
  return rendered
}

const headings = () => screen.getAllByRole('heading', { level: 3 }).map(h => h.querySelector('.pm-memgroup-title')?.textContent)
/** 组标题（h3），按组名找：空组的标题不是按钮，用它找。 */
const heading = (title: string) => screen.getAllByRole('heading', { level: 3 }).find(h => h.querySelector('.pm-memgroup-title')?.textContent === title)!
const toggle = (title: string) => screen.getByRole('button', { name: new RegExp(`^${title}\\d`) })
const texts = (root: ParentNode = document) => [...root.querySelectorAll('.pm-list > li .pm-mc-text')].map(p => p.textContent)
const overview = () => document.querySelector<HTMLElement>('.pm-lib-topics')!
const search = (value: string) => { fireEvent.change(screen.getByRole('searchbox', { name: '搜索记忆' }), { target: { value } }) }
const tab = (name: string) => screen.getByRole('tab', { name })

describe('分组切换', () => {
  it('项目范围默认按主题：发 topic-groups 现取，组默认收起，「未整理」在最后', async () => {
    const { gateway } = await setup(answer(topics()))
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'topic-groups', layer: app }])
    expect(tab('按主题')).toHaveAttribute('aria-selected', 'true')
    expect(tab('按类型')).toHaveAttribute('aria-selected', 'false')
    expect(headings()).toEqual(['发版', '回复', '未整理'])
    for (const title of ['发版', '回复', '未整理']) expect(toggle(title)).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  })

  it('只有「未整理」一组（没有具名主题，含刚升级）：这一组默认展开，行直接可见', async () => {
    await setup(answer(topics({ groups: [unsorted(cards.map(c => c.id))] })))
    expect(headings()).toEqual(['未整理'])
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'true')
    expect(texts()).toEqual(['发版前跑 typecheck', '发版走 release 分支', '打 tag 用 v 前缀'])
  })

  it('有具名主题但它是空的：空组照列、不能展开，「未整理」默认展开', async () => {
    await setup(answer(topics({ groups: [group('空的', []), unsorted(['u1'])] })))
    expect(headings()).toEqual(['空的', '未整理'])
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'true')
    expect(within(heading('空的')).queryByRole('button')).toBeNull()
  })

  it('有一个具名主题：所有组照旧默认收起', async () => {
    await setup(answer(topics({ groups: [group('发版', ['r1']), unsorted(['r2', 'u1'])] })))
    expect(headings()).toEqual(['发版', '未整理'])
    for (const title of ['发版', '未整理']) expect(toggle(title)).toHaveAttribute('aria-expanded', 'false')
  })

  it('只有「未整理」时手动收起：这次打开期间记住，切范围再回来仍收起', async () => {
    const fold: FoldMemory = new Map()
    const only = answer(topics({ groups: [unsorted(cards.map(c => c.id))] }))
    const { unmount } = await setup(only, { fold })
    fireEvent.click(toggle('未整理'))
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'false')
    // 记忆页换范围时列表按范围重挂，折叠状态在记忆页持有的 fold 里
    unmount()
    await setup(only, { fold })
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'false')
  })

  it('读取中写一句正在读取，不先画按类型的列表', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: () => new Promise(() => {}) })
    renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    expect(screen.getByRole('status')).toHaveTextContent('正在读取主题…')
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
  })

  it('切到按类型：按类型分组、不再取主题；选择记在记忆页这一次打开里，换个范围回来还是按类型', async () => {
    const grouping: GroupingMemory = { current: 'topic' }
    const { gateway, unmount } = await setup(answer(topics()), { grouping })
    await act(async () => { fireEvent.click(tab('按类型')) })
    expect(headings()).toEqual(['行为偏好', '事实与经验'])
    expect(grouping.current).toBe('type')
    unmount()
    const again = await setup(answer(topics()), { grouping })
    expect(again.gateway.executed).toEqual([])
    expect(tab('按类型')).toHaveAttribute('aria-selected', 'true')
    expect(gateway.executed).toHaveLength(1)
  })

  it('「总览」不按主题：没有分组切换，不取主题', async () => {
    const { gateway } = await setup(answer(topics()), { scope: { kind: 'all' } })
    expect(screen.queryByRole('tablist', { name: '分组方式' })).toBeNull()
    expect(gateway.executed).toEqual([])
  })
})

describe('主题组', () => {
  it('组标题写主题名、条数，收起时右边写最近更新，下一行是说明；「未整理」带一句说明', async () => {
    await setup(answer(topics()))
    expect(toggle('发版')).toHaveTextContent(/^发版4最近 10 月 15 日$/)
    const heads = [...document.querySelectorAll('.pm-memgroup')].map(s => s.querySelector('.pm-memgroup-sub')?.textContent)
    expect(heads).toEqual(['发版的步骤和约定。', '怎么回复用户。', '还没归到主题的记忆，保存时、记忆梦境整理时会归组。'])
  })

  it('展开：组内按索引里的先后先露 3 条，其余收在「展开其余」里', async () => {
    await setup(answer(topics()))
    fireEvent.click(toggle('发版'))
    expect(texts()).toEqual(['发版走 release 分支', '发版前跑 typecheck', '打 tag 用 v 前缀'])
    fireEvent.click(screen.getByRole('button', { name: '展开其余 1 条' }))
    expect(texts()).toEqual(['发版走 release 分支', '发版前跑 typecheck', '打 tag 用 v 前缀', '发版后通知群里'])
  })

  it('成员读不出的那一行写读不到；视图里有、主题里没列的记忆补在「未整理」末尾', async () => {
    const extra = card('n1', '刚记的一条', { updatedAt: NOW })
    const gateway = createFakeGateway({ session, views: { library: library([...cards, extra]) }, respond: answer(topics({ isComplete: false, groups: [group('发版', [], { members: [{ id: 'r2' }, { id: 'gone', isUnreadable: true }] }), unsorted(['u1'])] })) })
    renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => {})
    fireEvent.click(toggle('发版'))
    expect(within(toggle('发版').closest('section')!).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('发版走 release 分支'), '这条记忆读不到（gone）',
    ])
    fireEvent.click(toggle('未整理'))
    const rest = toggle('未整理').closest('section')!
    fireEvent.click(within(rest).getByRole('button', { name: '展开其余 3 条' }))
    // 组里没列的卡按视图里的顺序接在「未整理」末尾
    expect(texts(rest)).toEqual(['数据库用 Postgres', '发版前跑 typecheck', '打 tag 用 v 前缀', '发版后通知群里', '回答用中文', '刚记的一条'])
  })

  it('读不到的成员只列成读不到的那一行：视图里还有它的旧卡片，也不再补进「未整理」', async () => {
    await setup(answer(topics({ isComplete: false, groups: [group('发版', [], { members: [{ id: 'r2' }, { id: 'r1', isUnreadable: true }] }), unsorted(['u1'])] })))
    fireEvent.click(toggle('发版'))
    expect(within(toggle('发版').closest('section')!).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('发版走 release 分支'), '这条记忆读不到（r1）',
    ])
    fireEvent.click(toggle('未整理'))
    const rest = toggle('未整理').closest('section')!
    fireEvent.click(within(rest).getByRole('button', { name: /^展开其余/ }))
    expect(texts(rest)).not.toContain('发版前跑 typecheck')
  })

  it('主题里有、列表还没更新到的成员：组里写一行还有几条没列出，条数算上它们；概况行不写数字', async () => {
    await setup(answer(topics({ groups: [group('发版', ['r2', 'new1', 'new2']), unsorted(['u1'])] })))
    expect(toggle('发版')).toHaveTextContent(/^发版3/)
    fireEvent.click(toggle('发版'))
    expect(within(toggle('发版').closest('section')!).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('发版走 release 分支'), '还有 2 条列表里还没有，稍后会出现。',
    ])
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^列表还在更新，这次不写条数 · 上次整理/)
  })

  it('「刚升级」按主题接口判断：主题里的成员列表还没更新到，也不算刚升级', async () => {
    await setup(answer(topics({ groups: [group('发版', ['new1']), unsorted(['r1', 'r2', 'r3', 'r4', 'l1', 'u1'])] })))
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
  })

  it('全部读不到（没读全、一条成员也没有）：写明读不全，不说还没有记忆', async () => {
    const gateway = createFakeGateway({ session, views: { library: library([]) }, respond: answer(topics({ isComplete: false, groups: [unsorted([])] })) })
    renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => {})
    expect(screen.queryByText('还没有记忆')).toBeNull()
    expect(screen.getByText('有的记忆读不出来，这次一条也没有列出。')).toBeInTheDocument()
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^有记忆读不出，这次不写条数/)
  })

  it('按主题时卡片上写类型（同一组里混着不同类型）', async () => {
    await setup(answer(topics({ groups: [group('混合', ['r1', 'l1']), unsorted([])] })))
    fireEvent.click(toggle('混合'))
    const rows = within(toggle('混合').closest('section')!).getAllByRole('listitem')
    expect(rows.map(li => li.querySelector('.pm-chip')?.textContent)).toEqual(['行为偏好', '事实与经验'])
  })

  it('读不到的成员 id 命中遮盖规则：按原 id 对上视图里的旧卡片，不再补进「未整理」；这一行显示遮盖后的文字，原 id 不出现在页面上', async () => {
    const secretId = `ghp_${'TESTONLY'.padEnd(36, '0')}`
    const handMade = card(secretId, '手建 id 的一条')
    await setup(answer(topics({ isComplete: false, groups: [group('发版', [], { members: [{ id: 'r2' }, { id: secretId, isUnreadable: true, label: '[已隐藏]' }] }), unsorted(['u1'])] })), { views: { library: library([...cards, handMade]) } })
    fireEvent.click(toggle('发版'))
    expect(within(toggle('发版').closest('section')!).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      expect.stringContaining('发版走 release 分支'), '这条记忆读不到（[已隐藏]）',
    ])
    fireEvent.click(toggle('未整理'))
    const rest = toggle('未整理').closest('section')!
    const more = within(rest).queryByRole('button', { name: /^展开其余/ })
    if (more !== null) fireEvent.click(more)
    expect(texts(rest)).not.toContain('手建 id 的一条')
    expect(document.body.textContent).not.toContain(secretId)
  })

  it('主题名、说明按纯文本显示', async () => {
    await setup(answer(topics({ groups: [group('<b>发版</b>', ['r1'], { about: '<i>说明</i>' }), unsorted([])] })))
    expect(document.querySelector('b')).toBeNull()
    expect(screen.getByText('<i>说明</i>')).toBeInTheDocument()
  })
})

describe('切换分组时的修改面板', () => {
  const ask = () => screen.getByRole('textbox', { name: '想怎么改这条？' })
  /** 有版本（digest）的卡才有「修改」。 */
  const editable = { library: library(cards.map(c => ({ ...c, digest: `d-${c.id}` }))) }
  const openEdit = (text: string) => {
    fireEvent.click(within(screen.getByText(text).closest('li')!).getByRole('button', { name: '修改' }))
  }

  it('面板里有没发出的输入：切分组前在分组控件原位问「放弃刚写的内容？」；取消留在原处，放弃后再切、面板收起', async () => {
    const grouping: GroupingMemory = { current: 'topic' }
    await setup(answer(topics()), { grouping, views: editable })
    fireEvent.click(toggle('发版'))
    openEdit('发版走 release 分支')
    fireEvent.change(ask(), { target: { value: '再短一点' } })
    fireEvent.click(screen.getByRole('tab', { name: '按类型' }))
    const question = screen.getByRole('group', { name: '放弃刚写的内容？' })
    expect(screen.queryByRole('tablist', { name: '分组方式' })).toBeNull()
    fireEvent.click(within(question).getByRole('button', { name: '取消' }))
    expect(screen.getByRole('tab', { name: '按主题' })).toHaveAttribute('aria-selected', 'true')
    expect(ask()).toHaveValue('再短一点')
    expect(grouping.current).toBe('topic')
    fireEvent.click(screen.getByRole('tab', { name: '按类型' }))
    fireEvent.click(within(screen.getByRole('group', { name: '放弃刚写的内容？' })).getByRole('button', { name: '放弃' }))
    expect(screen.getByRole('tab', { name: '按类型' })).toHaveAttribute('aria-selected', 'true')
    expect(grouping.current).toBe('type')
    expect(screen.queryByRole('textbox', { name: '想怎么改这条？' })).toBeNull()
    // 不留下没保存的状态：再点别的行的「修改」不再问
    openEdit('发版前跑 typecheck')
    expect(screen.queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(ask()).toHaveValue('')
  })

  it('面板里没写东西：直接切，面板收起', async () => {
    await setup(answer(topics()), { views: editable })
    fireEvent.click(toggle('发版'))
    openEdit('发版走 release 分支')
    fireEvent.click(screen.getByRole('tab', { name: '按类型' }))
    expect(screen.queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(screen.getByRole('tab', { name: '按类型' })).toHaveAttribute('aria-selected', 'true')
    // 那一条在按类型的组里露出来时，面板也不跟着回来
    fireEvent.click(screen.getByRole('button', { name: /^展开其余/ }))
    expect(screen.getByText('发版走 release 分支')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '想怎么改这条？' })).toBeNull()
  })

  it('「未整理」默认展开时在面板里写了字，整理索引后出现具名主题：这一组不因默认变了而收起，草稿还在', async () => {
    let organized = false
    const respond: Respond = (c) => {
      if (c.cmd === 'organize-index') { organized = true; return { ok: true, cmd: c.cmd, organized: { applied: 1, skipped: 0 }, decisionId: 'pd1' } }
      if (c.cmd === 'topic-groups') {
        return { ok: true, cmd: c.cmd, topics: topics(organized ? { groups: [group('发版', ['r2', 'r1']), unsorted(['r3', 'r4', 'l1', 'u1'])] } : { groups: [unsorted(cards.map(m => m.id))] }) }
      }
      return { ok: true, cmd: c.cmd }
    }
    await setup(respond, { views: editable })
    openEdit('打 tag 用 v 前缀')
    fireEvent.change(ask(), { target: { value: '再短一点' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '整理一次索引' })) })
    expect(headings()).toEqual(['发版', '未整理'])
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'true')
    expect(ask()).toHaveValue('再短一点')
  })

  it('分组控件上在问「放弃刚写的内容？」时面板收起了（这里点面板里的「取消」，保存在后台做完同理）：确认一起收起，分组控件回来', async () => {
    await setup(answer(topics()), { views: editable })
    fireEvent.click(toggle('发版'))
    openEdit('发版走 release 分支')
    fireEvent.change(ask(), { target: { value: '再短一点' } })
    fireEvent.click(screen.getByRole('tab', { name: '按类型' }))
    expect(screen.getByRole('group', { name: '放弃刚写的内容？' })).toBeInTheDocument()
    fireEvent.click(within(ask().closest('li')!).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(screen.getByRole('tab', { name: '按主题' })).toHaveAttribute('aria-selected', 'true')
  })

  it('分组控件上在问「放弃刚写的内容？」时被改的那条在别处删掉了：确认随面板收起', async () => {
    const { gateway } = await setup(answer(topics()), { views: editable })
    fireEvent.click(toggle('发版'))
    openEdit('发版走 release 分支')
    fireEvent.change(ask(), { target: { value: '再短一点' } })
    fireEvent.click(screen.getByRole('tab', { name: '按类型' }))
    act(() => { gateway.setView('library', library(editable.library.layers[0]!.items.filter(m => m.id !== 'r2'))) })
    expect(screen.queryByRole('textbox', { name: '想怎么改这条？' })).toBeNull()
    expect(screen.queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(screen.getByRole('tablist', { name: '分组方式' })).toBeInTheDocument()
  })
})

describe('分组控件和列表的对应', () => {
  it('分组控件的每个选项指向的列表区域都在：读取中、空列表时也在，是 tabpanel、由选中的那一项命名', async () => {
    await setup(answer(topics()))
    const selected = screen.getByRole('tab', { name: '按主题' })
    const panel = document.getElementById(selected.getAttribute('aria-controls')!)
    expect(panel).not.toBeNull()
    expect(panel).toHaveAttribute('role', 'tabpanel')
    expect(panel).toHaveAccessibleName('按主题')
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: '按类型' })) })
    expect(document.getElementById(screen.getByRole('tab', { name: '按类型' }).getAttribute('aria-controls')!)).toHaveAttribute('role', 'tabpanel')
  })
})

describe('概况行', () => {
  it('几个主题、几条、未整理几条、上次整理的时间，右边「整理一次索引」', async () => {
    await setup(answer(topics()))
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^2 个主题 · 6 条 · 未整理 1 条 · 上次整理 10 月 14 日$/)
    expect(within(overview()).getByRole('button', { name: '整理一次索引' })).not.toHaveAttribute('aria-disabled')
  })

  it('没整理过写「还没整理过」', async () => {
    await setup(answer(topics({ organizedAt: null })))
    expect(within(overview()).getByRole('status')).toHaveTextContent(/· 还没整理过$/)
  })

  it('数不全时不写数字', async () => {
    await setup(answer(topics({ isComplete: false })))
    const line = within(overview()).getByRole('status')
    expect(line).toHaveTextContent('有记忆读不出，这次不写条数')
    expect(line.textContent).not.toMatch(/\d+ (个主题|条)/)
  })

  it('刚升级、全在「未整理」：概况行换成说明，按钮不变', async () => {
    await setup(answer(topics({ groups: [unsorted(cards.map(c => c.id))] })))
    expect(within(overview()).getByRole('status')).toHaveTextContent('记忆还没按主题整理。保存新记忆、记忆梦境运行时会逐步归组，也可以现在整理一次。')
    expect(within(overview()).getByRole('button', { name: '整理一次索引' })).toBeInTheDocument()
  })

  it('具名主题都空着、记忆全在「未整理」：概况行照常写主题数，不是升级说明', async () => {
    await setup(answer(topics({ groups: [group('空的', []), unsorted(cards.map(c => c.id))] })))
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^1 个主题 · /)
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
  })

  it('有一条归了组就不算刚升级；一条记忆都没有的新库不出升级说明，也不出概况行', async () => {
    const { unmount } = await setup(answer(topics({ groups: [group('发版', ['r1']), unsorted(cards.filter(c => c.id !== 'r1').map(c => c.id))] })))
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^1 个主题/)
    unmount()
    const gateway = createFakeGateway({ session, views: { library: library([]) }, respond: answer(topics({ groups: [unsorted([])] })) })
    renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => {})
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
    // 新库下面是「还没有记忆」的空态，上面不再写一行全是 0 的概况
    expect(document.querySelector('.pm-lib-topics')).toBeNull()
    expect(screen.getByText('还没有记忆')).toBeInTheDocument()
  })

  it('点「整理一次索引」发 organize-index；做完重取主题，写调整了几处', async () => {
    let organized = false
    const respond: Respond = (c) => {
      if (c.cmd === 'organize-index') { organized = true; return { ok: true, cmd: c.cmd, organized: { applied: 2, skipped: 0 }, decisionId: 'pd1' } }
      return { ok: true, cmd: c.cmd, topics: organized ? topics({ organizedAt: NOW }) : topics() }
    }
    const { gateway } = await setup(respond)
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) })
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'topic-groups', layer: app }, { cmd: 'organize-index', scope: app }, { cmd: 'topic-groups', layer: app }])
    expect(screen.getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(within(overview()).getAllByRole('status')[0]).toHaveTextContent(/上次整理 刚刚$/)
  })

  it('体检视图知道这个范围正在体检或整理：按钮置灰，旁边写「正在体检或整理」', async () => {
    await setup(answer(topics()), { views: { checkups: checkups(true) } })
    const button = within(overview()).getByRole('button', { name: '整理一次索引' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(overview()).toHaveTextContent('正在体检或整理')
  })

  it('视图不知道、点下去回 busy：提示「正在体检或整理」', async () => {
    await setup(answer(topics(), c => ({ ok: false, cmd: c.cmd, code: 'busy', detail: '全局 正在体检或整理，做完再来' })))
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) })
    expect(overview()).toHaveTextContent('正在体检或整理')
  })

  it('点下去回 busy、带还原没做完的原因：提示先去记忆梦境处理，不写「正在体检或整理」', async () => {
    await setup(answer(topics(), c => ({ ok: false, cmd: c.cmd, code: 'busy', detail: '服务端原话', busyReason: 'restore-unfinished' })))
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) })
    expect(within(overview()).getByRole('alert')).toHaveTextContent('上次的还原没做完。先到记忆梦境的运行记录里处理完，再回来。')
    expect(overview()).not.toHaveTextContent('正在体检或整理')
  })

  it('还没有索引、一条读得到一条读不出：不写「还没按主题整理」，写有记忆读不出', async () => {
    await setup(answer(topics({ isComplete: false, organizedAt: null, groups: [unsorted(['u1'])] })), { views: { library: library([cards[5]!]) } })
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^有记忆读不出，这次不写条数/)
  })

  it('主题接口里一条成员也没有、旧列表还有卡片：不算刚升级', async () => {
    await setup(answer(topics({ groups: [unsorted([])] })))
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
  })
})

describe('撤销这次整理', () => {
  type OkResult = Extract<MemoryCommandResult, { ok: true }>
  /** 整理回 organized（缺省调整了 2 处、带 decisionId pd1），撤销回 undone（缺省成功）；其余是主题。 */
  const respondWith = (organized: Partial<OkResult> = {}, undone: Respond = c => ({ ok: true, cmd: c.cmd, decisionId: 'pd1', memoryIds: [] })): Respond => (c) => {
    if (c.cmd === 'organize-index') return { ok: true, cmd: c.cmd, organized: { applied: 2, skipped: 0 }, decisionId: 'pd1', ...organized }
    if (c.cmd === 'undo') return undone(c)
    return { ok: true, cmd: c.cmd, topics: topics() }
  }
  const organize = async () => { await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) }) }
  const undoButton = () => within(overview()).queryByRole('button', { name: '撤销' })
  const topicReads = (commands: MemoryCommand[]) => commands.filter(c => c.cmd === 'topic-groups').length

  it('整理做成后结果旁边有「撤销」；点了按这次整理的记录发 undo，成功后写已撤销、按钮收起，重取主题', async () => {
    const { gateway } = await setup(respondWith())
    await organize()
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(undoButton()!) })
    const commands = gateway.executed.map(e => e.command)
    expect(commands).toContainEqual({ cmd: 'undo', decisionId: 'pd1' })
    expect(within(overview()).getByText('已撤销这次整理。')).toBeInTheDocument()
    expect(within(overview()).queryByText('整理好了，调整了 2 处。')).toBeNull()
    expect(undoButton()).toBeNull()
    expect(topicReads(commands.slice(commands.findIndex(c => c.cmd === 'undo')))).toBe(1)
  })

  it('这次没有要调整的、或结果不带可撤销的记录：不给「撤销」', async () => {
    const { unmount } = await setup(respondWith({ organized: { applied: 0, skipped: 0 }, decisionId: 'pd0' }))
    await organize()
    expect(within(overview()).getByText('索引已经整理好了，这次没有要调整的。')).toBeInTheDocument()
    expect(undoButton()).toBeNull()
    unmount()
    await setup(respondWith({ decisionId: undefined }))
    await organize()
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(undoButton()).toBeNull()
  })

  it('中途停下的整理：已做成的照样给「撤销」，发的是这次整理的记录', async () => {
    const { gateway } = await setup(respondWith({ organized: { applied: 1, skipped: 0 }, decisionId: 'pd_half', isPartial: true }))
    await organize()
    expect(within(overview()).getByText('整理到一半停下了，已调整 1 处。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(gateway.executed.map(e => e.command)).toContainEqual({ cmd: 'undo', decisionId: 'pd_half' })
    expect(within(overview()).getByText('已撤销这次整理。')).toBeInTheDocument()
  })

  it('撤销没做成（正在体检或整理）：原位写出原因，结果和「撤销」留着，可以再撤', async () => {
    const { gateway } = await setup(respondWith({}, c => ({ ok: false, cmd: c.cmd, code: 'busy', detail: '这个范围正在整理或体检，做完再撤' })))
    await organize()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(within(overview()).getByRole('alert')).toHaveTextContent('正在体检或整理')
    expect(within(overview()).getByRole('alert')).not.toHaveTextContent('做完再撤')
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(undoButton()).not.toHaveAttribute('aria-disabled')
    expect(topicReads(gateway.executed.map(e => e.command))).toBe(2)
  })

  it('撤销时这次整理的记录已经不在（撤过或过期）：原位写出原因，不吞掉', async () => {
    await setup(respondWith({}, c => ({ ok: false, cmd: c.cmd, code: 'not-found', detail: '待决项 pd1 不存在' })))
    await organize()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(within(overview()).getByRole('alert')).toHaveTextContent('这次操作已经撤销或已过期，没有再撤销。')
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(undoButton()).not.toBeNull()
  })

  it('这次整理动过的主题之后又被改过：结果留着，下面写明没有撤销，不再给「撤销」', async () => {
    await setup(respondWith({}, c => ({ ok: false, cmd: c.cmd, code: 'stale', detail: '这次整理动过的主题之后又被改过，撤销会冲掉之后的改动，未做任何改动' })))
    await organize()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
    expect(within(overview()).getByText('这次整理动过的主题之后又被改过，撤销会冲掉之后的改动，没有撤销。')).toBeInTheDocument()
    expect(undoButton()).toBeNull()
  })

  it('撤销还没回来时「撤销」和「整理一次索引」都不可用：撤销的结果不会盖掉新的一次', async () => {
    let undone: ((r: MemoryCommandResult) => void) | undefined
    await setup(respondWith({}, () => new Promise((resolve) => { undone = resolve })))
    await organize()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(within(overview()).getByRole('button', { name: '整理一次索引' })).toHaveAttribute('aria-disabled', 'true')
    expect(undoButton()).toHaveAttribute('aria-disabled', 'true')
    await act(async () => { undone!({ ok: true, cmd: 'undo', decisionId: 'pd1', memoryIds: [] }) })
    expect(within(overview()).getByText('已撤销这次整理。')).toBeInTheDocument()
    expect(within(overview()).getByRole('button', { name: '整理一次索引' })).not.toHaveAttribute('aria-disabled')
  })

  it('撤销时有几处没撤：结果行写明撤了这次、另有几处没有撤销，不说原因；同样重取主题', async () => {
    const { gateway } = await setup(respondWith({}, c => ({ ok: true, cmd: c.cmd, decisionId: 'pd1', memoryIds: [], undoSkipped: 1 })))
    await organize()
    await act(async () => { fireEvent.click(undoButton()!) })
    expect(within(overview()).getByText('已撤销这次整理，另有 1 处没有撤销。')).toBeInTheDocument()
    expect(undoButton()).toBeNull()
    const commands = gateway.executed.map(e => e.command)
    expect(topicReads(commands.slice(commands.findIndex(c => c.cmd === 'undo')))).toBe(1)
  })

  it('同一下连点两次「整理一次索引」：只发一条，不画失败提示', async () => {
    let organizeCount = 0
    const { gateway } = await setup((c) => {
      if (c.cmd === 'organize-index' && ++organizeCount > 1) return { ok: false, cmd: c.cmd, code: 'busy', detail: '正在体检或整理' }
      return respondWith()(c)
    })
    await act(async () => {
      const button = within(overview()).getByRole('button', { name: '整理一次索引' })
      fireEvent.click(button)
      fireEvent.click(button)
    })
    expect(gateway.executed.filter(e => e.command.cmd === 'organize-index')).toHaveLength(1)
    expect(within(overview()).queryByRole('alert')).toBeNull()
    expect(within(overview()).getByText('整理好了，调整了 2 处。')).toBeInTheDocument()
  })

  it('同一下连点两次「撤销」：只发一条，成功文案下面不叠失败提示', async () => {
    let undoCount = 0
    const { gateway } = await setup(respondWith({}, c => (++undoCount > 1
      ? { ok: false, cmd: c.cmd, code: 'not-found', detail: '待决项 pd1 不存在' }
      : { ok: true, cmd: c.cmd, decisionId: 'pd1', memoryIds: [] })))
    await organize()
    await act(async () => {
      const button = undoButton()!
      fireEvent.click(button)
      fireEvent.click(button)
    })
    expect(gateway.executed.filter(e => e.command.cmd === 'undo')).toHaveLength(1)
    expect(within(overview()).getByText('已撤销这次整理。')).toBeInTheDocument()
    expect(within(overview()).queryByRole('alert')).toBeNull()
  })

  it('再点「整理一次索引」：上一次的结果和「撤销」先收起', async () => {
    let second: ((r: MemoryCommandResult) => void) | undefined
    let organizeCount = 0
    const respond: Respond = (c) => {
      if (c.cmd === 'organize-index') {
        organizeCount += 1
        if (organizeCount === 2) return new Promise((resolve) => { second = resolve })
      }
      return respondWith()(c)
    }
    await setup(respond)
    await organize()
    expect(undoButton()).not.toBeNull()
    await organize()
    expect(within(overview()).queryByText('整理好了，调整了 2 处。')).toBeNull()
    expect(undoButton()).toBeNull()
    await act(async () => { second!({ ok: true, cmd: 'organize-index', organized: { applied: 0, skipped: 0 } }) })
    expect(within(overview()).getByText('索引已经整理好了，这次没有要调整的。')).toBeInTheDocument()
    expect(undoButton()).toBeNull()
  })
})

describe('索引读不到', () => {
  it('列表上方写「索引读不到」，下面自动改按类型列出；不记成用户的选择', async () => {
    const grouping: GroupingMemory = { current: 'topic' }
    await setup(answer({ status: 'unreadable' }), { grouping })
    expect(screen.getByText('主题索引读不到，先按类型列出。')).toBeInTheDocument()
    expect(headings()).toEqual(['行为偏好', '事实与经验'])
    expect(screen.queryByText(/还没按主题整理|个主题/)).toBeNull()
    expect(grouping.current).toBe('topic')
  })

  it('命令没做成：说明原因，同样先按类型列出', async () => {
    await setup(c => ({ ok: false, cmd: c.cmd, code: 'failed', detail: '读盘出错' }))
    expect(screen.getByText('主题没有读出来：读盘出错。先按类型列出。')).toBeInTheDocument()
    expect(headings()).toEqual(['行为偏好', '事实与经验'])
  })

  it('命令没做成、服务端只有中文原话：英文界面写英文原因，原话在悬停提示里', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: c => ({ ok: false, cmd: c.cmd, code: 'failed', detail: '读盘出错' }) })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    expect(screen.getByText('Topics could not be read: Something went wrong. Hover for the original message. Listing by type for now.')).toHaveAttribute('title', '读盘出错')
  })
})

describe('搜索', () => {
  it('命中主题名、说明或曾用名（去首尾空白、不分大小写）：整组列出；其余照旧按条过滤', async () => {
    await setup(answer(topics()))
    search('  RELEASE ')
    expect(headings()).toEqual(['发版'])
    expect(texts()).toEqual(['发版走 release 分支', '发版前跑 typecheck', '打 tag 用 v 前缀', '发版后通知群里'])
    search('回复用户')
    expect(headings()).toEqual(['回复'])
    expect(texts()).toEqual(['回答用中文'])
    search('postgres')
    expect(headings()).toEqual(['未整理'])
    expect(texts()).toEqual(['数据库用 Postgres'])
  })

  it('「未整理」不按名字命中', async () => {
    await setup(answer(topics()))
    search('未整理')
    expect(screen.getByText('没有找到匹配的记忆')).toBeInTheDocument()
  })
})

describe('本页刚删掉的记忆', () => {
  const editable = library(cards.map(c => ({ ...c, digest: `d-${c.id}` })))
  const row = (text: string) => screen.getByText(text).closest('li')!
  /** 主题接口一直回删除前的样子（索引里还有那一行），看本页自己知道删掉了哪些。 */
  const stale = topics({ groups: [group('发版', ['r1', 'r2', 'r3']), unsorted(['r4', 'l1', 'u1'])] })
  const topicReads = (commands: MemoryCommand[]) => commands.filter(c => c.cmd === 'topic-groups').length

  it('按主题应用含删除的整理计划后：组里不写「还有 N 条」，条数不算删掉的，概况照常写数；做完重取主题', async () => {
    const respond: Respond = (c) => {
      switch (c.cmd) {
        case 'topic-groups': return { ok: true, cmd: c.cmd, topics: stale }
        case 'plan-edits': return {
          ok: true, cmd: c.cmd, model: 'deepseek-v4-flash',
          plan: { understanding: '合并。', ops: [{ memoryId: 'r1', action: 'delete', reason: '重复。', into: 'r3' }, { memoryId: 'r2', action: 'rewrite', reason: '说清楚。' }, { memoryId: 'r3', action: 'keep', reason: '已经对了。' }] },
        }
        case 'draft-plan': return { ok: true, cmd: c.cmd, model: 'deepseek-v4-flash', drafts: c.ops.map(op => ({ memoryId: op.memoryId, draft: { content: '发版走 release 分支，合并前跑 typecheck', summary: '发版分支' } })) }
        case 'apply-edits': return { ok: true, cmd: c.cmd, decisionId: 'pd_t', memoryIds: ['r1', 'r2'], snapshotId: 'snap_t' }
        default: return { ok: true, cmd: c.cmd }
      }
    }
    const { gateway } = await setup(respond, { views: { library: editable } })
    fireEvent.click(toggle('发版'))
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    for (const text of ['发版前跑 typecheck', '发版走 release 分支', '打 tag 用 v 前缀']) fireEvent.click(within(row(text)).getByRole('checkbox'))
    fireEvent.click(within(screen.getByRole('group', { name: '多选操作' })).getByRole('button', { name: '处理所选…' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这几条？' }), { target: { value: '合并' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成整理计划' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(按计划出稿|下一步)$/ })) })
    fireEvent.click(screen.getByRole('button', { name: '应用全部' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: /确认应用？$/ })).getByRole('button', { name: '确认应用' })) })
    await act(async () => {})
    const commands = gateway.executed.map(e => e.command)
    expect(topicReads(commands.slice(commands.findIndex(c => c.cmd === 'apply-edits')))).toBe(1)
    expect(screen.queryByText(/列表里还没有，稍后会出现/)).toBeNull()
    expect(toggle('发版')).toHaveTextContent(/^发版2/)
    expect(within(overview()).getByRole('status')).not.toHaveTextContent(/列表还在更新/)
  })

  it('按主题撤销含删除的整理计划后：重取主题', async () => {
    const respond: Respond = (c) => {
      switch (c.cmd) {
        case 'topic-groups': return { ok: true, cmd: c.cmd, topics: stale }
        case 'plan-edits': return {
          ok: true, cmd: c.cmd, model: 'deepseek-v4-flash',
          plan: { understanding: '合并。', ops: [{ memoryId: 'r1', action: 'delete', reason: '重复。', into: 'r3' }, { memoryId: 'r2', action: 'rewrite', reason: '说清楚。' }, { memoryId: 'r3', action: 'keep', reason: '已经对了。' }] },
        }
        case 'draft-plan': return { ok: true, cmd: c.cmd, model: 'deepseek-v4-flash', drafts: c.ops.map(op => ({ memoryId: op.memoryId, draft: { content: '发版走 release 分支，合并前跑 typecheck', summary: '发版分支' } })) }
        case 'apply-edits': return { ok: true, cmd: c.cmd, decisionId: 'pd_t', memoryIds: ['r1', 'r2'], snapshotId: 'snap_t' }
        default: return { ok: true, cmd: c.cmd }
      }
    }
    const { gateway } = await setup(respond, { views: { library: editable } })
    fireEvent.click(toggle('发版'))
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    for (const text of ['发版前跑 typecheck', '发版走 release 分支', '打 tag 用 v 前缀']) fireEvent.click(within(row(text)).getByRole('checkbox'))
    fireEvent.click(within(screen.getByRole('group', { name: '多选操作' })).getByRole('button', { name: '处理所选…' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这几条？' }), { target: { value: '合并' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成整理计划' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^(按计划出稿|下一步)$/ })) })
    fireEvent.click(screen.getByRole('button', { name: '应用全部' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: /确认应用？$/ })).getByRole('button', { name: '确认应用' })) })
    await act(async () => {})
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销全部' })) })
    await act(async () => {})
    const commands = gateway.executed.map(e => e.command)
    expect(commands).toContainEqual({ cmd: 'undo', decisionId: 'pd_t' })
    expect(topicReads(commands.slice(commands.findIndex(c => c.cmd === 'undo')))).toBe(1)
  })

  it('彻底删除含密钥的记忆后（视图已去掉那张卡）：组里不写「还有 N 条」，条数不算它；做完重取主题', async () => {
    const respond: Respond = (c) => {
      if (c.cmd === 'topic-groups') return { ok: true, cmd: c.cmd, topics: stale }
      if (c.cmd === 'forget') return { ok: false, cmd: c.cmd, code: 'has-secret', detail: '含密钥' }
      return { ok: true, cmd: c.cmd, memoryIds: ['r2'] }
    }
    const { gateway } = await setup(respond)
    fireEvent.click(toggle('发版'))
    const target = row('发版走 release 分支')
    await act(async () => { fireEvent.click(within(target).getByRole('button', { name: '删除' })) })
    await act(async () => { fireEvent.click(within(within(target).getByRole('group', { name: '删除这条？' })).getByRole('button', { name: '删除' })) })
    await act(async () => { fireEvent.click(within(target).getByRole('button', { name: '彻底删除' })) })
    act(() => { gateway.setView('library', library(cards.filter(m => m.id !== 'r2'))) })
    await act(async () => {})
    const commands = gateway.executed.map(e => e.command)
    expect(topicReads(commands.slice(commands.findIndex(c => c.cmd === 'hard-delete')))).toBe(1)
    expect(screen.queryByText(/列表里还没有，稍后会出现/)).toBeNull()
    expect(toggle('发版')).toHaveTextContent(/^发版2/)
    expect(within(overview()).getByRole('status')).not.toHaveTextContent(/列表还在更新/)
  })
})

describe('空主题', () => {
  /** 四个具名主题，「部署」「周报」是空的，「部署」带说明；「未整理」1 条。 */
  const withEmpty = (deploy: Partial<TopicGroup> = {}) => topics({
    groups: [
      group('发版', ['r2', 'r1', 'r3', 'r4'], { about: '发版的步骤和约定。', aliases: ['release'] }),
      group('部署', [], { about: '部署到测试环境和线上的步骤。', ...deploy }),
      group('回复', ['l1'], { about: '怎么回复用户。' }),
      group('周报', []),
      unsorted(['u1']),
    ],
  })
  /** 空组：标题行不是按钮、没有 aria-expanded、没有箭头、不可聚焦，也没有组体。 */
  const expectStatic = (title: string) => {
    const h = heading(title)
    expect(within(h).queryByRole('button')).toBeNull()
    expect(h.querySelector('[aria-expanded]')).toBeNull()
    expect(h.querySelector('svg')).toBeNull()
    expect(h.querySelector('[tabindex]')).toBeNull()
    expect(h.closest('section')!.querySelector('.pm-memgroup-body')).toBeNull()
  }
  const row = (text: string) => screen.getByText(text).closest('li')!
  /** 在「发版」组里彻底删除「发版走 release 分支」（r2）：forget 回含密钥，走彻底删除，视图随后去掉那张卡。 */
  const hardDeleteR2 = async (gateway: ReturnType<typeof createFakeGateway>) => {
    const target = row('发版走 release 分支')
    await act(async () => { fireEvent.click(within(target).getByRole('button', { name: '删除' })) })
    await act(async () => { fireEvent.click(within(within(target).getByRole('group', { name: '删除这条？' })).getByRole('button', { name: '删除' })) })
    await act(async () => { fireEvent.click(within(target).getByRole('button', { name: '彻底删除' })) })
    act(() => { gateway.setView('library', library(cards.filter(m => m.id !== 'r2'))) })
    await act(async () => {})
  }

  it('不在搜索时空主题也列成组：条数 0，有说明照常写，没有「最近 X」；概况行的主题数等于列出的具名组数', async () => {
    await setup(answer(withEmpty()))
    expect(headings()).toEqual(['发版', '部署', '回复', '周报', '未整理'])
    expect(heading('部署')).toHaveTextContent(/^部署0$/)
    expect(heading('周报')).toHaveTextContent(/^周报0$/)
    const subOf = (title: string) => heading(title).closest('section')!.querySelector('.pm-memgroup-sub')?.textContent
    expect(subOf('部署')).toBe('部署到测试环境和线上的步骤。')
    expect(subOf('周报')).toBeUndefined()
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^4 个主题 · 6 条 · 未整理 1 条 · 上次整理/)
    expect(headings().filter(h => h !== '未整理')).toHaveLength(4)
  })

  it('空组不能展开：标题行不是按钮、没有箭头，点标题不出组体，也不在折叠记忆里留记录', async () => {
    const fold: FoldMemory = new Map()
    await setup(answer(withEmpty()), { fold })
    expectStatic('部署')
    expectStatic('周报')
    fireEvent.click(heading('部署'))
    fireEvent.click(heading('部署').querySelector('.pm-memgroup-title')!)
    expectStatic('部署')
    expect(within(heading('部署').closest('section')!).queryAllByRole('listitem')).toHaveLength(0)
    expect([...fold.keys()].filter(k => k.endsWith('|topic:部署.md') || k.endsWith('|topic:周报.md'))).toEqual([])
  })

  it('本页刚删掉某主题的全部记忆、主题数据还没重取：这一组显示成条数 0 的空组', async () => {
    const stale = topics({ groups: [group('发版', ['r2']), group('回复', ['l1']), unsorted(['u1'])] })
    const { gateway } = await setup((c) => {
      if (c.cmd === 'topic-groups') return { ok: true, cmd: c.cmd, topics: stale }
      if (c.cmd === 'forget') return { ok: false, cmd: c.cmd, code: 'has-secret', detail: '含密钥' }
      return { ok: true, cmd: c.cmd, memoryIds: ['r2'] }
    })
    fireEvent.click(toggle('发版'))
    await hardDeleteR2(gateway)
    expect(headings()).toEqual(['发版', '回复', '未整理'])
    expect(heading('发版')).toHaveTextContent(/^发版0$/)
    expectStatic('发版')
  })

  it('主题里只剩一条读不到的成员：不算空组，条数 1，照常能展开，列出读不到的那一行', async () => {
    await setup(answer(topics({ isComplete: false, groups: [group('部署', [], { members: [{ id: 'gone', isUnreadable: true, label: 'gone' }] }), unsorted(['u1'])] })))
    expect(heading('部署')).toHaveTextContent(/^部署1/)
    expect(toggle('部署')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle('部署'))
    expect(within(heading('部署').closest('section')!).getAllByRole('listitem').map(li => li.textContent)).toEqual(['这条记忆读不到（gone）'])
  })

  it('具名主题都空、只有「未整理」有记忆：「未整理」默认展开，空组仍不能展开、不留折叠记录；概况行写空组的个数', async () => {
    const fold: FoldMemory = new Map()
    await setup(answer(topics({ groups: [group('部署', []), group('周报', []), unsorted(['u1'])] })), { fold })
    expect(headings()).toEqual(['部署', '周报', '未整理'])
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'true')
    expectStatic('部署')
    expectStatic('周报')
    expect([...fold.keys()].filter(k => k.includes('|topic:部署.md') || k.includes('|topic:周报.md'))).toEqual([])
    expect(within(overview()).getByRole('status')).toHaveTextContent(/^2 个主题 · /)
    expect(screen.queryByText(/记忆还没按主题整理/)).toBeNull()
  })

  it('搜索时有行命中、搜索词也命中某个空主题的说明：只列有行的组，不列这个空组', async () => {
    await setup(answer(withEmpty({ about: '发版之后部署到测试环境和线上。' })))
    search('发版')
    expect(headings()).toEqual(['发版'])
  })

  it('搜索词只命中空主题名、没有一行命中：写「没有找到匹配的记忆」，不列空组', async () => {
    await setup(answer(withEmpty()))
    search('周报')
    expect(screen.getByText('没有找到匹配的记忆')).toBeInTheDocument()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })

  it('搜索时名字命中的非空主题照旧整组列出；清空搜索后空组重新列出，仍不能展开', async () => {
    await setup(answer(withEmpty()))
    search('release')
    expect(headings()).toEqual(['发版'])
    expect(texts()).toEqual(['发版走 release 分支', '发版前跑 typecheck', '打 tag 用 v 前缀', '发版后通知群里'])
    search('')
    expect(headings()).toEqual(['发版', '部署', '回复', '周报', '未整理'])
    expectStatic('部署')
    expectStatic('周报')
  })

  it('「未整理」空着时照旧不列：具名主题有行、「未整理」没有记忆', async () => {
    await setup(answer(topics({ groups: [group('发版', ['r2', 'r1', 'r3', 'r4']), group('部署', []), group('回复', ['l1', 'u1']), unsorted([])] })))
    expect(headings()).toEqual(['发版', '部署', '回复'])
  })

  it('空组排在索引给的原位，不挪到末尾', async () => {
    await setup(answer(topics({ groups: [group('部署', []), group('发版', ['r2']), group('周报', []), group('回复', ['l1']), unsorted(['u1'])] })))
    expect(headings()).toEqual(['部署', '发版', '周报', '回复', '未整理'])
  })

  it('作用域里一条记忆都没有、只有空主题：照旧是空状态，不列空组、不显示概况行，搜不搜都一样', async () => {
    const gateway = createFakeGateway({ session, views: { library: library([]) }, respond: answer(topics({ groups: [group('部署', []), group('周报', []), unsorted([])] })) })
    renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} />, gateway)
    await act(async () => {})
    expect(screen.getByText('还没有记忆')).toBeInTheDocument()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
    expect(document.querySelector('.pm-lib-topics')).toBeNull()
    search('部署')
    expect(screen.getByText('还没有记忆')).toBeInTheDocument()
    expect(screen.queryAllByRole('heading', { level: 3 })).toHaveLength(0)
  })

  it('没展开过的空组重取后有了行：变成普通可展开的组，默认收起', async () => {
    let organized = false
    await setup((c) => {
      if (c.cmd === 'organize-index') { organized = true; return { ok: true, cmd: c.cmd, organized: { applied: 1, skipped: 0 }, decisionId: 'pd1' } }
      if (c.cmd === 'topic-groups') return { ok: true, cmd: c.cmd, topics: organized ? withEmpty({ members: [{ id: 'u1' }] }) : withEmpty() }
      return { ok: true, cmd: c.cmd }
    })
    expectStatic('部署')
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) })
    expect(toggle('部署')).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle('部署'))
    expect(texts(heading('部署').closest('section')!)).toEqual(['数据库用 Postgres'])
  })

  it('展开过、本页删空后又有了行的组：照折叠记录以展开状态回来', async () => {
    let organized = false
    const { gateway } = await setup((c) => {
      if (c.cmd === 'organize-index') { organized = true; return { ok: true, cmd: c.cmd, organized: { applied: 1, skipped: 0 }, decisionId: 'pd1' } }
      if (c.cmd === 'topic-groups') return { ok: true, cmd: c.cmd, topics: topics({ groups: [group('发版', organized ? ['r1'] : ['r2']), group('回复', ['l1']), unsorted(['u1'])] }) }
      if (c.cmd === 'forget') return { ok: false, cmd: c.cmd, code: 'has-secret', detail: '含密钥' }
      return { ok: true, cmd: c.cmd, memoryIds: ['r2'] }
    })
    fireEvent.click(toggle('发版'))
    await hardDeleteR2(gateway)
    expectStatic('发版')
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: '整理一次索引' })) })
    expect(toggle('发版')).toHaveAttribute('aria-expanded', 'true')
    expect(texts(heading('发版').closest('section')!)).toEqual(['发版前跑 typecheck'])
  })
})

describe('英文', () => {
  it('分组切换、概况行、未整理说明都有英文', async () => {
    const gateway = createFakeGateway({ session, views: { library: library() }, respond: answer(topics()) })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    expect(screen.getByRole('tab', { name: 'By topic' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'By type' })).toBeInTheDocument()
    expect(overview()).toHaveTextContent('2 topics · 6 memories · 1 unsorted · Last organized')
    expect(screen.getByRole('button', { name: 'Organize index' })).toBeInTheDocument()
    expect(screen.getByText('Unsorted')).toBeInTheDocument()
  })

  it('一个主题、一条、整理了一处时用单数', async () => {
    let organized = false
    const one = topics({ groups: [group('发版', ['r2']), unsorted([])] })
    const gateway = createFakeGateway({
      session, views: { library: library([cards[1]!]) },
      respond: (c) => {
        if (c.cmd === 'organize-index') { organized = true; return { ok: true, cmd: c.cmd, organized: { applied: 1, skipped: 0 }, decisionId: 'pd1' } }
        return { ok: true, cmd: c.cmd, ...(c.cmd === 'topic-groups' ? { topics: organized ? one : one } : {}) }
      },
    })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    expect(overview()).toHaveTextContent('1 topic · 1 memory · 0 unsorted · Last organized')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Organize index' })) })
    expect(screen.getByText('Organized: 1 change made.')).toBeInTheDocument()
  })

  it('撤销这次整理的按钮和结果都有英文', async () => {
    const gateway = createFakeGateway({
      session, views: { library: library() },
      respond: c => (c.cmd === 'organize-index' ? { ok: true, cmd: c.cmd, organized: { applied: 2, skipped: 0 }, decisionId: 'pd1' }
        : c.cmd === 'undo' ? { ok: true, cmd: c.cmd, decisionId: 'pd1', memoryIds: [] }
          : { ok: true, cmd: c.cmd, topics: topics() }),
    })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Organize index' })) })
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: 'Undo' })) })
    expect(within(overview()).getByText('Undid this organize run.')).toBeInTheDocument()
  })

  /** 英文的记忆查看：整理回调整了 2 处，撤销按 undone 回。 */
  async function englishUndo(undone: MemoryCommandResult) {
    const gateway = createFakeGateway({
      session, views: { library: library() },
      respond: c => (c.cmd === 'organize-index' ? { ok: true, cmd: c.cmd, organized: { applied: 2, skipped: 0 }, decisionId: 'pd1' }
        : c.cmd === 'undo' ? undone
          : { ok: true, cmd: c.cmd, topics: topics() }),
    })
    const { render } = await import('@testing-library/react')
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} /></PanelShell>)
    await act(async () => {})
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Organize index' })) })
    await act(async () => { fireEvent.click(within(overview()).getByRole('button', { name: 'Undo' })) })
  }

  it('撤销时一处没撤：英文用单数', async () => {
    await englishUndo({ ok: true, cmd: 'undo', decisionId: 'pd1', memoryIds: [], undoSkipped: 1 })
    expect(within(overview()).getByText('Undid this organize run; 1 change was not undone.')).toBeInTheDocument()
  })

  it('撤销时两处没撤：英文用复数', async () => {
    await englishUndo({ ok: true, cmd: 'undo', decisionId: 'pd1', memoryIds: [], undoSkipped: 2 })
    expect(within(overview()).getByText('Undid this organize run; 2 changes were not undone.')).toBeInTheDocument()
  })

  it('撤销时动过的主题之后又被改过、撤销回 busy：英文说明', async () => {
    await englishUndo({ ok: false, cmd: 'undo', code: 'stale', detail: '这次整理动过的主题之后又被改过' })
    expect(within(overview()).getByText('Topics from this run were edited afterwards, and undoing would overwrite those edits. Nothing was undone.')).toBeInTheDocument()
    cleanup()
    await englishUndo({ ok: false, cmd: 'undo', code: 'busy', detail: '这个范围正在整理或体检，做完再撤' })
    expect(within(overview()).getByRole('alert')).toHaveTextContent('A checkup or organizing run is in progress')
    expect(within(overview()).getByRole('alert')).not.toHaveTextContent('做完再撤')
  })
})
