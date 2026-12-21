import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { conflictModelActions, GUI_VIEW_VERSION, type HealthView, type MemoryCard, type PendingItem, type ProposalAction, type Suggestion } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { Icon } from '../ui/Icon.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { modelEditCss, OtherPanel } from './model-edit.tsx'
import { PendingTab } from './PendingTab.tsx'
import { config, horizontal, SESSION, setup, view } from './test-pending.tsx'
import { BatchRequestPanel, COMMON_REQUESTS, OptionsPanel, type Option } from './unified.tsx'

// 「其他处理」面板：按处理方式分「直接处理」「交给模型处理」两块，所有入口共用同一个外壳；各卡只填直接选项和常用要求。

const DAY = 86_400_000
const UPDATED = new Date(2026, 8, 12).getTime()
const LAYER = { kind: 'workspace', workspacePath: '/w/app' } as const
/** 全局记忆的作用域字段：配 LAYER 是全局记忆对项目指令文件（只有这种垂直冲突有「记成例外」）。 */
const G = { scope: 'global', workspacePath: undefined, filePath: '/m/global/g.md' } as const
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
const click = async (name: string | RegExp, scope: HTMLElement = document.body) => { await act(async () => { fireEvent.click(within(scope).getByRole('button', { name })) }) }
/** 展开着的「其他处理」面板。 */
const panel = () => document.querySelector('.pm-edit') as HTMLElement
const groupLabels = (name: string) => within(screen.getByRole('group', { name })).getAllByRole('button').map(b => b.textContent)
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement

/**
 * 面板从上到下的结构：提问、原因、小节标题、小节说明、直接处理按钮（连着的几个算一项）、分隔线、常用要求那一行、要求框、底栏。
 * 按文档顺序取，排法变了就对不上。
 */
function outline(el: HTMLElement): string[] {
  const parts: string[] = []
  for (const node of el.querySelectorAll('.pm-request-label, .pm-other-reason, .pm-other-title, .pm-other-note, .pm-direct-option, .pm-other-divider, .pm-intents, textarea, .pm-edit-foot')) {
    const token = node.classList.contains('pm-request-label') ? 'ask'
      : node.classList.contains('pm-other-reason') ? 'reason'
      : node.classList.contains('pm-other-title') ? `title:${node.textContent}`
      : node.classList.contains('pm-other-note') ? 'note'
      : node.classList.contains('pm-direct-option') ? 'options'
      : node.classList.contains('pm-other-divider') ? 'divider'
      : node.classList.contains('pm-intents') ? 'requests'
      : node.tagName === 'TEXTAREA' ? 'box' : 'foot'
    if (parts.at(-1) !== token) parts.push(token)
  }
  return parts
}
const FULL = ['ask', 'title:直接处理', 'note', 'options', 'divider', 'title:交给模型处理', 'note', 'requests', 'box', 'foot']
const BLOCKED = ['ask', 'reason', 'title:直接处理', 'note', 'options', 'foot']
/** 底栏的按钮名。 */
const footButtons = () => within(panel().querySelector('.pm-edit-foot > .pm-edit-actions') as HTMLElement).getAllByRole('button').map(b => b.textContent)

describe('「其他处理」面板：所有入口同一个外壳', () => {
  it.each([
    ['横向冲突（冲突类出方案）', horizontal.summary, conflict({ suggestion: keepA })],
    ['垂直冲突（冲突类出方案）', '包管理器和指令文件矛盾', vertical()],
    ['重要、等你定（冲突类出方案）', '重要记忆有变化，等你定', held],
    ['已过有效期（单条出改写稿）', '已过有效期', expired],
    ['漏记的变化（两条出整理计划）', '漏记了一次变化', missed],
  ] as const)('%s：提问 → 直接处理（标题、说明、按钮）→ 分隔线 → 交给模型处理（标题、说明、常用要求、要求框）→ 底栏', async (_label, title, item) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(outline(panel())).toEqual(FULL)
    expect(footButtons()).toEqual(['取消', '交给模型整理'])
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', '写下你的要求')
  })

  it('提升候选（单条出改写稿，「留在本项目」在右上角的叉上）：提问 → 交给模型处理（标题、说明、常用要求、要求框）→ 底栏，没有直接处理那一块', async () => {
    setup([promote], MODEL)
    await click('其他处理', cardOf('这条适合所有项目'))
    expect(outline(panel())).toEqual(['ask', 'title:交给模型处理', 'note', 'requests', 'box', 'foot'])
    expect(footButtons()).toEqual(['取消', '交给模型整理'])
    expect(screen.getByRole('textbox')).toHaveAttribute('placeholder', '写下你的要求')
  })

  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), '模型按你的要求出方案，先给你看，确认后才改'],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), '模型按你的要求出方案，先给你看，确认后才改'],
    ['已过有效期', '已过有效期', expired, '模型按你的要求出改写稿，先给你看对照，确认后才改'],
    ['两条重复', '内容重复', pair, '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
  ] as const)('%s：交给模型处理的说明按去向写', async (_label, title, item, note) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    const block = screen.getByRole('group', { name: '交给模型处理' })
    expect(block).toHaveAccessibleDescription(note)
  })

  it('不能交给模型（跨项目重复）：提问、原因、直接处理，底栏只有「取消」', async () => {
    setup([crossDup], MODEL)
    await click('其他处理', cardOf('几个项目各记了同一件事'))
    expect(outline(panel())).toEqual(BLOCKED)
    expect(footButtons()).toEqual(['取消'])
  })

  it('两块的小节标题、说明同一种样式：直接处理按钮是描边次按钮，常用要求是带加号的浅底小标签', async () => {
    setup([expired], MODEL)
    await click('其他处理', cardOf('已过有效期'))
    const titles = [...panel().querySelectorAll('.pm-other-title')]
    expect(titles.map(n => n.textContent)).toEqual(['直接处理', '交给模型处理'])
    expect(titles.map(n => n.tagName)).toEqual(['P', 'P'])
    const direct = within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '保留，不再提醒' })
    expect(direct).toHaveClass('pm-direct-option', 'pm-btn--secondary')
    expect(direct).not.toHaveClass('pm-request-chip')
    expect(direct.querySelector('svg')).toBeNull()
    const chip = within(screen.getByRole('group', { name: '常用要求' })).getByRole('button', { name: '改成现在的做法' })
    expect(chip).toHaveClass('pm-request-chip', 'pm-btn--quiet')
    expect(chip).not.toHaveClass('pm-direct-option')
    expect(chip.querySelector('svg')).not.toBeNull()
  })

  it('小节标题和提问同一档字重（600，Windows 上没有 500）', () => {
    const weightOf = (selector: string) => modelEditCss.match(new RegExp(`\\${selector} \\{[^}]*font-weight: (\\d+)`))?.[1]
    expect(weightOf('.pm-other-title')).toBe('600')
    expect(weightOf('.pm-request-label')).toBe('600')
  })

  it('常用要求小标签前面的图标是加号', async () => {
    setup([expired], MODEL)
    await click('其他处理', cardOf('已过有效期'))
    const chip = within(screen.getByRole('group', { name: '常用要求' })).getByRole('button', { name: '改成现在的做法' })
    const plus = render(<Icon name="plus" size={12} />).container.innerHTML
    expect(chip.querySelector('svg')!.outerHTML).toBe(plus)
  })
})

describe('「其他处理」面板：两块都出时提问只给读屏', () => {
  it('两块都出：提问视觉上隐藏、读屏仍读得到，要求框和两块的读屏名不变，打开时焦点照旧在提问上', async () => {
    setup([expired], MODEL)
    await click('其他处理', cardOf('已过有效期'))
    const ask = panel().querySelector('.pm-request-label') as HTMLElement
    expect(ask).toHaveClass('pm-sr-only')
    expect(ask).toHaveTextContent('想怎么处理这条？')
    expect(ask).toHaveFocus()
    expect(screen.getByRole('textbox', { name: '想怎么处理这条？' })).toBe(box())
    expect(screen.getByRole('group', { name: '直接处理' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: '交给模型处理' })).toBeInTheDocument()
  })

  it('只有直接处理一块（不能交给模型）：提问照旧显示', async () => {
    setup([crossDup], MODEL)
    await click('其他处理', cardOf('几个项目各记了同一件事'))
    const ask = panel().querySelector('.pm-request-label') as HTMLElement
    expect(ask.textContent).not.toBe('')
    expect(ask).not.toHaveClass('pm-sr-only')
  })

  it('只有交给模型一块：提问照旧显示', () => {
    renderInShell(<div className="pm-edit"><OtherPanel id="m" ask="想怎么处理这条？" options={[]} unavailable={undefined} handOff={{ kind: 'edit', requests: [], value: '', onChange: () => {}, model: { status: 'ready', model: 'm' }, onSubmit: () => {} }} onClose={() => {}} /></div>)
    const ask = document.querySelector('.pm-request-label') as HTMLElement
    expect(ask).toHaveTextContent('想怎么处理这条？')
    expect(ask).not.toHaveClass('pm-sr-only')
  })

  it('间距（所有面板一样）：小节标题和说明之间 8px，小节内各组之间 8px，分隔线上下各多 8px', () => {
    expect(modelEditCss).toMatch(/\.pm-other-head \{[^}]*gap: 8px/)
    expect(modelEditCss).toMatch(/\.pm-other-block \{[^}]*gap: 8px/)
    expect(modelEditCss).toMatch(/\.pm-other-divider \{[^}]*margin: 8px 0/)
  })
})

describe('「其他处理」面板：直接处理的说明按选项性质写', () => {
  const directNote = () => screen.getByRole('group', { name: '直接处理' })
  it.each([
    ['只有当场生效的（跨项目重复：提升另一条）', '几个项目各记了同一件事', crossDup, '不经过模型，点了就生效'],
    ['只有当场生效的（漏记的变化：都保留、改留另一条作当前）', '漏记了一次变化', missed, '不经过模型，点了就生效'],
    ['有要确认的（两条重复：删除先确认）', '内容重复', pair, '不经过模型，点了就生效；需要确认的会先问你'],
    ['有要确认的（横向冲突：保留一方先确认、新的替换旧的先选当前、都保留先确认）', horizontal.summary, conflict({ suggestion: keepA }), '不经过模型，点了就生效；需要确认的会先问你'],
    ['有要确认的（很久没确认：删除这条）', '很久没确认', stale, '不经过模型，点了就生效；需要确认的会先问你'],
    ['有要确认的（重要、等你定，原是漏记的变化：新的替换旧的先选当前）', '重要记忆有变化，等你定', { ...held, fromKind: 'missed-change' } as PendingItem, '不经过模型，点了就生效；需要确认的会先问你'],
    ['只有自己动手改（内容过长）', '内容过长', bloat, '不经过模型，自己改原文'],
  ] as const)('%s', async (_label, title, item, note) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(directNote()).toHaveAccessibleDescription(note)
  })

  it('没有删除也要确认的照样说：垂直冲突（全局记忆对项目指令文件）建议是删除时，剩下的都保留、记成例外都先原位确认', async () => {
    setup([vertical({ memory: mem('v', { content: '用 npm。', ...G }), ruleOwner: LAYER })], MODEL)
    await click('其他处理', cardOf('包管理器和指令文件矛盾'))
    expect(groupLabels('直接处理')).toEqual(['都保留，不算冲突', '记成例外'])
    expect(directNote()).toHaveAccessibleDescription('不经过模型，点了就生效；需要确认的会先问你')
  })

  // 每种卡的每个直接选项实际怎么走：now 点了当场发命令；confirm 点了先原位确认或先选当前那条，什么都没发；manual 打开手改，什么都没发
  type Flow = 'now' | 'confirm' | 'manual'
  const FLOWS: readonly (readonly [label: string, title: string, item: PendingItem, flows: readonly (readonly [string, Flow])[], note: string])[] = [
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA }), [['保留 B', 'confirm'], ['新的替换旧的', 'confirm'], ['都保留，不算冲突', 'confirm']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['垂直冲突（没有建议，全局记忆对项目指令文件）', '包管理器和指令文件矛盾', vertical({ suggestion: undefined, noSuggestion: { code: 'not-generated' }, memory: mem('v', { content: '用 npm。', ...G }), ruleOwner: LAYER }), [['以文件为准，删除这条', 'confirm'], ['都保留，不算冲突', 'confirm'], ['记成例外', 'confirm']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['重要、等你定（原是冲突）', '重要记忆有变化，等你定', held, [['保留 A', 'confirm'], ['保留 B', 'confirm'], ['新的替换旧的', 'confirm'], ['都保留，不算冲突', 'confirm']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['重要、等你定（原是漏记的变化）', '重要记忆有变化，等你定', { ...held, fromKind: 'missed-change' } as PendingItem, [['新的替换旧的', 'confirm'], ['都保留，不算冲突', 'now']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['漏记的变化', '漏记了一次变化', missed, [['都保留，不算冲突', 'now'], ['改留「port-8100」作当前', 'now']], '不经过模型，点了就生效'],
    ['跨项目重复', '几个项目各记了同一件事', crossDup, [['提升 web 里的这条', 'now']], '不经过模型，点了就生效'],
    ['两条重复', '内容重复', pair, [['删除 A', 'confirm'], ['删除 B', 'confirm']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['和指令文件重复', '和指令文件重复', baselineDup, [['保留，不再提醒', 'now']], '不经过模型，点了就生效'],
    ['已过有效期', '已过有效期', expired, [['保留，不再提醒', 'now']], '不经过模型，点了就生效'],
    ['很久没确认', '很久没确认', stale, [['删除这条', 'confirm']], '不经过模型，点了就生效；需要确认的会先问你'],
    ['内容过长', '内容过长', bloat, [['自己动手改', 'manual']], '不经过模型，自己改原文'],
    ['表述不清', '表述不清', unclear, [['自己动手改', 'manual']], '不经过模型，自己改原文'],
    ['放错层（项目→全局）', '放错层', toGlobal, [['保留，不再提醒', 'now']], '不经过模型，点了就生效'],
    ['放错层（全局→项目）', '放错层', toProject, [['保留，不再提醒', 'now']], '不经过模型，点了就生效'],
  ]
  it.each(FLOWS)('%s：说明和每个选项实际走的流程一致', async (_label, title, item, flows, note) => {
    const first = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(groupLabels('直接处理')).toEqual(flows.map(([label]) => label))
    expect(directNote()).toHaveAccessibleDescription(note)
    first.unmount()
    for (const [label, flow] of flows) {
      const { commands, unmount } = setup([item], MODEL)
      await click('其他处理', cardOf(title))
      await click(label, screen.getByRole('group', { name: '直接处理' }))
      const card = cardOf(title)
      const asks = card.querySelector('.pm-soft-confirm') !== null || card.querySelector('fieldset.pm-move') !== null
      expect([label, commands().length > 0, asks]).toEqual([label, flow === 'now', flow === 'confirm'])
      unmount()
    }
  })
})

describe('「其他处理」面板：直接处理不经过模型', () => {
  it('提升候选右上角的「暂不处理」（留在本项目）当场发命令，不发模型命令', async () => {
    const { commands } = setup([promote], MODEL)
    await click('暂不处理', cardOf('这条适合所有项目'))
    expect(commands()).toEqual([{ cmd: 'keep-local', decisionId: 'd-p' }])
  })

  it('两条重复「删除 B」先原位确认，确认后才发删除，从头到尾不发模型命令', async () => {
    const { commands } = setup([pair], MODEL)
    await click('其他处理', cardOf('内容重复'))
    await click('删除 B', screen.getByRole('group', { name: '直接处理' }))
    expect(commands()).toEqual([])
    await click('删除', within(cardOf('内容重复')).getByRole('group', { name: 'B 进最近删除。' }))
    expect(commands()).toEqual([{ cmd: 'forget', memoryId: 'r2', layer: LAYER }])
  })
})

describe('「其他处理」面板：建议本身就是交给模型做的处理', () => {
  const plan = (title: string) => cardOf(title).querySelector('.pm-plan')!.textContent
  const consequence = (title: string) => cardOf(title).querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent
  it.each([
    ['内容过长', '内容过长', bloat, '让模型把它压缩成要点。', '会先出稿给你看对照，确认后才改。', '压缩要点', '理由：正文 2,400 字，超过 2,000 字的上限，带入对话时占用较多。'],
    ['表述不清', '表述不清', unclear, '让模型把缺的背景、对象或条件写清楚。', '会先出稿给你看对照，确认后才改。', '改清楚', '理由：没写清「那个超时」指什么'],
    ['两条重复', '内容重复', pair, '把两条合成一条，各自独有的信息都留下。', '会先出稿给你看对照，确认后才改；被并入的那条进最近删除。', '合成一条', '理由：「记忆 r1」和「记忆 r2」都写了测试数据库'],
  ] as const)('%s：建议块只写结论和理由，后果在卡底按钮左边；展开后卡底换成面板、后果跟着收起，建议块不变，交给模型那块不出和建议相同的常用要求', async (_label, title, item, conclusion, after, request, why) => {
    setup([item], MODEL)
    expect(plan(title)).toBe(`建议：${conclusion}${why}`)
    expect(consequence(title)).toBe(after)
    await click('其他处理', cardOf(title))
    expect(plan(title)).toBe(`建议：${conclusion}${why}`)
    expect(consequence(title)).toBeUndefined()
    const requests = screen.queryByRole('group', { name: '常用要求' })
    expect(requests === null ? [] : groupLabels('常用要求')).not.toContain(request)
    await click('取消', panel())
    expect(plan(title)).toBe(`建议：${conclusion}${why}`)
    expect(consequence(title)).toBe(after)
  })

  it('两条重复：去掉后一个常用要求都不剩，不出常用要求那一行', async () => {
    setup([pair], MODEL)
    await click('其他处理', cardOf('内容重复'))
    expect(outline(panel())).toEqual(FULL.filter(token => token !== 'requests'))
  })

  it('建议不是交给模型做的（已过有效期是删除）：常用要求照旧，建议块不变', async () => {
    setup([expired], MODEL)
    const before = cardOf('已过有效期').querySelector('.pm-plan')!.textContent
    await click('其他处理', cardOf('已过有效期'))
    expect(groupLabels('常用要求')).toEqual(['改成现在的做法'])
    expect(cardOf('已过有效期').querySelector('.pm-plan')!.textContent).toBe(before)
  })
})

describe('「其他处理」面板：原位确认留在面板里', () => {
  const EXCEPTION_PAIR = '两条都留着，以后体检不再报它们；以后在这个项目里带入全局那条时，会注明以项目记忆为准。'
  type Row = readonly [label: string, title: string, item: PendingItem, init: FakeGatewayInit, option: string, sentence: string, link: string]
  const ROWS: readonly Row[] = [
    ['横向冲突「保留 B」', horizontal.summary, conflict({ suggestion: keepA }), MODEL, '保留 B', 'A 进最近删除。', '保留 B'],
    ['横向冲突「都保留，不算冲突」', horizontal.summary, conflict({ suggestion: keepA }), MODEL, '都保留，不算冲突', '两条都留着，以后体检不再报它们。', '都保留，不算冲突'],
    ['横向冲突（一条全局、一条项目）「记成例外」', horizontal.summary, conflict({ left: mem('a', { name: 'postgres-in-tests', ...G }), suggestion: keepA }), MODEL, '记成例外', EXCEPTION_PAIR, '记成例外'],
    ['横向冲突不能交给模型（含密钥）「都保留，不算冲突」', horizontal.summary, conflict({ left: mem('a', { hasSecret: true }), suggestion: keepA }), MODEL, '都保留，不算冲突', '两条都留着，以后体检不再报它们。', '都保留，不算冲突'],
    ['垂直冲突「以文件为准，删除这条」', '包管理器和指令文件矛盾', vertical({ suggestion: undefined, noSuggestion: { code: 'not-generated' } }), MODEL, '以文件为准，删除这条', '这条记忆进最近删除。', '删除这条'],
    ['垂直冲突「都保留，不算冲突」', '包管理器和指令文件矛盾', vertical(), MODEL, '都保留，不算冲突', '这条记忆和指令文件都留着，以后体检不再报它们。', '都保留，不算冲突'],
    ['垂直冲突（全局记忆对项目指令文件）「记成例外」', '包管理器和指令文件矛盾', vertical({ memory: mem('v', { content: '用 npm。', ...G }), ruleOwner: LAYER }), MODEL, '记成例外',
      '这条记忆和指令文件都留着，以后体检不再报它们；以后在这个项目里带入这条记忆时，会注明以指令文件为准。', '记成例外'],
    ['重要、等你定「保留 A」', '重要记忆有变化，等你定', held, MODEL, '保留 A', 'B 进最近删除。', '保留 A'],
    ['两条重复「删除 A」', '内容重复', pair, MODEL, '删除 A', 'A 进最近删除。', '删除'],
    ['两条重复不能交给模型「删除 B」', '内容重复', pair, {}, '删除 B', 'B 进最近删除。', '删除'],
    ['很久没确认「删除这条」', '很久没确认', stale, MODEL, '删除这条', '这条进最近删除。', '删除'],
  ]
  it.each(ROWS)('%s：确认行换掉直接处理那一排、留在面板里，确认句是陈述句、句号收尾，动作名只在链接上出现', async (_label, title, item, init, option, sentence, link) => {
    setup([item], init)
    await click('其他处理', cardOf(title))
    const before = outline(panel())
    await click(option, screen.getByRole('group', { name: '直接处理' }))
    const direct = screen.getByRole('group', { name: '直接处理' })
    const confirm = within(direct).getByRole('group', { name: sentence })
    expect(within(confirm).getAllByRole('button').map(b => b.textContent)).toEqual([link, '取消'])
    expect(confirm.textContent).not.toContain('？')
    expect(direct.querySelector('.pm-direct-option')).toBeNull()
    // 面板其余部分照旧：提问、两块的标题和说明、分隔线、要求框、底栏都还在，只有直接处理那一排换成了确认行
    expect(outline(panel())).toEqual(before.filter(token => token !== 'options'))
  })

  it('取消后回到展开的面板，焦点回到刚才点的那个直接选项', async () => {
    setup([conflict({ suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    const option = within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '都保留，不算冲突' })
    option.focus()
    await act(async () => { fireEvent.click(option) })
    const confirm = screen.getByRole('group', { name: '两条都留着，以后体检不再报它们。' })
    expect(within(confirm).getByRole('button', { name: '取消' })).toHaveFocus()
    await click('取消', confirm)
    expect(outline(panel())).toEqual(FULL)
    expect(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '都保留，不算冲突' })).toHaveFocus()
  })

  it('Esc 只收起确认行，面板还开着', async () => {
    setup([pair], MODEL)
    await click('其他处理', cardOf('内容重复'))
    await click('删除 B', screen.getByRole('group', { name: '直接处理' }))
    await act(async () => { fireEvent.keyDown(within(screen.getByRole('group', { name: 'B 进最近删除。' })).getByRole('button', { name: '取消' }), { key: 'Escape' }) })
    // 两条重复的建议本身就是合成一条，常用要求一项不剩，面板里没有这一行
    expect(outline(panel())).toEqual(FULL.filter(token => token !== 'requests'))
  })

  it('含密钥的一方被删：彻底删除的确认同样换掉直接处理那一排，留在面板里', async () => {
    setup([conflict({ left: mem('a', { name: 'postgres-in-tests', hasSecret: true }), suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    await click('保留 B', screen.getByRole('group', { name: '直接处理' }))
    const direct = screen.getByRole('group', { name: '直接处理' })
    expect(within(direct).getByRole('group', { name: '彻底删除' })).toHaveTextContent('保留 B：A 含密钥，将彻底删除、不可恢复。')
    expect(direct.querySelector('.pm-direct-option')).toBeNull()
    expect(panel().querySelector('.pm-other-reason')).not.toBeNull()
  })
})

describe('「其他处理」面板：只有直接处理时，取消确认后焦点回到刚才点的那一项', () => {
  it('横向冲突不能交给模型（A 没有版本）：点排在后面的「都保留，不算冲突」再取消，焦点回到它，不被第一个选项的自动聚焦抢走', async () => {
    setup([conflict({ left: mem('a', { name: 'postgres-in-tests', digest: undefined }), suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    expect(panel().querySelector('textarea')).toBeNull()
    const option = within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '都保留，不算冲突' })
    expect(within(screen.getByRole('group', { name: '直接处理' })).getAllByRole('button')[0]).not.toBe(option)
    option.focus()
    await act(async () => { fireEvent.click(option) })
    await click('取消', screen.getByRole('group', { name: '两条都留着，以后体检不再报它们。' }))
    expect(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '都保留，不算冲突' })).toHaveFocus()
  })
})

describe('「其他处理」面板：彻底删除的确认和面板一起收起', () => {
  const SECRET_ROWS = [
    ['横向冲突', horizontal.summary, conflict({ left: mem('a', { name: 'postgres-in-tests', hasSecret: true }), suggestion: keepA }), '保留 B'],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical({ memory: mem('v', { content: '用 npm。', hasSecret: true }), suggestion: undefined, noSuggestion: { code: 'not-generated' } }), '以文件为准，删除这条'],
    ['重要、等你定', '重要记忆有变化，等你定', { ...held, left: { ...OLD, hasSecret: true } } as PendingItem, '保留 B'],
  ] as const
  const purge = () => screen.queryByRole('group', { name: '彻底删除' })

  it.each(SECRET_ROWS)('%s（含密钥）：Esc 只收起彻底删除的确认，面板还开着，焦点回到刚才点的选项', async (_label, title, item, option) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    // 键盘操作：焦点先移到这一项再按下
    within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: option }).focus()
    await click(option, screen.getByRole('group', { name: '直接处理' }))
    expect(within(screen.getByRole('group', { name: '直接处理' })).getByRole('group', { name: '彻底删除' })).toBeInTheDocument()
    await act(async () => { fireEvent.keyDown(within(purge()!).getByRole('button', { name: '取消' }), { key: 'Escape' }) })
    expect(purge()).toBeNull()
    expect(panel()).not.toBeNull()
    expect(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: option })).toHaveFocus()
  })

  it.each(SECRET_ROWS)('%s（含密钥）：确认开着时点面板底栏「取消」，面板和确认一起收起，卡底不冒出确认', async (_label, title, item, option) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    await click(option, screen.getByRole('group', { name: '直接处理' }))
    await click('取消', panel().querySelector('.pm-edit-foot') as HTMLElement)
    expect(panel()).toBeNull()
    expect(purge()).toBeNull()
    expect(within(cardOf(title)).getByRole('button', { name: '其他处理' })).toBeInTheDocument()
  })

  it.each([
    [...SECRET_ROWS[0], { ...SECRET_ROWS[0][2], left: null } as PendingItem],
    [...SECRET_ROWS[1], { ...SECRET_ROWS[1][2], memory: null } as PendingItem],
  ] as const)('%s（含密钥）：确认开着时记忆读不到了，再恢复可读，面板和没答的确认都不自己冒回来', async (_label, title, item, option, unreadable) => {
    const { gateway } = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    await click(option, screen.getByRole('group', { name: '直接处理' }))
    expect(purge()).not.toBeNull()
    act(() => { gateway.setView('pending', view(unreadable)) })
    expect(panel()).toBeNull()
    act(() => { gateway.setView('pending', view(item)) })
    expect(panel()).toBeNull()
    expect(purge()).toBeNull()
    expect(within(cardOf(title)).getByRole('button', { name: '其他处理' })).toBeInTheDocument()
  })
})

describe('「其他处理」面板：画不画面板和确认放哪用同一个判断', () => {
  it('横向冲突（卡上没有版本）：面板里点了直接选项，视图刷新后能交给模型了，面板和确认一起收起，卡上照常给「其他处理」；再变回不能交给模型也不自己弹开', async () => {
    const before = conflict({ left: mem('a', { name: 'postgres-in-tests', digest: undefined }), suggestion: undefined, noSuggestion: { code: 'not-generated' } })
    const { gateway } = setup([before], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    await click('保留 B', screen.getByRole('group', { name: '直接处理' }))
    expect(screen.getByRole('group', { name: 'A 进最近删除。' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(conflict({ suggestion: undefined, noSuggestion: { code: 'not-generated' } }))) })
    expect(panel()).toBeNull()
    expect(screen.queryByRole('group', { name: 'A 进最近删除。' })).toBeNull()
    expect(within(cardOf(horizontal.summary)).getByRole('button', { name: '其他处理' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(before)) })
    expect(panel()).toBeNull()
  })

  it('重要、等你定（卡上没有版本）：面板开着时一侧记忆读不到了，面板收起，右上角的「暂不处理」点了直接发', async () => {
    const before = { ...held, left: { ...OLD, digest: undefined } } as PendingItem
    const { gateway, commands } = setup([before], MODEL)
    await click('其他处理', cardOf('重要记忆有变化，等你定'))
    expect(panel()).not.toBeNull()
    act(() => { gateway.setView('pending', view({ ...held, left: null } as PendingItem)) })
    expect(panel()).toBeNull()
    await click('暂不处理', cardOf('重要记忆有变化，等你定'))
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(commands().at(-1)).toEqual({ cmd: 'resolve', decisionId: 'd-i', verdict: 'dismiss' })
  })
})

describe('「其他处理」面板：常用要求', () => {
  it('在要求框上面；点了把模板填进框（替换原有内容）、焦点进框、选中第一个「___」，不发命令', async () => {
    const { commands } = setup([expired], MODEL)
    await click('其他处理', cardOf('已过有效期'))
    const group = screen.getByRole('group', { name: '常用要求' })
    expect(group.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.change(box(), { target: { value: '原来写的' } })
    await click('改成现在的做法', group)
    expect(box()).toHaveValue('有效期已经过了，现在的做法是 ___。')
    expect(box()).toHaveFocus()
    expect([box().selectionStart, box().selectionEnd]).toEqual([15, 18])
    expect(commands()).toEqual([])
  })

  it('冲突卡上也在要求框上面，点了只填框', async () => {
    const { commands } = setup([conflict({ suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    const group = screen.getByRole('group', { name: '常用要求' })
    expect(group.compareDocumentPosition(box()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    await click('以一条为准', group)
    expect(box()).toHaveValue('以 ___ 为准，另一条里的 ___ 留下。')
    expect([box().selectionStart, box().selectionEnd]).toEqual([2, 5])
    expect(commands()).toEqual([])
  })
})

describe('「其他处理」面板：每种卡填的内容', () => {
  type Row = readonly [label: string, title: string, item: PendingItem, direct: readonly string[], requests: readonly (readonly [string, string])[] | null]
  const ROWS: readonly Row[] = [
    ['横向冲突（有建议）', horizontal.summary, conflict({ suggestion: keepA }), ['保留 B', '新的替换旧的', '都保留，不算冲突'],
      [['两者融合', '把两条融合成一条，写清各自适用的条件。'], ['以一条为准', '以 ___ 为准，另一条里的 ___ 留下。']]],
    ['横向冲突（没建议）', horizontal.summary, conflict({ noSuggestion: { code: 'not-generated' } }), ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'],
      [['两者融合', '把两条融合成一条，写清各自适用的条件。'], ['以一条为准', '以 ___ 为准，另一条里的 ___ 留下。']]],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical(), ['都保留，不算冲突'],
      [['改写这条记忆', '改写这条记忆，写清它和指令文件各管什么。'], ['限定适用范围', '以指令文件为准，把这条改写成只在 ___ 时适用。']]],
    ['重要、等你定', '重要记忆有变化，等你定', held, ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'],
      [['两者融合', '把两条融合成一条，写清各自适用的条件。'], ['分情形合成一条', '合成一条，写明 ___ 时按 A，___ 时按 B。']]],
    ['漏记的变化', '漏记了一次变化', missed, ['都保留，不算冲突', '改留「port-8100」作当前'], [['合成一条', '两条合成一条，写明从 ___ 起改成现在的做法。']]],
    ['提升候选', '这条适合所有项目', promote, [], [['去掉项目名', '提升前先去掉 ___ 这类只属于本项目的内容。']]],
    // 建议本身就是交给模型做的（合成一条、压缩要点、改清楚）：和建议相同的那项常用要求不出
    ['两条重复', '内容重复', pair, ['删除 A', '删除 B'], []],
    ['和指令文件重复', '和指令文件重复', baselineDup, ['保留，不再提醒'], [['只留差异', '只留指令文件里没有的部分：___。']]],
    ['已过有效期', '已过有效期', expired, ['保留，不再提醒'], [['改成现在的做法', '有效期已经过了，现在的做法是 ___。']]],
    ['很久没确认', '很久没确认', stale, ['删除这条'], [['纠正内容', '「___」已经不对了，现在是「___」，以这个为准。'], ['补充信息', '补上：___（原文没有，按我写的加）。']]],
    ['内容过长', '内容过长', bloat, ['自己动手改'], []],
    ['表述不清', '表述不清', unclear, ['自己动手改'], [['补充信息', '补上：___（原文没有，按我写的加）。']]],
    ['放错层（项目→全局）', '放错层', toGlobal, ['保留，不再提醒'], [['去掉项目名', '提升前先去掉 ___ 这类只属于本项目的内容。']]],
    ['放错层（全局→项目）', '放错层', toProject, ['保留，不再提醒'], []],
    ['跨项目重复', '几个项目各记了同一件事', crossDup, ['提升 web 里的这条'], null],
  ]
  it.each(ROWS)('%s：直接处理和常用要求各是这几项，常用要求点了填各自的模板', async (_label, title, item, direct, requests) => {
    const { commands } = setup([item], MODEL)
    await click('其他处理', cardOf(title))
    // 一项都没有时不出「直接处理」那一块
    if (direct.length === 0) expect(screen.queryByRole('group', { name: '直接处理' })).toBeNull()
    else expect(groupLabels('直接处理')).toEqual(direct)
    if (requests === null) {
      expect(screen.queryByRole('group', { name: '交给模型处理' })).toBeNull()
      expect(screen.queryByRole('textbox')).toBeNull()
      return
    }
    expect(screen.getByRole('group', { name: '交给模型处理' })).toBeInTheDocument()
    if (requests.length === 0) {
      expect(screen.queryByRole('group', { name: '常用要求' })).toBeNull()
    } else {
      expect(groupLabels('常用要求')).toEqual(requests.map(([label]) => label))
      // 两块里没有同名的按钮：同一个名字既当场生效又交给模型，分不清点了会怎样
      expect(direct.filter(label => requests.some(([request]) => request === label))).toEqual([])
      for (const [label, template] of requests) {
        await click(label, screen.getByRole('group', { name: '常用要求' }))
        expect(box()).toHaveValue(template)
      }
    }
    expect(box()).toHaveAttribute('placeholder', '写下你的要求')
    expect(commands()).toEqual([])
  })

  it('垂直冲突（全局记忆对项目指令文件）：常用要求的名字里没有「例外」，和直接处理的「记成例外」分得开', async () => {
    setup([vertical({ memory: mem('v', { content: '用 npm。', ...G }), ruleOwner: LAYER })], MODEL)
    await click('其他处理', cardOf('包管理器和指令文件矛盾'))
    expect(groupLabels('直接处理')).toContain('记成例外')
    expect(groupLabels('常用要求').filter(label => label?.includes('例外'))).toEqual([])
  })

  it('英文界面：垂直冲突的「限定适用范围」叫 Narrow where it applies，模板也不提 exception', async () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(vertical()), health: { version: GUI_VIEW_VERSION, governanceEnabled: true, layers: [] } }, ...MODEL })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    await click('Other options', cardOf('包管理器和指令文件矛盾'))
    await click('Narrow where it applies', screen.getByRole('group', { name: 'Common requests' }))
    expect(box()).toHaveValue('Go with the instruction file, and rewrite this one so it applies only when ___.')
  })

  // 冲突类卡片的常用要求要模型出哪种结论：融合类（含「以一条为准，另一条留一部分」）是 merge，改写类是 rewrite
  const NEEDS: Record<string, ProposalAction> = { 'merge': 'merge', 'one-wins': 'merge', 'merge-scopes': 'merge', 'rewrite': 'rewrite', 'as-exception': 'rewrite' }
  it.each([
    ['横向冲突', COMMON_REQUESTS.horizontal, conflictModelActions('horizontal')],
    ['重要、等你定（原是冲突）', COMMON_REQUESTS.held, conflictModelActions('horizontal', 'conflict')],
    ['重要、等你定（原是漏记的变化）', COMMON_REQUESTS.held, conflictModelActions('horizontal', 'missed-change')],
    ['垂直冲突', COMMON_REQUESTS.vertical, conflictModelActions('vertical')],
    ['垂直冲突（指令文件那一句能改）', COMMON_REQUESTS.vertical, conflictModelActions('vertical', undefined, true)],
  ] as const)('%s：每项常用要求要的结论都在这张卡交给模型能出的结论里', (_label, requests, actions) => {
    for (const request of requests) expect([request.id, actions]).toEqual([request.id, expect.arrayContaining([NEEDS[request.id]])])
  })

  it.each([
    ['原是冲突', 'conflict', ['两者融合', '分情形合成一条']],
    ['原是漏记的变化', 'missed-change', ['两者融合', '分情形合成一条']],
  ] as const)('重要、等你定（%s）：卡上的常用要求就是这几项', async (_label, fromKind, labels) => {
    setup([{ ...held, fromKind } as PendingItem], MODEL)
    await click('其他处理', cardOf('重要记忆有变化，等你定'))
    expect(groupLabels('常用要求')).toEqual(labels)
  })

  it('重要、等你定的来源不认识（故意喂不合契约的视图）：模型出不了任何结论，不配常用要求', async () => {
    setup([{ ...held, fromKind: 'something-new' } as unknown as PendingItem], { ...MODEL, offContract: true })
    await click('其他处理', cardOf('重要记忆有变化，等你定'))
    expect(screen.queryByRole('group', { name: '常用要求' })).toBeNull()
  })

  it('常用要求的清单是一张表：待处理 14 种卡和梦境稿卡里配了常用要求的都从这里取', () => {
    expect(Object.keys(COMMON_REQUESTS)).toEqual(['horizontal', 'vertical', 'held', 'missed', 'promote', 'redundancyPair', 'redundancyBaseline', 'expired', 'stale', 'bloat', 'unclear', 'toGlobal', 'dreamDraft'])
    for (const list of Object.values(COMMON_REQUESTS)) for (const r of list) expect(r.template).toBeDefined()
  })
})

describe('「其他处理」面板：不能交给模型', () => {
  it.each([
    ['跨项目', '几个项目各记了同一件事', crossDup, {}, '这几条在不同项目里，不能交给模型一起处理。'],
    ['含密钥', horizontal.summary, conflict({ left: mem('a', { hasSecret: true }), suggestion: keepA }), MODEL, 'A 里有密钥，不会发给模型。'],
    ['两条不在同一作用域', '内容重复', advice('redundancy', [mem('r1'), mem('r2', { scope: 'global', workspacePath: undefined })]), MODEL, '这两条不在同一作用域，不能一起交给模型。'],
  ] as const)('%s：没有交给模型处理、没有要求框；提问下面一句原因，是普通正文、不带图标，不再说「可以直接选下面的处理方式」', async (_label, title, item, init: FakeGatewayInit, reason) => {
    setup([item], init)
    await click('其他处理', cardOf(title))
    expect(screen.queryByRole('group', { name: '交给模型处理' })).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(panel().querySelector('.pm-other-divider')).toBeNull()
    const line = within(panel()).getByText(reason)
    expect(line).toHaveClass('pm-other-reason')
    expect(line.querySelector('svg')).toBeNull()
    expect(panel().textContent).not.toContain('可以直接选下面的处理方式')
    expect(panel().querySelector('.pm-model-note')).toBeNull()
  })
})

describe('「其他处理」面板外壳的四种组合', () => {
  const OPTIONS: Option[] = [{ id: 'keep', text: '留着', onPick: () => {} }]
  function Shell({ options, hasModel, requests }: { options: readonly Option[]; hasModel: boolean; requests: readonly typeof COMMON_REQUESTS.expired[number][] }) {
    const [value, setValue] = useState('')
    return (
      <div className="pm-edit">
        <OtherPanel
          id="t"
          ask="想怎么处理这条？"
          options={options}
          unavailable={undefined}
          blocked={hasModel ? undefined : '拿不到当前会话的模型。'}
          handOff={hasModel ? { kind: 'edit', requests, value, onChange: setValue, model: { status: 'ready', model: 'm' }, onSubmit: () => {} } : undefined}
          onClose={() => {}}
        />
      </div>
    )
  }
  it.each([
    ['两块都有', OPTIONS, true, COMMON_REQUESTS.expired, FULL],
    ['只有直接处理', OPTIONS, false, [], BLOCKED],
    ['只有交给模型：没有直接处理块，也没有分隔线', [], true, COMMON_REQUESTS.expired, ['ask', 'title:交给模型处理', 'note', 'requests', 'box', 'foot']],
    ['交给模型但没配常用要求：没有常用要求那一行', OPTIONS, true, [], ['ask', 'title:直接处理', 'note', 'options', 'divider', 'title:交给模型处理', 'note', 'box', 'foot']],
  ] as const)('%s', (_label, options, hasModel, requests, expected) => {
    renderInShell(<Shell options={options} hasModel={hasModel} requests={requests} />)
    expect(outline(panel())).toEqual(expected)
  })
})

describe('「其他处理」面板：不再有带图标的说明脚注', () => {
  it.each([
    ['横向冲突', horizontal.summary, conflict({ suggestion: keepA })],
    ['垂直冲突', '包管理器和指令文件矛盾', vertical()],
    ['已过有效期', '已过有效期', expired],
    ['漏记的变化', '漏记了一次变化', missed],
  ] as const)('%s：面板里没有 pm-model-note，也没有那几句防御话', async (_label, title, item) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(panel().querySelector('.pm-model-note')).toBeNull()
    for (const phrase of ['不会自己补充', '比手动改文件稳妥', '格式由它保持', '会换成「处理所选」', '它只用原文和你写的信息']) {
      expect(panel().textContent).not.toContain(phrase)
    }
  })

  it('被删的说明和例子键两份文案里都没有了', () => {
    const removed = [
      'pending.proposal.note', 'pending.vertical.note', 'library.model.note', 'pending.unified.batchNote', 'pending.unified.batchNote.two',
      'pending.unified.placeholder', 'pending.unified.placeholderBare',
    ]
    for (const dict of [zh, en]) {
      const keys = Object.keys(dict)
      for (const key of removed) expect(keys).not.toContain(key)
      expect(keys.filter(k => k.startsWith('pending.unified.ex.'))).toEqual([])
    }
  })
})

describe('「和指令文件重复」卡的标题', () => {
  it('记忆和指令文件重复的卡叫「和指令文件重复」，两条记忆重复的仍叫「内容重复」', () => {
    setup([baselineDup, pair])
    expect(screen.getByRole('heading', { level: 3, name: '和指令文件重复' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: '内容重复' })).toBeInTheDocument()
  })

  it('处理后的结果卡沿用同一个标题', async () => {
    setup([baselineDup])
    await click('其他处理', cardOf('和指令文件重复'))
    await click('保留，不再提醒', screen.getByRole('group', { name: '直接处理' }))
    expect(screen.getByRole('heading', { level: 3, name: '和指令文件重复' })).toBeInTheDocument()
  })

  it('不再提醒的列表里，一条记忆的重复写「和指令文件重复」，两条的仍写「内容重复」', () => {
    const health: HealthView = {
      version: GUI_VIEW_VERSION,
      governanceEnabled: true,
      layers: [{
        layer: LAYER, totalMemories: 3, score: 90, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW,
        ignored: [
          { type: 'redundancy', memories: [{ id: 'i1', name: '单条', summary: '' }] },
          { type: 'redundancy', memories: [{ id: 'i2', name: '甲', summary: '' }, { id: 'i3', name: '乙', summary: '' }] },
        ],
        deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } },
      }],
    }
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(expired), health } })
    renderInShell(<PendingTab nav={createNavStore()} session={SESSION} scope={LAYER} workspacePath="/w/app" now={NOW} />, gateway)
    fireEvent.click(screen.getByRole('button', { name: '查看' }))
    const rows = within(screen.getByRole('list', { name: /^不再提醒的/ })).getAllByRole('listitem')
    expect(rows.map(r => r.querySelector('.pm-ignored-text')?.textContent)).toEqual(['和指令文件重复 · 单条', '内容重复 · 甲 · 乙'])
  })
})

describe('「其他处理」面板：英文界面', () => {
  function setupEn(items: PendingItem[]) {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(...items), health: { version: GUI_VIEW_VERSION, governanceEnabled: true, layers: [] } }, ...MODEL })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
  }
  const outlineEn = ['ask', 'title:Do it now', 'note', 'options', 'divider', 'title:Let the model handle it', 'note', 'requests', 'box', 'foot']

  it('跨项目重复：方案句和提升另一条的按钮都写 Promote … to global，和对话里同一个动作同名', async () => {
    setupEn([crossDup])
    const card = cardOf('Several projects recorded the same thing')
    expect(card.querySelector('.pm-plan-sec')).toHaveTextContent('Promote “记忆 x1” from app to global.')
    expect(card.querySelector('.pm-unified-actions > .pm-unified-consequence')).toHaveTextContent('Every project brings it in. You can undo this. The copies in other projects stay as they are.')
    await click('Other options', card)
    expect(groupLabels('Do it now')).toEqual(['Promote the one in web to global'])
  })

  it('跨项目重复、没有建议提升哪条：方案句写选一个项目、把它那条提升为全局', () => {
    setupEn([{ ...crossDup, promoteId: undefined } as PendingItem])
    const card = cardOf('Several projects recorded the same thing')
    expect(card.querySelector('.pm-plan-sec')).toHaveTextContent('Pick a project and promote its copy to global.')
    expect(card.querySelector('.pm-unified-actions > .pm-unified-consequence')).toHaveTextContent('Every project brings it in. You can undo this.')
  })

  it.each([
    ['适合所有项目', promote],
    ['放错层（项目→全局）', toGlobal],
  ] as const)('%s：方案句写 Promote it to global，和对话里同一个动作同名', (_label, item) => {
    setupEn([item])
    expect(screen.getByRole('article').querySelector('.pm-plan-sec')).toHaveTextContent('Promote it to global.')
    expect(screen.getByRole('article').querySelector('.pm-unified-actions > .pm-unified-consequence')).toHaveTextContent('Every project brings it in. You can undo this.')
  })

  it('已过有效期：「直接处理」里保留那一项写 Keep it, don\'t remind me，和卡角的 Don\'t remind me 同一说法', async () => {
    setupEn([expired])
    await click('Other options', cardOf('Past its end date'))
    expect(groupLabels('Do it now')).toEqual(["Keep it, don't remind me"])
  })

  it('横向冲突：同一结构，小节说明、常用要求、占位都是英文', async () => {
    setupEn([conflict({ suggestion: keepA })])
    await click('Other options', cardOf(horizontal.summary))
    expect(outline(panel())).toEqual(outlineEn)
    expect(screen.getByRole('group', { name: 'Do it now' })).toHaveAccessibleDescription('Applies right away, without the model; anything that needs confirming asks you first')
    expect(screen.getByRole('group', { name: 'Let the model handle it' })).toHaveAccessibleDescription('The model drafts a plan from your request and shows it to you; nothing changes until you confirm')
    expect(groupLabels('Common requests')).toEqual(['Merge the two', 'Go with one'])
    expect(box()).toHaveAttribute('placeholder', 'Write your request')
  })

  it.each([
    ['横向冲突（一条全局、一条项目）', horizontal.summary, conflict({ left: mem('a', { name: 'postgres-in-tests', scope: 'global', workspacePath: undefined, filePath: '/m/global/g.md' }), suggestion: keepA }),
      'Both stay, and future checkups stop reporting them. In this project, the global one will be brought in with a note to follow the project memory.'],
    ['垂直冲突（全局记忆对项目指令文件）', '包管理器和指令文件矛盾', vertical({ memory: mem('v', { content: '用 npm。', scope: 'global', workspacePath: undefined, filePath: '/m/global/g.md' }), ruleOwner: LAYER }),
      'This memory and the instruction file both stay, and future checkups stop reporting them. In this project, this memory will be brought in with a note to follow the instruction file.'],
  ] as const)('%s：「Mark as exception」的确认句说清在这个项目里带入时加注明', async (_label, title, item, sentence) => {
    setupEn([item])
    await click('Other options', cardOf(title))
    await click('Mark as exception', screen.getByRole('group', { name: 'Do it now' }))
    expect(screen.getByRole('group', { name: sentence })).toBeInTheDocument()
  })

  it('已过有效期：同一结构，去向写改写稿', async () => {
    setupEn([expired])
    await click('Other options', cardOf('Past its end date'))
    expect(outline(panel())).toEqual(outlineEn)
    expect(screen.getByRole('group', { name: 'Do it now' })).toHaveAccessibleDescription('Applies right away, without the model')
    expect(screen.getByRole('group', { name: 'Let the model handle it' })).toHaveAccessibleDescription('The model drafts a rewrite from your request and shows it next to the original; nothing changes until you confirm')
    await click('Say what applies now', screen.getByRole('group', { name: 'Common requests' }))
    expect(box()).toHaveValue('Its end date has passed. What applies now is ___.')
  })
})

describe('「其他处理」面板：读屏和键盘', () => {
  it('常用要求小标签读屏能听出是填进要求框：带一句说明，不是开关按钮（点之前、点之后都没有按下状态）', async () => {
    setup([conflict({ suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    const chips = within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button')
    for (const chip of chips) {
      expect(chip).toHaveAccessibleDescription('点了把这句填进要求框')
      expect(chip).not.toHaveAttribute('aria-pressed')
    }
    await click('两者融合', screen.getByRole('group', { name: '常用要求' }))
    for (const chip of chips) expect(chip).not.toHaveAttribute('aria-pressed')
    const hint = document.getElementById(chips[0]!.getAttribute('aria-describedby')!)!
    expect(hint).toHaveClass('pm-sr-only')
  })

  it('有直接处理时打开面板，焦点在提问上，Tab 依次经过直接处理、常用要求、要求框', async () => {
    setup([conflict({ suggestion: keepA })], MODEL)
    await click('其他处理', cardOf(horizontal.summary))
    const ask = screen.getByText('想怎么处理这两条？')
    expect(ask).toHaveFocus()
    expect(ask).toHaveAttribute('tabindex', '-1')
    // 提问之后按文档顺序排的可聚焦控件，就是 Tab 依次经过的
    const order = [...panel().querySelectorAll<HTMLElement>('button, textarea')].map(el => (el.tagName === 'TEXTAREA' ? '要求框' : el.textContent))
    expect(order).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突', '两者融合', '以一条为准', '要求框', '取消', '交给模型整理'])
    expect(ask.compareDocumentPosition(panel().querySelector('button')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it.each([
    ['单条（已过有效期）', '已过有效期', expired],
    ['两条（漏记的变化）', '漏记了一次变化', missed],
  ] as const)('%s：同样先聚焦提问', async (_label, title, item) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(panel().querySelector('.pm-request-label')).toHaveFocus()
  })

  it('只有交给模型那一块时照旧聚焦要求框；只有直接处理时聚焦第一个直接选项', () => {
    const first = renderInShell(<div className="pm-edit"><OtherPanel id="m" ask="想怎么处理这条？" options={[]} unavailable={undefined} handOff={{ kind: 'edit', requests: [], value: '', onChange: () => {}, model: { status: 'ready', model: 'm' }, onSubmit: () => {} }} onClose={() => {}} /></div>)
    expect(screen.getByRole('textbox')).toHaveFocus()
    first.unmount()
    renderInShell(<div className="pm-edit"><OtherPanel id="d" ask="想怎么处理这条？" options={[{ id: 'keep', text: '留着', onPick: () => {} }]} unavailable={undefined} onClose={() => {}} /></div>)
    expect(screen.getByRole('button', { name: '留着' })).toHaveFocus()
  })
})

describe('「其他处理」面板：卡上暂不可用时 Esc 和「取消」一样不收起', () => {
  const OPTIONS: Option[] = [{ id: 'keep', text: '留着', onPick: () => {} }]
  it.each([
    ['不能交给模型的面板', (onClose: () => void) => <OptionsPanel label="想怎么处理这几条？" options={OPTIONS} note="这几条在不同项目里，不能交给模型一起处理。" unavailable="正在处理…" onClose={onClose} />],
    ['几条出整理计划的面板', (onClose: () => void) => <BatchRequestPanel session={SESSION} count={2} label="想怎么处理这两条？" options={OPTIONS} requests={[]} unavailable="正在处理…" onClose={onClose} onSubmit={() => {}} />],
  ] as const)('%s', (_label, panelOf) => {
    let closed = 0
    renderInShell(panelOf(() => { closed++ }), createFakeGateway({ session: SESSION, config, ...MODEL }))
    expect(screen.getByRole('button', { name: '取消' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.keyDown(screen.getByRole('button', { name: '留着' }), { key: 'Escape' })
    expect(closed).toBe(0)
  })
})

describe('「其他处理」面板：常用要求小标签折成两行', () => {
  it('上下留内边距、圆角是固定值（不随高度变成半圆切到字）、加号不被挤扁', () => {
    const rule = (selector: string) => modelEditCss.match(new RegExp(`${selector.replace(/\./g, '\\.')} \\{([^}]*)\\}`))?.[1] ?? ''
    const chip = rule('.pm-btn.pm-request-chip')
    expect(chip).toMatch(/padding: 3px 10px 3px 6px/)
    expect(chip).toMatch(/border-radius: 12px/)
    expect(rule('.pm-request-chip svg')).toMatch(/flex-shrink: 0/)
  })
})

describe('「其他处理」面板：整理计划的说明写实际交给模型的条数', () => {
  it.each([
    ['两条重复', '内容重复', pair, '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
    ['漏记的变化', '漏记了一次变化', missed, '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
    ['三条重复', '内容重复', advice('redundancy', [mem('t1'), mem('t2'), mem('t3')]), '模型按你的要求为这 3 条出整理计划，先给你看，确认后才改'],
    ['四条重复，一条含密钥、一条读不到版本：只算能交给模型的两条', '内容重复', advice('redundancy', [mem('t1'), mem('t2'), mem('t3', { hasSecret: true }), mem('t4', { digest: undefined })]), '模型按你的要求为这两条出整理计划，先给你看，确认后才改'],
  ] as const)('%s', async (_label, title, item, note) => {
    setup([item], MODEL)
    await click('其他处理', cardOf(title))
    expect(screen.getByRole('group', { name: '交给模型处理' })).toHaveAccessibleDescription(note)
  })
})

describe('内容重复卡：删除的确认开着时收起「其他处理」，确认一起清掉', () => {
  const INITS: readonly (readonly [string, FakeGatewayInit])[] = [['能交给模型（写要求的面板）', MODEL], ['不能交给模型（只有直接处理的面板）', {}]]
  it.each(INITS)(
    '%s：点面板底栏「取消」，卡底照常给「其他处理」，再展开是删除 A / 删除 B 两个选项，不是上次的确认',
    async (_label, init) => {
      setup([pair], init)
      await click('其他处理', cardOf('内容重复'))
      await click('删除 A', screen.getByRole('group', { name: '直接处理' }))
      await click('取消', panel().querySelector('.pm-edit-foot') as HTMLElement)
      expect(panel()).toBeNull()
      expect(screen.queryByRole('group', { name: 'A 进最近删除。' })).toBeNull()
      await click('其他处理', cardOf('内容重复'))
      expect(screen.queryByRole('group', { name: 'A 进最近删除。' })).toBeNull()
      expect(within(screen.getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)).toEqual(['删除 A', '删除 B'])
    },
  )
})
