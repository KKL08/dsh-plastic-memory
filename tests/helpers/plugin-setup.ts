import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vi } from 'vitest'
import { fakeExec } from './exec.ts'
import { hostSession } from './host-session.ts'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { CATCHUP_BACKGROUND_INTERVAL_MS, DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import type { AutoCheckupTimer } from '../../src/gui/auto-checkup.ts'
import { apply, Config } from '../../src/index.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { record } from './record.ts'
import { SNAPSHOT_SOURCE_KIND, lastVisibleSnapshot } from '../../src/snapshot-message.ts'
import { GUI_VIEW_DIR, GUI_VIEW_FILES, sessionViewFile, sessionViewSchema, type LibraryView } from '../../src/gui/contract.ts'
import { mockCtx, makeTmpRoot, sessionViewWritten, startupViews } from './plugin-host.ts'

/** 插件向宿主登记的工具的形状；插件作用域和 agent 作用域的替身都用它。 */
export type ToolDef = { name: string; description: string; parameters: { properties: Record<string, { enum?: string[]; description?: string }> }; execute(args: unknown, exec: unknown): Promise<unknown> }
type CommandDef = { name: string; handler(inv: { rawInput: string; agent: unknown }): Promise<{ kind: string; text?: string }> }
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Loader 替身：按 schema 校验候选配置，值变了的 volatile 引用写入新值，返回变化路径（等值不报）。 */
function commitVolatile(config: Config, raw: object): string[][] {
  const next = new Config(raw as never)
  const paths: string[][] = []
  const visit = (current: unknown, candidate: unknown, path: string[]) => {
    if (typeof current !== 'object' || current === null) return
    if (VOLATILE_WRITE in current) {
      const ref = current as unknown as { get(): unknown; [VOLATILE_WRITE](v: unknown): void }
      const value = (candidate as { get(): unknown }).get()
      if (JSON.stringify(ref.get()) === JSON.stringify(value)) return
      ref[VOLATILE_WRITE](value)
      paths.push(path)
      return
    }
    for (const [key, child] of Object.entries(current)) visit(child, (candidate as Record<string, unknown>)[key], [...path, key])
  }
  visit(config, next, [])
  return paths
}

/** 手动触发宿主的对话收录和向量回填，等这一拍的两项写入都结束。 */
export function dialogueTimer() {
  let tick!: () => void
  const timer = {
    timeout: () => () => {},
    interval(callback: () => void, ms: number) {
      if (ms === CATCHUP_BACKGROUND_INTERVAL_MS) tick = callback
      return () => {}
    },
  }
  const step = async () => {
    // 计时器回调只返回向量回填的任务；同一拍的建库任务用 spy 旁听（调用照常执行），不另起一次。
    const advance = vi.spyOn(DialogueCatchup.prototype, 'advance')
    try {
      await tick()
      await Promise.all(advance.mock.results.map(r => r.value))
    } finally {
      advance.mockRestore()
    }
  }
  return { timer, step }
}

/**
 * services：额外的宿主服务（按名字给 ctx.get），如工具结果裁剪服务；其余照 mockCtx。
 * hasGetRegistration：宿主的工具注册表有没有 getRegistration，0.4.0 起才有。
 */
export async function setup(raw: object = {}, services: Record<string, unknown> & { timer?: AutoCheckupTimer } = {}, { hasGetRegistration = true } = {}) {
  const memoryRoot = await makeTmpRoot()
  const workDir = await realpath(await makeTmpRoot())
  const defs = new Map<string, ToolDef>()
  /** 按 agent 作用域注册的工具，不带作用域查不到。 */
  const agentDefs = new Map<unknown, Map<string, ToolDef>>()
  const commands: CommandDef[] = []
  /** 插件记的 warn 日志。 */
  const warnings: string[] = []
  const base = mockCtx({ timer: services.timer, commands: { register: def => { commands.push(def as CommandDef); return () => {} } } })
  const ctx = {
    ...base,
    get: (name: string) => name in services ? services[name] : base.get(name),
    logger: { info() {}, warn: (message: unknown) => { warnings.push(String(message)) }, error() {} },
    // 同名重复注册在宿主里直接抛错：重注册必须先注销
    tools: {
      register: (def: ToolDef) => {
        if (defs.has(def.name)) throw new Error(`tool "${def.name}" already registered`)
        defs.set(def.name, def)
        return () => { defs.delete(def.name) }
      },
      ...(hasGetRegistration ? { getRegistration: (name: string, scope?: unknown) => agentDefs.get(scope)?.get(name) ?? defs.get(name) } : {}),
    },
  }
  const config = new Config({ memoryRoot, ...raw } as never)
  await apply(ctx as never, config)
  const session = hostSession('sess-hot', { cwd: workDir })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
  ctx.listeners.get('session/created')!(session)
  await startupViews(memoryRoot)

  /** 走一个轮中的发送点（decision 没有消息、直接追加），返回模型此后看到的快照文本。 */
  const assembleOnce = async () => {
    const payload = { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }
    await ctx.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [] }))
    return lastVisibleSnapshot(session.deriveMessages())
  }
  /** 改配置并发事件；监听器返回的 promise（含视图重写）等它跑完。 */
  const update = async (next: object) => {
    const paths = commitVolatile(config, { memoryRoot, ...next })
    await ctx.listeners.get('loader/volatile-update')!(paths)
    return paths
  }
  const tool = (name: string) => defs.get(name)!
  const exec = fakeExec({ agent: { session, options: {} } } as never)
  const save = (args: object) => tool('memory_save').execute(
    { action: 'create', scope: 'workspace', summary: '摘要', sourceMode: 'user-explicit', ...args }, exec) as Promise<{ kind: string; code?: string; record?: { id: string } }>
  const command = async (line: string, agent: unknown = { session }) => {
    const r = await commands[0]!.handler({ rawInput: line.slice('/memory'.length), agent })
    return { kind: r.kind, body: JSON.parse(r.text!) as Record<string, unknown> }
  }
  const sessionViewPath = join(memoryRoot, GUI_VIEW_DIR, sessionViewFile('sess-hot'))
  const withSessionView = <T>(expected: 'write' | 'unchanged', trigger: () => Promise<T>) =>
    sessionViewWritten(session.header.id, expected, trigger)
  const sessionView = async (check: (v: ReturnType<typeof sessionViewSchema.parse>) => void) => {
    const v = sessionViewSchema.parse(JSON.parse(await readFile(sessionViewPath, 'utf8')))
    check(v)
    return v
  }
  const putGlobal = async (r: Parameters<typeof record>[0]) => {
    await mkdir(join(memoryRoot, 'global'), { recursive: true })
    await writeFile(join(memoryRoot, 'global', `${r!.id}.md`), encodeRecord(record(r), {}), 'utf8')
  }
  /** 宿主压缩结束（成功不带 error，失败带 error）。 */
  const endCompaction = (time: number, error?: string) => ctx.listeners.get('session/event')!(session,
    { type: 'compaction/end', time, data: { compactionId: 'cmp_1', turn: 1, ...(error === undefined ? {} : { error }) } })
  /** 会话里一共发过几份快照消息（含已被后来那份取代的）。 */
  const snapshotCount = () => session.deriveMessages().filter(m => m.source.kind === SNAPSHOT_SOURCE_KIND).length
  return { memoryRoot, defs, agentDefs, warnings, llmRequests: base.llmRequests, llmScript: base.llmScript, config, session, listeners: ctx.listeners, dispose: base.dispose, assembleOnce, snapshotCount, update, tool, exec, save, command, withSessionView, sessionView, putGlobal, endCompaction }
}

/** 全局视图是旁路写入：等它满足条件。 */
export const globalView = <T>(t: Awaited<ReturnType<typeof setup>>, name: keyof typeof GUI_VIEW_FILES, schema: { parse(v: unknown): T }, check: (v: T) => void) =>
  vi.waitFor(async () => {
    const v = schema.parse(JSON.parse(await readFile(join(t.memoryRoot, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')))
    check(v)
    return v
  })

/** 按视图中的层和条目顺序取出记忆标识。 */
export const libraryIds = (v: LibraryView) => v.layers.flatMap(l => l.items.map(m => m.id))
