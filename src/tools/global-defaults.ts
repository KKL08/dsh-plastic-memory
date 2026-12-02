import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { CheckupCache, RuleExceptionRow } from '../storage/checkup-cache.ts'
import type { GlobalDefaultState, PendingDecisionsStore } from '../governance/decisions.ts'
import { scanContentFingerprint } from '../governance/changeset.ts'
import { chooseSources, copyState, exceptionSourceOf, globalDefaultFingerprint, globalDefaults, ruleQuote, snapshotText, type ExceptionSource } from '../governance/rule-exceptions.ts'
import { kindOf, type DefaultProject } from '../governance/schema.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { CopyEvidence } from '../governance/premise-check.ts'
import { maskSecretSurface } from '../secrets.ts'
import { GLOBAL_SCOPE_KEY } from '../scope.ts'
import { readScopeEvidence } from './workspace-gate.ts'

/** 同步「几个项目另有规定」卡要的：记忆表（写入段、读作用域），账本，体检结果库（读整张例外表），日志。 */
export interface GlobalDefaultsDeps {
  store: Pick<MemoryStore, 'writeSection' | 'isExclusive' | 'readRaw' | 'listWorkspaceDirs'>
  decisions: Pick<PendingDecisionsStore, 'readGlobalDefaultLedger' | 'syncGlobalDefault'>
  resultsDb: Pick<CheckupCache, 'readAllExceptions'>
  log: MemoryLogger
}

/** 卡上一个项目最多列几处规定：其余只计数。 */
const COUNTERPARTS_SHOWN = 3

/**
 * 体检收尾按整张例外表同步每条全局记忆的「几个项目另有规定」卡。整步在一个写入段里：判定用的表、账本、全局作用域证据都在段内读，段外不读；
 * 账本只完整读一次，本段的写入跟着更新它的索引（段内持根写锁，别处写不了账本；每条重读会让候选多时别处的记忆写入等到超时）。
 * 写锁不是跨进程互斥、表读不了、账本没读全：整步不做。候选是表里出现的全局记忆加账本里有未决卡的，按 id 依次处理，每条开头调 checkpoint：
 * 行指纹混杂、全局作用域读不全（证据 unknown）的不挂不撤；表里没有、全局记忆改过或不在用（表里是旧行）的按空集撤；其余按表里的项目集合挂或刷新。
 * 账本操作回锁不可用：从这条停下，后面的不做；回认领不到：跳过这条。项目清单快照交给账本惰性取，每个项目的证据本段内最多读一次。
 */
export async function syncGlobalDefaults(deps: GlobalDefaultsDeps, now: number, checkpoint: () => void): Promise<void> {
  await deps.store.writeSection(async () => {
    if (!deps.store.isExclusive()) return
    const rows = deps.resultsDb.readAllExceptions()
    if (rows === undefined) return
    const ledger = await deps.decisions.readGlobalDefaultLedger()
    if (ledger === undefined) return
    const agg = globalDefaults(rows)
    const opens = ledger.entries.filter(e => kindOf(e) === 'global-default' && e.settled === undefined).map(e => e.memoryIds[0]!)
    const candidates = [...new Set([...agg.keys(), ...opens])].sort()
    const globalCopy = await readScopeEvidence(deps.store, { kind: 'global' })
    const sources = ledger.entries.flatMap(e => exceptionSourceOf(e) ?? [])
    const workspaceEvidence = new Map<string, Promise<(id: string) => CopyEvidence>>()
    const evidenceOf = (workspace: string) => {
      let ev = workspaceEvidence.get(workspace)
      if (ev === undefined) workspaceEvidence.set(workspace, ev = readScopeEvidence(deps.store, { kind: 'workspace', workspacePath: workspace }))
      return ev
    }
    for (const memoryId of candidates) {
      checkpoint()
      const set = agg.get(memoryId)
      const evidence = globalCopy(memoryId)
      if (set?.kind === 'mixed' || evidence.kind === 'unknown') continue
      const state: GlobalDefaultState = set === undefined || copyState(set.memoryFingerprint, evidence, now) !== 'valid' || set.workspaces.length < 2
        ? { kind: 'empty' }
        : { kind: 'set', memoryFingerprint: set.memoryFingerprint, workspaces: set.workspaces, cardFingerprint: globalDefaultFingerprint(set.memoryFingerprint, set.workspaces) }
      const rowsOfG = set?.kind === 'ok' ? set.rows : []
      const r = await deps.decisions.syncGlobalDefault({ memoryId, state, snapshot: () => snapshotOf(memoryId, rowsOfG, sources, evidenceOf) }, ledger, now, checkpoint)
      if (r === 'lock-unavailable') {
        deps.log.warn('[plastic-memory] 「几个项目另有规定」卡这次没同步完（写锁不是跨进程互斥），下次体检再同步')
        return
      }
    }
  })
}

/**
 * 一条全局记忆的项目清单快照：每个项目一项（按路径排），对方规则在前（按文件、规则 id）、记忆在后（按 id），最多留 3 处，其余计数。
 * 规则的原话取账本里落在这个项目、这条全局记忆的全局副本、这条规则、记下的全局记忆指纹都等于这一行的来源（chooseSources 选第一条），
 * 从它的出处里取（ruleQuote）；项目记忆读得到且扫描指纹等于行上记的才给原话（先遮整条记录的密钥，摘要非空取摘要、否则取正文）。
 * 取不到的原话为空串，这一处仍列着。文件名、原话都过 snapshotText。
 */
async function snapshotOf(
  memoryId: string, rows: readonly RuleExceptionRow[], sources: readonly ExceptionSource[], evidenceOf: (workspace: string) => Promise<(id: string) => CopyEvidence>,
): Promise<DefaultProject[]> {
  const byWorkspace = new Map<string, RuleExceptionRow[]>()
  for (const row of rows) byWorkspace.set(row.workspace, [...byWorkspace.get(row.workspace) ?? [], row])
  const projects: DefaultProject[] = []
  for (const workspace of [...byWorkspace.keys()].sort()) {
    const sorted = [...byWorkspace.get(workspace)!].sort(byCounterpart)
    const shown = sorted.slice(0, COUNTERPARTS_SHOWN)
    const counterparts: DefaultProject['counterparts'] = []
    for (const row of shown) {
      const c = row.counterpart
      if (c.kind === 'rule') {
        const matching = sources.filter(s => s.workspace === workspace && s.memory.scopeKey === GLOBAL_SCOPE_KEY && s.memory.memoryId === memoryId
          && s.memory.fingerprint === row.memoryFingerprint && s.counterpart.kind === 'rule' && s.counterpart.target.file === c.file && s.counterpart.target.ruleId === c.ruleId)
        const ref = chooseSources(matching)[0]?.entry.baselineRef
        counterparts.push({ kind: 'rule', file: snapshotText(c.file), quote: snapshotText(ref === undefined ? '' : ruleQuote(ref, c.file)) })
      } else {
        const ev = (await evidenceOf(workspace))(c.memoryId)
        counterparts.push({ kind: 'memory', quote: snapshotText(ev.kind === 'found' && scanContentFingerprint(ev.record) === c.fingerprint ? memoryQuote(ev.record) : '') })
      }
    }
    projects.push({ workspace, counterparts, moreCount: sorted.length - shown.length })
  }
  return projects
}

/** 项目记忆给卡上的原话：整条记录先遮密钥（同卡片口径），摘要非空取摘要，否则取正文。 */
function memoryQuote(record: MemoryRecord): string {
  const masked = maskSecretSurface(record)
  return masked.summary.trim() !== '' ? masked.summary : masked.content
}

/** 同一个项目里的对方：规则在前（按文件、规则 id），记忆在后（按 id）。 */
function byCounterpart(a: RuleExceptionRow, b: RuleExceptionRow): number {
  const key = (r: RuleExceptionRow) => (r.counterpart.kind === 'rule' ? ['0', r.counterpart.file, r.counterpart.ruleId] : ['1', r.counterpart.memoryId])
  const [x, y] = [key(a), key(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] !== y[i]) return (x[i] ?? '') < (y[i] ?? '') ? -1 : 1
  }
  return 0
}
