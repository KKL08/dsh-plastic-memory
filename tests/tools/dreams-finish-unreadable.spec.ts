import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { basisOf } from '../../src/governance/changeset.ts'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import { DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { Scope } from '../../src/scope.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { SidecarStore, STATE_DIR } from '../../src/storage/sidecar.ts'
import { MemoryStore } from '../../src/store.ts'
import { runDreams } from '../../src/tools/dreams-run.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { clearReadFaults, failRead, type FailingRead } from '../helpers/read-faults.ts'

// 记忆梦境各步做完、给批次条目收尾时条目读不出：结局没记上，不能算做完，算做完了就再没人来收这条条目。真实目录。
// it.fails 的那条断言的是该有的行为，现在还做不到；做到之后它会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_800_000_000_000
const GLOBAL: Scope = { kind: 'global' }
const RUN = 'run_new'
const roots: string[] = []
afterAll(async () => {
  await clearReadFaults()
  for (const root of roots) await rm(root, { recursive: true, force: true })
})

/** 运行一次，唯一的一步改写 mem_a；isBroken：这一步写完之后条目一直读不出，运行结束再恢复。 */
async function ran(isBroken: boolean) {
  const root = await mkdtemp(join(tmpdir(), 'pm-dreams-finish-'))
  roots.push(root)
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock: sidecar.lock }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks, undefined, sidecar.lock)
  await store.create(record({ id: 'mem_a', content: '旧正文', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  let reads: FailingRead | undefined
  const result = await runDreams(GLOBAL, { by: 'manual' }, {
    store, decisions, dreams, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet,
    claimScope: async () => ({ release: async () => {} }),
    activity: async () => ({ isComplete: true, workspaces: new Map() }),
    resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
    config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
    changeFloor: 1, isGovernanceEnabled: () => true, interval: () => () => {}, now: () => T0 + 10, newRunId: () => RUN,
    plan: [{
      name: 'rewrite', needsChanges: false,
      run: async (ctx) => {
        const read = (await store.get('mem_a'))!
        await ctx.apply([{ id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', patch: { content: '新正文' }, expect: { content: read.content } }])
        if (isBroken) reads = failRead(join(root, STATE_DIR, 'pending', `${RUN}.json`), Infinity)
      },
    }],
  })
  const failed = reads?.failed ?? 0
  await clearReadFaults()
  const entry = (await decisions.listSettled()).find(d => d.id === RUN)
  return { result, failed, changes: entry?.changes?.length, end: entry?.dreamsEnd, unfinished: (await dreams.read()).records.get('global')?.unfinished }
}

it('读得出时：算做完，条目上记着结局', async () => {
  const r = await ran(false)
  expect(r).toMatchObject({ result: { kind: 'completed' }, changes: 1, end: { state: 'finished' } })
  expect(r.unfinished).toBeUndefined()
})

describe('收尾时条目读不出', () => {
  let r: Awaited<ReturnType<typeof ran>>
  beforeAll(async () => { r = await ran(true) })

  it('前提：收尾时读失败过；条目还在，带着一处改动，没有结局', () => {
    expect(r.failed).toBeGreaterThan(0)
    expect(r.changes).toBe(1)
    expect(r.end).toBeUndefined()
  })

  it.fails('这次不算做完，条目记在没做完的运行里，下次先收它', () => {
    expect(r.unfinished?.entryIds).toEqual([RUN])
  })
})
