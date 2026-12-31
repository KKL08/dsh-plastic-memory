import { setImmediate } from 'node:timers/promises'
import type { SemanticFailure } from '../base/shapes.ts'
import type { MessageIdentity } from '../search/message-identity.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { EmbeddingClient, EmbeddingPaused, EmbeddingUnavailable, QUERY_TIMEOUT_MS, embeddingInput, nextRetryAt, textHash } from './embedding.ts'
import { vectorSource } from './identity.ts'
import type { VectorSource } from './identity.ts'
import { VectorStore, VectorStoreUnavailable } from './store.ts'
import type { MemoryCopy, VectorKey } from './store.ts'

/** 范围由调用方按这次检索的权限给出。合查共用同一个查询向量。 */
export interface VectorScope {
  memories?: readonly MemoryCopy[]
  dialogue?: {
    gen: number
    /** seqs：只看这几条消息，不给就都看。 */
    sessions: readonly { sessionId: string; revision: number; seqs?: ReadonlySet<number> }[]
    /** 在取前几名之前排除当前上下文里的消息。 */
    excludeMessages?: { sessionId: string; seqs: readonly number[] }
  }
}

type QueryScope = VectorScope | (() => Promise<VectorScope>)

/** 同一查询可在记忆和原话各自的范围就绪后分别取名次，共用一次请求和截止时间。 */
export type VectorSearch = (scope: QueryScope, k: number) => Promise<{
  memories: string[]
  messages: Array<MessageIdentity & { segment: number }>
} | undefined>

/** 这里只接收调用方选好的文本，收录和对账由调用方负责。 */
export type VectorInput = { kind: 'memory'; copyKey: string; text: string } | { kind: 'segment'; text: string }

interface ActiveSource {
  source: VectorSource
  store: VectorStore
  client: EmbeddingClient
  stop: AbortController
  /** 向量算回来却写不进库的情况。库写不进时记不进库里，只放内存。at 是最近一次的时刻，写成功才清。 */
  unsaved: { failures: number; retryAt: number; at?: number }
}

// 算回来的向量没存下，下次还得重新请求、重新计费，连续这么多次就停下。
const WRITE_FAILURE_LIMIT = 3

type Scored<T> = { id: T; score: number }

function keep<T>(best: Scored<T>[], id: T, score: number, k: number) {
  if (best.length === k && score <= best[k - 1].score) return
  let i = best.length
  while (i > 0 && best[i - 1].score < score) i--
  best.splice(i, 0, { id, score })
  if (best.length > k) best.pop()
}

// 高维向量每行更贵，用乘加次数控制连续占用主线程的时长。
const YIELD_WORK = 10_000_000
// 两端各查一次副本位置，再判一次组合准入，按本机量得约合 25 次乘加。项目轮里大多数对可能到不了点积这一步。
const PAIR_WORK = 25

function workBudget() {
  let work = 0
  return (units: number) => {
    work += units
    if (work < YIELD_WORK) return false
    work = 0
    return true
  }
}

function dot(a: Float32Array, b: Float32Array) {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i]
  return sum
}

/** 每个插件实例独立管理当前来源。读口返回 undefined 表示本次不可用，空列表表示没有合格向量。 */
export class VectorLayer {
  private readonly dir: string
  private readonly resolveKey: () => Promise<string | undefined>
  private readonly log?: Pick<MemoryLogger, 'warn'>
  private current?: ActiveSource

  constructor(dir: string, resolveKey: () => Promise<string | undefined>, log?: Pick<MemoryLogger, 'warn'>) {
    this.dir = dir
    this.resolveKey = resolveKey
    this.log = log
  }

  /** 关闭或地址不可用时，调用方连向量一路的读盘和计时都省掉。 */
  get isEnabled() {
    return this.current !== undefined
  }

  configure(config: VectorSource & { enabled: boolean }) {
    const source = config.enabled && vectorSource(config.baseUrl, config.model, config.dimensions)
    const previous = this.current
    if (previous && source && previous.source.baseUrl === source.baseUrl && previous.source.model === source.model
      && previous.source.dimensions === source.dimensions) return
    this.current = source ? {
      source, stop: new AbortController(), store: new VectorStore(this.dir, source), client: new EmbeddingClient(source, this.resolveKey),
      unsaved: { failures: 0, retryAt: 0 },
    } : undefined
    previous?.stop.abort()
    // 新来源先就位：删旧文件失败（如状态目录只读）只留下一个孤儿文件，不挡新来源
    previous?.store.remove()
  }

  close() {
    this.current?.stop.abort()
    this.current?.store.close()
    this.current = undefined
  }

  private async run<T>(caller: AbortSignal | undefined, work: (current: ActiveSource, signal: AbortSignal, ticket: ReturnType<VectorStore['begin']>) => Promise<T>) {
    const current = this.current
    if (!current) return
    const signal = caller ? AbortSignal.any([caller, current.stop.signal]) : current.stop.signal
    try {
      const ticket = current.store.begin()
      try {
        return await work(current, signal, ticket)
      } catch (err) {
        if (signal.aborted || err instanceof EmbeddingPaused) return
        let failure: SemanticFailure
        if (err instanceof EmbeddingUnavailable) failure = err.failure
        else if (err instanceof DOMException && err.name === 'TimeoutError') failure = { kind: 'timeout' }
        else throw err
        if (current.store.isCurrent(ticket)) current.store.recordFailure(failure)
      }
    } catch (err) {
      if (!(err instanceof VectorStoreUnavailable)) throw err
    }
  }

  /** 删对话记录时一并删掉原话的派生数据。没开语义检索时没有库；库忙或损坏时这次不删。 */
  removeDialogue() {
    return this.run(undefined, async current => current.store.removeDialogue())
  }

  /** 让后台对账跟请求共用当前来源、停用信号和库不可用的处理。 */
  runBackfill(work: (store: VectorStore, signal: AbortSignal) => Promise<void>) {
    if (this.current?.client.isPaused) return
    return this.run(undefined, (current, signal) => work(current.store, signal))
  }

  /** 让后台下一拍就再试，不等间隔。交回在这之前后台是不是因为写不进库停下了。 */
  resume() {
    if (!this.current) return false
    const { client, unsaved } = this.current
    const wasStopped = unsaved.failures >= WRITE_FAILURE_LIMIT
    unsaved.failures = unsaved.retryAt = 0
    client.resume()
    return wasStopped
  }

  /** 请求返回后的写库。写不进就拉长下次请求的间隔，连续几次后停下。 */
  private save({ unsaved }: ActiveSource, write: () => void) {
    try {
      write()
    } catch (err) {
      unsaved.at = Date.now()
      unsaved.retryAt = nextRetryAt(unsaved.failures++)
      if (unsaved.failures === WRITE_FAILURE_LIMIT) {
        this.log?.warn(`[plastic-memory] 向量连续 ${WRITE_FAILURE_LIMIT} 次没能存进本地库，后台停止计算:`, (err as Error).message)
      }
      throw err
    }
    unsaved.failures = unsaved.retryAt = 0
    unsaved.at = undefined
  }

  /**
   * 设置页的进度：给定副本里有当前向量的条数、这一代已有向量的原话段数、跳过数、上次失败、是否暂停，
   * 以及文件里记着的维度（还没算过第一批时没有）。
   * 没启用时为 undefined，不碰库文件。库忙或损坏照常抛 VectorStoreUnavailable。
   */
  status(copies: readonly MemoryCopy[], dialogue: VectorScope['dialogue']) {
    const current = this.current
    if (!current) return
    const { store, client, unsaved } = current
    return {
      memories: store.memories(copies).size,
      segments: dialogue === undefined ? 0 : store.embeddedSegments(dialogue.gen, dialogue.sessions),
      skipped: store.skippedCount(),
      failure: unsaved.at === undefined ? store.lastFailure() : { kind: 'store-write' as const, at: unsaved.at },
      mode: store.mode(),
      isPaused: client.isPaused,
    }
  }

  /** 每批回包后先核对发出时的库，核对通过才写，停用后不继续发剩余批次。 */
  embed(items: VectorInput[], caller?: AbortSignal, canSend?: (batch: VectorKey[]) => Promise<boolean>) {
    return this.run(caller, async (current, signal, ticket) => {
      const { client, store, unsaved } = current
      if (unsaved.failures >= WRITE_FAILURE_LIMIT || Date.now() < unsaved.retryAt) return
      const pending = store.pending(items.map(item => {
        const input = embeddingInput(item.text)
        const text = item.kind === 'memory' ? input.text : item.text
        return { ...item, input, key: textHash(text) }
      }))
      const check = canSend && (async (offset: number, count: number) =>
        await canSend(pending.slice(offset, offset + count)) && store.isCurrent(ticket))
      for await (const batch of client.embed(pending.map(item => item.input), ticket.mode, signal, check)) {
        if (!store.isCurrent(ticket)) return
        if (batch.skipped !== undefined) {
          this.save(current, () => { store.skip(pending[batch.offset], batch.skipped) })
        } else {
          this.save(current, () => {
            if (ticket.mode?.dimensions !== batch.mode.dimensions) store.setMode(batch.mode)
            store.write(pending.slice(batch.offset, batch.offset + batch.vectors.length), batch.vectors)
          })
          store.clearFailure('request')
        }
        Object.assign(ticket, store.begin())
      }
      return true
    })
  }

  /** 两种范围各取前 k 名。原话按消息合并，一条消息只取分数最高的段。 */
  async search(text: string, scope: QueryScope, k: number, caller?: AbortSignal, deadline = Date.now() + QUERY_TIMEOUT_MS) {
    const search = await this.prepareQuery(text, caller, deadline)
    return search?.(scope, k)
  }

  /** 先请求查询向量。返回的读口仅对发出请求时的来源、文件和维度有效。 */
  prepareQuery(text: string, caller: AbortSignal | undefined, deadline: number): Promise<VectorSearch | undefined> {
    return this.run(caller, async (current, signal, ticket) => {
      const { mode } = ticket
      const valid = () => !signal.aborted && Date.now() < deadline && current.store.isCurrent(ticket)
      // 到了时限才放弃的留一次记录，取消、换源和换维度造成的不算
      const recordTimeout = () => {
        if (!signal.aborted && current.store.isCurrent(ticket)) current.store.recordFailure({ kind: 'scan-timeout' })
      }
      const isInTime = () => {
        if (valid()) return true
        recordTimeout()
        return false
      }
      if (!mode || Date.now() >= deadline) return
      let query: Float32Array
      try {
        query = await current.client.query(text, mode, signal, deadline)
      } catch (err) {
        // 取查询向量超时也是这次检索没赶上，和后台写入的请求超时分开记：后台写进一批会清掉后者
        if (!(err instanceof DOMException && err.name === 'TimeoutError')) throw err
        recordTimeout()
        return
      }
      if (!isInTime()) return
      if (query.length !== mode.dimensions) {
        current.store.setMode({ dimensions: query.length, sendDimensions: false })
        return
      }
      current.store.clearFailure('request')
      return (scope, k) => this.run(signal, async () => {
        if (!isInTime()) return
        const shouldYield = workBudget()
        // 查询失败时省掉不带预筛的整范围读取。读取期间也可能发生换源。
        const range = typeof scope === 'function' ? await scope() : scope
        if (!isInTime()) return
        const memories: Scored<string>[] = []
        for (const [key, vec] of current.store.memories(range.memories ?? [])) {
          keep(memories, key, dot(query, vec), k)
          if (shouldYield(query.length)) {
            await setImmediate()
            if (!isInTime()) return
          }
        }
        const messages: Scored<{ sessionId: string; seq: number; segment: number }>[] = []
        const dialogue = range.dialogue
        if (dialogue) {
          for (const { sessionId, revision, seqs } of dialogue.sessions) {
            const excluded = sessionId === dialogue.excludeMessages?.sessionId ? new Set(dialogue.excludeMessages.seqs) : undefined
            let seq: number | undefined
            let best = -Infinity
            let segment = 0
            for (const row of current.store.segments(dialogue.gen, sessionId, revision)) {
              if (excluded?.has(row.seq) || seqs?.has(row.seq) === false) continue
              if (row.seq !== seq) {
                if (seq !== undefined) keep(messages, { sessionId, seq, segment }, best, k)
                seq = row.seq
                best = -Infinity
              }
              const score = dot(query, row.vec)
              if (score > best) {
                best = score
                segment = row.segment
              }
              if (shouldYield(query.length)) {
                await setImmediate()
                if (!isInTime()) return
              }
            }
            if (seq !== undefined) keep(messages, { sessionId, seq, segment }, best, k)
          }
        }
        if (!isInTime()) return
        // 紧跟在核对时限之后，中间不让出：否则会清掉同一次检索里另一路刚记的超时
        current.store.clearFailure('scan')
        return { memories: memories.map(row => row.id), messages: messages.map(row => row.id) }
      })
    })
  }

  /** 只算本次有效副本之间的近邻，缺失和指纹过期的副本单列。组合准入对两端对称，在截取名次前判断。 */
  neighbors(copies: readonly MemoryCopy[], k: number, caller?: AbortSignal, eligible?: (left: string, right: string) => boolean) {
    return this.run(caller, async (current, signal, ticket) => {
      const shouldYield = workBudget()
      const found = current.store.memories(copies)
      const missing = copies.map(c => c.copyKey).filter(key => !found.has(key))
      const rows = [...found].map(([key, vec]) => ({ key, vec, best: [] as Scored<string>[] }))
      for (let i = 0; i < rows.length; i++) {
        const a = rows[i]
        for (let j = i + 1; j < rows.length; j++) {
          const b = rows[j]
          const admitted = !eligible || eligible(a.key, b.key)
          if (admitted) {
            const score = dot(a.vec, b.vec)
            keep(a.best, b.key, score, k)
            keep(b.best, a.key, score, k)
          }
          if (shouldYield(PAIR_WORK + (admitted ? a.vec.length : 0))) {
            await setImmediate()
            if (signal.aborted || !current.store.isCurrent(ticket)) return
          }
        }
      }
      if (signal.aborted || !current.store.isCurrent(ticket)) return
      return { neighbors: new Map(rows.map(r => [r.key, r.best.map(row => row.id)])), missing }
    })
  }
}
