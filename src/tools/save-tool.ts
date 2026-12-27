import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { saveDefinition } from '../tool-defs/save.ts'
import type { SaveToolDeps } from './save.ts'

export { saveDefinition, SAVE_TOPIC_DESCRIPTION, SAVE_MESSAGE_REF_DESCRIPTION, SAVE_TOPIC_ABOUT_DESCRIPTION } from '../tool-defs/save.ts'

/** memory_save 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createSaveTool(deps: SaveToolDeps, options: { allowSubagent?: boolean; allowMessageRef?: boolean } = {}): ToolDefinition {
  return toDshTool(saveDefinition(deps, { ...options, allowSubagent: () => options.allowSubagent === true }))
}
