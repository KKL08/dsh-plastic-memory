import type { CallHandle } from './call.ts'

/** 语义层的 LLM 抽象：纯逻辑只依赖这个接口，DSH 上的实现在 cordis-host-session.ts。 */
export interface SemanticLlm {
  /** 解析出的模型名（「让模型改」写在界面上）；宿主接线总会带上，测试桩可以不给。 */
  readonly model?: string
  /** 提供方（宿主的路由名）；宿主接线总会带上，测试桩可以不给。体检的判断上下文按它区分结果。 */
  readonly provider?: string
  /** 推理强度（宿主适配器的取值）；借会话的模型拿不到，缺省。 */
  readonly reasoningEffort?: string
  /**
   * signal 触发时应尽快取消在途请求，并抛出 AbortError（宿主 exec.signal 契约）。
   * onUsage：宿主流里报了用量时，按这次调用的实际 token 数回调一次（宿主在出错收尾前报了用量的也计入）；没报就不回调。
   */
  complete(input: { system: string; user: string }, signal?: AbortSignal, onUsage?: (tokens: number) => void): Promise<string>
}

/** 一次调用用哪个模型：宿主路由名与模型 id，两者都要有才能调；sessionId 随请求交给宿主，部分提供方（如 OpenCode Go）靠它路由，缺了拒绝请求。
 *  reasoningEffort 是适配器给的推理强度取值，给了才随请求带上；缺省时用模型自己的默认强度。 */
export interface HostModelRoute {
  provider?: string
  model?: string
  reasoningEffort?: string
  sessionId?: string
}

/** 宿主 llm 服务里列提供方、列模型、读模型详情的部分（ctx.get('llm') 的结构子集，下界 0.2.2-rc.1 起都有）。 */
export interface HostModelCatalog {
  listProviders(): ReadonlyArray<{ id: string; name: string }>
  listModels(provider: string): Promise<ReadonlyArray<{ id: string; name: string }>>
  resolveModelInfo(provider: string, model: string): Promise<{ reasoning?: { efforts: ReadonlyArray<{ id: string; name: string }>; defaultEffort?: string } }>
}

/** 模型来源：给一次模型调用找到该用的模型。每次现读，拿不到为 null 或 undefined，不抛错。 */
export interface ModelSource {
  /** 触发调用的会话所用的模型；拿不到为 null，不改用默认模型。 */
  llmOf(call: CallHandle): SemanticLlm | null
  /** 无会话时（自动体检）用宿主的默认模型选择，每次现读。 */
  defaultLlm(): SemanticLlm | null
  /** 无会话时按一份模型选择（提供方、模型、可选的推理强度）调用；宿主没有 llm 服务、路由不全为 null。 */
  llmForRoute(route: Pick<HostModelRoute, 'provider' | 'model' | 'reasoningEffort'>): SemanticLlm | null
  /** 宿主 llm 服务里列提供方、列模型的部分，每次现取；宿主没有、或服务缺这几个方法时为 undefined。 */
  modelCatalog(): HostModelCatalog | undefined
}
