import { basename } from 'node:path'
import type { WorkspaceProject } from '../capabilities/workspace-projects.ts'
import { folderPresence } from '../storage/project-folder.ts'
import { workspaceName, type ProjectMemories } from '../tools/project-switch.ts'
import { withoutForkSuffix, type ProjectName } from './contract.ts'

/** 项目当初的文件夹：键本身，另起的键去掉后缀。真有文件夹叫这样的名字时键就是文件夹。 */
async function originalFolder(projectKey: string): Promise<string> {
  const folder = withoutForkSuffix(projectKey)
  return folder === projectKey || await folderPresence(projectKey) === 'present' ? projectKey : folder
}

/** 上级目录从近到远逐级加长：`/work/company/api` 是 company、work/company、/work/company。 */
function parentPaths(folder: string): string[] {
  const parents = folder.split(/[\\/]/).slice(0, -1)
  return parents.map((_, i) => parents.slice(-1 - i).join('/')).filter(path => path !== '')
}

/** 家目录写成 ~：上级目录要显示出来，家目录的名字是用户名。 */
function withTilde(folder: string, homeDir: string | undefined): string {
  if (homeDir === undefined || !folder.startsWith(homeDir)) return folder
  const rest = folder.slice(homeDir.length)
  return rest === '' || /^[\\/]/.test(rest) ? `~${rest}` : folder
}

/** 能和同名项目的文件夹都区分开的最短上级目录；都在同一个上级目录里时用文件夹自己的名字。 */
function hintOf(folder: string, others: readonly string[]): string | undefined {
  const isUnique = (own: string, of: (folder: string) => readonly string[]) => !others.some(other => of(other).includes(own))
  return parentPaths(folder).find(path => isUnique(path, parentPaths)) ?? [basename(folder)].find(name => isUnique(name, other => [basename(other)]))
}

/**
 * 各项目在界面上的名字：恰好一个工作区在用的写工作区的标题，其余写文件夹名。memories 是有记忆目录的全部项目。
 * homeDir 是用户的家目录，上级目录里写成 ~；不给就照写。
 * workspaces 为 undefined（宿主不按工作区分项目记忆、或这次没列出来）时都写文件夹名，不标未关联，也不带同名时的上级目录。
 */
export async function projectNames(workspaces: readonly WorkspaceProject[] | undefined, memories: ProjectMemories, homeDir?: string): Promise<ProjectName[]> {
  const inUse = (workspaces ?? []).flatMap(({ projectKey }) => (projectKey === undefined ? [] : [projectKey]))
  const projects = await Promise.all([...new Set([...memories.keys(), ...inUse])].sort().map(async (projectKey): Promise<ProjectName> => {
    const original = await originalFolder(projectKey)
    const users = (workspaces ?? []).filter(w => w.projectKey === projectKey)
      .map(w => ({ title: w.title, folder: w.isBound ? w.folder : original }))
      .map(({ title, folder }) => ({ name: workspaceName(title, folder), folder }))
    if (users.length === 1) return { projectKey, ...users[0]! }
    const named = { projectKey, name: workspaceName('', original), folder: original }
    if (users.length > 1) return { ...named, sharedBy: users.map(u => u.name) }
    if (workspaces === undefined) return named
    const updatedAt = memories.get(projectKey)?.[0]?.updatedAt
    return { ...named, isUnlinked: true, ...(updatedAt === undefined ? {} : { updatedAt }) }
  }))
  if (workspaces === undefined) return projects
  // 没人用、也没有在用的记忆的（换走之后留下的空目录）界面不列，不和它比
  const listed = projects.filter(p => p.isUnlinked === undefined || p.updatedAt !== undefined)
  return projects.map((project) => {
    const others = listed.filter(p => p.name === project.name && p.folder !== project.folder).map(p => withTilde(p.folder, homeDir))
    const hint = others.length === 0 ? undefined : hintOf(withTilde(project.folder, homeDir), others)
    return hint === undefined ? project : { ...project, hint }
  })
}
