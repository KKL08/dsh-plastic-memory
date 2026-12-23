import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip, createGzip, gzipSync } from 'node:zlib'
import { TarFormatError, tarChunks, tarEntries } from '../../src/storage/tar-stream.ts'
import { canTarChineseNames } from '../helpers/platform.ts'

// 快照包用的流式 tar：我们写的包系统 tar 读得出，系统 tar 打的包我们读得出（路径和内容都对）。
// 系统 tar 是进程边界：直接调本机的 tar；macOS 上关掉 AppleDouble 伴生文件，免得它往包里塞 ._ 条目；
// 区域设成 UTF-8，tar -t 才原样列出中文名（不然按八进制转义）。

const LONG = `${'很长的中文目录名'.repeat(3)}/${'超过一百字节的中文记忆文件名'.repeat(2)}.md`
const FILES: ReadonlyArray<{ path: string; data: Buffer }> = [
  { path: 'a.md', data: Buffer.from('---\nid: mem_a\n---\n正文\n') },
  { path: '.archive/旧的.md', data: Buffer.from('归档的正文') },
  { path: '.history/mem_a/v1.json', data: Buffer.from('{"v":1}') },
  { path: '_index/topics/发版.md', data: Buffer.from('- [[mem_a]]\n') },
  { path: '空文件.md', data: Buffer.alloc(0) },
  { path: LONG, data: Buffer.from('长路径的内容') },
  // 跨过写入攒块的边界（1MB）
  { path: 'big.bin', data: Buffer.alloc(1_500_000, 7) },
]

let dir: string
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-tar-')) })
afterEach(async () => { await rm(dir, { recursive: true, force: true }) })

// 中文路径要在 UTF-8 的 locale 下才按原样列出、解出：Linux（CI）上一定有 C.UTF-8，macOS 上没有它，用 en_US.UTF-8
const UTF8_LOCALE = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8'
const systemTar = (args: string[], cwd: string) => execFileSync('tar', args, { cwd, env: { ...process.env, COPYFILE_DISABLE: '1', LC_ALL: UTF8_LOCALE }, maxBuffer: 1 << 26 }).toString('utf8')

async function writePack(path: string, files: typeof FILES): Promise<void> {
  async function* entries() {
    for (const f of files) yield { ...f, mtimeMs: Date.UTC(2026, 0, 2) }
  }
  await pipeline(Readable.from(tarChunks(entries())), createGzip(), createWriteStream(path))
}

/** 内容逐字节相同：大文件用 Buffer.equals 比，深比较按元素逐个比 1.5MB 要好几秒。 */
const isSame = (a: Buffer | undefined, b: Buffer) => a !== undefined && a.equals(b)

async function readPack(path: string): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  for await (const e of tarEntries(createReadStream(path).pipe(createGunzip()))) out.set(e.path, Buffer.from(e.data))
  return out
}

describe('和系统 tar 互读', () => {
  it.skipIf(!canTarChineseNames)('我们写的包：系统 tar 列出同样的路径，解出同样的内容（含超过 100 字节的中文路径、空文件、大文件）', async () => {
    const pack = join(dir, 'ours.tgz')
    await writePack(pack, FILES)
    const listed = systemTar(['-tzf', pack], dir).split('\n').filter(l => l !== '')
    expect(listed.sort()).toEqual(FILES.map(f => f.path).sort())
    const out = join(dir, 'out')
    await mkdir(out)
    systemTar(['-xzf', pack], out)
    for (const f of FILES) expect(isSame(await readFile(join(out, f.path)), f.data), f.path).toBe(true)
  })

  it.skipIf(!canTarChineseNames)('系统 tar 打的包：我们按条目读出同样的路径和内容，目录条目不吐出', async () => {
    const src = join(dir, 'src')
    for (const f of FILES) {
      await mkdir(join(src, dirname(f.path)), { recursive: true })
      await writeFile(join(src, f.path), f.data)
    }
    const pack = join(dir, 'theirs.tgz')
    // 指明 pax：GNU tar 默认的格式把长路径写成它自己的 L 条目，我们只认 pax 的 path 键（spec 定的范围）
    systemTar(['--format=pax', '-czf', pack, '.'], src)
    const read = await readPack(pack)
    const files = new Map([...read].map(([p, data]) => [p.replace(/^\.\//, ''), data]))
    expect([...files.keys()].sort()).toEqual(FILES.map(f => f.path).sort())
    for (const f of FILES) expect(isSame(files.get(f.path), f.data), f.path).toBe(true)
  })

  it('我们写、我们读：顺序和内容原样', async () => {
    const pack = join(dir, 'self.tgz')
    await writePack(pack, FILES)
    const read = [...(await readPack(pack))]
    expect(read.map(([p]) => p)).toEqual(FILES.map(f => f.path))
    for (const [i, [, data]] of read.entries()) expect(isSame(data, FILES[i]!.data), FILES[i]!.path).toBe(true)
  })
})

/** 整个 tar（不压缩）攒成一块：坏包用例在它上面截断、改字节。 */
async function tarBytes(files: typeof FILES): Promise<Buffer> {
  async function* entries() {
    for (const f of files) yield { ...f, mtimeMs: Date.UTC(2026, 0, 2) }
  }
  const parts: Buffer[] = []
  for await (const c of tarChunks(entries())) parts.push(Buffer.from(c))
  return Buffer.concat(parts)
}

/** 把 tar 字节压成一份完整的 gzip 再按条目读：gzip 本身没坏，坏的只在 tar 里。 */
async function readGzipped(tar: Buffer): Promise<Map<string, Buffer>> {
  const out = new Map<string, Buffer>()
  for await (const e of tarEntries(Readable.from([gzipSync(tar)]).pipe(createGunzip()))) out.set(e.path, Buffer.from(e.data))
  return out
}

/** 改头里的一个字段后按规矩重算校验和：校验和对、字段本身不对。 */
function rewriteField(h: Buffer, start: number, value: string): void {
  h.write(value, start)
  h.write('        ', 148)
  let sum = 0
  for (const b of h) sum += b
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
}

describe('读到坏包', () => {
  it('解包流按很碎的块来（每块 7 字节）：条目照样拼对', async () => {
    const files = FILES.filter(f => f.path !== 'big.bin')
    const tar = await tarBytes(files)
    const pieces = Array.from({ length: Math.ceil(tar.length / 7) }, (_, i) => tar.subarray(i * 7, i * 7 + 7))
    const read: Array<[string, Buffer]> = []
    for await (const e of tarEntries(Readable.from(pieces))) read.push([e.path, Buffer.from(e.data)])
    expect(read.map(([p]) => p)).toEqual(files.map(f => f.path))
    for (const [i, [, data]] of read.entries()) expect(isSame(data, files[i]!.data), files[i]!.path).toBe(true)
  })

  it('读到半截（gzip 完整、tar 在大文件中间断了）：报 TarFormatError，不当成读完', async () => {
    const tar = await tarBytes(FILES)
    await expect(readGzipped(tar.subarray(0, tar.length - 700_000))).rejects.toThrow(TarFormatError)
  })

  it('条目都完整、只少了结尾的全零块：也报 TarFormatError', async () => {
    const tar = await tarBytes(FILES)
    await expect(readGzipped(tar.subarray(0, tar.length - 1024))).rejects.toThrow(TarFormatError)
  })

  it('头部校验和不对（第二个条目的名字被改了一个字节）：报 TarFormatError', async () => {
    const tar = await tarBytes(FILES)
    // 第一个条目 a.md 的内容不满 512 字节，第二个头从 1024 开始
    tar[1024] = tar[1024]! ^ 0x01
    await expect(readGzipped(tar)).rejects.toThrow(TarFormatError)
  })

  it('size 字段不是八进制（校验和照算对）：报 TarFormatError，不卡死', async () => {
    const tar = await tarBytes(FILES)
    rewriteField(tar.subarray(1024, 1536), 124, 'zzzzzzzzzzz\0')
    await expect(readGzipped(tar)).rejects.toThrow(TarFormatError)
  })
})
