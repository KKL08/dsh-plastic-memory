import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { CasKvTable, CheckedGetKvTable, CheckedReadMark, ClaimKvTable } from '../kv-table.ts'
import type { RootLock } from '../root-lock.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { OverflowLevel, RuleEditBlockReason, RuleEditWriteFailure } from '../contract-codes.ts'
import {
  PAIR_FINDING_KINDS, PAIR_EXCLUDING_VERDICTS, TIER_FINDING_KINDS, genId, isConflictKind, isScopeLabel, kindOf, ledgerKindOf, snapshotIdFor, verdictLoser, type BaselineTarget, type BatchReceipt, type DreamsEnd, type DreamsResult, type IndexReceipt, type IndexRun, type LinkIds, type PendingDecision, type PendingKind, type SettledProposal, type SettledVerdict, type StoredSuggestion, type TierFindingKind,
  type Finding, type SuggestionBasis, type SuggestionFailure, type RecoveredVersionReceipt, type DrillDownReport, type SessionReviewReport,
  type RuleEditReceipt, type MissReason, type DefaultProject, pendingDecisionSchema,
} from './schema.ts'
import type { DreamsInvestigation, DreamsSuggestion } from './schema.ts'
import { composeRuleEdit, locateRuleLine, locateUndoLine, replaceRuleLine, type RuleEdit } from './rule-edit.ts'
import type { ReadInstructions } from './instructions.ts'
import { isUndoable, isUndoExpired } from './undo-rules.ts'
import { isExpired } from '../record-freshness.ts'
import type { CopyEvidence } from './premise-check.ts'
import { RETENTION_MS } from '../retention.ts'
import type { CheckedLocate } from '../storage/table.ts'
import { copyKey, scanContentFingerprint, type ChangeReceipt } from './changeset.ts'
import { editFingerprint } from './snapshots.ts'
import { GLOBAL_SCOPE_KEY, ledgerLabel, scopeAt, scopeKey, scopeOfLedger, scopeOfMemory, type Scope } from '../scope.ts'

/** 写后复读只对不在用的成员取严格证据；全部取完再判，读不全不能遮住另一成员已删除的证据。 */
async function membersAfterWrite(
  entry: PendingDecision, after: ReadonlyArray<MemoryRecord | undefined>,
  memberEvidence: (id: string, workspace: string | undefined) => Promise<CopyEvidence>,
): Promise<'active' | 'gone' | 'unknown'> {
  const evidence = await Promise.all(entry.memoryIds.map((memoryId, i) => (after[i]?.status === 'active' ? undefined : memberEvidence(memoryId, entry.workspaces?.[i]))))
  if (evidence.some(e => e?.kind === 'absent' || (e?.kind === 'found' && e.record.status !== 'active'))) return 'gone'
  return evidence.some(e => e?.kind === 'unknown') ? 'unknown' : 'active'
}

/** 去重 key：memoryIds 排序拼接 + baselineRef（垂直冲突与横向冲突互不干扰）。 */
export function dedupKey(memoryIds: string[], baselineRef?: string): string {
  return [...memoryIds].sort().join('|') + (baselineRef ? `#${baselineRef}` : '')
}

/**
 * 冲突双方的内容指纹：按 id 排序取 name + content；垂直冲突再加整份基线。任一方改写或基线变了，指纹就变。
 * 垂直冲突不看 baselineRef：它是 LLM 自由填写的出处描述，每次扫描措辞都可能不同。
 */
export function conflictFingerprint(records: ReadonlyArray<Pick<MemoryRecord, 'id' | 'name' | 'content'>>, baseline?: readonly string[]): string {
  const parts = [...records].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map(r => [r.id, r.name, r.content])
  return createHash('sha1').update(JSON.stringify({ parts, baseline: baseline ?? null })).digest('hex')
}

/** 提升候选的内容指纹：单条记忆的 id + name + content。内容改了，「留在本项目」的旧结论作废。 */
export function candidateFingerprint(record: Pick<MemoryRecord, 'id' | 'name' | 'content'>): string {
  return conflictFingerprint([record])
}

/** 记忆所在作用域的标准键：完整内容指纹不含位置，提升、移动要靠它认出来（融合稿写进哪条按合并规则看作用域）。 */
const scopeKeyOf = (r: MemoryRecord) => scopeKey(scopeAt(r.workspacePath))

/**
 * 处理建议的依据版本：条目此刻的冲突指纹，和每条涉及记忆此刻的完整内容指纹、作用域键（按条目 memoryIds 的顺序）。
 * records 与条目 memoryIds 一一对应、都是此刻读到的记录。垂直冲突带上生成时用的基线（baselineBasisOf）。
 */
export function suggestionBasis(entry: Pick<PendingDecision, 'fingerprint'>, records: readonly MemoryRecord[], baseline?: BaselineBasis): SuggestionBasis {
  return {
    ...(entry.fingerprint !== undefined ? { conflictFingerprint: entry.fingerprint } : {}),
    memories: records.map(r => ({ memoryId: r.id, fingerprint: editFingerprint(r), scopeKey: scopeKeyOf(r) })),
    ...(baseline !== undefined ? { baseline } : {}),
  }
}

/** 垂直冲突依据里的基线一半：基线所属项目和基线指纹。 */
export type BaselineBasis = NonNullable<SuggestionBasis['baseline']>

/** 整份基线（这条记忆对应的 AGENTS.md / CLAUDE.md 正文）的指纹：任一段改了就变。 */
export function baselineFingerprint(baseline: readonly string[]): string {
  return createHash('sha1').update(JSON.stringify(baseline)).digest('hex')
}

/**
 * 这条记忆的垂直冲突此刻能用的基线（依据里的基线一半）：baseline 是这条记忆对应的指令文件（项目记忆对它所在项目的，全局记忆对全局层），
 * 由调用方按记忆现读。基线所属记这条记忆的作用域（项目路径，全局为 'global'），只作说明；拿不到或没有指令文件时为 undefined（缺基线）。
 * 全局记忆还要条目是对着这份全局层扫出来的（按它重算的冲突指纹等于 entryFingerprint）：升级前按某个项目的指令文件扫出的条目，
 * 矛盾摘要说的不是全局层，在覆盖全局的体检清掉它之前同样按缺基线算。
 */
export function baselineBasisOf(memory: MemoryRecord, baseline: readonly string[] | null, entryFingerprint: string | undefined): BaselineBasis | undefined {
  if (baseline === null) return undefined
  if (memory.scope !== 'workspace' && conflictFingerprint([memory], baseline) !== entryFingerprint) return undefined
  return { workspace: memory.scope === 'workspace' && memory.workspacePath !== undefined ? memory.workspacePath : 'global', fingerprint: baselineFingerprint(baseline) }
}

/** 依据里的基线和这条记忆此刻对应的指令文件对得上：基线指纹一致（依据里没有基线、此刻取不到的一律算对不上）。 */
export function isBaselineCurrent(basis: SuggestionBasis, baseline: readonly string[] | null): boolean {
  return basis.baseline !== undefined && baseline !== null && basis.baseline.fingerprint === baselineFingerprint(baseline)
}

/** 依据里的指令文件一半和此刻现算的（verticalSideFor）对得上；依据里没有、此刻取不到的一律算对不上。 */
export function isSideCurrent(basis: SuggestionBasis, side: BaselineBasis | undefined): boolean {
  return basis.baseline !== undefined && side !== undefined && basis.baseline.fingerprint === side.fingerprint
}

/** 依据版本和此刻对得上：条目的冲突指纹一致，每条记忆（按 memoryIds 顺序）都在，完整内容指纹和作用域都一致。 */
export function isBasisCurrent(entry: Pick<PendingDecision, 'fingerprint' | 'memoryIds'>, basis: SuggestionBasis, records: ReadonlyArray<MemoryRecord | undefined>): boolean {
  if (entry.fingerprint !== basis.conflictFingerprint) return false
  if (basis.memories.length !== entry.memoryIds.length || records.length !== entry.memoryIds.length) return false
  return basis.memories.every((m, i) => {
    const r = records[i]
    return m.memoryId === entry.memoryIds[i] && r !== undefined && r.id === m.memoryId && editFingerprint(r) === m.fingerprint && scopeKeyOf(r) === m.scopeKey
  })
}

/** 逐项写入的一项（整理所选、应用处理方案）：written 是这一项实际提交的那份（改写是 update 的返回值，删除是软删时锁内那份）。 */
export type PlanWrite = { memoryId: string; op: BatchReceipt['op']; written: MemoryRecord }

/** 逐项回执：指纹按实际提交的那份算；改写写完应是在用，删除写完应在最近删除里。 */
function receiptsOf(writes: readonly PlanWrite[]): BatchReceipt[] {
  return writes.map(w => ({ memoryId: w.memoryId, op: w.op, fingerprint: editFingerprint(w.written), expectedStatus: w.op === 'edit' ? 'active' : 'deleted' }))
}

/** 「留在本项目」顺带写的放错层忽略（见 schema settled.misplacedIgnore）。 */
export type MisplacedIgnore = NonNullable<NonNullable<PendingDecision['settled']>['misplacedIgnore']>

type KindKeyed ={ kind?: PendingKind; memoryIds: string[]; baselineRef?: string; workspaces?: string[]; baselineTarget?: BaselineTarget }

/** 同一组记忆、同一类冲突（横向 / 垂直）的键，不看 baselineRef 措辞（LLM 自由填写，每次扫描都可能不同）。 */
export function pairKey(entry: { memoryIds: string[]; baselineRef?: string }): string {
  return dedupKey(entry.memoryIds) + (entry.baselineRef !== undefined ? '#baseline' : '')
}

/**
 * 作用域 at 里的记忆对范围 range 看得见：全局的对哪个范围都看得见，项目的只对它自己的项目。
 * 体检一轮的输入、发现成员的副本、memory_health 单个范围的待决条目都按它判。
 */
export function isScopeVisibleTo(range: Scope, at: Scope): boolean {
  return at.kind === 'global' || (range.kind === 'workspace' && at.workspacePath === range.workspacePath)
}

/** 记忆对范围 range 看得见：按它所在的作用域（isScopeVisibleTo）；项目记忆缺 workspacePath 的定位不到，看不见。 */
export function isVisibleTo(range: Scope): (r: Pick<MemoryRecord, 'scope' | 'workspacePath'>) => boolean {
  return r => {
    const at = scopeOfMemory(r)
    return at !== undefined && isScopeVisibleTo(range, at)
  }
}

/**
 * 发现的成员副本，按 memoryIds 顺序给出账本标签（和 entryCopies 的 label 同一口径）。账本上的发现只记了 id，
 * 每个成员取这一轮预读 byId 里的那一份：项目那一轮的输入就是它看得见的这些副本，发现说的正是它们。
 * 任一成员在 byId 里没有、或那一份对 scope 看不见（全库预读每个 id 只留一份，可能是别的项目的），身份不明，为 undefined。
 * 带规则目标的发现另按 ruleFindingCopy 认。
 */
export function findingCopies(f: { memoryIds: readonly string[]; baselineTarget?: BaselineTarget; memoryScope?: string }, scope: Scope, byId: ReadonlyMap<string, MemoryRecord>): string[] | undefined {
  if (f.baselineTarget !== undefined) {
    const label = ruleFindingCopy(f, scope, byId)
    return label === undefined ? undefined : [label]
  }
  const isVisible = isVisibleTo(scope)
  const labels: string[] = []
  for (const id of f.memoryIds) {
    const r = byId.get(id)
    if (r === undefined || !isVisible(r)) return undefined
    labels.push(scopeKeyOf(r))
  }
  return labels
}

/**
 * 带规则目标的发现说的那份记忆副本：发现声明的作用域（memoryScope）是还原得出的标签、对本轮范围看得见，并且预读 byId 里这个 id 的那一份
 * 正记在这个作用域，三条都成立才是它；否则身份不明（undefined），不挂账、不让任何条目开着，也不当清账的证据。
 */
export function ruleFindingCopy(f: { memoryIds: readonly string[]; memoryScope?: string }, scope: Scope, byId: ReadonlyMap<string, MemoryRecord>): string | undefined {
  const label = f.memoryScope
  const r = byId.get(f.memoryIds[0]!)
  if (label === undefined || !isScopeLabel(label) || !isScopeVisibleTo(scope, scopeOfLedger(label))) return undefined
  return r !== undefined && scopeKeyOf(r) === label ? label : undefined
}

/**
 * 对规则条的一格配对的身份：冲突族（冲突、例外、对规则条的两种共用）加单成员条目的成员键（副本 + `#rule:` 目标）。
 * 体检这一轮跳过的配对（skippedPairs）按它记，清账按它查；条目和发现两边都按它算，发现一侧的副本由调用方给。
 */
export function verticalPairKey(entry: { kind?: PendingKind; memoryIds: string[]; workspaces: string[]; baselineTarget: BaselineTarget }): string {
  return `${pairNamespace(entry)}:${memberKey(entry)!}`
}

/**
 * 对规则条的一格归哪个范围（账本标签）：记忆的作用域和规则层有一个是项目就归那个项目，都是全局归全局（两个都是项目时是同一个，见 schema.ts isRuleCell）。
 * 归哪一轮清账、待处理项归哪一页、健康分和待决数记在哪个范围都按它。
 */
export function verticalOwner(memoryScope: string, layer: string): string {
  return memoryScope !== GLOBAL_SCOPE_KEY ? memoryScope : layer
}

/**
 * 发现还没被裁决掉：冲突、漏记的变化、例外要有同种类、指同一组副本（成员键，见 memberKey）的未决条目；其余类型都算开着。
 * 只有认得出成员副本的条目（entryCopies 为 copies）参与；发现的副本由 findingCopies 在 scope 下从 byId 取，身份不明的算不开着，
 * 不退回按 id 去配别的项目的条目。缺作用域、作用域坏了的条目照旧在待处理里，只是不让任何发现开着。
 * 「重要、等你定」（important-pending）让它 dreamsHold.fromKind 那种发现保持开着；没有 dreamsHold 的不让任何发现开着。
 */
export function isConflictOpen(
  pending: readonly { kind?: PendingKind; memoryIds: string[]; baselineRef?: string; workspaces?: string[]; baselineTarget?: BaselineTarget; dreamsHold?: { fromKind: TierFindingKind } }[],
  scope: Scope,
  byId: ReadonlyMap<string, MemoryRecord>,
): (f: Pick<Finding, 'type' | 'memoryIds' | 'baselineRef' | 'baselineTarget' | 'memoryScope'>) => boolean {
  const keys = new Set(pending.flatMap(e => {
    const kind = kindOf(e) === 'important-pending' ? e.dreamsHold?.fromKind : kindOf(e)
    const key = kind === undefined ? undefined : memberKey({ ...e, kind })
    return key === undefined ? [] : [`${kind}:${key}`]
  }))
  return f => {
    if (!(PAIR_FINDING_KINDS as readonly string[]).includes(f.type)) return true
    const kind = ledgerKindOf(f) as PendingKind
    const workspaces = findingCopies(f, scope, byId)
    const key = workspaces === undefined ? undefined : memberKey({
      kind, memoryIds: f.memoryIds, workspaces,
      ...(f.baselineRef !== undefined ? { baselineRef: f.baselineRef } : {}), ...(f.baselineTarget !== undefined ? { baselineTarget: f.baselineTarget } : {}),
    })
    return key !== undefined && keys.has(`${kind}:${key}`)
  }
}

/** 条目成员的一份副本：账本标签（作用域的标准键）、还原出的作用域、记忆 id。 */
export type EntryMember = { label: string; scope: Scope; memoryId: string }

/**
 * 条目身份：copies 是 workspaces 和 memoryIds 等长、每个标签都还原得出作用域，按位置给出各成员的副本；
 * missing 是条目没有 workspaces 字段（旧条目、不带作用域的挂账）；damaged 是有 workspaces 但不满足 copies 的条件，按读不出处理。
 */
export type EntryCopies = { kind: 'copies'; members: EntryMember[] } | { kind: 'missing' } | { kind: 'damaged' }

export { isScopeLabel }

/** 条目（或挂账的输入）身份：配对、匹配、去重、清账、裁决定位都按它认成员。 */
export function entryCopies(entry: { memoryIds: readonly string[]; workspaces?: readonly string[] }): EntryCopies {
  const { memoryIds, workspaces } = entry
  if (workspaces === undefined) return { kind: 'missing' }
  if (workspaces.length !== memoryIds.length || !workspaces.every(isScopeLabel)) return { kind: 'damaged' }
  return { kind: 'copies', members: memoryIds.map((memoryId, i) => ({ label: workspaces[i]!, scope: scopeOfLedger(workspaces[i]!), memoryId })) }
}

/**
 * 成员部分的键：依据已变按成员顺序（决定在前、前提在后，方向相反是另一条），其余种类排序；对规则条的条目再加 `#rule:` 和
 * [层, 文件, 规则]，旧形状的垂直冲突加 `#baseline`。两种后缀永远对不上：新旧条目互不合并、互不排除。
 * 旧条目不迁移，依据已变按它记下的顺序解释。
 */
function membersKey(entry: KindKeyed, parts: readonly string[]): string {
  const t = entry.baselineTarget
  const suffix = t !== undefined ? `#rule:${JSON.stringify([t.layer, t.file, t.ruleId])}` : entry.baselineRef !== undefined ? '#baseline' : ''
  return JSON.stringify(kindOf(entry) === 'premise-changed' ? parts : [...parts].sort()) + suffix
}

/** 条目的成员键：各成员的副本键（同成员指纹用的 copyKey）。只有 copies 有。 */
function memberKey(entry: KindKeyed): string | undefined {
  const copies = entryCopies(entry)
  return copies.kind === 'copies' ? membersKey(entry, copies.members.map(m => copyKey({ scopeKey: m.label, memoryId: m.memoryId }))) : undefined
}

/**
 * 依据已变的身份：成员副本带方向（决定在前、前提在后），同挂账匹配用的成员键。成员身份定位不了的为 undefined。
 * 体检收账判断「本轮碰过」用：反过来的那一向是另一条。
 */
export function premiseIdentity(entry: { memoryIds: string[]; workspaces?: string[] }): string | undefined {
  return memberKey({ kind: 'premise-changed', ...entry })
}

/**
 * 两个条目（或条目和挂账的输入）指同一组副本：都是 copies 且成员键相等。missing、damaged 的条目永远对不上，两边都缺也一样；
 * 缺作用域的旧条目要先在挂账时补齐（见 PendingDecisionsStore.upsert）。
 */
export function sameMembers(a: KindKeyed, b: KindKeyed): boolean {
  const key = memberKey(a)
  return key !== undefined && key === memberKey(b)
}

/** sameMembers 比的那个键：两个条目 sameMembers 当且仅当两边都有键且相等。按关系分组时当 Map 的键用。 */
export function relationKey(entry: KindKeyed): string | undefined {
  return memberKey(entry)
}

/** 一份副本的引用：作用域的账本标签加 id（和 copyKey、变更集回执同形）。 */
export type CopyRef = { scopeKey: string; memoryId: string }

/** 条目是 copies 且成员里有这一份副本。缺作用域、damaged 的条目认不出成员，一律不算。 */
function hasCopy(entry: PendingDecision, copy: CopyRef): boolean {
  const copies = entryCopies(entry)
  return copies.kind === 'copies' && copies.members.some(m => m.label === copy.scopeKey && m.memoryId === copy.memoryId)
}

/** 两个条目是否同一种类、指同一组副本、同一类冲突（横向 / 垂直），不看 baselineRef 措辞。 */
function samePair(a: KindKeyed, b: KindKeyed): boolean {
  return kindOf(a) === kindOf(b) && sameMembers(a, b)
}

/** 等用户裁决的梦境条目仍指原来那一对，与体检共用认领键。 */
function pairNamespace(entry: KindKeyed): PendingKind {
  const kind = kindOf(entry)
  return kind === 'important-pending' || (PAIR_FINDING_KINDS as readonly PendingKind[]).includes(kind) ? 'conflict' : kind
}

function sameOpenPair(a: KindKeyed, b: KindKeyed): boolean {
  return pairNamespace(a) === pairNamespace(b) && sameMembers(a, b)
}

/**
 * 已结清的配对发现排除这次输入：两边都是配对种类（冲突、漏记的变化、例外，不分种类）、同一组副本、
 * 裁决是两边都留的那几种，且双方内容都没变（isSettledSame）。挂账先看它，命中就不挂。
 */
function excludesPair(e: PendingDecision, input: UpsertInput): boolean {
  return (PAIR_FINDING_KINDS as readonly PendingKind[]).includes(kindOf(input)) && (PAIR_FINDING_KINDS as readonly PendingKind[]).includes(kindOf(e))
    && sameMembers(e, input) && e.settled !== undefined
    && (PAIR_EXCLUDING_VERDICTS as readonly string[]).includes(e.settled.verdict) && isSettledSame(e, input)
}

/** 挂账会命中这条条目：未决的按同族同一组副本，已结清的按同种同一组副本，或配对排除。 */
function couldMatch(e: PendingDecision, input: UpsertInput): boolean {
  return e.settled === undefined ? sameOpenPair(e, input) : samePair(e, input) || excludesPair(e, input)
}

/**
 * 挂账时按配对身份认领用的键，只认 id、不看作用域（两个项目同时挂同 id 的一对时一方跳过，和旧进程的互斥也不变）：
 * 冲突、漏记的变化、例外共用冲突命名空间，配对排除与挂账互斥。只给认领用，匹配看 sameMembers。
 * 侧表认领按键建 `<键>.claim`，pairKey 里的 `|`、`#` 不能当文件名
 * （不能当文件名的键认领直接放行、不排他），所以取哈希；`pair_` 前缀与条目 id（`pd_`）分开，不会和裁决认领撞上。
 */
function idPairKey(entry: KindKeyed): string {
  const kind = pairNamespace(entry)
  return `pair_${createHash('sha1').update(`${kind}\n${pairKey(entry)}`).digest('hex')}`
}

/** 先出现的在前，同一时刻按 id：收拢重复条目时留下排第一的那条。 */
function byFirstSeen(a: PendingDecision, b: PendingDecision): number {
  return a.firstSeenAt - b.firstSeenAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/** 已裁决且裁决删掉了一方的条目。 */
function isDeletionSettled(entry: PendingDecision): boolean {
  return entry.settled !== undefined && verdictLoser(entry, entry.settled.verdict) !== undefined
}

/** 按处理方案改写了记忆、没有删除项的结清（垂直改写）：留着撤销回执，保留窗口内不因重报作废。 */
function isRewriteSettled(entry: PendingDecision): boolean {
  return entry.settled?.verdict === 'plan-applied' && entry.settled.receipts !== undefined && !isDeletionSettled(entry)
}

/** 超限条目的指纹：relax 为档位号（'1'、'2'…），strict 只有一档。 */
const STRICT_OVERFLOW_FINGERPRINT = 'strict-95'

export function overflowFingerprint(level: OverflowLevel): string {
  return level.mode === 'strict' ? STRICT_OVERFLOW_FINGERPRINT : String(level.tier)
}

/** 超限条目的档位（由指纹还原）。 */
export function overflowLevelOf(entry: Pick<PendingDecision, 'fingerprint'>): OverflowLevel {
  return entry.fingerprint === STRICT_OVERFLOW_FINGERPRINT
    ? { mode: 'strict', tier: 0 }
    : { mode: 'relax', tier: Number.parseInt(entry.fingerprint ?? '', 10) || 0 }
}

/** 超限条目所属的项目（workspace 路径，无项目的会话为 'global'），存在 workspaces[0]。 */
export function overflowScopeOf(entry: Pick<PendingDecision, 'workspaces'>): string | undefined {
  return entry.workspaces?.[0]
}

/** 按 id 读记忆此刻的状态（扫描传入 store.get）：认领条目之后据此核对，不用扫描开头预读的数据。 */
export type ReadMemory = (id: string) => Promise<MemoryRecord | undefined>

/** 记忆此刻仍是这个项目里 active 的提升候选。 */
async function isCandidateNow(id: string, scope: string | undefined, read: ReadMemory): Promise<boolean> {
  const r = await read(id)
  return r?.status === 'active' && r.scope === 'workspace' && r.workspacePath === scope && r.globalCandidate === true
}

/** 体检要把条目挂成待处理时核对它此刻还成立：冲突双方都还 active；提升候选仍是该项目的候选。 */
async function holdsNow(entry: KindKeyed, read: ReadMemory): Promise<boolean> {
  if (kindOf(entry) === 'promote-candidate') return isCandidateNow(entry.memoryIds[0] ?? '', entry.workspaces?.[0], read)
  return (await Promise.all(entry.memoryIds.map(read))).every(r => r?.status === 'active')
}

export type UpsertInput = {
  kind?: PendingKind; memoryIds: string[]; baselineRef?: string; summary: string; workspaces?: string[]; fingerprint?: string
  /** 对规则条的条目：对着的那一条规则（见 schema.ts baselineTargetSchema），身份的一部分；再报时换成这次的（文件的绝对路径可能变了）。 */
  baselineTarget?: BaselineTarget
  /** 冲突：各成员此刻的扫描指纹（见 schema.ts PendingDecision.memberScanFingerprints）。 */
  memberScanFingerprints?: Record<string, string>
  /** 体检给的方案（见 schema.ts PendingDecision.plan）：再报时换成这次的，这次没给就去掉。 */
  plan?: PendingDecision['plan']
  /** 横向冲突回查出处的结果（见 schema.ts PendingDecision.sourceCheck）：再报时换成这次的，这次没回查就去掉。 */
  sourceCheck?: PendingDecision['sourceCheck']
  /** 依据已变的来源（见 schema.ts PendingDecision.via）：再报时换成这次的，这次没给就去掉。 */
  via?: string
  /** 用户指出的矛盾：建卡时算出的原因（见 missReasonOf），跟着 via 'user' 走。 */
  missReason?: MissReason
  /**
   * 入口复核：拿到这一对的认领、进写锁之后第一步调用，早于读账本和任何匹配、收拢；返回 false 就跳过这次挂账，账本不动。
   * 体检用它确认这条发现的依据此刻仍成立：发现可能是扫描开头读的旧内容算出来的，用户在这之间改了记忆、做了裁决时，
   * 按旧指纹挂账会把有效的裁决当成过时的作废。只在内存里，不写进条目。
   */
  recheck?: () => Promise<boolean>
  /**
   * 例外提示这次能不能直接记成已忽略的那一半判定（另一半是账本读全、同一对没有受保护的未决条目，由挂账自己判）：
   * 在这一对的认领和写锁里、配对排除之后合并之前调用（另一半不成立时不调），回真且最终种类是例外时，这次写成的那一版首次落盘就带已忽略。
   * 不给按回假。只在内存里。
   */
  canDismissOnArrival?: () => Promise<boolean>
}
/** isDismissedOnArrival：这次写下的例外首次落盘就记成了已忽略（见 UpsertInput.canDismissOnArrival），不出卡。 */
type UpsertResult = { created: boolean; settled?: true; isSkipped?: true; isDismissedOnArrival?: true; entry: PendingDecision }

/** 能在挂账时直接记成已忽略的种类：例外提示（横向、对规则条）。 */
const DISMISSIBLE_ON_ARRIVAL: readonly PendingKind[] = ['exception', 'rule-exception']

/**
 * 同一对再报：更新 summary / baselineRef 措辞 / workspaces / 指纹，保留 id 与 firstSeenAt。
 * workspaces 与 memoryIds 一一对应，按已有条目的 id 顺序重排。
 * 用户点名的条目（isUserRaised）：体检再报（输入没带来源）时标记和原因跟着留下，只要合并后的种类仍在冲突命名空间；
 * 用户写的说明非空就不被体检的摘要盖掉。输入本身是用户点名（via 'user'）时，旧建议和梦境核实记录都去掉，卡上重新给建议。
 * isHoldCurrent：调用方已按现读的两条核实过梦境方案仍成立（用户点名重开时），方案留不留只看它，不再套再报的旧指纹条件。
 */
function mergeReport(existing: PendingDecision, input: UpsertInput, isHoldCurrent?: boolean): PendingDecision {
  const wasUserRaised = isUserRaised(existing)
  const wsById = new Map(input.memoryIds.map((id, i) => [id, input.workspaces?.[i]]))
  const workspaces = input.workspaces !== undefined ? existing.memoryIds.map(id => wsById.get(id) ?? '(未知)') : undefined
  // 方案按原作用域定的：没记成员扫描指纹的旧条目只比内容，换了作用域也会认成同一份，所以另比作用域。
  const keepHold = existing.kind === 'important-pending' && existing.dreamsHold !== undefined && (isHoldCurrent ?? (isSettledSame(existing, input)
    && (workspaces === undefined || isDeepStrictEqual(workspaces, existing.workspaces))))
  if (!keepHold && kindOf(existing) !== kindOf(input)) {
    // 建议及生成状态只对原种类成立；同指纹改判也要作废，避免改回冲突时重新显示旧建议。
    const { kind: _kind, suggestion: _suggestion, suggestionFailure: _failure, suggestionAttempts: _attempts,
      fingerprint: _fingerprint, memberScanFingerprints: _members, ...rest } = existing
    if (existing.kind === 'important-pending') {
      // 依据变了，用户下次裁决时不能再看到旧方案。
      delete rest.dreamsHold
      delete rest.dreamsReview
      delete rest.change
      delete rest.evidence
    }
    existing = { ...rest, ...(input.kind !== undefined && input.kind !== 'conflict' ? { kind: input.kind } : {}) }
  }
  const { plan: _plan, sourceCheck: _sourceCheck, via: _via, missReason: _missReason, ...rest } = existing
  const via = input.via ?? (wasUserRaised && pairNamespace(existing) === 'conflict' ? 'user' : undefined)
  const missReason = input.missReason ?? (via === 'user' ? existing.missReason : undefined)
  const summary = wasUserRaised && input.via === undefined && existing.summary !== '' ? existing.summary : input.summary
  if (input.via === 'user') {
    delete rest.suggestion
    delete rest.suggestionFailure
    delete rest.suggestionAttempts
    delete rest.dreamsReview
  }
  return {
    ...rest, summary,
    ...(via !== undefined ? { via } : {}),
    ...(missReason !== undefined ? { missReason } : {}),
    ...(input.plan !== undefined ? { plan: input.plan } : {}),
    ...(input.sourceCheck !== undefined ? { sourceCheck: input.sourceCheck } : {}),
    ...(input.baselineRef !== undefined ? { baselineRef: input.baselineRef } : {}),
    ...(input.baselineTarget !== undefined ? { baselineTarget: input.baselineTarget } : {}),
    ...(workspaces !== undefined ? { workspaces } : {}),
    ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
    ...(input.memberScanFingerprints !== undefined ? { memberScanFingerprints: input.memberScanFingerprints } : {}),
  }
}

/**
 * 已裁决条目的结论对这次再报还算数：冲突指纹没变；条目记了各成员的扫描指纹的，这次报的也要一样（这次没带就只比冲突指纹）。
 * 没有成员扫描指纹的旧条目照旧只比冲突指纹。
 */
function isSettledSame(existing: PendingDecision, input: UpsertInput): boolean {
  if (input.fingerprint === undefined || existing.fingerprint !== input.fingerprint) return false
  const was = existing.memberScanFingerprints
  const now = input.memberScanFingerprints
  if (was === undefined || now === undefined) return true
  const keys = Object.keys(was)
  return keys.length === Object.keys(now).length && keys.every(k => now[k] === was[k])
}

/**
 * 用户在记忆查看里选出两条、指出它们互相矛盾时建的条目（via 'user'，账本手改成这个值的同样算）。
 * 视图的标记、梦境「处理矛盾」一步的跳过和锁内复核、体检再报的合并、体检后补建议的梦境范围条件、空摘要时给模型的那一句都按它判。
 */
export function isUserRaised(entry: Pick<PendingDecision, 'via'>): boolean {
  return entry.via === 'user'
}

/**
 * 受保护的未决条目：用户手动指出的（isUserRaised），或「重要、等你定」（important-pending，方案成不成立都算）。
 * 只用在三处：挂账判能不能直接记成已忽略、挂账选合进哪一条（受保护的排在前面）、收拢重复条目（dropDuplicates 不删它）。
 * 后两处不看梦境开关和输入种类；成员删除、梦境处理后的连带清账、对规则条的清账不受它拦。
 */
export function isProtected(entry: Pick<PendingDecision, 'via' | 'kind'>): boolean {
  return isUserRaised(entry) || kindOf(entry) === 'important-pending'
}

/** 挂账选合并对象的顺序：受保护的在前，再按先出现（byFirstSeen）。 */
function byProtectedFirst(a: PendingDecision, b: PendingDecision): number {
  return Number(isProtected(b)) - Number(isProtected(a)) || byFirstSeen(a, b)
}

/**
 * 已结清条目对这次输入的处境（挂账和用户点名建卡共用的分类）：excludes 仍成立的配对排除（excludesPair，不分种类）；
 * holds 同种类同一组副本、不是删一方、结论仍成立（isSettledSame）；deletion 同一对的删一方裁决；rewrite-kept 依据已变、
 * 但是留着撤销回执的改写结清；void 同一对的其余结清（依据已变，结论作废）。未决的、不相干的为 undefined。
 */
export type SettledStanding = 'excludes' | 'holds' | 'deletion' | 'rewrite-kept' | 'void'
export function settledStanding(e: PendingDecision, input: UpsertInput): SettledStanding | undefined {
  if (e.settled === undefined) return undefined
  if (excludesPair(e, input)) return 'excludes'
  if (!samePair(e, input)) return undefined
  if (isDeletionSettled(e)) return 'deletion'
  if (isSettledSame(e, input)) return 'holds'
  return isRewriteSettled(e) ? 'rewrite-kept' : 'void'
}

/**
 * 这条已结清条目把这一对排除在待处理之外：仍成立的配对排除（都保留、不算冲突、记成例外，不分配对种类），或同种类、结论仍成立的「不再提醒」。
 * 别的种类的「不再提醒」不算。input 要同时带冲突指纹和成员扫描指纹；旧条目没记成员扫描指纹时只比冲突指纹（同 isSettledSame）。
 */
export function isRuledOutBy(e: PendingDecision, input: UpsertInput): boolean {
  return e.settled !== undefined && (excludesPair(e, input) || (samePair(e, input) && e.settled.verdict === 'dismiss' && isSettledSame(e, input)))
}

/**
 * 用户指出的一对为什么没在待处理里（建卡那一刻能确定的分类，不是确切的漏检原因）：账本里有排除它的已结清条目（isRuledOutBy）为 ruled-out；
 * 否则有已过有效期的成员为 expired（两条都过期取 validTo 早的，相同取 input.memoryIds 里靠前的）；其余 not-flagged。
 * entries 是这次读全的账本，records 是这次锁内读到的两条。
 */
export function missReasonOf(entries: readonly PendingDecision[], input: UpsertInput, records: readonly MemoryRecord[], now: number): MissReason {
  if (entries.some(e => isRuledOutBy(e, input))) return { kind: 'ruled-out' }
  const expired = records.filter(r => isExpired(r, now))
    .sort((a, b) => a.validTo! - b.validTo! || input.memoryIds.indexOf(a.id) - input.memoryIds.indexOf(b.id))[0]
  return expired === undefined ? { kind: 'not-flagged' } : { kind: 'expired', memoryId: expired.id }
}

/**
 * 「几个项目另有规定」卡上的保留仍算数（这条全局记忆不用再问）：已结清为 dismiss、带保留信息，保留那一刻的全局记忆扫描指纹等于 memoryFingerprint，
 * 并且 workspaces 每一项都在保留时的项目集合里（字符串原样比）。集合缩小、缩到空都还算；多了一个没保留过的项目、全局记忆改过就不算。
 */
export function isStillKept(entry: Pick<PendingDecision, 'settled'>, memoryFingerprint: string, workspaces: readonly string[]): boolean {
  const kept = entry.settled?.verdict === 'dismiss' ? entry.settled.kept : undefined
  return kept !== undefined && kept.fingerprint === memoryFingerprint && workspaces.every(w => kept.workspaces.includes(w))
}

/** 已结清条目回到未决的样子：去掉结清信息和回执清单；带梦境方案（dreamsHold）的换回「重要、等你定」。撤销和重开共用。 */
export function reopenedOf(entry: PendingDecision): PendingDecision {
  const { settled: _settled, changes: _changes, ...open } = entry
  return open.dreamsHold === undefined ? open : { ...open, kind: 'important-pending' }
}

/**
 * pending-decisions 待决账本：等用户裁决的事项。种类见 kind：冲突（缺省）、提升候选、超限提醒。
 * 裁决一律标 settled 留在账本里：两边都留的（含提升候选「留在本项目」、超限「忽略」），指纹不变时不再挂账，
 * 指纹变了（任一方改写、基线变了、换了档位）旧结论作废、按新条目重报；删掉一方的记下快照 id 供撤销，
 * 同一对再被扫到（败方回来了）就回到待处理，败方超出保留窗口后由 sweep 清掉。
 * settled 条目对 get / list 不可见，只有 listSettled、upsert、removeByCopies、removeByMemoryIds、sweep 会看到它。
 * 同一对（samePair）在账本里只有一条未决条目，跨进程也成立：挂账按冲突身份认领（见 upsert）。
 */
/** 账本用的表：带排他认领，清理用条件删除。 */
export type PendingTable = ClaimKvTable<PendingDecision> & Pick<CasKvTable<PendingDecision>, 'deleteIf'> & Partial<Pick<CasKvTable<PendingDecision>, 'revision'>>
  & CheckedGetKvTable<PendingDecision>

declare const checkedLedger: unique symbol

/** 账本的一次列举，带读没读全（见 listAllChecked、listSettledChecked）：只有账本给得出，随手拼的传不进据它删东西、放行还原的函数。 */
export interface CheckedLedger extends CheckedReadMark<typeof checkedLedger> {
  readonly entries: PendingDecision[]
  readonly isComplete: boolean
}

/** 清账候选：列出时的整条条目和它的修订号（读修订号、读条目、再读修订号，两次相等才成立）。 */
export type RuleEntrySnapshot = { entry: PendingDecision & { baselineTarget: BaselineTarget; workspaces: string[] }; revision: string }

/** 不跨进程的表（内存表）用：认领段不另拿锁。 */
const NO_ROOT_LOCK: RootLock = { run: fn => fn() }

/** 条目记上、去掉一个没做完的组；已经是那样的原样返回同一个对象。 */
const withGroup = (entry: PendingDecision, group: string): PendingDecision =>
  (entry.openGroups?.includes(group) === true ? entry : { ...entry, openGroups: [...(entry.openGroups ?? []), group] })
function withoutGroup(entry: PendingDecision, group: string): PendingDecision {
  if (entry.openGroups?.includes(group) !== true) return entry
  const { openGroups, ...rest } = entry
  const left = openGroups.filter(g => g !== group)
  return left.length > 0 ? { ...rest, openGroups: left } : rest
}

/** 即使没有记忆改动，这些回执和报告也需要保留各自的入口。重要标记本身不构成报告。 */
function hasRunReport(entry: PendingDecision): boolean {
  return (entry.indexRun?.receipts.length ?? 0) > 0 || (entry.recoveredVersions?.length ?? 0) > 0
    || entry.drillDown !== undefined || entry.sessionReview !== undefined
    || entry.investigation !== undefined || entry.dreamsSuggestions !== undefined
}

/** 批次条目还有记忆的回执等着补记：这次收不了尾（见 finishChangeRun）。 */
export class RunReceiptsPending extends Error {
  constructor(id: string) {
    super(`条目 ${id} 还有回执等着补记，这次没有收尾`)
    this.name = 'RunReceiptsPending'
  }
}

/** 要写的条目文件在却读不出：什么都没写（见 readForWrite）。 */
export class EntryUnreadable extends Error {
  constructor(id: string) {
    super(`pending decision ${id} is unreadable`)
    this.name = 'EntryUnreadable'
  }
}

/** 存储的 completeCopiesOf：这批 id 各在哪几个作用域里有副本，读不全时 undefined。 */
export type CompleteCopiesOf = (ids: readonly string[]) => Promise<ReadonlyMap<string, Scope[]> | undefined>

/** 按 id 读一条条目（含已结清）的三种结果：有、确认没有、读不出。 */
export type CheckedEntry = { kind: 'found'; entry: PendingDecision } | { kind: 'absent' } | { kind: 'unreadable' }

/**
 * 体检在写入段里算好的一条全局记忆的项目集合：empty 不足两个（或全局记忆已改、不在用、过期）；set 两个以上，带全局记忆此刻的扫描指纹、
 * 项目集合和按它们算的卡指纹（globalDefaultFingerprint）。
 */
export type GlobalDefaultState = { kind: 'empty' } | { kind: 'set'; memoryFingerprint: string; workspaces: string[]; cardFingerprint: string }

/** 同步一条全局记忆的卡：哪条记忆、算好的集合、要写时才调的项目清单快照。 */
export type GlobalDefaultSyncInput = { memoryId: string; state: GlobalDefaultState; snapshot: () => Promise<DefaultProject[]> }

/**
 * 一次同步用的账本：在写入段里完整读一次（readGlobalDefaultLedger），段内不再重读。entries 是读到的全部条目（取规则原话的来源用）；
 * cards 按全局记忆 id 存它的卡条目，本段自己的写入、删除跟着更新，后一条全局记忆看得到前一条的结果。
 */
export interface GlobalDefaultLedger { entries: readonly PendingDecision[]; cards: Map<string, Map<string, PendingDecision>> }

/** 同步一条卡的结果（见 PendingDecisionsStore.syncGlobalDefault）。 */
export type GlobalDefaultSyncResult = 'done' | 'claimed' | 'lock-unavailable'

/** 「保留」请求里拿来比对的：界面加载卡时的卡指纹，和卡上全局记忆卡的 updatedAt、editFingerprint。只比对，不写进任何地方。 */
export type GlobalDefaultKeepRequest = { cardFingerprint: string; base: { updatedAt: number; digest: string } }

/** 「保留」的结果：kept 带这次保留的身份（撤销时要带回来）；stale 卡或全局记忆已变；claimed 正被别处处理；lock-unavailable 写锁不是跨进程互斥。 */
export type GlobalDefaultKept = { kind: 'kept'; keepId: string } | { kind: 'stale' } | { kind: 'claimed' } | { kind: 'lock-unavailable' }

/** 卡条目的摘要：项目数在卡上现算，摘要不带数字，集合变了不用改它。 */
const GLOBAL_DEFAULT_SUMMARY = '这条全局记忆在多个项目里另有规定'

/** 用户点名建卡时锁内复核两条记忆的结果：通过时给这次读到的两条和挂账输入（带两种指纹、via 'user'）。 */
export type RaisePrepared =
  | { kind: 'ok'; records: MemoryRecord[]; input: UpsertInput }
  | { kind: 'not-found' | 'stale'; memoryIds: string[] }
  | { kind: 'has-secret' }

/** 用户点名建卡的结果：existing 这一对已有未决条目（一字不改）；created 写下的那一条；其余是没写业务数据的拒绝。 */
export type RaiseOutcome =
  | { kind: 'existing'; entry: PendingDecision }
  | { kind: 'created'; entry: PendingDecision }
  | { kind: 'refused'; code: 'claimed' | 'ledger-incomplete' | 'ledger-ambiguous' | 'llm-unavailable' | 'has-secret' }
  | { kind: 'refused'; code: 'not-found' | 'stale'; memoryIds: string[] }

/**
 * 用户点名建卡的依赖：prepare 在认领和写锁内复核两条记忆；isHoldCurrent 判条目上的梦境方案对这次读到的两条是否仍成立
 * （放在 dreams-proposal.ts，由调用方传进来）；hasModel 拿不拿得到模型；log 记已提交之后认领释放出的错。
 */
export type RaiseIo = {
  prepare: () => Promise<RaisePrepared>
  isHoldCurrent: (entry: PendingDecision, records: readonly MemoryRecord[]) => boolean
  hasModel: boolean
  now: number
  log: { warn: (message: string) => void }
}

export class PendingDecisionsStore {
  private table: PendingTable
  private readonly lock: RootLock
  private readonly retentionMs: () => number
  private readonly completeCopiesOf: CompleteCopiesOf | undefined

  /**
   * lock：记忆根写锁，认领段整段在锁内；接线层注入插件实例的那一把。缺省不拿锁，只给内存表用。
   * options.retentionMs：保留期（毫秒），清扫时现取；接线层按配置项 retention.days 给，缺省 RETENTION_MS。
   * options.completeCopiesOf：这批 id 各在哪几个作用域里有副本、读不全时 undefined（存储的 completeCopiesOf），挂账时给缺作用域的旧条目补齐用；不给就不补。
   */
  constructor(table: PendingTable, lock: RootLock = NO_ROOT_LOCK, options: { retentionMs?: () => number; completeCopiesOf?: CompleteCopiesOf } = {}) {
    this.table = table
    this.lock = lock
    this.retentionMs = options.retentionMs ?? (() => RETENTION_MS)
    this.completeCopiesOf = options.completeCopiesOf
  }

  /**
   * 认领一条条目后在写锁内执行 fn，跑完释放：同一条目同时只有一个持有者（侧表实现跨进程），两条相反的裁决不会各删一方；
   * 别的进程的写入插不进 fn 中间。先认领再拿锁：已被别人认领时不等待（也不等锁），返回 { isClaimed: false }，什么都不做。
   * fn 里不能等模型。fn 里要重新读条目确认它仍是期望的状态：认领之前它可能刚被别人裁决完。不可重入：fn 里不能再认领同一条。
   * 认领在同一段持锁里放掉（表与账本用同一把锁，释放是段内再进）：fn 做完不再争锁，免得等锁超时把做成了的事报成失败。
   * 第一次拿锁就失败时 fn 没跑，单独清理认领；清理失败不盖掉拿锁的错误，认领留到超时按残留清。
   */
  async withClaim<R>(id: string, fn: () => Promise<R>): Promise<{ isClaimed: true; value: R } | { isClaimed: false }> {
    const release = await this.table.claim(id)
    if (release === undefined) return { isClaimed: false }
    let isEntered = false
    try {
      const value = await this.lock.run(async () => {
        isEntered = true
        try {
          return await fn()
        } finally {
          await release()
        }
      })
      return { isClaimed: true, value }
    } catch (err) {
      if (!isEntered) await release().catch(() => {})
      throw err
    }
  }

  /**
   * 只认领、不拿写锁：一段要分好几次写入段做的流程（逐项应用一个变更集）期间占着这条条目，撤销、裁决这类 withClaim 的操作碰到它
   * 就按「正在处理」不动。返回释放函数；已被别人认领返回 undefined。持有进程退出后认领按残留清掉。
   */
  hold(id: string): Promise<(() => Promise<void>) | undefined> {
    return this.table.claim(id)
  }

  /** 认领一对冲突的身份后执行 fn（同 withClaim，不等待）：挂账和要删一方的裁决都先认领它，同一对同时只有一处在动。 */
  withPairClaim<R>(entry: KindKeyed, fn: () => Promise<R>): Promise<{ isClaimed: true; value: R } | { isClaimed: false }> {
    return this.withClaim(idPairKey(entry), fn)
  }

  async list(): Promise<PendingDecision[]> {
    return (await this.table.list()).map(([, e]) => e).filter(e => !e.settled).sort((a, b) => a.firstSeenAt - b.firstSeenAt)
  }

  async get(id: string): Promise<PendingDecision | undefined> {
    const entry = await this.table.get(id)
    return entry?.settled ? undefined : entry
  }

  /** 已裁决条目（含删一方留作撤销的），按裁决时间升序。 */
  async listSettled(): Promise<PendingDecision[]> {
    return (await this.table.list()).map(([, e]) => e).filter(e => e.settled).sort((a, b) => a.settled!.at - b.settled!.at)
  }

  /** 已裁决条目，带账本读没读全（梦境报告用：有条目读不出时说没列全，不当成没有）。顺序同 listSettled。 */
  async listSettledChecked(): Promise<CheckedLedger> {
    const { entries, isComplete } = await this.table.listChecked()
    return { entries: entries.map(([, e]) => e).filter(e => e.settled).sort((a, b) => a.settled!.at - b.settled!.at), isComplete } as CheckedLedger
  }

  /**
   * 全部条目（未决和已结清），带账本读没读全：例外表据它整体重算，没读全就不能把没列出的当成没有。
   */
  async listAllChecked(): Promise<CheckedLedger> {
    const { entries, isComplete } = await this.table.listChecked()
    return { entries: entries.map(([, e]) => e), isComplete } as CheckedLedger
  }

  /** 按 id 读一条条目，已结清的也给（get 隐藏已结清的）。不重算指纹。 */
  getIncludingSettled(id: string): Promise<PendingDecision | undefined> {
    return this.table.get(id)
  }

  /** 按 id 读一条条目（含已结清），分开「确认没有」和「读不出」：文件在却读不了、解析不了算读不出。 */
  async getChecked(id: string): Promise<CheckedEntry> {
    const { value, isReadable } = await this.table.getChecked(id)
    if (!isReadable) return { kind: 'unreadable' }
    return value === undefined ? { kind: 'absent' } : { kind: 'found', entry: value }
  }

  /**
   * 批次条目里做了操作、还没收尾的（有 changes、没有 receipts）。isComplete 为假：有条目读不出，
   * 不在 ids 里的不能当成已经收过或已经不在。
   */
  async listUnfinishedRuns(): Promise<{ ids: string[]; isComplete: boolean }> {
    const { entries, isComplete } = await this.table.listChecked()
    return { ids: entries.filter(([, e]) => e.settled !== undefined && e.changes !== undefined && e.receipts === undefined).map(([id]) => id), isComplete }
  }

  /**
   * settled：命中已裁决条目且指纹没变，没有挂账，entry 是那条已裁决条目。
   * 整个查找、新建按冲突身份认领（pairClaimKey）：两次体检同时扫到同一对（agent 体检不认领体检范围、或两个宿主进程），
   * 不认领的话都读到「还没有」、各建一条，之后两条各裁一个相反的结论会把双方都删掉。认领不到说明别处正在挂这一对，
   * 不等待，返回 isSkipped，entry 是这次要报的内容、没写进账本，这次不挂账，下次体检再说。
   * 改已有条目前先认领它、认领后重读：读快照之后它可能刚被裁决或撤销，不拿旧快照盖掉。正被别人认领（正在裁决）的
   * 不动，返回 isSkipped。给了 read 时，把条目挂成待处理（重开删一方的裁决、作废旧结论、更新未决条目）之前按记忆
   * 此刻的状态核对一遍（holdsNow），对不上也返回 isSkipped：刚删掉败方的裁决不会被当成「败方回来了」反撤。
   * 挂上之后（新建、更新、重开，或命中仍成立的两边都留结论）收拢同一对多出来的未决条目，见 dropDuplicates。
   */
  async upsert(input: UpsertInput, now: number, read?: ReadMemory): Promise<UpsertResult> {
    const draft: PendingDecision = {
      id: genId('pd'),
      ...(input.kind !== undefined && input.kind !== 'conflict' ? { kind: input.kind } : {}),
      memoryIds: input.memoryIds,
      ...(input.via !== undefined ? { via: input.via } : {}),
      ...(input.baselineRef !== undefined ? { baselineRef: input.baselineRef } : {}),
      ...(input.baselineTarget !== undefined ? { baselineTarget: input.baselineTarget } : {}),
      summary: input.summary,
      ...(input.plan !== undefined ? { plan: input.plan } : {}),
      ...(input.sourceCheck !== undefined ? { sourceCheck: input.sourceCheck } : {}),
      firstSeenAt: now,
      ...(input.workspaces !== undefined ? { workspaces: input.workspaces } : {}),
      ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
      ...(input.memberScanFingerprints !== undefined ? { memberScanFingerprints: input.memberScanFingerprints } : {}),
    }
    const claimed = await this.withPairClaim(input, () => this.upsertClaimed(input, draft, now, read))
    return claimed.isClaimed ? claimed.value : { created: false, isSkipped: true, entry: draft }
  }

  /**
   * 持有冲突身份的认领时挂账：同一对的查找、新建、收拢同时只有一处在做。
   * 账本按带完整性的读取列出：读得出的条目不管读没读全都照常参与匹配、合并、结清命中和收拢，读没读全只影响例外能不能直接记成已忽略。
   */
  private async upsertClaimed(input: UpsertInput, draft: PendingDecision, now: number, read?: ReadMemory): Promise<UpsertResult> {
    if (input.recheck !== undefined && !(await input.recheck())) return { created: false, isSkipped: true, entry: draft }
    if (!(await this.fillLegacyScopes(input))) return { created: false, isSkipped: true, entry: draft }
    const listed = await this.listAllChecked()
    const entries = listed.entries.map(e => [e.id, e] as const)
    // 先看已裁决的同一对，再看未决的同一对（垂直冲突的 baselineRef 措辞每次扫描都可能不同，不能按它分开，否则每次重扫都多一条）。
    // 未决的受保护的在前、再按先出现排：修复前留下的重复条目里沿用最早的那条，用户指出的、「重要、等你定」的不被普通的那条吞掉
    const opens = entries.filter(([, e]) => e.settled === undefined && sameOpenPair(e, input)).sort(([, a], [, b]) => byProtectedFirst(a, b))
    // 配对排除和挂账共用认领段；裁决中的条目要等下轮再判，避免按旧结论重新挂账。
    if ((PAIR_FINDING_KINDS as readonly PendingKind[]).includes(kindOf(input))) {
      const excludes = (e: PendingDecision) => settledStanding(e, input) === 'excludes'
      for (const [id, seen] of entries.filter(([, e]) => excludes(e))) {
        const claimed = await this.withClaim(id, async () => {
          const current = await this.table.get(id)
          return current !== undefined && excludes(current) ? current : undefined
        })
        if (!claimed.isClaimed) return { created: false, isSkipped: true, entry: seen }
        if (claimed.value !== undefined) {
          await this.dropDuplicates(opens.map(([openId]) => openId), id, input)
          return { created: false, settled: true, entry: claimed.value }
        }
      }
    }
    // 直接记成已忽略：账本读全、同一对上没有受保护的未决条目（按合并之前读到的判），再问调用方（梦境开关在锁内现读）
    const canDismiss = listed.isComplete && !opens.some(([, e]) => isProtected(e)) && input.canDismissOnArrival !== undefined && await input.canDismissOnArrival()
    // 这次写成的那一版：最终种类是例外、又能直接忽略时首次落盘就带已忽略，不先写未决再结清
    const arrived = (e: PendingDecision): PendingDecision => (canDismiss && DISMISSIBLE_ON_ARRIVAL.includes(kindOf(e)) ? { ...e, settled: { verdict: 'dismiss', at: now } } : e)
    const dismissal = (e: PendingDecision) => (e.settled !== undefined ? { isDismissedOnArrival: true as const } : {})
    const matches = [...entries.filter(([, e]) => e.settled !== undefined && samePair(e, input)), ...opens]
    const holds = async () => read === undefined || await holdsNow(input, read)
    let result: UpsertResult | undefined
    for (const [id, seen] of matches) {
      const claimed = await this.withClaim(id, async (): Promise<Omit<UpsertResult, 'created'> & { created: false } | undefined> => {
        const existing = await this.table.get(id)
        if (existing === undefined || !(existing.settled === undefined ? sameOpenPair(existing, input) : samePair(existing, input))) return undefined
        if (existing.settled !== undefined) {
          // 同一对的结清：仍成立的配对排除和同种类仍成立的结论一样，不挂账
          const standing = settledStanding(existing, input)
          if (standing === 'excludes' || standing === 'holds') {
            return { created: false, settled: true, entry: existing }
          }
          if (!(await holds())) return { created: false, isSkipped: true, entry: existing }
          // 垂直改写（没有删除项）：指纹变了（基线或记忆又改了）另挂一条未决的，改写的结清留到保留窗口结束，撤销回执不丢
          if (standing === 'rewrite-kept') return undefined
          if (standing === 'void') {
            await this.table.delete(id) // 指纹变了：旧结论作废
            return undefined
          }
          // 删一方的裁决：同一对又被扫到、双方此刻都在，说明败方回来了（快照恢复等），回到待处理，沿用原条目
          const reopened = mergeReport(reopenedOf(existing), input)
          await this.table.put(reopened.id, reopened)
          return { created: false, entry: reopened }
        }
        if (!(await holds())) return { created: false, isSkipped: true, entry: existing }
        const updated = arrived(mergeReport(existing, input))
        await this.table.put(updated.id, updated)
        return { created: false, entry: updated, ...dismissal(updated) }
      })
      if (!claimed.isClaimed) return { created: false, isSkipped: true, entry: seen }
      if (claimed.value !== undefined) {
        result = claimed.value
        break
      }
    }
    if (result === undefined) {
      const born = arrived(draft)
      await this.table.put(born.id, born)
      result = { created: true, entry: born, ...dismissal(born) }
    }
    if (!result.isSkipped) await this.dropDuplicates(opens.map(([id]) => id), result.entry.id, input)
    return result
  }

  /**
   * 挂账前给缺作用域（missing）的旧条目补上 workspaces，之后照常按副本匹配。候选是按输入的作用域补齐之后，按挂账的三种匹配语义（couldMatch）能和输入对上的；
   * 输入的每个成员都要有唯一归属（legacyOwner），且就是输入记的那个作用域，才补，补的是候选各自按 memoryIds 顺序的标签。
   * 说不准、对不上的不动，输入按新条目挂账：按 id 只用来找候选，不授权任何别的写入。逐条认领、重读，仍是 missing 才写。
   * 候选正被别处认领时返回 false（这次挂账跳过，下次体检再说），否则 true。对不上的条目不是候选，被认领也不挡这次挂账。
   */
  private async fillLegacyScopes(input: UpsertInput): Promise<boolean> {
    const own = entryCopies(input)
    if (own.kind !== 'copies' || this.completeCopiesOf === undefined) return true
    const labelOf = new Map(own.members.map(m => [m.memoryId, m.label]))
    // 按补齐之后的样子判：三种匹配语义和依据已变的方向都对不上的，补了也匹配不上，不算候选、不认领它
    const candidates = (await this.table.list()).filter(([, e]) => entryCopies(e).kind === 'missing'
      && pairKey(e) === pairKey(input) && couldMatch({ ...e, workspaces: e.memoryIds.map(memoryId => labelOf.get(memoryId)!) }, input))
    if (candidates.length === 0) return true
    const owners = await this.legacyOwners(own.members.map(m => m.memoryId))
    if (owners === undefined || own.members.some(m => owners.get(m.memoryId) !== m.label)) return true
    for (const [id] of candidates) {
      const claimed = await this.withClaim(id, async () => {
        const current = await this.table.get(id)
        if (current === undefined || entryCopies(current).kind !== 'missing') return
        await this.table.put(id, { ...current, workspaces: current.memoryIds.map(memoryId => labelOf.get(memoryId)!) })
      })
      if (!claimed.isClaimed) return false
    }
    return true
  }

  /**
   * 这批 id 各自的唯一归属：只在一个作用域里有副本时为那个作用域的账本标签，有几份、一份都没有时没有这一项。
   * 读不全、查副本出错时整批说不准（undefined）。整批只查一次。
   */
  private async legacyOwners(ids: readonly string[]): Promise<Map<string, string> | undefined> {
    try {
      const copies = await this.completeCopiesOf!(ids)
      return copies && new Map([...copies].filter(([, scopes]) => scopes.length === 1).map(([id, scopes]) => [id, ledgerLabel(scopes[0]!)]))
    } catch {
      return undefined
    }
  }

  /**
   * 收拢同一对多出来的未决条目（按冲突身份认领之前，并发挂账会建出几条）：keepId 之外的逐条认领、重读，仍是未决的同一对才删。
   * 留下的是这次挂上的那条，或命中的两边都留结论（结论仍成立，多出来的未决条目不该再裁一次）。
   * 已结清的不动：删一方的裁决记着撤销要用的快照，由重开、sweep 处理。正被认领（正在裁决）的这次不动，下次挂账再收。
   * 受保护的（isProtected）不删：用户指出的标记和说明、「重要、等你定」的方案不因收拢丢掉，同一对可能因此留几条受保护的未决条目。
   */
  private async dropDuplicates(openIds: readonly string[], keepId: string, input: UpsertInput): Promise<void> {
    for (const id of openIds) {
      if (id === keepId) continue
      await this.withClaim(id, async () => {
        const e = await this.table.get(id)
        if (e !== undefined && e.settled === undefined && !isProtected(e) && sameOpenPair(e, input)) await this.table.delete(id)
      })
    }
  }

  /**
   * 记下裁决。两边都留的靠指纹判断以后变没变：没有指纹的旧条目无从判断，退回直接移除，返回 false。条目不在也返回 false，读不出时抛 EntryUnreadable。
   * 删一方的留账是为了撤销，不看指纹；snapshotId 是删败方前的快照。fingerprint 给出时换掉条目上的指纹
   * （「留在本项目」按记忆此刻的内容记，不用上次体检时的）；memberScanFingerprints 给出时换掉条目上各成员的扫描指纹（冲突两边都留时按双方此刻的记）。
   * isBornSettled、misplacedIgnore、proposal 见 schema。顺手清扫超出保留窗口的条目。
   */
  async settle(
    id: string, verdict: SettledVerdict, now: number,
    opts: {
      snapshotId?: string; fingerprint?: string; memberScanFingerprints?: Record<string, string>
      isBornSettled?: true; misplacedIgnore?: MisplacedIgnore; proposal?: SettledProposal; droppedLinks?: LinkIds
    } = {},
  ): Promise<boolean> {
    let entry = await this.readForWrite(id)
    if (!entry) return false
    if (entry.kind === 'important-pending' && entry.dreamsHold !== undefined && verdict !== 'adopt') {
      entry = { ...entry, kind: entry.dreamsHold.fromKind }
    }
    if (!entry.changes?.length && entry.fingerprint === undefined && opts.fingerprint === undefined && verdictLoser(entry, verdict) === undefined) {
      await this.table.delete(id)
      return false
    }
    await this.table.put(id, {
      ...entry,
      ...(opts.fingerprint !== undefined ? { fingerprint: opts.fingerprint } : {}),
      ...(opts.memberScanFingerprints !== undefined ? { memberScanFingerprints: opts.memberScanFingerprints } : {}),
      settled: {
        verdict, at: now, ...(opts.snapshotId !== undefined ? { snapshotId: opts.snapshotId } : {}), ...(opts.isBornSettled ? { isBornSettled: true as const } : {}),
        ...(opts.misplacedIgnore !== undefined ? { misplacedIgnore: opts.misplacedIgnore } : {}),
        ...(opts.proposal !== undefined ? { proposal: opts.proposal } : {}),
        ...(opts.droppedLinks !== undefined ? { droppedLinks: opts.droppedLinks } : {}),
      },
    })
    await this.sweep(now)
    return true
  }

  /**
   * 连带清理：删一方的已裁决条目，败方软删时刻就是裁决时刻，超出保留窗口后败方已被维护点物理删除、
   * 快照也已过期，撤销无从谈起，条目一起清掉（提升为全局的同理：快照过期即不可撤销）（与 storage 维护点、SnapshotStore.sweep 同一个保留期）。
   */
  async sweep(now: number): Promise<void> {
    const retentionMs = this.retentionMs()
    for (const [key, e] of await this.table.list()) {
      // 读到之后条目可能被重开（同一对再被扫到、撤销）：删之前按此刻的值再判一次
      if (isUndoExpired(e, now, retentionMs)) await this.table.deleteIf(key, current => isUndoExpired(current, now, retentionMs))
    }
  }

  /**
   * 冲突按处理方案改写了记忆（融合、垂直改写）之后结清它（裁决值 plan-applied）：writes 是这次实际提交的每一项（按写入顺序，同整理所选），
   * 回执按它算，记进结清信息；另记改前快照、依据和结论代码、结清前的冲突指纹（撤销时还原），条目指纹换成改后的 fingerprint，
   * 以后同一对（垂直的同一条）再被扫到时不再挂账。条目不存在或已结清返回 false，读不出时报错。调用方持有条目认领。顺手清扫超出保留窗口的条目。
   */
  async settlePlan(
    id: string,
    input: { writes: readonly PlanWrite[]; proposal: SettledProposal; snapshotId: string; fingerprint: string; memberScanFingerprints?: Record<string, string>; changes?: ChangeReceipt[] },
    now: number,
  ): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry === undefined || entry.settled !== undefined) return false
    await this.table.put(id, {
      ...entry, fingerprint: input.fingerprint,
      // 各成员的内容指纹换成改后的，同冲突指纹：按改后内容再报时算已结清
      ...(input.memberScanFingerprints !== undefined ? { memberScanFingerprints: input.memberScanFingerprints } : {}),
      // 按变更集落盘的：逐操作回执记在条目上，撤销按它们逐个还原
      ...(input.changes !== undefined ? { changes: input.changes } : {}),
      settled: {
        verdict: 'plan-applied', at: now, snapshotId: input.snapshotId, proposal: input.proposal, receipts: receiptsOf(input.writes),
        ...(entry.fingerprint !== undefined ? { priorFingerprint: entry.fingerprint } : {}),
        ...(entry.memberScanFingerprints !== undefined ? { priorMemberScanFingerprints: entry.memberScanFingerprints } : {}),
      },
    })
    await this.sweep(now)
    return true
  }

  /**
   * 用户在记忆查看里指出一对记忆互相矛盾，建一张带标记（via 'user'）的冲突卡。整段在这一对的配对认领和写锁里，
   * 只在能唯一确定目标时写，最多一次业务写入（给缺作用域的旧条目补作用域除外），所有认领、重读和拒绝都在这次写入之前：
   * 1. 锁内复核两条（io.prepare），之后的指纹、原因、梦境方案判定只用这次读到的；
   * 2. 账本读全，补一次缺作用域的旧条目，再读全一次，以后的判定只用这份列表；
   * 3. 这一对已有未决条目（sameOpenPair，取最早的）：认领、重读后仍是它就回 existing，一字不改；
   * 4. 拿不到模型不建；已结清的按 settledStanding 分：仍成立的排除和删一方裁决合计两条及以上、或唯一一条成立的不是排除（isRuledOutBy）时
   *    说不准接哪一条，回 ledger-ambiguous；唯一一条就重开它；依据已变的作废结清沿原 id 写回（取结清最晚的）；都没有就新建。
   * 重开时梦境方案对这次读到的两条仍成立（io.isHoldCurrent）才按「重要、等你定」重开，否则去掉旧方案按冲突重开。
   * 写成之后哪一层认领释放抛错都返回已写下的结果（记一笔日志）；写之前抛错照常抛出。
   */
  async raiseByUser(pair: { memoryIds: string[] }, io: RaiseIo): Promise<RaiseOutcome> {
    let committed: RaiseOutcome | undefined
    const commit = (outcome: RaiseOutcome): RaiseOutcome => (committed = outcome)
    try {
      const claimed = await this.withPairClaim(pair, async (): Promise<RaiseOutcome> => {
        const prepared = await io.prepare()
        if (prepared.kind === 'has-secret') return { kind: 'refused', code: 'has-secret' }
        if (prepared.kind !== 'ok') return { kind: 'refused', code: prepared.kind, memoryIds: prepared.memoryIds }
        const { records, input } = prepared
        if (!(await this.listAllChecked()).isComplete) return { kind: 'refused', code: 'ledger-incomplete' }
        if (!(await this.fillLegacyScopes(input))) return { kind: 'refused', code: 'claimed' }
        const { entries, isComplete } = await this.listAllChecked()
        if (!isComplete) return { kind: 'refused', code: 'ledger-incomplete' }
        const open = entries.filter(e => e.settled === undefined && sameOpenPair(e, input)).sort(byFirstSeen)[0]
        if (open !== undefined) {
          const held = await this.withClaim(open.id, async (): Promise<RaiseOutcome> => {
            const current = await this.getChecked(open.id)
            if (current.kind === 'unreadable') return { kind: 'refused', code: 'ledger-incomplete' }
            if (current.kind === 'absent' || current.entry.settled !== undefined || !sameOpenPair(current.entry, input)) return { kind: 'refused', code: 'claimed' }
            return commit({ kind: 'existing', entry: current.entry })
          })
          return held.isClaimed ? held.value : { kind: 'refused', code: 'claimed' }
        }
        if (!io.hasModel) return { kind: 'refused', code: 'llm-unavailable' }
        const standings = entries.flatMap(e => {
          const standing = settledStanding(e, input)
          return standing === undefined ? [] : [{ e, standing }]
        })
        const binding = standings.filter(x => x.standing === 'excludes' || x.standing === 'holds')
        const deletions = standings.filter(x => x.standing === 'deletion')
        if (binding.length + deletions.length >= 2) return { kind: 'refused', code: 'ledger-ambiguous' }
        if (binding.length === 1 && !isRuledOutBy(binding[0]!.e, input)) return { kind: 'refused', code: 'ledger-ambiguous' }
        const reopen = binding[0] ?? deletions[0]
        const latestVoid = standings.filter(x => x.standing === 'void')
          .sort((a, b) => a.e.settled!.at - b.e.settled!.at || (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0)).at(-1)
        const target = reopen ?? latestVoid
        const missReason: MissReason = binding.length === 1 ? { kind: 'ruled-out' } : missReasonOf(entries, input, records, io.now)
        const reported = { ...input, missReason }
        const write = async (entry: PendingDecision): Promise<RaiseOutcome> => {
          await this.table.put(entry.id, entry)
          return commit({ kind: 'created', entry })
        }
        if (target === undefined) {
          return write({
            id: genId('pd'), memoryIds: input.memoryIds, via: 'user', missReason, summary: input.summary, firstSeenAt: io.now,
            ...(input.workspaces !== undefined ? { workspaces: input.workspaces } : {}),
            ...(input.fingerprint !== undefined ? { fingerprint: input.fingerprint } : {}),
            ...(input.memberScanFingerprints !== undefined ? { memberScanFingerprints: input.memberScanFingerprints } : {}),
          })
        }
        const { id } = target.e
        const written = await this.withClaim(id, async (): Promise<RaiseOutcome> => {
          const current = await this.getChecked(id)
          if (current.kind === 'unreadable') return { kind: 'refused', code: 'ledger-incomplete' }
          if (current.kind === 'absent' || settledStanding(current.entry, input) !== target.standing) return { kind: 'refused', code: 'claimed' }
          const { dreamsHold: _hold, change: _change, evidence: _evidence, ...withoutHold } = current.entry
          if (target === reopen) {
            const isHold = io.isHoldCurrent(current.entry, records)
            return write(mergeReport(reopenedOf(isHold ? current.entry : withoutHold), reported, isHold))
          }
          // 依据已变的结清：沿原 id 写回成未决，不先删后建
          const { settled: _settled, changes: _changes, dreamsReview: _review, ...open } = withoutHold
          return write(mergeReport({ ...open, firstSeenAt: io.now }, reported))
        })
        return written.isClaimed ? written.value : { kind: 'refused', code: 'claimed' }
      })
      return claimed.isClaimed ? claimed.value : { kind: 'refused', code: 'claimed' }
    } catch (error) {
      if (committed === undefined) throw error
      io.log.warn(`用户指出的矛盾已记进账本（条目 ${committed.kind === 'refused' ? '' : committed.entry.id}），释放认领时出错：${error instanceof Error ? error.message : String(error)}`)
      return committed
    }
  }

  /**
   * 同步「几个项目另有规定」卡用的账本：带读全校验完整读一次，建成按全局记忆分的卡索引。没读全或读取抛错返回 undefined，调用方整步不做。
   * 调用方在持根写锁的写入段里调：账本的写入都要这把锁，段内读一次就够。
   */
  async readGlobalDefaultLedger(): Promise<GlobalDefaultLedger | undefined> {
    let read: { entries: PendingDecision[]; isComplete: boolean }
    try {
      read = await this.listAllChecked()
    } catch {
      return undefined
    }
    if (!read.isComplete) return undefined
    const cards = new Map<string, Map<string, PendingDecision>>()
    for (const e of read.entries) {
      if (kindOf(e) !== 'global-default') continue
      const memoryId = e.memoryIds[0]!
      let mine = cards.get(memoryId)
      if (mine === undefined) cards.set(memoryId, mine = new Map())
      mine.set(e.id, e)
    }
    return { entries: read.entries, cards }
  }

  /**
   * 体检收尾按算好的项目集合同步一条全局记忆的「几个项目另有规定」卡（调用方在写入段里调，state 在段内算，ledger 是本段读全的那一份）。
   * 先认领这张卡的配对身份（种类 global-default 加全局记忆 id，和冲突类的认领分开），进持锁回调后查跨进程互斥；
   * 要写、要删的条目再逐条认领、重读，每次写入或删除前调 checkpoint（叫停就抛，已做的不回滚）。见 syncGlobalDefaultClaimed 的分支。
   * 返回：done；claimed 这条记忆的卡正被别处处理，什么都没做；lock-unavailable 写锁不是跨进程互斥，不写。
   */
  async syncGlobalDefault(input: GlobalDefaultSyncInput, ledger: GlobalDefaultLedger, now: number, checkpoint: () => void): Promise<GlobalDefaultSyncResult> {
    const claimed = await this.withPairClaim({ kind: 'global-default', memoryIds: [input.memoryId] }, async (): Promise<GlobalDefaultSyncResult> => {
      if (this.lock.isExclusive?.() !== true) return 'lock-unavailable'
      return this.syncGlobalDefaultClaimed(input, ledger, now, checkpoint)
    })
    return claimed.isClaimed ? claimed.value : 'claimed'
  }

  /**
   * 持有卡的配对认领时按集合处理同一条全局记忆的卡条目（取自本段的账本索引，未决按先出现排）：
   * 1. 空集：未决的逐条删掉，已结清的不动。
   * 2. 有一条保留仍算数（isStillKept）：不新建，删掉未决的，保留记录不变。
   * 3. 有未决的：最早那条是目标，卡指纹不同才同 id 一次写入换指纹、成员扫描指纹和快照（首次出现时刻不变）；之后删其余未决的，再删保留不再算数的。
   * 4. 没有未决、有不再算数的保留：取一条原地转回未决（去掉结清信息、换指纹和快照、首次出现时刻记成 now），一次写入，不先删再建。
   * 5. 一条都没有：新建未决的。
   * 目标认领不到、重读已变：这条记忆这次跳过（claimed）；清理时认领不到、重读已变的那一条跳过。快照只在真要写时才取。写入、删除后更新索引。
   */
  private async syncGlobalDefaultClaimed(input: GlobalDefaultSyncInput, ledger: GlobalDefaultLedger, now: number, checkpoint: () => void): Promise<GlobalDefaultSyncResult> {
    const isMine = (e: PendingDecision) => kindOf(e) === 'global-default' && e.memoryIds[0] === input.memoryId
    let index = ledger.cards.get(input.memoryId)
    if (index === undefined) ledger.cards.set(input.memoryId, index = new Map())
    const mine = index
    const entries = [...mine.values()]
    const opens = entries.filter(e => e.settled === undefined).sort(byFirstSeen)
    const settled = entries.filter(e => e.settled !== undefined)
    const { state } = input
    const write = async (entry: PendingDecision) => {
      await this.table.put(entry.id, entry)
      mine.set(entry.id, entry)
    }
    /** 认领、重读，仍满足 isStill 才删；认领不到、已变的跳过。 */
    const dropIf = async (id: string, isStill: (e: PendingDecision) => boolean) => {
      await this.withClaim(id, async () => {
        const current = await this.table.get(id)
        if (current === undefined || !isMine(current) || !isStill(current)) return
        checkpoint()
        await this.table.delete(id)
        mine.delete(id)
      })
    }
    const isOpen = (e: PendingDecision) => e.settled === undefined
    if (state.kind === 'empty') {
      for (const e of opens) await dropIf(e.id, isOpen)
      return 'done'
    }
    const isKept = (e: PendingDecision) => isStillKept(e, state.memoryFingerprint, state.workspaces)
    if (settled.some(isKept)) {
      for (const e of opens) await dropIf(e.id, isOpen)
      return 'done'
    }
    const card = async (): Promise<Pick<PendingDecision, 'fingerprint' | 'memberScanFingerprints' | 'defaultProjects'>> => ({
      fingerprint: state.cardFingerprint,
      memberScanFingerprints: { [copyKey({ scopeKey: GLOBAL_SCOPE_KEY, memoryId: input.memoryId })]: state.memoryFingerprint },
      defaultProjects: await input.snapshot(),
    })
    const target = opens[0] ?? settled[0]
    if (target === undefined) {
      const fields = await card()
      checkpoint()
      await write({ id: genId('pd'), kind: 'global-default', memoryIds: [input.memoryId], summary: GLOBAL_DEFAULT_SUMMARY, firstSeenAt: now, workspaces: [GLOBAL_SCOPE_KEY], ...fields })
      return 'done'
    }
    const wasOpen = isOpen(target)
    const written = await this.withClaim(target.id, async () => {
      const current = await this.table.get(target.id)
      if (current === undefined || !isMine(current) || isOpen(current) !== wasOpen || (!wasOpen && isKept(current))) return false
      if (wasOpen && current.fingerprint === state.cardFingerprint) return true
      const fields = await card()
      checkpoint()
      const { settled: _settled, ...open } = current
      await write({ ...open, ...fields, ...(wasOpen ? {} : { firstSeenAt: now }) })
      return true
    })
    if (!written.isClaimed || !written.value) return 'claimed'
    if (!wasOpen) return 'done'
    for (const e of opens.slice(1)) await dropIf(e.id, isOpen)
    for (const e of settled) await dropIf(e.id, current => current.settled !== undefined && !isKept(current))
    return 'done'
  }

  /**
   * 「几个项目另有规定」卡上的「保留」：先认领卡的配对身份、再认领条目，进持锁回调后查跨进程互斥（无效回 lock-unavailable），
   * 认领不到回 claimed。锁内重读并核对：条目在且未决、种类对、卡指纹等于 request.cardFingerprint；readG 读到的全局副本在、在用、
   * updatedAt 和 editFingerprint 等于 request.base、扫描指纹等于卡上记的。任一不符回 stale，什么都不写。
   * 通过后一次写入结清为 dismiss，记下卡上的项目、全局记忆此刻的扫描指纹和这次保留的 keepId；之后清扫，清扫出错只记日志。
   */
  async keepGlobalDefault(id: string, request: GlobalDefaultKeepRequest, readG: (memoryId: string) => Promise<MemoryRecord | undefined>, now: number, log: (message: string) => void): Promise<GlobalDefaultKept> {
    const seen = await this.table.get(id)
    if (seen === undefined || seen.settled !== undefined || kindOf(seen) !== 'global-default') return { kind: 'stale' }
    let decided: GlobalDefaultKept | undefined
    try {
      const claimed = await this.withPairClaim(seen, () => this.withClaim(id, async () => {
        decided = this.lock.isExclusive?.() === true ? await this.keepGlobalDefaultLocked(id, seen.memoryIds[0]!, request, readG, now) : { kind: 'lock-unavailable' }
        return decided
      }))
      if (!claimed.isClaimed || !claimed.value.isClaimed) return { kind: 'claimed' }
      decided = claimed.value.value
    } catch (err) {
      // 结果在释放认领之前已定：释放出错不改结果
      if (decided === undefined) throw err
      log(`保留之后收尾出错（结果已定，不受影响）：${err instanceof Error ? err.message : String(err)}`)
      return decided
    }
    if (decided.kind === 'kept') {
      try {
        await this.sweep(now)
      } catch (err) {
        log(`保留之后清扫账本出错：${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return decided
  }

  private async keepGlobalDefaultLocked(id: string, memoryId: string, request: GlobalDefaultKeepRequest, readG: (memoryId: string) => Promise<MemoryRecord | undefined>, now: number): Promise<GlobalDefaultKept> {
    const entry = await this.table.get(id)
    if (entry === undefined || entry.settled !== undefined || kindOf(entry) !== 'global-default' || entry.memoryIds[0] !== memoryId) return { kind: 'stale' }
    if (entry.fingerprint !== request.cardFingerprint) return { kind: 'stale' }
    const g = await readG(memoryId)
    if (g === undefined || g.status !== 'active' || g.updatedAt !== request.base.updatedAt || editFingerprint(g) !== request.base.digest) return { kind: 'stale' }
    const fingerprint = scanContentFingerprint(g)
    if (entry.memberScanFingerprints?.[copyKey({ scopeKey: GLOBAL_SCOPE_KEY, memoryId })] !== fingerprint) return { kind: 'stale' }
    const keepId = genId('keep')
    await this.table.put(id, { ...entry, settled: { verdict: 'dismiss', at: now, kept: { workspaces: (entry.defaultProjects ?? []).map(p => p.workspace), fingerprint, keepId } } })
    return { kind: 'kept', keepId }
  }

  /**
   * 撤销裁决：去掉 settled，条目回到待处理（沿用原 id 与 firstSeenAt）。plan-applied 的条目指纹还原成结清前的：
   * 两条恢复原样后和处理建议的依据对得上，建议继续显示。条目不存在或未裁决返回 false。
   */
  async unsettle(id: string): Promise<boolean> {
    const entry = await this.table.get(id)
    if (!entry?.settled) return false
    // 按变更集应用的：回执撤完才走到这里，空的回执清单一起去掉，条目回到没处理过的样子
    const { settled } = entry
    const { fingerprint, memberScanFingerprints, ...open } = reopenedOf(entry)
    const isPlanApplied = settled.verdict === 'plan-applied'
    const restored = isPlanApplied ? settled.priorFingerprint : fingerprint
    // 各成员的内容指纹同理：还原成结清前的，结清前没有的就不留（条目回到未决后，下次再报时照常刷新）
    const members = isPlanApplied ? settled.priorMemberScanFingerprints : memberScanFingerprints
    await this.table.put(id, { ...open, ...(restored !== undefined ? { fingerprint: restored } : {}), ...(members !== undefined ? { memberScanFingerprints: members } : {}) })
    // 改写或采纳方案后重报的发现已不适用于撤销后的记忆，同一对只留回到待处理的这条。
    if (isRewriteSettled(entry) || entry.dreamsHold !== undefined) {
      const others = (await this.table.list()).filter(([key, e]) => key !== id && e.settled === undefined
        && (entry.dreamsHold === undefined ? samePair(e, entry) : sameOpenPair(e, entry))).map(([key]) => key)
      await this.dropDuplicates(others, id, entry)
    }
    return true
  }

  /**
   * 把一次生成的结果（处理建议，或没生成成的原因）写到条目上。生成在认领之外做（模型调用可能超过认领的 60 秒），
   * 这里只认领条目、重读、核对、写：条目仍未决；双方此刻都在用，依据版本和生成时一致；条目上还没有当前依据的建议
   * （有就不覆盖，丢掉这一份，失败也不记，免得盖住别处刚写的建议）。写建议时清掉之前记的失败。
   * 删除一条记忆的路径先删记忆、再清条目，且不认领条目：核对之后、写入之前被清掉的条目会被这次写入写回来，
   * 所以写完（仍在认领内）再读一遍成员：按副本读到在用的就过，读不到在用的再经 memberEvidence 取这一份的严格证据（workspace 是条目记下的作用域，
   * 没记时为 undefined）。所有成员的证据都拿到之后才定：任一条确认不在、或找到了但不在用，撤回这次写入的条目、回 gone；
   * 只有读不全的，条目和这次写入都留着、回 written，经 opts.warn 记一笔（读不全不是不在的证据）。
   * isAttempt：体检自己发起的这次生成写成了，给条目此刻的冲突指纹记一次尝试（指纹变了从头算）；用户点「补上建议」不记。
   * 垂直冲突（这一份的依据带基线）：条目上已有的建议还要是按同一份基线生成的才算当前（指令文件改过的旧建议让位）。
   * 返回：written 已写；has-current 已有当前建议、这份丢弃；stale 依据对不上；gone 条目不在、已结清或写完发现一方已不在用；claimed 正被别处认领、这份丢弃。
   */
  async writeSuggestion(
    id: string, outcome: { suggestion: StoredSuggestion } | { failure: SuggestionFailure }, read: ReadMemory,
    memberEvidence: (id: string, workspace: string | undefined) => Promise<CopyEvidence>,
    opts: { isAttempt?: boolean; members?: readonly string[]; readMember?: (id: string, workspace: string) => Promise<MemoryRecord | undefined>; warn?: (message: string) => void } = {},
  ): Promise<'written' | 'has-current' | 'stale' | 'gone' | 'claimed'> {
    const basis = 'suggestion' in outcome ? outcome.suggestion.basis : outcome.failure.basis
    const isSameBaseline = (b: SuggestionBasis) => basis.baseline === undefined || b.baseline?.fingerprint === basis.baseline.fingerprint
    const claimed = await this.withClaim(id, async () => {
      const entry = await this.table.get(id)
      if (entry === undefined || entry.settled !== undefined || !isConflictKind(kindOf(entry))) return 'gone' as const
      const sameMembers = (current: PendingDecision) => opts.members === undefined || (current.workspaces?.length === opts.members.length && current.workspaces.every((w, i) => w === opts.members![i]) && isDeepStrictEqual(current.memoryIds, entry.memoryIds))
      if (!sameMembers(entry)) return 'stale' as const
      const readMembers = () => Promise.all(entry.memoryIds.map((memoryId, i) => opts.readMember === undefined ? read(memoryId) : opts.readMember(memoryId, entry.workspaces![i]!)))
      const records = await readMembers()
      if (opts.members !== undefined) {
        const latest = await this.table.get(id)
        if (latest === undefined || !sameMembers(latest)) return 'stale' as const
      }
      const live = records.map(r => (r?.status === 'active' ? r : undefined))
      if (entry.suggestion !== undefined && isBasisCurrent(entry, entry.suggestion.basis, live) && isSameBaseline(entry.suggestion.basis)) return 'has-current' as const
      if (!isBasisCurrent(entry, basis, live)) return 'stale' as const
      const counted = entry.suggestionAttempts?.fingerprint === entry.fingerprint ? entry.suggestionAttempts?.count ?? 0 : 0
      const attempts = opts.isAttempt === true
        ? { suggestionAttempts: { ...(entry.fingerprint !== undefined ? { fingerprint: entry.fingerprint } : {}), count: counted + 1 } }
        : {}
      if ('suggestion' in outcome) {
        const { suggestionFailure: _failure, ...rest } = entry
        await this.table.put(id, { ...rest, ...attempts, suggestion: outcome.suggestion })
      } else {
        // 垂直冲突换了基线后没生成成：按旧基线的那份建议不再留着（视图只核对记忆那一半，留着会照旧显示）
        const { suggestion: _stale, ...rest } = entry
        await this.table.put(id, { ...(basis.baseline !== undefined ? rest : entry), ...attempts, suggestionFailure: outcome.failure })
      }
      const after = await readMembers()
      const latest = opts.members === undefined ? entry : await this.table.get(id)
      if (latest === undefined || !sameMembers(latest)) {
        // 成员身份变了只撤回本次结果，保留外部更新的条目与其他字段。
        if (latest !== undefined && ('suggestion' in outcome ? latest.suggestion?.id === outcome.suggestion.id : isDeepStrictEqual(latest.suggestionFailure, outcome.failure))) {
          const { suggestion: _suggestion, suggestionFailure: _failure, suggestionAttempts: _attempts, ...rest } = latest
          await this.table.put(id, { ...rest, ...(entry.suggestionAttempts === undefined ? {} : { suggestionAttempts: entry.suggestionAttempts }) })
        }
        return 'stale' as const
      }
      const state = await membersAfterWrite(entry, after, memberEvidence)
      if (state === 'gone') {
        await this.table.delete(id)
        return 'gone' as const
      }
      if (state === 'unknown') opts.warn?.(`条目 ${id} 写完建议后有成员读不全，条目和这次写入都留着`)
      return 'written' as const
    })
    return claimed.isClaimed ? claimed.value : 'claimed'
  }

  /** 全部超限条目（含已忽略的）：已忽略只是不再提醒，超限的事实仍在，健康把它列为问题。 */
  async listOverflow(): Promise<PendingDecision[]> {
    return (await this.table.list()).map(([, e]) => e).filter(e => kindOf(e) === 'overflow')
  }

  /**
   * 快照冻结时同步一个项目的超限提醒（scope：workspace 路径，无项目为 'global'）。每个项目同时只留一条，指纹 = 当前档位：
   * 同档沿用原条目、只更新说明里的用量（已忽略的保持忽略，不重报）；进入更高档换一条新的未决条目；回落到没超限删掉，下次超限重新提醒；
   * 从高档降到低档时高档条目删掉、换成低档条目，高档已忽略的低档也算忽略（回落不打扰），再升回高档重新提醒。
   * 换模式（relax ↔ strict）旧条目作废。返回账本是否有变化。
   */
  async syncOverflow(scope: string, level: OverflowLevel | undefined, now: number, summary: string): Promise<boolean> {
    const mine = (await this.table.list()).filter(([, e]) => kindOf(e) === 'overflow' && overflowScopeOf(e) === scope)
    const fingerprint = level === undefined ? undefined : overflowFingerprint(level)
    const current = mine.find(([, e]) => e.fingerprint === fingerprint)
    const stale = mine.filter(entry => entry !== current)
    for (const [key] of stale) await this.table.delete(key)
    if (level === undefined) return stale.length > 0
    if (current !== undefined) {
      if (current[1].summary === summary) return stale.length > 0
      // 认领后重读、只改说明：读账本之后用户可能刚忽略了它（dismiss-overflow 认领着写 settled），不拿旧值盖回未决。
      // 正被认领的这次不改，下次冻结再同步
      const [key] = current
      const claimed = await this.withClaim(key, async () => {
        const latest = await this.table.get(key)
        if (latest === undefined || latest.summary === summary) return false
        await this.table.put(key, { ...latest, summary })
        return true
      })
      return (claimed.isClaimed && claimed.value) || stale.length > 0
    }
    const dismissedAbove = stale.some(([, e]) => e.settled !== undefined && overflowLevelOf(e).mode === level.mode && overflowLevelOf(e).tier > level.tier)
    const entry: PendingDecision = {
      id: genId('pd'), kind: 'overflow', memoryIds: [], summary, firstSeenAt: now, workspaces: [scope], fingerprint: fingerprint!,
      ...(dismissedAbove ? { settled: { verdict: 'dismiss' as const, at: now } } : {}),
    }
    await this.table.put(entry.id, entry)
    return true
  }

  /**
   * 扫描时同步一个项目的提升候选（scope：workspace 路径）。candidates：该项目 active 且带 globalCandidate 的记忆；
   * liveIds：该项目全部 active 记忆。每条候选一条 promote-candidate 条目，指纹 = 记忆内容指纹（candidateFingerprint）：
   * 「留在本项目」过的指纹不变不再提示，内容改了旧结论作废、重新提示；已提升（promoted）的又成了本项目候选
   * （被快照恢复回来）回到待处理。未决条目的记忆不再是候选（已提升、标记被清、记忆没了）就移除；
   * 「留在本项目」的条目在记忆不再 active 时移除；promoted 留给撤销，由 sweep 按保留窗口清。
   * 每条先认领、认领后重读（正被别人认领的跳过）；只在扫描数据与记忆此刻的状态一致时才动它
   * （期间被提升、撤销的这次不动，下次体检再说）。
   * 「留在本项目」的结论删了补不回来：在用的那份可能就在读不出的地方时（locate 带着 unread，或 isUnverified：核实不了这个项目的记忆目录在哪）留着。
   * 返回这样留下的条数。
   */
  async syncPromoteCandidates(
    scope: string,
    candidates: ReadonlyArray<{ id: string; summary: string; fingerprint: string }>,
    liveIds: ReadonlySet<string>,
    now: number,
    memories: { read: ReadMemory; locate: (id: string) => Promise<CheckedLocate<MemoryRecord>>; isUnverified?: boolean },
  ): Promise<number> {
    const { read } = memories
    let unreadCount = 0
    const candidateIds = new Set(candidates.map(c => c.id))
    for (const [key, seen] of await this.table.list()) {
      if (kindOf(seen) !== 'promote-candidate' || seen.workspaces?.[0] !== scope) continue
      await this.withClaim(key, async () => {
        const e = await this.table.get(key)
        if (e === undefined) return
        const id = e.memoryIds[0]!
        const isCandidate = candidateIds.has(id)
        const isCandidateFresh = await isCandidateNow(id, scope, read)
        if (e.settled?.verdict === 'promoted') {
          if (isCandidate && isCandidateFresh) await this.unsettle(key)
        } else if (e.settled === undefined) {
          if (!isCandidate && !isCandidateFresh) await this.table.delete(key)
        } else if (!liveIds.has(id)) {
          const found = await memories.locate(id)
          if (found.value?.status === 'active') return
          if (found.unread.length > 0 || memories.isUnverified === true) unreadCount++
          else await this.table.delete(key)
        }
      })
    }
    for (const c of candidates) {
      await this.upsert({ kind: 'promote-candidate', memoryIds: [c.id], summary: c.summary, workspaces: [scope], fingerprint: c.fingerprint }, now, read)
    }
    return unreadCount
  }

  /**
   * 记一条生来就已结清的条目，不经过未决：别处读账本（体检同步提升候选）时不会把它当待处理清掉。
   * 撤销记录走下面按种类的方法；就地处理时才记的提升、留下也直接用它（isBornSettled 见 schema）。超出保留窗口由 sweep 清掉。
   */
  async addSettled(
    input: { kind: PendingKind; memoryIds: string[]; summary: string; workspaces: string[]; fingerprint?: string; receipts?: BatchReceipt[]; origin?: PendingDecision['origin']; indexRun?: IndexRun; links?: LinkIds; changes?: ChangeReceipt[] },
    verdict: SettledVerdict, now: number,
    opts: { snapshotId?: string; isBornSettled?: true; misplacedIgnore?: MisplacedIgnore; id?: string; droppedLinks?: LinkIds } = {},
  ): Promise<PendingDecision> {
    // 调用方定好 id 的（写入前就定下、中断后补记的）：已经记过就不再记；读不出时报错，不拿新的一份盖掉已有的
    const existing = opts.id === undefined ? undefined : await this.readForWrite(opts.id)
    if (existing !== undefined) return existing
    const settled = {
      verdict, at: now, ...(opts.snapshotId !== undefined ? { snapshotId: opts.snapshotId } : {}), ...(opts.isBornSettled ? { isBornSettled: true as const } : {}),
      ...(opts.misplacedIgnore !== undefined ? { misplacedIgnore: opts.misplacedIgnore } : {}),
      ...(opts.droppedLinks !== undefined ? { droppedLinks: opts.droppedLinks } : {}),
    }
    const entry: PendingDecision = { id: opts.id ?? genId('pd'), ...input, firstSeenAt: now, settled }
    await this.table.put(entry.id, entry)
    await this.sweep(now)
    return entry
  }

  // 撤销记录：written 必须是这次操作提交的那条（处理器手里写下的、put / update 的返回值），指纹按它算，不写后重读：
  // 重读拿到的可能已是别处紧接着写的版本，撤销会把它当成自己写的盖掉。同一条记忆改几次就有几条，撤销各自核对指纹。

  /** 直接改、直接合并：written 是保留的那条，memoryIds 是保留的那条（合并时再跟上删掉的那条）。 */
  addEdit(written: MemoryRecord, input: { memoryIds: string[]; summary: string; workspaces: string[] }, verdict: 'edited' | 'merged', snapshotId: string, now: number) {
    return this.addSettled({ kind: 'edit', ...input, fingerprint: editFingerprint(written) }, verdict, now, { snapshotId })
  }

  /** 全局记忆移到项目：written 是移过去的那一份。 */
  /** droppedLinks：移过去时越界去掉的关联和前提，撤销时从改前快照放回去。 */
  addMove(written: MemoryRecord, input: { summary: string; workspace: string; droppedLinks?: LinkIds }, snapshotId: string, now: number) {
    return this.addSettled({ kind: 'move', memoryIds: [written.id], summary: input.summary, workspaces: [input.workspace], fingerprint: editFingerprint(written) }, 'moved', now, {
      snapshotId, ...(input.droppedLinks !== undefined ? { droppedLinks: input.droppedLinks } : {}),
    })
  }

  /** 模型改写、替代：written 是改写后的那条、标成已取代的那条。id 给了就用它当条目 id，这个 id 已有条目时不再记。 */
  addModelChange(written: MemoryRecord, input: { kind: 'rewrite' | 'supersede'; workspace: string; origin: NonNullable<PendingDecision['origin']> }, snapshotId: string, now: number, id?: string) {
    return this.addSettled({
      kind: input.kind, memoryIds: [written.id], summary: written.name, workspaces: [input.workspace], fingerprint: editFingerprint(written), origin: input.origin,
    }, input.kind === 'rewrite' ? 'rewritten' : 'superseded', now, { snapshotId, ...(id !== undefined ? { id } : {}) })
  }

  /**
   * 只挂关联、前提的一次保存：written 是挂上之后的那条，added 是这次新加的 id。id 给了就用它当条目 id，这个 id 已有条目时不再记。
   * 不记指纹：撤销只看它加的还在不在，期间别处的改动不挡它。
   */
  addLinkChange(written: MemoryRecord, input: { added: LinkIds; workspace: string; origin: NonNullable<PendingDecision['origin']> }, now: number, id?: string) {
    return this.addSettled({
      kind: 'link', memoryIds: [written.id], summary: written.name, workspaces: [input.workspace], origin: input.origin, links: input.added,
    }, 'linked', now, id !== undefined ? { id } : {})
  }

  /**
   * 一次整理索引开始应用操作之前记一条（id 由调用方定好，重复调用不多记）：每个操作动手前记回执（appendIndexReceipt）、提交后确认（confirmIndexReceipt），
   * 做完调 finishIndexRun。workspace 是整理的那个作用域的账本标签。
   */
  addIndexRun(id: string, input: { summary: string; workspace: string }, now: number) {
    return this.addSettled({ kind: 'index-organize', memoryIds: [], summary: input.summary, workspaces: [input.workspace], indexRun: { receipts: [] } }, 'index-organized', now, { id })
  }

  /** 一个索引操作动手之前先记下它的回执（还没确认）；条目已不在（整批已撤销）返回 false，读不出时报错。在写入段里调用。 */
  async appendIndexReceipt(id: string, receipt: Pick<IndexReceipt, 'op' | 'plan'>): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry?.indexRun === undefined) return false
    if (entry.indexRun.receipts.some(r => r.op === receipt.op)) return true
    await this.table.put(id, { ...entry, indexRun: { ...entry.indexRun, receipts: [...entry.indexRun.receipts, { op: receipt.op, plan: receipt.plan }] } })
    return true
  }

  /** 一个索引操作提交了：确认它的回执；条目或回执已不在返回 false，读不出时报错（确认的步骤留在操作日志里补做）。在写入段里调用。 */
  async confirmIndexReceipt(id: string, op: string): Promise<boolean> {
    const entry = await this.readForWrite(id)
    const receipt = entry?.indexRun?.receipts.find(r => r.op === op)
    if (entry?.indexRun === undefined || receipt === undefined) return false
    if (receipt.isConfirmed === true) return true
    await this.table.put(id, { ...entry, indexRun: { ...entry.indexRun, receipts: entry.indexRun.receipts.map(r => (r.op === op ? { ...r, isConfirmed: true as const } : r)) } })
    return true
  }

  /**
   * 追加一段回看补记报告（一个会话处理完记一次，推完水位再记一次推到哪）：会话结果按会话 id 认，已有的换成这次的、没有的接在后面；
   * 补记的条目按 id（结论身份）去重，已有的不再记。条目已不在、不是 brewing-dreams-run 返回 false。在写入段里调用。
   */
  async appendReviewReport(id: string, segment: Pick<SessionReviewReport, 'sessions' | 'items' | 'unavailable'>): Promise<boolean> {
    const entry = await this.table.get(id)
    if (entry === undefined || entry.kind !== 'brewing-dreams-run') return false
    const current = entry.sessionReview ?? { sessions: [], items: [] }
    const items = segment.items.filter(item => !current.items.some(x => x.id === item.id))
    const sessions = [...current.sessions.filter(row => !segment.sessions.some(s => s.sessionId === row.sessionId)), ...segment.sessions]
    await this.table.put(id, {
      ...entry,
      sessionReview: { ...current, ...(segment.unavailable !== undefined ? { unavailable: segment.unavailable } : {}), sessions, items: [...current.items, ...items] },
    })
    return true
  }

  /**
   * 交给用户的一份稿采纳了（采纳写入提交之后的一步，同一个操作日志行）：状态改成 adopted，记上回执 op 和那条记忆。
   * 条目或稿已不在、稿已不是 open 时什么都不做；条目读不出时报错。在写入段里调用。
   */
  async markReviewDraftAdopted(id: string, itemId: string, receiptOp: string, memoryId: string): Promise<void> {
    const entry = await this.readForWrite(id)
    const item = entry?.sessionReview?.items.find(x => x.id === itemId)
    if (entry?.sessionReview === undefined || item?.draftState !== 'open') return
    const items = entry.sessionReview.items.map(x => (x.id === itemId ? { ...x, draftState: 'adopted', receiptOp, memoryId } : x))
    await this.table.put(id, { ...entry, sessionReview: { ...entry.sessionReview, items } })
  }

  /** 忽略交给用户的一份稿：只改稿的状态。稿不在为 gone，已不是 open 为 stale。在写入段里调用。 */
  async dismissReviewDraft(id: string, itemId: string): Promise<'dismissed' | 'stale' | 'gone'> {
    const entry = await this.table.get(id)
    const item = entry?.sessionReview?.items.find(x => x.id === itemId)
    if (entry?.sessionReview === undefined || item?.draft === undefined) return 'gone'
    if (item.draftState !== 'open') return 'stale'
    const items = entry.sessionReview.items.map(x => (x.id === itemId ? { ...x, draftState: 'dismissed' } : x))
    await this.table.put(id, { ...entry, sessionReview: { ...entry.sessionReview, items } })
    return 'dismissed'
  }

  /**
   * 记忆梦境的一次运行整次撤销执行过（撤没撤干净都调）：标上撤销的时刻（batchUndoneAt，已标过的不改），回看补记报告也标上（undoneAt）。
   * 报告和稿留着，只是不能再采纳。条目已不在时什么都不做；读不出时报错。在写入段里调用。
   */
  async markBatchUndone(id: string, at: number): Promise<void> {
    const entry = await this.readForWrite(id)
    if (entry === undefined || entry.batchUndoneAt !== undefined) return
    await this.table.put(id, { ...entry, batchUndoneAt: at, ...(entry.sessionReview === undefined ? {} : { sessionReview: { ...entry.sessionReview, undoneAt: at } }) })
  }

  /** 写之前读一条条目：文件在却读不出时报错（不能当成条目不在，否则调用方以为没东西可记、照常往下做）。 */
  private async readForWrite(id: string): Promise<PendingDecision | undefined> {
    const checked = await this.table.getChecked(id)
    if (!checked.isReadable) throw new EntryUnreadable(id)
    return checked.value
  }

  /** 一条回执对应的操作撤掉了：拿掉这条回执。读不出时报错。在写入段里调用。 */
  async dropIndexReceipt(id: string, op: string): Promise<void> {
    const entry = await this.readForWrite(id)
    if (entry?.indexRun === undefined || !entry.indexRun.receipts.some(r => r.op === op)) return
    await this.table.put(id, { ...entry, indexRun: { ...entry.indexRun, receipts: entry.indexRun.receipts.filter(r => r.op !== op) } })
  }

  /** 一次整理收尾：清掉没确认的回执（没做成的操作留下的；isPending 说还在等补做的留着，补做时确认）；一个操作都没做成的整条移出账本。返回留下的条目，读不出时报错。在写入段里调用。 */
  async finishIndexRun(id: string, isPending: (op: string) => boolean = () => false): Promise<PendingDecision | undefined> {
    const entry = await this.readForWrite(id)
    if (entry?.indexRun === undefined) return undefined
    const receipts = entry.indexRun.receipts.filter(r => r.isConfirmed === true || isPending(r.op))
    if (receipts.length === 0) {
      await this.table.delete(id)
      return undefined
    }
    const done = { ...entry, indexRun: { receipts } }
    await this.table.put(id, done)
    return done
  }

  /**
   * 一次变更集开始应用之前记一条已结清的条目（id 由调用方定好，重复调用不多记）：每个操作提交后记回执（appendChange），
   * 做完调 finishChangeRun。给已有的未决条目（冲突按方案处理）记回执不用它，直接 appendChange。
   */
  addChangeRun(id: string, input: { kind: PendingKind; summary: string; workspaces: string[]; memoryIds: string[] }, verdict: SettledVerdict, now: number) {
    return this.addSettled({ ...input, changes: [] }, verdict, now, { id })
  }

  /**
   * 记忆梦境一次运行的批次条目（id 是运行 id，重复调用不多记）：记忆的改动回执同变更集（appendChange），索引操作的回执同整理索引
   * （appendIndexReceipt、confirmIndexReceipt），做完调 finishChangeRun。workspace 是这次整理的范围的账本标签。
   */
  addDreamsRun(id: string, input: { summary: string; workspace: string }, now: number) {
    return this.addSettled({ kind: 'brewing-dreams-run', memoryIds: [], summary: input.summary, workspaces: [input.workspace], changes: [], indexRun: { receipts: [] } }, 'batch-edited', now, { id })
  }

  /**
   * 一个操作提交了：把它的回执记到条目上（同一次写入只记一次）。条目已不在返回 false，读不出时报错。在写入段里调用。
   * 组的标记在同一次写入里改：
   *  - closeGroup：这是组里最后一步，ops 是前几步的写入。记上回执这一组就做成了，去掉标记。补记时组可能已经撤回过，两种情形不动标记：
   *    前几步的回执缺了（已经撤掉）；这条回执早就记过（没撤干净、标记是加回去的）。
   *  - openGroup：撤回没撤干净，标记不在就加回去，下次再撤。
   */
  async appendChange(id: string, receipt: ChangeReceipt, mark: { closeGroup?: { group: string; ops: readonly string[] }; openGroup?: string } = {}): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry === undefined) return false
    const changes = entry.changes ?? []
    const has = (op: string) => changes.some(r => r.op === op)
    const isRecorded = has(receipt.op)
    const marked = mark.openGroup !== undefined ? withGroup(entry, mark.openGroup)
      : mark.closeGroup !== undefined && !isRecorded && mark.closeGroup.ops.every(has) ? withoutGroup(entry, mark.closeGroup.group) : entry
    if (isRecorded && marked === entry) return true
    await this.table.put(id, { ...marked, changes: isRecorded ? changes : [...changes, receipt] })
    return true
  }

  /**
   * 记忆梦境补回一个历史版本：写版本文件之前先在批次条目上记下回执（同一个 op 只记一次）。条目已不在、不是 brewing-dreams-run 返回 false，
   * 读不出时报错。在写入段里调用。
   */
  async appendRecoveredVersion(id: string, receipt: RecoveredVersionReceipt): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry === undefined || entry.kind !== 'brewing-dreams-run') return false
    const list = entry.recoveredVersions ?? []
    if (list.some(r => r.op === receipt.op)) return true
    await this.table.put(id, { ...entry, recoveredVersions: [...list, receipt] })
    return true
  }

  /** 补回的那一版撤掉了（或确认已不在）：拿掉这条回执。条目或回执已不在时什么都不做。在写入段里调用。 */
  async dropRecoveredVersion(id: string, op: string): Promise<void> {
    const entry = await this.table.get(id)
    if (entry?.recoveredVersions === undefined || !entry.recoveredVersions.some(r => r.op === op)) return
    await this.table.put(id, { ...entry, recoveredVersions: entry.recoveredVersions.filter(r => r.op !== op) })
  }

  /** 补回回执里的版本标识要换（原来的标识被别的版本占了，见 dreams-drill 的 finishRecovered）：按 op 换成给的这条。条目或回执不在时什么都不做，读不出时报错。在写入段里调用。 */
  async updateRecoveredVersion(id: string, receipt: RecoveredVersionReceipt): Promise<void> {
    const entry = await this.readForWrite(id)
    if (entry?.recoveredVersions === undefined || !entry.recoveredVersions.some(r => r.op === receipt.op)) return
    await this.table.put(id, { ...entry, recoveredVersions: entry.recoveredVersions.map(r => (r.op === receipt.op ? receipt : r)) })
  }

  /**
   * 累计整串的调查用量，已收尾的运行也算。旧记录没有串号时算不了，账本读不全时报错。
   * 调用方传入 investigationChainUsage，避免账本经调查和指令模块循环引用自身。
   */
  async investigationUsage(
    chainId: string | undefined, sum: (runs: readonly DreamsInvestigation[], chainId: string) => number | undefined,
  ): Promise<number | undefined> {
    if (chainId === undefined) return undefined
    const { entries, isComplete } = await this.listSettledChecked()
    if (!isComplete) throw new Error('账本读不全，无法累计调查用量')
    const runs = entries.flatMap(e => e.kind === 'brewing-dreams-run' && e.investigation ? [e.investigation] : [])
    return sum(runs, chainId)
  }

  /** 在写入段内用本次运行的完整调查记录替换旧值，第二场也要带上第一场。条目已不在或不是梦境批次返回 false。 */
  async recordInvestigation(id: string, investigation: DreamsInvestigation): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry?.kind !== 'brewing-dreams-run') return false
    await this.table.put(id, { ...entry, investigation })
    return true
  }

  /** 在写入段内按提出顺序追加一条建议，保留其他步骤留下的建议。条目已不在或不是梦境批次返回 false。 */
  async appendDreamsSuggestion(id: string, suggestion: DreamsSuggestion): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry?.kind !== 'brewing-dreams-run') return false
    await this.table.put(id, { ...entry, dreamsSuggestions: [...entry.dreamsSuggestions ?? [], suggestion] })
    return true
  }

  /** 在写入段内追加重要改动的回执 id、组号或稿 id。条目已不在或不是梦境批次返回 false。 */
  async appendDreamsImportantIds(id: string, ids: readonly string[]): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry?.kind !== 'brewing-dreams-run') return false
    await this.table.put(id, { ...entry, dreamsImportantIds: [...entry.dreamsImportantIds ?? [], ...ids] })
    return true
  }

  /** 逐项记录和收尾共用。用户可能已经处理了先前出过的稿，后写的运行快照要保留账本里的决定。条目已不在、不是 brewing-dreams-run 返回 false；读不出时报错。在写入段里调用。 */
  async recordDrillReport(id: string, report: DrillDownReport): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry === undefined || entry.kind !== 'brewing-dreams-run') return false
    const existing = new Map(entry.drillDown?.proposals.map(p => [p.id, p]))
    const proposals = report.proposals.map(p => {
      const saved = p.id && existing.get(p.id)
      return saved ? { ...p, state: saved.state, receiptOp: saved.receiptOp } : p
    })
    await this.table.put(id, { ...entry, drillDown: { ...report, proposals } })
    return true
  }

  /**
   * 交给用户的一份下钻稿采纳了（采纳写成之后，细化稿是同一个操作日志行里的一步）：状态改成 adopted，记上回执 op。
   * 条目或稿已不在、稿已不是 open 时什么都不做；条目读不出时报错。在写入段里调用。
   */
  async markDrillProposalAdopted(id: string, proposalId: string, receiptOp: string): Promise<void> {
    const entry = await this.readForWrite(id)
    const drill = entry?.drillDown
    if (drill === undefined || drill.proposals.find(p => p.id === proposalId)?.state !== 'open') return
    const proposals = drill.proposals.map(p => (p.id === proposalId ? { ...p, state: 'adopted', receiptOp } : p))
    await this.table.put(id, { ...entry!, drillDown: { ...drill, proposals } })
  }

  /** 不用交给用户的一份下钻稿：只改稿的状态。稿不在为 gone，已不是 open 为 stale。在写入段里调用。 */
  async dismissDrillProposal(id: string, proposalId: string): Promise<'dismissed' | 'stale' | 'gone'> {
    const entry = await this.table.get(id)
    const drill = entry?.drillDown
    const proposal = drill?.proposals.find(p => p.id === proposalId)
    if (proposal === undefined) return 'gone'
    if (proposal.state !== 'open') return 'stale'
    const proposals = drill!.proposals.map(p => (p.id === proposalId ? { ...p, state: 'dismissed' } : p))
    await this.table.put(id, { ...entry!, drillDown: { ...drill!, proposals } })
    return 'dismissed'
  }

  /**
   * 一条回执对应的操作撤掉了：拿掉这条回执。读不出时报错。在写入段里调用。
   * 未决条目撤掉最后一条时整个字段去掉，回到没处理过的样子：留着空的，之后改选的裁决会被当成按回执撤销的（见 undo-rules.ts 的 undoRuleOf）。
   * 已结清的留着空的：改动撤完了、只差账本收尾的，靠它认出来。
   */
  async dropChange(id: string, op: string): Promise<void> {
    const entry = await this.readForWrite(id)
    if (entry?.changes === undefined || !entry.changes.some(r => r.op === op)) return
    const { changes, ...rest } = entry
    const left = changes.filter(r => r.op !== op)
    await this.table.put(id, left.length === 0 && entry.settled === undefined ? rest : { ...entry, changes: left })
  }

  /** 一个组开始做之前记上（重复记不多一条）。条目已不在返回 false，读不出时报错。在写入段里调用。 */
  async openGroup(id: string, group: string): Promise<boolean> {
    const entry = await this.readForWrite(id)
    if (entry === undefined) return false
    const marked = withGroup(entry, group)
    if (marked !== entry) await this.table.put(id, marked)
    return true
  }

  /** 一个组做成了、或撤干净了：拿掉标记（已经拿掉的什么都不做）。读不出时报错。在写入段里调用。 */
  async closeGroup(id: string, group: string): Promise<void> {
    const entry = await this.readForWrite(id)
    if (entry === undefined) return
    const marked = withoutGroup(entry, group)
    if (marked !== entry) await this.table.put(id, marked)
  }

  /** 带着没做完的组的条目（未决、已结清的都算）。 */
  async withOpenGroups(): Promise<PendingDecision[]> {
    return (await this.withOpenGroupsChecked()).entries
  }

  /** 同 withOpenGroups，带账本读没读全：有条目读不出时，不在里面的不能当成没有没做完的组。 */
  async withOpenGroupsChecked(): Promise<{ entries: PendingDecision[]; isComplete: boolean }> {
    const { entries, isComplete } = await this.listAllChecked()
    return { entries: entries.filter(e => (e.openGroups?.length ?? 0) > 0), isComplete }
  }

  /**
   * 一条变更集条目上的组都撤干净之后：没有回执和报告的整条移出账本（只对 addChangeRun、addDreamsRun 记的条目）。在写入段里调用。
   * hasPendingChanges 为真：还有记忆的回执等着补记（文件已提交），条目留着。
   */
  async removeEmptyRun(id: string, hasPendingChanges: () => boolean = () => false): Promise<void> {
    const entry = await this.table.get(id)
    if (entry?.settled === undefined || entry.changes === undefined || entry.changes.length > 0 || (entry.openGroups?.length ?? 0) > 0) return
    if (hasRunReport(entry) || hasPendingChanges()) return
    await this.table.delete(id)
  }

  /**
   * 一次变更集收尾：一个操作都没做成（或都撤掉了）的整条移出账本；做成了的补上给视图和旧版本读的整条指纹回执（receipts）、
   * 涉及的记忆和改前快照（取第一条回执的）。返回留下的条目。只用在 addChangeRun、addDreamsRun 记的条目上。
   * 带索引操作回执的（记忆梦境）：同整理索引的收尾，清掉没确认的（isPending 说还在等补做的留着）；还有索引回执或报告的不移出账本。
   * hasPendingChanges 为真：有记忆文件已提交、回执还等着补记，这时收尾会把它的撤销入口丢掉。条目原样留着，抛 RunReceiptsPending，
   * 调用方这次不算收尾完成、下次再收。不传按没有算。
   * dreamsEnd：记忆梦境这次运行的结局，和回执在同一次写入里记上，已有的直接覆盖；原样返回、移出账本、抛错时都不写。
   * 条目读不出时报错，不当成已经不在。
   * 在写入段里调用：补做确认索引回执和这里的读改写不能交错。
   */
  async finishChangeRun(
    id: string, input: { writes: readonly PlanWrite[]; summary?: string; workspaces?: string[]; dreamsEnd?: DreamsEnd },
    isPending: (op: string) => boolean = () => false, hasPendingChanges: () => boolean = () => false,
  ): Promise<PendingDecision | undefined> {
    const stored = await this.readForWrite(id)
    if (stored?.changes === undefined || stored.settled === undefined) return undefined
    // 补记由操作日志在每次进写入段时重做；同一个进程里连着失败到重试上限后就不再试，要等重启（或换一个存储实例）才补得上，
    // 在那之前每次收尾都停在这里，这个范围的梦境按出错收、不会往下跑
    if (hasPendingChanges()) throw new RunReceiptsPending(id)
    const { changes } = stored
    const entry = stored.indexRun === undefined ? stored : { ...stored, indexRun: { receipts: stored.indexRun.receipts.filter(r => r.isConfirmed === true || isPending(r.op)) } }
    if (changes.length === 0 && hasRunReport(entry)) {
      const done: PendingDecision = {
        ...entry, receipts: [], ...(input.summary !== undefined ? { summary: input.summary } : {}), ...(input.dreamsEnd !== undefined ? { dreamsEnd: input.dreamsEnd } : {}),
      }
      await this.table.put(id, done)
      return done
    }
    if (changes.length === 0) {
      // 还有没做完的组：提交了、回执还没补上的那一步要靠这条条目，留着
      if ((entry.openGroups?.length ?? 0) > 0) return entry
      await this.table.delete(id)
      return undefined
    }
    const snapshotId = changes.find(r => r.snapshotId !== undefined)?.snapshotId
    const done: PendingDecision = {
      ...entry, memoryIds: [...new Set(changes.map(r => r.memoryId))], receipts: receiptsOf(input.writes),
      ...(input.summary !== undefined ? { summary: input.summary } : {}), ...(input.workspaces !== undefined ? { workspaces: input.workspaces } : {}),
      ...(input.dreamsEnd !== undefined ? { dreamsEnd: input.dreamsEnd } : {}),
      settled: { ...stored.settled, ...(snapshotId !== undefined ? { snapshotId } : {}) },
    }
    await this.table.put(id, done)
    return done
  }

  /** 模型改写、替代已撤销：条目留到保留窗口结束（对话卡与右侧栏据此显示「已撤销」），不能再撤一次。条目不存在或未结清返回 false。 */
  async markUndone(id: string): Promise<boolean> {
    const entry = await this.table.get(id)
    if (!entry?.settled) return false
    await this.table.put(id, { ...entry, settled: { ...entry.settled, isUndone: true } })
    return true
  }

  async remove(id: string): Promise<boolean> {
    return this.table.delete(id)
  }

  /**
   * 记忆梦境核实过一条配对发现之后改写它（改成 important-pending、记下交给用户的原因、锁定通知改回原种类）。模型调用在这之外做，
   * 这里照 writeSuggestion 的写法：认领条目、在写锁内重读、核对、写。重读的条目不在、已结清、或种类不是 TIER_FINDING_KINDS
   * 也不是 important-pending → gone，什么都不写。read 按条目的成员逐个读（调用方按作用域精确读那一份）；
   * revise 拿到重读的条目和成员（读不到的为 undefined），返回要写回的那一版，返回 undefined 表示依据已变、放弃 → stale，什么都不写。
   * revise 不能改 id。写完仍在认领内复读成员，读不到在用的再按条目记下的作用域取 memberEvidence：
   * absent 或 found 且不在用才删条目、回 gone；只有读不全（含取证抛错）时保留改写、回 written，经 warn 记一笔。
   * 删记忆的路径不认领条目，写后取证防止把已清掉的条目写回来。正被别处认领 → claimed，什么都不写。
   */
  async reviseFinding(
    id: string, revise: (entry: PendingDecision, members: ReadonlyArray<MemoryRecord | undefined>) => PendingDecision | undefined, read: ReadMemory,
    memberEvidence: (id: string, workspace: string | undefined) => Promise<CopyEvidence>, warn: (message: string) => void,
  ): Promise<'written' | 'stale' | 'gone' | 'claimed'> {
    const claimed = await this.withClaim(id, async () => {
      const entry = await this.get(id)
      if (entry === undefined || (entry.kind !== 'important-pending' && !(TIER_FINDING_KINDS as readonly PendingKind[]).includes(kindOf(entry)))) return 'gone' as const
      const members = await Promise.all(entry.memoryIds.map(read))
      const updated = revise(entry, members)
      if (updated === undefined) return 'stale' as const
      await this.table.put(id, { ...updated, id })
      const after = await Promise.all(entry.memoryIds.map(read))
      const state = await membersAfterWrite(entry, after, async (memoryId, workspace) => {
        try { return await memberEvidence(memoryId, workspace) } catch { return { kind: 'unknown' } }
      })
      if (state === 'gone') {
        await this.table.delete(id)
        return 'gone' as const
      }
      if (state === 'unknown') warn(`条目 ${id} 改写后有成员读不全，条目和这次写入都留着`)
      return 'written' as const
    })
    return claimed.isClaimed ? claimed.value : 'claimed'
  }

  /**
   * 记忆梦境直接处理掉一对之后清账（变更集那个操作提交后的步骤，正常写完和崩溃后补做走同一个处理器，见 op-steps.ts RESOLVED_FINDING_STEP）：
   * 条目 id 仍未结清就删掉（已结清的不动：用户的裁决和回执要留着撤销）；给了 older（状态变化：旧的一方并成了历史版本，作用域加 id）时，
   * 另把成员里有这一份副本的其他未决条目一并删掉（按 entryCopies 认成员，缺作用域的条目不动），同 confirm 并成版本后的清账，
   * 但只删未决的（批次条目、已结清条目上有撤销要用的回执）。
   * 不认领条目：调用方可能正占着它（hold），补做时也没人占着；按条件删（deleteIf），不会删掉刚被结清的。重做一遍结果一样。
   */
  async dropResolvedFinding(id: string, older?: CopyRef): Promise<void> {
    await this.table.deleteIf(id, entry => entry.settled === undefined)
    if (older === undefined) return
    const refersToOlder = (entry: PendingDecision) => entry.settled === undefined && hasCopy(entry, older)
    for (const [key, entry] of await this.table.list()) {
      if (key !== id && refersToOlder(entry)) await this.table.deleteIf(key, refersToOlder)
    }
  }

  /**
   * 在记忆梦境的批次条目上追加一条直接处理掉的矛盾（见 schema.ts dreamsResultSchema）：重要的（isImportant）排在不重要的前面，
   * 同一类里按追加的先后。条目不在、未结清或不是 brewing-dreams-run 返回 false，什么都不写。
   */
  async appendDreamsResult(id: string, result: DreamsResult): Promise<boolean> {
    const entry = await this.table.get(id)
    if (entry?.settled === undefined || entry.kind !== 'brewing-dreams-run') return false
    const results = [...entry.dreamsResults ?? []]
    const before = result.isImportant ? results.findIndex(r => !r.isImportant) : -1
    results.splice(before < 0 ? results.length : before, 0, result)
    await this.table.put(id, { ...entry, dreamsResults: results })
    return true
  }

  /** 条目此刻的修订号（表的 revision）；表没有这个能力、条目不在时为 undefined。 */
  revision(id: string): Promise<string | undefined> {
    return this.table.revision?.(id) ?? Promise.resolve(undefined)
  }

  /**
   * 对规则条的未决条目里 isMine 认的那些，作清账候选：每条按「读修订号、读条目、再读修订号」取，两次都读得到且相等、条目仍未决才成立。
   * 表没有修订号能力时一条都不给（拿不到「期间没被改过」的证据就不清）。
   */
  async ruleEntrySnapshots(isMine: (entry: RuleEntrySnapshot['entry']) => boolean): Promise<RuleEntrySnapshot[]> {
    const out: RuleEntrySnapshot[] = []
    for (const [id, seen] of await this.table.list()) {
      if (seen.settled !== undefined || (seen.kind !== 'rule-conflict' && seen.kind !== 'rule-exception')) continue
      const before = await this.revision(id)
      const entry = await this.table.get(id)
      const after = await this.revision(id)
      if (before === undefined || before !== after || entry === undefined || entry.settled !== undefined) continue
      const ruleEntry = entry as RuleEntrySnapshot['entry']
      if (isMine(ruleEntry)) out.push({ entry: ruleEntry, revision: before })
    }
    return out
  }

  /**
   * 清掉一条对规则条的条目：先认领这一对（和挂账互斥）、再认领条目，进写锁后核对修订号和整条内容都和快照一样，再由 confirm 现读核实删除证据，
   * 最后调 checkpoint（叫停就抛错：这一条和后面的都不删，已删的不回滚）才删。认领撞上、条目变过（含内容相同的重新落盘）、证据不成立都留着。删了返回 true。
   */
  async dropRuleEntry(snap: RuleEntrySnapshot, confirm: (entry: RuleEntrySnapshot['entry']) => Promise<boolean>, checkpoint: () => void): Promise<boolean> {
    const { entry } = snap
    const claimed = await this.withPairClaim(entry, () => this.withClaim(entry.id, async () => {
      if (await this.revision(entry.id) !== snap.revision || !isDeepStrictEqual(await this.table.get(entry.id), entry)) return false
      if (!(await confirm(entry))) return false
      checkpoint()
      return this.table.delete(entry.id)
    }))
    return claimed.isClaimed && claimed.value.isClaimed && claimed.value.value
  }

  /**
   * 前提修好之后收掉已挂的依据已变（覆盖完整的一轮体检提交之后，按范围调）。候选：未结清、种类 premise-changed、没有 via
   * （via 有任何取值的都不是按前提判的那一种，不碰），决定那一份记在 label 这个范围（workspaces[0]），且 isTouched 不认它
   * （这一轮规则层报过这一对、或挂账碰过这条）。列候选时的整条留作快照。
   * 逐条先认领这一对（和挂账互斥）、再认领条目，进写锁后重读：和快照整条相等，且 confirm 在锁内现读成员确认已修好（返回依据），才删，
   * 删完把依据交给 onDropped。confirm 可以抛错叫停（还没删的这一条和后面的都不删，已删的不回滚）。认领撞上、条目变了、没确认的都跳过。
   */
  async dropFixedPremiseChanges<T>(
    label: string, isTouched: (entry: PendingDecision) => boolean,
    confirm: (entry: PendingDecision) => Promise<T | undefined>, onDropped: (entry: PendingDecision, basis: T) => void,
  ): Promise<void> {
    for (const entry of await this.list()) {
      if (entry.kind !== 'premise-changed' || entry.via !== undefined || entry.workspaces?.[0] !== label || isTouched(entry)) continue
      await this.withPairClaim(entry, () => this.withClaim(entry.id, async () => {
        if (!isDeepStrictEqual(await this.table.get(entry.id), entry)) return
        const basis = await confirm(entry)
        if (basis === undefined) return
        await this.table.delete(entry.id)
        onDropped(entry, basis)
      }))
    }
  }

  /**
   * 彻底删除前清依赖条目：撤销要靠的那份快照副本马上就没了（snapshotIds 是含被抹那条的快照），指向它们、涉及这条记忆的条目清掉，
   * 之后恢复不再说冲突会回到待处理。同一份快照里别的记忆的副本还在，只涉及它们的撤销条目留着。
   * 记忆梦境的运行条目不动：运行记录、回看补记的稿都挂在它上面，撤不了的组由撤销和报告按现状推出（见 undo.ts memberDeletedOps）。
   * isComplete 为假：有条目读不出，没清，里面可能就有该清的。
   */
  async dropDependingOn(snapshotIds: ReadonlySet<string>, memoryId: string): Promise<{ isComplete: boolean }> {
    const { entries, isComplete } = await this.table.listChecked()
    for (const [key, e] of entries) {
      if (e.kind === 'brewing-dreams-run') continue
      const snapshotId = snapshotIdFor(e, memoryId)
      if (snapshotId !== undefined && snapshotIds.has(snapshotId) && e.memoryIds.includes(memoryId)) await this.table.delete(key)
    }
    return { isComplete }
  }

  /**
   * 删掉记忆之后清账：deleted 是实际删掉的副本（作用域加 id）。成员认得出副本的条目（entryCopies 为 copies），有成员副本在 deleted 里就整条移除；
   * 其余条目（缺作用域、damaged）只按 legacyIdsAmong 答的 id 清：问的是这些条目里出现的被删 id（没有这样的条目就不问），
   * 调用方按「这个 id 的副本都在被删的那个作用域里」答（见 workspace-gate.ts legacyIdsOf）。不给就不按 id 清。
   * 含已裁决条目，keep 里的除外。记忆梦境的运行条目不动（理由同 dropDependingOn）。isSoftDelete：这次删的进了最近删除，
   * 只清未决条目（最近删除里的记忆不该还挂着卡），留作撤销的已结清条目留着，恢复之后还能撤；彻底删除不给，整条清。
   * cleared 是移除的未决条目数；isComplete 为假：有条目读不出，没清，里面可能就有该清的。
   */
  async removeByCopies(
    deleted: readonly CopyRef[],
    opts: { legacyIdsAmong?: (ids: string[]) => Promise<readonly string[]>; keep?: string | readonly string[]; isSoftDelete?: boolean } = {},
  ): Promise<{ cleared: number; isComplete: boolean }> {
    // 没删掉什么就没有要清的：不读账本，读不出的条目和这一次无关
    if (deleted.length === 0) return { cleared: 0, isComplete: true }
    const kept = opts.keep === undefined ? [] : typeof opts.keep === 'string' ? [opts.keep] : opts.keep
    const listed = await this.table.listChecked()
    const entries = listed.entries
      .filter(([key, e]) => !kept.includes(key) && e.kind !== 'brewing-dreams-run' && !(opts.isSoftDelete === true && isUndoable(e)))
    const isLegacy = (e: PendingDecision) => entryCopies(e).kind !== 'copies'
    const asked = [...new Set(deleted.map(d => d.memoryId))].filter(id => entries.some(([, e]) => isLegacy(e) && e.memoryIds.includes(id)))
    const legacyIds = asked.length === 0 || opts.legacyIdsAmong === undefined ? [] : await opts.legacyIdsAmong(asked)
    const isHit = (e: PendingDecision) => (isLegacy(e)
      ? e.memoryIds.some(id => legacyIds.includes(id))
      : deleted.some(copy => hasCopy(e, copy)))
    const hit = entries.filter(([, e]) => isHit(e))
    for (const [key] of hit) await this.table.delete(key)
    return { cleared: hit.filter(([, e]) => !e.settled).length, isComplete: listed.isComplete }
  }

  /** 悬空引用清理：任一被删记忆出现在条目里，整条移除（含已裁决条目，keep 里的除外）。返回移除的未决条目数。 */
  async removeByMemoryIds(memoryIds: string[], keep?: string | readonly string[]): Promise<number> {
    const kept = keep === undefined ? [] : typeof keep === 'string' ? [keep] : keep
    const hit = (await this.table.list()).filter(([key, e]) => !kept.includes(key) && e.memoryIds.some(id => memoryIds.includes(id)))
    for (const [key] of hit) await this.table.delete(key)
    return hit.filter(([, e]) => !e.settled).length
  }

  /**
   * 改指令文件里的那一句（结论 edit-rule，确认之后）：先认领这一对、再认领条目（同体检清账），进写锁后先查跨进程互斥有效，
   * 再在锁内按 verifyRuleEdit 复核，并核对修订号、真实路径、行位置、标题路径、改后一行都和凭据记下的一样；都对上才写文件。
   * 写完结清为 rule-edited 并记回执；结清没写上就把那一行换回原样（同撤销的找回规则），换不回如实报。
   * 结果确定之后，清扫、释放认领、视图重写出错都不改变它（只记日志）。
   */
  async applyRuleEdit(grant: RuleEditGrant, io: RuleEditIo): Promise<RuleEditApplied> {
    const seen = await this.table.get(grant.decisionId)
    if (seen === undefined || seen.settled !== undefined) return { kind: 'stale' }
    return this.withRuleEditClaims(seen, io, () => this.applyRuleEditLocked(grant, io))
  }

  /**
   * 撤销一次改那一句（结清方式 rule-edited）：认领和互斥同应用。operationId 要等于回执的；撤销资格按 locateUndoLine 现读判，
   * 不满足回 stale、文件不动。换回整行后用一次写入让条目回到未决，同时去掉结清信息（含回执）和旧建议；这次写入失败时文件已换回，
   * 回 reverted-unrecorded，不再动文件。
   */
  async undoRuleEdit(id: string, operationId: string | undefined, io: Pick<RuleEditIo, 'instructions' | 'log'>): Promise<RuleEditUndone> {
    const seen = await this.table.get(id)
    if (seen?.settled?.verdict !== 'rule-edited') return { kind: 'not-found' }
    return this.withRuleEditClaims(seen, io, () => this.undoRuleEditLocked(id, operationId, io))
  }

  /** 先这一对、再条目的认领段；结果在释放之前存下，释放出错时照样返回它。 */
  private async withRuleEditClaims<R extends { kind: string }>(entry: PendingDecision, io: Pick<RuleEditIo, 'log'>, fn: () => Promise<R | { kind: 'lock-unavailable' }>): Promise<R | { kind: 'claimed' } | { kind: 'lock-unavailable' }> {
    let decided: R | { kind: 'lock-unavailable' } | undefined
    try {
      const claimed = await this.withPairClaim(entry, () => this.withClaim(entry.id, async () => {
        // 互斥只在进入持锁回调之后才算数：还没拿过锁时查到的「有效」不可靠
        decided = this.lock.isExclusive?.() === true ? await fn() : { kind: 'lock-unavailable' }
        return decided
      }))
      return claimed.isClaimed && claimed.value.isClaimed ? claimed.value.value : { kind: 'claimed' }
    } catch (err) {
      if (decided === undefined) throw err
      io.log(`改指令文件那一句之后收尾出错（结果已定，不受影响）：${err instanceof Error ? err.message : String(err)}`)
      return decided
    }
  }

  private async applyRuleEditLocked(grant: RuleEditGrant, io: RuleEditIo): Promise<RuleEditApplied> {
    const entry = await this.table.get(grant.decisionId)
    if (entry === undefined || await this.revision(grant.decisionId) !== grant.revision) return { kind: 'stale' }
    const checked = await verifyRuleEdit(entry, grant.source, { beforeLine: grant.edit.beforeLine, headings: grant.edit.headings, replacement: grant.replacement }, io)
    if (checked.kind === 'invalid-args') return checked
    if (checked.kind !== 'ok') return { kind: 'stale' }
    const { edit } = checked
    const { source } = grant
    if (source.kind === 'request' && proposalDigest({ action: 'edit-rule', reason: source.reason, ruleEdit: { beforeLine: grant.edit.beforeLine, replacement: grant.replacement, headings: grant.edit.headings } }) !== source.digest) {
      return { kind: 'stale' }
    }
    const isSame = edit.realPath === grant.edit.realPath && edit.lineIndex === grant.edit.lineIndex && edit.afterLine === grant.edit.afterLine
      && edit.headings.length === grant.edit.headings.length && edit.headings.every((h, i) => h === grant.edit.headings[i])
    if (!isSame) return { kind: 'stale' }
    const written = await replaceRuleLine(edit.read, edit.lines, edit.hasBom, edit.lineIndex, edit.afterLine)
    if (!written.ok) return { kind: 'write-failed', reason: written.reason }
    const receipt: RuleEditReceipt = {
      operationId: io.newId(), layer: edit.layer, file: edit.file, discoveredPath: edit.discoveredPath, realPath: edit.realPath, beforeLine: edit.beforeLine, afterLine: edit.afterLine, headings: [...edit.headings],
    }
    let isRecorded: boolean
    try {
      isRecorded = await this.settleRuleEdit(entry, receipt, grant.source.kind, io.now)
    } catch (err) {
      io.log(`改指令文件那一句之后结清没写上：${err instanceof Error ? err.message : String(err)}`)
      isRecorded = false
    }
    if (!isRecorded) {
      const line = await locateUndoLine(io.instructions, receipt, entry.baselineTarget!)
      const reverted = 'ok' in line ? undefined : await replaceRuleLine(line.read, line.lines, line.hasBom, line.lineIndex, receipt.beforeLine)
      return reverted?.ok === true ? { kind: 'rolled-back' } : { kind: 'written-unrecorded', beforeLine: receipt.beforeLine }
    }
    try {
      await this.sweep(io.now)
    } catch (err) {
      io.log(`改指令文件那一句之后清扫账本出错：${err instanceof Error ? err.message : String(err)}`)
    }
    return { kind: 'applied', operationId: receipt.operationId }
  }

  /** 结清为 rule-edited：锁内构造整条、按本版 schema 校验过才写一次；校验不过返回 false（没写）。清扫不在这里。 */
  private async settleRuleEdit(entry: PendingDecision, receipt: RuleEditReceipt, source: SettledProposal['source'], now: number): Promise<boolean> {
    const next = { ...entry, settled: { verdict: 'rule-edited' as const, at: now, proposal: { source, action: 'edit-rule' as const }, ruleEdit: receipt } }
    if (!pendingDecisionSchema.safeParse(next).success) return false
    await this.table.put(entry.id, next)
    return true
  }

  private async undoRuleEditLocked(id: string, operationId: string | undefined, io: Pick<RuleEditIo, 'instructions' | 'log'>): Promise<RuleEditUndone> {
    const entry = await this.table.get(id)
    const receipt = entry?.settled?.verdict === 'rule-edited' ? entry.settled.ruleEdit : undefined
    if (entry === undefined || receipt === undefined || entry.baselineTarget === undefined) return { kind: 'not-found' }
    if (receipt.operationId !== operationId) return { kind: 'stale' }
    const line = await locateUndoLine(io.instructions, receipt, entry.baselineTarget)
    if ('ok' in line) return { kind: 'stale' }
    const written = await replaceRuleLine(line.read, line.lines, line.hasBom, line.lineIndex, receipt.beforeLine)
    if (!written.ok) return written.reason === 'changed' ? { kind: 'stale' } : { kind: 'write-failed', reason: written.reason }
    const { settled: _settled, suggestion: _suggestion, ...open } = entry
    try {
      await this.table.put(id, open)
    } catch (err) {
      io.log(`那一句已换回，条目没能回到未决：${err instanceof Error ? err.message : String(err)}`)
      return { kind: 'reverted-unrecorded' }
    }
    return { kind: 'undone' }
  }
}

/** 改那一句要用的外部能力：现读指令文件清单（不带缓存）、按条目记下的副本读成员（按 memoryIds 顺序，读不到的为 undefined）、新的改动 id、此刻、日志。 */
export interface RuleEditIo {
  instructions: ReadInstructions
  readMembers(entry: PendingDecision): Promise<Array<MemoryRecord | undefined>>
  newId(): string
  now: number
  log(message: string): void
}

/**
 * 改法的来源：按建议（建议 id），或按要求生成的方案（它的依据版本，只核对记忆那一半；方案的说明和准备时算出的方案摘要，
 * 应用时锁内按 proposalDigest 重算核对，保证写下的就是确认时那份方案）。
 */
export type RuleEditSource = { kind: 'suggestion'; suggestionId: string } | { kind: 'request'; basis: SuggestionBasis; reason: string; digest: string }

/** 按要求生成的改那一句的方案的摘要：结论、说明、改前整行、改后正文、标题路径按固定顺序序列化后取 SHA-256。 */
export function proposalDigest(proposal: { action: 'edit-rule'; reason: string; ruleEdit: { beforeLine: string; replacement: string; headings: readonly string[] } }): string {
  const { action, reason, ruleEdit } = proposal
  return createHash('sha256').update(JSON.stringify([action, reason, ruleEdit.beforeLine, ruleEdit.replacement, ruleEdit.headings])).digest('hex')
}

/** 确认凭据记下的：条目 id 和修订号、改法的来源、改后正文、确认时的编辑证据。 */
export interface RuleEditGrant {
  decisionId: string
  revision: string | undefined
  source: RuleEditSource
  replacement: string
  edit: RuleEdit
}

/** 应用的结果：已改（带这次改动的 id）、这次没写文件的几种、改了又换回、改了没记下（带原来那一句）。 */
export type RuleEditApplied =
  | { kind: 'applied'; operationId: string }
  | { kind: 'claimed' } | { kind: 'lock-unavailable' } | { kind: 'stale' } | { kind: 'invalid-args' }
  | { kind: 'write-failed'; reason: RuleEditWriteFailure }
  | { kind: 'rolled-back' }
  | { kind: 'written-unrecorded'; beforeLine: string }

/** 撤销的结果：已换回且条目回到未决、没找到、之后又改过（文件不动）、认领不到、互斥无效、写不进、已换回但条目没更新。 */
export type RuleEditUndone =
  | { kind: 'undone' } | { kind: 'not-found' } | { kind: 'stale' } | { kind: 'claimed' } | { kind: 'lock-unavailable' }
  | { kind: 'write-failed'; reason: RuleEditWriteFailure }
  | { kind: 'reverted-unrecorded' }

/** verifyRuleEdit 的结果：通过时带编辑证据；条目、建议或依据不对；那一句不能改（带原因）；改后的一句不合格。 */
export type RuleEditCheck = { kind: 'ok'; edit: RuleEdit } | { kind: 'stale' } | { kind: 'not-editable'; reason: RuleEditBlockReason } | { kind: 'invalid-args' }

/**
 * 确认和应用共用的核对清单：条目是未决的 rule-conflict（带规则目标）；按建议时条目上的建议仍是那一份、结论是 edit-rule；
 * 依据的记忆那一半仍是此刻的（按条目记下的副本读）；现读定位那一句（期望整行、期望标题路径逐字核对），改后的一句合格。
 */
export async function verifyRuleEdit(
  entry: PendingDecision, source: RuleEditSource, expected: { beforeLine: string; headings: readonly string[]; replacement: string }, io: Pick<RuleEditIo, 'instructions' | 'readMembers'>,
): Promise<RuleEditCheck> {
  const target = entry.baselineTarget
  if (entry.settled !== undefined || entry.kind !== 'rule-conflict' || target === undefined) return { kind: 'stale' }
  const suggestion = entry.suggestion
  const basis = source.kind === 'request' ? source.basis
    : suggestion?.id === source.suggestionId && suggestion.action === 'edit-rule' ? suggestion.basis : undefined
  if (basis === undefined) return { kind: 'stale' }
  const records = await io.readMembers(entry)
  if (!isBasisCurrent(entry, basis, records.map(r => (r?.status === 'active' ? r : undefined)))) return { kind: 'stale' }
  const line = await locateRuleLine(io.instructions, target, { line: expected.beforeLine, headings: expected.headings })
  if ('ok' in line) return { kind: 'not-editable', reason: line.reason }
  const edit = composeRuleEdit(line, expected.replacement)
  return 'ok' in edit ? { kind: 'invalid-args' } : { kind: 'ok', edit }
}
