import { createHash } from 'node:crypto'
import { access, lstat, mkdir, readFile, readdir, readlink, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { expect, vi } from 'vitest'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import { encodeMemoryCommand, type MemoryCommand } from '../../src/gui/contract.ts'
import { RootSync } from '../../src/hosts/dsh/root-sync.ts'
import { apply, Config } from '../../src/index.ts'
import type { RelocationMarker } from '../../src/storage/relocation-marker.ts'
import { CATCHUP_BACKGROUND_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import { fakeExec } from './exec.ts'
import { hostSession } from './host-session.ts'
import { makeTmpRoot, mockCtx } from './plugin-host.ts'
import { messageFrom } from './session-log.ts'

/** 一个临时家目录里的两对位置：老的在 ~/.dsh 下，新的在用户目录下。 */
export interface RelocationHome {
  home: string
  userDir: string
  /** 老记忆根、老本机状态目录。 */
  O: string
  S: string
  /** 新记忆根、新本机状态目录。 */
  N: string
  T: string
}

/**
 * 建一个临时家目录，把 HOME、用户目录都指过去，不设 DSH_HOME：插件用的数据目录就是 ~/.dsh。
 * 测试守卫给整轮测试设的是同一个用户目录，用例之间不能共用，所以每条都要调。
 */
export async function relocationHome(): Promise<RelocationHome> {
  const home = await realpath(await makeTmpRoot())
  const userDir = join(home, '.lightcone/plastic-memory')
  vi.stubEnv('HOME', home)
  vi.stubEnv('USERPROFILE', home)
  vi.stubEnv('DSH_HOME', undefined)
  vi.stubEnv('PLASTIC_MEMORY_HOME', userDir)
  if (homedir() !== home) throw new Error('家目录没指到临时目录')
  const O = join(home, '.dsh/memories')
  const digest = createHash('sha256').update(O).digest('hex').slice(0, 16)
  return { home, userDir, O, S: join(home, '.dsh/plastic-memory', digest), N: join(userDir, 'memories'), T: join(userDir, 'state') }
}

export const exists = (path: string) => access(path).then(() => true, () => false)

/** 一棵目录树里的每一项：文件是内容摘要，链接是目标；路径的分隔符在各个系统上都写成 /。要在用它的插件卸载之后取：会打开锁库。 */
export async function treeOf(dir: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {}
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name)
    tree[path.slice(dir.length + 1).split(sep).join('/')] = entry.isSymbolicLink() ? `→ ${await readlink(path)}`
      : entry.isDirectory() ? '目录' : createHash('sha256').update(await readFile(path)).digest('hex')
  }
  return tree
}

const readJson = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as unknown

/** 一个记忆根里的搬家标记。 */
export const markerAt = async (root: string) => await readJson(join(root, '.state/relocation.json')) as RelocationMarker

/** 搬完了：两个真实目录在新位置，老位置是两个链接，指针和标记都是新的一对。 */
export async function expectMovedIn({ userDir, O, S, N, T }: RelocationHome): Promise<void> {
  const pair = (memoryRoot: string, localStateDir: string) => ({ memoryRoot, localStateDir })
  expect((await lstat(N)).isDirectory()).toBe(true)
  expect((await lstat(T)).isDirectory()).toBe(true)
  expect(await readlink(O)).toBe(N)
  expect(await readlink(S)).toBe(T)
  expect(await readJson(join(userDir, 'pointer.json'))).toMatchObject(pair(N, T))
  expect(await markerAt(N)).toMatchObject({ version: 1, from: pair(O, S), to: pair(N, T), startedAt: expect.any(Number), stateMovedAt: expect.any(Number), completedAt: expect.any(Number) })
}

type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }
type Search = { hits: { id: string; content?: string }[] }

/** 另一场对话的 id 和它里面第一条消息的引用。 */
export const OTHER_SESSION = 'sess-other'
const OTHER_MESSAGE = `${OTHER_SESSION}#1`

/** 照真实接线装上插件、开一场对话。装不上时抛 apply 抛的错；registered 是装不上时也能查的登记；services 是额外的宿主服务。 */
export async function boot(raw: object = {}, { registered = [], services = {} }: { registered?: string[]; services?: Record<string, unknown> } = {}) {
  // 项目文件夹固定在临时家目录下：重启之后还是同一个项目，记忆才查得到
  const workDir = join(homedir(), 'work')
  await mkdir(workDir, { recursive: true })
  const logs: string[] = []
  const tools = new Map<string, ToolDef>()
  const commands: CommandDef[] = []
  let tick: (() => unknown) | undefined
  const base = mockCtx({
    commands: { register: def => { commands.push(def as CommandDef); return () => {} } },
    timer: {
      timeout: () => () => {},
      interval(fn, ms) {
        if (ms === CATCHUP_BACKGROUND_INTERVAL_MS) tick = fn
        return () => { if (tick === fn) tick = undefined }
      },
    },
    sessionQuery: {
      listSessions: async () => [OTHER_SESSION, 'sess-hot'].map(id => ({ header: { id, cwd: workDir }, live: true })),
      readSession: async (id: string) => ({ session: { id, cwd: workDir }, inheritedEventCount: 0, events: [{ type: 'turn/start', seq: 0, time: 1 }, messageFrom('user', 1, `${id} 的原话`, 1)] }),
    },
  })
  const log = (level: string) => (message: unknown) => { logs.push(`${level} ${String(message)}`) }
  const ctx = {
    ...base,
    get: (name: string) => (name in services ? services[name] : base.get(name)),
    logger: { info: log('info'), warn: log('warn'), error: log('error') },
    tools: { register: (def: ToolDef) => { registered.push(def.name); tools.set(def.name, def); return () => { tools.delete(def.name) } } },
  }
  await apply(ctx as never, new Config(raw as never))
  const session = hostSession('sess-hot', { cwd: workDir })
  session.append('system/message', { turn: 1, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
  base.listeners.get('session/created')!(session)
  const exec = fakeExec({ agent: { session, options: {} } } as never)
  const call = (name: string, args: object) => tools.get(name)!.execute(args, exec)
  /** 经 /memory 命令跑一条界面命令，返回它的结果。 */
  const command = async (cmd: MemoryCommand): Promise<unknown> => {
    const { text } = await commands[0]!.handler({ rawInput: encodeMemoryCommand(cmd).slice('/memory'.length), agent: { session } })
    return JSON.parse(text!)
  }
  return {
    logs, dispose: base.dispose, call, command,
    /** 走一个发送点：冻结一次快照，空库这时会生成索引页。 */
    freeze: async () => {
      const payload = { agent: { session }, messages: [], turn: 1, step: 2, signal: new AbortController().signal }
      await base.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [] }))
    },
    /** 五秒计时器跑一拍：例行同步和后台嵌入都跑完才返回。 */
    sync: async () => {
      const run = vi.spyOn(RootSync.prototype, 'run')
      try {
        const backfill = tick!()
        expect(run).toHaveBeenCalledTimes(1)
        await run.mock.results[0]!.value
        await backfill
      } finally {
        run.mockRestore()
      }
    },
    /** 记一条项目记忆，返回它的 id。 */
    remember: async (content: string) => {
      const saved = await call('memory_save', { action: 'create', scope: 'workspace', type: 'knowledge', name: content.slice(0, 8), summary: content, content, sourceMode: 'user-explicit' }) as { kind: string; record: { id: string } }
      expect(saved).toMatchObject({ kind: 'saved' })
      return saved.record.id
    },
    search: async (query: string) => (await call('memory_search', { query }) as Search).hits,
    /** 把另一场对话标成「不回看」。 */
    markNoReview: async () => {
      expect(await command({ cmd: 'mark-no-review', sessionIds: [OTHER_SESSION], isMarked: true })).toMatchObject({ ok: true })
    },
    /** 读另一场对话的原话。先搜一次过往对话，对话记录库收进它之后才读得到。 */
    readOther: async () => {
      await call('memory_search', { source: 'dialogue', query: '原话' })
      return call('memory_source', { messageRef: OTHER_MESSAGE })
    },
  }
}

export type Booted = Awaited<ReturnType<typeof boot>>

/** 装上插件跑 work，然后卸载。 */
export async function withPlugin<T>(raw: object, work: (t: Booted) => Promise<T>): Promise<T> {
  const t = await boot(raw)
  try {
    return await work(t)
  } finally {
    await t.dispose()
  }
}

/** 装上插件用过、但没记过东西的库：冻结过一次快照，例行同步跑过一拍。 */
export const useOnce = (raw: object = {}) => withPlugin(raw, async t => {
  await t.freeze()
  await t.sync()
})

/** 在给定的记忆根里记一条，返回它的 id。 */
export const rememberAt = (memoryRoot: string, content: string) => withPlugin({ memoryRoot }, async t => {
  const id = await t.remember(content)
  await t.freeze()
  await t.sync()
  return id
})

