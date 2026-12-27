import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vi } from 'vitest'
import { createSystemMessage, createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { apply, Config } from '../../src/index.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { DAY } from './clock.ts'
import { fakeExec } from './exec.ts'
import { hostSession } from './host-session.ts'
import { makeTmpRoot, mockCtx, sidecarAt } from './plugin-host.ts'
import { posixPath } from './posix-path.ts'
import { record } from './record.ts'
import { FAKE_SECRET } from './secrets.ts'
import { openUserTurn } from './session-log.ts'
import { writeTopicIndex } from './topic-fixture.ts'

/**
 * 注入文字、界面视图两份基准共用的一批记忆：全局和两个项目各几条，有给全文的、只带标题的、归了主题的、
 * 一个主题里超过成员行上限的，也有过期、待确认、最近删除、互相矛盾的。时刻、目录名、id 都固定，
 * 生成的 id 和临时路径由 mask 换成占位符，同一份代码每次跑出的文字相同。
 */

export const SCENE_NOW = Date.UTC(2026, 9, 1, 8)
const MINUTE = 60_000

/** 记忆根的路径会写进快照，用量按字数估算：临时目录补到同样长，用量就不随机器变。 */
const WORK_DIR_LENGTH = 180

async function fixedLengthDir(): Promise<string> {
  const base = await realpath(await mkdtemp(join(await makeTmpRoot(), 's-')))
  const padding = WORK_DIR_LENGTH - base.length - 1
  if (padding < 1) throw new Error(`临时目录太长（${base.length}），补不到 ${WORK_DIR_LENGTH}`)
  const dir = join(base, 'x'.repeat(padding))
  await mkdir(dir)
  return dir
}

/** 固定的一条记忆：确认时间缺省是一天前。 */
const memory = (id: string, name: string, partial: Partial<MemoryRecord> = {}): MemoryRecord => record({
  id, name, summary: `${name}的摘要`, content: `${name}的正文。`,
  createdAt: SCENE_NOW - 10 * DAY, updatedAt: SCENE_NOW - DAY, lastConfirmedAt: SCENE_NOW - DAY, ...partial,
})

const RELEASE_STEPS = ['改版本号', '写更新说明', '打包核对', '发布到仓库', '验证安装', '通知用户', '归档产物']

const GLOBAL_MEMORIES: readonly MemoryRecord[] = [
  memory('mem_g_reply', '回答先给结论', { type: 'preference', content: '用户要求回答先给结论，再讲理由。原因：赶时间时只看第一句。', confidence: 0.95 }),
  memory('mem_g_user', '用户背景', { type: 'profile', content: '用户在上海做平面设计，业余时间自学日语。', source: { sessionId: 'sess-old', eventRange: [2, 5], sourceMode: 'agent-inferred' } }),
  ...RELEASE_STEPS.map((step, i) => memory(`mem_g_rel${i + 1}`, `发版：${step}`, { tags: ['发版'], confidence: 0.9 - i / 100 })),
  memory('mem_g_link', '看板入口', { type: 'reference', recall: 'passive', tags: ['看板', '入口'] }),
  memory('mem_g_stale', '报销截止日', { content: '公司报销每月 25 日截止。', lastConfirmedAt: SCENE_NOW - 200 * DAY, updatedAt: SCENE_NOW - 200 * DAY, createdAt: SCENE_NOW - 200 * DAY }),
  memory('mem_g_key', '测试接口的密钥', { content: `测试接口用 ${FAKE_SECRET.sk} 访问。` }),
]

/** 项目 alpha 的记忆。 */
const alphaMemories = (workspacePath: string): MemoryRecord[] => {
  const own = (id: string, name: string, partial: Partial<MemoryRecord> = {}) => memory(id, name, { scope: 'workspace', workspacePath, ...partial })
  return [
    own('mem_a_test', '测试不连数据库', {
      type: 'preference', content: '测试里不连真实数据库，用内存表。',
      changeTrail: [{ at: SCENE_NOW - 2 * DAY, kind: 'state-change', previous: '测试连本机数据库', reason: '跑得太慢' }],
    }),
    own('mem_a_port', '开发端口', { type: 'project', content: '开发服务用 3000 端口。', summary: '开发端口 3000', tags: ['端口'] }),
    own('mem_a_port2', '开发端口（旧）', { type: 'project', content: '开发服务用 8080 端口。', summary: '开发端口 8080', confidence: 0.6 }),
    own('mem_a_db', '数据库选型', { type: 'decision', content: '定了用 SQLite，不用 Postgres。原因：单机部署。', related: ['mem_a_test'] }),
    own('mem_a_freeze', '合并冻结', { type: 'project', content: '合并冻结到 9 月 20 日。', validTo: SCENE_NOW - 11 * DAY }),
    own('mem_a_child', '构建脚本的位置', {
      content: '构建脚本在 scripts 目录。', source: { sessionId: 'sess-child', eventRange: [1, 4], sourceMode: 'environment-observed' },
      delegation: { sessionId: 'sess-child', depth: 1, parentSessionId: 'sess-old', rootSessionId: 'sess-old' },
    }),
    own('mem_a_commit', '提交信息用英文', { type: 'preference', content: '提交信息一律用英文写。', globalCandidate: true }),
    own('mem_a_gone', '临时分支名', { status: 'deleted', deletedAt: SCENE_NOW - 3 * DAY }),
  ]
}

const betaMemories = (workspacePath: string): MemoryRecord[] => [
  memory('mem_b_lang', '文案用繁体', { type: 'preference', scope: 'workspace', workspacePath, content: '这个项目的界面文案用繁体中文。' }),
  memory('mem_b_api', '接口地址', { type: 'reference', scope: 'workspace', workspacePath }),
]

async function writeMemories(dir: string, records: readonly MemoryRecord[]): Promise<void> {
  await mkdir(join(dir, ARCHIVE_DIR), { recursive: true })
  for (const r of records) {
    await writeFile(join(dir, ...(r.status === 'deleted' ? [ARCHIVE_DIR] : []), `${r.id}.md`), encodeRecord(r, {}), 'utf8')
  }
}

type ToolDef = { name: string; execute(args: unknown, exec: unknown): Promise<unknown> }
type CommandDef = { handler(inv: { rawInput: string; agent: unknown }): Promise<{ text?: string }> }

/** 固定时钟和随机数。用例结束时调 vi.useRealTimers()、vi.restoreAllMocks() 还原。 */
export function fixClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(SCENE_NOW)
  let n = 0
  vi.spyOn(Math, 'random').mockImplementation(() => ((++n * 0.6180339887498949) % 1))
}

/**
 * 写好这批记忆，再加载插件。会话都开在项目 alpha 的子目录里，alpha 和 beta 是宿主登记的工作区。
 * services 里的 timer、agents、sessionQuery 同 mockCtx 的同名项。
 */
export async function bootScene(raw: object = {}, services: Pick<NonNullable<Parameters<typeof mockCtx>[0]>, 'timer' | 'agents' | 'sessionQuery'> = {}) {
  const work = await fixedLengthDir()
  const memoryRoot = join(work, 'memories')
  const alpha = join(work, 'projects', 'alpha')
  const beta = join(work, 'projects', 'beta')
  const cwd = join(alpha, 'packages', 'web')
  for (const dir of [cwd, beta]) await mkdir(dir, { recursive: true })

  const dirOf = (project: string) => join(memoryRoot, workspaceDirName(project))
  await writeMemories(join(memoryRoot, GLOBAL_DIR), GLOBAL_MEMORIES)
  await writeMemories(dirOf(alpha), alphaMemories(alpha))
  await writeMemories(dirOf(beta), betaMemories(beta))
  for (const project of [alpha, beta]) await writeFile(join(dirOf(project), WORKSPACE_MARKER), `${project}\n`)
  await writeTopicIndex(join(memoryRoot, GLOBAL_DIR), [{ name: '发版流程', about: '发一个版本要做的事', members: RELEASE_STEPS.map((_s, i) => `mem_g_rel${i + 1}`) }], ['mem_g_link', 'mem_g_stale', 'mem_g_key'])
  await writeTopicIndex(dirOf(alpha), [{ name: '本地开发', about: '在本机跑起来', members: ['mem_a_port', 'mem_a_port2'] }], ['mem_a_db'])
  await new PendingDecisionsStore(sidecarAt(memoryRoot).pending).upsert(
    { memoryIds: ['mem_a_port', 'mem_a_port2'], summary: '开发端口写了两个', workspaces: [alpha, alpha], fingerprint: 'fp-port' }, SCENE_NOW - DAY)

  /** 问过宿主的路径，按先后：用例据此确认某条路真的解析过这个目录。 */
  const resolved: string[] = []
  const workspaceRegistry = {
    resolveByPath: async (path: string) => {
      resolved.push(path)
      return [alpha, beta].includes(path) ? { path } : undefined
    },
  }
  const tools = new Map<string, ToolDef>()
  const commands: CommandDef[] = []
  const base = mockCtx({ ...services, commands: { register: (def) => { commands.push(def as CommandDef); return () => {} } } })
  const ctx = {
    ...base,
    get: (name: string) => (name === 'workspaceRegistry' ? workspaceRegistry : base.get(name)),
    tools: { register: (def: ToolDef) => { tools.set(def.name, def); return () => { tools.delete(def.name) } } },
    logger: { info() {}, warn() {}, error() {} },
  }
  await apply(ctx as never, new Config({ memoryRoot, ...raw } as never))

  /** 开在 alpha 子目录里的一个会话：用户说过一句话。 */
  const openSession = (id: string) => openUserTurn(hostSession(id, { cwd }))
  const agentOf = (session: Session) => ({ session, options: {} })
  /** 宿主走一步：返回插件放进这一步的消息，按宿主的顺序写进会话。 */
  const step = async (session: Session, turn: number): Promise<UserMessage[]> => {
    const said = createUserMessage({ content: [{ type: 'text', text: '继续' }], source: { kind: 'user' } })
    const payload = { agent: agentOf(session), messages: [said], turn, step: 1, signal: new AbortController().signal }
    const decision = await ctx.listeners.get('agent/pre-step')!(payload, async () => ({ kind: 'enter', messages: [said] })) as { messages: UserMessage[] }
    if (turn === 1) session.append('system/message', { turn, step: 1, message: createSystemMessage('系统提示词') }, { surfaceOp: 'append' })
    for (const m of decision.messages) session.append('user/message', m, { surfaceOp: 'append' })
    return decision.messages.filter(m => m !== said)
  }
  const call = (session: Session, name: string, args: object) => tools.get(name)!.execute(args, fakeExec({ agent: agentOf(session) } as never))
  const command = async (session: Session, line: string) =>
    JSON.parse((await commands[0]!.handler({ rawInput: line.slice('/memory'.length), agent: agentOf(session) })).text!) as { ok: boolean }

  // 生成的 id 按出现的先后编号；手写的 id 都比生成的短，不受影响
  const names = new Map<string, string>()
  const mask = (text: string): string => posixPath(text.replaceAll(work, '<work>')
    .replaceAll(workspaceDirName(alpha), 'alpha-<hash>').replaceAll(workspaceDirName(beta), 'beta-<hash>'))
    .replace(/\b(mem|pd|snap|op|proc)_[0-9a-z]{14,}\b/g, (id, prefix: string) => {
      if (!names.has(id)) names.set(id, `${prefix}_<${names.size + 1}>`)
      return names.get(id)!
    })
  const later = (ms = MINUTE) => { vi.setSystemTime(Date.now() + ms) }

  return { memoryRoot, alpha, beta, cwd, resolved, listeners: ctx.listeners, openSession, step, call, command, mask, later }
}
