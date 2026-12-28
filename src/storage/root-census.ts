import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { hasFrontmatterFence } from './frontmatter.ts'
import { isVersionFileName } from './history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, HISTORY_DIR, SNAPSHOTS_DIR, STATE_DIR, WORKSPACE_MARKER, isCompanionLikeFileName, isMemoryFileName } from './paths.ts'
import { classifyRootEntries, type RootEntry } from './root-entries.ts'
import { errnoCode } from './state-files.ts'
import type { RootCensus } from './table.ts'

type Tally = Omit<RootCensus, 'fingerprint'>

/**
 * 取一份记忆根的名单快照（见 RootCensus）。根下条目按 classifyRootEntries 归类，和清单同一套：
 * 实体目录、跟得到目录的 global / .state / .archive 链接、项目候选的链接都扫顶层、.archive、.history（.state 只扫快照目录），
 * 路径用条目路径本身（链接不换成真实位置），和读取用的路径一致；核实不了的条目记进 unverified。
 * 指纹除了名单和签名，还记每个链接的 readlink 原文、真实位置、链接本身的 inode 和 ctime、归类，以及标记内容的摘要：
 * 链接改指向、删掉再照原样建回、标记改内容、链接断开都会让指纹变。
 */
export async function takeRootCensus(root: string): Promise<RootCensus> {
  const tally: Tally = { unverified: [], fencedCompanions: [], memoryFiles: [], histories: [], snapshotFiles: [] }
  const parts: string[] = []
  let entries: RootEntry[]
  try {
    entries = await classifyRootEntries(root)
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') tally.unverified.push(root)
    return { fingerprint: errnoCode(err) === 'ENOENT' ? '' : '?', ...tally }
  }
  for (const entry of entries) {
    const { name, path } = entry
    if (entry.kind === 'unverified') {
      tally.unverified.push(path)
      parts.push(`?${name}\t${entry.reason}\t${entry.target ?? '?'}\t${entry.realPath ?? '?'}`)
      continue
    }
    if (entry.kind === 'linked-project') parts.push(`@${name}\t${entry.target ?? '?'}\t${entry.realPath}\t${entry.linkSig}\t${entry.kind}\t${markerDigest(entry.workspacePath)}`)
    else if (entry.kind === 'linked-role') parts.push(`@${name}\t${entry.target ?? '?'}\t${entry.realPath}\t${entry.linkSig}\t${entry.kind}`)
    if (name === STATE_DIR) {
      parts.push(await snapshotsPart(join(path, SNAPSHOTS_DIR), tally))
      continue
    }
    if (entry.kind === 'directory') parts.push(`/${name}\t${await markerPart(path)}`)
    const top = await levelPart(path, tally)
    const archive = await levelPart(join(path, ARCHIVE_DIR), tally)
    const history = await historyPart(path, tally)
    parts.push(top.part, archive.part, history.part)
    // 没有标记、却放着记忆文件或历史的目录（点开头的目录不报缺标记）：认不出它是不是项目，里面的引用就查不到。
    // 项目候选的链接已经读到了标记
    if (entry.kind !== 'linked-project' && name !== GLOBAL_DIR && (top.hasMemoryFiles || archive.hasMemoryFiles || history.exists)) {
      const marker = await stat(join(path, WORKSPACE_MARKER)).then(() => true, (err: unknown) => errnoCode(err) !== 'ENOENT')
      if (!marker) tally.unverified.push(path)
    }
  }
  return { fingerprint: parts.join('\n'), ...tally }
}

/** 标记内容（去掉首尾空白，和读标记认项目时一样）的摘要。 */
const markerDigest = (text: string) => createHash('sha1').update(text.trim()).digest('hex')

/** 实体目录标记内容的摘要：不在记 -，读不出记 ?（是不是没核实照旧只看下面「缺标记却放着记忆」那条）。 */
async function markerPart(dir: string): Promise<string> {
  try {
    return markerDigest(await readFile(join(dir, WORKSPACE_MARKER), 'utf8'))
  } catch (err) {
    return errnoCode(err) === 'ENOENT' ? '-' : '?'
  }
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
 * 以 frontmatter 开围栏起头的记进 fencedCompanions（它可能是记忆，调用方要核对它确实被读成了记忆）。其余名字的记进 memoryFiles。
 */
async function levelPart(level: string, tally: Tally): Promise<{ part: string; hasMemoryFiles: boolean }> {
  const read = await listed(level, tally)
  if ('part' in read) return { part: read.part, hasMemoryFiles: false }
  const names = read.names.filter(isMemoryFileName)
  const sigs = await sigsOf(level, names, tally, async (path, name) => {
    if (!isCompanionLikeFileName(name)) tally.memoryFiles.push(path)
    else if (hasFrontmatterFence(await readFile(path, 'utf8'))) tally.fencedCompanions.push(path)
  })
  return { part: `${level}\t${sigs}`, hasMemoryFiles: names.length > 0 }
}

/**
 * 一个记忆目录里 `.history/` 的名单：每条记忆的历史目录名，加里面版本文件的名字与签名。有版本的记进 histories；
 * 解码不了的目录名、不是版本 id 的 .md 文件记进 unverified。
 */
async function historyPart(layerDir: string, tally: Tally): Promise<{ part: string; exists: boolean }> {
  const history = join(layerDir, HISTORY_DIR)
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
    const memoryId = decoded(entry.name)
    if (memoryId === undefined) tally.unverified.push(dir)
    const read = await listed(dir, tally)
    if ('part' in read) {
      parts.push(read.part)
      continue
    }
    const names = read.names.filter(n => n.endsWith('.md'))
    for (const name of names) if (!isVersionFileName(name)) tally.unverified.push(join(dir, name))
    const versionIds = names.filter(isVersionFileName).map(name => name.slice(0, -'.md'.length))
    if (memoryId !== undefined && versionIds.length > 0) tally.histories.push({ dir: layerDir, memoryId, versionIds })
    parts.push(`${entry.name}\t${await sigsOf(dir, names, tally)}`)
  }
  return { part: parts.join('\n'), exists: true }
}

/** 快照表目录的名单：快照文件名加签名，文件记进 snapshotFiles。 */
async function snapshotsPart(dir: string, tally: Tally): Promise<string> {
  const read = await listed(dir, tally)
  if ('part' in read) return read.part
  return `${dir}\t${await sigsOf(dir, read.names.filter(n => n.endsWith('.json')), tally, async path => { tally.snapshotFiles.push(path) })}`
}

function decoded(name: string): string | undefined {
  try {
    return decodeURIComponent(name)
  } catch {
    return undefined
  }
}
