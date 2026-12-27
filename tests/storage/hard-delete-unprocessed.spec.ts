import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { FileVersionHistory, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { ARCHIVE_DIR, GLOBAL_DIR, WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { UnprocessedPlace } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { breakDirectory, clearReadFaults, corruptFile, failRead } from '../helpers/read-faults.ts'

// 彻底删除时有的地方读不出：读得出的照删，读不出的原样留着、报出是哪一处。真实目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL = { kind: 'global' } as const
const WS = '/projects/demo'
const IN_WS = { scope: 'workspace', workspacePath: WS } as const

let root: string
let table: FileTable
let store: MemoryStore
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-hard-delete-unprocessed-'))
  const stats = new InMemoryBatchKvTable<RecallStats>()
  table = new FileTable({ root, stats, log: quiet, now: () => 1_000 * 86_400_000 })
  store = new MemoryStore(table, quiet, stats)
})
afterEach(async () => {
  await clearReadFaults()
  await rm(root, { recursive: true, force: true })
})

const globalDir = () => join(root, GLOBAL_DIR)
const isThere = (path: string) => readFile(path).then(() => true, () => false)
const save = async (partial: Parameters<typeof record>[0]) => {
  const saved = record(partial)
  await table.create(saved)
  return (await table.locate(saved.id, saved.scope === 'global' ? GLOBAL : { kind: 'workspace', workspacePath: saved.workspacePath! }))!.filePath
}
const saveVersion = (dir: string) => new FileVersionHistory().write({ dir, loc: { scope: 'global' } }, {
  versionId: '20231114T221320000Z', record: record({ id: 'mem_a', content: '第一版' }), extras: {}, startedAt: 1, endedAt: 2, kind: STATE_CHANGE_VERSION, writes: [],
})
/** 彻底删除 WS 里的 mem_a，按会话定位：全局的同 id 副本也在要清的范围里。 */
async function hardDelete() {
  const unprocessed: UnprocessedPlace[] = []
  const isDeleted = await store.hardDelete({ id: 'mem_a', workspacePath: WS }, { unprocessed })
  return { isDeleted, unprocessed: unprocessed.map(u => [u.what, u.reason, relative(root, u.dir)]) }
}

it('都读得出：一处都不报', async () => {
  const own = await save({ id: 'mem_a', ...IN_WS })
  const twin = await save({ id: 'mem_a', name: '全局的那份' })
  expect(await hardDelete()).toEqual({ isDeleted: true, unprocessed: [] })
  expect([await isThere(own), await isThere(twin)]).toEqual([false, false])
})

it('全局的同 id 副本一份解析不了、一份读得出：读得出的删掉，解析不了的留着并报出来', async () => {
  const broken = await save({ id: 'mem_a', name: '全局坏掉的' })
  await corruptFile(broken, s => s.replace(/^type: .*$/m, 'type: ['))
  const readable = await save({ id: 'mem_a', name: '全局好着的', status: 'deleted', deletedAt: 999 * 86_400_000 })
  const own = await save({ id: 'mem_a', ...IN_WS })
  expect(await hardDelete()).toEqual({ isDeleted: true, unprocessed: [['copy', 'same-id', GLOBAL_DIR]] })
  expect([await isThere(own), await isThere(readable), await isThere(broken)]).toEqual([false, false, true])
})

it('目录里有一个连内容都读不出的文件：照常删掉，报出有一份认不出是谁的；认得出是别的记忆的坏文件不报', async () => {
  const own = await save({ id: 'mem_a', ...IN_WS })
  const unknown = await save({ id: 'mem_b', ...IN_WS, name: '旁观' })
  await corruptFile(await save({ id: 'mem_c', ...IN_WS, name: '另一条' }), s => s.replace(/^type: .*$/m, 'type: ['))
  const fault = failRead(unknown, Infinity)
  expect(await hardDelete()).toEqual({ isDeleted: true, unprocessed: [['copy', 'unidentified', workspaceDirName(WS)]] })
  await fault.restore()
  expect([await isThere(own), await isThere(unknown)]).toEqual([false, true])
})

it('全局的归档目录列不出：照常删掉，报出那个目录', async () => {
  const twin = await save({ id: 'mem_a', status: 'deleted', deletedAt: 999 * 86_400_000 })
  const own = await save({ id: 'mem_a', ...IN_WS })
  const fault = await breakDirectory(join(globalDir(), ARCHIVE_DIR))
  expect(await hardDelete()).toEqual({ isDeleted: true, unprocessed: [['copy', 'unlisted', join(GLOBAL_DIR, ARCHIVE_DIR)]] })
  await fault.restore()
  expect([await isThere(own), await isThere(twin)]).toEqual([false, true])
})

it('根下有断掉的链接：记忆和够得到的历史照常删掉，报出这个位置没查到；不会放历史的名字不算', async () => {
  const own = await save({ id: 'mem_a', ...IN_WS })
  await saveVersion(globalDir())
  await symlink(join(root, '不存在'), join(root, '断掉的'), 'junction')
  await symlink(join(root, '不存在'), join(root, ARCHIVE_DIR), 'junction')
  expect(await hardDelete()).toEqual({ isDeleted: true, unprocessed: [['history', 'unlisted', '断掉的']] })
  expect(await isThere(own)).toBe(false)
  expect(await table.history.memoryIds(globalDir())).toEqual([])
})

it('根下有断掉的链接：到期的已删记忆照常清掉，连同它的历史', async () => {
  const expired = await save({ id: 'mem_a', status: 'deleted', deletedAt: 1 })
  await saveVersion(globalDir())
  await symlink(join(root, '不存在'), join(root, '断掉的'), 'junction')
  await table.maintain([globalDir()])
  expect(await isThere(expired)).toBe(false)
  expect(await table.history.memoryIds(globalDir())).toEqual([])
})

/** mem_a 现在在全局，以前住过 WS 那个项目、历史还留在那里；项目里另有一条 mem_b，按 breaking 弄坏它的文件。 */
async function livedInWs(breaking: (path: string) => unknown) {
  const other = await save({ id: 'mem_b', ...IN_WS, name: '旁观' })
  await save({ id: 'mem_a' })
  const wsDir = join(root, workspaceDirName(WS))
  await saveVersion(wsDir)
  await breaking(other)
  return { wsDir, other }
}
const breakKeepingId = (path: string) => corruptFile(path, s => s.replace(/^type: .*$/m, 'type: ['))

it('以前住过的目录里有一个无关的坏文件，id 行认得出是别的记忆：记忆和那里的历史照常删掉', async () => {
  const { wsDir, other } = await livedInWs(breakKeepingId)
  const unprocessed: UnprocessedPlace[] = []
  expect(await store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, unprocessed })).toBe(true)
  expect(unprocessed).toEqual([])
  expect(await table.locate('mem_a', GLOBAL)).toBeUndefined()
  expect(await table.history.memoryIds(wsDir)).toEqual([])
  expect(await isThere(other)).toBe(true)
})

it.each<[string, UnprocessedPlace['reason'], (path: string) => unknown]>([
  ['连内容都读不出', 'unidentified', path => failRead(path, Infinity)],
  ['整个写坏、没有 id 行', 'unidentified', path => corruptFile(path)],
  ['id 行就是这条记忆、解析不了', 'same-id', path => corruptFile(path, s => s.replace('mem_b', 'mem_a').replace(/^type: .*$/m, 'type: ['))],
])('以前住过的目录里有一个文件（%s）：记忆照常删掉，分不出是谁的历史留着并报出来', async (_what, reason, breaking) => {
  const { wsDir } = await livedInWs(breaking)
  const unprocessed: UnprocessedPlace[] = []
  expect(await store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, unprocessed })).toBe(true)
  expect(unprocessed.map(u => [u.what, u.reason, u.dir])).toEqual([['history', reason, wsDir]])
  expect(await table.locate('mem_a', GLOBAL)).toBeUndefined()
  expect(await table.history.memoryIds(wsDir)).toEqual(['mem_a'])
})

it.each<[string, string, string[]]>([
  ['就是这条记忆，带行尾注释', 'mem_a # 项目里的那份', ['mem_a']],
  ['就是这条记忆，带引号和行尾注释', '"mem_a" # 项目里的那份', ['mem_a']],
  ['写坏了、解释不了', '[mem_b', ['mem_a']],
  ['是别的记忆，带行尾注释', 'mem_b # 旁观的', []],
  ['是别的记忆，不带注释', 'mem_b', []],
])('以前住过的目录里有一个解析不了的文件，它的 id 行%s：认得出是别的记忆才删那里的历史', async (_what, idLine, left) => {
  const { wsDir } = await livedInWs(path => corruptFile(path, s => s.replace(/^id: .*$/m, `id: ${idLine}`).replace(/^type: .*$/m, 'type: [')))
  const unprocessed: UnprocessedPlace[] = []
  expect(await store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, unprocessed })).toBe(true)
  expect(await table.history.memoryIds(wsDir)).toEqual(left)
  expect(unprocessed.map(u => [u.what, u.dir])).toEqual(left.map(() => ['history', wsDir]))
})

it('以前住过的目录丢了标记：记忆照常删掉，那里的历史留着并报出来', async () => {
  const { wsDir } = await livedInWs(() => rm(join(root, workspaceDirName(WS), WORKSPACE_MARKER)))
  const unprocessed: UnprocessedPlace[] = []
  expect(await store.hardDelete({ id: 'mem_a' }, { at: GLOBAL, unprocessed })).toBe(true)
  expect(unprocessed.map(u => [u.what, u.reason, u.dir])).toEqual([['history', 'unlisted', wsDir]])
  expect(await table.history.memoryIds(wsDir)).toEqual(['mem_a'])
})

it('到期清扫：以前住过的目录里有无关的坏文件照常清；有连内容都读不出的文件，记忆和历史这次都先不清', async () => {
  const wsDir = join(root, workspaceDirName(WS))
  const other = await save({ id: 'mem_b', ...IN_WS, name: '旁观' })
  const expired = await save({ id: 'mem_a', status: 'deleted', deletedAt: 1 })
  await saveVersion(wsDir)
  const fault = failRead(other, Infinity)
  await table.maintain([globalDir()])
  expect([await isThere(expired), await table.history.memoryIds(wsDir)]).toEqual([true, ['mem_a']])
  await fault.restore()
  await breakKeepingId(other)
  await table.maintain([globalDir()])
  expect([await isThere(expired), await table.history.memoryIds(wsDir)]).toEqual([false, []])
})
