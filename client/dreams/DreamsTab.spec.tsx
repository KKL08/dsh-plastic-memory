// 记忆页的「记忆梦境」视图：只在打开时取报告；格上不写数（梦境交来的稿在待处理里）。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { createFakeGateway } from '../gateway.fake.ts'
import { MemoryPage } from '../MemoryPage.tsx'
import { createNavStore, openMemoryPage } from '../nav.ts'
import { renderInShell } from '../test-utils.tsx'
import { APP, checkups, draftItem, reportResult, reviewOf, run } from './test-fixtures.tsx'

function open(view: 'todo' | 'dreams') {
  const nav = createNavStore()
  openMemoryPage({ layout: { selectPanel: vi.fn() } }, nav, { view, scope: APP })
  const gateway = createFakeGateway({
    currentWorkspace: '/w/app',
    views: { checkups: checkups() },
    respond: c => (c.cmd === 'dreams-report'
      ? reportResult([run({ review: reviewOf([draftItem({ id: 'a' }), draftItem({ id: 'b' })]) })])
      : { ok: true, cmd: c.cmd }),
  })
  renderInShell(<MemoryPage nav={nav} />, gateway)
  return { nav, gateway, reports: () => gateway.executed.filter(e => e.command.cmd === 'dreams-report') }
}

const tab = () => screen.getByRole('tab', { name: /^记忆梦境/ })

describe('记忆梦境视图', () => {
  it('别的视图里不取报告，格上不写数', async () => {
    const { reports } = open('todo')
    await waitFor(() => { expect(tab()).toBeInTheDocument() })
    expect(reports()).toHaveLength(0)
    expect(tab().querySelector('.pm-tab-count')).toBeNull()
  })

  it('打开时按范围取报告；报告里有稿，格上也不写数、视图里不列稿，运行记录写有几份稿等你看', async () => {
    const { reports } = open('dreams')
    await waitFor(() => { expect(within(screen.getByRole('tabpanel')).getByText(/有 2 份稿等你看/)).toBeInTheDocument() })
    expect(reports().map(e => e.command)).toEqual([{ cmd: 'dreams-report', scope: APP }])
    expect(tab().querySelector('.pm-tab-count')).toBeNull()
    expect(within(screen.getByRole('tabpanel')).queryByRole('region', { name: '等你看的稿' })).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: /^待处理/ }))
    expect(tab().querySelector('.pm-tab-count')).toBeNull()
  })
})
