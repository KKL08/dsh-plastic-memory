import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeSnapshotTool, type SnapshotToolDeps } from './snapshot.ts'
import { toDshTool } from './dsh-tool.ts'
import { defineMemoryTool } from './tool-definition.ts'
import { ALLOW_CROSS_WORKSPACE_PARAM, type GovernanceContext } from './workspace-gate.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'

export interface SnapshotToolBindingDeps extends SnapshotToolDeps {
  host: ContextHost<GovernanceContext>
}

/** memory_snapshot 的定义，执行逻辑在 snapshot.ts。 */
export function snapshotDefinition(deps: SnapshotToolBindingDeps) {
  return defineMemoryTool({
    name: 'memory_snapshot',
    isGated: true,
    description: '记忆快照管理：action=create 手动快照（大清理前先拍）；list 列出保留期内的快照（forget/裁决前会自动拍）；show 查看某快照与当前状态的差异；restore 恢复误删的记忆。',
    parameters: {
      action: { type: 'string', enum: ['create', 'list', 'show', 'restore'], required: true },
      snapshotId: { type: 'string', description: 'show/restore 时必填，snap_ 开头' },
      memoryIds: { type: 'array', items: { type: 'string' }, description: 'create：只快照这些记忆，不给就拍当前项目与全局的全部记忆；restore：只恢复这些记忆' },
      description: { type: 'string', description: 'create 时的备注' },
      overwriteChanged: { type: 'boolean', description: 'restore 时覆盖快照后被修改过的记录（缺省跳过；需用户确认）' },
      allowCrossWorkspace: { ...ALLOW_CROSS_WORKSPACE_PARAM, description: `create（指定 memoryIds）/ list / show / restore 适用；list 不带时只列含当前项目或全局记忆的快照。${ALLOW_CROSS_WORKSPACE_PARAM.description}` },
    },
    // 哪几项必填随 action 变，由执行器判断
    execute: async (args: unknown, call) => executeSnapshotTool(args, await deps.host.contextOf(call), deps),
    render: result => result.message,
  })
}

/** memory_snapshot 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createSnapshotTool(deps: SnapshotToolBindingDeps): ToolDefinition {
  return toDshTool(snapshotDefinition(deps))
}
