import type { ProjectAttribution, ProjectAttributor } from '../../capabilities/project-attribution.ts'
import { resolveWorkspacePath } from '../../runtime.ts'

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
