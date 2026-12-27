import type { CallHandle } from '../capabilities/call.ts'

/**
 * 一个记忆工具的定义，不认识宿主：接哪个宿主，就由那边的绑定层投影成它的工具。
 * P 是参数表照原样的类型，绑定层从它推出入参，和 A 对不上时编译报错；R 是执行器的结果。
 */
export interface MemoryToolDefinition<P, A, R> {
  name: string
  description: string
  /** 完整的参数表：参数名 → JSON Schema 节点，必填的带 required: true，漏写即为可选。绑定层照它校验入参。 */
  parameters: P
  /** 收下、照样校验，但不列给模型的参数名。 */
  unlistedParams?: readonly string[]
  /** 要不要过写入门（subagent-gate.ts）：会改记忆、账本或缓存的都要过。 */
  isGated: boolean
  /** 过写入门的工具放行子 agent 的条件，每次调用现读；不给就一律拒绝。 */
  allowSubagent?: () => boolean
  /** 收校验过的参数和调用句柄，返回执行器的结果。 */
  execute: (args: A, call: CallHandle) => Promise<R>
  /** 把结果排成给模型看的文字。 */
  render: (result: R, args: A) => string
}

/** 原样返回定义，只为让编译器记住参数表里的字面量（枚举取值、required: true）。 */
export function defineMemoryTool<const P, A, R>(definition: MemoryToolDefinition<P, A, R>): MemoryToolDefinition<P, A, R> {
  return definition
}
