import { describe, expect, it } from 'vitest'
import { checkupDuty, readCheckupDuties, pairOwner, dreamsCoverage, dreamsGate, dreamsScopeStatus, DREAMS_DEFAULTS } from '../../src/governance/dreams-gate.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { dreamsRecordSchema, type DreamsRecord } from '../../src/storage/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import type { CheckupCoverage } from '../../src/gui/contract.ts'

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const global = { kind: 'global' } as const
const workspace = { kind: 'workspace', workspacePath: '/proj/a' } as const
const coverage: CheckupCoverage = { isReadComplete: true, baseline: 'read', total: 2, checkedNow: 2, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'done' }
const state = (isComplete = true) => ({ isComplete, settings: new Map([['all', true], ['/proj/a', false]]), records: new Map(), usageRuns: [] })
const checkup = { runId: 'run', at: NOW, closing: 'complete', coverage, succeededAt: NOW }

describe('体检职责和梦境覆盖', () => {
  it('职责复用范围开关且读不全时全为未知', async () => {
    expect(checkupDuty(state(), global)).toBe('dreams')
    expect(checkupDuty(state(), workspace)).toBe('full')
    expect(checkupDuty(state(false), workspace)).toBe('unknown')
    const table = new InMemoryKvTable<DreamsRecord>()
    const dreams = new DreamsStore(table, new InMemoryKvTable())
    await dreams.setEnabled(global, true)
    expect(checkupDuty(await readCheckupDuties(dreams), global)).toBe('dreams')
    table.isComplete = false
    expect(checkupDuty(await readCheckupDuties(dreams), global)).toBe('unknown')
    expect(checkupDuty(await readCheckupDuties({ read: async () => { throw new Error('读失败') } }), global)).toBe('unknown')
  })

  it('配对归属全局或项目成员所在范围', () => {
    const a = record({ id: 'mem_a' })
    const b = record({ id: 'mem_b' })
    const p = record({ id: 'mem_a', scope: 'workspace', workspacePath: workspace.workspacePath })
    expect(pairOwner([a, b])).toEqual(global)
    expect(pairOwner([a, p])).toEqual(workspace)
    expect(pairOwner([p, a])).toEqual(workspace)
  })

  it('八种覆盖状态按优先级判断并保留旧记录未知', () => {
    const status = (c: typeof checkup | undefined, extra = {}) => dreamsCoverage({ isComplete: true, checkup: c, hasRun: true, isOverBudget: false, now: NOW, ...extra })
    expect(status(checkup, { isComplete: false, isOverBudget: true })).toBe('unreadable')
    expect(status(undefined, { hasRun: false, isOverBudget: true })).toBe('never')
    expect(status({ ...checkup, closing: 'failed' }, { isOverBudget: true })).toBe('quota')
    expect(status({ ...checkup, closing: 'failed' })).toBe('failed')
    expect(status({ ...checkup, closing: 'model-unavailable' })).toBe('failed')
    expect(status({ ...checkup, closing: 'capped' })).toBe('incomplete')
    expect(status({ ...checkup, coverage: { ...coverage, never: 1 } })).toBe('incomplete')
    expect(status(undefined)).toBe('unknown')
    expect(status({ ...checkup, closing: 'future' })).toBe('unknown')
    expect(status({ ...checkup, succeededAt: NOW - 21 * DAY - 1 })).toBe('stale')
    expect(status(checkup)).toBe('ok')
  })

  it('未完成和未知体检免变化门槛但仍检查间隔额度空闲和退避', () => {
    const completed = { runId: 'run', startedAt: NOW - 8 * DAY, endedAt: NOW - 8 * DAY }
    const input = { now: NOW, config: DREAMS_DEFAULTS, record: { completed, checkup }, changes: 0, usageRuns: [], isIdle: true }
    expect(dreamsGate(input)).toMatchObject({ reason: 'no-changes' })
    for (const closing of ['capped', 'failed', 'future']) {
      const record = { completed, checkup: { ...checkup, closing } }
      expect(dreamsGate({ ...input, record })).toEqual({ pass: true })
      expect(dreamsGate({ ...input, record, isIdle: false })).toMatchObject({ gate: 2 })
      expect(dreamsGate({ ...input, record, usageRuns: [{ at: NOW, tokens: DREAMS_DEFAULTS.weeklyTokenCap }] })).toMatchObject({ gate: 4 })
      expect(dreamsGate({ ...input, record: { ...record, completed: { ...completed, endedAt: NOW } } })).toMatchObject({ reason: 'too-soon' })
      expect(dreamsGate({ ...input, record: { ...record, failure: { count: 1, failedAt: NOW } } })).toMatchObject({ reason: 'retry-later' })
    }
    expect(dreamsGate({ ...input, record: { completed } })).toEqual({ pass: true })
  })

  it('新字段保留实际覆盖和成功时间且未知收尾仍读得进', () => {
    expect(dreamsRecordSchema.parse({ id: 'global', checkup })).toEqual({ id: 'global', checkup })
    expect(dreamsRecordSchema.parse({ id: 'global', checkup: { ...checkup, closing: 'future' } }).checkup?.closing).toBe('future')
  })
})

it('先成功、后失败的范围保留上次成功时间，显示失败而不是从未成功', async () => {
  const dreams = new DreamsStore(new InMemoryKvTable<DreamsRecord>(), new InMemoryKvTable())
  await dreams.setEnabled(global, true)
  const lastResult = (runId: string, kind: string) => ({ runId, kind, by: 'auto', endedAt: NOW, steps: [], usageTokens: 0 })
  await dreams.begin(global, 'run_1', NOW - 2 * DAY)
  expect(await dreams.complete(global, { runId: 'run_1', startedAt: NOW - 2 * DAY, endedAt: NOW - 2 * DAY }, {}, lastResult('run_1', 'completed'), { ...checkup, runId: 'run_1', at: NOW - 2 * DAY, succeededAt: NOW - 2 * DAY })).toBe(true)
  await dreams.begin(global, 'run_2', NOW)
  expect(await dreams.stop(global, 'run_2', { stoppedAt: NOW, reason: 'failed', entryIds: [] }, lastResult('run_2', 'failed'), { runId: 'run_2', at: NOW, closing: 'failed' })).toBe(true)
  const state = await dreams.read()
  expect(state.records.get('global')?.checkup).toMatchObject({ runId: 'run_2', closing: 'failed', succeededAt: NOW - 2 * DAY })
  expect(dreamsScopeStatus(state, global, DREAMS_DEFAULTS, NOW)).toEqual({ checkupDuty: 'dreams', dreamsCoverage: 'failed' })
})

it('刚打开、还没跑过的范围是从未成功；职责是 full 时不给状态', async () => {
  const dreams = new DreamsStore(new InMemoryKvTable<DreamsRecord>(), new InMemoryKvTable())
  await dreams.setEnabled(global, true)
  await dreams.setEnabled(workspace, false)
  const state = await dreams.read()
  expect(state.records.has('global')).toBe(true)
  expect(dreamsScopeStatus(state, global, DREAMS_DEFAULTS, NOW)).toEqual({ checkupDuty: 'dreams', dreamsCoverage: 'never' })
  expect(dreamsScopeStatus(state, workspace, DREAMS_DEFAULTS, NOW)).toBeUndefined()
})
