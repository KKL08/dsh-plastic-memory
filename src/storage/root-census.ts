import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { hasFrontmatterFence } from './frontmatter.ts'
import { isVersionFileName } from './history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, SNAPSHOTS_DIR, STATE_DIR, WORKSPACE_MARKER, isCompanionLikeFileName, isMemoryFileName } from './paths.ts'
import { errnoCode } from './state-files.ts'
import type { RootCensus } from './table.ts'

interface Tally { unverified: string[]; fencedCompanions: string[] }

/** 取一份记忆根的名单快照（见 RootCensus）。 */
export async function takeRootCensus(root: string): Promise<RootCensus> {
  const tally: Tally = { unverified: [], fencedCompanions: [] }
  const parts: string[] = []
  let entries: Array<{ name: string; isDirectory: boolean; isFile: boolean }>
  try {
    entries = (await readdir(root, { withFileTypes: true })).map(e => ({ name: e.name, isDirectory: e.isDirectory(), isFile: e.isFile() }))
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') tally.unverified.push(root)
    return { fingerprint: errnoCode(err) === 'ENOENT' ? '' : '?', ...tally }
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : 1))
  for (const entry of entries) {
    const path = join(root, entry.name)
    if (entry.isFile) continue
    if (!entry.isDirectory) {
      tally.unverified.push(path)
      parts.push(`?${entry.name}`)
      continue
    }
    if (entry.name === STATE_DIR) {
      parts.push(await snapshotsPart(join(path, SNAPSHOTS_DIR), tally))
      continue
    }
    parts.push(`/${entry.name}`)
    const top = await levelPart(path, tally)
    const archive = await levelPart(join(path, ARCHIVE_DIR), tally)
    const history = await historyPart(join(path, HISTORY_DIR), tally)
    parts.push(top.part, archive.part, history.part)
    // 没有标记、却放着记忆文件或历史的目录（点开头的目录不报缺标记）：认不出它是不是项目，里面的引用就查不到
    if (entry.name !== GLOBAL_DIR && (top.hasMemoryFiles || archive.hasMemoryFiles || history.exists)) {
      const marker = await stat(join(path, WORKSPACE_MARKER)).then(() => true, (err: unknown) => errnoCode(err) !== 'ENOENT')
      if (!marker) tally.unverified.push(path)
    }
  }
  return { fingerprint: parts.join('\n'), ...tally }
}

const sigOf = (s: { ino: number; size: number; mtimeMs: number; ctimeMs: number }) => `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`

/** 一个目录里这些名字各自的签名。刚被删的记 -；取不到签名的记进 unverified。 */
async function sigsOf(dir: string, names: readonly string[], tally: Tally, onFile?: (path: string, name: string) => Promise<void>): Promise<string> {
  const sigs = await Promise.all(names.map(async name => {
    const path = join(dir, name)
    try {
      const s = await stat(path)
      if (s.isFile()) await onFile?.(path, name)
      return `${name}:${sigOf(s)}`
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return `${name}:-`
      tally.unverified.push(path)
      return `${name}:?`
    }
  }))
  return sigs.join('\t')
}

/** 列一个目录：不在为 undefined（记 -），读不了记进 unverified（记 ?）。 */
async function listed(dir: string, tally: Tally): Promise<{ names: string[] } | { part: string }> {
  try {
    return { names: (await readdir(dir)).sort() }
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { part: `${dir}\t-` }
    tally.unverified.push(dir)
    return { part: `${dir}\t?` }
  }
}

/**
 * 一层（顶层或 .archive/）的名单：记忆文件名加签名。伴生文件形态的名字读一遍内容：读不出的记进 unverified；
 * 以 frontmatter 开围栏起头的记进 fencedCompanions（它可能是记忆，调用方要核对它确实被读成了记忆）。
 */
async function levelPart(level: string, tally: Tally): Promise<{ part: string; hasMemoryFiles: boolean }> {
  const read = await listed(level, tally)
  if ('part' in read) return { part: read.part, hasMemoryFiles: false }
  const names = read.names.filter(isMemoryFileName)
  const sigs = await sigsOf(level, names, tally, async (path, name) => {
    if (isCompanionLikeFileName(name) && hasFrontmatterFence(await readFile(path, 'utf8'))) tally.fencedCompanions.push(path)
  })
  return { part: `${level}\t${sigs}`, hasMemoryFiles: names.length > 0 }
}

/** `.history/` 的名单：每条记忆的历史目录名，加里面版本文件的名字与签名。解码不了的目录名、不是版本 id 的 .md 文件记进 unverified。 */
async function historyPart(history: string, tally: Tally): Promise<{ part: string; exists: boolean }> {
  let entries: Array<{ name: string; isDirectory: boolean }>
  try {
    entries = (await readdir(history, { withFileTypes: true })).map(e => ({ name: e.name, isDirectory: e.isDirectory() }))
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { part: `${history}\t-`, exists: false }
    tally.unverified.push(history)
    return { part: `${history}\t?`, exists: true }
  }
  const parts = [history]
  for (const entry of entries.filter(e => e.isDirectory).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const dir = join(history, entry.name)
    if (!isDecodable(entry.name)) tally.unverified.push(dir)
    const read = await listed(dir, tally)
    if ('part' in read) {
      parts.push(read.part)
      continue
    }
    const names = read.names.filter(n => n.endsWith('.md'))
    for (const name of names) if (!isVersionFileName(name)) tally.unverified.push(join(dir, name))
    parts.push(`${entry.name}\t${await sigsOf(dir, names, tally)}`)
  }
  return { part: parts.join('\n'), exists: true }
}

/** 快照表目录的名单：快照文件名加签名。 */
async function snapshotsPart(dir: string, tally: Tally): Promise<string> {
  const read = await listed(dir, tally)
  if ('part' in read) return read.part
  return `${dir}\t${await sigsOf(dir, read.names.filter(n => n.endsWith('.json')), tally)}`
}

function isDecodable(name: string): boolean {
  try {
    decodeURIComponent(name)
    return true
  } catch {
    return false
  }
}
