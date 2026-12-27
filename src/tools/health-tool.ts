import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { executeHealth, renderHealthResult, type HealthArgs, type HealthToolDeps } from './health.ts'
import { toDshTool } from './dsh-tool.ts'
import { defineMemoryTool } from './tool-definition.ts'

/** memory_health 的定义，执行逻辑在 health.ts。纯读，不过写入门。 */
export function healthDefinition(deps: HealthToolDeps) {
  return defineMemoryTool({
    name: 'memory_health',
    isGated: false,
    description: '查看记忆库健康分（0-100，绿/黄/红三档；检出密钥直接红线判定）。纯读取零成本：'
      + '规则层实时算，语义层用上次 memory_scan 的缓存（按作用域分别缓存），另含新鲜度轴与待决冲突提醒。'
      + '默认看当前项目（分母是本项目自身规模）；scope="all" 免 LLM 调用、无需向用户确认。用户问记忆状况、或长时间未治理时调用。',
    parameters: {
      scope: { type: 'string', description: '缺省=当前 workspace；"all"=全库分层体检表；也可传 workspace 的绝对路径（项目目录路径，记忆存储目录名不是合法值）' },
    },
    execute: (args: HealthArgs, call) => executeHealth(args, deps, call),
    render: result => renderHealthResult(result),
  })
}

/** memory_health 的 DSH 工具。 */
export function createHealthTool(deps: HealthToolDeps): ToolDefinition {
  return toDshTool(healthDefinition(deps))
}
