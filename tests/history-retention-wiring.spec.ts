import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Session, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { createSystemMessage, createUserMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { apply, Config } from '../src/index.ts'
import { DAY_MS } from '../src/retention.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { STATE_CHANGE_VERSION, newVersionId, type HistoryLayer } from '../src/storage/history.ts'
import { GLOBAL_DIR } from '../src/storage/paths.ts'
import { defaultRootLock } from '../src/storage/root-lock.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { MemoryStore } from '../src/store.ts'
import { fakeExec } from './helpers/exec.ts'
import { record } from './helpers/record.ts'
import { readUserTurn, USER_TURN_BOUNDARY } from './helpers/session-log.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'

// 保留规则的接线：经 apply() 注册的真实工具和发送点走一遍，配置照用户写的给，宿主对象只按最小结构伪造（进程边界）。
// 保留天数接到工具结果；历史保留规则接到快照冻结点（冻结之后在后台清理）。

type ToolDef = { name: string; execute(args: unknown, exec: ToolRunContext): Promise<unknown> }

const tmpDirs: string[] = []
async function makeTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pm-retention-wiring-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(tmpDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

const log = { info() {}, warn() {}, error() {} }

// 进程边界：文件删除。gate 设上时，删历史版本文件先报到（entered）再等 gate 放行；放行后照常删，记进 deleted
const io = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined, entered: undefined as (() => void) | undefined, deleted: [] as string[] }))
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    rm: async (...args: Parameters<typeof real.rm>) => {
      const path = String(args[0])
      if (io.gate === undefined || !path.includes('/.history/')) return real.rm(...args)
      io.entered?.()
      await io.gate
      await real.rm(...args)
      io.deleted.push(path)
    },
  }
})
afterEach(() => { io.gate = undefined; io.entered = undefined; io.deleted = [] })

async function boot(memoryRoot: string, config: object) {
  const disposers: Array<() => unknown> = []
  const volatile = new Map<string, (paths: string[][]) => Promise<void>>()
  const defs = new Map<string, ToolDef>()
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const llm = {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: '{"findings":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessionQuery = { readEvent: async () => ({ events: [], startSeq: 0, endSeq: 0 }), readSession: readUserTurn }
  const turnProjection = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? USER_TURN_BOUNDARY : undefined) }
  const ctx = {
    tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => { defs.delete(def.name) } } },
    on: (event: string, fn: (...args: unknown[]) => unknown) => {
      if (event === 'loader/volatile-update') volatile.set(event, fn as (paths: string[][]) => Promise<void>)
      listeners.set(event, fn)
      return () => {}
    },
    get: (name: string) => (name === 'llm' ? llm : name === 'sessionQuery' ? sessionQuery : name === 'sessionProjections' ? turnProjection : undefined),
    inject: () => () => {},
    // 宿主的生命周期：effect 立即执行，返回的卸载回调攒起来，dispose() 按注册的反序全部执行完
    effect: (fn: () => () => unknown) => { const off = fn(); disposers.push(off); return off },
    logger: log,
  }
  const cwd = await makeTmp()
  const live = new Config({ memoryRoot, ...config } as never)
  await apply(ctx as never, live)
  const exec = () => fakeExec({
    agent: { session: { header: { id: 'sess-main', cwd }, seq: 3, requestHeader: () => undefined }, options: { provider: 'p', model: 'm' } } as unknown as ToolRunContext['agent'],
  })
  const newSession = (id: string) => {
    const session = Session.create(id as SessionId, [], { version: SESSION_FORMAT_VERSION, id: id as SessionId, createdAt: 0, isSeeded: false, cwd })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    return session
  }
  const main = newSession('sess-main')
  /** 宿主走一步：pre-step 交出 decision（第一步带着用户消息时冻结快照，快照消息排在用户消息前面）。 */
  const step = (n: number, messages: UserMessage[] = [], session = main) => listeners.get('agent/pre-step')!(
    { agent: { session }, messages, turn: 1, step: n, signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages }),
  ) as Promise<{ kind: string; messages: UserMessage[] }>
  const tool = (name: string, args: object) => defs.get(name)!.execute(args, exec()) as Promise<{ message: string }>
  /** 插件卸载：执行全部卸载回调（宿主等每个回调做完）。 */
  const dispose = async () => { for (const off of disposers.splice(0).reverse()) await off() }
  /** 宿主提交 history.* 的新值（写进运行中的 volatile 引用），再发 loader/volatile-update。 */
  const setHistory = async (patch: Record<string, unknown>) => {
    const next = new Config({ memoryRoot, history: patch } as never)
    const write = Symbol.for('cosmokit.volatile.write')
    for (const key of Object.keys(patch) as Array<keyof Config['history']>) {
      ;(live.history[key] as unknown as { [write](value: unknown): void })[write](next.history[key].get())
    }
    await volatile.get('loader/volatile-update')!(Object.keys(patch).map(key => ['history', key]))
  }
  return { step, tool, dispose, setHistory, newSession }
}

const hello = () => [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })]
/** 同一进程同一记忆根共用一把写锁：拿到它，说明在锁里跑的疏化都已经结束。 */
const lockIdle = (memoryRoot: string) => defaultRootLock(memoryRoot, log).run(async () => {})

/** 插件加载前直接在记忆根上放一条全局记忆和它的几版历史（结束时刻按 daysAgo 往前推）。 */
async function seed(memoryRoot: string, id: string, daysAgo: readonly number[]) {
  const now = Date.now()
  const sidecar = new SidecarStore({ root: memoryRoot, log, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root: memoryRoot, stats: sidecar.recallStats, log }), log, sidecar.recallStats)
  const page = (content: string) => record({ id, name: `状态页 ${id}`, content, createdAt: now - 200 * DAY_MS, updatedAt: now, lastConfirmedAt: now })
  await store.create(page('现在'))
  const layer: HistoryLayer = { dir: join(memoryRoot, GLOBAL_DIR), loc: { scope: 'global' } }
  for (const [i, days] of daysAgo.entries()) {
    const endedAt = now - days * DAY_MS
    await store.history.write(layer, { versionId: newVersionId(endedAt, []), record: page(`第 ${i + 1} 版`), extras: {}, startedAt: endedAt - 3_600_000, endedAt, kind: STATE_CHANGE_VERSION, writes: [] })
  }
  return async () => (await store.history.list(layer, id)).versions.map(v => v.record.content)
}

describe('保留天数接到工具结果', () => {
  it('配置 retention.days 改成 30：删除记忆的结果写「30 天内可用 memory_snapshot 恢复」', async () => {
    const memoryRoot = await makeTmp()
    await seed(memoryRoot, 'mem_a', [])
    const { tool } = await boot(memoryRoot, { retention: { days: 30 } })
    const result = await tool('memory_forget', { ids: ['mem_a'], reason: '用户要求删除' })
    expect(result.message).toContain('30 天内可用 memory_snapshot 恢复')
  })

  it('不写 retention.days：按缺省 14 天写', async () => {
    const memoryRoot = await makeTmp()
    await seed(memoryRoot, 'mem_a', [])
    const { tool } = await boot(memoryRoot, {})
    const result = await tool('memory_forget', { ids: ['mem_a'], reason: '用户要求删除' })
    expect(result.message).toContain('14 天内可用 memory_snapshot 恢复')
  })
})

describe('历史保留规则接到快照冻结点', () => {
  it.each([
    ['没写 history.*', {}],
    ['还写着作废的 retention: thinned', { history: { retention: 'thinned', thinEveryDays: 7 } }],
    ['还写着作废的 retention: recent', { history: { retention: 'recent', keepRecent: 1 } }],
  ])('%s：插件照常加载，冻结之后一版不删', async (_label, config) => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step } = await boot(memoryRoot, config)
    await step(1, hello())
    await lockIdle(memoryRoot)
    expect(await left()).toHaveLength(4)
  })

  it('打开清理、保留期 7 天：第一个发送点照常交出快照，之后在后台按配置清理，只剩期内的一版', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step } = await boot(memoryRoot, { history: { cleanupOldVersions: true, keepAllDays: 7 } })
    const decision = await step(1, [createUserMessage({ content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } })])
    expect(decision.messages.length).toBeGreaterThan(1)
    await vi.waitFor(async () => { expect(await left()).toEqual(['第 4 版']) })
  })
})

describe('清理跟着插件的生命周期和配置走', () => {
  it('卸载时在途的清理停在下一个删除之前：第一个删除卡住时开始卸载，放行后卸载收尾，之后一份文件都不再删', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step, dispose } = await boot(memoryRoot, { history: { cleanupOldVersions: true, keepAllDays: 7 } })
    let release!: () => void
    io.gate = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { io.entered = resolve })
    await step(1, hello())
    await entered
    const disposing = dispose()
    release()
    await disposing
    await lockIdle(memoryRoot)
    expect(io.deleted).toHaveLength(1)
    expect(await left()).toEqual(['第 2 版', '第 3 版', '第 4 版'])
  })

  it('卸载之后再冻结快照：不再启动清理', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step, dispose } = await boot(memoryRoot, { history: { cleanupOldVersions: true, keepAllDays: 7 } })
    await dispose()
    await step(1, hello())
    await lockIdle(memoryRoot)
    expect(await left()).toHaveLength(4)
  })

  it('全部保留时冻结过一次，打开清理：下一次冻结就按新配置清理（没做事的那次不占一天一次的额度）', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step, setHistory, newSession } = await boot(memoryRoot, { history: { keepAllDays: 7 } })
    await step(1, hello())
    await lockIdle(memoryRoot)
    expect(await left()).toHaveLength(4)
    await setHistory({ cleanupOldVersions: true })
    await step(1, hello(), newSession('sess-next'))
    await vi.waitFor(async () => { expect(await left()).toEqual(['第 4 版']) })
  })

  it('清理途中改了 history.*：在途的旧清理做完也不把节流记回去，下一次冻结按新配置清理', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step, setHistory, newSession } = await boot(memoryRoot, { history: { cleanupOldVersions: true, keepAllDays: 80 } })
    let release!: () => void
    io.gate = new Promise<void>(resolve => { release = resolve })
    const entered = new Promise<void>(resolve => { io.entered = resolve })
    await step(1, hello())
    await entered
    await setHistory({ keepAllDays: 7 })
    release()
    await lockIdle(memoryRoot)
    expect(await left()).toEqual(['第 2 版', '第 3 版', '第 4 版'])
    await step(1, hello(), newSession('sess-next'))
    await vi.waitFor(async () => { expect(await left()).toEqual(['第 4 版']) })
  })

  it('清理过一次后改了 history.*：清掉节流记录，同一天的下一次冻结就按新的天数清理', async () => {
    const memoryRoot = await makeTmp()
    const left = await seed(memoryRoot, 'mem_h', [100, 60, 30, 1])
    const { step, setHistory, newSession } = await boot(memoryRoot, { history: { cleanupOldVersions: true, keepAllDays: 80 } })
    await step(1, hello())
    await vi.waitFor(async () => { expect(await left()).toEqual(['第 2 版', '第 3 版', '第 4 版']) })
    await setHistory({ keepAllDays: 7 })
    await step(1, hello(), newSession('sess-next'))
    await vi.waitFor(async () => { expect(await left()).toEqual(['第 4 版']) })
  })
})
