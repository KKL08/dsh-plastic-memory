import { describe, expect, it } from 'vitest'
import { applyChange, initialProvenance, SOURCE_TRAIL_CAP, stateStartOf, type Change } from '../../src/change.ts'
import { anchorsOf, memoryRecordSchema, type MemoryRecord } from '../../src/record-schema.ts'
import { SECRET_MASK } from '../../src/secrets.ts'
import { record } from '../helpers/record.ts'

// 改动性质的落盘行为表：纯函数，不碰存储

const T0 = 1_700_000_000_000
const NOW = T0 + 5_000
const anchor = (n: number, sourceMode = 'agent-inferred') => ({ sessionId: `s${n}`, eventRange: [n, n + 1] as [number, number], sourceMode })

function base(extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return record({
    id: 'mem_a', name: '发版流程', content: '旧正文', summary: '旧摘要', tags: ['x'], confidence: 0.5,
    createdAt: T0, updatedAt: T0 + 10, lastConfirmedAt: T0 + 20,
    ...initialProvenance(anchor(0), 'main', T0),
    ...extra,
  })
}

const change = (kind: Change['kind'], extra: Partial<Change> = {}): Change => ({
  kind, fields: { content: '新正文', summary: '新摘要' }, anchor: anchor(1), by: 'main', op: 'op_1', at: NOW, ...extra,
})

describe('新建时的出处', () => {
  it('一个锚，带时间、来源方式、谁写的；状态起点等于创建时刻；source 等于这个锚的三项', () => {
    const r = base()
    expect(r.sourceTrail).toEqual([{ ...anchor(0), at: T0, change: 'create', by: 'main' }])
    expect(r.source).toEqual(anchor(0))
    expect(r.stateSince).toBe(T0)
    expect(r.lastChange).toBeUndefined()
    expect(memoryRecordSchema.safeParse(r).success).toBe(true)
  })
})

describe('补证', () => {
  it('正文参数不生效；确认时间刷新；清单最前多一个锚；最近一次内容改动和修改时间不动', () => {
    const before = base({ lastChange: { kind: 'refine', at: T0 + 10, op: 'op_0', by: 'main' } })
    const after = applyChange(before, change('corroborate'))
    expect(after).toEqual({
      ...before,
      source: anchor(1),
      sourceTrail: [{ ...anchor(1), at: NOW, change: 'corroborate', by: 'main' }, ...before.sourceTrail!],
      lastConfirmedAt: NOW,
    })
  })

  it('把握只升不降', () => {
    expect(applyChange(base(), change('corroborate', { fields: { confidence: 0.9 } })).confidence).toBe(0.9)
    expect(applyChange(base({ confidence: 0.9 }), change('corroborate', { fields: { confidence: 0.5 } })).confidence).toBe(0.9)
  })
})

describe.each(['refine', 'correct'] as const)('%s', (kind) => {
  it('按给的字段改；加锚；记下这一次内容改动；没给的字段保留', () => {
    const before = base()
    const after = applyChange(before, change(kind))
    expect(after).toEqual({
      ...before,
      content: '新正文', summary: '新摘要',
      source: anchor(1),
      sourceTrail: [{ ...anchor(1), at: NOW, change: kind, by: 'main' }, ...before.sourceTrail!],
      updatedAt: NOW,
      lastChange: { kind, at: NOW, op: 'op_1', by: 'main' },
    })
    expect(after.tags).toEqual(['x'])
    expect(after.stateSince).toBe(T0)
  })

  it('确认时间只在来源是用户明说时刷新', () => {
    expect(applyChange(base(), change(kind)).lastConfirmedAt).toBe(T0 + 20)
    expect(applyChange(base(), change(kind, { anchor: anchor(1, 'user-explicit') })).lastConfirmedAt).toBe(NOW)
  })
})

describe('状态变化', () => {
  it('替换正文；确认时间刷新；状态起点改成这一刻；清单只剩这次的锚', () => {
    const before = applyChange(applyChange(base(), change('corroborate')), change('corroborate', { anchor: anchor(2) }))
    expect(before.sourceTrail).toHaveLength(3)
    const after = applyChange(before, change('state-change', { anchor: anchor(3) }))
    expect(after.content).toBe('新正文')
    expect(after.sourceTrail).toEqual([{ ...anchor(3), at: NOW, change: 'state-change', by: 'main' }])
    expect(after.source).toEqual(anchor(3))
    expect(after.lastConfirmedAt).toBe(NOW)
    expect(after.stateSince).toBe(NOW)
    expect(after.lastChange).toEqual({ kind: 'state-change', at: NOW, op: 'op_1', by: 'main' })
  })

  it('并进上一次留的历史版本时，旧锚留在清单里', () => {
    const after = applyChange(base(), change('state-change', { unversioned: 'merged' }))
    expect(after.sourceTrail!.map(a => a.sessionId)).toEqual(['s1', 's0'])
    expect(after.stateSince).toBe(NOW)
  })
})

describe('替换', () => {
  it('同状态变化：正文换新、确认时间和状态起点是这一刻、清单只剩这次的锚；最近一次内容改动记 replace', () => {
    const before = applyChange(base(), change('corroborate'))
    const after = applyChange(before, change('replace', { anchor: anchor(3), reason: '统一了' }))
    expect(after).toMatchObject({ content: '新正文', lastConfirmedAt: NOW, stateSince: NOW })
    expect(after.sourceTrail).toEqual([{ ...anchor(3), at: NOW, change: 'replace', by: 'main' }])
    expect(after.lastChange).toEqual({ kind: 'replace', at: NOW, op: 'op_1', by: 'main', reason: '统一了' })
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'replace', reason: '统一了' }])
  })

  it('之前是什么、事实时间只记在状态变化上，替换给了也不记', () => {
    const after = applyChange(base(), change('replace', { previous: '旧正文', givenFactTime: '2026-11' }))
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'replace' }])
  })
})

describe('变化记录', () => {
  const head = { at: T0, kind: 'state-change', previous: '第一次的旧正文', reason: '原因一' }

  it('状态变化写一条：之前是什么、原因先遮两级密钥再限 80 个码点，事实时间原样带上', () => {
    const suspected = `password=${'x'.repeat(4)}Zq9${'k'.repeat(12)}`
    const after = applyChange(base(), change('state-change', { previous: `旧的 ${suspected}`, reason: '甲'.repeat(90), givenFactTime: '2026-11' }))
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'state-change', previous: `旧的 ${SECRET_MASK}`, reason: `${'甲'.repeat(80)}…`, factTime: '2026-11' }])
  })

  it('字段里沿用的事实时间不当成这次给的', () => {
    const after = applyChange(base({ factTime: '2025' }), change('state-change', { fields: { content: '新正文', factTime: '2025' } }))
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'state-change' }])
  })

  it('并进上一版、最前一条对得上（状态变化、时刻等于写入前的状态起点）：挪到这一刻、换原因和事实时间，之前是什么留第一次的', () => {
    const before = base({ stateSince: T0, changeTrail: [{ ...head, factTime: '2026-11' }, { at: T0 - 1, kind: 'replace' }] })
    const after = applyChange(before, change('state-change', { unversioned: 'merged', previous: '第二次的', reason: '原因二', givenFactTime: '2026-12' }))
    expect(after.changeTrail).toEqual([{ ...head, at: NOW, reason: '原因二', factTime: '2026-12' }, { at: T0 - 1, kind: 'replace' }])
  })

  it('并进上一版、这次没给原因和事实时间：两样都留第一次的', () => {
    const after = applyChange(base({ stateSince: T0, changeTrail: [{ ...head, factTime: '2026-11' }] }), change('state-change', { unversioned: 'merged' }))
    expect(after.changeTrail).toEqual([{ ...head, at: NOW, factTime: '2026-11' }])
  })

  it('并进上一版、这次传的事实时间是清除用的空字符串：事实时间留第一次的', () => {
    const after = applyChange(base({ stateSince: T0, changeTrail: [{ ...head, factTime: '2026-11' }] }), change('state-change', { unversioned: 'merged', givenFactTime: '' }))
    expect(after.changeTrail).toEqual([{ ...head, at: NOW, factTime: '2026-11' }])
  })

  it.each<[string, Partial<MemoryRecord>]>([
    ['写入前没有变化记录', { stateSince: T0 }],
    ['最前一条的时刻和写入前的状态起点不等', { stateSince: T0 + 1, changeTrail: [head] }],
    ['最前一条是替换', { stateSince: T0, changeTrail: [{ at: T0, kind: 'replace', reason: '换了' }] }],
  ])('并进上一版但%s：照常新增一条，原来的条目不改', (_label, extra) => {
    const before = base(extra)
    const after = applyChange(before, change('state-change', { unversioned: 'merged', reason: '原因二' }))
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'state-change', reason: '原因二' }, ...(before.changeTrail ?? [])])
  })

  it('满三条再写一条：移出最旧的', () => {
    const trail = [3, 2, 1].map(n => ({ at: T0 + n, kind: 'state-change', reason: `原因${n}` }))
    const after = applyChange(base({ changeTrail: trail }), change('replace'))
    expect(after.changeTrail).toEqual([{ at: NOW, kind: 'replace' }, ...trail.slice(0, 2)])
  })

  it.each(['corroborate', 'refine', 'correct'] as const)('%s 不碰变化记录', (kind) => {
    const before = base({ changeTrail: [head] })
    expect(applyChange(before, change(kind, { previous: '旧', reason: '因', givenFactTime: '2026' })).changeTrail).toEqual([head])
  })
})

describe('出处清单', () => {
  it('封顶：新的在前，最旧的补证锚丢掉，新建那个写下内容的锚留在末位', () => {
    let r = base()
    for (let i = 1; i <= SOURCE_TRAIL_CAP + 2; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    expect(r.sourceTrail).toHaveLength(SOURCE_TRAIL_CAP)
    expect(r.sourceTrail![0]!.sessionId).toBe(`s${SOURCE_TRAIL_CAP + 2}`)
    expect(r.sourceTrail!.at(-2)!.sessionId).toBe('s4')
    expect(r.sourceTrail!.at(-1)).toMatchObject({ sessionId: 's0', change: 'create' })
  })

  it.each([
    ['user-explicit', 'agent-action-confirmed', 'user-behavior'],
    ['user-behavior', 'environment-observed', 'agent-inferred'],
  ])('封顶时从同档的 %s 和 %s 中保留最近一次补证，后续的 %s 挤不掉它和内容、原话锚', (older, newer, weaker) => {
    let r = base(initialProvenance(anchor(0), 'main', T0, anchor(99)))
    r = applyChange(r, change('corroborate', { anchor: anchor(1, older) }))
    r = applyChange(r, change('corroborate', { anchor: anchor(2, newer) }))
    r = applyChange(r, change('corroborate', { anchor: anchor(3, weaker) }))
    for (let i = 4; i <= 11; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    expect(r.sourceTrail!.map(a => a.sessionId)).toEqual(['s11', 's10', 's9', 's8', 's7', 's2', 's0', 's99'])
  })

  it('最高档出处也是原话锚时只占一个位置，留足六个最新补证锚', () => {
    let r = base(initialProvenance(anchor(0), 'main', T0, anchor(99, 'user-explicit')))
    for (let i = 1; i <= 9; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    expect(r.sourceTrail!.map(a => a.sessionId)).toEqual(['s9', 's8', 's7', 's6', 's5', 's4', 's0', 's99'])
  })

  it('封顶：留下的锚里已有写下内容的，最旧的照常丢掉', () => {
    let r = applyChange(base(), change('refine', { anchor: anchor(1), at: NOW + 1 }))
    for (let i = 2; i <= SOURCE_TRAIL_CAP; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    expect(r.sourceTrail!.map(a => a.sessionId)).toEqual(Array.from({ length: SOURCE_TRAIL_CAP }, (_, i) => `s${SOURCE_TRAIL_CAP - i}`))
  })

  it('带原话出处：接在写入处锚后面、标成原话出处；source 仍是写入处锚', () => {
    const r = applyChange(base(), change('refine', { quote: anchor(9) }))
    expect(r.sourceTrail!.map(a => [a.sessionId, a.change, a.kind])).toEqual([['s1', 'refine', undefined], ['s9', 'refine', 'quote'], ['s0', 'create', undefined]])
    expect(r.source).toEqual(anchor(1))
    const fresh = applyChange(base(), change('state-change', { quote: anchor(9) }))
    expect(fresh.sourceTrail!.map(a => a.sessionId)).toEqual(['s1', 's9'])
  })

  it('封顶：最近一个原话出处锚落在截掉的部分时放回末尾，挤掉最旧的补证锚', () => {
    let r = { ...base(), ...initialProvenance(anchor(0), 'main', T0, anchor(9)) }
    for (let i = 1; i <= SOURCE_TRAIL_CAP; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    // 9 个补证锚 + 写入处 + 原话出处，留 8 个：最新的 6 个补证、新建的写入处、原话出处
    expect(r.sourceTrail!.map(a => a.sessionId)).toEqual(['s8', 's7', 's6', 's5', 's4', 's3', 's0', 's9'])
    expect(r.sourceTrail!.at(-1)).toMatchObject({ kind: 'quote' })
  })

  it('封顶：写下内容的锚和原话出处锚都被截掉时，按新旧顺序都放回末尾', () => {
    let r = applyChange(base(), change('refine', { anchor: anchor(1), quote: anchor(9), at: NOW + 1 }))
    for (let i = 2; i <= SOURCE_TRAIL_CAP + 2; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i }))
    expect(r.sourceTrail!.map(a => [a.sessionId, a.change, a.kind])).toEqual([
      ...Array.from({ length: SOURCE_TRAIL_CAP - 2 }, (_, i) => [`s${SOURCE_TRAIL_CAP + 2 - i}`, 'corroborate', undefined]),
      ['s1', 'refine', undefined], ['s9', 'refine', 'quote'],
    ])
  })

  it('封顶：留下的部分里已有原话出处锚时不挪它，只放回写下内容的锚', () => {
    let r = base()
    for (let i = 1; i <= SOURCE_TRAIL_CAP; i++) r = applyChange(r, change('corroborate', { anchor: anchor(i), at: NOW + i, ...(i === SOURCE_TRAIL_CAP ? { quote: anchor(9) } : {}) }))
    expect(r.sourceTrail!.map(a => a.sessionId)).toEqual(['s8', 's9', 's7', 's6', 's5', 's4', 's3', 's0'])
  })

  it('旧文件只有 source 没有清单：source 当成第一个锚，再加上这次的', () => {
    const old = record({ id: 'mem_old', updatedAt: T0, source: { sessionId: 'legacy', eventRange: [3, 9], sourceMode: 'user-explicit' } })
    const after = applyChange(old, change('corroborate'))
    expect(after.sourceTrail).toEqual([
      { ...anchor(1), at: NOW, change: 'corroborate', by: 'main' },
      { sessionId: 'legacy', eventRange: [3, 9], sourceMode: 'user-explicit', at: T0 },
    ])
  })

  it('锚的来源方式是这一版不认识的：锚里原样留着，顶层 source 写最弱的一档', () => {
    const after = applyChange(base(), change('refine', { anchor: anchor(1, 'future-mode') }))
    expect(after.sourceTrail![0]!.sourceMode).toBe('future-mode')
    expect(after.source!.sourceMode).toBe('agent-inferred')
    expect(memoryRecordSchema.safeParse(after).success).toBe(true)
  })

  it('不给锚：source 和清单原样不动，内容照改', () => {
    const before = base()
    const after = applyChange(before, change('correct', { anchor: undefined, by: 'dreams' }))
    expect(after.sourceTrail).toEqual(before.sourceTrail)
    expect(after.source).toEqual(before.source)
    expect(after.lastChange).toEqual({ kind: 'correct', at: NOW, op: 'op_1', by: 'dreams' })
  })
})

describe('这一版从什么时候起成为当前版', () => {
  it('有状态起点用它；没有时取上一版的结束时间；也没有上一版取创建时间', () => {
    expect(stateStartOf({ stateSince: 30, createdAt: 10 }, 20)).toBe(30)
    expect(stateStartOf({ stateSince: undefined, createdAt: 10 }, 20)).toBe(20)
    expect(stateStartOf({ stateSince: undefined, createdAt: 10 }, undefined)).toBe(10)
  })
})

describe('来源方式是这一版不认识的', () => {
  it('读出处清单时不多出一个锚：顶层 source 按最弱一档写，和清单里第一个锚仍算同一个', () => {
    const r = applyChange(base(), change('corroborate', { anchor: anchor(1, 'future-mode') }))
    expect(r.source!.sourceMode).toBe('agent-inferred')
    expect(anchorsOf(r).map(a => a.sourceMode)).toEqual(['future-mode', 'agent-inferred'])
  })
})
