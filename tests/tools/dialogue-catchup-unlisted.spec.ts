import { afterEach, describe, expect, it } from 'vitest'
import { unlistedDialogue, type StatAnswer } from '../helpers/unlisted-dialogue.ts'

// 宿主列会话时，表头解析不了的会被跳过、不报错。对账时清单里少了一个会话，日志其实还在：不能当成会话删了去清它的原话。

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => { await cleanup?.() })

async function world(options: Parameters<typeof unlistedDialogue>[0]) {
  const w = await unlistedDialogue(options)
  cleanup = w.close
  return w
}

const absent: StatAnswer = async () => undefined
const unreadable: StatAnswer = async () => { throw new Error('unsupported session format') }

/**
 * 收过 old 的原话之后，宿主的清单里不再有它，再对一次账。
 * deleted：日志真的删了，按 id 查元数据答没有；header-unreadable：日志还在，按 id 查元数据会抛错。两种读日志都抛错。
 */
async function reconciled(state: 'deleted' | 'header-unreadable') {
  const w = await world({ stat: state === 'deleted' ? absent : unreadable })
  const before = await w.reconcile()
  w.unlist('old')
  return { before, after: await w.reconcile() }
}

it('会话真的删了：下次对账清掉它的原话', async () => {
  expect(await reconciled('deleted')).toEqual({ before: ['cur', 'old'], after: ['cur'] })
})

describe('日志还在、按会话标识查会抛错，宿主的清单里没有它', () => {
  it('前提：之前收过它的原话', async () => {
    expect((await reconciled('header-unreadable')).before).toEqual(['cur', 'old'])
  })

  it('它的原话留着', async () => {
    expect((await reconciled('header-unreadable')).after).toEqual(['cur', 'old'])
  })

  it('一直查不出就一直留着，日志只说一次；之后真的删了照样清掉', async () => {
    const w = await world({ stat: unreadable })
    await w.reconcile()
    w.unlist('old')
    await w.reconcile()
    expect(await w.reconcile()).toEqual(['cur', 'old'])
    expect(w.asked).toEqual(['old', 'old'])
    expect(w.warnings.filter(line => line.includes('原话记录先留着'))).toEqual([expect.stringMatching(/"old".*unsupported session format/)])
    w.answer(absent)
    expect(await w.reconcile()).toEqual(['cur'])
  })

  it('用户标了不回看：不问宿主，照样清掉', async () => {
    const w = await world({ stat: unreadable })
    await w.reconcile()
    w.unlist('old')
    w.marked.add('old')
    expect(await w.reconcile()).toEqual(['cur'])
    expect(w.asked).toEqual([])
  })
})

it('同时少了几个会话：各按自己的答案留或清，还查得到的也留着', async () => {
  const w = await world({
    others: ['broken', 'gone', 'late'],
    stat: async id => (id === 'broken' ? unreadable(id) : id === 'late' ? { header: { id } } : undefined),
  })
  expect(await w.reconcile()).toEqual(['broken', 'cur', 'gone', 'late'])
  w.unlist('broken', 'gone', 'late')
  expect(await w.reconcile()).toEqual(['broken', 'cur', 'late'])
})

it('宿主不能按会话标识查元数据：照清单清掉', async () => {
  const w = await world({ stat: null })
  await w.reconcile()
  w.unlist('old')
  expect(await w.reconcile()).toEqual(['cur'])
})
