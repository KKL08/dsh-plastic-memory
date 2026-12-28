import type { Stats } from 'node:fs'
import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { errnoCode } from './state-files.ts'

/**
 * 一个路径的探测结果。
 * - missing：`lstat` 报 ENOENT。只说明最后一段不在：中间某一级是断链或不存在，也得到 missing。
 * - broken-link：`lstat` 是符号链接，`stat` 报 ENOENT。target 是 readlink 原样读到的目标（可能是相对路径），读不出为 undefined。
 * - present：其余情形。stats 是跟随链接后的结果（不是链接时就是 `lstat` 的结果，二者相同），调用方据此看类型。
 */
export type PathProbe =
  | { kind: 'missing' }
  | { kind: 'broken-link'; target: string | undefined }
  | { kind: 'present'; stats: Stats }

/**
 * 判断路径「不存在、断链、存在」的唯一实现；要分出断掉的符号链接时都调它。
 * 末尾的分隔符先去掉（根目录本身保留）：带着它 `lstat` 会跟随链接，断链就成了 ENOENT。
 * `lstat`、`stat` 报 ENOENT 以外的错误（EACCES、ELOOP、ENOTDIR 等）原样抛出。两次调用之间状态可能变，结果不承诺原子。
 */
export async function probePath(path: string): Promise<PathProbe> {
  const entryPath = path.replace(/[\\/]+$/, '') || path.slice(0, 1)
  let entry: Stats
  try {
    entry = await lstat(entryPath)
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { kind: 'missing' }
    throw err
  }
  // 不是链接时 lstat 和 stat 看到的是同一个东西，不再多调一次
  if (!entry.isSymbolicLink()) return { kind: 'present', stats: entry }
  try {
    return { kind: 'present', stats: await stat(entryPath) }
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { kind: 'broken-link', target: await readlink(entryPath).catch(() => undefined) }
    throw err
  }
}

/**
 * readlink 读到的链接目标换成绝对路径。相对目标由系统按链接所在目录的真实位置解析：目录本身经过符号链接时，按字面拼会指错地方。
 * 真实位置取不到时按字面拼。
 */
export async function absoluteLinkTarget(link: string, target: string): Promise<string> {
  return resolve(await realpath(dirname(link)).catch(() => dirname(link)), target)
}

/** 两个路径是不是同一个地方：写法一样，或者跟随链接之后一样。有一个跟不到时只比写法。 */
export async function isSamePath(a: string, b: string): Promise<boolean> {
  if (resolve(a) === resolve(b)) return true
  try {
    return await realpath(a) === await realpath(b)
  } catch {
    return false
  }
}
