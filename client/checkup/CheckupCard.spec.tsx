// 体检页概览卡：一行标题说最近一次体检做完没有，下面的小字说查了多少、新增几件、用了多少 token、差多少没查。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import {
  GUI_VIEW_VERSION, RETENTION_MS,
  type AutoCheckupFrequency, type CheckupCoverage, type CheckupResult, type CheckupView, type HealthView, type LibraryView, type MemoryCommandResult, type PendingView, type Scope,
} from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { createNavStore, openMemoryPage, type PageScope } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'

const GLOBAL: Scope = { kind: 'global' }
const APP: Scope = { kind: 'workspace', workspacePath: '/w/app' }
const BLOG: Scope = { kind: 'workspace', workspacePath: '/w/blog' }
const ALL: PageScope = { kind: 'all' }
const HOUR = 3_600_000
const DAY = 24 * HOUR

type Entry = CheckupView['scopes'][number]
type Layer = HealthView['layers'][number]
type Key = 'global' | '/w/app' | '/w/blog'

/** 一次体检的覆盖：缺省查全了。 */
const coverage = (o: Partial<CheckupCoverage> = {}): CheckupCoverage => ({
  isReadComplete: true, baseline: 'read', total: 4, globalTotal: 2, checkedNow: 4, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: NOW - DAY, stopped: 'done', ...o,
})
/** 一次体检的结果：缺省一小时前做完、查全、没有新增。 */
const result = (o: Partial<CheckupResult> = {}): CheckupResult => ({
  checkupId: 'ck1', by: 'auto', completedAt: NOW - HOUR, added: { keys: [], pending: 0, advice: 0 }, notes: [], coverage: coverage(), ...o,
})
const added = (pending: number, advice: number) => ({ keys: [], pending, advice })

/** 体检视图：每个范围缺省跟随默认频率、一小时前的完成记录、没有结果。 */
function checkups({ all = 7, scopes = {}, allResult = null, governanceEnabled = true }: {
  all?: AutoCheckupFrequency
  scopes?: Partial<Record<Key, Partial<Entry>>>
  allResult?: CheckupResult | null
  governanceEnabled?: boolean
} = {}): CheckupView {
  const entry = (scope: Scope, key: Key): Entry => ({
    checkupDuty: 'full', scope, isCheckable: true, frequency: all, isOwn: false, lastCheckupAt: NOW - HOUR, nextCheckupAt: null, isDue: false,
    isInProgress: false, failure: null, modelUnavailable: null, lastResult: null, ...scopes[key],
  })
  return {
    version: GUI_VIEW_VERSION, governanceEnabled, defaultFrequency: all, allResult, model: null,
    scopes: [entry(GLOBAL, 'global'), entry(APP, '/w/app'), entry(BLOG, '/w/blog')],
  }
}
function health(app: Partial<Layer> = {}): HealthView {
  const none = { points: 0, types: [] }
  const layer = (scope: Scope, totalMemories: number, o: Partial<Layer> = {}): Layer => ({
    layer: scope, totalMemories, score: 90, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW - HOUR, ignored: [],
    deductions: { rule: none, content: none, freshness: none }, ...o,
  })
  return { version: GUI_VIEW_VERSION, governanceEnabled: true, layers: [layer(GLOBAL, 2), layer(APP, 44, app), layer(BLOG, 1)] }
}

const g1 = memory({ id: 'g1', name: 'g1', scope: 'global', workspacePath: undefined })
const a1 = memory({ id: 'a1', name: 'a1' })
const b1 = memory({ id: 'b1', name: 'b1', workspacePath: '/w/blog' })
const library: LibraryView = {
  version: GUI_VIEW_VERSION, memoryRoot: '/h/memories', directoryIssues: [],
  layers: [{ layer: GLOBAL, items: [g1] }, { layer: APP, items: [a1] }, { layer: BLOG, items: [b1] }],
}
const pending: PendingView = {
  version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', typeLabels: {},
  items: [
    { kind: 'conflict-horizontal', level: 'your-call', decisionId: 'c1', firstSeenAt: 1, summary: '全局和 app 说法相反', left: g1, right: a1 },
    { kind: 'advice', level: 'advice', type: 'stale', memories: [a1] },
  ],
}

function open(scope: PageScope, init: FakeGatewayInit = {}, { locale = 'zh', openSettings }: { locale?: 'zh' | 'en'; openSettings?: () => void } = {}) {
  const nav = createNavStore(undefined, openSettings === undefined ? {} : { openSettings })
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view: 'checkup', scope })
  const gateway = createFakeGateway({ currentWorkspace: '/w/app', ...init, views: { pending, library, health: health(), checkups: checkups(), ...init.views } })
  if (locale === 'en') render(<PanelShell gateway={gateway} t={createTranslator(en)}><MemoryPage nav={nav} /></PanelShell>)
  else renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway }
}
/** 打开 app 的体检页：entry 是体检视图里 app 那一项，layer 是健康视图里那一层。 */
const openApp = (entry: Partial<Entry> = {}, layer: Partial<Layer> = {}, more: FakeGatewayInit = {}) =>
  open(APP, { ...more, views: { health: health(layer), checkups: checkups({ scopes: { '/w/app': entry } }), ...more.views } })

const card = () => document.querySelector<HTMLElement>('.pm-summary')!
const title = () => within(card()).getByRole('heading').textContent
/** 标题下的小字，一行一项。 */
const lines = () => [...card().querySelectorAll('p')].map(p => p.textContent)
/** 换到另一个范围再回来：重新进入，读一次「看过」记录。 */
const leaveAndReturn = (name: string) => {
  const pick = (n: string) => { fireEvent.click(within(screen.getByRole('navigation', { name: '范围' })).getByRole('button', { name: new RegExp(`^${n}`) })) }
  pick('blog')
  pick(name)
}
/** 在待处理页签里看过结果。 */
const seeResult = () => {
  fireEvent.click(screen.getByRole('tab', { name: /^待处理/ }))
  fireEvent.click(screen.getByRole('tab', { name: '记忆体检' }))
}
const runNow = () => fireEvent.click(within(card()).getByRole('button', { name: /^立即体检/ }))
const failing = (r: Extract<MemoryCommandResult, { ok: false }>): FakeGatewayInit => ({ respond: () => r })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
})
afterEach(() => {
  // 任何情形的概览卡都不说有几件要决策，这件事由下面那一块说
  expect(document.querySelector('.pm-summary')?.textContent ?? '').not.toMatch(/需要你决策|没有要你决定的事|waiting on/)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('单个范围：最近一次体检做完了', () => {
  it('自动体检查全了：写查了几条、新增几件、用了多少 token；新增能点过去', () => {
    const { nav } = openApp({ lastResult: result({ added: added(1, 2), usageTokens: 41_200 }) })
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·新增 1 件待处理 ›·新增 2 件建议关注 ›·用了约 41,200 token'])
    fireEvent.click(within(card()).getByRole('button', { name: '新增 2 件建议关注 ›' }))
    expect(nav.get()).toMatchObject({ view: 'todo', newItem: 'advice' })
  })

  it('项目体检顺带发现的全局新增单列一段，点了去全局记忆的待处理', () => {
    const { nav } = openApp({ lastResult: result({ globalAdded: added(1, 1) }) })
    expect(lines()).toEqual(['查了 44 条记忆·全局记忆新增 2 条 ›'])
    fireEvent.click(within(card()).getByRole('button', { name: '全局记忆新增 2 条 ›' }))
    expect(nav.get()).toMatchObject({ view: 'todo', newItem: 'any', scope: GLOBAL })
  })

  it('看过以后不再写新增，查了几条、用量、之后的改动还在', () => {
    openApp({ lastResult: result({ added: added(1, 0), usageTokens: 41_200 }) }, { changedSinceCheckup: 3 })
    expect(lines()).toEqual(['查了 44 条记忆·新增 1 件待处理 ›·用了约 41,200 token·之后有 3 条新增或改动'])
    seeResult()
    leaveAndReturn('app')
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·用了约 41,200 token·之后有 3 条新增或改动'])
  })

  it('没有新增写「没有发现新问题」，没有用量记录就不写用量', () => {
    openApp({ lastResult: result() })
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题'])
  })

  it('体检之后新建了记忆：查了几条不算新建的，改动的照算', () => {
    openApp({ lastResult: result() }, { totalMemories: 47, changedSinceCheckup: 5, createdSinceCheckup: 3 })
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题·之后有 5 条新增或改动'])
  })

  it('手动体检没看过、看过都写「体检完成」', () => {
    openApp({ lastResult: result({ by: 'manual' }) })
    expect(title()).toBe('体检完成')
    seeResult()
    leaveAndReturn('app')
    expect(title()).toBe('体检完成')
    expect(lines()).toEqual(['查了 44 条记忆'])
  })

  it('上一个发布版写的结果没有覆盖：当查全了', () => {
    openApp({ lastResult: result({ coverage: undefined }) })
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题'])
  })

  it.each([
    ['semantic-failed', '内容检查没有完成，这次只更新了规则检查。'],
    ['model-unavailable', undefined],
  ] as const)('上一个发布版写的结果没有覆盖，但说明里写着内容检查没做成（%s）：写没查完，不写查了几条', (code, note) => {
    openApp({ lastResult: result({ by: 'manual', coverage: undefined, notes: [{ code }] }) })
    expect(title()).toBe('体检没查完')
    expect(lines().join('\n')).not.toContain('查了 44 条')
    expect(lines().join('\n')).not.toContain('·没有发现新问题')
    if (note !== undefined) expect(lines()).toEqual(['查过的部分没有发现新问题', note])
  })
})

describe('单个范围：最近一次体检没查完', () => {
  it('项目写明没查的含全局记忆，不写查了几条', () => {
    openApp({ lastResult: result({ coverage: coverage({ never: 1, changed: 1, stopped: 'cap' }) }) })
    expect(title()).toBe('自动体检没查完')
    expect(lines()).toEqual(['项目和全局记忆里还有 2 条没查内容，下次接着查·查过的部分没有发现新问题'])
  })

  it('全局记忆只写还有几条', () => {
    open(GLOBAL, { views: { checkups: checkups({ scopes: { global: { lastResult: result({ by: 'manual', coverage: coverage({ awaiting: 2 }) }) } } }) } })
    expect(title()).toBe('体检没查完')
    expect(lines()).toEqual(['还有 2 条没查内容，下次接着查·查过的部分没有发现新问题'])
  })

  it('只是有记忆没读出来：不写条数，由说明那一行说', () => {
    openApp({ lastResult: result({ coverage: coverage({ isReadComplete: false }) }) })
    expect(title()).toBe('自动体检没查完')
    expect(lines()).toEqual(['查过的部分没有发现新问题', '有记忆这次没读出来，这次的结果只覆盖读到的部分。'])
  })

  it('指令文件没读到：算查全了，但不说「没有发现新问题」', () => {
    openApp({ lastResult: result({ coverage: coverage({ baseline: 'unavailable' }), notes: [{ code: 'baseline-missing' }] }) })
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·查过的部分没有发现新问题', '这次没能读取指令文件，没有检查记忆和它的冲突。'])
  })
})

describe('单个范围：之后的改动', () => {
  it.each<[string, Partial<CheckupCoverage>, boolean]>([
    ['有批失败', { never: 3, stopped: 'batch-failed' }, false],
    ['模型用不了', { never: 3, stopped: 'model-unavailable' }, false],
    ['没轮到', { never: 3, stopped: 'not-reached' }, false],
    ['有记忆没读出来', { isReadComplete: false }, false],
    ['到了上限停下', { never: 3, stopped: 'cap' }, true],
  ])('这次没写完成记录时不写：那个数是从更早一次算的（%s）', (_name, o, isShown) => {
    openApp({ lastCheckupAt: NOW - 10 * DAY, lastResult: result({ by: 'manual', coverage: coverage(o) }) }, { changedSinceCheckup: 3 })
    expect(lines().join().includes('之后有 3 条新增或改动')).toBe(isShown)
  })
})

describe('单个范围：小字里的说明', () => {
  it('内容检查没做完、指令文件没读全、改用默认模型各占一行，看过以后还在；分批检查不再写', () => {
    openApp({ lastResult: result({
      by: 'manual', coverage: coverage({ never: 3 }), modelFallback: { reason: 'provider-gone' },
      notes: [{ code: 'semantic-failed', cause: { kind: 'model-error', hostCode: 'TIMEOUT', message: 'timed out' } }, { code: 'semantic-batched' }, { code: 'baseline-truncated' }],
    }) })
    const notes = [
      '内容检查没有完成（模型响应超时），这次只更新了规则检查。',
      '指令文件未读全或规则超过发送上限，只对照了其中一部分。',
      '选的模型现在用不了，这次改用了默认模型。',
    ]
    expect(lines().slice(1)).toEqual(notes)
    expect(within(card()).getByText(/^内容检查没有完成/)).toHaveAttribute('title', 'timed out')
    seeResult()
    leaveAndReturn('app')
    expect(lines()).toEqual(['项目和全局记忆里还有 3 条没查内容，下次接着查', ...notes])
  })

  it('没有可用模型、只做了规则检查：不写没有发现新问题；规则检查有新增时照写', () => {
    const view = (added: CheckupResult['added']) => result({ by: 'manual', added, notes: [{ code: 'model-unavailable' }], coverage: coverage({ never: 4, checkedNow: 0, stopped: 'model-unavailable' }) })
    openApp({ lastResult: view(added(0, 0)) })
    expect(lines()).toEqual(['项目和全局记忆里还有 4 条没查内容，下次接着查', '内容检查没有做：模型现在用不了，这次只更新了规则检查。'])
    cleanup()
    openApp({ lastResult: view(added(0, 2)) })
    expect(lines()[0]).toBe('项目和全局记忆里还有 4 条没查内容，下次接着查·新增 2 件建议关注 ›')
  })

  it('模型用不了的手动体检写明只更新了规则检查', () => {
    openApp({ lastResult: result({ by: 'manual', notes: [{ code: 'model-unavailable', cause: { kind: 'model-error', hostCode: 'AUTH' } }] }) })
    expect(lines()).toContain('内容检查没有做：模型现在用不了（API key 无效或没有权限），这次只更新了规则检查。')
  })

  it('记忆都查过、比对组合的一批出错：算没查完，不说查了几条，也不说没有新问题', () => {
    const failed = result({ by: 'manual', usageTokens: 900, notes: [{ code: 'semantic-failed', cause: { kind: 'model-error', message: 'timeout', hostCode: 'TIMEOUT' } }], coverage: coverage({ stopped: 'batch-failed', pairs: { total: 9, pending: 4 } }) })
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: failed } } }) } })
    expect(title()).toBe('体检没查完')
    expect(lines()[0]).toBe('查过的部分没有发现新问题·用了约 900 token')
  })

  it('还有组合没比完：写还有几组，链接打开设置里的 token 上限；比完了不写', () => {
    const openSettings = vi.fn()
    const view = (left: number) => checkups({ scopes: { '/w/app': { lastResult: result({ coverage: coverage({ pairs: { total: 9, pending: left } }) }) } } })
    const { nav, gateway } = open(APP, { views: { checkups: view(4) } }, { openSettings })
    expect(lines()[1]).toBe('还有 4 组相关记忆没比完，下次体检接着比；调高单次体检的 token 上限，一次能比更多。 改 token 上限 ›')
    fireEvent.click(within(card()).getByRole('button', { name: '改 token 上限 ›' }))
    expect(openSettings).toHaveBeenCalledTimes(1)
    expect(nav.takeSettingsFocus()).toBe('checkupTokenCap')
    seeResult()
    leaveAndReturn('app')
    expect(lines()[1]).toMatch(/^还有 4 组相关记忆没比完/)
    act(() => { gateway.setView('checkups', view(0)) })
    expect(lines()).toHaveLength(1)
  })

  it('宿主打不开设置页：组合那一行只写提示、没有链接', () => {
    openApp({ lastResult: result({ coverage: coverage({ pairs: { total: 9, pending: 4 } }) }) })
    expect(lines()[1]).toBe('还有 4 组相关记忆没比完，下次体检接着比；调高单次体检的 token 上限，一次能比更多。')
  })

  it('待处理记录读不全：最后一行写件数可能不全', () => {
    openApp({ lastResult: result() }, {}, { views: { pending: { ...pending, isIncomplete: true } } })
    expect(lines().at(-1)).toBe('待处理记录有读不出的，件数可能不全')
  })
})

describe('单个范围：最近一次是助手在对话里做的', () => {
  it('自动体检没查完之后助手查全了：写体检完成，按健康视图的覆盖，不写那次自动体检的新增、用量和说明', () => {
    openApp(
      { lastCheckupAt: NOW - HOUR, lastCheckupBy: 'agent', lastResult: result({
        completedAt: NOW - DAY, coverage: coverage({ never: 5 }), added: added(3, 0), usageTokens: 900, notes: [{ code: 'baseline-missing' }],
      }) },
      { coverage: coverage(), changedSinceCheckup: 2 },
    )
    expect(title()).toBe('体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·之后有 2 条新增或改动'])
  })

  it('助手那次没查全：写体检没查完和还有几条', () => {
    openApp({ lastResult: null }, { coverage: coverage({ never: 2, stopped: 'cap' }) })
    expect(title()).toBe('体检没查完')
    expect(lines()).toEqual(['项目和全局记忆里还有 2 条没查内容，下次接着查'])
  })

  it('助手那次有记忆没读出来：没有条数可写，写明是这个原因', () => {
    openApp({ lastResult: null }, { coverage: coverage({ isReadComplete: false }) })
    expect(title()).toBe('体检没查完')
    expect(lines()).toEqual(['有记忆这次没读出来，这次的结果只覆盖读到的部分。'])
  })
})

describe('单个范围：还没有做完的体检', () => {
  const never = { lastCheckupAt: null }

  it('从没体检过：只有标题', () => {
    openApp(never, never)
    expect(title()).toBe('还没体检过')
    expect(lines()).toEqual([])
  })

  it('从没完成过、有看过的手动结果：照那次的结果写，原因还在', () => {
    openApp({ ...never, lastResult: result({ by: 'manual', coverage: coverage({ never: 4 }), notes: [{ code: 'model-unavailable' }] }) }, never)
    seeResult()
    leaveAndReturn('app')
    expect(title()).toBe('体检没查完')
    expect(lines()).toEqual(['项目和全局记忆里还有 4 条没查内容，下次接着查', '内容检查没有做：模型现在用不了，这次只更新了规则检查。'])
  })

  it('项目没有记忆：只有一句说明', () => {
    openApp({ isCheckable: false, ...never }, {})
    expect(title()).toBe('这个项目暂时没有记忆，没有可体检的内容。')
    expect(lines()).toEqual([])
  })

  it('手动体检没做成之后记忆删光了：那一句下面还写原因', async () => {
    const { gateway } = openApp({}, {}, failing({ ok: false, code: 'selection-unreadable' }))
    await act(async () => { runNow() })
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isCheckable: false } } })) })
    expect(title()).toBe('这个项目暂时没有记忆，没有可体检的内容。')
    expect(lines()).toEqual(['设置里保存的模型选择读不出，到设置页重新选一次就能恢复。'])
  })

  it('项目没有记忆、手动体检结果不明：那一句下面写结果不明', async () => {
    const { gateway } = openApp({}, {}, failing({ ok: false, code: 'outcome-unknown' }))
    await act(async () => { runNow() })
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isCheckable: false } } })) })
    expect(title()).toBe('这个项目暂时没有记忆，没有可体检的内容。')
    expect(lines()).toEqual(['连接中断，这次操作可能已经完成，以页面上显示的为准。'])
  })

  it('还在读只有一句；读不到时下面写原因', () => {
    const { gateway } = open(APP, { views: { health: { status: 'loading' }, checkups: checkups() } })
    expect(title()).toBe('正在读取…')
    expect(lines()).toEqual([])
    act(() => { gateway.setView('health', { status: 'error', message: 'boom' }) })
    expect(title()).toBe('读不到体检数据')
    expect(lines()).toEqual(['读取失败：boom'])
    // 另一份还在读：先当在读；读到了、这个项目没有记忆：只写没有记忆
    act(() => { gateway.setView('checkups', { status: 'loading' }) })
    expect([title(), ...lines()]).toEqual(['正在读取…'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isCheckable: false } } })) })
    expect(title()).not.toBe('读不到体检数据')
    expect(lines()).toEqual([])
  })

  it('体检视图还没读到时不下结论', () => {
    const { gateway } = open(APP, { views: { checkups: { status: 'loading' } } })
    expect(title()).toBe('正在读取…')
    act(() => { gateway.setView('checkups', { status: 'missing' }) })
    expect(title()).toBe('读不到体检数据')
    expect(lines()).toEqual(['还没有生成这份数据。'])
  })

  it('体检在配置里关了：只有一句', () => {
    open(APP, { views: { checkups: checkups({ governanceEnabled: false }) } })
    expect(title()).toBe('体检已在配置文件里关闭')
    expect(lines()).toEqual([])
  })
})

describe('单个范围：正在跑', () => {
  it('体检：标题写在查谁，小字说结果会写在这里', () => {
    openApp({ isInProgress: true, lastResult: result({ added: added(1, 0) }) })
    expect(title()).toBe('正在体检 app 的记忆')
    expect(lines()).toEqual(['可以先做别的，做完在这里写结果。'])
  })

  it('梦境占着：标题写梦境在运行，不说结果会写在这里', () => {
    openApp({ isInProgress: true, checkupDuty: 'dreams', dreams: { enabled: true, isOwn: false, run: { state: 'running', at: NOW } } })
    expect(title()).toBe('记忆梦境正在运行')
    expect(lines()).toEqual(['可以先做别的。'])
  })

  it.each([
    ['项目在整理', APP, '/w/app', 'organize', '正在整理 app 的主题索引'],
    ['全局在整理', GLOBAL, 'global', 'organize', '正在整理全局记忆的主题索引'],
    ['项目在处理还原', APP, '/w/app', 'restore', '正在处理 app 的梦境还原'],
    ['全局在处理还原', GLOBAL, 'global', 'restore', '正在处理全局记忆的梦境还原'],
  ] as const)('视图写着%s：标题照着写，不说结果会写在这里；「总览」另起一行写同一句', (_, scope, key, claimedBy, text) => {
    const { nav } = open(scope, { views: { checkups: checkups({ scopes: { [key]: { isInProgress: true, claimedBy } } }) } })
    expect(title()).toBe(text)
    expect(lines()).toEqual(['可以先做别的。'])
    act(() => { nav.update({ scope: ALL }) })
    expect(lines()[0]).toBe(text)
    expect(card()).not.toHaveTextContent('正在体检')
  })

  it('处理还原时梦境同时被认成正在运行：仍写还原', () => {
    openApp({ isInProgress: true, claimedBy: 'restore', checkupDuty: 'dreams', dreams: { enabled: true, isOwn: false, run: { state: 'running', at: NOW } } })
    expect(title()).toBe('正在处理 app 的梦境还原')
    expect(lines()).toEqual(['可以先做别的。'])
  })

  it('英文：处理还原时的标题', () => {
    const { gateway, nav } = open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { isInProgress: true, claimedBy: 'restore' } } }) } }, { locale: 'en' })
    expect(title()).toBe('Brewing Dreams restore in progress on app')
    expect(lines()).toEqual(['You can do something else meanwhile.'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { global: { isInProgress: true, claimedBy: 'restore' } } })); nav.update({ scope: GLOBAL }) })
    expect(title()).toBe('Brewing Dreams restore in progress on global memories')
  })

  it('结果不明、范围还在体检：两件事都写', async () => {
    const { gateway } = openApp({}, {}, failing({ ok: false, code: 'outcome-unknown' }))
    await act(async () => { runNow() })
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { isInProgress: true } } })) })
    expect(title()).toBe('正在体检 app 的记忆')
    expect(lines()).toEqual(['可以先做别的，做完在这里写结果。', '连接中断，这次操作可能已经完成，以页面上显示的为准。'])
  })
})

describe('单个范围：手动体检没做成', () => {
  it.each([
    ['拿不到模型', { ok: false, code: 'llm-unavailable', detail: 'no model' }, '这次没能体检', '拿不到体检用的模型（所选模型或默认模型现在用不了）。可以在设置里选一个可用模型，或者在对话里让 Agent 体检。'],
    ['模型选择读不出', { ok: false, code: 'selection-unreadable' }, '这次没能体检', '设置里保存的模型选择读不出，到设置页重新选一次就能恢复。'],
    ['还原没做完', { ok: false, code: 'busy', busyReason: 'restore-unfinished' }, '这次没能体检', '上次的还原没做完。先到记忆梦境的运行记录里处理完，再回来。'],
    ['体检关了', { ok: false, code: 'governance-disabled' }, '这次没能体检', '体检已在配置文件里关闭'],
    ['别的错误', { ok: false, code: 'failed', detail: 'disk full' }, '体检没做完', 'disk full'],
  ] as const)('%s：标题说没做成，小字只写原因', async (_name, r, expectedTitle, reason) => {
    openApp({ lastResult: result({ added: added(1, 0) }) }, {}, failing(r))
    await act(async () => { runNow() })
    expect(title()).toBe(expectedTitle)
    expect(lines()).toEqual([reason])
  })

  it('原话放在悬停提示里', async () => {
    openApp({}, {}, failing({ ok: false, code: 'llm-unavailable', detail: 'no model' }))
    await act(async () => { runNow() })
    expect(within(card()).getByText(/^拿不到体检用的模型/)).toHaveAttribute('title', 'no model')
  })

  it('结果不明不占标题：接在下面命中的情形后面', async () => {
    openApp({ lastResult: result() }, {}, failing({ ok: false, code: 'outcome-unknown' }))
    await act(async () => { runNow() })
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题', '连接中断，这次操作可能已经完成，以页面上显示的为准。'])
  })
})

describe('单个范围：自动体检没做完、停了', () => {
  const failure = (o: Partial<NonNullable<Entry['failure']>> = {}): NonNullable<Entry['failure']> => ({
    count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'model-error', hostCode: 'QUOTA', message: 'insufficient quota' }, ...o,
  })
  const partial = result({ coverage: coverage({ never: 2, stopped: 'batch-failed' }), usageTokens: 300, notes: [{ code: 'semantic-failed', cause: { kind: 'model-error' } }, { code: 'baseline-truncated' }] })

  it('写原因、什么时候再试、还差几条；「内容检查没有完成」和标题重复，不写', () => {
    openApp({ failure: failure(), lastResult: partial })
    expect(title()).toBe('自动体检没做完')
    expect(lines()).toEqual([
      '额度用完了，10 月 17 日 11:00 后再试。',
      '规则检查做完了，项目和全局记忆里还有 2 条没查内容。',
      '查过的部分没有发现新问题·用了约 300 token',
      '指令文件未读全或规则超过发送上限，只对照了其中一部分。',
    ])
    expect(within(card()).getByText(/^额度用完了/)).toHaveAttribute('title', 'insufficient quota')
  })

  it('到了重试上限写下次；全局记忆的那一句不提项目', () => {
    open(GLOBAL, { views: { checkups: checkups({ scopes: { global: { failure: failure({ isRetryLimitReached: true, retryAt: NOW + DAY }), lastResult: partial } } }) } })
    expect(lines().slice(0, 2)).toEqual(['额度用完了，下次 10 月 18 日 10:00。', '规则检查做完了，还有 2 条没查内容。'])
  })

  it('因出错没跑起来：不写上一次的规则检查、新增和用量', () => {
    openApp({ failure: failure({ cause: { kind: 'error', message: 'boom' } }), lastResult: { ...partial, completedAt: NOW - DAY } })
    expect(title()).toBe('自动体检没做完')
    expect(lines()).toEqual(['体检出错，10 月 17 日 11:00 后再试。'])
  })

  it('看过那次结果以后不再写新增，原因、条数、用量还在', () => {
    openApp({ failure: failure(), lastResult: { ...partial, added: added(2, 0), notes: [] } })
    expect(lines().at(-1)).toBe('新增 2 件待处理 ›·用了约 300 token')
    seeResult()
    leaveAndReturn('app')
    expect(lines()).toEqual(['额度用完了，10 月 17 日 11:00 后再试。', '规则检查做完了，项目和全局记忆里还有 2 条没查内容。', '用了约 300 token'])
  })

  it('最近一次结果是看过的手动体检：不把它的条数、用量写成这次自动体检的', () => {
    openApp({ failure: failure(), lastResult: { ...partial, by: 'manual' } })
    seeResult()
    leaveAndReturn('app')
    expect(title()).toBe('自动体检没做完')
    expect(lines()).toEqual(['额度用完了，10 月 17 日 11:00 后再试。'])
  })

  it('因有记忆没读出来而出错：写明是这个原因', () => {
    openApp({ failure: failure({ cause: { kind: 'error' } }), lastResult: result({ coverage: coverage({ isReadComplete: false }) }) })
    expect(lines()).toEqual(['体检出错，10 月 17 日 11:00 后再试。', '有记忆这次没读出来，这次的结果只覆盖读到的部分。'])
  })

  it.each([[undefined, '默认模型'], [true, '体检用的模型']] as const)('模型用不了：标题写已暂停，小字说是哪个模型（选的模型：%s）', (isSelectedModel, name) => {
    openApp({ modelUnavailable: { kind: 'model-error', hostCode: 'AUTH', ...(isSelectedModel === undefined ? {} : { isSelectedModel }) } })
    expect(title()).toBe('自动体检已暂停')
    expect(lines()).toEqual([`${name}现在用不了（API key 无效或没有权限）。`])
  })

  it('先失败过、重试时模型用不了：两样都记着时只说停用，不写已经过去的重试时间', () => {
    const both = { failure: failure({ retryAt: NOW - HOUR }), modelUnavailable: { kind: 'no-default-model' as const } }
    const { gateway } = openApp({ ...both, lastResult: partial })
    expect(title()).toBe('自动体检已暂停')
    expect(lines()).toEqual(['默认模型现在用不了（dsh 还没有可用的默认模型）。'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { ...both, lastResult: result({ by: 'manual' }) } } })) })
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题', '自动体检已暂停：默认模型现在用不了（dsh 还没有可用的默认模型）。'])
  })

  it('改成仅手动的范围不提旧的失败和停用', () => {
    openApp({ frequency: 'manual', failure: failure(), modelUnavailable: { kind: 'no-default-model' }, lastResult: result() })
    expect(title()).toBe('自动体检完成')
  })

  it('没看过的手动体检占标题：自动体检的状态带上主语接在后面', () => {
    const manual = result({ by: 'manual' })
    const { gateway } = openApp({ failure: failure(), lastResult: manual })
    expect(title()).toBe('体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题', '自动体检没做完：额度用完了，10 月 17 日 11:00 后再试。'])
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { modelUnavailable: { kind: 'no-default-model' }, lastResult: manual } } })) })
    expect(lines().at(-1)).toBe('自动体检已暂停：默认模型现在用不了（dsh 还没有可用的默认模型）。')
  })
})

describe('单个范围：开了记忆梦境', () => {
  const dreams = (o: Partial<Entry> = {}): Partial<Entry> => ({ checkupDuty: 'dreams', dreamsCoverage: 'ok', dreamsCheckedAt: NOW - DAY, lastCheckupAt: null, ...o })

  it.each<[string, AutoCheckupFrequency, Partial<Entry>, string]>([
    ['跟随默认', 7, {}, '关掉梦境后，按默认频率自动体检'],
    ['默认是仅手动', 'manual', {}, '关掉梦境后，只在你点「立即体检」时检查'],
    ['单独设过', 1, { isOwn: true, frequency: 7 }, '关掉梦境后，恢复每 7 天自动体检'],
    ['单独设的是仅手动', 7, { isOwn: true, frequency: 'manual' }, '关掉梦境后，只在你点「立即体检」时检查'],
  ])('%s：写由梦境代替、梦境查到哪了、关掉梦境后怎么查', (_name, all, own, note) => {
    open(APP, { views: { health: health({ changedSinceCheckup: 3 }), checkups: checkups({ all, scopes: { '/w/app': dreams({ frequency: all, ...own }) } }) } })
    expect(title()).toBe('自动体检由记忆梦境代替')
    expect(lines()).toEqual([`记忆梦境 10 月 16 日查过·${note}`])
  })

  it('没看过的手动体检占标题，后面接梦境的检查状态，不写之后的改动', () => {
    openApp(dreams({ lastCheckupAt: NOW - HOUR, lastResult: result({ by: 'manual' }) }), { changedSinceCheckup: 3 })
    expect(title()).toBe('体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题', '记忆梦境 10 月 16 日查过'])
  })

  it('梦境设置读不到：那一句接在命中的情形后面', () => {
    openApp({ checkupDuty: 'unknown', dreamsCoverage: 'unreadable', lastResult: result() })
    expect(title()).toBe('自动体检完成')
    expect(lines()).toEqual(['查了 44 条记忆·没有发现新问题', '读不到记忆梦境的设置，自动体检先暂停，手动体检照常'])
  })
})

describe('总览', () => {
  const SCOPES: readonly Key[] = ['global', '/w/app', '/w/blog']
  const EACH = '立即体检会逐个检查全局记忆和 2 个项目的记忆。'
  /** 三个范围都给同样的字段，再按范围覆盖。 */
  const every = (o: Partial<Entry>, own: Partial<Record<Key, Partial<Entry>>> = {}) =>
    Object.fromEntries(SCOPES.map(key => [key, { ...o, ...own[key] }])) as Partial<Record<Key, Partial<Entry>>>
  const openAll = (view: CheckupView, more: FakeGatewayInit = {}) => open(ALL, { ...more, views: { checkups: view, ...more.views } })
  const auto = (id: string, o: Partial<CheckupResult> = {}) => ({ lastResult: result({ checkupId: id, ...o }) })
  const failure: Entry['failure'] = { count: 1, retryAt: NOW + HOUR, isRetryLimitReached: false, cause: { kind: 'error' } }

  it('还在读：照旧一句', () => {
    const { gateway } = open(ALL, { views: { health: { status: 'loading' } } })
    expect(title()).toBe('正在读取…')
    act(() => { gateway.setView('health', { status: 'missing' }) })
    expect(title()).toBe('读不到体检数据')
  })

  it('正在跑「全部」', () => {
    openAll(checkups(), { respond: () => new Promise(() => {}) })
    runNow()
    expect(title()).toBe('正在体检全部记忆')
    expect(lines()).toEqual(['可以先做别的，做完在这里写结果。', EACH])
  })

  it('「全部」没做成：写原因', async () => {
    openAll(checkups({ scopes: every({}, { global: auto('g') }) }), failing({ ok: false, code: 'selection-unreadable' }))
    await act(async () => { runNow() })
    expect(title()).toBe('这次没能体检')
    expect(lines()).toEqual(['设置里保存的模型选择读不出，到设置页重新选一次就能恢复。', EACH])
  })

  it('只有一处在体检：标题照旧说总体情况，另起一行写是哪一处', () => {
    openAll(checkups({ scopes: every(auto('a'), { '/w/app': { failure }, '/w/blog': { ...auto('b'), isInProgress: true } }) }))
    expect(title()).toBe('app 的自动体检没做完')
    expect(lines()).toEqual(['正在体检 blog 的记忆', EACH])
  })

  it('「全部」结果不明：标题照旧，另起一行', async () => {
    openAll(checkups({ scopes: every(auto('a')) }), failing({ ok: false, code: 'outcome-unknown' }))
    await act(async () => { runNow() })
    expect(title()).toBe('自动体检都完成了')
    expect(lines()).toEqual(['连接中断，这次操作可能已经完成，以页面上显示的为准。', EACH])
  })

  it('没看过的「全部」结果：写新增和用量；看过以后还是最近一次，只去掉新增，不说成只查过一处', () => {
    const all = result({ checkupId: 'all1', by: 'manual', added: added(2, 0), usageTokens: 51_000 })
    openAll(checkups({ allResult: all, scopes: every(auto('all1', { by: 'manual' })) }))
    expect(title()).toBe('全部体检完成')
    expect(lines()).toEqual(['新增 2 件待处理 ›·用了约 51,000 token', EACH])
    seeResult()
    leaveAndReturn('总览')
    expect(title()).toBe('全部体检完成')
    expect(lines()).toEqual(['用了约 51,000 token', EACH])
  })

  it('「全部」体检里有一处比对组合出错：算那一处没查完', () => {
    const failed = coverage({ stopped: 'model-unavailable', pairs: { total: 9, pending: 4 } })
    openAll(checkups({ allResult: result({ checkupId: 'all1', by: 'manual' }), scopes: every(auto('all1', { by: 'manual' }), { '/w/app': auto('all1', { by: 'manual', coverage: failed }) }) }))
    expect(title()).toBe('全部体检没查完')
    expect(lines().slice(0, 2)).toEqual(['查过的部分没有发现新问题', '有 1 处还有内容没查，下次接着查'])
  })

  it('「全部」体检里有一处是上一个发布版写的、内容检查没做成：算那一处没查完', () => {
    const failed = auto('all1', { by: 'manual', coverage: undefined, notes: [{ code: 'semantic-failed' }] })
    openAll(checkups({ allResult: result({ checkupId: 'all1', by: 'manual' }), scopes: every(auto('all1', { by: 'manual' }), { '/w/app': failed }) }))
    expect(title()).toBe('全部体检没查完')
    expect(lines()[0]).toBe('查过的部分没有发现新问题')
  })

  it('看过的「全部」结果之后又单独查过一处：写那一处', () => {
    const all = result({ checkupId: 'all1', by: 'manual', completedAt: NOW - DAY })
    const { gateway } = openAll(checkups({ all: 'manual', allResult: all, scopes: every(auto('all1', { by: 'manual', completedAt: NOW - DAY })) }))
    seeResult()
    leaveAndReturn('总览')
    act(() => { gateway.setView('checkups', checkups({ all: 'manual', allResult: all, scopes: every({ lastCheckupAt: NOW - DAY, ...auto('all1', { by: 'manual', completedAt: NOW - DAY }) }, { '/w/app': auto('later', { by: 'manual' }) }) })) })
    expect(title()).toBe('最近一次体检：10 月 17 日 · app')
  })

  it('没看过的「全部」结果排在自动体检停了前面', () => {
    openAll(checkups({ allResult: result({ checkupId: 'all1', by: 'manual' }), scopes: every({}, { '/w/app': { failure } }) }))
    expect(title()).toBe('全部体检完成')
  })

  it('指令文件没读到不算没查完：「全部」和自动体检都是', () => {
    const missing = { coverage: coverage({ baseline: 'unavailable' as const }) }
    const { gateway } = openAll(checkups({ allResult: result({ checkupId: 'all1', by: 'manual' }), scopes: every(auto('all1', { by: 'manual', ...missing })) }))
    expect(title()).toBe('全部体检完成')
    act(() => { gateway.setView('checkups', checkups({ scopes: every(auto('a', missing)) })) })
    expect(title()).toBe('自动体检都完成了')
  })

  it('这次「全部」有范围没查全：标题写没查完，写有几处；几个范围同一条说明只写一行', () => {
    const all = result({ checkupId: 'all1', by: 'manual', coverage: undefined, notes: [{ code: 'baseline-missing' }, { code: 'baseline-missing' }] })
    const cut = auto('all1', { by: 'manual', coverage: coverage({ never: 1 }) })
    openAll(checkups({ allResult: all, scopes: every(auto('all1', { by: 'manual' }), { '/w/app': cut, '/w/blog': cut }) }))
    expect(title()).toBe('全部体检没查完')
    expect(lines()).toEqual([
      '查过的部分没有发现新问题', '有 2 处还有内容没查，下次接着查', '这次没能读取指令文件，没有检查记忆和它的冲突。', EACH,
    ])
  })

  it('有范围之后又单独查过：这次的覆盖拼不回来，不算没查全，也不说没有发现新问题', () => {
    const all = result({ checkupId: 'all1', by: 'manual', coverage: undefined })
    openAll(checkups({ allResult: all, scopes: every(auto('all1', { by: 'manual' }), { '/w/app': auto('later', { by: 'manual', coverage: coverage({ never: 1 }) }) }) }))
    expect(title()).toBe('全部体检完成')
    expect(lines()).toEqual(['查过的部分没有发现新问题', EACH])
  })

  it('「全部」结果占着标题：没看过的自动体检新增另起一行', () => {
    openAll(checkups({ allResult: result({ checkupId: 'all1', by: 'manual', coverage: undefined }), scopes: every({}, { '/w/app': auto('au', { added: added(1, 2) }) }) }))
    expect(lines()).toContain('自动体检新增 1 件待处理 ›·2 件建议关注 ›')
  })

  it.each<[string, Partial<Record<Key, Partial<Entry>>>, string]>([
    ['一处项目', { '/w/app': { failure } }, 'app 的自动体检没做完'],
    ['只有全局', { global: { modelUnavailable: { kind: 'no-default-model' } } }, '全局记忆的自动体检没做完'],
    ['几处', { 'global': { failure }, '/w/app': { modelUnavailable: { kind: 'no-default-model' } } }, '2 处的自动体检没做完'],
  ])('自动体检没做完或停了：%s', (_name, own, expected) => {
    openAll(checkups({ scopes: every({ ...auto('a', { usageTokens: 100 }) }, own) }))
    expect(title()).toBe(expected)
    expect(lines()).toEqual(['共用了约 300 token', EACH])
  })

  it('自动体检停了、而且一处都没体检过：先说停了', () => {
    openAll(checkups({ scopes: every({ lastCheckupAt: null, modelUnavailable: { kind: 'no-default-model' } }) }))
    expect(title()).toBe('3 处的自动体检没做完')
  })

  it('改成仅手动的、开了梦境的范围不算自动范围：旧的失败不占标题', () => {
    openAll(checkups({ scopes: every(auto('a'), { 'global': { failure, frequency: 'manual', isOwn: true }, '/w/app': { failure, checkupDuty: 'dreams' } }) }))
    expect(title()).toBe('自动体检都完成了')
  })

  it('每处都没体检过', () => {
    openAll(checkups({ scopes: every({ lastCheckupAt: null }) }))
    expect(title()).toBe('还没体检过')
    expect(lines()).toEqual([EACH])
  })

  it('没有记忆的项目不算', () => {
    openAll(checkups({ scopes: every({ lastCheckupAt: null }, { '/w/blog': { isCheckable: false, lastCheckupAt: NOW - DAY } }) }))
    expect(title()).toBe('还没体检过')
  })

  it('有自动体检没查完：一处写名字，几处写个数', () => {
    const cut = (id: string) => auto(id, { coverage: coverage({ changed: 1 }) })
    const { gateway } = openAll(checkups({ scopes: every(auto('a'), { '/w/app': cut('b') }) }))
    expect(title()).toBe('app 的自动体检没查完')
    act(() => { gateway.setView('checkups', checkups({ scopes: every(auto('a'), { '/w/app': cut('b'), '/w/blog': cut('c') }) })) })
    expect(title()).toBe('2 处的自动体检没查完')
  })

  it('有的没查完、有的还没体检过：先说没查完', () => {
    openAll(checkups({ scopes: every(auto('a'), { '/w/app': auto('b', { coverage: coverage({ changed: 1 }) }), '/w/blog': { lastCheckupAt: null, lastResult: null } }) }))
    expect(title()).toBe('app 的自动体检没查完')
  })

  it('自动体检没查完之后助手又查过：最近一次不是自动体检，不说没查完', () => {
    openAll(checkups({ scopes: every(auto('a'), { '/w/app': { ...auto('b', { coverage: coverage({ never: 3 }) }), lastCheckupAt: NOW - 60_000 } }) }))
    expect(title()).toBe('最近一次体检：10 月 17 日 · app')
  })

  it('新增合计含项目体检顺带发现的全局新增；用量不算手动体检的', () => {
    openAll(checkups({ scopes: every({}, {
      'global': auto('a', { by: 'manual', usageTokens: 9000 }),
      '/w/app': { ...auto('b', { usageTokens: 500, added: added(1, 0), globalAdded: added(2, 1) }), failure },
      '/w/blog': auto('c', { usageTokens: 100 }),
    }) }))
    expect(lines()).toEqual(['新增 3 件待处理 ›·新增 1 件建议关注 ›·共用了约 600 token', EACH])
  })

  it('自动体检都查全了：写没看过的新增合计和总用量；看过以后只剩用量', () => {
    openAll(checkups({ scopes: every({}, { 'global': auto('a', { usageTokens: 1000, added: added(1, 0) }), '/w/app': auto('b', { usageTokens: 50_000, added: added(1, 1) }), '/w/blog': auto('c') }) }))
    expect(title()).toBe('自动体检都完成了')
    expect(lines()).toEqual(['新增 2 件待处理 ›·新增 1 件建议关注 ›·共用了约 51,000 token', EACH])
    seeResult()
    leaveAndReturn('总览')
    expect(title()).toBe('自动体检都完成了')
    expect(lines()).toEqual(['共用了约 51,000 token', EACH])
  })

  it('有自动范围还没体检过', () => {
    openAll(checkups({ scopes: every(auto('a'), { '/w/app': { lastCheckupAt: null, lastResult: null }, '/w/blog': { lastCheckupAt: null, lastResult: null } }) }))
    expect(title()).toBe('2 处还在等第一次自动体检')
  })

  it('只手动查过、刚开自动：写最近一次体检和那次的用量，不说自动体检完成', () => {
    openAll(checkups({ scopes: every({ lastCheckupAt: NOW - DAY, ...auto('m', { by: 'manual', completedAt: NOW - DAY }) }, {
      '/w/app': { lastCheckupAt: NOW - HOUR, ...auto('n', { by: 'manual', usageTokens: 700 }) },
    }) }))
    expect(title()).toBe('最近一次体检：10 月 17 日 · app')
    expect(lines()).toEqual(['用了约 700 token', EACH])
  })

  it('最近一次是手动体检、别处有没看过的自动体检新增：另起一行写', () => {
    openAll(checkups({ scopes: every({ lastCheckupAt: NOW - DAY, ...auto('m', { by: 'manual', completedAt: NOW - DAY }) }, {
      'global': { lastCheckupAt: NOW - DAY, ...auto('g', { completedAt: NOW - DAY, added: added(2, 1) }) },
      '/w/app': auto('n', { by: 'manual', usageTokens: 700 }),
    }) }))
    expect(title()).toBe('最近一次体检：10 月 17 日 · app')
    expect(lines()).toEqual(['用了约 700 token', '自动体检新增 2 件待处理 ›·1 件建议关注 ›', EACH])
  })

  it('没查成的手动体检只写了结果：也算那时查过', () => {
    const old = { lastCheckupAt: NOW - 3 * DAY }
    openAll(checkups({ all: 'manual', scopes: every(old, { '/w/app': { ...old, ...auto('m', { by: 'manual', notes: [{ code: 'model-unavailable' }] }) }, '/w/blog': { lastCheckupAt: NOW - DAY } }) }))
    expect(title()).toBe('最近一次体检：10 月 17 日 · app')
  })

  it('最近一次是助手或梦境做的：写范围名，不写用量', () => {
    const old = { lastCheckupAt: NOW - 3 * DAY, lastResult: result({ by: 'manual', completedAt: NOW - 3 * DAY, usageTokens: 700 }) }
    const { gateway } = openAll(checkups({ all: 'manual', scopes: every(old, { '/w/app': { ...old, lastCheckupAt: NOW - DAY } }) }))
    expect(title()).toBe('最近一次体检：10 月 16 日 · app')
    expect(lines()).toEqual([EACH])
    act(() => { gateway.setView('checkups', checkups({ all: 'manual', scopes: every(old, { '/w/blog': { ...old, checkupDuty: 'dreams', dreamsCheckedAt: NOW - HOUR } }) })) })
    expect(title()).toBe('最近一次体检：10 月 17 日 · blog')
    expect(lines()).toEqual([EACH])
  })

  it('梦境设置读不到、待处理记录读不全各占最后一行', () => {
    openAll(
      checkups({ scopes: every({ checkupDuty: 'unknown', dreamsCoverage: 'unreadable' }) }),
      { views: { pending: { ...pending, isIncomplete: true } } },
    )
    expect(lines().slice(-2)).toEqual(['读不到记忆梦境的设置，自动体检先暂停，手动体检照常', '待处理记录有读不出的，件数可能不全'])
  })
})

describe('读屏与英文', () => {
  it('状态变了读屏能听到：标题和小字在同一块实时区域里', () => {
    const { gateway } = openApp({ isInProgress: true })
    const region = card().querySelector<HTMLElement>('[aria-live="polite"]')!
    expect(region).toHaveTextContent('正在体检 app 的记忆')
    act(() => { gateway.setView('checkups', checkups({ scopes: { '/w/app': { lastResult: result() } } })) })
    expect(region).toHaveTextContent('自动体检完成')
    expect(region).toHaveTextContent('没有发现新问题')
  })

  it('英文界面：没有可用模型时不说没有新问题，健康分不说没体检过', () => {
    const never = { lastCheckupAt: null, lastResult: result({ by: 'manual', notes: [{ code: 'model-unavailable' }], coverage: coverage({ never: 4, checkedNow: 0, stopped: 'model-unavailable' }) }) }
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': never } }), health: health({ lastCheckupAt: null }) } }, { locale: 'en' })
    expect(lines()).toEqual(['4 memories in this project and global memories still need a content check; the next checkup continues', 'The content check was skipped: the model is unavailable right now; only the rule check was updated.'])
    expect(screen.getAllByText('Scored once a checkup is complete').length).toBeGreaterThan(0)
  })

  it('英文界面', () => {
    open(APP, { views: { checkups: checkups({ scopes: { '/w/app': { lastResult: result({ usageTokens: 41_200, coverage: coverage({ never: 1 }) }) } } }) } }, { locale: 'en' })
    expect(title()).toBe('Auto checkup incomplete')
    expect(lines()).toEqual(['1 memory in this project and global memories still needs a content check; the next checkup continues·No new issues in the part checked·Used about 41,200 tokens'])
  })
})
