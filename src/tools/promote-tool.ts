import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { promoteDefinition } from '../tool-defs/promote.ts'
import type { PromoteToolDeps } from '../tool-defs/promote.ts'

export { promoteDefinition } from '../tool-defs/promote.ts'
export type { PromoteToolDeps } from '../tool-defs/promote.ts'

/** memory_promote 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createPromoteTool(deps: PromoteToolDeps): ToolDefinition {
  return toDshTool(promoteDefinition(deps))
}
