import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type LibraryView, type MemoryCard, type MemoryCommand, type MemoryCommandResult, type PendingItem, type Suggestion } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { expectFootButtonsGrouped, memory, mockMemoryTextOverflow, NOW } from '../test-utils.tsx'
import { memoryCardCss } from '../ui/MemoryCard.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { unifiedCss } from './unified.tsx'
import { modelEditCss } from './model-edit.tsx'
import { editCss } from './edit.tsx'
import { suggestionCss } from './suggestion.tsx'
import { PendingTab } from './PendingTab.tsx'
import { SESSION, config, expectReasonOnly, horizontal, overflow, scannedHealth, secret, setup, unreadable, view } from './test-pending.tsx'

// 待处理卡的统一排法：正文对照、建议块的理由、卡底两个按钮、「其他处理」的输入区，以及每种卡接到的现有命令。

const DAY = 86_400_000
/** 卡上的「更新于」：两栏信息行的第二行写它。 */
const UPDATED = new Date(2026, 8, 12).getTime()
const LAYER = { kind: 'workspace', workspacePath: '/w/app' } as const
const mem = (id: string, overrides: Partial<MemoryCard> = {}) =>
  memory({ id, name: `记忆 ${id}`, content: `${id} 的内容。`, filePath: `/m/app/${id}.md`, digest: `sha1:${id}`, updatedAt: UPDATED, ...overrides })
const advice = (type: Extract<PendingItem, { kind: 'advice' }>['type'], memories: MemoryCard[], extra: Partial<Extract<PendingItem, { kind: 'advice' }>> = {}): PendingItem =>
  ({ kind: 'advice', level: 'advice', type, memories, ...extra })

const A = mem('a', { name: 'postgres-in-tests' })
const B = mem('b', { name: 'mock-db-in-tests' })
const keepA: Suggestion = { id: 'sg_1', action: 'keep-a', reason: 'A 是你明确说过的。', isSourced: false, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'forget', memoryId: 'b' }] }
const conflict = (extra: Partial<Extract<PendingItem, { kind: 'conflict-horizontal' }>> = {}): PendingItem => ({ ...horizontal, left: A, right: B, ...extra })
const vertical = (extra: Partial<Extract<PendingItem, { kind: 'conflict-vertical' }>> = {}): PendingItem => ({
  kind: 'conflict-vertical', level: 'your-call', decisionId: 'd-v', firstSeenAt: 2, summary: '包管理器和指令文件矛盾', memory: mem('v', { content: '用 npm。' }),
  baselineRef: 'AGENTS.md：用 pnpm 装依赖', suggestion: { id: 'sg_v', action: 'delete', reason: '指令文件是团队约定。', isSourced: false, ops: [{ kind: 'forget', memoryId: 'v' }] },
  ...extra,
})
const OLD = mem('old', { name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * DAY })
const NEW = mem('new', { name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - DAY })
const missed: PendingItem = { kind: 'missed-change', level: 'advice', decisionId: 'd-m', firstSeenAt: 3, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW, current: 'new' }
const held: PendingItem = {
  kind: 'important-pending', level: 'your-call', decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW,
  scopes: [LAYER], fromKind: 'conflict', cause: 'important', verdicts: ['adopt', 'keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'as-versions'],
  proposal: { change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的', excerpts: [] },
}
const crossDup: PendingItem = {
  kind: 'cross-duplicate', level: 'your-call', decisionId: 'd-x', firstSeenAt: 4, summary: '两个项目都写了用 vitest',
  memories: [mem('x1', { workspacePath: '/w/app' }), mem('x2', { workspacePath: '/w/web', filePath: '/m/web/x2.md' })], promoteId: 'x1',
}
const promote: PendingItem = { kind: 'promote-candidate', level: 'your-call', decisionId: 'd-p', firstSeenAt: 5, memory: mem('p') }
const pair = advice('redundancy', [mem('r1'), mem('r2')], { reason: '「记忆 r1」和「记忆 r2」都写了测试数据库' })
const baselineDup = advice('redundancy', [mem('rb')], { reason: '指令文件里写过同样的话', baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖', path: '/w/app/AGENTS.md' } })
const expired = advice('expired', [mem('e1', { validTo: new Date(2026, 8, 30).getTime() })])
const stale = advice('stale', [mem('s1', { lastConfirmedAt: new Date(2026, 5, 1).getTime() })])
const bloat = advice('bloat', [mem('b1', { content: 'x'.repeat(2400) })])
const unclear = advice('unclear', [mem('u1')], { reason: '没写清「那个超时」指什么' })
const toGlobal = advice('misplaced', [mem('mg')], { reason: '「记忆 mg」对所有项目都适用' })
const toProject = advice('misplaced', [mem('mp', { scope: 'global', workspacePath: undefined, filePath: '/m/global/mp.md' })], { reason: '只和 app 项目有关' })
const MODEL = { model: 'deepseek-v4-flash' }

const cardOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('article')!
/** 卡底按钮行（不含原位确认）里的按钮名。 */
const rowOf = (card: HTMLElement) => [...card.querySelectorAll('.pm-unified-actions > button')].map(b => b.textContent)
/** 卡上除了右上角的叉和信息行的打开文件图标以外的按钮。 */
const actionButtons = (card: HTMLElement) => within(card).getAllByRole('button').filter(b => !b.classList.contains('pm-open-file') && !b.classList.contains('pm-dismiss')).map(b => b.textContent)
const directOf = () => within(screen.getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)
const commonsOf = () => within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button').map(b => b.textContent)
const click = async (name: string | RegExp, scope: HTMLElement = document.body) => { await act(async () => { fireEvent.click(within(scope).getByRole('button', { name })) }) }

afterEach(() => { vi.restoreAllMocks() })

describe('统一排法：两条对照的卡面', () => {
  it.each([
    ['内容重复', pair],
    ['漏记了一次变化', missed],
    [horizontal.summary, conflict({ suggestion: keepA })],
  ] as const)('%s：A、B 两栏，栏头是字母，栏里除了打开文件的图标没有别的按钮', (title, item) => {
    setup([item])
    const card = cardOf(title)
    for (const side of ['A', 'B'] as const) {
      const column = within(card).getByRole('region', { name: `记忆 ${side}` })
      expect(column).toHaveClass('pm-unified-box')
      expect(column.querySelector('.pm-unified-head .pm-ab')?.textContent).toBe(side)
      expect(within(column).getAllByRole('button').every(b => b.classList.contains('pm-open-file'))).toBe(true)
    }
  })

  it('长原文封顶在栏内滚动：原文区可以用键盘聚焦，读屏名称写明是哪一条的原文', () => {
    mockMemoryTextOverflow()
    setup([pair])
    const text = screen.getByRole('region', { name: '「记忆 r1」的原文，可滚动' })
    expect(text).toHaveAttribute('tabindex', '0')
    expect(text).toHaveClass('pm-mc-text--scroll')
    expect(text.closest('.pm-unified-box')).toBe(screen.getByRole('region', { name: '记忆 A' }))
  })

  it('两栏等高：栏按较高一栏拉齐，栏内正文从顶部排起，信息行沉到栏底', () => {
    expect(unifiedCss).toMatch(/\.pm-unified-pair \{[^}]*align-items: stretch/)
    expect(unifiedCss).toMatch(/\.pm-mc \{[^}]*justify-content: flex-start/)
    expect(unifiedCss).toMatch(/\.pm-mc-metarow[^{]*\{[^}]*margin-top: auto/)
  })

  it.each([
    ['漏记了一次变化', missed, 'B', '建议留作当前'],
    ['几个项目各记了同一件事', crossDup, 'A', '建议提升这条'],
  ] as const)('%s：推荐标签在栏头，紧跟字母，不夹在原文里', (title, item, side, label) => {
    setup([item])
    const column = within(cardOf(title)).getByRole('region', { name: `记忆 ${side}` })
    const head = column.querySelector('.pm-unified-head')!
    expect(head.textContent).toBe(`${side}${label}`)
    expect(column.querySelector('.pm-mc-text')?.textContent).not.toContain(label)
  })

  it('两栏的信息行排法一致：日期都在第二行', () => {
    setup([pair])
    for (const side of ['A', 'B']) {
      const lines = [...screen.getByRole('region', { name: `记忆 ${side}` }).querySelectorAll('.pm-mc-line')].map(l => l.textContent)
      expect(lines).toHaveLength(2)
      expect(lines[1]).toBe('9 月 12 日')
    }
  })

  it('三条以上的重复：各条一栏，栏里除了打开文件的图标没有按钮；删除收进「其他处理」的直接处理', async () => {
    const three = advice('redundancy', [mem('d1'), mem('d2'), mem('d3')])
    const { commands } = setup([three])
    const card = cardOf('内容重复')
    for (const box of card.querySelectorAll('.pm-unified-box')) expect([...box.querySelectorAll('button')].every(b => b.classList.contains('pm-open-file'))).toBe(true)
    await click('其他处理', card)
    expect(directOf()).toEqual(['删除「记忆 d1」', '删除「记忆 d2」', '删除「记忆 d3」'])
    await click('删除「记忆 d2」')
    await click('删除', within(card).getByRole('group', { name: '「记忆 d2」进最近删除。' }))
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'd2', layer: LAYER }])
  })
})

describe('统一排法：卡底只有两个按钮', () => {
  it.each([
    ['横向冲突（有建议）', horizontal.summary, conflict({ suggestion: keepA }), {}, ['其他处理', '按建议处理']],
    ['横向冲突（没建议、能生成）', horizontal.summary, conflict({ noSuggestion: { code: 'not-generated' } }), MODEL, ['其他处理', '给出建议']],
    ['横向冲突（没建议、不能生成）', horizontal.summary, conflict({ left: mem('a', { hasSecret: true }), noSuggestion: { code: 'has-secret' } }), {}, ['其他处理']],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), {}, ['其他处理', '按建议处理']],
    ['重要、等你定', '重要记忆有变化，等你定', held, {}, ['其他处理', '按建议处理']],
    ['漏记的变化', '漏记了一次变化', missed, {}, ['其他处理', '按建议处理']],
    ['跨项目重复', '几个项目各记了同一件事', crossDup, {}, ['其他处理', '按建议处理']],
    ['提升候选', '这条适合所有项目', promote, {}, ['其他处理', '按建议处理']],
    ['两条重复', '内容重复', pair, {}, ['其他处理', '按建议处理']],
    ['和指令文件重复', '和指令文件重复', baselineDup, {}, ['其他处理', '按建议处理']],
    ['已过有效期', '已过有效期', expired, {}, ['其他处理', '按建议处理']],
    ['很久没确认', '很久没确认', stale, {}, ['其他处理', '按建议处理']],
    ['内容过长', '内容过长', bloat, {}, ['其他处理', '按建议处理']],
    ['表述不清', '表述不清', unclear, {}, ['其他处理', '按建议处理']],
    ['放错层（项目→全局）', '放错层', toGlobal, {}, ['其他处理', '按建议处理']],
    ['放错层（全局→项目）', '放错层', toProject, {}, ['其他处理', '按建议处理']],
  ] as const)('%s', (_label, title, item, init: FakeGatewayInit, buttons) => {
    setup([item], init)
    const card = cardOf(title)
    expect(rowOf(card)).toEqual(buttons)
    expect(actionButtons(card)).toEqual(buttons)
  })
})

describe('保持原样的卡：不套统一的按钮行', () => {
  const exception: PendingItem = { kind: 'exception', level: 'advice', decisionId: 'd-e', firstSeenAt: 2, summary: '老脚本目录另用 npm', memories: [mem('ex1'), mem('ex2')] }
  const verticalException: PendingItem = { kind: 'exception', level: 'advice', decisionId: 'd-e2', firstSeenAt: 3, summary: '这个项目的发布另有流程', memories: [mem('ex3')], baselineRef: 'AGENTS.md：发布走 CI' }
  const premise: PendingItem = { kind: 'premise-changed', level: 'your-call', decisionId: 'd-pc', firstSeenAt: 4, summary: '「暂停归档」依据的「归档容量」改过了', decision: mem('pd'), premise: mem('pp') }
  const globalDefault: PendingItem = { kind: 'global-default', level: 'advice', decisionId: 'd-g', cardFingerprint: 'cf-1', memory: mem('g', { scope: 'global', workspacePath: undefined }), projects: [{ workspace: '/w/web', counterparts: [{ kind: 'memory', quote: '这里缩进四个空格。' }], moreCount: 0 }] }
  const orphan = advice('orphan', [mem('o1')])

  it.each([
    ['含密钥', secret],
    ['例外（两条）', exception],
    ['例外（指令文件）', verticalException],
    ['依据改过了', premise],
    ['超出上限', overflow],
    ['读不出的文件', unreadable],
    ['全局默认', globalDefault],
    ['指向的旧记忆已不在', orphan],
  ] as const)('%s：卡上没有「其他处理」「按建议处理」', (_label, item) => {
    setup([item as PendingItem])
    const card = screen.getByRole('article')
    expect(card.querySelector('.pm-unified-actions')).toBeNull()
    expect(within(card).queryByRole('button', { name: '按建议处理' })).toBeNull()
    expect(within(card).queryByRole('button', { name: '其他处理' })).toBeNull()
  })
})

describe('统一排法：「其他处理」的输入区', () => {
  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), '想怎么处理这两条？', ['保留 B', '新的替换旧的', '都保留，不算冲突'], ['两者融合', '以一条为准']],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), '想怎么处理这条？', ['都保留，不算冲突'], ['改写这条记忆', '限定适用范围']],
    ['重要、等你定', '重要记忆有变化，等你定', held, '想怎么处理这两条？', ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'], ['两者融合', '分情形合成一条']],
    ['漏记的变化', '漏记了一次变化', missed, '想怎么处理这两条？', ['都保留，不算冲突', '改留「port-8100」作当前'], ['合成一条']],
    ['提升候选', '这条适合所有项目', promote, '想怎么处理这条？', [], ['去掉项目名']],
    ['两条重复', '内容重复', pair, '想怎么处理这两条？', ['删除 A', '删除 B'], []],
    ['和指令文件重复', '和指令文件重复', baselineDup, '想怎么处理这条？', ['保留，不再提醒'], ['只留差异']],
    ['已过有效期', '已过有效期', expired, '想怎么处理这条？', ['保留，不再提醒'], ['改成现在的做法']],
    ['很久没确认', '很久没确认', stale, '想怎么处理这条？', ['删除这条'], ['纠正内容', '补充信息']],
    ['内容过长', '内容过长', bloat, '想怎么处理这条？', ['自己动手改'], []],
    ['表述不清', '表述不清', unclear, '想怎么处理这条？', ['自己动手改'], ['补充信息']],
    ['放错层（项目→全局）', '放错层', toGlobal, '想怎么处理这条？', ['保留，不再提醒'], ['去掉项目名']],
  ] as const)('%s：提问、「直接处理」一排、「常用要求」是这种卡的几项（建议本身交给模型做的那项不重复列，一项不剩就不出这一行），要求框只有通用占位；要求空着时「交给模型整理」不可点，底部没有提示句', async (_label, title, item, ask, direct, requests) => {
    setup([item])
    await click('其他处理', cardOf(title))
    const box = screen.getByRole('textbox', { name: ask })
    expect(box).toHaveAttribute('placeholder', '写下你的要求')
    // 一项都没有时不出「直接处理」那一块（提升候选的「留在本项目」在右上角的叉上）
    if (direct.length === 0) expect(screen.queryByRole('group', { name: '直接处理' })).toBeNull()
    else expect(directOf()).toEqual(direct)
    expect(screen.queryByRole('group', { name: '常用要求' }) ? commonsOf() : []).toEqual(requests)
    expect(screen.getByRole('button', { name: '交给模型整理' })).toHaveAttribute('aria-disabled', 'true')
    expect(screen.queryByText('先写要求，或从常用处理里选一个')).toBeNull()
    expect(screen.queryByText('先写要求，或从常用要求开个头')).toBeNull()
    fireEvent.change(box, { target: { value: '照我说的改' } })
    expect(screen.getByRole('button', { name: '交给模型整理' })).not.toHaveAttribute('aria-disabled')
  })

  it('放错层（全局→项目）：没有常用要求，要求框只有通用占位', async () => {
    setup([toProject])
    await click('其他处理', cardOf('放错层'))
    expect(screen.getByRole('textbox', { name: '想怎么处理这条？' })).toHaveAttribute('placeholder', '写下你的要求')
    expect(screen.queryByRole('group', { name: '常用要求' })).toBeNull()
    expect(directOf()).toEqual(['保留，不再提醒'])
  })

  it.each([
    ['跨项目', '几个项目各记了同一件事', crossDup, {}, ['提升 web 里的这条'], '这几条在不同项目里，不能交给模型一起处理。'],
    ['含密钥', horizontal.summary, conflict({ left: mem('a', { hasSecret: true }), suggestion: keepA }), {}, ['保留 B', '新的替换旧的', '都保留，不算冲突'], 'A 里有密钥，不会发给模型。'],
  ] as const)('不能交给模型（%s）：没有要求框，只有「直接处理」一排和一句原因', async (_label, title, item, init: FakeGatewayInit, direct, note) => {
    setup([item], init)
    await click('其他处理', cardOf(title))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(directOf()).toEqual(direct)
    expect(within(screen.getByRole('group', { name: '直接处理' }).closest('.pm-edit')!).getByText(note)).toBeInTheDocument()
  })

  it('不能交给模型（模型不可用）、也没有直接处理的提升候选：「其他处理」里只有一句原因和「取消」', async () => {
    const { gateway } = setup([promote], { model: null })
    // 模型状态只在问过之后才知道：先让会话问一次
    askModelOnce(gateway)
    await click('其他处理', cardOf('这条适合所有项目'))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('group', { name: '直接处理' })).toBeNull()
    const panel = document.querySelector('.pm-edit') as HTMLElement
    expect(within(panel).getByText('拿不到当前会话的模型。')).toBeInTheDocument()
    expect(within(panel).getAllByRole('button').map(b => b.textContent)).toEqual(['取消'])
  })
})

/** 让借来的会话问一次模型：之后各卡只读不问时读到的是问过的结果。 */
function askModelOnce(gateway: ReturnType<typeof createFakeGateway>) {
  render(<Probe gateway={gateway} />).unmount()
}
function Probe({ gateway }: { gateway: ReturnType<typeof createFakeGateway> }) {
  gateway.useModel(SESSION)
  return null
}

describe('统一排法：直接处理当场执行，不经过模型', () => {
  it.each([
    ['漏记的变化：都保留，不算冲突', '漏记了一次变化', missed, '都保留，不算冲突', [{ cmd: 'resolve', decisionId: 'd-m', verdict: 'not-conflict' }]],
    ['漏记的变化：改留另一条作当前', '漏记了一次变化', missed, '改留「port-8100」作当前', [{ cmd: 'resolve', decisionId: 'd-m', verdict: 'as-versions', current: 'old' }]],
    ['跨项目重复：提升另一条', '几个项目各记了同一件事', crossDup, '提升 web 里的这条', [{ cmd: 'promote-memory', memoryId: 'x2', layer: { kind: 'workspace', workspacePath: '/w/web' } }]],
  ] as const)('%s', async (_label, title, item, button, sent) => {
    const { commands } = setup([item])
    await click('其他处理', cardOf(title))
    await click(button, screen.getByRole('group', { name: '直接处理' }))
    expect(commands()).toEqual(sent)
    expect(commands().some(c => c.cmd === 'draft-edit' || c.cmd === 'draft-proposal' || c.cmd === 'plan-edits')).toBe(false)
  })

  it('删除类先原位确认：两条重复删除 B、很久没确认删除这条', async () => {
    const { commands } = setup([pair, stale])
    await click('其他处理', cardOf('内容重复'))
    await click('删除 B')
    expect(commands()).toEqual([])
    await click('删除', within(cardOf('内容重复')).getByRole('group', { name: 'B 进最近删除。' }))
    await click('其他处理', cardOf('很久没确认'))
    await click('删除这条')
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r2', layer: LAYER }])
    await click('删除', within(cardOf('很久没确认')).getByRole('group', { name: '这条进最近删除。' }))
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r2', layer: LAYER }, { cmd: 'forget', memoryId: 's1', layer: LAYER }])
  })

  it('横向冲突：直接处理里的保留 B 原位确认后发裁决，不调模型', async () => {
    const { commands } = setup([conflict({ suggestion: keepA })])
    await click('其他处理')
    await click('保留 B', screen.getByRole('group', { name: '直接处理' }))
    await click('保留 B', document.querySelector('.pm-soft-confirm') as HTMLElement)
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'keep-right' }])
  })
})

describe('统一排法：「保留，不再提醒」', () => {
  const ignoreOf = (type: string, m: MemoryCard) => ({ cmd: 'ignore-advice', type, memories: [{ memoryId: m.id, layer: m.scope === 'global' ? { kind: 'global' } : LAYER, base: { updatedAt: UPDATED, digest: m.digest } }] })
  it.each([
    ['已过有效期', '已过有效期', expired],
    ['和指令文件重复', '和指令文件重复', baselineDup],
    ['放错层（项目→全局）', '放错层', toGlobal],
    ['放错层（全局→项目）', '放错层', toProject],
  ] as const)('%s：直接处理里有它，发的命令、结果卡、撤销和右上角的叉一样', async (_label, title, item) => {
    const m = (item as Extract<PendingItem, { kind: 'advice' }>).memories[0]!
    const viaX = setup([item])
    await click('不再提醒', cardOf(title))
    const byX = viaX.commands()
    const resultByX = cardOf(title).textContent
    await click('撤销', cardOf(title))
    const undoByX = viaX.commands()[1]
    viaX.unmount()
    const { commands } = setup([item])
    await click('其他处理', cardOf(title))
    await click('保留，不再提醒', screen.getByRole('group', { name: '直接处理' }))
    expect(commands()).toEqual(byX)
    expect(commands()).toEqual([ignoreOf((item as Extract<PendingItem, { kind: 'advice' }>).type, m)])
    expect(cardOf(title).textContent).toBe(resultByX)
    await click('撤销', cardOf(title))
    expect(commands()[1]).toEqual(undoByX)
  })
})

describe('统一排法：指令文件那一栏', () => {
  it('垂直冲突：B 栏头写「指令文件」，正文是那一句，信息行是文件名，图标打开那个文件', async () => {
    const { gateway } = setup([vertical({ baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖', path: '/w/app/AGENTS.md' } })])
    const card = cardOf('包管理器和指令文件矛盾')
    expect(within(card).getByRole('region', { name: '记忆 A' })).toBeInTheDocument()
    const b = within(card).getByRole('region', { name: '指令文件' })
    expect(b.querySelector('.pm-unified-head')?.textContent).toBe('B指令文件')
    expect(b.querySelector('.pm-mc-text')?.textContent).toBe('用 pnpm 装依赖')
    expect(b.querySelector('.pm-mc-meta')?.textContent).toBe('AGENTS.md')
    await click('打开文件「AGENTS.md」', b)
    expect(gateway.opened).toEqual([{ path: '/w/app/AGENTS.md' }])
    expect(within(card).queryByText('基线：AGENTS.md：用 pnpm 装依赖')).toBeNull()
  })

  it('长的一句封顶在栏内滚动：可以用键盘聚焦，读屏名称写明是哪个文件的原文，没滚到底时底边渐隐；栏头的「指令文件」不重复念', () => {
    mockMemoryTextOverflow()
    setup([vertical({ baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖。'.repeat(40), path: '/w/app/AGENTS.md' } })])
    const b = within(cardOf('包管理器和指令文件矛盾')).getByRole('region', { name: '指令文件' })
    const text = within(b).getByRole('region', { name: '「AGENTS.md」的原文，可滚动' })
    expect(text).toHaveAttribute('tabindex', '0')
    expect(text).toHaveClass('pm-mc-text--scroll', 'pm-mc-text--more')
    expect(b.querySelector('.pm-unified-label')).toHaveAttribute('aria-hidden', 'true')
  })

  it('旧条目拆不出文件：整串当原文，信息行没有文件名和打开图标', () => {
    setup([vertical({ baseline: { file: '', text: 'AGENTS.md：用 pnpm 装依赖' } })])
    const b = within(cardOf('包管理器和指令文件矛盾')).getByRole('region', { name: '指令文件' })
    expect(b.querySelector('.pm-mc-text')?.textContent).toBe('AGENTS.md：用 pnpm 装依赖')
    expect(b.querySelector('.pm-mc-meta')?.textContent).toBe('')
    expect(within(b).queryByRole('button')).toBeNull()
  })

  it('旧视图没有拆好的那一句：退回一栏，下面一行写出处', () => {
    setup([vertical()])
    const card = cardOf('包管理器和指令文件矛盾')
    expect(within(card).queryByRole('region', { name: '指令文件' })).toBeNull()
    expect(within(card).getByText('基线：AGENTS.md：用 pnpm 装依赖')).toBeInTheDocument()
  })

  it('和指令文件重复：带了那一句时 A 是记忆、B 是指令文件；没带时退回一栏，理由照常', () => {
    setup([baselineDup, advice('unclear', [mem('u9')]), advice('redundancy', [mem('rc')])])
    const [withLine, without] = screen.getAllByRole('heading', { level: 3, name: '和指令文件重复' }).map(h => h.closest('article')!)
    expect(within(withLine!).getByRole('region', { name: '记忆 A' })).toBeInTheDocument()
    expect(within(withLine!).getByRole('region', { name: '指令文件' }).querySelector('.pm-mc-text')?.textContent).toBe('用 pnpm 装依赖')
    expect(within(without!).queryByRole('region', { name: '指令文件' })).toBeNull()
    expect(within(without!).getByText('指令文件（AGENTS.md 等）里已经写了同样的内容，这条留着只会重复带入。')).toBeInTheDocument()
  })
})

describe('统一排法：理由', () => {
  const whyOf = (card: HTMLElement) => [...card.querySelectorAll('.pm-plan-sec')].find(s => s.textContent?.startsWith('理由：'))?.textContent
  it.each([
    ['两条重复', '内容重复', pair, '理由：「记忆 r1」和「记忆 r2」都写了测试数据库'],
    ['和指令文件重复', '和指令文件重复', baselineDup, '理由：指令文件里写过同样的话'],
    ['表述不清', '表述不清', unclear, '理由：没写清「那个超时」指什么'],
    ['放错层（项目→全局）', '放错层', toGlobal, '理由：「记忆 mg」对所有项目都适用'],
    ['放错层（全局→项目）', '放错层', toProject, '理由：只和 app 项目有关'],
  ] as const)('语义体检来的%s：显示视图带的发现说明', (_label, title, item, why) => {
    setup([item])
    expect(whyOf(cardOf(title))).toBe(why)
  })

  it.each([
    ['和指令文件重复', '和指令文件重复', advice('redundancy', [mem('rb')]), '理由：指令文件（AGENTS.md 等）里已经写了同样的内容，这条留着只会重复带入。'],
    ['表述不清', '表述不清', advice('unclear', [mem('u1')]), '理由：换一个没有上下文的新对话，Agent 很难照这条去做。原文没写的背景模型补不上，可以在「其他处理」里写给它。'],
    ['放错层（项目→全局）', '放错层', advice('misplaced', [mem('mg')]), '理由：它看起来对所有项目都适用，现在只放在 app 里。'],
    ['放错层（全局→项目）', '放错层', advice('misplaced', [mem('mp', { scope: 'global', workspacePath: undefined })]), '理由：它看起来只和某个项目有关，放在全局会被带进每个项目的对话。'],
  ] as const)('%s的说明缺失（旧视图、旧缓存）：用按类型写的固定句', (_label, title, item, why) => {
    setup([item])
    expect(whyOf(cardOf(title))).toBe(why)
  })

  it.each([
    ['提升候选', '这条适合所有项目', promote],
    ['已过有效期（没写到哪天）', '已过有效期', advice('expired', [mem('e3')])],
    ['两条重复（视图没带说明）', '内容重复', advice('redundancy', [mem('r1'), mem('r2')])],
    ['两条重复（说明是空白）', '内容重复', advice('redundancy', [mem('r1'), mem('r2')], { reason: '  ' })],
    ['跨项目重复', '几个项目各记了同一件事', crossDup],
  ] as const)('%s：没有标题之外的信息，建议块只有「建议」一行，不出「理由」', (_label, title, item) => {
    setup([item])
    expect([...cardOf(title).querySelectorAll('.pm-suggestion .pm-plan-sec')].map(sec => sec.textContent?.split('：')[0])).toEqual(['建议'])
  })

  it.each([
    ['已过有效期', expired, '理由：有效期到 9 月 30 日，已经过了。'],
    ['内容过长', bloat, '理由：正文 2,400 字，超过 2,000 字的上限，带入对话时占用较多。'],
    ['很久没确认', stale, '理由：上次确认是 6 月 1 日。'],
  ] as const)('规则检查来的%s：按记忆自己的字段拼一句', (title, item, why) => {
    setup([item])
    expect(whyOf(cardOf(title))).toBe(why)
  })

  it('已过有效期：刚过期不到一分钟时也写日期，不写「刚刚」', () => {
    setup([advice('expired', [mem('e2', { validTo: NOW - 30_000 })])])
    expect(whyOf(cardOf('已过有效期'))).toBe('理由：有效期到 10 月 17 日，已经过了。')
  })

  it('英文界面：规则类三种的理由同样按字段拼', () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(expired, bloat, stale), health: scannedHealth(NOW) } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    expect(screen.getByText('It was valid until Sep 30, which has passed.')).toBeInTheDocument()
    expect(screen.getByText('The text is 2,400 characters, over the 2,000-character limit, so it takes up a lot of room when brought into a conversation.')).toBeInTheDocument()
    expect(screen.getByText('Last confirmed Jun 1.')).toBeInTheDocument()
  })

  it('跨项目重复：卡上不显示体检摘要', () => {
    setup([crossDup])
    const card = cardOf('几个项目各记了同一件事')
    expect(within(card).queryByText(/两个项目都写了用 vitest/)).toBeNull()
  })

  it('说明是模型写的：照纯文本显示，不当标记解析', () => {
    setup([advice('unclear', [mem('u1')], { reason: '<b>粗体</b> **星号**' })])
    expect(whyOf(cardOf('表述不清'))).toBe('理由：<b>粗体</b> **星号**')
  })
})

describe('统一排法：放错层（全局→项目）', () => {
  it('只有一个项目：按建议处理直接移到它', async () => {
    const { commands } = setup([toProject])
    await click('按建议处理', cardOf('放错层'))
    expect(screen.queryByRole('group', { name: '移到哪个项目？' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'move-memory', memoryId: 'mp', workspacePath: '/w/app' }])
  })

  it('有多个项目：按建议处理先打开移动面板，选好再移', async () => {
    const library: LibraryView = { version: GUI_VIEW_VERSION, memoryRoot: '/m', directoryIssues: [], layers: [{ layer: { kind: 'global' }, items: [] }, { layer: { kind: 'workspace', workspacePath: '/w/docs' }, items: [] }] }
    const { commands } = setup([toProject], { views: { pending: view(toProject), health: scannedHealth(NOW), library } })
    await click('按建议处理', cardOf('放错层'))
    expect(commands()).toEqual([])
    fireEvent.click(screen.getByRole('radio', { name: 'docs' }))
    await click('移过去')
    expect(commands()).toEqual([{ cmd: 'move-memory', memoryId: 'mp', workspacePath: '/w/docs' }])
  })
})

describe('统一排法：写了要求走整理所选', () => {
  const plan = {
    understanding: '两条合成 new。',
    ops: [
      { memoryId: 'new', action: 'rewrite', reason: '写明哪年换的。' },
      { memoryId: 'old', action: 'delete', reason: '并进 new。', into: 'new' },
    ],
  }
  const respond = (command: MemoryCommand): MemoryCommandResult => {
    if (command.cmd === 'plan-edits') return { ok: true, cmd: 'plan-edits', plan, model: 'deepseek-v4-flash' } as MemoryCommandResult
    if (command.cmd === 'draft-plan') return { ok: true, cmd: 'draft-plan', drafts: [{ memoryId: 'new', draft: { content: '2026 年起服务监听 8200。', summary: '端口' } }] } as MemoryCommandResult
    if (command.cmd === 'apply-edits') return { ok: true, cmd: 'apply-edits', decisionId: 'pd_t', memoryIds: ['new', 'old'], snapshotId: 'snap_t' }
    return { ok: true, cmd: command.cmd }
  }
  const refOf = (m: MemoryCard) => ({ memoryId: m.id, layer: LAYER, base: { updatedAt: m.updatedAt, digest: m.digest } })

  it('漏记的变化：写要求 → 直接出计划 → 应用落盘 → 结果卡 → 撤销回到原样', async () => {
    const { commands, gateway } = setup([missed], { respond })
    await click('其他处理', cardOf('漏记了一次变化'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条，写明哪年换的' } })
    await click('交给模型整理')
    expect(commands()).toEqual([{ cmd: 'plan-edits', memories: [refOf(OLD), refOf(NEW)], request: '合成一条，写明哪年换的' }])
    await click('按计划出稿')
    await click('应用全部')
    await click('确认应用')
    expect(commands()[2]).toEqual({
      cmd: 'apply-edits',
      ops: [
        { kind: 'edit', ...refOf(NEW), content: '2026 年起服务监听 8200。', summary: '端口', name: 'port-8200', tags: [] },
        { kind: 'forget', ...refOf(OLD), into: 'new' },
      ],
    })
    expect(await screen.findByText('已合并')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view()) })
    await click('撤销')
    expect(commands()[3]).toEqual({ cmd: 'undo', decisionId: 'pd_t' })
  })

  it('漏记的变化：写了要求进整理所选后，返回按钮写「返回」，点了回到卡片、焦点留在卡上', async () => {
    const { commands } = setup([missed], { respond })
    await click('其他处理', cardOf('漏记了一次变化'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条' } })
    await click('交给模型整理')
    expect(within(cardOf('漏记了一次变化')).queryByRole('button', { name: '返回列表' })).toBeNull()
    await click('返回', cardOf('漏记了一次变化'))
    await waitFor(() => { expect(document.activeElement).not.toBe(document.body) })
    expect(cardOf('漏记了一次变化')).toContainElement(document.activeElement as HTMLElement)
    expect(commands().filter(c => c.cmd === 'apply-edits')).toEqual([])
  })

  it.each([
    ['留下的一条还是这次改的样子', { memoryIds: ['new'], unrecordedIds: [] }, '「port-8200」退回时写盘出错，仍是这次改的样子，可以撤销。', true],
    ['一条退回前被别处改过', { memoryIds: [], unrecordedIds: ['new'] }, '「port-8200」退回前又被别处改过，停在那边的版本，不在撤销范围。', false],
  ] as const)('漏记的变化：应用只完成一部分（%s）时，结果卡写「只完成了一部分」和哪条停在哪，不写已合并', async (_label, partial, sentence, isUndoable) => {
    const partly = (command: MemoryCommand): MemoryCommandResult => (command.cmd === 'apply-edits'
      ? { ok: true, cmd: 'apply-edits', isPartial: true, memoryIds: [...partial.memoryIds], unrecordedIds: [...partial.unrecordedIds], ...(isUndoable ? { decisionId: 'pd_p' } : {}) }
      : respond(command))
    setup([missed], { respond: partly })
    await click('其他处理', cardOf('漏记了一次变化'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条，写明哪年换的' } })
    await click('交给模型整理')
    await click('按计划出稿')
    await click('应用全部')
    await click('确认应用')
    expect(await screen.findByText('只完成了一部分')).toBeInTheDocument()
    expect(screen.queryByText('已合并')).toBeNull()
    expect(screen.getByText(sentence)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销' }) !== null).toBe(isUndoable)
  })

  it.each([
    ['只留下这次改动', { memoryIds: ['new'], unrecordedIds: [] }],
    ['只有别处改过的', { memoryIds: [], unrecordedIds: ['new'] }],
    ['两者都有', { memoryIds: ['new'], unrecordedIds: ['old'] }],
  ] as const)('漏记的变化：应用只完成一部分（%s）、卡片从视图里走了，页面顶部不写「都处理完了」', async (_label, partial) => {
    const partly = (command: MemoryCommand): MemoryCommandResult => (command.cmd === 'apply-edits'
      ? { ok: true, cmd: 'apply-edits', isPartial: true, memoryIds: [...partial.memoryIds], unrecordedIds: [...partial.unrecordedIds], decisionId: 'pd_p' }
      : respond(command))
    const { gateway } = setup([missed], { respond: partly })
    await click('其他处理', cardOf('漏记了一次变化'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条，写明哪年换的' } })
    await click('交给模型整理')
    await click('按计划出稿')
    await click('应用全部')
    await click('确认应用')
    expect(await screen.findByText('只完成了一部分')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('只完成了一部分')).toBeInTheDocument()
    expect(screen.queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
    expect(document.querySelector('.pm-pending-all-done')).toBeNull()
  })

  it('漏记的变化：应用全部做完、卡片从视图里走了，页面顶部照常写「都处理完了」', async () => {
    const { gateway } = setup([missed], { respond })
    await click('其他处理', cardOf('漏记了一次变化'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条，写明哪年换的' } })
    await click('交给模型整理')
    await click('按计划出稿')
    await click('应用全部')
    await click('确认应用')
    expect(await screen.findByText('已合并')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('都处理完了，Agent 之后按你的决定来。')).toBeInTheDocument()
  })

  it('两条重复：写了要求一次进入整理所选并开始出计划，不用再写一遍', async () => {
    const [r1, r2] = (pair as Extract<PendingItem, { kind: 'advice' }>).memories
    const { commands } = setup([pair], { respond })
    await click('其他处理', cardOf('内容重复'))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '合成一条，保留 B 的例子' } })
    await click('交给模型整理')
    expect(commands()).toEqual([{ cmd: 'plan-edits', memories: [refOf(r1!), refOf(r2!)], request: '合成一条，保留 B 的例子' }])
    expect(screen.getByRole('button', { name: '按计划出稿' })).toBeInTheDocument()
  })
})

describe('统一排法：打开文件失败', () => {
  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), '打开文件「postgres-in-tests」'],
    ['垂直冲突的指令文件', '包管理器和指令文件矛盾', vertical({ baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖', path: '/w/app/AGENTS.md' } }), '打开文件「AGENTS.md」'],
    ['重要、等你定', '重要记忆有变化，等你定', held, '打开文件「port-8100」'],
    ['建议整理', '内容过长', bloat, '打开文件「记忆 b1」'],
  ] as const)('%s：卡上写一句没能打开', async (_label, title, item, button) => {
    setup([item], { openOk: false })
    await click(button, cardOf(title))
    expect(within(cardOf(title)).getByRole('alert')).toHaveTextContent('没能打开文件。')
  })
})

describe('统一排法：成员读不到', () => {
  it('漏记的变化：「其他处理」开着时有一条变成读不到，输入区收起，右上角「不再提醒」回来，卡上写原因、不写建议', async () => {
    const { gateway } = setup([missed])
    await click('其他处理', cardOf('漏记了一次变化'))
    act(() => { gateway.setView('pending', view({ ...missed, right: null, isMemberUnlocated: true } as PendingItem)) })
    const card = cardOf('漏记了一次变化')
    expect(within(card).queryByRole('textbox')).toBeNull()
    expect(within(card).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    expect(within(card).getByText('有一条记忆没读到，先点「立即体检」').closest('.pm-advice')).not.toBeNull()
    expect(card.querySelector('.pm-suggestion, .pm-suggestion-none')).toBeNull()
  })

  it('漏记的变化：一开始就有一条找不到，不写「选出哪条是现在的状态」的建议', () => {
    setup([{ ...missed, right: null } as PendingItem])
    const card = cardOf('漏记了一次变化')
    expect(within(card).queryByText(/选出哪条是现在的状态/)).toBeNull()
    expect(within(card).getByText('有一条记忆找不到了，先重新体检').closest('.pm-advice')).not.toBeNull()
  })

  it('跨项目重复（三条）：有一条这次没读到时写出来，说没读到，不说可能已删除，不悄悄少画一栏', () => {
    const [x1, x2] = (crossDup as Extract<PendingItem, { kind: 'cross-duplicate' }>).memories
    setup([{ ...crossDup, memories: [x1!, x2!, null] } as PendingItem])
    const card = cardOf('几个项目各记了同一件事')
    expect(within(card).getByText('这条记忆这次没读到，重新体检后再处理。')).toBeInTheDocument()
    expect(within(card).queryByText('这条记忆找不到了，可能已经被删除。')).toBeNull()
  })

  it('跨项目重复（两条）：有一条这次没读到时那一栏说没读到，不说可能已删除', () => {
    const [x1] = (crossDup as Extract<PendingItem, { kind: 'cross-duplicate' }>).memories
    setup([{ ...crossDup, memories: [x1!, null] } as PendingItem])
    const card = cardOf('几个项目各记了同一件事')
    expect(within(card).getByRole('region', { name: '记忆 B' })).toHaveTextContent('这条记忆这次没读到，重新体检后再处理。')
    expect(within(card).queryByText('这条记忆找不到了，可能已经被删除。')).toBeNull()
  })

  it.each([
    ['两条', [null, null]],
    ['三条', [null, null, null]],
  ] as const)('跨项目重复（%s都没读到）：不给提升建议、没有「按建议处理」，建议块的位置只写原因', (_label, memories) => {
    setup([{ ...crossDup, memories: [...memories] } as PendingItem])
    const card = cardOf('几个项目各记了同一件事')
    expectReasonOnly(card, '这几条记忆这次都没读到，先点「立即体检」再处理。')
    expect(within(card).queryByText(/提升为全局/)).toBeNull()
  })

  it('英文界面：跨项目重复都没读到时的原因', () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view({ ...crossDup, memories: [null, null] } as PendingItem), health: scannedHealth(NOW) } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    expect(screen.getByText("None of these memories could be read this time. Run a checkup first, then handle them.").closest('.pm-advice')).not.toBeNull()
  })

})

describe('统一排法：「直接处理」只放当场执行的，带模板的在「常用要求」', () => {
  const MODEL_CMDS = new Set(['draft-proposal', 'draft-edit', 'plan-edits'])
  /** 点了之后有原位确认、选当前那条的面板就确认掉，看最终发了什么。 */
  const confirmIn = async (card: HTMLElement) => {
    for (let round = 0; round < 2; round++) {
      const soft = card.querySelector<HTMLElement>('.pm-soft-confirm')
      const choice = card.querySelector<HTMLElement>('fieldset.pm-move')
      if (soft !== null) {
        const go = within(soft).getAllByRole('button').find(b => b.textContent !== '取消')!
        await act(async () => { fireEvent.click(go) })
      } else if (choice !== null) {
        const buttons = within(choice).getAllByRole('button')
        await act(async () => { fireEvent.click(buttons[buttons.length - 1]!) })
      } else return
    }
  }
  const CARDS = [
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA })],
    ['横向冲突（没建议）', horizontal.summary, conflict({ noSuggestion: { code: 'not-generated' } })],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical()],
    ['重要、等你定', '重要记忆有变化，等你定', held],
    ['漏记的变化', '漏记了一次变化', missed],
    ['跨项目重复', '几个项目各记了同一件事', crossDup],
    // 提升候选没有直接处理（「留在本项目」在右上角的叉上），不在这张表里
    ['两条重复', '内容重复', pair],
    ['和指令文件重复', '和指令文件重复', baselineDup],
    ['已过有效期', '已过有效期', expired],
    ['很久没确认', '很久没确认', stale],
    ['内容过长', '内容过长', bloat],
    ['表述不清', '表述不清', unclear],
    ['放错层（项目→全局）', '放错层', toGlobal],
    ['放错层（全局→项目）', '放错层', toProject],
  ] as const

  it.each(CARDS)('%s：「直接处理」里每一项点下去（确认掉原位确认）都不发给模型，也不往要求框里填字', async (_label, title, item) => {
    const first = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    const labels = directOf()
    expect(labels.length).toBeGreaterThan(0)
    first.unmount()
    for (const label of labels) {
      const { commands, unmount } = setup([item], MODEL)
      await click('其他处理', cardOf(title))
      const box = within(cardOf(title)).queryByRole('textbox')
      await click(label, screen.getByRole('group', { name: '直接处理' }))
      expect(box === null || (box as HTMLTextAreaElement).value === '').toBe(true)
      await confirmIn(cardOf(title))
      expect(commands().filter(c => MODEL_CMDS.has(c.cmd))).toEqual([])
      unmount()
    }
  })

  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), ['保留 B', '新的替换旧的', '都保留，不算冲突'], ['两者融合', '以一条为准'], '把两条融合成一条'],
    ['重要、等你定', '重要记忆有变化，等你定', held, ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'], ['两者融合', '分情形合成一条'], '把两条融合成一条'],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), ['都保留，不算冲突'], ['改写这条记忆', '限定适用范围'], '改写这条记忆，写清'],
  ] as const)('%s：「两者融合」「改写这条记忆」在要求框上面的「常用要求」，点了只填要求，提交才交给模型', async (_label, title, item, direct, common, filled) => {
    const { commands } = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(directOf()).toEqual(direct)
    const group = screen.getByRole('group', { name: '常用要求' })
    expect(within(group).getAllByRole('button').map(b => b.textContent)).toEqual(common)
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    // 「常用要求」排在要求框前面
    expect(box.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy()
    await click(common[0]!, group)
    expect(box.value.startsWith(filled)).toBe(true)
    expect(commands()).toEqual([])
    await click('交给模型整理')
    expect(commands().map(c => c.cmd)).toEqual(['draft-proposal'])
  })

  it.each([
    ['漏记的变化', '漏记了一次变化', missed, ['合成一条']],
    ['表述不清', '表述不清', unclear, ['补充信息']],
    ['提升候选', '这条适合所有项目', promote, ['去掉项目名']],
  ] as const)('%s：也有自己的「常用要求」，点了只填要求、不发命令', async (_label, title, item, common) => {
    const { commands } = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(commonsOf()).toEqual(common)
    await click(common[0]!, screen.getByRole('group', { name: '常用要求' }))
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).not.toBe('')
    expect(commands()).toEqual([])
  })

  it('放错层（全局→项目）：没有配常用要求，不出「常用要求」', async () => {
    setup([toProject], MODEL)
    await click('其他处理', cardOf('放错层'))
    expect(screen.queryByRole('group', { name: '常用要求' })).toBeNull()
  })
})

describe('统一排法：模型还没问过、其实拿不到', () => {
  const threeDup = advice('redundancy', [mem('t1'), mem('t2'), mem('t3')])
  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA })],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical()],
    ['重要、等你定', '重要记忆有变化，等你定', held],
    ['漏记的变化', '漏记了一次变化', missed],
    ['两条重复', '内容重复', pair],
    ['三条以上重复', '内容重复', threeDup],
  ] as const)('%s：第一次点「其他处理」就问模型，问到拿不到时停在「直接处理」一排和原因，不收回按钮行', async (_label, title, item) => {
    setup([item], { model: null })
    await click('其他处理', cardOf(title))
    expect(await within(cardOf(title)).findByText('拿不到当前会话的模型。')).toBeInTheDocument()
    expect(within(cardOf(title)).queryByRole('textbox')).toBeNull()
    expect(screen.getByRole('group', { name: '直接处理' })).toBeInTheDocument()
    expect(cardOf(title).querySelector('.pm-unified-actions')).toBeNull()
  })
})

describe('统一排法：生成建议期间收起直接处理', () => {
  it.each([
    ['横向冲突', horizontal.summary, conflict({ noSuggestion: { code: 'not-generated' } })],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical({ suggestion: undefined, noSuggestion: { code: 'not-generated' } })],
  ] as const)('%s：拿不到模型时展开的「直接处理」一排，后台开始给这张卡生成建议时收起', async (_label, title, item) => {
    const { gateway } = setup([item], { model: null })
    askModelOnce(gateway)
    await click('其他处理', cardOf(title))
    expect(screen.getByRole('group', { name: '直接处理' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view({ ...item, isGeneratingSuggestion: true } as PendingItem)) })
    expect(screen.queryByRole('group', { name: '直接处理' })).toBeNull()
  })
})

describe('统一排法：建议是都保留时，「直接处理」不再列它', () => {
  const keepBothH: Suggestion = { id: 'sg_kb', action: 'keep-both', reason: '两条说的是不同场景。', isSourced: false, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'keep', memoryId: 'b' }] }
  const keepBothV: Suggestion = { id: 'sg_kbv', action: 'keep-both', reason: '这条是指令文件的补充。', isSourced: false, ops: [{ kind: 'keep', memoryId: 'v' }] }
  it.each([
    ['横向冲突，能交给模型', horizontal.summary, conflict({ suggestion: keepBothH }), MODEL],
    ['横向冲突，拿不到模型', horizontal.summary, conflict({ suggestion: keepBothH }), { model: null }],
    ['垂直冲突，能交给模型', '包管理器和指令文件矛盾', vertical({ suggestion: keepBothV }), MODEL],
    ['垂直冲突，拿不到模型', '包管理器和指令文件矛盾', vertical({ suggestion: keepBothV }), { model: null }],
  ] as const)('%s', async (_label, title, item, init: FakeGatewayInit) => {
    const { gateway } = setup([item], init)
    if (init.model === null) askModelOnce(gateway)
    await click('其他处理', cardOf(title))
    expect(directOf()).not.toContain('都保留，不算冲突')
    expect(directOf().length).toBeGreaterThan(0)
  })
})

describe('统一排法：不能交给模型时卡上写原因', () => {
  const WEB = { workspacePath: '/w/web', filePath: '/m/web/b.md' }
  const noteIn = (card: HTMLElement, text: string) => within(card).getByText(text).closest('.pm-advice')
  it.each([
    ['横向冲突', horizontal.summary, conflict({ right: mem('b', { name: 'mock-db-in-tests', ...WEB }), suggestion: keepA })],
    ['重要、等你定', '重要记忆有变化，等你定', { ...held, right: mem('new', { name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - DAY, ...WEB }) } as PendingItem],
  ] as const)('%s（两条在不同项目）：卡上和「其他处理」里都写明在不同项目里', async (_label, title, item) => {
    setup([item], MODEL)
    expect(noteIn(cardOf(title), '这两条在不同项目里，不能一起交给模型。')).not.toBeNull()
    await click('其他处理', cardOf(title))
    expect(within(screen.getByRole('group', { name: '直接处理' }).closest('.pm-edit')!).getByText('这两条在不同项目里，不能一起交给模型。')).toBeInTheDocument()
  })

  it('两条重复（在不同项目）：按建议处理不可点，卡上写原因', () => {
    setup([advice('redundancy', [mem('r1'), mem('r2', WEB)])], MODEL)
    const card = cardOf('内容重复')
    expect(within(card).getByRole('button', { name: '按建议处理' })).toHaveAttribute('aria-disabled', 'true')
    expect(noteIn(card, '这两条在不同项目里，不能一起交给模型。')).not.toBeNull()
  })

  it('三条以上重复：去掉含密钥的不到两条时，「其他处理」写这个原因，不写作用域', async () => {
    setup([advice('redundancy', [mem('t1'), mem('t2', { hasSecret: true }), mem('t3', { hasSecret: true })])], MODEL)
    await click('其他处理', cardOf('内容重复'))
    const area = screen.getByRole('group', { name: '直接处理' }).closest('.pm-edit') as HTMLElement
    expect(within(area).getByText('去掉含密钥、版本信息没读到的，能交给模型的不到两条。')).toBeInTheDocument()
    expect(within(area).queryByText(/作用域/)).toBeNull()
  })

  it.each([
    ['内容过长（含密钥）', '内容过长', advice('bloat', [mem('b1', { content: 'x'.repeat(2400), hasSecret: true })]), MODEL, '这条记忆里有密钥，不会发给模型。'],
    ['表述不清（版本没读到）', '表述不清', advice('unclear', [mem('u1', { digest: undefined })]), MODEL, '这条记忆的版本信息还没读到，暂时不能交给模型。'],
    ['表述不清（拿不到模型）', '表述不清', unclear, { model: null }, '拿不到当前会话的模型。'],
    ['两条重复（拿不到模型）', '内容重复', pair, { model: null }, '拿不到当前会话的模型。'],
  ] as const)('%s：按建议处理不可点，原因写在卡上，不说「下面的处理方式」', (_label, title, item, init: FakeGatewayInit, reason) => {
    const { gateway } = setup([item], init)
    if (init.model === null) askModelOnce(gateway)
    const card = cardOf(title)
    expect(within(card).getByRole('button', { name: '按建议处理' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(card).getByRole('button', { name: '按建议处理' })).toHaveAttribute('title', reason)
    expect(noteIn(card, reason)).not.toBeNull()
    expect(card.textContent).not.toMatch(/下面的处理方式/)
  })

  it('能交给模型时卡上不写原因', () => {
    setup([bloat, pair], MODEL)
    for (const title of ['内容过长', '内容重复']) expect(cardOf(title).querySelector('.pm-advice')).toBeNull()
  })
})

describe('统一排法：说明是空字符串时用固定说法', () => {
  it.each([
    ['表述不清', '表述不清', advice('unclear', [mem('u1')], { reason: '' }), '换一个没有上下文的新对话'],
    ['放错层（项目→全局）', '放错层', advice('misplaced', [mem('mg')], { reason: '  ' }), '它看起来对所有项目都适用'],
    ['放错层（全局→项目）', '放错层', advice('misplaced', [mem('mp', { scope: 'global', workspacePath: undefined, filePath: '/m/global/mp.md' })], { reason: '' }), '它看起来只和某个项目有关'],
    ['和指令文件重复', '和指令文件重复', advice('redundancy', [mem('rb')], { reason: '', baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖', path: '/w/app/AGENTS.md' } }), '指令文件（AGENTS.md 等）里已经写了同样的内容'],
  ] as const)('%s', (_label, title, item, fallback) => {
    setup([item])
    expect(within(cardOf(title)).getByText(new RegExp(fallback))).toBeInTheDocument()
  })
})

describe('统一排法：删除后的保留天数取待处理视图带的保留期，全部记忆视图读不到也照写', () => {
  /** 全部记忆视图读不到的几种样子：待处理视图照常，卡上的天数不能跟着它变。 */
  const LIBRARY_DOWN = [
    ['读取出错', { status: 'error', message: '读不出' }],
    ['缺失', { status: 'missing' }],
    ['版本过旧', { status: 'outdated' }],
  ] as const
  /** 卡、它写天数的那句（中文 7 天、英文 1 天）。 */
  const DAY_CARDS = [
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), '「mock-db-in-tests」进最近删除，7 天内可恢复。', '“mock-db-in-tests” moves to Recently deleted and can be restored for 1 day.'],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), '这条记忆进最近删除，7 天内可恢复。', 'This memory moves to Recently deleted and can be restored for 1 day.'],
    ['已过有效期', '已过有效期', expired, '删掉的 7 天内可在「最近删除」恢复。', 'You can restore it from Recently deleted for 1 day.'],
    ['和指令文件重复', '和指令文件重复', baselineDup, '删掉的 7 天内可在「最近删除」恢复。', 'You can restore it from Recently deleted for 1 day.'],
  ] as const
  const pendingWith = (item: PendingItem, days: number) => ({ ...view(item), retentionMs: days * DAY })

  describe.each(LIBRARY_DOWN)('全部记忆视图%s', (_state, library) => {
    it.each(DAY_CARDS.map(([label, title, item, zh7]) => [label, title, item, zh7] as const))('%s：待处理视图带的保留期是 7 天，卡上写 7 天', (_label, title, item, text) => {
      setup([item], { views: { pending: pendingWith(item, 7), health: scannedHealth(NOW), library } })
      expect(within(cardOf(title)).getByText(text)).toBeInTheDocument()
    })
  })

  it.each(DAY_CARDS.map(([label, , item, , en1]) => [label, item, en1] as const))('英文界面、待处理视图带的保留期是 1 天、全部记忆视图缺失：%s卡写单数 for 1 day', (_label, item, text) => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: pendingWith(item, 1), health: scannedHealth(NOW) } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    expect(screen.getByText(text)).toBeInTheDocument()
  })
})

describe('统一排法：写了要求出整理计划的说明', () => {
  it.each([
    ['漏记的变化', '漏记了一次变化', missed, '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
    ['两条重复', '内容重复', pair, '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
    ['三条重复', '内容重复', advice('redundancy', [mem('t1'), mem('t2'), mem('t3')]), '模型按你的要求为这 3 条出整理计划，先给你看，确认后才改'],
  ] as const)('%s：「交给模型处理」的说明写明为这几条出整理计划、先给你看，条数按这张卡，不再单独一行讲「处理所选」', async (_label, title, item, note) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(within(cardOf(title)).getByRole('group', { name: '交给模型处理' })).toHaveAccessibleDescription(note)
    expect(within(cardOf(title)).queryByText(/写了要求后会换成「处理所选」/)).toBeNull()
  })
})

describe('统一排法：长名称折行，不撑出卡片', () => {
  it('「直接处理」里带名称的按钮（改留「…」作当前、删除「…」、提升 … 里的这条）可以折行、不超出一行的宽度', async () => {
    setup([missed])
    await click('其他处理', cardOf('漏记了一次变化'))
    for (const b of within(screen.getByRole('group', { name: '直接处理' })).getAllByRole('button')) {
      expect(b).toHaveClass('pm-direct-option')
      expect(b).not.toHaveClass('pm-btn--quiet')
    }
    const rule = modelEditCss.match(/\.pm-btn\.pm-direct-option \{([^}]*)\}/)?.[1] ?? ''
    expect(rule).toMatch(/white-space: normal/)
    expect(rule).not.toMatch(/(^|[ ;])height:/)
    expect(rule).toMatch(/max-width: 100%/)
    expect(rule).toMatch(/overflow-wrap: anywhere/)
  })

  it('「常用要求」里的项同样可以折行、不超出一行的宽度', () => {
    const rule = modelEditCss.match(/\.pm-btn\.pm-intent \{([^}]*)\}/)?.[1] ?? ''
    expect(rule).toMatch(/white-space: normal/)
    expect(rule).toMatch(/height: auto/)
    expect(rule).toMatch(/max-width: 100%/)
    expect(rule).toMatch(/overflow-wrap: anywhere/)
  })

  it('面板底栏：宽时提示靠左、按钮靠右；按钮包成一组，窄到折行时整组一起靠右，不拆开', async () => {
    setup([missed], MODEL)
    await click('其他处理', cardOf('漏记了一次变化'))
    const foot = document.querySelector('.pm-edit .pm-edit-foot') as HTMLElement
    // 提示在最前，靠它的 margin-right: auto 把同一行的按钮组推到右边；折到下一行的按钮组由 justify-content 推到右边
    expect(foot.firstElementChild).toHaveClass('pm-edit-hint')
    expectFootButtonsGrouped(foot)
    expect(within(foot.querySelector('.pm-edit-actions') as HTMLElement).getAllByRole('button').map(b => b.textContent)).toEqual(['取消', '交给模型整理'])
    expect(editCss).toMatch(/\.pm-edit-hint \{[^}]*margin-right: auto/)
    expect(editCss).toMatch(/\.pm-edit-foot \{[^}]*justify-content: flex-end/)
    expect(editCss).toMatch(/\.pm-edit-actions \{[^}]*display: flex;[^}]*gap: 8px/)
  })

  it('自己动手改的底栏：提示在左，字数紧挨在按钮组前面，按钮组里只有按钮', async () => {
    setup([bloat])
    await click('其他处理', cardOf('内容过长'))
    await click('自己动手改', screen.getByRole('group', { name: '直接处理' }))
    const foot = document.querySelector('.pm-edit .pm-edit-foot') as HTMLElement
    expectFootButtonsGrouped(foot)
    expect([...foot.children].map(c => c.className)).toEqual(['pm-edit-hint', 'pm-edit-count', 'pm-edit-actions'])
    expect([...foot.querySelector('.pm-edit-actions')!.children].every(c => c.tagName === 'BUTTON')).toBe(true)
  })

  it('栏里的长原文封顶约 12 行、在栏内滚，没滚到底时底边渐隐', () => {
    expect(memoryCardCss).toMatch(/\.pm-mc-text--scroll \{[^}]*max-height: calc\(12 \* 1\.6em\)[^}]*overflow-y: auto/)
    expect(memoryCardCss).toMatch(/\.pm-mc-text--more \{[^}]*mask-image: linear-gradient/)
  })

  it.each([
    ['记忆栏', () => setup([pair]), '「记忆 r1」的原文，可滚动'],
    ['指令文件栏', () => setup([vertical({ baseline: { file: 'AGENTS.md', text: '用 pnpm 装依赖。'.repeat(40), path: '/w/app/AGENTS.md' } })]), '「AGENTS.md」的原文，可滚动'],
  ] as const)('%s：键盘聚焦到正在渐隐的长原文时去掉渐隐，焦点框完整可见；没聚焦时照旧渐隐', (_label, render, name) => {
    mockMemoryTextOverflow()
    render()
    const text = screen.getByRole('region', { name })
    // 渐隐和焦点框画在同一个元素上：聚焦态必须有一条去掉遮罩的规则，否则焦点框被遮掉
    expect(text).toHaveClass('pm-mc-text--more')
    expect(text).toHaveAttribute('tabindex', '0')
    expect(memoryCardCss).toMatch(/\.pm-mc-text--more:focus-visible \{[^}]*-webkit-mask-image: none;[^}]*mask-image: none/)
    expect(memoryCardCss).toMatch(/\.pm-mc-text--scroll:focus-visible \{[^}]*outline:/)
    expect(memoryCardCss).toMatch(/\.pm-mc-text--more \{[^}]*mask-image: linear-gradient/)
  })

  it('建议块的去向句和理由行遇到没有空格的长名称也折行', () => {
    expect(suggestionCss).toMatch(/\.pm-suggestion-into \{[^}]*overflow-wrap: anywhere/)
    expect(suggestionCss).toMatch(/\.pm-suggestion-line \{[^}]*overflow-wrap: anywhere/)
  })
})

describe('统一排法：右上角的「暂不处理」要先确认跨项目时', () => {
  it('提升候选：「暂不处理」（留在本项目）回跨项目时，卡上出确认，输入区不打开', async () => {
    const other: PendingItem = { ...promote, memory: mem('p2', { workspacePath: '/w/blog', filePath: '/m/blog/p2.md' }) } as PendingItem
    const respond = (command: MemoryCommand): MemoryCommandResult => ('allowCrossWorkspace' in command && command.allowCrossWorkspace === true
      ? { ok: true, cmd: command.cmd }
      : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'p2', workspacePath: '/w/blog' }] })
    setup([other], { ...MODEL, respond })
    const title = 'blog 里的这条适合所有项目'
    await click('暂不处理', cardOf(title))
    expect(await screen.findByText('这条记忆属于 blog 项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
    expect(within(cardOf(title)).queryByRole('group', { name: '直接处理' })).toBeNull()
    expect(within(cardOf(title)).queryByRole('textbox')).toBeNull()
  })
})

describe('统一排法：「直接处理」点出的原位确认留在面板里、靠左', () => {
  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), '保留 B'],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), '都保留，不算冲突'],
    ['重要、等你定', '重要记忆有变化，等你定', held, '保留 A'],
  ] as const)('%s：确认放在直接处理那一排的位置上，不进右对齐的卡底按钮行', async (_label, title, item, option) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    await click(option, screen.getByRole('group', { name: '直接处理' }))
    const confirm = cardOf(title).querySelector('.pm-soft-confirm')
    expect(confirm?.parentElement).toHaveClass('pm-other-options')
    expect(confirm?.closest('.pm-unified-actions')).toBeNull()
  })

  it('面板里那一排从左排起，确认句和链接之间比两个链接之间多留一点', () => {
    const rule = (selector: string) => modelEditCss.match(new RegExp(`${selector.replace(/\./g, '\\.')} \\{([^}]*)\\}`))?.[1] ?? ''
    expect(rule('.pm-other-options')).not.toContain('justify-content')
    expect(rule('.pm-other-options .pm-soft-confirm')).toContain('column-gap: 12px')
  })
})
