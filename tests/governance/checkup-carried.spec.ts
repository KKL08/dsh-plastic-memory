import { describe, expect, it } from 'vitest'
import { copyKey } from '../../src/governance/changeset.ts'
import { carriedFindings, type FindingsRow } from '../../src/governance/checkup-plan.ts'
import type { Finding } from '../../src/governance/schema.ts'

const copy = (id: string) => copyKey({ scopeKey: 'global', memoryId: id })
const conflict = (a: string, b: string): Finding => ({ type: 'conflict', layer: 'semantic', severity: 'warning', memoryIds: [a, b], summary: `${a} 和 ${b} 说法矛盾`, suggestedAction: '裁决' })
const oldRow = {
  key: 'old-model-batch', checkedAt: 100,
  members: [[copy('a'), 'fa'], [copy('b'), 'fb'], [copy('c'), 'fc']],
  result: { findings: [conflict('a', 'b'), conflict('a', 'c'), conflict('b', 'c')], model: { promptVersion: 1, provider: 'p', model: 'old', effort: null }, rules: [], missed: [], scanStartedAt: 90 },
} as unknown as FindingsRow
const current = new Map([[copy('a'), 'fa'], [copy('b'), 'fb'], [copy('c'), 'fc']])

describe('沿用旧行的发现', () => {
  it('这次已把同组记忆放在一批里查过：旧行里关于它们的发现不再沿用，没查到的那组照旧沿用', () => {
    const carried = carriedFindings({
      rows: [oldRow], currentKeys: new Set(), recheckBefore: 0,
      currentOf: c => current.get(c),
      isRulePending: () => false,
      // 换了模型、上限停在必查档：这次只发成了 [b, c] 一批，没报问题；b、c 各自还挂着没比完的必带组合
      unresolved: new Set([copy('a'), copy('b'), copy('c')]),
      checkedNow: [[[copy('b'), 'fb'], [copy('c'), 'fc']]],
    })
    expect(carried.map(f => f.memoryIds.join('+')).sort()).toEqual(['a+b', 'a+c'])
  })
})
