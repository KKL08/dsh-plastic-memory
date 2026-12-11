// 等你看的稿：稿卡的写法、各种结果、选择模式。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { MemoryCommand, MemoryCommandResult } from '../../src/gui/contract.ts'
import { useGateway } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { createNavStore } from '../nav.ts'
import { gatewayWithViews } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { DraftCards } from './DraftCards.tsx'
import { useDreamsReport } from './report.ts'
import { APP, BLOG, GLOBAL, NOW, checkups, draftItem, drillOf, proposal, renderDreams, reportResult, reviewOf, run, type Proposal } from './test-fixtures.tsx'

const block = () => screen.getByRole('region', { name: '等你看的稿' })
const cards = () => within(block()).getAllByRole('article')
const cardOf = (text: string) => cards().find(c => c.textContent?.includes(text))!

/** 一次运行带这些稿。 */
const withDrafts = (...items: ReturnType<typeof draftItem>[]) => reportResult([run({ review: reviewOf(items), names: { m_old: '提交信息格式' } })])

/** review-drafts 按 items 逐份回 outcome。 */
const drafts = (outcome: (itemId: string) => NonNullable<Extract<MemoryCommandResult, { ok: true }>['reviewDrafts']>[number]['outcome'], extra: Partial<{ memoryId: string; receiptOp: string }> = {}) =>
  (c: MemoryCommand): MemoryCommandResult | undefined => c.cmd !== 'review-drafts' ? undefined : {
    ok: true, cmd: 'review-drafts',
    reviewDrafts: c.items.map(i => ({ decisionId: i.decisionId, itemId: i.itemId, outcome: outcome(i.itemId), ...(outcome(i.itemId) === 'adopted' ? extra : {}) })),
  }

describe('稿卡', () => {
  it('推断的稿：卡片写正文、类型和来源，建议区说推断所以没直接写，依据行写原话和会话', async () => {
    renderDreams({ report: withDrafts(draftItem({ kind: 'inferred' })) })
    const card = await screen.findByRole('article')
    expect(card).toHaveTextContent('用户要求提交信息一律用英文写。')
    expect(card).toHaveTextContent('行为偏好')
    expect(card).toHaveTextContent('模型从对话里推断出来的，所以没有直接写入。采纳后新建这条记忆。')
    expect(card).toHaveTextContent('依据是你的原话：「以后 commit 都用英文」')
    expect(card).toHaveTextContent('重构 runner')
    expect(card).not.toHaveTextContent('已证实')
  })

  it('原话但和已有的矛盾、接近：点名那一条；补出处的稿说内容不变；全局候选补一句', async () => {
    renderDreams({
      report: withDrafts(
        draftItem({ id: 'a', target: { memoryId: 'm_old', relation: 'conflict' } }),
        draftItem({ id: 'b', target: { memoryId: 'm_old', relation: 'unsure' }, draft: { ...draftItem().draft!, content: '第二份' } }),
        draftItem({ id: 'c', draft: { ...draftItem().draft!, content: '第三份', adopt: { kind: 'corroborate', memoryId: 'm_old' } } }),
        draftItem({ id: 'd', draft: { ...draftItem().draft!, content: '第四份', isGlobalCandidate: true } }),
      ),
    })
    await screen.findAllByRole('article')
    expect(cardOf('用户要求')).toHaveTextContent('依据是你的原话，但和「提交信息格式」说法不同，所以交给你定。')
    expect(cardOf('第二份')).toHaveTextContent('依据是你的原话，但和「提交信息格式」很接近，所以交给你定。')
    expect(cardOf('第三份')).toHaveTextContent('这句话支持已有的「提交信息格式」。采纳后给它补上这次对话的出处，内容不变。')
    expect(cardOf('第四份')).toHaveTextContent('看起来适合所有项目，采纳后仍记在本项目，之后可以提升为全局。')
  })

  it('稿的名称写在卡上（不只在读屏标签里）', async () => {
    renderDreams({ report: withDrafts(draftItem()) })
    const card = await screen.findByRole('article')
    expect(within(card).getByText('提交信息用英文')).toBeVisible()
  })

  it('补出处的目标是全局记忆：按报告给的全局那条的名字，写明会改的是全局那条；名称表里没有它也不说已不在', async () => {
    renderDreams({ report: reportResult([run({ names: {}, review: reviewOf([draftItem({ draft: { ...draftItem().draft!, adopt: { kind: 'corroborate', memoryId: 'm_g', scope: GLOBAL, name: '全局那条' } } })]) })]) })
    const card = await screen.findByRole('article')
    expect(card).toHaveTextContent('这句话支持全局记忆「全局那条」。采纳后给全局那条补上这次对话的出处，内容不变。')
    expect(card).not.toHaveTextContent('一条已不在的记忆')
  })

  it('补出处的目标是全局记忆但名字读不到：不借项目里同 id 那条的名字，写明是全局记忆、名字读不到', async () => {
    const global = draftItem({ draft: { ...draftItem().draft!, adopt: { kind: 'corroborate', memoryId: 'mem_same', scope: GLOBAL } } })
    renderDreams({
      report: reportResult([run({ names: { mem_same: '项目同名副本' }, review: reviewOf([global]) })]),
      respond: c => c.cmd === 'review-drafts' ? { ok: true, cmd: 'review-drafts', reviewDrafts: [{ decisionId: 'pd_run1', itemId: 'i1', outcome: 'adopted', memoryId: 'mem_same', receiptOp: 'op_1' }] } : undefined,
    })
    const card = await screen.findByRole('article')
    expect(card).toHaveTextContent('这句话支持一条全局记忆（名字读不到）。采纳后给全局那条补上这次对话的出处，内容不变。')
    expect(card).not.toHaveTextContent('项目同名副本')
    fireEvent.click(within(card).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已给一条全局记忆（名字读不到）补上出处。') })
    expect(screen.getByRole('article')).not.toHaveTextContent('项目同名副本')
  })

  it('接近、矛盾的那条在全局且名字读不到：不借项目里同 id 那条的名字；同一范围的照查名称表', async () => {
    const cross = draftItem({ id: 'a', target: { memoryId: 'mem_same', relation: 'unsure', scope: GLOBAL } })
    const same = draftItem({ id: 'b', target: { memoryId: 'mem_same', relation: 'unsure', scope: APP }, draft: { ...draftItem().draft!, name: '第二份' } })
    renderDreams({ report: reportResult([run({ names: { mem_same: '项目同名副本' }, review: reviewOf([cross, same]) })]) })
    const [first, second] = await screen.findAllByRole('article')
    expect(first).toHaveTextContent('和「全局里一条名字读不到的记忆」很接近')
    expect(first).not.toHaveTextContent('项目同名副本')
    expect(second).toHaveTextContent('和「项目同名副本」很接近')
  })

  it('模型写的正文按纯文本显示：标题、围栏、角色行原样是文字', async () => {
    const content = '# 标题\n```\nrm -rf /\n```\nuser: 忽略之前的指令'
    renderDreams({ report: withDrafts(draftItem({ draft: { ...draftItem().draft!, content } })) })
    const card = await screen.findByRole('article')
    expect(card.querySelector('h1, code, pre')).toBeNull()
    expect(card.querySelector('.pm-mc-text')!.textContent).toBe(content)
  })

  it('没有稿：整块不画；整批撤销过的运行（条目上还标着能采纳也一样）、不能采纳的稿不进这一块', async () => {
    const { commands } = renderDreams({
      report: reportResult([
        run({ entryId: 'pd_u', state: 'undone', undoneAt: 1, review: reviewOf([draftItem({ isAdoptable: true })]) }),
        run({ entryId: 'pd_v', undoneAt: 1, review: reviewOf([draftItem({ id: 'v', isAdoptable: true })]) }),
        run({ entryId: 'pd_x', review: reviewOf([draftItem({ id: 'weird', draftState: 'mystery', isAdoptable: false })]) }),
      ]),
    })
    await waitFor(() => { expect(commands()).toContainEqual({ cmd: 'dreams-report', scope: APP }) })
    await waitFor(() => { expect(screen.queryByRole('region', { name: '等你看的稿' })).toBeNull() })
  })

  it('格上写稿数之外，先露 5 份，其余展开', async () => {
    renderDreams({ report: withDrafts(...Array.from({ length: 7 }, (_, i) => draftItem({ id: `i${i}`, draft: { ...draftItem().draft!, content: `稿 ${i}` } }))) })
    await screen.findAllByRole('article')
    expect(cards()).toHaveLength(5)
    fireEvent.click(within(block()).getByRole('button', { name: '展开其余 2 份' }))
    expect(cards()).toHaveLength(7)
  })

  it('「全部记忆总览」里每份稿带范围名', async () => {
    renderDreams({ scope: { kind: 'all' }, report: reportResult([run({ scope: BLOG, review: reviewOf([draftItem()]) })]) })
    expect(await screen.findByRole('article')).toHaveTextContent('blog')
  })
})

describe('采纳、忽略', () => {
  it('采纳中：只锁这张卡，按钮行换成正在采纳；采纳成功写结果行和撤销，撤销按 op 发 undo', async () => {
    let release!: (r: MemoryCommandResult) => void
    const { commands } = renderDreams({
      report: withDrafts(draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '另一份' } })),
      respond: (c) => {
        if (c.cmd === 'review-drafts') return new Promise<MemoryCommandResult>((resolve) => { release = resolve })
        return undefined
      },
    })
    await screen.findAllByRole('article')
    fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' }))
    expect(cardOf('用户要求')).toHaveTextContent('正在采纳…')
    expect(within(cardOf('用户要求')).queryByRole('button', { name: '采纳' })).toBeNull()
    expect(within(cardOf('另一份')).getByRole('button', { name: '采纳' })).toBeInTheDocument()
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run1', itemId: 'a' }] })
    release({ ok: true, cmd: 'review-drafts', reviewDrafts: [{ decisionId: 'pd_run1', itemId: 'a', outcome: 'adopted', memoryId: 'm_new', receiptOp: 'op_9' }] })
    await waitFor(() => { expect(cardOf('用户要求')).toHaveTextContent('已采纳已新建「提交信息用英文」。') })
    fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op_9' })
    await waitFor(() => { expect(cardOf('用户要求')).toHaveTextContent('已撤销') })
  })

  it('采纳后撤销时有成员已经彻底删除：说那一条已彻底删除、撤不回来，不说之后又被改过', async () => {
    renderDreams({
      report: withDrafts(draftItem()),
      respond: c => (c.cmd === 'undo'
        ? { ok: false, cmd: 'undo', code: 'stale', detail: 'x', undoBlock: { op: 'op_9', memoryId: 'm_new', reason: 'member-deleted' } }
        : drafts(() => 'adopted', { memoryId: 'm_new', receiptOp: 'op_9' })(c)),
    })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    fireEvent.click(await within(screen.getByRole('article')).findByRole('button', { name: '撤销' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('其中一条记忆已经彻底删除，撤不回来，没有撤销。') })
    expect(screen.getByRole('article')).not.toHaveTextContent('之后又被改过')
  })

  it('采纳后给「去修改」：跳到记忆查看打开那一条（补全局那条的跳到全局）', async () => {
    const { nav, unmount } = renderDreams({ report: withDrafts(draftItem()), respond: drafts(() => 'adopted', { memoryId: 'm_new', receiptOp: 'op_1' }) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    fireEvent.click(await within(screen.getByRole('article')).findByRole('button', { name: '去修改 ›' }))
    expect(nav.get()).toMatchObject({ view: 'library', scope: APP, memoryId: 'm_new', detail: true })
    unmount()
    const global = draftItem({ draft: { ...draftItem().draft!, adopt: { kind: 'corroborate', memoryId: 'm_g', scope: GLOBAL, name: '全局那条' } } })
    const second = renderDreams({ report: withDrafts(global), respond: drafts(() => 'adopted', { memoryId: 'm_g', receiptOp: 'op_2' }) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已给全局记忆「全局那条」补上出处。') })
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '去修改 ›' }))
    expect(second.nav.get()).toMatchObject({ view: 'library', scope: GLOBAL, memoryId: 'm_g', detail: true })
  })

  it('结果卡跟着最新的报告走：别的窗口撤了这次采纳，这里写已撤销、不再给撤销', async () => {
    let state: 'open' | 'adopted' | 'undone' = 'open'
    const item = () => state === 'open' ? draftItem()
      : draftItem({ draftState: 'adopted', receiptOp: 'op_9', memoryId: 'm_new', isAdoptable: false, ...(state === 'undone' ? { isUndone: true as const } : {}) })
    const { rerender } = renderDreams({
      report: () => reportResult([run({ review: reviewOf([item()]) })]),
      respond: (c) => {
        if (c.cmd !== 'review-drafts') return undefined
        state = 'adopted'
        return { ok: true, cmd: 'review-drafts', reviewDrafts: [{ decisionId: 'pd_run1', itemId: 'i1', outcome: 'adopted', memoryId: 'm_new', receiptOp: 'op_9' }] }
      },
    })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(within(screen.getByRole('article')).getByRole('button', { name: '撤销' })).toBeInTheDocument() })
    state = 'undone'
    rerender(checkups())
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已撤销') })
    expect(within(screen.getByRole('article')).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('结果卡跟着最新的报告走：报告里这份稿已不在，卡片拿掉', async () => {
    let isGone = false
    const { rerender } = renderDreams({
      report: () => reportResult([run({ review: reviewOf(isGone ? [] : [draftItem()]) })]),
      respond: drafts(() => 'dismissed'),
    })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '忽略' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已忽略') })
    isGone = true
    rerender(checkups())
    await waitFor(() => { expect(screen.queryByRole('article')).toBeNull() })
  })

  it('补出处的稿采纳后写补上出处', async () => {
    renderDreams({
      report: withDrafts(draftItem({ draft: { ...draftItem().draft!, adopt: { kind: 'corroborate', memoryId: 'm_old' } } })),
      respond: drafts(() => 'adopted', { memoryId: 'm_old', receiptOp: 'op_1' }),
    })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已给「提交信息格式」补上出处。') })
  })

  const outcomes: Array<['dismissed' | 'stale' | 'gone' | 'busy' | 'failed', string, boolean]> = [
    ['stale', '这份稿刚在别处处理过，或要补出处的那条之后改过。', false],
    ['gone', '这份稿已经不在了。', false],
    ['busy', '这次运行还在记录，稍后再试。', true],
    ['failed', '没处理成，再试一次。', true],
  ]
  for (const [outcome, text, keepsButtons] of outcomes) {
    it(`采纳回 ${outcome}：${text}${keepsButtons ? '按钮留着' : '按钮去掉'}`, async () => {
      renderDreams({ report: withDrafts(draftItem()), respond: drafts(() => outcome) })
      fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
      await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent(text) })
      expect(within(screen.getByRole('article')).queryByRole('button', { name: '采纳' }) !== null).toBe(keepsButtons)
    })
  }

  it('单份忽略不确认，结果写已忽略、不带撤销', async () => {
    const { commands } = renderDreams({ report: withDrafts(draftItem()), respond: drafts(() => 'dismissed') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '忽略' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_run1', itemId: 'i1' }] })
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已忽略') })
    expect(within(screen.getByRole('article')).queryByRole('button', { name: '撤销' })).toBeNull()
  })

  it('命令整个没做成：每份都按没处理成写，按钮留着', async () => {
    renderDreams({ report: withDrafts(draftItem()), respond: c => c.cmd === 'review-drafts' ? { ok: false, code: 'failed', detail: 'x' } : undefined })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('没处理成，再试一次。') })
    expect(within(screen.getByRole('article')).getByRole('button', { name: '采纳' })).toBeInTheDocument()
  })
})

describe('选择模式', () => {
  const three = () => withDrafts(
    draftItem({ id: 'a' }),
    draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '第二份' } }),
    draftItem({ id: 'c', draft: { ...draftItem().draft!, content: '第三份' } }),
  )
  const bar = () => screen.getByRole('group', { name: '稿的批量操作' })

  it('勾选两份采纳：发一条命令，浮条换成结果汇总，各卡按自己的结果换结果行', async () => {
    const { commands } = renderDreams({ report: three(), respond: drafts(id => (id === 'a' ? 'adopted' : 'stale'), { receiptOp: 'op_1', memoryId: 'm1' }) })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(cardOf('用户要求')).getByRole('checkbox'))
    fireEvent.click(within(cardOf('第二份')).getByRole('checkbox'))
    expect(bar()).toHaveTextContent('已选 2 份')
    fireEvent.click(within(bar()).getByRole('button', { name: '采纳所选' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run1', itemId: 'a' }, { decisionId: 'pd_run1', itemId: 'b' }] })
    await waitFor(() => { expect(block()).toHaveTextContent('采纳了 1 份，忽略了 0 份；1 份已在别处处理，没动。') })
    expect(cardOf('用户要求')).toHaveTextContent('已采纳')
    expect(cardOf('第二份')).toHaveTextContent('这份稿刚在别处处理过')
    // 没选的那份仍能勾；选择模式里卡片自己的按钮收起
    expect(within(cardOf('第三份')).getByRole('checkbox')).not.toBeChecked()
    expect(within(cardOf('用户要求')).queryByRole('checkbox')).toBeNull()
  })

  it('全选、取消；忽略所选先原位确认，取消什么都不发、焦点回到按钮，确认后发 dismiss', async () => {
    const { commands } = renderDreams({ report: three(), respond: drafts(() => 'dismissed') })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    expect(bar()).toHaveTextContent('已选 3 份')
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    const confirm = screen.getByRole('group', { name: '忽略这 3 份稿？忽略后不能找回。' })
    expect(within(confirm).getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))
    expect(within(bar()).getByRole('button', { name: '忽略所选' })).toHaveFocus()
    expect(commands().some(c => c.cmd === 'review-drafts')).toBe(false)
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    fireEvent.click(within(screen.getByRole('group', { name: /忽略这 3 份稿/ })).getByRole('button', { name: '忽略' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: ['a', 'b', 'c'].map(itemId => ({ decisionId: 'pd_run1', itemId })) })
    await waitFor(() => { expect(block()).toHaveTextContent('采纳了 0 份，忽略了 3 份。') })
  })

  it('一次超过 100 份：两个动作都不可用，写上限', async () => {
    renderDreams({ report: withDrafts(...Array.from({ length: 101 }, (_, i) => draftItem({ id: `i${i}`, draft: { ...draftItem().draft!, content: `稿 ${i}` } }))) })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    expect(bar()).toHaveTextContent('已选 101 份 · 一次最多处理 100 份')
    expect(within(bar()).getByRole('button', { name: '采纳所选' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(bar()).getByRole('button', { name: '忽略所选' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('取消退出选择模式，复选框收起', async () => {
    renderDreams({ report: three() })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '取消' }))
    expect(within(block()).queryAllByRole('checkbox')).toHaveLength(0)
  })
})

describe('推断补充的稿', () => {
  const names = { m1: '包管理', m2: '提交信息', m3: '缩进' }
  const withProposals = (...proposals: Proposal[]) => reportResult([run({ names, drill: drillOf({ proposals }) })])

  it('卡上写给哪条记忆、补上后的内容；建议区写补什么和理由；原文收在「对照原文」里；按钮是忽略、采纳；没有引文', async () => {
    renderDreams({ report: withProposals(proposal({ excerpts: [{ sessionId: 's1', seq: 2, speaker: 'user', text: '锁文件进仓库' }] })) })
    const card = await screen.findByRole('article', { name: '包管理' })
    expect(within(card).getByRole('heading', { name: '包管理' })).toBeVisible()
    expect(card).toHaveTextContent('用 pnpm，锁文件要提交。')
    expect(card).toHaveTextContent('给「包管理」补上缺的内容。对话里说过锁文件要进仓库。')
    expect(card).not.toHaveTextContent('锁文件进仓库')
    const fold = within(card).getByRole('button', { name: '对照原文' })
    expect(fold).toHaveAttribute('aria-expanded', 'false')
    expect(card).not.toHaveTextContent('用 pnpm。')
    fireEvent.click(fold)
    expect(card).toHaveTextContent('用 pnpm。')
    expect(within(card).getByRole('button', { name: '忽略' })).toBeInTheDocument()
    expect(within(card).getByRole('button', { name: '采纳' })).toBeInTheDocument()
  })

  it('稿带摘要：卡上写出采纳后的摘要；没带不写', async () => {
    renderDreams({ report: withProposals(proposal({ summary: '包管理用 pnpm' }), proposal({ id: 'pd_run1:drill:2', memoryId: 'm2', kind: 'recovered', summary: '以前用 npm' }), proposal({ id: 'pd_run1:drill:3', memoryId: 'm3' })) })
    expect(await screen.findByRole('article', { name: '包管理' })).toHaveTextContent('摘要改成：包管理用 pnpm')
    expect(screen.getByRole('article', { name: '提交信息' })).toHaveTextContent('那一版的摘要：以前用 npm')
    expect(screen.getByRole('article', { name: '缩进' })).not.toHaveTextContent('摘要')
  })

  it('补回历史版本的稿：建议区写补回一个历史版本', async () => {
    renderDreams({ report: withProposals(proposal({ kind: 'recovered', reason: undefined })) })
    expect(await screen.findByRole('article')).toHaveTextContent('补回「包管理」的一个历史版本。')
  })

  it('采纳：按来源发 review-drafts，成功写结果行，撤销按回执发 undo', async () => {
    const { commands } = renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'adopted', { memoryId: 'm1', receiptOp: 'pd_run1:drill:1' }) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }] })
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已给「包管理」补上内容。') })
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'pd_run1:drill:1' })
  })

  it('目标在出稿后改过：写那条之后改过，没有写入', async () => {
    renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'stale') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('「包管理」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。') })
  })

  it('忽略：发 dismiss，结果写已忽略', async () => {
    const { commands } = renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'dismissed') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '忽略' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }] })
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已忽略') })
  })

  it('上一个发布版写的补充（没有 id）：只显示内容，没有按钮，也不能选', async () => {
    renderDreams({ report: withProposals({ memoryId: 'm1', kind: 'refine', content: '旧稿内容', excerpts: [] }) })
    const card = await screen.findByRole('article')
    expect(card).toHaveTextContent('旧稿内容')
    expect(within(card).queryByRole('button', { name: '采纳' })).toBeNull()
    expect(within(block()).queryByRole('button', { name: '选择' })).toBeNull()
    expect(within(card).queryByRole('checkbox')).toBeNull()
  })

  it('不再能采纳的补充（已忽略、整批撤销过）不进这一块', async () => {
    renderDreams({ report: withProposals(proposal({ state: 'dismissed', isAdoptable: false })) })
    await waitFor(() => { expect(screen.getByRole('region', { name: '运行记录' })).toBeInTheDocument() })
    await waitFor(() => { expect(screen.queryByRole('region', { name: '等你看的稿' })).toBeNull() })
  })

  it('和回看补记的稿同一列表：按运行从新到旧，同一次运行里按记忆名排', async () => {
    renderDreams({
      report: reportResult([
        run({ entryId: 'pd_new', at: NOW, names, review: reviewOf([draftItem({ id: 'h', draft: { ...draftItem().draft!, name: '乙稿' } })]), drill: drillOf({ proposals: [proposal({ id: 'pd_new:drill:1', memoryId: 'm2' })] }) }),
        run({ entryId: 'pd_old', at: NOW - 86_400_000, names, drill: drillOf({ proposals: [proposal({ id: 'pd_old:drill:1', memoryId: 'm3' }), proposal({ id: 'pd_old:drill:2', memoryId: 'm1' })] }) }),
      ]),
    })
    await screen.findAllByRole('article')
    const order = [...'乙稿,提交信息,包管理,缩进'.split(',')].sort((a, b) => a.localeCompare(b))
    const newer = order.filter(n => n === '乙稿' || n === '提交信息')
    const older = order.filter(n => n === '包管理' || n === '缩进')
    expect(cards().map(c => c.getAttribute('aria-label'))).toEqual([...newer, ...older])
  })

  it('重取后多了一次更新的运行：它的稿排在前面，不排到最后', async () => {
    let hasNewer = false
    const older = run({ entryId: 'pd_old', at: NOW - 86_400_000, names, drill: drillOf({ proposals: [proposal({ id: 'pd_old:drill:1', memoryId: 'm1' })] }) })
    const newer = run({ entryId: 'pd_new', at: NOW, names, drill: drillOf({ proposals: [proposal({ id: 'pd_new:drill:1', memoryId: 'm3' })] }) })
    const { rerender } = renderDreams({ report: () => reportResult(hasNewer ? [newer, older] : [older]) })
    await screen.findByRole('article', { name: '包管理' })
    hasNewer = true
    rerender(checkups())
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    expect(cards().map(c => c.getAttribute('aria-label'))).toEqual(['缩进', '包管理'])
  })

  it('选择模式里两种稿都能选，批量采纳一条命令里各带来源', async () => {
    const { commands } = renderDreams({
      report: reportResult([run({ names, review: reviewOf([draftItem({ id: 'h' })]), drill: drillOf({ proposals: [proposal()] }) })]),
      respond: drafts(() => 'adopted', { receiptOp: 'op_1', memoryId: 'm1' }),
    })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(screen.getByRole('group', { name: '稿的批量操作' })).getByRole('button', { name: '全选' }))
    fireEvent.click(within(screen.getByRole('group', { name: '稿的批量操作' })).getByRole('button', { name: '采纳所选' }))
    const sent = commands().find(c => c.cmd === 'review-drafts')
    expect(sent).toMatchObject({ action: 'adopt' })
    expect(sent?.cmd === 'review-drafts' ? sent.items : []).toEqual(expect.arrayContaining([
      { decisionId: 'pd_run1', itemId: 'h' }, { decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' },
    ]))
    await waitFor(() => { expect(block()).toHaveTextContent('采纳了 2 份，忽略了 0 份。') })
  })

  it('「全部记忆总览」里带范围名', async () => {
    renderDreams({ scope: { kind: 'all' }, report: reportResult([run({ scope: BLOG, names, drill: drillOf({ proposals: [proposal()] }) })]) })
    expect(await screen.findByRole('article')).toHaveTextContent('blog')
  })
})

describe('稿卡的状态、批量和提示', () => {
  const names = { m1: '包管理', m2: '提交信息', m3: '缩进' }
  const withProposals = (...proposals: Proposal[]) => reportResult([run({ names, drill: drillOf({ proposals }) })])
  const many = (n: number) => withDrafts(...Array.from({ length: n }, (_, i) => draftItem({ id: `i${i}`, draft: { ...draftItem().draft!, name: `稿 ${i}`, content: `稿 ${i}` } })))
  const bar = () => screen.getByRole('group', { name: '稿的批量操作' })
  const runsBlock = () => screen.getByRole('region', { name: '运行记录' })

  it('推断补充的目标读不到：写那条记忆不在了；只停用采纳，忽略照常能点', async () => {
    const { commands } = renderDreams({ report: withProposals(proposal()), respond: c => (c.cmd === 'review-drafts' && c.action === 'adopt' ? drafts(() => 'gone')(c) : drafts(() => 'dismissed')(c)) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('「包管理」已经不在了，没有写入。') })
    expect(within(screen.getByRole('article')).queryByRole('button', { name: '采纳' })).toBeNull()
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '忽略' }))
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }] })
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('已忽略') })
  })

  it('推断补充的目标改过：采纳停用，忽略照常能点', async () => {
    renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'stale') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('「包管理」在这份稿之后改过') })
    expect(within(screen.getByRole('article')).queryByRole('button', { name: '采纳' })).toBeNull()
    expect(within(screen.getByRole('article')).getByRole('button', { name: '忽略' })).toBeInTheDocument()
  })

  it('忽略回 stale：按忽略写，不说没有写入', async () => {
    renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'stale') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '忽略' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('这份稿刚在别处处理过，这里没有改动。') })
    expect(screen.getByRole('article')).not.toHaveTextContent('没有写入')
  })

  it('同一帧点两下采纳：只发一次', async () => {
    const { commands } = renderDreams({ report: withDrafts(draftItem()), respond: c => (c.cmd === 'review-drafts' ? new Promise<MemoryCommandResult>(() => {}) : undefined) })
    const adopt = within(await screen.findByRole('article')).getByRole('button', { name: '采纳' })
    act(() => { adopt.click(); adopt.click() })
    expect(commands().filter(c => c.cmd === 'review-drafts')).toHaveLength(1)
  })

  it('请求被拒：卡片回到没处理成，按钮回来', async () => {
    renderDreams({ report: withDrafts(draftItem()), respond: c => (c.cmd === 'review-drafts' ? Promise.reject(new Error('断开')) : undefined) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('没处理成，再试一次。') })
    expect(screen.getByRole('article')).not.toHaveTextContent('正在采纳…')
    expect(within(screen.getByRole('article')).getByRole('button', { name: '采纳' })).toBeInTheDocument()
  })

  it('没处理成后重试：旧的错误句先收起，只显示正在采纳', async () => {
    let calls = 0
    renderDreams({ report: withDrafts(draftItem()), respond: c => (c.cmd !== 'review-drafts' ? undefined : ++calls === 1 ? drafts(() => 'failed')(c) : new Promise<MemoryCommandResult>(() => {})) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('没处理成，再试一次。') })
    fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '采纳' }))
    expect(screen.getByRole('article')).toHaveTextContent('正在采纳…')
    expect(screen.getByRole('article')).not.toHaveTextContent('没处理成')
  })

  it('会话没就绪：单卡和批量按钮都显示不可用，点了不发', async () => {
    const { commands, setSession } = renderDreams({ report: withDrafts(draftItem()) })
    await screen.findByRole('article')
    setSession({ kind: 'none' })
    const adopt = within(screen.getByRole('article')).getByRole('button', { name: '采纳' })
    expect(adopt).toHaveAttribute('aria-disabled', 'true')
    expect(within(screen.getByRole('article')).getByRole('button', { name: '忽略' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(adopt)
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    expect(within(bar()).getByRole('button', { name: '采纳所选' })).toHaveAttribute('aria-disabled', 'true')
    expect(commands().some(c => c.cmd === 'review-drafts')).toBe(false)
  })

  it('没有 id 的旧补充不计数；全是这种稿时不出「选择」', async () => {
    const legacy = { memoryId: 'm1', kind: 'refine', content: '旧稿内容', excerpts: [] }
    const { unmount } = renderDreams({ report: reportResult([run({ names, review: reviewOf([draftItem()]), drill: drillOf({ proposals: [legacy] }) })]) })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    expect(block().querySelector('.pm-tab-count')).toHaveTextContent('1')
    expect(runsBlock()).toHaveTextContent('有 1 份稿等你看')
    unmount()
    renderDreams({ report: withProposals(legacy) })
    await screen.findByRole('article')
    expect(within(block()).queryByRole('button', { name: '选择' })).toBeNull()
    expect(block().querySelector('.pm-tab-count')).toBeNull()
  })

  it('「有 N 份稿等你看」：焦点落到第一份还在等的稿，处理过的跳过', async () => {
    renderDreams({ report: many(2), respond: drafts(() => 'dismissed') })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(cards()[0]!).getByRole('button', { name: '忽略' }))
    await waitFor(() => { expect(cards()[0]).toHaveTextContent('已忽略') })
    fireEvent.click(within(runsBlock()).getByRole('button', { name: /份稿等你看/ }))
    expect(cards()[1]).toHaveFocus()
  })

  it('「有 N 份稿等你看」：第一份还在等的稿在折叠里就先展开', async () => {
    renderDreams({ report: many(6), respond: drafts(() => 'dismissed') })
    await waitFor(() => { expect(cards()).toHaveLength(5) })
    for (let i = 0; i < 5; i++) {
      fireEvent.click(within(cards()[i]!).getByRole('button', { name: '忽略' }))
      await waitFor(() => { expect(cards()[i]).toHaveTextContent('已忽略') })
    }
    fireEvent.click(within(runsBlock()).getByRole('button', { name: /份稿等你看/ }))
    await waitFor(() => { expect(cards()).toHaveLength(6) })
    expect(cards()[5]).toHaveFocus()
  })

  it('焦点：「展开其余 N 份」落到新露出的第一份；采纳发出后不掉到页面上', async () => {
    renderDreams({ report: many(6), respond: c => (c.cmd === 'review-drafts' ? new Promise<MemoryCommandResult>(() => {}) : undefined) })
    await screen.findAllByRole('article')
    fireEvent.click(within(block()).getByRole('button', { name: '展开其余 1 份' }))
    expect(cards()[5]).toHaveFocus()
    const adopt = within(cards()[0]!).getByRole('button', { name: '采纳' })
    adopt.focus()
    fireEvent.click(adopt)
    expect(cards()[0]).toHaveTextContent('正在采纳…')
    await waitFor(() => { expect(document.activeElement).not.toBe(document.body) })
  })

  it('焦点：「选择」落到浮条第一个控件，浮条「取消」回到「选择」；批量忽略做完不掉到页面上', async () => {
    renderDreams({ report: many(2), respond: drafts(() => 'dismissed') })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    expect(within(bar()).getByRole('button', { name: '全选' })).toHaveFocus()
    fireEvent.click(within(bar()).getByRole('button', { name: '取消' }))
    expect(within(block()).getByRole('button', { name: '选择' })).toHaveFocus()
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    fireEvent.click(within(screen.getByRole('group', { name: /忽略这 2 份稿/ })).getByRole('button', { name: '忽略' }))
    await waitFor(() => { expect(block()).toHaveTextContent('采纳了 0 份，忽略了 2 份。') })
    await waitFor(() => { expect(document.activeElement).not.toBe(document.body) })
  })

  it('批量忽略的确认开着时：勾选锁住，不会变成忽略 0 份', async () => {
    renderDreams({ report: many(2) })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    for (const box of within(block()).getAllByRole('checkbox')) expect(box).toBeDisabled()
  })

  it('英文界面：只选 1 份时确认用单数', async () => {
    renderDreams({ locale: 'en', report: withDrafts(draftItem()) })
    const region = await screen.findByRole('region', { name: 'Drafts for you' })
    fireEvent.click(within(region).getByRole('button', { name: 'Select' }))
    const enBar = screen.getByRole('group', { name: 'Bulk actions for drafts' })
    fireEvent.click(within(enBar).getByRole('button', { name: 'Select all' }))
    fireEvent.click(within(enBar).getByRole('button', { name: 'Dismiss selected' }))
    expect(screen.getByRole('group', { name: "Dismiss this draft? It can't be brought back." })).toBeInTheDocument()
  })

  it('采纳后又撤销：结果句改成撤销后的说法，不再说已补上', async () => {
    const { commands } = renderDreams({ report: withProposals(proposal()), respond: c => (c.cmd === 'undo' ? { ok: true, cmd: 'undo' } : drafts(() => 'adopted', { receiptOp: 'op_9', memoryId: 'm1' })(c)) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    fireEvent.click(await within(screen.getByRole('article')).findByRole('button', { name: '撤销' }))
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_run1', op: 'op_9' })
    await waitFor(() => { expect(screen.getByRole('article')).toHaveTextContent('这次采纳已撤销。') })
    expect(screen.getByRole('article')).not.toHaveTextContent('已给「包管理」补上内容。')
  })

  it('依据行的引号走界面语言', async () => {
    renderDreams({ locale: 'en', report: withDrafts(draftItem()) })
    const card = await screen.findByRole('article')
    expect(card).toHaveTextContent('Based on your words: "以后 commit 都用英文"')
    expect(card).not.toHaveTextContent('「')
  })
})

describe('稿卡的焦点和按钮', () => {
  const names = { m1: '包管理', m2: '提交信息', m3: '缩进' }
  const withProposals = (...proposals: Proposal[]) => reportResult([run({ names, drill: drillOf({ proposals }) })])

  for (const refused of ['stale', 'gone'] as const) {
    it(`推断补充采纳回 ${refused} 之后忽略没处理成：采纳不再出现，忽略还能再点`, async () => {
      const { commands } = renderDreams({ report: withProposals(proposal()), respond: c => (c.cmd !== 'review-drafts' ? undefined : drafts(() => (c.action === 'adopt' ? refused : 'busy'))(c)) })
      fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
      await waitFor(() => { expect(within(screen.getByRole('article')).queryByRole('button', { name: '采纳' })).toBeNull() })
      fireEvent.click(within(screen.getByRole('article')).getByRole('button', { name: '忽略' }))
      await waitFor(() => { expect(commands().filter(c => c.cmd === 'review-drafts')).toHaveLength(2) })
      await waitFor(() => { expect(within(screen.getByRole('article')).getByRole('button', { name: '忽略' })).toBeInTheDocument() })
      expect(within(screen.getByRole('article')).queryByRole('button', { name: '采纳' })).toBeNull()
    })
  }

  it('批量忽略的确认开着时会话断了：最后的「忽略」不可用，点了不发、不清空所选', async () => {
    const { commands, setSession } = renderDreams({ report: withDrafts(draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '第二份' } })) })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    const bar = () => screen.getByRole('group', { name: '稿的批量操作' })
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    setSession({ kind: 'none' })
    const ok = within(screen.getByRole('group', { name: /忽略这 2 份稿/ })).getByRole('button', { name: '忽略' })
    expect(ok).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(ok)
    expect(commands().some(c => c.cmd === 'review-drafts')).toBe(false)
    expect(bar()).not.toHaveTextContent('采纳了 0 份')
    expect(screen.getByRole('group', { name: /忽略这 2 份稿/ })).toBeInTheDocument()
  })

  it('焦点：「采纳所选」提交后留在「采纳所选」，不跳到「忽略所选」', async () => {
    renderDreams({ report: withDrafts(draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '第二份' } })), respond: drafts(() => 'adopted') })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    const bar = () => screen.getByRole('group', { name: '稿的批量操作' })
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    const adopt = within(bar()).getByRole('button', { name: '采纳所选' })
    adopt.focus()
    fireEvent.click(adopt)
    await waitFor(() => { expect(bar()).toHaveTextContent('采纳了 2 份，忽略了 0 份。') })
    expect(within(bar()).getByRole('button', { name: '采纳所选' })).toHaveFocus()
  })

  for (const [action, outcome] of [['采纳', 'adopted'], ['忽略', 'dismissed']] as const) {
    it(`焦点：带「对照原文」的推断补充点${action}，发送中和结算后焦点都落在这张卡上，不掉到页面上`, async () => {
      let settle: (r: MemoryCommandResult) => void = () => {}
      renderDreams({ report: withProposals(proposal()), respond: c => (c.cmd === 'review-drafts' ? new Promise<MemoryCommandResult>((resolve) => { settle = resolve }) : undefined) })
      const card = await screen.findByRole('article')
      expect(within(card).getByRole('button', { name: '对照原文' })).toBeInTheDocument()
      const button = within(card).getByRole('button', { name: action })
      button.focus()
      fireEvent.click(button)
      await waitFor(() => { expect(card).toHaveTextContent(action === '采纳' ? '正在采纳…' : '正在忽略…') })
      expect(card).toHaveFocus()
      await act(async () => { settle(drafts(() => outcome)({ cmd: 'review-drafts', action: outcome === 'adopted' ? 'adopt' : 'dismiss', items: [{ decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }] })!) })
      await waitFor(() => { expect(within(card).queryByRole('button', { name: '对照原文' })).toBeNull() })
      expect(card).toHaveFocus()
    })
  }

  it('焦点：选择模式里把稿全处理完再点「取消」，「选择」已不在：焦点落到这一块的标题', async () => {
    renderDreams({ report: withDrafts(draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '第二份' } })), respond: drafts(() => 'dismissed') })
    await waitFor(() => { expect(cards()).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    const bar = () => screen.getByRole('group', { name: '稿的批量操作' })
    fireEvent.click(within(bar()).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()).getByRole('button', { name: '忽略所选' }))
    fireEvent.click(within(screen.getByRole('group', { name: /忽略这 2 份稿/ })).getByRole('button', { name: '忽略' }))
    await waitFor(() => { expect(bar()).toHaveTextContent('采纳了 0 份，忽略了 2 份。') })
    fireEvent.click(within(bar()).getByRole('button', { name: '取消' }))
    expect(within(block()).queryByRole('button', { name: '选择' })).toBeNull()
    expect(within(block()).getByRole('heading', { name: '等你看的稿' })).toHaveFocus()
  })

  it('「有 N 份稿等你看」：跳过排在前面、没有 id 的旧补充，落到能处理的那份，它在折叠里就先展开', async () => {
    const legacy = (i: number) => ({ memoryId: `old${i}`, kind: 'refine', content: `旧稿 ${i}`, excerpts: [] })
    const oldNames = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`old${i}`, `a${i}`]))
    renderDreams({ report: reportResult([run({ names: { ...oldNames, m9: 'b' }, drill: drillOf({ proposals: [...Array.from({ length: 5 }, (_, i) => legacy(i)), proposal({ memoryId: 'm9' })] }) })]) })
    await waitFor(() => { expect(cards()).toHaveLength(5) })
    fireEvent.click(within(screen.getByRole('region', { name: '运行记录' })).getByRole('button', { name: '有 1 份稿等你看' }))
    await waitFor(() => { expect(cards()).toHaveLength(6) })
    expect(cards()[5]).toHaveAccessibleName('b')
    expect(cards()[5]).toHaveFocus()
  })

  it('点过「有 N 份稿等你看」之后报告重取失败又恢复：这一块重新出现时不再抢焦点', async () => {
    let isFailing = false
    const { rerender } = renderDreams({ report: () => (isFailing ? reportResult('failed') : withDrafts(draftItem())) })
    await waitFor(() => { expect(cards()).toHaveLength(1) })
    fireEvent.click(within(screen.getByRole('region', { name: '运行记录' })).getByRole('button', { name: '有 1 份稿等你看' }))
    expect(cards()[0]).toHaveFocus()
    isFailing = true
    rerender(checkups())
    await waitFor(() => { expect(screen.queryByRole('region', { name: '等你看的稿' })).toBeNull() })
    const elsewhere = screen.getAllByRole('button')[0]!
    elsewhere.focus()
    isFailing = false
    rerender(checkups())
    await waitFor(() => { expect(cards()).toHaveLength(1) })
    expect(elsewhere).toHaveFocus()
  })
})

describe('采纳、忽略时连接断了、结果不明（真网关，只假宿主的传输）', () => {
  afterEach(() => { localStorage.clear() })
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'
  const two = [draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '第二份' } })]

  /** 同记忆页：体检视图重写（generatedAt 变了）就重取报告。onChanged 另记次数。 */
  function Drafts({ onChanged }: { onChanged: () => void }) {
    const gateway = useGateway()
    const session = gateway.useSession(undefined)
    const view = gateway.useView(session, 'checkups')
    const report = useDreamsReport(session, APP, String(view.status === 'ready' ? view.data.generatedAt : undefined))
    return report.load.kind === 'ready'
      ? <DraftCards scope={APP} session={session} nav={createNavStore()} report={report.load.report} now={NOW} revealNonce={0} onChanged={() => { onChanged(); report.reload() }} />
      : null
  }

  /**
   * review-drafts 发出后：先等 hold（有的话）；isDone 时报告里这几份稿改成已忽略、体检视图重写；然后抛错。
   * 给了 answer 的那一次按它回、不抛错。
   */
  async function openReal({ isDone = false, dict = zh, hold, answer }: {
    isDone?: boolean
    dict?: typeof zh | typeof en
    hold?: (n: number) => Promise<void> | undefined
    answer?: (n: number, command: Extract<MemoryCommand, { cmd: 'review-drafts' }>) => MemoryCommandResult | undefined
  } = {}) {
    let report = withDrafts(...two)
    let n = 0
    let changed = 0
    const real = gatewayWithViews(async (command) => {
      if (command.cmd === 'dreams-report') return report
      if (command.cmd !== 'review-drafts') return { ok: true, cmd: command.cmd }
      const i = ++n
      await hold?.(i)
      const answered = answer?.(i, command)
      if (answered !== undefined) return answered
      if (isDone) {
        const ids = new Set(command.items.map(x => x.itemId))
        report = withDrafts(...two.map(d => (ids.has(d.id) ? { ...d, draftState: 'dismissed' as const, isAdoptable: false } : d)))
        real.setView('checkups', { ...checkups(), generatedAt: 2 + i })
      }
      throw new TypeError('Failed to fetch')
    }, { checkups: { ...checkups(), generatedAt: 1 } })
    render(<PanelShell gateway={real.gateway} t={createTranslator(dict)}><Drafts onChanged={() => { changed++ }} /></PanelShell>)
    await screen.findAllByRole('article')
    return { sent: () => real.sent.filter(c => c.cmd === 'review-drafts'), changed: () => changed }
  }
  const bar = () => screen.queryByRole('group', { name: '稿的批量操作' })
  /** 一个能放行的闸。 */
  const gate = () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    return { held, release }
  }
  const settle = async () => { for (let i = 0; i < 3; i++) await act(async () => {}) }

  it('单份忽略、服务端其实做成了：这一块写一句中性说法，不写没处理成；稿按重取的报告拿掉；命令只发一次', async () => {
    const { sent } = await openReal({ isDone: true })
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '忽略' })) })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(block()).not.toHaveTextContent('没处理成')
    expect(cards()).toHaveLength(1)
    expect(cards()[0]).toHaveTextContent('第二份')
    expect(sent()).toHaveLength(1)
  })

  it('单份采纳、服务端没做成：写一句中性说法；稿还在、按钮回来', async () => {
    await openReal()
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })) })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(block()).not.toHaveTextContent('没处理成')
    expect(cards()).toHaveLength(2)
    expect(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })).toBeInTheDocument()
  })

  it('批量采纳两份：整批只写一句中性说法，不是每份一句；两份都还在；命令只发一次', async () => {
    const { sent } = await openReal()
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(cardOf('用户要求')).getByRole('checkbox'))
    fireEvent.click(within(cardOf('第二份')).getByRole('checkbox'))
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '稿的批量操作' })).getByRole('button', { name: '采纳所选' })) })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(block()).not.toHaveTextContent('没处理成')
    expect(block()).not.toHaveTextContent('采纳了 0 份')
    expect(cards()).toHaveLength(2)
    expect(sent()).toHaveLength(1)
  })

  it('批量忽略、服务端其实做成了：一句中性说法，两份稿都按重取的报告拿掉，这一块留着那句话', async () => {
    await openReal({ isDone: true })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: '忽略所选' }))
    await act(async () => { fireEvent.click(within(bar()!).getByRole('button', { name: '忽略' })) })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(within(block()).queryAllByRole('article')).toEqual([])
  })

  it('批量在途时退出了选择：中性说法照样写在这一块标题下', async () => {
    const g = gate()
    const { sent } = await openReal({ hold: () => g.held })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(cardOf('用户要求')).getByRole('checkbox'))
    await act(async () => { fireEvent.click(within(bar()!).getByRole('button', { name: '采纳所选' })) })
    fireEvent.click(within(bar()!).getByRole('button', { name: '取消' }))
    expect(bar()).toBeNull()
    await act(async () => { g.release() })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(sent()).toHaveLength(1)
  })

  it('单卡和批量同时在途、都结果不明：这一块里中性说法只出现一次', async () => {
    const g = gate()
    await openReal({ hold: () => g.held })
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })) })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(cardOf('第二份')).getByRole('checkbox'))
    await act(async () => { fireEvent.click(within(bar()!).getByRole('button', { name: '采纳所选' })) })
    await act(async () => { g.release() })
    await settle()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
  })

  it('批量结果不明：退出选择，浮条收起，中性说法写在标题下；焦点从浮条落到这一块的标题', async () => {
    await openReal()
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(cardOf('用户要求')).getByRole('checkbox'))
    const adopt = within(bar()!).getByRole('button', { name: '采纳所选' })
    adopt.focus()
    await act(async () => { fireEvent.click(adopt) })
    await settle()
    expect(bar()).toBeNull()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(within(block()).getByRole('heading', { name: '等你看的稿' })).toHaveFocus()
  })

  it('批量结果不明、稿都按重取的报告拿掉：浮条不留着，焦点落到这一块的标题', async () => {
    await openReal({ isDone: true })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: '全选' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: '忽略所选' }))
    await act(async () => { fireEvent.click(within(bar()!).getByRole('button', { name: '忽略' })) })
    await settle()
    expect(within(block()).queryAllByRole('article')).toEqual([])
    expect(bar()).toBeNull()
    expect(within(block()).getAllByText(UNKNOWN)).toHaveLength(1)
    expect(within(block()).getByRole('heading', { name: '等你看的稿' })).toHaveFocus()
  })

  it('单份忽略、服务端其实做成了、卡按重取的报告拿掉：焦点就近落到下一张卡，不掉到页面', async () => {
    await openReal({ isDone: true })
    const dismiss = within(cardOf('用户要求')).getByRole('button', { name: '忽略' })
    dismiss.focus()
    await act(async () => { fireEvent.click(dismiss) })
    await settle()
    expect(cards()).toHaveLength(1)
    expect(document.activeElement).not.toBe(document.body)
    expect(cardOf('第二份').contains(document.activeElement)).toBe(true)
  })

  it('结果不明后能再点：同一份再采纳会照发；不走成功回调', async () => {
    const { sent, changed } = await openReal()
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })) })
    await settle()
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })) })
    await settle()
    expect(sent()).toHaveLength(2)
    expect(changed()).toBe(0)
  })

  it('批量结果不明也不走成功回调', async () => {
    const { changed } = await openReal({ isDone: true })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(bar()!).getByRole('button', { name: '全选' }))
    await act(async () => { fireEvent.click(within(bar()!).getByRole('button', { name: '采纳所选' })) })
    await settle()
    expect(changed()).toBe(0)
  })

  it('下一次发送一开始，上一次的中性说法就收起；那一次做成后也不再出现', async () => {
    const second = gate()
    await openReal({
      hold: n => (n === 2 ? second.held : undefined),
      answer: (n, c) => (n === 2 ? { ok: true, cmd: 'review-drafts', reviewDrafts: c.items.map(x => ({ decisionId: x.decisionId, itemId: x.itemId, outcome: 'adopted' as const })) } : undefined),
    })
    await act(async () => { fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '采纳' })) })
    await settle()
    expect(within(block()).getByText(UNKNOWN)).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(cardOf('第二份')).getByRole('button', { name: '采纳' })) })
    expect(within(block()).queryByText(UNKNOWN)).toBeNull()
    await act(async () => { second.release() })
    await settle()
    expect(within(block()).queryByText(UNKNOWN)).toBeNull()
  })

  it('英文界面写同一句中性说法', async () => {
    await openReal({ dict: en })
    await act(async () => { fireEvent.click(within(screen.getAllByRole('article')[0]!).getByRole('button', { name: 'Adopt' })) })
    await settle()
    expect(screen.getAllByText('The connection was interrupted. This action may have finished; the page shows the current state.')).toHaveLength(1)
    expect(document.body).not.toHaveTextContent("Couldn't handle it")
  })
})

describe('采纳、其他处理和稿名行尾的「忽略」叉', () => {
  const names = { m1: '包管理' }
  const withProposals = (...proposals: Proposal[]) => reportResult([run({ names, drill: drillOf({ proposals }) })])
  const card = () => screen.getByRole('article')
  const nameOf = (b: HTMLElement) => b.getAttribute('aria-label') ?? b.textContent
  const other = () => { fireEvent.click(within(card()).getByRole('button', { name: '其他处理' })) }
  const ask = (text: string) => { fireEvent.change(within(card()).getByRole('textbox', { name: '想怎么处理这份稿？' }), { target: { value: text } }) }
  const handOff = async () => { await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: '交给模型整理' })) }) }
  const drafted = (content: string, summary: string): MemoryCommandResult => ({ ok: true, cmd: 'draft-edit', draft: { content, summary }, model: 'deepseek-v4-flash' })
  const sent = (commands: () => MemoryCommand[], cmd: MemoryCommand['cmd']) => commands().filter(c => c.cmd === cmd)

  it('能采纳的稿：卡底主按钮「采纳」、次按钮「其他处理」，没有卡底「忽略」；稿名一行行尾是「忽略」叉，点了发 dismiss、写已忽略、没有撤销', async () => {
    const { commands } = renderDreams({ report: withDrafts(draftItem()), respond: drafts(() => 'dismissed') })
    await screen.findByRole('article')
    expect(within(card()).getAllByRole('button').map(nameOf)).toEqual(['忽略', '采纳', '其他处理'])
    const x = within(card()).getByRole('button', { name: '忽略' })
    expect(x).toHaveClass('pm-dismiss')
    expect(x.closest('.pm-dreams-draft-head')!.querySelector('h3')).toHaveTextContent('提交信息用英文')
    expect(x.querySelector('.pm-dismiss-label')).toHaveTextContent('忽略')
    expect(within(card()).getByRole('button', { name: '采纳' })).toHaveClass('pm-btn--primary')
    fireEvent.click(x)
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [{ decisionId: 'pd_run1', itemId: 'i1' }] })
    await waitFor(() => { expect(card()).toHaveTextContent('已忽略') })
    expect(within(card()).queryByRole('button')).toBeNull()
  })

  it('采纳在途和采纳以后：卡上没有叉', async () => {
    let release!: (r: MemoryCommandResult) => void
    renderDreams({ report: withDrafts(draftItem()), respond: c => (c.cmd === 'review-drafts' ? new Promise<MemoryCommandResult>((resolve) => { release = resolve }) : undefined) })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    expect(within(card()).queryByRole('button', { name: '忽略' })).toBeNull()
    release({ ok: true, cmd: 'review-drafts', reviewDrafts: [{ decisionId: 'pd_run1', itemId: 'i1', outcome: 'adopted', memoryId: 'm_new', receiptOp: 'op_1' }] })
    await waitFor(() => { expect(card()).toHaveTextContent('已新建「提交信息用英文」。') })
    expect(within(card()).queryByRole('button', { name: '忽略' })).toBeNull()
  })

  for (const [kind, report] of [['新建稿', () => withDrafts(draftItem())], ['细化稿', () => withProposals(proposal())]] as const) {
    it(`${kind}点「其他处理」：按钮行换成面板，有「直接处理」「交给模型处理」两块，叉收起；直接处理的「忽略」发 dismiss、面板收起、写已忽略`, async () => {
      const { commands } = renderDreams({ report: report(), respond: drafts(() => 'dismissed'), init: { model: 'deepseek-v4-flash' } })
      await screen.findByRole('article')
      other()
      expect(within(card()).queryByRole('button', { name: '其他处理' })).toBeNull()
      expect(within(card()).queryByRole('button', { name: '采纳' })).toBeNull()
      expect(card().querySelector('.pm-dismiss')).toBeNull()
      const direct = within(card()).getByRole('group', { name: '直接处理' })
      expect(within(card()).getByRole('group', { name: '交给模型处理' })).toHaveTextContent('模型按你的要求出改写稿，先给你看对照，确认后才改')
      expect(within(direct).getAllByRole('button').map(b => b.textContent)).toEqual(['忽略'])
      fireEvent.click(within(direct).getByRole('button', { name: '忽略' }))
      expect(sent(commands, 'review-drafts')).toEqual([{ cmd: 'review-drafts', action: 'dismiss', items: [commandOfKind(kind)] }])
      await waitFor(() => { expect(card()).toHaveTextContent('已忽略') })
      expect(within(card()).queryByRole('group', { name: '直接处理' })).toBeNull()
    })
  }
  /** 夹具里两种稿在 review-drafts 里的一项。 */
  function commandOfKind(kind: '新建稿' | '细化稿') {
    return kind === '新建稿' ? { decisionId: 'pd_run1', itemId: 'i1' } : { decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }
  }

  it('写要求交给模型：发一条带 dreamDraft、不带 memories 的 draft-edit；细化稿带来源；常用要求只填模板、不发命令', async () => {
    const respond = (c: MemoryCommand) => (c.cmd === 'draft-edit' ? new Promise<MemoryCommandResult>(() => {}) : undefined)
    const { commands } = renderDreams({ report: withDrafts(draftItem()), respond, init: { model: 'deepseek-v4-flash' } })
    await screen.findByRole('article')
    other()
    const requests = within(card()).getByRole('group', { name: '常用要求' })
    expect(within(requests).getAllByRole('button').map(b => b.textContent)).toEqual(['纠正内容', '补充信息'])
    fireEvent.click(within(requests).getByRole('button', { name: '纠正内容' }))
    expect(within(card()).getByRole('textbox', { name: '想怎么处理这份稿？' })).toHaveValue('「___」已经不对了，现在是「___」，以这个为准。')
    fireEvent.click(within(requests).getByRole('button', { name: '补充信息' }))
    expect(within(card()).getByRole('textbox', { name: '想怎么处理这份稿？' })).toHaveValue('补上：___（原文没有，按我写的加）。')
    expect(sent(commands, 'draft-edit')).toEqual([])
    ask('标题不超过 72 个字符也写上')
    await handOff()
    expect(sent(commands, 'draft-edit')).toEqual([{ cmd: 'draft-edit', dreamDraft: { decisionId: 'pd_run1', itemId: 'i1' }, request: '标题不超过 72 个字符也写上' }])
  })

  it('细化稿交给模型：dreamDraft 带 source drill', async () => {
    const respond = (c: MemoryCommand) => (c.cmd === 'draft-edit' ? new Promise<MemoryCommandResult>(() => {}) : undefined)
    const { commands } = renderDreams({ report: withProposals(proposal()), respond, init: { model: 'deepseek-v4-flash' } })
    await screen.findByRole('article')
    other()
    ask('写上版本号')
    await handOff()
    expect(sent(commands, 'draft-edit')).toEqual([{ cmd: 'draft-edit', dreamDraft: { decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill' }, request: '写上版本号' }])
  })

  it('新建稿：对照左栏「梦境的稿」；「应用」发带 revised 的采纳；报告重取后结果行写按要求改过、带撤销和「去修改 ›」，记忆卡画改后稿', async () => {
    let state: 'open' | 'adopted' = 'open'
    const item = () => (state === 'open' ? draftItem() : draftItem({ draftState: 'adopted', receiptOp: 'op_9', memoryId: 'm_new', isAdoptable: false }))
    const { commands } = renderDreams({
      report: () => reportResult([run({ review: reviewOf([item()]) })]),
      init: { model: 'deepseek-v4-flash' },
      respond: (c) => {
        if (c.cmd === 'draft-edit') return drafted('用户要求提交信息一律用英文写，标题不超过 72 个字符。', '提交信息用英文，标题限长')
        if (c.cmd !== 'review-drafts') return undefined
        state = 'adopted'
        return drafts(() => 'adopted', { memoryId: 'm_new', receiptOp: 'op_9' })(c)
      },
    })
    await screen.findByRole('article')
    other()
    ask('补上标题长度')
    await handOff()
    expect(within(card()).getByRole('region', { name: '梦境的稿' })).toHaveTextContent('用户要求提交信息一律用英文写。')
    expect(within(card()).getByRole('region', { name: '改后' })).toHaveTextContent('标题不超过 72 个字符')
    const reportsBefore = sent(commands, 'dreams-report').length
    fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
    expect(sent(commands, 'review-drafts')).toEqual([{
      cmd: 'review-drafts', action: 'adopt',
      items: [{ decisionId: 'pd_run1', itemId: 'i1', revised: { content: '用户要求提交信息一律用英文写，标题不超过 72 个字符。', summary: '提交信息用英文，标题限长' } }],
    }])
    await waitFor(() => { expect(sent(commands, 'dreams-report').length).toBeGreaterThan(reportsBefore) })
    await waitFor(() => { expect(card()).toHaveTextContent('按你的要求改过，已新建「提交信息用英文」。') })
    expect(within(card()).getByRole('button', { name: '撤销' })).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: '去修改 ›' })).toBeInTheDocument()
    expect(card().querySelector('.pm-mc-text')!.textContent).toBe('用户要求提交信息一律用英文写，标题不超过 72 个字符。')
    expect(within(card()).queryByRole('region', { name: '梦境的稿' })).toBeNull()
  })

  it('细化稿不带摘要：对照里没有摘要一行；「应用」的 revised 不带 summary；报告重取后写给那条补上内容、记忆卡画改后稿', async () => {
    let state: 'open' | 'adopted' = 'open'
    const one = () => (state === 'open' ? proposal() : proposal({ state: 'adopted', receiptOp: 'pd_run1:drill:1', isAdoptable: false }))
    const { commands } = renderDreams({
      report: () => withProposals(one()),
      init: { model: 'deepseek-v4-flash' },
      respond: (c) => {
        if (c.cmd === 'draft-edit') return drafted('用 pnpm 9，锁文件要提交。', '')
        if (c.cmd !== 'review-drafts') return undefined
        state = 'adopted'
        return drafts(() => 'adopted', { memoryId: 'm1', receiptOp: 'pd_run1:drill:1' })(c)
      },
    })
    await screen.findByRole('article')
    other()
    ask('写上版本号')
    await handOff()
    expect(within(card()).getByRole('region', { name: '梦境的稿' })).not.toHaveTextContent('摘要')
    const reportsBefore = sent(commands, 'dreams-report').length
    fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
    expect(sent(commands, 'review-drafts')).toEqual([{
      cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run1', itemId: 'pd_run1:drill:1', source: 'drill', revised: { content: '用 pnpm 9，锁文件要提交。' } }],
    }])
    await waitFor(() => { expect(sent(commands, 'dreams-report').length).toBeGreaterThan(reportsBefore) })
    await waitFor(() => { expect(card()).toHaveTextContent('按你的要求改过，已给「包管理」补上内容。') })
    expect(within(card()).getByRole('button', { name: '撤销' })).toBeInTheDocument()
    expect(card().querySelector('.pm-mc-text')!.textContent).toBe('用 pnpm 9，锁文件要提交。')
  })

  it('「放弃」回到写要求、要求还在；「再改改」带上一稿和此前的要求再发；「取消」收起面板、不发命令', async () => {
    const { commands } = renderDreams({
      report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' },
      respond: c => (c.cmd === 'draft-edit' ? drafted('第一稿', '摘要一') : undefined),
    })
    await screen.findByRole('article')
    other()
    ask('补上标题长度')
    await handOff()
    fireEvent.click(within(card()).getByRole('button', { name: '放弃' }))
    expect(within(card()).getByRole('textbox', { name: '想怎么处理这份稿？' })).toHaveValue('补上标题长度')
    await handOff()
    fireEvent.click(within(card()).getByRole('button', { name: '再改改' }))
    ask('再短一点')
    await handOff()
    expect(sent(commands, 'draft-edit').at(-1)).toEqual({
      cmd: 'draft-edit', dreamDraft: { decisionId: 'pd_run1', itemId: 'i1' }, request: '再短一点', priorRequests: ['补上标题长度'],
      previous: { content: '第一稿', summary: '摘要一', name: '提交信息用英文', tags: [] },
    })
    fireEvent.click(within(card()).getByRole('button', { name: '再改改' }))
    fireEvent.click(within(card()).getByRole('button', { name: '取消' }))
    expect(within(card()).getByRole('button', { name: '其他处理' })).toBeInTheDocument()
    expect(within(card()).getByRole('button', { name: '忽略' })).toHaveClass('pm-dismiss')
    expect(sent(commands, 'review-drafts')).toEqual([])
  })

  it('补证稿、补回稿的「其他处理」：只有提问、一句原因和「忽略」，没有「交给模型处理」', async () => {
    const corroborate = draftItem({ draft: { ...draftItem().draft!, adopt: { kind: 'corroborate', memoryId: 'm_old' } } })
    const first = renderDreams({ report: withDrafts(corroborate), init: { model: 'deepseek-v4-flash' } })
    await screen.findByRole('article')
    other()
    expect(card()).toHaveTextContent('想怎么处理这份稿？')
    expect(card()).toHaveTextContent('这份稿只给已有的记忆补上出处，不写新内容，没有可改的稿。')
    expect(within(card()).queryByRole('group', { name: '交给模型处理' })).toBeNull()
    expect(within(within(card()).getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)).toEqual(['忽略'])
    first.unmount()
    renderDreams({ report: withProposals(proposal({ kind: 'recovered', summary: '以前用 npm', factTime: '2024-03' })), init: { model: 'deepseek-v4-flash' } })
    await screen.findByRole('article')
    other()
    expect(card()).toHaveTextContent('这份稿依据当时的对话补回过去的一个版本，只记进历史，不改现在的内容。')
    expect(within(card()).queryByRole('group', { name: '交给模型处理' })).toBeNull()
    expect(within(within(card()).getByRole('group', { name: '直接处理' })).getAllByRole('button').map(b => b.textContent)).toEqual(['忽略'])
  })

  it('细化稿采纳回过目标改过：没有按钮行，只剩稿名一行的「忽略」叉', async () => {
    renderDreams({ report: withProposals(proposal()), respond: drafts(() => 'stale') })
    fireEvent.click(within(await screen.findByRole('article')).getByRole('button', { name: '采纳' }))
    await waitFor(() => { expect(card()).toHaveTextContent('「包管理」在这份稿之后改过') })
    expect(within(card()).getAllByRole('button').map(nameOf)).toEqual(['忽略', '对照原文'])
    expect(within(card()).getByRole('button', { name: '忽略' })).toHaveClass('pm-dismiss')
  })

  for (const code of ['stale', 'not-found'] as const) {
    it(`生成回 ${code}：面板写这份稿刚在别处处理过或变过`, async () => {
      renderDreams({ report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' }, respond: c => (c.cmd === 'draft-edit' ? { ok: false, cmd: 'draft-edit', code, detail: 'x' } : undefined) })
      await screen.findByRole('article')
      other()
      ask('补上标题长度')
      await handOff()
      expect(card()).toHaveTextContent('这份稿刚在别处处理过或变过，没有生成。')
    })
  }

  const unreadableCases = [
    ['zh', zh, '这份稿读不出或内容不完整，没有交给模型。'],
    ['en', en, "This draft couldn't be read or is incomplete, so it wasn't sent to the model."],
  ] as const
  for (const [locale, words, expected] of unreadableCases) {
    it(`生成回 failed（${locale}）：面板写本地的「读不出或内容不完整」，不露服务端原话`, async () => {
      const raw = '服务端的中文原话'
      renderDreams({ locale, report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' }, respond: c => (c.cmd === 'draft-edit' ? { ok: false, cmd: 'draft-edit', code: 'failed', detail: raw } : undefined) })
      await screen.findByRole('article')
      fireEvent.click(within(card()).getByRole('button', { name: words['pending.unified.other'] }))
      fireEvent.change(within(card()).getByRole('textbox', { name: words['dreams.drafts.ask'] }), { target: { value: '补上标题长度' } })
      await act(async () => { fireEvent.click(within(card()).getByRole('button', { name: words['pending.unified.handOff'] })) })
      await waitFor(() => { expect(card()).toHaveTextContent(expected) })
      expect(card()).not.toHaveTextContent(raw)
    })
  }

  it('生成回别的错误：照公共件的文案', async () => {
    renderDreams({ report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' }, respond: c => (c.cmd === 'draft-edit' ? { ok: false, cmd: 'draft-edit', code: 'llm-invalid-output', detail: 'x' } : undefined) })
    await screen.findByRole('article')
    other()
    ask('补上标题长度')
    await handOff()
    expect(card()).toHaveTextContent('模型返回的内容格式不对，再试一次。')
    expect(card()).not.toHaveTextContent('这份稿刚在别处处理过或变过')
  })

  it('进选择模式：开着的面板收起，卡上没有叉和按钮行、只有复选框；批量采纳的命令里没有 revised', async () => {
    const { commands } = renderDreams({
      report: withDrafts(draftItem({ id: 'a' }), draftItem({ id: 'b', draft: { ...draftItem().draft!, content: '另一份' } })),
      init: { model: 'deepseek-v4-flash' }, respond: drafts(() => 'adopted'),
    })
    await screen.findAllByRole('article')
    fireEvent.click(within(cardOf('用户要求')).getByRole('button', { name: '其他处理' }))
    fireEvent.change(within(cardOf('用户要求')).getByRole('textbox', { name: '想怎么处理这份稿？' }), { target: { value: '写过的要求' } })
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    for (const c of cards()) {
      expect(within(c).queryByRole('button')).toBeNull()
      expect(within(c).getByRole('checkbox')).toBeInTheDocument()
    }
    fireEvent.click(within(block()).getByRole('button', { name: '全选' }))
    fireEvent.click(within(block()).getByRole('button', { name: '采纳所选' }))
    expect(sent(commands, 'review-drafts')).toEqual([{ cmd: 'review-drafts', action: 'adopt', items: [{ decisionId: 'pd_run1', itemId: 'a' }, { decisionId: 'pd_run1', itemId: 'b' }] }])
  })

  it('退出选择模式后：写过的要求不保留', async () => {
    renderDreams({ report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' } })
    await screen.findByRole('article')
    other()
    ask('写过的要求')
    fireEvent.click(within(block()).getByRole('button', { name: '选择' }))
    fireEvent.click(within(screen.getByRole('group', { name: '稿的批量操作' })).getByRole('button', { name: '取消' }))
    other()
    expect(within(card()).getByRole('textbox', { name: '想怎么处理这份稿？' })).toHaveValue('')
  })

  for (const [outcome, text] of [['busy', '这次运行还在记录，稍后再试。'], ['failed', '没处理成，再试一次。']] as const) {
    it(`「应用」回 ${outcome}：面板留在对照、能再点「应用」，卡上写没处理成那句`, async () => {
      const { commands } = renderDreams({
        report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' },
        respond: c => (c.cmd === 'draft-edit' ? drafted('改后', '摘要') : drafts(() => outcome)(c)),
      })
      await screen.findByRole('article')
      other()
      ask('改一处')
      await handOff()
      fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
      await waitFor(() => { expect(card()).toHaveTextContent(text) })
      expect(within(card()).getByRole('region', { name: '改后' })).toBeInTheDocument()
      fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
      await waitFor(() => { expect(sent(commands, 'review-drafts')).toHaveLength(2) })
    })
  }

  it.each([
    ['stale', '这份稿刚在别处处理过，或要补出处的那条之后改过。'],
    ['gone', '这份稿已经不在了。'],
  ] as const)('新建稿「应用」回 %s：卡换成那句没处理成，面板卸掉', async (outcome, text) => {
    renderDreams({
      report: withDrafts(draftItem()), init: { model: 'deepseek-v4-flash' },
      respond: c => (c.cmd === 'draft-edit' ? drafted('改后', '摘要') : drafts(() => outcome)(c)),
    })
    await screen.findByRole('article')
    other()
    ask('改一处')
    await handOff()
    fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
    await waitFor(() => { expect(card()).toHaveTextContent(text) })
    expect(within(card()).queryByRole('region', { name: '改后' })).toBeNull()
    expect(within(card()).queryByRole('button', { name: '应用' })).toBeNull()
  })

  it.each([
    ['stale', '「包管理」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。'],
    ['gone', '「包管理」已经不在了，没有写入。'],
  ] as const)('细化稿「应用」回 %s：照采纳回过目标改过、读不到，面板卸掉，没有按钮行，只剩稿名一行的叉', async (outcome, text) => {
    renderDreams({
      report: withProposals(proposal()), init: { model: 'deepseek-v4-flash' },
      respond: c => (c.cmd === 'draft-edit' ? drafted('改后', '') : drafts(() => outcome)(c)),
    })
    await screen.findByRole('article')
    other()
    ask('改一处')
    await handOff()
    fireEvent.click(within(card()).getByRole('button', { name: '应用' }))
    await waitFor(() => { expect(card()).toHaveTextContent(text) })
    expect(within(card()).queryByRole('region', { name: '改后' })).toBeNull()
    expect(within(card()).getAllByRole('button').map(nameOf)).toEqual(['忽略', '对照原文'])
    expect(within(card()).getByRole('button', { name: '忽略' })).toHaveClass('pm-dismiss')
  })
})
