import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { confirmDefinition } from '../tool-defs/confirm.ts'
import type { ConfirmToolBindingDeps } from '../tool-defs/confirm.ts'

export { confirmDefinition, MEMORY_IDS_PARAM_DESCRIPTION } from '../tool-defs/confirm.ts'
export type { ConfirmToolBindingDeps } from '../tool-defs/confirm.ts'

/** memory_confirm 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createConfirmTool(deps: ConfirmToolBindingDeps): ToolDefinition {
  return toDshTool(confirmDefinition(deps))
}
