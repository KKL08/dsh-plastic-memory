// 写要求区：提问行的样式类；由调用方控制的按下状态（没有模板的项也能显示按下）。
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { BATCH_INTENTS, RAISE_CONFLICT_INTENT } from '../library/intents.ts'
import { renderInShell } from '../test-utils.tsx'
import { RequestBox } from './model-edit.tsx'

function Box({ pressed, onTemplate, onPick }: { pressed?: string | undefined; onTemplate?: (id: string) => void; onPick?: (id: string) => void }) {
  const [value, setValue] = useState('')
  return (
    <RequestBox
      id="t"
      label="想怎么处理这几条？"
      value={value}
      onChange={setValue}
      intents={[RAISE_CONFLICT_INTENT, ...BATCH_INTENTS]}
      onPick={onPick}
      selection={onTemplate === undefined ? undefined : { pressed, onTemplate }}
    />
  )
}
const intent = (name: string) => screen.getByRole('button', { name })

describe('写要求区', () => {
  it('提问行用单独的样式类，不用编辑表单字段标签那个类', () => {
    renderInShell(<Box />)
    const label = screen.getByText('想怎么处理这几条？')
    expect(label).toHaveClass('pm-request-label')
    expect(label).not.toHaveClass('pm-edit-label')
  })

  it('不给按下状态时照旧：没有模板的项没有按下状态，点了交给 onPick；带模板的点了填框、显示按下', () => {
    const onPick = vi.fn()
    renderInShell(<Box onPick={onPick} />)
    expect(intent('这两条互相矛盾')).not.toHaveAttribute('aria-pressed')
    fireEvent.click(intent('这两条互相矛盾'))
    expect(onPick).toHaveBeenCalledWith('conflict')
    fireEvent.click(intent('合并重复'))
    expect(intent('合并重复')).toHaveAttribute('aria-pressed', 'true')
  })

  it('给了按下状态：没有模板的项按 pressed 显示按下；这时带模板的项都不显示按下', () => {
    const { rerender } = renderInShell(<Box pressed={undefined} onTemplate={() => {}} />)
    fireEvent.click(intent('合并重复'))
    expect(intent('合并重复')).toHaveAttribute('aria-pressed', 'true')
    expect(intent('这两条互相矛盾')).toHaveAttribute('aria-pressed', 'false')
    rerender(<Box pressed="conflict" onTemplate={() => {}} />)
    expect(intent('这两条互相矛盾')).toHaveAttribute('aria-pressed', 'true')
    expect(intent('合并重复')).toHaveAttribute('aria-pressed', 'false')
  })

  it('给了按下状态时点带模板的项：先告诉调用方，再照旧填模板', () => {
    const order: string[] = []
    const onTemplate = vi.fn((id: string) => { order.push(`template:${id}:${(screen.getByRole('textbox') as HTMLTextAreaElement).value}`) })
    renderInShell(<Box pressed="conflict" onTemplate={onTemplate} />)
    fireEvent.click(intent('合并重复'))
    expect(order).toEqual(['template:dedupe:'])
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).not.toBe('')
  })
})
