/**
 * 向量缓存：取过的向量按 sha256(模型 + 文字) 存进输出目录下的 SQLite，重跑不再花钱。
 * 检索时插件照常向嵌入接口发请求，由脚本换上的 fetch 从缓存回包，检索不受网络延迟影响。
 */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EMBEDDING_MODEL, openaiEmbed } from './clients.ts'

const keyOf = (text: string) => createHash('sha256').update(EMBEDDING_MODEL.name).update('\0').update(text).digest('hex')

/** 一批最多几条、估算最多多少 token（接口上限 2048 条、30 万 token）；同时发几批。 */
const BATCH_INPUTS = 512
const BATCH_TOKENS = 50_000
const CONCURRENCY = 4

/** 估算 token，只用来装批：ASCII 每字符 0.3，其余每字符 1.5，偏保守。 */
function estimateTokens(text: string): number {
  let tenths = 0
  for (const ch of text) tenths += ch.charCodeAt(0) < 128 ? 3 : 15
  return Math.ceil(tenths / 10)
}

export class VectorCache {
  private readonly db: DatabaseSync
  private readonly select
  private readonly insert

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'vectors.sqlite'))
    this.db.exec('CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, vec BLOB NOT NULL) WITHOUT ROWID')
    this.select = this.db.prepare('SELECT vec FROM vectors WHERE key = ?')
    this.insert = this.db.prepare('INSERT OR REPLACE INTO vectors (key, vec) VALUES (?, ?)')
  }

  get(text: string): Float32Array | undefined {
    const row = this.select.get(keyOf(text)) as { vec: Uint8Array } | undefined
    // 拷一份：库里读出的字节不保证四字节对齐
    return row === undefined ? undefined : new Float32Array(row.vec.slice().buffer)
  }

  /** 缓存里没有的文字去取向量并存下，返回新取了几条、计费多少 token。 */
  async fill(apiKey: string, texts: Iterable<string>): Promise<{ texts: number; tokens: number }> {
    const missing = [...new Set(texts)].filter(text => this.select.get(keyOf(text)) === undefined)
    const batches: string[][] = []
    let tokens = 0
    for (const text of missing) {
      const estimate = estimateTokens(text)
      const last = batches.at(-1)
      if (last === undefined || last.length >= BATCH_INPUTS || tokens + estimate > BATCH_TOKENS) {
        batches.push([text])
        tokens = estimate
      } else {
        last.push(text)
        tokens += estimate
      }
    }
    let billed = 0
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (let batch = batches.shift(); batch !== undefined; batch = batches.shift()) {
        const { vectors, tokens: used } = await openaiEmbed(apiKey, batch)
        billed += used
        this.db.exec('BEGIN')
        for (const [i, text] of batch.entries()) {
          const vec = Float32Array.from(vectors[i]!)
          this.insert.run(keyOf(text), new Uint8Array(vec.buffer))
        }
        this.db.exec('COMMIT')
      }
    }))
    return { texts: missing.length, tokens: billed }
  }

  close(): void {
    this.db.close()
  }
}

/**
 * 换掉全局 fetch，接住插件发往嵌入接口的请求，从缓存回包；返回的函数还原 fetch。
 * 缓存里缺的文字计进 misses，并回 500，插件按接口故障处理、不落盘。
 */
export function serveFromCache(cache: VectorCache): { misses: () => number; restore: () => void } {
  const original = globalThis.fetch
  const endpoint = `${EMBEDDING_MODEL.baseUrl}/embeddings`
  let misses = 0
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const href = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url
    if (href !== endpoint) throw new Error(`检索时不该有别的请求：${href}`)
    const body = JSON.parse(String(init?.body)) as { input: string[] }
    const data = []
    for (const [index, text] of body.input.entries()) {
      const vec = cache.get(text)
      if (vec === undefined) {
        misses++
        return new Response('cache miss', { status: 500 })
      }
      data.push({ index, embedding: Array.from(vec) })
    }
    return new Response(JSON.stringify({ data, usage: { total_tokens: 0 } }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { misses: () => misses, restore: () => { globalThis.fetch = original } }
}
