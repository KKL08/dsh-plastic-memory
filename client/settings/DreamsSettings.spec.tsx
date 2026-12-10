// 设置页「怎么管 › 记忆梦境（Brewing Dreams）」：入口、模型、改重要记忆前、重要记忆的类型、本周用量；体检关了时置灰。
import { act, fireEvent, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { GUI_VIEW_VERSION, type CheckupView, type DeletedView, type DreamsOverview, type LibraryView, type MemoryCommand, type ModelChoices, type SelectionRead } from '../../src/gui/contract.ts'
import type { ViewState } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { memory, NOW, renderInShell } from '../test-utils.tsx'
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

/** 全部记忆视图：每个类型名一条记忆（全局层）。 */
const library = (types: string[]): LibraryView => ({
  version: GUI_VIEW_VERSION, memoryRoot: '/m', directoryIssues: [],
  layers: [{ layer: { kind: 'global' }, items: types.map((type, i) => memory({ id: `m${i}`, type })) }],
})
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
const confirmLines = () => within(screen.getByRole('dialog', { name: '保存这些改动？' })).getAllByRole('listitem').map(el => el.textContent)

describe('改重要记忆前', () => {
  it('缺省选中先问你；两档和两档共通的一条逐行列全，不随选项换', () => {
    setup()
    expect(tier('先问你')).toHaveAttribute('aria-selected', 'true')
    const lines = ['先问你：梦境要改重要记忆时，先放进记忆页「待处理」里等你确认；不重要的直接改。', '梦境自主优化：重要记忆也直接改，梦境报告里排最前、标「重要」，可以撤销。', '两档都一样：梦境没把握的改动一律交给你定；上了锁的记忆只提醒，不改。']
    for (const line of lines) expect(part()).toHaveTextContent(line)
    fireEvent.click(tier('梦境自主优化'))
    for (const line of lines) expect(part()).toHaveTextContent(line)
  })

  it('改成梦境自主优化进草稿：保存确认写「改重要记忆前：先问你 → 梦境自主优化」和生效提示，保存后写 brewingDreams.tier', async () => {
    const { form } = setup()
    fireEvent.click(tier('梦境自主优化'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines()).toContain('改重要记忆前：先问你 → 梦境自主优化')
    expect(screen.getByRole('dialog', { name: '保存这些改动？' })).toHaveTextContent('「改重要记忆前」和重要记忆的类型，从下次梦境运行起生效。')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    expect((form.getSnapshot().value as { brewingDreams: { tier: string } }).brewingDreams.tier).toBe('trust')
  })

  it('配置文件里的档位认不出：哪一项都不选，说明写先按先问你处理', () => {
    setup({ value: { brewingDreams: { tier: 'yolo' } } })
    expect(tier('先问你')).toHaveAttribute('aria-selected', 'false')
    expect(tier('梦境自主优化')).toHaveAttribute('aria-selected', 'false')
    expect(part()).toHaveTextContent('配置文件里的「yolo」认不出，先按「先问你」处理。')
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
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines()).toContain('重要记忆的类型：去掉「决定」')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    expect((form.getSnapshot().user as { brewingDreams: { focusTypes: string[] } }).brewingDreams.focusTypes).toEqual(['preference', 'profile'])
  })

  it('编码场景、没存过时只改了别的梦境设置并保存：不写重要记忆的类型，保存后仍不列决定', async () => {
    const { form } = setup({ value: { template: 'coding' } })
    fireEvent.click(tier('梦境自主优化'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    expect(form.getSnapshot().user).toEqual({ brewingDreams: { tier: 'trust' } })
    expect(within(part()).queryByRole('checkbox', { name: /决定/ })).toBeNull()
  })

  it('没存过时在草稿里从编码换到办公、再去掉决定：确认框写去掉「决定」和生效提示，保存后写去掉它的列表', async () => {
    const { form } = setup({ value: { template: 'coding' } })
    pickScene('办公')
    expect(focus('决定')).toBeChecked()
    fireEvent.click(focus('决定'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines()).toContain('重要记忆的类型：去掉「决定」')
    expect(screen.getByRole('dialog', { name: '保存这些改动？' })).toHaveTextContent('「改重要记忆前」和重要记忆的类型，从下次梦境运行起生效。')
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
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
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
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
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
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
      fireEvent.click(screen.getByRole('button', { name: '保存' }))
      expect(confirmLines().some(l => l?.startsWith('重要记忆的类型：'))).toBe(false)
      await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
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
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines().find(l => l?.startsWith('重要记忆的类型：'))).toMatch(/^重要记忆的类型：加上「.+」；去掉「.+」$/)
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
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

  it('用量写最近 7 天已用多少；上限在加减器里，不在这一行重复', () => {
    setup()
    expect(capItem()).toHaveTextContent('最近 7 天已用约 12,000 token')
    expect(part()).not.toHaveTextContent('/ 200,000 token')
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

  it('入口落在「全部记忆总览」的记忆梦境视图', () => {
    const { onOpenMemoryPage } = setup()
    fireEvent.click(within(part()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' }))
    expect(onOpenMemoryPage).toHaveBeenCalledWith({ view: 'dreams', scope: { kind: 'all' } })
  })

  it('入口的说明写在那里按范围开启、别的窗口要装这一版插件；卡下没有脚注', () => {
    setup()
    expect(within(part()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' })).toHaveAccessibleDescription('在那里按范围开启，查看每次的报告。别的窗口里开着的会话，那个窗口也装了这一版插件才能被识别到。')
    expect(part().lastElementChild).toHaveClass('pm-group-card')
  })
})

describe('每周用量上限', () => {
  it('缺省 2,000,000，减号不可点；每点一次加 50 万，到 10,000,000 加号不可点；说明写按最近 7 天累计、手动运行也停、可调范围', () => {
    setup()
    expect(capGroup()).toHaveTextContent('2,000,000 token')
    expect(capLess()).toBeDisabled()
    fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('2,500,000 token')
    for (let i = 0; i < 15; i += 1) fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('10,000,000 token')
    expect(capMore()).toBeDisabled()
    expect(capItem()).toHaveTextContent('记忆梦境最近 7 天用的 token 到了上限就暂停，手动运行也一样，等用量回落到上限以下再继续。可调 200 万到 1,000 万。')
  })

  it('保存确认写「每周用量上限：2,000,000 token → 2,500,000 token」，保存后写 brewingDreams.weeklyTokenCap', async () => {
    const { form } = setup()
    fireEvent.click(capMore())
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(confirmLines()).toEqual(['每周用量上限：2,000,000 token → 2,500,000 token'])
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: '保存这些改动？' })).getByRole('button', { name: '保存' })) })
    expect((form.getSnapshot().value as { brewingDreams: { weeklyTokenCap: number } }).brewingDreams.weeklyTokenCap).toBe(2_500_000)
  })

  it('配置文件里写 0：显示不设上限，减号不可点，点加号回到 2,000,000', () => {
    setup({ value: { brewingDreams: { weeklyTokenCap: 0 } } })
    expect(capGroup()).toHaveTextContent('不设上限（配置文件里写的 0）')
    expect(capLess()).toBeDisabled()
    fireEvent.click(capMore())
    expect(capGroup()).toHaveTextContent('2,000,000 token')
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
  })
})

describe('开启和查看报告：现在的默认值', () => {
  const entry = () => within(part()).getByText('开启和查看报告', { selector: '.pm-setting-label' }).closest('.pm-setting') as HTMLElement

  it('默认开着：写「现在：默认开着」', () => {
    setup({ view: checkups({ dreams: overview({ defaultEnabled: true }) }) })
    expect(within(entry()).getByText('现在：默认开着')).toBeInTheDocument()
    expect(within(entry()).queryByText('现在：默认关着')).toBeNull()
  })

  it('默认关着：写「现在：默认关着」', () => {
    setup({ view: checkups({ dreams: overview({ defaultEnabled: false }) }) })
    expect(within(entry()).getByText('现在：默认关着')).toBeInTheDocument()
  })

  it('视图里读不到梦境总况：不显示这一行，链接和说明照常', () => {
    setup({ view: checkups({ dreams: null }) })
    expect(within(entry()).queryByText(/^现在：/)).toBeNull()
    expect(within(entry()).getByRole('button', { name: '去记忆页「记忆梦境」 ›' })).toBeInTheDocument()
  })
  it('梦境记录读不全（isComplete 假）：同记忆页按读不到处理，不显示这一行', () => {
    setup({ view: checkups({ dreams: overview({ isComplete: false, defaultEnabled: false }) }) })
    expect(within(entry()).queryByText(/^现在：/)).toBeNull()
  })
})
