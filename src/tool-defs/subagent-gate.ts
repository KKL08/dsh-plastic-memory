import type { ToolGateCode } from '../contract-codes.ts'
import type { CallHandle } from '../capabilities/call.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'
import { UNKNOWN_SESSION_ID } from '../session-id.ts'
import { withWriteSession } from '../storage/recent-changes.ts'

/**
 * 写入门，套在写入与治理工具外面，先后三件事：
 * 1. 子 agent 只读：子 agent 的上下文是裁剪过的任务切片，写出的记忆缺主会话语境、出处锚也指向子会话，
 *    所以这些工具在子 agent 会话里拒绝；search、source、health 与注入不经过这道门。
 *    例外只有 memory_save：定义上带放行条件（治理开启），子 agent 自行写入的先待确认，由主会话决定去留，细则在 pipeline.ts。
 * 2. 放行的调用标上是哪个会话在写。
 * 3. 放行的调用结束后通知一声，成功、失败都算（失败前可能已写了一部分）。被拒的什么都不留下。
 * 判断在这里，不认识宿主；包在哪个宿主的工具对象上由绑定层定。门要在入参校验之前：子 agent 传错参数也先答只读。
 */

const SUBAGENT_READONLY: ToolGateCode = 'subagent-readonly'
const BRING_BACK = '把要记的事实或治理动作带回主会话'

export interface SubagentReadonlyResult {
  kind: 'rejected'
  code: ToolGateCode
  message: string
}

export interface WriteGateDeps {
  host: ContextHost<{ delegationDepth: number; session: { id: string } }>
  /** 放行的调用结束后调一次。 */
  onSettled: () => void
}

export interface WriteGate {
  /** 套上门之后给模型看的工具说明，按建门时放不放行子 agent 写；条件变了由调用方重注册。 */
  description: string
  /** 放行就执行 write，拒绝就直接给出只读结果。会话上下文只取一次。 */
  run<T>(call: CallHandle, write: () => Promise<T>): Promise<T | SubagentReadonlyResult>
  /** 结果是这道门拒绝的，给出要说的话；别的结果为 undefined，照工具自己的排法。 */
  rejectionTextOf(value: unknown): string | undefined
}

/** allowSubagent 是子 agent 的放行条件，每次调用现读（开关热切换后下一次调用即生效）；不给就一律拒绝。 */
export function createWriteGate(tool: { name: string; description: string }, deps: WriteGateDeps, allowSubagent?: () => boolean): WriteGate {
  const { name } = tool
  return {
    description: allowSubagent?.()
      ? tool.description
      : `${tool.description}\n子 agent 会话里不可用（返回 ${SUBAGENT_READONLY}）：${BRING_BACK}。`,
    run: async (call, write) => {
      const { delegationDepth, session } = await deps.host.contextOf(call)
      if (delegationDepth >= 1 && !allowSubagent?.()) {
        return { kind: 'rejected', code: SUBAGENT_READONLY, message: `子 agent 会话只读，${name} 不可用。请${BRING_BACK}，由主会话保存或处理。` }
      }
      try {
        return await withWriteSession(session.id === UNKNOWN_SESSION_ID ? undefined : session.id, write)
      } finally {
        deps.onSettled()
      }
    },
    rejectionTextOf: value => isSubagentReadonly(value) ? value.message : undefined,
  }
}

function isSubagentReadonly(value: unknown): value is SubagentReadonlyResult {
  return typeof value === 'object' && value !== null && (value as { code?: unknown }).code === SUBAGENT_READONLY
}
