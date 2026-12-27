import { z } from 'zod'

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

/** 项目归属：认项目、问项目在哪都经这里。只回答，不往任何地方记。 */
export interface ProjectAttributor {
  /** 一场对话归哪个项目。 */
  ofSession(facts: SessionFacts): Promise<ProjectAttribution>
  /** 一个目录归哪个项目；没有目录为没有项目。 */
  ofDirectory(dir: string | undefined): Promise<ProjectAttribution>
  /** 一个项目键现在对应哪个文件夹：项目换过文件夹，键不跟着变。答不出为 undefined，调用方不能拿键当目录，也不能当成项目的文件已不在。 */
  folderOf(projectKey: string): Promise<string | undefined>
}

/** 手里只有不透明的会话对象时按它要项目键：会话适配器取出会话事实，再问 ofSession。 */
export interface SessionProjectSource {
  /** 会话所属项目的键；没有项目为 undefined。 */
  workspaceOf(session: object): Promise<string | undefined>
}
