import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileVersionHistory, STATE_CHANGE_VERSION, type HistoryLayer, type HistoryVersion } from '../../src/storage/history.ts'
import { record } from '../helpers/record.ts'

// Windows 的目录改名和 POSIX 不同：目标目录已在时报 EPERM（空的也不行），目标是普通文件时直接盖掉。
// 在进程边界（node:fs/promises 的 rename）照这个行为模拟；deniedTo 里的目标不管在不在都报 EPERM，当真的没有权限。
const deniedTo = vi.hoisted(() => new Set<string>())
vi.mock('node:fs/promises', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const statOf = (path: string) => actual.lstat(path).catch(() => undefined)
  const rename = async (from: string, to: string) => {
    if ((await statOf(from))?.isDirectory() === true) {
      const there = await statOf(to)
      if (deniedTo.has(to) || there?.isDirectory() === true) throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`), { code: 'EPERM' })
      if (there !== undefined) await actual.rm(to)
    }
    return actual.rename(from, to)
  }
  return { ...actual, rename }
})

let root: string
let history: FileVersionHistory
let a: HistoryLayer
let b: HistoryLayer
const historyDir = (layer: HistoryLayer) => join(layer.dir, '.history', 'mem_x')
const version = (versionId: string, content: string): HistoryVersion =>
  ({ versionId, record: { ...record({ id: 'mem_x' }), content }, extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [] })
const contents = async (layer: HistoryLayer) => (await history.list(layer, 'mem_x')).versions.map(v => v.record.content).sort()
const move = () => history.move(a.dir, b.dir, 'mem_x', () => false)

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-history-windows-'))
  history = new FileVersionHistory()
  a = { dir: join(root, 'a'), loc: { scope: 'global' } }
  b = { dir: join(root, 'b'), loc: { scope: 'global' } }
  await history.write(a, version('20261101T000000000Z', '源头那版'))
})
afterEach(async () => {
  deniedTo.clear()
  await rm(root, { recursive: true, force: true })
})

describe('Windows 式目录改名', () => {
  it('目标层没有这条记忆的历史：整个目录搬过去', async () => {
    await move()
    expect(await contents(b)).toEqual(['源头那版'])
    expect(await history.memoryIds(a.dir)).toEqual([])
  })

  it('目标层已有它的历史：逐个版本并过去，源目录删掉', async () => {
    await history.write(b, version('20261102T000000000Z', '目标原有的'))
    await move()
    expect(await contents(b)).toEqual(['源头那版', '目标原有的'])
    expect(await history.memoryIds(a.dir)).toEqual([])
  })

  it('目标层没有它的历史、但没有权限改名：照旧报错，源目录不动', async () => {
    deniedTo.add(historyDir(b))
    await expect(move()).rejects.toMatchObject({ code: 'EPERM' })
    expect(await contents(a)).toEqual(['源头那版'])
  })

  describe('历史目录里有用户放的子目录', () => {
    beforeEach(async () => {
      await history.write(b, version('20261102T000000000Z', '目标原有的'))
      await mkdir(join(historyDir(a), 'attachments'))
      await writeFile(join(historyDir(a), 'attachments', 'pic.txt'), '源头的附件')
    })

    it('目标有同名目录：子目录留在源，版本照常并过去', async () => {
      await mkdir(join(historyDir(b), 'attachments'))
      await writeFile(join(historyDir(b), 'attachments', 'other.txt'), '目标的附件')
      await move()
      expect(await contents(b)).toEqual(['源头那版', '目标原有的'])
      expect(await readFile(join(historyDir(a), 'attachments', 'pic.txt'), 'utf8')).toBe('源头的附件')
      expect(await readdir(join(historyDir(b), 'attachments'))).toEqual(['other.txt'])
    })

    it('目标的同名目录是空的：子目录照样留在源，内容不丢，版本照常并过去', async () => {
      await mkdir(join(historyDir(b), 'attachments'))
      await move()
      expect(await contents(b)).toEqual(['源头那版', '目标原有的'])
      expect(await readFile(join(historyDir(a), 'attachments', 'pic.txt'), 'utf8')).toBe('源头的附件')
    })

    it('目标同名处是普通文件：两份都留，文件不被盖掉', async () => {
      await writeFile(join(historyDir(b), 'attachments'), '目标的同名文件')
      await move()
      expect(await contents(b)).toEqual(['源头那版', '目标原有的'])
      expect(await readFile(join(historyDir(b), 'attachments'), 'utf8')).toBe('目标的同名文件')
      expect(await readFile(join(historyDir(a), 'attachments', 'pic.txt'), 'utf8')).toBe('源头的附件')
    })

    it('目标没有同名的、但没有权限改名：照旧报错，子目录不动', async () => {
      deniedTo.add(join(historyDir(b), 'attachments'))
      await expect(move()).rejects.toMatchObject({ code: 'EPERM' })
      expect((await lstat(join(historyDir(a), 'attachments'))).isDirectory()).toBe(true)
    })
  })
})
