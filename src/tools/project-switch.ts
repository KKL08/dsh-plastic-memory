import { basename } from 'node:path'
import type { WorkspaceProject, WorkspaceProjects } from '../capabilities/workspace-projects.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { isInScope } from '../scope.ts'
import { isCompleteRead, resolveLiveFirst, type LocatedRecord } from '../storage/table.ts'
import type { MemoryStore } from '../store.ts'

/** 各项目在用的记忆，新的在前。读不出的文件不算；没有列出的项目当没有记忆。 */
export type ProjectMemories = ReadonlyMap<string, readonly MemoryRecord[]>
type BoundWorkspace = Extract<WorkspaceProject, { isBound: true }>

/** 工作区给人看的名字：标题，空的用它的主文件夹名。 */
export const workspaceName = (title: string, folder: string) => title.trim() || basename(folder) || folder

/** 从一个项目目录里读到的记录里挑出在用的，新的在前。 */
export function liveMemories(projectKey: string, located: Iterable<LocatedRecord>): MemoryRecord[] {
  return resolveLiveFirst([...located], { workspacePath: projectKey }).map(l => l.record)
    .filter(r => r.status === 'active' && isInScope(r, { kind: 'workspace', workspacePath: projectKey }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
}

/** 一个项目在用的记忆，和这次是不是读全了。没读全时条数只是下限，不能拿它当「没有记忆」。 */
async function readMemories(store: Pick<MemoryStore, 'readRaw'>, projectKey: string) {
  const read = await store.readRaw({ kind: 'workspace', workspacePath: projectKey })
  return { memories: liveMemories(projectKey, read.records), isComplete: isCompleteRead(read) }
}
type OwnMemories = Pick<Awaited<ReturnType<typeof readMemories>>, 'isComplete'> & { count: number }

/** 有记忆、没有登记着的工作区在用的项目。 */
function unlinked(workspaces: readonly WorkspaceProject[], memories: ProjectMemories) {
  const inUse = new Set(workspaces.map(w => w.projectKey))
  return [...memories].flatMap(([projectKey, found]) => (found.length === 0 || inUse.has(projectKey) ? [] : [{ projectKey, memories: found }]))
}

const isShared = (workspaces: readonly WorkspaceProject[], { projectKey }: BoundWorkspace) => workspaces.filter(w => w.projectKey === projectKey).length > 1

const hasUsed = ({ usedProjectKeys }: BoundWorkspace, projectKey: string) => usedProjectKeys.includes(projectKey)

/** 这个工作区能不能换用这个没人在用的项目：同一个文件夹上的，它以前用过的，或自己还没有记忆的（读全了才算没有）。 */
const canSwitch = (projects: Pick<WorkspaceProjects, 'isFromFolder'>, workspace: BoundWorkspace, projectKey: string, own: OwnMemories) =>
  projects.isFromFolder(projectKey, workspace.folder) || hasUsed(workspace, projectKey) || (own.isComplete && own.count === 0)

/** 要问用户换不换的一个工作区，和它的文件夹上留下的几份旧记忆。 */
export interface ProjectSwitchOffer {
  workspace: BoundWorkspace
  memoryCount: number
  isShared: boolean
  /** 最近更新过的在前，至少一份。 */
  candidates: Array<{ projectKey: string; memories: readonly MemoryRecord[] }>
}

/** 还没问过用户的工作区里，此刻仍有旧记忆可换的。 */
export function projectSwitchOffers(projects: Pick<WorkspaceProjects, 'isFromFolder'>, workspaces: readonly WorkspaceProject[], memories: ProjectMemories): ProjectSwitchOffer[] {
  return workspaces.flatMap(workspace => {
    if (!workspace.isBound || !workspace.isSwitchOffered) return []
    const candidates = unlinked(workspaces, memories).filter(p => projects.isFromFolder(p.projectKey, workspace.folder))
      .sort((a, b) => b.memories[0]!.updatedAt - a.memories[0]!.updatedAt)
    return candidates.length === 0 ? [] : [{ workspace, memoryCount: memories.get(workspace.projectKey)?.length ?? 0, isShared: isShared(workspaces, workspace), candidates }]
  })
}

export interface ProjectSwitchDeps {
  projects: WorkspaceProjects
  store: Pick<MemoryStore, 'readRaw' | 'listWorkspaceDirs'>
}

/** 没有工作区在用的项目，和每一份能换给哪些工作区。宿主不按工作区分记忆时为空。 */
export async function listUnlinkedProjects({ projects, store }: ProjectSwitchDeps) {
  const listed = await projects.listChecked()
  // 有对照读不出时说不准哪份没人在用：这次一份都不列
  if (listed === undefined || !listed.isComplete) return []
  const { workspaces } = listed
  const memories = new Map<string, MemoryRecord[]>()
  const dirs = await store.listWorkspaceDirs()
  // 目录核实不了的项目没读过，不能当成没有记忆
  const unreadable = new Set(dirs.unverifiedProjects?.map(p => p.workspacePath))
  for (const { workspacePath } of dirs.entries) {
    const read = await readMemories(store, workspacePath)
    memories.set(workspacePath, read.memories)
    if (!read.isComplete) unreadable.add(workspacePath)
  }
  return unlinked(workspaces, memories).map(project => ({
    projectKey: project.projectKey,
    memoryCount: project.memories.length,
    workspaces: workspaces.flatMap(workspace => {
      if (!workspace.isBound) return []
      const memoryCount = memories.get(workspace.projectKey)?.length ?? 0
      if (!canSwitch(projects, workspace, project.projectKey, { count: memoryCount, isComplete: !unreadable.has(workspace.projectKey) })) return []
      const { workspaceId, title, folder, projectKey } = workspace
      return [{
        workspaceId, title: workspaceName(title, folder), folder, projectKey, memoryCount,
        isSameFolder: projects.isFromFolder(project.projectKey, folder), hasUsed: hasUsed(workspace, project.projectKey), isShared: isShared(workspaces, workspace),
      }]
    }).sort((a, b) => Number(b.isSameFolder) - Number(a.isSameFolder) || Number(b.hasUsed) - Number(a.hasUsed)),
  }))
}

/** 换和不换的结果。stale：界面上的已经不是现状，什么都没动；unsupported：宿主不按工作区分记忆。 */
export type ProjectSwitchOutcome = 'done' | 'stale' | 'unsupported'

/** 换下来的那份项目，是不是还有别的工作区在用它，和这个工作区账上的对话。 */
export interface ReplacedProject { projectKey: string; isStillUsed: boolean; sessionIds: string[] }

/** 让一个工作区改用一份没人在用的项目记忆，换成了给出换下来的那份。要在写入段里调：核对和写对照之间不能插进别的写入。 */
export async function switchProject({ projects, store }: ProjectSwitchDeps, workspaceId: string, projectKey: string): Promise<ReplacedProject | Exclude<ProjectSwitchOutcome, 'done'> | 'unverified'> {
  const listed = await projects.listChecked()
  if (listed === undefined) return 'unsupported'
  // 有对照读不出：这份项目可能正被那个工作区用着，不换
  if (!listed.isComplete) return 'unverified'
  const { workspaces } = listed
  const workspace = workspaces.find(w => w.workspaceId === workspaceId)
  if (workspace?.isBound !== true) return 'stale'
  const isAvailable = !workspaces.some(w => w.projectKey === projectKey) && (await readMemories(store, projectKey)).memories.length > 0
  if (!isAvailable) return 'stale'
  const own = await readMemories(store, workspace.projectKey)
  if (!canSwitch(projects, workspace, projectKey, { count: own.memories.length, isComplete: own.isComplete })) return 'stale'
  const sessionIds = await projects.switchProject(workspaceId, projectKey)
  return { projectKey: workspace.projectKey, isStillUsed: isShared(workspaces, workspace), sessionIds }
}

/** 用户叉掉了「要不要换」，以后不再问。要在写入段里调。 */
export async function declineProjectSwitch(projects: WorkspaceProjects, workspaceId: string): Promise<ProjectSwitchOutcome> {
  const listed = await projects.listChecked()
  if (listed === undefined) return 'unsupported'
  const workspace = listed.workspaces.find(w => w.workspaceId === workspaceId)
  if (workspace?.isBound !== true || !workspace.isSwitchOffered) return 'stale'
  await projects.declineSwitch(workspaceId)
  return 'done'
}
