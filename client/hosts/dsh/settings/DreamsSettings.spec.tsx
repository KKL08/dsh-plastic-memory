// 设置页「怎么管 › 记忆梦境（Brewing Dreams）」：入口、模型、改重要记忆前、重要记忆的类型、本周用量；体检关了时置灰。
import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GUI_VIEW_VERSION, type CheckupView, type DeletedView, type DreamsOverview, type LibraryView, type MemoryCommand, type ModelChoices, type SelectionRead } from '../../../../src/gui/contract.ts'
import type { ViewState } from '../../../gateway.ts'
import { createFakeGateway } from '../../../gateway.fake.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en } from '../../../locales.ts'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import { memory, NOW, renderInShell } from '../../../test-utils.tsx'
import { checkupView, libraryView } from '../../../test-views.ts'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'
import { clickDialogSave, confirmLines, save, saveDialog } from './test-settings.tsx'

const CHOICES: ModelChoices = [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [] }] }]

const overview = (o: Partial<DreamsOverview> = {}): DreamsOverview =>
  ({ isComplete: true, defaultEnabled: true, defaultSessionReview: false, weekTokens: 12_000, weekCap: 200_000, ...o })

function checkups({ dreams = overview(), selection = null }: { dreams?: DreamsOverview | null; selection?: SelectionRead | 'missing' } = {}): CheckupView {
  return checkupView({
    selections: { checkup: null, expansion: null, ...(selection === 'missing' ? {} : { dreams: selection }) },
    ...(dreams === null ? {} : { dreams }),
  })
}

/** 全部记忆视图：每个类型名一条记忆（全局层）。 */
const library = (types: string[]): LibraryView => libraryView({ layers: [{ layer: { kind: 'global' }, items: types.map((type, i) => memory({ id: `m${i}`, type })) }] })
/** 最近删除视图：每个类型名一条。 */
const deleted = (types: string[]): DeletedView => ({
  version: GUI_VIEW_VERSION,
  items: types.map((type, i) => ({ memory: memory({ id: `d${i}`, type }), deletedAt: NOW, purgeAt: NOW + 1 })),
})

/**
 * @param value 宿主解析好的配置段里要改的几项（其余取 DEFAULT_SECTION）。
 * @param user 用户层：用户存过的几项；不给时宿主快照里没有用户层。
 * @param memories 全部记忆视图；缺省是空库（各类型都没有记忆），传 ViewState 模拟还在读。
 * @param deletedMemories 最近删除里的记忆类型；不给时最近删除视图还没生成。
 */
function setup({ value = {}, user, view = checkups(), memories = library([]), deletedMemories }: {
  value?: Record<string, unknown>
  user?: Record<string, unknown>
  view?: CheckupView
  memories?: LibraryView | ViewState<LibraryView>
  deletedMemories?: string[]
} = {}) {
  const commands: MemoryCommand[] = []
  const gateway = createFakeGateway({
    views: { checkups: view, library: memories, ...(deletedMemories === undefined ? {} : { deleted: deleted(deletedMemories) }) },
    respond: (command) => {
      commands.push(command)
      if (command.cmd === 'list-models') return { ok: true, cmd: command.cmd, providers: CHOICES }
      if (command.cmd === 'dialogue-records-state') return { ok: true, cmd: command.cmd, dialogueRecords: { status: 'none' } }
      return { ok: true, cmd: command.cmd }
    },
  })
  const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), ...value }, ...(user === undefined ? {} : { user }) })
  const onOpenMemoryPage = vi.fn()
  renderInShell(<SettingsPage form={form} onOpenMemoryPage={onOpenMemoryPage} now={NOW} />, gateway)
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么管/ }))
  return { form, commands, onOpenMemoryPage }
}

const part = () => screen.getByRole('heading', { level: 3, name: /^记忆梦境（Brewing Dreams）/ }).closest('section')!
const tier = (name: string) => within(within(part()).getByRole('tablist', { name: '改重要记忆前' })).getByRole('tab', { name })
const focus = (name: string) => within(part()).getByRole('checkbox', { name })
const group = (name: string) => within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: new RegExp(`^${name}`) })
/** 到「记什么」选当前场景，再回「怎么管」。 */
const pickScene = (name: string) => {
  fireEvent.click(group('记什么'))
  fireEvent.click(screen.getByRole('radio', { name }))
  fireEvent.click(group('怎么管'))
}
const checkedFocus = () => within(part()).getAllByRole('checkbox').filter(c => (c as HTMLInputElement).checked)
/** 用户存过的重要记忆类型：解析值和用户层里都有这一份（other 是一起存过的其他项）。 */
const savedFocus = (focusTypes: string[], other: Record<string, unknown> = {}) => ({
  value: { ...other, brewingDreams: { ...DEFAULT_SECTION.brewingDreams, focusTypes } },
  user: { ...other, brewingDreams: { focusTypes } },
})
const capGroup = () => within(part()).getByRole('group', { name: '每周用量上限' })
const capItem = () => capGroup().closest('.pm-setting') as HTMLElement
const capMore = () => within(capGroup()).getByRole('button', { name: '多 50 万' })
const capLess = () => within(capGroup()).getByRole('button', { name: '少 50 万' })

const TIER_RESIDENT = '梦境要改重要记忆时，先等你确认，还是直接改。'
const TIER_INFO = [
  '先问你：梦境要改写或补充重要记忆的正文时，先放进记忆页「待处理」里等你确认；要合并重要记忆时不动手，只在梦境报告里给出建议。不重要的直接改。',
  '梦境自主优化：重要记忆也直接改，梦境报告里排最前、标「重要」，可以撤销。',
  '两档都一样：梦境没把握的改动一律交给你定；上了锁的记忆只提醒，不改。',
]
const tierControl = () => within(part()).getByRole('tablist', { name: '改重要记忆前' })
const tierHint = () => tierControl().closest('.pm-setting')!.querySelector('.pm-setting-hint')!
const tierInfo = () => within(tierControl().closest('.pm-setting') as HTMLElement).getByRole('button', { name: '关于改重要记忆前' })
const tierParagraphs = () => [...tierControl().closest('.pm-setting')!.querySelector('.pm-info-pop')!.children].map(el => el.textContent)

describe('改重要记忆前', () => {
  it('缺省选中先问你；常驻一句，两档、两档共通的一条逐段收进「i」，不随选项换', () => {
    setup()
    expect(tier('先问你')).toHaveAttribute('aria-selected', 'true')
    expect(tierHint().textContent).toBe(TIER_RESIDENT)
    expect(tierControl()).toHaveAccessibleDescription(TIER_RESIDENT)
    fireEvent.click(tierInfo())
    expect(tierParagraphs()).toEqual(TIER_INFO)
    expect(tierControl()).toHaveAccessibleDescription(TIER_RESIDENT)
    fireEvent.click(tierInfo())
    fireEvent.click(tier('梦境自主优化'))
    expect(tierHint().textContent).toBe(TIER_RESIDENT)
    fireEvent.click(tierInfo())
    expect(tierParagraphs()).toEqual(TIER_INFO)
  })

  it('英文界面同一排法', () => {
    render(<PanelShell gateway={createFakeGateway({ views: { checkups: checkups(), library: library([]) } })} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: /^How to manage/ }))
    const control = screen.getByRole('tablist', { name: 'Before changing important memories' })
    const item = control.closest('.pm-setting') as HTMLElement
    expect(control).toHaveAccessibleDescription('Whether Brewing Dreams waits for your confirmation or goes ahead when it wants to change an important memory.')
    fireEvent.click(within(item).getByRole('button', { name: 'About before changing important memories' }))
    expect([...item.querySelector('.pm-info-pop')!.children].map(el => el.textContent)).toEqual([
      'Ask me first: when Brewing Dreams wants to rewrite or add to the content of an important memory, it puts the change under To do on the Memory page for you to confirm. When it wants to merge important memories, it only suggests that in the Brewing Dreams report. Other memories are changed directly.',
      'Let Brewing Dreams handle it: important memories are changed too, listed first in the Brewing Dreams report and marked Important, and can be undone.',
      "Either way: changes Brewing Dreams isn't sure about are always left to you, and locked memories only get a reminder and are never changed.",
    ])
  })

  it('改成梦境自主优化进草稿：保存确认写「改重要记忆前：先问你 → 梦境自主优化」和生效提示，保存后写 brewingDreams.tier', async () => {
    const { form } = setup()
    fireEvent.click(tier('梦境自主优化'))
    fireEvent.click(save())
    expect(confirmLines()).toContain('改重要记忆前：先问你 → 梦境自主优化')
    expect(saveDialog()).toHaveTextContent('「改重要记忆前」和重要记忆的类型，从下次梦境运行起生效。')
    await clickDialogSave()
    expect((form.getSnapshot().value as { brewingDreams: { tier: string } }).brewingDreams.tier).toBe('trust')
  })

  it('配置文件里的档位认不出：哪一项都不选，说明写先按先问你处理', () => {
    setup({ value: { brewingDreams: { tier: 'yolo' } } })
    expect(tier('先问你')).toHaveAttribute('aria-selected', 'false')
    expect(tier('梦境自主优化')).toHaveAttribute('aria-selected', 'false')
    const UNKNOWN = '配置文件里的「yolo」认不出，先按「先问你」处理。'
    expect(tierHint().innerHTML).toBe(`${UNKNOWN}<br>${TIER_RESIDENT}`)
    expect(tierControl()).toHaveAccessibleDescription(UNKNOWN + TIER_RESIDENT)
    fireEvent.click(tierInfo())
    expect(tierParagraphs()).toEqual(TIER_INFO)
  })
})

describe('哪些类型算重要记忆', () => {
  it('标题写「哪些类型算重要记忆」，说明只算出自你亲口说的；缺省勾偏好、画像、决定；只列当前场景的类型', () => {
    setup({ value: { template: 'office' } })
    expect(within(part()).getByRole('group', { name: '哪些类型算重要记忆' })).toHaveAccessibleDescription('勾选的类型里、出自你亲口说的记忆算重要记忆；模型推断出来的不算。')
    const checked = within(part()).getAllByRole('checkbox').filter(c => (c as HTMLInputElement).checked)
    expect(checked).toEqual([focus('用户画像'), focus('行为偏好'), focus('决定')])
    expect(within(part()).queryByRole('checkbox', { name: /已不在当前场景/ })).toBeNull()
  })

  it('编码场景、没存过：不列决定，也没有已不在当前场景的一行', () => {
    setup({ value: { template: 'coding' } })
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
    expect(within(part()).queryByRole('checkbox', { name: /已不在当前场景/ })).toBeNull()
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好')])
  })

  it('自建场景里没有决定、没存过：不列决定，也没有已不在当前场景的一行', () => {
    const scenes = { ...DEFAULT_SECTION.scenes, 'scene-writing': { label: '写作', types: ['profile', 'preference', 'reference'] } }
    setup({ value: { template: 'scene-writing', scenes } })
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
    expect(within(part()).queryByRole('checkbox', { name: /已不在当前场景/ })).toBeNull()
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好')])
  })

  it('办公时存过含决定的列表、换到编码：决定列在末尾标已不在当前场景、已勾选，取消后保存写回去掉它的列表', async () => {
    const { form } = setup(savedFocus(['preference', 'profile', 'decision'], { template: 'coding' }))
    const box = focus('决定（已不在当前场景）')
    expect(box).toBeChecked()
    const boxes = within(part()).getAllByRole('checkbox')
    expect(boxes[boxes.length - 1]).toBe(box)
    fireEvent.click(box)
    expect(box).not.toBeChecked()
    fireEvent.click(save())
    expect(confirmLines()).toContain('重要记忆的类型：去掉「决定」')
    await clickDialogSave()
    expect((form.getSnapshot().user as { brewingDreams: { focusTypes: string[] } }).brewingDreams.focusTypes).toEqual(['preference', 'profile'])
  })

  it('编码场景、没存过时只改了别的梦境设置并保存：不写重要记忆的类型，保存后仍不列决定', async () => {
    const { form } = setup({ value: { template: 'coding' } })
    fireEvent.click(tier('梦境自主优化'))
    fireEvent.click(save())
    expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
    await clickDialogSave()
    expect(form.getSnapshot().user).toEqual({ brewingDreams: { tier: 'trust' } })
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
  })

  it('没存过时在草稿里从编码换到办公、再去掉决定：确认框写去掉「决定」和生效提示，保存后写去掉它的列表', async () => {
    const { form } = setup({ value: { template: 'coding' } })
    pickScene('办公')
    expect(focus('决定')).toBeChecked()
    fireEvent.click(focus('决定'))
    fireEvent.click(save())
    expect(confirmLines()).toContain('重要记忆的类型：去掉「决定」')
    expect(saveDialog()).toHaveTextContent('「改重要记忆前」和重要记忆的类型，从下次梦境运行起生效。')
    await clickDialogSave()
    expect(form.getSnapshot().user).toEqual({ template: 'office', brewingDreams: { focusTypes: ['preference', 'profile'] } })
  })

  it('通用场景（新装默认）、没存过：不列决定，只勾当前场景里有的缺省类型', () => {
    setup()
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
    expect(within(part()).queryByRole('checkbox', { name: /已不在当前场景/ })).toBeNull()
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好')])
  })

  it('办公时存过含决定的列表、在草稿里换到编码：决定列在末尾标已不在当前场景、已勾选', () => {
    setup(savedFocus(['preference', 'profile', 'decision'], { template: 'office' }))
    pickScene('编码')
    const box = focus('决定（已不在当前场景）')
    expect(box).toBeChecked()
    const boxes = within(part()).getAllByRole('checkbox')
    expect(boxes[boxes.length - 1]).toBe(box)
  })

  it('没存过时在编码场景勾掉一类又勾回、再换到办公：显示跟着办公的缺省走，保存不写这一项', async () => {
    const { form } = setup({ value: { template: 'coding' } })
    fireEvent.click(focus('用户画像'))
    fireEvent.click(focus('用户画像'))
    pickScene('办公')
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好'), focus('决定')])
    fireEvent.click(save())
    expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
    await clickDialogSave()
    expect(form.getSnapshot().user).toEqual({ template: 'office' })
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好'), focus('决定')])
  })

  it('宿主解析值带着缺省三项、用户层里没有这一项：编码场景下不列决定，只勾当前场景里有的缺省类型', () => {
    setup({ value: { template: 'coding' }, user: { template: 'coding', brewingDreams: { tier: 'gatekeep' } } })
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
    expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好')])
  })

  describe('没存过时缺省里当前场景没有的类型：按库里有没有这类记忆决定列不列', () => {
    const saveAndRead = async (form: ReturnType<typeof setup>['form']) => {
      fireEvent.click(save())
      await clickDialogSave()
      return (form.getSnapshot().user as { brewingDreams?: { focusTypes?: string[] } }).brewingDreams?.focusTypes
    }

    it('库里有决定类记忆、编码场景：决定（已不在当前场景）照常列出、已勾选；勾掉用户画像后写偏好和决定', async () => {
      const { form } = setup({ value: { template: 'coding' }, memories: library(['decision', 'preference']) })
      const box = focus('决定（已不在当前场景）')
      expect(box).toBeChecked()
      expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好'), box])
      fireEvent.click(focus('用户画像'))
      expect(await saveAndRead(form)).toEqual(['preference', 'decision'])
    })

    it('决定类记忆只在最近删除里：同样算库里有，照常列出、已勾选', () => {
      setup({ value: { template: 'coding' }, deletedMemories: ['decision'] })
      expect(focus('决定（已不在当前场景）')).toBeChecked()
    })

    it('库里没有决定类记忆、编码场景：不列决定；勾掉用户画像后只写偏好', async () => {
      const { form } = setup({ value: { template: 'coding' }, memories: library(['preference', 'knowledge']), deletedMemories: ['profile'] })
      expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
      fireEvent.click(focus('用户画像'))
      expect(await saveAndRead(form)).toEqual(['preference'])
    })

    it('全部记忆还没读到：照常列出决定、已勾选；勾掉用户画像后写偏好和决定', async () => {
      const { form } = setup({ value: { template: 'coding' }, memories: { status: 'loading' } })
      expect(focus('决定（已不在当前场景）')).toBeChecked()
      fireEvent.click(focus('用户画像'))
      expect(await saveAndRead(form)).toEqual(['preference', 'decision'])
    })

    it('库里没有决定类记忆、没存过时在办公去掉决定再换到编码：和编码的缺省相同，确认框不提、保存不写这一项', async () => {
      const { form } = setup({ value: { template: 'office' } })
      fireEvent.click(focus('决定'))
      pickScene('编码')
      fireEvent.click(save())
      expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
      await clickDialogSave()
      expect(form.getSnapshot().user).toEqual({ template: 'coding' })
    })

    it('存过的列表原样显示：库里有决定类记忆、存过的列表里没有决定，编码场景下不列决定', () => {
      setup({ ...savedFocus(['preference', 'profile'], { template: 'coding' }), memories: library(['decision']) })
      expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
      expect(checkedFocus()).toEqual([focus('用户画像'), focus('行为偏好')])
    })
  })

  it('配置里有、池里没有的类型列在末尾、标已不在当前场景，可以取消勾选', () => {
    setup(savedFocus(['preference', 'gone-type']))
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
    fireEvent.click(save())
    expect(confirmLines().find(l => l?.startsWith('重要记忆的类型：'))).toMatch(/^重要记忆的类型：加上「.+」；去掉「.+」$/)
    await clickDialogSave()
    const saved = (form.getSnapshot().value as { brewingDreams: { focusTypes: string[] } }).brewingDreams.focusTypes
    expect(saved).toEqual(['preference', 'knowledge'])
  })

  it('只换了顺序不算改动', () => {
    setup(savedFocus(['decision', 'preference', 'profile']))
    expect(screen.queryByRole('button', { name: '保存' })).toBeDisabled()
  })
})

describe('模型、用量、入口', () => {
  it('模型用选择键 dreams，跟随项叫跟随体检用的模型；改了立即发 set-model-selection', () => {
    const { commands } = setup()
    const box = within(part()).getByRole('combobox', { name: '记忆梦境用的模型' }) as HTMLSelectElement
    expect(box.selectedOptions[0]).toHaveTextContent('跟随体检用的模型')
    fireEvent.change(box, { target: { value: box.options[box.options.length - 1]!.value } })
    expect(commands.find(c => c.cmd === 'set-model-selection')).toMatchObject({ key: 'dreams' })
  })

  it('视图里没有 dreams 选择（上一个发布版的进程写的）：写无法确认、置灰', () => {
    setup({ view: checkups({ selection: 'missing' }) })
    expect(within(part()).getByRole('combobox', { name: '记忆梦境用的模型' })).toBeDisabled()
  })

  it('用量并进说明，写最近 7 天已用多少；上限在加减器里，不在说明里重复', () => {
    setup()
    expect(capGroup()).toHaveAccessibleDescription('用量达到上限后暂停运行，最近 7 天已用约 12,000 token。')
    expect(part()).not.toHaveTextContent('/ 200,000 token')
  })

  it('用量读不到（视图没有 dreams）', () => {
    setup({ view: checkups({ dreams: null }) })
    expect(capGroup()).toHaveAccessibleDescription('用量达到上限后暂停运行，现在读不到用量记录。')
    expect(part()).not.toHaveTextContent('本周已用约 0')
  })

  it('用量记录读不全（isComplete 假）：写读不到，不写 0', () => {
    setup({ view: checkups({ dreams: overview({ isComplete: false, weekTokens: 0 }) }) })
    expect(capGroup()).toHaveAccessibleDescription('用量达到上限后暂停运行，现在读不到用量记录。')
    expect(part()).not.toHaveTextContent('本周已用约 0')
  })

  it('入口落在「总览」的记忆梦境视图', () => {
    const { onOpenMemoryPage } = setup()
    fireEvent.click(within(part()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' }))
    expect(onOpenMemoryPage).toHaveBeenCalledWith({ view: 'dreams', scope: { kind: 'all' } })
  })

  it('入口的说明写在那里按范围开启和现在的默认值，没有「i」；卡下没有脚注', () => {
    setup()
    expect(within(part()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' })).toHaveAccessibleDescription('在那里按范围开启、查看每次的报告，现在默认开着。')
    expect(within(part()).queryByRole('button', { name: '关于开启和查看报告' })).toBeNull()
    expect(part().lastElementChild).toHaveClass('pm-group-card')
  })
})

describe('每周用量上限', () => {
  it('缺省 2,000,000，减号不可点；每点一次加 50 万，到 10,000,000 加号不可点；「i」里写手动运行也停、什么时候恢复', () => {
    setup()
    expect(capGroup()).toHaveTextContent('2,000,000 token')
    expect(capLess()).toBeDisabled()
    fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('2,500,000 token')
    for (let i = 0; i < 15; i += 1) fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('10,000,000 token')
    expect(capMore()).toBeDisabled()
    fireEvent.click(within(capItem()).getByRole('button', { name: '关于每周用量上限' }))
    expect(within(capItem()).getByText('手动运行同样受限，用量回落到上限以下后恢复。')).toBeInTheDocument()
  })

  it('保存确认写「每周用量上限：2,000,000 token → 2,500,000 token」，保存后写 brewingDreams.weeklyTokenCap', async () => {
    const { form } = setup()
    fireEvent.click(capMore())
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['每周用量上限：2,000,000 token → 2,500,000 token'])
    await clickDialogSave()
    expect((form.getSnapshot().value as { brewingDreams: { weeklyTokenCap: number } }).brewingDreams.weeklyTokenCap).toBe(2_500_000)
  })

  it('配置文件里写 0：显示不设上限，减号不可点，点加号回到 2,000,000', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: 0 } } })
    expect(capGroup()).toHaveTextContent('不设上限（配置文件里写的 0）')
    expect(capGroup()).toHaveAccessibleDescription('最近 7 天已用约 12,000 token。')
    expect(capLess()).toBeDisabled()
    fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('2,000,000 token')
    expect(capGroup()).toHaveAccessibleDescription('用量达到上限后暂停运行，最近 7 天已用约 12,000 token。')
  })

  it('没有上限、用量也读不到：只写读不到', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: 0 } }, view: checkups({ dreams: null }) })
    expect(capGroup()).toHaveAccessibleDescription('现在读不到用量记录。')
  })

  it('配置文件里写范围外或不在 50 万整数倍上的值：照实显示，点一下落到范围里最近的整档', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: 12_300_000 } } })
    expect(capGroup()).toHaveTextContent('12,300,000 token')
    expect(capMore()).toBeDisabled()
    fireEvent.click(capLess())
    expect(capGroup()).toHaveTextContent('10,000,000 token')
  })

  it('不在整档上：加号到上一档、减号到下一档', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: 2_300_000 } } })
    fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('2,500,000 token')
    fireEvent.click(capLess())
    fireEvent.click(capLess())
    expect(capGroup()).toHaveTextContent('2,000,000 token')
  })

  it('配置文件里写的不是非负数：按缺省 2,000,000 显示（同服务端）', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: -1 } } })
    expect(capGroup()).toHaveTextContent('2,000,000 token')
  })
})

describe('体检在配置文件里关了', () => {
  it('四项置灰，说明换成原因', () => {
    setup({ value: { governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } } })
    expect(tier('梦境自主优化')).toBeDisabled()
    for (const box of within(part()).getAllByRole('checkbox')) expect(box).toBeDisabled()
    expect(within(part()).getByRole('combobox', { name: '记忆梦境用的模型' })).toBeDisabled()
    expect(capMore()).toBeDisabled()
    expect(within(part()).getAllByText('体检已在配置文件里关闭').length).toBeGreaterThanOrEqual(3)
    expect(tierHint().textContent).toBe('体检已在配置文件里关闭')
    expect(within(part()).queryByRole('button', { name: '关于改重要记忆前' })).toBeNull()
  })
})

describe('开启和查看报告：现在的默认值', () => {
  const entry = () => within(part()).getByText('开启和查看报告', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement

  it('默认开着：说明末尾写现在默认开着', () => {
    setup({ view: checkups({ dreams: overview({ defaultEnabled: true }) }) })
    expect(within(entry()).getByText('在那里按范围开启、查看每次的报告，现在默认开着。')).toBeInTheDocument()
  })

  it('默认关着：说明末尾写现在默认关着', () => {
    setup({ view: checkups({ dreams: overview({ defaultEnabled: false }) }) })
    expect(within(entry()).getByText('在那里按范围开启、查看每次的报告，现在默认关着。')).toBeInTheDocument()
  })

  it('视图里读不到梦境总况：说明里不写默认值，链接照常', () => {
    setup({ view: checkups({ dreams: null }) })
    expect(within(entry()).getByText('在那里按范围开启，查看每次的报告。')).toBeInTheDocument()
    expect(within(entry()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' })).toBeInTheDocument()
  })
  it('梦境记录读不全（isComplete 假）：同记忆页按读不到处理，说明里不写默认值', () => {
    setup({ view: checkups({ dreams: overview({ isComplete: false, defaultEnabled: false }) }) })
    expect(within(entry()).getByText('在那里按范围开启，查看每次的报告。')).toBeInTheDocument()
  })
})

const MANUAL = '手动运行不受间隔和「更多运行条件」限制。'
const MORE_HINT = '记忆变化最少、新消息最少、最短空闲时间'
const intervalGroup = () => within(part()).getByRole('group', { name: '两次运行的最短间隔' })
const intervalItem = () => intervalGroup().closest('.pm-setting') as HTMLElement
const more = () => within(part()).getByRole('button', { name: '更多运行条件' })
const stepGroup = (name: string) => within(part()).getByRole('group', { name })
const stepItem = (name: string) => stepGroup(name).closest('.pm-setting') as HTMLElement
const stepButton = (group: string, name: string) => within(stepGroup(group)).getByRole('button', { name })
const itemLabels = () => [...part().querySelectorAll('.pm-setting-label')].map(el => el.textContent)

describe('两次运行的最短间隔', () => {
  it('缺省 7 天，排在每周用量上限后面、挨着「更多运行条件」；读屏名少 1 天、多 1 天，一次走 1 天，1–30 天两端停住', () => {
    setup()
    expect(itemLabels().slice(5, 8)).toEqual(['每周用量上限', '两次运行的最短间隔', '更多运行条件'])
    expect(intervalGroup()).toHaveTextContent('7 天')
    fireEvent.click(within(intervalGroup()).getByRole('button', { name: '多 1 天' }))
    expect(intervalGroup()).toHaveTextContent('8 天')
    for (let i = 0; i < 30; i += 1) fireEvent.click(within(intervalGroup()).getByRole('button', { name: '少 1 天' }))
    expect(intervalGroup()).toHaveTextContent('1 天')
    expect(within(intervalGroup()).getByRole('button', { name: '少 1 天' })).toBeDisabled()
  })

  it('间隔的「i」里写手动运行不受限制，「更多运行条件」收起时也点得开；步进念到的只有正文', () => {
    setup()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
    expect(intervalGroup()).toHaveAccessibleDescription('上次运行完成后，再次自动运行前的最短间隔。')
    expect(within(intervalItem()).queryByText(MANUAL)).toBeNull()
    fireEvent.click(within(intervalItem()).getByRole('button', { name: '关于两次运行的最短间隔' }))
    expect(within(intervalItem()).getByText(MANUAL)).toBeInTheDocument()
    expect(intervalGroup()).toHaveAccessibleDescription('上次运行完成后，再次自动运行前的最短间隔。')
  })

  it('英文界面：折叠行写出三项，间隔的「i」里写手动运行不受限制', () => {
    const form = createFakeConfigForm()
    render(<PanelShell gateway={createFakeGateway({ views: { checkups: checkups(), library: library([]) } })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: /^How to manage/ }))
    const group = screen.getByRole('group', { name: 'Minimum interval between runs' })
    expect(group).toHaveTextContent('7 days')
    const row = screen.getByRole('button', { name: 'More run conditions' })
    expect(row).toHaveAttribute('aria-expanded', 'false')
    expect(row).toHaveAccessibleDescription('Minimum changed memories, minimum new messages, minimum idle time')
    const intervalRow = within(group.closest('.pm-setting') as HTMLElement)
    fireEvent.click(intervalRow.getByRole('button', { name: 'About Minimum interval between runs' }))
    expect(intervalRow.getByText("Manual runs aren't limited by the interval or by More run conditions.")).toBeInTheDocument()
  })

  it('配置文件里写 45 天：照实显示，加号置灰，减一次到 30 天；写 0.5 天照实显示，加一次到 1 天', () => {
    const { unmount } = renderedWith({ brewingDreams: { ...DEFAULT_SECTION.brewingDreams, minIntervalDays: 45 } })
    expect(intervalGroup()).toHaveTextContent('45 天')
    expect(within(intervalGroup()).getByRole('button', { name: '多 1 天' })).toBeDisabled()
    fireEvent.click(within(intervalGroup()).getByRole('button', { name: '少 1 天' }))
    expect(intervalGroup()).toHaveTextContent('30 天')
    unmount()
    renderedWith({ brewingDreams: { ...DEFAULT_SECTION.brewingDreams, minIntervalDays: 0.5 } })
    expect(intervalGroup()).toHaveTextContent('0.5 天')
    fireEvent.click(within(intervalGroup()).getByRole('button', { name: '多 1 天' }))
    expect(intervalGroup()).toHaveTextContent('1 天')
  })

  it('改了以后「怎么管」页签带圆点；保存确认写「两次运行的最短间隔：7 天 → 3 天」，只写 brewingDreams.minIntervalDays', async () => {
    const { form } = setup()
    for (let i = 0; i < 4; i += 1) fireEvent.click(within(intervalGroup()).getByRole('button', { name: '少 1 天' }))
    expect(group('怎么管').querySelector('.pm-dirty-dot')).not.toBeNull()
    expect(group('怎么用').querySelector('.pm-dirty-dot')).toBeNull()
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['两次运行的最短间隔：7 天 → 3 天'])
    await clickDialogSave()
    expect(form.calls.at(-1)!.ops).toEqual([{ op: 'set', path: ['brewingDreams', 'minIntervalDays'], value: 3 }])
  })
})

/** 配置段里改几项后渲染设置页，停在「怎么管」。 */
function renderedWith(value: Record<string, unknown>, user?: Record<string, unknown>) {
  const form = createFakeConfigForm({ value: { ...structuredClone(DEFAULT_SECTION), ...value }, ...(user === undefined ? {} : { user }) })
  const view = renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, createFakeGateway({ views: { checkups: checkups(), library: library([]) } }))
  fireEvent.click(group('怎么管'))
  return { form, ...view }
}

const dreamsValue = (patch: Record<string, unknown>) => ({ brewingDreams: { ...DEFAULT_SECTION.brewingDreams, ...patch } })

describe('记忆梦境的「更多运行条件」', () => {
  it('默认收起，排在节末；里面三项不在读屏树里；整行一个按钮，描述写出三项，没有改动时不写「已改」', () => {
    setup()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
    expect(more()).toHaveAccessibleDescription(MORE_HINT)
    expect(more()).toHaveTextContent(MORE_HINT)
    expect(within(part()).queryByText(/^已改/)).toBeNull()
    for (const name of ['记忆变化最少', '新消息最少', '最短空闲时间']) expect(within(part()).queryByRole('group', { name })).toBeNull()
    // 折叠行后面紧跟收起的折叠区，两者是卡里最后两个元素
    const row = more()
    expect(row.parentElement).toBe(part().querySelector('.pm-group-card'))
    expect(row.nextElementSibling).toBe(row.parentElement!.lastElementChild)
    expect(row.nextElementSibling).toHaveAttribute('hidden')
  })

  it('点开后依次是记忆变化最少、新消息最少、最短空闲时间，各显示缺省值、说明，「i」里有缺省值；按钮指向折叠区', () => {
    setup()
    fireEvent.click(more())
    expect(more()).toHaveAttribute('aria-expanded', 'true')
    const body = document.getElementById(more().getAttribute('aria-controls')!)!
    expect([...body.querySelectorAll('.pm-setting-label')].map(el => el.textContent)).toEqual(['记忆变化最少', '新消息最少', '最短空闲时间'])
    expect(stepGroup('记忆变化最少')).toHaveTextContent('30 条')
    expect(stepGroup('新消息最少')).toHaveTextContent('50 条')
    expect(stepGroup('最短空闲时间')).toHaveTextContent('30 分钟')
    expect(stepGroup('记忆变化最少')).toHaveAccessibleDescription('上次运行完成后，新增、删除或修改的记忆数量下限。')
    expect(stepGroup('新消息最少')).toHaveAccessibleDescription('回看补记尚未读取的用户消息数量下限。')
    expect(stepGroup('最短空闲时间')).toHaveAccessibleDescription('相关项目的会话全部停止后，开始运行前的最短等待时间。')
    const ranges: Array<[string, string]> = [['记忆变化最少', '默认 30 条。'], ['新消息最少', '默认 50 条。'], ['最短空闲时间', '默认 30 分钟。']]
    for (const [name, range] of ranges) {
      fireEvent.click(within(stepItem(name)).getByRole('button', { name: `关于${name}` }))
      expect(within(stepItem(name)).getByText(range)).toBeInTheDocument()
    }
    fireEvent.click(more())
    expect(within(part()).queryByRole('group', { name: '记忆变化最少' })).toBeNull()
  })

  it('整行都能点：点名称、说明一样展开收起', () => {
    setup()
    fireEvent.click(within(more()).getByText(MORE_HINT))
    expect(more()).toHaveAttribute('aria-expanded', 'true')
    fireEvent.click(within(more()).getByText('更多运行条件'))
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })

  it('切到别的页签再回来仍是展开的；重新打开设置页又收起', () => {
    const { unmount } = renderedWith({})
    fireEvent.click(more())
    fireEvent.click(group('怎么用'))
    fireEvent.click(group('怎么管'))
    expect(more()).toHaveAttribute('aria-expanded', 'true')
    unmount()
    setup()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })

  it('两项和缺省不同：收起时写「已改 2 项」、按钮描述指向它；展开后这两项名后带「已改」', () => {
    renderedWith(dreamsValue({ idleMinutes: 60, minChanges: 20 }))
    expect(within(part()).getByText('已改 2 项')).toBeInTheDocument()
    expect(more()).toHaveAccessibleDescription(`${MORE_HINT} 已改 2 项`)
    fireEvent.click(more())
    expect(within(part()).getByText('已改 2 项')).toBeInTheDocument()
    expect(within(stepItem('记忆变化最少')).getByText('已改')).toHaveClass('pm-scene-tag')
    expect(within(stepItem('最短空闲时间')).getByText('已改')).toBeInTheDocument()
    expect(within(stepItem('新消息最少')).queryByText('已改')).toBeNull()
    expect(stepGroup('记忆变化最少')).toHaveTextContent('20 条')
    expect(stepGroup('最短空闲时间')).toHaveTextContent('60 分钟')
  })

  it('草稿改一项没存时加一、改回缺省时减一；折叠区外的间隔改了不计入', () => {
    renderedWith(dreamsValue({ idleMinutes: 60 }))
    expect(within(part()).getByText('已改 1 项')).toBeInTheDocument()
    fireEvent.click(within(intervalGroup()).getByRole('button', { name: '多 1 天' }))
    expect(within(part()).getByText('已改 1 项')).toBeInTheDocument()
    fireEvent.click(more())
    fireEvent.click(stepButton('新消息最少', '多 10 条'))
    expect(within(part()).getByText('已改 2 项')).toBeInTheDocument()
    expect(within(stepItem('新消息最少')).getByText('已改')).toBeInTheDocument()
    fireEvent.click(stepButton('新消息最少', '少 10 条'))
    expect(within(part()).getByText('已改 1 项')).toBeInTheDocument()
    expect(within(stepItem('新消息最少')).queryByText('已改')).toBeNull()
    for (let i = 0; i < 6; i += 1) fireEvent.click(stepButton('最短空闲时间', '少 5 分钟'))
    expect(within(part()).queryByText(/^已改 \d+ 项$/)).toBeNull()
    expect(more()).toHaveAccessibleDescription(MORE_HINT)
  })

  it('配置里存成缺省值（用户层里 idleMinutes: 30）不算已改', () => {
    renderedWith(dreamsValue({ idleMinutes: 30 }), { brewingDreams: { idleMinutes: 30 } })
    expect(within(part()).queryByText(/^已改/)).toBeNull()
  })

  it('配置里是坏值（间隔 0、记忆变化 -5、新消息 null）：显示缺省、不算已改；改别的项保存时不写回', async () => {
    // 配置文件里写的坏值也在用户层里
    const bad = { minIntervalDays: 0, minChanges: -5, minNewMessages: null }
    const { form } = renderedWith(dreamsValue(bad), { brewingDreams: bad })
    expect(intervalGroup()).toHaveTextContent('7 天')
    expect(within(part()).queryByText(/^已改/)).toBeNull()
    fireEvent.click(more())
    expect(stepGroup('记忆变化最少')).toHaveTextContent('30 条')
    expect(stepGroup('新消息最少')).toHaveTextContent('50 条')
    fireEvent.click(stepButton('最短空闲时间', '多 5 分钟'))
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['最短空闲时间：30 分钟 → 35 分钟'])
    await clickDialogSave()
    expect(form.calls.at(-1)!.ops).toEqual([{ op: 'set', path: ['brewingDreams', 'idleMinutes'], value: 35 }])
  })

  it('三项的步进：整格上走一格、两端置灰；不在整格上落到相邻整格；范围外照实显示、一次回到最近一端', () => {
    renderedWith(dreamsValue({ minChanges: 25, minNewMessages: 1000, idleMinutes: 5 }))
    fireEvent.click(more())
    fireEvent.click(stepButton('记忆变化最少', '多 10 条'))
    expect(stepGroup('记忆变化最少')).toHaveTextContent('30 条')
    fireEvent.click(stepButton('记忆变化最少', '少 10 条'))
    fireEvent.click(stepButton('记忆变化最少', '少 10 条'))
    expect(stepGroup('记忆变化最少')).toHaveTextContent('10 条')
    expect(stepButton('记忆变化最少', '少 10 条')).toBeDisabled()
    expect(stepGroup('新消息最少')).toHaveTextContent('1,000 条')
    expect(stepButton('新消息最少', '多 10 条')).toBeDisabled()
    fireEvent.click(stepButton('新消息最少', '少 10 条'))
    expect(stepGroup('新消息最少')).toHaveTextContent('500 条')
    expect(stepButton('最短空闲时间', '少 5 分钟')).toBeDisabled()
    for (let i = 0; i < 30; i += 1) fireEvent.click(stepButton('最短空闲时间', '多 5 分钟'))
    expect(stepGroup('最短空闲时间')).toHaveTextContent('120 分钟')
    expect(stepButton('最短空闲时间', '多 5 分钟')).toBeDisabled()
  })

  it('体检在配置文件里关了：折叠行不变灰、按钮能点开；四个门槛项置灰、说明换成原因，不出「i」', () => {
    setup({ value: { governance: { enabled: false, health: { sensitivity: 'normal' }, globalPromoteTarget: 'plugin-global' } } })
    expect(more()).toHaveAccessibleDescription(MORE_HINT)
    expect(more()).toBeEnabled()
    expect(intervalItem()).toHaveClass('pm-setting--disabled')
    expect(within(intervalGroup()).getByRole('button', { name: '多 1 天' })).toBeDisabled()
    expect(intervalGroup()).toHaveAccessibleDescription('体检已在配置文件里关闭')
    expect(within(part()).queryByRole('button', { name: '关于两次运行的最短间隔' })).toBeNull()
    fireEvent.click(more())
    for (const name of ['记忆变化最少', '新消息最少', '最短空闲时间']) {
      expect(stepItem(name)).toHaveClass('pm-setting--disabled')
      expect(stepGroup(name)).toHaveAccessibleDescription('体检已在配置文件里关闭')
      for (const button of within(stepGroup(name)).getAllByRole('button')) expect(button).toBeDisabled()
    }
  })
})

describe('整理完的会话：跑完就归档、只保留最近几场、全部保留', () => {
  const keep = () => within(part()).getByRole('radiogroup', { name: '整理完的会话' })
  const option = (name: RegExp) => within(keep()).getByRole('radio', { name })
  const count = () => within(keep()).getByRole('textbox', { name: '保留几场' })
  const item = () => keep().closest('.pm-setting') as HTMLElement
  const dreams = (form: ReturnType<typeof setup>['form']) => (form.getSnapshot().value as { brewingDreams: { sessionRetention: string; keepSessions: number } }).brewingDreams

  it('默认选中「只保留最近 5 场」，说明写过程留在哪', () => {
    setup()
    expect(within(keep()).getAllByRole('radio').map(r => r.getAttribute('aria-label'))).toEqual(['跑完就归档', '只保留最近 5 场', '全部保留'])
    expect(option(/最近 5 场/)).toBeChecked()
    expect(count()).toHaveValue('5')
    expect(keep()).toHaveAccessibleDescription('整理的过程留在「记忆梦境」工作区的会话里。')
    expect(save()).toBeDisabled()
  })

  it('改数字：确认写前后两种说法，保存后只写 keepSessions', async () => {
    const { form } = setup()
    fireEvent.change(count(), { target: { value: '3' } })
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['整理完的会话：只保留最近 5 场 → 只保留最近 3 场'])
    await clickDialogSave()
    expect(form.calls.at(-1)!.ops).toEqual([{ op: 'set', path: ['brewingDreams', 'keepSessions'], value: 3 }])
  })

  it.each([['跑完就归档', 'archive'], ['全部保留', 'all']])('选「%s」：只写 sessionRetention，数字不动', async (name, value) => {
    const { form } = setup()
    fireEvent.click(option(new RegExp(name)))
    fireEvent.click(save())
    expect(confirmLines()).toEqual([`整理完的会话：只保留最近 5 场 → ${name}`])
    await clickDialogSave()
    expect(form.calls.at(-1)!.ops).toEqual([{ op: 'set', path: ['brewingDreams', 'sessionRetention'], value }])
    expect(dreams(form).keepSessions).toBe(5)
  })

  it('选着别的时直接改数字：换成「只保留最近几场」，两项一起存，确认只写一行', async () => {
    const { form } = setup({ value: { brewingDreams: { ...DEFAULT_SECTION.brewingDreams, sessionRetention: 'all' } } })
    expect(option(/全部保留/)).toBeChecked()
    fireEvent.change(count(), { target: { value: '8' } })
    expect(option(/最近 8 场/)).toBeChecked()
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['整理完的会话：全部保留 → 只保留最近 8 场'])
    await clickDialogSave()
    expect(dreams(form)).toMatchObject({ sessionRetention: 'recent', keepSessions: 8 })
  })

  it.each(['0', '', '2.5', '几场'])('填「%s」：就地写原因，不能保存；换到别的选项，数字回到已存的，又能保存', (text) => {
    setup()
    fireEvent.change(count(), { target: { value: text } })
    expect(count()).toBeInvalid()
    expect(within(keep()).getByRole('status')).toHaveTextContent('填一个大于 0 的整数。')
    expect(save()).toBeDisabled()
    fireEvent.click(option(/全部保留/))
    expect(count()).toHaveValue('5')
    expect(count()).toBeValid()
    expect(save()).toBeEnabled()
  })

  it('填过 100 就停在 100，照常能存', async () => {
    const { form } = setup()
    fireEvent.change(count(), { target: { value: '500' } })
    expect(count()).toHaveValue('100')
    expect(count()).toBeValid()
    fireEvent.click(save())
    await clickDialogSave()
    expect(dreams(form).keepSessions).toBe(100)
  })

  it('项名后的「i」写默认值和上限、哪些不归档、什么时候生效、要哪版 DeepSeek Harness', () => {
    setup()
    fireEvent.click(within(item()).getByRole('button', { name: '关于整理完的会话' }))
    for (const text of ['默认保留最近 5 场，最多可以填 100。', '你在里面发过言的会话一直保留。', '改动在下一场会话结束时生效。', '需要 DeepSeek Harness 0.4.0-rc.1 或更高版本，更早的版本没有这些会话。']) {
      expect(within(item()).getByText(text)).toBeInTheDocument()
    }
  })

  it('体检关着：选项和数字都置灰', () => {
    setup({ value: { governance: { ...DEFAULT_SECTION.governance, enabled: false } } })
    for (const control of [...within(keep()).getAllByRole('radio'), count()]) expect(control).toBeDisabled()
  })
})
