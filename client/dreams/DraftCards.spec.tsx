// 等你看的稿：稿卡的写法、各种结果、选择模式。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MemoryCommand, MemoryCommandResult } from '../../src/gui/contract.ts'
import { APP, BLOG, GLOBAL, checkups, draftItem, renderDreams, reportResult, reviewOf, run } from './test-fixtures.tsx'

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
