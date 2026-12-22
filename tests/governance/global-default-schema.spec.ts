import { describe, expect, it } from 'vitest'
import { pendingDecisionSchema, type PendingDecision } from '../../src/governance/schema.ts'
import { copyKey } from '../../src/governance/changeset.ts'

// 「几个项目另有规定」卡条目的存盘形状：只允许自己的几项字段，别的种类不许带它的字段

const A = '/projects/a'
const B = '/projects/b'

const pendingCard = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: 'pd_card', kind: 'global-default', memoryIds: ['mem_g'], summary: '两个项目另有规定', firstSeenAt: 1,
  workspaces: ['global'], fingerprint: 'card-fp', memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: 'mem_g' })]: 'g-fp' },
  defaultProjects: [
    { workspace: A, counterparts: [{ kind: 'rule', file: 'AGENTS.md', quote: '注释用英文' }], moreCount: 0 },
    { workspace: B, counterparts: [{ kind: 'memory', quote: '这里用英文' }], moreCount: 0 },
  ],
  ...extra,
})
const kept = { workspaces: [A, B], fingerprint: 'g-fp', keepId: 'keep_1' }
const settledCard = (extra: Record<string, unknown> = {}) => pendingCard({ settled: { verdict: 'dismiss', at: 2, kept }, ...extra })

const parses = (e: Record<string, unknown>) => pendingDecisionSchema.safeParse(e).success

describe('卡条目的字段白名单', () => {
  it('合法的未决条目和带保留信息的已结清条目都读得回', () => {
    const open = pendingDecisionSchema.parse(pendingCard())
    expect(open).toEqual(pendingCard())
    const settled = pendingDecisionSchema.parse(settledCard())
    expect(settled.settled).toEqual({ verdict: 'dismiss', at: 2, kept })
  })

  it.each([
    ['变更回执', { changes: [] }],
    ['梦境方案', { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } }],
    ['梦境核实记录', { dreamsReview: { runId: 'r', at: 1, outcome: 'has-secret', basis: 'b' } }],
    ['处理建议', { suggestion: { id: 's', action: 'keep-both', reason: 'r', ops: [], basis: { memories: [] }, isSourced: false, generatedAt: 1 } }],
    ['建议失败记录', { suggestionFailure: { basis: { memories: [] }, cause: { kind: 'unavailable' }, at: 1 } }],
    ['建议尝试次数', { suggestionAttempts: { count: 1 } }],
    ['指令文件出处', { baselineRef: 'AGENTS.md：注释用英文' }],
    ['规则目标', { baselineTarget: { layer: A, file: 'AGENTS.md', ruleId: 'r1' } }],
  ])('带%s的卡条目按读不出', (_name, extra) => {
    expect(parses(pendingCard(extra))).toBe(false)
  })

  it.each([
    ['快照回执', { receipts: [] }],
    ['改前快照', { snapshotId: 'snap_1' }],
    ['方案依据', { proposal: { source: 'suggestion', action: 'keep-both' } }],
    ['生来已结清标记', { isBornSettled: true }],
    ['已撤销标记', { isUndone: true }],
  ])('结清信息里带%s的卡条目按读不出', (_name, extra) => {
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept, ...extra } }))).toBe(false)
  })

  it('顶层多一个不认识的字段：按读不出', () => {
    expect(parses(pendingCard({ futureField: 1 }))).toBe(false)
    expect(parses(settledCard({ userMemo: '别丢' }))).toBe(false)
  })

  it('结清信息里多一个不认识的字段：按读不出', () => {
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept, futureField: 1 } }))).toBe(false)
  })

  it('缺卡指纹：未决、已结清的都按读不出', () => {
    const { fingerprint: _open, ...open } = pendingCard()
    const { fingerprint: _settled, ...settled } = settledCard()
    expect(parses(open)).toBe(false)
    expect(parses(settled)).toBe(false)
  })

  it('值为 undefined 的白名单外字段也算带了：顶层、结清信息里都按读不出', () => {
    expect(parses(pendingCard({ changes: undefined }))).toBe(false)
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept, receipts: undefined } }))).toBe(false)
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept, futureField: undefined } }))).toBe(false)
  })

  it('成员扫描指纹在解析前就多一个键（含 JSON 里的 __proto__ 自有键）：按读不出', () => {
    const fp = pendingCard().memberScanFingerprints as Record<string, string>
    const withProto = JSON.parse(JSON.stringify(pendingCard()).replace('"memberScanFingerprints":{', '"memberScanFingerprints":{"__proto__":"x",')) as Record<string, unknown>
    expect(Object.keys(withProto.memberScanFingerprints as object)).toHaveLength(2)
    expect(parses(withProto)).toBe(false)
    expect(parses(pendingCard({ memberScanFingerprints: { ...fp, other: 'y' } }))).toBe(false)
  })

  it('嵌套对象带不认识的字段：项目清单的一项、两种出处、保留信息都按读不出', () => {
    const projects = pendingCard().defaultProjects as Array<Record<string, unknown>>
    const withExtra = (i: number, extra: Record<string, unknown>) => projects.map((p, j) => (j === i ? { ...p, ...extra } : p))
    expect(parses(pendingCard({ defaultProjects: withExtra(0, { note: '别丢' }) }))).toBe(false)
    const counterpart = (i: number, extra: Record<string, unknown>) => projects.map((p, j) => (j === i ? { ...p, counterparts: (p.counterparts as object[]).map(c => ({ ...c, ...extra })) } : p))
    expect(parses(pendingCard({ defaultProjects: counterpart(0, { line: 3 }) }))).toBe(false)
    expect(parses(pendingCard({ defaultProjects: counterpart(1, { memoryId: 'm' }) }))).toBe(false)
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept: { ...kept, note: '别丢' } } }))).toBe(false)
  })

  it('别的种类多带不认识的字段：照旧读得回（不改它们的兼容口径）', () => {
    const conflict = { id: 'pd_c', kind: 'conflict', memoryIds: ['a', 'b'], summary: 's', firstSeenAt: 1, futureField: 1 }
    expect(parses(conflict)).toBe(true)
  })

  it('结清方式不是忽略、或结清了却没有保留信息：按读不出', () => {
    expect(parses(pendingCard({ settled: { verdict: 'keep-both', at: 2, kept } }))).toBe(false)
    expect(parses(pendingCard({ settled: { verdict: 'dismiss', at: 2 } }))).toBe(false)
  })
})

describe('卡条目的取值约束', () => {
  it.each([
    ['记忆不止一条', { memoryIds: ['mem_g', 'mem_h'], workspaces: ['global', 'global'] }],
    ['成员不是全局副本', { workspaces: [A] }],
    ['成员扫描指纹多一项', { memberScanFingerprints: { [copyKey({ scopeKey: 'global', memoryId: 'mem_g' })]: 'g', [copyKey({ scopeKey: A, memoryId: 'mem_g' })]: 'p' } }],
    ['成员扫描指纹的键不是全局副本', { memberScanFingerprints: { [copyKey({ scopeKey: A, memoryId: 'mem_g' })]: 'g' } }],
    ['缺项目清单', { defaultProjects: undefined }],
  ])('%s：按读不出', (_name, extra) => {
    expect(parses(pendingCard(extra))).toBe(false)
  })

  const project = (workspace: string, more: Record<string, unknown> = {}) => ({ workspace, counterparts: [{ kind: 'memory', quote: '' }], moreCount: 0, ...more })
  it.each([
    ['截掉的条数是负数', [project(A, { moreCount: -1 }), project(B)]],
    ['截掉的条数是小数', [project(A, { moreCount: 0.5 }), project(B)]],
    ['只有一个项目', [project(A)]],
    ['项目重复', [project(A), project(A)]],
    ['项目不是绝对路径', [project('projects/a'), project(B)]],
    ['一个项目没有规定', [project(A, { counterparts: [] }), project(B)]],
    ['一个项目超过三处规定', [project(A, { counterparts: Array.from({ length: 4 }, () => ({ kind: 'memory', quote: '' })) }), project(B)]],
  ])('项目清单%s：按读不出', (_name, defaultProjects) => {
    expect(parses(pendingCard({ defaultProjects }))).toBe(false)
  })

  it.each([
    ['保留的项目不是绝对路径', { ...kept, workspaces: ['projects/a', B] }],
    ['保留的项目只有一个', { ...kept, workspaces: [A] }],
    ['保留的项目重复', { ...kept, workspaces: [A, A] }],
    ['保留时的指纹为空', { ...kept, fingerprint: '' }],
    ['保留身份为空', { ...kept, keepId: '' }],
  ])('%s：按读不出', (_name, k) => {
    expect(parses(settledCard({ settled: { verdict: 'dismiss', at: 2, kept: k } }))).toBe(false)
  })
})

describe('别的种类不许带卡的字段', () => {
  const exception: Partial<PendingDecision> = { id: 'pd_x', kind: 'exception', memoryIds: ['a', 'b'], summary: 's', firstSeenAt: 1, workspaces: ['global', A] }
  it('别的种类带项目清单或保留信息：按读不出；不带时照常读', () => {
    expect(parses({ ...exception })).toBe(true)
    expect(parses({ ...exception, defaultProjects: pendingCard().defaultProjects })).toBe(false)
    expect(parses({ ...exception, settled: { verdict: 'dismiss', at: 2, kept } })).toBe(false)
  })
})
