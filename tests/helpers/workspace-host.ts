import { realpathSync } from 'node:fs'
import { basename } from 'node:path'

/**
 * 假宿主的三种形态，插件一侧看到的登记表各不相同：
 * - 0.4.0：能按对话查工作区；工作区不带路径，主文件夹经环境取。
 * - legacy：0.4.0 之前。工作区带路径，没有环境，不能按对话查。
 * - unmounted：入口没挂登记表（命令行、ACP）。
 */
export type WorkspaceHostShape = '0.4.0' | 'legacy' | 'unmounted'

/** 宿主存的是解析过软链接的路径，查的时候也先解析。真宿主拒绝不存在的目录；这里放行，原样用，方便用例写假路径。 */
function canonical(path: string): string {
  try { return realpathSync(path) } catch { return path }
}

interface StoredWorkspace { id: string; title: string; environmentId: string; mainDirectory: string; sessionIds: string[] }

/** 登记表是带 this 的类，和宿主一样：把方法摘下来单独调会出错。每次查都给新的对象，拿在手里的不跟着变。 */
class LegacyRegistry {
  private readonly workspaces: StoredWorkspace[]
  constructor(workspaces: StoredWorkspace[]) { this.workspaces = workspaces }
  list() {
    return this.workspaces.map(({ id, title, mainDirectory, sessionIds }) => ({ id, title, path: mainDirectory, sessionIds: [...sessionIds] }))
  }
  async resolveByPath(path: string) { return this.list().find(workspace => workspace.path === canonical(path)) }
}

class Registry040 {
  private readonly workspaces: StoredWorkspace[]
  readonly environments: Environments
  constructor(workspaces: StoredWorkspace[]) {
    this.workspaces = workspaces
    this.environments = new Environments(workspaces)
  }
  list() {
    return this.workspaces.map(({ id, title, environmentId, sessionIds }) => ({ id, title, defaultEnvironmentId: environmentId, sessionIds: [...sessionIds] }))
  }
  resolveBySession(sessionId: string) { return this.list().find(workspace => workspace.sessionIds.includes(sessionId)) }
  async resolveByPath(path: string) {
    return this.list().find(workspace => this.environments.mainDirectory(workspace.defaultEnvironmentId) === canonical(path))
  }
}

class Environments {
  private readonly workspaces: StoredWorkspace[]
  constructor(workspaces: StoredWorkspace[]) { this.workspaces = workspaces }
  mainDirectory(environmentId: string): string {
    const owner = this.workspaces.find(workspace => workspace.environmentId === environmentId)
    if (owner === undefined) throw new Error(`没有环境 ${environmentId}`)
    return owner.mainDirectory
  }
}

/** 假宿主：用户在宿主里能做的动作，加上插件拿到的 ctx。 */
export interface FakeWorkspaceHost {
  /** 只挂工作区登记表；要别的服务时由用例把 get 接到自己的 ctx 上。 */
  readonly ctx: { get(name: string): unknown }
  /** 建工作区，返回它的 id（前 8 位各不相同）；这个主文件夹已有工作区时返回已有的。标题缺省是文件夹名。 */
  createWorkspace(mainDirectory: string, title?: string): string
  /** 删工作区，它的账一并删；对话还在，只是不在任何账上。 */
  deleteWorkspace(id: string): void
  /** 换主文件夹；旧宿主的工作区路径建后不变，这个形态上调用会抛错。 */
  moveMainDirectory(id: string, mainDirectory: string): void
  /** 建对话，还不挂到任何工作区上（宿主也是先建对话、后挂账）。 */
  createSession(sessionId: string): void
  /** 把建好的对话挂到工作区上，排在最前；没建过的、已在别的工作区账上的都拒绝。 */
  attachSession(workspaceId: string, sessionId: string): void
}

/**
 * 内存里的工作区登记和会话账，按形态给出宿主的登记表。
 * 工作区 id 的序号从 idsFrom 起（缺省 1）。真宿主的 id 是随机的；一个用例里起两个假宿主时，给第二个传别的数，两边的 id 才不会相同。
 */
export function fakeWorkspaceHost(shape: WorkspaceHostShape, { idsFrom = 1 }: { idsFrom?: number } = {}): FakeWorkspaceHost {
  const workspaces: StoredWorkspace[] = []
  const sessions = new Set<string>()
  const registry = { '0.4.0': new Registry040(workspaces), legacy: new LegacyRegistry(workspaces), unmounted: undefined }[shape]
  let next = idsFrom
  const find = (id: string): StoredWorkspace => {
    const workspace = workspaces.find(w => w.id === id)
    if (workspace === undefined) throw new Error(`没有工作区 ${id}`)
    return workspace
  }
  return {
    ctx: { get: name => (name === 'workspaceRegistry' ? registry : undefined) },
    createWorkspace(given, title = basename(given)) {
      const mainDirectory = canonical(given)
      const existing = workspaces.find(w => w.mainDirectory === mainDirectory)
      if (existing !== undefined) return existing.id
      const serial = String(next++).padStart(8, '0')
      const id = `${serial}-0000-4000-8000-000000000000`
      workspaces.unshift({ id, title, environmentId: `env-${serial}`, mainDirectory, sessionIds: [] })
      return id
    },
    deleteWorkspace(id) {
      workspaces.splice(workspaces.indexOf(find(id)), 1)
    },
    moveMainDirectory(id, mainDirectory) {
      if (shape === 'legacy') throw new Error('旧宿主的工作区换不了主文件夹')
      find(id).mainDirectory = canonical(mainDirectory)
    },
    createSession(sessionId) {
      sessions.add(sessionId)
    },
    attachSession(workspaceId, sessionId) {
      if (!sessions.has(sessionId)) throw new Error(`没有对话 ${sessionId}`)
      const owner = workspaces.find(w => w.sessionIds.includes(sessionId))
      if (owner !== undefined && owner.id !== workspaceId) throw new Error(`对话 ${sessionId} 已在工作区 ${owner.id} 的账上`)
      if (owner === undefined) find(workspaceId).sessionIds.unshift(sessionId)
    },
  }
}
