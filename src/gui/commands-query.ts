import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { CallHandle } from '../capabilities/call.ts'
import { listModelChoices } from '../governance/background-llm.ts'
import { GUI_CHECKUP_VIEW_FILE, GUI_VIEW_DIR, GUI_VIEW_FILES, GUI_VIEW_VERSION, sessionViewFile, type MemoryCommand, type MemoryCommandResult, checkupKey } from './contract.ts'
import { prepareSearchBudget } from '../tools/search-budget.ts'
import { UNKNOWN_SESSION_ID } from '../session-id.ts'
import { readMemoryDetail, readVersionDetail } from './memory-detail.ts'
import { readScopeTopics, readTopicGraph } from './topic-groups.ts'
import { readTimeline } from './timeline.ts'
import { VERSION_ID_PATTERN } from '../storage/history.ts'
import { DialogueStoreUnavailable } from '../storage/dialogue-records.ts'
import { type CommandContext, type CommandOf, type Err, type MemoryCommandDeps, type Ok, fail } from './commands-shared.ts'

const VERSION_ID_RE = new RegExp(`^${VERSION_ID_PATTERN}$`)

/** 记忆详情找不到中心那一条：作用域读全了回 not-found；没读全回 failed，说明读不出，不说它不在。 */
const centerMissFail = (cmd: string, miss: 'missing' | 'unreadable', memoryId: string): Err => (miss === 'missing'
  ? fail(cmd, 'not-found', `这个作用域里找不到记忆 ${memoryId}`)
  : fail(cmd, 'failed', `这个作用域有读不出的文件或目录，记忆 ${memoryId} 读不出来`))

/** 设置页语义检索的三条命令：结果原样交回。 */
export async function semanticCommand(
  semantic: MemoryCommandDeps['semantic'],
  command: Extract<MemoryCommand, { cmd: 'semantic-test' | 'semantic-ollama' | 'semantic-state' }>,
): Promise<MemoryCommandResult> {
  const { cmd } = command
  if (semantic === undefined) return fail(cmd, 'failed', '语义检索没有接上')
  if (cmd === 'semantic-test') return { ok: true, cmd, semanticTest: await semantic.test(command.baseUrl, command.model, command.apiKey, command.dimensions) }
  if (cmd === 'semantic-ollama') return { ok: true, cmd, ollama: await semantic.detectOllama() }
  const semanticState = await semantic.state(command.estimateDialogue)
  if (semanticState === undefined) return fail(cmd, 'failed', '这次没能读全记忆')
  return { ok: true, cmd, semanticState }
}

/** 检索输出上限的生效情况：和检索开头走同一步，该调宿主阈值就当场调。官方会话工具开没开一并交回。 */
export function searchOutputState(deps: Pick<MemoryCommandDeps, 'host' | 'outputBudget' | 'onRaiseFailed' | 'hasHostSessionTools'>, exec: CallHandle): MemoryCommandResult {
  const cmd = 'search-output-state'
  const prepared = prepareSearchBudget(deps.host, exec, deps.outputBudget?.(), deps.onRaiseFailed)
  if (prepared === undefined) return fail(cmd, 'failed', '检索输出上限没有接上')
  return {
    ok: true, cmd, searchOutput: { result: prepared.raise.result, effectiveChars: prepared.budget.chars },
    ...(deps.hasHostSessionTools !== undefined ? { hasHostSessionTools: deps.hasHostSessionTools(exec) } : {}),
  }
}

/** 对话记录库的状态：只读，库文件还不存在时不建它；库读不出时回 failed，界面显示读不到，不当成没建。 */
export function dialogueRecordsState(store: MemoryCommandDeps['dialogueRecords']): MemoryCommandResult {
  const cmd = 'dialogue-records-state'
  if (store === undefined) return { ok: true, cmd, dialogueRecords: { status: 'none' } }
  try {
    return { ok: true, cmd, dialogueRecords: store.probe() }
  } catch (err) {
    if (err instanceof DialogueStoreUnavailable) return fail(cmd, 'failed', err.message)
    throw err
  }
}

/** 顺手把视图目录建出来：宿主的文件资源对「父目录还不存在」的缺失文件不跟踪之后的创建，客户端是先问 info 再订阅视图的。 */
export async function info(deps: MemoryCommandDeps, sessionId: string): Promise<Ok> {
  const viewDir = join(deps.memoryRoot, GUI_VIEW_DIR)
  await mkdir(viewDir, { recursive: true })
  const at = (file: string) => join(viewDir, file)
  return {
    ok: true, cmd: 'info',
    info: {
      memoryRoot: deps.memoryRoot,
      viewDir,
      views: {
        pending: at(GUI_VIEW_FILES.pending), health: at(GUI_VIEW_FILES.health),
        library: at(GUI_VIEW_FILES.library), deleted: at(GUI_VIEW_FILES.deleted),
        checkups: at(GUI_CHECKUP_VIEW_FILE),
        ...(sessionId !== UNKNOWN_SESSION_ID ? { session: at(sessionViewFile(sessionId)) } : {}),
      },
      version: GUI_VIEW_VERSION,
    },
  }
}

/** 借来的会话此刻用的模型。 */
export async function modelInfo(deps: MemoryCommandDeps, command: CommandOf<'model-info'>, exec: CallHandle): Promise<MemoryCommandResult> {
  const llm = deps.host.llmOf(exec)
  return llm === null ? fail(command.cmd, 'llm-unavailable', '借用的会话拿不到模型') : { ok: true, cmd: command.cmd, ...(llm.model !== undefined ? { model: llm.model } : {}) }
}

/** 宿主的模型目录。 */
export async function listModels(deps: MemoryCommandDeps, command: CommandOf<'list-models'>): Promise<MemoryCommandResult> {
  return { ok: true, cmd: command.cmd, providers: await listModelChoices(deps.host.modelCatalog?.()) }
}

/** 一条记忆的详情。 */
export async function memoryDetail(deps: MemoryCommandDeps, command: CommandOf<'memory-detail'>): Promise<MemoryCommandResult> {
  const undo = { decisions: deps.decisions, snapshots: deps.snapshots, now: deps.now?.() ?? Date.now() }
  const host = deps.host
  const detail = await readMemoryDetail(deps.store, command.layer, command.memoryId, undo, host.sessionTitleOf === undefined ? undefined : id => host.sessionTitleOf!(id))
  if (typeof detail === 'string') return centerMissFail(command.cmd, detail, command.memoryId)
  return { ok: true, cmd: command.cmd, detail }
}

/** 一条记忆的某个历史版本。 */
export async function readVersion(deps: MemoryCommandDeps, command: CommandOf<'read-version'>): Promise<MemoryCommandResult> {
  if (!VERSION_ID_RE.test(command.versionId)) return fail(command.cmd, 'invalid-args', 'versionId 不是版本标识的写法')
  const version = await readVersionDetail(deps.store, command.layer, command.memoryId, command.versionId)
  if (typeof version === 'string') return centerMissFail(command.cmd, version, command.memoryId)
  return { ok: true, cmd: command.cmd, version }
}

/** 一个作用域按主题分的组。 */
export async function topicGroups(deps: MemoryCommandDeps, command: CommandOf<'topic-groups'>): Promise<MemoryCommandResult> {
  const topics = await readScopeTopics(deps.store, command.layer)
  if (topics === 'unreadable') return { ok: true, cmd: command.cmd, topics: { status: 'unreadable' } }
  const record = (await deps.checkups.list()).find(r => r.id === checkupKey(command.layer))
  return { ok: true, cmd: command.cmd, topics: { status: 'ready', groups: topics.groups, isComplete: topics.isComplete, organizedAt: record?.organizedAt ?? null } }
}

/** 一个主题的关联图。 */
export async function topicGraph(deps: MemoryCommandDeps, command: CommandOf<'topic-graph'>): Promise<MemoryCommandResult> {
  const graph = await readTopicGraph(deps.store, command.layer, command.topic)
  if (graph === 'not-found') return fail(command.cmd, 'not-found', `这个作用域里没有主题页 ${command.topic}`)
  if (graph === 'unreadable') return fail(command.cmd, 'failed', '这个作用域的主题索引读不出')
  return { ok: true, cmd: command.cmd, topicGraph: graph }
}

/** 一个作用域的时间线。 */
export async function timeline(deps: MemoryCommandDeps, command: CommandOf<'timeline'>): Promise<MemoryCommandResult> {
  return { ok: true, cmd: command.cmd, timeline: await readTimeline(deps.store, command.layer) }
}

/** 清扫账本里过期的条目，重写全部视图；带回当前的记忆根，界面缓存的根过期时据此换过去。 */
export async function refreshViews({ deps, cmd, now }: CommandContext): Promise<MemoryCommandResult> {
  await deps.decisions.sweep(now)
  await deps.views.rewriteAll()
  return { ok: true, cmd, memoryRoot: deps.memoryRoot }
}

/** 删对话记录库；删不掉回 failed。 */
export async function deleteDialogueRecords({ deps, cmd }: CommandContext): Promise<MemoryCommandResult> {
  try {
    deps.deleteDialogueRecords?.()
  } catch (err) {
    return fail(cmd, 'failed', `对话记录没能删掉：${err instanceof Error ? err.message : String(err)}`)
  }
  return { ok: true, cmd }
}
