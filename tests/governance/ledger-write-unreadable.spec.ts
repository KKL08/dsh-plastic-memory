import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { indexReceiptStep, ledgerSteps } from '../../src/governance/op-steps.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { Scope } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { OpJournal } from '../../src/storage/op-journal.ts'
import { createRootLock } from '../../src/storage/root-lock.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { receiptsOfEntry } from '../../src/tools/changeset.ts'
import { readIndex, UNSORTED_TITLE } from '../../src/topic-index.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead, type MidwayFault } from '../helpers/read-faults.ts'

// 账本里的一条此刻读不出，往它上面记东西：不能当成条目不在，把已有的回执弄丢。真实目录、操作日志和侧表。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {} }
const GLOBAL: Scope = { kind: 'global' }
const RUN = 'pd_run'

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pm-ledger-write-unreadable-'))
  const journal = new OpJournal({ path: join(root, STATE_DIR, 'op-journal.sqlite'), log: quiet })
  const lock = createRootLock({ root, log: quiet })
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet, lock })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock, journal }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  store.registerSteps(ledgerSteps(decisions, quiet))
  const close = async () => {
    journal.close()
    await rm(root, { recursive: true, force: true })
  }
  return { store, decisions, entryPath: join(root, STATE_DIR, 'pending', `${RUN}.json`), close }
}
type World = Awaited<ReturnType<typeof world>>

const entryOf = async (w: World): Promise<PendingDecision | undefined> => {
  const checked = await w.decisions.getChecked(RUN)
  return checked.kind === 'found' ? checked.entry : undefined
}

/** 两种带主题整理回执的运行：开头记条目，结尾收尾。 */
const RUNS: Array<{ what: string; open: (w: World) => Promise<unknown>; finish: (w: World) => Promise<unknown> }> = [
  {
    what: '整理一次主题索引',
    open: w => w.decisions.addIndexRun(RUN, { summary: '整理', workspace: 'global' }, 1),
    finish: w => w.decisions.finishIndexRun(RUN, op => w.store.isOpPending(op)),
  },
  {
    what: '一次记忆梦境',
    open: w => w.decisions.addDreamsRun(RUN, { summary: '梦境', workspace: 'global' }, 1),
    finish: w => w.decisions.finishChangeRun(RUN, { writes: [] }, op => w.store.isOpPending(op)),
  },
]

describe.each(RUNS)('$what，主题改动写成之后确认回执时条目读不出', ({ open, finish }) => {
  let w: World
  let op: string | undefined
  let topics: string[]
  let midway: MidwayFault
  let reads: FailingRead | undefined
  let isReceiptNoted: boolean
  let entry: PendingDecision | undefined
  beforeAll(async () => {
    w = await world()
    await w.store.create(record({ id: 'mem_a', name: '甲' }))
    await w.store.maintain(GLOBAL)
    await open(w)
    // 回执记下（条目写成）之后，下一次读条目就是提交之后确认它
    midway = breakMidway({ written: path => path === w.entryPath }, () => (reads = failRead(w.entryPath)))
    const outcome = await w.store.applyIndexOp(GLOBAL, { kind: 'assign', memoryIds: ['mem_a'], from: UNSORTED_TITLE, to: '发版', about: '发版。' }, {
      maxTopics: 30,
      prepare: async (id, plan) => {
        isReceiptNoted = await w.decisions.appendIndexReceipt(RUN, { op: id, plan })
        return [indexReceiptStep(RUN)]
      },
    })
    op = outcome.kind === 'applied' ? outcome.op : undefined
    // 收尾可以抛错（这次不算收完），只看回执还在不在
    await w.store.writeSection(() => finish(w)).catch(() => {})
    topics = readIndex((await w.store.readIndex(GLOBAL))!).topics.map(t => t.name)
    entry = await entryOf(w)
  })
  afterAll(async () => {
    await clearReadFaults()
    await w.close()
  })

  it('前提：回执动手前记下了，主题改动写成了，之后读条目失败过一次', () => {
    expect(isReceiptNoted).toBe(true)
    expect(op).toBeDefined()
    expect(topics).toEqual(['发版'])
    expect(midway.isBroken()).toBe(true)
    expect(reads?.failed).toBe(1)
  })

  it('收尾之后这次改动的回执还在条目上', () => {
    expect(entry?.indexRun?.receipts.map(r => r.op)).toEqual([op])
  })
})

describe('同一个 id 重复记一条已结清的条目，第二次记的时候原条目读不出', () => {
  let w: World
  let before: PendingDecision | undefined
  let after: PendingDecision | undefined
  let failed: number
  beforeAll(async () => {
    w = await world()
    const link = (at: number) => w.decisions.addLinkChange(
      record({ id: 'mem_a', name: '甲' }), { added: { related: ['mem_b'], premises: [] }, workspace: 'global', origin: { sessionId: 's1', callId: 'c1' } }, at, RUN,
    )
    await link(1)
    // 撤销过了：重复记不能把它变回没撤销
    await w.decisions.markUndone(RUN)
    before = await entryOf(w)
    const fault = failRead(w.entryPath)
    await link(2).catch(() => {})
    failed = fault.failed
    await fault.restore()
    after = await entryOf(w)
  })
  afterAll(async () => {
    await clearReadFaults()
    await w.close()
  })

  it('前提：原条目标着已撤销，第二次记的时候读它失败了一次', () => {
    expect(before?.settled?.isUndone).toBe(true)
    expect(failed).toBe(1)
  })

  it('原条目不变', () => {
    expect(after).toEqual(before)
  })
})

describe('条目此刻读不出，按它结清、取它的回执', () => {
  let w: World
  beforeAll(async () => {
    w = await world()
    await w.decisions.addChangeRun(RUN, { kind: 'edit', summary: '整理', workspaces: ['global'], memoryIds: ['mem_a'] }, 'batch-edited', 1)
  })
  afterAll(async () => {
    await clearReadFaults()
    await w.close()
  })

  it('结清报错，不答「条目不在」', async () => {
    failRead(w.entryPath)
    await expect(w.decisions.settlePlan(RUN, { writes: [], proposal: { source: 'suggestion', action: 'merge' }, snapshotId: 'snap', fingerprint: 'fp' }, 2)).rejects.toThrow(RUN)
  })

  it('开一个组、关一个组、拿掉一条回执都报错，条目不变', async () => {
    await w.decisions.openGroup(RUN, 'g1')
    const before = await entryOf(w)
    for (const write of [() => w.decisions.openGroup(RUN, 'g2'), () => w.decisions.closeGroup(RUN, 'g1'), () => w.decisions.dropChange(RUN, 'op_1')]) {
      failRead(w.entryPath)
      await expect(write()).rejects.toThrow(RUN)
    }
    expect(await entryOf(w)).toEqual(before)
    await w.decisions.closeGroup(RUN, 'g1')
    expect((await entryOf(w))?.openGroups).toBeUndefined()
  })

  it('取回执报错；读得出时没有回执、条目不在都是空', async () => {
    failRead(w.entryPath)
    await expect(receiptsOfEntry(w.decisions, RUN)).rejects.toThrow(RUN)
    expect(await receiptsOfEntry(w.decisions, RUN)).toEqual([])
    expect(await receiptsOfEntry(w.decisions, 'pd_none')).toEqual([])
  })
})
