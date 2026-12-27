/**
 * 子 agent 会话的委派上下文：深度、直接父会话取自宿主 header，根会话沿父链解析（解析不到缺省），
 * mode 现读宿主 subagent 投影、不落盘。只来自宿主，不来自工具参数；主会话没有这一块。
 */
export interface SaveDelegation {
  depth: number
  parentSessionId: string
  rootSessionId?: string
  mode: 'one-shot' | 'continuable'
}
