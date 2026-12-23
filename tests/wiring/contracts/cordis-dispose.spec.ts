import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'

it('卸载契约（真 cordis）：inject 回调返回的异步 disposer，重启（改配置）与删插件（热重载）都先 await 完它', async () => {
  const host = new Context()
  host.provide('commands' as never, {} as never)
  const order: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let applies = 0
  const probe = {
    name: 'probe',
    apply(p: Context) {
      const n = ++applies
      order.push(`apply ${n}`)
      p.inject(['commands' as never], () => async () => { order.push(`dispose ${n}`); await gate; order.push(`disposed ${n}`) })
    },
  }
  const fiber = await host.plugin(probe)
  const restarting = fiber.restart()
  for (let i = 0; i < 3; i++) await new Promise<void>(resolve => setImmediate(resolve))
  expect(order).toEqual(['apply 1', 'dispose 1'])
  release()
  await restarting
  expect(order).toEqual(['apply 1', 'dispose 1', 'disposed 1', 'apply 2'])
  // 热重载先删插件、await 旧 fiber 再装新实现：await 返回时 disposer 已跑完
  host.registry.delete(probe)
  await fiber.await()
  expect(order.slice(-2)).toEqual(['dispose 2', 'disposed 2'])
  await host.fiber.dispose()
})
