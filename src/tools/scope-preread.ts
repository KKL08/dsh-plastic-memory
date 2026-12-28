import type { ProjectAttributor } from '../capabilities/project-attribution.ts'
import type { MemoryStore } from '../store.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { KvTable } from '../kv-table.ts'
import { isConflictKind, kindOf, type PendingDecision, type ScanCacheEntry } from '../governance/schema.ts'
import type { AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import type { CheckupRecordStore } from '../governance/checkup-records.ts'
import type { PendingHoldStore } from '../governance/pending-holds.ts'
import type { ScopeCopies, ScopePreread } from '../governance/scope-health.ts'
import { scopeCacheKey, scopeOfMemory, type Scope } from '../scope.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { dirname, isAbsolute, join } from 'node:path'
import { SECRET_MASK, exposedPath, maskSecrets } from '../secrets.ts'
import { unreadableFilesOf } from '../storage/listed-unread.ts'
import { byPosition, resolveDuplicates, resolveLiveFirst, type DirectoryNote, type LocatedRecord, type QuarantineEntry, type WorkspaceDirListing } from '../storage/table.ts'
import { readCheckupDuties, DREAMS_DEFAULTS, type DreamsConfig } from '../governance/dreams-gate.ts'
import type { DreamsStore } from '../governance/dreams-records.ts'

/**
 * memory_health 与 memory_scan 共用的预读：两个工具从同一个函数取评分输入，对同一作用域永远同分。
 * 预读范围：只读给定的作用域（每个作用域的目录连同 .archive/，记录取全部状态）——规则扫描要分辨取代链引用，
 * 缓存过滤要核对记录是否存活。作用域外的引用（取代链与语义缓存里指向其他作用域的 id，如提升到 global 后
 * global 记录的 supersedes 指向 workspace 旧条）按 id 两级定位，不整库预读。
 * 隔离条目按读到它的作用域归档（malformed 按所在目录归作用域）；同 id 多文件按取舍规则留一份（active 副本优先），其余副本报目录级说明、不删。
 * 另取待决账本里的全部未决冲突、语义缓存全部条目、建议忽略表全部记录（缺省没有忽略表，按没有忽略算）、
 * 体检记录表全部记录（缺省按没有完成记录算，上次体检取缓存时间）、搁置表全部记录（缺省按没有搁置算）。
 */
export async function prereadScopes(
  deps: {
    dreams?: Pick<DreamsStore, 'read'>; dreamsConfig?: () => DreamsConfig; store: MemoryStore; decisions: PendingDecisionsStore; cache: KvTable<ScanCacheEntry>
    ignores?: Pick<AdviceIgnoreStore, 'list'>; checkups?: Pick<CheckupRecordStore, 'list'>; holds?: Pick<PendingHoldStore, 'list'>
  },
  scopes: readonly Scope[],
  /** 当前 workspace：同 id 取舍与跨作用域定位的提示。 */
  workspacePath?: string,
  /** 一个作用域读取抛错时记成没读全、接着读别的（体检用）；缺省照旧抛出。
   *  openDecisions：调用方已读出的未结清账本条目，给了就不再自己读账本；缺省现读。 */
  opts: { isReadErrorTolerated?: boolean; openDecisions?: readonly PendingDecision[] } = {},
): Promise<ScopePreread> {
  const read: LocatedRecord[] = []
  const byScope = new Map<string, readonly LocatedRecord[]>()
  const quarantined = new Map<string, QuarantineEntry[]>()
  const directoryNotes: DirectoryNote[] = []
  const unread = new Set<string>()
  for (const scope of scopes) {
    let r: Awaited<ReturnType<MemoryStore['readRaw']>>
    try {
      r = await deps.store.readRaw(scope, { includeArchive: true })
    } catch (err) {
      if (opts.isReadErrorTolerated !== true) throw err
      unread.add(scopeCacheKey(scope))
      continue
    }
    read.push(...r.records)
    byScope.set(scopeCacheKey(scope), r.records)
    // 列得出、没读成的（断掉的链接、不是普通文件）和坏文件走同一套提示：待处理卡、扣分、体检的保守判断
    quarantined.set(scopeCacheKey(scope), await unreadableFilesOf(r))
    // 有读不了的目录：这个作用域这次没读全。读不出的文件（坏文件、断链）规则层另有提示，不算没读全，否则这个范围永远查不全
    if (r.directoryNotes.some(n => n.code === 'dir-unreadable')) unread.add(scopeCacheKey(scope))
    const byPath = new Map(r.records.map(l => [l.filePath, l]))
    directoryNotes.push(...r.directoryNotes.map(n => maskNote(n, byPath.get(n.path))))
  }
  const hint = { workspacePath }
  // 已删、已取代的副本不遮住别的作用域里在用的同 id 副本；被盖住的已删副本单列（最近删除），也不算同 id 副本。
  // 同一作用域还有在用副本的已删副本不单列：按作用域恢复定位到的是在用那份，列出来也恢复不了
  const chosen = resolveLiveFirst(read, hint)
  const kept = new Map(chosen.map(l => [l.record.id, l]))
  const shadowed = read.filter(l => l.record.status !== 'active' && kept.get(l.record.id)?.record.status === 'active')
  directoryNotes.push(...duplicateNotes(read.filter(l => !shadowed.includes(l)), chosen))
  // 在用 = 作用域目录顶层的 active（同按 id 定位的 pickLiveFirst）。按作用域比，不按目录：一个项目可以有几个目录
  const placeOf = (l: LocatedRecord) => { const scope = scopeOfMemory(l.record); return `${l.record.id}\n${scope === undefined ? l.dir : scopeCacheKey(scope)}` }
  const live = new Set(read.filter(l => l.record.status === 'active' && dirname(l.filePath) === l.dir).map(placeOf))
  const shadowedDeleted = resolveDuplicates(shadowed.filter(l => l.record.status === 'deleted' && !live.has(placeOf(l))), hint)
  const byId = new Map<string, MemoryRecord>(chosen.map(l => [l.record.id, l.record]))
  const filePaths = new Map<string, string>(chosen.map(l => [l.record.id, l.filePath]))
  const cache = new Map(await deps.cache.list())
  // 评分与跨作用域聚合只认冲突（含对规则条的矛盾）；提升候选、超限提醒（GUI 条目）不进
  const pending = (opts.openDecisions ?? await deps.decisions.list()).filter(e => isConflictKind(kindOf(e))
    || (kindOf(e) === 'important-pending' && e.dreamsHold?.fromKind === 'conflict'))

  // 按作用域取副本：取法同单查这个作用域时的预读（可见集合内 resolveLiveFirst，以它自己的路径为提示），用时现算、每个作用域只算一次
  const copies = new Map<string, ScopeCopies>()
  const copiesIn = (scope: Scope): ScopeCopies => {
    const key = scopeCacheKey(scope)
    const hit = copies.get(key)
    if (hit !== undefined) return hit
    const at = { workspacePath: scope.kind === 'workspace' ? scope.workspacePath : undefined }
    const own = byScope.get(key)
    const visible = [...own ?? [], ...scope.kind === 'workspace' ? byScope.get(scopeCacheKey({ kind: 'global' })) ?? [] : []]
    const pick = (records: readonly LocatedRecord[]) => new Map(resolveLiveFirst(records, at).map(l => [l.record.id, l]))
    const made = { isRead: own !== undefined, own: pick(own ?? []), visible: pick(visible) }
    copies.set(key, made)
    return made
  }

  // 取代链引用从每个作用域各自那份在用记录收集：同 id 在别处还有一份、折叠时留下的是别处那份时，这个作用域自己那份的引用也要定位到
  const refs = new Set<string>()
  for (const scope of scopes) for (const l of copiesIn(scope).own.values()) if (l.record.status === 'active') for (const id of l.record.supersedes ?? []) refs.add(id)
  for (const scope of scopes) for (const f of cache.get(scopeCacheKey(scope))?.findings ?? []) for (const id of f.memoryIds) refs.add(id)
  // 待决条目的另一方可能只剩归档（目录不进体检清单，预读不到）：触及本次作用域的条目，其成员也按 id 定位，跨作用域冲突聚合才不漏
  for (const e of pending) if (e.memoryIds.some(id => byId.has(id))) for (const id of e.memoryIds) refs.add(id)
  for (const id of refs) {
    if (byId.has(id)) continue
    const hit = await deps.store.locate(id, hint)
    if (hit) {
      byId.set(id, byPosition(hit))
      filePaths.set(id, hit.filePath)
    }
  }

  // 这次读到的全部副本（同作用域的多份都在），加上按 id 定位到的作用域外引用
  const readById = new Map<string, MemoryRecord[]>()
  for (const l of read) readById.set(l.record.id, [...readById.get(l.record.id) ?? [], l.record])
  const copiesOf = (id: string): readonly MemoryRecord[] => {
    const own = readById.get(id) ?? []
    const r = byId.get(id)
    return r !== undefined && !own.includes(r) ? [...own, r] : own
  }

  const ignores = (await deps.ignores?.list()) ?? []
  const checkups = new Map(((await deps.checkups?.list()) ?? []).map(r => [r.id, r]))
  const holds = (await deps.holds?.list()) ?? []
  const dreams = deps.dreams === undefined ? {} : { dreamsState: await readCheckupDuties(deps.dreams), dreamsConfig: deps.dreamsConfig?.() ?? DREAMS_DEFAULTS }
  return { ...dreams, byId, filePaths, copiesIn, copiesOf, pending, cache, quarantined, directoryNotes, shadowedDeleted, ignores, checkups, holds, unreadScopes: unread }
}

/** 记忆文件路径与注入同口径（exposedPath）：name 含密钥的那份只给所在目录、文件名换成占位，其余路径遮一遍。 */
const shown = (l: LocatedRecord) => exposedPath(l.record, l.filePath) ?? join(maskSecrets(dirname(l.filePath)), SECRET_MASK)

/** 目录说明出去前的路径口径：落在某条记忆文件上的按 shown，其余路径遮一遍；正文里的原路径换成遮过的，再整体遮一遍。 */
function maskNote(n: DirectoryNote, located: LocatedRecord | undefined): DirectoryNote {
  const path = located !== undefined ? shown(located) : maskSecrets(n.path)
  return { ...n, path, text: maskSecrets(n.text.replaceAll(n.path, path)) }
}

/** 同 id 的多余副本：每份一条说明（路径是副本，正文点出读取时用的那份）。 */
function duplicateNotes(read: readonly LocatedRecord[], chosen: readonly LocatedRecord[]): DirectoryNote[] {
  const kept = new Map(chosen.map(l => [l.record.id, l]))
  return read.filter(l => kept.get(l.record.id)!.filePath !== l.filePath).map(l => {
    const [path, keptPath] = [shown(l), shown(kept.get(l.record.id)!)]
    return {
      level: 'info', code: 'duplicate-id', path, keptPath,
      text: `记忆 ${l.record.id} 有多个文件：读取时用 ${keptPath}，副本 ${path} 未自动删除；确认哪份有效后手工删掉多余的`,
    }
  })
}

/** 目录枚举的说明：缺标记与不可读目录总是列出；dir-empty 只在全库体检里有意义。 */
export function listingNotes(listing: WorkspaceDirListing, opts: { includeEmpty: boolean }): DirectoryNote[] {
  return listing.directoryNotes.filter(n => opts.includeEmpty || n.code !== 'dir-empty').map(n => maskNote(n, undefined))
}

/** 体检清单：顶层有记忆文件的 workspace（按路径排序）。 */
export function checkupWorkspaces(listing: WorkspaceDirListing): string[] {
  return [...new Set(listing.entries.filter(e => e.hasActiveTopLevel).map(e => e.workspacePath))].sort()
}

/**
 * 体检要查的项目（memory_scan、界面和自动的全库体检）：体检清单，再加上标记读得到、记忆目录列不出的项目——
 * 列不出不等于没有记忆，这些项目照样进清单、这一轮按没读全查。按路径排序。体检视图（可不可体检）同这个口径；memory_health 和健康视图仍用 checkupWorkspaces。
 */
export function checkupScanWorkspaces(listing: WorkspaceDirListing): string[] {
  return [...new Set([...checkupWorkspaces(listing), ...(listing.unreadable ?? []).map(e => e.workspacePath)])].sort()
}

/**
 * 这个作用域自己这次没读全（项目不算带进来的全局）：预读记下它没读全（读取抛错、目录读不了），
 * 或目录清单里它标记读得到、记忆目录列不出。memory_scan、memory_health 全库共用这一个判定。
 */
export function isScopeUnread(data: Pick<ScopePreread, 'unreadScopes'>, listing: WorkspaceDirListing, scope: Scope): boolean {
  return (data.unreadScopes?.has(scopeCacheKey(scope)) ?? false)
    || (scope.kind === 'workspace' && (listing.unreadable ?? []).some(e => e.workspacePath === scope.workspacePath))
}

/**
 * 工具参数里显式指定的几个项目，换成项目键。已知的项目键（目录清单里的、当前项目的）原样用，哪怕这个路径上现在是别的项目；
 * 别的交给 projectAt：还没有记忆目录、但有工作区在用的键它认得，其余当文件夹，用它上面现在那个项目的。
 * 不是绝对路径的（比如误填的记忆目录名）当不了文件夹，原样留给 validateScopePaths 报错。
 * 几个值指同一个项目时只留一个。
 */
export async function requestedProjects(
  requested: readonly string[], listing: WorkspaceDirListing, currentWs: string | undefined, projectAt: ProjectAttributor['projectAt'] = async folder => folder,
): Promise<string[]> {
  const known = new Set([currentWs, ...listing.entries.map(e => e.workspacePath), ...(listing.unreadable ?? []).map(e => e.workspacePath)])
  return [...new Set(await Promise.all(requested.map(value => (known.has(value) || !isAbsolute(value) ? value : projectAt(value)))))]
}

/** 目录说明去重：同一个目录在枚举和读取时各报一次的（如记忆根是断链，清单和每一层的读取各报一次），只留一条。health / scan 共用。 */
export function uniqueNotes(notes: readonly DirectoryNote[]): DirectoryNote[] {
  const seen = new Set<string>()
  return notes.filter((n) => {
    const key = `${n.code}\n${n.path}\n${n.text}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * 目录级说明的渲染：health / scan 共用。路径、链接目标来自磁盘上的名字，可能带换行：每条按 logLine 的规则把换行折成空格，
 * 伪造不出新的列表项。只折行、不再遮：说明在 maskNote 里已按注入的口径遮过，这里再按诊断口径遮会和别处显示的路径对不上。
 */
export function renderDirectoryNotes(notes: readonly DirectoryNote[]): string[] {
  if (notes.length === 0) return []
  return ['目录说明：', ...notes.map(n => `- ${(n.text.includes(n.path) ? n.text : `${n.text}：${n.path}`).replace(/[\r\n]+/g, ' ')}`)]
}
