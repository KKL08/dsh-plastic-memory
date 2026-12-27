import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { ATTRIBUTION_BASES, type ProjectAttribution, type SessionFacts } from '../../src/capabilities/project-attribution.ts'
import { createCordisHostSession } from '../../src/cordis-host-session.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { manualTimers } from '../helpers/manual-timers.ts'

// 一场对话每一轮只认一次归属：发送点、模型调用的工具用同一个结果，记忆页的命令每次现认。
// 项目归属是替身，由用例决定这一刻归哪、什么时候答；计时器手动走。

const execOf = (session: Session) => fakeExec({ agent: { session, options: {} } as unknown as ToolRunContext['agent'] })
const attributedTo = (projectKey: string, basis: ProjectAttribution['basis'] = 'host-membership'): ProjectAttribution => ({ projectKey, currentDir: projectKey, basis, isProvisional: false })

function world() {
  const timers = manualTimers()
  const asked: SessionFacts[] = []
  const recorded: Array<[cwd: string | undefined, attribution: ProjectAttribution]> = []
  const warnings: string[] = []
  const w = {
    timers, asked, recorded, warnings, session: hostSession('s1', { cwd: '/dir' }),
    /** 此刻问归属会得到什么；用例随时可换。 */
    answer: async (): Promise<ProjectAttribution> => attributedTo('/a'),
  }
  const host = createCordisHostSession({
    lookup: () => undefined, logger: { warn: message => { if (!message.includes('turnBoundary')) warnings.push(message) } }, timers,
    attribution: { ofSession: facts => { asked.push(facts); return w.answer() } },
    onAttributed: (cwd, attribution) => { recorded.push([cwd, attribution]) },
  })
  return Object.assign(w, {
    host,
    /** 第 turn 轮的一个发送点；不给轮号是压缩后的重试。 */
    send: async (turn?: number) => (await host.attributionAt(w.session, turn))?.projectKey,
    tool: async () => (await host.contextOf(execOf(w.session))).workspacePath,
    save: async () => (await host.saveContextOf(execOf(w.session))).workspacePath,
    command: async () => (await host.commandContextOf(execOf(w.session))).workspacePath,
  })
}

/** 由用例决定什么时候答的一次归属。 */
function pending() {
  let settle!: (attribution: ProjectAttribution) => void
  let fail!: (error: Error) => void
  const promise = new Promise<ProjectAttribution>((resolve, reject) => { settle = resolve; fail = reject })
  return { answer: () => promise, settle, fail }
}

describe('一轮只认一次', () => {
  it('同一轮里并发的几个发送点和工具调用共用一次；之后的步、重试、工具都不再认', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const concurrent = Promise.all([w.send(1), w.send(1), w.tool(), w.save(), w.send()])
    slow.settle(attributedTo('/a'))
    expect(await concurrent).toEqual(['/a', '/a', '/a', '/a', '/a'])
    expect([await w.send(1), await w.send(), await w.tool()]).toEqual(['/a', '/a', '/a'])
    expect(w.asked).toEqual([{ sessionId: 's1', cwd: '/dir', parentSessionId: undefined, delegationDepth: 0 }])
  })

  it('一轮当中归属变了：这一轮的步、重试、工具不变，记忆页的命令立刻用新的，下一轮都换', async () => {
    const w = world()
    await w.send(1)
    w.answer = async () => attributedTo('/b')
    expect([await w.tool(), await w.save(), await w.send(1), await w.send()]).toEqual(['/a', '/a', '/a', '/a'])
    expect(await w.command()).toBe('/b')
    expect(await w.tool()).toBe('/a')
    expect([await w.send(2), await w.tool(), await w.save()]).toEqual(['/b', '/b', '/b'])
  })

  it('记忆页的命令每次都现认，不留给之后的工具用', async () => {
    const w = world()
    expect(await w.command()).toBe('/a')
    expect(await w.command()).toBe('/a')
    expect(w.asked).toHaveLength(2)
    w.answer = async () => attributedTo('/b')
    expect(await w.tool()).toBe('/b')
  })

  it('插件重载后先调用工具：当场认并记下；下一个发送点接着用、不再认，再下一轮照常认', async () => {
    const w = world()
    expect([await w.tool(), await w.save()]).toEqual(['/a', '/a'])
    w.answer = async () => attributedTo('/b')
    expect([await w.send(7), await w.tool(), await w.send(7)]).toEqual(['/a', '/a', '/a'])
    expect(w.asked).toHaveLength(1)
    expect(await w.send(8)).toBe('/b')
  })

  it('工具认到一半，发送点来了：等同一次', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const both = Promise.all([w.tool(), w.send(7)])
    slow.settle(attributedTo('/a'))
    expect(await both).toEqual(['/a', '/a'])
    expect(w.asked).toHaveLength(1)
  })

  it('没有项目也是认出来的结果，不反复认', async () => {
    const w = world()
    w.answer = async () => ({ basis: 'none', isProvisional: false })
    expect(await w.host.attributionAt(w.session, 1)).toStrictEqual({ basis: 'none', isProvisional: false })
    expect(await w.tool()).toBeUndefined()
    expect(w.asked).toHaveLength(1)
  })

  it('按会话对象分开记：id 相同的另一个会话对象自己认', async () => {
    const w = world()
    await w.send(1)
    w.answer = async () => attributedTo('/b')
    expect((await w.host.contextOf(execOf(hostSession('s1', { cwd: '/dir' })))).workspacePath).toBe('/b')
  })
})

describe('预热', () => {
  it('结果不当这场对话的归属用：第一轮重新认', async () => {
    const w = world()
    w.answer = async () => attributedTo('/old')
    await w.host.prewarm(w.session)
    w.answer = async () => attributedTo('/new')
    expect([await w.send(1), await w.tool()]).toEqual(['/new', '/new'])
  })

  it('比第一轮的正式结果晚回来：盖不掉它；还没回来时，第一轮也不等它', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const prewarmed = w.host.prewarm(w.session)
    w.answer = async () => attributedTo('/new')
    expect(await w.send(1)).toBe('/new')
    slow.settle(attributedTo('/old'))
    await prewarmed
    expect([await w.send(1), await w.tool()]).toEqual(['/new', '/new'])
  })

  it.each(ATTRIBUTION_BASES.map(basis => [basis, ['primary-folder', 'session-folder', 'none'].includes(basis)] as const))('依据是 %s：预热的结果标成暂定为 %s；发送点、工具、命令的结果都不是暂定', async (basis, isProvisional) => {
    const w = world()
    w.answer = async () => attributedTo('/a', basis)
    expect(await w.host.prewarm(w.session)).toEqual({ ...attributedTo('/a', basis), isProvisional })
    expect(await w.host.attributionAt(w.session, 1)).toEqual(attributedTo('/a', basis))
    await w.command()
    const fresh = world()
    fresh.answer = w.answer
    await fresh.tool()
    expect([...w.recorded, ...fresh.recorded].map(([cwd, attribution]) => [cwd, attribution.isProvisional])).toEqual([
      ['/dir', isProvisional], ['/dir', false], ['/dir', false], ['/dir', false],
    ])
  })
})

describe('认得慢，过了等待时限', () => {
  it('有上一轮的：这一轮沿用它，晚回来的结果不改这一轮；下一轮再认', async () => {
    const w = world()
    await w.send(1)
    const slow = pending()
    w.answer = slow.answer
    const second = w.send(2)
    expect(await w.timers.scheduled()).toBe(1500)
    while (w.timers.pending > 0) w.timers.fire()
    expect(await second).toBe('/a')
    expect(await w.tool()).toBe('/a')
    slow.settle(attributedTo('/b'))
    await slow.answer()
    expect([await w.send(2), await w.tool(), await w.send()]).toEqual(['/a', '/a', '/a'])
    expect(w.asked).toHaveLength(2)
    expect(await w.send(3)).toBe('/b')
  })

  it('第一轮就慢：这一步答不出，工具等它认完；回来之后记成这一轮的，不再认', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const first = w.host.attributionAt(w.session, 1)
    while (w.timers.pending > 0) w.timers.fire()
    expect(await first).toBeUndefined()
    const tool = w.tool()
    slow.settle(attributedTo('/a'))
    expect(await tool).toBe('/a')
    expect(await w.send(1)).toBe('/a')
    expect(w.asked).toHaveLength(1)
  })

  it('第一轮到结束都没认完，第二轮另认：第一轮的结果晚回来不算数', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const first = w.send(1)
    while (w.timers.pending > 0) w.timers.fire()
    await first
    w.answer = async () => attributedTo('/b')
    expect(await w.send(2)).toBe('/b')
    slow.settle(attributedTo('/a'))
    await slow.answer()
    expect([await w.send(2), await w.tool()]).toEqual(['/b', '/b'])
  })

  it('还在等的那一轮被中止、紧接着开下一轮，又慢：沿用最近认出来的那次', async () => {
    const w = world()
    await w.send(1)
    w.answer = pending().answer
    void w.send(2)
    const third = w.send(3)
    while (w.timers.pending > 0) w.timers.fire()
    expect(await third).toBe('/a')
  })
})

describe('认的时候出错', () => {
  const broken = async (): Promise<ProjectAttribution> => { throw new Error('读盘出错') }

  it('有上一轮的：这一轮沿用它；下一轮再认，恢复了就用新的', async () => {
    const w = world()
    await w.send(1)
    w.answer = broken
    expect([await w.send(2), await w.tool()]).toEqual(['/a', '/a'])
    expect(w.warnings).toEqual([expect.stringContaining('读盘出错')])
    w.answer = async () => attributedTo('/b')
    expect([await w.send(2), await w.send(3)]).toEqual(['/a', '/b'])
  })

  it('第一轮出错、同一轮的重试才认出来：只算这一轮的，下一轮照常认', async () => {
    const w = world()
    w.answer = broken
    expect(await w.send(1)).toBeUndefined()
    w.answer = async () => attributedTo('/a')
    expect([await w.send(), await w.tool()]).toEqual(['/a', '/a'])
    w.answer = async () => attributedTo('/b')
    expect([await w.send(2), await w.tool()]).toEqual(['/b', '/b'])
  })

  it('还不知道是第几轮时出错：之后工具认出来的，由下一个发送点认领', async () => {
    const w = world()
    w.answer = broken
    await expect(w.tool()).rejects.toThrow('读盘出错')
    w.answer = async () => attributedTo('/a')
    expect(await w.tool()).toBe('/a')
    w.answer = async () => attributedTo('/b')
    expect([await w.send(7), await w.send(8)]).toEqual(['/a', '/b'])
  })

  it('第一轮就出错：不记成没有项目，这一轮的下一步就再认；工具照常报错', async () => {
    const w = world()
    w.answer = broken
    expect(await w.host.attributionAt(w.session, 1)).toBeUndefined()
    await expect(w.tool()).rejects.toThrow('读盘出错')
    w.answer = async () => attributedTo('/a')
    expect([await w.send(1), await w.tool()]).toEqual(['/a', '/a'])
  })
})
