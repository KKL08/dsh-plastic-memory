import { mkdir, rename, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { workspaceDirName } from '../../src/storage/paths.ts'

/**
 * 把项目的记忆目录改成指向记忆根外面的链接，返回链接的路径。name 是链接在记忆根下的名字，缺省沿用插件给这个项目起的目录名；
 * 自己起的名字也认得（按目标里的标记认项目）。
 */
export async function linkProjectOutside(memoryRoot: string, outside: string, workspacePath: string, name = workspaceDirName(workspacePath)): Promise<string> {
  await mkdir(outside, { recursive: true })
  const target = join(outside, 'memories')
  await rename(join(memoryRoot, workspaceDirName(workspacePath)), target)
  const link = join(memoryRoot, name)
  await symlink(target, link, 'junction')
  return link
}
