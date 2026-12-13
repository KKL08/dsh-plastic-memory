// 设置页「怎么管」→ 存储里的保留设置：自动清理历史版本开关的读写、说明，和最近删除的保留天数。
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
/** 历史版本说明的第一行：历史版本是什么。 */
const LEAD = '记忆的状态变了（比如从进行中变成已完成），或几条记忆并成一条时，改之前的样子会另存一版，agent 可以翻看。开了「按时间线查看记忆」后，时间线也靠它画出来。'
/** 说明的最后两行：旧规则取消了，和旧版本混用时要做什么。 */
const RETIRED = '以前的「定期精简」（每周留一版）和「只留最近」（只留最近 N 版）已经取消，升级后全部保留；想清理就打开这个开关。'
const DEVICES = '几台设备共用同一个记忆库时，请一起升级；还在用 0.2.1-beta.1、beta.2 的设备，请在它的配置文件里把 history.retention 设成 all，不然它还会按旧规则清理历史版本。'
const ruleHint = (days: number) => `默认全部保留。打开后，会定期清掉 ${days} 天以前的版本，被「决定」类记忆引用的照旧保留；清掉的找不回来，只能顺着记忆的出处回到原来的对话重读。`
const manageTab = () => within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么管/ })
const save = () => screen.getByRole('button', { name: '保存' })
const dialog = () => screen.getByRole('dialog', { name: '保存这些改动？' })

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

  it('说明常驻：历史版本是什么、默认全部保留、打开后清掉多少天以前的且找不回来、旧规则已取消、和旧版本混用时怎么做', () => {
    setup()
    expect(hintOf(LABEL)).toBe(LEAD + ruleHint(14) + RETIRED + DEVICES)
    fireEvent.click(cleanupSwitch())
    expect(hintOf(LABEL)).toBe(LEAD + ruleHint(14) + RETIRED + DEVICES)
  })

  it('开关名和说明里的天数是实际生效的：keepAllDays 配成 3 显示 3', () => {
    setup(section({ history: { keepAllDays: 3 } }))
    expect(cleanupSwitch('自动清理 3 天以前的历史版本')).toBeInTheDocument()
    expect(hintOf('自动清理 3 天以前的历史版本')).toBe(LEAD + ruleHint(3) + RETIRED + DEVICES)
  })

  it('配置文件里的天数写得不对：开关名不带天数，说明写打开了也先不清理', () => {
    setup(section({ history: { keepAllDays: 0 } }))
    const label = '自动清理旧的历史版本'
    expect(cleanupSwitch(label)).toBeInTheDocument()
    expect(hintOf(label)).toBe(LEAD + '默认全部保留。配置文件里的天数（history.keepAllDays）写得不对，打开了也先不清理，改正后生效。' + RETIRED + DEVICES)
    fireEvent.click(cleanupSwitch(label))
    fireEvent.click(save())
    expect(dialog()).not.toHaveTextContent('找不回来')
  })

  it('打开进草稿：「怎么管」带小圆点；确认框列「名称：关 → 开」和保存后的影响；保存写 history.cleanupOldVersions，别的键不动', async () => {
    const { form } = setup(section({ history: { mergeWindowMinutes: 30 } }))
    fireEvent.click(cleanupSwitch())
    expect(cleanupSwitch()).toHaveAttribute('aria-checked', 'true')
    expect(manageTab()).toHaveAccessibleName('怎么管，有未保存的修改')
    expect(form.calls).toHaveLength(0)
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${LABEL}：关 → 开`])
    expect(dialog()).toHaveTextContent('保存后会清掉 14 天以前的历史版本，清掉的找不回来。')
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['history', 'cleanupOldVersions'], value: true }])
    expect(form.value.history).toEqual({ mergeWindowMinutes: 30, cleanupOldVersions: true })
    expect(manageTab()).toHaveAccessibleName('怎么管')
  })

  it('关掉清理：确认框不写清掉找不回来', () => {
    setup(section({ history: { cleanupOldVersions: true, keepAllDays: 14 } }))
    fireEvent.click(cleanupSwitch())
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${LABEL}：开 → 关`])
    expect(dialog()).not.toHaveTextContent('找不回来')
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

  it('开关名、说明和确认框都是英文', () => {
    openEnglish(section({ retention: { days: 21 } }))
    const label = 'Automatically delete history versions older than 14 days'
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain('Deleted memories are kept for 21 days')
    const hint = item(label).querySelector('.pm-setting-hint')!.textContent
    expect(hint).toContain('All versions are kept by default. When this is on, versions older than 14 days are deleted from time to time;')
    expect(hint).toContain('set history.retention to all')
    fireEvent.click(within(panel()).getByRole('switch', { name: label }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const confirm = screen.getByRole('dialog')
    expect(within(confirm).getAllByRole('listitem').map(el => el.textContent)).toEqual([`${label}: Off → On`])
    expect(confirm).toHaveTextContent('After saving, history versions older than 14 days are deleted and can’t be brought back.')
  })

  it('天数是 1 时用单数：1 day；中文照常写数字', () => {
    const ones = section({ retention: { days: 1 }, history: { keepAllDays: 1 } })
    const view = openEnglish(ones)
    const label = 'Automatically delete history versions older than 1 day'
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain('Deleted memories are kept for 1 day and can be restored')
    expect(item(label).querySelector('.pm-setting-hint')!.textContent).toContain('versions older than 1 day are deleted from time to time')
    view.unmount()
    setup(ones)
    expect(hintOf('删除的记忆')).toContain('删掉的记忆留 1 天')
    expect(hintOf('自动清理 1 天以前的历史版本')).toContain('会定期清掉 1 天以前的版本')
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
