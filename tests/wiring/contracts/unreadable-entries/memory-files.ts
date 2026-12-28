import { expect, onTestFinished } from 'vitest'
import { readFile, rename } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { FileTable } from '../../../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../../../src/storage/history.ts'
import { OpJournal } from '../../../../src/storage/op-journal.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../../../src/storage/paths.ts'
import { createRootLock } from '../../../../src/storage/root-lock.ts'
import { SidecarStore } from '../../../../src/storage/sidecar.ts'
import { newWriteOp, type UnprocessedPlace } from '../../../../src/storage/table.ts'
import { MemoryStore } from '../../../../src/store.ts'
import { SnapshotStore } from '../../../../src/governance/snapshots.ts'
import { PendingDecisionsStore } from '../../../../src/governance/decisions.ts'
import { executeForget } from '../../../../src/tools/forget.ts'
import { executeSnapshotTool } from '../../../../src/tools/snapshot.ts'
import { UNSORTED_TITLE } from '../../../../src/topic-index.ts'
import type { MemoryRecord } from '../../../../src/record-schema.ts'
import { root } from '../../../helpers/gui-command-env.ts'
import { record } from '../../../helpers/record.ts'
import { sidecarSchemas } from '../../../helpers/sidecar-schemas.ts'
import { applied, expectedRow, placement, rowOf } from '../../../helpers/topic-placement.ts'
import { breakDirectory, breakMidway, corruptFile, failRead, type FailingRead, type ReadFault } from '../../../helpers/read-faults.ts'
import type { UnreadableEntry } from './entry.ts'

// 记忆文件、它们所在的目录读不出时，会据「没找到」去删、去改的入口。记忆根放在测试根的子目录里，操作日志在它之外。

const GLOBAL = { kind: 'global' } as const
const WS = '/projects/demo'
const IN_WS = { kind: 'workspace', workspacePath: WS } as const
const inWs = { scope: 'workspace', workspacePath: WS } as const
const STEP = 'test-step'

const memories = () => join(root, 'memories')
const globalDir = () => join(memories(), GLOBAL_DIR)
const wsDir = () => join(memories(), workspaceDirName(WS))
const corruptKeepingId = (path: string) => corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))
const expectLogged = (logged: string[], text: string) => { expect(logged).toContainEqual(expect.stringContaining(text)) }

/** 一个「进程」：自己的锁、日志连接和侧表；ran 是提交后的步骤各拿到哪条记忆的正文。 */
function open() {
  const journal = new OpJournal({ path: join(root, 'journal', 'op-journal.sqlite'), log: console })
  onTestFinished(() => journal.close())
  const lock = createRootLock({ root: memories(), log: console })
  const stats = new SidecarStore({ root: memories(), schemas: sidecarSchemas, log: console, lock }).recallStats
  const table = new FileTable({ root: memories(), stats, log: console, lock, journal })
  const ran: Array<string | undefined> = []
  table.registerStep(STEP, async (_step, ctx) => { ran.push(ctx.record?.content) })
  return { table, stats, journal, ran, store: new MemoryStore(table, console, stats) }
}
type World = ReturnType<typeof open>
const touch = (w: World, summary: string) => w.table.update('mem_other', GLOBAL, r => ({ ...r, summary }))

/** 全局和项目里各有一份召回过的 mem_a，项目那份解析不了，再物理删掉全局那份：统计行是两份共用的。 */
function dropsStats(entry: string, remove: (w: World) => Promise<unknown>, opts: { isExpired?: true; prepare?: (w: World) => Promise<unknown> } = {}): UnreadableEntry {
  return {
    entry, fault: '别的作用域里的同 id 副本解析不了',
    async run(logged) {
      const w = open()
      await w.table.create(record({ id: 'mem_a', ...inWs, content: '项目里的那份' }))
      await w.table.create(record({ id: 'mem_a', ...(opts.isExpired === true ? { status: 'deleted', deletedAt: 1 } : {}) }))
      await w.table.create(record({ id: 'mem_other', name: '旁观' }))
      await w.store.markRecalled(['mem_a'], 100)
      await opts.prepare?.(w)
      const fault = await corruptKeepingId((await w.table.locate('mem_a', IN_WS))!.filePath)
      const isHit = !(await w.table.locateChecked('mem_a', IN_WS)).isReadable
      await remove(w)
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          expect(await open().stats.get('mem_a')).toEqual({ id: 'mem_a', recallCount: 1, lastRecalledAt: 100 })
          expect((await w.table.locate('mem_a', IN_WS))?.record.content).toBe('项目里的那份')
        },
        expectReported: () => expectLogged(logged(), '召回统计先留着'),
        after: { rest: async () => { expect(await w.table.locate('mem_a', GLOBAL)).toBeUndefined() } },
      }
    },
  }
}

/** 彻底删除项目里的 mem_a，要一并清的另一处（leftover 造好它，返回放原文的文件和怎么让它读不出）。 */
function hardDeletes(
  entry: string, fault: string, expected: Pick<UnprocessedPlace, 'what' | 'reason'>,
  leftover: (w: World) => Promise<{ path: string; place: string; breaking: () => Promise<ReadFault> }>,
): UnreadableEntry {
  return {
    entry, fault,
    async run() {
      const w = open()
      await w.table.create(record({ id: 'mem_b', name: '旁观', ...inWs }))
      const { path, place, breaking } = await leftover(w)
      await w.table.create(record({ id: 'mem_a', name: '项目里的那份', ...inWs }))
      const own = (await w.table.locate('mem_a', IN_WS))!.filePath
      const original = await readFile(path, 'utf8')
      const broken = await breaking()
      const unprocessed: UnprocessedPlace[] = []
      const isDeleted = await w.store.hardDelete({ id: 'mem_a', workspacePath: WS }, { unprocessed })
      return {
        isHit: unprocessed.length > 0,
        expectKept: async () => {
          await broken.restore()
          expect(await readFile(path, 'utf8')).toBe(original)
        },
        expectReported: () => {
          expect(unprocessed).toMatchObject([expected])
          expect(basename(unprocessed[0]!.dir)).toBe(place)
        },
        after: { rest: async () => {
          expect(isDeleted).toBe(true)
          await expect(readFile(own)).rejects.toThrow()
        } },
      }
    },
  }
}

const twin = async (w: World, partial: Partial<MemoryRecord>) => {
  await w.table.create(record({ id: 'mem_a', name: '全局的那份', ...partial }))
  return (await w.table.locate('mem_a', GLOBAL))!.filePath
}
const oldVersion = (dir: string) => new FileVersionHistory().write({ dir, loc: { scope: 'global' } }, {
  versionId: '20231114T221320000Z', record: record({ id: 'mem_a', content: '第一版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
})

export const MEMORY_FILE_ENTRIES: UnreadableEntry[] = [
  dropsStats('彻底删除一份，清它的召回统计', w => w.table.delete('mem_a', GLOBAL)),
  dropsStats('补做被打断的彻底删除，清它的召回统计', () => touch(open(), '改一下'), { prepare: w => w.table.delete('mem_a', GLOBAL, undefined, newWriteOp()) }),
  dropsStats('维护清掉到期的一份，清它的召回统计', w => w.table.maintain([globalDir()]), { isExpired: true }),
  hardDeletes('彻底删除，连同全局的同 id 副本', '全局那份解析不了', { what: 'copy', reason: 'same-id' }, async w => {
    const path = await twin(w, {})
    return { path, place: GLOBAL_DIR, breaking: () => corruptKeepingId(path) }
  }),
  hardDeletes('彻底删除，连同全局的同 id 副本', '全局的归档目录列不出', { what: 'copy', reason: 'unlisted' }, async w => ({
    path: await twin(w, { status: 'deleted', deletedAt: Date.now() }), place: ARCHIVE_DIR, breaking: () => breakDirectory(join(globalDir(), ARCHIVE_DIR)),
  })),
  hardDeletes('彻底删除，连同以前住过的目录里的历史版本', '那个目录是断掉的链接', { what: 'history', reason: 'unlisted' }, async w => {
    const lived = '/projects/lived'
    await w.table.create(record({ id: 'mem_c', name: '那边的', scope: 'workspace', workspacePath: lived }))
    const dir = join(memories(), workspaceDirName(lived))
    await oldVersion(dir)
    return { path: join(dir, '.history', 'mem_a', '20231114T221320000Z.md'), place: basename(dir), breaking: () => breakDirectory(dir) }
  }),
  hardDeletes('彻底删除，连同以前住过的目录里的历史版本', '那个目录里有一个文件读取失败', { what: 'history', reason: 'unidentified' }, async w => {
    const lived = '/projects/lived'
    await w.table.create(record({ id: 'mem_c', name: '那边的', scope: 'workspace', workspacePath: lived }))
    const { filePath, dir } = (await w.table.locate('mem_c', { kind: 'workspace', workspacePath: lived }))!
    await oldVersion(dir)
    return { path: join(dir, '.history', 'mem_a', '20231114T221320000Z.md'), place: basename(dir), breaking: async () => failRead(filePath, Infinity) }
  }),
  {
    entry: '彻底删除，连同这个项目改过名的目录里的同 id 副本', fault: '那个目录是断掉的链接',
    async run() {
      const w = open()
      await w.table.create(record({ id: 'mem_a', name: '改名目录的那份', ...inWs }))
      const dir = join(memories(), 'my-project')
      await rename(wsDir(), dir)
      const { filePath } = (await w.table.locate('mem_a', IN_WS))!
      const original = await readFile(filePath, 'utf8')
      const fault = await breakDirectory(dir)
      await w.table.create(record({ id: 'mem_a', name: '标准目录的那份', ...inWs }))
      const own = (await w.table.locate('mem_a', IN_WS))!.filePath
      const unprocessed: UnprocessedPlace[] = []
      const isDeleted = await w.store.hardDelete({ id: 'mem_a', workspacePath: WS }, { at: IN_WS, unprocessed })
      return {
        isHit: (await w.table.census()).unverified.length === 1,
        expectKept: async () => {
          await fault.restore()
          expect(await readFile(filePath, 'utf8')).toBe(original)
        },
        expectReported: () => { expect(unprocessed).toContainEqual({ what: 'copy', reason: 'unlisted', path: dir, dir }) },
        after: { redone: async () => {
          expect(isDeleted).toBe(true)
          await expect(readFile(own)).rejects.toThrow()
          expect(await w.store.hardDelete({ id: 'mem_a', workspacePath: WS }, { at: IN_WS })).toBe(true)
          await expect(readFile(filePath)).rejects.toThrow()
        } },
      }
    },
  },
  {
    entry: '软删记忆之后，去掉它在主题索引里的那一行', fault: '还在用的另一份解析不了',
    async run(logged) {
      const w = open()
      await w.table.create(record({ id: 'mem_a', name: '发版步骤' }))
      await w.table.create(record({ id: 'mem_other', name: '旁观' }))
      await w.table.maintain([globalDir()])
      await applied(w.table, globalDir(), { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版' })
      const first = (await w.table.locate('mem_a', GLOBAL))!.filePath
      await w.table.create(record({ id: 'mem_a', name: '另一份' }))
      const fault = await corruptKeepingId(first)
      await w.table.update('mem_a', GLOBAL, r => ({ ...r, status: 'deleted' }))
      const isHit = (await w.table.locateChecked('mem_a', GLOBAL)).unread.some(u => u.path === first)
      const expectInTopic = async () => { expect((await placement(globalDir())).mem_a).toEqual(['发版']) }
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          await expectInTopic()
        },
        expectReported: () => expectLogged(logged(), '主题索引稍后补做'),
        after: { redone: async () => {
          await touch(w, '改一下')
          await expectInTopic()
          expect(await rowOf(globalDir(), 'mem_a')).toBe(await expectedRow(w.table, 'mem_a', GLOBAL))
        } },
      }
    },
  },
  {
    entry: '改写记忆之后，改它在主题索引里的那一行', fault: '刚写下的文件读取失败',
    async run(logged) {
      const w = open()
      await w.table.create(record({ id: 'mem_a', name: '发版步骤' }))
      await w.table.create(record({ id: 'mem_other', name: '旁观' }))
      await w.table.maintain([globalDir()])
      await applied(w.table, globalDir(), { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版' })
      const { filePath } = (await w.table.locate('mem_a', GLOBAL))!
      let fault: FailingRead | undefined
      const midway = breakMidway({ written: path => path === filePath }, () => (fault = failRead(filePath, Infinity)))
      await w.table.update('mem_a', GLOBAL, r => ({ ...r, summary: '改过的摘要' }))
      const isHit = fault !== undefined && fault.failed > 0
      const expectInTopic = async () => { expect((await placement(globalDir())).mem_a).toEqual(['发版']) }
      return {
        isHit,
        expectKept: async () => {
          await midway.restore()
          await expectInTopic()
        },
        expectReported: () => expectLogged(logged(), '主题索引稍后补做'),
        after: { redone: async () => {
          await touch(w, '改一下')
          await expectInTopic()
          expect(await rowOf(globalDir(), 'mem_a')).toBe(await expectedRow(w.table, 'mem_a', GLOBAL))
        } },
      }
    },
  },
  {
    entry: '补做已经写成的操作，做完销掉日志里的那一行', fault: '项目目录的标记读取失败',
    async run(logged) {
      const previous = open()
      await previous.table.create(record({ id: 'mem_other', name: '旁观' }))
      await previous.table.create(record({ id: 'mem_a', ...inWs, content: '第一版' }))
      const op = newWriteOp({ steps: [{ kind: STEP }] })
      await previous.table.update('mem_a', IN_WS, r => ({ ...r, content: '第二版' }), op)
      const next = open()
      const fault = failRead(join(wsDir(), WORKSPACE_MARKER), Infinity)
      await touch(next, '第一次')
      return {
        isHit: fault.failed > 0,
        expectKept: async () => {
          await fault.restore()
          expect(next.ran).toEqual([])
          expect(next.journal.pending().map(row => row.op)).toEqual([op.id])
        },
        expectReported: () => expectLogged(logged(), `补做被打断的操作 ${op.id} 失败`),
        after: { redone: async () => {
          await touch(next, '第二次')
          expect(next.ran).toEqual(['第二版'])
          expect(next.journal.pending()).toEqual([])
        } },
      }
    },
  },
  {
    entry: '维护时核对历史版本，清掉找不到记忆的历史', fault: '记忆所在的项目目录是断掉的链接',
    async run(logged) {
      const w = open()
      await w.table.create(record({ id: 'mem_a', ...inWs }))
      await w.table.create(record({ id: 'mem_other', name: '旁观' }))
      await oldVersion(globalDir())
      const fault = await breakDirectory(wsDir())
      const isHit = (await w.table.census()).unverified.length > 0
      await w.table.maintain([globalDir()])
      return {
        isHit,
        expectKept: async () => {
          await fault.restore()
          expect(await w.table.history.memoryIds(globalDir())).toEqual(['mem_a'])
        },
        expectReported: () => expectLogged(logged(), '个历史目录归谁'),
        // 拿不准的在一个进程里只查一次：换一个进程再维护
        after: { redone: async () => {
          await open().table.maintain([globalDir()])
          expect(await w.table.history.memoryIds(wsDir())).toEqual(['mem_a'])
          expect(await w.table.history.memoryIds(globalDir())).toEqual([])
        } },
      }
    },
  },
  {
    entry: '按快照恢复，把一条写回去', fault: '盘上现在的那一份解析不了',
    async run() {
      const w = open()
      await w.table.create(record({ id: 'mem_a', name: '原来的名字' }))
      const snapshots = new SnapshotStore(new SidecarStore({ root: memories(), schemas: sidecarSchemas, log: console }).snapshots)
      const snapshot = await snapshots.capture({ operation: 'manual', description: '改名之前', records: [(await w.store.get('mem_a'))!] }, 1)
      await w.store.update({ id: 'mem_a' }, r => ({ ...r, name: '改过的名字', content: '之后改的正文' }), GLOBAL)
      const path = (await w.table.locate('mem_a', GLOBAL))!.filePath
      const original = await readFile(path, 'utf8')
      const broken = await corruptKeepingId(path)
      const restore = () => executeSnapshotTool({ action: 'restore', snapshotId: snapshot.id, overwriteChanged: true }, { workspacePath: undefined }, { store: w.store, snapshots, now: () => 2 })
      const result = await restore()
      return {
        isHit: await w.table.locate('mem_a', GLOBAL) === undefined,
        expectKept: async () => {
          await broken.restore()
          expect(await readFile(path, 'utf8')).toBe(original)
        },
        expectReported: () => { expect(result.message).toContain('1 条现在的文件或所在目录读不出（mem_a），没有恢复') },
        after: { redone: async () => {
          expect(await restore()).toMatchObject({ restored: ['mem_a'] })
          expect(await w.store.copiesOf('mem_a')).toHaveLength(1)
        } },
      }
    },
  },
  {
    entry: '遗忘一条', fault: '它自己的文件解析不了，最近删除里还有同 id 的旧的一份',
    async run() {
      const w = open()
      const sides = new SidecarStore({ root: memories(), schemas: sidecarSchemas, log: console })
      await w.table.create(record({ id: 'mem_a', name: '在用的' }))
      const path = (await w.table.locate('mem_a', GLOBAL))!.filePath
      await w.table.create(record({ id: 'mem_a', name: '删掉的', status: 'deleted', deletedAt: Date.now() }))
      const original = await readFile(path, 'utf8')
      const broken = await corruptKeepingId(path)
      const forget = () => executeForget({ ids: ['mem_a'], reason: '用户要求' }, { workspacePath: undefined }, {
        store: w.store, snapshots: new SnapshotStore(sides.snapshots), decisions: new PendingDecisionsStore(sides.pending), log: console,
      })
      const result = await forget()
      return {
        isHit: (await w.table.locateChecked('mem_a', GLOBAL)).unread.length > 0,
        expectKept: async () => {
          await broken.restore()
          expect(await readFile(path, 'utf8')).toBe(original)
        },
        expectReported: () => {
          expect(result).toMatchObject({ ok: false, missing: [] })
          expect(result.message).toContain('记忆 mem_a 的文件读不出，这次没有删除')
        },
        after: { redone: async () => { expect(await forget()).toMatchObject({ forgotten: ['mem_a'] }) } },
      }
    },
  },
]
