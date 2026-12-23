import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isLoopbackHost, parseEmbeddingUrl } from '../gui/contract.ts'

/** 启动时就能确定的来源。实测维度只在库内参与身份比对。 */
export interface VectorSource {
  baseUrl: string
  model: string
  /** 用户要的维度。没设过为 undefined，沿用已有文件的维度；0 是清空过，用模型自己的维度。 */
  dimensions?: number
}

/** 规范化到接口根路径。空的查询串和片段也拒绝，避免拼接的路径落在地址参数里。 */
export function vectorSource(baseUrl: string, model: string, dimensions?: number): VectorSource | undefined {
  const url = parseEmbeddingUrl(baseUrl)
  if (!url) return
  const path = url.pathname.replace(/\/+$/, '')
  return { baseUrl: url.origin + (path || (isLoopbackHost(url.hostname) ? '/v1' : '')), model, dimensions }
}

/**
 * 同一记忆根可以配多个来源。换凭据、协商维度都不改文件名。
 * 没设过维度时只取地址和模型：文件名变了，用户已有的向量就要全部重算。
 */
export function vectorPath(dir: string, { baseUrl, model, dimensions }: VectorSource): string {
  const identity = dimensions === undefined ? [baseUrl, model] : [baseUrl, model, dimensions]
  const hash = createHash('sha256').update(JSON.stringify(identity)).digest('hex')
  return join(dir, `vectors-${hash.slice(0, 8)}.sqlite`)
}

/** 实测维度和请求方式分开保存，原生维度也可能恰好是请求值。 */
export interface EmbeddingMode {
  dimensions: number
  sendDimensions: boolean
}
