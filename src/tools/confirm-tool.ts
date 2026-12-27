import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeConfirm, type ConfirmToolDeps } from './confirm.ts'
import { toDshTool } from './dsh-tool.ts'
import { defineMemoryTool } from './tool-definition.ts'
import { ALLOW_CROSS_WORKSPACE_PARAM, type GovernanceContext } from './workspace-gate.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'
import { VERDICTS_BY_KIND } from '../governance/schema.ts'

export interface ConfirmToolBindingDeps extends ConfirmToolDeps {
  host: ContextHost<GovernanceContext>
}

/** memoryIds 参数说明。 */
export const MEMORY_IDS_PARAM_DESCRIPTION = 'accept-subagent 时一次接受一批的 id，和 memoryId 只给一个。'

/**
 * memory_confirm 的定义，执行逻辑在 confirm.ts。
 * 说明里的裁决对照表要和 VERDICTS_BY_KIND 一致，改任何一边都由说明文字的测试拦住。
 */
export function confirmDefinition(deps: ConfirmToolBindingDeps) {
  return defineMemoryTool({
    name: 'memory_confirm',
    isGated: true,
    description: [
      '处理记忆的确认和裁决：',
      '- action=refresh：确认某条记忆仍然准确，刷新新鲜度。',
      '- action=accept-subagent：接受子 agent 存的待确认记忆，接受后和其他记忆一样带入、检索。一批用 memoryIds 一次接受，结果会标出近乎重复、和已有记忆重叠的几条；要合成一条，用 memory_save 把合并后的内容写进留下的那条，其余的用 memory_forget。',
      '- action=resolve：裁决待处理发现。',
      '',
      '每种发现能用的裁决：',
      '- 矛盾（conflict）：adopt 以外的全部；记忆和指令文件之间的矛盾不能用 as-versions。',
      '- 和指令文件里的规则矛盾（rule-conflict）：keep-left、keep-right、keep-both、dismiss、not-conflict、exception。',
      '- 漏记的变化（missed-change）：as-versions、not-conflict、dismiss。',
      '- 依据已变（premise-changed）、例外（exception）、跨项目重复（cross-duplicate）、指令文件里规则的例外（rule-exception）：只能 dismiss。',
      '- 重要、等你定（important-pending）：按它原来的发现种类裁决，带梦境方案的还能用 adopt。',
      '',
      '裁决的效果：',
      '- keep-left、keep-right：两条记忆之间，保留发现里 memoryIds 的第一条或第二条，删掉另一条；记忆和指令文件之间，keep-left 保留记忆，keep-right 删除记忆，都不改指令文件。',
      '- keep-both 两边都留；not-conflict 确实不冲突；exception 记成例外；dismiss 忽略这条发现。',
      '- as-versions：两条记忆之间，用 current 那条替换另一条，另一条进最近删除、可撤销。',
      '- adopt：采纳记忆梦境给的方案。',
      '选错会误删记忆，拿不准先用 memory_source 回查记忆的出处，和指令文件矛盾的再读指令文件现在的内容；含高危密钥的记忆删掉后不能恢复。',
    ].join('\n'),
    parameters: {
      action: { type: 'string', enum: ['refresh', 'resolve', 'accept-subagent'], required: true },
      memoryId: { type: 'string', description: 'refresh 时必填；accept-subagent 时接受一条，和 memoryIds 只给一个。' },
      memoryIds: { type: 'array', items: { type: 'string' }, description: MEMORY_IDS_PARAM_DESCRIPTION },
      decisionId: { type: 'string', description: 'resolve 时必填，待处理发现的 id（pd_ 开头）。' },
      verdict: { type: 'string', enum: [...VERDICTS_BY_KIND.conflict, 'adopt'], description: 'resolve 时必填，效果见说明。' },
      current: { type: 'string', description: 'as-versions 时必填，留作当前状态页的那条 id。' },
      allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
    },
    // 哪几项必填随 action 变，由执行器判断
    execute: async (args: unknown, call) => executeConfirm(args, await deps.host.contextOf(call), deps),
    render: result => result.message,
  })
}

/** memory_confirm 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createConfirmTool(deps: ConfirmToolBindingDeps): ToolDefinition {
  return toDshTool(confirmDefinition(deps))
}
