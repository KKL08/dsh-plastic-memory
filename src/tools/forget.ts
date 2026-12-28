import type { MemoryStore, MemoryLogger } from '../store.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import { retentionDays } from '../retention.ts'
import { isScopeTarget } from '../storage/table.ts'
import type { CopyRef, PendingDecisionsStore } from '../governance/decisions.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { MemorySnapshot } from '../governance/schema.ts'
import type { UnprocessedPlace, UnreadPlace } from '../storage/table.ts'
import { editFingerprint, redactRecord } from '../governance/snapshots.ts'
import { hasSecret, maskSecrets } from '../secrets.ts'
import {
  copyHistory, copyRefOf, crossWorkspaceNote, gateRecords, isCopyOf, legacyIdsOf, locateCopyChecked,
  type CrossWorkspaceRejection, type GovernanceContext, type OtherWorkspaceMark,
} from './workspace-gate.ts'
import { ledgerLabel, scopeKey, scopeOfMemory, sessionScopeOf, writeTargetOf, type Scope } from '../scope.ts'
import type { DreamSnapshots } from '../governance/dream-snapshots.ts'
import { unreadableAtDelete, unreadableTarget, type UnreadableTarget } from './unreadable-target.ts'
import { ledgerLeftover, leftoverSentences, packDirLeftover, packLeftovers, snapshotLeftovers, undecidedSnapshots, warnLedgerUnread, type Leftover } from './leftovers.ts'

/** memory_forget 工具的依赖，纯逻辑层与框架绑定层共用。 */
export interface ForgetToolDeps {
  store: MemoryStore
  snapshots: SnapshotStore
  decisions: PendingDecisionsStore
  now?: () => number
  /** 日志注入口，缺省回退 console（见 store.ts MemoryLogger）。 */
  log?: MemoryLogger
}

export interface ForgetArgs {
  ids: string[]
  reason: string
  /** 用户明确要求处理其他项目时才为 true：放行其他项目的记录（见 workspace-gate.ts）。 */
  allowCrossWorkspace?: boolean
}

/** 只给 GUI 用的选项，不在工具参数里，模型传不进来。 */
export interface ForgetOptions {
  /** 只软删：含密钥的记录不删，列进 skippedSecrets，由调用方先问用户再走彻底删除。 */
  isSoftOnly?: boolean
  /** 同 id 多副本时只认这一份（GUI 按页面上那一份操作）；缺省按会话 workspace 定位。跨 workspace 门照旧按会话判定。 */
  target?: Scope
  /** 删除时锁内看到的当前内容过了它就不删（不计入 forgotten）：调用方按某个条件收集的 id，收集之后被改得不再符合的留着。
   *  不给也照样核对一项：软删时内容或位置已和预读（快照里那份）不同的不删，否则撤销会按快照丢掉这次改动。 */
  isChanged?: (current: MemoryRecord) => boolean
  /** 末尾按记忆 id 清账本时留下这一条（裁决冲突删败方：本次的条目要结清、留着撤销）。 */
  keepDecisionId?: string
  /** 快照的操作名，缺省 pre-forget。 */
  operation?: MemorySnapshot['operation']
  /** 哪些记录算含密钥、要物理删除，缺省两级都算；裁决冲突只认高危，只含疑似的败方照常软删、可以撤销。 */
  isSecret?: (record: MemoryRecord) => boolean
  /** 都删完之后清记忆梦境的快照包（见 purgeDreamPacks），返回没清成的，写进 message。在写入段里调用本函数的不给，自己出了段再清。 */
  purgePacks?: (ids: ReadonlySet<string>, deleted: readonly DeletedCopy[]) => Promise<Leftover[]>
}

export interface ForgetResult {
  ok: boolean
  message: string
  /** 全部遗忘的 id（软删 + 硬删）。 */
  forgotten: string[]
  /** 其中含密钥、已物理删除的 id：不进 .archive/，快照里的副本已脱敏；没处理到的在 leftovers，为空才不可恢复。 */
  hardDeleted: string[]
  /** 物理删掉的每一份和它所在的范围：删的那一份，加上存储报告连带删掉的同 id 副本（清记忆梦境快照包用，见 purgeDreamPacks）。 */
  hardDeletedCopies: DeletedCopy[]
  /** 物理删除时没处理到、可能还有原文的地方；都处理到了为空。 */
  leftovers: Leftover[]
  missing: string[]
  /** missing 里定位不到（不是已删除）的 id：多半是抄错了，memory_forget 工具据此给模型附上最接近的 id。message 里不写。 */
  unlocated: string[]
  /** 属于其他项目、因未带 allowCrossWorkspace 被拒的记录。 */
  rejected: CrossWorkspaceRejection[]
  /** 带参数放行、属于其他项目的记录（已遗忘）。 */
  otherWorkspaces: OtherWorkspaceMark[]
  snapshotId: string | null
  /** 顺带移出账本的待处理条目数（已结清的、keepDecisionId 那条不算）。 */
  clearedDecisions: number
  /** 只在 isSoftOnly 时出现：含密钥、没有动的 id。 */
  skippedSecrets?: string[]
  /** 读到之后被别处改过或搬走、这次没删的。 */
  skipped: string[]
  /** 读不出、说不准还在不在，这次没删的：不算进 missing、unlocated、skipped。说法已在 message 里。 */
  unreadable: UnreadableTarget[]
}

/**
 * memory_forget（批量）：快照先行 → 逐条软删 → 清理待决账本悬空引用。
 * 含密钥的目标（缺省任一级，口径见 isSecret）走硬删：本次快照里直接存脱敏版，
 * 既有快照先脱敏再物理删除文件——中途失败时文件还在，重跑 forget 即可，不会留下「文件已删、快照仍有明文」；删完再扫一遍快照。
 * 不依赖任何 dsh 框架包，测试直接调它。
 */
export async function executeForget(
  args: ForgetArgs,
  context: GovernanceContext,
  deps: ForgetToolDeps,
  options: ForgetOptions = {},
): Promise<ForgetResult> {
  // 原因是 agent 写的原文，可能引用了密钥：进日志、快照说明之前两级都遮
  const reason = maskSecrets(args.reason, { severity: 'suspected' })
  const { ids } = args
  const now = deps.now?.() ?? Date.now()

  // 调用者从多个扫描结果汇总 id 列表时可能重复某个 id
  // 去重保证快照、计数、删除日志中都不会出现重复
  const uniqueIds = [...new Set(ids)]

  // 预读范围：按 id 逐条两级定位（含非 active，当前 workspace 优先），已删的计入 missing，读不出的单列、不说成没有；
  // 定位到的再过跨 workspace 门，其他项目的记录不带参数时单独列出、不进快照
  const located: MemoryRecord[] = []
  const missing: string[] = []
  const unlocated: string[] = []
  const unreadable: UnreadableTarget[] = []
  const pathOf = new Map<string, string | undefined>()
  for (const id of uniqueIds) {
    const found = await locateCopyChecked(deps.store, id, options.target ?? { workspacePath: context.workspacePath })
    const record = found.value
    if (record && record.status !== 'deleted') {
      located.push(record)
      pathOf.set(id, found.filePath)
      continue
    }
    const problem = unreadableTarget(id, found, options.target !== undefined)
    if (problem !== undefined) { unreadable.push(problem); continue }
    missing.push(id)
    if (record === undefined) unlocated.push(id)
  }
  const { allowed, rejected, otherWorkspaces } = gateRecords(located, context, args.allowCrossWorkspace)
  const wsNote = crossWorkspaceNote(rejected, otherWorkspaces)
  const isSecret = options.isSecret ?? hasSecret
  // 只软删：这次读到含密钥的不进快照、不删，交回调用方；删除时锁内再看一次（见下）
  const skippedSecrets = options.isSoftOnly === true ? allowed.filter(isSecret).map(r => r.id) : []
  const found = options.isSoftOnly === true ? allowed.filter(r => !isSecret(r)) : allowed
  const softOnlyFields = () => (options.isSoftOnly === true ? { skippedSecrets } : {})
  const secretNote = () => (skippedSecrets.length > 0 ? `${skippedSecrets.length} 条含密钥（${skippedSecrets.join('、')}），只能彻底删除，未做改动。` : '')
  const unreadableNote = () => unreadable.map(u => u.text).join('')

  if (found.length === 0) {
    const missingText = missing.length > 0 ? `没有找到可遗忘的记忆（${missing.join('、')}），可能 id 有误或已删除。` : unreadable.length > 0 ? '' : '没有遗忘任何记忆。'
    return {
      ok: false, forgotten: [], hardDeleted: [], hardDeletedCopies: [], leftovers: [], skipped: [], unreadable, missing, unlocated, rejected, otherWorkspaces, snapshotId: null, clearedDecisions: 0, ...softOnlyFields(),
      message: `${missingText}${unreadableNote()}${secretNote()}${wsNote}`,
    }
  }

  // 快照先行：删除前把受影响记录的完整状态存进 snapshots 表
  const secretIds = new Set(found.filter(isSecret).map(r => r.id))
  const snapshot = await deps.snapshots.capture({
    operation: options.operation ?? 'pre-forget',
    description: `遗忘 ${found.length} 条记忆前（原因：${reason}）`,
    records: found.map(r => (secretIds.has(r.id) ? redactRecord(r) : r)),
  }, now)
  // 指明了副本：删的时候也只认那个作用域，与定位同口径；没指明的按定位到的那条算
  const targetOf = (record: MemoryRecord) => options.target ?? writeTargetOf(record, sessionScopeOf(context))
  // 只删一份的（指明了副本，或会话不用全局记忆）：快照里只脱敏确定是它的历史（含搬层之前的）。别层还在的同 id 副本的历史不动；
  // 那个作用域没读全时，说不准是谁的历史，也不动。返回没处理到的快照
  const redactHistory = async (records: readonly MemoryRecord[]): Promise<Leftover[]> => {
    const groups = new Map<string, { scope: Scope | undefined; ids: Set<string> }>()
    for (const record of records) {
      const target = targetOf(record)
      const scope = isScopeTarget(target) ? target : undefined
      const key = scope === undefined ? '' : scopeKey(scope)
      const group = groups.get(key) ?? { scope, ids: new Set() }
      groups.set(key, { scope, ids: group.ids.add(record.id) })
    }
    // 判是谁的历史、逐份脱敏、数没处理到的，都按这一次列举：各列各的，中间才读不出的会漏数
    const listing = await deps.snapshots.listChecked()
    const left: Leftover[] = []
    for (const { scope, ids } of groups.values()) {
      const unsure: MemoryRecord[] = []
      const isCopy = scope === undefined ? () => true : await copyHistory(deps.store, listing.snapshots.flatMap(s => s.data), ids, scope, unsure)
      left.push(...snapshotLeftovers(deps.store, await deps.snapshots.redact(ids, isCopy, listing), undecidedSnapshots(listing, unsure)))
    }
    return left
  }
  if (secretIds.size > 0) await redactHistory(found.filter(r => secretIds.has(r.id)))

  const forgotten: string[] = []
  // 存储删这一份时连带物理删掉的同 id 副本（不指明副本时按会话删除会清掉全局那份，见 LocateTarget）：取自每次删除的实际结果
  const alsoRemoved: CopyRef[] = []
  const removedOf = (record: MemoryRecord, scopes: readonly Scope[]) => scopes.map(scope => ({ scopeKey: ledgerLabel(scope), memoryId: record.id }))
  const hardDeleted: string[] = []
  const hardDeletedCopies: DeletedCopy[] = []
  const skipped: string[] = []
  const unprocessed: UnprocessedPlace[] = []
  /** 读到过、动手删时却没找到（或条件不符没删）：那次定位读不出的说读不出，其余算被别处动过。 */
  const notDeleted = (id: string, unread: readonly UnreadPlace[]) => {
    const problem = unreadableAtDelete(id, unread, pathOf.get(id))
    if (problem !== undefined) unreadable.push(problem)
    else skipped.push(id)
  }
  const purge = async (record: MemoryRecord) => {
    const removedCopies: Scope[] = []
    const unread: UnreadPlace[] = []
    if (await deps.store.hardDelete(record, { at: targetOf(record), removedCopies, unprocessed, unread }, options.isChanged)) {
      forgotten.push(record.id)
      hardDeleted.push(record.id)
      alsoRemoved.push(...removedOf(record, removedCopies))
      const own = scopeOfMemory(record)
      const scopes = own !== undefined ? [own, ...removedCopies] : removedCopies
      hardDeletedCopies.push(...scopes.map(scope => ({ id: record.id, scope })))
    } else notDeleted(record.id, unread)
  }
  // 读过之后另一个会话才写进密钥的：锁内按当前内容判出来，不软删
  const lateSecrets: MemoryRecord[] = []
  for (const record of found) {
    if (secretIds.has(record.id)) {
      await purge(record)
      continue
    }
    // 预读之后被别处改过或搬走的不删：快照里是预读那份，删掉新版本再按快照撤销就丢了那次改动。
    // 改得含了密钥的照旧交给下面的密钥判断（改走硬删、所有快照脱敏，用不着撤销）
    const isChanged = (cur: MemoryRecord) => options.isChanged?.(cur) === true || (!isSecret(cur) && isChangedSinceRead(cur, record))
    const removedCopies: Scope[] = []
    const unread: UnreadPlace[] = []
    const outcome = await deps.store.softDeleteUnlessSecret(record, { at: targetOf(record), isChanged, isSecret, removedCopies, unread })
    if (outcome === 'deleted') {
      forgotten.push(record.id)
      alsoRemoved.push(...removedOf(record, removedCopies))
    }
    else if (outcome === 'has-secret') {
      if (options.isSoftOnly === true) skippedSecrets.push(record.id)   // 只软删：照样交回调用方
      else lateSecrets.push(record)
    } else notDeleted(record.id, unread)
  }
  if (lateSecrets.length > 0) {
    // 改走硬删，同样先脱敏所有快照（含本次这份）再物理删除
    await redactHistory(lateSecrets)
    for (const record of lateSecrets) await purge(record)
  }
  // 删完再扫一遍：别的会话读完记录、在上面脱敏之后才落盘的快照，它落盘后复核时文件还在，两边都没脱敏到（见 SnapshotStore.capture）。
  // 前两遍一时读不出的这一遍可能读得出了，没处理到的以这一遍为准
  const leftovers: Leftover[] = hardDeleted.length > 0 ? await redactHistory(found.filter(r => hardDeleted.includes(r.id))) : []
  leftovers.push(...unprocessed)
  // 清账按实际删掉的副本：删掉的那一份，加上存储报告连带删掉的；别的作用域里同 id 那一份的条目留着。
  // 软删的（进了最近删除）留下已结清的撤销记录；硬删的和连带物理删掉的整条清
  const clear = (deleted: CopyRef[], isSoftDelete: boolean) => deps.decisions.removeByCopies(deleted, {
    legacyIdsAmong: ids => legacyIdsOf(deps.store, deleted.filter(d => ids.includes(d.memoryId))),
    ...(options.keepDecisionId !== undefined ? { keep: options.keepDecisionId } : {}), isSoftDelete,
  })
  const removed = found.filter(r => forgotten.includes(r.id))
  const hardCleared = await clear([...removed.filter(r => hardDeleted.includes(r.id)).map(copyRefOf), ...alsoRemoved], false)
  const softCleared = await clear(removed.filter(r => !hardDeleted.includes(r.id)).map(copyRefOf), true)
  const clearedDecisions = hardCleared.cleared + softCleared.cleared
  if (forgotten.length > 0 && !(hardCleared.isComplete && softCleared.isComplete)) warnLedgerUnread(forgotten, deps.log)
  if (hardDeleted.length > 0 && !hardCleared.isComplete) leftovers.push(ledgerLeftover(deps.store))

  ;(deps.log ?? console).info(`[plastic-memory] 遗忘 ${forgotten.length} 条记忆（${forgotten.join('、')}），其中硬删 ${hardDeleted.length} 条，原因：${reason}`)
  if (hardDeleted.length > 0 && options.purgePacks !== undefined) leftovers.push(...await options.purgePacks(new Set(hardDeleted), hardDeletedCopies))
  const missingNote = missing.length > 0 ? `；未找到：${missing.join('、')}` : ''
  const skippedNote = skipped.length > 0 ? `${skipped.length} 条读到之后被别处改过、搬走或删掉（${skipped.join('、')}），未删除，重新读取后再决定。` : ''
  const hardNote = hardDeleted.length > 0
    ? `其中 ${hardDeleted.length} 条含密钥（${hardDeleted.join('、')}），${hardDeletionOutcome(leftovers)}。`
    : ''
  const restoreNote = hardDeleted.length < forgotten.length ? `已自动快照（${snapshot.id}），${retentionDays(deps.snapshots.retentionMs())} 天内可用 memory_snapshot 恢复（工具列表里没有它时先调 memory_load_tools）。` : ''
  return {
    ok: true, forgotten, hardDeleted, hardDeletedCopies, leftovers, skipped, unreadable, missing, unlocated, rejected, otherWorkspaces, snapshotId: snapshot.id, clearedDecisions, ...softOnlyFields(),
    message: `已遗忘 ${forgotten.length} 条记忆${missingNote}。${hardNote}${restoreNote}${skippedNote}${unreadableNote()}${secretNote()}${wsNote}`,
  }
}

/**
 * 物理删除含密钥的记忆之后怎么说（句末不带标点），遗忘和裁决冲突共用。有没处理到的地方时只确认记忆文件删掉了，逐类说在哪里：
 * 没脱敏的快照在保留期内还能把它恢复回来，不能说不可恢复。
 */
export function hardDeletionOutcome(leftovers: readonly Leftover[]): string {
  const left = leftoverSentences(leftovers)
  if (left.length === 0) return '已物理删除，不进最近删除、不可恢复，快照里的副本已脱敏；请轮换泄漏的凭证'
  return ['已删除记忆文件，不进最近删除。还有地方没能处理，请轮换泄漏的凭证', ...left].join('。')
}

/** 锁内看到的当前内容与预读的那份内容不同，或换了位置（同 id 的另一层副本、被提升）。 */
function isChangedSinceRead(current: MemoryRecord, read: MemoryRecord): boolean {
  return current.scope !== read.scope || current.workspacePath !== read.workspacePath || editFingerprint(current) !== editFingerprint(read)
}

/** 物理删掉的一份记忆：id 和它所在的范围。 */
export interface DeletedCopy {
  id: string
  scope: Scope
}

/** 彻底删除后清包要用的：存储（按 copyHistory 判别的范围里这条还在不在）、记忆梦境的运行前快照、清不成时写告警的日志。 */
export interface DreamPackPurgeDeps {
  store: Pick<MemoryStore, 'get' | 'readRaw' | 'listWorkspaceDirs' | 'globalDir'>
  dreamSnapshots: Pick<DreamSnapshots, 'packScopes' | 'packsWith' | 'purge'>
  log: Pick<MemoryLogger, 'warn'>
}

/**
 * 彻底删除、密钥硬删完成之后，清掉记忆梦境各份运行前包和还原前包里这几条的原文。在写入段之外调用，调用方等它清完再返回。
 * 删除本身已经做完，清包不挡它：每份包清不成由 DreamSnapshots.purge 各自告警、接着清下一份，一个范围清不成告警、接着清下一个范围，
 * 认不出范围的目录由 packScopes 告警跳过；找范围、判副本这一步出错也只写一条告警。调用方照常报删除成功。
 * 清哪些范围的包：这次实际删掉了副本的范围（deleted）照清，不论快照目录里认不认得出它；别的范围（有快照目录的）按 copyHistory 的身份口径，此刻已经找不到这个 id 的清
 * （换范围之前留下的）；还找得到这个 id（另一份同 id、还在用的记忆）、或说不准的范围不动。
 * ids 是这次彻底删除的 id，deleted 里只列定位得到范围的那几份。
 * 返回没清成、可能还有原文的地方：清不成的包、认不出范围的目录、说不准的范围里确实有这几条的包。调用方在结果里说出来。
 */
export async function purgeDreamPacks(deps: DreamPackPurgeDeps, ids: ReadonlySet<string>, deleted: readonly DeletedCopy[]): Promise<Leftover[]> {
  const left: Leftover[] = []
  if (ids.size === 0) return left
  try {
    // 实际删掉副本的范围直接清，不靠从目录里认（那个范围唯一的说明读不出时认不出来）；目录只用来补别的范围
    const deletedScopes = deleted.map(c => c.scope)
    const packed = await deps.dreamSnapshots.packScopes(deletedScopes)
    left.push(...packed.unknown.map(dir => packDirLeftover(deps.store, dir)))
    const scopes = [...new Map([...deletedScopes, ...packed.scopes].map(scope => [scopeKey(scope), scope])).values()]
    const copiesIn = (scope: Scope) => [...ids].map(id => ({ id, ...(scope.kind === 'global' ? { scope: 'global' as const } : { scope: 'workspace' as const, workspacePath: scope.workspacePath }) }))
    const keyOf = (scope: Scope, id: string) => `${scopeKey(scope)}\0${id}`
    const deletedKeys = new Set(deleted.map(c => keyOf(c.scope, c.id)))
    // 实际删掉副本的范围照清，不送去判：判它要把整个范围连归档读一遍
    const toJudge = scopes.flatMap(scope => copiesIn(scope).filter(c => !deletedKeys.has(keyOf(scope, c.id))))
    const unsure: typeof toJudge = []
    const isGone = await copyHistory(deps.store, toJudge, ids, undefined, unsure)
    for (const scope of scopes) {
      const purged = new Set(copiesIn(scope).filter(c => deletedKeys.has(keyOf(scope, c.id)) || isGone(c)).map(c => c.id))
      const undecided = new Set(copiesIn(scope).filter(c => unsure.some(u => u.id === c.id && isCopyOf(u, scope))).map(c => c.id))
      try {
        if (purged.size > 0) left.push(...packLeftovers(await deps.dreamSnapshots.purge(scope, purged)))
        if (undecided.size > 0) left.push(...packLeftovers(await deps.dreamSnapshots.packsWith(scope, undecided)))
      } catch (err) {
        left.push(packDirLeftover(deps.store))
        deps.log.warn(`[plastic-memory] 彻底删除已经做完，这个范围的记忆梦境快照包这次没清（${[...purged].join('、')}）`, err)
      }
    }
  } catch (err) {
    left.push(packDirLeftover(deps.store))
    deps.log.warn(`[plastic-memory] 彻底删除已经做完，记忆梦境快照包里的原文没清成（${[...ids].join('、')}）`, err)
  }
  return left
}
