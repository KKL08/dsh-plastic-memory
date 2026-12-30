import { relative, sep } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import type { TypeRegistry } from '../type-registry.ts'
import { persistedPathsOf } from '../storage/paths.ts'
import type { DirectoryNote, LocatedRecord } from '../storage/table.ts'
import { RETENTION_MS } from '../retention.ts'
import { hasCriticalSecret, maskSecretSurface, maskSecrets } from '../secrets.ts'
import { editFingerprint } from '../governance/snapshots.ts'
import { copyKey as ledgerCopyKey, scanContentFingerprint } from '../governance/changeset.ts'
import { snapshotText } from '../governance/rule-exceptions.ts'
import { isPlainLine } from '../governance/rule-edit.ts'
import { FINDING_TYPES, isConflictKind, kindOf, resolveVerdictsOf, snapshotIdFor, verdictLoser, type FindingType, type MemorySnapshot, type PendingDecision } from '../governance/schema.ts'
import { candidateFingerprint, entryCopies, isBasisCurrent, isUserRaised, overflowLevelOf, overflowScopeOf, verticalOwner } from '../governance/decisions.ts'
import { asUndoable, isModelChange, undoStateOf } from '../governance/undo-rules.ts'
import { standardDreamsProposal } from '../governance/dreams-proposal.ts'
import { runRuleScan } from '../governance/rule-scan.ts'
import { byConfidenceThenConfirmed } from '../snapshot.ts'
import { copyAt, scopeView, scoreScope, type ScopePreread } from '../governance/scope-health.ts'
import type { IgnoredAdvice } from '../governance/advice-ignores.ts'
import { dropMisreportedSecrets, isUnreadableHeld } from '../governance/pending-holds.ts'
import { autoCheckupDue, autoCheckupRetryAt, isRetryLimitReached } from '../governance/auto-checkups.ts'
import { RULE_PENALTY_TYPES, SEMANTIC_NOISE_TYPES } from '../governance/scoring.ts'
import type { CheckupRecord } from '../storage/schema.ts'
import type { ClaimHolder, ScanNoteCode } from '../contract-codes.ts'
import {
  ADVICE_TYPES, DREAMS_RUN_STATES, GUI_VIEW_VERSION, PENDING_ITEM_KINDS, PENDING_LEVEL_OF_KIND, SCOPE_KEYS, checkupKey, isAwaitingDecision, isDreamsScope, resolveAutoCheckup,
  pendingItemKey, pendingItemScopes,
  type AdviceType, type AutoCheckupFrequency, type BaselineLine, type CheckupAdded, type CheckupCause, type CheckupCoverage, type CheckupResult, type CheckupView, type DeletedView, type MemoryPromotion, type GlobalViewName, type HealthView, type LibraryView, type MemoryCard,
  type DreamDraftKind, type DreamsProposalView, type DreamsRunState, type MemoryCommandResult, type ModelChange, type PendingItem, type PendingView, type ProjectName, type ProjectsView, type ProjectSwitchItem, type SessionView,
} from './contract.ts'
import { GLOBAL_SCOPE_KEY, isInScope, ledgerLabel, sameScope, scopeCacheKey, scopeKey, scopeOfLedger, scopeOfMemory, type Scope } from '../scope.ts'
import { INVESTIGATION_VERSION } from '../tools/dreams-tiers.ts'
import type { ProjectSwitchOffer } from '../tools/project-switch.ts'
import { isCopyOf, workspaceLabel } from '../tools/workspace-gate.ts'
import { checkupDuty, dreamsScopeStatus, resolveDreamsEnabled, usageWithin, DREAMS_ALL_KEY, DREAMS_DEFAULTS, type DreamsConfig } from '../governance/dreams-gate.ts'
import { isPairInScope, pairBasis } from '../governance/dreams-tiers.ts'
import { resolveSessionReview } from '../governance/session-review.ts'
import type { DreamsState } from '../governance/dreams-records.ts'
import { expandDreamDrafts, type ExpandedDraft, type RecordAt } from './dream-drafts.ts'

/**
 * 视图生成（纯函数）：预读数据 + 账本 → 界面要读的视图 JSON（契约见 contract.ts）。不读存储、不写盘。
 * 预读由 view-writer.ts 的 collectGlobalViews 做（复用 memory_health / memory_scan 的 prereadScopes）。
 */
export interface ViewInput {
  now: number
  memoryRoot: string
  registry: TypeRegistry
  /** prereadScopes 读 readScopes 的结果。 */
  data: ScopePreread
  /** 读了哪些作用域：global + 全部 workspace 目录（含只剩归档的，最近删除要用）。 */
  readScopes: readonly Scope[]
  /** 健康视图列哪些作用域：global + 体检清单。 */
  healthScopes: readonly Scope[]
  /** 账本里的未决条目（全部种类）与已裁决条目。 */
  open: readonly PendingDecision[]
  settled: readonly PendingDecision[]
  /** 目录枚举的说明（缺标记、不可读目录）。 */
  listingNotes: readonly DirectoryNote[]
  /** 体检开关的当前值。 */
  governanceEnabled: boolean
  /** 插件本次加载的时刻；缺省不写进视图。 */
  bootedAt?: number
  /** 模型改写、替代的改前快照（按快照 id）；缺省不列 modelChanges。 */
  modelChangeSnapshots?: ReadonlyMap<string, MemorySnapshot>
  /**
   * 条目所在作用域里的那一份（按条目 id）：提升候选取条目所在的项目，模型改写、替代取改前那份的作用域。
   * 只列 data.byId 取到的是别的作用域里那份的；那个作用域里已经没有的不列，按 byId 是否在那个作用域判。
   */
  entryCopies?: ReadonlyMap<string, LocatedRecord>
  /** 跨项目重复的成员在它记下的作用域里的那一份（键见 copyKey）：只列 data.byId 取到的是别的作用域里那份的。 */
  memberCopies?: ReadonlyMap<string, LocatedRecord>
  /** 本进程正在给哪些条目生成处理建议（体检之后的后续段，按条目 id）；缺省没有。 */
  generatingSuggestions?: ReadonlySet<string>
  /** 保留期（毫秒）：最近删除、模型改动的截止线和清除时刻按它算，待处理视图原样带上；缺省 RETENTION_MS。 */
  retentionMs?: number
  /** 待决账本这次没读全（open、settled 只是读到的那些）：待处理视图带上 isIncomplete。缺省读全了。 */
  isLedgerIncomplete?: boolean
  /** 所在那一串已还原的记忆梦境运行（批次条目 id）：它们的稿不能采纳、不进待处理。缺省没有。 */
  restoredRuns?: ReadonlySet<string>
  /** 要问用户换不换项目记忆的工作区；缺省没有。 */
  projectSwitches?: readonly ProjectSwitchOffer[]
  /** 各项目在界面上的名字；缺省没有，界面写文件夹名。 */
  projectNames?: readonly ProjectName[]
}

/**
 * isHealthWithheld：这一轮读账本抛错，健康视图是按空账本算的（没处理的冲突会被当成已解决），不写盘，盘上留上一份。
 */
export type GlobalViews = { pending: PendingView; health: HealthView; library: LibraryView; deleted: DeletedView; projects: ProjectsView; isHealthWithheld?: true }

export function buildGlobalViews(input: ViewInput): GlobalViews {
  return {
    pending: buildPendingView(input),
    health: buildHealthView(input),
    library: buildLibraryView(input),
    deleted: buildDeletedView(input),
    projects: { version: GUI_VIEW_VERSION, generatedAt: input.now, projects: [...input.projectNames ?? []] },
  }
}

export const GLOBAL_VIEW_NAMES: readonly GlobalViewName[] = ['pending', 'health', 'library', 'deleted']

const byNameThenId = (a: MemoryRecord, b: MemoryRecord) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0

function card(r: MemoryRecord, data: ScopePreread, filePath = data.filePaths.get(r.id) ?? ''): MemoryCard {
  return toMemoryCard(r, filePath)
}

/** 记忆卡：四个文字面遮盖密钥片段，路径原样；digest 按原文算（直接改的版本核对用）。视图和记忆详情共用。 */
export function toMemoryCard(r: MemoryRecord, filePath: string): MemoryCard {
  const m = maskSecretSurface(r)
  return {
    id: r.id, name: m.name, type: r.type, scope: r.scope,
    ...(r.workspacePath !== undefined ? { workspacePath: r.workspacePath } : {}),
    summary: m.summary, content: m.content, tags: m.tags,
    ...(r.source !== undefined ? { sourceMode: r.source.sourceMode, sourceSessionId: r.source.sessionId } : {}),
    createdAt: r.createdAt, updatedAt: r.updatedAt, lastConfirmedAt: r.lastConfirmedAt,
    ...(r.validTo !== undefined ? { validTo: r.validTo } : {}),
    ...(r.delegation !== undefined
      ? { delegation: { depth: r.delegation.depth, ...(r.delegation.reviewed !== undefined ? { reviewed: r.delegation.reviewed.by } : {}) } }
      : {}),
    filePath,
    digest: editFingerprint(r),
    // 与遮盖同口径只看高危：疑似的界面上是原文，照着改不会写回占位文字
    ...(hasCriticalSecret(r) ? { hasSecret: true as const } : {}),
  }
}

/** memberCopies 的键：作用域 + id。 */
export function copyKey(at: Scope, memoryId: string): string {
  return `${scopeCacheKey(at)}\n${memoryId}`
}

/** 记忆在 at 那个作用域里的那一份：预读这次在那里读到的（copyAt），否则取 memberCopies 补读的；都没有算没读到。 */
function memberCopyIn(input: ViewInput, memoryId: string, at: Scope): { record: MemoryRecord; filePath: string | undefined } | undefined {
  const copy = copyAt(input.data, at, memoryId) ?? input.memberCopies?.get(copyKey(at, memoryId))
  return copy === undefined ? undefined : { record: copy.record, filePath: copy.filePath }
}

/** 这个作用域这次没读全：没在读取之列、读取出错或有目录读不了，或有读不出的文件（缺的那份可能就在里面）。 */
function isScopeIncomplete(input: ViewInput, at: Scope): boolean {
  const key = scopeCacheKey(at)
  return !input.readScopes.some(s => scopeCacheKey(s) === key) || (input.data.unreadScopes?.has(key) ?? false) || (input.data.quarantined.get(key) ?? []).length > 0
}

function activeRecords(data: ScopePreread): MemoryRecord[] {
  return [...data.byId.values()].filter(r => r.status === 'active').sort(byNameThenId)
}

/** 待处理：密钥（规则扫描实时判，与健康分同口径）、账本未决条目（体检开时）、读不出的文件、建议整理。 */
export function buildPendingView(input: ViewInput): PendingView {
  const { data } = input
  const items: PendingItem[] = []
  // 密钥按每个读取范围自己那份查：同 id 在别的范围有一份更新的、不含密钥的副本，也不遮住这个范围里的密钥。
  // 各范围只取记在本范围的记录，彼此不重叠
  const secrets = input.readScopes.flatMap((scope) => {
    const view = scopeView(data, scope)
    const own = [...view.byId.values()].filter(r => r.status === 'active' && isInScope(r, scope))
    // 用户确认过误报、四处没改过的不出卡
    return dropMisreportedSecrets(runRuleScan(own, id => view.byId.get(id), input.now), data.holds, id => view.byId.get(id)).flatMap(f => f.type === 'secret' ? [{ r: view.byId.get(f.memoryIds[0]!)!, filePath: view.filePaths.get(f.memoryIds[0]!) }] : [])
  })
  for (const { r, filePath } of secrets.sort((a, b) => byNameThenId(a.r, b.r))) items.push({ kind: 'secret', level: PENDING_LEVEL_OF_KIND.secret, memory: card(r, data, filePath) })
  // 体检关闭：只剩不靠模型的条目——规则检查出的密钥、读不出的文件、超限提醒；冲突与提升候选照留在账本里，打开后回来
  const ledger = input.governanceEnabled ? input.open : input.open.filter(e => kindOf(e) === 'overflow')
  for (const e of [...ledger].sort((a, b) => a.firstSeenAt - b.firstSeenAt)) {
    const base = { decisionId: e.id, firstSeenAt: e.firstSeenAt }
    const kind = kindOf(e)
    if (kind === 'promote-candidate') {
      // 记忆已不是本项目候选（模型直接 memory_promote、标记被清、记忆没了）：旧条目不显示，下次体检清掉。
      // 取条目所在项目的那一份（提升命令定位的就是它），同 id 别的项目那份不算
      const copy = input.entryCopies?.get(e.id)
      const r = copy?.record ?? data.byId.get(e.memoryIds[0] ?? '')
      const workspacePath = e.workspaces?.[0]
      const own = workspacePath === undefined ? undefined : scopeOfLedger(workspacePath)
      const isOwnCopy = own === undefined || own.kind === 'global' || r?.workspacePath === own.workspacePath
      if (r?.status === 'active' && r.scope === 'workspace' && r.globalCandidate && isOwnCopy) {
        items.push({ kind, level: PENDING_LEVEL_OF_KIND[kind], ...base, memory: card(r, data, copy?.filePath) })
      }
    }
    else if (kind === 'overflow') {
      const label = overflowScopeOf(e)
      const scope = label === undefined ? undefined : scopeOfLedger(label)
      items.push({ kind, level: PENDING_LEVEL_OF_KIND[kind], ...base, ...overflowLevelOf(e), ...(scope?.kind === 'workspace' ? { workspacePath: scope.workspacePath } : {}) })
    }
    else if (kind === 'missed-change') {
      const copies = memberCopies(input, e)
      const dreamsNote = dreamsReviewNote(e, copies)
      // 梦境看过、这次没有改的，不再推荐体检的方案，由用户自己选哪条是现在的状态
      const current = dreamsNote !== 'unchanged' && e.plan?.kind === 'as-versions' && e.memoryIds.includes(e.plan.current) ? { current: e.plan.current } : {}
      const [left, right] = copies.map(c => cardOfCopy(c, data))
      items.push({ kind, level: PENDING_LEVEL_OF_KIND[kind], ...base, summary: e.summary, left: left ?? null, right: right ?? null, ...current, ...unlocatedMark(copies), ...(dreamsNote !== undefined ? { dreamsNote, ...reviewedRunOf(input, e, dreamsNote) } : {}) })
    }
    else if (kind === 'exception' || kind === 'rule-exception') {
      // 至少一条（契约 min 1）：账本里成员数不合的跳过
      if (e.memoryIds.length === 0) continue
      const copies = memberCopies(input, e)
      items.push({
        kind: 'exception', level: PENDING_LEVEL_OF_KIND.exception, ...base, summary: e.summary, memories: copies.map(c => cardOfCopy(c, data)),
        ...(e.baselineRef !== undefined ? { baselineRef: e.baselineRef } : {}), ...ruleOwnerOf(e), ...unlocatedMark(copies),
      })
    }
    else if (kind === 'premise-changed') {
      const copies = memberCopies(input, e)
      const [decision, premise] = copies.map(c => cardOfCopy(c, data))
      items.push({ kind, level: PENDING_LEVEL_OF_KIND[kind], ...base, summary: e.summary, decision: decision ?? null, premise: premise ?? null, ...unlocatedMark(copies) })
    }
    else if (kind === 'cross-duplicate') {
      // 提升、删掉、挪走之后账本里的条目还未决（memory_promote 不碰账本）：有一条已不在它记下的项目里就不显示，下次体检清掉。
      // 按「作用域 + id」认那一份，同 id 在别的作用域的副本不算；那个作用域这次没读全、没读到它时照常显示，那一条为 null
      const members = e.memoryIds.map((id, i): MemoryCard | null | undefined => {
        const label = e.workspaces?.[i]
        const at = label === undefined ? undefined : scopeOfLedger(label)
        if (at === undefined) return undefined
        const copy = memberCopyIn(input, id, at)
        if (copy === undefined) return isScopeIncomplete(input, at) ? null : undefined
        return copy.record.status === 'active' ? card(copy.record, data, copy.filePath) : undefined
      })
      if (members.length >= 2 && members.every(m => m !== undefined)) {
        const promoteId = e.plan?.kind === 'promote' && e.memoryIds.includes(e.plan.memoryId) ? { promoteId: e.plan.memoryId } : {}
        items.push({ kind, level: PENDING_LEVEL_OF_KIND[kind], ...base, summary: e.summary, memories: members as Array<MemoryCard | null>, ...promoteId })
      }
    }
    else if (kind === 'important-pending') {
      const item = importantPendingItem(input, e)
      if (item !== undefined) items.push(item)
    }
    else if (kind === 'global-default') {
      const item = globalDefaultItem(input, e)
      if (item !== undefined) items.push(item)
    }
    else if (!isConflictKind(kind)) {
      // 生来就已结清的种类（直接改、移动、模型改写等）不该是未决的；认不出的种类不画成冲突
      continue
    }
    else if (e.baselineRef !== undefined) {
      const copies = memberCopies(input, e)
      const memory = copies[0]
      items.push({
        kind: 'conflict-vertical', level: PENDING_LEVEL_OF_KIND['conflict-vertical'], ...base, summary: e.summary, memory: memory === undefined ? null : card(memory.record, data, memory.filePath), baselineRef: e.baselineRef,
        baseline: splitBaselineRef(e.baselineRef, e.baselineTarget),
        ...ruleOwnerOf(e),
        ...suggestionState(e, copies.map(c => c?.record)),
        ...(input.generatingSuggestions?.has(e.id) === true ? { isGeneratingSuggestion: true as const } : {}),
        ...unlocatedMark(copies),
      })
    } else {
      const copies = memberCopies(input, e)
      const cards = copies.map(c => cardOfCopy(c, data))
      const preferred = copies.map(c => c?.record).filter(r => r !== undefined).sort(byConfidenceThenConfirmed)[0]
      items.push({
        kind: 'conflict-horizontal', level: PENDING_LEVEL_OF_KIND['conflict-horizontal'], ...base, summary: e.summary, left: cards[0] ?? null, right: cards[1] ?? null,
        ...(preferred !== undefined ? { preferredId: preferred.id } : {}),
        ...suggestionState(e, copies.map(c => c?.record)),
        ...(input.generatingSuggestions?.has(e.id) === true ? { isGeneratingSuggestion: true as const } : {}),
        ...unlocatedMark(copies),
        ...(e.sourceCheck !== undefined ? { sourceCheck: e.sourceCheck } : {}),
        ...dreamsNoteOf(input, e, copies),
        ...userRaisedOf(e, cards),
      })
    }
  }
  const paths = persistedPathsOf(input.memoryRoot)
  for (const scope of input.readScopes) {
    for (const q of data.quarantined.get(scopeCacheKey(scope)) ?? []) {
      // 用户点过「暂不处理」、报错没变的不出卡；这个范围仍算没读全（quarantined 不动）
      if (isUnreadableHeld(data.holds, q.path, q.error, paths)) continue
      const persistedPath = paths.store(q.path)
      items.push({
        // 显示用的相对路径与体检说明同口径遮一遍（手起名的文件名可能带密钥）；filePath 是打开文件用的，照给
        kind: 'unreadable-file', level: PENDING_LEVEL_OF_KIND['unreadable-file'], layer: scope, filePath: q.path,
        relativePath: maskSecrets(relative(input.memoryRoot, q.path).split(sep).join('/')), error: q.error,
        ...(persistedPath !== q.path ? { persistedPath } : {}),
      })
    }
  }
  // 提升候选和放错层合并：已有提升卡的项目记忆，放错层（项目 → 全局）不另列，扣分照旧（健康分不经这里）
  const promoting = items.flatMap(i => i.kind === 'promote-candidate' && i.memory !== null ? [i.memory] : [])
  const isMergedIntoPromote = (i: PendingItem) => i.kind === 'advice' && i.type === 'misplaced'
    && i.memories.every(m => promoting.some(p => p.id === m.id && p.workspacePath === m.workspacePath && m.scope === 'workspace'))
  items.push(...adviceItems(input).filter(i => !isMergedIntoPromote(i)))
  items.push(...dreamDraftItems(input))
  // 稳定排序（PENDING_ITEM_KINDS 已按级别排）：同类保持上面的先后（账本按 firstSeenAt）
  const rank = (i: PendingItem) => PENDING_ITEM_KINDS.indexOf(i.kind)
  items.sort((a, b) => rank(a) - rank(b))
  const dot = items.some(i => i.kind === 'secret') ? 'red'
    : items.some(isAwaitingDecision) ? 'amber' : 'none'
  const cards = items.flatMap((i) => {
    switch (i.kind) {
      case 'conflict-horizontal': case 'missed-change': case 'important-pending': return [i.left, i.right]
      case 'premise-changed': return [i.decision, i.premise]
      case 'advice': case 'cross-duplicate': case 'exception': return i.memories
      default: return 'memory' in i ? [i.memory] : []
    }
  })
  const draftTypes = items.flatMap(i => (i.kind === 'dreams-draft' ? [i.type] : []))
  const extraItems = (input.projectSwitches ?? []).map(projectSwitchItem)
  return {
    version: GUI_VIEW_VERSION, generatedAt: input.now, dot, items, ...(extraItems.length > 0 ? { extraItems } : {}), typeLabels: typeLabels(input.registry, [...cards.map(m => m?.type), ...draftTypes]),
    ...(input.isLedgerIncomplete === true ? { isIncomplete: true as const } : {}),
    retentionMs: input.retentionMs ?? RETENTION_MS,
  }
}

function projectSwitchItem({ workspace, memoryCount, isShared, candidates }: ProjectSwitchOffer): ProjectSwitchItem {
  return {
    kind: 'project-switch', level: 'your-call', workspaceId: workspace.workspaceId, title: workspace.title, projectKey: workspace.projectKey, memoryCount, isShared,
    candidates: candidates.map(({ projectKey, memories }) => ({
      projectKey, memoryCount: memories.length, updatedAt: memories[0]!.updatedAt, latestNames: memories.slice(0, 2).map(r => maskSecretSurface(r).name),
    })),
  }
}

/**
 * 记忆梦境交给用户、此刻能采纳的稿（展开、遮盖、归属见 dream-drafts.ts），一份一项：按运行从新到旧（同一时刻的按批次 id），
 * 同一次运行里按卡上的名字排，同名的先排说得更晚的（运行记录里「有 N 份稿」跳到的就是这里排在第一的那份）。稿的目标按记下的作用域从预读里取（copyAt），这次没读到的只带 id 和范围。
 */
function dreamDraftItems(input: ViewInput): PendingItem[] {
  const recordAt: RecordAt = (scope, memoryId) => copyAt(input.data, scope, memoryId)?.record
  const runs = input.settled.filter(e => kindOf(e) === 'brewing-dreams-run')
    .sort((a, b) => b.settled!.at - a.settled!.at || a.id.localeCompare(b.id))
  return runs.flatMap(e => expandDreamDrafts(e, recordAt, at => !isScopeIncomplete(input, at), input.restoredRuns?.has(e.id) === true).filter(d => d.isAdoptable).map(d => dreamDraftItem(e, d))
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? '') || (b.conversationAt ?? 0) - (a.conversationAt ?? 0)))
}

function dreamDraftItem(entry: PendingDecision, d: ExpandedDraft): Extract<PendingItem, { kind: 'dreams-draft' }> {
  const common = {
    kind: 'dreams-draft' as const, level: PENDING_LEVEL_OF_KIND['dreams-draft'],
    draftKind: d.kind as DreamDraftKind, runAt: entry.settled!.at, scopes: d.scopes,
    ...(d.summary !== undefined ? { summary: d.summary } : {}), content: d.content, ...(d.target !== undefined ? { target: d.target } : {}),
  }
  if (d.source === 'review') {
    const item = entry.sessionReview!.items[d.index]!
    const draft = item.draft!
    return {
      ...common, ref: { decisionId: entry.id, itemId: d.itemId, source: 'review' }, name: d.name, type: d.type, provenance: item.kind,
      ...(d.reason !== undefined ? { reason: d.reason } : {}),
      ...(d.conversationAt !== undefined ? { conversationAt: d.conversationAt } : {}), ...(draft.isGlobalCandidate === true ? { isGlobalCandidate: true as const } : {}),
      ...(d.related !== undefined ? { related: d.related } : {}), excerpts: item.excerpts,
    }
  }
  const proposal = entry.drillDown!.proposals[d.index]!
  return {
    // 能采纳的下钻稿都有 id（isDrillProposalAdoptable 已判）
    ...common, ref: { decisionId: entry.id, itemId: d.itemId!, source: 'drill' },
    ...(d.name !== undefined ? { name: d.name } : {}), ...(d.target?.type !== undefined ? { type: d.target.type } : {}),
    ...(proposal.reason !== undefined ? { reason: proposal.reason } : {}), excerpts: proposal.excerpts,
  }
}

/**
 * 冲突、漏记的变化、依据已变、例外提示各成员在卡片上用的那一份：账本记下的作用域里那份（与裁决、「给出建议」、采纳定位同一份），
 * 认不出、那里读不到为 undefined。不拿预读按 id 留下的别的作用域的同 id 副本顶替：卡上显示的就是操作会动的那一份。
 */
function memberCopies(input: ViewInput, entry: PendingDecision): Array<{ record: MemoryRecord; filePath: string | undefined } | undefined> {
  const copies = entryCopies(entry)
  return entry.memoryIds.map((id, i) => (copies.kind === 'copies' ? memberCopyIn(input, id, copies.members[i]!.scope) : undefined))
}

function cardOfCopy(copy: ReturnType<typeof memberCopies>[number], data: ScopePreread): MemoryCard | null {
  return copy === undefined ? null : card(copy.record, data, copy.filePath)
}

/**
 * 「几个项目另有规定」的卡：全局记忆按全局副本取（memberCopyIn），读得到、在用、扫描指纹等于卡上记的才画，否则不画、条目不动，等体检重算。
 * 账本能手改：项目清单里的文件名、原话出视图前再过一次快照净化，项目路径原样给。
 */
function globalDefaultItem(input: ViewInput, e: PendingDecision): Extract<PendingItem, { kind: 'global-default' }> | undefined {
  const memoryId = e.memoryIds[0]!
  const copy = memberCopyIn(input, memoryId, { kind: 'global' })
  const recorded = e.memberScanFingerprints?.[ledgerCopyKey({ scopeKey: GLOBAL_SCOPE_KEY, memoryId })]
  if (copy === undefined || copy.record.status !== 'active' || scanContentFingerprint(copy.record) !== recorded || e.fingerprint === undefined) return undefined
  return {
    kind: 'global-default', level: PENDING_LEVEL_OF_KIND['global-default'], decisionId: e.id, cardFingerprint: e.fingerprint,
    memory: card(copy.record, input.data, copy.filePath),
    projects: (e.defaultProjects ?? []).map(p => ({
      workspace: p.workspace, moreCount: p.moreCount,
      counterparts: p.counterparts.map(c => (c.kind === 'rule' ? { kind: 'rule' as const, file: snapshotText(c.file), quote: snapshotText(c.quote) } : { kind: 'memory' as const, quote: snapshotText(c.quote) })),
    })),
  }
}

/**
 * 「重要、等你定」的卡（没有 dreamsHold 的不出）。能用的裁决以 resolveVerdictsOf 为准：成员身份定不了或有一方读不到时只留 dismiss
 * （执行器此时也只收它），方案不是标准形状时去掉 adopt。账本能手改，文字出视图前按卡片口径遮盖；只给展示要的字段，不透传操作和依据。
 */
function importantPendingItem(input: ViewInput, e: PendingDecision): Extract<PendingItem, { kind: 'important-pending' }> | undefined {
  const hold = e.dreamsHold
  if (hold === undefined) return undefined
  const copies = memberCopies(input, e)
  const [left, right] = copies.map(c => cardOfCopy(c, input.data))
  const standard = standardDreamsProposal(e)
  const allowed = resolveVerdictsOf(e)
  const verdicts = copies.some(c => c === undefined) ? allowed.filter(v => v === 'dismiss')
    : standard === undefined ? allowed.filter(v => v !== 'adopt') : allowed
  const identity = entryCopies(e)
  const scopes: Scope[] = []
  for (const m of identity.kind === 'copies' ? identity.members : []) if (!scopes.some(s => sameScope(s, m.scope))) scopes.push(m.scope)
  const p = hold.proposal
  let proposal: DreamsProposalView | undefined
  if (p !== undefined && standard !== undefined) {
    const sessionIds = [...new Set(p.excerpts.map(x => x.sessionId))]
    const patch = standard.change === 'correct' ? standard.op.patch! : undefined
    // 改写稿按改写建议的口径整面遮盖（跨字段拼起来的密钥也认得出），只留补丁里出现的字段
    const draft = patch === undefined ? undefined : maskSecretSurface({ content: patch.content!, name: patch.name ?? '', summary: patch.summary ?? '', tags: [] })
    proposal = {
      change: standard.change, newerId: p.newer, reason: maskSecrets(p.reason),
      excerpts: p.excerpts.map(x => ({
        speaker: x.speaker, text: maskSecrets(x.text), ...(x.at !== undefined ? { at: x.at } : {}), sessionIndex: sessionIds.indexOf(x.sessionId),
      })),
      ...(p.olderBoundNote !== undefined ? { olderBoundNote: maskSecrets(p.olderBoundNote) } : {}),
      ...(p.olderBoundAt !== undefined ? { olderBoundAt: p.olderBoundAt } : {}),
      ...(patch !== undefined && draft !== undefined ? {
        draft: {
          targetId: standard.op.memoryId, content: draft.content,
          ...(patch.name !== undefined ? { name: draft.name } : {}),
          ...(patch.summary !== undefined ? { summary: draft.summary } : {}),
        },
      } : {}),
    }
  }
  return {
    kind: 'important-pending', level: PENDING_LEVEL_OF_KIND['important-pending'], decisionId: e.id, firstSeenAt: e.firstSeenAt, summary: maskSecrets(e.summary),
    left: left ?? null, right: right ?? null, ...unlocatedMark(copies),
    fromKind: hold.fromKind, cause: hold.cause, verdicts: [...verdicts], scopes,
    ...(proposal !== undefined ? { proposal } : p !== undefined ? { hasUnshownProposal: true as const } : {}),
  }
}

/**
 * 梦境核实过这一对的说明：条目带核实记录，依据和两条此刻的扫描指纹一致才有。
 * 调查判断两条都不动的是 unchanged（梦境报告里写着原因），其余是 reviewed（拿不准）。
 */
function dreamsReviewNote(e: PendingDecision, [a, b]: ReturnType<typeof memberCopies>): 'reviewed' | 'unchanged' | undefined {
  if (!a || !b || !e.dreamsReview) return undefined
  const pair = [a.record, b.record] as const
  const { basis, outcome } = e.dreamsReview
  if (basis === pairBasis(pair, INVESTIGATION_VERSION)) return outcome === 'not-same-dimension' ? 'unchanged' : 'reviewed'
  return basis === pairBasis(pair) ? 'reviewed' : undefined
}

/** 梦境看过、这次没有改的一对：是哪次运行看的。运行记录已过期清掉、或那个范围关了梦境（梦境页不列运行记录）时没有。 */
function reviewedRunOf(input: ViewInput, e: PendingDecision, note: 'reviewed' | 'unchanged'): { dreamsRunId?: string } {
  if (note !== 'unchanged') return {}
  const run = input.settled.find(d => d.id === e.dreamsReview?.runId && kindOf(d) === 'brewing-dreams-run')
  const label = run?.workspaces?.[0]
  const state = input.data.dreamsState
  if (run === undefined || label === undefined || state === undefined || !isDreamsScope(checkupDuty(state, scopeOfLedger(label)))) return {}
  return { dreamsRunId: run.id }
}

/**
 * 横向冲突卡上和记忆梦境有关的说明。两条都按条目记下的副本读到了才判：
 * - reviewed、unchanged：条目带梦境的核实记录，依据和两条此刻的扫描指纹一致（见 dreamsReviewNote；依据不变就不会再看）；
 * - pending：没有上面两种说明，两条都在用（同梦境核实时的成员资格：状态是 active），条目记下的两条范围相同（同梦境核实入口，isPairInScope），
 *   且那个范围是梦境范围（梦境下一轮拿得起它）。
 * 跨层的一对、没记范围的旧条目、有一条已删除或被取代、普通范围、梦境设置读不到时都不带。
 */
function dreamsNoteOf(input: ViewInput, e: PendingDecision, copies: ReturnType<typeof memberCopies>): { dreamsNote?: 'reviewed' | 'unchanged' | 'pending'; dreamsRunId?: string } {
  const [a, b] = copies
  if (copies.length !== 2 || a === undefined || b === undefined) return {}
  const reviewNote = dreamsReviewNote(e, copies)
  if (reviewNote !== undefined) return { dreamsNote: reviewNote, ...reviewedRunOf(input, e, reviewNote) }
  // 梦境跳过用户点名的条目，不会拿起它
  if (isUserRaised(e)) return {}
  const identity = entryCopies(e)
  if (identity.kind !== 'copies' || a.record.status !== 'active' || b.record.status !== 'active') return {}
  const [left] = identity.members
  const state = input.data.dreamsState
  if (state === undefined || !isPairInScope(e, ledgerLabel(left!.scope)) || !isDreamsScope(checkupDuty(state, left!.scope))) return {}
  return { dreamsNote: 'pending' }
}

/**
 * 用户在记忆查看里手动指出的这一对：标记，和建卡时存下的原因。expired 的名字取条目里那一份副本此刻的名字；
 * 指向的不是成员、那一份读不到时不带原因。
 */
function userRaisedOf(e: PendingDecision, cards: ReadonlyArray<MemoryCard | null>): Pick<Extract<PendingItem, { kind: 'conflict-horizontal' }>, 'isUserRaised' | 'missReason'> {
  if (!isUserRaised(e)) return {}
  const reason = e.missReason
  if (reason === undefined) return { isUserRaised: true }
  if (reason.kind !== 'expired') return { isUserRaised: true, missReason: reason }
  const name = cards[e.memoryIds.indexOf(reason.memoryId)]?.name
  return name === undefined ? { isUserRaised: true } : { isUserRaised: true, missReason: { kind: 'expired', name } }
}

/** 有一方认不出或读不到：标出来让界面提示重新体检。 */
function unlocatedMark(copies: ReturnType<typeof memberCopies>): { isMemberUnlocated?: true } {
  return copies.some(c => c === undefined) ? { isMemberUnlocated: true } : {}
}

/**
 * 冲突项的处理建议（账本存盘形状映射到契约）：条目未决（调用方只传未决条目）、冲突指纹和每条记忆此刻的完整内容指纹都和建议的依据一致，
 * 才给 suggestion；否则给没有建议的原因：任一条含高危密钥、最近一次模型判断不了、自动体检名额用完、垂直冲突缺基线或生成失败（依据同样要对得上）、还没生成。
 * 一方定位不到时两个都不给。垂直冲突只核对记忆那一半（重写视图时不读指令文件），建议带上基线所属的项目，基线那一半采纳时核对。
 * 改写稿按卡片口径遮高危密钥（存盘的稿保证没有高危，这里兜底）。
 */
function suggestionState(e: PendingDecision, records: ReadonlyArray<MemoryRecord | undefined>): Pick<Extract<PendingItem, { kind: 'conflict-horizontal' }>, 'suggestion' | 'noSuggestion'> {
  if (records.some(r => r?.status !== 'active')) return {}
  const { suggestion, suggestionFailure } = e
  if (suggestion !== undefined && isBasisCurrent(e, suggestion.basis, records)) {
    const ops = suggestion.ops.map(op => (op.kind === 'edit' ? { ...op, ...maskSecretSurface(op) } : op))
    const baseline = suggestion.basis.baseline !== undefined ? { baselineWorkspace: suggestion.basis.baseline.workspace } : {}
    const ruleEdit = suggestion.action === 'edit-rule' ? ruleEditShown(e, suggestion.ruleEdit) : undefined
    // 改那一句的展示字段不合格（手改过、含密钥）：卡上按没有建议显示，不给采纳
    if (suggestion.action === 'edit-rule' && ruleEdit === undefined) return {}
    return { suggestion: { id: suggestion.id, action: suggestion.action, reason: suggestion.reason, ops, isSourced: suggestion.isSourced, ...baseline, ...(ruleEdit !== undefined ? { ruleEdit } : {}) } }
  }
  if (records.some(r => hasCriticalSecret(r!))) return { noSuggestion: { code: 'has-secret' } }
  if (suggestionFailure !== undefined && isBasisCurrent(e, suggestionFailure.basis, records)) {
    const { kind, hostCode, message, reason } = suggestionFailure.cause
    if (kind === 'undecided') return { noSuggestion: { code: 'undecided', reason: reason ?? '' } }
    if (kind === 'quota-exhausted' || kind === 'no-baseline') return { noSuggestion: { code: kind } }
    return { noSuggestion: { code: 'failed', cause: { kind, ...(hostCode !== undefined ? { hostCode } : {}), ...(message !== undefined ? { message } : {}) } } }
  }
  return { noSuggestion: { code: 'not-generated' } }
}

/** 视图里改那一句的整行和正文最长多少字节（只做纯数据校验，不读指令文件）。 */
const RULE_EDIT_VIEW_MAX_BYTES = 8000

/**
 * 垂直卡上改那一句的展示字段：文件名（条目目标的显示路径最后一段）、生成时的整行、改后正文、改后整行。每个都得是单行、没有控制字符、不超过上限，
 * 且按卡片口径遮盖密钥后不变；有一项不满足给 undefined。
 */
function ruleEditShown(e: PendingDecision, ruleEdit: NonNullable<PendingDecision['suggestion']>['ruleEdit']): { fileName: string; beforeLine: string; replacement: string; afterLine: string } | undefined {
  const file = e.baselineTarget?.file
  if (ruleEdit === undefined || file === undefined) return undefined
  const shown = { fileName: file.split(/[\\/]/).pop() ?? file, beforeLine: ruleEdit.beforeLine, replacement: ruleEdit.replacement, afterLine: ruleEdit.afterLine }
  const isShowable = (text: string) => text !== '' && isPlainLine(text) && Buffer.byteLength(text) <= RULE_EDIT_VIEW_MAX_BYTES && maskSecrets(text) === text
  return Object.values(shown).every(isShowable) ? shown : undefined
}

/** 语义体检来的建议类型：内容重复整组一项，放错层、表述不清每条记忆一项。 */
const SEMANTIC_ADVICE_TYPES: ReadonlySet<AdviceType> = new Set(['redundancy', 'misplaced', 'unclear'])

/**
 * 建议整理（现算、不入账本）：与健康分同一次评分（scoreScope）的规则发现、语义缓存发现和超期记忆，所以只出体检清单里各作用域的
 * active 记忆；语义缓存里指向已删、已取代或已不在这个作用域的记忆的发现、用户忽略的建议，评分已经滤掉。规则类与超期不靠模型，体检关闭时照常列出；
 * 语义类和冲突一样，体检关闭时不出（冲突走账本，不在这里）。同一身份（类型 + 排序后的记忆 id）只出一项。
 * 按问题类型排，同类按作用域（global 在前）、再按（第一条记忆的）名称。同一身份去重时留记录较新的那项（一样新留先命中的），理由也跟着它。
 */
function adviceItems(input: ViewInput): PendingItem[] {
  const { data } = input
  const found = input.healthScopes.flatMap((scope, scopeIndex) => {
    const r = scoreScope({ registry: input.registry }, data, scope, input.now)
    // 卡上的内容和「打开文件」取出这条建议的范围自己那份（和评分同一个视图）
    const view = scopeView(data, scope)
    const semantic = input.governanceEnabled ? r.semanticFindings : []
    // 语义类带上那条发现的说明作理由（体检写下时已按疑似级遮过、换成记忆名）；规则类的说明是给开发看的，不带
    const groups = (type: AdviceType): Array<{ ids: string[]; reason?: string; baseline?: BaselineLine }> => {
      if (type === 'stale') return r.staleIds.map(id => ({ ids: [id] }))
      if (!SEMANTIC_ADVICE_TYPES.has(type)) return r.ruleFindings.filter(f => f.type === type).flatMap(f => f.memoryIds.map(id => ({ ids: [id] })))
      const hits = semantic.filter(f => f.type === type)
      return type === 'redundancy'
        ? hits.map(f => ({
          ids: [...f.memoryIds].sort(), reason: f.summary,
          // 和指令文件重复的一条：带上指令文件里重复的那一句
          ...(f.memoryIds.length === 1 && f.baselineRef !== undefined ? { baseline: splitBaselineRef(f.baselineRef, f.baselineTarget) } : {}),
        }))
        : hits.flatMap(f => f.memoryIds.map(id => ({ ids: [id], reason: f.summary })))
    }
    return ADVICE_TYPES.flatMap(type => groups(type).map(({ ids, reason, baseline }: { ids: string[]; reason?: string; baseline?: BaselineLine }) => ({
      type, scopeIndex, reason, baseline, view, records: ids.map(id => view.byId.get(id)!),
    })))
  })
  // 同一身份在几个范围都出：卡上留记录较新的那个范围那份（同折叠的取法），一样新留先命中的
  const newest = (f: (typeof found)[number]) => Math.max(...f.records.map(r => r.updatedAt))
  const byKey = new Map<string, (typeof found)[number]>()
  for (const f of found) {
    const key = `${f.type}:${f.records.map(r => r.id).join(',')}`
    const kept = byKey.get(key)
    if (kept === undefined || newest(f) > newest(kept)) byKey.set(key, f)
  }
  const unique = [...byKey.values()]
  unique.sort((a, b) => ADVICE_TYPES.indexOf(a.type) - ADVICE_TYPES.indexOf(b.type) || a.scopeIndex - b.scopeIndex || byNameThenId(a.records[0]!, b.records[0]!))
  return unique.map(({ type, reason, baseline, view, records }) => ({
    kind: 'advice', level: PENDING_LEVEL_OF_KIND.advice, type, memories: records.map(r => card(r, data, view.filePaths.get(r.id))),
    ...(reason !== undefined && reason !== '' ? { reason } : {}),
    ...(baseline !== undefined ? { baseline } : {}),
  }))
}

/**
 * 指令文件那一句的出处串（体检写下的「{文件}：{原文}」）拆成文件和原文：有规则目标、且出处以「{文件}：」开头才拆；
 * 否则（旧条目没有规则目标）整串当原文、文件为空。
 */
export function splitBaselineRef(ref: string, target: { file: string; path?: string | undefined } | undefined): BaselineLine {
  if (target === undefined || !ref.startsWith(`${target.file}：`)) return { file: '', text: ref }
  return { file: target.file, text: ref.slice(target.file.length + 1), ...(target.path !== undefined ? { path: target.path } : {}) }
}

/**
 * 体检结果（`scan` 命令）：体检后的待处理里有、体检前没有的项按级别计数，以及体检后各作用域的健康分。
 * covered = 本次体检覆盖的作用域，'all' 是全库体检；只数、只列涉及这些作用域的。用户忽略的建议本就不在待处理里，不会算进来。
 */
export function scanOutcome(
  before: PendingView,
  after: Pick<GlobalViews, 'pending' | 'health'>,
  covered: readonly Scope[] | 'all',
): Required<Pick<Extract<MemoryCommandResult, { ok: true }>, 'added' | 'scores'>> {
  const isCovered = (scope: Scope) => covered === 'all' || covered.some(c => scopeKey(c) === scopeKey(scope))
  const added = addedItems(before, after.pending, covered)
  const pending = added.filter(isAwaitingDecision)
  const levels = [...new Set(pending.map(i => i.level))]
  return {
    added: {
      pending: pending.length, advice: added.length - pending.length,
      ...(levels.length === 1 ? { pendingLevel: levels[0] } : {}),
    },
    scores: after.health.layers.filter(l => isCovered(l.layer)).map(l => ({ layer: l.layer, score: l.score })),
  }
}

/** 体检新增的待处理项：体检后有、体检前没有（按身份比较），且属于本次体检覆盖的作用域（'all' 是全部作用域），按体检后视图里的先后。 */
function addedItems(before: PendingView, after: PendingView, covered: readonly Scope[] | 'all'): PendingItem[] {
  const seen = new Set(before.items.map(pendingItemKey))
  return after.items.filter(i => !seen.has(pendingItemKey(i)) && (covered === 'all' || pendingItemScopes(i).some(s => covered.some(c => scopeKey(c) === scopeKey(s)))))
}

function addedOf(items: readonly PendingItem[]): CheckupAdded {
  const pending = items.filter(isAwaitingDecision).length
  return { keys: items.map(pendingItemKey), pending, advice: items.length - pending }
}

/** 体检的目标：只查全局、某个项目，或全部（scopes 是这次被查的每个范围）。 */
export type CheckupTarget = Scope | { kind: 'all'; scopes: readonly Scope[] }

/**
 * 一次界面手动体检或自动体检的最近一次结果，按范围给出要写进体检记录表的各条（键 → 结果）；字段口径见 contract.ts checkupResultSchema。
 * 判新增的覆盖范围同 scan 命令：全局是全局，项目是全局加本项目，全部是所有作用域。说明只留说明码和原因（文字是给模型看的）。
 */
export function checkupResults(before: PendingView, after: PendingView, run: {
  target: CheckupTarget
  checkupId: string
  by: CheckupResult['by']
  completedAt: number
  usageTokens?: number
  notes: ReadonlyArray<{ code: ScanNoteCode; cause?: CheckupCause }>
  /** 「全部」体检时各范围自己的说明（键同体检记录表）；没给的范围用整次的 notes。 */
  scopeNotes?: ReadonlyMap<string, ReadonlyArray<{ code: ScanNoteCode; cause?: CheckupCause }>>
  /** 选的模型用不了、改用了默认模型（自动体检）：各条结果同记。 */
  modelFallback?: CheckupResult['modelFallback']
  /** 各范围这次的内容检查覆盖（键同体检记录表）；没跑内容检查的范围没有。 */
  coverages?: ReadonlyMap<string, CheckupCoverage>
}): Array<{ key: string; result: CheckupResult }> {
  const { target } = run
  const toNotes = (notes: typeof run.notes) => notes.map(n => ({ code: n.code, ...(n.cause !== undefined ? { cause: n.cause } : {}) }))
  const base = {
    checkupId: run.checkupId, by: run.by, completedAt: run.completedAt, notes: toNotes(run.notes),
    ...(run.modelFallback !== undefined ? { modelFallback: run.modelFallback } : {}),
  }
  const usage = run.usageTokens !== undefined ? { usageTokens: run.usageTokens } : {}
  const coverageOf = (scope: Scope) => {
    const coverage = run.coverages?.get(checkupKey(scope))
    return coverage !== undefined ? { coverage } : {}
  }
  const belongsTo = (scope: Scope) => (i: PendingItem) => pendingItemScopes(i).some(s => scopeKey(s) === scopeKey(scope))
  if (target.kind === 'global') {
    const added = addedItems(before, after, [{ kind: 'global' }])
    return [{ key: checkupKey({ kind: 'global' }), result: { ...base, added: addedOf(added), ...usage, ...coverageOf({ kind: 'global' }) } }]
  }
  if (target.kind === 'workspace') {
    const added = addedItems(before, after, [{ kind: 'global' }, target])
    // 项目体检读全局：顺带发现、只属于全局的新增记在全局名下，不算本项目的
    const result = { ...base, added: addedOf(added.filter(belongsTo(target))), globalAdded: addedOf(added.filter(i => !belongsTo(target)(i))), ...usage, ...coverageOf(target) }
    return [{ key: checkupKey(target), result }]
  }
  const added = [...new Map(addedItems(before, after, 'all').map(i => [pendingItemKey(i), i])).values()]
  const groups = new Map<string, { scope: Scope; keys: string[] }>()
  for (const item of added) {
    for (const scope of pendingItemScopes(item)) {
      const id = scope.kind === 'global' ? '' : scope.workspacePath
      const group = groups.get(id) ?? { scope, keys: [] }
      group.keys.push(pendingItemKey(item))
      groups.set(id, group)
    }
  }
  // 全局（id 为空串）在前，项目按路径
  const byScope = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, g]) => g)
  return [
    ...target.scopes.map(scope => {
      const own = run.scopeNotes?.get(checkupKey(scope))
      return { key: checkupKey(scope), result: { ...base, ...(own !== undefined ? { notes: toNotes(own) } : {}), added: addedOf(added.filter(belongsTo(scope))), ...coverageOf(scope) } }
    }),
    { key: SCOPE_KEYS.all, result: { ...base, added: addedOf(added), byScope, ...usage } },
  ]
}

/** 注册表里的类型加上视图里出现的类型（切模板后旧模板的、认不出的），读时 get 给显示名。 */
function typeLabels(registry: TypeRegistry, present: Iterable<string | undefined>): Record<string, string> {
  const types = new Set(registry.all().map(t => t.name))
  for (const type of present) if (type !== undefined) types.add(type)
  return Object.fromEntries([...types].map(name => [name, registry.get(name).label]))
}

/** 类型组的顺序：当前场景按注册表顺序，视图里出现的其他类型按 id 排在后面。 */
function typeOrder(registry: TypeRegistry, present: Iterable<string>): string[] {
  const scene = registry.all().map(t => t.name)
  const others = [...new Set(present)].filter(name => !scene.includes(name)).sort()
  return [...scene, ...others]
}

/** 健康：每个作用域复用 scoreScope（与 memory_health / memory_scan 同分，同样剔除用户忽略的建议，另列在 ignored）；有密钥的作用域不打分。 */
export function buildHealthView(input: ViewInput): HealthView {
  return {
    version: GUI_VIEW_VERSION,
    generatedAt: input.now,
    governanceEnabled: input.governanceEnabled,
    ...(input.bootedAt !== undefined ? { bootedAt: input.bootedAt } : {}),
    layers: input.healthScopes.map(scope => {
      const r = scoreScope({ registry: input.registry }, input.data, scope, input.now)
      const { checkupDuty: duty, dreamsCoverage } = scopeDutyOf(input.data.dreamsState, input.data.dreamsConfig, scope, input.now)
      const lastAt = r.lastCheckupAt
      return {
        layer: scope,
        checkupDuty: duty, ...(dreamsCoverage !== undefined ? { dreamsCoverage } : {}),
        totalMemories: r.records.length,
        score: r.health.gate.secret ? null : Math.round(r.health.score * 100) / 100,
        tier: r.health.tier,
        gate: r.health.gate,
        issues: FINDING_TYPES.filter(t => r.health.counts[t] > 0).map(type => ({ type, count: r.health.counts[type] })),
        lastCheckupAt: r.lastCheckupAt,
        // 上次体检后新增或改过的：更新时间晚于上次体检的（不用 editedSinceScan，它的基准是内容检查缓存的时刻）
        ...(lastAt !== null
          ? { changedSinceCheckup: r.records.filter(rec => rec.updatedAt > lastAt).length, createdSinceCheckup: r.records.filter(rec => rec.createdAt > lastAt).length }
          : {}),
        ignored: ignoredOfScope(r.ignored, scopeView(input.data, scope).byId),
        deductions: deductionsOf(r.health),
        ...(r.coverage !== undefined ? { coverage: r.coverage } : {}),
      }
    }),
  }
}

/** 扣分来源：评分模块已分开算好的三项扣分，各带此刻有的问题类型（按 FINDING_TYPES 的顺序）。 */
function deductionsOf(health: ReturnType<typeof scoreScope>['health']): HealthView['layers'][number]['deductions'] {
  const round = (points: number) => Math.round(points * 100) / 100
  const present = (types: readonly FindingType[]) => FINDING_TYPES.filter(t => types.includes(t) && health.counts[t] > 0)
  return {
    rule: { points: round(health.rulePenalty), types: present(RULE_PENALTY_TYPES) },
    content: { points: round(health.semanticPenalty), types: present(['conflict', ...SEMANTIC_NOISE_TYPES]) },
    freshness: { points: round(health.freshness.penalty), types: health.freshness.staleCount > 0 ? ['stale'] : [] },
  }
}

/**
 * 体检视图：每个范围的有效频率（跟随还是单独设置）、上次体检、下次自动体检、是否到期、是否在体检、自动体检的连续失败和「模型用不了」，
 * 外加体检开关。scopes 是全局加目录里的全部项目（含没有活跃记忆的，isCheckable 分开能不能体检）；lastCheckupAt 给出每个范围的上次体检，
 * claim 给出它此刻的认领和占用者（没人占着为 undefined），record 给出它在体检记录表里的那条（没有为 undefined）；allRecord 是键 all 的那条。
 */
export function buildCheckupView(input: {
  dreamsState?: DreamsState
  dreamsConfig?: DreamsConfig
  /** 运行前快照的开关（brewingDreams.restoreSnapshots）；缺省按开着。 */
  restoreSnapshots?: boolean
  now: number
  governanceEnabled: boolean
  settings: ReadonlyMap<string, AutoCheckupFrequency>
  scopes: readonly Scope[]
  isCheckable: (scope: Scope) => boolean
  lastCheckupAt: (scope: Scope) => number | null
  claim: (scope: Scope) => { by?: ClaimHolder } | undefined
  record: (scope: Scope) => CheckupRecord | undefined
  /** 这个范围的设置或体检记录读不出，说不准到没到期：写成不到期、没有下次时间。缺省按都读得出。 */
  isDueUnknown?: (scope: Scope) => boolean
  allRecord: CheckupRecord | undefined
  /** 设置页三个模型选择器的当前值（体检视图的 selections）。 */
  selections: NonNullable<CheckupView['selections']>
}): CheckupView {
  return {
    version: GUI_VIEW_VERSION,
    generatedAt: input.now,
    governanceEnabled: input.governanceEnabled,
    defaultFrequency: resolveAutoCheckup(input.settings, { kind: 'all' }).frequency,
    allResult: input.allRecord?.lastResult ?? null,
    // 上一个发布版只认 model：读不出时写成没选
    model: input.selections.checkup === 'unreadable' ? null : input.selections.checkup,
    selections: input.selections,
    ...(input.dreamsState === undefined ? {} : { dreams: dreamsOverview(input.dreamsState, input.dreamsConfig ?? DREAMS_DEFAULTS, input.restoreSnapshots ?? true, input.now) }),
    scopes: input.scopes.map(scope => {
      const { frequency, isOwn } = resolveAutoCheckup(input.settings, scope)
      const lastCheckupAt = input.lastCheckupAt(scope)
      const isCheckable = input.isCheckable(scope)
      const claim = input.claim(scope)
      const record = input.record(scope)
      // 不可体检的（项目记忆删光了）不会自动跑：不到期，旧的失败和「模型用不了」不写，免得界面说「稍后再试」
      const { failure, modelUnavailable } = isCheckable ? record ?? {} : {}
      return {
        ...scopeDutyOf(input.dreamsState, input.dreamsConfig, scope, input.now),
        ...(input.dreamsState?.isComplete === true ? { dreams: scopeDreams(input.dreamsState, scope, claim !== undefined) } : {}),
        scope, isCheckable, frequency, isOwn, lastCheckupAt,
        ...(record?.completed !== undefined && record.completed.completedAt === lastCheckupAt ? { lastCheckupBy: record.completed.by } : {}),
        ...isCheckable && input.isDueUnknown?.(scope) !== true ? autoCheckupDue(frequency, lastCheckupAt, input.now, record?.continueAt) : { nextCheckupAt: null, isDue: false },
        isInProgress: claim !== undefined,
        ...(claim?.by !== undefined ? { claimedBy: claim.by } : {}),
        // 重试时间按此刻的有效频率现算；仅手动时不会自动重试（不到期），按 0 天算，界面也不显示
        failure: failure === undefined ? null : {
          count: failure.count, retryAt: autoCheckupRetryAt(failure.count, failure.failedAt, frequency === 'manual' ? 0 : frequency),
          isRetryLimitReached: isRetryLimitReached(failure.count), cause: failure.cause,
        },
        modelUnavailable: modelUnavailable ?? null,
        lastResult: record?.lastResult ?? null,
      }
    }),
  }
}

/**
 * 一个范围的职责字段：没开梦境（或没接梦境设置，同自动体检调度的读法）写 full；开了梦境或设置读不到时带梦境覆盖，
 * 梦境范围的梦境体检一步查成过时再带上次查成的时刻。
 */
function scopeDutyOf(state: DreamsState | undefined, config: DreamsConfig | undefined, scope: Scope, now: number): Pick<CheckupView['scopes'][number], 'checkupDuty' | 'dreamsCoverage' | 'dreamsCheckedAt'> {
  const status = state === undefined ? undefined : dreamsScopeStatus(state, scope, config ?? DREAMS_DEFAULTS, now)
  if (status === undefined) return { checkupDuty: 'full' }
  // 查成的时间只在梦境范围写：设置读不到时账本里的记录不可信，不带
  const checkedAt = status.checkupDuty === 'dreams' ? state!.records.get(scopeKey(scope))?.checkup?.succeededAt : undefined
  return { ...status, ...(checkedAt !== undefined ? { dreamsCheckedAt: checkedAt } : {}) }
}

/** 体检视图顶层的记忆梦境总况：两个默认开关（「全部」上的，没设为关）、最近七天的用量和上限、运行前快照开没开。 */
function dreamsOverview(state: DreamsState, config: DreamsConfig, restoreSnapshots: boolean, now: number): NonNullable<CheckupView['dreams']> {
  return {
    isComplete: state.isComplete,
    defaultEnabled: state.settings.get(DREAMS_ALL_KEY) ?? false,
    defaultSessionReview: state.reviewSettings?.get(DREAMS_ALL_KEY) ?? false,
    weekTokens: usageWithin(state.usageRuns, now),
    weekCap: config.weeklyTokenCap,
    minIntervalDays: config.minIntervalDays,
    restoreSnapshots,
  }
}

/**
 * 一个范围的记忆梦境（开关表读全时才写）。正在跑：范围被认领，且记录里有刚开始、还没停下的运行（开始和停下是同一刻）；
 * 认领是体检和梦境共用的，上一次进程中途退出留下没收尾的运行、这时恰好在体检时，会误写成正在跑。
 * 没在跑而记录里留着没收尾、又不是最近一次结果的那次运行：中途停了（lost）。
 */
function scopeDreams(state: DreamsState, scope: Scope, isClaimed: boolean): NonNullable<CheckupView['scopes'][number]['dreams']> {
  const key = scopeKey(scope)
  const record = state.records.get(key)
  const { isEnabled, isOwn } = resolveDreamsEnabled(state.settings, scope)
  const unfinished = record?.unfinished
  const last = record?.lastResult
  const run: NonNullable<CheckupView['scopes'][number]['dreams']>['run'] = isClaimed && unfinished !== undefined && unfinished.stoppedAt === unfinished.startedAt
    ? { state: 'running', at: unfinished.startedAt, entryId: unfinished.runId }
    : unfinished !== undefined && last?.runId !== unfinished.runId
      ? { state: 'lost', at: unfinished.stoppedAt, entryId: unfinished.runId }
      : last !== undefined
        ? {
            state: runStateOf(last.kind), at: last.endedAt, usageTokens: last.usageTokens, ...(last.entryId !== undefined ? { entryId: last.entryId } : {}),
            ...(last.modelFallback !== undefined && (last.modelFallback.to === 'checkup' || last.modelFallback.to === 'default')
              ? { modelFallback: { to: last.modelFallback.to, reason: last.modelFallback.reason } } : {}),
            ...(last.cause !== undefined ? { cause: last.cause } : {}),
          }
        : { state: 'never' }
  const own = state.reviewSettings?.get(key)
  return {
    enabled: isEnabled, isOwn,
    ...(scope.kind === 'workspace'
      ? { sessionReview: { enabled: own ?? state.reviewSettings?.get(DREAMS_ALL_KEY) ?? false, isOwn: own !== undefined, isEffective: resolveSessionReview(state, scope).isOn } }
      : {}),
    run: { ...run, ...(record?.failure !== undefined ? { failureCount: record.failure.count } : {}) },
    ...(record?.reviewPending !== undefined ? { hasReviewTail: true as const } : {}),
  }
}

/** 运行记录里最近一次结果的种类（开放取值）→ 视图里的状态；不认识的写 unknown。 */
function runStateOf(kind: string): DreamsRunState {
  return (DREAMS_RUN_STATES as readonly string[]).includes(kind) ? kind as DreamsRunState : 'unknown'
}

/** 本作用域「已忽略」：记忆名称与摘要遮盖密钥；按问题类型（建议整理的顺序）、再按第一条记忆的名称排。 */
function ignoredOfScope(ignored: readonly IgnoredAdvice[], byId: ReadonlyMap<string, MemoryRecord>): HealthView['layers'][number]['ignored'] {
  return ignored
    .map(({ type, memoryIds }) => ({
      type,
      memories: memoryIds.map(id => byId.get(id)!).map((r) => {
        const m = maskSecretSurface(r)
        return { id: r.id, name: m.name, summary: m.summary }
      }),
    }))
    .sort((a, b) => ADVICE_TYPES.indexOf(a.type) - ADVICE_TYPES.indexOf(b.type)
      || (a.memories[0]!.name < b.memories[0]!.name ? -1 : a.memories[0]!.name > b.memories[0]!.name ? 1 : 0))
}

/**
 * 项目记忆的提升状态：账本里有它「留在本项目」的已结清条目、且它没有候选标记或内容没变（同体检：指纹对得上不再提）的是留下了；
 * 其余带候选标记的是候选（体检关闭时不标，同待处理）。
 */
function promotionReader(input: ViewInput): (r: MemoryRecord) => MemoryPromotion | undefined {
  const keptLocal = new Map(input.settled
    .filter(e => kindOf(e) === 'promote-candidate' && e.settled?.verdict === 'keep-local')
    .map(e => [`${e.memoryIds[0]}\0${e.workspaces?.[0]}`, e.fingerprint]))
  return (r) => {
    if (r.scope !== 'workspace') return undefined
    const key = `${r.id}\0${r.workspacePath}`
    if (keptLocal.has(key) && (!r.globalCandidate || keptLocal.get(key) === candidateFingerprint(r))) return 'kept-local'
    return r.globalCandidate && input.governanceEnabled ? 'candidate' : undefined
  }
}

/** 全部记忆：按作用域列 active 记忆；空的项目不列，global 总在。目录问题不含 dir-empty（那不是问题）。 */
export function buildLibraryView(input: ViewInput): LibraryView {
  const active = activeRecords(input.data)
  const promotionOf = promotionReader(input)
  const scopeGroups = input.readScopes
    .map(scope => ({
      layer: scope,
      items: active.filter(r => isInScope(r, scope)).map((r) => {
        const promotion = promotionOf(r)
        return promotion === undefined ? card(r, input.data) : { ...card(r, input.data), promotion }
      }),
    }))
    .filter(l => l.layer.kind === 'global' || l.items.length > 0)
  // 同一个目录的同一种问题会从清单和各个作用域的读取各来一次（如记忆根是断链），按种类加路径只列一次
  const issueKeys = new Set<string>()
  const directoryIssues = [...input.listingNotes, ...input.data.directoryNotes]
    .filter((n) => {
      const key = `${n.code}\n${n.path}`
      if (n.code === 'dir-empty' || issueKeys.has(key)) return false
      issueKeys.add(key)
      return true
    })
    .map(n => ({ code: n.code, path: n.path, ...(n.keys !== undefined ? { keys: n.keys } : {}), ...(n.keptPath !== undefined ? { keptPath: n.keptPath } : {}) }))
  const presentTypes = scopeGroups.flatMap(l => l.items.map(m => m.type))
  const typeLabelsOfView = typeLabels(input.registry, presentTypes)
  // byId 每个 id 一份（在用副本优先）：不在用的就是这个 id 没有在用副本
  const inactiveIds = [...input.data.byId.values()].filter(r => r.status !== 'active').map(r => r.id)
  const hasUnreadFiles = input.readScopes.some(s => (input.data.quarantined.get(scopeCacheKey(s)) ?? []).length > 0)
    || directoryIssues.some(i => i.code === 'marker-missing' || i.code === 'dir-unreadable')
  return {
    version: GUI_VIEW_VERSION, generatedAt: input.now, memoryRoot: input.memoryRoot, layers: scopeGroups, directoryIssues,
    inactiveIds, hasUnreadFiles, typeLabels: typeLabelsOfView, typeOrder: typeOrder(input.registry, presentTypes),
    ...(input.modelChangeSnapshots !== undefined ? { modelChanges: modelChangesOf(input, input.modelChangeSnapshots) } : {}),
    ...(input.retentionMs !== undefined ? { retentionMs: input.retentionMs } : {}),
  }
}

/**
 * 保留窗口内模型改写、替代的改动（对话卡、右侧栏「这次新写入的」）：改前那份取快照，快照已清或只剩脱敏副本的不列。
 * 能不能撤问撤销规则（undoStateOf），现状取改前那份所在作用域里的那一份：别的作用域里同 id 的副本不算，与撤销命令核对的是同一份。
 * 撤不了时那一份在最近删除里的标 deleted，与撤销命令回的原因一致。
 */
function modelChangesOf(input: ViewInput, snapshots: ReadonlyMap<string, MemorySnapshot>): ModelChange[] {
  const cutoff = input.now - (input.retentionMs ?? RETENTION_MS)
  return input.settled.flatMap((e): ModelChange[] => {
    const entry = asUndoable(e)!
    const { settled } = entry
    if (!isModelChange(entry) || entry.origin === undefined || settled.at < cutoff || settled.snapshotId === undefined) return []
    const memoryId = entry.memoryIds[0]!
    const before = snapshots.get(settled.snapshotId)?.data.find(r => r.id === memoryId)
    if (before === undefined || before.redacted === true) return []
    const at = scopeOfMemory(before)
    const current = at === undefined ? undefined : copyIn(input, entry.id, memoryId, at)
    const ruled = undoStateOf(entry, before, current)
    if (ruled === 'expired') return []
    // 撤不了且现状在最近删除里报 deleted，同撤销命令（blockedOn）：改写期望在用、替代期望已取代，都不会把已删当成那次写下的样子
    const state = ruled === 'changed' && current?.status === 'deleted' ? 'deleted' : ruled
    return [{
      decisionId: entry.id, kind: entry.kind === 'rewrite' ? 'rewrite' : 'supersede', memoryId,
      ...(entry.origin.by !== undefined ? { by: entry.origin.by } : {}),
      before: card(before, input.data),
      sessionId: entry.origin.sessionId, callId: entry.origin.callId, at: settled.at, state,
    }]
  })
}

/** 条目目标在 at 那个作用域里的那一份：预读留下的就在那里用它，否则取 entryCopies 补读的；都没有算那里已经没有。 */
function copyIn(input: ViewInput, entryId: string, memoryId: string, at: Scope): MemoryRecord | undefined {
  const r = input.data.byId.get(memoryId)
  return r !== undefined && isCopyOf(r, at) ? r : input.entryCopies?.get(entryId)?.record
}

/** 这份副本是不是条目里的败方那一份：条目记了各方所在的作用域（workspaces，与 memoryIds 一一对应）时按它核对，旧条目没记的不核对。 */
function isLoserCopy(entry: PendingDecision, r: MemoryRecord): boolean {
  if (entry.workspaces === undefined) return true
  return entry.workspaces[entry.memoryIds.indexOf(r.id)] === workspaceLabel(r)
}

/**
 * 最近删除：保留窗口内软删的记忆；裁决删掉的从已裁决条目找来源（同一条记忆被多次裁决取最近的）。
 * 同 id 在别的作用域另有一份、被单独删掉的，不算这次裁决删的：来源只挂在条目记的败方作用域那份上；融合另要删除时刻等于结清时刻
 * （被并入那条软删和结清用同一个时刻），不给整体撤销。
 */
export function buildDeletedView(input: ViewInput): DeletedView {
  const retentionMs = input.retentionMs ?? RETENTION_MS
  const cutoff = input.now - retentionMs
  const causeById = new Map<string, PendingDecision>()
  for (const e of input.settled) {
    const loser = verdictLoser(e, e.settled!.verdict)
    if (loser === undefined) continue
    const prev = causeById.get(loser)
    if (prev === undefined || prev.settled!.at <= e.settled!.at) causeById.set(loser, e)
  }
  // 别的作用域里同 id 副本还在用时，删掉的这份不在 byId 里，从 shadowedDeleted 补上（带它自己的文件路径）
  const deletedCopies = [
    ...[...input.data.byId.values()].filter(r => r.status === 'deleted').map(r => ({ r, filePath: input.data.filePaths.get(r.id) ?? '' })),
    ...input.data.shadowedDeleted.map(l => ({ r: l.record, filePath: l.filePath })),
  ]
  const items = deletedCopies
    .filter(({ r }) => input.readScopes.some(s => isInScope(r, s)))
    .map(({ r, filePath }) => ({ r, filePath, deletedAt: r.deletedAt ?? r.updatedAt }))
    .filter(({ deletedAt }) => deletedAt >= cutoff)
    .sort((a, b) => b.deletedAt - a.deletedAt || (a.r.id < b.r.id ? -1 : 1))
    .map(({ r, filePath, deletedAt }) => {
      const latest = causeById.get(r.id)
      const e = latest === undefined || !isLoserCopy(latest, r) || (latest.settled!.verdict === 'plan-applied' && latest.settled!.at !== deletedAt) ? undefined : latest
      const verdict = e?.settled?.verdict === 'adopt' ? 'as-versions' : e?.settled?.verdict
      // 「新的替换旧的」的改前快照按删除回执记在 changes 上，其余在 settled 上
      const snapshotId = e === undefined ? undefined : verdict === 'as-versions' ? snapshotIdFor(e, r.id) : e.settled!.snapshotId
      const cause = e === undefined || (verdict !== 'keep-left' && verdict !== 'keep-right' && verdict !== 'plan-applied' && verdict !== 'as-versions') ? undefined : {
        decisionId: e.id, verdict,
        ...(e.baselineRef !== undefined ? { baselineRef: e.baselineRef } : { counterpartId: e.memoryIds.find(id => id !== r.id) }),
        ...(snapshotId !== undefined ? { snapshotId } : {}),
      }
      return { memory: card(r, input.data, filePath), deletedAt, purgeAt: deletedAt + retentionMs, ...(cause !== undefined ? { cause } : {}) }
    })
  // 裁决对方（横向冲突的胜方）也给显示名：界面会提到它
  const counterparts = items.map(i => i.cause !== undefined && 'counterpartId' in i.cause && i.cause.counterpartId !== undefined
    ? input.data.byId.get(i.cause.counterpartId)?.type : undefined)
  return {
    version: GUI_VIEW_VERSION, generatedAt: input.now, items, typeLabels: typeLabels(input.registry, [...items.map(i => i.memory.type), ...counterparts]),
    ...(input.retentionMs !== undefined ? { retentionMs: input.retentionMs } : {}),
  }
}

/** 会话视图：快照冻结时由调用方给出带入的记忆与三段用量。 */
export function buildSessionView(input: Omit<SessionView, 'version'>): SessionView {
  return { version: GUI_VIEW_VERSION, ...input }
}

/** 对规则条的条目归哪个范围（见 decisions.ts verticalOwner），给待处理项的 ruleOwner；旧形状的条目没有这一项。 */
function ruleOwnerOf(e: PendingDecision): { ruleOwner?: Scope } {
  return e.baselineTarget === undefined ? {} : { ruleOwner: scopeOfLedger(verticalOwner(e.workspaces![0]!, e.baselineTarget.layer)) }
}
