// 设置页的分页和检索、对话原文记录库、模型选择读不出：页内顶部标签、每页的小节、新加的几项设置的读写和说明。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CheckupView, HealthView, LibraryView, MemoryCommand, MemoryCommandResult, ModelChoices, SelectionRead } from '../../../../src/gui/contract.ts'
import { createFakeGateway, type FakeGateway } from '../../../gateway.fake.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en, zh } from '../../../locales.ts'
import { deferred, gatewayWithViews, memory, NOW, renderInShell } from '../../../test-utils.tsx'
import { checkupView, healthLayer, healthView, libraryView, pendingView } from '../../../test-views.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage, settingsPageCss } from './SettingsPage.tsx'
import { clickDialogSave, clickSave, confirmLines, save } from './test-settings.tsx'

const CHOICES: ModelChoices = [
  { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-pro', name: 'DeepSeek Pro', efforts: [] }] },
  { id: 'provider-x', name: 'Provider X', models: [{ id: 'model-x', name: 'Model X', efforts: [] }] },
]
const library = (): LibraryView => libraryView({
  memoryRoot: '/home/me/.dsh/memories',
  layers: [{ layer: { kind: 'global' }, items: [memory({ id: 'm1' })] }],
})
const health = (): HealthView => healthView({ layers: [healthLayer({ totalMemories: 1, score: 90, lastCheckupAt: NOW })] })
const checkups = (selections?: { checkup: SelectionRead; expansion?: SelectionRead; dreams?: SelectionRead }, model: CheckupView['model'] = null): CheckupView => checkupView({ model, ...(selections !== undefined ? { selections } : {}) })

type Records = Extract<MemoryCommandResult, { ok: true }>['dialogueRecords']

function setup(opts: {
  value?: Record<string, unknown>
  view?: CheckupView
  /** dialogue-records-state 依次回的状态；用完了重复最后一个。'failed' = 读不出。 */
  records?: Array<Records | 'failed'>
  respond?: (command: MemoryCommand) => MemoryCommandResult | Promise<MemoryCommandResult> | undefined
  session?: 'none'
} = {}) {
  const records = [...(opts.records ?? [{ status: 'ready' }])]
  const gateway = createFakeGateway({
    views: { pending: pendingView(), health: health(), library: library(), checkups: opts.view ?? checkups({ checkup: null, expansion: null }) },
    respond: (command) => {
      const custom = opts.respond?.(command)
      if (custom !== undefined) return custom
      if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
      if (command.cmd === 'dialogue-records-state') {
        const next = records.length > 1 ? records.shift()! : records[0]!
        return next === 'failed' ? { ok: false, cmd: command.cmd, code: 'failed' } : { ok: true, cmd: command.cmd, dialogueRecords: next }
      }
      return { ok: true, cmd: command.cmd }
    },
    ...(opts.session === 'none' ? { session: { kind: 'none' } as const } : {}),
  })
  const form = createFakeConfigForm({ value: opts.value ?? structuredClone(DEFAULT_SECTION) })
  const view = renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
  return { form, ...view }
}

const section = (patch: Record<string, unknown>) => ({ ...structuredClone(DEFAULT_SECTION), ...patch })
const pageTab = (name: RegExp | string) => within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name })
const open = (name: string) => { fireEvent.click(pageTab(new RegExp(`^${name}`))) }
const panel = () => screen.getByRole('tabpanel')
const seg = (group: string, name: string) => within(screen.getByRole('tablist', { name: group })).getByRole('tab', { name })
const sw = (name: string) => screen.getByRole('switch', { name })
const sent = (gateway: FakeGateway, cmd: MemoryCommand['cmd']) => gateway.executed.filter(e => e.command.cmd === cmd).map(e => e.command)

describe('页内顶部标签', () => {
  it('四个标签：记什么、怎么用、怎么管、其他设置；打开时停在「记什么」，只显示它那一页', () => {
    setup()
    const tabs = within(screen.getByRole('tablist', { name: '设置分页' })).getAllByRole('tab')
    expect(tabs.map(tab => tab.textContent)).toEqual(['记什么', '怎么用', '怎么管', '其他设置'])
    expect(pageTab('记什么')).toHaveAttribute('aria-selected', 'true')
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1)
    expect(within(panel()).getByRole('radiogroup', { name: '场景' })).toBeInTheDocument()
    expect(screen.queryByRole('switch', { name: '记忆附带出处原话' })).toBeNull()
  })

  it('点标签换页，选中的滑块平移到那一格', () => {
    const { container } = setup()
    const indicator = container.querySelector('.pm-settings-tabs .pm-tabs-indicator') as HTMLElement
    expect(indicator.style.transform).toBe('translateX(0%)')
    open('怎么管')
    expect(pageTab('怎么管')).toHaveAttribute('aria-selected', 'true')
    expect(indicator.style.transform).toBe('translateX(200%)')
    expect(within(panel()).getByRole('heading', { name: '体检' })).toBeInTheDocument()
  })

  it('键盘：方向键切到相邻的标签，焦点跟过去；Home、End 到两头', () => {
    setup()
    pageTab('记什么').focus()
    fireEvent.keyDown(pageTab('记什么'), { key: 'ArrowRight' })
    expect(pageTab('怎么用')).toHaveAttribute('aria-selected', 'true')
    expect(pageTab('怎么用')).toHaveFocus()
    fireEvent.keyDown(pageTab('怎么用'), { key: 'End' })
    expect(pageTab('其他设置')).toHaveFocus()
    fireEvent.keyDown(pageTab('其他设置'), { key: 'ArrowRight' })
    expect(pageTab('记什么')).toHaveAttribute('aria-selected', 'true')
  })

  it('切标签不丢草稿：别的页上改了的值还在，保存一次写进几页的改动', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.change(screen.getByLabelText('带入上限（token）'), { target: { value: '5000' } })
    open('其他设置')
    fireEvent.click(seg('主题色', '大肥鱼主题色'))
    open('记什么')
    open('怎么用')
    expect(screen.getByLabelText('带入上限（token）')).toHaveValue('5000')
    await clickSave(form)
    expect(form.calls[0]!.ops).toEqual([
      { op: 'set', path: ['snapshotTokenBudget'], value: 5000 },
      { op: 'set', path: ['accent'], value: 'blue-whale' },
    ])
  })

  it('「其他设置」里有记忆查看的时间线开关：标「实验性」，缺省开，关掉写 timelineView', async () => {
    const { form } = setup()
    open('其他设置')
    const toggle = sw('按时间线查看记忆')
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(within(toggle.closest('.pm-setting') as HTMLElement).getByText('实验性')).toBeInTheDocument()
    fireEvent.click(toggle)
    await clickSave(form)
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['timelineView'], value: false }])
  })

  it('有未保存修改的页，标签上带一个小圆点；保存行写几项、在哪几页；保存后圆点消失', async () => {
    const { form } = setup()
    open('怎么管')
    fireEvent.click(seg('提醒的灵敏度', '积极'))
    open('其他设置')
    fireEvent.click(seg('主题色', '大肥鱼主题色'))
    open('怎么用')
    expect(pageTab(/^怎么管/)).toHaveAccessibleName('怎么管，有未保存的修改')
    expect(pageTab(/^其他设置/)).toHaveAccessibleName('其他设置，有未保存的修改')
    expect(pageTab('怎么用')).toHaveAccessibleName('怎么用')
    expect(pageTab('记什么')).toHaveAccessibleName('记什么')
    expect(screen.getByText('2 项改动未保存（怎么管、其他设置）')).toBeInTheDocument()
    await clickSave(form)
    expect(pageTab('怎么管')).toHaveAccessibleName('怎么管')
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
  })

  it('保存按钮在每一页都是同一个，始终在页面上', () => {
    setup()
    for (const name of ['记什么', '怎么用', '怎么管', '其他设置']) {
      open(name)
      expect(screen.getAllByRole('button', { name: '保存' })).toHaveLength(1)
    }
  })
})

describe('「怎么用」：带入、检索、核对', () => {
  it('三个小节，标题和一句说明在卡外；不出现「高级设置」「检索输出长度」和工具结果开关', () => {
    setup()
    open('怎么用')
    const sections = within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)
    expect(sections).toEqual(['带入', '检索', '记忆溯源'])
    expect(within(panel()).getByText('新对话开始时和对话自动压缩后，自动带入的记忆。').closest('.pm-group-card')).toBeNull()
    const names = [...panel().querySelectorAll('.pm-sec-title, .pm-setting-label')].map(el => el.textContent).join('|')
    expect(names).not.toMatch(/高级设置|检索输出长度/)
    expect(screen.queryByRole('switch', { name: /工具结果/ })).toBeNull()
  })

  it('检索小节的顺序：检索策略、最多返回、语义检索和它的「接口和模型」；没有「高级」，没有缩进的子项，卡下没有脚注', () => {
    setup()
    open('怎么用')
    const search = within(panel()).getByRole('heading', { name: '检索' }).closest('section')!
    const labels = [...search.querySelectorAll('.pm-setting-label')].map(el => el.textContent)
    expect(labels).toEqual(['检索策略', '检索工具输出', '每次检索最多返回', '语义检索', '接口和模型'])
    expect(within(search).queryByRole('button', { name: '高级' })).toBeNull()
    expect(search.querySelector('.pm-setting--sub')).toBeNull()
    expect(search.lastElementChild).toHaveClass('pm-group-card')
  })

  it('设置页没有原话扩查的开关和扩查用的模型；体检、记忆梦境的模型选择照常列模型、能选', async () => {
    const { gateway } = setup({ view: checkups({ checkup: null, expansion: null, dreams: null }) })
    for (const name of ['记什么', '怎么用', '怎么管', '其他设置']) {
      open(name)
      expect(panel().textContent).not.toMatch(/扩查/)
      expect(screen.queryByRole('switch', { name: /扩查/ })).toBeNull()
      expect(screen.queryByRole('combobox', { name: /扩查/ })).toBeNull()
    }
    open('怎么管')
    const checkup = screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement
    const dreams = screen.getByRole('combobox', { name: '记忆梦境用的模型' }) as HTMLSelectElement
    await waitFor(() => { expect(checkup.querySelectorAll('optgroup')).toHaveLength(2) })
    expect(dreams.querySelectorAll('optgroup')).toHaveLength(2)
    expect([checkup.disabled, dreams.disabled]).toEqual([false, false])
    expect(checkup.selectedOptions[0]).toHaveTextContent('跟随默认模型')
    expect(dreams.selectedOptions[0]).toHaveTextContent('跟随体检用的模型')
    const pro = [...dreams.querySelectorAll('option')].find(o => o.textContent === 'DeepSeek Pro')!
    await act(async () => { fireEvent.change(dreams, { target: { value: pro.value } }) })
    expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'dreams', selection: { provider: 'deepseek-official', model: 'deepseek-pro' } }])
  })

  it('旧配置文件（没有 search 段）打开不报错：检索策略两路都查、附带原话开', async () => {
    setup()
    open('怎么用')
    expect(seg('检索策略', '两路都查')).toHaveAttribute('aria-selected', 'true')
    expect(sw('记忆附带出处原话')).toHaveAttribute('aria-checked', 'true')
  })

  it('读配置里写的值；旧配置留着的 queryExpansion 不出开关，保存别的检索项时原样留着、不写不删', async () => {
    const { form } = setup({ value: section({ search: { source: 'dialogue', memoryQuotes: false, queryExpansion: false } }) })
    open('怎么用')
    expect(seg('检索策略', '只查原话')).toHaveAttribute('aria-selected', 'true')
    expect(sw('记忆附带出处原话')).toHaveAttribute('aria-checked', 'false')
    expect(screen.queryByRole('switch', { name: /扩查/ })).toBeNull()
    fireEvent.click(seg('检索策略', '两路都查'))
    await clickSave(form)
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['search', 'source'], value: 'both' }])
    expect(form.value.search).toMatchObject({ source: 'both', queryExpansion: false })
  })

  it('检索策略、附带原话改了进草稿，保存写各自的配置键；确认框用新的项名', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查原话'))
    fireEvent.click(sw('记忆附带出处原话'))
    expect(sw('记忆附带出处原话')).toHaveAttribute('aria-checked', 'false')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['检索策略：两路都查 → 只查原话', '记忆附带出处原话：开 → 关'])
    // 检索策略、附带原话会让开着的对话重新带入记忆
    expect(screen.getByText(/重新带入记忆/)).toBeInTheDocument()
    await clickDialogSave()
    expect(form.value.search).toMatchObject({ source: 'dialogue', memoryQuotes: false })
  })

  it('检索工具输出：排在检索策略下面，缺省关；打开后保存写配置键，不说会重新带入记忆', async () => {
    const { form } = setup()
    open('怎么用')
    expect(sw('检索工具输出')).toHaveAttribute('aria-checked', 'false')
    expect(seg('检索策略', '两路都查').compareDocumentPosition(sw('检索工具输出')) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    fireEvent.click(sw('检索工具输出'))
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['检索工具输出：关 → 开'])
    expect(screen.queryByText(/重新带入记忆/)).toBeNull()
    await clickDialogSave()
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['search', 'dialogueToolResults'], value: true }])
  })

  it('检索工具输出：只查记忆时换一句说明，开关照常能改', () => {
    setup({ value: section({ search: { source: 'memory', dialogueToolResults: true } }) })
    open('怎么用')
    expect(sw('检索工具输出')).toHaveAttribute('aria-checked', 'true')
    expect(sw('检索工具输出')).toBeEnabled()
    expect(screen.getByText('检索策略是「只查记忆」时不查原话，这项只影响 Agent 按引用查看原对话。')).toBeInTheDocument()
  })

  it('「附带原话」只是一个开关，没有分档', () => {
    setup()
    open('怎么用')
    const item = sw('记忆附带出处原话').closest('.pm-setting')!
    expect(within(item as HTMLElement).queryByRole('tablist')).toBeNull()
  })

  it('核对的「i」跟着「记忆附带出处原话」换：开着时弹出多一段先看附带的原话', () => {
    setup()
    open('怎么用')
    const evidenceInfo = () => within(seg('核对溯源策略', '主动核对').closest('.pm-setting') as HTMLElement).getByRole('button', { name: '关于核对溯源策略' })
    fireEvent.click(evidenceInfo())
    expect(screen.getByText('另外，「记忆附带出处原话」开着时，Agent 先看附带的原话，不够再回到原对话。')).toBeInTheDocument()
    fireEvent.click(evidenceInfo())
    fireEvent.click(sw('记忆附带出处原话'))
    fireEvent.click(evidenceInfo())
    expect(screen.getByText(/^主动核对：/)).toBeInTheDocument()
    expect(screen.queryByText(/^另外，「记忆附带出处原话」开着时/)).toBeNull()
    expect(seg('核对溯源策略', '遇到矛盾或高风险时')).toHaveAttribute('aria-selected', 'true')
  })
})

describe('检索输出上限没调成时的红字', () => {
  const FAILED = '自动调高工具结果裁剪阈值失败，每次检索实际最多返回 7,782 字。'
  const at = (outputCharBudget: number) => section({ search: { ...DEFAULT_SECTION.search, outputCharBudget } })
  const reply = (result: 'unneeded' | 'ok' | 'failed', effectiveChars = 7782) => (command: MemoryCommand): MemoryCommandResult | undefined =>
    command.cmd === 'search-output-state' ? { ok: true, cmd: command.cmd, searchOutput: { result, effectiveChars } } : undefined
  const step = (name: string) => { fireEvent.click(within(screen.getByRole('group', { name: '每次检索最多返回' })).getByRole('button', { name })) }
  /** 等打开时那次查询回来、画完。 */
  const settled = async (gateway: FakeGateway) => {
    await waitFor(() => { expect(sent(gateway, 'search-output-state')).toHaveLength(1) })
    await act(async () => {})
  }

  it('没调成：名称下面写实际最多返回多少字；调走就收起，调回来又有', async () => {
    const { gateway } = setup({ value: at(12_000), respond: reply('failed') })
    open('怎么用')
    await settled(gateway)
    const text = screen.getByText(FAILED)
    expect(text).toHaveClass('pm-input-invalid')
    expect(text.previousElementSibling).toHaveTextContent('每次检索最多返回')
    expect(text.parentElement!.querySelector('.pm-setting-hint')).toBeNull()
    step('多 500 字')
    expect(screen.queryByText(FAILED)).toBeNull()
    step('少 500 字')
    expect(screen.getByText(FAILED)).toBeInTheDocument()
  })

  it.each(['ok', 'unneeded'] as const)('结果是 %s：没有红字', async (result) => {
    const { gateway } = setup({ value: at(12_000), respond: reply(result, 12_000) })
    open('怎么用')
    await settled(gateway)
    expect(screen.queryByText(/^自动调高工具结果裁剪阈值失败/)).toBeNull()
  })

  it('命令失败：没有红字', async () => {
    const { gateway } = setup({ value: at(12_000), respond: command => command.cmd === 'search-output-state' ? { ok: false, cmd: command.cmd, code: 'failed' } : undefined })
    open('怎么用')
    await settled(gateway)
    expect(screen.queryByText(/^自动调高工具结果裁剪阈值失败/)).toBeNull()
  })

  it('没有会话：不发命令，也没有红字', async () => {
    const { gateway } = setup({ value: at(12_000), respond: reply('failed'), session: 'none' })
    open('怎么用')
    await act(async () => {})
    expect(sent(gateway, 'search-output-state')).toEqual([])
    expect(screen.queryByText(/^自动调高工具结果裁剪阈值失败/)).toBeNull()
  })

  it('会话断开后收起红字', async () => {
    const { gateway } = setup({ value: at(12_000), respond: reply('failed') })
    open('怎么用')
    await settled(gateway)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await act(async () => { gateway.setSession({ kind: 'none' }) })
    expect(screen.queryByText(FAILED)).toBeNull()
  })

  it('改了字数保存成功后重新查一次，按新结果显示；保存被拒时不查', async () => {
    let result: 'ok' | 'failed' = 'ok'
    const { form, gateway } = setup({ value: at(8000), respond: command => reply(result)(command) })
    open('怎么用')
    await settled(gateway)
    result = 'failed'
    step('多 500 字')
    form.rejectNext()
    await clickSave(form)
    expect(sent(gateway, 'search-output-state')).toHaveLength(1)
    await clickSave(form)
    expect(await screen.findByText(FAILED)).toBeInTheDocument()
    expect(sent(gateway, 'search-output-state')).toHaveLength(2)
  })

  const savedOps = (savedChars: number) => [{ op: 'set' as const, path: ['search', 'outputCharBudget'], value: savedChars }]
  const failed = (effectiveChars = 7782): MemoryCommandResult => ({ ok: true, cmd: 'search-output-state', searchOutput: { result: 'failed', effectiveChars } })
  /** 第 n 次查询回 replies[n]（可以是还没回来的）。 */
  const replies = (...list: Array<MemoryCommandResult | Promise<MemoryCommandResult>>) => (command: MemoryCommand) =>
    command.cmd === 'search-output-state' ? list.shift() : undefined
  const RED = /^自动调高工具结果裁剪阈值失败/

  it('红字在时只保存别的项：红字一直在，不再查', async () => {
    const { form, gateway } = setup({ value: at(12_000), respond: replies(failed(), new Promise(() => {})) })
    open('怎么用')
    await settled(gateway)
    fireEvent.click(seg('检索策略', '只查记忆'))
    await clickSave(form)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    expect(sent(gateway, 'search-output-state')).toHaveLength(1)
  })

  it('改了字数保存、新结果还没回来：旧红字已经收起', async () => {
    const { form, gateway } = setup({ value: at(8000), respond: replies(failed(), new Promise(() => {})) })
    open('怎么用')
    await settled(gateway)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    step('少 500 字')
    // 逐次看页面变动，保存过程里红字一帧都不该出现
    let isSeen = false
    const observer = new MutationObserver(() => { isSeen ||= screen.queryByText(RED) !== null })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    await clickSave(form)
    observer.disconnect()
    expect(isSeen).toBe(false)
    expect(screen.queryByText(RED)).toBeNull()
    expect(sent(gateway, 'search-output-state')).toHaveLength(2)
  })

  it('页面开着时别处改小了字数：红字收起，按新值重查', async () => {
    const { form, gateway } = setup({ value: at(12_000), respond: replies(failed(), { ok: true, cmd: 'search-output-state', searchOutput: { result: 'unneeded', effectiveChars: 5000 } }) })
    open('怎么用')
    await settled(gateway)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await act(async () => { form.externalChange(savedOps(5000)) })
    expect(screen.queryByText(RED)).toBeNull()
    expect(sent(gateway, 'search-output-state')).toHaveLength(2)
  })

  it('旧值的查询晚回来：不盖掉新值的结果', async () => {
    const slow = deferred<MemoryCommandResult>()
    const { form, gateway } = setup({ value: at(8000), respond: replies(slow.promise, failed()) })
    open('怎么用')
    await settled(gateway)
    await act(async () => { form.externalChange(savedOps(12_000)) })
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await act(async () => { slow.resolve({ ok: true, cmd: 'search-output-state', searchOutput: { result: 'ok', effectiveChars: 8000 } }) })
    expect(screen.getByText(FAILED)).toBeInTheDocument()
  })

  it('换了会话：先前会话的红字收起，它晚回来的查询也不算数', async () => {
    const slow = deferred<MemoryCommandResult>()
    const { gateway } = setup({ value: at(12_000), respond: replies(failed(), slow.promise, failed(7000)) })
    open('怎么用')
    await settled(gateway)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: '/w/app' }) })
    expect(screen.queryByText(RED)).toBeNull()
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's3', cwd: '/w/app' }) })
    expect(screen.getByText(RED)).toHaveTextContent('7,000 字')
    await act(async () => { slow.resolve(failed()) })
    expect(screen.getByText(RED)).toHaveTextContent('7,000 字')
  })

  it('重查失败：不显示红字', async () => {
    const { form, gateway } = setup({ value: at(12_000), respond: replies(failed(), { ok: false, cmd: 'search-output-state', code: 'failed' }) })
    open('怎么用')
    await settled(gateway)
    expect(screen.getByText(FAILED)).toBeInTheDocument()
    await act(async () => { form.externalChange(savedOps(12_500)) })
    expect(sent(gateway, 'search-output-state')).toHaveLength(2)
    expect(screen.queryByText(RED)).toBeNull()
  })

  it('配置还在读：先不查', async () => {
    const gateway = createFakeGateway()
    renderInShell(<SettingsPage form={createFakeConfigForm({ status: 'loading' })} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    await act(async () => {})
    expect(sent(gateway, 'search-output-state')).toEqual([])
  })

  it('英文界面写同一句', async () => {
    const gateway = createFakeGateway({ respond: command => reply('failed')(command) ?? { ok: true, cmd: command.cmd } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: at(12_000) })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(screen.getByRole('tab', { name: 'How to use' }))
    expect(await screen.findByText("Couldn't raise the trim limit for tool results automatically, so each search actually returns at most 7,782 characters.")).toBeInTheDocument()
  })
})

describe('官方会话工具开着时的说明', () => {
  const HINT = zh['settings.source.hostTools']
  const state = (hasHostSessionTools?: boolean): MemoryCommandResult => ({
    ok: true, cmd: 'search-output-state', searchOutput: { result: 'unneeded', effectiveChars: 7500 },
    ...(hasHostSessionTools === undefined ? {} : { hasHostSessionTools }),
  })
  /** 每次取数依次回的结果。 */
  const replies = (...list: MemoryCommandResult[]) => (command: MemoryCommand) => command.cmd === 'search-output-state' ? list.shift() : undefined
  const openSearch = async (gateway: FakeGateway) => {
    open('怎么用')
    await waitFor(() => { expect(sent(gateway, 'search-output-state')).toHaveLength(1) })
    await act(async () => {})
  }

  it('开着：检索策略的说明下面多一行，和说明同一种样式', async () => {
    const { gateway } = setup({ respond: replies(state(true)) })
    await openSearch(gateway)
    const line = screen.getByText(HINT)
    expect(line).toHaveClass('pm-setting-hint')
    expect(line.previousElementSibling).toHaveTextContent(zh['settings.source.hint'])
    expect(within(line.closest('.pm-setting') as HTMLElement).getByRole('tablist', { name: '检索策略' })).toBeInTheDocument()
  })

  it.each([
    ['没开', state(false)],
    ['判断不了（没有这一项）', state()],
    ['命令失败', { ok: false, cmd: 'search-output-state', code: 'failed' } satisfies MemoryCommandResult],
  ])('%s：不显示，说明下面什么都没有', async (_, result) => {
    const { gateway } = setup({ respond: replies(result) })
    await openSearch(gateway)
    expect(screen.queryByText(HINT)).toBeNull()
    expect(screen.getByText(zh['settings.source.hint']).nextElementSibling).toBeNull()
  })

  it('开着，但检索只查记忆、记忆下面也不附原话：不显示（这时检索不会带回原话）', async () => {
    const { gateway } = setup({ respond: replies(state(true)), value: section({ search: { ...(DEFAULT_SECTION as { search?: object }).search, source: 'memory', memoryQuotes: false } }) })
    await openSearch(gateway)
    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('开着，检索只查记忆、但记忆下面附原话：显示（原话照样会带回来）', async () => {
    const { gateway } = setup({ respond: replies(state(true)), value: section({ search: { ...(DEFAULT_SECTION as { search?: object }).search, source: 'memory', memoryQuotes: true } }) })
    await openSearch(gateway)
    expect(screen.getByText(HINT)).toBeInTheDocument()
  })

  it('从开着变成没开：重新打开设置页取数后，说明消失', async () => {
    const respond = replies(state(true), state(false))
    const first = setup({ respond })
    await openSearch(first.gateway)
    expect(screen.getByText(HINT)).toBeInTheDocument()
    first.unmount()
    const second = setup({ respond })
    await openSearch(second.gateway)
    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('页面开着时换了会话：按新会话重新取数，没开就收起', async () => {
    const { gateway } = setup({ respond: replies(state(true), state(false)) })
    await openSearch(gateway)
    expect(screen.getByText(HINT)).toBeInTheDocument()
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: '/w/app' }) })
    expect(sent(gateway, 'search-output-state')).toHaveLength(2)
    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('英文界面写同一句', async () => {
    const gateway = createFakeGateway({ respond: command => command.cmd === 'search-output-state' ? state(true) : { ok: true, cmd: command.cmd } })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: section({}) })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(screen.getByRole('tab', { name: 'How to use' }))
    expect(await screen.findByText(en['settings.source.hostTools'])).toBeInTheDocument()
  })
})

describe('模型选择器', () => {
  it('体检、记忆梦境两个模型选择器共用一次列模型', async () => {
    const { gateway } = setup()
    await waitFor(() => { expect(sent(gateway, 'list-models')).toHaveLength(1) })
    open('怎么管')
    open('怎么用')
    expect(sent(gateway, 'list-models')).toHaveLength(1)
  })

  it('上一个发布版写的体检视图（没有 selections）：两个选择器都写「无法确认当前选择」、置灰，不按 model 猜、不显示成跟随', async () => {
    setup({ view: checkups(undefined, { provider: 'provider-x', model: 'model-x' }) })
    open('怎么管')
    const checkup = screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement
    await waitFor(() => { expect(checkup.selectedOptions[0]).toHaveTextContent('无法确认当前选择') })
    expect(checkup).toBeDisabled()
    const dreams = screen.getByRole('combobox', { name: '记忆梦境用的模型' }) as HTMLSelectElement
    expect(dreams.selectedOptions[0]).toHaveTextContent('无法确认当前选择')
    expect(dreams).toBeDisabled()
  })
})

describe('模型选择读不出', () => {
  it('体检用的模型：显示「读不出当前选择」加一句说明，不显示成跟随', async () => {
    setup({ view: checkups({ checkup: 'unreadable', expansion: null }) })
    open('怎么管')
    const checkup = screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement
    await waitFor(() => { expect(checkup.selectedOptions[0]).toHaveTextContent('读不出当前选择') })
    expect(screen.getByText('保存的模型选择读不出，体检先停下。重新选一次就能恢复。')).toBeInTheDocument()
  })

  it('重新选一次：存下新选的，视图换成读得出的值后说明消失；选「跟随」也算重选', async () => {
    const { gateway } = setup({ view: checkups({ checkup: 'unreadable', expansion: null }) })
    open('怎么管')
    const picker = () => screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement
    await waitFor(() => { expect(picker().querySelectorAll('optgroup')).toHaveLength(2) })
    await act(async () => { fireEvent.change(picker(), { target: { value: '' } }) })
    expect(sent(gateway, 'set-model-selection')).toEqual([{ cmd: 'set-model-selection', key: 'checkup', selection: null }])
    expect(picker().selectedOptions[0]).toHaveTextContent('跟随默认模型')
    act(() => { gateway.setView('checkups', checkups({ checkup: null, expansion: null })) })
    expect(screen.queryByText(/读不出/)).toBeNull()
  })

  it('没选过（文件不存在）时照常显示跟随，没有读不出的说明', () => {
    setup()
    open('怎么管')
    expect((screen.getByRole('combobox', { name: '体检用的模型' }) as HTMLSelectElement).selectedOptions[0]).toHaveTextContent('跟随默认模型')
    expect(screen.queryByText(/读不出/)).toBeNull()
  })

  it('英文界面：读不出的选项和说明都是英文', async () => {
    const gateway = createFakeGateway({
      views: { pending: pendingView(), health: health(), library: library(), checkups: checkups({ checkup: 'unreadable', expansion: 'unreadable' }) },
      respond: command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: CHOICES } : { ok: true, cmd: command.cmd, dialogueRecords: { status: 'none' } },
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    expect((screen.getByRole('combobox', { name: 'Model for checkups' }) as HTMLSelectElement).selectedOptions[0]).toHaveTextContent("Couldn't read the current choice")
    expect(screen.getByText("The saved model choice couldn't be read, so checkups are paused. Choose again to fix it.")).toBeInTheDocument()
  })
})

describe('「怎么管」：体检、记忆梦境、存储', () => {
  it('三个小节；体检的小节说明讲开了记忆梦境的范围不跑自动体检；记忆梦境标「实验性」，没有按范围的开关（开关在记忆页），有档位和模型', () => {
    setup()
    open('怎么管')
    expect(within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['记忆梦境（Brewing Dreams） 实验性', '体检', '存储'])
    expect(screen.getByText('检查记忆有没有冲突、过时，有问题时提醒你。开了记忆梦境的范围由梦境定期整理，不跑自动体检。')).toBeInTheDocument()
    const dreams = within(panel()).getByRole('heading', { name: /^记忆梦境/ }).closest('section')!
    expect(within(dreams).getByText('实验性')).toHaveClass('pm-chip--neutral')
    expect(within(dreams).queryByRole('switch')).toBeNull()
    expect(within(dreams).getByRole('tablist', { name: '改重要记忆前' })).toBeInTheDocument()
    expect(within(dreams).getByRole('combobox', { name: '记忆梦境用的模型' })).toBeInTheDocument()
    expect(screen.queryByText('历史版本保留')).toBeNull()
  })

  it('设置页没有「状态变了时提醒复查」开关；配置文件里开着的 governance.relatedRecheck，改别的项保存时原样不动', async () => {
    const { form } = setup({ value: section({ governance: { enabled: true, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global', relatedRecheck: true } }) })
    open('怎么管')
    expect(screen.queryByText(/提醒复查相关的决定/)).toBeNull()
    fireEvent.click(screen.getByRole('tab', { name: '积极' }))
    await clickSave(form)
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['governance', 'health', 'sensitivity'], value: 'proactive' }])
  })

  it('配置文件关掉体检：梦境由我来定的类型那一组带着置灰原因', () => {
    setup({ value: section({ governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } }) })
    open('怎么管')
    expect(within(panel()).getByRole('group', { name: '哪些类型算重要记忆' })).toHaveAccessibleDescription('体检已在配置文件里关闭')
  })

  it('存储的顺序：记忆文件位置、对话原文记录库、历史版本、删除的记忆', () => {
    setup()
    open('怎么管')
    const storage = within(panel()).getByRole('heading', { name: '存储' }).closest('section')!
    expect([...storage.querySelectorAll('.pm-setting-label')].map(el => el.textContent)).toEqual(['记忆文件位置', '对话原文记录库', '自动清理 14 天以前的历史版本', '删除的记忆'])
  })
})

describe('对话原文记录库', () => {
  const records = () => within(panel()).getByText('对话原文记录库', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement

  it('说明写明原话检索和附带原话都从这里找；「i」里写是会话日志的本机副本、用得上时在后台建、用不上后可以删除', () => {
    setup()
    open('怎么管')
    expect(within(records()).getByText('原话检索和「记忆附带出处原话」都从这里找过往对话。')).toBeInTheDocument()
    fireEvent.click(within(records()).getByRole('button', { name: '关于对话原文记录库' }))
    expect(records()).toHaveTextContent('它是会话日志在本机的一份副本')
    expect(records()).toHaveTextContent('在后台自动建')
    expect(records()).toHaveTextContent('两样都用不上后可以删除，之后不再建')
  })

  it.each([
    [{ status: 'ready' } as const, '已建好', ''],
    [{ status: 'building', sessions: 128 } as const, '正在后台建，已收录 128 个会话', '建好前，原话检索只能搜到已收录的会话。'],
    [{ status: 'rebuilding' } as const, '正在重建', '重建期间照常用旧的，建好后自动替换。'],
    [{ status: 'none' } as const, '还没建', '会在后台自动建。'],
  ])('打开设置页时现取一次状态：%o', async (state, title, detail) => {
    const { gateway } = setup({ records: [state] })
    open('怎么管')
    expect(await within(records()).findByText(title)).toBeInTheDocument()
    if (detail !== '') expect(within(records()).getByText(detail)).toBeInTheDocument()
    expect(sent(gateway, 'dialogue-records-state')).toHaveLength(1)
  })

  it('没建、也用不上：写现在用不上、不会建；没有删除按钮', async () => {
    setup({ records: [{ status: 'none' }], value: section({ search: { source: 'memory', memoryQuotes: false } }) })
    open('怎么管')
    expect(await within(records()).findByText('现在用不上，不会建。')).toBeInTheDocument()
    expect(within(records()).queryByRole('button', { name: '删除对话原文记录库' })).toBeNull()
  })

  it('删除按钮带着这一项的说明（读屏念完按钮接着念说明）', async () => {
    setup({ records: [{ status: 'ready' }] })
    open('怎么管')
    await within(records()).findByText('已建好')
    expect(within(records()).getByRole('button', { name: '删除对话原文记录库' })).toHaveAccessibleDescription(/^原话检索和「记忆附带出处原话」都从这里找过往对话。/)
  })

  it('状态读不出：写读不到，不显示成没建；照样能点删除', async () => {
    setup({ records: ['failed'] })
    open('怎么管')
    expect(await within(records()).findByText('读不到')).toBeInTheDocument()
    expect(within(records()).queryByText('还没建')).toBeNull()
    expect(within(records()).getByRole('button', { name: '删除对话原文记录库' })).toBeInTheDocument()
  })

  it('删除先原位确认：点下时现查一次状态，确认才删；删完再取一次状态', async () => {
    const { gateway } = setup({ records: [{ status: 'ready' }, { status: 'ready' }, { status: 'none' }] })
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    expect(sent(gateway, 'dialogue-records-state')).toHaveLength(2)
    expect(sent(gateway, 'delete-dialogue-records')).toEqual([])
    const ask = within(records()).getByRole('group', { name: '删除对话原文记录库' })
    expect(ask).toHaveTextContent('删除对话原文记录库？会话日志不受影响。原话检索或「记忆附带出处原话」还开着，下次用到时会在后台重建。')
    await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: '删除' })) })
    expect(sent(gateway, 'delete-dialogue-records')).toEqual([{ cmd: 'delete-dialogue-records' }])
    expect(sent(gateway, 'dialogue-records-state')).toHaveLength(3)
    expect(await within(records()).findByText('还没建')).toBeInTheDocument()
  })

  it('确认时取消：不删，按钮回来', async () => {
    const { gateway } = setup()
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    fireEvent.click(within(within(records()).getByRole('group', { name: '删除对话原文记录库' })).getByRole('button', { name: '取消' }))
    expect(within(records()).queryByRole('group', { name: '删除对话原文记录库' })).toBeNull()
    expect(within(records()).getByRole('button', { name: '删除对话原文记录库' })).toBeInTheDocument()
    expect(sent(gateway, 'delete-dialogue-records')).toEqual([])
  })

  it('点下时现查发现已经没有库了：不弹确认，状态换成没建', async () => {
    const { gateway } = setup({ records: [{ status: 'ready' }, { status: 'none' }] })
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    expect(within(records()).queryByRole('group', { name: '删除对话原文记录库' })).toBeNull()
    expect(within(records()).getByText('还没建')).toBeInTheDocument()
    expect(sent(gateway, 'delete-dialogue-records')).toEqual([])
  })

  it('用不上时确认文字只说删本机这份', async () => {
    setup({ value: section({ search: { source: 'memory', memoryQuotes: false } }) })
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    expect(within(records()).getByRole('group', { name: '删除对话原文记录库' })).toHaveTextContent('删除对话原文记录库？只删本机这份副本，会话日志不受影响。')
  })

  it('删除失败：说明没删掉，状态不改成没建', async () => {
    setup({ respond: command => command.cmd === 'delete-dialogue-records' ? { ok: false, cmd: command.cmd, code: 'failed' } : undefined })
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    await act(async () => { fireEvent.click(within(within(records()).getByRole('group', { name: '删除对话原文记录库' })).getByRole('button', { name: '删除' })) })
    expect(within(records()).getByText('没删掉，再试一次。')).toBeInTheDocument()
    expect(within(records()).getByText('已建好')).toBeInTheDocument()
    expect(within(records()).queryByText('还没建')).toBeNull()
  })

  it('没有会话：不发命令，写开一个会话后才能查看', () => {
    const { gateway } = setup({ session: 'none' })
    open('怎么管')
    expect(within(records()).getByText('开一个会话后才能查看和删除。')).toBeInTheDocument()
    expect(sent(gateway, 'dialogue-records-state')).toEqual([])
  })

  it('保存后对话原文记录库不再用得上、库还在：原位问要不要删，点了照样先确认；不自动删', async () => {
    const { form, gateway } = setup()
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    open('怎么管')
    expect(await within(records()).findByText('对话原文记录库已不再使用，要删掉吗？')).toBeInTheDocument()
    expect(sent(gateway, 'delete-dialogue-records')).toEqual([])
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    expect(within(records()).getByRole('group', { name: '删除对话原文记录库' })).toBeInTheDocument()
  })

  it('在「怎么用」保存后：保存行旁边就看得到要不要删的提示，点「前往存储」切到「怎么管」、焦点落到存储里的删除按钮', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    const goto = await screen.findByRole('button', { name: '前往存储' })
    expect(goto.closest('p')).toHaveTextContent('对话原文记录库已不再使用，要删掉吗？')
    expect(goto).toBeVisible()
    expect(within(panel()).queryByText('对话原文记录库已不再使用，要删掉吗？')).toBeNull()
    fireEvent.click(goto)
    expect(pageTab('怎么管')).toHaveAttribute('aria-selected', 'true')
    expect(within(records()).getByRole('button', { name: '删除对话原文记录库' })).toHaveFocus()
    // 到了存储这一页只留原位那一句
    expect(screen.getAllByText('对话原文记录库已不再使用，要删掉吗？')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: '前往存储' })).toBeNull()
  })

  it('保存后现查读不到状态：照写读不到，不问要不要删', async () => {
    const { form } = setup({ records: [{ status: 'ready' }, 'failed'] })
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    open('怎么管')
    expect(await within(records()).findByText('读不到')).toBeInTheDocument()
    expect(screen.queryByText(/已不再使用/)).toBeNull()
  })

  it('问过之后又用得上了（改回来再保存）：不再问', async () => {
    const { form } = setup()
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    await screen.findByRole('button', { name: '前往存储' })
    fireEvent.click(seg('检索策略', '两路都查'))
    await clickSave(form)
    open('怎么管')
    await within(records()).findByText('已建好')
    expect(screen.queryByText(/已不再使用/)).toBeNull()
  })

  it('换了会话：先前的提示和确认都收掉，按新会话重取状态', async () => {
    const { form, gateway } = setup()
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    await screen.findByRole('button', { name: '前往存储' })
    open('怎么管')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    expect(within(records()).getByRole('group', { name: '删除对话原文记录库' })).toBeInTheDocument()
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: undefined }) })
    expect(within(records()).queryByRole('group', { name: '删除对话原文记录库' })).toBeNull()
    expect(screen.queryByText(/已不再使用/)).toBeNull()
    expect(gateway.executed.filter(e => e.command.cmd === 'dialogue-records-state').at(-1)?.sessionId).toBe('s2')
  })

  it('确认展开时会话断开：确认收掉，只写开一个会话后才能查看', async () => {
    const { gateway } = setup()
    open('怎么管')
    await within(records()).findByText('已建好')
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: '删除对话原文记录库' })) })
    act(() => { gateway.setSession({ kind: 'none' }) })
    expect(within(records()).queryByRole('group', { name: '删除对话原文记录库' })).toBeNull()
    expect(within(records()).getByText('开一个会话后才能查看和删除。')).toBeInTheDocument()
  })

  it('切会话前发出的状态查询晚回来：不盖掉新会话的状态', async () => {
    let release: (() => void) | undefined
    const { gateway } = setup({
      respond: (command) => {
        if (command.cmd !== 'dialogue-records-state' || release !== undefined) return undefined
        return new Promise((resolve) => { release = () => { resolve({ ok: true, cmd: command.cmd, dialogueRecords: { status: 'building', sessions: 9 } }) } })
      },
      records: [{ status: 'ready' }],
    })
    open('怎么管')
    await act(async () => { gateway.setSession({ kind: 'ready', sessionId: 's2', cwd: undefined }) })
    expect(await within(records()).findByText('已建好')).toBeInTheDocument()
    await act(async () => { release!() })
    expect(within(records()).getByText('已建好')).toBeInTheDocument()
    expect(within(records()).queryByText(/已收录 9 个会话/)).toBeNull()
  })

  it('点删除后现查还没回来：按钮置灰，连点也只查一次', async () => {
    let release: (() => void) | undefined
    let count = 0
    const { gateway } = setup({
      respond: (command) => {
        if (command.cmd !== 'dialogue-records-state' || ++count === 1) return undefined
        return new Promise((resolve) => { release = () => { resolve({ ok: true, cmd: command.cmd, dialogueRecords: { status: 'ready' } }) } })
      },
    })
    open('怎么管')
    await within(records()).findByText('已建好')
    const button = within(records()).getByRole('button', { name: '删除对话原文记录库' })
    await act(async () => { fireEvent.click(button) })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    await act(async () => { fireEvent.click(button) })
    expect(sent(gateway, 'dialogue-records-state')).toHaveLength(2)
    await act(async () => { release!() })
    expect(within(records()).getByRole('group', { name: '删除对话原文记录库' })).toBeInTheDocument()
  })

  it('保存后用不上了、但库本来就没建：不问', async () => {
    const { form } = setup({ records: [{ status: 'none' }] })
    open('怎么用')
    fireEvent.click(seg('检索策略', '只查记忆'))
    fireEvent.click(sw('记忆附带出处原话'))
    await clickSave(form)
    open('怎么管')
    await within(records()).findByText('还没建')
    expect(within(records()).queryByText(/已不再使用/)).toBeNull()
  })
})

describe('英文文案', () => {


  it('分页、小节、新加的几项都有英文', async () => {
    const gateway = createFakeGateway({
      views: { pending: pendingView(), health: health(), library: library(), checkups: checkups({ checkup: null, expansion: null }) },
      respond: command => command.cmd === 'list-models' ? { ok: true, cmd: command.cmd, providers: CHOICES } : { ok: true, cmd: command.cmd, dialogueRecords: { status: 'building', sessions: 1 } },
    })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    const tabs = within(screen.getByRole('tablist', { name: 'Settings sections' }))
    expect(tabs.getAllByRole('tab').map(tab => tab.textContent)).toEqual(['What to remember', 'How to use', 'How to manage', 'Other settings'])
    fireEvent.click(tabs.getByRole('tab', { name: 'How to use' }))
    expect(within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Brought in', 'Search', 'Memory sources'])
    expect(screen.getByRole('switch', { name: 'Semantic search' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Attach source quotes to memories' })).toBeInTheDocument()
    fireEvent.click(tabs.getByRole('tab', { name: 'How to manage' }))
    expect(within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['Brewing Dreams Experimental', 'Checkups', 'Storage'])
    expect(await screen.findByText('Building in the background: 1 session added')).toBeInTheDocument()
  })
})

describe('小节和项的顺序', () => {
  const labelsOf = (heading: RegExp | string) =>
    [...within(panel()).getByRole('heading', { level: 3, name: heading }).closest('section')!.querySelectorAll('.pm-setting-label')].map(el => el.textContent)

  it('怎么用：带入、检索、记忆溯源；附带出处原话排在核对之后', () => {
    setup()
    open('怎么用')
    expect(within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['带入', '检索', '记忆溯源'])
    expect(labelsOf('带入')).toEqual(['带入上限（token）', '超出上限时'])
    expect(labelsOf('检索')).toEqual(['检索策略', '检索工具输出', '每次检索最多返回', '语义检索', '接口和模型'])
    expect(labelsOf('记忆溯源')).toEqual(['核对溯源策略', '记忆附带出处原话'])
  })

  it('怎么管：记忆梦境、体检、存储，各节的项按先卡点后常调的顺序', () => {
    setup()
    open('怎么管')
    expect(within(panel()).getAllByRole('heading', { level: 3 }).map(h => h.textContent)).toEqual(['记忆梦境（Brewing Dreams） 实验性', '体检', '存储'])
    expect(labelsOf(/^记忆梦境/)).toEqual([
      '开启和查看报告', '记忆梦境用的模型', '改重要记忆前', '哪些类型算重要记忆', '整理完的会话', '每周用量上限', '两次运行的最短间隔', '更多运行条件', '记忆变化最少', '新消息最少', '最短空闲时间',
    ])
    expect(labelsOf('体检')).toEqual(['体检用的模型', '自动体检', '单次体检的 token 上限', '适用所有项目的记忆放到', '提醒的灵敏度'])
    expect(labelsOf('存储')).toEqual(['记忆文件位置', '对话原文记录库', '自动清理 14 天以前的历史版本', '删除的记忆'])
  })

  it('其他设置：主题色、按时间线查看记忆、反馈与建议', () => {
    setup()
    open('其他设置')
    expect([...panel().querySelectorAll('.pm-setting-label')].map(el => el.textContent)).toEqual(['主题色', '按时间线查看记忆', '反馈与建议'])
  })

  it('哪些类型算重要记忆：复选框网格拉满整行，不挤成一列', () => {
    expect(settingsPageCss).toMatch(/\.pm-dreams-focus \{[^}]*align-self: stretch/)
  })
})

describe('检索策略和溯源的说明', () => {
  const hintOf = (label: string) => within(panel()).getByText(label, { selector: '.pm-setting-label' }).closest('.pm-setting')!.querySelector('.pm-setting-hint')!

  it('只查原话：记忆附带出处原话换成很少用得上的说明，开关照常能改', () => {
    setup({ value: section({ search: { source: 'dialogue' } }) })
    open('怎么用')
    expect(hintOf('记忆附带出处原话')).toHaveTextContent(/^检索策略是「只查原话」时，检索多数不返回记忆，这项很少用得上。$/)
    expect(sw('记忆附带出处原话')).toBeEnabled()
    fireEvent.click(seg('检索策略', '两路都查'))
    expect(hintOf('记忆附带出处原话')).toHaveTextContent(/^检索到记忆时，排在前三的记忆附上它出处的那一轮对话/)
  })

  it('核对溯源策略：常驻一句，三档和「另外…」逐段收进「i」；附带出处原话关掉就没有「另外…」那段', () => {
    const RESIDENT = 'Agent 什么时候回到原对话核对一条记忆的出处。'
    const LINES = [
      '只在你要求时：你明确让 Agent 查出处时才去看。',
      '遇到矛盾或高风险时：记忆和你现在的说法矛盾、两条记忆互相矛盾，或要依据这条记忆做代价高、不可撤回的操作时。',
      '主动核对：在以上几种情况基础上，会更加主动溯源核对，包括记忆内容简略、记忆是模型推断还未确认、问起某类记忆的来源等。',
    ]
    const NOTE = '另外，「记忆附带出处原话」开着时，Agent 先看附带的原话，不够再回到原对话。'
    const evidence = () => hintOf('核对溯源策略').closest('.pm-setting') as HTMLElement
    const paragraphs = () => [...evidence().querySelector('.pm-info-pop')!.children].map(el => el.textContent)
    const info = () => within(evidence()).getByRole('button', { name: '关于核对溯源策略' })
    setup()
    open('怎么用')
    const control = screen.getByRole('tablist', { name: '核对溯源策略' })
    expect(hintOf('核对溯源策略').textContent).toBe(RESIDENT)
    expect(control).toHaveAccessibleDescription(RESIDENT)
    fireEvent.click(info())
    expect(paragraphs()).toEqual([...LINES, NOTE])
    expect(control).toHaveAccessibleDescription(RESIDENT)
    fireEvent.click(info())
    expect(evidence().querySelector('.pm-info-pop')).toBeNull()
    fireEvent.click(sw('记忆附带出处原话'))
    fireEvent.click(info())
    expect(paragraphs()).toEqual(LINES)
  })

  it('核对溯源策略的英文同一排法', () => {
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    const control = screen.getByRole('tablist', { name: 'Source checking' })
    const item = control.closest('.pm-setting') as HTMLElement
    expect(control).toHaveAccessibleDescription('When the agent goes back to the original chat to check where a memory came from.')
    fireEvent.click(within(item).getByRole('button', { name: 'About source checking' }))
    expect([...item.querySelector('.pm-info-pop')!.children].map(el => el.textContent)).toEqual([
      'Only when you ask: the agent looks at the source only when you explicitly ask it to.',
      "On contradictions or high risk: when a memory contradicts what you say now, two memories contradict each other, or the agent is about to act on a memory in a way that's costly or can't be undone.",
      'Proactively: on top of the cases above, the agent checks sources more readily, for example when a memory is brief, when it was inferred by the model and not yet confirmed, or when you ask where a kind of memory came from.',
      "Also, while source quotes are attached to memories, the agent reads the attached quotes first and goes back to the original chat only if they're not enough.",
    ])
  })
})

describe('对话原文记录库的布局', () => {
  const records = () => within(panel()).getByText('对话原文记录库', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement

  it('状态行以「状态：」开头，转圈图标在前缀后面；删除按钮在项名那一行行尾，读屏名是全名', async () => {
    setup({ records: [{ status: 'building', sessions: 3 }] })
    open('怎么管')
    const line = (await within(records()).findByText('正在后台建，已收录 3 个会话')).closest('p')!
    expect(line).toHaveTextContent(/^状态：正在后台建，已收录 3 个会话建好前，原话检索只能搜到已收录的会话。$/)
    const prefix = within(line).getByText('状态：')
    expect(prefix.nextElementSibling).toHaveClass('pm-store-spinner')
    const button = within(records()).getByRole('button', { name: '删除对话原文记录库' })
    expect(button).toHaveTextContent(/^删除…$/)
    const label = within(records()).getByText('对话原文记录库', { selector: '.pm-setting-label' })
    expect(button.closest('.pm-setting-row')).toBe(label.closest('.pm-setting-row'))
    expect(button.closest('.pm-setting-row')).not.toBeNull()
  })
})

describe('删除对话原文记录库时连接断了、结果不明（真网关，只假宿主的传输）', () => {
  const UNKNOWN = '连接中断，这次操作可能已经完成，以页面上显示的为准。'

  /** 库已建好；delete-dialogue-records 发出后，isDone 时库变成没建，然后抛错。 */
  async function openReal({ isDone = false, dict = zh }: { isDone?: boolean; dict?: typeof zh | typeof en } = {}) {
    let state: NonNullable<Records> = { status: 'ready' }
    const real = gatewayWithViews((command) => {
      if (command.cmd === 'dialogue-records-state') return { ok: true, cmd: command.cmd, dialogueRecords: state }
      if (command.cmd !== 'delete-dialogue-records') return { ok: true, cmd: command.cmd }
      if (isDone) state = { status: 'none' }
      throw new TypeError('Failed to fetch')
    }, { pending: pendingView(), health: health(), library: library(), checkups: checkups({ checkup: null, expansion: null }) })
    const form = createFakeConfigForm({ value: structuredClone(DEFAULT_SECTION) })
    render(<PanelShell gateway={real.gateway} t={createTranslator(dict)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: dict === zh ? '怎么管' : 'How to manage' }))
    const label = dict === zh ? '删除对话原文记录库' : 'Delete conversation archive'
    const records = () => within(screen.getByRole('tabpanel')).getByText(dict === zh ? '对话原文记录库' : 'Conversation archive', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement
    await act(async () => {})
    await act(async () => { fireEvent.click(within(records()).getByRole('button', { name: label })) })
    const ask = within(records()).getByRole('group', { name: label })
    await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: dict === zh ? '删除' : 'Delete' })) })
    for (let i = 0; i < 3; i++) await act(async () => {})
    return { records, sent: (cmd: string) => real.sent.filter(c => c.cmd === cmd) }
  }

  it('其实删掉了：写中性说法，不说没删掉；照删完那样重取一次状态，写还没建；删除只发一次', async () => {
    const { records, sent } = await openReal({ isDone: true })
    expect(within(records()).getByText(UNKNOWN)).toBeInTheDocument()
    expect(records()).not.toHaveTextContent('没删掉')
    expect(sent('dialogue-records-state')).toHaveLength(3)
    expect(within(records()).getByText('还没建')).toBeInTheDocument()
    expect(sent('delete-dialogue-records')).toHaveLength(1)
  })

  it('其实没删：写中性说法；重取的状态仍是已建好', async () => {
    const { records, sent } = await openReal()
    expect(within(records()).getByText(UNKNOWN)).toBeInTheDocument()
    expect(records()).not.toHaveTextContent('没删掉')
    expect(sent('dialogue-records-state')).toHaveLength(3)
    expect(within(records()).getByText('已建好')).toBeInTheDocument()
  })

  it('英文界面写同一句中性说法', async () => {
    const { records } = await openReal({ dict: en })
    expect(within(records()).getByText('The connection was interrupted. This action may have finished; the page shows the current state.')).toBeInTheDocument()
    expect(records()).not.toHaveTextContent("Couldn't delete")
  })
})
