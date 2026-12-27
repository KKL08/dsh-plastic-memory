/**
 * 会话此刻在模型上下文里的消息序号（宿主的 surface.nodes）。不是一串整数时为 undefined：宿主没给清单，或给的形状不认得。
 * 原样交回宿主那份清单，不复制。
 */
export function inContextSeqsOf(session: object): readonly number[] | undefined {
  const nodes = (session as { surface?: { nodes?: unknown } }).surface?.nodes
  return Array.isArray(nodes) && nodes.every(Number.isInteger) ? nodes as number[] : undefined
}
