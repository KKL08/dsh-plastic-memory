// 设置页的居中弹层：aria-modal 弹层把键盘焦点关在里面，Esc 关闭，关闭后焦点回到打开它的按钮。步进器置灰时数值一起降色。
// 设置项名称后的「i」：点击、悬停打开，再点、点外面、Esc、Tab 关闭，Esc 后焦点回按钮；出卡左右挪回、下方放不下翻到上方。
import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { renderInShell } from '../test-utils.tsx'
import { controlsCss, Dialog, InfoPopover, Stepper } from './controls.tsx'

function Harness() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" onClick={() => { setOpen(true) }}>打开</button>
      <button type="button">弹层外</button>
      {open
        ? (
          <Dialog title="添加类型" closeLabel="关闭" onClose={() => { setOpen(false) }} footer={<button type="button">确定</button>}>
            <input aria-label="名称" />
          </Dialog>
        )
        : null}
    </>
  )
}

function openDialog() {
  renderInShell(<Harness />)
  const opener = screen.getByRole('button', { name: '打开' })
  opener.focus()
  fireEvent.click(opener)
  return { opener, dialog: screen.getByRole('dialog', { name: '添加类型' }) }
}

describe('Dialog', () => {
  it('打开时焦点在弹层里', () => {
    openDialog()
    expect(screen.getByLabelText('名称')).toHaveFocus()
  })

  it('Tab 到最后一个控件后回到第一个，Shift+Tab 从第一个回到最后一个，不离开弹层', () => {
    openDialog()
    const first = screen.getByRole('button', { name: '关闭' })
    const last = screen.getByRole('button', { name: '确定' })
    last.focus()
    fireEvent.keyDown(last, { key: 'Tab' })
    expect(first).toHaveFocus()
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true })
    expect(last).toHaveFocus()
  })

  it('焦点跑到弹层外时，Tab 把它拉回弹层', () => {
    openDialog()
    const outside = screen.getByRole('button', { name: '弹层外' })
    outside.focus()
    fireEvent.keyDown(outside, { key: 'Tab' })
    expect(screen.getByRole('button', { name: '关闭' })).toHaveFocus()
  })

  it('Esc 关闭，焦点回到打开它的按钮', () => {
    const { opener } = openDialog()
    fireEvent.keyDown(screen.getByLabelText('名称'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opener).toHaveFocus()
  })
})

describe('Stepper', () => {
  it('置灰时中间的数值和两侧按钮一起降成次级色', () => {
    const step = (disabled: boolean) => (
      <Stepper labelledBy="l" value="5 段" lessLabel="少" moreLabel="多" canLess canMore disabled={disabled} onStep={() => {}} />
    )
    const { rerender } = renderInShell(step(true))
    expect(screen.getByRole('group')).toHaveClass('pm-stepper--disabled')
    expect(controlsCss).toMatch(/\.pm-stepper--disabled \.pm-stepper-value \{[^}]*color: var\(--pm-text-3\)/)
    rerender(step(false))
    expect(screen.getByRole('group')).not.toHaveClass('pm-stepper--disabled')
  })
})

describe('InfoPopover', () => {
  const POP = '旧有记忆作为历史版本存储归档。'
  const show = () => {
    renderInShell(<div className="pm-group-card"><div className="pm-setting"><span>历史版本<InfoPopover label="关于历史版本">{POP}</InfoPopover></span><p className="pm-setting-hint">说明。</p></div><button type="button">别处</button></div>)
    return screen.getByRole('button', { name: '关于历史版本' })
  }

  it('点「i」打开弹出、再点关上；按钮的 aria-expanded 跟着变', () => {
    const button = show()
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(POP)).toBeNull()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(POP)).toBeInTheDocument()
    fireEvent.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(POP)).toBeNull()
  })

  it('点外面关上', () => {
    const button = show()
    fireEvent.click(button)
    fireEvent.pointerDown(screen.getByRole('button', { name: '别处' }))
    expect(screen.queryByText(POP)).toBeNull()
  })

  it('Esc 关上，焦点回到「i」', () => {
    const button = show()
    fireEvent.click(button)
    screen.getByRole('button', { name: '别处' }).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByText(POP)).toBeNull()
    expect(button).toHaveFocus()
  })

  it('鼠标停在「i」上 300ms 打开，不到 300ms 移开不打开；悬停打开的移开就收起', () => {
    vi.useFakeTimers()
    const button = show()
    fireEvent.mouseEnter(button)
    act(() => { vi.advanceTimersByTime(299) })
    expect(screen.queryByText(POP)).toBeNull()
    fireEvent.mouseLeave(button)
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.queryByText(POP)).toBeNull()
    fireEvent.mouseEnter(button)
    act(() => { vi.advanceTimersByTime(300) })
    expect(screen.getByText(POP)).toBeInTheDocument()
    expect(button).toHaveAttribute('aria-expanded', 'true')
    fireEvent.mouseLeave(button)
    expect(screen.queryByText(POP)).toBeNull()
  })

  it('悬停打开后点一下钉住，移开也不收；再点才关', () => {
    vi.useFakeTimers()
    const button = show()
    fireEvent.mouseEnter(button)
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.click(button)
    fireEvent.mouseLeave(button)
    expect(screen.getByText(POP)).toBeInTheDocument()
    fireEvent.click(button)
    expect(screen.queryByText(POP)).toBeNull()
  })

  it('悬停打开时按 Esc 关上，焦点留在原处，不拉到「i」上', () => {
    vi.useFakeTimers()
    const button = show()
    const elsewhere = screen.getByRole('button', { name: '别处' })
    elsewhere.focus()
    fireEvent.mouseEnter(button)
    act(() => { vi.advanceTimersByTime(300) })
    fireEvent.keyDown(elsewhere, { key: 'Escape' })
    expect(screen.queryByText(POP)).toBeNull()
    expect(elsewhere).toHaveFocus()
  })

  it('钉住后按 Tab 离开就关上；之后在别处按 Esc，焦点不再被拉回「i」', () => {
    const button = show()
    button.focus()
    fireEvent.click(button)
    fireEvent.keyDown(button, { key: 'Tab' })
    expect(screen.queryByText(POP)).toBeNull()
    expect(button).toHaveAttribute('aria-expanded', 'false')
    const elsewhere = screen.getByRole('button', { name: '别处' })
    elsewhere.focus()
    fireEvent.keyDown(elsewhere, { key: 'Escape' })
    expect(elsewhere).toHaveFocus()
  })

  /**
   * jsdom 不排版：按类名给卡、「i」、弹出报位置（窗口高 jsdom 缺省 768），看弹出挪到哪。
   * pop 是弹出在 CSS 默认位置（按钮正下方 4px、左缘对齐按钮）时的位置；rowTop 是「i」所在设置项的上边，缺省和按钮上边齐平。
   */
  const layout = ({ card, button, pop, rowTop = button[1] }: { card: [number, number]; button: [number, number]; pop: [number, number]; rowTop?: number }) => {
    const rect = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.classList.contains('pm-group-card')) return rect(card[0], 0, card[1] - card[0], 2000)
      if (this.classList.contains('pm-setting')) return rect(card[0] + 16, rowTop, card[1] - card[0] - 32, button[1] + 20 - rowTop)
      if (this.classList.contains('pm-info-btn')) return rect(button[0], button[1], 20, 20)
      if (this.classList.contains('pm-info-pop')) return rect(pop[0], button[1] + 24, 300, pop[1])
      return rect(0, 0, 0, 0)
    })
  }
  const openAt = (geometry: Parameters<typeof layout>[0]) => {
    layout(geometry)
    fireEvent.click(show())
    return document.querySelector<HTMLElement>('.pm-info-pop')!
  }

  it('弹出右边出了卡：往左挪回卡里，离卡右边 8px；没出卡不挪', () => {
    expect(openAt({ card: [0, 400], button: [300, 100], pop: [300, 100] }).style.left).toBe('-208px')
    cleanup()
    expect(openAt({ card: [0, 700], button: [300, 100], pop: [300, 100] }).style.left).toBe('')
  })

  it('弹出左边出了卡：往右挪回卡里，离卡左边 8px', () => {
    expect(openAt({ card: [100, 800], button: [90, 100], pop: [90, 100] }).style.left).toBe('18px')
  })

  it('下方到窗口底边放不下、上方放得下：翻到「i」上方；下方放得下或上方也放不下时照旧往下开', () => {
    expect(openAt({ card: [0, 800], button: [100, 660], pop: [100, 100] })).toHaveAttribute('data-side', 'top')
    cleanup()
    expect(openAt({ card: [0, 800], button: [100, 300], pop: [100, 100] })).not.toHaveAttribute('data-side')
    cleanup()
    expect(openAt({ card: [0, 800], button: [100, 60], pop: [100, 700] })).not.toHaveAttribute('data-side')
    expect(controlsCss).toMatch(/\.pm-info-pop\[data-side='top'\] \{[^}]*bottom: calc\(100% \+ 4px \+ var\(--pm-info-lift, 0px\)\)/)
  })

  it('翻到上方时落在整个设置项的上方：抬过按钮上面这一项的标签和控件，不盖住本行；照整项算上方放不下时照旧往下开', () => {
    // 「i」在设置项里离项的上边 60px（上面是标签和控件）：弹出底边从按钮上方再抬 60px，落到项的上边之上
    const pop = openAt({ card: [0, 800], button: [100, 660], pop: [100, 100], rowTop: 600 })
    expect(pop).toHaveAttribute('data-side', 'top')
    expect(pop.style.getPropertyValue('--pm-info-lift')).toBe('60px')
    expect(controlsCss).toMatch(/\.pm-info-pop\[data-side='top'\] \{[^}]*bottom: calc\(100% \+ 4px \+ var\(--pm-info-lift, 0px\)\)/)
    cleanup()
    // 按钮上方放得下、整项上方放不下：不翻上去盖住本行，照旧往下开
    expect(openAt({ card: [0, 800], button: [100, 700], pop: [100, 100], rowTop: 50 })).not.toHaveAttribute('data-side')
  })

  it('往下开会压到折到说明下面的控件：上方放得下就翻上去；控件在行右端、压不到时照旧往下开', () => {
    const withControl = (left: number, top: number, buttonTop: number) => {
      layout({ card: [0, 800], button: [100, buttonTop], pop: [100, 100] })
      const button = show()
      const control = document.createElement('div')
      control.className = 'pm-setting-control'
      control.getBoundingClientRect = () => ({ left, top, right: left + 300, bottom: top + 36, width: 300, height: 36, x: left, y: top, toJSON: () => ({}) })
      button.closest('.pm-setting')!.append(control)
      fireEvent.click(button)
      return document.querySelector<HTMLElement>('.pm-info-pop')!
    }
    expect(withControl(16, 330, 300)).toHaveAttribute('data-side', 'top')
    cleanup()
    expect(withControl(480, 290, 300)).not.toHaveAttribute('data-side')
    cleanup()
    expect(withControl(16, 90, 60)).not.toHaveAttribute('data-side')
  })

  it('往下开时落在这一项的说明下面，不盖住说明；算上说明的高度放不下就翻到上方', () => {
    const withHint = (buttonTop: number) => {
      layout({ card: [0, 800], button: [100, buttonTop], pop: [100, 60] })
      const button = show()
      const hint = button.closest('.pm-setting')!.querySelector('.pm-setting-hint')!
      hint.getBoundingClientRect = () => ({ left: 16, top: buttonTop + 22, right: 400, bottom: buttonTop + 40, width: 384, height: 18, x: 16, y: buttonTop + 22, toJSON: () => ({}) })
      fireEvent.click(button)
      return document.querySelector<HTMLElement>('.pm-info-pop')!
    }
    // 按钮高 20，说明的下边比按钮的下边低 20
    const pop = withHint(300)
    expect(pop.style.getPropertyValue('--pm-info-drop')).toBe('20px')
    expect(pop).not.toHaveAttribute('data-side')
    expect(controlsCss).toMatch(/\.pm-info-pop \{[^}]*top: calc\(100% \+ 4px \+ var\(--pm-info-drop, 0px\)\)/)
    cleanup()
    // 窗口高 768：弹出下边不算说明是 744，放得下；算上是 764，离底边不到 12px
    expect(withHint(660)).toHaveAttribute('data-side', 'top')
  })

  it('说明下面还有状态行（没有可用模型）：弹出落在整段文字下面，状态行也不盖住', () => {
    layout({ card: [0, 800], button: [100, 300], pop: [100, 60] })
    const button = show()
    const hint = button.closest('.pm-setting')!.querySelector('.pm-setting-hint')!
    const bottomAt = (el: Element, bottom: number) => { el.getBoundingClientRect = () => ({ left: 16, top: 300, right: 400, bottom, width: 384, height: bottom - 300, x: 16, y: 300, toJSON: () => ({}) }) }
    bottomAt(hint, 340)
    const text = document.createElement('div')
    text.className = 'pm-setting-text'
    bottomAt(text, 380)
    hint.replaceWith(text)
    text.append(hint)
    fireEvent.click(button)
    // 按钮的下边在 320，整段文字的下边在 380
    expect(document.querySelector<HTMLElement>('.pm-info-pop')!.style.getPropertyValue('--pm-info-drop')).toBe('60px')
  })

  it('样式：弹出从说明下面往下开、宽 300px；按钮 20×20', () => {
    expect(controlsCss).toMatch(/\.pm-info-pop \{[^}]*top: calc\(100% \+ \d+px/)
    expect(controlsCss).toMatch(/\.pm-info-pop \{[^}]*width: 300px/)
    expect(controlsCss).toMatch(/\.pm-info-btn \{[^}]*width: 20px; height: 20px/)
  })
})
