import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/**
 * 已发布的 0.2.2 包（开发依赖里的别名），用它自己的界面契约看旧版界面怎么读新版写的视图。
 * 只按文件路径加载它编译好的契约模块：入口要有宿主在跑才加载得起来。
 */
const require = createRequire(import.meta.url)
const releaseDir = dirname(require.resolve('dsh-plastic-memory-0.2.2/package.json'))

export interface Release022PendingContract {
  /** 它解析待处理视图用的 schema。 */
  pendingViewSchema: {
    safeParse(value: unknown): { success: boolean; data?: { items: unknown[] }; error?: { issues: Array<{ path: PropertyKey[] }> } }
  }
  /** 它的视图版本号。 */
  viewVersion: number
}

export async function loadRelease022PendingContract(): Promise<Release022PendingContract> {
  const url = pathToFileURL(join(releaseDir, 'lib', 'gui', 'contract.js')).href
  const mod = await import(url) as { pendingViewSchema: Release022PendingContract['pendingViewSchema']; GUI_VIEW_VERSION: number }
  return { pendingViewSchema: mod.pendingViewSchema, viewVersion: mod.GUI_VIEW_VERSION }
}
