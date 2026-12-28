import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { ATTRIBUTION_BASES, type ProjectAttribution, type SessionFacts } from '../../src/capabilities/project-attribution.ts'
import { createCordisHostSession } from '../../src/hosts/dsh/cordis-host-session.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession } from '../helpers/host-session.ts'
import { manualTimers } from '../helpers/manual-timers.ts'
import { FAKE_SECRET } from '../helpers/secrets.ts'

// 一场对话每一轮只认一次归属：发送点、模型调用的工具用同一个结果，记忆页的命令每次现认。
// 项目归属是替身，由用例决定这一刻归哪、什么时候答；计时器手动走。

const execOf = (session: Session) => fakeExec({ agent: { session, options: {} } as unknown as ToolRunContext['agent'] })
const attributedTo = (projectKey: string, basis: ProjectAttribution['basis'] = 'host-membership'): ProjectAttribution => ({ projectKey, currentDir: projectKey, basis, isProvisional: false })

function world() {
  const timers = manualTimers()
  const asked: SessionFacts[] = []
  const recorded: Array<[cwd: string | undefined, attribution: ProjectAttribution]> = []
  const recordedSessions: Array<[sessionId: string | undefined, projectKey: string | undefined]> = []
  const settled: Array<[session: object, projectKey: string | undefined]> = []
  const warnings: string[] = []
  const w = {
    timers, asked, recorded, recordedSessions, settled, warnings, session: hostSession('s1', { cwd: '/dir' }),
    /** 此刻问归属会得到什么；用例随时可换。 */
    answer: async (): Promise<ProjectAttribution> => attributedTo('/a'),
  }
  const host = createCordisHostSession({
    lookup: () => undefined, logger: { warn: message => { if (!message.includes('turnBoundary')) warnings.push(message) } }, timers,
    attribution: { ofSession: facts => { asked.push(facts); return w.answer() } },
    onAttributed: ({ cwd, sessionId }, attribution) => { recorded.push([cwd, attribution]); recordedSessions.push([sessionId, attribution.projectKey]) },
    onTurnSettled: (session, attribution) => { settled.push([session, attribution.projectKey]) },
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

  it('交出归属时带上对话 id：下一轮换了项目，交出的是这场对话的新项目', async () => {
    const w = world()
    await w.send(1)
    w.answer = async () => attributedTo('/b')
    await w.tool()
    expect(w.recordedSessions).toEqual([['s1', '/a']])
    await w.send(2)
    expect(w.recordedSessions).toEqual([['s1', '/a'], ['s1', '/b']])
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

  it('错误文字里带密钥：日志里遮掉', async () => {
    const w = world()
    w.answer = async () => { throw new Error(`ENOENT: realpath '/work/${FAKE_SECRET.sk}/repo'`) }
    await w.send(1)
    expect(w.warnings).toEqual([expect.stringContaining('这一轮没认出对话归哪个项目')])
    expect(w.warnings.join('\n')).not.toContain(FAKE_SECRET.sk)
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

describe('每一轮定下来时交出去', () => {
  const flush = () => new Promise(resolve => setImmediate(resolve))

  it('一轮交一次，键没变也交；预热和记忆页的命令不交', async () => {
    const w = world()
    await w.host.prewarm(w.session)
    await w.command()
    expect(w.settled).toEqual([])
    await Promise.all([w.send(1), w.send(1), w.tool()])
    await w.send(1)
    expect(w.settled).toEqual([[w.session, '/a']])
    await w.send(2)
    w.answer = async () => attributedTo('/b')
    await w.send(3)
    expect(w.settled.map(([, key]) => key)).toEqual(['/a', '/a', '/b'])
  })

  it('这一轮认得慢、沿用上一轮：交的是沿用的那个，晚回来的不交', async () => {
    const w = world()
    await w.send(1)
    const slow = pending()
    w.answer = slow.answer
    const second = w.send(2)
    while (w.timers.pending > 0) w.timers.fire()
    await second
    slow.settle(attributedTo('/b'))
    await flush()
    expect(w.settled.map(([, key]) => key)).toEqual(['/a', '/a'])
  })

  it('第一轮过了时限：这时不交，认出来时交', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const first = w.send(1)
    while (w.timers.pending > 0) w.timers.fire()
    await first
    expect(w.settled).toEqual([])
    slow.settle(attributedTo('/a'))
    await flush()
    expect(w.settled).toEqual([[w.session, '/a']])
  })

  it('已经开了下一轮，上一轮的结果才回来：不交', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    void w.send(1)
    w.answer = async () => attributedTo('/b')
    await w.send(2)
    slow.settle(attributedTo('/a'))
    await flush()
    expect(w.settled.map(([, key]) => key)).toEqual(['/b'])
  })
})

describe('按对话 id 找这一轮的归属', () => {
  it('这一轮定下之后找得到，跟着每一轮走；只查不认，预热和记忆页的命令的结果不算', async () => {
    const w = world()
    await w.host.prewarm(w.session)
    await w.command()
    const asked = w.asked.length
    expect(w.host.turnAttributionOf('s1')).toBeUndefined()
    expect(w.asked).toHaveLength(asked)
    await w.send(1)
    w.answer = async () => attributedTo('/b')
    expect(w.host.turnAttributionOf('s1')).toEqual(attributedTo('/a'))
    await w.send(2)
    expect(w.host.turnAttributionOf('s1')).toEqual(attributedTo('/b'))
    expect(w.host.turnAttributionOf('s2')).toBeUndefined()
  })

  it('这一轮结束后找不到，开了下一轮又找得到；下一轮认得慢时照旧沿用', async () => {
    const w = world()
    await w.send(1)
    w.host.endTurn(w.session)
    expect(w.host.turnAttributionOf('s1')).toBeUndefined()
    w.answer = pending().answer
    const second = w.send(2)
    expect(w.host.turnAttributionOf('s1')).toBeUndefined()
    while (w.timers.pending > 0) w.timers.fire()
    expect(await second).toBe('/a')
    expect(w.host.turnAttributionOf('s1')).toEqual(attributedTo('/a'))
  })

  it('热重载之后由工具先认出来、那一轮已经结束：被下一轮认领后又找得到', async () => {
    const w = world()
    await w.tool()
    w.host.endTurn(w.session)
    expect(w.host.turnAttributionOf('s1')).toBeUndefined()
    await w.send(7)
    expect(w.host.turnAttributionOf('s1')).toEqual(attributedTo('/a'))
  })

  it('对话结束后找不到；同一个 id 已经重新打开的，结束的是旧的那个就不影响', async () => {
    const w = world()
    await w.send(1)
    w.host.endTurn(w.session)
    expect(w.host.turnAttributionOf('s1')).toBeUndefined()
    const reopened = hostSession('s1', { cwd: '/dir' })
    await w.host.attributionAt(reopened, 1)
    w.host.endTurn(w.session)
    expect(w.host.turnAttributionOf('s1')).toEqual(attributedTo('/a'))
  })
})

describe('会话归属视图只记没有被取代的结果', () => {
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const keys = (w: ReturnType<typeof world>) => w.recorded.map(([, attribution]) => attribution.projectKey)

  it('上一轮的结果晚回来，这时下一轮已经定了：不记', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const first = w.send(1)
    while (w.timers.pending > 0) w.timers.fire()
    await first
    w.answer = async () => attributedTo('/b')
    await w.send(2)
    slow.settle(attributedTo('/a'))
    await flush()
    expect(keys(w)).toEqual(['/b'])
  })

  it('预热晚回来，这时已经有一轮定了：不记，下一轮正在认的时候也不记', async () => {
    const w = world()
    const [early, late] = [pending(), pending()]
    w.answer = early.answer
    const first = w.host.prewarm(w.session)
    w.answer = late.answer
    const second = w.host.prewarm(w.session)
    w.answer = async () => attributedTo('/b')
    await w.send(1)
    early.settle(attributedTo('/a'))
    await first
    w.answer = pending().answer
    void w.send(2)
    late.settle(attributedTo('/a'))
    await second
    expect(keys(w)).toEqual(['/b'])
  })

  it('这一轮认得慢、沿用上一轮：晚回来的不记；沿用的也不重记，盖不掉记忆页的命令刚认出的', async () => {
    const w = world()
    await w.send(1)
    w.answer = async () => attributedTo('/b')
    await w.command()
    const slow = pending()
    w.answer = slow.answer
    const second = w.send(2)
    while (w.timers.pending > 0) w.timers.fire()
    await second
    slow.settle(attributedTo('/c'))
    await flush()
    expect(keys(w)).toEqual(['/a', '/b'])
  })

  it('第一轮过了时限才认出来、还没有下一轮：照记；记忆页的命令每次都记', async () => {
    const w = world()
    const slow = pending()
    w.answer = slow.answer
    const first = w.send(1)
    while (w.timers.pending > 0) w.timers.fire()
    await first
    slow.settle(attributedTo('/a'))
    await flush()
    w.answer = async () => attributedTo('/b')
    await w.command()
    await w.command()
    expect(keys(w)).toEqual(['/a', '/b', '/b'])
  })
})
