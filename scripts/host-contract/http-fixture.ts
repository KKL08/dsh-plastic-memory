import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { stringify } from 'yaml'
import { UNSORTED_TITLE } from '../../src/topic-index.ts'

/** 每趟宿主的合成输入；URL 保持官方路由，使真实的模型列表加载路径仍会执行。 */
export interface HttpFixtureConfig {
  provider: string
  model: string
  baseUrl: string
  modelsUrl: string
  messagesUrl: string
  credential: string
  sentinel: string
}

type FixtureReply = string | { tool: string; input?: object; callId?: string }

/** 从实际请求取声明和提示词，按步骤回工具调用。 */
export interface DreamRequest {
  tools?: { name: string }[]
  system: unknown
  messages: unknown[]
}

/** 成功流验证体检落盘；两种 550 正文分别验证状态码分类和认证类型的优先级；suggestion 核对出处后回固定的处理建议；compaction、overflow、pressure 用于压缩后补发快照，overflow 和 pressure 只影响一次对话请求，摘要和后续请求照常回文本。
 * 带数据的几种先核对请求里有预期的记忆或正文，缺了就抛错：abort 在请求到达后让调用方取消，full 回一条固定发现，organize 回固定的整理操作，instructions 回一句确认。 */
export type HttpFixtureMode = 'success' | 'auth' | 'server' | 'auth-type' | 'suggestion' | 'compaction' | 'overflow' | 'pressure'
  | { kind: 'dream'; reply(request: DreamRequest): FixtureReply | Response }
  | { kind: 'fork'; reply: (text: string, health: boolean) => Promise<FixtureReply> }
  | { kind: 'abort'; ids: string[]; cancel: () => void }
  | { kind: 'full' | 'organize'; ids: string[] }
  | { kind: 'instructions'; text: string }

/** HTTP 实收值；provider 是 URL 对应的官方路由，GET 没有模型字段。 */
export interface HttpRequestRecord {
  url: string
  method: string
  credential: string | null
  authorization: string | null
  provider: string | null
  model: string | null
  matched: boolean
  /** 没回响应的为 null：未匹配、请求内容不对或被取消。 */
  status: number | null
  /** 只在 abort 模式下有：触发取消后，这次请求的信号有没有跟着取消。 */
  aborted?: boolean
}

type ToolResult = { type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean }
type InputBlock = ToolResult | { type: 'text'; text: string }

/** 只允许返回预设响应的 fetch；未匹配请求也留证，再直接抛错。 */
export interface HttpFixture {
  config: HttpFixtureConfig
  mode: HttpFixtureMode
  requests: HttpRequestRecord[]
  /** suggestion 模式下记忆 A、B 的出处里各自必须原样出现的那句用户原话，由验证插件在发起建议前设好。 */
  expectedSources: readonly [string, string] | undefined
  /** suggestion 模式下每个对话请求缺了哪几段出处（如「记忆 A 的出处」）；空数组表示两段都带着。 */
  sourceChecks: string[][]
  /** 压缩前后各次请求的用户消息正文和工具结果，按请求核对快照和派发后的输出。 */
  compactionInputs: Array<{ text: string; results: ToolResult[] }>
  fetch: typeof fetch
}

/** suggestion 模式回的处理建议：融合成一条，写清两边各自适用的目录。验证插件拿它核对解析和落盘。 */
export const FIXED_SUGGESTION = {
  action: 'merge',
  content: 'web/ 目录下的前端单元测试用 vitest；scripts/ 目录里的老脚本测试用 jest',
  summary: '单元测试框架按目录区分',
  reason: '出处里用户说明了两边各自适用的目录，两条都成立',
} as const

/** 生成测试输入，不读取环境或凭据文件；模型取宿主官方适配器的内置目录项。 */
export function createHttpFixtureConfig(): HttpFixtureConfig {
  const baseUrl = 'https://api.deepseek.com/anthropic'
  return {
    provider: 'deepseek-official', model: 'deepseek-flash', baseUrl,
    modelsUrl: 'https://api.deepseek.com/models', messagesUrl: `${baseUrl}/v1/messages`,
    credential: `host-contract-synthetic-${randomUUID()}`, sentinel: `http-response-sentinel-${randomUUID()}`,
  }
}

/** 不保存原 fetch，因此未匹配的 URL 或方法没有放行外网的路径。 */
export function createHttpFixture(config: HttpFixtureConfig): HttpFixture {
  const fixture: HttpFixture = {
    config, mode: 'auth', requests: [], expectedSources: undefined, sourceChecks: [], compactionInputs: [],
    fetch: async (input, init) => {
      const request = new Request(input, init)
      const { url, method } = request
      const isModels = url === config.modelsUrl && method === 'GET'
      const isMessages = url === config.messagesUrl && method === 'POST'
      const matched = isModels || isMessages
      const { mode } = fixture
      const status = !matched ? null : isModels || mode === 'auth' ? 401
        : mode === 'server' || mode === 'auth-type' ? 550 : mode === 'overflow' ? 400 : 200
      const body = await request.text()
      const model = isMessages && body !== '' ? (JSON.parse(body) as { model?: string }).model ?? null : null
      const record: HttpRequestRecord = {
        url, method, credential: request.headers.get('x-api-key'), authorization: request.headers.get('authorization'),
        provider: matched ? config.provider : null, model, matched, status: isMessages && typeof mode === 'object' ? null : status,
      }
      fixture.requests.push(record)
      if (status === null) throw new Error(`未匹配的 HTTP 请求：${method} ${url}`)
      if (isMessages && typeof mode === 'object') {
        if (mode.kind === 'dream') {
          const reply = mode.reply(JSON.parse(body))
          const response = reply instanceof Response ? reply : replyStream(reply, config.model)
          record.status = response.status
          return response
        }
        const blocks = userBlocks(body)
        const text = userText(blocks)
        if (mode.kind === 'fork') {
          const reply = await mode.reply(text, blocks.some(b => b.type === 'tool_result' && b.tool_use_id === 'call_health'))
          record.status = 200
          return replyStream(reply, config.model)
        }
        if (mode.kind === 'instructions') {
          if (!text.includes(mode.text)) throw new Error('会话请求缺少完整指令正文')
          record.status = 200
          return replyStream('ok', config.model)
        }
        if (mode.kind === 'organize') {
          const groups = JSON.parse(text.split('## 这一批的成员\n')[1]) as Array<{ topic: string; members: Array<{ id: string }> }>
          const members = groups.find(g => g.topic === UNSORTED_TITLE)?.members ?? []
          if (!mode.ids.every(id => members.some(m => m.id === id))) throw new Error('整理请求缺少待归组的记忆')
          record.status = 200
          return replyStream(JSON.stringify({ operations: fixedAssignments(mode.ids) }), config.model)
        }
        const ids = [...text.matchAll(/^- id=(\S+) type=/gm)].map(m => m[1])
        if (!mode.ids.every(id => ids.includes(id))) throw new Error('体检请求缺少待查的记忆')
        if (mode.kind === 'abort') {
          // 让调用方在请求到达后取消。取消信号应同步传到 fetch，断链时直接报错，避免一直等不到响应。
          mode.cancel()
          record.aborted = request.signal.aborted
          request.signal.throwIfAborted()
          throw new Error('取消信号未传到体检请求')
        }
        record.status = 200
        return replyStream(JSON.stringify({ findings: [fixedFinding(mode.ids[0])] }), config.model)
      }
      if (isMessages && mode === 'success') return semanticResponse(body, model!)
      if (isMessages && mode === 'suggestion') return suggestionResponse(body, config.model, fixture)
      if (isMessages && (mode === 'compaction' || mode === 'overflow' || mode === 'pressure')) {
        const blocks = userBlocks(body)
        fixture.compactionInputs.push({ text: userText(blocks), results: blocks.filter(b => b.type === 'tool_result') })
        fixture.mode = 'compaction'
        if (mode === 'overflow') {
          return Response.json({ error: { type: 'invalid_request_error', message: 'context_length_exceeded' } }, { status })
        }
        if (mode === 'pressure') return replyStream({ tool: 'memory_health' }, config.model, 65_536)
        return replyStream('已整理项目约定。', config.model)
      }
      const type = isModels || mode !== 'server' ? 'authentication_error' : 'api_error'
      return Response.json({ error: { type, message: config.sentinel } }, { status })
    },
  }
  return fixture
}

function userBlocks(body: string): InputBlock[] {
  const { messages } = JSON.parse(body) as { messages: Array<{ role: string; content: InputBlock[] }> }
  return messages.filter(m => m.role === 'user').flatMap(m => m.content)
}

function userText(blocks: InputBlock[]): string {
  return blocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
}

/** 返回完整文本流；发现引用请求里的真实记忆，确保解析器和持久化都能接受。 */
function semanticResponse(body: string, model: string): Response {
  const id = /^- id=(\S+) type=/m.exec(userText(userBlocks(body)))?.[1]
  if (id === undefined) throw new Error('成功响应需要语义扫描请求中的记忆 ID')
  return replyStream(JSON.stringify({ findings: [fixedFinding(id)] }), model)
}

/** 发现只引用请求里核对过的记忆，供验证插件逐项比对。 */
export function fixedFinding(id: string) {
  return {
    type: 'unclear', memoryIds: [id], summary: '这条约定的适用范围尚不明确', suggestedAction: '补充适用范围和执行条件',
  }
}

/** 按保存顺序把发版和写锁各两条归到新主题，另两条留在未整理。 */
export function fixedAssignments(ids: string[]) {
  return [
    { op: 'assign', from: UNSORTED_TITLE, to: '发版流程', about: '发版检查和打标签', memoryIds: ids.slice(0, 2) },
    { op: 'assign', from: UNSORTED_TITLE, to: '写锁', about: '写锁的范围和超时', memoryIds: ids.slice(4) },
  ]
}

/**
 * 先核对请求里带着两段出处：「记忆 A 的出处」「记忆 B 的出处」两节各自含有预期的那句用户原话（按 JSON 字符串原样比），
 * 核对结果记进 sourceChecks；缺了就不回建议，免得固定回复掩盖出处丢失。
 */
function suggestionResponse(body: string, model: string, fixture: HttpFixture): Response {
  const expected = fixture.expectedSources
  if (expected === undefined) throw new Error('suggestion 模式需要先设好预期的出处')
  const sections = userText(userBlocks(body)).split(/\n\n(?=## )/)
  const missing = (['A', 'B'] as const).map(label => `记忆 ${label} 的出处`)
    .filter((heading, i) => !sections.some(s => s.startsWith(`## ${heading}\n`) && s.includes(JSON.stringify(expected[i]))))
  fixture.sourceChecks.push(missing)
  if (missing.length > 0) throw new Error(`建议请求缺出处：${missing.join('、')}`)
  return replyStream(JSON.stringify(FIXED_SUGGESTION), model)
}

/** 只有自动压缩场景上报达到阈值的输入用量，普通请求合计 30。 */
function replyStream(reply: FixtureReply, model: string, inputTokens = 10): Response {
  const isTool = typeof reply !== 'string'
  const block = isTool ? { type: 'tool_use', id: reply.callId ?? (reply.tool === 'memory_health' ? 'call_health' : 'call_save'), name: reply.tool, input: {} } : { type: 'text', text: '' }
  const delta = isTool ? { type: 'input_json_delta', partial_json: JSON.stringify(reply.input ?? {}) } : { type: 'text_delta', text: reply }
  const events = [
    { type: 'message_start', message: { id: 'msg_checkup', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: block },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: isTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } },
    { type: 'message_stop' },
  ]
  return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
    status: 200, headers: { 'content-type': 'text/event-stream' },
  })
}

// NODE_OPTIONS 只在测试那趟设置；验证插件导入同一个模块，读取同一份请求记录。
const fixturePath = process.env.HOST_CONTRACT_HTTP_FIXTURE
/** 仅预加载进程持有实例；常规测试和其他宿主启动不安装拦截。 */
export const httpFixture = fixturePath === undefined ? undefined : createHttpFixture(JSON.parse(readFileSync(fixturePath, 'utf8')) as HttpFixtureConfig)
if (httpFixture !== undefined) globalThis.fetch = httpFixture.fetch

/** 路径最近一个已存在的父目录的 realpath。 */
function realParentOf(path: string): string {
  for (let dir = dirname(resolve(path)); ; dir = dirname(dir)) {
    try {
      return realpathSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}

const isInside = (path: string, dir: string) => path === dir || path.startsWith(dir + sep)

/**
 * 命令行写入目标的自检：最近已存在的父目录 realpath 在系统临时目录之内，叶子不是符号链接。
 * 返回每个不合格目标的说明。夹具会整份覆写凭据文件，参数错指真实目录时一个文件都不能写。
 */
function unsafeTargets(paths: string[]): string[] {
  const temp = realpathSync(tmpdir())
  return paths.flatMap(path => {
    if (!isInside(realParentOf(path), temp)) return [`${path}：不在系统临时目录 ${temp} 之内`]
    let isLink = false
    try {
      isLink = lstatSync(path).isSymbolicLink()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    return isLink ? [`${path}：是符号链接`] : []
  })
}

if (import.meta.main) {
  const [home, schemaVersion, statePath, patchPath, configPath] = process.argv.slice(2)
  const credentialsPath = join(home, '.credentials.yaml')
  const problems = unsafeTargets([configPath, statePath, credentialsPath, patchPath])
  if (problems.length > 0) {
    process.stderr.write(`HTTP 夹具拒绝写入，一个文件都没写：\n${problems.join('\n')}\n`)
    process.exit(1)
  }
  const config = createHttpFixtureConfig()
  writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 })
  writeFileSync(statePath, JSON.stringify({ kind: 'official' }))
  writeFileSync(credentialsPath, stringify({ version: Number(schemaVersion), refs: { HOST_CONTRACT_HTTP_KEY: config.credential }, records: {} }), { mode: 0o600 })
  chmodSync(credentialsPath, 0o600)
  writeFileSync(patchPath, stringify([
    { id: 'llm-deepseek', config: { apiKeyEnv: 'HOST_CONTRACT_HTTP_KEY', baseURL: config.baseUrl } },
    // 窗口为 1,048,576，工具调用上报 65,536 个输入 token，刚好触发自动压缩。
    { id: 'compaction-basic', config: { thresholdRatio: 0.0625, retainRatio: 0.02 } },
    { id: 'agent-default-model', config: { provider: config.provider, model: config.model } },
  ]))
}
