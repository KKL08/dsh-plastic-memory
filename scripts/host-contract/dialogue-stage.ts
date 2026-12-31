/**
 * 原话检索的几组用例共用的部分：开对话、说话、用 memory_search 搜、等一条原话搜得到、核对记录库里的行。不调模型。
 * 断言用的取值函数是纯函数，有单测。
 *
 * 只用可擦除的 TypeScript 语法，由宿主进程直接加载（同 verify-plugin.ts）。
 */
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { DIALOGUE_QUOTE_TAG } from '../../src/search/dialogue-format.ts'
import { listKeywordFiles } from '../../src/storage/dialogue-keywords.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import type { AgentHandle, Agents, Exec } from './verify-plugin.ts'
import { quotedSessions, takeTurn, type HostWorkspace, type TurnContext, type TurnStep } from './workspaces.ts'

export interface CaseResult { ok: boolean; detail: string; skipped?: boolean }

/** 宿主加载器：按配置项停用、启用，和看每一项起来没有。 */
export interface HostLoader {
  entries(): Iterable<{ options: { id: string; disabled?: unknown }; fiber?: { state: number }; update(options: { disabled: boolean }): Promise<void> }>
  await(): Promise<void>
}

export interface DialogueCaseDeps {
  ctx: TurnContext
  call(tool: string, args: unknown, exec: Exec): Promise<unknown>
  /** 模型看到的那段文字。 */
  renderedOf(tool: string, args: unknown, value: unknown): string
  attempt(id: string, fn: () => Promise<CaseResult>): Promise<void>
  /** 只输出、不判对错的观察。 */
  observe(id: string, detail: string): void
  mkFolder(label: string): string
  loader: HostLoader
  hostVersion: string
}

/** 等一条原话搜得到的上限：插件最多每 60 秒按宿主的会话清单对一次账。 */
const WAIT_MS = 75_000
const POLL_MS = 2_000
export const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/** 失败信息里带的原文，过长时只留两头。 */
export function clip(text: string, max = 600): string {
  return JSON.stringify(text.length <= max ? text : `${text.slice(0, max / 2)} …… ${text.slice(-max / 2)}`)
}

/** said 在正文里出现几次。 */
export function timesOf(text: string, said: string): number {
  return text.split(said).length - 1
}

/** 原话引到的会话，按第一次出现的先后。 */
export function sessionOrder(text: string): string[] {
  return [...new Set([...text.matchAll(/〔引用 ([^#〕]+)#/g)].map(([, id]) => id!))]
}

/** 这个会话的消息引用，按出现先后；搜索给的原话和「已经给过」的说明里都算。 */
export function refsOf(text: string, sessionId: string): string[] {
  return [...new Set([...text.matchAll(/([^\s〔〕、：]+)#(\d+)/g)].filter(([, id]) => id === sessionId).map(([ref]) => ref))]
}

/** 这个会话的原话上面那行会话头；一场对话的正文里换行都有缩进，空行只出现在两场对话之间。 */
export function headingOf(text: string, sessionId: string): string | undefined {
  const body = text.split(`<${DIALOGUE_QUOTE_TAG}>\n`)[1]?.split(`\n</${DIALOGUE_QUOTE_TAG}>`)[0]
  return body?.split('\n\n').find(block => block.includes(`〔引用 ${sessionId}#`))?.split('\n')[0]
}

const FILLER = '这一段是普通的讨论记录，只用来把消息撑长，里面没有要找的词。'

/** 一条很长的消息：开头和结尾各有一句，中间是没有关键词的段落。 */
export function longText(head: string, tail: string, chars = 16_000): string {
  const paragraph = FILLER.repeat(12)
  return [head, ...Array.from({ length: Math.ceil(chars / paragraph.length) }, () => paragraph), tail].join('\n\n')
}

/** 插件的对话记录库里一个会话的行：段的 id、关键词索引收了几条消息、是不是已移出。 */
export interface RecordedSession { segmentIds: number[]; indexed: number; isRemoved: boolean }

/** 直接读插件的对话记录库（只读），核对它收了什么。宿主的数据目录里应当只有一个。 */
export class RecordsProbe {
  private readonly dataHome: string
  constructor(dataHome: string) {
    this.dataHome = dataHome
  }

  /** 库里有哪几代、读的是哪一代。没换代时前后逐字相同。 */
  generations(): string {
    return this.read(db => JSON.stringify(db.prepare('SELECT gen, is_read FROM generations ORDER BY gen').all()))
  }

  /** 新启动的宿主可能还有会话排队。先等待读取代建完、队列清空，才能用零命中核对路线。 */
  isReady(): boolean {
    return this.withIndex((db, index, gen) =>
      db.prepare('SELECT 1 FROM generations WHERE gen = ? AND is_complete = 1 AND NOT EXISTS (SELECT 1 FROM queue WHERE gen = ?)').get(gen, gen) !== undefined
      && index.prepare("SELECT 1 FROM meta WHERE key = 'built_at'").get() !== undefined) ?? false
  }

  session(sessionId: string): RecordedSession {
    return this.withIndex((db, index, gen) => {
      const rows = db.prepare('SELECT id FROM segments WHERE gen = ? AND session_id = ? ORDER BY id').all(gen, sessionId) as Array<{ id: number }>
      const indexed = index.prepare('SELECT COUNT(*) AS n FROM messages JOIN sessions USING (session_key) WHERE session_id = ?').get(sessionId)!.n as number
      const session = db.prepare('SELECT is_removed FROM sessions WHERE gen = ? AND session_id = ?').get(gen, sessionId) as { is_removed: number } | undefined
      return { segmentIds: rows.map(row => row.id), indexed, isRemoved: session?.is_removed === 1 }
    }) ?? { segmentIds: [], indexed: 0, isRemoved: false }
  }

  private withIndex<T>(use: (db: DatabaseSync, index: DatabaseSync, gen: number) => T): T | undefined {
    return this.read((db, dir) => {
      const gen = db.prepare('SELECT gen FROM generations WHERE is_read = 1').get()?.gen
      const file = listKeywordFiles(dir).find(f => f.gen === gen && f.name.endsWith('.sqlite'))
      if (!file) return undefined
      const index = new DatabaseSync(join(dir, file.name), { readOnly: true })
      try { return use(db, index, file.gen) } finally { index.close() }
    })
  }

  private read<T>(use: (db: DatabaseSync, dir: string) => T): T {
    const root = join(this.dataHome, 'plastic-memory')
    const files = existsSync(root) ? readdirSync(root).map(dir => join(root, dir, DIALOGUE_RECORDS_FILE)).filter(existsSync) : []
    if (files.length !== 1) throw new Error(`应当只有一个对话记录库，找到 ${files.length} 个：${files.join('、')}`)
    const db = new DatabaseSync(files[0]!, { readOnly: true })
    try { return use(db, dirname(files[0]!)) } finally { db.close() }
  }
}

/** 一次 memory_search：结果本身，和模型看到的正文。 */
export interface Found { text: string; hits: ReadonlyArray<{ id: string; quote?: string }> }
/** 搜了几次、最后一次的结果；到时限还没等到时 isFound 为假。 */
export interface Waited extends Found { isFound: boolean; tries: number }

/** 一场对话，宿主的真 Agent。 */
export class Talk {
  readonly id: string
  private turns = 0
  private readonly stage: DialogueStage
  private readonly handle: AgentHandle
  constructor(stage: DialogueStage, handle: AgentHandle) {
    this.stage = stage
    this.handle = handle
    this.id = handle.agent.id
  }

  get agent(): AgentHandle['agent'] {
    return this.handle.agent
  }

  /** 正在写的这一轮的位置，工具调用记进会话日志时用。 */
  get position(): { turn: number; step: number } {
    return { turn: this.turns, step: 1 }
  }

  /** 开一轮、说一句话，在这一轮里做 act；写完刷盘。 */
  async turn<T>(text: string, act: (step: TurnStep) => Promise<T>): Promise<T> {
    const result = await takeTurn(this.stage.deps.ctx, this.agent, ++this.turns, text, act)
    await this.flush()
    return result
  }

  /** 说一句话，返回这条消息的引用。 */
  say(text: string): Promise<string> {
    return this.turn(text, async ({ saidSeq }) => `${this.id}#${saidSeq}`)
  }

  /** 宿主的会话索引只收落了盘的消息。 */
  async flush(): Promise<void> {
    await (this.stage.deps.ctx.get('sessions') as { flush(session: unknown): Promise<boolean> }).flush(this.agent.session)
  }

  /** 另开一轮搜一次：同一轮里连着搜有次数上限。 */
  search(query: string, source: 'dialogue' | 'both' = 'dialogue'): Promise<Found> {
    return this.turn('以前说过什么', ({ exec }) => this.searchNow(query, source, exec))
  }

  /** 在已经开着的这一轮里搜。 */
  async searchNow(query: string, source: 'dialogue' | 'both', exec: Exec, conditions: { after?: string; before?: string; role?: 'user' | 'assistant' } = {}): Promise<Found> {
    await this.flush()
    const { call, renderedOf } = this.stage.deps
    const args = { query, source, ...conditions }
    const value = await call('memory_search', args, exec) as { hits?: Found['hits'] }
    return { text: renderedOf('memory_search', args, value), hits: value.hits ?? [] }
  }

  close(): Promise<void> {
    return this.stage.close(this.handle)
  }
}

export class DialogueStage {
  readonly deps: DialogueCaseDeps
  private readonly open = new Set<AgentHandle>()
  constructor(deps: DialogueCaseDeps) {
    this.deps = deps
  }

  /** 开一场对话。给了工作区的先建后挂；setup 在 agent 自己的作用域里装东西。 */
  async talk(cwd: string, { workspace, setup }: { workspace?: HostWorkspace; setup?: (agentCtx: unknown) => Promise<void> } = {}): Promise<Talk> {
    const agents = this.deps.ctx.get('agents') as Agents
    const handle = await agents.create({ sessionId: randomUUID(), meta: { cwd }, ...setup && { setup } })
    this.open.add(handle)
    const talk = new Talk(this, handle)
    await workspace?.attachSession(talk.id)
    return talk
  }

  /**
   * 反复搜到 isEnough 为止。每次都用一场新对话：给过的原话在同一场对话里不再给第二次，几次的结果也就不会互相影响。
   * 说话的对话要开着、先建好：一个目录第一次有对话来搜时，插件当场把那里开着的会话都追上。
   */
  async waitFor(cwd: string, query: string, isEnough: (found: Found) => boolean, { source = 'dialogue', workspace }: { source?: 'dialogue' | 'both'; workspace?: HostWorkspace } = {}): Promise<Waited> {
    const deadline = Date.now() + WAIT_MS
    for (let tries = 1; ; tries++) {
      const searcher = await this.talk(cwd, { workspace })
      const found = await searcher.search(query, source)
      await searcher.close()
      const isFound = isEnough(found)
      if (isFound || Date.now() >= deadline) return { ...found, isFound, tries }
      await pause(POLL_MS)
    }
  }

  /** 等到搜得到这场对话的原话。 */
  waitForTalk(cwd: string, query: string, talk: Talk, workspace?: HostWorkspace): Promise<Waited> {
    return this.waitFor(cwd, query, ({ text }) => quotedSessions(text).includes(talk.id), { workspace })
  }

  async close(handle: AgentHandle): Promise<void> {
    if (this.open.delete(handle)) await handle.dispose()
  }

  /** 一条用例，用完把开着的对话都卸下。 */
  run(id: string, fn: () => Promise<CaseResult>): Promise<void> {
    return this.deps.attempt(id, async () => {
      try {
        return await fn()
      } finally {
        for (const handle of [...this.open]) await this.close(handle)
      }
    })
  }
}

/** 几项都要成立的用例：列出每一项和没成立时实际拿到的值。 */
export function verdict(checks: ReadonlyArray<readonly [label: string, ok: boolean, actual: string]>): CaseResult {
  return { ok: checks.length > 0 && checks.every(([, ok]) => ok), detail: checks.map(([label, ok, actual]) => ok ? `${label}=对` : `${label}=不对，实际 ${actual}`).join(' | ') }
}

/** 停用或启用一项宿主配置，等宿主稳定下来。 */
export async function setDisabled(loader: HostLoader, id: string, disabled: boolean): Promise<void> {
  const entry = [...loader.entries()].find(e => e.options.id === id)
  if (entry === undefined) throw new Error(`宿主的配置里没有 ${id}`)
  await entry.update({ disabled })
  await loader.await()
}
