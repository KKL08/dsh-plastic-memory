import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import type { PendingItem } from '../../src/gui/contract.ts'
import { memory } from '../test-utils.tsx'
import { horizontal, setup } from './test-pending.tsx'

// 用户在记忆查看里手动指出的那一对：横向冲突卡标题后一个标记，标题下一句体检为什么没查出来；其余和普通冲突卡一样。

type Horizontal = Extract<PendingItem, { kind: 'conflict-horizontal' }>
const A = memory({ id: 'a', name: 'e2e-before-release', content: '发版前跑端到端测试。', sourceMode: 'agent-inferred' })
const B = memory({ id: 'b', name: 'e2e-nightly', content: '端到端测试改到每晚跑。', sourceMode: 'user-explicit' })
const card = (extra: Partial<Horizontal>): PendingItem => ({ ...horizontal, left: A, right: B, preferredId: 'b', ...extra }) as PendingItem
const MARKER = '由你手动选出的'
const itemOf = () => screen.getByRole('heading', { level: 3 }).closest('article') as HTMLElement
const notes = (el: HTMLElement) => [...el.querySelectorAll('.pm-conflict-note')].map(p => p.textContent)

describe('手动指出的冲突卡', () => {
  it.each([
    [{ kind: 'ruled-out' } as const, '体检没再提：你之前把这一对定为不冲突。'],
    [{ kind: 'expired', name: 'e2e-nightly' } as const, '体检没查出来：「e2e-nightly」已过有效期，体检不查它。'],
    [{ kind: 'not-flagged' } as const, '体检没把这两条报成矛盾。'],
  ])('标题后有标记，标题下第一句是原因（%o），偏向哪条的说明排在它后面', (missReason, sentence) => {
    setup([card({ isUserRaised: true, missReason })])
    const el = itemOf()
    expect(within(el.querySelector('.pm-conflict-head') as HTMLElement).getByText(MARKER)).toBeInTheDocument()
    expect(notes(el)).toEqual([sentence, '决定之前，agent 按你明确说过的 B 来做。'])
  })

  it('有标记、没有原因：只有标记，偏向哪条的说明照旧在标题下', () => {
    setup([card({ isUserRaised: true })])
    const el = itemOf()
    expect(within(el).getByText(MARKER)).toBeInTheDocument()
    expect(notes(el)).toEqual(['决定之前，agent 按你明确说过的 B 来做。'])
  })

  it('没有标记：不显示标记，也不显示原因（即使视图里带了原因）', () => {
    setup([card({ missReason: { kind: 'not-flagged' } })])
    const el = itemOf()
    expect(within(el).queryByText(MARKER)).toBeNull()
    expect(notes(el)).toEqual(['决定之前，agent 按你明确说过的 B 来做。'])
  })

  it('摘要里的尖括号和标记照纯文本显示', () => {
    setup([card({ isUserRaised: true, summary: '<b>粗体</b> 和 **星号**' })])
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('<b>粗体</b> 和 **星号**')
  })
})
