import { describe, expect, it } from 'vitest'
import { act, render } from '@testing-library/react'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en, zh } from '../locales.ts'
import { dshThemeCss } from '../hosts/dsh/theme.ts'
import { Dialog } from './controls.tsx'
import { PanelShell, PM_CSS } from './PanelShell.tsx'

/** 映射表加公共样式，和挂到宿主上时的顺序一致。 */
const HOSTED_CSS = dshThemeCss + PM_CSS

describe('PanelShell 样式', () => {
  it('<style> 随组件渲染，卸载即移除', () => {
    const { container, unmount } = render(<PanelShell gateway={createFakeGateway()} t={createTranslator(zh)}><span /></PanelShell>)
    const root = container.querySelector('.pm-root')!
    expect(root.querySelector('style')?.textContent).toContain('--pm-accent')
    expect(document.querySelectorAll('style[data-plastic-memory]')).toHaveLength(1)
    unmount()
    expect(document.querySelectorAll('style[data-plastic-memory]')).toHaveLength(0)
  })

  it('壳给的映射排在公共样式之前，插槽自己的样式在最后', () => {
    const { container } = render(<PanelShell gateway={createFakeGateway()} t={createTranslator(zh)} hostCss="/* host */" extraCss="/* slot */"><span /></PanelShell>)
    expect(container.querySelector('style')?.textContent).toBe(`/* host */${PM_CSS}/* slot */`)
  })

  it('暗色跟 body[data-ds-dark-theme] 换银藤三档', () => {
    expect(HOSTED_CSS).toMatch(/body\[data-ds-dark-theme\] \.pm-root \{[^}]*--pm-accent: #B0A8CB;[^}]*--pm-accent-tint: #27252C;[^}]*--pm-accent-soft: #645F77;/)
  })
})

describe('主题色', () => {
  const config = { snapshotTokenBudget: 4000, snapshotOverflow: 'relax', governanceEnabled: true, globalPromoteTarget: 'plugin-global', customTypes: {} } as const

  it('跟着配置切换：插槽根和传送出去的弹窗根都带上主题色；配置还没读到时不带', () => {
    const gateway = createFakeGateway()
    const { container } = render(
      <PanelShell gateway={gateway} t={createTranslator(zh)}>
        <Dialog title="t" closeLabel="关闭" onClose={() => {}} footer={null}><span /></Dialog>
      </PanelShell>,
    )
    const roots = () => [container.querySelector('.pm-root')!, document.querySelector('.pm-dialog-root')!]
    expect(roots().map(el => el.getAttribute('data-pm-accent'))).toEqual([null, null])
    act(() => { gateway.setConfigValue({ ...config, accent: 'blue-whale' }) })
    expect(roots().map(el => el.getAttribute('data-pm-accent'))).toEqual(['blue-whale', 'blue-whale'])
    act(() => { gateway.setConfigValue({ ...config, accent: 'ella' }) })
    expect(roots().map(el => el.getAttribute('data-pm-accent'))).toEqual(['ella', 'ella'])
  })

  it('大肥鱼主题色借宿主的品牌蓝令牌，亮暗都压过银藤', () => {
    const rule = /\.pm-root\[data-pm-accent='blue-whale'\],\s*body\[data-ds-dark-theme\] \.pm-root\[data-pm-accent='blue-whale'\] \{([^}]*)\}/.exec(HOSTED_CSS)
    expect(rule?.[1]).toMatch(/--pm-accent: var\(--dsw-alias-state-business-primary\);/)
    expect(rule?.[1]).toMatch(/--pm-accent-tint: var\(--dsw-alias-state-business-tertiary\);/)
    expect(rule?.[1]).toMatch(/--pm-accent-soft: color-mix\(in srgb, var\(--dsw-alias-state-business-primary\) \d+%, var\(--pm-bg\)\);/)
    expect(HOSTED_CSS.indexOf(rule![0])).toBeGreaterThan(HOSTED_CSS.indexOf('body[data-ds-dark-theme] .pm-root {'))
  })
})

describe('locale 字典', () => {
  it('中英键一致、没有空串', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.values(en).filter(v => v === '')).toEqual([])
    expect(Object.values(zh as Record<string, string>).filter(v => v === '')).toEqual([])
  })
})
