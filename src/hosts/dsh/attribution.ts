import type { ProjectAttribution, ProjectAttributor } from '../../capabilities/project-attribution.ts'
import { resolveWorkspacePath } from '../../runtime.ts'

/** DSH 上认项目的两种问法（项目现在的文件夹由工作区对照答）：只看目录，逐级向上找宿主登记的工作区，找不到就归目录本身。ctx 只用来现取宿主的工作区登记表。 */
export function createDshAttributor(ctx: { get(name: string): unknown }): Omit<ProjectAttributor, 'folderOf'> {
  const ofDirectory = async (dir: string | undefined): Promise<ProjectAttribution> => {
    let isRegistered = false
    const path = await resolveWorkspacePath(ctx, dir, () => { isRegistered = true })
    if (path === undefined) return { basis: 'none', isProvisional: false }
    return { projectKey: path, currentDir: path, basis: isRegistered ? 'primary-folder' : 'session-folder', isProvisional: false }
  }
  return { ofDirectory, ofSession: ({ cwd }) => ofDirectory(cwd) }
}
