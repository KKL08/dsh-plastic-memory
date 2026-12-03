// 记忆查看「时间线」（实验）：分组切换的第三格、主题泳道的收起和展开、范围和「只看变过的」、空当和补回的标注、
// 点一段看那一版、三条边界说明、索引读不到时退回按类型、实验开关关掉时不出这一格。对假网关断言画出什么、发了哪些命令。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION, type LibraryView, type MemoryCard, type MemoryCommand, type MemoryCommandResult, type Timeline, type TimelineLane, type TimelineTopic,
} from '../../src/gui/contract.ts'
import type { BorrowedSession, PluginConfig } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator, formatDay } from '../i18n.tsx'
import { zh } from '../locales.ts'
import { createNavStore } from '../nav.ts'
import { timelineCss } from './timeline.tsx'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import type { GroupingMemory } from './groups.tsx'
import { LibraryTab } from './LibraryTab.tsx'

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const DAY = 86_400_000
const t = createTranslator(zh)
const day = (ms: number) => formatDay(ms, NOW, t)

const card = (id: string, content: string, patch: Partial<MemoryCard> = {}) => memory({ id, content, filePath: `/m/app-1/${id}.md`, ...patch })
const cards = [
  card('r1', '发版前跑 typecheck', { name: '发版检查' }),
  card('r2', '发版走 release 分支', { name: '发版分支' }),
  card('r3', '打 tag 用 v 前缀', { name: '打标签' }),
  card('r4', '发版后通知群里', { name: '发版通知' }),
  card('u1', '数据库用 Postgres', { name: '数据库', type: 'knowledge' }),
  card('u2', '日志用 JSON', { name: '日志格式', type: 'knowledge' }),
]

function library(): LibraryView {
  return {
    version: GUI_VIEW_VERSION, memoryRoot: '/m', layers: [{ layer: app, items: cards }], directoryIssues: [],
    typeOrder: ['preference', 'knowledge'], typeLabels: { preference: '行为偏好', knowledge: '事实与经验' },
  }
}

const lane = (id: string, name: string, patch: Partial<TimelineLane> = {}): TimelineLane => ({
  id, name, segments: [{ startedAt: NOW - 100 * DAY }], gaps: [], recovered: [], anchors: [], changedAt: [], isHistoryComplete: true, ...patch,
})

/**
 * 发版检查（r1）：v1 [-60, -40) 后疏化清掉了一段，v2 [-20, -10) 有合并窗口并进来的写入，当前版从 -8 天起；
 * 第 -50 天记忆梦境补了一处出处；记忆梦境补回了 2026-09 的一个状态。每一版记着自己的出处（记录上的那个）。
 */
const r1 = lane('r1', '发版检查', {
  segments: [
    { versionId: 'v1', startedAt: NOW - 60 * DAY, endedAt: NOW - 40 * DAY, reason: '改成跑 lint', factTime: '2026-08', source: { session: 's-b', at: NOW - 50 * DAY } },
    { versionId: 'v2', startedAt: NOW - 20 * DAY, endedAt: NOW - 10 * DAY, reason: '再改成跑 typecheck', source: { session: 's-d', at: NOW - 20 * DAY } },
    { startedAt: NOW - 8 * DAY, source: { session: 's-c', at: NOW - 8 * DAY } },
  ],
  gaps: [
    { startedAt: NOW - 40 * DAY, endedAt: NOW - 20 * DAY, cause: 'thinned' },
    { startedAt: NOW - 10 * DAY, endedAt: NOW - 8 * DAY, cause: 'merge-window' },
  ],
  recovered: [{ versionId: 'rc1', factTime: '2026-09', reason: '想起来九月用过 jest' }],
  anchors: [
    { at: NOW - 60 * DAY, session: 's-a', change: 'create', isDreams: false, versionId: 'v1' },
    { at: NOW - 50 * DAY, session: 's-b', change: 'corroborate', isDreams: true, versionId: 'v1' },
    { at: NOW - 20 * DAY, session: 's-d', change: 'state-change', isDreams: false, versionId: 'v2' },
    { at: NOW - 8 * DAY, session: 's-c', change: 'state-change', isDreams: false },
  ],
  changedAt: [NOW - 40 * DAY, NOW - 10 * DAY, NOW - 2 * DAY],
})

const topic = (name: string, lanes: TimelineLane[], patch: Partial<TimelineTopic> = {}): TimelineTopic =>
  ({ fileName: `${name}.md`, name, isUnsorted: false, lanes, unreadable: 0, ...patch })

function timeline(patch: Partial<Extract<Timeline, { status: 'ready' }>> = {}): Timeline {
  return {
    status: 'ready', isComplete: true, sessionTitles: { 's-c': '讨论发版' },
    topics: [
      topic('发版', [
        r1,
        lane('r2', '发版分支'),
        lane('r3', '打标签', { changedAt: [NOW - 5 * DAY], isHistoryComplete: false, segments: [{ startedAt: NOW - 5 * DAY }] }),
        lane('r4', '发版通知', { changedAt: [NOW - 60 * DAY], segments: [{ versionId: 'w1', startedAt: NOW - 70 * DAY, endedAt: NOW - 60 * DAY, reason: '' }, { startedAt: NOW - 60 * DAY }] }),
      ]),
      topic('未整理', [lane('u1', '数据库', { changedAt: [NOW - 2 * DAY] }), lane('u2', '日志格式', { segments: [{ startedAt: NOW - 3 * DAY }] })], { fileName: '_unsorted.md', isUnsorted: true }),
    ],
    ...patch,
  }
}

type Respond = (command: MemoryCommand) => MemoryCommandResult
const answer = (value: Timeline, rest: Respond = c => ({ ok: true, cmd: c.cmd })): Respond => c => (c.cmd === 'timeline' ? { ok: true, cmd: c.cmd, timeline: value } : rest(c))

const timelineOn = (grouping: GroupingMemory['current'] = 'timeline'): GroupingMemory => ({ current: grouping })

async function setup(respond: Respond, opts: { grouping?: GroupingMemory; config?: PluginConfig } = {}) {
  const gateway = createFakeGateway({ session, views: { library: library() }, respond, ...(opts.config !== undefined ? { config: opts.config } : {}) })
  const rendered = renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} grouping={opts.grouping ?? timelineOn()} />, gateway)
  await act(async () => {})
  return rendered
}

const tab = (name: string) => screen.getByRole('tab', { name })
const toggle = (title: string) => screen.getByRole('button', { name: new RegExp(`^${title}\\d`) })
const laneNames = () => [...document.querySelectorAll('.pm-tl-lane-name')].map(n => n.textContent)
const expand = (title: string) => { fireEvent.click(toggle(title)) }

describe('分组切换', () => {
  it('第三格「按时间线」：选它发 timeline 现取，不再发 topic-groups', async () => {
    const { gateway } = await setup(answer(timeline()), { grouping: timelineOn('topic') })
    expect(screen.getAllByRole('tab').map(el => el.textContent)).toEqual(['按主题', '按类型', '按时间线'])
    fireEvent.click(tab('按时间线'))
    await act(async () => {})
    expect(tab('按时间线')).toHaveAttribute('aria-selected', 'true')
    expect(gateway.executed.map(e => e.command).at(-1)).toEqual({ cmd: 'timeline', layer: app })
  })

  it('这次打开记忆页选过时间线：直接画时间线，标「实验性」', async () => {
    const { gateway } = await setup(answer(timeline()))
    expect(gateway.executed.map(e => e.command)).toEqual([{ cmd: 'timeline', layer: app }])
    expect(screen.getByText('实验性')).toBeInTheDocument()
  })

  it('设置里关掉时间线：分组切换只有两格；记着选过时间线的退回按主题', async () => {
    const config: PluginConfig = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'plugin-global', accent: 'ella', customTypes: {}, isTimelineEnabled: false }
    const { gateway } = await setup(answer(timeline()), { config })
    expect(screen.getAllByRole('tab').map(el => el.textContent)).toEqual(['按主题', '按类型'])
    expect(tab('按主题')).toHaveAttribute('aria-selected', 'true')
    expect(gateway.executed.map(e => e.command.cmd)).not.toContain('timeline')
  })
})

describe('主题和泳道', () => {
  it('主题默认收起，收起时只有一串标记；展开后每条变过的记忆一条泳道（默认只看变过的、90 天）', async () => {
    await setup(answer(timeline()))
    expect(toggle('发版')).toHaveAttribute('aria-expanded', 'false')
    // 发版里显示的三条（r1、r3、r4）：五次状态变化、四个出处
    expect(screen.getByRole('img', { name: '「发版」里 5 次变化、4 处出处' })).toBeInTheDocument()
    expect(laneNames()).toEqual([])
    expand('发版')
    expect(laneNames()).toEqual(['发版检查', '打标签', '发版通知'])
  })

  it('只有「未整理」一组时默认展开', async () => {
    await setup(answer(timeline({ topics: [topic('未整理', [lane('u1', '数据库', { changedAt: [NOW - 2 * DAY] })], { fileName: '_unsorted.md', isUnsorted: true })] })))
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'true')
    expect(laneNames()).toEqual(['数据库'])
  })

  it('切到 30 天：范围外才变过的不显示；关掉「只看变过的」：范围内新记的也显示；全部：每条都显示', async () => {
    await setup(answer(timeline()))
    expand('发版')
    expand('未整理')
    fireEvent.click(tab('30 天'))
    expect(laneNames()).toEqual(['发版检查', '打标签', '数据库'])
    fireEvent.click(screen.getByRole('switch', { name: '只看变过的' }))
    expect(laneNames()).toEqual(['发版检查', '打标签', '数据库', '日志格式'])
    fireEvent.click(tab('全部'))
    expect(laneNames()).toEqual(['发版检查', '发版分支', '打标签', '发版通知', '数据库', '日志格式'])
  })

  it('一段时间里没有变过的记忆：说一句，并提示换范围或看全部', async () => {
    await setup(answer(timeline({ topics: [topic('发版', [lane('r2', '发版分支')])] })))
    expect(screen.getByText('这段时间里没有变过的记忆。可以换个范围，或关掉「只看变过的」。')).toBeInTheDocument()
  })

  it('空当分别注明精简历史清掉的和接连改动没单独留版的；补回的版本标「补回」带原精度；记忆梦境补的出处标出来；不只靠颜色', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const r1Lane = screen.getByRole('listitem', { name: '发版检查' })
    expect(within(r1Lane).getByRole('img', { name: `精简历史时清掉的中间版本，${day(NOW - 40 * DAY)} – ${day(NOW - 20 * DAY)}` })).toHaveClass('pm-tl-gap')
    expect(within(r1Lane).getByRole('img', { name: `接连改动、没有单独留版的中间状态，${day(NOW - 10 * DAY)} – ${day(NOW - 8 * DAY)}` })).toBeInTheDocument()
    expect(within(r1Lane).getByRole('button', { name: '补回的状态，事实时间 2026-09' })).toHaveClass('pm-tl-recovered')
    expect(within(r1Lane).getByRole('button', { name: `补证 · ${day(NOW - 50 * DAY)} · 记忆梦境补记` })).toHaveClass('pm-tl-anchor--dreams')
    expect(within(r1Lane).getByRole('button', { name: `新记 · ${day(NOW - 60 * DAY)}` })).toBeInTheDocument()
    // 图例用文字说明三种画法
    expect(screen.getByText('虚线框：精简历史时清掉的中间版本')).toBeInTheDocument()
    expect(screen.getByText('空心点：记忆梦境补记')).toBeInTheDocument()
  })

  it('历史全读不到的泳道：默认筛选下也显示并标「部分历史读不到」，不说成没有变过', async () => {
    await setup(answer(timeline({ topics: [topic('部署', [lane('p1', '部署方式', { isHistoryComplete: false })])] })))
    expect(screen.queryByText(/没有变过的记忆/)).toBeNull()
    expand('部署')
    expect(within(screen.getByRole('listitem', { name: '部署方式' })).getByText('部分历史读不到')).toBeInTheDocument()
  })

  it('切到 30 天：入选的泳道整条照画，范围外的段按实际跨度画，不挤在左边缘', async () => {
    await setup(answer(timeline()))
    expand('发版')
    fireEvent.click(tab('30 天'))
    // 入选的发版检查、打标签、数据库里最早的一刻是数据库那段的起点（-100 天），横轴从那里画到此刻
    const v1 = screen.getByRole('button', { name: `发版检查：${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)} 的版本` })
    expect(parseFloat(v1.style.left)).toBeCloseTo(40)
    expect(parseFloat(v1.style.width)).toBeCloseTo(20)
  })

  it('历史很长时泳道在自己的框里横向滚动，打开时停在最近的一端', async () => {
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => 900 })
    try {
      await setup(answer(timeline()))
      expand('发版')
      fireEvent.click(tab('全部'))
      const lane = screen.getByRole('listitem', { name: '发版检查' })
      const scroller = lane.querySelector<HTMLElement>('.pm-tl-scroll')!
      // 横轴 100 天，每天 4px：至少 400px，比框宽时撑满框
      expect(scroller.querySelector<HTMLElement>('.pm-tl-axis')!.style.minWidth).toBe('max(100%, 400px)')
      expect(scroller.scrollLeft).toBe(900)
    } finally {
      if (width !== undefined) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', width)
    }
  })

  it('撑宽横轴的最小宽度只加在泳道的滚动框里面，滚动框本身能横向滚动、不被内容撑宽', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const widened = [...document.querySelectorAll<HTMLElement>('[style*="min-width"]')]
    expect(widened.length).toBeGreaterThan(0)
    for (const el of widened) expect(el.parentElement).toHaveClass('pm-tl-scroll')
    const rule = /\.pm-tl-scroll \{([^}]*)\}/.exec(timelineCss)![1]!
    expect(rule).toContain('overflow-x: auto')
    expect(rule).toContain('min-width: 0')
  })

  it('横轴延到此刻之后（补回的状态事实时间是今年全年）：别的段照常，当前版仍只画到此刻', async () => {
    const withYear = lane('p1', '部署方式', {
      changedAt: [NOW - 5 * DAY],
      segments: [{ versionId: 'v1', startedAt: NOW - 20 * DAY, endedAt: NOW - 5 * DAY }, { startedAt: NOW - 5 * DAY }],
      recovered: [{ versionId: 'rc', factTime: '2026', reason: '' }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [withYear])] })))
    expand('部署')
    // 横轴是 2026 全年（补回的事实时段），此刻落在轴上约 79% 处
    const start = Date.UTC(2026, 0, 1)
    const nowAt = ((NOW - start) / (Date.UTC(2027, 0, 1) - start)) * 100
    const current = screen.getByRole('button', { name: `部署方式：当前版本，${day(NOW - 5 * DAY)} 起` })
    expect(parseFloat(current.style.left) + parseFloat(current.style.width)).toBeCloseTo(nowAt)
    expect(nowAt).toBeLessThan(100)
  })

  it('横轴两端标日期：起点写最早那天，尾端是此刻时写「现在」；标注在滚动框里跟着内容走，读屏不念', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const ticks = screen.getByRole('listitem', { name: '发版检查' }).querySelector<HTMLElement>('.pm-tl-scroll .pm-tl-ticks')!
    expect(ticks).toHaveAttribute('aria-hidden', 'true')
    // 入选的泳道里最早的一刻是数据库那段的起点（-100 天）
    expect([...ticks.children].map(el => el.textContent)).toEqual([day(NOW - 100 * DAY), '现在'])
  })

  it('横轴延到此刻之后：尾端写最晚那一刻的日期', async () => {
    const withYear = lane('p1', '部署方式', { changedAt: [NOW - 5 * DAY], recovered: [{ versionId: 'rc', factTime: '2026', reason: '' }] })
    await setup(answer(timeline({ topics: [topic('部署', [withYear])] })))
    expand('部署')
    const ticks = screen.getByRole('listitem', { name: '部署方式' }).querySelector<HTMLElement>('.pm-tl-ticks')!
    // 补回的事实时段是 2026 全年：起点是年初，尾端是下一年年初
    expect([...ticks.children].map(el => el.textContent)).toEqual([day(Date.UTC(2026, 0, 1)), day(Date.UTC(2027, 0, 1))])
  })

  it('历史读不全的泳道整条标「部分历史读不到」', async () => {
    await setup(answer(timeline()))
    expand('发版')
    expect(within(screen.getByRole('listitem', { name: '打标签' })).getByText('部分历史读不到')).toBeInTheDocument()
  })

  it('主题里有读不出的记忆、整份没读全：如实写出', async () => {
    await setup(answer(timeline({ isComplete: false, topics: [topic('发版', [r1], { unreadable: 2 })] })))
    expand('发版')
    expect(screen.getByText('另有 2 条读不到')).toBeInTheDocument()
    expect(screen.getByText('有记忆文件读不出，时间线可能不全。')).toBeInTheDocument()
  })

  it('三条边界写在界面上', async () => {
    await setup(answer(timeline()))
    for (const text of [
      '升级前的改动没有记录，头几周主要是「新记」的点。',
      '每版最多留 8 个出处，更早的补证不全。',
      '会话标题由 DeepSeek Harness 提供，拿不到时只写日期。',
    ]) expect(screen.getByText(text)).toBeInTheDocument()
  })
})

describe('点一段看那一版', () => {
  it('历史版本：发 read-version 读内容，写变化原因、事实时间、出处会话（拿不到标题只写日期）', async () => {
    const read: Respond = c => (c.cmd === 'read-version'
      ? { ok: true, cmd: c.cmd, version: { status: 'found', versionId: 'v1', name: '发版检查', summary: '', content: '发版前跑 lint', tags: [] } }
      : { ok: true, cmd: c.cmd })
    const { gateway } = await setup(answer(timeline(), read))
    expand('发版')
    fireEvent.click(screen.getByRole('button', { name: `发版检查：${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)} 的版本` }))
    await act(async () => {})
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'read-version', memoryId: 'r1', layer: app, versionId: 'v1' })
    const panel = screen.getByRole('region', { name: '发版检查' })
    expect(panel).toHaveTextContent('发版前跑 lint')
    expect(panel).toHaveTextContent('改成跑 lint')
    expect(panel).toHaveTextContent('事实时间 2026-08')
    // 一版的出处会话是它最新的那个出处（同历史版本区）；宿主给不出标题，只写日期
    expect(panel).toHaveTextContent(`出处会话 ${day(NOW - 50 * DAY)}`)
  })

  it('当前版：照列表里的卡片写内容，出处会话写标题，「查看详情」打开这条的详情', async () => {
    const { gateway } = await setup(answer(timeline()))
    expand('发版')
    fireEvent.click(screen.getByRole('button', { name: `发版检查：当前版本，${day(NOW - 8 * DAY)} 起` }))
    const panel = screen.getByRole('region', { name: '发版检查' })
    expect(panel).toHaveTextContent('发版前跑 typecheck')
    expect(panel).toHaveTextContent('出处会话「讨论发版」')
    fireEvent.click(within(panel).getByRole('button', { name: '查看详情' }))
    await act(async () => {})
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'r1', layer: app })
  })

  it('旧版和当前版是同一个出处（点只画一次）：点开旧版照样写出处会话', async () => {
    const read: Respond = c => (c.cmd === 'read-version'
      ? { ok: true, cmd: c.cmd, version: { status: 'found', versionId: 'v1', name: '部署方式', summary: '', content: '用 rsync 部署', tags: [] } }
      : { ok: true, cmd: c.cmd })
    const shared = lane('p1', '部署方式', {
      changedAt: [NOW - 10 * DAY],
      segments: [
        { versionId: 'v1', startedAt: NOW - 30 * DAY, endedAt: NOW - 10 * DAY, reason: '换成 docker', source: { session: 's-c', at: NOW - 30 * DAY } },
        { startedAt: NOW - 10 * DAY, source: { session: 's-c', at: NOW - 30 * DAY } },
      ],
      anchors: [{ at: NOW - 30 * DAY, session: 's-c', change: 'create', isDreams: false }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [shared])] }), read))
    expand('部署')
    fireEvent.click(screen.getByRole('button', { name: `部署方式：${day(NOW - 30 * DAY)} – ${day(NOW - 10 * DAY)} 的版本` }))
    await act(async () => {})
    const panel = screen.getByRole('region', { name: '部署方式' })
    expect(panel).toHaveTextContent('用 rsync 部署')
    expect(panel).toHaveTextContent('出处会话「讨论发版」')
  })

  it('响应里没有每一版的出处（旧的响应形状）：退回这一版自己带的出处点，照样写出处会话', async () => {
    const legacy: TimelineLane = { ...r1, segments: r1.segments.map(({ source: _source, ...rest }) => rest) }
    const read: Respond = c => (c.cmd === 'read-version'
      ? { ok: true, cmd: c.cmd, version: { status: 'found', versionId: 'v1', name: '发版检查', summary: '', content: '发版前跑 lint', tags: [] } }
      : { ok: true, cmd: c.cmd })
    await setup(answer(timeline({ topics: [topic('发版', [legacy])] }), read))
    expand('发版')
    fireEvent.click(screen.getByRole('button', { name: `发版检查：当前版本，${day(NOW - 8 * DAY)} 起` }))
    expect(screen.getByRole('region', { name: '发版检查' })).toHaveTextContent('出处会话「讨论发版」')
    fireEvent.click(screen.getByRole('button', { name: `发版检查：${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)} 的版本` }))
    await act(async () => {})
    // v1 带着两个点（-60 天新记、-50 天补证），取这一版最新的那个
    expect(screen.getByRole('region', { name: '发版检查' })).toHaveTextContent(`出处会话 ${day(NOW - 50 * DAY)}`)
  })

  it('点出处的点：打开它所在的那一版', async () => {
    const { gateway } = await setup(answer(timeline()))
    expand('发版')
    fireEvent.click(screen.getByRole('button', { name: `状态变化 · ${day(NOW - 20 * DAY)}` }))
    await act(async () => {})
    expect(gateway.executed.at(-1)!.command).toMatchObject({ cmd: 'read-version', versionId: 'v2' })
  })

  it('补回的版本：读那一版，事实时间写原精度', async () => {
    const { gateway } = await setup(answer(timeline()))
    expand('发版')
    fireEvent.click(screen.getByRole('button', { name: '补回的状态，事实时间 2026-09' }))
    await act(async () => {})
    expect(gateway.executed.at(-1)!.command).toMatchObject({ cmd: 'read-version', memoryId: 'r1', versionId: 'rc1' })
    expect(screen.getByRole('region', { name: '发版检查' })).toHaveTextContent('想起来九月用过 jest')
  })
})

describe('读不到', () => {
  it('主题索引读不到：说明一句，先按类型列出', async () => {
    await setup(answer({ status: 'unreadable' }))
    expect(screen.getByText('主题索引读不到，时间线画不出来，先按类型列出。')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.querySelector('.pm-memgroup-title')?.textContent)).toEqual(['行为偏好', '事实与经验'])
  })
})
