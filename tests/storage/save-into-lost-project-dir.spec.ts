import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readdir, rename, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakDirectory, clearReadFaults, failRead, type ReadFault } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 存新记忆的那一刻，这个进程认出过的、项目改过名的记忆目录读不出：照常存进新建的标准目录，恢复之后两边的记忆都看得到。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const WS = '/work/demo'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
const own = (id: string) => record({ id, name: id, scope: 'workspace', workspacePath: WS })
let base: string
let root: string
let store: MemoryStore
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-lost-dir-'))
  root = join(base, 'memory')
  const stats = new InMemoryBatchKvTable<RecallStats>()
  store = new MemoryStore(new FileTable({ root, stats, log: quiet }), quiet, stats)
  await store.create(own('mem_old'))
})
afterEach(async () => {
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

const standard = () => join(root, workspaceDirName(WS))
/** 项目目录改成这种样子，再按项目读一次（认出它），返回目录路径。 */
async function renamed(kind: 'link' | 'directory', name = 'my-project'): Promise<string> {
  const dir = join(root, name)
  if (kind === 'link') await linkProjectOutside(root, join(base, 'volume'), WS, name)
  else await rename(standard(), dir)
  expect(await visible()).toEqual(['mem_old'])
  return dir
}
const visible = async () => (await store.readRaw(IN_WS)).records.map(r => r.record.id).sort()

describe.each([
  ['改名的链接，标记读不出', 'link', (dir: string) => failRead(join(dir, WORKSPACE_MARKER), Infinity)],
  ['改名的链接，断了', 'link', (dir: string) => breakDirectory(dir)],
  ['改名的真实目录，标记读不出', 'directory', (dir: string) => failRead(join(dir, WORKSPACE_MARKER), Infinity)],
] as const)('%s', (_what, kind, breaking: (dir: string) => ReadFault | Promise<ReadFault>) => {
  it('照常存进标准目录；恢复之后新旧都看得到，旧的还在原来的目录', async () => {
    const dir = await renamed(kind)
    const fault = await breaking(dir)
    await store.create(own('mem_new'))
    await fault.restore()
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
    expect((await store.locate('mem_new', IN_WS))?.dir).toBe(standard())
    expect((await store.locate('mem_old', IN_WS))?.dir).toBe(dir)
  })

  it('存完还没恢复时：新的看得到，项目照样算没读全，不当成旧的没有了', async () => {
    const dir = await renamed(kind)
    await breaking(dir)
    await store.create(own('mem_new'))
    const read = await store.readRaw(IN_WS)
    expect(read.records.map(r => r.record.id)).toEqual(['mem_new'])
    expect(read.directoryNotes.map(n => [n.code, n.path])).toEqual([['dir-unreadable', dir]])
    expect(await store.locateChecked('mem_old', IN_WS)).toMatchObject({ value: undefined, isReadable: false, unread: [{ reason: 'unlisted', path: dir }] })
    expect(await store.locateChecked('mem_new', IN_WS)).toMatchObject({ isReadable: true, unread: [] })
  })

  it('别的项目照常存', async () => {
    await breaking(await renamed(kind))
    await store.create(record({ id: 'mem_q', scope: 'workspace', workspacePath: '/work/other' }))
    expect((await store.locate('mem_q', { kind: 'workspace', workspacePath: '/work/other' }))?.record.id).toBe('mem_q')
  })
})

it('改名目录整个删掉了：照常新建标准目录', async () => {
  await rm(await renamed('directory'), { recursive: true })
  await store.create(own('mem_new'))
  expect(await visible()).toEqual(['mem_new'])
  expect(await readdir(root)).toContain(workspaceDirName(WS))
  expect((await store.readRaw(IN_WS)).directoryNotes).toEqual([])
})

it('标准目录的标记一直读不出：不会另建别的目录，照常存进去', async () => {
  expect(await visible()).toEqual(['mem_old'])
  const fault = failRead(join(standard(), WORKSPACE_MARKER), Infinity)
  await store.create(own('mem_new'))
  await fault.restore()
  expect(await visible()).toEqual(['mem_new', 'mem_old'])
})

it('根下有认不出是谁的坏链接：全新的项目照常存', async () => {
  await symlink(join(base, 'nowhere'), join(root, 'stray'))
  await store.create(record({ id: 'mem_n', scope: 'workspace', workspacePath: '/work/new' }))
  expect((await store.readRaw({ kind: 'workspace', workspacePath: '/work/new' })).records).toHaveLength(1)
})
