import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { healthDefinition } from '../tool-defs/health.ts'
import type { HealthToolDeps } from './health.ts'

export { healthDefinition } from '../tool-defs/health.ts'

/** memory_health 的 DSH 工具。 */
export function createHealthTool(deps: HealthToolDeps): ToolDefinition {
  return toDshTool(healthDefinition(deps))
}
