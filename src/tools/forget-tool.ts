import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeForget, purgeDreamPacks, type DreamPackPurgeDeps, type ForgetResult, type ForgetToolDeps } from './forget.ts'
import { toToolOutput } from './output.ts'
import { ALLOW_CROSS_WORKSPACE_PARAM, type GovernanceContext } from './workspace-gate.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'
import { nearestIdHint } from '../nearest-id.ts'

export interface ForgetToolBindingDeps extends ForgetToolDeps {
  host: ContextHost<GovernanceContext>
  /** 记忆梦境的运行前快照：硬删了含密钥的记忆之后清快照包里它的原文。不给就不清。 */
  dreamSnapshots?: DreamPackPurgeDeps['dreamSnapshots']
}

/**
 * 把 memory_forget 工具接到 dsh 框架上。纯逻辑在 forget.ts，不依赖框架包，测试直接测它；
 * 本文件由 typecheck + 真机验证保证。
 */
export function createForgetTool(deps: ForgetToolBindingDeps): ToolDefinition {
  return defineTool({
    name: 'memory_forget',
    description: '把一条或多条记忆标记为已删除（软删除，不再注入和检索）。删除前自动快照，保留期内可恢复。含密钥的记忆例外：立即物理删除，不进最近删除、不可恢复，所有快照里的副本一并脱敏。用户明确要求遗忘、或确认记忆已错误/过期时使用；批量清理时一次传入全部 id。',
    parameters: {
      ids: { type: 'array', items: { type: 'string' }, required: true, description: '要遗忘的记忆 id 列表，单条也用数组' },
      reason: { type: 'string', required: true, description: '为何遗忘' },
      allowCrossWorkspace: ALLOW_CROSS_WORKSPACE_PARAM,
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: (value as unknown as ForgetResult).message }],
    },
    execute: async (args, exec) => {
      const context = await deps.host.contextOf(exec)
      const { hardDeletedCopies, ...result } = await executeForget(args, context, deps)
      // 硬删各自在写入段里做完了，清快照包在段外：实际删掉副本的范围照清，别的范围找不到这个 id 才清
      const dreamSnapshots = deps.dreamSnapshots
      if (dreamSnapshots !== undefined) await purgeDreamPacks({ store: deps.store, dreamSnapshots, log: deps.log ?? console }, new Set(result.hardDeleted), hardDeletedCopies)
      // 定位不到的逐个附上最接近的 id：只给模型。执行器的 message 界面也直接显示，「用这个 id 重发」不该出现在那里
      const hint = nearestIdHint(deps.store, { kind: 'visible', workspacePath: context.workspacePath })
      let note = ''
      for (const id of result.unlocated) note += `${id}：${await hint(id)}。`
      return toToolOutput({ ...result, message: result.message + note })
    },
  })
}
