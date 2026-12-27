import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CREATE_RECEIPT_FIELDS } from '../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { changeReceiptStep, ledgerSteps } from '../../src/governance/op-steps.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal, type OpJournalOptions } from '../../src/storage/op-journal.ts'
import { createRootLock, loadSqliteQuietly } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { newWriteOp } from '../../src/storage/table.ts'
import { MemoryStore } from '../../src/store.ts'
import { hasPendingReceipts, settleOpenGroups } from '../../src/tools/changeset.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 一组改动做到一半进程退出：记忆已经写成，回执还等着按操作日志补记。下一个进程收掉半个组时操作日志读不出，
// 不能当成没有要补的而把整条条目清掉：那次写入从此没有撤销入口。真 node:sqlite、真文件表、临时目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。

const T0 = 1_700_000_000_000
const ENTRY = 'pd_half_done'
const GROUP = 'group1'
const quiet = { info() {}, warn() {}, error() {} }

const bases: string[] = []
const journals: OpJournal[] = []
afterAll(async () => {
  for (const journal of journals) journal.close()
  for (const base of bases) await rm(base, { recursive: true, force: true })
})

const journalPath = (base: string) => join(base, 'op-journal.sqlite')

/** 一个「进程」：自己的日志连接、自己的锁，账本步骤已登记。 */
function open(base: string, loadSqlite?: OpJournalOptions['loadSqlite']) {
  const root = join(base, 'memories')
  const journal = new OpJournal({ path: journalPath(base), log: quiet, ...(loadSqlite === undefined ? {} : { loadSqlite }) })
  journals.push(journal)
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, log: quiet, lock, now: () => T0, schemas: sidecarSchemas })
  const store = new MemoryStore(new FileTable({ root, log: quiet, lock, journal, stats: sidecar.recallStats, now: () => T0 }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, lock)
  store.registerSteps(ledgerSteps(decisions, quiet))
  return { store, journal, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet }
}

/** 上一个进程：组开了头，建的那条记忆写成了，回执还没记上就退出。 */
async function interrupted() {
  const base = await mkdtemp(join(tmpdir(), 'pm-open-groups-'))
  bases.push(base)
  const previous = open(base)
  await previous.decisions.addDreamsRun(ENTRY, { summary: '一次整理', workspace: 'global' }, T0)
  await previous.decisions.openGroup(ENTRY, GROUP)
  await previous.store.create(record({ id: 'mem_made' }), newWriteOp({ steps: [changeReceiptStep({ entryId: ENTRY, opId: 'change1', opKind: 'create', fields: [...CREATE_RECEIPT_FIELDS], group: GROUP })] }))
  const wasPending = hasPendingReceipts(previous.store, ENTRY, GROUP)
  previous.journal.close()
  return { base, wasPending }
}

/** 库正被别的连接占着：打开就报忙。计次数，证明走到过。 */
function busySqlite() {
  const sqlite = loadSqliteQuietly()!
  const state = { isBusy: true, refused: 0 }
  class DatabaseSync extends sqlite.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
      if (state.isBusy) {
        state.refused++
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      super(...args)
    }
  }
  return { state, load: () => ({ DatabaseSync }) }
}

it('操作日志读得出时：先补记回执，再把那半个组撤掉', async () => {
  const { base, wasPending } = await interrupted()
  expect(wasPending).toBe(true)
  const next = open(base)
  await settleOpenGroups(next, { by: 'test' })
  expect((await next.store.get('mem_made'))?.status).toBe('deleted')
})

describe('收掉半个组时操作日志正忙', () => {
  async function settledWhileBusy() {
    const { base, wasPending } = await interrupted()
    const busy = busySqlite()
    const next = open(base, busy.load)
    await settleOpenGroups(next, { by: 'test' }).catch(() => undefined)
    busy.state.isBusy = false
    return { wasPending, refused: busy.state.refused, isStillPending: hasPendingReceipts(next.store, ENTRY, GROUP), entry: await next.decisions.get(ENTRY), made: await next.store.get('mem_made') }
  }

  let outcome: Awaited<ReturnType<typeof settledWhileBusy>>
  beforeAll(async () => { outcome = await settledWhileBusy() })

  it('前提：回执等着补记，日志打不开过，不忙之后那一行还在，写成的记忆也还在用', () => {
    expect(outcome).toMatchObject({ wasPending: true, isStillPending: true, made: { status: 'active' } })
    expect(outcome.refused).toBeGreaterThan(0)
  })

  it.fails('条目还在，组还没收', () => {
    expect(outcome.entry?.openGroups).toEqual([GROUP])
  })
})

describe.skipIf(process.getuid?.() === 0)('收掉半个组时操作日志只读', () => {
  async function settledWhileReadOnly() {
    const { base, wasPending } = await interrupted()
    const next = open(base)
    await chmod(journalPath(base), 0o400)
    let isAvailable: boolean
    try {
      isAvailable = next.journal.isAvailable()
      await settleOpenGroups(next, { by: 'test' }).catch(() => undefined)
    } finally {
      await chmod(journalPath(base), 0o600)
    }
    return { wasPending, isAvailable, entry: await next.decisions.get(ENTRY), made: await next.store.get('mem_made') }
  }

  let outcome: Awaited<ReturnType<typeof settledWhileReadOnly>>
  beforeAll(async () => { outcome = await settledWhileReadOnly() })

  it('前提：回执等着补记，日志不可用，写成的记忆还在用', () => {
    expect(outcome).toMatchObject({ wasPending: true, isAvailable: false, made: { status: 'active' } })
  })

  it.fails('条目还在，组还没收', () => {
    expect(outcome.entry?.openGroups).toEqual([GROUP])
  })
})
