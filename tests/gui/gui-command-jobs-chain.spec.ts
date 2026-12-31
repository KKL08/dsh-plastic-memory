import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHostGateway } from '../../client/hosts/dsh/gateway-dsh.ts'
import type { HostContext, RemoteResult, SessionListState } from '../../client/hosts/dsh/host.ts'
import type { DreamsRunner } from '../../src/gui/commands.ts'
import { MEMORY_COMMAND_NAME, type MemoryCommand } from '../../src/gui/contract.ts'
import { createMemoryRpcHandler } from '../../src/gui/rpc.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { ActivityView } from '../../src/governance/session-activity.ts'
import { record } from '../helpers/record.ts'
import { env, seedPair } from '../helpers/gui-command-env.ts'

// 整条链路上的长命令：页面网关 → 插件通道的处理器 → 命令处理器，中间的转发换成假的，一次请求回应头超过 300 秒没来就抛
// Failed to fetch（宿主桌面版转发页面请求的行为）。命令本身用真实临时目录跑，等模型的那一步被假计时器拖过 300 秒。

const FETCH_TIMEOUT_MS = 300_000
/** 模型或立即运行要等多久：比转发的断开时限长。 */
const SLOW_MS = 400_000
const W = { kind: 'workspace', workspacePath: '/tmp/pm-jobs-chain-ws' } as const
const idle: ActivityView = { isComplete: true, workspaces: new Map() }
const SESSIONS: SessionListState = { ids: [], byId: {}, phase: 'ready' }

beforeEach(() => {
  slowSteps = 0
  cutOffs = 0
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(() => { vi.useRealTimers() })

/** 正在等的慢步骤（模型、立即运行）有几个：只在有慢步骤时推进假时间，真实的文件读写不占假时间。 */
let slowSteps = 0
/** 等 ms（假时间）再给回应。 */
const later = <T>(value: () => T, ms = SLOW_MS) => {
  slowSteps++
  return new Promise<T>((resolve) => { setTimeout(() => { slowSteps--; resolve(value()) }, ms) })
}

/** 被转发断开的请求有几次。 */
let cutOffs = 0
/** 一次转发：回应头 FETCH_TIMEOUT_MS 内没来就抛，和桌面版一样。 */
function forwarded<T>(request: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { cutOffs++; reject(new TypeError('Failed to fetch')) }, FETCH_TIMEOUT_MS)
    request.then((r) => { clearTimeout(timer); resolve(r) }, (e: unknown) => { clearTimeout(timer); reject(e as Error) })
  })
}

/**
 * 页面网关接到真的命令处理器上。hasChannel 为 false 时 宿主没有插件通道，命令借会话执行（同样经转发）。
 * inputs 记下经插件通道发出的每条命令行；handled 是服务端每次处理的 Promise（转发断开后服务端照常做完）。
 */
function chain(e: ReturnType<typeof env>, hasChannel: boolean) {
  const inputs: string[] = []
  const handled: Array<Promise<unknown>> = []
  const rpc = createMemoryRpcHandler({ command: () => e.command.handler, agentOf: async () => ({}), environment: () => ({ hostVersion: '', system: '' }) })
  const call = (_channel: string, endpoint: string, payload: unknown) => {
    inputs.push((payload as { input?: string }).input ?? endpoint)
    const handling = rpc(endpoint, payload, new AbortController().signal, { principal: { kind: 'owner' } })
    handled.push(handling)
    return forwarded(handling) as Promise<RemoteResult<unknown>>
  }
  const execute = async (_sessionId: string, line: string) => {
    const handling = e.command.handler({ rawInput: line.slice(`/${MEMORY_COMMAND_NAME}`.length).trimStart(), agent: {} })
    handled.push(handling)
    return { ok: true as const, value: { commandId: 'c1', result: await forwarded(handling) } }
  }
  const ctx = {
    remote: { commands: { execute }, workspaceFiles: { read: async () => ({ ok: false, error: { code: 'workspace-file/not-found', message: '' } }) } },
    ...(hasChannel ? { connection: { rpc: { call } } } : {}),
    inject(deps: string[], fn: (scope: unknown) => void) { if (deps.every(d => d in ctx)) fn(ctx) },
    effect(fn: () => unknown) { fn() },
  }
  const gateway = createHostGateway(ctx as unknown as HostContext)({
    useSessions: selector => selector(SESSIONS),
    useResource: () => ({ status: 'none', value: undefined, failure: undefined }),
  })
  return { gateway, inputs, handled }
}

/** 一边让真实的文件读写走完、一边在有慢步骤时推进假时间，直到 running 落定；返回结果和推进了多少假时间。 */
async function finish<T>(running: Promise<T>) {
  let isBack = false
  void running.then(() => { isBack = true }, () => { isBack = true })
  let elapsedMs = 0
  for (let turns = 0; !isBack; turns++) {
    if (turns > 200_000) throw new Error('一直没交回')
    await new Promise((resolve) => { setImmediate(resolve) })
    const step = slowSteps > 0 ? 1_000 : 0
    await vi.advanceTimersByTimeAsync(step)
    elapsedMs += step
  }
  return { result: await running, elapsedMs }
}

/** 页面交回之后，等服务端把所有处理做完（不留还在写文件的运行）。 */
const drain = async (c: ReturnType<typeof chain>) => { await finish(Promise.allSettled(c.handled)) }

const isClaim = (input: string) => input.startsWith('await-job')

/** 立即运行要等 SLOW_MS 的记忆梦境。 */
const slowDreams: DreamsRunner = {
  runNow: () => later(() => ({ kind: 'completed', runId: 'pd_run', entryId: 'pd_run', steps: [], usageTokens: 900 })),
  activity: async () => idle,
}
/** 每次调用都要等 SLOW_MS 的模型；reply 是它回的正文。 */
const slowModel = (reply: string): SemanticLlm => ({ model: 'stub', complete: () => later(() => reply) })
const noHeartbeat = () => () => {}

describe('超过 300 秒的命令经插件通道', () => {
  const cases: Array<[string, () => Promise<ReturnType<typeof env>>, MemoryCommand]> = [
    ['记忆梦境立即运行', async () => env({ dreamsRunner: () => slowDreams, heartbeat: noHeartbeat }), { cmd: 'run-dreams', scope: W }],
    ['体检', async () => {
      const e = env({ llm: slowModel(JSON.stringify({ findings: [] })), heartbeat: noHeartbeat })
      await seedPair(e)
      return e
    }, { cmd: 'scan', layer: { kind: 'global' } }],
    ['整理主题索引', async () => {
      const e = env({ llm: slowModel(JSON.stringify({ operations: [] })), heartbeat: noHeartbeat })
      await e.store.create(record({ id: 'mem_a', name: '发版步骤', summary: '怎么发版', content: '发版的正文' }))
      return e
    }, { cmd: 'organize-index', scope: { kind: 'global' } }],
  ]
  for (const [name, build, command] of cases) {
    it(`${name}：页面最终拿到正常结果，中间发过 await-job，没有一次请求被断开`, async () => {
      const e = await build()
      const c = chain(e, true)
      const { result, elapsedMs } = await finish(c.gateway.execute('s1', command))
      expect(result).toMatchObject({ ok: true, cmd: command.cmd })
      expect(elapsedMs).toBeGreaterThan(FETCH_TIMEOUT_MS)
      expect(c.inputs.filter(i => !isClaim(i)).filter(i => i.startsWith(command.cmd))).toHaveLength(1)
      expect(c.inputs.some(isClaim)).toBe(true)
      expect(cutOffs).toBe(0)
      await drain(c)
    })
  }
})

describe('借会话执行命令（宿主没有插件通道）', () => {
  it('不超过 300 秒：同步等到做完，拿到正常结果，不发 await-job', async () => {
    const quick: DreamsRunner = {
      runNow: () => later(() => ({ kind: 'completed', runId: 'pd_q', entryId: 'pd_q', steps: [], usageTokens: 1 }), 200_000),
      activity: async () => idle,
    }
    const e = env({ dreamsRunner: () => quick, heartbeat: noHeartbeat })
    const c = chain(e, false)
    const { result, elapsedMs } = await finish(c.gateway.execute('s1', { cmd: 'run-dreams', scope: W }))
    expect(result).toMatchObject({ ok: true, cmd: 'run-dreams' })
    expect(elapsedMs).toBeGreaterThanOrEqual(200_000)
    expect(cutOffs).toBe(0)
    expect(c.inputs).toEqual([])
  })

  it('超过 300 秒：请求被断开，得到结果不明（outcome-unknown），不重发', async () => {
    let starts = 0
    const counted: DreamsRunner = { runNow: (scope) => { starts++; return slowDreams.runNow(scope) }, activity: async () => idle }
    const e = env({ dreamsRunner: () => counted, heartbeat: noHeartbeat })
    const c = chain(e, false)
    const { result } = await finish(c.gateway.execute('s1', { cmd: 'run-dreams', scope: W }))
    expect(result).toEqual({ ok: false, cmd: 'run-dreams', code: 'outcome-unknown' })
    expect(cutOffs).toBe(1)
    await drain(c)
    expect(starts).toBe(1)
    expect(c.inputs).toEqual([])
  })
})
