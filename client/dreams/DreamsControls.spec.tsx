// 记忆梦境视图的控件行和状态块：两个开关菜单、立即运行、各种运行状态和用量。
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { MemoryCommand } from '../../src/gui/contract.ts'
import { APP, BLOG, GLOBAL, NOW, checkups, overview, renderDreams, reportResult, run, scopeDreams } from './test-fixtures.tsx'

const status = () => screen.getByRole('region', { name: '记忆梦境状况' })
const dreamsButton = () => screen.getByRole('button', { name: /的记忆梦境：/ })
const reviewButton = () => screen.getByRole('button', { name: /的回看补记：/ })

describe('读不到', () => {
  it('上一个发布版写的体检视图（没有 dreams）：两个菜单写「读不到」，状态块说暂时不知道开没开，不当成关', () => {
    renderDreams({ view: checkups({ dreams: null }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    expect(reviewButton()).toHaveTextContent('读不到')
    expect(status()).toHaveTextContent('读不到记忆梦境的设置和记录，暂时不知道开没开。')
    expect(status()).not.toHaveTextContent('关着')
    expect(status()).not.toHaveTextContent('本周已用')
  })

  it('开关表读不全（isComplete 假）：同样写读不到，用量不写 0', () => {
    renderDreams({ view: checkups({ dreams: overview({ isComplete: false, weekTokens: 0 }) }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    expect(status()).toHaveTextContent('暂时不知道开没开')
    expect(status()).not.toHaveTextContent('0 /')
  })

  it('视图里还没有这个项目：写读不到，不推成跟随默认、关着', () => {
    renderDreams({ scope: { kind: 'workspace', workspacePath: '/w/new' }, view: checkups({ dreams: overview({ defaultEnabled: false }) }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    expect(reviewButton()).toHaveTextContent('读不到')
    expect(status()).toHaveTextContent('读不到记忆梦境的设置和记录，暂时不知道开没开。')
    expect(status()).not.toHaveTextContent('关着')
  })

  it('读不到时菜单照样能打开改', () => {
    const { commands } = renderDreams({ view: checkups({ dreams: null }) })
    fireEvent.click(dreamsButton())
    fireEvent.click(screen.getByRole('menuitemradio', { name: '开' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: APP, enabled: true })
  })
})

describe('状态块', () => {
  const at = NOW - 2 * 3_600_000

  it('功能关着：说关着，没有立即运行', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } }) })
    expect(status()).toHaveTextContent('记忆梦境在这个范围关着。打开后，没有会话运行时它在后台整理记忆。')
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull()
  })

  it('体检关了：控件照常能改，立即运行置灰，状态块说也不运行', () => {
    renderDreams({ view: checkups({ governanceEnabled: false }) })
    expect(status()).toHaveTextContent('体检已在配置文件里关闭，记忆梦境也不运行。')
    expect(screen.getByRole('button', { name: '立即运行' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(dreamsButton())
    expect(screen.getByRole('menuitemradio', { name: '关' })).toBeEnabled()
  })

  it('开着、没跑过', () => {
    renderDreams()
    expect(status()).toHaveTextContent('已打开，还没运行过。')
  })

  it('开着、没跑过：写配置里的自动运行间隔天数', () => {
    const { unmount } = renderDreams({ view: checkups({ dreams: overview({ minIntervalDays: 7 }) }) })
    expect(status()).toHaveTextContent('已打开，还没运行过。距上次满 7 天、记忆有变化、没有会话在跑时自动运行。')
    unmount()
    renderDreams({ view: checkups({ dreams: overview({ minIntervalDays: 3 }) }) })
    expect(status()).toHaveTextContent('距上次满 3 天')
  })

  it('进行中：立即运行换成「运行中…」并禁用', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'running', at, entryId: 'pd_run1' } }) } }) })
    expect(status()).toHaveTextContent('记忆梦境正在运行，有会话开始时会停下。')
    expect(screen.getByRole('button', { name: '运行中…' })).toHaveAttribute('aria-disabled', 'true')
  })

  const cases: Array<[string, Parameters<typeof scopeDreams>[1], string]> = [
    ['做完了，带用量', { run: { state: 'completed', at, usageTokens: 12_300 } }, '上次运行 10 月 17 日 08:00，做完了 · 用了约 12,300 token'],
    ['让路', { run: { state: 'yielded', at } }, '上次运行 10 月 17 日 08:00，有会话开始了，先停下，空闲后接着做。'],
    ['出错，连续几次', { run: { state: 'failed', at, failureCount: 3 } }, '上次运行 10 月 17 日 08:00 没做完，连续 3 次。下次满足条件时再试。'],
    ['被接手', { run: { state: 'lost', at } }, '上次运行 10 月 17 日 08:00 中途停了（进程退出或被另一个窗口接手），下次接着做。'],
    ['模型用不了', { run: { state: 'model-unavailable', at } }, '模型现在用不了，记忆梦境先暂停。'],
    ['换了模型', { run: { state: 'completed', at, modelFallback: { to: 'checkup', reason: 'x' } } }, '选的模型用不了，这次用了自动体检的模型。'],
    ['补记没读完', { run: { state: 'completed', at }, hasReviewTail: true }, '回看补记这次没读完，下次接着读。'],
  ]
  for (const [name, dreams, text] of cases) {
    it(name, () => {
      renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, dreams) } }) })
      expect(status()).toHaveTextContent(text)
    })
  }

  it('用量：正常写已用和上限；上限 0 写不设上限；到顶换成到上限那句', () => {
    const { rerender } = renderDreams()
    expect(status()).toHaveTextContent('本周已用约 48,000 / 2,000,000 token')
    rerender(checkups({ dreams: overview({ weekCap: 0 }) }))
    expect(status()).toHaveTextContent('本周已用约 48,000 token（不设上限）')
    rerender(checkups({ dreams: overview({ weekTokens: 2_000_000 }) }))
    expect(status()).toHaveTextContent('本周用量已到上限（约 2,000,000 token），到期后再运行。')
  })
})

describe('开关菜单', () => {
  it('项目：第一项是跟随全部（当前默认值），选了发 follow；回看补记的值同样能改', () => {
    const { commands } = renderDreams()
    fireEvent.click(dreamsButton())
    const menu = screen.getByRole('menu')
    expect(within(menu).getByText('app 的记忆梦境')).toBeInTheDocument()
    expect(within(menu).getAllByRole('menuitemradio').map(i => i.getAttribute('aria-label'))).toEqual(['跟随全部（开）', '开', '关'])
    expect(within(menu).getByRole('menuitemradio', { name: '跟随全部（开）' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: '关' }))
    fireEvent.click(reviewButton())
    fireEvent.click(screen.getByRole('menuitemradio', { name: '开' }))
    expect(commands()).toEqual(expect.arrayContaining<MemoryCommand>([
      { cmd: 'set-dreams', scope: APP, enabled: false },
      { cmd: 'set-session-review', scope: APP, enabled: true },
    ]))
  })

  it('全局：只有梦境开关，没有回看补记', () => {
    renderDreams({ scope: GLOBAL })
    expect(dreamsButton()).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /的回看补记：/ })).toBeNull()
  })

  it('全部：没有跟随项、没有立即运行；单独设置了的范围列出来，点「改回跟随」发 follow', () => {
    const view = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { enabled: false, isOwn: true }) } })
    const { commands } = renderDreams({ scope: { kind: 'all' }, view })
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull()
    fireEvent.click(dreamsButton())
    const menu = screen.getByRole('menu')
    expect(within(menu).getAllByRole('menuitemradio').map(i => i.getAttribute('aria-label'))).toEqual(['开', '关'])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'blog 改回跟随' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: BLOG, enabled: 'follow' })
  })

  it('梦境有效值关着：补记按钮照显示值、变淡，悬停和读屏写只在本项目记忆梦境打开时生效', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true, sessionReview: { enabled: true, isOwn: true, isEffective: false } }) } }) })
    expect(reviewButton()).toHaveTextContent('开')
    expect(reviewButton()).toHaveAttribute('title', '只在本项目记忆梦境打开时生效')
    expect(reviewButton().getAttribute('aria-label')).toContain('只在本项目记忆梦境打开时生效')
  })

  it('梦境有效值关着：补记菜单打不开、不发命令', () => {
    const { commands } = renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true, sessionReview: { enabled: true, isOwn: true, isEffective: false } }) } }) })
    expect(reviewButton()).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(reviewButton())
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.keyDown(reviewButton(), { key: 'Enter' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(commands().some(c => c.cmd === 'set-session-review')).toBe(false)
  })

  it('没存上：按钮旁写一句，值仍按视图', async () => {
    renderDreams({ respond: c => c.cmd === 'set-dreams' ? { ok: false, code: 'failed', detail: 'x' } : undefined })
    fireEvent.click(dreamsButton())
    fireEvent.click(screen.getByRole('menuitemradio', { name: '关' }))
    expect(await screen.findByText('没存上，再试一次。')).toBeInTheDocument()
    expect(dreamsButton()).toHaveTextContent('开')
  })
})

describe('开关菜单的对齐', () => {
  it('按钮在主区左侧：两个菜单都靠按钮左边展开，按钮离视口左缘很远时也是', () => {
    const rect = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left: 900, right: 1000, top: 0, bottom: 20, width: 100, height: 20, x: 900, y: 0, toJSON: () => ({}) } as DOMRect)
    try {
      renderDreams({ view: checkups({ dreams: overview({ defaultEnabled: true }) }) })
      fireEvent.click(dreamsButton())
      expect(screen.getByRole('menu')).toHaveClass('pm-auto-menu--start')
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
      fireEvent.click(reviewButton())
      expect(screen.getByRole('menu')).toHaveClass('pm-auto-menu--start')
    } finally {
      rect.mockRestore()
    }
  })
})

describe('立即运行', () => {
  it('做完了：运行记录里这次展开并滚进视野；同一批次折起后再跑一次也重新展开', async () => {
    const scrolled: Element[] = []
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    renderDreams({
      report: reportResult([run({ entryId: 'pd_new', at: NOW }), run({ entryId: 'pd_run1' })]),
      respond: c => c.cmd === 'run-dreams' ? { ok: true, cmd: 'run-dreams', dreams: { kind: 'completed', usageTokens: 0 }, decisionId: 'pd_run1' } : undefined,
    })
    const records = () => within(screen.getByRole('region', { name: '运行记录' })).getAllByRole('listitem').filter(li => li.classList.contains('pm-dreams-run-item'))
    await waitFor(() => { expect(records()).toHaveLength(2) })
    const toggleOf = (li: HTMLElement) => within(li).getAllByRole('button')[0]!
    expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'true') })
    expect(scrolled).toContain(records()[1])
    fireEvent.click(toggleOf(records()[1]!))
    expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'true') })
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('没有会话在跑：发 run-dreams，回来后重取报告', async () => {
    const { commands } = renderDreams({ respond: c => c.cmd === 'run-dreams' ? { ok: true, cmd: 'run-dreams', dreams: { kind: 'completed' }, decisionId: 'pd_run2' } : undefined })
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report')).toHaveLength(1) })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(commands()).toContainEqual({ cmd: 'run-dreams', scope: APP })
    await waitFor(() => { expect(commands().filter(c => c.cmd === 'dreams-report')).toHaveLength(2) })
  })

  it('有会话在跑：原位确认，取消什么都不发、焦点回到按钮；仍然运行带 force 重发', async () => {
    const { commands } = renderDreams({ respond: c => c.cmd === 'run-dreams' ? { ok: true, cmd: 'run-dreams', dreams: { kind: c.force === true ? 'completed' : 'sessions-running' } } : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    const confirm = await screen.findByRole('group', { name: '有会话正在运行' })
    expect(confirm).toHaveTextContent('有会话正在运行。记忆梦境在有新会话开始时会停下。')
    expect(within(confirm).getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(within(confirm).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('group', { name: '有会话正在运行' })).toBeNull()
    expect(screen.getByRole('button', { name: '立即运行' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    fireEvent.click(within(await screen.findByRole('group', { name: '有会话正在运行' })).getByRole('button', { name: '仍然运行' }))
    expect(commands().filter(c => c.cmd === 'run-dreams')).toEqual([{ cmd: 'run-dreams', scope: APP }, { cmd: 'run-dreams', scope: APP }, { cmd: 'run-dreams', scope: APP, force: true }])
  })

  it('not-due：没到上限时说记录读不全，不说还没到时间', async () => {
    renderDreams({ respond: c => c.cmd === 'run-dreams' ? { ok: true, cmd: 'run-dreams', dreams: { kind: 'not-due' } } : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(await screen.findByText('记忆梦境的记录读不全，这次没运行。')).toBeInTheDocument()
  })

  it('busy、governance-disabled 换成本地说法', async () => {
    let code: 'busy' | 'governance-disabled' = 'busy'
    renderDreams({ respond: c => c.cmd === 'run-dreams' ? { ok: false, code } : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('这个范围正在体检、整理或运行记忆梦境，做完再来。')
    code = 'governance-disabled'
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('体检已在配置文件里关闭，记忆梦境也不运行。') })
  })
})
