// 插件设置页：四个标签页各自的渲染、revision 冻结与冲突提示、非法值、配置文件关掉体检时置灰、状态卡。场景与类型见 Scenes.spec.tsx。
import { describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CheckupView, HealthView, LibraryView, MemoryCommand, MemoryCommandResult, ModelChoices, ModelSelection, PendingView } from '../../../../src/gui/contract.ts'
import { createFakeGateway } from '../../../gateway.fake.ts'
import type { ViewState } from '../../../gateway.ts'
import { createHostGateway } from '../gateway-dsh.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en, zh } from '../../../locales.ts'
import { fakeHostContext, gatewayWithViews, memory, NOW, renderInShell } from '../../../test-utils.tsx'
import { checkupView, healthLayer, healthView, libraryView, pendingView, projectSwitch } from '../../../test-views.ts'
import { createNavStore } from '../../../nav.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'
import { summarize } from './StatusCard.tsx'
import { clickDialogSave, clickSave, confirmLines, save, saveDialog } from './test-settings.tsx'

const t = createTranslator(zh)

const library = (count: number, memoryRoot = '/home/me/.dsh/memories'): LibraryView => libraryView({
  memoryRoot,
  layers: [{ layer: { kind: 'global' }, items: Array.from({ length: count }, (_, i) => memory({ id: `m${i}` })) }],
})
const health = (lastCheckupAt: number | null): HealthView => healthView({ layers: [healthLayer({ totalMemories: 1, score: 90, lastCheckupAt })] })
const pending = (items: PendingView['items'] = []): PendingView => pendingView({ items })

function setup(opts: { value?: Record<string, unknown>; views?: boolean; writable?: boolean } = {}) {
  const form = createFakeConfigForm({ ...(opts.value ? { value: opts.value } : {}), ...(opts.writable === false ? { writable: false } : {}) })
  const gateway = createFakeGateway(opts.views === false ? {} : { views: { pending: pending(), health: health(NOW), library: library(3) } })
  const onOpen = vi.fn()
  const view = renderInShell(<SettingsPage form={form} onOpenMemoryPage={onOpen} now={NOW} />, gateway)
  return { form, onOpen, ...view }
}

const section = (patch: Record<string, unknown>) => ({ ...structuredClone(DEFAULT_SECTION), ...patch })
const tab = (group: string, name: string) => within(screen.getByRole('tablist', { name: group })).getByRole('tab', { name })
const radio = (name: string) => screen.getByRole('radio', { name })
/** 点页内顶部的标签换页（标签名后面可能带着未保存的小圆点）。 */
const open = (name: string) => { fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: new RegExp(`^${name}`) })) }

describe('四个标签页的渲染', () => {
  it('记什么：场景、记忆类型各一张列表，页面上不写当前场景的说明', () => {
    setup({ value: section({ template: 'office', customTypes: { 'domain-term': { label: '术语', description: 'd', whenToSave: 'w', recall: 'search', decayDays: null, governancePriority: 'medium' } } }) })
    expect(screen.getByRole('tab', { name: '记什么' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('heading', { name: '场景' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: '记忆类型' })).toBeInTheDocument()
    expect(radio('办公')).toBeChecked()
    expect(radio('编码')).not.toBeChecked()
    expect(radio('通用')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '编辑 术语' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '管理 ›' })).toBeNull()
    expect(screen.queryByText(/^当前：/)).toBeNull()
  })

  it('「记什么」一页一张卡，场景和记忆类型都在这张卡里，不再分小节', () => {
    setup()
    const what = screen.getByRole('tabpanel', { name: '记什么' })
    const cards = what.querySelectorAll(':scope > .pm-group-card')
    expect(cards).toHaveLength(1)
    expect(what.querySelector('.pm-sec')).toBeNull()
    const card = cards[0] as HTMLElement
    expect(within(card).getByRole('heading', { name: '场景' })).toBeInTheDocument()
    expect(within(card).getByRole('heading', { name: '记忆类型' })).toBeInTheDocument()
    expect(within(card).getByRole('radiogroup', { name: '场景' })).toBeInTheDocument()
  })

  it('怎么用：上限数字、超出上限两种模式的说明、溯源三档', () => {
    setup({ value: section({ snapshotTokenBudget: 6000, snapshotOverflow: 'strict', evidenceLookup: 'active' }) })
    open('怎么用')
    expect(screen.getByLabelText('带入上限（token）')).toHaveValue('6000')
    expect(screen.getByText('每次对话开头自动带入的记忆最多用多少 token。')).toBeInTheDocument()
    expect(tab('超出上限时', '严格按上限')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: '关于超出上限时' }))
    expect(screen.getByText(/自动放宽：超出的照常带入/)).toBeInTheDocument()
    expect(screen.getByText(/严格按上限：超出的不带入/)).toBeInTheDocument()
    expect(tab('核对溯源策略', '主动核对')).toHaveAttribute('aria-selected', 'true')
    expect(tab('核对溯源策略', '只在你要求时')).toBeInTheDocument()
    expect(tab('核对溯源策略', '遇到矛盾或高风险时')).toBeInTheDocument()
  })

  it('怎么管：没有体检开关和自动体检占位；灵敏度说明带数值、AGENTS.md 说明插件不再管理、最近删除入口、memoryRoot 只读', () => {
    const { onOpen } = setup({ value: section({ governance: { enabled: true, health: { sensitivity: 'conservative' }, globalPromoteTarget: 'agents-md' } }) })
    open('怎么管')
    expect(screen.queryByRole('switch', { name: /体检/ })).toBeNull()
    expect(screen.queryByText('记忆体检')).toBeNull()
    expect(screen.queryByText('规划中')).toBeNull()
    expect(screen.queryByRole('tablist', { name: '自动体检' })).toBeNull()
    expect(screen.queryByText('体检已在配置文件里关闭')).toBeNull()
    expect(screen.getByText('健康分低于 60 分，或冲突超过 14 天没处理时，提醒你。')).toBeInTheDocument()
    fireEvent.click(tab('提醒的灵敏度', '积极'))
    expect(screen.getByText('健康分低于 80 分，或冲突超过 3 天没处理时，提醒你。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关于适用所有项目的记忆放到' }))
    expect(screen.getByText(/AGENTS.md：由 DeepSeek Harness 直接读取，插件不再管理/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '查看最近删除 ›' }))
    expect(onOpen).toHaveBeenCalledWith({ view: 'deleted', scope: { kind: 'all' } })
    expect(screen.getByText('/home/me/.dsh/memories')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: '记忆文件位置' })).toBeNull()
  })

  it('其他设置：主题色两档，默认艾拉主题色；改成大肥鱼主题色确认后写 accent，不重读凭据', async () => {
    const { form, gateway } = setup()
    open('其他设置')
    expect(screen.getByRole('tabpanel', { name: '其他设置' })).toBeInTheDocument()
    expect(tab('主题色', '艾拉主题色')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(tab('主题色', '大肥鱼主题色'))
    const reads = gateway.credentialReads.length
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['主题色：艾拉主题色 → 大肥鱼主题色'])
    expect(within(saveDialog()).queryByText(/重新带入记忆/)).toBeNull()
    await clickDialogSave()
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['accent'], value: 'blue-whale' }])
    expect(gateway.credentialReads).toHaveLength(reads)
    expect(screen.queryByText(/重新带入记忆/)).toBeNull()
  })

  it('还没读到视图时 memoryRoot 显示配置值，都没有就提示开会话', () => {
    const { unmount } = setup({ views: false, value: section({ memoryRoot: '/data/mem' }) })
    expect(screen.getByText('/data/mem')).toBeInTheDocument()
    unmount()
    setup({ views: false })
    expect(screen.getByText('开一个会话后显示实际路径。')).toBeInTheDocument()
  })

  it('配置还在加载时只显示一行；宿主不服务这份配置时只显示提示', () => {
    const form = createFakeConfigForm({ status: 'loading' })
    const { unmount } = renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} />)
    expect(screen.getByRole('status')).toHaveTextContent('正在读取配置…')
    unmount()
    renderInShell(<SettingsPage form={createFakeConfigForm({ status: 'unavailable' })} onOpenMemoryPage={() => {}} />)
    expect(screen.getByText('DeepSeek Harness 暂时没有提供这份配置。')).toBeInTheDocument()
  })
})

describe('保存：revision 冻结、冲突、非法值', () => {
  it.each([
    { before: false, after: undefined, result: '读不出状态，清除失败就不写地址' },
    { before: true, after: false, result: '另一窗口已清除，直接写地址' },
  ])('换地址时向宿主重读 key，$result', async ({ before, after }) => {
    const value = structuredClone(DEFAULT_SECTION)
    value.search.semantic = { ...value.search.semantic, enabled: true, baseUrl: 'https://old.test/v1', model: 'emb' }
    const ref = value.search.semantic.apiKeyRef
    const form = createFakeConfigForm({ value })
    const refused = { ok: false as const, error: { code: 'gateway/internal', message: '读写失败' } }
    const status = (configured: boolean) => ({ ok: true, value: { [ref]: { configured, writable: true } } })
    const describe = vi.fn().mockResolvedValueOnce(status(before)).mockResolvedValue(after === undefined ? refused : status(after))
    const unset = vi.fn(async () => refused)
    const gateway = createHostGateway(fakeHostContext({ remote: { credentials: { describe, unset, set: vi.fn() } } }))({
      useSessions: selector => selector({ ids: [], byId: {}, phase: 'ready' }),
      useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
    })
    render(<PanelShell gateway={gateway} t={t}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    open('怎么用')
    expect(await screen.findByText(before ? '已设置' : '未设置')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('接口地址'), { target: { value: 'https://new.test/v1' } })
    await act(async () => { fireEvent.click(save()) })
    expect(describe.mock.calls).toEqual([[[ref]], [[ref]]])
    const box = within(saveDialog())
    const notice = '接口地址改了，已存的 key 会先清除。'
    if (after === undefined) expect(box.getByText(notice)).toBeInTheDocument()
    else expect(box.queryByText(notice)).toBeNull()
    await act(async () => { fireEvent.click(box.getByRole('button', { name: '保存' })) })
    expect(unset.mock.calls).toEqual(after === undefined ? [[ref]] : [])
    expect(form.calls).toHaveLength(after === undefined ? 0 : 1)
  })

  it('点保存先弹窗列出改了哪几项（名称：旧值 → 新值），取消不提交、草稿保留', () => {
    const { form } = setup({ value: { ...structuredClone(DEFAULT_SECTION), template: 'coding' } })
    fireEvent.click(radio('办公'))
    fireEvent.change(screen.getByLabelText('带入上限（token）'), { target: { value: '5000' } })
    open('怎么管')
    fireEvent.click(tab('提醒的灵敏度', '积极'))
    fireEvent.click(save())
    const items = confirmLines()
    expect(items).toEqual([
      '当前场景：编码 → 办公',
      '带入上限（token）：4000 → 5000',
      '提醒的灵敏度：标准 → 积极',
    ])
    expect(within(saveDialog()).getByText('保存后不再新增「可复用流程」类记忆，已有的仍会带入、能搜到。')).toBeInTheDocument()
    expect(within(saveDialog()).getByText('保存后，已开着的对话发下一条消息时会重新带入记忆，这条消息多用一些 token。')).toBeInTheDocument()
    fireEvent.click(within(saveDialog()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(form.calls).toHaveLength(0)
    open('记什么')
    expect(radio('办公')).toBeChecked()
    expect(save()).toBeEnabled()
  })

  it('确认弹窗打开时焦点在弹层的「关闭」上，Esc 关闭后焦点回到「保存」，不提交', async () => {
    const { form } = setup()
    fireEvent.click(radio('办公'))
    save().focus()
    fireEvent.click(save())
    await waitFor(() => { expect(within(saveDialog()).getByRole('button', { name: '关闭' })).toHaveFocus() })
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => { expect(save()).toHaveFocus() })
    expect(form.calls).toHaveLength(0)
  })

  it('确认弹窗里点「保存」后焦点落在保存行（保存按钮这时置灰），不掉回页首', async () => {
    const { form } = setup()
    fireEvent.click(radio('办公'))
    save().focus()
    await clickSave(form)
    await waitFor(() => { expect(save()).toBeDisabled() })
    expect(save().closest('.pm-form-footer')).toHaveFocus()
  })

  it('没有改动时保存置灰；多项改动一次 mutate，带开始编辑时的 revision；保存后回到干净状态', async () => {
    const { form } = setup()
    expect(save()).toBeDisabled()
    open('怎么用')
    fireEvent.click(tab('超出上限时', '严格按上限'))
    fireEvent.change(screen.getByLabelText('带入上限（token）'), { target: { value: '5000' } })
    open('怎么管')
    fireEvent.click(tab('提醒的灵敏度', '积极'))
    expect(screen.queryByText(/重新带入记忆/)).toBeNull()
    await clickSave(form)
    expect(form.calls).toEqual([{
      expectedRevision: 1,
      ops: [
        { op: 'set', path: ['snapshotTokenBudget'], value: 5000 },
        { op: 'set', path: ['snapshotOverflow'], value: 'strict' },
        { op: 'set', path: ['governance', 'health', 'sensitivity'], value: 'proactive' },
      ],
    }])
    await waitFor(() => { expect(save()).toBeDisabled() })
    expect(form.value.snapshotTokenBudget).toBe(5000)
    expect(screen.queryByText(/重新带入记忆/)).toBeNull()
  })

  it('保存行写还有几项改动没保存（和确认框的行数一致），没有改动时不写', async () => {
    const { form } = setup()
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
    fireEvent.click(radio('办公'))
    expect(save()).toHaveAccessibleDescription('1 项改动未保存（记什么）')
    open('怎么管')
    fireEvent.click(tab('提醒的灵敏度', '积极'))
    expect(screen.getByText('2 项改动未保存（记什么、怎么管）')).toBeInTheDocument()
    await clickSave(form)
    await waitFor(() => { expect(screen.queryByText(/项改动未保存/)).toBeNull() })
  })

  it('编辑中别处改了配置：保存仍带冻结的 revision，被拒后提示冲突、锁住保存；载入最新配置后按新 revision 再改', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.click(tab('核对溯源策略', '主动核对'))
    act(() => { form.externalChange([{ op: 'set', path: ['template'], value: 'office' }]) })
    expect(screen.getByRole('radio', { name: '办公', hidden: true })).toBeChecked()
    await clickSave(form)
    expect(form.calls[0]!.expectedRevision).toBe(1)
    expect(await screen.findByRole('alert')).toHaveTextContent('这份配置刚在别处改过，你的改动没有保存。')
    expect(save()).toBeDisabled()
    expect(form.value.evidenceLookup).toBe('strict')

    fireEvent.click(screen.getByRole('button', { name: '载入最新配置' }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(tab('核对溯源策略', '遇到矛盾或高风险时')).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(tab('核对溯源策略', '主动核对'))
    await clickSave(form)
    expect(form.calls[1]!.expectedRevision).toBe(2)
    await waitFor(() => { expect(form.value.evidenceLookup).toBe('active') })
    expect(form.value.template).toBe('office')
  })

  it('非法上限就地标红、不提交', () => {
    const { form } = setup()
    const input = screen.getByLabelText('带入上限（token）')
    for (const bad of ['-5', '0', '3.5', 'abc', '']) {
      fireEvent.change(input, { target: { value: bad } })
      expect(input).toHaveAttribute('aria-invalid', 'true')
      expect(screen.getByText('填一个大于 0 的整数。')).toBeInTheDocument()
      expect(save()).toBeDisabled()
    }
    fireEvent.click(save())
    expect(form.calls).toHaveLength(0)
  })

  it('宿主校验拒绝（revision 没变）：提示保存失败，草稿保留可再试', async () => {
    const { form } = setup()
    fireEvent.click(radio('办公'))
    form.rejectNext()
    await clickSave(form)
    expect(await screen.findByText('没有保存成功，再试一次。')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(radio('办公')).toBeChecked()
    await clickSave(form)
    await waitFor(() => { expect(form.value.template).toBe('office') })
  })

  it('配置只读时控件禁用', () => {
    setup({ writable: false })
    expect(screen.getByText('当前配置是只读的，改不了。')).toBeInTheDocument()
    expect(radio('办公')).toBeDisabled()
    expect(screen.getByRole('button', { name: '新建场景' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '新建类型' })).toBeDisabled()
    open('怎么用')
    expect(screen.getByRole('switch', { name: '记忆附带出处原话' })).toBeDisabled()
    expect(within(screen.getByRole('group', { name: '每次检索最多返回' })).getByRole('button', { name: '多 500 字' })).toBeDisabled()
    open('怎么管')
    expect(tab('提醒的灵敏度', '积极')).toBeDisabled()
  })
})

describe('带入上限：常驻一句，默认值和算法收进「i」', () => {
  const HINT = '每次对话开头自动带入的记忆最多用多少 token。'
  const INFO = '默认 4,000，约 6,700 个汉字或 13,000 个英文字符。全局和当前项目的记忆都算在内，每类按「怎么召回」的设置带入全文、摘要或简单索引。对话中检索到的记忆不算在内。'
  const item = () => screen.getByLabelText('带入上限（token）').closest('.pm-setting') as HTMLElement

  it('输入框的读屏说明只有常驻一句，不带「i」的名字；弹出开着时也不带弹出文字', () => {
    setup()
    open('怎么用')
    const input = screen.getByLabelText('带入上限（token）')
    expect(input).toHaveAccessibleDescription(HINT)
    fireEvent.click(within(item()).getByRole('button', { name: '关于带入上限' }))
    expect(input).toHaveAccessibleDescription(HINT)
  })

  it('点「i」弹出默认值约合多少字、哪些算在内', () => {
    setup()
    open('怎么用')
    expect(within(item()).queryByText(INFO)).toBeNull()
    fireEvent.click(within(item()).getByRole('button', { name: '关于带入上限' }))
    expect(within(item()).getByText(INFO)).toBeInTheDocument()
  })

  it('英文文案同一排法', () => {
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    const input = screen.getByLabelText('Limit (tokens)')
    expect(input).toHaveAccessibleDescription('Maximum tokens for memories brought in at the start of each chat.')
    fireEvent.click(within(input.closest('.pm-setting') as HTMLElement).getByRole('button', { name: 'About the limit' }))
    expect(screen.getByText(/^Default 4,000, about 6,700 Chinese characters or 13,000 English characters\./)).toBeInTheDocument()
  })
})

describe('检索策略：常驻写怎么选，两路各是什么收进「i」', () => {
  const HINT = '默认两路一起查，也可以只开一路。'
  const INFO = '记忆文件是从对话中提炼出来的信息，记哪些内容在「记什么」模块里设置；原话是你和 Agent 过往对话的原文，补充更全面的上下文信息。'
  const control = () => screen.getByRole('tablist', { name: '检索策略' })
  const item = () => control().closest('.pm-setting') as HTMLElement

  it('分段控件的读屏说明只有常驻说明；点「i」弹出两路各是什么，弹出开着时读屏说明不变', () => {
    setup()
    open('怎么用')
    expect(item().querySelector('.pm-setting-hint')!.textContent).toBe(HINT)
    expect(control()).toHaveAccessibleDescription(HINT)
    fireEvent.click(within(item()).getByRole('button', { name: '关于检索策略' }))
    expect(within(item()).getByText(INFO)).toBeInTheDocument()
    expect(control()).toHaveAccessibleDescription(HINT)
  })

  it('英文文案同一排法', () => {
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    const strategy = screen.getByRole('tablist', { name: 'Search strategy' })
    expect(strategy).toHaveAccessibleDescription('Both sources are searched by default, or you can use just one.')
    fireEvent.click(within(strategy.closest('.pm-setting') as HTMLElement).getByRole('button', { name: 'About search strategy' }))
    expect(screen.getByText(/^Memory files hold information distilled from your chats;/)).toBeInTheDocument()
  })
})

describe('用户词典路径', () => {
  it('设置页不再显示这一项；保存别的项时不写回、不清掉配置文件里的路径', async () => {
    const { form } = setup({ value: section({ search: { userDictionaryPath: '/opt/dict/domain.txt' } }) })
    expect(screen.queryByText('用户词典路径')).toBeNull()
    fireEvent.change(screen.getByLabelText('带入上限（token）'), { target: { value: '5000' } })
    await clickSave(form)
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['snapshotTokenBudget'], value: 5000 }])
    expect(form.value.search).toEqual({ userDictionaryPath: '/opt/dict/domain.txt' })
  })
})

describe('配置文件关掉体检时置灰', () => {
  const off = (enabled: boolean) => section({ governance: { enabled, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } })

  it('灵敏度、适用所有项目的记忆去向置灰保留，说明都写「体检已在配置文件里关闭」；界面上没有能打开它的开关', () => {
    setup({ value: off(false) })
    open('怎么管')
    for (const group of ['提醒的灵敏度', '适用所有项目的记忆放到']) {
      const list = screen.getByRole('tablist', { name: group })
      for (const button of within(list).getAllByRole('tab')) expect(button).toBeDisabled()
      const item = list.closest('.pm-setting')!
      expect(item).toHaveClass('pm-setting--disabled')
      expect(item.querySelector('.pm-setting-hint')).toHaveTextContent(/^体检已在配置文件里关闭$/)
    }
    expect(screen.queryByRole('switch', { name: /体检/ })).toBeNull()
    // 不依赖体检的项照常可改
    open('记什么')
    expect(radio('办公')).toBeEnabled()
  })

  it('别处在配置文件里打开体检后，两项恢复可用、说明换回原文', () => {
    const { form } = setup({ value: off(false) })
    open('怎么管')
    act(() => { form.externalChange([{ op: 'set', path: ['governance', 'enabled'], value: true }]) })
    expect(tab('提醒的灵敏度', '积极')).toBeEnabled()
    expect(tab('适用所有项目的记忆放到', 'AGENTS.md')).toBeEnabled()
    expect(screen.getByText('健康分低于 70 分，或冲突超过 7 天没处理时，提醒你。')).toBeInTheDocument()
    expect(screen.queryByText('体检已在配置文件里关闭')).toBeNull()
  })

  it('英文文案同一口径', () => {
    const enT = createTranslator(en)
    expect(enT('settings.governanceOff')).toBe('Checkups are turned off in the config file')
  })
})

describe('状态卡', () => {
  const views = (p = pending(), h = health(NOW), l = library(3)) => ({ pending: p, health: h, library: l })
  const conflict = { kind: 'conflict-horizontal' as const, level: 'your-call' as const, decisionId: 'd', firstSeenAt: NOW, summary: 's', left: null, right: null }
  const unreadable = { kind: 'unreadable-file' as const, level: 'your-call' as const, layer: { kind: 'global' as const }, filePath: '/f', relativePath: 'f', error: 'e' }

  it('英文记忆数按单复数：1 memory、3 memories；中文不变', () => {
    const enT = createTranslator(en)
    expect(summarize(views(pending(), health(NOW), library(1)), false, NOW, enT).detail).toBe('1 memory')
    expect(summarize(views(), false, NOW, enT).detail).toBe('3 memories')
    expect(summarize(views(pending(), health(NOW), library(1)), false, NOW, t).detail).toBe('共 1 条记忆')
  })

  it('结论按优先级：配置文件关掉体检 → 密钥 → 等你决定 → 没有记忆 → 没体检 → 良好', () => {
    expect(summarize(views(), false, NOW, t)).toEqual({ conclusion: '体检已在配置文件里关闭', detail: '共 3 条记忆' })
    expect(summarize(views(pending([{ kind: 'secret', level: 'must-fix', memory: memory() }, conflict])), true, NOW, t).marker).toBe('secret')
    expect(summarize(views(pending([conflict, conflict, unreadable])), true, NOW, t))
      .toEqual({ marker: 'pending', conclusion: '有 3 件待处理', detail: '共 3 条记忆 · 上次体检：刚刚' })
    expect(summarize(views(pending(), health(null), library(0)), true, NOW, t)).toEqual({ conclusion: '还没有记忆' })
    expect(summarize(views(pending(), health(null)), true, NOW, t)).toEqual({ conclusion: '有记忆，还没体检过', detail: '共 3 条记忆 · 还没体检过' })
    expect(summarize(views(pending(), health(new Date(2026, 9, 3).getTime())), true, NOW, t))
      .toEqual({ marker: 'ok', conclusion: '状态良好', detail: '共 3 条记忆 · 上次体检：10 月 3 日' })
  })

  describe('没查全', () => {
    const layer = health(NOW).layers[0]!
    const coverage = (never: number) => ({
      total: 3, checkedNow: 3 - never, never, changed: 0, awaiting: 0, oldestCheckedAt: NOW, baseline: 'read' as const, isReadComplete: true, stopped: 'cap' as const,
    })
    const project = (path: string, patch: Partial<HealthView['layers'][number]>) => ({ ...layer, layer: { kind: 'workspace' as const, workspacePath: path }, ...patch })
    const withLayers = (layers: HealthView['layers']): HealthView => ({ ...health(NOW), layers })

    it('有记忆、从没体检过的范围算没查全：别的范围查过时不说「状态良好」', () => {
      const h = withLayers([layer, project('/w/a', { totalMemories: 2, lastCheckupAt: null })])
      expect(summarize(views(pending(), h), true, NOW, t)).toEqual({ conclusion: '上次体检没查全', detail: '共 3 条记忆 · 上次体检：刚刚' })
      // 没有记忆的范围从没体检过不算
      expect(summarize(views(pending(), withLayers([layer, project('/w/a', { totalMemories: 0, lastCheckupAt: null })])), true, NOW, t).conclusion).toBe('状态良好')
    })

    it('只有一个范围没查全：写它还有几条没查到；几个范围没查全：说有几个范围，不把含全局的条数相加', () => {
      expect(summarize(views(pending(), withLayers([layer, project('/w/a', { coverage: coverage(2) })])), true, NOW, t).conclusion).toBe('上次体检还有 2 条没查到')
      const many = withLayers([{ ...layer, coverage: coverage(1) }, project('/w/a', { coverage: coverage(2) }), project('/w/b', { totalMemories: 1, lastCheckupAt: null })])
      expect(summarize(views(pending(), many), true, NOW, t).conclusion).toBe('有 3 个范围上次体检没查全')
      expect(summarize(views(pending(), many), true, NOW, createTranslator(en)).conclusion).toBe('3 scopes were not fully checked in the last checkup')
      expect(summarize(views(pending(), withLayers([layer, project('/w/a', { coverage: coverage(1) })])), true, NOW, createTranslator(en)).conclusion)
        .toBe('1 memory not checked in the last checkup')
    })
  })

  it('口径同待处理页签：读不出的文件归需处理，也算进件数', () => {
    expect(summarize(views(pending([unreadable, unreadable, conflict])), true, NOW, t).conclusion).toBe('有 3 件待处理')
    expect(summarize(views(pending([unreadable])), true, NOW, t)).toEqual({ marker: 'pending', conclusion: '有 1 件待处理', detail: '共 3 条记忆 · 上次体检：刚刚' })
  })

  it('切换卡也算一件待处理；没有别的事时写「有 1 件待处理」，体检关着时仍只写体检已关闭', () => {
    const withCard = { ...pending(), extraItems: [projectSwitch()] }
    expect(summarize(views(withCard), true, NOW, t)).toEqual({ marker: 'pending', conclusion: '有 1 件待处理', detail: '共 3 条记忆 · 上次体检：刚刚' })
    expect(summarize(views({ ...pending([conflict]), extraItems: [projectSwitch()] }), true, NOW, t).conclusion).toBe('有 2 件待处理')
    expect(summarize(views(withCard), false, NOW, t)).toEqual({ conclusion: '体检已在配置文件里关闭', detail: '共 3 条记忆' })
  })

  it('建议整理不算「等你决定」：只有建议时仍是状态良好', () => {
    const advice = { kind: 'advice' as const, level: 'advice' as const, type: 'stale' as const, memories: [memory()] }
    expect(summarize(views(pending([advice, advice, conflict])), true, NOW, t).conclusion).toBe('有 1 件待处理')
    expect(summarize(views(pending([advice])), true, NOW, t)).toEqual({ marker: 'ok', conclusion: '状态良好', detail: '共 3 条记忆 · 上次体检：刚刚' })
  })

  it('只有结论、条数和上次体检、「打开记忆页 ›」：没有「立即体检」、token 说明和体检结果行', () => {
    const { container } = setup()
    const banner = container.querySelector('.pm-banner') as HTMLElement
    expect(within(banner).getByText('状态良好')).toBeInTheDocument()
    expect(within(banner).getByText('共 3 条记忆 · 上次体检：刚刚')).toBeInTheDocument()
    expect(within(banner).getAllByRole('button').map(b => b.textContent)).toEqual(['打开记忆页 ›'])
    expect(screen.queryByRole('button', { name: /立即体检|正在体检|再试一次/ })).toBeNull()
    expect(banner).not.toHaveTextContent(/token/)
    expect(within(banner).queryByRole('status')).toBeNull()
  })

  it('「打开记忆页 ›」落在「总览」的处理视图，不管有没有等你决定的事', () => {
    const { onOpen, gateway } = setup()
    fireEvent.click(screen.getByRole('button', { name: '打开记忆页 ›' }))
    expect(onOpen).toHaveBeenLastCalledWith({ view: 'todo', scope: { kind: 'all' } })
    act(() => { gateway.setView('pending', pending([conflict])) })
    fireEvent.click(screen.getByRole('button', { name: '打开记忆页 ›' }))
    expect(onOpen).toHaveBeenLastCalledWith({ view: 'todo', scope: { kind: 'all' } })
  })

  it('结论取配置文件里的体检开关；没有会话时只写一句提示', () => {
    const { gateway } = setup({ value: section({ governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } }) })
    expect(screen.getAllByText('体检已在配置文件里关闭')[0]).toHaveClass('pm-banner-title')
    act(() => { gateway.setSession({ kind: 'none' }) })
    expect(screen.getByText('开一个会话后这里显示记忆状态')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '打开记忆页 ›' })).toBeInTheDocument()
  })
})

describe('设置项的说明和控件关联', () => {

  it.each(['怎么用', '怎么管', '其他设置'])('%s：带说明的每一项，说明都念在它的控件上', (name) => {
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
    setup()
    open(name)
    const checked = undescribed(screen.getByRole('tabpanel', { name }))
    expect(checked.count).toBeGreaterThan(0)
    expect(checked.missing).toEqual([])
  })

  it('体检用的模型选了带推理强度的模型：模型、推理强度两个下拉都念得到说明', async () => {
    const choices: ModelChoices = [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-pro', name: 'DeepSeek Pro', efforts: [{ id: 'high', name: '高' }] }] }]
    const model: ModelSelection = { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' }
    const checkups: CheckupView = checkupView({ model, selections: { checkup: model, expansion: null } })
    const gateway = createFakeGateway({
      views: { pending: pending(), health: health(NOW), library: library(3), checkups },
      respond: command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: choices } : { ok: true, cmd: command.cmd },
    })
    renderInShell(<SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    open('怎么管')
    const item = (await screen.findByRole('combobox', { name: '推理强度' })).closest<HTMLElement>('.pm-setting')!
    const hint = '改动立即生效，不用点保存。'
    expect(within(item).getByText(hint)).toBeInTheDocument()
    for (const name of ['体检用的模型', '推理强度']) expect(describedText(within(item).getByRole('combobox', { name }))).toContain(hint)
  })
})

/** 控件经 aria-describedby 念到的文字。 */
function describedText(el: Element): string {
  return (el.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent ?? '').join(' ')
}

/**
 * 带说明的每一项里，每个可聚焦控件都念得到这一项的说明：控件自己带，或它所在的组容器（分段的 tablist、步进和复选框的 group、单选的 radiogroup）带。
 * 返回核对过的项数和念不到的控件（项的说明 + 控件的名字）。
 */
function undescribed(panel: HTMLElement): { count: number; missing: string[] } {
  let count = 0
  const missing: string[] = []
  for (const item of panel.querySelectorAll<HTMLElement>('.pm-setting')) {
    // 上下排的项自己的说明画在最后（控件自带的说明、提示在它前面）；左右排的项说明画在左列第一段（状态行在它后面）
    const hint = (item.querySelector(':scope > .pm-setting-text > .pm-setting-hint') ?? [...item.querySelectorAll(':scope > .pm-setting-hint')].at(-1))?.textContent
    // 名称后的「i」自己不念说明（读屏说明不含它，另有测试）
    const controls = [...item.querySelectorAll('input, select, textarea, button'), ...(item.matches('button') ? [item] : [])].filter(el => !el.classList.contains('pm-info-btn'))
    if (hint === undefined || hint === null || controls.length === 0) continue
    count++
    for (const control of controls) {
      const group = control.parentElement?.closest('[role="tablist"], [role="group"], [role="radiogroup"]')
      const isDescribed = describedText(control).includes(hint) || (group !== null && group !== undefined && item.contains(group) && describedText(group).includes(hint))
      if (!isDescribed) missing.push(`${hint.slice(0, 12)}… ${control.getAttribute('aria-label') ?? control.textContent}`)
    }
  }
  return { count, missing }
}

describe('记忆文件位置「在访达中显示」', () => {
  const onPlatform = (platform: string) => { vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform) }

  it.each([
    ['MacIntel', '在访达中显示'],
    ['Win32', '在文件夹中显示'],
    ['Linux x86_64', '在文件夹中显示'],
  ])('按平台写：%s 上是「%s」', (platform, label) => {
    onPlatform(platform)
    setup()
    open('怎么管')
    expect(screen.getByRole('button', { name: label })).toBeInTheDocument()
  })

  it('有实际路径时可以在访达中显示；宿主拒绝时写一句', async () => {
    onPlatform('MacIntel')
    const gateway = createFakeGateway({ views: { pending: pending(), health: health(NOW), library: library(3, '/home/me/.dsh/memories') }, openOk: false })
    renderInShell(<SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    open('怎么管')
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '在访达中显示' })) })
    expect(gateway.opened).toEqual([{ path: '/home/me/.dsh/memories', action: 'reveal' }])
    expect(screen.getByText('没能打开，DeepSeek Harness 拒绝了这个路径。')).toBeInTheDocument()
  })

  it('还不知道路径时没有这个按钮', () => {
    renderInShell(<SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} />, createFakeGateway())
    open('怎么管')
    expect(screen.queryByRole('button', { name: /中显示$/ })).toBeNull()
  })
})

describe('体检用的模型', () => {
  const CHOICES: ModelChoices = [
    { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-pro', name: 'DeepSeek Pro', efforts: [{ id: 'high', name: '高' }] }] },
    { id: 'provider-x', name: 'Provider X', models: [{ id: 'model-x', name: 'Model X', efforts: [] }] },
  ]
  const checkups = (model: ModelSelection | null): CheckupView => checkupView({ model, selections: { checkup: model, expansion: null } })

  function setupModel(opts: { model?: ModelSelection | null; checkupsView?: ViewState<CheckupView>; value?: Record<string, unknown>; respond?: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult>; session?: 'none' } = {}) {
    const gateway = createFakeGateway({
      views: { pending: pending(), health: health(NOW), library: library(3), checkups: opts.checkupsView ?? checkups(opts.model ?? null) },
      respond: opts.respond ?? (command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: CHOICES } : { ok: true, cmd: command.cmd }),
      ...(opts.session === 'none' ? { session: { kind: 'none' } as const } : {}),
    })
    const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), ...opts.value } })
    renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    open('怎么管')
    return { gateway, form, picker: () => screen.getByRole('combobox', { name: '体检用的模型' }) }
  }
  const sent = (gateway: ReturnType<typeof createFakeGateway>, cmd: MemoryCommand['cmd']) => gateway.executed.filter(e => e.command.cmd === cmd).map(e => e.command)
  // 记忆梦境小节也有一个模型选择，提示文字相同：正面断言只看体检这一项
  const checkupItem = () => screen.getByRole('combobox', { name: '体检用的模型' }).closest<HTMLElement>('.pm-setting')!

  it('在「怎么管」里，按提供方分组列出 DeepSeek Harness 里能选的模型，当前跟随默认模型', async () => {
    const { gateway, picker } = setupModel()
    const checkup = within(screen.getByRole('tabpanel', { name: '怎么管' })).getByRole('region', { name: '体检' })
    expect(within(checkup).getByRole('combobox', { name: '体检用的模型' })).toBeInTheDocument()
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('跟随默认模型')
    expect(sent(gateway, 'list-models')).toEqual([{ cmd: 'list-models' }])
  })

  it('体检视图里没有 selections（上一个发布版的进程写的）：不知道存的是什么，写「无法确认当前选择」、置灰，不显示成跟随', async () => {
    const { selections: _selections, ...older } = checkups({ provider: 'provider-x', model: 'model-x' })
    const { picker } = setupModel({ checkupsView: { status: 'ready', data: older } })
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('无法确认当前选择')
    expect(picker()).toBeDisabled()
    expect(within(checkupItem()).getByText('暂时读不到当前的选择，读到之前不能改。')).toBeInTheDocument()
  })

  it('当前值取体检视图里存的选择，带推理强度', async () => {
    setupModel({ model: { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' } })
    await waitFor(() => { expect((screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('DeepSeek Pro') })
    expect((screen.getByRole('combobox', { name: '推理强度' }) as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('高')
  })

  it('选一个模型立即存（自动体检的键），不进保存行；改回跟随存 null', async () => {
    const { gateway, picker } = setupModel()
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    const modelX = [...picker().querySelectorAll('option')].find(o => o.textContent === 'Model X')!
    await act(async () => { fireEvent.change(picker(), { target: { value: modelX.value } }) })
    expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'provider-x', model: 'model-x' } }])
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('Model X')
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
    expect(save()).toBeDisabled()
    await act(async () => { fireEvent.change(picker(), { target: { value: '' } }) })
    expect(sent(gateway, 'set-model-selection').at(-1)).toEqual({ cmd: 'set-model-selection', key: 'checkup', selection: null })
  })

  it('选推理强度：和模型一起存', async () => {
    const { gateway } = setupModel({ model: { provider: 'deepseek-official', model: 'deepseek-pro' } })
    const effort = await screen.findByRole('combobox', { name: '推理强度' })
    await act(async () => { fireEvent.change(effort, { target: { value: 'high' } }) })
    expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' } }])
  })

  it('没存上：退回原来的值并说明', async () => {
    const { picker } = setupModel({
      respond: command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: CHOICES } : { ok: false, cmd: command.cmd, code: 'invalid-args' },
    })
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    const modelX = [...picker().querySelectorAll('option')].find(o => o.textContent === 'Model X')!
    await act(async () => { fireEvent.change(picker(), { target: { value: modelX.value } }) })
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('跟随默认模型')
    expect(within(checkupItem()).getByText('没存上，再选一次试试。')).toBeInTheDocument()
  })

  it('列表是空的：说明先在 DeepSeek Harness 里添加提供方或登录；列表还在读时不写', async () => {
    let answer = () => {}
    setupModel({
      respond: command => command.cmd === 'list-models'
        ? new Promise((resolve) => { answer = () => { resolve({ ok: true, cmd: command.cmd, providers: [] }) } })
        : { ok: true, cmd: command.cmd },
    })
    expect(screen.queryByText(/还没有能选的模型/)).toBeNull()
    await act(async () => { answer() })
    expect(within(checkupItem()).getByText(/^DeepSeek Harness 里还没有能选的模型：先在 DeepSeek Harness 的设置里添加模型提供方/)).toBeInTheDocument()
  })

  it('列模型失败：说明没读到，只剩跟随', async () => {
    const { picker } = setupModel({ respond: command => ({ ok: false, cmd: command.cmd, code: 'failed' }) })
    expect(await within(checkupItem()).findByText('没读到能选的模型，稍后再打开这页试试。')).toBeInTheDocument()
    expect([...picker().querySelectorAll('option')].map(o => o.textContent)).toEqual(['跟随默认模型'])
  })

  it('每个提供方都没读到：说明没读到，不说 DeepSeek Harness 里没有模型；选过的模型不标成现在用不了', async () => {
    const { picker } = setupModel({
      model: { provider: 'provider-x', model: 'model-x' },
      respond: command => command.cmd === 'list-models'
        ? { ok: true, cmd: command.cmd, providers: [{ id: 'deepseek-official', name: 'DeepSeek', models: [], listFailed: true }, { id: 'provider-x', name: 'Provider X', models: [], listFailed: true }] }
        : { ok: true, cmd: command.cmd },
    })
    expect(await within(checkupItem()).findByText('没读到能选的模型，稍后再打开这页试试。')).toBeInTheDocument()
    expect(screen.queryByText(/还没有能选的模型/)).toBeNull()
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent(/^model-x$/)
  })

  it('部分提供方没读到：照常列出读到的，注明哪个提供方没读到；选过的模型属于没读到的提供方时不标成现在用不了', async () => {
    const { picker } = setupModel({
      model: { provider: 'provider-x', model: 'model-x' },
      respond: command => command.cmd === 'list-models'
        ? { ok: true, cmd: command.cmd, providers: [CHOICES[0]!, { id: 'provider-x', name: 'Provider X', models: [], listFailed: true }] }
        : { ok: true, cmd: command.cmd },
    })
    expect(await within(checkupItem()).findByText('没读到 Provider X 的模型，稍后再打开这页试试。')).toBeInTheDocument()
    expect([...picker().querySelectorAll('optgroup')].map(g => g.label)).toEqual(['DeepSeek'])
    expect((picker() as HTMLSelectElement).selectedOptions[0]).toHaveTextContent(/^model-x$/)
    expect(screen.queryByText('没读到能选的模型，稍后再打开这页试试。')).toBeNull()
  })

  it('没有会话：置灰，说明开一个会话后才能选，不发命令', () => {
    const { gateway, picker } = setupModel({ session: 'none' })
    expect(picker()).toBeDisabled()
    expect(within(checkupItem()).getByText('开一个会话后才能选模型。')).toBeInTheDocument()
    expect(gateway.executed).toEqual([])
  })

  it('配置文件关掉体检：置灰保留，说明换成原因；不列模型', () => {
    const { gateway, picker } = setupModel({ value: section({ governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } }) })
    expect(picker()).toBeDisabled()
    const item = picker().closest('.pm-setting')!
    expect(item).toHaveClass('pm-setting--disabled')
    expect(picker()).toHaveAccessibleDescription('体检已在配置文件里关闭')
    expect(item).not.toHaveTextContent('改动立即生效')
    expect(sent(gateway, 'list-models')).toEqual([])
  })

  it('配置还在读：先不列模型（读到之前不知道体检用不用得上）', () => {
    const gateway = createFakeGateway({ views: { pending: pending(), health: health(NOW), library: library(3), checkups: checkups(null) } })
    const loading = { status: 'loading' as const, value: undefined, revision: undefined, writable: false }
    const form = { ...createFakeConfigForm(), getSnapshot: () => loading }
    renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    expect(sent(gateway, 'list-models')).toEqual([])
  })

  it('切会话前发出的列模型晚回来：不盖掉新会话的列表', async () => {
    let release: (() => void) | undefined
    const { gateway, picker } = setupModel({
      respond: (command) => {
        if (command.cmd !== 'list-models') return { ok: true, cmd: command.cmd }
        if (release !== undefined) return { ok: true, cmd: command.cmd, providers: CHOICES }
        return new Promise((resolve) => { release = () => { resolve({ ok: true, cmd: command.cmd, providers: [CHOICES[0]!] }) } })
      },
    })
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: undefined }) })
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    await act(async () => { release!() })
    expect(picker().querySelectorAll('optgroup')).toHaveLength(2)
  })

  /** 存选择的命令由测试手动回：每发一次记一个待回的结果，按需要的先后 resolve。 */
  function heldSaves() {
    const held: Array<(result: MemoryCommandResult) => void> = []
    const respond = (command: MemoryCommand): MemoryCommandResult | Promise<MemoryCommandResult> => {
      if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
      if (command.cmd !== 'set-model-selection') return { ok: true, cmd: command.cmd }
      return new Promise<MemoryCommandResult>((resolve) => { held.push(resolve) })
    }
    /** 回第 i 次（从 0 数）存选择的结果。 */
    const answer = async (i: number, ok: boolean) => {
      await act(async () => { held[i]!(ok ? { ok: true, cmd: 'set-model-selection' } : { ok: false, cmd: 'set-model-selection', code: 'failed' }) })
    }
    return { respond, answer, count: () => held.length }
  }
  const optionOf = (picker: HTMLElement, name: string) => [...picker.querySelectorAll('option')].find(o => o.textContent === name)!
  const selected = (combobox: HTMLElement) => (combobox as HTMLSelectElement).selectedOptions[0]
  const effortPicker = () => screen.getByRole('combobox', { name: '推理强度' })

  describe('连续选：保存一次只发一个', () => {
    it('选模型后紧接着选推理强度：第二次排在第一次存好之后才发；第一次存好、视图换成第一次的值时推理强度不跳回', async () => {
      const saves = heldSaves()
      const { gateway, picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'DeepSeek Pro').value } }) })
      await act(async () => { fireEvent.change(effortPicker(), { target: { value: 'high' } }) })
      // 第一次还没回：第二次不发，界面先显示选的
      expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'deepseek-official', model: 'deepseek-pro' } }])
      expect(selected(effortPicker())).toHaveTextContent('高')
      await saves.answer(0, true)
      act(() => { gateway.setView('checkups', checkups({ provider: 'deepseek-official', model: 'deepseek-pro' })) })
      expect(selected(effortPicker())).toHaveTextContent('高')
      expect(sent(gateway, 'set-model-selection').at(-1)).toEqual({ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' } })
      await saves.answer(1, true)
      act(() => { gateway.setView('checkups', checkups({ provider: 'deepseek-official', model: 'deepseek-pro', reasoningEffort: 'high' })) })
      expect(selected(effortPicker())).toHaveTextContent('高')
      expect(saves.count()).toBe(2)
    })

    it('在途时连选几次：只补发最后一次，中间的不发', async () => {
      const saves = heldSaves()
      const { gateway, picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'DeepSeek Pro').value } }) })
      await act(async () => { fireEvent.change(picker(), { target: { value: '' } }) })
      expect(selected(picker())).toHaveTextContent('跟随默认模型')
      await saves.answer(0, true)
      expect(sent(gateway, 'set-model-selection').map(c => c.cmd === 'set-model-selection' ? c.selection : undefined)).toEqual([{ provider: 'provider-x', model: 'model-x' }, null])
      await saves.answer(1, true)
      expect(selected(picker())).toHaveTextContent('跟随默认模型')
    })

    it('旧的一次没存上、后面还有排着的：不回滚新的选择，不提示没存上', async () => {
      const saves = heldSaves()
      const { picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'DeepSeek Pro').value } }) })
      await saves.answer(0, false)
      expect(selected(picker())).toHaveTextContent('DeepSeek Pro')
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
      await saves.answer(1, true)
      expect(selected(picker())).toHaveTextContent('DeepSeek Pro')
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
    })

    it('最后一次没存上：退回视图里的值并提示；再选一次开始保存时提示清掉', async () => {
      const saves = heldSaves()
      const { picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await saves.answer(0, false)
      expect(selected(picker())).toHaveTextContent('跟随默认模型')
      expect(within(checkupItem()).getByText('没存上，再选一次试试。')).toBeInTheDocument()
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
      expect(selected(picker())).toHaveTextContent('Model X')
    })

    it('保存还在途时别的窗口改了视图：先不让位，仍显示刚选的', async () => {
      const saves = heldSaves()
      const { gateway, picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      act(() => { gateway.setView('checkups', checkups({ provider: 'deepseek-official', model: 'deepseek-pro' })) })
      expect(selected(picker())).toHaveTextContent('Model X')
    })

    it('存好了但视图没跟上：先显示选的；视图之后再变一次（别的窗口改回去了）就以视图为准', async () => {
      const saves = heldSaves()
      const { gateway, picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await saves.answer(0, true)
      expect(selected(picker())).toHaveTextContent('Model X')
      // 重读到的视图内容和之前一样（别的窗口把选择改回了跟随）：不卡在刚选的值上
      act(() => { gateway.setView('checkups', checkups(null)) })
      expect(selected(picker())).toHaveTextContent('跟随默认模型')
    })

    it.each([
      ['还在读', (): ViewState<CheckupView> => ({ status: 'loading' })],
      ['还没生成', (): ViewState<CheckupView> => ({ status: 'missing' })],
      ['读出错', (): ViewState<CheckupView> => ({ status: 'error', message: 'boom' })],
      ['是上一个发布版写的（没有 selections）', (): ViewState<CheckupView> => {
        const { selections: _selections, ...older } = checkups({ provider: 'provider-x', model: 'model-x' })
        return { status: 'ready', data: older }
      }],
    ])('保存在途时体检视图变成%s：刚选的值不再盖住未知，选择器置灰；再选不发，排着的那次也不补发', async (_label, unknown) => {
      const saves = heldSaves()
      const { gateway, picker } = setupModel({ respond: saves.respond })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'DeepSeek Pro').value } }) })
      act(() => { gateway.setView('checkups', unknown()) })
      expect(picker()).toBeDisabled()
      expect(selected(picker())).not.toHaveTextContent('DeepSeek Pro')
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), '跟随默认模型').value } }) })
      await saves.answer(0, false)
      expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'provider-x', model: 'model-x' } }])
      expect(picker()).toBeDisabled()
    })
  })

  describe('体检视图没读到、会话没了', () => {
    it.each([
      ['还在读', { status: 'loading' } as const],
      ['读出错', { status: 'error', message: 'boom' } as const],
      ['还没生成', { status: 'missing' } as const],
    ])('体检视图%s：选择器置灰，不当成「跟随默认模型」让人选', async (label, view) => {
      const { picker } = setupModel({ checkupsView: view })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      expect(picker()).toBeDisabled()
      expect(selected(picker())).toHaveTextContent(label === '还在读' ? '正在读取…' : '无法确认当前选择')
    })

    it('体检视图读到后恢复可选，显示存的选择', async () => {
      const { gateway, picker } = setupModel({ checkupsView: { status: 'loading' } })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      act(() => { gateway.setView('checkups', checkups({ provider: 'provider-x', model: 'model-x' })) })
      expect(picker()).toBeEnabled()
      expect(selected(picker())).toHaveTextContent('Model X')
    })

    it('会话没了：列表没读到的提示收起，已读的模型清掉', async () => {
      const { gateway, picker } = setupModel({
        respond: command => command.cmd === 'list-models'
          ? { ok: true, cmd: command.cmd, providers: [CHOICES[0]!, { id: 'provider-x', name: 'Provider X', models: [], listFailed: true }] }
          : { ok: true, cmd: command.cmd },
      })
      expect(await within(checkupItem()).findByText('没读到 Provider X 的模型，稍后再打开这页试试。')).toBeInTheDocument()
      act(() => { gateway.setSession({ kind: 'none' }) })
      expect(screen.queryByText(/没读到/)).toBeNull()
      expect(picker().querySelectorAll('optgroup')).toHaveLength(0)
      expect(within(checkupItem()).getByText('开一个会话后才能选模型。')).toBeInTheDocument()
    })

    it('列模型失败后会话没了：不再提示没读到', async () => {
      const { gateway } = setupModel({ respond: command => ({ ok: false, cmd: command.cmd, code: 'failed' }) })
      expect(await within(checkupItem()).findByText('没读到能选的模型，稍后再打开这页试试。')).toBeInTheDocument()
      act(() => { gateway.setSession({ kind: 'none' }) })
      expect(screen.queryByText(/没读到/)).toBeNull()
    })

    it('没存上之后会话没了、或配置文件关掉体检：不再提示没存上', async () => {
      const { gateway, form, picker } = setupModel({
        respond: command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: CHOICES } : { ok: false, cmd: command.cmd, code: 'failed' },
      })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      expect(within(checkupItem()).getByText('没存上，再选一次试试。')).toBeInTheDocument()
      act(() => { form.externalChange([{ op: 'set', path: ['governance', 'enabled'], value: false }]) })
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
      act(() => { form.externalChange([{ op: 'set', path: ['governance', 'enabled'], value: true }]) })
      expect(within(checkupItem()).getByText('没存上，再选一次试试。')).toBeInTheDocument()
      act(() => { gateway.setSession({ kind: 'none' }) })
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
    })
  })

  describe('存选择时连接断了、结果不明（真网关，只假宿主的传输）', () => {
    const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'
    const X = { provider: 'provider-x', model: 'model-x' }

    /** 体检视图里存的是跟随；set-model-selection 发出后先跑 onSend（改视图文件），再抛错。 */
    async function openReal(onSend: (setView: ReturnType<typeof gatewayWithViews>['setView']) => void = () => {}, dict: typeof zh | typeof en = zh) {
      const real = gatewayWithViews((command) => {
        if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
        if (command.cmd !== 'set-model-selection') return { ok: true, cmd: command.cmd }
        onSend(real.setView)
        throw new TypeError('Failed to fetch')
      }, { pending: pending(), health: health(NOW), library: library(3), checkups: checkups(null) })
      const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), search: { source: 'memory' } } })
      render(<PanelShell gateway={real.gateway} t={createTranslator(dict)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
      fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: dict === zh ? '怎么管' : 'How to manage' }))
      const picker = () => screen.getByRole('combobox', { name: dict === zh ? '体检用的模型' : 'Model for checkups' })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      for (let i = 0; i < 3; i++) await act(async () => {})
      return { picker, sent: () => real.sent.filter(c => c.cmd === 'set-model-selection') }
    }

    it('其实存好了：写中性说法，不说没存上；选择显示重读后的 Model X；只发一次', async () => {
      const { picker, sent } = await openReal(setView => setView('checkups', checkups(X)))
      expect(within(checkupItem()).getByText(UNKNOWN)).toBeInTheDocument()
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
      expect(selected(picker())).toHaveTextContent('Model X')
      expect(sent()).toHaveLength(1)
    })

    it('其实没存上：写中性说法；选择显示重读后的跟随默认模型，不停在刚选的', async () => {
      const { picker } = await openReal()
      expect(within(checkupItem()).getByText(UNKNOWN)).toBeInTheDocument()
      expect(screen.queryByText('没存上，再选一次试试。')).toBeNull()
      expect(selected(picker())).toHaveTextContent('跟随默认模型')
    })

    it('英文界面写同一句中性说法', async () => {
      await openReal(() => {}, en)
      expect(screen.getByText('The connection was interrupted. This action may have finished; the page shows the current state.')).toBeInTheDocument()
      expect(screen.queryByText("Couldn't save. Try choosing again.")).toBeNull()
    })

    it('在途时又选了一次、前一次结果不明：排着的那次照发，存好后不写中性说法', async () => {
      let release!: () => void
      const held = new Promise<void>((resolve) => { release = resolve })
      let n = 0
      const real = gatewayWithViews(async (command) => {
        if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
        if (command.cmd !== 'set-model-selection') return { ok: true, cmd: command.cmd }
        if (++n === 1) { await held; throw new TypeError('Failed to fetch') }
        return { ok: true, cmd: command.cmd }
      }, { pending: pending(), health: health(NOW), library: library(3), checkups: checkups(null) })
      const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), search: { source: 'memory' } } })
      render(<PanelShell gateway={real.gateway} t={createTranslator(zh)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
      fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: '怎么管' }))
      const picker = () => screen.getByRole('combobox', { name: '体检用的模型' })
      await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
      await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'DeepSeek Pro').value } }) })
      await act(async () => { release() })
      for (let i = 0; i < 3; i++) await act(async () => {})
      const saves = real.sent.filter(c => c.cmd === 'set-model-selection')
      expect(saves).toHaveLength(2)
      expect(saves[1]).toEqual({ cmd: 'set-model-selection', key: 'checkup', selection: { provider: 'deepseek-official', model: 'deepseek-pro' } })
      expect(within(checkupItem()).queryByText(UNKNOWN)).toBeNull()
    })
  })

  it('请求被拒不算结果不明：照旧写没存上', async () => {
    const { picker } = setupModel({
      respond: (command) => {
        if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
        if (command.cmd === 'set-model-selection') throw new Error('rejected')
        return { ok: true, cmd: command.cmd }
      },
    })
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    await act(async () => { fireEvent.change(picker(), { target: { value: optionOf(picker(), 'Model X').value } }) })
    expect(within(checkupItem()).getByText('没存上，再选一次试试。')).toBeInTheDocument()
    expect(screen.queryByText('连接中断，这次操作可能已经完成，以页面上显示的为准。')).toBeNull()
  })

  it('英文文案同一口径', () => {
    const enT = createTranslator(en)
    expect(enT('settings.checkupModel.label')).toBe('Model for checkups')
    expect(enT('settings.checkupModel.follow')).toBe('Follow the default model')
    expect(enT('settings.checkupModel.listPartial', { providers: 'Provider X' })).toBe("Couldn't load the models from Provider X. Reopen this page to try again.")
  })
})

describe('体检小节的「自动体检」', () => {
  const item = () => screen.getByText('自动体检', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement

  it('说明指到记忆页顶部的「治理策略」；点「去记忆页「记忆体检」 ›」打开「总览」的记忆体检页，落在「治理策略」', () => {
    const { onOpen } = setup()
    open('怎么管')
    expect(item()).toHaveTextContent('在记忆页顶部的「治理策略」里，按范围设多久自动体检一次。')
    expect(item()).not.toHaveTextContent('标题行')
    fireEvent.click(within(item()).getByRole('button', { name: '去记忆页「记忆体检」 ›' }))
    expect(onOpen).toHaveBeenCalledWith({ view: 'checkup', scope: { kind: 'all' }, section: 'settings' })
  })

  it('配置文件关掉体检：置灰，说明换成原因', () => {
    setup({ value: section({ governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } }) })
    open('怎么管')
    expect(item()).toHaveClass('pm-setting--disabled')
    expect(item().querySelector('.pm-setting-hint')).toHaveTextContent(/^体检已在配置文件里关闭$/)
    expect(within(item()).getByRole('button', { name: '去记忆页「记忆体检」 ›' })).toBeDisabled()
  })
})

describe('体检小节的「单次体检的 token 上限」', () => {
  const checkupPart = () => screen.getByRole('heading', { level: 3, name: '体检' }).closest('section')!
  const cap = () => within(checkupPart()).getByRole('group', { name: '单次体检的 token 上限' })
  const less = () => within(cap()).getByRole('button', { name: '少 5 万' })
  const more = () => within(cap()).getByRole('button', { name: '多 5 万' })
  const capValue = (tokenCap: unknown) => section({ governance: { ...DEFAULT_SECTION.governance, scan: { tokenCap } } })
  const HINT = '单次体检发送给模型的 token 上限（估算值）。'
  const INFO = ['记忆梦境里的体检也按它算。', '查不完的留到下一次体检接着查；调高能一次查更多，用量也更多。', '默认 200,000。']

  it('缺省 200,000 token，说明写清是什么，「i」里写查不完怎么办、缺省值；加一次 250,000，保存确认写前后值，只写 governance.scan.tokenCap', async () => {
    const { form } = setup()
    open('怎么管')
    expect(cap()).toHaveTextContent('200,000 token')
    expect(cap()).toHaveAccessibleDescription(HINT)
    fireEvent.click(within(checkupPart()).getByRole('button', { name: '关于单次体检的 token 上限' }))
    for (const text of INFO) expect(within(checkupPart()).getByText(text)).toBeInTheDocument()
    fireEvent.click(more())
    expect(cap()).toHaveTextContent('250,000 token')
    expect(screen.getByRole('tab', { name: /^怎么管/ }).querySelector('.pm-dirty-dot')).not.toBeNull()
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['单次体检的 token 上限：200,000 token → 250,000 token'])
    await clickDialogSave()
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['governance', 'scan', 'tokenCap'], value: 250_000 }])
  })

  it('配置文件里写 0 或负数：显示服务端实际用的 200,000；写 1,500,000：照实显示，加号置灰，减一次回到 1,000,000', () => {
    setup({ value: capValue(0) })
    open('怎么管')
    expect(cap()).toHaveTextContent('200,000 token')
    cleanup()
    setup({ value: capValue(1_500_000) })
    open('怎么管')
    expect(cap()).toHaveTextContent('1,500,000 token')
    expect(more()).toBeDisabled()
    fireEvent.click(less())
    expect(cap()).toHaveTextContent('1,000,000 token')
  })

  it('配置文件关掉体检：置灰，说明换成原因', () => {
    setup({ value: section({ governance: { ...DEFAULT_SECTION.governance, enabled: false } }) })
    open('怎么管')
    expect(cap().closest('.pm-setting')).toHaveClass('pm-setting--disabled')
    expect(cap()).toHaveAccessibleDescription('体检已在配置文件里关闭')
    for (const button of within(cap()).getAllByRole('button')) expect(button).toBeDisabled()
  })

  it('从记忆页的「改 token 上限」进来：切到「怎么管」，焦点落在这一项的加号上；页面已开着时再点一次也翻过去', async () => {
    const nav = createNavStore(undefined, { openSettings: vi.fn() })
    nav.openSettings('checkupTokenCap')
    const form = createFakeConfigForm()
    renderInShell(<SettingsPage form={form} onOpenMemoryPage={vi.fn()} now={NOW} nav={nav} />, createFakeGateway({ views: { pending: pending(), health: health(NOW), library: library(3) } }))
    expect(screen.getByRole('tab', { name: /^怎么管/ })).toHaveAttribute('aria-selected', 'true')
    // 进来是为了调高：焦点落在加号上
    await waitFor(() => { expect(document.activeElement).toBe(within(cap()).getByRole('button', { name: '多 5 万' })) })
    expect(nav.takeSettingsFocus()).toBeUndefined()
    open('记什么')
    act(() => { nav.openSettings('checkupTokenCap') })
    expect(screen.getByRole('tab', { name: /^怎么管/ })).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => { expect(cap()).toContainElement(document.activeElement as HTMLElement) })
  })

  it('设置页没挂上时记号没人取走：之后从别的入口打开设置（不带要跳的项），清掉旧记号', () => {
    const nav = createNavStore(undefined, { openSettings: vi.fn() })
    nav.openSettings('checkupTokenCap')
    nav.openSettings()
    expect(nav.takeSettingsFocus()).toBeUndefined()
  })

  it('英文', () => {
    const enT = createTranslator(en)
    expect(enT('settings.scanTokenCap.label')).toBe('Token limit per checkup')
    expect(enT('settings.scanTokenCap.value', { n: '200,000' })).toBe('200,000 tokens')
    expect(enT('settings.scanTokenCap.hint')).toBe('The most tokens one checkup sends to the model (estimated).')
    expect(enT('settings.scanTokenCap.info.dreams')).toBe('Checkups inside Brewing Dreams use this limit too.')
    expect(enT('settings.scanTokenCap.info.rest')).toBe("Whatever doesn't fit continues in the next checkup. Raising it checks more at once and uses more tokens.")
    expect(enT('settings.scanTokenCap.info.range')).toBe('Default 200,000.')
  })
})

describe('怎么用 › 检索：每次检索最多返回', () => {
  const searchPart = () => screen.getByRole('heading', { level: 3, name: '检索' }).closest('section')!
  const budget = () => within(searchPart()).getByRole('group', { name: '每次检索最多返回' })
  const less = () => within(budget()).getByRole('button', { name: '少 500 字' })
  const more = () => within(budget()).getByRole('button', { name: '多 500 字' })
  const searchValue = (outputCharBudget: unknown) => section({ search: { ...DEFAULT_SECTION.search, outputCharBudget } })
  const hint = () => budget().closest('.pm-setting')!.querySelector('.pm-setting-hint')
  const CLEAR = '原来的原话段数上限不再使用，一并清除。'

  it('排在检索策略后面、语义检索前面，一直显示；缺省 7,500 字，加一次 8,000 字，再减回 7,500 字；名称下面没有说明行', () => {
    setup()
    open('怎么用')
    const labels = [...searchPart().querySelectorAll('.pm-setting-label')].map(el => el.textContent)
    expect(labels).toEqual(['检索策略', '检索工具输出', '每次检索最多返回', '语义检索', '接口和模型'])
    expect(budget()).toHaveTextContent('7,500 字')
    expect(hint()).toBeNull()
    expect(budget()).not.toHaveAttribute('aria-describedby')
    fireEvent.click(more())
    expect(budget()).toHaveTextContent('8,000 字')
    expect(hint()).toBeNull()
    fireEvent.click(less())
    expect(budget()).toHaveTextContent('7,500 字')
    expect(within(searchPart()).queryByText(/^已改/)).toBeNull()
  })

  it('配置文件里写 30,000：照实显示、不带「已改」，加号置灰，减一次到 20,000 字、加号仍置灰', () => {
    setup({ value: searchValue(30_000) })
    open('怎么用')
    expect(within(searchPart()).queryByText(/^已改/)).toBeNull()
    expect(budget()).toHaveTextContent('30,000 字')
    expect(more()).toBeDisabled()
    fireEvent.click(less())
    expect(budget()).toHaveTextContent('20,000 字')
    expect(more()).toBeDisabled()
    expect(within(searchPart()).queryByText(/^已改/)).toBeNull()
  })

  it('配置文件里写 2,000：显示 3,000 字（服务端拿去和阈值比的值）、不带「已改」，减号置灰', () => {
    setup({ value: searchValue(2000) })
    open('怎么用')
    expect(budget()).toHaveTextContent('3,000 字')
    expect(less()).toBeDisabled()
    expect(within(searchPart()).queryByText(/^已改/)).toBeNull()
  })

  it('配置文件里写 8,000.9：显示 8,000 字', () => {
    setup({ value: searchValue(8000.9) })
    open('怎么用')
    expect(budget()).toHaveTextContent('8,000 字')
  })

  it('检索来源是只查记忆时照常能调', () => {
    setup({ value: section({ search: { ...DEFAULT_SECTION.search, source: 'memory' } }) })
    open('怎么用')
    expect(budget().closest('.pm-setting')).not.toHaveClass('pm-setting--disabled')
    expect(less()).toBeEnabled()
  })

  it('改了以后「怎么用」页签带圆点；保存确认写「每次检索最多返回：7,500 字 → 7,000 字」、不提重新带入，只写 search.outputCharBudget', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.click(less())
    expect(screen.getByRole('tab', { name: /^怎么用/ }).querySelector('.pm-dirty-dot')).not.toBeNull()
    expect(screen.getByRole('tab', { name: /^怎么管/ }).querySelector('.pm-dirty-dot')).toBeNull()
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['每次检索最多返回：7,500 字 → 7,000 字'])
    expect(within(saveDialog()).queryByText(/重新带入记忆/)).toBeNull()
    expect(within(saveDialog()).queryByText(CLEAR)).toBeNull()
    await clickDialogSave()
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['search', 'outputCharBudget'], value: 7000 }])
  })

  it.each([
    [7500, 12_000, true],
    [8000, 12_000, false],
    [12_000, 7500, false],
    [7000, 7500, false],
  ])('从 %i 字调到 %i 字：确认框提醒会同时调高裁剪阈值 = %s', (from, to, isShown) => {
    setup({ value: searchValue(from) })
    open('怎么用')
    for (let n = from; n !== to; n += to > from ? 500 : -500) fireEvent.click(to > from ? more() : less())
    fireEvent.click(save())
    expect(confirmLines()).toEqual([`每次检索最多返回：${from.toLocaleString('en-US')} 字 → ${to.toLocaleString('en-US')} 字`])
    expect(within(saveDialog()).queryAllByText('会同时调高 DeepSeek Harness 的工具结果裁剪阈值，其他工具的长结果也会更占上下文。')).toHaveLength(isShown ? 1 : 0)
  })

  it('配置里留着原话段数上限：改字数时确认框写明一并清除，保存后配置里不再有它', async () => {
    const { form } = setup({ value: section({ search: { ...DEFAULT_SECTION.search, dialogueTokenBudget: 600 } }) })
    open('怎么用')
    fireEvent.click(less())
    fireEvent.click(save())
    expect(within(saveDialog()).getByText(CLEAR)).toBeInTheDocument()
    await clickDialogSave()
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.value.search).toEqual({ ...DEFAULT_SECTION.search, outputCharBudget: 7000 })
  })

  it('配置里留着原话段数上限，只改别的项：确认框不提，旧值原样留着', async () => {
    const { form } = setup({ value: section({ search: { ...DEFAULT_SECTION.search, dialogueTokenBudget: 600 } }) })
    open('怎么用')
    fireEvent.click(tab('检索策略', '只查记忆'))
    fireEvent.click(save())
    expect(within(saveDialog()).queryByText(CLEAR)).toBeNull()
    await clickDialogSave()
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.value.search).toMatchObject({ source: 'memory', dialogueTokenBudget: 600 })
  })

  it('配置只读时五个步进项都置灰，「更多运行条件」照常能点开', () => {
    setup({ writable: false })
    open('怎么用')
    for (const button of within(budget()).getAllByRole('button')) expect(button).toBeDisabled()
    open('怎么管')
    const dreams = screen.getByRole('heading', { level: 3, name: /^记忆梦境/ }).closest('section')!
    fireEvent.click(within(dreams).getByRole('button', { name: '更多运行条件' }))
    for (const name of ['两次运行的最短间隔', '记忆变化最少', '新消息最少', '最短空闲时间']) {
      for (const button of within(within(dreams).getByRole('group', { name })).getAllByRole('button')) expect(button).toBeDisabled()
    }
  })

  it('英文界面的确认框：调高裁剪阈值、清除原话段数上限各一行', () => {
    const form = createFakeConfigForm({ value: section({ search: { ...DEFAULT_SECTION.search, dialogueTokenBudget: 600 } }) })
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(screen.getByRole('tab', { name: 'How to use' }))
    const step = (name: string) => { fireEvent.click(screen.getByRole('button', { name })) }
    const effects = () => [...screen.getByRole('dialog').querySelectorAll('.pm-settings-effects p')].map(el => el.textContent)
    const RAISE = "This also raises DeepSeek Harness's trim limit for tool results, so long results from other tools take up more context too."
    const CLEARED = 'The old limit on past-conversation passages is no longer used and will be cleared too.'
    step('500 characters more')
    step('Save')
    expect(effects()).toEqual([RAISE, CLEARED])
    step('Cancel')
    step('500 characters fewer')
    step('500 characters fewer')
    step('Save')
    expect(effects()).toEqual([CLEARED])
  })

  it('英文界面：More run conditions、「3 edited」、五项的名称和值都有英文，文案里没有 host', () => {
    const form = createFakeConfigForm({ value: section({ search: { ...DEFAULT_SECTION.search, outputCharBudget: 5000 }, brewingDreams: { ...DEFAULT_SECTION.brewingDreams, minIntervalDays: 1, minChanges: 1, minNewMessages: 1, idleMinutes: 1 } }) })
    render(<PanelShell gateway={createFakeGateway({ views: { library: library(3) } })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: /^How to use/ }))
    const how = screen.getByRole('tabpanel', { name: /^How to use/ })
    expect(within(how).queryByText(/edited/i)).toBeNull()
    const search = within(how).getByRole('group', { name: 'Max length per search' })
    expect(search).toHaveTextContent('5,000 characters')
    expect(within(search).getByRole('button', { name: '500 characters fewer' })).toBeEnabled()
    expect(within(search).getByRole('button', { name: '500 characters more' })).toBeEnabled()
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: /^How to manage/ }))
    const manage = screen.getByRole('tabpanel', { name: /^How to manage/ })
    expect(within(manage).getByText('3 edited')).toBeInTheDocument()
    fireEvent.click(within(manage).getByRole('button', { name: 'More run conditions' }))
    expect(within(manage).getByRole('group', { name: 'Minimum interval between runs' })).toHaveTextContent('1 day')
    expect(within(manage).getByRole('group', { name: 'Minimum changed memories' })).toHaveTextContent('1 memory')
    expect(within(manage).getByRole('group', { name: 'Minimum new messages' })).toHaveTextContent('1 message')
    expect(within(manage).getByRole('group', { name: 'Minimum idle time' })).toHaveTextContent('1 minute')
    expect(within(manage).getAllByText('Edited')).toHaveLength(3)
    const keys = Object.keys(en).filter(k => /^settings\.(more|moreConditions|dreamsInterval|dreamsChanges|dreamsMessages|dreamsIdle|searchOutput)\b/.test(k))
    expect(keys.length).toBeGreaterThan(20)
    for (const key of keys) {
      expect(en[key as keyof typeof en]).not.toMatch(/\bhost\b/i)
      expect(zh[key as keyof typeof zh]).not.toMatch(/宿主/)
    }
  })
})
