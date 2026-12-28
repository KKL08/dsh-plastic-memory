import { vi } from 'vitest'

/**
 * 用例要造的条件在这个系统上造不造得出来：造不出就用 `it.skipIf(!…)` 跳过，不放宽断言。
 * 跳过只按系统的能力，不按「在 Windows 上会失败」：在 Windows 上失败、但条件造得出的，要去改用例的写法或产品。
 */
const isWindows = process.platform === 'win32'

/** 用 chmod 让文件、目录读不出或写不进。Windows 的 chmod 只管只读标记，root 不受权限位限制，两种情况都拦不住读写。 */
export const canDenyAccess = !isWindows && process.getuid?.() !== 0
/** 用 chmod 把一个文件设成只读：Windows 的只读标记也拦得住写，只有 root 不受限。 */
export const canDenyFileWrite = process.getuid?.() !== 0
/** 文件权限位（0o600 这类）存得下、读得回：Windows 只有只读标记，stat 读回来不是设的那个值。 */
export const hasFileModes = !isWindows
/** 建命名管道（mkfifo）：Windows 的文件系统里没有这种文件。 */
export const canMakeFifo = !isWindows
/** 用 SIGSTOP、SIGCONT 停住再放开一个进程：Windows 没有这两个信号。 */
export const canPauseProcess = !isWindows
/** 用例里直接跑 sh 脚本、依赖可执行位：Windows 上没有。 */
export const canRunShellScripts = !isWindows
/** 系统 tar 能列出、打包中文文件名：Windows 自带的 tar 按系统代码页转文件名，英文环境里转不出中文，LC_ALL 对它不起作用。 */
export const canTarChineseNames = !isWindows

/** 路径中间是普通文件（file/x）时报 ENOTDIR：Windows 报 ENOENT，和不存在分不开。 */
export const reportsNotDirectory = !isWindows
/** 目录名能以空格结尾：Windows 会把末尾的空格去掉。 */
export const canNameWithTrailingSpace = !isWindows
/** 文件名里能有换行、冒号：Windows 不许。 */
export const canNameWithNewline = !isWindows

/** 删掉、换掉别处正开着的 SQLite 库文件：Windows 不许删正开着的库（EBUSY），「库在脚下被换掉」这种情形在那里出不来。 */
export const canReplaceOpenDatabase = !isWindows

/** 给里面有文件正开着的目录改名（记忆根里写锁库一直开着）：Windows 不许。 */
export const canRenameDirInUse = !isWindows

/** 让 `process.platform` 读出给定的平台；用例之后 `vi.unstubAllGlobals()` 还原。只换这一项，其余仍是真实进程。 */
export function stubPlatform(platform: NodeJS.Platform): void {
  vi.stubGlobal('process', new Proxy(process, { get: (target, key) => (key === 'platform' ? platform : Reflect.get(target, key, target) as unknown) }))
}
