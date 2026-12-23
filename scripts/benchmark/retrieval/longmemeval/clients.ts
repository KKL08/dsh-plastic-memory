/**
 * 接口客户端：DeepSeek 写查询和答题，OpenAI 判分和取向量。key 只从环境变量读；出错只报状态码和错误类型。
 */
import { z } from 'zod'

/** 请求最终失败：网络出错、非 2xx，或回复没有正常结束。 */
export class RequestError extends Error {}

/** 429、5xx 和网络错误最多重试几次。 */
const MAX_RETRIES = 6
const RETRY_BASE_MS = 2000
const RETRY_MAX_MS = 60_000

export interface HttpOptions {
  fetch?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

/** 发一个 JSON POST，返回解析后的回包。429、5xx、网络错误退避重试，有 Retry-After 时按它等。 */
export async function postJson(url: string, key: string, body: unknown, options: HttpOptions = {}): Promise<unknown> {
  const doFetch = options.fetch ?? fetch
  const sleep = options.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt++) {
    let reason: string
    let waitMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt)
    try {
      const response = await doFetch(url, { method: 'POST', body: JSON.stringify(body), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' } })
      // 2xx 的回包已经计费，读不出来也不再重发
      if (response.ok) return await response.json().catch(() => { throw new RequestError(`HTTP ${response.status} 回包不是 JSON`) })
      const parsed = z.object({ error: z.object({ type: z.string().optional(), code: z.string().nullish() }) }).safeParse(await response.json().catch(() => undefined))
      const type = parsed.success ? parsed.data.error.type ?? parsed.data.error.code : undefined
      reason = type ? `HTTP ${response.status} ${type}` : `HTTP ${response.status}`
      if (response.status !== 429 && response.status < 500) throw new RequestError(reason)
      const after = Number(response.headers.get('retry-after'))
      if (Number.isFinite(after) && after > 0) waitMs = Math.min(RETRY_MAX_MS, after * 1000)
    } catch (error) {
      if (error instanceof RequestError) throw error
      reason = `网络错误：${(error as Error).name}`
    }
    if (attempt >= MAX_RETRIES) throw new RequestError(reason)
    await sleep(waitMs)
  }
}

export function requireKey(name: 'DEEPSEEK_API_KEY' | 'OPENAI_API_KEY'): string {
  const key = process.env[name]
  if (key === undefined || key === '') throw new Error(`缺环境变量 ${name}`)
  return key
}

/** 给模型的工具：名称、说明和参数的 JSON Schema。 */
export interface ChatTool { name: string; description: string; parameters: unknown }
export interface ChatRequest {
  messages: Array<{ role: 'system' | 'user'; content: string }>
  tools?: ChatTool[]
}
export interface ToolCall { id: string; name: string; arguments: string }
export interface ChatReply {
  content: string
  toolCalls: ToolCall[]
  usage: { inputTokens: number; outputTokens: number }
}

/** 写查询和答题的模型：DeepSeek 官方接口，开思考，推理档 high。 */
export const ANSWER_MODEL = { url: 'https://api.deepseek.com/chat/completions', name: 'deepseek-flash', reasoning: 'high' } as const

const ChatResponse = z.object({
  choices: z.array(z.object({ finish_reason: z.string().nullish(), message: z.object({
    content: z.string().nullish(),
    tool_calls: z.array(z.object({ id: z.string().optional(), function: z.object({ name: z.string(), arguments: z.string() }) })).optional(),
  }) })).min(1),
  usage: z.object({ prompt_tokens: z.number(), completion_tokens: z.number() }),
})

export async function deepseekChat(key: string, request: ChatRequest): Promise<ChatReply> {
  // 只有正常结束的回复算数；被过滤、截断或因资源不足中断的都不完整
  const finished = request.tools === undefined ? ['stop'] : ['stop', 'tool_calls']
  const body = {
    model: ANSWER_MODEL.name, thinking: { type: 'enabled' }, reasoning_effort: ANSWER_MODEL.reasoning, messages: request.messages,
    ...(request.tools === undefined ? {} : { tools: request.tools.map(tool => ({ type: 'function', function: tool })) }),
  }
  const parsed = ChatResponse.parse(await postJson(ANSWER_MODEL.url, key, body))
  const { message, finish_reason: finish } = parsed.choices[0]!
  if (!finished.includes(finish ?? '')) throw new RequestError(`回复没有正常结束：${finish}`)
  return {
    content: message.content ?? '',
    toolCalls: (message.tool_calls ?? []).map((call, i) => ({ id: call.id ?? `call_${i}`, name: call.function.name, arguments: call.function.arguments })),
    usage: { inputTokens: parsed.usage.prompt_tokens, outputTokens: parsed.usage.completion_tokens },
  }
}

/** 判分模型：OpenAI Responses API，一题一个独立请求。 */
export const JUDGE_MODEL = { url: 'https://api.openai.com/v1/responses', name: 'gpt-6.3-astra', reasoning: 'medium' } as const

const JudgeResponse = z.object({
  status: z.string(),
  output: z.array(z.object({ type: z.string(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional() })),
})

/** 判分提示原样作为唯一一条输入，不加系统提示。 */
export async function openaiJudge(key: string, prompt: string): Promise<string> {
  const parsed = JudgeResponse.parse(await postJson(JUDGE_MODEL.url, key, { model: JUDGE_MODEL.name, reasoning: { effort: JUDGE_MODEL.reasoning }, input: prompt }))
  if (parsed.status !== 'completed') throw new RequestError(`判分回复没有完成：${parsed.status}`)
  const text = parsed.output.filter(o => o.type === 'message').flatMap(o => o.content ?? []).filter(c => c.type === 'output_text').map(c => c.text ?? '').join('')
  if (text === '') throw new RequestError('判分回复没有文字')
  return text
}

/** 向量模型。 */
export const EMBEDDING_MODEL = { baseUrl: 'https://api.openai.com/v1', name: 'text-embedding-3-large' } as const

const EmbeddingResponse = z.object({ data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()) })), usage: z.object({ total_tokens: z.number() }) })

/** 取一批文字的向量，按 index 还原成输入的顺序。 */
export async function openaiEmbed(key: string, inputs: readonly string[]): Promise<{ vectors: number[][]; tokens: number }> {
  const parsed = EmbeddingResponse.parse(await postJson(`${EMBEDDING_MODEL.baseUrl}/embeddings`, key, { model: EMBEDDING_MODEL.name, input: inputs }))
  if (parsed.data.length !== inputs.length) throw new RequestError(`发出 ${inputs.length} 条，回了 ${parsed.data.length} 条向量`)
  const vectors: number[][] = []
  for (const item of parsed.data) vectors[item.index] = item.embedding
  return { vectors, tokens: parsed.usage.total_tokens }
}
