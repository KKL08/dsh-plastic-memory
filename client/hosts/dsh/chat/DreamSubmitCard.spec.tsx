// 梦境会话里提交计划那一步的卡片：执行前写计划概要，执行后换成运行报告，没采用的写原因，读不懂的结果走通用行。
// 前面各组不给 uiConversation，结果卡留在工具行里；最后一组给了，结果卡在这一轮的末尾，内容是同一个组件。
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentType } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { DreamsReport, DreamsRunReport, MemoryCommandResult } from '../../../../src/gui/contract.ts'
import { APP, BLOG, checkups, draftItem, GLOBAL, reportResult, reviewOf, run } from '../../../dreams/test-fixtures.tsx'
import { createFakeGateway, type FakeGatewayInit } from '../../../gateway.fake.ts'
import { createNavStore, PANEL_ID } from '../../../nav.ts'
import { fakeHostContext, NOW } from '../../../test-utils.tsx'
import { libraryView, pendingView } from '../../../test-views.ts'
import { createTranslator } from '../../../i18n.tsx'
import { en, zh } from '../../../locales.ts'
import type { SessionListState } from '../host.ts'
import { DREAM_TURN_KEY, dreamTurnDefinition, type DreamTurnData } from './dream-turn.ts'
import { registerChatCards, type SessionToolViewProps, type TurnTailProps } from './index.tsx'

const SESSION = 'plastic-dream-pd_run1-1'
const names = { m1: '包管理', m2: '提交信息' }
type Session = NonNullable<DreamsRunReport['investigation']>['sessions'][number]
const session = (o: Partial<Session> = {}): Session => ({ sessionId: SESSION, state: 'executed', at: NOW, note: '按最近的对话改了一条。', ...o })
const dream = (sessions: Session[] = [session()], o: Partial<DreamsRunReport> = {}) =>
  run({ names, investigation: { sessions, kept: [], rejected: [] }, changes: [{ op: 'op1', memoryId: 'm1', kind: 'edit', isUndoable: true }], ...o })

const plan = {
  outcome: 'changes', note: '核对了两条部署的记忆。',
  items: [
    { action: 'refine', memory: 'm1' }, { action: 'refine', memory: 'm2' }, { action: 'correct', memory: 'm3' }, { action: 'create' }, { action: 'corroborate' },
    { action: 'suggest-merge' }, { action: 'suggest-promote' }, { action: 'keep' }, { action: 'keep' },
  ],
}
const SUBMITTED = JSON.stringify({ status: 'submitted', message: '给模型看的话' })
const rejectedText = (errors: object[]) => JSON.stringify({ status: 'rejected', errors, message: '给模型看的话' })

const sessions = (cwd?: string): SessionListState =>
  ({ ids: cwd === undefined ? [] : [SESSION], byId: cwd === undefined ? {} : { [SESSION]: { id: SESSION, displayTitle: '', running: false, cwd, updatedAt: 1, retainedBy: {} } }, phase: 'ready' })

const result = (text: string, { args = plan, isError = false }: { args?: unknown; isError?: boolean } = {}): SessionToolViewProps => ({
  toolName: 'dream_submit', sessionId: SESSION, phase: 'result', useDisclosure: () => ({ expanded: false, toggle: () => {} }),
  block: { kind: 'tool-result', call: { name: 'dream_submit', argsRaw: typeof args === 'string' ? args : JSON.stringify(args) }, content: [{ type: 'text', text }], isError },
  useSessions: selector => selector(sessions('/state/dreams-workspace')),
  useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
})

const RESTORED = { restored: 1, created: 0, changedAfter: 0, skipped: 0, skippedItems: [] }

/** 按注册出来的插槽组件渲染；report 是报告命令的回复。 */
function show(cards: SessionToolViewProps | SessionToolViewProps[], report: MemoryCommandResult | (() => MemoryCommandResult | Promise<MemoryCommandResult>) = reportResult([dream()]), { locale = 'zh', views = {}, tails, hasSlot = true }: { locale?: 'zh' | 'en'; views?: FakeGatewayInit['views']; tails?: Array<DreamTurnData | undefined>; hasSlot?: boolean } = {}) {
  const registered = new Map<string | undefined, ComponentType<SessionToolViewProps>>()
  let Tail: ComponentType<TurnTailProps> | undefined
  const t = createTranslator(locale === 'en' ? en : zh) as (key: string) => string
  const ctx = fakeHostContext({
    locale: { register: () => () => {}, bind: () => t, getSnapshot: () => 0, subscribe: () => () => {} },
    ...(tails === undefined ? {} : { uiConversation: { events: { register: () => () => {} } } }),
    slots: {
      // 宿主没有声明的插槽，回调不执行
      inject: (name, fn) => { if (hasSlot || name !== 'conversation.chat.turnTail') fn(); return () => {} },
      register: (options, component) => {
        if (options.name === 'tool.call.toolview') registered.set(options.key, component as ComponentType<SessionToolViewProps>)
        if (options.id === 'plastic-memory-dream') Tail = component as ComponentType<TurnTailProps>
        return () => {}
      },
    },
  })
  const nav = createNavStore()
  const open = vi.fn<(id: string) => void>()
  nav.provide('session', open)
  const gateway = createFakeGateway({
    views: { checkups: checkups(), ...views },
    respond: (command) => {
      if (command.cmd === 'dreams-report') return typeof report === 'function' ? report() : report
      return { ok: true, cmd: command.cmd, ...(command.cmd === 'restore-dreams-run' ? { dreamsRestore: RESTORED } : {}) }
    },
  })
  registerChatCards(ctx, nav, () => gateway)
  const Card = registered.get('dream_submit')!
  const list = Array.isArray(cards) ? cards : [cards]
  const element = <>{list.map((props, i) => <div key={i} data-testid={`card-${i}`}><Card {...props} /></div>)}{tails?.map((data, i) => (
    <div key={`tail-${i}`} data-testid={`tail-${i}`}>
      {Tail === undefined ? null : (
        <Tail
          sessionId={SESSION} seq={10} useSessions={selector => selector(sessions())} useResource={() => ({ status: 'none', value: undefined, failure: undefined })}
          turn={{ end: { seq: 20 }, data: { source: key => ({ getSnapshot: () => (key === DREAM_TURN_KEY ? data as never : undefined), subscribe: () => () => {} }) } }}
        />
      )}
    </div>
  ))}</>
  return { ...render(element), ctx, nav, open, gateway, reports: () => gateway.executed.filter(e => e.command.cmd === 'dreams-report') }
}
const card = (i = 0) => screen.getByTestId(`card-${i}`)
const settle = () => act(async () => {})

describe('等待执行', () => {
  for (const state of ['running', 'submitted']) {
    it(`这场会话的状态是 ${state}：写结论、计划概要，说明提交没有改记忆，不出报告`, async () => {
      const { reports } = show(result(SUBMITTED), reportResult([dream([session({ state })], { state: 'running' })]))
      await settle()
      expect(within(card()).getByRole('heading')).toHaveTextContent('已提交，等待执行')
      expect(card()).toHaveTextContent('核对了两条部署的记忆。')
      expect(card()).toHaveTextContent('计划：补充 2 条记忆 · 纠正 1 条记忆 · 新建 1 条记忆 · 给 1 条记忆补出处 · 建议合并 1 处 · 建议把 1 条记忆提升为全局 · 2 处看过，不用改')
      expect(card()).toHaveTextContent('提交这一步没有改任何记忆，执行完会在这里显示结果。')
      expect(card()).not.toHaveTextContent('包管理')
      expect(card()).not.toHaveTextContent('给模型看的话')
      expect(reports()).toEqual([{ sessionId: SESSION, command: { cmd: 'dreams-report', scope: { kind: 'all' } } }])
    })
  }

  it('计划里一项都没有：写没有要改的记忆', async () => {
    show(result(SUBMITTED, { args: { outcome: 'no-change', note: '都还准确。', items: [] } }), reportResult([dream([session({ state: 'submitted' })])]))
    await settle()
    expect(card()).toHaveTextContent('计划：没有要改的记忆')
  })

  it('结论里的疑似密钥遮掉', async () => {
    show(result(SUBMITTED, { args: { ...plan, note: 'password=hunter2hunter2' } }), reportResult([dream([session({ state: 'submitted' })])]))
    await settle()
    expect(card()).not.toHaveTextContent('hunter2hunter2')
  })

  const unread: Array<[string, MemoryCommandResult]> = [
    ['命令没做成', reportResult('failed')], ['账本读不出', reportResult('unreadable')], ['报告里没有这场会话', reportResult([dream([session({ sessionId: 'other' })])])],
  ]
  for (const [name, report] of unread) {
    it(`${name}：标题写已提交，说读不到结果`, async () => {
      show(result(SUBMITTED), report)
      await settle()
      expect(within(card()).getByRole('heading')).toHaveTextContent(/^已提交$/)
      expect(card()).toHaveTextContent('提交这一步没有改任何记忆。现在读不到执行结果。')
      expect(card()).not.toHaveTextContent('包管理')
    })
  }
})

describe('读取执行结果', () => {
  it('报告还没回来：只写已提交和正在读取，不说在等待执行', async () => {
    show(result(SUBMITTED), () => new Promise(() => {}))
    await settle()
    expect(within(card()).getByRole('heading')).toHaveTextContent(/^已提交$/)
    expect(card()).toHaveTextContent('正在读取执行结果…')
    expect(card()).not.toHaveTextContent('执行完会在这里显示结果')
  })

  it('三份视图陆续读到：都有着落才取，只取一次；读失败的不挡', async () => {
    const { gateway, reports } = show(result(SUBMITTED), undefined, { views: { checkups: { status: 'loading' }, pending: { status: 'loading' }, library: { status: 'loading' } } })
    await settle()
    act(() => { gateway.setView('checkups', checkups()) })
    await settle()
    act(() => { gateway.setView('pending', pendingView()) })
    await settle()
    expect(reports()).toHaveLength(0)
    expect(card()).toHaveTextContent('正在读取执行结果…')
    act(() => { gateway.setView('library', { status: 'error', message: 'x' }) })
    await waitFor(() => { expect(card()).toHaveTextContent('整理结果') })
    expect(reports()).toHaveLength(1)
  })
})

describe('执行之后', () => {
  it('读屏播报换成了结果：播报区一直在，只念标题', async () => {
    let report = reportResult([dream([session({ state: 'submitted' })], { state: 'running' })])
    const { gateway } = show(result(SUBMITTED), () => report)
    await settle()
    const status = within(card()).getByRole('status')
    expect(status).toHaveTextContent(/^已提交，等待执行$/)
    report = reportResult([dream()])
    act(() => { gateway.setView('checkups', { ...checkups(), generatedAt: NOW + 1 }) })
    await waitFor(() => { expect(status).toHaveTextContent(/^整理结果$/) })
    expect(status).toBeInTheDocument()
  })

  it('别的项目的还原、同一范围里另一串的撤回都不出现；这一串的照常', async () => {
    const report = reportResult([dream([session()], { chain: 'c1' })])
    if (!report.ok || report.dreamsReport?.status !== 'ready') throw new Error('夹具')
    const withRestores = (chain: string): MemoryCommandResult => ({ ...report, dreamsReport: {
      ...report.dreamsReport as Extract<DreamsReport, { status: 'ready' }>,
      interruptedRestores: [{ scope: BLOG, startedAt: NOW }], runningRestores: [{ scope: GLOBAL, doing: 'restore' }], interruptedUndos: [{ scope: BLOG, startedAt: NOW }],
      restoreUndos: [{ scope: APP, chain, restoredAt: NOW }],
    } })
    const { unmount } = show(result(SUBMITTED), withRestores('c2'))
    await waitFor(() => { expect(card()).toHaveTextContent('整理结果') })
    for (const text of ['上次还原没做完', '正在还原…', '上次撤回没做完', '撤回这次还原']) expect(within(card()).getByRole('region')).not.toHaveTextContent(text)
    unmount()
    show(result(SUBMITTED), withRestores('c1'))
    expect(await within(card()).findByRole('button', { name: '撤回这次还原' })).toBeInTheDocument()
  })

  it('在卡片里还原：还原的是这一串，做成后重取报告', async () => {
    const { gateway, reports } = show(result(SUBMITTED), reportResult([dream([session()], { chain: 'c1', isRestorable: true })]))
    fireEvent.click(await within(card()).findByRole('button', { name: '还原到这次运行之前' }))
    const dialog = await screen.findByRole('dialog')
    expect(reports()).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('button', { name: '还原' }))
    await waitFor(() => { expect(reports()).toHaveLength(2) })
    expect(gateway.executed.map(e => e.command).filter(c => c.cmd === 'restore-dreams-run')).toEqual([
      { cmd: 'restore-dreams-run', scope: APP, chain: 'c1', preview: true }, { cmd: 'restore-dreams-run', scope: APP, chain: 'c1' },
    ])
  })

  it('显示运行报告：结论、改动；就在这场会话里，不出「查看过程」；别的运行不混进来', async () => {
    show(result(SUBMITTED), reportResult([dream(), run({ entryId: 'pd_other', scope: GLOBAL, names: { x: '无关的记忆' }, changes: [{ op: 'o', memoryId: 'x', kind: 'edit', isUndoable: true }] })]))
    await waitFor(() => { expect(card()).toHaveTextContent('按最近的对话改了一条。') })
    expect(within(card()).getByRole('heading')).toHaveTextContent('整理结果')
    expect(card()).toHaveTextContent('「包管理」')
    expect(card()).not.toHaveTextContent('等待执行')
    expect(card()).not.toHaveTextContent('查看过程')
    expect(card().querySelectorAll('.pm-dreams-run-item')).toHaveLength(1)
  })

  it('同一次运行开了两场：另一场照样能打开', async () => {
    const { open } = show(result(SUBMITTED), reportResult([dream([session(), session({ sessionId: 'plastic-dream-pd_run1-2', note: '补上了缺口。' })])]))
    const entry = await within(card()).findByRole('button', { name: '查看过程 ›' })
    expect(entry).toHaveAccessibleDescription('第 2 场会话')
    fireEvent.click(entry)
    expect(open).toHaveBeenCalledWith('plastic-dream-pd_run1-2')
  })

  it('同一串的几次运行合成一份，和记忆页一样', async () => {
    show(result(SUBMITTED), reportResult([
      dream([session()], { chain: 'c1' }),
      dream([session({ sessionId: 's2', note: '接着看完了。' })], { chain: 'c1', entryId: 'pd_run2', at: NOW, changes: [{ op: 'op2', memoryId: 'm2', kind: 'edit', isUndoable: true }] }),
    ]))
    await waitFor(() => { expect(card()).toHaveTextContent('接着看完了。') })
    expect(card()).toHaveTextContent('「包管理」')
    expect(card()).toHaveTextContent('「提交信息」')
  })

  it('中途停下的也给报告，写停在哪一步', async () => {
    show(result(SUBMITTED), reportResult([dream([session({ state: 'stopped', reason: 'submitted' })], { state: 'partial' })]))
    await waitFor(() => { expect(card()).toHaveTextContent('梦境看完后中途停下，结论里的改动可能没有全部写入。') })
  })

  it('开着会话时，视图重写就重取，换成结果；不自己轮询', async () => {
    let report = reportResult([dream([session({ state: 'submitted' })], { state: 'running' })])
    const { gateway, reports } = show(result(SUBMITTED), () => report)
    await settle()
    expect(card()).toHaveTextContent('等待执行')
    report = reportResult([dream()])
    act(() => { gateway.setView('checkups', { ...checkups(), generatedAt: NOW + 1 }) })
    await waitFor(() => { expect(card()).toHaveTextContent('整理结果') })
    expect(reports()).toHaveLength(2)
    act(() => { gateway.setView('pending', { ...pendingView(), generatedAt: NOW + 2 }) })
    await settle()
    expect(reports()).toHaveLength(3)
    act(() => { gateway.setView('library', { ...libraryView(), generatedAt: NOW + 3 }) })
    await settle()
    expect(reports()).toHaveLength(4)
  })

  it('会话释放后不在会话列表里：照样取得到结果', async () => {
    show({ ...result(SUBMITTED), useSessions: selector => selector(sessions()) })
    await waitFor(() => { expect(card()).toHaveTextContent('整理结果') })
  })

  it('「有 N 份稿等你看」打开记忆页待处理里的「建议关注」', async () => {
    const { nav, ctx } = show(result(SUBMITTED), reportResult([dream([session()], { review: reviewOf([draftItem()]) })]))
    fireEvent.click(await within(card()).findByRole('button', { name: '有 1 份稿等你看' }))
    expect(nav.get()).toEqual({ view: 'todo', scope: APP, level: 'advice' })
    expect(ctx.layout.selectPanel).toHaveBeenCalledWith(PANEL_ID)
  })
})

describe('没有采用的计划', () => {
  it('按原因代码写，带上是哪一种改动；给模型的话不显示，也不取报告', async () => {
    const { reports } = show(result(rejectedText([{ index: 0, code: 'not-read' }, { index: 5, code: 'duplicate-target' }, { code: 'malformed', detail: 'items.3.memory' }, { index: 9, code: 'later-code' }]), { args: { ...plan, items: [...plan.items, { action: 'mystery' }] } }))
    await settle()
    expect(within(card()).getByRole('heading')).toHaveTextContent('这份计划没有采用')
    expect(card()).toHaveTextContent('没有改任何记忆，原因如下：')
    expect(within(card()).getAllByRole('listitem').map(li => [...li.children].map(e => e.textContent))).toEqual([
      ['补充一条记忆', '还没有读完相关的记忆和对话。'],
      ['合并几条记忆', '这次对同一条记忆提了不止一处改动。'],
      ['给出的内容格式不对，或者一次提的改动太多。'],
      ['整理一条记忆', '因为别的原因没有写下。'],
    ])
    for (const hidden of ['给模型看的话', 'items.3.memory', 'later-code']) expect(card()).not.toHaveTextContent(hidden)
    expect(reports()).toEqual([])
  })

  it('参数读不出来也写得出原因', async () => {
    show(result(rejectedText([{ index: 0, code: 'locked' }]), { args: '{"items":' }))
    await settle()
    expect(within(card()).getByRole('listitem')).toHaveTextContent('记忆上了锁，记忆梦境不改上锁的记忆。')
  })
})

it('先没采用、后收下：两张卡片各写各的', async () => {
  show([result(rejectedText([{ index: 0, code: 'not-read' }])), result(SUBMITTED)])
  await waitFor(() => { expect(card(1)).toHaveTextContent('整理结果') })
  expect(card(0)).toHaveTextContent('这份计划没有采用')
  expect(card(0)).not.toHaveTextContent('按最近的对话改了一条。')
  expect(card(1)).not.toHaveTextContent('没有采用')
})

describe('读不懂的走通用行，不取报告', () => {
  const base = result(SUBMITTED)
  const { block: _block, phase: _phase, ...common } = base as Extract<SessionToolViewProps, { phase: 'result' }>
  const cases: Array<[string, SessionToolViewProps]> = [
    ['不是 JSON', result('计划已封存')], ['状态不认识', result('{"status":"later","message":""}')], ['调用失败', result(SUBMITTED, { isError: true })],
    ['还在跑', { ...common, phase: 'start', block: { argsRaw: JSON.stringify(plan) } }], ['准备中', { ...common, phase: 'preparing', block: undefined }],
  ]
  for (const [name, props] of cases) {
    it(name, async () => {
      const { container, reports } = show(props)
      await settle()
      expect(container.querySelector('.pm-tr')).toBeInTheDocument()
      expect(within(card()).queryByRole('heading')).toBeNull()
      expect(reports()).toEqual([])
    })
  }
})

it('英文界面', async () => {
  show([result(rejectedText([{ index: 0, code: 'not-read' }])), result(SUBMITTED)], reportResult([dream([session({ state: 'submitted' })])]), { locale: 'en' })
  await settle()
  expect(card(0)).toHaveTextContent('This plan wasn’t used')
  expect(card(0)).toHaveTextContent("Add to a memoryThe related memories and chats hadn't all been read.")
  expect(card(1)).toHaveTextContent('Submitted, waiting to run')
  expect(card(1)).toHaveTextContent('Plan: add to memories: 2 · correct: 1 · create: 1 · add sources: 1 · suggest merging: 1 · suggest making global: 1 · no change needed: 2')
  expect(card(1)).toHaveTextContent('Submitting the plan didn’t change any memories. The results will show here once it has run.')
})

describe('结果卡在这一轮的末尾', () => {
  type Ev = Parameters<typeof dreamTurnDefinition.match>[0]
  const start = (turn: number, seq: number): Ev => ({ type: 'turn/start', seq, time: NOW, data: { turn } })
  const call = (turn: number, seq: number, callId: string, name = 'dream_submit', args: object = plan): Ev => ({ type: 'tool/call', seq, time: NOW, data: { turn, callId, name, arguments: JSON.stringify(args) } })
  const answer = (turn: number, seq: number, callId: string, text: string, { isError = false, surfaceOp = 'append' } = {}): Ev =>
    ({ type: 'tool/result', seq, time: NOW, surfaceOp, data: { turn, message: { isError, content: [{ type: 'text', text }], source: { callId } } } })
  /** 把一轮事件喂给 Definition，得到挂在这一轮上的数据（宿主引擎做的事）。 */
  function dataOf(turn: number, events: Ev[]): DreamTurnData | undefined {
    let state: ReturnType<typeof dreamTurnDefinition.start> | undefined
    for (const event of events) {
      const match = dreamTurnDefinition.match(event)
      if (match?.id !== String(turn)) continue
      state = match.role === 'start' ? dreamTurnDefinition.start({}, { event }) : dreamTurnDefinition.update({ state: state! }, { event })
    }
    return dreamTurnDefinition.buildLocationData({ state }, 'turn', null)?.value
  }
  const NOT_READ = rejectedText([{ index: 0, code: 'not-read' }])
  const tail = (i = 0) => screen.getByTestId(`tail-${i}`)

  it('执行完：末尾就是整理结果，工具行里不再出一份，报告只取一次', async () => {
    const { reports } = show(result(SUBMITTED), undefined, { tails: [dataOf(1, [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', SUBMITTED)])] })
    await waitFor(() => { expect(tail()).toHaveTextContent('整理结果') })
    expect(tail()).toHaveTextContent('按最近的对话改了一条。')
    expect(within(card()).queryByRole('heading')).toBeNull()
    expect(card()).not.toHaveTextContent('按最近的对话改了一条。')
    expect(card().querySelector('.pm-tr-summary')).toHaveTextContent('已提交整理计划，见下面的卡片')
    expect(reports()).toHaveLength(1)
  })

  it('宿主没有末尾这个位置：卡片留在工具行里', async () => {
    show(result(SUBMITTED), undefined, { tails: [], hasSlot: false })
    await waitFor(() => { expect(card()).toHaveTextContent('整理结果') })
  })

  it('还没执行：末尾写已提交和计划概要', async () => {
    show(result(SUBMITTED), reportResult([dream([session({ state: 'submitted' })], { state: 'running' })]), { tails: [dataOf(1, [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', SUBMITTED)])] })
    await waitFor(() => { expect(tail()).toHaveTextContent('已提交，等待执行') })
    expect(tail()).toHaveTextContent('核对了两条部署的记忆。')
    expect(tail()).toHaveTextContent('计划：补充 2 条记忆')
  })

  it('先没采用、后收下：原因留在工具行里，末尾只有收下的那份', async () => {
    const events = [start(1, 1), call(1, 2, 'c1', 'dream_submit', { items: [] }), answer(1, 3, 'c1', NOT_READ), call(1, 4, 'c2'), answer(1, 5, 'c2', SUBMITTED)]
    show([result(NOT_READ), result(SUBMITTED)], undefined, { tails: [dataOf(1, events)] })
    await waitFor(() => { expect(tail()).toHaveTextContent('整理结果') })
    expect(card(0)).toHaveTextContent('这份计划没有采用')
    expect(tail()).not.toHaveTextContent('没有采用')
  })

  it('用户接着发言是新的一轮，那一轮的末尾没有卡片；结果卡留在提交计划的那一轮', async () => {
    const events = [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', SUBMITTED), start(2, 5), call(2, 6, 'c2', 'dream_read_memory', { memory: 'm1' }), answer(2, 7, 'c2', '…')]
    show([], undefined, { tails: [dataOf(1, events), dataOf(2, events)] })
    await waitFor(() => { expect(tail(0)).toHaveTextContent('整理结果') })
    expect(tail(1)).toBeEmptyDOMElement()
  })

  const none: Array<[string, Ev[]]> = [
    ['没有提交', [start(1, 1)]], ['还没有回复', [start(1, 1), call(1, 2, 'c1')]], ['没采用', [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', NOT_READ)]],
    ['调用失败', [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', SUBMITTED, { isError: true })]], ['别的工具', [start(1, 1), call(1, 2, 'c1', 'bash'), answer(1, 3, 'c1', SUBMITTED)]],
    ['压缩后的副本', [start(1, 1), call(1, 2, 'c1'), answer(1, 3, 'c1', SUBMITTED, { surfaceOp: 'replace' })]],
  ]
  for (const [name, events] of none) it(`${name}：末尾什么都不出`, () => { expect(dataOf(1, events)).toBeUndefined() })
})
