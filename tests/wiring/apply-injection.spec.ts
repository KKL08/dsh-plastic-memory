import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { fakeExec } from '../helpers/exec.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { type Session, type SessionId } from '@deepseek-ai/dsh-session'
import { hostSession } from '../helpers/host-session.ts'
import { createSystemMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../../src/index.ts'
import { STATE_DIR, RECALL_STATS_FILE } from '../../src/storage/sidecar.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from '../helpers/record.ts'
import { MemoryStore } from '../../src/store.ts'
import { SNAPSHOT_SOURCE_KIND, snapshotTextOf } from '../../src/snapshot-message.ts'
import { IN_SNAPSHOT_NOTE } from '../../src/tools/search.ts'
import { DIALOGUE_QUOTE_TAG } from '../../src/search/dialogue-format.ts'
import { GUI_VIEW_DIR, sessionViewFile, sessionViewSchema } from '../../src/gui/contract.ts'
import { openUserTurn } from '../helpers/session-log.ts'
import { registerPluginCleanup, mockCtx, makeTmpRoot, sessionViewWritten } from '../helpers/plugin-host.ts'
import { setup } from '../helpers/plugin-setup.ts'

registerPluginCleanup()

const userSaid = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

/** 会话可见历史里本插件的快照文本，按出现顺序。 */
const visibleSnapshots = (session: Session) =>
  session.deriveMessages().map(snapshotTextOf).filter((text): text is string => text !== undefined)

/**
 * 注入链：快照是本插件自己的一条 user 消息，发送点只有 agent/pre-step 和请求重试（旧宿主发
 * agent/request-error，新宿主发 agent/request-finish），发不发只看会话可见历史里最后一份快照。测试台按宿主回合循环的顺序走一步：
 * pre-step（next 里先做里层监听的事，如压缩）→ 第一步没有消息时宿主直接收尾 → 否则先写系统提示词、再按序写入 decision 的消息。
 */
describe('注入链接线', () => {
  type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
  type Decision = { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true } | { kind: 'reject' }
  type FinishAction = { kind: 'retry'; beforeResend?: () => Promise<void> } | undefined

  async function boot(opts: { memories?: Array<Parameters<typeof record>[0]>; memoryRoot?: string; get?: (name: string) => unknown } = {}) {
    const defs = new Map<string, ToolDef>()
    const errors: unknown[][] = []
    const base = mockCtx({ commands: { register: () => () => {} } })
    const ctx = {
      ...base,
      ...(opts.get === undefined ? {} : { get: opts.get }),
      tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => {} } },
      logger: { info() {}, warn() {}, error: (...args: unknown[]) => { errors.push(args) } },
    }
    const memoryRoot = opts.memoryRoot ?? await makeTmpRoot()
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    for (const m of opts.memories ?? [{ id: 'mem_old', type: 'preference', content: '压缩前就有的偏好' }]) {
      await writeFile(join(memoryRoot, 'global', `${m!.id}.md`), encodeRecord(record(m), {}), 'utf8')
    }
    await apply(ctx as never, new Config({ memoryRoot } as never))
    const preStep = ctx.listeners.get('agent/pre-step')!
    const requestError = ctx.listeners.get('agent/request-error')!
    const requestFinish = ctx.listeners.get('agent/request-finish')!
    const onEvent = ctx.listeners.get('session/event')!

    /** 宿主走一步：pre-step 的 next 先做 inner（里层监听，如压缩）再交出 decision；返回 pre-step 的结果。 */
    const step = async (session: Session, n: number, o: { messages?: UserMessage[]; decision?: Decision; inner?: () => void; signal?: AbortSignal; turn?: number } = {}) => {
      const messages = o.messages ?? []
      const proposed: Decision = o.decision ?? { kind: 'enter', messages }
      const signal = o.signal ?? new AbortController().signal
      const turn = o.turn ?? 1
      const decision = await preStep({ agent: { session }, messages, turn, step: n, signal }, async () => { o.inner?.(); return proposed }) as Decision
      if (decision.kind !== 'enter' || signal.aborted || (n === 1 && decision.messages.length === 0)) return decision
      if (session.surface.nodes.length === 0) {
        session.append('system/message', { turn, step: n, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
      }
      for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
      return decision
    }
    /** 一次请求失败：里层监听先做 inner（如压缩）再交出 action。 */
    const failRequest = (session: Session, action: { kind: 'retry' } | undefined, o: { inner?: () => void; signal?: AbortSignal } = {}) =>
      requestError({
        agent: { session }, turn: 1, step: 2, provider: 'deepseek', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' },
        retryPolicy: undefined, signal: o.signal ?? new AbortController().signal,
      }, async () => { o.inner?.(); return action })
    /** 0.4.0 起的宿主上一个请求结束时：里层监听先做 inner（如压缩）再交出 action；重发前的 beforeResend 由用例自己调。 */
    const finishRequest = (session: Session, action: FinishAction, o: { inner?: () => void; signal?: AbortSignal } = {}) =>
      requestFinish({
        agent: { session }, turn: 1, step: 2, reason: { kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'overflow' } },
        retryPolicy: undefined, signal: o.signal ?? new AbortController().signal,
      }, async () => { o.inner?.(); return action }) as Promise<FinishAction>
    /**
     * 宿主压缩，顺序同压缩插件：summary、带 replace 的 checkpoint 遮蔽系统提示词之后的全部节点、compaction/end。
     * 失败的压缩什么都不遮蔽，只有带 error 的 compaction/end。
     */
    const compact = (session: Session, o: { error?: string; time?: number } = {}) => {
      const time = o.time ?? Date.now()
      if (o.error !== undefined) {
        onEvent(session, { type: 'compaction/end', time, data: { compactionId: 'cmp', turn: 1, error: o.error } })
        return
      }
      const shadowed = session.surface.nodes.slice(1)
      // compaction 事件的类型由压缩插件增广，不在本插件的类型图里，按最小结构写入
      const appendCompaction = (type: string, data: unknown) =>
        (session.append as unknown as (type: string, data: unknown) => { seq: (typeof shadowed)[number] }).call(session, type, data)
      const start = appendCompaction('compaction/start', { compactionId: 'cmp', turn: 1 })
      const summary = appendCompaction('compaction/summary', {
        compactionId: 'cmp', summary: '压缩摘要', shadowedRange: { start: shadowed[0], end: shadowed.at(-1) }, shadowedSeqs: shadowed,
      })
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: '<compacted-summary>压缩摘要</compacted-summary>' }], source: { kind: 'compaction' } as never,
      }), { surfaceOp: { op: 'replace', startSeq: shadowed[0]!, endSeq: shadowed.at(-1)! }, sourceEventSeqs: [start.seq, summary.seq, ...shadowed] })
      onEvent(session, { type: 'compaction/end', time, data: { compactionId: 'cmp', turn: 1 } })
    }
    /** 外部落一条新记忆，经工具入口刷新进内存（注入路径本身不刷新）。 */
    const addMemory = async () => {
      await writeFile(join(memoryRoot, 'global', 'new.md'),
        encodeRecord(record({ id: 'mem_new', type: 'preference', content: '压缩后新增的偏好 zebra' }), {}), 'utf8')
      await defs.get('memory_search')!.execute({ query: 'zebra' }, fakeExec())
    }
    const search = async (session: Session, query: string) =>
      (await defs.get('memory_search')!.execute({ query }, fakeExec({ agent: { session } as unknown as ToolRunContext['agent'] }))) as { hits: Array<{ id: string; content: string }> }
    const recallStats = () => readFile(join(memoryRoot, STATE_DIR, RECALL_STATS_FILE), 'utf8').catch(() => '')
    const sessionView = async (sessionId: string) =>
      sessionViewSchema.parse(JSON.parse(await readFile(join(memoryRoot, GUI_VIEW_DIR, sessionViewFile(sessionId)), 'utf8')))
    const listens = (name: string) => ctx.listeners.has(name)
    const tool = (name: string) => defs.get(name)!
    return { memoryRoot, errors, preStep, step, failRequest, finishRequest, compact, addMemory, search, recallStats, sessionView, listens, tool }
  }

  it('新会话第一步：快照放在 decision 最前返回，pre-step 里不直接写会话；宿主先写系统提示词再写 decision，快照落在系统提示词之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const hello = userSaid('你好')
    const decision = await t.preStep({ agent: { session }, messages: [hello], turn: 1, step: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [hello] })) as Extract<Decision, { kind: 'enter' }>
    expect(decision.messages.map(m => m.source.kind)).toEqual([SNAPSHOT_SOURCE_KIND, 'user'])
    expect(decision.messages[1]).toBe(hello)
    expect(session.surface.nodes).toEqual([])

    // 按宿主 step() 的顺序写入：系统提示词仍是 node 0
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
    expect(session.deriveMessages().map(m => [m.role, m.source.kind])).toEqual([['system', 'system-prompt'], ['user', SNAPSHOT_SOURCE_KIND], ['user', 'user']])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
  })

  it('第一步 decision 没有消息（宿主不调模型、直接收尾）：decision 原样返回，不写会话', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 1, { decision: empty })).toBe(empty)
    expect(session.surface.nodes).toEqual([])
  })

  it('之后的步 decision 没有消息、可见历史里没有快照（升级后续上的老会话）：直接追加一份，decision 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    session.append('user/message', userSaid('你好'), { surfaceOp: 'append' })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'user', SNAPSHOT_SOURCE_KIND])
  })

  it('可见历史里已有同文本快照：轮中的步、溢出重试、下一轮第一步都不再发，decision 与 action 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(await t.step(session, 3, { decision: empty })).toBe(empty)
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry)).toBe(retry)
    const nextTurn: Decision = { kind: 'enter', messages: [userSaid('继续')] }
    expect(await t.step(session, 1, { decision: nextTurn, turn: 2 })).toBe(nextTurn)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })

  it('pre-step 不吞 decision：reject 原样返回；带 startsRequestSeries 的 decision 原样返回（快照照常判断）', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const reject: Decision = { kind: 'reject' }
    expect(await t.step(session, 2, { decision: reject })).toBe(reject)
    const series: Decision = { kind: 'enter', messages: [], startsRequestSeries: true }
    expect(await t.step(session, 2, { decision: series })).toBe(series)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })

  it('轮中自动压缩：next 里遮蔽了快照，返回后同一步补发一份最新的，排在 checkpoint 之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty, inner: () => t.compact(session) })).toBe(empty)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('轮首自动压缩：decision 带用户消息时补发的快照放进 decision 最前，落在 checkpoint 之后、用户消息之前', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    await t.step(session, 1, { messages: [userSaid('继续')], turn: 2, inner: () => t.compact(session) })
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND, 'user'])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('失败的压缩（compaction/end 带 error，什么都没遮蔽）：不发，可见的仍是原来那份', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const [before] = visibleSnapshots(session)
    await t.addMemory()
    await t.step(session, 2, { inner: () => t.compact(session, { error: 'summary is not smaller than the shadowed content' }) })
    expect(visibleSnapshots(session)).toEqual([before])
  })

  it('溢出恢复：request-error 的 next 压缩后返回 retry，直接追加一份最新的，action 原样返回', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry, { inner: () => t.compact(session) })).toBe(retry)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('request-error 不重试或已中止：不发，返回值原样透传', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    expect(await t.failRequest(session, undefined, { inner: () => t.compact(session) })).toBeUndefined()
    expect(visibleSnapshots(session)).toEqual([])
    const controller = new AbortController()
    controller.abort()
    const retry = { kind: 'retry' } as const
    expect(await t.failRequest(session, retry, { signal: controller.signal })).toBe(retry)
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('request-finish 的 next 压缩后返回不带回调的 retry：重发前追加一份最新的，排在 checkpoint 之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    await t.addMemory()
    const action = await t.finishRequest(session, { kind: 'retry' }, { inner: () => t.compact(session) })
    expect(action).toEqual({ kind: 'retry', beforeResend: expect.any(Function) })
    // 补发统一放在重发前的回调里，请求结束时不写会话
    expect(visibleSnapshots(session)).toEqual([])
    await action!.beforeResend!()
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('request-finish 的 retry 自带 beforeResend（在里面压缩）：等它做完才追加，只追加一次，排在 checkpoint 之后', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const [before] = visibleSnapshots(session)
    await t.addMemory()
    let finishCompaction!: () => void
    const compacting = new Promise<void>(resolve => { finishCompaction = resolve })
    const beforeResend = vi.fn(async () => { await compacting; t.compact(session) })
    const action = await t.finishRequest(session, { kind: 'retry', beforeResend })
    expect(beforeResend).not.toHaveBeenCalled()

    let isResent = false
    const resending = action!.beforeResend!().then(() => { isResent = true })
    // 给没等回调就补发的写法留足跑完组装（读盘）的机会
    for (let i = 0; i < 20; i++) await new Promise<void>(resolve => { setImmediate(resolve) })
    expect(isResent).toBe(false)
    expect(visibleSnapshots(session)).toEqual([before])

    finishCompaction()
    await resending
    expect(beforeResend).toHaveBeenCalledTimes(1)
    expect(session.deriveMessages().map(m => m.source.kind)).toEqual(['system-prompt', 'compaction', SNAPSHOT_SOURCE_KIND])
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
  })

  it('request-finish 重发前已取消：不管取消发生在请求结束时还是 beforeResend 里，都不追加', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    const early = new AbortController()
    early.abort()
    const first = await t.finishRequest(session, { kind: 'retry' }, { inner: () => t.compact(session), signal: early.signal })
    await first!.beforeResend?.()
    expect(visibleSnapshots(session)).toEqual([])

    const late = new AbortController()
    const second = await t.finishRequest(session, { kind: 'retry', beforeResend: async () => { late.abort() } }, { signal: late.signal })
    await second!.beforeResend!()
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('request-finish 不重试：返回值原样透传，不发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await t.step(session, 1, { messages: [userSaid('你好')] })
    expect(await t.finishRequest(session, undefined, { inner: () => t.compact(session) })).toBeUndefined()
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('pre-step 的 signal 已中止：decision 原样返回，不发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const controller = new AbortController()
    controller.abort()
    const hello: Decision = { kind: 'enter', messages: [userSaid('你好')] }
    expect(await t.step(session, 1, { decision: hello, signal: controller.signal })).toBe(hello)
  })

  /** 一个已经写过系统提示词和用户消息、可见历史里还没有快照的会话：之后的空 decision 会直接追加快照。 */
  const sessionWithoutSnapshot = () => {
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    session.append('user/message', userSaid('你好'), { surfaceOp: 'append' })
    return session
  }

  it('pre-step 的 signal 已中止、本来会直接追加快照的那一步：不组装、不写会话、不计召回，decision 原样返回；之后没中止的步照常发', async () => {
    const t = await boot()
    const session = sessionWithoutSnapshot()
    const nodesBefore = [...session.surface.nodes]
    const statsBefore = await t.recallStats()
    const controller = new AbortController()
    controller.abort()
    const empty: Decision = { kind: 'enter', messages: [] }
    const readRaw = vi.spyOn(MemoryStore.prototype, 'readRaw')
    try {
      // 直接调监听：测试台的 step 遇到中止会自己提前返回，看不出插件做没做
      expect(await t.preStep({ agent: { session }, messages: [], turn: 1, step: 2, signal: controller.signal }, async () => empty)).toBe(empty)
      expect(readRaw).not.toHaveBeenCalled()
    } finally {
      readRaw.mockRestore()
    }
    expect(session.surface.nodes).toEqual(nodesBefore)
    expect(await t.recallStats()).toBe(statsBefore)

    await t.step(session, 3, { decision: empty })
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
  })

  it('pre-step 拿到 reject：可见历史里没有快照、本来该发的时候也不发，不组装，reject 原样返回', async () => {
    const t = await boot()
    const session = sessionWithoutSnapshot()
    const reject: Decision = { kind: 'reject' }
    const readRaw = vi.spyOn(MemoryStore.prototype, 'readRaw')
    try {
      expect(await t.step(session, 2, { decision: reject })).toBe(reject)
      expect(readRaw).not.toHaveBeenCalled()
    } finally {
      readRaw.mockRestore()
    }
    expect(visibleSnapshots(session)).toEqual([])
  })

  it('组装失败：这一步不发、只记日志；下一个发送点恢复后发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    const spy = vi.spyOn(MemoryStore.prototype, 'readRaw').mockRejectedValueOnce(new Error('disk gone'))
    try {
      const hello: Decision = { kind: 'enter', messages: [userSaid('你好')] }
      expect(await t.step(session, 1, { decision: hello })).toBe(hello)
      expect(t.errors).toHaveLength(1)
      expect(visibleSnapshots(session)).toEqual([])
      await t.step(session, 2)
      expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩前就有的偏好')])
    } finally {
      spy.mockRestore()
    }
  })

  // 解析超时放行要等满组装的超时（1.5 秒）：假的 setTimeout 推过去，不真等
  it('工作区解析超时：两步拿到同一份临时文本只发一次；解析落定后冻结的完整版不同，再发一次', async () => {
    const memoryRoot = await makeTmpRoot()
    const cwd = await makeTmpRoot() // resolveWorkspacePath 走 realpath，cwd 须真实存在
    const workspacePath = await realpath(cwd)
    const wsDir = join(memoryRoot, workspaceDirName(workspacePath))
    await mkdir(wsDir, { recursive: true })
    await writeFile(join(wsDir, WORKSPACE_MARKER), workspacePath, 'utf8')
    const now = Date.now()
    await writeFile(join(wsDir, 'local.md'), encodeRecord(record({
      id: 'mem_local', type: 'preference', scope: 'workspace', workspacePath, content: '仅本仓库生效的偏好',
      createdAt: now, updatedAt: now, lastConfirmedAt: now,
    }), {}), 'utf8')
    let settle!: () => void
    const gate = new Promise<void>(resolve => { settle = resolve })
    const workspaceRegistry = { resolveByPath: async () => { await gate; return { path: workspacePath } } }
    const t = await boot({ memoryRoot, get: name => (name === 'workspaceRegistry' ? workspaceRegistry : undefined) })
    const session = hostSession('sess-1', { cwd })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      // 一直推到这一步做完：超时之外，路上的视图替换间隔等也用 setTimeout
      const settled = async (step: Promise<unknown>) => {
        let isDone = false
        const tracked = step.finally(() => { isDone = true })
        while (!isDone) await vi.advanceTimersByTimeAsync(100)
        await tracked
      }
      await settled(t.step(session, 1, { messages: [userSaid('你好')] }))
      await settled(t.step(session, 2))
      expect(visibleSnapshots(session)).toEqual([expect.not.stringContaining('仅本仓库生效的偏好')])

      settle()
      await settled(t.step(session, 3))
    } finally {
      vi.useRealTimers()
    }
    const [provisional, full] = visibleSnapshots(session)
    expect(provisional).toContain('压缩前就有的偏好')
    expect(full).toContain('仅本仓库生效的偏好')
    expect(visibleSnapshots(session)).toHaveLength(2)
  })

  it('记忆里的 {{ 原样出现在快照消息里（自有消息不过宿主的变量插值）', async () => {
    const t = await boot({ memories: [{ id: 'mem_vue', type: 'preference', content: 'Vue 模板写 {{ msg }}，CI 里写 ${{ secrets.NPM_TOKEN }}' }] })
    const session = hostSession('sess-1')
    const decision = await t.step(session, 1, { messages: [userSaid('你好')] }) as Extract<Decision, { kind: 'enter' }>
    const block = decision.messages[0]!.content[0] as { type: 'text'; text: string }
    expect(block.text).toContain('Vue 模板写 {{ msg }}，CI 里写 ${{ secrets.NPM_TOKEN }}')
    expect(visibleSnapshots(session)[0]).toContain('Vue 模板写 {{ msg }}')
  })

  it('子 agent 与 fork：各会话按自己的可见历史判断；fork 出的会话继承了同文本快照，不重发', async () => {
    const t = await boot()
    const parent = hostSession('sess-1')
    await t.step(parent, 1, { messages: [userSaid('你好')] })
    const child = hostSession('sess-sub', { delegationDepth: 1 })
    await t.step(child, 1, { messages: [userSaid('子任务')] })
    expect(visibleSnapshots(child)).toHaveLength(1)
    expect(visibleSnapshots(parent)).toHaveLength(1)

    const fork = hostSession('sess-fork', { parentSession: 'sess-1' as SessionId }, parent.snapshotEvents())
    const again: Decision = { kind: 'enter', messages: [userSaid('换个说法')] }
    expect(await t.step(fork, 1, { decision: again, turn: 2 })).toBe(again)
    expect(visibleSnapshots(fork)).toHaveLength(1)
  })

  it('待确认记录：持久型子会话的快照带自己创建的，不带兄弟的；一次性子会话与主会话都不带（mode 现读 subagent 投影）', async () => {
    const delegated = (sessionId: string) => ({ sessionId, depth: 1, parentSessionId: 'sess-1' })
    const memories = [
      { id: 'mem_main', type: 'preference', content: '主会话的偏好' },
      { id: 'mem_mine', type: 'preference', content: '子级自己存的偏好', delegation: delegated('sess-sub') },
      { id: 'mem_sib', type: 'preference', content: '兄弟子级存的偏好', delegation: delegated('sess-sib') },
    ]
    const snapshotOf = async (mode: 'continuable' | 'one-shot', session: Session) => {
      const projections = { stateOf: (_s: object, key: string) => (key === 'subagent' ? { identity: { mode, seq: 0 } } : undefined) }
      const t = await boot({ memories, get: name => (name === 'sessionProjections' ? projections : undefined) })
      await t.step(session, 1, { messages: [userSaid('子任务')] })
      return visibleSnapshots(session)[0]!
    }
    const continuable = await snapshotOf('continuable', hostSession('sess-sub', { delegationDepth: 1, parentSession: 'sess-1' as SessionId }))
    expect(continuable).toContain('主会话的偏好')
    expect(continuable).toContain('子级自己存的偏好')
    expect(continuable).not.toContain('兄弟子级存的偏好')
    const oneShot = await snapshotOf('one-shot', hostSession('sess-sub', { delegationDepth: 1, parentSession: 'sess-1' as SessionId }))
    expect(oneShot).toContain('主会话的偏好')
    expect(oneShot).not.toContain('子级自己存的偏好')
    // 主会话：投影即使给出持久型身份也不看（深度 0 不是子会话）
    const main = await snapshotOf('continuable', hostSession('sess-sub'))
    expect(main).not.toContain('子级自己存的偏好')
  })

  it('冻结只发生在发送点：第一步空 decision 不冻结、不计召回，检索照常给全文；发出之后计召回一次，检索换成说明', async () => {
    const t = await boot({ memories: [{ id: 'mem_core', type: 'preference', content: '测试里不要 mock 数据库' }] })
    const session = hostSession('sess-1')
    await t.step(session, 1)
    expect(await t.recallStats()).not.toContain('mem_core')
    expect((await t.search(session, '数据库')).hits[0]!.content).toBe('测试里不要 mock 数据库')

    await t.step(session, 1, { messages: [userSaid('你好')] })
    expect(JSON.parse(await t.recallStats())).toMatchObject({ mem_core: { recallCount: 1 } })
    expect((await t.search(session, '数据库')).hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
  })

  it('宿主压掉运行时上下文（极简模式、会话中途关掉）不影响快照：不挂组装；压缩后照常补发、冻结，检索新记忆换成说明', async () => {
    const t = await boot({ memories: [{ id: 'mem_core', type: 'preference', content: '测试里不要 mock 数据库' }] })
    expect(t.listens('system-prompt/assemble')).toBe(false)
    const session = hostSession('sess-1')
    await sessionViewWritten(session.header.id, 'write', () => t.step(session, 1, { messages: [userSaid('你好')] }))
    await t.addMemory()
    await sessionViewWritten(session.header.id, 'write', () => t.step(session, 2, { inner: () => t.compact(session) }))
    expect(visibleSnapshots(session)).toEqual([expect.stringContaining('压缩后新增的偏好 zebra')])
    expect((await t.search(session, 'zebra')).hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
    expect(await t.sessionView('sess-1')).toMatchObject({ origin: 'compacted' })
  })

  it('快照来历：首次发送是对话开始时；成功压缩后补发是压缩后、带压缩时刻；失败的压缩不改', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    await sessionViewWritten(session.header.id, 'write', () => t.step(session, 1, { messages: [userSaid('你好')] }))
    const initial = await t.sessionView('sess-1')
    expect(initial).toMatchObject({ origin: 'start' })
    await sessionViewWritten(session.header.id, 'unchanged', () => t.step(session, 2, { inner: () => t.compact(session, { error: 'summarizer failed', time: 4_000 }) }))
    const unchanged = await t.sessionView('sess-1')
    expect(unchanged).toEqual(initial)
    expect(unchanged.compactedAt).toBeUndefined()
    await sessionViewWritten(session.header.id, 'write', () => t.step(session, 3, { inner: () => t.compact(session, { time: 5_000 }) }))
    expect(await t.sessionView('sess-1')).toMatchObject({ origin: 'compacted', compactedAt: 5_000 })
  })

  it('快照来历读 turnBoundary 投影：本实例首次冻结时会话已过第 1 轮记为重新带入，即使可见历史里已有同文本快照、这次没发', async () => {
    const first = await boot()
    const session = hostSession('sess-1')
    await sessionViewWritten(session.header.id, 'write', () => first.step(session, 1, { messages: [userSaid('你好')] }))

    // 插件重载（新实例、同一记忆目录），续上同一段历史，已到第 3 轮
    const projections = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? { openTurnStartSeq: 1, lastTurn: 3 } : undefined) }
    const second = await boot({ memoryRoot: first.memoryRoot, get: name => (name === 'sessionProjections' ? projections : undefined) })
    const resumed = hostSession('sess-1', {}, session.snapshotEvents())
    const next: Decision = { kind: 'enter', messages: [userSaid('继续')] }
    expect(await sessionViewWritten(resumed.header.id, 'write', () => second.step(resumed, 1, { decision: next, turn: 3 }))).toBe(next)
    expect(await second.sessionView('sess-1')).toMatchObject({ origin: 'resumed' })
  })

  it('同一记忆目录上的两个插件实例（两个进程）：一边 memory_save 存下的记忆，另一边新开的会话第一步就带入、能搜到', async () => {
    const a = await boot()
    const b = await boot({ memoryRoot: a.memoryRoot })
    const cwd = await realpath(await makeTmpRoot())
    // b 先跑过一个会话：读过一遍记忆目录
    const earlier = hostSession('sess-b1', { cwd })
    await b.step(earlier, 1, { messages: [userSaid('你好')] })
    expect(visibleSnapshots(earlier).join('')).not.toContain('kiwi')

    const writer = openUserTurn(hostSession('sess-a1', { cwd }))
    const saved = await a.tool('memory_save').execute(
      { action: 'create', scope: 'workspace', type: 'preference', name: '代码评审', content: '代码评审先看测试 kiwi', summary: '评审先看测试', sourceMode: 'user-explicit' },
      fakeExec({ agent: { session: writer, options: {} } } as never)) as { kind: string; record?: { id: string } }
    expect(saved.kind).toBe('saved')

    const fresh = hostSession('sess-b2', { cwd })
    await b.step(fresh, 1, { messages: [userSaid('开始')] })
    expect(visibleSnapshots(fresh)).toEqual([expect.stringContaining('代码评审先看测试 kiwi')])
    expect((await b.search(hostSession('sess-b3', { cwd }), 'kiwi')).hits.map(h => h.id)).toEqual([saved.record!.id])
  })

  it('投影读不到（服务缺席或读取抛错）按对话开始时', async () => {
    const t = await boot({ get: () => { throw new Error('no such service') } })
    const session = hostSession('sess-none')
    await sessionViewWritten(session.header.id, 'write', () => t.step(session, 1, { messages: [userSaid('你好')] }))
    expect(await t.sessionView('sess-none')).toMatchObject({ origin: 'start' })
  })

  it('快照消息写进会话失败：只记日志，decision 原样返回；下一个发送点再发', async () => {
    const t = await boot()
    const session = hostSession('sess-1')
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    const spy = vi.spyOn(session, 'append').mockImplementationOnce(() => { throw new Error('log closed') })
    const empty: Decision = { kind: 'enter', messages: [] }
    expect(await t.step(session, 2, { decision: empty })).toBe(empty)
    expect(t.errors).toHaveLength(1)
    spy.mockRestore()
    await t.step(session, 3)
    expect(visibleSnapshots(session)).toHaveLength(1)
  })

  it('记忆带原话开着：注入快照里不带原话', async () => {
    const t = await setup({ search: { memoryQuotes: true } })
    await t.putGlobal({ id: 'mem_k', type: 'knowledge', name: '报销截止', content: '报销截止每月 25 日', summary: '报销截止日', source: { sessionId: 'sess-hot', eventRange: [1, 2], sourceMode: 'user-explicit' } })
    const text = await t.assembleOnce()
    expect(text).toContain('mem_k')
    expect(text).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
  })

  it('快照冻结写该会话的视图；这次对话 memory_save 新记的 id 追加进去', async () => {
    const t = await setup()
    await t.putGlobal({ id: 'mem_p', type: 'preference', content: '测试里不要 mock 数据库' })
    await t.withSessionView('write', t.assembleOnce)
    const frozen = await t.sessionView(v => expect(v).toMatchObject({ sessionId: 'sess-hot', injectedIds: ['mem_p'], savedIds: [] }))
    const saved = await t.withSessionView('write', () => t.save({ type: 'project', name: '冻结到 3 月', content: 'merge freeze 到 3 月 5 日' }))
    expect(saved.kind).toBe('saved')
    await t.sessionView(v => expect(v).toEqual({ ...frozen, savedIds: [saved.record!.id] }))
  })
})
