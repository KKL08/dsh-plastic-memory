import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { basisOf } from '../../src/governance/changeset.ts'
import { resolveGroupId } from '../../src/governance/dreams-merge.ts'
import { CHANGE_RECEIPT_STEP, ledgerSteps } from '../../src/governance/op-steps.ts'
import { dropEmptyRun, settleBatch, type BatchWrite } from '../../src/gui/commands-shared.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { applyChangeset, rollBackEntry } from '../../src/tools/changeset.ts'
import { executeUndo } from '../../src/tools/undo.ts'
import { markAdopted } from '../helpers/adopted-ops.ts'
import { T0, ledgerProcess } from '../helpers/ledger-process.ts'
import { record } from '../helpers/record.ts'

// 一次处理里有一条记忆写成了、回执还等着按操作日志补记：撤销、退回、收尾都不能按手里不全的回执把条目移走，
// 那一处改动从此没有撤销入口。真文件表、真操作日志、临时目录。
const RUN = 'pd_batch'
const ctx = { workspacePath: undefined }
const CONCLUSION = 'c1'.padEnd(40, '0')
const NEW = { a: 'mem_a 新', b: 'mem_b 新' }

let root: string
let processes: Array<ReturnType<typeof ledgerProcess>>
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pm-unrecorded-receipts-'))
  processes = []
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const p of processes) p.close()
  await rm(root, { recursive: true, force: true })
})
const start = () => {
  const p = ledgerProcess(root)
  processes.push(p)
  return p
}
type Process = ReturnType<typeof start>
const contents = async (p: Process) => [(await p.content('mem_a'))[0], (await p.content('mem_b'))[0]]
const entry = (p: Process) => p.decisions.getIncludingSettled(RUN)

/** 整理所选的一批，写成 written 里的几条；最后一条写成之后、回执记上之前进程退出。返回下一个进程和最后写下的那一版。 */
async function interrupted(written: ReadonlyArray<'mem_a' | 'mem_b'>) {
  const p = start()
  for (const id of ['mem_a', 'mem_b']) await p.store.create(record({ id, name: id, content: `${id} 旧`, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  await p.decisions.addChangeRun(RUN, { kind: 'edit', summary: '整理所选', memoryIds: [...written], workspaces: written.map(() => 'global') }, 'batch-edited', T0)
  const edit = async (id: string) => {
    const read = (await p.store.get(id))!
    await applyChangeset([{ id: `o_${id}`, memoryId: id, scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', patch: { content: `${id} 新` }, expect: { content: read.content } }],
      { entryId: RUN, by: 'gui', at: T0 + 1, isSecretChecked: false }, p.deps)
  }
  for (const id of written.slice(0, -1)) await edit(id)
  vi.spyOn(p.store, 'finishOp').mockImplementationOnce(async () => { throw p.exit() })
  const last = written.at(-1)!
  await expect(edit(last)).rejects.toThrow('进程退出')
  p.close()
  const next = start()
  const writes: BatchWrite[] = [{ memoryId: last, op: 'edit', written: (await next.store.get(last)) as MemoryRecord }]
  return { next, writes }
}

/** 补记一直做不成，直到返回的函数被调用。每个进程只补有限几次，恢复之后换一个进程。 */
function failReceipts(p: Process) {
  let tried = 0
  p.store.registerSteps({ ...ledgerSteps(p.decisions, p.deps.log), [CHANGE_RECEIPT_STEP]: async () => {
    tried++
    throw new Error('账本写不进')
  } })
  return () => tried
}

/** 这一刻补不上回执的两种情形；isHit 证明走到过。 */
const FAULTS: Array<[string, (p: Process) => () => boolean]> = [
  ['回执补记不成', (p) => {
    const tried = failReceipts(p)
    return () => tried() > 0
  }],
  ['操作日志读不出', (p) => {
    p.lockJournal()
    return () => p.sqlite.refused > 0
  }],
]

describe('撤销一次整理：两条都写成了，后一条的回执还没记上', () => {
  it('补得上：先补上，两条都撤回去', async () => {
    const { next } = await interrupted(['mem_a', 'mem_b'])
    expect((await entry(next))?.changes).toHaveLength(1)
    expect(await executeUndo({ decisionId: RUN }, ctx, next.deps)).toMatchObject({ kind: 'undone' })
    expect(await contents(next)).toEqual(['mem_a 旧', 'mem_b 旧'])
  })

  it.each(FAULTS)('%s：不撤，什么都不动；补得上之后两条都撤得回', async (_what, fault) => {
    const { next } = await interrupted(['mem_a', 'mem_b'])
    const isHit = fault(next)
    await expect(executeUndo({ decisionId: RUN }, ctx, next.deps)).rejects.toThrow('等着补记')
    expect(isHit()).toBe(true)
    expect(await contents(next)).toEqual([NEW.a, NEW.b])
    expect(await entry(next)).toMatchObject({ id: RUN, changes: [{ memoryId: 'mem_a' }] })

    next.close()
    const later = start()
    expect(await executeUndo({ decisionId: RUN }, ctx, later.deps)).toMatchObject({ kind: 'undone' })
    expect(await contents(later)).toEqual(['mem_a 旧', 'mem_b 旧'])
  })
})

describe('结不了账、按回执退回：唯一一条的回执还没记上', () => {
  it.each(FAULTS)('%s：报错，不当成一条都没写', async (_what, fault) => {
    const { next } = await interrupted(['mem_b'])
    const isHit = fault(next)
    await expect(rollBackEntry(RUN, { by: 'gui' }, next.deps)).rejects.toThrow('等着补记')
    expect(isHit()).toBe(true)
    expect(await contents(next)).toEqual(['mem_a 旧', NEW.b])
  })
})

describe('整理记录收尾：唯一一条的回执还没记上', () => {
  it('补得上：收尾时先补上，给出撤销入口', async () => {
    const { next, writes } = await interrupted(['mem_b'])
    expect(await settleBatch(RUN, writes, next.deps)).toMatchObject({ id: RUN, changes: [{ memoryId: 'mem_b' }] })
  })

  /** 恢复之后换一个进程：整理记录上的回执补得上，撤得回去。 */
  async function expectUndoableLater(p: Process) {
    p.close()
    const later = start()
    expect(await executeUndo({ decisionId: RUN }, ctx, later.deps)).toMatchObject({ kind: 'undone' })
    expect(await contents(later)).toEqual(['mem_a 旧', 'mem_b 旧'])
  }

  it.each(FAULTS)('%s：整理记录留着，这次给不出撤销入口，记一条日志；补得上之后撤得回', async (_what, fault) => {
    const { next, writes } = await interrupted(['mem_b'])
    const isHit = fault(next)
    expect(await settleBatch(RUN, writes, next.deps)).toBeUndefined()
    expect(isHit()).toBe(true)
    expect(next.logged).toContainEqual(expect.stringContaining(`整理记录 ${RUN} 没有收尾，这次给不出撤销入口`))
    expect(await entry(next)).toMatchObject({ id: RUN, changes: [] })
    await expectUndoableLater(next)
  })

  it.each(FAULTS)('当成全退回了来移走整理记录、%s：不移走，记一条日志，不抛错', async (_what, fault) => {
    const { next } = await interrupted(['mem_b'])
    const isHit = fault(next)
    await dropEmptyRun(RUN, next.deps)
    expect(isHit()).toBe(true)
    expect(next.logged).toContainEqual(expect.stringContaining(`整理记录 ${RUN} 没有移出账本`))
    expect(await entry(next)).toMatchObject({ id: RUN })
    await expectUndoableLater(next)
  })

  it('没有等着补记的：空的整理记录移出账本', async () => {
    const p = start()
    await p.decisions.addChangeRun(RUN, { kind: 'edit', summary: '整理所选', memoryIds: ['mem_a'], workspaces: ['global'] }, 'batch-edited', T0)
    await dropEmptyRun(RUN, p.deps)
    expect(await entry(p)).toBeUndefined()
    expect(p.logged).toEqual([])
  })
})

describe('撤销采纳过的梦境改动：记下「撤销过的结论」，以后不再提', () => {
  /** 梦境的一组只有一步，用户采纳过。isJournalBroken：撤掉回执的那一刻起操作日志读不出。 */
  async function undone(isJournalBroken: boolean) {
    const p = start()
    await p.store.create(record({ id: 'mem_a', name: 'mem_a', content: 'mem_a 旧', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
    await p.decisions.addDreamsRun(RUN, { summary: '一次整理', workspace: 'global' }, T0)
    const read = (await p.store.get('mem_a'))!
    await applyChangeset([{ id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', group: resolveGroupId(RUN, CONCLUSION), patch: { content: NEW.a }, expect: { content: read.content } }],
      { entryId: RUN, by: 'dreams', at: T0 + 1, isSecretChecked: false }, p.deps)
    const { op } = (await entry(p))!.changes![0]!
    await markAdopted(p.decisions, RUN, [op])
    const noted: string[][] = []
    const drop = p.decisions.dropChange.bind(p.decisions)
    vi.spyOn(p.decisions, 'dropChange').mockImplementation(async (...args) => {
      await drop(...args)
      if (isJournalBroken) p.lockJournal()
    })
    const result = await executeUndo({ decisionId: RUN, op }, ctx, { ...p.deps, dreams: { noteUndoneMerges: async (_scope: unknown, ids: readonly string[]) => { noted.push([...ids]) } } })
    return { p, result, noted }
  }

  it('没有等着补记的回执：记下', async () => {
    const { p, result, noted } = await undone(false)
    expect(result).toMatchObject({ kind: 'undone' })
    expect(noted).toEqual([[CONCLUSION]])
    expect(await p.content('mem_a')).toEqual(['mem_a 旧', 'active'])
  })

  it('撤完那一刻操作日志读不出：不当成都撤完了，不记，留一条日志，撤销照样算成', async () => {
    const { p, result, noted } = await undone(true)
    expect(p.sqlite.refused).toBeGreaterThan(0)
    expect(result).toMatchObject({ kind: 'undone' })
    expect(noted).toEqual([])
    expect(p.logged).toContainEqual(expect.stringContaining('撤销过的梦境合并没记上，以后可能再提一次'))
    expect(await p.content('mem_a')).toEqual(['mem_a 旧', 'active'])
  })
})
