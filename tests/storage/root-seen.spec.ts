import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { HISTORY_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakDirectory, clearReadFaults, failRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 「清单里没有这个项目」能不能当「项目不在了」用：看取清单的那一次把记忆根看全了没有，不靠之后再看一次。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const REAL = '/work/real'
const LINKED = '/work/linked'
let base: string
let root: string
let store: MemoryStore
let link: string
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-root-seen-'))
  root = join(base, 'memory')
  const stats = new InMemoryBatchKvTable<RecallStats>()
  store = new MemoryStore(new FileTable({ root, stats, log: quiet }), quiet, stats)
  await store.create(record({ id: 'mem_g' }))
  for (const [id, workspacePath] of [['mem_r', REAL], ['mem_l', LINKED]] as const) await store.create(record({ id, scope: 'workspace', workspacePath }))
  link = await linkProjectOutside(root, join(base, 'volume'), LINKED, 'my-project')
})
afterEach(async () => {
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

/** 取一次清单：列出了哪些项目，这一次看全了没有。 */
async function seen() {
  const listing = await store.listWorkspaceDirs()
  return { listed: listing.entries.map(e => e.workspacePath).sort(), isSeen: listing.isRootSeen }
}

describe('清单带不带「记忆根看全了」', () => {
  it('实体目录和链接都读得到、链接已经删掉：看全了', async () => {
    expect(await seen()).toEqual({ listed: [LINKED, REAL], isSeen: true })
    await rm(link)
    expect(await seen()).toEqual({ listed: [REAL], isSeen: true })
  })

  it('链接断了：清单里没有它，没看全', async () => {
    await breakDirectory(link)
    expect(await seen()).toEqual({ listed: [REAL], isSeen: false })
  })

  it('只有取清单那一次读不出链接的标记，之后又读得出：清单里没有它，没看全', async () => {
    const fault = failRead(join(link, WORKSPACE_MARKER))
    expect(await seen()).toEqual({ listed: [REAL], isSeen: false })
    expect(fault.failed).toBe(1)
  })

  it('只有取清单那一次读不出实体目录的标记：没看全', async () => {
    const fault = failRead(join(root, workspaceDirName(REAL), WORKSPACE_MARKER))
    expect(await seen()).toEqual({ listed: [LINKED], isSeen: false })
    expect(fault.failed).toBe(1)
  })

  it('点开头的目录缺标记、里面有记忆：清单不出说明，没看全', async () => {
    const dir = join(root, '.moved')
    await rename(join(root, workspaceDirName(REAL)), dir)
    await rm(join(dir, WORKSPACE_MARKER))
    expect((await store.listWorkspaceDirs()).directoryNotes).toEqual([])
    expect(await seen()).toEqual({ listed: [LINKED], isSeen: false })
  })

  it('实体目录缺标记：没看全', async () => {
    await rm(join(root, workspaceDirName(REAL), WORKSPACE_MARKER))
    expect(await seen()).toEqual({ listed: [LINKED], isSeen: false })
  })

  it.each([
    ['里面有记忆', false],
    ['里面是空的', true],
  ])('点开头的目录标记是空的，%s：清单报它缺标记，没看全', async (_what, isEmpty) => {
    const dir = join(root, '.moved')
    if (isEmpty) await mkdir(dir)
    else await rename(join(root, workspaceDirName(REAL)), dir)
    await writeFile(join(dir, WORKSPACE_MARKER), ' \n')
    expect((await store.listWorkspaceDirs()).directoryNotes).toMatchObject([{ code: 'marker-missing', path: dir }])
    expect(await seen()).toEqual({ listed: isEmpty ? [LINKED, REAL] : [LINKED], isSeen: false })
  })

  it('点开头的目录没有标记，只剩历史版本：没看全', async () => {
    await mkdir(join(root, '.moved', HISTORY_DIR), { recursive: true })
    expect(await seen()).toEqual({ listed: [LINKED, REAL], isSeen: false })
  })

  it('点开头的目录没有标记、也没有记忆（.git 这类）：不算，看全了', async () => {
    await mkdir(join(root, '.git', 'refs'), { recursive: true })
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    expect(await seen()).toEqual({ listed: [LINKED, REAL], isSeen: true })
  })

  it('根下有指向普通文件的链接：没看全', async () => {
    await writeFile(join(base, 'plain'), '')
    await symlink(join(base, 'plain'), join(root, 'to-file'))
    expect(await seen()).toEqual({ listed: [LINKED, REAL], isSeen: false })
  })

  it('项目的历史目录里有认不出的文件：项目照样列着，看全了', async () => {
    const history = join(root, workspaceDirName(REAL), HISTORY_DIR, 'mem_r')
    await mkdir(history, { recursive: true })
    await writeFile(join(history, 'note.md'), '')
    expect(await seen()).toEqual({ listed: [LINKED, REAL], isSeen: true })
  })

  it('记忆根不在：没看全', async () => {
    await rename(root, join(base, 'away'))
    expect((await seen()).isSeen).not.toBe(true)
  })

  it('不是真实目录的表：没看全', async () => {
    const plain = new MemoryStore(new InMemoryTable(), quiet, new InMemoryBatchKvTable())
    expect((await plain.listWorkspaceDirs()).isRootSeen).not.toBe(true)
  })
})

describe('核实不了的链接是哪个项目的', () => {
  it('之前列出过它：断了之后说得出是哪个项目，接好就不再说', async () => {
    expect((await store.listWorkspaceDirs()).unverifiedProjects).toBeUndefined()
    const fault = await breakDirectory(link)
    expect((await store.listWorkspaceDirs()).unverifiedProjects).toEqual([{ workspacePath: LINKED, dir: link }])
    await fault.restore()
    expect((await store.listWorkspaceDirs()).unverifiedProjects).toBeUndefined()
  })

  it('没认出过的坏链接：不说是哪个项目的', async () => {
    await symlink(join(base, 'nowhere'), join(root, 'stray'))
    const listing = await store.listWorkspaceDirs()
    expect(listing.unverifiedDirs).toEqual([join(root, 'stray')])
    expect(listing.unverifiedProjects).toBeUndefined()
  })
})
