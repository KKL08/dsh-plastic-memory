import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { errnoCode } from './state-files.ts'

/**
 * 原子写临时文件的完整后缀（与各处 tmp + rename 的命名一致：`<目标>.tmp-<pid>-<随机>`，锚定结尾）。合法记忆名可以含 ".tmp-"
 * 子串（如 cache.tmp-notes.md），只看子串会把正式 .md 当残留删掉；正式文件永远以 .md 结尾。
 */
export const TMP_SUFFIX_RE = /\.tmp-(\d+)-[a-z0-9]+$/

/** 临时文件放了多久才可能是遗弃的：写入到改名的窗口是毫秒级，60 秒远超正常写入；只看年龄不够，还要写入进程已不在。 */
export const TMP_STALE_MS = 60_000

/** pid 的合法范围：1 到 int32 上限。0 会探到本进程所在的进程组（总是活着），越界的 pid Node 会报参数错，都不拿去探活。 */
const MAX_PID = 2147483647

/** 写入进程的状态：alive 在（含无权发信号的 EPERM），gone 确认已不在（只认 ESRCH），unknown 判不出。 */
export type PidState = 'alive' | 'gone' | 'unknown'

/**
 * 用 `process.kill(pid, 0)` 探一个 pid。不抛错和 EPERM 算活着；只有 ESRCH 算不在；其他错误和不合法的 pid 都判不出。
 * 和锁残留的判定（state-files.ts 的 isAlive）分开：那边把判不出当不在，这里判不出要当成不能删。
 */
export function pidState(pid: number): PidState {
  if (!Number.isInteger(pid) || pid < 1 || pid > MAX_PID) return 'unknown'
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (err) {
    const code = errnoCode(err)
    return code === 'EPERM' ? 'alive' : code === 'ESRCH' ? 'gone' : 'unknown'
  }
}

/** 由文件表在写入段里构造的遗弃判定：锁状态和当前时间已经带在里面，调用方只给文件名和它的 mtime。 */
export type AbandonedTmpCheck = (name: string, mtimeMs: number) => boolean

/**
 * 一个临时文件能不能当遗弃的删掉：名字是临时文件，清理方的锁此刻跨进程有效，名字里的 pid 确认已不在，mtime 距 now 超过 TMP_STALE_MS，
 * 四条都成立才是 true。拿不准一律 false：锁降级时另一个进程或同进程的另一个实例可能正在写；活着的 pid（含本进程）
 * 可能写到一半停住了很久，删掉会让它的改名落空。
 */
export function isAbandonedTmp(name: string, mtimeMs: number, isLockExclusive: boolean, now: number): boolean {
  if (!isLockExclusive) return false
  const pid = TMP_SUFFIX_RE.exec(name)?.[1]
  if (pid === undefined || now - mtimeMs <= TMP_STALE_MS) return false
  return pidState(Number(pid)) === 'gone'
}

/**
 * 清一个目录里判为遗弃的原子写残留（isAbandoned）：别的进程、或同进程里另一个锁降级的实例可能正写到改名之前，删掉它的临时文件会让那次写入失败。
 * 本进程自己的残留留到本进程退出后由下一个进程清。不是普通文件的（名字像临时文件的符号链接、目录）不删：链接按自己算，不跟到目标去看年龄。
 * 列不出目录、lstat 失败（文件已被改名走）静默跳过。
 */
export async function cleanStaleTmp(dir: string, isAbandoned: AbandonedTmpCheck): Promise<void> {
  let names: string[]
  try { names = await readdir(dir) } catch { return }
  for (const name of names) {
    if (!TMP_SUFFIX_RE.test(name)) continue
    const path = join(dir, name)
    try {
      const info = await lstat(path)
      if (info.isFile() && isAbandoned(name, info.mtimeMs)) await rm(path, { force: true })
    } catch { /* 竞态消失 */ }
  }
}
