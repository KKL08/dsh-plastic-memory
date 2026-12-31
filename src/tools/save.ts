import { isInEffect } from '../record-freshness.ts'
import { formatValidity } from '../validity.ts'
import { similarGuide, type SimilarMemory } from '../create-gate.ts'
import type { SaveHints } from '../save-signals.ts'
import type { QueryTokenizerOptions } from '../search/jieba-segmenter.ts'
import type { CallHandle } from '../capabilities/call.ts'
import type { MemoryLogger, MemoryStore } from '../store.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { SnapshotStore } from '../governance/snapshots.ts'
import type { PendingDecisionsStore } from '../governance/decisions.ts'
import type { RelatedRecheckHook } from '../commit-change.ts'
import { isPendingDelegated, type MemoryRecord } from '../record-schema.ts'
import { readIndex, topicDisplayName } from '../topic-index.ts'
import { scopeAt } from '../scope.ts'
import { TOPIC_SCOPE_LABEL } from './search.ts'
import { maskSecretSurface } from '../secrets.ts'
import { hasMessageRef, runSavePipeline, type PipelineResult, type SaveDelegation, type SaveInput, type SupersedeOutcome, type SupersedeResult } from '../pipeline.ts'
import { MEMORY_TOOL_NAMES } from '../contract-codes.ts'
import { anchorFactsOf, excludesPluginEvidence } from '../session-log.ts'
import type { SessionLogs } from '../capabilities/session-logs.ts'
import { checkMessageRef, type QuoteRefDeps } from './quote-ref.ts'

/** memory_save 运行时需要的会话上下文，由宿主会话适配器的 saveContextOf 提供。 */
export interface SaveContext {
  workspacePath: string | undefined
  /** 这场会话用不用全局记忆；不给按用（见 sessionScopeOf）。 */
  usesGlobal?: boolean
  /** turnStartSeq 是证据锚的起点（当轮 turn/start 的 seq）；宿主读不到时缺省，管线回退整会话锚。 */
  session: { id: string; lastSeq: number; turnStartSeq?: number }
  /** 子 agent 会话（delegationDepth ≥ 1）才有，由宿主 header 与投影填；主会话缺省。 */
  delegation?: SaveDelegation
}

/** memory_save 的入参：整条写入的必填项、tags 缺省值都由管线按 action 处理（精确修改时没传的沿用目标记忆的）。 */
export type SaveArgs = SaveInput

/** memory_save 工具的依赖，纯逻辑层与框架绑定层共用。 */
export interface SaveToolDeps {
  /** 新建闸与检索共用分词配置。 */
  tokenizer?: QueryTokenizerOptions
  /** 接线层按会话提供提示记账。 */
  saveHintsIn?: (sessionId: string) => SaveHints
  store: MemoryStore
  log?: MemoryLogger
  registry: TypeRegistry
  /** listSessions 只在核对 messageRef 时用（现查会话表），缺了按这次读不到会话信息处理。 */
  host: { saveContextOf(call: CallHandle): Promise<SaveContext> } & Pick<SessionLogs, 'readSessionLog'> & Partial<Pick<SessionLogs, 'listSessions'>>
  /** 核对 messageRef 用：「不回看」清单、各场对话归哪个项目、原话的读取、原话检索开关，和 memory_source 接的是同一组。 */
  noReview?: QuoteRefDeps['noReview']
  workspacesOf?: QuoteRefDeps['workspacesOf']
  dialogueEvidence?: QuoteRefDeps['dialogueEvidence']
  isDialogueEnabled?: QuoteRefDeps['isDialogueEnabled']
  /** 记忆文件根目录：参数里提到它的工具调用（读记忆文件）不算工具证据。缺省时只排除本插件的工具。 */
  memoryRoot?: string
  /** 家目录：认出记忆根目录的 ~ 写法。 */
  homeDir?: string
  /** 改写、替代前拍快照用（快照先行）；必填，测试传内存实现。 */
  snapshots: SnapshotStore
  /** 改写、替代后记撤销记录（对话卡、右侧栏的「撤销修改」）；生产接线传入已有实例，测试可缺省。 */
  decisions?: PendingDecisionsStore
  /** 新建成功后调用（会话视图的 savedIds：右侧栏「这次新写入的」，接线在 hosts/dsh/apply.ts）。 */
  onSaved?: (sessionId: string, memoryId: string) => void
  /** 子会话新建配额（配置 subagent.maxSavesPerSession），每次调用现读；缺省按管线的默认值。 */
  maxSubagentSaves?: () => number
  /** 状态变化的合并窗口，分钟（配置 history.mergeWindowMinutes），每次调用现读；缺省按落盘原语的默认值。 */
  mergeWindowMinutes?: () => number
  /** 主题数上限（配置 index.maxTopics），每次调用现读；缺省按 INDEX_MAX_TOPICS_DEFAULT。 */
  maxTopics?: () => number
  /** 沿关联发复查信号的钩子（接线层用 relatedRecheckHook 建），交给保存管线；不给就不发。 */
  relatedRecheck?: RelatedRecheckHook
}

/** 成功保存、改写时附在第一行末：记录是过程动作，界面已展示写入的记忆，回复里不必再报。 */
const QUIET_NOTE = '界面已向用户展示这次保存。'
/** 用户在子 agent 对话里明说、存下即生效的，改附这句：主会话只能从子 agent 的回复里知道存了什么。 */
const SUBAGENT_SAVED_NOTE = '在回复里告诉委派方存了哪条（带上 id）。'
const SUBAGENT_UPDATED_NOTE = '在回复里告诉委派方改了哪条（带上 id）。'

/**
 * 把管线结果渲染成给模型看的一段文本，按当前时刻说明是否已生效。开头的「已保存记忆 <id>（<类型>，<作用域>）」「已更新记忆 <id>（<名称>）」
 * 是对话卡解析的格式（client/hosts/dsh/chat/tool-summary.ts），改了要同步那边；更新带名称，是因为只传 edits 的参数里没有名称。
 */
/** 摘要嵌进句子里：去掉摘要自带的句末句号，免得拼出「。。」 */
const summaryClause = (summary: string): string => summary.replace(/[。.]$/u, '')

/** 已更新里的名称：按整条记录判密钥（跨字段的疑似密钥也算），遮掉后折成一行，对话卡按首行解析。 */
const shownName = (record: MemoryRecord): string => maskSecretSurface(record, { severity: 'suspected' }).name.replace(/\s+/g, ' ').trim()

/** 追加式状态变化没有另存历史版本时，接在回执第一行后面的说明。 */
const APPENDED_NOTE = '旧内容都还在正文里，没有另存历史版本。'

/** supersedes 里没接替上的一项接在称呼后面的那半句；跨作用域的详情在 cross-bucket-supersede 警告里。 */
const NOT_SUPERSEDED_TEXT: Record<Exclude<SupersedeResult, 'superseded'>, string> = {
  kept: '已失效，原有关系保留。',
  deleted: '已删除，没有接替。',
  'superseded-elsewhere': '已被别的记录取代，没有接替。',
  'cross-scope': '跨作用域，没有接替。',
  self: '是本次更新的目标自己，没有接替。',
  changed: '写入时被别处改动，没有接替。',
}

/** supersedes 一项的回执句。对话卡按「已接替 」开头的行数统计实际接替的条数。 */
const supersedeLine = (o: SupersedeOutcome): string => o.result === 'superseded'
  ? `已接替 ${o.label}（${o.name}），旧条目不再带入。`
  : `${o.label} ${NOT_SUPERSEDED_TEXT[o.result]}`

/** 带了 messageRef 却要重发的结果（疑似重复、除 messageRef 本身之外的拒绝）末尾加的一行：重发时漏了它，原话出处就丢了。 */
const MESSAGE_REF_RESEND_NOTE = '重发时带上同一个 messageRef。'

/**
 * options.allowMessageRef：参数表里有没有 messageRef（原话检索开着），和 createSaveTool 的同名开关一致；
 * 关着时引导里不提 messageRef，免得模型去传一个没注册的参数。
 */
export function renderSaveResult(result: PipelineResult, args?: Pick<SaveArgs, 'messageRef'>, options: { allowMessageRef?: boolean } = {}): string {
  let text: string
  const futureValidityNote = (result.kind === 'saved' || result.kind === 'updated') && !isInEffect(result.record, Date.now())
    ? `从 ${formatValidity(result.record.validFrom!)} 起才带入对话并可检索。`
    : ''
  switch (result.kind) {
    case 'saved':
      // 子 agent 存下的是待确认记录：没有通知通道，委派方只能从子 agent 的回复里知道，所以要它报出来
      if (isPendingDelegated(result.record)) {
        text = `已保存记忆 ${result.record.id}（${result.record.type}，${result.record.scope}），已存为待确认：${summaryClause(result.record.summary)}。不进主会话注入；在回复里报给委派方（id 和摘要），由它决定接受、改写或丢弃。`
        break
      }
      text = `已保存记忆 ${result.record.id}（${result.record.type}，${result.record.scope}）。${futureValidityNote || '下个会话注入；本会话若触发上下文压缩，压缩后即生效。'}${result.record.delegation === undefined ? QUIET_NOTE : SUBAGENT_SAVED_NOTE}`
      break
    case 'updated':
      // 子 agent 改写自己的待确认记录：仍待确认，同新建一样要它报给委派方
      text = isPendingDelegated(result.record)
        ? `已更新记忆 ${result.record.id}（${shownName(result.record)}）。仍待确认：${summaryClause(result.record.summary)}。不进主会话注入；在回复里报给委派方（id 和摘要），由它决定接受、改写或丢弃。`
        : `已更新记忆 ${result.record.id}（${shownName(result.record)}）。${futureValidityNote}${result.isFromSubagent ? SUBAGENT_UPDATED_NOTE : QUIET_NOTE}`
      // 另起一行：第一行由对话卡解析，不动它
      if (result.isAppended === true) text += `\n${APPENDED_NOTE}`
      break
    case 'duplicate-suspected': {
      const e = result.existing
      const listed = `和已有记忆「${e.name}」（${e.id}）几乎一样，未保存。那条的摘要：${e.summary}`
      text = result.isFromSubagent
        ? `${listed}\n子 agent 改不了这条；有新内容或看法不同，在回复里向委派方说明（带上 ${e.id}），由它决定。`
        : `${listed}\n按情况选一条路：\n- 同一件事又被提到：对 ${e.id} 用 action=update、change=corroborate，只传 id 和 sourceMode${options.allowMessageRef === true ? '（有原话出处时加上 messageRef）' : ''}。\n- 内容有补充或变化：对 ${e.id} 用 action=update，按 memory_save 说明里依次判断的三个问题选 change：refine、correct、state-change 或 replace。\n- 确实是另一件事：在这次 create 上加 force: true 重发。`
      break
    }
    case 'rejected':
      text = `未保存：${result.reason}`
      break
  }

  // 接替结果逐条另起行：第一行由对话卡解析，不动它
  if ((result.kind === 'saved' || result.kind === 'updated') && result.supersedeOutcomes) {
    text += `\n${result.supersedeOutcomes.map(supersedeLine).join('\n')}`
  }

  // 渲染警告行
  if ((result.kind === 'saved' || result.kind === 'updated') && result.warnings) {
    const warnings = result.warnings.map(w => `⚠️ ${w.text}`).join('\n')
    text = `${text}\n${warnings}`
  }

  if (result.kind === 'saved' && result.similar?.length) {
    const topicOf = (e: SimilarMemory) => e.topic === undefined ? '' : ` · 主题：${TOPIC_SCOPE_LABEL[e.topic.scope]}「${e.topic.name}」`
    text += `\n相近的已有记忆：\n${result.similar.map(e => `- ${e.id}「${e.name}」${e.scope === 'global' ? '（全局）' : ''}：${e.summary}${topicOf(e)}`).join('\n')}\n${similarGuide(isPendingDelegated(result.record))}`
  }
  // 子 agent 自行保存撞上重复时不重发，带回委派方
  const isResend = (result.kind === 'duplicate-suspected' && result.isFromSubagent !== true)
    || (result.kind === 'rejected' && result.code !== 'message-ref-invalid' && result.code !== 'message-ref-unavailable')
  if (args !== undefined && hasMessageRef(args) && isResend) text += `\n${MESSAGE_REF_RESEND_NOTE}`
  return text
}

/** 配置里的分钟数换成毫秒；0 是不合并，负数和不是数的按缺省（不给）。 */
function mergeWindowMs(minutes: number | undefined): number | undefined {
  return minutes !== undefined && Number.isFinite(minutes) && minutes >= 0 ? minutes * 60_000 : undefined
}

/**
 * memory_save 工具的真正执行逻辑：解析上下文、归一化候选、跑写入管线。
 * 不依赖任何 dsh 框架包，测试直接调它。
 */
export async function executeSave(
  args: SaveArgs,
  exec: CallHandle,
  deps: SaveToolDeps,
): Promise<PipelineResult> {
  const context = await deps.host.saveContextOf(exec)
  // 当轮是谁开的、有哪类证据：读整份会话日志机械判断，读不到按非用户发起。
  // 轮起点照宿主读到的给，读不到就是不知道，不拿整会话锚的 0 冒充当轮起点
  const { turnStartSeq, lastSeq } = context.session
  const isExcluded = excludesPluginEvidence({ toolNames: MEMORY_TOOL_NAMES, memoryRoot: deps.memoryRoot ?? '', homeDir: deps.homeDir })
  const turn = anchorFactsOf(await deps.host.readSessionLog(context.session.id), { turnStartSeq, lastSeq }, isExcluded)
  const quoteDeps: QuoteRefDeps = {
    host: deps.host, noReview: deps.noReview, workspacesOf: deps.workspacesOf, dialogueEvidence: deps.dialogueEvidence, isDialogueEnabled: deps.isDialogueEnabled, isExcluded,
  }
  const result = await runSavePipeline(args, {
    store: deps.store,
    tokenizer: deps.tokenizer,
    hints: deps.saveHintsIn?.(context.session.id),
    registry: deps.registry,
    // 无条件传真实 workspace 上下文：pipeline 要靠它判断 global 是否降级为候选（scope=global 时
    // 也需要知道当前有没有 workspace 作用域）。global 记忆最终不带 workspacePath 由 pipeline 组装时归 undefined。
    workspacePath: context.workspacePath,
    usesGlobal: context.usesGlobal,
    session: context.session,
    snapshots: deps.snapshots,
    decisions: deps.decisions,
    log: deps.log,
    relatedRecheck: deps.relatedRecheck,
    callId: String(exec.callId ?? ''),
    // 委派信息只从上下文来：args 里同名字段不进候选、也不传到这里
    delegation: context.delegation,
    maxSubagentSaves: deps.maxSubagentSaves?.(),
    mergeWindowMs: mergeWindowMs(deps.mergeWindowMinutes?.()),
    maxTopics: deps.maxTopics?.(),
    turn,
    checkMessageRef: messageRef => checkMessageRef(messageRef, context, quoteDeps),
  })
  if (result.kind === 'updated' && context.delegation !== undefined) return { ...result, isFromSubagent: true }
  if (result.kind === 'saved') deps.onSaved?.(context.session.id, result.record.id)
  if (result.kind === 'saved' && result.similar !== undefined && result.similar.length > 0) {
    return { ...result, similar: await withTopics(result.similar, deps.store, context.workspacePath) }
  }
  return result
}

/**
 * 给相近清单的每条标上所在主题，好让模型照着把新记忆归过去：按清单里出现的作用域各读一次遮盖过的主题索引，按 id 对上主题页。
 * 同一条在两页里取先出现的那页（同注入、检索的分组）；在「未整理」里、不在索引里的不标，「未整理」不能填进 topic。
 * 某个作用域的索引读不出就不标那个作用域的行，保存已经落盘，不因为展示失败。
 */
async function withTopics(similar: readonly SimilarMemory[], store: MemoryStore, workspacePath: string | undefined): Promise<SimilarMemory[]> {
  const topicById = new Map<string, NonNullable<SimilarMemory['topic']>>()
  for (const scope of new Set(similar.map(e => e.scope))) {
    const files = await store.readIndex(scope === 'global' ? { kind: 'global' } : scopeAt(workspacePath), true).catch(() => undefined)
    if (files === undefined) continue
    for (const topic of readIndex(files).topics) {
      const name = topicDisplayName({ name: topic.name, isUnsorted: false })
      for (const id of topic.memberIds) {
        const key = `${scope}\0${id}`
        if (!topicById.has(key)) topicById.set(key, { scope, name })
      }
    }
  }
  return similar.map(e => {
    const topic = topicById.get(`${e.scope}\0${e.id}`)
    return topic === undefined ? e : { ...e, topic }
  })
}
