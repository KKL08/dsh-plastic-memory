import { isAbsolute } from 'node:path'
import type { CallHandle } from '../capabilities/call.ts'
import type { DreamAgentHost } from '../capabilities/dream-agent.ts'
import type { CommandContextHost } from '../capabilities/caller-identity.ts'
import type { ModelSource } from '../capabilities/models.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import type { ToolResultLimit } from '../capabilities/tool-result-limit.ts'
import type { WorkspaceProjects } from '../capabilities/workspace-projects.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { CasKvTable } from '../kv-table.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { AgentsMdWriter } from '../storage/agents-md.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { detectSecrets, errorLogLine } from '../secrets.ts'
import type { CopyRef, PendingDecisionsStore } from '../governance/decisions.ts'
import { editFingerprint, type SnapshotStore } from '../governance/snapshots.ts'
import { genId, type PendingDecision, type ScanCacheEntry } from '../governance/schema.ts'
import type { AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import type { PendingHoldStore } from '../governance/pending-holds.ts'
import type { ReadInstructions } from '../governance/instructions.ts'
import type { CheckupRecordStore } from '../governance/checkup-records.ts'
import type { AutoCheckupSettingStore } from '../governance/auto-checkups.ts'
import type { DreamsStore } from '../governance/dreams-records.ts'
import type { DreamSnapshots } from '../governance/dream-snapshots.ts'
import type { ModelSelectionStore, ResolvedLlm } from '../governance/background-llm.ts'
import { applyChangeset, hasPendingReceiptsForFinish, isReceiptsUnsettled } from '../tools/changeset.ts'
import { warnLedgerUnread } from '../tools/leftovers.ts'
import type { RelatedRecheckHook } from '../commit-change.ts'
import { basisOf, scopeKeyOf, type ChangeOp } from '../governance/changeset.ts'
import { copyRefOf, legacyIdsOf, locateCopy, locateCopyChecked, workspaceLabel, type CrossWorkspaceRejection, type GovernanceContext } from '../tools/workspace-gate.ts'
import type { ApplyEditOp, DroppedLinksEntry, GuiErrorCode, MemoryCommand, MemoryCommandResult } from './contract.ts'
import type { ViewWriter } from './view-writer.ts'
import type { ReadEventFn } from '../tools/source.ts'
import type { IntervalTimer } from './checkup-run.ts'
import type { ScanCoreDeps } from '../tools/scan.ts'
import type { CheckupSuggestions } from './checkup-suggestions.ts'
import { scopeAt, scopeKey, type Scope } from '../scope.ts'
import type { DialogueRecordStore } from '../storage/dialogue-records.ts'
import type { DreamsConfig } from '../governance/dreams-gate.ts'
import type { ActivityView } from '../governance/session-activity.ts'
import type { DreamsRunResult } from '../tools/dreams-run.ts'
import type { SessionReviewDeps } from '../tools/dreams-review.ts'
import type { NoReviewList } from '../storage/no-review.ts'
import type { SemanticSettings } from './semantic-settings.ts'

export interface MemoryCommandDeps {
  memoryRoot: string
  store: MemoryStore
  decisions: PendingDecisionsStore
  snapshots: SnapshotStore
  cache: CasKvTable<ScanCacheEntry>
  /** 体检记录表：scan 做完给覆盖到的范围写完成记录（发起方界面手动）。 */
  checkups: CheckupRecordStore
  /** 自动体检设置表（set-auto-checkup 写它）。 */
  autoCheckups: AutoCheckupSettingStore
  /** 后台模型的选择表（set-model-selection 写它）。 */
  selections: Pick<ModelSelectionStore, 'set'>
  /** 手动体检用哪个模型：和自动体检同一条解析链（设置里选的 → 宿主默认模型），每次体检现解析。 */
  resolveCheckupLlm: () => Promise<ResolvedLlm>
  /** delete-dialogue-records 调它删对话记录库，删不掉要抛；缺省什么都不做（没接对话记录库）。 */
  deleteDialogueRecords?: () => void
  /** dialogue-records-state 读它的状态；缺省按还没建（没接对话记录库）。 */
  dialogueRecords?: Pick<DialogueRecordStore, 'probe'>
  /** 设置页语义检索的三条命令（semantic-test、semantic-ollama、semantic-state）；缺省回 failed（没接向量层）。 */
  semantic?: Pick<SemanticSettings, 'test' | 'detectOllama' | 'state'>
  /** 配置里检索输出上限的原值（search-output-state 用），用时现读；缺省按默认值。 */
  outputBudget?: () => number
  /** 该调高宿主阈值却没调成时调用，带原因；和检索传同一个，同一种原因合起来只记一次。 */
  onRaiseFailed?: (reason: string) => void
  /** 宿主的官方会话工具现在开没开（search-output-state 用），用时现查，连这次命令所在 agent 的作用域一起查；答 undefined（判断不了）或缺省时结果里不带这一项。 */
  hasHostSessionTools?: (call: CallHandle) => boolean | undefined
  /** set-auto-checkup 写完设置表、重写体检视图后调用：本进程的自动体检调度立刻重算。缺省不通知（没有调度器）。 */
  onAutoCheckupChanged?: () => void
  /** scan 持有范围认领期间的心跳计时；缺省用进程自己的 setInterval。 */
  heartbeat?: IntervalTimer
  /** 主题数上限（organize-index 用，用时读配置）；缺省用默认值。 */
  maxTopics?: () => number
  /** scan 做完之后的后续段（给冲突生成处理建议，不等它跑完就回结果）；缺省不生成。 */
  suggestions?: Pick<CheckupSuggestions, 'run'>
  /** 插件卸载的取消信号：停止手动体检（scan）、补建议、整理索引及 scan 之后的后续段，清空转成任务的命令结果。 */
  signal?: AbortSignal
  /** 建议忽略表（ignore-advice / unignore-advice 写它）。 */
  ignores: AdviceIgnoreStore
  /** 搁置表（hold-unreadable 写它）。 */
  holds: PendingHoldStore
  registry: TypeRegistry
  agentsMd: AgentsMdWriter
  views: Pick<ViewWriter, 'request' | 'rewriteAll' | 'collectViews' | 'requestCheckups'>
  /** 宿主会话（与工具共用同一个适配器，exec 只带 agent）：借来的会话 → workspace、子 agent 深度、会话 id；
   *  在它的 agent 上解析模型（null = 拿不到）；list-models 经它取宿主的模型目录（缺省当宿主没有，列出空表）。 */
  host: CommandContextHost<{ workspacePath: string | undefined; delegationDepth: number; session: { id: string } }> & Pick<ModelSource, 'llmOf'> & Partial<Pick<ModelSource, 'modelCatalog'>>
    // timeline 经它取出处会话的标题；缺省当宿主不给标题
    & Partial<Pick<SessionLogs, 'sessionTitleOf'>>
    // search-output-state 经它取宿主裁剪服务；缺省回 failed
    & Partial<ToolResultLimit>
  /** 按作用域取指令文件（AGENTS.md / CLAUDE.md）：体检、垂直冲突的建议与采纳都按记忆对应的那份，和借来的会话在哪个项目无关。 */
  instructions: ReadInstructions
  /** 增量体检：体检结果库、整次的 token 上限和收尾的清理口径（见 tools/scan.ts ScanToolDeps）。缺省每次整批重查、用默认上限。 */
  incremental?: Pick<ScanCoreDeps, 'checkupCache' | 'vectors' | 'tokenCap' | 'sources' | 'isRelatedRecheckEnabled' | 'isProjectGone'>
  /** 体检开关（用时读配置）；关闭时治理类子命令返回 governance-disabled。缺省视为开启。 */
  isGovernanceEnabled?: () => boolean
  /** 宿主的读事件服务（用时探测，同 memory_source）：生成处理建议时回查两条记忆的出处。缺省或返回 null 时不带出处。 */
  getReadEvent?: () => ReadEventFn | null
  /** 记忆梦境的侧表：撤销梦境的合并组时记下撤销过的结论。缺省不记。 */
  dreams?: Pick<DreamsStore, 'noteUndoneMerges' | 'read'>
  /** 记忆梦境的运行前快照：运行报告按它标出每次运行属于哪一串、能不能还原、还原了没有；还原的两条命令用它；彻底删除之后按它清包；体检、整理主题前按它查有没有做到一半的还原。缺省不标，两条命令回 failed，不清包，体检、整理不查。 */
  dreamSnapshots?: Pick<DreamSnapshots,
    'runChains' | 'isRunRestored' | 'restorableChains' | 'interruptedRestore' | 'interruptedUndo' | 'undoableRestore' | 'isRestoring' | 'planRestore' | 'restore' | 'continueRestore' | 'rollbackRestore'
    | 'undoCounts' | 'undoRestore' | 'packScopes' | 'packsWith' | 'purge'>
  /** 报告按宿主登记查调查会话，普通清单不含这些会话。 */
  investigationSessionStatus?: DreamAgentHost['investigationSessionStatus']
  dreamsConfig?: () => DreamsConfig
  /** 记忆梦境的开关（set-dreams、set-session-review 写它）；缺省时这两条命令回 failed。 */
  dreamsSwitches?: Pick<DreamsStore, 'setEnabled' | 'setSessionReview'>
  /** 开关写完、体检视图重写之后调用：调度器立刻重查一轮。缺省不通知。 */
  onDreamsChanged?: () => void
  /** 立即运行（run-dreams）：调度器和活动表都起好时给出，还没起好或已卸载时为 undefined，命令回 failed。缺省当没有。 */
  dreamsRunner?: () => DreamsRunner | undefined
  /** 「不回看」清单（mark-no-review）：mark 写完标记就经构造时接上的 onMarked 清掉这个会话的对话记录，命令不另清。缺省时回 failed。 */
  noReview?: Pick<NoReviewList, 'mark' | 'unmark'>
  /** list-review-sessions 列会话要用的（会话列表、存档名单、不回看清单、各场会话归哪个项目）；缺省时回 failed。 */
  reviewSessions?: Pick<SessionReviewDeps, 'host' | 'noReview' | 'workspacesOf'>
  /** 工作区各用哪份项目记忆（switch-project、dismiss-project-switch、list-unlinked-projects）；缺省当宿主不按工作区分记忆。 */
  workspaceProjects?: WorkspaceProjects
  /**
   * switch-project 换成之后调用，在写入段里：认换下来那份（from）的对话改认换上的（to）。还有别的工作区在用 from 时不调，
   * 分不出哪些对话是这个工作区的，留给各场对话下一轮自己记。缺省不通知。
   */
  onProjectReplaced?: (from: string, to: string, sessionIds: readonly string[]) => void
  /** 沿关联发复查信号的钩子，随变更集交给落盘原语（见 commit-change.ts）；不给就不发。 */
  relatedRecheck?: RelatedRecheckHook
  log?: MemoryLogger
  now?: () => number
}

/** 立即运行记忆梦境要用的：调度器的手动运行，和活动表此刻的样子（查这个范围有没有会话在跑）。 */
export interface DreamsRunner {
  runNow(scope: Scope, opts?: { yieldOnlyToNew?: boolean }): Promise<DreamsRunResult>
  activity(): Promise<ActivityView>
}

/** 命令成功、失败的两种结果。 */
export type Ok = Extract<MemoryCommandResult, { ok: true }>
export type Err = Extract<MemoryCommandResult, { ok: false }>

/** 拼一份失败结果：错误码给界面选说法，detail 是给人看的原话。 */
export const fail = (cmd: string | undefined, code: GuiErrorCode, detail?: string, rejected?: CrossWorkspaceRejection[]): Err => ({
  ok: false, ...(cmd !== undefined ? { cmd } : {}), code,
  ...(rejected !== undefined ? { rejected: rejected.map(r => ({ id: r.id, workspacePath: r.workspacePath })) } : {}),
  ...(detail !== undefined ? { detail } : {}),
})

/** 体检、整理主题遇到这个范围的还原或撤回没做完：回正忙并带原因，界面按原因换说法。 */
export const restoreUnfinished = (cmd: string): Err => ({ ...fail(cmd, 'busy', '上次的还原没做完。先到记忆梦境的运行记录里处理完，再回来。'), busyReason: 'restore-unfinished' })

/** 带范围的命令先查项目路径：不是绝对路径回 invalid-args（读命令、写命令同一句说明）。 */
export function relativeScopeFailure(cmd: string, scope: { kind: string; workspacePath?: string }): Err | undefined {
  return scope.kind === 'workspace' && !isAbsolute(scope.workspacePath!) ? fail(cmd, 'invalid-args', `项目路径必须是绝对路径：${scope.workspacePath}`) : undefined
}

/** 一次梦境运行所在的那一串还原了没有（稿的采纳判定用）：没接运行前快照时没有串，都算没还原。 */
export function isRunRestoredOf(deps: Pick<MemoryCommandDeps, 'dreamSnapshots'>): (runId: string) => Promise<boolean> {
  const snaps = deps.dreamSnapshots
  return snaps === undefined ? async () => false : runId => snaps.isRunRestored(runId)
}

/** 命令结果里的 droppedLinks：没去掉的时候不带这个字段。 */
export function droppedField(entries: readonly DroppedLinksEntry[]): { droppedLinks?: DroppedLinksEntry[] } {
  return entries.length > 0 ? { droppedLinks: [...entries] } : {}
}

/** 卡片上显示的文件名：显示路径的最后一段。 */
export function fileNameOf(file: string): string {
  return file.split(/[\\/]/).pop() ?? file
}

/** 记忆和卡片加载时的版本对不上：updatedAt 变了（插件写过），或卡片内容指纹变了（手改过文件）。 */
export function isStale(r: MemoryRecord, base: { updatedAt: number; digest: string }): boolean {
  return r.updatedAt !== base.updatedAt || editFingerprint(r) !== base.digest
}

/** 一批里写成的一项：written 是这一项实际提交的那份，之后的回执、结账都按它。 */
export interface BatchWrite { memoryId: string; op: ApplyEditOp['kind']; written: MemoryRecord }

/**
 * 一批里的一项：改写成这四个面，或软删。record 是刚定位到、已核对过等于卡片（或方案依据）版本的那一份：
 * 落盘时在写入段里再按它核对（依据的扫描指纹、要改的字段还是读到时的值）。isSecret 是软删时哪些算含密钥、软删不了（缺省两级都算）。
 */
interface BatchItem {
  record: MemoryRecord
  /** 删除项的 into：这条并进了哪条（融合），历史版本以后归到那条名下。 */
  op: { kind: 'edit'; content: string; name: string; summary: string; tags: string[] } | { kind: 'forget'; into?: MemoryRecord }
}

/** 第一项没做成的原因：锁内发现被改过、已不在，软删时刚被写进密钥，或写入抛错。 */
type BatchFailure = { kind: 'stale' | 'not-found' | 'has-secret'; memoryId: string } | { kind: 'thrown'; error: unknown }

/**
 * 一批的结果：全做成了；或没做成，已做的按回执撤回（kept 是撤回出错、仍是这次写下的；unrecorded 是已被别处接着改过的）。
 * release：这次运行占着整理记录，调用方结完账调它放开。
 */
type BatchResult =
  | { kind: 'done'; runId: string; writes: BatchWrite[] }
  | { kind: 'failed'; runId: string; failure: BatchFailure; kept: BatchWrite[]; unrecorded: string[] }
type BatchOutcome = BatchResult & { release: () => Promise<void> }

/**
 * 整理所选、按方案处理冲突的逐项执行：组成一个变更集交给执行器，每项各占一次写入段、各记一条回执（先记在一条临时的整理记录 runId 上）。
 * 一项对不上整批退：已做的按回执逆序撤回。also 是只核对、不写的记忆（整理所选的「不动」项）：和这一批的每一条一起当依据，
 * 期间任何一条内容变了，后面的都不做。
 */
export async function runBatch(
  items: readonly BatchItem[], also: readonly MemoryRecord[], input: { summary: string; isSecret?: (current: MemoryRecord) => boolean },
  deps: Pick<MemoryCommandDeps, 'store' | 'snapshots' | 'decisions' | 'relatedRecheck'>, now: number,
): Promise<BatchOutcome> {
  const runId = genId('pd')
  // 依据按卡片上的版本指纹比，和进来时的版本核对同一个口径：两处之间落进来的改动（别的会话补证）同样算被改过
  const basis = [...items.map(item => item.record), ...also].map(r => ({ ...basisOf(r), fingerprint: editFingerprint(r) }))
  const ops: ChangeOp[] = items.map(({ record, op }, i) => ({
    id: `o${i + 1}`, memoryId: record.id, scopeKey: scopeKeyOf(record), basis,
    ...(op.kind === 'forget'
      ? { kind: 'forget' as const, ...(op.into !== undefined ? { into: { memoryId: op.into.id, scopeKey: scopeKeyOf(op.into), as: 'merge' as const } } : {}) }
      : {
          kind: 'edit' as const,
          patch: { content: op.content, name: op.name, summary: op.summary, tags: op.tags },
          expect: { content: record.content, name: record.name, summary: record.summary, tags: record.tags },
        }),
  }))
  // 逐项写的这段时间占着整理记录：它已经在账本里，另一个标签页这时撤销它会撤掉前几项、拿走条目，后几项就没有撤销入口了
  const held = await deps.decisions.hold(runId)
  const release = async () => { await held?.().catch(() => {}) }
  try {
    return { ...(await runHeld()), release }
  } catch (error) {
    await release()
    throw error
  }

  async function runHeld(): Promise<BatchResult> {
  const recorded = async () => (await deps.decisions.listSettled()).find(d => d.id === runId)
  try {
    await deps.decisions.addChangeRun(runId, {
      kind: 'edit', summary: input.summary, memoryIds: items.map(item => item.record.id), workspaces: items.map(item => workspaceLabel(item.record)),
    }, 'batch-edited', now)
  } catch (error) {
    // 写进去之后才抛错（清扫过期条目出错）：整理记录已在就接着做
    if ((await recorded().catch(() => undefined)) === undefined) throw error
  }
  const r = await applyChangeset(ops, {
    entryId: runId, by: 'gui', at: now, isSecretChecked: false, isAllOrNothing: true, isUserConfirmed: true, fingerprint: editFingerprint, ...(input.isSecret !== undefined ? { isSecret: input.isSecret } : {}),
  }, deps)
  // 稿和现在的内容一模一样的那一项没有可写的：照做成了算（写下的就是现在这份），不让它从结果里消失
  const unchanged = (memoryId: string) => items.find(item => item.record.id === memoryId)?.record
  const applied = r.outcomes.flatMap((o): BatchWrite[] => {
    if (o.kind === 'applied') return [{ memoryId: o.memoryId, op: o.opKind === 'forget' ? 'forget' : 'edit', written: o.written }]
    const same = o.kind === 'skipped' && o.reason === 'no-change' ? unchanged(o.memoryId) : undefined
    return same === undefined ? [] : [{ memoryId: o.memoryId, op: 'edit', written: same }]
  })
  if (r.isRolledBack !== true) return { kind: 'done', runId, writes: applied }
  const skipped = r.outcomes.find(o => o.kind === 'skipped' && o.reason !== 'no-change')
  // 拼出的记录过不了格式校验不是「被改过」：当出错报，带上原因
  const invalid = skipped?.kind === 'skipped' && (skipped.reason === 'invalid' || skipped.reason === 'link-invalid') ? new Error(skipped.detail ?? '改后的记忆不合格式') : undefined
  const failure: BatchFailure = r.thrown !== undefined || invalid !== undefined || skipped?.kind !== 'skipped'
    ? { kind: 'thrown', error: r.thrown ?? invalid }
    : { kind: skipped.reason === 'gone' ? 'not-found' : skipped.reason === 'has-secret' ? 'has-secret' : 'stale', memoryId: skipped.memoryId }
  return { kind: 'failed', runId, failure, kept: applied.filter(w => r.kept?.includes(w.memoryId) === true), unrecorded: r.unrecorded ?? [] }
  }
}

/**
 * 删掉这些副本之后清账（keep 里的条目留着）：同 forget，缺作用域的旧条目只在这个 id 别处没有副本时按 id 清。
 * isSoftDelete：删的进了最近删除，已结清的撤销记录留着（见 removeByCopies）。
 * 有条目读不出、没清时记一条日志，返回的 isComplete 为假。
 */
export async function clearDeleted(
  deps: Pick<MemoryCommandDeps, 'decisions' | 'store' | 'log'>, deleted: readonly CopyRef[], keep?: string | readonly string[], isSoftDelete = false,
): Promise<{ isComplete: boolean }> {
  const { isComplete } = await deps.decisions.removeByCopies(deleted, { legacyIdsAmong: ids => legacyIdsOf(deps.store, deleted.filter(d => ids.includes(d.memoryId))), ...(keep !== undefined ? { keep } : {}), isSoftDelete })
  if (!isComplete) warnLedgerUnread(deleted.map(d => d.memoryId), deps.log)
  return { isComplete }
}

/** 整理记录收尾：先把等着补记的回执补上；还补不上、或操作日志读不出时抛错，整理记录不动（见 isReceiptsUnsettled）。 */
const finishRun = (runId: string, input: Parameters<PendingDecisionsStore['finishChangeRun']>[1], deps: Pick<MemoryCommandDeps, 'decisions' | 'store'>) =>
  deps.store.writeSection(() => deps.decisions.finishChangeRun(runId, input, undefined, () => hasPendingReceiptsForFinish(deps.store, runId)))

/** 一批全退回之后把整理记录移出账本。移不掉的（还有回执等着补记、读不出、写不进）记一条日志、留着，命令照原来的结果答。 */
export async function dropEmptyRun(runId: string, deps: Pick<MemoryCommandDeps, 'decisions' | 'store' | 'log'>): Promise<void> {
  await finishRun(runId, { writes: [] }, deps).catch((error: unknown) => {
    (deps.log ?? console).warn(`[plastic-memory] 整理记录 ${runId} 没有移出账本：${errorLogLine(error)}`)
  })
}

/**
 * 一批的结账：删除项按实际删掉的副本清掉指向它们的账本条目（同 forget，keepId 那条留着），再把那条整理记录收尾（补上给旧版本读的整条回执）。
 * 一项都没留下的，整理记录移出账本，返回 undefined。整理记录此刻读不出、或回执一条都还没补记上的也返回 undefined：
 * 改动已经写下，整理记录和上面的回执没动，只是这次给不出撤销入口。
 */
export async function settleBatch(
  runId: string, writes: readonly BatchWrite[], deps: Pick<MemoryCommandDeps, 'decisions' | 'store' | 'log'>, keepId?: string,
): Promise<PendingDecision | undefined> {
  try {
    const forgotten = writes.filter(w => w.op === 'forget').map(w => copyRefOf(w.written))
    if (forgotten.length > 0) await clearDeleted(deps, forgotten, keepId === undefined ? runId : [runId, keepId], true)
    return await finishRun(runId, { writes, summary: `整理所选 ${writes.length} 条`, workspaces: writes.map(w => workspaceLabel(w.written)) }, deps)
  } catch (error) {
    // 收尾抛错时重读账本：整理记录在、回执也在，就算记上了（撤销按回执做，不靠收尾补的那几项）
    const recorded = (await deps.decisions.listSettled().catch(() => [])).find(d => d.id === runId)
    if (recorded?.changes !== undefined && recorded.changes.length > 0) return recorded
    if (isReceiptsUnsettled(error) || (await deps.decisions.getChecked(runId).catch(() => undefined))?.kind === 'unreadable') {
      ;(deps.log ?? console).warn(`[plastic-memory] 整理记录 ${runId} 没有收尾，这次给不出撤销入口：${errorLogLine(error)}`)
      return undefined
    }
    throw error
  }
}

/** 定位到的记忆都在同一个作用域。 */
export const isOneScope = (records: readonly MemoryRecord[]) => new Set(records.map(r => scopeKey(scopeAt(r.workspacePath)))).size <= 1

/** 某几条命令解析后的参数。 */
export type CommandOf<K extends MemoryCommand['cmd']> = Extract<MemoryCommand, { cmd: K }>

/** 写入段结束后才做的后续：返回的字段并进成功的结果。 */
export type AfterSectionJob = () => Promise<Pick<Ok, 'isPartial'>>

/** 过了各道门之后，一次命令执行的上下文：各组的处理函数都从它取。now 是命令开头的时刻。 */
export interface CommandContext {
  deps: MemoryCommandDeps
  cmd: MemoryCommand['cmd']
  gov: GovernanceContext
  exec: CallHandle
  now: number
}

/** 不止一组命令要用的：执行器的依赖、失败结果的几种写法、记忆的定位与版本核对。 */
export function commandTools({ deps, cmd, gov, now }: CommandContext) {
  const executorDeps = {
    store: deps.store, decisions: deps.decisions, snapshots: deps.snapshots, relatedRecheck: deps.relatedRecheck, log: deps.log, instructions: deps.instructions, exceptions: deps.incremental?.checkupCache, now: () => now,
    ...(deps.dreamSnapshots !== undefined ? { dreamSnapshots: deps.dreamSnapshots } : {}),
  }
  const notFound = (what: string) => fail(cmd, 'not-found', `不存在或已处理：${what}`)
  /** 界面落后于磁盘（卡片版本对不上、要动的已经不在）：失败结果带上是哪几条，界面据此等视图换成最新内容。 */
  const behind = (code: 'stale' | 'not-found', memoryIds: readonly string[], detail: string): Err => ({ ...fail(cmd, code, detail), memoryIds: [...memoryIds] })
  /** 与 memory_save 同口径：要写进去的四个面一起查，高危直接拦，疑似等用户确认后带 allowSecret 重发。 */
  const editSecretsProblem = (edits: readonly { content: string; name: string; summary: string; tags: string[] }[], allowSecret: boolean | undefined): Err | undefined => {
    const hits = detectSecrets(edits.map(f => `${f.content}\n${f.name}\n${f.summary}\n${f.tags.join(' ')}`).join('\n'))
    const names = (severity: 'critical' | 'suspected') => [...new Set(hits.filter(h => h.severity === severity).map(h => h.name))].join('、')
    if (names('critical') !== '') return fail(cmd, 'secret-critical', `检测到高危密钥（${names('critical')}），未保存`)
    if (names('suspected') !== '' && allowSecret !== true) return fail(cmd, 'secret-suspected', `检测到疑似密钥（${names('suspected')}），未保存；确认不是密钥后带 allowSecret 重发`)
    return undefined
  }
  const isErr = (v: unknown): v is Err => typeof v === 'object' && v !== null && 'ok' in v && v.ok === false
  /** 命令带了作用域就只认那一份，否则按借来的会话定位（当前项目优先）。 */
  const locate = (memoryId: string, scope: Scope | undefined) =>
    scope === undefined ? deps.store.get(memoryId, { workspacePath: gov.workspacePath }) : locateCopy(deps.store, memoryId, scope)
  /** 同 locate，分开「确认没有」和「读不出」：删除入口用，读不出的不能说成不存在。 */
  const locateToDelete = (memoryId: string, scope: Scope | undefined) => locateCopyChecked(deps.store, memoryId, scope ?? { workspacePath: gov.workspacePath })
  /**
   * 「整理所选」各命令的定位与核对：按页面上那一份定位，都还在用（否则 not-found）、在同一个作用域（否则 invalid-args）、
   * 版本和卡片对得上（否则 stale）；not-found、stale 带上是哪几条。都过了返回定位到的记忆，顺序同 refs。
   */
  const locateBatch = async (refs: readonly { memoryId: string; layer?: Scope | undefined; base: { updatedAt: number; digest: string } }[]): Promise<MemoryRecord[] | Err> => {
    const located = await Promise.all(refs.map(ref => locate(ref.memoryId, ref.layer)))
    const gone = refs.filter((_, i) => located[i]?.status !== 'active').map(ref => ref.memoryId)
    if (gone.length > 0) return behind('not-found', gone, `不存在或已处理：${gone.join('、')}`)
    const records = located as MemoryRecord[]
    if (!isOneScope(records)) return fail(cmd, 'invalid-args', '选中的记忆不在同一个作用域（全局和项目、或不同项目混在一起）')
    const staleIds = refs.filter((ref, i) => isStale(records[i]!, ref.base)).map(ref => ref.memoryId)
    if (staleIds.length > 0) return behind('stale', staleIds, '有记忆刚被改过，界面已换成最新内容。未做任何改动')
    return records
  }

  return { executorDeps, notFound, behind, editSecretsProblem, isErr, locate, locateToDelete, locateBatch }
}
