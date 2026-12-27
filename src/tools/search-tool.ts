import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { searchDefinition } from '../tool-defs/search.ts'
import type { SearchToolDeps } from './search.ts'

export { searchDefinition, SEARCH_SOURCE_PARAMETER, SEARCH_TOPIC_DESCRIPTION, SEARCH_TOPIC_PARAMETER, SEARCH_OFFSET_PARAMETER } from '../tool-defs/search.ts'

/** memory_search 的 DSH 工具。 */
export function createSearchTool(deps: SearchToolDeps): ToolDefinition {
  return toDshTool(searchDefinition(deps))
}
