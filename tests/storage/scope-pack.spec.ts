import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createReadStream, fstatSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createGunzip, gunzipSync, gzipSync, inflateRawSync } from 'node:zlib'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { deriveFileId, GLOBAL_DIR, HISTORY_DIR, INDEX_FILE } from '../../src/storage/paths.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../../src/storage/history.ts'
import { encodeRecord } from '../../src/storage/frontmatter.ts'
import { tarEntries } from '../../src/storage/tar-stream.ts'
import { packScopeDirs, purgeScopePack, readScopePack, scopePackHolds } from '../../src/storage/scope-pack.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { writeTopicIndex } from '../helpers/topic-fixture.ts'
import { packDirs } from '../helpers/scope-pack-fixture.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { INDEX_DIR, INDEX_TOPICS_DIR } from '../../src/storage/index-store.ts'
import { memberKeys } from '../../src/topic-index.ts'

// 整份打包一个范围目录：锁外复制字节、锁内 stat 复核、对不上的重拷。
// 「另一进程在复制期间写入」用写入段这道缝模拟：进段之前先做一次真写入（真文件、真写锁）。

const T0 = 1_800_000_000_000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-scope-pack-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const versionOf = (r: MemoryRecord, versionId: string): HistoryVersion => ({ versionId, record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [] })

/** 本进程此刻开着的文件的 inode（逐个描述符问一遍，不依赖 /dev/fd）。 */
function openInodes(): number[] {
  return Array.from({ length: 256 }, (_, fd) => { try { return fstatSync(fd).ino } catch { return -1 } })
}

async function readPack(path: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for await (const e of tarEntries(createReadStream(path).pipe(createGunzip()))) out.set(e.path, e.data.toString('utf8'))
  return out
}

/** 范围目录里四样真相（顶层记忆文件、.archive/、.history/、_index/ 下的 .md）的相对路径和内容。 */
async function truthOf(dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue
    const rel = relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')
    if (rel === INDEX_FILE || (rel.includes('/') && !/^(\.archive|\.history|_index)\//.test(rel))) continue
    out.set(rel, await readFile(join(dir, rel), 'utf8'))
  }
  return out
}

describe('锁外复制、锁内复核', () => {
  it('复制期间别处改了一条、软删了一条、补了一个历史版本：包里是改后的整条和它的历史版本，软删的只在归档里', async () => {
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const table = new FileTable({ root, stats, log: quiet, now: () => T0 })
    const store = new MemoryStore(table, quiet, stats)
    const dir = join(root, GLOBAL_DIR)
    const a = record({ id: 'mem_a', name: '甲', content: '甲的正文', createdAt: T0, updatedAt: T0 })
    for (const r of [a, record({ id: 'mem_b', name: '乙', createdAt: T0, updatedAt: T0 }), record({ id: 'mem_c', name: '丙', createdAt: T0, updatedAt: T0 })]) await store.create(r)
    await store.softDelete({ id: 'mem_c' })
    await table.history.write({ dir, loc: { scope: 'global' } }, versionOf(a, '20261101T000000000Z'))
    const before = await truthOf(dir)

    const dest = join(root, 'pack.tgz')
    // 头一次进写入段是锁内复核：在它之前改（复制期间）；之后那次是改名到位
    let isCopying = true
    const { count } = await packScopeDirs([dir], dest, { scope: 'global' }, async (fn) => {
      if (isCopying) {
        isCopying = false
        await store.update({ id: 'mem_a' }, r => ({ ...r, content: '甲改后的正文', updatedAt: T0 + 1 }))
        await table.history.write({ dir, loc: { scope: 'global' } }, versionOf((await store.get('mem_a'))!, '20261102T000000000Z'))
        await store.softDelete({ id: 'mem_b' })
      }
      return store.writeSection(fn)
    })
    const after = await truthOf(dir)
    expect(after).not.toEqual(before)
    const files = await readPack(dest)
    expect(files).toEqual(new Map([...after].map(([rel, text]) => [`${GLOBAL_DIR}/${rel}`, text])))
    expect([...files.keys()].filter(p => p.endsWith('乙.md'))).toEqual([`${GLOBAL_DIR}/.archive/乙.md`])
    expect([...files.keys()].filter(p => p.startsWith(`${GLOBAL_DIR}/${HISTORY_DIR}/mem_a/`))).toHaveLength(2)
    expect(count).toBe(3)
  })

  it('复制期间别处原地改写了一条（同一个 inode，大小变了）：锁内复核认出来，包里是改后的内容', async () => {
    const dir = join(root, GLOBAL_DIR)
    await mkdir(dir)
    const path = join(dir, '甲.md')
    const memory = (content: string) => encodeRecord(record({ id: 'mem_a', name: '甲', content, createdAt: T0, updatedAt: T0 }), {})
    await writeFile(path, memory('改前'))
    const ino = (await stat(path)).ino
    const dest = join(root, 'pack.tgz')
    let isCopying = true
    await packScopeDirs([dir], dest, { scope: 'global' }, async (fn) => {
      if (isCopying) {
        isCopying = false
        await writeFile(path, memory('原地改后的更长的正文'))
        expect((await stat(path)).ino).toBe(ino)
      }
      return fn()
    })
    expect((await readPack(dest)).get(`${GLOBAL_DIR}/甲.md`)).toBe(memory('原地改后的更长的正文'))
  })

  it('记忆文件解析不了：按读不全报错，不留包也不留临时文件；伴生文件、锁文件形态的名字解析不了不算，照样进包', async () => {
    const dir = join(root, GLOBAL_DIR)
    await mkdir(dir)
    await writeFile(join(dir, '甲.md'), encodeRecord(record({ id: 'mem_a', name: '甲', createdAt: T0, updatedAt: T0 }), {}))
    await writeFile(join(dir, '._甲.md'), Buffer.from([0, 5, 22, 7, 0, 2, 0, 0]))
    await writeFile(join(dir, '.#乙.md'), '锁文件')
    const dest = join(root, 'pack.tgz')
    expect(await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())).toEqual({ count: 3 })
    expect([...(await readPack(dest)).keys()].sort()).toEqual([`${GLOBAL_DIR}/.#乙.md`, `${GLOBAL_DIR}/._甲.md`, `${GLOBAL_DIR}/甲.md`])
    await rm(dest)
    await writeFile(join(dir, '坏.md'), '没有 frontmatter')
    await expect(packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())).rejects.toThrow(`这个范围的记忆读不全，解析不了：${join(dir, '坏.md')}`)
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })

  it('目录还没有（项目还没写过）：一份空包，条数 0；写成之前不占目标路径，写成后不留临时文件', async () => {
    const dest = join(root, 'pack.tgz')
    expect(await packScopeDirs([], dest, { scope: 'global' }, async (fn) => {
      expect(await readdir(root)).toEqual([expect.stringMatching(/^pack\.tgz\.tmp-\d+-[a-z0-9]+$/)])
      return fn()
    })).toEqual({ count: 0 })
    expect(await readPack(dest)).toEqual(new Map())
    expect(await packScopeDirs([join(root, 'nowhere')], dest, { scope: 'global' }, fn => fn())).toEqual({ count: 0 })
    expect(await readdir(root)).toEqual(['pack.tgz'])
  })

  it('最后改名到位也在写入段里：进段之前目标路径还没有包，出段时已经换上', async () => {
    const dir = join(root, GLOBAL_DIR)
    await mkdir(dir)
    await writeFile(join(dir, '甲.md'), encodeRecord(record({ id: 'mem_a', name: '甲', createdAt: T0, updatedAt: T0 }), {}))
    const dest = join(root, 'pack.tgz')
    const seen: Array<{ before: boolean; after: boolean }> = []
    const has = async () => (await readdir(root)).includes('pack.tgz')
    await packScopeDirs([dir], dest, { scope: 'global' }, async (fn) => {
      const before = await has()
      const value = await fn()
      seen.push({ before, after: await has() })
      return value
    })
    expect(seen.at(-1)).toEqual({ before: false, after: true })
  })
})

describe('复核和发布之间的空档：彻底删除并清包', () => {
  /**
   * 甲、乙两条（乙带一个历史版本）拍包；第一次进写入段（锁内复核）之后、下一次进写入段之前，模拟一次彻底删除乙：删掉它的文件和历史版本，
   * 再按清包的做法清一遍目标路径上的包（这时它要么已经发布、要么还没有）。isChangedFirst 是复制期间先改一条甲，让第一次复核就有变化。
   */
  async function deletedBetweenCheckAndPublish(isChangedFirst: boolean) {
    const dir = join(root, GLOBAL_DIR)
    await mkdir(dir)
    const memory = (id: string, name: string, content = `${name}的正文`) => encodeRecord(record({ id, name, content, createdAt: T0, updatedAt: T0 }), {})
    await writeFile(join(dir, '甲.md'), memory('mem_a', '甲'))
    await writeFile(join(dir, '乙.md'), memory('mem_b', '乙'))
    const b = record({ id: 'mem_b', name: '乙', createdAt: T0, updatedAt: T0 })
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const table = new FileTable({ root, stats, log: quiet, now: () => T0 })
    await table.history.write({ dir, loc: { scope: 'global' } }, versionOf(b, '20261101T000000000Z'))
    const dest = join(root, 'pack.tgz')
    let calls = 0
    const inLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      calls++
      if (calls === 1 && isChangedFirst) await writeFile(join(dir, '甲.md'), memory('mem_a', '甲', '复制期间改过的正文'))
      const value = await fn()
      if (calls === 1) {
        await rm(join(dir, '乙.md'))
        await rm(join(dir, HISTORY_DIR, 'mem_b'), { recursive: true })
        await purgeScopePack(dest, new Set(['mem_b']), { scope: 'global' }, f => f())
      }
      return value
    }
    await packScopeDirs([dir], dest, { scope: 'global' }, inLock)
    return { files: await readPack(dest), dir }
  }

  it('复核没有变化、发布之前彻底删除了一条：发布出来的包里没有它', async () => {
    const { files } = await deletedBetweenCheckAndPublish(false)
    expect([...files.keys()].filter(p => p.includes('乙') || p.includes('mem_b'))).toEqual([])
    expect(files.has(`${GLOBAL_DIR}/甲.md`)).toBe(true)
  })

  it('复核有变化、段外重写期间彻底删除了一条：回来再复核，发布出来的包里没有它，有改后的那条', async () => {
    const { files, dir } = await deletedBetweenCheckAndPublish(true)
    expect([...files.keys()].filter(p => p.includes('乙') || p.includes('mem_b'))).toEqual([])
    expect(files.get(`${GLOBAL_DIR}/甲.md`)).toBe(await readFile(join(dir, '甲.md'), 'utf8'))
  })
})

describe('读包', () => {
  it('包不在：读的时候报错，不一直等下去', async () => {
    await expect(readScopePack(join(root, 'none.tgz'), new Set(['mem_a']), { scope: 'global' }, GLOBAL_DIR)).rejects.toThrow(/ENOENT/)
  })
})

describe('中段坏了的包：读到流的末尾，按包读不出处理', () => {
  const COUNT = 20

  /**
   * 固定内容、固定时间戳的二十条记忆拍成一份包，再找一个位置：翻转一个比特后 gzip 照样解得下去，解出来的 tar 中途冒出一个全零块
   * （读到那里就停、不读到流末尾核 CRC 的话，读出来是前面一截，不报错）。按位置顺序找第一个，同一份包每次是同一个位置。
   */
  async function midStreamBroken(): Promise<{ dir: string; bad: Buffer }> {
    const dir = join(root, GLOBAL_DIR)
    await mkdir(dir, { recursive: true })
    for (let i = 0; i < COUNT; i++) {
      const path = join(dir, `m${String(i).padStart(2, '0')}.md`)
      await writeFile(path, encodeRecord(record({ id: `mem_${i}`, name: `m${i}`, content: `第${i}条的正文。`.repeat(50), createdAt: T0, updatedAt: T0 }), {}))
      await utimes(path, T0 / 1000, T0 / 1000)
    }
    const path = join(root, 'fixture.tgz')
    await packScopeDirs([dir], path, { scope: 'global' }, fn => fn())
    const good = await readFile(path)
    await rm(path)
    for (const mask of [1, 128, 255]) {
      for (let at = 10; at < good.length - 8; at++) {
        const bad = Buffer.from(good)
        bad[at] = bad[at]! ^ mask
        // 跳过 CRC 只解 deflate 数据，按 tar 读：解不下去、tar 头坏了的不是要找的位置
        const entries: string[] = []
        try {
          const tar = inflateRawSync(bad.subarray(10, bad.length - 8))
          for await (const entry of tarEntries((async function* () { yield tar })())) entries.push(entry.path)
        } catch {
          continue
        }
        if (entries.length > 0 && entries.length < COUNT) return { dir, bad }
      }
    }
    throw new Error('这份夹具找不到解出中途全零块的位置：压缩参数变了，换一份夹具内容')
  }

  it('读包：报错，不当成只有前面那几条', async () => {
    const { bad } = await midStreamBroken()
    const path = join(root, 'bad.tgz')
    await writeFile(path, bad)
    await expect(readScopePack(path, new Set(['mem_0']), { scope: 'global' }, GLOBAL_DIR)).rejects.toMatchObject({ code: expect.stringMatching(/^Z_/) })
  })

  it('清包：按包读不出删掉，不写回前面那一截', async () => {
    const { bad } = await midStreamBroken()
    const path = join(root, 'bad.tgz')
    await writeFile(path, bad)
    await purgeScopePack(path, new Set(['mem_0']), { scope: 'global' }, fn => fn())
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })

  it('拍包时锁内复核要重写临时包、临时包中段坏了：拍包报错，不留包，不把前面那一截当成拍好的包', async () => {
    const { dir, bad } = await midStreamBroken()
    const dest = join(root, 'pack.tgz')
    let isFirst = true
    const inLock = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (isFirst) {
        isFirst = false
        // 复制完、锁内复核之前：临时包换成中段坏了的那份（同样的内容），再改一条让复核重写临时包
        const tmp = (await readdir(root)).find(n => n.startsWith('pack.tgz.'))!
        await writeFile(join(root, tmp), bad)
        await writeFile(join(dir, 'm00.md'), encodeRecord(record({ id: 'mem_0', name: 'm0', content: '复制期间改过', createdAt: T0, updatedAt: T0 + 1 }), {}))
      }
      return fn()
    }
    await expect(packScopeDirs([dir], dest, { scope: 'global' }, inLock)).rejects.toMatchObject({ code: expect.stringMatching(/^Z_/) })
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })
})

describe('彻底删除后清包', () => {
  /** 一个全局目录：甲（有两个历史版本）、乙在用，丙已删进归档；甲乙在主题「发版」，丙在「未整理」。拍成一份包。 */
  async function packed() {
    const stats = new InMemoryBatchKvTable<RecallStats>()
    const table = new FileTable({ root, stats, log: quiet, now: () => T0 })
    const store = new MemoryStore(table, quiet, stats)
    const dir = join(root, GLOBAL_DIR)
    const a = record({ id: 'mem_a', name: '甲', content: '甲的原文', createdAt: T0, updatedAt: T0 })
    for (const r of [a, record({ id: 'mem_b', name: '乙', createdAt: T0, updatedAt: T0 }), record({ id: 'mem_c', name: '丙', content: '丙的原文', createdAt: T0, updatedAt: T0 })]) await store.create(r)
    await store.softDelete({ id: 'mem_c' })
    for (const v of ['20261101T000000000Z', '20261102T000000000Z']) await table.history.write({ dir, loc: { scope: 'global' } }, versionOf(a, v))
    await table.history.write({ dir, loc: { scope: 'global' } }, versionOf((await store.get('mem_b'))!, '20261103T000000000Z'))
    await writeTopicIndex(dir, [{ name: '发版', members: ['mem_a', 'mem_b'] }], ['mem_c'])
    const dest = join(root, 'pack.tgz')
    await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())
    return { dest, before: await readPack(dest), store, dir }
  }

  /** 再拍一份新包（乙改过）放在一边：模拟另一处（还原拍还原前包、拍运行前包）换上的新包。 */
  async function newerPack(store: MemoryStore, dir: string): Promise<string> {
    await store.update({ id: 'mem_b' }, r => ({ ...r, content: '乙改过的原文', updatedAt: T0 + 1 }))
    const path = join(root, 'newer.tgz')
    await packScopeDirs([dir], path, { scope: 'global' }, fn => fn())
    return path
  }

  /** 写入段：头一次进段之前先做 before（模拟清包读包期间别处做的事），之后照常。 */
  function sectionAfter(before: () => Promise<void>): <T>(fn: () => Promise<T>) => Promise<T> {
    let isFirst = true
    return async (fn) => {
      if (isFirst) {
        isFirst = false
        await before()
      }
      return fn()
    }
  }

  const leftovers = async () => (await readdir(root)).filter(n => n.includes('.tgz.tmp-'))

  it('去掉这几条的记忆文件（含归档里的）、它们的历史版本、主题页里的成员行；别的条目逐字节不变，不留临时文件', async () => {
    const { dest, before } = await packed()
    await purgeScopePack(dest, new Set(['mem_a', 'mem_c']), { scope: 'global' }, fn => fn())
    const after = await readPack(dest)
    expect([...after.values()].some(text => text.includes('甲的原文') || text.includes('丙的原文'))).toBe(false)
    expect([...after.keys()].filter(p => p.includes('mem_a') || p.endsWith('甲.md') || p.endsWith('丙.md'))).toEqual([])
    const page = (files: Map<string, string>) => [...files].find(([p]) => p.startsWith(`${GLOBAL_DIR}/${INDEX_DIR}/${INDEX_TOPICS_DIR}/t0`))![1]
    const unsorted = (files: Map<string, string>) => [...files].find(([p]) => p.endsWith('_unsorted.md'))![1]
    expect(memberKeys(page(before))).toEqual(['mem_a', 'mem_b'])
    expect(memberKeys(page(after))).toEqual(['mem_b'])
    expect(memberKeys(unsorted(after))).toEqual([])
    // 其余条目：路径和内容都和清之前一样
    const untouched = [...before].filter(([p]) => !p.includes('mem_a') && !p.endsWith('甲.md') && !p.endsWith('丙.md') && !p.includes(`/${INDEX_DIR}/${INDEX_TOPICS_DIR}/`))
    expect(untouched.length).toBeGreaterThanOrEqual(3)
    for (const [p, text] of untouched) expect(after.get(p)).toBe(text)
    expect(await readdir(root)).toEqual(expect.arrayContaining(['pack.tgz']))
    expect((await readdir(root)).filter(n => n.startsWith('pack.tgz.'))).toEqual([])
  })

  it('没写 id 的手建文件（拍包时还没补上 id）：按路径派生的 id 认得出，清掉它，别的条目照旧', async () => {
    const { dest, dir } = await packed()
    const hand = join(dir, '手建.md')
    await writeFile(hand, '---\nname: 手建\ntype: preference\n---\n\n手建的原文\n')
    await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())
    const before = await readPack(dest)
    const id = deriveFileId(relative(root, hand))
    expect(before.get(`${GLOBAL_DIR}/手建.md`)).not.toContain(id)
    await purgeScopePack(dest, new Set([id]), { scope: 'global' }, fn => fn())
    const after = await readPack(dest)
    expect(after.has(`${GLOBAL_DIR}/手建.md`)).toBe(false)
    expect([...after.keys()].sort()).toEqual([...before.keys()].filter(p => p !== `${GLOBAL_DIR}/手建.md`).sort())
  })

  it('包里的记忆全清掉了：读包认得出的记忆是 0 条，也没有认不出路径的条目', async () => {
    const { dest } = await packed()
    await purgeScopePack(dest, new Set(['mem_a', 'mem_b', 'mem_c']), { scope: 'global' }, fn => fn())
    const read = await readScopePack(dest, new Set(['mem_a']), { scope: 'global' }, GLOBAL_DIR)
    expect([read.memoryCount, read.foreignCount, read.records.size]).toEqual([0, 0, 0])
  })

  it('不带目录名前缀的旧格式包：一条记忆都认不出，每个条目都算认不出路径', async () => {
    const { dir } = await packed()
    const old = join(root, 'old.tgz')
    await packDirs([dir], old, { isPrefixed: false })
    const read = await readScopePack(old, new Set(['mem_a']), { scope: 'global' }, GLOBAL_DIR)
    expect(read.memoryCount).toBe(0)
    expect(read.foreignCount).toBe((await readPack(old)).size)
  })

  /** 目录里再放一个文件拍一份新包，清掉 ids；返回有没有说没清全，和清完之后包里还有没有这个文件。 */
  async function purgedWith(name: string, raw: (dir: string) => Promise<string>, ids: string[]) {
    const { dest, dir } = await packed()
    await writeFile(join(dir, name), await raw(dir))
    await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())
    const { isComplete } = await purgeScopePack(dest, new Set(ids), { scope: 'global' }, fn => fn())
    const after = await readPack(dest)
    return { isComplete, isKept: after.has(`${GLOBAL_DIR}/${name}`), hasOriginal: [...after].some(([p, text]) => p !== `${GLOBAL_DIR}/${name}` && text.includes('甲的原文')) }
  }
  const rawOf = (id: string) => encodeRecord(record({ id, name: '副本', content: '副本的原文', createdAt: T0, updatedAt: T0 }), {})

  it.each([
    ['一个字符写成转义', 'mem_a', '"mem_\\u0061"'],
    ['单引号写成两个', "mem_it's", "'mem_it''s'"],
    ['空格处折了行', 'mem a', 'mem\n  a'],
  ])('文件里的 id %s，原文字节里搜不到它：照解析出的 id 认得出，清掉', async (_what, id, written) => {
    const raw = rawOf('mem_x').replace(/^id: .*$/m, `id: ${written}`)
    expect(raw).not.toContain(id)
    expect(await purgedWith('副本.md', async () => raw, [id])).toMatchObject({ isComplete: true, isKept: false })
  })

  it.each([
    ['id 行写的就是它', (s: string) => s.replace(/^type: .*$/m, 'type: [')],
    ['id 用了转义', (s: string) => s.replace(/^id: .*$/m, 'id: "mem_\\u0061"').replace(/^type: .*$/m, 'type: [')],
    ['id 行解释不了', (s: string) => s.replace(/^id: .*$/m, 'id: [')],
    ['id 行写着 null', (s: string) => s.replace(/^id: .*$/m, 'id: null')],
    ['没有 id 行', (s: string) => s.replace(/^id: .*\n/m, '').replace(/^type: .*$/m, 'type: [')],
  ])('有一个 ._ 开头、解析不了的文件，%s：留着它，说没清全，读得出的照常清', async (_what, damage) => {
    expect(await purgedWith('._甲.md', async () => damage(rawOf('mem_a')), ['mem_a'])).toEqual({ isComplete: false, isKept: true, hasOriginal: false })
  })

  it.each([
    ['写的是别的 id，正文提到它', () => rawOf('mem_z').replace(/^type: .*$/m, 'type: [').replace('副本的原文', '见 mem_a')],
    ['是系统自己放的，不是记忆', () => '\0\u0005\u0016\u0007 Mac OS X'],
    ['是空的', () => ''],
  ])('有一个 ._ 开头、解析不了的文件，%s：不算没清全', async (_what, raw) => {
    expect(await purgedWith('._甲.md', async () => raw(), ['mem_a'])).toEqual({ isComplete: true, isKept: true, hasOriginal: false })
  })

  it('不带目录名前缀的旧格式包，认不出条目是什么、里面有它：说没清全', async () => {
    const { dir } = await packed()
    const old = join(root, 'old.tgz')
    await packDirs([dir], old, { isPrefixed: false })
    expect(await purgeScopePack(old, new Set(['mem_a']), { scope: 'global' }, fn => fn())).toEqual({ isComplete: false })
    expect(await purgeScopePack(old, new Set(['mem_none']), { scope: 'global' }, fn => fn())).toEqual({ isComplete: true })
  })

  describe('表头里嵌套的对象顶格写着 id: other', () => {
    const written = (ownId: string) => `---\n{ name: x, type: client, extra: {\nid: other }${ownId} }\n---\n假的原文\n`

    it.each([
      ['自己的 id 写成转义', written(', id: "mem_\\u0061"'), 'mem_a'],
      ['自己没写 id，按路径派生', written(''), deriveFileId(`${GLOBAL_DIR}/x.md`)],
    ])('%s：不当成是 other 的，看得出包里有它，清掉', async (_what, raw, id) => {
      expect(raw).not.toContain(id)
      const dir = join(root, GLOBAL_DIR)
      const dest = join(root, 'pack.tgz')
      await mkdir(dir)
      await writeFile(join(dir, 'x.md'), raw)
      await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())
      expect((await readScopePack(dest, new Set([id]), { scope: 'global' }, GLOBAL_DIR)).records.has(id)).toBe(true)
      expect(await scopePackHolds(dest, new Set([id]), { scope: 'global' })).toBe(true)
      expect(await purgeScopePack(dest, new Set([id]), { scope: 'global' }, fn => fn())).toEqual({ isComplete: true })
      expect(await readPack(dest)).toEqual(new Map())
    })
  })

  describe('不带目录名前缀的旧格式包里，只有一个文件', () => {
    const packOf = async (rel: string, raw: string) => {
      const dir = join(root, 'alone')
      await mkdir(join(dir, '.archive'), { recursive: true })
      await writeFile(join(dir, rel), raw)
      const dest = join(root, 'old.tgz')
      await packDirs([dir], dest, { isPrefixed: false })
      expect([...(await readPack(dest)).keys()]).toEqual([rel])
      return { holds: await scopePackHolds(dest, new Set(['mem_a']), { scope: 'global' }), ...await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn()) }
    }

    it('id 写成转义：说没清全', async () => {
      expect(await packOf('x.md', rawOf('mem_x').replace(/^id: .*$/m, 'id: "mem_\\u0061"'))).toEqual({ holds: true, isComplete: false })
    })

    it.each(['x.md', '.archive/x.md'])('没写 id 的 %s：路径里少了目录名，派生不出它的 id，说没清全', async (rel) => {
      expect(await packOf(rel, rawOf('mem_x').replace(/^id: .*\n/m, ''))).toEqual({ holds: true, isComplete: false })
    })

    it.each([
      ['不带引号', 'mem_z'],
      ['带引号', '"mem_z"'],
    ])('id 是别的记忆的，%s：不算', async (_what, id) => {
      expect(await packOf('x.md', rawOf('mem_x').replace(/^id: .*$/m, `id: ${id}`))).toEqual({ holds: false, isComplete: true })
    })
  })

  it('包里没有这几条：内容照旧', async () => {
    const { dest, before } = await packed()
    await purgeScopePack(dest, new Set(['mem_none']), { scope: 'global' }, fn => fn())
    expect(await readPack(dest)).toEqual(before)
  })

  it('包读不出（不是 gzip、半截）：删掉这份包，不报错', async () => {
    const { dest } = await packed()
    const bytes = await readFile(dest)
    await writeFile(dest, bytes.subarray(0, Math.floor(bytes.length / 2)))
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())
    await writeFile(join(root, 'junk.tgz'), '不是一份包')
    await purgeScopePack(join(root, 'junk.tgz'), new Set(['mem_a']), { scope: 'global' }, fn => fn())
    expect((await readdir(root)).filter(n => n.endsWith('.tgz') || n.includes('.tgz.'))).toEqual([])
  })

  it('包里有解析不了的同 id 文件、后半截又坏了：整份删掉了，算清全', async () => {
    const { dest, dir } = await packed()
    await writeFile(join(dir, '._甲.md'), '---\nid: mem_a\ntype: [\n---\n\n原文\n')
    await packScopeDirs([dir], dest, { scope: 'global' }, fn => fn())
    const tar = gunzipSync(await readFile(dest))
    await writeFile(dest, gzipSync(tar.subarray(0, tar.length - 1024)))
    expect(await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())).toEqual({ isComplete: true })
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })

  it('gzip 完整、tar 半截的包：按读不出删掉，不报错', async () => {
    const { dest } = await packed()
    const tar = gunzipSync(await readFile(dest))
    await writeFile(dest, gzipSync(tar.subarray(0, tar.length - 1024)))
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })

  it('清包读包期间这份包被换成了新的（开始了一次还原、拍了新的还原前包）：新包不被盖掉，按新包重清', async () => {
    const { dest, store, dir } = await packed()
    const newer = await newerPack(store, dir)
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, sectionAfter(() => rename(newer, dest)))
    const after = await readPack(dest)
    expect([...after.values()].some(text => text.includes('乙改过的原文'))).toBe(true)
    expect([...after.values()].some(text => text.includes('甲的原文'))).toBe(false)
    expect(await leftovers()).toEqual([])
  })

  it('清包读包期间这份包被删掉了（清扫、还原删了它）：不复活，不留临时文件', async () => {
    const { dest } = await packed()
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, sectionAfter(() => rm(dest)))
    expect((await readdir(root)).filter(n => n.includes('.tgz'))).toEqual([])
  })

  it('两次清包同一份包、读包期间对方先换上：两次清掉的都不写回', async () => {
    const { dest } = await packed()
    const other = async () => { await purgeScopePack(dest, new Set(['mem_c']), { scope: 'global' }, fn => fn()) }
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, sectionAfter(other))
    const after = await readPack(dest)
    expect([...after.values()].some(text => text.includes('甲的原文') || text.includes('丙的原文'))).toBe(false)
    expect(await leftovers()).toEqual([])
  })

  it('包读不出、等写入段期间被换成了好包：不删新包，按新包清', async () => {
    const { dest, store, dir } = await packed()
    const newer = await newerPack(store, dir)
    await writeFile(dest, '读不出的包')
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, sectionAfter(() => rename(newer, dest)))
    const after = await readPack(dest)
    expect([...after.values()].some(text => text.includes('乙改过的原文'))).toBe(true)
    expect([...after.values()].some(text => text.includes('甲的原文'))).toBe(false)
  })

  it('读到坏包：读文件的句柄随解压出错关掉，不占着这份包', async () => {
    const { dest } = await packed()
    // 开头是好的 gzip、后面坏掉，比一次读的块大：出错时文件还没读到头
    await writeFile(dest, Buffer.concat([(await readFile(dest)).subarray(0, 64), Buffer.alloc(1 << 20, 0xff)]))
    const { ino } = await stat(dest)
    await expect(readScopePack(dest, new Set(['mem_a']), { scope: 'global' }, undefined)).rejects.toThrow()
    await expect.poll(() => openInodes().includes(ino)).toBe(false)
  })

  it('包没有读权限（文件系统层面读不出，包本身没坏）：不删，照旧报错，权限恢复后照常能清', async () => {
    const { dest } = await packed()
    const bytes = await readFile(dest)
    await chmod(dest, 0o000)
    try {
      await expect(purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())).rejects.toThrow(/EACCES|EPERM/)
    } finally {
      await chmod(dest, 0o644)
    }
    expect(await readFile(dest)).toEqual(bytes)
    expect(await leftovers()).toEqual([])
    await purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())
    expect([...(await readPack(dest)).values()].some(text => text.includes('甲的原文'))).toBe(false)
  })

  it.skipIf(!canDenyAccess)('临时文件写不进去（目录只读）：照旧报错，那份包原样留着', async () => {
    const { dest } = await packed()
    const bytes = await readFile(dest)
    await chmod(root, 0o555)
    try {
      await expect(purgeScopePack(dest, new Set(['mem_a']), { scope: 'global' }, fn => fn())).rejects.toThrow(/EACCES|EPERM/)
    } finally {
      await chmod(root, 0o755)
    }
    expect(await readFile(dest)).toEqual(bytes)
  })
})
