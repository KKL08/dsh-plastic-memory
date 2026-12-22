import { describe, expect, it } from 'vitest'
import { PendingDecisionsStore, suggestionBasis } from '../../src/governance/decisions.ts'
import type { CopyEvidence } from '../../src/governance/premise-check.ts'
import type { BaselineTarget, PendingDecision, StoredSuggestion, SuggestionFailure } from '../../src/governance/schema.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 建议写入之后的复读：成员按副本读到在用就过；读不到在用的，再取这一份的严格证据，所有成员的证据都拿到之后才定：
// 确认不在、或找到了但不在用 → 撤回这条条目、回 gone；只有读不全（unknown）→ 条目和这次写入都留着、回 written，记一条 warn。

const A = record({ id: 'mem_a', content: '用 pnpm' })
const B = record({ id: 'mem_b', content: '用 npm' })
const V = record({ id: 'mem_v', content: '注释用英文' })
const TARGET: BaselineTarget = { layer: 'global', file: 'AGENTS.md', ruleId: 'r1', path: '/home/u/.dsh/AGENTS.md' }

const SHAPES: Array<{ label: string; entry: PendingDecision; records: MemoryRecord[] }> = [
  { label: '横向冲突', entry: { id: 'pd_h', memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: '包管理器', firstSeenAt: 1, fingerprint: 'fp' }, records: [A, B] },
  { label: '纵向冲突', entry: { id: 'pd_v', memoryIds: ['mem_v'], workspaces: ['global'], baselineRef: 'AGENTS.md', summary: '注释语言', firstSeenAt: 1, fingerprint: 'fp' }, records: [V] },
  {
    label: '对规则条的冲突',
    entry: { id: 'pd_r', kind: 'rule-conflict', memoryIds: ['mem_v'], workspaces: ['global'], baselineRef: 'AGENTS.md：规则', baselineTarget: TARGET, summary: '注释语言', firstSeenAt: 1, fingerprint: 'fp' },
    records: [V],
  },
]

const suggestionOf = (entry: PendingDecision, rs: MemoryRecord[]): StoredSuggestion => ({
  id: 'sg_1', action: 'keep-both', reason: '不矛盾', ops: rs.map(r => ({ kind: 'keep' as const, memoryId: r.id })),
  basis: suggestionBasis(entry, rs), isSourced: false, generatedAt: 5,
})
const failureOf = (entry: PendingDecision, rs: MemoryRecord[]): SuggestionFailure => ({ basis: suggestionBasis(entry, rs), cause: { kind: 'unparseable' }, at: 5 })

/**
 * 写入那一刻（put 之后）把成员换成 afterWrite 的样子，模拟写入期间成员被删；evidence 是每个 id 的严格证据，calls 记下取证的先后。
 */
async function writeWith(shape: typeof SHAPES[number], outcome: 'suggestion' | 'failure', afterWrite: (r: MemoryRecord) => MemoryRecord, evidence: Record<string, CopyEvidence>) {
  const table = new InMemoryKvTable<PendingDecision>()
  await table.put(shape.entry.id, shape.entry)
  const current = [...shape.records]
  const put = table.put.bind(table)
  table.put = async (key, value) => {
    await put(key, value)
    current.splice(0, current.length, ...shape.records.map(afterWrite))
  }
  const s = new PendingDecisionsStore(table)
  const calls: string[] = []
  const warnings: string[] = []
  const result = await s.writeSuggestion(
    shape.entry.id,
    outcome === 'suggestion' ? { suggestion: suggestionOf(shape.entry, shape.records) } : { failure: failureOf(shape.entry, shape.records) },
    async id => current.find(r => r.id === id),
    async (id, workspace) => { calls.push(`${id}@${workspace}`); return evidence[id]! },
    { members: shape.entry.workspaces!, warn: message => { warnings.push(message) } },
  )
  return { result, saved: await table.get(shape.entry.id), calls, warnings }
}

const deleted = (r: MemoryRecord): MemoryRecord => ({ ...r, status: 'deleted' })

describe.each(SHAPES)('$label：写后复读', shape => {
  describe.each(['suggestion', 'failure'] as const)('写的是 %s', outcome => {
    const field = outcome === 'suggestion' ? 'suggestion' : 'suggestionFailure'

    it('成员写后仍在用：written，不取证', async () => {
      const r = await writeWith(shape, outcome, x => x, {})
      expect(r.result).toBe('written')
      expect(r.calls).toEqual([])
      expect(r.saved?.[field]).toBeDefined()
    })

    it('读不到在用的、证据只有读不全：条目和这次写入都留着，回 written，记一条 warn', async () => {
      const unknown = Object.fromEntries(shape.records.map(r => [r.id, { kind: 'unknown' } as CopyEvidence]))
      const r = await writeWith(shape, outcome, deleted, unknown)
      expect(r.result).toBe('written')
      expect(r.saved?.[field]).toBeDefined()
      expect(r.warnings).toHaveLength(1)
      expect(r.calls).toEqual(shape.records.map(x => `${x.id}@global`))
    })

    it('确认不在：撤回这条条目，回 gone', async () => {
      const absent = Object.fromEntries(shape.records.map(r => [r.id, { kind: 'absent' } as CopyEvidence]))
      const r = await writeWith(shape, outcome, deleted, absent)
      expect(r.result).toBe('gone')
      expect(r.saved).toBeUndefined()
    })

    it('找到了但不在用：撤回，回 gone', async () => {
      const found = Object.fromEntries(shape.records.map(r => [r.id, { kind: 'found', record: deleted(r) } as CopyEvidence]))
      const r = await writeWith(shape, outcome, deleted, found)
      expect(r.result).toBe('gone')
      expect(r.saved).toBeUndefined()
    })

    it('找到了且在用（按副本读不到，严格证据找得到）：保留，回 written', async () => {
      const found = Object.fromEntries(shape.records.map(r => [r.id, { kind: 'found', record: r } as CopyEvidence]))
      const r = await writeWith(shape, outcome, deleted, found)
      expect(r.result).toBe('written')
      expect(r.saved?.[field]).toBeDefined()
    })
  })
})

describe('横向冲突：两条证据的先后', () => {
  const shape = SHAPES[0]!
  it.each([
    ['先读不全、后确认不在', { mem_a: { kind: 'unknown' }, mem_b: { kind: 'absent' } }],
    ['先确认不在、后读不全', { mem_a: { kind: 'absent' }, mem_b: { kind: 'unknown' } }],
  ] as const)('%s：两条的证据都取了才定，回 gone', async (_label, evidence) => {
    const r = await writeWith(shape, 'suggestion', deleted, evidence)
    expect(r.result).toBe('gone')
    expect(r.calls).toEqual(['mem_a@global', 'mem_b@global'])
    expect(r.saved).toBeUndefined()
  })

  it('一条在用、一条读不全：只取读不到的那一条的证据，回 written', async () => {
    const r = await writeWith(shape, 'suggestion', x => (x.id === 'mem_b' ? deleted(x) : x), { mem_b: { kind: 'unknown' } })
    expect(r.result).toBe('written')
    expect(r.calls).toEqual(['mem_b@global'])
  })
})
