import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
import { hasPendingReceipts, receiptsOfEntry, rollBackEntry } from '../../src/tools/changeset.ts'
import { NOW } from '../helpers/clock.ts'
import { record } from '../helpers/record.ts'
import { openRelease020Table } from '../helpers/release-020.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 用存储接口构造中断点：文件写成后不调 finishOp，让回执留在日志里待补。
// 在同一进程里关闭日志、换新连接恢复，没有真的杀进程。续写只加载 0.2.0 的存储层，没启动旧版宿主。
const GLOBAL = { kind: 'global' } as const
const ENTRY = 'pd_run'
const ID = 'mem_original'
const log = { info() {}, warn() {}, error() {} }
const now = () => NOW

let base: string
let previous: ReturnType<typeof open>
const journals: OpJournal[] = []

function open() {
  const root = join(base, 'memories')
  const journal = new OpJournal({ path: join(base, 'op-journal.sqlite'), log })
  journals.push(journal)
  const lock = createRootLock({ root, log })
  const sidecar = new SidecarStore({ root, log, lock, now, schemas: sidecarSchemas })
  const table = new FileTable({ root, log, lock, journal, stats: sidecar.recallStats, now })
  const store = new MemoryStore(table, log, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, lock)
  const snapshots = new SnapshotStore(sidecar.snapshots)
  store.registerSteps(ledgerSteps(decisions, log))
  return { root, stats: sidecar.recallStats, table, journal, store, decisions, snapshots, log, now }
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'pm-undo-after-recovery-'))
  previous = open()
  await previous.decisions.addDreamsRun(ENTRY, { summary: '一次整理', workspace: 'global' }, NOW)
})

afterEach(async () => {
  for (const journal of journals.splice(0)) journal.close()
  await rm(base, { recursive: true, force: true })
})

async function interruptCreate() {
  const step = changeReceiptStep({ entryId: ENTRY, opId: 'create1', opKind: 'create', fields: [...CREATE_RECEIPT_FIELDS] })
  await previous.table.create(record({ id: ID, content: '初始正文' }), newWriteOp({ steps: [step] }))
  const { filePath } = (await previous.table.locate(ID, GLOBAL))!
  expect(hasPendingReceipts(previous.table, ENTRY)).toBe(true)
  previous.journal.close()
  return filePath
}

async function interruptEdit() {
  await previous.table.create(record({ id: ID, content: '第一版', createdAt: NOW, updatedAt: NOW }))
  const before = (await previous.table.locate(ID, GLOBAL))!.record
  const snapshot = await previous.snapshots.capture({ operation: 'pre-update', description: '改写前', records: [before] }, NOW)
  const step = changeReceiptStep({ entryId: ENTRY, opId: 'edit1', opKind: 'edit', fields: ['content'], snapshotId: snapshot.id })
  await previous.table.update(ID, GLOBAL, r => ({ ...r, content: '第二版', updatedAt: NOW + 1000 }), newWriteOp({ steps: [step] }))
  expect(hasPendingReceipts(previous.table, ENTRY)).toBe(true)
  previous.journal.close()
}

async function recoverAndUndo(content: string) {
  const next = open()
  expect(hasPendingReceipts(next.table, ENTRY)).toBe(true)
  // 进入写入段先补做。撤销会移除回执，所以在这里读出补做后的回执。
  const receipts = await next.store.writeSection(() => receiptsOfEntry(next.decisions, ENTRY))
  expect(hasPendingReceipts(next.table, ENTRY)).toBe(false)
  expect((await next.table.locate(ID, GLOBAL))?.record.content).toBe(content)
  await rollBackEntry(ENTRY, { by: 'review' }, next)
  return { receipts, current: (await next.table.locate(ID, GLOBAL))?.record }
}

it('新建后手改了正文，恢复时不补回执，撤销后记忆仍在用且保留手改内容', async () => {
  const path = await interruptCreate()
  const raw = await readFile(path, 'utf8')
  await writeFile(path, raw.replace('初始正文', '手改的正文'))

  const { receipts, current } = await recoverAndUndo('手改的正文')
  expect(current?.status).toBe('active')
  expect(current?.content).toBe('手改的正文')
  expect(receipts).toHaveLength(0)
})

it('改写后由 0.2.0 续写，恢复时不补回执，撤销后仍是第三版', async () => {
  await interruptEdit()
  const old = await openRelease020Table({ root: previous.root, stats: previous.stats, now: () => NOW + 2000 })
  await old.update(ID, GLOBAL, r => ({ ...r, content: '第三版', updatedAt: NOW + 2000 }))

  const { receipts, current } = await recoverAndUndo('第三版')
  expect(current?.content).toBe('第三版')
  expect(receipts).toHaveLength(0)
})

it('新建后没人改过，恢复时补记回执，撤销后记忆变成已删除', async () => {
  await interruptCreate()
  const { receipts, current } = await recoverAndUndo('初始正文')
  expect(current?.status).toBe('deleted')
  expect(receipts).toHaveLength(1)
})

it('改写后没人续写，恢复时补记回执，撤销后正文回到第一版', async () => {
  await interruptEdit()
  const { receipts, current } = await recoverAndUndo('第二版')
  expect(current?.content).toBe('第一版')
  expect(receipts).toHaveLength(1)
})
