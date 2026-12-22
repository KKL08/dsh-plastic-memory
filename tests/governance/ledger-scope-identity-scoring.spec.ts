import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { findingCopies, isConflictOpen } from '../../src/governance/decisions.ts'
import { copyKey } from '../../src/governance/changeset.ts'
import type { Finding, PendingDecision } from '../../src/governance/schema.ts'
import { crossScopeConflicts, scoreScope } from '../../src/governance/scope-health.ts'
import { resolveHealthThresholds } from '../../src/governance/health-presets.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeAt, scopeCacheKey, type Scope } from '../../src/scope.ts'
import { WORKSPACE_MARKER, workspaceDirName } from '../../src/storage/paths.ts'
import { executeHealth, type HealthToolDeps, type SingleHealthResult } from '../../src/tools/health.ts'
import type { SingleScanResult } from '../../src/tools/scan.ts'
import { prereadScopes } from '../../src/tools/scope-preread.ts'
import { checkupEnv, bigRecord, stubModel, CHECKUP_NOW, DAY_MS, type CheckupEnv } from '../helpers/checkup-env.ts'
import { fakeExec } from '../helpers/exec.ts'
import { instructionsOf } from '../helpers/instructions.ts'
import { record } from '../helpers/record.ts'

// 两个项目各有一份同 id 的记忆：缓存的冲突发现是否还开着、健康分和待决数、跨作用域冲突聚合，都按「作用域 + id」认成员，
// 一个项目的账本条目不让另一个项目的发现算开着、不计进另一个项目的数。

const P = '/work/one'
const Q = '/work/two'
const AT_P: Scope = { kind: 'workspace', workspacePath: P }
const AT_Q: Scope = { kind: 'workspace', workspacePath: Q }
const GLOBAL: Scope = { kind: 'global' }

const inWs = (id: string, ws: string, extra: Partial<MemoryRecord> = {}) => record({ id, scope: 'workspace', workspacePath: ws, name: `${ws} ${id}`, content: `${ws} ${id}`, ...extra })
const byIdOf = (...records: MemoryRecord[]) => new Map(records.map(r => [r.id, r]))
/** 只有折叠 byId 的预读（成员所在的作用域都算这次没读）：跨作用域冲突聚合按 id 认成员。 */
const prereadOf = (byId: ReadonlyMap<string, MemoryRecord>, pending: readonly PendingDecision[]) =>
  ({ byId, filePaths: new Map<string, string>(), copiesIn: () => ({ isRead: false, own: new Map(), visible: new Map() }), pending, quarantined: new Map() })
const conflict = (memoryIds: string[], extra: Partial<Finding> = {}): Finding =>
  ({ type: 'conflict', layer: 'semantic', severity: 'warning', memoryIds, summary: '说法对不上', suggestedAction: '裁决', ...extra })
const entry = (memoryIds: string[], workspaces: string[] | undefined, extra: Partial<PendingDecision> = {}): PendingDecision =>
  ({ id: `pd_${memoryIds.join('_')}_${workspaces?.join('_') ?? 'legacy'}`, memoryIds, summary: '说法对不上', firstSeenAt: 1, ...(workspaces !== undefined ? { workspaces } : {}), ...extra })

describe('发现的成员副本', () => {
  it('项目范围看得见本项目和全局的副本：给出各成员的账本标签', () => {
    const byId = byIdOf(inWs('mem_x', P), record({ id: 'mem_g' }))
    expect(findingCopies(conflict(['mem_g', 'mem_x']), AT_P, byId)).toEqual(['global', P])
  })

  it('成员在预读里是别的项目的副本、读不到，或全局范围遇到项目副本：身份不明', () => {
    expect(findingCopies(conflict(['mem_x', 'mem_y']), AT_P, byIdOf(inWs('mem_x', Q), inWs('mem_y', P)))).toBeUndefined()
    expect(findingCopies(conflict(['mem_x', 'mem_y']), AT_P, byIdOf(inWs('mem_y', P)))).toBeUndefined()
    expect(findingCopies(conflict(['mem_g', 'mem_x']), GLOBAL, byIdOf(record({ id: 'mem_g' }), inWs('mem_x', P)))).toBeUndefined()
  })
})

describe('缓存的冲突发现是否还开着：按账本条目记下的副本认', () => {
  const pPair = byIdOf(inWs('mem_x', P), inWs('mem_y', P))

  it('只有别的项目同 id 那一对的未决条目：本项目的发现不算开着；本项目自己的条目让它开着', () => {
    const f = conflict(['mem_x', 'mem_y'])
    expect(isConflictOpen([entry(['mem_x', 'mem_y'], [Q, Q])], AT_P, pPair)(f)).toBe(false)
    expect(isConflictOpen([entry(['mem_y', 'mem_x'], [P, P])], AT_P, pPair)(f)).toBe(true)
  })

  it('全库预读里一个成员留下的是别的项目的副本：这条发现在本项目身份不明，不算开着', () => {
    const f = conflict(['mem_x', 'mem_y'])
    expect(isConflictOpen([entry(['mem_x', 'mem_y'], [P, P])], AT_P, byIdOf(inWs('mem_x', Q), inWs('mem_y', P)))(f)).toBe(false)
  })

  it('缺作用域的旧条目、作用域坏了的条目：不让任何发现算开着', () => {
    const f = conflict(['mem_x', 'mem_y'])
    expect(isConflictOpen([entry(['mem_x', 'mem_y'], undefined)], AT_P, pPair)(f)).toBe(false)
    expect(isConflictOpen([entry(['mem_x', 'mem_y'], ['(未知)', P])], AT_P, pPair)(f)).toBe(false)
    expect(isConflictOpen([entry(['mem_x', 'mem_y'], [P])], AT_P, pPair)(f)).toBe(false)
  })

  it('「重要、等你定」带梦境留的来历：同一份副本的那种发现仍算开着；别的项目同 id 的这种条目不让它开着', () => {
    const hold = (ws: string) => entry(['mem_x', 'mem_y'], [ws, ws], { kind: 'important-pending', dreamsHold: { fromKind: 'conflict' } as PendingDecision['dreamsHold'] })
    const f = conflict(['mem_x', 'mem_y'])
    expect(isConflictOpen([hold(P)], AT_P, pPair)(f)).toBe(true)
    expect(isConflictOpen([hold(Q)], AT_P, pPair)(f)).toBe(false)
  })

  it('垂直冲突与横向冲突各认各的；不是配对种类的发现一律算开着', () => {
    const vertical = conflict(['mem_x'], { baselineRef: 'AGENTS.md 第 3 条' })
    const one = byIdOf(inWs('mem_x', P))
    expect(isConflictOpen([entry(['mem_x'], [P], { baselineRef: '别的措辞' })], AT_P, one)(vertical)).toBe(true)
    expect(isConflictOpen([entry(['mem_x'], [P])], AT_P, one)(vertical)).toBe(false)
    expect(isConflictOpen([], AT_P, one)({ ...conflict(['mem_x']), type: 'unclear' })).toBe(true)
  })
})

// —— 工具层：记忆是临时目录里真的文件，账本、视图在内存里 ——

const envs: CheckupEnv[] = []
afterEach(async () => { for (const e of envs.splice(0)) await e.close() })
async function env(opts: Parameters<typeof checkupEnv>[0] = {}): Promise<CheckupEnv> {
  const e = await checkupEnv(opts)
  envs.push(e)
  return e
}

/** memory_health 的依赖：会话在 ws（缺省没有当前项目）。 */
function healthDeps(e: CheckupEnv, ws?: string): HealthToolDeps {
  return {
    store: e.store, registry: e.deps.registry, decisions: e.decisions, cache: e.views, checkups: e.checkups,
    thresholds: resolveHealthThresholds('normal'), host: { contextOf: async () => ({ workspacePath: ws }) }, now: () => e.clock.now,
  }
}
async function healthIn(e: CheckupEnv, ws?: string): Promise<SingleHealthResult> {
  const r = await executeHealth({}, healthDeps(e, ws), fakeExec())
  if (r.kind !== 'single') throw new Error(`expected single, got ${r.kind}`)
  return r
}
async function healthAll(e: CheckupEnv) {
  const r = await executeHealth({ scope: 'all' }, healthDeps(e), fakeExec())
  if (r.kind !== 'checkup') throw new Error(`expected checkup, got ${r.kind}`)
  return r
}

/** 给一个范围写上一次体检的视图：发现原样放进去（沿用发现、健康分都读它）。 */
async function viewWith(e: CheckupEnv, scope: Scope, findings: Finding[]): Promise<void> {
  const id = scopeCacheKey(scope)
  await e.views.put(id, { id, scannedAt: e.clock.now, scope: scope.kind === 'global' ? 'global' : scope.workspacePath, findings })
}
const hang = async (e: CheckupEnv, memoryIds: string[], workspaces: string[] | undefined, at = e.clock.now) =>
  (await e.decisions.upsert({ memoryIds, summary: `${workspaces?.join('+') ?? '旧'} 的冲突`, fingerprint: `fp-${workspaces?.join('+') ?? 'old'}`, ...(workspaces !== undefined ? { workspaces } : {}) }, at)).entry

describe('P 自己的那一对裁决过、Q 同 id 那一对还没裁', () => {
  it('P 的健康分不把 P 的冲突算开着；Q 的照算', async () => {
    const e = await env()
    for (const ws of [P, Q]) for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, ws))
    for (const scope of [AT_P, AT_Q]) await viewWith(e, scope, [conflict(['mem_x', 'mem_y'])])
    const p = await hang(e, ['mem_x', 'mem_y'], [P, P])
    expect(await e.decisions.settle(p.id, 'keep-both', e.clock.now)).toBe(true)
    await hang(e, ['mem_x', 'mem_y'], [Q, Q])
    expect((await healthIn(e, P)).breakdown.semanticLayer.conflict).toBe(0)
    expect((await healthIn(e, Q)).breakdown.semanticLayer.conflict).toBe(1)
  })

  it('P 体检返回的沿用发现里没有这一对；没裁过的那一对照常列出', async () => {
    let rules = '规则一'
    const e = await env({ instructions: instructionsOf({ [P]: () => rules }) })
    const rows: Array<[string, number, boolean]> = [['mem_b1', 1, true], ['mem_s1a', 2, false], ['mem_s1b', 3, false], ['mem_b2', 4, true], ['mem_x', 5, false], ['mem_y', 6, false], ['mem_b3', 7, true]]
    for (const [id, createdAt, isBig] of rows) await e.store.create(isBig ? bigRecord({ id, createdAt, scope: 'workspace', workspacePath: P }) : inWs(id, P, { createdAt }))
    for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, Q))
    const m = stubModel({ findings: [{ type: 'conflict', ids: ['mem_s1a', 'mem_s1b'] }, { type: 'conflict', ids: ['mem_x', 'mem_y'] }] })
    const target = { kind: 'scope' as const, scope: AT_P }
    await e.scan({ llm: m, target, currentWorkspace: P })
    const own = (await e.decisions.list()).find(d => d.memoryIds.includes('mem_x'))!
    expect(own.workspaces).toEqual([P, P])
    expect(await e.decisions.settle(own.id, 'keep-both', e.clock.now)).toBe(true)
    await hang(e, ['mem_x', 'mem_y'], [Q, Q])
    // 指令文件改了、上限只够一批：x、y 所在的批没查到，它的冲突是沿用的
    rules = '规则二'
    e.tokenCap.value = 1
    e.clock.now += 1000
    const r = await e.scan({ llm: m, target, currentWorkspace: P }) as SingleScanResult
    expect(r.kind).toBe('single')
    expect(r.findings.filter(f => f.type === 'conflict').map(f => f.memoryIds.join('+'))).toEqual(['mem_s1a+mem_s1b'])
  })
})

describe('全库预读每个 id 只留一份', () => {
  it('折叠留下的 mem_x 是 Q 的：P 这条冲突在全库计分里按 P 自己那份照计，和 P 单独体检一样', async () => {
    const e = await env()
    await e.store.create(inWs('mem_x', P))
    await e.store.create(inWs('mem_y', P))
    await e.store.create(inWs('mem_x', Q, { updatedAt: 5 }))
    await viewWith(e, AT_P, [conflict(['mem_x', 'mem_y'])])
    await hang(e, ['mem_x', 'mem_y'], [P, P])
    const all = await prereadScopes(e.deps, [GLOBAL, AT_P, AT_Q], undefined, { isReadErrorTolerated: true })
    expect(all.byId.get('mem_x')!.workspacePath).toBe(Q)
    expect(scoreScope(e.deps, all, AT_P, e.clock.now).semanticFindings.map(f => f.memoryIds)).toEqual([['mem_x', 'mem_y']])
    expect((await healthAll(e)).rows.find(r => r.workspacePath === P)!.issueSummary).toContain('conflict 1')
    expect((await healthIn(e, P)).breakdown.semanticLayer.conflict).toBe(1)
  })
})

describe('缺作用域的旧条目', () => {
  it('照旧出现在待处理里，不让缓存的冲突算开着；P 再报补上作用域之后恢复配对', async () => {
    const e = await env()
    for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, P))
    await viewWith(e, AT_P, [conflict(['mem_x', 'mem_y'])])
    const legacy = await hang(e, ['mem_x', 'mem_y'], undefined)
    const before = await healthIn(e, P)
    expect(before.pendingDecisions.items.map(i => i.id)).toEqual([legacy.id])
    expect(before.breakdown.semanticLayer.conflict).toBe(0)
    await e.decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: '再报', fingerprint: 'fp-old', workspaces: [P, P] }, e.clock.now)
    expect((await e.decisions.get(legacy.id))!.workspaces).toEqual([P, P])
    const after = await healthIn(e, P)
    expect(after.pendingDecisions.items.map(i => i.id)).toEqual([legacy.id])
    expect(after.breakdown.semanticLayer.conflict).toBe(1)
  })
})

describe('memory_health 单个范围的待决数按条目记下的作用域认', () => {
  it('Q 的未决冲突（成员是 Q 的 mem_x、mem_y）不计进 P 的待决数和超期数；P 自己的照计', async () => {
    const e = await env()
    for (const ws of [P, Q]) for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, ws))
    const old = CHECKUP_NOW - 30 * DAY_MS
    const q = await hang(e, ['mem_x', 'mem_y'], [Q, Q], old)
    const p = await hang(e, ['mem_x', 'mem_y'], [P, P], old)
    const inP = (await healthIn(e, P)).pendingDecisions
    expect(inP).toMatchObject({ total: 1, overdue: 1 })
    expect(inP.items.map(i => i.id)).toEqual([p.id])
    expect((await healthIn(e, Q)).pendingDecisions.items.map(i => i.id)).toEqual([q.id])
  })
})

describe('P 的成员读不到时，P 的条目仍计进 P 的待决数和超期数', () => {
  const pDir = (e: CheckupEnv) => join(e.memoryRoot, workspaceDirName(P))
  const fileOf = async (e: CheckupEnv, id: string) => (await e.store.locate(id, scopeAt(P)))!.filePath
  const CASES: Array<[string, (e: CheckupEnv) => Promise<(() => Promise<void>) | void>]> = [
    ['mem_x 的文件不在了', async e => { await rm(await fileOf(e, 'mem_x')) }],
    ['mem_x 只在最近删除里', async e => { expect(await e.store.softDelete({ id: 'mem_x', workspacePath: P }, { at: AT_P, now: e.clock.now })).toBe(true) }],
    ['mem_x 的文件头坏了', async e => { await writeFile(await fileOf(e, 'mem_x'), '---\nname: [\n---\n正文\n') }],
    ['P 的记忆目录没有读权限', async (e) => {
      await chmod(pDir(e), 0o000)
      return () => chmod(pDir(e), 0o755)
    }],
    ['P 的记忆目录缺标记文件', async e => { await rm(join(pDir(e), WORKSPACE_MARKER)) }],
  ]
  for (const [name, breakIt] of CASES) {
    it(`${name}：待决数和超期数仍是 1、1`, async () => {
      const e = await env()
      for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, P))
      const p = await hang(e, ['mem_x', 'mem_y'], [P, P], CHECKUP_NOW - 30 * DAY_MS)
      const restore = await breakIt(e)
      try {
        const inP = (await healthIn(e, P)).pendingDecisions
        expect(inP).toMatchObject({ total: 1, overdue: 1 })
        expect(inP.items.map(i => i.id)).toEqual([p.id])
      } finally {
        await restore?.()
      }
    })
  }
})

describe('跨作用域冲突聚合按条目记下的两方认', () => {
  it('全局 mem_g 和 P、Q 各自的 mem_x（同 id）各挂一条冲突：聚合列出 P、Q 两个项目', async () => {
    const e = await env()
    await e.store.create(record({ id: 'mem_g' }))
    for (const ws of [P, Q]) await e.store.create(inWs('mem_x', ws))
    const p = await hang(e, ['mem_g', 'mem_x'], ['global', P])
    const q = await hang(e, ['mem_g', 'mem_x'], ['global', Q])
    expect((await healthAll(e)).crossLayerConflicts).toEqual([{ globalId: 'mem_g', workspaces: [P, Q], decisionIds: [p.id, q.id] }])
  })

  it('成员所在的项目这次都没读、按 id 认：预读里读不到 mem_x 时它不算一方，两条都不进聚合', () => {
    const memoryIds = ['mem_g', 'mem_x']
    const pending = [entry(memoryIds, ['global', P]), entry(memoryIds, ['global', Q])]
    expect(crossScopeConflicts(prereadOf(byIdOf(record({ id: 'mem_g' })), pending))).toEqual([])
    expect(crossScopeConflicts(prereadOf(byIdOf(record({ id: 'mem_g' }), inWs('mem_x', P)), pending))).toEqual([{ globalId: 'mem_g', workspaces: [P, Q], decisionIds: pending.map(d => d.id) }])
  })
})

describe('「几个项目另有规定」卡不进跨作用域冲突聚合', () => {
  it('卡上列了两个项目、同一条全局记忆在其中一个项目另有一对冲突：聚合为空，卡不算一个项目', () => {
    const card: PendingDecision = {
      id: 'pd_gd', kind: 'global-default', memoryIds: ['mem_g'], summary: '另有规定', firstSeenAt: 1, workspaces: ['global'], fingerprint: 'card-fp',
      memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: 'mem_g' })]: 'fp' }, defaultProjects: [P, Q].map(workspace => ({ workspace, counterparts: [{ kind: 'memory' as const, quote: '' }], moreCount: 0 })),
    }
    const pending = [card, entry(['mem_g', 'mem_x'], ['global', P])]
    expect(crossScopeConflicts(prereadOf(byIdOf(record({ id: 'mem_g' }), inWs('mem_x', P)), pending))).toEqual([])
  })
})

describe('没有同 id 副本、条目都带作用域时照旧', () => {
  it('健康分、待决数、超期数、跨作用域聚合和以前一样计', async () => {
    const e = await env()
    const R = '/work/three'
    await e.store.create(record({ id: 'mem_g' }))
    for (const id of ['mem_x', 'mem_y']) await e.store.create(inWs(id, P))
    await e.store.create(inWs('mem_r', R))
    await viewWith(e, AT_P, [conflict(['mem_x', 'mem_y']), conflict(['mem_g', 'mem_x'])])
    const old = CHECKUP_NOW - 30 * DAY_MS
    const pair = await hang(e, ['mem_x', 'mem_y'], [P, P], old)
    const cross = await hang(e, ['mem_g', 'mem_x'], ['global', P], old)
    const other = await hang(e, ['mem_g', 'mem_r'], ['global', R])
    const inP = await healthIn(e, P)
    expect(inP.breakdown.semanticLayer.conflict).toBe(2)
    expect(inP.pendingDecisions).toMatchObject({ total: 2, overdue: 2 })
    expect(inP.pendingDecisions.items.map(i => i.id).sort()).toEqual([pair.id, cross.id].sort())
    expect((await healthAll(e)).crossLayerConflicts).toEqual([{ globalId: 'mem_g', workspaces: [P, R], decisionIds: [cross.id, other.id] }])
  })
})
