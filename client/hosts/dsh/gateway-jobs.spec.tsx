// 页面网关等任务结果：通道回 pending 之后用 await-job 接着取，最后把原命令的结果当作这次的结果交出去。
// 宿主是假的（连接通道、借会话执行命令、文件读取），网关是真的；要等重试间隔的用例用假计时器推进。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook, waitFor } from '@testing-library/react'
import { GUI_VIEW_VERSION, MEMORY_RPC_PING, memoryCommandResultSchema, type MemoryCommand, type MemoryCommandResult, type PendingView } from '../../../src/gui/contract.ts'
import * as deletionsModule from '../../deletions.ts'
import { OWN_CHANNEL_ONLY, type MemoryGateway } from '../../gateway.ts'
import { createHostGateway, fileAddress, MEMORY_ROOT_KEY } from './gateway-dsh.ts'
import type { CommandExecution, RemoteResult, ResourceSnapshot, SessionListState, WorkspaceFileStat } from './host.ts'
import { fakeHostContext } from '../../test-utils.tsx'
import { pendingView } from '../../test-views.ts'

// 删除状态的记录按调用数断言：同一条记两次，状态上看不出来。对真实模块挂 spy，照常走真实实现
let records = 0
beforeEach(() => {
  const create = deletionsModule.createDeletionStore
  vi.spyOn(deletionsModule, 'createDeletionStore').mockImplementation(() => {
    const store = create()
    const record = store.record
    return { ...store, record: (...args: Parameters<typeof record>) => { records++; record(...args) } }
  })
})

type Call = (channel: string, endpoint: string, payload: unknown) => Promise<RemoteResult<unknown>>

const SESSIONS: SessionListState = { ids: ['s1'], byId: { s1: { id: 's1', displayTitle: 's1', running: false, cwd: '/w/app', updatedAt: 0, retainedBy: { mainView: 1 } } }, phase: 'ready' }
const layer = { kind: 'workspace', workspacePath: '/w/app' } as const
const pendingPath = '/h/memories/.state/gui/pending.json'
const amberView: PendingView = pendingView({ dot: 'amber' })
const CLAIM = 'await-job {"jobId":"job_1"}'

/** 一次通道回应：命令处理器的结果。 */
const reply = (r: object): RemoteResult<unknown> => ({ ok: true, value: { result: { kind: (r as { ok?: boolean }).ok === true ? 'success' : 'error', text: JSON.stringify(r) } } })
const pending = (cmd: string, jobId = 'job_1') => reply({ ok: false, cmd, code: 'pending', jobId })
const envelope = (result: MemoryCommandResult) => reply({ ok: true, cmd: 'await-job', result })
const claimFailure: RemoteResult<unknown> = { ok: false, error: { code: 'plastic-memory/unavailable', message: 'memory command is not ready' } }

/** 一次请求的结局：一个回应、抛出的错，或由测试决定何时给出的回应（held）。 */
type Held = (() => Promise<RemoteResult<unknown>>) & { isHeld: true }
type Step = RemoteResult<unknown> | Error | Held
const isHeld = (f: object): f is Held => (f as Partial<Held>).isHeld === true

/**
 * 假宿主：通道上首个请求回 first（或按原文回），之后的 await-job 按 steps 依次回（或按原文回）；
 * 借会话执行命令按 viaCommand 回（缺省不该被调用）。视图文件按 files 回，资源版本固定在 v1：挂着的视图只会因读取触发而重读。
 */
function setup(first: Step | ((input: string) => Step), steps: Step[] | ((input: string) => Step) = [], options: { colonHost?: boolean; hasChannel?: boolean; viaCommand?: () => Promise<RemoteResult<CommandExecution | undefined>> } = {}) {
  const claims: string[] = []
  const inputs: string[] = []
  const files: Record<string, string> = { [pendingPath]: JSON.stringify(amberView) }
  const resolve = async (step: Step) => {
    if (step instanceof Error) throw step
    return typeof step === 'function' ? await step() : step
  }
  const call = vi.fn<Call>(async (_channel, endpoint, payload) => {
    if (endpoint === MEMORY_RPC_PING) return { ok: true, value: { ok: true } }
    const { input } = payload as { sessionId: string; input: string }
    inputs.push(input)
    if (input.startsWith('await-job')) {
      claims.push(input)
      return await resolve(typeof steps === 'function' ? steps(input) : steps.shift()!)
    }
    return await resolve(typeof first === 'function' && !isHeld(first) ? first(input) : first as Step)
  })
  const execute = vi.fn(options.viaCommand ?? (async () => ({ ok: false as const, error: { code: 'x', message: '不该借会话执行' } })))
  const read = vi.fn(async (_sid: string, path: string) => files[path] === undefined
    ? { ok: false as const, error: { code: 'workspace-file/not-found', message: path } }
    : { ok: true as const, value: { absolutePath: path, version: 'v1', text: files[path]! } })
  const resources: Record<string, ResourceSnapshot<WorkspaceFileStat>> = {
    [fileAddress('s1', pendingPath)]: { status: 'live', value: { absolutePath: pendingPath, version: 'v1' }, failure: undefined },
  }
  // 网关登记的清理函数：执行它们相当于网关卸载
  const disposers: Array<() => void> = []
  const hostRead = options.colonHost ? vi.fn((sid: string, location: { path: string }) => read(sid, location.path)) : read
  const ctx = fakeHostContext({
    remote: { commands: { execute }, workspaceFiles: { read: hostRead } },
    ...(options.hasChannel === false ? {} : { connection: { rpc: { call } } }),
    effect: (fn: () => (() => void) | void) => { const dispose = fn(); if (dispose !== undefined) disposers.push(dispose) },
  } as Parameters<typeof fakeHostContext>[0])
  const gateway = createHostGateway(options.colonHost ? { ...ctx, get: name => ctx.get(name.replaceAll(':', '.')) } : ctx)({
    useSessions: <S,>(selector: (s: SessionListState) => S) => selector(SESSIONS),
    useResource: (address: string) => resources[address] ?? { status: 'none' as const, value: undefined, failure: undefined },
  })
  const viewReads = () => read.mock.calls.filter(([, path]) => path === pendingPath).length
  return { gateway, claims, inputs, execute, files, viewReads, hostRead, call, unload: () => { for (const dispose of disposers) dispose() } }
}

/** 一个由测试放行的回应。 */
function held() {
  let release!: (r: RemoteResult<unknown>) => void
  const promise = new Promise<RemoteResult<unknown>>((r) => { release = r })
  const step: Held = Object.assign(() => promise, { isHeld: true as const })
  return { step, release }
}

/** 挂上待处理视图，等第一次读完。 */
async function mountPending(gateway: MemoryGateway) {
  const mounted = renderHook(() => gateway.useView(gateway.useSession(undefined), 'pending'))
  await waitFor(() => { expect(mounted.result.current).toEqual({ status: 'ready', data: amberView }) })
  return mounted
}

/** 让已经排上的渲染和读取都走完：之后读的次数不再变。 */
async function drain() {
  await act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })
}

/** 用假计时器跑完一条命令（领取失败之间要隔一段时间）。 */
async function runWithClock(gateway: MemoryGateway, command: MemoryCommand) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const running = gateway.execute('s1', command)
  await vi.runAllTimersAsync()
  return await running
}

const forget: MemoryCommand = { cmd: 'forget', memoryId: 'm1', layer }
const base = { updatedAt: 1, digest: 'sha1:x' }
const RAISE: MemoryCommand = { cmd: 'raise-conflict', memories: [{ memoryId: 'm1', base, layer }, { memoryId: 'm2', base, layer }] }

beforeEach(() => { records = 0 })

describe('通道回 pending 之后接着等', () => {
  it('取得到 remote:workspaceFiles 时，首次读取和任务完成后重读待处理视图都传 { path }', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = setup(pending('forget'), [envelope({ ok: true, cmd: 'forget' })], { colonHost: true })
    await mountPending(s.gateway)
    expect(await s.gateway.execute('s1', forget)).toEqual({ ok: true, cmd: 'forget' })
    await waitFor(() => { expect(s.viewReads()).toBe(2) })
    const args = ['s1', { path: pendingPath }, {}]
    expect(s.hostRead.mock.calls).toEqual([args, args])
  })

  it('pending → 两轮 await-job 还在做 → 结果：只交一次原结果，删除状态记在原命令上，挂着的视图只多读一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = setup(pending('forget'), [pending('await-job'), pending('await-job'), envelope({ ok: true, cmd: 'forget' })])
    await mountPending(s.gateway)
    const deletions = renderHook(() => s.gateway.useDeletions())
    const before = s.viewReads()
    // 不包在 act 里：读取通知隔开发出时各自触发一次渲染、一次读，多通知一次就会多读一次
    expect(await s.gateway.execute('s1', forget)).toEqual({ ok: true, cmd: 'forget' })
    expect(s.claims).toEqual([CLAIM, CLAIM, CLAIM])
    await waitFor(() => { expect(deletions.result.current.of('m1', layer)).toBe('soft') })
    await waitFor(() => { expect(s.viewReads()).toBe(before + 1) })
    await drain()
    expect(s.viewReads()).toBe(before + 1)
    expect(records).toBe(1)
    expect(s.execute).not.toHaveBeenCalled()
  })

  it('原结果是失败：照原样交出，不记删除，也不因此重读视图', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const failed: MemoryCommandResult = { ok: false, cmd: 'forget', code: 'failed', detail: '磁盘满了' }
    const s = setup(pending('forget'), [envelope(failed)])
    await mountPending(s.gateway)
    const deletions = renderHook(() => s.gateway.useDeletions())
    const before = s.viewReads()
    let result: unknown
    await act(async () => { result = await s.gateway.execute('s1', forget) })
    expect(result).toEqual(failed)
    expect(deletions.result.current.of('m1', layer)).toBeUndefined()
    expect(s.viewReads()).toBe(before)
  })

  it('改指令文件那一句、「这两条互相矛盾」：收到 pending 时不触发失败后重读，拿到最终结果才触发一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const commands: MemoryCommand[] = [
      { cmd: 'prepare-rule-edit', decisionId: 'd1', suggestionId: 'sg1' },
      { cmd: 'apply-rule-edit', credentialId: 'k1' },
      RAISE,
    ]
    for (const command of commands) {
      const claim = held()
      const s = setup(pending(command.cmd), [claim.step])
      const mounted = await mountPending(s.gateway)
      const before = s.viewReads()
      records = 0
      let isBack = false
      const running = s.gateway.execute('s1', command).then((r) => { isBack = true; return r })
      await waitFor(() => { expect(s.claims).toHaveLength(1) })
      expect(isBack).toBe(false)
      expect(s.viewReads()).toBe(before)
      claim.release(envelope({ ok: false, cmd: command.cmd, code: 'claimed' }))
      expect(await running).toMatchObject({ ok: false, cmd: command.cmd, code: 'claimed' })
      await waitFor(() => { expect(s.viewReads()).toBe(before + 1) })
      await drain()
      expect(s.viewReads()).toBe(before + 1)
      expect(records).toBe(1)
      mounted.unmount()
    }
  })

  it('info、refresh-views、model-info 也先 pending 后拿到结果：根路径、刷新后的视图、模型名都照常', async () => {
    const info = { ok: true, cmd: 'info', info: { memoryRoot: '/h/memories', viewDir: '/h/memories/.state/gui', views: { pending: '', health: '', library: '', deleted: '' }, version: GUI_VIEW_VERSION } } as const
    // 每条命令一个凭据，领取时按凭据回各自的原结果
    const results: Record<string, MemoryCommandResult> = {
      'job_info': info,
      'job_refresh-views': { ok: true, cmd: 'refresh-views' },
      'job_model-info': { ok: true, cmd: 'model-info', model: 'deepseek-flash' },
    }
    const jobOf = (input: string) => (JSON.parse(input.slice('await-job '.length)) as { jobId: string }).jobId
    const s = setup(input => pending(input.split(' ')[0]!, `job_${input.split(' ')[0]}`), input => envelope(results[jobOf(input)]!))
    const view = renderHook(() => s.gateway.useView(s.gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(view.result.current).toEqual({ status: 'ready', data: amberView }) })
    expect(localStorage.getItem(MEMORY_ROOT_KEY)).toBe('/h/memories')
    expect(s.inputs.filter(i => i === 'refresh-views')).toHaveLength(1)
    const model = renderHook(() => s.gateway.useModel(s.gateway.useSession(undefined)))
    await waitFor(() => { expect(model.result.current).toEqual({ status: 'ready', model: 'deepseek-flash' }) })
    expect(s.claims.map(jobOf)).toEqual(['job_info', 'job_refresh-views', 'job_model-info'])
  })
})

describe('领取本身没成', () => {
  it('失败两次后恢复：拿到原结果', async () => {
    const s = setup(pending('forget'), [new TypeError('Failed to fetch'), claimFailure, envelope({ ok: true, cmd: 'forget' })])
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: true, cmd: 'forget' })
    expect(s.claims).toHaveLength(3)
  })

  it('有效的 pending 把连续失败数清零：失败、pending、失败、pending、失败、结果能走完', async () => {
    const s = setup(pending('forget'), [claimFailure, pending('await-job'), new TypeError('Failed to fetch'), pending('await-job'), claimFailure, envelope({ ok: true, cmd: 'forget' })])
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: true, cmd: 'forget' })
    expect(s.claims).toHaveLength(6)
  })

  it('连续三次失败：给出 outcome-unknown，不再取，也不借会话重发', async () => {
    const s = setup(pending('forget'), [claimFailure, new TypeError('Failed to fetch'), claimFailure, envelope({ ok: true, cmd: 'forget' })])
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.claims).toHaveLength(3)
    expect(s.inputs.filter(i => i.startsWith('forget'))).toHaveLength(1)
    expect(s.execute).not.toHaveBeenCalled()
  })

  it('两次领取之间隔两秒', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const s = setup(pending('forget'), [claimFailure, envelope({ ok: true, cmd: 'forget' })])
    const running = s.gateway.execute('s1', forget)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(s.claims).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(await running).toEqual({ ok: true, cmd: 'forget' })
    expect(s.claims).toHaveLength(2)
  })

  it('领取回了「会话正忙」这类什么都没执行的失败：按领取失败计数，交出的结果不带「没有执行」', async () => {
    const busy: RemoteResult<unknown> = { ok: false, error: { code: 'session/agent-busy', message: 'agent is running' } }
    const s = setup(pending('forget'), [busy, busy, busy])
    const result = await runWithClock(s.gateway, forget)
    expect(result).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(result).not.toHaveProperty('notRun')
  })

  it('凭据查不到、pending 缺凭据、取到的回应缺原结果：有限几步内给出 outcome-unknown', async () => {
    const gone = setup(pending('forget'), [reply({ ok: false, cmd: 'await-job', code: 'job-gone' })])
    expect(await runWithClock(gone.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(gone.claims).toHaveLength(1)

    const noJobId = reply({ ok: false, cmd: 'await-job', code: 'pending' })
    const missing = setup(pending('forget'), [noJobId, noJobId, noJobId, noJobId])
    expect(await runWithClock(missing.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(missing.claims).toHaveLength(3)

    const bare = reply({ ok: true, cmd: 'await-job' })
    const noResult = setup(pending('forget'), [bare, bare, bare, bare])
    expect(await runWithClock(noResult.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(noResult.claims).toHaveLength(3)

    const firstWithoutJobId = setup(reply({ ok: false, cmd: 'forget', code: 'pending' }))
    expect(await runWithClock(firstWithoutJobId.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(firstWithoutJobId.claims).toHaveLength(0)
  })

  it('领取时调用同步抛错、回应解不开：都按领取没成计数，不往外抛', async () => {
    const recovering = setup(pending('forget'), [envelope({ ok: true, cmd: 'forget' })])
    const original = recovering.call.getMockImplementation()!
    let syncThrows = 2
    recovering.call.mockImplementation((channel, endpoint, payload) => {
      if ((payload as { input?: string }).input?.startsWith('await-job') === true && syncThrows-- > 0) throw new TypeError('connection disposed')
      return original(channel, endpoint, payload)
    })
    expect(await runWithClock(recovering.gateway, forget)).toEqual({ ok: true, cmd: 'forget' })

    const garbled = null as unknown as RemoteResult<unknown>
    const s = setup(pending('forget'), [garbled, garbled, garbled, envelope({ ok: true, cmd: 'forget' })])
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.claims).toHaveLength(3)
  })

  it('取到的回应里原结果又是一层 await-job：契约不收，按领取没成计数，不记删除', async () => {
    const nested = { ok: true, cmd: 'await-job', result: { ok: true, cmd: 'await-job', result: { ok: false, cmd: 'forget', code: 'failed' } } }
    expect(memoryCommandResultSchema.safeParse(nested).success).toBe(false)
    expect(memoryCommandResultSchema.safeParse({ ok: true, cmd: 'await-job', result: { ok: false, cmd: 'await-job', code: 'pending', jobId: 'job_1' } }).success).toBe(false)
    const s = setup(pending('forget'), [reply(nested), reply(nested), reply(nested)])
    const deletions = renderHook(() => s.gateway.useDeletions())
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.claims).toHaveLength(3)
    expect(deletions.result.current.of('m1', layer)).toBeUndefined()
  })

  it('取到的原结果是任务协议的码（pending、job-gone、outcome-unknown）：按领取没成计数，三次后结果不明，挂着的视图重读一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    for (const code of ['pending', 'job-gone', 'outcome-unknown'] as const) {
      const inner = reply({ ok: true, cmd: 'await-job', result: { ok: false, cmd: 'forget', code, jobId: 'job_1' } })
      const s = setup(pending('forget'), [inner, inner, inner, inner])
      const mounted = await mountPending(s.gateway)
      const before = s.viewReads()
      expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
      vi.useRealTimers()
      expect(s.claims).toHaveLength(3)
      await waitFor(() => { expect(s.viewReads()).toBe(before + 1) })
      mounted.unmount()
    }
  })

  it('两千层嵌套的完成信封：每次都按领取没成计数，三次后结果不明，execute 不拒绝', async () => {
    // 直接拼文本：JSON.stringify 是递归的，两千层在栈小的平台上会先溢出
    const text = `${'{"ok":true,"cmd":"await-job","result":'.repeat(2000)}{"ok":false,"cmd":"forget","code":"failed"}${'}'.repeat(2000)}`
    const deep: RemoteResult<unknown> = { ok: true, value: { result: { kind: 'success', text } } }
    const s = setup(pending('forget'), [deep, deep, deep, deep])
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.claims).toHaveLength(3)
  })

  it('回应里的 pending 是别的凭据：按领取没成计数，不清零，三次就停', async () => {
    const s = setup(pending('forget'), Array.from({ length: 8 }, () => pending('await-job', 'wrong-job')))
    expect(await runWithClock(s.gateway, forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.claims).toHaveLength(3)
  })
})

describe('网关卸载', () => {
  it('领取在途时卸载：这次立即给出 outcome-unknown，在途的回应回来后也不再发领取', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const claim = held()
    const s = setup(pending('forget'), [claim.step, envelope({ ok: true, cmd: 'forget' })])
    const running = s.gateway.execute('s1', forget)
    await vi.advanceTimersByTimeAsync(0)
    expect(s.claims).toHaveLength(1)
    s.unload()
    expect(await running).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    claim.release(pending('await-job'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.claims).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('连着多轮有效的 pending、中间夹着重试：卸载信号上的监听和赛跑对象都不随轮数增长', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const add = vi.spyOn(AbortSignal.prototype, 'addEventListener')
    const remove = vi.spyOn(AbortSignal.prototype, 'removeEventListener')
    const race = vi.spyOn(Promise, 'race')
    const claim = held()
    const rounds = Array.from({ length: 12 }, (_, i) => (i % 3 === 2 ? claimFailure : pending('await-job')))
    const s = setup(pending('forget'), [...rounds, claim.step])
    const running = s.gateway.execute('s1', forget)
    await vi.advanceTimersByTimeAsync(60_000)
    const abortListeners = (calls: unknown[][]) => calls.filter(([type]) => type === 'abort').length
    const listening = abortListeners(add.mock.calls) - abortListeners(remove.mock.calls)
    const raced = race.mock.calls.flatMap(([entries]) => [...entries as Iterable<unknown>])
    const mostRaced = Math.max(...raced.map(p => raced.filter(q => q === p).length))
    add.mockRestore()
    remove.mockRestore()
    race.mockRestore()
    expect(s.claims).toHaveLength(13)
    // 在途的这一轮挂着一个监听；之前十二轮的都已摘掉，也没有哪个对象被拿来赛跑过不止一轮
    expect(listening).toBe(1)
    expect(mostRaced).toBe(1)
    s.unload()
    expect(await running).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
  })

  it('在两次领取之间卸载：重试计时清掉，不再发领取', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const s = setup(pending('forget'), [claimFailure, envelope({ ok: true, cmd: 'forget' })])
    const running = s.gateway.execute('s1', forget)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(s.claims).toHaveLength(1)
    s.unload()
    expect(await running).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(s.claims).toHaveLength(1)
  })
})

describe('首个请求在传输中断开', () => {
  it('info 断了：根路径还不知道，视图停在错误状态，不发 refresh-views、不重发 info', async () => {
    const s = setup(input => (input.startsWith('info') ? new TypeError('Failed to fetch') : new Error('不该发')))
    const view = renderHook(() => s.gateway.useView(s.gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(view.result.current).toEqual({ status: 'error', message: 'outcome-unknown' }) })
    expect(s.inputs).toEqual(['info'])
  })

  it('refresh-views 断了：挂着的视图重读一次已有的文件，仍不认识就显示过时，不重发', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = setup(input => (input === 'refresh-views' ? new TypeError('Failed to fetch') : new Error('不该发')))
    s.files[pendingPath] = JSON.stringify({ ...amberView, version: GUI_VIEW_VERSION - 1 })
    const view = renderHook(() => s.gateway.useView(s.gateway.useSession(undefined), 'pending'))
    await waitFor(() => { expect(view.result.current).toEqual({ status: 'outdated' }) })
    await waitFor(() => { expect(s.viewReads()).toBe(2) })
    expect(s.inputs).toEqual(['refresh-views'])
  })

  it('model-info 断了：模型按不知道处理（生成照常可点），挂着的视图重读一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = setup(input => (input === 'model-info' ? new TypeError('Failed to fetch') : new Error('不该发')))
    await mountPending(s.gateway)
    const before = s.viewReads()
    const model = renderHook(() => s.gateway.useModel(s.gateway.useSession(undefined)))
    await waitFor(() => { expect(model.result.current).toEqual({ status: 'ready', model: undefined }) })
    await waitFor(() => { expect(s.viewReads()).toBe(before + 1) })
    expect(s.inputs).toEqual(['model-info'])
  })

  it('自有通道：抛 Failed to fetch 给出 outcome-unknown，不借会话重发', async () => {
    const s = setup(new TypeError('Failed to fetch'))
    expect(await s.gateway.execute('s1', forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
    expect(s.execute).not.toHaveBeenCalled()
  })

  it('带着没保存的 key 的测试命令：插件通道不在时不借会话执行，key 不进对话', async () => {
    const s = setup(new Error('不该走通道'), [], { hasChannel: false })
    const result = await s.gateway.execute('s1', { cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb', apiKey: 'sk-test-only' })
    expect(result.ok).toBe(false)
    expect(!result.ok && result.detail?.startsWith(OWN_CHANNEL_ONLY)).toBe(true)
    expect(s.execute).not.toHaveBeenCalled()
  })

  it('没带 key 的测试命令：插件通道不在时照常借会话执行', async () => {
    const s = setup(new Error('不该走通道'), [], { hasChannel: false })
    await s.gateway.execute('s1', { cmd: 'semantic-test', baseUrl: 'https://embed.test/v1', model: 'emb' })
    expect(s.execute).toHaveBeenCalledTimes(1)
  })

  it('借会话执行命令：抛 Failed to fetch 同样给出 outcome-unknown', async () => {
    const s = setup(new Error('不该走通道'), [], { hasChannel: false, viaCommand: async () => { throw new TypeError('Failed to fetch') } })
    expect(await s.gateway.execute('s1', forget)).toEqual({ ok: false, cmd: 'forget', code: 'outcome-unknown' })
  })

  it.each([
    ['首个请求抛错', () => setup(new TypeError('Failed to fetch'))],
    ['等结果时凭据查不到', () => setup(pending('forget'), [reply({ ok: false, cmd: 'await-job', code: 'job-gone' })])],
  ])('outcome-unknown（%s）让挂着的视图重读一次已有的文件，不发 refresh-views、不重发原命令', async (_, build) => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = build()
    const mounted = await mountPending(s.gateway)
    const before = s.viewReads()
    const rewritten: PendingView = { ...amberView, dot: 'none' }
    s.files[pendingPath] = JSON.stringify(rewritten)
    await act(async () => { await s.gateway.execute('s1', forget) })
    await waitFor(() => { expect(mounted.result.current).toEqual({ status: 'ready', data: rewritten }) })
    expect(s.viewReads()).toBe(before + 1)
    expect(s.inputs.filter(i => !i.startsWith('await-job'))).toEqual([expect.stringMatching(/^forget /)])
  })

  it('任何失败都会重读的命令（「这两条互相矛盾」）断了：也只重读一次', async () => {
    localStorage.setItem(MEMORY_ROOT_KEY, '/h/memories')
    const s = setup(new TypeError('Failed to fetch'))
    await mountPending(s.gateway)
    const before = s.viewReads()
    // 不包在 act 里：每次通知各自触发一次渲染，通知两次就会多读一次
    expect(await s.gateway.execute('s1', RAISE)).toMatchObject({ code: 'outcome-unknown' })
    await waitFor(() => { expect(s.viewReads()).toBe(before + 1) })
    await drain()
    expect(s.viewReads()).toBe(before + 1)
    expect(records).toBe(1)
  })
})
