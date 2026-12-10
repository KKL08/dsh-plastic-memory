// 设置页「怎么管」→ 存储里的保留设置：历史版本三选项的读写、说明，和最近删除的保留天数。
import { describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type CheckupView, type HealthView, type LibraryView, type PendingView, RETENTION_MS } from '../../src/gui/contract.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { memory, NOW, levelCountsOf, renderInShell } from '../test-utils.tsx'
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
const pending = (): PendingView => ({ version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'none', items: [], levelCounts: levelCountsOf([]), typeLabels: {} })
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
const history = () => within(panel()).getByRole('tablist', { name: '历史版本' })
const option = (name: string) => within(history()).getByRole('tab', { name })
const item = (label: string) => within(panel()).getByText(label, { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement
const hintOf = (label: string) => item(label).querySelector('.pm-setting-hint')!.textContent
/** 历史版本各档说明上面固定的一行。 */
const LEAD = '记忆的状态变了（比如从进行中变成已完成），或几条记忆并成一条时，改之前的样子会另存一版，agent 可以翻看。开了「按时间线查看记忆」后，时间线也靠它画出来。'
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
  it('在存储小节里，排在对话原文记录库之后、删除的记忆之前；三个选项，旧配置没写时默认选定期精简', () => {
    setup()
    const storage = within(panel()).getByRole('heading', { name: '存储' }).closest('section')!
    expect([...storage.querySelectorAll('.pm-setting-label')].map(el => el.textContent)).toEqual(['记忆文件位置', '对话原文记录库', '历史版本', '删除的记忆'])
    expect(within(history()).getAllByRole('tab').map(el => el.textContent)).toEqual(['全部保留', '定期精简', '只留最近'])
    expect(option('定期精简')).toHaveAttribute('aria-selected', 'true')
  })

  it('说明先写历史版本是什么，再写所选方式留什么，数值取配置；会清掉版本的方式补一句清掉的找不回来', () => {
    setup(section({ history: { keepAllDays: 10, thinEveryDays: 3, keepRecent: 8 } }))
    expect(hintOf('历史版本')).toBe(LEAD + '近 10 天的版本全留；更早的每 3 天只留最新一版。第一版和被「决定」类记忆引用的版本一直保留。清掉的版本找不回来，只能顺着记忆的出处回到原来的对话重读。')
    fireEvent.click(option('只留最近'))
    expect(hintOf('历史版本')).toBe(LEAD + '只留最近 8 版；被「决定」类记忆引用的版本另外保留。清掉的版本找不回来，只能顺着记忆的出处回到原来的对话重读。')
    fireEvent.click(option('全部保留'))
    expect(hintOf('历史版本')).toBe(LEAD + '每一版都留着，旧版本会越积越多。')
  })

  it('选了进草稿：「怎么管」带小圆点；确认框列改了什么和清掉找不回来；保存写 history.retention，别的键不动', async () => {
    const { form } = setup(section({ history: { mergeWindowMinutes: 30 } }))
    fireEvent.click(option('只留最近'))
    expect(manageTab()).toHaveAccessibleName('怎么管，有未保存的修改')
    expect(form.calls).toHaveLength(0)
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual(['历史版本：定期精简 → 只留最近'])
    expect(dialog()).toHaveTextContent('保存后，按新方式清掉的历史版本找不回来。')
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([{ op: 'set', path: ['history', 'retention'], value: 'recent' }])
    expect(form.value.history).toEqual({ mergeWindowMinutes: 30, retention: 'recent' })
    expect(manageTab()).toHaveAccessibleName('怎么管')
  })

  it('改成全部保留：确认框不写清掉找不回来', () => {
    setup()
    fireEvent.click(option('全部保留'))
    fireEvent.click(save())
    expect(dialog()).not.toHaveTextContent('找不回来')
  })

  it('重新打开设置页显示配置里的当前值', () => {
    const first = setup(section({ history: { retention: 'all' } }))
    expect(option('全部保留')).toHaveAttribute('aria-selected', 'true')
    first.unmount()
    setup(section({ history: { retention: 'recent' } }))
    expect(option('只留最近')).toHaveAttribute('aria-selected', 'true')
  })

  it('设置页开着时别处改了历史保留：没改这一项时跟着显示新值', () => {
    const { form } = setup()
    act(() => { form.externalChange([{ op: 'set', path: ['history', 'retention'], value: 'all' }]) })
    expect(option('全部保留')).toHaveAttribute('aria-selected', 'true')
  })

  it('写配置失败：提示没保存成功，草稿里的选择留着，配置不变', async () => {
    const { form } = setup()
    fireEvent.click(option('只留最近'))
    form.rejectNext()
    await clickSave(form)
    expect(await screen.findByText('没有保存成功，再试一次。')).toBeInTheDocument()
    expect(option('只留最近')).toHaveAttribute('aria-selected', 'true')
    expect(form.value.history).toEqual(DEFAULT_SECTION.history)
  })

  it('配置文件里手写了认不出的方式：一项都不选，说明写认不出、先不清理；选一项就能改回来', async () => {
    const { form } = setup(section({ history: { retention: 'forever' } }))
    expect(within(history()).getAllByRole('tab').filter(el => el.getAttribute('aria-selected') === 'true')).toEqual([])
    expect(hintOf('历史版本')).toBe(LEAD + '配置文件里写的「forever」认不出，历史先不清理。选一项就能改回来。')
    fireEvent.click(option('全部保留'))
    fireEvent.click(save())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toEqual(['历史版本：「forever」（认不出） → 全部保留'])
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
    await waitFor(() => { expect(form.value.history).toEqual({ retention: 'all' }) })
  })

  it('所选方式要用的数在配置文件里写得不对：说明写先不清理', () => {
    setup(section({ history: { retention: 'recent', keepRecent: 0 } }))
    expect(hintOf('历史版本')).toBe(LEAD + '配置文件里这种方式要用的天数或版数写得不对，历史先不清理，改正后生效。')
    fireEvent.click(option('定期精简'))
    expect(hintOf('历史版本')).toContain('近 14 天的版本全留')
  })

  it('配置只读：三个选项都禁用', () => {
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    renderInShell(<SettingsPage form={createFakeConfigForm({ writable: false })} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    fireEvent.click(manageTab())
    for (const el of within(history()).getAllByRole('tab')) expect(el).toBeDisabled()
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
  it('历史版本的名字、选项、说明和确认框都是英文', () => {
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: section({ retention: { days: 21 } }) })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    const group = within(panel()).getByRole('tablist', { name: 'Version history' })
    expect(within(group).getAllByRole('tab').map(el => el.textContent)).toEqual(['Keep all', 'Thin out', 'Recent only'])
    expect(item('Deleted memories').querySelector('.pm-setting-hint')!.textContent).toContain('Deleted memories are kept for 21 days')
    expect(item('Version history').querySelector('.pm-setting-hint')!.textContent).toContain('Versions from the last 14 days are all kept.')
    fireEvent.click(within(group).getByRole('tab', { name: 'Recent only' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const confirm = screen.getByRole('dialog')
    expect(within(confirm).getAllByRole('listitem').map(el => el.textContent)).toEqual([expect.stringContaining('Version history')])
    expect(confirm).toHaveTextContent('After saving, versions removed under the new option can’t be brought back.')
  })

  it('数是 1 时用单数：1 day、1 version；中文照常写数字', () => {
    const ones = section({ retention: { days: 1 }, history: { retention: 'thinned', keepAllDays: 1, thinEveryDays: 1, keepRecent: 1 } })
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    const view = render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: ones })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    const hint = (label: string) => item(label).querySelector('.pm-setting-hint')!.textContent
    expect(hint('Deleted memories')).toContain('Deleted memories are kept for 1 day and can be restored')
    expect(hint('Version history')).toContain('Versions from the last day are all kept. Before that, only the newest version from every day is kept.')
    const group = within(panel()).getByRole('tablist', { name: 'Version history' })
    fireEvent.click(within(group).getByRole('tab', { name: 'Recent only' }))
    expect(hint('Version history')).toContain('Only the latest version is kept;')
    view.unmount()
    setup(ones)
    expect(hintOf('删除的记忆')).toContain('删掉的记忆留 1 天')
    expect(hintOf('历史版本')).toContain('近 1 天的版本全留；更早的每 1 天只留最新一版')
    fireEvent.click(option('只留最近'))
    expect(hintOf('历史版本')).toContain('只留最近 1 版；')
  })

  it('多于 1 时用复数：days、versions', () => {
    const gateway = createFakeGateway({ views: views(), respond: respond as never })
    render(<PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm({ value: section({ history: { retention: 'recent', keepAllDays: 2, thinEveryDays: 3, keepRecent: 2 } }) })} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to manage' }))
    const hint = (label: string) => item(label).querySelector('.pm-setting-hint')!.textContent
    expect(hint('Version history')).toContain('Only the latest 2 versions are kept;')
    fireEvent.click(within(within(panel()).getByRole('tablist', { name: 'Version history' })).getByRole('tab', { name: 'Thin out' }))
    expect(hint('Version history')).toContain('Versions from the last 2 days are all kept. Before that, only the newest version from every 3 days is kept.')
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
