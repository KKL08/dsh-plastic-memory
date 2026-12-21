import { vi } from 'vitest'

/**
 * 用例要造的条件在这个系统上造不造得出来：造不出就用 `it.skipIf(!…)` 跳过，不放宽断言。
 * 跳过只按系统的能力，不按「在 Windows 上会失败」：在 Windows 上失败、但条件造得出的，要去改用例的写法或产品。
 */
const isWindows = process.platform === 'win32'

/** 用 chmod 让文件、目录读不出或写不进。Windows 的 chmod 只管只读标记，root 不受权限位限制，两种情况都拦不住读写。 */
export const canDenyAccess = !isWindows && process.getuid?.() !== 0
/** 建命名管道（mkfifo）：Windows 的文件系统里没有这种文件。 */
export const canMakeFifo = !isWindows
/** 用 SIGSTOP、SIGCONT 停住再放开一个进程：Windows 没有这两个信号。 */
export const canPauseProcess = !isWindows
/** 用例里直接跑 sh 脚本、依赖可执行位：Windows 上没有。 */
export const canRunShellScripts = !isWindows

/** 删掉、换掉别处正开着的 SQLite 库文件：Windows 不许删正开着的库（EBUSY），「库在脚下被换掉」这种情形在那里出不来。 */
export const canReplaceOpenDatabase = !isWindows

/** 让 `process.platform` 读出给定的平台；用例之后 `vi.unstubAllGlobals()` 还原。只换这一项，其余仍是真实进程。 */
export function stubPlatform(platform: NodeJS.Platform): void {
  vi.stubGlobal('process', new Proxy(process, { get: (target, key) => (key === 'platform' ? platform : Reflect.get(target, key, target) as unknown) }))
}
