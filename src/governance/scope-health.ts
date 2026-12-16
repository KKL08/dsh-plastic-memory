import { isAbsolute } from 'node:path'
import type { TypeRegistry } from '../type-registry.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { entryCopies, isConflictOpen, verticalOwner } from './decisions.ts'
import type { AdviceIgnore, Finding, PendingDecision, ScanCacheEntry } from './schema.ts'
import { FINDING_TYPES } from './schema.ts'
import { runRuleScan, buildMalformedFindings } from './rule-scan.ts'
import { computeHealth, type HealthScore } from './scoring.ts'
import { adviceFingerprint, applyIgnores, type CopiesOf, type IgnoredAdvice } from './advice-ignores.ts'
import { dropMisreportedSecrets } from './pending-holds.ts'
import type { DirectoryNote, LocatedRecord, QuarantineEntry } from '../storage/table.ts'
import type { CheckupRecord, PendingHold } from '../storage/schema.ts'
import { scopeKey } from '../scope.ts'
import { lastCheckupAt } from './checkup-records.ts'
import { checkupKey, isFullyCovered, latestCoverage, uncheckedCount, type CheckupCoverage } from '../gui/contract.ts'
import { sameScope, scopeCacheKey, scopeOfMemory, type Scope } from '../scope.ts'
import { dreamsScopeStatus, DREAMS_DEFAULTS, type DreamsConfig } from './dreams-gate.ts'
import type { DreamsState } from './dreams-records.ts'

/** 健康档位的用户面标签（scan 体检行与 health message 共用一份，枚举值仍是 green/amber/red）。 */
export const TIER_LABEL = { green: '绿色', amber: '黄色', red: '红色' } as const

const DAY = 86_400_000

/** 全局的语义缓存键。 */
export const GLOBAL_CACHE_KEY = scopeCacheKey({ kind: 'global' })

/** 库里实际存在活跃记忆的 workspace 清单，按路径排序。体检的枚举来源。records 可含非 active，这里只数 active。 */
export function listWorkspaces(records: Iterable<MemoryRecord>): string[] {
  const paths = new Set<string>()
  for (const r of records) {
    if (r.status === 'active' && r.scope === 'workspace' && r.workspacePath !== undefined) paths.add(r.workspacePath)
  }
  return [...paths].sort()
}

/**
 * 按范围设置的后台功能（自动体检、记忆梦境）要看的范围：全局在前，加上记忆根下列出的每个项目，再加上还没有自己的记忆、
 * 单独设了开关的项目（settingKeys 里的绝对路径；别的键是「全部」「全局」这类，不算）。项目按路径排序、去重。
 */
export function scheduledScopes(listedWorkspaces: Iterable<string>, settingKeys: Iterable<string>): Scope[] {
  const own = [...settingKeys].filter(key => isAbsolute(key))
  return [{ kind: 'global' }, ...[...new Set([...listedWorkspaces, ...own])].sort().map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
}

/**
 * 校验 scope/scopes 里的 workspace 标识：只接受已知 workspace 的绝对路径（或当前会话的
 * workspace）。合法返回 null，否则返回给模型看的报错文本。模型容易把记忆存储目录名
 * （如 proj-alpha-8641b727）当 scope 传——不校验就会静默扫成空集还给满分。
 * knownWorkspaces：体检清单（顶层有记忆文件的 workspace 目录）。
 */
export function validateScopePaths(
  knownWorkspaces: Iterable<string>,
  currentWs: string | undefined,
  requested: readonly string[],
): string | null {
  const known = new Set(knownWorkspaces)
  if (currentWs !== undefined) known.add(currentWs)
  const invalid = requested.filter(s => !known.has(s))
  if (invalid.length === 0) return null
  const knownList = [...known].sort().map(p => `- ${p}`).join('\n')
  return `无法识别的 workspace：${invalid.join('、')}。`
    + `scope/scopes 只接受 workspace 绝对路径（记忆目录名不是合法值；当前项目缺省不用传）。\n`
    + (known.size > 0 ? `已知 workspace：\n${knownList}` : '当前记忆库还没有任何 workspace 层记忆。')
}

export interface ScopeHealthDeps {
  registry: TypeRegistry
}

/**
 * health / scan 执行器预读好的评分输入（tools/scope-preread.ts 产出）。评分只吃它，不碰 store、
 * 账本表、缓存表——两个工具用同一份预读函数，对同一作用域永远同分。
 */
export interface ScopePreread {
  /** 梦境状态只读一次，所有范围共用本次快照。 */
  dreamsState?: DreamsState
  dreamsConfig?: DreamsConfig
  /** 预读各作用域的全部状态（active / superseded / deleted，含 .archive/）记录，加上按 id 定位到的作用域外引用，按 id 索引：
   *  orphan 检测要分辨取代链引用，缓存过滤要核对跨作用域的记录是否存活。 */
  byId: ReadonlyMap<string, MemoryRecord>
  /** byId 里各记录实际读到的文件（绝对路径），评分不用，GUI 视图的「打开文件」用。 */
  filePaths: ReadonlyMap<string, string>
  /**
   * 一个作用域这次读到的副本（见 ScopeCopies；prereadScopes 用时现算，每个作用域只算一次）。byId 每个 id 只留一份，
   * 可能是别的作用域的同 id 副本；按作用域的计分、体检输入、视图从这里取（见 scopeView、copyAt）。
   */
  copiesIn: (scope: Scope) => ScopeCopies
  /** 一条记忆这次读到的全部副本（任何状态，同作用域的多份都在），加上按 id 定位到的作用域外引用。认建议忽略用（见 CopiesOf）。 */
  copiesOf: CopiesOf
  /** 待决账本（按 firstSeenAt 升序）。 */
  pending: readonly PendingDecision[]
  /** 语义扫描缓存，按缓存键索引。 */
  cache: ReadonlyMap<string, ScanCacheEntry>
  /** 读不出的记忆文件（解析失败的，加上断掉的链接、不是普通文件的），按读到它的作用域归档（键为 scopeCacheKey）。 */
  quarantined: ReadonlyMap<string, readonly QuarantineEntry[]>
  /** 本次读取的目录级说明（保留键、不可读目录、同 id 副本）。 */
  directoryNotes: readonly DirectoryNote[]
  /** 别的作用域里同 id 的 active 副本在用、因而没进 byId 的已删副本（每个 id 一份）；评分不用，GUI 的最近删除要列它。 */
  shadowedDeleted: readonly LocatedRecord[]
  /** 建议忽略表的全部记录：评分前据它剔除被忽略的发现（见 advice-ignores.ts）。 */
  ignores: readonly AdviceIgnore[]
  /** 体检记录表，键为范围键（checkupKey）：上次体检取它的完成记录。 */
  checkups: ReadonlyMap<string, CheckupRecord>
  /** 搁置表的全部记录（见 pending-holds.ts）：待处理据它藏起用户先放下的卡；评分只看其中的密钥误报，读不出的文件照旧扣分。 */
  holds: readonly PendingHold[]
  /** 这次没读全的作用域（键为 scopeCacheKey）：有读不出的文件、读不了的目录，或读取抛错（体检容忍时）。缺省都读全了。 */
  unreadScopes?: ReadonlySet<string>
}

/** 预读对一个作用域 S 读到的副本，取法同单查 S 时的预读（resolveLiveFirst，以 S 的路径为提示）。 */
export interface ScopeCopies {
  /** S 这次读到了（读取抛错、不在这次读取之列的没有读到）。 */
  isRead: boolean
  /** S 自己读到的记录，每个 id 一份（任何状态；同作用域多份取一份）。 */
  own: ReadonlyMap<string, LocatedRecord>
  /** S 的可见集合（项目是它自己加全局，全局只有全局）读到的记录，每个 id 一份。 */
  visible: ReadonlyMap<string, LocatedRecord>
}

export interface ScopeHealthResult {
  checkupDuty?: NonNullable<ReturnType<typeof dreamsScopeStatus>>['checkupDuty']
  dreamsCoverage?: NonNullable<ReturnType<typeof dreamsScopeStatus>>['dreamsCoverage']
  scope: Scope
  records: MemoryRecord[]
  health: HealthScore
  /** 上次体检（见 checkup-records.ts lastCheckupAt）；从没体检过为 null。 */
  lastCheckupAt: number | null
  /** 现在说健不健康看的内容检查覆盖（完成记录和最近一次结果里较新那次的，见 latestCoverage）；上一个发布版写的记录、从没体检过的没有。 */
  coverage?: CheckupCoverage
  /** 归入本作用域计分的 findings（规则层实时 + 语义层缓存过滤后，已剔除用户忽略的），供报告展示。 */
  ruleFindings: Finding[]
  semanticFindings: Finding[]
  /** 本作用域被用户忽略、因而没计分的建议（GUI 健康页「已忽略」、工具输出的条数）。 */
  ignored: IgnoredAdvice[]
  /** 超过衰退期未确认的记忆 id（条数即 health.freshness.staleCount），GUI 待处理的「很久没确认」用。 */
  staleIds: string[]
  /** 本作用域的全局提升候选数（全局恒 0）。 */
  promoteCandidates: number
}

/** 一个作用域看到的记录：每个 id 一份，和单查这个作用域时预读出的 byId、filePaths 一致（见 scopeView）。 */
export interface ScopeView {
  byId: ReadonlyMap<string, MemoryRecord>
  filePaths: ReadonlyMap<string, string>
}

/** 先查本作用域取的那份（own，取出值用 pick），没有再查全库折叠的那份（rest）；只读，不拷贝底下的 Map。 */
class OverlayMap<L, V> implements ReadonlyMap<string, V> {
  private readonly own: ReadonlyMap<string, L>
  private readonly pick: (l: L) => V
  private readonly rest: ReadonlyMap<string, V>

  constructor(own: ReadonlyMap<string, L>, pick: (l: L) => V, rest: ReadonlyMap<string, V>) {
    this.own = own
    this.pick = pick
    this.rest = rest
  }

  get(key: string): V | undefined {
    const l = this.own.get(key)
    return l !== undefined ? this.pick(l) : this.rest.get(key)
  }

  has(key: string): boolean {
    return this.own.has(key) || this.rest.has(key)
  }

  get size(): number {
    let n = this.own.size
    for (const key of this.rest.keys()) if (!this.own.has(key)) n++
    return n
  }

  * entries(): MapIterator<[string, V]> {
    for (const [key, l] of this.own) yield [key, this.pick(l)]
    for (const e of this.rest.entries()) if (!this.own.has(e[0])) yield e
  }

  * keys(): MapIterator<string> {
    for (const [key] of this.entries()) yield key
  }

  * values(): MapIterator<V> {
    for (const [, value] of this.entries()) yield value
  }

  forEach(fn: (value: V, key: string, map: ReadonlyMap<string, V>) => void): void {
    for (const [key, value] of this.entries()) fn(value, key, this)
  }

  [Symbol.iterator](): MapIterator<[string, V]> {
    return this.entries()
  }
}

/**
 * 作用域 S 的视图：可见集合每个 id 取的那份（ScopeCopies.visible，取法和单查 S 时的预读相同，全库体检和单查对 S 的看法因此一致）；
 * 可见集合里没有的 id（作用域外的引用、别的项目的记忆）退回全库折叠的 byId、filePaths。
 */
export function scopeView(data: Pick<ScopePreread, 'byId' | 'filePaths' | 'copiesIn'>, scope: Scope): ScopeView {
  const { visible } = data.copiesIn(scope)
  return {
    byId: new OverlayMap(visible, l => l.record, data.byId),
    filePaths: new OverlayMap(visible, l => l.filePath, data.filePaths),
  }
}

/**
 * 这个作用域这次读到的、这个 id 的那份（任何状态；同作用域多份取一份），按 id 定位到的作用域外引用正好记在这个作用域的也算。
 * 没有为 undefined。给带着作用域身份的条目认成员用。
 */
export function copyAt(data: Pick<ScopePreread, 'byId' | 'filePaths' | 'copiesIn'>, scope: Scope, id: string): { record: MemoryRecord; filePath: string } | undefined {
  const own = data.copiesIn(scope).own.get(id)
  if (own !== undefined) return { record: own.record, filePath: own.filePath }
  const r = data.byId.get(id)
  const at = r === undefined ? undefined : scopeOfMemory(r)
  return r !== undefined && at !== undefined && sameScope(at, scope) ? { record: r, filePath: data.filePaths.get(id)! } : undefined
}

/**
 * 按作用域健康评分的公共装配：health（单个作用域/体检表）与 scan（体检行）共用，
 * 保证两个工具对同一作用域永远算出同一个分数。
 *
 * 归属规则：
 * - 语义 findings（噪音与 conflict 同一谓词）计"全员存活且任一方属于本作用域"的条目：
 *   纯 global 的发现不算进 ws 分数（否则同一条 global 问题会在 N 个 workspace 重复扣分）；
 *   跨作用域的条目（如提升到 global 后 ws 残留旧条构成的冗余、global vs ws 冲突）归 ws——
 *   它污染的是该 ws 的会话，而全局语义扫描的输入是 global-only、看不到 ws 侧，
 *   若 ws 也不计就两边都失明；
 * - conflict 还须仍在待决账本里（按成员副本认，见 isConflictOpen：不看 baselineRef 措辞，别的项目同 id 的条目不算）——用户裁决 keep-both/dismiss 后双方记忆都在、
 *   缓存过滤不掉，不对账会出现"刚裁决完分数纹丝不动"的自相矛盾；
 * - 其余语义 findings 涉及的记忆在那次体检之后改过（updatedAt 晚于缓存时间，或指纹与体检时记下的不同）就不计。
 * 最后剔除用户确认过误报的密钥、用户忽略的建议（指纹仍对得上的），评分公式不动；新鲜度不可忽略。
 */
export function scoreScope(deps: ScopeHealthDeps, data: ScopePreread, scope: Scope, now: number): ScopeHealthResult {
  // 全程用本作用域的视图：同 id 在别的作用域也有一份时，评的是这个作用域自己那份
  const { byId } = scopeView(data, scope)
  const records = [...byId.values()].filter(r => r.status === 'active' && (scope.kind === 'global'
    ? r.scope === 'global'
    : r.scope === 'workspace' && r.workspacePath === scope.workspacePath))
  const liveIds = new Set(records.map(r => r.id))

  const ruleScan = runRuleScan(records, id => byId.get(id), now)
  ruleScan.push(...buildMalformedFindings(data.quarantined.get(scopeCacheKey(scope)) ?? []))

  const cached = data.cache.get(scopeCacheKey(scope))
  const isOpen = isConflictOpen(data.pending, scope, byId)
  const alive = (id: string) => byId.get(id)?.status === 'active'
  // 体检之后改过的记忆，缓存里关于它的结论（重复、放错层、表述不清）已不作数，下次体检再说；冲突走账本指纹，不在此列。
  // 手改文件不动 updatedAt，靠体检时记下的指纹认出；旧缓存没有指纹，只看 updatedAt
  const editedSinceScan = (id: string) => {
    const r = byId.get(id)
    if (cached === undefined || r === undefined) return false
    const scannedFingerprint = cached.fingerprints?.[id]
    return r.updatedAt > cached.scannedAt || (scannedFingerprint !== undefined && adviceFingerprint(r) !== scannedFingerprint)
  }
  const semanticScan = (cached?.findings ?? []).filter(f => {
    if (f.memoryIds.length === 0) return false
    // 对规则条的矛盾按它那一格的归属计（全局记忆对本项目指令文件的计进本项目），不看记忆在哪个作用域
    if (f.type === 'conflict' && f.baselineTarget !== undefined) {
      return f.memoryIds.every(alive) && verticalOwner(f.memoryScope!, f.baselineTarget.layer) === scopeKey(scope) && isOpen(f)
    }
    if (!f.memoryIds.every(alive) || !f.memoryIds.some(id => liveIds.has(id))) return false
    if (f.type === 'conflict') return isOpen(f)
    return !f.memoryIds.some(editedSinceScan)
  })
  // 记了误报的密钥不算（红线随之解除），也不进「不再提醒」列表：误报没有恢复入口
  const rule = applyIgnores(dropMisreportedSecrets(ruleScan, data.holds, id => byId.get(id)), data.ignores, data.copiesOf)
  const semantic = applyIgnores(semanticScan, data.ignores, data.copiesOf)
  const ruleFindings = rule.kept
  const semanticFindings = semantic.kept

  const freshness = records.flatMap(r => {
    const decayDays = deps.registry.get(r.type).decayDays
    return decayDays === null ? [] : [{ id: r.id, ratio: (now - r.lastConfirmedAt) / (decayDays * DAY) }]
  })
  const freshnessRatios = freshness.map(f => f.ratio)

  const health = computeHealth({
    totalMemories: records.length, ruleFindings, semanticFindings, freshnessRatios,
    scopeKind: scope.kind,
  })
  const coverage = latestCoverage(data.checkups.get(checkupKey(scope)))
  return {
    scope, records, health,
    ...(data.dreamsState === undefined ? {} : dreamsScopeStatus(data.dreamsState, scope, data.dreamsConfig ?? DREAMS_DEFAULTS, now)),
    lastCheckupAt: lastCheckupAt(data.checkups.get(checkupKey(scope)), cached),
    ...(coverage !== undefined ? { coverage } : {}),
    ruleFindings, semanticFindings,
    ignored: [...rule.ignored, ...semantic.ignored],
    // 与 computeHealth 的 staleCount 同一判据（ratio > 1）
    staleIds: freshness.filter(f => f.ratio > 1).map(f => f.id),
    promoteCandidates: scope.kind === 'workspace' ? records.filter(r => r.globalCandidate).length : 0,
  }
}

/** 语义缓存里记下的记忆指纹：各发现涉及、此刻读得到的记忆，按 id（见 ScanCacheEntry.fingerprints）。 */
export function findingFingerprints(findings: readonly Finding[], byId: ReadonlyMap<string, MemoryRecord>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of new Set(findings.flatMap(f => f.memoryIds))) {
    const r = byId.get(id)
    if (r !== undefined) out[id] = adviceFingerprint(r)
  }
  return out
}

/**
 * 跨作用域冲突聚合：待决账本里 global 记忆 + workspace 记忆配对的条目，按 global id 分组，
 * 命中 ≥2 个不同 workspace 的说明该全局规则被多数项目反对，优先裁定。
 * memory_scan 体检与 memory_health 体检共用，两个工具对同一账本永远给出同一结果。
 * 认得出成员副本的条目，全局方、项目方和项目路径取条目记下的作用域，成员按那个作用域这次读到的那份认（copyAt）：
 * 全库预读每个 id 只留一份，可能是别的项目的同 id 副本，按它认会把两个项目算成一个。成员所在的作用域这次没读全
 * （没读、读取出错、目录读不了，或有读不出的文件）时缺的那份可能就在里面，退回按 id 认。缺作用域、作用域坏了的条目按 byId 里那一份认。
 */
export function crossScopeConflicts(
  data: Pick<ScopePreread, 'byId' | 'filePaths' | 'copiesIn' | 'pending' | 'quarantined' | 'unreadScopes'>,
): Array<{ globalId: string; workspaces: string[]; decisionIds: string[] }> {
  const isReadComplete = (scope: Scope) => {
    const key = scopeCacheKey(scope)
    return data.copiesIn(scope).isRead && !(data.unreadScopes?.has(key) ?? false) && (data.quarantined.get(key) ?? []).length === 0
  }
  const isMemberRead = (m: { memoryId: string; scope: Scope }) =>
    isReadComplete(m.scope) ? copyAt(data, m.scope, m.memoryId) !== undefined : data.byId.has(m.memoryId)
  const byGlobalId = new Map<string, { workspaces: Set<string>; decisionIds: string[] }>()
  for (const e of data.pending) {
    const copies = entryCopies(e)
    const sides: Array<{ memoryId: string; scope: Scope | undefined }> = copies.kind === 'copies'
      ? copies.members.filter(isMemberRead).map(m => ({ memoryId: m.memoryId, scope: m.scope }))
      : e.memoryIds.flatMap(id => {
        const r = data.byId.get(id)
        return r === undefined ? [] : [{ memoryId: id, scope: scopeOfMemory(r) }]
      })
    const globalSide = sides.find(s => s.scope?.kind === 'global')
    const wsPath = sides.map(s => (s.scope?.kind === 'workspace' ? s.scope.workspacePath : undefined)).find(p => p !== undefined)
    if (!globalSide || wsPath === undefined) continue
    const entry = byGlobalId.get(globalSide.memoryId) ?? { workspaces: new Set<string>(), decisionIds: [] }
    entry.workspaces.add(wsPath)
    entry.decisionIds.push(e.id)
    byGlobalId.set(globalSide.memoryId, entry)
  }
  return [...byGlobalId.entries()]
    .filter(([, v]) => v.workspaces.size >= 2)
    .map(([globalId, v]) => ({ globalId, workspaces: [...v.workspaces].sort(), decisionIds: v.decisionIds }))
}

/** 体检表"主要问题"列：非零的问题类计数按 FINDING_TYPES 顺序，超期计数殿后，没有记忆的作用域显示破折号。 */
export function issueSummary(result: ScopeHealthResult): string {
  const parts = FINDING_TYPES
    .map(t => [t, result.health.counts[t]] as const)
    .filter(([, n]) => n > 0)
    .map(([t, n]) => `${t} ${n}`)
  if (result.health.freshness.staleCount > 0) parts.push(`超期 ${result.health.freshness.staleCount}`)
  return parts.length > 0 ? parts.join('、') : '—'
}

/** 工具输出里「已忽略」那一行（health、scan 共用）：告诉 agent 这些是用户有意保留的，不要主动去改。 */
export function ignoredNote(count: number): string | undefined {
  return count > 0 ? `已忽略 ${count} 条（用户可在记忆页「待处理」视图的「不再提醒」里恢复）` : undefined
}

/** 覆盖停下的原因（还有没查到的时候说）。 */
const COVERAGE_STOP_TEXT: Record<CheckupCoverage['stopped'], string | undefined> = {
  'done': undefined,
  'cap': '到了这次体检的 token 上限，下次接着查',
  'batch-failed': '有一批没查成，下次再查',
  'model-unavailable': '模型用不了，下次再查',
  'not-reached': '这次没轮到，下次再查',
}

/** 本地日期（YYYY-MM-DD），和界面写日期同一个口径。 */
function localDay(ms: number): string {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 内容检查覆盖的一句话（memory_scan、memory_health 的返回文字共用）：共几条（项目写明含全局几条）、这次查了几条；
 * 没查到的分三种说（库读不了时统称「还没查」），有最久一次检查的时间就写；指令文件取不到或被截断、范围没读全、停下的原因也写上。
 * isLastCheckup：这次没跑内容检查、说的是上次体检的覆盖，开头写明「上次体检」，不说「这次查了」，不写停下的原因。
 */
export function coverageText(c: CheckupCoverage, opts: { isLastCheckup?: boolean } = {}): string {
  const total = c.globalTotal !== undefined ? `${c.total} 条（含全局 ${c.globalTotal} 条）` : `${c.total} 条`
  const parts = [opts.isLastCheckup === true ? `上次体检的内容检查共 ${total}，查了 ${c.checkedNow} 条` : `内容检查共 ${total}，这次查了 ${c.checkedNow} 条`]
  if (uncheckedCount(c) > 0) {
    parts.push(c.isHistoryUnknown === true
      ? `还没查 ${c.never} 条`
      : [
          ...(c.never > 0 ? [`从没查过 ${c.never} 条`] : []),
          ...(c.changed > 0 ? [`改过还没重查 ${c.changed} 条`] : []),
          ...(c.awaiting > 0 ? [`等着重查 ${c.awaiting} 条`] : []),
        ].join('、'))
    const stop = opts.isLastCheckup === true ? undefined : COVERAGE_STOP_TEXT[c.stopped]
    if (stop !== undefined) parts.push(stop)
  }
  // 待比只在多批轮里有；不管这次发了几批都写，比完了不提
  if (c.pairs !== undefined && c.pairs.pending > 0) parts.push(`相关记忆的组合还有 ${c.pairs.pending} 组没比（共 ${c.pairs.total} 组），下次体检接着比`)
  if (c.oldestCheckedAt !== null) parts.push(`最久一次检查在 ${localDay(c.oldestCheckedAt)}`)
  if (c.baseline === 'unavailable') parts.push('指令文件取不到，没对照')
  if (c.baseline === 'truncated') parts.push('指令文件未读全或规则超过发送上限，只对照了其中一部分')
  if (!c.isReadComplete) parts.push('有记忆文件读不出或目录读不了，这个范围没读全')
  return parts.join('；')
}

/** 覆盖不全时给的建议（memory_health）：没覆盖全的原因，建议再体检一次。全覆盖时为 undefined。 */
export function coverageAdvice(c: CheckupCoverage): string | undefined {
  if (isFullyCovered(c)) return undefined
  const unchecked = uncheckedCount(c)
  return unchecked > 0
    ? `上次体检的内容检查没覆盖全（${unchecked} 条还没查），建议再运行一次 memory_scan`
    : '上次体检的内容检查没覆盖全（指令文件没对照全或范围没读全），建议处理后再运行一次 memory_scan'
}

/** 体检行里 scan 与 health 共有的字段。scan 另加 issues；health 另加上次体检、promoteCandidates。 */
export function checkupRowBase(result: ScopeHealthResult): {
  checkupDuty?: ScopeHealthResult['checkupDuty']
  dreamsCoverage?: ScopeHealthResult['dreamsCoverage']
  layer: 'workspace' | 'global'
  workspacePath?: string
  totalMemories: number
  score: number
  tier: 'green' | 'amber' | 'red'
  gate: { secret: boolean }
  issueSummary: string
  /** 用户忽略、没计分的建议条数。 */
  ignoredCount: number
  /** 上次体检的内容检查覆盖；上一个发布版写的、从没体检过的没有。 */
  coverage?: CheckupCoverage
} {
  return {
    ...(result.coverage !== undefined ? { coverage: result.coverage } : {}),
    layer: result.scope.kind,
    ...(result.checkupDuty === undefined ? {} : { checkupDuty: result.checkupDuty, dreamsCoverage: result.dreamsCoverage }),
    ...(result.scope.kind === 'workspace' ? { workspacePath: result.scope.workspacePath } : {}),
    totalMemories: result.records.length,
    score: Math.round(result.health.score * 100) / 100,
    tier: result.health.tier,
    gate: result.health.gate,
    issueSummary: issueSummary(result),
    ignoredCount: result.ignored.length,
  }
}
