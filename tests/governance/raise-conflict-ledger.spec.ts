import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'
import { openRelease020Decisions } from '../helpers/release-020.ts'
import { PendingDecisionsStore, isRuledOutBy, isUserRaised, missReasonOf, reopenedOf } from '../../src/governance/decisions.ts'
import { pendingDecisionSchema, type PendingDecision } from '../../src/governance/schema.ts'
import { isHoldCurrent } from '../../src/governance/dreams-proposal.ts'
import { versionPlan } from '../../src/governance/changeset-plans.ts'
import { contradictionText } from '../../src/gui/model-suggestion.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 用户点名的条目（via 'user'）在账本里的样子：原因字段的读法、体检再报时怎么合并、几个判定函数。

const makeStore = (table = new InMemoryKvTable<PendingDecision>()) => ({ table, s: new PendingDecisionsStore(table) })
const PAIR = { memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'] }

describe('missReason 字段的读法', () => {
  const base: PendingDecision = { id: 'pd_1', ...PAIR, summary: '矛盾', firstSeenAt: 1, via: 'user' }

  it('三种原因原样读回', () => {
    for (const missReason of [{ kind: 'ruled-out' }, { kind: 'expired', memoryId: 'mem_a' }, { kind: 'not-flagged' }] as const) {
      expect(pendingDecisionSchema.parse({ ...base, missReason }).missReason).toEqual(missReason)
    }
  })

  it('取值认不出时这个字段按没有，整条照常读出；写回时这个字段不在了', () => {
    for (const bad of [{ kind: 'guess' }, { kind: 'expired' }, 'ruled-out', 3]) {
      const parsed = pendingDecisionSchema.parse({ ...base, missReason: bad })
      expect(parsed.missReason).toBeUndefined()
      expect(JSON.parse(JSON.stringify(parsed))).not.toHaveProperty('missReason')
      expect(parsed.summary).toBe('矛盾')
    }
  })

  it('未知 via 与损坏的 missReason 两两组合：标记只看 via', () => {
    const cases = [
      { via: 'user', missReason: { kind: 'guess' }, isRaised: true },
      { via: 'someone', missReason: { kind: 'not-flagged' }, isRaised: false },
      { via: 'someone', missReason: { kind: 'guess' }, isRaised: false },
      { via: 'user', missReason: { kind: 'not-flagged' }, isRaised: true },
    ]
    for (const c of cases) {
      const parsed = pendingDecisionSchema.parse({ ...base, via: c.via, missReason: c.missReason })
      expect(isUserRaised(parsed)).toBe(c.isRaised)
    }
  })
})

describe('体检再报带标记的条目', () => {
  async function raised(summary: string) {
    const { s, table } = makeStore()
    const entry: PendingDecision = {
      id: 'pd_user', ...PAIR, summary, firstSeenAt: 1, fingerprint: 'fp', via: 'user', missReason: { kind: 'not-flagged' },
    }
    await table.put(entry.id, entry)
    return { s, table, entry }
  }

  it('同一对再报：合进它，标记、原因、非空的用户摘要保留', async () => {
    const { s } = await raised('我觉得这两条打架')
    const r = await s.upsert({ ...PAIR, summary: '体检的说法', fingerprint: 'fp' }, 5)
    expect(r.entry.id).toBe('pd_user')
    expect(r.entry.via).toBe('user')
    expect(r.entry.missReason).toEqual({ kind: 'not-flagged' })
    expect(r.entry.summary).toBe('我觉得这两条打架')
  })

  it('用户没写说明（摘要为空）：换成体检的说法，标记照留', async () => {
    const { s } = await raised('')
    const r = await s.upsert({ ...PAIR, summary: '体检的说法', fingerprint: 'fp' }, 5)
    expect(r.entry.summary).toBe('体检的说法')
    expect(isUserRaised(r.entry)).toBe(true)
  })

  it('体检改判成漏记的变化：标记、原因保留；再改回冲突：标记仍在', async () => {
    const { s } = await raised('说明')
    const missed = await s.upsert({ kind: 'missed-change', ...PAIR, summary: '漏记', fingerprint: 'fp' }, 5)
    expect(missed.entry.kind).toBe('missed-change')
    expect(missed.entry.via).toBe('user')
    expect(missed.entry.missReason).toEqual({ kind: 'not-flagged' })
    const back = await s.upsert({ ...PAIR, summary: '又是冲突', fingerprint: 'fp' }, 6)
    expect(back.entry.id).toBe('pd_user')
    expect(back.entry.kind).toBeUndefined()
    expect(isUserRaised(back.entry)).toBe(true)
  })

  it('再报带别的来源（关联复查）：用输入的来源，标记和原因一起去掉', async () => {
    const { s } = await raised('说明')
    const r = await s.upsert({ ...PAIR, summary: '复查', fingerprint: 'fp', via: 'related' }, 5)
    expect(r.entry.via).toBe('related')
    expect(r.entry).not.toHaveProperty('missReason')
    expect(r.entry.summary).toBe('复查')
  })

  it('没带标记的条目再报：照旧换成体检的摘要，不长出标记', async () => {
    const { s, table } = makeStore()
    await table.put('pd_plain', { id: 'pd_plain', ...PAIR, summary: '旧', firstSeenAt: 1, fingerprint: 'fp' })
    const r = await s.upsert({ ...PAIR, summary: '新', fingerprint: 'fp' }, 5)
    expect(r.entry.summary).toBe('新')
    expect(r.entry).not.toHaveProperty('via')
    expect(r.entry).not.toHaveProperty('missReason')
  })
})

describe('判定函数', () => {
  const input = { ...PAIR, summary: '', fingerprint: 'fp', memberScanFingerprints: { a: '1', b: '2' } }
  const settledAs = (verdict: NonNullable<PendingDecision['settled']>['verdict'], extra: Partial<PendingDecision> = {}): PendingDecision => ({
    id: 'pd_s', ...PAIR, summary: '', firstSeenAt: 1, fingerprint: 'fp', memberScanFingerprints: { a: '1', b: '2' }, settled: { verdict, at: 2 }, ...extra,
  })

  it('isRuledOutBy：都保留、不算冲突、记成例外不分种类；同种类的不再提醒；别的种类的不再提醒不算', () => {
    expect(isRuledOutBy(settledAs('keep-both'), input)).toBe(true)
    expect(isRuledOutBy(settledAs('not-conflict', { kind: 'missed-change' }), input)).toBe(true)
    expect(isRuledOutBy(settledAs('exception', { kind: 'exception' }), input)).toBe(true)
    expect(isRuledOutBy(settledAs('dismiss'), input)).toBe(true)
    expect(isRuledOutBy(settledAs('dismiss', { kind: 'missed-change' }), input)).toBe(false)
    expect(isRuledOutBy(settledAs('keep-left'), input)).toBe(false)
  })

  it('isRuledOutBy：成员扫描指纹变了（只改了有效期）不算；旧条目没记成员扫描指纹时只比冲突指纹', () => {
    expect(isRuledOutBy(settledAs('keep-both'), { ...input, memberScanFingerprints: { a: '1', b: '9' } })).toBe(false)
    const { memberScanFingerprints: _m, ...legacy } = settledAs('keep-both')
    expect(isRuledOutBy(legacy, { ...input, memberScanFingerprints: { a: '1', b: '9' } })).toBe(true)
    expect(isRuledOutBy(settledAs('keep-both'), { ...input, fingerprint: 'fp2' })).toBe(false)
  })

  it('missReasonOf：仍成立的排除裁决优先；其次过期（取 validTo 早的，相同取靠前的）；其余没被标出', () => {
    const a = record({ id: 'mem_a' })
    const b = record({ id: 'mem_b' })
    const now = 100
    expect(missReasonOf([settledAs('keep-both')], input, [{ ...a, validTo: 50 }, b], now)).toEqual({ kind: 'ruled-out' })
    expect(missReasonOf([], input, [a, { ...b, validTo: 50 }], now)).toEqual({ kind: 'expired', memoryId: 'mem_b' })
    expect(missReasonOf([], input, [{ ...a, validTo: 60 }, { ...b, validTo: 50 }], now)).toEqual({ kind: 'expired', memoryId: 'mem_b' })
    expect(missReasonOf([], input, [{ ...a, validTo: 50 }, { ...b, validTo: 50 }], now)).toEqual({ kind: 'expired', memoryId: 'mem_a' })
    expect(missReasonOf([], input, [{ ...a, validTo: 200 }, b], now)).toEqual({ kind: 'not-flagged' })
    expect(missReasonOf([settledAs('dismiss', { kind: 'missed-change' })], input, [a, b], now)).toEqual({ kind: 'not-flagged' })
  })

  it('reopenedOf：去掉结清信息和回执；带梦境方案的换回「重要、等你定」', () => {
    const plain = reopenedOf(settledAs('keep-both', { changes: [] }))
    expect(plain).not.toHaveProperty('settled')
    expect(plain).not.toHaveProperty('changes')
    expect(plain.kind).toBeUndefined()
    const hold = { runId: 'r', at: 1, cause: 'locked' as const, fromKind: 'conflict' as const, conclusion: 'c' }
    expect(reopenedOf(settledAs('keep-both', { dreamsHold: hold })).kind).toBe('important-pending')
  })
})

describe('梦境方案仍成立（isHoldCurrent）', () => {
  const OLD = record({ id: 'mem_old', name: '旧端口', content: '服务监听 8100', createdAt: 1, updatedAt: 1 })
  const NEW = record({ id: 'mem_new', name: '新端口', content: '服务监听 8200', createdAt: 2, updatedAt: 2 })
  const held = (proposal: boolean): PendingDecision => ({
    id: 'pd_h', memoryIds: [OLD.id, NEW.id], workspaces: ['global', 'global'], summary: '', firstSeenAt: 1,
    ...(proposal ? { change: 'state-change' as const } : {}),
    dreamsHold: {
      runId: 'run', at: 1, cause: proposal ? 'important' : 'locked', fromKind: 'conflict', conclusion: 'c',
      ...(proposal ? { proposal: { ops: versionPlan({ id: 'g-version', current: NEW, old: OLD, group: 'g' }), newer: NEW.id, reason: 'r', excerpts: [] } } : {}),
    },
  })

  it('方案的每一项依据都对得上这次读到的那一份（在用、扫描指纹一致）：成立', () => {
    expect(isHoldCurrent(held(true), [OLD, NEW])).toBe(true)
  })

  it('锁定通知（没有方案）、依据已变（只改了取代关系）、一方不在用、读到的是别的作用域的同 id 副本：不成立', () => {
    expect(isHoldCurrent(held(false), [OLD, NEW])).toBe(false)
    expect(isHoldCurrent(held(true), [OLD, { ...NEW, supersedes: ['mem_x'] }])).toBe(false)
    expect(isHoldCurrent(held(true), [OLD, { ...NEW, status: 'deleted' }])).toBe(false)
    expect(isHoldCurrent(held(true), [OLD, { ...NEW, scope: 'workspace', workspacePath: '/w/app' }])).toBe(false)
  })
})

describe('给模型的「矛盾之处」（contradictionText）', () => {
  const entry = (summary: string, via?: string): PendingDecision => ({ id: 'pd', ...PAIR, summary, firstSeenAt: 1, ...(via !== undefined ? { via } : {}) })

  it('摘要非空用摘要；用户点名、摘要为空用固定句；其余照旧给摘要', () => {
    expect(contradictionText(entry('包管理器矛盾', 'user'))).toBe('包管理器矛盾')
    expect(contradictionText(entry('', 'user'))).toBe('用户认为这两条互相矛盾，没有说明哪里')
    expect(contradictionText(entry(''))).toBe('')
    expect(contradictionText(entry('体检的说法'))).toBe('体检的说法')
  })
})

describe('0.2.0 读写一条带标记的普通冲突条目', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-raise-compat-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const quiet = { info() {}, warn() {}, error() {} }

  it('0.2.0 再报同一对后标记和原因消失，它认得的字段不变，卡仍是普通冲突卡', async () => {
    const pending = new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending
    const entry: PendingDecision = { id: 'pd_user', ...PAIR, summary: '两条说法相反', firstSeenAt: 3, fingerprint: 'fp', via: 'user', missReason: { kind: 'ruled-out' } }
    await pending.put(entry.id, entry)
    const old = await openRelease020Decisions({ root, warnings: [] })
    expect((await old.list()).map(e => e.id)).toEqual(['pd_user'])
    await old.upsert({ ...PAIR, summary: '两条说法相反', fingerprint: 'fp' }, 9)
    const after = (await new PendingDecisionsStore(new SidecarStore({ root, schemas: sidecarSchemas, log: quiet }).pending).get('pd_user'))!
    expect(after).toEqual({ id: 'pd_user', ...PAIR, summary: '两条说法相反', firstSeenAt: 3, fingerprint: 'fp' })
    expect(isUserRaised(after)).toBe(false)
  })
})
