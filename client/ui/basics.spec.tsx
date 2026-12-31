// 小组件的渲染测试：按钮、不再提醒的叉、状态标记、chip、建议区与结果行、体检横幅、空状态。
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { Button, buttonCss } from './Button.tsx'
import { themeCss } from './theme.ts'
import { expandStyles } from '../hosts/dsh/test-styles.ts'
import { dshThemeCss } from '../hosts/dsh/theme.ts'
import { renderToStaticMarkup } from 'react-dom/server'
import { AdviceNote, ResultLine, adviceCss } from './Advice.tsx'
import { Icon } from './Icon.tsx'
import { Chip, chipCss } from './Chip.tsx'
import { DismissButton } from './DismissButton.tsx'
import { EmptyState } from './EmptyState.tsx'
import { HealthBanner } from './HealthBanner.tsx'
import { StatusMarker } from './StatusMarker.tsx'
import { renderInShell } from '../test-utils.tsx'

describe('Button', () => {
  it('四种样式各有修饰类，缺省是次按钮', () => {
    renderInShell(<>
      <Button>默认</Button>
      <Button variant="primary">主</Button>
      <Button variant="quiet">忽略</Button>
      <Button variant="danger">彻底删除…</Button>
    </>)
    expect(screen.getByRole('button', { name: '默认' })).toHaveClass('pm-btn', 'pm-btn--secondary')
    expect(screen.getByRole('button', { name: '主' })).toHaveClass('pm-btn--primary')
    expect(screen.getByRole('button', { name: '忽略' })).toHaveClass('pm-btn--quiet')
    expect(screen.getByRole('button', { name: '彻底删除…' })).toHaveClass('pm-btn--danger')
  })

  it('小号尺寸加 pm-btn--sm（12px、内边距 2px 10px），缺省不加', () => {
    renderInShell(<><Button size="sm">修改</Button><Button variant="ghost" size="sm">删除</Button><Button>恢复</Button></>)
    expect(screen.getByRole('button', { name: '修改' })).toHaveClass('pm-btn--secondary', 'pm-btn--sm')
    expect(screen.getByRole('button', { name: '删除' })).toHaveClass('pm-btn--ghost', 'pm-btn--sm')
    expect(screen.getByRole('button', { name: '恢复' })).not.toHaveClass('pm-btn--sm')
    expect(buttonCss).toContain('.pm-btn--sm { padding: 2px 10px; font-size: 12px; }')
  })

  it('unavailable：aria-disabled + 提示，点击被吞；可用时照常回调', () => {
    const onClick = vi.fn()
    const { rerender } = renderInShell(<Button unavailable="先开一个会话" onClick={onClick}>体检</Button>)
    const button = screen.getByRole('button', { name: '体检' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('title', '先开一个会话')
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
    rerender(<Button onClick={onClick}>体检</Button>)
    fireEvent.click(screen.getByRole('button', { name: '体检' }))
    expect(onClick).toHaveBeenCalledTimes(1)
  })
})

describe('DismissButton', () => {
  it('读屏名称是展开后的字，叉本身不念；点击回调', () => {
    const onClick = vi.fn()
    renderInShell(<DismissButton label="不再提醒" onClick={onClick} />)
    const button = screen.getByRole('button', { name: '不再提醒' })
    expect(button).toHaveClass('pm-dismiss')
    expect(button.querySelector('.pm-dismiss-label')).toHaveAttribute('aria-hidden', 'true')
    expect(button).not.toHaveAttribute('aria-disabled')
    fireEvent.click(button)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('unavailable：aria-disabled + 提示，仍可聚焦，点击被吞', () => {
    const onClick = vi.fn()
    renderInShell(<DismissButton label="不再提醒" unavailable="正在处理上一步" onClick={onClick} />)
    const button = screen.getByRole('button', { name: '不再提醒' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toHaveAttribute('title', '正在处理上一步')
    expect(button).toBeEnabled()
    fireEvent.click(button)
    expect(onClick).not.toHaveBeenCalled()
  })
})

describe('StatusMarker', () => {
  it('等你决定 = 琥珀圆点，良好 = 绿点，密钥 = 带「!」的红三角', () => {
    const { container } = renderInShell(<>
      <StatusMarker kind="pending" label="等你决定" />
      <StatusMarker kind="ok" />
      <StatusMarker kind="secret" label="有密钥要处理" />
    </>)
    expect(screen.getByRole('img', { name: '等你决定' })).toHaveClass('pm-marker--dot', 'pm-marker--pending')
    expect(container.querySelector('.pm-marker--ok')).toHaveAttribute('aria-hidden', 'true')
    const secret = screen.getByRole('img', { name: '有密钥要处理' })
    expect(secret.tagName.toLowerCase()).toBe('svg')
    expect(secret.querySelectorAll('path')).toHaveLength(2)
  })
})

describe('Chip', () => {
  it('结果 chip 带绿点；中性胶囊', () => {
    const { container } = renderInShell(<>
      <Chip variant="result">已按 A</Chip>
      <Chip variant="neutral">规划中</Chip>
    </>)
    expect(screen.getByText('已按 A').closest('.pm-chip')).toHaveClass('pm-chip', 'pm-chip--result')
    expect(screen.getByText('已按 A').closest('.pm-chip')!.querySelector('.pm-chip-dot')).not.toBeNull()
    expect(screen.getByText('规划中')).toHaveClass('pm-chip--neutral')
    expect(container.querySelectorAll('.pm-chip-dot')).toHaveLength(1)
  })
})

describe('HealthBanner', () => {
  it('标记 + 结论一行，体检时间一行，右边动作', () => {
    const { container } = renderInShell(
      <HealthBanner marker="pending" conclusion="有 2 处冲突等你决定" detail="上次体检：10 月 17 日" actions={<Button>立即体检</Button>} />,
    )
    const title = container.querySelector('.pm-banner-title')!
    expect(title).toHaveTextContent('有 2 处冲突等你决定')
    expect(title.querySelector('.pm-marker--pending')).not.toBeNull()
    expect(screen.getByText('上次体检：10 月 17 日')).toHaveClass('pm-banner-detail')
    expect(container.querySelector('.pm-banner-actions')).toContainElement(screen.getByRole('button', { name: '立即体检' }))
  })
})


describe('EmptyState', () => {
  it('首次：银藤底图标里是鲸尾线稿，鼠标移上去重播（重挂一次线稿）', () => {
    const { container } = renderInShell(<EmptyState variant="first" title="还没有记忆">记忆由 agent 在对话里写下。</EmptyState>)
    expect(screen.getByRole('status')).toHaveClass('pm-empty--first')
    expect(screen.getByText('还没有记忆')).toHaveClass('pm-empty-title')
    const before = container.querySelector('.pm-whale')!
    expect(before.querySelector('.pm-whale-tail')).not.toBeNull()
    expect(before.querySelectorAll('.pm-whale-ripple')).toHaveLength(2)
    expect(before.querySelectorAll('.pm-whale-drip')).toHaveLength(3)
    fireEvent.mouseEnter(container.querySelector('.pm-empty-icon')!)
    expect(container.querySelector('.pm-whale')).not.toBe(before)
  })

  it('日常：一句结论，没有鲸尾', () => {
    const { container } = renderInShell(<EmptyState variant="daily" title="待处理为空" />)
    expect(screen.getByRole('status')).toHaveClass('pm-empty--daily')
    expect(container.querySelector('.pm-whale')).toBeNull()
    expect(container.querySelector('.pm-empty-body')).toBeNull()
  })
})

describe('焦点环', () => {
  it('按钮与链接的焦点环对齐宿主令牌，自有控件不写 outline: none', () => {
    const { rules } = expandStyles(dshThemeCss + themeCss, { dark: false, accent: 'ella' })
    expect(rules.find(rule => rule.selector.endsWith(':focus-visible'))?.decls).toEqual([
      'outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))', 'outline-offset: 2px',
    ])
    expect(rules.find(rule => rule.selector.endsWith(':focus-visible'))?.selector).toContain('a[href]')
    for (const css of [themeCss, buttonCss]) expect(css).not.toMatch(/outline:\s*(none|0)/)
  })

  it('不可用的按钮被键盘聚焦时，整颗按钮不再变淡（否则焦点框跟着淡），只把按钮自己的文字、图标调淡，不另盖一层底色', () => {
    const focused = String.raw`\.pm-btn:is\(:disabled, \[aria-disabled='true'\]\):focus-visible:not\(\.pm-run--busy\)`
    const rule = (selector: string) => buttonCss.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
    // 恢复不透明，焦点框完整；文字按各变体自己的文字色调到四成，图标同样调淡
    expect(rule(focused)).toContain('opacity: 1;')
    expect(rule(focused)).toContain('-webkit-text-fill-color: color-mix(in srgb, currentColor 40%, transparent);')
    expect(rule(`${focused} svg`)).toContain('opacity: .4;')
    // 主按钮的深色底是它最显眼的部分，只把它自己的底色调到四成，和没聚焦时一样淡
    expect(rule(String.raw`\.pm-btn--primary:is\(:disabled, \[aria-disabled='true'\]\):focus-visible`)).toContain('background: color-mix(in srgb, var(--pm-text) 40%, transparent);')
    // 不再用伪元素盖色块：任何底色、任何变体上都不会多出一块面板底色
    expect(buttonCss).not.toMatch(/::after/)
    expect(buttonCss).not.toMatch(/position: relative/)
    // 不可用但没聚焦时照旧整体变淡
    expect(buttonCss).toMatch(/\.pm-btn:disabled, \.pm-btn\[aria-disabled='true'\] \{ opacity: \.4; cursor: default; \}/)
  })
})

describe('建议区与结果行', () => {
  it('建议区：加粗的「建议」开头，后面一段说明；冲突裁决写「说明」', () => {
    const { container } = renderInShell(<><AdviceNote>这条看起来对所有项目都适用。</AdviceNote><AdviceNote label="note">以基线为准会删掉这条记忆。</AdviceNote></>)
    const notes = [...container.querySelectorAll('.pm-advice')]
    expect(notes.map(n => n.querySelector('.pm-advice-label')!.textContent)).toEqual(['建议', '说明'])
    expect(notes[0]!.querySelector('.pm-advice-text')).toHaveTextContent('这条看起来对所有项目都适用。')
  })

  it('结果行：结果 chip、一句后果、撤销排成一行', () => {
    const { container } = renderInShell(<ResultLine chip="已提升为全局" undo={<button type="button">撤销</button>}>所有项目都会带入它。</ResultLine>)
    const line = container.querySelector('.pm-result-line')!
    expect([...line.children].map(c => c.textContent)).toEqual(['已提升为全局', '所有项目都会带入它。', '撤销'])
    expect(line.firstElementChild).toHaveClass('pm-chip--result')
  })

  it('结果 chip 写了很长的记忆名称：不超过一行宽，文字单行截断加省略号，圆点照旧在', () => {
    const { container } = renderInShell(<ResultLine chip="已保留「一条名字非常非常长的记忆，长到放不下一行」">按你的选择处理。</ResultLine>)
    const chip = container.querySelector('.pm-chip--result')!
    expect(chip.querySelector('.pm-chip-dot')).not.toBeNull()
    expect(chip.querySelector('.pm-chip-text')).toHaveTextContent('已保留「一条名字非常非常长的记忆，长到放不下一行」')
    expect(chipCss).toMatch(/\.pm-chip \{[^}]*max-width: 100%;/)
    expect(chipCss).toMatch(/\.pm-chip-text \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/)
  })

  it('名称是一长串没有断点的英文：说明和结果正文可以在任意处断行，不撑出窄栏；结果正文有基准宽，chip 占得太宽时整段折到 chip 下一行，不挤成细条', () => {
    expect(adviceCss).toMatch(/\.pm-advice-text, \.pm-result-text \{[^}]*overflow-wrap: anywhere;/)
    expect(adviceCss).toMatch(/\.pm-result-text \{[^}]*flex: 1 1 12em;/)
    expect(adviceCss).toMatch(/\.pm-result-line \{[^}]*flex-wrap: wrap;/)
  })

  it('建议区靠开头的图标认出来，不画细线：建议是灯泡、说明是信息图标；结果行靠结果 chip，也不画线', () => {
    const { container } = renderInShell(<>
      <AdviceNote>提升后所有项目都会带入它。</AdviceNote>
      <AdviceNote label="note">以 A 为准会删掉 B。</AdviceNote>
      <ResultLine chip="已按 A">B 已删除。</ResultLine>
    </>)
    const icons = [...container.querySelectorAll('.pm-advice')].map(n => n.firstElementChild!)
    expect(icons.map(i => i.tagName.toLowerCase())).toEqual(['svg', 'svg'])
    const info = renderToStaticMarkup(<Icon name="info" />).replace(/^<svg[^>]*>|<\/svg>$/g, '')
    // 宿主图标集里没有灯泡，按同一规格自己画的
    expect(icons[0]).toHaveAttribute('viewBox', '0 0 16 16')
    expect(icons[0]!.innerHTML).not.toBe(info)
    expect(icons[1]!.innerHTML).toBe(info)
    expect(container.querySelector('.pm-result-line svg')).toBeNull()
    expect(adviceCss).not.toMatch(/border/)
  })
})
