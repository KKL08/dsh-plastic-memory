import { describe, expect, it } from 'vitest'
import { conflictDirectVerdicts, conflictModelActions, isGlobalProjectPair } from '../../src/contract-codes.ts'
import { verdictLoser } from '../../src/governance/schema.ts'

// 冲突类卡片三类能力的定义：模型能给的结论、能直接执行的裁决、「一条全局一条项目」。服务端生成、应用和界面共用这几份。

describe('模型动作集合', () => {
  it('横向冲突、原是冲突的「重要、等你定」：融合、保留 A、保留 B、都保留', () => {
    expect(conflictModelActions('horizontal')).toEqual(['merge', 'keep-a', 'keep-b', 'keep-both'])
    expect(conflictModelActions('horizontal', 'conflict')).toEqual(['merge', 'keep-a', 'keep-b', 'keep-both'])
  })

  it('原是漏记的变化的「重要、等你定」：只有融合', () => {
    expect(conflictModelActions('horizontal', 'missed-change')).toEqual(['merge'])
  })

  it('垂直冲突：改写、删除这条、都保留，和来源无关', () => {
    expect(conflictModelActions('vertical')).toEqual(['rewrite', 'delete', 'keep-both'])
  })

  it('不认识的来源：空集合', () => {
    expect(conflictModelActions('horizontal', 'exception')).toEqual([])
  })
})

describe('直接裁决集合', () => {
  it('横向冲突同一范围：保留 A、保留 B、新的替换旧的、都保留不算冲突，没有记成例外', () => {
    expect(conflictDirectVerdicts(undefined, false)).toEqual(['keep-left', 'keep-right', 'as-versions', 'not-conflict'])
    expect(conflictDirectVerdicts('conflict', false)).toEqual(['keep-left', 'keep-right', 'as-versions', 'not-conflict'])
  })

  it('一条全局、一条项目：多出记成例外，排在最后', () => {
    expect(conflictDirectVerdicts(undefined, true)).toEqual(['keep-left', 'keep-right', 'as-versions', 'not-conflict', 'exception'])
    expect(conflictDirectVerdicts('conflict', true)).toEqual(['keep-left', 'keep-right', 'as-versions', 'not-conflict', 'exception'])
  })

  it('原是漏记的变化：新的替换旧的、都保留不算冲突，跨层也一样', () => {
    expect(conflictDirectVerdicts('missed-change', false)).toEqual(['as-versions', 'not-conflict'])
    expect(conflictDirectVerdicts('missed-change', true)).toEqual(['as-versions', 'not-conflict'])
  })

  it('不认识的来源：空集合', () => {
    expect(conflictDirectVerdicts('exception', true)).toEqual([])
  })
})

describe('一条全局、一条项目', () => {
  it('恰好一条是全局时成立；都全局、都项目时不成立', () => {
    expect(isGlobalProjectPair('global', 'workspace')).toBe(true)
    expect(isGlobalProjectPair('workspace', 'global')).toBe(true)
    expect(isGlobalProjectPair('global', 'global')).toBe(false)
    expect(isGlobalProjectPair('workspace', 'workspace')).toBe(false)
  })
})

describe('融合结清后的败方', () => {
  const forget = { memoryId: 'mem_new', op: 'forget' as const, fingerprint: 'f', expectedStatus: 'deleted' as const }
  const edit = { memoryId: 'mem_old', op: 'edit' as const, fingerprint: 'f', expectedStatus: 'active' as const }
  const hold = { runId: 'r', at: 1, cause: 'important' as const, fromKind: 'missed-change' as const, conclusion: 'c' }
  const held = (receipts: Array<typeof forget | typeof edit>) => ({ kind: 'important-pending' as const, memoryIds: ['mem_old', 'mem_new'], dreamsHold: hold, settled: { receipts } })

  it('「重要、等你定」按补充要求融合：败方是回执里删除的那条', () => {
    expect(verdictLoser(held([edit, forget]), 'plan-applied')).toBe('mem_new')
  })

  it('回执里没有删除：没有败方', () => {
    expect(verdictLoser(held([edit]), 'plan-applied')).toBeUndefined()
  })

  it('种类是「重要、等你定」但没有梦境留的东西：不认，同其他非冲突种类', () => {
    const { dreamsHold: _, ...bare } = held([edit, forget])
    expect(verdictLoser(bare, 'plan-applied')).toBeUndefined()
  })

  it('其他种类不变：冲突按回执，体检的其他发现没有败方，「重要、等你定」保留一方仍不认', () => {
    expect(verdictLoser({ memoryIds: ['a', 'b'], settled: { receipts: [{ ...forget, memoryId: 'b' }] } }, 'plan-applied')).toBe('b')
    expect(verdictLoser({ kind: 'cross-duplicate', memoryIds: ['a', 'b'], settled: { receipts: [{ ...forget, memoryId: 'b' }] } }, 'plan-applied')).toBeUndefined()
    expect(verdictLoser(held([edit, forget]), 'keep-left')).toBeUndefined()
  })
})
