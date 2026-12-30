// 记忆梦境页的概览卡和梦境设置：立即运行、各种运行状态和用量、「记忆梦境」「回看补记」两个下拉。
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { MemoryCommand, MemoryCommandResult, Scope } from '../../src/gui/contract.ts'
import { useGateway } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { gatewayWithViews, stubPrototype } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { DreamsSettings } from './DreamsControls.tsx'
import { dreamsSetting } from './report.ts'
import { APP, BLOG, GLOBAL, NOW, checkups, overview, renderDreams, reportResult, run, scopeDreams } from './test-fixtures.tsx'

/** 概览卡。 */
const card = () => document.querySelector<HTMLElement>('.pm-summary')!
const cardTitle = () => within(card()).getByRole('heading').textContent
/** 标题下的小字，一行一项：第一行是条数和用量，下面是运行状态那几句。 */
const lineEls = () => [...card().querySelectorAll('p')]
const lines = () => lineEls().map(p => p.textContent)
const WEEK = '本周用量约 48,000 / 2,000,000 token'
const dreamsButton = () => screen.getByRole('button', { name: /(的记忆梦境|记忆梦境的默认设置)：/ })
const reviewButton = () => screen.getByRole('button', { name: /(的回看补记|回看补记的默认设置)：/ })
const menu = () => screen.getByRole('menu')
/** 点开「记忆梦境」那一行的下拉。 */
const dreamsGroup = () => menu()
/** 点开「回看补记」那一行的下拉。 */
const reviewGroup = () => menu()
const radios = (el: HTMLElement) => within(el).getAllByRole('menuitemradio')
const labels = (el: HTMLElement) => radios(el).map(i => i.getAttribute('aria-label'))
/** 梦境设置里能点开菜单的按钮。 */
const menuTriggers = () => screen.getAllByRole('button').filter(b => b.getAttribute('aria-haspopup') === 'menu')
/** 「回看补记」那一行（标签、说明和按钮）。 */
const reviewRow = () => reviewButton().closest<HTMLElement>('.pm-pref-row')!
const REVIEW_OFF_NOTE = '记忆梦境打开后才会回看。'

describe('读不到', () => {
  it('上一个发布版写的体检视图（没有 dreams）：两个下拉都写「读不到」，回看补记不勾任何项，概览卡说暂时不知道开没开，不当成关', () => {
    renderDreams({ view: checkups({ dreams: null }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    expect(reviewButton()).toHaveTextContent('读不到')
    expect(reviewRow()).not.toHaveTextContent(REVIEW_OFF_NOTE)
    fireEvent.click(reviewButton())
    expect(labels(reviewGroup())).toEqual(['跟随默认（读不到）', '开', '关'])
    expect(radios(reviewGroup()).every(i => i.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.keyDown(menu(), { key: 'Escape' })
    expect(card()).toHaveTextContent('读不到记忆梦境的设置和记录，暂时不知道开没开。')
    expect(card()).not.toHaveTextContent('没有开启')
    expect(card()).not.toHaveTextContent('本周用量')
  })

  it('英文界面读不到设置：按钮值和两节「跟随默认」都写 Can\'t read', () => {
    renderDreams({ locale: 'en', view: checkups({ dreams: null }) })
    const button = screen.getByRole('button', { name: "Brewing Dreams for app: Can't read" })
    expect(button).toHaveTextContent("Can't read")
    fireEvent.click(button)
    expect(labels(menu())).toEqual(["Follow default (Can't read)", 'On', 'Off'])
    fireEvent.keyDown(menu(), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: "Session review for app: Can't read" }))
    expect(labels(menu())).toEqual(["Follow default (Can't read)", 'On', 'Off'])
  })

  it('开关表读不全（isComplete 假）：同样写读不到，用量不写 0', () => {
    renderDreams({ view: checkups({ dreams: overview({ isComplete: false, weekTokens: 0 }) }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    expect(card()).toHaveTextContent('暂时不知道开没开')
    expect(card()).not.toHaveTextContent('0 /')
  })

  it('视图里还没有这个项目：写读不到，不推成跟随默认、关着', () => {
    renderDreams({ scope: { kind: 'workspace', workspacePath: '/w/new' }, view: checkups({ dreams: overview({ defaultEnabled: false }) }) })
    expect(dreamsButton()).toHaveTextContent('读不到')
    fireEvent.click(dreamsButton())
    expect(radios(dreamsGroup()).every(i => i.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.keyDown(menu(), { key: 'Escape' })
    fireEvent.click(reviewButton())
    expect(radios(reviewGroup()).every(i => i.getAttribute('aria-checked') === 'false')).toBe(true)
    fireEvent.keyDown(menu(), { key: 'Escape' })
    expect(card()).toHaveTextContent('读不到记忆梦境的设置和记录，暂时不知道开没开。')
    expect(card()).not.toHaveTextContent('没有开启')
  })

  it('读不到时菜单照样能打开改', () => {
    const { commands } = renderDreams({ view: checkups({ dreams: null }) })
    fireEvent.click(dreamsButton())
    fireEvent.click(within(dreamsGroup()).getByRole('menuitemradio', { name: '开' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: APP, enabled: true })
  })
})

describe('概览卡', () => {
  const at = NOW - 2 * 3_600_000

  it('功能关着：只出开启卡，没有立即运行', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } }) })
    expect(card()).toHaveTextContent('记忆梦境没有开启')
    expect(within(card()).getByRole('button', { name: '开启' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull()
  })

  it('体检关了：设置照常能改，立即运行置灰，卡上说也不运行，标题写已停用', () => {
    renderDreams({ view: checkups({ governanceEnabled: false }) })
    expect(cardTitle()).toBe('记忆梦境已停用')
    expect(lines()).toEqual([WEEK, '体检已在配置文件里关闭，记忆梦境也不运行。'])
    expect(screen.getByRole('button', { name: '立即运行' })).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(dreamsButton())
    expect(within(dreamsGroup()).getByRole('menuitemradio', { name: '关' })).toBeEnabled()
  })

  it('开着、没跑过：标题写还没运行过，小字只有本周用量', () => {
    renderDreams()
    expect(cardTitle()).toBe('还没运行过')
    expect(lines()).toEqual([WEEK])
  })

  it('梦境设置下面写配置里的自动运行间隔天数；读不到间隔时不写天数', () => {
    const settingsFoot = () => screen.getByRole('region', { name: '梦境设置' })
    const { unmount } = renderDreams({ view: checkups({ dreams: overview({ minIntervalDays: 7 }) }) })
    expect(settingsFoot()).toHaveTextContent('没有会话在跑、记忆有变化、距上次满 7 天时自动运行。')
    unmount()
    const again = renderDreams({ view: checkups({ dreams: overview({ minIntervalDays: 3 }) }) })
    expect(settingsFoot()).toHaveTextContent('距上次满 3 天')
    again.unmount()
    renderDreams({ view: checkups({ dreams: overview({ minIntervalDays: undefined }) }) })
    expect(settingsFoot()).toHaveTextContent('没有会话在跑、记忆有变化时自动运行。')
  })

  it('进行中：立即运行换成「运行中…」并禁用，标题写正在运行', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'running', at, entryId: 'pd_run1' } }) } }) })
    expect(cardTitle()).toBe('正在运行')
    expect(lines()).toEqual([WEEK, '记忆梦境正在运行，有会话开始时会停下。'])
    expect(screen.getByRole('button', { name: '运行中…' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('做完了：标题写上次运行完成，用量是这次的和本周的', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'completed', at, usageTokens: 12_300 } }) } }) })
    expect(cardTitle()).toBe('上次运行完成')
    expect(lines()[0]).toBe(`用了约 12,300 token·${WEEK}`)
  })

  const cases: Array<[string, Parameters<typeof scopeDreams>[1], string, string]> = [
    ['让路', { run: { state: 'yielded', at } }, '上次运行 10 月 17 日 08:00，有会话开始了，先停下，空闲后接着做。', '上次运行中途停了'],
    ['出错，连续几次', { run: { state: 'failed', at, failureCount: 3 } }, '上次运行 10 月 17 日 08:00 没做完，连续 3 次。下次满足条件时再试。', '上次运行没做完'],
    ['被接手', { run: { state: 'lost', at } }, '上次运行 10 月 17 日 08:00 中途停了（进程退出或被另一个窗口接手），下次接着做。', '上次运行中途停了'],
    ['模型用不了', { run: { state: 'model-unavailable', at } }, '模型现在用不了，记忆梦境先暂停。', '记忆梦境已暂停'],
    ['换了模型', { run: { state: 'completed', at, modelFallback: { to: 'checkup', reason: 'x' } } }, '选的模型用不了，这次用了自动体检的模型。', '上次运行完成'],
    ['补记没读完', { run: { state: 'completed', at }, hasReviewTail: true }, '回看补记这次没读完，下次接着读。', '上次运行完成'],
  ]
  for (const [name, dreams, text, title] of cases) {
    it(name, () => {
      renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { ...dreams, run: { ...dreams!.run!, usageTokens: 900 } }) } }) })
      expect(cardTitle()).toBe(title)
      expect(lines()).toContain(text)
      // 只有做完了的那次写它用了多少
      expect(lines()[0]).toBe(title === '上次运行完成' ? `用了约 900 token·${WEEK}` : WEEK)
    })
  }

  it('以后版本写下的状态：标题说结果读不出，小字不重复', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'unknown', at } }) } }) })
    expect(cardTitle()).toBe('上次运行的结果读不出')
    expect(lines()).toEqual([WEEK])
  })

  describe('没做完、模型用不了的原因', () => {
    const line = () => lineEls()[1]!
    const causeCases: Array<[string, Parameters<typeof scopeDreams>[1], string, string | undefined]> = [
      ['被限流：写原因和连续次数，悬停是原话',
        { run: { state: 'failed', at, failureCount: 2, cause: { step: 'ask', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' } } },
        '上次运行 10 月 17 日 08:00 没做完：请求太频繁，被限流了（连续 2 次）。下次满足条件时再试。', '429 too many requests'],
      ['模型调用出错、没有宿主错误码',
        { run: { state: 'failed', at, failureCount: 1, cause: { kind: 'model-error', message: 'socket hang up' } } },
        '上次运行 10 月 17 日 08:00 没做完：模型调用出错（连续 1 次）。', 'socket hang up'],
      ['写锁超时这类插件自己的错误：写运行出错，不说成模型的问题',
        { run: { state: 'failed', at, failureCount: 1, cause: { step: 'tidy', kind: 'error', message: '等待记忆根写锁 10 秒仍未拿到' } } },
        '上次运行 10 月 17 日 08:00 没做完：运行出错（连续 1 次）。', '等待记忆根写锁 10 秒仍未拿到'],
      ['步骤报了没做成：悬停是原因码',
        { run: { state: 'failed', at, failureCount: 1, cause: { step: 'session-review', kind: 'error', code: 'review-failed' } } },
        '没做完：运行出错（连续 1 次）。', 'review-failed'],
      ['API key 无效：按没做完写明原因，没有原话就不带悬停',
        { run: { state: 'failed', at, failureCount: 3, cause: { step: 'ask', kind: 'model-error', hostCode: 'AUTH' } } },
        '上次运行 10 月 17 日 08:00 没做完：API key 无效或没有权限（连续 3 次）。补好凭据后点「立即运行」就能恢复。', undefined],
      ['登录已失效：凭据类，提示补好凭据后立即运行',
        { run: { state: 'failed', at, failureCount: 1, cause: { step: 'ask', kind: 'model-error', hostCode: 'ACCOUNT_TOKEN_INVALID' } } },
        '上次运行 10 月 17 日 08:00 没做完：登录已失效（连续 1 次）。补好凭据后点「立即运行」就能恢复。', undefined],
      ['提供方已不在：提示重新配提供方或换模型，不说补凭据',
        { run: { state: 'failed', at, failureCount: 1, cause: { step: 'ask', kind: 'model-error', hostCode: 'NO_ADAPTER' } } },
        '上次运行 10 月 17 日 08:00 没做完：提供方已不在（连续 1 次）。在 DeepSeek Harness 里重新配好模型提供方，或在设置里换一个记忆梦境用的模型后，点「立即运行」就能恢复。', undefined],
      ['模型响应超时：网络类照旧说下次满足条件时再试',
        { run: { state: 'failed', at, failureCount: 2, cause: { step: 'ask', kind: 'model-error', hostCode: 'TIMEOUT' } } },
        '上次运行 10 月 17 日 08:00 没做完：模型响应超时（连续 2 次）。下次满足条件时再试。', undefined],
      ['没选过模型、也没有默认模型',
        { run: { state: 'model-unavailable', at, cause: { kind: 'no-model' } } },
        '模型现在用不了（dsh 还没有可用的默认模型），记忆梦境先暂停。', undefined],
      ['以后版本写下的原因：按运行出错写',
        { run: { state: 'failed', at, failureCount: 1, cause: { kind: 'future-kind', hostCode: 'FUTURE_CODE' } } },
        '没做完：运行出错（连续 1 次）。', undefined],
    ]
    for (const [name, dreams, text, title] of causeCases) {
      it(name, () => {
        renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, dreams) } }) })
        expect(line()).toHaveTextContent(text)
        if (title === undefined) expect(line()).not.toHaveAttribute('title')
        else expect(line()).toHaveAttribute('title', title)
      })
    }

    it('提供方已不在：补凭据没用，状态块不出现「补好凭据」', () => {
      const dreams = { run: { state: 'failed', at, failureCount: 1, cause: { step: 'ask', kind: 'model-error', hostCode: 'NO_ADAPTER' } } } as const
      renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, dreams) } }) })
      expect(line()).not.toHaveTextContent('补好凭据')
    })

    it('没有原因（升级前的记录）：照旧的写法，不带悬停', () => {
      renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'failed', at, failureCount: 3 } }) } }) })
      expect(line()).toHaveTextContent('上次运行 10 月 17 日 08:00 没做完，连续 3 次。下次满足条件时再试。')
      expect(line()).not.toHaveAttribute('title')
    })

    it.each([
      ['zh', '没做完：设置里保存的模型选择读不出，到设置页重新选一次就能恢复'],
      ['en', "didn't finish: the model choice saved in settings couldn't be read; choose again on the Settings page to fix it"],
    ] as const)('%s 界面模型选择读不出时，概览提示去设置页重选', (locale, text) => {
      const run = { state: 'failed', at, failureCount: 1, cause: { kind: 'error', code: 'selection-unreadable' } } as const
      renderDreams({ locale, view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run }) } }) })
      expect(line()).toHaveTextContent(text)
    })

    it('英文界面：原因嵌在句中', () => {
      renderDreams({ locale: 'en', view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'failed', at, failureCount: 2, cause: { kind: 'model-error', hostCode: 'RATE_LIMIT' } } }) } }) })
      expect(cardTitle()).toBe("Last run didn't finish")
      expect(line()).toHaveTextContent("didn't finish: rate limited (2 in a row). It retries when conditions are met.")
    })
  })

  it('用量：正常写已用和上限；上限 0 写不设上限；到顶写回落后再运行，不再另起一行', () => {
    const { rerender } = renderDreams()
    expect(lines()).toEqual([WEEK])
    rerender(checkups({ dreams: overview({ weekCap: 0 }) }))
    expect(lines()).toEqual(['本周用量约 48,000 token（不设上限）'])
    rerender(checkups({ dreams: overview({ weekTokens: 2_000_000 }) }))
    expect(lines()).toEqual(['本周用量已到上限（约 2,000,000 token），回落后再运行'])
  })
})

describe('梦境设置的两个下拉', () => {
  it('项目：「记忆梦境」「回看补记」各一个下拉，各自的标题和说明', () => {
    renderDreams()
    expect(menuTriggers()).toEqual([dreamsButton(), reviewButton()])
    expect(dreamsButton()).toHaveAccessibleName('「app」的记忆梦境：跟随默认，开')
    expect(reviewButton()).toHaveAccessibleName('「app」的回看补记：跟随默认，关')
    fireEvent.click(dreamsButton())
    expect(within(menu()).getByText('「app」的记忆梦境')).toBeInTheDocument()
    fireEvent.keyDown(menu(), { key: 'Escape' })
    fireEvent.click(reviewButton())
    expect(within(menu()).getByText('「app」的回看补记')).toBeInTheDocument()
    expect(menu()).toHaveTextContent('记忆梦境每次运行时把这个项目的新对话读一遍，补上你说过、没存成记忆的；你后来改了说法的，更新原来那条记忆。')
  })

  it('项目：两个下拉第一项都是跟随默认（当前默认值）；梦境的选了发 set-dreams，回看补记的选了发 set-session-review', () => {
    const { commands } = renderDreams()
    fireEvent.click(dreamsButton())
    expect(labels(dreamsGroup())).toEqual(['跟随默认（开）', '开', '关'])
    expect(within(dreamsGroup()).getByRole('menuitemradio', { name: '跟随默认（开）' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    fireEvent.click(reviewButton())
    expect(labels(reviewGroup())).toEqual(['跟随默认（关）', '开', '关'])
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '跟随默认（关）' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.keyDown(menu(), { key: 'Escape' })
    fireEvent.click(dreamsButton())
    fireEvent.click(within(dreamsGroup()).getByRole('menuitemradio', { name: '关' }))
    expect(screen.queryByRole('menu')).toBeNull()
    fireEvent.click(reviewButton())
    fireEvent.click(within(reviewGroup()).getByRole('menuitemradio', { name: '开' }))
    expect(commands().filter(c => c.cmd === 'set-dreams' || c.cmd === 'set-session-review')).toEqual<MemoryCommand[]>([
      { cmd: 'set-dreams', scope: APP, enabled: false },
      { cmd: 'set-session-review', scope: APP, enabled: true },
    ])
  })

  it('项目：补记单独设置了时具体值打勾、跟随默认不勾；选「跟随默认」发 set-session-review follow', () => {
    const { commands } = renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { sessionReview: { enabled: true, isOwn: true, isEffective: true } }) } }) })
    fireEvent.click(reviewButton())
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '跟随默认（关）' })).toHaveAttribute('aria-checked', 'false')
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '开' })).toHaveAttribute('aria-checked', 'true')
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '关' })).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(within(reviewGroup()).getByRole('menuitemradio', { name: '跟随默认（关）' }))
    expect(commands()).toContainEqual({ cmd: 'set-session-review', scope: APP, enabled: 'follow' })
    expect(commands().some(c => c.cmd === 'set-dreams')).toBe(false)
  })

  it('补记单独设成开：回看补记那个下拉的按钮值写「开」，记忆梦境那个不受影响', () => {
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { sessionReview: { enabled: true, isOwn: true, isEffective: true } }) } }) })
    expect(reviewButton()).toHaveAccessibleName('「app」的回看补记：开')
    expect(dreamsButton()).toHaveAccessibleName('「app」的记忆梦境：跟随默认，开')
  })

  it('全局记忆：只有记忆梦境一个下拉，没有回看补记', () => {
    renderDreams({ scope: GLOBAL, view: checkups({ dreams: overview({ defaultSessionReview: true }) }) })
    expect(menuTriggers()).toEqual([dreamsButton()])
    expect(dreamsButton()).toHaveAccessibleName('全局记忆的记忆梦境：跟随默认，开')
    expect(screen.getByRole('region', { name: '梦境设置' })).not.toHaveTextContent('回看补记')
    fireEvent.click(dreamsButton())
    expect(within(menu()).getByText('全局记忆的记忆梦境')).toBeInTheDocument()
    expect(labels(dreamsGroup())).toEqual(['跟随默认（开）', '开', '关'])
    expect(menu()).not.toHaveTextContent('回看补记')
  })

  it('总览：没有跟随项、没有立即运行；梦境单独设置了的范围列出来，点「改回跟随」发 set-dreams follow', () => {
    const view = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { enabled: false, isOwn: true }) } })
    const { commands } = renderDreams({ scope: { kind: 'all' }, view })
    expect(screen.queryByRole('button', { name: '立即运行' })).toBeNull()
    expect(dreamsButton()).toHaveAccessibleName('记忆梦境的默认设置：开')
    fireEvent.click(dreamsButton())
    expect(labels(dreamsGroup())).toEqual(['开', '关'])
    expect(within(menu()).getByText('没单独设置的项目和全局记忆都按这里的默认值，新项目也一样。没有会话运行时在后台整理记忆，每次运行会消耗 token，每周有上限。')).toBeInTheDocument()
    fireEvent.click(within(dreamsGroup()).getByRole('menuitem', { name: '「blog」改回跟随' }))
    expect(commands()).toContainEqual({ cmd: 'set-dreams', scope: BLOG, enabled: 'follow' })
    expect(commands().some(c => c.cmd === 'set-session-review')).toBe(false)
    // 回看补记的下拉里不列梦境单独设置了的范围
    fireEvent.click(reviewButton())
    expect(within(reviewGroup()).queryByRole('menuitem', { name: '「blog」改回跟随' })).toBeNull()
  })

  it('总览：回看补记一节没有跟随项，补记单独设置了的项目列在这一节，点「改回跟随」发 set-session-review follow', () => {
    const view = checkups({ scopes: { '/w/blog': scopeDreams(BLOG, { sessionReview: { enabled: true, isOwn: true, isEffective: true } }) } })
    const { commands } = renderDreams({ scope: { kind: 'all' }, view })
    fireEvent.click(reviewButton())
    expect(labels(reviewGroup())).toEqual(['开', '关'])
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '关' })).toHaveAttribute('aria-checked', 'true')
    expect(reviewGroup()).toHaveTextContent('记忆梦境每次运行时把项目的新对话读一遍，补上你说过、没存成记忆的；你后来改了说法的，更新原来那条记忆。没单独设置的项目都按这里的默认值')
    expect(within(reviewGroup()).getByRole('group', { name: '单独设置的，不跟这里' })).toHaveTextContent('blog · 开')
    fireEvent.click(within(reviewGroup()).getByRole('menuitem', { name: '「blog」改回跟随' }))
    expect(commands()).toContainEqual({ cmd: 'set-session-review', scope: BLOG, enabled: 'follow' })
    expect(commands().some(c => c.cmd === 'set-dreams')).toBe(false)
    // 记忆梦境的下拉里不列补记单独设置了的范围
    fireEvent.click(dreamsButton())
    expect(within(dreamsGroup()).queryByRole('menuitem', { name: '「blog」改回跟随' })).toBeNull()
  })

  it('梦境有效值关着（「全部」默认关）：回看补记照显示值、照样能选并发 set-session-review，那一行写「记忆梦境打开后才会回看。」', () => {
    const view = checkups({ dreams: overview({ defaultEnabled: false, defaultSessionReview: true }) })
    const { commands } = renderDreams({ scope: { kind: 'all' }, view })
    expect(reviewButton()).not.toHaveAttribute('aria-disabled')
    expect(reviewRow()).toHaveTextContent(REVIEW_OFF_NOTE)
    expect(reviewButton()).toHaveAccessibleName('回看补记的默认设置：开')
    fireEvent.click(reviewButton())
    expect(within(reviewGroup()).getByRole('menuitemradio', { name: '开' })).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(within(reviewGroup()).getByRole('menuitemradio', { name: '关' }))
    expect(commands()).toContainEqual({ cmd: 'set-session-review', scope: { kind: 'all' }, enabled: false })
  })

  it('梦境有效值开着：回看补记那一行不写「记忆梦境打开后才会回看。」', () => {
    renderDreams()
    expect(reviewRow()).toHaveTextContent('运行时回看最近的对话，补记漏掉的')
    expect(reviewRow()).not.toHaveTextContent(REVIEW_OFF_NOTE)
  })

  it('没存上：按钮旁写一句，值仍按视图', async () => {
    renderDreams({ respond: c => c.cmd === 'set-dreams' ? { ok: false, code: 'failed', detail: 'x' } : undefined })
    fireEvent.click(dreamsButton())
    fireEvent.click(within(dreamsGroup()).getByRole('menuitemradio', { name: '关' }))
    expect(await screen.findByText('没存上，再试一次。')).toBeInTheDocument()
    expect(dreamsButton()).toHaveTextContent('开')
  })

  it('补记没存上：同样写一句', async () => {
    renderDreams({ respond: c => c.cmd === 'set-session-review' ? { ok: false, code: 'failed', detail: 'x' } : undefined })
    fireEvent.click(reviewButton())
    fireEvent.click(within(reviewGroup()).getByRole('menuitemradio', { name: '开' }))
    expect(await screen.findByText('没存上，再试一次。')).toBeInTheDocument()
    expect(reviewButton()).toHaveTextContent('跟随默认（关）')
  })
})

describe('梦境设置的下拉对齐', () => {
  it('按钮在设置行右侧：菜单靠按钮右边展开；按钮离视口左缘太近时改靠左', () => {
    const at = (left: number) => vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ left, right: left + 100, top: 0, bottom: 20, width: 100, height: 20, x: left, y: 0, toJSON: () => ({}) } as DOMRect)
    let rect = at(900)
    try {
      const { unmount } = renderDreams()
      fireEvent.click(dreamsButton())
      expect(menu()).not.toHaveClass('pm-auto-menu--start')
      unmount()
      rect.mockRestore()
      rect = at(0)
      renderDreams()
      fireEvent.click(dreamsButton())
      expect(menu()).toHaveClass('pm-auto-menu--start')
    } finally {
      rect.mockRestore()
    }
  })
})

describe('立即运行', () => {
  it('按钮带和「立即体检」同一个图标；运行中换成转圈、文字变灰', () => {
    const idle = renderDreams()
    const icon = (name: string) => screen.getByRole('button', { name }).querySelector('svg path')?.getAttribute('d')
    expect(icon('立即运行')).toBe('M3 12h4l2.5-6 5 12 2.5-6h4')
    idle.unmount()
    renderDreams({ view: checkups({ scopes: { '/w/app': scopeDreams(APP, { run: { state: 'running', at: NOW, entryId: 'pd_run1' } }) } }) })
    const busy = screen.getByRole('button', { name: '运行中…' })
    expect(busy).toHaveClass('pm-run--busy')
    expect(busy.querySelector('.pm-run-spinner')).not.toBeNull()
  })

  it('做完了：运行记录里这次展开并滚进视野；同一批次折起后再跑一次也重新展开', async () => {
    const scrolled: Element[] = []
    stubPrototype(Element.prototype, 'scrollIntoView', { value: function (this: Element) { scrolled.push(this) } })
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
    expect(toggleOf(records()[1]!)).not.toHaveFocus()
    fireEvent.click(toggleOf(records()[1]!))
    expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'true') })
  })

  it('做完的这次是一串里的续跑：合成的那一项展开并滚进视野', async () => {
    const scrolled: Element[] = []
    stubPrototype(Element.prototype, 'scrollIntoView', { value: function (this: Element) { scrolled.push(this) } })
    renderDreams({
      report: reportResult([run({ entryId: 'pd_new', at: NOW }), run({ entryId: 'pd_run2', chain: 'pd_run1' }), run({ entryId: 'pd_run1', chain: 'pd_run1', at: NOW - 7_200_000 })]),
      respond: c => c.cmd === 'run-dreams' ? { ok: true, cmd: 'run-dreams', dreams: { kind: 'completed', usageTokens: 0 }, decisionId: 'pd_run2' } : undefined,
    })
    const records = () => within(screen.getByRole('region', { name: '运行记录' })).getAllByRole('listitem').filter(li => li.classList.contains('pm-dreams-run-item'))
    await waitFor(() => { expect(records()).toHaveLength(2) })
    const toggleOf = (li: HTMLElement) => within(li).getAllByRole('button')[0]!
    expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(toggleOf(records()[1]!)).toHaveAttribute('aria-expanded', 'true') })
    expect(scrolled).toContain(records()[1])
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
    const note = await screen.findByText('记忆梦境的记录读不全，这次没运行。')
    expect(note).toHaveAttribute('role', 'status')
    expect(note).toHaveTextContent(/^记忆梦境的记录读不全，这次没运行。$/)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('全局记忆 busy：写「全局记忆正在…」，不写「这个项目」', async () => {
    renderDreams({ scope: GLOBAL, respond: c => c.cmd === 'run-dreams' ? { ok: false, code: 'busy' } : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('全局记忆正在体检、整理或运行记忆梦境，做完再来。')
  })

  it('busy、governance-disabled 换成本地说法', async () => {
    let code: 'busy' | 'governance-disabled' = 'busy'
    renderDreams({ respond: c => c.cmd === 'run-dreams' ? { ok: false, code } : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('这个项目正在体检、整理或运行记忆梦境，做完再来。')
    code = 'governance-disabled'
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    await waitFor(() => { expect(screen.getByRole('alert')).toHaveTextContent('体检已在配置文件里关闭，记忆梦境也不运行。') })
  })

  it('连接断了、结果不明：中文、英文各写一句中性说法，不说没有成功，不带原话', async () => {
    const unknown = { ok: false, cmd: 'run-dreams', code: 'outcome-unknown', detail: 'thrown: TypeError: Failed to fetch' } as const
    for (const [locale, button, text] of [
      ['zh', '立即运行', '连接中断，这次操作可能已经完成，以页面上显示的为准。'],
      ['en', 'Run now', 'The connection was interrupted. This action may have finished; the page shows the current state.'],
    ] as const) {
      renderDreams({ locale, respond: c => c.cmd === 'run-dreams' ? unknown : undefined })
      fireEvent.click(screen.getByRole('button', { name: button }))
      const line = await screen.findByText(text)
      for (const raw of ['没有成功', 'Did not work', 'thrown', 'Failed to fetch']) expect(line.parentElement).not.toHaveTextContent(raw)
      cleanup()
    }
  })
})

describe('跨范围排队', () => {
  const at = NOW - 60_000
  const runningIn = (scope: Scope) => scopeDreams(scope, { run: { state: 'running', at, entryId: 'pd_other' } })
  const GLOBAL_QUEUED = '排队中：一次只运行一个范围。全局记忆正在运行，轮到这里时自动开始。'
  /** 概览卡用量下面那一行（没有时为 undefined）。 */
  const statusLine = () => lineEls()[1]
  /** run-dreams 一直在途，调 settle 才回来。 */
  function heldRun() {
    let settle!: (result: MemoryCommandResult) => void
    const promise = new Promise<MemoryCommandResult>((resolve) => { settle = resolve })
    return { promise, settle: async (result: MemoryCommandResult) => { await act(async () => { settle(result) }) } }
  }

  it('全局在跑，在 app 点「立即运行」、命令没回来：按钮「排队中…」并禁用，悬停是排队说明；标题写排队等待运行，小字写全局那句，本周用量照旧', () => {
    const held = heldRun()
    renderDreams({ view: checkups({ scopes: { global: runningIn(GLOBAL) } }), respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    const button = screen.getByRole('button', { name: '排队中…' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('title', GLOBAL_QUEUED)
    expect(statusLine()!).toHaveTextContent(GLOBAL_QUEUED)
    expect(cardTitle()).toBe('排队等待运行')
    expect(lines()[0]).toBe(WEEK)
  })

  it('项目 blog 在跑，在全局点：小字写项目那句，点名 blog', () => {
    const held = heldRun()
    renderDreams({ scope: GLOBAL, view: checkups({ scopes: { '/w/blog': runningIn(BLOG) } }), respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(screen.getByRole('button', { name: '排队中…' })).toHaveAttribute('aria-disabled', 'true')
    expect(statusLine()!).toHaveTextContent('排队中：一次只运行一个范围。「blog」正在运行，轮到这里时自动开始。')
  })

  it('全局和 blog 都写着在跑（别的进程也在跑）：排队说明点名视图里排第一个的全局', () => {
    const held = heldRun()
    renderDreams({ view: checkups({ scopes: { global: runningIn(GLOBAL), '/w/blog': runningIn(BLOG) } }), respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(statusLine()!).toHaveTextContent(GLOBAL_QUEUED)
  })

  it('排队中，视图改成 app 自己在跑（全局仍写着在跑）：按钮「运行中…」，小字写正在运行，排队说明消失', () => {
    const held = heldRun()
    const { rerender } = renderDreams({ view: checkups({ scopes: { global: runningIn(GLOBAL) } }), respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(screen.getByRole('button', { name: '排队中…' })).toBeInTheDocument()
    rerender(checkups({ scopes: { global: runningIn(GLOBAL), '/w/app': runningIn(APP) } }))
    expect(screen.getByRole('button', { name: '运行中…' })).toHaveAttribute('aria-disabled', 'true')
    expect(statusLine()!).toHaveTextContent('记忆梦境正在运行，有会话开始时会停下。')
    expect(document.body).not.toHaveTextContent('排队中')
  })

  const settled: Array<[string, MemoryCommandResult]> = [
    ['做完', { ok: true, cmd: 'run-dreams', dreams: { kind: 'completed' } }],
    ['busy 失败', { ok: false, code: 'busy' }],
    ['连接断了、结果不明', { ok: false, cmd: 'run-dreams', code: 'outcome-unknown', detail: 'thrown: TypeError: Failed to fetch' }],
  ]
  for (const [name, result] of settled) {
    it(`排队中（全局一直在跑），命令以「${name}」回来：按钮回到「立即运行」能点，没有排队说明`, async () => {
      const held = heldRun()
      renderDreams({ view: checkups({ scopes: { global: runningIn(GLOBAL) } }), respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
      fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
      expect(screen.getByRole('button', { name: '排队中…' })).toBeInTheDocument()
      await held.settle(result)
      expect(screen.getByRole('button', { name: '立即运行' })).not.toHaveAttribute('aria-disabled')
      expect(document.body).not.toHaveTextContent('排队中')
    })
  }

  it('命令在途、没有别的范围在跑：按钮「运行中…」，卡上写上次的状态，没有排队说明', () => {
    const held = heldRun()
    renderDreams({ respond: c => c.cmd === 'run-dreams' ? held.promise : undefined })
    fireEvent.click(screen.getByRole('button', { name: '立即运行' }))
    expect(screen.getByRole('button', { name: '运行中…' })).toHaveAttribute('aria-disabled', 'true')
    expect(cardTitle()).toBe('还没运行过')
    expect(statusLine()).toBeUndefined()
    expect(document.body).not.toHaveTextContent('排队中')
  })

  it('没点立即运行、别的范围在跑：按钮「立即运行」能点，没有排队说明', () => {
    renderDreams({ view: checkups({ scopes: { global: runningIn(GLOBAL) } }) })
    expect(screen.getByRole('button', { name: '立即运行' })).not.toHaveAttribute('aria-disabled')
    expect(statusLine()).toBeUndefined()
    expect(document.body).not.toHaveTextContent('排队中')
  })

  it('英文界面：按钮「Queued…」，全局、项目两句', () => {
    const held = heldRun()
    const respond = (c: MemoryCommand) => c.cmd === 'run-dreams' ? held.promise : undefined
    const statusEn = () => statusLine()!
    renderDreams({ locale: 'en', view: checkups({ scopes: { global: runningIn(GLOBAL) } }), respond })
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }))
    expect(screen.getByRole('button', { name: 'Queued…' })).toHaveAttribute('aria-disabled', 'true')
    expect(statusEn()).toHaveTextContent('Queued: only one scope runs at a time. Global memories are running now; this one starts automatically when its turn comes.')
    cleanup()
    renderDreams({ locale: 'en', scope: GLOBAL, view: checkups({ scopes: { '/w/blog': runningIn(BLOG) } }), respond })
    fireEvent.click(screen.getByRole('button', { name: 'Run now' }))
    expect(statusEn()).toHaveTextContent('Queued: only one scope runs at a time. blog is running now; this one starts automatically when its turn comes.')
  })
})

describe('梦境设置：保存时连接断了、结果不明（真网关，只假宿主的传输）', () => {
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'
  const FAILED = '没存上，再试一次。'

  /** 梦境设置读真网关的体检视图（app 梦境开着、补记关着）。 */
  function Controls() {
    const gateway = useGateway()
    const session = gateway.useSession(undefined)
    const view = gateway.useView(session, 'checkups')
    const data = view.status === 'ready' ? view.data : undefined
    return <DreamsSettings scope={APP} session={session} view={data} setting={dreamsSetting(data, APP)} />
  }

  /** set-dreams、set-session-review 发出后先跑 onSend（改视图文件），再抛错。 */
  async function openReal(onSend: (setView: ReturnType<typeof gatewayWithViews>['setView']) => void = () => {}, dict: typeof zh | typeof en = zh) {
    const real = gatewayWithViews((command) => {
      if (command.cmd !== 'set-dreams' && command.cmd !== 'set-session-review') return { ok: true, cmd: command.cmd }
      onSend(real.setView)
      throw new TypeError('Failed to fetch')
    }, { checkups: checkups() })
    render(<PanelShell gateway={real.gateway} t={createTranslator(dict)}><Controls /></PanelShell>)
    await act(async () => {})
    return { sent: (cmd: string) => real.sent.filter(c => c.cmd === cmd) }
  }
  const pickIn = async (button: () => HTMLElement, name: string) => {
    fireEvent.click(button())
    await act(async () => { fireEvent.click(within(menu()).getByRole('menuitemradio', { name })) })
    await act(async () => {})
  }

  it('梦境开关其实存好了：写中性说法、不说没存上；按钮显示重读后的关；命令只发一次', async () => {
    const { sent } = await openReal(setView => setView('checkups', checkups({ scopes: { '/w/app': scopeDreams(APP, { enabled: false, isOwn: true }) } })))
    await pickIn(dreamsButton, '关')
    expect(screen.getByRole('status')).toHaveTextContent(UNKNOWN)
    expect(document.body).not.toHaveTextContent(FAILED)
    expect(dreamsButton()).toHaveTextContent('关')
    expect(sent('set-dreams')).toHaveLength(1)
  })

  it('梦境开关没存上：仍写中性说法，按钮显示重读后的开', async () => {
    await openReal()
    await pickIn(dreamsButton, '关')
    expect(screen.getByRole('status')).toHaveTextContent(UNKNOWN)
    expect(document.body).not.toHaveTextContent(FAILED)
    expect(dreamsButton()).toHaveTextContent('开')
  })

  it('补记开关其实存好了：写中性说法；回看补记的按钮显示重读后的开；命令只发一次', async () => {
    const { sent } = await openReal(setView => setView('checkups', checkups({
      scopes: { '/w/app': scopeDreams(APP, { sessionReview: { enabled: true, isOwn: true, isEffective: true } }) },
    })))
    await pickIn(reviewButton, '开')
    expect(screen.getByRole('status')).toHaveTextContent(UNKNOWN)
    expect(document.body).not.toHaveTextContent(FAILED)
    expect(reviewButton()).toHaveAccessibleName('「app」的回看补记：开')
    expect(sent('set-session-review')).toHaveLength(1)
  })

  it('英文界面写同一句中性说法', async () => {
    await openReal(() => {}, en)
    fireEvent.click(screen.getByRole('button', { name: /^Brewing Dreams for app: / }))
    await act(async () => { fireEvent.click(within(menu()).getByRole('menuitemradio', { name: 'Off' })) })
    await act(async () => {})
    expect(screen.getByRole('status')).toHaveTextContent('The connection was interrupted. This action may have finished; the page shows the current state.')
    expect(document.body).not.toHaveTextContent("Couldn't save. Try again.")
  })
})
