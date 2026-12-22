import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore } from '../../src/governance/decisions.ts'
import type { PendingDecision } from '../../src/governance/schema.ts'
import { readCopyEvidenceForDeletion, readScopeEvidence } from '../../src/tools/workspace-gate.ts'
import { MemoryStore } from '../../src/store.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import type { ClaimKvTable } from '../../src/kv-table.ts'
import { InMemoryBatchKvTable, InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'

// 账本的两个只读方法，和按作用域一次读的严格证据

const open: PendingDecision = { id: 'pd_open', memoryIds: ['a', 'b'], summary: 's', firstSeenAt: 1 }
const dismissed: PendingDecision = { ...open, id: 'pd_dismissed', settled: { verdict: 'dismiss', at: 2 } }
const excepted: PendingDecision = { ...open, id: 'pd_exception', settled: { verdict: 'exception', at: 3 } }

describe('账本：连同已结清的一起读', () => {
  it('列全部条目同时给出未决和两种结清状态的条目，带读没读全；有条目读不出时不算读全', async () => {
    const table = new InMemoryKvTable<PendingDecision>()
    for (const e of [open, dismissed, excepted]) await table.put(e.id, e)
    const decisions = new PendingDecisionsStore(table)
    const all = await decisions.listAllChecked()
    expect(all.isComplete).toBe(true)
    expect(all.entries.map(e => e.id).sort()).toEqual(['pd_dismissed', 'pd_exception', 'pd_open'])
    table.isComplete = false
    expect((await decisions.listAllChecked()).isComplete).toBe(false)
  })

  it('表没有完整性读取能力时，照样列出条目，但不算读全', async () => {
    const inner = new InMemoryKvTable<PendingDecision>()
    await inner.put(open.id, open)
    const bare: ClaimKvTable<PendingDecision> & Pick<InMemoryKvTable<PendingDecision>, 'deleteIf'> = {
      get: k => inner.get(k), list: () => inner.list(), put: (k, v) => inner.put(k, v), delete: k => inner.delete(k), claim: k => inner.claim(k), deleteIf: (k, p) => inner.deleteIf(k, p),
    }
    const all = await new PendingDecisionsStore(bare).listAllChecked()
    expect(all).toEqual({ entries: [open], isComplete: false })
  })

  it('按 id 读回已结清的条目（get 看不到它）', async () => {
    const table = new InMemoryKvTable<PendingDecision>()
    await table.put(excepted.id, excepted)
    const decisions = new PendingDecisionsStore(table)
    expect(await decisions.get(excepted.id)).toBeUndefined()
    expect(await decisions.getIncludingSettled(excepted.id)).toEqual(excepted)
    expect(await decisions.getIncludingSettled('pd_missing')).toBeUndefined()
  })
})

describe('按作用域一次读的严格证据', () => {
  let root: string
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })

  it('一次读全作用域后逐 id 给证据，和逐条严格读取的结论一样；有坏文件时整个作用域不知道', async () => {
    root = await mkdtemp(join(tmpdir(), 'pm-scope-evidence-'))
    const store = new MemoryStore(new FileTable({ root, stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable())
    const g = record({ id: 'mem_g', scope: 'global' })
    await store.put(g, { kind: 'global' })
    const evidence = await readScopeEvidence(store, { kind: 'global' })
    for (const id of ['mem_g', 'mem_none']) {
      expect(evidence(id)).toEqual(await readCopyEvidenceForDeletion(store, { kind: 'global' }, id))
    }
    expect(evidence('mem_g')).toMatchObject({ kind: 'found', record: { id: 'mem_g' } })
    expect(evidence('mem_none')).toEqual({ kind: 'absent' })
    await mkdir(join(root, 'global'), { recursive: true })
    await writeFile(join(root, 'global', 'broken.md'), '---\n不是 frontmatter')
    const partial = await readScopeEvidence(store, { kind: 'global' })
    expect(partial('mem_g')).toEqual({ kind: 'unknown' })
    expect(partial('mem_none')).toEqual({ kind: 'unknown' })
  })
})
