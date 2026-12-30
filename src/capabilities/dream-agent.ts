import type { modelError } from '../ask-model.ts'
import type { HostModelRoute } from './models.ts'

/** 只在本场调查里注册。参数表用 JSON Schema，提交内容由执行器按同一份定义校验。 */
export interface DreamTool {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: unknown, control: {
    signal: AbortSignal
    /** 封存计划后结束这一轮。 */
    concludeTurn(): void
  }): Promise<string>
}

/** 一场调查。预算判定和计划由调用方持有，宿主只负责在约定时点通知和停手。 */
export interface DreamAgentInput {
  runId: string
  /** 从 1 开始。 */
  batch: number
  /** 全局整理省略。 */
  projectName?: string
  model: Pick<HostModelRoute, 'provider' | 'model' | 'reasoningEffort'>
  system: string
  prompt: string
  timeoutMs: number
  /** 让路、卸载或丢失认领时触发。 */
  signal: AbortSignal
  tools: readonly DreamTool[]
  /** 有拒绝理由时返回给模型。 */
  guard(name: string): string | undefined
  /** 挂载和命名后先写账本，完成后才发第一条消息。 */
  onStart(sessionId: string): Promise<void>
  /** 每次请求结束一次，未报告用量记零。达到步数或用量上限时返回 pre-step。 */
  onRequest(tokens: number): 'pre-step' | undefined
  /** 工具执行后才知道提交是否已连续退回三次。没有退回机制的调用方省略。 */
  shouldStop?(): boolean
  submitted(): boolean
  /** 自然结束仍未提交时可追发一次。 */
  reminder(): string | undefined
}

/** 没开始且原因不是 cancelled 才允许改走旧流程。结束后由调用方执行封存的计划，报告写完再通知已读。 */
export type DreamAgentResult =
  | { kind: 'not-started'; reason: 'unavailable' | 'session-setup' | 'tool-mismatch' | 'cancelled' }
  | {
    kind: 'ended'
    sessionId: string
    outcome: 'submitted' | 'unsubmitted' | 'limit' | 'user' | 'cancelled' | ReturnType<typeof modelError>
    /** 本次运行有待处理项或本场未成功时保留未读。 */
    acknowledge(hasPending: boolean): Promise<void>
  }

/** 宿主提供的独立梦境会话。能力按调用时探测。 */
export interface DreamAgentHost {
  isAvailable(): boolean
  investigationSessionStatus(sessionId: string): Promise<{ isArchived?: boolean; isGone?: boolean }>
  run(input: DreamAgentInput): Promise<DreamAgentResult>
}
