import type { SessionLog } from '../session-log.ts'

/** 宿主登记的一个会话：工作目录（没有为 undefined）、是不是子 agent 会话、此刻是不是开着。 */
export interface HostSessionEntry {
  id: string
  cwd: string | undefined
  /** 直接父对话。用户分叉出来的也有，是不是派出来的看委派深度。 */
  parentSessionId: string | undefined
  /** 主会话为 0。 */
  delegationDepth: number
  isSubagent: boolean
  isLive: boolean
}

/** 会话日志：列会话、读一个会话的日志和标题、问存档状态。宿主服务缺席、读取抛错时各方法自己退化，调用方不处理宿主异常。 */
export interface SessionLogs {
  /** 一个会话的整份日志（活会话取当下的样子，没打开的读落盘的）；读不到为 null。 */
  readSessionLog(sessionId: string): Promise<SessionLog | null>
  /** 宿主登记的全部会话（含已存档的）；服务缺席或读取抛错为 null，调用方按「这一次列不出来」处理，不当成一个会话都没有。 */
  listSessions(): Promise<HostSessionEntry[] | null>
  /** 落盘会话的日志字节数；服务不可用时为 null，无效的大小或会话标识不在表里。 */
  sessionLogSizes(): Promise<ReadonlyMap<string, number> | null>
  /**
   * 宿主登记为已存档的会话 id（宿主的工作区登记表，各进程共用），每次现读。服务缺席、字段不是字符串数组、读取抛错为 null：
   * 调用方按「这一次不知道」处理，不当成没有存档的会话。
   */
  archivedSessionIds(): Promise<ReadonlySet<string> | null>
  /** 会话标题；没有标题、服务缺席或读取抛错为 undefined。 */
  sessionTitleOf(sessionId: string): Promise<string | undefined>
}
