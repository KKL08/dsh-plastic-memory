import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { scanDefinition } from '../tool-defs/scan.ts'
import type { ScanToolDeps } from './scan.ts'

export { scanDefinition } from '../tool-defs/scan.ts'

/** memory_scan 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createScanTool(deps: ScanToolDeps): ToolDefinition {
  return toDshTool(scanDefinition(deps))
}
