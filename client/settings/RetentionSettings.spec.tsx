// 设置页「怎么管」→ 存储里的保留设置：自动清理历史版本开关的读写、常驻说明和句末「i」的弹出，和最近删除的保留天数。
import { describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type CheckupView, type HealthView, type LibraryView, type PendingView, RETENTION_MS } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION, type FakeConfigForm } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'

const library = (): LibraryView => ({
  version: GUI_VIEW_VERSION, memoryRoot: '/home/me/.dsh/memories', directoryIssues: [],
  layers: [{ layer: { kind: 'global' }, items: [memory({ id: 'm1' })] }],
})
const health = (): HealthView => ({
  version: GUI_VIEW_VERSION, governanceEnabled: true,
  layers: [{ layer: { kind: 'global' }, totalMemories: 1, score: 90, tier: 'green', gate: { secret: false }, issues: [], lastCheckupAt: NOW, ignored: [], deductions: { rule: { points: 0, types: [] }, content: { points: 0, types: [] }, freshness: { points: 0, types: [] } } }],
})
const pending = (): PendingView => ({ version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], typeLabels: {} })
const checkups = (): CheckupView => ({
  version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null, model: null, scopes: [], selections: { checkup: null, expansion: null },
})
const views = () => ({ pending: pending(), health: health(), library: library(), checkups: checkups() })
const respond = (command: { cmd: string }) => command.cmd === 'dialogue-records-state'
  ? { ok: true as const, cmd: command.cmd, dialogueRecords: { status: 'ready' as const } }
  : command.cmd === 'list-models' ? { ok: true as const, cmd: command.cmd, providers: [] } : { ok: true as const, cmd: command.cmd }

function setup(value: Record<string, unknown> = structuredClone(DEFAULT_SECTION)) {
  const gateway = createFakeGateway({ views: views(), respond: respond as never })
  const form = createFakeConfigForm({ value })
  const view = renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么管/ }))
  return { form, ...view }
}

const section = (patch: Record<string, unknown>) => ({ ...structuredClone(DEFAULT_SECTION), ...patch })
const panel = () => screen.getByRole('tabpanel')
const LABEL = '自动清理 14 天以前的历史版本'
const cleanupSwitch = (name = LABEL) => within(panel()).getByRole('switch', { name })
const item = (label: string) => within(panel()).getByText(label, { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement
const hintOf = (label: string) => item(label).querySelector('.pm-setting-hint')!.textContent
/** 历史版本常驻说明的第一句：历史版本是什么。 */
const LEAD = '记忆的状态或内容发生较大变化时，会把旧内容存成历史版本。'
const ruleHint = (days: number) => `默认长期保留，打开开关后会定期清掉 ${days} 天以前的版本。`
/** 「i」弹出的两段：什么时候存历史版本、在哪看；开启后到期直接清掉。 */
const INFO = [
  '记忆的状态变了、内容整段更新，或多条记忆整合时，旧有记忆作为历史版本存储归档，在记忆详情的「历史版本」里能看到。',
  '开启清理后，到达期限的历史版本会被直接清理。',
]
const infoButton = (label = LABEL) => within(item(label)).getByRole('button', { name: '关于历史版本' })
const manageTab = () => within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么管/ })
const save = () => screen.getByRole('button', { name: '保存' })
const dialog = () => screen.getByRole('dialog', { name: '保存这些改动？' })
/** 确认框改动列表下面的影响，逐句。 */
const effects = () => [...dialog().querySelectorAll('.pm-settings-effects p')].map(el => el.textContent)

async function clickSave(form: FakeConfigForm) {
  const before = form.calls.length
  fireEvent.click(save())
  await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
  await waitFor(() => { expect(form.calls.length).toBe(before + 1) })
}

describe('存储里的历史版本', () => {
  it('在存储小节里，排在对话原文记录库之后、删除的记忆之前；是一个默认关的开关，没有三选一', () => {
    setup()
    const storage = within(panel()).getByRole('heading', { name: '存储' }).closest('section')!
    expect([...storage.querySelectorAll('.pm-setting-label')].map(el => el.textContent)).toEqual(['记忆文件位置', '对话原文记录库', LABEL, '删除的记忆'])
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(within(storage).queryByRole('tablist')).toBeNull()
  })

  it('开关在行右端，和页面其他开关项同一个组件', () => {
    setup()
    expect(item(LABEL)).toHaveClass('pm-setting--switch')
    expect(item(LABEL).lastElementChild).toBe(cleanupSwitch())
  })

  it('说明常驻两句：历史版本是什么、默认长期保留且打开后清掉多少天以前的；开关切换不换说明', () => {
    setup()
    expect(hintOf(LABEL)).toBe(LEAD + ruleHint(14))
    fireEvent.click(cleanupSwitch())
    expect(hintOf(LABEL)).toBe(LEAD + ruleHint(14))
  })

  it('说明句末的「i」点开是两段背景：什么时候存、在哪看；开启后到期直接清掉', () => {
    setup()
    expect(within(item(LABEL)).queryByText(INFO[0]!)).toBeNull()
    fireEvent.click(infoButton())
    expect(within(item(LABEL)).getByText(INFO[0]!)).toBeInTheDocument()
    expect(within(item(LABEL)).getByText(INFO[1]!)).toBeInTheDocument()
    // 「i」排在说明文字后面、同一段里
    expect(infoButton().closest('.pm-setting-hint')).toBe(item(LABEL).querySelector('.pm-setting-hint'))
  })

  it('开关的读屏说明只有常驻说明：不带「i」的名字，弹出开着时也不带弹出文字', () => {
    setup()
    expect(cleanupSwitch()).toHaveAccessibleDescription(LEAD + ruleHint(14))
    fireEvent.click(infoButton())
    expect(cleanupSwitch()).toHaveAccessibleDescription(LEAD + ruleHint(14))
  })

  it('开关名和说明里的天数是实际生效的：keepAllDays 配成 3 显示 3', () => {
    setup(section({ history: { keepAllDays: 3 } }))
    expect(cleanupSwitch('自动清理 3 天以前的历史版本')).toBeInTheDocument()
    expect(hintOf('自动清理 3 天以前的历史版本')).toBe(LEAD + ruleHint(3))
  })

  it('配置文件里的天数写得不对：开关名不带天数，说明第二句换成打开了也先不清理；确认框不写会清掉', () => {
    setup(section({ history: { keepAllDays: 0 } }))
    const label = '自动清理旧的历史版本'
    expect(cleanupSwitch(label)).toBeInTheDocument()
    expect(hintOf(label)).toBe(LEAD + '配置文件里的天数（history.keepAllDays）写得不对，打开了也先不清理，改正后生效。')
    expect(infoButton(label)).toBeInTheDocument()
    fireEvent.click(cleanupSwitch(label))
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${label}：关 → 开`])
    expect(effects()).toEqual([])
  })

  it('打开进草稿：「怎么管」带小圆点；确认框列「名称：关 → 开」和保存后的影响；保存写 history.cleanupOldVersions，别的键不动', async () => {
    const { form } = setup(section({ history: { mergeWindowMinutes: 30 } }))
    fireEvent.click(cleanupSwitch())
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'true')
    expect(manageTab()).toHaveAccessibleName('怎么管，有未保存的修改')
    expect(form.calls).toHaveLength(0)
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${LABEL}：关 → 开`])
    expect(effects()).toEqual(['保存后会清掉 14 天以前的历史版本。'])
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['history', 'cleanupOldVersions'], value: true }])
    expect(form.value.history).toEqual({ mergeWindowMinutes: 30, cleanupOldVersions: true })
    expect(manageTab()).toHaveAccessibleName('怎么管')
  })

  it('关掉清理：确认框不写会清掉', () => {
    setup(section({ history: { cleanupOldVersions: true, keepAllDays: 14 } }))
    fireEvent.click(cleanupSwitch())
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${LABEL}：开 → 关`])
    expect(effects()).toEqual([])
  })

  it('重新打开设置页显示配置里的当前值；配置里还写着作废的 retention 不影响开关', () => {
    const first = setup(section({ history: { cleanupOldVersions: true, keepAllDays: 14 } }))
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'true')
    first.unmount()
    setup(section({ history: { retention: 'thinned', keepAllDays: 14 } }))
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'false')
  })

  it('设置页开着时别处打开了清理：没改这一项时跟着显示新值', () => {
    const { form } = setup()
    act(() => { form.externalChange([{ op: 'set', path: ['history', 'cleanupOldVersions'], value: true }]) })
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'true')
  })

  it('写配置失败：提示没保存成功，草稿里的开关留着，配置不变', async () => {
    const { form } = setup()
    fireEvent.click(cleanupSwitch())
    form.rejectNext()
    await clickSave(form)
    expect(await screen.findByText('没有保存成功，再试一次。')).toBeInTheDocument()
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'true')
    expect(form.value.history).toEqual(DEFAULT_SECTION.history)
  })

  it('配置只读：开关禁用', () => {
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    renderInShell(<SettingsPage form={createFakeConfigForm({ writable: false })} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    fireEvent.click(manageTab())
    expect(cleanupSwitch()).toBeDisabled()
  })
})

describe('最近删除的保留天数', () => {
  it('删除的记忆一项写配置的保留天数；没写按 14 天；手写了不能用的值同服务端按 14 天', () => {
    const first = setup(section({ retention: { days: 30 } }))
    expect(hintOf('删除的记忆')).toBe('删掉的记忆留 30 天，期间可以恢复；含密钥的直接彻底删除。天数在配置文件里改，改小后超出的部分在下次清理时删掉，不能恢复。')
    first.unmount()
    const second = setup()
    expect(hintOf('删除的记忆')).toBe('删掉的记忆留 14 天，期间可以恢复；含密钥的直接彻底删除。天数在配置文件里改，改小后超出的部分在下次清理时删掉，不能恢复。')
    second.unmount()
    setup(section({ retention: { days: 0 } }))
    expect(hintOf('删除的记忆')).toContain('留 14 天')
  })

  it('保留天数不在设置页上改（只读）：存储小节里没有天数输入框', () => {
    setup()
    const storage = within(panel()).getByRole('heading', { name: '存储' }).closest('section')!
    expect(within(storage).queryByRole('textbox')).toBeNull()
    expect(within(storage).queryByRole('spinbutton')).toBeNull()
  })
})

describe('英文界面', () => {
  const openEnglish = (value: Record<string, unknown>) => {
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    const view = render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    return view
  }

  it('开关名、说明、「i」弹出和确认框都是英文，叫法同详情页那一栏 Past versions', () => {
    openEnglish(section({ retention: { days: 21 } }))
    const label = 'Automatically delete past versions older than 14 days'
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain('Deleted memories are kept for 21 days')
    const toggle = within(panel()).getByRole('switch', { name: label })
    expect(toggle).toHaveAccessibleDescription('When a memory’s state or content changes significantly, the old content is saved as a past version. '
      + 'Past versions are kept indefinitely by default; with this on, versions older than 14 days are deleted regularly.')
    fireEvent.click(within(item(label)).getByRole('button', { name: 'About past versions' }))
    expect(within(item(label)).getByText(/under Past versions in the memory’s details\.$/)).toBeInTheDocument()
    expect(within(item(label)).getByText('With cleanup on, past versions that reach the age limit are deleted outright.')).toBeInTheDocument()
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const confirm = screen.getByRole('dialog')
    expect(within(confirm).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${label}: Off → On`])
    expect([...confirm.querySelectorAll('.pm-settings-effects p')].map(el => el.textContent)).toEqual(['After saving, past versions older than 14 days will be deleted.'])
  })

  it('天数是 1 时用单数：1 day；中文照常写数字', () => {
    const ones = section({ retention: { days: 1 }, history: { keepAllDays: 1 } })
    const view = openEnglish(ones)
    const label = 'Automatically delete past versions older than 1 day'
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain('Deleted memories are kept for 1 day and can be restored')
    expect(item(label).querySelector('.pm-setting-hint')!.textContent).toContain('versions older than 1 day are deleted regularly')
    view.unmount()
    setup(ones)
    expect(hintOf('删除的记忆')).toContain('删掉的记忆留 1 天')
    expect(hintOf('自动清理 1 天以前的历史版本')).toBe(LEAD + ruleHint(1))
  })
})

describe('调小保留天数的后果', () => {
  it('删除的记忆一项说明：天数在配置文件里改，改小后超出的部分在下次清理时删掉、不能恢复', () => {
    setup()
    expect(hintOf('删除的记忆')).toContain('天数在配置文件里改，改小后超出的部分在下次清理时删掉，不能恢复。')
    cleanup()
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: section({}) })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain("The number of days is set in the config file; if you lower it, anything older is removed at the next cleanup and can't be restored.")
  })
})
