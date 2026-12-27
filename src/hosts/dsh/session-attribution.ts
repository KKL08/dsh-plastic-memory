import type { ProjectAttribution, ProjectAttributor, SessionFacts } from '../../capabilities/project-attribution.ts'
import { delegationDepthOf, type DelegationHeader } from '../../cordis-session-reads.ts'
import type { WorkspaceBindingTable } from '../../storage/sidecar.ts'
import type { MemoryLogger } from '../../store.ts'
import type { KnownWorkspace, WorkspaceBindings } from './workspace-bindings.ts'
import type { DshWorkspaces } from './workspaces.ts'

export interface SessionAttributionDeps {
  workspaces: Pick<DshWorkspaces, 'ofSession'>
  bindings: Pick<WorkspaceBindings, 'keyOf' | 'folderOf'>
  /** 归属记录：一场对话记在哪个工作区的对照里。 */
  records: Pick<WorkspaceBindingTable, 'ownerOf'>
  /** 前几步都认不出时按目录认。 */
  ofDirectory: ProjectAttributor['ofDirectory']
  /** 按 id 读会话头，沿父对话往上走用；读不到为 undefined。 */
  headerOf(sessionId: string): Promise<DelegationHeader | undefined>
  log: MemoryLogger
}

/**
 * DSH 上一场对话归哪个项目，依次试，认到就停：宿主的账、父对话（只对子 agent）、插件自己的归属记录、对话目录。
 * 前三步认到的是工作区，用它对照里的项目键，不管对话目录在哪、还在不在，并把这场对话记进它的归属记录；
 * 宿主不能按对话查工作区时没有第一步，其余照做、只读。
 * 按目录认的不查对照：这场对话只是在这个文件夹里，不能说它属于现在占着这个文件夹的工作区。
 */
export function createSessionAttribution({ workspaces, bindings, records, ofDirectory, headerOf, log }: SessionAttributionDeps): ProjectAttributor['ofSession'] {
  /** 工作区用的项目键，顺带把 member 记成属于它的对话。选键时出错退到主文件夹的路径：不能让整场对话落成没有项目。 */
  async function keyOf(workspace: KnownWorkspace, member: string): Promise<string | undefined> {
    try {
      return await bindings.keyOf({ ...workspace, sessionIds: [...workspace.sessionIds, member] })
    } catch (err) {
      log.warn(`[plastic-memory] 工作区 ${workspace.id} 用哪个项目键没查成，这次用主文件夹的路径`, err)
      return workspace.mainDirectory
    }
  }

  async function byAccount(sessionId: string, member: string): Promise<string | undefined> {
    let workspace: KnownWorkspace | undefined
    try {
      workspace = workspaces.ofSession(sessionId)
    } catch {
      // 宿主查不了就当没查到，后面几步还可能认得出
    }
    return workspace && keyOf(workspace, member)
  }

  /** 记录里的工作区可能已经从宿主删掉，手里只有它的 id。 */
  async function byRecord(sessionId: string, member: string): Promise<string | undefined> {
    const id = await records.ownerOf(sessionId)
    return id === undefined ? undefined : keyOf({ id, mainDirectory: undefined, sessionIds: [] }, member)
  }

  /** 逐级往上，到根对话（深度 0，用户分叉出来的也算）为止；会话头读不到也停。 */
  async function byAncestors({ parentSessionId, delegationDepth }: SessionFacts, member: string): Promise<string | undefined> {
    let ancestor = parentSessionId
    for (let hop = 0; hop < delegationDepth && ancestor !== undefined; hop++) {
      const projectKey = await byAccount(ancestor, member) ?? await byRecord(ancestor, member)
      if (projectKey !== undefined) return projectKey
      const header = await headerOf(ancestor)
      if (header === undefined || delegationDepthOf({ header }) < 1) return undefined
      ancestor = header.parentSession
    }
    return undefined
  }

  async function identify(facts: SessionFacts): Promise<Pick<ProjectAttribution, 'projectKey' | 'basis'>> {
    const { sessionId, cwd } = facts
    if (sessionId !== undefined) {
      const steps = [
        ['host-membership', () => byAccount(sessionId, sessionId)],
        ['parent-session', () => byAncestors(facts, sessionId)],
        ['attribution-record', () => byRecord(sessionId, sessionId)],
      ] as const
      for (const [basis, find] of steps) {
        const projectKey = await find()
        if (projectKey !== undefined) return { projectKey, basis }
      }
    }
    return ofDirectory(cwd)
  }

  return async facts => {
    const { projectKey, basis } = await identify(facts)
    const currentDir = projectKey === undefined ? undefined : await bindings.folderOf(projectKey)
    return {
      ...(projectKey === undefined ? {} : { projectKey }),
      ...(currentDir === undefined ? {} : { currentDir }),
      basis, isProvisional: false,
    }
  }
}
