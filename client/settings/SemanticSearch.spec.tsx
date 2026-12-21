// 设置页「检索」卡里的「语义检索」：开关和灰底块什么时候出、保存行写缺什么、开启前的外发提醒、换地址先清 key、key 随整页保存进凭据库、测试连接、检测本机 Ollama、进度一行。
import { afterEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { MemoryCommand, MemoryCommandResult, SemanticState } from '../../src/gui/contract.ts'
import { createFakeGateway, type FakeGatewayInit } from '../gateway.fake.ts'
import type { HostCredentialState } from '../gateway.ts'
import { createTranslator } from '../i18n.tsx'
import { en } from '../locales.ts'
import { NOW, renderInShell } from '../test-utils.tsx'
import { PanelShell } from '../ui/PanelShell.tsx'
import { createFakeConfigForm, DEFAULT_SECTION } from './config-form.fake.ts'
import { SettingsPage } from './SettingsPage.tsx'

afterEach(cleanup)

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
const BLOCK = ['接口地址', '模型', 'API key', '测试连接']
/** 已保存为开着的一份配置。 */
const ON = { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' }
const input = (name: string) => within(section()).getByLabelText(name)
const type = (name: string, text: string) => { fireEvent.change(input(name), { target: { value: text } }) }
const semanticSwitch = () => within(section()).getByRole('switch', { name: '语义检索' })
const toggle = () => { fireEvent.click(semanticSwitch()) }
const saveButton = () => screen.getByRole('button', { name: '保存' })
const dialog = () => screen.getByRole('dialog', { name: '保存这些改动？' })

/** 等一个外部可控的结果：测试里决定什么时候回来。 */
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('开关和灰底块', () => {
  it('关着时检索卡里只多一行开关，排在最后，旁边没有别的按钮；打开页面不发检测、测试、进度，也不读写 key 的值', () => {
    const { gateway, form } = setup()
    expect(screen.queryByRole('heading', { name: '语义检索' })).toBeNull()
    expect(labels()).toEqual(['检索策略', '每次检索最多几段原话', '每次检索最多返回', '语义检索'])
    expect(semanticSwitch()).toHaveAttribute('aria-checked', 'false')
    expect(semanticSwitch()).toHaveAccessibleDescription('除了按关键词，还按意思找相近的记忆和对话原文。开启后，记忆、对话原文和每次检索的查询会发给你填的接口。')
    const row = within(section()).getByText('语义检索').closest('.pm-setting') as HTMLElement
    expect(within(row).getAllByRole('switch')).toHaveLength(1)
    expect(within(row).queryByRole('button')).toBeNull()
    expect(sent(gateway).filter(c => c.cmd.startsWith('semantic-'))).toEqual([])
    expect(gateway.credentialWrites).toEqual([])
    expect(form.calls).toEqual([])
  })

  it('打开就在下面出接口地址、模型、API key、测试连接，还没保存时没有「向量化进度」；刚打开没有红字', () => {
    setup()
    toggle()
    expect(labels().slice(-5)).toEqual(['语义检索', ...BLOCK])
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
    expect(await within(section()).findByText(/^记忆已算/)).toBeInTheDocument()
    expect(labels().slice(-6)).toEqual(['语义检索', ...BLOCK, '向量化进度'])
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
    expect(saveButton()).toBeDisabled()
    expect(saveButton()).toHaveAccessibleDescription(MISSING)
    expect(screen.queryByText(/项改动未保存/)).toBeNull()
    type('接口地址', '  ')
    expect(input('接口地址')).not.toHaveAttribute('aria-invalid')
    expect(saveButton()).toHaveAccessibleDescription(MISSING)
    type('接口地址', 'https://embed.test/v1')
    expect(screen.queryByText(MISSING)).toBeNull()
    expect(within(section()).getByText('开启语义检索要先填模型。')).toBeInTheDocument()
    expect(saveButton()).toBeDisabled()
    type('模型', 'emb')
    expect(saveButton()).toBeEnabled()
    expect(saveButton()).toHaveAccessibleDescription('3 项改动未保存（怎么用）')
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
    type('接口地址', '')
    expect(saveButton()).toBeDisabled()
    toggle()
    expect(saveButton()).toBeEnabled()
    expect(saveButton()).toHaveAccessibleDescription('2 项改动未保存（怎么用）')
  })

  it('配置文件里存着开、地址空着：只改别的项时能存，保存行照常写未保存几项', () => {
    setup({ semantic: { enabled: true } })
    fireEvent.click(screen.getByRole('switch', { name: '记忆附带出处原话' }))
    expect(saveButton()).toBeEnabled()
    expect(saveButton()).toHaveAccessibleDescription('1 项改动未保存（怎么用）')
  })

  it('地址不合要求：框下标红；这时关掉开关，灰底块和红字还在；改对了也不收起、焦点还在框里，拨开关才收', () => {
    setup()
    toggle()
    type('接口地址', 'embed.test/v1')
    expect(within(section()).getByText(/地址要以 http:\/\/ 或 https:\/\/ 开头/)).toBeInTheDocument()
    expect(input('接口地址')).toHaveAttribute('aria-invalid', 'true')
    expect(saveButton()).toBeDisabled()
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
    fireEvent.click(saveButton())
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
    await waitFor(() => { expect(within(section()).queryByLabelText('接口地址')).toBeNull() })
  })
})

describe('关着时有 key 的失败提示', () => {
  const stored = { [KEY_REF]: { configured: true, writable: true } }
  const confirmSave = async () => {
    fireEvent.click(saveButton())
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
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
    type('接口地址', 'https://new.test/v1')
    toggle()
    expect(within(section()).queryByLabelText('接口地址')).toBeNull()
    await act(async () => { fireEvent.click(saveButton()) })
    await act(async () => { fireEvent.click(within(dialog()).getByRole('button', { name: '保存' })) })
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
    fireEvent.click(saveButton())
    const box = dialog()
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
    fireEvent.click(saveButton())
    expect(sent(gateway)).toContainEqual({ cmd: 'semantic-state', estimateDialogue: memoryQuotes })
    expect(await within(dialog()).findByText(memoryQuotes ? /对话原文 56,789 段，约 2,345,678 token/ : /约 900 token。.*不发对话原文/)).toBeInTheDocument()
  })

  it('取消就不开启：配置不写', async () => {
    const { form } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(saveButton())
    fireEvent.click(within(dialog()).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(form.calls).toEqual([])
  })

  it('确认后一次写开关、地址、模型，之后取一次进度', async () => {
    const { form, gateway } = setup()
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(saveButton())
    expect(within(dialog()).getAllByRole('listitem').map(el => el.textContent)).toContain('语义检索：关 → 开')
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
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
    fireEvent.click(saveButton())
    expect(within(dialog()).getByText('开启后，记忆和历史对话的正文、以后的新消息、每次检索的查询，都会发给本机的这个服务（127.0.0.1:11434）。')).toBeInTheDocument()
  })

  it('原文收录关着：只报记忆条数，写明不发原文', async () => {
    setup({ respond: command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state({ segments: null, tokens: 900 }) } : { ok: true, cmd: command.cmd } })
    toggle()
    type('接口地址', 'https://embed.test/v1')
    type('模型', 'emb')
    fireEvent.click(saveButton())
    expect(await within(dialog()).findByText('现有记忆 1,234 条，约 900 token。现在检索策略是「只查记忆」、没开「记忆附带出处原话」，不发对话原文；以后打开其中一项，对话原文也会发，不再确认。')).toBeInTheDocument()
  })

  it('开着时只换模型：外发对象没变，不再过外发提醒，写明旧向量要删掉重算', () => {
    setup({ semantic: { enabled: true, baseUrl: 'https://embed.test/v1', model: 'emb' } })
    type('模型', 'emb-2')
    fireEvent.click(saveButton())
    expect(within(dialog()).queryByText(/都会发给/)).toBeNull()
    expect(within(dialog()).getByText('换了模型，已算好的向量会删掉，按新模型重算。')).toBeInTheDocument()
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
    gateway.setNextCredentialRead(reading.promise)
    type('接口地址', 'https://new.test/v1')
    expect(within(section()).getByText(before)).toBeInTheDocument()
    const reads = gateway.credentialReads.length
    fireEvent.click(saveButton())
    expect(gateway.credentialReads.slice(reads)).toEqual([KEY_REF])
    expect(screen.queryByRole('dialog')).toBeNull()
    await act(async () => { reading.resolve({ configured, writable: true }) })
    const box = within(dialog())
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
    form = view.form
    type('接口地址', 'https://new.test/v1')
    expect(within(section()).getByText('接口地址改了：保存时会先清除已存的 key。新地址要用 key 的话填在这里，和地址一起保存。')).toBeInTheDocument()
    expect(input('新的 API key')).not.toBeDisabled()
    await act(async () => { fireEvent.click(saveButton()) })
    const box = dialog()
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
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(saveButton()) })
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    expect(await within(section()).findByText('读不到或改不了凭据库，已存的 key 没清掉，这次的改动没有保存。')).toBeInTheDocument()
    expect(form.calls).toEqual([])
  })

  it('读不到 key 的状态：也先删，删不掉就不写新地址', async () => {
    const { form, gateway } = setup({ semantic: saved, gateway: { credentials: null } })
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(saveButton()) })
    expect(within(dialog()).getByText('接口地址改了，已存的 key 会先清除。')).toBeInTheDocument()
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    expect(await within(section()).findByText('读不到或改不了凭据库，已存的 key 没清掉，这次的改动没有保存。')).toBeInTheDocument()
    expect(gateway.credentialWrites).toEqual([{ op: 'unset', ref: KEY_REF }])
    expect(form.calls).toEqual([])
  })

  it('key 来自环境变量：清不掉，确认框写明换地址后也会发给新地址', async () => {
    const { form, gateway } = setup({ semantic: saved, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true, source: 'env' } } } })
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(saveButton()) })
    expect(within(dialog()).getByText(`key 来自环境变量 ${KEY_REF}，换地址后也会发给新地址；不想这样，先改环境变量。`)).toBeInTheDocument()
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(gateway.credentialWrites).toEqual([])
  })

  it('没存过 key：不删，直接写新地址', async () => {
    const { form, gateway } = setup({ semantic: saved })
    type('接口地址', 'https://new.test/v1')
    await act(async () => { fireEvent.click(saveButton()) })
    expect(within(dialog()).queryByText(/已存的 key 会先清除/)).toBeNull()
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(form.calls).toHaveLength(1) })
    expect(gateway.credentialWrites).toEqual([])
  })

  it('关掉时确认框写明会删掉已算好的向量', () => {
    setup({ semantic: saved })
    toggle()
    fireEvent.click(saveButton())
    expect(within(dialog()).getByText('关闭后会删掉已算好的向量，再开要全部重新算一遍。')).toBeInTheDocument()
    expect(within(dialog()).queryByText(/都会发给/)).toBeNull()
  })
})

describe('key 随整页保存写进凭据库', () => {
  const confirmSave = async () => {
    fireEvent.click(saveButton())
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await waitFor(() => { expect(confirm).not.toHaveAttribute('aria-disabled') })
    await act(async () => { fireEvent.click(confirm) })
  }

  it('填了 key：保存前不写凭据库；确认框列出来，保存后写进去，界面只显示已设置；配置、命令、页面上都没有 key 的值', async () => {
    const { form, gateway, container } = setup({ semantic: ON })
    const field = input('新的 API key')
    fireEvent.change(field, { target: { value: TEST_KEY } })
    expect(gateway.credentialWrites).toEqual([])
    fireEvent.click(saveButton())
    expect(within(dialog()).getByText('语义检索的 API key：写入新填的 key')).toBeInTheDocument()
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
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
    fireEvent.click(within(section()).getByRole('button', { name: '清除' }))
    expect(gateway.credentialWrites).toEqual([])
    expect(within(section()).getByText('保存时会清除已存的 key。')).toBeInTheDocument()
    fireEvent.click(within(section()).getByRole('button', { name: '不清除' }))
    expect(within(section()).queryByText('保存时会清除已存的 key。')).toBeNull()
    expect(saveButton()).toBeDisabled()
    fireEvent.click(within(section()).getByRole('button', { name: '清除' }))
    fireEvent.click(saveButton())
    expect(within(dialog()).getByText('语义检索的 API key：清除已存的 key')).toBeInTheDocument()
    const confirm = within(dialog()).getByRole('button', { name: '保存' })
    await act(async () => { fireEvent.click(confirm) })
    await waitFor(() => { expect(gateway.credentialWrites).toEqual([{ op: 'unset', ref: KEY_REF }]) })
    expect(within(section()).getByText('未设置')).toBeInTheDocument()
  })

  it('写入被拒：就地说没存进去，填的 key 留着可以再存', async () => {
    setup({ semantic: ON, gateway: { credentialOk: false } })
    fireEvent.change(input('新的 API key'), { target: { value: TEST_KEY } })
    await confirmSave()
    expect(await within(section()).findByText('key 没存进去，再试一次。')).toBeInTheDocument()
    expect(input('新的 API key')).toHaveValue(TEST_KEY)
    expect(saveButton()).not.toBeDisabled()
  })

  it('key 来自环境变量（宿主照样报可写）：写明从哪读到、换地址也会跟着发，不给清除，可以在这里存一个优先用的', () => {
    setup({ semantic: ON, gateway: { credentials: { [KEY_REF]: { configured: true, writable: true, source: 'env' } } } })
    expect(within(section()).getByText(`已从环境变量 ${KEY_REF} 读到，换接口地址后也会发给新地址。在这里存的 key 优先用。`)).toBeInTheDocument()
    expect(input('新的 API key')).not.toBeDisabled()
    expect(within(section()).queryByRole('button', { name: '清除' })).toBeNull()
  })

  it('凭据通道读不到：写明读不到状态，不能填', () => {
    setup({ semantic: ON, gateway: { credentials: null } })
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
  it('开着时打开页面取一次：记忆、原文已算数，跳过数，上次失败的原因和时间', async () => {
    const failedAt = new Date(2026, 9, 17, 9, 5).getTime()
    setup({
      semantic: ON,
      respond: command => command.cmd === 'semantic-state'
        ? { ok: true, cmd: command.cmd, semanticState: state({ memories: { embedded: 1_000, total: 1_234 }, segments: { embedded: 20, total: 56_789 }, skipped: 3, failure: { kind: 'auth', code: 401, at: failedAt } }) }
        : { ok: true, cmd: command.cmd },
    })
    expect(await within(section()).findByText('记忆已算 1,000 / 1,234 条，原话已算 20 / 56,789 段，跳过 3 条。')).toBeInTheDocument()
    expect(within(section()).getByText(/^上次失败：接口拒绝了 key（401），.*09:05。$/)).toBeInTheDocument()
    expect(within(section()).queryByText(/已暂停/)).toBeNull()
  })

  it('暂停时写明；原文收录关着时不写原文', async () => {
    setup({ semantic: ON, respond: command => command.cmd === 'semantic-state' ? { ok: true, cmd: command.cmd, semanticState: state({ segments: null, isPaused: true }) } : { ok: true, cmd: command.cmd } })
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
    await within(section()).findByText(/^记忆已算/)
    await act(async () => { fireEvent.click(within(section()).getByRole('button', { name: '刷新' })) })
    expect(within(section()).getByText('读不到进度。')).toBeInTheDocument()
    expect(sent(gateway).filter(c => c.cmd === 'semantic-state')).toHaveLength(2)
  })

  it('没有会话：检测、测试、进度都写明要先开会话', () => {
    setup({ semantic: ON, gateway: { session: { kind: 'none' } } })
    expect(within(section()).getByRole('button', { name: '检测本机 Ollama' })).toHaveAttribute('aria-disabled', 'true')
    expect(within(section()).getByText('开一个会话后才能检测和测试。')).toBeInTheDocument()
  })
})
