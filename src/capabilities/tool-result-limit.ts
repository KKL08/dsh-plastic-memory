import type { CallHandle } from './call.ts'

/** 工具结果上限：宿主按长度裁剪工具结果，检索按它的阈值安排输出。 */
export interface ToolResultLimit {
  /**
   * 这次工具调用所在 agent 用的工具结果裁剪服务，每次现取（宿主改配置后实例会换）；没有为 undefined。
   * 取服务抛错时照常抛出，调用方按「阈值读不出」处理。
   */
  toolResultPrunerOf(call: CallHandle): unknown
}
