import { DreamsStore } from '../../src/governance/dreams-records.ts'
import { reviewSteps } from '../../src/governance/op-steps.ts'
import type { NoReviewList } from '../../src/storage/no-review.ts'
import type { HostSessionEntry } from '../../src/tools/host-session.ts'
import { ownDirectory } from './attribution.ts'
import { sidecarSchemas, createPluginEnv } from './plugin-env.ts'
import { afterEach, beforeEach, expect } from 'vitest'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { SidecarStore } from '../../src/storage/sidecar.ts'
import type { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import type { LegacyKvTables } from '../../src/storage/legacy-kv-import.ts'
import { createAgentsMdWriter } from '../../src/storage/agents-md.ts'
import { DREAM_SNAPSHOTS_DIR, STATE_DIR, localStateDir } from '../../src/storage/paths.ts'
import { DreamSnapshots } from '../../src/governance/dream-snapshots.ts'
import { atomicWrite } from '../../src/storage/state-files.ts'
import { type MemoryLogger, type MemoryStore, type MemoryTable } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { type PendingTable } from '../../src/governance/decisions.ts'
import { AdviceIgnoreStore } from '../../src/governance/advice-ignores.ts'
import type { SemanticLlm } from '../../src/governance/semantic-scan.ts'
import { ModelSelectionStore, type HostModelCatalog, type ResolvedLlm } from '../../src/governance/background-llm.ts'
import { RETENTION_MS } from '../../src/retention.ts'
import { ViewWriter, collectCheckupView, collectGlobalViews } from '../../src/gui/view-writer.ts'
import { createMemoryCommand, type DreamsRunner, type MemoryCommandDeps } from '../../src/gui/commands.ts'
import { relatedRecheckHook } from '../../src/tools/related-recheck.ts'
import { CheckupSuggestions } from '../../src/gui/checkup-suggestions.ts'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, MEMORY_COMMAND_NAME, encodeMemoryCommand, checkupViewSchema, memoryCommandResultSchema, type MemoryCommand, type MemoryCommandResult, type PendingItem } from '../../src/gui/contract.ts'
import type { ReadEventFn } from '../../src/tools/source.ts'
import { RegistryManifest } from '../../src/hosts/dsh/registry-manifest.ts'
import { createWorkspaceBindings } from '../../src/hosts/dsh/workspace-bindings.ts'
import { createDshWorkspaces } from '../../src/hosts/dsh/workspaces.ts'
import { record } from './record.ts'
import { instructionsOf } from './instructions.ts'
import type { ReadInstructions } from '../../src/governance/instructions.ts'
import { posixPath } from './posix-path.ts'
import type { FakeWorkspaceHost } from './workspace-host.ts'

// /memory 命令处理器：真实临时目录（FileTable + .state 侧表 + 视图文件），只把宿主那一侧
// （借来的会话：workspace、子 agent 深度、模型、基线）换成测试桩。断言账本、记忆文件、快照与视图的终态。

const NOW = 10 * RETENTION_MS
// 走 resolve：命令会把目标项目的路径规范成本机写法（Windows 上带盘符），夹具要和它一致
const SESSION_WS = resolve('/tmp/pm-cmd-session')
const OTHER_WS = resolve('/tmp/pm-cmd-other')
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })

let root: string
function setRoot(value: string) { root = value }
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'pm-gui-commands-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

interface EnvOpts {
  /** 记忆梦境的侧表（开关表）；缺省不接，相当于没有范围开着梦境。 */
  dreams?: Pick<DreamsStore, 'read' | 'noteUndoneMerges'>
  /** Wrap the ledger table to interleave operations between reads and writes. */
  wrapPending?: (table: PendingTable) => PendingTable
  workspacePath?: string
  /** 借来的会话用不用全局记忆；缺省不给，命令按用处理。 */
  usesGlobal?: boolean
  delegationDepth?: number
  /** 读借来的会话时抛这个错（宿主取不到会话）。 */
  contextError?: Error
  llm?: SemanticLlm | null
  /** 手动体检按体检设置解析出的模型；缺省用 llm，当作没选模型、用的是默认模型。 */
  checkupLlm?: ResolvedLlm
  /** 手动体检解析模型的整个过程（要它抛错时用）；给了就不看 checkupLlm。 */
  resolveCheckupLlm?: () => Promise<ResolvedLlm>
  /** Instructions keyed by global or workspace path; workspace entries include both layers. */
  instructions?: Parameters<typeof instructionsOf>[0]
  /** 直接给读取器（按真实磁盘现读的清单）；给了就不用 instructions。 */
  readInstructions?: ReadInstructions
  now?: number
  /** Whether checkups are enabled; defaults to true. */
  governanceEnabled?: boolean
  /** Wrap the view writer to inject collection or write failures. */
  wrapViews?: (writer: ViewWriter) => Pick<ViewWriter, 'request' | 'rewriteAll' | 'collectViews' | 'requestCheckups'>
  log?: MemoryLogger
  /** Claim heartbeat scheduling; defaults to real intervals. */
  heartbeat?: (callback: () => void, delayMs: number) => () => void
  /** Memory table; defaults to a real temporary file table. */
  table?: MemoryTable
  /** Optional legacy side-table import source. */
  openLegacyKv?: () => Promise<LegacyKvTables | undefined>
  /** Optional host event reader. */
  readEvent?: ReadEventFn
  /** Enable suggestion generation after scanning. */
  withSuggestions?: boolean
  /** 宿主 llm 服务的列模型部分；缺省当宿主没有。 */
  catalog?: HostModelCatalog
  /** 对话记录库（dialogue-records-state 读它的状态）；缺省当没接。 */
  dialogueRecords?: DialogueRecordStore
  /** 设置页语义检索的三条命令用的服务端；按这个环境的记忆库建，缺省当没接。 */
  semantic?: (store: MemoryStore) => NonNullable<MemoryCommandDeps['semantic']>
  /** 宿主裁剪服务的读取入口和配置的检索输出上限（search-output-state 用）；缺省当没接。 */
  searchOutput?: Pick<MemoryCommandDeps, 'outputBudget' | 'onRaiseFailed'> & { toolResultPrunerOf: () => unknown }
  /** 沿关联发复查信号的实验开关；给了就照接线层那样接上钩子，缺省不接。 */
  isRelatedRecheckOn?: () => boolean
  /** 宿主给得出标题的会话（会话 id → 标题）；缺省当宿主不给标题。 */
  sessionTitles?: Record<string, string>
  /** 接上真的记忆梦境侧表（开关、运行记录）：命令写开关、体检视图写梦境、采纳稿的步骤处理器都接它。 */
  withDreams?: true
  /** 立即运行要用的调度器和活动表（桩）；给函数可以模拟还没起好（返回 undefined）。 */
  dreamsRunner?: () => DreamsRunner | undefined
  /** 「不回看」清单；给了同时接上 list-review-sessions（会话列表、存档名单取 reviewHost）。 */
  noReview?: NoReviewList
  /** 宿主的会话列表和存档名单（null 为读不出）；缺省一个会话都没有。 */
  reviewHost?: { sessions?: HostSessionEntry[] | null; archived?: ReadonlySet<string> | null }
  /** 插件卸载的取消信号；缺省不接。 */
  signal?: AbortSignal
  /**
   * 接上记忆梦境的运行前快照（运行报告、还原命令用），真拍包。
   * isEnabled 是开关 brewingDreams.restoreSnapshots，缺省开着。
   */
  dreamSnapshots?: { isEnabled?: () => boolean }
  /** 接上这个假宿主的工作区和真的工作区对照；用例要把 DSH_HOME 指到临时目录。缺省不接，没有工作区可换。 */
  workspaceHost?: Pick<FakeWorkspaceHost, 'ctx'>
  /** 用户的家目录，同名项目写上级目录时用；缺省不给。 */
  homeDir?: string
  /** 一个工作区换了项目时报的换下、换上两份；缺省不接。 */
  onProjectReplaced?: MemoryCommandDeps['onProjectReplaced']
}

function env(opts: EnvOpts = {}) {
  const clock = { now: opts.now ?? NOW }
  // 侧表也用这个时钟：认领的时间和是否残留按它算
  const sidecar = new SidecarStore({
    root, schemas: sidecarSchemas, now: () => clock.now,
    ...(opts.openLegacyKv !== undefined ? { openLegacyKv: opts.openLegacyKv } : {}),
  })
  // 表和命令用同一个时钟：软删记的时刻和最近删除的保留期清扫才对得上
  const { store, decisions, snapshots, checkups, autoCheckups, holds } = createPluginEnv(sidecar, { root, stats: sidecar.recallStats, now: () => clock.now }, { table: opts.table, pending: opts.wrapPending?.(sidecar.pending) })
  const cache = sidecar.scanCache
  const selections = new ModelSelectionStore(sidecar.modelSelections)
  const dreamsStore = opts.withDreams === true ? new DreamsStore(sidecar.dreams, sidecar.dreamMarks, undefined, sidecar.lock) : undefined
  if (dreamsStore !== undefined) store.registerSteps(reviewSteps(dreamsStore, decisions))
  const dreamsSource = dreamsStore ?? opts.dreams
  const sessionTitleOf = async (id: string) => opts.sessionTitles?.[id]
  const workspaces = opts.workspaceHost && createDshWorkspaces(opts.workspaceHost.ctx)
  const bindings = workspaces && createWorkspaceBindings({
    workspaces, registryManifest: new RegistryManifest({ memoryRoot: root, localStateDir: localStateDir(root), workspaces }), table: sidecar.workspaceBindings, store, lock: sidecar.lock,
    log: { info() {}, warn() {}, error() {} }, now: () => clock.now,
  })
  const workspaceProjects = bindings === undefined ? {} : { workspaceProjects: bindings }
  let suggestions: CheckupSuggestions | undefined
  const views = new ViewWriter({
    memoryRoot: root,
    // 两份收集和命令接的是同一份梦境侧表（同接线层）：待处理卡的梦境说明、健康视图和体检视图各范围的职责都读它
    collect: () => collectGlobalViews({
      store, decisions, snapshots, cache, checkups, autoCheckups, holds, registry, memoryRoot: root, now: () => clock.now, ...workspaceProjects,
      ...(opts.homeDir !== undefined ? { homeDir: opts.homeDir } : {}),
      ...(opts.governanceEnabled !== undefined ? { isGovernanceEnabled: () => opts.governanceEnabled! } : {}), ...(opts.workspaceHost !== undefined && opts.log !== undefined ? { log: opts.log } : {}),
      ...(dreamsSource !== undefined ? { dreams: dreamsSource } : {}),
      ...(suggestions !== undefined ? { generatingSuggestions: () => suggestions!.generatingIds() } : {}),
    }),
    collectCheckups: () => collectCheckupView({
      store, checkups, autoCheckups, selections, cache, now: () => clock.now, ...(opts.governanceEnabled !== undefined ? { isGovernanceEnabled: () => opts.governanceEnabled! } : {}),
      ...(dreamsSource !== undefined ? { dreams: dreamsSource } : {}),
    }),
    // 替换间隔按测试时钟算、不真等：节流本身由视图测试单独覆盖
    now: () => clock.now, sleep: async () => {}, lock: sidecar.lock,
  })
  // 本进程调度器收到的「设置改了」通知次数
  const autoCheckupChanges = { count: 0 }
  // 本进程梦境调度器收到的「开关改了」通知次数
  const dreamsChanges = { count: 0 }
  const instructions = opts.readInstructions ?? instructionsOf(opts.instructions)
  if (opts.withSuggestions === true) suggestions = new CheckupSuggestions({ store, decisions, checkups, views, instructions, now: () => clock.now, log: opts.log ?? { info() {}, warn() {}, error() {} } })
  const dreamSnapshots = opts.dreamSnapshots === undefined ? undefined : new DreamSnapshots({
    dir: join(root, STATE_DIR, DREAM_SNAPSHOTS_DIR),
    store, decisions, atomicWrite,
    retentionMs: () => RETENTION_MS, isEnabled: opts.dreamSnapshots.isEnabled ?? (() => true), now: () => clock.now, log: opts.log ?? { warn() {} },
  })
  const command = createMemoryCommand({
    ...workspaceProjects,
    ...(opts.onProjectReplaced === undefined ? {} : { onProjectReplaced: opts.onProjectReplaced }),
    ...(dreamSnapshots === undefined ? {} : { dreamSnapshots }),
    ...(opts.dreams === undefined ? {} : { dreams: opts.dreams }),
    ...(dreamsStore === undefined ? {} : { dreams: dreamsStore, dreamsSwitches: dreamsStore }),
    ...(opts.dreamsRunner === undefined ? {} : { dreamsRunner: opts.dreamsRunner }),
    ...(opts.noReview === undefined ? {} : {
      noReview: opts.noReview,
      reviewSessions: {
        noReview: opts.noReview,
        workspacesOf: ownDirectory,
        host: {
          listSessions: async () => (opts.reviewHost?.sessions === undefined ? [] : opts.reviewHost.sessions),
          archivedSessionIds: async () => (opts.reviewHost?.archived === undefined ? new Set<string>() : opts.reviewHost.archived),
          sessionTitleOf, readSessionLog: async () => null,
        },
      },
    }),
    onDreamsChanged: () => { dreamsChanges.count++ },
    memoryRoot: root, store, decisions, snapshots, cache, checkups, autoCheckups, selections, ignores: new AdviceIgnoreStore(sidecar.adviceIgnores), holds, registry, views: opts.wrapViews?.(views) ?? views,
    onAutoCheckupChanged: () => { autoCheckupChanges.count++ },
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    ...(opts.heartbeat !== undefined ? { heartbeat: opts.heartbeat } : {}),
    agentsMd: createAgentsMdWriter(join(root, 'AGENTS.md')),
    host: { commandContextOf: async () => { if (opts.contextError !== undefined) throw opts.contextError; return { workspacePath: 'workspacePath' in opts ? opts.workspacePath : SESSION_WS, ...(opts.usesGlobal !== undefined ? { usesGlobal: opts.usesGlobal } : {}), delegationDepth: opts.delegationDepth ?? 0, session: { id: 'sess-1' } } }, llmOf: () => (opts.llm === undefined ? null : opts.llm), modelCatalog: () => opts.catalog, sessionTitleOf, ...(opts.searchOutput !== undefined ? { toolResultPrunerOf: opts.searchOutput.toolResultPrunerOf } : {}) },
    instructions,
    resolveCheckupLlm: opts.resolveCheckupLlm ?? (async () => opts.checkupLlm ?? { llm: opts.llm ?? null, isSelected: false, fellBack: false }),
    ...(opts.governanceEnabled !== undefined ? { isGovernanceEnabled: () => opts.governanceEnabled! } : {}),
    ...(opts.readEvent !== undefined ? { getReadEvent: () => opts.readEvent! } : {}),
    isLegacyImportSettled: () => sidecar.isLegacyImportSettled(),
    ...(suggestions !== undefined ? { suggestions } : {}),
    ...(opts.dialogueRecords !== undefined ? { dialogueRecords: opts.dialogueRecords } : {}),
    ...(opts.semantic !== undefined ? { semantic: opts.semantic(store) } : {}),
    ...(opts.searchOutput?.outputBudget !== undefined ? { outputBudget: opts.searchOutput.outputBudget } : {}),
    ...(opts.searchOutput?.onRaiseFailed !== undefined ? { onRaiseFailed: opts.searchOutput.onRaiseFailed } : {}),
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.isRelatedRecheckOn !== undefined ? { relatedRecheck: relatedRecheckHook({ decisions, isEnabled: opts.isRelatedRecheckOn, log: { info() {}, warn() {}, error() {} } }) } : {}),
    now: () => clock.now,
  })
  /** Pass the raw suffix, including whitespace, as the host parser does. */
  const runRaw = async (rawInput: string) => {
    const r = await command.handler({ rawInput, agent: {} })
    expect(typeof r.text).toBe('string')
    const body = memoryCommandResultSchema.parse(JSON.parse(r.text!))
    expect(r.kind).toBe(body.ok ? 'success' : 'error')
    return body
  }
  const run = (c: MemoryCommand) => runRaw(encodeMemoryCommand(c).slice(`/${MEMORY_COMMAND_NAME}`.length))
  const readView = async (name: keyof typeof GUI_VIEW_FILES) => JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_VIEW_FILES[name]), 'utf8')) as unknown
  const readCheckupView = async () => checkupViewSchema.parse(JSON.parse(await readFile(join(root, GUI_VIEW_DIR, GUI_CHECKUP_VIEW_FILE), 'utf8')))
  return { bindings, dreamSnapshots, sidecar, store, decisions, snapshots, cache, checkups, autoCheckups, selections, autoCheckupChanges, dreams: dreamsStore, dreamsChanges, stats: sidecar.recallStats, command, run, runRaw, readView, readCheckupView, clock, suggestions }
}

type Ok = Extract<MemoryCommandResult, { ok: true }>
type Err = Extract<MemoryCommandResult, { ok: false }>
const ok = (r: MemoryCommandResult): Ok => { expect(r.ok, JSON.stringify(r)).toBe(true); return r as Ok }
const err = (r: MemoryCommandResult): Err => { expect(r.ok, JSON.stringify(r)).toBe(false); return r as Err }

async function seedPair(e: ReturnType<typeof env>, ws?: string) {
  const scoped = ws === undefined ? {} : { scope: 'workspace' as const, workspacePath: ws }
  await e.store.create(record({ id: 'mem_a', name: '甲', content: '用 pnpm', ...scoped }))
  await e.store.create(record({ id: 'mem_b', name: '乙', content: '用 npm', ...scoped }))
  const label = ws ?? 'global'
  return (await e.decisions.upsert({ memoryIds: ['mem_a', 'mem_b'], summary: '包管理器矛盾', workspaces: [label, label], fingerprint: 'fp-ab' }, 1)).entry
}

const allEntries = async (e: ReturnType<typeof env>) => [...await e.decisions.list(), ...await e.decisions.listSettled()]

/** Map relative paths to contents outside the side-table directory. */
async function memoryTree(): Promise<Record<string, string>> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true })
  const files = entries.filter(d => d.isFile()).map(d => posixPath(join(d.parentPath, d.name).slice(root.length + 1))).filter(rel => !rel.startsWith(`${STATE_DIR}/`)).sort()
  return Object.fromEntries(await Promise.all(files.map(async rel => [rel, await readFile(join(root, rel), 'utf8')] as const)))
}

/** Exclude advice caused by the fixture records having old confirmation dates. */
const ledgerItems = (view: { items: readonly PendingItem[] }) => view.items.filter(i => i.kind !== 'advice')
export { NOW, SESSION_WS, OTHER_WS, registry, root, setRoot, type EnvOpts, env, type Ok, type Err, ok, err, seedPair, allEntries, memoryTree, ledgerItems }
