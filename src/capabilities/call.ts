/**
 * 一次工具调用的句柄。执行器只读这两样，其余时候原样交回给能力接口；宿主给的是它自己的对象，不包装、不复制。
 */
export interface CallHandle {
  readonly callId?: string
  /** 用户取消这次调用时触发。 */
  readonly signal?: AbortSignal
}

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

/** 工具执行时的会话上下文：全部来自宿主，不来自工具参数。 */
export interface CallContext {
  workspacePath: string | undefined
  /** 这场会话用不用全局记忆（见 SessionScope）。 */
  usesGlobal: boolean
  delegationDepth: number
  /** 子 agent 会话（深度 ≥ 1）才有；saveContextOf 另带沿父链解析出的根会话。 */
  delegation?: SaveDelegation
  session: {
    id: string
    /** 证据锚终点：会话里最后一条事件的位置。 */
    lastSeq: number
    /** 证据锚起点：当轮 turn/start 的位置；读不到为 undefined（锚退回整会话，判发起方时按保存点找当轮）。 */
    turnStartSeq: number | undefined
    /** 宿主 session 对象本身，只当分会话的键：检索按它找本会话的冻结快照、做召回去重。没有会话时不带。 */
    handle?: object
    /** 会话原始的工作目录，没解析成项目；没有会话时不带。 */
    cwd?: string
    /**
     * 当前仍在模型上下文里的消息序号，调用时现读；读不出来为 undefined。没有会话时不带这个函数。
     * 给出的可能就是宿主正在用的那份清单，要留到之后用的自己复制。
     */
    inContextSeqs?: () => readonly number[] | undefined
  }
}
