import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, PendingItem, ReviewDraftOutcome } from '../../src/gui/contract.ts'
import { createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { pendingView, projectSwitch } from '../test-views.ts'
import { cardOfTitle, rowLabels, secret, setup, tidy, view } from './test-pending.tsx'

// 来源筛选和梦境稿的批量处理：两种来源都有时三档上方出来源筛选，卡标题后标来源；「建议关注」里全是梦境稿时可以批量采纳、忽略。

type Draft = Extract<PendingItem, { kind: 'dreams-draft' }>

const APP = { kind: 'workspace', workspacePath: '/w/app' } as const
const CREATE = '记忆梦境想新增一条记忆'
const REFINE = '记忆梦境想补充一条记忆'

const draft = (itemId: string, name: string): Draft => ({
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId, source: 'review' }, draftKind: 'create',
  runAt: NOW - 86_400_000, scopes: [APP], name, type: 'preference', summary: name, content: `${name}的正文。`, provenance: 'inferred', excerpts: [],
})
const create = draft('i1', '提交信息用英文')
const refine: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'pd_1:drill:1', source: 'drill' }, draftKind: 'refine',
  runAt: NOW - 86_400_000, scopes: [APP], name: '宿主钉版', content: '宿主钉在 0.2.2-rc.5，因为更早的版本没有右侧栏插槽。',
  target: { memoryId: 'm3', scope: APP, name: '宿主钉版', original: '宿主钉在 0.2.2-rc.5。' }, excerpts: [],
}
/** 记忆梦境核实过、改的是重要记忆所以没有直接处理的一对（需处理一档，来源是记忆梦境）。 */
const held: Extract<PendingItem, { kind: 'important-pending' }> = {
  kind: 'important-pending', level: 'your-call', decisionId: 'd-i', firstSeenAt: 1, summary: '端口从 8100 改成了 8200',
  left: memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。' }), right: memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。' }),
  scopes: [APP], fromKind: 'conflict', cause: 'important', verdicts: ['keep-left', 'keep-right', 'dismiss'],
}
const SECRET = '这条记忆里有密钥'
const HELD = '重要记忆有变化，等你定'
const TIDY = '内容过长'

const sourceTabs = () => screen.queryByRole('tablist', { name: '按来源筛选' })
const tab = (name: string) => within(sourceTabs()!).getByRole('tab', { name })
/** 档名行（建议关注）。 */
const adviceHead = () => screen.getByRole('heading', { level: 2, name: /^建议关注/ }).closest('header') as HTMLElement
/** 卡标题后的来源标记。 */
const sourceTag = (title: string) => cardOfTitle(title).querySelector('.pm-pending-source')?.textContent
/** 批量选择时这份稿的勾选框（按稿名认：同种的稿标题相同）。 */
const pickOf = (name: string) => screen.queryByRole('checkbox', { name: `选中「${name}」` })
/** 勾选框所在的那张卡。 */
const cardOfPick = (name: string) => pickOf(name)!.closest('article') as HTMLElement
/** 按稿名认的稿卡（不在选择状态时用；同种的稿标题相同，按正文认）。 */
const cardOfDraft = (name: string) => screen.getAllByRole('article').find(a => a.querySelector('.pm-pending-title') !== null && a.textContent!.includes(`${name}的正文。`))!

/** review-drafts 逐份回 outcomeOf 给的结果；其余命令照常成功。 */
const drafts = (outcomeOf: (itemId: string) => ReviewDraftOutcome) => (c: MemoryCommand): MemoryCommandResult => (c.cmd === 'review-drafts'
  ? { ok: true, cmd: c.cmd, reviewDrafts: c.items.map(i => ({ decisionId: i.decisionId, itemId: i.itemId, outcome: outcomeOf(i.itemId), ...(outcomeOf(i.itemId) === 'adopted' ? { receiptOp: `op-${i.itemId}`, memoryId: `m-${i.itemId}` } : {}) })) }
  : { ok: true, cmd: c.cmd })

describe('待处理：来源筛选', () => {
  it('两种来源的事都有：三档上方出「全部 / 记忆体检 / 记忆梦境」，各带三档合计的件数，默认选「全部」；卡标题后标来源', () => {
    setup([secret, held, tidy, create, refine])
    expect(within(sourceTabs()!).getAllByRole('tab').map(t => t.textContent)).toEqual(['全部 5', '记忆体检 2', '记忆梦境 3'])
    expect(tab('全部 5')).toHaveAttribute('aria-selected', 'true')
    expect(sourceTag(SECRET)).toBe('体检')
    expect(sourceTag(TIDY)).toBe('体检')
    expect(sourceTag(HELD)).toBe('记忆梦境')
    expect(sourceTag(CREATE)).toBe('记忆梦境')
  })

  it('选「记忆梦境」只列梦境交来的事（重要、等你定和稿），选「记忆体检」只列体检发现的；档名后的件数跟着变', () => {
    setup([secret, held, tidy, create, refine])
    fireEvent.click(tab('记忆梦境 3'))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([HELD, CREATE, REFINE])
    expect(adviceHead()).toHaveTextContent('建议关注 2')
    fireEvent.click(tab('记忆体检 2'))
    expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([SECRET, TIDY])
    expect(adviceHead()).toHaveTextContent('建议关注 1')
  })

  it('筛着「记忆梦境」时从别处跳到「严重」一档：回到「全部」，焦点落在严重的档名上', () => {
    const nav = createNavStore()
    setup([secret, create], {}, nav)
    fireEvent.click(tab('记忆梦境 1'))
    act(() => { nav.update({ view: 'todo', level: 'must-fix' }) })
    expect(screen.getByRole('heading', { level: 2, name: /^严重/ })).toHaveFocus()
  })

  it('筛到「记忆体检」或「记忆梦境」后卡上不标来源，回到「全部」再标', () => {
    setup([secret, held, tidy, create, refine])
    fireEvent.click(tab('记忆梦境 3'))
    for (const title of [HELD, CREATE, REFINE]) expect(sourceTag(title)).toBeUndefined()
    fireEvent.click(tab('记忆体检 2'))
    for (const title of [SECRET, TIDY]) expect(sourceTag(title)).toBeUndefined()
    fireEvent.click(tab('全部 5'))
    expect(sourceTag(TIDY)).toBe('体检')
    expect(sourceTag(CREATE)).toBe('记忆梦境')
  })

  describe('工作区的切换卡', () => {
    const SWITCH = '这个文件夹以前留下了一份记忆，要切换吗？'
    const withCard = (...items: PendingItem[]) => setup([], { views: { pending: pendingView({ items, extraItems: [projectSwitch()] }) } })

    it('和别的来源一起时多一项「工作区」，没有的来源不列；卡标题后标「工作区」，筛到它时只剩这张卡', () => {
      withCard(secret, tidy)
      expect(within(sourceTabs()!).getAllByRole('tab').map(t => t.textContent)).toEqual(['全部 3', '记忆体检 2', '工作区 1'])
      expect(sourceTag(SWITCH)).toBe('工作区')
      fireEvent.click(tab('工作区 1'))
      expect(screen.getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual([SWITCH])
      expect(sourceTag(SWITCH)).toBeUndefined()
    })

    it('三种来源都有：依次是体检、梦境、工作区', () => {
      withCard(secret, create)
      expect(within(sourceTabs()!).getAllByRole('tab').map(t => t.textContent)).toEqual(['全部 3', '记忆体检 1', '记忆梦境 1', '工作区 1'])
    })

    it('筛着「工作区」把卡处理掉、还剩两种来源：回到「全部」，结果行还在', async () => {
      const { gateway } = withCard(secret, create)
      fireEvent.click(tab('工作区 1'))
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '切换' })) })
      act(() => { gateway.setView('pending', pendingView({ items: [secret, create] })) })
      expect(within(sourceTabs()!).getAllByRole('tab').map(t => [t.textContent, t.getAttribute('aria-selected')])).toEqual([['全部 2', 'true'], ['记忆体检 1', 'false'], ['记忆梦境 1', 'false']])
      expect(screen.getByRole('article', { name: SWITCH })).toHaveTextContent('已经切换')
      expect(cardOfTitle(SECRET)).toBeInTheDocument()
    })

    it('只有切换卡：不出来源筛选，卡上不标来源', () => {
      withCard()
      expect(sourceTabs()).toBeNull()
      expect(sourceTag(SWITCH)).toBeUndefined()
    })

    it('和梦境稿一起：「全部」里不出批量选择，筛到「记忆梦境」才出', () => {
      withCard(create)
      const selectAll = () => within(adviceHead()).queryByRole('button', { name: '全选' })
      expect(selectAll()).toBeNull()
      fireEvent.click(tab('记忆梦境 1'))
      expect(selectAll()).toBeInTheDocument()
    })
  })

  it('只有一种来源：不出来源筛选，卡上也不标来源', () => {
    const { unmount } = setup([secret, tidy])
    expect(sourceTabs()).toBeNull()
    expect(sourceTag(SECRET)).toBeUndefined()
    unmount()
    setup([held, create])
    expect(sourceTabs()).toBeNull()
    expect(sourceTag(CREATE)).toBeUndefined()
  })
})

describe('待处理：梦境稿的批量处理', () => {
  const selectAll = () => within(adviceHead()).queryByRole('button', { name: '全选' })
  const third = draft('i3', '第三份')
  const stale = (id: string): PendingItem => ({ kind: 'advice', level: 'advice', type: 'stale', memories: [memory({ id })] })
  const confirmedPair = (): MemoryCommandResult => ({ ok: true, cmd: 'confirm-memories', confirmMemories: [
    { memoryId: 's1', outcome: 'confirmed' }, { memoryId: 's2', outcome: 'confirmed' },
  ] })

  it('严重档有体检项、建议关注只有梦境稿时，全部来源下既不出全选也不出批量确认', () => {
    setup([secret, create, refine])
    expect(selectAll()).toBeNull()
    expect(within(adviceHead()).queryByRole('button', { name: '批量确认' })).toBeNull()
    fireEvent.click(tab('记忆梦境 2'))
    expect(selectAll()).toBeInTheDocument()
  })

  it('批量确认切换来源就退出选择，梦境稿与体检卡互不带入勾选状态', () => {
    setup([stale('s1'), stale('s2'), create, refine])
    const batch = () => within(adviceHead()).getByRole('button', { name: '批量确认' })
    fireEvent.click(batch())
    expect(screen.getAllByRole('checkbox')).toHaveLength(2)
    expect(within(cardOfTitle(CREATE)).queryByRole('checkbox')).toBeNull()
    fireEvent.click(tab('记忆体检 2'))
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(batch())
    fireEvent.click(tab('记忆梦境 2'))
    expect(screen.queryByRole('checkbox')).toBeNull()
    fireEvent.click(selectAll()!)
    expect(pickOf(create.name!)).toBeChecked()
    fireEvent.click(tab('全部 4'))
    expect(screen.queryByRole('checkbox')).toBeNull()
    expect(batch()).toBeInTheDocument()
  })

  it('批量确认后筛到记忆梦境，只列梦境稿，切回全部仍能核对确认结果', async () => {
    const { gateway } = setup([stale('s1'), stale('s2'), tidy, create], { respond: confirmedPair })
    fireEvent.click(screen.getByRole('button', { name: '批量确认' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认仍然有效' })) })
    act(() => { gateway.setView('pending', view(tidy, create)) })
    fireEvent.click(tab('记忆梦境 1'))
    expect(screen.getAllByRole('article')).toEqual([cardOfTitle(CREATE)])
    expect(selectAll()).toBeInTheDocument()
    fireEvent.click(tab('全部 2'))
    expect(screen.getAllByText('已确认仍然有效')).toHaveLength(2)
  })

  it('筛到梦境后只剩体检来源，批量确认两条仍保留结果和汇总', async () => {
    const items = [stale('s1'), stale('s2')]
    const { gateway } = setup([...items, create], { respond: confirmedPair })
    fireEvent.click(tab('记忆梦境 1'))
    act(() => { gateway.setView('pending', view(...items)) })
    fireEvent.click(screen.getByRole('button', { name: '批量确认' }))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '确认仍然有效' })) })
    act(() => { gateway.setView('pending', view()) })
    expect(screen.getByText('确认了 2 条。')).toBeInTheDocument()
    expect(screen.getAllByText('已确认仍然有效')).toHaveLength(2)
  })

  it('来源是「全部」或「记忆体检」时「建议关注」不出「全选」；筛到「记忆梦境」才出', () => {
    setup([tidy, create, refine])
    expect(selectAll()).toBeNull()
    fireEvent.click(tab('记忆体检 1'))
    expect(selectAll()).toBeNull()
    fireEvent.click(tab('记忆梦境 2'))
    expect(selectAll()).not.toBeNull()
  })

  it('选择中换到别的来源再回来：选择已退出，回到「全选」', () => {
    setup([tidy, create, refine])
    fireEvent.click(tab('记忆梦境 2'))
    fireEvent.click(selectAll()!)
    fireEvent.click(tab('全部 3'))
    fireEvent.click(tab('记忆梦境 2'))
    expect(selectAll()).not.toBeNull()
    expect(pickOf(create.name!)).toBeNull()
  })

  it('这个范围只有梦境来源（没有来源筛选）：「建议关注」也出「全选」', () => {
    setup([held, create, refine])
    expect(selectAll()).not.toBeNull()
  })

  it('点「全选」：稿卡的图标位换成勾选框、都勾上，档名行换成「已选 N 份 · 取消 · 忽略所选 · 采纳所选」；勾掉一份数字跟着变；只有稿卡能选，卡上自己的按钮照常在', () => {
    setup([held, create, refine])
    fireEvent.click(selectAll()!)
    for (const name of [create.name!, '宿主钉版']) {
      expect(pickOf(name)).toBeChecked()
      expect(cardOfPick(name).querySelector('.pm-pending-head .pm-marker')).toBeNull()
    }
    expect(within(cardOfTitle(HELD)).queryByRole('checkbox')).toBeNull()
    const head = adviceHead()
    expect(within(head).getByText('已选 2 份')).toBeInTheDocument()
    expect(within(head).getAllByRole('button').map(b => b.textContent)).toEqual(['取消', '忽略所选', '采纳所选'])
    expect(within(head).getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(pickOf('宿主钉版')!)
    expect(within(adviceHead()).getByText('已选 1 份')).toBeInTheDocument()
    expect(rowLabels(cardOfPick(create.name!))).toEqual(['其他处理', '按建议处理'])
  })

  it('选择状态下稿卡底按钮左边的后果说明照常显示', () => {
    const near: Draft = { ...draft('i4', '分支命名'), provenance: 'stated', related: { memoryId: 'm7', scope: APP, relation: 'near', name: '提交规范' } }
    setup([near, refine])
    fireEvent.click(selectAll()!)
    expect(pickOf('分支命名')).toBeChecked()
    expect(cardOfPick('分支命名').querySelector('.pm-unified-actions > .pm-unified-consequence')).toHaveTextContent('采纳后两条都在，之后由记忆梦境或体检处理。')
  })

  it('选择状态下「忽略所选」「采纳所选」和卡底按钮同尺寸，不用小号', () => {
    setup([create, refine])
    fireEvent.click(selectAll()!)
    for (const name of ['忽略所选', '采纳所选']) expect(within(adviceHead()).getByRole('button', { name })).not.toHaveClass('pm-btn--sm')
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略所选' }))
    expect(within(adviceHead()).getByRole('button', { name: '忽略' })).not.toHaveClass('pm-btn--sm')
  })

  it('「取消」：退出选择，勾选框换回档位图标，焦点回到「全选」', () => {
    setup([create, refine])
    fireEvent.click(selectAll()!)
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '取消' }))
    expect(pickOf(create.name!)).toBeNull()
    expect(cardOfTitle(CREATE).querySelector('.pm-pending-head .pm-marker')).not.toBeNull()
    expect(selectAll()).toHaveFocus()
  })

  it('选择状态下「建议关注」超过 5 份也全部露出', () => {
    setup(Array.from({ length: 7 }, (_, i) => draft(`i${i}`, `稿 ${i}`)))
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(5)
    fireEvent.click(selectAll()!)
    expect(screen.getAllByRole('checkbox')).toHaveLength(7)
  })

  it('采纳所选：一次发一条 review-drafts 带勾上的稿；做成的在原位收成「已采纳」结果行（可撤销），档名行写这次的汇总', async () => {
    const { commands, gateway } = setup([create, refine, third], { respond: drafts(id => (id === 'i3' ? 'failed' : 'adopted')) })
    fireEvent.click(selectAll()!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [create.ref, refine.ref, third.ref] })
    act(() => { gateway.setView('pending', view(third)) })
    const results = [...document.querySelectorAll<HTMLElement>('.pm-pending-item--result')]
    expect(results.map(r => r.querySelector('.pm-result-title')?.textContent)).toEqual(['已采纳', '已采纳'])
    expect(within(results[0]!).getByRole('button', { name: '撤销' })).toBeInTheDocument()
    expect(adviceHead()).toHaveTextContent('采纳了 2 份；1 份没处理成，可以再试。')
  })

  it('批量处理完退出选择：勾选框换回档位图标，档名行写这次的汇总、右侧回到「全选」，焦点落在「全选」', async () => {
    const { gateway } = setup([create, refine, third], { respond: drafts(id => (id === 'i3' ? 'failed' : 'adopted')) })
    fireEvent.click(selectAll()!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(third)) })
    expect(screen.queryAllByRole('checkbox')).toEqual([])
    expect(cardOfDraft('第三份').querySelector('.pm-pending-head .pm-marker')).not.toBeNull()
    expect(within(adviceHead()).getByRole('status')).toHaveTextContent('采纳了 2 份；1 份没处理成，可以再试。')
    expect(within(adviceHead()).getAllByRole('button').map(b => b.textContent)).toEqual(['全选'])
    expect(selectAll()).toHaveFocus()
  })

  it('批量处理一份都没采纳、忽略（都已在别处处理或没处理成）：汇总直接从份数说起，不以分号开头，后一段用分号接', async () => {
    const { gateway } = setup([create, refine], { respond: drafts(id => (id === 'i1' ? 'stale' : 'failed')) })
    fireEvent.click(selectAll()!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(create, refine)) })
    expect(within(adviceHead()).getByRole('status')).toHaveTextContent(/^1 份已在别处处理，没动；1 份没处理成，可以再试。$/)
  })

  it('批量处理完稿都处理掉了（没有能再选的）：档名行照样写汇总，不出「全选」', async () => {
    setup([create, refine], { respond: drafts(() => 'dismissed') })
    fireEvent.click(selectAll()!)
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略所选' }))
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略' })) })
    expect(within(adviceHead()).getByRole('status')).toHaveTextContent(/^忽略了 2 份。$/)
    expect(selectAll()).toBeNull()
  })

  it.each([
    ['单独忽略', '忽略'],
    ['单独采纳', '按建议处理'],
  ] as const)('批量处理之后%s同一档里的一份稿：档名行收起上次批量的汇总', async (_label, button) => {
    const { gateway } = setup([create, refine, third], { respond: c => drafts(() => (c.cmd === 'review-drafts' && c.action === 'dismiss' ? 'dismissed' : 'adopted'))(c) })
    fireEvent.click(selectAll()!)
    fireEvent.click(pickOf('第三份')!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(third)) })
    expect(adviceHead()).toHaveTextContent('采纳了 2 份。')
    await act(async () => { fireEvent.click(within(cardOfDraft('第三份')).getByRole('button', { name: button })) })
    expect(adviceHead()).not.toHaveTextContent('采纳了')
    expect(within(adviceHead()).queryByRole('status')).toBeNull()
  })

  it('批量处理之后撤销其中一份的采纳：档名行收起上次批量的汇总', async () => {
    const { gateway } = setup([create, refine, third], { respond: drafts(() => 'adopted') })
    fireEvent.click(selectAll()!)
    fireEvent.click(pickOf('第三份')!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(third)) })
    expect(adviceHead()).toHaveTextContent('采纳了 2 份。')
    const result = document.querySelector<HTMLElement>('.pm-pending-item--result')!
    await act(async () => { fireEvent.click(within(result).getByRole('button', { name: '撤销' })) })
    expect(result).toHaveTextContent('已撤销')
    expect(adviceHead()).not.toHaveTextContent('采纳了')
  })

  it('批量采纳没做成的稿卡留在原处，卡上写原因（同单张采纳）：没处理成的写再试一次、按钮照常；要补充的那条改过的只剩「忽略」；这张卡再单独发命令时原因收起', async () => {
    let calls = 0
    const { gateway } = setup([third, refine], {
      respond: (c) => { calls += 1; return drafts(id => (calls > 1 ? 'stale' : id === 'i3' ? 'failed' : 'stale'))(c) },
    })
    fireEvent.click(selectAll()!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(third, refine)) })
    const thirdCard = () => cardOfDraft('第三份')
    expect(thirdCard()).toHaveTextContent('没处理成，再试一次。')
    expect(rowLabels(thirdCard())).toEqual(['其他处理', '按建议处理'])
    expect(cardOfTitle(REFINE)).toHaveTextContent('「宿主钉版」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。')
    expect(rowLabels(cardOfTitle(REFINE))).toEqual([])
    await act(async () => { fireEvent.click(within(thirdCard()).getByRole('button', { name: '按建议处理' })) })
    expect(thirdCard()).not.toHaveTextContent('没处理成，再试一次。')
    expect(thirdCard()).toHaveTextContent('这份稿刚在别处处理过')
  })

  it('同一次运行里回看补记的稿和下钻的稿 id 相同：逐份结果按命令里的先后对上，不互相顶替', async () => {
    const review = { ...create, ref: { decisionId: 'pd_1', itemId: 'x', source: 'review' as const } }
    const drill = { ...refine, ref: { decisionId: 'pd_1', itemId: 'x', source: 'drill' as const } }
    const { gateway } = setup([review, drill], {
      respond: c => (c.cmd === 'review-drafts'
        ? { ok: true, cmd: c.cmd, reviewDrafts: c.items.map(i => ({ decisionId: i.decisionId, itemId: i.itemId, ...(i.source === 'drill' ? { outcome: 'stale' as const } : { outcome: 'adopted' as const, receiptOp: 'op-x', memoryId: 'm-x' }) })) }
        : { ok: true, cmd: c.cmd }),
    })
    fireEvent.click(selectAll()!)
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '采纳所选' })) })
    act(() => { gateway.setView('pending', view(drill)) })
    expect([...document.querySelectorAll('.pm-pending-item--result')]).toHaveLength(1)
    expect(cardOfTitle(REFINE)).toHaveTextContent('「宿主钉版」在这份稿之后改过')
  })

  it('忽略所选：先在档名行原位确认，确认后发忽略；取消确认什么都不发', async () => {
    const { commands } = setup([create, refine], { respond: drafts(() => 'dismissed') })
    fireEvent.click(selectAll()!)
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略所选' }))
    expect(adviceHead()).toHaveTextContent('忽略这 2 份稿？忽略后不能找回。')
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '取消' }))
    expect(commands().filter(c => c.cmd === 'review-drafts')).toEqual([])
    expect(within(adviceHead()).getByRole('button', { name: '忽略所选' })).toHaveFocus()
    fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略所选' }))
    await act(async () => { fireEvent.click(within(adviceHead()).getByRole('button', { name: '忽略' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [create.ref, refine.ref] })
    expect(within(adviceHead()).getByRole('status')).toHaveTextContent(/^忽略了 2 份。$/)
  })

  it('一次最多 100 份：勾上超过 100 份时写明上限，两个批量按钮不可用', () => {
    setup(Array.from({ length: 101 }, (_, i) => draft(`i${i}`, `稿 ${i}`)))
    fireEvent.click(selectAll()!)
    expect(adviceHead()).toHaveTextContent('已选 101 份 · 一次最多处理 100 份')
    for (const name of ['忽略所选', '采纳所选']) expect(within(adviceHead()).getByRole('button', { name })).toHaveAttribute('aria-disabled', 'true')
  })
})
