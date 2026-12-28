import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { DRILL_FILL_SYSTEM_PROMPT, DRILL_REQUEST_SYSTEM_PROMPT } from '../../src/governance/drill-down.ts'
import { TIER_SYSTEM_PROMPT } from '../../src/governance/dreams-tiers.ts'
import { SOURCE_CHECK_SYSTEM_PROMPT } from '../../src/tools/finding-sources.ts'
import { encodeMemoryCommand } from '../../src/gui/contract.ts'
import { DIALOGUE_NO_HIT } from '../../src/search/dialogue-format.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { localStateDir } from '../../src/hosts/dsh/data-dir.ts'
import { registerPluginCleanup } from '../helpers/plugin-host.ts'
import { dialogueTimer, setup } from '../helpers/plugin-setup.ts'
import { messageFrom } from '../helpers/session-log.ts'
import { equalEmbeddings } from '../helpers/vector.ts'

registerPluginCleanup()

async function withClock(run: () => Promise<void>) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: 1_700_000_000_000 })
  try {
    await run()
  } finally {
    vi.useRealTimers()
  }
}

const privateText = '周末去海边看日出'
const publicText = '下周去山里拍星空'
const mark = encodeMemoryCommand({ cmd: 'mark-no-review', sessionIds: ['sess-a'], isMarked: true })

function sessionQuery(cwd: () => string) {
  const time = Date.now()
  return {
    listSessions: async () => ['sess-a', 'sess-hot'].map(id => ({ header: { id, cwd: cwd() }, live: true })),
    readSession: async (id: string) => ({
      session: { id, cwd: cwd() }, inheritedEventCount: 0,
      events: [{ type: 'turn/start', seq: 0, time }, messageFrom('user', 1, id === 'sess-a' ? privateText : publicText, time)],
    }),
  }
}

// 另一连接占着写锁，标记能落盘，清理原文却会失败。这样能单独验证各条读取路径都查了不回看名单。
async function markKeepingText(t: Awaited<ReturnType<typeof setup>>) {
  const db = new DatabaseSync(join(localStateDir(t.memoryRoot), DIALOGUE_RECORDS_FILE))
  try {
    db.exec('BEGIN IMMEDIATE')
    const marked = await finish(t.command(mark))
    expect(marked.body).toMatchObject({ ok: true, noReview: { changed: ['sess-a'], failed: [] } })
    expect(db.prepare('SELECT text FROM segments WHERE session_id = ?').get('sess-a')).toEqual({ text: privateText })
  } finally {
    db.close()
  }
}

async function search(t: Awaited<ReturnType<typeof setup>>) {
  return t.tool('memory_search').execute({ source: 'dialogue', query: '海边' }, t.exec) as Promise<{ dialogueText: string }>
}

it('同项目另一会话能搜到并读出原话，标成不回看后即使库里还有原文也搜不到、读不了', () => withClock(async () => {
  const t = await setup({}, { sessionQuery: sessionQuery(() => t.session.header.cwd!) })
  const { dialogueText } = await search(t)
  expect(dialogueText).toContain(privateText)
  const messageRef = dialogueText.match(/〔引用 ([^〕]+)〕/)?.[1]
  expect(messageRef).toBe('sess-a#1')
  const read = () => t.tool('memory_source').execute({ messageRef }, t.exec)
  expect(await read()).toMatchObject({ kind: 'ok', lines: [expect.stringContaining(privateText)] })
  await markKeepingText(t)
  const after = await search(t)
  expect(after.dialogueText).toContain(DIALOGUE_NO_HIT)
  expect(after.dialogueText).not.toContain(messageRef)
  expect(await read()).toEqual({ kind: 'forbidden', messageRef })
  expect(await finish(t.save({ name: '出游计划', type: 'knowledge', content: privateText, messageRef }))).toMatchObject({ kind: 'rejected', code: 'message-ref-invalid' })
}))

it('保存时引用另一会话的原话，核得过就记成出处', () => withClock(async () => {
  const t = await setup({}, { sessionQuery: sessionQuery(() => t.session.header.cwd!) })
  await search(t)
  expect(await finish(t.save({ name: '出游计划', type: 'knowledge', content: privateText, messageRef: 'sess-a#1' })))
    .toMatchObject({ kind: 'saved', record: { sourceTrail: [{}, { sessionId: 'sess-a', eventRange: [0, 1], kind: 'quote' }] } })
}))

it('标成不回看后，向量规模和远程嵌入请求都只包含其余会话的原话', () => withClock(async () => {
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(equalEmbeddings)
  try {
    const { timer, step } = dialogueTimer()
    const semantic = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
    const t = await setup({ search: { semantic } }, { timer, sessionQuery: sessionQuery(() => t.session.header.cwd!) })
    await search(t)
    const state = async () => (await t.command('/memory semantic-state')).body
    expect(await state()).toMatchObject({ semanticState: { segments: { total: 2 } } })
    await markKeepingText(t)
    expect(await state()).toMatchObject({ semanticState: { segments: { total: 1 } } })
    await step()
    const inputs = fetcher.mock.calls.flatMap(([, init]) => JSON.parse(String(init!.body)).input)
    expect(inputs).toEqual([publicText])
  } finally {
    fetcher.mockRestore()
  }
}))

const dreamServices = {
  agents: { list: () => [] },
  agentDefaultModel: { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-v4-pro' }) },
  workspaceRegistry: { archivedSessionIds: [], resolveByPath: async () => undefined },
}

// 命令会反复改写同一份视图文件，两次替换之间有最小间隔；假时钟下要手动推进到命令完成。
async function finish<T>(task: Promise<T>) {
  let done = false
  const result = task.finally(() => { done = true })
  while (!done) await vi.advanceTimersByTimeAsync(5)
  return result
}

it('项目会话清单显示不回看标记，梦境只把未标记会话的原话交给模型', () => withClock(async () => {
  // 改开关会唤起自动检查。让当前会话保持运行，只由手动命令触发梦境。
  const query = { listSessions: async () => [] }
  const t = await setup({}, {
    ...dreamServices, timer: dialogueTimer().timer, sessionQuery: query,
  })
  t.listeners.get('agent/status')!({ agent: { session: t.session }, status: 'running' })
  for (const _ of ['sess-a', 'sess-hot']) {
    t.llmScript.push([{ type: 'text-delta', index: 0, text: '{"items":[]}' }, { type: 'finish', reason: { kind: 'stop' } }])
  }
  const scope = { kind: 'workspace' as const, workspacePath: t.session.header.cwd! }
  for (const cmd of ['set-dreams', 'set-session-review'] as const) {
    expect((await finish(t.command(encodeMemoryCommand({ cmd, scope, enabled: true })))).body.ok).toBe(true)
  }
  expect((await finish(t.command(mark))).body.ok).toBe(true)
  // 回看只收开启之后的消息，所以打开开关后才生成两份日志；时间戳在这一刻定下，之后不变。
  Object.assign(query, sessionQuery(() => t.session.header.cwd!))
  expect((await t.command(encodeMemoryCommand({ cmd: 'list-review-sessions', scope }))).body).toMatchObject({
    reviewSessions: { state: 'ok', sessions: [{ sessionId: 'sess-a', isMarked: true }, { sessionId: 'sess-hot', isMarked: false }] },
  })
  const run = await finish(t.command(encodeMemoryCommand({ cmd: 'run-dreams', scope, force: true })))
  expect(run.body).toMatchObject({ ok: true, dreams: { kind: 'completed' } })
  const sent = JSON.stringify(t.llmRequests)
  expect(sent).toContain(publicText)
  expect(sent).not.toContain(privateText)
}))

it.each([
  ['可回看', false],
  ['不回看', true],
] as const)('体检复判与梦境下钻、处理矛盾都遵守出处会话的%s设置', (_, marked) => withClock(async () => {
  const requests: Array<{ system: string; messages: unknown[] }> = []
  // 体检报出矛盾，下钻指定同一条记忆。体检复判、下钻、处理矛盾三个步骤各自读取出处，记忆正文中没有完整原话。
  function reply(system: string) {
    switch (system) {
      case DRILL_REQUEST_SYSTEM_PROMPT: return { requests: [{ id: 'mem_a', gap: 'missing-reason', anchor: 1, purpose: 'fill-gap' }] }
      case DRILL_FILL_SYSTEM_PROMPT: return { result: 'none' }
      case SOURCE_CHECK_SYSTEM_PROMPT: return { verdict: 'conflict', summary: '出游计划矛盾', suggestedAction: '裁决' }
      case TIER_SYSTEM_PROMPT: return { uncertain: true }
      default: return { operations: [], merges: [], findings: [{ type: 'conflict', memoryIds: ['mem_a', 'mem_b'], summary: '出游计划矛盾', suggestedAction: '裁决' }] }
    }
  }
  const llm = {
    async *stream(req: typeof requests[number]) {
      requests.push(req)
      yield { type: 'text-delta', index: 0, text: JSON.stringify(reply(req.system)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const query = sessionQuery(() => t.session.header.cwd!)
  const t = await setup({ brewingDreams: { tier: 'trust' } }, {
    ...dreamServices, timer: dialogueTimer().timer, llm,
    sessionQuery: { ...query, readEvent: ({ sessionId }: { sessionId: string }) => query.readSession(sessionId) },
  })
  for (const [id, sessionId, content] of [['mem_a', 'sess-a', '周末去海边'], ['mem_b', 'sess-hot', '周末去山里']] as const) {
    await t.putGlobal({ id, name: id, content, source: { sessionId, eventRange: [0, 1], sourceMode: 'user-explicit' } })
  }
  if (marked) expect((await finish(t.command(mark))).body.ok).toBe(true)
  const run = await finish(t.command(encodeMemoryCommand({ cmd: 'run-dreams', scope: { kind: 'global' }, force: true })))
  expect(run.body).toMatchObject({ ok: true, dreams: { kind: 'completed' } })
  const sent = (system: string) => JSON.stringify(requests.filter(r => r.system === system).map(r => r.messages))
  expect(sent(SOURCE_CHECK_SYSTEM_PROMPT).includes(privateText)).toBe(!marked)
  expect(sent(DRILL_FILL_SYSTEM_PROMPT).includes(privateText)).toBe(!marked)
  expect(sent(TIER_SYSTEM_PROMPT).includes(privateText)).toBe(!marked)
  if (marked) expect(JSON.stringify(requests)).not.toContain(privateText)
}))
