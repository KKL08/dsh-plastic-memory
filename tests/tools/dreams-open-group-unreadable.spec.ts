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
import { applyChangeset, settleOpenGroups, type ApplyResult } from '../../src/tools/changeset.ts'
import { runDreams, type DreamsRunResult } from '../../src/tools/dreams-run.ts'
import { record } from '../helpers/record.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { breakMidway, clearReadFaults, corruptFile, failRead, type FailingRead, type MidwayFault } from '../helpers/read-faults.ts'

// 账本里带着没做完的组的条目此刻读不出：看不见不等于没有没做完的组。真实目录。
// it.fails 的几条断言的是该有的行为，现在还做不到；做到之后它们会变红，改成普通用例。
vi.mock('node:fs/promises', async importOriginal => (await import('../helpers/read-faults.ts')).withReadFaults(await importOriginal()))

const quiet = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_800_000_000_000
const GLOBAL: Scope = { kind: 'global' }

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'pm-open-group-unreadable-'))
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet })
  const store = new MemoryStore(new FileTable({ root, stats: sidecar.recallStats, log: quiet, lock: sidecar.lock }), quiet, sidecar.recallStats)
  const decisions = new PendingDecisionsStore(sidecar.pending, sidecar.lock)
  const deps = { store, decisions, snapshots: new SnapshotStore(sidecar.snapshots), log: quiet }
  await store.create(record({ id: 'mem_a', content: '旧正文', createdAt: T0, updatedAt: T0, lastConfirmedAt: T0 }))
  return {
    root, sidecar, store, decisions, deps,
    pathOf: (entryId: string) => join(root, STATE_DIR, 'pending', `${entryId}.json`),
    contentOf: async (id: string) => (await store.get(id))?.content,
    /** 记忆梦境的一次运行，用一组（只有一步）改写 mem_a 的正文。 */
    async rewrite(entryId: string): Promise<ApplyResult> {
      const read = (await store.get('mem_a'))!
      return applyChangeset([{
        id: 'o1', memoryId: 'mem_a', scopeKey: 'global', basis: [basisOf(read)], kind: 'edit', group: 'g1', patch: { content: '新正文' }, expect: { content: read.content },
      }], { entryId, by: 'dreams', at: T0 + 1, isSecretChecked: false }, deps)
    },
  }
}
type World = Awaited<ReturnType<typeof world>>

const drop = async (w: World) => {
  await clearReadFaults()
  await rm(w.root, { recursive: true, force: true })
}

describe('上次中断留下半个组，记着它的条目读不出时启动记忆梦境', () => {
  let w: World
  let applied: ApplyResult
  let openBefore: string[]
  let isComplete: boolean
  let result: DreamsRunResult
  let stepRuns = 0
  beforeAll(async () => {
    w = await world()
    await w.decisions.addDreamsRun('run_old', { summary: '上次的', workspace: 'global' }, T0)
    applied = await w.rewrite('run_old')
    // 停在组里最后一步写完、拿掉标记之前的样子
    await w.decisions.openGroup('run_old', 'g1')
    openBefore = (await w.decisions.withOpenGroups()).map(d => d.id)
    await corruptFile(w.pathOf('run_old'))
    isComplete = (await w.decisions.listAllChecked()).isComplete
    result = await runDreams(GLOBAL, { by: 'manual' }, {
      ...w.deps, dreams: new DreamsStore(w.sidecar.dreams, w.sidecar.dreamMarks, undefined, w.sidecar.lock),
      claimScope: async () => ({ release: async () => {} }),
      activity: async () => ({ isComplete: true, workspaces: new Map() }),
      resolveLlm: async () => ({ llm: null, isSelected: false, fellBack: false }),
      config: () => ({ ...DREAMS_DEFAULTS, minChanges: 0, maxChangeRatio: 1 }),
      changeFloor: 1, isGovernanceEnabled: () => true, interval: () => () => {}, now: () => T0 + 10, newRunId: () => 'run_new',
      plan: [{ name: 'probe', needsChanges: false, run: async () => { stepRuns++ } }],
    })
  })
  afterAll(() => drop(w))

  it('前提：那一组写下过改动、标记还在；启动时账本读不全；这次运行开始过，那一组没撤掉', async () => {
    expect(applied.groups).toEqual([{ group: 'g1', state: 'applied' }])
    expect(openBefore).toEqual(['run_old'])
    expect(isComplete).toBe(false)
    expect(result.runId).toBe('run_new')
    expect(await w.contentOf('mem_a')).toBe('新正文')
  })

  it.fails('梦境的步骤一步都不做', () => {
    expect(stepRuns).toBe(0)
  })
})

describe('账本里有一条读不出，另一条读得出的带着没做完的组', () => {
  let w: World
  let isComplete: boolean
  beforeAll(async () => {
    w = await world()
    await w.decisions.addDreamsRun('run_bad', { summary: '读不出的', workspace: 'global' }, T0)
    await w.decisions.addDreamsRun('run_good', { summary: '读得出的', workspace: 'global' }, T0)
    await w.rewrite('run_good')
    await w.decisions.openGroup('run_good', 'g1')
    await corruptFile(w.pathOf('run_bad'))
    isComplete = (await w.decisions.listAllChecked()).isComplete
    await settleOpenGroups(w.deps, { by: 'dreams' })
  })
  afterAll(() => drop(w))

  it('读得出的那一组照常撤回', async () => {
    expect(isComplete).toBe(false)
    expect(await w.contentOf('mem_a')).toBe('旧正文')
    expect(await w.decisions.withOpenGroups()).toEqual([])
  })
})

describe('一组已经做成，拿掉标记时条目读不出', () => {
  let w: World
  let applied: ApplyResult
  let contentBefore: string | undefined
  let midway: MidwayFault
  let reads: FailingRead | undefined
  beforeAll(async () => {
    w = await world()
    await w.decisions.addDreamsRun('run_1', { summary: '这次的', workspace: 'global' }, T0)
    // 条目依次写两次：记上这一组、记下回执；再读它就是拿掉标记
    let writes = 0
    midway = breakMidway({ written: path => path === w.pathOf('run_1') && ++writes === 2 }, () => (reads = failRead(w.pathOf('run_1'))))
    applied = await w.rewrite('run_1')
    contentBefore = await w.contentOf('mem_a')
    // 下一次应用改动、撤销、启动梦境都先走这一步
    await settleOpenGroups(w.deps, { by: 'dreams' })
  })
  afterAll(() => drop(w))

  it('前提：这一组报做成了，正文已是新的；之后读条目失败过一次', () => {
    expect(applied.groups).toEqual([{ group: 'g1', state: 'applied' }])
    expect(contentBefore).toBe('新正文')
    expect(midway.isBroken()).toBe(true)
    expect(reads?.failed).toBe(1)
  })

  it.fails('做成的改动不被当成没做完撤回', async () => {
    expect(await w.contentOf('mem_a')).toBe('新正文')
  })
})
