// GUI 契约的一部分：项目和工作区的对应。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { viewGeneratedAt as generatedAt, viewVersion as version } from './contract-common.ts'

/** 项目名视图的文件名（在视图目录里，与全局视图并列）。 */
export const GUI_PROJECTS_VIEW_FILE = 'projects.json'

/** 一个项目在界面上的名字，和同名、没有工作区在用、几个工作区共用时要写的区分信息。 */
export const projectNameSchema = z.object({
  projectKey: z.string(),
  /** 恰好一个工作区在用时是它的标题（空的用主文件夹名），否则是文件夹名。 */
  name: z.string(),
  /** 能和同名项目区分开的最短上级目录；没有同名的不带。 */
  hint: z.string().optional(),
  /** 在用它的那个工作区的主文件夹；没有或不止一个工作区在用时是当初的文件夹。 */
  folder: z.string(),
  /** 没有工作区在用。宿主不按工作区分项目记忆时不标。 */
  isUnlinked: z.literal(true).optional(),
  /** 几个工作区共用时，各自的标题。 */
  sharedBy: z.array(z.string()).min(2).optional(),
  /** 没有工作区在用的，它的记忆最近一次更新的时刻；没有在用的记忆时不带。 */
  updatedAt: z.number().optional(),
})
export type ProjectName = z.infer<typeof projectNameSchema>

/** 项目名视图：有记忆目录的和有工作区在用的项目。跟着全局视图重写，内容没变不重写。 */
export const projectsViewSchema = z.object({ version, generatedAt, projects: z.array(projectNameSchema) })
export type ProjectsView = z.infer<typeof projectsViewSchema>

/** 去掉工作区另起的键末尾那段（`#` 和 8 位十六进制），得到它的文件夹。只看写法，真有文件夹叫这样的名字时由服务端认出来。 */
export const withoutForkSuffix = (projectKey: string) => projectKey.replace(/#[0-9a-f]{8}$/, '')

/** 一个能换用某份项目记忆的工作区。 */
export const switchTargetSchema = z.object({
  workspaceId: z.string(),
  /** 标题是空的时候是主文件夹名。 */
  title: z.string(),
  /** 它现在的主文件夹。 */
  folder: z.string(),
  /** 它现在用的项目。 */
  projectKey: z.string(),
  /** 它现在用的项目里有几条记忆，换了之后这份就没有它在用了。 */
  memoryCount: z.number().int().nonnegative(),
  /** 主文件夹就是这份记忆原来的文件夹。 */
  isSameFolder: z.boolean(),
  /** 它以前用过这份记忆。 */
  hasUsed: z.boolean(),
  /** 它现在用的项目还有别的工作区在用：换了之后那份不会变成没人用。 */
  isShared: z.boolean(),
})
export type SwitchTarget = z.infer<typeof switchTargetSchema>

/** 一份有记忆、没有工作区在用的项目。 */
export const unlinkedProjectSchema = z.object({
  projectKey: z.string(),
  memoryCount: z.number().int().positive(),
  /** 能换用它的工作区：同一个文件夹的在前，再是以前用过它的，最后是自己还没有记忆的。别的不列。 */
  workspaces: z.array(switchTargetSchema),
})
export type UnlinkedProject = z.infer<typeof unlinkedProjectSchema>
