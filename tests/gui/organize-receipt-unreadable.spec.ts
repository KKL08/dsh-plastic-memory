import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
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

/** 整理一次，模型给 replies 里的操作（缺省一个「把 mem_a 归到发版」）。breakAt：整理记录上有了几份确认过的回执之后读不出，整理完再恢复；0 是一建好就读不出。kind 为 removed：到那一刻从账本里移除，不是读不出。 */
async function organized(breakAt: number | undefined, reply = ASSIGN, kind: 'unreadable' | 'removed' = 'unreadable') {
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
  await store.create(record({ id: 'mem_b', name: '回滚步骤' }))
  await store.maintain(GLOBAL)
  let reads: FailingRead | undefined
  let isRemoved = false
  if (breakAt !== undefined) {
    let entryPath = ''
    breakMidway({ written: (path) => {
      if (!path.startsWith(join(root, STATE_DIR, 'pending') + sep) || !path.endsWith('.json')) return false
      const { indexRun } = JSON.parse(readFileSync(path, 'utf8')) as { indexRun?: { receipts: Array<{ isConfirmed?: true }> } }
      if (indexRun?.receipts.filter(r => r.isConfirmed === true).length !== breakAt) return false
      entryPath = path
      return true
    } }, async () => {
      if (kind === 'unreadable') return (reads = failRead(entryPath, Infinity))
      isRemoved = await decisions.remove(basename(entryPath, '.json'))
      return { restore: async () => {} }
    })
  }
  const replies = [reply]
  const outcome = await runOrganize({ scope: GLOBAL, llm: { model: 'stub', complete: async () => replies.shift() ?? '{"operations":[]}' } }, {
    store, decisions, checkups: new CheckupRecordStore(sidecar.checkups), interval: () => () => {}, maxTopics: 30, now: () => NOW, log: quiet,
  }).catch((error: unknown) => ({ kind: 'thrown' as const, error }))
  const failed = reads?.failed ?? 0
  await clearReadFaults()
  return {
    outcome, failed, isRemoved, topics: readIndex((await store.readIndex(GLOBAL))!).topics.map(t => t.name),
    entryId: (await decisions.listSettled())[0]?.id, receipts: (await decisions.listSettled()).map(d => d.indexRun?.receipts.length),
  }
}

it('读得出时：归好主题，整理记录上有一份回执', async () => {
  expect(await organized(undefined)).toMatchObject({ outcome: { kind: 'done' }, topics: ['发版'], receipts: [1] })
})

describe('整理记录建好之后读不出', () => {
  it('前提：记回执时读失败过，整理记录上没有回执', async () => {
    const r = await organized(0)
    expect(r.failed).toBeGreaterThan(0)
    expect(r.receipts).toEqual([0])
  })

  it('主题索引没动', async () => {
    expect((await organized(0)).topics).toEqual([])
  })

  it('结果说没做成', async () => {
    expect((await organized(0)).outcome).toMatchObject({ kind: 'failed' })
  })
})

it('整理记录建好之后被移出账本：主题索引没动，结果说没做成', async () => {
  const r = await organized(0, ASSIGN, 'removed')
  expect(r.isRemoved).toBe(true)
  expect(r.receipts).toEqual([])
  expect(r.topics).toEqual([])
  expect(r.outcome).toMatchObject({ kind: 'failed' })
})

describe('第一个操作做成之后整理记录才读不出', () => {
  it('后面的操作不做；说只做成一部分，做成的那个照样可撤', async () => {
    const r = await organized(1, JSON.stringify({ operations: [
      { op: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版的步骤。' },
      { op: 'assign', memoryIds: ['mem_b'], from: UNSORTED_TITLE, to: '回滚', about: '回滚的步骤。' },
    ] }))
    expect(r.failed).toBeGreaterThan(0)
    expect(r.topics).toEqual(['发版'])
    expect(r.receipts).toEqual([1])
    expect(r.outcome).toMatchObject({ kind: 'done', applied: 1, isPartial: true, decisionId: r.entryId })
  })
})
