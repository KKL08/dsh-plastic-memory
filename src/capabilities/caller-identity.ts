import type { CallContext, CallHandle } from './call.ts'

/** 只要上下文一部分的消费者收的 host：CallerIdentity 结构上满足它，装配处传同一个对象。 */
export interface ContextHost<C> {
  contextOf(call: CallHandle): Promise<C>
}

/** 记忆页的命令取上下文走这个入口，和模型调用的工具分开：两边认项目的时机不一样。 */
export interface CommandContextHost<C> {
  commandContextOf(call: CallHandle): Promise<C>
}

/**
 * 调用方身份：是哪个会话在调用、它的上下文和来历。会话对象不透明，只用来分会话、交回给这里。
 * 宿主服务缺席、读取抛错时各方法自己退化，调用方不处理宿主异常。
 */
export interface CallerIdentity extends ContextHost<CallContext> {
  /** contextOf 加一步：子会话沿父链解析根会话（只有保存才读祖先 header）。 */
  saveContextOf(call: CallHandle): Promise<CallContext>
  /** 触发调用的会话对象，和上下文里的 session.handle 是同一个；没有会话为 undefined。同步给出：有的记账要赶在第一次 await 之前。 */
  sessionOf(call: CallHandle): object | undefined
  /** 持久型子会话（深度 ≥ 1 且可续）自己的会话 id；主会话、一次性子会话为 undefined。 */
  ownSessionIdOf(session: object): string | undefined
  /** 会话是否已过了第 1 轮（重启续上或插件重载）。 */
  hasEarlierTurns(session: object): boolean
}
