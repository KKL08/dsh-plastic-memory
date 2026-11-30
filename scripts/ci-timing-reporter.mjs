// CI 单测的耗时记录（vitest reporter）：每个测试文件各阶段的耗时，以及超过 1 秒或失败的用例，
// 逐行追加到 test-results/timing.jsonl，随测试结果一起上传。和 tests/ci-timing.setup.ts 的逐秒采样对照着看，
// 能分清慢在导入收集还是用例本身、用例慢时进程是否同时停顿。
//   用法：vitest run --reporter=default --reporter=./scripts/ci-timing-reporter.mjs
import { appendFileSync, mkdirSync } from 'node:fs'
import { relative } from 'node:path'

const OUTPUT = 'test-results/timing.jsonl'
// 和 vitest.config.ts 的 slowTestThreshold 一致：默认 reporter 标慢的用例这里也记下
const SLOW_MS = 1000

const emit = row => appendFileSync(OUTPUT, JSON.stringify({ at: Date.now(), ...row }) + '\n')

export default class CiTimingReporter {
  onInit() {
    mkdirSync('test-results', { recursive: true })
  }

  onTestModuleEnd(module) {
    const d = module.diagnostic()
    emit({
      kind: 'file',
      file: relative(process.cwd(), module.moduleId),
      project: module.project.name,
      state: module.state(),
      prepareMs: d.prepareDuration,
      environmentMs: d.environmentSetupDuration,
      setupMs: d.setupDuration,
      collectMs: d.collectDuration,
      testsMs: d.duration,
    })
  }

  onTestCaseResult(test) {
    const d = test.diagnostic()
    const state = test.result().state
    // 没开始跑的用例没有诊断信息；失败的不论快慢都记下。用例耗时含它的前后钩子
    if (state !== 'failed' && (d === undefined || d.duration < SLOW_MS)) return
    emit({
      kind: 'test',
      file: relative(process.cwd(), test.module.moduleId),
      project: test.project.name,
      name: test.fullName,
      state,
      startTime: d?.startTime,
      durationMs: d?.duration,
      retryCount: d?.retryCount,
    })
  }
}
