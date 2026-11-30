// 设置页「怎么管 › 记忆梦境（Brewing Dreams）」：档位、重点关注、模型、本周用量、入口；体检关了时置灰。
import { act, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GUI_VIEW_VERSION, type CheckupView, type DreamsOverview, type MemoryCommand, type ModelChoices, type SelectionRead } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { NOW, renderInShell } from '../test-utils.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'

const CHOICES: ModelChoices = [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [] }] }]

const overview = (o: Partial<DreamsOverview> = {}): DreamsOverview =>
  ({ isComplete: true, defaultEnabled: true, defaultSessionReview: false, weekTokens: 12_000, weekCap: 200_000, ...o })

function checkups({ dreams = overview(), selection = null }: { dreams?: DreamsOverview | null; selection?: SelectionRead | 'missing' } = {}): CheckupView {
  return {
    version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null, model: null, scopes: [],
    selections: { checkup: null, expansion: null, ...(selection === 'missing' ? {} : { dreams: selection }) },
    ...(dreams === null ? {} : { dreams }),
  }
}

function setup({ value = {}, view = checkups() }: { value?: Record<string, unknown>; view?: CheckupView } = {}) {
  const commands: MemoryCommand[] = []
  const gateway = createFakeGateway({
    views: { checkups: view },
    respond: (command) => {
      commands.push(command)
      if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
      if (command.cmd === 'dialogue-records-state') return { ok: true, cmd: command.cmd, dialogueRecords: { status: 'none' } }
      return { ok: true, cmd: command.cmd }
    },
  })
  const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), ...value } })
  const onOpenMemoryPage = vi.fn()
  renderInShell(<SettingsPage form={form} onOpenMemoryPage={onOpenMemoryPage} now={NOW} />, gateway)
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么管/ }))
  return { form, commands, onOpenMemoryPage }
}

const part = () => screen.getByRole('heading', { level: 3, name: /^记忆梦境（Brewing Dreams）/ }).closest('section')!
const tier = (name: string) => within(within(part()).getByRole('tablist', { name: '档位' })).getByRole('tab', { name })
const focus = (name: string) => within(part()).getByRole('checkbox', { name })
const confirmLines = () => within(screen.getByRole('dialog', { name: '保存这些改动？' })).getAllByRole('listitem').map(el => el.textContent)

describe('档位', () => {
  it('缺省选中把关，说明随选项', () => {
    setup()
    expect(tier('把关')).toHaveAttribute('aria-selected', 'true')
    expect(part()).toHaveTextContent('改重要的记忆之前先问你，放进「先处理」。')
    fireEvent.click(tier('信任'))
    expect(part()).toHaveTextContent('重要的也直接改，结果列在报告最前、标「重要」，可以撤销。')
  })

  it('改成信任进草稿：保存确认写「档位：把关 → 信任」和「下次运行起生效。」，保存后写 brewingDreams.tier', async () => {
    const { form } = setup()
    fireEvent.click(tier('信任'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines()).toContain('档位：把关 → 信任')
    expect(screen.getByRole('dialog', { name: '保存这些改动？' })).toHaveTextContent('下次运行起生效。')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    expect((form.getSnapshot().value as { brewingDreams: { tier: string } }).brewingDreams.tier).toBe('trust')
  })

  it('配置文件里的档位认不出：哪一项都不选，说明写按把关处理', () => {
    setup({ value: { brewingDreams: { tier: 'yolo' } } })
    expect(tier('把关')).toHaveAttribute('aria-selected', 'false')
    expect(tier('信任')).toHaveAttribute('aria-selected', 'false')
    expect(part()).toHaveTextContent('配置文件里的档位「yolo」认不出，现在按把关处理。')
  })
})

describe('重点关注', () => {
  it('标题写「这些类型的记忆有矛盾时由我来定」；缺省勾偏好、画像、决定；只列当前场景的类型', () => {
    setup({ value: { template: 'office' } })
    expect(within(part()).getByRole('group', { name: '这些类型的记忆有矛盾时由我来定' })).toBeInTheDocument()
    const checked = within(part()).getAllByRole('checkbox').filter(c => (c as HTMLInputElement).checked)
    expect(checked).toEqual([focus('用户画像'), focus('行为偏好'), focus('决定')])
    expect(within(part()).queryByRole('checkbox', { name: /已不在当前场景/ })).toBeNull()
  })

  it('配置里有、池里没有的类型列在末尾、标已不在当前场景，可以取消勾选', () => {
    setup({ value: { brewingDreams: { focusTypes: ['preference', 'gone-type'] } } })
    const box = focus('gone-type（已不在当前场景）')
    expect(box).toBeChecked()
    const boxes = within(part()).getAllByRole('checkbox')
    expect(boxes[boxes.length - 1]).toBe(box)
  })

  it('勾上、去掉进草稿：确认写「加上……，去掉……」，保存后写 brewingDreams.focusTypes', async () => {
    const { form } = setup()
    const before = within(part()).getAllByRole('checkbox').filter(c => !(c as HTMLInputElement).checked)[0]!
    const removed = within(part()).getAllByRole('checkbox').find(c => (c as HTMLInputElement).checked)!
    fireEvent.click(before)
    fireEvent.click(removed)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines().find(l => l?.startsWith('重点关注：'))).toMatch(/^重点关注：加上「.+」；去掉「.+」$/)
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    const saved = (form.getSnapshot().value as { brewingDreams: { focusTypes: string[] } }).brewingDreams.focusTypes
    expect(saved).toHaveLength(3)
  })

  it('只换了顺序不算改动', () => {
    setup({ value: { brewingDreams: { focusTypes: ['decision', 'preference', 'profile'] } } })
    expect(screen.queryByRole('button', { name: '保存' })).toBeDisabled()
  })
})

describe('模型、用量、入口', () => {
  it('模型用选择键 dreams，跟随项叫跟随自动体检；改了立即发 set-model-selection', () => {
    const { commands } = setup()
    const box = within(part()).getByRole('combobox', { name: '记忆梦境用的模型' }) as HTMLSelectElement
    expect(box.selectedOptions[0]).toHaveTextContent('跟随自动体检')
    fireEvent.change(box, { target: { value: box.options[box.options.length - 1]!.value } })
    expect(commands.find(c => c.cmd === 'set-model-selection')).toMatchObject({ key: 'dreams' })
  })

  it('视图里没有 dreams 选择（上一个发布版的进程写的）：写无法确认、置灰', () => {
    setup({ view: checkups({ selection: 'missing' }) })
    expect(within(part()).getByRole('combobox', { name: '记忆梦境用的模型' })).toBeDisabled()
  })

  it('本周用量只读一行；读不到写「读不到用量记录」，不写 0', () => {
    setup()
    expect(part()).toHaveTextContent('本周已用约 12,000 / 200,000 token')
  })

  it('用量读不到（视图没有 dreams）', () => {
    setup({ view: checkups({ dreams: null }) })
    expect(part()).toHaveTextContent('读不到用量记录')
    expect(part()).not.toHaveTextContent('本周已用约 0')
  })

  it('用量记录读不全（isComplete 假）：写读不到，不写 0', () => {
    setup({ view: checkups({ dreams: overview({ isComplete: false, weekTokens: 0 }) }) })
    expect(part()).toHaveTextContent('读不到用量记录')
    expect(part()).not.toHaveTextContent('本周已用约 0')
  })

  it('入口落在「全部」的记忆梦境视图', () => {
    const { onOpenMemoryPage } = setup()
    fireEvent.click(within(part()).getByRole('button', { name: /在记忆页「记忆梦境」里/ }))
    expect(onOpenMemoryPage).toHaveBeenCalledWith({ view: 'dreams', scope: { kind: 'all' } })
  })

  it('脚注写只在没有会话运行时进行', () => {
    setup()
    expect(screen.getByText('只在没有会话运行时进行；别的窗口里运行的会话，只有那个窗口也装了这一版插件才看得到。')).toBeInTheDocument()
  })
})

describe('体检在配置文件里关了', () => {
  it('四项置灰，说明换成原因', () => {
    setup({ value: { governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } } })
    expect(tier('信任')).toBeDisabled()
    for (const box of within(part()).getAllByRole('checkbox')) expect(box).toBeDisabled()
    expect(within(part()).getByRole('combobox', { name: '记忆梦境用的模型' })).toBeDisabled()
    expect(within(part()).getAllByText('体检已在配置文件里关闭').length).toBeGreaterThanOrEqual(3)
  })
})
