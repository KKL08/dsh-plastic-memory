import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Session, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import { createSystemMessage, type StreamChunk, type UserMessage } from '@deepseek-ai/dsh-llm'
import { ViewWriter } from '../src/gui/view-writer.ts'
import { apply, Config } from '../src/index.ts'
import { PendingDecisionsStore, conflictFingerprint } from '../src/governance/decisions.ts'
import { EXCEPTION_NOTES } from '../src/governance/rule-exceptions.ts'
import { readExceptionRows } from '../src/storage/checkup-cache.ts'
import { SidecarStore } from '../src/storage/sidecar.ts'
import { CHECKUP_CACHE_FILE, localStateDir } from '../src/storage/paths.ts'
import { snapshotTextOf } from '../src/snapshot-message.ts'
import { MemoryStore } from '../src/store.ts'
import { FileTable } from '../src/storage/file-table.ts'
import type { RecallStats } from '../src/storage/schema.ts'
import { fakeExec } from './helpers/exec.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from './helpers/in-memory-kv.ts'
import { record } from './helpers/record.ts'
import { readUserTurn, USER_TURN_BOUNDARY } from './helpers/session-log.ts'
import { sidecarSchemas } from './helpers/sidecar-schemas.ts'

// 接线：经 apply() 注册的裁决入口（memory_confirm、界面裁决）写例外行，体检入口（memory_scan、界面手动体检）同步例外表，
// 冻结快照读例外表加标注。宿主对象只按最小结构伪造（进程边界），模型桩不报任何发现。

type ToolDef = { name: string; execute(args: unknown, exec: ToolRunContext): Promise<unknown> }
type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }
type Saved = { kind: string; record: { id: string; workspacePath?: string; name: string; summary: string; content: string } }

const tmpDirs: string[] = []
const liveCtxs: Array<() => Promise<void>> = []
async function makeTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'pm-rule-exceptions-wiring-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(liveCtxs.splice(0).map(dispose => dispose()))
  await Promise.all(tmpDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function boot(governance: { enabled: boolean }, shared?: { memoryRoot: string; cwd: string }) {
  const disposers: Array<() => unknown> = []
  const dispose = async () => { for (const d of disposers.splice(0).reverse()) await d() }
  const collect = (fn: unknown) => { if (typeof fn === 'function') disposers.push(fn as () => unknown) }
  liveCtxs.push(dispose)
  const defs = new Map<string, ToolDef>()
  const commands: CommandDef[] = []
  const listeners = new Map<string, (...args: unknown[]) => unknown>()
  const llm = {
    async *stream(): AsyncIterable<StreamChunk> {
      yield { type: 'text-delta', index: 0, text: '{"findings":[]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const sessionQuery = { readEvent: async () => ({ events: [], startSeq: 0, endSeq: 0 }), readSession: readUserTurn }
  const turnProjection = { stateOf: (_s: object, key: string) => (key === 'turnBoundary' ? USER_TURN_BOUNDARY : undefined) }
  const agentDefaultModel = { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4-flash' }) }
  const services: Record<string, unknown> = { llm, sessionQuery, sessionProjections: turnProjection, agentDefaultModel }
  const ctx = {
    tools: { register: (def: ToolDef) => { defs.set(def.name, def); return () => { defs.delete(def.name) } } },
    on: (event: string, fn: (...args: unknown[]) => unknown) => { listeners.set(event, fn); return () => {} },
    get: (name: string) => services[name],
    inject: (deps: string[], callback: (child: Record<string, unknown>) => unknown) => {
      if (deps.includes('commands')) collect(callback({ commands: { register: (def: CommandDef) => { commands.push(def); return () => {} } } }))
      return () => {}
    },
    effect: (fn: () => unknown) => { collect(fn()) },
    logger: { info() {}, warn() {}, error() {} },
  }
  const memoryRoot = shared?.memoryRoot ?? await makeTmp()
  const cwd = shared?.cwd ?? await makeTmp()
  await apply(ctx as never, new Config({ memoryRoot, governance: { ...governance, toolLoading: 'eager' } } as never))
  const agent = { session: { header: { id: 'sess-main', cwd }, seq: 3, requestHeader: () => undefined }, options: { provider: 'deepseek', model: 'deepseek-v4-flash' } }
  const exec = fakeExec({ agent: agent as unknown as ToolRunContext['agent'] })
  const call = (tool: string, args: unknown) => defs.get(tool)!.execute(args, exec)
  const command = async (rawInput: string) => JSON.parse((await commands[0]!.handler({ rawInput, agent })).text!) as { ok: boolean }
  const ledger = new PendingDecisionsStore(new SidecarStore({ root: memoryRoot, schemas: sidecarSchemas, log: { info() {}, warn() {}, error() {} } }).pending)
  /** 一个新会话冻结一次快照，返回快照正文。 */
  const freeze = async (id: string) => {
    const session = Session.create(id as SessionId, [], { version: SESSION_FORMAT_VERSION, id: id as SessionId, createdAt: 0, isSeeded: false, cwd })
    session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    const decision = await listeners.get('agent/pre-step')!(
      { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [] as UserMessage[] }),
    ) as { messages: UserMessage[] }
    for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
    return session.deriveMessages().map(snapshotTextOf).find(t => t !== undefined)!
  }
  return { dispose, memoryRoot, cwd, call, command, ledger, freeze, dbPath: join(localStateDir(memoryRoot), CHECKUP_CACHE_FILE) }
}

const base = { sourceMode: 'user-explicit', tags: [], force: true, type: 'preference' }

/** 一条全局记忆、一条项目记忆，账本里挂一条它们的横向矛盾。 */
async function pair(h: Awaited<ReturnType<typeof boot>>, tag: string) {
  // 写入工具在项目会话里把全局降级为候选，全局记忆直接放进记忆根
  const g = record({ id: `mem_g${tag}`, name: `注释语言${tag}`, summary: `注释用中文${tag}`, content: `代码注释用中文${tag}`, type: 'preference', createdAt: Date.now(), updatedAt: Date.now(), lastConfirmedAt: Date.now() })
  await new MemoryStore(new FileTable({ root: h.memoryRoot, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable()).put(g, { kind: 'global' })
  const p = (await h.call('memory_save', { ...base, action: 'create', scope: 'workspace', name: `本项目注释${tag}`, summary: `本项目注释用英文${tag}`, content: `这个项目的代码注释用英文${tag}` }) as Saved).record
  expect(p.workspacePath).toBeDefined()
  const ws = p.workspacePath!
  const { entry } = await h.ledger.upsert({ memoryIds: [g.id, p.id], summary: '注释语言矛盾', workspaces: ['global', ws], fingerprint: conflictFingerprint([g, p]) }, Date.now())
  return { g, p, ws, entry }
}

const clearTable = (dbPath: string) => {
  const db = new DatabaseSync(dbPath)
  db.exec('DELETE FROM rule_exceptions')
  db.close()
}

describe('经注册处的接线', () => {
  it('memory_confirm 裁成例外写行，新的冻结标记忆句；memory_scan、界面手动体检把清空的表补回来', async () => {
    const h = await boot({ enabled: true })
    const { g, ws, entry } = await pair(h, '')
    expect(await h.call('memory_confirm', { action: 'resolve', decisionId: entry.id, verdict: 'exception' })).toMatchObject({ kind: 'resolved' })
    expect(readExceptionRows(h.dbPath, ws)).toHaveLength(1)
    const text = await h.freeze('sess-a')
    expect(text.split('\n').find(l => l.includes(`[${g.id}]`))).toContain(EXCEPTION_NOTES.memory)

    clearTable(h.dbPath)
    expect(await h.call('memory_scan', {})).toMatchObject({ kind: 'single' })
    expect(readExceptionRows(h.dbPath, ws)).toHaveLength(1)

    clearTable(h.dbPath)
    expect(await h.command(` scan ${JSON.stringify({ workspacePath: ws })}`)).toMatchObject({ ok: true })
    expect(readExceptionRows(h.dbPath, ws)).toHaveLength(1)
  })

  it('界面裁成例外写行', async () => {
    const h = await boot({ enabled: true })
    const { ws, entry } = await pair(h, '')
    expect(await h.command(` resolve ${JSON.stringify({ decisionId: entry.id, verdict: 'exception' })}`)).toMatchObject({ ok: true })
    expect(readExceptionRows(h.dbPath, ws)).toHaveLength(1)
  })

  it('体检开关关着照样标注', async () => {
    const on = await boot({ enabled: true })
    const { g, entry } = await pair(on, '')
    await on.call('memory_confirm', { action: 'resolve', decisionId: entry.id, verdict: 'exception' })
    const off = await boot({ enabled: false }, { memoryRoot: on.memoryRoot, cwd: on.cwd })
    const text = await off.freeze('sess-off')
    expect(text.split('\n').find(l => l.includes(`[${g.id}]`))).toContain(EXCEPTION_NOTES.memory)
  })
})

it('卸载会等在途的视图写入写完才返回', async () => {
  // 卡住一次全量重写：它开始收集之前停住，放开后照常收集、落盘
  type WriteGlobal = (this: ViewWriter, names: readonly string[]) => Promise<unknown>
  const prototype = ViewWriter.prototype as unknown as { writeGlobal: WriteGlobal }
  const writeGlobal = prototype.writeGlobal
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let started!: () => void
  const isStarted = new Promise<void>((resolve) => { started = resolve })
  let isWritten = false
  const blocked = vi.spyOn(prototype, 'writeGlobal').mockImplementationOnce(async function (this: ViewWriter, names) {
    started()
    await gate
    const views = await writeGlobal.call(this, names)
    isWritten = true
    return views
  })
  const disposingWriter = vi.spyOn(ViewWriter.prototype, 'dispose')
  try {
    const h = await boot({ enabled: true })
    await pair(h, '收尾')
    const refreshing = h.command(' refresh-views')
    await isStarted
    let isDisposed = false
    const disposing = h.dispose().then(() => { isDisposed = true })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(isDisposed).toBe(false)
    release()
    await disposing
    expect(isWritten).toBe(true)
    // 写入器本身也撤下了，且卸载返回时它已收完尾
    expect(disposingWriter).toHaveBeenCalledTimes(1)
    await expect(Promise.race([disposingWriter.mock.results[0]!.value, Promise.resolve('仍在写入')])).resolves.toBeUndefined()
    await refreshing
  } finally {
    blocked.mockRestore()
    disposingWriter.mockRestore()
  }
})
