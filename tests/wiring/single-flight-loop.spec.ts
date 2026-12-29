import { describe, expect, it, vi } from 'vitest'
import { SingleFlightLoop } from '../../src/base/single-flight-loop.ts'

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

describe('后台任务的单飞循环', () => {
  it('运行中多次触发只补一轮，触发方和等待空闲的一方都等到补跑结束', async () => {
    const first = gate()
    const second = gate()
    const rerun = gate()
    const events: string[] = []
    let rounds = 0
    let nested: Promise<void> | undefined
    const loop = new SingleFlightLoop(async () => {
      const n = ++rounds
      events.push(`开始${n}`)
      // 在回调第一次等待前触发，也应算在运行中。
      if (n === 1) nested = loop.trigger()
      if (n === 2) rerun.open()
      await (n === 1 ? first : second).wait
      events.push(`结束${n}`)
    }, { warn: vi.fn() })

    await loop.whenIdle()
    const run = loop.trigger()
    const idle = loop.whenIdle().then(() => events.push('空闲'))
    expect(nested).toBe(run)
    expect(loop.trigger()).toBe(run)
    expect(loop.trigger()).toBe(run)
    expect(events).toEqual(['开始1'])
    first.open()
    await Promise.race([rerun.wait, run])
    expect(events).toEqual(['开始1', '结束1', '开始2'])
    second.open()
    await run
    expect(events).toContain('结束2')
    await idle
    expect(events).toEqual(['开始1', '结束1', '开始2', '结束2', '空闲'])
  })

  it('一轮抛错只记一次日志，已登记的补跑和之后的新触发都照常执行', async () => {
    const error = new Error('读取失败')
    const warn = vi.fn()
    let rounds = 0
    const loop = new SingleFlightLoop(async () => {
      if (++rounds === 1) throw error
    }, { warn })
    const run = loop.trigger()
    expect(loop.trigger()).toBe(run)
    await run
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.any(String), error)
    expect(rounds).toBe(2)
    await loop.trigger()
    expect(rounds).toBe(3)
  })

  it('卸载取消在途任务并等它收尾，取消后不提交、不补跑，也不再接受触发', async () => {
    const finish = gate()
    const events: string[] = []
    const loop = new SingleFlightLoop(async signal => {
      events.push('开始')
      signal.addEventListener('abort', () => events.push('取消'))
      await finish.wait
      if (!signal.aborted) events.push('提交')
      events.push('收尾')
    }, { warn: vi.fn() })
    const run = loop.trigger()
    void loop.trigger()
    const disposed = loop.dispose().then(() => events.push('卸载完成'))
    expect(events).toEqual(['开始', '取消'])
    finish.open()
    await Promise.all([disposed, run])
    await loop.trigger()
    expect(events).toEqual(['开始', '取消', '收尾', '卸载完成'])
  })
})
