// 回看补记读哪些会话：从梦境菜单「回看补记」一节打开的弹层；清单的各种状态、勾选标「不回看」。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { MemoryCommand, MemoryCommandResult, ReviewSessions } from '../../src/gui/contract.ts'
import { APP, checkups, renderDreams, scopeDreams } from './test-fixtures.tsx'

const block = () => screen.getByRole('dialog', { name: '回看补记读哪些会话' })
const menuTrigger = () => screen.getByRole('button', { name: /的记忆梦境：/ })
/** 打开梦境菜单，点「选择读哪些会话」。 */
const openDialog = () => {
  fireEvent.click(menuTrigger())
  fireEvent.click(screen.getByRole('menuitem', { name: '选择读哪些会话' }))
}

const listed = (sessions: ReviewSessions['sessions'], state: ReviewSessions['state'] = 'ok'): MemoryCommandResult =>
  ({ ok: true, cmd: 'list-review-sessions', reviewSessions: state === 'ok' ? { state, sessions } : { state } })

const SESSIONS = [
  { sessionId: 's1', title: '重构 runner', isMarked: false },
  { sessionId: 's2', title: '发版', isMarked: true },
  { sessionId: 'abcdef1234567', isMarked: false },
]

function open(respond: (c: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult> | undefined, view = checkups()) {
  const r = renderDreams({ view, respond })
  return r
}

describe('清单', () => {
  it('视图正文里没有这一块；菜单里点开弹层：写总数和不回看数、说明、全选行和每个会话一行，没有标题的写未命名加 id 前 8 位', async () => {
    const { commands } = open(c => (c.cmd === 'list-review-sessions' ? listed(SESSIONS) : undefined))
    expect(screen.queryByText(/回看补记读哪些会话/)).toBeNull()
    expect(commands().filter(c => c.cmd === 'list-review-sessions')).toHaveLength(0)
    openDialog()
    expect(menuTrigger()).toHaveAttribute('aria-expanded', 'false')
    expect(await within(block()).findByText('3 个会话，1 个不回看')).toBeInTheDocument()
    expect(block()).toHaveTextContent('勾上的会话，回看补记不读，梦境补上缺的内容、补回历史版本时也不读')
    expect(within(block()).getByRole('checkbox', { name: '不回看「发版」' })).toBeChecked()
    expect(within(block()).getByRole('checkbox', { name: '不回看「重构 runner」' })).not.toBeChecked()
    expect(within(block()).getByRole('checkbox', { name: '不回看「未命名会话 abcdef12」' })).toBeInTheDocument()
    expect(within(block()).getByRole('checkbox', { name: '全部不回看' })).not.toBeChecked()
  })

  const unreadable: Array<[ReviewSessions['state'], string]> = [
    ['sessions-unlisted', '读不到这个项目的会话列表，暂时没法勾选。'],
    ['archive-unknown', '读不到哪些会话已存档，暂时没法勾选。'],
    ['no-review-unknown', '读不到「不回看」清单，暂时没法勾选。'],
  ]
  for (const [state, text] of unreadable) {
    it(`${state}：写原因，不画清单和复选框`, async () => {
      open(c => (c.cmd === 'list-review-sessions' ? listed(undefined, state) : undefined))
      openDialog()
      expect(await within(block()).findByText(text)).toBeInTheDocument()
      expect(within(block()).queryAllByRole('checkbox')).toHaveLength(0)
      expect(block()).not.toHaveTextContent('个不回看')
    })
  }

  it('命令失败：同列不出，加「再试一次」，点了重取', async () => {
    let fail = true
    const { commands } = open(c => (c.cmd === 'list-review-sessions' ? (fail ? { ok: false, code: 'failed', detail: 'x' } : listed(SESSIONS)) : undefined))
    openDialog()
    expect(await within(block()).findByText('读不到这个项目的会话列表，暂时没法勾选。')).toBeInTheDocument()
    fail = false
    fireEvent.click(within(block()).getByRole('button', { name: '再试一次' }))
    expect(await within(block()).findByRole('checkbox', { name: '不回看「发版」' })).toBeInTheDocument()
    expect(commands().filter(c => c.cmd === 'list-review-sessions')).toHaveLength(2)
  })

  it('读取中、空', async () => {
    let release!: (r: MemoryCommandResult) => void
    open(c => (c.cmd === 'list-review-sessions' ? new Promise<MemoryCommandResult>((resolve) => { release = resolve }) : undefined))
    openDialog()
    expect(within(block()).getByText('正在读会话列表…')).toBeInTheDocument()
    release(listed([]))
    expect(await within(block()).findByText('这个项目还没有可回看的会话。')).toBeInTheDocument()
  })

  it('补记关着：清单照常可勾，说明前加一句', async () => {
    open(c => (c.cmd === 'list-review-sessions' ? listed(SESSIONS) : undefined))
    openDialog()
    expect(await within(block()).findByText(/^回看补记现在关着。/)).toBeInTheDocument()
    expect(within(block()).getByRole('checkbox', { name: '不回看「重构 runner」' })).toBeEnabled()
  })

  it('读不到补记开关（体检视图没有梦境）：不说补记关着', async () => {
    open(c => (c.cmd === 'list-review-sessions' ? listed(SESSIONS) : undefined), checkups({ dreams: null }))
    openDialog()
    expect(await within(block()).findByText(/^勾上的会话/)).toBeInTheDocument()
    expect(block()).not.toHaveTextContent('回看补记现在关着')
  })

  it('说明写清取消勾选只能靠还读得到的原始对话日志重新收录，不是撤销删除', async () => {
    open(c => (c.cmd === 'list-review-sessions' ? listed(SESSIONS) : undefined))
    openDialog()
    expect(await within(block()).findByText(/这些会话还会从对话原文记录库里删掉（原话检索搜不到）。取消勾选不会撤销这次删除，只有 DeepSeek Harness 还留着、还读得到的会话日志会重新收进来/)).toBeInTheDocument()
  })

  it('全局和「全部记忆总览」的菜单里没有「选择读哪些会话」，正文也不写', async () => {
    const { unmount } = renderDreams({ scope: { kind: 'global' } })
    fireEvent.click(menuTrigger())
    expect(screen.queryByRole('menuitem', { name: '选择读哪些会话' })).toBeNull()
    unmount()
    renderDreams({ scope: { kind: 'all' } })
    fireEvent.click(screen.getByRole('button', { name: /记忆梦境的默认设置：/ }))
    expect(screen.queryByRole('menuitem', { name: '选择读哪些会话' })).toBeNull()
    expect(screen.queryByText(/回看补记读哪些会话/)).toBeNull()
  })

  it('「完成」、Esc 关掉弹层，焦点回到菜单按钮；再打开重取清单', async () => {
    const { commands } = open(c => (c.cmd === 'list-review-sessions' ? listed(SESSIONS) : undefined))
    openDialog()
    await within(block()).findByText('3 个会话，1 个不回看')
    fireEvent.click(within(block()).getByRole('button', { name: '完成' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(menuTrigger()).toHaveFocus()
    openDialog()
    await within(block()).findByText('3 个会话，1 个不回看')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(commands().filter(c => c.cmd === 'list-review-sessions')).toHaveLength(2)
  })
})

describe('勾选', () => {
  it('勾一个发标上，取消勾选发取消；提交中那几行置灰；回来后重取清单', async () => {
    let release!: (r: MemoryCommandResult) => void
    const { commands } = open((c) => {
      if (c.cmd === 'list-review-sessions') return listed(SESSIONS)
      if (c.cmd === 'mark-no-review') return new Promise<MemoryCommandResult>((resolve) => { release = resolve })
      return undefined
    }, checkups({ scopes: { '/w/app': scopeDreams(APP, { sessionReview: { enabled: true, isOwn: true, isEffective: true } }) } }))
    openDialog()
    const box = await within(block()).findByRole('checkbox', { name: '不回看「重构 runner」' })
    fireEvent.click(box)
    expect(commands()).toContainEqual({ cmd: 'mark-no-review', sessionIds: ['s1'], isMarked: true })
    expect(box).toBeDisabled()
    expect(within(block()).getByRole('checkbox', { name: '不回看「发版」' })).toBeEnabled()
    release({ ok: true, cmd: 'mark-no-review', noReview: { changed: ['s1'], failed: [] } })
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'list-review-sessions')).toHaveLength(2) })
    fireEvent.click(within(block()).getByRole('checkbox', { name: '不回看「发版」' }))
    expect(commands()).toContainEqual({ cmd: 'mark-no-review', sessionIds: ['s2'], isMarked: false })
  })

  it('全选行发全部没勾的；部分没标上时写几个没改成', async () => {
    const { commands } = open((c) => {
      if (c.cmd === 'list-review-sessions') return listed(SESSIONS)
      if (c.cmd === 'mark-no-review') return { ok: true, cmd: 'mark-no-review', noReview: { changed: ['s1'], failed: ['abcdef1234567'] } }
      return undefined
    })
    openDialog()
    fireEvent.click(await within(block()).findByRole('checkbox', { name: '全部不回看' }))
    expect(commands()).toContainEqual({ cmd: 'mark-no-review', sessionIds: ['s1', 'abcdef1234567'], isMarked: true })
    expect(await within(block()).findByText('1 个会话没改成，已按实际状态显示。')).toBeInTheDocument()
  })

  it('全选超过一次的上限：按 500 个一批顺序发，没改成的累计，发完再重取清单', async () => {
    const many = Array.from({ length: 1001 }, (_, i) => ({ sessionId: `s${i}`, isMarked: false }))
    const marks: string[][] = []
    const { commands } = open((c) => {
      if (c.cmd === 'list-review-sessions') return listed(many)
      if (c.cmd === 'mark-no-review') {
        marks.push(c.sessionIds)
        // 第一批回来之前不该发第二批
        expect(marks).toHaveLength(commands().filter(x => x.cmd === 'mark-no-review').length)
        return marks.length === 2 ? { ok: false, code: 'failed', detail: 'x' } : { ok: true, cmd: 'mark-no-review', noReview: { changed: c.sessionIds.slice(1), failed: c.sessionIds.slice(0, 1) } }
      }
      return undefined
    })
    openDialog()
    fireEvent.click(await within(block()).findByRole('checkbox', { name: '全部不回看' }))
    expect(await within(block()).findByText('502 个会话没改成，已按实际状态显示。')).toBeInTheDocument()
    expect(marks.map(m => m.length)).toEqual([500, 500, 1])
    expect(marks.flat()).toEqual(many.map(s => s.sessionId))
    expect(commands().filter(c => c.cmd === 'list-review-sessions')).toHaveLength(2)
  })

  it('一个都没改成（命令失败）：按发出的全算没改成', async () => {
    open((c) => {
      if (c.cmd === 'list-review-sessions') return listed(SESSIONS)
      if (c.cmd === 'mark-no-review') return { ok: false, code: 'failed', detail: 'x' }
      return undefined
    })
    openDialog()
    fireEvent.click(await within(block()).findByRole('checkbox', { name: '不回看「重构 runner」' }))
    expect(await within(block()).findByText('1 个会话没改成，已按实际状态显示。')).toBeInTheDocument()
  })
})
