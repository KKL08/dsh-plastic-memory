import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { tierPlan } from '../../src/governance/dreams-tiers.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { receiptsAfterOpenGroups, settleOpenGroups } from '../../src/tools/changeset.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { T0, ledgerProcess } from '../helpers/ledger-process.ts'
import { breakMidway, clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'
import { record } from '../helpers/record.ts'

// 采纳梦境的方案、用新的替换旧的：先改记忆、再给卡记上裁决，中间断掉的下次整组撤回，卡照旧等着处理；
// 裁决记上了的不撤回，撤销照常能用。真文件表、真操作日志、临时目录。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const ctx = { workspacePath: undefined }
const CARD = 'pd_card'
type Process = ReturnType<typeof ledgerProcess>

let root: string
let processes: Process[]
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-ruling-interrupted-'))
  processes = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  await clearReadFaults()
  for (const p of processes) p.close()
  await rm(root, { recursive: true, force: true })
})
const start = () => {
  const p = ledgerProcess(root)
  processes.push(p)
  return p
}

const BEFORE = { older: ['监听 8100', 'active'], newer: ['监听 8200', 'active'] }
const RULINGS = [
  { what: '采纳纠错方案', change: 'correct', args: { verdict: 'adopt' }, done: ['监听 8200，8100 是写错的', 'active'] },
  { what: '采纳替换方案', change: 'state-change', args: { verdict: 'adopt' }, done: ['监听 8100', 'deleted'] },
  { what: '用新的替换旧的', change: undefined, args: { verdict: 'as-versions', current: 'mem_new' }, done: ['监听 8100', 'deleted'] },
] as const
type Ruling = (typeof RULINGS)[number]

/** 等着处理的一张卡：采纳的带梦境留下的方案，用新的替换旧的是体检报的冲突。 */
async function cardOf(p: Process, { change }: Ruling): Promise<PendingDecision> {
  const [older, newer] = [(await p.store.get('mem_old'))!, (await p.store.get('mem_new'))!]
  const pair = { id: CARD, memoryIds: [older.id, newer.id], workspaces: ['global', 'global'], summary: '端口前后说法不同', fingerprint: conflictFingerprint([older, newer]), firstSeenAt: T0 }
  return change === undefined ? { ...pair, kind: 'conflict' } : {
    ...pair, kind: 'important-pending', change,
    dreamsHold: {
      runId: 'run_1', at: T0, cause: 'important', fromKind: 'conflict', conclusion: 'c1',
      proposal: { ops: tierPlan({ runId: 'run_1', conclusion: 'c1', change, newer, older, draft: { content: '监听 8200，8100 是写错的' } })!, newer: newer.id, reason: '后一条是之后记下的', excerpts: [] },
    },
  }
}
/** 一对全局记忆和它们的那张卡。 */
async function seeded(ruling: Ruling) {
  const p = start()
  for (const [id, content, createdAt] of [['mem_old', BEFORE.older[0]!, T0 - 9], ['mem_new', BEFORE.newer[0]!, T0 - 5]] as const) {
    await p.store.create(record({ id, name: id, content, createdAt, updatedAt: createdAt, lastConfirmedAt: createdAt }))
  }
  await p.putEntry(await cardOf(p, ruling))
  return p
}
const resolve = (p: Process, { args }: Ruling) => executeConfirm({ action: 'resolve', decisionId: CARD, ...args }, ctx, p.deps)
const rule = (p: Process, verdict: 'keep-left' | 'keep-right' | 'not-conflict') => executeConfirm({ action: 'resolve', decisionId: CARD, verdict }, ctx, p.deps)
/** 卡上左边是 mem_old、右边是 mem_new：留一方，另一方删掉。 */
const KEEPS = [['保留左边', 'keep-left', 'newer'], ['保留右边', 'keep-right', 'older']] as const
const state = async (p: Process) => ({ older: await p.content('mem_old'), newer: await p.content('mem_new') })
const card = (p: Process) => p.decisions.getIncludingSettled(CARD)
const onDisk = (p: Process) => JSON.parse(readFileSync(p.entryPath(CARD), 'utf8')) as PendingDecision
const collect = (p: Process) => settleOpenGroups(p.deps, { by: 'dreams' })

describe.each(RULINGS.map(r => [r.what, r] as const))('%s', (_what, ruling) => {
  const done = { older: [...ruling.done], newer: BEFORE.newer }

  /** 处理成了、标记也去掉了，再撤销：记忆回到原样，卡回到待处理。 */
  async function expectUndoable(p: Process) {
    expect(await state(p)).toEqual(done)
    const settled = await card(p)
    expect(settled).toMatchObject({ settled: { verdict: ruling.args.verdict }, changes: [{ memoryId: 'mem_old' }] })
    expect(settled?.openGroups).toBeUndefined()
    expect(await executeUndo({ decisionId: CARD }, ctx, p.deps)).toMatchObject({ kind: 'undone' })
    expect(await state(p)).toEqual(BEFORE)
    expect((await card(p))?.settled).toBeUndefined()
  }

  it('没中断：处理成了，能撤销', async () => {
    const p = await seeded(ruling)
    expect(await resolve(p, ruling)).toMatchObject({ kind: 'resolved' })
    await expectUndoable(p)
  })

  /** 记忆写成了、回执还没记上进程就退出。 */
  async function exitedBeforeReceipt() {
    const p = await seeded(ruling)
    vi.spyOn(p.store, 'finishOp').mockImplementationOnce(async () => { throw p.exit() })
    await expect(resolve(p, ruling)).rejects.toThrow('进程退出')
    expect(await state(p)).toEqual(done)
    expect(onDisk(p).changes ?? []).toEqual([])
    p.close()
    return start()
  }

  /** 回执记上了、裁决还没记进程就退出。 */
  async function exitedBeforeSettled() {
    const p = await seeded(ruling)
    vi.spyOn(p.decisions, 'settle').mockImplementationOnce(async () => { throw p.exit() })
    await expect(resolve(p, ruling)).rejects.toThrow('进程退出')
    expect(await state(p)).toEqual(done)
    expect(onDisk(p).changes).toHaveLength(1)
    expect(onDisk(p).settled).toBeUndefined()
    p.close()
    return start()
  }

  describe.each([['回执还没记上', exitedBeforeReceipt], ['回执记上了、裁决还没记', exitedBeforeSettled]])('%s进程就退出', (_when, exited) => {
    it('下次收拾时撤回：记忆回到原样，卡还等着处理', async () => {
      const next = await exited()
      await collect(next)
      expect(await state(next)).toEqual(BEFORE)
      // 和没处理过时一模一样：空的回执清单、标记都不留
      expect(await card(next)).toEqual(await cardOf(next, ruling))
    })

    it('直接在卡上再处理一次：照样做成，只有这一次的回执，能撤销', async () => {
      const next = await exited()
      expect(await resolve(next, ruling)).toMatchObject({ kind: 'resolved' })
      await expectUndoable(next)
    })

    it.each(KEEPS)('改选%s：删掉的那一方撤销时恢复', async (_keep, verdict, deleted) => {
      const next = await exited()
      expect(await rule(next, verdict)).toMatchObject({ kind: 'resolved' })
      expect(await state(next)).toEqual({ ...BEFORE, [deleted]: [BEFORE[deleted][0], 'deleted'] })
      expect(await executeUndo({ decisionId: CARD }, ctx, next.deps)).toMatchObject({ kind: 'undone', restored: [deleted === 'older' ? 'mem_old' : 'mem_new'] })
      expect(await state(next)).toEqual(BEFORE)
    })

    it('改选不算冲突：过了保留期清扫账本，结论还在', async () => {
      const next = await exited()
      expect(await rule(next, 'not-conflict')).toMatchObject({ kind: 'resolved' })
      await next.decisions.sweep(T0 + 2 * RETENTION_MS)
      expect(await card(next)).toMatchObject({ settled: { verdict: 'not-conflict' } })
      expect(await state(next)).toMatchObject(BEFORE)
    })
  })

  it('裁决记上了、标记没来得及去掉：不撤回，撤销照常能用', async () => {
    const p = await seeded(ruling)
    vi.spyOn(p.decisions, 'closeGroup').mockRejectedValueOnce(new Error('写不进'))
    expect(await resolve(p, ruling)).toMatchObject({ kind: 'resolved' })
    const left = (await card(p))!
    expect(left.openGroups).toHaveLength(1)
    expect(receiptsAfterOpenGroups(left, p.store)).toHaveLength(1)
    await collect(p)
    await expectUndoable(p)
  })

  it('标记还没去掉就撤销：同样撤得了', async () => {
    const p = await seeded(ruling)
    vi.spyOn(p.decisions, 'closeGroup').mockRejectedValueOnce(new Error('写不进'))
    await resolve(p, ruling)
    expect((await card(p))?.openGroups).toHaveLength(1)
    expect(await executeUndo({ decisionId: CARD }, ctx, p.deps)).toMatchObject({ kind: 'undone' })
    expect(await state(p)).toEqual(BEFORE)
  })

  it('记裁决时卡读不出：不报处理好了，读得出之后撤回改动，卡还等着处理', async () => {
    const p = await seeded(ruling)
    let reads: FailingRead | undefined
    breakMidway({ written: path => path === p.entryPath(CARD) && onDisk(p).changes?.length === 1 }, () => (reads = failRead(p.entryPath(CARD), Infinity)))
    const result = await resolve(p, ruling)
    expect(reads?.failed).toBeGreaterThan(0)
    await reads!.restore()
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining('处理结果没有记上') })
    await collect(p)
    expect(await state(p)).toEqual(BEFORE)
    expect(await card(p)).toEqual(await cardOf(p, ruling))
  })

  it('上次的改动这一刻撤不回：这次不处理，卡和标记留着；撤得回之后再处理就成了', async () => {
    const next = await exitedBeforeSettled()
    const path = (await next.store.locate('mem_old'))!.filePath
    const reads = failRead(path, Infinity)
    const result = await resolve(next, ruling)
    expect(reads.failed).toBeGreaterThan(0)
    await reads.restore()
    expect(result).toMatchObject({ kind: 'error', message: expect.stringContaining('还没能确认撤回') })
    expect(await card(next)).toMatchObject({ openGroups: [expect.any(String)], changes: [{ memoryId: 'mem_old' }] })
    expect(await resolve(next, ruling)).toMatchObject({ kind: 'resolved' })
    await expectUndoable(next)
  })
})
