import { stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { WorkspaceBindingTable } from './sidecar.ts'
import { errnoCode } from './state-files.ts'

/** 一个项目是不是真的删掉了；listed 是这次目录清单里的项目。装配建一个，各处清理都用它。 */
export type ProjectGoneCheck = (listed: ReadonlySet<string>, projectKey: string) => Promise<boolean>

/**
 * 记忆根下没有它的目录、它现在的文件夹判为不在、也没有工作区对照占着它，才算删掉：键是当初的路径，项目搬走后不跟着变，
 * 所以看 folderOf 答的文件夹，答不出就按还在算。占着它的工作区在这个宿主里查不查得到都一样。
 * 有对照读不出时，不知道它占着哪个项目，这一次都按还在算：清掉的设置和记录找不回来。
 */
export function createProjectGoneCheck(bindings: Pick<WorkspaceBindingTable, 'listChecked'>, folderOf: ProjectAttributor['folderOf']): ProjectGoneCheck {
  return async (listed, projectKey) => {
    if (listed.has(projectKey)) return false
    const folder = await folderOf(projectKey)
    if (folder === undefined || await isProjectFolderPresent(folder)) return false
    const { entries, isComplete } = await bindings.listChecked()
    return isComplete && !entries.some(([, row]) => row.projectKey === projectKey)
  }
}

/**
 * 项目真正删掉了：这次的目录清单里没有它（记忆根下没有它的目录），项目文件夹本身也判为不在。拿键当文件夹，不看工作区对照。
 * 体检记录、自动体检设置、语义缓存的清理共用这一个口径；还没有自己记忆的项目（项目文件夹还在）不算。
 */
export async function isWorkspaceGone(listed: ReadonlySet<string>, workspacePath: string): Promise<boolean> {
  return !listed.has(workspacePath) && !(await isProjectFolderPresent(workspacePath))
}

/** 项目文件夹还在：拿不准的都按还在算。 */
async function isProjectFolderPresent(path: string): Promise<boolean> {
  return await folderPresence(path) !== 'gone'
}

/**
 * 一个文件夹在不在：
 * - present：是目录；没权限之类读不了的，拿不准，也按在算；
 * - gone：路径还在但不是目录、或上级路径是普通文件（ENOTDIR）；或者不存在（ENOENT）、上级文件夹在；
 * - unmounted：不存在，上级也不在，可能是外接盘、网络卷没挂载，和真的删掉了分不清。
 */
export async function folderPresence(path: string): Promise<'present' | 'gone' | 'unmounted'> {
  try {
    return (await stat(path)).isDirectory() ? 'present' : 'gone'
  } catch (err) {
    const code = errnoCode(err)
    if (code === 'ENOTDIR') return 'gone'
    if (code !== 'ENOENT') return 'present'
  }
  try {
    await stat(dirname(path))
    return 'gone'
  } catch {
    return 'unmounted'
  }
}
