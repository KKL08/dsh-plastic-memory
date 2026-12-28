/**
 * 客户端的命令往返协议，只这一份：一条 `/memory` 命令的结果 → 界面该怎么做（Outcome）。纯函数，不碰网关和界面。
 * - 涉及其他项目时服务端先拒（cross-workspace，什么都没动）：确认后带 allowCrossWorkspace 重发；
 * - forget 的目标含密钥（has-secret，什么都没动）：确认后改发 hard-delete，沿用这条命令指明的那一份；
 * - 直接改、直接合并、整理所选、按要求应用的新内容像密钥（secret-suspected，什么都没动）：确认不是密钥后带 allowSecret 重发；
 * - 条目正被别处认领（claimed），或待决项已不在（契约 OPEN_ITEM_COMMANDS 的 not-found）：别处已处理；「这两条互相矛盾」的 claimed 例外，说没建卡；
 * - 服务端原话只有中文的几种（stale、not-found、secret-critical、target-taken、缺基线、拿不到模型、模型输出不合格式、改指令文件那一句的几种）换本地文案，其余显示原话；
 *   stale、not-found 分单条、整理所选两种口径，撤销的 stale 按 undoBlock 的原因选说法，失败结果里的 memoryIds、undoBlock 照传；
 * - 什么都没执行的几种（会话在别的窗口打开着、会话正忙、通道探活没走完，见网关的 notRun）换本地文案，不显示错误码和原话。
 * - 显示原话的那些里，常见的几种在英文界面换成一句通用的英文，原话进悬停提示（见 reason.ts）；
 * - 连接断了、结果不明（outcome-unknown，见网关）：换一句中性的本地文案，不说成功也不说失败。
 * 确认类 Outcome 自带要重发的命令，面板不碰命令形状。
 */
import {
  CROSS_WORKSPACE_COMMANDS, detectSecrets, OPEN_ITEM_COMMANDS, RULE_EDIT_COMMANDS,
  type BusyReason, type CrossWorkspaceCommand, type GuiErrorCode, type MemoryCommand, type MemoryCommandResult,
} from '../../src/gui/contract.ts'
import type { ExecutionResult, NotRunReason } from '../gateway.ts'
import type { LocaleKey } from '../locales.ts'

export type Ok = Extract<MemoryCommandResult, { ok: true }>
export type EditCommand = Extract<MemoryCommand, { cmd: 'edit-memory' | 'merge-memories' }>
type HardDeleteCommand = Extract<MemoryCommand, { cmd: 'hard-delete' }>
/** 疑似密钥确认后可带 allowSecret 重发的命令（按要求应用只在带方案时：采纳建议不等确认）。 */
type AllowSecretCommand = EditCommand | Extract<MemoryCommand, { cmd: 'apply-edits' | 'apply-proposal' }>

/**
 * 失败：isLocalized 时 detail 是文案键（params 是它要填的名称、条数、位置），否则是服务端原话（没有原话时是结果码）。
 * code 缺省 = 不是服务端回的（发出前拦下、命令以外的失败）。memoryIds：stale、not-found 时服务端列出的对不上或找不到的那几条；
 * undoBlock：撤销被挡住时挡在哪条记忆、为什么（记忆梦境的还带卡在哪一项 op）。
 */
export type Failure =
  | { kind: 'failed'; code?: GuiErrorCode; detail: LocaleKey; isLocalized: true; params?: Record<string, string | number>; memoryIds?: string[]; undoBlock?: UndoBlock } & PassedFailureFields
  | { kind: 'failed'; code?: GuiErrorCode; detail: string; isLocalized: false; memoryIds?: string[]; undoBlock?: UndoBlock } & PassedFailureFields

/** 失败结果照传的几项：改指令文件里一句的凭据失效、不能改的原因、没写成的原因，体检和整理主题正忙的另有原因。 */
type PassedFailureFields = Pick<Extract<MemoryCommandResult, { ok: false }>, 'isCredentialLost' | 'notEditable' | 'writeFailure' | 'busyReason'>

/** 撤销被挡住时挡在哪条记忆、为什么（失败结果里照传）。 */
export type UndoBlock = NonNullable<Extract<MemoryCommandResult, { ok: false }>['undoBlock']>

export type Outcome =
  | { kind: 'ok'; result: Ok }
  /** isMove：移到项目，写的是要移去的项目，不是记忆所在的项目。 */
  | { kind: 'confirm-cross'; workspacePath: string; isMove: boolean; resend: MemoryCommand }
  | { kind: 'confirm-secret'; resend: HardDeleteCommand }
  | { kind: 'confirm-suspected'; resend: AllowSecretCommand }
  | { kind: 'handled-elsewhere' }
  | Failure

/** 拿不到模型、模型输出不合格式的本地文案；让模型改的生成（不走这里）也用这几个键。 */
export const LLM_FAILURE_KEYS = {
  'llm-unavailable': 'pending.model.unavailable',
  'llm-failed': 'pending.model.failed',
  'llm-invalid-output': 'pending.model.invalid',
} as const satisfies Partial<Record<GuiErrorCode, LocaleKey>>

/** 什么都没执行的几种失败的本地文案；体检页的结果行也用。 */
export const NOT_RUN_KEYS = {
  'writer-held': 'command.notRun.writerHeld',
  'agent-busy': 'command.notRun.agentBusy',
  'probe-incomplete': 'command.notRun.probeIncomplete',
} as const satisfies Record<NotRunReason, LocaleKey>

/**
 * 只有服务端原话、没有本地文案的几种失败：中文文案就是原话（`{detail}`），英文文案是一句通用的说法。
 */
const SERVER_REASON_KEYS: Partial<Record<GuiErrorCode, LocaleKey>> = {
  'busy': 'command.reason.busy',
  'failed': 'command.reason.failed',
  'has-secret': 'command.reason.hasSecret',
  'governance-disabled': 'command.reason.governanceDisabled',
  'subagent-readonly': 'command.reason.subagentReadonly',
  'invalid-args': 'command.reason.invalidArgs',
  'llm-failed': 'command.reason.llmFailed',
}

/** 这句原话要不要换成文案：原话里有中文、或服务端没给原话的才换；英文的原话（系统、模型接口的报错）更具体，两种界面都照写。 */
export function serverReasonKey(code: GuiErrorCode | undefined, detail: string | undefined): LocaleKey | undefined {
  return code !== undefined && (detail === undefined || /\p{Script=Han}/u.test(detail)) ? SERVER_REASON_KEYS[code] : undefined
}

/** 「这两条互相矛盾」自己的几种失败文案：都说清这次没有生成卡片；其余失败同别的命令。 */
const RAISE_FAILURE_KEYS = {
  'invalid-args': 'library.conflict.invalidArgs',
  // 说明里有高危密钥：服务端拦下的和发送前拦下的说同一句
  'secret-critical': 'pending.model.secretCritical',
  'stale': 'library.conflict.stale',
  'not-found': 'library.conflict.notFound',
  'ledger-incomplete': 'library.conflict.ledgerIncomplete',
  'ledger-ambiguous': 'library.conflict.ledgerAmbiguous',
  'claimed': 'library.conflict.claimed',
} as const satisfies Partial<Record<GuiErrorCode, LocaleKey>>

const local = (code: GuiErrorCode | undefined, detail: LocaleKey): Failure => ({ kind: 'failed', ...(code === undefined ? {} : { code }), detail, isLocalized: true })

/** 整理所选的三条命令：stale、not-found 都说「计划要重新生成」。 */
const isTidyCommand = (command: MemoryCommand) => command.cmd === 'plan-edits' || command.cmd === 'draft-plan' || command.cmd === 'apply-edits'

/**
 * 撤销被挡住时按原因选的说法：在最近删除里说恢复后才能撤；被别的记忆当作依据的点名第一条、不止一条带总数；有文件读不出的说出位置（服务端查到了的话）；
 * 有成员已彻底删除的说撤不回来。其余（之后又改过、改前版本过期、刚被别处抢先改）说「之后又被改过」。
 */
function undoBlockedKeyOf(block: UndoBlock | undefined): LocaleKey {
  switch (block?.reason) {
    case 'deleted': return 'pending.undo.deleted'
    // 只多一条另用一句：英文要用单数
    case 'premise': return block.dependentCount === 1 ? 'pending.undo.premise' : block.dependentCount === 2 ? 'pending.undo.premiseMany.one' : 'pending.undo.premiseMany'
    case 'unreadable': return block.path !== undefined ? 'pending.undo.unreadableAt' : 'pending.undo.unreadable'
    case 'member-deleted': return 'pending.undo.memberDeleted'
    default: return 'pending.undo.stale'
  }
}

/** 撤销被挡住的说法要填的依赖方名称和条数、读不出的位置。 */
function undoBlockedParamsOf(block: UndoBlock): Record<string, string | number> | undefined {
  if (block.reason === 'premise') return { name: block.dependents![0]!.name, n: block.dependentCount!, more: block.dependentCount! - 1 }
  return block.reason === 'unreadable' && block.path !== undefined ? { path: block.path } : undefined
}

/** 撤销被挡住、原因自带说法的：在最近删除里、被别的记忆当作依据、有记忆读不出、有成员已彻底删除。 */
const OWN_TEXT_REASONS: ReadonlySet<UndoBlock['reason']> = new Set(['deleted', 'premise', 'unreadable', 'member-deleted'])

/**
 * 撤销被挡住、原因自带说法的：各入口原本把 stale 换成自己那句「之后又改过」的，遇到这几种照通用失败显示（或换成本入口点名的说法），
 * 不说之后又改过。
 */
export const hasOwnUndoText = (failure: Failure) => failure.undoBlock !== undefined && OWN_TEXT_REASONS.has(failure.undoBlock.reason)

/** undoBlock：撤销被挡住的原因（失败结果里带的），撤销的 stale 按它选文案。 */
function localKeyOf(command: MemoryCommand, code: GuiErrorCode, undoBlock?: UndoBlock, busyReason?: BusyReason): LocaleKey | undefined {
  if (command.cmd === 'raise-conflict' && code in RAISE_FAILURE_KEYS) return RAISE_FAILURE_KEYS[code as keyof typeof RAISE_FAILURE_KEYS]
  // 体检、整理主题：这个范围的记忆梦境还原或撤回没做完
  if (code === 'busy' && busyReason === 'restore-unfinished') return 'dreams.restore.unfinishedBusy'
  if ((code === 'stale' || code === 'not-found') && isTidyCommand(command)) return 'library.batch.stale'
  // 改梦境的稿：稿刚被采纳、忽略、整批撤销，或稿、细化的目标不在了
  if ((code === 'stale' || code === 'not-found') && command.cmd === 'draft-edit' && command.dreamDraft !== undefined) return 'dreams.drafts.draftChanged'
  // 改梦境的稿：稿所在的运行记录读不出，或补回稿内容不完整
  if (code === 'failed' && command.cmd === 'draft-edit' && command.dreamDraft !== undefined) return 'dreams.drafts.unreadable'
  switch (code) {
    case 'stale':
      return command.cmd === 'undo' && command.operationId !== undefined ? 'pending.ruleEdit.undoStale'
        : command.cmd === 'prepare-rule-edit' || command.cmd === 'apply-rule-edit' ? 'pending.ruleEdit.stale'
        : command.cmd === 'undo' ? undoBlockedKeyOf(undoBlock)
        : command.cmd === 'restore' ? 'pending.undo.stale'
        : command.cmd === 'ignore-advice' ? 'pending.ignore.stale'
        : command.cmd === 'switch-project' ? 'pending.switch.stale'
        : command.cmd === 'forget' || command.cmd === 'hard-delete' ? 'pending.delete.stale'
        // 采纳记忆梦境的方案：服务端那句话（方案依据已失效、条目留着）原样显示
        : command.cmd === 'resolve' && command.verdict === 'adopt' ? undefined
        // 裁决（「新的替换旧的」）：两条在体检之后改过或不在用，条目留着等下次体检
        : command.cmd === 'resolve' ? 'pending.resolve.stale' : 'pending.edit.stale'
    // 按记忆动手的：要动的记忆已经不在（多半在外面删了），服务端已重写视图。待决项的在前面算别处已处理；
    // 撤销的是这次操作已撤销过、条目已不在或快照过期，原话里只有账本 id，换成本地说法
    case 'not-found': return command.cmd === 'undo' ? 'pending.undo.gone' : 'memoryId' in command || 'memories' in command ? 'pending.memory.gone' : undefined
    case 'secret-critical': return 'pending.edit.secretCritical'
    // 垂直冲突的「给出建议」、按要求生成：这条记忆对应的指令文件读不到，或在体检后改过
    case 'no-baseline': return 'pending.suggestion.noBaseline'
    case 'target-taken':
      return command.cmd === 'undo' ? 'pending.move.undoTaken'
        : command.cmd === 'promote' || command.cmd === 'promote-memory' ? 'pending.promote.taken' : 'pending.move.taken'
    case 'llm-unavailable':
    case 'llm-invalid-output': return LLM_FAILURE_KEYS[code]
    case 'not-editable': return 'pending.ruleEdit.notEditable'
    case 'lock-unavailable': return 'pending.ruleEdit.lockUnavailable'
    case 'claimed': return 'pending.ruleEdit.claimed'
    case 'write-failed': return 'pending.ruleEdit.writeFailed'
    // 连接断了、结果不明：一句中性说法，不带原话
    case 'outcome-unknown': return 'command.outcomeUnknown'
    // 模型报错的原话照常显示
    default: return undefined
  }
}

/**
 * 结果不明：请求发出后连接断了，命令可能已经在服务端做完（网关已触发一次视图重读）。
 * 只留成败的写操作据此换成中性说法 `command.outcomeUnknown`：不重发、不说失败、不走成功回调，控件的值以重读后的视图为准。
 * 请求 Promise 被拒不算在内。
 */
export const isOutcomeUnknown = (result: ExecutionResult): boolean => !result.ok && result.code === 'outcome-unknown'

const isCrossWorkspace = (command: MemoryCommand): command is CrossWorkspaceCommand => CROSS_WORKSPACE_COMMANDS.has(command.cmd as CrossWorkspaceCommand['cmd'])

export function interpret(command: MemoryCommand, result: ExecutionResult): Outcome {
  if (result.ok) return { kind: 'ok', result }
  const { code } = result
  if (result.notRun !== undefined) return local(code, NOT_RUN_KEYS[result.notRun])
  if (code === 'cross-workspace' && isCrossWorkspace(command) && command.allowCrossWorkspace !== true) {
    const workspacePath = result.rejected?.[0]?.workspacePath
    if (workspacePath !== undefined) {
      return { kind: 'confirm-cross', workspacePath, isMove: command.cmd === 'move-memory', resend: { ...command, allowCrossWorkspace: true } }
    }
  }
  if (code === 'has-secret' && command.cmd === 'forget') return { kind: 'confirm-secret', resend: { ...command, cmd: 'hard-delete' } }
  if (code === 'secret-suspected' && (command.cmd === 'edit-memory' || command.cmd === 'merge-memories' || command.cmd === 'apply-edits' || (command.cmd === 'apply-proposal' && command.proposal !== undefined))) {
    return { kind: 'confirm-suspected', resend: { ...command, allowSecret: true } }
  }
  // 改指令文件那一句的应用认领不到：凭据已用掉，卡上自己关掉确认块、写这次没有修改，可以重新准备
  // 「这两条互相矛盾」认领不到：没有建卡，说明原因、可以再试
  if ((code === 'claimed' && !RULE_EDIT_COMMANDS.has(command.cmd) && command.cmd !== 'raise-conflict') || (code === 'not-found' && OPEN_ITEM_COMMANDS.has(command.cmd))) return { kind: 'handled-elsewhere' }
  const key = localKeyOf(command, code, result.undoBlock, result.busyReason)
  const params = command.cmd === 'undo' && code === 'stale' && result.undoBlock !== undefined ? undoBlockedParamsOf(result.undoBlock) : undefined
  const ids = {
    ...(result.memoryIds !== undefined ? { memoryIds: result.memoryIds } : {}),
    ...(result.undoBlock !== undefined ? { undoBlock: result.undoBlock } : {}),
    ...(result.isCredentialLost !== undefined ? { isCredentialLost: result.isCredentialLost } : {}),
    ...(result.notEditable !== undefined ? { notEditable: result.notEditable } : {}),
    ...(result.writeFailure !== undefined ? { writeFailure: result.writeFailure } : {}),
    ...(result.busyReason !== undefined ? { busyReason: result.busyReason } : {}),
  }
  return key !== undefined ? { ...local(code, key), ...(params !== undefined ? { params } : {}), ...ids } : { kind: 'failed', code, detail: result.detail ?? code, isLocalized: false, ...ids }
}

const hasCritical = (texts: readonly string[]) => detectSecrets(texts.join('\n')).some(h => h.severity === 'critical')
/** 改写项写进去的四个面。 */
const editTexts = (ops: ReadonlyArray<{ kind: string } & Partial<{ content: string; name: string; summary: string; tags: string[] }>>) =>
  ops.flatMap(op => (op.kind === 'edit' ? [op.content ?? '', op.name ?? '', op.summary ?? '', (op.tags ?? []).join(' ')] : []))

/**
 * 发出之前就拦下的（与服务端同口径）：直接改、直接合并的新内容四个面，整理所选、按要求应用每个改写项的四个面；让模型改的要求、此前的要求、计划的文字、上一稿四个面；
 * 整理计划的要求、「这两条互相矛盾」的补充说明；按计划出稿的要求和每项的理由、提问、回答；补充要求的要求、此前的要求、上一份方案的说明和稿。
 * 命令文本会进借用会话的日志，含高危密钥的不能发出去；疑似的照常发，改写由服务端回 secret-suspected 再确认。
 */
export function refuseBeforeSend(command: MemoryCommand): Failure | undefined {
  if (command.cmd === 'edit-memory' || command.cmd === 'merge-memories') {
    const { content, name, summary, tags } = command
    return hasCritical([content, name, summary, tags.join(' ')]) ? local('secret-critical', 'pending.edit.secretCritical') : undefined
  }
  if (command.cmd === 'apply-edits' || (command.cmd === 'apply-proposal' && command.proposal !== undefined)) {
    const ops = command.cmd === 'apply-edits' ? command.ops : command.proposal!.ops
    return hasCritical(editTexts(ops)) ? local('secret-critical', 'pending.edit.secretCritical') : undefined
  }
  if (command.cmd === 'draft-proposal') {
    const { previous } = command
    const texts = [command.request, ...(command.priorRequests ?? []), ...(previous !== undefined ? [previous.reason, ...editTexts(previous.ops)] : [])]
    return hasCritical(texts) ? local('secret-critical', 'pending.model.secretCritical') : undefined
  }
  if (command.cmd === 'draft-edit') {
    const { previous, planNote } = command
    const texts = [
      command.request ?? '', ...(command.priorRequests ?? []),
      ...(planNote !== undefined ? [planNote.reason, planNote.question?.text ?? '', planNote.question?.placeholder ?? '', planNote.answer ?? ''] : []),
      ...(previous !== undefined ? [previous.content, previous.name ?? '', previous.summary, ...(previous.tags ?? [])] : []),
    ]
    return hasCritical(texts) ? local('secret-critical', 'pending.model.secretCritical') : undefined
  }
  if (command.cmd === 'plan-edits') return hasCritical([command.request]) ? local('secret-critical', 'pending.model.secretCritical') : undefined
  if (command.cmd === 'raise-conflict') return hasCritical([command.note ?? '']) ? local('secret-critical', 'pending.model.secretCritical') : undefined
  if (command.cmd === 'draft-plan') {
    const texts = [command.request, ...command.ops.flatMap(op => [op.reason, op.question?.text ?? '', op.question?.placeholder ?? '', op.answer ?? ''])]
    return hasCritical(texts) ? local('secret-critical', 'pending.model.secretCritical') : undefined
  }
  return undefined
}
