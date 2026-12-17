import { createHash } from 'node:crypto'
import type { MemoryRecord } from '../record-schema.ts'
import { maskSecrets } from '../secrets.ts'
import { tokenTenths } from '../snapshot-index.ts'
import type { EmbeddingMode, VectorSource } from './identity.ts'

/** 查询和扫描共用这段时间，给原话检索留出装填结果的时间。 */
export const QUERY_TIMEOUT_MS = 1_200
// 连续失败才暂停，避免一次网络抖动挡住后续请求。
const FAILURE_LIMIT = 2
const PAUSE_MS = 60_000
// 本机批量计算可能比单条查询慢得多。
const BACKGROUND_TIMEOUT_MS = 30_000
// 先用较低的维度控制落盘和扫描成本，接口不支持时沿用原生维度。
const REQUESTED_DIMENSIONS = 512
// 给接口的上下文留余量，短句再按条数封顶。
const INPUT_TOKENS = 2_000
const BATCH_TOKENS = 20_000
/** 按请求条数上限取待发段，过长的一批再按 token 上限拆分。 */
export const BATCH_SIZE = 64
const INPUT_REJECTIONS = [400, 413, 422]

/** 指纹也要用实际发送的文本。先遮盖完整凭据，避免截到一半后识别不出来。 */
export function embeddingInput(text: string) {
  const masked = maskSecrets(text)
  let used = 0
  let end = 0
  for (const ch of masked) {
    const cost = tokenTenths(ch)
    if (used + cost > INPUT_TOKENS * 10) break
    used += cost
    end += ch.length
  }
  return { text: masked.slice(0, end), tokens: Math.ceil(used / 10) }
}

// 先只嵌入自然语言字段，避免短标签重复影响相似度。
const INCLUDE_TAGS = false

/** 回填和检索共用同一种拼法。文件路径、作用域和出处都不属于嵌入文本。 */
export function memoryText(record: MemoryRecord): string {
  const fields = [record.name, record.summary, record.content]
  if (INCLUDE_TAGS) fields.push(...record.tags)
  return fields.join('\n')
}

/** 记忆用遮盖、截断后的文本，原话段用原文，二者都按字节计算摘要。 */
export function textHash(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** 只要本次读到的外发文本变了，旧向量就不能参与排序。 */
export function memoryFingerprint(record: MemoryRecord): string {
  return textHash(embeddingInput(memoryText(record)).text)
}

type EmbeddingInput = ReturnType<typeof embeddingInput>

type BatchCheck = (offset: number, count: number) => Promise<boolean>

type EmbeddingBatch =
  | { offset: number; vectors: Float32Array[]; mode: EmbeddingMode; skipped?: never }
  | { offset: number; skipped: number; vectors?: never; mode?: never }

/** 整批不可用，调用方可据状态码区分输入拒收和服务故障。 */
export class EmbeddingUnavailable extends Error {
  readonly status?: number

  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

/** 暂停或已有一批在途时没有发请求，保留上次接口故障的记录。 */
export class EmbeddingPaused extends EmbeddingUnavailable {}

function isRejected(err: unknown): err is EmbeddingUnavailable & { status: number } {
  return err instanceof EmbeddingUnavailable && err.status !== undefined && INPUT_REJECTIONS.includes(err.status)
}

function decode(data: unknown, count: number): Float32Array[] {
  const invalid = new EmbeddingUnavailable('接口返回的向量无效')
  if (!Array.isArray(data) || data.length !== count) throw invalid
  const vectors: Float32Array[] = []
  for (const row of data) {
    const index = row?.index
    const values = row?.embedding
    if (!Number.isInteger(index) || index < 0 || index >= count || vectors[index]) throw invalid
    if (!Array.isArray(values) || values.length !== data[0].embedding.length || !values.every(Number.isFinite)) throw invalid
    // 分量都有限时平方和仍可能溢出，范数必须是有限正数。
    const norm = Math.sqrt(values.reduce((sum, value) => sum + value ** 2, 0))
    if (!(norm > 0 && Number.isFinite(norm))) throw invalid
    vectors[index] = Float32Array.from(values, value => value / norm)
  }
  return vectors
}

/** 一个来源共用一个客户端，凭据只在发请求时取。 */
export class EmbeddingClient {
  private failures = 0
  private pausedUntil = 0
  private probing = false
  private sending = false
  // 超时可能跨过本拍的预算。只保留未发完的分批大小，下一拍按新读到的正文续发。
  private readonly remainingSizes: number[] = []
  private readonly source: VectorSource
  private readonly resolveKey: () => Promise<string | undefined>

  constructor(source: VectorSource, resolveKey: () => Promise<string | undefined>) {
    this.source = source
    this.resolveKey = resolveKey
  }

  /** 暂停期间既不发请求，也不启动后台对账。 */
  get isPaused() {
    return this.probing || Date.now() < this.pausedUntil
  }

  /** 连接测试只发固定文本，不碰用户数据。 */
  async testConnection() {
    return (await this.measure([embeddingInput('测试连接').text], undefined)).mode
  }

  /** 用 embeddingInput 准备输入。按顺序交回成功的批次或单条拒收的状态码。offset 是原输入列表里的起点。 */
  async *embed(texts: EmbeddingInput[], mode: EmbeddingMode | undefined, signal?: AbortSignal, canSend?: BatchCheck): AsyncGenerator<EmbeddingBatch> {
    if (this.sending) throw new EmbeddingPaused('上一批还在处理')
    this.sending = true
    try {
      yield* this.batches(texts, mode, signal, canSend)
    } finally {
      this.sending = false
    }
  }

  private async *batches(texts: EmbeddingInput[], mode: EmbeddingMode | undefined, signal?: AbortSignal, canSend?: BatchCheck) {
    for (let offset = 0; offset < texts.length;) {
      const limit = this.remainingSizes.pop() ?? BATCH_SIZE
      const input: string[] = []
      let tokens = 0
      while (offset + input.length < texts.length && input.length < limit) {
        const item = texts[offset + input.length]
        tokens += item.tokens
        if (tokens > BATCH_TOKENS) break
        input.push(item.text)
      }
      // 栈里只留尚未发送的半批，先处理左半边，让调用方按输入顺序逐批落盘。
      const pending = [input]
      while (pending.length) {
        if (this.isPaused) throw new EmbeddingPaused('嵌入请求暂停')
        const part = pending.pop()!
        let batch
        try {
          batch = await this.measure(part, mode, signal, canSend && (() => canSend(offset, part.length)))
        } catch (err) {
          const timeout = err instanceof DOMException && err.name === 'TimeoutError'
          if (signal?.aborted) throw err
          if (part.length > 1 && (timeout || isRejected(err))) {
            const mid = Math.floor(part.length / 2)
            pending.push(part.slice(mid), part.slice(0, mid))
            continue
          }
          if (!isRejected(err)) {
            // 单条超时也要保留这次分批，下一拍从这一条续发。
            if (canSend) this.remainingSizes.push(...pending.map(batch => batch.length), part.length)
            throw err
          }
          yield { offset, skipped: err.status }
          offset++
          continue
        }
        mode = batch.mode
        yield { offset, ...batch }
        offset += part.length
      }
    }
    this.remainingSizes.length = 0
  }

  private async measure(input: string[], mode: EmbeddingMode | undefined, signal?: AbortSignal, canSend?: () => Promise<boolean>) {
    let requested = mode === undefined ? REQUESTED_DIMENSIONS : mode.sendDimensions ? mode.dimensions : undefined
    let vectors: Float32Array[]
    try {
      vectors = await this.request(input, requested, BACKGROUND_TIMEOUT_MS, signal, canSend)
    } catch (err) {
      if (mode || !isRejected(err)) throw err
      requested = undefined
      vectors = await this.request(input, requested, BACKGROUND_TIMEOUT_MS, signal, canSend)
    }
    const dimensions = vectors[0].length
    return { vectors, mode: { dimensions, sendDimensions: requested === dimensions } }
  }

  /** 查询只发一次。调用方可给出更早的截止时刻，数据库扫描继续沿用它。 */
  async query(text: string, mode: EmbeddingMode, signal?: AbortSignal, deadline = Date.now() + QUERY_TIMEOUT_MS) {
    if (this.isPaused) throw new EmbeddingPaused('嵌入请求暂停')
    const probe = this.failures >= FAILURE_LIMIT
    if (probe) this.probing = true
    try {
      const dimensions = mode.sendDimensions ? mode.dimensions : undefined
      const [vector] = await this.request([embeddingInput(text).text], dimensions, Math.max(0, deadline - Date.now()), signal)
      // 暂停期间，先前在途的查询不再改变暂停窗口，只有到点的试探能重置它。
      if (probe || !this.pausedUntil) this.failures = this.pausedUntil = 0
      return vector
    } catch (err) {
      if (!signal?.aborted && (probe || !this.pausedUntil) && ++this.failures >= FAILURE_LIMIT) this.pausedUntil = Date.now() + PAUSE_MS
      throw err
    } finally {
      if (probe) this.probing = false
    }
  }

  private async request(input: string[], dimensions: number | undefined, timeoutMs: number, caller?: AbortSignal, canSend?: () => Promise<boolean>) {
    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = caller ? AbortSignal.any([timeout, caller]) : timeout
    signal.throwIfAborted()
    // 宿主取凭据不接收取消信号，等待它的时间也算在本次请求里。
    const cancelled = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    const key = await Promise.race([cancelled, this.resolveKey().catch(() => { throw new EmbeddingUnavailable('凭据读取失败') })])
    // 每笔请求单独复核，包括协商退回和拆批后的请求。等凭据期间记忆可能已经被删。
    if (canSend && (signal.aborted || !await canSend() || this.isPaused)) throw new EmbeddingPaused('本轮回填暂停')
    signal.throwIfAborted()
    // 让请求本身解析请求头，凭据格式错误也走下面的脱敏错误路径。
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (key) headers.Authorization = `Bearer ${key}`
    const response = await fetch(`${this.source.baseUrl}/embeddings`, {
      method: 'POST', redirect: 'error', headers, signal,
      body: JSON.stringify({ model: this.source.model, input, dimensions }),
    }).catch(() => {
      signal.throwIfAborted()
      throw new EmbeddingUnavailable('无法连接嵌入接口')
    })
    signal.throwIfAborted()
    if (!response.ok) throw new EmbeddingUnavailable(`嵌入请求失败（${response.status}）`, response.status)
    const body = await response.json().catch(() => {
      signal.throwIfAborted()
      throw new EmbeddingUnavailable('接口返回的向量无效')
    }) as { data?: unknown } | null
    signal.throwIfAborted()
    return decode(body?.data, input.length)
  }
}
