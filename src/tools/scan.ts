import { dirname, isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { CallHandle } from '../capabilities/call.ts'
import { dropRelatedRechecks } from './related-recheck.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { CheckupInitiator, CodedNote, ScanNoteCode } from '../contract-codes.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { errorLogLine, logLine, maskDiagnostic, maskSecretSurface, maskSecrets } from '../secrets.ts'
import {
  candidateFingerprint, conflictFingerprint, entryCopies, isConflictOpen, isVisibleTo, premiseIdentity, ruleFindingCopy, verticalOwner, verticalPairKey, type PendingDecisionsStore, type RuleEntrySnapshot,
} from '../governance/decisions.ts'
import { copyKey, parseCopyKey, scanLineFingerprint } from '../governance/changeset.ts'
import { estimateTokens } from '../snapshot.ts'
import type { CasKvTable } from '../kv-table.ts'
import {
  FINDING_LEDGER_KINDS, LEDGER_ONLY_FINDING_TYPES, isRuleFindingFor, isRuleShaped, isScopeLabel, kindOf, ledgerKindOf, type BaselineTarget, type Finding, type FindingLedgerKind, type PendingDecision, type ScanCacheEntry,
} from '../governance/schema.ts'
import { runRuleScan, buildMalformedFindings } from '../governance/rule-scan.ts'
import {
  buildSemanticPrompt, idsToNames, isAbort, isSemanticAdmitted, planSemanticBatches, scanBatch, SEMANTIC_PROMPT_VERSION,
  type SemanticFailure, type SemanticLlm,
} from '../governance/semantic-scan.ts'
import {
  batchKey, batchMembers, carriedFindings, checkContext, checkedTogether, closingRow, coverageOf, crossWsRows, findingsRows, instructionState, isBatchValid,
  isCompletionRow, isHit, memberCopyKey, memberIdOf, memberScanFingerprints, missedRules, modelContext, publishedFindings, REFRESH_AFTER_MS, resolveTokenCap, roundOf, rowRules, semanticKeyPrefix, CROSS_WS_ROUND,
  type BatchMember, type ClosingRow, type CrossWsRow, type FindingsRow, type RowConclusion, type RunStop,
} from '../governance/checkup-plan.ts'
import { fitsCheckupBatch, packCheckupRound, planCheckupRun, type CheckupBatch } from '../governance/checkup-batches.ts'
import { checkupCandidates, prepareCheckupPairs, type CandidateInput, type CheckupCandidate } from '../governance/checkup-candidates.ts'
import { currentRuleDigests, evidenceOf, hitResults, ruleKey, rulesToCarry, type Evidence, type EvidenceInput } from '../governance/checkup-evidence.ts'
import { compatRules, hasMissedRules, prepareRoundRules, rulePrompt, type BatchRules } from '../governance/rule-routing.ts'
import type { CheckupCache, RuleExceptionRow } from '../storage/checkup-cache.ts'
import { exceptionRows, exceptionSourceOf, ruleState } from '../governance/rule-exceptions.ts'
import { isModelUnavailableCode } from '../governance/host-llm.ts'
import {
  cacheInstructions, isFileClearable, isFileGone, isRuleReadComplete, isRuleVerifiable, sourceOf, type InstructionFiles, type ReadInstructions,
} from '../governance/instructions.ts'
import type { ContextHost } from '../capabilities/caller-identity.ts'
import type { ModelSource } from '../capabilities/models.ts'
import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import { checkupKey, isCoverageClear, isFullyCovered, uncheckedCount, type CheckupCause, type CheckupCoverage } from '../base/shapes.ts'
import { copyAt, scoreScope, scopeView, validateScopePaths, crossScopeConflicts, checkupRowBase, coverageText, ignoredNote, findingFingerprints, GLOBAL_CACHE_KEY, TIER_LABEL } from '../governance/scope-health.ts'
import { applyIgnores, type AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import { dropMisreportedSecrets, type PendingHoldStore } from '../governance/pending-holds.ts'
import type { CheckupRecordStore } from '../governance/checkup-records.ts'
import { prereadScopes, listingNotes, requestedProjects, checkupScanWorkspaces, isScopeUnread as isScopeUnreadIn, renderDirectoryNotes, uniqueNotes } from './scope-preread.ts'
import type { DirectoryNote, WorkspaceDirListing } from '../storage/table.ts'
import { isWorkspaceGone, type ProjectGoneCheck } from '../storage/project-folder.ts'
import { buildCrossWsPrompt, runCrossWsScan, findEntityDuplicates, summaryLine, CROSS_WS_PROMPT_VERSION, type CrossWsDuplicate } from '../governance/cross-ws.ts'
import { decisionWorkspaces, decisionWorkspacesNote, locateCopy, locateCopyChecked, locateCopyEvidence, readCopyEvidenceForDeletion, readScopeEvidence, workspaceLabel } from './workspace-gate.ts'
import { syncGlobalDefaults } from './global-defaults.ts'
import { ledgerLabel, scopeCacheKey, scopeKey, scopeOfLedger, scopeOfMemory, GLOBAL_SCOPE_KEY, type Scope } from '../scope.ts'
import { createFindingSourceCheck, type FindingSourceDeps } from './finding-sources.ts'
import {
  findPremiseChanges, isReachableFrom, premiseChangeFingerprint, premiseCopies, premiseState, type CopyEvidence, type PremiseFixedReason,
} from '../governance/premise-check.ts'
import { premiseDigest } from '../links.ts'
import { injectionText } from '../index-line.ts'
import { checkupDuty, pairOwner, readCheckupDuties, dreamsScopeStatus, dreamsCoverageText, DREAMS_DEFAULTS, type DreamsConfig } from '../governance/dreams-gate.ts'
import type { DreamsStore } from '../governance/dreams-records.ts'
import type { VectorLayer } from '../vector/lifecycle.ts'

export interface ScanToolDeps {
  /** 多批轮只读本地近邻，整轮能装下时不访问向量库。 */
  vectors?: Pick<VectorLayer, 'isEnabled' | 'neighbors'>
  dreams?: Pick<DreamsStore, 'read'>
  dreamsConfig?: () => DreamsConfig
  store: MemoryStore
  registry: TypeRegistry
  decisions: PendingDecisionsStore
  /** 语义缓存：按开始时间「不回退」写，开始得早、结束得晚的扫描盖不掉更新的结果。 */
  cache: CasKvTable<ScanCacheEntry>
  /** 建议忽略表：被用户忽略的建议不列为发现、不扣分（与记忆页同口径）。缺省按没有忽略算。 */
  ignores?: Pick<AdviceIgnoreStore, 'list'>
  /** 搁置表：用户确认过误报的密钥不列为发现、不扣分（与记忆页同口径）。缺省按没有记录算。 */
  holds?: Pick<PendingHoldStore, 'list'>
  /** 体检记录表：一次体检全部写完后给覆盖到的范围写完成记录（提交点）。缺省不写。 */
  checkups?: Pick<CheckupRecordStore, 'list' | 'complete' | 'recordContinue'>
  /** 按作用域取指令文件（AGENTS.md / CLAUDE.md）：垂直冲突对照它，项目记忆对它所在项目的，全局记忆对全局层。一次扫描内每个作用域只读一次。 */
  instructions: ReadInstructions
  /** 宿主会话，都按触发调用的会话取：llmOf 按调用解析——provider/model 只能从触发调用的 agent 拿到，插件加载时不存在，
   *  null = 拿不到 LLM（语义层跳过并说明）；contextOf 给当前会话的 workspace（默认口径"当前项目"的来源）。 */
  host: ContextHost<{ workspacePath: string | undefined }> & Pick<ModelSource, 'llmOf'>
  /** 体检结果库：内容检查按批存的结论和例外表（见 storage/checkup-cache.ts）。缺省按库里什么都没有处理，每次整批重查，例外表不同步。 */
  checkupCache?: Pick<CheckupCache, 'readRound' | 'write' | 'markRecheck' | 'prune' | 'dropRound' | 'rounds' | 'retryOpen' | 'exceptionWorkspaces' | 'replaceExceptions' | 'putException' | 'readAllExceptions'>
  /** 一次体检内容检查的 token 上限（配置 governance.scan.tokenCap，每次现读）；缺省或不是正的有限数用默认值。 */
  tokenCap?: () => unknown
  /** 提交之后的步骤出错、上限配置不对时记日志；缺省用 console。 */
  log?: MemoryLogger
  now?: () => number
  /**
   * 横向疑似矛盾报出之前回查两边出处用（见 finding-sources.ts）。缺省不回查：发现照模型原样挂账，不带回查标记。
   */
  sources?: FindingSourceDeps
  /**
   * 沿关联发复查信号的实验开关（配置 governance.relatedRecheck，每次现读）。给了且为假时，这次体检提交之后删掉账本里
   * 沿关联发的、还没结清的条目（见 tools/related-recheck.ts 的 dropRelatedRechecks）。不给时不碰这些条目。
   */
  isRelatedRecheckEnabled?: () => boolean
  /** 项目是不是真的删掉了：全库体检收尾按它清跟着项目走的数据。缺省不看工作区对照。 */
  isProjectGone?: ProjectGoneCheck
  /** 显式给的范围不是已知的项目键时，问这个文件夹上现在是哪个项目；缺省按给的值用。 */
  projectAt?: ProjectAttributor['projectAt']
}

/** 扫描核心的依赖：工具依赖去掉宿主会话和认范围用的（模型、当前项目、要查的项目由调用方解析好传进 ScanInput）。 */
export type ScanCoreDeps = Omit<ScanToolDeps, 'host' | 'projectAt'>

export interface ScanArgs {
  /** 缺省=当前 workspace；'all'=全库体检（调用前须经 ask_user_question 确认范围）；其余是项目键，填项目里的文件夹也认得。 */
  scope?: string
  /** 用户勾选的体检范围（项目键，写法同 scope）；给出时忽略 scope。 */
  scopes?: string[]
  layers?: 'rule' | 'semantic' | 'full'
}

/** 不来自工具参数的调用方式：谁发起的（写进完成记录），以及「只查全局」。缺省是 agent 调 memory_scan。 */
export interface ScanRun {
  by?: CheckupInitiator
  /** 只查全局：只读写全局记忆，只写全局的缓存与完成记录；给出时忽略 scope / scopes。 */
  isGlobalOnly?: boolean
  /**
   * 全库体检每扫完一个作用域，交出它自己的说明：指令文件取不到或被截断、它的语义层分批 / 没做成等。
   * 只关乎整次的（跨项目重复没做成）不在里面，只在结果的 notes 里。
   */
  onScopeNotes?: (scope: Scope, notes: readonly ScanNote[]) => void
  /** 提交点之后调用：至少一个范围提交成了（只有规则层的范围没有要提交的，算提交了）。之后再被取消，体检已经算做完。 */
  onCommitted?: () => void
}

export interface SingleScanResult {
  kind: 'single'
  layer: 'workspace' | 'global'
  workspacePath?: string
  findings: Finding[]
  pendingDecisions: {
    created: number
    existing: number
    /** kind：不是冲突的那几种发现（漏记的变化、例外、依据已变、跨项目重复）才带，冲突不带。 */
    items: Array<{ id: string; kind?: Exclude<FindingLedgerKind, 'conflict'> | 'important-pending'; memoryIds: string[]; workspaces: string[]; summary: string; isNew: boolean }>
  }
  stats: { scanned: number; clean: number; issues: number; byType: Record<string, number> }
  /** 用户在记忆页忽略、这次没有列出的建议条数。 */
  ignoredCount: number
  /** global 提升候选：模型存时标了 globalCandidate 的 workspace 记忆，待用户确认后 memory_promote。 */
  promoteCandidates: { items: Array<{ id: string; summary: string }>; more: number }
  semanticCachedAt: number | null
  notes: ScanNote[]
  /** 本次读取的目录级说明：缺标记 / 不可读目录、含保留键的文件、同 id 副本。 */
  directoryNotes: DirectoryNote[]
  message: string
  /** 语义层分了批时的批数（与说明码 semantic-batched 同时出现），不分批时缺省。 */
  semanticBatches?: number
  /** 宿主流 usage 块报的实际用量合计（含重试）；宿主一次都没报时缺省。只给界面，不写进给模型看的文字。 */
  usageTokens?: number
  /** 跑了内容检查的轮：覆盖和收尾表的那一行。没跑内容检查（layers=rule、拿不到模型、范围没有自己的记忆）时没有这一项。 */
  rounds?: ScanRoundResult[]
}

export interface CheckupScanResult {
  kind: 'checkup'
  rows: Array<{
    layer: 'workspace' | 'global'
    workspacePath?: string
    totalMemories: number
    score: number
    tier: 'green' | 'amber' | 'red'
    gate: { secret: boolean }
    issues: number
    issueSummary: string
    /** 用户忽略、没有计分的建议条数。 */
    ignoredCount: number
    /** 这个范围的内容检查覆盖：这次跑了内容检查的取这次的，否则取上次体检的；都没有（上一个发布版写的、没有自己的记忆）时没有。 */
    coverage?: CheckupCoverage
    /** coverage 是上次体检的（这次这个范围没跑内容检查，比如 layers=rule）：文字写明「上次」。 */
    isCoverageFromLastCheckup?: true
  }>
  pendingDecisions: {
    created: number
    existing: number
    /** kind：不是冲突的那几种发现（漏记的变化、例外、依据已变、跨项目重复）才带，冲突不带。 */
    items: Array<{ id: string; kind?: Exclude<FindingLedgerKind, 'conflict'> | 'important-pending'; memoryIds: string[]; workspaces: string[]; summary: string; isNew: boolean }>
  }
  /** 同一条 global 记忆与 ≥2 个 workspace 的待决冲突：被多数项目反对，优先裁定。 */
  crossLayerConflicts: Array<{ globalId: string; workspaces: string[]; decisionIds: string[] }>
  promoteCandidates: { total: number; byWorkspace: Array<{ workspacePath: string; items: Array<{ id: string; summary: string }> }> }
  /** 跨项目重复主题（global 缺口）：语义层主力，LLM 不可用时实体聚类保底（疑似级）。 */
  duplicates: { items: CrossWsDuplicate[]; via: 'semantic' | 'entity' | 'none' }
  notes: ScanNote[]
  /** 全库目录级说明：缺标记 / 不可读 / 只剩归档的目录、含保留键的文件、同 id 副本（含跨项目副本）。 */
  directoryNotes: DirectoryNote[]
  message: string
  /** 分了批的各作用域批数之和（与说明码 semantic-batched 同时出现），没有作用域分批时缺省。 */
  semanticBatches?: number
  /** 宿主流 usage 块报的实际用量合计（各作用域的语义检查、跨项目重复检查，含重试）；宿主一次都没报时缺省。只给界面。 */
  usageTokens?: number
  /** 跨项目重复这次没比（排不进这次的 token 上限，或前面的内容检查停下了），下次体检再比。 */
  isCrossWsSkipped?: true
  /** 跑了内容检查的轮：覆盖和收尾表的那一行（同 SingleScanResult.rounds）。 */
  rounds?: ScanRoundResult[]
}

/** scope/scopes 里出现无法识别的 workspace 时快速失败——静默扫错作用域比报错危险得多。 */
export interface ScanErrorResult {
  kind: 'error'
  message: string
}

export type ScanToolResult = SingleScanResult | CheckupScanResult | ScanErrorResult

/** 收掉依据已变时日志里写的依据：按哪一种情形判的已修好。 */
const PREMISE_FIXED_TEXT: Record<PremiseFixedReason, string> = {
  removed: '决定已去掉这条前提',
  matched: '决定记下的摘要和前提现在的对上了',
  gone: '前提在原作用域已彻底删除',
  inactive: '前提已不在用',
}

/** 提升候选一次最多列这些，其余折叠——不让治理报告被候选淹没。 */
const PROMOTE_LIMIT = 5
/** 一次没查完的体检约多久之后接着查（到上限停下、这次没轮到）。 */
const CONTINUE_AFTER_MS = 86_400_000

/** 待处理发现种类在结果里的写法：中文叫法带上 memory_confirm 说明里用的代码，模型不用自己对照。 */
const PENDING_KIND_LABEL: Record<FindingLedgerKind | 'important-pending', string> = {
  'conflict': '矛盾，conflict',
  'missed-change': '漏记的变化，missed-change',
  'exception': '例外，exception',
  'premise-changed': '依据已变，premise-changed',
  'cross-duplicate': '跨项目重复，cross-duplicate',
  'important-pending': '重要、等你定，important-pending',
  'rule-conflict': '和指令文件里的规则矛盾，rule-conflict',
  'rule-exception': '指令文件里规则的例外，rule-exception',
}

/** 把扫描结果渲染成给模型看的一段文本。纯函数。 */
export function renderScanResult(result: ScanToolResult): string {
  if (result.kind === 'error') return result.message
  if (result.kind === 'checkup') {
    const lines = [result.message]
    for (const row of result.rows) {
      const name = row.layer === 'global' ? 'global' : row.workspacePath!
      const gateNote = row.gate.secret ? '｜⚠️ 检出密钥' : ''
      const coverage = row.coverage !== undefined ? `｜${coverageText(row.coverage, { isLastCheckup: row.isCoverageFromLastCheckup === true })}` : ''
      lines.push(`- ${name}：${Math.floor(row.score)}/100（${TIER_LABEL[row.tier]}）｜${row.totalMemories} 条｜${row.issueSummary}${gateNote}${coverage}`)
    }
    const ignored = ignoredNote(result.rows.reduce((n, row) => n + row.ignoredCount, 0))
    if (ignored !== undefined) lines.push(ignored)
    for (const c of result.crossLayerConflicts) {
      lines.push(`⚠️ 跨层冲突：global ${c.globalId} 与 ${c.workspaces.length} 个项目存在待决冲突（${c.workspaces.join('、')}）——被多数项目反对的全局规则建议优先裁定（memory_confirm resolve：${c.decisionIds.join('、')}）`)
    }
    if (result.pendingDecisions.items.length > 0) {
      lines.push('待处理发现（用 memory_confirm resolve 裁决，需 decisionId）：')
      for (const item of result.pendingDecisions.items) {
        lines.push(`- [${item.id}]（${PENDING_KIND_LABEL[item.kind ?? 'conflict']}）${item.summary}${decisionWorkspacesNote(item.workspaces)}`)
      }
    }
    if (result.promoteCandidates.total > 0) {
      lines.push(`建议提升全局（共 ${result.promoteCandidates.total} 条，需用户确认后 memory_promote；用户拒绝的用 dismiss 清除标记）：`)
      for (const ws of result.promoteCandidates.byWorkspace) {
        for (const c of ws.items) lines.push(`- [${c.id}] ${c.summary}（${ws.workspacePath}）`)
      }
    }
    if (result.duplicates.items.length > 0) {
      const via = result.duplicates.via === 'entity' ? '（实体聚类保底，疑似级线索）' : ''
      lines.push(`global 缺口${via}——多个项目重复记录、global 缺位的主题：`)
      for (const d of result.duplicates.items) {
        lines.push(`- ${d.topic}（${d.workspaces.join('、')}）：${d.suggestion}`)
      }
      lines.push('确认确属通用后，可提炼一条 global 记忆经用户确认提升。')
    }
    if (result.isCrossWsSkipped === true) lines.push('跨项目重复这次没比，下次体检再比。')
    if (result.notes.length > 0) lines.push(`（${result.notes.map(n => n.text).join('；')}）`)
    lines.push(...renderDirectoryNotes(result.directoryNotes))
    return lines.join('\n')
  }

  const lines = [result.message]
  for (const r of result.rounds ?? []) lines.push(coverageText(r.coverage))
  for (const f of result.findings) {
    lines.push(`- [${f.severity}] ${f.type} ${f.memoryIds.join('+')}：${f.summary} → ${f.suggestedAction}`)
  }
  const ignored = ignoredNote(result.ignoredCount)
  if (ignored !== undefined) lines.push(ignored)
  // 证据下钻提示：治理裁决是高赌注不可逆动作，下钻引导不低于 strict
  if (result.findings.some(f => f.type === 'expired')) {
    lines.push('过期候选可先用 memory_source 回查出处，向用户复述当时语境，再决定 refresh 还是 forget。')
  }
  if (result.pendingDecisions.items.length > 0) {
    lines.push('待处理发现（用 memory_confirm resolve 裁决，需 decisionId）：')
    for (const item of result.pendingDecisions.items) {
      lines.push(`- [${item.id}]（${PENDING_KIND_LABEL[item.kind ?? 'conflict']}）${item.summary}${decisionWorkspacesNote(item.workspaces)}`)
    }
    lines.push('裁决前可用 memory_source 回查双方记忆的原始出处（当时谁说的、什么语境）；与 AGENTS.md 基线的垂直冲突请核对当前基线内容，不必回查旧会话。')
  }
  if (result.promoteCandidates.items.length > 0) {
    lines.push('建议提升全局（模型标记，需用户确认后用 memory_promote 提升；用户拒绝的用 dismiss 清除标记）：')
    for (const c of result.promoteCandidates.items) {
      lines.push(`- [${c.id}] ${c.summary}`)
    }
    if (result.promoteCandidates.more > 0) lines.push(`  …另有 ${result.promoteCandidates.more} 条提升候选未列出`)
    lines.push('提升前可用 memory_source 回查候选的出生语境，确认当时确实是跨项目通用的表述、不是项目绑定的顺口一句。')
  }
  lines.push(...renderDirectoryNotes(result.directoryNotes))
  return lines.join('\n')
}

/**
 * 扫描过程的说明条目：code 稳定供程序判断，text 给人/模型看。
 * semantic-failed、model-unavailable 带 cause：没做成的原因（宿主错误码一路带到这里），自动体检据它记失败或「模型用不了」。
 */
export type ScanNote = CodedNote<ScanNoteCode> & { cause?: CheckupCause }

/** 一轮里的一批：成员、这一批的规则条（发出、解析、命中、清账、覆盖都用它）、键、发给模型的估算 token、命中的那一行，以及这次发了没有、查出的发现。 */
type RoundBatch = CheckupBatch & {
  members: BatchMember[]
  rules: BatchRules
  key: string
  cost: number
  hit: FindingsRow | undefined
  sent?: 'ok' | 'failed'
  written?: FindingsRow
}

/** 一轮内容检查（一个范围）：查前定好的输入和这次的结果。 */
interface SemanticRound {
  scope: Scope
  round: string
  isReadComplete: boolean
  files: InstructionFiles
  total: number
  globalTotal?: number
  batches: RoundBatch[]
  sentCount: number
  /** 多批轮按成员指纹判断，单批轮只认整批键。 */
  related?: { evidence: EvidenceInput; candidates: CheckupCandidate[]; delegated: ReadonlySet<string> }
  /** 库里这一轮过了结构校验的行；库这次读不了为 undefined。 */
  history: FindingsRow[] | undefined
  recheckBefore: number
  /** 这一轮的规则条按记忆挑着带（路由）；整轮全带时为 false。 */
  isRouted: boolean
  /** 过了准入的记忆现在的扫描指纹，按副本身份。 */
  current: ReadonlyMap<string, string>
  /** 这一轮没查成的那一批的原因。 */
  failure?: SemanticFailure
  /** 这次有一批的结论写不进库（结论留在内存里照常用）：全覆盖也不清库，免得删掉还要沿用的旧行。 */
  isDbWriteFailed?: boolean
}

/** 一轮的提交状态：提交之后的步骤（清库、清对规则条的条目、报已提交）只看它。 */
interface RoundCommit {
  /** 挂账、写视图都没出错（提交点）。 */
  isCommitted: boolean
  /** 这次查成的批都写进了库。 */
  isDbWritten: boolean
  /**
   * 视图没写成：别处开始得更晚的扫描已经发布了。这一轮读到的内容更旧，不据它清库、清对规则条的条目。
   * 体检记录里的状态不看它，写的时候在写锁里另行核对视图（governance/checkup-records.ts）。
   */
  isSuperseded: boolean
  /** 清库时保留仍在证明本轮检查或现行发现的行。 */
  keep: Set<string>
  /** 多批轮清账要核对历史行里当时带出的规则。 */
  checked: Evidence | undefined
}

/**
 * 一轮内容检查做完之后：覆盖和收尾表的那一行（界面手动体检、自动体检据它收尾）。
 * cause：这一轮没做成的原因——模型用不了、有批没做成（这一轮自己的，或整次停在别的轮的那一批）、提交前的存储步骤出错（kind 为 error）。
 */
export interface ScanRoundResult {
  scope: Scope
  coverage: CheckupCoverage
  closing: ClosingRow
  cause?: CheckupCause
}

/** 一个作用域的规则检查和说明（不跑内容检查的作用域只有这些）。 */
interface RoundLedger {
  findings: Finding[]
  decisionItems: Array<{ id: string; kind?: Exclude<FindingLedgerKind, 'conflict'> | 'important-pending'; memoryIds: string[]; workspaces: string[]; summary: string; isNew: boolean }>
  created: number
  existing: number
  settled: number
  /** 这一轮挂账时跳过的对规则条的配对（verticalPairKey）：复核不成立、认领撞上、身份不明的。这一轮不据任何证据清它们。 */
  skippedPairs: Set<string>
}

/** 提示词里写明的检查对象：项目这一轮写它的路径，全局不写。 */
function projectOf(scope: Scope): string | undefined {
  return scope.kind === 'workspace' ? scope.workspacePath : undefined
}

/** 一轮的输入：过了准入的可见记忆，按治理优先级 + 新近度排（一批装得下时就按这个顺序发）。 */
function orderForPrompt(records: readonly MemoryRecord[], registry: TypeRegistry): MemoryRecord[] {
  const priorityOrder = { high: 0, medium: 1, low: 2 } as const
  return [...records].sort((a, b) =>
    priorityOrder[registry.get(a.type).governancePriority] - priorityOrder[registry.get(b.type).governancePriority]
    || b.updatedAt - a.updatedAt)
}

interface RoundInput {
  scope: Scope
  records: readonly MemoryRecord[]
  isReadComplete: boolean
  llm: SemanticLlm
  instructions: ReadInstructions
  registry: TypeRegistry
  resultsDb: ScanCoreDeps['checkupCache']
  recheckAt?: number
  ledger: readonly PendingDecision[] | undefined
  log: MemoryLogger
  now: number
  store: MemoryStore
  vectors: ScanCoreDeps['vectors']
  signal?: AbortSignal
  termCache: CandidateInput['termCache']
  hasGlobalRound: boolean
}

// 只认本轮当前提示词版本的行。对规则条的发现在这一轮配不成一格时，整行按解析不了处理。
async function readRound(input: RoundInput) {
  const { scope, records } = input
  const files = await input.instructions(scope)
  const read = input.resultsDb?.readRound(roundOf(scope))
  const prefix = semanticKeyPrefix(SEMANTIC_PROMPT_VERSION)
  const history = read === undefined ? undefined
    : findingsRows(read.rows).filter(row => row.key.startsWith(prefix) && row.result.findings.every(f => isRuleFindingFor(f, scope)))
  const recheckBefore = Math.max(read?.recheckBefore ?? 0, input.recheckAt ?? 0)
  const current = new Map(records.map(r => [memberCopyKey(r), scanLineFingerprint(r)]))
  const routing = {
    files, scope, current, entries: input.ledger, history: history?.map(row => ({ members: row.members, result: row.result.findings })),
    isRouteAllowed: input.recheckAt === undefined && recheckBefore === 0,
    selected: new Map<MemoryRecord, Map<string, number>>(),
  }
  return { history, recheckBefore, current, files, routing }
}

type RoundData = Awaited<ReturnType<typeof readRound>>

function roundEvidence(input: RoundInput, data: RoundData): EvidenceInput {
  const { current, history, files, recheckBefore, routing } = data
  const evidence = {
    rows: history ?? [], current, recheckBefore, model: modelContext(SEMANTIC_PROMPT_VERSION, input.llm),
    rules: currentRuleDigests(files), carry: rulesToCarry({ ...routing, records: input.records }),
  }
  // 有水位时先按全带核对。即使批的成员变了，水位之后逐条查过也能恢复路由。
  if (input.recheckAt === undefined && recheckBefore > 0) {
    const checked = evidenceOf(evidence)
    if ([...current.keys()].every(copy => checked.selfChecked(copy))) {
      routing.isRouteAllowed = true
      evidence.carry = rulesToCarry({ ...routing, records: input.records })
    }
  }
  return evidence
}

// 全局记忆只把自身检查交出去，项目轮仍保留副本参与跨层比较。
// 单项目体检没有全局轮，按全局自己的规则、有效行和水位判断；这次全部重查时，重查时刻让全局的旧行一律不算，全局记忆照常在项目轮查。
async function delegatedCopies(input: RoundInput, evidence: EvidenceInput) {
  const delegated = new Set<string>()
  if (input.scope.kind === 'global') return delegated
  const records = input.records.filter(r => r.scope === 'global')
  for (const r of records) {
    const copy = memberCopyKey(r)
    if (evidence.carry.get(copy)!.fit.length === 0) delegated.add(copy)
  }
  if (!input.hasGlobalRound && delegated.size) {
    const global: RoundInput = { ...input, scope: { kind: 'global' }, records }
    const checked = evidenceOf(roundEvidence(global, await readRound(global)))
    for (const copy of delegated) if (!checked.selfChecked(copy)) delegated.delete(copy)
  }
  return delegated
}

function pendingPairs(entries: readonly PendingDecision[]) {
  const pairs: Array<[string, string]> = []
  for (const entry of entries) {
    if (entry.settled || entry.memoryIds.length !== 2) continue
    const copies = entryCopies(entry)
    if (copies.kind !== 'copies') continue
    const [a, b] = copies.members.map(m => copyKey({ scopeKey: m.label, memoryId: m.memoryId }))
    pairs.push([a, b])
  }
  return pairs
}

// 旧发现的两端即使改过也要重比。按行里的副本身份认，不把同名的另一份带进来。
function findingPairs(rows: readonly FindingsRow[]) {
  const pairs: Array<[string, string]> = []
  for (const row of rows) {
    const copies = new Map(row.members.map(([copy]) => [memberIdOf(copy), copy]))
    for (const f of row.result.findings) {
      if (f.memoryIds.length === 2) pairs.push([copies.get(f.memoryIds[0])!, copies.get(f.memoryIds[1])!])
    }
  }
  return pairs
}

/** 整轮装得下时按原顺序、整批键查库。多批轮先按证据组批，再按各批的实际成员配规则。 */
async function prepareRound(input: RoundInput): Promise<SemanticRound> {
  const { scope, records, now } = input
  const round = roundOf(scope)
  const data = await readRound(input)
  const { history, recheckBefore, current, files, routing } = data
  const prefix = semanticKeyPrefix(SEMANTIC_PROMPT_VERSION)
  const rows = new Map(history?.map(row => [row.key, row]))
  const batchOf = (batch: CheckupBatch, rules: BatchRules): RoundBatch => {
    const members = batchMembers(batch.records)
    const key = prefix + batchKey(checkContext(SEMANTIC_PROMPT_VERSION, input.llm, instructionState(rules)), members)
    const prompt = buildSemanticPrompt(batch.records, rulePrompt(rules), projectOf(scope))
    const row = rows.get(key)
    return {
      ...batch, members, rules, key,
      cost: estimateTokens(prompt.system) + estimateTokens(prompt.user),
      hit: isHit(row, { key, members }, recheckBefore) ? row : undefined,
    }
  }
  let planned: CheckupBatch[]
  let related: SemanticRound['related']
  if (fitsCheckupBatch(records)) {
    planned = planSemanticBatches(orderForPrompt(records, input.registry)).map(records => ({ records, kind: 'required' }))
    if (input.recheckAt === undefined && recheckBefore > 0) {
      routing.isRouteAllowed = planned.every(b => batchOf(b, compatRules(files)).hit !== undefined)
    }
  } else {
    const evidence = roundEvidence(input, data)
    const delegated = await delegatedCopies(input, evidence)
    const checked = evidenceOf(evidence)
    const selection = {
      scope, records, pending: pendingPairs(input.ledger ?? []), findings: findingPairs(checked.valid),
      index: await input.store.readIndex(scope) ?? { entry: '', pages: {} }, termCache: input.termCache,
    }
    const pairs = prepareCheckupPairs(selection)
    const neighbors = input.vectors?.isEnabled ? await pairs.neighbors(input.vectors, input.signal) : undefined
    const candidates = checkupCandidates({ ...selection, neighbors }, pairs)
    related = { evidence, candidates, delegated }
    planned = packCheckupRound({ records, candidates, evidence: checked, delegated, now })
  }
  const routed = prepareRoundRules({ ...routing, batches: planned.map(b => b.records) })
  if (routed.fallback === 'required-unknown' || routed.fallback === 'error') {
    input.log.warn(`[plastic-memory] ${logLine(round)} 的规则条这次全带：${routed.fallback === 'error' ? '挑选规则时出错' : '账本或体检结果库读不全，算不出必带的规则'}`, routed.error)
  }
  const batches = planned.map((b, i) => batchOf(b, routed.batches[i]!))
  const globalTotal = scope.kind === 'workspace' ? records.filter(r => r.scope === 'global').length : undefined
  return {
    scope, round, isReadComplete: input.isReadComplete, files, related,
    total: records.length, ...(globalTotal !== undefined ? { globalTotal } : {}),
    batches, sentCount: 0, history, recheckBefore, current, isRouted: routed.fallback === undefined,
  }
}

/** 跨项目比较这次的输入、键、估算和命中的那一行。 */
interface CrossWsCheck {
  byWorkspace: ReadonlyMap<string, MemoryRecord[]>
  global: MemoryRecord[]
  members: BatchMember[]
  key: string
  cost: number
  hit: CrossWsRow | undefined
  recheckBefore: number
}

/**
 * 查前定好跨项目比较：输入是过了语义检查准入的各项目自己的记忆和全局记忆；
 * 键 = 提示词版本 + 模型标识 + 各项目和全局的摘要指纹（每个范围一份，不含指令文件）。
 */
function prepareCrossWs(
  byWorkspace: ReadonlyMap<string, readonly MemoryRecord[]>,
  globalRecords: readonly MemoryRecord[],
  llm: SemanticLlm,
  now: number,
  resultsDb: ScanCoreDeps['checkupCache'],
  recheckAt = 0,
): CrossWsCheck {
  const admitted = new Map([...byWorkspace].map(([ws, records]) => [ws, records.filter(r => isSemanticAdmitted(r, now))]))
  const global = globalRecords.filter(r => isSemanticAdmitted(r, now))
  const digest = (records: readonly MemoryRecord[]) => batchKey('', records.map((r): BatchMember => [memberCopyKey(r), summaryLine(r)]))
  const members = [...[...admitted].map(([ws, records]): BatchMember => [ws, digest(records)]), [GLOBAL_SCOPE_KEY, digest(global)] as const]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const key = batchKey(checkContext(CROSS_WS_PROMPT_VERSION, llm, null), members)
  const prompt = buildCrossWsPrompt(admitted, global)
  const read = resultsDb?.readRound(CROSS_WS_ROUND)
  const recheckBefore = Math.max(read?.recheckBefore ?? 0, recheckAt)
  const rows = crossWsRows(read?.rows ?? [])
  // 只认最近比过的那一行：有读不出的文件时旧行不清，恢复之后键又对上的可能是较早的结论。行里分不出是哪条记忆的结论，不能像普通轮那样逐条取新的
  const row = rows.find(r => r.key === key && !rows.some(newer => newer.checkedAt > r.checkedAt))
  return {
    byWorkspace: admitted, global, members, key,
    cost: estimateTokens(prompt.system) + estimateTokens(prompt.user),
    hit: isHit(row, { key, members }, recheckBefore) ? row : undefined, recheckBefore,
  }
}

/**
 * 指令文件状态 → 覆盖里的写法：有读不出的文件、或任何一批有没带上的规则（装不下的必带、入选或全带时的可外发规则），就是只查了一部分。
 * 路由本身不带没入选的规则，不算只查了一部分。
 */
function baselineOf(round: SemanticRound, checked: Evidence | undefined): CheckupCoverage['baseline'] {
  const { files, batches, related } = round
  if (files.kind !== 'found') return files.kind
  if (!isRuleReadComplete(files)) return 'truncated'
  if (!related) return batches.some(b => hasMissedRules(b.rules)) ? 'truncated' : 'read'
  if (!round.isRouted) return hasMissedRules(compatRules(files)) ? 'truncated' : 'read'
  // 只看这条记忆应带的规则。历史行里同批其他成员被挤掉的规则不影响它。
  for (const [copy, carry] of related.evidence.carry) {
    if (carry.due.length > carry.fit.length) return 'truncated'
    const missed = checked!.selfChecked(copy)?.result.missed
    if (!missed?.length) continue
    const due = new Set(carry.due.map(ruleKey))
    if (missed.some(r => due.has(ruleKey(r)))) return 'truncated'
  }
  return 'read'
}

// 整轮一批只认整批命中，命中的行之后又单独查过的记忆以更新的为准。多批轮把这次成功的行和历史行一起核对，写库失败也用内存中的结论。
function roundResults(round: SemanticRound) {
  const { batches, related } = round
  if (!related) {
    const keys = new Set(batches.map(b => b.key))
    const missingSelf = new Map(batches.filter(b => !isBatchValid(b)).flatMap(b => b.members))
    const used = batches.flatMap(b => b.hit && !b.written ? [b.hit] : [])
    const { history = [], current, recheckBefore } = round
    const keep = new Set(keys)
    const valid = batches.filter(isBatchValid).map((b) => {
      if (b.written) return b.written.result.findings
      const known = hitResults({ hit: b.hit!, rows: history, current, recheckBefore, rules: currentRuleDigests(round.files) })
      for (const key of known.keep) keep.add(key)
      return known.findings
    })
    return { missingSelf, unresolved: new Set(missingSelf.keys()), used, valid, keys, keep }
  }
  const written = batches.flatMap(b => b.written ? [b.written] : [])
  // 同键写入会覆盖旧行，内存里的证据也只取新行。
  const replaced = new Set(written.map(row => row.key))
  const history = related.evidence.rows.filter(row => !replaced.has(row.key))
  const rows = [...written, ...history]
  const checked = evidenceOf({ ...related.evidence, rows })
  const missingSelf = new Map<string, string>()
  for (const [copy, fp] of round.current) {
    if (!related.delegated.has(copy) && !checked.selfChecked(copy)) missingSelf.set(copy, fp)
  }
  const unresolved = new Set(missingSelf.keys())
  const pairs = { total: related.candidates.length, pending: 0 }
  for (const p of related.candidates) {
    if (checked.pairChecked(p.left, p.right)) continue
    pairs.pending++
    if (p.isRequired) {
      unresolved.add(p.left)
      unresolved.add(p.right)
    }
  }
  const keys = new Set(checked.valid.map(row => row.key))
  const valid = checked.valid.length ? [checked.findings()] : []
  const keep = checked.rowsInUse({ pairs: related.candidates.map(p => [p.left, p.right] as const) })
  // 有些行只证明两条记忆比过，或者仍有现行发现，也算本次沿用的检查。
  const used = history.filter(row => keep.has(row.key))
  return { missingSelf, unresolved, used, valid, keys, keep, pairs, checked }
}

/**
 * 例外提示能不能直接记成已忽略的梦境开关那一半（挂账时交给 UpsertInput.canDismissOnArrival，在这一对的认领和写锁里调）。
 * 依次判：写锁此刻跨进程互斥（锁内现查：降级在第一次拿锁时才确定）；开关表读得全、也没有文件名和 id 对不上的条目；
 * 归属范围 owner 开着记忆梦境。都成立才回真。
 * 开关写入用同一把锁，锁内读到的是某一时刻的完整开关表；读不全、有对不上的条目、读取抛错都按不开。
 */
export function dreamsDismissal(deps: { store: Pick<MemoryStore, 'isExclusive'>; dreams: Pick<DreamsStore, 'read'> }, owner: Scope): () => Promise<boolean> {
  return async () => {
    if (!deps.store.isExclusive()) return false
    const state = await readCheckupDuties(deps.dreams)
    return state.hasMisnamedRecords !== true && checkupDuty(state, owner) === 'dreams'
  }
}

/**
 * conflict → 待决账本（不自动裁决）。用户裁决过两边都留、双方内容（对规则条的含规则号）都没变的，不挂账也不进返回的发现。
 * 返回挂账之后还留着的发现（挂账跳过的、裁决过的去掉）。没有规则目标的纵向发现不挂账（这一版只按规则条挂纵向条目）。
 * 带规则目标的：副本按 ruleFindingCopy 认，身份不明的不挂；锁内复核记忆副本的扫描指纹没变、现读这一轮的指令文件（不带缓存）目标规则仍核对得了，
 * 才挂。没挂成的（身份不明、复核不成立、认领撞上）记进 skippedPairs。
 * 接了梦境开关（deps.dreams）、成员所在的作用域这次都读全了（isReadCompleteFor）时，例外提示的归属范围开着记忆梦境就直接记成已忽略
 * （见 dreamsDismissal）：不进返回的发现、待处理清单和计数。
 * 归属：横向按写进 workspaces 的那两份预读记录（pairOwner），对规则条的按规则所在的格子（verticalOwner）。
 */
async function recordConflicts(
  deps: Pick<ScanCoreDeps, 'store' | 'decisions' | 'dreams'>,
  semantic: readonly Finding[],
  byId: ReadonlyMap<string, MemoryRecord>,
  scope: Scope,
  now: number,
  /** 现读这一轮的指令文件（不走这次扫描的缓存）：对规则条的入口复核拿它核对目标规则还在。 */
  readLayer: () => Promise<InstructionFiles>,
  /** 调用方叫停（见 ScanInput.shouldStop）：每条挂账之前查。 */
  shouldStop: () => boolean,
  /** 这次体检对一个作用域的记忆读全了没有（同体检覆盖的读全结论）：成员所在的作用域有没读全的，例外不直接记成已忽略。 */
  isReadCompleteFor: (scope: Scope) => boolean,
): Promise<RoundLedger> {
  const findings = [...semantic]
  let created = 0
  let existing = 0
  let settled = 0
  const decisionItems: RoundLedger['decisionItems'] = []
  const skippedPairs = new Set<string>()
  const drop = (f: Finding) => findings.splice(findings.indexOf(f), 1)
  // 成员按预读到的那份副本（作用域加 id）现读：同 id 在别的作用域还有一份时，读到的不是发现说的那一条。作用域算不出按没找到
  const prereadScope = (id: string): Scope | undefined => {
    const preread = byId.get(id)
    return preread === undefined ? undefined : scopeOfMemory(preread)
  }
  const readCopy = (id: string): Promise<MemoryRecord | undefined> => {
    const scope = prereadScope(id)
    return scope === undefined ? Promise.resolve(undefined) : locateCopy(deps.store, id, scope)
  }
  // 依据已变的入口复核和收账共用一个判定，证据按 id 定位副本给（挂账不删东西，不要求作用域读全）
  const readEvidence = (id: string): Promise<CopyEvidence> => {
    const scope = prereadScope(id)
    return scope === undefined ? Promise.resolve({ kind: 'unknown' }) : locateCopyEvidence(deps.store, scope, id)
  }
  for (const f of semantic) {
    if (!(FINDING_LEDGER_KINDS as readonly string[]).includes(f.type)) continue
    if (f.baselineRef !== undefined && f.baselineTarget === undefined) {
      drop(f)
      continue
    }
    const target = f.baselineTarget
    const kind = ledgerKindOf(f) as FindingLedgerKind
    const pairOf = (label: string) => verticalPairKey({ kind, memoryIds: f.memoryIds, workspaces: [label], baselineTarget: target! })
    const label = target === undefined ? undefined : ruleFindingCopy(f, scope, byId)
    if (target !== undefined && !isRuleShaped({ memoryIds: f.memoryIds, memoryScope: label, baselineRef: f.baselineRef, baselineTarget: target })) {
      // 身份不明，或结构不合格、写进账本后读不出（如项目或指令文件的路径不是绝对路径）：预读里实际那一份和发现声明的那一份都可能是它说的，两把键都保护，这一轮都不清
      const actual = byId.get(f.memoryIds[0]!)
      if (actual !== undefined) skippedPairs.add(pairOf(workspaceLabel(actual)))
      if (f.memoryScope !== undefined && isScopeLabel(f.memoryScope)) skippedPairs.add(pairOf(f.memoryScope))
      drop(f)
      continue
    }
    // 语义层跑的这几十秒里用户可能已经裁决（败方软删、条目 settled 记了快照）：按预读数据挂账会把那条裁决
    // 当成「败方回来了」反撤。挂账前重读成员，任一方已不是 active 就跳过这条发现。
    const live = await Promise.all(f.memoryIds.map(readCopy))
    if (shouldStop()) throw stopped()
    if (live.some(r => r === undefined || r.status !== 'active')) {
      if (label !== undefined) skippedPairs.add(pairOf(label))
      drop(f)
      continue
    }
    const members = f.memoryIds.map(id => byId.get(id))
    const fingerprint = f.type === 'premise-changed'
      ? premiseChangeFingerprint(f.memoryIds[0]!, f.memoryIds[1]!, premiseDigest(members[1]!))
      : members.every(m => m !== undefined)
      ? conflictFingerprint(members, target !== undefined ? [target.ruleId] : undefined)
      : undefined
    const scanned = f.type !== 'premise-changed' && members.every(m => m !== undefined) ? memberScanFingerprints(members as MemoryRecord[]) : undefined
    // 例外提示归哪个范围：成员都按上面重读通过的那份预读副本（同 workspaces）。成员所在的作用域这次读全了才可能直接忽略
    const dismissal = deps.dreams !== undefined && (kind === 'exception' || kind === 'rule-exception')
      && (members as MemoryRecord[]).every(m => { const at = scopeOfMemory(m); return at !== undefined && isReadCompleteFor(at) })
      ? dreamsDismissal({ store: deps.store, dreams: deps.dreams }, target === undefined ? pairOwner(members as [MemoryRecord, MemoryRecord]) : scopeOfLedger(verticalOwner(label!, target.layer)))
      : undefined
    // 入口复核（在这一对的认领和写锁里，和裁决互斥）：上面的预检和挂账之间、扫描开头到现在，用户可能改了记忆又做了裁决。
    // 依据对不上就丢掉这条旧发现、账本不动，留给下一次扫描按新内容查；否则按旧指纹挂账会把有效裁决当成过时的作废、重新挂出
    const recheck = f.type === 'premise-changed'
      ? async () => {
        if (shouldStop()) throw stopped()
        const [decision, premise] = await Promise.all([readEvidence(f.memoryIds[0]!), readEvidence(f.memoryIds[1]!)])
        // holds 时前提一定读到了（found）：再比一次和预读时的摘要，前提在这之间又改过的留给下一次扫描按新内容挂
        return premiseState(decision, premise, f.memoryIds[1]!).state === 'holds' && premise.kind === 'found' && premiseDigest(premise.record) === premiseDigest(members[1]!)
      }
      : async () => {
        if (shouldStop()) throw stopped()
        const current = await Promise.all(f.memoryIds.map(readCopy))
        if (!current.every(r => r?.status === 'active') || !isDeepStrictEqual(memberScanFingerprints(current as MemoryRecord[]), scanned)) return false
        // 对规则条的另一方是指令文件里那条规则：它没了（改了字、文件读不了、层取不到），旧发现不再成立
        return target === undefined || isRuleVerifiable(await readLayer(), target)
      }
    const r = await deps.decisions.upsert({
      memoryIds: f.memoryIds,
      ...(kind !== 'conflict' ? { kind } : {}),
      ...(f.type === 'missed-change' && f.current !== undefined ? { plan: { kind: 'as-versions' as const, current: f.current } } : {}),
      ...(f.sourceCheck !== undefined ? { sourceCheck: f.sourceCheck } : {}),
      ...(f.baselineRef !== undefined ? { baselineRef: f.baselineRef } : {}),
      ...(target !== undefined ? { baselineTarget: target } : {}),
      summary: f.summary,
      workspaces: label !== undefined ? [label] : f.memoryIds.map(id => workspaceLabel(byId.get(id))),
      ...(fingerprint !== undefined ? { fingerprint } : {}),
      ...(scanned !== undefined ? { memberScanFingerprints: scanned } : {}),
      recheck,
      ...(dismissal !== undefined ? { canDismissOnArrival: dismissal } : {}),
    }, now, readCopy)
    // 条目正被裁决、或刚被裁决（败方已删）：不挂账也不进返回的发现
    if (r.isSkipped) {
      if (label !== undefined) skippedPairs.add(pairOf(label))
      drop(f)
      continue
    }
    // 直接记成已忽略的例外：不出卡，也不算进任何计数
    if (r.isDismissedOnArrival) {
      drop(f)
      continue
    }
    if (r.settled) {
      // 「之前裁决过两条都留」的说明只数冲突
      if (kind === 'conflict' || kind === 'rule-conflict') settled++
      drop(f)
      continue
    }
    if (r.created) created++
    else existing++
    decisionItems.push({
      id: r.entry.id, ...(kindOf(r.entry) !== 'conflict' ? { kind: kindOf(r.entry) as Exclude<FindingLedgerKind, 'conflict'> | 'important-pending' } : {}), memoryIds: r.entry.memoryIds, workspaces: decisionWorkspaces(r.entry, id => byId.get(id)),
      summary: r.entry.summary, isNew: r.created,
    })
  }
  return { findings, decisionItems, created, existing, settled, skippedPairs }
}

/** 项目轮丢掉的纵向发现：全局记忆对全局层的（归全局轮查），和全局记忆的纵向冗余（对哪一层都丢）。 */
function isGlobalVertical(f: Finding): boolean {
  return f.baselineTarget !== undefined && f.memoryScope === GLOBAL_SCOPE_KEY && (f.type === 'redundancy' || f.baselineTarget.layer === GLOBAL_SCOPE_KEY)
}

/**
 * 一轮的清账：这一轮自己格子（verticalOwner 等于这一轮的范围）里未决的对规则条条目，条目记的那份记忆副本在这一轮的输入里、配对不在 skippedPairs 里，
 * 满足下面任一条才清：a 目标文件能当证据（isFileClearable）且规则条里没有这条规则；b 目标文件确实不在了（isFileGone）；
 * c 这份副本和目标规则在身份可靠的同一个有效批里一起发出过、冲突指纹或这份副本的扫描指纹和条目上的不一样（这一批看过、没再报）；
 * d 目标文件是去重掉的那份，它的 keeper 能当证据，副本和 keeper 上的同一条规则一起发出过，两把配对键都没被跳过。
 * 锁内（见 PendingDecisionsStore.dropRuleEntry）现读核实同一条：a、b、d 不带缓存重读整层，c、d 按副本严格读取（readCopyEvidenceForDeletion）。
 */
async function clearRuleEntries(input: {
  deps: Pick<ScanCoreDeps, 'store' | 'decisions' | 'instructions'>
  round: SemanticRound
  checked: Evidence | undefined
  byId: ReadonlyMap<string, MemoryRecord>
  skippedPairs: ReadonlySet<string>
  checkpoint: () => void
  log: MemoryLogger
}): Promise<void> {
  const { deps, round, byId, skippedPairs } = input
  const files = round.files
  // 有身份不明的规则条发现的批，不当 c、d 的证据：它说的可能是这份副本
  const isReliable = (row: FindingsRow) => row.result.findings.every(f => f.baselineTarget === undefined || ruleFindingCopy(f, round.scope, byId) !== undefined)
  const sentIn = (copy: string, t: BaselineTarget) => {
    if (input.checked) return input.checked.checkedTogether(copy, t, isReliable)
    return checkedTogether(round.batches, copy, t, b => isReliable((b.written ?? b.hit)!))
  }
  const owner = ledgerLabel(round.scope)
  const snaps = await deps.decisions.ruleEntrySnapshots(e => verticalOwner(e.workspaces[0]!, e.baselineTarget.layer) === owner)
  for (const snap of snaps) {
    const e = snap.entry
    const t = e.baselineTarget
    const label = e.workspaces[0]!
    const id = e.memoryIds[0]!
    const copy = copyKey({ scopeKey: label, memoryId: id })
    if (skippedPairs.has(verticalPairKey(e)) || !round.current.has(copy)) continue
    const source = sourceOf(files, t.layer, t.file)
    const keeper = source?.keeper === undefined ? undefined : sourceOf(files, t.layer, source.keeper)
    const keeperTarget = keeper === undefined ? undefined : { ...t, file: keeper.file }
    const isRuleGoneFrom = (f: InstructionFiles) => {
      const src = sourceOf(f, t.layer, t.file)
      return src !== undefined && isFileClearable(src) && !src.rules.some(r => r.ruleId === t.ruleId)
    }
    /** 锁内按副本严格读取：在用、扫描指纹和那一批里用的一样。 */
    const isCopySame = async (fp: string) => {
      const ev = await readCopyEvidenceForDeletion(deps.store, scopeOfLedger(label), id)
      return ev.kind === 'found' && ev.record.status === 'active' && scanLineFingerprint(ev.record) === fp
    }
    let confirm: (() => Promise<boolean>) | undefined
    let reason = ''
    const batch = sentIn(copy, t)
    const record = byId.get(id)
    if (isRuleGoneFrom(files)) {
      reason = '规则已不在文件里'
      confirm = async () => isRuleGoneFrom(await deps.instructions(round.scope))
    } else if (await isFileGone(files, t)) {
      reason = '文件已不在'
      confirm = async () => isFileGone(await deps.instructions(round.scope), t)
    } else if (source?.read === 'ok' && batch !== undefined && record !== undefined
      && (conflictFingerprint([record], [t.ruleId]) !== e.fingerprint || memberScanFingerprints([record])[copy] !== e.memberScanFingerprints?.[copy])) {
      reason = '这次一起检查过、没有再报'
      const fp = batch.members.find(([c]) => c === copy)![1]
      confirm = () => isCopySame(fp)
    } else if (keeper !== undefined && keeperTarget !== undefined && isFileClearable(keeper) && !skippedPairs.has(verticalPairKey({ ...e, baselineTarget: keeperTarget }))) {
      const keeperBatch = sentIn(copy, keeperTarget)
      if (keeperBatch !== undefined) {
        reason = '内容相同的文件这次一起检查过'
        const fp = keeperBatch.members.find(([c]) => c === copy)![1]
        confirm = async () => {
          const fresh = await deps.instructions(round.scope)
          const src = sourceOf(fresh, t.layer, t.file)
          const kept = src?.keeper === keeper.file ? sourceOf(fresh, t.layer, keeper.file) : undefined
          return kept !== undefined && isFileClearable(kept) && isCopySame(fp)
        }
      }
    }
    if (confirm === undefined) continue
    if (await deps.decisions.dropRuleEntry(snap, confirm, input.checkpoint)) {
      input.log.info(`[plastic-memory] 体检清掉了一条规则条冲突 ${e.id}：记忆 ${id}（${label}）对 ${t.layer} 的 ${t.file}，${reason}`)
    }
  }
}

/**
 * 全库体检收尾：归属的项目不在了的未决对规则条条目清掉（已结清的不动）。取清单的那一次把记忆根看全了（WorkspaceDirListing.isRootSeen），
 * 项目按 isProjectGone 判为不在，才清；锁内重新取目录清单再判一次。没看全时留着，记一条日志。不看这一轮输入里有没有这份记忆。
 */
async function dropGoneProjectEntries(deps: Pick<ScanCoreDeps, 'store' | 'decisions' | 'isProjectGone'>, listing: WorkspaceDirListing, checkpoint: () => void, log: MemoryLogger): Promise<void> {
  const listedOf = (l: WorkspaceDirListing) => new Set([...l.entries.map(e => e.workspacePath), ...(l.unreadable ?? []).map(e => e.workspacePath)])
  const isGone = deps.isProjectGone ?? isWorkspaceGone
  const ownerOf = (e: RuleEntrySnapshot['entry']) => verticalOwner(e.workspaces[0]!, e.baselineTarget.layer)
  let heldCount = 0
  for (const snap of await deps.decisions.ruleEntrySnapshots(e => ownerOf(e) !== GLOBAL_SCOPE_KEY)) {
    const ws = ownerOf(snap.entry)
    if (!(await isGone(listedOf(listing), ws))) continue
    if (listing.isRootSeen !== true) {
      heldCount++
      continue
    }
    let isHeldInside = false
    const isDropped = await deps.decisions.dropRuleEntry(snap, async () => {
      const fresh = await deps.store.listWorkspaceDirs()
      if (!(await isGone(listedOf(fresh), ws))) return false
      isHeldInside = fresh.isRootSeen !== true
      return !isHeldInside
    }, checkpoint)
    if (isHeldInside) heldCount++
    if (isDropped) log.info(`[plastic-memory] 体检清掉了一条规则条冲突 ${snap.entry.id}：项目 ${logLine(ws)} 已不在`)
  }
  if (heldCount > 0) log.warn(`[plastic-memory] 记忆根下有核实不了的目录或链接，清单里没有的项目还有 ${heldCount} 条规则条冲突没处理，先留着`)
}

/**
 * 全库体检要同步例外表的项目：这次体检的项目、表里已经有行的项目（表读不了时没有这一类）、账本来源涉及的项目（锁外列一次账本，
 * 读不全时漏掉的这次不同步），按路径排序。单项目、勾选范围不用它：前者只同步自己，后者和所列项目取交集就是所列项目。
 */
async function workspacesToSync(decisions: Pick<PendingDecisionsStore, 'listAllChecked'>, resultsDb: Pick<CheckupCache, 'exceptionWorkspaces'>, wsList: readonly string[]): Promise<string[]> {
  const fromLedger = (await decisions.listAllChecked()).entries.flatMap(e => exceptionSourceOf(e)?.workspace ?? [])
  return [...new Set([...wsList, ...(resultsDb.exceptionWorkspaces() ?? []), ...fromLedger])].sort()
}

/**
 * 在写锁内把项目 W 的例外行整体重算一遍（见 rule-exceptions.ts）。写锁降级为进程内保护时只删不加；账本读不全时没有行；
 * 全局、W 两个作用域各严格读一次，规则一方按锁外取好的指令文件 files 判，「文件不在了」在段内现查。
 * 替换前（降级时的清空前也一样）再查一次叫停：叫停时这个项目的旧行不动。表打不开、事务失败只记日志。
 */
async function syncExceptionsOf(
  deps: { store: Pick<MemoryStore, 'writeSection' | 'isExclusive' | 'readRaw' | 'listWorkspaceDirs'>; decisions: Pick<PendingDecisionsStore, 'listAllChecked'>; resultsDb: Pick<CheckupCache, 'replaceExceptions'>; log: MemoryLogger },
  workspace: string, files: InstructionFiles, now: number, checkpoint: () => void,
): Promise<void> {
  await deps.store.writeSection(async () => {
    if (!deps.store.isExclusive()) {
      checkpoint()
      deps.resultsDb.replaceExceptions(workspace, [])
      deps.log.warn(`[plastic-memory] 写锁不是跨进程互斥，项目 ${logLine(workspace)} 的例外表这次只清不加`)
      return
    }
    const ledger = await deps.decisions.listAllChecked()
    let rows: RuleExceptionRow[] = []
    if (ledger.isComplete) {
      const globalCopy = await readScopeEvidence(deps.store, { kind: 'global' })
      const workspaceCopy = await readScopeEvidence(deps.store, { kind: 'workspace', workspacePath: workspace })
      const targetKey = (t: BaselineTarget) => JSON.stringify([t.layer, t.file, t.ruleId])
      const gone = new Map<string, boolean>()
      for (const e of ledger.entries) {
        const t = e.baselineTarget
        if (t !== undefined && t.layer === workspace && !gone.has(targetKey(t))) gone.set(targetKey(t), await isFileGone(files, t))
      }
      // 落在 W 的来源和同一关系上的矛盾只涉及全局和 W 两个作用域、W 层的规则
      rows = exceptionRows(workspace, ledger.entries, {
        now,
        copy: ref => (ref.scopeKey === GLOBAL_SCOPE_KEY ? globalCopy : workspaceCopy)(ref.memoryId),
        rule: t => ruleState(files, t, gone.get(targetKey(t))!),
      })
    }
    checkpoint()
    if (!deps.resultsDb.replaceExceptions(workspace, rows)) deps.log.warn(`[plastic-memory] 项目 ${logLine(workspace)} 的例外表这次没有写进去，下次体检再同步`)
  })
}

/** 指令文件的说明：取不到时垂直冲突没查，有读不出的文件或有没带上的规则时只对照了一部分（同 baselineOf）；没有指令文件是常态，不说明。 */
function instructionNotes(files: InstructionFiles, baseline: CheckupCoverage['baseline']): ScanNote[] {
  if (files.kind === 'unavailable') {
    // 原因是读取时的报错原话，同其他诊断文字先遮密钥
    const reason = maskDiagnostic(files.reason)
    return [{ code: 'baseline-missing', text: `取不到 AGENTS.md / CLAUDE.md（${reason}），垂直冲突检测未执行`, cause: { kind: 'error', message: reason } }]
  }
  if (baseline === 'truncated') return [{ code: 'baseline-truncated', text: '有指令文件读不全或超过长度上限，垂直冲突只对照了其中一部分' }]
  return []
}

/**
 * 提升候选入账：扫到的每个项目，把带 globalCandidate 的 active 记忆同步成 promote-candidate 条目（GUI 待处理读它）。
 * 只看规则数据、不调模型，所以 layers=rule 也做；只动本次扫到的项目，别的项目的条目等扫到它再说。
 * 语义层可能跑几十秒，期间用户可能在 GUI 里点了「提升」或撤销，所以不用扫描开头预读的数据，写账本前按项目重读一次。
 * 一个项目读不出或写不进：记日志，接着同步后面的项目。
 * listing 是体检开头那份目录清单：项目不在里面、那一次又没把记忆根看全（WorkspaceDirListing.isRootSeen）时，它的目录可能就是核实不了的那一处，
 * 新候选照登记，「留在本项目」的结论一条都不去掉。
 */
async function syncPromoteCandidates(
  deps: Pick<ScanCoreDeps, 'store' | 'decisions'>,
  listing: WorkspaceDirListing,
  workspaces: readonly string[],
  now: number,
  log: MemoryLogger,
  shouldStop: () => boolean,
): Promise<void> {
  const listed = new Set([...listing.entries, ...listing.unreadable ?? []].map(e => e.workspacePath))
  for (const ws of workspaces) {
    const isUnverified = !listed.has(ws) && listing.isRootSeen !== true
    try {
      const fresh = await deps.store.readRaw({ kind: 'workspace', workspacePath: ws })
      // 目录读不了：读到的不全，不能据它移除候选，下次体检再同步
      if (fresh.directoryNotes.some(n => n.code === 'dir-unreadable')) {
        log.warn(`[plastic-memory] ${logLine(ws)} 的记忆目录读不全，这次不同步它的提升候选`)
        continue
      }
      const own = new Map<string, MemoryRecord>()
      for (const { record: r } of fresh.records) {
        if (r.status === 'active' && r.scope === 'workspace' && r.workspacePath === ws && !own.has(r.id)) own.set(r.id, r)
      }
      const candidates = [...own.values()].filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: r.summary, fingerprint: candidateFingerprint(r) }))
      if (shouldStop()) throw stopped()
      const unreadCount = await deps.decisions.syncPromoteCandidates(ws, candidates, new Set(own.keys()), now, {
        read: id => deps.store.get(id, { workspacePath: ws }),
        locate: id => locateCopyChecked(deps.store, id, { kind: 'workspace', workspacePath: ws }),
        isUnverified,
      })
      if (unreadCount > 0) log.warn(`[plastic-memory] ${logLine(ws)} ${isUnverified ? '的记忆目录核实不了' : '有记忆文件读不出'}，${unreadCount} 条「留在本项目」的结论先留着，下次体检再核对`)
    } catch (err) {
      if (err instanceof ScanStopped) throw err
      log.warn(`[plastic-memory] 同步 ${logLine(ws)} 的提升候选失败，下次体检再补（${errorLogLine(err)}）`)
    }
  }
}

/**
 * 扫描核心的输入：模型、当前项目都已解析好，不认识工具调用上下文。
 * target 是单个作用域（扫它的可见集合）或全库体检（各项目独立扫 + 全局专项，workspaces 缺省 = 库里全部项目）。
 */
export interface ScanInput {
  target: { kind: 'scope'; scope: Scope } | { kind: 'checkup'; workspaces?: readonly string[] }
  layers?: 'rule' | 'semantic' | 'full'
  /** null = 拿不到 LLM（语义层跳过并说明）。 */
  llm: SemanticLlm | null
  /** 当前会话的 workspace；缺省 = 没有当前项目（全局会话、无会话的自动体检）。 */
  currentWorkspace?: string
  /** 用户取消信号：每个语义调用透传，各写入前设检查点。 */
  signal?: AbortSignal
  /** 这次扫描开始的时刻（完成记录的开始时间、缓存不回退的比较点）；缺省 = 进核心时现读。 */
  startedAt?: number
  /**
   * 全部重查（只有界面体检给）：开始时给要查的每一轮（全库体检含跨项目比较）记下「此刻之前查的都不算」，之后这些轮的旧结论都不命中，
   * 被上限打断后普通体检接着查，直到查完。记不下来时这次在内存里照样按全没命中跑，记日志（续不上）。
   */
  isFullRecheck?: boolean
  /** 不做到期刷新（命中但查得早的批不重发，只发没命中的）。记忆梦境里的体检给：全部命中时一次模型都不调。 */
  isRefreshSkipped?: boolean
  /**
   * 调用方叫停（记忆梦境让路、认领被接手）：为真时抛 ScanStopped（一种 AbortError），同取消。查的地方是：
   * 每批发出模型请求之前、每批模型调用返回之后、这一批来源回查返回之后（这两处这一批的结论都还没写进库）、
   * 提交段开始之前、每条挂账之前（重读成员之后）、写视图时拿到写锁读到当前值之后。
   * 已经开始的那条挂账会做完；提交之后的清库、同步提升候选、跨项目比较不查它。
   */
  shouldStop?: () => boolean
  /** 每次模型调用的实际用量（宿主报了才有），调用方要逐次记账时给；返回里的 usageTokens 照常合计。 */
  onUsage?: (tokens: number) => void
}

/** 调用方叫停时体检核心抛的取消：调用方据此区分自己叫停和别处来的 AbortError。 */
export class ScanStopped extends DOMException {
  constructor() { super('scan stopped by caller', 'AbortError') }
}
function stopped(): ScanStopped {
  return new ScanStopped()
}

/**
 * memory_scan 的工具壳：从调用上下文解析模型、当前项目，把参数翻成扫描目标，交给 runScan。
 * 默认口径=当前 workspace 的可见集合（global + 本项目）；scope='all' 或 scopes 列表进入全库体检；
 * run.isGlobalOnly 只查全局（记忆页的全局体检），给出时忽略 scope / scopes。
 */
export async function executeScan(args: ScanArgs, deps: ScanToolDeps, exec: CallHandle, run: ScanRun = {}): Promise<ScanToolResult> {
  // 开始时间、模型在调用进来时就定，不等解析会话
  const startedAt = deps.now?.() ?? Date.now()
  const llm = deps.host.llmOf(exec)
  const currentWorkspace = exec !== undefined ? (await deps.host.contextOf(exec)).workspacePath : undefined
  const list = args.scopes !== undefined && args.scopes.length > 0 ? args.scopes : undefined
  const isCheckup = !run.isGlobalOnly && (args.scope === 'all' || list !== undefined)
  const given = run.isGlobalOnly ? [] : list ?? (args.scope === undefined || isCheckup ? [] : [args.scope])
  const requested = given.length === 0 ? [] : await requestedProjects(given, await deps.store.listWorkspaceDirs(), currentWorkspace, deps.projectAt)
  // 单个作用域的目标：只查全局 > 显式给的项目 > 当前会话 workspace > 全局（无 workspace 会话）
  const wsPath = run.isGlobalOnly ? undefined : requested[0] ?? currentWorkspace
  const target: ScanInput['target'] = isCheckup
    ? { kind: 'checkup', ...(list !== undefined ? { workspaces: requested } : {}) }
    : { kind: 'scope', scope: wsPath !== undefined ? { kind: 'workspace', workspacePath: wsPath } : { kind: 'global' } }
  const result = await runScan({
    target,
    ...(args.layers !== undefined ? { layers: args.layers } : {}),
    llm,
    ...(currentWorkspace !== undefined ? { currentWorkspace } : {}),
    ...(exec?.signal !== undefined ? { signal: exec.signal } : {}),
    startedAt,
  }, deps, run)
  if (result.kind === 'error' || deps.dreams === undefined) return result
  const state = await readCheckupDuties(deps.dreams)
  // 说明按这次实际查到的范围算：项目的可见集合含全局，全库体检是全局加各项目
  const scopes: Scope[] = target.kind === 'scope'
    ? target.scope.kind === 'workspace' ? [{ kind: 'global' }, target.scope] : [target.scope]
    : [{ kind: 'global' as const }, ...(target.workspaces ?? checkupScanWorkspaces(await deps.store.listWorkspaceDirs())).map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
  const explanations = scopes.flatMap(scope => {
    const status = dreamsScopeStatus(state, scope, deps.dreamsConfig?.() ?? DREAMS_DEFAULTS, startedAt)
    if (status === undefined) return []
    if (status.checkupDuty === 'unknown') return [`${scopeKey(scope)}：梦境设置读不全，照常完整检查`]
    return [`${scopeKey(scope)}：开了记忆梦境：记忆之间的矛盾由记忆梦境处理，这里不生成处理建议；${dreamsCoverageText(status.dreamsCoverage)}`]
  })
  return { ...result, message: [result.message, ...explanations].join('\n') }
}

/**
 * 扫描核心：只读+报告。副作用：内容检查的结论按批写进体检结果库、语义结果发布到 scan_cache；conflict 与提升候选进 pending_decisions。
 * 清理动作由模型经用户确认后调 forget/save 执行。
 *
 * 内容检查是增量的：一批装得下时按整批命中，多批时按证据安排自身检查和候选组合；
 * 各轮必查、跨项目比较、各轮待比、到期的刷新按一个计划、一个整次上限排，一批失败、模型用不了、取消就停，已成功的都留着。
 * 各轮的批先发；每一轮再挂账、写视图（提交点）。视图 = 有有效结果的批的发现 + 沿用的旧发现（只进视图，不重新挂账）。
 * 提交之后：清库、清全局记忆的遗留垂直条目、同步提升候选、按收尾表（closingRow）给全覆盖或到上限停下的轮写完成记录，再做跨项目比较；
 * 这些步骤出错只记日志，结果按已提交的算。
 * 指令文件按作用域现读（项目：全局层加本项目；全局：只有全局层），这次扫描内每个作用域只读一次。
 */
export async function runScan(input: ScanInput, deps: ScanCoreDeps, run: Pick<ScanRun, 'by' | 'onScopeNotes' | 'onCommitted'> = {}): Promise<ScanToolResult> {
  const { llm, signal, currentWorkspace: currentWs } = input
  const shouldStop = input.shouldStop ?? (() => false)
  const layers = input.layers ?? 'full'
  const instructions = cacheInstructions(deps.instructions)
  const now = input.startedAt ?? deps.now?.() ?? Date.now()
  const clock = () => deps.now?.() ?? Date.now()
  const log = deps.log ?? console
  // 本次扫描各次模型调用的实际用量合计；宿主一次都没报时保持 undefined，不拿估算顶替
  let usageTokens: number | undefined
  const onUsage = (tokens: number) => {
    usageTokens = (usageTokens ?? 0) + tokens
    input.onUsage?.(tokens)
  }
  const extras = (semanticBatches: number) => ({
    ...(semanticBatches > 0 ? { semanticBatches } : {}),
    ...(usageTokens !== undefined ? { usageTokens } : {}),
  })
  /** 提交之后的一步：出错只记日志，结果按已提交的算。describe 把错误变成日志里的样子（缺省原样）。 */
  const afterCommit = async (what: string, fn: () => Promise<void> | void, describe: (err: unknown) => unknown = err => err) => {
    try {
      await fn()
    } catch (err) {
      if (err instanceof ScanStopped || isAbort(err, signal)) throw err
      log.warn(`[plastic-memory] 体检已提交，${what}失败，下次体检再补`, describe(err))
    }
  }
  // 目录枚举只读标记与文件名：体检清单、scope 校验、缺标记 / 不可读目录的说明都出自它
  const listing = await deps.store.listWorkspaceDirs()
  const checkup = input.target.kind === 'checkup'
  const requestedWs = input.target.kind === 'checkup' ? input.target.workspaces : undefined
  const target: Scope = input.target.kind === 'scope' ? input.target.scope : { kind: 'global' }
  const wsPath = target.kind === 'workspace' ? target.workspacePath : undefined
  {
    // 当前项目本来就算认得，所以单个作用域落到它时校验总能过
    const requested = checkup ? requestedWs ?? [] : wsPath !== undefined ? [wsPath] : []
    const invalid = validateScopePaths([...checkupScanWorkspaces(listing), ...(checkup ? listing.entries.map(e => e.workspacePath) : [])], currentWs, requested)
    if (invalid !== null) return { kind: 'error', message: invalid }
  }
  // 预读范围：与 memory_health 共用 prereadScopes——目标作用域（含 .archive/）的全部状态记录、作用域外引用按 id 定位、
  // 待决账本、语义缓存、按作用域归档的隔离文件。体检读 global + 所选 workspace；单个作用域读可见集合（global + 本项目）。
  // 一个作用域读取抛错时记成没读全，照常查读得到的
  // 全库体检的项目清单：指定的，或目录清单里顶层有记忆文件的（含读取抛错、只有坏文件的项目），加上标记读得到、记忆目录列不出的项目
  // （和界面的全库体检同一份）
  const checkupWs = checkup ? requestedWs ?? checkupScanWorkspaces(listing) : []
  /** 标记读得到、记忆目录列不出的项目：这次没读全，有没有自己的记忆不知道（按有算）。 */
  const unlistedWs = new Set((listing.unreadable ?? []).map(e => e.workspacePath))
  const pendingFindings = await deps.decisions.list()
  const readScopes: Scope[] = checkup
    ? [{ kind: 'global' }, ...(requestedWs ?? [...new Set([...checkupWs, ...listing.entries.map(e => e.workspacePath)])]).map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
    : wsPath !== undefined ? [target, { kind: 'global' }] : [target]
  const data = await prereadScopes(deps, readScopes, checkup ? undefined : wsPath, { isReadErrorTolerated: true })
  // 全库折叠的那份：只喂跨项目比较（各项目的记忆、全局记忆）
  const active = (pred: (r: MemoryRecord) => boolean) =>
    [...data.byId.values()].filter(r => r.status === 'active' && pred(r))
  /** 这个范围看到的记录（scopeView）：同 id 在别的范围也有一份时，这一轮的输入、规则扫描、挂账、清账都按这个范围自己那份。 */
  const viewOf = (scope: Scope) => scopeView(data, scope)
  const activeIn = (scope: Scope, pred: (r: MemoryRecord) => boolean) =>
    [...viewOf(scope).byId.values()].filter(r => r.status === 'active' && pred(r))
  const isGlobal = (r: MemoryRecord) => r.scope === 'global'
  // malformed 按扫描的作用域归属（与 memory_health 的 scoreScope 同口径）：隔离文件按读到它的目录归作用域
  const quarantinedIn = (scope: Scope) => data.quarantined.get(scopeCacheKey(scope)) ?? []
  /** 这个作用域自己这次没读全（项目不算带进来的全局）。 */
  const isScopeUnread = (scope: Scope): boolean => isScopeUnreadIn(data, listing, scope)
  // 项目这一轮的可见集合含全局记忆：全局没读全，项目这一轮也没读全
  const isReadCompleteFor = (scope: Scope): boolean => !isScopeUnread(scope)
    && (scope.kind === 'global' || isReadCompleteFor({ kind: 'global' }))
  /**
   * 一份成员暂时读不到：这次读到的记录里没有这份副本，且它所在的作用域这次没读全（按副本身份里的作用域判，不按整轮）。
   * 所在作用域读全了还没有，就是删了。
   */
  const isMemberUnread = (copy: string): boolean => {
    const at = parseCopyKey(copy)!
    const scope = scopeOfLedger(at.scopeKey)
    return copyAt(data, scope, at.memoryId) === undefined && isScopeUnread(scope)
  }
  /**
   * 这个范围算有自己的记忆（全局总算有）：项目要么这次读到它在用的记忆或坏文件（列完目录才写进的第一条记忆也算），
   * 要么扫描开头的目录清单里它顶层有记忆文件（和调度认的可体检范围一致，顶层只剩手改成非在用的记录也算）。
   * 都没有的（记忆删光、全在最近删除、还没写过）没有可体检的内容：不查内容、不占上限、不写完成记录、不覆盖语义缓存。
   */
  const hasOwnMemories = (scope: Scope) => scope.kind === 'global'
    || activeIn(scope, r => r.scope === 'workspace' && r.workspacePath === scope.workspacePath).length > 0
    || quarantinedIn(scope).length > 0
    || listing.entries.some(e => e.workspacePath === scope.workspacePath && e.hasActiveTopLevel)
    || unlistedWs.has(scope.workspacePath)

  // 这次要查的范围：全库是各项目再全局（读不出的项目照样在，按没读全处理），单个作用域是它自己
  const wsList = checkupWs
  const scopes: Scope[] = checkup ? [...wsList.map(workspacePath => ({ kind: 'workspace' as const, workspacePath })), { kind: 'global' }] : [target]
  // 每个范围的输入：项目是它的可见集合（含全局，跨作用域的冲突要在同一 prompt 里才可判），全局只有全局记忆
  const inputOf = (scope: Scope) => activeIn(scope, isVisibleTo(scope))
  const notesByScope = new Map<string, ScanNote[]>(scopes.map(scope => [scopeKey(scope), []]))
  const notesOf = (scope: Scope) => notesByScope.get(scopeKey(scope))!
  if (llm === null && layers !== 'rule') {
    for (const scope of scopes) {
      notesOf(scope).push(layers === 'semantic'
        ? { code: 'no-layer-executed', text: '语义层不可用（当前环境拿不到 LLM），且 layers=semantic 不含规则层，本次未执行任何检测' }
        : { code: 'semantic-unavailable', text: '语义层不可用（当前环境拿不到 LLM），只返回规则层结果' })
    }
  }
  // 跑内容检查的模型：layers=rule 承诺不碰 LLM
  const semanticLlm = layers !== 'rule' ? llm : null

  // —— 查前：各轮分批查库、跨项目比较的键 ——
  const resultsDb = deps.checkupCache
  resultsDb?.retryOpen()
  const byWorkspace = new Map(wsList.map(ws => [ws, active(r => r.scope === 'workspace' && r.workspacePath === ws)]))
  const globalRecords = active(isGlobal)
  const checkable = scopes.filter(hasOwnMemories)
  // 全部重查：给要查的每一轮（全库体检含跨项目比较）记下此刻，记不下来这次照样按全没命中跑
  const recheckAt = input.isFullRecheck === true && semanticLlm !== null ? now : undefined
  if (recheckAt !== undefined && resultsDb !== undefined) {
    const marked = resultsDb.markRecheck([...checkable.map(roundOf), ...(checkup && byWorkspace.size >= 2 ? [CROSS_WS_ROUND] : [])], recheckAt)
    if (!marked) log.warn('[plastic-memory] 全部重查记不下来，这次照样全部重查；被上限打断的话，下次体检不会接着重查')
  }
  const rounds: SemanticRound[] = []
  if (semanticLlm !== null && checkable.length > 0) {
    // 必带规则的来源之一：账本里未决的对规则条条目，整次体检读一次；读不全或读取抛错时必带算不出来，各轮都不路由
    let ledger: readonly PendingDecision[] | undefined
    try {
      const listed = await deps.decisions.listAllChecked()
      ledger = listed.isComplete ? listed.entries : undefined
    } catch {
      ledger = undefined
    }
    const termCache: CandidateInput['termCache'] = new WeakMap()
    for (const scope of checkable) {
      signal?.throwIfAborted()
      rounds.push(await prepareRound({
        scope, records: inputOf(scope).filter(r => isSemanticAdmitted(r, now)), isReadComplete: isReadCompleteFor(scope),
        llm: semanticLlm, instructions, registry: deps.registry, resultsDb, now, store: deps.store, termCache, vectors: deps.vectors, signal,
        hasGlobalRound: checkup, ...(recheckAt !== undefined ? { recheckAt } : {}), ledger, log,
      }))
    }
  }
  const roundByKey = new Map(rounds.map(r => [r.round, r]))
  const cross = semanticLlm !== null && checkup && byWorkspace.size >= 2
    ? prepareCrossWs(byWorkspace, globalRecords, semanticLlm, now, resultsDb, recheckAt)
    : undefined

  // —— 按计划发各轮的批（必查、待比、刷新）；跨项目比较排进同一个上限，放到提交之后做 ——
  const tokenCap = resolveTokenCap(deps.tokenCap?.())
  if (tokenCap.isInvalid) log.warn(`[plastic-memory] 体检的 token 上限配置不是正数，这次用默认值 ${tokenCap.cap}`)
  const plan = planCheckupRun({
    rounds: rounds.map(r => {
      // 整轮一批的命中仍留给覆盖和发布，只在超过刷新期时排进发送计划。
      const hit = r.related === undefined ? r.batches[0]?.hit : undefined
      const batches = hit === undefined ? r.batches : hit.checkedAt < now - REFRESH_AFTER_MS
        ? [{ kind: 'refresh' as const, checkedAt: hit.checkedAt, cost: r.batches[0].cost }] : []
      return { round: r.round, lastCompletedAt: data.checkups.get(checkupKey(r.scope))?.completed?.completedAt ?? null, batches }
    }),
    ...(cross !== undefined ? { crossWs: { cost: cross.cost, isHit: cross.hit !== undefined } } : {}),
    cap: tokenCap.cap,
  })
  let runStop: RunStop = plan.isCapped ? 'cap' : 'done'
  /** 整次停下的那一批没做成的原因。 */
  let runFailure: SemanticFailure | undefined
  /** 刷新时碰上模型用不了：剩下的刷新这次不再试。 */
  let isRefreshStopped = false
  const checkSources = deps.sources !== undefined && semanticLlm !== null
    ? createFindingSourceCheck(deps.sources, semanticLlm, signal, onUsage, shouldStop) : undefined
  for (const step of plan.steps) {
    if (step.kind === 'cross-ws' || semanticLlm === null || (step.isRefresh && (isRefreshStopped || input.isRefreshSkipped === true))) continue
    signal?.throwIfAborted()
    if (shouldStop()) throw stopped()
    const round = roundByKey.get(step.round)!
    const batch = round.batches[step.index]!
    const versions = new Map<string, number | 'unknown'>(await Promise.all(batch.records.map(async r => {
      return [r.id, await deps.store.history.countVersions(dirname(viewOf(round.scope).filePaths.get(r.id)!), r.id) ?? 'unknown'] as const
    })))
    round.sentCount++
    let found = await scanBatch(batch.records, rulePrompt(batch.rules), semanticLlm, signal, onUsage, projectOf(round.scope), versions)
    if (shouldStop()) throw stopped()
    // 刷新是顺带做的：这一批的旧结论照常有效，没做成（不管什么原因）只记日志，不算这次体检停下；
    // 模型用不了时剩下的刷新也做不成，不再试，别的原因接着试下一批
    if (!Array.isArray(found) && step.isRefresh) {
      log.warn(`[plastic-memory] 体检刷新 ${round.round} 的一批没做成，沿用上次的结论`, found)
      if (found.kind === 'model-error' && isModelUnavailableCode(found.hostCode)) isRefreshStopped = true
      continue
    }
    if (!Array.isArray(found)) {
      batch.sent = 'failed'
      round.failure = found
      runFailure = found
      runStop = found.kind === 'model-error' && isModelUnavailableCode(found.hostCode) ? 'model-unavailable' : 'batch-failed'
      break
    }
    if (checkSources !== undefined) {
      found = await checkSources(found, batch.records)
      if (shouldStop()) throw stopped()
    }
    // 项目这一轮的可见集合含全局记忆：全局记忆对全局层的只在全局这一轮查，这里报出的丢掉；全局记忆的纵向冗余也丢掉。
    // 全局记忆对本项目指令文件的矛盾、例外归这一轮
    const retained = round.scope.kind === 'workspace' ? found.filter(f => !isGlobalVertical(f)) : found
    batch.sent = 'ok'
    // 写不进去：这一批的结论留在内存里照常用（库自己记日志），下次重查
    // 检查时刻不早于这一轮的全部重查时刻：同一毫秒里点的全部重查，这次查的照样算数
    const checkedAt = Math.max(clock(), round.recheckBefore)
    const result: RowConclusion = {
      findings: retained, model: modelContext(SEMANTIC_PROMPT_VERSION, semanticLlm), rules: rowRules(batch.rules), missed: missedRules(batch.rules, round.isRouted), scanStartedAt: now,
    }
    batch.written = { key: batch.key, checkedAt, members: batch.members, result }
    if (resultsDb !== undefined && !resultsDb.write(round.round, batch.written)) round.isDbWriteFailed = true
  }

  // —— 每一轮：覆盖、挂账、写视图（提交点） ——
  signal?.throwIfAborted()
  if (shouldStop()) throw stopped()
  const ledgers = new Map<string, RoundLedger>()
  const results = new Map<string, ScanRoundResult>()
  const commits = new Map<string, RoundCommit>()
  /**
   * 这一轮规则层碰过的依据已变，收账时一律不碰：报出的每一条（挂账跳过的也在里面），按成员副本带方向认（premiseIdentity），
   * 和挂账返回的条目 id。依据已变按方向各是各的条目：反过来的那一向本轮报过，不算碰过这一向的条目，这一向修好了照收。
   */
  const premiseTouched = { pairs: new Set<string>(), entryIds: new Set<string>() }
  let semanticBatches = 0
  for (const scope of scopes) {
    const notes = notesOf(scope)
    const round = roundByKey.get(scopeKey(scope))
    const { byId } = viewOf(scope)
    const ruleFindings = layers === 'rule' || layers === 'full'
      ? [...runRuleScan(inputOf(scope), id => byId.get(id), now), ...buildMalformedFindings(quarantinedIn(scope))]
      : []
    const premiseFindings = layers === 'rule' || layers === 'full'
      ? findPremiseChanges(activeIn(scope, r => scope.kind === 'global' ? isGlobal(r) : r.scope === 'workspace' && r.workspacePath === scope.workspacePath), (owner, id) => {
        const r = byId.get(id)
        return r?.status === 'active' && isReachableFrom(owner)(r) ? r : undefined
      }) : []
    for (const f of premiseFindings) {
      // 和挂账给条目记的作用域同一个口径（recordConflicts）
      const key = premiseIdentity({ memoryIds: f.memoryIds, workspaces: f.memoryIds.map(id => workspaceLabel(byId.get(id))) })
      if (key !== undefined) premiseTouched.pairs.add(key)
    }
    const readLayer = () => deps.instructions(scope)
    const premiseLedger = await recordConflicts(deps, premiseFindings, byId, scope, now, readLayer, shouldStop, isReadCompleteFor)
    for (const item of premiseLedger.decisionItems) premiseTouched.entryIds.add(item.id)
    if (round === undefined) {
      ledgers.set(scopeKey(scope), { ...premiseLedger, findings: [...ruleFindings, ...premiseLedger.findings] })
      continue
    }
    const { valid, keys, keep, checked, ...checks } = roundResults(round)
    const baseline = baselineOf(round, checked)
    notes.push(...instructionNotes(round.files, baseline))
    if (round.sentCount > 1) {
      semanticBatches += round.sentCount
      notes.push({ code: 'semantic-batched', text: `${scopeKey(scope)} 记忆较多，语义层分 ${round.sentCount} 批检查，相关的记忆放在同一批比较` })
    }
    if (round.failure !== undefined) {
      const failure = round.failure
      // 宿主报未登录、缺凭据：模型用不了，要用户去登录或补凭据，不算内容检查失败
      notes.push(failure.kind === 'model-error' && isModelUnavailableCode(failure.hostCode)
        ? { code: 'model-unavailable', text: `模型现在用不了（${failure.message ?? failure.hostCode}），没查到的记忆下次体检再查`, cause: failure }
        : { code: 'semantic-failed', text: '语义分析有一批没做成（LLM 调用出错或输出无法解析，已重试一次），没查到的记忆下次体检再查', cause: failure })
    }
    const coverage = coverageOf({
      isReadComplete: round.isReadComplete, baseline, total: round.total,
      ...(round.globalTotal !== undefined ? { globalTotal: round.globalTotal } : {}),
      batches: round.batches, history: round.history, runStop, ...checks,
    })
    const carried = round.history === undefined ? [] : carriedFindings({
      rows: round.history, currentKeys: keys, recheckBefore: round.recheckBefore,
      currentOf: copy => round.current.get(copy) ?? (isMemberUnread(copy) ? 'unread' : undefined),
      isRulePending: (row, copy, target) => {
        const rules = round.related?.evidence.rules
        if (!rules || !checks.missingSelf.has(copy)) return false
        const key = ruleKey(target)
        return row.result.rules.some(r => ruleKey(r) === key && r.digest !== rules.get(key))
      },
      unresolved: checks.unresolved,
      checkedNow: round.batches.filter(b => b.sent === 'ok').map(b => b.members),
    })
    let storageFailure: CheckupCause | undefined
    let isSuperseded = false
    // 先挂账（只挂有有效结果的批里的冲突；沿用的不重新挂账），再写视图：视图写成是这一轮的提交点
    let ledger: RoundLedger = { findings: [], decisionItems: [], created: 0, existing: 0, settled: 0, skippedPairs: new Set() }
    try {
      ledger = await recordConflicts(deps, publishedFindings(valid, []), byId, scope, now, readLayer, shouldStop, isReadCompleteFor)
      // 挂账期间收到取消（插件卸载、认领被接手）：还没到提交点，视图、完成记录都不写；已挂的账留着，同中途退出
      signal?.throwIfAborted()
      // 一批有效结果都没有、也没有沿用的：留着上次的视图（读的时候按记忆现在的样子核对）；本来就没有要查的批照写空视图
      if (valid.length > 0 || carried.length > 0 || (round.batches.length === 0 && round.isReadComplete)) {
        const cacheId = scopeCacheKey(scope)
        const published = publishedFindings(valid, carried).filter(f => !(LEDGER_ONLY_FINDING_TYPES as readonly string[]).includes(f.type))
        const entry = { id: cacheId, scannedAt: now, scope: scopeKey(scope), findings: published, fingerprints: findingFingerprints(published, byId), isTrackedByCheckups: true }
        // 不回退：别的扫描开始得比这次晚、已经写过的，留着它的；等写锁期间被叫停的不写
        isSuperseded = !(await deps.cache.update(cacheId, (cur) => {
          if (shouldStop()) throw stopped()
          return cur !== undefined && cur.scannedAt > now ? undefined : entry
        }))
      }
      // 返回里的沿用发现同读侧口径：冲突只留账本里仍未决的（裁决过的照旧进视图，读的时候按账本核对）
      ledger = { ...ledger, findings: publishedFindings([ledger.findings], carried.filter(isConflictOpen(pendingFindings, scope, byId))) }
    } catch (err) {
      // 取消不是存储出错：往上抛，按提交前取消收
      if (err instanceof ScanStopped || isAbort(err, signal)) throw err
      // 原话进体检记录和视图：先遮掉疑似密钥
      storageFailure = { kind: 'error', message: maskDiagnostic(err instanceof Error ? err.message : String(err)) }
      log.warn(`[plastic-memory] 体检记不下 ${scopeKey(scope)} 的结果（挂账或写视图出错），这一轮按没做成算`, err)
      notes.push({ code: 'semantic-failed', text: `体检记不下这一轮的结果（${storageFailure.message}），这一轮按没做成算，下次体检再查`, cause: storageFailure })
    }
    ledgers.set(scopeKey(scope), { ...ledger, findings: [...ruleFindings, ...premiseLedger.findings, ...ledger.findings], decisionItems: [...premiseLedger.decisionItems, ...ledger.decisionItems], created: premiseLedger.created + ledger.created, existing: premiseLedger.existing + ledger.existing })
    if (ledger.settled > 0) notes.push({ code: 'conflicts-settled', text: `${ledger.settled} 处冲突你之前裁决过两条都留，双方都没改，本次不再列出` })
    const closing = closingRow(coverage, storageFailure !== undefined)
    const cause = storageFailure ?? (closing === 'failed' || closing === 'model-unavailable' ? round.failure ?? runFailure : undefined)
    results.set(scopeKey(scope), { scope, coverage, closing, ...(cause !== undefined ? { cause } : {}) })
    commits.set(round.round, { keep, checked, isCommitted: storageFailure === undefined, isDbWritten: round.isDbWriteFailed !== true, isSuperseded })
  }
  // 没有内容检查的范围（只有规则层）没有要提交的，算提交了；有内容检查的范围至少一轮提交成了才报
  if (scopes.some(scope => commits.get(scopeKey(scope))?.isCommitted ?? true)) run.onCommitted?.()

  // —— 提交之后：清库、清遗留垂直条目、提升候选、完成记录 ——
  // 被更新的扫描取代的轮不算：库里可能有那次写的新行，清理以这次读到的为准会删掉它们，留给更新的那次清
  const isPublished = (round: SemanticRound) => {
    const commit = commits.get(round.round)
    return commit !== undefined && commit.isCommitted && !commit.isSuperseded
  }
  /** 这个范围的输入（项目连同全局）里有读不出的文件：不影响体检算不算做完，但查过的结论可能就是关于它的，不能当成没用了删。 */
  const hasUnreadFiles = (scope: Scope): boolean => quarantinedIn(scope).length > 0 || (scope.kind === 'workspace' && quarantinedIn({ kind: 'global' }).length > 0)
  for (const round of rounds) {
    if (shouldStop()) throw stopped()
    const commit = commits.get(round.round)!
    if (round.history === undefined || !isPublished(round) || !commit.isDbWritten) continue
    // 多批轮只要范围读全、必查做完就能清库和水位，规则截断和剩余待比都不挡。
    const { coverage } = results.get(round.round)!
    // 指令文件取不到时应带为空，不带规则的行也算查过，不能当成全部重查做完（和清规则旧账同一条件）
    if (round.related ? !coverage.isReadComplete || round.files.kind === 'unavailable' || uncheckedCount(coverage) > 0 : !isFullyCovered(coverage)) continue
    if (hasUnreadFiles(round.scope)) {
      log.warn(`[plastic-memory] ${logLine(round.round)} 有读不出的记忆文件，体检结果库里它的旧结论这次不清`)
      continue
    }
    resultsDb?.prune(round.round, commit.keep, round.recheckBefore, now)
  }
  // 前提修好之后收掉已挂的依据已变：只在规则层跑了、这个范围读全了、没有读不出的文件（项目连同全局）时收，
  // 锁内按条目记下的那两份副本现读、判定为已修好，再各读一遍对得上（两份证据属于同一时刻）才删
  if (layers === 'rule' || layers === 'full') {
    const confirmFixed = async (entry: PendingDecision): Promise<PremiseFixedReason | undefined> => {
      const copies = premiseCopies(entry)
      if (copies === undefined) return undefined
      // 先读决定、再读前提，各读两遍：两遍一样时，第一遍读前提到第二遍读决定之间两份都没变，判定对那一刻成立
      const readBoth = async () => [
        await readCopyEvidenceForDeletion(deps.store, copies.decision.scope, copies.decision.id),
        await readCopyEvidenceForDeletion(deps.store, copies.premise.scope, copies.premise.id),
      ] as const
      const first = await readBoth()
      const verdict = premiseState(first[0], first[1], copies.premise.id)
      if (verdict.state !== 'fixed' || !isDeepStrictEqual(await readBoth(), first)) return undefined
      signal?.throwIfAborted()
      if (shouldStop()) throw stopped()
      return verdict.reason
    }
    const onDropped = (entry: PendingDecision, reason: PremiseFixedReason) => {
      const [decisionAt, premiseAt] = entry.workspaces!
      log.info(`[plastic-memory] 体检收掉了一条依据已变 ${entry.id}：决定 ${entry.memoryIds[0]}（${decisionAt}）、前提 ${entry.memoryIds[1]}（${premiseAt}），${PREMISE_FIXED_TEXT[reason]}`)
    }
    const isTouched = (entry: PendingDecision) => {
      const key = premiseIdentity(entry)
      return premiseTouched.entryIds.has(entry.id) || (key !== undefined && premiseTouched.pairs.has(key))
    }
    for (const scope of scopes) {
      if (shouldStop()) throw stopped()
      if (!isReadCompleteFor(scope) || hasUnreadFiles(scope)) continue
      await afterCommit('收掉前提已修好的依据已变', () => deps.decisions.dropFixedPremiseChanges(ledgerLabel(scope), isTouched, confirmFixed, onDropped))
    }
  }
  /** 清账的检查点：锁内复核完、删除之前查，叫停就抛，这一条和后面的都不删。 */
  const checkpoint = () => {
    signal?.throwIfAborted()
    if (shouldStop()) throw stopped()
  }
  // 清掉对规则条已不成立的条目：只清提交成了、没被取代、这一轮全部查到、整次做完、范围读全、指令文件取到了的那一轮自己格子里的
  for (const round of rounds) {
    if (shouldStop()) throw stopped()
    const coverage = results.get(round.round)!.coverage
    if (!isPublished(round) || uncheckedCount(coverage) !== 0 || runStop !== 'done' || !round.isReadComplete || round.files.kind === 'unavailable') continue
    const skippedPairs = ledgers.get(round.round)!.skippedPairs
    await afterCommit('清掉已不成立的规则条冲突', () => clearRuleEntries({ deps, round, checked: commits.get(round.round)!.checked, byId: viewOf(round.scope).byId, skippedPairs, checkpoint, log }))
  }
  if (shouldStop()) throw stopped()
  await afterCommit('同步提升候选', () => syncPromoteCandidates(deps, listing, checkup ? wsList : wsPath !== undefined ? [wsPath] : [], now, log, shouldStop))
  if (shouldStop()) throw stopped()
  if (deps.isRelatedRecheckEnabled?.() === false) {
    await afterCommit('清理沿关联发的复查信号', () => dropRelatedRechecks(deps.decisions))
  }
  if (checkup) await afterCommit('清掉不在了的项目的规则条冲突', () => dropGoneProjectEntries(deps, listing, checkpoint, log))
  if (layers !== 'rule' && resultsDb !== undefined) {
    const syncNow = clock()
    const exceptionWs = checkup ? requestedWs ?? await workspacesToSync(deps.decisions, resultsDb, wsList) : wsPath !== undefined ? [wsPath] : []
    for (const workspacePath of exceptionWs) {
      checkpoint()
      await afterCommit(`同步项目 ${logLine(workspacePath)} 的例外表`, async () => {
        const files = roundByKey.get(workspacePath)?.files ?? await instructions({ kind: 'workspace', workspacePath })
        await syncExceptionsOf({ store: deps.store, decisions: deps.decisions, resultsDb, log }, workspacePath, files, syncNow, checkpoint)
      }, errorLogLine)
    }
    // 例外表同步完，按整张表挂、撤、刷新「几个项目另有规定」卡（只查全局、单项目的体检也做）
    checkpoint()
    await afterCommit('同步「几个项目另有规定」卡', () => syncGlobalDefaults({ store: deps.store, decisions: deps.decisions, resultsDb, log }, syncNow, checkpoint), errorLogLine)
  }
  if (deps.checkups !== undefined && layers === 'full') {
    const checkups = deps.checkups
    // 约下次接着查只给界面手动体检、自动体检（它们按约的时间排自动体检）；memory_scan 不约
    const isScheduling = run.by === 'manual' || run.by === 'auto'
    // 自动体检开跑前已确认到期。手动查全部时，各范围可能有不同的频率。
    const limited = runStop === 'cap' || (runStop === 'done' && plan.stoppedAt === 'pending')
    // 和到上限一样只管约；有效频率是仅手动的范围，自动体检的到期计算不看约的时间（auto-checkups.ts autoCheckupDue）
    const hasPending = (coverage: CheckupCoverage) => limited && (coverage.pairs?.pending ?? 0) > 0
    for (const { scope, closing, coverage } of results.values()) {
      if (shouldStop()) throw stopped()
      // 有没命中的批但一批都没轮到：完成记录不写（上次的留着），约一天后接着查，免得自动体检每轮都来
      if (closing === 'not-reached' && isScheduling) await afterCommit('写体检记录', () => checkups.recordContinue(scope, now + CONTINUE_AFTER_MS, now))
      if (!isCompletionRow(closing)) continue
      // 到了上限停下、还有没查到的：完成记录照写（覆盖如实），约完成后一天接着查
      const resumePairs = isScheduling && hasPending(coverage)
      const completedAt = clock()
      await afterCommit('写体检记录', () => checkups.complete([scope], { startedAt: now, completedAt, by: run.by ?? 'agent', coverage },
        (closing === 'capped' && isScheduling) || resumePairs ? completedAt + CONTINUE_AFTER_MS : undefined))
    }
  }
  for (const scope of scopes) run.onScopeNotes?.(scope, notesOf(scope))

  if (checkup) {
    const notes: ScanNote[] = []
    for (const n of scopes.flatMap(notesOf)) if (!notes.some(m => m.code === n.code && m.text === n.text)) notes.push(n)
    const decisionItems: RoundLedger['decisionItems'] = []
    const seenDecisions = new Set<string>()
    for (const ledger of ledgers.values()) {
      for (const item of ledger.decisionItems) {
        if (seenDecisions.has(item.id)) continue // 同一冲突可能在多个作用域被复扫，呈现去重
        seenDecisions.add(item.id)
        decisionItems.push(item)
      }
    }
    let created = decisionItems.filter(i => i.isNew).length
    let existing = decisionItems.length - created

    // 跨项目重复（global 缺口）：命中用库里的结论；没命中、排进了计划、前面没停下的才调模型；排不进的这次没比。
    // layers=rule 或拿不到模型时只走实体聚类保底，不发语义调用
    let duplicates: CheckupScanResult['duplicates'] = { items: [], via: 'none' }
    let isCrossWsSkipped = false
    // 这次重算的结论写不进库：旧行不清（同各轮的 isDbWritten）
    let isCrossDbWritten = true
    if (byWorkspace.size >= 2) {
      if (cross === undefined || semanticLlm === null) duplicates = { items: findEntityDuplicates(byWorkspace, globalRecords), via: 'entity' }
      else if (cross.hit !== undefined) duplicates = { items: cross.hit.result, via: 'semantic' }
      else if (plan.steps.some(s => s.kind === 'cross-ws') && (runStop === 'done' || runStop === 'cap')) {
        signal?.throwIfAborted()
        const found = await runCrossWsScan(cross.byWorkspace, cross.global, semanticLlm, signal, onUsage)
        if (!found.failed) {
          duplicates = { items: found.items, via: 'semantic' }
          cross.hit = { key: cross.key, checkedAt: Math.max(clock(), cross.recheckBefore), members: cross.members, result: found.items }
          isCrossDbWritten = resultsDb?.write(CROSS_WS_ROUND, cross.hit) ?? true
        } else {
          notes.push({ code: 'cross-ws-failed', text: '跨项目重复分析失败（LLM 输出无法解析），退用实体聚类保底' })
          duplicates = { items: findEntityDuplicates(byWorkspace, globalRecords), via: 'entity' }
        }
      } else {
        isCrossWsSkipped = true
      }
      if (cross?.hit !== undefined && isCrossDbWritten && rounds.every(r => r.isReadComplete && isPublished(r))) {
        if (rounds.some(r => hasUnreadFiles(r.scope))) log.warn('[plastic-memory] 有读不出的记忆文件，体检结果库里跨项目比较的旧结论这次不清')
        else resultsDb?.prune(CROSS_WS_ROUND, new Set([cross.key]), cross.recheckBefore, now)
      }
    }

    for (const item of duplicates.items) {
      if (item.memoryIds === undefined) continue
      const members = item.memoryIds.map(id => data.byId.get(id)!)
      // 模型比较期间成员可能移走，挂账只认原项目里此刻在用的副本。
      const readLive = () => Promise.all(members.map(r => locateCopy(deps.store, r.id, scopeOfMemory(r)!)))
      const live = await readLive()
      if (live.some(r => r?.status !== 'active')) continue
      const named = idsToNames(members.map(r => maskSecretSurface(r, { severity: 'suspected' })))
      const text = (value: string) => injectionText(named(maskSecrets(value, { severity: 'suspected' })))
      const scanned = memberScanFingerprints(members)
      const r = await deps.decisions.upsert({
        kind: 'cross-duplicate', memoryIds: item.memoryIds, workspaces: members.map(workspaceLabel),
        fingerprint: conflictFingerprint(members), summary: `${text(item.topic)}：${text(item.suggestion)}`,
        ...(item.promote !== undefined ? { plan: { kind: 'promote', memoryId: item.promote } } : {}),
        // 入口复核（同项目内冲突的做法）：比较之后用户改了成员又做了裁决，按旧比较结论挂账会把这次裁决当成过时的重开
        recheck: async () => {
          const current = await readLive()
          return current.every(r => r?.status === 'active') && isDeepStrictEqual(memberScanFingerprints(current as MemoryRecord[]), scanned)
        },
      }, now, id => locateCopy(deps.store, id, scopeOfMemory(members.find(m => m.id === id)!)!))
      if (r.isSkipped || r.settled || seenDecisions.has(r.entry.id)) continue
      seenDecisions.add(r.entry.id)
      decisionItems.push({ id: r.entry.id, kind: 'cross-duplicate', memoryIds: r.entry.memoryIds,
        workspaces: r.entry.workspaces!, summary: r.entry.summary, isNew: r.created })
      if (r.created) created++
      else existing++
    }
    // 只在确认成员已不在用时收卡；所在范围没读全、在用的那份可能读不出的，保留待决项。
    for (const entry of await deps.decisions.list()) {
      if (kindOf(entry) !== 'cross-duplicate') continue
      await deps.decisions.withClaim(entry.id, async () => {
        const current = await deps.decisions.get(entry.id)
        if (current === undefined || current.settled !== undefined) return
        const unread: string[] = []
        for (const [i, id] of current.memoryIds.entries()) {
          const label = current.workspaces?.[i]
          const scope = readScopes.find(s => scopeKey(s) === label)
          if (scope === undefined || isScopeUnread(scope)) continue
          // 认领之后按原作用域重读，恢复的成员或别处的同 id 副本都不能被预读快照误判。
          const member = await locateCopyChecked(deps.store, id, scope)
          if (member.value?.status === 'active') continue
          if (member.unread.length > 0) {
            unread.push(id)
            continue
          }
          await deps.decisions.remove(current.id)
          return
        }
        if (unread.length > 0) log.warn(`[plastic-memory] 有读不出的记忆文件或目录，说不准 ${unread.map(logLine).join('、')} 还在不在用，跨项目重复的卡 ${logLine(current.id)} 先留着`)
      })
    }

    // 按作用域计分（与 memory_health 共用 prereadScopes + scoreScope，两个工具对同一作用域永远同分）。
    // 上面的扫描写了语义缓存与待决账本，计分前重读一份，口径与 health 读到的现状一致；读取抛错的范围同预读，记成没读全、照常计分
    const scoredScopes: Scope[] = [{ kind: 'global' }, ...wsList.map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
    const scored = await prereadScopes(deps, scoredScopes, undefined, { isReadErrorTolerated: true })
    const rows = scoredScopes.map((scope) => {
      const r = scoreScope(deps, scored, scope, now)
      // 这次这个范围没跑内容检查（layers=rule、拿不到模型、没有自己的记忆）：给的是上次体检的覆盖，标明出处
      const thisRun = results.get(scopeKey(scope))?.coverage
      const coverage = thisRun ?? r.coverage
      return {
        ...checkupRowBase(r),
        ...(coverage !== undefined ? { coverage } : {}),
        ...(thisRun === undefined && coverage !== undefined ? { isCoverageFromLastCheckup: true as const } : {}),
        issues: r.ruleFindings.length + r.semanticFindings.length,
      }
    })

    // global 视角一：缺口检测——已标记候选聚合 + 跨项目重复主题
    const byWorkspaceCandidates = [...byWorkspace.entries()]
      .map(([workspacePath, records]) => ({
        workspacePath,
        items: records.filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: maskSecretSurface(r).summary })).slice(0, PROMOTE_LIMIT),
      }))
      .filter(w => w.items.length > 0)
    const promoteCandidates = {
      total: [...byWorkspace.values()].reduce((s, rs) => s + rs.filter(r => r.globalCandidate).length, 0),
      byWorkspace: byWorkspaceCandidates,
    }

    // 体检收尾：清理孤儿语义缓存条目和体检结果库里的轮（真正删掉的项目的、历史遗留键）——体检本就是全库视角，天然的清扫时机，
    // 不受本次 scopes 子集影响。项目键按「真正删掉」判断（同体检记录、自动体检设置的清理口径）：在这次目录清单里、或项目文件夹判为还在，就留——
    // 记忆全在最近删除、还没有自己记忆、列完目录才建的项目都留着；不是项目路径的历史遗留键照旧清。
    // 取清单的那一次没把记忆根看全（WorkspaceDirListing.isRootSeen）时，清单里没有的可能只是没认出来，先留着
    signal?.throwIfAborted()
    const listed = new Set([...listing.entries.map(e => e.workspacePath), ...unlistedWs])
    const heldProjects = new Set<string>()
    const isGone = async (workspacePath: string) => {
      if (!(await (deps.isProjectGone ?? isWorkspaceGone)(listed, workspacePath))) return false
      if (listing.isRootSeen !== true) heldProjects.add(workspacePath)
      return listing.isRootSeen === true
    }
    for (const key of scored.cache.keys()) {
      if (key === GLOBAL_CACHE_KEY) continue
      const workspacePath = key.slice(scopeCacheKey({ kind: 'workspace', workspacePath: '' }).length)
      const isProjectKey = isAbsolute(workspacePath) && scopeCacheKey({ kind: 'workspace', workspacePath }) === key
      if (!isProjectKey || await isGone(workspacePath)) await deps.cache.delete(key)
    }
    // layers=rule 不碰体检结果库（同单个作用域）
    for (const round of (layers !== 'rule' ? resultsDb?.rounds() : undefined) ?? []) {
      if (round === GLOBAL_SCOPE_KEY || round === CROSS_WS_ROUND) continue
      if (!isAbsolute(round) || await isGone(round)) resultsDb?.dropRound(round)
    }
    if (heldProjects.size > 0) log.warn(`[plastic-memory] 记忆根下有核实不了的目录或链接，清单里没有的 ${heldProjects.size} 个项目的体检视图和查过的结论先留着`)

    signal?.throwIfAborted()
    return {
      kind: 'checkup', rows,
      pendingDecisions: { created, existing, items: decisionItems },
      crossLayerConflicts: crossScopeConflicts(scored),
      promoteCandidates, duplicates, notes,
      ...(isCrossWsSkipped ? { isCrossWsSkipped: true as const } : {}),
      ...(results.size > 0 ? { rounds: [...results.values()] } : {}),
      directoryNotes: uniqueNotes([...listingNotes(listing, { includeEmpty: true }), ...data.directoryNotes]),
      message: `全库体检完成：global + ${wsList.length} 个 workspace 各自独立扫描计分${created > 0 ? `，新增 ${created} 个待处理发现` : ''}${partialNote(results.values())}。清理需用户确认后执行：删除用 memory_forget，冲突裁决用 memory_confirm，提升全局用 memory_promote。`,
      ...extras(semanticBatches),
    }
  }

  // 单个作用域：输入用可见集合（global + 本项目）——global 里的问题（含最高危的 secret）对本会话同样生效，
  // 跨作用域的冲突也要双方同在 prompt 里才可判；分数归属的拆分在 memory_health（scoreScope）做。
  const records = inputOf(target)
  const ledger = ledgers.get(scopeKey(target))!
  const notes = notesOf(target)

  // 用户确认过误报的密钥、忽略的建议不列为发现（语义缓存仍存完整结果：取消忽略后不用重扫就能回来）
  const { byId: targetById } = viewOf(target)
  const { kept: findings, ignored } = applyIgnores(dropMisreportedSecrets(ledger.findings, data.holds, id => targetById.get(id)), data.ignores, data.copiesOf)
  const problemIds = new Set(findings.flatMap(f => f.memoryIds))
  const byType: Record<string, number> = {}
  for (const f of findings) byType[f.type] = (byType[f.type] ?? 0) + 1
  const stats = {
    scanned: records.length,
    clean: records.filter(r => !problemIds.has(r.id)).length,
    issues: findings.length,
    byType,
  }

  // global 提升候选：只吃模型主动标的 globalCandidate（不掺 misplaced——它双向，该降级的会被误列）。限流。
  const allCandidates = records.filter(r => r.globalCandidate).map(r => ({ id: r.id, summary: maskSecretSurface(r).summary }))
  const promoteCandidates = {
    items: allCandidates.slice(0, PROMOTE_LIMIT),
    more: Math.max(0, allCandidates.length - PROMOTE_LIMIT),
  }

  const noteSuffix = notes.length > 0 ? `（${notes.map(n => n.text).join('；')}）` : ''
  const scopeLabel = wsPath === undefined ? 'global 记忆'
    : wsPath === currentWs ? '本项目可见记忆'
    : `workspace ${wsPath} 可见记忆`
  const semanticCachedAt = (await deps.cache.get(scopeCacheKey(target)))?.scannedAt ?? null
  // 项目没有自己的记忆、也没有发现（全局记忆的问题照常报）：说没有可体检的内容，不说「发现 0 个问题」
  const owner = wsPath === currentWs ? '本项目' : `workspace ${wsPath}`
  const message = !hasOwnMemories(target) && findings.length === 0
    ? `${owner}没有可体检的内容（还没有自己的记忆，或记忆都在最近删除里）${noteSuffix}。`
    : `扫描${scopeLabel} ${stats.scanned} 条，${issuesText(stats.issues, results.get(scopeKey(target))?.coverage)}${ledger.created > 0 ? `，新增 ${ledger.created} 个待处理发现` : ''}${promoteCandidates.items.length > 0 ? `，${allCandidates.length} 条建议提升全局` : ''}${noteSuffix}。清理需用户确认后执行：删除用 memory_forget，冲突裁决用 memory_confirm，提升全局用 memory_promote。`
  signal?.throwIfAborted()
  return {
    kind: 'single',
    layer: wsPath !== undefined ? 'workspace' : 'global',
    ...(wsPath !== undefined ? { workspacePath: wsPath } : {}),
    findings,
    pendingDecisions: { created: ledger.created, existing: ledger.existing, items: ledger.decisionItems },
    stats, ignoredCount: ignored.length, promoteCandidates,
    semanticCachedAt,
    notes,
    directoryNotes: uniqueNotes([...listingNotes(listing, { includeEmpty: false }), ...data.directoryNotes]),
    message,
    ...(results.size > 0 ? { rounds: [...results.values()] } : {}),
    ...extras(semanticBatches),
  }
}

/** 单个作用域的「发现几个问题」：内容检查没覆盖全时不说「发现 0 个问题」，说查到的部分怎样、还有几条没查。 */
function issuesText(issues: number, coverage: CheckupCoverage | undefined): string {
  if (isCoverageClear(coverage)) return `发现 ${issues} 个问题`
  const unchecked = uncheckedCount(coverage!)
  const rest = unchecked > 0 ? `内容检查还有 ${unchecked} 条没查到` : '内容检查没覆盖全'
  return issues > 0 ? `查到的部分发现 ${issues} 个问题，${rest}` : `查到的部分没有发现问题，${rest}`
}

/** 全库报告里「有几个范围没覆盖全」：都覆盖全了为空串。 */
function partialNote(results: Iterable<ScanRoundResult>): string {
  const partial = [...results].filter(r => !isFullyCovered(r.coverage)).length
  return partial > 0 ? `，其中 ${partial} 个范围的内容检查没覆盖全（见各行）` : ''
}
