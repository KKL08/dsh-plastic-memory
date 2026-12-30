import { existsSync, realpathSync } from 'node:fs'
import { basename, join } from 'node:path'

/** 宿主登记的一个工作区，是查的那一刻的样子；要现在的主文件夹和账就再查一次。 */
export interface DshWorkspace {
  /** 换主文件夹不变；删掉再建是新的。 */
  id: string
  title: string
  /** 主文件夹；宿主没给时为 undefined。换得掉，不当项目键用。 */
  mainDirectory: string | undefined
  /** 挂在它账上的对话；宿主没给时为空。 */
  sessionIds: readonly string[]
}

/** 宿主的工作区登记，每次现读。登记表按成员在不在判断能做什么；读它抛错时照常抛出，由调用方处理。 */
export interface DshWorkspaces {
  /** 宿主能不能按对话查工作区。 */
  tracksSessions(): boolean
  /** 这场对话挂在哪个工作区上；没挂、宿主不能按对话查时为 undefined。 */
  ofSession(sessionId: string): DshWorkspace | undefined
  /** 是否是这份记忆库的梦境目录。宿主登记的主目录已经解析过软链接。 */
  isDreamDirectory(directory: string | undefined): boolean
  /** 除梦境目录以外的工作区；宿主没有登记表时为 undefined，和一个都没登记（空数组）是两回事。 */
  list(): DshWorkspace[] | undefined
}

/**
 * 插件读的几个成员（宿主形状的子集），各版本宿主给的不一样，所以都是可选。
 * 0.4.0 起工作区带 defaultEnvironmentId、不带 path，之前反过来。
 */
interface HostWorkspace { id: string; title: string; defaultEnvironmentId?: string; path?: string; sessionIds?: readonly string[] }
interface HostRegistry {
  list?(): readonly HostWorkspace[]
  resolveBySession?(sessionId: string): HostWorkspace | undefined
  environments?: { mainDirectory?(environmentId: string): string }
}

/** DSH 上的工作区登记来源。ctx 只用来现取宿主的工作区登记表：它可能比插件晚挂上，命令行和 ACP 的入口没有。 */
export function createDshWorkspaces(ctx: { get(name: string): unknown }, localStateDir?: string): DshWorkspaces {
  const dreamDirectory = localStateDir === undefined ? undefined : join(localStateDir, 'dreams-workspace')
  const isDreamDirectory = (directory: string | undefined) => {
    if (directory === undefined || dreamDirectory === undefined) return false
    // 梦境第一次运行才建目录。只在同名时查真实路径，普通对话认归属不用读盘。
    return directory === dreamDirectory || (basename(directory) === basename(dreamDirectory)
      && existsSync(dreamDirectory) && realpathSync.native(dreamDirectory) === directory)
  }
  const lookup = () => ctx.get('workspaceRegistry') as HostRegistry | undefined
  const mainDirectoryOf = ({ environments }: HostRegistry, { defaultEnvironmentId, path }: HostWorkspace): string | undefined =>
    environments?.mainDirectory === undefined || defaultEnvironmentId === undefined ? path : environments.mainDirectory(defaultEnvironmentId)
  const read = (registry: HostRegistry, workspace: HostWorkspace): DshWorkspace => ({
    id: workspace.id,
    title: workspace.title,
    mainDirectory: mainDirectoryOf(registry, workspace),
    sessionIds: workspace.sessionIds ?? [],
  })
  return {
    isDreamDirectory,
    tracksSessions: () => lookup()?.resolveBySession !== undefined,
    ofSession(sessionId) {
      const registry = lookup()
      const workspace = registry?.resolveBySession?.(sessionId)
      return registry && workspace && read(registry, workspace)
    },
    list() {
      const registry = lookup()
      return registry?.list?.().map(workspace => read(registry, workspace)).filter(workspace => !isDreamDirectory(workspace.mainDirectory))
    },
  }
}
