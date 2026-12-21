import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { type MemoryCommand, type MemoryCommandResult, type PendingItem, type RequestedProposal, type Suggestion } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { PendingTab } from './PendingTab.tsx'
import { SESSION, cardOfTitle, config, expectReasonOnly, horizontal, scannedHealth, setup, view } from './test-pending.tsx'

// 冲突类卡片统一排法：横向冲突和「重要、等你定」按状态排卡面（不能生成、能生成有内容、能生成没内容、成员读不到、生成中），
// 「其他处理」输入区的常用处理按卡计算，方案块和建议块的三行写法与依据折叠。

type Horizontal = Extract<PendingItem, { kind: 'conflict-horizontal' }>
type Held = Extract<PendingItem, { kind: 'important-pending' }>

const DAY = 86_400_000
// 都带卡片版本（digest）：能交给模型
const A = memory({ id: 'a', name: 'postgres-in-tests', content: '测试用真实 Postgres。', digest: 'sha1:a', updatedAt: 111 })
const B = memory({ id: 'b', name: 'mock-db-in-tests', content: '测试里 mock 数据库就行。', digest: 'sha1:b', updatedAt: 222 })
const GLOBAL_B = { ...B, scope: 'global' as const, workspacePath: undefined }
const OLD = memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * DAY, digest: 'sha1:old', updatedAt: 333 })
const NEW = memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - DAY, digest: 'sha1:new', updatedAt: 444 })
const keepA: Suggestion = { id: 'sg_1', action: 'keep-a', reason: 'A 是你明确说过的。', isSourced: false, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'forget', memoryId: 'b' }] }

const card = (extra: Partial<Horizontal> = {}): PendingItem => ({ ...horizontal, left: A, right: B, ...extra }) as PendingItem
const CONFLICT_VERDICTS = ['keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'exception', 'as-versions'] as const
const MISSED_VERDICTS = ['as-versions', 'not-conflict', 'dismiss'] as const
const PLAN: NonNullable<Held['proposal']> = {
  change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的',
  excerpts: [{ speaker: 'user', text: '端口改成 8200 了', at: new Date(2026, 9, 15, 23, 30).getTime(), sessionIndex: 0 }, { speaker: 'tool', text: 'listening on 8200', sessionIndex: 0 }],
}
const heldBase = {
  kind: 'important-pending' as const, level: 'your-call' as const, firstSeenAt: 1, summary: '端口从 8100 改成了 8200',
  left: OLD, right: NEW, scopes: [{ kind: 'workspace' as const, workspacePath: '/w/app' }],
}
const heldConflict: Held = { ...heldBase, decisionId: 'd-i', fromKind: 'conflict', cause: 'important', verdicts: ['adopt', ...CONFLICT_VERDICTS], proposal: PLAN }
const heldMissed: Held = { ...heldBase, decisionId: 'd-m', fromKind: 'missed-change', cause: 'important', verdicts: ['adopt', ...MISSED_VERDICTS], proposal: PLAN }
const lockedConflict: Held = { ...heldBase, decisionId: 'd-l', fromKind: 'conflict', cause: 'locked', verdicts: [...CONFLICT_VERDICTS] }
const lockedMissed: Held = { ...heldBase, decisionId: 'd-lm', fromKind: 'missed-change', cause: 'locked', verdicts: [...MISSED_VERDICTS] }

const DIRECT = ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突']
const itemOf = (text: string) => screen.getByText(text).closest('.pm-pending-item') as HTMLElement
const rowLabels = (card: HTMLElement) => [...card.querySelectorAll('.pm-unified-actions > button')].map(b => b.textContent)
const intents = () => within(screen.getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)
/** 要求框下面「常用要求」那一组的按钮名（点了只填要求）。 */
const commons = () => within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button').map(b => b.textContent)
const MODEL = { model: 'deepseek-v4-flash' }
const UNREAD_HINT = '有一条记忆没读到，先点「立即体检」'
const GONE_HINT = '有一条记忆找不到了，先重新体检'
/** 会话拿不到模型、且同页别处问过（点一条建议整理的「按建议处理」）：卡片只读已知的模型状态，页面加载时不问。 */
const bloat: PendingItem = { kind: 'advice', level: 'advice', type: 'bloat', memories: [memory({ id: 'bl', digest: 'sha1:bl' })] }
function setupModelGone(items: PendingItem[]) {
  const utils = setup([...items, bloat], { model: null })
  fireEvent.click(within(cardOfTitle('内容过长')).getByRole('button', { name: '按建议处理' }))
  return utils
}
/** 不能交给模型：「其他处理」展开后不出输入框，返回「直接处理」各项，再收起。 */
function directOnly(el: HTMLElement): string[] {
  fireEvent.click(within(el).getByRole('button', { name: '其他处理' }))
  expect(within(el).queryByRole('textbox')).toBeNull()
  const labels = within(within(el).getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)
  fireEvent.click(within(el).getByRole('button', { name: '取消' }))
  return labels
}

describe('横向冲突卡：按状态排卡面', () => {
  it('能生成、有建议：「按建议处理」（主）加「其他处理」，没有直接处理按钮', () => {
    setup([card({ suggestion: keepA })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(within(el).getByRole('button', { name: '按建议处理' })).toHaveClass('pm-btn--primary')
  })

  it('能生成、没有建议：说明行下面一行「给出建议」（主）「其他处理」', () => {
    setup([card({ noSuggestion: { code: 'not-generated' } })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('还没让模型看过这两条。')).toBeInTheDocument()
    expect(within(el).getByRole('button', { name: '给出建议' })).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理', '给出建议'])
    expect([...el.querySelectorAll('.pm-btn--primary')].map(b => b.textContent)).toEqual(['给出建议'])
  })

  it('不能生成（会话拿不到模型）：有建议时「按建议处理」照常在，「其他处理」只展开直接处理（不含建议本身那项）；同一范围没有记成例外，不给「给出建议」', () => {
    setupModelGone([card({ suggestion: keepA }), { ...card({ noSuggestion: { code: 'not-generated' } }), decisionId: 'd-h2', summary: '另一对' } as PendingItem])
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(itemOf(horizontal.summary))).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突'])
    const other = itemOf('另一对')
    expect(rowLabels(other)).toEqual(['其他处理'])
    expect(directOnly(other)).toEqual(DIRECT)
    expect(within(other).queryByRole('button', { name: '给出建议' })).toBeNull()
    expect(screen.queryByRole('button', { name: '两者融合' })).toBeNull()
  })

  it('不能生成、一条全局一条项目：直接处理多出记成例外，排在最后', () => {
    setupModelGone([card({ right: GLOBAL_B, noSuggestion: { code: 'not-generated' } })])
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理'])
    expect(directOnly(itemOf(horizontal.summary))).toEqual([...DIRECT, '记成例外'])
  })

  it('不能生成（一方含密钥）：写原因，只有直接处理', () => {
    setup([card({ right: { ...B, hasSecret: true }, noSuggestion: { code: 'has-secret' } })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('B 里有密钥，不会发给模型。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('不能生成（卡上没有版本）：不给「给出建议」，只有直接处理', () => {
    setup([card({ left: { ...A, digest: undefined }, noSuggestion: { code: 'not-generated' } })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('成员读不到：没有按钮行，建议块的位置写一句读不到的原因，也没有输入区', () => {
    setup([card({ left: null, isMemberUnlocated: true, suggestion: keepA })], MODEL)
    const el = itemOf(horizontal.summary)
    expectReasonOnly(el, UNREAD_HINT)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('group', { name: '直接处理' })).toBeNull()
  })

  it('「给出建议」发 suggest；生成中只有进度和「停止」，不出第二个入口', async () => {
    let finish!: (r: MemoryCommandResult) => void
    const { commands } = setup([card({ noSuggestion: { code: 'not-generated' } })], { ...MODEL, respond: () => new Promise(r => { finish = r }) })
    fireEvent.click(screen.getByRole('button', { name: '给出建议' }))
    expect(commands()).toEqual([{ cmd: 'suggest', decisionId: 'd-h' }])
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('正在生成建议……')).toBeInTheDocument()
    expect(within(el).getByRole('button', { name: '停止' })).toBeInTheDocument()
    expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
    expect(within(el).queryByRole('button', { name: '其他处理' })).toBeNull()
    await act(async () => { finish({ ok: true, cmd: 'suggest' }) })
  })

  it('后台正在给这一条生成建议：卡上只写正在生成，不给「其他处理」', () => {
    setup([card({ noSuggestion: { code: 'not-generated' }, isGeneratingSuggestion: true })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('正在生成建议……')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual([])
  })

  it('「给出建议」回拿不到模型：同一张卡转成不能生成，写原因、排直接处理', async () => {
    setup([card({ noSuggestion: { code: 'not-generated' } })], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '给出建议' })) })
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('拿不到当前会话的模型。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('交给模型整理回拿不到模型：输入区收起，同一张卡转成不能生成', async () => {
    setup([card({ suggestion: keepA })], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    expect(screen.queryByRole('textbox', { name: '想怎么处理这两条？' })).toBeNull()
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(itemOf(horizontal.summary))).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突'])
  })

  it('输入区的直接处理按卡算：同一范围五项去掉建议本身那项，一条全局一条项目多出记成例外', () => {
    const first = setup([card({ suggestion: keepA })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突'])
    expect(commons()).toEqual(['两者融合', '以一条为准'])
    first.unmount()
    setup([card({ right: GLOBAL_B, suggestion: keepA })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突', '记成例外'])
    expect(commons()).toEqual(['两者融合', '以一条为准'])
  })
})

describe('「重要、等你定」：按状态排卡面', () => {
  it('「全部补上」只算没有建议的横向冲突卡：「重要、等你定」不计数、不发 suggest', async () => {
    const pair = (n: number) => card({ decisionId: `d${n}`, summary: `第 ${n} 对`, noSuggestion: { code: 'not-generated' } })
    const { commands } = setup([pair(1), pair(2), lockedConflict, lockedMissed], MODEL)
    const row = document.querySelector('.pm-suggest-all') as HTMLElement
    expect(within(row).getByText('2 条还没有建议')).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: '全部补上' })) })
    await waitFor(() => { expect(commands()).toEqual([{ cmd: 'suggest', decisionId: 'd1' }, { cmd: 'suggest', decisionId: 'd2' }]) })
  })

  it('能生成、有方案：「按建议处理」（主）加「其他处理」；没有「其他处理」、直接裁决和单独的「忽略这条发现」', () => {
    setup([heldConflict], MODEL)
    const el = itemOf(heldConflict.summary)
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(within(el).getByRole('button', { name: '按建议处理' })).toHaveClass('pm-btn--primary')
    expect(within(el).queryByRole('button', { name: '忽略这条发现' })).toBeNull()
  })

  it('能生成、没有方案（锁定通知、方案展示不了）：只有「其他处理」，不是主按钮', () => {
    const { proposal: _p, ...unshown } = heldConflict
    setup([lockedMissed, { ...unshown, decisionId: 'd-u', summary: '展示不了的一对', verdicts: [...CONFLICT_VERDICTS], hasUnshownProposal: true }], MODEL)
    expect(rowLabels(itemOf(lockedMissed.summary))).toEqual(['其他处理'])
    const u = itemOf('展示不了的一对')
    expect(within(u).getByText('方案无法完整展示，可以重新体检，或直接处理。')).toBeInTheDocument()
    expect(rowLabels(u)).toEqual(['其他处理'])
    expect(document.querySelector('.pm-conflict-actions .pm-btn--primary')).toBeNull()
  })

  it('不能生成（会话拿不到模型）：写原因；「按建议处理」照常在，「其他处理」展开同来源的直接裁决，和服务端给的裁决取交集', () => {
    setupModelGone([heldConflict, { ...heldMissed, summary: '漏记的一对' }, { ...lockedConflict, summary: '跨层没给例外', right: { ...NEW, scope: 'global', workspacePath: undefined }, verdicts: ['keep-left', 'not-conflict', 'dismiss'] }])
    const conflict = itemOf(heldConflict.summary)
    expect(within(conflict).getByText('拿不到当前会话的模型。')).toBeInTheDocument()
    expect(rowLabels(conflict)).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(conflict)).toEqual(DIRECT)
    expect(rowLabels(itemOf('漏记的一对'))).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(itemOf('漏记的一对'))).toEqual(['新的替换旧的', '都保留，不算冲突'])
    expect(rowLabels(itemOf('跨层没给例外'))).toEqual(['其他处理'])
    expect(directOnly(itemOf('跨层没给例外'))).toEqual(['保留 A', '都保留，不算冲突'])
    expect(screen.queryByRole('button', { name: '忽略这条发现' })).toBeNull()
  })

  it('不能生成、一条全局一条项目、服务端给了例外：多出记成例外', () => {
    setupModelGone([{ ...lockedConflict, right: { ...NEW, scope: 'global', workspacePath: undefined } }])
    expect(rowLabels(itemOf(lockedConflict.summary))).toEqual(['其他处理'])
    expect(directOnly(itemOf(lockedConflict.summary))).toEqual([...DIRECT, '记成例外'])
  })

  it('不能生成（一方含密钥）：写原因，排直接裁决', () => {
    setup([{ ...lockedConflict, right: { ...NEW, hasSecret: true } }], MODEL)
    const el = itemOf(lockedConflict.summary)
    expect(within(el).getByText('B 里有密钥，不会发给模型。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('成员读不到：卡底没有按钮，只有右上角的「暂不处理」，点了直接发 dismiss', async () => {
    const { commands } = setup([{ ...heldConflict, left: null, isMemberUnlocated: true, verdicts: ['dismiss'] }], MODEL)
    const el = itemOf(heldConflict.summary)
    expect(rowLabels(el)).toEqual([])
    const cross = within(el).getByRole('button', { name: '暂不处理' })
    expect(cross).toHaveClass('pm-dismiss')
    await act(async () => { fireEvent.click(cross) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-i', verdict: 'dismiss' }])
  })

  it('输入区的直接处理：原是冲突的同横向卡，和服务端给的裁决取交集；原是漏记的变化的只有两个直接裁决；两者融合在常用要求', () => {
    const first = setup([heldConflict], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'])
    expect(commons()).toEqual(['两者融合', '分情形合成一条'])
    first.unmount()
    const second = setup([{ ...heldConflict, verdicts: ['adopt', 'keep-right', 'dismiss'] }], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['保留 B'])
    expect(commons()).toEqual(['两者融合', '分情形合成一条'])
    second.unmount()
    setup([heldMissed], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['新的替换旧的', '都保留，不算冲突'])
    expect(commons()).toEqual(['两者融合', '分情形合成一条'])
  })

  it('常用处理里的直接裁决：保留 A 原位确认后发 resolve，新的替换旧的先选现在的那条', async () => {
    const { commands } = setup([heldConflict], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '新的替换旧的' }))
    const panel = screen.getByRole('group', { name: '哪条是现在的状态？' })
    expect(within(panel).getByRole('radio', { name: 'B · port-8200' })).toBeChecked()
    fireEvent.click(within(panel).getByRole('button', { name: '取消' }))
    fireEvent.click(screen.getByRole('button', { name: '保留 A' }))
    expect(commands()).toEqual([])
    await act(async () => { fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: '保留 A' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-i', verdict: 'keep-left' }])
  })

  it('其他处理走完：两者融合 → 生成 → 应用发带方案的 apply-proposal → 结果卡 → 撤销按条目发 undo', async () => {
    const basis = { conflictFingerprint: 'cf', memories: [{ memoryId: 'old', fingerprint: 'fo', scopeKey: 'w' }, { memoryId: 'new', fingerprint: 'fn', scopeKey: 'w' }] }
    const proposal = {
      action: 'merge', reason: '写清了现在和之前的端口。', basis,
      ops: [{ kind: 'edit', memoryId: 'old', content: '服务监听 8200（原来是 8100）。', name: 'port', summary: OLD.summary, tags: [] }, { kind: 'forget', memoryId: 'new' }],
    } as const
    const respond = (c: MemoryCommand): MemoryCommandResult => (c.cmd === 'draft-proposal'
      ? { ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' }
      : { ok: true, cmd: c.cmd, decisionId: 'd-m', memoryIds: ['old', 'new'], snapshotId: 'snap' }) as MemoryCommandResult
    const { commands } = setup([heldMissed], { ...MODEL, respond })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    expect(commands()[0]).toMatchObject({ cmd: 'draft-proposal', decisionId: 'd-m', bases: [{ updatedAt: 333, digest: 'sha1:old' }, { updatedAt: 444, digest: 'sha1:new' }] })
    expect(screen.getByText('写清了现在和之前的端口。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) })
    expect(commands()[1]).toEqual({ cmd: 'apply-proposal', decisionId: 'd-m', proposal })
    expect(await screen.findByRole('button', { name: '撤销' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-m' })
  })

  it('交给模型整理回拿不到模型：输入区收起，同卡转成不能生成', async () => {
    setup([heldConflict], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    const el = itemOf(heldConflict.summary)
    expect(within(el).getByText('拿不到当前会话的模型。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('应用时条目已不在：回 not-found，丢掉手上的方案，按别处处理过的样子收起', async () => {
    const basis = { conflictFingerprint: 'cf', memories: [] }
    const proposal = { action: 'keep-a', reason: '以旧的为准。', basis, ops: [{ kind: 'keep', memoryId: 'old' }, { kind: 'forget', memoryId: 'new' }] } as const
    const respond = (c: MemoryCommand): MemoryCommandResult => (c.cmd === 'draft-proposal'
      ? { ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' }
      : { ok: false, cmd: c.cmd, code: 'not-found', detail: '待决项不存在' }) as MemoryCommandResult
    setup([heldConflict], { ...MODEL, respond })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '以旧的为准' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) })
    expect(screen.queryByRole('button', { name: '应用' })).toBeNull()
    expect(screen.queryByText('以旧的为准。')).toBeNull()
    expect(document.querySelector('.pm-pending-refused')).not.toBeNull()
  })
})

describe('方案块：建议、理由、依据三行', () => {
  const evidenceToggle = (card: HTMLElement) => within(card).getByRole('button', { name: /引用了 \d+ 句对话/ })

  it('三个带冒号的小标题；依据默认收起，按钮带 aria-expanded，展开后先一句说明再逐句出处和原话', () => {
    setup([heldConflict], MODEL)
    const el = itemOf(heldConflict.summary)
    expect([...el.querySelectorAll('.pm-plan-label')].map(l => l.textContent)).toEqual(['建议：', '理由：', '依据：'])
    expect(within(el).getByText('把「port-8100」并为「port-8200」的历史版本')).toBeInTheDocument()
    expect(within(el).getByText('「port-8100」不再作为独立的当前记忆，可以撤销。')).toBeInTheDocument()
    expect(within(el).getByText('后一条是改端口之后记的')).toBeInTheDocument()
    const toggle = evidenceToggle(el)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle.textContent).toContain('引用了 2 句对话')
    expect(within(el).queryByText('端口改成 8200 了')).toBeNull()
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(within(el).getByText('记忆梦境读了这两条记忆出处前后的对话，下面是它引用的 2 句。')).toBeInTheDocument()
    const quotes = within(el).getByRole('list', { name: '引用的对话' })
    expect(within(quotes).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '10 月 15 日的对话，你说：端口改成 8200 了',
      '同一次对话，工具输出：listening on 8200',
    ])
    expect(within(quotes).getByText('listening on 8200').tagName).toBe('CODE')
    fireEvent.click(toggle)
    expect(within(el).queryByText('端口改成 8200 了')).toBeNull()
  })

  it('出处行：有日期、同一次对话、没有日期；没有会话编号不判成同一次；跨年带年份，当天也写日期不写「刚刚」', () => {
    const excerpts = [
      { speaker: 'user' as const, text: '一', at: new Date(2025, 11, 31, 23, 0).getTime(), sessionIndex: 0 },
      { speaker: 'user' as const, text: '二', sessionIndex: 0 },
      { speaker: 'tool' as const, text: '三', sessionIndex: 1 },
      { speaker: 'user' as const, text: '四', at: NOW - 30_000 },
      { speaker: 'user' as const, text: '五' },
      { speaker: 'user' as const, text: '六', sessionIndex: 2 },
      { speaker: 'user' as const, text: '七', sessionIndex: 2 },
    ]
    setup([{ ...heldConflict, proposal: { ...PLAN, excerpts } }], MODEL)
    const el = itemOf(heldConflict.summary)
    fireEvent.click(evidenceToggle(el))
    expect(within(within(el).getByRole('list', { name: '引用的对话' })).getAllByRole('listitem').map(li => li.textContent)).toEqual([
      '2025 年 12 月 31 日的对话，你说：一',
      '同一次对话，你说：二',
      '对话里，工具输出：三',
      '10 月 17 日的对话，你说：四',
      '对话里，你说：五',
      '对话里，你说：六',
      '同一次对话，你说：七',
    ])
  })

  it('没有摘录：没有依据那一行；纠错方案的改动和旧版说明还在建议下面', () => {
    const correct: NonNullable<Held['proposal']> = {
      change: 'correct', newerId: 'new', reason: '旧的那条记错了端口', excerpts: [], olderBoundNote: '旧的那条没写事实时间，按出处时间算',
      draft: { targetId: 'old', content: '服务监听 8200，经网关转发。', name: 'port' },
    }
    setup([{ ...heldMissed, proposal: correct }], MODEL)
    const el = itemOf(heldMissed.summary)
    expect([...el.querySelectorAll('.pm-plan-label')].map(l => l.textContent)).toEqual(['建议：', '理由：'])
    expect(within(el).getByText('按下面的内容改写「port-8100」：')).toBeInTheDocument()
    expect(within(within(el).getByRole('list', { name: '改动' })).getAllByRole('listitem').map(li => li.textContent)).toEqual(['改名：port', '改内容：服务监听 8200，经网关转发。'])
    expect(within(el).getByText('旧的那条没写事实时间，按出处时间算')).toBeInTheDocument()
  })

  it('摘录按纯文本显示：尖括号、标记字符原样出现', () => {
    setup([{ ...heldConflict, proposal: { ...PLAN, excerpts: [{ speaker: 'user', text: '<script>x</script>', sessionIndex: 0 }] } }], MODEL)
    const el = itemOf(heldConflict.summary)
    fireEvent.click(evidenceToggle(el))
    expect(within(el).getByText('<script>x</script>')).toBeInTheDocument()
    expect(el.querySelector('script')).toBeNull()
  })

  it('横向冲突的建议：只有建议、理由两行', () => {
    setup([card({ suggestion: keepA })], MODEL)
    const el = itemOf(horizontal.summary)
    expect([...el.querySelectorAll('.pm-plan-label')].map(l => l.textContent)).toEqual(['建议：', '理由：'])
    expect(within(el).getByText('保留 A')).toHaveClass('pm-plan-lead')
    expect(within(el).getByText('A 是你明确说过的。')).toBeInTheDocument()
  })

  it('其他处理的方案区：标题行换成建议、理由两行，对照照旧', async () => {
    const basis = { conflictFingerprint: 'cf', memories: [] }
    const proposal = { action: 'keep-both', reason: '你说两条都对。', basis, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'keep', memoryId: 'b' }] } as const
    setup([card({ suggestion: keepA })], { ...MODEL, respond: c => ({ ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' }) as unknown as MemoryCommandResult })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '都留着' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    const area = document.querySelector('.pm-proposal') as HTMLElement
    expect([...area.querySelectorAll('.pm-plan-label')].map(l => l.textContent)).toEqual(['建议：', '理由：'])
    expect(within(area).getByText('都保留，不算冲突')).toHaveClass('pm-plan-lead')
    expect(within(area).getByText('两条都留着，以后体检不再把它们当冲突。')).toBeInTheDocument()
  })
})

// —— 五种卡 × 五种状态，每格断言卡面上有什么、没有什么 ——

type Vertical = Extract<PendingItem, { kind: 'conflict-vertical' }>
const V = memory({ id: 'v', name: 'pkg-manager', content: '用 npm。', digest: 'sha1:v', updatedAt: 555 })
const rewriteV: Suggestion = { id: 'sg_v', action: 'rewrite', reason: '按文件改写。', isSourced: false, ops: [{ kind: 'edit', memoryId: 'v', content: '用 pnpm。', name: V.name, summary: V.summary, tags: [] }] }
const verticalCard = (extra: Partial<Vertical> = {}): PendingItem => ({
  kind: 'conflict-vertical', level: 'your-call', decisionId: 'd-v', firstSeenAt: 2, summary: '包管理器和基线矛盾', memory: V, baselineRef: 'AGENTS.md：用 pnpm', ...extra,
}) as PendingItem
// 项目记忆对指令文件：没有记成例外（只有全局记忆对项目指令文件时才有）
const VDIRECT = ['以文件为准，删除这条', '都保留，不算冲突']
const UNAVAILABLE = '拿不到当前会话的模型。'
const NO_DIGEST = '这条记忆的版本信息还没读到，暂时不能交给模型。'

type Kind = 'horizontal-same' | 'horizontal-cross' | 'held-conflict' | 'held-missed' | 'vertical'
type State = 1 | 2 | 3 | 4 | 5
const KINDS: readonly Kind[] = ['horizontal-same', 'horizontal-cross', 'held-conflict', 'held-missed', 'vertical']
const SUMMARY: Record<Kind, string> = {
  'horizontal-same': horizontal.summary, 'horizontal-cross': horizontal.summary,
  'held-conflict': heldConflict.summary, 'held-missed': heldMissed.summary, 'vertical': '包管理器和基线矛盾',
}

/** 每种卡在各状态下的视图条目：1 成员读不到、2 不能生成（借会话拿不到模型）且有内容、3 能生成有内容、4 能生成没内容、5 从 4 出发其他处理的方案在生成。 */
function itemFor(kind: Kind, state: State): PendingItem {
  const content = state === 2 || state === 3
  switch (kind) {
    case 'horizontal-same':
    case 'horizontal-cross': {
      const right = kind === 'horizontal-cross' ? GLOBAL_B : B
      if (state === 1) return card({ left: null, right, isMemberUnlocated: true })
      return card({ right, ...(content ? { suggestion: keepA } : { noSuggestion: { code: 'not-generated' } }) })
    }
    case 'held-conflict':
    case 'held-missed': {
      const [withPlan, locked] = kind === 'held-conflict' ? [heldConflict, lockedConflict] : [heldMissed, lockedMissed]
      if (state === 1) return { ...withPlan, left: null, isMemberUnlocated: true, verdicts: ['dismiss'] }
      return content ? withPlan : { ...locked, summary: withPlan.summary }
    }
    case 'vertical':
      if (state === 1) return verticalCard({ memory: null })
      return verticalCard(content ? { suggestion: rewriteV } : { noSuggestion: { code: 'not-generated' } })
  }
}

/** 每格卡底按钮行的按钮（按顺序）。 */
const EXPECTED: Record<Kind, Record<State, readonly string[]>> = {
  'horizontal-same': { 1: [], 2: ['其他处理', '按建议处理'], 3: ['其他处理', '按建议处理'], 4: ['其他处理', '给出建议'], 5: [] },
  'horizontal-cross': { 1: [], 2: ['其他处理', '按建议处理'], 3: ['其他处理', '按建议处理'], 4: ['其他处理', '给出建议'], 5: [] },
  'held-conflict': { 1: [], 2: ['其他处理', '按建议处理'], 3: ['其他处理', '按建议处理'], 4: ['其他处理'], 5: [] },
  'held-missed': { 1: [], 2: ['其他处理', '按建议处理'], 3: ['其他处理', '按建议处理'], 4: ['其他处理'], 5: [] },
  'vertical': { 1: [], 2: ['其他处理', '按建议处理'], 3: ['其他处理', '按建议处理'], 4: ['其他处理', '给出建议'], 5: [] },
}
/** 不能生成（状态 2）时「其他处理」展开的直接处理：不再列建议本身那一项（建议是保留 A）。 */
const DIRECT_WHEN_BLOCKED: Record<Kind, readonly string[]> = {
  'horizontal-same': ['保留 B', '新的替换旧的', '都保留，不算冲突'],
  'horizontal-cross': ['保留 B', '新的替换旧的', '都保留，不算冲突', '记成例外'],
  'held-conflict': DIRECT,
  'held-missed': ['新的替换旧的', '都保留，不算冲突'],
  'vertical': VDIRECT,
}
const CELLS = KINDS.flatMap(kind => ([1, 2, 3, 4, 5] as const).map(state => [kind, state] as const))

describe('五种卡 × 五种状态的按钮和说明', () => {
  it.each(CELLS)('%s · 状态 %i', async (kind, state) => {
    let finish!: (r: MemoryCommandResult) => void
    const item = itemFor(kind, state)
    const utils = state === 2
      ? setupModelGone([item])
      : setup([item], { ...MODEL, respond: c => (c.cmd === 'draft-proposal' ? new Promise(r => { finish = r }) : { ok: true, cmd: c.cmd }) })
    if (state === 5) {
      fireEvent.click(within(itemOf(SUMMARY[kind])).getByRole('button', { name: '其他处理' }))
      fireEvent.change(within(itemOf(SUMMARY[kind])).getByRole('textbox'), { target: { value: '按我说的处理' } })
      fireEvent.click(within(itemOf(SUMMARY[kind])).getByRole('button', { name: '交给模型整理' }))
    }
    const el = itemOf(SUMMARY[kind])
    const expected = EXPECTED[kind][state]
    expect(rowLabels(el)).toEqual(expected)
    // 主按钮排在最右：有可采纳的内容时是「按建议处理」，冲突卡没有内容但能生成时是「给出建议」；成员读不到时一律不能点
    const primary = [...el.querySelectorAll('.pm-unified-actions > .pm-btn--primary')].map(b => b.textContent)
    expect(primary).toEqual(state === 2 || state === 3 || (state === 4 && expected.at(-1) === '给出建议') ? [expected.at(-1)] : [])
    if (state === 1 && kind !== 'held-conflict' && kind !== 'held-missed') expectReasonOnly(el, kind === 'vertical' ? GONE_HINT : UNREAD_HINT)
    // 「重要、等你定」成员读不到时卡底没有按钮，右上角的「暂不处理」照旧能点
    if (state === 1 && (kind === 'held-conflict' || kind === 'held-missed')) expect(within(el).getByRole('button', { name: '暂不处理' })).not.toHaveAttribute('aria-disabled')
    // 不能生成时一律写原因；其余状态不写拿不到模型
    if (state === 2) expect(within(el).getByText(UNAVAILABLE)).toBeInTheDocument()
    else expect(within(el).queryByText(UNAVAILABLE)).toBeNull()
    // 卡底一律没有直接处理；不能生成时没有「给出建议」「两者融合」，「其他处理」展开只有直接处理、没有输入框
    for (const label of [...DIRECT, '记成例外', ...VDIRECT]) expect(rowLabels(el)).not.toContain(label)
    if (state === 1 || state === 2) {
      expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
      expect(within(el).queryByRole('button', { name: '两者融合' })).toBeNull()
    }
    if (state === 2) expect(directOnly(el)).toEqual(DIRECT_WHEN_BLOCKED[kind])
    // 生成中：只有进度和「停止」，不出第二个入口，命令只有这一次 draft-proposal
    if (state === 5) {
      expect(within(el).getByText('正在生成处理方案……')).toBeInTheDocument()
      expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
      expect(within(el).queryByRole('button', { name: '其他处理' })).toBeNull()
      expect(utils.commands().map(c => c.cmd)).toEqual(['draft-proposal'])
      await act(async () => { finish({ ok: false, cmd: 'draft-proposal', code: 'failed', detail: 'x' }) })
    }
  })
})

describe('没有建议时的排法', () => {
  it.each([['横向', card({ noSuggestion: { code: 'not-generated' } }), horizontal.summary, '还没让模型看过这两条。'], ['垂直', verticalCard({ noSuggestion: { code: 'not-generated' } }), '包管理器和基线矛盾', '还没让模型看过这条记忆和指令文件。']] as const)(
    '%s：说明是一行文字，不在建议块里；下面一行「给出建议」（主）「其他处理」（次）并排', (_label, item, summary, reason) => {
      setup([item], MODEL)
      const el = itemOf(summary)
      const line = within(el).getByText(reason).closest('p') as HTMLElement
      expect(line.closest('.pm-suggestion')).toBeNull()
      expect(within(line).queryByRole('button')).toBeNull()
      const give = within(el).getByRole('button', { name: '给出建议' })
      expect(give.parentElement).toBe(within(el).getByRole('button', { name: '其他处理' }).parentElement)
      expect(give.parentElement).toHaveClass('pm-unified-actions')
      expect(give).toHaveClass('pm-btn--primary')
      expect(within(el).getByRole('button', { name: '其他处理' })).not.toHaveClass('pm-btn--primary')
    })

  it('「给出建议」发 suggest；垂直同样', async () => {
    const { commands } = setup([verticalCard({ noSuggestion: { code: 'not-generated' } })], { ...MODEL, respond: () => new Promise(() => {}) })
    fireEvent.click(screen.getByRole('button', { name: '给出建议' }))
    expect(commands()).toEqual([{ cmd: 'suggest', decisionId: 'd-v' }])
    expect(rowLabels(itemOf('包管理器和基线矛盾'))).toEqual([])
  })
})

describe('生成互斥', () => {
  it('没有建议的卡：其他处理的方案在生成时点不到「给出建议」，命令只有 draft-proposal；停下后按钮行回来', async () => {
    const { commands } = setup([card({ noSuggestion: { code: 'not-generated' } })], { ...MODEL, respond: () => new Promise(() => {}) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    fireEvent.click(screen.getByRole('button', { name: '交给模型整理' }))
    expect(screen.queryByRole('button', { name: '给出建议' })).toBeNull()
    expect(commands().map(c => c.cmd)).toEqual(['draft-proposal'])
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '给出建议'])
  })
})

describe('不能生成的原因', () => {
  it.each([
    ['横向、有建议', card({ left: { ...A, digest: undefined }, suggestion: keepA }), horizontal.summary, ['其他处理', '按建议处理'], ['保留 B', '新的替换旧的', '都保留，不算冲突']],
    ['横向、没有建议', card({ left: { ...A, digest: undefined }, noSuggestion: { code: 'not-generated' } }), horizontal.summary, ['其他处理'], DIRECT],
    ['重要、等你定', { ...heldConflict, left: { ...OLD, digest: undefined } }, heldConflict.summary, ['其他处理', '按建议处理'], DIRECT],
    ['垂直', verticalCard({ memory: { ...V, digest: undefined }, noSuggestion: { code: 'not-generated' } }), '包管理器和基线矛盾', ['其他处理'], VDIRECT],
  ] as const)('卡上没有版本（%s）：写一句原因，「其他处理」只展开直接处理', (_label, item, summary, row, direct) => {
    setup([item as PendingItem], MODEL)
    const el = itemOf(summary)
    expect(within(el).getByText(NO_DIGEST)).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(row)
    expect(directOnly(el)).toEqual(direct)
  })

  it('垂直、指令文件读不到：写原因，不给「给出建议」，「其他处理」只展开直接处理', () => {
    setup([verticalCard({ noSuggestion: { code: 'no-baseline' } })], MODEL)
    const el = itemOf('包管理器和基线矛盾')
    expect(within(el).getByText('这条记忆对应的指令文件读不到，或在体检后改过。重新体检后再试。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(VDIRECT)
  })

  it('垂直、含密钥：写原因，「其他处理」只展开直接处理', () => {
    setup([verticalCard({ memory: { ...V, hasSecret: true }, noSuggestion: { code: 'has-secret' } })], MODEL)
    const el = itemOf('包管理器和基线矛盾')
    expect(within(el).getByText('这条记忆里有密钥，不会发给模型。')).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(VDIRECT)
  })

  it('横向已有建议、模型不可用：建议块照常，另写拿不到模型', () => {
    setupModelGone([card({ suggestion: keepA })])
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('A 是你明确说过的。')).toBeInTheDocument()
    expect(within(el).getByText(UNAVAILABLE)).toBeInTheDocument()
  })
})

describe('垂直冲突卡并入统一排法', () => {
  it('直接处理（项目记忆）：以文件为准删除这条、都保留不算冲突，顺序不变，改写这条记忆在常用要求，建议是改写时不再列改写；删除先原位确认再发 resolve', async () => {
    const first = setup([verticalCard({ noSuggestion: { code: 'not-generated' } })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['以文件为准，删除这条', '都保留，不算冲突'])
    expect(commons()).toEqual(['改写这条记忆', '限定适用范围'])
    first.unmount()
    const { commands } = setup([verticalCard({ suggestion: rewriteV })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    expect(intents()).toEqual(['以文件为准，删除这条', '都保留，不算冲突'])
    expect(commons()).toEqual(['限定适用范围'])
    fireEvent.click(screen.getByRole('button', { name: '以文件为准，删除这条' }))
    expect(commands()).toEqual([])
    await act(async () => { fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: '删除这条' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-v', verdict: 'keep-right' }])
  })

  it('交给模型整理回拿不到模型：输入区收起，同卡转成不能生成，写原因、排直接处理', async () => {
    setup([verticalCard({ suggestion: rewriteV })], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这条？' }), { target: { value: '改写' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    const el = itemOf('包管理器和基线矛盾')
    expect(screen.queryByRole('textbox', { name: '想怎么处理这条？' })).toBeNull()
    expect(within(el).getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(el)).toEqual(VDIRECT)
  })
})

describe('依据折叠：键盘可展开', () => {
  // jsdom 不模拟原生按钮的键盘激活：这里固定它是能拿到焦点的原生按钮（Enter、空格由浏览器转成点击），
  // 真实按键在私有界面用例里按（37-unified-conflict-cards）。
  it('折叠行是原生 button（type=button）、能拿到焦点、不是禁用的', () => {
    setup([heldConflict], MODEL)
    const toggle = within(itemOf(heldConflict.summary)).getByRole('button', { name: /引用了 \d+ 句对话/ })
    expect(toggle.tagName).toBe('BUTTON')
    expect(toggle).toHaveAttribute('type', 'button')
    expect(toggle).not.toBeDisabled()
    toggle.focus()
    expect(document.activeElement).toBe(toggle)
  })
})

describe('出处上限的说明', () => {
  it('视图给时刻：按本机日历日期写成一句，中文和数字之间有空格，句末有句号；跨年带年份', () => {
    const first = setup([{ ...heldConflict, proposal: { ...PLAN, olderBoundAt: new Date(2026, 1, 18, 9, 0).getTime() } }], MODEL)
    expect(within(itemOf(heldConflict.summary)).getByText('旧的那条没填事实时间，出处显示它最晚 2 月 18 日已经说过。')).toBeInTheDocument()
    first.unmount()
    setup([{ ...heldMissed, proposal: { ...PLAN, olderBoundAt: new Date(2025, 2, 1, 9, 0).getTime() } }], MODEL)
    expect(within(itemOf(heldMissed.summary)).getByText('旧的那条没填事实时间，出处显示它最晚 2025 年 3 月 1 日已经说过。')).toBeInTheDocument()
  })

  it('旧条目存成整句的说明照原样显示', () => {
    setup([{ ...heldConflict, proposal: { ...PLAN, olderBoundNote: '没填事实时间，出处显示最晚2025-03-01已经说过' } }], MODEL)
    expect(within(itemOf(heldConflict.summary)).getByText('没填事实时间，出处显示最晚2025-03-01已经说过')).toBeInTheDocument()
  })
})

describe('常用处理在裁决命令在途时不可用', () => {
  it.each([
    ['横向', () => card({ suggestion: keepA }), horizontal.summary, '保留 B', '保留 B', '都保留，不算冲突'],
    ['垂直', () => verticalCard({ suggestion: rewriteV }), '包管理器和基线矛盾', '都保留，不算冲突', '都保留，不算冲突', '以文件为准，删除这条'],
  ] as const)('%s：确认后命令在途，常用处理都标不可用，再点别的不出确认、不发第二条', (_label, make, summary, pick, confirm, other) => {
    const { commands } = setup([make()], { ...MODEL, respond: () => new Promise(() => {}) })
    const el = itemOf(summary)
    fireEvent.click(within(el).getByRole('button', { name: '其他处理' }))
    const group = within(el).getByRole('group', { name: '直接处理' })
    fireEvent.click(within(group).getByRole('button', { name: pick }))
    fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: confirm }))
    expect(commands().filter(c => c.cmd === 'resolve')).toHaveLength(1)
    for (const b of within(group).getAllByRole('button')) expect(b).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(within(group).getByRole('button', { name: other }))
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(commands().filter(c => c.cmd === 'resolve')).toHaveLength(1)
  })
})

describe('改名和新句子：按 locale 键断言中英新值', () => {
  it.each([
    ['pending.conflict.notConflict', '都保留，不算冲突', 'Keep both, not a conflict'],
    ['pending.suggestion.action.keepBoth', '都保留，不算冲突', 'Keep both, not a conflict'],
    ['chat.command.resolve.notConflict', '两条都保留，不算冲突', 'Keep both, not a conflict'],
    ['pending.conflict.asVersions', '新的替换旧的', 'Replace old with new'],
    ['chat.command.resolve.versions', '用新的替换旧的', 'Replace old with new'],
    ['pending.result.asVersions', '已用新的替换旧的', 'Replaced old with new'],
    ['pending.suggestion.generate', '给出建议', 'Suggest'],
    ['pending.suggestion.noDigest', '这条记忆的版本信息还没读到，暂时不能交给模型。', 'The version details of this memory have not been read yet, so it cannot go to the model for now.'],
    ['pending.held.olderBound', '旧的那条没填事实时间，出处显示它最晚 {date}已经说过。', 'The older memory has no fact time. Its source shows it was said by {date} at the latest.'],
  ] as const)('%s', (key, zhText, enText) => {
    expect(zh[key]).toBe(zhText)
    expect(en[key]).toBe(enText)
  })
})

// —— 边界情形 ——

function setupEn(items: PendingItem[], init: FakeGatewayInit = {}) {
  const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(...items), health: scannedHealth(NOW) }, ...init })
  render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
  return gateway
}
const notGenerated = () => card({ noSuggestion: { code: 'not-generated' } })
const TEXTBOX = { name: '想怎么处理这两条？' }

describe('生成建议的状态不卡住', () => {
  it('建议在命令返回前由视图先到：「正在生成」复位，按钮行照有建议的样子出现；命令之后回来也不变', async () => {
    let finish!: (r: MemoryCommandResult) => void
    const { gateway } = setup([notGenerated()], { ...MODEL, respond: () => new Promise(r => { finish = r }) })
    fireEvent.click(screen.getByRole('button', { name: '给出建议' }))
    act(() => { gateway.setView('pending', view(card({ suggestion: keepA }))) })
    expect(within(itemOf(horizontal.summary)).queryByText('正在生成建议……')).toBeNull()
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
    await act(async () => { finish({ ok: true, cmd: 'suggest' }) })
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
  })

  it('生成中成员变成读不到（建议块卸载）：生成中复位，卡面照成员读不到的样子只写原因', () => {
    const { gateway } = setup([notGenerated()], { ...MODEL, respond: () => new Promise(() => {}) })
    fireEvent.click(screen.getByRole('button', { name: '给出建议' }))
    act(() => { gateway.setView('pending', view(card({ left: null, isMemberUnlocated: true, noSuggestion: { code: 'not-generated' } }))) })
    expectReasonOnly(itemOf(horizontal.summary), UNREAD_HINT)
  })
})

describe('输入区开着时进入生成中', () => {
  const second = card({ decisionId: 'd-h2', summary: '另一对互相矛盾的记忆', left: OLD, right: NEW, noSuggestion: { code: 'not-generated' } })
  const openAndType = (el: HTMLElement) => {
    fireEvent.click(within(el).getByRole('button', { name: '其他处理' }))
    fireEvent.change(within(el).getByRole('textbox', TEXTBOX), { target: { value: '以 A 为准' } })
  }

  it('点「给出建议」：输入区开着时卡上没有这个入口，生成中也点不到「其他处理」', () => {
    const { commands } = setup([notGenerated()], { ...MODEL, respond: () => new Promise(() => {}) })
    const el = itemOf(horizontal.summary)
    openAndType(el)
    expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
    fireEvent.click(within(el).getByRole('button', { name: '取消' }))
    fireEvent.click(within(el).getByRole('button', { name: '给出建议' }))
    expect(within(el).queryByRole('button', { name: '其他处理' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'suggest', decisionId: 'd-h' }])
  })

  it('「全部补上」轮到这张：输入区收起，不能生成方案、不能直接处理；轮过之后写了一半的要求还在', async () => {
    const finishes: Array<(r: MemoryCommandResult) => void> = []
    const { commands } = setup([notGenerated(), second], { ...MODEL, respond: () => new Promise(r => { finishes.push(r) }) })
    const el = itemOf(horizontal.summary)
    openAndType(el)
    fireEvent.click(screen.getByRole('button', { name: '全部补上' }))
    expect(within(el).getByText('正在生成建议……')).toBeInTheDocument()
    expect(within(el).queryByRole('textbox')).toBeNull()
    expect(within(el).queryByRole('button', { name: '交给模型整理' })).toBeNull()
    expect(within(el).queryByRole('button', { name: '保留 A' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'suggest', decisionId: 'd-h' }])
    await act(async () => { finishes[0]!({ ok: true, cmd: 'suggest' }) })
    expect(commands().map(c => c.cmd)).toEqual(['suggest', 'suggest'])
    expect(within(el).getByRole('textbox', TEXTBOX)).toHaveValue('以 A 为准')
  })

  it('后台开始给这张生成：输入区收起；生成结束后写了一半的要求还在', () => {
    const { gateway, commands } = setup([notGenerated()], MODEL)
    const el = itemOf(horizontal.summary)
    openAndType(el)
    act(() => { gateway.setView('pending', view(card({ noSuggestion: { code: 'not-generated' }, isGeneratingSuggestion: true }))) })
    expect(within(el).getByText('正在生成建议……')).toBeInTheDocument()
    expect(within(el).queryByRole('textbox')).toBeNull()
    expect(within(el).queryByRole('button', { name: '两者融合' })).toBeNull()
    act(() => { gateway.setView('pending', view(card({ noSuggestion: { code: 'failed' } }))) })
    expect(within(el).getByRole('textbox', TEXTBOX)).toHaveValue('以 A 为准')
    expect(commands()).toEqual([])
  })
})

describe('英文：单数和两边都含密钥', () => {
  it.each([
    [1, 'Quotes 1 line from conversations', 'Brewing Dreams read the conversations around where these two memories came from. Here is the line it quoted.'],
    [2, 'Quotes 2 lines from conversations', 'Brewing Dreams read the conversations around where these two memories came from. Here are the 2 lines it quoted.'],
  ] as const)('引用 %i 句：折叠行和展开后的说明', (n, count, intro) => {
    setupEn([{ ...heldConflict, proposal: { ...PLAN, excerpts: PLAN.excerpts.slice(0, n) } }], MODEL)
    const toggle = screen.getByRole('button', { name: count })
    fireEvent.click(toggle)
    expect(screen.getByText(intro)).toBeInTheDocument()
  })

  it('两边都含密钥（横向、重要等你定）：写 A and B contain…，不出现顿号', () => {
    setupEn([
      card({ left: { ...A, hasSecret: true }, right: { ...B, hasSecret: true }, noSuggestion: { code: 'has-secret' } }),
      { ...heldConflict, left: { ...OLD, hasSecret: true }, right: { ...NEW, hasSecret: true } },
    ], MODEL)
    expect(screen.getAllByText('A and B contain secrets, so they are not sent to the model.')).toHaveLength(2)
    expect(screen.queryByText(/A、B/)).toBeNull()
  })
})

describe('「判断不了」又拿不到模型', () => {
  it('横向：照写判断不了的理由，另写拿不到模型，「其他处理」只展开直接处理', () => {
    setupModelGone([card({ noSuggestion: { code: 'undecided', reason: '两条都没写日期。' } })])
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('两条都没写日期。')).toBeInTheDocument()
    expect(within(el).getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })
})

describe('条目已在别处处理时关掉输入区', () => {
  it('横向：生成方案回 not-found，输入区关掉', async () => {
    setup([card({ suggestion: keepA })], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'not-found', detail: '待决项不存在' }) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    expect(screen.queryByRole('textbox', TEXTBOX)).toBeNull()
    expect(screen.queryByRole('button', { name: '交给模型整理' })).toBeNull()
  })

  it('垂直：应用方案回 not-found，输入区和方案都关掉', async () => {
    const basis = { conflictFingerprint: 'cf', memories: [{ memoryId: 'v', fingerprint: 'fv', scopeKey: '/w/app' }], baseline: { workspace: '/w/app', fingerprint: 'bf' } }
    const proposal = { action: 'rewrite', reason: '照你说的改成 pnpm。', basis, ops: [{ kind: 'edit', memoryId: 'v', content: '用 pnpm。', name: V.name, summary: V.summary, tags: [] }] } as const
    const respond = (c: MemoryCommand): MemoryCommandResult => (c.cmd === 'draft-proposal'
      ? { ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' }
      : { ok: false, cmd: c.cmd, code: 'not-found', detail: '待决项不存在' }) as MemoryCommandResult
    setup([verticalCard({ suggestion: rewriteV })], { ...MODEL, respond })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这条？' }), { target: { value: '改成 pnpm' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '应用' })) })
    expect(screen.queryByRole('button', { name: '应用' })).toBeNull()
    expect(screen.queryByText('照你说的改成 pnpm。')).toBeNull()
  })
})

describe('「重要、等你定」视图刷新不整块重挂', () => {
  const replanned = { ...heldConflict, proposal: { ...PLAN, reason: '换了一份理由' } }

  it('拿不到模型的记忆在换了方案后还在', async () => {
    const { gateway } = setup([heldConflict], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '两者融合' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    act(() => { gateway.setView('pending', view(replanned)) })
    const el = itemOf(heldConflict.summary)
    expect(within(el).getByText('换了一份理由')).toBeInTheDocument()
    expect(within(el).getByText(UNAVAILABLE)).toBeInTheDocument()
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(directOnly(el)).toEqual(DIRECT)
  })

  it('写了一半的要求在换了方案、裁决清单变了之后还在', () => {
    const { gateway } = setup([heldConflict], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', TEXTBOX), { target: { value: '以旧的为准' } })
    act(() => { gateway.setView('pending', view({ ...replanned, verdicts: ['adopt', 'keep-left', 'keep-right', 'dismiss', 'not-conflict', 'as-versions'] })) })
    expect(screen.getByRole('textbox', TEXTBOX)).toHaveValue('以旧的为准')
  })

  it('已生成的方案在换了方案后还在，照常能应用', async () => {
    const basis = { conflictFingerprint: 'cf', memories: [] }
    const proposal = { action: 'keep-a', reason: '以旧的为准。', basis, ops: [{ kind: 'keep', memoryId: 'old' }, { kind: 'forget', memoryId: 'new' }] } as const
    const { gateway, commands } = setup([heldConflict], { ...MODEL, respond: c => (c.cmd === 'draft-proposal' ? { ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' } as unknown as MemoryCommandResult : new Promise<MemoryCommandResult>(() => {})) })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', TEXTBOX), { target: { value: '以旧的为准' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    act(() => { gateway.setView('pending', view(replanned)) })
    expect(screen.getByText('以旧的为准。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '应用' }))
    expect(commands().at(-1)).toEqual({ cmd: 'apply-proposal', decisionId: 'd-i', proposal })
  })
})

describe('能否交给模型由能变不能时关掉输入区', () => {
  it('输入区开着时成员读不到、再读到：输入区不自己弹开', () => {
    const { gateway } = setup([card({ suggestion: keepA })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    act(() => { gateway.setView('pending', view(card({ left: null, isMemberUnlocated: true, suggestion: keepA }))) })
    act(() => { gateway.setView('pending', view(card({ suggestion: keepA }))) })
    expect(screen.queryByRole('textbox', TEXTBOX)).toBeNull()
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
  })

  it('让出的位置不挡别的卡：另一张卡点「其他处理」直接打开，不问要不要放弃', () => {
    const other = card({ decisionId: 'd-h2', summary: '另一对互相矛盾的记忆', left: OLD, right: NEW, suggestion: { ...keepA, id: 'sg_2', ops: [{ kind: 'keep', memoryId: 'old' }, { kind: 'forget', memoryId: 'new' }] } })
    const { gateway } = setup([card({ suggestion: keepA }), other], MODEL)
    fireEvent.click(within(itemOf(horizontal.summary)).getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox', TEXTBOX), { target: { value: '写了一半' } })
    act(() => { gateway.setView('pending', view(card({ left: null, isMemberUnlocated: true, suggestion: keepA }), other)) })
    fireEvent.click(within(itemOf('另一对互相矛盾的记忆')).getByRole('button', { name: '其他处理' }))
    expect(within(itemOf('另一对互相矛盾的记忆')).getByRole('textbox', TEXTBOX)).toBeInTheDocument()
    expect(screen.queryByText('放弃刚写的内容？')).toBeNull()
  })
})

describe('建议失效提示', () => {
  const stale = (c: MemoryCommand) => ({ ok: false, cmd: c.cmd, code: 'stale', detail: '建议已失效', memoryIds: ['a', 'b'] }) as MemoryCommandResult

  it('能交给模型：写可以重新给出建议，或在「其他处理」里直接选处理方式', async () => {
    setup([card({ suggestion: keepA })], { ...MODEL, respond: stale })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(screen.getByText('这两条刚被改过，建议已失效。可以重新给出建议，或在「其他处理」里直接选处理方式。')).toBeInTheDocument()
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '给出建议'])
  })

  it('垂直能交给模型：同样的说法', async () => {
    setup([verticalCard({ suggestion: { ...rewriteV, action: 'keep-both', ops: [{ kind: 'keep', memoryId: 'v' }] } })], { ...MODEL, respond: stale })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(screen.getByText('这条记忆或指令文件刚被改过，建议已失效。可以重新给出建议，或在「其他处理」里直接选处理方式。')).toBeInTheDocument()
  })

  it('不能交给模型：建议失效的说明指到「其他处理」，不提重新给出建议', async () => {
    setup([card({ left: { ...A, digest: undefined }, suggestion: keepA })], { ...MODEL, respond: stale })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(screen.getByText('这两条刚被改过，建议已失效。下次体检会重新给建议，现在可以在「其他处理」里直接选处理方式。')).toBeInTheDocument()
  })
})

describe('依据折叠行', () => {
  it('箭头是宿主图标；aria-controls 指向展开后的出处', () => {
    setup([heldConflict], MODEL)
    const el = itemOf(heldConflict.summary)
    const toggle = within(el).getByRole('button', { name: '引用了 2 句对话' })
    expect(toggle.querySelector('svg')).not.toBeNull()
    expect(toggle.textContent).toBe('引用了 2 句对话')
    fireEvent.click(toggle)
    const id = toggle.getAttribute('aria-controls')
    expect(id).toBeTruthy()
    expect(document.getElementById(id!)).toContainElement(within(el).getByText('端口改成 8200 了'))
  })

  it('建议下面没有内容（两条都读不到、没有旧版说明）：不画空的 .pm-plan-after', () => {
    setup([{ ...heldConflict, left: null, right: null, isMemberUnlocated: true, verdicts: ['dismiss'] }], MODEL)
    const el = itemOf(heldConflict.summary)
    expect(within(el).getByText('建议：')).toBeInTheDocument()
    expect(el.querySelector('.pm-plan-after')).toBeNull()
  })
})

describe('方案块里的对照占整块宽度', () => {
  const secOf = (el: Element, label: string) => [...el.querySelectorAll('.pm-plan-sec')].find(s => s.querySelector('.pm-plan-label')?.textContent === label)!
  /** 对照、正文框不在小标题那一格里，排在「理由：」之后，和小标题行同属一个方案块。 */
  const expectFullWidth = (plan: Element, target: Element) => {
    expect(target.closest('.pm-plan-sec')).toBeNull()
    expect(target.closest('.pm-plan')).toBe(plan)
    expect(secOf(plan, '理由：').compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  }
  const mergeA: Suggestion = { id: 'sg_m', action: 'merge', reason: '两条说的是同一件事。', isSourced: false, ops: [{ kind: 'edit', memoryId: 'a', content: '测试用真实 Postgres，mock 只用在单测。', name: A.name, summary: A.summary, tags: [] }, { kind: 'forget', memoryId: 'b' }] }

  it.each([
    ['横向融合建议', () => card({ suggestion: mergeA }), horizontal.summary],
    ['垂直改写建议', () => verticalCard({ suggestion: rewriteV }), '包管理器和基线矛盾'],
  ] as const)('%s：稿和展开的对照在理由之后', (_label, make, summary) => {
    setup([make()], MODEL)
    const el = itemOf(summary)
    const plan = el.querySelector('.pm-suggestion.pm-plan')!
    expectFullWidth(plan, el.querySelector('.pm-model-text')!)
    fireEvent.click(within(el).getByRole('button', { name: /看和原文的对照/ }))
    expectFullWidth(plan, el.querySelector('.pm-model-compare')!)
  })

  const basis = { conflictFingerprint: 'cf', memories: [] }
  it.each([
    ['横向融合', () => card({ suggestion: keepA }), { action: 'merge', reason: '合成一条。', basis, ops: [{ kind: 'edit', memoryId: 'a', content: '合成后的。', name: A.name, summary: A.summary, tags: [] }, { kind: 'forget', memoryId: 'b' }] }, '.pm-model-compare'],
    ['横向保留一方', () => card({ suggestion: keepA }), { action: 'keep-a', reason: '留 A。', basis, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'forget', memoryId: 'b' }] }, '.pm-model-body'],
    ['重要、等你定融合', () => heldConflict, { action: 'merge', reason: '合成一条。', basis, ops: [{ kind: 'edit', memoryId: 'old', content: '合成后的。', name: OLD.name, summary: OLD.summary, tags: [] }, { kind: 'forget', memoryId: 'new' }] }, '.pm-model-compare'],
    ['垂直改写', () => verticalCard({ suggestion: rewriteV }), { action: 'rewrite', reason: '改写。', basis, ops: [{ kind: 'edit', memoryId: 'v', content: '用 pnpm。', name: V.name, summary: V.summary, tags: [] }] }, '.pm-model-compare'],
  ] as const)('其他处理的方案（%s）：对照、正文框在理由之后', async (_label, make, proposal, selector) => {
    setup([make() as PendingItem], { ...MODEL, respond: c => ({ ok: true, cmd: c.cmd, proposal, model: 'deepseek-v4-flash' }) as unknown as MemoryCommandResult })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '照我说的' } })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '交给模型整理' })) })
    const area = document.querySelector('.pm-proposal')!
    expectFullWidth(area.querySelector('.pm-plan')!, area.querySelector(selector)!)
  })
})

describe('日历日期按本机时区', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('本机和 UTC 不在同一天：出处上限和出处行都按本机那天写', () => {
    vi.stubEnv('TZ', 'Asia/Singapore')
    // 新加坡 2 月 18 日早上 4 点，UTC 还是 2 月 17 日
    const at = Date.UTC(2026, 1, 17, 20, 0)
    setup([{ ...heldConflict, proposal: { ...PLAN, olderBoundAt: at, excerpts: [{ speaker: 'user', text: '端口改成 8200 了', at, sessionIndex: 0 }] } }], MODEL)
    const el = itemOf(heldConflict.summary)
    expect(within(el).getByText('旧的那条没填事实时间，出处显示它最晚 2 月 18 日已经说过。')).toBeInTheDocument()
    fireEvent.click(within(el).getByRole('button', { name: '引用了 1 句对话' }))
    expect(within(within(el).getByRole('list', { name: '引用的对话' })).getByRole('listitem').textContent).toBe('2 月 18 日的对话，你说：端口改成 8200 了')
  })
})

describe('生成建议期间整张卡不发命令', () => {
  const generating = (item: PendingItem) => ({ ...item, isGeneratingSuggestion: true }) as PendingItem
  const VSUMMARY = '包管理器和基线矛盾'

  it('横向：其他处理 → 保留 A → 后台开始生成：原位确认收起，生成结束后不自己回来，不发 resolve', () => {
    const { gateway, commands } = setup([notGenerated()], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '保留 A' }))
    expect(document.querySelector('.pm-soft-confirm')).not.toBeNull()
    act(() => { gateway.setView('pending', view(generating(notGenerated()))) })
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    act(() => { gateway.setView('pending', view(card({ noSuggestion: { code: 'failed' } }))) })
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(commands()).toEqual([])
  })

  it('横向：其他处理 → 新的替换旧的 → 后台开始生成：选版本收起，不发 resolve', () => {
    const { gateway, commands } = setup([notGenerated()], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '新的替换旧的' }))
    expect(screen.getByRole('group', { name: '哪条是现在的状态？' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(generating(notGenerated()))) })
    expect(screen.queryByRole('group', { name: '哪条是现在的状态？' })).toBeNull()
    expect(within(itemOf(horizontal.summary)).queryByRole('button', { name: '新的替换旧的' })).toBeNull()
    expect(commands()).toEqual([])
  })

  it('垂直：其他处理 → 以文件为准，删除这条 → 后台开始生成：原位确认收起，不发 resolve', () => {
    const { gateway, commands } = setup([verticalCard({ noSuggestion: { code: 'not-generated' } })], MODEL)
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '以文件为准，删除这条' }))
    expect(document.querySelector('.pm-soft-confirm')).not.toBeNull()
    act(() => { gateway.setView('pending', view(generating(verticalCard({ noSuggestion: { code: 'not-generated' } })))) })
    expect(within(itemOf(VSUMMARY)).getByText('正在生成建议……')).toBeInTheDocument()
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(commands()).toEqual([])
  })

  it('裁决收到跨项目确认 → 后台开始生成：「继续处理」收起，不再发第二条 resolve', async () => {
    const respond = (c: MemoryCommand) => ({ ok: false, cmd: c.cmd, code: 'cross-workspace', rejected: [{ id: 'a', workspacePath: '/w/blog' }] }) as MemoryCommandResult
    const { gateway, commands } = setup([notGenerated()], { ...MODEL, respond })
    fireEvent.click(screen.getByRole('button', { name: '其他处理' }))
    fireEvent.click(screen.getByRole('button', { name: '保留 A' }))
    await act(async () => { fireEvent.click(within(document.querySelector('.pm-soft-confirm') as HTMLElement).getByRole('button', { name: '保留 A' })) })
    expect(screen.getByRole('button', { name: '继续处理' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(generating(notGenerated()))) })
    expect(screen.queryByRole('button', { name: '继续处理' })).toBeNull()
    act(() => { gateway.setView('pending', view(card({ noSuggestion: { code: 'failed' } }))) })
    expect(screen.queryByRole('button', { name: '继续处理' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'keep-left' }])
  })

  it.each([
    ['横向', () => generating(notGenerated()), horizontal.summary],
    ['垂直', () => generating(verticalCard({ noSuggestion: { code: 'not-generated' } })), VSUMMARY],
  ] as const)('%s：后台生成中，右上角的叉不可点，点了不发命令', async (_label, item, summary) => {
    const { commands } = setup([item()], MODEL)
    const cross = itemOf(summary).querySelector('.pm-conflict-aside .pm-dismiss') as HTMLElement
    expect(cross).toHaveAttribute('aria-disabled', 'true')
    await act(async () => { fireEvent.click(cross) })
    expect(commands()).toEqual([])
  })

  it('采纳收到 stale → 后台开始生成：只写正在生成，没有「给出建议」，不多发 suggest', async () => {
    const respond = (c: MemoryCommand) => ({ ok: false, cmd: c.cmd, code: 'stale', detail: '建议已失效', memoryIds: ['a', 'b'] }) as MemoryCommandResult
    const { gateway, commands } = setup([card({ suggestion: keepA })], { ...MODEL, respond })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(screen.getByRole('button', { name: '给出建议' })).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(card({ suggestion: keepA, isGeneratingSuggestion: true }))) })
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('正在生成建议……')).toBeInTheDocument()
    expect(within(el).queryByRole('button', { name: '给出建议' })).toBeNull()
    expect(commands().map(c => c.cmd)).toEqual(['apply-proposal'])
  })
})

describe('「其他处理」展开区按 Esc 收起', () => {
  const pair: PendingItem = { kind: 'advice', level: 'advice', type: 'redundancy', memories: [memory({ id: 'r1', name: 'pg-real', digest: 'sha1:r1' }), memory({ id: 'r2', name: 'pg-mock', digest: 'sha1:r2' })] }
  const keepAProposal: RequestedProposal = { action: 'keep-a', reason: '你要以 A 为准。', basis: { conflictFingerprint: 'cf', memories: [] }, ops: [{ kind: 'keep', memoryId: 'a' }, { kind: 'forget', memoryId: 'b' }] }
  /** 点开卡上的「其他处理」（像真实点击一样先让它拿到焦点），返回展开区。 */
  const openPanel = (el: HTMLElement) => {
    const button = within(el).getByRole('button', { name: '其他处理' })
    button.focus()
    fireEvent.click(button)
    return el.querySelector('.pm-edit') as HTMLElement
  }
  const esc = (target: Element, isComposing = false) => { fireEvent.keyDown(target, { key: 'Escape', isComposing }) }

  it.each([
    ['横向冲突（能交给模型）', () => setup([card({ suggestion: keepA })], MODEL), () => itemOf(horizontal.summary)],
    ['横向冲突（拿不到模型，只有直接处理）', () => setupModelGone([card({ suggestion: keepA })]), () => itemOf(horizontal.summary)],
    ['垂直冲突', () => setup([verticalCard({ suggestion: rewriteV })], MODEL), () => itemOf('包管理器和基线矛盾')],
    ['「重要、等你定」', () => setup([heldConflict], MODEL), () => itemOf(heldConflict.summary)],
    ['单条整理建议', () => setup([bloat], MODEL), () => cardOfTitle('内容过长')],
    ['一对重复', () => setup([pair], MODEL), () => cardOfTitle('内容重复')],
  ] as const)('%s：区里任一控件上按 Esc 收起，焦点回到「其他处理」；输入法选词时的 Esc 不收起', async (_label, render, cardOf) => {
    const { commands } = render()
    const panel = openPanel(cardOf())
    expect(panel).not.toBeNull()
    const control = panel.querySelector('textarea') ?? panel.querySelector('button')!
    esc(control, true)
    expect(cardOf().querySelector('.pm-edit')).toBe(panel)
    esc(control)
    expect(cardOf().querySelector('.pm-edit')).toBeNull()
    await waitFor(() => { expect(within(cardOf()).getByRole('button', { name: '其他处理' })).toHaveFocus() })
    expect(commands().filter(c => c.cmd !== 'suggest')).toEqual([])
  })

  it('生成中按 Esc：同原编辑区，收起并丢掉这次生成，焦点回到「其他处理」', async () => {
    let finish!: (r: MemoryCommandResult) => void
    setup([card({ suggestion: keepA })], { ...MODEL, respond: c => (c.cmd === 'draft-proposal' ? new Promise(r => { finish = r }) : { ok: true, cmd: c.cmd }) })
    const panel = openPanel(itemOf(horizontal.summary))
    fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '以 A 为准' } })
    fireEvent.click(within(panel).getByRole('button', { name: '交给模型整理' }))
    esc(within(panel).getByRole('button', { name: '停止' }))
    expect(itemOf(horizontal.summary).querySelector('.pm-edit')).toBeNull()
    await waitFor(() => { expect(within(itemOf(horizontal.summary)).getByRole('button', { name: '其他处理' })).toHaveFocus() })
    await act(async () => { finish({ ok: true, cmd: 'draft-proposal', proposal: keepAProposal, model: 'deepseek-v4-flash' }) })
    expect(itemOf(horizontal.summary).querySelector('.pm-edit')).toBeNull()
    expect(rowLabels(itemOf(horizontal.summary))).toEqual(['其他处理', '按建议处理'])
  })

  it('点了「应用」、命令在途时按 Esc 不收起（同「取消」不可用）', async () => {
    setup([card({ suggestion: keepA })], {
      ...MODEL,
      respond: c => (c.cmd === 'draft-proposal' ? { ok: true, cmd: c.cmd, proposal: keepAProposal, model: 'deepseek-v4-flash' } : new Promise<MemoryCommandResult>(() => {})),
    })
    const panel = openPanel(itemOf(horizontal.summary))
    fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '以 A 为准' } })
    fireEvent.click(within(panel).getByRole('button', { name: '交给模型整理' }))
    fireEvent.click(await within(panel).findByRole('button', { name: '应用' }))
    expect(within(panel).getByRole('button', { name: '取消' })).toHaveAttribute('aria-disabled', 'true')
    esc(within(panel).getByRole('button', { name: '应用' }))
    expect(itemOf(horizontal.summary).querySelector('.pm-edit')).toBe(panel)
  })

  it.each([
    ['单条整理建议「按建议处理」的出稿区', () => setup([bloat], MODEL), () => cardOfTitle('内容过长'), '按建议处理', undefined],
    ['一对重复「按建议处理」的出稿区', () => setup([pair], MODEL), () => cardOfTitle('内容重复'), '按建议处理', undefined],
    ['单条整理建议「自己动手改」', () => setup([bloat], MODEL), () => cardOfTitle('内容过长'), '其他处理', '自己动手改'],
  ] as const)('%s：按 Esc 收起，回到按钮行，不发命令', async (_label, render, cardOf, entry, then) => {
    const { commands } = render()
    fireEvent.click(within(cardOf()).getByRole('button', { name: entry }))
    if (then !== undefined) fireEvent.click(within(cardOf()).getByRole('button', { name: then }))
    const panel = cardOf().querySelector('.pm-edit') as HTMLElement
    expect(panel).not.toBeNull()
    esc(panel.querySelector('textarea') ?? panel.querySelector('button')!)
    expect(cardOf().querySelector('.pm-edit')).toBeNull()
    expect(rowLabels(cardOf())).toEqual(['其他处理', '按建议处理'])
    expect(commands().filter(c => c.cmd === 'edit-memory' || c.cmd === 'merge-memories')).toEqual([])
  })

  it('原位确认开着时按 Esc 只收起确认，展开区留着', () => {
    const other = card({ decisionId: 'd-h2', summary: '另一对互相矛盾的记忆', left: OLD, right: NEW, suggestion: { ...keepA, id: 'sg_2', ops: [{ kind: 'keep', memoryId: 'old' }, { kind: 'forget', memoryId: 'new' }] } })
    setup([card({ suggestion: keepA }), other], MODEL)
    const panel = openPanel(itemOf(horizontal.summary))
    fireEvent.change(within(panel).getByRole('textbox'), { target: { value: '写了一半' } })
    fireEvent.click(within(itemOf('另一对互相矛盾的记忆')).getByRole('button', { name: '其他处理' }))
    const confirm = screen.getByRole('group', { name: '放弃刚写的内容？' })
    esc(within(confirm).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('group', { name: '放弃刚写的内容？' })).toBeNull()
    expect(itemOf(horizontal.summary).querySelector('.pm-edit')).toBe(panel)
    expect(within(panel).getByRole('textbox')).toHaveValue('写了一半')
  })
})
