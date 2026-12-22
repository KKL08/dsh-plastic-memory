import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { checkMutation, replaceOnce, reportOf } from '../../../scripts/mutation-check.ts'
import type { Mutation } from '../../../scripts/mutations.ts'

it('只有一处原文时按字面替换，原文缺失或重复都算清单过期', () => {
  expect(replaceOnce('abc', 'b', '$&')).toBe('a$&c')
  expect(replaceOnce('abc', 'd', '')).toBeUndefined()
  expect(replaceOnce('aaa', 'aa', '')).toBeUndefined()
})

const mutation: Pick<Mutation, 'before' | 'after' | 'tests'> = { before: '原文', after: '替换', tests: { 'a.ts': ['甲', '乙'] } }
const green = { cases: { 'a.ts > 甲': 'passed', 'a.ts > 乙': 'passed' } } as const
const red = { cases: { 'a.ts > 甲': ['AssertionError'], 'a.ts > 乙': ['AssertionError'] } } as const

it('点名的用例都因断言失败才算拦住，额外失败单列', async () => {
  const result = await checkMutation(mutation, '原文', green, async () => ({
    cases: { ...red.cases, 'a.ts > 丙': ['AssertionError'] },
  }))
  expect(result).toMatchObject({ status: '拦住了', extra: ['a.ts > 丙'] })
  const unrelated = await checkMutation(mutation, '原文', green, async () => ({
    cases: { ...green.cases, 'a.ts > 丙': ['AssertionError'] },
  }))
  expect(unrelated).toMatchObject({ status: '没拦住', extra: ['a.ts > 丙'] })
  const partial = await checkMutation(mutation, '原文', green, async () => ({
    cases: { ...red.cases, 'a.ts > 乙': 'passed' },
  }))
  expect(partial).toMatchObject({ status: '没拦住', detail: 'a.ts > 乙' })
})

it('清单过期或原样已有失败时不跑替换后的测试', async () => {
  const run = async (): Promise<never> => { throw new Error('不应启动测试') }
  expect(await checkMutation(mutation, '原文原文', green, run)).toMatchObject({ status: '清单过期' })
  expect(await checkMutation(mutation, '原文', red, run)).toMatchObject({ status: '原样就是红的' })
  const broken = { cases: { ...green.cases, 'a.ts > 甲': ['TypeError'] } }
  expect(await checkMutation(mutation, '原文', broken, run)).toMatchObject({ status: '原样就是红的' })
  const sibling = { cases: { ...green.cases, 'a.ts > 丙': ['AssertionError'] } }
  expect(await checkMutation(mutation, '原文', sibling, run)).toMatchObject({ status: '原样就是红的', detail: 'a.ts > 丙' })
})

it('合跑基线时，其他文件的失败不影响这一项', async () => {
  const baseline = { cases: { ...green.cases, 'b.ts > 甲': ['AssertionError'] } }
  expect(await checkMutation(mutation, '原文', baseline, async () => red)).toMatchObject({ status: '拦住了' })
})

it('点名用例没找到、跳过、抛异常或整轮编译失败和超时都算跑不成', async () => {
  const missing = { cases: { 'a.ts > 甲': ['AssertionError'], 'b.ts > 乙': ['AssertionError'] } } as const
  expect(await checkMutation(mutation, '原文', green, async () => missing))
    .toMatchObject({ status: '跑不成', detail: '用例没找到：a.ts > 乙' })
  expect(await checkMutation(mutation, '原文', { cases: {} }, async () => red))
    .toMatchObject({ status: '跑不成', detail: expect.stringContaining('用例没找到') })
  for (const state of [['TypeError'], ['AssertionError', 'TypeError'], ['TimeoutError'], [], 'skipped', 'duplicate'] as const) {
    const result = await checkMutation(mutation, '原文', green, async () => ({ cases: { ...red.cases, 'a.ts > 乙': state } }))
    expect(result.status).toBe('跑不成')
  }
  for (const error of ['编译错', '超时']) {
    const result = await checkMutation(mutation, '原文', green, async () => ({ ...red, error }))
    expect(result).toMatchObject({ status: '跑不成', detail: error })
  }
})

type Args = Parameters<typeof reportOf>

/** 按 vitest 交给报告器的形状造一个测试文件。 */
function moduleOf(file: string, tests: Array<[name: string, state: string, ...errors: Array<{ name?: string; message: string }>]>, moduleErrors: string[] = [], suiteErrors: string[] = []) {
  const errorsOf = (messages: string[]) => () => messages.map(message => ({ message }))
  return {
    moduleId: resolve(file),
    errors: errorsOf(moduleErrors),
    children: {
      allSuites: () => [{ errors: errorsOf(suiteErrors) }],
      allTests: () => tests.map(([fullName, state, ...errors]) => ({ fullName, result: () => ({ state, errors }) })),
    },
  }
}

it('按文件和全名记录用例，区分断言失败、异常、超时、跳过和重名', () => {
  const modules = [
    moduleOf('tests/a.spec.ts', [
      ['通过', 'passed'],
      ['断言', 'failed', { name: 'AssertionError', message: '不相等' }],
      ['异常', 'failed', { name: 'TypeError', message: '没有这个函数' }],
      ['超时', 'failed', { name: 'Error', message: 'Test timed out in 5000ms.' }],
      ['跳过', 'skipped'],
      ['重名', 'passed'],
      ['重名', 'failed', { name: 'AssertionError', message: '不相等' }],
    ]),
    moduleOf('tests/b.spec.ts', [['断言', 'passed']]),
  ]
  expect(reportOf(modules as unknown as Args[0], [], 'failed')).toEqual({
    cases: {
      'tests/a.spec.ts > 通过': 'passed',
      'tests/a.spec.ts > 断言': ['AssertionError'],
      'tests/a.spec.ts > 异常': ['TypeError'],
      'tests/a.spec.ts > 超时': ['TimeoutError'],
      'tests/a.spec.ts > 跳过': 'skipped',
      'tests/a.spec.ts > 重名': 'duplicate',
      'tests/b.spec.ts > 断言': 'passed',
    },
  })
})

it('收集失败和未捕获异常记成整轮错误，编译失败单独标明', () => {
  const failed = (message: string) => reportOf([moduleOf('tests/a.spec.ts', [], [message])] as unknown as Args[0], [], 'failed').error
  expect(failed('找不到模块')).toBe('tests/a.spec.ts 找不到模块')
  expect(failed('Transform failed with 1 error')).toBe('编译错：tests/a.spec.ts Transform failed with 1 error')
  const hookFailed = moduleOf('tests/a.spec.ts', [], [], ['钩子失败'])
  expect(reportOf([hookFailed] as unknown as Args[0], [], 'failed').error).toBe('tests/a.spec.ts 钩子失败')
  expect(reportOf([], [{ message: '没人接的拒绝' }] as unknown as Args[1], 'failed').error).toBe('没人接的拒绝')
})
