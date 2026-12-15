// 记忆查看「时间线」（实验）：分组切换的第三格、主题收起和展开、范围和「只看变过的」、三种段和空档的画法、图例和摘要、
// 共用的顶轴和横向滚动、点一段进详情并定位、返回后筛选和位置照旧、索引读不到时退回按类型。对假网关断言画出什么、发了哪些命令。
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION, type LibraryView, type MemoryCard, type MemoryCommand, type MemoryCommandResult, type MemoryDetail, type Timeline, type TimelineLane, type TimelineTopic,
} from '../../src/gui/contract.ts'
import type { BorrowedSession, PluginConfig } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator, formatDay } from '../i18n.tsx'
import { zh } from '../locales.ts'
import { createNavStore } from '../nav.ts'
import { themeCss } from '../ui/theme.ts'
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
  id, name, segments: [{ startedAt: NOW - 100 * DAY }], gaps: [], changedAt: [], isHistoryComplete: true, ...patch,
})

/** 发版检查（r1）：旧版 v1 [-60, -40)，中间一段没有留存的版本，未核实的 v2 [-20, -10)，当前版从 -10 天起；变过三次（-40、-10，加 -2 天只追加的一次）。 */
const r1 = lane('r1', '发版检查', {
  segments: [
    { versionId: 'v1', startedAt: NOW - 60 * DAY, endedAt: NOW - 40 * DAY },
    { versionId: 'v2', startedAt: NOW - 20 * DAY, endedAt: NOW - 10 * DAY, kind: 'replaced' },
    { startedAt: NOW - 10 * DAY },
  ],
  gaps: [{ startedAt: NOW - 40 * DAY, endedAt: NOW - 20 * DAY }],
  changedAt: [NOW - 40 * DAY, NOW - 10 * DAY, NOW - 2 * DAY],
})

const topic = (name: string, lanes: TimelineLane[], patch: Partial<TimelineTopic> = {}): TimelineTopic =>
  ({ fileName: `${name}.md`, name, isUnsorted: false, lanes, unreadable: 0, ...patch })

function timeline(patch: Partial<Extract<Timeline, { status: 'ready' }>> = {}): Timeline {
  return {
    status: 'ready', isComplete: true,
    topics: [
      topic('发版', [
        r1,
        lane('r2', '发版分支'),
        lane('r3', '打标签', { changedAt: [NOW - 5 * DAY], isHistoryComplete: false, segments: [{ startedAt: NOW - 5 * DAY }] }),
        lane('r4', '发版通知', { changedAt: [NOW - 60 * DAY], segments: [{ versionId: 'w1', startedAt: NOW - 70 * DAY, endedAt: NOW - 60 * DAY }, { startedAt: NOW - 60 * DAY }] }),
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
  // 折叠状态同记忆页：放在页面那一层，打开详情、返回不丢
  const rendered = renderInShell(<LibraryTab nav={createNavStore()} scope={app} session={session} now={NOW} grouping={opts.grouping ?? timelineOn()} fold={new Map()} />, gateway)
  await act(async () => {})
  return rendered
}

const tab = (name: string) => screen.getByRole('tab', { name })
const toggle = (title: string) => screen.getByRole('button', { name: new RegExp(`^${title}\\d`) })
const laneNames = () => [...document.querySelectorAll('.pm-tl-lane-name')].map(n => n.textContent)
const expand = (title: string) => { fireEvent.click(toggle(title)) }
const segment = (name: string) => screen.getByRole('button', { name })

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
  it('主题默认收起，收起时只有变化时刻的竖线，读屏只念变化次数；展开后每条变过的记忆一行（默认只看变过的、90 天）', async () => {
    await setup(answer(timeline()))
    expect(toggle('发版')).toHaveAttribute('aria-expanded', 'false')
    // 发版里显示的三条（r1、r3、r4）：3 + 1 + 1 次变化
    const marks = screen.getByRole('img', { name: '「发版」里 5 次变化' })
    expect(marks.querySelectorAll('.pm-tl-mark')).toHaveLength(5)
    expect(marks.children).toHaveLength(5)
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

  it('只追加过、没有历史版本的记忆：有变化记录就算变过，「只看变过的」下照样出现', async () => {
    await setup(answer(timeline({ topics: [topic('部署', [lane('p1', '部署方式', { segments: [{ startedAt: NOW - 50 * DAY }], changedAt: [NOW - 3 * DAY] })])] })))
    expand('部署')
    expect(laneNames()).toEqual(['部署方式'])
  })

  it('一段时间里没有变过的记忆：说一句，并提示换范围或看全部', async () => {
    await setup(answer(timeline({ topics: [topic('发版', [lane('r2', '发版分支')])] })))
    expect(screen.getByText('这段时间里没有变过的记忆。可以换个范围，或关掉「只看变过的」。')).toBeInTheDocument()
  })

  it('历史读不全的泳道：默认筛选下也显示并标「部分历史读不到」，不说成没有变过', async () => {
    await setup(answer(timeline({ topics: [topic('部署', [lane('p1', '部署方式', { isHistoryComplete: false })])] })))
    expect(screen.queryByText(/没有变过的记忆/)).toBeNull()
    expand('部署')
    expect(within(screen.getByRole('listitem', { name: '部署方式' })).getByText('部分历史读不到')).toBeInTheDocument()
  })

  it('主题里有读不出的记忆、整份没读全：如实写出', async () => {
    await setup(answer(timeline({ isComplete: false, topics: [topic('发版', [r1], { unreadable: 2 })] })))
    expand('发版')
    expect(screen.getByText('另有 2 条读不到')).toBeInTheDocument()
    expect(screen.getByText('有记忆文件读不出，时间线可能不全。')).toBeInTheDocument()
  })
})

describe('段和空档的画法', () => {
  it('段只有三种：当前版本、旧版本、未核实；读屏念「记忆名，起止，状态」，未核实念「未核实」', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const row = screen.getByRole('listitem', { name: '发版检查' })
    const segments = within(row).getAllByRole('button')
    expect(segments.map(s => s.getAttribute('aria-label'))).toEqual([
      `发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`,
      `发版检查，${day(NOW - 20 * DAY)} – ${day(NOW - 10 * DAY)}，未核实`,
      `发版检查，${day(NOW - 10 * DAY)} 起，当前版本`,
    ])
    expect(segments.map(s => [...s.classList].find(c => c.startsWith('pm-tl-look--')))).toEqual(['pm-tl-look--old', 'pm-tl-look--replaced', 'pm-tl-look--current'])
  })

  it('不认识的版本种类按旧版本画', async () => {
    const odd = lane('p1', '部署方式', { changedAt: [NOW - 5 * DAY], segments: [{ versionId: 'v1', startedAt: NOW - 9 * DAY, endedAt: NOW - 5 * DAY, kind: 'from-the-future' }, { startedAt: NOW - 5 * DAY }] })
    await setup(answer(timeline({ topics: [topic('部署', [odd])] })))
    expand('部署')
    expect(segment(`部署方式，${day(NOW - 9 * DAY)} – ${day(NOW - 5 * DAY)}，旧版本`)).toHaveClass('pm-tl-look--old')
  })

  it('空档只有一种：一条细虚线，文字中性；图上没有出处点、空心点、补回的虚线条', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const row = screen.getByRole('listitem', { name: '发版检查' })
    expect(within(row).getByRole('img', { name: `这段时间没有单独留存的版本，${day(NOW - 40 * DAY)} – ${day(NOW - 20 * DAY)}` })).toHaveClass('pm-tl-gap')
    expect(document.querySelector('.pm-tl-anchor, .pm-tl-recovered, .pm-tl-mark--anchor, .pm-tl-mark--dreams')).toBeNull()
    expect(screen.getByText('细虚线：这段时间没有单独留存的版本。')).toBeInTheDocument()
  })

  it('两段时段重叠（整份还原后会出现）：照各自的起止画，不出负宽', async () => {
    const overlapping = lane('p1', '部署方式', {
      changedAt: [NOW - 20 * DAY, NOW - 15 * DAY],
      segments: [{ versionId: 'v2', startedAt: NOW - 25 * DAY, endedAt: NOW - 15 * DAY }, { versionId: 'v1', startedAt: NOW - 30 * DAY, endedAt: NOW - 20 * DAY }, { startedAt: NOW - 18 * DAY }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [overlapping])] })))
    expand('部署')
    const segments = within(screen.getByRole('listitem', { name: '部署方式' })).getAllByRole('button')
    expect(segments).toHaveLength(3)
    for (const s of segments) expect(parseFloat(s.style.width)).toBeGreaterThanOrEqual(0)
  })

  it('一段的时段完全落在另一段里：被包住的那段画在上层，点得到；最宽的那段不分层', async () => {
    // v-inner 排在前面，按文档顺序会被后画的 v-outer 盖住
    const nested = lane('p1', '部署方式', {
      changedAt: [NOW - 15 * DAY, NOW - 10 * DAY],
      segments: [{ versionId: 'v-inner', startedAt: NOW - 25 * DAY, endedAt: NOW - 15 * DAY }, { versionId: 'v-outer', startedAt: NOW - 30 * DAY, endedAt: NOW - 10 * DAY }, { startedAt: NOW - 10 * DAY }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [nested])] })))
    expand('部署')
    const [inner, outer] = within(screen.getByRole('listitem', { name: '部署方式' })).getAllByRole('button')
    expect(Number(inner!.style.zIndex)).toBeGreaterThan(Number(outer!.style.zIndex))
    expect(outer!.style.zIndex).toBe('')
  })

  it('很短的旧版紧挨着很长的当前版（短段靠最小宽度画出来，和当前版的起点几乎重合）：短段画在上层，点得到', async () => {
    // 当前版排在后面，按文档顺序会盖住只有几小时的旧版
    const short = lane('p1', '部署方式', {
      changedAt: [NOW - 60 * DAY + 5 * 3_600_000],
      segments: [{ versionId: 'v-short', startedAt: NOW - 60 * DAY, endedAt: NOW - 60 * DAY + 5 * 3_600_000 }, { startedAt: NOW - 60 * DAY + 5 * 3_600_000 }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [short])] })))
    expand('部署')
    const [old, current] = within(screen.getByRole('listitem', { name: '部署方式' })).getAllByRole('button')
    expect(Number(old!.style.zIndex)).toBeGreaterThan(Number(current!.style.zIndex))
    expect(current!.style.zIndex).toBe('')
  })

  it('三段宽窄不一：按画出来的宽度从宽到窄往上叠，越窄越在上层', async () => {
    const three = lane('p1', '部署方式', {
      changedAt: [NOW - 50 * DAY, NOW - 49 * DAY],
      segments: [{ versionId: 'v-mid', startedAt: NOW - 80 * DAY, endedAt: NOW - 50 * DAY }, { versionId: 'v-tiny', startedAt: NOW - 50 * DAY, endedAt: NOW - 49 * DAY }, { startedAt: NOW - 49 * DAY }],
    })
    await setup(answer(timeline({ topics: [topic('部署', [three])] })))
    expand('部署')
    const [mid, tiny, current] = within(screen.getByRole('listitem', { name: '部署方式' })).getAllByRole('button')
    expect(current!.style.zIndex).toBe('')
    expect(Number(mid!.style.zIndex)).toBeGreaterThan(0)
    expect(Number(tiny!.style.zIndex)).toBeGreaterThan(Number(mid!.style.zIndex))
  })

  it('图例三项，小样和条同一画法；图例左边一句摘要：同一次状态变化只数一次', async () => {
    await setup(answer(timeline()))
    const legend = screen.getByRole('list', { name: '图例' })
    expect([...legend.children].map(li => [li.textContent, li.querySelector('.pm-tl-swatch')!.className])).toEqual([
      ['当前版本', 'pm-tl-swatch pm-tl-look--current'],
      ['旧版本', 'pm-tl-swatch pm-tl-look--old'],
      ['未核实', 'pm-tl-swatch pm-tl-look--replaced'],
    ])
    // 90 天里变过的：发版检查 3 次、打标签 1 次、发版通知 1 次、数据库 1 次
    expect(screen.getByText('近 90 天有 4 条记忆变过，共 6 次。')).toBeInTheDocument()
    fireEvent.click(tab('全部'))
    expect(screen.getByText('一共有 4 条记忆变过，共 6 次。')).toBeInTheDocument()
  })

  it('一次状态变化：摘要写「1 条」「1 次」', async () => {
    await setup(answer(timeline({ topics: [topic('部署', [lane('p1', '部署方式', { changedAt: [NOW - 3 * DAY] })])] })))
    expect(screen.getByText('近 90 天有 1 条记忆变过，共 1 次。')).toBeInTheDocument()
  })

  it('颜色只用主题色一族的变量：旧版本浅底、斜纹色由主题色和面板底混出，换主题色时跟着换', () => {
    // 条带的规则里不写颜色字面量
    expect(timelineCss).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(/i)
    expect(timelineCss).toMatch(/\.pm-tl-look--current::before[^{]*\{[^}]*background: var\(--pm-accent\)/)
    expect(timelineCss).toMatch(/\.pm-tl-look--old::before[^{]*\{[^}]*border: 1px solid var\(--pm-accent\); background: var\(--pm-accent-faint\)/)
    expect(timelineCss).toMatch(/repeating-linear-gradient\(135deg, var\(--pm-accent-hatch\)/)
    // 两档混色定义在主题令牌那一层，引用的是同一层的 --pm-accent（大肥鱼、暗色都在这一层换主题色）
    expect(themeCss).toContain('--pm-accent-faint: color-mix(in srgb, var(--pm-accent) 15%, var(--pm-bg));')
    expect(themeCss).toContain('--pm-accent-hatch: color-mix(in srgb, var(--pm-accent) 50%, var(--pm-bg));')
  })
})

describe('顶轴和横向滚动', () => {
  it('所有行共用顶上一条时间轴：刻度在每月 1 日，右端写「现在」，读屏不念；每行下不再各写起止', async () => {
    await setup(answer(timeline()))
    expand('发版')
    const axes = document.querySelectorAll('.pm-tl-axis')
    expect(axes).toHaveLength(1)
    expect(axes[0]).toHaveAttribute('aria-hidden', 'true')
    const labels = [...axes[0]!.querySelectorAll('.pm-tl-tick')].map(el => el.textContent)
    expect(labels.at(-1)).toBe('现在')
    // 入选泳道最早的一刻是 -100 天（7 月 9 日，数据库那段的起点），到此刻（10 月 17 日）之间有三个月初
    expect(labels.slice(0, -1)).toEqual(['8 月 1 日', '9 月 1 日', '10 月 1 日'])
    expect(document.querySelector('.pm-tl-lane .pm-tl-ticks')).toBeNull()
  })

  it('横轴只按入选泳道各段的起止撑开：切到 30 天，段按实际跨度画', async () => {
    await setup(answer(timeline()))
    expand('发版')
    fireEvent.click(tab('30 天'))
    // 入选的发版检查、打标签、数据库里最早的一刻是数据库那段的起点（-100 天），横轴从那里画到此刻
    const v1 = segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)
    expect(parseFloat(v1.style.left)).toBeCloseTo(40)
    expect(parseFloat(v1.style.width)).toBeCloseTo(20)
  })

  it('所有泳道共用一个横向滚动区，条带一栏按天数撑开；打开时停在最近的一端', async () => {
    const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth')
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => 900 })
    try {
      await setup(answer(timeline()))
      expand('发版')
      expand('未整理')
      const charts = document.querySelectorAll<HTMLElement>('.pm-tl-chart')
      expect(charts).toHaveLength(1)
      for (const row of document.querySelectorAll('.pm-tl-lane')) expect(charts[0]!.contains(row)).toBe(true)
      // 横轴 100 天，每天 4px
      expect(charts[0]!.querySelector<HTMLElement>('.pm-tl-canvas')!.style.getPropertyValue('--pm-tl-min')).toBe('400px')
      expect(charts[0]!.scrollLeft).toBe(900)
      const rule = /\.pm-tl-chart \{([^}]*)\}/.exec(timelineCss)![1]!
      expect(rule).toContain('overflow-x: auto')
      expect(/\.pm-tl-name \{([^}]*)\}/.exec(timelineCss)![1]).toContain('position: sticky')
    } finally {
      if (width !== undefined) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', width)
    }
  })

  it('边界说明只留仍然成立的两条', async () => {
    await setup(answer(timeline()))
    expect([...screen.getByRole('list', { name: '时间线的边界' }).children].map(li => li.textContent)).toEqual([
      '细虚线：这段时间没有单独留存的版本。',
      '升级前的改动没有记录。',
    ])
  })
})

describe('点一段进详情', () => {
  const detailOf = (versions: MemoryDetail['history']['versions']): MemoryDetail => ({
    memory: cards[0]!, status: 'active', history: { versions, isComplete: true, gaps: [], currentStartedAt: NOW - 10 * DAY, anchors: [], sessionTitles: {} }, links: { edges: [], isComplete: true },
  })
  const v1 = { versionId: 'v1', startedAt: NOW - 60 * DAY, endedAt: NOW - 40 * DAY, reason: '改成跑 lint' }
  const withDetail: Respond = c => (c.cmd === 'memory-detail'
    ? { ok: true, cmd: c.cmd, detail: detailOf([v1]) }
    : c.cmd === 'read-version' ? { ok: true, cmd: c.cmd, version: { status: 'found', versionId: 'v1', name: '发版检查', summary: '', content: '发版前跑 lint', tags: [] } } : { ok: true, cmd: c.cmd })

  it('点旧版那一段：进这条记忆的详情，那一版展开、高亮；页面上没有原地弹出的版本面板', async () => {
    const { gateway } = await setup(answer(timeline(), withDetail))
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    expect(gateway.executed.map(e => e.command)).toContainEqual({ cmd: 'memory-detail', memoryId: 'r1', layer: app })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'read-version', memoryId: 'r1', layer: app, versionId: 'v1' })
    const row = screen.getByText('改成跑 lint').closest('li')!
    expect(row).toHaveClass('pm-flash')
    expect(within(row).getByText('发版前跑 lint')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '发版检查' })).toBeNull()
  })

  it('那一版已经不在历史列表里（被清理了）：照常打开详情，不高亮、不读哪一版', async () => {
    const gone: Respond = c => (c.cmd === 'memory-detail' ? { ok: true, cmd: c.cmd, detail: detailOf([{ ...v1, versionId: 'v0' }]) } : { ok: true, cmd: c.cmd })
    const { gateway } = await setup(answer(timeline(), gone))
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    expect(screen.getByRole('heading', { name: '发版检查' })).toBeInTheDocument()
    expect(document.querySelector('.pm-flash')).toBeNull()
    expect(gateway.executed.map(e => e.command.cmd)).not.toContain('read-version')
  })

  it('点当前版本那一段：就是进详情，不定位到哪一版', async () => {
    const { gateway } = await setup(answer(timeline(), withDetail))
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 10 * DAY)} 起，当前版本`)) })
    expect(gateway.executed.at(-1)!.command).toEqual({ cmd: 'memory-detail', memoryId: 'r1', layer: app })
    expect(document.querySelector('.pm-flash')).toBeNull()
  })

  /**
   * jsdom 不排版也不滚：记下每次 scrollIntoView 滚的是哪个元素、怎么对齐、当时那一行展开了没有；
   * 历史行收起时高 60px、展开后高 rowOpen，页面滚动区可见高 room（滚动区是时间线往上找到的第一个能纵向滚动的祖先）。
   */
  const watchScroll = (container: HTMLElement, { room, rowOpen }: { room: number; rowOpen: number }) => {
    container.style.overflowY = 'auto'
    Object.defineProperty(container, 'clientHeight', { configurable: true, value: room })
    const calls: { el: Element; block: ScrollLogicalPosition | undefined; isOpen: boolean }[] = []
    Element.prototype.scrollIntoView = vi.fn(function (this: Element, arg?: boolean | ScrollIntoViewOptions) {
      calls.push({ el: this, block: typeof arg === 'object' ? arg.block : undefined, isOpen: this.querySelector('.pm-history-body') !== null })
    })
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const height = this.classList.contains('pm-history-row') ? (this.querySelector('.pm-history-body') !== null ? rowOpen : 60) : 0
      return { left: 0, top: 0, width: 100, height, right: 100, bottom: height, x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    return calls
  }
  afterEach(() => { vi.restoreAllMocks(); delete (Element.prototype as Partial<Element>).scrollIntoView })

  it('点旧版那一段：展开的内容读到后，把整行（连同展开内容）再滚到中间，不让底部留在屏幕外', async () => {
    const { container } = await setup(answer(timeline(), withDetail))
    const calls = watchScroll(container, { room: 500, rowOpen: 200 })
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    const row = screen.getByText('改成跑 lint').closest('li')!
    expect(within(row).getByText('发版前跑 lint')).toBeInTheDocument()
    expect(calls.at(-1)).toEqual({ el: row, block: 'center', isOpen: true })
  })

  it('点旧版那一段：展开后整行比页面可见区还高，顶端对齐，从这一版的开头看起', async () => {
    const { container } = await setup(answer(timeline(), withDetail))
    const calls = watchScroll(container, { room: 150, rowOpen: 200 })
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    const row = screen.getByText('改成跑 lint').closest('li')!
    expect(calls.at(-1)).toEqual({ el: row, block: 'start', isOpen: true })
  })

  it('点旧版那一段进来后马上收起这一版：页面不再跟着滚', async () => {
    const { container } = await setup(answer(timeline(), withDetail))
    const calls = watchScroll(container, { room: 500, rowOpen: 200 })
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    const row = screen.getByText('改成跑 lint').closest('li')!
    expect(row).toHaveClass('pm-flash')
    const before = calls.length
    await act(async () => { fireEvent.click(within(row).getByRole('button', { expanded: true })) })
    expect(within(row).queryByText('发版前跑 lint')).toBeNull()
    expect(calls).toHaveLength(before)
  })

  it('点当前版本那一段：详情里「现行」那一行滚到可见，不播高亮', async () => {
    const { container } = await setup(answer(timeline(), withDetail))
    const calls = watchScroll(container, { room: 500, rowOpen: 200 })
    expand('发版')
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 10 * DAY)} 起，当前版本`)) })
    const current = screen.getByText('现行').closest('li')!
    expect(calls.map(c => [c.el, c.block])).toEqual([[current, 'center']])
    expect(document.querySelector('.pm-flash')).toBeNull()
  })

  it('从详情返回：时间范围、「只看变过的」、折叠、横向和纵向滚动位置都回到点进去之前', async () => {
    const { container } = await setup(answer(timeline(), withDetail))
    // 页面的纵向滚动区：时间线往上找到的第一个能纵向滚动的祖先
    container.style.overflowY = 'auto'
    fireEvent.click(tab('全部'))
    fireEvent.click(screen.getByRole('switch', { name: '只看变过的' }))
    expand('发版')
    const chart = document.querySelector<HTMLElement>('.pm-tl-chart')!
    chart.scrollLeft = 123
    container.scrollTop = 456
    await act(async () => { fireEvent.click(segment(`发版检查，${day(NOW - 60 * DAY)} – ${day(NOW - 40 * DAY)}，旧版本`)) })
    expect(document.querySelector('.pm-tl-chart')).toBeNull()
    // 详情页自己会滚回顶上；这里模拟它，返回后应复原
    container.scrollTop = 0
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '返回列表' })) })
    expect(tab('全部')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('switch', { name: '只看变过的' })).not.toBeChecked()
    expect(toggle('发版')).toHaveAttribute('aria-expanded', 'true')
    expect(toggle('未整理')).toHaveAttribute('aria-expanded', 'false')
    expect(document.querySelector<HTMLElement>('.pm-tl-chart')!.scrollLeft).toBe(123)
    expect(container.scrollTop).toBe(456)
  })
})

describe('读不到', () => {
  it('主题索引读不到：说明一句，先按类型列出', async () => {
    await setup(answer({ status: 'unreadable' }))
    expect(screen.getByText('主题索引读不到，时间线画不出来，先按类型列出。')).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.querySelector('.pm-memgroup-title')?.textContent)).toEqual(['行为偏好', '事实与经验'])
  })
})
