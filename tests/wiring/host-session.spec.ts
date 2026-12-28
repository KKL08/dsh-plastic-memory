import { describe, expect, it } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import { createCordisHostSession } from '../../src/hosts/dsh/cordis-host-session.ts'
import { UNKNOWN_SESSION_ID } from '../../src/tools/host-session.ts'
import { attributionBy } from '../helpers/attribution.ts'
import { fakeExec } from '../helpers/exec.ts'
import { hostSession as session } from '../helpers/host-session.ts'

// 宿主会话适配器：假查找、假投影、假会话查询、假模型都在宿主边界，适配器本身用真的

const execOf = (s?: Session, options: { provider?: string; model?: string } = {}) =>
  fakeExec(s === undefined ? {} : { agent: { session: s, options } as unknown as ToolRunContext['agent'] })

/** services：按名字给的宿主服务；值是函数时每次查找调用它（可以抛错）。 */
function boot(services: Record<string, unknown> = {}) {
  const warnings: string[] = []
  const host = createCordisHostSession({
    lookup: name => {
      const v = services[name]
      return typeof v === 'function' ? (v as () => unknown)() : v
    },
    logger: { warn: message => { warnings.push(message) } },
    attribution: attributionBy(cwd => `/ws${cwd}`),
  })
  return { host, warnings }
}

/** 投影注册表替身：按键给状态；值是函数时调用它（可以抛错）。 */
const projections = (states: Record<string, unknown>) => ({
  stateOf: (_s: object, key: string) => {
    const v = states[key]
    return typeof v === 'function' ? (v as () => unknown)() : v
  },
})
const throwing = () => { throw new Error('boom') }

describe('宿主服务缺席、未注册、调用抛错时各自退化，同一会话同一类退化只警告一次', () => {
  const turnAnchorCases: Array<[string, Record<string, unknown>, string]> = [
    ['服务缺席', {}, 'service is absent'],
    ['投影未注册', { sessionProjections: projections({}) }, 'not registered'],
    ['查找抛错', { sessionProjections: throwing }, 'threw'],
    ['读取抛错', { sessionProjections: projections({ turnBoundary: throwing }) }, 'threw: Error: boom'],
    ['没有开着的轮', { sessionProjections: projections({ turnBoundary: { openTurnStartSeq: null } }) }, 'no open turn'],
    ['投影缺字段', { sessionProjections: projections({ turnBoundary: {} }) }, 'undefined'],
  ]
  it.each(turnAnchorCases)('证据锚读不到 turnBoundary（%s）：起点为不知道，每个会话警告一次', async (_label, services, reason) => {
    const { host, warnings } = boot(services)
    const a = session('sess-a')
    expect((await host.contextOf(execOf(a))).session.turnStartSeq).toBeUndefined()
    await host.contextOf(execOf(a))
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('sess-a')
    expect(warnings[0]).toContain(reason)
    await host.contextOf(execOf(session('sess-b')))
    expect(warnings).toHaveLength(2)
  })

  it('证据锚读得到：起点取投影的 openTurnStartSeq，终点是 seq - 1，不警告', async () => {
    const { host, warnings } = boot({ sessionProjections: projections({ turnBoundary: { openTurnStartSeq: 3 } }) })
    const at = (seq: number) => ({ header: { id: 'sess-a' }, seq }) as unknown as Session
    expect((await host.contextOf(execOf(at(7)))).session).toMatchObject({ turnStartSeq: 3, lastSeq: 6 })
    expect((await host.contextOf(execOf(at(0)))).session.lastSeq).toBe(0)
    expect(warnings).toEqual([])
  })

  const modeCases: Array<[string, Record<string, unknown>, string]> = [
    ['服务缺席', {}, 'service is absent'],
    ['投影未注册', { sessionProjections: projections({ turnBoundary: { openTurnStartSeq: 0 } }) }, 'not registered'],
    ['读取抛错', { sessionProjections: projections({ turnBoundary: { openTurnStartSeq: 0 }, subagent: throwing }) }, 'threw'],
  ]
  it.each(modeCases)('子会话 mode 读不到（%s）：按一次性，每个会话警告一次', async (_label, services, reason) => {
    const { host, warnings } = boot(services)
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' })
    expect(host.modeOf(child)).toBe('one-shot')
    expect((await host.contextOf(execOf(child))).delegation?.mode).toBe('one-shot')
    const modeWarnings = warnings.filter(w => w.includes('subagent'))
    expect(modeWarnings).toHaveLength(1)
    expect(modeWarnings[0]).toContain('sess-child')
    expect(modeWarnings[0]).toContain(reason)
    expect(modeWarnings[0]).toContain('one-shot')
  })

  it('子会话 mode 读得到（可续、一次性、空状态）：照读，不警告', () => {
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' })
    for (const [state, mode] of [[{ identity: { mode: 'continuable' } }, 'continuable'], [{ identity: { mode: 'one-shot' } }, 'one-shot'], [{}, 'one-shot']] as const) {
      const { host, warnings } = boot({ sessionProjections: projections({ subagent: state }) })
      expect(host.modeOf(child)).toBe(mode)
      expect(warnings).toEqual([])
    }
  })

  it('同一会话不同原因各警告一次：证据锚与 mode 互不吞掉', async () => {
    const { host, warnings } = boot()
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' })
    await host.contextOf(execOf(child))
    await host.contextOf(execOf(child))
    expect(warnings.filter(w => w.includes('turnBoundary'))).toHaveLength(1)
    expect(warnings.filter(w => w.includes('subagent'))).toHaveLength(1)
  })

  it('更早的轮：读不到（缺席、抛错）按没有；lastTurn 大于 1 才算', () => {
    const s = session('sess-a')
    expect(boot().host.hasEarlierTurns(s)).toBe(false)
    expect(boot({ sessionProjections: throwing }).host.hasEarlierTurns(s)).toBe(false)
    expect(boot({ sessionProjections: projections({ turnBoundary: { lastTurn: 1 } }) }).host.hasEarlierTurns(s)).toBe(false)
    expect(boot({ sessionProjections: projections({ turnBoundary: { lastTurn: 2 } }) }).host.hasEarlierTurns(s)).toBe(true)
  })

  it('模型：会话的模型按路由请求配置优先、agent 选项兜底；llm 服务缺席或路由不全为 null', () => {
    const llm = { stream: async function* () {} }
    const routed = Object.assign(session('sess-a'), { requestHeader: () => ({ config: { provider: 'p1', model: 'm1' } }) })
    expect(boot({ llm }).host.llmOf(execOf(routed, { provider: 'p2', model: 'm2' }))?.model).toBe('m1')
    expect(boot({ llm }).host.llmOf(execOf(session('sess-b'), { provider: 'p2', model: 'm2' }))?.model).toBe('m2')
    expect(boot({ llm }).host.llmOf(execOf(session('sess-b'), { provider: 'p2' }))).toBeNull()
    expect(boot().host.llmOf(execOf(session('sess-b'), { provider: 'p2', model: 'm2' }))).toBeNull()
    expect(boot({ llm: throwing }).host.llmOf(execOf(session('sess-b'), { provider: 'p2', model: 'm2' }))).toBeNull()
  })

  it('默认模型：取 agentDefaultModel 的当前选择；服务缺席或读取抛错为 null', () => {
    const llm = { stream: async function* () {} }
    expect(boot({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } }).host.defaultLlm()?.model).toBe('m')
    expect(boot({ llm }).host.defaultLlm()).toBeNull()
    expect(boot({ llm, agentDefaultModel: { currentSelection: throwing } }).host.defaultLlm()).toBeNull()
  })

  it('选中的模型：按给的提供方、模型、推理强度无会话调用，每次另起一个派生的会话 id；llm 服务缺席为 null', async () => {
    const requests: Array<Record<string, unknown>> = []
    const llm = { stream: async function* (req: Record<string, unknown>) { requests.push(req); yield* [] } }
    const { host } = boot({ llm })
    await host.llmForRoute({ provider: 'provider-x', model: 'model-a', reasoningEffort: 'high' })!.complete({ system: 's', user: 'u' })
    await host.llmForRoute({ provider: 'provider-x', model: 'model-a' })!.complete({ system: 's', user: 'u' })
    expect(requests[0]).toMatchObject({ provider: 'provider-x', model: 'model-a', reasoningEffort: 'high', sessionId: expect.any(String) })
    expect(requests[1]).not.toHaveProperty('reasoningEffort')
    expect(requests[1]?.sessionId).not.toBe(requests[0]?.sessionId)
    expect(boot().host.llmForRoute({ provider: 'provider-x', model: 'model-a' })).toBeNull()
  })

  it('模型目录：宿主 llm 服务有列模型的方法时给出它；缺席、缺方法或查找抛错为 undefined', () => {
    const llm = { stream: async function* () {}, listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }
    expect(boot({ llm }).host.modelCatalog()).toBe(llm)
    expect(boot({ llm: { stream: llm.stream } }).host.modelCatalog()).toBeUndefined()
    expect(boot().host.modelCatalog()).toBeUndefined()
    expect(boot({ llm: throwing }).host.modelCatalog()).toBeUndefined()
  })

  it('模型请求带会话 id：借用会话时由该会话的 id 派生（不用原 id，宿主查不到它，不会把这次请求算进那个对话），无会话的默认模型每次另起一个；路由靠它的提供方（如 OpenCode Go）缺了会拒绝请求', async () => {
    const requests: Array<{ sessionId?: unknown }> = []
    const llm = { stream: async function* (req: { sessionId?: unknown }) { requests.push(req); yield* [] } }
    await boot({ llm }).host.llmOf(execOf(session('sess-a'), { provider: 'p', model: 'm' }))!.complete({ system: 's', user: 'u' })
    expect(requests[0]?.sessionId).toBe('plastic-memory-sess-a')
    const fallback = boot({ llm, agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } }).host
    await fallback.defaultLlm()!.complete({ system: 's', user: 'u' })
    await fallback.defaultLlm()!.complete({ system: 's', user: 'u' })
    expect(requests[1]?.sessionId).toEqual(expect.any(String))
    expect(requests[1]?.sessionId).not.toBe(requests[2]?.sessionId)
  })

  it('没有会话：会话 id 用哨兵，证据锚终点为 0、轮起点不知道，不带委派、不警告', async () => {
    const { host, warnings } = boot()
    const context = await host.contextOf(execOf())
    expect(context).toEqual({ workspacePath: undefined, usesGlobal: true, delegationDepth: 0, session: { id: UNKNOWN_SESSION_ID, lastSeq: 0, turnStartSeq: undefined } })
    expect(warnings).toEqual([])
  })
})

describe('会话归哪个项目', () => {
  it('把会话头里的四样事实交给项目归属：工具用这一轮认的那一次，记忆页的命令每次现认', async () => {
    const asked: unknown[] = []
    const host = createCordisHostSession({
      lookup: () => undefined, logger: { warn() {} },
      attribution: { ofSession: async facts => { asked.push(facts); return { projectKey: '/ws', currentDir: '/moved', basis: 'parent-session', isProvisional: false } } },
    })
    const child = session('sess-child', { cwd: '/a', delegationDepth: 2, parentSession: 'sess-main' })
    const facts = { sessionId: 'sess-child', cwd: '/a', parentSessionId: 'sess-main', delegationDepth: 2 }
    expect(await host.attributionAt(child, 1)).toEqual({ projectKey: '/ws', currentDir: '/moved', basis: 'parent-session', isProvisional: false })
    expect((await host.contextOf(execOf(child))).workspacePath).toBe('/ws')
    expect((await host.saveContextOf(execOf(child))).workspacePath).toBe('/ws')
    expect(asked).toEqual([facts])
    expect((await host.commandContextOf(execOf(child))).workspacePath).toBe('/ws')
    expect((await host.commandContextOf(execOf(child))).workspacePath).toBe('/ws')
    expect(asked).toEqual([facts, facts, facts])
  })

  it('同一个目录里的两场对话可以归不同的项目', async () => {
    const host = createCordisHostSession({
      lookup: () => undefined, logger: { warn() {} },
      attribution: { ofSession: async ({ sessionId }) => ({ projectKey: `/ws/${sessionId}`, basis: 'host-membership', isProvisional: false }) },
    })
    const [a, b] = [session('sess-a', { cwd: '/a' }), session('sess-b', { cwd: '/a' })]
    for (const contextOf of [host.contextOf, host.commandContextOf]) {
      expect((await contextOf(execOf(a))).workspacePath).toBe('/ws/sess-a')
      expect((await contextOf(execOf(b))).workspacePath).toBe('/ws/sess-b')
    }
  })

  it('记忆页命令有自己的上下文入口：除了项目怎么定，和模型工具的一样', async () => {
    const { host } = boot({ sessionProjections: projections({ turnBoundary: { openTurnStartSeq: 3 }, subagent: {} }) })
    for (const s of [undefined, session('sess-a', { cwd: '/a' }), session('sess-child', { cwd: '/a', delegationDepth: 1, parentSession: 'sess-a' })]) {
      const [command, tool] = [await host.commandContextOf(execOf(s)), await host.contextOf(execOf(s))]
      expect(JSON.stringify(command)).toBe(JSON.stringify(tool))
      expect(command.session.handle).toBe(s)
    }
  })

  it('没有会话、会话没有工作目录：缺的事实留空，委派深度为 0', async () => {
    const asked: unknown[] = []
    const host = createCordisHostSession({
      lookup: () => undefined, logger: { warn() {} },
      attribution: { ofSession: async facts => { asked.push(facts); return { basis: 'none', isProvisional: false } } },
    })
    await host.contextOf(execOf())
    await host.attributionAt(session('sess-main'), 1)
    expect(asked).toStrictEqual([
      { sessionId: undefined, cwd: undefined, parentSessionId: undefined, delegationDepth: 0 },
      { sessionId: 'sess-main', cwd: undefined, parentSessionId: undefined, delegationDepth: 0 },
    ])
  })
})

describe('从会话对象上取的几样：原样给出，不经解析、不包装', () => {
  it('会话对象同步给出，和上下文里的是同一个；没有会话为 undefined', async () => {
    const { host } = boot()
    const s = session('sess-a')
    expect(host.sessionOf(execOf(s))).toBe(s)
    expect((await host.contextOf(execOf(s))).session.handle).toBe(s)
    expect(host.sessionOf(execOf())).toBeUndefined()
  })

  it('工作目录是会话开头记的那个，和解析出的项目分开；会话没有工作目录时为 undefined', async () => {
    const { host } = boot()
    const context = await host.contextOf(execOf(session('sess-a', { cwd: '/a/sub' })))
    expect(context.workspacePath).toBe('/ws/a/sub')
    expect(context.session.cwd).toBe('/a/sub')
    expect((await host.contextOf(execOf(session('sess-b')))).session.cwd).toBeUndefined()
  })

  it('仍在上下文里的消息序号每次调用现读；清单缺失、不是一串整数时为 undefined', async () => {
    const { host } = boot()
    const surface: { nodes?: unknown } = { nodes: [1, 4] }
    const { inContextSeqs } = (await host.contextOf(execOf({ header: { id: 'sess-a' }, seq: 9, surface } as unknown as Session))).session
    expect(inContextSeqs!()).toEqual([1, 4])
    surface.nodes = [1, 4, 7]
    expect(inContextSeqs!()).toEqual([1, 4, 7])
    for (const nodes of [undefined, {}, ['1'], [1.5]]) {
      surface.nodes = nodes
      expect(inContextSeqs!()).toBeUndefined()
    }
    expect((await host.contextOf(execOf({ header: { id: 'sess-b' }, seq: 9 } as unknown as Session))).session.inContextSeqs!()).toBeUndefined()
  })
})

describe('子 agent 的保存上下文沿父链解析到根会话；父链读不到时根会话留空、不报错', () => {
  const continuable = projections({ turnBoundary: { openTurnStartSeq: 0 }, subagent: { identity: { mode: 'continuable' } } })
  /** sessionQuery 替身：filterSessions 按 id 给出 header，记下问过哪些 id。 */
  function fakeQuery(headers: Array<{ id: string; delegationDepth?: number; parentSession?: string }>) {
    const asked: string[] = []
    return {
      asked,
      async filterSessions(filters: ReadonlyArray<{ kind: 'id'; values: readonly string[] }>) {
        const ids = filters.flatMap(f => f.values)
        asked.push(...ids)
        return headers.filter(h => ids.includes(h.id)).map(header => ({ header }))
      },
    }
  }

  it('深度 2：问 sessionQuery 走到深度 0 的根；委派带深度、直接父会话、mode', async () => {
    const query = fakeQuery([{ id: 'sess-mid', delegationDepth: 1, parentSession: 'sess-root' }, { id: 'sess-root' }])
    const { host } = boot({ sessionProjections: continuable, sessionQuery: query })
    const leaf = session('sess-leaf', { cwd: '/a', delegationDepth: 2, parentSession: 'sess-mid' })
    const context = await host.saveContextOf(execOf(leaf))
    expect(context.workspacePath).toBe('/ws/a')
    expect(context.delegation).toEqual({ depth: 2, parentSessionId: 'sess-mid', mode: 'continuable', rootSessionId: 'sess-root' })
    expect(query.asked).toEqual(['sess-mid', 'sess-root'])
  })

  it('见过的 header 先查缓存：记住过的父会话不再问 sessionQuery', async () => {
    const query = fakeQuery([])
    const { host } = boot({ sessionProjections: continuable, sessionQuery: query })
    host.remember({ id: 'sess-main' })
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' })
    expect((await host.saveContextOf(execOf(child))).delegation?.rootSessionId).toBe('sess-main')
    expect(query.asked).toEqual([])
  })

  it('任一跳读不到（服务缺席、查无此会话、第二跳断、查询抛错、宿主没有 filterSessions）：根会话留空，其余照常', async () => {
    const child = session('sess-d2', { delegationDepth: 2, parentSession: 'sess-d1' })
    const broken = { async filterSessions() { throw new Error('boom') } }
    const secondHopGone = fakeQuery([{ id: 'sess-d1', delegationDepth: 1, parentSession: 'sess-gone' }])
    for (const sessionQuery of [undefined, fakeQuery([]), secondHopGone, broken, throwing, { readEvent: async () => ({ events: [] }) }]) {
      const { host } = boot({ sessionProjections: continuable, sessionQuery })
      const context = await host.saveContextOf(execOf(child))
      expect(context.delegation).toEqual({ depth: 2, parentSessionId: 'sess-d1', mode: 'continuable' })
    }
  })

  it('用户 fork 出来的主会话是它自己那棵树的根，不再往上走', async () => {
    const query = fakeQuery([{ id: 'sess-orig' }, { id: 'sess-fork', parentSession: 'sess-orig' }])
    const { host } = boot({ sessionProjections: continuable, sessionQuery: query })
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-fork' })
    expect((await host.saveContextOf(execOf(child))).delegation).toMatchObject({ parentSessionId: 'sess-fork', rootSessionId: 'sess-fork' })
    expect(query.asked).toEqual(['sess-fork'])
  })

  it('最多走「深度」跳：父链深度不降（宿主数据异常）时停下，根会话留空', async () => {
    const query = fakeQuery([
      { id: 'sess-p', delegationDepth: 1, parentSession: 'sess-q' },
      { id: 'sess-q', delegationDepth: 1, parentSession: 'sess-p' },
    ])
    const { host } = boot({ sessionProjections: continuable, sessionQuery: query })
    const child = session('sess-child', { delegationDepth: 1, parentSession: 'sess-p' })
    expect((await host.saveContextOf(execOf(child))).delegation).not.toHaveProperty('rootSessionId')
    expect(query.asked).toEqual(['sess-p'])
  })

  it('主会话、用户 fork 的会话（深度 0 带 parentSession）不带委派，不读父链，也不读 subagent 投影', async () => {
    const query = fakeQuery([{ id: 'sess-main' }])
    const { host, warnings } = boot({ sessionProjections: projections({ turnBoundary: { openTurnStartSeq: 0 } }), sessionQuery: query })
    expect((await host.saveContextOf(execOf(session('sess-fork', { parentSession: 'sess-main' })))).delegation).toBeUndefined()
    expect(query.asked).toEqual([])
    expect(warnings).toEqual([])
  })

  it('持久型子会话自己的会话 id：深度 ≥ 1 且可续才有', () => {
    const { host } = boot({ sessionProjections: continuable })
    expect(host.ownSessionIdOf(session('sess-child', { delegationDepth: 1 }))).toBe('sess-child')
    expect(host.ownSessionIdOf(session('sess-main'))).toBeUndefined()
    const oneShot = boot({ sessionProjections: projections({ subagent: { identity: { mode: 'one-shot' } } }) })
    expect(oneShot.host.ownSessionIdOf(session('sess-child', { delegationDepth: 1 }))).toBeUndefined()
  })

  it('按 id 读会话 header：读不到为 undefined', async () => {
    const { host } = boot({ sessionQuery: fakeQuery([{ id: 'sess-main' }]) })
    expect(await host.headerOf('sess-main')).toMatchObject({ id: 'sess-main' })
    expect(await host.headerOf('sess-gone')).toBeUndefined()
  })
})

describe('列会话', () => {
  it('每一项带上直接父对话和委派深度：用户分叉的有父对话、深度是 0，没写的按主会话', async () => {
    const headers = [{ id: 'sess-main' }, { id: 'sess-fork', cwd: '/a', parentSession: 'sess-main' }, { id: 'sess-child', cwd: '/a', parentSession: 'sess-main', delegationDepth: 2 }]
    const { host } = boot({ sessionQuery: { listSessions: async () => headers.map(header => ({ header })) } })
    expect(await host.listSessions()).toStrictEqual([
      { id: 'sess-main', cwd: undefined, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false },
      { id: 'sess-fork', cwd: '/a', parentSessionId: 'sess-main', delegationDepth: 0, isSubagent: false, isLive: false },
      { id: 'sess-child', cwd: '/a', parentSessionId: 'sess-main', delegationDepth: 2, isSubagent: true, isLive: false },
    ])
  })
})

describe('读一个会话的整份日志', () => {
  const events = [{ seq: 0, type: 'turn/start', time: 1, data: { turn: 1 } }, { seq: 1, type: 'user/message', time: 2, data: { role: 'user', content: [], source: { kind: 'user' } } }]
  const readable = { async readSession(id: string) { return { session: { id, isSeeded: true, delegationDepth: 1, cwd: '/a' }, inheritedEventCount: 1, events } } }

  it('读得到：header、继承前缀长度、事件原样交回', async () => {
    const { host, warnings } = boot({ sessionQuery: readable })
    expect(await host.readSessionLog('sess-a')).toEqual({ header: { id: 'sess-a', isSeeded: true, delegationDepth: 1, cwd: '/a' }, inheritedEventCount: 1, events })
    expect(warnings).toEqual([])
  })

  it('宿主没给继承前缀长度：如实留空，不补成 0', async () => {
    const { host } = boot({ sessionQuery: { async readSession(id: string) { return { session: { id, isSeeded: true }, events } } } })
    expect((await host.readSessionLog('sess-a'))?.inheritedEventCount).toBeUndefined()
  })

  it('读不到（服务缺席、没有 readSession、读取抛错、会话不存在、返回形状不对）：返回 null，同一原因只警告一次', async () => {
    const gone = { async readSession() { throw Object.assign(new Error('session "x" not found'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' }) } }
    for (const sessionQuery of [undefined, throwing, {}, gone, { async readSession() { return { events: 'oops' } } }]) {
      const { host, warnings } = boot({ sessionQuery })
      expect(await host.readSessionLog('sess-a')).toBeNull()
      expect(await host.readSessionLog('sess-a')).toBeNull()
      expect(warnings.length).toBeLessThanOrEqual(1)
    }
  })

  it('没有会话 id（哨兵）：不去问宿主，直接 null', async () => {
    let asked = 0
    const { host, warnings } = boot({ sessionQuery: { async readSession() { asked++; return { session: {}, inheritedEventCount: 0, events: [] } } } })
    expect(await host.readSessionLog(UNKNOWN_SESSION_ID)).toBeNull()
    expect(asked).toBe(0)
    expect(warnings).toEqual([])
  })
})

describe('持久化日志大小', () => {
  it('一条快照缺少会话头时只忽略这一条，保留前后有效大小且不警告', async () => {
    const snapshots = [
      { header: { id: 'first' }, sizeBytes: 100 },
      { sizeBytes: 200 },
      { header: { id: 'last' }, sizeBytes: 300 },
    ]
    const { host, warnings } = boot({ sessionPersistence: { list: async () => snapshots } })
    expect(await host.sessionLogSizes()).toEqual(new Map([['first', 100], ['last', 300]]))
    expect(warnings).toEqual([])
  })

  it.each([
    ['服务缺席', {}], ['缺少列举方法', { sessionPersistence: {} }],
    ['查找抛错', { sessionPersistence: throwing }], ['列举抛错', { sessionPersistence: { list: throwing } }],
  ])('%s时返回未知，重复读取只警告一次', async (_label, services) => {
    const { host, warnings } = boot(services as Record<string, unknown>)
    expect(await host.sessionLogSizes()).toBeNull()
    expect(await host.sessionLogSizes()).toBeNull()
    expect(warnings).toHaveLength(1)
  })

  it('按会话标识返回非负安全整数大小，忽略无效项，每次重新读取', async () => {
    const snapshots = [
      { header: { id: 'empty' }, sizeBytes: 0 }, { header: { id: 'full' }, sizeBytes: 123 },
      ...[-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '20', undefined].map((sizeBytes, i) => ({ header: { id: `bad${i}` }, sizeBytes })),
      { header: { id: 9 }, sizeBytes: 20 },
    ]
    const { host, warnings } = boot({ sessionPersistence: { list: async () => snapshots } })
    expect(await host.sessionLogSizes()).toEqual(new Map([['empty', 0], ['full', 123]]))
    snapshots[1]!.sizeBytes = 456
    expect(await host.sessionLogSizes()).toEqual(new Map([['empty', 0], ['full', 456]]))
    expect(warnings).toEqual([])
  })
})
