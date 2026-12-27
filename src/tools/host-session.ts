/** 宿主没给会话 id 时用的哨兵：会话视图、新写入名单遇到它都跳过。 */
export { UNKNOWN_SESSION_ID } from '../session-id.ts'

export type { HostSessionEntry } from '../capabilities/session-logs.ts'
