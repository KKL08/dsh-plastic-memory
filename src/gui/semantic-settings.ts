/**
 * 设置页「语义检索」的服务端：测试连接、检测本机 Ollama、进度和开启前的规模估算。
 * 三样都只在设置页打开或用户点击时做；测试连接只发一句固定文本，三样都不建向量库、不启动回填。
 */
import { setImmediate } from 'node:timers/promises'
import { OLLAMA_BASE_URL, type OllamaDetection, type SemanticFailure, type SemanticState, type SemanticTest } from './contract.ts'
import { memberCopyKey } from '../governance/checkup-plan.ts'
import { isSemanticAdmitted } from '../governance/semantic-scan.ts'
import { MESSAGE_INDEX_RULE } from '../search/segments.ts'
import { tokenTenths } from '../snapshot-index.ts'
import type { DialogueRecordStore } from '../storage/dialogue-records.ts'
import type { NoReviewList } from '../storage/no-review.ts'
import type { MemoryStore } from '../store.ts'
import { BATCH_SIZE, EmbeddingClient, EmbeddingUnavailable, memoryEmbeddingInfo } from '../vector/embedding.ts'
import { vectorSource } from '../vector/identity.ts'
import type { VectorLayer } from '../vector/lifecycle.ts'
import type { MemoryCopy } from '../vector/store.ts'

// 中文效果实测过的两种本机嵌入模型，按名字最后一段认（带命名空间的社区版也算）。
const SUGGESTED_OLLAMA = /(^|\/)(bge-m3|qwen3-embedding)/i

/** 设置页语义检索服务端要用的：向量层、记忆库、对话库和配置里的地址、key。 */
export interface SemanticSettingsDeps {
  vectors: Pick<VectorLayer, 'status'>
  store: Pick<MemoryStore, 'readRaw'>
  dialogue: {
    store: Pick<DialogueRecordStore, 'state' | 'sessionIds' | 'session' | 'messageSeqsAfter' | 'indexedSegmentsOf'>
    noReview: Pick<NoReviewList, 'sessionIds'>
    /** 原话收录开着（检索来源含原话，或记忆带出处原话）。关着时不发原话，也不读对话库。 */
    isEnabled: () => boolean
  }
  /** 配置里已保存的接口地址：key 只发给存它时的那个地址。 */
  savedBaseUrl: () => string
  /** 每次现取已存的 key；取不到为 undefined。 */
  resolveKey: () => Promise<string | undefined>
  now?: () => number
}

/**
 * 嵌入失败的原因按嵌入客户端写下的说法归类。后台失败只存了这句说法（向量库 status 表），测试连接的错误也是同一批说法，两处共用这一份归类。
 */
export function semanticFailureOf(reason: string): SemanticFailure {
  if (reason === '无法连接嵌入接口') return { kind: 'unreachable' }
  if (reason === '嵌入请求超时') return { kind: 'timeout' }
  if (reason === '接口返回的向量无效') return { kind: 'invalid-response' }
  if (reason === '凭据读取失败') return { kind: 'credential' }
  const status = /^嵌入(请求失败|模型不存在)（(\d+)）$/.exec(reason)
  if (!status) return { kind: 'other' }
  const code = Number(status[2])
  if (code === 404 || status[1] === '模型不存在') return { kind: 'model', code }
  return { kind: code === 401 || code === 403 ? 'auth' : 'http', code }
}

/** 设置页「语义检索」的三条命令背后的服务端：测试连接、检测本机 Ollama、进度和规模。 */
export function createSemanticSettings(deps: SemanticSettingsDeps) {
  const now = deps.now ?? Date.now

  /** 原话：这一代里允许收录的会话（没移出、没标不回看）的用户和助手消息，每条只算进了全文索引的段。 */
  async function dialogueCorpus() {
    const { store, noReview } = deps.dialogue
    const state = store.state()
    if (state.status === 'none') return { scope: undefined, total: 0, tokens: 0 }
    const gen = state.read.gen
    const marked = await noReview.sessionIds()
    const sessions = []
    let total = 0
    let tokens = 0
    let read = 0
    for (const sessionId of store.sessionIds(gen)) {
      if (marked.has(sessionId)) continue
      const session = store.session(gen, sessionId)
      if (!session || session.isRemoved) continue
      sessions.push({ sessionId, revision: session.revision })
      let after = -1
      for (;;) {
        const seqs = store.messageSeqsAfter(gen, sessionId, after, BATCH_SIZE)
        for (const seq of seqs) {
          for (const segment of store.indexedSegmentsOf(gen, sessionId, seq, MESSAGE_INDEX_RULE).segments) {
            if (segment.speaker !== 'user' && segment.speaker !== 'assistant') continue
            total++
            tokens += Math.ceil(tokenTenths(segment.text) / 10)
          }
        }
        // 小会话也累计，避免连续读很多页占住宿主。
        read += seqs.length
        if (read >= BATCH_SIZE) {
          await setImmediate()
          read = 0
        }
        if (seqs.length < BATCH_SIZE) break
        after = seqs.at(-1)!
      }
    }
    return { scope: { gen, sessions }, total, tokens }
  }

  return {
    /**
     * 测试连接：成功交回实际维度，失败交回原因。带了 apiKey（设置页还没保存的 key）就用它；
     * 没带时，地址和已保存的不同就不带已存的 key。已保存的地址为空时已存的 key 只能是页面以外设的（环境变量、凭据文件），保存后照样发给这个地址，测试也带。
     */
    async test(baseUrl: string, model: string, apiKey?: string): Promise<SemanticTest> {
      const source = vectorSource(baseUrl, model)
      if (!source) return { status: 'failed', failure: { kind: 'invalid-url' } }
      const saved = deps.savedBaseUrl().trim()
      const isSameReceiver = saved === '' || saved === baseUrl.trim()
      const client = new EmbeddingClient(source, apiKey !== undefined ? async () => apiKey : isSameReceiver ? deps.resolveKey : async () => undefined)
      try {
        return { status: 'ok', dimensions: (await client.testConnection()).dimensions }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'TimeoutError') return { status: 'failed', failure: { kind: 'timeout' } }
        if (err instanceof EmbeddingUnavailable) return { status: 'failed', failure: semanticFailureOf(err.message) }
        throw err
      }
    },

    /** 检测本机 Ollama：连不上、回错、回的不是模型列表都算没检测到。 */
    async detectOllama(): Promise<OllamaDetection> {
      const response = await fetch(`${OLLAMA_BASE_URL}/api/tags`, { redirect: 'error' }).catch(() => undefined)
      if (!response?.ok) return { found: false }
      const body = await response.json().catch(() => undefined) as { models?: unknown } | undefined
      if (!Array.isArray(body?.models)) return { found: false }
      const models = body.models.map((m: { name?: unknown } | null) => m?.name).filter((name): name is string => typeof name === 'string')
      return { found: true, models, suggested: models.filter(name => SUGGESTED_OLLAMA.test(name)) }
    },

    /** 进度按已存配置计算，确认框按草稿决定是否估算原话。已嵌数只算和当前内容对得上的向量。 */
    async state(includeDialogue = deps.dialogue.isEnabled()): Promise<SemanticState> {
      const at = now()
      const copies: MemoryCopy[] = []
      let tokens = 0
      for (const { record } of (await deps.store.readRaw(undefined)).records) {
        if (!isSemanticAdmitted(record, at)) continue
        const input = memoryEmbeddingInfo(record)
        tokens += input.tokens
        copies.push({ copyKey: memberCopyKey(record), fingerprint: input.fingerprint })
      }
      const dialogue = includeDialogue ? await dialogueCorpus() : undefined
      const progress = deps.vectors.status(copies, dialogue?.scope)
      return {
        memories: { embedded: progress?.memories ?? 0, total: copies.length },
        segments: dialogue === undefined ? null : { embedded: progress?.segments ?? 0, total: dialogue.total },
        tokens: tokens + (dialogue?.tokens ?? 0),
        skipped: progress?.skipped ?? 0,
        ...progress?.failure !== undefined ? { failure: { ...semanticFailureOf(progress.failure.reason), at: progress.failure.at } } : {},
        isPaused: progress?.isPaused ?? false,
      }
    },
  }
}

/** createSemanticSettings 交回的服务端。 */
export type SemanticSettings = ReturnType<typeof createSemanticSettings>
