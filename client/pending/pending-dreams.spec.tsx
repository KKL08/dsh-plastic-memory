import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { type PendingItem } from '../../src/gui/contract.ts'
import { createNavStore } from '../nav.ts'
import { memory, NOW } from '../test-utils.tsx'
import { expectReasonOnly, horizontal, rowLabels, setup, vertical, cardOfTitle, keepA, MODEL } from './test-pending.tsx'

// 和记忆梦境有关的两句说明（横向冲突卡），以及成员这次没读到时的文案（带「成员定位不了」标记的卡）。

type Horizontal = Extract<PendingItem, { kind: 'conflict-horizontal' }>
type Item<K extends PendingItem['kind']> = Extract<PendingItem, { kind: K }>

const A = memory({ id: 'a', name: 'commit-english', content: '提交信息用英文写。', digest: 'sha1:a', updatedAt: 111 })
const B = memory({ id: 'b', name: 'commit-chinese', content: '提交信息用中文写。', digest: 'sha1:b', updatedAt: 222 })
const REVIEWED = '记忆梦境核实过这一对，拿不准，交给你定。'
const UNCHANGED = '记忆梦境看过这一对，这次没有改。'
const PENDING = '记忆梦境下次运行时会核实并处理这一对。你也可以现在直接处理。'
const UNREAD = '这条记忆这次没读到，重新体检后再处理。'
const UNREAD_HINT = '有一条记忆没读到，先点「立即体检」'
const GONE = '这条记忆找不到了，可能已经被删除。'
const GONE_HINT = '有一条记忆找不到了，先重新体检'

const card = (extra: Partial<Horizontal> = {}): PendingItem => ({ ...horizontal, left: A, right: B, ...extra }) as PendingItem
const itemOf = (text: string) => screen.getByText(text).closest('.pm-pending-item, article') as HTMLElement

describe('横向冲突卡上和记忆梦境有关的说明', () => {
  it('梦境核实过：有建议时标题下写核实过、交给你定，按钮照统一排法', () => {
    setup([card({ suggestion: keepA, dreamsNote: 'reviewed' })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(REVIEWED)).toHaveClass('pm-conflict-note')
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
  })

  it('梦境核实过：没有建议时同样写，没有建议的说明照旧', () => {
    setup([card({ noSuggestion: { code: 'not-generated' }, dreamsNote: 'reviewed' })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(REVIEWED)).toBeInTheDocument()
    expect(within(el).getByText('这条还没有建议')).toBeInTheDocument()
    expect(within(el).queryByText(PENDING)).toBeNull()
  })

  it('梦境看过、这次没有改：标题下写这次没有改，不写拿不准；建议和按钮照旧；没有那次运行的记录时不出「看原因 ›」', () => {
    setup([card({ suggestion: keepA, dreamsNote: 'unchanged' })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(UNCHANGED)).toHaveClass('pm-conflict-note')
    expect(within(el).queryByText(REVIEWED)).toBeNull()
    expect(within(el).queryByRole('button', { name: '看原因 ›' })).toBeNull()
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
  })

  it('梦境看过、这次没有改，那次运行的记录还在：说明后面的「看原因 ›」打开记忆梦境页的那一次运行', () => {
    const nav = createNavStore()
    setup([card({ suggestion: keepA, dreamsNote: 'unchanged', dreamsRunId: 'pd_run1' })], MODEL, nav)
    const link = within(itemOf(horizontal.summary)).getByRole('button', { name: '看原因 ›' })
    expect(link.parentElement).toHaveClass('pm-conflict-note')
    fireEvent.click(link)
    expect(nav.get()).toEqual({ view: 'dreams', section: 'runs', runId: 'pd_run1', memoryId: undefined })
  })

  it('梦境下一轮会处理、还没有建议：替掉「这条还没有建议」，下面照旧是「其他处理」「给出建议」', () => {
    setup([card({ noSuggestion: { code: 'not-generated' }, dreamsNote: 'pending' })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(PENDING)).toBeInTheDocument()
    expect(within(el).queryByText('这条还没有建议')).toBeNull()
    expect(within(el).queryByText('还没让模型看过这两条。')).toBeNull()
    expect(rowLabels(el)).toEqual(['其他处理', '给出建议'])
    expect(within(el).queryByText(REVIEWED)).toBeNull()
  })

  /** 原因和梦境那句都在卡上，各占一行，原因在前。 */
  function expectBoth(reason: string | RegExp) {
    const el = itemOf(horizontal.summary)
    const reasonEl = within(el).getByText(reason)
    const dreamsEl = within(el).getByText(PENDING)
    expect(dreamsEl).toHaveClass('pm-suggestion-line')
    expect(reasonEl.closest('p')).not.toBe(dreamsEl)
    expect(reasonEl.compareDocumentPosition(dreamsEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  }

  it.each([
    ['名额用完', { code: 'quota-exhausted' }, '自动体检这次给的建议条数到上限了，没轮到这条。'],
    ['上次没生成成', { code: 'failed', cause: { kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429' } }, /^上次没生成成：/],
    ['模型判断不了', { code: 'undecided', reason: '两条都没写日期。' }, '两条都没写日期。'],
  ] as const)('梦境下一轮会处理、还没有建议但有更具体的原因（%s）：原因照写，梦境那句另起一行', (_label, noSuggestion, reason) => {
    setup([card({ noSuggestion, dreamsNote: 'pending' })], MODEL)
    expectBoth(reason)
  })

  it('梦境下一轮会处理、点「给出建议」回拿不到模型：原因照写，梦境那句另起一行', async () => {
    setup([card({ noSuggestion: { code: 'not-generated' }, dreamsNote: 'pending' })], { ...MODEL, respond: c => ({ ok: false, cmd: c.cmd, code: 'llm-unavailable', detail: 'x' }) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '给出建议' })) })
    expectBoth('拿不到当前会话的模型。')
  })

  it('梦境下一轮会处理、已经有建议：不写这句，照常是建议', () => {
    setup([card({ suggestion: keepA, dreamsNote: 'pending' })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).queryByText(PENDING)).toBeNull()
    expect(rowLabels(el)).toEqual(['其他处理', '按建议处理'])
  })

  it('没有梦境说明的卡照旧', () => {
    setup([card({ noSuggestion: { code: 'not-generated' } })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText('这条还没有建议')).toBeInTheDocument()
    expect(within(el).queryByText(PENDING)).toBeNull()
    expect(within(el).queryByText(REVIEWED)).toBeNull()
  })

  it('说明不改变卡所在的组和组的件数', () => {
    const groupOf = () => screen.getByText(horizontal.summary).closest('section')!.querySelector('h2')!.textContent
    const { unmount } = setup([card({ noSuggestion: { code: 'not-generated' } })], MODEL)
    const plain = groupOf()
    unmount()
    setup([card({ noSuggestion: { code: 'not-generated' }, dreamsNote: 'pending' })], MODEL)
    expect(groupOf()).toBe(plain)
  })
})

describe('成员这次没读到', () => {
  const OLD = memory({ id: 'old', name: 'port-8100', content: '服务监听 8100。', createdAt: NOW - 9 * 86_400_000 })
  const held = (fromKind: 'conflict' | 'missed-change', summary: string): Item<'important-pending'> => ({
    kind: 'important-pending', level: 'your-call', decisionId: `d-${fromKind}`, firstSeenAt: 5, summary, left: OLD, right: null,
    fromKind, cause: 'locked', verdicts: ['dismiss'], scopes: [],
  })

  it('横向冲突：缺的那一方写这次没读到，没有按钮行，建议块的位置写原因让先点立即体检', () => {
    setup([card({ left: null, isMemberUnlocated: true })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(UNREAD)).toBeInTheDocument()
    expect(within(el).queryByText(GONE)).toBeNull()
    expectReasonOnly(el, UNREAD_HINT)
  })

  it('一条全局一条项目的横向冲突：同样两处，也没有「其他处理」', () => {
    setup([card({ left: null, right: { ...B, scope: 'global', workspacePath: undefined }, isMemberUnlocated: true })], MODEL)
    const el = itemOf(horizontal.summary)
    expect(within(el).getByText(UNREAD)).toBeInTheDocument()
    expect(within(el).queryByRole('button', { name: '其他处理' })).toBeNull()
    expectReasonOnly(el, UNREAD_HINT)
  })

  it('垂直冲突：同样两处', () => {
    setup([{ ...vertical, memory: null, isMemberUnlocated: true }], MODEL)
    const el = itemOf(vertical.summary)
    expect(within(el).getByText(UNREAD)).toBeInTheDocument()
    expectReasonOnly(el, UNREAD_HINT)
  })

  it('「重要、等你定」（矛盾、漏记的变化）：缺的那一方写这次没读到，卡底没有按钮，只剩右上角的「暂不处理」照旧能点', () => {
    setup([held('conflict', '端口矛盾'), held('missed-change', '端口改了')].map(i => ({ ...i, isMemberUnlocated: true as const })))
    for (const summary of ['端口矛盾', '端口改了']) {
      const el = itemOf(summary)
      expect(within(el).getByText(UNREAD)).toBeInTheDocument()
      expect(within(el).queryByText(GONE)).toBeNull()
      expect(rowLabels(el)).toEqual([])
      expect(within(el).getByRole('button', { name: '暂不处理' })).not.toHaveAttribute('aria-disabled')
    }
  })

  it('漏记的变化、例外提示、依据已变：缺的那一方同样写这次没读到；漏记的变化不给「其他处理」「按建议处理」，只能从右上角不再提醒', () => {
    const NEW = memory({ id: 'new', name: 'port-8200', content: '服务监听 8200。' })
    const missed: Item<'missed-change'> = { kind: 'missed-change', level: 'advice', decisionId: 'd-m', firstSeenAt: 1, summary: '端口从 8100 改成了 8200', left: null, right: NEW, isMemberUnlocated: true }
    const exception: Item<'exception'> = { kind: 'exception', level: 'advice', decisionId: 'd-e', firstSeenAt: 2, summary: '老脚本目录另用 npm', memories: [OLD, null], isMemberUnlocated: true }
    const premise: Item<'premise-changed'> = { kind: 'premise-changed', level: 'your-call', decisionId: 'd-p', firstSeenAt: 4, summary: '「暂停归档」依据的「归档容量」改过了', decision: OLD, premise: null, isMemberUnlocated: true }
    setup([missed, exception, premise])
    for (const title of ['漏记了一次变化', '一条是另一条的例外', '决定的依据改过了']) {
      expect(within(cardOfTitle(title)).getByText(UNREAD)).toBeInTheDocument()
      expect(within(cardOfTitle(title)).queryByText(GONE)).toBeNull()
    }
    expect(rowLabels(cardOfTitle('漏记了一次变化'))).toEqual([])
    expect(within(cardOfTitle('漏记了一次变化')).getByRole('button', { name: '不再提醒' })).not.toHaveAttribute('aria-disabled')
  })

  it('没有标记、成员确实为空的照旧写找不到了', () => {
    setup([card({ left: null }), { ...vertical, memory: null }, held('conflict', '端口矛盾')], MODEL)
    expect(within(itemOf(horizontal.summary)).getByText(GONE)).toBeInTheDocument()
    expectReasonOnly(itemOf(horizontal.summary), GONE_HINT)
    expect(within(itemOf(vertical.summary)).getByText(GONE)).toBeInTheDocument()
    expectReasonOnly(itemOf(vertical.summary), GONE_HINT)
    expect(within(itemOf('端口矛盾')).getByText(GONE)).toBeInTheDocument()
  })
})
