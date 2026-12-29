import type { MemoryLogger } from '../storage/table.ts'

/** 后台任务的触发和收尾。调用方负责定时，在提交前检查本轮的取消信号。 */
export class SingleFlightLoop {
  private readonly run: (signal: AbortSignal) => Promise<void>
  private readonly log: Pick<MemoryLogger, 'warn'>
  private running: Promise<void> | undefined
  private isRerunRequested = false
  private controller: AbortController | undefined
  private isDisposed = false

  constructor(run: (signal: AbortSignal) => Promise<void>, log: Pick<MemoryLogger, 'warn'>) {
    this.run = run
    this.log = log
  }

  /** 空闲就开跑，运行中多次触发只登记一次补跑，返回同一个 Promise。 */
  trigger(): Promise<void> {
    if (this.isDisposed) return Promise.resolve()
    if (this.running !== undefined) {
      this.isRerunRequested = true
      return this.running
    }
    // 先登记再调回调，回调在第一次等待前触发的请求也合到这一轮。
    let resolve!: (run: Promise<void>) => void
    const running = new Promise<void>(done => { resolve = done })
    this.running = running
    resolve(this.runUntilIdle())
    return running
  }

  private async runUntilIdle(): Promise<void> {
    do {
      this.isRerunRequested = false
      this.controller = new AbortController()
      try {
        await this.run(this.controller.signal)
      } catch (err) {
        // 定时触发没有调用方接错误，已登记的补跑仍要执行。
        this.log.warn('[plastic-memory] 后台任务这一轮出错', err)
      }
    } while (this.isRerunRequested && !this.isDisposed)
    this.controller = undefined
    this.running = undefined
  }

  /** 等到当前轮和补跑都结束，空闲时立即返回。 */
  whenIdle(): Promise<void> {
    return this.running ?? Promise.resolve()
  }

  /** 停止接收触发，取消当前轮并等它收尾，已登记的补跑也不再执行。 */
  dispose(): Promise<void> {
    this.isDisposed = true
    this.controller?.abort(new DOMException('plugin unloaded', 'AbortError'))
    return this.whenIdle()
  }
}
