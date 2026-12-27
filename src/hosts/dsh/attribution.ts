import type { ProjectAttribution, ProjectAttributor } from '../../capabilities/project-attribution.ts'
import { resolveWorkspacePath } from '../../runtime.ts'
import type { WorkspaceBindingTable } from '../../storage/sidecar.ts'
import type { WorkspaceBindings } from './workspace-bindings.ts'
import type { DshWorkspaces } from './workspaces.ts'

/** 只看目录认项目：逐级向上找宿主登记的工作区，找不到就归目录本身。ctx 只用来现取宿主的工作区登记表。 */
export function createDshAttributor(ctx: { get(name: string): unknown }): Pick<ProjectAttributor, 'ofDirectory'> {
  const ofDirectory = async (dir: string | undefined): Promise<ProjectAttribution> => {
    let isRegistered = false
    const path = await resolveWorkspacePath(ctx, dir, () => { isRegistered = true })
    if (path === undefined) return { basis: 'none', isProvisional: false }
    return { projectKey: path, currentDir: path, basis: isRegistered ? 'primary-folder' : 'session-folder', isProvisional: false }
  }
  return { ofDirectory }
}

/**
 * 一个文件夹上现在是哪个项目：和 ofDirectory 走同一条路找工作区，找到后用它对照里的键（没有对照就建）。
 * 给的值本身就是登记着的工作区对照里的键时原样返回：那个工作区可能搬走了、还没存过记忆，这个路径上现在是别的项目。
 * 宿主不建对照时工作区的键就是它的路径，给什么返回什么，不往上找。
 */
export function createProjectLookup(ctx: { get(name: string): unknown }, { workspaces, bindings, table }: {
  workspaces: Pick<DshWorkspaces, 'tracksSessions' | 'list'>; bindings: Pick<WorkspaceBindings, 'keyOf'>; table: Pick<WorkspaceBindingTable, 'list'>
}): ProjectAttributor['projectAt'] {
  return async folder => {
    if (!workspaces.tracksSessions()) return folder
    const registered = new Set(workspaces.list()?.map(w => w.id))
    if ((await table.list()).some(([id, row]) => row.projectKey === folder && registered.has(id))) return folder
    let id: string | undefined
    const path = await resolveWorkspacePath(ctx, folder, workspace => { id = workspace.id })
    const projectKey = id === undefined ? path : await bindings.keyOf({ id, mainDirectory: path, sessionIds: [] })
    return projectKey ?? folder
  }
}
