import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { findingsRows, missedRules, modelContext, ruleDigest, rowRule, rowRules, type FindingsRow, type ModelContext, type RowConclusion, type RowRule } from '../../src/governance/checkup-plan.ts'
import { currentRuleDigests, evidenceOf, isValidRow, ruleKey, rulesToCarry, type Carry, type EvidenceInput, type RuleRef } from '../../src/governance/checkup-evidence.ts'
import { copyKey, scanLineFingerprint } from '../../src/governance/changeset.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { record } from '../helpers/record.ts'
import type { Scope } from '../../src/scope.ts'
import { compatRules } from '../../src/governance/rule-routing.ts'
import { findingSchema, type Finding } from '../../src/governance/schema.ts'
import { SEMANTIC_PROMPT_VERSION } from '../../src/governance/semantic-scan.ts'
import { instructionFixture, layeredInstructions } from '../helpers/instructions.ts'

const MODEL: ModelContext = modelContext(SEMANTIC_PROMPT_VERSION, { provider: 'p', model: 'm', reasoningEffort: 'high' })
const A = '["global","mem_a"]'
const B = '["global","mem_b"]'

const conflict = (ids: string[]): Finding => ({ type: 'conflict', layer: 'semantic', severity: 'warning', memoryIds: ids, summary: '矛盾', suggestedAction: '处理' })

describe('库里的行：结论是对象', () => {
  const conclusion: RowConclusion = { findings: [conflict(['mem_a', 'mem_b'])], model: MODEL, rules: [], missed: [], scanStartedAt: 7 }
  const raw = (result: unknown) => ({ key: 'k', checkedAt: 1, members: [[A, 'fa'], [B, 'fb']] as Array<readonly [string, string]>, result })

  it('新格式的行读得出：发现、模型上下文、带出和被挤掉的规则清单、体检开始时刻都原样带出', () => {
    const rows = findingsRows([raw(conclusion)])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.result).toEqual(conclusion)
  })

  it('旧格式的行（结论是发现的数组）当没有', () => {
    expect(findingsRows([raw([conflict(['mem_a', 'mem_b'])])])).toEqual([])
    expect(findingsRows([raw([])])).toEqual([])
  })

  it('新格式的行过不了旧版本的校验（旧版本要求结论是发现的数组）：降级后旧版本也当没有', () => {
    const oldCheck = z.array(findingSchema)
    expect(oldCheck.safeParse(raw(conclusion).result).success).toBe(false)
    expect(oldCheck.safeParse({ findings: [], model: MODEL, rules: [], missed: [], scanStartedAt: 1 }).success).toBe(false)
  })

  it('缺模型上下文、缺规则清单、缺被挤掉的清单、缺体检开始时刻、规则条缺摘要、发现引用了行外的记忆 → 这一行不要', () => {
    const ok = { findings: [], model: MODEL, rules: [], missed: [], scanStartedAt: 1 }
    const { model: _m, ...noModel } = ok
    const { rules: _r, ...noRules } = ok
    const { missed: _x, ...noMissed } = ok
    const { scanStartedAt: _s, ...noStart } = ok
    const bad = [
      noModel, noRules, noMissed, noStart,
      { ...ok, model: { ...MODEL, promptVersion: '9' } },
      { ...ok, scanStartedAt: '1' },
      { ...ok, rules: [{ layer: 'global', file: 'AGENTS.md', ruleId: 'r' }] },
      { ...ok, missed: [{ layer: 'global', file: 'AGENTS.md', ruleId: 'r' }] },
      { ...ok, findings: [conflict(['mem_a', 'mem_elsewhere'])] },
    ]
    for (const result of bad) expect(findingsRows([raw(result)]), JSON.stringify(result)).toEqual([])
  })

  it('被挤掉的规则清单：路由装包时取自没装下的（必带和其余），形状同带出的清单；全带装法装不下的不记', () => {
    const files = instructionFixture(`统一用 pnpm\n\n${'巨'.repeat(22_000)} yarn`)
    const rules = compatRules(files)
    expect(rowRules(rules).map(r => r.ruleId)).toEqual([files.files[0]!.rules[0]!.ruleId])
    expect(missedRules(rules, true)).toEqual([rowRule({ id: 'R2', source: files.files[0]!, rule: files.files[0]!.rules[1]! })])
    // 全带装法的「没装下」是链在截断点之后的全部规则，和同批其他成员无关，不算被同批挤掉
    expect(missedRules(rules, false)).toEqual([])
    expect(missedRules(compatRules({ kind: 'none' }), true)).toEqual([])
  })

  it('规则清单：每条存层、文件、规则的内容标识和摘要，不存整轮的顺序号', () => {
    const rules = rowRules(compatRules({ ...instructionFixture('统一用 pnpm\n\n缩进两格'), isTruncated: false }))
    expect(rules.map(r => Object.keys(r).sort())).toEqual([['digest', 'file', 'layer', 'ruleId'], ['digest', 'file', 'layer', 'ruleId']])
    expect(JSON.stringify(rules)).not.toMatch(/"R\d+"/)
    expect(rowRules(compatRules({ kind: 'none' }))).toEqual([])
    expect(rowRules(compatRules({ kind: 'unavailable', reason: 'x' }))).toEqual([])
  })

  it('规则摘要：正文或标题路径变了就变；规则前面插一条（顺序号全变）不变；疑似凭据按遮盖后的文字算', () => {
    const rule = (text: string, headings: string[] = []) => ({ ruleId: 'r', text, headings })
    const base = ruleDigest(rule('统一用 pnpm', ['构建']))
    expect(ruleDigest(rule('统一用 yarn', ['构建']))).not.toBe(base)
    expect(ruleDigest(rule('统一用 pnpm', ['发布']))).not.toBe(base)
    const before = rowRules(compatRules({ ...instructionFixture('统一用 pnpm'), isTruncated: false }))
    const after = rowRules(compatRules({ ...instructionFixture('先插一条\n\n统一用 pnpm'), isTruncated: false }))
    expect(after.find(r => r.ruleId === before[0]!.ruleId)).toEqual(before[0])
    // 两个不同的密钥遮盖后文字一样，摘要也一样：摘要只认发给模型的文字
    expect(ruleDigest(rule('token sk-abcdefghijklmnopqrstuvwxyz0123456789'))).toBe(ruleDigest(rule('token sk-zyxwvutsrqponmlkjihgfedcba9876543210')))
  })

  it('模型上下文：提示词版本、提供方、模型、推理强度，拿不到的取空串', () => {
    expect(modelContext(9, { provider: 'p', model: 'm' })).toEqual({ promptVersion: 9, provider: 'p', model: 'm', reasoningEffort: '' })
  })
})

// —— 证据 ——

const W = '/w'
const PROJECT: Scope = { kind: 'workspace', workspacePath: W }
const g = (id: string) => copyKey({ scopeKey: 'global', memoryId: id })
const p = (id: string) => copyKey({ scopeKey: W, memoryId: id })
const GA = g('mem_a')
const GB = g('mem_b')
const GC = g('mem_c')
const GD = g('mem_d')

const PNPM: RuleRef = { layer: 'global', file: 'AGENTS.md', ruleId: 'r-pnpm' }
const INDENT: RuleRef = { layer: W, file: 'AGENTS.md', ruleId: 'r-indent' }
const carried = (ref: RuleRef, digest = 'd1'): RowRule => ({ ...ref, digest })

/** 一行：成员按 [副本, 指纹]；默认模型上下文是现在的、没有发现、没有带出和挤掉的规则，体检开始时刻等于检查时刻（一行一次体检）。 */
function row(key: string, checkedAt: number, members: Array<[string, string]>, opts: Partial<RowConclusion> = {}): FindingsRow {
  return { key, checkedAt, members, result: { findings: [], model: MODEL, rules: [], missed: [], scanStartedAt: checkedAt, ...opts } }
}

/** 每份副本能带的规则（应带取同一份）。 */
const fits = (entries: Array<[string, RuleRef[]]>): Map<string, Carry> => new Map(entries.map(([copy, fit]) => [copy, { due: fit, fit }]))

/** 一轮的证据输入：四条全局记忆现在的指纹是 a1、b1、c1、d1，默认都不用带规则；两条规则现在的摘要是 d1。 */
function input(rows: FindingsRow[], over: Partial<EvidenceInput> = {}): EvidenceInput {
  const current = over.current ?? new Map([[GA, 'a1'], [GB, 'b1'], [GC, 'c1'], [GD, 'd1']])
  return {
    rows, model: MODEL, recheckBefore: 0, current,
    carry: fits([...current.keys()].map(copy => [copy, []])),
    rules: new Map([[ruleKey(PNPM), 'd1'], [ruleKey(INDENT), 'd1']]),
    ...over,
  }
}

const ruleFinding = (id: string, scope: string, t: RuleRef): Finding => ({
  type: 'conflict', layer: 'semantic', severity: 'warning', memoryIds: [id], memoryScope: scope, summary: '和规则矛盾', suggestedAction: '处理',
  baselineRef: `${t.file}：规则`, baselineTarget: { ...t },
})

describe('有效行', () => {
  it('模型上下文和现在一致、检查时刻不早于全部重查水位 → 有效；水位之前的、换了提示词版本、提供方、模型、推理强度的 → 无效', () => {
    const r = row('k', 100, [[GA, 'a1']])
    expect(isValidRow(r, MODEL, 100)).toBe(true)
    expect(isValidRow(r, MODEL, 101)).toBe(false)
    for (const model of [{ ...MODEL, promptVersion: MODEL.promptVersion + 1 }, { ...MODEL, provider: 'q' }, { ...MODEL, model: 'n' }, { ...MODEL, reasoningEffort: 'low' }]) {
      expect(isValidRow(r, model, 0), JSON.stringify(model)).toBe(false)
    }
  })

  it('证据只取有效行，从新到旧排：检查时刻相同时次序也固定', () => {
    const rows = [row('k1', 5, [[GA, 'a1']]), row('k3', 9, [[GA, 'a1']]), row('k2', 9, [[GA, 'a1']]), row('old', 1, [[GA, 'a1']])]
    expect(evidenceOf(input(rows, { recheckBefore: 2 })).valid.map(r => r.key)).toEqual(['k3', 'k2', 'k1'])
    expect(evidenceOf(input(rows.toReversed(), { recheckBefore: 2 })).valid.map(r => r.key)).toEqual(['k3', 'k2', 'k1'])
  })
})

describe('两条记忆比过没有', () => {
  it('一个有效行同时含两条、指纹都是现在的 → 比过；同一行里第三条变了不影响', () => {
    const ev = evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1'], [GC, 'c0']])]))
    expect(ev.pairChecked(GA, GB)?.key).toBe('k')
    expect(ev.pairChecked(GB, GA)?.key).toBe('k')
  })

  it('其中一条的指纹变了、两条只分别在不同的行里、行无效（水位之前、换了模型） → 没比过', () => {
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b0']])])).pairChecked(GA, GB)).toBeUndefined()
    expect(evidenceOf(input([row('k1', 1, [[GA, 'a1'], [GC, 'c1']]), row('k2', 1, [[GB, 'b1'], [GC, 'c1']])])).pairChecked(GA, GB)).toBeUndefined()
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1']])], { recheckBefore: 2 })).pairChecked(GA, GB)).toBeUndefined()
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1']], { model: { ...MODEL, model: 'n' } })])).pairChecked(GA, GB)).toBeUndefined()
  })

  it('有几行能证明时给最新的那一行；删了的记忆（不在这一轮里）没比过', () => {
    const ev = evidenceOf(input([row('old', 1, [[GA, 'a1'], [GB, 'b1']]), row('new', 7, [[GA, 'a1'], [GB, 'b1']])]))
    expect(ev.pairChecked(GA, GB)?.key).toBe('new')
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [g('mem_gone'), 'x']])])).pairChecked(GA, g('mem_gone'))).toBeUndefined()
  })
})

describe('一条记忆自身查过没有', () => {
  it('有效行含它、指纹没变、它能带的规则都在行的清单里且摘要没变 → 查过；能带的为空时只看成员', () => {
    const rows = [row('k', 1, [[GA, 'a1'], [GB, 'b1']], { rules: [carried(PNPM)] })]
    const ev = evidenceOf(input(rows, { carry: fits([[GA, [PNPM]], [GB, []]]) }))
    expect(ev.selfChecked(GA)?.key).toBe('k')
    expect(ev.selfChecked(GB)?.key).toBe('k')
  })

  it('能带的规则这一批被挤掉了（行里记为被挤掉、摘要没变）→ 照样算查过；被挤掉的那条摘要变了 → 没查过', () => {
    const rows = [row('k', 1, [[GA, 'a1']], { rules: [carried(PNPM)], missed: [carried(INDENT)] })]
    const carry = fits([[GA, [PNPM, INDENT]]])
    expect(evidenceOf(input(rows, { carry })).selfChecked(GA)?.key).toBe('k')
    expect(evidenceOf(input(rows, { carry, rules: new Map([[ruleKey(PNPM), 'd1'], [ruleKey(INDENT), 'd2']]) })).selfChecked(GA)).toBeUndefined()
  })

  it('规则摘要变了、能带的规则不在清单里、指纹变了、行无效 → 没查过', () => {
    const rows = [row('k', 1, [[GA, 'a1'], [GB, 'b0']], { rules: [carried(PNPM)] })]
    const carry = fits([[GA, [PNPM]], [GB, []]])
    expect(evidenceOf(input(rows, { carry, rules: new Map([[ruleKey(PNPM), 'd2']]) })).selfChecked(GA)).toBeUndefined()
    expect(evidenceOf(input(rows, { carry: fits([[GA, [PNPM, INDENT]]]) })).selfChecked(GA)).toBeUndefined()
    expect(evidenceOf(input(rows, { carry })).selfChecked(GB)).toBeUndefined()
    expect(evidenceOf(input(rows, { carry, recheckBefore: 5 })).selfChecked(GA)).toBeUndefined()
  })

  it('应带比能带多（单条装不下的规则）：行里带出了能带的那几条就算查过，不要求应带的全带', () => {
    const rows = [row('k', 1, [[GA, 'a1']], { rules: [carried(PNPM)] })]
    const carry = new Map<string, Carry>([[GA, { due: [PNPM, INDENT], fit: [PNPM] }]])
    expect(evidenceOf(input(rows, { carry })).selfChecked(GA)?.key).toBe('k')
  })

  it('一条记忆分在两行里、每行只带了它一部分规则：哪一行都不算它查全了', () => {
    const rows = [row('k1', 1, [[GA, 'a1']], { rules: [carried(PNPM)] }), row('k2', 2, [[GA, 'a1']], { rules: [carried(INDENT)] })]
    expect(evidenceOf(input(rows, { carry: fits([[GA, [PNPM, INDENT]]]) })).selfChecked(GA)).toBeUndefined()
  })
})

describe('每份副本的应带、能带', () => {
  /** 和测试主题都不沾边的填充规则：每条约 1200 字节，二十条就超过路由阈值。 */
  const filler = (count: number) => Array.from({ length: count }, (_, i) => `${'〇'.repeat(400)}${String.fromCharCode(0x4e00 + i)}`).join('\n\n')
  const mem = (id: string, content: string, extra: Partial<MemoryRecord> = {}) => record({ id, name: id, summary: '', content, ...extra })
  const HUGE = `${'巨'.repeat(22_000)} yarn`
  const ids = (refs: readonly RuleRef[]) => refs.map(r => r.ruleId)
  function carryOf(files: Parameters<typeof rulesToCarry>[0]['files'], records: MemoryRecord[], opts: { scope?: Scope; isRouteAllowed?: boolean; entries?: PendingDecision[] | undefined } = {}) {
    return rulesToCarry({
      files, scope: opts.scope ?? { kind: 'global' }, records, isRouteAllowed: opts.isRouteAllowed ?? true,
      entries: 'entries' in opts ? opts.entries : [], history: [], current: new Map(records.map(r => [memberCopyKey(r), scanLineFingerprint(r)])),
    })
  }

  it('规则少（不路由）：应带和能带都是全部可外发的规则', () => {
    const a = mem('a', '随便')
    const files = layeredInstructions([{ layer: 'global', text: '统一用 pnpm\n\n缩进两格' }])
    expect(carryOf(files, [a]).get(memberCopyKey(a))).toEqual({ due: rowRules(compatRules(files)).map(({ digest: _, ...r }) => r), fit: rowRules(compatRules(files)).map(({ digest: _, ...r }) => r) })
  })

  it('不路由时（全部重查没做完、账本读不全）：应带是全部可外发的规则，能带是全带装法带出的那些', () => {
    const a = mem('a', 'pnpm')
    const files = layeredInstructions([{ layer: 'global', text: `统一用 pnpm\n\n${HUGE}\n\n${filler(20)}` }])
    const all = files.files[0]!.rules.map(r => r.ruleId)
    for (const opts of [{ isRouteAllowed: false }, { entries: undefined }]) {
      const c = carryOf(files, [a], opts).get(memberCopyKey(a))!
      expect(ids(c.due), JSON.stringify(opts)).toEqual(all)
      expect(ids(c.fit), JSON.stringify(opts)).toEqual([ruleId('统一用 pnpm')])
    }
  })

  it('路由时：应带是入选加必带的，能带是这条记忆单独装包在上限内装得出的', () => {
    const a = mem('a', 'pnpm')
    const b = mem('b', 'yarn')
    const files = layeredInstructions([{ layer: 'global', text: `统一用 pnpm\n\n${HUGE}\n\n${filler(20)}` }])
    const carry = carryOf(files, [a, b])
    expect(carry.get(memberCopyKey(a))).toEqual({ due: [{ layer: 'global', file: 'AGENTS.md', ruleId: ruleId('统一用 pnpm') }], fit: [{ layer: 'global', file: 'AGENTS.md', ruleId: ruleId('统一用 pnpm') }] })
    // 单条超过上限：应带有它，能带没有
    expect(ids(carry.get(memberCopyKey(b))!.due)).toEqual([ruleId(HUGE)])
    expect(carry.get(memberCopyKey(b))!.fit).toEqual([])
  })

  it('路由时必带的三条大规则单独装只装得下两条：应带三条，能带两条', () => {
    const big = (n: string) => `${n}${'巨'.repeat(10_000)}`
    const b = mem('b', '无关')
    const files = layeredInstructions([{ layer: 'global', text: [big('一'), big('二'), big('三'), filler(1)].join('\n\n') }])
    const entries = ['一', '二', '三'].map(n => ({
      id: `pd_${n}`, kind: 'rule-conflict', memoryIds: ['b'], workspaces: ['global'], summary: '矛盾', baselineRef: big(n),
      baselineTarget: { layer: 'global', file: 'AGENTS.md', ruleId: ruleId(big(n)) }, createdAt: 1, updatedAt: 1,
    }) as unknown as PendingDecision)
    const c = carryOf(files, [b], { entries }).get(memberCopyKey(b))!
    expect(ids(c.due)).toEqual([big('一'), big('二'), big('三')].map(ruleId))
    expect(ids(c.fit)).toEqual([big('一'), big('二')].map(ruleId))
  })

  it('项目轮里的全局记忆只算本项目层的规则，两种带法都是；本项目记忆两层都算', () => {
    const gm = mem('g', 'pnpm 缩进')
    const wm = mem('w', 'pnpm 缩进', { scope: 'workspace', workspacePath: W })
    const small = layeredInstructions([{ layer: 'global', text: '统一用 pnpm' }, { layer: W, text: '缩进两格' }])
    const routed = layeredInstructions([{ layer: 'global', text: `统一用 pnpm\n\n${filler(20)}` }, { layer: W, text: '缩进两格' }])
    for (const files of [small, routed]) {
      const carry = carryOf(files, [gm, wm], { scope: PROJECT })
      expect(carry.get(memberCopyKey(gm))!.due.every(r => r.layer === W)).toBe(true)
      expect(carry.get(memberCopyKey(gm))!.fit.every(r => r.layer === W)).toBe(true)
      expect(ids(carry.get(memberCopyKey(gm))!.fit)).toContain(ruleId('缩进两格'))
      expect(ids(carry.get(memberCopyKey(wm))!.fit)).toEqual(expect.arrayContaining([ruleId('统一用 pnpm'), ruleId('缩进两格')]))
    }
  })

  it('没有指令文件、层取不到：应带能带都为空', () => {
    const a = mem('a', '随便')
    expect(carryOf({ kind: 'none' }, [a]).get(memberCopyKey(a))).toEqual({ due: [], fit: [] })
    expect(carryOf({ kind: 'unavailable', reason: 'x' }, [a]).get(memberCopyKey(a))).toEqual({ due: [], fit: [] })
  })
})

describe('现行发现', () => {
  const pairFinding = conflict(['mem_a', 'mem_b'])

  it('有效行里的发现，引用的记忆指纹都没变 → 现行；同一行第三条变了不影响', () => {
    const ev = evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1'], [GC, 'c0']], { findings: [pairFinding] })]))
    expect(ev.findings()).toEqual([pairFinding])
  })

  it('引用的一条指纹变了、行无效（水位之前、换了模型）→ 不算现行', () => {
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b0']], { findings: [pairFinding] })])).findings()).toEqual([])
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding] })], { recheckBefore: 2 })).findings()).toEqual([])
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding], model: { ...MODEL, provider: 'q' } })])).findings()).toEqual([])
  })

  it('更晚一次体检的有效行重新查过同一组记忆（没再报）→ 旧发现不算现行；更晚的行只含其中一条、或指纹对不上，旧发现照旧', () => {
    const old = row('old', 1, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding] })
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1'], [GB, 'b1'], [GC, 'c1']])])).findings()).toEqual([])
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1'], [GC, 'c1']])])).findings()).toEqual([pairFinding])
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1'], [GB, 'b0']])])).findings()).toEqual([pairFinding])
    // 更晚的行无效（换了模型）不算重查过
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1'], [GB, 'b1']], { model: { ...MODEL, model: 'n' } })])).findings()).toEqual([pairFinding])
  })

  it('更旧的行没报、更新的行报了 → 新发现是现行的：更旧的行取代不了更新的', () => {
    const fresh = row('new', 2, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding] })
    expect(evidenceOf(input([row('old', 1, [[GA, 'a1'], [GB, 'b1']]), fresh])).findings()).toEqual([pairFinding])
  })

  it('同一次体检里两批说法不一：一批报了、一批（检查时刻更晚或相同）没报，发现留着', () => {
    for (const later of [5, 3]) {
      const reported = row('k1', 3, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding], scanStartedAt: 1 })
      const silent = row('k2', later, [[GA, 'a1'], [GB, 'b1'], [GC, 'c1']], { scanStartedAt: 1 })
      expect(evidenceOf(input([reported, silent])).findings(), String(later)).toEqual([pairFinding])
      expect(evidenceOf(input([silent, reported])).findings(), String(later)).toEqual([pairFinding])
    }
  })

  it('检查时刻相同但属于不同的体检：按体检开始时刻认谁更晚，取代方向不随键和输入顺序变', () => {
    const reportedEarly = row('z', 3, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding], scanStartedAt: 1 })
    const silentLate = row('a', 3, [[GA, 'a1'], [GB, 'b1']], { scanStartedAt: 2 })
    expect(evidenceOf(input([reportedEarly, silentLate])).findings()).toEqual([])
    expect(evidenceOf(input([silentLate, reportedEarly])).findings()).toEqual([])
    const reportedLate = row('a', 3, [[GA, 'a1'], [GB, 'b1']], { findings: [pairFinding], scanStartedAt: 2 })
    const silentEarly = row('z', 3, [[GA, 'a1'], [GB, 'b1']], { scanStartedAt: 1 })
    expect(evidenceOf(input([reportedLate, silentEarly])).findings()).toEqual([pairFinding])
  })

  it('对规则的发现：规则还在、摘要没变才算现行；规则删了、摘要变了、那一行没带出这条规则 → 不算', () => {
    const f = ruleFinding('mem_a', 'global', PNPM)
    const base = row('k', 1, [[GA, 'a1']], { findings: [f], rules: [carried(PNPM)] })
    expect(evidenceOf(input([base])).findings()).toEqual([f])
    expect(evidenceOf(input([base], { rules: new Map() })).findings()).toEqual([])
    expect(evidenceOf(input([base], { rules: new Map([[ruleKey(PNPM), 'd2']]) })).findings()).toEqual([])
    expect(evidenceOf(input([row('k', 1, [[GA, 'a1']], { findings: [f], rules: [carried(INDENT)] })])).findings()).toEqual([])
  })

  it('对规则的发现：更晚的行含这条记忆、但没带出那条规则（含被挤掉）→ 照旧现行；带出了 → 被取代', () => {
    const f = ruleFinding('mem_a', 'global', PNPM)
    const old = row('old', 1, [[GA, 'a1']], { findings: [f], rules: [carried(PNPM)] })
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1']], { rules: [carried(INDENT)] })])).findings()).toEqual([f])
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1']], { missed: [carried(PNPM)] })])).findings()).toEqual([f])
    expect(evidenceOf(input([old, row('new', 2, [[GA, 'a1']], { rules: [carried(PNPM)] })])).findings()).toEqual([])
  })

  it('对规则的发现按记忆作用域认副本：项目轮里同一 id 的全局副本和项目副本，只看发现说的那一份', () => {
    const f = ruleFinding('mem_x', W, INDENT)
    const current = new Map([[g('mem_x'), 'g1'], [p('mem_x'), 'w1']])
    const rows = [row('k', 1, [[g('mem_x'), 'g1'], [p('mem_x'), 'w0']], { findings: [f], rules: [carried(INDENT)] })]
    expect(evidenceOf(input(rows, { current })).findings()).toEqual([])
  })
})

describe('一行还有没有用', () => {
  it('能证明这一轮候选组合比过、或在用记忆自身查过的最新一行留着；什么都证明不了、全部被更新的行证明了的不留', () => {
    const rows = [
      row('old', 1, [[GA, 'a1'], [GB, 'b1']]),
      row('new', 2, [[GA, 'a1'], [GB, 'b1']]),
      row('stale', 3, [[GA, 'a0'], [GB, 'b0']]),
      row('pre-watermark', 0, [[GC, 'c1'], [GD, 'd1']]),
    ]
    const ev = evidenceOf(input(rows, { recheckBefore: 1, current: new Map([[GA, 'a1'], [GB, 'b1']]) }))
    expect([...ev.rowsInUse({ pairs: [[GA, GB]] })].sort()).toEqual(['new'])
  })

  it('顺带同屏的非候选组合不算：一行只剩非候选的组合没被别的行证明，自身检查都有更新的行，这一行不留', () => {
    const rows = [
      row('wide', 1, [[GA, 'a1'], [GB, 'b1'], [GC, 'c1']]),
      row('a-b', 2, [[GA, 'a1'], [GB, 'b1']]),
      row('c', 2, [[GC, 'c1']]),
    ]
    const ev = evidenceOf(input(rows, { current: new Map([[GA, 'a1'], [GB, 'b1'], [GC, 'c1']]) }))
    // 候选只有 a-b；a-c、b-c 只是顺带同屏
    expect([...ev.rowsInUse({ pairs: [[GA, GB]] })].sort()).toEqual(['a-b', 'c'])
    // a-c 是候选时，只有 wide 证明它
    expect([...ev.rowsInUse({ pairs: [[GA, GB], [GA, GC]] })].sort()).toEqual(['a-b', 'c', 'wide'])
  })

  it('自身检查按能带的规则算：更新的行没带出那条规则，旧行仍是这条记忆自身查过的证据', () => {
    const rows = [row('full', 1, [[GA, 'a1']], { rules: [carried(PNPM)] }), row('partial', 2, [[GA, 'a1']])]
    const current = new Map([[GA, 'a1']])
    expect([...evidenceOf(input(rows, { current, carry: fits([[GA, [PNPM]]]) })).rowsInUse({ pairs: [] })]).toEqual(['full'])
    expect([...evidenceOf(input(rows, { current })).rowsInUse({ pairs: [] })]).toEqual(['partial'])
  })

  it('当了现行发现来源的行留着：规则不在能带里、自身检查已有更新的行证明，旧行里那条对规则的发现仍现行', () => {
    const f = ruleFinding('mem_a', 'global', PNPM)
    const rows = [row('old', 1, [[GA, 'a1']], { findings: [f], rules: [carried(PNPM)] }), row('new', 2, [[GA, 'a1']])]
    const ev = evidenceOf(input(rows, { current: new Map([[GA, 'a1']]) }))
    expect(ev.findings()).toEqual([f])
    expect([...ev.rowsInUse({ pairs: [] })].sort()).toEqual(['new', 'old'])
  })
})

describe('按有效行查一起检查过', () => {
  it('有效、可靠的行含这份副本且指纹没变、带出了这条规则且摘要没变 → 给出那一行', () => {
    const rows = [row('k', 1, [[GA, 'a1']], { rules: [carried(PNPM)] })]
    expect(evidenceOf(input(rows)).checkedTogether(GA, PNPM, () => true)?.key).toBe('k')
  })

  it('指纹变了、摘要变了、规则不在了、没带出（含被挤掉）、行不可靠、行无效 → 没有', () => {
    const rows = [row('k', 1, [[GA, 'a1'], [GB, 'b0']], { rules: [carried(PNPM)], missed: [carried(INDENT)] })]
    expect(evidenceOf(input(rows)).checkedTogether(GB, PNPM, () => true)).toBeUndefined()
    expect(evidenceOf(input(rows, { rules: new Map([[ruleKey(PNPM), 'd2']]) })).checkedTogether(GA, PNPM, () => true)).toBeUndefined()
    expect(evidenceOf(input(rows, { rules: new Map() })).checkedTogether(GA, PNPM, () => true)).toBeUndefined()
    expect(evidenceOf(input(rows)).checkedTogether(GA, INDENT, () => true)).toBeUndefined()
    expect(evidenceOf(input(rows)).checkedTogether(GA, PNPM, () => false)).toBeUndefined()
    expect(evidenceOf(input(rows, { recheckBefore: 2 })).checkedTogether(GA, PNPM, () => true)).toBeUndefined()
  })
})

describe('现在的规则摘要', () => {
  it('只取读全、没被去重的文件里的规则，摘要和写进行里的一致', () => {
    const files = layeredInstructions([
      { layer: 'global', text: '统一用 pnpm' },
      { layer: W, text: '缩进两格' },
      { layer: W, file: 'CLAUDE.md', text: '缩进两格', keeper: 'AGENTS.md' },
      { layer: W, file: 'OTHER.md', text: '读不出', read: 'unread' },
    ])
    const digests = currentRuleDigests(files)
    expect([...digests.keys()]).toEqual(rowRules(compatRules(files)).map(ruleKey))
    expect([...digests.values()]).toEqual(rowRules(compatRules(files)).map(r => r.digest))
    expect(currentRuleDigests({ kind: 'none' }).size).toBe(0)
  })
})
