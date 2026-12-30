import type { ProjectAttribution, ProjectAttributor, SessionFacts } from '../../capabilities/project-attribution.ts'
import { delegationDepthOf, type DelegationHeader } from './cordis-session-reads.ts'
import { isDreamSession } from './dream-session.ts'
import type { WorkspaceBindingTable } from '../../storage/sidecar.ts'
import type { MemoryLogger } from '../../store.ts'
import type { KnownWorkspace, WorkspaceBindings } from './workspace-bindings.ts'
import type { DshWorkspaces } from './workspaces.ts'

export interface SessionAttributionDeps {
  workspaces: Pick<DshWorkspaces, 'ofSession' | 'isDreamDirectory'>
  bindings: Pick<WorkspaceBindings, 'keyOf' | 'folderOf'>
  /** 归属记录：一场对话记在哪个工作区的对照里。 */
  records: Pick<WorkspaceBindingTable, 'ownerOf'>
  /** 前几步都认不出时按目录认。 */
  ofDirectory: ProjectAttributor['ofDirectory']
  /** 按 id 读会话头，沿父对话往上走用；读不到为 undefined。 */
  headerOf(sessionId: string): Promise<DelegationHeader | undefined>
  /** 一场对话正在进行的这一轮已经定下的归属；不在这个进程里、这一轮已经结束的为 undefined。 */
  turnAttributionOf(sessionId: string): ProjectAttribution | undefined
  log: MemoryLogger
}

/**
 * DSH 上一场对话归哪个项目，依次试，认到就停：宿主的账、父对话（只对子 agent）、插件自己的归属记录、对话目录。
 * 父对话在本进程里有一轮正在进行、已经定下归属，就直接用它的：子 agent 存的待确认记忆要父对话接受，两边得是同一个键，哪怕对照刚换过。
 * 除此之外，前三步认到的是工作区，用它对照里的项目键，不管对话目录在哪、还在不在，并把这场对话记进它的归属记录；
 * 宿主不能按对话查工作区时没有第一步，其余照做、只读。
 * 按目录认的不查对照：这场对话只是在这个文件夹里，不能说它属于现在占着这个文件夹的工作区。
 */
export function createSessionAttribution({ workspaces, bindings, records, ofDirectory, headerOf, turnAttributionOf, log }: SessionAttributionDeps): ProjectAttributor['ofSession'] {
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

  async function located(projectKey: string, basis: ProjectAttribution['basis']): Promise<ProjectAttribution> {
    const currentDir = await bindings.folderOf(projectKey)
    return { projectKey, ...(currentDir === undefined ? {} : { currentDir }), basis, isProvisional: false }
  }

  /** 逐级往上，到根对话（深度 0，用户分叉出来的也算）为止；会话头读不到也停。 */
  async function byAncestors({ parentSessionId, delegationDepth }: SessionFacts, member: string): Promise<ProjectAttribution | undefined> {
    let ancestor = parentSessionId
    for (let hop = 0; hop < delegationDepth && ancestor !== undefined; hop++) {
      const turn = turnAttributionOf(ancestor)
      // 有这一轮的也照样查：查到工作区就把 member 记进它的归属记录
      const projectKey = await byAccount(ancestor, member) ?? await byRecord(ancestor, member)
      if (turn !== undefined) return turn.projectKey === undefined ? turn : { ...turn, basis: 'parent-session' }
      if (projectKey !== undefined) return located(projectKey, 'parent-session')
      const header = await headerOf(ancestor)
      if (header === undefined || delegationDepthOf({ header }) < 1) return undefined
      ancestor = header.parentSession
    }
    return undefined
  }

  async function identify(facts: SessionFacts): Promise<ProjectAttribution | undefined> {
    const { sessionId } = facts
    if (sessionId === undefined) return undefined
    const accountKey = await byAccount(sessionId, sessionId)
    if (accountKey !== undefined) return located(accountKey, 'host-membership')
    const ofParent = await byAncestors(facts, sessionId)
    if (ofParent !== undefined) return ofParent
    const recordKey = await byRecord(sessionId, sessionId)
    return recordKey === undefined ? undefined : located(recordKey, 'attribution-record')
  }

  return async facts => {
    if ((facts.sessionId !== undefined && isDreamSession(facts.sessionId)) || workspaces.isDreamDirectory(facts.cwd)) {
      return { basis: 'none', isProvisional: false }
    }
    const identified = await identify(facts)
    if (identified !== undefined) return identified
    const { projectKey, basis } = await ofDirectory(facts.cwd)
    return projectKey === undefined ? { basis, isProvisional: false } : located(projectKey, basis)
  }
}
