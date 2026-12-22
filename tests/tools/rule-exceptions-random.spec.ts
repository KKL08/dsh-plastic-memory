import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { DatabaseSync } from 'node:sqlite'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { exceptionWorld, pairEntryOf, ruleEntryOf, ws, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { executeConfirm } from '../../src/tools/confirm.ts'
import { SnapshotCache, prereadSnapshot } from '../../src/runtime.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { exceptionNotes, EXCEPTION_NOTES } from '../../src/governance/rule-exceptions.ts'
import { readExceptionRows, type RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import { scanContentFingerprint } from '../../src/governance/changeset.ts'
import { workspaceDirName } from '../../src/storage/paths.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { PendingDecision, SettledVerdict } from '../../src/governance/schema.ts'

// 随机交错：模型判例外和矛盾、用户裁决、撤销、改记忆、改规则、删项目、清表、删库穿插同步和冻结。
// 每次同步之后表里的行等于参照实现按同一时刻的状态算出的；每次冻结的标注集合等于参照实现按读到的行和预读记录算出的。
// 参照实现独立写一遍来源、覆盖、证据的判定，不调被测的判定函数。

const SEED = 20261115
const ROUNDS = 60
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const RULES = ['注释用英文', '提交前跑测试'] as const
const G = ['mem_g0', 'mem_g1'] as const
const P = ['mem_p0', 'mem_p1'] as const

type Other = { rule: 0 | 1 } | { p: 0 | 1 }
type Op =
  | { op: 'report'; kind: 'exception' | 'conflict'; g: 0 | 1; other: Other }
  | { op: 'resolve'; pick: number; verdict: 'exception' | 'keep-left' | 'dismiss' | 'not-conflict' }
  | { op: 'undo'; pick: number }
  | { op: 'edit-g'; g: 0 | 1 }
  | { op: 'edit-p'; p: 0 | 1 }
  | { op: 'delete-p'; p: 0 | 1 }
  | { op: 'expire-p'; p: 0 | 1 }
  | { op: 'rules'; mask: 0 | 1 | 2 | 3 }
  | { op: 'delete-project' }
  | { op: 'clear-table' }
  | { op: 'delete-db' }
  | { op: 'sync' }
  | { op: 'freeze' }

const bit = fc.constantFrom(0 as const, 1 as const)
const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 8, arbitrary: fc.record({ op: fc.constant('report' as const), kind: fc.constantFrom('exception' as const, 'conflict' as const), g: bit, other: fc.oneof(fc.record({ rule: bit }), fc.record({ p: bit })) }) },
  { weight: 5, arbitrary: fc.record({ op: fc.constant('resolve' as const), pick: fc.nat(20), verdict: fc.constantFrom('exception' as const, 'keep-left' as const, 'dismiss' as const, 'not-conflict' as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('undo' as const), pick: fc.nat(20) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('edit-g' as const), g: bit }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('edit-p' as const), p: bit }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('delete-p' as const), p: bit }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('expire-p' as const), p: bit }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant('rules' as const), mask: fc.constantFrom(0 as const, 1 as const, 2 as const, 3 as const) }) },
  { weight: 1, arbitrary: fc.constant({ op: 'delete-project' as const }) },
  { weight: 1, arbitrary: fc.constant({ op: 'clear-table' as const }) },
  { weight: 1, arbitrary: fc.constant({ op: 'delete-db' as const }) },
  { weight: 3, arbitrary: fc.constant({ op: 'sync' as const }) },
  { weight: 3, arbitrary: fc.constant({ op: 'freeze' as const }) },
)

// —— 参照实现 ——

const isLive = (r: MemoryRecord | undefined, now: number) =>
  r !== undefined && r.status === 'active' && (r.validFrom === undefined || r.validFrom <= now) && (r.validTo === undefined || r.validTo > now)
type Ref = 'ok' | 'bad' | 'unknown'
const join3 = (xs: Ref[]): Ref => (xs.includes('bad') ? 'bad' : xs.includes('unknown') ? 'unknown' : 'ok')

interface World { w: ExceptionWorld; W: string; rules: Set<string> }

/** 此刻每份副本：全局按 id 取全局那份；项目记忆目录还在时取 W 那份，不在时不知道。 */
async function copiesNow(x: World) {
  // 同 id 有在用的那份就取它（归档里的旧副本不遮住它）
  const read = async (scope: Parameters<ExceptionWorld['e']['store']['readRaw']>[0]) => {
    const out = new Map<string, MemoryRecord>()
    for (const { record } of (await x.w.e.store.readRaw(scope, { includeArchive: true })).records) {
      if (!out.has(record.id) || record.status === 'active') out.set(record.id, record)
    }
    return out
  }
  const globals = await read({ kind: 'global' })
  const isListed = (await x.w.e.store.listWorkspaceDirs()).entries.some(e => e.workspacePath === x.W)
  const locals = isListed ? await read({ kind: 'workspace', workspacePath: x.W }) : undefined
  const now = x.w.e.clock.now
  return (label: string, id: string, fp: string | undefined): Ref => {
    if (fp === undefined) return 'unknown'
    if (label !== 'global' && locals === undefined) return 'unknown'
    const r = (label === 'global' ? globals : locals!).get(id)
    return isLive(r, now) && scanContentFingerprint(r!) === fp ? 'ok' : 'bad'
  }
}

interface RefSource { id: string; isUser: boolean; key: string; row: RuleExceptionRow; state: Ref }

async function referenceRows(x: World, entries: readonly PendingDecision[]): Promise<RuleExceptionRow[]> {
  const copy = await copiesNow(x)
  const fpOf = (e: PendingDecision, label: string, id: string) => e.memberScanFingerprints?.[JSON.stringify([label, id])]
  const ruleRef = (ruleText: string | undefined): Ref => (ruleText !== undefined && x.rules.has(ruleText) ? 'ok' : 'bad')
  const ruleTextOf = (ruleId: string) => RULES.find(t => x.w.target(x.W, t).ruleId === ruleId)
  /** 关系键和三方状态（成员缺指纹的算不知道）。 */
  const facts = (e: PendingDecision) => {
    if (e.baselineTarget !== undefined) {
      const g = e.memoryIds[0]!
      return { key: `${g}|rule|${e.baselineTarget.ruleId}`, state: join3([copy('global', g, fpOf(e, 'global', g)), ruleRef(ruleTextOf(e.baselineTarget.ruleId))]) }
    }
    const [g, p] = e.workspaces![0] === 'global' ? e.memoryIds : [e.memoryIds[1]!, e.memoryIds[0]!]
    return { key: `${g}|memory|${p}`, state: join3([copy('global', g!, fpOf(e, 'global', g!)), copy(x.W, p!, fpOf(e, x.W, p!))]) }
  }
  const sources: RefSource[] = []
  for (const e of entries) {
    const kind = e.kind ?? 'conflict'
    const verdict = e.settled?.verdict
    const isUser = verdict === 'exception' && (kind === 'conflict' || kind === 'rule-conflict')
    const isModel = (kind === 'exception' || kind === 'rule-exception') && (verdict === undefined || verdict === 'dismiss')
    if (!isUser && !isModel) continue
    const g = e.baselineTarget !== undefined ? e.memoryIds[0]! : e.workspaces![0] === 'global' ? e.memoryIds[0]! : e.memoryIds[1]!
    const gfp = fpOf(e, 'global', g)
    if (gfp === undefined) continue
    const f = facts(e)
    if (e.baselineTarget !== undefined) {
      sources.push({ id: e.id, isUser, key: f.key, state: f.state, row: { workspace: x.W, memoryId: g, memoryFingerprint: gfp, counterpart: { kind: 'rule', file: e.baselineTarget.file, ruleId: e.baselineTarget.ruleId } } })
    } else {
      const p = e.memoryIds.find(id => id !== g)!
      const pfp = fpOf(e, x.W, p)
      if (pfp === undefined) continue
      sources.push({ id: e.id, isUser, key: f.key, state: f.state, row: { workspace: x.W, memoryId: g, memoryFingerprint: gfp, counterpart: { kind: 'memory', memoryId: p, fingerprint: pfp } } })
    }
  }
  const contradicting = entries.filter((e) => {
    const kind = e.kind ?? 'conflict'
    const isConflict = kind === 'conflict' || kind === 'rule-conflict' || (kind === 'important-pending' && e.dreamsHold?.fromKind === 'conflict')
    return isConflict && (e.settled === undefined || ['keep-left', 'keep-right', 'plan-applied', 'adopt'].includes(e.settled.verdict))
  }).map(facts)
  const kept = sources.filter(s => s.state === 'ok' && (s.isUser || !contradicting.some(c => c.key === s.key && c.state !== 'bad')))
  const byKey = new Map<string, RefSource>()
  for (const s of kept) {
    const cur = byKey.get(s.key)
    if (cur === undefined || (s.isUser && !cur.isUser) || (s.isUser === cur.isUser && s.id < cur.id)) byKey.set(s.key, s)
  }
  return [...byKey.values()].map(s => s.row)
}

function referenceNotes(W: string, rows: readonly RuleExceptionRow[], records: readonly MemoryRecord[], now: number): Map<string, string> {
  const out = new Map<string, string>()
  for (const row of rows) {
    const g = records.find(r => r.id === row.memoryId && r.scope === 'global')
    if (!isLive(g, now) || scanContentFingerprint(g!) !== row.memoryFingerprint) continue
    if (row.counterpart.kind === 'memory') {
      const c = row.counterpart
      const p = records.find(r => r.id === c.memoryId && r.scope === 'workspace' && r.workspacePath === W)
      if (!isLive(p, now) || scanContentFingerprint(p!) !== c.fingerprint) continue
      if (!out.has(row.memoryId)) out.set(row.memoryId, EXCEPTION_NOTES.memory)
    } else out.set(row.memoryId, EXCEPTION_NOTES.rule)
  }
  return out
}

/** 冻结文本里出现的标注：成员行、必读全文行都以「- [id]」开头。 */
function notesIn(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split('\n')) {
    const id = /^- \[([^\]]+)\]/.exec(line)?.[1]
    if (id === undefined) continue
    for (const note of [EXCEPTION_NOTES.rule, EXCEPTION_NOTES.memory]) if (line.includes(note)) out.set(id, note)
  }
  return out
}

const sortRows = (rows: readonly RuleExceptionRow[]) => [...rows].map(r => JSON.stringify(r)).sort()

// —— 执行 ——

/** 序列确实走到了有行的同步、有标注的冻结（防止断言恒为空集）。 */
const seen = { rows: 0, notes: 0 }

async function play(ops: readonly Op[]): Promise<void> {
  const w = await exceptionWorld()
  try {
    const W = await w.project('w')
    const x: World = { w, W, rules: new Set(RULES) }
    const setRules = () => { w.layers[W] = [...x.rules].length === 0 ? [] : [w.file(W, [...x.rules].join('\n\n'))] }
    setRules()
    for (const id of G) await w.put({ id, content: `${id} 的内容` })
    for (const id of P) await w.put({ id, scope: 'workspace', workspacePath: W, content: `${id} 的内容` })
    let edits = 0
    const current = async (scope: 'global' | 'workspace', id: string) =>
      (await w.e.store.readRaw(scope === 'global' ? { kind: 'global' } : { kind: 'workspace', workspacePath: W })).records.map(l => l.record).find(r => r.id === id && r.status === 'active')
    const entries = async () => (await w.e.pending.list()).map(([, e]) => e).sort((a, b) => (a.id < b.id ? -1 : 1))
    for (const [step, o] of ops.entries()) {
      const at = `第 ${step} 步 ${JSON.stringify(o)}`
      w.e.clock.now += 10
      switch (o.op) {
        case 'report': {
          const g = await current('global', G[o.g])
          if (g === undefined) break
          if ('rule' in o.other) {
            await w.entry(ruleEntryOf(o.kind === 'exception' ? 'rule-exception' : 'rule-conflict', g, w.target(W, RULES[o.other.rule])))
          } else {
            const p = await current('workspace', P[o.other.p])
            if (p !== undefined) await w.entry(pairEntryOf(o.kind === 'exception' ? 'exception' : undefined, g, p))
          }
          break
        }
        case 'resolve': {
          const open = (await entries()).filter(e => e.settled === undefined)
          const e = open[o.pick % Math.max(open.length, 1)]
          if (e === undefined) break
          const kind = e.kind ?? 'conflict'
          if (o.verdict === 'exception' && (kind === 'conflict' || kind === 'rule-conflict')) {
            await executeConfirm({ action: 'resolve', decisionId: e.id, verdict: 'exception' }, { workspacePath: W, allowCrossWorkspace: true } as never, w.confirmDeps())
          } else await w.e.decisions.settle(e.id, o.verdict as SettledVerdict, w.e.clock.now)
          break
        }
        case 'undo': {
          const settled = (await entries()).filter(e => e.settled !== undefined)
          const e = settled[o.pick % Math.max(settled.length, 1)]
          if (e !== undefined) await w.e.decisions.unsettle(e.id)
          break
        }
        case 'edit-g': {
          const g = await current('global', G[o.g])
          if (g !== undefined) await w.put({ ...g, content: `${g.id} 改过 ${++edits}` })
          break
        }
        case 'edit-p': {
          const p = await current('workspace', P[o.p])
          if (p !== undefined) await w.put({ ...p, content: `${p.id} 改过 ${++edits}` })
          break
        }
        case 'delete-p': {
          const p = await current('workspace', P[o.p])
          if (p !== undefined) await w.e.store.softDelete(p, { at: ws(W), now: w.e.clock.now })
          break
        }
        case 'expire-p': {
          const p = await current('workspace', P[o.p])
          if (p !== undefined) await w.put({ ...p, validTo: w.e.clock.now + 5 })
          break
        }
        case 'rules':
          x.rules = new Set(RULES.filter((_, i) => (o.mask & (1 << i)) !== 0))
          setRules()
          break
        case 'delete-project':
          await rm(join(w.e.memoryRoot, workspaceDirName(W)), { recursive: true, force: true })
          break
        case 'clear-table': {
          const db = new DatabaseSync(w.dbPath)
          try { db.exec('DELETE FROM rule_exceptions') } catch { /* 表还没建 */ } finally { db.close() }
          break
        }
        case 'delete-db':
          w.e.db.close()
          for (const suffix of ['', '-wal', '-shm']) await rm(w.dbPath + suffix, { force: true })
          break
        case 'sync': {
          await w.scan(ws(W))
          const expected = await referenceRows(x, await entries())
          expect(sortRows(w.rows(W)), at).toEqual(sortRows(expected))
          seen.rows += expected.length
          break
        }
        case 'freeze': {
          const cache = new SnapshotCache({
            store: w.e.store, registry, budget: 100_000, now: () => w.e.clock.now,
            exceptionNotesOf: (workspacePath, records, now) => exceptionNotes(workspacePath, readExceptionRows(w.dbPath, workspacePath), records, now),
          })
          const rows = readExceptionRows(w.dbPath, W)
          const records = (await prereadSnapshot(w.e.store, W)).records
          const session = {}
          cache.setWorkspacePath(session, W)
          const text = (await cache.assemble(session)) ?? ''
          const expected = referenceNotes(W, rows, records, w.e.clock.now)
          expect(notesIn(text), at).toEqual(expected)
          seen.notes += expected.size
          break
        }
      }
    }
  } finally {
    await w.close()
  }
}

describe('随机交错', () => {
  it(`同步结果和冻结标注都等于参照实现（种子 ${SEED}，${ROUNDS} 轮）`, async () => {
    await fc.assert(fc.asyncProperty(fc.array(opArb, { minLength: 12, maxLength: 24 }), play), { seed: SEED, numRuns: ROUNDS, endOnFailure: true })
    expect(seen.rows).toBeGreaterThan(0)
    expect(seen.notes).toBeGreaterThan(0)
  }, 120_000)
})
