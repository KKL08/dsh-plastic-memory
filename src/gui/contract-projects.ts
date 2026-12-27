// GUI 契约的一部分：项目和工作区的对应。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'

/** 一个能换用某份项目记忆的工作区。 */
export const switchTargetSchema = z.object({
  workspaceId: z.string(),
  title: z.string(),
  /** 它现在的主文件夹。 */
  folder: z.string(),
  /** 它现在用的项目里有几条记忆，换了之后这份就没有它在用了。 */
  memoryCount: z.number().int().nonnegative(),
  /** 主文件夹就是这份记忆原来的文件夹。 */
  isSameFolder: z.boolean(),
  /** 它现在用的项目还有别的工作区在用：换了之后那份不会变成没人用。 */
  isShared: z.boolean(),
})
export type SwitchTarget = z.infer<typeof switchTargetSchema>

/** 一份有记忆、没有工作区在用的项目。 */
export const unlinkedProjectSchema = z.object({
  projectKey: z.string(),
  memoryCount: z.number().int().positive(),
  /** 能换用它的工作区：同一个文件夹的在前，再是自己还没有记忆的。别的不列。 */
  workspaces: z.array(switchTargetSchema),
})
export type UnlinkedProject = z.infer<typeof unlinkedProjectSchema>
