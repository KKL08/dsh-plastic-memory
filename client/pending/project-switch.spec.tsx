import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type ProjectSwitchItem } from '../../src/gui/contract.ts'
import type { FakeGatewayInit } from '../gateway.fake.ts'
import { deferred } from '../test-utils.tsx'
import { healthView, pendingView, projectSwitch } from '../test-views.ts'
import { ALL_SCOPE, createNavStore } from '../nav.ts'
import { NOW, renderInShell } from '../test-utils.tsx'
import { createFakeGateway } from '../gateway.fake.ts'
import { PendingTab } from './PendingTab.tsx'
import { cardOfTitle, click, config, SESSION, setup } from './test-pending.tsx'

// 工作区的切换卡：它的文件夹以前留下过记忆，问要不要换用。候选怎么列、点切换和叉各发什么、处理完留下什么。

const ONE = '这个文件夹以前留下了一份记忆，要切换吗？'
const TWO = '这个文件夹以前留下了 2 份记忆，要切换吗？'
const PICK_FIRST = '先选一份记忆'

const [older] = projectSwitch().candidates
const newer = { projectKey: '/w/app#9a8b7c6d', memoryCount: 1, updatedAt: new Date(2026, 9, 12).getTime(), latestNames: ['提交信息用英文'] }
const several = projectSwitch({ candidates: [newer, older!] })

const show = (item: ProjectSwitchItem = projectSwitch(), init: FakeGatewayInit = {}) =>
  setup([], { views: { pending: pendingView({ extraItems: [item] }), health: healthView() }, ...init })
const card = (title: string) => within(cardOfTitle(title))
/** 处理完留在原位的结果行。 */
const result = (title: string) => screen.getByRole('article', { name: title })

describe('工作区的切换卡', () => {
  it('只有一份：写现在用的条数，候选写名字、条数、更新日期和最近的记忆名，不画单选；直接可以切换', async () => {
    const { commands } = show()
    expect(cardOfTitle(ONE)).toHaveTextContent('现在用的有 3 条。')
    expect([...cardOfTitle(ONE).querySelectorAll('.pm-pick-row')].map(row => [...row.querySelectorAll('.pm-pick-name, .pm-pick-count, .pm-pick-line')].map(el => el.textContent)))
      .toEqual([['app', '12 条记忆', '10 月 3 日更新', '「发布流程」「接口超时」']])
    expect(card(ONE).queryByRole('radio')).toBeNull()
    await click('切换', cardOfTitle(ONE))
    expect(commands()).toEqual([{ cmd: 'switch-project', workspaceId: 'ws-app', projectKey: '/w/app#0c1d2e3f' }])
  })

  it('有同名项目：候选的名字后面写上级目录', () => {
    const [candidate] = projectSwitch().candidates
    const named = { projectKey: candidate!.projectKey, name: 'app', hint: 'legacy', folder: '/w/legacy/app', isUnlinked: true as const }
    show(projectSwitch(), { views: { pending: pendingView({ extraItems: [projectSwitch()] }), health: healthView(), projects: { version: GUI_VIEW_VERSION, projects: [named] } } })
    expect(cardOfTitle(ONE).querySelector('.pm-pick-name')).toHaveTextContent(/^app legacy$/)
  })

  it('有几份：单选行按给的顺序列，都不预选；没选时「切换」不可点、写明原因，选了哪份就换成哪份', async () => {
    const { commands } = show(several)
    const radios = within(card(TWO).getByRole('radiogroup', { name: TWO })).getAllByRole('radio')
    expect(radios.map(r => (r as HTMLInputElement).checked)).toEqual([false, false])
    const go = card(TWO).getByRole('button', { name: '切换' })
    expect(go).toHaveAttribute('aria-disabled', 'true')
    expect(go).toHaveAttribute('title', PICK_FIRST)
    fireEvent.click(go)
    expect(commands()).toEqual([])
    fireEvent.click(radios[1]!)
    expect(go).not.toHaveAttribute('aria-disabled')
    await act(async () => { fireEvent.click(go) })
    expect(commands()).toEqual([{ cmd: 'switch-project', workspaceId: 'ws-app', projectKey: '/w/app#0c1d2e3f' }])
  })

  it('工作区现在没有记忆：不写「现在用的有 N 条」', () => {
    show(projectSwitch({ memoryCount: 0 }))
    expect(cardOfTitle(ONE)).not.toHaveTextContent('现在用的')
  })

  it.each([
    ['原来有记忆、只有它在用：写原来那几条去哪了', projectSwitch(), '已经切换原来的 3 条在「未关联」里。'],
    ['原来没有记忆：只写已经切换', projectSwitch({ memoryCount: 0 }), '已经切换'],
    ['原来那份还有别的工作区在用：只写已经切换', projectSwitch({ isShared: true }), '已经切换'],
  ])('切换后收成结果行，没有撤销。%s', async (_label, item, text) => {
    const { gateway } = show(item)
    await click('切换', cardOfTitle(ONE))
    // 服务端重写的视图里已经没有这张卡
    act(() => { gateway.setView('pending', pendingView()) })
    expect(result(ONE).querySelector('.pm-result-main')).toHaveTextContent(new RegExp(`^${text}$`))
    expect(within(result(ONE)).queryByRole('button')).toBeNull()
  })

  it('在工作区自己的项目页点切换：页面跟到换上的那份，不停在换下来的那份上；点叉不动', async () => {
    const open = (nav = createNavStore({ view: 'todo', scope: { kind: 'workspace', workspacePath: '/w/app' } })) => {
      const gateway = createFakeGateway({ session: SESSION, config, views: { pending: pendingView({ extraItems: [projectSwitch()] }), health: healthView() } })
      const { unmount } = renderInShell(<PendingTab nav={nav} session={SESSION} scope={nav.get().scope!} workspacePath="/w/app" now={NOW} />, gateway)
      return { nav, unmount }
    }
    const switched = open()
    await click('切换', cardOfTitle(ONE))
    expect(switched.nav.get().scope).toEqual({ kind: 'workspace', workspacePath: '/w/app#0c1d2e3f' })
    switched.unmount()
    const dismissed = open()
    await click('不再提醒', cardOfTitle(ONE))
    expect(dismissed.nav.get().scope).toEqual({ kind: 'workspace', workspacePath: '/w/app' })
  })

  it('在总览点切换：留在总览', async () => {
    const nav = createNavStore({ view: 'todo', scope: ALL_SCOPE })
    setup([], { views: { pending: pendingView({ extraItems: [projectSwitch()] }), health: healthView() } }, nav)
    await click('切换', cardOfTitle(ONE))
    expect(nav.get().scope).toEqual(ALL_SCOPE)
  })

  it('右上角的叉叫「不再提醒」：发 dismiss-project-switch，收成「不再提醒」的结果行，没有撤销', async () => {
    const { commands, gateway } = show()
    expect(card(ONE).queryByRole('button', { name: '暂不处理' })).toBeNull()
    await click('不再提醒', cardOfTitle(ONE))
    expect(commands()).toEqual([{ cmd: 'dismiss-project-switch', workspaceId: 'ws-app' }])
    act(() => { gateway.setView('pending', pendingView()) })
    expect(result(ONE).querySelector('.pm-result-main')).toHaveTextContent(/^不再提醒$/)
    expect(within(result(ONE)).queryByRole('button')).toBeNull()
    expect(document.body).not.toHaveTextContent('不再提醒的')
  })

  it('这份记忆或工作区刚变过：卡留着，写没有切换，不用讲记忆被改过的那句', async () => {
    show(projectSwitch(), { respond: c => ({ ok: false, cmd: c.cmd, code: 'stale', detail: '这份记忆或这个工作区刚变过，没有切换' }) })
    await click('切换', cardOfTitle(ONE))
    expect(card(ONE).getByRole('alert')).toHaveTextContent('没有成功：这份记忆或这个工作区刚变过，没有切换')
    expect(card(ONE).getByRole('button', { name: '切换' })).not.toHaveAttribute('aria-disabled')
  })

  it('叉的时候别处已经处理过：照别的卡写选择没有生效', async () => {
    show(projectSwitch(), { respond: c => ({ ok: false, cmd: c.cmd, code: 'not-found', detail: '这条提醒已经处理过' }) })
    await click('不再提醒', cardOfTitle(ONE))
    expect(screen.getByRole('alert')).toHaveTextContent(`你对「${ONE}」的选择没有生效：它正在别处处理，或者刚在别处处理完。`)
  })

  it('正在切换：切换和叉都不可点，单选也不能再改', async () => {
    const reply = deferred()
    show(several, { respond: () => reply.promise })
    fireEvent.click(card(TWO).getAllByRole('radio')[0]!)
    fireEvent.click(card(TWO).getByRole('button', { name: '切换' }))
    expect(card(TWO).getByRole('button', { name: '切换' })).toHaveAttribute('title', '正在处理…')
    expect(card(TWO).getByRole('button', { name: '不再提醒' })).toHaveAttribute('aria-disabled', 'true')
    for (const radio of card(TWO).getAllByRole('radio')) expect(radio).toBeDisabled()
    await act(async () => { reply.resolve({ ok: true, cmd: 'switch-project' }) })
    expect(result(TWO)).toHaveTextContent('已经切换')
  })

  it('体检在配置文件里关了：卡照常列出、能切换', async () => {
    const { commands } = show(projectSwitch(), { views: { pending: pendingView({ extraItems: [projectSwitch()] }), health: healthView({ governanceEnabled: false }) } })
    expect(screen.queryByText('体检已在配置文件里关闭')).toBeNull()
    await click('切换', cardOfTitle(ONE))
    expect(commands()).toHaveLength(1)
  })

  it('视图带来新的切换卡时出现，换成没有它的视图就消失', () => {
    const { gateway } = setup([], { views: { pending: pendingView() } })
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
    act(() => { gateway.setView('pending', pendingView({ extraItems: [projectSwitch()] })) })
    expect(cardOfTitle(ONE)).toBeInTheDocument()
    act(() => { gateway.setView('pending', pendingView()) })
    expect(screen.queryByRole('heading', { level: 3 })).toBeNull()
  })
})
