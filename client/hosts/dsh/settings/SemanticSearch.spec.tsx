// 设置页「检索」卡里的「语义检索」：开关和灰底块什么时候出、保存行写缺什么、开启前的外发提醒、换地址先清 key、key 随整页保存进凭据库、测试连接、检测本机 Ollama、进度一行。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, SemanticState } from '../../../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../../../gateway.fake.ts'
import type { HostCredentialState } from '../../../gateway.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en } from '../../../locales.ts'
import { deferred, NOW, renderInShell } from '../../../test-utils.tsx'
import { PanelShell } from '../../../ui/PanelShell.tsx'
import type { ConfigFormSnapshot } from './config.ts'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'
import { clickDialogSave, confirmLines, save, saveDialog } from './test-settings.tsx'

const KEY_REF = 'PLASTIC_MEMORY_EMBEDDING_API_KEY'
const TEST_KEY = 'sk-test-only'

const state = (patch: Partial<SemanticState> = {}): SemanticState => ({
  memories: { embedded: 0, total: 1_234 }, segments: { embedded: 0, total: 56_789 }, tokens: 2_345_678, skipped: 0, isPaused: false, ...patch,
})

type Respond = NonNullable<FakeGatewayInit['respond']>

function setup(opts: { semantic?: Record<string, unknown>; search?: Record<string, unknown>; respond?: Respond; gateway?: Partial<FakeGatewayInit> } = {}) {
  const value = structuredClone(DEFAULT_SECTION) as Record<string, unknown>
  const search = { ...(value.search as Record<string, unknown>), ...opts.search }
  value.search = { ...search, semantic: { ...(search.semantic as Record<string, unknown>), ...opts.semantic } }
  const form = createFakeConfigForm({ value })
  const gateway = createFakeGateway({
    respond: opts.respond ?? (command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state() } : { ok: true, cmd: command.cmd }),
    ...opts.gateway,
  })
  const view = renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
  fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么用/ }))
  return { form, ...view }
}

const sent = (gateway: { executed: Array<{ command: MemoryCommand }> }) => gateway.executed.map(e => e.command)
/** 语义检索在「检索」卡里。 */
const section = () => screen.getByRole('heading', { name: '检索' }).closest('section')!
const labels = () => [...section().querySelectorAll('label')].map(el => el.textContent)
/** 灰底块里的几项（开着才有）。 */
const BLOCK = ['接口地址', '模型', 'API key', '向量维度', '测试连接']
/** 已保存为开着的一份配置。 */
const ON = { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' }
const input = (name: string) => within(section()).getByLabelText(name)
const type = (name: string, text: string) => { fireEvent.change(input(name), { target: { value: text } }) }
const semanticSwitch = () => within(section()).getByRole('switch', { name: '语义检索' })
const toggle = () => { fireEvent.click(semanticSwitch()) }
/** 开关下面的折叠行；关着时置灰。 */
const more = () => within(section()).getByRole('button', { name: '接口和模型' })
const isExpanded = () => more().getAttribute('aria-expanded') === 'true'
const expand = () => { if (!isExpanded()) fireEvent.click(more()) }
const stateReply = (patch: Partial<SemanticState> = {}): Respond =>
  command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state(patch) } : { ok: true, cmd: command.cmd }

describe('开关和灰底块', () => {
  it('关着时检索卡里只多一行开关和置灰的折叠行，排在最后，开关旁边没有别的按钮；打开页面不发检测、测试、进度，也不读写 key 的值', () => {
    const { gateway, form } = setup()
    expect(screen.queryByRole('heading', { name: '语义检索' })).toBeNull()
    expect(labels()).toEqual(['检索策略', '检索工具输出', '每次检索最多返回', '语义检索'])
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(semanticSwitch()).toHaveAccessibleDescription('除了按关键词，还按意思找相近的记忆和对话原文。开启后，记忆、对话原文和每次检索的查询会发给你填的接口。')
    const row = within(section()).getByText('语义检索').closest('.pm-setting') as HTMLElement
    expect(within(row).getAllByRole('switch')).toHaveLength(1)
    expect(within(row).queryByRole('button')).toBeNull()
    expect(sent(gateway).filter(c => c.cmd.startsWith('semantic-'))).toEqual([])
    expect(gateway.credentialWrites).toEqual([])
    expect(form.calls).toEqual([])
  })

  it('打开就在下面出接口地址、模型、API key、向量维度、测试连接，还没保存时没有「向量化进度」；刚打开没有红字', () => {
    setup()
    toggle()
    expect(labels().slice(-6)).toEqual(['语义检索', ...BLOCK])
    expect(within(section()).getByRole('group', { name: '语义检索' })).toContainElement(input('接口地址'))
    expect(input('接口地址')).toHaveValue('')
    expect(input('接口地址')).not.toHaveAttribute('aria-invalid')
    expect(input('模型')).toHaveValue('')
    expect(input('模型')).not.toHaveAttribute('aria-invalid')
    expect(input('新的 API key')).toHaveAttribute('type', 'password')
    expect(within(section()).getByText('未设置')).toBeInTheDocument()
    expect(within(section()).queryByText('向量化进度')).toBeNull()
    toggle()
    expect(labels().at(-1)).toBe('语义检索')
  })

  it('已保存为开着：最后一项是「向量化进度」；草稿里关掉就整块收起', async () => {
    setup({ semantic: ON })
    expand()
    expect(await within(section()).findByText(/^记忆已算/)).toBeInTheDocument()
    expect(labels().slice(-7)).toEqual(['语义检索', ...BLOCK, '向量化进度'])
    toggle()
    expect(labels().at(-1)).toBe('语义检索')
    expect(within(section()).queryByText(/^记忆已算/)).toBeNull()
  })

  it('关掉再打开，没保存的地址、模型和 key 都还在', () => {
    setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    type('新的 API key', TEST_KEY)
    toggle()
    expect(within(section()).queryByLabelText('接口地址')).toBeNull()
    toggle()
    expect(input('接口地址')).toHaveValue('https://embed.test/v1')
    expect(input('模型')).toHaveValue('emb')
    expect(input('新的 API key')).toHaveValue(TEST_KEY)
  })

  it('开着、地址空着：保存按钮置灰，旁边写还没填接口地址，也是按钮的描述；填好地址和模型就换回未保存几项', () => {
    setup()
    toggle()
    const MISSING = '语义检索还没填接口地址，填好后才能保存。'
    expect(save()).toBeDisabled()
    expect(save()).toHaveAccessibleDescription(MISSING)
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
    type('接口地址', '  ')
    expect(input('接口地址')).not.toHaveAttribute('aria-invalid')
    expect(save()).toHaveAccessibleDescription(MISSING)
    type('接口地址', 'https://embed.test/v1')
    expect(screen.queryByText(MISSING)).toBeNull()
    expect(within(section()).getByText('开启语义检索要先填模型。')).toBeInTheDocument()
    expect(save()).toBeDisabled()
    type('模型', 'emb')
    expect(save()).toBeEnabled()
    expect(save()).toHaveAccessibleDescription('3 项改动未保存（怎么用）')
  })

  it('英文界面：保存行同样写还没填接口地址', () => {
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    fireEvent.click(screen.getByRole('switch', { name: 'Semantic search' }))
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAccessibleDescription('Semantic search has no endpoint URL yet. Fill it in to save.')
  })

  it('英文界面：进度那一项叫 Vectorization progress', () => {
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON } } } })
    render(<PanelShell gateway={createFakeGateway()} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    expect(screen.getByText('Vectorization progress')).toBeInTheDocument()
  })

  it('存着开、清空地址又关掉：能存，保存行不说缺地址', () => {
    setup({ semantic: ON })
    expand()
    type('接口地址', '')
    expect(save()).toBeDisabled()
    toggle()
    expect(save()).toBeEnabled()
    expect(save()).toHaveAccessibleDescription('2 项改动未保存（怎么用）')
  })

  it('配置文件里存着开、地址空着：只改别的项时能存，保存行照常写未保存几项', () => {
    setup({ semantic: { enabled: true } })
    fireEvent.click(screen.getByRole('switch', { name: '记忆附带出处原话' }))
    expect(save()).toBeEnabled()
    expect(save()).toHaveAccessibleDescription('1 项改动未保存（怎么用）')
  })

  it('地址不合要求：框下标红；这时关掉开关，灰底块和红字还在；改对了也不收起、焦点还在框里，拨开关才收', () => {
    setup()
    toggle()
    type('接口地址', 'embed.test/v1')
    expect(within(section()).getByText(/地址要以 http:\/\/ 或 https:\/\/ 开头/)).toBeInTheDocument()
    expect(input('接口地址')).toHaveAttribute('aria-invalid', 'true')
    expect(save()).toBeDisabled()
    toggle()
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(input('接口地址')).toHaveAttribute('aria-invalid', 'true')
    expect(within(section()).getByText(/地址要以 http:\/\/ 或 https:\/\/ 开头/)).toBeInTheDocument()
    const field = input('接口地址')
    field.focus()
    type('接口地址', 'http://embed.test/v1')
    expect(within(section()).queryByText(/地址要以 http:\/\/ 或 https:\/\/ 开头/)).toBeNull()
    expect(field).toHaveFocus()
    expect(field).toHaveValue('http://embed.test/v1')
    toggle()
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'true')
    toggle()
    expect(within(section()).queryByLabelText('接口地址')).toBeNull()
  })

  it('关着时把不合要求的地址改对、保存成功后，灰底块收起', async () => {
    setup()
    toggle()
    type('接口地址', 'embed.test/v1')
    toggle()
    type('接口地址', 'http://embed.test/v1')
    fireEvent.click(save())
    await clickDialogSave()
    await waitFor(() => { expect(within(section()).queryByLabelText('接口地址')).toBeNull() })
  })
})

describe('折叠行「接口和模型」', () => {
  it('开关关着：折叠行置灰、点不开，写里面有哪几项；存过模型的写模型；拨开开关就能用', () => {
    const { unmount } = setup()
    expect(more()).toBeDisabled()
    expect(more()).toHaveClass('pm-setting--disabled')
    expect(more()).toHaveAccessibleDescription('接口地址、模型、API key、向量维度')
    fireEvent.click(more())
    expect(isExpanded()).toBe(false)
    toggle()
    expect(more()).toBeEnabled()
    expect(isExpanded()).toBe(true)
    expect(more()).toHaveAccessibleDescription('还没填模型')
    toggle()
    expect(more()).toBeDisabled()
    expect(isExpanded()).toBe(false)
    unmount()
    setup({ semantic: { ...ON, enabled: false } })
    expect(more()).toBeDisabled()
    expect(more()).toHaveAccessibleDescription('emb')
  })

  const failedAt = new Date(2026, 9, 17, 9, 5).getTime()
  const progress = { memories: { embedded: 1_000, total: 1_234 }, segments: { embedded: 20, total: 56_789 } }

  it('已存着开时默认收起，说明写模型和进度；点开后说明只写模型，再点收起；不写「已改」', async () => {
    setup({ semantic: ON, respond: stateReply(progress) })
    expect(isExpanded()).toBe(false)
    await waitFor(() => { expect(more()).toHaveAccessibleDescription('emb · 记忆已算 1,000 / 1,234 条，原话已算 20 / 56,789 段') })
    expect(within(section()).queryByRole('textbox', { name: '接口地址' })).toBeNull()
    fireEvent.click(more())
    expect(more()).toHaveAccessibleDescription('emb')
    expect(within(section()).getByRole('textbox', { name: '接口地址' })).toBeInTheDocument()
    type('模型', 'emb-2')
    expect(more()).toHaveAccessibleDescription('emb-2')
    expect(more()).not.toHaveTextContent('已改')
    fireEvent.click(more())
    expect(isExpanded()).toBe(false)
  })

  it('原话不收录时说明不写原话', async () => {
    setup({ semantic: ON, respond: stateReply({ ...progress, segments: null }) })
    await waitFor(() => { expect(more()).toHaveAccessibleDescription('emb · 记忆已算 1,000 / 1,234 条') })
  })

  it('进度还没读到、读不到时只写模型名', async () => {
    const reading = deferred<MemoryCommandResult>()
    setup({ semantic: ON, respond: command => command.cmd === 'semantic-state' ? reading.promise : { ok: true, cmd: command.cmd } })
    expect(more()).toHaveAccessibleDescription('emb')
    await act(async () => { reading.resolve({ ok: false, cmd: 'semantic-state', code: 'failed' }) })
    expect(more()).toHaveAccessibleDescription('emb')
  })

  it('模型没填：写还没填模型', () => {
    setup({ semantic: { ...ON, model: '' } })
    expect(more()).toHaveAccessibleDescription('还没填模型')
  })

  it('有上次失败：说明只写模型名，下面一行红字写原因；点开后红字收起，块里的进度写原因和时间', async () => {
    setup({ semantic: ON, respond: stateReply({ ...progress, failure: { kind: 'auth', code: 401, at: failedAt } }) })
    expect(await within(more()).findByText('上次请求失败：接口拒绝了 key（401）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。')).toHaveClass('pm-input-invalid')
    expect(more()).toHaveAccessibleDescription('emb 上次请求失败：接口拒绝了 key（401）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。')
    fireEvent.click(more())
    expect(more()).toHaveAccessibleDescription('emb')
    expect(within(section()).getByText('上次请求失败（10 月 17 日 09:05）：接口拒绝了 key（401）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。')).toBeVisible()
  })

  it('还没保存为开着时，关掉前读到的进度和失败不写进说明', async () => {
    const { form } = setup({ semantic: ON, respond: stateReply({ ...progress, failure: { kind: 'auth', code: 401, at: failedAt } }) })
    await within(more()).findByText(/^上次请求失败/)
    act(() => { form.externalChange([{ op: 'set', path: ['search', 'semantic', 'enabled'], value: false }]) })
    toggle()
    fireEvent.click(more())
    expect(isExpanded()).toBe(false)
    expect(more()).toHaveAccessibleDescription('emb')
  })

  it('英文界面：名称、说明和红字', async () => {
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON } } } })
    let failure: SemanticState['failure']
    const gateway = createFakeGateway({ respond: command => stateReply({ ...progress, ...(failure === undefined ? {} : { failure }) })(command) })
    const page = <PanelShell gateway={gateway} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>
    const { unmount } = render(page)
    const row = () => screen.getByRole('button', { name: 'Endpoint and model', hidden: true })
    await waitFor(() => { expect(row()).toHaveAccessibleDescription('emb · memories 1,000 / 1,234, past-conversation passages 20 / 56,789') })
    unmount()
    failure = { kind: 'timeout', at: failedAt }
    render(page)
    await waitFor(() => { expect(row()).toHaveAccessibleDescription('emb Last request failed: the endpoint timed out. It retries automatically.') })
  })

  it('刚打开开关就展开；打开前存着地址和模型的也一样', () => {
    setup({ semantic: { ...ON, enabled: false } })
    toggle()
    expect(isExpanded()).toBe(true)
  })

  it.each([
    { name: '地址没填', semantic: { ...ON, baseUrl: '' } },
    { name: '模型没填', semantic: { ...ON, model: '' } },
    { name: '地址不合要求', semantic: { ...ON, baseUrl: 'embed.test/v1' } },
  ])('已存着开、$name：打开设置页就是展开的', ({ semantic }) => {
    setup({ semantic })
    expect(isExpanded()).toBe(true)
  })

  it.each([
    { name: '没存进去', act: () => { type('新的 API key', TEST_KEY) }, text: 'key 没存进去，再试一次。' },
    { name: '没清掉', act: () => { fireEvent.click(within(section()).getByRole('button', { name: '清除' })) }, text: 'key 没清掉，再试一次。' },
  ])('保存时 key $name：收着的折叠行自动展开，写着原因', async ({ act: change, text }) => {
    setup({ semantic: ON, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } }, credentialOk: false } })
    expand()
    change()
    fireEvent.click(more())
    expect(isExpanded()).toBe(false)
    fireEvent.click(save())
    await clickDialogSave()
    expect(isExpanded()).toBe(true)
    expect(within(section()).getByText(text)).toBeVisible()
  })

  it('刚打开开关、又收起来，保存时换地址清不掉旧 key：照样展开', async () => {
    setup({ semantic: { ...ON, enabled: false }, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } }, credentialOk: false } })
    toggle()
    type('接口地址', 'https://new.test/v1')
    fireEvent.click(more())
    await act(async () => { fireEvent.click(save()) })
    await waitFor(() => { expect(within(saveDialog()).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled') })
    await clickDialogSave()
    expect(isExpanded()).toBe(true)
  })

  it('展开后不自动收起：填好、保存成功、关掉再打开都还展开着；重新打开设置页才收起', async () => {
    const { form, unmount } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    await waitFor(() => { expect(within(saveDialog()).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled') })
    await clickDialogSave()
    expect(form.calls).toHaveLength(1)
    expect(isExpanded()).toBe(true)
    toggle()
    expect(more()).toBeDisabled()
    expect(isExpanded()).toBe(false)
    toggle()
    expect(isExpanded()).toBe(true)
    unmount()
    renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />)
    fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么用/ }))
    expect(isExpanded()).toBe(false)
  })

  it('开关关着、地址不合要求：折叠行照旧显示并展开', () => {
    setup({ semantic: ON })
    expand()
    type('接口地址', 'embed.test/v1')
    fireEvent.click(more())
    toggle()
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(more()).toBeEnabled()
    expect(isExpanded()).toBe(true)
    expect(input('接口地址')).toHaveAttribute('aria-invalid', 'true')
  })
})

describe('关着时有 key 的失败提示', () => {
  const stored = { [KEY_REF]: { configured: true, writable: true } }
  const confirmSave = async () => {
    fireEvent.click(save())
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
  }

  it('key 没清掉：关着也显示灰底块；在 key 框里打字不收起，拨开关才按开关收放', async () => {
    setup({ gateway: { credentials: stored, credentialOk: false } })
    toggle()
    fireEvent.click(within(section()).getByRole('button', { name: '清除' }))
    toggle()
    expect(within(section()).queryByLabelText('新的 API key')).toBeNull()
    await confirmSave()
    expect(within(section()).getByText('key 没清掉，再试一次。')).toBeInTheDocument()
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'false')
    const field = input('新的 API key')
    field.focus()
    type('新的 API key', 's')
    expect(within(section()).queryByText('key 没清掉，再试一次。')).toBeNull()
    expect(field).toHaveFocus()
    expect(field).toHaveValue('s')
    toggle()
    expect(input('新的 API key')).toHaveValue('s')
    toggle()
    expect(within(section()).queryByLabelText('新的 API key')).toBeNull()
  })

  it('key 没存进去：关着也显示灰底块；再存一次成功后收起', async () => {
    const gateway = createFakeGateway({ respond: command => ({ ok: true, cmd: command.cmd }) })
    const useCredential = gateway.useCredential.bind(gateway)
    let isRefused = true
    gateway.useCredential = (ref) => {
      const credential = useCredential(ref)
      return { ...credential, set: async (value: string) => isRefused ? false : credential.set(value) }
    }
    renderInShell(<SettingsPage form={createFakeConfigForm()} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么用/ }))
    toggle()
    type('新的 API key', TEST_KEY)
    toggle()
    await confirmSave()
    expect(within(section()).getByText('key 没存进去，再试一次。')).toBeInTheDocument()
    expect(input('新的 API key')).toHaveValue(TEST_KEY)
    isRefused = false
    await confirmSave()
    expect(gateway.credentialWrites).toEqual([{ op: 'set', ref: KEY_REF, value: TEST_KEY }])
    expect(within(section()).queryByLabelText('新的 API key')).toBeNull()
  })

  it('换了地址又关掉、旧 key 没清掉：关着也写明这次没有保存', async () => {
    const { form } = setup({ semantic: ON, gateway: { credentials: stored, credentialOk: false } })
    expand()
    type('接口地址', 'https://new.test/v1')
    toggle()
    expect(within(section()).queryByLabelText('接口地址')).toBeNull()
    await act(async () => { fireEvent.click(save()) })
    await clickDialogSave()
    expect(within(section()).getByText('读不到或改不了凭据库，已存的 key 没清掉，这次的改动没有保存。')).toBeInTheDocument()
    expect(input('接口地址')).toHaveValue('https://new.test/v1')
    expect(form.calls).toEqual([])
  })
})

describe('开启前的确认', () => {
  it('写明发什么、发给谁、条数段数和估算 token；估算回来前保存按钮不可用', async () => {
    const estimate = deferred<MemoryCommandResult>()
    const { form, gateway } = setup({ respond: command => command.cmd === 'semantic-state' ? estimate.promise : { ok: true, cmd: command.cmd } })
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    const box = saveDialog()
    expect(within(box).getByText('开启后，记忆和历史对话的正文、以后的新消息、每次检索的查询，都会发给 embed.test。')).toBeInTheDocument()
    expect(within(box).getByText('正在估算条数和 token…')).toBeInTheDocument()
    expect(within(box).getByText('关闭或换接口会删掉已算好的向量。')).toBeInTheDocument()
    const confirm = within(box).getByRole('button', { name: '保存' })
    expect(confirm).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(confirm)
    expect(form.calls).toEqual([])
    await act(async () => { estimate.resolve({ ok: true, cmd: 'semantic-state', semanticState: state() }) })
    expect(within(box).getByText('现有记忆 1,234 条、对话原文 56,789 段，约 2,345,678 token。')).toBeInTheDocument()
    expect(confirm).not.toHaveAttribute('aria-disabled')
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-state', estimateDialogue: true })
  })

  it.each([true, false])('同时改原话收录，确认框按保存后的收录状态 %s 估算', async memoryQuotes => {
    const { gateway } = setup({
      search: { source: 'memory', memoryQuotes: !memoryQuotes },
      respond: command => command.cmd === 'semantic-state'
        ? { ok: true, cmd: command.cmd, semanticState: command.estimateDialogue ? state() : state({ segments: null, tokens: 900 }) }
        : { ok: true, cmd: command.cmd },
    })
    fireEvent.click(screen.getByRole('switch', { name: '记忆附带出处原话' }))
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-state', estimateDialogue: memoryQuotes })
    expect(await within(saveDialog()).findByText(memoryQuotes ? /对话原文 56,789 段，约 2,345,678 token/ : /约 900 token。.*不发对话原文/)).toBeInTheDocument()
  })

  it('取消就不开启：配置不写', async () => {
    const { form } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    fireEvent.click(within(saveDialog()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(form.calls).toEqual([])
  })

  it('确认后一次写开关、地址、模型，之后取一次进度', async () => {
    const { form, gateway } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    expect(confirmLines()).toContain('语义检索：关 → 开')
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(form.calls[0]!.ops).toEqual([
      { op: 'set', path: ['search', 'semantic', 'enabled'], value: true },
      { op: 'set', path: ['search', 'semantic', 'baseUrl'], value: 'https://embed.test/v1' },
      { op: 'set', path: ['search', 'semantic', 'model'], value: 'emb' },
    ])
    await waitFor(() => { expect(sent(gateway).filter(c => c.cmd === 'semantic-state')).toHaveLength(2) })
    expect(within(section()).getByText('向量化进度')).toBeInTheDocument()
  })

  it('回环地址写成「本机的这个服务」', async () => {
    setup()
    toggle()
    type('接口地址', 'http://127.0.0.1:11434')
    type('模型', 'bge-m3:latest')
    fireEvent.click(save())
    expect(within(saveDialog()).getByText('开启后，记忆和历史对话的正文、以后的新消息、每次检索的查询，都会发给本机的这个服务（127.0.0.1:11434）。')).toBeInTheDocument()
  })

  it('原文收录关着：只报记忆条数，写明不发原文', async () => {
    setup({ respond: command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state({ segments: null, tokens: 900 }) } : { ok: true, cmd: command.cmd } })
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(save())
    expect(await within(saveDialog()).findByText('现有记忆 1,234 条，约 900 token。现在检索策略是「只查记忆」、没开「记忆附带出处原话」，不发对话原文；以后打开其中一项，对话原文也会发，不再确认。')).toBeInTheDocument()
  })

  it('开着时只换模型：外发对象没变，不再过外发提醒，写明旧向量要删掉重算', () => {
    setup({ semantic: { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' } })
    expand()
    type('模型', 'emb-2')
    fireEvent.click(save())
    expect(within(saveDialog()).queryByText(/都会发给/)).toBeNull()
    expect(within(saveDialog()).getByText('换了模型，已算好的向量会删掉，按新模型重算。')).toBeInTheDocument()
  })
})

describe('改维度前的确认', () => {
  const SCALE = '要重新发给接口的有记忆 1,234 条、对话原文 56,789 段，约 2,345,678 token，接口可能再收一次费。'
  const notes = () => [...saveDialog().querySelectorAll('.pm-semantic-notice p, .pm-settings-effects p')].map(el => el.textContent)
  const estimated = () => waitFor(() => { expect(within(saveDialog()).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled') })
  const LOST = '维度变了，已算好的向量会删掉，按新维度重算。'
  const MEANWHILE = '重算期间，还没算好的内容只按关键词找。'

  it('只改维度：写三句，不过外发提醒；估算回来前不能存', async () => {
    const estimate = deferred<MemoryCommandResult>()
    const { form, gateway } = setup({
      semantic: ON,
      respond: command => command.cmd === 'semantic-state' && command.estimateDialogue !== undefined ? estimate.promise : stateReply()(command),
    })
    expand()
    type('向量维度', '256')
    fireEvent.click(save())
    expect(notes()).toEqual([LOST, '正在估算条数和 token…', MEANWHILE])
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    expect(confirm).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(confirm)
    expect(form.calls).toEqual([])
    await act(async () => { estimate.resolve({ ok: true, cmd: 'semantic-state', semanticState: state() }) })
    expect(notes()).toEqual([LOST, SCALE, MEANWHILE])
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-state', estimateDialogue: true })
    await clickDialogSave()
    expect(form.calls).toHaveLength(1)
  })

  it('估算不出来：照写没估算出，能存', async () => {
    const { form } = setup({
      semantic: ON,
      respond: command => command.cmd === 'semantic-state' && command.estimateDialogue !== undefined ? { ok: false, cmd: command.cmd, code: 'failed' } : stateReply()(command),
    })
    expand()
    type('向量维度', '256')
    fireEvent.click(save())
    await estimated()
    expect(notes()).toEqual([LOST, '这次没估算出条数和 token。', MEANWHILE])
    await clickDialogSave()
    expect(form.calls).toHaveLength(1)
  })

  it('连模型一起改：同样三句，不再另写换了模型', async () => {
    setup({ semantic: ON })
    expand()
    type('模型', 'emb-2')
    type('向量维度', '256')
    fireEvent.click(save())
    await estimated()
    expect(notes()).toEqual([LOST, SCALE, MEANWHILE])
  })

  it.each([
    { name: '原话不收录', baseUrl: ON.baseUrl, segments: null, text: '要重新发给接口的有记忆 1,234 条，约 900 token，接口可能再收一次费。' },
    { name: '本机地址', baseUrl: 'http://127.0.0.1:11434', segments: { embedded: 0, total: 56_789 }, text: '要重新发给本机服务的有记忆 1,234 条、对话原文 56,789 段，约 900 token。' },
    { name: '本机地址、原话不收录', baseUrl: 'http://localhost:11434', segments: null, text: '要重新发给本机服务的有记忆 1,234 条，约 900 token。' },
  ])('$name时写：$text', async ({ baseUrl, segments, text }) => {
    setup({ semantic: { ...ON, baseUrl }, respond: stateReply({ segments, tokens: 900 }) })
    expand()
    type('向量维度', '256')
    fireEvent.click(save())
    await estimated()
    expect(notes()).toEqual([LOST, text, MEANWHILE])
  })

  it.each([
    { name: '刚开启', semantic: { ...ON, enabled: false }, change: () => { toggle() } },
    { name: '换地址', semantic: ON, change: () => { type('接口地址', 'https://new.test/v1') } },
  ])('$name时连维度一起改：只有外发提醒，不加这三句', async ({ semantic, change }) => {
    setup({ semantic })
    change()
    if (!isExpanded()) expand()
    type('向量维度', '256')
    await act(async () => { fireEvent.click(save()) })
    await estimated()
    expect(notes()[0]).toMatch(/都会发给/)
    expect(notes()).not.toContain(LOST)
    expect(notes()).not.toContain(MEANWHILE)
    expect(confirmLines()).toContain('语义检索的向量维度：模型自己的维度 → 256')
  })

  it('连维度一起关掉：只写关闭会删掉向量，不用估算', () => {
    setup({ semantic: ON })
    expand()
    type('向量维度', '256')
    toggle()
    fireEvent.click(save())
    expect(notes()).toEqual(['关闭后会删掉已算好的向量，再开要全部重新算一遍。'])
    expect(within(saveDialog()).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled')
  })

  it.each([
    { baseUrl: ON.baseUrl, segments: { embedded: 0, total: 20 }, scale: '1,234 memories and 20 conversation passages are sent to the endpoint again, about 900 tokens. The endpoint may charge for them again.' },
    { baseUrl: ON.baseUrl, segments: null, scale: '1,234 memories are sent to the endpoint again, about 900 tokens. The endpoint may charge for them again.' },
    { baseUrl: 'http://127.0.0.1:11434', segments: { embedded: 0, total: 20 }, scale: '1,234 memories and 20 conversation passages are sent to the service on this computer again, about 900 tokens.' },
    { baseUrl: 'http://127.0.0.1:11434', segments: null, scale: '1,234 memories are sent to the service on this computer again, about 900 tokens.' },
  ])('英文界面：$scale', async ({ baseUrl, segments, scale }) => {
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON, baseUrl } } } })
    render(<PanelShell gateway={createFakeGateway({ respond: stateReply({ segments, tokens: 900 }) })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    fireEvent.click(screen.getByRole('button', { name: 'Endpoint and model' }))
    fireEvent.change(screen.getByLabelText('Vector dimensions'), { target: { value: '256' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await within(screen.getByRole('dialog')).findByText(scale)
    expect([...screen.getByRole('dialog').querySelectorAll('.pm-semantic-notice p')].map(el => el.textContent)).toEqual([
      'The dimensions changed: the vectors already computed are deleted and recomputed.', scale,
      'Until that finishes, anything not yet recomputed is found by keywords only.',
    ])
  })
})

describe('开着时改接口地址', () => {
  const saved = { enabled: true, baseUrl: 'https://old.test/v1', model: 'emb' }

  it.each([
    { before: '未设置', action: '存了', configured: true, result: '先清 key 再写地址' },
    { before: '已设置', action: '清了', configured: false, result: '直接写地址' },
  ])('另一个窗口$action key，换地址保存时等重读后再确认，$result', async ({ before, configured }) => {
    const reading = deferred<HostCredentialState>()
    const removing = deferred<void>()
    const { form, gateway } = setup({
      semantic: saved,
      gateway: {
        credentials: { [KEY_REF]: { configured: !configured, writable: true } },
        onCredentialWrite: () => removing.promise,
      },
    })
    expand()
    gateway.setNextCredentialRead(reading.promise)
    type('接口地址', 'https://new.test/v1')
    expect(within(section()).getByText(before)).toBeInTheDocument()
    const reads = gateway.credentialReads.length
    fireEvent.click(save())
    expect(gateway.credentialReads.slice(reads)).toEqual([KEY_REF])
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { reading.resolve({ configured, writable: true }) })
    const box = within(saveDialog())
    const notice = '接口地址改了，已存的 key 会先清除。'
    if (configured) expect(box.getByText(notice)).toBeInTheDocument()
    else expect(box.queryByText(notice)).toBeNull()
    expect(gateway.credentialWrites).toEqual([])
    expect(form.calls).toEqual([])
    await act(async () => { fireEvent.click(box.getByRole('button', { name: '保存' })) })
    if (configured) expect(form.calls).toEqual([])
    await act(async () => { removing.resolve() })
    expect(gateway.credentialWrites).toEqual(configured ? [{ op: 'unset', ref: KEY_REF }] : [])
    expect(form.calls.map(call => call.ops)).toEqual([[{ op: 'set', path: ['search', 'semantic', 'baseUrl'], value: 'https://new.test/v1' }]])
    expect(gateway.credentialReads.slice(reads)).toEqual([KEY_REF])
  })

  it('重新过一次外发确认；已存的 key 删完了才写新地址', async () => {
    // 删 key 那一步挂起：没删完之前配置一笔都不能写
    const removing = deferred<void>()
    const order: string[] = []
    let form: ReturnType<typeof setup>['form'] | undefined
    const view = setup({
      semantic: saved,
      gateway: {
        credentials: { [KEY_REF]: { configured: true, writable: true, source: 'file' } },
        onCredentialWrite: async (write) => { await removing.promise; order.push(`${write.op}:${form?.calls.length}`) },
      },
    })
    expand()
    form = view.form
    type('接口地址', 'https://new.test/v1')
    expect(within(section()).getByText('接口地址改了：保存时会先清除已存的 key。新地址要用 key 的话填在这里，和地址一起保存。')).toBeInTheDocument()
    expect(input('新的 API key')).not.toBeDisabled()
    await act(async () => { fireEvent.click(save()) })
    const box = saveDialog()
    expect(within(box).getByText(/都会发给 new\.test。/)).toBeInTheDocument()
    expect(within(box).getByText('接口地址改了，已存的 key 会先清除。')).toBeInTheDocument()
    expect(within(box).getByText(`如果还设置了环境变量 ${KEY_REF}，清除后会把环境变量里的 key 发给新地址。`)).toBeInTheDocument()
    const confirm = within(box).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    expect(form.calls).toEqual([])
    await act(async () => { removing.resolve() })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    // 删完 key 的那一刻配置还没写
    expect(order).toEqual(['unset:0'])
    expect(view.gateway.credentialWrites).toEqual([{ op: 'unset', ref: KEY_REF }])
    expect(within(section()).getByText('未设置')).toBeInTheDocument()
  })

  it('旧 key 没清掉：配置不写，就地说这次没存', async () => {
    const { form } = setup({ semantic: saved, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } }, credentialOk: false } })
    expand()
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(save()) })
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    expect(await within(section()).findByText('读不到或改不了凭据库，已存的 key 没清掉，这次的改动没有保存。')).toBeInTheDocument()
    expect(form.calls).toEqual([])
  })

  it('读不到 key 的状态：也先删，删不掉就不写新地址', async () => {
    const { form, gateway } = setup({ semantic: saved, gateway: { credentials: null } })
    expand()
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(save()) })
    expect(within(saveDialog()).getByText('接口地址改了，已存的 key 会先清除。')).toBeInTheDocument()
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    expect(await within(section()).findByText('读不到或改不了凭据库，已存的 key 没清掉，这次的改动没有保存。')).toBeInTheDocument()
    expect(gateway.credentialWrites).toEqual([{ op: 'unset', ref: KEY_REF }])
    expect(form.calls).toEqual([])
  })

  it('key 来自环境变量：清不掉，确认框写明换地址后也会发给新地址', async () => {
    const { form, gateway } = setup({ semantic: saved, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true, source: 'env' } } } })
    expand()
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(save()) })
    expect(within(saveDialog()).getByText(`key 来自环境变量 ${KEY_REF}，换地址后也会发给新地址；不想这样，先改环境变量。`)).toBeInTheDocument()
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(gateway.credentialWrites).toEqual([])
  })

  it('没存过 key：不删，直接写新地址', async () => {
    const { form, gateway } = setup({ semantic: saved })
    expand()
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(save()) })
    expect(within(saveDialog()).queryByText(/已存的 key 会先清除/)).toBeNull()
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(gateway.credentialWrites).toEqual([])
  })

  it('关掉时确认框写明会删掉已算好的向量', () => {
    setup({ semantic: saved })
    toggle()
    fireEvent.click(save())
    expect(within(saveDialog()).getByText('关闭后会删掉已算好的向量，再开要全部重新算一遍。')).toBeInTheDocument()
    expect(within(saveDialog()).queryByText(/都会发给/)).toBeNull()
  })
})

describe('key 随整页保存写进凭据库', () => {
  const confirmSave = async () => {
    fireEvent.click(save())
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
  }

  it('填了 key：保存前不写凭据库；确认框列出来，保存后写进去，界面只显示已设置；配置、命令、页面上都没有 key 的值', async () => {
    const { form, gateway, container } = setup({ semantic: ON })
    expand()
    const field = input('新的 API key')
    fireEvent.change(field, { target: { value: TEST_KEY } })
    expect(gateway.credentialWrites).toEqual([])
    fireEvent.click(save())
    expect(within(saveDialog()).getByText('语义检索的 API key：写入新填的 key')).toBeInTheDocument()
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(gateway.credentialWrites).toEqual([{ op: 'set', ref: KEY_REF, value: TEST_KEY }]) })
    expect(within(section()).getByText('已设置')).toBeInTheDocument()
    expect(field).toHaveValue('')
    expect(JSON.stringify(form.calls)).not.toContain(TEST_KEY)
    expect(JSON.stringify(gateway.executed)).not.toContain(TEST_KEY)
    expect(container.innerHTML).not.toContain(TEST_KEY)
  })

  it('首次配置：填了地址 A 和 key、又改成地址 B，保存前什么都不写；保存时先写地址 B 再写 key', async () => {
    const order: string[] = []
    let form: ReturnType<typeof setup>['form'] | undefined
    const view = setup({ gateway: { onCredentialWrite: async (write) => { order.push(`${write.op}:${form?.calls.length}`) } } })
    form = view.form
    toggle()
    type('接口地址', 'https://a.test/v1')
    type('模型', 'emb')
    fireEvent.change(input('新的 API key'), { target: { value: TEST_KEY } })
    type('接口地址', 'https://b.test/v1')
    expect(view.gateway.credentialWrites).toEqual([])
    expect(form.calls).toEqual([])
    await confirmSave()
    await waitFor(() => { expect(order).toEqual(['set:1']) })
    expect(JSON.stringify(form.calls)).toContain('https://b.test/v1')
  })

  it('已设置时点清除：保存前不清，可以撤回；保存时才清', async () => {
    const { gateway } = setup({ semantic: ON, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } } } })
    expand()
    fireEvent.click(within(section()).getByRole('button', { name: '清除' }))
    expect(gateway.credentialWrites).toEqual([])
    expect(within(section()).getByText('保存时会清除已存的 key。')).toBeInTheDocument()
    fireEvent.click(within(section()).getByRole('button', { name: '不清除' }))
    expect(within(section()).queryByText('保存时会清除已存的 key。')).toBeNull()
    expect(save()).toBeDisabled()
    fireEvent.click(within(section()).getByRole('button', { name: '清除' }))
    fireEvent.click(save())
    expect(within(saveDialog()).getByText('语义检索的 API key：清除已存的 key')).toBeInTheDocument()
    const confirm = within(saveDialog()).getByRole('button', { name: '保存' })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(gateway.credentialWrites).toEqual([{ op: 'unset', ref: KEY_REF }]) })
    expect(within(section()).getByText('未设置')).toBeInTheDocument()
  })

  it('写入被拒：就地说没存进去，填的 key 留着可以再存', async () => {
    setup({ semantic: ON, gateway: { credentialOk: false } })
    expand()
    fireEvent.change(input('新的 API key'), { target: { value: TEST_KEY } })
    await confirmSave()
    expect(await within(section()).findByText('key 没存进去，再试一次。')).toBeInTheDocument()
    expect(input('新的 API key')).toHaveValue(TEST_KEY)
    expect(save()).not.toBeDisabled()
  })

  it('key 来自环境变量（宿主照样报可写）：写明从哪读到、换地址也会跟着发，不给清除，可以在这里存一个优先用的', () => {
    setup({ semantic: ON, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true, source: 'env' } } } })
    expand()
    expect(within(section()).getByText(`已从环境变量 ${KEY_REF} 读到，换接口地址后也会发给新地址。在这里存的 key 优先用。`)).toBeInTheDocument()
    expect(input('新的 API key')).not.toBeDisabled()
    expect(within(section()).queryByRole('button', { name: '清除' })).toBeNull()
  })

  it('凭据通道读不到：写明读不到状态，不能填', () => {
    setup({ semantic: ON, gateway: { credentials: null } })
    expand()
    expect(within(section()).getByText('读不到 key 的状态。')).toBeInTheDocument()
    expect(input('新的 API key')).toBeDisabled()
  })
})

describe('测试连接', () => {
  const testWith = (semanticTest: Extract<MemoryCommandResult, { ok: true }>['semanticTest']): Respond =>
    command => command.cmd === 'semantic-test' ? { ok: true, cmd: command.cmd, semanticTest } : { ok: true, cmd: command.cmd }
  const run = async () => {
    type('接口地址', ' https://embed.test/v1 ')
    type('模型', 'emb')
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '测试' })) })
  }

  it('地址或模型没填时不可用', () => {
    setup()
    toggle()
    expect(within(section()).getByRole('button', { name: '测试' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('key 框填了：测试带上框里的 key，不写凭据库', async () => {
    const { gateway } = setup({ respond: testWith({ status: 'ok', dimensions: 1024 }) })
    toggle()
    fireEvent.change(input('新的 API key'), { target: { value: TEST_KEY } })
    await run()
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb', apiKey: TEST_KEY })
    expect(gateway.credentialWrites).toEqual([])
  })

  it('插件通道不通、框里的 key 发不出去：说明要保存后再测', async () => {
    setup({ respond: command => command.cmd === 'semantic-test' ? { ok: false, cmd: command.cmd, code: 'failed', detail: 'client/own-channel-only: memory channel is not available' } : { ok: true, cmd: command.cmd } })
    toggle()
    fireEvent.change(input('新的 API key'), { target: { value: TEST_KEY } })
    await run()
    expect(within(section()).getByText('连不上插件自己的通道，还没保存的 key 不能拿来测试。保存后再测。')).toBeInTheDocument()
  })

  it('按草稿里的地址和模型测，成功报维度', async () => {
    const { gateway } = setup({ respond: testWith({ status: 'ok', dimensions: 1024 }) })
    toggle()
    await run()
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb' })
    expect(within(section()).getByText('连上了，向量维度 1,024。')).toBeInTheDocument()
  })

  it('框里填了维度就带上，空着不带', async () => {
    const { gateway } = setup({ respond: testWith({ status: 'ok', dimensions: 256 }) })
    toggle()
    type('向量维度', ' 256 ')
    await run()
    expect(sent(gateway).filter(c => c.cmd === 'semantic-test')).toEqual([{ cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb', dimensions: 256 }])
  })

  it('老用户没动维度：带上框里显示的 512', async () => {
    const { gateway } = setup({
      semantic: ON,
      respond: command => command.cmd === 'semantic-test'
        ? { ok: true, cmd: command.cmd, semanticTest: { status: 'ok', dimensions: 512 } }
        : stateReply({ vector: { dimensions: 512, isRequested: true } })(command),
    })
    expand()
    await waitFor(() => { expect(input('向量维度')).toHaveValue('512') })
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '测试' })) })
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-test', baseUrl: ON.baseUrl, model: ON.model, dimensions: 512 })
    expect(within(section()).getByText('连上了，向量维度 512。')).toBeInTheDocument()
  })

  it.each([
    { name: '没填，被拒的状态码也不看', asked: '', reply: { dimensions: 3072 }, text: '连上了，向量维度 3,072。' },
    { name: '给的就是要的', asked: '256', reply: { dimensions: 256 }, text: '连上了，向量维度 256。' },
    { name: '带参数被拒，但模型自己正好是这个维度', asked: '1024', reply: { dimensions: 1024, rejectedCode: 400 }, text: '连上了，向量维度 1,024。' },
    { name: '接口不接受', asked: '8192', reply: { dimensions: 3072, rejectedCode: 400 }, text: '接口不接受 8,192 维（400）。这个模型自己是 3,072 维，换一个数，或者留空。' },
    { name: '接口没按要求给', asked: '256', reply: { dimensions: 1024 }, text: '连上了，但接口没按 256 维给，给的是 1,024 维。留空，或者换一个能改维度的模型。' },
  ])('连上了、$name：写「$text」', async ({ asked, reply, text }) => {
    setup({ respond: testWith({ status: 'ok', ...reply }) })
    toggle()
    type('向量维度', asked)
    await run()
    expect(within(section()).getByText(text)).toBeInTheDocument()
    expect(within(section()).getAllByText(/维度 \d|维（|维给/)).toHaveLength(1)
    // 后两种也不挡保存
    expect(save()).toBeEnabled()
  })

  it('没按要求给时，地址和已保存的不同、没带已存的 key 照样写明', async () => {
    setup({ semantic: { baseUrl: 'https://old.test/v1' }, respond: testWith({ status: 'ok', dimensions: 1024 }), gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } } } })
    toggle()
    type('向量维度', '256')
    await run()
    expect(within(section()).getByText(/^连上了，但接口没按 256 维给/)).toHaveClass('pm-input-invalid')
    expect(within(section()).getByText('地址和已保存的不同，这次测试不带已存的 key。')).toBeInTheDocument()
  })

  it.each([
    [{ kind: 'unreachable' }, '没连上：连不上这个地址。'],
    [{ kind: 'timeout' }, '没连上：接口超时没有回应。'],
    [{ kind: 'auth', code: 401 }, '没连上：接口拒绝了 key（401）。'],
    [{ kind: 'model', code: 400 }, '没连上：接口上没有这个模型（400）。'],
    [{ kind: 'model', code: 404 }, '没连上：接口上没有这个模型（404）。'],
    [{ kind: 'http', code: 503 }, '没连上：接口返回错误（503）。'],
    [{ kind: 'invalid-response' }, '没连上：接口回的不是向量。'],
  ] as const)('失败时按原因提示：%o', async (failure, text) => {
    setup({ respond: testWith({ status: 'failed', failure }) })
    toggle()
    await run()
    expect(within(section()).getByText(text)).toBeInTheDocument()
  })

  it('改了地址或模型，上次的结果清掉', async () => {
    setup({ respond: testWith({ status: 'ok', dimensions: 8 }) })
    toggle()
    await run()
    type('模型', 'emb-2')
    expect(within(section()).queryByText(/连上了/)).toBeNull()
  })

  it('改了维度，上次的结果清掉', async () => {
    setup({ respond: testWith({ status: 'ok', dimensions: 8 }) })
    toggle()
    await run()
    expect(within(section()).getByText(/连上了/)).toBeInTheDocument()
    type('向量维度', '8')
    expect(within(section()).queryByText(/连上了/)).toBeNull()
  })

  it('改了地址后旧地址的测试结果才回来：不显示，也不盖掉新地址的结果', async () => {
    const pending = [deferred<MemoryCommandResult>(), deferred<MemoryCommandResult>()]
    let calls = 0
    setup({ respond: command => command.cmd === 'semantic-test' ? pending[calls++]!.promise : { ok: true, cmd: command.cmd } })
    toggle()
    await run()
    type('接口地址', 'https://other.test/v1')
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '测试' })) })
    await act(async () => { pending[1]!.resolve({ ok: true, cmd: 'semantic-test', semanticTest: { status: 'failed', failure: { kind: 'unreachable' } } }) })
    await act(async () => { pending[0]!.resolve({ ok: true, cmd: 'semantic-test', semanticTest: { status: 'ok', dimensions: 8 } }) })
    expect(within(section()).queryByText(/连上了/)).toBeNull()
    expect(within(section()).getByText('没连上：连不上这个地址。')).toBeInTheDocument()
  })

  it('地址和已保存的不同、存过 key：写明这次不带 key', () => {
    setup({ semantic: { baseUrl: 'https://old.test/v1' }, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true } } } })
    toggle()
    type('接口地址', 'https://new.test/v1')
    expect(within(section()).getByText('地址和已保存的不同，这次测试不带已存的 key。')).toBeInTheDocument()
  })
})

describe('向量维度', () => {
  const DIMENSIONS = '向量维度'
  const PATH = ['search', 'semantic', 'dimensions']
  /** 旧版留下的向量文件：带着维度参数算的 512 维。 */
  const LEGACY = { dimensions: 512, isRequested: true }
  /** 读进度的回复按次序给，用完一直给最后一个；估算（带 estimateDialogue）另回一份。 */
  const progressReplies = (...replies: Array<Partial<SemanticState> | Promise<MemoryCommandResult>>): Respond => {
    let calls = 0
    return (command) => {
      if (command.cmd !== 'semantic-state') return { ok: true, cmd: command.cmd }
      if (command.estimateDialogue !== undefined) return { ok: true, cmd: command.cmd, semanticState: state() }
      const reply = replies[Math.min(calls++, replies.length - 1)]!
      return reply instanceof Promise ? reply : { ok: true, cmd: command.cmd, semanticState: state(reply) }
    }
  }
  const legacyLoaded = async (respond = progressReplies({ vector: LEGACY })) => {
    const view = setup({ semantic: ON, respond })
    expand()
    await waitFor(() => { expect(input(DIMENSIONS)).toHaveValue('512') })
    return view
  }
  const confirmSave = async () => {
    fireEvent.click(save())
    await waitFor(() => { expect(within(saveDialog()).getByRole('button', { name: '保存' })).not.toHaveAttribute('aria-disabled') })
    await clickDialogSave()
  }

  it('没设过：框是空的，说明留空的意思；填了数保存写数字，改动写从模型自己的维度改成多少', async () => {
    const { form } = setup({ semantic: ON, respond: progressReplies({ vector: { dimensions: 1536, isRequested: false } }) })
    expand()
    await within(section()).findByText(/^记忆已算 0 \/ 1,234 条，.*。$/)
    expect(input(DIMENSIONS)).toHaveValue('')
    expect(input(DIMENSIONS)).toHaveAccessibleDescription('留空用模型自己的维度。填小一些，向量占的磁盘更少，检索更快。')
    type(DIMENSIONS, '1024')
    expect(save()).toHaveAccessibleDescription('1 项改动未保存（怎么用）')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的向量维度：模型自己的维度 → 1,024'])
    fireEvent.click(within(saveDialog()).getByRole('button', { name: '取消' }))
    await confirmSave()
    expect(form.calls.map(call => call.ops)).toEqual([[{ op: 'set', path: PATH, value: 1024 }]])
    expect(input(DIMENSIONS)).toHaveValue('1024')
  })

  it('没设过：填了又删掉不算改动，保存按钮不亮', async () => {
    const { form } = setup({ semantic: ON })
    expand()
    type(DIMENSIONS, '256')
    expect(save()).toBeEnabled()
    type(DIMENSIONS, '')
    expect(save()).toBeDisabled()
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
    fireEvent.click(screen.getByRole('switch', { name: '记忆附带出处原话' }))
    await confirmSave()
    expect(form.calls.map(call => call.ops.map(op => op.path.join('.')))).toEqual([['search.memoryQuotes']])
  })

  it('第一次开启时没填维度，或者填了又删掉：不写维度', async () => {
    const { form } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    type(DIMENSIONS, '256')
    type(DIMENSIONS, '')
    await confirmSave()
    expect(form.calls[0]!.ops.map(op => op.path.at(-1))).toEqual(['enabled', 'baseUrl', 'model'])
  })

  it.each(['0', 'abc', '1.5'])('填 %s：框下标红，保存锁住，测试按钮置灰、写同一个原因', (text) => {
    setup({ semantic: ON })
    expand()
    type(DIMENSIONS, text)
    expect(input(DIMENSIONS)).toHaveAttribute('aria-invalid', 'true')
    expect(input(DIMENSIONS)).toHaveValue(text)
    expect(input(DIMENSIONS)).toHaveAccessibleDescription('填正整数，或者留空。')
    expect(save()).toBeDisabled()
    const test = within(section()).getByRole('button', { name: '测试' })
    expect(test).toHaveAttribute('aria-disabled', 'true')
    expect(test).toHaveAttribute('title', '填正整数，或者留空。')
    type(DIMENSIONS, '256')
    expect(input(DIMENSIONS)).not.toHaveAttribute('aria-invalid')
    expect(save()).toBeEnabled()
    expect(test).not.toHaveAttribute('aria-disabled')
  })

  it('填得不对时关掉开关：折叠行照旧显示并展开，保存锁着；改对了也不收起', () => {
    setup({ semantic: ON })
    expand()
    type(DIMENSIONS, 'abc')
    fireEvent.click(more())
    toggle()
    expect(isExpanded()).toBe(true)
    expect(input(DIMENSIONS)).toHaveAttribute('aria-invalid', 'true')
    expect(save()).toBeDisabled()
    type(DIMENSIONS, '256')
    expect(input(DIMENSIONS)).toHaveValue('256')
    expect(save()).toBeEnabled()
  })

  it('老用户正在用 512 维的旧文件：框里显示 512，不算改动；改掉又改回 512 也不算', async () => {
    await legacyLoaded()
    expect(save()).toBeDisabled()
    type(DIMENSIONS, '51')
    expect(save()).toBeEnabled()
    type(DIMENSIONS, '512')
    expect(save()).toBeDisabled()
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
  })

  it('刷新读不到进度：沿用上次读到的 512，没改的不变成改动，清空的那次改动也不丢', async () => {
    await legacyLoaded(progressReplies({ vector: LEGACY }, Promise.resolve({ ok: false, cmd: 'semantic-state', code: 'failed' })))
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '刷新' })) })
    expect(within(section()).getByText('读不到进度。')).toBeInTheDocument()
    expect(input(DIMENSIONS)).toHaveValue('512')
    expect(save()).toBeDisabled()
    type(DIMENSIONS, '')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的向量维度：512 → 模型自己的维度'])
  })

  it('老用户清空 512：算一项改动，旧值写 512，保存写 0', async () => {
    const { form } = await legacyLoaded()
    type(DIMENSIONS, '')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的向量维度：512 → 模型自己的维度'])
    fireEvent.click(within(saveDialog()).getByRole('button', { name: '取消' }))
    await confirmSave()
    expect(form.calls.map(call => call.ops)).toEqual([[{ op: 'set', path: PATH, value: 0 }]])
    expect(input(DIMENSIONS)).toHaveValue('')
  })

  it('老用户草稿里换了模型：框变空，只写模型；换回原来的模型又显示 512', async () => {
    const { form } = await legacyLoaded()
    type('模型', 'emb-2')
    expect(input(DIMENSIONS)).toHaveValue('')
    type('模型', 'emb')
    expect(input(DIMENSIONS)).toHaveValue('512')
    type('模型', 'emb-2')
    await confirmSave()
    expect(form.calls.map(call => call.ops)).toEqual([[{ op: 'set', path: ['search', 'semantic', 'model'], value: 'emb-2' }]])
  })

  it('老用户清空 512 又换了模型：框本来就会变空，只算模型一项；这时填 512 才算改维度', async () => {
    await legacyLoaded()
    type(DIMENSIONS, '')
    type('模型', 'emb-2')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的模型：emb → emb-2'])
    expect(within(saveDialog()).getByText('换了模型，已算好的向量会删掉，按新模型重算。')).toBeInTheDocument()
    fireEvent.click(within(saveDialog()).getByRole('button', { name: '取消' }))
    type(DIMENSIONS, '512')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的模型：emb → emb-2', '语义检索的向量维度：模型自己的维度 → 512'])
  })

  it('老用户把 512 改成 256、又换了模型：旧值仍写 512', async () => {
    await legacyLoaded()
    type(DIMENSIONS, '256')
    type('模型', 'emb-2')
    fireEvent.click(save())
    expect(confirmLines()).toEqual(['语义检索的模型：emb → emb-2', '语义检索的向量维度：512 → 256'])
  })

  it('换了模型保存后，等新进度期间不显示旧文件的 512', async () => {
    const reading = deferred<MemoryCommandResult>()
    await legacyLoaded(progressReplies({ vector: LEGACY }, reading.promise))
    type('模型', 'emb-2')
    await confirmSave()
    expect(within(section()).getByText('正在读取进度…')).toBeInTheDocument()
    expect(input(DIMENSIONS)).toHaveValue('')
    await act(async () => { reading.resolve({ ok: true, cmd: 'semantic-state', semanticState: state({ vector: { dimensions: 1536, isRequested: false } }) }) })
    expect(input(DIMENSIONS)).toHaveValue('')
  })

  it('刷新进度期间照旧显示 512，不闪成空', async () => {
    const reading = deferred<MemoryCommandResult>()
    await legacyLoaded(progressReplies({ vector: LEGACY }, reading.promise))
    fireEvent.click(within(section()).getByRole('button', { name: '刷新' }))
    expect(within(section()).getByText('正在读取进度…')).toBeInTheDocument()
    expect(input(DIMENSIONS)).toHaveValue('512')
    await act(async () => { reading.resolve({ ok: true, cmd: 'semantic-state', semanticState: state({ vector: LEGACY }) }) })
    expect(input(DIMENSIONS)).toHaveValue('512')
  })

  it.each([
    { name: '开关', path: 'enabled', value: false, back: true },
    { name: '地址', path: 'baseUrl', value: 'https://new.test/v1', back: ON.baseUrl },
    { name: '模型', path: 'model', value: 'emb-2', back: ON.model },
    { name: '维度', path: 'dimensions', value: 0, back: null },
  ])('已存的$name变过，上次读到的 512 就不再用，改回去也不用', async ({ path, value, back }) => {
    const { form } = await legacyLoaded()
    const change = (next: unknown) => { act(() => { form.externalChange([{ op: 'set', path: ['search', 'semantic', path], value: next }]) }) }
    change(value)
    change(back)
    expect(input(DIMENSIONS)).toHaveValue('')
  })

  it('打开设置页时配置还没读到：读到后自动取一次进度，老用户照样看到 512', async () => {
    const value = structuredClone(DEFAULT_SECTION) as Record<string, unknown>
    value.search = { ...(value.search as Record<string, unknown>), semantic: ON }
    const ready = createFakeConfigForm({ value })
    let isReady = false
    const listeners = new Set<() => void>()
    const loading: ConfigFormSnapshot = { ...ready.getSnapshot(), status: 'loading', value: undefined }
    const form = {
      ...ready,
      getSnapshot: () => isReady ? ready.getSnapshot() : loading,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    }
    const gateway = createFakeGateway({ respond: progressReplies({ vector: LEGACY }) })
    renderInShell(<SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} />, gateway)
    const asked = () => sent(gateway).filter(command => command.cmd === 'semantic-state').length
    expect(asked()).toBe(0)
    await act(async () => { isReady = true; for (const fn of listeners) fn() })
    fireEvent.click(within(screen.getByRole('tablist', { name: '设置分页' })).getByRole('tab', { name: /^怎么用/ }))
    expand()
    expect(input(DIMENSIONS)).toHaveValue('512')
    expect(asked()).toBe(1)
  })

  it('没有打开的会话：框是空的', () => {
    setup({ semantic: ON, respond: progressReplies({ vector: LEGACY }), gateway: { session: { kind: 'none' } } })
    expand()
    expect(input(DIMENSIONS)).toHaveValue('')
  })

  describe('接口没按要求的维度给', () => {
    const NOTE = '接口没按 256 维给，现在用的是 1,024 维。'
    const ignored = { vector: { dimensions: 1024, isRequested: false } }

    it('存着 256、实际 1,024：框下面写出来；草稿改了维度、地址或模型，或者关了开关就不写', async () => {
      setup({ semantic: { ...ON, dimensions: 256 }, respond: progressReplies(ignored) })
      expand()
      expect(await within(section()).findByText(NOTE)).toBeVisible()
      for (const [name, text, back] of [[DIMENSIONS, '512', '256'], ['模型', 'emb-2', 'emb'], ['接口地址', 'https://new.test/v1', ON.baseUrl]] as const) {
        type(name, text)
        expect(within(section()).queryByText(NOTE)).toBeNull()
        type(name, back)
        expect(within(section()).getByText(NOTE)).toBeInTheDocument()
      }
    })

    it.each([
      { name: '实际就是 256', semantic: { ...ON, dimensions: 256 }, vector: { dimensions: 256, isRequested: false } },
      { name: '清空过', semantic: { ...ON, dimensions: 0 }, vector: { dimensions: 1024, isRequested: false } },
      { name: '没设过', semantic: ON, vector: { dimensions: 1024, isRequested: false } },
    ])('$name：不写', async ({ semantic, vector }) => {
      setup({ semantic, respond: progressReplies({ vector }) })
      expand()
      await within(section()).findByText(/^记忆已算 0 \/ 1,234 条，.*。$/)
      expect(within(section()).queryByText(/^接口没按/)).toBeNull()
    })
  })

  it('英文界面：名称、说明、改动和没按要求给的那句', async () => {
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON, dimensions: 256 } } } })
    render(<PanelShell gateway={createFakeGateway({ respond: progressReplies({ vector: { dimensions: 1024, isRequested: false } }) })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    fireEvent.click(screen.getByRole('button', { name: 'Endpoint and model' }))
    const field = screen.getByLabelText('Vector dimensions')
    expect(field).toHaveAccessibleDescription("Leave blank to use the model's own dimensions. Fewer dimensions take less disk space and make searches faster.")
    expect(await screen.findByText('The endpoint returned 1,024 dimensions instead of 256, and those are in use now.')).toBeInTheDocument()
    fireEvent.change(field, { target: { value: '1.5' } })
    expect(field).toHaveAccessibleDescription('Enter a positive whole number, or leave this blank.')
    fireEvent.change(field, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(within(screen.getByRole('dialog')).getAllByRole('listitem').map(el => el.textContent)).toEqual(["Semantic search vector dimensions: 256 → the model's own"])
  })
})

describe('检测本机 Ollama', () => {
  const ollamaWith = (ollama: Extract<MemoryCommandResult, { ok: true }>['ollama']): Respond =>
    command => command.cmd === 'semantic-ollama' ? { ok: true, cmd: command.cmd, ollama } : { ok: true, cmd: command.cmd }
  const detect = async () => { await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '检测本机 Ollama' })) }) }

  it('点击后才探测，连不上时提示没检测到本机服务', async () => {
    const { gateway } = setup({ respond: ollamaWith({ found: false }) })
    toggle()
    expect(sent(gateway)).not.toContainEqual({ cmd: 'semantic-ollama' })
    await detect()
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-ollama' })
    expect(within(section()).getByText('没检测到本机的 Ollama（127.0.0.1:11434）。')).toBeInTheDocument()
  })

  it('检测到：列出已装的模型，点了建议才填入地址和模型，不直接保存', async () => {
    const { form } = setup({ respond: ollamaWith({ found: true, models: ['llama3:8b', 'bge-m3:latest'], suggested: ['bge-m3:latest'] }) })
    toggle()
    await detect()
    expect(within(section()).getByText('检测到 Ollama，已装的模型：llama3:8b，bge-m3:latest。')).toBeInTheDocument()
    expect(input('接口地址')).toHaveValue('')
    fireEvent.click(within(section()).getByRole('button', { name: '用 bge-m3:latest 填入接口地址和模型' }))
    expect(input('接口地址')).toHaveValue('http://127.0.0.1:11434')
    expect(input('模型')).toHaveValue('bge-m3:latest')
    expect(form.calls).toEqual([])
  })

  it('开关关着、地址不合要求时点建议：填好了灰底块也不收起，拨开关才收', async () => {
    setup({ respond: ollamaWith({ found: true, models: ['bge-m3:latest'], suggested: ['bge-m3:latest'] }) })
    toggle()
    type('接口地址', 'embed.test/v1')
    toggle()
    await detect()
    fireEvent.click(within(section()).getByRole('button', { name: '用 bge-m3:latest 填入接口地址和模型' }))
    expect(input('接口地址')).toHaveValue('http://127.0.0.1:11434')
    toggle()
    toggle()
    expect(within(section()).queryByLabelText('接口地址')).toBeNull()
  })

  it('检测到但没有建议的模型：说可以先装哪两个', async () => {
    setup({ respond: ollamaWith({ found: true, models: ['llama3:8b'], suggested: [] }) })
    toggle()
    await detect()
    expect(within(section()).getByText('已装的模型里没有建议用来做嵌入的，可以先在 Ollama 里装 bge-m3 或 qwen3-embedding。')).toBeInTheDocument()
    expect(within(section()).queryByRole('button', { name: /^用 / })).toBeNull()
  })
})

describe('进度一行', () => {
  const failedAt = new Date(2026, 9, 17, 9, 5).getTime()

  it('开着时打开页面取一次：记忆、原文已算数，跳过数，上次失败的原因和时间', async () => {
    setup({
      semantic: ON,
      respond: command => command.cmd === 'semantic-state'
        ? { ok: true, cmd: command.cmd, semanticState: state({ memories: { embedded: 1_000, total: 1_234 }, segments: { embedded: 20, total: 56_789 }, skipped: 3, failure: { kind: 'auth', code: 401, at: failedAt } }) }
        : { ok: true, cmd: command.cmd },
    })
    expand()
    expect(await within(section()).findByText('记忆已算 1,000 / 1,234 条，原话已算 20 / 56,789 段，跳过 3 条。')).toBeInTheDocument()
    expect(within(section()).getByText('上次请求失败（10 月 17 日 09:05）：接口拒绝了 key（401）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。')).toBeInTheDocument()
    expect(within(section()).queryByText(/已暂停/)).toBeNull()
  })

  it.each([
    {
      name: '检索超时', failure: { kind: 'scan-timeout' },
      folded: '上次检索超时：向量较多或接口较慢，那次只用了关键词。之后的检索会自动重试。',
      open: '上次检索超时（10 月 17 日 09:05）：向量较多或接口较慢，那次只用了关键词。之后的检索会自动重试；经常超时，可以把向量维度填小一些。',
    },
    {
      name: '接口上没有这个模型', failure: { kind: 'model', code: 404 },
      folded: '上次请求失败：接口上没有这个模型（404）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。',
      open: '上次请求失败（10 月 17 日 09:05）：接口上没有这个模型（404）。后台已停止重试，改好后保存或点「刷新」，几秒后会再试。',
    },
    {
      name: '连不上接口', failure: { kind: 'unreachable' },
      folded: '上次请求失败：连不上这个地址。会自动重试。',
      open: '上次请求失败（10 月 17 日 09:05）：连不上这个地址。会自动重试。',
    },
  ] as const)('$name：收着写情况和会不会重试，点开多写时间', async ({ failure, folded, open }) => {
    setup({ semantic: ON, respond: stateReply({ failure: { ...failure, at: failedAt } }) })
    await waitFor(() => { expect(more()).toHaveAccessibleDescription(`emb ${folded}`) })
    expand()
    expect(within(section()).queryByText(folded)).toBeNull()
    expect(within(section()).getByText(open)).toBeVisible()
  })

  it.each([
    { failure: { kind: 'unreachable' }, text: '上次请求失败（10 月 17 日 09:05）：连不上这个地址。' },
    { failure: { kind: 'http', code: 503 }, text: '上次请求失败（10 月 17 日 09:05）：接口返回错误（503）。' },
  ] as const)('暂停时点开那句不再写会自动重试，由暂停那句说：$text', async ({ failure, text }) => {
    setup({ semantic: ON, respond: stateReply({ failure: { ...failure, at: failedAt }, isPaused: true }) })
    expand()
    expect(await within(section()).findByText(text)).toBeInTheDocument()
    expect(within(section()).getByText('接口连续出错，暂停一分钟，到时自动再试。')).toBeInTheDocument()
  })

  it.each([
    { failure: { kind: 'scan-timeout' }, isPaused: false, text: 'The last search timed out (Oct 17, 09:05): too many vectors or a slow endpoint, so it used keywords only. Later searches try again. If this happens often, try fewer vector dimensions.' },
    { failure: { kind: 'auth', code: 401 }, isPaused: false, text: "Last request failed (Oct 17, 09:05): the endpoint rejected the key (401). Background retries have stopped. Fix this, then save or select Refresh; it tries again a few seconds later." },
    { failure: { kind: 'unreachable' }, isPaused: true, text: "Last request failed (Oct 17, 09:05): couldn't reach this URL." },
  ] as const)('英文界面：$text', async ({ failure, isPaused, text }) => {
    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON } } } })
    render(<PanelShell gateway={createFakeGateway({ respond: stateReply({ failure: { ...failure, at: failedAt }, isPaused }) })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    await waitFor(() => { expect(document.querySelector('.pm-semantic-progress .pm-setting-note')).not.toBeNull() })
    // 不带重试时句尾不留空格
    expect(document.querySelector('.pm-semantic-progress .pm-setting-note')!.textContent).toBe(text)
  })

  it.each([
    {
      name: '还会重试', isStopped: undefined,
      zh: '向量算好了，但没能存进本地库（10 月 17 日 09:05）。会自动重试。',
      foldedZh: '向量没能存进本地库，会自动重试', foldedEn: "Couldn't save vectors to the local library; it retries automatically",
      english: "Vectors were computed but couldn't be saved to the local library (Oct 17, 09:05). It retries automatically.",
    },
    {
      name: '已停下', isStopped: true,
      zh: '向量算好了，但没能存进本地库（10 月 17 日 09:05）。后台已停止重试。检查磁盘空间和文件权限，然后保存或点「刷新」，几秒后会重新存。',
      foldedZh: '向量没能存进本地库，已停止重试', foldedEn: "Couldn't save vectors to the local library; retries have stopped",
      english: "Vectors were computed but couldn't be saved to the local library (Oct 17, 09:05). Background retries have stopped. Check disk space and file permissions, then save or select Refresh; it saves again a few seconds later.",
    },
  ])('向量存不进本地库、$name：收着写存不进和停没停，点开写时间和怎么办，中英文各一套', async ({ isStopped, zh, english, foldedZh, foldedEn }) => {
    const respond = stateReply({ failure: { kind: 'store-write', at: failedAt, isStopped } })
    const { unmount } = setup({ semantic: ON, respond })
    await waitFor(() => { expect(more()).toHaveAccessibleDescription(`emb ${foldedZh}`) })
    expand()
    expect(within(section()).getByText(zh)).toBeVisible()
    unmount()

    const form = createFakeConfigForm({ value: { ...DEFAULT_SECTION, search: { ...DEFAULT_SECTION.search, semantic: { ...DEFAULT_SECTION.search.semantic, ...ON } } } })
    render(<PanelShell gateway={createFakeGateway({ respond })} t={createTranslator(en)}><SettingsPage form={form} onOpenMemoryPage={() => {}} now={NOW} /></PanelShell>)
    fireEvent.click(within(screen.getByRole('tablist', { name: 'Settings sections' })).getByRole('tab', { name: 'How to use' }))
    const row = screen.getByRole('button', { name: 'Endpoint and model' })
    await waitFor(() => { expect(row).toHaveAccessibleDescription(`emb ${foldedEn}`) })
    fireEvent.click(row)
    expect(screen.getByText(english)).toBeVisible()
  })

  it('暂停时写明；原文收录关着时不写原文', async () => {
    setup({ semantic: ON, respond: command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state({ segments: null, isPaused: true }) } : { ok: true, cmd: command.cmd } })
    expand()
    expect(await within(section()).findByText('接口连续出错，暂停一分钟，到时自动再试。')).toBeInTheDocument()
    expect(within(section()).getByText('记忆已算 0 / 1,234 条。')).toBeInTheDocument()
  })

  it('点刷新再取一次；取不到时照写', async () => {
    let calls = 0
    const { gateway } = setup({
      semantic: ON,
      respond: (command) => {
        if (command.cmd !== 'semantic-state') return { ok: true, cmd: command.cmd }
        calls += 1
        return calls === 1 ? { ok: true, cmd: command.cmd, semanticState: state() } : { ok: false, cmd: command.cmd, code: 'failed' }
      },
    })
    expand()
    await within(section()).findByText(/^记忆已算/)
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '刷新' })) })
    expect(within(section()).getByText('读不到进度。')).toBeInTheDocument()
    expect(sent(gateway).filter(c => c.cmd === 'semantic-state')).toHaveLength(2)
  })

  it('没有会话：检测、测试、进度都写明要先开会话', () => {
    setup({ semantic: ON, gateway: { session: { kind: 'none' } } })
    expand()
    expect(within(section()).getByRole('button', { name: '检测本机 Ollama' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(section()).getByText('开一个会话后才能检测和测试。')).toBeInTheDocument()
  })
})
