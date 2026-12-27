import type { Stats } from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { hasOpenDatabaseUnder } from './remove-tree.ts'

/**
 * 让插件的某一次写盘失败，或在它之前插一件事。测试文件里要自己挂上，不挂不起作用：
 *   vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
 *   vi.mock('node:fs', async importOriginal => (await import('../helpers/write-faults.ts')).faultyWrites(await importOriginal()))
 *
 * before 在每次写调用之前跑，抛错就是这一次失败；异步的调用还可以返回 promise，等它落定再执行。op 不分同步异步（renameSync 也是 rename）；
 * path 是被改动的位置，改名、建链接时是新出现的那一个，原来的在 from；args 是这次调用的全部参数。建锁目录也会报给它。
 * refusesOpenDirs 照 Windows 的规矩改名：要改名的目录里有本进程开着的 SQLite 库，就报 EPERM，在 before 之后看。
 * devOf 换掉 fs/promises.stat 读到的盘号，返回 undefined 的照旧。
 */
export const writeFaults = {
  before: undefined as ((op: string, path: string, from: string | undefined, args: unknown[]) => void | Promise<void>) | undefined,
  refusesOpenDirs: false,
  devOf: undefined as ((path: string) => number | undefined) | undefined,
}

const WRITES = new Set(['appendFile', 'copyFile', 'cp', 'link', 'mkdir', 'rename', 'rm', 'rmdir', 'symlink', 'truncate', 'unlink', 'writeFile'])
/** 新出现的位置是第二个参数的。 */
const HAS_TARGET = new Set(['copyFile', 'cp', 'link', 'rename', 'symlink'])

export function faultyWrites(actual: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(actual).map(([key, value]) => {
    if (typeof value !== 'function') return [key, value]
    const call = (args: unknown[]) => (value as (...a: unknown[]) => unknown)(...args)
    const op = key.replace(/Sync$/, '')
    if (key === 'stat') {
      return [key, async (...args: unknown[]) => {
        const stats = await call(args) as Stats
        const dev = writeFaults.devOf?.(String(args[0]))
        return dev === undefined ? stats : Object.assign(stats, { dev })
      }]
    }
    if (!WRITES.has(op)) return [key, value]
    const before = (args: unknown[]) => writeFaults.before?.(op, String(args[HAS_TARGET.has(op) ? 1 : 0]), HAS_TARGET.has(op) ? String(args[0]) : undefined, args)
    const refuse = (args: unknown[]) => {
      if (writeFaults.refusesOpenDirs && op === 'rename' && hasOpenDatabaseUnder(String(args[0]))) {
        throw Object.assign(new Error(`EPERM: 目录里有库开着，rename '${String(args[0])}'`), { code: 'EPERM' })
      }
    }
    if (key !== op) {
      return [key, (...args: unknown[]) => {
        void before(args)
        refuse(args)
        return call(args)
      }]
    }
    return [key, async (...args: unknown[]) => {
      await before(args)
      refuse(args)
      return call(args)
    }]
  }))
}

/**
 * 换掉 Node 自己的 fs/promises：不经 vitest 转换的模块（已发布的旧版本包）里的写盘也归 writeFaults 管，当前代码的同样管。
 * 只管 fs/promises，同步的不管。返回还原的函数。用它的测试文件不要再挂上面那两行 mock，会拦两遍。
 */
export function installWriteFaults(): () => void {
  const fsPromises = createRequire(import.meta.url)('node:fs/promises') as Record<string, unknown>
  const original = { ...fsPromises }
  const replace = (functions: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(functions)) if (typeof value === 'function') fsPromises[key] = value
    syncBuiltinESMExports()
  }
  replace(faultyWrites(original))
  return () => { replace(original) }
}
