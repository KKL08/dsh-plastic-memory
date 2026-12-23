import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GRACE_MS, HOLD_MS } from '../../src/gui/command-jobs.ts'
import type { DreamsRunner } from '../../src/gui/commands.ts'
import { encodeMemoryCommand, MEMORY_COMMAND_NAME, memoryCommandResultSchema, type MemoryCommand, type MemoryCommandResult } from '../../src/gui/contract.ts'
import type { ActivityView } from '../../src/governance/session-activity.ts'
import type { DreamsRunResult } from '../../src/tools/dreams-run.ts'
import { runSavePipeline } from '../../src/pipeline.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { env, registry, SESSION_WS } from '../helpers/gui-command-env.ts'
import { candidate, record } from '../helpers/record.ts'

// 命令处理器上的转任务：经插件自己的通道来的、一小段时间没做完的命令先回 pending，凭据用 await-job 取结果。
// 真实临时目录和侧表；记忆梦境的立即运行换成由测试决定何时落定的桩，时间用假计时器推进。

const W = { kind: 'workspace', workspacePath: '/tmp/pm-jobs-ws' } as const
const idle: ActivityView = { isComplete: true, workspaces: new Map() }
const completed: DreamsRunResult = { kind: 'completed', runId: 'pd_run', entryId: 'pd_run', steps: [], usageTokens: 900 }

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(() => { vi.useRealTimers() })

/** 一个由测试决定何时落定的立即运行；calls 记下启动了几次。 */
function slowRunner() {
  let settle!: (r: DreamsRunResult) => void
  let reject!: (e: Error) => void
  const calls: unknown[] = []
  const runner: DreamsRunner = {
    runNow: (scope) => {
      calls.push(scope)
      return new Promise<DreamsRunResult>((res, rej) => { settle = res; reject = rej })
    },
    activity: async () => idle,
  }
  return { runner, calls, settle: (r: DreamsRunResult) => settle(r), reject: (e: Error) => reject(e) }
}

/** 一道由测试打开的闸。 */
function gate() {
  let open!: () => void
  const passed = new Promise<void>((r) => { open = r })
  return { passed, open }
}

const input = (c: MemoryCommand) => encodeMemoryCommand(c).slice(`/${MEMORY_COMMAND_NAME}`.length)
const body = (r: { text?: string }): MemoryCommandResult => memoryCommandResultSchema.parse(JSON.parse(r.text!))

/** 处理器的一次调用：isOwnChannel 为 true 表示经插件自己的通道。 */
function caller(handler: ReturnType<typeof env>['command']['handler'], isOwnChannel: boolean) {
  return async (c: MemoryCommand) => body(await handler({ rawInput: input(c), agent: {}, ...(isOwnChannel ? { isOwnChannel: true } : {}) }))
}

/** 让真实的文件读写往前走，直到 isDone 成立（计时器是假的，这里不推进时间）。 */
async function until(isDone: () => boolean) {
  for (let turns = 0; !isDone(); turns++) {
    if (turns > 100_000) throw new Error('一直没等到')
    await new Promise((resolve) => { setImmediate(resolve) })
  }
}

const jobIdOf = (r: MemoryCommandResult): string => {
  if (r.ok || r.code !== 'pending' || r.jobId === undefined) throw new Error(`不是 pending：${JSON.stringify(r)}`)
  return r.jobId
}

describe('跑得久的命令转成任务', () => {
  it('自有通道上一小段时间内做完：结果和借会话一字不差', async () => {
    const fast: DreamsRunner = { runNow: async () => completed, activity: async () => idle }
    const e = env({ dreamsRunner: () => fast })
    const viaChannel = await e.command.handler({ rawInput: input({ cmd: 'run-dreams', scope: W }), agent: {}, isOwnChannel: true })
    const viaSession = await e.command.handler({ rawInput: input({ cmd: 'run-dreams', scope: W }), agent: {} })
    expect(viaChannel).toEqual(viaSession)
    expect(body(viaChannel)).toMatchObject({ ok: true, cmd: 'run-dreams', dreams: { kind: 'completed' } })
  })

  it('同一个处理器：带自有通道的标记转任务，不带的同步等到做完', async () => {
    const slow = slowRunner()
    const e = env({ dreamsRunner: () => slow.runner })
    const first = caller(e.command.handler, true)({ cmd: 'run-dreams', scope: W })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    expect(await first).toMatchObject({ ok: false, cmd: 'run-dreams', code: 'pending', jobId: expect.stringMatching(/\S/) })

    const second = caller(e.command.handler, false)({ cmd: 'run-dreams', scope: W })
    let isBack = false
    void second.then(() => { isBack = true })
    await vi.advanceTimersByTimeAsync(400_000)
    expect(isBack).toBe(false)
    slow.settle(completed)
    expect(await second).toMatchObject({ ok: true, cmd: 'run-dreams', dreams: { kind: 'completed' } })
  })

  it('过了一小段时间：回 pending，运行只启动一次、照常做完，凭据取到的结果可以再取一次', async () => {
    const slow = slowRunner()
    const e = env({ dreamsRunner: () => slow.runner })
    const run = caller(e.command.handler, true)
    const first = run({ cmd: 'run-dreams', scope: W })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    const jobId = jobIdOf(await first)
    slow.settle(completed)
    const fetched = await run({ cmd: 'await-job', jobId })
    expect(await run({ cmd: 'await-job', jobId })).toEqual(fetched)
    expect(slow.calls).toHaveLength(1)
  })

  describe('取到的结果和原命令的结果深相等', () => {
    /** 同一种结局：借会话、立即落定时处理器给的结果（即现在的结果）。 */
    async function baseline(outcome: (s: ReturnType<typeof slowRunner>) => void) {
      const slow = slowRunner()
      const e = env({ dreamsRunner: () => slow.runner })
      const result = caller(e.command.handler, false)({ cmd: 'run-dreams', scope: W })
      await vi.advanceTimersByTimeAsync(0)
      outcome(slow)
      return await result
    }
    async function viaJob(outcome: (s: ReturnType<typeof slowRunner>) => void) {
      const slow = slowRunner()
      const e = env({ dreamsRunner: () => slow.runner })
      const run = caller(e.command.handler, true)
      const first = run({ cmd: 'run-dreams', scope: W })
      await vi.advanceTimersByTimeAsync(GRACE_MS)
      const jobId = jobIdOf(await first)
      outcome(slow)
      const fetched = await run({ cmd: 'await-job', jobId })
      if (!fetched.ok) throw new Error(JSON.stringify(fetched))
      return fetched.result
    }
    const cases: Array<[string, (s: ReturnType<typeof slowRunner>) => void, object]> = [
      ['成功', s => s.settle(completed), { ok: true, cmd: 'run-dreams' }],
      ['业务失败', s => s.settle({ kind: 'busy', steps: [], usageTokens: 0 }), { ok: false, cmd: 'run-dreams', code: 'busy' }],
      ['运行抛错', s => s.reject(new Error('调度器炸了')), { ok: false, code: 'failed', detail: '调度器炸了' }],
    ]
    for (const [name, outcome, shape] of cases) {
      it(name, async () => {
        const expected = await baseline(outcome)
        expect(expected).toMatchObject(shape)
        expect(await viaJob(outcome)).toEqual(expected)
      })
    }
  })

  it('落定时结果回来前的视图处理已经做完：视图重写被拖住时取结果一直等着', async () => {
    const slow = slowRunner()
    const views = gate()
    let isRewriting = false
    const e = env({
      dreamsRunner: () => slow.runner,
      wrapViews: writer => ({ ...writer, request: async (names) => { isRewriting = true; await views.passed; return writer.request(names) }, rewriteAll: () => writer.rewriteAll(), collectViews: () => writer.collectViews(), requestCheckups: () => writer.requestCheckups() }),
    })
    const run = caller(e.command.handler, true)
    const first = run({ cmd: 'run-dreams', scope: W })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    const jobId = jobIdOf(await first)
    slow.settle(completed)
    let isBack = false
    const fetched = run({ cmd: 'await-job', jobId })
    void fetched.then(() => { isBack = true })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    expect(isRewriting).toBe(true)
    expect(isBack).toBe(false)
    views.open()
    expect(await fetched).toMatchObject({ ok: true, cmd: 'await-job', result: { ok: true, cmd: 'run-dreams' } })
  })

  describe('提前回 pending 不改变写入段的释放时点', () => {
    it('业务段被拖过一小段时间：第二个写入段进不去，业务做完才进得去', async () => {
      const e = env()
      await e.store.create(record({ id: 'mem_slow', name: '慢', content: '要删的' }))
      const business = gate()
      let isReached = false
      const get = e.store.get.bind(e.store)
      vi.spyOn(e.store, 'get').mockImplementation(async (...args) => { isReached = true; await business.passed; return get(...args) })
      const run = caller(e.command.handler, true)
      const first = run({ cmd: 'forget', memoryId: 'mem_slow' })
      await vi.advanceTimersByTimeAsync(GRACE_MS)
      const jobId = jobIdOf(await first)
      await until(() => isReached)

      let isEntered = false
      const second = e.store.writeSection(async () => { isEntered = true })
      await vi.advanceTimersByTimeAsync(60_000)
      expect(isEntered).toBe(false)
      business.open()
      await second
      expect(isEntered).toBe(true)
      expect(await run({ cmd: 'await-job', jobId })).toMatchObject({ ok: true, result: { ok: true, cmd: 'forget' } })
    })

    it('业务段做完、视图处理被拖住：第二个写入段进得去，结果仍等视图处理做完才落定', async () => {
      const views = gate()
      const e = env({
        wrapViews: writer => ({ ...writer, request: async (names) => { await views.passed; return writer.request(names) }, rewriteAll: () => writer.rewriteAll(), collectViews: () => writer.collectViews(), requestCheckups: () => writer.requestCheckups() }),
      })
      await e.store.create(record({ id: 'mem_v', name: '视图', content: '要删的' }))
      const run = caller(e.command.handler, true)
      const first = run({ cmd: 'forget', memoryId: 'mem_v' })
      await vi.advanceTimersByTimeAsync(GRACE_MS)
      const jobId = jobIdOf(await first)

      await e.store.writeSection(async () => {})
      let isBack = false
      const fetched = run({ cmd: 'await-job', jobId })
      void fetched.then(() => { isBack = true })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(isBack).toBe(false)
      views.open()
      expect(await fetched).toMatchObject({ ok: true, result: { ok: true, cmd: 'forget' } })
    })
  })

  describe('提前回 pending 不改变认领的释放时点（「只留在本项目」走认领）', () => {
    const quiet: SemanticLlm = { complete: async () => '{"findings":[]}' }
    /** 一条待处理的「提升到全局」候选：模型以全局保存、降级为本项目，体检把它挂进账本。 */
    async function keepLocalCase(wrapViews?: Parameters<typeof env>[0] extends infer O ? O extends { wrapViews?: infer W } ? W : never : never) {
      const e = env({ llm: quiet, ...(wrapViews !== undefined ? { wrapViews } : {}) })
      const saved = await runSavePipeline(candidate({ name: '戊', content: '所有项目都用 vitest', summary: '都用 vitest' }), {
        store: e.store, snapshots: e.snapshots, registry, workspacePath: SESSION_WS, session: { id: 'sess-1', lastSeq: 1 },
      })
      if (saved.kind !== 'saved') throw new Error(saved.kind)
      const scanned = caller(e.command.handler, false)({ cmd: 'scan' })
      await vi.advanceTimersByTimeAsync(0)
      expect(await scanned).toMatchObject({ ok: true })
      const [entry] = await e.decisions.list()
      if (entry === undefined) throw new Error('没有挂上候选')
      return { e, decisionId: entry.id }
    }

    it('业务段被拖过一小段时间：同一条待处理项认领不到，业务做完才认领得到', async () => {
      const { e, decisionId } = await keepLocalCase()
      const business = gate()
      let isReached = false
      const get = e.store.get.bind(e.store)
      vi.spyOn(e.store, 'get').mockImplementation(async (...args) => { isReached = true; await business.passed; return get(...args) })
      const run = caller(e.command.handler, true)
      const first = run({ cmd: 'keep-local', decisionId })
      await vi.advanceTimersByTimeAsync(GRACE_MS)
      const jobId = jobIdOf(await first)
      await until(() => isReached)
      expect((await e.decisions.withClaim(decisionId, async () => 'second')).isClaimed).toBe(false)
      business.open()
      expect(await run({ cmd: 'await-job', jobId })).toMatchObject({ ok: true, result: { ok: true, cmd: 'keep-local' } })
      expect((await e.decisions.withClaim(decisionId, async () => 'second')).isClaimed).toBe(true)
    })

    it('业务段做完、视图处理被拖住：同一条待处理项已认领得到，结果仍等视图处理做完才落定', async () => {
      const views = gate()
      let isHolding = false
      let isRewriting = false
      const { e, decisionId } = await keepLocalCase(writer => ({
        ...writer,
        request: async (names) => {
          if (isHolding) { isRewriting = true; await views.passed }
          return writer.request(names)
        },
        rewriteAll: () => writer.rewriteAll(), collectViews: () => writer.collectViews(), requestCheckups: () => writer.requestCheckups(),
      }))
      isHolding = true
      const run = caller(e.command.handler, true)
      const first = run({ cmd: 'keep-local', decisionId })
      await vi.advanceTimersByTimeAsync(GRACE_MS)
      const jobId = jobIdOf(await first)
      await until(() => isRewriting)
      expect((await e.decisions.withClaim(decisionId, async () => 'second')).isClaimed).toBe(true)
      let isBack = false
      const fetched = run({ cmd: 'await-job', jobId })
      void fetched.then(() => { isBack = true })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(isBack).toBe(false)
      views.open()
      expect(await fetched).toMatchObject({ ok: true, result: { ok: true, cmd: 'keep-local' } })
    })
  })

  it('await-job 自己挂过一小段时间：不转成任务（挂满后回同一个凭据的 pending），也不触发视图重写', async () => {
    const slow = slowRunner()
    let requests = 0
    const e = env({
      dreamsRunner: () => slow.runner,
      wrapViews: writer => ({ ...writer, request: async (names) => { requests++; return writer.request(names) }, rewriteAll: () => writer.rewriteAll(), collectViews: () => writer.collectViews(), requestCheckups: () => writer.requestCheckups() }),
    })
    const run = caller(e.command.handler, true)
    const first = run({ cmd: 'run-dreams', scope: W })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    const jobId = jobIdOf(await first)
    const waiting = run({ cmd: 'await-job', jobId })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    let isBack = false
    void waiting.then(() => { isBack = true })
    await vi.advanceTimersByTimeAsync(0)
    expect(isBack).toBe(false)
    await vi.advanceTimersByTimeAsync(HOLD_MS - GRACE_MS)
    expect(await waiting).toEqual({ ok: false, cmd: 'await-job', code: 'pending', jobId })
    expect(requests).toBe(0)
  })

  it('借会话发来的 await-job 照常查表：不认识的凭据回 job-gone', async () => {
    const e = env()
    expect(await caller(e.command.handler, false)({ cmd: 'await-job', jobId: 'job_nope' })).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
  })

  it('插件卸载：挂着的 await-job 回 job-gone，之后落定的结果取不到', async () => {
    const slow = slowRunner()
    const unload = new AbortController()
    const rewritten = gate()
    const e = env({
      dreamsRunner: () => slow.runner, signal: unload.signal,
      wrapViews: writer => ({
        request: names => writer.request(names).finally(rewritten.open),
        rewriteAll: () => writer.rewriteAll(), collectViews: () => writer.collectViews(), requestCheckups: () => writer.requestCheckups(),
      }),
    })
    const run = caller(e.command.handler, true)
    const first = run({ cmd: 'run-dreams', scope: W })
    await vi.advanceTimersByTimeAsync(GRACE_MS)
    const jobId = jobIdOf(await first)
    const waiting = run({ cmd: 'await-job', jobId })
    await vi.advanceTimersByTimeAsync(0)
    unload.abort()
    expect(await waiting).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
    slow.settle(completed)
    // 卸载只清任务表，仍要等后台视图写完，才能删临时目录。
    await rewritten.passed
    await vi.advanceTimersByTimeAsync(0)
    expect(await run({ cmd: 'await-job', jobId })).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
  })
})
