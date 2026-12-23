import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { vi } from 'vitest'
import { createCommandJobs, GRACE_MS, HOLD_MS, MAX_SETTLED_RESULTS, RESULT_TTL_MS } from '../../src/gui/command-jobs.ts'
import type { MemoryCommandResult } from '../../src/gui/contract.ts'

// 跑得久的命令转成任务：任务表本身（凭据、挂起等待、有效期、容量、卸载）。时间全用假计时器，时钟由测试推进。

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
afterEach(() => { vi.useRealTimers() })

/** 一个由测试决定何时落定的运行。 */
function deferred() {
  let resolve!: (r: MemoryCommandResult) => void
  const promise = new Promise<MemoryCommandResult>((r) => { resolve = r })
  return { promise, resolve }
}

/** 推进假计时器。 */
async function advance(ms: number) {
  await vi.advanceTimersByTimeAsync(ms)
}

const done = (cmd: string, extra: object = {}): MemoryCommandResult => ({ ok: true, cmd, ...extra })

/** 让一次运行跑过一小段时间、转成任务，返回凭据和让它落定的函数。 */
async function tracked(jobs: ReturnType<typeof createCommandJobs>, cmd = 'run-dreams') {
  const run = deferred()
  const first = jobs.track(cmd, run.promise)
  await advance(GRACE_MS)
  const pending = await first
  if (pending.ok || pending.code !== 'pending' || pending.jobId === undefined) throw new Error(`没有转成任务：${JSON.stringify(pending)}`)
  return { jobId: pending.jobId, settle: run.resolve }
}

describe('命令任务表', () => {
  it('一小段时间内落定：原样返回这次的结果，不发凭据，也不在表里占位', async () => {
    const jobs = createCommandJobs()
    const settledJobs = []
    for (let i = 0; i < MAX_SETTLED_RESULTS; i++) settledJobs.push(await tracked(jobs))
    for (const job of settledJobs) job.settle(done('run-dreams'))
    await advance(0)
    for (let i = 0; i < 3; i++) {
      const run = deferred()
      const first = jobs.track('scan', run.promise)
      await advance(GRACE_MS - 1)
      run.resolve(done('scan', { notes: [] }))
      expect(await first).toEqual({ ok: true, cmd: 'scan', notes: [] })
    }
    // 表里要是记下了这几次，最早落定的那条就会被挤掉
    expect((await jobs.await(settledJobs[0]!.jobId)).ok).toBe(true)
  })

  it('过了一小段时间还没落定：回 pending 带非空凭据，不带命令内容', async () => {
    const jobs = createCommandJobs()
    const first = jobs.track('run-dreams', deferred().promise)
    await advance(GRACE_MS)
    const result = await first
    expect(result).toMatchObject({ ok: false, cmd: 'run-dreams', code: 'pending' })
    expect(result.ok === false && result.jobId).toMatch(/\S/)
    expect(Object.keys(result).sort()).toEqual(['cmd', 'code', 'jobId', 'ok'])
  })

  it('落定之后取结果：外层成功、result 是原结果原样；有效期内连取两次得到同一份', async () => {
    const jobs = createCommandJobs()
    const { jobId, settle } = await tracked(jobs)
    const original: MemoryCommandResult = { ok: false, cmd: 'run-dreams', code: 'busy', detail: '全局 正在体检' }
    settle(original)
    await advance(0)
    const first = await jobs.await(jobId)
    const second = await jobs.await(jobId)
    expect(first).toEqual({ ok: true, cmd: 'await-job', result: original })
    expect(second).toEqual(first)
  })

  it('挂起等待期间落定：立即返回结果', async () => {
    const jobs = createCommandJobs()
    const { jobId, settle } = await tracked(jobs)
    const waiting = jobs.await(jobId)
    await advance(HOLD_MS - 1)
    settle(done('run-dreams'))
    expect(await waiting).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
  })

  it('挂满等待时长还没落定：回 pending（同一个凭据），再取能接着等到结果', async () => {
    const jobs = createCommandJobs()
    const { jobId, settle } = await tracked(jobs)
    const waiting = jobs.await(jobId)
    await advance(HOLD_MS)
    expect(await waiting).toEqual({ ok: false, cmd: 'await-job', code: 'pending', jobId })
    const again = jobs.await(jobId)
    settle(done('run-dreams'))
    expect(await again).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
  })

  it('一个挂起的取结果请求没人收了，另一个新请求照样取到结果', async () => {
    const jobs = createCommandJobs()
    const { jobId, settle } = await tracked(jobs)
    void jobs.await(jobId)
    const fresh = jobs.await(jobId)
    settle(done('run-dreams'))
    expect(await fresh).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
    expect(await jobs.await(jobId)).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
  })

  it('不认识的凭据：job-gone', async () => {
    const jobs = createCommandJobs()
    expect(await jobs.await('job_nope')).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
  })

  it('落定的结果过了有效期就丢：之前取得到，到期时从表里拿掉，之后回 job-gone', async () => {
    const jobs = createCommandJobs()
    const { jobId, settle } = await tracked(jobs)
    settle(done('run-dreams'))
    await advance(0)
    await advance(RESULT_TTL_MS - 1)
    expect((await jobs.await(jobId)).ok).toBe(true)
    expect(jobs.settledCount()).toBe(1)
    await advance(1)
    expect(jobs.settledCount()).toBe(0)
    expect(await jobs.await(jobId)).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
  })

  it('运行中的任务不占容量：已有 64 个在跑时第 65 个照常转任务；前 64 个落定后也都取得到，第 65 个也取得到', async () => {
    const jobs = createCommandJobs()
    const runs = Array.from({ length: MAX_SETTLED_RESULTS }, () => deferred())
    const firsts = runs.map(run => jobs.track('draft-edit', run.promise))
    await advance(GRACE_MS)
    const ids = (await Promise.all(firsts)).map(r => (!r.ok && r.code === 'pending' ? r.jobId! : ''))
    expect(ids.every(id => id !== '')).toBe(true)
    const extra = await tracked(jobs)
    const waiting = ids.map(id => jobs.await(id))
    runs.forEach((run, i) => { run.resolve(done('draft-edit', { migrated: i })) })
    expect(await Promise.all(waiting)).toEqual(runs.map((_, i) => ({ ok: true, cmd: 'await-job', result: done('draft-edit', { migrated: i }) })))
    extra.settle(done('run-dreams'))
    await advance(0)
    expect(await jobs.await(extra.jobId)).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
  })

  it('每个任务只在运行上挂一个落定回调：十次挂满超时的取结果之后落定，不再叫已经结束的等待', async () => {
    const jobs = createCommandJobs()
    let thens = 0
    let resolve!: (r: MemoryCommandResult) => void
    const settled = new Promise<MemoryCommandResult>((r) => { resolve = r })
    const counting = Object.assign(Object.create(settled) as Promise<MemoryCommandResult>, {
      then: (...args: Parameters<Promise<MemoryCommandResult>['then']>) => { thens++; return settled.then(...args) },
    })
    const first = jobs.track('run-dreams', counting)
    await advance(GRACE_MS)
    const pending = await first
    const jobId = !pending.ok ? pending.jobId! : ''
    const afterTrack = thens
    for (let i = 0; i < 10; i++) {
      const waiting = jobs.await(jobId)
      await advance(HOLD_MS)
      expect(await waiting).toEqual({ ok: false, cmd: 'await-job', code: 'pending', jobId })
    }
    expect(thens).toBe(afterTrack)
    // 落定时只叫还在等的那一个：它收尾时清掉自己的挂起计时，清计时的次数就是被叫到的等待数
    const live = jobs.await(jobId)
    const cleared = vi.spyOn(globalThis, 'clearTimeout')
    resolve(done('run-dreams'))
    await advance(0)
    expect(cleared).toHaveBeenCalledTimes(1)
    cleared.mockRestore()
    expect(await live).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
    expect(vi.getTimerCount()).toBe(1)
    expect(await jobs.await(jobId)).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams') })
  })

  it('落定的结果最多留 64 条：第 65 条进来时丢最早落定的那条', async () => {
    const jobs = createCommandJobs()
    const all = []
    for (let i = 0; i <= MAX_SETTLED_RESULTS; i++) all.push(await tracked(jobs))
    // 落定顺序和发起顺序相反：最早落定的是最后发起的那个
    for (const [i, job] of [...all].reverse().entries()) {
      job.settle(done('run-dreams', { migrated: i }))
      await advance(0)
    }
    expect(await jobs.await(all.at(-1)!.jobId)).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
    expect(await jobs.await(all[0]!.jobId)).toEqual({ ok: true, cmd: 'await-job', result: done('run-dreams', { migrated: MAX_SETTLED_RESULTS }) })
    expect((await jobs.await(all.at(-2)!.jobId)).ok).toBe(true)
  })

  describe('插件卸载', () => {
    it('发生在一小段时间之内：这次照样回 pending，但凭据取不到，迟到的结果不写回', async () => {
      const jobs = createCommandJobs()
      const run = deferred()
      const first = jobs.track('run-dreams', run.promise)
      await advance(1)
      jobs.dispose()
      expect(vi.getTimerCount()).toBe(0)
      const pending = await first
      expect(pending).toMatchObject({ ok: false, code: 'pending' })
      run.resolve(done('run-dreams'))
      await advance(0)
      expect(await jobs.await(pending.ok ? '' : pending.jobId!)).toMatchObject({ code: 'job-gone' })
    })

    it('发生在挂起等待中：挂着的请求立即回 job-gone，之后落定的结果不写回', async () => {
      const jobs = createCommandJobs()
      const { jobId, settle } = await tracked(jobs)
      const waiting = jobs.await(jobId)
      jobs.dispose()
      expect(await waiting).toEqual({ ok: false, cmd: 'await-job', code: 'job-gone' })
      settle(done('run-dreams'))
      await advance(0)
      expect(await jobs.await(jobId)).toMatchObject({ code: 'job-gone' })
    })

    it('发生在落定之前（没人在等）：之后落定的结果不写回', async () => {
      const jobs = createCommandJobs()
      const { jobId, settle } = await tracked(jobs)
      jobs.dispose()
      settle(done('run-dreams'))
      await advance(0)
      expect(await jobs.await(jobId)).toMatchObject({ code: 'job-gone' })
    })

    it('发生在落定之后：已落定的结果清掉，有效期的计时也清掉', async () => {
      const jobs = createCommandJobs()
      const { jobId, settle } = await tracked(jobs)
      settle(done('run-dreams'))
      await advance(0)
      expect((await jobs.await(jobId)).ok).toBe(true)
      jobs.dispose()
      expect(jobs.settledCount()).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
      expect(await jobs.await(jobId)).toMatchObject({ code: 'job-gone' })
    })
  })
})
