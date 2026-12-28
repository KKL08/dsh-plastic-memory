import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { INDEX_DIR } from './index-store.ts'
import { NoReviewList } from './no-review.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, isMemoryFileName, isWorkspaceDirName } from './paths.ts'
import { classifyRootEntries } from './root-entries.ts'
import { errnoCode } from './state-files.ts'

/**
 * 记忆根里有没有用户的东西：有记忆，或者有「不回看」的会话（没有记忆时也可能有，它决定一场对话能不能被读）。
 * 目录建好了、有自动生成的索引页，都不算：没记过东西的库第一次对话之后就有。别的设置也不算。
 * 不在按没有算；列不出来、读不了时抛错，不当成没有。接到别处的项目目录读不了时按有算。
 */
export async function hasUserContent(memoryRoot: string): Promise<boolean> {
  return await hasMemories(memoryRoot) || await new NoReviewList(memoryRoot).hasAny()
}

/**
 * 要把整个记忆根挪走之前问，比 hasUserContent 保守：哪一层有记忆文件名的文件都算有，不看所在的目录认不认得出是项目
 * （备份工具会漏掉项目目录里的标记文件）。主题索引的页是自动生成的，不算。
 */
export async function mayHoldUserContent(memoryRoot: string): Promise<boolean> {
  if (await hasUserContent(memoryRoot)) return true
  const entries = await readdir(memoryRoot, { recursive: true, withFileTypes: true })
  return entries.some(entry => !entry.isDirectory() && isMemoryFileName(entry.name) && !relative(memoryRoot, entry.parentPath).split(sep).includes(INDEX_DIR))
}

/** 全局层、各项目层或它们的归档里有没有记忆正文。只看文件名，找到一个就停；哪些目录算项目，和列项目目录时一样。 */
async function hasMemories(memoryRoot: string): Promise<boolean> {
  const entries = await orWhenMissing(classifyRootEntries(memoryRoot), [])
  for (const entry of entries) {
    if (entry.kind === 'unverified') {
      // 跟得到、读不了的链接：说不准里面有没有，按有算
      if (entry.reason === 'unopenable') return true
      continue
    }
    const isLayer = entry.name === GLOBAL_DIR || entry.kind === 'linked-project'
      || (isWorkspaceDirName(entry.name) && await hasWorkspaceMarker(entry.path))
    if (isLayer && (await hasMemoryFile(entry.path) || await hasMemoryFile(join(entry.path, ARCHIVE_DIR)))) return true
  }
  return false
}

async function hasMemoryFile(dir: string): Promise<boolean> {
  return (await orWhenMissing(readdir(dir), [])).some(isMemoryFileName)
}

async function hasWorkspaceMarker(dir: string): Promise<boolean> {
  return (await orWhenMissing(readFile(join(dir, WORKSPACE_MARKER), 'utf8'), '')).trim() !== ''
}

async function orWhenMissing<T>(reading: Promise<T>, fallback: T): Promise<T> {
  try {
    return await reading
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return fallback
    throw err
  }
}
