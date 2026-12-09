import { lstat, readdir, readFile, readlink, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR, WORKSPACE_MARKER } from './paths.ts'
import { probePath, type PathProbe } from './path-probe.ts'
import { errnoCode } from './state-files.ts'

/** 核实不了的条目为什么没当成记忆目录读：断链、跟随时出错（链接成环、没有权限、读不出标记等）、不是文件夹、链接指向的文件夹缺标记或标记为空。 */
type UnverifiedReason = 'broken-link' | 'unopenable' | 'not-a-folder' | 'no-marker'

/**
 * 记忆根下一个条目的归类（普通文件不在其中）。target 是 readlink 原文（读不出为 undefined），realPath 是跟随后的真实位置，
 * linkSig 是链接本身的 inode 和 ctime：名单快照把它们记进指纹，认出链接改指向，也认出删掉再照原样建回（stow、chezmoi 重建链接时
 * 目标、标记都不变，只有链接本身换了一个）。
 * - directory：实体目录，是不是项目由调用方按现有规则读标记判。
 * - linked-role：名字是 global、.state、.archive 的链接，跟得到目录：照同名实体目录的角色用，不读标记。
 * - linked-project：其余名字的链接，跟得到目录、标记读得出非空文本：项目候选，workspacePath 是标记内容（不校验是不是合法项目路径）。
 * - unverified：核实不了，不当记忆目录读。
 */
export type RootEntry =
  | { kind: 'directory'; name: string; path: string }
  | { kind: 'linked-role'; name: string; path: string; target: string | undefined; realPath: string; linkSig: string }
  | { kind: 'linked-project'; name: string; path: string; target: string | undefined; realPath: string; linkSig: string; workspacePath: string }
  | { kind: 'unverified'; name: string; path: string; reason: UnverifiedReason; target: string | undefined; realPath: string | undefined }

/** 链接名是这几个时照同名实体目录的角色用：全局层、本机状态、根下的归档目录（插件自己不会把它们建成链接）。 */
const ROLE_NAMES: ReadonlySet<string> = new Set([GLOBAL_DIR, STATE_DIR, ARCHIVE_DIR])

/**
 * 给记忆根下每个条目归类，按名字排序。清单（listWorkspaceDirs）和名单快照（takeRootCensus）共用：同一个根两边分类相同。
 * 根本身 readdir 出错原样抛出，调用方各按现有规则处理。分类途中任何一步出错（跟随、取真实位置、读标记）都归 unverified，不当「没有」。
 * readdir 之后、跟随之前条目被删的不列出：疏化在核对前后各取一次名单快照，比对指纹能认出这个变化。每个条目各自探测，整体不承诺原子。
 */
export async function classifyRootEntries(root: string): Promise<RootEntry[]> {
  const dirents = (await readdir(root, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))
  const entries: RootEntry[] = []
  for (const dirent of dirents) {
    if (dirent.isFile()) continue
    const { name } = dirent
    const path = join(root, name)
    if (dirent.isDirectory()) entries.push({ kind: 'directory', name, path })
    // Windows 的 junction 在 Node 里也报成符号链接
    else if (dirent.isSymbolicLink()) {
      const entry = await classifyLink(name, path)
      if (entry !== undefined) entries.push(entry)
    } else entries.push({ kind: 'unverified', name, path, reason: 'not-a-folder', target: undefined, realPath: undefined })
  }
  return entries
}

async function classifyLink(name: string, path: string): Promise<RootEntry | undefined> {
  const target = await readlink(path).catch(() => undefined)
  const unverified = (reason: UnverifiedReason, realPath?: string): RootEntry => ({ kind: 'unverified', name, path, reason, target, realPath })
  let probe: PathProbe
  try {
    probe = await probePath(path)
  } catch {
    return unverified('unopenable')
  }
  if (probe.kind === 'missing') return undefined
  if (probe.kind === 'broken-link') return unverified('broken-link')
  if (!probe.stats.isDirectory()) return unverified('not-a-folder')
  let realPath: string
  let linkSig: string
  try {
    realPath = await realpath(path)
    const link = await lstat(path)
    linkSig = `${link.ino}:${link.ctimeMs}`
  } catch {
    return unverified('unopenable')
  }
  if (ROLE_NAMES.has(name)) return { kind: 'linked-role', name, path, target, realPath, linkSig }
  let marker: string
  try {
    marker = (await readFile(join(path, WORKSPACE_MARKER), 'utf8')).trim()
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') return unverified('unopenable', realPath)
    marker = ''
  }
  if (marker === '') return unverified('no-marker', realPath)
  return { kind: 'linked-project', name, path, target, realPath, linkSig, workspacePath: marker }
}
