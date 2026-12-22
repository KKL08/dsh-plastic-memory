import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveSessionReview } from '../../src/governance/session-review.ts'
import type { Scope } from '../../src/scope.ts'
import {
  GLOBAL, SAY_ENGLISH, SAY_PNPM, W, dialogueOf, dream, dropWorld, enableReview, logOf, markOf, newWorld, sec, turn, user, assistant,
  type ReviewWorld,
} from '../helpers/session-review-world.ts'

// 回看补记什么时候生效、从哪一刻起读：两个开关合起来的有效值和开关代次

let w: ReviewWorld
beforeEach(async () => { w = await newWorld() })
afterEach(async () => { await dropWorld(w) })

type Mode = 'on' | 'off' | 'follow'
const MODES: Mode[] = ['on', 'off', 'follow']

async function setSwitches(scope: Scope, dreams: Mode, review: Mode) {
  // 默认值都开着：跟随时等于开
  await w.dreams.setEnabled('all', true)
  await w.dreams.setSessionReview('all', true)
  if (dreams !== 'follow') await w.dreams.setEnabled(scope, dreams === 'on')
  if (review !== 'follow') await w.dreams.setSessionReview(scope, review === 'on')
}

describe('生效矩阵（梦境开关 × 补记开关 × 范围 × 发起方）', () => {
  for (const scope of [W, GLOBAL]) {
    for (const dreams of MODES) {
      for (const review of MODES) {
        for (const by of ['auto', 'manual'] as const) {
          const isOn = scope.kind === 'workspace' && dreams !== 'off' && review !== 'off'
          it(`${scope.kind} 梦境${dreams} 补记${review} ${by}：${isOn ? '读会话' : '一个会话都不读'}`, async () => {
            await setSwitches(scope, dreams, review)
            await dream(w, scope, by)
            expect(w.readCalls.length).toBe(isOn ? 1 : 0)
          })
        }
      }
    }
  }
})

describe('开关代次和开启时刻', () => {
  const state = async () => resolveSessionReview(await w.dreams.read(), W)

  it('由关变开时代次加一、开启时刻记那一刻；之后一直开着不变', async () => {
    w.switchAt = 1000
    await enableReview(w)
    expect(await state()).toEqual({ isOn: true, gen: 1, since: 1000 })
    w.switchAt = 2000
    await w.dreams.setSessionReview(W, true)
    expect(await state()).toEqual({ isOn: true, gen: 1, since: 1000 })
  })

  it('跟随默认值改成单独设置、或单独设置切回跟随，有效值不变时代次和开启时刻都不变', async () => {
    w.switchAt = 1000
    await w.dreams.setEnabled('all', true)
    await w.dreams.setSessionReview('all', true)
    expect(await state()).toEqual({ isOn: true, gen: 1, since: 1000 })
    w.switchAt = 2000
    await w.dreams.setSessionReview(W, true)
    await w.dreams.setEnabled(W, true)
    expect(await state()).toEqual({ isOn: true, gen: 1, since: 1000 })
    w.switchAt = 3000
    await w.dreams.setSessionReview(W, 'follow')
    expect(await state()).toEqual({ isOn: true, gen: 1, since: 1000 })
  })

  it('项目自己开着时改默认值不影响它；项目跟随时默认值由关变开就开启新代次', async () => {
    w.switchAt = 1000
    await w.dreams.setEnabled('all', true)
    await w.dreams.setSessionReview(W, true)
    const other: Scope = { kind: 'workspace', workspacePath: '/proj/b' }
    w.switchAt = 2000
    await w.dreams.setSessionReview('all', true)
    expect(resolveSessionReview(await w.dreams.read(), W)).toEqual({ isOn: true, gen: 1, since: 1000 })
    expect(resolveSessionReview(await w.dreams.read(), other)).toEqual({ isOn: true, gen: 1, since: 2000 })
    w.switchAt = 3000
    await w.dreams.setSessionReview('all', false)
    expect(resolveSessionReview(await w.dreams.read(), W)).toEqual({ isOn: true, gen: 1, since: 1000 })
    expect(resolveSessionReview(await w.dreams.read(), other)).toEqual({ isOn: false })
    w.switchAt = 4000
    await w.dreams.setSessionReview('all', true)
    expect(resolveSessionReview(await w.dreams.read(), other)).toEqual({ isOn: true, gen: 2, since: 4000 })
  })

  it('梦境开关关着的那段也算补记关着：梦境关了再开，补记开启新代次', async () => {
    w.switchAt = 1000
    await enableReview(w)
    w.switchAt = 2000
    await w.dreams.setEnabled(W, false)
    expect(await state()).toEqual({ isOn: false })
    w.switchAt = 3000
    await w.dreams.setEnabled(W, true)
    expect(await state()).toEqual({ isOn: true, gen: 2, since: 3000 })
  })

  it('全局范围恒不生效', async () => {
    await w.dreams.setEnabled('all', true)
    await w.dreams.setSessionReview('all', true)
    await w.dreams.setEnabled(GLOBAL, true)
    await w.dreams.setSessionReview(GLOBAL, true)
    expect(resolveSessionReview(await w.dreams.read(), GLOBAL)).toEqual({ isOn: false })
  })
})

describe('读取起点', () => {
  it('开启时刻之前的消息不进提示词', async () => {
    w.switchAt = sec(5)
    await enableReview(w)
    await dream(w)
    expect(dialogueOf(w)).toContain(SAY_PNPM)
    expect(dialogueOf(w)).not.toContain(SAY_ENGLISH)
  })

  it('关后再开：开着期间写的水位作废，关着那段的消息不读，从新的开启时刻读起', async () => {
    await enableReview(w)
    await dream(w)
    expect((await markOf(w))?.seq).toBe(6)
    w.switchAt = sec(20)
    await w.dreams.setSessionReview(W, false)
    w.sessions.set('s1', logOf('s1', [
      turn(0, sec(0)), user(1, SAY_ENGLISH, sec(1)), assistant(2, '好的', sec(2)), turn(3, sec(3)), user(4, '凑数', sec(4)), assistant(5, '嗯', sec(5)), assistant(6, '明白', sec(12)),
      user(7, '关着的时候说的话', sec(21)), user(8, '重新打开以后说的话', sec(30)),
    ]))
    w.switchAt = sec(25)
    await w.dreams.setSessionReview(W, true)
    await dream(w)
    expect(w.reviewPrompts).toHaveLength(2)
    expect(dialogueOf(w, 1)).toContain('重新打开以后说的话')
    expect(dialogueOf(w, 1)).not.toContain('关着的时候说的话')
    expect(await markOf(w)).toMatchObject({ seq: 8, gen: 2 })
  })

  it('一直开着时从水位之后接着读', async () => {
    await enableReview(w)
    await dream(w)
    const log = w.sessions.get('s1')!
    w.sessions.set('s1', { ...log, events: [...log.events, user(7, '后来补的一句', sec(40))] })
    await dream(w)
    expect(dialogueOf(w, 1)).toContain('后来补的一句')
    expect(dialogueOf(w, 1)).not.toContain(SAY_PNPM)
  })
})

