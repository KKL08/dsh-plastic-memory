import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executePromote, type PromoteTarget, type PromoteDeps } from './promote.ts'
import { toDshTool } from './dsh-tool.ts'
import { defineMemoryTool } from './tool-definition.ts'
import { ALLOW_CROSS_WORKSPACE_PARAM, type GovernanceContext } from './workspace-gate.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'

export interface PromoteToolDeps extends PromoteDeps {
  defaultTarget: PromoteTarget
  host: ContextHost<GovernanceContext>
}

interface PromoteToolArgs {
  ids: string[]
  target?: PromoteTarget
  dismiss?: boolean
  allowCrossWorkspace?: boolean
}

/**
 * memory_promote 的定义：纯执行——把用户已确认的候选提升到 global / AGENTS.md。
 * 确认必须由模型先调 ask_user_question 完成（真机限制：ctx.userQuestions.ask 在工具内部调用
 * 会被 web 会话拒绝 "requires an agent-owned session"，而模型自己调 ask_user_question 允许）。
 * 故 global 写入的"用户确认"这道闸放在模型调本工具之前，本工具只落地已确认的 ids。
 */
export function promoteDefinition(deps: PromoteToolDeps) {
  return defineMemoryTool({
    name: 'memory_promote',
    isGated: true,
    description: '把项目记忆提升到全局。用户点名要提升的记忆直接提升；提升建议里的候选，调用前先用 ask_user_question 让用户勾选，'
      + '只把用户勾选的 id 传进 ids。'
      + 'ids 取 memory_scan / memory_health 的提升建议，或用户点名的记忆。'
      + '向用户发起确认前，可先用 memory_source 回查候选的出生语境，确认当时确实是跨项目通用的表述。'
      + '用户明确表示不想提升的候选用 dismiss，之后治理不再提示这些记忆；用户已表态的不要反复追问。',
    parameters: {
      ids: { type: 'array', items: { type: 'string' }, required: true, description: '用户确认要提升、或明确拒绝提升的候选记忆 id' },
      target: { type: 'string', enum: ['global', 'agents-md'], description: 'global=插件全局记忆；agents-md=写入 ~/.dsh/AGENTS.md 交由用户统一维护；不传时按用户设置，出厂是 global' },
      dismiss: { type: 'boolean', description: 'true=用户明确不想提升，只清除这些候选的提升标记、记忆留在项目内，忽略 target' },
      allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
    },
    execute: async (args: PromoteToolArgs, call) => {
      const target: PromoteTarget = args.target ?? deps.defaultTarget
      const context = await deps.host.contextOf(call)
      return executePromote({ confirmedIds: args.ids, target, dismiss: args.dismiss, allowCrossWorkspace: args.allowCrossWorkspace }, context, deps, { reviewedBy: 'main' })
    },
    render: result => result.message,
  })
}

/** memory_promote 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createPromoteTool(deps: PromoteToolDeps): ToolDefinition {
  return toDshTool(promoteDefinition(deps))
}
