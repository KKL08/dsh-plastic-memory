import { realpathSync, rmSync } from 'node:fs'
import { sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

/**
 * 删临时目录：先关掉本进程在这个目录下还开着的 SQLite 库，再删。
 *
 * 用例模拟「进程中途退出」、或整套装配没有关闭入口时，库会一直开着。POSIX 上照样删得掉，Windows 上删不掉（EBUSY），
 * 真实的进程退出则由系统关掉它们，这里替系统做这一步。
 * 不 import 存储层：setup 文件也用它，先加载了存储层，用例对 node:fs 的替身就换不进去了。
 * 连接在第一次执行 SQL 时记下（存储层打开库后立刻就会执行），只记弱引用，不拖住该回收的。
 */
const opened = new Set<WeakRef<DatabaseSync>>()
const seen = new WeakSet<DatabaseSync>()

const proto = process.getBuiltinModule('node:sqlite').DatabaseSync.prototype
for (const method of ['exec', 'prepare'] as const) {
  const real = proto[method] as (this: DatabaseSync, sql: string) => unknown
  proto[method] = function (this: DatabaseSync, ...args: [string]) {
    if (!seen.has(this)) {
      seen.add(this)
      opened.add(new WeakRef(this))
    }
    return Reflect.apply(real, this, args)
  } as never
}

/** 库的位置和临时目录可能一个带符号链接、短文件名（macOS 的 /var、Windows 的 RUNNER~1），一个是真实路径。 */
function realOf(path: string): string {
  try { return realpathSync.native(path) } catch { return path }
}

/** dir 之下还开着的库。 */
function databasesUnder(dir: string): DatabaseSync[] {
  const prefixes = [dir, realOf(dir)].map(d => d + sep)
  const found: DatabaseSync[] = []
  for (const ref of opened) {
    const db = ref.deref()
    if (db === undefined || !db.isOpen) opened.delete(ref)
    else {
      const location = db.location()
      if (location !== null && prefixes.some(p => location.startsWith(p) || realOf(location).startsWith(p))) found.push(db)
    }
  }
  return found
}

/** 本进程在 dir 之下有没有开着的库。 */
export const hasOpenDatabaseUnder = (dir: string): boolean => databasesUnder(dir).length > 0

/** 关掉 dir 之下还开着的库。 */
export function closeDatabasesUnder(dir: string): void {
  for (const db of databasesUnder(dir)) db.close()
}

export function removeTree(dir: string): void {
  closeDatabasesUnder(dir)
  rmSync(dir, { recursive: true, force: true })
}
