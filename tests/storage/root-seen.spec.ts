import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { isRootSeen } from '../../src/storage/root-seen.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { breakDirectory, breakMidway, clearReadFaults, failRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 「清单里没有这个项目」能不能当「项目不在了」用：先看取清单的那一次把记忆根看全了没有。真实目录。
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

/** 取一次清单，再问看全了没有。 */
async function seen() {
  const listing = await store.listWorkspaceDirs()
  return { listed: listing.entries.map(e => e.workspacePath).sort(), isSeen: await isRootSeen(store, listing) }
}

describe('isRootSeen', () => {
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

  it('取清单时读不出链接的标记，名单快照读得出，核对时又读不出：没看全', async () => {
    const marker = join(link, WORKSPACE_MARKER)
    const first = failRead(marker)
    const third = breakMidway({ read: marker, nth: 3 }, () => failRead(marker))
    expect(await seen()).toEqual({ listed: [REAL], isSeen: false })
    expect([first.failed, third.isBroken()]).toEqual([1, true])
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

  it('取不到名单快照的表：没看全', async () => {
    const plain = new MemoryStore(new InMemoryTable(), quiet, new InMemoryBatchKvTable())
    expect(await isRootSeen(plain, await plain.listWorkspaceDirs())).toBe(false)
  })
})
