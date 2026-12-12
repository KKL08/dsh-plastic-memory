import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, PendingItem, ReviewDraftOutcome } from '../../src/gui/contract.ts'
import { createNavStore } from '../nav.ts'
import { NOW } from '../test-utils.tsx'
import { cardOfTitle, rowLabels, setup, view } from './test-pending.tsx'

// 记忆梦境交给用户的稿：在待处理的「建议关注」里，和别的卡同一副骨架；处理后收成一行结果。

type Draft = Extract<PendingItem, { kind: 'dreams-draft' }>

const DAY = 86_400_000
const APP = { kind: 'workspace', workspacePath: '/w/app' } as const
/** 这次运行收尾在 10 月 15 日，依据的那段对话在 10 月 12 日。 */
const RUN_AT = NOW - 2 * DAY
const TALK_AT = NOW - 5 * DAY

const CREATE = '记忆梦境想新增一条记忆'
const CORROBORATE = '记忆梦境想给一条记忆补上出处'
const REFINE = '记忆梦境想补充一条记忆'
const RECOVERED = '记忆梦境想补回一个历史版本'

const create: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'i1', source: 'review' }, draftKind: 'create',
  runAt: RUN_AT, conversationAt: TALK_AT, scopes: [APP], name: '提交信息用英文', type: 'preference', summary: '提交信息一律用英文',
  content: '用户要求提交信息一律用英文写。', provenance: 'inferred', excerpts: [{ sessionId: 's1', seq: 12, speaker: 'user', text: '以后 commit 都用英文' }],
}
const corroborate: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'i2', source: 'review' }, draftKind: 'corroborate',
  runAt: RUN_AT, conversationAt: TALK_AT, scopes: [APP], name: '提交规范', type: 'preference', summary: '标题不超过 72 字符', content: '提交标题不超过 72 个字符。',
  provenance: 'stated', target: { memoryId: 'm2', scope: APP, name: '提交规范', original: '提交标题不超过 72 个字符。', type: 'preference' },
  excerpts: [{ sessionId: 's1', seq: 20, speaker: 'user', text: '标题别超过 72 个字' }],
}
const refine: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'pd_1:drill:1', source: 'drill' }, draftKind: 'refine',
  runAt: RUN_AT, scopes: [APP], name: '宿主钉版', type: 'reference', content: '宿主钉在 0.2.2-rc.5，因为更早的版本没有右侧栏插槽。',
  reason: '原来只写了版本，没写原因。', target: { memoryId: 'm3', scope: APP, name: '宿主钉版', original: '宿主钉在 0.2.2-rc.5。', type: 'reference' }, excerpts: [],
}
const recovered: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'pd_1:drill:2', source: 'drill' }, draftKind: 'recovered',
  runAt: RUN_AT, scopes: [APP], name: '部署流程', type: 'workflow', summary: '那一版写了回滚步骤', content: '发布走 Actions；出错时回滚到上一个 tag。',
  target: { memoryId: 'm4', scope: APP, name: '部署流程', original: '发布走 Actions。', type: 'workflow' }, excerpts: [],
}

/** 建议块的各行（「建议：…」「理由：…」）。 */
const planRows = (el: HTMLElement) => [...el.querySelectorAll('.pm-plan .pm-plan-sec')].map(sec => sec.textContent)
/** 卡底按钮左边的后果说明；没有为 undefined。 */
const consequenceOf = (el: HTMLElement) => el.querySelector('.pm-unified-actions > .pm-unified-consequence')?.textContent ?? undefined

/** review-drafts 回这一份的结果；其余命令照常成功。 */
const drafts = (outcome: ReviewDraftOutcome, extra: { receiptOp?: string; memoryId?: string } = {}) => (c: MemoryCommand): MemoryCommandResult => (c.cmd === 'review-drafts'
  ? { ok: true, cmd: c.cmd, reviewDrafts: c.items.map(i => ({ decisionId: i.decisionId, itemId: i.itemId, outcome, ...extra })) }
  : { ok: true, cmd: c.cmd })

describe('待处理：记忆梦境的稿', () => {
  it('四种稿各有标题；新建、补充的稿有「其他处理」，补出处、补回的只有「按建议处理」；右上角的叉都叫「忽略」', () => {
    setup([create, corroborate, refine, recovered])
    for (const title of [CREATE, REFINE]) expect(rowLabels(cardOfTitle(title))).toEqual(['其他处理', '按建议处理'])
    for (const title of [CORROBORATE, RECOVERED]) expect(rowLabels(cardOfTitle(title))).toEqual(['按建议处理'])
    for (const title of [CREATE, CORROBORATE, REFINE, RECOVERED]) {
      expect(cardOfTitle(title).querySelector('.pm-pending-head .pm-dismiss')).toHaveAttribute('aria-label', '忽略')
    }
  })

  it('回看补记的稿：标题下写那段对话的日期，依据行只有原话、不写是哪次对话', () => {
    setup([create, corroborate])
    const el = cardOfTitle(CREATE)
    expect(within(el).getByText('从 10 月 12 日的对话里推断出来的，没有直接写入。')).toBeInTheDocument()
    expect(within(cardOfTitle(CORROBORATE)).getByText('从 10 月 12 日的对话里找到了这条记忆的出处。')).toBeInTheDocument()
    const evidence = el.querySelector('.pm-draft-evidence')
    expect(evidence).toHaveTextContent(/^依据是你的原话：「以后 commit 都用英文」$/)
  })

  it('回看补记的稿依据的消息没记时刻：标题下改写记忆梦境哪天回看时推断的，日期是运行那天', () => {
    const { conversationAt: _a, ...noTalk } = create
    const { conversationAt: _b, ...noTalkCorroborate } = corroborate
    setup([noTalk, noTalkCorroborate])
    expect(within(cardOfTitle(CREATE)).getByText('记忆梦境 10 月 15 日回看对话时推断出来的，没有直接写入。')).toBeInTheDocument()
    expect(within(cardOfTitle(CORROBORATE)).getByText('记忆梦境 10 月 15 日回看对话时找到了这条记忆的出处。')).toBeInTheDocument()
  })

  it('稿还不是一条记忆：卡上的正文只画竖线和正文，不带类型、来源、日期那一行；下钻稿「对照原文」里的原文照旧', async () => {
    const { gateway } = setup([create, refine], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm9' }) })
    for (const title of [CREATE, REFINE]) {
      expect(cardOfTitle(title).querySelector('.pm-mc-text')).not.toBeNull()
      expect(cardOfTitle(title).querySelector('.pm-mc-meta')).toBeNull()
    }
    await act(async () => { fireEvent.click(within(cardOfTitle(CREATE)).getByRole('button', { name: '按建议处理' })) })
    act(() => { gateway.setView('pending', view(refine)) })
    expect(document.querySelector('.pm-pending-item--result .pm-mc-meta')).toBeNull()
  })

  it('新建的稿来自你的原话：标题下写你在哪天的对话里说过、当时没有写入；依据的消息没记时刻时改写记忆梦境哪天回看时发现的', () => {
    const stated: Draft = { ...create, provenance: 'stated' }
    const { conversationAt: _a, ...noTalk } = stated
    setup([stated, { ...noTalk, ref: { ...create.ref, itemId: 'i9' }, name: '另一份' }])
    const [said, byRun] = screen.getAllByRole('heading', { level: 3, name: CREATE }).map(h => h.closest('article') as HTMLElement)
    expect(within(said!).getByText('你在 10 月 12 日的对话里说过，当时没有写入。')).toBeInTheDocument()
    expect(within(byRun!).getByText('记忆梦境 10 月 15 日回看对话时发现你说过，当时没有写入。')).toBeInTheDocument()
  })

  it('下钻的稿要补的那条已经不在了：标题下写运行那天想补充一条记忆、它现在已经不在了，不写那条的名字', () => {
    const { name: _n, ...gone } = refine
    setup([{ ...gone, target: { memoryId: 'm3', scope: APP, isGone: true } }])
    expect(within(cardOfTitle(REFINE)).getByText('记忆梦境 10 月 15 日整理时想补充一条记忆，它现在已经不在了。')).toBeInTheDocument()
  })

  it('下钻的稿要补的那条已进最近删除（名字还读得到）：同样写它现在已经不在了，不写名字', () => {
    setup([{ ...refine, target: { ...refine.target!, isGone: true } }])
    const el = cardOfTitle(REFINE)
    expect(within(el).getByText('记忆梦境 10 月 15 日整理时想补充一条记忆，它现在已经不在了。')).toBeInTheDocument()
    expect(el.querySelector('.pm-pending-note')).not.toHaveTextContent('宿主钉版')
  })

  it('下钻的稿要补的那条所在的文件读不出（读不到名字，但没说不在）：按普通那句写，名字写成读不到', () => {
    const { name: _n, ...unread } = refine
    setup([{ ...unread, target: { memoryId: 'm3', scope: APP } }])
    const el = cardOfTitle(REFINE)
    expect(within(el).getByText('记忆梦境 10 月 15 日整理时发现「app 里一条名字读不到的记忆」缺了内容。')).toBeInTheDocument()
    expect(el).not.toHaveTextContent('已经不在了')
  })

  it('下钻的稿：标题下写运行那天发现哪条缺了什么，建议块写补什么和模型的理由，原文收在「对照原文」里', () => {
    setup([refine, recovered])
    const el = cardOfTitle(REFINE)
    expect(within(el).getByText('记忆梦境 10 月 15 日整理时发现「宿主钉版」缺了内容。')).toBeInTheDocument()
    expect(within(cardOfTitle(RECOVERED)).getByText('记忆梦境 10 月 15 日整理时发现「部署流程」以前的版本里有现在缺的内容。')).toBeInTheDocument()
    expect(planRows(el)).toEqual(['建议：补进这条记忆。', '理由：原来只写了版本，没写原因。'])
    expect(planRows(cardOfTitle(RECOVERED))).toEqual(['建议：补回这个历史版本。'])
    expect(within(el).queryByText('宿主钉在 0.2.2-rc.5。')).toBeNull()
    fireEvent.click(within(el).getByRole('button', { name: '对照原文' }))
    expect(within(el).getByText('宿主钉在 0.2.2-rc.5。')).toBeInTheDocument()
  })

  it('建议块：「建议」只写采纳做什么，说明行写过的来由不再写；推断来的新建稿没有说明行之外的理由，不出「理由」', () => {
    setup([create])
    const el = cardOfTitle(CREATE)
    expect(planRows(el)).toEqual(['建议：新增这条记忆。'])
    expect(el.querySelector('.pm-plan')).not.toHaveTextContent('推断')
  })

  it('建议块：原话新建的稿和已有记忆很接近或说法不同，「理由」只写交给你定的原因；不知道是哪条时写已有的记忆；采纳的后果在卡底按钮左边', () => {
    const stated: Draft = { ...create, provenance: 'stated', related: { memoryId: 'm7', scope: APP, relation: 'near', name: '提交规范' } }
    const conflict: Draft = { ...stated, ref: { ...create.ref, itemId: 'i8' }, related: { ...stated.related!, relation: 'conflict' } }
    const { related: _r, ...unknown } = { ...stated, ref: { ...create.ref, itemId: 'i9' } }
    setup([stated, conflict, unknown])
    const cards = screen.getAllByRole('heading', { level: 3, name: CREATE }).map(h => h.closest('article') as HTMLElement)
    expect(cards.map(planRows)).toEqual([
      ['建议：新增这条记忆。', '理由：和「提交规范」很接近，所以交给你定。'],
      ['建议：新增这条记忆。', '理由：和「提交规范」说法不同，所以交给你定。'],
      ['建议：新增这条记忆。', '理由：和已有的记忆很接近，所以交给你定。'],
    ])
    expect(cards.map(consequenceOf)).toEqual(Array(3).fill('采纳后两条都在，之后由记忆梦境或体检处理。'))
  })

  it('建议块：建议放进全局的新建稿，「理由」写它适合所有项目，卡底按钮左边写采纳后先记在本项目', () => {
    setup([{ ...create, isGlobalCandidate: true }])
    expect(planRows(cardOfTitle(CREATE))).toEqual(['建议：新增这条记忆。', '理由：看起来适合所有项目。'])
    expect(consequenceOf(cardOfTitle(CREATE))).toBe('采纳后仍记在本项目，之后可以提升为全局。')
  })

  it('原话新建、和已有记忆接近又像是全局的稿：两句原因、两句后果各按先后接起来；推断来的、补出处的稿卡底没有后果说明', () => {
    setup([{ ...create, provenance: 'stated', isGlobalCandidate: true, related: { memoryId: 'm7', scope: APP, relation: 'near', name: '提交规范' } }, corroborate])
    expect(planRows(cardOfTitle(CREATE))).toEqual(['建议：新增这条记忆。', '理由：和「提交规范」很接近，所以交给你定。看起来适合所有项目。'])
    expect(consequenceOf(cardOfTitle(CREATE))).toBe('采纳后两条都在，之后由记忆梦境或体检处理。采纳后仍记在本项目，之后可以提升为全局。')
    expect(consequenceOf(cardOfTitle(CORROBORATE))).toBeUndefined()
  })

  it('建议块：补出处的稿「建议」写补上哪天的对话（没记时刻时写找到的那段），目标是全局记忆时写明；「理由」写内容不变', () => {
    const GLOBAL = { kind: 'global' } as const
    const { conversationAt: _a, ...noTalk } = { ...corroborate, ref: { ...corroborate.ref, itemId: 'k2' } }
    const toGlobal: Draft = { ...corroborate, ref: { ...corroborate.ref, itemId: 'k3' }, scopes: [APP, GLOBAL], target: { ...corroborate.target!, scope: GLOBAL } }
    setup([corroborate, noTalk, toGlobal])
    expect(screen.getAllByRole('heading', { level: 3, name: CORROBORATE }).map(h => planRows(h.closest('article') as HTMLElement))).toEqual([
      ['建议：补上 10 月 12 日这次对话作为出处。', '理由：内容不变，只多一处可以回查的来源。'],
      ['建议：补上找到的那段对话作为出处。', '理由：内容不变，只多一处可以回查的来源。'],
      ['建议：给这条全局记忆补上 10 月 12 日这次对话作为出处。', '理由：内容不变，只多一处可以回查的来源。'],
    ])
  })

  it('补出处的稿：正文画要补出处的那条记忆（名字、原文），稿的文字只留在依据行', () => {
    setup([{ ...corroborate, content: '稿里写的提交标题规则。', name: '稿的名字' }])
    const el = cardOfTitle(CORROBORATE)
    const body = within(el).getByRole('region', { name: '提交规范' })
    expect(body.querySelector('.pm-mc-text')).toHaveTextContent(/^提交标题不超过 72 个字符。$/)
    expect(el).not.toHaveTextContent('稿里写的提交标题规则。')
    expect(el.querySelector('.pm-draft-evidence')).toHaveTextContent('依据是你的原话：「标题别超过 72 个字」')
  })

  it('按建议处理：发采纳，收成一行「已采纳」带撤销和「去修改 ›」；撤销后原地写已撤销，不再给撤销', async () => {
    const { commands, gateway } = setup([create], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm9' }) })
    await act(async () => { fireEvent.click(within(cardOfTitle(CREATE)).getByRole('button', { name: '按建议处理' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [create.ref] })
    act(() => { gateway.setView('pending', view()) })
    const result = document.querySelector('.pm-pending-item--result') as HTMLElement
    expect(result).toHaveTextContent('已采纳')
    expect(result).toHaveTextContent('已新建「提交信息用英文」。')
    expect(within(result).getByText('用户要求提交信息一律用英文写。')).toBeInTheDocument()
    expect(within(result).getByRole('button', { name: '去修改 ›' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(result).getByRole('button', { name: '撤销' })) })
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_1', op: 'op9' })
    const undone = document.querySelector('.pm-pending-item--result') as HTMLElement
    expect(undone).toHaveTextContent('已撤销')
    expect(undone).toHaveTextContent('这次采纳已撤销。')
    expect(within(undone).queryByRole('button', { name: '撤销' })).toBeNull()
    expect(within(undone).queryByRole('button', { name: '去修改 ›' })).toBeNull()
  })

  it('采纳后的「去修改 ›」：补出处的稿跳到目标那条所在的范围、打开它的详情', async () => {
    const GLOBAL = { kind: 'global' } as const
    const nav = createNavStore()
    const toGlobal: Draft = { ...corroborate, scopes: [APP, GLOBAL], target: { ...corroborate.target!, scope: GLOBAL } }
    const { gateway } = setup([toGlobal], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm2' }) }, nav)
    await act(async () => { fireEvent.click(within(cardOfTitle(CORROBORATE)).getByRole('button', { name: '按建议处理' })) })
    act(() => { gateway.setView('pending', view()) })
    fireEvent.click(screen.getByRole('button', { name: '去修改 ›' }))
    expect(nav.get()).toMatchObject({ view: 'library', scope: GLOBAL, memoryId: 'm2', detail: true })
  })

  it('忽略：发忽略，收成一行「已忽略」，不带撤销，也不画稿', async () => {
    const { commands, gateway } = setup([create], { respond: drafts('dismissed') })
    await act(async () => { fireEvent.click(within(cardOfTitle(CREATE)).getByRole('button', { name: '忽略' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [create.ref] })
    act(() => { gateway.setView('pending', view()) })
    const result = document.querySelector('.pm-pending-item--result') as HTMLElement
    expect(result).toHaveTextContent('已忽略')
    expect(result).toHaveTextContent('这份稿不会再出现在这里。')
    expect(within(result).queryByRole('button')).toBeNull()
    expect(within(result).queryByText('用户要求提交信息一律用英文写。')).toBeNull()
  })

  it.each([
    ['补充的稿，目标改过', refine, REFINE, 'stale', '「宿主钉版」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。'],
    ['补充的稿，目标不在了', refine, REFINE, 'gone', '「宿主钉版」已经不在了，没有写入。'],
    ['补出处的稿，目标改过', corroborate, CORROBORATE, 'stale', '这份稿刚在别处处理过，或要补出处的那条之后改过。'],
  ] as const)('采纳时%s：卡留着写明原因，只剩右上角的「忽略」', async (_label, item, title, outcome, text) => {
    setup([item], { respond: drafts(outcome) })
    await act(async () => { fireEvent.click(within(cardOfTitle(title)).getByRole('button', { name: '按建议处理' })) })
    const el = cardOfTitle(title)
    expect(within(el).getByText(text)).toBeInTheDocument()
    expect(el.querySelector('.pm-unified-actions')).toBeNull()
    expect(within(el).getAllByRole('button').map(b => b.getAttribute('aria-label') ?? b.textContent)).not.toContain('按建议处理')
    expect(within(el).getByRole('button', { name: '忽略' })).toBeInTheDocument()
  })

  it('忽略时这份稿刚在别处处理过：卡外写一句没有生效', async () => {
    setup([create], { respond: drafts('stale') })
    await act(async () => { fireEvent.click(within(cardOfTitle(CREATE)).getByRole('button', { name: '忽略' })) })
    expect(screen.getByRole('alert')).toHaveTextContent(`你对「${CREATE}」的选择没有生效`)
  })

  it('其他处理：新建的稿交给模型改稿，面板里也能直接忽略', async () => {
    const { commands } = setup([create], { respond: drafts('dismissed') })
    fireEvent.click(within(cardOfTitle(CREATE)).getByRole('button', { name: '其他处理' }))
    expect(screen.getByText('想怎么处理这份稿？')).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(screen.getByRole('group', { name: '直接处理' })).getByRole('button', { name: '忽略' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [create.ref] })
  })
})

describe('待处理：定位到某一份稿', () => {
  const scrollIntoView = vi.fn()
  beforeEach(() => { scrollIntoView.mockClear(); Element.prototype.scrollIntoView = scrollIntoView })
  afterEach(() => { delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView })

  it('导航目标带稿的引用：那一张闪一次、接住焦点；同一批里 id 相同的另一份稿不闪', async () => {
    const twin: Draft = { ...refine, ref: { decisionId: 'pd_1', itemId: 'i1', source: 'drill' } }
    setup([twin, create], {}, createNavStore({ view: 'todo', draft: create.ref }))
    const row = cardOfTitle(CREATE).closest('.pm-pending-row')!
    await waitFor(() => { expect(row).toHaveClass('pm-flash') })
    expect(document.querySelectorAll('.pm-flash')).toHaveLength(1)
    expect(row).toHaveFocus()
  })

  it('定位一份稿只对那一次导航有效：页内再切换不带着它', () => {
    const nav = createNavStore({ view: 'todo', draft: create.ref })
    nav.update({ view: 'library' })
    expect(nav.get().draft).toBeUndefined()
  })

  it('要定位的稿在「建议关注」的折叠里：这一档直接展开', async () => {
    const many = Array.from({ length: 6 }, (_, i): Draft => ({ ...create, ref: { decisionId: 'pd_1', itemId: `i${i}`, source: 'review' }, name: `稿 ${i}` }))
    setup(many, {}, createNavStore({ view: 'todo', draft: many[5]!.ref }))
    await waitFor(() => { expect(document.querySelectorAll('.pm-pending-row')).toHaveLength(6) })
    expect(document.querySelectorAll('.pm-pending-row')[5]).toHaveClass('pm-flash')
  })
})
