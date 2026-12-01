import { describe, expect, it } from 'vitest'
import {
  chooseSources, copyState, EXCEPTION_NOTES, exceptionNotes, exceptionRows, exceptionSourceOf, exceptionSourceState, isOverriddenModelSource, ruleState,
  type ExceptionEvidence,
} from '../src/governance/rule-exceptions.ts'
import { memberScanFingerprints } from '../src/governance/checkup-plan.ts'
import { scanContentFingerprint } from '../src/governance/changeset.ts'
import { ruleId } from '../src/governance/instruction-rules.ts'
import type { CopyRef } from '../src/governance/decisions.ts'
import type { CopyEvidence } from '../src/governance/premise-check.ts'
import type { BaselineTarget, PendingDecision, SettledVerdict } from '../src/governance/schema.ts'
import type { RuleExceptionRow } from '../src/storage/checkup-cache.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import { layeredInstructions } from './helpers/instructions.ts'
import { record } from './helpers/record.ts'

// 例外表的纯函数：来源、覆盖、选择、副本和规则的三态、冻结核对

const W = '/projects/w'
const NOW = 1_800_000_000_000
const g = record({ id: 'mem_g', scope: 'global', content: '注释用中文' })
const p = record({ id: 'mem_p', scope: 'workspace', workspacePath: W, content: '这个项目注释用英文' })
const target: BaselineTarget = { layer: W, file: 'AGENTS.md', ruleId: ruleId('注释用英文'), path: `${W}/AGENTS.md` }

let seq = 0
function entry(partial: Partial<PendingDecision>): PendingDecision {
  return { id: `pd_${(++seq).toString().padStart(4, '0')}`, memoryIds: [], summary: 's', firstSeenAt: 1, ...partial }
}
const settled = (verdict: SettledVerdict, at = 5) => ({ settled: { verdict, at } })
/** 全局记忆对 W 的一条规则。 */
const ruleEntry = (kind: 'rule-conflict' | 'rule-exception', extra: Partial<PendingDecision> = {}) => entry({
  kind, memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: 'AGENTS.md', baselineTarget: target,
  memberScanFingerprints: memberScanFingerprints([g]), fingerprint: 'f', ...extra,
})
/** 全局记忆和 W 的一条记忆。 */
const pairEntry = (kind: PendingDecision['kind'], extra: Partial<PendingDecision> = {}) => entry({
  ...(kind !== undefined ? { kind } : {}), memoryIds: ['mem_g', 'mem_p'], workspaces: ['global', W],
  memberScanFingerprints: memberScanFingerprints([g, p]), fingerprint: 'f', ...extra,
})

const found = (r: MemoryRecord): CopyEvidence => ({ kind: 'found', record: r })
/** 证据：全局 G、W 的 P 都按给的记录（缺省为此刻的 g、p），规则一方给定。 */
function evidence(opts: { g?: CopyEvidence; p?: CopyEvidence; rule?: ExceptionEvidence['rule'] } = {}): ExceptionEvidence {
  return {
    now: NOW,
    copy: (ref: CopyRef) => ref.scopeKey === 'global' && ref.memoryId === 'mem_g' ? opts.g ?? found(g)
      : ref.scopeKey === W && ref.memoryId === 'mem_p' ? opts.p ?? found(p) : { kind: 'unknown' },
    rule: opts.rule ?? (() => 'valid'),
  }
}

describe('来源只认四种', () => {
  it('用户把对规则的矛盾裁成例外、模型报的规则例外（未决或已忽略）都推出全局记忆对 W 规则的来源', () => {
    expect(exceptionSourceOf(ruleEntry('rule-conflict', settled('exception')))).toMatchObject({ isUser: true, workspace: W, memory: { memoryId: 'mem_g' }, counterpart: { kind: 'rule' } })
    expect(exceptionSourceOf(ruleEntry('rule-exception'))).toMatchObject({ isUser: false, workspace: W })
    expect(exceptionSourceOf(ruleEntry('rule-exception', settled('dismiss')))).toMatchObject({ isUser: false })
  })

  it('用户把横向矛盾裁成例外（种类字段省略）、模型报的横向例外（未决或已忽略）都推出对项目记忆的来源，成员顺序不限', () => {
    expect(exceptionSourceOf(pairEntry(undefined, settled('exception')))).toMatchObject({ isUser: true, workspace: W, counterpart: { kind: 'memory', copy: { memoryId: 'mem_p', scopeKey: W } } })
    expect(exceptionSourceOf(pairEntry('exception'))).toMatchObject({ isUser: false })
    expect(exceptionSourceOf(pairEntry('exception', { ...settled('dismiss'), memoryIds: ['mem_p', 'mem_g'], workspaces: [W, 'global'] }))).toMatchObject({ isUser: false, memory: { memoryId: 'mem_g' } })
  })

  it('其余形状一律推不出', () => {
    const cases: PendingDecision[] = [
      // 旧形状的纵向条目
      entry({ memoryIds: ['mem_g'], workspaces: ['global'], baselineRef: 'AGENTS.md', ...settled('exception'), memberScanFingerprints: memberScanFingerprints([g]) }),
      // 缺作用域、作用域坏了
      pairEntry(undefined, { ...settled('exception'), workspaces: undefined }),
      pairEntry(undefined, { ...settled('exception'), workspaces: ['global', '(未知)'] }),
      // 裁成别的
      ruleEntry('rule-conflict', settled('not-conflict')),
      ruleEntry('rule-conflict', settled('keep-both')),
      pairEntry(undefined, settled('not-conflict')),
      pairEntry(undefined, settled('keep-both')),
      ruleEntry('rule-conflict'),
      // 未决的重要、等你定
      pairEntry('important-pending', { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } }),
      // （全局记忆，全局层）、（W 的记忆，W 的层）、（W 的记忆，全局层）
      ruleEntry('rule-exception', { baselineTarget: { ...target, layer: 'global' } }),
      ruleEntry('rule-exception', { workspaces: [W], memberScanFingerprints: memberScanFingerprints([p]), memoryIds: ['mem_p'] }),
      ruleEntry('rule-exception', { workspaces: [W], memoryIds: ['mem_p'], memberScanFingerprints: memberScanFingerprints([p]), baselineTarget: { ...target, layer: 'global' } }),
      // 两个都是全局、两个都是项目
      pairEntry('exception', { workspaces: ['global', 'global'] }),
      pairEntry('exception', { workspaces: [W, W] }),
      // 有成员扫描指纹，但缺所需的那一份
      ruleEntry('rule-exception', { memberScanFingerprints: memberScanFingerprints([p]) }),
      pairEntry('exception', { memberScanFingerprints: memberScanFingerprints([g]) }),
      pairEntry(undefined, { ...settled('exception'), memberScanFingerprints: undefined }),
    ]
    for (const c of cases) expect(exceptionSourceOf(c), JSON.stringify(c)).toBeUndefined()
  })
})

describe('一份副本、一条规则的三态', () => {
  it('副本：在用、在有效期内、扫描指纹对得上为有效；读到但有一项不成立、或读全了没有为失效；读不全为不知道', () => {
    const fp = scanContentFingerprint(g)
    expect(copyState(fp, found(g), NOW)).toBe('valid')
    expect(copyState(fp, found({ ...g, content: '改过' }), NOW)).toBe('invalid')
    expect(copyState(fp, found({ ...g, status: 'deleted' }), NOW)).toBe('invalid')
    expect(copyState(scanContentFingerprint({ ...g, validTo: NOW }), found({ ...g, validTo: NOW }), NOW)).toBe('invalid')
    expect(copyState(scanContentFingerprint({ ...g, validFrom: NOW + 1 }), found({ ...g, validFrom: NOW + 1 }), NOW)).toBe('invalid')
    expect(copyState(fp, { kind: 'absent' }, NOW)).toBe('invalid')
    expect(copyState(fp, { kind: 'unknown' }, NOW)).toBe('unknown')
  })

  it('规则：完整读到的文件里有这条为有效（只发出一部分、去重掉的那份也算）；读到但没有这条、文件确实不在为失效；其余为不知道', () => {
    const files = layeredInstructions([{ layer: W, text: '注释用英文' }])
    expect(ruleState(files, target, false)).toBe('valid')
    expect(ruleState({ ...files, files: files.files.map(f => ({ ...f, send: 'partial' as const })) }, target, false)).toBe('valid')
    const dup = layeredInstructions([{ layer: W, text: '注释用英文' }, { layer: W, file: 'CLAUDE.md', text: '注释用英文', keeper: 'AGENTS.md' }])
    expect(ruleState(dup, { ...target, file: 'CLAUDE.md' }, false)).toBe('valid')
    const other = layeredInstructions([{ layer: W, text: '注释用中文' }])
    expect(ruleState(other, target, false)).toBe('invalid')
    expect(ruleState({ ...other, files: other.files.map(f => ({ ...f, send: 'partial' as const, keeper: 'X.md' })) }, target, false)).toBe('invalid')
    expect(ruleState({ kind: 'none' }, target, true)).toBe('invalid')
    expect(ruleState(layeredInstructions([{ layer: W, text: '注释用英文', read: 'unread' }]), target, false)).toBe('unknown')
    expect(ruleState({ kind: 'unavailable', reason: 'x' }, target, false)).toBe('unknown')
    expect(ruleState({ kind: 'none' }, target, false)).toBe('unknown')
    expect(ruleState({ kind: 'none' }, { ...target, path: undefined }, false)).toBe('unknown')
  })
})

describe('覆盖：模型报的例外让位给同一关系上没失效的矛盾', () => {
  const model = ruleEntry('rule-exception', settled('dismiss'))
  const modelPair = pairEntry('exception')
  it('未决的矛盾、裁成删一方或按方案处理的矛盾、未决的重要等你定覆盖模型来源；确实不冲突、忽略、两条都留不覆盖', () => {
    const source = exceptionSourceOf(model)!
    for (const e of [ruleEntry('rule-conflict'), ruleEntry('rule-conflict', settled('keep-left')), ruleEntry('rule-conflict', settled('keep-right'))]) {
      expect(isOverriddenModelSource(source, [model, e], evidence())).toBe(true)
    }
    for (const e of [ruleEntry('rule-conflict', settled('not-conflict')), ruleEntry('rule-conflict', settled('dismiss')), ruleEntry('rule-conflict', settled('keep-both'))]) {
      expect(isOverriddenModelSource(source, [model, e], evidence())).toBe(false)
    }
    const pairSource = exceptionSourceOf(modelPair)!
    for (const e of [pairEntry(undefined), pairEntry('conflict', settled('plan-applied')), pairEntry(undefined, settled('adopt')),
      pairEntry('important-pending', { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'conflict', conclusion: 'c' } })]) {
      expect(isOverriddenModelSource(pairSource, [modelPair, e], evidence())).toBe(true)
    }
    const missed = pairEntry('important-pending', { dreamsHold: { runId: 'r', at: 1, cause: 'locked', fromKind: 'missed-change', conclusion: 'c' } })
    expect(isOverriddenModelSource(pairSource, [modelPair, missed], evidence())).toBe(false)
  })

  it('矛盾自己的证据：失效就不覆盖；有效、不知道、缺成员指纹都覆盖', () => {
    const source = exceptionSourceOf(model)!
    const conflict = ruleEntry('rule-conflict')
    expect(isOverriddenModelSource(source, [conflict], evidence({ g: found({ ...g, content: '改过' }) }))).toBe(false)
    expect(isOverriddenModelSource(source, [conflict], evidence({ rule: () => 'invalid' }))).toBe(false)
    expect(isOverriddenModelSource(source, [conflict], evidence({ g: { kind: 'unknown' } }))).toBe(true)
    expect(isOverriddenModelSource(source, [conflict], evidence({ rule: () => 'unknown' }))).toBe(true)
    expect(isOverriddenModelSource(source, [ruleEntry('rule-conflict', { memberScanFingerprints: undefined })], evidence())).toBe(true)
  })

  it('用户来源不被覆盖；别的关系上的矛盾不算', () => {
    const user = exceptionSourceOf(ruleEntry('rule-conflict', settled('exception')))!
    expect(isOverriddenModelSource(user, [ruleEntry('rule-conflict')], evidence())).toBe(false)
    const otherRule = ruleEntry('rule-conflict', { baselineTarget: { ...target, ruleId: 'other' } })
    expect(isOverriddenModelSource(exceptionSourceOf(model)!, [otherRule], evidence())).toBe(false)
  })
})

describe('三态合成：失效和不知道同时出现时按失效', () => {
  it('来源：一方失效、另一方不知道，来源失效', () => {
    const changed = found({ ...g, content: '改过' })
    expect(exceptionSourceState(exceptionSourceOf(pairEntry('exception'))!, evidence({ g: changed, p: { kind: 'unknown' } }))).toBe('invalid')
    expect(exceptionSourceState(exceptionSourceOf(pairEntry('exception'))!, evidence({ g: { kind: 'unknown' }, p: { kind: 'absent' } }))).toBe('invalid')
    expect(exceptionSourceState(exceptionSourceOf(ruleEntry('rule-exception'))!, evidence({ g: changed, rule: () => 'unknown' }))).toBe('invalid')
    expect(exceptionSourceState(exceptionSourceOf(ruleEntry('rule-exception'))!, evidence({ g: { kind: 'unknown' }, rule: () => 'invalid' }))).toBe('invalid')
  })

  it('矛盾缺项目记忆的指纹、全局记忆的指纹已失效：矛盾失效，不覆盖，有效的模型来源照样有行', () => {
    const old = { ...g, content: '旧内容' }
    const contradiction = pairEntry(undefined, { memberScanFingerprints: memberScanFingerprints([old]) })
    const model = pairEntry('exception')
    expect(isOverriddenModelSource(exceptionSourceOf(model)!, [model, contradiction], evidence())).toBe(false)
    expect(exceptionRows(W, [model, contradiction], evidence())).toHaveLength(1)
  })
})

describe('选择函数：返回每个关系选中的来源', () => {
  const ids = (entries: PendingDecision[]) => chooseSources(entries.map(e => exceptionSourceOf(e)!)).map(s => s.entry.id)

  it('同一关系上用户来源先于模型来源，不管 id 谁小', () => {
    const model = pairEntry('exception', { id: 'pd_a' })
    const user = pairEntry(undefined, { ...settled('exception'), id: 'pd_z' })
    expect(ids([model, user])).toEqual(['pd_z'])
    expect(ids([user, model])).toEqual(['pd_z'])
  })

  it('同一级取 id 最小的；互换最初时刻和结清时刻，选的不变', () => {
    const a = pairEntry('exception', { id: 'pd_a', firstSeenAt: 10, ...settled('dismiss', 30) })
    const b = pairEntry('exception', { id: 'pd_b', firstSeenAt: 20, ...settled('dismiss', 40) })
    expect(ids([b, a])).toEqual(['pd_a'])
    expect(ids([{ ...b, firstSeenAt: 10, ...settled('dismiss', 30) }, { ...a, firstSeenAt: 20, ...settled('dismiss', 40) }])).toEqual(['pd_a'])
    const u1 = ruleEntry('rule-conflict', { id: 'pd_c', ...settled('exception', 50) })
    const u2 = ruleEntry('rule-conflict', { id: 'pd_d', ...settled('exception', 10) })
    expect(ids([u2, u1])).toEqual(['pd_c'])
  })

  it('不同关系各选一个，先用户后模型、再按 id 排', () => {
    const model = ruleEntry('rule-exception', { id: 'pd_a' })
    const user = pairEntry(undefined, { ...settled('exception'), id: 'pd_b' })
    expect(ids([model, user])).toEqual(['pd_b', 'pd_a'])
  })
})

describe('选择：在有效的来源里先用户后模型，同一级取 id 最小的，不看时间', () => {
  const ruleRow = (): RuleExceptionRow => ({ workspace: W, memoryId: 'mem_g', memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file: 'AGENTS.md', ruleId: target.ruleId } })
  const memoryRow = (): RuleExceptionRow => ({ workspace: W, memoryId: 'mem_g', memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'memory', memoryId: 'mem_p', fingerprint: scanContentFingerprint(p) } })

  it('每个关系一行；没有有效来源就没有行；别的项目的来源不算', () => {
    expect(exceptionRows(W, [ruleEntry('rule-exception'), pairEntry('exception')], evidence())).toEqual([ruleRow(), memoryRow()])
    expect(exceptionRows(W, [ruleEntry('rule-exception')], evidence({ rule: () => 'unknown' }))).toEqual([])
    expect(exceptionRows(W, [pairEntry('exception')], evidence({ p: { kind: 'unknown' } }))).toEqual([])
    expect(exceptionRows('/projects/other', [ruleEntry('rule-exception'), pairEntry('exception')], evidence())).toEqual([])
  })

  it('失效的旧用户来源和有效的新模型来源共存：写模型那一行', () => {
    const old = { ...g, content: '旧内容' }
    const oldUser = pairEntry(undefined, { ...settled('exception'), memberScanFingerprints: memberScanFingerprints([old, p]) })
    const fresh = pairEntry('exception')
    expect(exceptionRows(W, [oldUser, fresh], evidence())).toEqual([memoryRow()])
  })

  it('同一级两条都有效取 id 最小的；互换最初时刻和结清时刻结果不变', () => {
    const fpOld = scanContentFingerprint(g)
    const a = pairEntry(undefined, { id: 'pd_a', firstSeenAt: 10, settled: { verdict: 'exception', at: 30 } })
    const b = pairEntry(undefined, { id: 'pd_b', firstSeenAt: 20, settled: { verdict: 'exception', at: 40 } })
    const rows = exceptionRows(W, [b, a], evidence())
    expect(rows).toEqual([{ ...memoryRow(), memoryFingerprint: fpOld }])
    const swapped = exceptionRows(W, [{ ...b, firstSeenAt: 10, settled: { verdict: 'exception', at: 30 } }, { ...a, firstSeenAt: 20, settled: { verdict: 'exception', at: 40 } }], evidence())
    expect(swapped).toEqual(rows)
  })

  it('用户来源有同关系的矛盾照样有行；模型来源同关系有矛盾就没有行', () => {
    expect(exceptionRows(W, [pairEntry(undefined, settled('exception')), pairEntry(undefined)], evidence())).toEqual([memoryRow()])
    expect(exceptionRows(W, [pairEntry('exception', settled('dismiss')), pairEntry(undefined)], evidence())).toEqual([])
  })
})

describe('冻结核对：行要和这次预读的记录对得上', () => {
  const rows: RuleExceptionRow[] = [
    { workspace: W, memoryId: 'mem_g', memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'memory', memoryId: 'mem_p', fingerprint: scanContentFingerprint(p) } },
  ]
  it('全局记忆和项目记忆都在、指纹对得上才标；一条全局记忆同时有规则行和记忆行只出规则句', () => {
    expect(exceptionNotes(W, rows, [g, p], NOW)).toEqual(new Map([['mem_g', EXCEPTION_NOTES.memory]]))
    const both = [...rows, { workspace: W, memoryId: 'mem_g', memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule' as const, file: 'AGENTS.md', ruleId: 'r' } }]
    expect(exceptionNotes(W, both, [g, p], NOW)).toEqual(new Map([['mem_g', EXCEPTION_NOTES.rule]]))
  })

  it('全局记忆改了、过期了、记录里选中的是项目那一份、项目记忆不在或是别的项目的：都不标', () => {
    expect(exceptionNotes(W, rows, [{ ...g, content: '改了' }, p], NOW).size).toBe(0)
    expect(exceptionNotes(W, rows, [{ ...g, validTo: NOW }, p], NOW).size).toBe(0)
    expect(exceptionNotes(W, rows, [{ ...g, scope: 'workspace', workspacePath: W }, p], NOW).size).toBe(0)
    expect(exceptionNotes(W, rows, [g], NOW).size).toBe(0)
    expect(exceptionNotes(W, rows, [g, { ...p, workspacePath: '/projects/other' }], NOW).size).toBe(0)
    expect(exceptionNotes(W, rows, [g, { ...p, validTo: NOW }], NOW).size).toBe(0)
  })
})
