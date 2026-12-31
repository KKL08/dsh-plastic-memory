// 设置页「其他设置」最后一项「反馈与建议」：两个链接的地址、打开方式，以及它不算一项设置。
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react'
import { bugReportUrl, FEATURE_REQUEST_URL } from '../../../feedback.ts'
import { createFakeGateway } from '../../../gateway.fake.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en, zh, type LocaleKey } from '../../../locales.ts'
import { NOW } from '../../../test-utils.tsx'
import { themeCss } from '../../../ui/theme.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'

const { version } = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }
const ENVIRONMENT = { hostVersion: '0.4.0-rc.1', system: 'macOS (Darwin 25.6.0, arm64)' }

async function openLook({ environment, writable = true, dict = zh }: { environment?: typeof ENVIRONMENT; writable?: boolean; dict?: Record<LocaleKey, string> } = {}) {
  const gateway = createFakeGateway(environment === undefined ? {} : { environment })
  const form = createFakeConfigForm({ value: structuredClone(DEFAULT_SECTION), writable })
  render(<PanelShell gateway={gateway} t={createTranslator(dict)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
  await act(async () => {})
  fireEvent.click(screen.getByRole('tab', { name: dict['settings.group.look'] }))
  return { form, panel: screen.getByRole('tabpanel') }
}

const link = (name: string) => screen.getByRole('link', { name })

afterEach(() => { Reflect.deleteProperty(window, 'dshDesktop') })

describe('反馈与建议', () => {
  it.each([
    [zh, '反馈与建议', '反馈问题', '提交建议', '在 GitHub 上提交，反馈问题时会带上版本和系统信息。'],
    [en, 'Feedback', 'Report a bug', 'Suggest a feature', 'Submit on GitHub. Bug reports include version and system details.'],
  ])('是最后一项，两个链接在新窗口打开，链接带着这句说明', async (dict, label, bug, feature, hint) => {
    const { panel } = await openLook({ environment: ENVIRONMENT, dict })
    const last = [...panel.querySelectorAll<HTMLElement>('.pm-setting')].at(-1)!
    expect(within(last).getByText(label)).toBeInTheDocument()
    expect(within(last).getAllByRole('link').map(a => a.textContent)).toEqual([bug, feature])
    expect(link(bug)).toHaveAttribute('href', bugReportUrl({ pluginVersion: version, ...ENVIRONMENT }))
    expect(link(feature)).toHaveAttribute('href', FEATURE_REQUEST_URL)
    for (const a of within(last).getAllByRole('link')) {
      expect(a).toHaveAttribute('target', '_blank')
      expect(a).toHaveAttribute('rel', 'noopener noreferrer')
      expect(a).toHaveAccessibleDescription(hint)
      // 箭头只给眼睛看，读屏名称还是链接文字
      expect(a.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    }
  })

  it('查不到宿主版本和操作系统：照常能点，只填插件版本', async () => {
    await openLook()
    expect(link('反馈问题')).toHaveAttribute('href', bugReportUrl({ pluginVersion: version }))
  })

  it('桌面版里：宿主版本后面标出来', async () => {
    Object.assign(window, { dshDesktop: {} })
    await openLook({ environment: ENVIRONMENT })
    expect(link('反馈问题')).toHaveAttribute('href', bugReportUrl({ pluginVersion: version, ...ENVIRONMENT, isDesktop: true }))
  })

  it.each([true, false])('不算改设置：点了不出现未保存、不写配置（配置可写：%s）', async (writable) => {
    const { form } = await openLook({ environment: ENVIRONMENT, writable })
    for (const name of ['反馈问题', '提交建议']) {
      const click = createEvent.click(link(name))
      // jsdom 不会打开页面；拦在 document 上，先看组件自己有没有拦下点击
      let isBlocked: boolean | undefined
      document.addEventListener('click', (event) => { isBlocked = event.defaultPrevented; event.preventDefault() }, { once: true })
      fireEvent(link(name), click)
      expect(isBlocked).toBe(false)
    }
    expect(screen.queryByText(/未保存/)).toBeNull()
    expect(form.calls).toEqual([])
  })

  it('键盘能聚焦，没有浏览器默认的下划线', async () => {
    await openLook()
    for (const name of ['反馈问题', '提交建议']) expect(link(name).tabIndex).toBe(0)
    expect(themeCss).toMatch(/\.pm-link \{[^}]*text-decoration: none;/)
  })
})
