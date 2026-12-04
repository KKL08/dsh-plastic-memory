// 记忆查看多选后的「处理所选…」：选两条时的「这两条互相矛盾」，交给模型看、结果、失败、导航。对假网关断言发了什么、画了什么。
import { describe, expect, it } from 'vitest'
import { act, fireEvent, screen, within } from '@testing-library/react'
import { GUI_VIEW_VERSION, type LibraryView, type MemoryCard, type MemoryCommand, type MemoryCommandResult } from '../../src/gui/contract.ts'
import type { BorrowedSession } from '../gateway.ts'
import { createFakeGateway } from '../gateway.fake.ts'
import { createNavStore } from '../nav.ts'
import { expectFootButtonsGrouped, memory, NOW, renderInShell } from '../test-utils.tsx'
import { BatchEdit, toBatchItems } from './batch-edit.tsx'
import type { GroupingMemory } from './groups.tsx'
import { LibraryTab } from './LibraryTab.tsx'

const app = { kind: 'workspace', workspacePath: '/w/app' } as const
const session: BorrowedSession = { kind: 'ready', sessionId: 's1', cwd: '/w/app' }
const pick = (id: string, name: string, content: string) =>
  memory({ id, name, content, type: 'knowledge', digest: `sha1:${id}`, updatedAt: 100 + Number(id.replace(/\D/g, '')), filePath: `/m/app-1/${id}.md` })
const m1 = pick('m1', 'e2e-before-release', '发版前跑端到端测试。')
const m2 = pick('m2', 'e2e-nightly', '端到端测试改到每晚跑。')
const m3 = pick('m3', 'unit-vitest', '单元测试用 vitest。')
const ref = (m: MemoryCard) => ({ memoryId: m.id, layer: app, base: { updatedAt: m.updatedAt, digest: m.digest! } })
const view = (items: MemoryCard[] = [m1, m2, m3]): LibraryView => ({ version: GUI_VIEW_VERSION, memoryRoot: '/m', layers: [{ layer: app, items }], directoryIssues: [] })
const byType = (): GroupingMemory => ({ current: 'type' })
const created = (suggestion?: 'ready' | 'not-conflict' | 'none' | 'held'): MemoryCommandResult =>
  ({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_new', raise: 'created', ...(suggestion !== undefined ? { suggestion } : {}) })
const failure = (code: Extract<MemoryCommandResult, { ok: false }>['code'], extra: Partial<Extract<MemoryCommandResult, { ok: false }>> = {}): MemoryCommandResult =>
  ({ ok: false, cmd: 'raise-conflict', code, detail: `原话：${code}`, ...extra })
const critical = `${'sk-' + 'TESTONLY'.padEnd(24, 'a')}`

function setup({ items = [m1, m2, m3], raise = () => created('ready'), model = 'deepseek-v4-flash' }: {
  items?: MemoryCard[]
  raise?: (command: Extract<MemoryCommand, { cmd: 'raise-conflict' }>) => MemoryCommandResult | Promise<MemoryCommandResult>
  model?: string | null
} = {}) {
  const respond = (command: MemoryCommand): MemoryCommandResult | Promise<MemoryCommandResult> =>
    command.cmd === 'raise-conflict' ? raise(command) : { ok: true, cmd: command.cmd }
  const gateway = createFakeGateway({ views: { library: view(items) }, respond, model })
  const nav = createNavStore({ view: 'library' })
  const result = renderInShell(<LibraryTab grouping={byType()} nav={nav} scope={app} session={session} now={NOW} />, gateway)
  return { ...result, gateway, nav, raised: () => gateway.executed.map(e => e.command).filter(c => c.cmd === 'raise-conflict') }
}
const rowOf = (text: string) => screen.getByText(text).closest('li')!
const bar = () => within(screen.getByRole('group', { name: '多选操作' }))
const workOn = () => bar().getByRole('button', { name: '处理所选…' })
function selectRows(...ms: MemoryCard[]) {
  fireEvent.click(screen.getByRole('button', { name: '选择' }))
  for (const m of ms) fireEvent.click(within(rowOf(m.content)).getByRole('checkbox'))
}
function open(...ms: MemoryCard[]) {
  selectRows(...ms)
  fireEvent.click(workOn())
}
const conflictIntent = () => screen.queryByRole('button', { name: '这两条互相矛盾' })
const box = () => screen.getByRole('textbox', { name: '想怎么处理这几条？' })
const send = () => screen.getByRole('button', { name: '交给模型看' })
const steps = () => within(screen.getByRole('list', { name: '步骤' })).getAllByRole('listitem').map(li => li.textContent)
const intentPressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed')
// 带模板的项不是开关，不带 aria-pressed；最近填过的那一项只在样式上标出
const templatePicked = (name: string) => {
  const b = screen.getByRole('button', { name })
  expect(b).not.toHaveAttribute('aria-pressed')
  return b.classList.contains('pm-intent--picked')
}
const picked = () => within(screen.getByRole('region', { name: '已选的记忆' }))

describe('处理所选：操作条', () => {
  it('选 1 条：主按钮「处理所选…」置灰，原因写「至少选 2 条才能处理」', () => {
    setup()
    selectRows(m1)
    expect(bar().getByRole('status')).toHaveTextContent('已选 1 条')
    expect(workOn()).toHaveAttribute('aria-disabled', 'true')
    expect(workOn()).toHaveAttribute('title', '至少选 2 条才能处理')
  })

  it('选 2、3 条：可以点，点开标题是「处理所选的 N 条」，第一步叫「选处理方式」', () => {
    setup()
    open(m1, m2, m3)
    expect(screen.getByRole('heading', { name: '处理所选的 3 条' })).toBeInTheDocument()
    expect(steps()).toEqual(['选处理方式', '看计划', '对照应用'])
  })

  it('选 21 条：计数换成原因，主按钮置灰', () => {
    const many = Array.from({ length: 21 }, (_, i) => pick(`n${i + 1}`, `n${i + 1}`, `第 ${i + 1} 条`))
    setup({ items: many })
    fireEvent.click(screen.getByRole('button', { name: '选择' }))
    fireEvent.click(bar().getByRole('button', { name: '全选当前结果' }))
    expect(bar().getByRole('status')).toHaveTextContent('已选 21 条 · 一次最多处理 20 条，先用搜索缩小范围')
    expect(workOn()).toHaveAttribute('aria-disabled', 'true')
  })
})

describe('处理所选：这两条互相矛盾', () => {
  it('正好 2 条：常用要求最前面多一项「这两条互相矛盾」，没按下；3 条时不出现', () => {
    setup()
    open(m1, m2)
    const intents = within(screen.getByRole('group', { name: '常用要求' })).getAllByRole('button').map(b => b.textContent)
    expect(intents).toEqual(['这两条互相矛盾', '解决矛盾', '合并重复', '删过时内容', '统一说法'])
    expect(intentPressed('这两条互相矛盾')).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    fireEvent.click(within(rowOf(m3.content)).getByRole('checkbox'))
    fireEvent.click(workOn())
    expect(conflictIntent()).toBeNull()
  })

  it('点了它：按下、要求框换成补充说明（空着）、说明和主按钮换掉、步骤条只留第一步；补充说明空着也能点', () => {
    setup()
    open(m1, m2)
    fireEvent.change(box(), { target: { value: '以 A 为准' } })
    fireEvent.click(conflictIntent()!)
    expect(intentPressed('这两条互相矛盾')).toBe('true')
    expect(box()).toHaveValue('')
    expect(box()).toHaveAttribute('placeholder', '可以补一句哪里矛盾（可不填）')
    expect(screen.getByText('会让模型看这两条是不是矛盾，并在「待处理」页的「等你决定」里生成一张冲突卡，由你裁决。')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '生成整理计划' })).toBeNull()
    expect(send()).not.toHaveAttribute('aria-disabled')
    expect(steps()).toEqual(['选处理方式'])
  })

  it('再点一次回到整理：整理要求原样回来，模板按下状态按原规则恢复', () => {
    setup()
    open(m1, m2)
    fireEvent.click(screen.getByRole('button', { name: '合并重复' }))
    const template = (box() as HTMLTextAreaElement).value
    expect(templatePicked('合并重复')).toBe(true)
    fireEvent.click(conflictIntent()!)
    expect(templatePicked('合并重复')).toBe(false)
    fireEvent.change(box(), { target: { value: '一个说发版前跑，一个说每晚跑' } })
    fireEvent.click(conflictIntent()!)
    expect(intentPressed('这两条互相矛盾')).toBe('false')
    expect(box()).toHaveValue(template)
    expect(templatePicked('合并重复')).toBe(true)
    expect(screen.getByRole('button', { name: '生成整理计划' })).toBeInTheDocument()
    // 补充说明留着：再切过去还在
    fireEvent.click(conflictIntent()!)
    expect(box()).toHaveValue('一个说发版前跑，一个说每晚跑')
  })

  it('冲突模式下点某个模板：回到整理，模板换进整理要求；补充说明留着', () => {
    setup()
    open(m1, m2)
    fireEvent.change(box(), { target: { value: '旧要求' } })
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '哪里矛盾' } })
    fireEvent.click(screen.getByRole('button', { name: '统一说法' }))
    expect(intentPressed('这两条互相矛盾')).toBe('false')
    expect(templatePicked('统一说法')).toBe(true)
    expect(box()).not.toHaveValue('旧要求')
    expect(box()).not.toHaveValue('哪里矛盾')
    expect((box() as HTMLTextAreaElement).value).not.toBe('')
    fireEvent.click(conflictIntent()!)
    expect(box()).toHaveValue('哪里矛盾')
  })

  it('打字只改当前模式那一份，不切模式', () => {
    setup()
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '补一句' } })
    expect(intentPressed('这两条互相矛盾')).toBe('true')
    fireEvent.click(conflictIntent()!)
    expect(box()).toHaveValue('')
  })

  it('移出一条：新项消失、回到整理、补充说明清空；再选回两条时新项出现、不自动按下', () => {
    setup()
    open(m1, m2, m3)
    fireEvent.click(picked().getByRole('button', { name: '不处理「unit-vitest」' }))
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '哪里矛盾' } })
    fireEvent.click(picked().getByRole('button', { name: '不处理「e2e-nightly」' }))
    expect(conflictIntent()).toBeNull()
    expect(screen.getByRole('button', { name: '生成整理计划' })).toHaveAttribute('title', '至少选 2 条才能处理')
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    fireEvent.click(workOn())
    fireEvent.click(picked().getByRole('button', { name: '不处理「unit-vitest」' }))
    expect(intentPressed('这两条互相矛盾')).toBe('false')
    fireEvent.click(conflictIntent()!)
    expect(box()).toHaveValue('')
  })

  it('拿不到模型：「交给模型看」置灰，底栏写原因', () => {
    setup({ model: null })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    expect(send()).toHaveAttribute('aria-disabled', 'true')
    expect(document.querySelector('.pm-edit-foot .pm-edit-hint')).toHaveTextContent('拿不到当前会话的模型')
    expectFootButtonsGrouped(document.querySelector('.pm-edit-foot')!)
  })

  it('待处理里的合并（不给能力开关）：清单只剩两条时也没有新项', () => {
    renderInShell(<BatchEdit items={toBatchItems([m1, m2, m3])} session={session} onBack={() => {}} initialRequest="合成一条" />, createFakeGateway({ model: 'deepseek-v4-flash' }))
    fireEvent.click(picked().getByRole('button', { name: '不处理「unit-vitest」' }))
    expect(conflictIntent()).toBeNull()
  })
})

describe('处理所选：交给模型看', () => {
  it('发 raise-conflict：两条按清单的那一份和版本，补充说明去掉首尾空白；空着时不带 note', async () => {
    const { raised } = setup()
    open(m2, m1)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '  一个发版前跑，一个每晚跑 \n' } })
    await act(async () => { fireEvent.click(send()) })
    expect(raised()).toEqual([{ cmd: 'raise-conflict', memories: [ref(m1), ref(m2)], note: '一个发版前跑，一个每晚跑' }])
  })

  it('补充说明空着：命令里没有 note', async () => {
    const { raised } = setup()
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    expect(raised()[0]).not.toHaveProperty('note')
  })

  it('生成中：原位一行「正在让模型看这两条……」和「停止」，步骤条第一步打勾', async () => {
    setup({ raise: () => new Promise(() => {}) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    expect(screen.getByRole('status')).toHaveTextContent('正在让模型看这两条……')
    expect(screen.getByRole('button', { name: '停止' })).toBeInTheDocument()
    expect(steps()).toEqual(['✓选处理方式'])
    expect(screen.queryByRole('region', { name: '已选的记忆' })).toBeNull()
  })

  it.each([
    ['ready', '已生成冲突卡和处理建议'],
    ['not-conflict', '模型认为这两条不算矛盾，卡已生成，由你决定'],
    ['none', '已生成冲突卡，暂时没有建议'],
    ['held', '这一对放回了「等你决定」，卡上是记忆梦境之前给的方案，这次没有新建议'],
  ] as const)('建了卡（%s）：留在这一页，结果行写明情况，带「去处理 ›」；点了切到处理视图、只定位这张卡', async (suggestion, text) => {
    const { nav } = setup({ raise: () => created(suggestion) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    expect(nav.get().view).toBe('library')
    expect(screen.getByRole('status')).toHaveTextContent(text)
    fireEvent.click(screen.getByRole('button', { name: '去处理 ›' }))
    expect(nav.get()).toMatchObject({ view: 'todo', decisionId: 'pd_new' })
    expect(nav.get().memoryId).toBeUndefined()
  })

  it('建了卡但随后被处理掉：写明情况，不给「去处理」', async () => {
    setup({ raise: () => ({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_new', raise: 'created-gone' }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    expect(screen.getByRole('status')).toHaveTextContent('卡片已生成，随后被处理、删掉或改判了。可以到「待处理」页看现在的样子')
    expect(screen.queryByRole('button', { name: '去处理 ›' })).toBeNull()
  })

  it('这一对已有未处理的卡：直接切到处理视图、定位那一张', async () => {
    const { nav } = setup({ raise: () => ({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_old', raise: 'existing' }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    expect(nav.get()).toMatchObject({ view: 'todo', decisionId: 'pd_old' })
  })

  it('补充说明含高危密钥：不发，写原因，仍在冲突模式', async () => {
    const { raised } = setup()
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: `矛盾在 ${critical}` } })
    await act(async () => { fireEvent.click(send()) })
    expect(raised()).toEqual([])
    expect(screen.getByRole('alert')).toHaveTextContent(/密钥/)
    expect(intentPressed('这两条互相矛盾')).toBe('true')
  })

  it.each([
    ['invalid-args', '所选的两条不能这样处理，这次没有生成卡片'],
    ['stale', '这两条刚被改过，列表已换成最新内容，可以再试'],
    ['not-found', '其中一条已经不在了，列表已换成最新内容'],
    ['ledger-incomplete', '待处理记录没读全，这次没有生成卡片，稍后再试'],
    ['ledger-ambiguous', '这一对以前有几次处理记录，说不准接着哪一次，这次没有生成卡片。改一下其中一条记忆后再试'],
    ['claimed', '这一对正在被别处处理，这次没有生成卡片，可以再试'],
    ['llm-unavailable', '拿不到当前会话的模型'],
    ['failed', '原话：failed'],
  ] as const)('失败 %s：留在这一步写原因，新项仍按下、补充说明还在', async (code, text) => {
    setup({ raise: () => failure(code) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '哪里矛盾' } })
    await act(async () => { fireEvent.click(send()) })
    expect(screen.getByRole('alert')).toHaveTextContent(text)
    expect(intentPressed('这两条互相矛盾')).toBe('true')
    expect(box()).toHaveValue('哪里矛盾')
  })

  it('停止：回到这一步、仍按下、说明还在，写「已停止等待」；立刻再发，第一次的结果迟到时不跳页、不覆盖', async () => {
    const answers: Array<(r: MemoryCommandResult) => void> = []
    const { nav, raised } = setup({ raise: () => new Promise((resolve) => { answers.push(resolve) }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '哪里矛盾' } })
    await act(async () => { fireEvent.click(send()) })
    fireEvent.click(screen.getByRole('button', { name: '停止' }))
    expect(screen.getByText('已停止等待。卡片仍可能生成，可到「待处理」页查看')).toBeInTheDocument()
    expect(intentPressed('这两条互相矛盾')).toBe('true')
    expect(box()).toHaveValue('哪里矛盾')
    await act(async () => { fireEvent.click(send()) })
    expect(raised()).toHaveLength(2)
    await act(async () => { answers[0]!({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_old', raise: 'existing' }) })
    expect(nav.get().view).toBe('library')
    expect(screen.getByRole('status')).toHaveTextContent('正在让模型看这两条……')
    await act(async () => { answers[1]!(created('none')) })
    expect(screen.getByRole('status')).toHaveTextContent('已生成冲突卡，暂时没有建议')
  })

  it('生成中点「返回列表」：回到列表并写「已停止等待」；结果迟到时不跳页', async () => {
    let answer: ((r: MemoryCommandResult) => void) | undefined
    const { nav } = setup({ raise: () => new Promise((resolve) => { answer = resolve }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
    expect(screen.getByText('已停止等待。卡片仍可能生成，可到「待处理」页查看')).toBeInTheDocument()
    await act(async () => { answer!({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_old', raise: 'existing' }) })
    expect(nav.get().view).toBe('library')
  })

  it('组件卸载后结果迟到：不跳页', async () => {
    let answer: ((r: MemoryCommandResult) => void) | undefined
    const { nav, unmount } = setup({ raise: () => new Promise((resolve) => { answer = resolve }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    unmount()
    await act(async () => { answer!({ ok: true, cmd: 'raise-conflict', decisionId: 'pd_old', raise: 'existing' }) })
    expect(nav.get().view).toBe('library')
  })

  it('锁内发现一条刚被改过：等视图换成最新内容，用新版本再发成功', async () => {
    const m2New = { ...m2, content: '端到端测试每晚跑，发版前只跑单元测试。', digest: 'sha1:m2-new', updatedAt: 999 }
    let calls = 0
    const { gateway, raised } = setup({ raise: () => (++calls === 1 ? failure('stale', { memoryIds: ['m2'] }) : created('ready')) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    // 新视图到之前只说正在换，不说已经换好
    expect(screen.queryByText('这两条刚被改过，列表已换成最新内容，可以再试')).toBeNull()
    expect(picked().getByRole('status')).toHaveTextContent('正在换成最新内容……')
    expect(send()).toHaveAttribute('aria-disabled', 'true')
    act(() => { gateway.setView('library', view([m1, m2New, m3])) })
    expect(screen.getByText('这两条刚被改过，列表已换成最新内容，可以再试')).toHaveAttribute('role', 'status')
    expect(picked().queryByText('正在换成最新内容……')).toBeNull()
    expect(intentPressed('这两条互相矛盾')).toBe('true')
    await act(async () => { fireEvent.click(send()) })
    expect(raised().at(-1)).toMatchObject({ memories: [ref(m1), ref(m2New)] })
    expect(screen.getByRole('status')).toHaveTextContent('已生成冲突卡和处理建议')
  })

  it('新视图一直没换成新版本（重写失败、或来的还是旧的）：一直只说正在换，不说已经换好', async () => {
    const { gateway } = setup({ raise: () => failure('stale', { memoryIds: ['m2'] }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    act(() => { gateway.setView('library', view([m1, m2, m3])) })
    expect(screen.queryByText('这两条刚被改过，列表已换成最新内容，可以再试')).toBeNull()
    expect(picked().getByRole('status')).toHaveTextContent('正在换成最新内容……')
    expect(send()).toHaveAttribute('aria-disabled', 'true')
  })

  it('其中一条已被删：刷新后移出那一条，回到整理模式、新项不再出现', async () => {
    const { gateway } = setup({ raise: () => failure('not-found', { memoryIds: ['m2'] }) })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    fireEvent.change(box(), { target: { value: '哪里矛盾' } })
    await act(async () => { fireEvent.click(send()) })
    expect(screen.queryByText('其中一条已经不在了，列表已换成最新内容')).toBeNull()
    expect(picked().getByRole('status')).toHaveTextContent('正在换成最新内容……')
    act(() => { gateway.setView('library', view([m1, m3])) })
    expect(screen.getByText('其中一条已经不在了，列表已换成最新内容')).toHaveAttribute('role', 'status')
    expect(picked().queryByText(m2.content)).toBeNull()
    expect(conflictIntent()).toBeNull()
    expect(screen.getByRole('button', { name: '生成整理计划' })).toBeInTheDocument()
  })
})

describe('处理所选：导航只认这一次', () => {
  it('去处理之后切范围：不再带着定位那张卡', async () => {
    const { nav } = setup({ raise: () => created('ready') })
    open(m1, m2)
    fireEvent.click(conflictIntent()!)
    await act(async () => { fireEvent.click(send()) })
    fireEvent.click(screen.getByRole('button', { name: '去处理 ›' }))
    act(() => { nav.update({ scope: { kind: 'global' } }) })
    expect(nav.get().decisionId).toBeUndefined()
  })

})
