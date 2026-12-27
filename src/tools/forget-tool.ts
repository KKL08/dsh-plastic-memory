import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { forgetDefinition } from '../tool-defs/forget.ts'
import type { ForgetToolBindingDeps } from '../tool-defs/forget.ts'

export { forgetDefinition } from '../tool-defs/forget.ts'
export type { ForgetToolBindingDeps } from '../tool-defs/forget.ts'

/** memory_forget 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createForgetTool(deps: ForgetToolBindingDeps): ToolDefinition {
  return toDshTool(forgetDefinition(deps))
}
