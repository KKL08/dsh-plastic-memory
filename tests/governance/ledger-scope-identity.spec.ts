import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, conflictFingerprint, sameMembers } from '../../src/governance/decisions.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { RESOLVED_FINDING_STEP, ledgerSteps, resolvedFindingStep } from '../../src/governance/op-steps.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeOfLedger, type Scope } from '../../src/scope.ts'
import { legacyIdsOf } from '../../src/tools/workspace-gate.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 两个项目各有一份同 id 的记忆：账本的挂账、去重、清账按（作用域，id）认成员，一个项目的动作不改另一个项目的条目。
// 测试切入点：待决账本的公开方法（内存表）。

const P = '/work/one'
const Q = '/work/two'

const copy = (id: string, ws: string, content: string, extra: Partial<MemoryRecord> = {}) =>
  record({ id, scope: 'workspace', workspacePath: ws, name: id, content, ...extra })
const readOf = (records: readonly MemoryRecord[]) => async (id: string) => records.find(r => r.id === id)

function ledger() {
  const table = new InMemoryKvTable<PendingDecision>()
  return { table, decisions: new PendingDecisionsStore(table) }
}

/** 一个项目里的一对冲突发现（带真实指纹），按挂账的输入形状给出。 */
function report(ws: string, records: readonly [MemoryRecord, MemoryRecord], summary = ws) {
  return {
    memoryIds: records.map(r => r.id), summary, workspaces: [ws, ws],
    fingerprint: conflictFingerprint(records), memberScanFingerprints: memberScanFingerprints(records),
  }
}

describe('P 再报同一对，Q 的删一方裁决原样保留', () => {
  it('Q 裁了 keep-left（带快照）之后 P 报出同 id 的一对：Q 的已结清条目不变，P 另建一条未决条目', async () => {
    const { decisions } = ledger()
    const qPair = [copy('mem_x', Q, 'Q x'), copy('mem_y', Q, 'Q y')] as const
    const q = await decisions.upsert(report(Q, qPair), 1, readOf(qPair))
    await decisions.settle(q.entry.id, 'keep-left', 2, { snapshotId: 'snap_q' })
    const settledBefore = await decisions.listSettled()

    const pPair = [copy('mem_x', P, 'P x'), copy('mem_y', P, 'P y')] as const
    const r = await decisions.upsert(report(P, pPair), 3, readOf(pPair))

    expect(r.created).toBe(true)
    expect(r.entry.workspaces).toEqual([P, P])
    expect(await decisions.listSettled()).toEqual(settledBefore)
    expect((await decisions.list()).map(e => [e.id, e.workspaces])).toEqual([[r.entry.id, [P, P]]])
  })
})

describe('P 再报，Q 的「确实不冲突」保留', () => {
  for (const [name, pContent] of [['两边内容不同', ['P x', 'P y']], ['两边内容完全相同', ['Q x', 'Q y']]] as const) {
    it(`${name}：Q 的 not-conflict 结论还在，P 另建一条`, async () => {
      const { decisions } = ledger()
      const qPair = [copy('mem_x', Q, 'Q x'), copy('mem_y', Q, 'Q y')] as const
      const q = await decisions.upsert(report(Q, qPair), 1, readOf(qPair))
      await decisions.settle(q.entry.id, 'not-conflict', 2)
      const settledBefore = await decisions.listSettled()

      const pPair = [copy('mem_x', P, pContent[0]), copy('mem_y', P, pContent[1])] as const
      const r = await decisions.upsert(report(P, pPair), 3, readOf(pPair))

      expect(r).toMatchObject({ created: true, entry: { workspaces: [P, P] } })
      expect(await decisions.listSettled()).toEqual(settledBefore)
    })
  }
})

describe('同一项目里的三种匹配语义照旧', () => {
  const pPair = [copy('mem_x', P, 'P x'), copy('mem_y', P, 'P y')] as const

  it('同一项目再报同一对（成员顺序相反也算）：合并进原条目，不另建', async () => {
    const { decisions } = ledger()
    const first = await decisions.upsert(report(P, pPair), 1, readOf(pPair))
    const again = await decisions.upsert({ ...report(P, pPair, '再报'), memoryIds: ['mem_y', 'mem_x'] }, 2, readOf(pPair))
    expect(again).toMatchObject({ created: false, entry: { id: first.entry.id, summary: '再报', memoryIds: ['mem_x', 'mem_y'], workspaces: [P, P] } })
    expect(await decisions.list()).toHaveLength(1)
  })

  it('同一项目改判换种类（冲突改成漏记的变化）：沿用原条目，不产生重复', async () => {
    const { decisions } = ledger()
    const first = await decisions.upsert(report(P, pPair), 1, readOf(pPair))
    const again = await decisions.upsert({ ...report(P, pPair), kind: 'missed-change' }, 2, readOf(pPair))
    expect(again).toMatchObject({ created: false, entry: { id: first.entry.id, kind: 'missed-change' } })
    expect(await decisions.list()).toHaveLength(1)
  })

  it('一种发现的 dismiss 不压住另一种发现；确实不冲突压住同一对的漏记的变化', async () => {
    const { decisions } = ledger()
    const first = await decisions.upsert(report(P, pPair), 1, readOf(pPair))
    await decisions.settle(first.entry.id, 'dismiss', 2)
    const other = await decisions.upsert({ ...report(P, pPair), kind: 'missed-change' }, 3, readOf(pPair))
    expect(other.created).toBe(true)
    await decisions.settle(other.entry.id, 'not-conflict', 4, { memberScanFingerprints: memberScanFingerprints(pPair) })
    const excluded = await decisions.upsert({ ...report(P, pPair), kind: 'exception' }, 5, readOf(pPair))
    expect(excluded).toMatchObject({ created: false, settled: true, entry: { id: other.entry.id } })
  })

  it('P 的 not-conflict 不压住 Q 同 id 那一对的新发现', async () => {
    const { decisions } = ledger()
    const p = await decisions.upsert(report(P, pPair), 1, readOf(pPair))
    await decisions.settle(p.entry.id, 'not-conflict', 2)
    const qPair = [copy('mem_x', Q, 'P x'), copy('mem_y', Q, 'P y')] as const
    const q = await decisions.upsert({ ...report(Q, qPair), kind: 'missed-change' }, 3, readOf(qPair))
    expect(q).toMatchObject({ created: true, entry: { workspaces: [Q, Q] } })
  })
})

describe('缺作用域的旧条目按唯一归属补齐', () => {
  /** 账本接上存储的「这个 id 在哪几个作用域里有副本」。 */
  function ledgerWith(copies: Record<string, readonly string[]> | (() => never)) {
    const table = new InMemoryKvTable<PendingDecision>()
    const completeCopiesOf = async (ids: readonly string[]) => (typeof copies === 'function' ? copies() : new Map(ids.map(id => [id, (copies[id] ?? []).map(scopeOfLedger)])))
    return { table, decisions: new PendingDecisionsStore(table, undefined, { completeCopiesOf }) }
  }
  const legacy = (extra: Partial<PendingDecision> = {}): PendingDecision => ({ id: 'pd_old', memoryIds: ['mem_x', 'mem_y'], summary: '旧条目', firstSeenAt: 1, fingerprint: 'fp-old', ...extra })
  const pPair = [copy('mem_x', P, 'P x'), copy('mem_y', P, 'P y')] as const

  it('P 唯一持有这两个 id：P 再报时补上 workspaces[P,P]，合并进这条旧条目', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
    await table.put('pd_old', legacy())
    const r = await decisions.upsert(report(P, pPair), 2, readOf(pPair))
    expect(r).toMatchObject({ created: false, entry: { id: 'pd_old', workspaces: [P, P] } })
    expect(await decisions.list()).toHaveLength(1)
  })

  it('结清条目走直接返回那一支（两边都留、指纹没变）：同样补上 workspaces', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
    const { fingerprint } = report(P, pPair)
    await table.put('pd_old', legacy({ fingerprint, settled: { verdict: 'keep-both', at: 1 } }))
    const r = await decisions.upsert(report(P, pPair), 2, readOf(pPair))
    expect(r).toMatchObject({ settled: true, entry: { id: 'pd_old' } })
    expect((await table.get('pd_old'))!.workspaces).toEqual([P, P])
  })

  it('别的配对种类、成员反着记的已结清排除裁决（漏记的变化、确实不冲突）：同样补上 workspaces，这次冲突按它排除，不另挂', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
    const { fingerprint } = report(P, pPair)
    await table.put('pd_old', legacy({ kind: 'missed-change', memoryIds: ['mem_y', 'mem_x'], fingerprint, settled: { verdict: 'not-conflict', at: 1 } }))
    const r = await decisions.upsert(report(P, pPair), 2, readOf(pPair))
    expect(r).toMatchObject({ settled: true, entry: { id: 'pd_old' } })
    expect((await table.get('pd_old'))!.workspaces).toEqual([P, P])
    expect(await decisions.list()).toEqual([])
  })

  it('Q 也有同 id：说不准，旧条目不补、不动，P 另建一条', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P, Q], mem_y: [P] })
    await table.put('pd_old', legacy())
    const r = await decisions.upsert(report(P, pPair), 2, readOf(pPair))
    expect(r.created).toBe(true)
    expect(await table.get('pd_old')).toEqual(legacy())
  })

  it('唯一归属和输入的副本对不上（Q 再报、id 只在 P）：不补，另建一条', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
    await table.put('pd_old', legacy())
    const qPair = [copy('mem_x', Q, 'Q x'), copy('mem_y', Q, 'Q y')] as const
    expect((await decisions.upsert(report(Q, qPair), 2, readOf(qPair))).created).toBe(true)
    expect(await table.get('pd_old')).toEqual(legacy())
  })

  it('查副本出错：按说不准，不补，另建一条', async () => {
    const { table, decisions } = ledgerWith(() => { throw new Error('读不出') })
    await table.put('pd_old', legacy())
    expect((await decisions.upsert(report(P, pPair), 2, readOf(pPair))).created).toBe(true)
    expect(await table.get('pd_old')).toEqual(legacy())
  })

  describe('只有可能和本轮输入对上的旧条目才算补齐的候选', () => {
    const premise = (ids: [string, string]) => ({ kind: 'premise-changed' as const, memoryIds: ids, summary: ids.join('→'), workspaces: [P, P], fingerprint: ids.join('') })
    const cases: Array<[string, PendingDecision, Parameters<PendingDecisionsStore['upsert']>[0]]> = [
      ['方向相反的依据已变（旧条目记的是 前提→决定）', legacy({ kind: 'premise-changed', memoryIds: ['mem_y', 'mem_x'] }), premise(['mem_x', 'mem_y'])],
      ['别的种类已忽略的结清（dismiss 不压别的种类）', legacy({ kind: 'missed-change', settled: { verdict: 'dismiss', at: 1 } }), report(P, pPair)],
      ['别的种类、不在配对排除里的种类（依据已变）', legacy({ kind: 'premise-changed' }), report(P, pPair)],
    ]
    for (const [name, old, input] of cases) {
      it(`${name}正被别处认领：不挡本轮挂账，另建一条，旧条目不动`, async () => {
        const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
        await table.put('pd_old', old)
        const release = (await decisions.hold('pd_old'))!
        const r = await decisions.upsert(input, 2, readOf(pPair))
        await release()
        expect(r).toMatchObject({ created: true, entry: { workspaces: [P, P], memoryIds: input.memoryIds } })
        expect(await table.get('pd_old')).toEqual(old)
      })
    }

    it('同身份的旧条目正被别处认领：照旧整次跳过，下次再挂', async () => {
      const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
      await table.put('pd_old', legacy())
      const release = (await decisions.hold('pd_old'))!
      const r = await decisions.upsert(report(P, pPair), 2, readOf(pPair))
      await release()
      expect(r.isSkipped).toBe(true)
      expect(await table.get('pd_old')).toEqual(legacy())
      expect(await decisions.list()).toEqual([legacy()])
    })
  })

  it('damaged 条目（workspaces 带读不到时记下的标签）：不补，不被匹配', async () => {
    const { table, decisions } = ledgerWith({ mem_x: [P], mem_y: [P] })
    const damaged = legacy({ workspaces: ['(未知)', P] })
    await table.put('pd_old', damaged)
    expect((await decisions.upsert(report(P, pPair), 2, readOf(pPair))).created).toBe(true)
    expect(await table.get('pd_old')).toEqual(damaged)
  })
})

describe('梦境并版本之后的清账只清那一份旧的', () => {
  const quiet = { info() {}, warn() {}, error() {} }
  /** P 里梦境刚处理掉的一对（mem_a、mem_x，旧的一方 mem_x），P 里另一条涉及 mem_x，Q 里同 id 的 mem_x 也挂着一条。 */
  async function world() {
    const { table, decisions } = ledger()
    const pa = copy('mem_a', P, 'P a'), px = copy('mem_x', P, 'P x'), pb = copy('mem_b', P, 'P b')
    const qx = copy('mem_x', Q, 'Q x'), qy = copy('mem_y', Q, 'Q y')
    const handled = (await decisions.upsert(report(P, [pa, px]), 1, readOf([pa, px]))).entry
    const pOther = (await decisions.upsert(report(P, [px, pb]), 2, readOf([px, pb]))).entry
    const qOpen = (await decisions.upsert(report(Q, [qx, qy]), 3, readOf([qx, qy]))).entry
    const handler = ledgerSteps(decisions, quiet)[RESOLVED_FINDING_STEP]!
    const run = (step: object) => handler({ kind: RESOLVED_FINDING_STEP, ...step }, { op: 'op_x', record: undefined, isIntact: true })
    return { table, decisions, handled, pOther, qOpen, run }
  }
  const openIds = async (decisions: PendingDecisionsStore) => (await decisions.list()).map(e => e.id).sort()

  it('日志行带旧的一方的作用域：处理掉的那条和 P 里涉及这份旧副本的未决条目清掉，Q 的未决条目还在', async () => {
    const { decisions, handled, qOpen, run } = await world()
    const step = resolvedFindingStep({ entryId: handled.id, olderId: 'mem_x', olderScope: P })
    expect(step).toEqual({ kind: RESOLVED_FINDING_STEP, entryId: handled.id, olderId: 'mem_x', olderScope: P })
    await run(step)
    expect(await openIds(decisions)).toEqual([qOpen.id])
  })

  for (const [name, extra] of [['没有 olderScope 的旧日志行', {}], ['olderScope 坏了（读不到时记下的标签）', { olderScope: '(未知)' }], ['olderScope 不是字符串', { olderScope: 7 }]] as const) {
    it(`${name}：只删 entryId，Q 和 P 的其余条目都在`, async () => {
      const { decisions, handled, pOther, qOpen, run } = await world()
      await run({ entryId: handled.id, olderId: 'mem_x', ...extra })
      expect(await openIds(decisions)).toEqual([pOther.id, qOpen.id].sort())
    })
  }
})

describe('P 的提升候选不动 Q 的「留在本项目」', () => {
  it('同 id 在 Q 留在本项目过，P 同步提升候选：Q 的结论还在，P 另有一条未决候选', async () => {
    const { decisions } = ledger()
    const qx = copy('mem_x', Q, 'Q x', { globalCandidate: true })
    const q = await decisions.upsert({ kind: 'promote-candidate', memoryIds: ['mem_x'], summary: 'Q', workspaces: [Q], fingerprint: 'fp-q' }, 1, readOf([qx]))
    await decisions.settle(q.entry.id, 'keep-local', 2, { fingerprint: 'fp-q' })
    const settledBefore = await decisions.listSettled()

    const px = copy('mem_x', P, 'P x', { globalCandidate: true })
    await decisions.syncPromoteCandidates(P, [{ id: 'mem_x', summary: 'P', fingerprint: 'fp-p' }], new Set(['mem_x']), 3, { read: readOf([px]), locate: async () => { throw new Error('这个项目没有已结清的条目，不该走到这里') } })

    expect(await decisions.listSettled()).toEqual(settledBefore)
    expect((await decisions.list()).map(e => [e.kind, e.workspaces])).toEqual([['promote-candidate', [P]]])
  })
})

describe('按 id 清缺作用域的旧条目，要有副本读全的证据', () => {
  const deletedInP = [{ scopeKey: P, memoryId: 'mem_x' }]
  /** 读全时每个 id 都回 scopes；undefined 表示读不全。 */
  const storeOf = (answer: () => Promise<Scope[] | undefined>) => ({
    completeCopiesOf: async (ids: readonly string[]) => {
      const scopes = await answer()
      return scopes && new Map(ids.map(id => [id, scopes]))
    },
  })

  it('副本读全了、只在被删的 P 里：这个 id 可以按 id 清', async () => {
    expect(await legacyIdsOf(storeOf(async () => [scopeOfLedger(P)]), deletedInP)).toEqual(['mem_x'])
  })

  for (const [name, completeCopiesOf] of [
    ['副本读不全', async () => undefined],
    ['查副本出错', async () => { throw new Error('读不出') }],
    ['别的项目也有这个 id', async () => [scopeOfLedger(P), scopeOfLedger(Q)]],
  ] as const) {
    it(`${name}：不按 id 清`, async () => {
      expect(await legacyIdsOf(storeOf(completeCopiesOf), deletedInP)).toEqual([])
    })
  }
})

describe('缺作用域的条目和输入没有按 id 的匹配', () => {
  it('两边都没有 workspaces：不算同一组副本', () => {
    expect(sameMembers({ memoryIds: ['mem_x', 'mem_y'] }, { memoryIds: ['mem_y', 'mem_x'] })).toBe(false)
    expect(sameMembers({ memoryIds: ['mem_x', 'mem_y'] }, { memoryIds: ['mem_x', 'mem_y'] })).toBe(false)
  })

  it('不带作用域挂两次同一对：各建一条，不合并、不作废已有的', async () => {
    const { decisions } = ledger()
    const first = await decisions.upsert({ memoryIds: ['mem_x', 'mem_y'], summary: '第一次', fingerprint: 'fp-1' }, 1)
    await decisions.settle(first.entry.id, 'not-conflict', 2)
    const settledBefore = await decisions.listSettled()
    const again = await decisions.upsert({ memoryIds: ['mem_y', 'mem_x'], summary: '第二次', fingerprint: 'fp-2' }, 3)
    expect(again.created).toBe(true)
    expect(await decisions.listSettled()).toEqual(settledBefore)
  })
})
