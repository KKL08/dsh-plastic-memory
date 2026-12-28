import type { FrontmatterErrorCode } from './contract-codes.ts'

/** 按 id 找不到记录（store / file-table 的 update 路径）。 */
export class RecordNotFoundError extends Error {
  readonly id: string
  constructor(id: string) {
    super(`记录不存在：${id}`)
    this.name = 'RecordNotFoundError'
    this.id = id
  }
}

/** 写入时记录文件被别处（别的进程、用户手编）接连改动，重读重算到上限仍不稳定：不写，免得覆盖别人的修改。 */
export class ConcurrentModificationError extends Error {
  readonly id: string
  constructor(id: string, attempts: number) {
    super(`记录 ${id} 在写入期间连续 ${attempts} 次被别处修改，未写入以免覆盖；稍后重试`)
    this.name = 'ConcurrentModificationError'
    this.id = id
  }
}

/** 侧表文件在、这一次却没读出来：读改写不往下做，免得拿空的盖掉读不出的内容。文件原样没动，读得出之后再做就行。 */
export class UnreadableEntryError extends Error {
  readonly path: string
  constructor(path: string) {
    super(`侧表条目读不出，不覆盖：${path}`)
    this.name = 'UnreadableEntryError'
    this.path = path
  }
}

/** 记忆文件的 frontmatter 解析/校验失败，code 说明是哪一类。 */
export class FrontmatterError extends Error {
  readonly code: FrontmatterErrorCode
  constructor(code: FrontmatterErrorCode, message: string) {
    super(message)
    this.name = 'FrontmatterError'
    this.code = code
  }
}

/** 类型注册表配置冲突（目前只有一种：自定义/模板类型与内置类型重名）。 */
export class TypeRegistryError extends Error {
  readonly code: 'builtin-collision'
  constructor(code: 'builtin-collision', message: string) {
    super(message)
    this.name = 'TypeRegistryError'
    this.code = code
  }
}

/** 等记忆根写锁到上限仍没拿到（别的进程一直在写）：这次写入没有执行，稍后重试即可。 */
export class RootLockTimeoutError extends Error {
  readonly code: 'root-lock-timeout'
  constructor(waitedMs: number) {
    super(`等待记忆根写锁 ${waitedMs / 1000} 秒仍未拿到（别的进程正在写），本次写入未执行；稍后重试`)
    this.name = 'RootLockTimeoutError'
    this.code = 'root-lock-timeout'
  }
}

/** 记忆根上登记了别的宿主，这次又没真正拿到写锁（锁库打不开）：这次写入没有执行，下一次写入会重新去拿锁。 */
export class RootLockUnavailableError extends Error {
  readonly code: 'root-lock-unavailable'
  constructor(lockPath: string, cause: unknown) {
    super('记忆库正被别的程序使用，这次没有保存，请稍后再试。', { cause: new Error(`写锁打不开：${lockPath}`, { cause }) })
    this.name = 'RootLockUnavailableError'
    this.code = 'root-lock-unavailable'
  }
}
