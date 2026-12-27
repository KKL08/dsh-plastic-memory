/** 宿主登记的一个会话：工作目录（没有为 undefined）、是不是子 agent 会话、此刻是不是开着。 */
export interface HostSessionEntry {
  id: string
  cwd: string | undefined
  isSubagent: boolean
  isLive: boolean
}
