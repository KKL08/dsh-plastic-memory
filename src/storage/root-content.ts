import { lstat, readdir, readFile, stat } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { decodeFile } from './frontmatter.ts'
import { INDEX_DIR } from './index-store.ts'
import { NoReviewList } from './no-review.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, STATE_DIR, WORKSPACE_MARKER, isCompanionLikeFileName, isMemoryFileName, isWorkspaceDirName } from './paths.ts'
import { classifyRootEntries, type RootEntry } from './root-entries.ts'
import { errnoCode } from './state-files.ts'

/**
 * 老位置有没有本插件写过的痕迹。只看第一层的目录和链接，项目标记只看有无，备份漏掉标记时还认目录名。
 * 看不准时仍交给搬家检查，免得把用户的记忆留在老位置、打开一个空库。
 */
export async function hasPluginData(memoryRoot: string): Promise<boolean> {
  let entries
  try {
    entries = await readdir(memoryRoot, { withFileTypes: true })
  } catch (err) {
    return errnoCode(err) !== 'ENOENT'
  }
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const { name } = entry
    if (name === GLOBAL_DIR || name === STATE_DIR || /-[0-9a-f]{8}$/.test(name)) return true
    try {
      await lstat(join(memoryRoot, name, WORKSPACE_MARKER))
      return true
    } catch (err) {
      // 链接指向普通文件时，查它下面的标记会报 ENOTDIR。
      const code = errnoCode(err)
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return true
    }
  }
  return false
}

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
    if (await isLayer(entry) && (await hasMemoryFile(entry.path) || await hasMemoryFile(join(entry.path, ARCHIVE_DIR)))) return true
  }
  return false
}

/**
 * 有几条在用的记忆，给用户认是哪一份用；归档里的不算。
 * 和核心列记忆时一样数：文件名对就数，伴生文件形态的名字要读得出一条记忆才数。
 * 有接到别处、现在跟不到或读不了的目录时数不准，为 undefined；列不出来时抛错。
 */
export async function countMemories(memoryRoot: string): Promise<number | undefined> {
  let count = 0
  for (const entry of await orWhenMissing(classifyRootEntries(memoryRoot), [])) {
    if (entry.kind === 'unverified') {
      if (entry.reason === 'unopenable' || entry.reason === 'broken-link') return undefined
    } else if (await isLayer(entry)) {
      for (const name of (await orWhenMissing(readdir(entry.path), [])).filter(isMemoryFileName)) {
        if (!isCompanionLikeFileName(name) || await holdsMemory(memoryRoot, join(entry.path, name))) count++
      }
    }
  }
  return count
}

/** 这个文件里读得出一条记忆。读不了的按没有算；归在哪个项目不影响读不读得出，都当全局的读。 */
async function holdsMemory(memoryRoot: string, path: string): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(path)
    return decodeFile(await readFile(path, 'utf8'), { path, loc: { scope: 'global' }, relPath: relative(memoryRoot, path), mtimeMs }).ok
  } catch {
    return false
  }
}

/** 是不是放记忆的一层：全局层，或者一个项目。 */
async function isLayer(entry: Exclude<RootEntry, { kind: 'unverified' }>): Promise<boolean> {
  return entry.name === GLOBAL_DIR || entry.kind === 'linked-project' || (isWorkspaceDirName(entry.name) && await hasWorkspaceMarker(entry.path))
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
