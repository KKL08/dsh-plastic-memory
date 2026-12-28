import type { MemoryCommandResult } from './contract.ts'
import { declineProjectSwitch, listUnlinkedProjects, switchProject } from '../tools/project-switch.ts'
import { type CommandContext, type CommandOf, type MemoryCommandDeps, fail } from './commands-shared.ts'

const UNSUPPORTED = '这个版本的 DeepSeek Harness 不按工作区分项目记忆'

/** 没有工作区在用的项目，和每一份能换给哪些工作区。 */
export async function unlinkedProjects({ workspaceProjects: projects, store }: MemoryCommandDeps, { cmd }: CommandOf<'list-unlinked-projects'>): Promise<MemoryCommandResult> {
  return { ok: true, cmd, unlinkedProjects: projects === undefined ? [] : await listUnlinkedProjects({ projects, store }) }
}

/** 改工作区用哪份项目记忆的命令。 */
export function workspaceCommands({ deps: { workspaceProjects: projects, store, onProjectReplaced }, cmd }: CommandContext) {
  return {
    async switchProject({ workspaceId, projectKey }: CommandOf<'switch-project'>): Promise<MemoryCommandResult> {
      const replaced = projects === undefined ? 'unsupported' : await switchProject({ projects, store }, workspaceId, projectKey)
      if (replaced === 'unsupported') return fail(cmd, 'failed', UNSUPPORTED)
      if (replaced === 'unverified') return fail(cmd, 'failed', '有工作区的记录读不出，没有切换')
      if (replaced === 'stale') return fail(cmd, 'stale', '这份记忆或这个工作区刚变过，没有切换')
      if (!replaced.isStillUsed) onProjectReplaced?.(replaced.projectKey, projectKey, replaced.sessionIds)
      return { ok: true, cmd }
    },
    async dismissSwitch({ workspaceId }: CommandOf<'dismiss-project-switch'>): Promise<MemoryCommandResult> {
      const outcome = projects === undefined ? 'unsupported' : await declineProjectSwitch(projects, workspaceId)
      if (outcome === 'unsupported') return fail(cmd, 'failed', UNSUPPORTED)
      return outcome === 'done' ? { ok: true, cmd } : fail(cmd, 'not-found', '这条提醒已经处理过')
    },
  }
}
