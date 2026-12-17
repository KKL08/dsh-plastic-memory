import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { isLoopbackHost, parseEmbeddingUrl } from '../gui/contract.ts'

/** 启动时就能确定的来源。实测维度只在库内参与身份比对。 */
export interface VectorSource {
  baseUrl: string
  model: string
}

/** 规范化到接口根路径。空的查询串和片段也拒绝，避免拼接的路径落在地址参数里。 */
export function vectorSource(baseUrl: string, model: string): VectorSource | undefined {
  const url = parseEmbeddingUrl(baseUrl)
  if (!url) return
  const path = url.pathname.replace(/\/+$/, '')
  return { baseUrl: url.origin + (path || (isLoopbackHost(url.hostname) ? '/v1' : '')), model }
}

/** 同一记忆根可以配多个来源。换凭据、协商维度都不改文件名。 */
export function vectorPath(dir: string, { baseUrl, model }: VectorSource): string {
  const hash = createHash('sha256').update(JSON.stringify([baseUrl, model])).digest('hex')
  return join(dir, `vectors-${hash.slice(0, 8)}.sqlite`)
}

/** 实测维度和请求方式分开保存，原生维度也可能恰好是请求值。 */
export interface EmbeddingMode {
  dimensions: number
  sendDimensions: boolean
}
