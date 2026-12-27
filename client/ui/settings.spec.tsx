// 对齐宿主的设置结构与分段控件，加分组卡片。
import { describe, expect, it, vi } from 'vitest'
import { fireEvent, screen } from '@testing-library/react'
import { SegmentedControl, SegmentedTabs } from './Segmented.tsx'
import { SettingsCard, SettingsForm, SettingsHinted, SettingsItem, SettingsMore, SettingsSection, SettingsSwitchItem, settingsCss, type SettingsFormState } from './Settings.tsx'
import { renderInShell } from '../test-utils.tsx'

const state = (patch: Partial<SettingsFormState> = {}): SettingsFormState => ({
  available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false, ...patch,
})

describe('SettingsForm', () => {
  it('没有改动时保存置灰；有改动可保存；保存中换文案', () => {
    const onSave = vi.fn()
    const { rerender } = renderInShell(<SettingsForm state={state()} onSave={onSave} onDiscard={() => {}}><span>控件</span></SettingsForm>)
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
    rerender(<SettingsForm state={state({ dirty: true })} onSave={onSave} onDiscard={() => {}}><span>控件</span></SettingsForm>)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onSave).toHaveBeenCalledTimes(1)
    rerender(<SettingsForm state={state({ dirty: true, saving: true })} onSave={onSave} onDiscard={() => {}}><span>控件</span></SettingsForm>)
    expect(screen.getByRole('button', { name: '正在保存…' })).toBeDisabled()
  })

  it('只读提示、保存失败提示、宿主不服务时只显示一行', () => {
    const { rerender } = renderInShell(<SettingsForm state={state({ writable: false, failed: true })} onSave={() => {}} onDiscard={() => {}}><span>控件</span></SettingsForm>)
    expect(screen.getByText('当前配置是只读的，改不了。')).toBeInTheDocument()
    expect(screen.getByText('没有保存成功，再试一次。')).toBeInTheDocument()
    rerender(<SettingsForm state={state({ available: false })} onSave={() => {}} onDiscard={() => {}}><span>控件</span></SettingsForm>)
    expect(screen.getByRole('status')).toHaveTextContent('DeepSeek Harness 暂时没有提供这份配置。')
    expect(screen.queryByText('控件')).toBeNull()
  })

  it.each([48, 0])('保存行贴着滚动区底边：滚动区底部内边距是 %ipx 时正好抵掉', (padding) => {
    const page = (isAvailable: boolean) => (
      <div style={{ overflowY: 'auto', paddingBottom: padding }}>
        <SettingsForm state={state({ available: isAvailable })} onSave={() => {}} onDiscard={() => {}}><span /></SettingsForm>
      </div>
    )
    // 宿主稍后才给出配置时，保存行也是那时才画出来
    const { rerender } = renderInShell(page(false))
    rerender(page(true))
    const footer = screen.getByRole('button', { name: '保存' }).closest<HTMLElement>('.pm-form-footer')!
    expect(padding + Number.parseFloat(footer.style.bottom)).toBe(0)
  })

  it('卸载时丢弃暂存改动', () => {
    const onDiscard = vi.fn()
    const { unmount } = renderInShell(<SettingsForm state={state()} onSave={() => {}} onDiscard={onDiscard}><span /></SettingsForm>)
    unmount()
    expect(onDiscard).toHaveBeenCalledTimes(1)
  })
})

describe('SettingsSection', () => {
  it('小节标题和一句说明在卡片外，卡片里每项一行；标题后的小标签念在标题里；卡下没有脚注', () => {
    const { container } = renderInShell(
      <SettingsSection title="带入" description="对话开始时给。" badge={<span>实验性</span>}>
        <SettingsItem label="上限" hint="默认 4,000。" htmlFor="budget"><input id="budget" /></SettingsItem>
        <SettingsItem label="超出上限时"><span /></SettingsItem>
      </SettingsSection>,
    )
    const title = screen.getByRole('heading', { name: '带入 实验性' })
    const card = container.querySelector('.pm-group-card')!
    expect(card.contains(title)).toBe(false)
    expect(card.contains(screen.getByText('对话开始时给。'))).toBe(false)
    expect(screen.getByRole('region', { name: '带入 实验性' }).lastElementChild).toBe(card)
    expect(settingsCss).not.toContain('pm-sec-foot')
    expect(container.querySelectorAll('.pm-group-card > .pm-setting')).toHaveLength(2)
    expect(screen.getByLabelText('上限')).toBeInTheDocument()
    expect(screen.getByText('默认 4,000。')).toHaveClass('pm-setting-hint')
  })

  it('一项的行尾动作放在项名那一行，带着这一项的说明', () => {
    renderInShell(
      <SettingsCard>
        <SettingsItem label="记录库" hint="本机的一份副本。" action={<SettingsHinted>{hintId => <button type="button" aria-describedby={hintId}>删除…</button>}</SettingsHinted>}>
          <p>状态：已建好</p>
        </SettingsItem>
      </SettingsCard>,
    )
    const button = screen.getByRole('button', { name: '删除…' })
    const row = button.closest('.pm-setting-row')!
    expect(row).toContainElement(screen.getByText('记录库'))
    expect(row).not.toContainElement(screen.getByText('状态：已建好'))
    expect(button).toHaveAccessibleDescription('本机的一份副本。')
  })

  it('开关一项：标签和开关关联，标签后的小标签不进开关的名字；子项缩进', () => {
    renderInShell(
      <SettingsCard>
        <SettingsSwitchItem label="扩查" htmlFor="x" hint="说明" badge={<span>实验性</span>}><button id="x" role="switch" aria-checked="true" /></SettingsSwitchItem>
        <SettingsItem label="扩查用的模型" sub><span /></SettingsItem>
      </SettingsCard>,
    )
    expect(screen.getByRole('switch', { name: '扩查' })).toBeInTheDocument()
    expect(screen.getByText('扩查用的模型').closest('.pm-setting')).toHaveClass('pm-setting--sub')
  })
})

describe('SettingsMore', () => {
  const row = () => screen.getByRole('button', { name: '接口和模型' })

  it('不给可选属性时自己管展开：默认收起，说明不随展开变，没有红字', () => {
    renderInShell(<SettingsMore label="接口和模型" description="里面有哪几项" edited={0}><span>里面的项</span></SettingsMore>)
    expect(row()).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(row())
    expect(row()).toHaveAttribute('aria-expanded', 'true')
    expect(row()).toHaveAccessibleDescription('里面有哪几项')
    expect(row().querySelector('.pm-input-invalid')).toBeNull()
  })

  it('展开由外面管：点了只通知，外面改了才变；展开后换说明、收起红字，读屏描述跟着变', () => {
    const onOpenChange = vi.fn()
    const more = (isOpen: boolean) => (
      <SettingsMore label="接口和模型" description="emb" openDescription="展开后的说明" problem="上次失败：连不上。" edited={0} isOpen={isOpen} onOpenChange={onOpenChange}>
        <span>里面的项</span>
      </SettingsMore>
    )
    const { rerender } = renderInShell(more(false))
    expect(row()).toHaveAccessibleDescription('emb 上次失败：连不上。')
    expect(screen.getByText('上次失败：连不上。')).toHaveClass('pm-input-invalid')
    fireEvent.click(row())
    expect(onOpenChange).toHaveBeenLastCalledWith(true)
    expect(row()).toHaveAttribute('aria-expanded', 'false')
    rerender(more(true))
    expect(row()).toHaveAttribute('aria-expanded', 'true')
    expect(row()).toHaveAccessibleDescription('展开后的说明')
    expect(screen.queryByText('上次失败：连不上。')).toBeNull()
    fireEvent.click(row())
    expect(onOpenChange).toHaveBeenLastCalledWith(false)
  })
})

describe('SegmentedControl', () => {
  const options = [{ value: 'relaxed', label: '自动放宽' }, { value: 'strict', label: '严格按上限' }] as const

  it('受控 tablist：点未选中项回调，方向键走到下一项', () => {
    const onChange = vi.fn()
    renderInShell(<SegmentedControl id="overflow" label="超出上限时" value="relaxed" options={options} onChange={onChange} />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs[0]).toHaveAttribute('aria-selected', 'true')
    expect(tabs[0]).toHaveAttribute('id', 'overflow-relaxed')
    expect(tabs[0]).toHaveAttribute('aria-controls', 'overflow-relaxed-panel')
    fireEvent.click(tabs[0]!)
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.click(tabs[1]!)
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    expect(onChange.mock.calls).toEqual([['strict'], ['strict']])
  })

  const three = [{ value: 'all', label: '全部保留' }, { value: 'thinned', label: '定期精简' }, { value: 'recent', label: '只留最近' }] as const

  it('一项都没选（值认不出）：方向键从焦点所在项算起，左回绕到最后一项、右到下一项；Home、End 照常', () => {
    const onChange = vi.fn()
    renderInShell(<SegmentedControl id="history" label="历史版本" value={'forever' as never} options={three} onChange={onChange} />)
    const tabs = screen.getAllByRole('tab')
    expect(tabs.map(t => t.getAttribute('aria-selected'))).toEqual(['false', 'false', 'false'])
    expect(tabs[0]).toHaveAttribute('tabindex', '0')
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowLeft' })
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowUp' })
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowDown' })
    fireEvent.keyDown(tabs[1]!, { key: 'ArrowRight' })
    fireEvent.keyDown(tabs[2]!, { key: 'ArrowRight' })
    fireEvent.keyDown(tabs[0]!, { key: 'Home' })
    fireEvent.keyDown(tabs[0]!, { key: 'End' })
    expect(onChange.mock.calls).toEqual([['recent'], ['thinned'], ['recent'], ['thinned'], ['recent'], ['all'], ['all'], ['recent']])
  })

  it('有选中项时方向键照旧从选中项算起（不管按键落在哪一项上）', () => {
    const onChange = vi.fn()
    renderInShell(<SegmentedControl id="history" label="历史版本" value="thinned" options={three} onChange={onChange} />)
    const tabs = screen.getAllByRole('tab')
    fireEvent.keyDown(tabs[1]!, { key: 'ArrowLeft' })
    fireEvent.keyDown(tabs[1]!, { key: 'ArrowRight' })
    fireEvent.keyDown(tabs[0]!, { key: 'ArrowRight' })
    fireEvent.keyDown(tabs[2]!, { key: 'ArrowLeft' })
    expect(onChange.mock.calls).toEqual([['all'], ['recent'], ['recent'], ['all']])
  })
})

describe('SegmentedTabs', () => {
  it('只有选中项是 tab 停靠点；End 跳到最后一项', () => {
    const onChange = vi.fn()
    const items = [
      { value: 'a', label: '待处理', id: 't-a', panelId: 'p-a' },
      { value: 'b', label: '健康', id: 't-b', panelId: 'p-b' },
    ] as const
    renderInShell(<SegmentedTabs label="记忆视图" items={items} value="a" onChange={onChange} />)
    expect(screen.getByRole('tablist', { name: '记忆视图' })).toBeInTheDocument()
    const [first, second] = screen.getAllByRole('tab')
    expect(first).toHaveAttribute('tabindex', '0')
    expect(second).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(first!, { key: 'End' })
    expect(onChange).toHaveBeenCalledWith('b')
  })
})
