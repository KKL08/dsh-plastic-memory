import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import type { LibraryView, MemoryCommand, MemoryCommandResult, PendingItem } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { useGateway, type ViewState } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh, type LocaleKey } from '../locales.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { PendingTab } from './PendingTab.tsx'
import { ResultCard } from './cards.tsx'
import { RetentionDays } from './unified.tsx'
import { A, B, SESSION, config, horizontal, scannedHealth, vertical, view, setup, directLabels, openOther, pickDirect, rowLabels, cardOfTitle, keepA } from './test-pending.tsx'

// 体检的四种新发现（漏记的变化、例外提示、依据已变、跨项目重复）的卡，冲突卡的回查标记和新裁决（都保留，不算冲突、记成例外、新的替换旧的）。
// 断言卡上显示什么、每个按钮发出的命令和参数；每种卡只给自己能用的裁决（VERDICTS_BY_KIND），表外的组合不出按钮。

type Item<K extends PendingItem['kind']> = Extract<PendingItem, { kind: K }>

const OLD = memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * 86_400_000 })
const NEW = memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。', createdAt: NOW - 86_400_000 })
const missed: Item<'missed-change'> = { kind: 'missed-change', level: 'advice', decisionId: 'd-m', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW, current: 'new' }
const RULE = memory({ id: 'rule', name: 'pnpm-everywhere', content: '一律用 pnpm。', scope: 'global', workspacePath: undefined })
const NARROW = memory({ id: 'narrow', name: 'scripts-npm', content: 'scripts/ 下的老脚本用 npm。' })
const exception: Item<'exception'> = { kind: 'exception', level: 'advice', decisionId: 'd-e', firstSeenAt: 2, summary: '老脚本目录另用 npm', memories: [RULE, NARROW] }
const verticalException: Item<'exception'> = { kind: 'exception', level: 'advice', decisionId: 'd-e2', firstSeenAt: 3, summary: '这个项目的发布另有流程', memories: [NARROW], baselineRef: 'AGENTS.md：发布走 CI' }
const DECISION = memory({ id: 'dec', name: '暂停归档', type: 'decision', content: '归档容量够用，先暂停自动归档。' })
const PREMISE = memory({ id: 'cap', name: '归档容量', content: '归档盘只剩 5%。' })
const premise: Item<'premise-changed'> = { kind: 'premise-changed', level: 'your-call', decisionId: 'd-p', firstSeenAt: 4, summary: '「暂停归档」依据的「归档容量」改过了', decision: DECISION, premise: PREMISE }
const IN_APP = memory({ id: 'x', name: 'commit-style', content: '提交标题用祈使句。', workspacePath: '/w/app', filePath: '/m/app/x.md' })
const IN_BLOG = memory({ id: 'y', name: 'commit-style', content: '提交标题写成祈使句。', workspacePath: '/w/blog', filePath: '/m/blog/y.md' })
const cross: Item<'cross-duplicate'> = { kind: 'cross-duplicate', level: 'your-call', decisionId: 'd-x', firstSeenAt: 5, summary: '两个项目各记了一遍提交规范', memories: [IN_APP, IN_BLOG], promoteId: 'y' }

/** 卡片的动作行（不含标题行右上角的叉、原位确认、选择面板）。 */
const actionsOf = (card: HTMLElement) => [...card.querySelectorAll(':scope .pm-pending-actions > button, :scope .pm-conflict-actions > button')].map(b => b.textContent)
const conflictCard = () => (screen.getByText(horizontal.summary).closest('.pm-pending-item') as HTMLElement)
/** 展开冲突卡的「其他处理」，返回「直接处理」那一排。 */
const conflictRow = () => {
  if (within(conflictCard()).queryByRole('group', { name: '直接处理' }) === null) openOther(conflictCard())
  return within(conflictCard()).getByRole('group', { name: '直接处理' })
}
/** 卡上建议块的各段（「建议：」「理由：」）。 */
const planOf = (card: HTMLElement) => [...card.querySelectorAll('.pm-suggestion .pm-plan-sec')].map(sec => sec.textContent)
const labelsOf = (row: HTMLElement) => [...row.querySelectorAll('button')].map(b => b.textContent)
/** 所有裁决值对应的按钮名：表外的组合不出按钮。 */
const VERDICT_LABELS = ['保留 A', '保留 B', '都保留，不算冲突', '记成例外', '新的替换旧的']
// 一条全局一条项目的横向冲突：直接处理里有「记成例外」
const GLOBAL_B = { ...B, scope: 'global' as const, workspacePath: undefined }
const crossPair = { ...horizontal, right: GLOBAL_B } as PendingItem

describe('处理视图：四种新发现的分组', () => {
  it('依据已变、跨项目重复在「需处理」（排在冲突后面）；漏记的变化、例外提示在「建议关注」', () => {
    setup([horizontal, premise, cross, missed, exception])
    expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual(['需处理 3', '建议关注 2'])
    expect(within(screen.getByRole('region', { name: '需处理 3' })).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([
      horizontal.summary, '决定的依据改过了', '几个项目各记了同一件事',
    ])
    expect(within(screen.getByRole('region', { name: /^建议关注/ })).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([
      '漏记了一次变化', '一条是另一条的例外',
    ])
    // 需处理的两种带琥珀圆点，建议关注的两种带空心圈（各自那一档的图标）
    expect(cardOfTitle('决定的依据改过了').querySelector('.pm-pending-head .pm-marker--pending')).not.toBeNull()
    expect(cardOfTitle('几个项目各记了同一件事').querySelector('.pm-pending-head .pm-marker--pending')).not.toBeNull()
    expect(cardOfTitle('漏记了一次变化').querySelector('.pm-pending-head .pm-marker--notice')).not.toBeNull()
    expect(cardOfTitle('一条是另一条的例外').querySelector('.pm-pending-head .pm-marker--notice')).not.toBeNull()
  })
})

describe('漏记的变化', () => {
  it('两条并排（A / B），建议留作当前的那条栏头带标注；建议块写用哪条替换哪条，理由是摘要，后果在卡底按钮左边；卡底「其他处理」「按建议处理」，「直接处理」是「都保留，不算冲突」和改留另一条；右上角是「不再提醒」', () => {
    setup([missed])
    const card = cardOfTitle('漏记了一次变化')
    expect(within(card).getByText('服务监听 8100。')).toBeInTheDocument()
    expect(within(card).getByText('服务监听 8200。')).toBeInTheDocument()
    const current = within(card).getByText('建议留作当前')
    expect(current.closest('section')).toBe(within(card).getByRole('region', { name: '记忆 B' }))
    expect(within(card).getAllByText('建议留作当前')).toHaveLength(1)
    expect([...card.querySelectorAll('.pm-plan-sec')].map(sec => sec.textContent)).toEqual([
      '建议：用「port-8200」替换「port-8100」。', '理由：端口从 8100 改成了 8200。',
    ])
    expect(card.querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent).toBe('「port-8100」进「最近删除」，不再带入对话，可以撤销；它里面没有密钥或像密钥的内容时，会留作「port-8200」的历史版本。')
    expect(actionsOf(card)).toEqual([])
    expect(rowLabels(card)).toEqual(['其他处理', '按建议处理'])
    expect(within(card).getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
    openOther(card)
    expect(directLabels()).toEqual(['都保留，不算冲突', '改留「port-8100」作当前'])
    for (const label of ['保留 A', '保留 B', '记成例外']) expect(within(card).queryByRole('button', { name: label })).toBeNull()
  })

  it('梦境核实过、拿不准的一对：标题下写核实过、交给你定；没核实过的不写', () => {
    const REVIEWED = '记忆梦境核实过这一对，拿不准，交给你定。'
    const { gateway } = setup([{ ...missed, dreamsNote: 'reviewed' }])
    expect(within(cardOfTitle('漏记了一次变化')).getByText(REVIEWED)).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(missed)) })
    expect(within(cardOfTitle('漏记了一次变化')).queryByText(REVIEWED)).toBeNull()
  })

  it('梦境看过、这次没有改的一对：标题下写这次没有改，不写体检的理由；没有方案，主按钮叫「选出现在的状态」，点了先让选', () => {
    const { commands } = setup([{ ...missed, current: undefined, dreamsNote: 'unchanged' } as PendingItem])
    const card = cardOfTitle('漏记了一次变化')
    expect(within(card).getByText('记忆梦境看过这一对，这次没有改。')).toHaveClass('pm-pending-hint')
    expect(within(card).queryByText('记忆梦境核实过这一对，拿不准，交给你定。')).toBeNull()
    expect(within(card).queryByText('建议留作当前')).toBeNull()
    expect(planOf(card)).toEqual(['建议：选出哪条是现在的状态。'])
    expect(card).not.toHaveTextContent('端口从 8100 改成了 8200')
    expect(rowLabels(card)).toEqual(['其他处理', '选出现在的状态'])
    fireEvent.click(within(card).getByRole('button', { name: '选出现在的状态' }))
    expect(within(card).getByRole('group', { name: '哪条是现在的状态？' })).toBeInTheDocument()
    expect(commands()).toEqual([])
  })

  it('梦境看过、这次没有改的一对：「看原因 ›」打开记忆梦境页的那一次运行，范围不变；没有那次运行的记录时不出链接', () => {
    const nav = createNavStore({ view: 'todo', scope: { kind: 'workspace', workspacePath: '/w/app' }, memoryId: 'old' })
    const unchanged = { ...missed, current: undefined, dreamsNote: 'unchanged' } as PendingItem
    const { gateway } = setup([{ ...unchanged, dreamsRunId: 'pd_run1' } as PendingItem], {}, nav)
    fireEvent.click(within(cardOfTitle('漏记了一次变化')).getByRole('button', { name: '看原因 ›' }))
    expect(nav.get()).toEqual({ view: 'dreams', section: 'runs', runId: 'pd_run1', scope: { kind: 'workspace', workspacePath: '/w/app' }, memoryId: undefined })
    act(() => { gateway.setView('pending', view(unchanged)) })
    expect(within(cardOfTitle('漏记了一次变化')).getByText('记忆梦境看过这一对，这次没有改。')).toBeInTheDocument()
    expect(within(cardOfTitle('漏记了一次变化')).queryByRole('button', { name: '看原因 ›' })).toBeNull()
  })

  it('梦境没看过、体检也没给方案的一对：主按钮同样叫「选出现在的状态」，照旧写体检的理由；有方案的仍叫「按建议处理」', () => {
    const { gateway } = setup([{ ...missed, current: undefined } as PendingItem])
    expect(planOf(cardOfTitle('漏记了一次变化'))).toEqual(['建议：选出哪条是现在的状态。', '理由：端口从 8100 改成了 8200。'])
    expect(rowLabels(cardOfTitle('漏记了一次变化'))).toEqual(['其他处理', '选出现在的状态'])
    act(() => { gateway.setView('pending', view(missed)) })
    expect(rowLabels(cardOfTitle('漏记了一次变化'))).toEqual(['其他处理', '按建议处理'])
  })

  it('有建议留作当前的那条：「按建议处理」直接发 resolve as-versions 带 current（建议的那条）；结果写明谁替换了谁、旧的在最近删除里能恢复几天，带撤销', async () => {
    const { commands } = setup([missed])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(screen.queryByRole('group', { name: '哪条是现在的状态？' })).toBeNull()
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-m', verdict: 'as-versions', current: 'new' }])
    expect(await screen.findByText('已用新的替换旧的')).toBeInTheDocument()
    expect(screen.getByText('「port-8200」替换了「port-8100」。「port-8100」不再带入对话，14 天内可在「最近删除」恢复。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-m' })
  })

  it('没有建议时「选出现在的状态」先在卡里选留作当前的那条，默认选后记下的那条、可以改选；「取消」收起、什么都不发', async () => {
    const { commands } = setup([{ ...missed, current: undefined } as PendingItem])
    expect(screen.queryByText('建议留作当前')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '选出现在的状态' }))
    const panel = () => screen.getByRole('group', { name: '哪条是现在的状态？' })
    expect(within(panel()).getByRole('radio', { name: 'port-8200' })).toBeChecked()
    fireEvent.click(within(panel()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('group', { name: '哪条是现在的状态？' })).toBeNull()
    expect(commands()).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: '选出现在的状态' }))
    fireEvent.click(within(panel()).getByRole('radio', { name: 'port-8100' }))
    await act(async () => { fireEvent.click(within(panel()).getByRole('button', { name: '新的替换旧的' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-m', verdict: 'as-versions', current: 'old' }])
  })

  it('「都保留，不算冲突」发 resolve not-conflict；右上角「不再提醒」发 resolve dismiss；两种结果都能撤销', async () => {
    const first = setup([missed])
    pickDirect('都保留，不算冲突')
    expect(first.commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-m', verdict: 'not-conflict' }])
    expect(await screen.findByText('已标为不冲突')).toBeInTheDocument()
    expect(screen.getByText('两条都留着；它们都不变时，体检不再报这一对。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
    first.unmount()

    const second = setup([missed])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '不再提醒' })) })
    expect(second.commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-m', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(second.commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-m' })
  })
})

describe('漏记的变化：面板与失败', () => {
  it('选择面板开着时有一条变成读不到：面板收起，右上角「不再提醒」回来', () => {
    const { gateway } = setup([{ ...missed, current: undefined } as PendingItem])
    fireEvent.click(screen.getByRole('button', { name: '选出现在的状态' }))
    expect(screen.getByRole('group', { name: '哪条是现在的状态？' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '不再提醒' })).toBeNull()
    act(() => { gateway.setView('pending', view({ ...missed, current: undefined, left: null } as PendingItem)) })
    expect(screen.queryByRole('group', { name: '哪条是现在的状态？' })).toBeNull()
    expect(screen.getByRole('button', { name: '不再提醒' })).toBeInTheDocument()
  })

  it('用新的替换旧的回 stale（两条体检后改过或不在用）：卡上写这次没处理、下次体检会重新判断，不写「重新打开修改」', async () => {
    setup([missed], { respond: command => ({ ok: false, cmd: command.cmd, code: 'stale', detail: '这两条记忆已改变或不在用，保留条目，请重新体检。' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(await screen.findByText(/这两条在体检之后改过或不在用了，这次没有处理。下次体检会重新判断。/)).toBeInTheDocument()
    expect(screen.queryByText(/重新打开修改/)).toBeNull()
  })
})

describe('例外提示', () => {
  it('横向两条并排、建议写明怎么用；只有右上角「不再提醒」，没有动作行；点了发 resolve dismiss', async () => {
    const { commands } = setup([exception])
    const card = cardOfTitle('一条是另一条的例外')
    expect(within(card).getByText('一律用 pnpm。')).toBeInTheDocument()
    expect(within(card).getByText('scripts/ 下的老脚本用 npm。')).toBeInTheDocument()
    expect(planOf(card)).toEqual(['建议：两条都对：在更窄的范围里按它来，其余照通用的那条。看过了就点右上角不再提醒。', '理由：老脚本目录另用 npm。'])
    expect(actionsOf(card)).toEqual([])
    for (const label of VERDICT_LABELS) expect(within(card).queryByRole('button', { name: label })).toBeNull()
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: '不再提醒' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-e', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
  })

  it('纵向（一条记忆加指令文件出处）：标题和说明写这条记忆和指令文件，写出指令文件里的出处；不再提醒后的结果也这样写', async () => {
    setup([verticalException])
    const card = cardOfTitle('这条记忆是指令文件的例外')
    expect(within(card).getByText('指令文件：AGENTS.md：发布走 CI')).toBeInTheDocument()
    expect(within(card).getByText('scripts/ 下的老脚本用 npm。')).toBeInTheDocument()
    expect(planOf(card)).toEqual(['建议：两边都对：在这条记忆管的范围里按它来，其余照指令文件。看过了就点右上角不再提醒。', '理由：这个项目的发布另有流程。'])
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: '不再提醒' })) })
    expect(await screen.findByText('这条记忆和指令文件都不变时不再提醒。')).toBeInTheDocument()
  })
})

describe('依据已变', () => {
  it('决定和它依据的那条分开标出；说明请你复查；动作行只有「仍然成立」，发 resolve dismiss；结果带撤销', async () => {
    const { commands } = setup([premise])
    const card = cardOfTitle('决定的依据改过了')
    expect(within(within(card).getByRole('region', { name: '决定' })).getByText('归档容量够用，先暂停自动归档。')).toBeInTheDocument()
    expect(within(within(card).getByRole('region', { name: '依据' })).getByText('归档盘只剩 5%。')).toBeInTheDocument()
    expect(within(card).getByText(/「归档容量」在这条决定记下之后改过了，复查「暂停归档」还成不成立。/)).toBeInTheDocument()
    expect(actionsOf(card)).toEqual(['仍然成立'])
    for (const label of VERDICT_LABELS) expect(within(card).queryByRole('button', { name: label })).toBeNull()
    expect(within(card).queryByRole('button', { name: '不再提醒' })).toBeNull()
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: '仍然成立' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-p', verdict: 'dismiss' }])
    expect(await screen.findByText('已复查')).toBeInTheDocument()
    expect(screen.getByText('仍按这条决定来；依据再改时会再提醒你。')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-p' })
  })

  it('「去改这条决定 ›」跳到记忆查看、定位到这条决定，不发命令', () => {
    const nav = createNavStore()
    const { commands } = setup([premise], {}, nav)
    fireEvent.click(screen.getByRole('button', { name: '去改这条决定 ›' }))
    expect(nav.get()).toMatchObject({ view: 'library', scope: { kind: 'workspace', workspacePath: '/w/app' }, memoryId: 'dec' })
    expect(commands()).toEqual([])
  })
})

describe('跨项目重复', () => {
  const promoted = (command: MemoryCommand): MemoryCommandResult =>
    (command.cmd === 'promote-memory' ? { ok: true, cmd: 'promote-memory', decisionId: 'pd_promote', memoryIds: [command.memoryId] } : { ok: true, cmd: command.cmd })

  it('各项目里的那几条都标出项目名，建议提升的那条栏头带标注；卡底「其他处理」「按建议处理」，「直接处理」是提升另一条（留在各自项目是右上角的「暂不处理」）', () => {
    setup([cross])
    const card = cardOfTitle('几个项目各记了同一件事')
    const app = within(card).getByRole('region', { name: '记忆 A' })
    expect(within(app).getByText('提交标题用祈使句。')).toBeInTheDocument()
    expect(within(app).getByText('app')).toBeInTheDocument()
    const blog = within(card).getByRole('region', { name: '记忆 B' })
    expect(within(blog).getByText('blog')).toBeInTheDocument()
    expect(within(blog).getByText('建议提升这条')).toBeInTheDocument()
    expect(within(card).getAllByText('建议提升这条')).toHaveLength(1)
    expect(rowLabels(card)).toEqual(['其他处理', '按建议处理'])
    openOther(card)
    expect(directLabels()).toEqual(['提升「app」里的这条'])
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    for (const label of VERDICT_LABELS) expect(within(card).queryByRole('button', { name: label })).toBeNull()
  })

  it('「按建议处理」提升建议的那条、「直接处理」可以改提升另一条，都走现有的按记忆提升；结果按提升那一笔撤销', async () => {
    const first = setup([cross], { respond: promoted })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '按建议处理' })) })
    expect(first.commands()).toEqual([{ cmd: 'promote-memory', memoryId: 'y', layer: { kind: 'workspace', workspacePath: '/w/blog' } }])
    first.unmount()
    const { commands } = setup([cross], { respond: promoted })
    pickDirect('提升「app」里的这条')
    expect(commands()).toEqual([{ cmd: 'promote-memory', memoryId: 'x', layer: { kind: 'workspace', workspacePath: '/w/app' } }])
    expect(await screen.findByText('已提升为全局')).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'pd_promote' })
  })

  it('英文界面：建议提升的那条标 Suggested to promote to global；按建议处理后结果写 Promoted to global', async () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: view(cross), health: scannedHealth(NOW) }, respond: promoted })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    const card = screen.getByRole('article')
    expect(within(card).getAllByText('Suggested to promote to global')).toHaveLength(1)
    await act(async () => { fireEvent.click(within(card).getByRole('button', { name: 'Apply suggestion' })) })
    expect(await screen.findByText('Promoted to global')).toBeInTheDocument()
  })

  it('成员所在项目这次没读全、没读到的那条（null）：写这次没读到，提升只能选读到的那条', () => {
    setup([{ ...cross, memories: [IN_APP, null], promoteId: undefined } as PendingItem])
    const card = cardOfTitle('几个项目各记了同一件事')
    expect(within(card).getByText('这条记忆这次没读到，重新体检后再处理。')).toBeInTheDocument()
    // 没有建议提升的那条：没有「按建议处理」
    expect(rowLabels(card)).toEqual(['其他处理'])
    openOther(card)
    expect(directLabels()).toEqual(['提升「app」里的这条'])
  })

  it('右上角「暂不处理」发 resolve dismiss；结果带撤销', async () => {
    const { commands } = setup([cross])
    await act(async () => { fireEvent.click(within(cardOfTitle('几个项目各记了同一件事')).getByRole('button', { name: '暂不处理' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-x', verdict: 'dismiss' }])
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })
})

describe('四种发现的说明句', () => {
  it('摘要自带句末标点（末尾带空白也算）时不再补句号', () => {
    setup([
      { ...missed, summary: '端口从 8100 改成了 8200。' },
      { ...exception, summary: '老脚本目录另用 npm！ ' },
      { ...premise, summary: '「暂停归档」的依据改过了？', decision: null },
      { ...cross, summary: 'Two projects keep the same rule.' },
    ])
    expect(screen.getByText('端口从 8100 改成了 8200。')).toBeInTheDocument()
    expect(planOf(cardOfTitle('一条是另一条的例外'))[1]).toBe('理由：老脚本目录另用 npm！')
    expect(screen.getByText('「暂停归档」的依据改过了？')).toBeInTheDocument()
    // 跨项目重复的理由是固定一句，不再拼摘要
    expect(screen.queryByText(/Two projects keep the same rule/)).toBeNull()
  })
})

describe('冲突：回查标记与新裁决', () => {
  it.each([
    ['unreadable', '出处读不到'],
    ['unchecked', '出处这次没读'],
  ] as const)('回查结果 %s：标题行标「%s」', (sourceCheck, label) => {
    setup([{ ...horizontal, sourceCheck } as PendingItem])
    const head = conflictCard().querySelector('.pm-conflict-head, header') as HTMLElement
    expect(within(head).getByText(label)).toBeInTheDocument()
  })

  it('回查过、两边都读到（checked）和没回查过的：都不标', () => {
    const first = setup([{ ...horizontal, sourceCheck: 'checked' } as PendingItem])
    for (const label of ['出处读不到', '出处这次没读', '已对照出处']) expect(screen.queryByText(label)).toBeNull()
    first.unmount()
    setup([horizontal])
    for (const label of ['出处读不到', '出处这次没读', '已对照出处']) expect(screen.queryByText(label)).toBeNull()
  })

  it('直接处理一排：同一范围的一对是保留 A、保留 B、新的替换旧的、都保留，不算冲突；一条全局一条项目时末尾多「记成例外」', () => {
    const first = setup([horizontal])
    expect(labelsOf(conflictRow())).toEqual(['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突'])
    first.unmount()
    setup([crossPair])
    expect(labelsOf(conflictRow())).toEqual(['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突', '记成例外'])
  })

  it.each([
    ['都保留，不算冲突', '两条都留着，以后体检不再报它们。', 'not-conflict', '已标为不冲突'],
    ['记成例外', '两条都留着，以后体检不再报它们；以后在这个项目里带入全局那条时，会注明以项目记忆为准。', 'exception', '已记成例外'],
  ] as const)('「%s」原位确认后发对应裁决；结果带撤销', async (label, question, verdict, chip) => {
    const { commands } = setup([crossPair])
    fireEvent.click(within(conflictRow()).getByRole('button', { name: label }))
    expect(commands()).toEqual([])
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: question })).getByRole('button', { name: label })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict }])
    expect(await screen.findByText(chip)).toBeInTheDocument()
    expect(screen.getByText('按你的选择处理。两条都留着；它们都不变时，体检不再报这一对。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()
  })

  it('「新的替换旧的」在卡里选留作当前的那条（默认后记下的那条，可改选），确认后发 resolve as-versions 带 current', async () => {
    const older = { ...A, createdAt: NOW - 5 * 86_400_000 }
    const newer = { ...B, createdAt: NOW - 86_400_000 }
    const { commands } = setup([{ ...horizontal, left: older, right: newer } as PendingItem])
    fireEvent.click(within(conflictRow()).getByRole('button', { name: '新的替换旧的' }))
    const panel = screen.getByRole('group', { name: '哪条是现在的状态？' })
    expect(within(panel).getByRole('radio', { name: 'B · mock-db-in-tests' })).toBeChecked()
    fireEvent.click(within(panel).getByRole('radio', { name: 'A · postgres-in-tests' }))
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: '新的替换旧的' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'as-versions', current: 'a' }])
    expect(await screen.findByText('已用新的替换旧的')).toBeInTheDocument()
    expect(screen.getByText('按你的选择处理。「postgres-in-tests」替换了「mock-db-in-tests」。「mock-db-in-tests」不再带入对话，14 天内可在「最近删除」恢复。')).toBeInTheDocument()
  })

  it('有建议时直接用新的替换旧的回 stale：说明这次没处理、下次体检会重新判断；建议照旧在，不当成建议失效', async () => {
    const item = { ...horizontal, left: { ...A, digest: 'sha1:a' }, right: { ...B, digest: 'sha1:b' }, suggestion: keepA } as PendingItem
    setup([item], { respond: command => ({ ok: false, cmd: command.cmd, code: 'stale', detail: '这两条记忆已改变或不在用，保留条目，请重新体检。' }) })
    pickDirect('新的替换旧的')
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '哪条是现在的状态？' })).getByRole('button', { name: '新的替换旧的' })) })
    expect(await screen.findByText(/这两条在体检之后改过或不在用了，这次没有处理。下次体检会重新判断。/)).toBeInTheDocument()
    expect(screen.queryByText(/建议已失效/)).toBeNull()
    expect(screen.getByText('A 是你明确说过的。')).toBeInTheDocument()
  })

  it('有建议、能交给模型时：一条全局一条项目的一对，「直接处理」里是保留 B、新的替换旧的、都保留，不算冲突、记成例外（建议的保留 A 由按建议处理做），两者融合在常用要求；「记成例外」交回卡片原位确认', async () => {
    const item = { ...horizontal, left: { ...A, digest: 'sha1:a' }, right: { ...GLOBAL_B, digest: 'sha1:b' }, suggestion: keepA } as PendingItem
    const { commands } = setup([item])
    openOther()
    const candidates = screen.getByRole('group', { name: '直接处理' })
    expect(within(candidates).getAllByRole('button').map(b => b.textContent)).toEqual(['保留 B', '新的替换旧的', '都保留，不算冲突', '记成例外'])
    expect(within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button').map(b => b.textContent)).toEqual(['两者融合', '以一条为准'])
    fireEvent.click(within(candidates).getByRole('button', { name: '记成例外' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '两条都留着，以后体检不再报它们；以后在这个项目里带入全局那条时，会注明以项目记忆为准。' })).getByRole('button', { name: '记成例外' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-h', verdict: 'exception' }])
  })
})

describe('垂直冲突：「都保留」拆成「都保留，不算冲突」和「记成例外」', () => {
  const V = memory({ id: 'v', content: '用 npm。', digest: 'sha1:v', updatedAt: 333 })
  // 全局记忆对某个项目的指令文件：只有这种组合记成例外才有效果（同横向的一条全局一条项目）
  const globalVertical = { ...vertical, memory: memory({ id: 'v', content: '用 npm。', scope: 'global', workspacePath: undefined, filePath: '/m/global/v.md' }), ruleOwner: { kind: 'workspace', workspacePath: '/w/app' } } as PendingItem
  const verticalCard = () => (screen.getByText(vertical.summary).closest('.pm-pending-item') as HTMLElement)
  /** 展开垂直冲突卡的「其他处理」，返回「直接处理」那一排。 */
  const verticalRow = () => {
    openOther(verticalCard())
    return within(verticalCard()).getByRole('group', { name: '直接处理' })
  }

  it('直接处理一排（项目记忆）：以文件为准，删除这条、都保留，不算冲突；没有「记成例外」「新的替换旧的」', () => {
    setup([vertical])
    expect(labelsOf(verticalRow())).toEqual(['以文件为准，删除这条', '都保留，不算冲突'])
    for (const label of ['记成例外', '新的替换旧的']) expect(within(verticalCard()).queryByRole('button', { name: label })).toBeNull()
  })

  it.each([
    ['全局记忆对项目指令文件', globalVertical, ['以文件为准，删除这条', '都保留，不算冲突', '记成例外']],
    ['全局记忆对全局指令文件', { ...globalVertical, ruleOwner: { kind: 'global' } } as PendingItem, ['以文件为准，删除这条', '都保留，不算冲突']],
    ['项目记忆对项目指令文件', { ...vertical, ruleOwner: { kind: 'workspace', workspacePath: '/w/app' } } as PendingItem, ['以文件为准，删除这条', '都保留，不算冲突']],
    ['全局记忆、旧条目没有归属', { ...globalVertical, ruleOwner: undefined } as PendingItem, ['以文件为准，删除这条', '都保留，不算冲突']],
  ] as const)('直接处理一排（%s）：只有全局记忆对项目指令文件时末尾多「记成例外」', (_label, item, labels) => {
    setup([item])
    expect(labelsOf(verticalRow())).toEqual(labels)
  })

  it.each([
    ['都保留，不算冲突', vertical, '这条记忆和指令文件都留着，以后体检不再报它们。', 'not-conflict', '已标为不冲突'],
    ['记成例外', globalVertical, '这条记忆和指令文件都留着，以后体检不再报它们；以后在这个项目里带入这条记忆时，会注明以指令文件为准。', 'exception', '已记成例外'],
  ] as const)('「%s」原位确认后发对应裁决；问句和结果写这条记忆和指令文件，带撤销', async (label, item, question, verdict, chip) => {
    const { commands } = setup([item])
    fireEvent.click(within(verticalRow()).getByRole('button', { name: label }))
    expect(commands()).toEqual([])
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: question })).getByRole('button', { name: label })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-v', verdict }])
    expect(await screen.findByText(chip)).toBeInTheDocument()
    expect(screen.getByText('这条记忆和指令文件都留着；它们都不变时，体检不再报。')).toBeInTheDocument()
    expect(screen.queryByText(/两条|这一对/)).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '撤销' })) })
    expect(commands().at(-1)).toEqual({ cmd: 'undo', decisionId: 'd-v' })
  })

  it('能交给模型时「其他处理」的直接处理（项目记忆）：以文件为准，删除这条、都保留，不算冲突，改写这条记忆、限定适用范围在常用要求；「都保留，不算冲突」交回卡片原位确认', async () => {
    const { commands } = setup([{ ...vertical, memory: V, noSuggestion: { code: 'not-generated' } } as PendingItem])
    openOther()
    const candidates = screen.getByRole('group', { name: '直接处理' })
    expect(within(candidates).getAllByRole('button').map(b => b.textContent)).toEqual(['以文件为准，删除这条', '都保留，不算冲突'])
    expect(within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button').map(b => b.textContent)).toEqual(['改写这条记忆', '限定适用范围'])
    fireEvent.click(within(candidates).getByRole('button', { name: '都保留，不算冲突' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '这条记忆和指令文件都留着，以后体检不再报它们。' })).getByRole('button', { name: '都保留，不算冲突' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-v', verdict: 'not-conflict' }])
  })
})

describe('同一条目换了种类', () => {
  const conflictSameId = (): PendingItem => ({ ...horizontal, decisionId: 'd-m' }) as PendingItem
  // 同一范围的一对、卡上没有版本：直接处理四个
  const SAME_SCOPE_DIRECT = ['保留 A', '保留 B', '新的替换旧的', '都保留，不算冲突']

  it('漏记的变化点了「不再提醒」、视图刷掉它之后，同一 id 又挂出冲突：结果卡让位，新冲突的直接处理照常出', async () => {
    const { gateway } = setup([missed])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '不再提醒' })) })
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(conflictSameId())) })
    expect(screen.queryByText('这几条都不变时不再提醒。')).toBeNull()
    expect(labelsOf(conflictRow())).toEqual(SAME_SCOPE_DIRECT)
  })

  it('命令刚成功、视图还没刷新时仍是旧的那条：结果卡留着，旧卡不回来', async () => {
    const { gateway } = setup([missed])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '不再提醒' })) })
    expect(await screen.findByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    act(() => { gateway.setView('pending', view(missed)) })
    expect(screen.getByText('这几条都不变时不再提醒。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '新的替换旧的' })).toBeNull()
  })

  it('旧种类的命令迟到成功时，视图里已经是同一 id 的新种类：新卡留着，不被旧结果遮住', async () => {
    let finish: (result: MemoryCommandResult) => void = () => {}
    const { gateway, commands } = setup([missed], { respond: () => new Promise<MemoryCommandResult>((resolve) => { finish = resolve }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '不再提醒' })) })
    expect(commands()).toEqual([{ cmd: 'resolve', decisionId: 'd-m', verdict: 'dismiss' }])
    act(() => { gateway.setView('pending', view(conflictSameId())) })
    await act(async () => { finish({ ok: true, cmd: 'resolve', decisionId: 'd-m' }) })
    expect(screen.queryByText('这几条都不变时不再提醒。')).toBeNull()
    expect(labelsOf(conflictRow())).toEqual(SAME_SCOPE_DIRECT)
  })

  it('冲突卡上写了一半的补充要求：体检把这一对改判成漏记的变化后换成新种类的卡，原来的草稿不带过去，改判回冲突时也不再出现', () => {
    const conflict = { ...horizontal, left: { ...A, digest: 'sha1:a' }, right: { ...B, digest: 'sha1:b' }, suggestion: keepA } as PendingItem
    const { gateway } = setup([conflict])
    openOther()
    fireEvent.change(screen.getByRole('textbox', { name: '想怎么处理这两条？' }), { target: { value: '写了一半的要求' } })
    expect(screen.getByDisplayValue('写了一半的要求')).toBeInTheDocument()

    const changed: PendingItem = { kind: 'missed-change', level: 'advice', decisionId: 'd-h', firstSeenAt: 1, summary: '数据库准备方式变过', left: A, right: B, current: 'b' }
    act(() => { gateway.setView('pending', view(changed)) })
    expect(cardOfTitle('漏记了一次变化')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '想怎么处理这两条？' })).toBeNull()
    expect(screen.queryByDisplayValue('写了一半的要求')).toBeNull()
    expect(screen.queryByRole('heading', { level: 3, name: horizontal.summary })).toBeNull()

    act(() => { gateway.setView('pending', view(conflict)) })
    expect(rowLabels(conflictCard())).toEqual(['其他处理', '按建议处理'])
    expect(screen.queryByRole('textbox', { name: '想怎么处理这两条？' })).toBeNull()
    expect(screen.queryByDisplayValue('写了一半的要求')).toBeNull()
  })
})

describe('用新的替换旧的：说法对含密钥的旧条目也成立', () => {
  const DAY = 86_400_000
  const held: Item<'important-pending'> = {
    kind: 'important-pending', level: 'your-call', decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: OLD, right: NEW,
    scopes: [{ kind: 'workspace', workspacePath: '/w/app' }], fromKind: 'conflict', cause: 'important', verdicts: ['adopt', 'as-versions'],
    proposal: { change: 'state-change', newerId: 'new', reason: '后一条是改端口之后记的', excerpts: [] },
  }
  const conflict = { ...horizontal, left: { ...A, createdAt: NOW - 5 * DAY }, right: { ...B, createdAt: NOW - DAY } } as PendingItem
  type Labels = Record<LocaleKey, string>
  /** 按建议处理：漏记的变化带了建议留作当前的那条、梦境方案是并成版本，都一步做完。 */
  const apply = (l: Labels) => act(async () => { fireEvent.click(screen.getByRole('button', { name: l['pending.unified.apply'] })) })
  /** 冲突卡：其他处理 › 直接处理 › 新的替换旧的，再在选哪条的面板里确认（默认后记下的那条）。 */
  const replaceInConflict = async (l: Labels) => {
    fireEvent.click(screen.getByRole('button', { name: l['pending.unified.other'] }))
    fireEvent.click(within(screen.getByRole('group', { name: l['pending.unified.direct'] })).getByRole('button', { name: l['pending.conflict.asVersions'] }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: l['pending.versions.pick'] })).getByRole('button', { name: l['pending.conflict.asVersions'] })) })
  }
  /** 保留期只放在待处理视图上；全部记忆视图按 library 给（缺省缺失），结果卡的天数不能跟着它变。 */
  function withRetention(item: PendingItem, days: number, locale: Labels, library: ViewState<LibraryView> = { status: 'missing' }) {
    const gateway = createFakeGateway({
      session: SESSION, config,
      views: { pending: { ...view(item), retentionMs: days * DAY }, health: scannedHealth(NOW), library },
    })
    render(<PanelShell gateway={gateway} t={createTranslator(locale)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
  }

  describe.each([
    ['读取出错', { status: 'error', message: '读不出' }],
    ['缺失', { status: 'missing' }],
    ['版本过旧', { status: 'outdated' }],
  ] as const)('全部记忆视图%s、待处理视图带的保留期是 7 天', (_state, library) => {
    it.each([
      ['漏记的变化', missed, apply, '「port-8200」替换了「port-8100」。「port-8100」不再带入对话，7 天内可在「最近删除」恢复。'],
      ['矛盾', conflict, replaceInConflict, '按你的选择处理。「mock-db-in-tests」替换了「postgres-in-tests」。「postgres-in-tests」不再带入对话，7 天内可在「最近删除」恢复。'],
      ['梦境方案', held, apply, '「port-8200」替换了「port-8100」。「port-8100」不再带入对话，7 天内可在「最近删除」恢复。'],
    ] as const)('%s卡用新的替换旧的：结果说明写谁替换了谁、旧的不再带入对话、7 天内可在最近删除恢复', async (_label, item, replace, body) => {
      withRetention(item, 7, zh, library)
      await replace(zh)
      expect(await screen.findByText(body)).toBeInTheDocument()
      expect(screen.queryByText(/历史版本/)).toBeNull()
    })
  })

  it.each([
    ['漏记的变化', missed, apply, '“port-8200” replaced “port-8100”. “port-8100” is no longer brought into conversations and can be restored from Recently deleted for 1 day.'],
    ['矛盾', conflict, replaceInConflict, 'Done as you chose. “mock-db-in-tests” replaced “postgres-in-tests”. “postgres-in-tests” is no longer brought into conversations and can be restored from Recently deleted for 1 day.'],
    ['梦境方案', held, apply, '“port-8200” replaced “port-8100”. “port-8100” is no longer brought into conversations and can be restored from Recently deleted for 1 day.'],
  ] as const)('英文界面、待处理视图带的保留期是 1 天：%s卡的结果说明用单数 for 1 day', async (_label, item, replace, body) => {
    withRetention(item, 1, en)
    await replace(en)
    expect(await screen.findByText(body)).toBeInTheDocument()
  })

  it.each([
    ['漏记的变化', { ...missed, left: null, isMemberUnlocated: true }, 'new', zh, 7, '旧的那条不再带入对话，7 天内可在「最近删除」恢复。'],
    ['矛盾', { ...conflict, left: null, isMemberUnlocated: true }, 'b', zh, 7, '按你的选择处理。旧的那条不再带入对话，7 天内可在「最近删除」恢复。'],
    ['漏记的变化（英文、保留 1 天）', { ...missed, left: null, isMemberUnlocated: true }, 'new', en, 1, 'The old one is no longer brought into conversations and can be restored from Recently deleted for 1 day.'],
    ['矛盾（英文、保留 1 天）', { ...conflict, left: null, isMemberUnlocated: true }, 'b', en, 1, 'Done as you chose. The old one is no longer brought into conversations and can be restored from Recently deleted for 1 day.'],
  ] as const)('%s卡的结果卡上其中一条读不到：结果说明不带名称，写旧的那条不再带入对话、按保留期写几天内可恢复', (_label, item, current, locale, days, body) => {
    const gateway = createFakeGateway({ session: SESSION, config })
    render(
      <PanelShell gateway={gateway} t={createTranslator(locale)}>
        <RetentionDays.Provider value={days}>
          <ResultCard item={item as PendingItem} outcome={{ kind: 'resolved', verdict: 'as-versions', current }} session={SESSION} now={NOW} typeLabel={type => type} onUndone={() => {}} onRefused={() => {}} />
        </RetentionDays.Provider>
      </PanelShell>,
    )
    expect(screen.getByText(body)).toBeInTheDocument()
  })

  it('处理完一张卡后会话没了、待处理视图变成没有会话：结果卡照常显示，天数按上一份就绪的待处理视图写（7 天，不是缺省的 14 天）', async () => {
    function Tab() {
      return <PendingTab nav={createNavStore()} session={useGateway().useSession('/w/app')} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} />
    }
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: { ...view(conflict), retentionMs: 7 * DAY }, health: scannedHealth(NOW) } })
    render(<PanelShell gateway={gateway} t={createTranslator(zh)}><Tab /></PanelShell>)
    await replaceInConflict(zh)
    const body = '按你的选择处理。「mock-db-in-tests」替换了「postgres-in-tests」。「postgres-in-tests」不再带入对话，7 天内可在「最近删除」恢复。'
    expect(await screen.findByText(body)).toBeInTheDocument()
    act(() => { gateway.setSession({ kind: 'none' }) })
    expect(screen.getByText(body)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '撤销' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('处理完一张卡后来了新的一份就绪视图、保留期改成 30 天：结果卡上的天数跟着写 30 天', async () => {
    const gateway = createFakeGateway({ session: SESSION, config, views: { pending: { ...view(conflict), retentionMs: 7 * DAY }, health: scannedHealth(NOW) } })
    render(<PanelShell gateway={gateway} t={createTranslator(zh)}><PendingTab nav={createNavStore()} session={SESSION} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} /></PanelShell>)
    await replaceInConflict(zh)
    await screen.findByText(/7 天内可在「最近删除」恢复/)
    act(() => { gateway.setView('pending', { ...view(), retentionMs: 30 * DAY }) })
    expect(screen.getByText('按你的选择处理。「mock-db-in-tests」替换了「postgres-in-tests」。「postgres-in-tests」不再带入对话，30 天内可在「最近删除」恢复。')).toBeInTheDocument()
  })

  it.each([
    ['读取出错', (gateway: ReturnType<typeof createFakeGateway>) => { gateway.setView('pending', { status: 'error', message: '读不出' }) }],
    ['没有会话', (gateway: ReturnType<typeof createFakeGateway>) => { gateway.setSession({ kind: 'none' }) }],
  ] as const)('处理完一张卡、另一张的命令还在进行中，待处理视图变成%s：结果卡和进行中的卡都照写上一份就绪视图的 7 天，页面不报错', async (_state, breakView) => {
    function Tab() {
      return <PendingTab nav={createNavStore()} session={useGateway().useSession('/w/app')} scope={ALL_SCOPE} workspacePath="/w/app" now={NOW} />
    }
    const deleting = { ...vertical, suggestion: { id: 'sg_v', action: 'delete', reason: '指令文件是团队约定。', isSourced: false, ops: [{ kind: 'forget', memoryId: 'v' }] } } as PendingItem
    const gateway = createFakeGateway({
      session: SESSION, config,
      views: { pending: { ...view(conflict, deleting), retentionMs: 7 * DAY }, health: scannedHealth(NOW) },
      respond: c => (c.cmd === 'apply-proposal' ? new Promise<never>(() => {}) : { ok: true, cmd: c.cmd }),
    })
    render(<PanelShell gateway={gateway} t={createTranslator(zh)}><Tab /></PanelShell>)
    const inFlight = cardOfTitle(vertical.summary)
    fireEvent.click(within(inFlight).getByRole('button', { name: '按建议处理' }))
    const pair = cardOfTitle(horizontal.summary)
    fireEvent.click(within(pair).getByRole('button', { name: '其他处理' }))
    fireEvent.click(within(within(pair).getByRole('group', { name: '直接处理' })).getByRole('button', { name: '新的替换旧的' }))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '哪条是现在的状态？' })).getByRole('button', { name: '新的替换旧的' })) })
    const body = '按你的选择处理。「mock-db-in-tests」替换了「postgres-in-tests」。「postgres-in-tests」不再带入对话，7 天内可在「最近删除」恢复。'
    expect(await screen.findByText(body)).toBeInTheDocument()
    act(() => { breakView(gateway) })
    expect(screen.getByText(body)).toBeInTheDocument()
    const stillSending = cardOfTitle(vertical.summary)
    expect(within(stillSending).getByText('这条记忆进最近删除，7 天内可恢复。')).toBeInTheDocument()
  })

  it('写保留天数的卡渲染在保留天数的提供点之外：渲染直接报错，不按缺省天数写', () => {
    const gateway = createFakeGateway({ session: SESSION, config })
    const outside = () => render(
      <PanelShell gateway={gateway} t={createTranslator(zh)}>
        <ResultCard item={missed} outcome={{ kind: 'resolved', verdict: 'as-versions', current: 'new' }} session={SESSION} now={NOW} typeLabel={type => type} onUndone={() => {}} onRefused={() => {}} />
      </PanelShell>,
    )
    expect(outside).toThrow(/RetentionDays/)
    expect(screen.queryByText(/天内可在「最近删除」恢复/)).toBeNull()
  })

  it('漏记的变化没有建议时：卡底后果写另一条进最近删除、能撤销，没有密钥或像密钥的内容时才留作历史版本；选哪条的面板说明同样是条件句', () => {
    setup([{ ...missed, current: undefined } as PendingItem])
    const card = cardOfTitle('漏记了一次变化')
    expect(card.querySelector('.pm-plan-sec')?.textContent).toBe('建议：选出哪条是现在的状态。')
    expect(card.querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent).toBe('另一条进「最近删除」，不再带入对话，可以撤销；它里面没有密钥或像密钥的内容时，会留作现在那条的历史版本。')
    fireEvent.click(screen.getByRole('button', { name: '选出现在的状态' }))
    expect(within(screen.getByRole('group', { name: '哪条是现在的状态？' })).getByText('旧的那条进「最近删除」，不再带入对话，可以撤销。它里面没有密钥或像密钥的内容时，会留作新的那条的历史版本。')).toBeInTheDocument()
  })

  it('中英文案里只有梦境方案那句（两边都不含密钥时才出）无条件说并成历史版本，其余提到历史版本的都带着条件', () => {
    const unconditional = /成为它的历史版本|成了「[^」]*」的历史版本|is now an earlier version|becomes an earlier version|kept as its earlier version/
    for (const locale of [zh, en]) {
      expect(Object.entries(locale).filter(([key, text]) => key !== 'pending.held.versionLead' && unconditional.test(text)).map(([key]) => key)).toEqual([])
    }
    expect(zh['pending.versions.hint']).toContain('没有密钥或像密钥的内容时')
    expect(en['pending.versions.hint']).toBe('The old one moves to Recently deleted and is no longer brought into conversations. You can undo this. If it has no secrets or anything that looks like one, it is kept as an earlier version of the new one.')
    expect(en['pending.unified.missed.plan']).toBe('Replace “{old}” with “{current}”.')
    expect(en['pending.unified.missed.planAfter']).toBe('“{old}” moves to Recently deleted and is no longer brought into conversations. You can undo this. If it has no secrets or anything that looks like one, it is kept as an earlier version of “{current}”.')
    expect(en['deleted.cause.versions']).toBe('Deleted when replaced by “{name}”')
    expect(en['pending.unified.missed.noPlan']).toBe('Pick the one that reflects things now.')
    expect(en['pending.unified.missed.noPlanAfter']).toBe('The other moves to Recently deleted and is no longer brought into conversations. You can undo this. If it has no secrets or anything that looks like one, it is kept as an earlier version of the current one.')
  })
})
