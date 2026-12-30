import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { TIDY_TAGS_MAX } from '../../src/governance/dreams-tidy.ts'
import { recoveredAnchor } from '../../src/governance/drill-down.ts'
import { DREAMS_APPLY_MAX_OPS } from '../../src/tools/dreams-run.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { conclusionKey, conclusionOf } from '../../src/governance/session-review.ts'
import {
  advanceInvestigationCursor, countInvestigation, dreamSubmitSchema, investigationBudget, investigationChainUsage,
  investigationLimits, investigationTokenLimit, investigationPairs, issueRef, newInvestigationRefs, nextInvestigationBatch,
  readAllowance, setSourceState, submissionContent, unreachedClues, validateSubmission,
} from '../../src/governance/investigation.ts'
import type { DreamSubmit, InvestigationContext, InvestigationRefs } from '../../src/governance/investigation.ts'

const schema = dreamSubmitSchema(DREAMS_APPLY_MAX_OPS)
const reason = '按后来的说法'
const evidence = ['e1']
const cited = { source: 'stated', evidence, reason } as const
const text = { content: '测试库允许直接写', summary: '放开测试库' }
const create = { action: 'create', type: 'decision', name: '测试库', tags: ['测试'], ...text, ...cited } satisfies DreamSubmit['items'][number]
const correct = { action: 'correct', memory: 'm1', change: 'correct', ...text, ...cited } as const
const pair = { action: 'correct', finding: 'f1', newer: 'm2', change: 'correct', subject: '库', dimension: '权限', draft: text, evidence, reason } as const
const refine = { action: 'refine', memory: 'm1', add: '原因是测试数据可以重建', ...cited } as const
const past = { action: 'refine', memory: 'm1', past: { ...text, factTime: '2020-05' }, ...cited } as const
const corroborate = { action: 'corroborate', memory: 'm1', ...cited } as const
const keep = { action: 'keep', finding: 'f1', reason } as const
const promote = { action: 'suggest-promote', memory: 'm3', reason } as const
const merge = { action: 'suggest-merge', memories: ['m1', 'm2'], reason } as const
const plan = (...items: unknown[]) => ({ outcome: 'changes', note: '查完了', items })
const scopeKey = '/project'
const sessionId = 'chat'
const memory = (memoryId: string) => ({
  memoryId, scopeKey, fingerprint: '版本一', fullRead: true, content: '生产库只读',
  locked: false, held: false, hasCurrentSource: true,
})
const anchor = { sessionId, eventRange: [1, 4] as [number, number], at: 100 }
const message = { sessionId, seq: 2, at: 90, speaker: 'user', text: '测试库可以写', kind: 'user', memory: 'm1', source: 's1' } as const

function context(): InvestigationContext {
  let refs = newInvestigationRefs()
  for (const id of ['a', 'b', 'c']) refs = issueRef(refs, 'm', memory(id)).refs
  refs = issueRef(refs, 'f', { id: 'conflict', firstSeenAt: 10, memories: ['m1', 'm2'], conclusion: 'pair-key' }).refs
  refs = issueRef(refs, 'h', { sessionId, seq: 2 }).refs
  for (const m of ['m1', 'm2']) refs = issueRef(refs, 's', { memory: m, anchor, isContentAnchor: true, state: 'read' }).refs
  refs = issueRef(refs, 'e', message).refs
  refs = issueRef(refs, 'e', { ...message, sessionId: 'other', memory: 'm2', source: 's2' }).refs
  refs = issueRef(refs, 'e', { ...message, memory: undefined, source: undefined, seq: 5 }).refs
  return {
    refs, scopeKey, types: new Set(['decision']), reviewGen: 1, reviews: new Map(), undoneMerges: new Set(), history: [],
    quotaLeft: 3, changedIds: new Set(),
  }
}

function withMemory(overrides: Partial<ReturnType<typeof memory>>, ref = 'm1') {
  const ctx = context()
  return { ...ctx, refs: { ...ctx.refs, m: new Map(ctx.refs.m).set(ref, { ...ctx.refs.m.get(ref)!, ...overrides }) } }
}

function withSource(state: 'unread' | 'unavailable' | 'retry' | 'read', fromVersion?: string) {
  const { refs } = context()
  return { ...refs, s: new Map(refs.s).set('s2', { memory: 'm2', anchor: { ...anchor, fromVersion }, isContentAnchor: fromVersion === undefined, state }) }
}

const check = (input: unknown, ctx = context()) => validateSubmission(schema, input, ctx)
const rejected = (code: string, index = 0) => ({ ok: false, errors: [{ index, code }] })
const history = { memoryId: 'a', sessionId, seqs: [2, 3], isPending: false } as const
const marked = { mark: { seq: 3, time: 100, gen: 1 }, conclusions: [] }
const water = new Map([[sessionId, marked]])

describe('本场的编号和提交参数', () => {
  it('五类编号各从一开始，读到的消息只保留给出的那段，下场从空表开始', () => {
    const { refs } = context()
    expect(refs.m.get('m1')).toEqual(memory('a'))
    expect(refs.f.get('f1')?.memories).toEqual(['m1', 'm2'])
    expect(refs.h.get('h1')).toEqual({ sessionId, seq: 2 })
    expect(refs.s.get('s2')).toEqual({ memory: 'm2', anchor, isContentAnchor: true, state: 'read' })
    expect(refs.e.get('e1')).toEqual(message)
    expect(refs.e.get('e3')?.memory).toBeUndefined()
    const next = newInvestigationRefs()
    expect(issueRef(next, 'm', memory('b')).ref).toBe('m1')
    expect(next.m.size).toBe(0)
    expect(check(plan(create), { ...context(), refs: next })).toEqual(rejected('unknown-ref'))
  })

  it('同一副本从列表读到全文沿用编号，再搜到也不丢全文标记', () => {
    const listed = { ...memory('a'), fullRead: false }
    const first = issueRef(newInvestigationRefs(), 'm', listed)
    const read = issueRef(first.refs, 'm', memory('a'))
    const again = issueRef(read.refs, 'm', listed)
    expect(again.ref).toBe('m1')
    expect(again.refs.m.get('m1')?.fullRead).toBe(true)
    expect(first.refs.m.get('m1')?.fullRead).toBe(false)
    expect(issueRef(again.refs, 'm', { ...listed, scopeKey: 'global' }).ref).toBe('m2')
  })

  it('整份合格才返回计划，结论标签不影响执行', () => {
    const input: DreamSubmit = { outcome: 'no-change', note: '查'.repeat(500), items: [pair, promote, { ...create }] }
    expect(check(input)).toEqual({ ok: true, plan: input })
    expect(check({ outcome: 'incomplete', note: '', items: [] }).ok).toBe(true)
  })

  it.each([
    ['顶层路径', { ...plan(), path: '/home/a' }],
    ['条目范围', plan({ ...refine, scope: 'global' })],
    ['纠错稿强制开关', plan({ ...pair, draft: { ...text, force: true } })],
    ['历史版本指纹', plan({ ...past, past: { ...past.past, fingerprint: 'x' } })],
    ['新建指定编号', plan({ ...create, id: 'x' })],
    ['正文来源不明', plan({ ...create, source: 'other' })],
    ['缺少保留对象', plan({ action: 'keep', reason })],
    ['细化同时给两种改法', plan({ ...refine, past: past.past })],
    ['强制开关和空依据一起给', plan({ ...refine, evidence: [], force: true })],
    ['合并重复给同一条', plan({ ...merge, memories: ['m1', 'm1'] })],
    ['合并只有一条', plan({ ...merge, memories: ['m1'] })],
    ['结论过长', { ...plan(), note: '字'.repeat(501) }],
    ['新建四条', plan(create, create, create, create)],
    ['项目过多', plan(...Array(DREAMS_APPLY_MAX_OPS + 1).fill(keep))],
  ] as const)('%s时参数不合格，整份退回', (_, input) => {
    expect(schema.safeParse(input).success).toBe(false)
    expect(check(input)).toMatchObject({ ok: false, errors: [expect.objectContaining({ code: 'malformed' })] })
  })

  it('导出的参数表写明结论和新建项数的上限', () => {
    const fields = z.toJSONSchema(schema).properties!
    expect(fields.note).toMatchObject({ description: expect.stringContaining('500') })
    expect(fields.items).toMatchObject({ description: expect.stringMatching(/create.*3/) })
  })

  it.each([
    [{ ...plan(), note: '密'.repeat(501) }, 'note', '500'],
    [plan(create, create, create, create), 'items', '3'],
    [plan(...Array(DREAMS_APPLY_MAX_OPS + 1).fill(create)), 'items', String(DREAMS_APPLY_MAX_OPS)],
    [plan({ action: 'keep', reason }), 'items[0]', 'finding'],
    [plan({ ...refine, past: past.past }), 'items[0]', 'add'],
    [plan({ ...merge, memories: ['m1', 'm1'] }), 'items[0].memories', '不同'],
    [plan(promote, { ...pair, draft: { content: '秘密', force: '秘密' } }), 'items[1].draft.force', '字段'],
    [plan({ ...correct, source: '秘密' }), 'items[0].source', 'stated'],
    [plan({ ...create, tags: ['标签', { value: '秘密' }] }), 'items[0].tags[1]', '字符串'],
    [plan({ ...past, past: { ...past.past, factTime: 12345 } }), 'items[0].past.factTime', '字符串'],
    [plan({ ...pair, newer: 12345 }), 'items[0].newer', '字符串'],
    [plan({ ...create, '秘密': '秘密' }), 'items[0]', '字段'],
    [plan({ action: '秘密', reason }), 'items[0].action', '意图'],
  ] as const)('形状错误指出字段和改法且不回显内容（第 %# 例）', (input, path, hint) => {
    const result = check(input)
    if (result.ok) throw new Error('应退回')
    const [error] = result.errors
    expect(error.code).toBe('malformed')
    expect(error.detail).toContain(path)
    expect(error.detail).toContain(hint)
    expect(error.detail).not.toMatch(/秘密|密密|12345|按后来的说法/)
  })

  it('项数用调用方传的上限，新建三条正好通过', () => {
    expect(dreamSubmitSchema(1).safeParse(plan(keep, promote)).success).toBe(false)
    expect(schema.safeParse(plan(...Array(DREAMS_APPLY_MAX_OPS).fill(keep))).success).toBe(true)
    expect(check(plan(create, create, create)).ok).toBe(true)
  })
})

describe('逐项核对，整份退回', () => {
  const secret = 'access_token=' + 'x'.repeat(20)
  it.each([
    ['把命中当依据', { ...create, evidence: ['h1'] }, 'unknown-ref'],
    ['未发过的消息', { ...refine, evidence: ['e4'] }, 'unknown-ref'],
    ['未发过的发现', { ...keep, finding: 'f2' }, 'unknown-ref'],
    ['合并中有错号', { ...merge, memories: ['m1', 's1'] }, 'unknown-ref'],
    ['纠错对象不属于这一对', { ...correct, finding: 'f1', memory: 'm3' }, 'unknown-ref'],
    ['较新的一方不属于这一对', { ...pair, newer: 'm3' }, 'unknown-ref'],
    ['没给依据', { ...create, evidence: undefined }, 'evidence-missing'],
    ['单条纠错漏掉依据', { ...correct, evidence: undefined }, 'evidence-missing'],
    ['细化没有依据', { ...refine, evidence: [] }, 'evidence-missing'],
    ['空依据', { ...pair, evidence: [] }, 'evidence-missing'],
    ['一对发现引用搜索消息', { ...pair, evidence: ['e1', 'e3'] }, 'evidence-elsewhere'],
    ['整对纠错缺稿', { ...pair, draft: undefined }, 'text-unusable'],
    ['整对纠错名称折行后空白', { ...pair, draft: { ...text, name: ' \n ' } }, 'text-unusable'],
    ['单条纠错名称空白', { ...correct, name: ' ' }, 'text-unusable'],
    ['新建名称空白', { ...create, name: ' \n ' }, 'text-unusable'],
    ['类型不在项目里', { ...create, type: 'missing' }, 'text-unusable'],
    ['标签过多', { ...create, tags: Array(TIDY_TAGS_MAX + 1).fill('标签') }, 'text-unusable'],
    ['补回摘要折行后空白', { ...past, past: { ...past.past, summary: ' \n ' } }, 'text-unusable'],
    ['补回事实时间无效', { ...past, past: { ...past.past, factTime: '前天' } }, 'text-unusable'],
    ['名称夹带密钥', { ...create, name: secret }, 'has-secret'],
    ['摘要夹带密钥', { ...refine, summary: secret }, 'has-secret'],
    ['理由夹带密钥', { ...correct, reason: secret }, 'has-secret'],
    ['正文空白', { ...correct, content: ' ' }, 'text-unusable'],
    ['补充复制了整段原文', { ...refine, add: '说明：生产库只读，更新要审批' }, 'text-unusable'],
    ['补充和原文相同', { ...refine, add: ' 生产库只读' }, 'text-unusable'],
    ['纠错稿和旧的一方相同', { ...pair, draft: { content: '生产库只读' } }, 'text-unusable'],
    ['拼上原文后过长', { ...refine, add: '文'.repeat(2000) }, 'text-unusable'],
    ['补回稿里有遮盖占位', { ...past, past: { ...past.past, content: SECRET_MASK } }, 'text-unusable'],
    ['摘要过长', { ...create, summary: '文'.repeat(121) }, 'text-unusable'],
    ['事实时间不合法', { ...correct, factTime: '上周' }, 'text-unusable'],
    ['标签中夹着密钥', { ...create, tags: ['access_token=' + 'x'.repeat(20)] }, 'has-secret'],
    ['纠错稿中夹着密钥', { ...pair, draft: { content: 'secret=' + 'y'.repeat(20) } }, 'has-secret'],
  ] as const)('%s时退回并给出对应原因', (_, item, code) => {
    expect(check(plan(item))).toEqual(code === 'text-unusable'
      ? { ok: false, errors: [{ index: 0, code, detail: expect.stringMatching(/\S/) }] } : rejected(code))
  })

  it('状态变化无需纠错稿，新建的类型和标签数按当前项目及上限判', () => {
    expect(check(plan({ ...pair, change: 'state-change', draft: undefined })).ok).toBe(true)
    const item = { ...create, type: 'custom', tags: Array(TIDY_TAGS_MAX).fill('标签') }
    expect(check(plan(item), { ...context(), types: new Set(['custom']) }).ok).toBe(true)
  })

  it('一份里有多项不合格时标出各自位置，合格项也不返回', () => {
    expect(check(plan(promote, { ...create, evidence: [] }, { ...refine, memory: 'x' }))).toEqual({
      ok: false, errors: [{ index: 1, code: 'evidence-missing' }, { index: 2, code: 'unknown-ref' }],
    })
  })

  it.each([refine, correct, corroborate, create])('$action 的依据限同一会话，转述照样能交稿', item => {
    expect(check(plan({ ...item, evidence: ['e1', 'e2'] }))).toEqual(rejected('cross-session'))
    const input = plan({ ...item, source: 'inferred' })
    expect(check(input)).toEqual({ ok: true, plan: input })
  })

  it.each([keep, pair])('一对发现交 $action 要查完两边当前出处，暂时失败或只读历史都不算', item => {
    for (const refs of [withSource('unread'), withSource('retry'), withSource('read', 'v1')]) {
      expect(check(plan(item), { ...context(), refs })).toEqual(rejected('not-read'))
    }
    expect(check(plan(item), { ...context(), refs: withSource('unavailable') }).ok).toBe(true)
    const ctx = withMemory({ hasCurrentSource: false })
    expect(check(plan(item), { ...ctx, refs: { ...ctx.refs, s: new Map([['s2', ctx.refs.s.get('s2')!]]) } }).ok).toBe(true)
  })

  it.each(['read', 'unavailable', 'retry'] as const)('更新出处为 %s 只换指定编号的状态，原表不变', state => {
    const refs = withSource('unread')
    const next = setSourceState(refs, 's2', state)
    expect(refs.s.get('s2')!.state).toBe('unread')
    expect(next.s.get('s2')).toEqual({ ...refs.s.get('s2'), state })
    expect(next.s.get('s1')).toEqual(refs.s.get('s1'))
  })

  it.each(['read', 'unavailable'] as const)('出处已是 %s，再读暂时失败仍能提交，也不重排缺口', state => {
    const first = setSourceState(withSource('unread'), 's2', state)
    const refs = setSourceState(first, 's2', 'retry')
    expect(refs.s.get('s2')!.state).toBe(state)
    expect(check(plan(keep), { ...context(), refs }).ok).toBe(true)
    expect(check(plan(pair), { ...context(), refs }).ok).toBe(true)
    expect(unreachedClues(refs, [], ['m2'], 1)).toEqual({ findings: [], gaps: [] })
  })

  it('第一次暂时读不出的出处，再读成功后可以提交', () => {
    const refs = setSourceState(withSource('retry'), 's2', 'read')
    expect(refs.s.get('s2')!.state).toBe('read')
    expect(check(plan(keep), { ...context(), refs }).ok).toBe(true)
  })

  it('消息记住具体出处编号，补回版本能据此保留原话锚', () => {
    const quote = issueRef(context().refs, 's', { memory: 'm1', anchor: { ...anchor, kind: 'quote' }, isContentAnchor: false, state: 'read' })
    const issued = issueRef(quote.refs, 'e', { ...message, source: quote.ref })
    const e = issued.refs.e.get(issued.ref)!
    expect(recoveredAnchor([e], 0, issued.refs.s.get(e.source!)!.anchor).kind).toBe('quote')
    expect(issued.refs.e.get('e3')!.source).toBeUndefined()
  })

  it.each([keep, pair])('只读到补证的出处不能交 $action，查过写下当前内容的出处才行', item => {
    const { refs } = issueRef(withSource('unread'), 's', {
      memory: 'm2', anchor: { ...anchor, change: 'corroborate' }, isContentAnchor: false, state: 'read',
    })
    expect(check(plan(item), { ...context(), refs })).toEqual(rejected('not-read'))
    expect(unreachedClues(refs, [], [], 0).findings).toEqual(['conflict'])
    expect(check(plan(item), { ...context(), refs: setSourceState(refs, 's2', 'read') }).ok).toBe(true)
  })

  it('一对可以跨会话取两边依据，但别的记忆的出处不算', () => {
    expect(check(plan({ ...pair, evidence: ['e1', 'e2'] })).ok).toBe(true)
    const other = issueRef(context().refs, 's', { memory: 'm3', anchor, isContentAnchor: true, state: 'read' })
    const { refs } = issueRef(other.refs, 'e', { ...message, memory: 'm3', source: other.ref })
    expect(check(plan({ ...pair, evidence: ['e4'] }), { ...context(), refs })).toEqual(rejected('evidence-elsewhere'))
  })

  it('单条纠错标明发现后能靠原话改两边，重复改同一边或再处理整对就退回', () => {
    const one = { ...correct, finding: 'f1', evidence: ['e3'] }
    expect(check(plan(one, { ...one, memory: 'm2' }), { ...context(), refs: withSource('unread') }).ok).toBe(true)
    for (const second of [one, keep, pair, merge]) expect(check(plan(one, second))).toEqual(rejected('duplicate-target', 1))
    expect(check(plan(keep, one))).toEqual(rejected('duplicate-target', 1))
  })

  it.each([
    ['只见过列表的全局记忆', refine, { fullRead: false, scopeKey: 'global' }, 'out-of-scope'],
    ['整对纠错的旧条目留到下次', pair, { held: true }, 'held'],
    ['细化的目标留到下次', refine, { held: true }, 'held'],
    ['只见过列表', refine, { fullRead: false }, 'not-read'],
    ['全局只读', corroborate, { scopeKey: 'global' }, 'out-of-scope'],
    ['跨项目', correct, { scopeKey: '/other' }, 'out-of-scope'],
    ['锁定', refine, { locked: true }, 'locked'],
    ['留到下次', correct, { held: true }, 'held'],
  ] as const)('%s的目标不能写入', (_, item, patch, code) => {
    expect(check(plan(item), withMemory(patch))).toEqual(rejected(code))
  })

  it.each([create, correct])('$action 的摘要只填空白时退回', item => {
    expect(check(plan({ ...item, summary: '  ' }))).toMatchObject(rejected('text-unusable'))
  })

  it('合并建议只收这次范围里的记忆，全局记忆不用再建议提升', () => {
    for (const m of ['m1', 'm2']) expect(check(plan(merge), withMemory({ scopeKey: 'global' }, m))).toEqual(rejected('out-of-scope'))
    expect(check(plan(promote), withMemory({ scopeKey: 'global' }, 'm3'))).toEqual(rejected('out-of-scope'))
    expect(check(plan(merge, promote)).ok).toBe(true)
  })

  it('整对保留只占发现，单独保留一条可以只看列表', () => {
    const other = { action: 'keep', memory: 'm2', reason }
    expect(check(plan({ ...keep, memory: 'm1' }, other)).ok).toBe(true)
    expect(check(plan(keep, keep))).toEqual(rejected('duplicate-target', 1))
    expect(check(plan({ ...other, memory: 'm1' }), withMemory({ fullRead: false })).ok).toBe(true)
  })

  it('两个发现共用一条记忆，保留只占发现，纠错占旧的一方，并成版本还占新的一方', () => {
    const ctx = context()
    ctx.refs = issueRef(ctx.refs, 'f', { id: 'another', firstSeenAt: 11, memories: ['m1', 'm3'], conclusion: 'other' }).refs
    ctx.refs = issueRef(ctx.refs, 's', { memory: 'm3', anchor, isContentAnchor: true, state: 'read' }).refs
    const first = { ...pair, newer: 'm1' }
    const second = { ...first, finding: 'f2' }
    expect(check(plan(keep, { ...keep, finding: 'f2' }), ctx).ok).toBe(true)
    expect(check(plan(first, second), ctx).ok).toBe(true)
    expect(check(plan(keep, refine), ctx).ok).toBe(true)
    expect(check(plan(pair, { ...second, newer: 'm3' }), ctx)).toEqual(rejected('duplicate-target', 1))
    expect(check(plan({ ...first, change: 'state-change' }, { ...second, change: 'state-change' }), ctx)).toEqual(rejected('duplicate-target', 1))
    expect(check(plan({ ...first, change: 'state-change' }, { ...refine, memory: 'm2' }), ctx)).toEqual(rejected('duplicate-target', 1))
    expect(check(plan(first, { ...first, newer: 'm2' }), ctx)).toEqual(rejected('duplicate-target', 1))
  })

  it('第一条较新时，范围、留到下次和名额都看第二条，越界先于未读', () => {
    const input = plan({ ...pair, newer: 'm1' })
    const outside = withMemory({ scopeKey: '/other', fullRead: false }, 'm2')
    expect(check(input, { ...outside, refs: { ...outside.refs, s: withSource('unread').s } })).toEqual(rejected('out-of-scope'))
    expect(check(input, withMemory({ held: true }, 'm2'))).toEqual(rejected('held'))
    expect(check(input, { ...context(), quotaLeft: 0, changedIds: new Set(['a']) })).toEqual(rejected('quota'))
    expect(check(input, { ...context(), quotaLeft: 0, changedIds: new Set(['b']) }).ok).toBe(true)
  })

  it.each([refine, correct, corroborate, create])('转述的 $action 只出稿，不扣改动名额', item => {
    expect(check(plan({ ...item, source: 'inferred' }), { ...context(), quotaLeft: 0 }).ok).toBe(true)
  })

  it('全局运行可以细化本范围，单条纠错退回', () => {
    const ctx = { ...withMemory({ scopeKey: 'global' }), scopeKey: 'global', reviewGen: undefined }
    expect(check(plan(refine), ctx).ok).toBe(true)
    expect(check(plan(correct), ctx)).toEqual(rejected('out-of-scope'))
  })

  it('回看关闭只挡新建、补证，锁定的单条纠错交执行时判', () => {
    const ctx = { ...withMemory({ locked: true }), reviewGen: undefined }
    for (const item of [create, corroborate]) expect(check(plan(item), ctx)).toEqual(rejected('review-off'))
    expect(check(plan(correct), ctx).ok).toBe(true)
  })

  it('共用改动名额，只算新占用的目标，合并建议和新建不扣', () => {
    const input = plan(pair, { ...refine, memory: 'm3' }, create)
    expect(check(input, { ...context(), quotaLeft: 1 })).toEqual(rejected('quota', 1))
    expect(check(input, { ...context(), quotaLeft: 1, changedIds: new Set(['a']) }).ok).toBe(true)
    expect(check(plan(merge, promote, create, past), { ...context(), quotaLeft: 0 })).toEqual(rejected('duplicate-target', 3))
    expect(check(plan(past), { ...context(), quotaLeft: 0 }).ok).toBe(true)
    expect(check(plan(corroborate), { ...context(), quotaLeft: 0 })).toEqual(rejected('quota'))
    expect(check(plan(merge, promote, create), { ...context(), quotaLeft: 0 }).ok).toBe(true)
  })
})

describe('已处理、撤销和待定的依据', () => {
  it.each([pair, { ...correct, finding: 'f1' }])('带发现的纠错按这一对的结论身份查撤销（第 %# 例）', item => {
    expect(check(plan(item), { ...context(), undoneMerges: new Set(['pair-key']) })).toEqual(rejected('undone-before'))
    const result = check(plan(item), { ...context(), history: [history] })
    if ('newer' in item) expect(result.ok).toBe(true)
    else expect(result).toEqual(rejected('undone-before'))
  })

  it.each([refine, correct])('$action 按同一目标、同一会话且序号有交集查忽略、撤销和还原', item => {
    expect(check(plan(item), { ...context(), history: [history] })).toEqual(rejected('undone-before'))
    for (const other of [{ memoryId: 'b' }, { sessionId: 'other' }, { seqs: [1, 3] }]) {
      expect(check(plan(item), { ...context(), history: [{ ...history, ...other }] }).ok).toBe(true)
    }
  })

  describe.each([
    ['撤销记录', false, 'undone-before'], ['待定稿', true, 'proposed-before'],
  ] as const)('只有第二条依据与%s重叠', (_, isPending, code) => {
    it.each([refine, correct, { ...correct, finding: 'f1' }, create, corroborate])('$action 也要退回（第 %# 例）', item => {
      const input = plan({ ...item, evidence: ['e1', 'e3'] })
      // 水位恰好落在第二句，第一句和记录无交集。
      const reviews = new Map([[sessionId, { ...marked, mark: { ...marked.mark, seq: 5 } }]])
      const second = { ...history, seqs: [4, 5], isPending }
      expect(check(input, { ...context(), reviews, history: [second] })).toEqual(rejected(code))
    })
  })

  it('整对纠错的第二条依据来自另一场，待定稿按那场的序号查', () => {
    const input = plan({ ...pair, evidence: ['e1', 'e2'] })
    const pending = { ...history, sessionId: 'other', isPending: true }
    expect(check(input, { ...context(), history: [pending] })).toEqual(rejected('proposed-before'))
  })

  it.each([create, corroborate])('$action 水位越过后查撤销不看目标，别的代次不算', item => {
    const ctx = { ...context(), history: [{ ...history, memoryId: 'b' }] }
    expect(check(plan(item), { ...ctx, reviews: water })).toEqual(rejected('undone-before'))
    expect(check(plan(item), { ...ctx, reviews: water, reviewGen: 2 }).ok).toBe(true)
    expect(check(plan(item), ctx).ok).toBe(true)
  })

  it.each([create, corroborate])('$action 混用新旧消息时，只查水位已越过且与撤销记录重叠的那句', item => {
    const input = plan({ ...item, evidence: ['e3', 'e1'] })
    const ctx = { ...context(), reviews: water }
    expect(check(input, { ...ctx, history: [history] })).toEqual(rejected('undone-before'))
    expect(check(input, { ...ctx, history: [{ ...history, seqs: [5] }] }).ok).toBe(true)
  })

  it('新建后让路，水位还没推，用户删掉记忆仍凭结论身份拦截，原话支持的别的结论照收', () => {
    const probe = { scopeKey, sessionId, content: create.content, seqs: [2] }
    const saved = conclusionOf({ ...probe, key: conclusionKey(probe), through: 2, gen: 1, state: 'committed', memoryId: 'deleted' })
    const ctx = { ...context(), reviews: new Map([[sessionId, { conclusions: [saved] }]]) }
    expect(check(plan(create), ctx)).toEqual(rejected('handled-before'))
    expect(check(plan({ ...create, content: '每周一清理临时文件' }), ctx).ok).toBe(true)
  })

  it.each([create, corroborate, correct])('$action 同一结论先查本会话本代次的身份，删掉记忆也认得', item => {
    const content = item.action === 'corroborate' ? memory('a').content : item.content
    expect(submissionContent(item, context().refs)).toBe(content)
    const probe = { scopeKey, sessionId, content, seqs: [2] }
    const saved = conclusionOf({ ...probe, key: conclusionKey(probe), through: 2, gen: 1, state: 'committed' })
    const entry = { ...marked, conclusions: [saved] }
    const ctx = { ...context(), reviews: new Map([[sessionId, entry]]) }
    expect(check(plan(item), { ...ctx, history: [history] })).toEqual(rejected('handled-before'))
    expect(check(plan(item), { ...ctx, reviewGen: 2 }).ok).toBe(true)
    expect(check(plan(item), { ...ctx, reviews: new Map([['other', entry]]) }).ok).toBe(true)
    expect(check(plan({ ...item, evidence: ['e3'] }), ctx).ok).toBe(true)
  })

  it('待定稿按目标和依据交集拦截，新建只看依据', () => {
    const ctx = { ...context(), history: [{ ...history, isPending: true }] }
    for (const item of [refine, correct, create, corroborate, pair]) expect(check(plan(item), ctx)).toEqual(rejected('proposed-before'))
    expect(check(plan({ ...refine, memory: 'm2' }), ctx).ok).toBe(true)
    expect(check(plan({ ...create, evidence: ['e3'] }), ctx).ok).toBe(true)
  })
})

describe('续读和分批', () => {
  const entries = Array.from({ length: 10 }, (_, n) => ({ firstSeenAt: Math.floor(n / 2), id: String(n) }))

  it('前三对读不到也从第四对接着查，到末尾再绕回，原位置被删也找严格后继', () => {
    const after = advanceInvestigationCursor(entries.slice(0, 3), new Set(['2', '0', '1']))
    expect(investigationPairs(entries.toReversed(), after)[0]).toEqual(entries[3])
    expect(investigationPairs(entries.slice(3), after)[0]).toEqual(entries[3])
    expect(investigationPairs(entries, entries[9])[0]).toEqual(entries[0])
  })

  it('按首次给出的顺序推进，绕回后第二场补读前面不倒退，没查过就不写', () => {
    const offered = [entries[9], entries[0], entries[1], entries[9]]
    expect(advanceInvestigationCursor(offered, new Set(['1', '9']))).toEqual(entries[1])
    expect(advanceInvestigationCursor(offered, new Set())).toBeUndefined()
  })

  it('十对每次只来得及查第一对，十次正好查完', () => {
    let cursor
    const seen: string[] = []
    for (let i = 0; i < 10; i++) {
      const shown = investigationPairs(entries, cursor).slice(0, 3)
      seen.push(shown[0].id)
      cursor = advanceInvestigationCursor(shown, new Set([shown[0].id]))
    }
    expect(seen).toEqual(entries.map(e => e.id))
  })

  it('只剩一边没查算没轮到，已交单条纠错的发现、已读出处或提过的缺口不算', () => {
    const refs = withSource('retry')
    const left = (refs: InvestigationRefs, items: DreamSubmit['items'], slots = 1) => unreachedClues(refs, items, ['m1', 'm3'], slots)
    expect(left(refs, [])).toEqual({ findings: ['conflict'], gaps: ['c'] })
    expect(left(refs, [{ ...correct, finding: 'f1' }, promote])).toEqual({ findings: [], gaps: [] })
    expect(left(withSource('unavailable'), [], 0)).toEqual({ findings: [], gaps: [] })
    expect(left(withSource('read', 'old'), []).findings).toEqual(['conflict'])
  })

  it('缺口确认读不到也算处理过，暂时失败仍没轮到，整对提到过的两条都算提到', () => {
    const left = (refs: InvestigationRefs, items: DreamSubmit['items']) => unreachedClues(refs, items, ['m2'], 1).gaps
    expect(left(withSource('unavailable'), [])).toEqual([])
    expect(left(withSource('retry'), [])).toEqual(['b'])
    const refs = withMemory({ hasCurrentSource: false }, 'm2').refs
    const noSource = { ...refs, s: new Map([['s1', refs.s.get('s1')!]]) }
    expect(left(noSource, [keep])).toEqual([])
    expect(left(noSource, [pair])).toEqual([])
  })

  it('换场前把本场编号换回账本和记忆的编号，不把旧编号交给新场', () => {
    const refs = withSource('unread')
    const unreached = unreachedClues(refs, [], ['m3'], 1)
    expect(nextInvestigationBatch({ ...batch, unreached, unseen: ['another'] })).toEqual({ findings: ['conflict', 'another'], gaps: ['c'] })
  })

  const batch = {
    sessions: 1, submitted: true, yielding: false, tokenLimit: 200_000, readingStopped: false, remainingChars: 10,
    unreached: { findings: ['a'], gaps: ['b'] }, unseen: [] as string[],
  }
  it.each([
    ['正文用完', { remainingChars: 0 }, batch.unreached],
    ['停读', { readingStopped: true }, batch.unreached],
    ['有额度却没处理', {}, undefined],
    ['只剩变过的记忆', { remainingChars: 0, unreached: { findings: [], gaps: [] } }, undefined],
    ['还有没给过的矛盾', { unseen: ['c', 'd', 'e'] }, { findings: ['a', 'c', 'd'], gaps: ['b'] }],
    ['第二场最多再给三对', { unreached: { findings: [], gaps: [] }, unseen: ['c', 'd', 'e', 'f'] }, { findings: ['c', 'd', 'e'], gaps: [] }],
    ['已经开过两场', { sessions: 2, unseen: ['c'] }, undefined],
    ['不足开场额度', { tokenLimit: investigationTokenLimit(600_001, 500_000), unseen: ['c'] }, undefined],
    ['需要让路', { yielding: true, unseen: ['c'] }, undefined],
    ['没有交成', { submitted: false, unseen: ['c'] }, undefined],
  ] as const)('%s时按剩余线索决定是否再开和给哪些', (_, patch, expected) => {
    expect(nextInvestigationBatch({ ...batch, ...patch })).toEqual(expected)
  })
})

describe('读取和用量', () => {
  it('一场最多读四万八千字，单次取六千和余量里较小的', () => {
    expect([0, 42_000, 47_999, 48_000].map(readAllowance)).toEqual([6000, 6000, 1, 0])
    expect(investigationLimits).toMatchObject({ memoryHits: 10, dialogueHits: 8 })
  })

  const before = { steps: 15, usageTokens: 199_999, lastTokens: 10_000, rejections: 2 }
  it.each([
    ['三项刚好都不到八成', {}, 719_999, false, undefined],
    ['时间八成', {}, 720_000, true, undefined],
    ['步数八成', { steps: 16 }, 0, true, undefined],
    ['用量八成', { usageTokens: 200_000 }, 0, true, undefined],
    ['恰够三次请求', { usageTokens: 190_000, lastTokens: 20_000 }, 0, false, undefined],
    ['差一个才够三次请求', { usageTokens: 190_001, lastTokens: 20_000 }, 0, true, undefined],
    ['步数到顶', { steps: 20 }, 0, true, 'pre-step'],
    ['用量到顶', { usageTokens: 250_000 }, 0, true, 'pre-step'],
    ['用量越线', { usageTokens: 560_000 }, 0, true, 'pre-step'],
    ['时长到顶', {}, 900_000, true, 'immediate'],
    ['第三次退回', { rejections: 3 }, 0, true, 'immediate'],
  ] as const)('%s时按本场实际额度判断停读和取消时机', (_, patch, elapsed, readingStopped, cancel) => {
    expect(investigationBudget({ ...before, ...patch }, elapsed, 250_000)).toEqual({ readingStopped, cancel })
  })

  it('每次请求只加一步，含缓存和越线用量，退回按次计，执行时问关系只加用量', () => {
    const once = countInvestigation(before, { kind: 'request', usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 7, cacheWriteTokens: 9 } })
    expect(once).toEqual({ ...before, steps: 16, usageTokens: 200_020, lastTokens: 21 })
    const twice = countInvestigation(once, { kind: 'request', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 60_000 } })
    expect(twice).toEqual({ ...before, steps: 17, usageTokens: 260_020, lastTokens: 60_000 })
    expect(countInvestigation(twice, { kind: 'rejected' })).toEqual({ ...twice, rejections: 3 })
    expect(countInvestigation(twice, { kind: 'relation', tokens: 999 })).toEqual({ ...twice, usageTokens: 261_019 })
  })

  it('整串累计包括取消和中断的场，别的串不计，没串号的续跑算不了', () => {
    const runs = [
      { chainId: 'a', sessions: [{ state: 'stopped', usageTokens: 100_001 }, { state: 'executed', usageTokens: 100_000 }] },
      { chainId: 'b', sessions: [{ state: 'executed', usageTokens: 400_000 }] },
      { chainId: 'a', sessions: [{ state: 'running', usageTokens: undefined }] },
    ]
    expect(investigationChainUsage(runs, 'a')).toBe(600_001)
    expect(investigationChainUsage(runs, 'new')).toBe(0)
    expect(investigationChainUsage(runs, undefined)).toBeUndefined()
  })
})

it.each([
  [0, 2_000_000, 400_000], [550_000, 2_000_000, 250_000], [300_000, 230_000, 230_000],
  [600_000, 400_000, 200_000], [600_001, 400_000, undefined], [1, 199_999, undefined], [undefined, 600_000, undefined],
] as const)('串已用 %s、本周剩 %s 时取较小上限，不够二十万不开场', (used, week, limit) => {
  expect(investigationTokenLimit(used, week)).toBe(limit)
})
