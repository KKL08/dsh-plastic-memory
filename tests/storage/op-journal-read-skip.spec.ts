import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { changeReceiptStep, ledgerSteps } from '../../src/governance/op-steps.ts'
import { CREATE_RECEIPT_FIELDS } from '../../src/governance/changeset.ts'
import { hasPendingReceipts, rollBackEntry } from '../../src/tools/changeset.ts'
import { record } from '../helpers/record.ts'

// 操作日志库只读期间，只有锁外的查询（界面看梦境报告时问「这批还有没有回执没记上」）打开失败过：
// 本进程没有漏记写入，库里别的进程留下的待完成操作恢复后照常补做，不当成写入过程里跳过过去销账。
// 真 node:sqlite、真文件表、临时目录；「另一个进程」用同一路径上的另一组实例模拟。

const T0 = 1_700_000_000_000
const GLOBAL = { kind: 'global' } as const
const ENTRY = 'pd_read_skip'

let base: string
let journals: OpJournal[] = []
let warnings: string[] = []
beforeEach(async () => { base = await mkdtemp(join(tmpdir(), 'pm-op-journal-read-skip-')) })
afterEach(async () => {
  for (const journal of journals.splice(0)) journal.close()
  warnings = []
  await rm(base, { recursive: true, force: true })
})

const journalPath = () => join(base, 'op-journal.sqlite')

/** 一个「进程」：自己的日志连接、自己的锁，账本步骤已注册。 */
function open() {
  const root = join(base, 'memories')
  const log = { info: () => {}, warn: (m: string) => { warnings.push(m) }, error: () => {} }
  const journal = new OpJournal({ path: journalPath(), log })
  journals.push(journal)
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, log, lock, now: () => T0, schemas: sidecarSchemas })
  const table = new FileTable({ root, log, lock, journal, stats: sidecar.recallStats, now: () => T0 })
  const store = new MemoryStore(table, log, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, lock)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  store.registerSteps(ledgerSteps(decisions, log))
  return { table, journal, store, decisions, snapshots, log, now: () => T0 }
}

it.skipIf(process.getuid?.() === 0)('锁外查询在库只读期间打开失败过一次：恢复后下一次写入照常补记那条回执，撤回这批后那条记忆变成已删除', async () => {
  // 上一个进程：建了一条记忆，提交了、回执还没记上就退出
  const previous = open()
  await previous.decisions.addDreamsRun(ENTRY, { summary: '一次整理', workspace: 'global' }, T0)
  const op = newWriteOp({ steps: [changeReceiptStep({ entryId: ENTRY, opId: 'change1', opKind: 'create', fields: [...CREATE_RECEIPT_FIELDS] })] })
  await previous.table.create(record({ id: 'mem_original' }), op)
  expect(hasPendingReceipts(previous.table, ENTRY)).toBe(true)
  previous.journal.close()

  // 这个进程第一次用到库是锁外查询，恰好在库只读期间
  const next = open()
  await chmod(journalPath(), 0o400)
  try {
    expect(hasPendingReceipts(next.table, ENTRY)).toBe(false)
  } finally {
    await chmod(journalPath(), 0o600)
  }
  // 恢复后的下一次写入：进写锁先补做
  await next.table.create(record({ id: 'mem_next' }))
  expect(hasPendingReceipts(next.table, ENTRY)).toBe(false)
  expect(warnings.some(w => w.includes('已作废'))).toBe(false)

  await rollBackEntry(ENTRY, { by: 'review' }, next)
  expect((await next.table.locate('mem_original', GLOBAL))?.record.status).toBe('deleted')
})
