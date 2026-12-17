import { createHash } from 'node:crypto'
import { join } from 'node:path'

/** 启动时就能确定的来源。实测维度只在库内参与身份比对。 */
export interface VectorSource {
  baseUrl: string
  model: string
}

/** 规范化到接口根路径。空的查询串和片段也拒绝，避免拼接的路径落在地址参数里。 */
export function vectorSource(baseUrl: string, model: string): VectorSource | undefined {
  const url = URL.parse(baseUrl)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(baseUrl)) return
  // 跟宿主直连的口径一致。地址解析后，映射的 IPv4 回环地址以十六进制表示。
  const host = url.hostname.replace(/\.$/, '')
  const loopback = host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === '[::1]' || host === '[::]' || host === '0.0.0.0' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(host)
  const path = url.pathname.replace(/\/+$/, '')
  return { baseUrl: url.origin + (path || (loopback ? '/v1' : '')), model }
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
