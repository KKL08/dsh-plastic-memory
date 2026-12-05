/**
 * 跑得久的界面命令转成任务：页面请求等不到做完（宿主桌面版转发页面请求时，回应头五分钟内没来就断开），
 * 所以经插件自己的通道来的命令一小段时间内没做完，这次请求先回 pending 和凭据，运行照常继续，页面凭凭据用 await-job 接着等。
 * 任务表只在内存里：插件重载或进程重启后没了，取结果回 job-gone。这一层不拿锁，不碰认领、写入段和心跳。
 */
import { genId } from '../governance/schema.ts'
import type { MemoryCommandResult } from './contract.ts'

/** 多久没做完就转任务：短命令照旧一次请求拿到结果，只有真等不起的才多一来一回。 */
export const GRACE_MS = 10_000
/** 一次 await-job 最多挂多久：远小于页面请求被断开的五分钟，到时回 pending 让页面再发。 */
export const HOLD_MS = 45_000
/** 落定的结果从落定起留多久：页面断线重试、换底轮询都在这段时间里，到期就从表里拿掉。 */
export const RESULT_TTL_MS = 10 * 60_000
/** 最多留多少条落定的结果（只算落定的，运行中的不计也不丢），超了丢最早落定的。 */
export const MAX_SETTLED_RESULTS = 64

export interface CommandJobs {
  /**
   * 经自有通道的一次提交。settled 是完整运行（含结果回来前的视图处理）的 Promise，已把抛错折成失败结果、不会拒绝。
   * GRACE_MS 内落定原样返回；否则回 pending 带凭据，运行落定后结果进表。
   */
  track(cmd: string | undefined, settled: Promise<MemoryCommandResult>): Promise<MemoryCommandResult>
  /** await-job：已落定回 `{ ok: true, cmd: 'await-job', result }`，不删、可重复取；没落定最多等 HOLD_MS，到时回 pending；查不到回 job-gone。 */
  await(jobId: string): Promise<MemoryCommandResult>
  /** 表里留着的落定结果有几条。 */
  settledCount(): number
  /** 插件卸载：清空任务表和计时，还在一小段时间里的提交立即回 pending，挂着的 await-job 立即回 job-gone，之后才落定的结果不再写回。 */
  dispose(): void
}

const gone: MemoryCommandResult = { ok: false, cmd: 'await-job', code: 'job-gone' }

export function createCommandJobs(): CommandJobs {
  // 运行中的任务 → 正在等它的 await-job；每个任务只在运行上挂一个落定回调，等待者自己登记、挂满就移除
  const running = new Map<string, Set<(r: MemoryCommandResult) => void>>()
  // 按落定先后插入，最早落定的在最前；每条带到期时把它拿掉的计时器
  const results = new Map<string, { result: MemoryCommandResult; expiry: ReturnType<typeof setTimeout> }>()
  // 还在一小段时间里的提交：卸载时让它们立即结束
  const graces = new Set<() => void>()
  let isDisposed = false

  const drop = (jobId: string) => {
    clearTimeout(results.get(jobId)!.expiry)
    results.delete(jobId)
  }
  const settle = (jobId: string, result: MemoryCommandResult) => {
    const waiters = running.get(jobId)
    // 卸载时已清空：迟到的结果不写回
    if (waiters === undefined) return
    running.delete(jobId)
    results.set(jobId, { result, expiry: setTimeout(() => { results.delete(jobId) }, RESULT_TTL_MS) })
    if (results.size > MAX_SETTLED_RESULTS) drop(results.keys().next().value!)
    for (const finish of waiters) finish({ ok: true, cmd: 'await-job', result })
  }

  return {
    async track(cmd, settled) {
      let endGrace = () => {}
      const graceOver = new Promise<undefined>((resolve) => {
        const timer = setTimeout(() => { resolve(undefined) }, GRACE_MS)
        endGrace = () => { clearTimeout(timer); graces.delete(endGrace); resolve(undefined) }
      })
      graces.add(endGrace)
      const first = await Promise.race([settled, graceOver])
      endGrace()
      if (first !== undefined) return first
      const jobId = genId('job')
      if (!isDisposed) {
        running.set(jobId, new Set())
        void settled.then(result => { settle(jobId, result) })
      }
      return { ok: false, ...(cmd !== undefined ? { cmd } : {}), code: 'pending', jobId }
    },
    async await(jobId) {
      const entry = results.get(jobId)
      if (entry !== undefined) return { ok: true, cmd: 'await-job', result: entry.result }
      const waiters = running.get(jobId)
      if (waiters === undefined) return gone
      return await new Promise<MemoryCommandResult>((resolve) => {
        const finish = (r: MemoryCommandResult) => { clearTimeout(timer); waiters.delete(finish); resolve(r) }
        const timer = setTimeout(() => { finish({ ok: false, cmd: 'await-job', code: 'pending', jobId }) }, HOLD_MS)
        waiters.add(finish)
      })
    },
    settledCount: () => results.size,
    dispose() {
      isDisposed = true
      for (const endGrace of [...graces]) endGrace()
      for (const id of [...results.keys()]) drop(id)
      const waiting = [...running.values()].flatMap(waiters => [...waiters])
      running.clear()
      for (const finish of waiting) finish(gone)
    },
  }
}
