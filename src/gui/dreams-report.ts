import type { MemoryStore } from '../store.ts'
import { maskSecretSurface, maskSecrets } from '../secrets.ts'
import { scopeKey, scopeOfLedger, type Scope } from '../scope.ts'
import { kindOf, type DreamsInvestigation, type DreamsUndoneChange, type PendingDecision, type ReviewDraftRecord } from '../governance/schema.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import type { CheckupRecordStore } from '../governance/checkup-records.ts'
import { isRunUnstopped, type DreamsLastResult, type DreamsState, type DreamsStore } from '../governance/dreams-records.ts'
import { readCheckupDuties } from '../governance/dreams-gate.ts'
import { fieldDigest, firstRevertBlock, type ChangeReceipt, type ReceiptField } from '../governance/changeset.ts'
import { relationCheckAmong } from '../governance/touched-rule.ts'
import type { IndexReceipt } from '../governance/schema.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { isCompleteRead } from '../storage/table.ts'
import { hasPendingReceipts } from '../tools/changeset.ts'
import { batchUndoneAt } from '../tools/dreams-review.ts'
import { memberDeletedOps } from '../tools/undo.ts'
import type { DreamSnapshots } from '../governance/dream-snapshots.ts'
import type { DreamsReport, DreamsRunReport, RunBlockReason, ScopeOrAll } from './contract.ts'
import { draftLookupScopes, expandDreamDrafts, type ExpandedDraft } from './dream-drafts.ts'

/**
 * 拼梦境报告要读的：账本、记忆（按作用域整读，判每项能不能撤；不进写锁）、改前快照（判过没过保留期，报告带上它的保留期）、范围认领（判正在跑）、
 * 梦境记录（判运行状态）、宿主给的会话标题。
 */
export interface DreamsReportDeps {
  store: Pick<MemoryStore, 'readRaw' | 'hasPendingStep' | 'census'>
  decisions: Pick<PendingDecisionsStore, 'listSettledChecked'>
  snapshots: Pick<SnapshotStore, 'get' | 'retentionMs'>
  checkups: Pick<CheckupRecordStore, 'isInProgress'>
  /** 梦境记录；缺省或读不全时运行状态写 unknown。 */
  dreams?: Pick<DreamsStore, 'read'>
  /** 会话标题；缺省或拿不到时不写标题（界面写「未命名会话」）。 */
  sessionTitleOf?: (sessionId: string) => Promise<string | undefined>
  /** 按调查会话 id 查当前状态。普通会话清单会排除调查会话，不能用它判断会话已删。 */
  investigationSessionStatus?: (sessionId: string) => Promise<{ isArchived?: boolean; isGone?: boolean }>
  /** 运行前快照的说明：每次运行属于哪一串、那一串能不能还原、还原了没有，范围有没有做到一半的还原。缺省时这些都不带。 */
  chains?: Pick<DreamSnapshots, 'runChains' | 'restorableChains' | 'interruptedRestore' | 'interruptedUndo' | 'undoableRestore'>
}

/**
 * 记忆梦境的运行报告（dreams-report）：一个范围或「全部」的批次条目，按开始时间倒序。账本读不出回 unreadable；
 * 有条目读不出时 isComplete 为假，读到的照列。模型写的说明、依据节选、稿和会话标题都按纯文本给，已遮盖。
 */
export async function readDreamsReport(scope: ScopeOrAll, deps: DreamsReportDeps): Promise<DreamsReport> {
  let listing: Awaited<ReturnType<PendingDecisionsStore['listSettledChecked']>>
  try {
    listing = await deps.decisions.listSettledChecked()
  } catch {
    return { status: 'unreadable' }
  }
  const entries = listing.entries.filter(e => kindOf(e) === 'brewing-dreams-run' && e.workspaces?.[0] !== undefined
    && (scope.kind === 'all' || e.workspaces[0] === ledgerLabel(scope)))
  const state = await readCheckupDuties(deps.dreams)
  const records: RecordCache = new Map()
  // 已彻底删除的记忆整份报告只确认一次：只问在回执的作用域里找不到的
  const missing = new Set<string>()
  for (const r of entries.flatMap(e => e.changes ?? [])) if (!(await recordsOf(scopeOfLedger(r.scopeKey), records, deps)).has(r.memoryId)) missing.add(r.memoryId)
  const gone = await goneEverywhere(missing, deps)
  const chains = await deps.chains?.runChains() ?? new Map<string, { chain: string; restoredAt?: number; restoreNote?: string }>()
  const scopes = [...new Map(entries.map(e => [e.workspaces![0]!, scopeOfLedger(e.workspaces![0]!)])).values()]
  if (scope.kind !== 'all' && scopes.length === 0) scopes.push(scope)
  // 能还原的串：这个范围没有没做完的运行时才有（没做完的会很快续跑，续跑的改动会落进已还原的一串）
  const restorable = new Set<string>()
  for (const at of scopes) {
    if (deps.chains === undefined || !state.isComplete || state.records.get(scopeKey(at))?.unfinished !== undefined) continue
    for (const chain of await deps.chains.restorableChains(at, listing)) restorable.add(chain)
  }
  const runs: DreamsRunReport[] = []
  for (const entry of entries) {
    const chain = chains.get(entry.id)
    const run = await runReport(entry, state, records, gone, deps, chain?.restoredAt !== undefined)
    runs.push({
      ...run,
      ...(chain?.restoredAt !== undefined && run.state !== 'running' ? { state: 'restored', restoredAt: chain.restoredAt } : {}),
      ...(chain?.restoreNote !== undefined ? { restoreNote: chain.restoreNote } : {}),
      ...(chain !== undefined ? { chain: chain.chain } : {}),
      ...(chain !== undefined && restorable.has(chain.chain) ? { isRestorable: true as const } : {}),
    })
  }
  runs.sort((a, b) => b.at - a.at)
  const running: Array<{ scope: Scope; doing: 'restore' | 'rollback' | 'undo' }> = []
  const interrupted = []
  const undoing = []
  const undos = []
  for (const at of scopes) {
    const found = await deps.chains?.interruptedRestore(at)
    const stopped = await deps.chains?.interruptedUndo(at)
    // 记录停在进行中或撤回中：范围被认领着就是正在做（同梦境的「正在运行」），没被认领才是中途停下了
    const isClaimed = (found !== undefined || stopped !== undefined) && await deps.checkups.isInProgress(at)
    if (found !== undefined) {
      if (isClaimed) running.push({ scope: at, doing: found.isRollingBack === true ? 'rollback' : 'restore' })
      else interrupted.push({ scope: at, startedAt: found.startedAt })
    }
    if (stopped !== undefined) {
      if (isClaimed) running.push({ scope: at, doing: 'undo' })
      else undoing.push({ scope: at, startedAt: stopped.startedAt })
    }
    const undo = await deps.chains?.undoableRestore(at, state.records.get(scopeKey(at)))
    if (undo !== undefined) undos.push({ scope: at, ...undo })
  }
  return {
    status: 'ready', isComplete: listing.isComplete, runs, retentionMs: deps.snapshots.retentionMs(),
    ...(running.length > 0 ? { runningRestores: running } : {}),
    ...(interrupted.length > 0 ? { interruptedRestores: interrupted } : {}),
    ...(undoing.length > 0 ? { interruptedUndos: undoing } : {}),
    ...(undos.length > 0 ? { restoreUndos: undos } : {}),
  }
}

/** 账本里记范围的写法（同 scopeOfLedger 的反方向）：全局是范围键，项目是项目路径。 */
function ledgerLabel(scope: Scope): string {
  return scope.kind === 'workspace' ? scope.workspacePath : scopeKey(scope)
}

// 回执组和稿先按原顺序拼完，稿的下标要和展开结果对上。只在报告内排序，同档保留原顺序。
function importantFirst(a: { isImportant?: boolean }, b: { isImportant?: boolean }): number {
  return Number(b.isImportant === true) - Number(a.isImportant === true)
}

/**
 * 运行已经停下，会话还记着 running、submitted：应用中途退出，或改动没有全部写入，按中途停下给出。
 * submitted 的另给 reason: 'submitted'，界面据此写结论里的改动可能没有全部写入。
 */
function stoppedSession(s: DreamsInvestigation['sessions'][number]): DreamsInvestigation['sessions'][number] {
  if (s.state === 'submitted') return { ...s, state: 'stopped', reason: 'submitted' }
  return s.state === 'running' ? { ...s, state: 'stopped' } : s
}

async function runReport(entry: PendingDecision, state: DreamsState, nameCache: RecordCache, gone: ReadonlySet<string>, deps: DreamsReportDeps, isRestored: boolean): Promise<DreamsRunReport> {
  const scope = scopeOfLedger(entry.workspaces![0]!)
  const record = state.records.get(scopeKey(scope))
  const changes = entry.changes ?? []
  const results = entry.dreamsResults ?? []
  const investigation = entry.investigation
  const important = new Set(entry.dreamsImportantIds)
  // 回看和已采纳的稿用写入操作号关联回执；矛盾结果只带组号。回执 id 和写入操作号不能混用。
  const importantOps = new Set<string>()
  for (const receipt of changes) {
    if (!important.has(receipt.id)) continue
    importantOps.add(receipt.op)
    if (receipt.group !== undefined) important.add(receipt.group)
  }
  const mark = (id: string | undefined, op?: string) =>
    (id !== undefined && important.has(id)) || (op !== undefined && importantOps.has(op)) ? { isImportant: true as const } : {}
  const resultGroups = new Set(results.map(r => r.group))
  const review = entry.sessionReview
  const drill = entry.drillDown
  const recovered = new Set((entry.recoveredVersions ?? []).map(r => r.op))
  const undoneAt = batchUndoneAt(entry)
  const isPending = hasPendingReceipts(deps.store, entry.id)
  const current: CurrentOf = async (key, id) => (await recordsOf(scopeOfLedger(key), nameCache, deps)).get(id)
  const blocks = await blockReasons(changes, gone, current, deps)
  // 整次撤销执行过、还有能撤的回执留着（撤不了的跳过了，或还有等着补记的）：没撤完，剩下的照常能撤，不标已整批撤销。
  // 主题整理不随撤销还原、有成员已彻底删除的组撤不了，它们的回执留着不算没撤完
  const isUndoIncomplete = undoneAt !== undefined
    && (changes.some(c => blocks.get(c.op) !== 'member-deleted') || recovered.size > 0 || isPending)
  // 正在跑：同体检视图里梦境的运行状态（views.ts scopeDreams），这次运行开始了、还没停下，且范围此刻被认领。条目上记着结局的按结局写；没有的（旧版写的、收尾没写成的）
  // 按梦境记录推：还等着收尾的是中途停下，其余是做完了
  const end = entry.dreamsEnd
  const runState = !state.isComplete ? { state: 'unknown' }
    : isRunUnstopped(record, entry.id) && await deps.checkups.isInProgress(scope) ? { state: 'running' }
      : undoneAt !== undefined && !isUndoIncomplete ? { state: 'undone' }
        : end !== undefined
          ? { state: end.state, ...(end.reason !== undefined ? { stopReason: end.reason } : {}), ...(end.cause !== undefined ? { stopCause: end.cause } : {}) }
        : record?.unfinished?.entryIds?.includes(entry.id) === true
          ? { state: 'partial', ...(record.unfinished.runId === entry.id ? { stopReason: record.unfinished.reason } : {}) }
          : { state: 'finished' }
  const names = await namesOf(scope, nameCache, deps)
  const nameIn = async (key: string, id: string) => (await namesOf(scopeOfLedger(key), nameCache, deps)).get(id)
  const ops = new Set(changes.map(c => c.op))
  const undone = entry.undoneChanges ?? []
  // 下钻补上的认回执 id（撤过之后没有 receiptOp 了），稿和回看补记写下的认 op：这几种行撤过后自己写已撤销
  const filledIds = new Set((drill?.filled ?? []).map(f => f.opId))
  const ownRowOps = new Set([...(drill?.proposals ?? []), ...(review?.items ?? [])].flatMap(x => (x.receiptOp === undefined ? [] : [x.receiptOp])))
  const undoneChanges = undoneItems(
    undone.filter(u => u.group === undefined || !resultGroups.has(u.group)),
    u => filledIds.has(u.id) || ownRowOps.has(u.op),
  )
  const mentioned = new Set<string>([
    ...changes.map(c => c.memoryId),
    ...(investigation?.kept ?? []).flatMap(k => [...(k.memoryId === undefined ? [] : [k.memoryId]), ...(k.memoryIds ?? [])]),
    ...(investigation?.rejected ?? []).flatMap(r => r.memoryId ?? []),
    ...(entry.dreamsSuggestions ?? []).flatMap(s => s.memoryIds),
    ...undoneChanges.map(u => u.memoryId),
    ...results.flatMap(r => [r.newer, r.older]),
    ...(drill === undefined ? [] : [...drill.unreadable, ...drill.filled, ...drill.proposals].map(d => d.memoryId)),
    ...(review?.items ?? []).flatMap(i => [i.memoryId, i.target?.memoryId, i.draft?.adopt.kind === 'corroborate' ? i.draft.adopt.memoryId : undefined]).filter(id => id !== undefined),
  ])
  const filledExcerpts = new Map((drill?.filled ?? []).map(f => [f.opId, f.excerpts]))
  // 稿的展开（能不能采纳、遮盖、目标）同待处理视图：先把稿的目标所在的范围读进缓存，再同步展开
  for (const at of draftLookupScopes(entry)) await recordsOf(at, nameCache, deps)
  const drafts = expandDreamDrafts(entry, (at, id) => nameCache.get(scopeKey(at))?.byId.get(id), at => nameCache.get(scopeKey(at))?.isComplete === true, isRestored)
  const reviewDrafts = new Map(drafts.flatMap(d => (d.source === 'review' ? [[d.index, d] as const] : [])))
  const drillDrafts = drafts.filter(d => d.source === 'drill')
  return {
    entryId: entry.id,
    scope,
    at: entry.settled!.at,
    ...runState,
    ...(undoneAt !== undefined ? { undoneAt } : {}),
    ...(isUndoIncomplete ? { isUndoIncomplete: true as const } : {}),
    ...(record?.lastResult?.entryId === entry.id ? { usageTokens: record.lastResult.usageTokens, ...skippedOf(record.lastResult.skipped) } : {}),
    names: Object.fromEntries([...mentioned].flatMap(id => (names.has(id) ? [[id, names.get(id)!]] : []))),
    ...(investigation === undefined ? {} : {
      investigation: {
        ...investigation,
        sessions: await Promise.all(investigation.sessions.map(async s => ({ ...(runState.state === 'running' ? s : stoppedSession(s)), ...await deps.investigationSessionStatus?.(s.sessionId) }))),
      },
    }),
    ...(entry.dreamsSuggestions === undefined ? {} : { suggestions: entry.dreamsSuggestions }),
    changes: await changeItems(changes.filter(c => c.group === undefined || !resultGroups.has(c.group)), blocks, filledExcerpts, important, current, deps),
    ...(undoneChanges.length > 0 ? { undoneChanges } : {}),
    results: (await Promise.all(results.map(async (r) => {
      const receipts = changes.filter(c => c.group === r.group)
      const group = receipts.map(c => c.op)
      const op = group[0]
      const block = op === undefined ? undefined : blocks.get(op)
      // 实际改到的是回执里的那几条（纠正、并成版本都只动旧条），不是 newer、older 两条：还在的回执加上撤过的。
      // details 只给还在的回执；组撤完、又没记下撤过的（旧版改写过条目）时两项都不给
      const targets = [...new Set([...receipts, ...undone.filter(u => u.group === r.group)].map(c => c.memoryId))]
      return {
        group: r.group, ...(op !== undefined ? { op, ops: group, isUndoable: block === undefined } : {}), ...(block !== undefined ? { blockReason: block } : {}),
        ...(receipts.length > 0 ? { details: await Promise.all(receipts.map(c => changeDetail(c, current, deps))) } : {}),
        ...(targets.length > 0 ? { targets } : {}),
        fromKind: r.fromKind, change: r.change, newer: r.newer, older: r.older,
        ...(r.isImportant === true ? { isImportant: true as const } : mark(r.group)), ...(r.isLaterSaid === true ? { isLaterSaid: true as const } : {}), reason: r.reason, excerpts: r.excerpts,
        ...(r.olderBoundNote !== undefined ? { olderBoundNote: r.olderBoundNote } : {}),
        ...(r.olderBoundAt !== undefined ? { olderBoundAt: r.olderBoundAt } : {}),
      }
    }))).sort(importantFirst),
    indexOps: (entry.indexRun?.receipts ?? []).filter(r => r.isConfirmed === true).length,
    ...topicsOf(entry.indexRun?.receipts ?? []),
    ...(drill === undefined ? {} : {
      drill: {
        drills: drill.drills, archivedSessionsRead: drill.archivedSessionsRead,
        unreadable: drill.unreadable.map(u => ({ memoryId: u.memoryId, sessionId: u.sessionId, reason: u.reason })),
        filled: drill.filled.map((f) => {
          // 补写的回执在 changes 里（id 等于 opId），补回的历史版本在 recoveredVersions 里（op 等于 opId）
          const receiptOp = f.kind === 'recovered' ? (recovered.has(f.opId) ? f.opId : undefined) : changes.find(c => c.id === f.opId)?.op
          return {
            memoryId: f.memoryId, kind: f.kind, opId: f.opId, ...mark(f.opId), gap: f.gap, excerpts: f.excerpts,
            ...(receiptOp !== undefined ? { receiptOp } : isPending ? {} : { isUndone: true as const }),
            ...blockOf(blocks, receiptOp),
          }
        }).sort(importantFirst),
        proposals: drill.proposals.map((p, index) => {
          const d = drillDrafts[index]!
          const isGone = p.receiptOp !== undefined && !ops.has(p.receiptOp) && !recovered.has(p.receiptOp) && !isPending
          return {
            memoryId: p.memoryId, kind: p.kind, ...mark(p.id, p.receiptOp), content: d.content, ...(p.reason !== undefined ? { reason: p.reason } : {}), excerpts: p.excerpts,
            ...(p.id !== undefined ? { id: p.id } : {}), ...(p.state !== undefined ? { state: p.state } : {}),
            ...(d.summary !== undefined ? { summary: d.summary } : {}), ...(p.factTime !== undefined ? { factTime: p.factTime } : {}),
            ...(d.target?.original !== undefined ? { original: d.target.original, type: d.target.type } : {}),
            isAdoptable: d.isAdoptable,
            ...(p.receiptOp !== undefined ? { receiptOp: p.receiptOp } : {}),
            ...(isGone ? { isUndone: true as const } : {}),
            ...blockOf(blocks, p.receiptOp),
          }
        }).sort(importantFirst),
      },
    }),
    ...(review === undefined ? {} : {
      review: {
        ...(review.unavailable !== undefined ? { unavailable: { reason: review.unavailable.reason } } : {}),
        sessions: await Promise.all(review.sessions.map(async (s) => {
          const title = await deps.sessionTitleOf?.(s.sessionId)
          return {
            sessionId: s.sessionId, ...(title !== undefined ? { title: maskSecrets(title, { severity: 'suspected' }) } : {}), state: s.state,
            ...(s.reason !== undefined ? { reason: s.reason } : {}), ...(s.throughSeq !== undefined ? { throughSeq: s.throughSeq } : {}),
          }
        })),
        items: (await Promise.all(review.items.map(async (i, index) => {
          // 带稿的条目才展开出稿（i.draft 有它才有）
          const draft = reviewDrafts.get(index)
          const name = i.memoryId !== undefined && i.scopeKey !== undefined ? await nameIn(i.scopeKey, i.memoryId) : undefined
          const targetName = i.target === undefined ? undefined : await nameIn(i.target.scopeKey, i.target.memoryId)
          return {
            id: i.id, sessionId: i.sessionId, kind: i.kind, action: i.action, ...(i.isImportant ? { isImportant: true as const } : mark(i.id, i.receiptOp)),
            ...(i.reason !== undefined ? { reason: i.reason } : {}),
            ...(i.receiptOp !== undefined ? { receiptOp: i.receiptOp } : {}),
            ...(i.memoryId !== undefined ? { memoryId: i.memoryId } : {}),
            ...(i.scopeKey !== undefined ? { scope: scopeOfLedger(i.scopeKey) } : {}),
            ...(name !== undefined ? { name } : {}),
            // 写下的那条撤过了：回执已不在条目上，也不在等着补记的回执里
            ...(i.receiptOp !== undefined && !ops.has(i.receiptOp) && !recovered.has(i.receiptOp) && !isPending ? { isUndone: true as const } : {}),
            ...blockOf(blocks, i.receiptOp),
            ...(i.target !== undefined ? {
              target: { memoryId: i.target.memoryId, relation: i.target.relation, scope: scopeOfLedger(i.target.scopeKey), ...(targetName !== undefined ? { name: targetName } : {}) },
            } : {}),
            ...(draft === undefined ? {} : { draft: draftView(i.draft!, draft) }),
            ...(i.draftState !== undefined ? { draftState: i.draftState } : {}),
            isAdoptable: draft?.isAdoptable ?? false,
            excerpts: i.excerpts,
          }
        }))).sort(importantFirst),
      },
    }),
  }
}

/**
 * 最近一次运行跳过的给界面看的部分：有按原因的处数时带上它和它的合计（步骤没做完的不在里面，由停下的原因来说），
 * 合计为 0 时不带；旧版写的、处数写坏了读成没有的，只带记下的总数。
 */
function skippedOf(skipped: DreamsLastResult['skipped']): { skipped?: NonNullable<DreamsRunReport['skipped']> } {
  if (skipped === undefined) return {}
  if (skipped.counts === undefined) return skipped.total > 0 ? { skipped: { total: skipped.total } } : {}
  const total = skipped.counts.reduce((sum, c) => sum + c.n, 0)
  return total > 0 ? { skipped: { total, counts: skipped.counts } } : {}
}

/**
 * 这次整理动到的主题名（indexTopics）：按确认过的回执依次记页面 → 主题名（指派、合并给名字，改名给新名），
 * 只给页面的（改说明、排成员）按前面的回执认；排主题顺序不指向哪个主题，不算。有一处认不出名字就不给，界面退回只写处数。
 */
function topicsOf(receipts: readonly IndexReceipt[]): { indexTopics?: string[] } {
  const nameOf = new Map<string, string>()
  const touched: string[] = []
  for (const { plan, isConfirmed } of receipts) {
    if (isConfirmed !== true || plan.kind === 'order-topics') continue
    if (plan.kind === 'assign' || plan.kind === 'merge') nameOf.set(plan.page, plan.name)
    else if (plan.kind === 'rename') nameOf.set(plan.page, plan.to)
    else if (!nameOf.has(plan.page)) return {}
    if (!touched.includes(plan.page)) touched.push(plan.page)
  }
  return touched.length === 0 ? {} : { indexTopics: [...new Set(touched.map(page => maskSecrets(nameOf.get(page)!)))] }
}

/** 稿给界面看的部分：名称、摘要、正文取展开后已遮盖的；补证的带目标所在的范围和那条的名字。 */
function draftView(record: ReviewDraftRecord, draft: Extract<ExpandedDraft, { source: 'review' }>): NonNullable<NonNullable<DreamsRunReport['review']>['items'][number]['draft']> {
  const { target } = draft
  return {
    ...(draft.reason !== undefined ? { reason: draft.reason } : {}),
    ...(draft.conversationAt !== undefined ? { conversationAt: draft.conversationAt } : {}),
    type: draft.type, name: draft.name, summary: draft.summary, content: draft.content, ...(record.isGlobalCandidate === true ? { isGlobalCandidate: true as const } : {}),
    adopt: target !== undefined
      ? { kind: draft.kind, memoryId: target.memoryId, scope: target.scope, ...(target.name !== undefined ? { name: target.name } : {}),
        ...(record.update && target.original !== undefined ? { original: target.original } : {}) }
      : { kind: draft.kind },
  }
}

/**
 * 撤销资格（直接做了的、矛盾处理组、补记、下钻补上的共用）：每个撤不了的 op → 原因，能撤的不在里面。按项判（成组的整组一项，
 * 不成组的回执自成一项），一项里每条回执的 op 同一个原因，先到先得：
 * member-deleted 这一组有记忆已彻底删除（快照里那条也跟着抹了，所以排在 expired 前面）；expired 有改前快照过了保留期（或只剩遮盖过的一份）；
 * deleted、changed 单撤这一项会被挡住（同点下撤销时的推演）：挡住它的那条此刻在最近删除里是 deleted，其余是 changed。前提要进写锁才查得了，不在这里判。
 */
async function blockReasons(
  receipts: readonly ChangeReceipt[], gone: ReadonlySet<string>, current: CurrentOf, deps: Pick<DreamsReportDeps, 'snapshots'>,
): Promise<Map<string, RunBlockReason>> {
  const blocks = new Map<string, RunBlockReason>()
  const deleted = memberDeletedOps(receipts, gone)
  const befores = new Map<string, MemoryRecord | undefined>()
  for (const r of receipts) {
    const snapshot = r.snapshotId === undefined ? undefined : await deps.snapshots.get(r.snapshotId)
    befores.set(r.op, snapshot?.data.find(m => m.id === r.memoryId && m.redacted !== true))
  }
  const currents = new Map<string, MemoryRecord | undefined>()
  for (const r of receipts) currents.set(r.op, await current(r.scopeKey, r.memoryId))
  for (const r of receipts) {
    if (blocks.has(r.op)) continue
    const unit = r.group === undefined ? [r] : receipts.filter(x => x.group === r.group)
    const isExpired = unit.some(x => x.snapshotId !== undefined && befores.get(x.op) === undefined)
    const reverting = deleted.has(r.op) || isExpired ? undefined : firstRevertBlock(unit, x => currents.get(x.op), x => befores.get(x.op), relationCheckAmong(receipts, unit))?.block
    const block: RunBlockReason | undefined = deleted.has(r.op) ? 'member-deleted' : isExpired ? 'expired'
      : reverting === 'deleted' ? 'deleted' : reverting !== undefined ? 'changed' : undefined
    if (block !== undefined) for (const x of unit) blocks.set(x.op, block)
  }
  return blocks
}

/** 一条回执撤不了时给报告项带上的原因。 */
const blockOf = (blocks: ReadonlyMap<string, RunBlockReason>, op: string | undefined) => {
  const block = op === undefined ? undefined : blocks.get(op)
  return block === undefined ? {} : { blockReason: block }
}

/**
 * 直接做了的：成组的整组一项（取组里第一条回执的 op，按 op 撤时服务端连同整组）。撤不了的带原因（见 blockReasons）。
 * 每条回执带改了哪些字段、改前（取自快照）和改后（取自回执），依据取下钻补上时读到的那段。
 */
async function changeItems(
  receipts: readonly ChangeReceipt[], blocks: ReadonlyMap<string, RunBlockReason>, filledExcerpts: ReadonlyMap<string, DreamsRunReport['changes'][number]['excerpts']>,
  important: ReadonlySet<string>, current: CurrentOf, deps: Pick<DreamsReportDeps, 'snapshots'>,
): Promise<DreamsRunReport['changes']> {
  const items: DreamsRunReport['changes'] = []
  const seenGroups = new Set<string>()
  for (const receipt of receipts) {
    if (receipt.group !== undefined) {
      if (seenGroups.has(receipt.group)) continue
      seenGroups.add(receipt.group)
    }
    const group = receipt.group === undefined ? [receipt] : receipts.filter(r => r.group === receipt.group)
    const block = blocks.get(receipt.op)
    items.push({
      op: receipt.op, memoryId: receipt.memoryId, kind: receipt.kind, ...(receipt.group !== undefined ? { group: receipt.group } : {}),
      isUndoable: block === undefined, ...blockOf(blocks, receipt.op),
      ...(important.has(receipt.group ?? receipt.id) ? { isImportant: true as const } : {}),
      ops: group.map(r => r.op),
      details: await Promise.all(group.map(r => changeDetail(r, current, deps))),
      excerpts: group.flatMap(r => filledExcerpts.get(r.id) ?? []),
    })
  }
  return items.sort(importantFirst)
}

/**
 * 撤过的项：按组合并，写法同 changeItems（成组的整组一项、op 取组里第一条、ops 是这一项的全部回执）。
 * 一项里有一条 isShownElsewhere 为真就整项不列：那几种行自己写已撤销。
 */
function undoneItems(undone: readonly DreamsUndoneChange[], isShownElsewhere: (u: DreamsUndoneChange) => boolean): NonNullable<DreamsRunReport['undoneChanges']> {
  const items: NonNullable<DreamsRunReport['undoneChanges']> = []
  const seenGroups = new Set<string>()
  for (const u of undone) {
    if (u.group !== undefined) {
      if (seenGroups.has(u.group)) continue
      seenGroups.add(u.group)
    }
    const unit = u.group === undefined ? [u] : undone.filter(x => x.group === u.group)
    if (unit.some(isShownElsewhere)) continue
    items.push({ op: u.op, ops: unit.map(x => x.op), memoryId: u.memoryId, kind: u.kind, ...(u.group !== undefined ? { group: u.group } : {}) })
  }
  return items
}

type CurrentOf = (scopeKey: string, memoryId: string) => Promise<MemoryRecord | undefined>

/**
 * 一条回执改了什么：只取改到的字段。改前取自改前快照（快照不在时没有）；改后取这条现在的值，只取和回执记的摘要还对得上的字段。
 * 没有值的字段在 beforeStates / afterStates 里写明为什么：empty 这一版里没有这个字段（没设或清空了），
 * changed 之后又改过（和回执记的摘要对不上），unreadable 现在读不到这条记录。都遮盖。
 */
async function changeDetail(receipt: ChangeReceipt, current: CurrentOf, deps: Pick<DreamsReportDeps, 'snapshots'>): Promise<NonNullable<DreamsRunReport['changes'][number]['details']>[number]> {
  const snapshot = receipt.snapshotId === undefined ? undefined : await deps.snapshots.get(receipt.snapshotId)
  const prior = snapshot?.data.find(m => m.id === receipt.memoryId && m.redacted !== true)
  const now = await current(receipt.scopeKey, receipt.memoryId)
  const after: Record<string, string> = {}
  const afterStates: Record<string, ChangeFieldState> = {}
  const before: Record<string, string> = {}
  const beforeStates: Record<string, ChangeFieldState> = {}
  for (const field of receipt.fields) {
    if (now === undefined) afterStates[field] = 'unreadable'
    else if (fieldDigest(now, field as ReceiptField) !== receipt.after[field]) afterStates[field] = 'changed'
    else {
      const value = shown(now, field)
      if (value === undefined) afterStates[field] = 'empty'
      else after[field] = value
    }
    if (prior === undefined) continue
    const was = shown(prior as MemoryRecord, field)
    if (was === undefined) beforeStates[field] = 'empty'
    else before[field] = was
  }
  return {
    memoryId: receipt.memoryId, kind: receipt.kind, fields: receipt.fields,
    ...(prior !== undefined ? { before } : {}), ...(Object.keys(beforeStates).length > 0 ? { beforeStates } : {}),
    after, ...(Object.keys(afterStates).length > 0 ? { afterStates } : {}),
  }
}

/** 改前改后里一个字段没有值的原因（见 changeDetail）。 */
type ChangeFieldState = 'empty' | 'changed' | 'unreadable'

/** 一个字段给人看的文字（已遮盖）：字符串原样，其余写成 JSON；没有值（含空字符串）时没有。 */
function shown(record: MemoryRecord, field: string): string | undefined {
  const value = (record as unknown as Record<string, unknown>)[field]
  if (value === undefined || value === null || value === '') return undefined
  return maskSecrets(typeof value === 'string' ? value : JSON.stringify(value))
}

/** 一个范围里记忆 id → 那一条（在用的优先，其次最近删除、被取代的）。同一个范围只读一次。 */
async function recordsOf(scope: Scope, cache: RecordCache, deps: Pick<DreamsReportDeps, 'store'>): Promise<Map<string, MemoryRecord>> {
  const key = scopeKey(scope)
  const cached = cache.get(key)
  if (cached !== undefined) return cached.byId
  const read = await deps.store.readRaw(scope, { includeArchive: true })
  const records = new Map<string, MemoryRecord>()
  for (const { record } of [...read.records].sort((a, b) => Number(b.record.status === 'active') - Number(a.record.status === 'active'))) {
    if (!records.has(record.id)) records.set(record.id, record)
  }
  cache.set(key, { byId: records, isComplete: isCompleteRead(read) })
  return records
}

/** 各范围读到的记忆（按 id，同 id 的取当前那份），和这次是否读全（稿的目标找不到时据此判它在不在）。 */
type RecordCache = Map<string, { byId: Map<string, MemoryRecord>; isComplete: boolean }>

/**
 * 报告里算「已彻底删除」：这几个 id 在全局和清单里的每个目录（含归档、含同一项目手工改名的目录）都没有的。
 * 读法和判读全的口径同认领里的副本清单（file-table.ts completeCopiesOf）：根下的名单快照没有核实不了的条目、
 * 整读没有读不出的文件和读不全的目录、伴生文件形态的名字都读成了记忆，任一处不满足就一个都不算。不同的只是不进写锁：
 * 名单快照和整读都是只读的，报告和认领之间别处写了什么，点撤销时在认领里再判一次。
 */
async function goneEverywhere(ids: ReadonlySet<string>, deps: Pick<DreamsReportDeps, 'store'>): Promise<Set<string>> {
  if (ids.size === 0) return new Set()
  const census = await deps.store.census()
  if (census === undefined || census.unverified.length > 0) return new Set()
  const read = await deps.store.readRaw(undefined, { includeArchive: true })
  if (!isCompleteRead(read)) return new Set()
  const readPaths = new Set(read.records.map(l => l.filePath))
  if (census.fencedCompanions.some(path => !readPaths.has(path))) return new Set()
  const present = new Set(read.records.map(l => l.record.id))
  return new Set([...ids].filter(id => !present.has(id)))
}

/** 一个范围里记忆 id → 名称（已遮盖）。 */
async function namesOf(scope: Scope, cache: RecordCache, deps: Pick<DreamsReportDeps, 'store'>): Promise<Map<string, string>> {
  const records = await recordsOf(scope, cache, deps)
  return new Map([...records].map(([id, record]) => [id, maskSecretSurface(record).name]))
}
