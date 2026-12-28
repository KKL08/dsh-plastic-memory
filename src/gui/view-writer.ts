import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { WorkspaceProject, WorkspaceProjects } from '../capabilities/workspace-projects.ts'
import type { MemoryStore, MemoryLogger } from '../store.ts'
import type { CheckedGet, CheckedList, KvTable } from '../kv-table.ts'
import type { DreamSnapshots } from '../governance/dream-snapshots.ts'
import type { RootLock } from '../root-lock.ts'
import { isWorkspaceGone, type ProjectGoneCheck } from '../storage/project-folder.ts'
import { renameFile } from '../rename-file.ts'
import { byPosition, isIncompleteNote, type LocatedRecord } from '../storage/table.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import { isModelChange } from '../governance/undo-rules.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import { kindOf, type MemorySnapshot, type PendingDecision, type PendingKind, type ScanCacheEntry } from '../governance/schema.ts'
import { staleIgnores, type AdviceIgnoreStore } from '../governance/advice-ignores.ts'
import { lastCheckupAt, type CheckupRecordStore } from '../governance/checkup-records.ts'
import type { PendingHoldStore } from '../governance/pending-holds.ts'
import type { AutoCheckupSettingStore } from '../governance/auto-checkups.ts'
import type { ModelSelectionStore } from '../governance/background-llm.ts'
import { checkupScanWorkspaces, checkupWorkspaces, listingNotes, prereadScopes } from '../tools/scope-preread.ts'
import { liveMemories, projectSwitchOffers } from '../tools/project-switch.ts'
import { scheduledScopes } from '../governance/scope-health.ts'
import {
  GUI_CHECKUP_VIEW_FILE, GUI_PROJECTS_VIEW_FILE, GUI_SESSION_WORKSPACE_MAP_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, GUI_WORKSPACE_MAP_FILE, SCOPE_KEYS, checkupKey, sessionViewFile, sessionWorkspaceMapViewSchema, workspaceMapViewSchema,
  type CheckupView, type GlobalViewName, type SessionView, type SessionWorkspaceMapView, type WorkspaceMapView,
} from './contract.ts'
import { projectNames } from './project-names.ts'
import { GLOBAL_VIEW_NAMES, buildCheckupView, buildGlobalViews, copyKey, type GlobalViews } from './views.ts'
import { scopeCacheKey, scopeOfLedger, scopeOfMemory, type Scope } from '../scope.ts'
import { isCopyOf } from '../tools/workspace-gate.ts'
import { readCheckupDuties, DREAMS_DEFAULTS, type DreamsConfig } from '../governance/dreams-gate.ts'
import type { DreamsStore } from '../governance/dreams-records.ts'

/** 卡片成员按账本记下的「作用域 + id」显示的种类（views.ts 的 memberCopies、跨项目重复）：预读之外补读它们的成员。 */
const MEMBER_CARD_KINDS: readonly PendingKind[] = ['conflict', 'missed-change', 'premise-changed', 'exception', 'cross-duplicate', 'rule-conflict', 'rule-exception', 'important-pending', 'global-default']

export interface ViewSourceDeps {
  dreams?: Pick<DreamsStore, 'read'>
  dreamsConfig?: () => DreamsConfig
  store: MemoryStore
  decisions: PendingDecisionsStore
  cache: KvTable<ScanCacheEntry>
  /** 快照表：模型改写、替代的改前那份从这里取；缺省不列 modelChanges。 */
  snapshots?: Pick<SnapshotStore, 'get'>
  /** 建议忽略表；缺省按没有忽略算、不做清理。 */
  ignores?: AdviceIgnoreStore
  /** 体检记录表：健康视图的上次体检取它的完成记录；缺省按没有完成记录算、不做清理。 */
  checkups?: CheckupRecordStore
  /** 搁置表：待处理藏起用户先放下的卡；缺省按没有搁置算。 */
  holds?: Pick<PendingHoldStore, 'list'>
  /** 自动体检设置表：项目真正删掉了，它的设置在这里清掉；缺省不做清理。 */
  autoCheckups?: AutoCheckupSettingStore
  /** 项目是不是真的删掉了：按它清体检记录和自动体检设置。缺省不看工作区对照。 */
  isProjectGone?: ProjectGoneCheck
  /** 工作区各用哪份项目记忆：待处理按它出工作区卡，项目名按它取工作区的标题；缺省不出卡、写文件夹名。 */
  workspaceProjects?: Pick<WorkspaceProjects, 'listChecked' | 'isFromFolder'>
  registry: TypeRegistry
  memoryRoot: string
  now?: () => number
  /** 体检开关（用时读配置）；缺省视为开启。 */
  isGovernanceEnabled?: () => boolean
  /** 插件本次加载的时刻，写进健康视图（契约 bootedAt）。 */
  bootedAt?: number
  /** 清理忽略表出错时记一条；缺省 console。 */
  log?: MemoryLogger
  /** 本进程正在给哪些条目生成处理建议（体检之后的后续段），收集时现读；缺省没有。 */
  generatingSuggestions?: () => ReadonlySet<string>
  /** 保留期（毫秒），收集时现取：最近删除和模型改动按它截止（接线层按配置项 retention.days 给）；缺省 RETENTION_MS。 */
  retentionMs?: () => number
  /** 记忆梦境的运行前快照：哪些运行所在的那一串已还原（它们的稿不进待处理）。缺省按都没还原。 */
  dreamSnapshots?: Pick<DreamSnapshots, 'runChains'>
  /** 用户的家目录：同名项目写上级目录时写成 ~，不带出用户名。缺省照写。 */
  homeDir?: string
}

/** 上一次生成视图时停手的说明：每次重写视图都会走到清理，和上次一样就不再记日志。 */
const lastHeld = new WeakMap<MemoryStore, string>()

/**
 * 预读 → 四个全局视图。读 global + 全部 workspace 目录（含 .archive/；只剩归档的项目也读，最近删除要用），
 * 健康只列 global + 体检清单，与 memory_health 体检同一批作用域、同一个预读函数。
 * 顺带是建议忽略表的清理点：读的是全部作用域，引用的记忆已不在用（删除、归档、彻底删除）或内容变了的记录在这里删掉；
 * 也是体检记录表、自动体检设置表的清理点：项目真正删掉了（记忆根下没有它的目录，项目文件夹本身也不在了，也没有工作区对照占着它），它的记录和设置在这里删掉。
 * 取清单的那一次没把记忆根看全（有核实不了的链接、读不了或缺标记的目录）时，这几样都先留着，记一条日志。
 * 还没有自己记忆的项目（记忆根下没有目录、项目文件夹还在）不算，单独设的自动体检留着，有了记忆就照它体检。
 */
export async function collectGlobalViews(deps: ViewSourceDeps): Promise<GlobalViews> {
  const now = deps.now?.() ?? Date.now()
  const log = deps.log ?? console
  const listing = await deps.store.listWorkspaceDirs()
  const ws = (workspacePath: string): Scope => ({ kind: 'workspace', workspacePath })
  const readScopes: Scope[] = [{ kind: 'global' }, ...[...new Set(listing.entries.map(e => e.workspacePath))].sort().map(ws)]
  const healthScopes: Scope[] = [{ kind: 'global' }, ...checkupWorkspaces(listing).map(ws)]
  // 账本只读这一次：未结清和已结清的条目连同读没读全一起读出，预读也用这份。读取出错时其余视图照常生成，
  // 待处理按空条目、读不全写出，不沿用旧视图「读全了」的结论
  let ledger: { entries: PendingDecision[]; isComplete: boolean }
  let isLedgerThrown = false
  try {
    ledger = await deps.decisions.listAllChecked()
  } catch (err) {
    log.warn('[plastic-memory] 待决账本读取失败，待处理视图按读不全写出，健康视图这一轮不重写', err)
    ledger = { entries: [], isComplete: false }
    isLedgerThrown = true
  }
  const open = ledger.entries.filter(e => e.settled === undefined).sort((a, b) => a.firstSeenAt - b.firstSeenAt)
  const settled = ledger.entries.filter(e => e.settled !== undefined).sort((a, b) => a.settled!.at - b.settled!.at)
  const data = await prereadScopes(deps, readScopes, undefined, { openDecisions: open })
  let modelChangeSnapshots: Map<string, MemorySnapshot> | undefined
  if (deps.snapshots !== undefined) {
    modelChangeSnapshots = new Map()
    for (const id of new Set(settled.filter(isModelChange).map(e => e.settled?.snapshotId))) {
      const snap = id === undefined ? undefined : await deps.snapshots.get(id)
      if (snap !== undefined) modelChangeSnapshots.set(snap.id, snap)
    }
  }
  // 条目所在作用域的那一份（与对它动手的命令定位同一份）：预读每个 id 只留一份，同 id 在别的作用域也有时可能是那份。
  // 提升候选取条目所在的项目，模型改写、替代取改前那份的作用域
  const entryCopies = new Map<string, LocatedRecord>()
  const readCopy = async (entryId: string, memoryId: string, at: Scope) => {
    const r = data.byId.get(memoryId)
    if (r !== undefined && isCopyOf(r, at)) return
    const hit = await deps.store.locate(memoryId, at)
    // 按位置归一（同撤销与提升命令读到的）：.archive/ 里仍写着 active 的算已删
    if (hit !== undefined && isCopyOf(hit.record, at)) entryCopies.set(entryId, { record: byPosition(hit), filePath: hit.filePath, dir: hit.dir })
  }
  for (const e of open) {
    const label = e.workspaces?.[0]
    const own = label === undefined ? undefined : scopeOfLedger(label)
    if (kindOf(e) === 'promote-candidate' && own?.kind === 'workspace' && data.byId.has(e.memoryIds[0] ?? '')) await readCopy(e.id, e.memoryIds[0]!, own)
  }
  // 跨项目重复、冲突、漏记的变化、依据已变、例外提示的各成员同理：各取它记下的那个作用域里的那一份（预读每个 id 只留一份，可能是别处同 id 的副本）
  const memberCopies = new Map<string, LocatedRecord>()
  for (const e of open.filter(e => MEMBER_CARD_KINDS.includes(kindOf(e)))) {
    for (const [i, memoryId] of e.memoryIds.entries()) {
      const label = e.workspaces?.[i]
      const at = label === undefined ? undefined : scopeOfLedger(label)
      const r = data.byId.get(memoryId)
      if (at === undefined || (r !== undefined && isCopyOf(r, at)) || memberCopies.has(copyKey(at, memoryId))) continue
      const hit = await deps.store.locate(memoryId, at)
      if (hit !== undefined && isCopyOf(hit.record, at)) memberCopies.set(copyKey(at, memoryId), { record: byPosition(hit), filePath: hit.filePath, dir: hit.dir })
    }
  }
  for (const e of settled.filter(isModelChange)) {
    const memoryId = e.memoryIds[0] ?? ''
    const before = modelChangeSnapshots?.get(e.settled?.snapshotId ?? '')?.data.find(r => r.id === memoryId)
    const at = before === undefined ? undefined : scopeOfMemory(before)
    if (at !== undefined) await readCopy(e.id, memoryId, at)
  }
  const notes = listingNotes(listing, { includeEmpty: false })
  // 取清单的那一次没把记忆根看全时，项目可能只是没认出来，不按「目录不在了」清它的体检记录和自动体检设置
  const isRootSeen = listing.isRootSeen === true
  const present = new Set([...listing.entries, ...(listing.unreadable ?? [])].map(e => e.workspacePath))
  const heldProjects = new Set<string>()
  const isGone = async (workspacePath: string) => {
    if (!(await (deps.isProjectGone ?? isWorkspaceGone)(present, workspacePath))) return false
    if (!isRootSeen) heldProjects.add(workspacePath)
    return isRootSeen
  }
  try {
    await deps.checkups?.removeMissingWorkspaces(isGone)
  } catch (err) {
    log.warn('[plastic-memory] 体检记录表清理失败，下次生成视图再试', err)
  }
  try {
    await deps.autoCheckups?.removeMissingWorkspaces(isGone)
  } catch (err) {
    log.warn('[plastic-memory] 自动体检设置表清理失败，下次生成视图再试', err)
  }
  const held = heldProjects.size === 0 ? [] : [`记忆根下有核实不了的目录或链接，清单里没有的 ${heldProjects.size} 个项目的体检记录、自动体检设置先留着`]
  if (deps.ignores !== undefined) {
    // 有读不出的文件或目录、记忆根没看全时，记下的那份可能就在没读到的地方，这次一条都不清
    const isComplete = isRootSeen && readScopes.every(s => (data.quarantined.get(scopeCacheKey(s)) ?? []).length === 0)
      && !data.directoryNotes.some(isIncompleteNote)
    if (!isComplete) {
      const count = staleIgnores(data.ignores, data.copiesOf, { isComplete: true, before: now }).length
      if (count > 0) held.push(`记忆没读全，${count} 条对不上记忆的建议忽略先留着`)
    }
    // 清理是顺带的：出错只记日志，不挡视图写出（没清掉的记录指纹对不上，本来就不起作用）
    try {
      await deps.ignores.remove(staleIgnores(data.ignores, data.copiesOf, { isComplete, before: now }))
    } catch (err) {
      log.warn('[plastic-memory] 建议忽略表清理失败，下次生成视图再试', err)
    }
  }
  if (held.join() !== (lastHeld.get(deps.store) ?? '')) for (const text of held) log.warn(`[plastic-memory] ${text}`)
  lastHeld.set(deps.store, held.join())
  const restoredRuns = new Set([...(await deps.dreamSnapshots?.runChains() ?? [])].flatMap(([runId, c]) => (c.restoredAt !== undefined ? [runId] : [])))
  // 列工作区要问宿主：出错只记日志，这一次不出工作区卡、项目名写文件夹名，不挡视图写出
  let workspaces: WorkspaceProject[] | undefined
  // 有对照读不出时说不准哪份没人在用：这次不出切换卡，项目名照列得出的写
  let isListComplete = false
  try {
    const listed = await deps.workspaceProjects?.listChecked()
    workspaces = listed?.workspaces
    isListComplete = listed?.isComplete ?? false
  } catch (err) {
    log.warn('[plastic-memory] 列不出宿主的工作区，这次的视图不带工作区卡和工作区标题', err)
  }
  const memories = new Map(listing.entries.map(({ workspacePath }) => [workspacePath, liveMemories(workspacePath, data.copiesIn(ws(workspacePath)).own.values())]))
  const projectSwitches = deps.workspaceProjects === undefined || workspaces === undefined || !isListComplete ? [] : projectSwitchOffers(deps.workspaceProjects, workspaces, memories)
  const views = buildGlobalViews({
    now, memoryRoot: deps.memoryRoot, registry: deps.registry, data, readScopes, healthScopes, open, settled,
    listingNotes: notes,
    governanceEnabled: deps.isGovernanceEnabled?.() ?? true,
    ...(deps.bootedAt !== undefined ? { bootedAt: deps.bootedAt } : {}),
    ...(modelChangeSnapshots !== undefined ? { modelChangeSnapshots } : {}),
    entryCopies,
    memberCopies,
    ...(deps.generatingSuggestions !== undefined ? { generatingSuggestions: deps.generatingSuggestions() } : {}),
    ...(deps.retentionMs !== undefined ? { retentionMs: deps.retentionMs() } : {}),
    ...(ledger.isComplete ? {} : { isLedgerIncomplete: true }),
    ...(restoredRuns.size > 0 ? { restoredRuns } : {}),
    projectSwitches,
    projectNames: await projectNames(workspaces, memories, deps.homeDir),
  })
  // 空账本进评分会把没处理的冲突当成已解决：这一轮的健康视图不写盘（见 ViewWriter.writeGlobal）
  return isLedgerThrown ? { ...views, isHealthWithheld: true } : views
}

export interface CheckupSourceDeps {
  dreams?: Pick<DreamsStore, 'read'>
  dreamsConfig?: () => DreamsConfig
  /** 运行前快照的开关（用时读配置 brewingDreams.restoreSnapshots）；缺省视为开着。 */
  isRestoreSnapshotsOn?: () => boolean
  store: Pick<MemoryStore, 'listWorkspaceDirs'>
  checkups: Pick<CheckupRecordStore, 'listChecked' | 'getChecked' | 'claimOf'>
  autoCheckups: Pick<AutoCheckupSettingStore, 'listChecked' | 'getChecked'>
  /** 后台模型的选择表：体检视图写出自动体检、梦境选的模型；缺省当没选。 */
  selections?: Pick<ModelSelectionStore, 'read'>
  /** 语义缓存：还没有完成记录（升级前体检过）的范围，上次体检暂取缓存的时间。 */
  cache: KvTable<ScanCacheEntry>
  /** 体检开关（用时读配置）；缺省视为开启。 */
  isGovernanceEnabled?: () => boolean
  now?: () => number
}

/**
 * 一张小侧表里这几个键的值。整张表读全了就用那一次；没读全时漏掉的各再读一次，读到的补上，还读不出的连同原因记进 unread：
 * 它们有没有值不知道，不能当成没有。
 */
async function readKeys<T>(
  table: { getChecked(key: string): Promise<CheckedGet<T>> }, listed: CheckedList<T>, keys: readonly string[],
): Promise<{ values: Map<string, T>; unread: Map<string, 'read-failed' | 'corrupt'> }> {
  const values = new Map(listed.entries)
  const unread = new Map<string, 'read-failed' | 'corrupt'>()
  if (listed.isComplete) return { values, unread }
  for (const key of keys) {
    if (values.has(key)) continue
    const got = await table.getChecked(key)
    if (!got.isReadable) unread.set(key, got.reason)
    else if (got.value !== undefined) values.set(key, got.value)
  }
  return { values, unread }
}

/**
 * 体检视图：只读目录清单、两张小侧表、各范围的认领文件和缓存的时间，不读记忆文件，调度器每次检查都可以读。
 * 列目录里的全部项目（同全局视图的读取范围）和记忆目录列不出的项目，加上还没有自己记忆、单独设了自动体检、记忆梦境或回看补记的项目（菜单才显示得出它的设置）；
 * 可不可体检同体检的口径（checkupScanWorkspaces）：列不出的项目不当成没有记忆，其余体检清单之外的标成不可体检。
 * 自己的设置读不出（可能设的是仅手动）、体检记录读取失败（可能刚体检过）的范围算不到期，别的范围照常；
 * 体检记录解析不了的当没体检过：内容已经坏了，体检做完会写一份新的。
 */
export async function collectCheckupView(deps: CheckupSourceDeps): Promise<CheckupView> {
  const now = deps.now?.() ?? Date.now()
  const listing = await deps.store.listWorkspaceDirs()
  const checkable = new Set(checkupScanWorkspaces(listing))
  const [listedSettings, listedRecords, checkup, dreamsModel, dreamsState] = await Promise.all([
    deps.autoCheckups.listChecked(), deps.checkups.listChecked(), deps.selections?.read('checkup') ?? null,
    deps.selections?.read('dreams') ?? null, deps.dreams === undefined ? undefined : readCheckupDuties(deps.dreams),
  ])
  // 单独设了记忆梦境或回看补记的项目也列上（还没有记忆时界面才看得到它的开关）
  const dreamsKeys = dreamsState === undefined ? [] : [...dreamsState.settings.keys(), ...(dreamsState.reviewSettings?.keys() ?? [])]
  const scopes = scheduledScopes([...listing.entries.map(e => e.workspacePath), ...checkable], [...listedSettings.entries.map(([key]) => key), ...dreamsKeys])
  const keys = [SCOPE_KEYS.all, ...scopes.map(checkupKey)]
  const own = await readKeys(deps.autoCheckups, listedSettings, keys)
  const settings = new Map([...own.values].map(([key, s]) => [key, s.frequency]))
  const { values: byKey, unread: unreadRecords } = await readKeys(deps.checkups, listedRecords, keys)
  const last = new Map<Scope, number | null>()
  const claims = new Map<Scope, Awaited<ReturnType<CheckupRecordStore['claimOf']>>>()
  for (const scope of scopes) {
    const record = byKey.get(checkupKey(scope))
    last.set(scope, lastCheckupAt(record, record?.completed === undefined ? await deps.cache.get(scopeCacheKey(scope)) : undefined))
    claims.set(scope, await deps.checkups.claimOf(scope))
  }
  const dreams = dreamsState === undefined ? {} : { dreamsState, dreamsConfig: deps.dreamsConfig?.() ?? DREAMS_DEFAULTS, restoreSnapshots: deps.isRestoreSnapshotsOn?.() ?? true }
  return buildCheckupView({
    ...dreams,
    now, governanceEnabled: deps.isGovernanceEnabled?.() ?? true, settings, scopes,
    isCheckable: scope => scope.kind === 'global' || checkable.has(scope.workspacePath),
    lastCheckupAt: scope => last.get(scope) ?? null, claim: scope => claims.get(scope), record: scope => byKey.get(checkupKey(scope)),
    isDueUnknown: scope => own.unread.has(checkupKey(scope)) || unreadRecords.get(checkupKey(scope)) === 'read-failed',
    // 扩查一项照旧写 null：上一个发布版的进程读同一份视图，要求它在（contract.ts checkupViewSchema）
    allRecord: byKey.get(SCOPE_KEYS.all), selections: { checkup, expansion: null, dreams: dreamsModel },
  })
}

/**
 * 视图写入器：把视图写成 `<memoryRoot>/.state/gui/*.json`（tmp + rename 原子替换）。
 * 节流：同一 tick 内的多次请求合并成一次收集、每个受影响的文件只写一遍；写入串行，进行中再来的请求排到下一轮。
 * 同一个文件两次替换至少隔开 VIEW_REPLACE_GAP_MS：宿主的文件观察对同一文件约 50ms 内的变更只通知第一次，
 * 紧挨着的第二次替换会被漏掉，浏览器半侧就停在上一版，直到下一次变化或刷新。上次替换取本进程记的和盘上的修改时刻中晚的，
 * 别的进程刚替换过（几个进程同时删记忆、各自重写视图）也隔开。
 * 几个进程（桌面版与 `dsh web`）同开时：全局视图和体检视图替换前比生成时刻，早收集的不盖晚收集的（见 writeText）；
 * 归属对照每次等完替换间隔、写前重读磁盘再合并。读盘、比较到 rename 整段在记忆根写锁内，别的进程的替换插不进中间。
 * 视图是派生缓存，写失败只记日志，不影响触发它的操作。
 * 卸载（dispose）后不再写：之后的请求直接返回，排队未开始的丢弃，进行中的那次写完才返回。
 */
/** 同一视图文件两次替换的最小间隔（ms）。宿主节流窗口约 50ms，文件事件送达还有抖动：实测隔 100ms 仍偶有漏推，150ms 不再漏。 */
export const VIEW_REPLACE_GAP_MS = 150

/** 没注入写锁时：替换不另拿锁。 */
const NO_ROOT_LOCK: RootLock = { run: fn => fn() }

/** 一份归属对照在写入器里的状态：待写的条目，和怎么从视图取出、包回条目。 */
interface AttributionMap {
  readonly file: string
  /** 视图里的条目（原始 cwd 或对话 id → 项目）；形状不对为 undefined。 */
  readonly entriesOf: (json: unknown) => Record<string, string> | undefined
  readonly viewOf: (entries: Record<string, string>) => WorkspaceMapView | SessionWorkspaceMapView
  /** 待写进对照的条目。 */
  readonly queued: Map<string, string>
  /** 待写的整体改动：盘上认前一个项目的条目改认后一个（给了 keys 的只改这些条目），按先后做，做完再合并 queued。 */
  readonly replacements: Array<readonly [from: string, to: string, keys?: ReadonlySet<string>]>
  /** 最近一次落盘或读到的条目，只用来跳过和它一样的请求；写时总是重读磁盘再合并。 */
  known: Record<string, string> | undefined
}

export class ViewWriter {
  private readonly dir: string
  private readonly queued = new Set<GlobalViewName>()
  private readonly sessions = new Map<string, SessionView>()
  private readonly byCwd: AttributionMap = {
    file: GUI_WORKSPACE_MAP_FILE, queued: new Map(), replacements: [], known: undefined,
    entriesOf: json => workspaceMapViewSchema.pick({ cwds: true }).safeParse(json).data?.cwds,
    viewOf: cwds => ({ version: GUI_VIEW_VERSION, cwds }),
  }
  private readonly bySession: AttributionMap = {
    file: GUI_SESSION_WORKSPACE_MAP_FILE, queued: new Map(), replacements: [], known: undefined,
    entriesOf: json => sessionWorkspaceMapViewSchema.pick({ sessions: true }).safeParse(json).data?.sessions,
    viewOf: sessions => ({ version: GUI_VIEW_VERSION, sessions }),
  }
  private scheduled: Promise<void> | undefined
  private tail: Promise<void> = Promise.resolve()
  private disposed = false
  private readonly log: MemoryLogger
  private readonly collect: () => Promise<GlobalViews>
  private readonly collectCheckups: (() => Promise<CheckupView>) | undefined
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly lock: RootLock
  /** 每个视图文件上次替换的时刻。 */
  private readonly replacedAt = new Map<string, number>()

  /**
   * collectCheckups：体检视图的收集；缺省不写体检视图。
   * lock：记忆根写锁，每次替换从读盘到 rename 在锁内；接线层注入插件实例的那一把。缺省不拿锁。
   */
  constructor(opts: {
    memoryRoot: string
    collect: () => Promise<GlobalViews>
    collectCheckups?: () => Promise<CheckupView>
    log?: MemoryLogger
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    lock?: RootLock
  }) {
    this.dir = join(opts.memoryRoot, GUI_VIEW_DIR)
    this.log = opts.log ?? console
    this.collect = opts.collect
    this.collectCheckups = opts.collectCheckups
    this.now = opts.now ?? Date.now
    this.sleep = opts.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)))
    this.lock = opts.lock ?? NO_ROOT_LOCK
  }

  /** 只重写体检视图（设置改了、调度检查时）：不等节流，排在进行中的写入之后；内容和磁盘上的一样就不写。 */
  requestCheckups(): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.enqueue(() => this.writeCheckups())
  }

  /** 请求重写这些全局视图（缺省四个都写；写健康视图时体检视图跟着重写）。 */
  request(views: readonly GlobalViewName[] = GLOBAL_VIEW_NAMES): Promise<void> {
    if (this.disposed) return Promise.resolve()
    for (const v of views) this.queued.add(v)
    return this.schedule()
  }

  /** 请求写一个会话的视图；同一 tick 内同一会话以最后一份为准。 */
  requestSession(view: SessionView): Promise<void> {
    if (this.disposed) return Promise.resolve()
    this.sessions.set(view.sessionId, view)
    return this.schedule()
  }

  /** 记一笔会话归属（原始 cwd → 服务端解析出的项目）；和已落盘的一样就不写。 */
  requestWorkspace(cwd: string, workspacePath: string): Promise<void> {
    return this.requestAttribution(this.byCwd, cwd, workspacePath)
  }

  /** 按对话 id 记一笔归属，另写一份文件；和已落盘的一样就不写。 */
  requestSessionWorkspace(sessionId: string, workspacePath: string): Promise<void> {
    return this.requestAttribution(this.bySession, sessionId, workspacePath)
  }

  private requestAttribution(map: AttributionMap, key: string, workspacePath: string): Promise<void> {
    if (this.disposed || (map.known?.[key] === workspacePath && !map.queued.has(key) && map.replacements.length === 0)) return Promise.resolve()
    map.queued.set(key, workspacePath)
    return this.schedule()
  }

  /**
   * 一个工作区从 from 换到 to：两份对照里认 from 的条目改认 to，没再说话的对话不用等它下一轮自己记。
   * 按对话 id 的那份只改 sessionIds（这个工作区账上的对话）：别的对话也可能认着 from，比如已删工作区留下的。
   * 按目录的那份分不出是谁的对话，认 from 的都改：还有别的工作区在用 from 时不要调。
   */
  replaceProject(from: string, to: string, sessionIds: readonly string[]): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const own = new Set(sessionIds)
    for (const [map, keys] of [[this.byCwd, undefined], [this.bySession, own]] as const) {
      for (const [key, workspacePath] of map.queued) if (workspacePath === from && (keys?.has(key) ?? true)) map.queued.set(key, to)
      map.replacements.push([from, to, keys])
    }
    return this.schedule()
  }

  /**
   * 全量重写入口：不等节流，排在进行中的写入之后立即收集并写出四个全局视图。返回本次收集的视图（已卸载或写失败时为 undefined）；
   * 盘上已有别的进程写的更晚的视图时，对应文件不写，返回的仍是本次收集的那份。
   */
  async rewriteAll(): Promise<GlobalViews | undefined> {
    if (this.disposed) return undefined
    let written: GlobalViews | undefined
    await this.enqueue(async () => { written = await this.writeGlobal(GLOBAL_VIEW_NAMES) })
    return written
  }

  /** 只收集、不写视图文件（体检前记下当时的待处理，和体检后比出新增）；收集本身照常清理建议忽略表里失效的记录。 */
  collectViews(): Promise<GlobalViews> {
    return this.collect()
  }

  /** 插件卸载时调用：此后不再落盘；等进行中的写入结束再返回，免得旧实例的迟到写入盖掉新实例的视图。 */
  dispose(): Promise<void> {
    this.disposed = true
    this.queued.clear()
    this.sessions.clear()
    for (const map of [this.byCwd, this.bySession]) {
      map.queued.clear()
      map.replacements.length = 0
    }
    return this.tail
  }

  private schedule(): Promise<void> {
    this.scheduled ??= new Promise<void>(resolve => setImmediate(resolve)).then(() => this.enqueue(async () => {
      this.scheduled = undefined
      const views = [...this.queued]
      const sessions = [...this.sessions.values()]
      const maps = [this.byCwd, this.bySession].map(map => ({ map, entries: [...map.queued], replacements: map.replacements.splice(0) }))
      this.queued.clear()
      this.sessions.clear()
      for (const { map, replacements } of maps) {
        map.queued.clear()
        // 写完之前手里的不作数：这期间又记回旧项目的不能当成没变跳过
        if (replacements.length > 0) map.known = undefined
      }
      if (views.length > 0) await this.writeGlobal(views)
      for (const s of sessions) await this.writeFile(sessionViewFile(s.sessionId), s)
      for (const { map, entries, replacements } of maps) {
        if (entries.length === 0 && replacements.length === 0) continue
        // 一份写不成不耽误另一份
        await this.writeAttributions(map, entries, replacements).catch((err: unknown) => { this.warnFailed(err) })
      }
    }))
    return this.scheduled
  }

  private enqueue(job: () => Promise<void>): Promise<void> {
    // 排队时还没卸载、轮到时已卸载的，跳过不写
    const run = this.tail.then(() => this.disposed ? undefined : job()).catch((err: unknown) => { this.warnFailed(err) })
    this.tail = run
    return run
  }

  private warnFailed(err: unknown): void {
    this.log.warn('[plastic-memory] GUI 视图写入失败', err)
  }

  private async writeGlobal(names: readonly GlobalViewName[]): Promise<GlobalViews> {
    const views = await this.collect()
    for (const name of names) {
      if (name === 'health' && views.isHealthWithheld === true) continue
      await this.writeText(GUI_VIEW_FILES[name], JSON.stringify(views[name]), views[name].generatedAt)
    }
    await this.writeIfChanged(GUI_PROJECTS_VIEW_FILE, views.projects)
    // 上次体检和健康视图同源：写健康视图的时机（体检、写工具、配置热更新、刷新）体检视图也跟着重写
    if (names.includes('health')) await this.writeCheckups()
    return views
  }

  private async writeCheckups(): Promise<void> {
    if (this.collectCheckups === undefined) return
    await this.writeIfChanged(GUI_CHECKUP_VIEW_FILE, await this.collectCheckups())
  }

  /** 内容和盘上的一样就不写。比的时候去掉生成时刻：每次收集都换新时刻，只差它就重写会让界面白收一次文件事件。 */
  private async writeIfChanged(fileName: string, view: { generatedAt?: number | undefined }): Promise<void> {
    const content = (v: unknown) => JSON.stringify({ ...(v as object), generatedAt: undefined })
    const current = await readFile(join(this.dir, fileName), 'utf8').then(t => JSON.parse(t) as unknown).catch(() => undefined)
    if (current === undefined || content(current) !== content(view)) await this.writeText(fileName, JSON.stringify(view), view.generatedAt)
  }

  private async writeAttributions(map: AttributionMap, entries: ReadonlyArray<readonly [string, string]>, replacements: AttributionMap['replacements']): Promise<void> {
    // 等完替换间隔再重读磁盘合并：几个进程同开时各记各的会话，手里的旧对照、等待之前读到的对照都会盖掉别的进程刚记下的
    let merged: Record<string, string> | undefined
    await this.replace(map.file, async () => {
      const onDisk = await this.readAttributions(map)
      const replaced = (key: string, workspacePath: string) => replacements.reduce((now, [from, to, keys]) => (now === from && (keys?.has(key) ?? true) ? to : now), workspacePath)
      const next = Object.fromEntries([...Object.entries(onDisk.entries).map(([key, workspacePath]) => [key, replaced(key, workspacePath)] as const), ...entries])
      merged = next
      // 磁盘上是旧版本号的：客户端按版本认，不认就退回原始 cwd，内容没变也重写一次
      if (!onDisk.isOutdated && Object.entries(next).every(([key, workspacePath]) => onDisk.entries[key] === workspacePath)) return undefined
      return JSON.stringify(map.viewOf(next))
    })
    map.known = merged
  }

  /**
   * 磁盘上的旧对照；没有、读不懂（坏 JSON、形状不对）都从空表开始。读时不看版本号，只按条目的形状读：视图版本升级时
   * 对照的形状没变，整份丢掉会让之前见过的会话都失去归属（写出时照旧写当前版本）。isOutdated：读到了、但版本号不是当前的。
   * 其他读错（权限、I/O）往外抛，本次不写：当空表合并会把别的会话的归属都清掉。
   */
  private async readAttributions(map: AttributionMap): Promise<{ entries: Record<string, string>; isOutdated: boolean }> {
    let text: string
    try {
      text = await readFile(join(this.dir, map.file), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { entries: {}, isOutdated: false }
      throw err
    }
    try {
      const json: unknown = JSON.parse(text)
      const entries = map.entriesOf(json)
      const isOutdated = (json as { version?: unknown } | null)?.version !== GUI_VIEW_VERSION
      return entries === undefined ? { entries: {}, isOutdated: false } : { entries, isOutdated }
    } catch {
      return { entries: {}, isOutdated: false }
    }
  }

  private async writeFile(fileName: string, view: unknown): Promise<void> {
    await this.writeText(fileName, JSON.stringify(view))
  }

  private writeText(fileName: string, text: string, generatedAt?: number): Promise<void> {
    return this.replace(fileName, async () => text, generatedAt)
  }

  /**
   * 替换一个视图文件。render 在替换间隔等完之后才调用，返回 undefined 就不写：要按盘上现状合并的（归属对照）在这里读盘。
   * generatedAt：这份视图的生成时刻。给了就紧贴 rename 读盘上那份，盘上的更晚就不写（删掉临时文件）：
   * 几个进程同开时，早收集、晚写完的视图不盖掉别的进程刚写的新视图。
   * 替换间隔在锁外等，从 render 到 rename 在写锁内：读盘合并、比生成时刻都不会被别的进程的替换插在中间。
   */
  private async replace(fileName: string, render: () => Promise<string | undefined>, generatedAt?: number): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const path = join(this.dir, fileName)
    for (;;) {
      // 上次替换：本进程记的和盘上的修改时刻取晚的，别的进程刚替换过也要隔开
      const onDisk = await this.replacedOnDiskAt(path)
      const last = Math.max(this.replacedAt.get(fileName) ?? -Infinity, onDisk ?? -Infinity)
      // 封顶：时钟往回调过时 last 在此刻之后，不封顶就要多等回调的那段
      const wait = last === -Infinity ? 0 : Math.min(last + VIEW_REPLACE_GAP_MS - this.now(), VIEW_REPLACE_GAP_MS)
      if (wait > 0) await this.sleep(wait)
      const isReplaced = await this.lock.run(async () => {
        // 盘上已经是更晚生成的：这份不用写了，也不用再等
        if (generatedAt !== undefined && await this.generatedAtOnDisk(path) > generatedAt) return true
        // 等的时候别的进程又替换了：放开锁再等一轮（等待不占锁）
        const latest = await this.replacedOnDiskAt(path)
        if (latest !== undefined && latest !== onDisk && latest + VIEW_REPLACE_GAP_MS > this.now()) return false
        const text = await render()
        if (text === undefined) return true
        const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
        await writeFile(tmp, text, 'utf8')
        if (generatedAt !== undefined && await this.generatedAtOnDisk(path) > generatedAt) {
          await rm(tmp, { force: true })
          return true
        }
        await renameFile(tmp, path)
        this.replacedAt.set(fileName, this.now())
        return true
      })
      if (isReplaced) return
    }
  }

  /**
   * 盘上那份视图最近一次被替换的时刻（修改时刻，取整到毫秒）：没有文件、读不到，或晚于此刻（时钟往回调过）的为 undefined。
   * 取整是因为文件系统记到亚毫秒、此刻只到整毫秒，同一毫秒里刚替换的不取整就像在此刻之后。
   */
  private async replacedOnDiskAt(path: string): Promise<number | undefined> {
    const at = await stat(path).then(s => Math.floor(s.mtimeMs), () => undefined)
    return at !== undefined && at <= this.now() ? at : undefined
  }

  /** 盘上那份视图的生成时刻：读不到、没有这个字段、版本号不是当前的，或晚于此刻（时钟往回调过）的按 0 算。 */
  private async generatedAtOnDisk(path: string): Promise<number> {
    const onDisk = await readFile(path, 'utf8').then(t => JSON.parse(t) as { version?: unknown; generatedAt?: unknown } | null).catch(() => undefined)
    const at = onDisk?.version === GUI_VIEW_VERSION ? onDisk.generatedAt : undefined
    return typeof at === 'number' && at <= this.now() ? at : 0
  }
}
