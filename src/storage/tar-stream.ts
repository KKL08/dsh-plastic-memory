/**
 * 流式 tar：按条目读、按条目写，只支持普通文件和 pax 扩展头的 path 键。产出是标准 tar（ustar + pax），系统 tar 能列、能解。
 * 快照包（governance/dream-snapshots.ts）用它：包可能有几万个文件、上百 MB 原文，整包进内存会把进程峰值抬到几百 MB，
 * 所以读的一侧一次只攒一个条目，写的一侧把头和内容直接拷进攒着的输出块、不为每个条目新建缓冲。
 */

const BLOCK = 512
/** 输出攒到这么大才交给下游写一次：几万个小条目逐条 write，流的开销比 gzip 本身还大。 */
const CHUNK_BYTES = 1 << 20
/** ustar 头里名字字段的长度：更长的、或不是可打印 ASCII 的路径另带一个 pax 头。 */
const NAME_BYTES = 100

/** tar 本身不完整或坏了（读到半截、头部校验和不对、size 不合法）：调用方按读不出处理。 */
export class TarFormatError extends Error {}

/** 读出的一个普通文件条目。data 引用解包流的块，调用方用完即弃，要留着就自己拷一份。 */
export interface TarEntry {
  path: string
  data: Buffer
  /** 头里记的修改时刻（精确到秒）。 */
  mtimeMs: number
}

/** 数值字段：八进制、补零、以 NUL 结尾，占满 len 字节。 */
function octal(n: number, len: number): string {
  return `${n.toString(8).padStart(len - 1, '0')}\0`
}

/** 名字字段里放得下、系统 tar 照原样读的写法：可打印 ASCII、不超过 100 字节；放不下的靠 pax 头给全路径。 */
function needsPax(path: string): boolean {
  return Buffer.byteLength(path) > NAME_BYTES || /[^\x20-\x7e]/.test(path)
}

/** 带 pax 头时名字字段里的占位：去掉非 ASCII，截到 100 字节（读的一方以 pax 的 path 为准）。 */
function placeholderName(path: string): string {
  return path.replace(/[^\x20-\x7e]/g, '_').slice(0, NAME_BYTES)
}

/** 一条 pax 记录「<长度> <键>=<值>\n」：长度含它自己的位数。 */
function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body)
  let len = bodyBytes + 1
  while (String(len).length + bodyBytes !== len) len = String(len).length + bodyBytes
  return Buffer.from(`${len}${body}`)
}

/** 在 out 的 at 处写一个 512 字节的 ustar 头（type 0 普通文件，x 是 pax 扩展头）。 */
function writeHeader(out: Buffer, at: number, name: string, size: number, type: '0' | 'x', mtimeMs: number): void {
  const h = out.subarray(at, at + BLOCK)
  h.fill(0)
  h.write(name, 0, NAME_BYTES, 'utf8')
  h.write(octal(0o644, 8), 100)
  h.write(octal(0, 8), 108)
  h.write(octal(0, 8), 116)
  h.write(octal(size, 12), 124)
  h.write(octal(Math.max(0, Math.floor(mtimeMs / 1000)), 12), 136)
  // 校验和按这 8 字节是空格算
  h.write('        ', 148)
  h.write(type, 156)
  h.write('ustar\0', 257)
  h.write('00', 263)
  let sum = 0
  for (const b of h) sum += b
  h.write(`${octal(sum, 7)} `, 148)
}

const paddingOf = (size: number) => (BLOCK - (size % BLOCK)) % BLOCK

/** 要写进包的一个普通文件：path 是包里的相对路径（/ 分隔），mtimeMs 记进头里（精确到秒）。 */
export interface TarSource {
  path: string
  data: Uint8Array
  mtimeMs: number
}

/**
 * 按条目写 tar：从 entries 逐个取条目，头和内容直接拷进攒着的输出块，攒满 1MB 吐一块，最后补两个全零块。
 * 下游按需拉（交给 stream.pipeline 时自带背压）；拷完一个条目才去取下一个，所以条目的 data 可以指向调用方复用的读缓冲。
 */
export async function* tarChunks(entries: AsyncIterable<TarSource>): AsyncGenerator<Buffer> {
  const out = new ChunkBuilder()
  for await (const { path, data, mtimeMs } of entries) {
    if (needsPax(path)) {
      const pax = paxRecord('path', path)
      yield* out.header(`PaxHeader/${placeholderName(path)}`.slice(0, NAME_BYTES), pax.length, 'x', mtimeMs)
      yield* out.copy(pax)
      yield* out.zeros(paddingOf(pax.length))
      yield* out.header(placeholderName(path), data.length, '0', mtimeMs)
    } else {
      yield* out.header(path, data.length, '0', mtimeMs)
    }
    yield* out.copy(data)
    yield* out.zeros(paddingOf(data.length))
  }
  yield* out.zeros(BLOCK * 2)
  if (out.used > 0) yield out.take()
}

/** 攒输出块：写满的块交出去（下游留着它的引用），换一块新的接着攒，不复用。 */
class ChunkBuilder {
  private chunk = Buffer.allocUnsafe(CHUNK_BYTES)
  used = 0

  take(): Buffer {
    const full = this.chunk.subarray(0, this.used)
    this.chunk = Buffer.allocUnsafe(CHUNK_BYTES)
    this.used = 0
    return full
  }

  *header(name: string, size: number, type: '0' | 'x', mtimeMs: number): Generator<Buffer> {
    if (CHUNK_BYTES - this.used < BLOCK) yield this.take()
    writeHeader(this.chunk, this.used, name, size, type, mtimeMs)
    this.used += BLOCK
  }

  *copy(data: Uint8Array): Generator<Buffer> {
    let from = 0
    while (from < data.length) {
      if (this.used === CHUNK_BYTES) yield this.take()
      const n = Math.min(data.length - from, CHUNK_BYTES - this.used)
      this.chunk.set(data.subarray(from, from + n), this.used)
      this.used += n
      from += n
    }
  }

  *zeros(n: number): Generator<Buffer> {
    let left = n
    while (left > 0) {
      if (this.used === CHUNK_BYTES) yield this.take()
      const k = Math.min(left, CHUNK_BYTES - this.used)
      this.chunk.fill(0, this.used, this.used + k)
      this.used += k
      left -= k
    }
  }
}

/** 头里一个以 NUL 结尾的文本字段。 */
function field(h: Buffer, start: number, len: number): string {
  const raw = h.subarray(start, start + len)
  const end = raw.indexOf(0)
  return raw.subarray(0, end === -1 ? len : end).toString('utf8')
}

/** pax 扩展头里 path 键的值（没有为 undefined）。按记录自带的长度切，值里有换行、等号也不会切错。 */
function paxPath(data: Buffer): string | undefined {
  let path: string | undefined
  let at = 0
  while (at < data.length) {
    const space = data.indexOf(0x20, at)
    if (space === -1) break
    const len = Number(data.subarray(at, space).toString('ascii'))
    if (!(len > 0)) break
    const record = data.subarray(space + 1, at + len - 1).toString('utf8')
    const eq = record.indexOf('=')
    if (record.slice(0, eq) === 'path') path = record.slice(eq + 1)
    at += len
  }
  return path
}

/** 解包流的块排成的队列：取前 n 字节时落在第一块里就直接切，跨块才拼一次；跳过的字节不拷。 */
class ByteQueue {
  private parts: Buffer[] = []
  private size = 0

  /** 队里还有多少字节。 */
  get length(): number {
    return this.size
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return
    this.parts.push(chunk)
    this.size += chunk.length
  }

  /** 取出前 n 字节（调用方先确认 length 够）。 */
  shift(n: number): Buffer {
    const first = this.parts[0]
    if (first !== undefined && first.length >= n) {
      this.drop(n)
      return first.subarray(0, n)
    }
    const out = Buffer.allocUnsafe(n)
    let at = 0
    while (at < n) {
      const part = this.parts[0]!
      const k = Math.min(n - at, part.length)
      part.copy(out, at, 0, k)
      this.drop(k)
      at += k
    }
    return out
  }

  /** 丢掉前 n 字节（调用方先确认 length 够）。 */
  drop(n: number): void {
    this.size -= n
    let left = n
    while (left > 0) {
      const part = this.parts[0]!
      if (part.length > left) {
        this.parts[0] = part.subarray(left)
        return
      }
      this.parts.shift()
      left -= part.length
    }
  }
}

/** 头里记的校验和对不对：按 tar 的规矩，把校验和那 8 字节当成空格，其余字节按无符号相加。 */
function isChecksumValid(h: Buffer): boolean {
  const recorded = field(h, 148, 8).trim()
  if (!/^[0-7]+$/.test(recorded)) return false
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!
  return sum === parseInt(recorded, 8)
}

/** 头里记的内容长度：只认八进制数字，别的写法（含空字段）当坏头。 */
function sizeOf(h: Buffer): number {
  const raw = field(h, 124, 12).trim()
  if (!/^[0-7]+$/.test(raw)) throw new TarFormatError('tar 头里的 size 不是八进制数')
  return parseInt(raw, 8)
}

/**
 * 按条目读 tar（输入通常是 createGunzip 解出来的流）：一次只攒一个条目，只吐普通文件；目录和别的种类跳过。
 * pax 扩展头的 path 盖过下一个条目的名字；ustar 的 prefix 字段拼在名字前面。读到结尾的全零块就不再吐条目，
 * 但把输入读到底才返回：gzip 的校验和、长度在流的末尾才核，中途坏掉的字节可能恰好解出一个全零块，不读到底就成了静默截断。
 * 读到半截（流完了还没见到全零块）、头部校验和不对、size 不合法，抛 TarFormatError。
 */
export async function* tarEntries(src: AsyncIterable<Buffer>): AsyncGenerator<TarEntry> {
  const queue = new ByteQueue()
  let header: { h: Buffer; size: number } | undefined
  let pendingPath: string | undefined
  let isEnded = false
  for await (const chunk of src) {
    if (isEnded) continue
    queue.push(chunk)
    for (;;) {
      if (header === undefined) {
        if (queue.length < BLOCK) break
        const h = queue.shift(BLOCK)
        if (h.every(b => b === 0)) {
          isEnded = true
          break
        }
        if (!isChecksumValid(h)) throw new TarFormatError('tar 头的校验和不对')
        header = { h, size: sizeOf(h) }
      }
      const { h, size } = header
      if (queue.length < size + paddingOf(size)) break
      const data = queue.shift(size)
      queue.drop(paddingOf(size))
      header = undefined
      const type = String.fromCharCode(h[156]!)
      if (type === 'x') {
        pendingPath = paxPath(data) ?? pendingPath
        continue
      }
      if (type === '0' || type === '\0') {
        const prefix = field(h, 345, 155)
        const name = field(h, 0, NAME_BYTES)
        yield { path: pendingPath ?? (prefix === '' ? name : `${prefix}/${name}`), data, mtimeMs: parseInt(field(h, 136, 12).trim() || '0', 8) * 1000 }
      }
      pendingPath = undefined
    }
  }
  if (!isEnded) throw new TarFormatError('tar 包读到半截：没读到结尾的全零块')
}
