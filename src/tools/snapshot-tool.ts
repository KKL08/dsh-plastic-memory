import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { toDshTool } from './dsh-tool.ts'
import { snapshotDefinition } from '../tool-defs/snapshot.ts'
import type { SnapshotToolBindingDeps } from '../tool-defs/snapshot.ts'

export { snapshotDefinition } from '../tool-defs/snapshot.ts'
export type { SnapshotToolBindingDeps } from '../tool-defs/snapshot.ts'

/** memory_snapshot 的 DSH 工具，不带写入门；注册用 toRegistrableTool。 */
export function createSnapshotTool(deps: SnapshotToolBindingDeps): ToolDefinition {
  return toDshTool(snapshotDefinition(deps))
}
