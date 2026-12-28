import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { chmod, cp, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, relative } from 'node:path'
import { SnapshotCache } from '../../src/runtime.ts'
import { PARTIAL_MEMORY_TEXT } from '../../src/snapshot.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { ARCHIVE_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { UnprocessedPlace } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { UNSORTED_TITLE } from '../../src/topic-index.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { linkProjectOutside } from '../helpers/linked-project.ts'
import { canDenyAccess } from '../helpers/platform.ts'
import { breakDirectory, breakMidway, clearReadFaults, failRead, type ReadFault } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'
import { placement, rowOf } from '../helpers/topic-placement.ts'

// 一个项目有两个记忆目录：用户改过名的那个，和它一时读不出时照标准名另建的那个。两个都读得出时都算这个项目的，标准目录排第一。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const T0 = 1_700_000_000_000
const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const GLOBAL = { kind: 'global' } as const
const WS = '/work/demo'
const OTHER = '/work/other'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
const inWs = (id: string, partial: Partial<MemoryRecord> = {}) => record({
  id, name: id, scope: 'workspace', workspacePath: WS, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial,
})
let base: string
let root: string
let store: MemoryStore
let table: FileTable
/** 新开一个进程那样：没认出过任何目录。 */
function open() {
  const stats = new InMemoryBatchKvTable<RecallStats>()
  table = new FileTable({ root, stats, log: quiet, now: () => T0 })
  store = new MemoryStore(table, quiet, stats)
}
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-two-dirs-'))
  root = join(base, 'memory')
  open()
})
afterEach(async () => {
  await clearReadFaults()
  await rm(base, { recursive: true, force: true })
})

const standard = () => join(root, workspaceDirName(WS))
// 名字排在标准目录前面：排第一靠的是标准目录在先，不是碰巧的字典序
const RENAMED = 'aa-my-project'
const renamed = () => join(root, RENAMED)

/** 改名目录里有 mem_old，标准目录里有 mem_new。 */
async function twoDirs(kind: 'link' | 'directory' = 'directory') {
  await store.create(inWs('mem_old'))
  if (kind === 'link') await linkProjectOutside(root, join(base, 'volume'), WS, RENAMED)
  else await rename(standard(), renamed())
  const fault = failRead(join(renamed(), WORKSPACE_MARKER), Infinity)
  await store.create(inWs('mem_new'))
  await fault.restore()
}
const visible = async () => (await store.readRaw(IN_WS)).records.map(r => r.record.id).sort()
const saveVersion = (dir: string, id: string, content: string) => new FileVersionHistory().write({ dir, loc: { scope: 'workspace', workspacePath: WS } }, {
  versionId: '20231114T221320000Z', record: inWs(id, { content }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
})

describe('两个目录都读得出', () => {
  it('都看得到，标准目录排第一；主题索引用标准目录那份', async () => {
    await twoDirs()
    expect((await table.workspaceDirs(WS)).dirs).toEqual([standard(), renamed()])
    await store.maintain(IN_WS)
    const files = await store.readIndex(IN_WS)
    expect(Object.values(files!.pages).join('\n')).toContain('mem_new')
    expect(Object.values(files!.pages).join('\n')).not.toContain('mem_old')
    expect(await placement(standard())).toEqual({ mem_new: [UNSORTED_TITLE] })
  })

  it('改名目录是链接，也看得到', async () => {
    await twoDirs('link')
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
  })

  it('改名目录里的那条改了内容，还写在原来的目录', async () => {
    await twoDirs()
    await store.update({ id: 'mem_old' }, r => ({ ...r, content: '改过的' }), IN_WS)
    expect(await store.locate('mem_old', IN_WS)).toMatchObject({ dir: renamed(), record: { content: '改过的' } })
  })

  it('标准目录名是指向改名目录的链接：同一个目录只算一次', async () => {
    await store.create(inWs('mem_old'))
    await rename(standard(), renamed())
    await symlink(renamed(), standard(), 'junction')
    expect((await table.workspaceDirs(WS)).dirs).toEqual([standard()])
    expect(await visible()).toEqual(['mem_old'])
  })
})

describe('彻底删除', () => {
  /** 两个目录里都有 mem_a（归档里也各有一份），各有一版历史、各有主题索引；返回各处还剩什么。 */
  async function twinned() {
    await twoDirs()
    await store.create(inWs('mem_a', { name: '标准目录的那份' }))
    const { filePath } = (await store.locate('mem_a', IN_WS))!
    await cp(filePath, join(renamed(), '改名目录的那份.md'))
    for (const dir of [standard(), renamed()]) await cp(filePath, join(dir, ARCHIVE_DIR, '归档的那份.md'))
    await saveVersion(standard(), 'mem_a', '标准目录的旧版')
    await saveVersion(renamed(), 'mem_a', '改名目录的旧版')
    await store.maintain(IN_WS)
    return async () => ({
      copies: (await store.readRaw(IN_WS, { includeArchive: true })).records.filter(r => r.record.id === 'mem_a').length,
      history: [...await table.history.memoryIds(standard()), ...await table.history.memoryIds(renamed())],
      isIndexed: (await Promise.all([standard(), renamed()].map(dir => rowOf(dir, 'mem_a')))).map(row => row !== undefined),
    })
  }

  it.each([['给了作用域', { at: IN_WS }], ['按会话', {}]] as const)('%s：两个目录里的那份、各自的历史版本和索引行都不在了', async (_name, opts) => {
    const left = await twinned()
    expect(await left()).toEqual({ copies: 4, history: ['mem_a', 'mem_a'], isIndexed: [true, true] })
    const removedCopies: unknown[] = []
    const unprocessed: UnprocessedPlace[] = []
    expect(await store.hardDelete({ id: 'mem_a', workspacePath: WS }, { ...opts, removedCopies: removedCopies as never, unprocessed })).toBe(true)
    expect(await left()).toEqual({ copies: 0, history: [], isIndexed: [false, false] })
    expect(removedCopies).toEqual([IN_WS])
    expect(unprocessed).toEqual([])
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
  })

  // 这次删除一共读 5 次链接上的标记，换目标的时机逐个试
  it.each([1, 2, 3, 4, 5])('删到一半（第 %i 次读链接的标记之前），改名的链接被换成指向别的项目的目录：那个项目的同 id 记忆和历史版本都留着', async (nth) => {
    await twoDirs('link')
    await store.create(inWs('mem_a'))
    await store.create(record({ id: 'mem_a', name: '别的项目的', scope: 'workspace', workspacePath: OTHER, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    const other = join(root, workspaceDirName(OTHER))
    await new FileVersionHistory().write({ dir: other, loc: { scope: 'workspace', workspacePath: OTHER } }, {
      versionId: '20231114T221320000Z', record: inWs('mem_a', { workspacePath: OTHER, content: '别的项目的旧版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
    })
    const swapped = breakMidway({ read: join(renamed(), WORKSPACE_MARKER), nth }, async () => {
      await rm(renamed())
      await symlink(other, renamed(), 'junction')
      return { restore: async () => {} }
    })
    expect(await store.hardDelete({ id: 'mem_a', workspacePath: WS }, { at: IN_WS })).toBe(true)
    expect(swapped.isBroken()).toBe(true)
    expect(await store.get('mem_a', IN_WS)).toBeUndefined()
    expect((await store.get('mem_a', { kind: 'workspace', workspacePath: OTHER }))?.name).toBe('别的项目的')
    expect(await table.history.memoryIds(other)).toEqual(['mem_a'])
  })

  it.skipIf(!canDenyAccess)('换过去的那个项目的目录标记读得出、里面列不出：它的历史版本照样留着', async () => {
    await twoDirs('link')
    await store.create(inWs('mem_a'))
    await store.create(record({ id: 'mem_a', name: '别的项目的', scope: 'workspace', workspacePath: OTHER, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    const other = join(root, workspaceDirName(OTHER))
    await new FileVersionHistory().write({ dir: other, loc: { scope: 'workspace', workspacePath: OTHER } }, {
      versionId: '20231114T221320000Z', record: inWs('mem_a', { workspacePath: OTHER, content: '别的项目的旧版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
    })
    const swapped = breakMidway({ read: join(renamed(), WORKSPACE_MARKER), nth: 3 }, async () => {
      await rm(renamed())
      await symlink(other, renamed(), 'junction')
      await chmod(other, 0o100)
      return { restore: async () => {} }
    })
    try {
      expect(await store.hardDelete({ id: 'mem_a', workspacePath: WS }, { at: IN_WS })).toBe(true)
      expect(swapped.isBroken()).toBe(true)
    } finally {
      await chmod(other, 0o755)
    }
    expect(await table.history.memoryIds(other)).toEqual(['mem_a'])
  })

  // 要删的那条只在改名的链接里；别的项目有一条名字相同（文件名也相同）、id 不同的记忆
  it.each([1, 2, 3, 4, 5])('要删的那条在改名的链接里，删到一半（第 %i 次读链接的标记之前）链接被换成指向别的项目的目录：那个项目同名的文件留着，没删成的不说成删了', async (nth) => {
    await twoDirs('link')
    await store.create(record({ id: 'mem_b', name: 'mem_old', scope: 'workspace', workspacePath: OTHER, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    const other = join(root, workspaceDirName(OTHER))
    const theirs = (await store.locate('mem_b', { kind: 'workspace', workspacePath: OTHER }))!.filePath
    const mine = await realpath((await store.locate('mem_old', IN_WS))!.filePath)
    expect(basename(theirs)).toBe(basename(mine))
    const swapped = breakMidway({ read: join(renamed(), WORKSPACE_MARKER), nth }, async () => {
      await rm(renamed())
      await symlink(other, renamed(), 'junction')
      return { restore: async () => {} }
    })
    const isDeleted = await store.hardDelete({ id: 'mem_old', workspacePath: WS }, { at: IN_WS }).catch(() => false)
    const exists = (path: string) => stat(path).then(() => true, () => false)
    expect({ isSwapped: swapped.isBroken(), theirs: await exists(theirs), mine: await exists(mine) }).toEqual({ isSwapped: true, theirs: true, mine: !isDeleted })
  })

  it('改名目录这一刻断了：标准目录那份照删，说出改名目录没处理到', async () => {
    await twinned()
    const fault = await breakDirectory(renamed())
    const unprocessed: UnprocessedPlace[] = []
    expect(await store.hardDelete({ id: 'mem_a', workspacePath: WS }, { at: IN_WS, unprocessed })).toBe(true)
    await fault.restore()
    expect(unprocessed.map(u => [u.what, u.reason, relative(root, u.dir)])).toContainEqual(['copy', 'unlisted', RENAMED])
    expect((await store.locate('mem_a', IN_WS))?.dir).toBe(renamed())
  })

  it('只有改名目录、根下另有一个缺标记的目录：分不出是谁的，不说成有副本没清', async () => {
    await store.create(inWs('mem_old'))
    await rename(standard(), renamed())
    await mkdir(join(root, 'stray'))
    await writeFile(join(root, 'stray', 'note.md'), '---\nid: mem_x\n---\n正文')
    const unprocessed: UnprocessedPlace[] = []
    expect(await store.hardDelete({ id: 'mem_old', workspacePath: WS }, { at: IN_WS, unprocessed })).toBe(true)
    expect(unprocessed.filter(u => u.what === 'copy')).toEqual([])
  })

  it('标准目录健康、并入的那条已彻底删除：并成它版本的旧的那条照常能彻底删除，有没有改名目录都一样', async () => {
    const merged = async (id: string) => {
      await store.create(inWs(`${id}_keep`))
      await store.create(record({ id, name: id, status: 'deleted', deletedAt: T0, mergedInto: { id: `${id}_keep`, scopeKey: WS, as: 'version' } }))
      expect(await store.hardDelete({ id: `${id}_keep`, workspacePath: WS }, { at: IN_WS })).toBe(true)
      return store.hardDelete({ id }, { at: GLOBAL, isHistoryCarried: true })
    }
    await store.create(inWs('mem_other'))
    expect(await merged('mem_a')).toBe(true)
    await rename(standard(), renamed())
    const fault = failRead(join(renamed(), WORKSPACE_MARKER), Infinity)
    await store.create(inWs('mem_new'))
    await fault.restore()
    expect(await merged('mem_b')).toBe(true)
    expect(await store.locate('mem_b', GLOBAL)).toBeUndefined()
  })

  it('并入的那条在改名目录里、改名目录这一刻断了：并成它版本的旧的那条这次不删', async () => {
    await twoDirs()
    await store.create(record({ id: 'mem_a', status: 'deleted', deletedAt: T0, content: '并成的', mergedInto: { id: 'mem_old', scopeKey: WS, as: 'version' } }))
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
    const fault = await breakDirectory(renamed())
    await expect(store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, isHistoryCarried: true })).rejects.toThrow('未删除')
    await fault.restore()
    expect(await store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, isHistoryCarried: true })).toBe(true)
    expect(await table.history.memoryIds(renamed())).toEqual(['mem_old'])
  })
})

describe('认出过的改名目录这一刻读不出，标准目录健康', () => {
  it.each([
    ['断链', 'link', () => breakDirectory(renamed())],
    ['链接的标记读不出', 'link', () => failRead(join(renamed(), WORKSPACE_MARKER), Infinity)],
    ['真实目录的标记读不出', 'directory', () => failRead(join(renamed(), WORKSPACE_MARKER), Infinity)],
  ] as Array<[string, 'link' | 'directory', () => ReadFault | Promise<ReadFault>]>)('%s：项目算没读全；恢复后照常', async (_name, kind, breaking) => {
    await twoDirs(kind)
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
    const fault = await breaking()
    const { dirs, directoryNotes } = await table.workspaceDirs(WS)
    expect(dirs).toEqual([standard()])
    expect(directoryNotes.map(n => [n.code, n.path])).toEqual([['dir-unreadable', renamed()]])
    expect(await store.locateChecked('mem_old', IN_WS)).toMatchObject({ value: undefined, isReadable: false, unread: [{ reason: 'unlisted', path: renamed() }] })
    await expect(store.scopeDirs(IN_WS)).rejects.toThrow('记忆目录读不出')
    await fault.restore()
    expect(await visible()).toEqual(['mem_new', 'mem_old'])
    expect((await table.workspaceDirs(WS)).directoryNotes).toEqual([])
  })

  it('列得出目录、列不出根：不当成只有标准目录', async ctx => {
    if (!canDenyAccess) return ctx.skip()
    await twoDirs()
    await chmod(root, 0o300)
    try {
      expect((await table.workspaceDirs(WS)).directoryNotes.map(n => n.path)).toEqual([root])
      expect(await store.locateChecked('mem_old', IN_WS)).toMatchObject({ isReadable: false, unread: [{ reason: 'unlisted', path: root }] })
    } finally {
      await chmod(root, 0o700)
    }
  })
})

describe('别的项目、无关的条目读不出，不连累标准目录健康的项目', () => {
  const inject = async () => {
    const cache = new SnapshotCache({ store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), budget: 4000, now: () => T0, log: quiet })
    const session = {}
    cache.setWorkspacePath(session, WS)
    return (await cache.assemble(session))!
  }
  const expectComplete = async (injectedBefore: string) => {
    expect(await inject()).toBe(injectedBefore)
    expect(injectedBefore).not.toContain(PARTIAL_MEMORY_TEXT)
    expect(await table.workspaceDirs(WS)).toEqual({ dirs: [standard()], directoryNotes: [] })
    expect(await store.linksTo('mem_target', IN_WS)).toMatchObject({ refs: [{ sourceId: 'mem_source' }], isComplete: true })
    expect(await store.locateChecked('mem_ghost', IN_WS)).toEqual({ value: undefined, isReadable: true, unread: [] })
  }
  beforeEach(async () => {
    await store.create(inWs('mem_target'))
    await store.create(inWs('mem_source', { related: ['mem_target'] }))
  })

  it.skipIf(!canDenyAccess)('别的项目标记读得出、目录列不出：照常冻结注入，关联照常算查全', async () => {
    await store.create(record({ id: 'mem_q', scope: 'workspace', workspacePath: OTHER }))
    const before = await inject()
    const other = join(root, workspaceDirName(OTHER))
    await chmod(other, 0o100)
    try {
      expect((await table.listWorkspaceDirs()).unreadable).toEqual([{ workspacePath: OTHER, dir: other }])
      await expectComplete(before)
    } finally {
      await chmod(other, 0o700)
    }
  })

  it('别的项目认出过、标记读不出，根下还有认不出是谁的断链：照常', async () => {
    await store.create(record({ id: 'mem_q', scope: 'workspace', workspacePath: OTHER }))
    await table.listWorkspaceDirs()
    const before = await inject()
    failRead(join(root, workspaceDirName(OTHER), WORKSPACE_MARKER), Infinity)
    await symlink(join(base, 'nowhere'), join(root, 'stray'))
    await expectComplete(before)
  })
})

it('标着这个项目的改名目录列不出（标记读得到）：项目算没读全', async ctx => {
  if (!canDenyAccess) return ctx.skip()
  await twoDirs()
  await chmod(renamed(), 0o100)
  try {
    expect((await store.readRaw(IN_WS)).directoryNotes.map(n => [n.code, n.path])).toEqual([['dir-unreadable', renamed()]])
    expect(await store.locateChecked('mem_old', IN_WS)).toMatchObject({ isReadable: false, unread: expect.arrayContaining([expect.objectContaining({ reason: 'unlisted', path: renamed() })]) })
  } finally {
    await chmod(renamed(), 0o700)
  }
})
