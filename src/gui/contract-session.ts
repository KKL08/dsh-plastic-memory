// GUI 契约的一部分：这次对话和会话归属。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { frozenSnapshotSchema } from '../base/shapes.ts'
import { viewVersion as version } from './contract-common.ts'

// —— 这次对话 ——

/** 一个会话冻结快照时带入的记忆与用量。token 是插件估算（estimateTokens），界面带「约」。 */
export const sessionViewSchema = z.object({
  version,
  sessionId: z.string(),
  ...frozenSnapshotSchema.shape,
  /** 这次对话新记的（按写入先后）。冻结晚于写入的会同时出现在 injectedIds 里：界面只列在带入的记忆。 */
  savedIds: z.array(z.string()),
})
export type SessionView = z.infer<typeof sessionViewSchema>

// —— 会话归属 ——

/** 会话归属对照的文件名（在视图目录里，与全局视图并列，不随 refresh-views 重写）。 */
export const GUI_WORKSPACE_MAP_FILE = 'workspaces.json'

/**
 * 会话归属对照：服务端每次解析会话所属项目（会话出现、快照冻结、工具调用、/memory 命令）都记一笔，
 * 宿主给的原始 cwd → realpath 后最近的已注册项目目录（不在任何项目里时是 realpath 后的 cwd 本身）。
 * 浏览器半侧解析不了软链接，也不知道哪些目录注册成了项目，判断会话属于哪个项目时以它为准。
 */
export const workspaceMapViewSchema = z.object({
  version,
  cwds: z.record(z.string(), z.string()),
})
export type WorkspaceMapView = z.infer<typeof workspaceMapViewSchema>

/** 按对话 id 的归属对照的文件名（在视图目录里，不随 refresh-views 重写）。 */
export const GUI_SESSION_WORKSPACE_MAP_FILE = 'session-workspaces.json'

/**
 * 按对话 id 的归属对照：对话 id → 项目。同一个目录里的对话可以归不同的项目，按目录的那份分不开，手里有对话 id 时先查这份；
 * 查不到（服务端还没认过这场对话）再按目录。两份在同样的时机记，只收正式认出的归属。
 */
export const sessionWorkspaceMapViewSchema = z.object({
  version,
  sessions: z.record(z.string(), z.string()),
})
export type SessionWorkspaceMapView = z.infer<typeof sessionWorkspaceMapViewSchema>
