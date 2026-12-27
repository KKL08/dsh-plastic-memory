import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { CheckupRecordStore } from '../../src/governance/checkup-records.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { ledgerSteps } from '../../src/governance/op-steps.ts'
import { runOrganize } from '../../src/gui/organize-run.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { UNSORTED_TITLE, readIndex } from '../../src/topic-index.ts'
import { record } from '../helpers/record.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 整理主题索引时，刚建的整理记录读不出、回执记不上：索引改了就再也撤不回来，所以不能动索引。真实目录、操作日志和侧表，模型是桩。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const NOW = 1_700_000_000_000
const GLOBAL = { kind: 'global' } as const
const ASSIGN = JSON.stringify({ operations: [{ op: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' }] })

let cleanup: (() => Promise<void>) | undefined
afterEach(async () => {
  await clearReadFaults()
  await cleanup?.()
})

/** 整理一次，模型给一个「把 mem_a 归到发版」。isBroken：整理记录一建好就读不出，整理完再恢复。 */
async function organized(isBroken: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'pm-organize-receipt-'))
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet })
  cleanup = async () => {
    journal.close()
    await rm(root, { recursive: true, force: true })
  }
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, lock, now: () => NOW })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock, journal, now: () => NOW }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  store.registerSteps(ledgerSteps(decisions, quiet))
  await store.create(record({ id: 'mem_a', name: '发版步骤' }))
  await store.maintain(GLOBAL)
  let reads: FailingRead | undefined
  if (isBroken) {
    let entryPath = ''
    breakMidway({ written: (path) => {
      if (!path.startsWith(join(root, STATE_DIR, 'pending') + sep) || !path.endsWith('.json')) return false
      entryPath = path
      return true
    } }, () => (reads = failRead(entryPath, Infinity)))
  }
  const outcome = await runOrganize({ scope: GLOBAL, llm: { model: 'stub', complete: async () => ASSIGN } }, {
    store, decisions, checkups: new CheckupRecordStore(sidecar.checkups), interval: () => () => {}, maxTopics: 30, now: () => NOW, log: quiet,
  }).catch((error: unknown) => ({ kind: 'thrown' as const, error }))
  const failed = reads?.failed ?? 0
  await clearReadFaults()
  return {
    outcome, failed, topics: readIndex((await store.readIndex(GLOBAL))!).topics.map(t => t.name),
    receipts: (await decisions.listSettled()).map(d => d.indexRun?.receipts.length),
  }
}

it('读得出时：归好主题，整理记录上有一份回执', async () => {
  expect(await organized(false)).toMatchObject({ outcome: { kind: 'done' }, topics: ['发版'], receipts: [1] })
})

describe('整理记录建好之后读不出', () => {
  it('前提：记回执时读失败过，整理记录上没有回执', async () => {
    const r = await organized(true)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.receipts).toEqual([0])
  })

  it.fails('主题索引没动', async () => {
    expect((await organized(true)).topics).toEqual([])
  })
})
