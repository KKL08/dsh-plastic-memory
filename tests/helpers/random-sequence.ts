import { performance } from 'node:perf_hooks'
import { clearTimeout, setTimeout } from 'node:timers'
import fc from 'fast-check'
import { phasedScheduler, type TaskScheduler } from './interleave.ts'

/** 输入最多六项；按长度穷举，不要求失败具有单调性。最短仅指固定调度下原输入的子序列。 */
export async function shortestFailure<T>(input: readonly T[], fails: (xs: T[]) => Promise<boolean>): Promise<T[]> {
  for (let size = 0; size < input.length; size++) {
    const visit = async (start: number, picked: T[]): Promise<T[] | undefined> => {
      if (picked.length === size) return await fails(picked) ? picked : undefined
      for (let i = start; i <= input.length - (size - picked.length); i++) {
        const found = await visit(i + 1, [...picked, input[i]!])
        if (found !== undefined) return found
      }
      return undefined
    }
    const found = await visit(0, [])
    if (found !== undefined) return found
  }
  return [...input]
}

/** 同一种子生成输入及逐次文件调用的偏好；重放不依赖运行耗时。 */
export function sequenceCase<T>(seed: number, arbitrary: fc.Arbitrary<T>, writers = 2) {
  return fc.sample(fc.tuple(arbitrary, fc.array(fc.integer({ min: 0, max: writers - 1 }), { minLength: 64, maxLength: 64 })), { seed, numRuns: 1 })[0]!
}

export function sequenceScheduler(turns: readonly number[]): TaskScheduler {
  return phasedScheduler(turns.map(op => ({ op, until: () => true })))
}

// 用它的用例时限都是 30 秒。首跑也计时，给用例准备、收尾和报错留 4 秒。
const REPORT_AFTER_MS = 26_000

/** 按长度从短到长重放，首次复现即为最短。到时仍未复现就报告原输入和原始错误。 */
export async function checkSequence<T>(seed: number, input: readonly T[], turns: readonly number[], run: (xs: readonly T[], scheduler: TaskScheduler) => Promise<void>): Promise<void> {
  const deadline = performance.now() + REPORT_AFTER_MS
  try { await run(input, sequenceScheduler(turns)) } catch (cause) {
    const report = (label: string, xs: readonly T[]) =>
      new Error(`种子：${seed}\n${label}：${JSON.stringify(xs)}\n调度：${JSON.stringify(turns)}`, { cause })
    const incomplete = report('缩减没做完，原序列', input)
    const replay = async (xs: T[]) => {
      try { await run(xs, sequenceScheduler(turns)); return false } catch { return true }
    }
    // 单次重放通常要一到两秒，余量不足就不开下一次。单次异常慢时也要及时报错。
    const minimal = await shortestFailure(input, async xs => {
      const remainingMs = deadline - performance.now()
      if (remainingMs <= 2_000) throw incomplete
      let timer: NodeJS.Timeout
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(incomplete), remainingMs)
      })
      try {
        return await Promise.race([replay(xs), timeout])
      } finally { clearTimeout(timer!) }
    })
    throw report('最短失败子序列', minimal)
  }
}
