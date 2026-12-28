import { appendFileSync, mkdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { clearInterval, setInterval } from 'node:timers'
import { afterAll, beforeEach } from 'vitest'

// CI 单测的逐秒采样（只在 CI_TEST_TIMING=1 时由 vitest.config.ts 加载）：每个 worker 每秒记一行事件循环延迟、
// CPU 增量和当时在跑的用例，写到 test-results/loop-<pid>.jsonl。几个 worker 同时出现长间隔、CPU 增量又小，
// 是机器停顿；单个 worker 延迟长、CPU 增量大，是这个进程自己在做同步工作。
// 计时用 node:timers 和开头取下的时钟：用例开假计时器时换掉的是全局对象上的那几个，不影响这里的采样。

// 绝对路径：有的用例会换当前目录，采样的定时器在那期间照样要写
const output = resolve('test-results', `loop-${process.pid}.jsonl`)
mkdirSync(resolve('test-results'), { recursive: true })
const wallNow = Date.now
const monoNow = performance.now.bind(performance)
// 直方图分辨率 20ms：只关心几十毫秒以上的停顿
const histogram = monitorEventLoopDelay({ resolution: 20 })
histogram.enable()

const active = new Set<string>()
let file: string | undefined
let last = monoNow()
let cpu = process.cpuUsage()
let elu = performance.eventLoopUtilization()

function sample(): void {
  const now = monoNow()
  const nextCpu = process.cpuUsage()
  const nextElu = performance.eventLoopUtilization()
  appendFileSync(output, JSON.stringify({
    at: wallNow(),
    pid: process.pid,
    file,
    activeTests: [...active],
    // 两次采样的实际间隔：远大于 1000 说明这段时间进程没有被调度到
    spanMs: now - last,
    loopMaxMs: histogram.max / 1e6,
    loopP99Ms: histogram.percentile(99) / 1e6,
    cpuMs: (nextCpu.user + nextCpu.system - cpu.user - cpu.system) / 1000,
    elu: performance.eventLoopUtilization(nextElu, elu).utilization,
    rss: process.memoryUsage().rss,
  }) + '\n')
  last = now
  cpu = nextCpu
  elu = nextElu
  histogram.reset()
}

const timer = setInterval(sample, 1000)
timer.unref()

beforeEach(ctx => {
  file = relative(process.cwd(), ctx.task.file.filepath)
  const key = `${ctx.task.id}:${ctx.task.name}`
  active.add(key)
  ctx.onTestFinished(() => { active.delete(key) })
})

// 每个测试文件结束时补记一行，收尾这段也算进去
afterAll(() => {
  clearInterval(timer)
  sample()
  histogram.disable()
})
