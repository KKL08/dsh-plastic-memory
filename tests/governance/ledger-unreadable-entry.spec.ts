import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PendingDecisionsStore, type PendingTable, type UpsertInput } from '../../src/governance/decisions.ts'
import type { PendingDecision, PendingKind } from '../../src/governance/schema.ts'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import { STATE_DIR } from '../../src/storage/paths.ts'
import { InMemoryKvTable } from '../helpers/in-memory-kv.ts'
import { sidecarSchemas } from '../helpers/sidecar-schemas.ts'

// 账本里有一条和这次挂账无关、读不出的条目时，挂账照旧：可读的条目照样参与匹配、合并、结清命中，
// 读没读全只影响例外能不能直接记成已忽略（这里一律不会）。表不带完整性读取时可读条目同样参与匹配。

const NOW = 1_800_000_000_000
const W = '/proj/w'
const TARGET = { layer: W, file: 'AGENTS.md', ruleId: 'r1', path: join(W, 'AGENTS.md') }

type Case = { kind: PendingKind; verdict: 'dismiss' | 'keep-local'; input: UpsertInput }
const pairInput = (kind: PendingKind): UpsertInput => ({
  ...(kind !== 'conflict' ? { kind } : {}), memoryIds: ['mem_a', 'mem_b'], workspaces: ['global', 'global'], summary: `${kind} 报的`, fingerprint: 'fp',
})
const ruleInput = (kind: PendingKind): UpsertInput => ({
  kind, memoryIds: ['mem_a'], workspaces: ['global'], baselineRef: 'AGENTS.md', baselineTarget: TARGET, summary: `${kind} 报的`, fingerprint: 'fp',
})
const CASES: Case[] = [
  { kind: 'conflict', verdict: 'dismiss', input: pairInput('conflict') },
  { kind: 'rule-conflict', verdict: 'dismiss', input: ruleInput('rule-conflict') },
  { kind: 'missed-change', verdict: 'dismiss', input: pairInput('missed-change') },
  { kind: 'premise-changed', verdict: 'dismiss', input: pairInput('premise-changed') },
  { kind: 'cross-duplicate', verdict: 'dismiss', input: pairInput('cross-duplicate') },
  { kind: 'exception', verdict: 'dismiss', input: pairInput('exception') },
  { kind: 'rule-exception', verdict: 'dismiss', input: ruleInput('rule-exception') },
  { kind: 'promote-candidate', verdict: 'keep-local', input: { kind: 'promote-candidate', memoryIds: ['mem_a'], workspaces: [W], summary: '候选', fingerprint: 'fp' } },
]
const always = async () => true

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-ledger-unreadable-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

/** 侧表上的账本，另放一个解析不了的条目文件（和这次挂账无关）。 */
async function brokenLedger(): Promise<{ table: PendingTable; s: PendingDecisionsStore }> {
  const sidecar = new SidecarStore({ root, schemas: sidecarSchemas, log: { info() {}, warn() {}, error() {} } })
  const dir = join(root, STATE_DIR, 'pending')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'pd_broken.json'), '{ 不是 JSON', 'utf8')
  const s = new PendingDecisionsStore(sidecar.pending)
  expect((await s.listAllChecked()).isComplete).toBe(false)
  return { table: sidecar.pending, s }
}

/** 只有 list 的表：不提供带完整性的读取。 */
function plainLedger(): { table: PendingTable; s: PendingDecisionsStore } {
  const inner = new InMemoryKvTable<PendingDecision>()
  const table: PendingTable = {
    get: k => inner.get(k), list: () => inner.list(), put: (k, v) => inner.put(k, v), delete: k => inner.delete(k),
    deleteIf: (k, f) => inner.deleteIf(k, f), claim: k => inner.claim(k),
  }
  return { table, s: new PendingDecisionsStore(table) }
}

const existingOf = (c: Case, id: string, extra: Partial<PendingDecision> = {}): PendingDecision => {
  const { recheck: _r, canDismissOnArrival: _c, ...rest } = c.input
  return { id, ...rest, ...(c.input.kind !== undefined && c.input.kind !== 'conflict' ? { kind: c.input.kind } : {}), firstSeenAt: NOW - 1, ...extra }
}
const readable = async (table: PendingTable) => (await table.list()).map(([, e]) => e)

describe.each([
  ['账本里有一个读不出的条目文件', brokenLedger],
  ['表不提供带完整性的读取', async () => plainLedger()],
] as const)('%s', (_name, make) => {
  describe.each(CASES)('$kind', (c) => {
    it('没有目标条目时照常新建；例外不直接记成已忽略', async () => {
      const { table, s } = await make()
      const r = await s.upsert({ ...c.input, canDismissOnArrival: always }, NOW)
      expect(r.created).toBe(true)
      expect(r.isDismissedOnArrival).toBeUndefined()
      const all = await readable(table)
      expect(all).toHaveLength(1)
      expect(all[0]!.settled).toBeUndefined()
    })

    it('已有可读的未决条目时沿用原 id，条目数不增加；例外不直接记成已忽略', async () => {
      const { table, s } = await make()
      await table.put('pd_open', existingOf(c, 'pd_open'))
      const r = await s.upsert({ ...c.input, canDismissOnArrival: always }, NOW)
      expect(r).toMatchObject({ created: false, entry: { id: 'pd_open' } })
      expect(r.isDismissedOnArrival).toBeUndefined()
      const all = await readable(table)
      expect(all.map(e => e.id)).toEqual(['pd_open'])
      expect(all[0]!.settled).toBeUndefined()
    })

    it('已有仍成立的同种类结清时照常命中，不挂账', async () => {
      const { table, s } = await make()
      await table.put('pd_settled', existingOf(c, 'pd_settled', { settled: { verdict: c.verdict, at: NOW - 1 } }))
      const r = await s.upsert({ ...c.input, canDismissOnArrival: always }, NOW)
      expect(r).toMatchObject({ settled: true, entry: { id: 'pd_settled' } })
      expect((await readable(table)).map(e => e.id)).toEqual(['pd_settled'])
    })
  })
})
