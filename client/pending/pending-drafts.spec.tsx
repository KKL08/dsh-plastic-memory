import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, PendingItem, ReviewDraftOutcome } from '../../src/gui/contract.ts'
import { en } from '../locales.ts'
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
const UPDATE = '记忆梦境想更新一条记忆'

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
const GLOBAL = { kind: 'global' } as const
/** 更新稿：你在 10 月 12 日的对话里改了说法。 */
const update: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'i5', source: 'review' }, draftKind: 'update',
  runAt: RUN_AT, conversationAt: TALK_AT, scopes: [APP], name: '导出保留期', type: 'project', summary: '导出包保留 20 天', content: '导出包保留 20 天，放在对象存储里。',
  provenance: 'stated', reason: '合作方每月才来取一次。', target: { memoryId: 'm5', scope: APP, name: '导出保留期', original: '导出包保留 15 天，放在对象存储里。', type: 'project' },
  related: { memoryId: 'm5', scope: APP, relation: 'conflict', name: '导出保留期' }, excerpts: [{ sessionId: 's1', seq: 54, speaker: 'user', text: '导出包改成留 20 天' }],
}
/** 回看补记交来的补回稿：比补缺口的多类型、来历和对话日期，没有理由。 */
const reviewRecovered: Draft = {
  kind: 'dreams-draft', level: 'advice', ref: { decisionId: 'pd_1', itemId: 'i6', source: 'review' }, draftKind: 'recovered',
  runAt: RUN_AT, conversationAt: TALK_AT, scopes: [APP], name: '导出保留期', type: 'project', summary: '2024 年 3 月保留 20 天', content: '2024 年 3 月，导出包保留 20 天。',
  provenance: 'stated', target: update.target, related: { memoryId: 'm5', scope: APP, relation: 'past', name: '导出保留期' },
  excerpts: [{ sessionId: 's1', seq: 60, speaker: 'user', text: '2024 年 3 月那会儿是 20 天' }],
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

describe('待处理：记忆梦境的更新稿', () => {
  it('标题、说明、改完的正文和摘要、建议和理由；「对照原文」展开现在的内容', () => {
    setup([update])
    const el = cardOfTitle(UPDATE)
    expect(el.querySelector('.pm-pending-note')).toHaveTextContent(/^你在 10 月 12 日的对话里说法变了，「导出保留期」还是之前的内容。$/)
    expect(el.querySelector('.pm-mc-text')).toHaveTextContent(/^导出包保留 20 天，放在对象存储里。$/)
    expect(within(el).getByText('摘要改成：导出包保留 20 天')).toBeInTheDocument()
    expect(planRows(el)).toEqual(['建议：按这次对话更新这条记忆。', '理由：合作方每月才来取一次。'])
    expect(consequenceOf(el)).toBeUndefined()
    expect(el.querySelector('.pm-draft-evidence')).toHaveTextContent('依据是你的原话：「导出包改成留 20 天」')
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
    expect(within(el).queryByText('导出包保留 15 天，放在对象存储里。')).toBeNull()
    fireEvent.click(within(el).getByRole('button', { name: '对照原文' }))
    expect(within(el).getByText('导出包保留 15 天，放在对象存储里。')).toBeInTheDocument()
  })

  it('结论不是你明说的：说明写内容可能变了；来历缺省时同样', () => {
    const { provenance: _p, ...unknown } = { ...update, ref: { ...update.ref, itemId: 'i8' } }
    setup([{ ...update, provenance: 'inferred' }, unknown])
    expect(screen.getAllByText('从 10 月 12 日的对话看，「导出保留期」的内容可能变了。')).toHaveLength(2)
  })

  it.each([['缺省', undefined], ['空字符串', '']])('模型没给原因（%s）：不出「理由」那一行', (_label, reason) => {
    const { reason: _r, ...rest } = update
    setup([reason === undefined ? rest : { ...rest, reason }])
    expect(planRows(cardOfTitle(UPDATE))).toEqual(['建议：按这次对话更新这条记忆。'])
  })

  it('依据的消息都没记时刻：说明写记忆梦境哪天回看时发现的', () => {
    const { conversationAt: _a, ...noTalk } = update
    setup([noTalk])
    expect(within(cardOfTitle(UPDATE)).getByText('记忆梦境 10 月 15 日回看对话时发现，「导出保留期」的内容可能变了。')).toBeInTheDocument()
  })

  it('补回稿的依据没记时刻：说明写记忆梦境哪天回看时看到的', () => {
    const { conversationAt: _a, ...noTalk } = reviewRecovered
    setup([noTalk])
    expect(within(cardOfTitle(RECOVERED)).getByText('记忆梦境 10 月 15 日回看对话时看到了「导出保留期」以前的情况，历史版本里还没有。')).toBeInTheDocument()
  })

  it('稿里换了名字：说明写记忆现在的名字，采纳后写新名字', async () => {
    const { gateway } = setup([{ ...update, name: '导出包保留 20 天' }], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm5' }) })
    expect(within(cardOfTitle(UPDATE)).getByText(/「导出保留期」还是之前的内容。/)).toBeInTheDocument()
    await act(async () => { fireEvent.click(within(cardOfTitle(UPDATE)).getByRole('button', { name: '按建议处理' })) })
    act(() => { gateway.setView('pending', view()) })
    expect(document.querySelector('.pm-pending-item--result')).toHaveTextContent('已更新「导出包保留 20 天」。')
  })

  it('要更新的那条已经不在了：说明写它现在已经不在了；所在的文件读不出时名字写成读不到，不拿稿的名字顶替', () => {
    setup([
      { ...update, target: { memoryId: 'm5', scope: APP, isGone: true } },
      { ...update, ref: { ...update.ref, itemId: 'i8' }, name: '稿自己的名字', target: { memoryId: 'm6', scope: APP } },
    ])
    const [gone, unread] = screen.getAllByRole('heading', { level: 3, name: UPDATE }).map(h => h.closest('article') as HTMLElement)
    expect(gone!.querySelector('.pm-pending-note')).toHaveTextContent(/^记忆梦境 10 月 15 日回看对话时想更新一条记忆，它现在已经不在了。$/)
    expect(within(gone!).queryByRole('button', { name: '对照原文' })).toBeNull()
    expect(unread!.querySelector('.pm-pending-note')).toHaveTextContent('「app 里一条名字读不到的记忆」还是之前的内容。')
  })

  it('按建议处理：发采纳，写已更新哪条，带撤销和「去修改 ›」；全局的那条跳到全局打开；撤销后写已撤销', async () => {
    const nav = createNavStore()
    const toGlobal: Draft = { ...update, scopes: [APP, GLOBAL], target: { ...update.target!, scope: GLOBAL } }
    const { commands, gateway } = setup([toGlobal], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm5' }) }, nav)
    expect(planRows(cardOfTitle(UPDATE))[0]).toBe('建议：按这次对话更新这条全局记忆。')
    await act(async () => { fireEvent.click(within(cardOfTitle(UPDATE)).getByRole('button', { name: '按建议处理' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [update.ref] })
    act(() => { gateway.setView('pending', view()) })
    const result = () => document.querySelector('.pm-pending-item--result') as HTMLElement
    expect(result()).toHaveTextContent('已更新「导出保留期」。')
    expect(within(result()).getByText('导出包保留 20 天，放在对象存储里。')).toBeInTheDocument()
    fireEvent.click(within(result()).getByRole('button', { name: '去修改 ›' }))
    expect(nav.get()).toMatchObject({ view: 'library', scope: GLOBAL, memoryId: 'm5', detail: true })
    await act(async () => { fireEvent.click(within(result()).getByRole('button', { name: '撤销' })) })
    expect(commands()).toContainEqual({ cmd: 'undo', decisionId: 'pd_1', op: 'op9' })
    expect(result()).toHaveTextContent('这次采纳已撤销。')
  })

  it('其他处理：写要求交给模型改稿，应用后带改后稿采纳，写按你的要求改过', async () => {
    const revised = { content: '导出包保留 30 天。', summary: '导出包保留 30 天' }
    const { commands, gateway } = setup([update], {
      respond: c => (c.cmd === 'draft-edit' ? { ok: true, cmd: c.cmd, draft: revised } : drafts('adopted', { receiptOp: 'op9', memoryId: 'm5' })(c)),
    })
    const el = () => cardOfTitle(UPDATE)
    fireEvent.click(within(el()).getByRole('button', { name: '其他处理' }))
    fireEvent.change(within(el()).getByRole('textbox', { name: '想怎么处理这份稿？' }), { target: { value: '改成 30 天' } })
    await act(async () => { fireEvent.click(within(el()).getByRole('button', { name: '交给模型整理' })) })
    expect(commands()).toContainEqual(expect.objectContaining({ cmd: 'draft-edit', dreamDraft: update.ref, request: '改成 30 天' }))
    await act(async () => { fireEvent.click(within(el()).getByRole('button', { name: '应用' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'adopt', items: [{ ...update.ref, revised }] })
    act(() => { gateway.setView('pending', view()) })
    const result = document.querySelector('.pm-pending-item--result') as HTMLElement
    expect(result).toHaveTextContent('按你的要求改过，已更新「导出保留期」。')
    expect(within(result).getByText('导出包保留 30 天。')).toBeInTheDocument()
  })

  it('忽略：发忽略，收成一行「已忽略」', async () => {
    const { commands, gateway } = setup([update], { respond: drafts('dismissed') })
    await act(async () => { fireEvent.click(within(cardOfTitle(UPDATE)).getByRole('button', { name: '忽略' })) })
    expect(commands()).toContainEqual({ cmd: 'review-drafts', action: 'dismiss', items: [update.ref] })
    act(() => { gateway.setView('pending', view()) })
    expect(document.querySelector('.pm-pending-item--result')).toHaveTextContent('已忽略')
  })

  it.each([
    ['更新稿换了名字，目标改过', { ...update, name: '导出包保留 20 天' }, UPDATE, 'stale', '「导出保留期」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。'],
    ['更新稿，目标不在了', update, UPDATE, 'gone', '「导出保留期」已经不在了，没有写入。'],
    ['回看交来的补回稿，目标改过', reviewRecovered, RECOVERED, 'stale', '「导出保留期」在这份稿之后改过，或这份稿刚在别处处理过，没有写入。'],
  ] as const)('采纳时%s：卡留着写明是哪条，只剩「忽略」', async (_label, item, title, outcome, text) => {
    setup([item], { respond: drafts(outcome) })
    await act(async () => { fireEvent.click(within(cardOfTitle(title)).getByRole('button', { name: '按建议处理' })) })
    expect(within(cardOfTitle(title)).getByText(text)).toBeInTheDocument()
    expect(cardOfTitle(title).querySelector('.pm-unified-actions')).toBeNull()
  })

  it('回看补记交来的补回稿：说明写哪天的对话提到，没有理由那一行，没有「其他处理」', async () => {
    const { gateway } = setup([reviewRecovered], { respond: drafts('adopted', { receiptOp: 'op9', memoryId: 'm5' }) })
    const el = cardOfTitle(RECOVERED)
    expect(within(el).getByText('10 月 12 日的对话里提到了「导出保留期」以前的情况，历史版本里还没有。')).toBeInTheDocument()
    expect(el.querySelector('.pm-mc-text')).toHaveTextContent(/^2024 年 3 月，导出包保留 20 天。$/)
    expect(within(el).getByText('那一版的摘要：2024 年 3 月保留 20 天')).toBeInTheDocument()
    expect(planRows(el)).toEqual(['建议：补回这个历史版本。'])
    expect(rowLabels(el)).toEqual(['按建议处理'])
    fireEvent.click(within(el).getByRole('button', { name: '对照原文' }))
    expect(within(el).getByText('导出包保留 15 天，放在对象存储里。')).toBeInTheDocument()
    expect(el).not.toHaveTextContent('undefined')
    expect([...el.querySelectorAll('p')].filter(p => p.textContent === '')).toEqual([])
    await act(async () => { fireEvent.click(within(el).getByRole('button', { name: '按建议处理' })) })
    act(() => { gateway.setView('pending', view()) })
    expect(document.querySelector('.pm-pending-item--result')).toHaveTextContent('已补回「导出保留期」的一个历史版本。')
  })

  it('英文文案', () => {
    expect(en).toMatchObject({
      'pending.draft.title.update': 'Brewing Dreams wants to update a memory',
      'pending.draft.note.updateStated': 'You said something different on {date}; "{name}" still has the earlier version.',
      'pending.draft.note.update': 'Your conversation on {date} suggests "{name}" may have changed.',
      'pending.draft.note.recoveredSaid': 'A conversation on {date} mentions how "{name}" used to be, which isn\'t in its earlier versions yet.',
      'pending.draft.advice.update': 'Update this memory to match that conversation.',
      'pending.draft.advice.updateGlobal': 'Update this global memory to match that conversation.',
      'dreams.drafts.adopted.update': 'Updated "{name}".',
      'dreams.drafts.adopted.updateRevised': 'Edited as you asked and updated "{name}".',
    })
  })
})
