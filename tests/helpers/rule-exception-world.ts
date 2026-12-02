import { chmod, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { checkupEnv, CHECKUP_NOW, type CheckupEnv } from './checkup-env.ts'
import { layeredInstructions, withRenderedInstructions, type LayeredFile } from './instructions.ts'
import { record } from './record.ts'
import { InMemoryKvTable } from './in-memory-kv.ts'
import { readExceptionRows, type RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import { CHECKUP_CACHE_FILE } from '../../src/storage/paths.ts'
import { memberScanFingerprints } from '../../src/governance/checkup-plan.ts'
import { ruleId } from '../../src/governance/instruction-rules.ts'
import { exceptionNotes } from '../../src/governance/rule-exceptions.ts'
import { SnapshotStore } from '../../src/governance/snapshots.ts'
import type { InstructionFiles } from '../../src/governance/instructions.ts'
import type { BaselineTarget, MemorySnapshot, PendingDecision, SettledVerdict } from '../../src/governance/schema.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import type { ScanInput, ScanToolResult } from '../../src/tools/scan.ts'
import type { ConfirmToolDeps } from '../../src/tools/confirm.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { scopeKey, type Scope } from '../../src/scope.ts'

/** 例外表测试的世界：记忆是真文件、体检结果库是真 SQLite、账本在内存，指令文件按层给固定内容（文件路径在真实的项目目录下）。 */

export const GLOBAL: Scope = { kind: 'global' }
export const ws = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })

/** 模型桩的一条发现：成员都在这一批里、规则文字（子串）在规则条段里才报。 */
export interface WorldFinding { type: 'conflict' | 'exception'; ids: readonly string[]; rule?: string }

export interface WorldModel extends SemanticLlm {
  findings: WorldFinding[]
  calls: number
}

export function worldModel(findings: WorldFinding[] = []): WorldModel {
  const m: WorldModel = {
    provider: 'stub', model: 'model-a', findings, calls: 0,
    complete: async input => {
      if (input.system.includes('多个项目（workspace）')) return '{"duplicates":[]}'
      m.calls++
      const ids = [...input.user.matchAll(/^- id=(\S+)/gm)].map(x => x[1]!)
      const rules = [...input.user.matchAll(/^- rule=(R\d+) (.*)$/gm)].map(x => ({ id: x[1]!, text: x[2]! }))
      const out = m.findings.flatMap(f => {
        if (!f.ids.every(id => ids.includes(id))) return []
        if (f.rule === undefined) return [{ type: f.type, memoryIds: f.ids, summary: '范围不同', suggestedAction: '处理' }]
        const rule = rules.find(r => r.text.includes(f.rule!))
        return rule === undefined ? [] : [{ type: f.type, memoryIds: f.ids, summary: '和规则不一致', suggestedAction: '处理', rule: rule.id }]
      })
      return JSON.stringify({ findings: out })
    },
  }
  return m
}

export interface ExceptionWorld {
  e: CheckupEnv
  /** 每层的指令文件；'unavailable' 时整个范围取不到。 */
  layers: Record<string, LayeredFile[] | 'unavailable'>
  /** 指令文件被读了几次（按作用域键）。 */
  reads: Map<string, number>
  /** 每次读完指令文件、交回之前调（按作用域键），用来在锁外读取完成之后插入别的操作。 */
  onRead: ((key: string) => Promise<void> | void) | undefined
  dbPath: string
  project(name: string): Promise<string>
  /** 一份指令文件：项目层放在项目目录下。 */
  file(layer: string, text: string, extra?: Partial<LayeredFile>): LayeredFile
  put(partial: Partial<MemoryRecord> & { id: string }): Promise<MemoryRecord>
  scan(target: Scope | 'checkup' | readonly string[], llm?: SemanticLlm | null, extra?: Partial<ScanInput>): Promise<ScanToolResult>
  rows(workspace: string): RuleExceptionRow[]
  /** 冻结时的核对，读法同接线：只读读表、按给的记录核对。 */
  notes(workspace: string, records: readonly MemoryRecord[]): Map<string, string>
  entry(e: PendingDecision): Promise<PendingDecision>
  target(workspace: string, text: string, file?: string): BaselineTarget
  confirmDeps(): ConfirmToolDeps
  /** 把目录设成读不了（用例结束时恢复）。 */
  lock(dir: string): Promise<void>
  close(): Promise<void>
}

let seq = 0
/** 账本条目：id 按造的先后递增（字典序同先后）。 */
export function ledgerEntry(partial: Partial<PendingDecision>): PendingDecision {
  return { id: `pd_${(++seq).toString().padStart(6, '0')}`, memoryIds: [], summary: 's', firstSeenAt: CHECKUP_NOW, ...partial }
}
export const settledAs = (verdict: SettledVerdict, at = CHECKUP_NOW) => ({ settled: { verdict, at } })

/** 全局记忆 g 对 W 层一条规则的条目。 */
export function ruleEntryOf(kind: 'rule-conflict' | 'rule-exception', g: MemoryRecord, target: BaselineTarget, extra: Partial<PendingDecision> = {}): PendingDecision {
  return ledgerEntry({
    kind, memoryIds: [g.id], workspaces: ['global'], baselineRef: target.file, baselineTarget: target,
    memberScanFingerprints: memberScanFingerprints([g]), fingerprint: 'f', ...extra,
  })
}

/** 全局记忆 g 和项目记忆 p 的横向条目（kind 缺省为冲突）。 */
export function pairEntryOf(kind: PendingDecision['kind'], g: MemoryRecord, p: MemoryRecord, extra: Partial<PendingDecision> = {}): PendingDecision {
  return ledgerEntry({
    ...(kind !== undefined && kind !== 'conflict' ? { kind } : {}), memoryIds: [g.id, p.id], workspaces: ['global', p.workspacePath!],
    memberScanFingerprints: memberScanFingerprints([g, p]), fingerprint: 'f', ...extra,
  })
}

/** opts 原样交给 checkupEnv（账本带不带锁、给定的记忆根写锁和临时目录）。 */
export async function exceptionWorld(opts: Pick<Parameters<typeof checkupEnv>[0] & {}, 'isLedgerLocked' | 'lock' | 'root'> = {}): Promise<ExceptionWorld> {
  const layers: ExceptionWorld['layers'] = {}
  const reads = new Map<string, number>()
  const read = withRenderedInstructions(async (scope: Scope): Promise<InstructionFiles> => {
    reads.set(scopeKey(scope), (reads.get(scopeKey(scope)) ?? 0) + 1)
    const keys = scope.kind === 'global' ? ['global'] : ['global', scopeKey(scope)]
    const picked = keys.map(k => layers[k] ?? [])
    if (picked.includes('unavailable')) return { kind: 'unavailable', reason: 'EACCES' }
    const files = picked.flat() as LayeredFile[]
    const result: InstructionFiles = files.length === 0 ? { kind: 'none' } : layeredInstructions(files)
    await w.onRead?.(scopeKey(scope))
    return result
  })
  const e = await checkupEnv({ instructions: read, ...opts })
  const home = join(e.root, 'home')
  await mkdir(home, { recursive: true })
  const restore: string[] = []
  let tick = 0
  const dbPath = join(e.root, CHECKUP_CACHE_FILE)
  const w: ExceptionWorld = {
    e, layers, reads, dbPath, onRead: undefined,
    project: async name => {
      const dir = join(e.root, 'projects', name)
      await mkdir(dir, { recursive: true })
      return dir
    },
    file: (layer, text, extra = {}) => ({ layer, text, path: join(layer === 'global' ? home : layer, extra.file ?? 'AGENTS.md'), ...extra }),
    put: async partial => {
      const r = record({ name: partial.id, updatedAt: CHECKUP_NOW + ++tick, ...partial })
      await e.store.put(r, r.scope === 'workspace' ? ws(r.workspacePath!) : GLOBAL)
      return r
    },
    scan: (target, llm = null, extra = {}) => {
      e.clock.now += 1000
      const t: ScanInput['target'] = target === 'checkup' ? { kind: 'checkup' }
        : Array.isArray(target) ? { kind: 'checkup', workspaces: target as readonly string[] }
          : { kind: 'scope', scope: target as Scope }
      // 单项目体检按当前项目发起（没有记忆目录的项目也认得）
      const current = t.kind === 'scope' && t.scope.kind === 'workspace' ? { currentWorkspace: t.scope.workspacePath } : {}
      return e.scan({ llm, target: t, startedAt: e.clock.now, ...current, ...extra })
    },
    rows: workspace => readExceptionRows(dbPath, workspace),
    notes: (workspace, records) => exceptionNotes(workspace, readExceptionRows(dbPath, workspace), records, e.clock.now),
    entry: async entry => {
      await e.pending.put(entry.id, entry)
      return entry
    },
    target: (workspace, text, file = 'AGENTS.md') => ({ layer: workspace, file, ruleId: ruleId(text), path: join(workspace, file) }),
    confirmDeps: () => ({
      store: e.store, decisions: e.decisions, snapshots: new SnapshotStore(new InMemoryKvTable<MemorySnapshot>()), instructions: e.deps.instructions,
      now: () => e.clock.now, exceptions: e.db, log: { info() {}, warn: (...args: unknown[]) => { e.logs.push(args.map(String).join(' ')) }, error() {} },
    }),
    lock: async dir => {
      restore.push(dir)
      await chmod(dir, 0o000)
    },
    close: async () => {
      for (const dir of restore) await chmod(dir, 0o755).catch(() => {})
      await e.close()
    },
  }
  return w
}
