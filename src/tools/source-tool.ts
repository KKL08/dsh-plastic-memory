import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { sourceDefinition } from '../tool-defs/source.ts'
import type { SourceToolBindingDeps } from '../tool-defs/source.ts'

export { sourceDefinition } from '../tool-defs/source.ts'
export type { SourceToolBindingDeps } from '../tool-defs/source.ts'

/** memory_source 的 DSH 工具。 */
export function createSourceTool(deps: SourceToolBindingDeps): ToolDefinition {
  return toDshTool(sourceDefinition(deps))
}
