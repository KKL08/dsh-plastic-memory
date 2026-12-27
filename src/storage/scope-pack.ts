import { createReadStream, createWriteStream } from 'node:fs'
import { open, readdir, readFile, rm, stat, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, type Gunzip } from 'node:zlib'
import { ARCHIVE_DIR, HISTORY_DIR, isCompanionLikeFileName, isMemoryFileName } from './paths.ts'
import { renameFile } from '../rename-file.ts'
import { errnoCode, tmpPathFor } from './state-files.ts'
import { INDEX_DIR, INDEX_ENTRY_FILE, INDEX_TOPICS_DIR } from './index-store.ts'
import { TarFormatError, tarChunks, tarEntries, type TarEntry, type TarSource } from './tar-stream.ts'
import { decodeFile, writtenIdOf, type FileLocation } from './frontmatter.ts'
import { decodeVersion, type HistoryVersion } from './history.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { memberKey, withoutMemberKeys, type IndexFiles } from '../topic-index.ts'
import { maskDiagnostic } from '../secrets.ts'

/**
 * 把一个范围的记忆目录整份打成 tar + gzip 包（记忆梦境的运行前快照用），只含四样真相：顶层记忆文件（不含 MEMORY.md）、
 * .archive/、.history/、_index/ 下（含子目录）的 .md 文件。MEMORY.md 和派生索引库能重建，不拍。
 * 包里的路径一律是 `<目录名>/<相对这个目录的路径>`、/ 分隔：项目范围可能有好几个目录（标准目录不在时，标着这个项目的改名目录都算），
 * 梦境会改到其中任何一个，所以全部拍进来；只有一个目录、全局范围也带前缀，格式只有一种。目录都在记忆根下，目录名不会重。
 *
 * 拍包不拖住别的进程的写入：写锁跨进程最多等 10 秒，几万个文件整段在锁里读全来不及。所以先在锁外逐个复制字节（复制时记下每个文件的签名），
 * 再进写入段只把四样重新列一遍、逐个 stat，签名对不上的、新出现的当场重读，消失的去掉；有改动就在段外把包按这份改动重写一遍，再回来复核，
 * 没有改动的那次复核就在同一个写入段里发布。包里因此是发布那一刻的样子：拍包期间另一进程改的一条，要么全是改前、要么全是改后，和它的历史版本对得上。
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
 * sources 为空（项目还没有目录）时写一份空包。inLock 是写入段：锁内复核和改名到位在同一段里做。loc 是这个范围的位置（解析记忆文件要带）。
 * beforeReplace 在改名到位的同一个写入段里、改名之前做（和这份包成对的文件要跟着换时用）；没拍成就不做。
 * 返回包里的记忆文件数（各目录的顶层加 .archive/）。四样里有列得出、读不出的文件（失效的符号链接、没有权限）时抛错；
 * 进包的记忆文件那份字节逐个解析一遍（锁外复制时、锁内重读时），解析不了同样按读不全抛错：包里每条记忆都解析得了。
 */
export async function packScopeDirs(sources: readonly string[], dest: string, loc: FileLocation, inLock: <T>(fn: () => Promise<T>) => Promise<T>, beforeReplace?: () => Promise<void>): Promise<{ count: number }> {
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
        checkParses(path, read.data, read.signature.mtimeMs, loc, absOf)
        copied.set(path, read.signature)
        yield { path, data: read.data, mtimeMs: read.signature.mtimeMs }
      }
    })())
    // 锁内：重新列一遍、逐个 stat，对不上的重读。没有对不上的就在同一个写入段里改名到位（快照目录里的一次文件改动，同清包换包、删包）：
    // 复核和发布之间不留空档，这段时间里彻底删除的一条不会跟着包发布出去（清包只看得到已经发布的包）。
    // 有对不上的：放开锁，在段外按这份改动重写临时包，再回来复核，直到一次复核没有变化（同清包「变了就重来」）
    for (;;) {
      const check = await inLock(async () => {
        const current = await signaturesOf(sources, absOf)
        const changed: Array<TarSource & { signature: Signature }> = []
        for (const [path, signature] of current) {
          if (sameSignature(copied.get(path), signature)) continue
          const data = await readFile(absOf(path))
          checkParses(path, data, signature.mtimeMs, loc, absOf)
          changed.push({ path, data, mtimeMs: signature.mtimeMs, signature })
        }
        const removed = new Set([...copied.keys()].filter(path => !current.has(path)))
        const count = [...current.keys()].filter(isMemoryPath).length
        if (changed.length === 0 && removed.size === 0) {
          await beforeReplace?.()
          await renameFile(tmp, dest)
        }
        return { changed, removed, count }
      })
      if (check.changed.length === 0 && check.removed.size === 0) return { count: check.count }
      await rewritePack(tmp, check.changed, check.removed)
      for (const { path, signature } of check.changed) copied.set(path, signature)
      for (const path of check.removed) copied.delete(path)
    }
  } finally {
    await rm(tmp, { force: true })
  }
}

/**
 * 进包的一份记忆文件字节解析一遍，解析完就丢：解析不了按读不全抛错（同按范围读时把它当读不出的文件）。
 * 伴生文件、锁文件形态的名字解析不出不算（按范围读时同样静默跳过，不算读不全），照样进包。
 */
function checkParses(path: string, data: Buffer, mtimeMs: number, loc: FileLocation, absOf: (path: string) => string): void {
  if (!isMemoryPath(path) || isCompanionLikeFileName(basename(path))) return
  if (!decodeFile(data.toString('utf8'), { path: absOf(path), loc, relPath: path, mtimeMs }).ok) throw new Error(`这个范围的记忆读不全，解析不了：${maskDiagnostic(absOf(path))}`)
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

/**
 * 一份包解压后的流。pipe 两头的错误都不转发：读文件出错（包不在、读不出）转给解压流，读包的人才会收到错误，不会一直等下去；
 * 解压流关了（包坏了、读到一半不读了）就关掉读文件的流，不占着这份包（Windows 上占着就换不掉、删不掉）。
 */
function gunzipped(path: string): Gunzip {
  const gunzip = createGunzip()
  const file = createReadStream(path)
  gunzip.on('close', () => { file.destroy() })
  file.on('error', (err: Error) => { gunzip.destroy(err) }).pipe(gunzip)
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
    await renameFile(next, path)
  } finally {
    await rm(next, { force: true })
  }
}

/**
 * 读包时的错误是不是包本身格式坏了：tar 半截或坏了（TarFormatError）、gzip 解不开（zlib 的错误码都以 Z_ 开头）。
 * 文件系统层面的（没有权限、磁盘出错）不算：包可能是好的，下次还读得出。
 */
function isMalformedPack(err: unknown): boolean {
  if (err instanceof TarFormatError) return true
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  return typeof code === 'string' && code.startsWith('Z_')
}

/** 一个文件此刻的签名；文件不在为 undefined。 */
async function signatureAt(path: string): Promise<Signature | undefined> {
  try {
    return signatureOf(await stat(path))
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return undefined
    throw err
  }
}

/**
 * 包里的一个条目和要去掉的几条记忆的关系：target 整个是它们的（记忆文件、历史版本），Buffer 是去掉它们成员行之后的索引页，
 * unsure 分不清（解析不了，或路径认不出是什么，又没写着是别的记忆），other 与它们无关。
 */
type EntryMatch = 'target' | 'unsure' | 'other' | Buffer

/** 插件写出的记忆文件都这样开头：id 是表头的第一个键。 */
const ID_HEAD = Buffer.from('---\nid: ')
const NEWLINE = 0x0a
const UNDERSCORE = 0x5f
const isLetter = (byte: number) => (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a)
const isDigitOrDash = (byte: number) => (byte >= 0x30 && byte <= 0x39) || byte === 0x2d

/**
 * 表头第一行就是一个普通的 id（同 mem_1a2b，不带引号、注释）：它是记忆自己的，字节里搜不到要找的 id 时就是别的记忆的，不用解析。
 * 写在别处的 id 行可能是嵌套对象里的，不在这里认。逐字节看，不切片、不转字符串。
 */
function startsWithPlainId(data: Buffer): boolean {
  if (data.length < ID_HEAD.length || data.compare(ID_HEAD, 0, ID_HEAD.length, 0, ID_HEAD.length) !== 0) return false
  let hasUnderscore = false
  for (let at = ID_HEAD.length; at < data.length; at++) {
    const byte = data[at]!
    if (byte === NEWLINE) return hasUnderscore
    if (byte === UNDERSCORE) hasUnderscore = true
    else if (!isLetter(byte) && !(isDigitOrDash(byte) && at > ID_HEAD.length)) return false
  }
  return false
}

/**
 * 逐条判断包里的条目是不是 ids 这几条记忆的，清包和只看不清共用。loc 是这个范围的位置（解析记忆文件要带）。
 *
 * 包里有几万个条目，逐条只做必要的判断：历史版本按路径认；字节里没有这几个 id、表头又以别的 id 开头的不解析。
 * id 加了引号或转义、折了行、没写（按路径派生）、不在第一行的，字节里搜不到也可能是它，照样解析；伴生文件形态的可能本来就解析不了，也解析。逐条解析、转成字符串的小分配会让进程峰值涨过上限。
 * 不带目录名前缀的旧格式包也走这里：路径里少了目录名，没写 id 的派生不出来，算分不清；路径认不出是记忆文件的，写着它的 id 也只算分不清。
 */
function entryMatcher(ids: ReadonlySet<string>, loc: FileLocation): (entry: TarEntry) => EntryMatch {
  const historyMarks = [...ids].map(id => `/${HISTORY_DIR}/${encodeURIComponent(id)}/`)
  const idBytes = [...ids].map(id => Buffer.from(id))
  // 不带引号的 id 里有空白时可以折行写，字节里就搜不到
  const hasSpace = [...ids].some(id => /\s/.test(id))
  const memberIds = new Set([...ids].map(memberKey))
  /**
   * 解析不了的一份：id 行写着别的 id 的是别的记忆的；没有表头、又没提到它们的，是系统或编辑器自己放的伴生文件、
   * 不带目录名前缀的旧格式包里的索引页，也不算。
   */
  const matchUnread = (entry: TarEntry, text: string): EntryMatch => {
    const written = writtenIdOf(text)
    if (typeof written === 'string') return ids.has(written) ? 'unsure' : 'other'
    const isForeignFile = written === undefined && !/^\uFEFF?---/.test(text) && (isCompanionLikeFileName(basename(entry.path)) || splitPackPath(entry.path) === undefined)
    return isForeignFile && !idBytes.some(id => entry.data.includes(id)) ? 'other' : 'unsure'
  }
  return (entry) => {
    if (entry.path.includes(`/${HISTORY_DIR}/`)) return historyMarks.some(mark => entry.path.includes(mark)) ? 'target' : 'other'
    if (entry.path.includes(`/${INDEX_DIR}/`)) {
      const text = entry.data.toString('utf8')
      const kept = withoutMemberKeys(text, memberIds)
      return kept === text ? 'other' : Buffer.from(kept)
    }
    const isMentioned = idBytes.some(id => entry.data.includes(id))
    if (!isMentioned && !hasSpace && startsWithPlainId(entry.data) && !isCompanionLikeFileName(basename(entry.path))) return 'other'
    const text = entry.data.toString('utf8')
    // 带目录名的路径就是相对记忆根的路径（记忆目录都在记忆根下）：没写 id 的文件按它派生 id，同记忆表读文件
    const decoded = decodeFile(text, { path: entry.path, loc, mtimeMs: entry.mtimeMs, ...(splitPackPath(entry.path) !== undefined ? { relPath: entry.path } : {}) })
    if (decoded.ok) return !ids.has(decoded.record.id) ? 'other' : isMemoryPath(entry.path) ? 'target' : 'unsure'
    return matchUnread(entry, text)
  }
}

/** 一份范围包里还有没有这几条记忆的原文（同 purgeScopePack 会去掉的，加上分不清的）；只看不清。包读不出时抛错。 */
export async function scopePackHolds(path: string, ids: ReadonlySet<string>, loc: FileLocation): Promise<boolean> {
  const match = entryMatcher(ids, loc)
  for await (const entry of tarEntries(gunzipped(path))) if (match(entry) !== 'other') return true
  return false
}

/**
 * 彻底删除、密钥硬删之后，从一份范围包里去掉这几条记忆的原文：它们的记忆文件（各目录的顶层和 .archive/ 里的，按解析出的 id 认）、
 * 各目录 .history/<id>/ 下的历史版本、_index/ 各页里它们的成员行（名称和摘要在行里）。别的条目原样拷过去。
 * 分不清是不是它们的条目（见 entryMatcher）也原样留着，这时 isComplete 为假：里面可能还有原文。loc 是这个范围的位置（解析记忆文件要带）。
 *
 * 读包、写临时文件在段外（几份大包要好几秒，不拖住别的写入）；换上新包、删包在写入段 inLock 里做，先核对这份包从开始读到现在变没变
 * （签名同拍包的锁内复核）：没变才换上；被换成了别的（开始了一次还原、另一次清包先换上了）就丢掉临时文件、按现在这份重来；
 * 已经不在（被清扫、还原删掉）就跳过，不复活。包本身格式坏了（gzip 解不开、tar 半截或坏了，见 isMalformedPack）时在段内删掉它，
 * 同样先核对；文件系统层面读不出（没有权限、磁盘出错）不删，同写临时文件、改名的错误一样照旧抛出。
 */
export async function purgeScopePack(path: string, ids: ReadonlySet<string>, loc: FileLocation, inLock: <T>(fn: () => Promise<T>) => Promise<T>): Promise<{ isComplete: boolean }> {
  const match = entryMatcher(ids, loc)
  for (;;) {
    const seen = await signatureAt(path)
    if (seen === undefined) return { isComplete: true }
    const next = tmpPathFor(path)
    let isComplete = true
    const edit = async function* (entries: AsyncIterable<TarEntry>) {
      for await (const entry of entries) {
        const matched = match(entry)
        if (matched === 'target') continue
        if (matched === 'unsure') isComplete = false
        yield typeof matched === 'string' ? entry : { path: entry.path, data: matched, mtimeMs: entry.mtimeMs }
      }
    }
    try {
      const source = gunzipped(path)
      let readError: unknown
      source.once('error', (err: Error) => { readError = err })
      let isMalformed = false
      try {
        await writePack(next, edit(tarEntries(source)))
      } catch (err) {
        if (!isMalformedPack(err instanceof TarFormatError ? err : readError)) throw err
        isMalformed = true
      }
      const isSettled = await inLock(async () => {
        const now = await signatureAt(path)
        if (now === undefined) return isComplete = true
        if (!sameSignature(seen, now)) return false
        if (isMalformed) {
          await rm(path, { force: true })
          isComplete = true
        } else await renameFile(next, path)
        return true
      })
      if (isSettled) return { isComplete }
    } finally {
      await rm(next, { force: true })
    }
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
 * memoryCount 是包里认得出的记忆文件数（不论要不要），foreignCount 是路径认不出所在记忆目录的条目数（见 PackEntry 的 foreign）。
 */
export interface ScopePackRead {
  records: Map<string, PackedRecord>
  history: Map<string, PackedVersion[]>
  index?: IndexFiles
  memoryCount: number
  foreignCount: number
}

/**
 * 包里按条目解出的一项：record 是一个解析得出的记忆文件；history 是一个历史版本（version() 现解析，解析不了为 undefined：
 * 只要其中几条的调用方不为别的版本付解析的开销；data 是版本文件原样的字节）；index 是 indexDirName 那个目录下 _index/ 的一个文件（page 为空是入口文件）；
 * foreign 是路径拆不出记忆目录名的条目（不带目录名前缀的旧格式包里全是这种），只用来判包的格式。
 */
export type PackEntry =
  | ({ kind: 'record' } & PackedRecord)
  | { kind: 'foreign' }
  | { kind: 'history'; dirName: string; memoryId: string; versionId: string; data: Buffer; version: () => HistoryVersion | undefined }
  | { kind: 'index'; page?: string; text: string }

/**
 * 流式按条目读一份范围包，不把整份包读进内存。解析不了的记忆文件跳过：拍包时它在范围里就是读不出的，还原认的是解析得出的那些。
 * loc 是这个范围的位置，解出的记录按它带上作用域；只吐 indexDirName 那个目录的主题索引。
 */
export async function* packEntries(path: string, loc: FileLocation, indexDirName: string | undefined): AsyncGenerator<PackEntry> {
  for await (const entry of tarEntries(gunzipped(path))) {
    const at = splitPackPath(entry.path)
    if (at === undefined) {
      yield { kind: 'foreign' }
      continue
    }
    const parts = at.rel.split('/')
    if (isMemoryPath(entry.path)) {
      // 包里的路径就是相对记忆根的路径：没写 id 的文件按它派生 id，同记忆表读文件、同 purgeScopePack
      const decoded = decodeFile(entry.data.toString('utf8'), { path: entry.path, loc, relPath: entry.path, mtimeMs: entry.mtimeMs })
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
  let foreignCount = 0
  for await (const entry of packEntries(path, loc, indexDirName)) {
    if (entry.kind === 'foreign') foreignCount++
    else if (entry.kind === 'record') {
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
  return { records, history, ...(index !== undefined ? { index } : {}), memoryCount, foreignCount }
}
