import { z } from 'zod'
import type { HostSessionEntry } from './session-logs.ts'

/** 归属的依据：这个项目是凭什么认出来的。 */
export const ATTRIBUTION_BASES = [
  /** 宿主的账：宿主记着这场对话挂在哪个工作区上。 */
  'host-membership',
  /** 跟着父对话。 */
  'parent-session',
  /** 插件自己记下的这场对话的归属。 */
  'attribution-record',
  /** 目录或它的某一级上级，是宿主登记的工作区的主文件夹。 */
  'primary-folder',
  /** 对话目录本身。 */
  'session-folder',
  /** 没有项目。 */
  'none',
] as const

/** 归属结果：属于哪个项目、凭什么认的。 */
export const projectAttributionSchema = z.object({
  /** 项目键，存取记忆按它；没有项目时不带。 */
  projectKey: z.string().optional(),
  /** 这个项目现在的文件夹，读项目里的文件按它；没有时不带。 */
  currentDir: z.string().optional(),
  basis: z.enum(ATTRIBUTION_BASES),
  /** 暂定的结果不当这场对话的归属，也不写给界面。 */
  isProvisional: z.boolean(),
})
export type ProjectAttribution = z.infer<typeof projectAttributionSchema>

/** 认一场对话归哪个项目要的事实，取自宿主的会话头；缺的为 undefined。 */
export interface SessionFacts {
  sessionId: string | undefined
  /** 会话原始的工作目录，没解析成项目。 */
  cwd: string | undefined
  parentSessionId: string | undefined
  /** 主会话为 0。 */
  delegationDepth: number
}

/** 项目归属：认项目、问项目在哪都经这里。不记会话归属视图，那是会话适配器的事。 */
export interface ProjectAttributor {
  /** 一场对话归哪个项目。 */
  ofSession(facts: SessionFacts): Promise<ProjectAttribution>
  /**
   * 列出来的一批对话各归哪个项目：和给的一一对应的项目键，没有项目为 undefined。同一个目录里的不同对话可以归不同的项目。
   * 认的时候出错的那场按没有项目算，其余照常。每次现认，结果只用于这一次判断，不看也不改各场对话这一轮已经定下的归属。
   */
  ofListed(sessions: readonly HostSessionEntry[]): Promise<Array<string | undefined>>
  /** 一个目录归哪个项目；没有目录为没有项目。宿主问不出来、说不准归哪时抛错。 */
  ofDirectory(dir: string | undefined): Promise<ProjectAttribution>
  /** 一个项目键现在对应哪个文件夹：项目换过文件夹，键不跟着变。答不出为 undefined，调用方不能拿键当目录，也不能当成项目的文件已不在。 */
  folderOf(projectKey: string): Promise<string | undefined>
  /**
   * 一个文件夹上现在是哪个项目：逐级向上找到登记着的工作区的主文件夹，就是那个工作区用的项目键；找不到就是这个文件夹自己的路径，
   * 文件夹不存在时原样返回。给的值本身就是登记着的工作区在用的项目键时也原样返回，哪怕这个文件夹上现在是别的项目。
   * 它不说一场对话归哪个项目：对话只是在这个文件夹里时，ofDirectory 不看工作区用哪个键。
   */
  projectAt(folder: string): Promise<string>
}

/** 手里只有不透明的会话对象时按它要归属：会话适配器取出会话事实，再问 ofSession。 */
export interface SessionProjectSource {
  /**
   * 一轮里的发送点问这场对话这一轮归哪个项目。turnNumber 是宿主给的轮号，和上次不一样才重新认；不给是同一轮里的重试。
   * 时限内认不出来、认的时候出错，都沿用上一轮的；没有上一轮为 undefined。它和「没有项目」（依据是 none）是两回事：还不知道归哪，下次再问。
   */
  attributionAt(session: object, turnNumber: number | undefined): Promise<ProjectAttribution | undefined>
}
