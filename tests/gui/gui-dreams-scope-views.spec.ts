import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { pairBasis } from '../../src/governance/dreams-tiers.ts'
import { conflictFingerprint } from '../../src/governance/decisions.ts'
import { collectCheckupView, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { checkupViewSchema, GUI_VIEW_VERSION, healthViewSchema, pendingViewSchema, RETENTION_MS, type PendingItem } from '../../src/gui/contract.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { createPluginEnv, sidecarSchemas } from '../helpers/plugin-env.ts'
import { record } from '../helpers/record.ts'

const NOW = 1_800_000_000_000
const DAY = 86_400_000
const GLOBAL = { kind: 'global' } as const
const WS = '/proj/a'
const PROJECT = { kind: 'workspace', workspacePath: WS } as const
let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-dreams-scope-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function world() {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, now: () => NOW })
  const e = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => NOW })
  const dreams = new DreamsStore(sidecar.dreams, sidecar.dreamMarks)
  return { ...e, dreams, sidecar, cache: sidecar.scanCache, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), memoryRoot: root, now: () => NOW }
}
type World = ReturnType<typeof world>

const FULL_COVERAGE = { isReadComplete: true, baseline: 'none', total: 1, checkedNow: 1, never: 0, changed: 0, awaiting: 0, oldestCheckedAt: null, stopped: 'done' } as const

/** 梦境在这个范围上次做完、体检一步查成在 succeededAt。 */
async function dreamsChecked(e: World, key: string, succeededAt: number) {
  await e.sidecar.dreams.update(key, cur => ({
    ...cur!, completed: { runId: 'run_1', startedAt: succeededAt, endedAt: succeededAt },
    checkup: { runId: 'run_1', at: succeededAt, closing: 'complete', coverage: FULL_COVERAGE, succeededAt },
  }))
}

describe('体检视图和健康视图写出每个范围的职责', () => {
  it('没开梦境的范围明确写普通职责，不带梦境覆盖和查成时间', async () => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(GLOBAL, false)
    const checkup = await collectCheckupView(e)
    expect(checkup.scopes[0]).toMatchObject({ checkupDuty: 'full' })
    expect(checkup.scopes[0]).not.toHaveProperty('dreamsCoverage')
    expect(checkup.scopes[0]).not.toHaveProperty('dreamsCheckedAt')
    const views = await collectGlobalViews(e)
    expect(views.health.layers[0]).toMatchObject({ checkupDuty: 'full' })
  })

  it('梦境总况带运行前快照的开关：关着写 false，没接开关按开着', async () => {
    const e = world()
    await e.store.create(record())
    expect((await collectCheckupView({ ...e, isRestoreSnapshotsOn: () => false })).dreams?.restoreSnapshots).toBe(false)
    expect((await collectCheckupView({ ...e, isRestoreSnapshotsOn: () => true })).dreams?.restoreSnapshots).toBe(true)
    expect((await collectCheckupView(e)).dreams?.restoreSnapshots).toBe(true)
  })

  it('没接梦境设置时同样按普通职责写出', async () => {
    const e = world()
    await e.store.create(record())
    const { dreams: _dreams, ...withoutDreams } = e
    expect((await collectCheckupView(withoutDreams)).scopes[0]).toMatchObject({ checkupDuty: 'full' })
  })

  it('开了梦境的范围带梦境上次查成的时间；从没查成过不带', async () => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(GLOBAL, true)
    expect((await collectCheckupView(e)).scopes[0]).not.toHaveProperty('dreamsCheckedAt')
    await dreamsChecked(e, 'global', NOW - 2 * DAY)
    expect((await collectCheckupView(e)).scopes[0]).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'ok', dreamsCheckedAt: NOW - 2 * DAY })
  })

  it('梦境设置读不到时不带梦境上次查成的时间，即使账本里有', async () => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(GLOBAL, true)
    await dreamsChecked(e, 'global', NOW - 2 * DAY)
    await writeFile(join(root, '.state', 'dreams', `${createHash('sha1').update(WS).digest('hex')}.json`), JSON.stringify({ id: WS, enabled: '坏值' }))
    const scope = (await collectCheckupView(e)).scopes[0]
    expect(scope).toMatchObject({ checkupDuty: 'unknown', dreamsCoverage: 'unreadable' })
    expect(scope).not.toHaveProperty('dreamsCheckedAt')
  })

  it.each(['manual', 'auto', 'agent'] as const)('上次体检取自完成记录：写出是谁发起的（%s）', async (by) => {
    const e = world()
    await e.store.create(record())
    await e.checkups.complete([GLOBAL], { startedAt: NOW - DAY, completedAt: NOW - DAY + 1000, by })
    expect((await collectCheckupView(e)).scopes[0]).toMatchObject({ lastCheckupAt: NOW - DAY + 1000, lastCheckupBy: by })
  })

  it('从没体检过：不写是谁发起的', async () => {
    const e = world()
    await e.store.create(record())
    const scope = (await collectCheckupView(e)).scopes[0]
    expect(scope?.lastCheckupAt).toBeNull()
    expect(scope).not.toHaveProperty('lastCheckupBy')
  })

  it('梦境设置读不到时各范围写职责未知、覆盖读不到', async () => {
    const e = world()
    await e.store.create(record())
    await e.dreams.setEnabled(GLOBAL, true)
    await writeFile(join(root, '.state', 'dreams', `${createHash('sha1').update('global').digest('hex')}.json`), JSON.stringify({ id: 'global', enabled: '坏值' }))
    expect((await collectCheckupView(e)).scopes[0]).toMatchObject({ checkupDuty: 'unknown', dreamsCoverage: 'unreadable' })
  })
})

describe('体检视图里梦境上次运行的原因', () => {
  const CAUSE = { step: 'ask', kind: 'model-error', hostCode: 'RATE_LIMIT', message: '429 too many requests' }
  const lastResult = (kind: string, extra: object = {}) => ({ runId: 'run_1', kind, by: 'auto' as const, endedAt: NOW - DAY, steps: [], usageTokens: 0, ...extra })
  const globalRun = async (e: World) => (await collectCheckupView(e)).scopes.find(s => s.scope.kind === 'global')?.dreams?.run

  it('上次没做完带原因：状态、连续次数和原因一起写出', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await e.sidecar.dreams.update('global', cur => ({ ...cur!, failure: { count: 2, failedAt: NOW - DAY }, lastResult: lastResult('failed', { cause: CAUSE }) }))
    expect(await globalRun(e)).toEqual({ state: 'failed', at: NOW - DAY, usageTokens: 0, failureCount: 2, cause: CAUSE })
  })

  it('模型用不了带原因：照样写出原因', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const cause = { step: 'ask', kind: 'no-model' }
    await e.sidecar.dreams.update('global', cur => ({ ...cur!, lastResult: lastResult('model-unavailable', { cause }) }))
    expect(await globalRun(e)).toEqual({ state: 'model-unavailable', at: NOW - DAY, usageTokens: 0, cause })
  })

  it('升级前写的结果没有原因：不带原因', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await e.sidecar.dreams.update('global', cur => ({ ...cur!, failure: { count: 1, failedAt: NOW - DAY }, lastResult: lastResult('failed') }))
    expect(await globalRun(e)).toEqual({ state: 'failed', at: NOW - DAY, usageTokens: 0, failureCount: 1 })
  })

  it('留着没收尾、又不是上次结果的那次运行（中途停了）：不带上次结果的原因', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await e.sidecar.dreams.update('global', cur => ({
      ...cur!, lastResult: lastResult('failed', { cause: CAUSE }),
      unfinished: { runId: 'run_2', startedAt: NOW - 60_000, stoppedAt: NOW - 30_000, reason: 'lost', entryIds: [] },
    }))
    expect(await globalRun(e)).toEqual({ state: 'lost', at: NOW - 30_000, entryId: 'run_2' })
  })
})

describe('视图读端对新字段的容错', () => {
  it('上次查成的时间是坏值时按没有处理，整份视图照常读出', () => {
    const view = {
      version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null,
      scopes: [{
        checkupDuty: 'dreams', dreamsCoverage: 'ok', dreamsCheckedAt: '昨天', scope: GLOBAL, isCheckable: true, frequency: 'manual', isOwn: false,
        lastCheckupAt: null, nextCheckupAt: null, isDue: false, isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
      }],
    }
    const parsed = checkupViewSchema.parse(view)
    expect(parsed.scopes[0]?.dreamsCheckedAt).toBeUndefined()
    expect(parsed.scopes[0]?.checkupDuty).toBe('dreams')
  })

  it.each([1e20, -1, Number.MAX_VALUE])('上次查成的时间是数字但超出日期能表示的范围（%s）：按没有处理', (at) => {
    const view = {
      version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null,
      scopes: [{
        checkupDuty: 'dreams', dreamsCoverage: 'ok', dreamsCheckedAt: at, scope: GLOBAL, isCheckable: true, frequency: 'manual', isOwn: false,
        lastCheckupAt: null, nextCheckupAt: null, isDue: false, isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
      }],
    }
    expect(checkupViewSchema.parse(view).scopes[0]?.dreamsCheckedAt).toBeUndefined()
  })

  it('梦境状态是不认识的取值：按看不出来读出，职责照旧', () => {
    const view = {
      version: GUI_VIEW_VERSION, governanceEnabled: true, defaultFrequency: 'manual', allResult: null,
      scopes: [{
        checkupDuty: 'dreams', dreamsCoverage: 'from-the-future', scope: GLOBAL, isCheckable: true, frequency: 'manual', isOwn: false,
        lastCheckupAt: null, nextCheckupAt: null, isDue: false, isInProgress: false, failure: null, modelUnavailable: null, lastResult: null,
      }],
    }
    expect(checkupViewSchema.parse(view).scopes[0]).toMatchObject({ checkupDuty: 'dreams', dreamsCoverage: 'unknown' })
  })

  it('占用者：认识的取值读出；不认识的按没有处理，整份视图照常可读', async () => {
    const e = world()
    await e.store.create(record())
    const view = await collectCheckupView(e)
    const read = (claimedBy: string) => checkupViewSchema.parse({ ...view, scopes: view.scopes.map(s => ({ ...s, isInProgress: true, claimedBy })) }).scopes
    expect(read('restore').map(s => [s.isInProgress, s.claimedBy])).toEqual(view.scopes.map(() => [true, 'restore']))
    expect(read('later-holder').map(s => [s.isInProgress, s.claimedBy])).toEqual(view.scopes.map(() => [true, undefined]))
  })

  it('横向冲突卡上不认识的梦境说明按没有处理', () => {
    const item = {
      kind: 'conflict-horizontal', level: 'your-call', decisionId: 'd', firstSeenAt: 1, summary: 's', left: null, right: null, dreamsNote: 'from-the-future',
    }
    const view = { version: GUI_VIEW_VERSION, retentionMs: RETENTION_MS, dot: 'amber', items: [item], typeLabels: {} }
    const parsed = pendingViewSchema.parse(view)
    expect(parsed.items[0]?.kind === 'conflict-horizontal' ? parsed.items[0].dreamsNote : 'other').toBeUndefined()
  })

  it('健康视图和体检视图里有个范围缺职责字段：照常读出，那个范围的职责为空', async () => {
    const e = world()
    await e.store.create(record())
    const views = await collectGlobalViews(e)
    const { checkupDuty: _healthDuty, ...layer } = views.health.layers[0]!
    const health = healthViewSchema.parse({ ...views.health, layers: [layer] })
    expect(health.layers).toHaveLength(1)
    expect(health.layers[0]?.checkupDuty).toBeUndefined()
    const checkup = await collectCheckupView(e)
    const { checkupDuty: _checkupDuty, ...scope } = checkup.scopes[0]!
    const parsed = checkupViewSchema.parse({ ...checkup, scopes: [scope] })
    expect(parsed.scopes).toHaveLength(1)
    expect(parsed.scopes[0]?.checkupDuty).toBeUndefined()
  })
})

/** 两条记忆和它们之间的一条横向冲突，条目记下两条的范围。 */
async function seedConflict(e: World, a: Partial<MemoryRecord>, b: Partial<MemoryRecord>, workspaces?: string[]) {
  const left = record({ id: 'mem_a', content: '提交信息用英文', ...a })
  const right = record({ id: 'mem_b', content: '提交信息用中文', ...b })
  await e.store.create(left)
  await e.store.create(right)
  const fingerprint = conflictFingerprint([left, right])
  const { entry } = await e.decisions.upsert({ memoryIds: [left.id, right.id], ...(workspaces === undefined ? {} : { workspaces }), summary: '提交信息语言矛盾', fingerprint }, NOW - DAY)
  return { entry, left, right }
}

async function horizontal(e: World): Promise<Extract<PendingItem, { kind: 'conflict-horizontal' }>> {
  const items = (await collectGlobalViews(e)).pending.items
  const found = items.find(i => i.kind === 'conflict-horizontal')
  if (found?.kind !== 'conflict-horizontal') throw new Error('没有横向冲突卡')
  return found
}

describe('横向冲突卡上和记忆梦境有关的说明', () => {
  it('同在一个开了梦境的范围、梦境还没看过：梦境下一轮会处理', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await seedConflict(e, {}, {}, ['global', 'global'])
    expect((await horizontal(e)).dreamsNote).toBe('pending')
  })

  it.each([undefined, 'investigate-1'])('梦境按 %s 看过、依据和两条此刻的扫描指纹一致：核实过、交给你定', async version => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right], version) } })
    expect((await horizontal(e)).dreamsNote).toBe('reviewed')
  })

  it.each([undefined, 'investigate-1'])('梦境按 %s 看过之后成员改了：不再算核实过，回到梦境下一轮会处理', async version => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right], version) } })
    await e.store.updateIfLive({ id: 'mem_a' }, cur => ({ ...cur, content: '提交信息一律用英文写', updatedAt: NOW }))
    expect((await horizontal(e)).dreamsNote).toBe('pending')
  })

  it('梦境看过的一对在普通范围里照样写核实过', async () => {
    const e = world()
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right]) } })
    expect((await horizontal(e)).dreamsNote).toBe('reviewed')
  })

  it('漏记的变化：梦境核实过、依据没变才带说明，还没核实的不带', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    const missedNote = async () => {
      const item = (await collectGlobalViews(e)).pending.items.find(i => i.kind === 'missed-change')
      if (item?.kind !== 'missed-change') throw new Error('没有漏记的变化卡')
      return item.dreamsNote
    }
    await e.sidecar.pending.put(entry.id, { ...entry, kind: 'missed-change' })
    expect(await missedNote()).toBeUndefined()
    await e.sidecar.pending.put(entry.id, { ...entry, kind: 'missed-change', dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right]) } })
    expect(await missedNote()).toBe('reviewed')
    await e.store.updateIfLive({ id: 'mem_a' }, cur => ({ ...cur, content: '提交信息一律用英文写', updatedAt: NOW }))
    expect(await missedNote()).toBeUndefined()
  })

  /** 待处理视图里这条目的卡，按界面读到的样子取（过一遍契约）。 */
  async function pairCard(e: World, kind: 'conflict-horizontal' | 'missed-change') {
    const found = pendingViewSchema.parse((await collectGlobalViews(e)).pending).items.find(i => i.kind === kind)
    if (found?.kind !== 'conflict-horizontal' && found?.kind !== 'missed-change') throw new Error(`没有 ${kind} 卡`)
    return found
  }
  const PLAN = { kind: 'as-versions', current: 'mem_b' } as const

  it.each([
    ['调查判断两条都不动', 'investigate-1', 'not-same-dimension', 'unchanged'],
    ['旧步骤给出同样的结论', undefined, 'not-same-dimension', 'reviewed'],
    ['调查拿不准', 'investigate-1', 'change-unclear', 'reviewed'],
  ] as const)('%s：冲突卡和漏记的变化卡写同一种说明，只有这次没改时漏记的变化不带建议留作当前的那条', async (_label, version, outcome, note) => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    const dreamsReview = { runId: 'run_1', at: NOW, outcome, basis: pairBasis([left, right], version) }
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview })
    expect((await pairCard(e, 'conflict-horizontal')).dreamsNote).toBe(note)
    await e.sidecar.pending.put(entry.id, { ...entry, kind: 'missed-change', plan: PLAN, dreamsReview })
    const missed = await pairCard(e, 'missed-change')
    expect(missed.dreamsNote).toBe(note)
    expect('current' in missed ? missed.current : undefined).toBe(note === 'unchanged' ? undefined : 'mem_b')
  })

  it('这次没改的一对带上那次梦境运行的编号；运行记录过期清掉、或这个范围关了梦境之后不带，说明照旧', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    await e.decisions.addDreamsRun('pd_run1', { summary: '记忆梦境', workspace: 'global' }, NOW)
    const review = (outcome: 'not-same-dimension' | 'change-unclear') => ({ runId: 'pd_run1', at: NOW, outcome, basis: pairBasis([left, right], 'investigate-1') })
    const both = async (dreamsReview: ReturnType<typeof review>) => {
      await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview })
      const conflict = await pairCard(e, 'conflict-horizontal')
      await e.sidecar.pending.put(entry.id, { ...entry, kind: 'missed-change', plan: PLAN, dreamsReview })
      const missed = await pairCard(e, 'missed-change')
      return [conflict, missed].map(c => [c.dreamsNote, c.dreamsRunId])
    }
    expect(await both(review('not-same-dimension'))).toEqual([['unchanged', 'pd_run1'], ['unchanged', 'pd_run1']])
    expect(await both(review('change-unclear'))).toEqual([['reviewed', undefined], ['reviewed', undefined]])
    await e.dreams.setEnabled(GLOBAL, false)
    expect(await both(review('not-same-dimension'))).toEqual([['unchanged', undefined], ['unchanged', undefined]])
    await e.dreams.setEnabled(GLOBAL, true)
    await e.sidecar.pending.delete('pd_run1')
    expect(await both(review('not-same-dimension'))).toEqual([['unchanged', undefined], ['unchanged', undefined]])
  })

  it('调查判断两条都不动之后成员改了：不再写这次没改，漏记的变化照旧带建议留作当前的那条', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    const dreamsReview = { runId: 'run_1', at: NOW, outcome: 'not-same-dimension' as const, basis: pairBasis([left, right], 'investigate-1') }
    await e.store.updateIfLive({ id: 'mem_a' }, cur => ({ ...cur, content: '提交信息一律用英文写', updatedAt: NOW }))
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview })
    expect((await pairCard(e, 'conflict-horizontal')).dreamsNote).toBe('pending')
    await e.sidecar.pending.put(entry.id, { ...entry, kind: 'missed-change', plan: PLAN, dreamsReview })
    const missed = await pairCard(e, 'missed-change')
    expect(missed.dreamsNote).toBeUndefined()
    expect('current' in missed ? missed.current : undefined).toBe('mem_b')
  })

  it('一条全局一条项目的一对：梦境开着也不带说明', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await e.dreams.setEnabled(PROJECT, true)
    await seedConflict(e, {}, { scope: 'workspace', workspacePath: WS }, ['global', WS])
    expect((await horizontal(e)).dreamsNote).toBeUndefined()
  })

  it('两条记下的项目路径只差末尾分隔符：梦境核实时不算同一个范围，卡上也不写梦境下一轮会处理', async () => {
    const e = world()
    await e.dreams.setEnabled(PROJECT, true)
    await e.dreams.setEnabled({ kind: 'workspace', workspacePath: `${WS}/` }, true)
    await seedConflict(e, { scope: 'workspace', workspacePath: WS }, { scope: 'workspace', workspacePath: `${WS}/` }, [WS, `${WS}/`])
    const item = await horizontal(e)
    expect(item.isMemberUnlocated).toBeUndefined()
    expect(item.dreamsNote).toBeUndefined()
  })

  it('普通范围里梦境没看过的一对不带说明', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, false)
    await seedConflict(e, {}, {}, ['global', 'global'])
    expect((await horizontal(e)).dreamsNote).toBeUndefined()
  })

  it('没记两条范围的旧条目不带说明', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await seedConflict(e, {}, {})
    const item = await horizontal(e)
    expect(item.isMemberUnlocated).toBe(true)
    expect(item.dreamsNote).toBeUndefined()
  })

  it('有一条在条目记下的范围里没读到：两种说明都不带', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    // 条目记的是两条全局，B 实际只在项目里
    const { entry, left, right } = await seedConflict(e, {}, { scope: 'workspace', workspacePath: WS }, ['global', 'global'])
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right]) } })
    const item = await horizontal(e)
    expect(item.isMemberUnlocated).toBe(true)
    expect(item.dreamsNote).toBeUndefined()
  })

  it.each([
    ['删除', (e: World) => e.store.softDelete({ id: 'mem_b' }, { at: GLOBAL })],
    ['被取代', async (e: World) => { await e.store.put({ ...(await e.store.get('mem_b'))!, status: 'superseded' }) }],
  ] as const)('有一条已%s：不写梦境下一轮会处理', async (_label, retire) => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await seedConflict(e, {}, {}, ['global', 'global'])
    await retire(e)
    expect((await horizontal(e)).dreamsNote).toBeUndefined()
  })

  it('梦境设置读不到时，没看过的一对不带说明', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, true)
    await seedConflict(e, {}, {}, ['global', 'global'])
    await writeFile(join(root, '.state', 'dreams', `${createHash('sha1').update('global').digest('hex')}.json`), JSON.stringify({ id: 'global', enabled: '坏值' }))
    expect((await horizontal(e)).dreamsNote).toBeUndefined()
  })

  it('说明不改变这个范围的分数和扣分', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, false)
    const { entry, left, right } = await seedConflict(e, {}, {}, ['global', 'global'])
    const scoreOf = async () => {
      const views = await collectGlobalViews(e)
      const layer = views.health.layers.find(l => l.layer.kind === 'global')!
      const card = views.pending.items[0] as Extract<PendingItem, { kind: 'conflict-horizontal' }>
      return { note: card.dreamsNote, score: layer.score, deductions: layer.deductions }
    }
    const plain = await scoreOf()
    await e.dreams.setEnabled(GLOBAL, true)
    const pending = await scoreOf()
    await e.sidecar.pending.put(entry.id, { ...entry, dreamsReview: { runId: 'run_1', at: NOW, outcome: 'change-unclear', basis: pairBasis([left, right]) } })
    const reviewed = await scoreOf()
    expect([plain.note, pending.note, reviewed.note]).toEqual([undefined, 'pending', 'reviewed'])
    expect(plain.score).not.toBeNull()
    expect([pending.score, pending.deductions]).toEqual([plain.score, plain.deductions])
    expect([reviewed.score, reviewed.deductions]).toEqual([plain.score, plain.deductions])
  })

  it('说明不改变卡的分组、圆点和件数', async () => {
    const e = world()
    await e.dreams.setEnabled(GLOBAL, false)
    await seedConflict(e, {}, {}, ['global', 'global'])
    const before = (await collectGlobalViews(e)).pending
    await e.dreams.setEnabled(GLOBAL, true)
    const after = (await collectGlobalViews(e)).pending
    expect((after.items[0] as Extract<PendingItem, { kind: 'conflict-horizontal' }>).dreamsNote).toBe('pending')
    expect([after.dot, after.items.map(i => i.level)]).toEqual([before.dot, before.items.map(i => i.level)])
  })
})
