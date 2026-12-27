import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'

/**
 * 0.2.2 生成视图时清理已删项目的那一段，判断照发布版留一份，不引当前的 src/：当前的判断会变，已发布的不会。
 * 取自 src/gui/view-writer.ts 的 collectGlobalViews 和 src/storage/project-folder.ts；依赖改成参数，出错只记日志的那层去掉，出错就让测试失败。
 */
export interface Release022CleanupDeps {
  listing: { entries: ReadonlyArray<{ workspacePath: string }>; directoryNotes: ReadonlyArray<{ code: string }> }
  checkups: { removeMissingWorkspaces(isGone: (workspacePath: string) => Promise<boolean>): Promise<void> }
  autoCheckups: { removeMissingWorkspaces(isGone: (workspacePath: string) => Promise<boolean>): Promise<void> }
}

export async function release022ProjectCleanup({ listing, checkups, autoCheckups }: Release022CleanupDeps): Promise<void> {
  const notes = listing.directoryNotes
  const isListingComplete = !notes.some(n => n.code === 'marker-missing' || n.code === 'dir-unreadable')
  if (isListingComplete) {
    const present = new Set(listing.entries.map(e => e.workspacePath))
    const isGone = (workspacePath: string) => isWorkspaceGone(present, workspacePath)
    await checkups.removeMissingWorkspaces(isGone)
    await autoCheckups.removeMissingWorkspaces(isGone)
  }
}

async function isWorkspaceGone(listed: ReadonlySet<string>, workspacePath: string): Promise<boolean> {
  return !listed.has(workspacePath) && !(await isProjectFolderPresent(workspacePath))
}

async function isProjectFolderPresent(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOTDIR') return false
    if (code !== 'ENOENT') return true
  }
  try {
    await stat(dirname(path))
    return false
  } catch {
    return true
  }
}
