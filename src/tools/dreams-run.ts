import type { DreamsCheckup } from '../storage/schema.ts'
import { memoryRecordSchema, type MemoryRecord } from '../record-schema.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { ScopeReadResult } from '../storage/table.ts'
import { ledgerLabel, scopeKey, type Scope } from '../scope.ts'
import { applyChangeset, hasPendingReceiptsForFinish, isOnDisk, settleOpenGroups, type ApplyOptions, type ApplyResult, type ChangesetDeps, type OpOutcome } from './changeset.ts'
import { CREATE_RECEIPT_FIELDS, copyKey, occupiesQuota, scanFingerprint, scopeKeyOf, type ChangeOp, type OpBasis } from '../governance/changeset.ts'
import type { PlanWrite } from '../governance/decisions.ts'
import type { DreamsEnd, DreamsResult, SessionReviewReport } from '../governance/schema.ts'
import { CHANGE_RECEIPT_STEP, INDEX_RECEIPT_STEP, changeReceiptStep, indexReceiptStep, ledgerSteps } from '../governance/op-steps.ts'
import { isCompleteRead, newWriteOp, type IndexOpOutcome, type LocatedFile, type OpStep } from '../storage/table.ts'
import type { IndexOp, IndexPlan } from '../topic-ops.ts'
import { ModelSelectionUnreadable, type ResolvedLlm } from '../governance/background-llm.ts'
import { modelError, type SemanticLlm } from '../governance/semantic-scan.ts'
import type { DreamsCause } from '../base/shapes.ts'
import { DREAMS_INITIATOR } from '../governance/write-gate.ts'
import { changeQuota, countChanges, dreamContentFingerprint, dreamsGate, resolveDreamsEnabled, usageWithin, type DreamsConfig } from '../governance/dreams-gate.ts'
import { chainIdOf, type DreamsLastResult, type DreamsState, type DreamsStore } from '../governance/dreams-records.ts'
import type { DreamSnapshots } from '../governance/dream-snapshots.ts'
import { ACTIVITY_REREAD_MS, isAnyRunning, type ActivityView } from '../governance/session-activity.ts'
import { locateCopy } from './workspace-gate.ts'
import { drillReportOf, isDrillLogEmpty, newDrillLog, type DrillLog } from '../governance/drill-down.ts'
import { writeGate } from '../governance/write-gate.ts'
import { byPosition } from '../storage/table.ts'
import { layerOf, newVersionId, type HistoryVersion } from '../storage/history.ts'
import { hasSecret, maskDiagnostic } from '../secrets.ts'

/**
 * 记忆梦境的一次运行：认领范围 → 认领后确认 → 记开始 → 收尾上次留下的 → 读基线 → 按运行计划逐步做 → 记结果 → 放认领。
 * 步骤只经 ctx 写记忆、调模型、记用量；让路（有会话开始跑）和认领被接手都在步骤之间、操作之间停下。
 */

/** 一次 ctx.apply 最多这么多个操作：账本条目的占用 60 秒不刷新算残留，一次不能做太久。 */
export const DREAMS_APPLY_MAX_OPS = 20
/** 运行期间隔这么久查一次要不要让路（本进程的状态取内存里的，别的进程的按活动表的重读间隔）。 */
export const DREAMS_YIELD_POLL_MS = 2_000
/** 运行结果里最多列这么多条跳过的操作（总数另记）。 */
export const DREAMS_SKIPPED_MAX = 50

/** 原因里原话的上限：和处理矛盾的理由同一个长度（governance/dreams-tiers.ts TIER_REASON_MAX），状态块悬停读得完。 */
const DREAMS_CAUSE_MESSAGE_MAX = 200

/** 拿不到可用的模型：这次运行按没做完收，不计连续出错。 */
export class DreamsModelUnavailable extends Error {
  constructor() {
    super('没有可用的模型')
    this.name = 'DreamsModelUnavailable'
  }
}

/** 记录里的没做完已不是这次运行（认领过期后别的进程接手、开始了新的一次）：这次按认领被接手收，不再写任何记录。 */
export class DreamsRunTakenOver extends Error {
  constructor() {
    super('这次运行已被别的进程接手')
    this.name = 'DreamsRunTakenOver'
  }
}

/** 这次运行的批次条目不在账本里了（运行期间被用户撤销）：后面的操作没处记回执，不能再写。 */
export class DreamsEntryGone extends Error {
  constructor() {
    super('这次运行的批次条目已被撤销')
    this.name = 'DreamsEntryGone'
  }
}

export interface DreamsStepContext {
  /** 只有进入体检步骤才设置；运行收尾一并保存，未到达时保留旧值。 */
  checkup?: DreamsCheckup
  /**
   * 这个范围下次运行的注意事项（还原时用户写下的意见原文）：读基线之前读到就设置。梦境自己的模型调用（ask、askOnce）
   * 把它接在系统提示词末尾（见 withRestoreNote）；体检一步不带。
   */
  restoreNote?: string
  scope: Scope
  runId: string
  startedAt: number
  /** 上次做完之后内容变了的记忆数；unknown：做完过但基线不可用。 */
  changes: number | 'unknown'
  /** 没有串号的旧续跑无法累计调查用量。 */
  chainId?: string
  /** 本次已走调查路径，原来的下钻和处理矛盾应跳过。 */
  isInvestigated: boolean
  /** 除卸载外，让路、丢失认领也要立刻打断在途的调查请求。 */
  investigationSignal: AbortSignal
  /** 建会话期间被取消，运行按让路收尾。 */
  yieldInvestigation(): void
  /** 已经扣除这次运行之前各步的用量，零上限表示不限。 */
  weeklyTokensLeft(): number
  /** 整次运行收尾后用同一个待处理结果通知各场。 */
  acknowledgements: Array<(hasPending: boolean) => Promise<void>>
  /** 以前没做完的运行留下的账本条目（已收尾；没应用过操作的不在账本里）；重跑时据此看上次已经生效了什么。 */
  previousEntryIds: readonly string[]
  /** 这次运行的账本条目；还没应用过变更集时没有。 */
  entryId(): string | undefined
  /** 该停了（让路、认领被接手、取消）。步骤拿到模型回复之后、动手之前查一次；查到为真这一步就算没做完。 */
  shouldStop(): boolean
  /** 这次运行的取消信号（插件卸载）：调模型时带上。 */
  signal?: AbortSignal
  /**
   * 应用变更集：回执记到这次运行的条目上，操作之间会查要不要停。一次不超过 DREAMS_APPLY_MAX_OPS 个操作。
   * 写成了的记忆顺手记进这次运行的基线：梦境自己的改动下次不算「内容变了」。
   * 这次运行的条目中途被撤销、移出账本了：抛 DreamsEntryGone，这次运行按出错收（不再往下写）。
   */
  apply(ops: readonly ChangeOp[], opts?: Pick<ApplyOptions, 'anchor' | 'asOf' | 'fingerprint' | 'isSecret' | 'afterCommit' | 'isEditMeta'>): Promise<ApplyResult>
  /**
   * 对这个范围的主题索引做一个操作（见 MemoryStore.applyIndexOp）：回执记到这次运行的条目上，提交点是第一个改写的索引文件。
   * 落盘前按当下的索引核对，对不上的跳过，什么都不写。条目中途被撤销了抛 DreamsEntryGone。
   * 只挪索引行、不写记忆文件，不占改动量（上限保护的是记忆内容，索引操作能随批次整批撤销）。
   * basis 是交给模型那一刻读到的记忆（id → 扫描指纹）：给了就在写入段里复核要挪动的成员，有一条不在里面、不在用了或内容变了，
   * 跳过（code 'basis-changed'）。锁不在复核里：锁只管记忆文件，锁定的记忆的索引行照样能挪。
   */
  applyIndex(op: IndexOp, opts: { maxTopics: number; basis?: ReadonlyMap<string, string> }): Promise<IndexOpOutcome>
  /**
   * 这次运行还能再改动几条记忆。上限是本范围在用条数乘 maxChangeRatio（不低于 CHANGE_FLOOR），各步按操作产生的先后共用；
   * 只算改写或软删了记忆文件的（applyIndex 不算），同一条记忆做几个操作只算一条；只算写下了、没撤回的。
   * 让路、出错之后的续跑接着扣上次用掉的。apply 自己按它把关，超出的跳过（reason 'quota'）。
   */
  quotaLeft(): number
  /** 这条记忆这次还能动：这次已经改动过它（不再占名额），或者还有名额。 */
  canChange(memoryId: string): boolean
  /** 本范围已经占过改动名额的记忆，按记忆编号查重。 */
  readonly changedIds: ReadonlySet<string>
  /** 这条记忆上一次做完之后内容变了（没做完过、基线不可用时都算变了）。按这次运行开始时读到的比。 */
  isChanged(memoryId: string): boolean
  /** 上一次做完时的基线里有几条记忆；没做完过、基线不可用时是 0。 */
  baselineSize(): number
  /** 这几条记忆这次没处理到（名额用完、没交给模型或模型给的操作因名额跳过）：不进这次的基线，下次仍算变了。 */
  markUnprocessed(memoryIds: Iterable<string>): void
  /**
   * 这几条记忆留给下次运行（合并成功落盘的存活那条）：这次运行后面的步骤不再交给模型（合并组还能单撤），
   * 这次的基线里不留它，下次运行一定算变了。
   */
  holdForNextRun(memoryIds: Iterable<string>): void
  /** 这条记忆这次已留给下次运行（见 holdForNextRun）。 */
  isHeldForNextRun(memoryId: string): boolean
  /**
   * 记一条跳过的操作，列进这次运行的结果（模型给的值不能用之类，reason 用短代码）。isCounted 为假：连带结果（同一件事另有一条记着原因）
   * 或本来就没事可做，照记明细和总数，不计进按原因的处数。
   */
  skip(item: { kind: string; target: string; reason: string; isCounted?: boolean }): void
  /**
   * 这一步这次没做完，但不是出错（如读不全、推迟到下次）：这一步的状态留 not-run，跳过清单记一条（kind 'step'，target 是步骤名）。
   * 其余步骤和整次运行照常做、照常记做完；不按出错收，不退避。
   */
  notDone(reason: string): void
  /**
   * 这一步有没处理完的（模型回复读不出、读不全）：这一步的状态留 not-run，跳过清单记一条（kind 'step'），其余步骤照常做，
   * 整次运行按出错收（连续出错次数加一、按退避重试）。
   */
  fail(reason: string, failure?: ReturnType<typeof modelError>): void
  /**
   * 把一对直接处理掉的矛盾记到这次运行的批次条目上（梦境报告读它；重要的排在前面，见 PendingDecisionsStore.appendDreamsResult）。
   * 和 apply 一样占住条目写，写在 store.writeSection 里（和回执的补记、撤销整批互斥）；条目中途被撤销、移出账本了抛 DreamsEntryGone。
   */
  recordResult(result: DreamsResult): Promise<void>
  /**
   * 追加一段回看补记报告到这次运行的批次条目上（见 PendingDecisionsStore.appendReviewReport）；条目还没有时建一条。
   * 同 recordResult 占住条目、写在写入段里；条目中途被撤销了抛 DreamsEntryGone。
   */
  recordReview(segment: Pick<SessionReviewReport, 'sessions' | 'items' | 'unavailable'>): Promise<void>
  /**
   * 这次运行的下钻账：各步共用一份（名额、试过的锚、读过的存档会话、读不到的锚、补上的、交给用户的）。
   * 运行收尾（记结果）时不为空就记进批次条目的下钻报告（drillReportOf），批次条目还没有时建一条；记不上时这次按出错收，下次运行重做。
   */
  readonly drillLog: DrillLog
  /**
   * 在一条记忆名下补回一个过去的历史版本（versionKind recovered，不经变更集，记忆文件不动）。先查要不要停，再占住批次条目、进写入段：
   * 按 basis 的作用域键和 id 找到这一份，按位置算仍在用、扫描指纹等于 basis、写入许可放行（锁定的不写）、这一层的历史读全了，
   * build 拼出的版本记录不含疑似密钥（hasSecret），才先在批次条目上记回执（appendRecoveredVersion）、再写版本文件。
   * 不占改动量。跳过的（stopped 除外）记进这次运行的跳过清单（kind recover-version，target 是记忆 id）。
   * 条目中途被撤销了抛 DreamsEntryGone；写版本文件出错原样抛出（回执留着，撤销时找不到那一版照样拿掉回执）。
   */
  recoverVersion(input: RecoverVersionInput): Promise<RecoverVersionOutcome>
  /**
   * 后台新建一条记忆（回看补记用；变更集的新建要从已有的一条继承，用不了）。先查要不要停，再占住批次条目、进写入段：
   * recheck（调用方的写前复核，返回不写的原因）→ 记录过 memoryRecordSchema → 不含密钥（hasSecret，两级都算）→ store.create，
   * 提交后的步骤是新建回执（记到这次运行的条目上，撤销是软删这一条）加 afterCommit 给的 → finishOp。receiptOp 是这次写入的操作 id（回执的 op）。写方法抛错时按提交标记认落没落盘，
   * 落了的同样留给下次运行，错误原样抛出。写成的这条留给下次运行（holdForNextRun）。不占改动量。
   * 跳过的（stopped 除外）记进跳过清单（kind create，target 是记忆 id）。条目中途被撤销了抛 DreamsEntryGone。
   */
  create(input: CreateInput): Promise<CreateOutcome>
  /** 这次运行用的模型（一次运行只解析一次）。拿不到抛 DreamsModelUnavailable。 */
  llm(): Promise<SemanticLlm>
  /** 一次模型调用用了这么多 token：立刻记进七天用量。 */
  addUsage(tokens: number): Promise<void>
}

/** 补回一个历史版本要的：操作 id（`<运行 id>:drill:<序号>`，进回执和版本的写入清单）、读到这条记忆时的依据、这一版的结束时刻、拼版本的函数。 */
export interface RecoverVersionInput {
  op: string
  basis: OpBasis
  /** 这一版的结束时刻：版本标识按它取（newVersionId，避开这一层已有的）。 */
  endedAt: number
  /** 拿锁内重读到的这一份和定好的版本标识拼出要写的版本（下钻用 recoveredVersion）；写入清单里带着 op。 */
  build: (current: MemoryRecord, versionId: string) => HistoryVersion
}

/**
 * 在批次条目 entryId 名下补回一个历史版本（梦境运行里的 ctx.recoverVersion 和用户采纳下钻补回稿共用，在写入段里调用）：
 * 按 basis 的作用域键和 id 在 scope 里找到这一份，按位置算仍在用、扫描指纹等于 basis、写入许可对 initiator 放行、这一层的历史读全了，
 * build 拼出的版本记录不含疑似密钥（hasSecret），才先在条目上记回执（appendRecoveredVersion）、再写版本文件。
 * 读完历史、记回执之前再定位一次、按同一个比较复核（不拿锁的手改可能落在复核和写之间），版本按这次读到的拼。
 * 条目已不在回 entry-gone（调用方定怎么收）；写版本文件出错原样抛出（回执留着，撤销时找不到那一版照样拿掉回执）。
 */
export async function writeRecoveredVersion(
  entryId: string, scope: Scope, input: RecoverVersionInput, initiator: string,
  deps: { store: Pick<MemoryStore, 'locate' | 'history'>; decisions: Pick<DreamsRunDeps['decisions'], 'appendRecoveredVersion'>; now: () => number },
): Promise<RecoverVersionOutcome | { kind: 'entry-gone' }> {
  const found = await deps.store.locate(input.basis.memoryId, scope)
  const blocked = recoverBlock(found, input.basis, initiator, deps.now())
  if (blocked !== undefined) return { kind: 'skipped', reason: blocked }
  const layer = layerOf(found!)
  const listing = await deps.store.history.list(layer, found!.record.id)
  if (!listing.isComplete) return { kind: 'skipped', reason: 'history-unreadable' }
  const again = await deps.store.locate(input.basis.memoryId, scope)
  const changed = recoverBlock(again, input.basis, initiator, deps.now())
  if (changed !== undefined) return { kind: 'skipped', reason: changed }
  const versionId = newVersionId(input.endedAt, listing.versions.map(v => v.versionId))
  const version = recoveredVersionAt(again!, versionId, input.build)
  if (version === undefined) return { kind: 'skipped', reason: 'has-secret' }
  // 上次写好后中断，重跑又交同一段历史：已经有了就不再写第二份。
  if (listing.versions.some(v => v.record.content === version.record.content && v.record.factTime === version.record.factTime)) return { kind: 'skipped', reason: 'handled-before' }
  const isNoted = await deps.decisions.appendRecoveredVersion(entryId, { op: input.op, memoryId: found!.record.id, scopeKey: input.basis.scopeKey, versionId, at: deps.now() })
  if (!isNoted) return { kind: 'entry-gone' }
  await deps.store.history.write(layer, version)
  return { kind: 'applied', versionId }
}

/**
 * 补回的那一版还能不能写到这一份上：找到了、作用域键等于 basis、按位置算仍在用、扫描指纹等于 basis、写入许可对 initiator 放行。
 * 能写回 undefined，否则回跳过的原因。首次补回（writeRecoveredVersion）和采纳补回稿时补写回执里那一版用同一个比较。
 */
export function recoverBlock(found: LocatedFile | undefined, basis: OpBasis, initiator: string, now: number): 'gone' | 'basis-changed' | 'locked' | undefined {
  if (found === undefined || scopeKeyOf(found.record) !== basis.scopeKey || byPosition(found).status !== 'active') return 'gone'
  if (scanFingerprint(found.record) !== basis.fingerprint) return 'basis-changed'
  if (writeGate(initiator, found.record, now) === 'locked') return 'locked'
  return undefined
}

/** 按定好的版本标识拼出要补回的那一版；含疑似密钥（hasSecret）时不给，不写。 */
export function recoveredVersionAt(found: LocatedFile, versionId: string, build: RecoverVersionInput['build']): HistoryVersion | undefined {
  const version = build(found.record, versionId)
  return hasSecret(version.record) ? undefined : version
}

/** 后台新建要的：拼好的记录（id 定好）、写入段里的复核、提交后接在回执后面的步骤。 */
export interface CreateInput {
  record: MemoryRecord
  recheck: () => Promise<string | undefined>
  afterCommit: () => readonly OpStep[]
  /** 跳过的这个原因算不算一处（见 DreamsStepContext.skip 的 isCounted）；不给都算。整段停下的连带结果由调用方说不算。 */
  isCounted?: (reason: string) => boolean
}

/** created：写下了，receiptOp 是这次写入的操作 id（回执的 op，单撤按它认）；skipped：没写，reason 是 stopped、invalid、has-secret 或复核给的原因。 */
export type CreateOutcome = { kind: 'created'; memoryId: string; receiptOp: string } | { kind: 'skipped'; reason: string }

/** applied：写下了，versionId 是版本标识；skipped：没写，原因见 DreamsStepContext.recoverVersion。 */
export type RecoverVersionOutcome =
  | { kind: 'applied'; versionId: string }
  | { kind: 'skipped'; reason: 'stopped' | 'gone' | 'basis-changed' | 'locked' | 'history-unreadable' | 'has-secret' | 'handled-before' }

export interface DreamsStep {
  name: string
  /** 为真：没有新变化、上次也做完了的时候跳过（不调模型）。 */
  needsChanges: boolean
  run(ctx: DreamsStepContext): Promise<void>
}

export type DreamsRunKind = 'completed' | 'yielded' | 'failed' | 'busy' | 'not-due' | 'lost' | 'model-unavailable' | 'disabled'

export interface DreamsRunResult {
  kind: DreamsRunKind
  runId?: string
  steps: Array<{ name: string; state: 'done' | 'skipped' | 'not-run' }>
  usageTokens: number
  modelFallback?: { to: 'checkup' | 'default'; reason: string }
  entryId?: string
}

export interface DreamsRunOptions {
  /** auto：调度到点；manual：用户点的立即运行（不看间隔、变化、空闲，也不看这个范围的开关）。 */
  by: 'auto' | 'manual'
  /** 只在手动时有意义：只对运行开始之后才开始跑的会话让路，开始前就在跑的不算。 */
  yieldOnlyToNew?: boolean
  /** 取消（插件卸载）：在下一个检查点停，按认领被接手处理，不写记录。 */
  signal?: AbortSignal
}

export interface DreamsRunDeps extends ChangesetDeps {
  dreams: DreamsStore
  /** 认领这个范围并保持心跳（和体检、整理索引同一个认领）；被接手时调 onLost。 */
  claimScope: (scope: Scope, onLost: () => void) => Promise<{ release: () => Promise<void> } | { busy: Scope }>
  /**
   * 记下开始之后、第一步之前调一次（重写体检视图：认领时开始还没记下，视图要到这时才写得出正在运行）。
   * 走不到记开始的不调；抛错时这次运行按出错收。不给：不通知。
   */
  onBegun?: () => Promise<void>
  /** 各进程合起来的活动（ActivityBoard.view）。 */
  activity: (maxAgeMs: number) => Promise<ActivityView>
  resolveLlm: () => Promise<ResolvedLlm>
  config: () => DreamsConfig
  /** 改动量上限的最低条数，缺省 CHANGE_FLOOR；只有测试会传别的值。 */
  changeFloor?: number
  /** 治理的总开关。 */
  isGovernanceEnabled: () => boolean
  plan: readonly DreamsStep[]
  /**
   * 回看补记的未回看用户消息数（认领后复查和调度预查用，见 tools/dreams-review.ts countUnreviewed）；不生效、读不了时为 0。
   * 不给：没接回看补记，门槛不看这一项。
   */
  countUnreviewed?: (scope: Scope, state: DreamsState) => Promise<number>
  /**
   * 运行前快照（governance/dream-snapshots.ts）：记开始时开串或续串，第一次可能写记忆之前给这一串拍包，一串做完时没有回执就删包。
   * 也管下次运行的注意事项：读基线之前读，一串做完时用掉。不给：不拍，也不带注意事项。
   */
  preRunSnapshots?: Pick<DreamSnapshots, 'begin' | 'needsPack' | 'take' | 'finish' | 'isRestoring' | 'nextRunNote' | 'spendNextRunNote'>
  interval: (callback: () => void, delayMs: number) => () => void
  now: () => number
  newRunId: () => string
  log?: MemoryLogger
}

/**
 * 这个范围在用记忆的内容指纹（记忆 id → 指纹），只读这一层（项目范围不带全局）。读不全（见 isCompleteRead）
 * 返回 undefined：不知道少了哪些，不能拿它当基线、也不能拿它数变化。
 * 一层里同一个 id 有几份在用副本时，几份的指纹排序后拼在一起。
 */
export async function readDreamMarks(store: Pick<MemoryStore, 'readRaw'>, scope: Scope): Promise<Record<string, string> | undefined> {
  const read = await store.readRaw(scope)
  return isCompleteRead(read) ? marksOf(read) : undefined
}

/** 一次读全了的读取里在用记忆的内容指纹（见 readDreamMarks）。 */
function marksOf(read: Pick<ScopeReadResult, 'records'>): Record<string, string> {
  const byId = new Map<string, string[]>()
  for (const { record } of read.records) {
    if (record.status !== 'active') continue
    byId.set(record.id, [...(byId.get(record.id) ?? []), dreamContentFingerprint(record)])
  }
  return Object.fromEntries([...byId].map(([id, prints]) => [id, prints.sort().join('+')]))
}

/**
 * 这个范围读不全时抛的错。列得出、读不到的文件（失效符号链接这类）带上路径，只进日志，用户和维护者据此找到是哪个文件。
 * 文件名取自记忆名，可能带密钥：每条路径先遮过。
 */
export function incompleteScopeError(read: Pick<ScopeReadResult, 'listedUnread'>): Error {
  const unread = read.listedUnread ?? []
  return new Error(unread.length === 0 ? '这个范围的记忆读不全' : `这个范围的记忆读不全，读不到：${unread.map(maskDiagnostic).join('、')}`)
}

/**
 * 上次做完之后内容变了的记忆数（调度预查和认领后确认共用）。unknown：这个范围的记忆读不全，或做完过但基线不可用，
 * 不知道变了多少；门槛按够数算，读不全的由运行在读基线那一步按出错收。
 */
export async function countDreamChanges(deps: { store: Pick<MemoryStore, 'readRaw'>; dreams: Pick<DreamsStore, 'baseline'> }, scope: Scope, completedRunId: string | undefined): Promise<number | 'unknown'> {
  const marks = await readDreamMarks(deps.store, scope)
  const baseline = await deps.dreams.baseline(scope, completedRunId)
  return marks === undefined || baseline.kind === 'unavailable' ? 'unknown' : countChanges(baseline.kind === 'ok' ? baseline.marks : undefined, marks)
}

const NOTHING: Pick<DreamsRunResult, 'steps' | 'usageTokens'> = { steps: [], usageTokens: 0 }

export async function runDreams(scope: Scope, opts: DreamsRunOptions, deps: DreamsRunDeps): Promise<DreamsRunResult> {
  const log = deps.log ?? console
  const isManual = opts.by === 'manual'
  if (!deps.isGovernanceEnabled()) return { kind: 'disabled', ...NOTHING }

  // 1 认领
  let isLost = false
  const investigation = new AbortController()
  const claim = await deps.claimScope(scope, () => {
    isLost = true
    investigation.abort()
  })
  if ('busy' in claim) return { kind: 'busy', ...NOTHING }
  let stopPolling: (() => void) | undefined
  try {
    // 2 认领后确认：别的进程可能刚做完、刚关掉
    const state = await deps.dreams.read()
    if (!state.isComplete) {
      log.warn('[plastic-memory] 记忆梦境的记录读不全，这次不运行')
      return { kind: 'not-due', ...NOTHING }
    }
    if (!isManual && !resolveDreamsEnabled(state.settings, scope).isEnabled) return { kind: 'disabled', ...NOTHING }
    const record = state.records.get(scopeKey(scope))
    const gate = { config: deps.config(), record, usageRuns: state.usageRuns, isManual }
    if (!dreamsGate({ ...gate, now: deps.now() }).pass) return { kind: 'not-due', ...NOTHING }
    // 自动的再数一遍变化：调度预查之后、认领到之前，前台可能删改过，或别的进程刚做完
    if (!isManual) {
      const changes = await countDreamChanges(deps, scope, record?.completed?.runId)
      // 变化不够数才数未回看的消息（要读会话日志，比数变化贵）
      const byChanges = dreamsGate({ ...gate, now: deps.now(), changes })
      if (!byChanges.pass) {
        if (byChanges.reason !== 'no-changes') return { kind: 'not-due', ...NOTHING }
        const unreviewed = await deps.countUnreviewed?.(scope, state)
        if (unreviewed === undefined || !dreamsGate({ ...gate, now: deps.now(), changes, unreviewedMessages: unreviewed }).pass) return { kind: 'not-due', ...NOTHING }
      }
    }
    // 认领在这期间被接手、被取消：不记开始（那会盖掉接手那次的记录）
    if (isLost || opts.signal?.aborted === true) return { kind: 'lost', ...NOTHING }
    // 这个范围有做到一半的还原：处理完之前不运行，也不记开始（记了就成了没做完的运行，挡住还原）。不看开关
    if (await deps.preRunSnapshots?.isRestoring(scope) === true) return { kind: 'busy', ...NOTHING }

    // 3 记开始
    const runId = deps.newRunId()
    const startedAt = deps.now()
    const result: DreamsRunResult = { kind: 'failed', runId, steps: deps.plan.map(step => ({ name: step.name, state: 'not-run' as const })), usageTokens: 0 }
    let previous: Awaited<ReturnType<DreamsStore['begin']>>
    // 这次运行所在那一串的运行前快照（串的第一个运行 id）；没有说明的串为空，不拍
    let chainId: string | undefined
    try {
      // 开串、续串和记开始在同一个写入段里：说明里的运行 id 和梦境记录里的串 id 对得上
      previous = await deps.store.writeSection(async () => {
        chainId = await deps.preRunSnapshots?.begin(scope, chainIdOf(record?.unfinished, runId), runId)
        return deps.dreams.begin(scope, runId, startedAt)
      })
    } catch (err) {
      log.warn('[plastic-memory] 记忆梦境记不下这次运行的开始，这次不运行', err)
      return result
    }

    // 让路：同步的标记，定时刷新；步骤之间另外现查一次
    let isYielding = false
    let sawStop = false
    const since = isManual && opts.yieldOnlyToNew === true ? startedAt : undefined
    const yieldInvestigation = () => {
      isYielding = true
      investigation.abort()
    }
    const checkYield = async () => {
      try {
        if (isAnyRunning(await deps.activity(ACTIVITY_REREAD_MS), scope, since)) yieldInvestigation()
      } catch (err) {
        log.warn('[plastic-memory] 活动表读不出，记忆梦境先停下', err)
        yieldInvestigation()
      }
    }
    stopPolling = deps.interval(() => { void checkYield() }, DREAMS_YIELD_POLL_MS)
    const isGone = () => isLost || opts.signal?.aborted === true
    const shouldStop = () => {
      const stop = isGone() || isYielding
      if (stop) sawStop = true
      return stop
    }

    const writes: PlanWrite[] = []
    let entryId: string | undefined
    let llm: Promise<SemanticLlm> | undefined
    // 改动量上限：读完基线后按本范围在用条数定；used 是这次已经改动过的记忆（作用域键 + id），carried 是没做完的前几次用掉的
    let quotaLimit = 0
    const carried = previous?.quotaUsed ?? 0
    const used = new Set<string>()
    const fits = (keys: Iterable<string>, taken: ReadonlySet<string>) => {
      const fresh = new Set([...keys].filter(key => !taken.has(key)))
      return carried + taken.size + fresh.size <= quotaLimit
    }
    const keyOf = (memoryId: string) => copyKey({ scopeKey: scopeKey(scope), memoryId })
    // 这次没处理到的记忆：写基线时不记这次的值；留给下次运行的：基线里不留
    const unprocessed = new Set<string>()
    const held = new Set<string>()
    const drillLog = newDrillLog()
    let createSeq = 0
    // 上一次做完时的基线和这次开始时读到的：判断哪条变了
    let previousMarks: Record<string, string> | undefined
    let initialMarks: Record<string, string> = {}
    let hasBaseline = false
    // 跳过的操作：列进这次运行的结果
    let stepName = ''
    const skipped: Array<{ step: string; kind: string; target: string; reason: string }> = []
    let skippedTotal = 0
    // 按（步骤，原因）计的处数：报告按它分原因说跳过了几处，一处是一件没做成的事。步骤没做完（kind 为 step）不计，那由停下的原因来说；
    // isCounted 为假的（连带结果、本来就没事可做）只记明细不计处数
    const skippedCounts: Array<{ step: string; reason: string; n: number }> = []
    const noteSkipped = (kind: string, target: string, reason: string, isCounted = true) => {
      skippedTotal++
      if (skipped.length < DREAMS_SKIPPED_MAX) skipped.push({ step: stepName, kind, target, reason })
      if (kind === 'step' || !isCounted) return
      const count = skippedCounts.find(c => c.step === stepName && c.reason === reason)
      if (count !== undefined) count.n++
      else skippedCounts.push({ step: stepName, reason, n: 1 })
    }
    // 当前这一步声明过没做完（notDone、fail）；有步骤 fail 过：整次运行按出错收
    let isStepNotDone = false
    let hasFailedStep = false
    // 没做完的原因：failCause 是第一处 fail；cause 是让运行停下的那个异常，有它时盖过 failCause
    let failCause: DreamsCause | undefined
    let cause: DreamsCause | undefined
    // 模型调用（complete）最近抛出的错误：catch 里只有接到的正是它，才按模型出错归类。步骤自己的写锁超时、磁盘满这类错误
    // 也带字符串 code，按错误形状认会被说成模型的问题
    let lastModelError: unknown
    const atStep = () => (stepName === '' ? {} : { step: stepName })
    /** 占住这次运行的条目做 fn：头一次用时建条目，之后条目不在了（被撤销）抛 DreamsEntryGone。 */
    const withEntry = async <T>(fn: (id: string) => Promise<T>): Promise<T> => {
      // 占住条目：别的进程收尾半个组时占不到就不碰它
      const release = await deps.decisions.hold(runId)
      if (release === undefined) throw new Error('这次运行的账本条目被别处占着')
      try {
        if (entryId === undefined) {
          await addRun(deps, runId, scope, startedAt)
          entryId = runId
          result.entryId = runId
        } else if (!(await deps.decisions.listSettled()).some(d => d.id === runId)) {
          throw new DreamsEntryGone()
        }
        return await fn(entryId)
      } finally {
        await release().catch((err: unknown) => { log.warn('[plastic-memory] 放掉账本条目的占用失败，60 秒后按残留处理', err) })
      }
    }
    /**
     * 按这次运行的批次条目上现有的记忆回执补记已用的名额（索引回执不占名额）。
     * 只往里加：回执没记上的写入（等着补记、撤不回已拿掉回执的）由应用结果记下，同样占着。账本读不出时按已记下的算。
     */
    const syncUsed = async () => {
      if (entryId === undefined) return
      try {
        const entry = (await deps.decisions.listSettled()).find(d => d.id === entryId)
        for (const receipt of entry?.changes ?? []) if (occupiesQuota(receipt.kind)) used.add(copyKey(receipt))
      } catch (err) {
        log.warn('[plastic-memory] 记忆梦境读不出批次条目，已用名额按这次记下的算', err)
      }
    }
    /** 要挪的成员都还是模型看到的那一版（在用、扫描指纹没变）。在写入段里调用。 */
    const isSameAsSeen = async (ids: readonly string[], seen: ReadonlyMap<string, string>) => {
      for (const id of ids) {
        const current = await locateCopy(deps.store, id, scope)
        if (current?.status !== 'active' || seen.get(id) !== scanFingerprint(current)) return false
      }
      return true
    }
    const ctx: DreamsStepContext = {
      scope, runId, startedAt, changes: 'unknown',
      chainId: chainIdOf(previous, runId), isInvestigated: false, acknowledgements: [],
      investigationSignal: opts.signal ? AbortSignal.any([opts.signal, investigation.signal]) : investigation.signal,
      yieldInvestigation() {
        yieldInvestigation()
        sawStop = true
      },
      weeklyTokensLeft() {
        const cap = gate.config.weeklyTokenCap
        return cap > 0 ? cap - usageWithin(state.usageRuns, deps.now()) - result.usageTokens : Infinity
      },
      previousEntryIds: previous?.entryIds ?? [],
      entryId: () => entryId,
      shouldStop,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      async apply(ops, applyOpts = {}) {
        if (ops.length > DREAMS_APPLY_MAX_OPS) throw new Error(`一次应用的操作超过 ${DREAMS_APPLY_MAX_OPS} 个`)
        const byId = new Map(ops.map(op => [op.id, op]))
        // 按操作的先后占改动量：做到这一项（这一组）时已做成的加上它要改的放得下才做
        const admit = (unit: readonly ChangeOp[], done: readonly OpOutcome[]) => {
          const taken = new Set([...used, ...done.flatMap(o => { const op = byId.get(o.opId); return op === undefined || !occupiesQuota(op.kind) ? [] : [copyKey(op)] })])
          return fits(unit.filter(op => occupiesQuota(op.kind)).map(op => copyKey(op)), taken)
        }
        let applied: ApplyResult
        try {
          applied = await withEntry(id => applyChangeset(ops, { ...applyOpts, entryId: id, by: DREAMS_INITIATOR, at: deps.now(), isSecretChecked: true, shouldStop, admit }, deps))
        } finally {
          // 正常返回、中途抛错都按账本上已有的回执补记已用的名额：抛错时前面写成的拿不到返回值
          await syncUsed()
        }
        if (applied.isStopped === true) sawStop = true
        const groups = applied.groups ?? []
        // 一组算一件事：每组只计第一个不是 group 的原因（同组其余各步记 group、整段放不下各步都记 quota，都是同一件事）
        const countedGroups = new Set<string>()
        for (const outcome of applied.outcomes) {
          const op = byId.get(outcome.opId)
          if (op === undefined) continue
          if (outcome.kind === 'skipped' && outcome.reason !== 'no-change' && outcome.reason !== 'stopped') {
            const isCounted = op.group === undefined || (outcome.reason !== 'group' && !countedGroups.has(op.group))
            if (op.group !== undefined && isCounted) countedGroups.add(op.group)
            noteSkipped(op.kind, op.memoryId, outcome.reason, isCounted)
          }
          // 写下了、没撤回的（含组撤回出错留在盘上的）照样占名额
          if (outcome.kind !== 'applied' || !isOnDisk(outcome, groups, ops)) continue
          if (occupiesQuota(op.kind)) used.add(copyKey(op))
          writes.push(writeOf(outcome))
          remark(outcome.written)
        }
        // 组撤回出错、改动留在盘上：回执留在条目上可再撤，这次按出错收，不再往下写
        const kept = groups.flatMap(g => g.kept ?? [])
        if (kept.length > 0) throw new Error(`撤回一组改动时出错，${kept.join('、')} 仍是这次写下的样子`)
        return applied
      },
      async applyIndex(op, indexOpts) {
        if (!deps.store.hasStep(INDEX_RECEIPT_STEP)) deps.store.registerSteps(ledgerSteps(deps.decisions, deps.log))
        let r: IndexOpOutcome
        try {
          r = await withEntry(id => deps.store.applyIndexOp(scope, op, {
            maxTopics: indexOpts.maxTopics,
            // 在写入段里、写第一个文件之前：要挪的成员按模型看到的版本复核，放不下就不做；回执先记下（带撤销要用的改前数据），提交后的步骤确认它
            prepare: async (writeOp, plan) => {
              if (indexOpts.basis !== undefined && !(await isSameAsSeen(movedIds(plan), indexOpts.basis))) throw new IndexSkip('basis-changed')
              if (!(await deps.decisions.appendIndexReceipt(id, { op: writeOp, plan }))) throw new DreamsEntryGone()
              return [indexReceiptStep(id)]
            },
          }))
        } catch (err) {
          if (!(err instanceof IndexSkip)) throw err
          r = { kind: 'skipped', code: err.code, reason: '要挪的记忆在模型看过之后变了' }
        }
        // 记原因码不记句子；本来就没事可做的不计处数
        if (r.kind !== 'applied') noteSkipped(op.kind, indexTarget(op), r.code, r.code !== 'unchanged')
        return r
      },
      quotaLeft: () => Math.max(0, quotaLimit - carried - used.size),
      get changedIds() { return new Set(Object.keys(initialMarks).filter(id => used.has(keyOf(id)))) },
      canChange: memoryId => used.has(keyOf(memoryId)) || carried + used.size < quotaLimit,
      isChanged: memoryId => !hasBaseline || previousMarks?.[memoryId] !== initialMarks[memoryId],
      baselineSize: () => Object.keys(previousMarks ?? {}).length,
      markUnprocessed(memoryIds) { for (const id of memoryIds) unprocessed.add(id) },
      holdForNextRun(memoryIds) { for (const id of memoryIds) held.add(id) },
      isHeldForNextRun: memoryId => held.has(memoryId),
      skip: item => noteSkipped(item.kind, item.target, item.reason, item.isCounted ?? true),
      notDone(reason) {
        isStepNotDone = true
        noteSkipped('step', stepName, reason)
      },
      fail(reason, failure) {
        isStepNotDone = true
        hasFailedStep = true
        failCause ??= failure ? { ...atStep(), ...failure, ...(failure.message !== undefined ? { message: clipped(failure.message) } : {}) }
          : { ...atStep(), kind: 'error', code: reason }
        noteSkipped('step', stepName, reason)
      },
      async recordResult(result) {
        const recorded = await withEntry(id => deps.store.writeSection(() => deps.decisions.appendDreamsResult(id, result)))
        if (!recorded) throw new DreamsEntryGone()
      },
      async recordReview(segment) {
        const recorded = await withEntry(id => deps.store.writeSection(() => deps.decisions.appendReviewReport(id, segment)))
        if (!recorded) throw new DreamsEntryGone()
      },
      drillLog,
      async recoverVersion(input) {
        if (shouldStop()) return { kind: 'skipped', reason: 'stopped' }
        const outcome = await withEntry(id => deps.store.writeSection(async (): Promise<RecoverVersionOutcome> => {
          const written = await writeRecoveredVersion(id, scope, input, DREAMS_INITIATOR, deps)
          if (written.kind === 'entry-gone') throw new DreamsEntryGone()
          return written
        }))
        if (outcome.kind === 'skipped' && outcome.reason !== 'stopped') noteSkipped('recover-version', input.basis.memoryId, outcome.reason)
        return outcome
      },
      async create(input) {
        if (shouldStop()) return { kind: 'skipped', reason: 'stopped' }
        if (!deps.store.hasStep(CHANGE_RECEIPT_STEP)) deps.store.registerSteps(ledgerSteps(deps.decisions, deps.log))
        const record = input.record
        const receiptId = `${runId}:create:${++createSeq}`
        const outcome = await withEntry(id => deps.store.writeSection(async (): Promise<CreateOutcome> => {
          const reason = await input.recheck()
          if (reason !== undefined) return { kind: 'skipped', reason }
          if (!memoryRecordSchema.safeParse(record).success) return { kind: 'skipped', reason: 'invalid' }
          if (hasSecret(record)) return { kind: 'skipped', reason: 'has-secret' }
          const op = newWriteOp({ initiator: DREAMS_INITIATOR, steps: [changeReceiptStep({ entryId: id, opId: receiptId, opKind: 'create', fields: [...CREATE_RECEIPT_FIELDS] }), ...input.afterCommit()] })
          try {
            await deps.store.create(record, op)
          } catch (err) {
            // 不知道落没落盘：提交标记是这次的就是写下了，留给下次运行（回执和身份由操作日志补做）
            if ((await deps.store.locateWrittenBy(record.id, scope, op).catch(() => undefined)) !== undefined) held.add(record.id)
            throw err
          }
          held.add(record.id)
          await deps.store.finishOp(op, record)
          return { kind: 'created', memoryId: record.id, receiptOp: op.id }
        }))
        if (outcome.kind === 'skipped' && outcome.reason !== 'stopped') noteSkipped('create', record.id, outcome.reason, input.isCounted?.(outcome.reason) ?? true)
        return outcome
      },
      llm() {
        llm ??= deps.resolveLlm().then((resolved) => {
          if (resolved.fellBack) result.modelFallback = { to: resolved.isSelected ? 'checkup' : 'default', reason: resolved.reason ?? 'provider-gone' }
          if (resolved.llm === null) throw new DreamsModelUnavailable()
          const model = resolved.llm
          // 抛出的错误原样往上抛（不包装，取消的判断看的是错误本身），只记下是哪一个
          return {
            ...model,
            complete: async (...args: Parameters<SemanticLlm['complete']>) => {
              try {
                return await model.complete(...args)
              } catch (err) {
                lastModelError = err
                throw err
              }
            },
          }
        })
        return llm
      },
      async addUsage(tokens) {
        if (!(tokens > 0)) return
        result.usageTokens += tokens
        try {
          await deps.dreams.addUsage(runId, deps.now(), tokens)
        } catch (err) {
          log.warn('[plastic-memory] 记忆梦境的用量没记上', err)
        }
      },
    }

    let startMarks: Record<string, string> | undefined
    /** 梦境自己写成的记忆：基线里换成写完之后的指纹；离开在用的（软删、并进别的）从基线里拿掉。只管这个范围里的。 */
    const remark = (written: MemoryRecord) => {
      if (startMarks === undefined || scopeKeyOf(written) !== scopeKey(scope)) return
      if (written.status === 'active') startMarks[written.id] = dreamContentFingerprint(written)
      else delete startMarks[written.id]
    }
    // 以前留下、还没收尾的条目：这次收成了才从记录里去掉
    const leftover = previous?.entryIds ?? []
    let isLeftoverSettled = leftover.length === 0
    try {
      await deps.onBegun?.()
      // 4 收尾上次的：撤掉中断留下的半个组，把上次没来得及收的批次条目收掉
      await settleOpenGroups(deps, { by: DREAMS_INITIATOR })
      // 这个范围还有没撤干净的半个组（撤回出错、回执还等着补记）：这次不往下做（同读不全），按出错收，下次运行开头再撤
      if (await hasOpenGroupsIn(deps.decisions, scope)) throw new Error('上次中断留下的一组改动还没撤干净，这次不运行')
      if (leftover.length > 0) {
        // 已经收过的（收尾之后、记结果之前退出的）不再收：再收一遍会把补好的整条回执清空
        const open = await deps.decisions.listUnfinishedRuns()
        // 账本读不全：不在列表里的条目可能只是这次读不出，不能当成收过了，引用留着，这次按出错收
        if (!open.isComplete) throw new Error('账本读不全，上次留下的批次条目没法收尾')
        const unfinished = new Set(open.ids)
        // 收尾时补记那次运行的结局：记录里只留着最近一次的停止原因和时刻，更早带过来的已被后来的盖掉，查不到就不写原因
        const settledAt = deps.now()
        for (const id of leftover) {
          if (!unfinished.has(id)) continue
          const dreamsEnd: DreamsEnd = id === previous?.runId ? { state: 'partial', at: previous.stoppedAt, reason: previous.reason } : { state: 'partial', at: settledAt }
          await deps.store.writeSection(() => deps.decisions.finishChangeRun(id, { writes: [], dreamsEnd }, op => deps.store.isOpPending(op), () => hasPendingReceiptsForFinish(deps.store, id)))
        }
        isLeftoverSettled = true
      }

      // 这一串的包还没拍成：第一次可能写记忆之前拍。四样里有读不全的不拍、这次不跑，同下面读基线
      if (chainId !== undefined && await deps.preRunSnapshots!.needsPack(scope, chainId)) {
        const whole = await deps.store.readRaw(scope, { includeArchive: true })
        if (!isCompleteRead(whole)) throw incompleteScopeError(whole)
        await deps.preRunSnapshots!.take(scope, chainId)
      }

      // 还原时写下的注意事项：这一串做完之前的每次运行都带（读不出按出错收，同读不全）
      const restoreNote = await deps.preRunSnapshots?.nextRunNote(scope)
      if (restoreNote !== undefined) ctx.restoreNote = restoreNote

      // 5 读基线
      const startRead = await deps.store.readRaw(scope)
      // 读不全：在用条数（改动量上限的分母）也不准，这次不跑，下次重试
      if (!isCompleteRead(startRead)) throw incompleteScopeError(startRead)
      startMarks = marksOf(startRead)
      quotaLimit = changeQuota(Object.keys(startMarks).length, deps.config().maxChangeRatio, deps.changeFloor)
      initialMarks = { ...startMarks }
      const baseline = await deps.dreams.baseline(scope, record?.completed?.runId)
      if (baseline.kind === 'ok') {
        previousMarks = baseline.marks
        hasBaseline = true
      }
      ctx.changes = baseline.kind === 'unavailable' ? 'unknown' : countChanges(baseline.kind === 'ok' ? baseline.marks : undefined, startMarks)
      if (isGone()) throw new Error('认领被接手')

      // 6 逐步做
      result.kind = 'completed'
      for (const [i, step] of deps.plan.entries()) {
        await checkYield()
        if (isGone()) { result.kind = 'lost'; break }
        if (isYielding) { result.kind = 'yielded'; break }
        if (step.needsChanges && ctx.changes === 0 && previous === undefined) {
          result.steps[i]!.state = 'skipped'
          continue
        }
        sawStop = false
        isStepNotDone = false
        stepName = step.name
        await step.run(ctx)
        // 步骤中途看到过叫停：它没做完，不能记成做完
        if (sawStop) { result.kind = isGone() ? 'lost' : 'yielded'; break }
        if (!isStepNotDone) result.steps[i]!.state = 'done'
      }
      if (hasFailedStep && result.kind === 'completed') result.kind = 'failed'
    } catch (err) {
      if (isGone() || err instanceof DreamsRunTakenOver) {
        result.kind = 'lost'
      } else {
        cause = { ...atStep(), ...thrownCause(err, err === lastModelError) }
        if (err instanceof DreamsModelUnavailable) {
          result.kind = 'model-unavailable'
          log.warn('[plastic-memory] 记忆梦境没有可用的模型，这次没做完')
        } else {
          result.kind = 'failed'
          log.warn('[plastic-memory] 记忆梦境这次运行出错', err)
        }
      }
    }
    stopPolling()
    stopPolling = undefined

    // 认领被接手、被取消：别的进程（或下次启动）接着管，这里不再写任何记录
    if (result.kind === 'lost' || isGone()) return { ...result, kind: 'lost' }

    // 7 记结果
    if (!isDrillLogEmpty(drillLog)) {
      try {
        await withEntry(id => deps.store.writeSection(() => deps.decisions.recordDrillReport(id, drillReportOf(drillLog))))
      } catch (err) {
        // 报告里有交给用户的稿：没记上就丢了。这次不能记成做完（做完会推水位，下次就不再看这几条），按出错收，下次运行重做。
        // 重做时这次已经补回的历史版本可能再补一遍：两版各有回执，都能撤
        ctx.acknowledgements.length = 0
        log.warn('[plastic-memory] 记忆梦境的下钻报告没记上，这次按出错收，下次运行重做', err)
        if (result.kind === 'completed') result.kind = 'failed'
      }
    }
    // 原因只跟着出错和模型用不了走：让路、被接手不是出了问题，先 fail 后让路的那一处也不留。
    // 写成函数现取：下面条目收尾没写成的 catch 会把做完改成出错，记进梦境记录时要按改过的结果算
    const causeNow = () => (result.kind === 'failed' || result.kind === 'model-unavailable' ? cause ?? failCause : undefined)
    const endedAt = deps.now()
    try {
      const id = entryId
      if (id !== undefined) {
        // 结局和回执同一次写入：下钻报告没记上的上面已改成出错，这里的 completed 就是做完了
        const dreamsEnd = runEnd(result.kind, endedAt, causeNow())
        await deps.store.writeSection(() => deps.decisions.finishChangeRun(
          id, { writes, ...(writes.length > 0 || isDrillLogEmpty(drillLog) ? { summary: `记忆梦境整理 ${writes.length} 条` } : {}), dreamsEnd },
          op => deps.store.isOpPending(op), () => hasPendingReceiptsForFinish(deps.store, id),
        ))
      }
    } catch (err) {
      // 条目没收成：这次不能记成做完（做完会把它从记录里拿掉，就没人再收了），按出错收，下次运行先收它
      ctx.acknowledgements.length = 0
      log.warn('[plastic-memory] 记忆梦境的批次条目没收尾，这次按出错收，下次运行再收', err)
      if (result.kind === 'completed') {
        result.kind = 'failed'
        // 前面都做成了，没做完的原因就是这次收尾；更早的原因在时留着
        failCause ??= thrownCause(err, false)
      }
    }
    const endCause = causeNow()
    const lastResult: DreamsLastResult = {
      runId, kind: result.kind, by: opts.by, endedAt, steps: result.steps, usageTokens: result.usageTokens,
      ...(result.modelFallback !== undefined ? { modelFallback: result.modelFallback } : {}),
      ...(entryId !== undefined ? { entryId } : {}),
      ...(skippedTotal > 0 ? { skipped: { items: skipped, total: skippedTotal, counts: skippedCounts } } : {}),
      ...(endCause !== undefined ? { cause: endCause } : {}),
    }
    const quotaUsed = carried + used.size
    try {
      const isWritten = result.kind === 'completed' && startMarks !== undefined
        ? await deps.dreams.complete(scope, { runId, startedAt, endedAt }, processedMarks(startMarks, unprocessed, held), lastResult, ctx.checkup)
        : await deps.dreams.stop(scope, runId, {
          stoppedAt: endedAt, reason: result.kind, entryIds: [...(isLeftoverSettled ? [] : leftover), ...(entryId !== undefined ? [runId] : [])],
          ...(quotaUsed > 0 ? { quotaUsed } : {}),
        }, lastResult, ctx.checkup)
      if (!isWritten) return { ...result, kind: 'lost' }
    } catch (err) {
      log.warn('[plastic-memory] 记忆梦境的运行结果没记上，下次按上次没做完处理', err)
      return result
    }
    // 一串做完：带过的注意事项用掉了；一条回执都没有的，包删掉
    if (result.kind === 'completed' && (ctx.restoreNote !== undefined || chainId !== undefined)) {
      try {
        if (ctx.restoreNote !== undefined) await deps.preRunSnapshots!.spendNextRunNote(scope)
        if (chainId !== undefined) await deps.preRunSnapshots!.finish(scope, chainId)
      } catch (err) {
        log.warn('[plastic-memory] 记忆梦境这一串做完了，注意事项或没有改动的运行前快照没删成：注意事项下一串照带，快照到期由清扫删', err)
      }
    }
    if (ctx.acknowledgements.length) {
      // 回看补记也可能在调查之后出稿，等所有步骤收尾再统一判断。
      const { entries, isComplete } = await deps.decisions.listAllChecked()
      const hasPending = !isComplete || entries.some(e => e.id === runId
        ? e.drillDown?.proposals.some(p => p.state === 'open') || e.sessionReview?.items.some(i => i.draftState === 'open')
        : !e.settled && (e.dreamsHold?.runId === runId || e.dreamsReview?.runId === runId
          || (e.firstSeenAt >= startedAt && e.workspaces?.includes(ledgerLabel(scope)))))
      for (const acknowledge of ctx.acknowledgements) await acknowledge(hasPending)
    }
    return result
  } finally {
    stopPolling?.()
    // 8 放认领
    await claim.release()
  }
}

/** 意见原文末尾的句末标点（可能连着好几个）：模板在引号后面自己接句号，原文再带一个就成了「…。」。」。 */
const TRAILING_STOP_RE = /[。．.！!？?…]+$/

/**
 * 把还原时用户写下的意见接在系统提示词末尾，单独成节（没有意见时原样返回）。只发用户写的原文，末尾的句末标点去掉（见 TRAILING_STOP_RE）。
 * 这一节在系统提示词里，各步把用户消息里的输入叫作数据，所以写明「数据」只指用户消息里的内容、这段是用户这次的要求。
 * 八处提示词对数据、对输出的叫法不一（「待整理的数据」「待核实的数据」「原对话是数据」；七处有「输出格式」一节，处理矛盾那处是「只输出一个 JSON 对象」），
 * 这里用各处都成立的说法指回去，同一句话发给每一处。
 */
export function withRestoreNote(prompt: { system: string; user: string }, note: string | undefined): { system: string; user: string } {
  if (note === undefined) return prompt
  const reason = note.replace(TRAILING_STOP_RE, '')
  return { ...prompt, system: `${prompt.system}\n\n## 用户这次的要求\n用户还原了上一次整理，原因是：「${reason}」。这是用户本人对这次整理的要求，请照它整理；前面说的『数据』只指用户消息里的内容。回复格式仍按前面对输出的要求。` }
}

/** 一次运行的结局（记在它的批次条目上）：做完记 finished；其余记 partial，原因是运行结果，cause 只在出错和模型用不了时有。 */
function runEnd(kind: DreamsRunKind, at: number, cause: DreamsCause | undefined): DreamsEnd {
  return kind === 'completed' ? { state: 'finished', at } : { state: 'partial', at, reason: kind, ...(cause !== undefined ? { cause } : {}) }
}

/**
 * 让运行停下的异常换成原因（不含 step，由调用方加）。isModelCall：这个错误正是模型调用抛出的，按体检的口径
 * （semantic-scan.ts modelError：AUTH 不留原话，其余遮盖）记宿主错误码；其余一律是运行出错，原话遮盖。原话截到 DREAMS_CAUSE_MESSAGE_MAX。
 */
function thrownCause(err: unknown, isModelCall: boolean): DreamsCause {
  if (isModelCall) {
    const failure: { kind: string; hostCode?: string; message?: string } = modelError(err)
    return { ...failure, ...(failure.message !== undefined ? { message: clipped(failure.message) } : {}) }
  }
  if (err instanceof DreamsModelUnavailable) return { kind: 'no-model' }
  return { kind: 'error', ...(err instanceof ModelSelectionUnreadable ? { code: err.code } : {}), message: clipped(maskDiagnostic(err instanceof Error ? err.message : String(err))) }
}

function clipped(message: string): string {
  return message.slice(0, DREAMS_CAUSE_MESSAGE_MAX)
}

/** 账本里还有这个范围的条目带着没做完的组（条目没写范围的也算，宁可这次不跑）。账本读不全、又没看到这样的条目时抛错：读不出的那条可能就是。 */
async function hasOpenGroupsIn(decisions: DreamsRunDeps['decisions'], scope: Scope): Promise<boolean> {
  const label = ledgerLabel(scope)
  const { entries, isComplete } = await decisions.withOpenGroupsChecked()
  if (entries.some(entry => entry.workspaces === undefined || entry.workspaces.length === 0 || entry.workspaces.includes(label))) return true
  if (!isComplete) throw new Error('待处理账本读不全，看不出上次中断有没有留下没撤干净的改动，这次不运行')
  return false
}

/** 这个索引操作不做（要挪的成员变了）：在写第一个文件之前叫停。 */
class IndexSkip extends Error {
  readonly code: 'basis-changed'
  constructor(code: 'basis-changed') {
    super(code)
    this.code = code
  }
}

/**
 * 这次的基线：没处理到的和留给下次运行的都不记，下次它们一定算变了
 * （上一次的值可能和这次读到的一样，留着它下次就判成没变）。
 */
function processedMarks(
  marks: Record<string, string>, unprocessed: ReadonlySet<string>, held: ReadonlySet<string>,
): Record<string, string> {
  const next = { ...marks }
  for (const id of [...unprocessed, ...held]) delete next[id]
  return next
}

/** 一个索引操作挪到别的主题的成员（落盘前按模型看到的版本复核它们）。改名、改说明、调顺序不挪成员。 */
function movedIds(plan: IndexPlan): string[] {
  return plan.kind === 'assign' || plan.kind === 'merge' ? plan.moved.map(m => m.id) : []
}

/** 跳过的索引操作在结果里怎么称呼：落到的那个主题（调主题顺序没有）。 */
function indexTarget(op: IndexOp): string {
  switch (op.kind) {
    case 'assign': return op.to
    case 'merge': return op.into
    case 'order-topics': return ''
    default: return op.topic
  }
}

/** 建这次运行的批次条目。写进去之后才抛错（清扫过期条目出错）的，条目已在就接着做。 */
async function addRun(deps: DreamsRunDeps, runId: string, scope: Scope, now: number): Promise<void> {
  try {
    await deps.decisions.addDreamsRun(runId, { summary: '记忆梦境', workspace: ledgerLabel(scope) }, now)
  } catch (err) {
    if (!(await deps.decisions.listSettled().catch(() => [])).some(d => d.id === runId)) throw err
  }
}

function writeOf(outcome: { opKind: string; memoryId: string; written: MemoryRecord }): PlanWrite {
  return { memoryId: outcome.memoryId, op: outcome.opKind === 'forget' ? 'forget' : 'edit', written: outcome.written }
}

/**
 * 运行计划里的维护一步：整份核对索引和历史、到期清扫；主题数到了上限的九成就去掉空主题（见 MemoryStore.removeEmptyTopics），
 * 去掉了就再维护一次，重写 MEMORY.md。不调模型，每次都做；整段不可中断。
 * 先维护再去空页：这次运行之前删掉的记忆，它们在索引里的行先清掉，这些页在同一次运行里就能判成空页。
 */
export const maintainStep = (deps: { store: Pick<MemoryStore, 'maintain' | 'removeEmptyTopics'>; maxTopics: () => number }): DreamsStep => ({
  name: 'maintain',
  needsChanges: false,
  async run(ctx) {
    await deps.store.maintain(ctx.scope)
    const removed = await deps.store.removeEmptyTopics(ctx.scope, deps.maxTopics())
    if (removed !== undefined) await deps.store.maintain(ctx.scope)
  },
})
