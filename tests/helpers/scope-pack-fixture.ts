import { createWriteStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, join, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGzip } from 'node:zlib'
import { ARCHIVE_DIR, HISTORY_DIR, isMemoryFileName } from '../../src/storage/paths.ts'
import { INDEX_DIR } from '../../src/storage/index-store.ts'
import { tarChunks, type TarSource } from '../../src/storage/tar-stream.ts'

// 手造的范围包（还原用例「包的格式对不上」那几条用）：正常的还原用例都走真拍包。

/** 一个记忆目录里要进包的文件（相对路径，/ 分隔）：顶层记忆文件（不含 MEMORY.md），.archive/、.history/、_index/ 下的 .md。 */
async function truthOf(dir: string): Promise<string[]> {
  const out: string[] = []
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const rel = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')
    const top = rel.split('/')[0]!
    if (rel.includes('/') ? [ARCHIVE_DIR, HISTORY_DIR, INDEX_DIR].includes(top) : isMemoryFileName(rel)) out.push(rel)
  }
  return out.sort()
}

/**
 * 把几个记忆目录拍成一份包，返回顶层加归档的记忆文件数。路径默认带目录名前缀；isPrefixed: false 造一份不带前缀的
 * （格式对不上的包：还原认不出里面的记忆）。
 */
export async function packDirs(dirs: readonly string[], dest: string, opts: { isPrefixed?: boolean } = {}): Promise<{ count: number }> {
  let count = 0
  const sources = async function* (): AsyncGenerator<TarSource> {
    for (const dir of dirs) {
      for (const rel of await truthOf(dir)) {
        const parts = rel.split('/')
        if (parts.length === 1 || (parts.length === 2 && parts[0] === ARCHIVE_DIR)) count++
        const path = join(dir, rel)
        yield { path: opts.isPrefixed === false ? rel : `${basename(dir)}/${rel}`, data: await readFile(path), mtimeMs: (await stat(path)).mtimeMs }
      }
    }
  }
  await pipeline(Readable.from(tarChunks(sources())), createGzip(), createWriteStream(dest))
  return { count }
}
