import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal, type OpJournalOptions, type PendingOp } from '../../src/storage/op-journal.ts'
import { createRootLock, loadSqliteQuietly } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { busySqlite } from '../helpers/busy-sqlite.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 收尾要拿「日志里没有等着补的」去清回执、删条目：读不出要和没有分开。真 node:sqlite、临时目录。
const denied = vi.hoisted(() => new Set<string>())
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    accessSync: (path: Parameters<typeof actual.accessSync>[0], mode?: number) => {
      if (denied.has(String(path))) throw Object.assign(new Error(`EACCES: permission denied, access '${String(path)}'`), { code: 'EACCES' })
      actual.accessSync(path, mode)
    },
  }
})

const quiet = { info() {}, warn() {}, error() {} }
const STEP = { kind: 'ledger-change-receipt', entryId: 'pd_1' }
const row: PendingOp = { op: 'op_1', at: 1, target: { kind: 'write', memoryId: 'mem_a', dir: '/root/global', fields: [], after: 'f' }, steps: [STEP] }

let dir: string
const journals: OpJournal[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-op-journal-checked-')) })
afterEach(async () => {
  denied.clear()
  for (const journal of journals.splice(0)) journal.close()
  await rm(dir, { recursive: true, force: true })
})
const path = () => join(dir, 'op-journal.sqlite')
function open(extra: Partial<OpJournalOptions> = {}): OpJournal {
  const journal = new OpJournal({ path: path(), log: quiet, ...extra })
  journals.push(journal)
  return journal
}
/** 直接在库上执行一句：造别的版本、别的进程留下的样子。 */
function onDatabase(sql: string) {
  const db = new (loadSqliteQuietly()!.DatabaseSync)(path())
  db.exec(sql)
  db.close()
}

it('给了路径写法：读回来的行里，记忆目录的路径换回调用方的写法', () => {
  const paths = { store: (given: string) => given.replace(/^\/new\//, '/old/'), load: (given: string) => given.replace(/^\/old\//, '/new/'), storeText: (text: string) => text }
  const moved: PendingOp = { ...row, target: { kind: 'write', memoryId: 'mem_a', dir: '/new/global', fields: [], after: 'f' } }
  const journal = open({ paths })
  journal.begin(moved)
  expect(journal.pendingChecked()).toEqual({ ops: [moved], isReadable: true })
  expect(open().pendingChecked().ops.map(op => op.target)).toEqual([{ ...moved.target, dir: '/old/global' }])
})

it('读得出：有等着补的给出来，没有就是没有', () => {
  const journal = open()
  expect(journal.pendingChecked()).toEqual({ ops: [], isReadable: true })
  journal.begin(row)
  expect(journal.pendingChecked()).toEqual({ ops: [row], isReadable: true })
})

it('库正忙：读不出；不忙之后读得到', () => {
  open().begin(row)
  const busy = busySqlite(true)
  const journal = open({ loadSqlite: busy.load })
  expect(journal.pendingChecked()).toEqual({ ops: [], isReadable: false })
  expect(busy.state.refused).toBe(1)
  busy.state.isBusy = false
  expect(journal.pendingChecked()).toEqual({ ops: [row], isReadable: true })
})

it('库文件本进程读写不了：读不出；写锁内跳过过打开的，恢复之后没清理之前仍算读不出', () => {
  open().begin(row)
  const [asked, wrote] = [open(), open()]
  denied.add(path())
  expect(asked.pendingChecked().isReadable).toBe(false)
  expect(wrote.hasPending()).toBe(false)
  denied.clear()
  expect(asked.pendingChecked()).toEqual({ ops: [row], isReadable: true })
  expect(wrote.pendingChecked().isReadable).toBe(false)
})

it('打开着的库查询出错：读不出', () => {
  const journal = open()
  journal.begin(row)
  onDatabase('DROP TABLE ops')
  expect(journal.pendingChecked()).toEqual({ ops: [], isReadable: false })
})

it.each([
  ['不是 JSON', '{ 坏的'],
  ['没有步骤清单', '{}'],
  ['步骤没有种类', '{"steps":[{}]}'],
])('有一行读不懂（%s）：算读不出，读得懂的照样给出来', (_what, body) => {
  const journal = open()
  journal.begin(row)
  onDatabase(`INSERT INTO ops(op, at, body) VALUES ('op_bad', 2, '${body}')`)
  expect(journal.pendingChecked()).toEqual({ ops: [row], isReadable: false })
})

it.each<[string, () => Promise<Partial<OpJournalOptions>>]>([
  ['node:sqlite 不可用', async () => ({ loadSqlite: () => undefined })],
  ['库由更新的版本写过', async () => { onDatabase('PRAGMA user_version = 99'); return {} }],
  ['库建不出来', async () => { await writeFile(join(dir, 'file'), ''); return { path: join(dir, 'file', 'op-journal.sqlite') } }],
])('整个进程没有日志（%s）：算读得出、一行都没有', async (_what, prepare) => {
  const journal = open(await prepare())
  expect(journal.pendingChecked()).toEqual({ ops: [], isReadable: true })
  expect(journal.isAvailable()).toBe(false)
})

it('文件表上问：日志读不出时操作按还要补做答、步骤答读不出；没有日志、写锁不跨进程时都是没有', () => {
  const table = (opts: { journal?: OpJournal; isExclusive?: boolean }) => {
    const lock = createRootLock({ root: dir, log: quiet })
    if (opts.isExclusive === false) lock.isExclusive = () => false
    const sidecar = new SidecarStore({ root: dir, schemas: sidecarSchemas, log: quiet, lock })
    return new FileTable({ root: dir, stats: sidecar.recallStats, log: quiet, lock, ...(opts.journal !== undefined ? { journal: opts.journal } : {}) })
  }
  const ask = (t: FileTable) => [t.isOpPending('op_1'), t.isOpPending('op_2'), t.hasPendingStepChecked(s => s.kind === STEP.kind), t.hasPendingStepChecked(() => false)]
  open().begin(row)
  expect(ask(table({ journal: open() }))).toEqual([true, false, 'pending', 'none'])
  const busy = open({ loadSqlite: busySqlite(true).load })
  expect(ask(table({ journal: busy }))).toEqual([true, true, 'unreadable', 'unreadable'])
  expect(ask(table({ journal: busy, isExclusive: false }))).toEqual([false, false, 'none', 'none'])
  expect(ask(table({}))).toEqual([false, false, 'none', 'none'])
})

it('按操作 id 查落没落盘，文件上没有它：日志读得出、或整个没有日志时是没写；日志读不出时报错', async () => {
  const lock = createRootLock({ root: dir, log: quiet })
  const sidecar = new SidecarStore({ root: dir, schemas: sidecarSchemas, log: quiet, lock })
  const ask = (journal?: OpJournal) => new FileTable({ root: dir, stats: sidecar.recallStats, log: quiet, lock, ...(journal !== undefined ? { journal } : {}) })
    .locateWrittenBy('mem_a', { kind: 'global' }, 'op_1')
  expect(await ask()).toBeUndefined()
  expect(await ask(open())).toBeUndefined()
  await expect(ask(open({ loadSqlite: busySqlite(true).load }))).rejects.toThrow('操作日志这一刻读不出')
})
