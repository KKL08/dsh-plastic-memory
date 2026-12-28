import { isPendingDelegated, type MemoryRecord } from '../record-schema.ts'
import { RecordNotFoundError } from '../errors.ts'
import { detectSecrets, hasCriticalSecret, hasSecret, maskDiagnostic } from '../secrets.ts'
import { editFingerprint } from '../governance/snapshots.ts'
import { kindOf, type SnapshotRecord } from '../governance/schema.ts'
import { executeConfirm } from '../tools/confirm.ts'
import { executeForget, purgeDreamPacks, type DeletedCopy } from '../tools/forget.ts'
import { ledgerLeftover, leftoverSentences, snapshotLeftovers, undecidedSnapshots, type Leftover } from '../tools/leftovers.ts'
import { unreadableAtDelete, unreadableTarget, type UnreadableTarget } from '../tools/unreadable-target.ts'
import { unreadPlacesOf, type UnprocessedPlace, type UnreadPlace } from '../storage/table.ts'
import { executeUndo, restoreDeleted, type UndoOutcome } from '../tools/undo.ts'
import { scopeKeyOf } from '../governance/changeset.ts'
import { copyHistory, copyRefOf, crossWorkspaceNote, gateRecords, locateCopy, workspaceLabel } from '../tools/workspace-gate.ts'
import { mergeKeeperIndex, type ApplyEditOp, type DraftPlanOp, type DreamDraftRef, type GuiErrorCode, type MemoryCommandResult } from './contract.ts'
import { generateDraft, type DraftRecord } from './model-draft.ts'
import { generatePlan } from './model-plan.ts'
import { generatePlanDrafts } from './model-draft-plan.ts'
import { sameScope, scopeAt, scopeKey, scopeOfLedger, scopeOfMemory, type Scope } from '../scope.ts'
import { draftOf, type ReviewDraftDeps } from '../tools/dreams-review.ts'
import { proposalOf } from '../tools/dreams-drill.ts'
import { type AfterSectionJob, type CommandContext, type CommandOf, type Err, type MemoryCommandDeps, type Ok, clearDeleted, commandTools, dropEmptyRun, droppedField, fail, isOneScope, isRunRestoredOf, isStale, runBatch, settleBatch } from './commands-shared.ts'

/** 稿此刻在条目上的样子（draftOf、proposalOf 的非 ok 结果）对应的 draft-edit 错误码。 */
const DREAM_DRAFT_CODES: Record<'failed' | 'gone' | 'stale', GuiErrorCode> = { failed: 'failed', gone: 'not-found', stale: 'stale' }
/** 同上几种的原话：界面对 not-found、stale 有自己的说法，原话给模型读到时看。 */
const DREAM_DRAFT_DETAILS: Record<'failed' | 'gone' | 'stale', string> = {
  failed: '这份稿读不出或内容不完整，没有交给模型',
  gone: '这份稿或它所在的运行记录已经不在，没有交给模型',
  stale: '这份稿已经处理过，或所在的运行整次撤销了，没有交给模型',
}

/**
 * draft-edit 改梦境的一份稿时交给模型的「原记忆」，取账本里存的那份（只读、不占条目）。
 * 新建稿：名称、摘要、标签、正文都取稿；细化稿：名称、标签取目标，正文取稿，摘要取稿（稿没带时取目标）。hasSummary：采纳时写不写摘要。
 * 补证稿、补回稿没有可改的稿，回 invalid-args；细化的目标不在用回 not-found（目标改没改等采纳时照现有判定）。
 */
async function dreamDraftOriginal(
  ref: DreamDraftRef, deps: Pick<MemoryCommandDeps, 'decisions' | 'store'> & Pick<ReviewDraftDeps, 'isRunRestored'>,
): Promise<{ kind: 'ok'; record: DraftRecord; hasSummary: boolean } | { kind: 'err'; code: GuiErrorCode; detail: string }> {
  const { decisionId, itemId } = ref
  if (ref.source !== 'drill') {
    const found = await draftOf(decisionId, itemId, deps)
    if (found.kind !== 'ok') return { kind: 'err', code: DREAM_DRAFT_CODES[found.kind], detail: DREAM_DRAFT_DETAILS[found.kind] }
    const { draft } = found
    if (draft.adopt.kind !== 'create') return { kind: 'err', code: 'invalid-args', detail: '补证稿没有可改的内容' }
    if (draft.recover) return { kind: 'err', code: 'invalid-args', detail: '补回稿不交给模型改' }
    if (draft.update) {
      const { memoryId, scopeKey, name, summary, content } = draft.update
      const target = await locateCopy(deps.store, memoryId, scopeOfLedger(scopeKey))
      if (target?.status !== 'active') return { kind: 'err', code: 'not-found', detail: `这个作用域里找不到记忆 ${memoryId}` }
      return { kind: 'ok', record: { id: memoryId, name: name ?? target.name, summary, tags: target.tags, content }, hasSummary: true }
    }
    return { kind: 'ok', record: { id: itemId, name: draft.name, summary: draft.summary, tags: draft.tags, content: draft.content }, hasSummary: true }
  }
  const found = await proposalOf(decisionId, itemId, deps)
  if (found.kind !== 'ok') return { kind: 'err', code: DREAM_DRAFT_CODES[found.kind], detail: DREAM_DRAFT_DETAILS[found.kind] }
  const { proposal: p } = found
  if (p.kind !== 'refine') return { kind: 'err', code: 'invalid-args', detail: '补回稿不交给模型改' }
  const target = (await deps.store.locate(p.basis.memoryId, scopeOfLedger(found.label)))?.record
  if (target === undefined || target.status !== 'active' || scopeKeyOf(target) !== p.basis.scopeKey) return { kind: 'err', code: 'not-found', detail: `要细化的记忆不在了：${p.basis.memoryId}` }
  return {
    kind: 'ok', hasSummary: p.summary !== undefined,
    record: { id: target.id, name: target.name, tags: target.tags, summary: p.summary ?? target.summary, content: p.content },
  }
}

/**
 * 「整理所选」各命令的输入校验（模型调用、快照之前）：目标 id 不重复，命令里写了作用域的都是同一个。不合规时给原因。
 * 没写作用域的按会话定位，定位之后再用 isOneScope 核对一次。
 */
function batchRefsProblem(refs: readonly { memoryId: string; layer?: Scope | undefined }[]): string | undefined {
  const ids = refs.map(r => r.memoryId)
  const repeated = ids.find((id, i) => ids.indexOf(id) !== i)
  if (repeated !== undefined) return `同一条记忆选了两次：${repeated}`
  const layers = refs.flatMap(r => (r.layer === undefined ? [] : [r.layer]))
  return layers.every(l => sameScope(l, layers[0]!)) ? undefined : '选中的记忆不在同一个作用域（全局和项目、或不同项目混在一起）'
}

/**
 * draft-plan 的改写项和承接对不上选中的记忆：改写项是选中记忆的无重复子集；承接的记忆在选中里、不是改写项，每条最多被一项承接。不合规时给原因。
 */
function draftOpsProblem(memoryIds: readonly string[], ops: readonly DraftPlanOp[]): string | undefined {
  const rewrites = new Set<string>()
  for (const op of ops) {
    if (!memoryIds.includes(op.memoryId)) return `改写项不在选中的记忆里：${op.memoryId}`
    if (rewrites.has(op.memoryId)) return `同一条改写项列了两次：${op.memoryId}`
    rewrites.add(op.memoryId)
  }
  const absorbed = new Set<string>()
  for (const id of ops.flatMap(op => op.absorbs ?? [])) {
    if (!memoryIds.includes(id)) return `承接的记忆不在选中的记忆里：${id}`
    if (rewrites.has(id)) return `承接的记忆也是改写项：${id}`
    if (absorbed.has(id)) return `同一条记忆被承接了两次：${id}`
    absorbed.add(id)
  }
  return undefined
}

/** apply-edits 的删除项承接不对：into 要指向本批的某个改写项或 keep 里的一条。不合规时给原因。 */
function applyOpsProblem(ops: readonly ApplyEditOp[], keep: readonly { memoryId: string }[]): string | undefined {
  const hosts = new Set([...ops.flatMap(op => (op.kind === 'edit' ? [op.memoryId] : [])), ...keep.map(ref => ref.memoryId)])
  const stray = ops.find(op => op.kind === 'forget' && op.into !== undefined && !hosts.has(op.into))
  return stray === undefined ? undefined : `删除项 ${stray.memoryId} 的承接 ${stray.kind === 'forget' ? stray.into : ''} 不是本批的改写项或核对项`
}

/** 用户在界面里定下的四个面写进去（直接改、直接合并、整理所选的改写项、冲突采纳）：updatedAt、lastConfirmedAt 记为现在；出处、类型、作用域等不动。 */
function withUserEdits(cur: MemoryRecord, fields: { content: string; name: string; summary: string; tags: string[] }, now: number, op: string): MemoryRecord {
  // 子 agent 写的待确认记录：用户亲手改过就算升档；已升档的不改写升档来源
  const delegation = isPendingDelegated(cur) ? { delegation: { ...cur.delegation!, reviewed: { by: 'user' as const, at: now } } } : {}
  const { content, name, summary, tags } = fields
  return { ...cur, content, name, summary, tags, updatedAt: now, lastConfirmedAt: now, lastChange: { kind: 'refine', at: now, op, by: 'gui' }, ...delegation }
}

/** 彻底删除有没处理到的地方时，成功结果带的标记（见契约的 isPartial）。记忆页不为它另出提示，没处理到的地方记一行警告。 */
function partialIf(leftovers: readonly Leftover[], log: { warn(message: string): void } = console): { isPartial?: true } {
  if (leftovers.length === 0) return {}
  log.warn(`[plastic-memory] 彻底删除有地方没处理到：${leftoverSentences(leftovers).join('；')}`)
  return { isPartial: true }
}

/** 改记忆本身这一类命令的处理函数：撤销、恢复、删除、确认、直接改与合并、整理所选、迁移类型。afterSection 收写入段结束后才做的后续。 */
export function memoryCommands(context: CommandContext, afterSection: AfterSectionJob[]) {
  const { deps, cmd, gov, exec, now } = context
  const { executorDeps, notFound, behind, editSecretsProblem, isErr, locate, locateToDelete, locateBatch } = commandTools(context)
  /** 彻底删除之后清记忆梦境快照包里这几条的原文（见 purgeDreamPacks，deleted 是实际删掉的各份）：登记到写入段之后做；没接梦境快照时不清。有没清成的，结果改成只做成一部分。 */
  const purgePacksAfterSection = (ids: readonly string[], deleted: readonly DeletedCopy[]) => {
    const dreamSnapshots = deps.dreamSnapshots
    if (dreamSnapshots !== undefined) afterSection.push(async () => partialIf(await purgeDreamPacks({ store: deps.store, dreamSnapshots, log: deps.log ?? console }, new Set(ids), deleted), deps.log))
  }
  // 撤销与最近删除的恢复：时钟现读，恢复收尾要判快照是不是途中刚过期被清扫，用命令开头的时刻判不出来
  const undoDeps = {
    store: deps.store, decisions: deps.decisions, snapshots: deps.snapshots, ignores: deps.ignores, now: () => deps.now?.() ?? Date.now(),
    ...(deps.dreams !== undefined ? { dreams: deps.dreams } : {}), ...(deps.log !== undefined ? { log: deps.log } : {}), instructions: deps.instructions,
  }
  const fromUndo = (r: UndoOutcome): MemoryCommandResult => (r.kind === 'error'
    ? { ...fail(cmd, r.code, r.message, r.rejected), ...(r.undoBlock !== undefined ? { undoBlock: r.undoBlock } : {}), ...(r.writeFailure !== undefined ? { writeFailure: r.writeFailure } : {}) }
    : r.kind === 'reverted-unrecorded'
      ? { ok: true, cmd, decisionId: r.decisionId, ruleEdit: { outcome: 'reverted-unrecorded', fileName: r.fileName } }
      : {
        ok: true, cmd, decisionId: r.decisionId, memoryIds: r.restored, ...(r.snapshotId !== undefined ? { snapshotId: r.snapshotId } : {}), ...(r.skipped !== undefined ? { undoSkipped: r.skipped } : {}),
        ...droppedField(r.droppedLinks ?? []),
      })

  return {
    async undo(command: CommandOf<'undo'>): Promise<MemoryCommandResult> {
      // 整理索引、记忆梦境还在跑的时候不撤它那一条：回执还在往上记（两者和体检共用一个范围认领）
      const run = (await deps.decisions.listSettled()).find(d => d.id === command.decisionId && (kindOf(d) === 'index-organize' || kindOf(d) === 'brewing-dreams-run'))
      const organizing = run?.workspaces?.[0]
      if (organizing !== undefined && await deps.checkups.isInProgress(scopeOfLedger(organizing))) return fail(cmd, 'busy', '这个范围正在整理或体检，做完再撤')
      return fromUndo(await executeUndo({ decisionId: command.decisionId, snapshotId: command.snapshotId, op: command.op, operationId: command.operationId, keepId: command.keepId, allowCrossWorkspace: command.allowCrossWorkspace }, gov, undoDeps))
    },

    async restore(command: CommandOf<'restore'>): Promise<MemoryCommandResult> {
      const r = await restoreDeleted({ memoryId: command.memoryId, scope: command.layer, allowCrossWorkspace: command.allowCrossWorkspace }, gov, undoDeps)
      if (r.kind === 'error') return fail(cmd, r.code, r.message, 'rejected' in r ? r.rejected : undefined)
      return { ok: true, cmd, memoryIds: r.restored, ...(r.snapshotId !== undefined ? { snapshotId: r.snapshotId } : {}), ...(r.decisionId !== undefined ? { decisionId: r.decisionId } : {}) }
    },

    async forget(command: CommandOf<'forget' | 'hard-delete'>): Promise<MemoryCommandResult> {
      const isHardDelete = command.cmd === 'hard-delete'
      // 要删的那一份不在了、别的层却有同 id 的副本：多半是界面还停在旧位置（提升、移到项目先落了盘），
      // 说「已经不在了」不如实。两种命令都在写入段里，这里的定位和列副本是段内复核，不另加锁。
      // 没指明哪一层时没有「界面停在哪一层」可比，照原错误回。层按存储的标准键比：末尾分隔符不同的是另一个目录
      const notFoundOrMoved = async (gone: Err, isMissingInLayer?: boolean): Promise<Err> => {
        const layer = command.layer
        if (layer === undefined) return gone
        const isElsewhere = (isMissingInLayer ?? (await locate(command.memoryId, layer)) === undefined)
          && (await deps.store.copiesOf(command.memoryId)).some(s => scopeKey(s) !== scopeKey(layer))
        return isElsewhere
          ? behind('stale', [command.memoryId], `记忆 ${command.memoryId} 的位置或副本刚变了，界面会换成最新内容。没有删除`)
          : gone
      }
      // 读不出的先说读不出。读不出的是认不出是谁的文件时不妨碍说位置变了：别的层明明找得到
      const notDeleted = async (problem: UnreadableTarget | undefined, gone: Err, isMissingInLayer?: boolean): Promise<Err> => {
        if (problem === undefined) return await notFoundOrMoved(gone, isMissingInLayer)
        const failed = fail(cmd, 'failed', problem.text)
        return problem.reason === 'unidentified' ? await notFoundOrMoved(failed, isMissingInLayer) : failed
      }
      if (isHardDelete) {
        if (deps.isLegacyImportSettled !== undefined && !(await deps.isLegacyImportSettled())) {
          return fail(cmd, 'failed', '旧数据迁移还没收尾（升级前的快照没导完，或宿主里的旧副本还没清掉），彻底删除暂不可用，下次启动会再试。未做任何改动')
        }
        const found = await locateToDelete(command.memoryId, command.layer)
        const rec = found.value
        if (!rec) return await notDeleted(unreadableTarget(command.memoryId, found, command.layer !== undefined), notFound(command.memoryId), true)
        if (rec.status === 'deleted') {
          // 最近删除里的一条：不等保留期到，现在就清掉。先清账本、再抹快照、最后物理删除归档文件（召回统计行由存储层
          // 按「哪层都没有它了」清）；中途失败时归档文件还在，重试即可，此时恢复就是普通恢复。只认它自己那一层，别层同 id 的副本不碰
          const { rejected } = gateRecords([rec], gov, command.allowCrossWorkspace)
          if (rejected.length > 0) return fail(cmd, 'cross-workspace', crossWorkspaceNote(rejected, []), rejected)
          // 别层还有这个 id 的副本、或说不准是谁的历史的，快照里那一层的副本留着
          // 判是谁的历史、清、数没处理到的，都按这一次列举
          const listing = await deps.snapshots.listChecked()
          const { snapshots } = listing
          const unsure: SnapshotRecord[] = []
          const target = scopeOfMemory(rec)
          const isPurged: (r: SnapshotRecord) => boolean = target === undefined
            ? r => r.id === rec.id
            : await copyHistory(deps.store, snapshots.flatMap(s => s.data), new Set([rec.id]), target, unsure)
          // 撤销要靠的那份快照副本马上就没了：依赖它的条目先清掉
          const dependents = await deps.decisions.dropDependingOn(new Set(snapshots.filter(s => s.data.some(isPurged)).map(s => s.id)), rec.id)
          const leftovers: Leftover[] = snapshotLeftovers(deps.store, await deps.snapshots.purge(isPurged, listing), undecidedSnapshots(listing, unsure))
          // 锁内复核：定位之后被别处恢复成在用的，不删
          let isRestored = false
          const unprocessed: UnprocessedPlace[] = []
          const unread: UnreadPlace[] = []
          if (!(await deps.store.hardDelete(rec, { at: scopeAt(rec.workspacePath), isHistoryCarried: true, unprocessed, unread }, current => (isRestored = current.status !== 'deleted')))) {
            if (isRestored) return fail(cmd, 'failed', `记忆 ${command.memoryId} 刚被恢复或改过，没有彻底删除`)
            const problem = unreadableAtDelete(rec.id, unread, found.filePath)
            return problem !== undefined ? fail(cmd, 'failed', problem.text) : notFound(command.memoryId)
          }
          // 清掉这一份副本的条目，指向它的裁决撤销随之找不到；别的作用域里同 id 那一份的条目留着
          const cleared = await clearDeleted(deps, [copyRefOf(rec)])
          if (!dependents.isComplete || !cleared.isComplete) leftovers.push(ledgerLeftover(deps.store))
          purgePacksAfterSection([rec.id], target !== undefined ? [{ id: rec.id, scope: target }] : [])
          return { ok: true, cmd, memoryIds: [rec.id], ...partialIf([...leftovers, ...unprocessed], deps.log) }
        }
        // 在用的只给密钥条目用：不含密钥的记忆 forget 会软删，与「彻底删除」的承诺不符
        if (!hasSecret(rec)) return fail(cmd, 'failed', `记忆 ${command.memoryId} 不含密钥，彻底删除只用于密钥条目，未做任何改动`)
      }
      // forget 承诺保留期内可撤销，含密钥的记忆却只能物理删除：只软删，含密钥的由执行器在决定删不删的那次读里交回，
      // 不动它，让界面先问用户再发 hard-delete
      const r = await executeForget(
        { ids: [command.memoryId], reason: isHardDelete ? '用户在记忆页彻底删除密钥条目' : '用户在记忆页删除', allowCrossWorkspace: command.allowCrossWorkspace },
        gov, executorDeps, { isSoftOnly: !isHardDelete, ...(command.layer !== undefined ? { target: command.layer } : {}) },
      )
      if (r.rejected.length > 0) return fail(cmd, 'cross-workspace', r.message, r.rejected)
      if ((r.skippedSecrets?.length ?? 0) > 0) return fail(cmd, 'has-secret', `记忆 ${command.memoryId} 含密钥，删除后不可恢复，未做任何改动`)
      if (r.unreadable.length > 0) return await notDeleted(r.unreadable[0], notFound(command.memoryId))
      if (!r.ok) return await notFoundOrMoved(fail(cmd, 'not-found', r.message))
      // 读到之后被别处改过或搬走：没删，不能报成功
      if (r.skipped.length > 0) return { ...fail(cmd, 'stale', `记忆 ${command.memoryId} 刚在别处被改过或移动，没有删除`), memoryIds: [command.memoryId] }
      purgePacksAfterSection(r.hardDeleted, r.hardDeletedCopies)
      return { ok: true, cmd, memoryIds: r.forgotten, ...(r.snapshotId !== null ? { snapshotId: r.snapshotId } : {}), ...partialIf(r.leftovers, deps.log) }
    },

    async confirmMemories(command: CommandOf<'confirm-memories'>): Promise<MemoryCommandResult> {
      const results: NonNullable<Ok['confirmMemories']> = []
      for (const { memoryId, layer } of command.items) {
        const r = await deps.store.writeSection(() => executeConfirm(
          { action: 'refresh', memoryId }, gov, executorDeps, { target: layer, isByUser: true },
        ))
        const outcome = r.kind !== 'error' ? 'confirmed' : r.code === 'cross-workspace' ? 'cross-workspace' : 'not-found'
        results.push({ memoryId, outcome })
      }
      return { ok: true, cmd, confirmMemories: results }
    },

    async confirm(command: CommandOf<'confirm'>): Promise<MemoryCommandResult> {
      const r = await executeConfirm(
        { action: 'refresh', memoryId: command.memoryId, allowCrossWorkspace: command.allowCrossWorkspace },
        gov, executorDeps, { isByUser: true, ...(command.layer !== undefined ? { target: command.layer } : {}) },
      )
      if (r.kind === 'error') return r.code === 'cross-workspace' ? fail(cmd, 'cross-workspace', r.message, r.rejected) : fail(cmd, 'not-found', r.message)
      return { ok: true, cmd, memoryIds: [command.memoryId] }
    },

    async editMemory(command: CommandOf<'edit-memory' | 'merge-memories'>): Promise<MemoryCommandResult> {
      const refs = command.cmd === 'edit-memory' ? [command] : command.memories
      if (refs.length === 2 && refs[0]!.memoryId === refs[1]!.memoryId) return fail(cmd, 'invalid-args', `要合并的两条是同一条记忆：${refs[0]!.memoryId}`)
      // 都按页面上那一份定位，且此刻仍在用：已删、不存在的什么都不动
      const records = await Promise.all(refs.map(ref => locate(ref.memoryId, ref.layer)))
      if (!records.every(r => r?.status === 'active')) return notFound(refs.map(ref => ref.memoryId).join('、'))
      const targets = refs.map((ref, i) => ({ record: records[i]!, base: ref.base }))
      const { rejected } = gateRecords(targets.map(t => t.record), gov, command.allowCrossWorkspace)
      if (rejected.length > 0) return fail(cmd, 'cross-workspace', crossWorkspaceNote(rejected, []), rejected)
      // 界面只遮高危密钥：确认存下的疑似密钥是原文，照常改
      if (targets.some(t => hasCriticalSecret(t.record))) return fail(cmd, 'has-secret', '含密钥的记忆不能在这里改：界面上是遮盖后的正文，保存会把占位文字写回去。未做任何改动')
      const stale = () => fail(cmd, 'stale', '这条记忆刚被改过，界面已换成最新内容。未做任何改动')
      if (targets.some(t => isStale(t.record, t.base))) return stale()
      const secretProblem = editSecretsProblem([command], command.allowSecret)
      if (secretProblem !== undefined) return secretProblem

      const keepAt = targets.length === 2 ? mergeKeeperIndex([targets[0]!.record, targets[1]!.record]) : 0
      const kept = targets[keepAt]!
      const removed = targets.length === 2 ? targets[1 - keepAt]! : undefined
      // 另一条要软删：含密钥（疑似也算，同软删的口径）的软删不了，先拦下，免得保留的那条改了、另一条却删不掉
      if (removed !== undefined && hasSecret(removed.record)) {
        return fail(cmd, 'has-secret', `合并要删掉的那条（${removed.record.id}）含密钥，删除后不可恢复，不能在这里合并：先彻底删除它，或手改文件去掉密钥。未做任何改动`)
      }
      // 快照先行，项目记忆也拍（memory_save 只给全局拍），否则撤销无从兑现；合并的两条同拍一份
      const snapshot = await deps.snapshots.capture({
        operation: 'pre-update',
        description: removed === undefined ? `直接改记忆 ${kept.record.id} 前` : `直接合并 ${kept.record.id} 与 ${removed.record.id} 前`,
        records: targets.map(t => t.record),
      }, now)
      // 出处、类型、作用域、有效期、置信度、取代关系不动：这是用户亲手改的内容，不是借来的会话说的
      const own = scopeAt(kept.record.workspacePath)
      const op = deps.store.newOp({ initiator: 'gui' })
      let mine: MemoryRecord | undefined
      let committed: MemoryRecord | undefined
      try {
        committed = await deps.store.update(kept.record, (cur) => {
          // 写盘前被改过时文件表会重读重来：每次都从头判，上一轮算的不算数
          mine = undefined
          // 锁内按磁盘上的现状再核对一次：读过之后被改过就原样不写
          if (cur.status !== 'active' || isStale(cur, kept.base)) return cur
          return (mine = withUserEdits(cur, command, now, op.id))
        }, own, op)
      } catch (error) {
        if (!(error instanceof RecordNotFoundError)) throw error
      }
      if (mine === undefined) return stale()
      await deps.store.finishOp(op, committed)
      // 另一条走删除的老路：软删进最近删除，账本里指向它的条目一并清掉（同 forget）；快照上面已经拍过。
      // 锁内再按卡片版本核对一次：核对之后被改过的不删，保留的那条退回改前（之间没被别处再改的话），整体回 stale；
      // 核对之后另一个会话才写进密钥的不删，这次只算改了保留的那条。卡片指纹含标签在内的全部内容字段，写进密钥必然先判成被改过，
      // 这一支在卡片路径上走不到，只留作密钥的防线
      const outcome = removed === undefined ? 'deleted'
        : await deps.store.softDeleteUnlessSecret(removed.record, {
            at: scopeAt(removed.record.workspacePath), now, isChanged: cur => cur.status !== 'active' || isStale(cur, removed.base),
            // 历史版本以后归到保留的那条名下
            mergedInto: { id: kept.record.id, scopeKey: scopeKeyOf(kept.record), as: 'merge' },
          })
      if (outcome === 'changed') {
        const isMine = (cur: MemoryRecord) => cur.status === 'active' && cur.updatedAt === now && editFingerprint(cur) === editFingerprint(mine!)
        await deps.store.update(kept.record, cur => (isMine(cur) ? kept.record : cur), own).catch((error: unknown) => {
          if (!(error instanceof RecordNotFoundError)) throw error
        })
        return stale()
      }
      const isRemoved = outcome !== 'has-secret'
      if (removed !== undefined && isRemoved) await clearDeleted(deps, [copyRefOf(removed.record)], undefined, true)
      const memoryIds = removed !== undefined && isRemoved ? [kept.record.id, removed.record.id] : [kept.record.id]
      const entry = await deps.decisions.addEdit(committed!, {
        memoryIds, summary: command.name, workspaces: memoryIds.map(id => workspaceLabel(targets.find(t => t.record.id === id)!.record)),
      }, memoryIds.length === 2 ? 'merged' : 'edited', snapshot.id, now)
      if (!isRemoved) return fail(cmd, 'has-secret', `保留的那条已改好；另一条（${removed!.record.id}）刚被写进密钥，没有删除`)
      const located = await deps.store.locate(kept.record.id, own)
      return { ok: true, cmd, decisionId: entry.id, memoryIds, snapshotId: snapshot.id, ...(located !== undefined ? { filePath: located.filePath } : {}) }
    },

    async applyEdits(command: CommandOf<'apply-edits'>): Promise<MemoryCommandResult> {
      const { ops } = command
      const keep = command.keep ?? []
      const refs = [...ops, ...keep]
      const problem = batchRefsProblem(refs) ?? applyOpsProblem(ops, keep)
      if (problem !== undefined) return fail(cmd, 'invalid-args', problem)
      // 都按页面上那一份定位，且此刻仍在用：已删、不存在的什么都不动；ops 和 keep 都核对版本：删除依据涉及的「不动」项被改过，删除的理由可能已不成立
      const records = await locateBatch(refs)
      if (isErr(records)) return records
      const targets = ops.map((op, i) => ({ op, record: records[i]! }))
      // keep 只核对版本、不写，不过门
      const { rejected } = gateRecords(targets.map(t => t.record), gov, command.allowCrossWorkspace)
      if (rejected.length > 0) return fail(cmd, 'cross-workspace', crossWorkspaceNote(rejected, []), rejected)
      // 改写的目标含高危密钥：界面上是遮盖后的正文（同直接改）；删除的目标含密钥（疑似也算）软删不了（同合并要删的那条）
      const secretHeld = targets.find(t => (t.op.kind === 'edit' ? hasCriticalSecret(t.record) : hasSecret(t.record)))
      if (secretHeld !== undefined) return fail(cmd, 'has-secret', `记忆 ${secretHeld.record.id} 含密钥，不能在这里整理：先彻底删除它，或手改文件去掉密钥。未做任何改动`)
      const secretProblem = editSecretsProblem(ops.flatMap(op => (op.kind === 'edit' ? [op] : [])), command.allowSecret)
      if (secretProblem !== undefined) return secretProblem

      // 逐项各占一次写入段、各拍各的改前快照；「不动」项和这一批的每一条都当依据，写入段里按刚读到的再核对一次
      // 删除项的承接（into）就是它并进的那条：历史版本以后归到那条名下
      const absorbed = (op: (typeof ops)[number]) => {
        const host = op.kind === 'forget' && op.into !== undefined ? records.find(r => r.id === op.into) : undefined
        return op.kind === 'forget' ? { kind: 'forget' as const, ...(host !== undefined ? { into: host } : {}) } : op
      }
      const ran = await runBatch(targets.map(({ op, record }) => ({ record, op: absorbed(op) })), records.slice(ops.length), { summary: `整理所选 ${ops.length} 条` }, deps, now)
      try {
      if (ran.kind === 'done') {
        const entry = await settleBatch(ran.runId, ran.writes, deps)
        return {
          ok: true, cmd, ...(entry !== undefined ? { decisionId: entry.id } : {}), memoryIds: ran.writes.map(w => w.memoryId),
          ...(entry?.settled?.snapshotId !== undefined ? { snapshotId: entry.settled.snapshotId } : {}),
        }
      }
      // 中途没做成：已写的按回执撤回了
      const { failure, kept, unrecorded } = ran
      if (kept.length === 0 && unrecorded.length === 0) {
        await dropEmptyRun(ran.runId, deps)
        if (failure.kind === 'thrown') throw failure.error
        // 锁内写进密钥必然先判成被改过，这一支只留作密钥的防线
        if (failure.kind === 'has-secret') return fail(cmd, 'has-secret', `记忆 ${failure.memoryId} 刚被写进密钥，没有删除；已写的都已退回`)
        return behind(failure.kind, [failure.memoryId], '有记忆刚被改过，界面已换成最新内容；已写的都已退回')
      }
      // 没退干净：仍是本批写下的照常结账、可撤销；被别处接着改过的停在别处的版本，列出来、不可撤销
      const entry = await settleBatch(ran.runId, kept, deps)
      return {
        ok: true, cmd, ...(entry !== undefined ? { decisionId: entry.id } : {}), memoryIds: kept.map(w => w.memoryId),
        ...(entry?.settled?.snapshotId !== undefined ? { snapshotId: entry.settled.snapshotId } : {}),
        isPartial: true, unrecordedIds: unrecorded,
      }
      } finally {
        await ran.release()
      }
    },

    async draftEdit(command: CommandOf<'draft-edit'>): Promise<MemoryCommandResult> {
      const { previous, planNote } = command
      let originals: DraftRecord[]
      let absorbed: DraftRecord[] = []
      let dream: { hasSummary: boolean } | undefined
      if (command.dreamDraft !== undefined) {
        const found = await dreamDraftOriginal(command.dreamDraft, { ...deps, isRunRestored: isRunRestoredOf(deps) })
        if (found.kind === 'err') return fail(cmd, found.code, found.detail)
        originals = [found.record]
        dream = { hasSummary: found.hasSummary }
      } else {
        const refs = command.memories!
        const absorbs = command.absorbs ?? []
        if (refs.length === 2 && refs[0].memoryId === refs[1]!.memoryId) return fail(cmd, 'invalid-args', `要合并的两条是同一条记忆：${refs[0].memoryId}`)
        // 并入的记忆不与要改的重复、和要改的在同一个作用域（同整理所选），定位之后再核对一次
        const absorbProblem = absorbs.length > 0 ? batchRefsProblem([...refs, ...absorbs]) : undefined
        if (absorbProblem !== undefined) return fail(cmd, 'invalid-args', absorbProblem)
        const targets = [...refs, ...absorbs]
        const records = await Promise.all(targets.map(ref => locate(ref.memoryId, ref.layer)))
        const gone = targets.filter((_, i) => records[i]?.status !== 'active').map(ref => ref.memoryId)
        if (gone.length > 0) return behind('not-found', gone, `不存在或已处理：${gone.join('、')}`)
        if (absorbs.length > 0 && !isOneScope(records.map(r => r!))) return fail(cmd, 'invalid-args', '并入的记忆和要改的不在同一个作用域（全局和项目、或不同项目混在一起）')
        const located = records.map(rec => rec!)
        originals = located.slice(0, refs.length)
        absorbed = located.slice(refs.length)
      }
      // 高危密钥的原文不发给模型（并入的记忆、梦境的稿也是）；确认存下的疑似密钥同注入，照原文发
      if ([...originals, ...absorbed].some(r => hasCriticalSecret(r))) return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。未做任何改动')
      // 要求、此前的要求、计划和上一稿同样进提示词；上一稿是模型回的原样，不遮，命中高危就整次不发
      const asked = [
        command.request ?? '', ...(command.priorRequests ?? []),
        ...(planNote !== undefined ? [planNote.reason, planNote.question?.text ?? '', planNote.question?.placeholder ?? '', planNote.answer ?? ''] : []),
        ...(previous !== undefined ? [previous.content, previous.name ?? '', previous.summary, ...(previous.tags ?? [])] : []),
      ]
      if (detectSecrets(asked.join('\n')).some(h => h.severity === 'critical')) return fail(cmd, 'secret-critical', '要求、此前的要求、计划或上一稿里有高危密钥，不发给模型。未做任何改动')
      const llm = deps.host.llmOf(exec)
      if (llm === null) return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      const { adviceType, request, priorRequests } = command
      const r = await generateDraft({ adviceType, records: originals, absorbed, request, priorRequests, planNote, previous }, llm)
      if (!r.ok) return fail(cmd, r.code, r.detail)
      // 梦境的稿只回采纳时会写的字段：名称、标签采纳时不写；细化稿不带摘要时也不写摘要，回空串
      const draft = dream === undefined ? r.draft : { content: r.draft.content, summary: dream.hasSummary ? r.draft.summary : '' }
      return { ok: true, cmd, draft, ...(llm.model !== undefined ? { model: llm.model } : {}) }
    },

    async planEdits(command: CommandOf<'plan-edits'>): Promise<MemoryCommandResult> {
      const refs = command.memories
      const problem = batchRefsProblem(refs)
      if (problem !== undefined) return fail(cmd, 'invalid-args', problem)
      const records = await locateBatch(refs)
      if (isErr(records)) return records
      // 同 draft-edit：高危密钥的原文不发给模型，确认存下的疑似密钥照原文发；要求进提示词，命中高危就整次不发
      if (records.some(r => hasCriticalSecret(r))) return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。未做任何改动')
      if (detectSecrets(command.request).some(h => h.severity === 'critical')) return fail(cmd, 'secret-critical', '要求里有高危密钥，不发给模型。未做任何改动')
      const llm = deps.host.llmOf(exec)
      if (llm === null) return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      const r = await generatePlan({ records, request: command.request }, llm)
      if (!r.ok) return fail(cmd, r.code, r.detail)
      return { ok: true, cmd, plan: r.plan, ...(llm.model !== undefined ? { model: llm.model } : {}) }
    },

    async draftPlan(command: CommandOf<'draft-plan'>): Promise<MemoryCommandResult> {
      const refs = command.memories
      const problem = batchRefsProblem(refs) ?? draftOpsProblem(refs.map(ref => ref.memoryId), command.ops)
      if (problem !== undefined) return fail(cmd, 'invalid-args', problem)
      const records = await locateBatch(refs)
      if (isErr(records)) return records
      // 同 plan-edits：选中的全部记忆都进提示词（只作参考的也是）；要求和计划的文字同样进，命中高危就整次不发
      if (records.some(r => hasCriticalSecret(r))) return fail(cmd, 'has-secret', '含密钥的记忆不发给模型。未做任何改动')
      const asked = [command.request, ...command.ops.flatMap(op => [op.reason, op.question?.text ?? '', op.question?.placeholder ?? '', op.answer ?? ''])]
      if (detectSecrets(asked.join('\n')).some(h => h.severity === 'critical')) return fail(cmd, 'secret-critical', '要求或计划里有高危密钥，不发给模型。未做任何改动')
      const llm = deps.host.llmOf(exec)
      if (llm === null) return fail(cmd, 'llm-unavailable', '借用的会话拿不到模型')
      const r = await generatePlanDrafts({ records, request: command.request, ops: command.ops }, llm)
      if (!r.ok) return fail(cmd, r.code, r.detail)
      return { ok: true, cmd, drafts: r.drafts, ...(llm.model !== undefined ? { model: llm.model } : {}) }
    },

    async migrateType(command: CommandOf<'migrate-type'>): Promise<MemoryCommandResult> {
      const listing = await deps.store.listWorkspaceDirs()
      const scopes: Scope[] = [{ kind: 'global' }, ...[...new Set(listing.entries.map(e => e.workspacePath))].sort().map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
      let migrated = 0
      let skippedSecrets = 0
      const failures: string[] = []
      // 没读到的地方可能还有这一类的，和没改成的一起报；文件名里可能有密钥，只说目录
      const unread = [...unreadPlacesOf({ ...listing, quarantined: [] }), ...(listing.unverifiedDirs ?? []).map(path => ({ path, dir: path }))]
      for (const scope of scopes) {
        const workspacePath = scope.kind === 'workspace' ? scope.workspacePath : undefined
        // 移到最近删除只管在用的，最近删除里的读不出不挡
        const read = await deps.store.readRaw(scope, { includeArchive: command.action === 'retype' })
        unread.push(...unreadPlacesOf(read))
        const matched = read.records.map(l => l.record).filter(r => r.type === command.from)
        if (command.action === 'retype') {
          for (const r of matched) {
            // 锁内复核：读到之后被别处改了类型的不动；只改类型，更新、确认时间照旧（不改衰退计时）
            let isChanged = false
            const missed: UnreadPlace[] = []
            try {
              await deps.store.update(r, current => {
                if (current.type !== command.from) return current
                isChanged = true
                return { ...current, type: command.to! }
              }, scopeAt(workspacePath), undefined, missed)
            } catch (error) {
              failures.push(missed.length > 0 ? `${r.id} 读不出` : `${r.id}：${error instanceof Error ? error.message : String(error)}`)
              continue
            }
            if (isChanged) migrated++
          }
          continue
        }
        const ids = matched.filter(r => r.status === 'active').map(r => r.id)
        if (ids.length === 0) continue
        // 锁内复核：收集之后被别处改成别的类型的不删（同 retype）
        const r = await executeForget(
          { ids, reason: `用户在设置页删除或改名类型 ${command.from}`, allowCrossWorkspace: true },
          gov, executorDeps, { isSoftOnly: true, target: scope, isChanged: current => current.type !== command.from },
        )
        migrated += r.forgotten.length
        skippedSecrets += r.skippedSecrets?.length ?? 0
        if (!r.ok && r.forgotten.length === 0 && (r.skippedSecrets?.length ?? 0) === 0) failures.push(r.message)
        else {
          // 列出来之后、直到真正删的那一刻才读不出的，和没了的；锁内看到已改成别的类型的照规则跳过，不算
          failures.push(...r.unreadable.map(u => u.text.replace(/。$/, '')))
          if (r.unlocated.length > 0) failures.push(`没有找到 ${r.unlocated.join('、')}`)
        }
      }
      const places = [...new Map(unread.map(p => [p.path, p])).values()]
      for (const dir of new Set(places.map(p => p.dir))) {
        const own = places.filter(p => p.dir === dir)
        failures.push(own.some(p => p.path === dir) ? `${maskDiagnostic(dir)} 读不出` : `${maskDiagnostic(dir)} 里有 ${own.length} 个文件读不出`)
      }
      if (failures.length > 0) {
        // 已经改了的照样重写视图（成功时由 run 统一重写）
        if (migrated > 0) await deps.views.request()
        return fail(cmd, 'failed', `${failures.length} 处没处理成功，可以重试：${failures.join('；')}`)
      }
      return { ok: true, cmd, migrated, ...(command.action === 'forget' ? { skippedSecrets } : {}) }
    },
  }
}
