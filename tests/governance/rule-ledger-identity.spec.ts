import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, conflictFingerprint, isConflictOpen, verticalOwner, verticalPairKey } from '../../src/governance/decisions.ts'
import { pendingDecisionSchema, resolveVerdictsOf, verdictLoser, type BaselineTarget, type PendingDecision } from '../../src/governance/schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

const W = '/work/w'
const target = (ruleId: string, layer = 'global', file = 'AGENTS.md'): BaselineTarget => ({ layer, file, ruleId, path: layer === 'global' ? `/home/u/.dsh/${file}` : `${layer}/${file}` })
const store = () => new PendingDecisionsStore(new InMemoryKvTable<PendingDecision>())

/** 一条对规则条的挂账输入：记忆副本记在 label，对着 t。 */
function ruleInput(id: string, label: string, t: BaselineTarget, kind: 'rule-conflict' | 'rule-exception' = 'rule-conflict', fingerprint = 'fp') {
  return { kind, memoryIds: [id], workspaces: [label], baselineTarget: t, baselineRef: `${t.file}：规则`, summary: '不一致', fingerprint, memberScanFingerprints: { [`${label}|${id}`]: 'scan' } }
}

describe('对规则条的条目按「记忆副本 + 层 + 文件 + 规则」认', () => {
  it('同一条记忆对不同规则、不同层各挂一条，互不覆盖', async () => {
    const s = store()
    await s.upsert(ruleInput('m', 'global', target('r1')), 1)
    await s.upsert(ruleInput('m', 'global', target('r2')), 1)
    await s.upsert(ruleInput('m', 'global', target('r1', W)), 1)
    await s.upsert(ruleInput('m', 'global', target('r1', '/work/x')), 1)
    expect(await s.list()).toHaveLength(4)
  })

  it('同 id 的全局副本和项目副本对同一条全局规则各挂一条', async () => {
    const s = store()
    await s.upsert(ruleInput('m', 'global', target('r1')), 1)
    await s.upsert(ruleInput('m', W, target('r1')), 2)
    expect((await s.list()).map(e => e.workspaces)).toEqual([['global'], [W]])
  })

  it('旧形状的纵向条目和对规则条的新条目互不合并', async () => {
    const s = store()
    await s.upsert({ memoryIds: ['m'], workspaces: ['global'], baselineRef: 'AGENTS.md', summary: '旧', fingerprint: 'old' }, 1)
    await s.upsert(ruleInput('m', 'global', target('r1')), 2)
    const all = await s.list()
    expect(all.map(e => e.kind ?? 'conflict')).toEqual(['conflict', 'rule-conflict'])
  })

  it('同一目标上冲突和例外互相改判只留一条', async () => {
    const s = store()
    const first = await s.upsert(ruleInput('m', 'global', target('r1')), 1)
    await s.upsert(ruleInput('m', 'global', target('r1'), 'rule-exception'), 2)
    expect((await s.list()).map(e => [e.id, e.kind])).toEqual([[first.entry.id, 'rule-exception']])
    await s.upsert(ruleInput('m', 'global', target('r1')), 3)
    expect((await s.list()).map(e => [e.id, e.kind])).toEqual([[first.entry.id, 'rule-conflict']])
  })

  it('裁成确实不冲突之后，同一目标改报成例外也不再挂账', async () => {
    const s = store()
    const r = await s.upsert(ruleInput('m', 'global', target('r1')), 1)
    await s.settle(r.entry.id, 'not-conflict', 2)
    const again = await s.upsert(ruleInput('m', 'global', target('r1'), 'rule-exception'), 3)
    expect(again.settled).toBe(true)
    expect(await s.list()).toEqual([])
  })

  it('旧形状条目的裁决不排除新条目，新条目的裁决也不排除旧形状的再报', async () => {
    const s = store()
    const old = await s.upsert({ memoryIds: ['m'], workspaces: ['global'], baselineRef: 'AGENTS.md', summary: '旧', fingerprint: 'fp', memberScanFingerprints: { 'global|m': 'scan' } }, 1)
    await s.settle(old.entry.id, 'not-conflict', 2)
    expect((await s.upsert(ruleInput('m', 'global', target('r1')), 3)).created).toBe(true)
    const fresh = (await s.list())[0]!
    await s.settle(fresh.id, 'not-conflict', 4)
    await s.remove(old.entry.id)
    expect((await s.upsert({ memoryIds: ['m'], workspaces: ['global'], baselineRef: 'AGENTS.md', summary: '旧', fingerprint: 'fp', memberScanFingerprints: { 'global|m': 'scan' } }, 5)).created).toBe(true)
  })

  it('再报只改了文件的绝对路径：身份不变，路径换成这次的', async () => {
    const s = store()
    const first = await s.upsert(ruleInput('m', W, target('r1', W)), 1)
    const moved = { ...target('r1', W), path: '/mnt/w/AGENTS.md' }
    const again = await s.upsert(ruleInput('m', W, moved), 2)
    expect(again.entry.id).toBe(first.entry.id)
    expect((await s.list()).map(e => e.baselineTarget)).toEqual([moved])
  })
})

describe('配对键和归属', () => {
  it('配对键分冲突族、副本和目标；冲突和例外同族', () => {
    const t = target('r1')
    const key = (kind: 'rule-conflict' | 'rule-exception', label: string, x = t) => verticalPairKey({ kind, memoryIds: ['m'], workspaces: [label], baselineTarget: x })
    expect(key('rule-conflict', 'global')).toBe(key('rule-exception', 'global'))
    expect(key('rule-conflict', 'global')).not.toBe(key('rule-conflict', W))
    expect(key('rule-conflict', 'global')).not.toBe(key('rule-conflict', 'global', target('r2')))
    expect(key('rule-conflict', 'global')).not.toBe(key('rule-conflict', 'global', target('r1', W)))
  })

  it('一格归项目的那一边，都是全局才归全局', () => {
    expect(verticalOwner('global', 'global')).toBe('global')
    expect(verticalOwner('global', W)).toBe(W)
    expect(verticalOwner(W, 'global')).toBe(W)
    expect(verticalOwner(W, W)).toBe(W)
  })
})

describe('种类和裁决', () => {
  it('对规则条的矛盾能裁除并成版本之外的冲突裁决，例外只能忽略', () => {
    expect(resolveVerdictsOf({ kind: 'rule-conflict' })).toEqual(['keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'exception'])
    expect(resolveVerdictsOf({ kind: 'rule-exception' })).toEqual(['dismiss'])
  })

  it('对规则条的矛盾裁 keep-right 删的是记忆，keep-left 谁都不删', () => {
    const e = { kind: 'rule-conflict' as const, memoryIds: ['m'], baselineRef: 'AGENTS.md：规则' }
    expect(verdictLoser(e, 'keep-right')).toBe('m')
    expect(verdictLoser(e, 'keep-left')).toBeUndefined()
    expect(verdictLoser({ ...e, kind: 'rule-exception' }, 'keep-right')).toBeUndefined()
  })
})

describe('账本条目接进来时校验对规则条的结构', () => {
  const good = { id: 'pd_1', kind: 'rule-conflict', memoryIds: ['m'], workspaces: [W], baselineRef: 'AGENTS.md：规则', baselineTarget: target('r1', W), summary: 's', firstSeenAt: 1 }
  it('结构完整的照读', () => {
    expect(pendingDecisionSchema.safeParse(good).success).toBe(true)
    expect(pendingDecisionSchema.safeParse({ ...good, workspaces: ['global'] }).success).toBe(true)
    expect(pendingDecisionSchema.safeParse({ ...good, kind: 'rule-exception', baselineTarget: target('r1') }).success).toBe(true)
  })

  it('缺目标、缺出处、成员数不对、作用域还原不了、跨两个项目、路径不是绝对路径，都按解析不了处理', () => {
    const { baselineTarget: _t, ...noTarget } = good
    const { baselineRef: _r, ...noRef } = good
    for (const bad of [
      noTarget, noRef,
      { ...good, memoryIds: ['m', 'n'], workspaces: [W, W] },
      { ...good, workspaces: [] },
      { ...good, workspaces: ['(未知)'] },
      { ...good, baselineTarget: target('r1', '/work/x') },
      { ...good, baselineTarget: { ...target('r1', W), path: 'AGENTS.md' } },
    ]) expect(pendingDecisionSchema.safeParse(bad).success).toBe(false)
  })
})

describe('发现是否仍开着', () => {
  const t = target('r1', W)
  const memory = record({ id: 'm', scope: 'global' })
  const finding = { type: 'conflict' as const, memoryIds: ['m'], baselineRef: 'x', baselineTarget: t, memoryScope: 'global' }
  const scope = { kind: 'workspace' as const, workspacePath: W }

  it('按副本和目标对上未决的同一格条目才算开着', () => {
    const entry = { kind: 'rule-conflict' as const, memoryIds: ['m'], workspaces: ['global'], baselineRef: 'y', baselineTarget: t }
    const byId = new Map([['m', memory]])
    expect(isConflictOpen([entry], scope, byId)(finding)).toBe(true)
    expect(isConflictOpen([{ ...entry, baselineTarget: target('r2', W) }], scope, byId)(finding)).toBe(false)
    expect(isConflictOpen([{ ...entry, baselineRef: undefined, baselineTarget: undefined, kind: 'conflict' as const }], scope, byId)(finding)).toBe(false)
  })

  it('发现声明的作用域和预读里那一份不一致时算不开着', () => {
    const entry = { kind: 'rule-conflict' as const, memoryIds: ['m'], workspaces: ['global'], baselineRef: 'y', baselineTarget: t }
    const projectCopy = new Map([['m', record({ id: 'm', scope: 'workspace', workspacePath: W })]])
    expect(isConflictOpen([entry], scope, projectCopy)(finding)).toBe(false)
    expect(isConflictOpen([entry], scope, new Map([['m', memory]]))({ ...finding, memoryScope: '(未知)' })).toBe(false)
  })

  it('冲突指纹只含记忆和规则号：规则文字以外的改动不改变它', () => {
    expect(conflictFingerprint([memory], ['r1'])).toBe(conflictFingerprint([memory], ['r1']))
    expect(conflictFingerprint([memory], ['r1'])).not.toBe(conflictFingerprint([memory], ['r2']))
  })
})
