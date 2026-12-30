import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import { isUserRaised, type PendingDecisionsStore } from '../governance/decisions.ts'
import type { DreamsStore, ResolveCursor } from '../governance/dreams-records.ts'
import { asOf, settledAt } from '../governance/memory-timeline.ts'
import { drillAnchorKey, type DrillAnchor } from '../governance/drill-down.ts'
import {
  buildTierPrompt, contentAnchorOf, dispositionOf, isImportant, isPairInScope, judgeConfidence, olderBoundNote, pairBasis, parseTierReply,
  resolveTier, tierConclusion, tierPlan, TIER_ATTEMPTS_MAX, TIER_EXCERPT_MAX, TIER_MAX_PER_RUN, TIER_REASON_DEFAULT, TIER_REASON_MAX,
  TIER_WINDOW_MAX_CHARS, TIER_WINDOW_MAX_MESSAGES, TIER_WINDOW_MESSAGE_MAX_CHARS, type ConfidenceResult, type EvidenceKind, type TierReply,
} from '../governance/dreams-tiers.ts'
import { isDeepStrictEqual } from 'node:util'
import { MEMORY_TOOL_NAMES } from '../contract-codes.ts'
import { isDshAnchor, isLegacyAnchor, isLocked, type MemoryRecord, type SourceAnchor } from '../record-schema.ts'
import { ledgerLabel, scopeOfLedger } from '../scope.ts'
import { hasSecret, maskSecrets } from '../secrets.ts'
import { oneLine } from '../governance/dreams-tidy.ts'
import { resolveGroupId } from '../governance/dreams-merge.ts'
import { lastUnreadUser, numberDialogue, type DialogueRef, type DialogueSource } from '../governance/session-excerpt.ts'
import { TIER_FINDING_KINDS, kindOf, type DreamsExcerpt, type DreamsHold, type DreamsResult, type PendingDecision, type TierFindingKind, type TierOutcome } from '../governance/schema.ts'
import { basisOf, type ChangeOp } from '../governance/changeset.ts'
import type { OpStep } from '../storage/table.ts'
import type { ApplyOptions } from './changeset.ts'
import { resolvedFindingStep } from '../governance/op-steps.ts'
import { activeMembers, ask, unreadError } from './dreams-tidy.ts'
import { locateCopy, readCopyEvidenceForDeletion } from './workspace-gate.ts'
import { anchorTimeMatches, excludesPluginEvidence, isOwnEvent, isRealUserMessage, relocateByTime, type SessionLog } from '../session-log.ts'
import type { NoReviewList } from '../storage/no-review.ts'
import type { DreamsStep, DreamsStepContext } from './dreams-run.ts'
import { openUpdateTargets } from './dreams-review.ts'
import { drillOpen, noteUnreadable, type DrillUnreadableReason } from './dreams-drill.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import { memoryRootAliases } from '../storage/paths.ts'

/**
 * 记忆梦境处理矛盾、状态变化、纠错：账本里这个范围未决的横向配对发现（冲突、漏记的变化），先读两边出处、交给模型核实，
 * 「有把握」「重要」由代码判（governance/dreams-tiers.ts），再按档位：直接处理（结果记到批次条目上，发现移出账本）、
 * 进「先处理」（条目就地改成 important-pending）、或交给用户（条目照旧，记下这次核实过）。读会话原文在这一层，文件系统也在这一层碰。
 */

/**
 * shell 类和代码执行类工具：参数里的命令、代码拼出来的路径认不了，结果判不了。名字比较不分大小写。
 */
export const SHELL_TOOL_NAMES: readonly string[] = [
  'bash', 'shell', 'sh', 'zsh', 'exec', 'exec_command', 'run_command', 'terminal', 'powershell',
  'python', 'python3', 'node', 'deno', 'ruby', 'run_code', 'execute_code', 'code_interpreter', 'jupyter', 'repl',
]
/** 参数里有这些键（字符串值，任意层级）的调用按 shell 类算。键名比较不分大小写。 */
export const SHELL_ARG_KEYS: readonly string[] = ['command', 'cmd', 'script', 'code']
/** 参数里当路径解析的键（值是字符串或字符串数组，在任意层级的对象、数组里找）。键名比较不分大小写。 */
export const PATH_ARG_KEYS: readonly string[] = ['path', 'paths', 'file', 'files', 'file_path', 'filePath', 'filename', 'dir', 'directory', 'cwd', 'target', 'root']

export interface EvidenceKindOptions {
  /** 本插件注册的工具名（MEMORY_TOOL_NAMES）。 */
  pluginTools: readonly string[]
  /** 记忆根目录（绝对路径）。 */
  memoryRoot: string
  /** 家目录：参数里的 ~、$HOME、${HOME} 按它展开。 */
  homeDir?: string
}

/**
 * 会话里序号为 seq 的那条事件算哪类依据（EvidenceKind）。只认确定是这个会话自己的事件（isOwnEvent 严格为 true；unknown 也算 other）。
 * 「落在记忆根里」按路径边界判：等于记忆根，或以「记忆根 + 路径分隔符」开头；两边都用真实路径（fs.realpath）。
 * 记忆根的真实路径取不到时按 path.resolve 的结果比。「是记忆根的祖先」：记忆根落在它里面（含相等）。
 * user：isRealUserMessage。工具结果先找它之前最近的同 callId 调用（找不到 → unknown），失败的结果 → other，然后依次：
 * 1 调用名（不分大小写）在 pluginTools 里 → plugin；
 * 2 会话 header 的 cwd 的真实路径落在记忆根里 → memory；
 * 3 excludesPluginEvidence 的字符串比对认出记忆根 → memory；
 * 4 调用名在 SHELL_TOOL_NAMES 里，或参数里任意层级有 SHELL_ARG_KEYS 的字符串值 → unknown；
 * 5 参数不是 JSON，或是合法 JSON 但不是对象（数组、字符串、数字、null）→ unknown；
 * 6 收集参数里任意层级 PATH_ARG_KEYS 下的值（找到路径键就取它的值，不再往它里面找）：字符串是一项；数组里每个元素各是一项；
 *   值不是字符串也不是数组、数组元素不是字符串、空串，这一项按 unknown 算，和下面各路径的结果一起比；
 * 7 没有路径参数：cwd 缺省或真实路径取不到 → unknown；cwd 是记忆根的祖先 → unknown（调用可能在 cwd 下读到记忆）；否则 tool；
 * 8 每个路径：~、$HOME、${HOME} 开头的按 homeDir 展开（没有 homeDir → unknown），相对路径按 header 的 cwd 解析（没有 cwd、cwd 的真实路径取不到 → unknown），
 *   再取真实路径（不存在、读不了 → unknown）。落在记忆根里 → memory；是记忆根的祖先 → unknown；
 *   几个路径里有 memory 就判 memory，其次有 unknown 判 unknown，都不是 → tool。
 * 其余事件（助手的话、别的来源开的消息、注入的上下文、结构事件）→ other；序号不在日志里 → other。不抛错（文件系统出错按 unknown）。
 */
export async function evidenceKindOf(log: SessionLog, seq: number, opts: EvidenceKindOptions): Promise<EvidenceKind> {
  const index = log.events.findIndex(e => e.seq === seq)
  const event = log.events[index]
  if (event === undefined || isOwnEvent(log, event) !== true) return 'other'
  if (isRealUserMessage(log, event)) return 'user'
  if (event.type !== 'tool/result') return 'other'
  const message = objectOf(objectOf(event.data)?.message)
  if (typeof message?.toolCallId !== 'string') return 'unknown'
  const callEvent = log.events.slice(0, index).findLast(e => e.type === 'tool/call' && objectOf(e.data)?.callId === message.toolCallId)
  const call = objectOf(callEvent?.data)
  if (call === undefined || typeof call.name !== 'string') return 'unknown'
  if (message.isError === true) return 'other'
  const name = call.name.toLowerCase()
  if (opts.pluginTools.some(tool => tool.toLowerCase() === name)) return 'plugin'
  const root = await realPath(opts.memoryRoot) ?? resolve(opts.memoryRoot)
  // 记忆根搬过位置时，老位置的上级目录在当时的会话里同样可能搜到记忆
  const isAboveRoot = (path: string) => [root, ...memoryRootAliases(opts.memoryRoot).map(alias => resolve(alias))].some(alias => isInside(alias, path))
  const cwd = log.header.cwd === undefined ? undefined : await realPath(log.header.cwd)
  if (cwd !== undefined && isInside(cwd, root)) return 'memory'
  const args = typeof call.arguments === 'string' ? call.arguments : ''
  if (excludesPluginEvidence({ toolNames: [], memoryRoot: opts.memoryRoot, homeDir: opts.homeDir })({ name, arguments: args })) return 'memory'
  if (SHELL_TOOL_NAMES.includes(name)) return 'unknown'
  let parsed: unknown
  try { parsed = JSON.parse(args) } catch { return 'unknown' }
  if (hasCommand(parsed)) return 'unknown'
  const obj = objectOf(parsed)
  if (obj === undefined) return 'unknown'
  const paths: unknown[] = []
  collectPaths(obj, paths)
  if (paths.length === 0) return cwd === undefined || isAboveRoot(cwd) ? 'unknown' : 'tool'
  const kinds: EvidenceKind[] = []
  for (const item of paths) {
    if (typeof item !== 'string' || item.trim() === '') { kinds.push('unknown'); continue }
    let path = item
    const home = /^(~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(path)
    if (home !== null) {
      if (opts.homeDir === undefined) { kinds.push('unknown'); continue }
      path = opts.homeDir + path.slice(home[0].length)
    }
    if (!isAbsolute(path)) {
      if (cwd === undefined) { kinds.push('unknown'); continue }
      path = resolve(cwd, path)
    }
    const real = await realPath(path)
    kinds.push(real === undefined ? 'unknown' : isInside(real, root) ? 'memory' : isAboveRoot(real) ? 'unknown' : 'tool')
  }
  return kinds.includes('memory') ? 'memory' : kinds.includes('unknown') ? 'unknown' : 'tool'
}

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const isInside = (path: string, root: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** 路径不可读时无法证明结果来自记忆之外，交给依据判定拒收。 */
async function realPath(path: string): Promise<string | undefined> {
  try { return await realpath(path) } catch { return undefined }
}

function hasCommand(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) =>
    (SHELL_ARG_KEYS.includes(key.toLowerCase()) && typeof child === 'string') || hasCommand(child))
}

function collectPaths(value: unknown, paths: unknown[]): void {
  if (value === null || typeof value !== 'object') return
  for (const [key, child] of Object.entries(value)) {
    if (PATH_ARG_KEYS.some(pathKey => pathKey.toLowerCase() === key.toLowerCase())) {
      paths.push(...(Array.isArray(child) ? child : [child]))
    } else collectPaths(child, paths)
  }
}

export interface ResolveFindingsDeps {
  store: MemoryStore
  decisions: Pick<PendingDecisionsStore, 'list' | 'get' | 'hold' | 'reviseFinding' | 'listSettledChecked'>
  /** 整串还原过的运行留下的更新稿不算待定。 */
  isRunRestored(runId: string): Promise<boolean>
  /**
   * 用户撤销过的梦境合并和矛盾处理的结论（合并和矛盾共用一份；用户在「先处理」里不采纳、按原来那种发现裁决的不记），读不全返回 undefined；
   * 这一步的续读位置。
   */
  dreams: Pick<DreamsStore, 'undoneMerges' | 'resolveCursor' | 'saveResolveCursor'>
  /** 读出处经下钻读口（drillOpen）：会话日志、会话清单、存档名单。 */
  host: Pick<SessionLogs, 'readSessionLog' | 'listSessions' | 'archivedSessionIds'>
  /** 标了不回看的会话不读（确认读不到）；名单读不出是这次读不出，下次重试。 */
  noReview: Pick<NoReviewList, 'isMarkedNoReview'>
  memoryRoot: string
  homeDir?: string
  /** 配置里的档位原值（brewingDreams.tier），用时经 resolveTier。 */
  tier: () => unknown
  /** 配置里的重点类型（brewingDreams.focusTypes）。 */
  focusTypes: () => readonly string[]
  now: () => number
  log: MemoryLogger
}

/** 调查按自己的核实依据跳过已查的对，旧步骤的提示词版本单独计。 */
export const INVESTIGATION_VERSION = 'investigate-1'

/**
 * 运行计划里处理矛盾的一步（排在下钻补全之后、逐条整理之前）。每次都做（不看有没有新变化）：账本里的发现可能是这次运行之前的体检挂的。
 * 一次最多调 TIER_MAX_PER_RUN 次模型、最多开始读 TIER_ATTEMPTS_MAX 对的出处；模型到第一次要调时才取（ctx.llm）。读条目、读出处、调模型都不占着条目；
 * 写之前短暂认领条目，在认领里重读条目和两条记忆，对不上就放弃这一对。
 * 账本条目按（挂账时刻，条目 id）排，从运行记录里续读位置的严格后继开始、到末尾绕回；最后开始读出处的那一对在这一步结束时
 * 记成续读位置（正常结束、让路返回、出错抛出都记，一对都没开始读就不写）。
 * 出处经下钻读口读（不占这次运行的下钻名额，读到的次数、存档会话照样记进下钻账），先读没存档的一边：
 * 确认读不到的进下钻报告；这次读不出的（会话清单、存档名单、不回看名单、日志）记一条 resolve-source 跳过，下次重试。
 */
export const resolveFindingsStep = (deps: ResolveFindingsDeps): DreamsStep => ({
  name: 'resolve-findings',
  needsChanges: false,
  async run(ctx) {
    if (ctx.isInvestigated || ctx.shouldStop()) return
    const undone = await deps.dreams.undoneMerges(ctx.scope)
    if (undone === undefined) throw new Error('撤销过的梦境结论读不全，这一步没有处理')
    const sorted = (await deps.decisions.list()).sort(compareCursor)
    const resumeAt = await deps.dreams.resolveCursor(ctx.scope)
    const start = resumeAt === undefined ? 0 : Math.max(0, sorted.findIndex(e => compareCursor(e, resumeAt) > 0))
    const entries = [...sorted.slice(start), ...sorted.slice(0, start)]
    const all = await activeMembers(deps.store, ctx)
    const pending = await openUpdateTargets(ctx.scope, deps)
    const read = (id: string) => locateCopy(deps.store, id, ctx.scope)
    const scopeLabel = ledgerLabel(ctx.scope)
    let calls = 0
    let attempts = 0
    let unread = 0
    let llm: Awaited<ReturnType<typeof ctx.llm>> | undefined
    let lastAttempted: ResolveCursor | undefined
    try {
      for (let entry of entries) {
        if (ctx.shouldStop()) return
        const kind = kindOf(entry)
        const unlock = kind === 'important-pending' && entry.dreamsHold?.cause === 'locked'
        // 用户手动指出的那一对由用户裁决，不分种类都不碰
        if (isUserRaised(entry)) continue
        if ((!TIER_FINDING_KINDS.some(k => k === kind) && !unlock) || entry.baselineRef !== undefined
          || entry.memoryIds.length !== 2 || entry.memoryIds[0] === entry.memoryIds[1]) continue
        if (entry.memoryIds.some(id => !all.has(id) || ctx.isHeldForNextRun(id) || pending.has(id))) continue
        const members = await Promise.all(entry.memoryIds.map(read))
        if (ctx.shouldStop()) return
        const initial = checkFinding(entry, members, entry, scopeLabel, undefined)
        if ('reason' in initial) continue
        const { pair, basis } = initial
        const locked = (records: readonly MemoryRecord[]) => records.some(r => isLocked(r, deps.now()))
        if (unlock && locked(pair)) continue
        const skip = (reason: string) => ctx.skip({ kind: 'resolve', target: entry.id, reason })
        if (unlock) {
          const reopened = await reopenUnlocked({ entry, basis }, ctx, deps)
          if (!reopened) continue
          entry = reopened
        }
        if (entry.dreamsReview && (entry.dreamsReview.basis === basis || entry.dreamsReview.basis === pairBasis(pair, INVESTIGATION_VERSION))) continue
        const fromKind = kindOf(entry) as TierFindingKind
        const conclusion = tierConclusion(pair)
        const finding = { entry, basis, conclusion }
        if (undone.has(conclusion)) { await applyFindingConclusion({ ...finding, outcome: 'undone-before' }, ctx, deps); continue }
        if (ctx.shouldStop()) return
        if (locked(pair)) { await applyFindingConclusion({ ...finding, outcome: 'locked' }, ctx, deps); continue }
        if (ctx.shouldStop()) return
        if (pair.some(hasSecret)) { await applyFindingConclusion({ ...finding, outcome: 'has-secret' }, ctx, deps); continue }
        if (ctx.shouldStop()) return
        const isRunLimit = calls >= TIER_MAX_PER_RUN || attempts >= TIER_ATTEMPTS_MAX
        if (isRunLimit || ctx.quotaLeft() === 0) {
          skip(isRunLimit ? 'run-limit' : 'quota')
          ctx.markUnprocessed(entry.memoryIds)
          continue
        }
        attempts++
        lastAttempted = { firstSeenAt: entry.firstSeenAt, id: entry.id }
        const anchors = pair.map(contentAnchorOf)
        const sources: Array<DialogueSource | undefined> = [undefined, undefined]
        const logs = new Map<string, SessionLog>()
        let isRead = anchors[0] !== undefined && anchors[1] !== undefined
        // 有一边是别的宿主写下的就核实不了：记下是哪一边，两边都不读
        const other = anchors.findIndex(a => a !== undefined && !isDshAnchor(a))
        if (isRead && other >= 0) {
          noteUnreadable(ctx.drillLog, pair[other]!.id, anchors[other]!, 'other-host')
          isRead = false
        }
        // 读序只看这一对的存档状态，不沿用前面步骤试过的锚。
        const archived = isRead ? await deps.host.archivedSessionIds() : null
        const readOrder = archived?.has(anchors[0]!.sessionId) && !archived.has(anchors[1]!.sessionId) ? [1, 0] : [0, 1]
        for (let k = 0; isRead && k < readOrder.length; k++) {
          if (ctx.shouldStop()) return
          const i = readOrder[k]!
          const anchor: DrillAnchor = anchors[i]!
          const memoryId = pair[i].id
          const cached = logs.get(anchor.sessionId)
          const opened = cached !== undefined ? { kind: 'opened' as const, log: cached } : await drillOpen(
            { memoryId, purpose: 'verify-conflict', anchor, pairAnchors: anchors as DrillAnchor[] },
            // 核实矛盾的读取不占这次运行的下钻名额
            ctx.drillLog, { host: deps.host, noReview: deps.noReview, limit: Infinity },
          )
          if (opened.kind === 'refused' && opened.reason === 'archived-too-early' && k === 0) { readOrder.push(i); continue }
          // 读出处的重试码只记明细：这一对紧接着记 source-unreadable，处数算那一条
          if (opened.kind === 'retry') ctx.skip({ kind: 'resolve-source', target: memoryId, reason: opened.reason, isCounted: false })
          if (opened.kind !== 'opened') { isRead = false; break }
          const source = sourceWindow(opened.log, anchors[i]!)
          if (typeof source === 'string') {
            noteUnreadable(ctx.drillLog, memoryId, anchor, source)
            isRead = false
            break
          }
          ctx.drillLog.attempted.add(drillAnchorKey(anchor))
          sources[i] = source
          logs.set(anchor.sessionId, opened.log)
        }
        if (ctx.shouldStop()) return
        if (!isRead) { skip('source-unreadable'); continue }
        const dialogue = numberDialogue(sources as DialogueSource[], 1, { numberSpeakers: ['user', 'tool'] })
        const evidence = new Map<number, EvidenceKind>()
        for (const [number, ref] of dialogue.refs) {
          if (ctx.shouldStop()) return
          evidence.set(number, ref.truncated ? 'other' : await evidenceKindOf(logs.get(ref.sessionId)!, ref.seq, {
            memoryRoot: deps.memoryRoot, homeDir: deps.homeDir, pluginTools: MEMORY_TOOL_NAMES,
          }))
        }
        if (ctx.shouldStop()) return
        llm ??= await ctx.llm()
        if (ctx.shouldStop()) return
        calls++
        const reply = await ask(llm, buildTierPrompt({ fromKind, pair, dialogue }), parseTierReply, ctx)
        if (ctx.shouldStop()) return
        if (reply === undefined) { unread++; continue }
        const judged = judgeConfidence({ reply, pair, evidence, canChange: id => ctx.canChange(id) })
        const result = await applyFindingConclusion({ ...finding, judged, refs: dialogue.refs, draft: reply.draft, reason: reply.reason }, ctx, deps)
        if (result === 'stopped') return
      }
      if (unread > 0) throw unreadError(unread)
    } finally {
      if (lastAttempted !== undefined) await deps.dreams.saveResolveCursor(ctx.scope, ctx.runId, lastAttempted)
    }
  },
})

type FindingDeps = Pick<ResolveFindingsDeps, 'store' | 'decisions' | 'log' | 'now' | 'tier' | 'focusTypes'>

interface FindingBasis { entry: PendingDecision; basis: string; version?: number | string }

/** 改卡前在认领内重读，按同一份配对依据复核；条目消失或被占用时只记跳过。 */
async function revisePair(
  { entry, basis, version }: FindingBasis, ctx: DreamsStepContext, deps: FindingDeps,
  revise: (current: PendingDecision, pair: [MemoryRecord, MemoryRecord]) => PendingDecision | undefined,
) {
  const read = (id: string) => locateCopy(deps.store, id, ctx.scope)
  const memberEvidence = (id: string, workspace: string | undefined) => readCopyEvidenceForDeletion(deps.store, scopeOfLedger(workspace!), id)
  const warn = (message: string) => { deps.log.warn(`[plastic-memory] ${message}`) }
  const result = await deps.decisions.reviseFinding(entry.id, (current, live) => {
    const checked = checkFinding(current, live, entry, ledgerLabel(ctx.scope), basis, version)
    return 'reason' in checked ? undefined : revise(current, checked.pair)
  }, read, memberEvidence, warn)
  if (result !== 'written') ctx.skip({ kind: 'resolve', target: entry.id, reason: result === 'stale' ? 'basis-changed' : result === 'gone' ? 'entry-changed' : 'busy' })
  return result
}

/** 只因锁定挂起的卡，两条都解锁后恢复成原来那种发现；没改成回 undefined。 */
export async function reopenUnlocked(finding: FindingBasis, ctx: DreamsStepContext, deps: FindingDeps): Promise<PendingDecision | undefined> {
  let reopened: PendingDecision | undefined
  const result = await revisePair(finding, ctx, deps, (current, live) => {
    if (live.some(r => isLocked(r, deps.now())) || current.dreamsHold?.cause !== 'locked') return undefined
    const { dreamsHold, change: _change, evidence: _evidence, ...rest } = current
    reopened = { ...rest, kind: dreamsHold.fromKind }
    return reopened
  })
  return result === 'written' ? reopened : undefined
}

/**
 * 处理一对发现的核实结论，复核通过才改卡或成组写入、结案、记结果。basis 和 conclusion 取自核实时的同一对记忆。
 * refs 用核实时的编号。返回 stopped 时调用方结束这一步，续读位置仍由调用方记。
 */
export async function applyFindingConclusion(input: FindingBasis & { conclusion: string } & (
  | { judged: ConfidenceResult; refs: ReadonlyMap<number, DialogueRef>; draft?: TierReply['draft']; reason?: string }
  | { outcome: 'locked' | 'undone-before' | 'has-secret' }
), ctx: DreamsStepContext, deps: FindingDeps): Promise<'stopped' | void> {
  const { entry, basis, conclusion } = input
  const fromKind = kindOf(entry) as TierFindingKind
  const locked = (records: readonly MemoryRecord[]) => records.some(r => isLocked(r, deps.now()))
  const skip = (reason: string) => ctx.skip({ kind: 'resolve', target: entry.id, reason })
  const notify = (current: PendingDecision, proposal?: DreamsHold['proposal']): PendingDecision => {
    const { suggestion: _suggestion, suggestionFailure: _failure, suggestionAttempts: _attempts, plan: _plan,
      sourceCheck: _sourceCheck, dreamsReview: _review, change: _change, evidence: _evidence, ...rest } = current
    return { ...rest, kind: 'important-pending', dreamsHold: {
      runId: ctx.runId, at: deps.now(), cause: proposal === undefined ? 'locked' : 'important', fromKind, conclusion,
      ...(proposal === undefined ? {} : { proposal }),
    } }
  }
  const handOver = async (outcome: TierOutcome) => {
    if (ctx.shouldStop()) return
    await revisePair(input, ctx, deps, (current, live) => {
      if (locked(live)) return notify(current)
      return { ...current, dreamsReview: { runId: ctx.runId, at: deps.now(), outcome, basis } }
    })
  }
  if ('outcome' in input) {
    if (input.outcome === 'locked') await revisePair(input, ctx, deps, (current, live) => locked(live) ? notify(current) : undefined)
    else await handOver(input.outcome)
    return
  }
  const { judged } = input
  if (!judged.isConfident) {
    if (judged.doubt === 'quota') { skip('quota'); ctx.markUnprocessed(entry.memoryIds) }
    else await handOver(judged.doubt)
    return
  }
  if (ctx.shouldStop()) return 'stopped'
  const { newer, older, change, order } = judged
  const important = isImportant(older, deps.focusTypes())
  const ops = tierPlan({ runId: ctx.runId, conclusion, change, newer, older, draft: input.draft })
  if (ops === undefined) { await handOver('draft-unusable'); return }
  if (change === 'correct' && hasSecret({ ...older, ...ops[0]!.patch } as MemoryRecord)) { await handOver('has-secret'); return }
  const reason = cleanText(input.reason ?? '', TIER_REASON_MAX) || TIER_REASON_DEFAULT
  const excerpts = judged.evidence.map((number): DreamsExcerpt => {
    const ref = input.refs.get(number)!
    return { sessionId: ref.sessionId, seq: ref.seq, speaker: ref.speaker as 'user' | 'tool', text: cleanText(ref.text, TIER_EXCERPT_MAX), ...(ref.at !== undefined ? { at: ref.at } : {}) }
  })
  // 交给用户的方案只记上限的时刻，界面按语言写成句子；直接处理的结果记时刻，也照旧记整句（只认整句的读取方照样有说明）
  const boundAt = order.olderBoundAt === undefined ? {} : { olderBoundAt: order.olderBoundAt }
  const bound = order.olderBoundAt === undefined ? {} : { olderBoundNote: olderBoundNote(order.olderBoundAt) }
  if (ctx.shouldStop()) return 'stopped'
  if (dispositionOf({ isLocked: false, isConfident: true, isImportant: important, tier: resolveTier(deps.tier()) }) === 'hold') {
    await revisePair(input, ctx, deps, (current, live) => {
      if (locked(live)) return notify(current)
      if (hasSecretNow(live, ops)) return undefined
      return { ...notify(current, { ops, newer: newer.id, reason, excerpts, ...boundAt }), change,
        evidence: excerpts.map(({ sessionId, seq }) => ({ sessionId, seq })) }
    })
    return
  }
  return commitFinding({
    entry, basis, conclusion, version: input.version, ops,
    ...(change === 'correct' ? { asOf: asOf(settledAt(newer)) } : {}),
    result: { change, newer: newer.id, older: older.id, ...(important ? { isImportant: true } : {}), reason, excerpts, ...bound, ...boundAt },
  }, ctx, deps)
}

// 核实期间写进的密钥（如标签）不改依据，写前要在现读的两条和改完的整条上再查一遍。
function hasSecretNow(live: readonly MemoryRecord[], ops: readonly ChangeOp[]) {
  return live.some(hasSecret) || ops.some(op => op.kind === 'edit' && hasSecret({ ...live.find(r => r.id === op.memoryId)!, ...op.patch } as MemoryRecord))
}

/**
 * 占住发现并复核两边，按结论组号写入，结案和附加步骤跟写入共用操作日志。成功才按原卡的描述和成员顺序记结果。
 * basis 按同一个 version 计算。单条纠错的 asOf 和 anchor 取自原话，result.older 指被改的一方。
 */
export async function commitFinding(input: FindingBasis & Pick<ApplyOptions, 'asOf' | 'anchor'> & {
  conclusion: string
  ops: readonly ChangeOp[]
  afterCommit?: readonly OpStep[]
  result: Omit<DreamsResult, 'group' | 'fromKind' | 'at' | 'summary' | 'memoryIds'>
}, ctx: DreamsStepContext, deps: Pick<FindingDeps, 'store' | 'decisions' | 'now'>): Promise<'stopped' | void> {
  const { entry, basis, version, conclusion, ops } = input
  const locked = (records: readonly MemoryRecord[]) => records.some(r => isLocked(r, deps.now()))
  const skip = (reason: string) => ctx.skip({ kind: 'resolve', target: entry.id, reason })
  const release = await deps.decisions.hold(entry.id)
  if (release === undefined) { skip('busy'); return }
  try {
    if (ctx.shouldStop()) return 'stopped'
    const current = await deps.decisions.get(entry.id)
    const live = await Promise.all((current?.memoryIds ?? []).map(id => locateCopy(deps.store, id, ctx.scope)))
    if (ctx.shouldStop()) return 'stopped'
    const checked = checkFinding(current, live, entry, ledgerLabel(ctx.scope), basis, version)
    if ('reason' in checked) {
      // 依据和锁同时变化时，沿用先报锁定的顺序；依据不符的返回已保证两条都在用。
      skip(checked.reason === 'basis-changed' && locked(live as MemoryRecord[]) ? 'locked' : checked.reason)
      return
    }
    if (locked(checked.pair)) { skip('locked'); return }
    if (hasSecretNow(checked.pair, ops)) { skip('basis-changed'); return }
    if (ctx.shouldStop()) return 'stopped'
    const group = resolveGroupId(ctx.runId, conclusion)
    // 单条更新只带目标本身，另一方也要在写入段里复核。并成历史版本才清掉旧成员的其他未决卡。
    const grouped = ops.map(op => ({
      ...op, group, basis: op.basis.length === 1 ? [...op.basis, basisOf(checked.pair.find(r => r.id !== op.memoryId)!)] : op.basis,
    }))
    const merged = ops.some(op => op.into?.as === 'version')
    const result = await ctx.apply(grouped, {
      asOf: input.asOf, anchor: input.anchor,
      afterCommit: () => [resolvedFindingStep({
        entryId: entry.id, ...(merged ? { olderId: input.result.older, olderScope: ledgerLabel(ctx.scope) } : {}),
      }), ...(input.afterCommit ?? [])],
    })
    if (result.outcomes.some(o => o.kind === 'skipped' && o.reason === 'quota')) ctx.markUnprocessed(entry.memoryIds)
    if (result.groups?.find(g => g.group === group)?.state !== 'applied') return
    // 每一步都不用写：本来就没事可做，只记明细
    if (!result.outcomes.some(o => o.kind === 'applied')) { ctx.skip({ kind: 'resolve', target: entry.id, reason: 'no-change', isCounted: false }); return }
    // 连同处理掉的那张卡的描述和成员顺序：还原这次运行时按它们把卡挂回去（current 已过 checkFinding）
    await ctx.recordResult({ ...input.result, group, fromKind: kindOf(entry) as TierFindingKind, at: deps.now(),
      summary: current!.summary, memoryIds: [...current!.memoryIds] })
    if (!merged) ctx.holdForNextRun([input.result.older])
  } finally { await release() }
}

/** 续读位置的先后：先比挂账时刻，再比条目 id。 */
function compareCursor(a: ResolveCursor, b: ResolveCursor): number {
  return a.firstSeenAt - b.firstSeenAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

/**
 * 入口与各写入分支共用资格核对；入口尚无依据，返回现读两条的依据供后续复核。
 * 作用域要两项都记着且都是这一轮的范围：没记全的旧条目分不清指的是哪个范围的副本，留给用户或下次体检。
 * 用户手动指出的条目（isUserRaised）按条目已变放弃：入口读到时没有标记、之后才有的，锁内复核时拦住。
 */
function checkFinding(
  current: PendingDecision | undefined, live: ReadonlyArray<MemoryRecord | undefined>, expected: PendingDecision,
  scopeLabel: string, basis: string | undefined, version?: number | string,
): { pair: [MemoryRecord, MemoryRecord]; basis: string } | { reason: 'entry-changed' | 'member-gone' | 'basis-changed' } {
  if (current === undefined || current.settled !== undefined || isUserRaised(current) || kindOf(current) !== kindOf(expected)
    || current.baselineRef !== undefined || !isPairInScope(current, scopeLabel)
    || (kindOf(current) === 'important-pending' && current.dreamsHold?.fromKind !== expected.dreamsHold?.fromKind)
    || !isDeepStrictEqual(current.dreamsReview, expected.dreamsReview)) return { reason: 'entry-changed' }
  if (live.length !== 2 || live.some(r => r?.status !== 'active')) return { reason: 'member-gone' }
  const pair = live as [MemoryRecord, MemoryRecord]
  const freshBasis = pairBasis(pair, version)
  if (basis !== undefined && freshBasis !== basis) return { reason: 'basis-changed' }
  return { pair, basis: freshBasis }
}

function cleanText(text: string, max: number): string {
  return oneLine(maskSecrets(text, { severity: 'suspected' })).slice(0, max)
}

/**
 * 先定完整轮次，再按保存点挑消息；区间内用户原话优先，所有消息共用同一份上限。
 * 找不到锚那一轮（旧锚序号不在、按时间也找不回）为 anchor-lost；那一轮没有消息、或挑出的消息里没有用户和工具的为 empty。
 */
function sourceWindow(log: SessionLog, anchor: SourceAnchor): DialogueSource | Extract<DrillUnreadableReason, 'anchor-lost' | 'empty'> {
  const events = log.events
  let [start, end] = anchor.eventRange
  let relocated = false
  const first = events.find(e => e.seq === start)
  if (isLegacyAnchor(anchor)) {
    if (first === undefined) return 'anchor-lost'
  } else if (!anchorTimeMatches(anchor.at, first?.time, events.find(e => e.seq !== undefined && e.seq > end && e.time !== undefined)?.time)) {
    const found = relocateByTime(anchor, events)
    if (found === null) return 'anchor-lost'
    start = end = found
    relocated = true
  }
  const from = events.findLastIndex(e => e.type === 'turn/start' && e.seq !== undefined && e.seq <= start)
  const next = events.findIndex(e => e.type === 'turn/start' && e.seq !== undefined && e.seq > end)
  const turn = events.slice(Math.max(0, from), next < 0 ? undefined : next)
  // 和最终渲染共用消息筛选，结构事件、注入文本不会挤占窗口。
  const messages = [...numberDialogue([{ sessionId: anchor.sessionId, events: turn }]).refs.values()]
  if (messages.length === 0) return 'empty'
  if (relocated) { start = messages[0]!.seq; end = messages.at(-1)!.seq }
  const size = (text: string) => Math.min(text.length, TIER_WINDOW_MESSAGE_MAX_CHARS)
  let selected = messages
  if (messages.length > TIER_WINDOW_MAX_MESSAGES || messages.reduce((sum, m) => sum + size(m.text), 0) > TIER_WINDOW_MAX_CHARS) {
    const priority = (m: typeof messages[number]) => m.speaker === 'user' && m.seq >= start && m.seq <= end
    const ordered = [...messages].sort((a, b) => Number(priority(b)) - Number(priority(a))
      || Math.abs(a.seq - end) - Math.abs(b.seq - end) || b.seq - a.seq)
    selected = []
    let chars = 0
    for (const m of ordered) {
      if (selected.length === TIER_WINDOW_MAX_MESSAGES || chars + size(m.text) > TIER_WINDOW_MAX_CHARS) break
      selected.push(m)
      chars += size(m.text)
    }
    selected.sort((a, b) => a.seq - b.seq)
  }
  const kept = new Set(selected.map(m => m.seq))
  const positions = selected.map(m => messages.findIndex(all => all.seq === m.seq))
  // 两处出处可能重叠，先在整段上判定，避免撤回那句在另一处编过号就漏算。
  const unread = lastUnreadUser(messages, m => kept.has(m.seq) && m.text.length <= TIER_WINDOW_MESSAGE_MAX_CHARS)
  const source: DialogueSource = {
    sessionId: anchor.sessionId, events: turn.filter(e => e.seq !== undefined && kept.has(e.seq)),
    lastUnreadUserSeq: messages[unread]?.seq,
    clipped: new Map(selected.filter(m => m.text.length > TIER_WINDOW_MESSAGE_MAX_CHARS).map(m => [m.seq, TIER_WINDOW_MESSAGE_MAX_CHARS])),
    omitted: { before: positions[0]! > 0, after: positions.at(-1)! < messages.length - 1,
      gapBefore: selected.filter((_, i) => i > 0 && positions[i]! > positions[i - 1]! + 1).map(m => m.seq) },
  }
  return numberDialogue([source], 1, { numberSpeakers: ['user', 'tool'] }).refs.size === 0 ? 'empty' : source
}
