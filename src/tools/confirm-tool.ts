import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeConfirm, type ConfirmResult, type ConfirmToolDeps } from './confirm.ts'
import { toToolOutput } from './output.ts'
import { ALLOW_CROSS_WORKSPACE_PARAM, type GovernanceContext } from './workspace-gate.ts'
import type { ContextHost } from './host-session.ts'
import { VERDICTS_BY_KIND } from '../governance/schema.ts'

export interface ConfirmToolBindingDeps extends ConfirmToolDeps {
  host: ContextHost<GovernanceContext>
}

/** memoryIds 参数说明。 */
export const MEMORY_IDS_PARAM_DESCRIPTION = 'action=accept-subagent 时一次接受一批：子 agent 报上来的待确认记忆 id 列表；和 memoryId 只给一个'

/** 工具说明里成组接受和合并的那一段。 */
export const ACCEPT_SUBAGENT_GROUP_GUIDE = '子 agent 报上来一批待确认记忆时，用 memoryIds 一次接受这一批；结果按主题分组，标出组内近乎重复的几条和与已有记忆重叠的几条。'
  + '要把重叠的几条合成一条：先对留下的那条调 memory_save（action=update），写进合并后的内容；再对其余几条调 memory_forget。'

/**
 * 把 memory_confirm 接到 dsh 框架上。测试只测 confirm.ts 纯逻辑，
 * 本文件由 typecheck + 真机冒烟保证。
 */
export function createConfirmTool(deps: ConfirmToolBindingDeps): ToolDefinition {
  return defineTool({
    name: 'memory_confirm',
    description: '处理记忆的确认和裁决，三个用途：action=refresh 确认某条记忆仍然准确（刷新新鲜度）；action=resolve 裁决 memory_scan 报出的待处理发现（decisionId 是 pd_ 开头的 id）；'
      + 'action=accept-subagent 接受子 agent 存的待确认记忆，接受后和本项目其他记忆一样注入、检索（只改确认状态，内容和有效期不变；要改内容用 memory_save update，不要就 memory_forget）。'
      + ACCEPT_SUBAGENT_GROUP_GUIDE
      + '\n每种发现能用的裁决：矛盾（conflict）可用 adopt 以外的全部裁决（记忆和指令文件之间的矛盾不能用 as-versions）；和指令文件里的规则矛盾（rule-conflict）可用 keep-left、keep-right、keep-both、dismiss、not-conflict、exception；'
      + '漏记的变化（missed-change）可用 as-versions、not-conflict、dismiss；依据已变（premise-changed）、例外（exception）、跨项目重复（cross-duplicate）、指令文件里规则的例外（rule-exception）只能 dismiss；'
      + '重要、等你定（important-pending）按它原来的发现种类裁决，带梦境方案的还能用 adopt 采纳方案。跨项目重复要提升时用 memory_promote。'
      + '\n裁决的意思：keep-both 两边都留、不算冲突；not-conflict 确实不冲突；exception 记成例外；dismiss 忽略这条发现；as-versions 用 current 那条替换旧状态那条：旧的那条进最近删除、不再带入对话，可撤销；它不含疑似密钥时留作 current 的历史版本；current 填留作当前状态页的那条 id。'
      + '\n左右约定：两条记忆之间，left、right 分别是待处理发现里 memoryIds 的第一、第二条；keep-left 保留第一条并删除第二条，keep-right 保留第二条并删除第一条。'
      + '记忆和指令文件之间，keep-left 保留记忆且不改指令文件，keep-right 删除记忆且不改指令文件。as-versions 只适用于两条不同的记忆。选错会误删记忆，判断要谨慎。'
      + '裁决会被记住，依据不变时体检沿用结论；裁决删除前会自动快照（含高危密钥的记忆直接清除，不能恢复）。拿不准时先用 memory_source 回查双方的原始出处；和指令文件的矛盾，核对指令文件现在的内容即可。',
    parameters: {
      action: { type: 'string', enum: ['refresh', 'resolve', 'accept-subagent'], required: true },
      memoryId: { type: 'string', description: 'action=refresh 时必填；action=accept-subagent 时接受一条，和 memoryIds 只给一个' },
      memoryIds: { type: 'array', items: { type: 'string' }, description: MEMORY_IDS_PARAM_DESCRIPTION },
      decisionId: { type: 'string', description: 'action=resolve 时必填，待处理发现的 id（pd_ 开头）' },
      verdict: { type: 'string', enum: [...VERDICTS_BY_KIND.conflict, 'adopt'], description: 'action=resolve 时必填' },
      current: { type: 'string', description: 'as-versions 时必填，指定这一对里留作当前状态页的记忆 id' },
      allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: (value as unknown as ConfirmResult).message }],
    },
    execute: async (args, exec) => toToolOutput(await executeConfirm(args, await deps.host.contextOf(exec), deps)),
  })
}
