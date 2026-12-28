import { newWriteOp } from '../storage/table.ts'
import { isAbsolute, resolve } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import { RecordNotFoundError } from '../errors.ts'
import { detectSecrets, errorLogLine, hasCriticalSecret, logLine, maskSecrets } from '../secrets.ts'
import {
  candidateFingerprint, conflictFingerprint, entryCopies, type RaiseOutcome, type RaisePrepared, isBaselineCurrent, isBasisCurrent, isSideCurrent, suggestionBasis, type CopyRef, type MisplacedIgnore, type PendingDecisionsStore,
} from '../governance/decisions.ts'
import { editableRuleLine } from '../governance/rule-edit.ts'
import { editFingerprint } from '../governance/snapshots.ts'
import { genId, isConflictKind, isHeld, kindOf, type LinkIds, type PendingDecision, type ProposalOp, type SuggestionBasis } from '../governance/schema.ts'
import { unreadableFilesOf } from '../storage/listed-unread.ts'
import { legacyMemoryRoot, persistedPathsOf, userMemoryRoot } from '../storage/paths.ts'
import { baselineFor, ruleBasisFor, verticalSideFor } from '../governance/instructions.ts'
import { memberScanFingerprints } from '../governance/checkup-plan.ts'
import { isHoldCurrent } from '../governance/dreams-proposal.ts'
import { executeConfirm, settleAfterWrite, updateRuling, type ConfirmOptions } from '../tools/confirm.ts'
import { executePromote, type PromoteResult } from '../tools/promote.ts'
import { hasDropped, linksOutside, withoutLinks } from '../links.ts'
import { warnLedgerUnread } from '../tools/leftovers.ts'
import { recordedReceiptsOf, rollBackEntry } from '../tools/changeset.ts'
import { copyRefOf, crossWorkspaceNote, gateRecords, locateCopy, locateCopyChecked, readCopyEvidenceForDeletion, targetStateOf } from '../tools/workspace-gate.ts'
import { conflictModelActions, mergeKeeperIndex, verdictOfAction, type MemoryCommandResult, type ProposalSource, type RequestedProposal, type ResolveVerdict } from './contract.ts'
import { contradictionText, generateProposal, generateSuggestion, generateVerticalProposal, generateVerticalSuggestion } from './model-suggestion.ts'
import { readSuggestionSources } from './suggestion-source.ts'
import { ledgerLabel, scopeAt, scopeOfLedger, scopeOfMemory, type Scope } from '../scope.ts'
import { adoptReviewDraft, dismissReviewDraft } from '../tools/dreams-review.ts'
import { adoptDrillProposal, dismissDrillProposal } from '../tools/dreams-drill.ts'
import { type CommandContext, type CommandOf, type Err, type Ok, type BatchWrite, clearDeleted, commandTools, dropEmptyRun, droppedField, fail, fileNameOf, isRunRestoredOf, isStale, runBatch, settleBatch } from './commands-shared.ts'

/** 提升候选所在项目的那一份（同 id 在会话项目里另有一份时不动错）；旧条目没记项目时按会话定位。 */
function candidateCopy(entry: PendingDecision): { target?: Scope } {
  const label = entry.workspaces?.[0]
  const scope = label === undefined ? undefined : scopeOfLedger(label)
  return scope?.kind === 'workspace' ? { target: scope } : {}
}

/** 提升为全局结清时记下的：改前快照，和越界去掉的关联、前提（撤销时核对全局那份要用）。 */
function promotedSettle(r: PromoteResult): { snapshotId?: string; droppedLinks?: LinkIds } {
  const dropped = r.droppedLinks[0]
  return {
    ...(r.snapshotId !== null ? { snapshotId: r.snapshotId } : {}),
    ...(dropped !== undefined ? { droppedLinks: { related: dropped.related, premises: dropped.premises } } : {}),
  }
}

/** 不改写的结论每条记忆的操作，按条目的记忆顺序（横向 A、B；垂直只有那一条记忆）。 */
const KEEP_OPS = {
  horizontal: { 'keep-a': ['keep', 'forget'], 'keep-b': ['forget', 'keep'], 'keep-both': ['keep', 'keep'] },
  vertical: { 'delete': ['forget'], 'keep-both': ['keep'] },
} as const

/** 手动指出矛盾时的说明进摘要前截到多少个码点（截断时最后一个码点换成截断标记）。 */
const RAISE_SUMMARY_MAX = 120
const RAISE_SUMMARY_ELLIPSIS = '…'

/** 手动指出矛盾时用户写的说明 → 条目摘要：遮疑似密钥，连续空白（含换行）换成一个空格，超过上限取前 119 个码点加截断标记。 */
function raiseSummary(note: string): string {
  const points = [...maskSecrets(note, { severity: 'suspected' }).replace(/\s+/g, ' ')]
  return points.length > RAISE_SUMMARY_MAX ? `${points.slice(0, RAISE_SUMMARY_MAX - 1).join('')}${RAISE_SUMMARY_ELLIPSIS}` : points.join('')
}

/**
 * 冲突条目的样子：横向两条记忆，垂直一条记忆加它对应的指令文件；不是这两种（提升候选、超限、不合规的条目）为 undefined。
 * 「重要、等你定」（带梦境留的东西）两条成员、没有基线时按横向：补充要求对它和横向冲突同一套生成、应用。
 */
type ConflictShape = 'horizontal' | 'vertical'
function conflictShape(entry: PendingDecision): ConflictShape | undefined {
  if (isHeld(entry)) return entry.memoryIds.length === 2 && entry.baselineRef === undefined ? 'horizontal' : undefined
  if (!isConflictKind(kindOf(entry))) return undefined
  if (entry.baselineRef === undefined) return entry.memoryIds.length === 2 ? 'horizontal' : undefined
  return entry.memoryIds.length === 1 ? 'vertical' : undefined
}

/**
 * 界面带回来的按要求生成的方案，操作和结论对得上：每条记忆恰好一项、按条目顺序；不改写的结论按 KEEP_OPS，
 * 融合是一条改写（正文、名称不空）加一条删除，垂直改写是那条记忆的一条改写。保留方是不是合并规则选的那条，要读到记忆才知道，写入前另查。
 */
function isProposalShaped(proposal: Pick<RequestedProposal, 'action' | 'ops'>, memoryIds: readonly string[], shape: ConflictShape): boolean {
  const { action, ops } = proposal
  if (ops.length !== memoryIds.length || ops.some((op, i) => op.memoryId !== memoryIds[i])) return false
  const kinds = ops.map(op => op.kind)
  const isDraftFilled = ops.every(op => op.kind !== 'edit' || (op.content.trim() !== '' && op.name.trim() !== ''))
  const keeps: Partial<Record<string, readonly string[]>> = KEEP_OPS[shape]
  const kept = keeps[action]
  if (kept !== undefined) return kinds.join() === kept.join()
  if (shape === 'vertical') return action === 'rewrite' && kinds.join() === 'edit' && isDraftFilled
  return action === 'merge' && [...kinds].sort().join() === 'edit,forget' && isDraftFilled
}

/** 成员身份定位不了的冲突条目（缺 workspaces、或 workspaces 坏了）只能忽略：裁决、生成方案、「给出建议」都先要重新体检补齐。 */
const UNLOCATED_TEXT = '成员身份无法定位，请重新体检后再处理'

/** 等你决定、建议关注这一类命令的处理函数：裁决、采纳、提升与留下、移到项目、忽略与搁置、给建议、审梦境的稿。 */
export function pendingCommands(context: CommandContext) {
  const { deps, cmd, gov, exec, now } = context
  const { executorDeps, notFound, behind, editSecretsProblem, isErr, locate, locateBatch } = commandTools(context)
  const settledEntry = async (id: string) => (await deps.decisions.listSettled()).find(d => d.id === id)
  const openEntryOfKind = async (id: string, kind: ReturnType<typeof kindOf>): Promise<PendingDecision | Err> => {
    const entry = await deps.decisions.get(id)
    if (!entry) return notFound(id)
    if (kindOf(entry) !== kind) return fail(cmd, 'failed', `待处理发现 ${id} 不是 ${kind}（${kindOf(entry)}），未做任何改动`)
    return entry
  }

  /**
   * 给一条冲突补一次建议（「给出建议」和「这两条互相矛盾」共用）：refused 没调模型（各带失败码、说明、memoryIds）；current 已有当前依据的建议，没调模型；
   * done 生成过，带生成结果、写入结果和模型名。
   */
  type SuggestRun =
    | { kind: 'refused'; error: Err }
    | { kind: 'current'; entry: PendingDecision }
    | { kind: 'done'; entry: PendingDecision; shape: ConflictShape; generated: Awaited<ReturnType<typeof generateSuggestion>> | Awaited<ReturnType<typeof generateVerticalSuggestion>>; written: Awaited<ReturnType<PendingDecisionsStore['writeSuggestion']>>; model: string | undefined }
  const suggestFor = async (decisionId: string): Promise<SuggestRun> => {
    const refuse = (error: Err): SuggestRun => ({ kind: 'refused', error })
    const entry = await deps.decisions.get(decisionId)
    if (entry === undefined) return refuse(notFound(decisionId))
    const shape = conflictShape(entry)
    // 「重要、等你定」不写建议，只能补充要求
    if (shape === undefined || isHeld(entry)) return refuse(fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不是冲突，补不了建议`))
    // 同裁决、采纳的定位口径：按条目记下的副本读（作用域加 id），会话所在项目不能替代成员作用域；写入时按同一口径重读核对。
    // 成员身份定位不了的旧条目不读成员，要先重新体检
    const copies = entryCopies(entry)
    if (copies.kind !== 'copies') return refuse(fail(cmd, 'stale', UNLOCATED_TEXT))
    const read = (id: string) => locate(id, undefined)
    const readMember = (id: string, workspace: string) => locateCopy(deps.store, id, scopeOfLedger(workspace))
    const records = await Promise.all(copies.members.map(m => locateCopy(deps.store, m.memoryId, m.scope)))
    const gone = entry.memoryIds.filter((_, i) => records[i]?.status !== 'active')
    if (gone.length > 0) return refuse(behind('not-found', gone, `不存在或已处理：${gone.join('、')}`))
    const live = records as MemoryRecord[]
    // 高危密钥的原文不发给模型；确认存下的疑似密钥同注入，照原文发
    if (live.some(r => hasCriticalSecret(r))) return refuse(fail(cmd, 'has-secret', '含密钥的记忆不发给模型。未做任何改动'))
    // 垂直冲突要这条记忆对应的指令文件（项目记忆是它所在项目的，全局记忆是全局层的）：取不到或不存在时不生成，也不记在条目上
    const vertical = shape === 'vertical' ? await verticalSideFor(deps.instructions, entry, live[0]!) : undefined
    const side = vertical?.side
    if (shape === 'vertical' && side === undefined) return refuse(fail(cmd, 'no-baseline', '这条记忆对应的指令文件读不到，或在体检后改过。重新体检后再试。未做任何改动'))
    const isCurrent = entry.suggestion !== undefined && isBasisCurrent(entry, entry.suggestion.basis, live)
      && (side === undefined || isSideCurrent(entry.suggestion.basis, side))
    if (isCurrent) return { kind: 'current', entry }
    const llm = deps.host.llmOf(exec)
    if (llm === null) return refuse(fail(cmd, 'llm-unavailable', '借用的会话拿不到模型'))
    // 依据版本按生成前读到的算：生成在认领之外（模型调用可能超过认领的 60 秒），写入时认领、重读、核对它
    const basis = suggestionBasis(entry, live, side)
    // 出处按冲突所属的作用域回查；读不到的那条不带，是否回查过由生成器按实际放进提示词的片段定
    const sources = await readSuggestionSources({ workspaces: entry.workspaces, records: live }, deps.getReadEvent?.() ?? null)
    // 那一句此刻能改时多一个改它的结论
    const ruleLine = shape === 'vertical' ? await editableRuleLine(deps.instructions, entry) : undefined
    const summary = contradictionText(entry)
    deps.signal?.throwIfAborted()
    const generated = shape === 'vertical'
      ? await generateVerticalSuggestion({
        summary, baselineRef: entry.baselineRef!, record: live[0]!, baseline: vertical!.texts, isRuleText: entry.baselineTarget !== undefined, source: sources[0], ...(ruleLine !== undefined ? { ruleLine } : {}),
      }, llm)
      : await generateSuggestion({ summary, records: live as [MemoryRecord, MemoryRecord], sources: [sources[0], sources[1]] }, llm)
    const outcome = generated.ok
      ? { suggestion: { id: genId('sg'), action: generated.action, reason: generated.reason, ops: generated.ops, basis, isSourced: generated.isSourced, generatedAt: now, ...(generated.ruleEdit !== undefined ? { ruleEdit: generated.ruleEdit } : {}) } }
      : { failure: { basis, cause: generated.cause, at: now } }
    const memberEvidence = (id: string, workspace: string | undefined) => readCopyEvidenceForDeletion(deps.store, scopeOfLedger(workspace!), id)
    deps.signal?.throwIfAborted()
    const written = await deps.decisions.writeSuggestion(entry.id, outcome, read, memberEvidence, { members: entry.workspaces!, readMember, warn: message => deps.log?.warn(`[plastic-memory] ${message}`) })
    return { kind: 'done', entry, shape, generated, written, model: llm.model }
  }

  /** 「这两条互相矛盾」没建条目时的失败结果。 */
  const raiseRefusal = (refused: Extract<RaiseOutcome, { kind: 'refused' }>): Err => {
    switch (refused.code) {
      case 'not-found': return behind('not-found', refused.memoryIds, `不存在或已处理：${refused.memoryIds.join('、')}。没有生成卡片`)
      case 'stale': return behind('stale', refused.memoryIds, '有记忆刚被改过，界面已换成最新内容。没有生成卡片')
      case 'has-secret': return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。没有生成卡片')
      case 'llm-unavailable': return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      case 'ledger-incomplete': return fail(cmd, 'ledger-incomplete', '待处理记录有读不出的条目。没有生成卡片')
      case 'ledger-ambiguous': return fail(cmd, 'ledger-ambiguous', '这一对以前有几次处理记录，说不准接哪一条。没有生成卡片')
      case 'claimed': return fail(cmd, 'claimed', '这一对正在被别处处理。没有生成卡片')
    }
  }

  /**
   * 「这两条互相矛盾」建了条目之后的终态，按现读的条目定，不看这次模型答了什么：读不出按 none（不说卡已消失）；
   * 确认没有、已结清、改判成冲突和「重要、等你定」以外的种类为 created-gone；「重要、等你定」按视图画卡的同一判定（isHeld）为 held，不画的为 created-gone；
   * 冲突按副本读两条（不在用的当缺失），有当前依据的建议时按结论分 ready、not-conflict，其余（含读取出错）为 none。
   */
  const raiseTerminal = async (id: string): Promise<{ raise: 'created'; suggestion: 'ready' | 'not-conflict' | 'none' | 'held' } | { raise: 'created-gone' }> => {
    const none = { raise: 'created', suggestion: 'none' } as const
    try {
      const read = await deps.decisions.getChecked(id)
      if (read.kind === 'unreadable') return none
      if (read.kind === 'absent' || read.entry.settled !== undefined) return { raise: 'created-gone' }
      const { entry } = read
      if (isHeld(entry)) return { raise: 'created', suggestion: 'held' }
      if (kindOf(entry) !== 'conflict') return { raise: 'created-gone' }
      const copies = entryCopies(entry)
      if (entry.suggestion === undefined || copies.kind !== 'copies') return none
      const members = await Promise.all(copies.members.map(m => locateCopy(deps.store, m.memoryId, m.scope)))
      const live = members.map(r => (r?.status === 'active' ? r : undefined))
      if (live.some(r => r === undefined) || !isBasisCurrent(entry, entry.suggestion.basis, live)) return none
      return { raise: 'created', suggestion: entry.suggestion.action === 'keep-both' ? 'not-conflict' : 'ready' }
    } catch (error) {
      ;(deps.log ?? console).warn(`[plastic-memory] 手动指出的矛盾 ${id} 建好后没读出现状：${errorLogLine(error)}`)
      return none
    }
  }

  /** 结清这次提升或留下，返回条目 id。 */
  type SettleCandidate = (verdict: 'promoted' | 'keep-local', opts: { snapshotId?: string; fingerprint?: string; misplacedIgnore?: MisplacedIgnore; droppedLinks?: LinkIds }) => Promise<string>
  /** 写进 AGENTS.md 后插件不再管理它：有条目就移出账本（返回它的 id），没有就什么都不记。 */
  type DropCandidate = () => Promise<string | undefined>

  /**
   * 按记忆 id 提升或留在本项目。等你决定里已有它的提升候选条目：先认领那一条，和待处理卡、体检、另一处的就地处理互斥，
   * 认领后条目仍未决、记忆仍符合条件才做，做完结清那一条。还没有条目：直接做，做成之后才记一条已结清的，
   * 账本里不留没做成的条目，体检也清不掉一条还没记的。isInPlace（对话卡片、右侧栏）时这样新记的条目标 isBornSettled，撤销时移出账本。
   */
  const isCandidateEntryOf = (e: PendingDecision, r: MemoryRecord) =>
    kindOf(e) === 'promote-candidate' && e.memoryIds[0] === r.id && e.workspaces?.[0] === r.workspacePath
  const onCandidateEntry = async (
    memoryId: string, scope: Scope | undefined, isEligible: (r: MemoryRecord) => boolean, isInPlace: boolean,
    act: (rec: MemoryRecord, settle: SettleCandidate, drop: DropCandidate) => Promise<MemoryCommandResult>,
  ): Promise<MemoryCommandResult> => {
    const seen = await locate(memoryId, scope)
    if (!seen || !isEligible(seen)) return notFound(memoryId)
    const open = (await deps.decisions.list()).find(e => isCandidateEntryOf(e, seen))
    if (open === undefined) {
      // 一步记成已结清：先记未决再结清的话，两步之间体检同步提升候选会把它当「已不是候选」清掉，撤销就找不到它
      return await act(seen, async (verdict, { fingerprint, ...opts }) => {
        // 动手期间体检刚挂进等你决定的：结清那一条，不另记一条；那一条读不出时照样另记，这次的结论和撤销不丢
        const raced = (await deps.decisions.list()).find(e => isCandidateEntryOf(e, seen))
        if (raced !== undefined && await settleAfterWrite(deps, raced.id, verdict, now, { ...opts, ...(fingerprint !== undefined ? { fingerprint } : {}) }) === 'settled') return raced.id
        const entry = await deps.decisions.addSettled(
          { kind: 'promote-candidate', memoryIds: [seen.id], summary: seen.summary, workspaces: [seen.workspacePath!], fingerprint: fingerprint ?? candidateFingerprint(seen) },
          verdict, now, isInPlace ? { ...opts, isBornSettled: true } : opts,
        )
        return entry.id
      }, async () => undefined)
    }
    const claimed = await deps.decisions.withClaim(open.id, async () => {
      const rec = await locate(memoryId, scope)
      if ((await deps.decisions.get(open.id)) === undefined || !rec || !isEligible(rec)) return notFound(memoryId)
      return await act(rec, async (verdict, opts) => {
        await settleAfterWrite(deps, open.id, verdict, now, opts)
        return open.id
      }, async () => {
        await deps.decisions.remove(open.id)
        return open.id
      })
    })
    return claimed.isClaimed ? claimed.value : fail(cmd, 'claimed', `待处理发现 ${open.id} 正在被另一次操作处理，未做任何改动`)
  }
  const isProjectMemory = (r: MemoryRecord) => r.status === 'active' && r.scope === 'workspace'
  const isCandidate = (r: MemoryRecord) => isProjectMemory(r) && r.globalCandidate === true

  /**
   * 留在本项目：清掉候选标记，条目按记忆此刻的内容记指纹结清（上次体检后模型改过内容的话，账本里的旧指纹对不上，同内容再被标记会白提示一次）。
   * 顺带忽略这条记忆的「放错层」（指纹取此刻的记忆）：留下就是定了它放在本项目，建议关注里不再提、不再扣分。原本已经忽略着的不另写；
   * 写了的记进条目，撤销时只删这一条。
   */
  const keepLocal = async (
    memoryId: string, workspacePath: string | undefined, allowCrossWorkspace: boolean | undefined, settle: SettleCandidate,
    options: { target?: Scope } = {},
  ): Promise<MemoryCommandResult> => {
    const r = await executePromote(
      { confirmedIds: [memoryId], target: 'global', dismiss: true, allowCrossWorkspace },
      gov, { store: deps.store, agentsMd: deps.agentsMd, snapshots: deps.snapshots, now: () => now }, options,
    )
    if (r.rejected.length > 0) return fail(cmd, 'cross-workspace', r.message, r.rejected)
    if (r.dismissed.length === 0) return fail(cmd, 'failed', r.message)
    // 只认刚清掉标记的那一层：别层同 id 的副本不算它
    const current = await deps.store.get(memoryId, scopeAt(workspacePath))
    // 候选标记已经清掉，忽略没写成也要接着结清：按没写忽略算，之后可能再提醒一次放错层
    const written = current === undefined ? undefined : await deps.ignores.ignoreIfAbsent('misplaced', [current], now).catch((error: unknown) => {
      ;(deps.log ?? console).warn(`[plastic-memory] 留在本项目时没能忽略放错层的提醒：${errorLogLine(error)}`)
      return undefined
    })
    const decisionId = await settle('keep-local', current === undefined ? {} : {
      fingerprint: candidateFingerprint(current),
      ...(written !== undefined ? { misplacedIgnore: { ignoredAt: written.ignoredAt, fingerprint: written.fingerprints[0]! } } : {}),
    })
    return { ok: true, cmd, decisionId, memoryIds: r.dismissed }
  }

  /**
   * 裁决一条体检挂的待处理项（冲突直接选、采纳建议 adopt；四种新发现按种类能用的裁决，服务端核对）。as-versions 带 current（留作当前的那条）。
   * 结果同一种形状：败方含高危密钥已物理删除时 isHardDeleted（有没处理到的地方时另带 isPartial），结论没记下时 isUnrecorded，
   * 记了快照的带 snapshotId 供撤销。
   */
  const resolveConflict = async (
    decisionId: string, verdict: ResolveVerdict, allowCrossWorkspace: boolean | undefined,
    adopt?: { basis: NonNullable<ConfirmOptions['adopt']>; memoryIds: string[] },
    current?: string,
  ): Promise<MemoryCommandResult> => {
    // 垂直冲突：采纳时核对依据里的基线；升级前导入的没有指纹，两边都留时要按这条记忆对应的指令文件现算
    const r = await executeConfirm(
      { action: 'resolve', decisionId, verdict, ...(current !== undefined ? { current } : {}), allowCrossWorkspace },
      gov, executorDeps, adopt !== undefined ? { adopt: adopt.basis } : {},
    )
    if (r.kind === 'error') {
      if (r.code === 'cross-workspace') return fail(cmd, 'cross-workspace', r.message, r.rejected)
      if (r.code === 'stale') return behind('stale', adopt?.memoryIds ?? [], r.message)
      // 认领之后重读才发现条目没了（刚被别处裁决完）：和一开始就查不到同一个说法
      if (r.code === 'not-found') return notFound(decisionId)
      return fail(cmd, r.code ?? 'failed', r.message)
    }
    if (r.kind === 'resolved' && r.isUnrecorded) return { ok: true, cmd, decisionId, isUnrecorded: true }
    if (r.kind === 'resolved' && r.isHardDeleted) return { ok: true, cmd, decisionId, isHardDeleted: true, ...(r.isPartial ? { isPartial: true as const } : {}) }
    const snapshotId = (await settledEntry(decisionId))?.settled?.snapshotId
    return { ok: true, cmd, decisionId, ...(snapshotId !== undefined ? { snapshotId } : {}) }
  }

  // —— 采纳融合建议、按要求融合、垂直冲突改写这条记忆 ——

  /**
   * 改写记忆要落盘的方案：结论（融合、垂直改写）、来源、逐条操作、依据版本；按要求的方案带用户对疑似密钥的确认（allowSecret）。
   * 采纳建议时由认领后重读的条目给出（建议已换了一份或结论不同为 undefined，按依据失效算）。
   */
  type RewritePlan = { action: 'merge' | 'rewrite'; source: ProposalSource; ops: readonly ProposalOp[]; basis: SuggestionBasis; allowSecret?: boolean | undefined }

  /**
   * 先认领条目、再认领冲突身份（同要删一方的裁决），和裁决、撤销、体检挂账、另一个标签页的采纳互斥；认领后重读条目再动手。
   */
  const adoptPlan = async (decisionId: string, planOf: (entry: PendingDecision) => RewritePlan | undefined, allowCrossWorkspace: boolean | undefined): Promise<MemoryCommandResult> => {
    const claimed = await deps.decisions.withClaim(decisionId, async () => {
      const entry = await deps.decisions.get(decisionId)
      if (entry === undefined) return notFound(decisionId)
      const paired = await deps.decisions.withPairClaim(entry, () => planClaimed(entry, planOf(entry), allowCrossWorkspace))
      return paired.isClaimed ? paired.value : fail(cmd, 'claimed', `待处理发现 ${entry.id} 的这一对记忆正在被另一次操作处理，未做任何改动`)
    })
    return claimed.isClaimed ? claimed.value : fail(cmd, 'claimed', `待处理发现 ${decisionId} 正在被另一次操作处理，未做任何改动`)
  }

  /**
   * 持有认领时按方案改写记忆：核对方案还在（采纳建议时建议 id 一致）和依据（冲突指纹、涉及记忆的完整内容指纹和作用域键）。
   * 融合：保留方改写成融合稿、另一条软删；垂直改写：那条记忆改写成改写稿，另按这条记忆此刻对应的指令文件核对依据里的基线（取不到
   * 或指令文件改过按失效算），指令文件不碰。用整理所选的逐项执行（写入那一刻锁内按依据里的指纹再比一次）。整批一份快照。
   * 结账自己做（plan-applied，见 settlePlanned）；某一项没写成时同整理所选：已写的按写入记录条件回退，没退干净的仍是这次写下的照常记一笔可撤销的账，
   * 别处接着改过的列进 unrecordedIds，冲突条目不结清。允许全局与项目之间的冲突（写进哪条由生成建议时的合并规则定）。
   */
  const planClaimed = async (entry: PendingDecision, plan: RewritePlan | undefined, allowCrossWorkspace: boolean | undefined): Promise<MemoryCommandResult> => {
    const isRewrite = plan?.action === 'rewrite'
    const subject = isRewrite ? '这条记忆' : '这两条'
    const draftName = isRewrite ? '改写稿' : '融合稿'
    const stale = () => behind('stale', entry.memoryIds, plan?.source === 'request'
      ? `${subject}${isRewrite ? '或指令文件' : ''}在方案生成后被改过，处理方案已失效。未做任何改动`
      : `${subject}${isRewrite ? '或指令文件' : ''}刚被改过或建议已换了一份，建议已失效。未做任何改动`)
    if (plan === undefined) return stale()
    // 同裁决的定位口径：按条目记下的副本读，一直用到实际写入；成员身份定位不了的旧条目要先重新体检。不在用的按对不上算
    const copies = entryCopies(entry)
    if (copies.kind !== 'copies') return fail(cmd, 'stale', UNLOCATED_TEXT)
    const located = await Promise.all(copies.members.map(m => locateCopy(deps.store, m.memoryId, m.scope)))
    const live = located.map(r => (r?.status === 'active' ? r : undefined))
    if (!isBasisCurrent(entry, plan.basis, live)) return stale()
    const records = live as MemoryRecord[]
    const edit = plan.ops.find(op => op.kind === 'edit')
    const keeper = records.find(r => r.id === edit?.memoryId)
    const loser = records.find(r => r.id !== keeper?.id && plan.ops.some(op => op.kind === 'forget' && op.memoryId === r.id))
    // 垂直改写：采纳时按这条记忆此刻对应的指令文件重算，和依据里记的对上才执行
    // 对规则条的条目按那条规则现读（目标规则还在、能核对才对得上），旧形状的按记忆的作用域取整份指令文件
    const target = entry.baselineTarget
    const baseline = isRewrite && target === undefined ? await baselineFor(deps.instructions, records[0]!) : null
    const rule = isRewrite && target !== undefined ? await ruleBasisFor(deps.instructions, { baselineTarget: target }) : null
    if (isRewrite && !(rule !== null ? isSideCurrent(plan.basis, rule.basis) : isBaselineCurrent(plan.basis, baseline))) return stale()
    // 写进哪条按合并规则定（全局优先，其次先建的）：界面带回来的方案也不能把融合稿写到另一条上
    const isShaped = isRewrite
      ? plan.ops.length === 1 && edit?.kind === 'edit' && keeper === records[0]
      : edit?.kind === 'edit' && keeper !== undefined && loser !== undefined && records[mergeKeeperIndex(records as [MemoryRecord, MemoryRecord])] === keeper
    if (!isShaped || edit?.kind !== 'edit' || keeper === undefined) {
      return fail(cmd, 'invalid-args', isRewrite ? `待处理发现 ${entry.id} 的改写方案不是这条记忆的一条改写，未做任何改动` : `待处理发现 ${entry.id} 的融合方案不是保留方一条改写加另一条删除，未做任何改动`)
    }
    const { rejected } = gateRecords(records, gov, allowCrossWorkspace)
    if (rejected.length > 0) return fail(cmd, 'cross-workspace', crossWorkspaceNote(rejected, []), rejected)
    // 建议存盘时已保证稿里的疑似值都出自原文，采纳不再等确认；按要求的稿等用户确认（allowSecret）。高危照拦
    const secretProblem = editSecretsProblem([edit], plan.source === 'suggestion' ? true : plan.allowSecret)
    if (secretProblem !== undefined) return secretProblem

    const what = isRewrite ? (plan.source === 'request' ? '按要求改写' : '采纳改写建议') : (plan.source === 'request' ? '按要求融合' : '采纳融合建议')
    // 两条都当依据：哪一条的内容在这之后变了，都不往里写、也不按它删另一条
    const ran = await runBatch([
      { record: keeper, op: edit },
      ...(loser !== undefined && !isRewrite ? [{ record: loser, op: { kind: 'forget' as const, into: keeper } }] : []),
    // 疑似密钥是用户存下时确认过的，照常软删、可恢复；只有高危软删不了（依据比对已先挡下，这里是锁内兜底）
    ], isRewrite ? [] : records.filter(r => r !== keeper && r !== loser), { summary: `${what}（${entry.id}）`, isSecret: hasCriticalSecret }, deps, now)
    try {
    let left: { kept: BatchWrite[]; unrecorded: string[] }
    if (ran.kind === 'done') {
      const unsettled = await settlePlanned(entry, plan, ran.runId, ran.writes, !isRewrite ? undefined : rule !== null ? [target!.ruleId] : baseline ?? undefined)
      if (unsettled === undefined) {
        // runBatch 对没有变化的稿原样交回读到的记录，只有这时保留方没有内容改动可记。
        if (!isRewrite && ran.writes.some(w => w.written === keeper)) await updateRuling(deps, copyRefOf(keeper), now, 'keep')
        const snapshotId = (await deps.decisions.listSettled().catch(() => [])).find(d => d.id === entry.id)?.settled?.snapshotId
        return { ok: true, cmd, decisionId: entry.id, memoryIds: ran.writes.map(w => w.memoryId), ...(snapshotId !== undefined ? { snapshotId } : {}) }
      }
      left = unsettled
    } else {
      left = ran
      if (left.kept.length === 0 && left.unrecorded.length === 0) {
        await dropEmptyRun(ran.runId, deps)
        const { failure } = ran
        if (failure.kind === 'thrown') throw failure.error
        if (failure.kind === 'has-secret') return fail(cmd, 'has-secret', `记忆 ${failure.memoryId} 刚被写进密钥，没有删除；${draftName}已退回`)
        return behind(failure.kind, [failure.memoryId], `${subject}刚被改过，界面已换成最新内容；${draftName}已退回`)
      }
    }
    // 没退干净的记一笔可撤销的账（冲突条目留着，不结清）；账也记不上的列进没记上账的，改前的内容仍在各自的撤销快照里
    const { kept } = left
    const batch = await settleBatch(ran.runId, kept, deps, entry.id).catch(() => undefined)
    return {
      ok: true, cmd, ...(batch !== undefined ? { decisionId: batch.id } : {}), memoryIds: batch !== undefined ? kept.map(w => w.memoryId) : [],
      ...(batch?.settled?.snapshotId !== undefined ? { snapshotId: batch.settled.snapshotId } : {}),
      isPartial: true, unrecordedIds: batch !== undefined || kept.length === 0 ? left.unrecorded : [...left.unrecorded, ...kept.map(w => w.memoryId)],
    }
    } finally {
      await ran.release()
    }
  }

  /**
   * 按方案改写的结账：冲突条目结清为 plan-applied，这次的逐操作回执从整理记录挪到它上面（撤销按它们逐个还原），改后指纹按写下的那几份算
   * （垂直改写再加这条记忆对应的指令文件，同体检）；结清之后才清掉引用被删那条的其他条目（冲突条目自己留着；垂直改写没有被删的），
   * 结清不成时那些条目原样留着。结清之后重读被删的那条：已被别处彻底删除就把这条结清也撤掉（彻底删除的连带清理可能正好落在结清的读写之间）；
   * 改写的那条被别处删掉同理；这一刻读不出、确认不了被删掉的不清，记一条日志。任一步抛错时重读账本：已结清就算记上了；没有就按回执撤回，撤干净了把错误抛出去，没撤干净的（回执读不出、还等着补记、一条都没撤的也算）
   * 交回调用方如实报「部分完成」。
   * 结清了返回 undefined。
   */
  const settlePlanned = async (
    entry: PendingDecision, plan: RewritePlan, runId: string, writes: readonly BatchWrite[], baseline: readonly string[] | undefined,
  ): Promise<{ kept: BatchWrite[]; unrecorded: string[] } | undefined> => {
    let snapshotId = ''
    const warnUnread = (memoryId: string) => (deps.log ?? console).warn(`[plastic-memory] 无法确认记忆 ${memoryId} 是否已彻底删除，相关撤销记录先留着`)
    try {
      const changes = await recordedReceiptsOf(deps, runId)
      snapshotId = changes.find(c => c.snapshotId !== undefined)?.snapshotId ?? ''
      const written = new Map(writes.map(w => [w.memoryId, w.written]))
      const isSettled = await deps.decisions.settlePlan(entry.id, {
        writes, changes,
        proposal: { source: plan.source, action: plan.action }, snapshotId,
        fingerprint: conflictFingerprint(entry.memoryIds.map(id => written.get(id)!), baseline),
        memberScanFingerprints: memberScanFingerprints(entry.memoryIds.map(id => written.get(id)!)),
      }, now)
      if (!isSettled) throw new Error(`待处理发现 ${entry.id} 已在别处处理，这次${plan.action === 'rewrite' ? '改写' : '融合'}没有记上`)
      // 回执已经在冲突条目上：临时的整理记录不再留
      await deps.decisions.remove(runId).catch(() => {})
      for (const w of writes.filter(w => w.op === 'forget')) {
        const scope = scopeOfMemory(w.written)
        const found = scope === undefined ? undefined : await locateCopyChecked(deps.store, w.memoryId, scope)
        if (found?.isReadable === false) warnUnread(w.memoryId)
        if (found?.isReadable === true && found.value === undefined) {
          const { isComplete } = await deps.decisions.dropDependingOn(new Set(changes.flatMap(c => (c.snapshotId !== undefined ? [c.snapshotId] : []))), w.memoryId)
          if (!isComplete) warnLedgerUnread([w.memoryId], deps.log)
        }
      }
      await clearDeleted(deps, writes.filter(w => w.op === 'forget').map(w => copyRefOf(w.written)), entry.id, true)
      // 改写的那条同理：结清的读写之间被别处删掉，删除的连带清理已经跑过，这条结清（连同建议稿）是被写回来的，照删除的规矩清掉：
      // 进了最近删除的按软删（刚结清的这条留作撤销），不在了的、被取代的整条清
      const dropped: CopyRef[] = []
      const softDropped: CopyRef[] = []
      for (const w of writes.filter(w => w.op === 'edit')) {
        const scope = scopeOfMemory(w.written)
        const found = scope === undefined ? undefined : await locateCopyChecked(deps.store, w.memoryId, scope)
        // 在用的那份可能就在读不出的地方：不当成被删掉
        if (found !== undefined && found.unread.length > 0) {
          warnUnread(w.memoryId)
          continue
        }
        const status = found === undefined ? 'active' : found.value?.status
        if (status === 'deleted') softDropped.push(copyRefOf(w.written))
        else if (status !== 'active') dropped.push(copyRefOf(w.written))
      }
      if (dropped.length > 0) await clearDeleted(deps, dropped)
      if (softDropped.length > 0) await clearDeleted(deps, softDropped, undefined, true)
      return undefined
    } catch (error) {
      const recorded = (await deps.decisions.listSettled().catch(() => []))
        .some(d => d.id === entry.id && d.settled?.verdict === 'plan-applied' && d.settled.snapshotId === snapshotId)
      if (recorded) {
        await deps.decisions.remove(runId).catch(() => {})
        return undefined
      }
      // 整理记录读不出、或还有回执等着补记：不知道有哪些回执，一条都没退，写下的都还在
      const left = await rollBackEntry(runId, { by: 'gui' }, deps).catch(() => ({ kept: writes.map(w => w.memoryId), unrecorded: undefined }))
      if (left.kept === undefined && left.unrecorded === undefined) {
        await dropEmptyRun(runId, deps)
        throw error
      }
      return { kept: writes.filter(w => left.kept?.includes(w.memoryId) === true), unrecorded: left.unrecorded ?? [] }
    }
  }

  return {
    async resolve(command: CommandOf<'resolve'>): Promise<MemoryCommandResult> {
      const entry = await deps.decisions.get(command.decisionId)
      if (command.keep !== undefined) {
        if (entry === undefined) return fail(cmd, 'stale', '这张卡已经处理过或不在了，未做任何改动')
        if (kindOf(entry) !== 'global-default') return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不是「几个项目另有规定」卡，不收保留，未做任何改动`)
      }
      if (entry === undefined) return notFound(command.decisionId)
      if (kindOf(entry) === 'global-default') {
        // 这种卡只有「保留」一种处理：不进冲突裁决
        if (command.keep === undefined || command.verdict !== 'dismiss' || command.current !== undefined || command.suggestionId !== undefined) {
          return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 只能保留，未做任何改动`)
        }
        const kept = await deps.decisions.keepGlobalDefault(entry.id, command.keep, memoryId => locateCopy(deps.store, memoryId, { kind: 'global' }), now, message => deps.log?.warn(`[plastic-memory] ${message}`))
        switch (kept.kind) {
          case 'kept': return { ok: true, cmd, decisionId: entry.id, keepId: kept.keepId }
          case 'stale': return fail(cmd, 'stale', '这张卡或这条全局记忆刚变过，未做任何改动')
          case 'claimed': return fail(cmd, 'claimed', `待处理发现 ${entry.id} 正在被另一次操作处理，未做任何改动`)
          case 'lock-unavailable': return fail(cmd, 'lock-unavailable', '写锁此刻不可用，未做任何改动')
        }
      }
      if (command.suggestionId !== undefined && entry.suggestion?.id === command.suggestionId && entry.suggestion.action === 'edit-rule') {
        return fail(cmd, 'invalid-args', '改指令文件里的一句要先在卡上确认，未做任何改动')
      }
      return await resolveConflict(command.decisionId, command.verdict, command.allowCrossWorkspace, undefined, command.current)
    },

    async applyProposal(command: CommandOf<'apply-proposal'>): Promise<MemoryCommandResult> {
      const entry = await deps.decisions.get(command.decisionId)
      if (entry === undefined) return notFound(command.decisionId)
      const shape = conflictShape(entry)
      const { proposal } = command
      // 「重要、等你定」上没有处理建议，只收按要求生成的方案
      if (shape === undefined || (proposal === undefined && isHeld(entry))) return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不是冲突，没有可采纳的建议`)
      // 改指令文件里的一句只走确认凭据（prepare-rule-edit、apply-rule-edit），这里不执行
      if (proposal?.action === 'edit-rule' || (proposal === undefined && entry.suggestion !== undefined && entry.suggestion.id === command.suggestionId && entry.suggestion.action === 'edit-rule')) {
        return fail(cmd, 'invalid-args', '改指令文件里的一句要先在卡上确认，未做任何改动')
      }
      if (proposal !== undefined) {
        // 按要求生成的方案由界面带回：先查结论是这条目能交给模型的、操作和结论对得上，落盘时按带回的依据版本核对（认领后、锁内各一次）
        if (!conflictModelActions(shape, entry.dreamsHold?.fromKind).includes(proposal.action)) return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不能按这个结论处理（${proposal.action}），未做任何改动`)
        if (!isProposalShaped(proposal, entry.memoryIds, shape)) return fail(cmd, 'invalid-args', `处理方案的操作和结论对不上（${proposal.action}），未做任何改动`)
        const verdict = verdictOfAction(proposal.action)
        if (verdict === undefined) {
          const action = proposal.action === 'rewrite' ? 'rewrite' : 'merge'
          return await adoptPlan(entry.id, () => ({ action, source: 'request', ops: proposal.ops, basis: proposal.basis, allowSecret: command.allowSecret }), command.allowCrossWorkspace)
        }
        return await resolveConflict(entry.id, verdict, command.allowCrossWorkspace, { basis: { request: { action: proposal.action, basis: proposal.basis } }, memoryIds: entry.memoryIds })
      }
      const { suggestion } = entry
      const stale = () => behind('stale', entry.memoryIds, `${shape === 'vertical' ? '这条记忆' : '这两条'}刚被改过或建议已换了一份，建议已失效。未做任何改动`)
      if (suggestion === undefined || suggestion.id !== command.suggestionId) return stale()
      // 结论按账本上这一份定，不信界面；认领条目后执行器再核对一次 id 和依据
      const verdict = verdictOfAction(suggestion.action)
      if (verdict === undefined) {
        const { id: suggestionId, action } = suggestion
        if (action !== 'merge' && action !== 'rewrite') return stale()
        return await adoptPlan(entry.id, current => (current.suggestion?.id === suggestionId && current.suggestion.action === action
          ? { action, source: 'suggestion', ops: current.suggestion.ops, basis: current.suggestion.basis }
          : undefined), command.allowCrossWorkspace)
      }
      return await resolveConflict(entry.id, verdict, command.allowCrossWorkspace, { basis: { suggestionId: suggestion.id }, memoryIds: entry.memoryIds })
    },

    async promote(command: CommandOf<'promote'>): Promise<MemoryCommandResult> {
      const entry = await openEntryOfKind(command.decisionId, 'promote-candidate')
      if (isErr(entry)) return entry
      const r = await executePromote(
        { confirmedIds: entry.memoryIds.slice(0, 1), target: command.target, allowCrossWorkspace: command.allowCrossWorkspace },
        gov, { store: deps.store, agentsMd: deps.agentsMd, snapshots: deps.snapshots, now: () => now }, { ...candidateCopy(entry), reviewedBy: 'user' },
      )
      if (r.rejected.length > 0) return fail(cmd, 'cross-workspace', r.message, r.rejected)
      if (r.taken.length > 0) return fail(cmd, 'target-taken', r.message)
      if (r.promoted.length === 0) return fail(cmd, 'failed', r.message)
      // 提升为全局留账供保留期内撤销；写进 AGENTS.md 后插件不再管理它，条目移出账本
      if (command.target === 'global') await settleAfterWrite(deps, entry.id, 'promoted', now, promotedSettle(r))
      else await deps.decisions.remove(entry.id)
      return { ok: true, cmd, decisionId: entry.id, memoryIds: r.promoted.map(p => p.id), ...(r.snapshotId !== null ? { snapshotId: r.snapshotId } : {}), ...droppedField(r.droppedLinks) }
    },

    async promoteMemory(command: CommandOf<'promote-memory'>): Promise<MemoryCommandResult> {
      // 只提升指明的那一份、且它此刻仍在项目里：已提升、已删、不存在的什么都不动；就地提升（isCandidateRequired）还要它此刻仍是候选，
      // 别处刚「留在本项目」的不再提升。去处同 promote：提升为全局留账供保留期内撤销（按提升候选记，已在等你决定里时结清那一条），撤销走 undo；
      // 写进 AGENTS.md（含密钥的不写，回 failed）后插件不再管理它，条目移出账本
      const isInPlace = command.isCandidateRequired === true
      const target = command.target ?? 'global'
      return await onCandidateEntry(command.memoryId, command.layer, isInPlace ? isCandidate : isProjectMemory, isInPlace, async (rec, settle, drop) => {
        const r = await executePromote(
          { confirmedIds: [rec.id], target, allowCrossWorkspace: command.allowCrossWorkspace },
          gov, { store: deps.store, agentsMd: deps.agentsMd, snapshots: deps.snapshots, now: () => now },
          { target: { kind: 'workspace', workspacePath: rec.workspacePath! }, reviewedBy: 'user' },
        )
        if (r.rejected.length > 0) return fail(cmd, 'cross-workspace', r.message, r.rejected)
        if (r.taken.length > 0) return fail(cmd, 'target-taken', r.message)
        if (r.promoted.length === 0) return fail(cmd, 'failed', r.message)
        const decisionId = target === 'global' ? await settle('promoted', promotedSettle(r)) : await drop()
        return { ok: true, cmd, ...(decisionId !== undefined ? { decisionId } : {}), memoryIds: r.promoted.map(p => p.id), ...(r.snapshotId !== null ? { snapshotId: r.snapshotId } : {}), ...droppedField(r.droppedLinks) }
      })
    },

    async keepLocalMemory(command: CommandOf<'keep-local-memory'>): Promise<MemoryCommandResult> {
      // 只认此刻仍是候选的那一份：已提升、已留下、已删的什么都不动
      return await onCandidateEntry(command.memoryId, command.layer, isCandidate, true, (rec, settle) =>
        keepLocal(rec.id, rec.workspacePath, command.allowCrossWorkspace, settle, { target: { kind: 'workspace', workspacePath: rec.workspacePath! } }))
    },

    async moveMemory(command: CommandOf<'move-memory'>): Promise<MemoryCommandResult> {
      const { memoryId } = command
      if (!isAbsolute(command.workspacePath)) return fail(cmd, 'invalid-args', `目标项目不是绝对路径：${command.workspacePath}`)
      // 去掉末尾斜杠、.. 这类写法差异，之后的跨项目门、查重、落盘、记账都按这一个路径
      const workspacePath = resolve(command.workspacePath)
      // 只认全局那一份、且它此刻还在用：已移走、已删、不存在的什么都不动
      const rec = await locateCopy(deps.store, memoryId, { kind: 'global' })
      if (!rec || rec.status !== 'active') return notFound(memoryId)
      // 跨项目门按目标项目判：移过去之后它就是那个项目的记忆
      const { rejected } = gateRecords([{ id: rec.id, scope: 'workspace', workspacePath }], gov, command.allowCrossWorkspace)
      if (rejected.length > 0) return fail(cmd, 'cross-workspace', crossWorkspaceNote(rejected, []), rejected)
      // 目标项目里已有这个 id（在用的或最近删除里的）：搬过去会盖掉或撞上它；目录列不出、看不出有没有的也不搬
      const state = await targetStateOf(deps.store, rec.id, { kind: 'workspace', workspacePath })
      if (state === 'taken') return fail(cmd, 'target-taken', `${workspacePath} 里已有记忆 ${rec.id}，未做任何改动`)
      if (state === 'unlisted') return fail(cmd, 'failed', `${workspacePath} 的记忆目录读不出，看不出那里有没有记忆 ${rec.id}，未做任何改动`)
      const snapshot = await deps.snapshots.capture({ operation: 'pre-update', description: `把记忆 ${rec.id} 从全局移到 ${workspacePath} 前`, records: [rec] }, now)
      // 只搬全局这一份（只认层）：内容、id、出处、时间戳不动；撞名由文件表按规则换文件名。
      // 在写入段里按目标项目重验关联和前提：指向别的项目的（手改出来的）去掉。
      // 按快照里的这一版算：锁内内容和它不一样（期间被改过）就不搬、不记账，算出来的、记下的就是实际搬走的那一版
      let written: MemoryRecord | undefined
      let isChangedInLock = false
      let dropped: LinkIds = { related: [], premises: [] }
      try {
        written = await deps.store.writeSection(async () => {
          dropped = await linksOutside(deps.store, rec, { kind: 'workspace', workspacePath })
          const op = newWriteOp({ topic: { kind: 'carry' } })
          const moved = await deps.store.update(rec, (cur) => {
            if (cur.status !== 'active') throw new RecordNotFoundError(cur.id)
            if (editFingerprint(cur) !== editFingerprint(rec)) {
              isChangedInLock = true
              throw new RecordNotFoundError(cur.id)
            }
            return { ...withoutLinks(cur, dropped), scope: 'workspace', workspacePath }
          }, { kind: 'global' }, op)
          await deps.store.finishOp(op, moved)
          return moved
        })
      } catch (error) {
        if (!(error instanceof RecordNotFoundError)) throw error
      }
      if (isChangedInLock) return fail(cmd, 'stale', '这条记忆刚被改过，界面已换成最新内容。未做任何改动')
      if (written === undefined) return notFound(memoryId)
      // 去掉的记进账本：撤销时从改前快照放回去
      const entry = await deps.decisions.addMove(written, { summary: rec.summary, workspace: workspacePath, ...(hasDropped(dropped) ? { droppedLinks: dropped } : {}) }, snapshot.id, now)
      const located = await deps.store.locate(rec.id, scopeAt(workspacePath))
      return {
        ok: true, cmd, decisionId: entry.id, memoryIds: [rec.id], snapshotId: snapshot.id, ...(located !== undefined ? { filePath: located.filePath } : {}),
        ...droppedField(hasDropped(dropped) ? [{ id: rec.id, ...dropped }] : []),
      }
    },

    async keepLocal(command: CommandOf<'keep-local'>): Promise<MemoryCommandResult> {
      const entry = await openEntryOfKind(command.decisionId, 'promote-candidate')
      if (isErr(entry)) return entry
      const workspacePath = entry.workspaces?.[0]
      // 同就地留下：只认候选所在的那一层
      return await keepLocal(entry.memoryIds[0]!, workspacePath, command.allowCrossWorkspace, async (verdict, opts) => {
        await settleAfterWrite(deps, entry.id, verdict, now, opts)
        return entry.id
      }, workspacePath === undefined ? {} : { target: { kind: 'workspace', workspacePath } })
    },

    async dismissOverflow(command: CommandOf<'dismiss-overflow'>): Promise<MemoryCommandResult> {
      const entry = await openEntryOfKind(command.decisionId, 'overflow')
      if (isErr(entry)) return entry
      await deps.decisions.settle(entry.id, 'dismiss', now)
      return { ok: true, cmd, decisionId: entry.id }
    },

    async ignoreAdvice(command: CommandOf<'ignore-advice'>): Promise<MemoryCommandResult> {
      const refs = command.memories
      const ids = refs.map(ref => ref.memoryId)
      // 内容重复是一组记忆一项，其余类型每条记忆一项
      if (command.type !== 'redundancy' && refs.length !== 1) return fail(cmd, 'invalid-args', `${command.type} 一项只对应一条记忆`)
      if (new Set(ids).size !== ids.length) return fail(cmd, 'invalid-args', `同一条记忆出现了两次：${ids.join('、')}`)
      // 只认卡片上那一份，且还是用户看到的那一版：指纹按它记
      const records = await Promise.all(refs.map(ref => locate(ref.memoryId, ref.layer)))
      if (!records.every(r => r?.status === 'active')) return notFound(ids.join('、'))
      if (refs.some((ref, i) => isStale(records[i]!, ref.base))) return fail(cmd, 'stale', '这条记忆刚被改过，界面已换成最新内容。未做任何改动')
      const entry = await deps.ignores.ignore(command.type, records.map(r => r!), now)
      return { ok: true, cmd, memoryIds: entry.memoryIds }
    },

    async unignoreAdvice(command: CommandOf<'unignore-advice'>): Promise<MemoryCommandResult> {
      await deps.ignores.unignore(command.type, command.memoryIds)
      return { ok: true, cmd, memoryIds: [...command.memoryIds].sort() }
    },

    async holdUnreadable(command: CommandOf<'hold-unreadable'>): Promise<MemoryCommandResult> {
      // 只认卡所在作用域此刻读不出的那个文件，取法同预读（坏文件加列得出、没读成的）；报错原文就是这张卡的版本
      const r = await deps.store.readRaw(command.layer, { includeArchive: true })
      // 卡可能是从另一个位置打开同一份记忆的进程写的：两边都换成落盘写法再比。从老位置打开的进程自己不用换，
      // 收到的卡却可能是新位置的写法，照新位置的换法比
      const paths = persistedPathsOf(resolve(deps.memoryRoot) === legacyMemoryRoot() ? userMemoryRoot() : deps.memoryRoot)
      const unread = (await unreadableFilesOf(r)).find(q => paths.store(q.path) === paths.store(command.filePath))
      if (unread === undefined) return fail(cmd, 'not-found', '这个文件已经读得出来或不在了。未做任何改动')
      if (paths.storeText(unread.error) !== paths.storeText(command.error)) return fail(cmd, 'stale', '这个文件的报错刚变过，界面已换成最新内容。未做任何改动')
      await deps.holds.holdUnreadable(unread.path, unread.error, now)
      return { ok: true, cmd }
    },

    async misreportSecret(command: CommandOf<'misreport-secret'>): Promise<MemoryCommandResult> {
      // 只认卡片上那一份，且还是用户看到的那一版：指纹按它此刻的四处算
      const r = await locate(command.memoryId, command.layer)
      if (r?.status !== 'active') return notFound(command.memoryId)
      if (isStale(r, command.base)) return fail(cmd, 'stale', '这条记忆刚被改过，界面已换成最新内容。未做任何改动')
      await deps.holds.misreportSecret(r, now)
      return { ok: true, cmd, memoryIds: [r.id] }
    },

    async reviewDrafts(command: CommandOf<'review-drafts'>): Promise<MemoryCommandResult> {
      if (deps.dreams === undefined) return fail(cmd, 'failed', '记忆梦境还没准备好')
      const draftDeps = {
        store: deps.store, relatedRecheck: deps.relatedRecheck, decisions: deps.decisions, snapshots: deps.snapshots, dreams: deps.dreams, checkups: deps.checkups, isRunRestored: isRunRestoredOf(deps),
        now: () => deps.now?.() ?? Date.now(), ...(deps.log !== undefined ? { log: deps.log } : {}),
      }
      const results: NonNullable<Ok['reviewDrafts']> = []
      for (const { decisionId, itemId, source, revised } of command.items) {
        const isDrill = source === 'drill'
        try {
          if (command.action === 'dismiss') {
            results.push({ decisionId, itemId, outcome: await (isDrill ? dismissDrillProposal : dismissReviewDraft)(decisionId, itemId, draftDeps) })
            continue
          }
          const r = await (isDrill ? adoptDrillProposal : adoptReviewDraft)(decisionId, itemId, draftDeps, revised)
          results.push(r.kind === 'adopted' ? { decisionId, itemId, outcome: 'adopted', memoryId: r.memoryId, receiptOp: r.receiptOp } : { decisionId, itemId, outcome: r.kind })
        } catch (error) {
          deps.log?.warn(`[plastic-memory] 稿 ${decisionId}/${itemId} 没处理成`, error)
          results.push({ decisionId, itemId, outcome: 'failed' })
        }
      }
      return { ok: true, cmd, reviewDrafts: results }
    },

    async suggest(command: CommandOf<'suggest'>): Promise<MemoryCommandResult> {
      const r = await suggestFor(command.decisionId)
      if (r.kind === 'refused') return r.error
      if (r.kind === 'current') return { ok: true, cmd, decisionId: r.entry.id }
      const { entry, shape, generated, written } = r
      const model = r.model !== undefined ? { model: r.model } : {}
      if (written === 'gone') return notFound(entry.id)
      if (written === 'claimed') return fail(cmd, 'claimed', `待处理发现 ${entry.id} 正在被另一次操作处理，这次生成的建议没有写入`)
      if (written === 'stale') return behind('stale', entry.memoryIds, `${shape === 'vertical' ? '这条记忆' : '这两条'}刚被改过，界面已换成最新内容；这次生成的建议没有写入`)
      // 别处已写下当前依据的建议：这一份丢弃，卡上显示那一份。模型判断不了哪条对也算答了：原因已记在条目上，视图带出
      if (written === 'has-current' || generated.ok || generated.cause.kind === 'undecided') return { ok: true, cmd, decisionId: entry.id, ...model }
      // 没生成成：原因已记在条目上，视图里是「生成失败」；run 只在成功时重写视图，这里自己重写
      await deps.views.request()
      const { cause } = generated
      if (cause.kind === 'model-error') return fail(cmd, 'llm-failed', cause.message ?? cause.hostCode)
      return fail(cmd, 'llm-invalid-output', cause.kind === 'secret-in-draft' ? '模型给的稿里带进了原文没有的密钥，这份建议已丢弃' : '模型的输出不是要求的 JSON 格式')
    },

    async raiseConflict(command: CommandOf<'raise-conflict'>): Promise<MemoryCommandResult> {
      // 说明先查后加工：高危密钥按完整原文查，遮盖、折行、截断之后才进摘要
      const note = (command.note ?? '').trim()
      if (detectSecrets(note).some(h => h.severity === 'critical')) return fail(cmd, 'secret-critical', '补充说明里有高危密钥，没有生成卡片')
      const refs = command.memories
      // 预读只为早失败，锁内按同一份清单重做
      const seen = await locateBatch(refs)
      if (isErr(seen)) return seen
      if (seen.some(r => hasCriticalSecret(r))) return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。没有生成卡片')
      const summary = raiseSummary(note)
      const label = ledgerLabel(refs[0].layer!)
      const prepare = async (): Promise<RaisePrepared> => {
        const records = await Promise.all(refs.map(ref => locateCopy(deps.store, ref.memoryId, ref.layer!)))
        const gone = refs.filter((_, i) => records[i]?.status !== 'active').map(ref => ref.memoryId)
        if (gone.length > 0) return { kind: 'not-found', memoryIds: gone }
        const live = records as MemoryRecord[]
        const staleIds = refs.filter((ref, i) => isStale(live[i]!, ref.base)).map(ref => ref.memoryId)
        if (staleIds.length > 0) return { kind: 'stale', memoryIds: staleIds }
        if (live.some(r => hasCriticalSecret(r))) return { kind: 'has-secret' }
        const sorted = [...live].sort((a, b) => (a.id < b.id ? -1 : 1))
        return {
          kind: 'ok', records: sorted,
          input: {
            memoryIds: sorted.map(r => r.id), workspaces: [label, label], summary, via: 'user',
            fingerprint: conflictFingerprint(sorted), memberScanFingerprints: memberScanFingerprints(sorted),
          },
        }
      }
      const log = deps.log ?? console
      const raised = await deps.decisions.raiseByUser({ memoryIds: refs.map(ref => ref.memoryId) }, {
        prepare, isHoldCurrent, hasModel: deps.host.llmOf(exec) !== null, now, log: { warn: message => log.warn(`[plastic-memory] ${logLine(message)}`) },
      })
      if (raised.kind === 'refused') return raiseRefusal(raised)
      if (raised.kind === 'existing') return { ok: true, cmd, decisionId: raised.entry.id, raise: 'existing' }
      const { id } = raised.entry
      // 条目已经建了：补建议出什么错都不撤卡，结果按终态现读
      if (kindOf(raised.entry) === 'conflict') {
        try {
          await suggestFor(id)
        } catch (error) {
          log.warn(`[plastic-memory] 手动指出的矛盾 ${id} 没能补上建议：${errorLogLine(error)}`)
        }
      }
      return { ok: true, cmd, decisionId: id, ...(await raiseTerminal(id)) }
    },

    async draftProposal(command: CommandOf<'draft-proposal'>): Promise<MemoryCommandResult> {
      const entry = await deps.decisions.get(command.decisionId)
      if (entry === undefined) return notFound(command.decisionId)
      const shape = conflictShape(entry)
      if (shape === undefined) return fail(cmd, 'invalid-args', `待处理发现 ${entry.id} 不是冲突，没法按要求生成处理方案`)
      const bases: readonly { updatedAt: number; digest: string }[] = command.bases
      if (bases.length !== entry.memoryIds.length) return fail(cmd, 'invalid-args', `卡片版本给了 ${bases.length} 条，待处理发现 ${entry.id} 涉及 ${entry.memoryIds.length} 条记忆`)
      // 同裁决的定位口径：按条目记下的副本读；生成完按同一口径重读核对
      const copies = entryCopies(entry)
      if (copies.kind !== 'copies') return fail(cmd, 'stale', UNLOCATED_TEXT)
      const readMembers = () => Promise.all(copies.members.map(m => locateCopy(deps.store, m.memoryId, m.scope)))
      const records = await readMembers()
      const gone = entry.memoryIds.filter((_, i) => records[i]?.status !== 'active')
      if (gone.length > 0) return behind('not-found', gone, `不存在或已处理：${gone.join('、')}`)
      const live = records as MemoryRecord[]
      // 用户写要求时看的是卡片上那一版：对不上就让界面先换成最新内容，再按新内容写要求
      const staleIds = entry.memoryIds.filter((_, i) => isStale(live[i]!, bases[i]!))
      if (staleIds.length > 0) return behind('stale', staleIds, '有记忆刚被改过，界面已换成最新内容。没有生成方案')
      // 高危密钥的原文不发给模型：记忆、要求、此前的要求、上一份方案（含它的稿）都查
      if (live.some(r => hasCriticalSecret(r))) return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。未做任何改动')
      const previousText = command.previous === undefined ? [] : [
        command.previous.reason, ...command.previous.ops.flatMap(op => (op.kind === 'edit' ? [op.content, op.name, op.summary, ...op.tags] : [])),
        ...(command.previous.ruleEdit !== undefined ? [command.previous.ruleEdit.replacement] : []),
      ]
      if (detectSecrets([command.request, ...(command.priorRequests ?? []), ...previousText].join('\n')).some(h => h.severity === 'critical')) {
        return fail(cmd, 'secret-critical', '要求或上一份方案里有高危密钥，没有发给模型')
      }
      // 垂直冲突同「给出建议」：要这条记忆对应的指令文件
      const vertical = shape === 'vertical' ? await verticalSideFor(deps.instructions, entry, live[0]!) : undefined
      const side = vertical?.side
      if (shape === 'vertical' && side === undefined) return fail(cmd, 'no-baseline', '这条记忆对应的指令文件读不到，或在体检后改过。重新体检后再试。没有生成方案')
      const llm = deps.host.llmOf(exec)
      if (llm === null) return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      // 只读、不认领：模型调用可能超过认领的 60 秒；依据版本按生成前读到的算，应用时认领、重读、核对它
      const basis = suggestionBasis(entry, live, side)
      const sources = await readSuggestionSources({ workspaces: entry.workspaces, records: live }, deps.getReadEvent?.() ?? null)
      const request = { text: command.request, prior: command.priorRequests ?? [], ...(command.previous !== undefined ? { previous: command.previous } : {}) }
      const ruleLine = shape === 'vertical' ? await editableRuleLine(deps.instructions, entry) : undefined
      const generated = shape === 'vertical'
        ? await generateVerticalProposal({
          summary: contradictionText(entry), baselineRef: entry.baselineRef!, record: live[0]!, baseline: vertical!.texts, isRuleText: entry.baselineTarget !== undefined, source: sources[0], request, ...(ruleLine !== undefined ? { ruleLine } : {}),
        }, llm)
        : await generateProposal({
          summary: contradictionText(entry), records: live as [MemoryRecord, MemoryRecord], sources: [sources[0], sources[1]], request,
          actions: conflictModelActions('horizontal', entry.dreamsHold?.fromKind),
        }, llm)
      if (!generated.ok) {
        const { cause } = generated
        if (cause.kind === 'model-error') return fail(cmd, 'llm-failed', cause.message ?? cause.hostCode)
        return fail(cmd, 'llm-invalid-output', '模型的输出不是要求的 JSON 格式')
      }
      // 生成期间两条被改过（只改了摘要、标签也算）：这一份按旧内容出的，丢弃
      const after = await readMembers()
      if (!isBasisCurrent(entry, basis, after.map(r => (r?.status === 'active' ? r : undefined)))) {
        return behind('stale', entry.memoryIds, `${shape === 'vertical' ? '这条记忆' : '这两条'}在生成期间被改过，界面已换成最新内容；这份方案已丢弃`)
      }
      const model = llm.model !== undefined ? { model: llm.model } : {}
      if (generated.action === 'infeasible') return { ok: true, cmd, ...model, infeasible: { reason: generated.reason } }
      const ruleEdit = 'ruleEdit' in generated && generated.ruleEdit !== undefined && ruleLine !== undefined ? { ruleEdit: { ...generated.ruleEdit, fileName: fileNameOf(ruleLine.file) } } : {}
      return { ok: true, cmd, ...model, proposal: { action: generated.action, reason: generated.reason, ops: generated.ops, basis, ...ruleEdit } }
    },
  }
}
