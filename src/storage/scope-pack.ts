import { createReadStream, createWriteStream } from 'node:fs'
import { open, readdir, readFile, rename, rm, stat, type FileHandle } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip } from 'node:zlib'
import { ARCHIVE_DIR, HISTORY_DIR, isMemoryFileName } from './paths.ts'
import { errnoCode, tmpPathFor } from './state-files.ts'
import { INDEX_DIR } from './index-store.ts'
import { tarChunks, tarEntries, type TarSource } from './tar-stream.ts'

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

/** 锁内复核有对不上的：按这份改动流式重写包（去掉变了的、消失的，补上锁内重读的），写临时文件再换掉原来的。 */
async function rewritePack(path: string, changed: readonly TarSource[], removed: ReadonlySet<string>): Promise<void> {
  const replaced = new Set(changed.map(c => c.path))
  const next = tmpPathFor(path)
  try {
    await writePack(next, (async function* () {
      for await (const entry of tarEntries(createReadStream(path).pipe(createGunzip()))) {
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
