// 写要求区：提问行的样式类；由调用方控制的按下状态（没有模板的项也能显示按下）。
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { BATCH_INTENTS, RAISE_CONFLICT_INTENT } from '../library/intents.ts'
import { renderInShell } from '../test-utils.tsx'
import { RequestBox } from './model-edit.tsx'

function Box({ pressed, onTemplate, onPick, unavailable }: { pressed?: string | undefined; onTemplate?: (id: string) => void; onPick?: (id: string) => void; unavailable?: string }) {
  const [value, setValue] = useState('')
  return (
    <RequestBox
      id="t"
      label="想怎么处理这几条？"
      value={value}
      onChange={setValue}
      intents={[RAISE_CONFLICT_INTENT, ...BATCH_INTENTS]}
      onPick={onPick}
      unavailable={unavailable}
      selection={onTemplate === undefined ? undefined : { pressed, onTemplate }}
    />
  )
}
const intent = (name: string) => screen.getByRole('button', { name })
// 带模板的项不是开关，不带 aria-pressed；最近填过的那一项只在样式上标出
const picked = (name: string) => {
  expect(intent(name)).not.toHaveAttribute('aria-pressed')
  return intent(name).classList.contains('pm-intent--picked')
}

describe('写要求区', () => {
  it('提问行用单独的样式类，不用编辑表单字段标签那个类', () => {
    renderInShell(<Box />)
    const label = screen.getByText('想怎么处理这几条？')
    expect(label).toHaveClass('pm-request-label')
    expect(label).not.toHaveClass('pm-edit-label')
  })

  it('不给按下状态时照旧：没有模板的项没有按下状态，点了交给 onPick；带模板的点了填框、标成选中', () => {
    const onPick = vi.fn()
    renderInShell(<Box onPick={onPick} />)
    expect(intent('这两条互相矛盾')).not.toHaveAttribute('aria-pressed')
    fireEvent.click(intent('这两条互相矛盾'))
    expect(onPick).toHaveBeenCalledWith('conflict')
    fireEvent.click(intent('合并重复'))
    expect(picked('合并重复')).toBe(true)
  })

  it('给了按下状态：没有模板的项按 pressed 显示按下；这时带模板的项都不标选中', () => {
    const { rerender } = renderInShell(<Box pressed={undefined} onTemplate={() => {}} />)
    fireEvent.click(intent('合并重复'))
    expect(picked('合并重复')).toBe(true)
    expect(intent('这两条互相矛盾')).toHaveAttribute('aria-pressed', 'false')
    rerender(<Box pressed="conflict" onTemplate={() => {}} />)
    expect(intent('这两条互相矛盾')).toHaveAttribute('aria-pressed', 'true')
    expect(picked('合并重复')).toBe(false)
  })

  it('给了按下状态时点带模板的项：先告诉调用方，再照旧填模板', () => {
    const order: string[] = []
    const onTemplate = vi.fn((id: string) => { order.push(`template:${id}:${(screen.getByRole('textbox') as HTMLTextAreaElement).value}`) })
    renderInShell(<Box pressed="conflict" onTemplate={onTemplate} />)
    fireEvent.click(intent('合并重复'))
    expect(order).toEqual(['template:dedupe:'])
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).not.toBe('')
  })

  it('带模板的项可用时读屏描述是填框说明，不可用时换成不可用的原因', () => {
    const { rerender } = renderInShell(<Box />)
    expect(intent('合并重复')).toHaveAccessibleDescription('点了把这句填进要求框')
    rerender(<Box unavailable="正在处理…" />)
    expect(intent('合并重复')).toHaveAttribute('aria-disabled', 'true')
    expect(intent('合并重复')).toHaveAccessibleDescription('正在处理…')
  })
})
