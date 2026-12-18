import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vi } from 'vitest'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { memoryFingerprint } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { VectorStore } from '../../src/vector/store.ts'
import { record } from './record.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'

/** 手改文件绕过写入管线，项目目录用真实标记参与对账。 */
export async function writeMemoryFile(root: string, r: MemoryRecord) {
  const dir = join(root, r.scope === 'global' ? GLOBAL_DIR : workspaceDirName(r.workspacePath!))
  await mkdir(dir, { recursive: true })
  if (r.scope === 'workspace') await writeFile(join(dir, WORKSPACE_MARKER), r.workspacePath!)
  const path = join(dir, r.id + '.md')
  await writeFile(path, encodeRecord(r, {}))
  return path
}

/** 原生超时信号有自己的时钟，让它和检索计时器一起推进。用完恢复计时器和替身。 */
export function useVectorClock(now: number) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now })
  return vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('超时', 'TimeoutError')), ms)
    return controller.signal
  })
}

/** 同分向量使结果只取决于放行范围和消息顺序，响应条数按实际请求生成。 */
export async function equalEmbeddings(_url: Parameters<typeof fetch>[0], init?: RequestInit) {
  const input: string[] = JSON.parse(String(init!.body)).input
  return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
}

/** 三份不同类型、没有共同词的记忆，每批放得下两份。只给首尾两份写入同向向量。 */
export function checkupVectorFixture(dir: string) {
  const records = ['knowledge', 'preference', 'profile'].map((type, i) => {
    const name = ['alpha', 'bravo', 'charlie'][i]
    return record({ id: 'mem_' + name, name, type, summary: name, source: undefined, content: '甲乙丙'[i].repeat(21_000) })
  })
  const source = { enabled: true, baseUrl: 'https://embed.test', model: 'test' }
  const vectors = new VectorLayer(dir, async () => undefined)
  function seed() {
    const store = new VectorStore(dir, source)
    store.setMode({ dimensions: 2, sendDimensions: false })
    const pair = [records[0], records[2]]
    store.write(pair.map(r => ({ kind: 'memory', copyKey: memberCopyKey(r), key: memoryFingerprint(r) })), pair.map(() => new Float32Array([1, 0])))
    store.close()
  }
  return { records, source, vectors, seed }
}
