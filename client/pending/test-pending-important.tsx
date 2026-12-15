import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { type MemoryCommand, type MemoryCommandResult, type PendingItem, type ResolveVerdict } from '../../src/gui/contract.ts'
import { interpret } from '../command/protocol.ts'
import { en, zh } from '../locales.ts'
import { createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { horizontal, openOther, pickDirect, rowLabels, setup, view } from './test-pending.tsx'

// 「重要、等你定」的卡：记忆梦境核实过、交给用户的一对。断言标题和来由、方案块、按钮集合随服务端给的裁决变、
// 每个按钮发出的命令、删除类的原位确认、采纳失败和结果卡；以及待处理页在账本读不全时的说明和计数。

type Held = Extract<PendingItem, { kind: 'important-pending' }>

const DAY = 86_400_000
const OLD = memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * DAY })
const NEW = memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - DAY })
const CONFLICT: ResolveVerdict[] = ['keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'exception', 'as-versions']
const MISSED: ResolveVerdict[] = ['as-versions', 'not-conflict', 'dismiss']
const base = {
  kind: 'important-pending' as const, level: 'your-call' as const, decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200',
  left: OLD, right: NEW, scopes: [{ kind: 'workspace' as const, workspacePath: '/w/app' }],
}
const VERSION_PLAN: NonNullable<Held['proposal']> = {
  change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的',
  excerpts: [{ speaker: 'user', text: '端口改成 8200 了' }, { speaker: 'tool', text: 'listening on 8200' }],
  olderBoundNote: '旧的那条没写事实时间，按出处时间算',
}
const CORRECT_PLAN: NonNullable<Held['proposal']> = {
  change: 'correct', newerId: 'new', reason: '旧的那条记错了端口', excerpts: [], draft: { targetId: 'old', content: '服务监听 8200，经网关转发。', name: 'port' },
}
const importantConflict: Held = { ...base, fromKind: 'conflict', cause: 'important', verdicts: ['adopt', ...CONFLICT], proposal: VERSION_PLAN }
const importantMissed: Held = { ...base, decisionId: 'd-m', fromKind: 'missed-change', cause: 'important', verdicts: ['adopt', ...MISSED], proposal: CORRECT_PLAN }
const lockedConflict: Held = { ...base, decisionId: 'd-l', fromKind: 'conflict', cause: 'locked', verdicts: CONFLICT }
const lockedMissed: Held = { ...base, decisionId: 'd-lm', fromKind: 'missed-change', cause: 'locked', verdicts: MISSED }

const cardOf = (title: string) => screen.getByRole('heading', { level: 3, name: title }).closest('.pm-pending-item') as HTMLElement
const actionsOf = rowLabels
/** 展开卡上的「其他处理」，读出「直接处理」那一排，再收起。 */
function directOf(card: HTMLElement) {
  openOther(card)
  const labels = within(within(card).getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)
  fireEvent.click(within(card).getByRole('button', { name: '取消' }))
  return labels
}
// 这里的成员卡没有版本（不能交给模型）：「其他处理」展开是「直接处理」一排；两条同在一个项目，没有记成例外。
// 能交给模型时的排法见卡面按状态排的用例。
const CONFLICT_DIRECT = ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突']
const MISSED_DIRECT = ['新的替换旧的', '都保留，不算冲突']
const openEvidence = (card: HTMLElement) => { fireEvent.click(within(card).getByRole('button', { name: /^引用了 \d+ 句对话/ })) }
const TITLE = {
  important: '重要记忆有变化，等你定',
  lockedConflict: '锁定的记忆和另一条矛盾，等你定',
  lockedMissed: '锁定的记忆有新旧变化，等你定',
}

describe('「重要、等你定」：标题与方案', () => {
  it('标题和来由按原因写：改的是重要记忆、有一条锁定（来源是矛盾或漏记的变化）；来由下面是条目摘要；归「需处理」、带琥珀圆点', () => {
    setup([importantConflict, lockedConflict, lockedMissed])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 3'])
    const important = cardOf(TITLE.important)
    expect(within(important).getByText('记忆梦境核实过这一对，改的是重要记忆，所以没有直接处理。')).toBeInTheDocument()
    expect(within(important).getByText('端口从 8100 改成了 8200')).toBeInTheDocument()
    expect(important.querySelector('.pm-conflict-head .pm-marker--pending')).not.toBeNull()
    expect(within(cardOf(TITLE.lockedConflict)).getByText('其中一条被锁定，记忆梦境没有处理。')).toBeInTheDocument()
    expect(within(cardOf(TITLE.lockedMissed)).getByText('其中一条被锁定，记忆梦境没有处理。')).toBeInTheDocument()
  })

  it('新旧版本的方案：较新那条带「较新」，方案块写建议、理由和旧版说明，后果在卡底按钮左边；原话摘录收在「依据：」里，展开后逐句写出处和原话', () => {
    setup([importantConflict])
    const card = cardOf(TITLE.important)
    expect(within(within(card).getByRole('region', { name: '记忆 B' })).getByText('较新')).toBeInTheDocument()
    expect(within(within(card).getByRole('region', { name: '记忆 A' })).queryByText('较新')).toBeNull()
    expect(within(card).getByText('后一条是改端口之后记的')).toBeInTheDocument()
    expect(within(card).getByText('把「port-8100」并为「port-8200」的历史版本')).toBeInTheDocument()
    expect(within(card).getByText('「port-8100」不再作为独立的当前记忆，可以撤销。')).toHaveClass('pm-unified-consequence')
    expect(within(card).getByText('旧的那条没写事实时间，按出处时间算')).toBeInTheDocument()
    expect(within(card).queryByText('端口改成 8200 了')).toBeNull()
    openEvidence(card)
    const quotes = within(card).getByRole('list', { name: '引用的对话' })
    expect(within(quotes).getAllByRole('listitem').map(li => li.textContent)).toEqual(['对话里，你说：端口改成 8200 了', '对话里，工具输出：listening on 8200'])
  })

  it('纠错的方案展示改写后的内容：只列方案里改到的几项，没改的不显示', () => {
    setup([importantMissed])
    const card = cardOf(TITLE.important)
    expect(within(card).getByText('按下面的内容改写「port-8100」：')).toBeInTheDocument()
    const changes = within(card).getByRole('list', { name: '改动' })
    expect(within(changes).getAllByRole('listitem').map(li => li.textContent)).toEqual(['改名：port', '改内容：服务监听 8200，经网关转发。'])
  })

  it('成员读不到一方：方案里那一方写「读不到的那条」，不叫 A 或 B；卡底没有按钮，也不写采纳后的后果', () => {
    setup([
      { ...importantConflict, left: null, isMemberUnlocated: true },
      { ...importantMissed, right: null, isMemberUnlocated: true, proposal: { ...CORRECT_PLAN, draft: { targetId: 'new', content: '改后的内容' } } },
    ])
    const [version, correct] = screen.getAllByRole('heading', { level: 3, name: TITLE.important }).map(h => h.closest('.pm-pending-item') as HTMLElement)
    expect(within(version!).getByText('把「读不到的那条」并为「port-8200」的历史版本')).toBeInTheDocument()
    expect(version).not.toHaveTextContent('不再作为独立的当前记忆')
    expect(version!.querySelector('.pm-unified-actions')).toBeNull()
    expect(within(correct!).getByText('按下面的内容改写「读不到的那条」：')).toBeInTheDocument()
    for (const card of [version!, correct!]) expect(card.querySelector('.pm-suggestion')).not.toHaveTextContent(/「[AB]」/)
  })

  it('两方都读不到：版本方案和纠错方案的后果句都写「方案里的记忆读不到，无法展示会怎么改。」', () => {
    const gone = { left: null, right: null, isMemberUnlocated: true as const, verdicts: ['dismiss' as const] }
    setup([{ ...importantConflict, ...gone }, { ...importantMissed, ...gone }])
    const cards = screen.getAllByRole('heading', { level: 3, name: TITLE.important }).map(h => h.closest('.pm-pending-item') as HTMLElement)
    expect(cards).toHaveLength(2)
    for (const card of cards) {
      expect(within(card).getByText('方案里的记忆读不到，无法展示会怎么改。')).toBeInTheDocument()
      expect(card.querySelector('.pm-suggestion')).not.toHaveTextContent(/「[AB]」|读不到的那条|并为|按下面的内容改写/)
    }
  })

  it('方案和摘录里的文字按纯文本显示：尖括号、标记字符原样出现，不当成标签', () => {
    setup([{ ...importantConflict, proposal: { ...VERSION_PLAN, reason: '<b>粗</b> **星号**', excerpts: [{ speaker: 'user', text: '<script>x</script>' }] } }])
    const card = cardOf(TITLE.important)
    expect(within(card).getByText('<b>粗</b> **星号**')).toBeInTheDocument()
    openEvidence(card)
    expect(within(card).getByText('<script>x</script>')).toBeInTheDocument()
    // 「建议：」这类小标题本身是 <b>，不算
    expect(card.querySelector('b:not(.pm-plan-label), script')).toBeNull()
  })
})

describe('「重要、等你定」：按钮随服务端给的裁决', () => {
  it('有可采纳的方案、不能交给模型：主按钮「按建议处理」、次按钮「其他处理」，展开是来源那种发现的直接裁决；没有「忽略这条发现」', () => {
    setup([importantConflict])
    const card = cardOf(TITLE.important)
    expect(actionsOf(card)).toEqual(['其他处理', '按建议处理'])
    expect(card.querySelectorAll('.pm-unified-actions .pm-btn--primary')).toHaveLength(1)
    expect(within(card).queryByRole('button', { name: '忽略这条发现' })).toBeNull()
    expect(directOf(card)).toEqual(CONFLICT_DIRECT)
  })

  it('来源是漏记的变化：「其他处理」里只有「新的替换旧的」「都保留，不算冲突」，没有保留 A、保留 B、记成例外', () => {
    setup([importantMissed])
    const card = cardOf(TITLE.important)
    expect(actionsOf(card)).toEqual(['其他处理', '按建议处理'])
    expect(directOf(card)).toEqual(MISSED_DIRECT)
  })

  it('锁定通知（没有方案）：没有主按钮，只有「其他处理」；展开的直接裁决由来源决定', () => {
    setup([lockedConflict, lockedMissed])
    expect(actionsOf(cardOf(TITLE.lockedConflict))).toEqual(['其他处理'])
    expect(actionsOf(cardOf(TITLE.lockedMissed))).toEqual(['其他处理'])
    expect(document.querySelector('.pm-unified-actions .pm-btn--primary')).toBeNull()
    expect(directOf(cardOf(TITLE.lockedConflict))).toEqual(CONFLICT_DIRECT)
    expect(directOf(cardOf(TITLE.lockedMissed))).toEqual(MISSED_DIRECT)
  })

  it('直接裁决与服务端给的裁决取交集：服务端没给的不出现', () => {
    setup([{ ...lockedConflict, verdicts: ['keep-left', 'not-conflict', 'dismiss'] }])
    expect(directOf(cardOf(TITLE.lockedConflict))).toEqual(['保留 A', '都保留，不算冲突'])
  })

  it('成员读不到：卡底没有按钮，只有右上角的「暂不处理」', () => {
    setup([{ ...importantConflict, left: null, isMemberUnlocated: true, verdicts: ['dismiss'] }])
    expect(actionsOf(cardOf(TITLE.important))).toEqual([])
    expect(within(cardOf(TITLE.important)).getByRole('button', { name: '暂不处理' })).not.toHaveAttribute('aria-disabled')
  })

  it('方案不标准：方案块写明展示不了，没有采纳，直接裁决照常', () => {
    const { proposal: _proposal, ...rest } = importantConflict
    setup([{ ...rest, verdicts: CONFLICT, hasUnshownProposal: true }])
    const card = cardOf(TITLE.important)
    expect(within(card).getByText('方案无法完整展示，可以重新体检，或直接处理。')).toBeInTheDocument()
    expect(actionsOf(card)).toEqual(['其他处理'])
    expect(directOf(card)).toEqual(CONFLICT_DIRECT)
  })

  it('同一条目换了一份方案：开着的原位确认收起，面板里回到直接处理那一排', () => {
    const { gateway } = setup([importantConflict])
    pickDirect('保留 A', cardOf(TITLE.important))
    expect(actionsOf(cardOf(TITLE.important))).toEqual([])
    expect(document.querySelector('.pm-soft-confirm')).not.toBeNull()
    act(() => { gateway.setView('pending', view({ ...importantConflict, proposal: { ...VERSION_PLAN, reason: '换了一份理由' } })) })
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(within(within(cardOf(TITLE.important)).getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)).toEqual(CONFLICT_DIRECT)
  })
})

describe('「重要、等你定」：动作与结果', () => {
  it('「按建议处理」不加确认，直接发 resolve adopt；结果卡写「已采纳记忆梦境的方案」，撤销按条目发 undo', async () => {
    const { commands } = setup([importantConflict])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-i', verdict: 'adopt' }])
    expect(await screen.findByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-i' })
  })

  it('撤销成功后结果卡收起，不拿缓存的旧条目恢复原卡；视图带回这一条时按视图里的新数据出卡', async () => {
    const { gateway } = setup([importantConflict])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(screen.queryByText('已采纳记忆梦境的方案')).toBeNull()
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
    expect(screen.queryByRole('heading', { level: 3, name: TITLE.important })).toBeNull()
    act(() => { gateway.setView('pending', view({ ...importantConflict, summary: '撤销后重新挂出的摘要', proposal: { ...VERSION_PLAN, reason: '撤销后的新理由' } })) })
    const card = cardOf(TITLE.important)
    expect(actionsOf(card)).toEqual(['其他处理', '按建议处理'])
    expect(within(card).getByText('撤销后重新挂出的摘要')).toBeInTheDocument()
    expect(within(card).getByText('撤销后的新理由')).toBeInTheDocument()
    expect(within(card).queryByText(VERSION_PLAN.reason)).toBeNull()
  })

  it('只有这一张卡、撤销后等视图期间：不显示「没有要处理的事」和「都处理完了」，列表区留空；视图带回后出卡', async () => {
    const { gateway } = setup([importantConflict])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByText('都处理完了，Agent 之后按你的决定来。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(screen.queryByText('没有要处理的事')).toBeNull()
    expect(screen.queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
    expect(document.querySelector('.pm-pending-item, .pm-pending-row')).toBeNull()
    act(() => { gateway.setView('pending', view(importantConflict)) })
    expect(actionsOf(cardOf(TITLE.important))).toEqual(['其他处理', '按建议处理'])
    expect(screen.queryByText('没有要处理的事')).toBeNull()
  })

  it('撤销之前视图已经刷掉过这一条、撤销后视图带回：直接出视图里的卡', async () => {
    const { gateway } = setup([importantConflict])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
    act(() => { gateway.setView('pending', view({ ...importantConflict, summary: '撤销后重新挂出的摘要' })) })
    expect(within(cardOf(TITLE.important)).getByText('撤销后重新挂出的摘要')).toBeInTheDocument()
  })

  it('采纳时依据已变：服务端那句话原位显示，卡留着、不换结果卡', async () => {
    setup([importantConflict], { respond: () => ({ ok: false, cmd: 'resolve', code: 'stale', detail: '梦境方案的依据已失效，保留条目，请重新体检。', memoryIds: [] }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    const card = cardOf(TITLE.important)
    expect(within(card).getByRole('alert').textContent).toContain('梦境方案的依据已失效，保留条目，请重新体检。')
    expect(screen.queryByText('已采纳记忆梦境的方案')).toBeNull()
    expect(actionsOf(card)).toEqual(['其他处理', '按建议处理'])
  })

  it('保留一方先原位确认，确认后发 resolve；结果沿用横向冲突的写法，带撤销', async () => {
    const { commands } = setup([lockedConflict])
    pickDirect('保留 A')
    expect(commands()).toEqual([])
    // 确认区开着时原动作行收起
    expect(actionsOf(cardOf(TITLE.lockedConflict))).toEqual([])
    const confirm = document.querySelector('.pm-soft-confirm') as HTMLElement
    expect(confirm.textContent).toContain('B 进最近删除。')
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '保留 A' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-l', verdict: 'keep-left' }])
    expect(await screen.findByText('已保留「port-8100」')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('要删的那条含密钥：用密钥删除确认；彻底删除后结果卡没有撤销', async () => {
    const { commands } = setup([{ ...lockedConflict, right: { ...NEW, hasSecret: true } }], { respond: c => ({ ok: true, cmd: c.cmd, isHardDeleted: true }) })
    pickDirect('保留 A')
    const group = screen.getByRole('group', { name: '彻底删除' })
    await act(async () => { fireEvent.click(within(group).getByRole('button', { name: '彻底删除' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-l', verdict: 'keep-left' }])
    expect(await screen.findByText('已保留「port-8100」')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('「记成例外」（来源是矛盾、一条全局一条项目）先原位确认', async () => {
    const { commands } = setup([{ ...lockedConflict, right: { ...NEW, scope: 'global', workspacePath: undefined } }])
    pickDirect('记成例外')
    const confirm = document.querySelector('.pm-soft-confirm') as HTMLElement
    expect(confirm.textContent).toContain('两条都留着，以后体检不再报它们；以后在这个项目里带入全局那条时，会注明以项目记忆为准。')
    await act(async () => { fireEvent.click(within(confirm).getByRole('button', { name: '记成例外' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-l', verdict: 'exception' }])
  })

  it('来源是漏记的变化：「都保留，不算冲突」照那张卡直接发，结果写「已标为不冲突」', async () => {
    const { commands } = setup([lockedMissed])
    pickDirect('都保留，不算冲突')
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-lm', verdict: 'not-conflict' }])
    expect(await screen.findByText('已标为不冲突')).toBeInTheDocument()
  })

  it('「暂不处理」（成员读不到时唯一的处理）点了直接发，结果标题同叉名「暂不处理」、能撤销；结论没记下时不给撤销', async () => {
    const unreadable: Held = { ...lockedMissed, right: null, isMemberUnlocated: true, verdicts: ['dismiss'] }
    const first = setup([unreadable])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '暂不处理' })) })
    expect(document.querySelector('.pm-soft-confirm')).toBeNull()
    expect(first.commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-lm', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    expect(document.querySelector('.pm-result-title')).toHaveTextContent(/^暂不处理$/)
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
    first.unmount()

    setup([unreadable], { respond: c => ({ ok: true, cmd: c.cmd, isUnrecorded: true }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '暂不处理' })) })
    expect(await screen.findByText('这次的决定没能记下，下次体检可能还会报。')).toBeInTheDocument()
    expect(document.querySelector('.pm-result-title')).toHaveTextContent(/^暂不处理$/)
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('「新的替换旧的」默认选方案里较新的那条；没有方案时选后记下的那条；确认后带 current 发出', async () => {
    const first = setup([{ ...importantConflict, proposal: { ...VERSION_PLAN, newerId: 'old' } }])
    pickDirect('新的替换旧的')
    const panel = screen.getByRole('group', { name: '哪条是现在的状态？' })
    expect(within(panel).getByRole('radio', { name: 'A · port-8100' })).toBeChecked()
    // 选择区开着时原动作行收起
    expect(actionsOf(cardOf(TITLE.important))).toEqual([])
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: '新的替换旧的' })) })
    expect(first.commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-i', verdict: 'as-versions', current: 'old' }])
    first.unmount()

    setup([lockedMissed])
    pickDirect('新的替换旧的')
    expect(within(screen.getByRole('group', { name: '哪条是现在的状态？' })).getByRole('radio', { name: 'port-8200' })).toBeChecked()
  })

  it('成员在别的项目：服务端回跨项目确认 → 卡里写明项目；「继续处理」带 allowCrossWorkspace 重发同一个裁决，成功后出结果卡', async () => {
    const respond = (command: MemoryCommand): MemoryCommandResult => 'allowCrossWorkspace' in command && command.allowCrossWorkspace === true
      ? { ok: true, cmd: command.cmd }
      : { ok: false, cmd: command.cmd, code: 'cross-workspace', rejected: [{ id: 'old', workspacePath: '/w/blog' }] }
    const { commands } = setup([importantConflict], { respond })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByText('这条记忆属于 blog 项目，不是当前项目。确定在这里处理它吗？')).toBeInTheDocument()
    expect(screen.queryByText('已采纳记忆梦境的方案')).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '继续处理' })) })
    expect(await screen.findByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    expect(commands()).toEqual([
      { cmd: 'resolve', decisionId: 'd-i', verdict: 'adopt' },
      { cmd: 'resolve', decisionId: 'd-i', verdict: 'adopt', allowCrossWorkspace: true },
    ])
  })

  it('别处正在处理同一条（claimed）：写明这次选择没有生效，不显示原话、不出结果卡', async () => {
    setup([importantConflict], { respond: c => ({ ok: false, cmd: c.cmd, code: 'claimed', detail: '待决项 d-i 正在被另一次裁决处理，未做任何改动。' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByRole('alert')).toHaveTextContent(`你对「${TITLE.important}」的选择没有生效：它正在别处处理，或者刚在别处处理完。`)
    expect(screen.queryByText(/正在被另一次裁决处理/)).toBeNull()
    expect(screen.queryByText('已采纳记忆梦境的方案')).toBeNull()
  })

  it('撤销失败：结果卡留着、写明原因，卡没有提前回来', async () => {
    const respond = (c: MemoryCommand): MemoryCommandResult => c.cmd === 'undo'
      ? { ok: false, cmd: c.cmd, code: 'failed', detail: '快照读不出来' }
      : { ok: true, cmd: c.cmd }
    setup([importantConflict], { respond })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: '撤销' })) })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '按建议处理' })).toBeNull()
  })

  it('条目被体检改判成别的种类：结果卡让位给新的那张卡', async () => {
    const { gateway } = setup([importantConflict])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByText('已采纳记忆梦境的方案')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view({ ...horizontal, decisionId: 'd-i' })) })
    expect(screen.queryByText('已采纳记忆梦境的方案')).toBeNull()
    expect(screen.getByText(horizontal.summary)).toBeInTheDocument()
  })

  it('入口带记忆 id 时，含这条记忆的卡高亮', () => {
    const nav = createNavStore()
    nav.navigate({ view: 'todo', memoryId: 'new' })
    setup([importantConflict], {}, nav)
    expect(cardOf(TITLE.important).closest('.pm-pending-row')!.classList.contains('pm-flash')).toBe(true)
  })
})

describe('「重要、等你定」：命令反馈', () => {
  it('采纳回依据已变时显示服务端原话；其它裁决回依据已变仍用本地文案', () => {
    const stale = { ok: false as const, cmd: 'resolve', code: 'stale' as const, detail: '梦境方案的依据已失效，保留条目，请重新体检。' }
    expect(interpret({ cmd: 'resolve', decisionId: 'd', verdict: 'adopt' }, stale)).toMatchObject({ kind: 'failed', isLocalized: false, detail: stale.detail })
    expect(interpret({ cmd: 'resolve', decisionId: 'd', verdict: 'as-versions', current: 'a' }, stale)).toMatchObject({ kind: 'failed', isLocalized: true, detail: 'pending.resolve.stale' })
  })

  it('新加的文案中英都有', () => {
    const added = Object.keys(zh).filter(k => k.startsWith('pending.held.') || k.startsWith('pending.plan.') || k.startsWith('pending.incomplete') || k === 'pending.group.readCount')
    expect(added.length).toBeGreaterThan(10)
    for (const key of added) expect(en).toHaveProperty(key)
  })
})

describe('处理视图：账本读不全', () => {
  const incomplete = (...items: PendingItem[]) => ({ ...view(...items), isIncomplete: true as const })

  it('读到 0 条：顶上一行说明可能不全，不显示「没有要处理的事」', () => {
    setup([], { views: { pending: incomplete() } })
    expect(screen.getByText('待处理记录有读不出的，件数可能不全')).toBeInTheDocument()
    expect(screen.queryByText('没有要处理的事')).toBeNull()
  })

  it('有读到的条目：照常出卡，组标题写「已读到 N 件」；说明是普通次文字，不带琥珀标记', () => {
    setup([], { views: { pending: incomplete(lockedConflict, horizontal) } })
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 已读到 2 件'])
    const note = screen.getByText('待处理记录有读不出的，件数可能不全')
    expect(note.querySelector('.pm-marker')).toBeNull()
    expect(note.closest('.pm-suggestion, [role="alert"]')).toBeNull()
  })

  it('处理完读到的最后一条：不写「都处理完了」', async () => {
    setup([], { views: { pending: incomplete(lockedMissed) } })
    pickDirect('都保留，不算冲突')
    expect(await screen.findByText('已标为不冲突')).toBeInTheDocument()
    expect(screen.queryByText('都处理完了，Agent 之后按你的决定来。')).toBeNull()
    expect(screen.getByText('待处理记录有读不出的，件数可能不全')).toBeInTheDocument()
  })

  it('读全之后回到原样：没有说明，组标题写件数，空时显示空状态', () => {
    const { gateway } = setup([], { views: { pending: incomplete(lockedConflict) } })
    act(() => { gateway.setView('pending', view(lockedConflict)) })
    expect(screen.queryByText('待处理记录有读不出的，件数可能不全')).toBeNull()
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 1'])
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('没有要处理的事')).toBeInTheDocument()
  })
})
