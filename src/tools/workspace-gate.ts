import { dirname } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import { byPosition, isCompleteRead, isScopeTarget, pickLiveFirst, type CheckedLocate, type LocateTarget, type ScopeReadResult, type UnreadPlace } from '../storage/table.ts'
import type { GovernanceRejectCode } from '../contract-codes.ts'
import type { LocateOptions, MemoryStore } from '../store.ts'
import { isGlobalHidden, ledgerLabel, scopeAt, scopeKey, scopeOfMemory, sessionScopeOf, type Scope } from '../scope.ts'
import { hasSecret } from '../secrets.ts'
import { editFingerprint } from '../governance/snapshots.ts'
import type { CopyEvidence } from '../governance/premise-check.ts'
import { isVisibleTo, type CopyRef } from '../governance/decisions.ts'

/** 据定位结果做不可逆决定（脱敏）的地方用：没找到在写锁内确认，见 LocateOptions。 */
const RECHECKED: LocateOptions = { isMissRechecked: true }

/**
 * 跨 workspace 门：治理工具只在用户明确要求处理其他项目时才动其他项目的记录。
 * 可见集合 = global + 当前 workspace（会话不用全局记忆时没有 global）；判定只看定位结果的 scope / workspacePath。
 */

/** 治理执行器的会话上下文。无工作目录的会话 workspacePath 为 undefined，可见集合里没有项目。 */
export interface GovernanceContext {
  workspacePath: string | undefined
  /** 这场会话用不用全局记忆，执行器从调用上下文原样传来；不给按用（见 sessionScopeOf）。 */
  usesGlobal?: boolean
}

/** 被门拒绝的记录：单独列出，不影响同批可见记录。 */
export interface CrossWorkspaceRejection {
  id: string
  code: GovernanceRejectCode
  workspacePath: string
}

/** 带参数放行的非可见记录：结果里标出所属 workspace。 */
export interface OtherWorkspaceMark {
  id: string
  workspacePath: string
}

type Located = Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>

/** 工具参数：五个治理工具共用同一份说明。 */
export const ALLOW_CROSS_WORKSPACE_PARAM = {
  type: 'boolean',
  description: '缺省 false，只操作当前项目和全局记忆。用户明确要求处理其他项目（或全部项目）的记忆时才传 true；用户只要处理本项目时不传。',
} as const

/** 会话看不看得见这条记忆：当前项目的，加上全局的（会话不用全局记忆时没有）。 */
export function isVisible(record: Pick<MemoryRecord, 'scope' | 'workspacePath'>, context: GovernanceContext): boolean {
  return !isGlobalHidden(record, sessionScopeOf(context)) && isVisibleTo(scopeAt(context.workspacePath))(record)
}

/** 同 id 在几个作用域里各有一份时，target 指明哪一份（GUI 按页面上那一份操作）。 */
export function isCopyOf(record: Pick<MemoryRecord, 'scope' | 'workspacePath'>, target: Scope): boolean {
  return target.kind === 'global' ? record.scope === 'global' : record.scope === 'workspace' && record.workspacePath === target.workspacePath
}

/**
 * 按副本定位（含非 active）：只读目标作用域，别的作用域里同 id 的副本再新也不取；目标作用域没有这个 id 时当作没找到。
 * 写回时调用方给同一个作用域（store 删除类方法的 at），改的就是读到的这一份。
 */
export async function locateCopy(store: Pick<MemoryStore, 'get'>, id: string, target: Scope, opts?: LocateOptions): Promise<MemoryRecord | undefined> {
  const record = await store.get(id, target, opts)
  return record !== undefined && isCopyOf(record, target) ? record : undefined
}

/**
 * 同 locateCopy，分开「确认没有」和「读不出」：要拿「没有」去删、清、盖、放行的判断用（见 MemoryTable.locateChecked）。
 * 有这个 id、却没记在 target 这个作用域（读的途中目录的标记被改过）算读不出。
 * target 给会话视角的目标时按会话定位，找到哪一份就是哪一份。找到时带上文件路径 filePath（带记忆名，不给人看）。
 */
export async function locateCopyChecked(store: Pick<MemoryStore, 'locateChecked'>, id: string, target: LocateTarget): Promise<CheckedLocate<MemoryRecord> & { readonly filePath?: string }> {
  const found = await store.locateChecked(id, target)
  if (found.value === undefined) return found
  const { filePath } = found.value
  const value = byPosition(found.value)
  if (!isScopeTarget(target) || isCopyOf(value, target)) return { value, isReadable: true, unread: found.unread, filePath } as CheckedLocate<MemoryRecord> & { filePath: string }
  const unread: readonly UnreadPlace[] = [...found.unread, { reason: 'same-id', path: filePath, dir: dirname(filePath) }]
  return { value: undefined, isReadable: false, unread } as CheckedLocate<MemoryRecord>
}

/**
 * 把一条记忆搬到 target 之前，那里能不能放它：free 没有同 id 的；taken 已有同 id 的一份（在用的、最近删除里的，解析不了但 id 行还在的也算）；
 * unlisted 目录列不出，看不出有没有。连内容都读不出、认不出是谁的文件不挡搬家。
 */
export async function targetStateOf(store: Pick<MemoryStore, 'locateChecked'>, id: string, target: Scope): Promise<'free' | 'taken' | 'unlisted'> {
  const { value, unread } = await locateCopyChecked(store, id, target)
  if (value !== undefined || unread.some(u => u.reason === 'same-id')) return 'taken'
  return unread.some(u => u.reason === 'unlisted') ? 'unlisted' : 'free'
}

/**
 * 按副本现读一份成员，给出在不在的证据（见 CopyEvidence），据此删除的地方用这一个：每次把这个作用域连同归档整读一遍，读全了才下结论（见 readScopeEvidence）。
 */
export async function readCopyEvidenceForDeletion(store: Pick<MemoryStore, 'readRaw' | 'listWorkspaceDirs'>, scope: Scope, id: string): Promise<CopyEvidence> {
  return (await readScopeEvidence(store, scope))(id)
}

/**
 * 把一个作用域连同归档整读一次，返回按 id 给严格证据的函数（逐 id 的口径同 readCopyEvidenceForDeletion，只是整个作用域只读一次）。
 * 读全 = 没有任何目录说明、没有读不出的文件、顶层和归档里列出的每个记忆文件都读成了记录（指向不存在目标的链接这类列出了却读不成的算没读全，真实目录不算），
 * 项目还要在目录清单里找得到（缺标记的目录读取时直接略过、不留说明）。读全时：有这一份就是 found（同 id 几份时取法同按 id 定位），
 * 含归档都没有这个 id 就是 absent；有这个 id 却没有记在这个作用域的那一份，算 unknown。读不全、读取出错时每个 id 都是 unknown，
 * 归档里找得到旧副本也不例外：读不出的那个文件可能就是它在用的那一份。
 */
export async function readScopeEvidence(store: Pick<MemoryStore, 'readRaw' | 'listWorkspaceDirs'>, scope: Scope): Promise<(id: string) => CopyEvidence> {
  return readEvidence(store, scope, raw => raw.directoryNotes.length === 0 && raw.quarantined.length === 0 && raw.listedUnread === undefined)
}

/** readScopeEvidence 和 copyHistory 共用的整读：两者只差「读全」怎么判（isComplete）。 */
async function readEvidence(
  store: Pick<MemoryStore, 'readRaw' | 'listWorkspaceDirs'>, scope: Scope, isComplete: (raw: ScopeReadResult) => boolean,
): Promise<(id: string) => CopyEvidence> {
  const unknown = (): CopyEvidence => ({ kind: 'unknown' })
  try {
    // 先看清单、后读：清单认出过这个项目的目录，读的那一次没认出来就会带说明，不会当成读到了一个空的项目
    if (scope.kind === 'workspace' && !(await store.listWorkspaceDirs()).entries.some(e => e.workspacePath === scope.workspacePath)) return unknown
    const raw = await store.readRaw(scope, { includeArchive: true })
    if (!isComplete(raw)) return unknown
    return (id) => {
      const copies = raw.records.filter(l => l.record.id === id)
      if (copies.length === 0) return { kind: 'absent' }
      const copy = pickLiveFirst(copies.filter(l => isCopyOf(l.record, scope)))
      return copy === undefined ? { kind: 'unknown' } : { kind: 'found', record: copy.record }
    }
  } catch {
    return unknown
  }
}

/**
 * 按 id 定位这一份副本给出的宽证据：定位到就是 found，定位不到算 unknown，不看作用域读没读全，所以不给 absent，不能用于删除。
 * 挂账不删东西、漏挂比多挂更糟，所以用它；删除用 readCopyEvidenceForDeletion。
 */
export async function locateCopyEvidence(store: Pick<MemoryStore, 'get'>, scope: Scope, id: string): Promise<CopyEvidence> {
  const record = await locateCopy(store, id, scope)
  return record === undefined ? { kind: 'unknown' } : { kind: 'found', record }
}

/**
 * 删掉这些副本之后，缺作用域（或 workspaces 坏了）的旧条目能按 id 清的那些 id：这个 id 的副本（含归档）都在被删的那个作用域里。
 * 旧条目没记作用域，「这个 id 只剩被删的那个作用域」是唯一能证明它指的就是被删那份的证据，所以副本要读全（completeCopiesOf，整批读一遍）；
 * 读不全、查副本出错时整批说不准，一个都不算。
 */
export async function legacyIdsOf(store: Pick<MemoryStore, 'completeCopiesOf'>, deleted: readonly CopyRef[]): Promise<string[]> {
  const ids = [...new Set(deleted.map(d => d.memoryId))]
  let copies: ReadonlyMap<string, Scope[]> | undefined
  try {
    copies = await store.completeCopiesOf(ids)
  } catch {
    return []   // 说不准：不清
  }
  if (copies === undefined) return []
  return ids.filter(id => {
    const scopes = new Set(deleted.filter(d => d.memoryId === id).map(d => d.scopeKey))
    return copies.get(id)!.every(scope => scopes.has(scopeKey(scope)))
  })
}

/** 实际删掉的那一份副本的引用（清账用）：作用域按记录自己的位置。 */
export function copyRefOf(record: Pick<MemoryRecord, 'id' | 'scope' | 'workspacePath'>): CopyRef {
  return { scopeKey: workspaceLabel(record), memoryId: record.id }
}

/** 一次复核的记录不超过这么多条时，先逐条按 id 在自己的作用域里查；再多就按作用域批读。 */
const LOCATE_EACH_LIMIT = 8

/**
 * records 里此刻在各自作用域里已经不在了（任何状态都没有，即被彻底删除）的那些副本。两条路径：
 * - 不超过 LOCATE_EACH_LIMIT 条时，每条先按 id 在它自己的作用域里定位（locateCopy，含归档）：找到就是在盘上的正面证据，判还在。
 *   整条更新、状态变化这类单条改动的复核因此不再整读作用域（定位赶上竞态窗口时仍要重列目录里的文件名）。没找到的照下面的批读路径判。
 * - 超过时直接走批读：每个作用域整读一次（含归档），不逐条定位——按 id 定位赶上竞态窗口要重列整个目录，一份快照几百条时成了平方级。
 * 缺 workspacePath 的按 id 两级定位。
 * 两种情形不保证保住快照里的原文，按现有策略判不在、拍快照后脱敏：
 * - 记成项目记忆却缺 workspacePath 的记录（从文件读出的记录由所在位置补上，旧快照或手工构造的才会缺）：按 id 两级定位找不到就判不在，不再按范围读核实。
 * - 项目目录缺了标记文件：目录清单里没有它，按范围读可能读出空集合又不带说明；这里不核对项目在不在清单里，照读全处理（readScopeEvidence 和 copyHistory 都核对）。
 * 后果只是这份快照恢复不了这条记录，盘上的记忆文件不受影响。
 * 换了作用域的（提升、移到项目）不算：别的作用域里有内容一样的这一条，就是它搬过去了。含密钥的不认这条豁免（见 isMovedElsewhere）。
 * 接线层把它交给 SnapshotStore，拍完快照落盘后复核（见 SnapshotStore.capture）。
 */
export const goneCopies = (store: Pick<MemoryStore, 'get' | 'readRaw' | 'copiesOf'>) => async <T extends MemoryRecord>(records: readonly T[]): Promise<Set<T>> => {
  // 作用域标签 → 盘上读得出的 id，和这个作用域里有没有读不出的文件或目录（项目标记读不出时目录整个不在清单里，看不出来，是残留）
  const present = new Map<string, { ids: Set<string>; isPartial: boolean }>()
  const gone = new Set<T>()
  const isLocatedEach = records.length <= LOCATE_EACH_LIMIT
  for (const r of records) {
    const scope = scopeOfMemory(r)
    if (scope === undefined) {
      if ((await store.get(r.id, {}, RECHECKED)) === undefined) gone.add(r)
      continue
    }
    // 只认自己作用域的那一份：别的作用域里同 id 的副本不让这一份免于脱敏。找到不用锁内确认（RECHECKED 只管没找到）
    if (isLocatedEach && (await locateCopy(store, r.id, scope)) !== undefined) continue
    const label = workspaceLabel(r)
    let read = present.get(label)
    if (read === undefined) {
      const raw = await store.readRaw(scope, { includeArchive: true })
      read = { ids: new Set(raw.records.map(l => l.record.id)), isPartial: !isCompleteRead(raw) }
      present.set(label, read)
    }
    if (read.ids.has(r.id)) continue
    // 按范围读是锁外的、先列目录后读文件，正赶上别的写入挪这个文件（改名、归档）时两处都可能落空；脱敏不可逆，按 id 再定位一次，没找到在锁内确认
    if ((await store.get(r.id, scope, RECHECKED)) !== undefined) continue
    // 拍快照之后被别的写入搬到了别的作用域：记录还在用，快照里的原文也没多留什么。含密钥的一律当被删：内容相同证明不了是搬家，
    // 别层可能是另一份独立副本、这一份刚被只删这一层的硬删清掉，豁免了就留下能恢复出来的明文；错脱敏的代价只是这份快照恢复不了它
    if (!hasSecret(r) && await isMovedElsewhere(store, r, scope)) continue
    // 有读不出的文件时，读不出的可能就是它：只有含密钥的（高危或疑似）照样判不在（错脱敏也比留明文强），其余的说不准，不判
    if (!read.isPartial || hasSecret(r)) gone.add(r)
  }
  return gone
}

/** 除 own 外的某个作用域里有这个 id，且内容与 r 相同（换作用域搬过去的那一条，也可能是另一份独立副本，所以只给不含密钥的用）。 */
async function isMovedElsewhere(store: Pick<MemoryStore, 'get' | 'copiesOf'>, r: MemoryRecord, own: Scope): Promise<boolean> {
  for (const scope of await store.copiesOf(r.id)) {
    if (scopeKey(scope) === scopeKey(own)) continue
    const copy = await store.get(r.id, scope)
    if (copy !== undefined && editFingerprint(copy) === editFingerprint(r)) return true
  }
  return false
}

/**
 * 只动 target 那一份时，快照里哪些同 id 记录确定是它的历史、可以一并处理（谓词是同步的，快照表在条件写的回调里、对锁内现读的记录求值）：
 * target 作用域的，加上别的作用域里确定已不在的——那个作用域此刻定位不到这个 id，项目在目录清单里、连同归档整读读全了也没有这个 id，
 * 那是这条记忆换作用域（提升、移到项目）之前留下的。证据读完之后才落盘的快照里没见过的「作用域 + id」、缺作用域的记录，
 * 也算历史（沿用只看定位的判法）。
 * target 为空时只认后一类（这次删掉的那几份也在其中）。
 * 别的作用域还定位得到这个 id 的，是那一份自己的历史，不算；说不准的（项目不在目录清单里、整读不全、整读出错，以及读全了有这个 id
 * 却没有一份记在这个作用域——一次整读当中目录标记被改到别的项目名下）也不算，原样留着。
 * 每个别的作用域先按 id 定位，定位不到才整读，每个作用域只整读一次。
 * unsure：给了就记下说不准、原样留着的那些（每个「作用域 + id」一条）：彻底删除据此说还有哪里没处理。
 */
export async function copyHistory(
  store: Pick<MemoryStore, 'get' | 'readRaw' | 'listWorkspaceDirs'>, records: Iterable<Located>, ids: ReadonlySet<string>, target: Scope | undefined, unsure?: Located[],
): Promise<(record: Located) => boolean> {
  const key = (r: Located) => `${r.id}\0${workspaceLabel(r)}`
  const kept = new Set<string>()
  const checked = new Set<string>()
  const evidence = new Map<string, (id: string) => CopyEvidence>()
  for (const r of records) {
    if (!ids.has(r.id) || (target !== undefined && isCopyOf(r, target)) || checked.has(key(r))) continue
    checked.add(key(r))
    const scope = scopeOfMemory(r)
    if (scope === undefined) continue
    // 先定位、后整读：这一份读得出就留着，同作用域里一个无关的坏文件不让它变成说不准。判成「不在了」就会被一并处理，不可逆：没找到在锁内确认（同 goneCopies）
    if ((await locateCopy(store, r.id, scope, RECHECKED)) !== undefined) {
      kept.add(key(r))
      continue
    }
    const label = workspaceLabel(r)
    let evidenceOf = evidence.get(label)
    if (evidenceOf === undefined) {
      // 读全按 isCompleteRead 判，比 readScopeEvidence 宽：带保留键的也算读全（只是忽略了那个键，文件照常读成记录，藏不住这个 id）
      evidenceOf = await readEvidence(store, scope, isCompleteRead)
      evidence.set(label, evidenceOf)
    }
    const { kind } = evidenceOf(r.id)
    if (kind !== 'absent') kept.add(key(r))
    if (kind === 'unknown') unsure?.push(r)
  }
  return r => ids.has(r.id) && !kept.has(key(r))
}

/** 记录所属 workspace 的标签：global 记忆为 'global'（待决账本的 workspaces 字段同口径）。 */
export function workspaceLabel(record: Pick<MemoryRecord, 'scope' | 'workspacePath'> | undefined): string {
  if (record === undefined) return '(未知)'
  const scope = scopeOfMemory(record)
  return scope === undefined ? '(未知项目)' : ledgerLabel(scope)
}

/** 按门分拣：可见的放行；不可见的带参数放行并标出、不带参数拒绝。保持输入顺序。 */
export function gateRecords<T extends Located>(records: readonly T[], context: GovernanceContext, allowCrossWorkspace: boolean | undefined): {
  allowed: T[]
  rejected: CrossWorkspaceRejection[]
  otherWorkspaces: OtherWorkspaceMark[]
} {
  const allowed: T[] = []
  const rejected: CrossWorkspaceRejection[] = []
  const otherWorkspaces: OtherWorkspaceMark[] = []
  for (const r of records) {
    if (isVisible(r, context)) { allowed.push(r); continue }
    const workspacePath = workspaceLabel(r)
    if (allowCrossWorkspace === true) {
      allowed.push(r)
      otherWorkspaces.push({ id: r.id, workspacePath })
    } else {
      rejected.push({ id: r.id, code: 'cross-workspace', workspacePath })
    }
  }
  return { allowed, rejected, otherWorkspaces }
}

const listed = (items: ReadonlyArray<{ id: string; workspacePath: string }>) =>
  items.map(i => `${i.id}（属于 ${i.workspacePath}）`).join('、')

/** 消息尾注：拒绝的与跨项目放行的分别列出，带所属 workspace 路径。都没有时为空串。 */
export function crossWorkspaceNote(rejected: readonly CrossWorkspaceRejection[], otherWorkspaces: readonly OtherWorkspaceMark[]): string {
  const parts: string[] = []
  if (otherWorkspaces.length > 0) parts.push(`其中 ${otherWorkspaces.length} 条属于其他项目：${listed(otherWorkspaces)}。`)
  if (rejected.length > 0) {
    parts.push(`${rejected.length} 条属于其他项目，未操作：${listed(rejected)}。`
      + '用户明确要求处理其他项目的记忆时，才带 allowCrossWorkspace: true 操作。')
  }
  return parts.length > 0 ? `\n${parts.join('\n')}` : ''
}

/** 待决项双方各自的 workspace（与 memoryIds 一一对应）：账本里记了就用账本的，旧条目按记录现状补出。 */
export function decisionWorkspaces(
  entry: { memoryIds: readonly string[]; workspaces?: readonly string[] },
  lookup: (id: string) => Pick<MemoryRecord, 'scope' | 'workspacePath'> | undefined,
): string[] {
  return entry.workspaces !== undefined ? [...entry.workspaces] : entry.memoryIds.map(id => workspaceLabel(lookup(id)))
}

/** 待决项列表行的 workspace 尾注，例如「（workspace：/a ↔ global）」。 */
export function decisionWorkspacesNote(workspaces: readonly string[]): string {
  return workspaces.length > 0 ? `（workspace：${workspaces.join(' ↔ ')}）` : ''
}
