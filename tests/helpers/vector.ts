import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { vi } from 'vitest'
import type { MemoryRecord } from '../../src/record-schema.ts'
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
