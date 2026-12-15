import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, sep } from 'node:path'
import { createGunzip } from 'node:zlib'
import { MemoryStore } from '../src/store.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { GLOBAL_DIR, HISTORY_DIR, INDEX_FILE } from '../src/storage/paths.ts'
import { STATE_CHANGE_VERSION, type HistoryVersion } from '../src/storage/history.ts'
import { tarEntries } from '../src/storage/tar-stream.ts'
import { packScopeDirs, readScopePack } from '../src/storage/scope-pack.ts'
import type { RecallStats } from '../src/storage/schema.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { record } from './helpers/record.ts'
import { InMemoryBatchKvTable } from './helpers/in-memory-kv.ts'

// 整份打包一个范围目录：锁外复制字节、锁内 stat 复核、对不上的重拷。
// 「另一进程在复制期间写入」用写入段这道缝模拟：进段之前先做一次真写入（真文件、真写锁）。

const T0 = 1_800_000_000_000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-scope-pack-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

const versionOf = (r: MemoryRecord, versionId: string): HistoryVersion => ({ versionId, record: r, extras: {}, startedAt: r.createdAt, endedAt: r.updatedAt + 1, kind: STATE_CHANGE_VERSION, writes: [] })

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
    const { count } = await packScopeDirs([dir], dest, async (fn) => {
      await store.update({ id: 'mem_a' }, r => ({ ...r, content: '甲改后的正文', updatedAt: T0 + 1 }))
      await table.history.write({ dir, loc: { scope: 'global' } }, versionOf((await store.get('mem_a'))!, '20261102T000000000Z'))
      await store.softDelete({ id: 'mem_b' })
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
    await writeFile(path, '---\nname: 甲\n---\n改前')
    const ino = (await stat(path)).ino
    const dest = join(root, 'pack.tgz')
    await packScopeDirs([dir], dest, async (fn) => {
      await writeFile(path, '---\nname: 甲\n---\n原地改后的更长的正文')
      expect((await stat(path)).ino).toBe(ino)
      return fn()
    })
    expect((await readPack(dest)).get(`${GLOBAL_DIR}/甲.md`)).toBe('---\nname: 甲\n---\n原地改后的更长的正文')
  })

  it('目录还没有（项目还没写过）：一份空包，条数 0；写成之前不占目标路径，写成后不留临时文件', async () => {
    const dest = join(root, 'pack.tgz')
    expect(await packScopeDirs([], dest, async (fn) => {
      expect(await readdir(root)).toEqual([expect.stringMatching(/^pack\.tgz\.tmp-\d+-[a-z0-9]+$/)])
      return fn()
    })).toEqual({ count: 0 })
    expect(await readPack(dest)).toEqual(new Map())
    expect(await packScopeDirs([join(root, 'nowhere')], dest, fn => fn())).toEqual({ count: 0 })
    expect(await readdir(root)).toEqual(['pack.tgz'])
  })
})

describe('读包', () => {
  it('包不在：读的时候报错，不一直等下去', async () => {
    await expect(readScopePack(join(root, 'none.tgz'), new Set(['mem_a']), { scope: 'global' }, GLOBAL_DIR)).rejects.toThrow(/ENOENT/)
  })
})
