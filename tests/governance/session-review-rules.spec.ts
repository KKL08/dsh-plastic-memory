import { describe, expect, it } from 'vitest'
import { reviewDraftSchema, reviewReportItemSchema } from '../../src/governance/schema.ts'
import { conclusionKey, conclusionOf, findSameConclusion, nextMarkSeq } from '../../src/governance/session-review.ts'

// 结论身份和水位的纯规则

describe('结论身份', () => {
  const long = '甲'.repeat(600)
  const of = (content: string, seqs = [1]) => conclusionOf({ key: conclusionKey({ scopeKey: '/proj/a', sessionId: 's1', seqs, content }), seqs, through: 1, content, state: 'committed', gen: 1 })

  it('按完整正文比：前 500 字相同、后面不同的两条不算同一个结论', () => {
    const a = of(`${long}乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙乙`)
    const content = `${long}丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙丙`
    const probe = { key: conclusionKey({ scopeKey: '/proj/a', sessionId: 's1', seqs: [1], content }), seqs: [1], content }
    expect(a.text.length).toBeGreaterThan(500)
    expect(findSameConclusion([a], probe, 1)).toBeUndefined()
  })

  it('依据序号集合不同的不算同一个结论；别的开关代次的不算', () => {
    const a = of('用户要求提交信息一律用英文写。')
    expect(findSameConclusion([a], { key: 'x', seqs: [1, 3], content: '用户要求提交信息一律用英文写。' }, 1)).toBeUndefined()
    expect(findSameConclusion([a], { key: a.key, seqs: [1], content: '用户要求提交信息一律用英文写。' }, 2)).toBeUndefined()
    expect(findSameConclusion([a], { key: a.key, seqs: [1], content: '用户要求提交信息一律用英文写。' }, 1)).toBe(a)
  })
})

describe('水位', () => {
  it('没有延后的推到批次终点；有延后的停在最早那条之前；推不动时不推', () => {
    expect(nextMarkSeq({ end: 9, from: 2, deferred: [] })).toBe(9)
    expect(nextMarkSeq({ end: 9, from: 2, deferred: [7, 5] })).toBe(4)
    expect(nextMarkSeq({ end: 9, from: 2, deferred: [2] })).toBeUndefined()
  })
})

it('新建稿可另带更新或补回历史的依据，报告保留动作、重要标记和跳过原因', () => {
  const base = { type: 'decision', name: '保留期', summary: '保留期限', content: '保留十五天', tags: [], evidence: [], range: [1, 2], adopt: { kind: 'create' } }
  const recover = { memoryId: 'mem_a', scopeKey: '/project', before: { digest: '原文摘要值', to: 10 } }
  const update = { ...recover, change: 'correct', content: '保留十四天', summary: '期限', name: '天数', previous: '十五天', reason: '口误' }
  for (const draft of [{ ...base, update }, { ...base, recover }]) expect(reviewDraftSchema.parse(draft)).toEqual(draft)
  const item = { id: 'i', sessionId: 's', kind: 'stated', excerpts: [] }
  for (const detail of [{ action: 'updated', isImportant: true }, { action: 'recovered' }, { action: 'skipped', reason: 'older-than-update' }]) {
    expect(reviewReportItemSchema.parse({ ...item, ...detail })).toEqual({ ...item, ...detail })
  }
})
