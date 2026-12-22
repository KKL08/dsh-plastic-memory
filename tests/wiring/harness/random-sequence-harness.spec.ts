import { expect, it, vi } from 'vitest'
import { performance } from 'node:perf_hooks'
import { shortestFailure } from '../../helpers/random-sequence.ts'

it('缩减会找到最短失败子序列，保留操作的原始标识', async () => {
  const input = [0, 1, 2, 3]
  expect(await shortestFailure(input, async xs => xs.includes(1) && xs.includes(3))).toEqual([1, 3])
})

it('缩减不假设失败具有单调性', async () => {
  expect(await shortestFailure([0, 1, 2], async xs => xs.length === 3 || xs.length === 1 && xs[0] === 2)).toEqual([2])
})

it('相同种子重建完全相同的操作与调度输入', async () => {
  const fc = (await import('fast-check')).default
  const { sequenceCase } = await import('../../helpers/random-sequence.ts')
  const arbitrary = fc.array(fc.integer(), { maxLength: 6 })
  expect(sequenceCase(73, arbitrary)).toEqual(sequenceCase(73, arbitrary))
  expect(sequenceCase(73, arbitrary)).not.toEqual(sequenceCase(74, arbitrary))
})

it('失败报告带种子、最短子序列和调度，缩减不改变操作标识', async () => {
  const { checkSequence } = await import('../../helpers/random-sequence.ts')
  await expect(checkSequence(73, [0, 1, 2], [1, 0], async xs => {
    if (xs.includes(2)) throw new Error('写入遗漏')
  })).rejects.toThrow('种子：73\n最短失败子序列：[2]\n调度：[1,0]')
})

it.each([
  // 首跑用时、每次重放用时（模拟时钟），重放会不会结束。
  { name: '每次重放都慢', firstMs: 3_000, replayMs: 3_000, isHanging: false },
  { name: '首跑就用掉大半时间', firstMs: 25_000, replayMs: 0, isHanging: false },
  { name: '某次重放一直不结束', firstMs: 23_900, replayMs: 0, isHanging: true },
])('$name，来不及缩完时在用例超时前报出原序列、调度和原始断言', async ({ firstMs, replayMs, isHanging }) => {
  const { checkSequence } = await import('../../helpers/random-sequence.ts')
  const input = [0, 1, 2, 3, 4, 5]
  const cause = new Error('写入遗漏')
  let elapsedMs = 0
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsedMs)
  try {
    await expect(checkSequence(73, input, [1, 0], async xs => {
      elapsedMs += xs === input ? firstMs : replayMs
      if (xs === input) throw cause
      if (isHanging) await new Promise(() => {})
      if (xs.length === input.length) throw cause
    })).rejects.toMatchObject({
      message: '种子：73\n缩减没做完，原序列：[0,1,2,3,4,5]\n调度：[1,0]',
      cause,
    })
    expect(elapsedMs).toBeLessThan(30_000)
  } finally { clock.mockRestore() }
}, 5_000)

it('重放同步抛出另一条断言时，报告最短子序列并保留首跑的断言', async () => {
  const { checkSequence } = await import('../../helpers/random-sequence.ts')
  const cause = new Error('写入遗漏')
  await expect(checkSequence(73, [0, 1, 2], [1, 0], xs => {
    if (xs.length === 3) throw cause
    if (xs.includes(2)) throw new Error('重放失败')
    return Promise.resolve()
  })).rejects.toMatchObject({ message: '种子：73\n最短失败子序列：[2]\n调度：[1,0]', cause })
})
