import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import {
  GUI_VIEW_VERSION, pendingItemKey,
  type AutoCheckupFrequency, type CheckupResult, type CheckupView, type HealthView, type LibraryView, type MemoryCommandResult, type PendingView, type Scope, RETENTION_MS,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { PROBE_INCOMPLETE, type MemoryGateway } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createNavStore, openMemoryPage, type NavTarget } from '../nav.ts'
import { gatewayViaChannel, gatewayViaCommand, memory, NOW, PING_OK, renderInShell } from '../test-utils.tsx'
import { slotCss } from '../styles.ts'
import { PanelShell } from '../ui/PanelShell.tsx'
import { FLASH_MS } from '../library/shared.tsx'
import { useCheckupRuns } from './runs.ts'
import { causeText } from './cause.ts'
import { CheckupPage } from './CheckupPage.tsx'
import { StatusCard, summarize } from '../settings/StatusCard.tsx'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
const DAY = 86_400_000
const HOUR = 3_600_000

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const g2 = memory({ id: 'g2', name: 'g2', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const a2 = memory({ id: 'a2', name: 'a2' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })

/** 夹具：全局和 app 之间一条冲突、两条全局记忆之间一条冲突、app 一条提升候选；建议整理 app 两条。 */
const items: PendingView['items'] = [
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: '全局和 app 说法相反', left: g1, right: a1 },
  { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c2', firstSeenAt: 2, summary: '两条全局记忆打架', left: g1, right: g2 },
  { kind: 'promote-candidate', level: 'your-call', decisionId: 'p1', firstSeenAt: 3, memory: a2 },
  { kind: 'advice', level: 'advice', type: 'stale', memories: [a1] },
  { kind: 'advice', level: 'advice', type: 'expired', memories: [a2] },
]
const KEY = {
  c1: pendingItemKey(items[0]!), c2: pendingItemKey(items[1]!), p1: pendingItemKey(items[2]!),
  stale: pendingItemKey(items[3]!), expired: pendingItemKey(items[4]!),
}
const TITLE = { c1: '全局和 app 说法相反', c2: '两条全局记忆打架', p1: '这条适合所有项目', stale: '很久没确认', expired: '已过有效期' }

const pending: PendingView = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', typeLabels: {}, items }
const library: LibraryView = {
  version: GUI_VIEW_VERSION, memoryRoot: '/h/memories', directoryIssues: [],
  layers: [{ layer: GLOBAL, items: [g1, g2] }, { layer: APP, items: [a1, a2] }, { layer: BLOG, items: [b1] }],
}

type Deductions = HealthView['layers'][number]['deductions']
const NO_DEDUCTIONS: Deductions = { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } }

function healthScope(scope: Scope, total: number, overrides: Partial<HealthView['layers'][number]> = {}): HealthView['layers'][number] {
  return {
    layer: scope, totalMemories: total, score: 90, tier: 'green', gate: { secret: false }, issues: [],
    lastCheckupAt: NOW - DAY, ignored: [], deductions: NO_DEDUCTIONS, ...overrides,
  }
}
function health({ governanceEnabled = true, app = {} }: { governanceEnabled?: boolean; app?: Partial<HealthView['layers'][number]> } = {}): HealthView {
  return { version: GUI_VIEW_VERSION, governanceEnabled, layers: [healthScope(GLOBAL, 2), healthScope(APP, 2, app), healthScope(BLOG, 1)] }
}

type ScopeEntry = CheckupView['scopes'][number]
function result(overrides: Partial<CheckupResult> = {}): CheckupResult {
  return { checkupId: 'ck1', by: 'manual', completedAt: NOW - HOUR, added: { keys: [], pending: 0, advice: 0 }, notes: [], ...overrides }
}
/** 体检视图夹具：每个范围默认普通职责、仅手动、昨天体检过；scopes 按范围键（global 或项目路径）覆盖字段。 */
function checkups({ all = 'manual', scopes = {}, allResult = null, governanceEnabled = true }: {
  all?: AutoCheckupFrequency
  scopes?: Record<string, Partial<ScopeEntry>>
  allResult?: CheckupResult | null
  governanceEnabled?: boolean
} = {}): CheckupView {
  const entry = (scope: Scope): ScopeEntry => ({
    checkupDuty: 'full', scope, isCheckable: true, frequency: all, isOwn: false, lastCheckupAt: NOW - DAY, nextCheckupAt: null, isDue: false,
    isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
    ...scopes[scope.kind === 'global' ? 'global' : scope.workspacePath],
  })
  return { version: GUI_VIEW_VERSION, governanceEnabled, defaultFrequency: all, allResult, model: null, scopes: [entry(GLOBAL), entry(APP), entry(BLOG)] }
}

const views = { pending, library, health: health(), checkups: checkups() }

/** 打开记忆页：给范围就落在它的记忆体检视图（概览卡在那一页）。 */
function open(target: NavTarget | Scope = APP, init: FakeGatewayInit = {}) {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, 'view' in target ? target : { view: 'checkup', scope: target })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { ...views, ...init.views } })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}

/** 体检页的概览卡。 */
const card = () => document.querySelector<HTMLElement>('.pm-summary')!
const cardTitle = () => card().querySelector<HTMLElement>('.pm-summary-title')!
/** 概览卡标题下的小字，一行一项。 */
const lines = () => [...card().querySelectorAll('p')].map(p => p.textContent)
/** 概览卡的标题和小字。 */
const live = () => card().querySelector<HTMLElement>('[aria-live]')!
/** 顶部概况的健康分格。 */
const healthCell = () => document.querySelector<HTMLElement>('.pm-overview-cell .pm-overview-body')!
const rail = () => within(screen.getByRole('navigation', { name: '范围' }))
const pick = (name: string) => { fireEvent.click(rail().getByRole('button', { name: new RegExp(`^${name}`) })) }
const tab = (name: RegExp) => screen.getByRole('tab', { name })
const panel = () => screen.getByRole('tabpanel')
const rowOf = (title: string) => within(panel()).getByText(title).closest<HTMLElement>('.pm-pending-row')!
const isNew = (title: string) => within(rowOf(title)).queryByText('新') !== null
/** 组里卡片标题的顺序。 */
const groupTitles = (group: string) => {
  const section = within(panel()).getByRole('heading', { level: 2, name: new RegExp(`^${group}`) }).closest('section')!
  return [...section.querySelectorAll('.pm-pending-row')].map(row => row.querySelector('h3')?.textContent)
}

function deferred() {
  let resolve!: (r: MemoryCommandResult) => void
  const promise = new Promise<MemoryCommandResult>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

/** 体检页「需要你决策的事」那一块。 */
const decisions = () => within(panel()).getByRole('region', { name: /^需要你决策的事/ })
/** 一档的档名行（整行是按钮）。 */
const tierRow = (name: string) => within(decisions()).getByRole('button', { name: new RegExp(`^${name}`) })
/** 「需要你决策的事」里卡片标题的顺序（只有展开的档出卡）。 */
const decisionTitles = () => [...decisions().querySelectorAll('.pm-pending-row')].map(row => row.querySelector('h3')?.textContent)

describe('概览卡：上次体检后的新增和改动', () => {
  it('没开梦境：写「之后有 N 条新增或改动」；0 不写', () => {
    const { gateway } = open(APP, { views: { health: health({ app: { changedSinceCheckup: 3 } }) } })
    expect(lines()).toEqual(['查了 2 条记忆·之后有 3 条新增或改动'])
    act(() => { gateway.setView('health', health({ app: { changedSinceCheckup: 0 } })) })
    expect(lines()).toEqual(['查了 2 条记忆'])
  })
})

describe('这个项目没有记忆', () => {
  /** app 没有可体检的记忆：体检视图标成不可体检，健康视图不列它，记忆查看里一条也没有。 */
  function emptyApp(overrides: Partial<ScopeEntry> = {}) {
    const base = health()
    return {
      library: { ...library, layers: library.layers.map(l => (l.layer.kind === 'workspace' && l.layer.workspacePath === '/w/app' ? { ...l, items: [] } : l)) },
      health: { ...base, layers: base.layers.filter(l => l.layer.kind === 'global' || l.layer.workspacePath !== '/w/app') },
      checkups: checkups({ scopes: { '/w/app': { isCheckable: false, lastCheckupAt: null, ...overrides } } }),
      pending: { ...pending, items: items.filter(item => item.kind === 'conflict-horizontal' && item.decisionId === 'c2') },
    }
  }

  it('概览卡只写一句「这个项目暂时没有记忆，没有可体检的内容。」，不出需要你决策的事、健康分明细', () => {
    open(APP, { views: emptyApp() })
    expect(cardTitle()).toHaveTextContent(/^这个项目暂时没有记忆，没有可体检的内容。$/)
    expect(lines()).toEqual([])
    expect(within(panel()).queryByRole('region', { name: /^需要你决策的事/ })).toBeNull()
    expect(within(panel()).queryByRole('region', { name: '健康分明细' })).toBeNull()
  })

  it('这个项目有待处理的事（比如一个读不出的文件）：需要你决策的事照常出', () => {
    const views = emptyApp()
    const unreadable: PendingView['items'][number] = { kind: 'unreadable-file', level: 'your-call', layer: APP, filePath: '/h/memories/app/bad.md', relativePath: 'bad.md', error: 'bad yaml' }
    open(APP, { views: { ...views, pending: { ...pending, items: [unreadable] } } })
    expect(cardTitle()).toHaveTextContent(/^这个项目暂时没有记忆，没有可体检的内容。$/)
    expect(tierRow('需处理')).toBeInTheDocument()
  })

  it('最后一件处理完、待处理里没有这个项目的事了：需要你决策的事留到离开（结果行和撤销不跟着消失）', () => {
    const views = emptyApp()
    const unreadable: PendingView['items'][number] = { kind: 'unreadable-file', level: 'your-call', layer: APP, filePath: '/h/memories/app/bad.md', relativePath: 'bad.md', error: 'bad yaml' }
    const { gateway } = open(APP, { views: { ...views, pending: { ...pending, items: [unreadable] } } })
    act(() => { gateway.setView('pending', { ...pending, items: [] }) })
    expect(within(panel()).getByRole('region', { name: /^需要你决策的事/ })).toBeInTheDocument()
  })

  it('目录里还有文件（坏文件也算有）或记忆目录列不出、只是没有能显示的记忆：不当成没有记忆', () => {
    const views = emptyApp({ isCheckable: true })
    open(APP, { views })
    expect(cardTitle()).not.toHaveTextContent('暂时没有记忆')
    expect(healthCell()).not.toHaveTextContent('暂无记忆')
  })

  it('记忆目录列不出（体检视图里有、健康视图里没有）：标题写「读不到体检数据」，顶部健康分格写「读不到」，不写「正在读取」「还没体检过」', () => {
    open(APP, { views: emptyApp({ isCheckable: true }) })
    expect(cardTitle()).toHaveTextContent(/^读不到体检数据$/)
    expect(healthCell()).toHaveTextContent(/^读不到$/)
    expect(card()).not.toHaveTextContent('正在读取')
    expect(healthCell()).not.toHaveTextContent('还没体检过')
  })
})

describe('概览卡：「全部」', () => {
  it('写一句「立即体检会逐个检查…」；不打总分，不出健康分明细', () => {
    open({ view: 'checkup', scope: { kind: 'all' } })
    expect(card()).toHaveTextContent('立即体检会逐个检查全局记忆和 2 个项目的记忆。')
    expect(card()).not.toHaveTextContent(/\d+ 分/)
    expect(within(panel()).queryByRole('region', { name: '健康分明细' })).toBeNull()
  })
})

describe('健康分明细', () => {
  const box = () => within(panel()).getByRole('region', { name: '健康分明细' })

  it('一行写分数和「共扣 N 分」，点开只列扣分不为 0 的项，写扣几分和包括哪些问题', () => {
    const deductions: Deductions = {
      rule: { points: 3.5, types: ['expired', 'bloat'] },
      content: { points: 0, types: [] },
      freshness: { points: 2, types: ['stale'] },
    }
    open(APP, { views: { health: health({ app: { deductions, score: 94.5 } }) } })
    const toggle = within(box()).getByRole('button')
    expect(toggle).toHaveTextContent(/^95 分共扣 5\.5 分$/)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(box()).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '规则检查扣 3.5 分：已过有效期、内容过长',
      '新鲜度扣 2 分：很久没确认',
    ])
  })

  it('三项都是 0：分数行写「没有扣分」，没有补充说明可列时这一行不能展开，「没有扣分」只出现一次', () => {
    open(APP)
    expect(box().querySelector('.pm-health-row')).toHaveTextContent(/^90 分没有扣分$/)
    expect(within(box()).queryByRole('button')).toBeNull()
    expect(within(box()).queryByRole('list')).toBeNull()
    expect(box().textContent!.split('没有扣分')).toHaveLength(2)
  })

  it('第一次体检没查完：明细写「体检查完后打分」', () => {
    const lastResult = { checkupId: 'ck1', by: 'manual' as const, completedAt: NOW - HOUR, added: { keys: [], pending: 0, advice: 0 }, notes: [{ code: 'model-unavailable' as const }] }
    const views = { health: health({ app: { lastCheckupAt: null } }), checkups: checkups({ scopes: { '/w/app': { lastCheckupAt: null, lastResult } } }) }
    open(APP, { views })
    expect(box()).toHaveTextContent(/^健康分明细体检查完后打分$/)
    expect(within(box()).queryByRole('button')).toBeNull()
  })

  it('开了梦境、只有梦境里的体检查成过：照常写分数、能展开；梦境也没查成过时写还没体检过', () => {
    const dreams = { enabled: true, isOwn: false, run: { state: 'completed' as const, at: NOW - HOUR } }
    const dreamsOnly = (dreamsCheckedAt: number | undefined) => checkups({ scopes: { '/w/app': { checkupDuty: 'dreams', dreams, dreamsCoverage: 'ok', lastCheckupAt: null, ...(dreamsCheckedAt === undefined ? {} : { dreamsCheckedAt }) } } })
    const { gateway } = open(APP, { views: { health: health({ app: { lastCheckupAt: null } }), checkups: dreamsOnly(NOW - HOUR) } })
    expect(within(box()).getByRole('button')).toHaveTextContent(/^90 分没有扣分$/)
    act(() => { gateway.setView('checkups', dreamsOnly(undefined)) })
    expect(box()).toHaveTextContent('还没体检过，体检后打分')
    expect(within(box()).queryByRole('button')).toBeNull()
  })

  it('健康分明细和需要你决策的事的档名行是同一个分档行：能展开的带同一个箭头；有密钥不能展开的一行不是按钮、没有箭头', () => {
    const deductions: Deductions = { ...NO_DEDUCTIONS, freshness: { points: 2, types: ['stale'] } }
    const { gateway } = open(APP, { views: { health: health({ app: { deductions } }) } })
    const healthRow = () => box().querySelector<HTMLElement>('.pm-disclosure')!
    for (const row of [healthRow(), tierRow('需处理')]) {
      expect(row).toHaveClass('pm-disclosure--row')
      expect(row.querySelector('.pm-disclosure-chevron')).not.toBeNull()
    }
    act(() => { gateway.setView('health', health({ app: { score: null, gate: { secret: true } } })) })
    expect(healthRow().tagName).toBe('DIV')
    expect(healthRow()).not.toHaveClass('pm-disclosure--toggle')
    expect(healthRow().querySelector('.pm-disclosure-chevron')).toBeNull()
  })

  it('有密钥不打分：写「暂不打分 · 密钥处理后恢复」，不能展开', () => {
    open(APP, { views: { health: health({ app: { score: null, gate: { secret: true } } }) } })
    expect(box()).toHaveTextContent(/暂不打分\s*密钥处理后恢复/)
    expect(within(box()).queryByRole('button')).toBeNull()
  })
})

describe('需要你决策的事', () => {
  it('只列来源是体检的；三档各一行，默认收起，写档名、件数和一句概括；件数为 0 的档不出', () => {
    open(APP)
    expect(decisions()).toHaveTextContent('点开直接处理，和待处理是同一份')
    expect(tierRow('需处理')).toHaveAttribute('aria-expanded', 'false')
    expect(tierRow('需处理')).toHaveTextContent(/^需处理2\s*1 处记忆矛盾、1 条适合提升为全局$/)
    expect(tierRow('建议关注')).toHaveTextContent(/^建议关注2\s*1 条很久没确认、1 条已过有效期$/)
    expect(within(decisions()).queryByRole('button', { name: /^严重/ })).toBeNull()
    expect(decisionTitles()).toEqual([])
  })

  it('点开一档在原位出卡，和待处理是同一张卡；再点收起', () => {
    open(APP)
    fireEvent.click(tierRow('需处理'))
    expect(tierRow('需处理')).toHaveAttribute('aria-expanded', 'true')
    expect(decisionTitles()).toEqual([TITLE.c1, TITLE.p1])
    fireEvent.click(tierRow('需处理'))
    expect(decisionTitles()).toEqual([])
  })

  it('每档先露 5 张，其余收进「展开其余 N 条」', () => {
    const many: PendingView['items'] = Array.from({ length: 7 }, (_, i) => ({ kind: 'advice', level: 'advice', type: 'stale', memories: [memory({ id: `s${i}`, name: `s${i}` })] }))
    open(APP, { views: { pending: { ...pending, items: many } } })
    fireEvent.click(tierRow('建议关注'))
    expect(decisionTitles()).toHaveLength(5)
    expect(within(decisions()).getByRole('button', { name: '展开其余 2 条' })).toBeInTheDocument()
  })

  it('三档都空：整块写一行「没有要你决定的事」', () => {
    open(APP, { views: { pending: { ...pending, items: [] } } })
    expect(decisions()).toHaveTextContent('没有要你决定的事')
    expect(within(decisions()).queryAllByRole('button')).toEqual([])
  })

  it('「全部」：每档右侧按范围列件数', () => {
    open({ view: 'checkup', scope: { kind: 'all' } })
    expect(tierRow('需处理')).toHaveTextContent(/全局记忆 2 件、app 2 件$/)
  })

  it('展开显示过的卡记已读：换范围再回来，待处理里不再标「新」', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    fireEvent.click(tierRow('需处理'))
    expect(within(decisions()).getByText(TITLE.p1).closest('.pm-pending-row')).toHaveTextContent('新')
    pick('全局记忆')
    pick('app')
    fireEvent.click(tab(/^待处理/))
    expect(isNew(TITLE.p1)).toBe(false)
  })

  it('收着的档里的卡不算显示过：换范围再回来，待处理里仍标「新」', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    pick('全局记忆')
    pick('app')
    fireEvent.click(tab(/^待处理/))
    expect(isNew(TITLE.p1)).toBe(true)
  })

  it('点开任一档算看过这次结果：离开再回来不再写新增；没点开的还写', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('新增 1 件待处理')
    fireEvent.click(tierRow('建议关注'))
    expect(live()).toHaveTextContent('新增 1 件待处理')
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('体检完成')
    expect(live()).not.toHaveTextContent('新增')
  })
})

describe('自动体检菜单靠近视口底边', () => {
  /** 所有元素都量在同一处：按钮顶边离视口底边 fromBottom 像素；菜单内容高 contentHeight。 */
  function place(fromBottom: number, contentHeight: number) {
    const top = window.innerHeight - fromBottom
    const rect = { top, bottom: top + 28, left: 900, right: 1000, width: 100, height: 28, x: 900, y: top }
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({ ...rect, toJSON: () => rect } as DOMRect)
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(contentHeight)
  }
  const menu = () => screen.getByRole('menu')
  const autoButton = () => screen.getByRole('button', { name: /自动体检：/ })

  it('下方放不下整张菜单、上方更宽：往上开，最高到视口顶边，不滚动页面', () => {
    open(APP)
    place(40, 240)
    fireEvent.click(autoButton())
    expect(menu()).toHaveClass('pm-auto-menu--up')
    expect(menu().style.maxHeight).toBe(`${window.innerHeight - 40 - 4 - 8}px`)
  })

  it('下方放得下：照旧往下开，最高到视口底边', () => {
    open(APP)
    place(400, 240)
    fireEvent.click(autoButton())
    expect(menu()).not.toHaveClass('pm-auto-menu--up')
    expect(menu().style.maxHeight).toBe(`${400 - 8}px`)
  })

  it('往上开的样式：菜单底边贴在按钮上方', () => {
    expect(slotCss('page')).toMatch(/\.pm-auto-menu--up \{[^}]*top: auto;[^}]*bottom: calc\(100% \+ 4px\)/)
  })
})

describe('体检在配置文件里关闭', () => {
  it('项目、「全部」都只出一张写明关闭的卡，没有体检按钮', () => {
    open(APP, { views: { health: health({ governanceEnabled: false }), checkups: checkups({ governanceEnabled: false, all: 7 }) } })
    expect(cardTitle()).toHaveTextContent(/^体检已在配置文件里关闭$/)
    expect(within(panel()).queryByRole('button')).toBeNull()
    pick('总览')
    expect(cardTitle()).toHaveTextContent(/^体检已在配置文件里关闭$/)
  })
})

describe('概览卡：进行中', () => {
  it('本窗口发起的：标题写正在体检谁，小字写可以先做别的；这块带 aria-live', async () => {
    const run = deferred()
    open(APP, { respond: () => run.promise })
    expect(live()).toHaveAttribute('aria-live', 'polite')
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    expect(live()).toHaveTextContent(/^正在体检 app 的记忆可以先做别的，做完在这里写结果。$/)
    await act(async () => { run.resolve({ ok: true, cmd: 'scan' }) })
    expect(live()).not.toHaveTextContent('正在体检')
  })

  it('自动体检或别的窗口在查（视图里进行中）：同样写；「总览」写正在体检谁；本窗口发起「总览」写全部记忆', () => {
    const { gateway } = open(GLOBAL, { views: { checkups: checkups({ scopes: { global: { isInProgress: true } } }) } })
    expect(live()).toHaveTextContent(/^正在体检全局记忆可以先做别的，做完在这里写结果。$/)
    pick('总览')
    // 只有一处在查：总览的标题照旧，另起一行说正在体检谁
    expect(cardTitle()).toHaveTextContent(/^最近一次体检/)
    expect(lines()[0]).toBe('正在体检全局记忆')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isInProgress: true } } })) })
    expect(lines()[0]).toBe('正在体检 app 的记忆')
  })

  it('范围被记忆梦境占着（视图里进行中、梦境正在运行）：写「记忆梦境正在运行」，不写正在体检', () => {
    const dreams = { enabled: true, isOwn: false, run: { state: 'running' as const, at: NOW } }
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { isInProgress: true, dreams } } }) } })
    expect(live()).toHaveTextContent('记忆梦境正在运行')
    expect(live()).not.toHaveTextContent('正在体检')
  })

  it('本窗口发起「总览」：写「正在体检全部记忆」', () => {
    const run = deferred()
    open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => run.promise })
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    expect(live()).toHaveTextContent(/^正在体检全部记忆可以先做别的，做完在这里写结果。/)
  })
})

describe('概览卡：体检完成', () => {
  it('写新增几件待处理、几件建议关注（链接），用量；说明各占一行；分批检查没有要用户知道的后果，不写', () => {
    const last = result({
      added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 }, usageTokens: 3120,
      notes: [{ code: 'semantic-batched' }, { code: 'baseline-truncated' }],
    })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    expect(cardTitle()).toHaveTextContent(/^体检完成$/)
    expect(lines()).toEqual([
      '查了 2 条记忆·新增 1 件待处理 ›·新增 1 件建议关注 ›·用了约 3,120 token',
      '指令文件未读全或规则超过发送上限，只对照了其中一部分。',
    ])
    expect(within(live()).getByRole('button', { name: '新增 1 件待处理 ›' })).toBeInTheDocument()
  })

  it('选的模型用不了、这次改用默认模型：单独一行说明', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ by: 'auto', modelFallback: { reason: 'model-gone' } }) } } }) } })
    const rows = [...live().querySelectorAll('p')].map(p => p.textContent)
    expect(rows.slice(1)).toEqual(['选的模型现在用不了，这次改用了默认模型。'])
    expect(createTranslator(en)('checkup.result.note.modelFallback')).toBe('The chosen model is unavailable right now, so this checkup used the default model.')
  })

  it('为 0 的段省略，都为 0 写「没有发现新问题」；宿主没报用量不写；自动体检写「自动体检完成」', () => {
    const { gateway } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ added: { keys: [KEY.expired], pending: 0, advice: 1 } }) } } }) } })
    expect(cardTitle()).toHaveTextContent(/^体检完成$/)
    expect(lines()).toEqual(['查了 2 条记忆·新增 1 件建议关注 ›'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', by: 'auto' }) } } })) })
    expect(cardTitle()).toHaveTextContent(/^自动体检完成$/)
    expect(lines()).toEqual(['查了 2 条记忆·没有发现新问题'])
  })

  it('内容检查没做完、模型用不了：说明写原因', () => {
    const last = result({
      notes: [
        { code: 'semantic-failed', cause: { kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429' } },
        { code: 'model-unavailable', cause: { kind: 'model-error', hostCode: 'ACCOUNT_SIGN_IN_REQUIRED' } },
      ],
    })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    const rows = [...live().querySelectorAll('p')].map(p => p.textContent)
    // 内容检查没做成：不写查了几条，也不说没有发现新问题
    expect(rows).toEqual([
      '内容检查没有完成（请求太频繁，被限流了），这次只更新了规则检查。',
      '内容检查没有做：模型现在用不了（账号没登录），这次只更新了规则检查。',
    ])
  })

  it('读取指令文件失败：手动、自动体检都说一句，有原因时放进 title', () => {
    const MISSING = '这次没能读取指令文件，没有检查记忆和它的冲突。'
    const notes: CheckupResult['notes'] = [{ code: 'baseline-missing', cause: { kind: 'error', message: 'EACCES: permission denied' } }]
    const { gateway } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ by: 'auto', notes }) } } }) } })
    const missing = () => within(live()).getByText(MISSING)
    expect(lines()).toEqual(['查了 2 条记忆·没有发现新问题', MISSING])
    expect(missing()).toHaveAttribute('title', 'EACCES: permission denied')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', notes: [{ code: 'baseline-missing' }] }) } } })) })
    expect(lines()).toEqual(['查了 2 条记忆·没有发现新问题', MISSING])
    expect(missing()).not.toHaveAttribute('title')
    // 「全部」体检里几个项目都读不到（原因各不相同）：只说一句，title 取第一个原因
    const twice: CheckupResult['notes'] = [{ code: 'baseline-missing', cause: { kind: 'error', message: 'EACCES' } }, { code: 'baseline-missing', cause: { kind: 'error', message: 'EIO' } }]
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck3', notes: twice }) } } })) })
    expect(lines()).toEqual(['查了 2 条记忆·没有发现新问题', MISSING])
    expect(missing()).toHaveAttribute('title', 'EACCES')
  })

  it('看过这个范围的处理视图后，离开再回来不再写新增；没看过处理视图的还写', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    const { nav } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } })
    expect(live()).toHaveTextContent('新增 1 件待处理')
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('新增 1 件待处理')
    act(() => { nav.update({ view: 'todo' }) })
    // 同一个范围里待处理 → 记忆查看 → 记忆体检不算离开
    fireEvent.click(tab(/记忆查看/))
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('新增 1 件待处理')
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('新增 1 件待处理')
    pick('全局记忆')
    pick('app')
    expect(cardTitle()).toHaveTextContent(/^体检完成$/)
    expect(lines()).toEqual(['查了 2 条记忆'])
  })

  it('本窗口正在体检这个范围时去待处理不算看过上次结果；体检设置关了也不记', () => {
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    const run = deferred()
    const withLast = { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) }
    open(APP, { views: withLast, respond: () => run.promise })
    fireEvent.click(screen.getByRole('button', { name: /立即体检/ }))
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    pick('全局记忆')
    pick('app')
    expect(live()).toHaveTextContent('正在体检 app 的记忆')
    cleanup()
    open({ view: 'todo', scope: APP }, { views: { ...withLast, health: health({ governanceEnabled: false }), checkups: checkups({ governanceEnabled: false, scopes: { '/w/app': { lastResult: last } } }) } })
    pick('全局记忆')
    pick('app')
    cleanup()
    open(APP, { views: withLast })
    expect(live()).toHaveTextContent('新增 1 件待处理')
  })
})

describe('「新」', () => {
  const last = result({ added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 } })
  const withResult = { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } }

  it('最近一次体检新增的条目带「新」、排在组内最前；同一范围里切视图仍在，换范围再回来就不再标', () => {
    open({ view: 'todo', scope: APP }, withResult)
    expect(groupTitles('需处理')).toEqual([TITLE.p1, TITLE.c1])
    expect(groupTitles('建议关注')).toEqual([TITLE.expired, TITLE.stale])
    expect(isNew(TITLE.p1)).toBe(true)
    expect(isNew(TITLE.expired)).toBe(true)
    expect(isNew(TITLE.c1)).toBe(false)
    fireEvent.click(tab(/记忆查看/))
    fireEvent.click(tab(/处理/))
    expect(isNew(TITLE.p1)).toBe(true)
    expect(groupTitles('需处理')).toEqual([TITLE.p1, TITLE.c1])
    pick('全局记忆')
    pick('app')
    expect(isNew(TITLE.p1)).toBe(false)
    expect(groupTitles('需处理')).toEqual([TITLE.c1, TITLE.p1])
  })

  it('一条新条目在「总览」里也标；在哪里显示过都算', () => {
    open({ view: 'todo', scope: { kind: 'all' } }, withResult)
    expect(isNew(TITLE.p1)).toBe(true)
    pick('app')
    expect(isNew(TITLE.p1)).toBe(false)
  })

  it('浏览器本地存储不可用时照常显示「新」', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
    open({ view: 'todo', scope: APP }, withResult)
    expect(isNew(TITLE.p1)).toBe(true)
    fireEvent.click(tab(/记忆体检/))
    expect(live()).toHaveTextContent('体检完成')
  })

  it('本地记录只留体检视图里还在的那几次体检', () => {
    const { gateway } = open({ view: 'todo', scope: APP }, withResult)
    const stored = () => JSON.parse(localStorage.getItem('dsh-plastic-memory.gui.checkupSeen')!) as { checkups: Array<{ id: string }> }
    expect(stored().checkups.map(c => c.id)).toEqual(['ck1'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck2', added: { keys: [KEY.c1], pending: 1, advice: 0 } }) } } })) })
    expect(stored().checkups.map(c => c.id)).toEqual(['ck2'])
  })
})

describe('概览卡：新增的链接', () => {
  const last = result({ added: { keys: [KEY.p1, KEY.expired], pending: 1, advice: 1 } })
  const withResult = { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: last } } }) } }

  it('「新增 N 条等你决定 ›」切到处理视图，第一条带「新」的条目滚到视野中间、闪一次并接住焦点', () => {
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 件待处理 ›' }))
    expect(tab(/处理/)).toHaveAttribute('aria-selected', 'true')
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash')
    expect(rowOf(TITLE.p1)).toHaveFocus()
    expect(scroll).toHaveBeenCalledWith({ block: 'center' })
  })

  it('「新增 N 件建议关注 ›」跳到建议关注里第一条带「新」的', () => {
    Element.prototype.scrollIntoView = vi.fn()
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 件建议关注 ›' }))
    expect(rowOf(TITLE.expired)).toHaveClass('pm-flash')
  })

  it('系统减弱动态效果时不闪，改成焦点描边', () => {
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }))
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 件待处理 ›' }))
    expect(rowOf(TITLE.p1)).not.toHaveClass('pm-flash')
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash-ring')
    expect(rowOf(TITLE.p1)).toHaveFocus()
  })

  it('减弱动态效果时描边跟着焦点走：闪烁时长过了仍在，焦点离开才去掉', () => {
    vi.useRealTimers()
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(NOW)
    Element.prototype.scrollIntoView = vi.fn()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' }))
    open(APP, withResult)
    fireEvent.click(within(live()).getByRole('button', { name: '新增 1 件待处理 ›' }))
    act(() => { vi.advanceTimersByTime(FLASH_MS + 100) })
    expect(rowOf(TITLE.p1)).toHaveFocus()
    expect(rowOf(TITLE.p1)).toHaveClass('pm-flash-ring')
    act(() => { tab(/^待处理/).focus() })
    expect(rowOf(TITLE.p1)).not.toHaveClass('pm-flash-ring')
  })

  it('项目体检顺带发现的全局新增另写「全局记忆新增 N 条 ›」，点了切到全局并看到这条带「新」', () => {
    Element.prototype.scrollIntoView = vi.fn()
    const withGlobal = result({ added: { keys: [], pending: 0, advice: 0 }, globalAdded: { keys: [KEY.c2], pending: 1, advice: 0 } })
    const { nav } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: withGlobal } } }) } })
    expect(lines()).toEqual(['查了 2 条记忆·全局记忆新增 1 条 ›'])
    expect(within(panel()).queryByText(TITLE.c2)).toBeNull()
    fireEvent.click(within(live()).getByRole('button', { name: '全局记忆新增 1 条 ›' }))
    expect(nav.get().scope).toEqual(GLOBAL)
    expect(isNew(TITLE.c2)).toBe(true)
    expect(rowOf(TITLE.c2)).toHaveClass('pm-flash')
  })
})

describe('概览卡：自动体检没做完、模型用不了', () => {
  it('没做完写原因和什么时候再试；连续失败到上限时写「下次 {时间}」', () => {
    const { gateway } = open(APP, {
      views: { checkups: checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure: { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 Too Many Requests' } } } } }) },
    })
    expect(live()).toHaveTextContent(/^自动体检没做完请求太频繁，被限流了，10 月 17 日 11:00 后再试。$/)
    expect(live().querySelector('p')).toHaveAttribute('title', '429 Too Many Requests')
    act(() => {
      gateway.setView('checkups', checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure: { count: 3, retryAt: NOW + 7 * DAY, isRetryLimitReached: true, cause: { kind: 'unparseable' } } } } }))
    })
    expect(live()).toHaveTextContent(/^自动体检没做完模型的回复读不出结果，下次 10 月 24 日 10:00。$/)
    // 改成仅手动：不再自动重试，不写什么时候再试
    act(() => {
      gateway.setView('checkups', checkups({ scopes: { '/w/app': { failure: { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'unparseable' } } } } }))
    })
    expect(live()).not.toHaveTextContent('自动体检没做完')
  })

  it('设置里存的模型选择读不出：原因写成界面文案（中英各一版），不只给服务端原话', () => {
    const failure = { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'error' as const, code: 'selection-unreadable' as const, message: '设置里为体检选的模型读不出来' } }
    open(APP, { views: { checkups: checkups({ all: 7, scopes: { '/w/app': { isDue: true, failure } } }) } })
    expect(live()).toHaveTextContent(/^自动体检没做完设置里保存的模型选择读不出，到设置页重新选一次就能恢复，10 月 17 日 11:00 后再试。$/)
    const enT = createTranslator(en)
    expect(causeText(failure.cause, enT)).toBe("the model choice saved in settings couldn't be read; choose again on the Settings page to fix it")
  })

  it('不认识的原因码（以后版本写的）：当作没有，照 kind 写说明', () => {
    const t = createTranslator(en)
    expect(causeText({ kind: 'unparseable', code: 'later-version-cause' }, t)).toBe(causeText({ kind: 'unparseable' }, t))
  })

  it('默认模型用不了：标题写自动体检已暂停，小字写原因；仅手动的范围不写', () => {
    const { gateway } = open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'ACCOUNT_SIGN_IN_REQUIRED' } } } }) },
    })
    expect(live()).toHaveTextContent(/^自动体检已暂停默认模型现在用不了（账号没登录）。$/)
    act(() => { gateway.setView('checkups', checkups({ all: 1, scopes: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } })) })
    expect(live()).toHaveTextContent(/^自动体检已暂停默认模型现在用不了（dsh 还没有可用的默认模型）。$/)
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { modelUnavailable: { kind: 'no-default-model' } } } })) })
    expect(cardTitle()).toHaveTextContent(/^体检完成$/)
    expect(live()).not.toHaveTextContent('现在用不了')
  })

  it('体检选的模型用不了：写体检用的模型和原因，不说默认模型', () => {
    open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'AUTH', isSelectedModel: true } } } }) },
    })
    expect(live()).toHaveTextContent(/^自动体检已暂停体检用的模型现在用不了（API key 无效或没有权限）。$/)
    expect(live()).not.toHaveTextContent('默认模型')
  })

  it('提供方已不在（NO_ADAPTER）：原因写「提供方已不在」，不落到笼统的模型调用出错', () => {
    open(APP, {
      views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'NO_ADAPTER', isSelectedModel: true } } } }) },
    })
    expect(live()).toHaveTextContent(/^自动体检已暂停体检用的模型现在用不了（提供方已不在）。$/)
  })

  it('英文文案同一口径', () => {
    const enT = createTranslator(en)
    expect(enT('checkup.card.model.selected', { cause: 'x' })).toBe('The model for checkups is unavailable right now (x).')
    expect(enT('checkup.cause.noAdapter')).toBe('the provider has been removed')
  })
})

describe('概览卡：没有宿主原话', () => {
  it('key 被拒（AUTH）不带原话：正文照常按码写原因，不出悬停提示', () => {
    open(APP, { views: { checkups: checkups({ all: 1, scopes: { '/w/app': { isDue: true, modelUnavailable: { kind: 'model-error', hostCode: 'AUTH' } } } }) } })
    const line = live().querySelector('p')!
    expect(line).toHaveTextContent('默认模型现在用不了')
    expect(line).not.toHaveAttribute('title')
  })
})

describe('概览卡：手动体检没做成', () => {
  it('拿不到模型：写原因和「可以在对话里让 Agent 体检」；再体检一次就收起', async () => {
    let answer: MemoryCommandResult = { ok: false, cmd: 'scan', code: 'llm-unavailable' }
    open(APP, { respond: () => answer })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent(/^这次没能体检拿不到体检用的模型（所选模型或默认模型现在用不了）。可以在设置里选一个可用模型，或者在对话里让 Agent 体检。$/)
    answer = { ok: true, cmd: 'scan' }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).not.toHaveTextContent('没能体检')
  })

  it('失败之后这个范围在别处体检成功（视图里出现更晚的上次体检或结果）：不再写失败；更早的完成不算', async () => {
    const { gateway } = open(APP, { respond: () => ({ ok: false, cmd: 'scan', code: 'llm-unavailable' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent('这次没能体检')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastCheckupAt: NOW - HOUR } } })) })
    expect(live()).toHaveTextContent('这次没能体检')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastCheckupAt: NOW + 1000 } } })) })
    expect(live()).not.toHaveTextContent('这次没能体检')
  })

  it('「总览」失败之后，视图里出现更晚的「总览」结果：不再写失败', async () => {
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => ({ ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent(/^体检没做完磁盘满了立即体检会逐个检查/)
    act(() => { gateway.setView('checkups', checkups({ allResult: result({ checkupId: 'ck9', completedAt: NOW + 1000 }) })) })
    expect(live()).not.toHaveTextContent('磁盘满了')
  })

  it('设置里存的模型选择读不出：按码写本地说法，不写服务端原话', async () => {
    open(APP, { respond: () => ({ ok: false, cmd: 'scan', code: 'selection-unreadable', detail: '设置里为体检选的模型读不出来，这次没有调用模型' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent(/^这次没能体检设置里保存的模型选择读不出，到设置页重新选一次就能恢复。$/)
    expect(live()).not.toHaveTextContent('选的模型读不出来')
  })

  it('设置里存的模型选择读不出：英文界面写英文', async () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app', views,
      respond: () => ({ ok: false, cmd: 'scan', code: 'selection-unreadable', detail: '设置里为体检选的模型读不出来，这次没有调用模型' }),
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Check now/ })) })
    expect(live()).toHaveTextContent(/^Couldn't run the checkupThe model choice saved in settings couldn't be read\. Choose again on the Settings page to fix it\.$/)
  })

  it('别的错误写宿主原话', async () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { respond: () => ({ ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /立即体检/ })) })
    expect(live()).toHaveTextContent(/^体检没做完磁盘满了立即体检会逐个检查/)
  })
})

describe('「总览」的结果', () => {
  it('显示「总览」手动体检的结果；另有没看过的自动体检结果时加一行按范围合计；看过后离开再回来不再写新增', () => {
    const allResult = result({ checkupId: 'ck-all', added: { keys: [KEY.c1, KEY.p1], pending: 2, advice: 0 } })
    const auto = (id: string, pendingN: number, advice: number) => result({ checkupId: id, by: 'auto', added: { keys: [], pending: pendingN, advice } })
    open({ view: 'checkup', scope: { kind: 'all' } }, {
      views: { checkups: checkups({ allResult, scopes: { global: { lastResult: auto('ck-g', 1, 0) }, '/w/blog': { lastResult: auto('ck-b', 1, 2) } } }) },
    })
    expect(cardTitle()).toHaveTextContent(/^全部体检完成$/)
    expect(lines().slice(0, 2)).toEqual(['新增 2 件待处理 ›', '自动体检新增 2 件待处理 ›·2 件建议关注 ›'])
    // 在待处理页签看过才算看过
    fireEvent.click(tab(/处理/))
    fireEvent.click(tab(/记忆体检/))
    pick('全局记忆')
    pick('总览')
    expect(live()).not.toHaveTextContent('新增')
  })

  it('指令文件被截断：「总览」和单个项目的结果都写同一句', () => {
    const notes: CheckupResult['notes'] = [{ code: 'baseline-truncated' }]
    const { gateway } = open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: result({ checkupId: 'ck-all', notes }) }) } })
    expect(lines()[1]).toBe('指令文件未读全或规则超过发送上限，只对照了其中一部分。')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result({ checkupId: 'ck-app', notes }) } } })) })
    pick('app')
    expect(lines()[1]).toBe('指令文件未读全或规则超过发送上限，只对照了其中一部分。')
  })

  it('自动体检的结果同样带「新」；在那个范围看过了，「总览」里不再合计', () => {
    const auto = result({ checkupId: 'ck-a', by: 'auto', added: { keys: [KEY.p1], pending: 1, advice: 0 } })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: auto } } }) } })
    expect(live()).toHaveTextContent('新增 1 件待处理 ›')
    fireEvent.click(tab(/处理/))
    expect(isNew(TITLE.p1)).toBe(true)
    pick('总览')
    fireEvent.click(tab(/记忆体检/))
    expect(live()).not.toHaveTextContent('新增')
  })
})

describe('英文界面', () => {
  it('概览卡和「新」用英文', () => {
    const nav = createNavStore()
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const last = result({ added: { keys: [KEY.p1], pending: 1, advice: 0 }, globalAdded: { keys: [KEY.c2], pending: 1, advice: 0 }, usageTokens: 900 })
    const gateway = createFakeGateway({
      currentWorkspace: '/w/app',
      views: { ...views, checkups: checkups({ all: 7, scopes: { '/w/app': { nextCheckupAt: NOW + 6 * DAY, lastResult: last } } }) },
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
    expect(cardTitle()).toHaveTextContent(/^Checkup finished$/)
    expect(lines()).toEqual(['Checked 2 memories·1 new to handle ›·1 new in global memories ›·Used about 900 tokens'])
    fireEvent.click(tab(/^To do/))
    expect(within(rowOf('This fits every project')).getByText('New')).toBeInTheDocument()
  })
})

describe('动效', () => {
  it('分数放在滚动数字里（顶部概况），体检改了分数时跟着换；概览卡挂上后才标 data-live（之后出现的行才淡入）', () => {
    const { gateway } = open(APP)
    const roll = () => document.querySelector<HTMLElement>('.pm-overview .pm-roll')!
    expect(roll().firstElementChild).toHaveTextContent(/^90$/)
    act(() => { gateway.setView('health', health({ app: { score: 76 } })) })
    expect(roll().firstElementChild).toHaveTextContent(/^76$/)
    expect(live().querySelector('[data-live]')).not.toBeNull()
  })
})

describe('手动体检什么都没执行（真网关，只假宿主的传输）', () => {
  /** 记忆页里的那一份：「立即体检」发起，概览卡读同一个 useCheckupRuns。 */
  function Page({ view = checkups() }: { view?: CheckupView }) {
    const session = { kind: 'ready', sessionId: 's1', cwd: '/w/app' } as const
    const [nav] = useState(createNavStore)
    const runs = useCheckupRuns(session, view)
    return (
      <CheckupPage
        scope={APP}
        nav={nav}
        session={session}
        runs={runs}
        seen={{ checkups: [] }}
        healthState={{ status: 'ready', data: health() }}
        checkupsState={{ status: 'ready', data: view }}
        pendingState={{ status: 'ready', data: { ...pending, items: [] } }}
        isGovernanceEnabled
        checkupProjectCount={2}
      />
    )
  }

  async function runWith(gateway: MemoryGateway, dict: typeof zh | typeof en) {
    render(<PanelShell gateway={gateway} t={createTranslator(dict)}><Page /></PanelShell>)
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: dict === zh ? /^立即体检/ : /^Check now/ })) })
    await act(async () => {})
  }

  const cases = [
    {
      name: '会话在别的窗口打开着', gateway: () => gatewayViaCommand({ code: 'session/writer-held', message: 'session s1 is held by another writer' }),
      zh: ['这次没能体检', '会话正在别的窗口使用，到那个窗口操作，或关掉那个窗口再试。'],
      en: ["Couldn't run the checkup", 'The session is open in another window. Use that window, or close it and try again.'],
      raw: ['session/writer-held', 'session s1 is held by another writer'],
    },
    {
      name: '会话正忙', gateway: () => gatewayViaChannel(PING_OK, async () => ({ ok: false, error: { code: 'session/agent-busy', message: 'agent is busy' } })),
      zh: ['这次没能体检', '会话正忙，等这一轮结束再试。'],
      en: ["Couldn't run the checkup", 'The session is busy. Try again when the current turn finishes.'],
      raw: ['session/agent-busy', 'agent is busy'],
    },
    {
      name: '通道探活连着两次没走完', gateway: () => gatewayViaChannel(async () => { throw new TypeError('Failed to fetch') }),
      zh: ['这次没能体检', '连接中断，还没发出去，请重试。'],
      en: ["Couldn't run the checkup", 'The connection was interrupted before anything was sent. Try again.'],
      raw: [PROBE_INCOMPLETE, 'probe did not complete'],
    },
    {
      // 可能已经做完了：标题照旧写最近一次体检，不说没能体检
      name: '请求发出后连接断了、结果不明', gateway: () => gatewayViaChannel(PING_OK, async () => { throw new TypeError('Failed to fetch') }),
      zh: ['体检完成', '连接中断，这次操作可能已经完成，以页面上显示的为准。'],
      en: ['Checkup finished', 'The connection was interrupted. This action may have finished; the page shows the current state.'],
      raw: ['thrown', 'Failed to fetch'],
    },
  ]

  for (const c of cases) {
    it(`${c.name}：中文、英文界面各说一句，悬停也不带错误码和原话`, async () => {
      for (const [dict, [title, text]] of [[zh, c.zh], [en, c.en]] as const) {
        await runWith(c.gateway(), dict)
        expect(cardTitle().textContent).toBe(title)
        expect(within(live()).getByText(text!)).not.toHaveAttribute('title')
        for (const raw of c.raw) expect(live()).not.toHaveTextContent(raw)
        cleanup()
      }
    })
  }

  it('别的失败照旧写原话，悬停是原话', async () => {
    await runWith(gatewayViaChannel(PING_OK, async () => ({ ok: false, error: { code: 'plastic-memory/no-session', message: 'session s1 cannot run commands' } })), zh)
    expect(cardTitle()).toHaveTextContent(/^体检没做完$/)
    const RAW = 'plastic-memory/no-session: session s1 cannot run commands'
    expect(within(live()).getByText(RAW)).toHaveAttribute('title', RAW)
  })

  const RUNNING = '可以先做别的，做完在这里写结果。'
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'

  /** 发起体检、首个请求回 pending；等结果时视图改成这个范围还在体检，再让领取回 claim。返回换视图的办法。 */
  async function busyWhileClaiming(claim: object) {
    const asReply = (r: object) => ({ ok: true as const, value: { result: { kind: 'error', text: JSON.stringify(r) } } })
    let releaseClaim!: () => void
    const claimed = new Promise<void>((resolve) => { releaseClaim = resolve })
    const gateway = gatewayViaChannel(PING_OK, async (_channel, _endpoint, payload) => {
      if (!(payload as { input: string }).input.startsWith('await-job')) return asReply({ ok: false, cmd: 'scan', code: 'pending', jobId: 'job_1' })
      await claimed
      return asReply(claim)
    })
    const shell = (view: CheckupView) => <PanelShell gateway={gateway} t={createTranslator(zh)}><Page view={view} /></PanelShell>
    const { rerender } = render(shell(checkups()))
    await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: /^立即体检/ })) })
    rerender(shell(checkups({ scopes: { '/w/app': { isInProgress: true } } })))
    await act(async () => { releaseClaim() })
    await act(async () => {})
    return { viewDone: async () => { rerender(shell(checkups())); await act(async () => {}) } }
  }

  it('等结果时视图说这个范围还在体检、页面取不回结果：运行中和结果不明都写；视图不再说在体检后，结果不明那行还在', async () => {
    const page = await busyWhileClaiming({ ok: false, cmd: 'await-job', code: 'job-gone' })
    expect(cardTitle()).toHaveTextContent(/^正在体检 app 的记忆$/)
    expect(lines()).toEqual([RUNNING, UNKNOWN])
    await page.viewDone()
    expect(cardTitle()).toHaveTextContent(/^体检完成$/)
    expect(lines()).toEqual(['查了 2 条记忆', UNKNOWN])
  })

  it('等结果时视图说还在体检、原命令回的是别的失败：仍只写运行中，视图不再说在体检后才写失败', async () => {
    const page = await busyWhileClaiming({ ok: true, cmd: 'await-job', result: { ok: false, cmd: 'scan', code: 'failed', detail: '磁盘满了' } })
    expect(cardTitle()).toHaveTextContent(/^正在体检 app 的记忆$/)
    expect(lines()).toEqual([RUNNING])
    await page.viewDone()
    expect(cardTitle()).toHaveTextContent(/^体检没做完$/)
    expect(lines()).toEqual(['磁盘满了'])
  })
})

describe('待处理记录读不全', () => {
  const INCOMPLETE = '待处理记录有读不出的，件数可能不全'
  const held: PendingView['items'][number] = {
    kind: 'important-pending', level: 'your-call', decisionId: 'h1', firstSeenAt: 4, summary: '端口改了', left: g1, right: null,
    fromKind: 'conflict', cause: 'locked', verdicts: ['dismiss'], scopes: [GLOBAL],
  }
  const viewOf = (heldItems: PendingView['items'], isIncomplete: boolean): PendingView => ({
    ...pending, items: heldItems, ...(isIncomplete ? { isIncomplete: true as const } : {}),
  })

  it('「总览」、单个范围都多一行读不全的那句；读全了就不写', () => {
    for (const target of [{ view: 'checkup', scope: { kind: 'all' } }, APP] as const) {
      const { gateway } = open(target, { views: { pending: viewOf([], true) } })
      expect(lines().at(-1)).toBe(INCOMPLETE)
      act(() => { gateway.setView('pending', viewOf([], false)) })
      expect(card()).not.toHaveTextContent(INCOMPLETE)
      cleanup()
    }
  })

  it('待处理视图没就绪（加载中、出错、没生成、版本过期）：「总览」和单个范围都不写读不全那句', () => {
    const states = [{ status: 'loading' }, { status: 'error', message: '读坏了' }, { status: 'missing' }, { status: 'outdated' }] as const
    for (const state of states) {
      for (const target of [{ view: 'checkup', scope: { kind: 'all' } }, APP] as const) {
        open(target, { views: { pending: state } })
        expect(card(), state.status).not.toHaveTextContent(INCOMPLETE)
        cleanup()
      }
    }
  })

  it('设置页状态卡有密钥又读不全：密钥的结论和红标记不变，下面多一行普通次文字写读不全那句', () => {
    const items: PendingView['items'] = [{ kind: 'secret', level: 'must-fix', memory: b1 }]
    const gateway = createFakeGateway({ views: { pending: viewOf(items, true), health: health(), library } })
    const { container } = renderInShell(<StatusCard governanceEnabled onOpen={vi.fn()} now={NOW} />, gateway)
    const banner = container.querySelector<HTMLElement>('.pm-banner')!
    expect(banner.querySelector('.pm-banner-title')).toHaveTextContent(/^有密钥要处理$/)
    expect(banner.querySelector('[data-pm-marker="secret"]')).not.toBeNull()
    // 次文字那一段：条数和上次体检照旧，换一行写读不全那句
    const detail = banner.querySelector<HTMLElement>('.pm-banner-detail')!
    expect(detail.querySelector('br')).not.toBeNull()
    expect(detail.lastChild?.textContent).toBe(INCOMPLETE)
    expect(banner.querySelector('.pm-banner-title')).not.toHaveTextContent(INCOMPLETE)
  })

  it('设置页状态卡：读不全时不说「状态良好」也不报件数；有密钥仍先说密钥；读全时照旧', () => {
    const t = createTranslator(zh)
    const views = { library, health: health() }
    expect(summarize({ ...views, pending: viewOf([], true) }, true, NOW, t)).toMatchObject({ conclusion: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([], true) }, true, NOW, t).marker).toBeUndefined()
    expect(summarize({ ...views, pending: viewOf([held], true) }, true, NOW, t)).toMatchObject({ marker: 'pending', conclusion: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([{ kind: 'secret', level: 'must-fix', memory: b1 }], true) }, true, NOW, t))
      .toEqual({ marker: 'secret', conclusion: '有密钥要处理', detail: expect.any(String), note: INCOMPLETE })
    expect(summarize({ ...views, pending: viewOf([{ kind: 'secret', level: 'must-fix', memory: b1 }], false) }, true, NOW, t).note).toBeUndefined()
    expect(summarize({ ...views, pending: viewOf([held], false) }, true, NOW, t)).toMatchObject({ marker: 'pending', conclusion: '有 1 件待处理' })
    expect(summarize({ ...views, pending: viewOf([], false) }, true, NOW, t).conclusion).toBe('状态良好')
  })
})

describe('新部件的悬停、键盘焦点、不可用', () => {
  const rule = (css: string, selector: string) => css.match(new RegExp(`(?:^|\\n)${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
  it('分档行、整行入口：悬停换底色，键盘焦点框画在行内；不能展开的分档行（有密钥的健康分）悬停不变', () => {
    expect(rule(slotCss('page'), String.raw`\.pm-disclosure--row\.pm-disclosure--toggle:hover`)).toContain('background: var(--pm-hover);')
    expect(rule(slotCss('page'), String.raw`\.pm-root \.pm-disclosure--row\.pm-disclosure--toggle:focus-visible`)).toContain('outline-offset: -2px;')
    expect(slotCss('page')).not.toMatch(/\.pm-disclosure(--row)?:hover/)
    expect(slotCss('page')).not.toMatch(/\.pm-health-row[^{]*:hover/)
    expect(rule(slotCss('page'), String.raw`\.pm-pref-link:hover`)).toContain('background: var(--pm-hover);')
    expect(rule(slotCss('page'), String.raw`\.pm-root \.pm-pref-link:focus-visible`)).toContain('outline-offset: -2px;')
  })

  it('设置行的值框：悬停换底色', () => {
    expect(rule(slotCss('page'), String.raw`\.pm-auto-trigger--field:hover, \.pm-auto-trigger--field\[aria-expanded='true'\]`)).toContain('background: var(--pm-hover);')
  })
})

describe('读取中和读不到', () => {
  it('健康视图、体检视图还在读：概览卡写「正在读取…」，没有小字', () => {
    open(APP, { views: { health: { status: 'loading' }, checkups: { status: 'loading' } } })
    expect(cardTitle()).toHaveTextContent(/^正在读取…$/)
    expect(lines()).toEqual([])
  })

  it('健康视图读不到、体检视图读不到：概览卡写「读不到体检数据」和原因', () => {
    open(APP, { views: { health: { status: 'error', message: 'boom' }, checkups: { status: 'missing' } } })
    expect(cardTitle()).toHaveTextContent(/^读不到体检数据$/)
    expect(lines()).toEqual(['读取失败：boom'])
  })

  it('「全部」健康视图读不到：同样写「读不到体检数据」', () => {
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { health: { status: 'outdated' } } })
    expect(cardTitle()).toHaveTextContent(/^读不到体检数据$/)
    expect(lines().at(-1)).toBe('数据格式已更新，需要刷新。')
  })

  it('英文', () => {
    expect(createTranslator(en)('checkup.page.unread')).toBe("Couldn't read checkup data")
  })
})

describe('内容检查覆盖', () => {
  const partial = { isReadComplete: true, baseline: 'none', total: 9, globalTotal: 2, checkedNow: 3, never: 4, changed: 1, awaiting: 1, oldestCheckedAt: NOW - 3 * DAY, stopped: 'cap' } as const
  const full = { ...partial, never: 0, changed: 0, awaiting: 0, stopped: 'done' } as const
  const empty: PendingView = { ...pending, items: [] }
  const EACH = '立即体检会逐个检查全局记忆和 2 个项目的记忆。'

  it('部分覆盖：健康分不说「良好」；概览卡标题写没查完，小字写还有几条没查，只说查过的部分', () => {
    open(APP, { views: { health: health({ app: { coverage: partial } }), checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: partial }) } } }) } })
    expect(healthCell()).toHaveTextContent(/^90 分\s*查过的部分良好$/)
    expect(cardTitle()).toHaveTextContent(/^体检没查完$/)
    expect(lines()).toEqual(['项目和全局记忆里还有 6 条没查内容，下次接着查·查过的部分没有发现新问题'])
  })

  it('全覆盖、上一个发布版写的没有覆盖的记录：写查了几条，照常说「良好」「没有发现新问题」', () => {
    for (const coverage of [full, undefined]) {
      open(APP, { views: { health: health({ app: coverage !== undefined ? { coverage } : {} }), checkups: checkups({ scopes: { '/w/app': { lastResult: result(coverage !== undefined ? { coverage } : {}) } } }) } })
      expect(healthCell()).toHaveTextContent(/^90 分\s*良好$/)
      expect(cardTitle()).toHaveTextContent(/^体检完成$/)
      expect(lines()).toEqual(['查了 2 条记忆·没有发现新问题'])
      // 处理视图里显示过的结果记为看过：下一轮从头来
      cleanup()
      localStorage.clear()
    }
  })

  it('内容检查没轮到、规则检查有新增：新增照写，前面写还有几条没查', () => {
    const notReached = { ...partial, checkedNow: 0, stopped: 'not-reached' } as const
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage: notReached, added: { keys: ['k'], pending: 1, advice: 0 } }) } } }) } })
    expect(cardTitle()).toHaveTextContent(/^体检没查完$/)
    expect(lines()).toEqual(['项目和全局记忆里还有 6 条没查内容，下次接着查·新增 1 件待处理 ›'])
  })

  it('「总览」体检里有范围没读全：写没查完，写出有记忆这次没读出来', () => {
    const all = result({ checkupId: 'ck-all' })
    const unread = { ...full, isReadComplete: false } as const
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { '/w/blog': { lastResult: result({ checkupId: 'ck-all', coverage: unread }) } } }) } })
    expect(cardTitle()).toHaveTextContent(/^全部体检没查完$/)
    expect(lines()).toEqual(['查过的部分没有发现新问题', '有 1 处还有内容没查，下次接着查', '有记忆这次没读出来，这次的结果只覆盖读到的部分。', EACH])
  })

  it('「总览」体检的结果拼不全（有范围的最近结果已换成之后那次体检的）：不说「没有发现新问题」，只说查过的部分', () => {
    const all = result({ checkupId: 'ck-all' })
    const mine = { lastResult: result({ checkupId: 'ck-all', coverage: full }) }
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { 'global': mine, '/w/app': mine, '/w/blog': mine } }) } })
    expect(lines()).toEqual(['没有发现新问题', EACH])
    cleanup()
    localStorage.clear()
    const later = { lastResult: result({ checkupId: 'ck-later', by: 'auto', completedAt: NOW, coverage: full }) }
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { 'global': mine, '/w/app': later, '/w/blog': mine } }) } })
    expect(cardTitle()).toHaveTextContent(/^全部体检完成$/)
    expect(lines()).toEqual(['查过的部分没有发现新问题', EACH])
  })

  it('「总览」体检里有范围没覆盖全：写没查完，只说查过的部分', () => {
    const all = result({ checkupId: 'ck-all' })
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { checkups: checkups({ allResult: all, scopes: { '/w/blog': { lastResult: result({ checkupId: 'ck-all', coverage: partial }) } } }) } })
    expect(cardTitle()).toHaveTextContent(/^全部体检没查完$/)
    expect(lines()).toEqual(['查过的部分没有发现新问题', '有 1 处还有内容没查，下次接着查', EACH])
  })

  it('左栏：没覆盖全的范围写还有几条没查；只有指令文件没对照全时写「没查全」', () => {
    open(APP, { views: { health: { ...health({ app: { coverage: partial } }), layers: [healthScope(GLOBAL, 2, { coverage: { ...full, baseline: 'truncated' } }), healthScope(APP, 2, { coverage: partial }), healthScope(BLOG, 1, { coverage: full })] } } })
    expect(rail().getByRole('button', { name: /^app/ })).toHaveTextContent('6 条没查')
    expect(rail().getByRole('button', { name: /^全局记忆/ })).toHaveTextContent('没查全')
    expect(rail().getByRole('button', { name: /^blog/ })).not.toHaveTextContent('没查')
  })

  it('待处理空态：没覆盖全时说明里写还有几条没查到；全覆盖照旧', () => {
    open({ view: 'todo', scope: APP }, { views: { pending: empty, health: health({ app: { coverage: partial } }) } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，还有 6 条没查到，下次体检接着查。新的冲突和建议会出现在这里。')
    cleanup()
    open({ view: 'todo', scope: APP }, { views: { pending: empty, health: health({ app: { coverage: full } }) } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日。新的冲突和建议会出现在这里。')
  })

  it('「总览」待处理空态：几个范围没查全（含有记忆、从没体检过的）时说有几个范围，不把各范围含全局的条数相加', () => {
    const layers = [healthScope(GLOBAL, 2, { coverage: partial }), healthScope(APP, 2, { lastCheckupAt: null }), healthScope(BLOG, 1, { coverage: full })]
    open({ view: 'todo', scope: { kind: 'all' } }, { views: { pending: empty, health: { ...health(), layers } } })
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，有 2 个范围没查全，下次体检接着查。')
  })

  it('设置页状态卡：有范围没覆盖全时不说「状态良好」', () => {
    const t = createTranslator(zh)
    const clear = { pending: empty, library, health: health() }
    expect(summarize(clear, true, NOW, t).conclusion).toBe('状态良好')
    expect(summarize({ ...clear, health: health({ app: { coverage: partial } }) }, true, NOW, t)).toMatchObject({ conclusion: '上次体检还有 6 条没查到' })
    expect(summarize({ ...clear, health: health({ app: { coverage: { ...full, baseline: 'truncated' } } }) }, true, NOW, t).conclusion).toBe('上次体检没查全')
  })

  it('健康视图这一层的覆盖是没读全的那次（每条都有结果）：健康分、概览卡、左栏、设置页状态卡、待处理空态都不说良好', () => {
    const unread = { ...full, isReadComplete: false } as const
    open(APP, { views: { pending: empty, health: health({ app: { coverage: unread } }) } })
    expect(healthCell()).toHaveTextContent(/^90 分\s*查过的部分良好$/)
    expect(cardTitle()).toHaveTextContent(/^体检没查完$/)
    expect(lines()).toEqual(['有记忆这次没读出来，这次的结果只覆盖读到的部分。'])
    expect(rail().getByRole('button', { name: /^app/ })).toHaveTextContent('没查全')
    fireEvent.click(tab(/处理/))
    expect(panel()).toHaveTextContent('上次体检 10 月 16 日，内容检查没查全。')
    expect(summarize({ pending: empty, library, health: health({ app: { coverage: unread } }) }, true, NOW, createTranslator(zh)).conclusion).toBe('上次体检没查全')
  })

  it('英文文案', () => {
    const t = createTranslator(en)
    expect(t('checkup.result.nothingNew.partial')).toBe('No new issues in the part checked')
    expect(t('health.tier.green.partial')).toBe('Good in the part checked')
  })
})

describe('相关记忆的组合还没比完', () => {
  const full = { isReadComplete: true, baseline: 'none', total: 9, checkedNow: 9, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: NOW - 3 * DAY, stopped: 'done' } as const
  const PAIRS = '还有 10 组相关记忆没比完，下次体检接着比；调高单次体检的 token 上限，一次能比更多。'
  /** 带设置出口打开 app 的体检页。 */
  function openWithSettings(coverage: CheckupResult['coverage'], { hasExit = true }: { hasExit?: boolean } = {}) {
    const openSettings = vi.fn()
    const nav = createNavStore(undefined, hasExit ? { openSettings } : {})
    openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope: APP })
    const gateway = createFakeGateway({ currentWorkspace: '/w/app', views: { ...views, health: health({ app: { coverage } }), checkups: checkups({ scopes: { '/w/app': { lastResult: result({ coverage }) } } }) } })
    renderInShell(<MemoryPage nav={nav} />, gateway)
    return { nav, openSettings }
  }
  const pairsLink = () => within(card()).queryByRole('button', { name: '改 token 上限 ›' })

  it('待比不为 0：写还有几组、下次接着比、调高 token 上限，带去设置的入口', () => {
    const { nav, openSettings } = openWithSettings({ ...full, pairs: { total: 40, pending: 10 } })
    expect(lines().at(-1)).toBe(`${PAIRS} 改 token 上限 ›`)
    fireEvent.click(pairsLink()!)
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(nav.takeSettingsFocus()).toBe('checkupTokenCap')
    // 取完即清
    expect(nav.takeSettingsFocus()).toBeUndefined()
  })

  it('待比为 0：不写这一行', () => {
    openWithSettings({ ...full, pairs: { total: 40, pending: 0 } })
    expect(card()).not.toHaveTextContent('相关记忆')
    expect(pairsLink()).toBeNull()
  })

  it('没有这组数（一批装得下、旧版本写的记录）：不写这一行', () => {
    openWithSettings(full)
    expect(card()).not.toHaveTextContent('相关记忆')
    cleanup()
    localStorage.clear()
    openWithSettings({ ...full, never: 2, stopped: 'cap' })
    expect(card()).not.toHaveTextContent('相关记忆')
  })

  it('宿主没有打开插件设置的出口：提示照写，不出入口', () => {
    openWithSettings({ ...full, pairs: { total: 40, pending: 10 } }, { hasExit: false })
    expect(lines().at(-1)).toBe(PAIRS)
    expect(pairsLink()).toBeNull()
  })

  it('「总览」不写组合这一行（各范围的组合不相加）', () => {
    const coverage = { ...full, pairs: { total: 40, pending: 10 } }
    open({ view: 'checkup', scope: { kind: 'all' } }, { views: { health: health({ app: { coverage } }) } })
    expect(card()).not.toHaveTextContent('相关记忆')
  })

  it('英文文案', () => {
    const t = createTranslator(en)
    expect(t('checkup.card.pairs', { n: '10' })).toBe('10 groups of related memories are left to compare, and the next checkup continues; raise the per-checkup token limit to compare more at once.')
    expect(t('checkup.status.pairs.settings')).toBe('Change token limit ›')
  })
})
