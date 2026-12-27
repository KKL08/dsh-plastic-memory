import type { CallHandle } from '../capabilities/call.ts'
import { errorLogLine } from '../secrets.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import { isModelChange } from '../governance/undo-rules.ts'
import { kindOf } from '../governance/schema.ts'
import type { GovernanceContext } from '../tools/workspace-gate.ts'
import { MEMORY_COMMAND_NAME, RULE_EDIT_COMMANDS, isViewRewrittenAfterFailure, parseMemoryCommand, type MemoryCommand, type MemoryCommandResult } from './contract.ts'
import { createCommandJobs, type CommandJobs } from './command-jobs.ts'
import { scopeKey } from '../scope.ts'
import { type AfterSectionJob, type CommandContext, type Err, type MemoryCommandDeps, fail, relativeScopeFailure } from './commands-shared.ts'
import { checkupCommands, type RuleEditGrants } from './commands-checkup.ts'
import { dreamsCommands, dreamsReport, listSessionsToReview, noFullOnGlobal, restoreRefusal, restoreResult } from './commands-dreams.ts'
import { memoryCommands } from './commands-memory.ts'
import { pendingCommands } from './commands-pending.ts'
import { deleteDialogueRecords, dialogueRecordsState, info, listModels, memoryDetail, modelInfo, readVersion, refreshViews, searchOutputState, semanticCommand, timeline, topicGraph, topicGroups } from './commands-query.ts'
import { unlinkedProjects, workspaceCommands } from './commands-workspace.ts'

/**
 * `/memory` 人类命令（GUI 的动作通道）：解析契约参数 → 调现有执行器 → 返回契约 JSON 文本。
 * 自动快照、跨项目门由执行器保证；改了账本或记忆的子命令落盘后重写视图。
 * 不 import 框架包运行时：命令定义按宿主 CommandDefinition 的结构给出，由接线层交给 ctx.commands.register。
 */

export type { DreamsRunner, MemoryCommandDeps } from './commands-shared.ts'

/** 宿主 CommandInvocation 的结构子集。 */
export interface MemoryCommandInvocation {
  rawInput: string
  agent?: unknown
  /** 经插件自己的通道来的（rpc.ts 设置）：做得久的转成任务。缺省按借会话执行命令处理，同步等到做完。 */
  isOwnChannel?: boolean
}

/** 宿主 CommandResult 的结构子集。 */
export type HostCommandResult = { kind: 'success'; text?: string } | { kind: 'error'; text: string }

/** 宿主 CommandDefinition 的结构子集。 */
export interface MemoryCommandDefinition {
  name: string
  description: string
  handler: (invocation: MemoryCommandInvocation) => Promise<HostCommandResult>
}

/** 一条动作命令怎么过门、怎么执行、做完重不重写视图。门的先后和少数命令的特例写在 run 里，不在这里。 */
interface CommandRule {
  /** 体检关闭时拒绝。 */
  needsGovernance: boolean
  /**
   * claim：改待决项的，先认领条目再执行，同一条同时只跑一个（命令要带 decisionId）。
   * section：一次改一条记忆（合并是一次改两条）的，整条命令在一个写入段里：快照、记忆文件、账本之间拿锁超时不会只做一半
   * （比如改了文件却没留撤销），同进程别的写入也插不进中间。这类命令都不调模型、不等视图写入（视图在命令返回后才重写）。
   * plain：直接执行，要认领、要写入段的由命令自己处理；批量命令逐项各占一段，也算这种。
   */
  run: 'claim' | 'section' | 'plain'
  /** 成功之后：all 重写全部视图；none 不重写（命令不写任何东西）；self 命令自己写。 */
  views: 'all' | 'none' | 'self'
}

/** 在各道门之前就返回的查询命令，没有规则可登记。 */
export const QUERY_COMMANDS = [
  'info', 'model-info', 'list-models', 'dialogue-records-state', 'semantic-test', 'semantic-ollama', 'semantic-state', 'search-output-state',
  'memory-detail', 'read-version', 'topic-groups', 'topic-graph', 'timeline', 'list-review-sessions', 'dreams-report', 'list-unlinked-projects', 'await-job',
] as const satisfies ReadonlyArray<MemoryCommand['cmd']>

/** 要过各道门的动作命令：全部命令去掉查询命令。 */
type ActionCommand = Exclude<MemoryCommand, { cmd: (typeof QUERY_COMMANDS)[number] }>

/** 每条动作命令的规则。新命令要么登记在这里，要么列进 QUERY_COMMANDS，都没有就编译不过。 */
export const COMMAND_RULES: Readonly<Record<ActionCommand['cmd'], CommandRule>> = {
  // 处理待决项和建议
  // resolve 由执行器 executeConfirm 自己认领
  'resolve': { needsGovernance: true, run: 'plain', views: 'all' },
  'apply-proposal': { needsGovernance: true, run: 'plain', views: 'all' },
  'promote': { needsGovernance: true, run: 'claim', views: 'all' },
  'promote-memory': { needsGovernance: true, run: 'section', views: 'all' },
  'keep-local': { needsGovernance: true, run: 'claim', views: 'all' },
  'keep-local-memory': { needsGovernance: true, run: 'section', views: 'all' },
  'move-memory': { needsGovernance: true, run: 'section', views: 'all' },
  // 超限提醒在体检关闭时照样入账，忽略它不属于治理动作
  'dismiss-overflow': { needsGovernance: false, run: 'claim', views: 'all' },
  // 规则类建议在体检关闭时照样列出，忽略和取消忽略只是用户的处置
  'ignore-advice': { needsGovernance: false, run: 'plain', views: 'all' },
  'unignore-advice': { needsGovernance: false, run: 'plain', views: 'all' },
  'hold-unreadable': { needsGovernance: false, run: 'plain', views: 'all' },
  'misreport-secret': { needsGovernance: false, run: 'plain', views: 'all' },
  'suggest': { needsGovernance: true, run: 'plain', views: 'all' },
  'raise-conflict': { needsGovernance: true, run: 'plain', views: 'all' },
  'draft-proposal': { needsGovernance: true, run: 'plain', views: 'none' },
  'review-drafts': { needsGovernance: false, run: 'plain', views: 'all' },

  // 直接改记忆：不受体检开关影响
  'restore': { needsGovernance: false, run: 'section', views: 'all' },
  'forget': { needsGovernance: false, run: 'section', views: 'all' },
  'hard-delete': { needsGovernance: false, run: 'section', views: 'all' },
  'confirm': { needsGovernance: false, run: 'section', views: 'all' },
  'confirm-memories': { needsGovernance: false, run: 'plain', views: 'all' },
  'edit-memory': { needsGovernance: false, run: 'section', views: 'all' },
  'merge-memories': { needsGovernance: false, run: 'section', views: 'all' },
  'apply-edits': { needsGovernance: false, run: 'plain', views: 'all' },
  'draft-edit': { needsGovernance: false, run: 'plain', views: 'none' },
  'plan-edits': { needsGovernance: false, run: 'plain', views: 'none' },
  'draft-plan': { needsGovernance: false, run: 'plain', views: 'none' },
  'migrate-type': { needsGovernance: false, run: 'plain', views: 'all' },
  // 撤销直接改、直接合并、模型改写与替代等不受体检开关影响，由门里的 isEditUndo 放行；执行器 executeUndo 自己认领
  'undo': { needsGovernance: true, run: 'plain', views: 'all' },

  // 体检、整理索引、改指令文件
  // 自己做全量重写
  'scan': { needsGovernance: true, run: 'plain', views: 'self' },
  // 不占写入段：调模型在锁外，每个操作各进一次写入段
  'organize-index': { needsGovernance: false, run: 'plain', views: 'all' },
  // 这两条只重写体检视图
  'set-auto-checkup': { needsGovernance: false, run: 'plain', views: 'self' },
  'set-model-selection': { needsGovernance: false, run: 'plain', views: 'self' },
  'prepare-rule-edit': { needsGovernance: true, run: 'plain', views: 'none' },
  'apply-rule-edit': { needsGovernance: true, run: 'plain', views: 'all' },

  // 记忆梦境、回看补记
  // 体检开关由命令自己查
  'run-dreams': { needsGovernance: false, run: 'plain', views: 'all' },
  'restore-dreams-run': { needsGovernance: false, run: 'plain', views: 'all' },
  'resume-dreams-restore': { needsGovernance: false, run: 'plain', views: 'all' },
  'undo-dreams-restore': { needsGovernance: false, run: 'plain', views: 'all' },
  'set-dreams': { needsGovernance: false, run: 'plain', views: 'self' },
  'set-session-review': { needsGovernance: false, run: 'plain', views: 'self' },
  'mark-no-review': { needsGovernance: false, run: 'plain', views: 'all' },

  // 工作区用哪份项目记忆
  'switch-project': { needsGovernance: false, run: 'section', views: 'all' },
  'dismiss-project-switch': { needsGovernance: false, run: 'section', views: 'all' },

  // 其余：不受体检开关影响
  // 自己做全量重写
  'refresh-views': { needsGovernance: false, run: 'plain', views: 'self' },
  'delete-dialogue-records': { needsGovernance: false, run: 'plain', views: 'all' },
}

export function createMemoryCommand(deps: MemoryCommandDeps): MemoryCommandDefinition {
  const grants: RuleEditGrants = new Map()
  const jobs = createCommandJobs()
  deps.signal?.addEventListener('abort', () => { jobs.dispose() }, { once: true })
  return {
    name: MEMORY_COMMAND_NAME,
    description: 'Plastic Memory GUI actions',
    handler: async invocation => {
      const parsed = parseMemoryCommand(invocation.rawInput)
      const settled = run(deps, invocation, parsed, grants, jobs)
        .catch((error: unknown) => fail(undefined, 'failed', error instanceof Error ? error.message : String(error)))
      // 包在完整的 run 外面：提前回 pending 不让写入段、认领提前释放，运行照常做完。
      // 借会话执行命令的那条路每次请求都在对话里留一行，不能轮询，照旧同步等；取结果的 await-job 自己不转任务
      const cmd = parsed.ok ? parsed.command.cmd : parsed.cmd
      const result = invocation.isOwnChannel === true && cmd !== 'await-job' ? await jobs.track(cmd, settled) : await settled
      return { kind: result.ok ? 'success' : 'error', text: JSON.stringify(result) }
    },
  }
}

async function run(deps: MemoryCommandDeps, invocation: MemoryCommandInvocation, parsed: ReturnType<typeof parseMemoryCommand>, grants: RuleEditGrants, jobs: CommandJobs): Promise<MemoryCommandResult> {
  if (!parsed.ok) {
    const failed = fail(undefined, 'invalid-args', parsed.detail)
    if (isViewRewrittenAfterFailure(parsed.cmd, failed.code)) await requestViewsSafely(deps)
    return failed
  }
  const command = parsed.command
  // 取任务的结果：在业务门禁、写入段和视图处理之前分流
  if (command.cmd === 'await-job') return await jobs.await(command.jobId)
  // 只读，和借来的会话、当前项目无关：子 agent 会话也能列，认不出对话归哪个项目时也照常答
  if (command.cmd === 'list-models') return await listModels(deps, command)
  if (command.cmd === 'dialogue-records-state') return dialogueRecordsState(deps.dialogueRecords)
  // 设置页的语义检索：只读、和借来的会话无关，不受体检开关影响
  if (command.cmd === 'semantic-test' || command.cmd === 'semantic-ollama' || command.cmd === 'semantic-state') return await semanticCommand(deps.semantic, command)
  const exec: CallHandle & { agent: unknown } = { agent: invocation.agent }
  let context: Awaited<ReturnType<typeof deps.host.commandContextOf>>
  try {
    context = await deps.host.commandContextOf(exec)
  } catch (error) {
    if (command.cmd !== 'raise-conflict') throw error
    // 同建卡前的其余失败：「这两条互相矛盾」的每个出口都重写视图
    const message = error instanceof Error ? error.message : String(error)
    ;(deps.log ?? console).warn(`[plastic-memory] 「这两条互相矛盾」没能建卡：${errorLogLine(error)}`)
    await requestViewsSafely(deps)
    return fail(command.cmd, 'failed', message)
  }
  if (command.cmd === 'info') return await info(deps, context.session.id)
  if (command.cmd === 'model-info') return await modelInfo(deps, command, exec)
  // 会改宿主内存里的裁剪阈值，不动记忆；子 agent 会话也能查，不受体检开关影响
  if (command.cmd === 'search-output-state') return searchOutputState(deps, exec)
  // 记忆详情：只读、打开时现取，和借来的会话无关，不受体检开关影响
  if (command.cmd === 'memory-detail') return await memoryDetail(deps, command)
  if (command.cmd === 'read-version') return await readVersion(deps, command)
  // 记忆查看按主题：只读、打开时现取，同记忆详情
  if (command.cmd === 'topic-groups') return await topicGroups(deps, command)
  if (command.cmd === 'topic-graph') return await topicGraph(deps, command)
  // 记忆查看的时间线（实验）：只读、打开时现取，同按主题
  if (command.cmd === 'timeline') return await timeline(deps, command)
  // 没有工作区在用的项目：只读、打开时现取，同时间线
  if (command.cmd === 'list-unlinked-projects') return await unlinkedProjects(deps, command)
  // 回看补记的会话清单、梦境报告：只读、打开时现取，同时间线
  if (command.cmd === 'list-review-sessions' || command.cmd === 'dreams-report') {
    const relative = relativeScopeFailure(command.cmd, command.scope)
    if (relative !== undefined) return relative
  }
  if (command.cmd === 'list-review-sessions') return await listSessionsToReview(deps, command)
  if (command.cmd === 'dreams-report') return await dreamsReport(deps, command)
  // 还原、撤回的预览：只算确认框的条数，不写东西、不认领；拒绝的情形和真做一样（认领除外）
  if ((command.cmd === 'restore-dreams-run' || command.cmd === 'undo-dreams-restore') && command.preview === true) {
    const relative = relativeScopeFailure(command.cmd, command.scope)
    if (relative !== undefined) return relative
    if (deps.dreamSnapshots === undefined || deps.dreams === undefined) return fail(command.cmd, 'failed', '记忆梦境还没准备好')
    if (command.cmd === 'restore-dreams-run' && command.option === 'full' && command.scope.kind === 'global') return noFullOnGlobal(command.cmd)
    const refused = await restoreRefusal(command.cmd, command.scope, deps)
    if (refused !== undefined) return refused
    if (command.cmd === 'undo-dreams-restore') {
      const counts = await deps.dreamSnapshots.undoCounts(command.scope, (await deps.dreams.read()).records.get(scopeKey(command.scope)))
      return counts === undefined ? fail(command.cmd, 'stale', '没有能撤回的还原') : { ok: true, cmd: command.cmd, dreamsRestoreUndo: counts }
    }
    // 完整还原的清单要逐条比历史版本，大的项目要算很久：确认框先拿默认选项的条数，选中完整还原时再单独预览它
    const restoreDeps = { decisions: deps.decisions, snapshots: deps.snapshots }
    const plan = await deps.dreamSnapshots.planRestore(command.scope, command.chain, restoreDeps, command.option)
    if (plan === undefined) return fail(command.cmd, 'stale', '这次运行此刻不能还原')
    const counts = restoreResult(plan, plan.laterRuns)
    return { ok: true, cmd: command.cmd, ...(command.option === 'full' ? { dreamsRestoreFull: counts } : { dreamsRestore: counts }) }
  }
  // 「这两条互相矛盾」的每个出口都重写视图（见 isViewRewrittenAfterFailure）；其余命令这两处照旧不重写
  const refusedEarly = async (refused: Err): Promise<Err> => {
    if (command.cmd === 'raise-conflict') await requestViewsSafely(deps)
    return refused
  }
  const rule = COMMAND_RULES[command.cmd]
  if (rule.needsGovernance && deps.isGovernanceEnabled?.() === false && !(await isEditUndo(deps.decisions, command))) {
    return await refusedEarly(fail(command.cmd, 'governance-disabled', '体检已关闭，可在配置文件里把 governance.enabled 改成 true 打开'))
  }
  if (context.delegationDepth > 0) return await refusedEarly(fail(command.cmd, 'subagent-readonly', '借用的会话是子 agent，记忆只读'))
  const now = deps.now?.() ?? Date.now()
  const gov = context
  // 写入段之外才做的后续（彻底删除之后清快照包）：命令在段里登记，段结束后按登记的先后做，返回的并进成功结果
  const afterSection: AfterSectionJob[] = []
  let result: MemoryCommandResult
  if ('decisionId' in command && rule.run === 'claim') {
    // 两个标签页或两个宿主进程同时处理同一条（提升与留在本项目）：只让一条执行，另一条什么都不动
    const claimed = await deps.decisions.withClaim(command.decisionId, () => dispatch(deps, command, gov, exec, now, grants, afterSection))
    result = claimed.isClaimed ? claimed.value : fail(command.cmd, 'claimed', `待处理发现 ${command.decisionId} 正在被另一次操作处理，未做任何改动`)
  } else if (rule.run === 'section') {
    result = await deps.store.writeSection(() => dispatch(deps, command, gov, exec, now, grants, afterSection))
  } else if (command.cmd === 'raise-conflict') {
    // 条目建了以后的失败都在 dispatch 里接住了；这里接住的只会在业务写入之前
    try {
      result = await dispatch(deps, command, gov, exec, now, grants, afterSection)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ;(deps.log ?? console).warn(`[plastic-memory] 「这两条互相矛盾」没能建卡：${errorLogLine(error)}`)
      result = fail(command.cmd, 'failed', message)
    }
  } else if (command.cmd === 'restore-dreams-run' || command.cmd === 'resume-dreams-restore' || command.cmd === 'undo-dreams-restore') {
    // 中途停下（认领被接手、写回时找不到要写的）时已经写回了一部分：接住回 failed，下面照失败也重写视图
    try {
      result = await dispatch(deps, command, gov, exec, now, grants, afterSection)
    } catch (error) {
      result = fail(command.cmd, 'failed', error instanceof Error ? error.message : String(error))
    }
  } else {
    result = await dispatch(deps, command, gov, exec, now, grants, afterSection)
  }
  for (const job of afterSection) {
    const patch = await job()
    if (result.ok) result = { ...result, ...patch }
  }
  // 改指令文件那一句、手动指出的矛盾的结果已经定了：视图重写出错不把它变成失败
  if (RULE_EDIT_COMMANDS.has(command.cmd) || command.cmd === 'raise-conflict' || (command.cmd === 'undo' && command.operationId !== undefined)) {
    if (result.ok ? command.cmd !== 'prepare-rule-edit' : isViewRewrittenAfterFailure(command.cmd, result.code)) await requestViewsSafely(deps)
    return result
  }
  if (result.ok && rule.views === 'all') await deps.views.request()
  // 卡片版本对不上、或要动的已经不在：界面落后于磁盘（多半是外面改过文件，视图没有文件监听），重写一次让界面换成现状；
  // 还原的两条命令任何失败都重写（见 isViewRewrittenAfterFailure）
  else if (!result.ok && isViewRewrittenAfterFailure(command.cmd, result.code)) await deps.views.request()
  return result
}

/** 命令的结果已经定了（改指令文件那一句、手动指出的矛盾）：视图重写出错只记一笔，不改变结果。 */
async function requestViewsSafely(deps: MemoryCommandDeps): Promise<void> {
  try {
    await deps.views.request()
  } catch (error) {
    deps.log?.warn(`[plastic-memory] 命令做完之后视图没能重写：${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 撤销的是直接改、直接合并、模型改写与替代、只挂关联、整理索引、记忆梦境的批次、改指令文件里的一句：改本身不受体检开关影响，撤销也不受。 */
async function isEditUndo(decisions: PendingDecisionsStore, command: MemoryCommand): Promise<boolean> {
  return command.cmd === 'undo' && (await decisions.listSettled()).some(d => d.id === command.decisionId
    && (kindOf(d) === 'edit' || kindOf(d) === 'index-organize' || kindOf(d) === 'brewing-dreams-run' || kindOf(d) === 'link' || isModelChange(d) || d.settled?.verdict === 'rule-edited'))
}

async function dispatch(
  deps: MemoryCommandDeps,
  command: ActionCommand,
  gov: GovernanceContext,
  exec: CallHandle,
  now: number,
  grants: RuleEditGrants,
  afterSection: AfterSectionJob[],
): Promise<MemoryCommandResult> {
  const context: CommandContext = { deps, cmd: command.cmd, gov, exec, now }
  const pending = pendingCommands(context)
  const memory = memoryCommands(context, afterSection)
  const checkup = checkupCommands(context, grants)
  const dreams = dreamsCommands(context)
  const workspace = workspaceCommands(context)

  switch (command.cmd) {
    case 'resolve': return await pending.resolve(command)
    case 'apply-proposal': return await pending.applyProposal(command)
    case 'undo': return await memory.undo(command)
    case 'restore': return await memory.restore(command)
    case 'promote': return await pending.promote(command)
    case 'promote-memory': return await pending.promoteMemory(command)
    case 'keep-local-memory': return await pending.keepLocalMemory(command)
    case 'move-memory': return await pending.moveMemory(command)
    case 'keep-local': return await pending.keepLocal(command)
    case 'forget':
    case 'hard-delete': return await memory.forget(command)
    case 'confirm-memories': return await memory.confirmMemories(command)
    case 'confirm': return await memory.confirm(command)
    case 'edit-memory':
    case 'merge-memories': return await memory.editMemory(command)
    case 'apply-edits': return await memory.applyEdits(command)
    case 'draft-edit': return await memory.draftEdit(command)
    case 'plan-edits': return await memory.planEdits(command)
    case 'draft-plan': return await memory.draftPlan(command)
    case 'dismiss-overflow': return await pending.dismissOverflow(command)
    case 'ignore-advice': return await pending.ignoreAdvice(command)
    case 'unignore-advice': return await pending.unignoreAdvice(command)
    case 'hold-unreadable': return await pending.holdUnreadable(command)
    case 'misreport-secret': return await pending.misreportSecret(command)
    case 'scan': return await checkup.scan(command)
    case 'organize-index': return await checkup.organizeIndex(command)
    case 'set-auto-checkup': return await checkup.setAutoCheckup(command)
    case 'run-dreams': return await dreams.runDreams(command)
    case 'restore-dreams-run':
    case 'resume-dreams-restore':
    case 'undo-dreams-restore': return await dreams.restoreRun(command)
    case 'set-dreams':
    case 'set-session-review': return await dreams.setSwitch(command)
    case 'mark-no-review': return await dreams.markNoReview(command)
    case 'review-drafts': return await pending.reviewDrafts(command)
    case 'set-model-selection': return await checkup.setModelSelection(command)
    case 'migrate-type': return await memory.migrateType(command)
    case 'suggest': return await pending.suggest(command)
    case 'raise-conflict': return await pending.raiseConflict(command)
    case 'draft-proposal': return await pending.draftProposal(command)
    case 'prepare-rule-edit': return await checkup.prepareRuleEdit(command)
    case 'apply-rule-edit': return await checkup.applyRuleEdit(command)
    case 'switch-project': return await workspace.switchProject(command)
    case 'dismiss-project-switch': return await workspace.dismissSwitch(command)
    case 'refresh-views': return await refreshViews(context)
    case 'delete-dialogue-records': return await deleteDialogueRecords(context)
  }
}
