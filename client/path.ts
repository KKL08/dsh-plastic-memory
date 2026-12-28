import { withoutForkSuffix } from '../src/gui/contract.ts'

/** 路径的最后一段。项目的名字不从这里取，用 project-name.tsx。 */
export function baseName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || path
}

/** 只有项目键时写的名字：文件夹名，不带另起的键的后缀。能读到服务端给的名字的地方用 project-name.tsx。 */
export const projectFolderName = (projectKey: string) => baseName(withoutForkSuffix(projectKey))

/** 文件夹给人看的写法：家目录写成 `~`，截图、共享屏幕时不带出用户名。界面拿不到家目录在哪，按各系统的惯例认。 */
export const shortFolder = (path: string) => path.replace(/^(?:[/](?:Users|home)[/][^/]+|[A-Za-z]:[\\/]Users[\\/][^\\/]+)(?=[\\/]|$)/, '~')

/** 在 macOS 上：「在访达中显示」和别的系统的「在文件管理器中显示」用这个判断选文案。 */
export const isMac = () => typeof navigator !== 'undefined' && /mac/i.test(navigator.platform)
