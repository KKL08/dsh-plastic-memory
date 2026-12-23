import { describe, expect, it } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { TurnBoundaryProjection } from '@deepseek-ai/dsh-agent'
import { SESSION_FORMAT_VERSION, type Session } from '@deepseek-ai/dsh-session'
import { hostSession } from '../helpers/host-session.ts'
import { apply, Config } from '../../src/index.ts'
import { readUserTurn } from '../helpers/session-log.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot } from '../helpers/plugin-host.ts'

registerPluginCleanup()

/**
 * 子 agent 的委派信息：深度、直接父会话取自宿主 header，mode 现读宿主 subagent 投影。
 * 会话是宿主真 Session；sessionProjections、sessionQuery 是进程边界上的替身。
 */
describe('子 agent 委派信息', () => {
  type ToolDef = { name: string; parameters: { properties: Record<string, unknown> }; execute(args: unknown, exec: unknown): Promise<unknown> }
  type SaveOut = { kind: string; record: { id: string; delegation?: Record<string, unknown> }; code?: string }
  const SAVE_ARGS = { action: 'create', type: 'knowledge', scope: 'workspace', sourceMode: 'environment-observed', tags: [] }

  async function boot(o: { sessionQuery?: unknown } = {}) {
    const defs = new Map<string, ToolDef>()
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => (name === 'sessionQuery' ? o.sessionQuery : undefined),
      logger: { info() {}, warn() {}, error() {} }, // 没有投影服务：mode 与证据锚的退化告警在适配器测试里断言
    }
    const memoryRoot = await makeTmpRoot()
    const cwd = await makeTmpRoot() // resolveWorkspacePath 走 realpath，cwd 必须真实存在
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const session = (id: string, header: { delegationDepth?: number; parentSession?: string } = {}) =>
      hostSession(id, { cwd, ...header } as Parameters<typeof hostSession>[1])
    const save = async (s: Session, name: string, extra: object = {}) => await defs.get('memory_save')!.execute(
      { ...SAVE_ARGS, name, summary: `${name}摘要`, content: `子会话里看到「${name}」`, ...extra }, // 引号短语是实体：各条互不撞重复
      fakeExec({ agent: { session: s, options: {} } as unknown as ToolRunContext['agent'] }),
    ) as SaveOut
    return { defs, session, save, created: (s: Session) => base.listeners.get('session/created')!(s) }
  }

  it('深度 1：delegation 带创建者会话、深度、直接父会话', async () => {
    const t = await boot()
    const out = await t.save(t.session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' }), '子观察')
    expect(out.kind).toBe('saved')
    expect(out.record.delegation).toMatchObject({ sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main' })
  })

  /** sessionQuery 替身：filterSessions 按 id 给出 header（宿主 SessionRecord 形状），记下问过哪些 id；readEvent 记次数（不该被调）。 */
  function fakeQuery(headers: Array<{ id: string; delegationDepth?: number; parentSession?: string }>) {
    const asked: string[] = []
    const reads: unknown[] = []
    return {
      asked, reads,
      filterSessions: async (filters: Array<{ kind: string; values: string[] }>) => {
        const ids = filters.find(f => f.kind === 'id')?.values ?? []
        asked.push(...ids)
        return headers.filter(h => ids.includes(h.id))
          .map(h => ({ header: { version: SESSION_FORMAT_VERSION, createdAt: 0, isSeeded: false, ...h }, live: false, persisted: true }))
      },
      readEvent: async (request: unknown) => { reads.push(request); return { events: [] } },
    }
  }

  it('三层嵌套：深度 1、2、3 各存一条，深度、直接父会话逐层正确，根都是主会话；只读 header 不读事件', async () => {
    const query = fakeQuery([
      { id: 'sess-main' },
      { id: 'sess-d1', delegationDepth: 1, parentSession: 'sess-main' },
      { id: 'sess-d2', delegationDepth: 2, parentSession: 'sess-d1' },
    ])
    const t = await boot({ sessionQuery: query })
    const chain = [['sess-d1', 'sess-main'], ['sess-d2', 'sess-d1'], ['sess-d3', 'sess-d2']] as const
    for (const [i, [id, parent]] of chain.entries()) {
      const out = await t.save(t.session(id, { delegationDepth: i + 1, parentSession: parent }), `第${i + 1}层观察`)
      expect(out.kind).toBe('saved')
      expect(out.record.delegation).toEqual({ sessionId: id, depth: i + 1, parentSessionId: parent, rootSessionId: 'sess-main' })
    }
    expect(query.reads).toEqual([])
  })

  it('进程内见过的会话走缓存，不问 sessionQuery', async () => {
    const query = fakeQuery([])
    const t = await boot({ sessionQuery: query })
    t.created(t.session('sess-main'))
    const d1 = await t.save(t.session('sess-d1', { delegationDepth: 1, parentSession: 'sess-main' }), '一层')
    const d2 = await t.save(t.session('sess-d2', { delegationDepth: 2, parentSession: 'sess-d1' }), '两层') // sess-d1 刚调过工具
    expect(d1.record.delegation).toMatchObject({ rootSessionId: 'sess-main' })
    expect(d2.record.delegation).toMatchObject({ rootSessionId: 'sess-main' })
    expect(query.asked).toEqual([])
  })

  it('memory_save 的参数里没有委派字段；模型传了同名字段被忽略，委派信息只认宿主 header', async () => {
    const t = await boot()
    const params = Object.keys(t.defs.get('memory_save')!.parameters.properties)
    expect(params.filter(p => /deleg|parent|root|depth|session/i.test(p))).toEqual([])

    const forged = { delegation: { sessionId: 'sess-x', depth: 9, parentSessionId: 'sess-y', reviewed: { by: 'main', at: 1 } }, delegationDepth: 0, parentSession: 'sess-y' }
    const main = await t.save(t.session('sess-main'), '主会话伪造', forged)
    expect(main.kind).toBe('saved')
    expect(main.record.delegation).toBeUndefined()
    const child = await t.save(t.session('sess-child', { delegationDepth: 1, parentSession: 'sess-main' }), '子会话伪造', forged)
    // sess-main 刚调过工具，根会话从缓存解析
    expect(child.record.delegation).toEqual({ sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-main', rootSessionId: 'sess-main' })
  })
})

/**
 * 证据锚（这条记忆出自会话的哪段事件）在宿主 0.1.5 上的读法：起点来自 agent-loop 注册的 turnBoundary
 * 投影（openTurnStartSeq = 当轮 turn/start 的 seq），终点是 session.seq - 1。投影是宿主
 * 按事件增量折叠的状态，插件按调用经 ctx.get('sessionProjections') 探测，缺席一律退回整会话锚。
 * 这里用 apply 注册后的真 ToolDefinition 走一遍 memory_save，只看落到记录上的 eventRange。
 */
describe('证据锚：读 turnBoundary 投影', () => {
  type SaveOut = { kind: string; record?: { source: { eventRange: [number, number] } } }
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  const SAVE_ARGS = { action: 'create', name: 'anchor', summary: '锚', content: '证据锚探针', type: 'knowledge', scope: 'workspace', sourceMode: 'user-explicit', tags: [] }

  /** 起一个带 sessionProjections 桩的 ctx，并留住注册后的工具定义。 */
  async function boot(projections: { stateOf: (session: object, key: string) => unknown } | undefined) {
    const defs = new Map<string, ToolDef>()
    const warnings: string[] = []
    const base = mockCtx()
    const ctx = {
      ...base,
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      get: (name: string) => (name === 'sessionProjections' ? projections : name === 'sessionQuery' ? { readSession: readUserTurn } : undefined),
      logger: { info() {}, warn: (msg: string) => { warnings.push(msg) }, error() {} },
    }
    const memoryRoot = await makeTmpRoot()
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const cwd = await makeTmpRoot() // 会话 cwd 必须真实存在（resolveWorkspacePath 走 realpath）
    const session = (seq: number) => ({ header: { id: 'sess-1', cwd }, seq, requestHeader: () => undefined })
    const save = async (s: ReturnType<typeof session>, name = 'anchor'): Promise<[number, number]> => {
      const exec = fakeExec({ agent: { session: s, options: {} } as unknown as ToolRunContext['agent'] })
      const out = await defs.get('memory_save')!.execute({ ...SAVE_ARGS, name, force: true }, exec) as SaveOut
      expect(out.kind).toBe('saved')
      return out.record!.source.eventRange
    }
    return { session, save, warnings }
  }
  const projectionWith = (state: Partial<TurnBoundaryProjection> | undefined) => ({
    stateOf: (_session: object, key: string) => (key === 'turnBoundary' ? state : undefined),
  })

  it('投影给出 openTurnStartSeq 时，eventRange = [openTurnStartSeq, seq - 1]，不打 warn', async () => {
    const { session, save, warnings } = await boot(projectionWith({ openTurnStartSeq: 3 as TurnBoundaryProjection['openTurnStartSeq'] }))
    expect(await save(session(7))).toEqual([3, 6])
    expect(warnings).toEqual([])
  })
})
