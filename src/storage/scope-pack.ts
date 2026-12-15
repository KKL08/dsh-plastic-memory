import { createReadStream, createWriteStream } from 'node:fs'
import { open, readdir, readFile, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { ARCHIVE_DIR, HISTORY_DIR, isMemoryFileName } from './paths.ts'
import { errnoCode, tmpPathFor } from './state-files.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from './index-store.ts'
import { tarChunks, tarEntries, type TarSource } from './tar-stream.ts'
import { decodeFile, type FileLocation } from './frontmatter.ts'
import { decodeVersion, type HistoryVersion } from './history.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { IndexFiles } from '../topic-index.ts'

/**
 * 把一个范围的记忆目录整份打成 tar + gzip 包（记忆梦境的运行前快照用），只含四样真相：顶层记忆文件（不含 MEMORY.md）、
 * .archive/、.history/、_index/ 下（含子目录）的 .md 文件。MEMORY.md 和派生索引库能重建，不拍。
 * 包里的路径一律是 `<目录名>/<相对这个目录的路径>`、/ 分隔：项目范围可能有好几个目录（标准目录不在时，标着这个项目的改名目录都算），
 * 梦境会改到其中任何一个，所以全部拍进来；只有一个目录、全局范围也带前缀，格式只有一种。目录都在记忆根下，目录名不会重。
 *
 * 拍包不拖住别的进程的写入：写锁跨进程最多等 10 秒，几万个文件整段在锁里读全来不及。所以先在锁外逐个复制字节（复制时记下每个文件的签名），
 * 再进写入段只把四样重新列一遍、逐个 stat，签名对不上的、新出现的当场重读，消失的去掉；有改动就把包按这份改动重写一遍。
 * 包里因此是写入段那一刻的样子：拍包期间另一进程改的一条，要么全是改前、要么全是改后，和它的历史版本对得上。
 * 包按条目流式写进 gzip，不把范围读进内存；读文件复用一块缓冲。
 */

/** 一个文件的签名：换了文件（原子写是换 inode）、改了大小或修改时刻都算对不上。 */
interface Signature { ino: number; size: number; mtimeMs: number }
const sameSignature = (a: Signature | undefined, b: Signature) => a !== undefined && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
const signatureOf = (s: { ino: number; size: number; mtimeMs: number }): Signature => ({ ino: s.ino, size: s.size, mtimeMs: s.mtimeMs })

/** 锁内复核一次 stat 多少个：几万个文件逐个等太久，锁占得越短越好。 */
const STAT_BATCH = 64

/**
 * 把一个范围的记忆目录 sources 打包写到 dest（覆盖）：先写成同目录的临时文件（原子写的命名），写成、复核完才改名到位，出错时删掉临时文件。
 * sources 为空（项目还没有目录）时写一份空包。inLock 是写入段：锁内复核在它里面做。
 * 返回包里的记忆文件数（各目录的顶层加 .archive/）。四样里有列得出、读不出的文件（失效的符号链接、没有权限）时抛错。
 */
export async function packScopeDirs(sources: readonly string[], dest: string, inLock: <T>(fn: () => Promise<T>) => Promise<T>): Promise<{ count: number }> {
  const tmp = tmpPathFor(dest)
  try {
    // 锁外：逐个复制字节，记下复制的那一份的签名
    const copied = new Map<string, Signature>()
    const reader = new BufferedReader()
    const absOf = absolutePaths(sources)
    await writePack(tmp, (async function* () {
      for await (const path of truthFiles(sources)) {
        const read = await reader.read(absOf(path))
        if (read === undefined) continue
        copied.set(path, read.signature)
        yield { path, data: read.data, mtimeMs: read.signature.mtimeMs }
      }
    })())
    // 锁内：重新列一遍、逐个 stat，对不上的重读
    const check = await inLock(async () => {
      const current = await signaturesOf(sources, absOf)
      const changed: TarSource[] = []
      for (const [path, signature] of current) {
        if (sameSignature(copied.get(path), signature)) continue
        changed.push({ path, data: await readFile(absOf(path)), mtimeMs: signature.mtimeMs })
      }
      const removed = new Set([...copied.keys()].filter(path => !current.has(path)))
      return { changed, removed, count: [...current.keys()].filter(isMemoryPath).length }
    })
    if (check.changed.length > 0 || check.removed.size > 0) await rewritePack(tmp, check.changed, check.removed)
    await rename(tmp, dest)
    return { count: check.count }
  } finally {
    await rm(tmp, { force: true })
  }
}

/** 包里算记忆文件的路径（说明里的条数按它数）：每个目录的顶层和 .archive/ 下的记忆文件（路径第一段是目录名）。 */
function isMemoryPath(path: string): boolean {
  const parts = path.split('/')
  return parts.length === 2 ? isMemoryFileName(parts[1]!) : parts.length === 3 && parts[1] === ARCHIVE_DIR && isMemoryFileName(parts[2]!)
}

/**
 * 包里的路径 → 盘上的绝对路径（第一段是目录名，换回那个目录）。几万个文件只在要读、要 stat 时现算，不和签名一起常驻。
 */
function absolutePaths(sources: readonly string[]): (path: string) => string {
  const dirOf = new Map(sources.map(source => [basename(source), source]))
  return (path) => {
    const slash = path.indexOf('/')
    return join(dirOf.get(path.slice(0, slash))!, path.slice(slash + 1))
  }
}

/**
 * 各目录里要拍的文件（包里的路径：`<目录名>/<相对路径>`，/ 分隔）：顶层的记忆文件，.archive/、.history/、_index/ 下（含子目录）的 .md 文件。
 * 原子写的临时文件不以 .md 结尾，天然不在里面。目录没有（项目还没写过、还没有历史）就什么都不给。
 */
async function* truthFiles(sources: readonly string[]): AsyncGenerator<string> {
  for (const source of sources) {
    const name = basename(source)
    for (const entry of await listDir(source)) {
      if (!entry.isDirectory() && isMemoryFileName(entry.name)) yield `${name}/${entry.name}`
    }
    for (const sub of [ARCHIVE_DIR, HISTORY_DIR, INDEX_DIR]) yield* walk(source, sub, `${name}/${sub}`)
  }
}

/** 列 source 下的 rel 目录（含子目录）里的 .md 文件，吐出包里的路径（prefix 是 rel 在包里的路径）。 */
async function* walk(source: string, rel: string, prefix: string): AsyncGenerator<string> {
  for (const entry of await listDir(join(source, rel))) {
    if (entry.isDirectory()) yield* walk(source, `${rel}/${entry.name}`, `${prefix}/${entry.name}`)
    else if (entry.name.endsWith('.md')) yield `${prefix}/${entry.name}`
  }
}

/** 列一个目录；没有这个目录时为空，别的错误照旧抛出（读不全）。 */
async function listDir(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return []
    throw err
  }
}

/** 锁内：四样里每个文件（按包里的路径）的签名。列出了却 stat 不到（失效的符号链接）按读不全抛错。 */
async function signaturesOf(sources: readonly string[], absOf: (path: string) => string): Promise<Map<string, Signature>> {
  const out = new Map<string, Signature>()
  let batch: string[] = []
  const drain = async () => {
    const stats = await Promise.all(batch.map(path => stat(absOf(path))))
    for (const [i, path] of batch.entries()) out.set(path, signatureOf(stats[i]!))
    batch = []
  }
  for await (const path of truthFiles(sources)) {
    batch.push(path)
    if (batch.length >= STAT_BATCH) await drain()
  }
  await drain()
  return out
}

/**
 * 读文件的一块复用缓冲：几万个文件每个都 readFile 一次，新生代会为这几十万次小分配预留一大块堆，进程峰值跟着涨。
 * read 返回的 data 指向这块缓冲，下一次 read 之前用完（TarWriter.add 返回时已拷走）。
 */
class BufferedReader {
  private buffer = Buffer.allocUnsafe(1 << 16)

  /** 读一个文件，签名取打开的这一份；文件已经不在了（复制期间被删、被挪走）返回 undefined，锁内复核会补上它现在的样子。 */
  async read(path: string): Promise<{ data: Buffer; signature: Signature } | undefined> {
    let handle: FileHandle
    try {
      handle = await open(path, 'r')
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return undefined
      throw err
    }
    try {
      const info = await handle.stat()
      if (info.size > this.buffer.length) this.buffer = Buffer.allocUnsafe(info.size)
      let n = 0
      while (n < info.size) {
        const { bytesRead } = await handle.read(this.buffer, n, info.size - n, n)
        if (bytesRead === 0) break
        n += bytesRead
      }
      return { data: this.buffer.subarray(0, n), signature: signatureOf(info) }
    } finally {
      await handle.close()
    }
  }
}

/** 流式写一份包：条目经 tar、gzip 写进文件；哪一段出错，pipeline 都把整条拆掉并带出错误。 */
async function writePack(path: string, entries: AsyncIterable<TarSource>): Promise<void> {
  await pipeline(Readable.from(tarChunks(entries)), createGzip(), createWriteStream(path))
}

/** 一份包解压后的流。pipe 不转发读文件的错误（包不在、读不出）：转给解压流，读包的人才会收到错误，不会一直等下去。 */
function gunzipped(path: string): AsyncIterable<Buffer> {
  const gunzip = createGunzip()
  createReadStream(path).on('error', (err: Error) => { gunzip.destroy(err) }).pipe(gunzip)
  return gunzip
}

/** 锁内复核有对不上的：按这份改动流式重写包（去掉变了的、消失的，补上锁内重读的），写临时文件再换掉原来的。 */
async function rewritePack(path: string, changed: readonly TarSource[], removed: ReadonlySet<string>): Promise<void> {
  const replaced = new Set(changed.map(c => c.path))
  const next = tmpPathFor(path)
  try {
    await writePack(next, (async function* () {
      for await (const entry of tarEntries(gunzipped(path))) {
        if (replaced.has(entry.path) || removed.has(entry.path)) continue
        yield entry
      }
      yield* changed
    })())
    await rename(next, path)
  } finally {
    await rm(next, { force: true })
  }
}

/**
 * 包里一个条目的路径拆成所在的记忆目录名和相对它的路径（`<目录名>/<相对路径>`）。包里的路径都带目录名前缀，
 * 一个范围只有一个目录时也带；拆不出两段的不是包里该有的条目，返回 undefined。读包认路径只走这一处。
 */
function splitPackPath(path: string): { dirName: string; rel: string } | undefined {
  const at = path.indexOf('/')
  if (at <= 0 || at === path.length - 1) return undefined
  const dirName = path.slice(0, at)
  // 记忆目录不会叫这几个名字：开头是它们的是不带目录名前缀的包，不认
  return [ARCHIVE_DIR, HISTORY_DIR, INDEX_DIR].includes(dirName) ? undefined : { dirName, rel: path.slice(at + 1) }
}

/** 从一份包里读出的一条记忆：记录（按位置定状态，.archive/ 里的算已删）和它在包里所在的记忆目录名。 */
export interface PackedRecord { record: MemoryRecord; dirName: string }
/** 包里一条记忆的一个历史版本和它所在的记忆目录名（`<目录名>/.history/<id>/`）：按目录换历史版本时写回那个目录。 */
export interface PackedVersion { version: HistoryVersion; dirName: string }

/**
 * readScopePack 的结果：要的那几条记忆、它们的历史版本（按版本 id 排，带所在目录名），和 indexDirName 那个目录的主题索引（包里没有时为空）；
 * memoryCount 是包里认得出的记忆文件数（不论要不要），拍的时候有记忆、这里是 0 就是包的格式对不上。
 */
export interface ScopePackRead {
  records: Map<string, PackedRecord>
  history: Map<string, PackedVersion[]>
  index?: IndexFiles
  memoryCount: number
}

/**
 * 包里按条目解出的一项：record 是一个解析得出的记忆文件；history 是一个历史版本（version() 现解析，解析不了为 undefined：
 * 只要其中几条的调用方不为别的版本付解析的开销；data 是版本文件原样的字节）；index 是 indexDirName 那个目录下 _index/ 的一个文件（page 为空是入口文件）。
 */
export type PackEntry =
  | ({ kind: 'record' } & PackedRecord)
  | { kind: 'history'; dirName: string; memoryId: string; versionId: string; data: Buffer; version: () => HistoryVersion | undefined }
  | { kind: 'index'; page?: string; text: string }

/**
 * 流式按条目读一份范围包，不把整份包读进内存。解析不了的记忆文件跳过：拍包时它在范围里就是读不出的，还原认的是解析得出的那些。
 * loc 是这个范围的位置，解出的记录按它带上作用域；只吐 indexDirName 那个目录的主题索引。
 */
export async function* packEntries(path: string, loc: FileLocation, indexDirName: string | undefined): AsyncGenerator<PackEntry> {
  for await (const entry of tarEntries(gunzipped(path))) {
    const at = splitPackPath(entry.path)
    if (at === undefined) continue
    const parts = at.rel.split('/')
    if (isMemoryPath(entry.path)) {
      const decoded = decodeFile(entry.data.toString('utf8'), { path: entry.path, loc, mtimeMs: entry.mtimeMs })
      if (!decoded.ok) continue
      const isArchived = parts[0] === ARCHIVE_DIR
      // 提交标记是写路径记的，不算记录内容：同记忆表读文件时去掉，包里的和现在的才比得上
      const { lastWriteOp: _mark, ...own } = decoded.record
      const record = isArchived && own.status === 'active' ? { ...own, status: 'deleted' as const } : own
      yield { kind: 'record', record, dirName: at.dirName }
    } else if (parts[0] === HISTORY_DIR && parts.length === 3) {
      const versionId = /^(.+)\.md$/.exec(parts[2]!)?.[1]
      if (versionId === undefined) continue
      const { data } = entry
      yield { kind: 'history', dirName: at.dirName, memoryId: decodeURIComponent(parts[1]!), versionId, data, version: () => decodeVersion(data.toString('utf8'), entry.path, versionId, loc) }
    } else if (parts[0] === INDEX_DIR && at.dirName === indexDirName) {
      if (parts.length === 2 && parts[1] === INDEX_ENTRY_FILE) yield { kind: 'index', text: entry.data.toString('utf8') }
      else if (parts.length === 3 && parts[1] === INDEX_TOPICS_DIR) yield { kind: 'index', page: parts[2]!, text: entry.data.toString('utf8') }
    }
  }
}

/**
 * 流式读一份范围包：只留 ids 里这几条记忆的文件和历史版本、indexDirName 目录下 _index/ 的文件，不把整份包读进内存。
 * 记忆按 id 找，不论在哪个目录（记忆文件名不是 id，每个记忆文件都要解析一遍认 id）。
 */
export async function readScopePack(path: string, ids: ReadonlySet<string>, loc: FileLocation, indexDirName: string | undefined): Promise<ScopePackRead> {
  const records = new Map<string, PackedRecord>()
  const history = new Map<string, PackedVersion[]>()
  let index: IndexFiles | undefined
  let memoryCount = 0
  for await (const entry of packEntries(path, loc, indexDirName)) {
    if (entry.kind === 'record') {
      memoryCount++
      if (ids.has(entry.record.id)) records.set(entry.record.id, { record: entry.record, dirName: entry.dirName })
    } else if (entry.kind === 'history') {
      if (!ids.has(entry.memoryId)) continue
      const version = entry.version()
      if (version !== undefined) history.set(entry.memoryId, [...(history.get(entry.memoryId) ?? []), { version, dirName: entry.dirName }])
    } else {
      index ??= { entry: '', pages: {} }
      if (entry.page === undefined) index.entry = entry.text
      else index.pages[entry.page] = entry.text
    }
  }
  for (const versions of history.values()) versions.sort((a, b) => a.version.versionId.localeCompare(b.version.versionId))
  return { records, history, ...(index !== undefined ? { index } : {}), memoryCount }
}
