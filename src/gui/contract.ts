import { z } from 'zod'
import { linkIdsSchema, memoryRecordSchema, optionalInstant } from '../record-schema.ts'
import { sameScope, scopeKey, scopeOfMemory, scopeSchema, type Scope } from '../scope.ts'
import type { LinkKind } from '../storage/table.ts'
import {
  CHECKUP_CAUSE_KINDS, CHECKUP_INITIATORS, CLAIM_HOLDERS, DIRECTORY_NOTE_CODES, IGNORABLE_ADVICE_TYPES, MODEL_CHANGE_KINDS, OVERFLOW_MODES, PROPOSAL_ACTIONS, RETIRED_SCAN_NOTE_CODES, SCAN_NOTE_CODES,
  SUGGESTION_FAILURE_KINDS, RULE_EDIT_BLOCK_REASONS, RULE_EDIT_WRITE_FAILURES, PROPOSAL_SOURCES, BUSY_REASONS,
} from '../contract-codes.ts'

/**
 * 保留期和历史保留规则（叶子模块 retention.ts）：RETENTION_MS 是缺省保留期。视图和运行报告里的 retentionMs 是配置的值：待处理视图、运行报告的 ready 分支必带；
 * 全部记忆视图、最近删除视图可缺省，没有时按 RETENTION_MS；
 * 设置页按同一套校验（resolveRetentionMs、resolveHistoryRetention）写保留天数和历史版本清理开关的天数、说明。
 */
export {
  HISTORY_RETENTION_DEFAULTS, RETENTION_MS, resolveHistoryRetention, resolveRetentionMs, retentionDays,
} from '../retention.ts'

/** memory_search 的 topic 传它列出全部主题（与执行器同一个取值）：对话卡据此把这次调用写成「查看了主题目录」。 */
export { ALL_TOPICS } from '../contract-codes.ts'

/** 密钥遮盖（缺省与注入、视图同一套规则），浏览器半侧给对话卡里来自工具参数的文字用（带 severity: 'suspected'）。 */
export { maskSecrets, maskSecretSurface, type MaskOptions } from '../secrets.ts'

/** 精确修改的匹配与替换（与写入管线同一份）：对话卡按改前快照重算只传 edits 的改写改出来的样子。 */
export { applyEdits, type SaveEdit } from '../edits.ts'

/** 密钥检测（与写入管线同一套规则）：浏览器半侧发命令前预检，命令文本会进借用会话的日志，高危密钥不能先发出去。 */
export { detectSecrets } from '../secrets.ts'

/**
 * GUI 契约（命名契约：视图与命令的标识符只在这一处定义）。服务端 GUI 层与浏览器半侧共用，是叶子：
 * 只 import zod 与其他叶子，且必须能在浏览器里运行（不碰 node:*）。
 * 只有结构和稳定码，没有界面文案；时间一律是毫秒时间戳，「3 天前」「已过期」由客户端按当前时间算。
 * 记忆文字（名称、正文、摘要、标签）进视图前已遮盖密钥片段；文件路径保留原样，供「打开文件」。
 */

/** 视图 schema 的版本号：视图是派生缓存，形状变了就换号，客户端读到不认识的号按「需要刷新」处理。 */
export const GUI_VIEW_VERSION = 27

/** 视图文件所在目录（相对记忆根目录，POSIX 分隔）。 */
export const GUI_VIEW_DIR = '.state/gui'

/** 四个全局视图的文件名。会话视图每个会话一份，见 sessionViewFile。 */
export const GUI_VIEW_FILES = {
  pending: 'pending.json',
  health: 'health.json',
  library: 'library.json',
  deleted: 'deleted.json',
} as const
export type GlobalViewName = keyof typeof GUI_VIEW_FILES

export function sessionViewFile(sessionId: string): string {
  return `session-${encodeURIComponent(sessionId)}.json`
}

const version = z.literal(GUI_VIEW_VERSION)

/**
 * 视图生成时刻（毫秒，写入方进程的时钟）：这次收集开始、读记忆文件之前取，四个全局视图和体检视图都带，同一次收集写出的相同。
 * 在它之前写下的记忆一定反映在视图里（对话卡按全部记忆与最近删除两份视图的这个时刻判彻底删除）。写入器替换文件前读盘上那份，
 * 盘上的更晚就不写，几个进程同开时早收集、晚写完的旧视图不盖掉新的；盘上缺它、或它晚于当前时刻（时钟往回调过）按 0 算。
 * 可缺省：升级前写的视图文件、界面测试手搭的视图没有它。
 */
const generatedAt = z.number().optional()

// —— 共用片段 ——

/** 作用域的身份（形状、判等、标准键、从记忆推作用域）定义在 scope.ts，经这里转出给浏览器半侧。 */
export { sameScope, scopeKey, scopeOfMemory, scopeSchema, type Scope } from '../scope.ts'

const sourceModeSchema = memoryRecordSchema.shape.source.unwrap().shape.sourceMode
const reviewedBySchema = memoryRecordSchema.shape.delegation.unwrap().shape.reviewed.unwrap().shape.by

/** 界面主题色：ella 艾拉主题色（银藤）、blue-whale 大肥鱼主题色（借宿主品牌蓝）。只影响界面强调色。 */
export const ACCENTS = ['ella', 'blue-whale'] as const
export type Accent = (typeof ACCENTS)[number]

/**
 * 项目记忆在「提升为全局」上的状态：candidate = 模型标了全局提升候选、还没处理（体检关闭时不标）；
 * kept-local = 用户选了「留在本项目」（账本里结清的那条还在）。已提升的就是全局记忆，不另标。
 */
export const MEMORY_PROMOTIONS = ['candidate', 'kept-local'] as const
export type MemoryPromotion = (typeof MEMORY_PROMOTIONS)[number]

/** 记忆卡：原文 + 类型 · 作用域 · 来源 · 时间。 */
export const memoryCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  scope: z.enum(['global', 'workspace']),
  workspacePath: z.string().optional(),
  summary: z.string(),
  content: z.string(),
  tags: z.array(z.string()),
  /** 缺省 = 手编 / 无出处。 */
  sourceMode: sourceModeSchema.optional(),
  sourceSessionId: z.string().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastConfirmedAt: z.number(),
  validTo: z.number().optional(),
  /** 子 agent 写入的记忆：第几层子 agent 建的，谁升的档（缺省 = 待确认）。普通记忆不带。 */
  delegation: z.object({ depth: z.number().int().min(1), reviewed: reviewedBySchema.optional() }).optional(),
  /** 记忆文件的绝对路径。 */
  filePath: z.string(),
  /** 卡片提交依据的编辑指纹（editFingerprint，含名称、摘要、正文、标签等内容字段）：直接改时连同 updatedAt 带回去，磁盘上对不上就是卡片加载后被改过。
   *  可缺省：对话卡从工具参数拼出来，没有它。 */
  digest: z.string().optional(),
  /** 四个面含高危密钥（只看高危，与界面遮盖同口径）：界面上的文字是遮盖后的，不给直接改、直接合并。 */
  hasSecret: z.literal(true).optional(),
  /** 提升为全局的状态（见 MEMORY_PROMOTIONS）。只在全部记忆视图里给：对话卡片和右侧栏「这次新写入的」据此就地提示。 */
  promotion: z.enum(MEMORY_PROMOTIONS).optional(),
})
export type MemoryCard = z.infer<typeof memoryCardSchema>

/**
 * 直接合并时保留哪条：一条全局一条项目时保留全局那条；同一作用域（或两个不同项目）保留创建较早的，同时创建按 id。
 * 服务端按它决定保留哪条，界面按它预填名称和摘要。
 */
export function mergeKeeperIndex(memories: readonly [MergeSide, MergeSide]): 0 | 1 {
  const [a, b] = memories
  if (a.scope !== b.scope) return a.scope === 'global' ? 0 : 1
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 0 : 1
  return a.id <= b.id ? 0 : 1
}
type MergeSide = Pick<MemoryCard, 'id' | 'scope' | 'createdAt'>

// —— 超出上限 ——

/** 自动放宽：用量超过上限后，每档把上限放宽 25%。 */
export const OVERFLOW_STEP = 0.25

/** 用量落在自动放宽的第几档：没超上限（或上限不是正数）为 0；超过上限 × (1 + 0.25(n-1)) 为第 n 档。 */
export function relaxedTier(usedTokens: number, budget: number): number {
  if (!(budget > 0) || usedTokens <= budget) return 0
  return Math.ceil(((usedTokens - budget) / OVERFLOW_STEP) / budget)
}

/** 第 tier 档放宽到的上限，取整；账本说明、超限卡、用量条都写这个数。 */
export function relaxedCap(budget: number, tier: number): number {
  return Math.round(budget * (1 + OVERFLOW_STEP * tier))
}

// —— 待处理 ——

/**
 * 待处理项的级别，按显示顺序，界面上叫三档：严重 must-fix（放着会泄露）、需处理 your-call（要你定、或要你动手修好）、
 * 建议关注 advice（影响有限，不处理也不出错，整理后体检分更高；不亮圆点、不算进件数，口径见 isAwaitingDecision）。
 * 每个待处理项属于且只属于一级；以后加级别时往这里追加。
 */
export const PENDING_LEVELS = ['must-fix', 'your-call', 'advice'] as const
export type PendingLevel = (typeof PENDING_LEVELS)[number]

/**
 * 按级别排：同一级内的先后即视图里的先后。体检挂账的四种新发现：依据已变（premise-changed）、跨项目重复（cross-duplicate）归需处理，
 * 漏记的变化（missed-change）、例外提示（exception）归建议关注。记忆梦境交给用户的稿（dreams-draft）归建议关注、排在最后。
 */
export const PENDING_ITEM_KINDS = [
  'secret', 'unreadable-file', 'important-pending', 'conflict-horizontal', 'conflict-vertical', 'premise-changed', 'cross-duplicate', 'promote-candidate', 'overflow',
  'missed-change', 'exception', 'global-default', 'advice', 'dreams-draft',
] as const
export type PendingItemKind = (typeof PENDING_ITEM_KINDS)[number]

/** 每类待处理项归哪一级（写死，客户端不另行推导）。 */
export const PENDING_LEVEL_OF_KIND = {
  'secret': 'must-fix',
  'unreadable-file': 'your-call',
  'important-pending': 'your-call',
  'conflict-horizontal': 'your-call',
  'conflict-vertical': 'your-call',
  'premise-changed': 'your-call',
  'cross-duplicate': 'your-call',
  'promote-candidate': 'your-call',
  'overflow': 'your-call',
  'missed-change': 'advice',
  'exception': 'advice',
  'global-default': 'advice',
  'advice': 'advice',
  'dreams-draft': 'advice',
} as const satisfies Record<PendingItemKind, PendingLevel>

/**
 * 建议整理项的问题类型，按显示顺序。除 stale 外与体检发现（governance/schema.ts FINDING_TYPES）同名：
 * expired / bloat / orphan 由规则检查实时算；redundancy / misplaced / unclear 取该作用域上次语义体检的缓存（体检关闭时不出）；
 * stale = 超过类型衰退期没确认（健康分的新鲜度）。
 */
export const ADVICE_TYPES = ['expired', 'bloat', 'redundancy', 'orphan', 'misplaced', 'unclear', 'stale'] as const
export type AdviceType = (typeof ADVICE_TYPES)[number]

/** 能「忽略」的建议类型：除「很久没确认」外都能（它的出路是「仍然有效」或删除）。名字定义在 contract-codes（治理侧同用）。 */
export { IGNORABLE_ADVICE_TYPES, type IgnorableAdviceType } from '../contract-codes.ts'

/** 能「让模型改」（内容重复是「让模型合并」）的建议类型：服务端按它给默认要求，界面按它出按钮。放错层不在其中：改写不换作用域，它只问挪不挪。 */
export const MODEL_EDIT_ADVICE_TYPES = ['bloat', 'redundancy', 'unclear'] as const satisfies readonly AdviceType[]
export type ModelEditAdviceType = (typeof MODEL_EDIT_ADVICE_TYPES)[number]

/**
 * 「算不算待处理」的唯一口径：级别不是建议关注就算（严重 + 需处理）。待处理页签和左栏的件数、宿主侧栏图标的圆点、
 * 设置页状态卡、右侧栏「本项目还有 N 处待处理」、体检结果的新增件数都按它数，不各自按卡种另判。类型守卫：判过的条目级别收窄成严重、需处理两档。
 */
export function isAwaitingDecision<T extends Pick<PendingItem, 'level'>>(item: T): item is T & { level: Exclude<PendingLevel, 'advice'> } {
  return item.level !== 'advice'
}

const levelOf = <K extends PendingItemKind>(kind: K) => z.literal(PENDING_LEVEL_OF_KIND[kind])

/** 处理方案的结论代码（名字定义在 contract-codes，账本同用）。 */
export { HORIZONTAL_PROPOSAL_ACTIONS, PROPOSAL_ACTIONS, VERTICAL_PROPOSAL_ACTIONS, verdictOfAction, type ProposalAction } from '../contract-codes.ts'
/** 冲突类卡片的模型动作集合、直接裁决集合、「一条全局一条项目」（定义在 contract-codes，服务端生成和应用同用）。 */
export { CONFLICT_DIRECT_VERDICTS, conflictDirectVerdicts, conflictModelActions, isGlobalProjectPair, type ConflictDirectVerdict } from '../contract-codes.ts'

/**
 * 处理方案对一条记忆的操作：edit 改写成这一稿（四个面，写进去的样子），forget 删除，keep 不动。
 * 处理方案对涉及的每条记忆各有一项，按条目的记忆顺序（横向冲突依次是 A、B）。账本存盘的形状另有一份，视图经映射给出。
 */
export const proposalOpSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('edit'), memoryId: z.string(), content: z.string(), name: z.string(), summary: z.string(), tags: z.array(z.string()) }),
  z.object({ kind: z.literal('forget'), memoryId: z.string() }),
  z.object({ kind: z.literal('keep'), memoryId: z.string() }),
])
export type ProposalOp = z.infer<typeof proposalOpSchema>

/**
 * 处理建议（模型给一条待处理项的结论，见词表「处理建议」）：id 每次生成一个新的；处理方案（结论、一句理由、逐条操作）；
 * isSourced 是否回查过出处（由服务端设定）。只在依据版本和此刻对得上时进视图。理由已遮疑似密钥；改写稿进视图前按卡片口径遮高危密钥。
 * baselineWorkspace：垂直冲突的建议是按哪份指令文件给的（这条记忆的项目路径，全局记忆为 'global'），只作说明；在哪个会话里都能采纳。
 */
export const suggestionSchema = z.object({
  id: z.string(),
  action: z.enum(PROPOSAL_ACTIONS),
  reason: z.string(),
  ops: z.array(proposalOpSchema),
  isSourced: z.boolean(),
  baselineWorkspace: z.string().optional(),
  /** 结论 edit-rule：要改的那份指令文件的文件名、生成建议时的整行、改后的正文、改后的整行（都已按卡片口径校验和遮盖，见 views.ts）。 */
  ruleEdit: z.object({ fileName: z.string(), beforeLine: z.string(), replacement: z.string(), afterLine: z.string() }).optional(),
})
export type Suggestion = z.infer<typeof suggestionSchema>
/** 处理方案的来源：按建议，或按要求（名字定义在 contract-codes，账本同用）。 */
export { PROPOSAL_SOURCES, type ProposalSource } from '../contract-codes.ts'
/** 体检、整理主题回正忙时另带的原因（失败结果的 busyReason）。 */
export { BUSY_REASONS, type BusyReason } from '../contract-codes.ts'
export type { ClaimHolder } from '../contract-codes.ts'

/**
 * 按要求生成的处理方案的依据版本（draft-proposal 生成时读到的两条）：条目的冲突指纹，每条记忆的完整内容指纹（覆盖所有会写回的字段）
 * 和作用域键（缺省的一律算对不上），按条目的记忆顺序。界面不解读它，应用时原样带回，服务端据此核对两条在生成后没被改过、写入时锁内再比一次。
 */
export const proposalBasisSchema = z.object({
  conflictFingerprint: z.string().optional(),
  memories: z.array(z.object({ memoryId: z.string(), fingerprint: z.string(), scopeKey: z.string().optional() })),
  /** 垂直冲突：生成时用的指令文件所属和基线指纹，应用时按这条记忆此刻对应的指令文件核对指纹。 */
  baseline: z.object({ workspace: z.string(), fingerprint: z.string() }).optional(),
})
/**
 * 按要求生成的处理方案（补充要求）：结论、一句说明、逐条操作（同处理建议），加依据版本。只在界面和命令之间来回，不落盘。
 * 结论 edit-rule 时带 ruleEdit（生成时那一行的整行、改后正文、改后整行、标题路径、文件名），没有记忆操作；应用前先 prepare-rule-edit。
 * 改后整行只给卡片对照用，准备和应用都按现读的文件重算，不用它。
 */
export const requestedProposalSchema = z.object({
  action: z.enum(PROPOSAL_ACTIONS),
  reason: z.string(),
  ops: z.array(proposalOpSchema),
  basis: proposalBasisSchema,
  ruleEdit: z.object({ beforeLine: z.string(), replacement: z.string(), afterLine: z.string(), headings: z.array(z.string()), fileName: z.string() }).optional(),
})
export type RequestedProposal = z.infer<typeof requestedProposalSchema>

/**
 * 处理建议没生成成的原因（kind 见 SUGGESTION_FAILURE_KINDS）：hostCode 是宿主给的错误码，message 是脱敏后的原话（鉴权错误不留原话）。
 * 模型判断不了（undecided）、自动体检名额用完（quota-exhausted）、垂直冲突缺基线（no-baseline）不算生成失败，视图里是单独的原因码，不在这里出现。
 */
export const suggestionFailureCauseSchema = z.object({
  kind: z.enum(SUGGESTION_FAILURE_KINDS).exclude(['undecided', 'quota-exhausted', 'no-baseline']),
  hostCode: z.string().optional(),
  message: z.string().optional(),
})
export type SuggestionFailureCause = z.infer<typeof suggestionFailureCauseSchema>

/**
 * 待处理项没有处理建议的原因码：has-secret 任一条含高危密钥（原文不发给模型）；not-generated 还没生成；
 * failed 最近一次没生成成（带原因 cause）；undecided 模型判断不了哪条对（带它说明的理由 reason，已遮疑似密钥），不给结论、由用户自己选；
 * quota-exhausted 自动体检这次的建议名额用完，没轮到它；no-baseline 垂直冲突缺基线（这条记忆对应的指令文件取不到或不存在）。
 * 没有可用模型由界面按现有规则自己判断，不进原因码。以后的原因往这里追加。
 */
export const NO_SUGGESTION_CODES = ['has-secret', 'not-generated', 'failed', 'undecided', 'quota-exhausted', 'no-baseline'] as const
export type NoSuggestionCode = (typeof NO_SUGGESTION_CODES)[number]
export const noSuggestionSchema = z.object({ code: z.enum(NO_SUGGESTION_CODES), cause: suggestionFailureCauseSchema.optional(), reason: z.string().optional() })
export type NoSuggestion = z.infer<typeof noSuggestionSchema>

/** 回查出处的结果：checked 两边都读到、核实过；unreadable 有一边读不到；unchecked 这次没读（超出回查上限，或核实没做成）。 */
export const SOURCE_CHECKS = ['checked', 'unreadable', 'unchecked'] as const
export type SourceCheck = (typeof SOURCE_CHECKS)[number]

/**
 * resolve 命令收的裁决值：冲突的全部取值，加体检新发现的忽略（dismiss）和「重要、等你定」的采纳记忆梦境的方案（adopt）。
 * 每种待处理项能用哪几个由服务端按种类核对，表外的组合回 invalid-args；as-versions 要带 current。
 */
export const RESOLVE_VERDICTS = ['keep-left', 'keep-right', 'keep-both', 'dismiss', 'not-conflict', 'exception', 'as-versions', 'adopt'] as const
export type ResolveVerdict = (typeof RESOLVE_VERDICTS)[number]

/**
 * 「重要、等你定」卡上展示的记忆梦境方案（只有标准形状的才给，见 governance/dreams-proposal.ts）。文字出视图前已遮盖，界面按纯文本显示。
 * change：state-change 旧的一条并成 newerId 那条的历史版本；correct 按 draft 改写 targetId 那条。
 * excerpts 只有说话方、文字、事件时刻 at（毫秒，账本里没有或是坏值时缺省）和 sessionIndex（条目内按会话第一次出现的先后从 0 编号，
 * 界面拿它认「同一次对话」），不带会话 id 和事件序号；旧的一方用出处时间当上限时，olderBoundAt 是上限那一刻（界面按语言写成说明），
 * olderBoundNote 是上一版账本里存成整句的说明（照原样显示）。
 * draft 只含方案补丁里出现的字段（正文必有），没出现的字段不改、不显示。采纳时界面不回传任何内容，服务端按账本里的方案落盘。
 */
export const dreamsProposalViewSchema = z.object({
  change: z.enum(['state-change', 'correct']),
  newerId: z.string(),
  reason: z.string(),
  excerpts: z.array(z.object({ speaker: z.enum(['user', 'tool']), text: z.string(), at: z.number().optional(), sessionIndex: z.number().optional() })),
  olderBoundNote: z.string().optional(),
  olderBoundAt: z.number().optional(),
  draft: z.object({ targetId: z.string(), content: z.string(), name: z.string().optional(), summary: z.string().optional() }).optional(),
})
export type DreamsProposalView = z.infer<typeof dreamsProposalViewSchema>

/**
 * 「几个项目另有规定」卡上的一个项目：项目路径（原样），它对这条全局记忆的几处规定（规则给文件的显示路径和原话，项目记忆只给原话；
 * 原话取不到为空串），最多三处，moreCount 是没列出的处数。文件名、原话出视图前已遮高危密钥、折成一行、截短。
 */
export const defaultProjectViewSchema = z.object({
  workspace: z.string(),
  counterparts: z.array(z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('rule'), file: z.string(), quote: z.string() }),
    z.object({ kind: z.literal('memory'), quote: z.string() }),
  ])),
  moreCount: z.number().int().nonnegative(),
})
export type DefaultProjectView = z.infer<typeof defaultProjectViewSchema>

/** 指令文件里的一句：file 是文件的显示路径（拆不出时为空），text 是那一句原文，path 是文件的绝对路径（有才能打开）。 */
export const baselineLineSchema = z.object({ file: z.string(), text: z.string(), path: z.string().optional() })
export type BaselineLine = z.infer<typeof baselineLineSchema>

/** 内容过长的上限（字）：同体检规则检查的口径，卡上「理由：」用它；服务端由测试核对两边一致。 */
export const BLOAT_LIMIT_CHARS = 2000

/** 报告里依据的一条消息（已遮盖、折成一行、截短）。 */
const reportExcerptSchema = z.object({ sessionId: z.string(), seq: z.number(), speaker: z.string(), text: z.string() })
export type ReportExcerpt = z.infer<typeof reportExcerptSchema>

/** 记忆梦境交给用户的一份稿：所在的批次条目、稿的 id，来源 review（缺省）或 drill，同 review-drafts。 */
export const dreamDraftRefSchema = z.object({ decisionId: z.string(), itemId: z.string(), source: z.enum(['review', 'drill']).optional() })
export type DreamDraftRef = z.infer<typeof dreamDraftRefSchema>

/**
 * 一份梦境稿的身份：批次 id + 来源 + 稿的 id。同一批里回看补记的稿和下钻稿的 id 各自编号，可能相同，所以带上来源；
 * 不写来源的按回看补记认（同 review-drafts）。待处理项的键和跳到某一份稿都用它，只在这里拼。
 */
export function dreamDraftKey(ref: DreamDraftRef): string {
  return `draft:${ref.decisionId}|${ref.source ?? 'review'}:${ref.itemId}`
}

/** 待处理里梦境稿的种类：回看补记的 create 新建、corroborate 补出处、update 更新，补缺口的 refine 补充，两处的 recovered 补回历史版本。 */
export const DREAM_DRAFT_KINDS = ['create', 'corroborate', 'update', 'refine', 'recovered'] as const
export type DreamDraftKind = (typeof DREAM_DRAFT_KINDS)[number]

/** 待处理项。冲突、体检的四种新发现、提升候选、超限来自待决账本（带 decisionId）；密钥、读不出的文件与建议整理从预读数据派生，不入账本。
 *  冲突一方定位不到时为 null（账本悬空引用，裁决会报错）。 */
export const pendingItemSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('secret'), level: levelOf('secret'), memory: memoryCardSchema }),
  z.object({
    kind: z.literal('conflict-horizontal'), level: levelOf('conflict-horizontal'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    left: memoryCardSchema.nullable(), right: memoryCardSchema.nullable(),
    /** 决定前 agent 按哪条来：快照注入的排序（confidence 降序 → lastConfirmedAt 降序）排在前的一方；两方都找不到时缺省。 */
    preferredId: z.string().optional(),
    /** 处理建议：依据版本和此刻对得上才有。和 noSuggestion 恰好有一个；一方定位不到时两个都缺省。 */
    suggestion: suggestionSchema.optional(),
    /** 没有处理建议的原因。 */
    noSuggestion: noSuggestionSchema.optional(),
    /** 体检之后正在给它生成建议（排队或生成中）：写视图的那个进程的进程内状态，别的进程写的视图里没有。和 noSuggestion 并存。 */
    isGeneratingSuggestion: z.literal(true).optional(),
    /** 成员按账本的「作用域 + id」认，有一方的副本认不出（旧条目没记作用域、记的作用域里已没有这份或这次没读到）：要重新体检后再处理。其余情形缺省。 */
    isMemberUnlocated: z.literal(true).optional(),
    /** 报出前回查两边出处的结果（见 SOURCE_CHECKS）；没回查过的（旧条目、没接回查的入口）缺省。 */
    sourceCheck: z.enum(SOURCE_CHECKS).optional(),
    /**
     * 和记忆梦境有关的说明（见 views.ts dreamsNoteOf）：reviewed 梦境核实过这一对、拿不准，依据没变就不再看；
     * pending 两条同在一个梦境范围、条目记了两条的范围，梦境下一轮拿得起它。其余缺省；不认识的取值按缺省。只是说明，不影响分组、圆点和件数。
     */
    dreamsNote: z.enum(['reviewed', 'pending']).optional().catch(undefined),
    /** 用户在记忆查看里手动指出的这一对（条目带标记）。 */
    isUserRaised: z.literal(true).optional().catch(undefined),
    /** 手动指出时这一对为什么不在待处理里（建卡时定下的分类）；expired 带那一条此刻的名字。指向的记忆读不到时缺省。 */
    missReason: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('ruled-out') }),
      z.object({ kind: z.literal('expired'), name: z.string() }),
      z.object({ kind: z.literal('not-flagged') }),
    ]).optional().catch(undefined),
  }),
  z.object({
    kind: z.literal('conflict-vertical'), level: levelOf('conflict-vertical'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    memory: memoryCardSchema.nullable(), baselineRef: z.string(),
    /** 指令文件那一句（出处串拆好的；旧条目整串当原文、文件为空）。旧视图没有，卡上退回整串。 */
    baseline: baselineLineSchema.optional(),
    /** 对规则条的矛盾：这一格归哪个范围（全局记忆对某个项目指令文件的归那个项目）。有它时卡片只属于这个范围；旧形状的条目没有。 */
    ruleOwner: scopeSchema.optional(),
    /** 处理建议（同横向；视图只核对记忆那一半，基线那一半采纳时核对）。和 noSuggestion 恰好有一个；记忆定位不到时两个都缺省。 */
    suggestion: suggestionSchema.optional(),
    noSuggestion: noSuggestionSchema.optional(),
    isGeneratingSuggestion: z.literal(true).optional(),
    /** 同横向。 */
    isMemberUnlocated: z.literal(true).optional(),
  }),
  /** 依据已变：decision 记下的前提 premise 改过了，复查这个决定还成不成立。一方定位不到时为 null。 */
  z.object({
    kind: z.literal('premise-changed'), level: levelOf('premise-changed'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    decision: memoryCardSchema.nullable(), premise: memoryCardSchema.nullable(),
    /** 同横向冲突。 */
    isMemberUnlocated: z.literal(true).optional(),
  }),
  /**
   * 跨项目重复：几个项目各记了同一件事，memories 按条目顺序、各在它记下的项目里（卡片的 workspacePath）。
   * promoteId：体检建议升为全局的那条（这一组里的一条），没有建议时缺省。有一条已不在它记下的项目时不出这一项（等下次体检清掉）；
   * 那个项目这次没读全、没读到它时照常出，那一条为 null（读不全不下「不在了」的结论）。
   */
  z.object({
    kind: z.literal('cross-duplicate'), level: levelOf('cross-duplicate'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    memories: z.array(memoryCardSchema.nullable()).min(2), promoteId: z.string().optional(),
  }),
  z.object({
    kind: z.literal('promote-candidate'), level: levelOf('promote-candidate'), decisionId: z.string(), firstSeenAt: z.number(),
    memory: memoryCardSchema.nullable(),
  }),
  /** 超出上限：relax 第 tier 档（放宽到上限 × (1 + 0.25 × tier)）；strict 用到 95%（tier 为 0）。workspacePath 缺省 = 无项目的会话。 */
  z.object({
    kind: z.literal('overflow'), level: levelOf('overflow'), decisionId: z.string(), firstSeenAt: z.number(),
    mode: z.enum(OVERFLOW_MODES), tier: z.number().int().nonnegative(), workspacePath: z.string().optional(),
  }),
  /**
   * 漏记的变化：两条说的是同一件事的新旧状态。current 是体检建议留作当前状态的那条（这一对里的一条），没有建议时缺省。
   * 一方定位不到时为 null。
   */
  z.object({
    kind: z.literal('missed-change'), level: levelOf('missed-change'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    left: memoryCardSchema.nullable(), right: memoryCardSchema.nullable(), current: z.string().optional(),
    /** 同横向冲突。 */
    isMemberUnlocated: z.literal(true).optional(),
    /** 同横向冲突的 reviewed；这种卡不写梦境下一轮会处理。 */
    dreamsNote: z.literal('reviewed').optional().catch(undefined),
  }),
  /**
   * 例外提示：范围更窄的一条另有做法。横向是两条记忆；纵向是一条记忆加指令文件里的出处 baselineRef。
   * 定位不到的记忆为 null。
   */
  z.object({
    kind: z.literal('exception'), level: levelOf('exception'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    memories: z.array(memoryCardSchema.nullable()).min(1), baselineRef: z.string().optional(),
    /** 对规则条的例外：同 conflict-vertical 的 ruleOwner。 */
    ruleOwner: scopeSchema.optional(),
    /** 同横向冲突。 */
    isMemberUnlocated: z.literal(true).optional(),
  }),
  /**
   * 「几个项目另有规定」：一条全局记忆在两个以上项目里另有规定（体检收尾按例外表挂）。只告知，只有「保留」（resolve 带 keep）一种处理。
   * cardFingerprint 是条目此刻的卡指纹，「保留」时原样带回；memory 是这条记忆的全局副本；projects 是卡挂出或上次更新时记下的项目清单。
   * 只属于全局范围；全局副本读不到、不在用、扫描指纹和卡上记的不同时不出卡。
   */
  z.object({
    kind: z.literal('global-default'), level: levelOf('global-default'), decisionId: z.string(), cardFingerprint: z.string(),
    memory: memoryCardSchema, projects: z.array(defaultProjectViewSchema),
  }),
  /**
   * 「重要、等你定」：记忆梦境核实过、交给用户的一对（原是冲突或漏记的变化，fromKind），cause 是为什么没直接处理
   * （important 改的是重要记忆，locked 任一方锁定）。left、right 按条目记下的副本认，读不到为 null（同横向冲突）。
   * verdicts：这张卡此刻能用的裁决（服务端算好，界面只照它出按钮）：成员身份定不了或读不到时只有 dismiss，方案不标准时没有 adopt。
   * scopes：条目归哪些范围，由账本里定得了身份的成员副本去重得到，不看 left、right 读没读到；成员身份定不了时为空，只在「全部」里。
   * proposal 见 dreamsProposalViewSchema；hasUnshownProposal：条目带着方案但不是标准形状，卡上写明展示不了。
   */
  z.object({
    kind: z.literal('important-pending'), level: levelOf('important-pending'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    left: memoryCardSchema.nullable(), right: memoryCardSchema.nullable(),
    isMemberUnlocated: z.literal(true).optional(),
    fromKind: z.enum(['conflict', 'missed-change']),
    cause: z.enum(['important', 'locked']),
    verdicts: z.array(z.enum(RESOLVE_VERDICTS)),
    scopes: z.array(scopeSchema),
    proposal: dreamsProposalViewSchema.optional(),
    hasUnshownProposal: z.literal(true).optional(),
  }),
  /**
   * 记忆梦境交给用户的一份稿（展开见 gui/dream-drafts.ts）：此刻能采纳的才出，处理过的、所在运行整次撤销过的、上一版写的没有 id 的不出。
   * ref 带来源，采纳、忽略、交给模型改时原样带回。文字（name、summary、content、target 的名字和原文）已遮盖，按纯文本显示：
   * 回看补记的稿 name、type、summary、content 都是稿的；下钻稿 name 是目标那条的名字（读不到时缺省），content 是补上后的内容，
   * summary 是稿带的摘要（补回的那一版必有，细化可缺省）。provenance：回看补记的稿模型给的来历（开放取值，stated 是用户说过）。
   * reason：更新稿或下钻稿的理由。isGlobalCandidate：回看补记的稿建议放进全局。
   * target：稿作用的那条记忆（补证、更新、细化、补回；新建没有）：所在范围、名字、现在的正文和类型，读不到时只有 memoryId 和 scope。
   * isGone：它已经不在了（所在范围读全了也找不到，或已进最近删除、被取代）；所在范围有文件读不出、找不到它时不带。
   * related：新建稿关系判断里的那条已有记忆（relation 开放取值，conflict 是矛盾），名字读不到时缺省。
   * runAt：这次运行收尾的时刻；conversationAt：回看补记的稿依据的消息里最晚的事件时刻，消息都没记时刻、下钻稿没有。
   * scopes：运行所在的范围和目标所在的范围，去重，运行的在前。excerpts：依据节选（已遮盖）。
   */
  z.object({
    kind: z.literal('dreams-draft'), level: levelOf('dreams-draft'), ref: dreamDraftRefSchema, draftKind: z.enum(DREAM_DRAFT_KINDS),
    runAt: z.number(), conversationAt: z.number().optional(), scopes: z.array(scopeSchema).min(1),
    name: z.string().optional(), type: z.string().optional(), summary: z.string().optional(), content: z.string(),
    provenance: z.string().optional(), reason: z.string().optional(), isGlobalCandidate: z.literal(true).optional(),
    target: z.object({
      memoryId: z.string(), scope: scopeSchema, name: z.string().optional(), original: z.string().optional(), type: z.string().optional(), isGone: z.literal(true).optional(),
    }).optional(),
    related: z.object({ memoryId: z.string(), scope: scopeSchema, relation: z.string(), name: z.string().optional() }).optional(),
    excerpts: z.array(reportExcerptSchema),
  }),
  z.object({
    kind: z.literal('unreadable-file'), level: levelOf('unreadable-file'), layer: scopeSchema,
    filePath: z.string(), relativePath: z.string(),
    /** 解析器原话。 */
    error: z.string(),
  }),
  /**
   * 建议整理：每次生成视图时现算，不入账本。身份 = type + 涉及的记忆 id（memories 的 id，成对的按 id 排序）。
   * redundancy 一般是两条（互相重复）；只有一条时是和指令文件（AGENTS.md 等）重复。其余类型每项一条记忆。
   */
  z.object({
    kind: z.literal('advice'), level: levelOf('advice'), type: z.enum(ADVICE_TYPES),
    memories: z.array(memoryCardSchema).min(1),
    /** 语义体检来的（内容重复、放错层、表述不清）：命中那条发现的说明，卡上「理由：」照纯文本显示；规则类和很久没确认没有，旧视图也没有。不参与身份。 */
    reason: z.string().optional(),
    /** 和指令文件重复的一条：指令文件里重复的那一句（同垂直冲突的 baseline）；发现里没有出处串、旧视图没有。 */
    baseline: baselineLineSchema.optional(),
  }),
])
export type PendingItem = z.infer<typeof pendingItemSchema>

/**
 * 待处理项的身份（判新增、「全部」里去重）：账本来的按条目 id；密钥按作用域 + 记忆 id；读不出的文件按路径；
 * 建议整理按类型 + 排序后的记忆 id；梦境稿按 dreamDraftKey（同一批次的几份稿批次 id 相同，不能只按条目 id）。服务端和客户端共用。
 */
export function pendingItemKey(item: PendingItem): string {
  switch (item.kind) {
    case 'secret': return `secret:${item.memory.scope}:${item.memory.workspacePath ?? ''}:${item.memory.id}`
    case 'unreadable-file': return `unreadable-file:${item.filePath}`
    case 'advice': return `advice:${item.type}:${item.memories.map(m => m.id).sort().join(',')}`
    case 'dreams-draft': return dreamDraftKey(item.ref)
    default: return `decision:${item.decisionId}`
  }
}

/**
 * 待处理项属于哪些范围（全局或某个项目；「全部」包含一切，不在返回里），不重复，按出现先后。服务端和客户端共用：
 * 记忆类条目和基线冲突按记忆所在作用域；冲突按双方各自的作用域（全局和项目之间的属于两个范围）；超限按它的作用域
 * （没有项目的会话归全局）；读不出的文件按所在目录；建议整理按涉及记忆各自的作用域；梦境稿按运行和目标所在的范围。定位不到作用域的记忆不算。
 */
export function pendingItemScopes(item: PendingItem): Scope[] {
  const scopes = ((): Array<Scope | undefined> => {
    // 对规则条的卡只属于它那一格的归属范围，不和卡片上记忆的作用域取并集（记忆读不到时也一样）
    if ((item.kind === 'conflict-vertical' || item.kind === 'exception') && item.ruleOwner !== undefined) return [item.ruleOwner]
    switch (item.kind) {
      case 'unreadable-file': return [item.layer]
      case 'global-default': return [{ kind: 'global' }]
      case 'important-pending': case 'dreams-draft': return item.scopes
      case 'overflow': return [item.workspacePath === undefined ? { kind: 'global' } : { kind: 'workspace', workspacePath: item.workspacePath }]
      case 'conflict-horizontal':
      case 'missed-change': return [item.left, item.right].map(m => m === null ? undefined : scopeOfMemory(m))
      case 'premise-changed': return [item.decision, item.premise].map(m => m === null ? undefined : scopeOfMemory(m))
      case 'exception':
      case 'cross-duplicate': return item.memories.map(m => m === null ? undefined : scopeOfMemory(m))
      case 'advice': return item.memories.map(scopeOfMemory)
      default: return [item.memory === null ? undefined : scopeOfMemory(item.memory)]
    }
  })()
  const out: Scope[] = []
  for (const scope of scopes) if (scope !== undefined && !out.some(s => sameScope(s, scope))) out.push(scope)
  return out
}

/** 待处理项的来源：checkup 体检发现的，dreams 记忆梦境交给用户定的。界面叫「体检」「记忆梦境」。 */
export const PENDING_SOURCES = ['checkup', 'dreams'] as const
export type PendingSource = (typeof PENDING_SOURCES)[number]

/**
 * 待处理项来自哪里，由卡种唯一决定（不进视图字段）：「重要、等你定」（梦境核实过、没直接处理的一对）和梦境稿是记忆梦境，其余是体检。
 * 服务端和客户端共用；按来源筛选、数各来源的件数都用它。
 */
export function pendingItemSource(item: Pick<PendingItem, 'kind'>): PendingSource {
  return item.kind === 'important-pending' || item.kind === 'dreams-draft' ? 'dreams' : 'checkup'
}

/** 左栏图标圆点：密钥红点盖过琥珀点；读不出的文件、建议整理不亮点。 */
export const PENDING_DOTS = ['none', 'amber', 'red'] as const

/** 待处理（全部作用域），按 PENDING_ITEM_KINDS 顺序（先按级别）、同类按 firstSeenAt 升序；建议整理按 ADVICE_TYPES、作用域（global 在前）、名称排。 */
export const pendingViewSchema = z.object({
  version,
  generatedAt,
  dot: z.enum(PENDING_DOTS),
  items: z.array(pendingItemSchema),
  /** 类型 id → 显示名（注册表的 label），供记忆卡元信息；认不出的类型显示 id。 */
  typeLabels: z.record(z.string(), z.string()),
  /**
   * 待决账本这次没读全（有条目读不出、目录读不了、读取出错）：items 只是读到的那些，件数可能不全，界面不能当成 0 或「没有要处理的事」。
   * 读全时没有这个键。不知道坏的是哪个范围，所以对所有范围都算。
   */
  isIncomplete: z.literal(true).optional(),
  /** 保留期（毫秒，配置 retention.days 折算）：卡上写「N 天内可恢复」按它算，界面不另取别的视图。 */
  retentionMs: z.number(),
})
export type PendingView = z.infer<typeof pendingViewSchema>

/**
 * 冲突裁决按钮到 verdict 的映射（写死，客户端不另行推导）。横向：A = memoryIds[0]、B = memoryIds[1]；
 * 「都保留，不算冲突」「记成例外」两边都留、记下结论；「新的替换旧的」带 current（留作当前状态的那条），另一条并进它的历史版本。
 * keepBoth（两条都留）是旧取值，界面不再给这个按钮，只用来认采纳建议和旧的结论。
 * 垂直：「以基线为准」删记忆；「都保留，不算冲突」「记成例外」同横向，没有「新的替换旧的」（只有一条记忆）。
 * keepMemory（保留这条记忆）是旧取值，界面不再给这个按钮，只用来认采纳建议和旧的结论。
 */
export const CONFLICT_ACTION_VERDICTS = {
  horizontal: { keepA: 'keep-left', keepB: 'keep-right', keepBoth: 'keep-both', notConflict: 'not-conflict', exception: 'exception', asVersions: 'as-versions' },
  vertical: { keepBaseline: 'keep-right', keepMemory: 'keep-left', notConflict: 'not-conflict', exception: 'exception' },
} as const


// —— 体检覆盖 ——

/** 覆盖里指令文件的状态：没有指令文件、读到了、取不到、读到了但被截断。 */
export const COVERAGE_BASELINES = ['none', 'read', 'unavailable', 'truncated'] as const
/** 覆盖里这一轮停在哪：查完了、到了上限、有批失败、模型用不了、这次没轮到。 */
export const COVERAGE_STOPS = ['done', 'cap', 'batch-failed', 'model-unavailable', 'not-reached'] as const

/** 梦境职责与覆盖状态在读端开放取值，未知值保持未知。 */
export const checkupDutySchema = z.enum(['full', 'dreams', 'unknown']).catch('unknown')
export type CheckupDuty = z.infer<typeof checkupDutySchema>

/**
 * 梦境范围：职责是 dreams（这个范围开了记忆梦境、开关表读全了）。服务端判横向冲突卡的梦境说明、界面判顶部概况、体检页概览卡、菜单和分数说明都用它。
 * 职责缺省（上一版写的视图）或 unknown（梦境设置读不到）都不算，也不当成没开。
 */
export function isDreamsScope(duty: CheckupDuty | undefined): boolean {
  return duty === 'dreams'
}
/** 覆盖优先级由职责判定模块统一计算。 */
export const dreamsCoverageSchema = z.enum(['unreadable', 'never', 'quota', 'failed', 'incomplete', 'unknown', 'stale', 'ok']).catch('unknown')
export type DreamsCoverage = z.infer<typeof dreamsCoverageSchema>

/**
 * 一次体检对一个范围的覆盖（内容检查）。落在体检记录的完成记录和最近一次结果里，透传到健康视图、体检视图。
 * - total：这个范围过了语义检查准入（在用、没过期）的记忆数，项目含全局记忆，其中全局几条记在 globalTotal；口径和健康视图的条数不同。
 * - checkedNow：这次发给模型并查成功的记忆数。
 * - 自身检查或必带组合还没有结果的记忆分三种：never 从没查过、changed 改过还没重查、awaiting 内容没变、等着重查（换了模型或指令文件、点了全部重查）。
 *   isHistoryUnknown：查过的记录这次读不了，三种分不出，都记在 never（文字统称「还没查」）。
 * - oldestCheckedAt：本轮用作证据的历史行里最早的一次检查时间；没有为 null。
 * 新增字段都可选；枚举在读的一侧放开：以后加了取值，这一版读到不认识的按最保守的意思处理，整条记录照常解析。
 */
export const checkupCoverageSchema = z.object({
  isReadComplete: z.boolean(),
  baseline: z.enum(COVERAGE_BASELINES).catch('unavailable'),
  total: z.number().int().nonnegative(),
  globalTotal: z.number().int().nonnegative().optional(),
  checkedNow: z.number().int().nonnegative(),
  never: z.number().int().nonnegative(),
  changed: z.number().int().nonnegative(),
  awaiting: z.number().int().nonnegative(),
  /** 多批轮里的候选组合总数和还没比的数量，含必带组合。单批轮和旧记录没有这一项。 */
  pairs: z.object({ total: z.number().int().nonnegative(), pending: z.number().int().nonnegative() }).optional(),
  oldestCheckedAt: z.number().nullable(),
  stopped: z.enum(COVERAGE_STOPS).catch('not-reached'),
  isHistoryUnknown: z.literal(true).optional(),
})
export type CheckupCoverage = z.infer<typeof checkupCoverageSchema>

/**
 * 覆盖全了：范围读全、指令文件读到了或本来没有、每条都有有效结果。只有这时才能说「没有发现问题」「记忆库健康」「状态良好」。
 * baseline 为 read 指按这一轮的带法查完：规则多时每批只带挑出的规则，不代表每条记忆和每条规则都对过。
 */
export function isFullyCovered(c: CheckupCoverage): boolean {
  return c.isReadComplete && (c.baseline === 'read' || c.baseline === 'none') && c.never + c.changed + c.awaiting === 0
}

/** 能不能说「没有问题」：有覆盖按 isFullyCovered；没有覆盖的记录（上一个发布版写的）照旧可以说。 */
export function isCoverageClear(c: CheckupCoverage | undefined): boolean {
  return c === undefined || isFullyCovered(c)
}

/**
 * 说一个范围现在健不健康时看的覆盖：完成记录和最近一次结果里较新的那次。最近一次结果比完成记录新、带覆盖时取它
 * （那次读不全、没查完也算，不拿更早的完成记录说健康）；否则取完成记录的。都没有为 undefined（上一个发布版写的、从没体检过的）。
 * 能不能说「没有发现问题」「记忆库健康」「状态良好」= isCoverageClear(它)，健康视图、memory_health、memory_scan 全库报告都从这里取。
 */
export function latestCoverage(record: {
  completed?: { completedAt: number; coverage?: CheckupCoverage | undefined } | undefined
  lastResult?: { completedAt: number; coverage?: CheckupCoverage | undefined } | undefined
} | undefined): CheckupCoverage | undefined {
  const last = record?.lastResult
  const completed = record?.completed
  if (last?.coverage !== undefined && (completed === undefined || last.completedAt > completed.completedAt)) return last.coverage
  return completed?.coverage
}

/** 还没查的条数（三种合计）：界面和工具返回的「N 条还没查」。 */
export function uncheckedCount(c: CheckupCoverage): number {
  return c.never + c.changed + c.awaiting
}

// —— 健康 ——

/** 一项扣分：扣了多少分，包含哪些问题类型（扣 0 分时为空）。 */
const deductionSchema = z.object({ points: z.number().nonnegative(), types: z.array(z.string()) })

export const healthScopeSchema = z.object({
  layer: scopeSchema,
  totalMemories: z.number().int().nonnegative(),
  /** 有密钥时该作用域不打分：null。 */
  score: z.number().nullable(),
  tier: z.enum(['green', 'amber', 'red']),
  gate: z.object({ secret: z.boolean() }),
  /** 非零的扣分原因计数（规则检查实时 + 内容检查取上次体检），type 取值见 governance/schema.ts FINDING_TYPES，按其顺序。 */
  issues: z.array(z.object({ type: z.string(), count: z.number().int().positive() })),
  /**
   * 上次体检：本作用域最近一次体检完成记录的完成时间（规则检查和内容检查都写完才算）；还没有完成记录（升级前体检过）时
   * 暂取内容检查缓存的时间；从没体检过为 null。
   */
  lastCheckupAt: z.number().nullable(),
  /**
   * 上次体检后有几条新增或改动：本作用域自己在用的记忆里更新时间晚于 lastCheckupAt 的条数（新建的也算；手改文件不动更新时间，数不出来）。
   * 从没体检过、旧进程写的视图没有。
   */
  changedSinceCheckup: z.number().int().nonnegative().optional(),
  /** 其中新建的几条（创建时间晚于 lastCheckupAt）：总条数减去它就是那次体检查了几条。何时没有同上。 */
  createdSinceCheckup: z.number().int().nonnegative().optional(),
  /**
   * 本作用域被用户忽略、没有计分的建议（issues 里已不含它们），按问题类型、再按第一条记忆名排；条数即长度。
   * memories 是涉及的记忆（内容重复两条，按 id 排序），名称与摘要已遮盖密钥；取消忽略按 type + 这些 id 发 unignore-advice。
   */
  ignored: z.array(z.object({
    type: z.enum(IGNORABLE_ADVICE_TYPES),
    memories: z.array(z.object({ id: z.string(), name: z.string(), summary: z.string() })).min(1),
  })),
  /**
   * 扣分来源：评分模块分开算好的三项扣分（规则检查、内容检查、新鲜度，保留两位小数；评分公式不变，没有密钥时 100 减三项即分数），
   * 以及各项里此刻有的问题类型：规则检查、内容检查的取值见 governance/schema.ts FINDING_TYPES，按其顺序；新鲜度是 stale。
   * 密钥不扣分（走红线门），不在这里。
   */
  deductions: z.object({ rule: deductionSchema, content: deductionSchema, freshness: deductionSchema }),
  /**
   * 现在说健不健康看的内容检查覆盖（见 latestCoverage）：完成记录和最近一次结果里较新那次的，最近一次读不全时就是它；
   * 上一个发布版写的记录、从没体检过的没有。没覆盖全时界面不说「状态良好」。
   */
  coverage: checkupCoverageSchema.optional(),
  /** 这一版每个范围都写职责（没开梦境写 full）；缺字段（上一版写的）时职责与梦境覆盖均未知。 */
  checkupDuty: checkupDutySchema.optional(),
  dreamsCoverage: dreamsCoverageSchema.optional(),
})
export const healthViewSchema = z.object({
  version,
  generatedAt,
  /** 体检开关（governance.enabled）：关闭时界面置灰健康内容、「体检当前项目」不可用。 */
  governanceEnabled: z.boolean(),
  /** 插件本次加载的时刻（epoch ms）：会话快照的 frozenAt 早于它就是「重启后未重新带入」；浏览器半侧拿不到宿主进程时间，从这里读。 */
  bootedAt: z.number().optional(),
  layers: z.array(healthScopeSchema),
})
export type HealthView = z.infer<typeof healthViewSchema>

// —— 全部记忆 ——

export const directoryIssueSchema = z.object({
  code: z.enum(DIRECTORY_NOTE_CODES),
  /** 涉及的文件或目录的绝对路径。 */
  path: z.string(),
  /** reserved-keys：被忽略的键。 */
  keys: z.array(z.string()).optional(),
  /** duplicate-id：读取时用的那份（path 是没用上的副本）。 */
  keptPath: z.string().optional(),
})

export { MODEL_CHANGE_KINDS, type ModelChangeKind } from '../contract-codes.ts'

/** 场景：通用场景 id、每个场景的类型上限、通用以外的场景个数上限（设置页用）。 */
export { DECAY_DAYS_MAX, GENERAL_SCENE, MAX_SCENES, SCENE_MAX_TYPES, SEARCH_SOURCES } from '../contract-codes.ts'

/**
 * 模型改写、替代此刻能不能撤：undoable 能；changed 之后又被改过（手改、模型再改、彻底删除、搬走），不覆盖；
 * deleted 在最近删除里，恢复后才能撤（与撤销命令此时回的原因一致）；undone 已撤销。
 */
export const MODEL_CHANGE_STATES = ['undoable', 'changed', 'deleted', 'undone'] as const
export type ModelChangeState = (typeof MODEL_CHANGE_STATES)[number]

/**
 * 模型用 memory_save 改写已有记忆（rewrite）或把旧记忆标成已取代（supersede）的一次改动，撤销按 decisionId 发 undo。
 * 对话卡按 sessionId + callId 认领自己那次调用的，右侧栏「这次新写入的」按 sessionId 认领。
 */
export const modelChangeSchema = z.object({
  decisionId: z.string(),
  kind: z.enum(MODEL_CHANGE_KINDS),
  /** 改写：被改写的那条；替代：被替代的旧记忆。 */
  memoryId: z.string(),
  /** 替代：替代它的那条。 */
  by: z.string().optional(),
  /** 改前的那份（快照里的），文字已遮盖密钥。 */
  before: memoryCardSchema,
  sessionId: z.string(),
  callId: z.string(),
  at: z.number(),
  state: z.enum(MODEL_CHANGE_STATES),
})
export type ModelChange = z.infer<typeof modelChangeSchema>

export const libraryViewSchema = z.object({
  version,
  generatedAt,
  /** 存储目录（绝对路径）。 */
  memoryRoot: z.string(),
  /** global 在前，项目按路径排序；每个作用域只列 active 记忆，按 name 再 id 排序。 */
  layers: z.array(z.object({ layer: scopeSchema, items: z.array(memoryCardSchema) })),
  /** 目录问题：同 id 多份副本、被忽略的字段、缺标记 / 不可读目录。 */
  directoryIssues: z.array(directoryIssueSchema),
  /**
   * 判「彻底删除」的正面信号（对话卡用）：这次收集读到、但不在用的记忆 id（已取代、已删，含超出保留期还没清掉的），
   * 和有没有读不全的地方（读不出的文件、缺标记或不可读的目录，里面可能有任何 id）。一条记忆不在全部记忆、最近删除、
   * inactiveIds 里，且没有读不全的地方，才算从磁盘上没了。可缺省：升级前写的视图文件没有，缺省时不判彻底删除。
   */
  inactiveIds: z.array(z.string()).optional(),
  hasUnreadFiles: z.boolean().optional(),
  /** 类型 id → 显示名（同待处理视图的 typeLabels），覆盖注册表与本视图出现的类型。可缺省：升级前写的视图文件没有，下次写视图补上。 */
  typeLabels: z.record(z.string(), z.string()).optional(),
  /**
   * 记忆查看里类型组的顺序：当前场景的类型按注册表顺序在前，本视图出现的其他类型（退役、切场景前的、认不出的）按 id 在后。
   * 可缺省，理由同上；缺省时按显示名排。
   */
  typeOrder: z.array(z.string()).optional(),
  /**
   * 保留窗口内模型改写、替代已有记忆的改动，按时间先后。改前快照已清（过了保留期、彻底删除）的不列：
   * 对话卡对不上自己那次调用时，按调用时刻判断是不是已超过保留窗口。可缺省，理由同上。
   */
  modelChanges: z.array(modelChangeSchema).optional(),
  /** 保留期（毫秒，配置 retention.days 折算）：对话卡按它判断改前版本过没过保留期。可缺省：旧版本写的视图没有这一项，界面按缺省保留期算。 */
  retentionMs: z.number().optional(),
})
export type LibraryView = z.infer<typeof libraryViewSchema>

// —— 记忆详情（打开时现取，不进视图文件） ——

/**
 * 详情里的一版历史：这一版是当前版的时段、变化原因（遮盖过密钥、折成一行）、事实时间、出处会话（写下这一版内容的会话）、种类。
 * 种类是开放取值：replaced 替换留下、当时是否成立没有核实；recovered 记忆梦境补回的过去状态；merged 从别的记忆并进来的；
 * 缺省是这条记忆自己的普通状态版本，界面不认识的取值按普通状态版本显示。
 * 并进来的版本带原记忆的 id 和名称（遮盖过），列表里标「并入自」。
 */
export const historyEntrySchema = z.object({
  versionId: z.string(),
  startedAt: z.number(),
  endedAt: z.number(),
  reason: z.string(),
  factTime: z.string().optional(),
  sourceSessionId: z.string().optional(),
  mergedFrom: z.object({ id: z.string(), name: z.string() }).optional(),
  kind: z.string().optional(),
})
export type HistoryEntry = z.infer<typeof historyEntrySchema>

/** 一个空档：这条记忆自己的状态版本（不含补回、并入的）和当前版都没覆盖到的时段。历史读不全时不给。 */
export const versionGapSchema = z.object({ startedAt: z.number(), endedAt: z.number() })
export type VersionGap = z.infer<typeof versionGapSchema>

/**
 * 一个出处锚：at 是锚起点的事件时间。session 是出处会话的 id（遮盖过密钥），标题在 sessionTitles 里按它查。
 * change 是这个锚对应的改动性质（开放取值，旧锚没有）；isDreams：记忆梦境按旧会话补的。versionId 是锚随哪一版走，当前版缺省。
 */
export const versionAnchorSchema = z.object({
  at: z.number(),
  session: z.string(),
  change: z.string().optional(),
  isDreams: z.boolean(),
  versionId: z.string().optional(),
})
export type VersionAnchor = z.infer<typeof versionAnchorSchema>

/** 记忆之间的三种显式链接（同 storage/table 的 LINK_KINDS）：前提、相关、取代。 */
export const MEMORY_LINK_KINDS = ['premise', 'related', 'supersedes'] as const satisfies readonly LinkKind[]

/**
 * 关联图上邻居的状态：在用、被取代、已删除；unreadable 是这次没读出来（文件读不出、刚读到又找不到），
 * missing 是指过去的记忆在够得着的作用域里都找不到、而且这些作用域都读全了（多半已经彻底删除）。
 */
export const LINK_NODE_STATES = ['active', 'superseded', 'deleted', 'unreadable', 'missing'] as const
export type LinkNodeState = (typeof LINK_NODE_STATES)[number]

/** 关联图上的一个邻居：按作用域 + id 认。名称遮盖过；读不到、找不到的没有名称，读不到时不知道作用域。 */
export const linkNodeSchema = z.object({
  id: z.string(),
  scope: scopeSchema.optional(),
  state: z.enum(LINK_NODE_STATES),
  name: z.string().optional(),
})
export type LinkNode = z.infer<typeof linkNodeSchema>

/** 一条链接：out 是中心这条指出去的（依据、相关、取代），in 是别的记忆指向中心的（被依据、相关、被取代）。 */
export const linkEdgeSchema = z.object({ kind: z.enum(MEMORY_LINK_KINDS), direction: z.enum(['out', 'in']), node: linkNodeSchema })
export type LinkEdge = z.infer<typeof linkEdgeSchema>

/** 记忆详情里这条记忆所在的主题：member 带主题页、名称和这个主题的行数；unreadable 是主题索引读不出。在「未整理」里时不带。 */
export const detailTopicSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('member'), fileName: z.string(), name: z.string(), count: z.number().int().positive() }),
  z.object({ status: z.literal('unreadable') }),
])
export type DetailTopic = z.infer<typeof detailTopicSchema>

/**
 * 「最近的处理」一行的处理种类：plan-merge 冲突融合、plan-rewrite 按方案改写、adopt 采纳梦境方案、promote 提升为全局、move 移到项目、
 * edit 修改、merge 合并两条、batch-edit 整理所选，这几种在这一行撤（发 undo）；keep-one 冲突里保留一方、as-versions 新的替换旧的，
 * 撤销就是在最近删除里恢复对方（restoreTarget），这一行不撤。
 */
export const RECENT_ACTION_KINDS = ['plan-merge', 'plan-rewrite', 'adopt', 'promote', 'move', 'edit', 'merge', 'batch-edit', 'keep-one', 'as-versions'] as const
export type RecentActionKind = (typeof RECENT_ACTION_KINDS)[number]

/**
 * 打开详情时算出的撤不了的原因：expired 改前快照已不在；changed 之后被动过（修改、合并两条、移到项目、提升这几种连关联和锁的改动也算在这里）；
 * relation-changed 之后关联或锁改过（只有按回执撤的融合、按方案改写、采纳梦境方案、整理所选）；deleted 涉及的一条此刻在最近删除里，恢复后才能撤。
 * 被当成依据、记忆目录读不出要进写锁才查得了，只在点下撤销时由 undo 的结果给出。
 */
export const RECENT_ACTION_BLOCK_REASONS = ['expired', 'changed', 'relation-changed', 'deleted'] as const
export type RecentActionBlockReason = (typeof RECENT_ACTION_BLOCK_REASONS)[number]

/** 之后改过内容的发起方里，界面单独说的两种：gui 是你在界面里改的，dreams 是记忆梦境改的；其余发起方不带，界面只写日期。 */
export const LATER_CHANGE_BYS = ['gui', 'dreams'] as const

/**
 * 记忆详情里「最近的处理」的一行：保留期内你对这条点过的一次处理（按结清时刻 at 算保留期，新的在前）。种类、原因、发起方是开放取值
 * （取值见 RECENT_ACTION_KINDS、RECENT_ACTION_BLOCK_REASONS、LATER_CHANGE_BYS），界面不认识的走通用说法。
 * - decisionId、snapshotId：撤销时原样带给 undo。
 * - proposalSource：按方案改写、融合时是按建议还是按要求；isBornSettled：就地提升（对话卡片、右侧栏），撤完不回到待处理。
 * - others：这次处理涉及的另几条（id、作用域、遮盖过的名称；读不到的没有名称），融合里被并进来的、整理所选里一起退回的都在这里。
 * - isUndoable：打开时算的能不能撤，只作提示，以点下时 undo 的结果为准。撤不了时带 blockReason；
 *   挡住的不是打开的这条时带 blockedBy（id、遮盖过的名称）。
 * - laterChange：原因是 changed、挡住的那条修改时间晚于这次处理时，那条的修改时间和发起方（只给 LATER_CHANGE_BYS 里的）。
 * - restoreTarget：keep-one、as-versions 才有，要去最近删除里恢复的那条（对方）。
 * - returnScope：promote、move 才有，撤销后这条搬回的位置。
 */
export const recentActionSchema = z.object({
  decisionId: z.string(),
  snapshotId: z.string().optional(),
  kind: z.string(),
  at: z.number(),
  proposalSource: z.string().optional(),
  isBornSettled: z.literal(true).optional(),
  others: z.array(z.object({ id: z.string(), scope: scopeSchema.optional(), name: z.string().optional() })),
  isUndoable: z.boolean(),
  blockReason: z.string().optional(),
  blockedBy: z.object({ id: z.string(), name: z.string().optional() }).optional(),
  laterChange: z.object({ at: z.number(), by: z.string().optional() }).optional(),
  restoreTarget: z.object({ memoryId: z.string(), scope: scopeSchema }).optional(),
  returnScope: scopeSchema.optional(),
})
export type RecentAction = z.infer<typeof recentActionSchema>

/**
 * memory-detail 的结果：这条记忆此刻的卡片和状态、历史版本（新的在前）、一层链接。isComplete 为假时只是读到的那部分：
 * 历史有目录列不出、版本读不出；链接有目录或文件读不出。子 agent 的待确认记录被接受之前，它挂的链接不列。
 * history 里另带（都可缺省，上一个发布版的进程不写）：gaps 空档（同时间线）；currentStartedAt 当前版的开始时刻；
 * anchors 当前版和各版的出处锚（原话出处锚只在补回的版本上列，同一会话同一事件范围只列一次、留新的那版的）；sessionTitles 出处会话的标题，宿主给不出的不在里面。
 * recentActions：「最近的处理」（见 recentActionSchema），一条都没有时不带；上一个发布版的进程不写它。
 */
export const memoryDetailSchema = z.object({
  memory: memoryCardSchema,
  status: z.enum(['active', 'superseded', 'deleted']),
  history: z.object({
    versions: z.array(historyEntrySchema),
    isComplete: z.boolean(),
    gaps: z.array(versionGapSchema).optional(),
    currentStartedAt: z.number().optional(),
    anchors: z.array(versionAnchorSchema).optional(),
    sessionTitles: z.record(z.string(), z.string()).optional(),
  }),
  links: z.object({ edges: z.array(linkEdgeSchema), isComplete: z.boolean() }),
  topic: detailTopicSchema.optional(),
  recentActions: z.array(recentActionSchema).optional(),
})
export type MemoryDetail = z.infer<typeof memoryDetailSchema>

/**
 * read-version 的结果：found 是这一版的四个面（遮盖过密钥）；unreadable 是文件在、读不出；missing 是没找到，
 * isComplete 为假时历史还有读不出的部分，不能断定它已经不在。
 */
export const versionReadSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('found'), versionId: z.string(), name: z.string(), summary: z.string(), content: z.string(), tags: z.array(z.string()) }),
  z.object({ status: z.literal('unreadable') }),
  z.object({ status: z.literal('missing'), isComplete: z.boolean() }),
])
export type VersionDetail = z.infer<typeof versionReadSchema>

// —— 按主题分组（打开时现取，不进视图文件） ——

/**
 * 主题组里的一行：主题页里这条记忆的 id（同记忆查看视图里的 id，界面拿它对应列表卡片，不显示）。
 * isUnreadable：这个作用域有读不出的文件或目录，这一行指向的记忆这次没读到；这时 label 是显示用的 id，密钥遮盖过。
 */
export const topicMemberSchema = z.object({ id: z.string(), isUnreadable: z.literal(true).optional(), label: z.string().optional() })
export type TopicMember = z.infer<typeof topicMemberSchema>

/**
 * 一个作用域里的一组：索引里的一个主题，或固定在最后的「未整理」（fileName 是 `_unsorted.md`）。名称、说明、曾用名是主题页和入口里的文字，
 * 手写的密钥遮盖过，按纯文本显示。members 按主题页里的先后；「未整理」末尾接索引里还没有行的在用记忆（按名称）。
 */
export const topicGroupSchema = z.object({
  fileName: z.string(),
  name: z.string(),
  about: z.string(),
  aliases: z.array(z.string()),
  isUnsorted: z.boolean(),
  members: z.array(topicMemberSchema),
})
export type TopicGroup = z.infer<typeof topicGroupSchema>

/**
 * topic-groups 的结果：unreadable 是这个作用域的主题索引读不出；ready 是各组（主题按索引的先后，「未整理」在最后）。
 * isComplete 为假：作用域里有读不出的文件或目录，条数可能不全。organizedAt：上次整理一次索引做完的时刻，没整理过为 null。
 */
export const topicGroupsSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unreadable') }),
  z.object({ status: z.literal('ready'), groups: z.array(topicGroupSchema), isComplete: z.boolean(), organizedAt: z.number().nullable() }),
])
export type TopicGroups = z.infer<typeof topicGroupsSchema>

/**
 * topic-graph 的结果：一个主题里读到的成员（按主题页里的先后，名称遮盖过）和成员之间的链接（from 指向 to，同 MEMORY_LINK_KINDS）。
 * isComplete 为假：有成员读不出，它们没列，和它们相连的边也没画。
 */
export const topicGraphSchema = z.object({
  name: z.string(),
  about: z.string(),
  members: z.array(z.object({ id: z.string(), name: z.string() })),
  edges: z.array(z.object({ from: z.string(), to: z.string(), kind: z.enum(MEMORY_LINK_KINDS) })),
  isComplete: z.boolean(),
})
export type TopicGraph = z.infer<typeof topicGraphSchema>

// —— 时间线（实验，打开时现取，不进视图文件） ——

/**
 * 泳道上的一段：这条记忆的一个状态从成为当前版到被换掉。versionId 缺省的是当前版（endedAt 也缺省，画到此刻）。
 * kind 同 HistoryEntry.kind，段里只会是自己的状态版本（缺省）或 replaced；不认识的取值按普通旧版画。
 */
export const timelineSegmentSchema = z.object({
  versionId: z.string().optional(),
  startedAt: z.number(),
  endedAt: z.number().optional(),
  kind: z.string().optional(),
})
export type TimelineSegment = z.infer<typeof timelineSegmentSchema>

/**
 * 一条记忆的泳道。segments 按时间先后，最后一段是当前版；各段时段可能重叠（整份还原之后），不要按首尾相接来画。
 * gaps 是空档（历史读不全时不给）；changedAt 是自己每个状态版本的结束时刻并上变化记录的时刻，同一刻只算一次（并进来的、补回的不算），
 * 「只看变过的」、范围筛选和变化次数按它。isHistoryComplete 为假：历史列表读不全，泳道整条标「部分历史读不到」。
 */
export const timelineLaneSchema = z.object({
  id: z.string(),
  name: z.string(),
  segments: z.array(timelineSegmentSchema),
  gaps: z.array(versionGapSchema),
  changedAt: z.array(z.number()),
  isHistoryComplete: z.boolean(),
})
export type TimelineLane = z.infer<typeof timelineLaneSchema>

/** 时间线里的一个主题：主题按索引的先后，「未整理」在最后；lanes 按主题页里的先后。unreadable 是指向读不出的记忆的行数。 */
export const timelineTopicSchema = z.object({
  fileName: z.string(),
  name: z.string(),
  isUnsorted: z.boolean(),
  lanes: z.array(timelineLaneSchema),
  unreadable: z.number().int().nonnegative(),
})
export type TimelineTopic = z.infer<typeof timelineTopicSchema>

/**
 * timeline 的结果：unreadable 是这个作用域的主题索引读不出（同 topic-groups）；ready 是各主题的泳道。
 * isComplete 为假：作用域里有读不出的文件或目录。
 */
export const timelineSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('unreadable') }),
  z.object({ status: z.literal('ready'), topics: z.array(timelineTopicSchema), isComplete: z.boolean() }),
])
export type Timeline = z.infer<typeof timelineSchema>

// —— 最近删除 ——

export const deletedItemSchema = z.object({
  memory: memoryCardSchema,
  deletedAt: z.number(),
  /** 到这个时刻被物理清掉，之后不可恢复。 */
  purgeAt: z.number(),
  /**
   * 裁决时删掉的：哪条冲突、什么裁决、对方是谁（横向为对方记忆 id，垂直为基线出处）。plan-applied 是融合时并入了另一条，
   * 对方是写进融合稿的那条；恢复它只恢复这一条，融合稿不退回，这次融合随之不能整条撤销（结果不带 decisionId）。
   * as-versions 是「新的替换旧的」时删掉的旧状态那条，对方是留作当前的那条；恢复它等于撤销整次「新的替换旧的」，这一对回到待处理。
   */
  cause: z.object({
    decisionId: z.string(),
    verdict: z.enum(['keep-left', 'keep-right', 'plan-applied', 'as-versions']),
    counterpartId: z.string().optional(),
    baselineRef: z.string().optional(),
    snapshotId: z.string().optional(),
  }).optional(),
})
/** 保留期内软删的记忆，按删除时间倒序。密钥是物理删除，不在这里。 */
export const deletedViewSchema = z.object({
  version,
  generatedAt,
  items: z.array(deletedItemSchema),
  /** 保留期（毫秒，配置 retention.days 折算）：界面写「保留 N 天」按它算。可缺省：旧版本写的视图没有这一项，界面按缺省保留期写。 */
  retentionMs: z.number().optional(),
  /** 类型 id → 显示名（同全部记忆视图的 typeLabels），另含裁决对方的类型。可缺省，理由同上。 */
  typeLabels: z.record(z.string(), z.string()).optional(),
})
export type DeletedView = z.infer<typeof deletedViewSchema>

// —— 这次对话 ——

/**
 * 快照的来历：对话开始时首次带入 / 续上已有轮次的会话时重新带入（宿主重启后续上、插件重载）/ 成功压缩后重新带入 /
 * 对话中其他重建（配置热更新、失败的压缩）补发了新快照。其他重建文本没变（不补发）时沿用上一次的来历。
 */
export const SNAPSHOT_ORIGINS = ['start', 'resumed', 'compacted', 'refreshed'] as const
export type SnapshotOrigin = typeof SNAPSHOT_ORIGINS[number]

/** 一个会话冻结快照时带入的记忆与用量。token 是插件估算（estimateTokens），界面带「约」。 */
export const sessionViewSchema = z.object({
  version,
  sessionId: z.string(),
  workspacePath: z.string().optional(),
  /** 快照冻结时刻；早于宿主启动时间说明重启后还没重新带入。 */
  frozenAt: z.number(),
  origin: z.enum(SNAPSHOT_ORIGINS),
  /** 最近一次成功压缩结束的时刻（宿主事件时间）；origin 为 compacted 时才有。 */
  compactedAt: z.number().optional(),
  budget: z.number().nonnegative(),
  overflowMode: z.enum(OVERFLOW_MODES),
  /** 三段之和即总用量：本项目、全局、固定说明（标题、附注、主题目录、固定尾注）。 */
  tokens: z.object({ workspace: z.number(), global: z.number(), fixed: z.number() }),
  /** 计入上限的部分（附注、固定尾注不计）：relax 下超过 budget 即已放宽，strict 下除必留的主题目录几行外不超过 budget。 */
  usedTokens: z.number().int().nonnegative(),
  injectedIds: z.array(z.string()),
  /** injectedIds 里带入全文的（core 区）；其余只带了索引行。 */
  coreIds: z.array(z.string()),
  /** injectedIds 里索引行只带名称和标签、不带摘要的（passive 类型）；不在这两组里的是带摘要的索引行。 */
  titleOnlyIds: z.array(z.string()),
  /** 因为 strict 的上限完全没带入的条数（relax 恒为 0），和 injectedIds 不重叠：「已到上限，N 条没带入」。 */
  omittedCount: z.number().int().nonnegative(),
  /** 这次对话新记的（按写入先后）。冻结晚于写入的会同时出现在 injectedIds 里：界面只列在带入的记忆。 */
  savedIds: z.array(z.string()),
})
export type SessionView = z.infer<typeof sessionViewSchema>

// —— 会话归属 ——

/** 会话归属对照的文件名（在视图目录里，与全局视图并列，不随 refresh-views 重写）。 */
export const GUI_WORKSPACE_MAP_FILE = 'workspaces.json'

/**
 * 会话归属对照：服务端每次解析会话所属项目（会话出现、快照冻结、工具调用、/memory 命令）都记一笔，
 * 宿主给的原始 cwd → realpath 后最近的已注册项目目录（不在任何项目里时是 realpath 后的 cwd 本身）。
 * 浏览器半侧解析不了软链接，也不知道哪些目录注册成了项目，判断会话属于哪个项目时以它为准。
 */
export const workspaceMapViewSchema = z.object({
  version,
  cwds: z.record(z.string(), z.string()),
})
export type WorkspaceMapView = z.infer<typeof workspaceMapViewSchema>

// —— 自动体检 ——

/** 「全部」的体检键；全局和项目取标准键（见 checkupKey）。自动体检设置表、体检记录表按体检键存。 */
export const SCOPE_KEYS = { all: 'all' } as const

/** 范围：记忆页左栏选中的对象。「全部」是所有作用域的合称，本身不是作用域、不单独体检，自动体检的默认值记在它上面。 */
export const scopeOrAllSchema = z.discriminatedUnion('kind', [z.object({ kind: z.literal('all') }), ...scopeSchema.options])
export type ScopeOrAll = z.infer<typeof scopeOrAllSchema>

/** 体检键（自动体检设置表、体检记录表按它存）：「全部」取 `all`，作用域取标准键。 */
export function checkupKey(scope: ScopeOrAll): string {
  return scope.kind === 'all' ? SCOPE_KEYS.all : scopeKey(scope)
}

/** 自动体检「每 N 天」的上限。 */
export const AUTO_CHECKUP_MAX_DAYS = 90
/** 自动体检频率：manual = 仅手动；整数 N = 每 N 天（1 即每天），1–AUTO_CHECKUP_MAX_DAYS。 */
export const autoCheckupFrequencySchema = z.union([z.literal('manual'), z.number().int().min(1).max(AUTO_CHECKUP_MAX_DAYS)])
export type AutoCheckupFrequency = z.infer<typeof autoCheckupFrequencySchema>
/** set-auto-checkup 的「跟随」：删掉这个范围的设置，改回跟随「全部」。 */
export const AUTO_CHECKUP_FOLLOW = 'follow'

/**
 * 自动体检的继承解析：settings 是设置表的内容（范围键 → 设了的频率）。「全部」的值是默认值，没设就是仅手动；
 * 全局和项目没有条目时跟随它，有条目就是单独设置（值和默认值相同也算），之后改「全部」它不跟。
 */
export function resolveAutoCheckup(settings: ReadonlyMap<string, AutoCheckupFrequency>, scope: ScopeOrAll): { frequency: AutoCheckupFrequency; isOwn: boolean } {
  const fallback = settings.get(SCOPE_KEYS.all) ?? 'manual'
  if (scope.kind === 'all') return { frequency: fallback, isOwn: false }
  const own = settings.get(checkupKey(scope))
  return own === undefined ? { frequency: fallback, isOwn: false } : { frequency: own, isOwn: true }
}

/**
 * 自动体检这次没做完、或模型用不了的原因（体检记录表与体检视图共用）。kind 见 CHECKUP_CAUSE_KINDS；
 * hostCode 是宿主给的错误码（如 ACCOUNT_SIGN_IN_REQUIRED、RATE_LIMIT），宿主给了才有；message 是宿主或体检的原话，界面按 kind 和 hostCode 写说明，原话只作补充。
 */
export const checkupCauseSchema = z.object({
  kind: z.enum(CHECKUP_CAUSE_KINDS),
  hostCode: z.string().optional(),
  /**
   * 插件自己认得的原因，界面按它写说明（优先于 kind）：selection-unreadable = 设置里存的模型选择读不出（kind 为 error）。
   * 可选字段、不加进 kind：上一个发布版读到不认识的键直接丢掉，照旧按 kind 显示。
   * 取值不封闭：以后版本加的原因码照样读得进来，界面只认上面这个，其余当作没有。
   */
  code: z.string().optional(),
  message: z.string().optional(),
})
export type CheckupCause = z.infer<typeof checkupCauseSchema>

/**
 * 「模型用不了」的原因（体检记录表与体检视图共用）：同 checkupCauseSchema，用不了的是自动体检选的模型时 isSelectedModel 为 true，缺省 = 默认模型。
 * 只加可选字段：上一个发布版读到不认识的键直接丢掉，整条记录照常解析。
 */
export const modelUnavailableCauseSchema = checkupCauseSchema.extend({ isSelectedModel: z.boolean().optional() })
export type ModelUnavailableCause = z.infer<typeof modelUnavailableCauseSchema>

/** 体检新增的一组：条目身份（pendingItemKey，按待处理视图里的先后）和条数，pending = 严重 + 需处理，advice = 建议关注。 */
export const checkupAddedSchema = z.object({
  keys: z.array(z.string()),
  pending: z.number().int().nonnegative(),
  advice: z.number().int().nonnegative(),
})
export type CheckupAdded = z.infer<typeof checkupAddedSchema>

/**
 * 一次界面手动体检或自动体检的最近一次结果（体检记录表与体检视图共用）。agent 的 memory_scan 不写。
 * 新增 = 体检后的待处理里有、体检前没有（只看这次体检覆盖的作用域，同 scan 命令的 added），按条目属于哪些范围（pendingItemScopes）记：
 * - 全局、项目的记录：added 是属于这个范围的新增。项目体检会读全局，顺带发现、只属于全局的新增（如两条全局记忆之间的冲突）
 *   不算进 added，记在 globalAdded（只有项目体检写的结果有）；全局和项目之间的冲突属于两个范围，算项目的。
 * - 键 all 的记录（「全部」手动体检，见 SCOPE_KEYS）：added 是全部新增，按身份去重；byScope 把新增按所属范围分组
 *   （跨两个范围的条目两组都有），全局在前、项目按路径，没有新增的范围不列。
 * 「全部」体检写的各范围结果不带用量：整次体检的用量分不到范围，只记在 all 上。说明码（notes）是这次体检的，各范围同记。
 */
export const checkupResultSchema = z.object({
  /** 体检标识：同一次体检写的各条结果相同。 */
  checkupId: z.string(),
  by: z.enum(CHECKUP_INITIATORS).exclude(['agent']),
  /** 体检做完（写结果）的时刻。 */
  completedAt: z.number(),
  added: checkupAddedSchema,
  globalAdded: checkupAddedSchema.optional(),
  byScope: z.array(z.object({ scope: scopeSchema, keys: z.array(z.string()) })).optional(),
  /** 宿主流 usage 块报的实际用量合计（同 scan 命令的 usageTokens）；宿主一次都没报时缺省。自动体检不经过会话，用量由插件自己记在这里。 */
  usageTokens: z.number().int().nonnegative().optional(),
  /**
   * 说明码（如内容检查没做完 semantic-failed、分了批 semantic-batched、指令文件取不到 baseline-missing），semantic-failed、model-unavailable 带原因。
   * 结果落盘在体检记录里：不再产生的旧说明码（RETIRED_SCAN_NOTE_CODES）读的时候丢掉，整条记录照常解析。
   */
  notes: z.preprocess(
    notes => (Array.isArray(notes) ? notes.filter(n => !(RETIRED_SCAN_NOTE_CODES as readonly unknown[]).includes((n as { code?: unknown } | null)?.code)) : notes),
    z.array(z.object({ code: z.enum(SCAN_NOTE_CODES), cause: checkupCauseSchema.optional() })),
  ),
  /**
   * 自动体检选的模型这次用不了、改用了默认模型（reason 是第一处失效的原因，见 governance/background-llm.ts SelectionProblem）；没退回时缺省。
   * 不进说明码：说明码是严格枚举，上一个发布版读到不认识的码会跳过整条体检记录，丢掉完成记录；对象里不认识的键旧版直接丢掉。
   * reason 读时不限取值，以后加了原因，这一版照样读得出整条记录。
   */
  modelFallback: z.object({ reason: z.string() }).optional(),
  /**
   * 这一次对这个范围的内容检查覆盖（各范围的结果才有，键 all 的那条没有）；没跑内容检查、上一个发布版写的结果没有。
   * 不进说明码：说明码是严格枚举，加新码上一个发布版会跳过整条体检记录。
   */
  coverage: checkupCoverageSchema.optional(),
})
export type CheckupResult = z.infer<typeof checkupResultSchema>

// —— 后台模型的选择 ——

/**
 * 选择键：另调模型的后台功能各一个（自动体检、记忆梦境）。一个键存一份选择，几个宿主进程共用；
 * 没有这个键的选择 = 跟随（自动体检跟随默认模型，梦境跟随自动体检，见 governance/background-llm.ts）。
 */
export const MODEL_SELECTION_KEYS = ['checkup', 'dreams'] as const
export type ModelSelectionKey = (typeof MODEL_SELECTION_KEYS)[number]

/**
 * 一份模型选择：提供方（宿主的路由名）、模型 id、推理强度（宿主适配器给的取值，可选；缺省 = 用模型自己的默认强度）。
 * 存进共享的选择表（storage/schema.ts modelSelectionRowSchema），已存过的要一直认得。
 */
export const modelSelectionSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  reasoningEffort: z.string().min(1).optional(),
})
export type ModelSelection = z.infer<typeof modelSelectionSchema>

/**
 * 可选的模型（list-models 的结果）：按提供方分组，顺序同宿主；每个模型带可选的推理强度（从低到高）和它的默认强度。
 * 列出来是空的提供方（没登录、没配 key）、已删的提供方不出现；列模型出错的提供方带 listFailed、模型为空（这次没读到，不等于没有）。
 */
export const modelChoicesSchema = z.array(z.object({
  id: z.string(),
  name: z.string(),
  models: z.array(z.object({
    id: z.string(),
    name: z.string(),
    efforts: z.array(z.object({ id: z.string(), name: z.string() })),
    defaultEffort: z.string().optional(),
  })),
  listFailed: z.literal(true).optional(),
}))
export type ModelChoices = z.infer<typeof modelChoicesSchema>

/**
 * 设置页模型选择器显示的一份选择：选了为那份选择，没选（跟随）为 null，选择文件在却读不出为 unreadable
 * （这时后台功能不调模型、等用户重选，见 governance/background-llm.ts ModelSelectionUnreadable）。
 */
export const selectionReadSchema = z.union([modelSelectionSchema, z.null(), z.literal('unreadable')])
export type SelectionRead = z.infer<typeof selectionReadSchema>

/** 记忆梦境的总况（体检视图顶层的 dreams）。 */
export const dreamsOverviewSchema = z.object({
  isComplete: z.boolean(),
  defaultEnabled: z.boolean(),
  defaultSessionReview: z.boolean(),
  weekTokens: z.number().nonnegative(),
  weekCap: z.number().nonnegative(),
  /** 自动运行的最短间隔（天，取配置）。可缺省：上一个发布版的进程写的视图没有，界面不写天数。 */
  minIntervalDays: z.number().nonnegative().optional(),
  /** 运行前快照开着没有（取配置 brewingDreams.restoreSnapshots），关着时界面不说能还原。可缺省：旧进程写的视图没有，按开着。 */
  restoreSnapshots: z.boolean().optional(),
})
export type DreamsOverview = z.infer<typeof dreamsOverviewSchema>

/**
 * 一个范围最近一次运行的状态：never 没跑过；running 正在跑（范围被认领、记录里有刚开始还没收尾的运行）；lost 中途停了（进程退出或被接手）；
 * 其余同运行结果。更新的版本可能加取值，读到不认识的按 unknown。
 */
export const DREAMS_RUN_STATES = ['never', 'running', 'completed', 'yielded', 'failed', 'lost', 'model-unavailable', 'unknown'] as const
export type DreamsRunState = (typeof DREAMS_RUN_STATES)[number]

/**
 * 记忆梦境这次没做完、或模型用不了的原因（梦境记录、账本批次条目、体检视图、运行报告共用）。字段全是开放字符串：
 * 以后版本加的 kind、code 这一版照样读进来，界面认不出的按通用说法写。不复用 checkupCauseSchema，它的 kind 是封闭枚举，
 * 旧版读到不认识的 kind 整条解析失败。
 * - step：出错时在跑的步骤名，第一步之前出的错没有；kind：model-error 模型调用出错，no-model 解析不出模型，error 其余；
 * - hostCode：宿主给的错误码，只在模型调用出错时有；code：插件自己认得的原因码；message：原话（已遮盖、截短）。
 */
export const dreamsCauseSchema = z.object({
  step: z.string().optional(),
  kind: z.string(),
  hostCode: z.string().optional(),
  code: z.string().optional(),
  message: z.string().optional(),
})
export type DreamsCause = z.infer<typeof dreamsCauseSchema>

/**
 * 宿主报「模型用不了」的错误码（宿主 0.2.1-rc.2 的模型适配层）：账号路由没登录（ACCOUNT_SIGN_IN_REQUIRED）、
 * 账号的 token 被服务端拒掉（ACCOUNT_TOKEN_INVALID，宿主随即删掉它，之后就是没登录）；API key 路由没有 key（MISSING_CREDENTIAL）、
 * key 格式不对（INVALID_CREDENTIAL）、key 被服务端拒掉（AUTH，401/403，填错或已吊销）。这几类要用户去登录或补凭据，
 * 重试没用，体检记「模型用不了」、不算失败。提供方已从宿主里删掉（NO_ADAPTER：没有适配器认这个路由名）同样算模型用不了。
 * 其余错误码（限流、超时、额度、上下文超限、网络……）照旧算失败。
 * 记忆梦境不同：这六个码在梦境里算凭据类失败，照计失败，只是重试隔得更久（见 dreamsFailureClass、dreamsRetryAt）。
 */
export const MODEL_UNAVAILABLE_HOST_CODES = ['ACCOUNT_SIGN_IN_REQUIRED', 'ACCOUNT_TOKEN_INVALID', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL', 'AUTH', 'NO_ADAPTER'] as const

/** 宿主错误码是不是上面六个「模型用不了」的码之一；没有错误码为 false。 */
export function isModelUnavailableCode(hostCode: string | undefined): boolean {
  return hostCode !== undefined && (MODEL_UNAVAILABLE_HOST_CODES as readonly string[]).includes(hostCode)
}

/** 宿主报「连不上模型服务」的错误码：超时（TIMEOUT）、请求发不出去或连接断了（TRANSPORT）。限流、断流、服务出错不在内：请求已经送到服务商。 */
export const NETWORK_HOST_CODES = ['TIMEOUT', 'TRANSPORT'] as const

/**
 * 梦境一次失败属于哪类，决定下次重试隔多久（dreamsRetryAt）：只有模型调用抛出的错误（kind 为 model-error）按宿主错误码分，
 * 六个模型用不了的码是凭据类，超时和连不上是网络类；插件自己的错、没有错误码、没有原因的一律算其他。
 */
export function dreamsFailureClass(cause: DreamsCause | undefined): 'credential' | 'network' | 'other' {
  if (cause?.kind !== 'model-error') return 'other'
  if (isModelUnavailableCode(cause.hostCode)) return 'credential'
  return cause.hostCode !== undefined && (NETWORK_HOST_CODES as readonly string[]).includes(cause.hostCode) ? 'network' : 'other'
}

/** 模型回退：选的模型用不了，这次改用自动体检的模型（checkup）或宿主默认模型（default）。 */
const modelFallbackSchema = z.object({ to: z.enum(['checkup', 'default']), reason: z.string() })

/**
 * 体检视图里一个范围的记忆梦境：enabled 是有效值（单独设置优先，否则默认值），isOwn 是单独设了；sessionReview 只在项目上，
 * isEffective 是此刻生效（梦境也开着、开启期对得上）；run 是最近一次运行（at 是结束或停下的时刻，正在跑时是开始的时刻）；
 * hasReviewTail：回看补记上次没读完，下次接着读。
 */
export const scopeDreamsSchema = z.object({
  enabled: z.boolean(),
  isOwn: z.boolean(),
  sessionReview: z.object({ enabled: z.boolean(), isOwn: z.boolean(), isEffective: z.boolean() }).optional(),
  run: z.object({
    state: z.enum(DREAMS_RUN_STATES).catch('unknown'),
    at: z.number().optional(),
    entryId: z.string().optional(),
    usageTokens: z.number().nonnegative().optional(),
    modelFallback: modelFallbackSchema.optional(),
    failureCount: z.number().int().positive().optional(),
    /** 最近一次运行没做完或模型用不了的原因（见 dreamsCauseSchema）；只在取自上次结果的那几种状态上有。 */
    cause: dreamsCauseSchema.optional(),
  }),
  hasReviewTail: z.literal(true).optional(),
})
export type ScopeDreams = z.infer<typeof scopeDreamsSchema>

/**
 * 记忆梦境一次运行的报告（dreams-report 的结果，打开视图时现取）。各种类、状态、原因是开放取值，界面不认识的走通用文案。
 * - state：running 正在跑，finished 做完了，partial 中途停下（stopReason 是停下的原因），restored 这一串已还原（restoredAt 是还原的时刻），
 *   undone 旧版本整批撤销过（一条回执都不剩），unknown 读不出记录分不清。
 * - isRestorable：这一串此刻能「还原到这次运行之前」（同一串的每次运行都带）。
 * - undoneAt：整次撤销执行过的时刻（撤没撤完都有）；有它的运行留下的稿不能再采纳。
 * - names：报告里提到的记忆 id → 名称（已遮盖；取在用或最近删除里的那份），找不到的不在里面。
 * - changes：直接做了的，一个回执一项，成组的（合并、「新的替换旧的」）整组一项、op 是组里第一条（按 op 撤时服务端连同整组）；
 *   isUndoable 只作提示，以点下时 undo 的结果为准；blockReason 见 RUN_BLOCK_REASONS。处理矛盾的组不在这里，在 results。
 * - results：直接处理的矛盾（重要的在前）。op 是这一组还在的回执，撤过了就没有。
 * - indexOps：整理了几处主题索引（不随撤销还原，不逐项列）。indexTopics：动到的主题名（按确认过的回执取，改名取新名），
 *   有一处认不出名字就不给，界面退回只写处数。
 * - drill：下钻报告；review：回看补记报告。review.items 的 isAdoptable 是此刻能采纳（同服务端采纳时的判定），isUndone 是写下的那条已撤。
 */
/**
 * 直接做了的一条回执改了什么：before 取自改前快照（不在时没有），after 是这条现在的值，只含改到的字段、有值的。
 * 没有值的字段在 beforeStates / afterStates 里写原因（开放取值）：empty 这一版没有这个字段（没设或清空了），
 * changed 之后又改过，unreadable 现在读不到这条。上一个发布版的进程不写这两项，界面按读不到的通用说法写，不猜。
 */
const changeDetailSchema = z.object({
  memoryId: z.string(), kind: z.string(), fields: z.array(z.string()),
  before: z.record(z.string(), z.string()).optional(), beforeStates: z.record(z.string(), z.string()).optional(),
  after: z.record(z.string(), z.string()), afterStates: z.record(z.string(), z.string()).optional(),
})

/** 还原的条数（restore-dreams-run 的结果，见 dreamsRestore）。 */
const restoreCountsSchema = z.object({
  restored: z.number().int().nonnegative(), created: z.number().int().nonnegative(),
  changedAfter: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(),
  skippedItems: z.array(z.object({ memoryId: z.string(), reason: z.string() })),
  laterRuns: z.number().int().positive().optional(),
  /** 梦境处理掉、这次还原会重新挂回待处理的矛盾数；没有时不带（升级前的运行不挂，不算）。 */
  findings: z.number().int().positive().optional(),
  /** 只拿掉补回的历史版本、现在的内容不动的几条；没有时不带。 */
  historyOnly: z.number().int().positive().optional(),
})

/**
 * 运行报告里一项撤不了的原因（打开视图时预先算，以点下时 undo 的结果为准）：expired 改前版本已过保留期；changed 之后又改过，
 * 单撤会冲掉之后的改动；deleted 有一条此刻在最近删除里，恢复后才能撤；member-deleted 这一组有记忆已经彻底删除。前提不预先算，点下时才判。
 */
export const RUN_BLOCK_REASONS = ['expired', 'changed', 'deleted', 'member-deleted'] as const
export type RunBlockReason = (typeof RUN_BLOCK_REASONS)[number]
const runBlockReasonSchema = z.enum(RUN_BLOCK_REASONS)

/** 一次运行跳过的按（步骤，原因）计的处数：梦境记录里存的（storage/schema.ts）和运行报告给界面的是同一个形状。 */
export const dreamsSkipCountsSchema = z.array(z.object({ step: z.string(), reason: z.string(), n: z.number().int().positive() }))

export const dreamsRunReportSchema = z.object({
  entryId: z.string(),
  /** 这次运行所在那一串的 id（串的第一个运行 id，取自运行前快照的说明）：界面把同一串的几次合成一项。开关关着开始的串没有，逐次显示。 */
  chain: z.string().optional(),
  scope: scopeSchema,
  at: z.number(),
  state: z.string(),
  stopReason: z.string().optional(),
  /** 中途停下的具体原因（见 dreamsCauseSchema），只在 partial 且记下了原因时有。 */
  stopCause: dreamsCauseSchema.optional(),
  undoneAt: z.number().optional(),
  /** 这一串还原完成的时刻（state 是 restored）。 */
  restoredAt: z.number().optional(),
  /** 还原这一串时用户写下的意见原文（所选的那一串才有），撤回还原时清掉。 */
  restoreNote: z.string().optional(),
  isRestorable: z.literal(true).optional(),
  /** 整次撤销执行过但还有回执留着（撤不了的跳过了）：state 不写 undone，剩下的照常能撤；界面写明上次整批撤销没撤完。 */
  isUndoIncomplete: z.literal(true).optional(),
  usageTokens: z.number().nonnegative().optional(),
  /**
   * 运行中跳过的操作，只有最近一次运行带（梦境记录只存最近一次）。counts 按（步骤，原因）计，total 是它们的合计；
   * 旧版写的记录没有按原因的处数，这时只有 total（那时的总数含步骤没做完的）。没有要说的跳过时不带。
   */
  skipped: z.object({
    total: z.number().int().positive(),
    counts: dreamsSkipCountsSchema.optional(),
  }).optional(),
  names: z.record(z.string(), z.string()),
  changes: z.array(z.object({
    op: z.string(), memoryId: z.string(), kind: z.string(), group: z.string().optional(), isUndoable: z.boolean(), blockReason: runBlockReasonSchema.optional(),
    /** 这一项（成组的整组）全部回执的 op：整批撤销被其中任一条挡住时按它找到这一项。 */
    ops: z.array(z.string()).optional(),
    /** 逐条改了什么：改了哪些字段、改前（取自改前快照，快照不在时没有）、改后（取自回执），已遮盖。 */
    details: z.array(changeDetailSchema).optional(),
    /** 依据节选（下钻补上的取它读到的那段）；没有记录依据时为空。 */
    excerpts: z.array(reportExcerptSchema).optional(),
  })),
  results: z.array(z.object({
    group: z.string(), op: z.string().optional(), fromKind: z.string(), change: z.string(), newer: z.string(), older: z.string(),
    isImportant: z.literal(true).optional(), reason: z.string(), excerpts: z.array(reportExcerptSchema), olderBoundNote: z.string().optional(),
    /** 旧的一方用出处时间当上限时上限那一刻：界面有它就按语言写成说明，没有（旧报告）才显示 olderBoundNote 整句。 */
    olderBoundAt: z.number().optional(),
    /** 和直接做了的同一套撤销资格（见 RUN_BLOCK_REASONS）。 */
    ops: z.array(z.string()).optional(), isUndoable: z.boolean().optional(), blockReason: runBlockReasonSchema.optional(),
    /** 这一组还在的回执逐条改了什么，按回执顺序，写法同 changes[].details；组撤完了没有。 */
    details: z.array(changeDetailSchema).optional(),
    /** 这一组回执实际改动的记忆 id（还在的回执和账本上记下的撤过的都算），按顺序去重；改动数按它算。组撤完、又没记下撤过的（旧版改写过条目）时没有。 */
    targets: z.array(z.string()).optional(),
  })),
  /**
   * 经梦境撤销撤成的回执（单撤、整批撤），按组合并，写法同 changes：成组的整组一项、op 是组里第一条，ops 是这一项全部回执的 op。
   * 处理矛盾的组、下钻补上的、稿和回看补记写下的、回执还在条目上的不在这里。
   */
  undoneChanges: z.array(z.object({ op: z.string(), ops: z.array(z.string()), memoryId: z.string(), kind: z.string(), group: z.string().optional() })).optional(),
  indexOps: z.number().int().nonnegative(),
  indexTopics: z.array(z.string()).optional(),
  drill: z.object({
    drills: z.number(), archivedSessionsRead: z.number(),
    unreadable: z.array(z.object({ memoryId: z.string(), sessionId: z.string(), reason: z.string() })),
    /**
     * 直接补上的：gap 是补的哪种缺口（开放取值）；receiptOp 是能按 op 撤的回执（补回的历史版本、补写的内容），
     * 回执已不在时 isUndone；撤不了时带 blockReason（见 RUN_BLOCK_REASONS）。
     */
    filled: z.array(z.object({
      memoryId: z.string(), kind: z.string(), opId: z.string(), excerpts: z.array(reportExcerptSchema), gap: z.string().optional(),
      receiptOp: z.string().optional(), isUndone: z.literal(true).optional(), blockReason: runBlockReasonSchema.optional(),
    })),
    /**
     * 交给用户的稿（已遮盖）：id 是采纳、不用时认它的键（上一个发布版写的稿没有，不能采纳）；state 是 open 等你定、adopted 采纳了、
     * dismissed 不用了（开放取值）；original、type 是目标这条现在的正文和类型；isAdoptable 是此刻能采纳（同服务端采纳时的判定）；
     * 采纳后 receiptOp 是能按 op 撤的回执，回执已不在时 isUndone，撤不了时带 blockReason（见 RUN_BLOCK_REASONS）。
     */
    proposals: z.array(z.object({
      memoryId: z.string(), kind: z.string(), content: z.string(), reason: z.string().optional(), excerpts: z.array(reportExcerptSchema),
      id: z.string().optional(), state: z.string().optional(), summary: z.string().optional(), factTime: z.string().optional(), original: z.string().optional(), type: z.string().optional(),
      isAdoptable: z.boolean().optional(), receiptOp: z.string().optional(), isUndone: z.literal(true).optional(), blockReason: runBlockReasonSchema.optional(),
    })),
  }).optional(),
  review: z.object({
    unavailable: z.object({ reason: z.string() }).optional(),
    sessions: z.array(z.object({ sessionId: z.string(), title: z.string().optional(), state: z.string(), reason: z.string().optional(), throughSeq: z.number().optional() })),
    items: z.array(z.object({
      id: z.string(), sessionId: z.string(), kind: z.string(), action: z.string(), reason: z.string().optional(), isImportant: z.literal(true).optional(),
      receiptOp: z.string().optional(), memoryId: z.string().optional(), isUndone: z.literal(true).optional(),
      /** 写下的那条撤不了的原因（见 RUN_BLOCK_REASONS）。 */
      blockReason: runBlockReasonSchema.optional(),
      /** memoryId 那条所在的范围和名字（按它所在的范围取，可能是全局）；找不到时没有 name。 */
      scope: scopeSchema.optional(), name: z.string().optional(),
      target: z.object({ memoryId: z.string(), relation: z.string(), scope: scopeSchema.optional(), name: z.string().optional() }).optional(),
      draft: z.object({
        type: z.string(), name: z.string(), summary: z.string(), content: z.string(), isGlobalCandidate: z.literal(true).optional(),
        conversationAt: z.number().optional(), reason: z.string().optional(),
        /** 采纳时要改的目标，更新稿还带上当前正文。 */
        adopt: z.object({ kind: z.string(), memoryId: z.string().optional(), scope: scopeSchema.optional(), name: z.string().optional(), original: z.string().optional() }),
      }).optional(),
      draftState: z.string().optional(),
      isAdoptable: z.boolean(),
      excerpts: z.array(reportExcerptSchema),
    })),
  }).optional(),
})
export type DreamsRunReport = z.infer<typeof dreamsRunReportSchema>

/**
 * dreams-report 的结果：ready 时按开始时间倒序；isComplete 为假：账本有条目读不出，没列出。unreadable：账本读不出。
 * retentionMs：读报告那一刻的保留期（毫秒），撤销确认句、「已过保留期」写的天数按它算。
 */
export const dreamsReportSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'), isComplete: z.boolean(), runs: z.array(dreamsRunReportSchema), retentionMs: z.number(),
    /**
     * 正在做的还原、回到还原前、撤回（还原记录是进行中或撤回中，且这个范围此刻被认领着）：哪个范围、在做哪一样。
     * 这些范围不出现在 interruptedRestores、interruptedUndos 里。
     */
    runningRestores: z.array(z.object({ scope: scopeSchema, doing: z.enum(['restore', 'rollback', 'undo']) })).optional(),
    /** 做到一半的还原（「上次还原没做完」，范围此刻没被认领）：哪个范围、什么时候开始的。 */
    interruptedRestores: z.array(z.object({ scope: scopeSchema, startedAt: z.number() })).optional(),
    /** 做到一半的撤回（「上次撤回没做完」，范围此刻没被认领）：哪个范围、撤回什么时候开始的。 */
    interruptedUndos: z.array(z.object({ scope: scopeSchema, startedAt: z.number() })).optional(),
    /**
     * 能「撤回这次还原」的还原（每个范围最多一次）：chain 是所选的那一串，restoredAt 是还原完成的时刻。不看那一串的运行还在不在报告里
     * （批次条目可能先到期）。isSuperseded：还原之后这个范围的梦境又开始过新的一串，不能再撤回，界面写一句说明。
     */
    restoreUndos: z.array(z.object({ scope: scopeSchema, chain: z.string(), restoredAt: z.number(), isSuperseded: z.literal(true).optional() })).optional(),
  }),
  z.object({ status: z.literal('unreadable') }),
])
export type DreamsReport = z.infer<typeof dreamsReportSchema>

/** 回看补记会话清单（list-review-sessions 的结果）：只有 ok 时有 sessions；读不出时只给原因，不给空清单。 */
export const reviewSessionsSchema = z.object({
  state: z.enum(['ok', 'sessions-unlisted', 'archive-unknown', 'no-review-unknown']),
  sessions: z.array(z.object({ sessionId: z.string(), title: z.string().optional(), isMarked: z.boolean() })).optional(),
})
export type ReviewSessions = z.infer<typeof reviewSessionsSchema>

/** review-drafts 一份稿的结果。adopted 时带新建或补证的那条和回执 op（可按 op 撤）。 */
export const REVIEW_DRAFT_OUTCOMES = ['adopted', 'dismissed', 'stale', 'gone', 'busy', 'failed'] as const
export type ReviewDraftOutcome = (typeof REVIEW_DRAFT_OUTCOMES)[number]

/** run-dreams 的结果种类：照手动运行的结果，另加 sessions-running（有会话在跑、没带 force，没有运行）。 */
export const DREAMS_RUN_KINDS = ['completed', 'yielded', 'failed', 'not-due', 'lost', 'model-unavailable', 'sessions-running'] as const

/** 体检视图的文件名（在视图目录里，与全局视图并列）。 */
export const GUI_CHECKUP_VIEW_FILE = 'checkups.json'

/**
 * 体检视图：只写各进程共有的事实（共享的设置表和体检记录），所有窗口看到同一份。在设置改了、体检做完或没做成、
 * 调度检查发现状态变了（到期了、别的进程写了完成记录）、体检认领和释放时重写，内容没变不重写。
 */
export const checkupViewSchema = z.object({
  version,
  generatedAt,
  /** 体检开关（本进程的配置，几个进程不一致时以后写的为准）：关着时自动体检不跑。 */
  governanceEnabled: z.boolean(),
  /** 「全部」的频率，即默认值；没设过为 manual（仅手动）。 */
  defaultFrequency: autoCheckupFrequencySchema,
  /** 「全部」手动体检的最近一次结果（体检记录表键 all 的那条）；没做过为 null。 */
  allResult: checkupResultSchema.nullable(),
  /**
   * 自动体检选的模型（选择键 checkup）；没选（用默认模型）为 null。
   * 可缺省：上一个发布版的进程和这一版共用视图文件、版本号相同，它写的视图没有这个字段，读的一方按没选处理。
   * 只加可选字段不换版本号，换了两边会互相把对方写的视图判成过期。
   */
  model: modelSelectionSchema.nullable().optional(),
  /**
   * 设置页模型选择器的当前值（选择键 checkup、dreams），能分出「读不出」。读不出时 model 仍写 null：上一个发布版只认 model。
   * 可缺省：上一个发布版的进程写的视图没有。读的一方不按 model 或「没选」猜，设置页的选择器写「无法确认当前选择」并置灰，等这一版重写视图。
   */
  selections: z.object({
    checkup: selectionReadSchema,
    /**
     * 不再使用的一项（原话检索扩查的选择）：写出时固定为 null，读的一方不看它。
     * 可缺省，不换版本号：上一个发布版的进程和这一版共用视图文件，它要求这一项必填；等视图下次换版本号时删掉。
     */
    expansion: selectionReadSchema.optional(),
    /** 记忆梦境选的模型（选择键 dreams）。可缺省：上一个发布版的进程写的视图没有，读的一方按「无法确认」处理。 */
    dreams: selectionReadSchema.optional(),
  }).optional(),
  /**
   * 记忆梦境的总况：开关表读没读全，两个默认开关（「全部」上的），最近七天的用量和上限（0 为不限）。
   * 可缺省：上一个发布版的进程写的视图没有，读的一方按读不到处理，不当成关、0。isComplete 为假时各范围不写 dreams。
   */
  dreams: dreamsOverviewSchema.optional(),
  /** 全局在前，项目按路径排序：目录里的全部项目，含没有活跃记忆的（它们的设置和上次体检照样给界面看）。 */
  scopes: z.array(z.object({
    /** 职责：没开梦境写 full；缺字段（上一版写的）按看不出，界面不说下次自动体检，也不说梦境状态。 */
    checkupDuty: checkupDutySchema.optional(),
    dreamsCoverage: dreamsCoverageSchema.optional(),
    /** 梦境体检一步上次查成的时刻：只在梦境范围、查成过时有；坏值（不是有限正数、超出日期能表示的范围）按没有处理，界面不写日期。 */
    dreamsCheckedAt: optionalInstant,
    /** 这个范围的记忆梦境：开关、回看补记开关（只在项目）、最近一次运行。开关表读不全或旧进程写的视图没有。 */
    dreams: scopeDreamsSchema.optional(),
    scope: scopeSchema,
    /**
     * 可体检：全局总是，项目要有活跃记忆（同健康视图、memory_health 的体检清单）。
     * 不可体检的不到期、没有下次时间，旧的失败和「模型用不了」也不写（不会再试）；「全部」体检不查它。
     */
    isCheckable: z.boolean(),
    /** 有效频率（见 resolveAutoCheckup）。 */
    frequency: autoCheckupFrequencySchema,
    /** 单独设置；false = 跟随「全部」。 */
    isOwn: z.boolean(),
    /** 上次体检：最近一次体检完成记录的完成时间（升级前体检过、还没有完成记录的取内容检查缓存的时间）；从没体检过为 null。 */
    lastCheckupAt: z.number().nullable(),
    /** 上次体检是谁发起的：只在上次体检取自完成记录时有；不认识的取值按没有处理，界面按看不出写。 */
    lastCheckupBy: z.enum(CHECKUP_INITIATORS).optional().catch(undefined),
    /** 下次自动体检：上次体检加有效频率的天数；仅手动、从没体检过为 null。 */
    nextCheckupAt: z.number().nullable(),
    /** 已到期：有效频率不是仅手动，且从没体检过或已到下次自动体检的时间。 */
    isDue: z.boolean(),
    /** 进行中：任一进程认领着这个范围、认领没过期（手动或自动体检、整理主题索引、记忆梦境、处理梦境的还原）。agent 的 memory_scan 不认领，不算。 */
    isInProgress: z.boolean(),
    /** 占着范围的是整理主题索引还是处理梦境的还原：只在进行中、认领写了占用者时有；不认识的取值按没有处理。 */
    claimedBy: z.enum(CLAIM_HOLDERS).optional().catch(undefined),
    /**
     * 自动体检连续没做完（模型调用出错、输出解析不了、体检出错）：次数、下次重试时间、最近一次的原因。
     * 没到上限时 1 小时后再试；到了上限（isRetryLimitReached）等到下一个周期。到期了但还没到重试时间的不跑。
     * 这个范围做完一次体检（手动、自动、agent）就清掉；没有为 null。
     */
    failure: z.object({
      count: z.number().int().positive(),
      retryAt: z.number(),
      isRetryLimitReached: z.boolean(),
      cause: checkupCauseSchema,
    }).nullable(),
    /** 最近一次自动体检的尝试是「模型用不了」（宿主没有默认模型、未登录、缺凭据）：原因，注明是不是选的模型；不是为 null。不算失败，下一次调度检查再试。 */
    modelUnavailable: modelUnavailableCauseSchema.nullable(),
    /** 这个范围最近一次界面手动或自动体检的结果（「全部」体检也给每个被查的范围写一条）；没有为 null。 */
    lastResult: checkupResultSchema.nullable(),
  })),
})
export type CheckupView = z.infer<typeof checkupViewSchema>

// —— 命令 ——

const allowCrossWorkspace = z.boolean().optional()
/** 记忆类型的英文名：小写字母和连字符（同 types.ts 的类型标识约定、设置页的校验）。 */
const typeNameSchema = z.string().regex(/^[a-z]+(?:-[a-z]+)*$/)
/** 目标记忆所在的作用域（见 scopeOfMemory）：服务端只动这一份，跨项目门仍按借来的会话判定；缺省按借来的会话定位。 */
const targetScope = scopeSchema.optional()

/** 卡片加载时记忆的版本（MemoryCard 的 updatedAt 与 digest）。 */
const memoryBaseSchema = z.object({ updatedAt: z.number(), digest: z.string() })
const mergeRefSchema = z.object({ memoryId: z.string(), layer: targetScope, base: memoryBaseSchema })
/** 「整理所选」一次最多几条：记忆查看多选的上限，整理命令的条数上限也用它（暂定）。 */
export const MAX_BATCH_EDIT = 20
const draftRefSchema = z.object({ memoryId: z.string(), layer: targetScope })
/** 批量审稿和确认记忆都逐项写入，界面与命令共用同一上限，超过时请用户分批。 */
export const MAX_REVIEW_DRAFTS = 100
/** 用户对照过的改后稿（draft-edit 改稿后「应用」）：采纳时替换稿的正文，带摘要时连摘要。 */
const revisedDraftSchema = z.object({ content: z.string().min(1), summary: z.string().optional() })
export type RevisedDraft = z.infer<typeof revisedDraftSchema>

/** 「让模型改」的一稿：正文、摘要每次都有；名称、标签缺省 = 模型没改。只在界面和命令之间来回，不落盘。 */
export const memoryDraftSchema = z.object({
  content: z.string().min(1),
  summary: z.string(),
  name: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
})
export type MemoryDraft = z.infer<typeof memoryDraftSchema>
/** 整理计划里模型给的提问：问题，和不回答时的默认处理（输入框的占位文字）。 */
const planQuestionSchema = z.object({ text: z.string(), placeholder: z.string() })
/** 「整理所选」里单项「再改改」带的这一项计划：用户确认过的理由、提问和回答（没回答 = 按默认处理）。 */
export const planNoteSchema = z.object({ reason: z.string(), question: planQuestionSchema.optional(), answer: z.string().optional() })
export type PlanNote = z.infer<typeof planNoteSchema>
/** 整理计划里每条记忆的动作：改写、删除、不动。 */
export const PLAN_ACTIONS = ['rewrite', 'delete', 'keep'] as const
export type PlanAction = (typeof PLAN_ACTIONS)[number]
/**
 * 整理计划（plan-edits 的结果）：understanding 一两句复述用户要什么；ops 每条选中的记忆恰好一项，按选中的顺序。
 * into 只在删除项上，指承接它内容的那条（本次选中的另一条，动作是改写或不动）；question 只在改写项上。只在界面和命令之间来回，不落盘。
 */
export const editPlanSchema = z.object({
  understanding: z.string(),
  ops: z.array(z.object({
    memoryId: z.string(),
    action: z.enum(PLAN_ACTIONS),
    reason: z.string(),
    into: z.string().optional(),
    question: planQuestionSchema.optional(),
  })),
})
export type EditPlan = z.infer<typeof editPlanSchema>
export type PlanOp = EditPlan['ops'][number]
/**
 * 按计划出稿（draft-plan）的一个改写项：用户确认过的理由、提问和回答（没回答 = 按默认处理），
 * absorbs 是计划里内容并进这一项、用户确认要删的记忆（into 指向这一项的删除项）。
 */
export const draftPlanOpSchema = z.object({
  memoryId: z.string(),
  reason: z.string(),
  question: planQuestionSchema.optional(),
  answer: z.string().optional(),
  absorbs: z.array(z.string()).optional(),
})
export type DraftPlanOp = z.infer<typeof draftPlanOpSchema>
/**
 * 「整理所选」应用的一项（apply-edits 的 ops）：改写带写进去的四个面（同直接改）；删除带 into，是计划里承接它内容的那条
 * （本批的某个改写项或 keep 里的一条）。都带卡片版本。
 */
export const applyEditOpSchema = z.discriminatedUnion('kind', [
  mergeRefSchema.extend({ kind: z.literal('edit'), content: z.string().min(1), name: z.string().min(1), summary: z.string(), tags: z.array(z.string()) }),
  mergeRefSchema.extend({ kind: z.literal('forget'), into: z.string().optional() }),
])
export type ApplyEditOp = z.infer<typeof applyEditOpSchema>
/** 直接改、直接合并写进去的四个字段；allowSecret：疑似密钥经用户确认后放行（高危密钥一律拦）。 */
const editFields = {
  content: z.string().min(1),
  name: z.string().min(1),
  summary: z.string(),
  tags: z.array(z.string()),
  allowSecret: z.boolean().optional(),
  allowCrossWorkspace,
}

/** 宿主命令名（不带斜杠）。 */
export const MEMORY_COMMAND_NAME = 'memory'

/**
 * 面板动作的通道：插件在宿主连接上注册的逻辑通道，不经过会话，不往会话日志里写命令记录。
 * `run` 的参数是 `{ sessionId, input }`，input 是命令名之后的原文（子命令加 JSON 参数，同宿主交给命令处理器的那段），结果的形状同命令执行结果（`{ result: { kind, text } }`）；
 * `ping` 只确认通道通着。
 */
export const MEMORY_RPC_CHANNEL = '/plastic-memory'
export const MEMORY_RPC_RUN = 'run'
export const MEMORY_RPC_PING = 'ping'

/**
 * `/memory` 子命令的参数。文本编码：`/memory <cmd> <其余字段的 JSON 对象>`，没有其余字段时只写子命令，
 * 如 `/memory info`、`/memory resolve {"decisionId":"pd_x","verdict":"keep-left"}`（见 encodeMemoryCommand）。
 */
/** 「这两条互相矛盾」的补充说明最多几个码点（去首尾空白后）。 */
export const RAISE_NOTE_MAX = 500
/** 还原时写下的「这次整理哪里不满意」最多几个码点（去首尾空白后）：同「这两条互相矛盾」的补充说明，一两段话放得下。 */
export const DREAMS_RESTORE_NOTE_MAX = 500
/** raise-conflict 的结果：existing 这一对已有未决条目；created 建了（或重开、写回）；created-gone 建了之后被处理、删掉或改判成冲突以外的种类。 */
export const RAISE_OUTCOMES = ['existing', 'created', 'created-gone'] as const
/** raise-conflict 建了条目时卡上的建议：ready 有建议；not-conflict 建议是都保留；none 暂时没有；held 按「重要、等你定」放回，卡上是梦境之前的方案。 */
export const RAISE_SUGGESTIONS = ['ready', 'not-conflict', 'none', 'held'] as const

// —— 语义检索 ——

/** 本机 Ollama 的默认地址：设置页「检测本机 Ollama」探它，采用建议时把它填进接口地址（服务端按回环地址补 /v1）。 */
export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

/** 嵌入接口地址能用时交回解析结果：http、https 的绝对地址，不带用户名密码、查询串和片段（空的 ? 和 # 也算），免得拼出的路径落进参数里。服务端定身份和设置页校验共用这一处。 */
export function parseEmbeddingUrl(text: string): URL | undefined {
  const url = URL.parse(text)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(text)) return
  return url
}

/** 回环地址，和宿主代理直连的口径一致。解析后的地址里，映射的 IPv4 回环写成十六进制。 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || /^127\.\d+\.\d+\.\d+$/.test(host)
    || host === '[::1]' || host === '[::]' || host === '0.0.0.0' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]+\]$/.test(host)
}

/**
 * 语义检索失败的种类：unreachable 连不上，timeout 请求超时（后台算向量、测试连接），auth key 不对（401、403），model 没有这个模型（404 或接口明确报模型不存在），
 * http 其他状态码（code），invalid-response 回的不是能用的向量，credential 宿主凭据库读不出，invalid-url 地址不合要求，other 认不出的原因。
 * scan-timeout 是检索没赶上时限：取查询向量超时，或拿到了却没在时限内和库里的向量比完，那次检索只用关键词。
 * store-write 是后台把向量算回来了，却写不进本地库（只读、磁盘满、一直被占着）。
 */
export const SEMANTIC_FAILURES = ['unreachable', 'timeout', 'auth', 'model', 'http', 'invalid-response', 'credential', 'invalid-url', 'scan-timeout', 'store-write', 'other'] as const
/** 测试连接和后台失败记录共用的类别与状态码。 */
export const semanticFailureSchema = z.object({ kind: z.enum(SEMANTIC_FAILURES), code: z.number().int().optional() })
export type SemanticFailure = z.infer<typeof semanticFailureSchema>

const embeddedCountSchema = z.object({ embedded: z.number().int().nonnegative(), total: z.number().int().nonnegative() })

/**
 * 设置页的语义检索状态和规模：total 是现在符合收录条件的记忆条数、原话段数，tokens 是它们全部发出去的估算；
 * embedded 是已有当前向量的；segments 为 null 时原话收录关着，不发原话。开关关着时 embedded、skipped 都是 0，没有 failure。
 */
export const semanticStateSchema = z.object({
  memories: embeddedCountSchema,
  segments: embeddedCountSchema.nullable(),
  tokens: z.number().int().nonnegative(),
  /** 被接口拒收、跳过的条数。 */
  skipped: z.number().int().nonnegative(),
  /** 上次失败的原因和时刻。isStopped 只配 store-write：读这次状态之前，后台已经因为一直写不进而停下（读了就会再试）。 */
  failure: semanticFailureSchema.extend({ at: z.number(), isStopped: z.boolean().optional() }).optional(),
  /** 接口连续出错，后台和查询都暂停着。 */
  isPaused: z.boolean(),
  /** 现在的向量文件实际是多少维，请求带没带维度参数。没启用、还没算过第一批时没有这一项。 */
  vector: z.object({ dimensions: z.number().int().positive(), isRequested: z.boolean() }).optional(),
})
export type SemanticState = z.infer<typeof semanticStateSchema>

/**
 * 检索输出上限的生效情况。result：配置的上限用不着调宿主阈值（unneeded）、已经调高（ok）、该调但没调成（failed）；
 * effectiveChars 是检索实际用的上限（字），没调成时比配置的小。
 */
export const searchOutputStateSchema = z.object({
  result: z.enum(['unneeded', 'ok', 'failed']),
  effectiveChars: z.number().int().positive(),
})
export type SearchOutputState = z.infer<typeof searchOutputStateSchema>

/** 测试连接的结果：连上了交回接口实际给的向量维度，没连上交回原因。rejectedCode 是接口拒绝所填维度时的状态码，没填或没被拒就没有。 */
export const semanticTestSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok'), dimensions: z.number().int().positive(), rejectedCode: z.number().int().optional() }),
  z.object({ status: z.literal('failed'), failure: semanticFailureSchema }),
])
export type SemanticTest = z.infer<typeof semanticTestSchema>

/** 本机 Ollama 的检测结果：models 是已装的全部模型，suggested 是其中建议用来嵌入的。 */
export const ollamaDetectionSchema = z.discriminatedUnion('found', [
  z.object({ found: z.literal(false) }),
  z.object({ found: z.literal(true), models: z.array(z.string()), suggested: z.array(z.string()) }),
])
export type OllamaDetection = z.infer<typeof ollamaDetectionSchema>

export const memoryCommandSchema = z.discriminatedUnion('cmd', [
  z.object({ cmd: z.literal('info') }),
  /**
   * 裁决一条体检挂的待处理项（冲突、四种新发现）。current 只配 as-versions：留作当前状态的那条，必须是这一对里的一条。
   * suggestionId 指向条目上改指令文件里一句的建议时回 invalid-args、什么都不动（那种建议只走 prepare-rule-edit、apply-rule-edit）。
   */
  // keep：「几个项目另有规定」卡上的「保留」，只配这种卡、verdict 只能是 dismiss，不和 current、suggestionId 同给（各回 invalid-args）。
  // cardFingerprint 是加载卡时的卡指纹，base 是卡上全局记忆卡的 updatedAt、digest；只用来比对，卡或这条全局记忆变过回 stale。成功结果带 keepId
  z.object({
    cmd: z.literal('resolve'), decisionId: z.string(), verdict: z.enum(RESOLVE_VERDICTS), current: z.string().optional(), suggestionId: z.string().optional(),
    keep: z.object({ cardFingerprint: z.string(), base: memoryBaseSchema }).optional(), allowCrossWorkspace,
  }),
  /**
   * 「采纳建议」：按条目上 id 为 suggestionId 的处理建议落盘，界面不回传建议内容。收横向、垂直冲突。保留 A、保留 B、都保留
   * 记法同 resolve 的 keep-left / keep-right / keep-both（另记依据和结论代码），撤销、最近删除、败方含高危密钥时的物理删除都同 resolve。
   * 融合：保留方改写成融合稿、另一条进最近删除，整批一份快照，条目结清为 plan-applied，结果的 memoryIds 是保留方、被并入的；
   * 撤销按回执把两条都恢复、冲突回到待处理；从最近删除恢复被并入的那条只恢复它。某一项没写成时同 apply-edits：已写的条件退回，
   * 没退干净的回 isPartial（没退回、仍是这次写下的另记一笔可撤销的账，decisionId 是那一笔），冲突条目不结清。
   * 服务端认领条目后核对：建议 id 一致、依据版本（冲突指纹、每条的完整内容指纹和作用域键）仍是此刻的，对不上回 stale，什么都不动；
   * 写入时锁内按依据再比一次。条目不在待处理回 not-found；不是冲突回 invalid-args。过跨项目门（同 resolve）。
   * 垂直冲突：删除这条记法同 resolve 的 keep-right，都保留同 keep-both；改写这条记忆同融合（条目结清为 plan-applied，回执只有改写一项、没有败方，
   * 撤销后记忆恢复、冲突回到待处理）。另按这条记忆此刻对应的指令文件核对依据里的基线指纹，拿不到或指令文件改过回 stale；在哪个会话里采纳都一样。这条命令不改指令文件（改其中一句的建议或方案回 invalid-args，要走 prepare-rule-edit、apply-rule-edit）。
   * 依据是要求时（补充要求）带 proposal（draft-proposal 回的方案，依据版本原样带回）代替 suggestionId：落盘、撤销、核对同上，结清时记来源 request；
   * 操作和结论对不上（每条恰好一项、按条目顺序，融合的改写项在合并规则选的保留方上）回 invalid-args；
   * 改写稿含高危密钥回 secret-critical，含疑似密钥回 secret-suspected，用户确认后带 allowSecret 重发（采纳建议不再确认，allowSecret 不看）。
   */
  z.object({
    cmd: z.literal('apply-proposal'), decisionId: z.string(), suggestionId: z.string().optional(), proposal: requestedProposalSchema.optional(),
    allowSecret: z.boolean().optional(), allowCrossWorkspace,
  }).refine(c => (c.suggestionId === undefined) !== (c.proposal === undefined), { message: 'suggestionId 与 proposal 恰好给一个' }),
  /** 撤销一条已裁决条目：去掉 settled，记了快照的按它恢复败方（提升为全局则恢复原位）；直接改、移到项目的撤销后条目移出账本；
   *  模型改写、替代（全部记忆视图的 modelChanges）按改前快照恢复，撤销后条目标已撤销留着。
   *  六类撤销遇到目标之后又被改过（或已不在原处）一律回 stale、条目留着；合并的撤销不会只恢复一半：要么都不动，要么写回的那条中途被第三方改过、停在第三方的版本。
   *  snapshotId 可选：界面看到的那次结清的改前快照（最近删除里来源的 snapshotId），条目期间撤销后又重新裁决过、对不上的回 stale、什么都不动。
   *  op 可选：只撤记忆梦境批次条目里的这一条回执（回执上的 op；属于一组的连同同组的），之后整批撤销只撤剩下的；别的条目给了回 not-found。 */
  // operationId：撤销改指令文件里的那一句时带结果卡上的改动 id，和条目回执的不一致回 stale
  // keepId：撤销「几个项目另有规定」卡上的一次保留时带保留结果里的 keepId（这种卡必带，别的种类带了回 invalid-args），和条目上记的不一致回 stale
  z.object({ cmd: z.literal('undo'), decisionId: z.string(), snapshotId: z.string().optional(), op: z.string().optional(), operationId: z.string().optional(), keepId: z.string().optional(), allowCrossWorkspace }),
  /**
   * 改指令文件里的一句，第一步（只在界面命令通道）：条目 id 加建议 id 或回传的方案（结论 edit-rule）二选一。核对条目、依据、现读定位那一句和改后的一句，
   * 通过则在本进程内存里记一张一次性凭据（10 分钟过期），回凭据 id 和要给用户看的内容（ruleEditPrepared）；不通过回 not-editable（带原因）或 stale。不写任何东西。
   */
  z.object({
    cmd: z.literal('prepare-rule-edit'), decisionId: z.string(), suggestionId: z.string().optional(), proposal: requestedProposalSchema.optional(),
  }).refine(c => (c.suggestionId === undefined) !== (c.proposal === undefined), { message: 'suggestionId 与 proposal 恰好给一个' }),
  /**
   * 第二步：只带凭据 id。凭据取出即作废；不存在、过期、用过回 stale 带 isCredentialLost（界面可以重新准备）。
   * 认领、锁内复核后替换那一行并结清条目；结果见 ruleEdit.outcome。
   */
  z.object({ cmd: z.literal('apply-rule-edit'), credentialId: z.string() }),
  z.object({ cmd: z.literal('promote'), decisionId: z.string(), target: z.enum(['global', 'agents-md']), allowCrossWorkspace }),
  z.object({ cmd: z.literal('keep-local'), decisionId: z.string(), allowCrossWorkspace }),
  /**
   * 按记忆 id 把一条项目记忆提升为全局（建议整理「放错层」）。同 promote：快照先行，在账本里留一条已结清的提升
   * （记忆已是提升候选时就结清那一条），结果的 decisionId 交给 undo 撤销。isCandidateRequired：就地提升（对话卡片、右侧栏
   * 「这次新写入的」）只认此刻仍是提升候选的那一份，别处已「留在本项目」的回 not-found。target 同 promote，缺省 global：
   * agents-md 写进 AGENTS.md、项目里那条软删，插件不再管理它，不留账、不可撤销（结果不带 decisionId）。
   */
  z.object({
    cmd: z.literal('promote-memory'), memoryId: z.string(), layer: targetScope, isCandidateRequired: z.boolean().optional(),
    target: z.enum(['global', 'agents-md']).optional(), allowCrossWorkspace,
  }),
  /**
   * 按记忆 id 把一条提升候选留在本项目（对话卡片、右侧栏「这次新写入的」）。同 keep-local：清掉候选标记，在账本里留一条
   * 已结清的 keep-local（记忆已在等你决定里时就结清那一条），以后体检不再提。不是候选（已提升、已留下、已删）回 not-found。
   */
  z.object({ cmd: z.literal('keep-local-memory'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /**
   * 把一条全局记忆移到 workspacePath 那个项目（建议整理「放错层」里全局那条，与 promote-memory 对称）：只认全局那一份，
   * 内容、id、出处、时间戳不动，全局那份不再存在。目标项目已有同 id 的记忆（在用的或最近删除里的）回 target-taken，什么都不动。
   * 跨项目门按目标项目判。快照先行，在账本里留一条已结清的移动，结果的 decisionId 交给 undo 撤销（搬回全局）。
   */
  z.object({ cmd: z.literal('move-memory'), memoryId: z.string(), workspacePath: z.string(), allowCrossWorkspace }),
  z.object({ cmd: z.literal('forget'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 从最近删除恢复一条记忆：它是某次裁决删掉的、那次裁决还能撤销时，等同撤销那次裁决（错误码与 undo 一致）；否则按快照或归档恢复。 */
  z.object({ cmd: z.literal('restore'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 彻底删除：在用的只收含密钥的；最近删除里的不等保留期到，连同快照里的副本现在就清掉。 */
  z.object({ cmd: z.literal('hard-delete'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 刷新一条记忆的确认时间（建议整理「很久没确认」的「仍然有效」），内容不动。不受体检开关影响。 */
  z.object({ cmd: z.literal('confirm'), memoryId: z.string(), layer: targetScope, allowCrossWorkspace }),
  /** 逐条刷新指定副本；跨项目授权留给单条确认。 */
  z.object({
    cmd: z.literal('confirm-memories'),
    items: z.array(z.object({ memoryId: z.string(), layer: scopeSchema })).min(1).max(MAX_REVIEW_DRAFTS),
  }),
  /**
   * 建议整理的「直接改」：正文、名称、摘要、标签换成给定值，updatedAt、lastConfirmedAt 记为当前时间；
   * 类型、作用域、出处、有效期、置信度、取代关系、召回统计不动。base 是卡片加载时的版本，磁盘上对不上回 stale，什么都不动。
   * 新内容含高危密钥回 secret-critical；疑似密钥回 secret-suspected，用户确认后带 allowSecret 重发。快照先行（项目记忆也拍），
   * 在账本里留一条已结清的条目，结果的 decisionId 交给 undo 撤销。
   */
  z.object({ cmd: z.literal('edit-memory'), memoryId: z.string(), layer: targetScope, base: memoryBaseSchema, ...editFields }),
  /**
   * 内容重复的「直接合并」：两条里按 mergeKeeperIndex 保留一条，按 edit-memory 的规则改成给定内容；另一条软删进最近删除。
   * 两条同拍一份快照，undo 把两条都恢复。
   */
  z.object({ cmd: z.literal('merge-memories'), memories: z.tuple([mergeRefSchema, mergeRefSchema]), ...editFields }),
  /** 借来的会话用哪个模型（「让模型改」的按钮与提示）：拿不到回 llm-unavailable；拿到了但不知道名字时 model 缺省。只读。 */
  z.object({ cmd: z.literal('model-info') }),
  /**
   * 「给出建议」：给一条未决的冲突生成处理建议，写到账本条目上（视图随后带出）。调用借来的会话的模型（选了融合或改写却没给稿时自动再问一次），不重新扫描、不写记忆。
   * 条目已有依据版本对得上的建议时直接回成功、不调用模型。条目不在待处理回 not-found；不是冲突回 invalid-args；
   * 垂直冲突按这条记忆对应的指令文件生成（项目记忆是它所在项目的，全局记忆是全局层的），取不到或不存在回 no-baseline，不调用模型、不记在条目上；
   * 一方已不在用回 not-found（带 memoryIds）；任一条含高危密钥回 has-secret，原文不发给模型。
   * 模型报错回 llm-failed（detail 已脱敏，鉴权错误只给错误码），输出不合格式、稿里带进了原文没有的密钥回 llm-invalid-output，
   * 两者都记在条目上，视图里是「生成失败」。模型判断不了哪条对时回成功（模型正常答了），记在条目上，视图里是 undecided。
   * 生成期间两条被改过回 stale；条目正被别处认领回 claimed，这一份丢弃。
   */
  z.object({ cmd: z.literal('suggest'), decisionId: z.string() }),
  /**
   * 「这两条互相矛盾」：用户在记忆查看里选出同一作用域的两条，指出它们互相矛盾，建一张带标记的冲突卡（via 'user'）并当场补一次建议。
   * memories 恰好两项、id 不同、都带 layer 且是同一作用域；note 是可选的补充说明，去首尾空白后最多 500 个码点。
   * note 含高危密钥回 secret-critical；两条要在用（not-found）、版本对得上（stale，都带 memoryIds）、不含高危密钥（has-secret）；
   * 账本读不全回 ledger-incomplete，这一对以前的处理记录说不准接哪一条回 ledger-ambiguous，这一对正被别处处理回 claimed；
   * 已有未决条目回成功，raise 为 existing（拿不到模型也一样）；要新建、重开时拿不到模型回 llm-unavailable。结果见 raise、suggestion。
   * 不写记忆，不过跨项目门。
   */
  z.object({ cmd: z.literal('raise-conflict'), memories: z.tuple([mergeRefSchema, mergeRefSchema]), note: z.string().optional() })
    .refine(c => c.memories[0].memoryId !== c.memories[1].memoryId, { message: '两项是同一条记忆' })
    .refine(c => c.memories.every(m => m.layer !== undefined), { message: '每一项都要带 layer' })
    .refine(c => c.memories[0].layer === undefined || c.memories[1].layer === undefined || sameScope(c.memories[0].layer, c.memories[1].layer), { message: '两条不在同一个作用域' })
    .refine(c => [...(c.note ?? '').trim()].length <= RAISE_NOTE_MAX, { message: `note 超过 ${RAISE_NOTE_MAX} 个字符` }),
  /**
   * 「补充要求」的生成：给一条未决的冲突（横向两条，或垂直一条记忆和它对应的指令文件），按用户的要求调用借来的会话的模型（选了融合或改写却没给稿时自动再问一次），回一份处理方案（结果的 proposal，带依据版本）
   * 或做不到（结果的 infeasible，只有一句说明）。只读：不写记忆、不入账本，模型调用不在认领里。同 suggest 回查出处。
   * bases 是涉及记忆的卡片版本（条目记忆的顺序，横向两条、垂直一条；条数对不上回 invalid-args），对不上回 stale；生成期间被改过也回 stale，这一份丢弃。
   * 垂直冲突的指令文件同 suggest，取不到或不存在回 no-baseline。
   * priorRequests：此前每一轮的要求，按先后排列；previous：上一份方案，只作参照、不是事实来源。
   * 条目不在待处理回 not-found；不是横向冲突回 invalid-args；一方已不在用回 not-found（带 memoryIds）；任一条含高危密钥回 has-secret；
   * 要求、此前的要求、上一份方案任一处含高危密钥回 secret-critical，都不发给模型。模型报错回 llm-failed（已脱敏），输出不合格式回 llm-invalid-output。
   */
  z.object({
    cmd: z.literal('draft-proposal'),
    decisionId: z.string(),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
    priorRequests: z.array(z.string()).optional(),
    previous: requestedProposalSchema.omit({ basis: true }).optional(),
    bases: z.union([z.tuple([memoryBaseSchema]), z.tuple([memoryBaseSchema, memoryBaseSchema])]),
  }),
  /**
   * 「让模型改 / 让模型合并」的生成：一条（合并时两条）记忆按建议类型的默认要求、或用户写的 request，单次调用借来的会话的模型，
   * 回一稿改后的内容（结果的 draft）。只读：不写记忆、不拍快照、不入账本、不进会话记录；「应用」由界面改发 edit-memory / merge-memories。
   * adviceType 缺省（记忆查看里的修改，不是从建议来的）时 request 必填。
   * previous：「再改改」时的上一稿，模型在它的基础上接着改；priorRequests：此前每一轮的要求，按先后排列；
   * planNote：「整理所选」单项再改改时这一项的计划；absorbs：同时并进这一项、应用后会删除的记忆（计划里 into 指向这一项的删除项），
   * 要在用、与 memories 同一作用域、不与 memories 重复，否则回 not-found / invalid-args。含密钥的记忆（含 absorbs）回 has-secret，原文不发给模型；
   * request、priorRequests、planNote、previous 任一处含高危密钥回 secret-critical，同样不发。
   * dreamDraft：改记忆梦境交给用户的一份稿（新建稿、细化稿），和 memories 必须且只能给一个，不能带 adviceType、absorbs、planNote。
   * 稿当作原记忆交给模型，回的 draft 只有采纳时会写的正文、摘要（细化稿不带摘要时摘要为空串）；「应用」由界面改发带 revised 的 review-drafts。
   * 条目读不出回 failed，稿或细化的目标不在回 not-found，稿已不能采纳回 stale，补证稿、补回稿回 invalid-args；稿含高危密钥回 has-secret。
   */
  z.object({
    cmd: z.literal('draft-edit'),
    adviceType: z.enum(MODEL_EDIT_ADVICE_TYPES).optional(),
    memories: z.union([z.tuple([draftRefSchema]), z.tuple([draftRefSchema, draftRefSchema])]).optional(),
    dreamDraft: dreamDraftRefSchema.optional(),
    request: z.string().optional(),
    priorRequests: z.array(z.string()).optional(),
    planNote: planNoteSchema.optional(),
    absorbs: z.array(draftRefSchema).max(MAX_BATCH_EDIT).optional(),
    previous: memoryDraftSchema.optional(),
  }).refine(c => (c.memories === undefined) !== (c.dreamDraft === undefined), { message: 'memories 和 dreamDraft 必须且只能给一个' })
    .refine(c => c.dreamDraft === undefined || (c.adviceType === undefined && c.absorbs === undefined && c.planNote === undefined), { message: '改梦境的稿时不带 adviceType、absorbs、planNote' })
    .refine(c => c.adviceType !== undefined || (c.request ?? '').trim() !== '', { message: '没有建议类型时要写 request', path: ['request'] }),
  /**
   * 「整理所选」的计划：选中的 2–20 条记忆（同一作用域，各带卡片版本）和用户的要求，单次调用借来的会话的模型，回一份整理计划（结果的 plan）。
   * 只读：不写记忆、不拍快照、不入账本，不过跨项目门（同 draft-edit）。目标 id 重复、不在同一作用域回 invalid-args；版本对不上回 stale；
   * 含密钥的记忆回 has-secret、要求含高危密钥回 secret-critical，都不发给模型；模型的计划漏条、多条、into / question 不合规则回 llm-invalid-output。
   */
  z.object({
    cmd: z.literal('plan-edits'),
    memories: z.array(mergeRefSchema).min(2).max(MAX_BATCH_EDIT),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
  }),
  /**
   * 「整理所选」按计划出稿：plan-edits 的选中记忆和要求，加上用户勾选的改写项（ops，1 项起，选中记忆的无重复子集），
   * 单次调用借来的会话的模型，每个改写项回一稿（结果的 drafts）。选中的全部记忆都作为上下文给模型；删除项不需要稿，不进这条命令。
   * 只读，不过跨项目门（同 plan-edits）。ops 不是子集、absorbs 不在选中里或落在 ops 上或被两项承接回 invalid-args；
   * 要求、理由、提问、回答任一处含高危密钥回 secret-critical；模型没给齐每项恰好一稿回 llm-invalid-output。其余同 plan-edits。
   */
  z.object({
    cmd: z.literal('draft-plan'),
    memories: z.array(mergeRefSchema).min(2).max(MAX_BATCH_EDIT),
    request: z.string().refine(s => s.trim() !== '', { message: '要写 request' }),
    ops: z.array(draftPlanOpSchema).min(1).max(MAX_BATCH_EDIT),
  }),
  /**
   * 「整理所选」的应用全部：ops 是对照后要写的 1–20 项（按计划顺序，改写或删除），keep 是删除依据涉及、这次不写的记忆，只核对版本。
   * 整批一份快照（pre-update），逐项写，全成后在账本里留一条已结清的 batch-edited（带逐项回执），结果的 decisionId 交给 undo 一次撤回。
   * 目标 id 重复（ops 之间、ops 与 keep 之间）、不在同一作用域、删除的 into 不指向本批的改写项或 keep 回 invalid-args；
   * 任一条不在用回 not-found；改写的目标含高危密钥、删除的目标含密钥（疑似也算）回 has-secret；版本对不上回 stale；
   * 改写项四个面含高危密钥回 secret-critical，疑似回 secret-suspected，确认后带 allowSecret 重发。以上都什么都不写。
   */
  z.object({
    cmd: z.literal('apply-edits'),
    ops: z.array(applyEditOpSchema).min(1).max(MAX_BATCH_EDIT),
    keep: z.array(mergeRefSchema).max(MAX_BATCH_EDIT).optional(),
    allowSecret: z.boolean().optional(),
    allowCrossWorkspace,
  }),
  z.object({ cmd: z.literal('dismiss-overflow'), decisionId: z.string() }),
  /**
   * 忽略一条建议整理项：记下这几条记忆的指纹，之后该项不再出现在待处理、不再扣分；建议依据的字段变了就不再算已忽略。
   * memories 是该项涉及的记忆（内容重复为一组，顺序不论；其余类型恰好一条），每条带卡片上那一份的作用域和卡片版本：
   * 只认那一份，版本对不上（卡片加载后被改过）回 stale，不在用回 not-found，都什么都不记。
   * 不改记忆，所以不过跨项目门、不受体检开关影响；同一项再忽略一次只是刷新记录。
   */
  z.object({ cmd: z.literal('ignore-advice'), type: z.enum(IGNORABLE_ADVICE_TYPES), memories: z.array(mergeRefSchema).min(1) }),
  /** 取消忽略（健康页「已忽略」里的一条，或刚忽略后的撤销）：本来就没忽略也算成功。 */
  z.object({ cmd: z.literal('unignore-advice'), type: z.enum(IGNORABLE_ADVICE_TYPES), memoryIds: z.array(z.string()).min(1) }),
  /**
   * 读不出的文件「暂不处理」：记下这个文件和卡上的报错原文，报错不变就不再出卡；这个范围仍算没读全，文件里的记忆仍不带入对话。
   * layer 是卡所在的作用域，error 是卡上的报错原文（这张卡没有内容版本，报错原文就是它的版本）：文件此刻不是这个作用域里读不出的
   * 回 not-found，报错原文和此刻的不同回 stale，都什么都不记。没有撤销。不改记忆，不受体检开关影响。
   */
  z.object({ cmd: z.literal('hold-unreadable'), layer: scopeSchema, filePath: z.string(), error: z.string() }),
  /**
   * 密钥卡「这是误报」：记下这条记忆此刻正文、名称、摘要、标签的指纹（服务端按当前内容算），四处不变就不再按密钥提醒、不再判红线。
   * 遮盖和拦截不变：带入对话、检索、模型输出照旧隐藏这一段，卡上照旧不能就地改。layer 是卡所在的作用域，base 是卡的版本：
   * 这个作用域里没有在用的这条回 not-found，版本对不上回 stale，都什么都不记。没有撤销。不改记忆，不受体检开关影响。
   */
  z.object({ cmd: z.literal('misreport-secret'), memoryId: z.string(), layer: scopeSchema, base: memoryBaseSchema }),
  /**
   * 体检，目标三选一：不带参数 = 全部（逐个查每个项目，再单独查一遍全局）；workspacePath = 这个项目（读全局加本项目、
   * 只写本项目的缓存）；layer = 全局（只查全局、只写全局的缓存）。两者不能同时给。体检完给覆盖到的每个范围写完成记录（发起方界面手动）。
   * isFullRecheck：全部重查，之前查过、没变的也重新交给模型（见 tools/scan.ts ScanInput.isFullRecheck）；缺省为普通体检。
   */
  z.object({ cmd: z.literal('scan'), workspacePath: z.string().optional(), layer: z.object({ kind: z.literal('global') }).optional(), isFullRecheck: z.boolean().optional() })
    .refine(c => c.workspacePath === undefined || c.layer === undefined, { message: 'workspacePath 与 layer 只能给一个' }),
  /**
   * 改一个范围的自动体检频率：具体值（manual 或 1–90 天）写进自动体检设置表，和「全部」的值相同也写（算单独设置）；
   * follow 删掉这个范围的设置、改回跟随「全部」（「全部」没有可跟随的，不收 follow）。项目路径要是绝对路径。不受体检开关影响。
   */
  z.object({
    cmd: z.literal('set-auto-checkup'),
    scope: scopeOrAllSchema,
    frequency: z.union([autoCheckupFrequencySchema, z.literal(AUTO_CHECKUP_FOLLOW)]),
  }).refine(c => c.scope.kind !== 'all' || c.frequency !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 列出宿主里能选的模型（按提供方分组，带推理强度），给选择器用。只读，不受体检开关影响。 */
  z.object({ cmd: z.literal('list-models') }),
  /**
   * 改一个选择键的模型：selection 写进共享的选择表，null 删掉它、改回跟随。只存不校验：选的模型在不在，每次开跑前现查。
   * 不受体检开关影响。
   */
  z.object({ cmd: z.literal('set-model-selection'), key: z.enum(MODEL_SELECTION_KEYS), selection: modelSelectionSchema.nullable() }),
  /**
   * 整理一次一个范围的主题索引：借来的会话的模型给出归主题、改名、合并、调顺序、改说明这些操作，逐个核对后落盘；不动记忆本身。
   * 和体检共用范围认领（正在体检或整理时回 busy）；不受体检开关影响。做成的操作记在账本的一条记录上，结果的 decisionId 交给 undo 整批撤销。
   */
  z.object({ cmd: z.literal('organize-index'), scope: scopeSchema }),
  /**
   * 立即运行一次记忆梦境（不看间隔、变化、空闲和这个范围的开关）。不带 force 时先查这个范围有没有会话在跑（活动表读不全按有），
   * 有就不运行、回 dreams.kind = sessions-running；带 force 时照跑，只对运行开始之后新开始的会话让路。范围正在体检、整理或做梦回 busy，
   * 体检在配置文件里关着回 governance-disabled。有批次条目时 decisionId 是它。项目路径要是绝对路径。
   */
  z.object({ cmd: z.literal('run-dreams'), scope: scopeSchema, force: z.literal(true).optional() }),
  /**
   * 还原记忆梦境的一串运行（chain 是串的 id，同运行报告的 chain），之后各串一并还原。option 缺省是默认选项：梦境自动动过的记忆回到运行前，
   * 梦境新建的移进最近删除，之后新存的不动；full 是完整还原：这个项目整个回到运行前（只在项目范围有，全局范围回 invalid-args）。
   * preview 为真时只算确认框的条数，什么都不写：按 option 算一种，缺省给 dreamsRestore（默认选项的），full 给 dreamsRestoreFull（完整还原的条数要逐条比历史版本，选中时才单独算）。这一串此刻不能还原回 stale；
   * 范围正在体检、整理、做梦，有没做完的运行、回执等着补记、有做到一半的还原时回 busy；范围读不全回 failed（先修好读不出的文件）。项目路径要是绝对路径。
   * note 是确认框里用户写的「这次整理哪里不满意」（选填，最多 DREAMS_RESTORE_NOTE_MAX 字，去掉首尾空白后为空算没写）：存成这个范围下一次运行的注意事项，
   * 原文记在所选那一串上，运行记录里显示；预览不看它。
   */
  z.object({
    cmd: z.literal('restore-dreams-run'), scope: scopeSchema, chain: z.string(), preview: z.literal(true).optional(), option: z.literal('full').optional(),
    note: z.string().optional(),
  }).refine(c => [...(c.note ?? '').trim()].length <= DREAMS_RESTORE_NOTE_MAX, { message: `note 超过 ${DREAMS_RESTORE_NOTE_MAX} 个字符` }),
  /** 处理做到一半的还原：continue 按还原记录接着做，rollback 回到还原前。没有做到一半的还原回 stale，范围正忙回 busy。 */
  z.object({ cmd: z.literal('resume-dreams-restore'), scope: scopeSchema, choice: z.enum(['continue', 'rollback']) }),
  /**
   * 撤回这个范围上一次做完的还原：只把还原清单里的记忆放回还原前，还原之后新存、新改的清单外记忆不动；各串回到没还原过的样子。
   * preview 为真时只算确认框的条数（dreamsRestoreUndo），什么都不写。没有能撤回的还原（没还原过、还原前包过了保留期、还原之后梦境开始过新的一串）回 stale；
   * 范围正忙回 busy；范围读不全回 failed。不受运行前快照开关影响。
   * restoredAt 是确认框看到的那次还原完成的时刻（报告里 restoreUndos 的 restoredAt）：认领之后和还原记录对不上（期间另一个标签页又还原了一次）回 stale；
   * 「继续撤回」入口手里没有这个值，不带。
   */
  z.object({ cmd: z.literal('undo-dreams-restore'), scope: scopeSchema, preview: z.literal(true).optional(), restoredAt: z.number().optional() }),
  /** 改一个范围的记忆梦境开关：true / false 是单独设置，follow 改回跟随「全部」（「全部」不收 follow）。不受体检开关影响。 */
  z.object({ cmd: z.literal('set-dreams'), scope: scopeOrAllSchema, enabled: z.union([z.boolean(), z.literal(AUTO_CHECKUP_FOLLOW)]) })
    .refine(c => c.scope.kind !== 'all' || c.enabled !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 改回看补记开关：只收项目和「全部」（全局没有会话），取值同 set-dreams。补记只在这个范围的梦境也开着时生效。 */
  z.object({ cmd: z.literal('set-session-review'), scope: scopeOrAllSchema, enabled: z.union([z.boolean(), z.literal(AUTO_CHECKUP_FOLLOW)]) })
    .refine(c => c.scope.kind !== 'global', { message: '全局没有会话，没有回看补记' })
    .refine(c => c.scope.kind !== 'all' || c.enabled !== AUTO_CHECKUP_FOLLOW, { message: '「全部」没有可跟随的范围' }),
  /** 本项目可回看的会话清单（勾选「不回看」用），结果在 reviewSessions。只读，不受体检开关影响，子 agent 会话也能读。 */
  z.object({ cmd: z.literal('list-review-sessions'), scope: scopeSchema })
    .refine(c => c.scope.kind === 'workspace', { message: '只有项目有会话清单' }),
  /**
   * 标上或取消「不回看」：逐个处理，结果在 noReview（changed 改成了、failed 没改成）；一个都没改成回 failed。
   * 标上之后这个会话已收进本机的对话记录随之清掉。
   */
  z.object({ cmd: z.literal('mark-no-review'), sessionIds: z.array(z.string().min(1)).min(1).max(500), isMarked: z.boolean() }),
  /**
   * 采纳或忽略记忆梦境交给用户的稿：按顺序逐份处理，可以跨批次，前面的不因后面的失败回滚；结果在 reviewDrafts，一份一项。
   * source 是稿的来源：review 回看补记的稿（缺省同，itemId 是报告里的条目 id），drill 下钻推断的补充（itemId 是稿的 id）。
   * revised：用户对照过的改后稿（draft-edit 改稿后「应用」），只在采纳时收。新建稿按它写正文、摘要（不带摘要用稿的）；
   * 细化稿按它写正文，稿带摘要时连摘要，不带时不写摘要。补证稿、补回稿带它这一份回 failed、什么都不写。
   */
  z.object({
    cmd: z.literal('review-drafts'),
    action: z.enum(['adopt', 'dismiss']),
    items: z.array(dreamDraftRefSchema.extend({
      revised: revisedDraftSchema.optional(),
    })).min(1).max(MAX_REVIEW_DRAFTS),
  }).refine(c => c.action === 'adopt' || c.items.every(i => i.revised === undefined), { message: '只有采纳时能带 revised' }),
  /** 记忆梦境的运行报告（一个范围或「全部」），结果在 dreamsReport。只读、打开时现取，同 topic-groups。 */
  z.object({ cmd: z.literal('dreams-report'), scope: scopeOrAllSchema }),
  z.object({ cmd: z.literal('refresh-views') }),
  /**
   * 记忆详情：按精确作用域读这一条（在用、被取代、最近删除里的都行），连同历史版本和一层链接。只读：不进写入段、不写视图，
   * 不受体检开关影响，子 agent 会话也能读。这一条不在回 not-found。
   */
  z.object({ cmd: z.literal('memory-detail'), memoryId: z.string(), layer: scopeSchema }),
  /** 读这条记忆的一版历史（含并进来的版本），结果在 version。只读，同 memory-detail；这一条不在回 not-found，版本标识不合写法回 invalid-args。 */
  z.object({ cmd: z.literal('read-version'), memoryId: z.string(), layer: scopeSchema, versionId: z.string() }),
  /** 删掉对话记录库（过往对话的本地副本）。原话功能还开着的话，下次用到时从会话日志重建。 */
  z.object({ cmd: z.literal('delete-dialogue-records') }),
  /** 读对话记录库的状态（设置页打开时、删库之后各现取一次），结果在 dialogueRecords。只读，不建库；库读不出回 failed。 */
  z.object({ cmd: z.literal('dialogue-records-state') }),
  /**
   * 设置页「测试连接」：用一句固定的测试文本向这个地址和模型请求一次嵌入，结果在 semanticTest。不建向量库，不发记忆和原话。
   * 地址和已保存的不同（已保存的不为空）时不带已存的 key：key 只发给存它时的那个地址。
   */
  // apiKey：设置页框里还没保存的 key，只经插件自己的通道发（见客户端网关），不写盘、不回传
  z.object({
    cmd: z.literal('semantic-test'), baseUrl: z.string(), model: z.string(), apiKey: z.string().min(1).optional(),
    /** 框里显示的向量维度，空着不传。 */
    dimensions: z.number().int().positive().optional(),
  }),
  /** 设置页「检测本机 Ollama」：向 127.0.0.1:11434 要一次已装模型的列表，结果在 ollama。只在用户点的时候发。 */
  z.object({ cmd: z.literal('semantic-ollama') }),
  /** 设置页的语义检索状态和开启前的规模估算，结果在 semanticState。开关关着时不建向量库、不发请求；开着时清掉后台的重试间隔和停止状态。 */
  z.object({
    cmd: z.literal('semantic-state'),
    /** 确认框估算按草稿里的收录范围。读取日常进度时省略，沿用已保存的设置。 */
    estimateDialogue: z.boolean().optional(),
  }),
  /**
   * 设置页查检索输出上限实际生效成多少，结果在 searchOutput。和检索开头做同一件事：配置的上限超过宿主裁剪阈值允许的量时，
   * 当场把借来的会话所用的宿主阈值调高（只改宿主内存里的值，不写盘）。
   */
  z.object({ cmd: z.literal('search-output-state') }),
  /**
   * 设置页改名或删除自建类型时处理已有记忆（全库：全局和所有项目，等同 allowCrossWorkspace）。retype 把这一类的记忆
   * （在用的和最近删除里的）改成 to，不刷新更新、确认时间；forget 把在用的这一类移到最近删除，含密钥的不动、计数返回。
   * 重复执行只处理还是 from 的记忆。from 不限格式：配置文件里手写的类型名也要能迁走。
   */
  z.object({ cmd: z.literal('migrate-type'), from: z.string().min(1), action: z.enum(['retype', 'forget']), to: typeNameSchema.optional() })
    .refine(c => (c.action === 'retype') === (c.to !== undefined), { message: 'retype 要带 to，forget 不带' }),
  /**
   * 一个作用域的主题分组（记忆查看「按主题」）：打开时现取，结果在 topics。只读：不进写入段、不写视图，不受体检开关影响，子 agent 会话也能读。
   */
  z.object({ cmd: z.literal('topic-groups'), layer: scopeSchema }),
  /** 一个主题里成员之间的链接（主题内的关系图），topic 是主题页的文件名，结果在 topicGraph。只读，同 topic-groups；没有这个主题回 not-found，索引读不出回 failed。 */
  z.object({ cmd: z.literal('topic-graph'), layer: scopeSchema, topic: z.string() }),
  /** 一个作用域的时间线（记忆查看「时间线」，实验），结果在 timeline。只读，同 topic-groups；主题索引读不出时结果是 unreadable。 */
  z.object({ cmd: z.literal('timeline'), layer: scopeSchema }),
  /**
   * 取一条转成任务的命令的结果（见 pending）：jobId 按不透明字符串查表。已落定回 `{ ok: true, cmd: 'await-job', result: <原命令的结果> }`，
   * 有效期内重复取得到同一份；没落定时最多等一会儿，到时回 pending（同一个 jobId）；查不到回 job-gone。
   * 自己不转任务、不进业务门禁、不重写视图。
   */
  z.object({ cmd: z.literal('await-job'), jobId: z.string() }),
])
export type MemoryCommand = z.infer<typeof memoryCommandSchema>

/** 带 allowCrossWorkspace 字段的命令。 */
export type CrossWorkspaceCommand = Extract<MemoryCommand, { cmd: CrossWorkspaceCmd }>
type CrossWorkspaceCmd = MemoryCommand extends infer C ? C extends { cmd: infer K } ? 'allowCrossWorkspace' extends keyof C ? K : never : never : never

/**
 * 可带跨项目确认的命令：服务端回 cross-workspace（什么都没动）时，界面确认后带 allowCrossWorkspace 重发。
 * 从命令 schema 推出：schema 里有 allowCrossWorkspace 字段的就是。
 */
export const CROSS_WORKSPACE_COMMANDS: ReadonlySet<CrossWorkspaceCmd> = new Set(
  memoryCommandSchema.options.flatMap(o => 'allowCrossWorkspace' in o.shape ? [o.shape.cmd.value as CrossWorkspaceCmd] : []),
)

/**
 * 条目还开着才能做的命令，not-found 算别处已处理：处理待决项的，not-found 只可能是条目已出了待决；按记忆 id 提升为全局的，
 * 只可能是那条记忆已不在那个项目里（别处已提升或删掉）；按记忆 id 留在本项目的，是那条已不是候选（别处已处理）；
 * 移到项目的同理，是那条已不在全局；忽略建议的，只可能是涉及的记忆已在别处删掉；「给出建议」、按要求生成的，是条目已出了待决或一方已在别处删掉；
 * 搁置读不出的文件的，是那个文件已修好或已不在；确认密钥误报的，是那条记忆已在别处删掉。
 * undo 的 not-found 还可能是快照过期，不在其中。
 */
export const OPEN_ITEM_COMMANDS: ReadonlySet<MemoryCommand['cmd']> = new Set([
  'resolve', 'apply-proposal', 'promote', 'keep-local', 'dismiss-overflow', 'promote-memory', 'keep-local-memory', 'move-memory', 'ignore-advice', 'suggest',
  'draft-proposal', 'hold-unreadable', 'misreport-secret',
] as const)

/** 命令 → 整行文本（客户端发给 `remote.commands.execute`）。 */
export function encodeMemoryCommand(command: MemoryCommand): string {
  const { cmd, ...rest } = command
  return `/${MEMORY_COMMAND_NAME} ${cmd}${Object.keys(rest).length > 0 ? ` ${JSON.stringify(rest)}` : ''}`
}

/** 命令名之后的原文（宿主 rawInput，含分隔空白）→ 命令；不合法时 detail 说明原因。 */
/** 读不出时也回开头的命令名（原样，未校验），调用方据此决定失败后的收尾。 */
export function parseMemoryCommand(rawInput: string): { ok: true; command: MemoryCommand } | { ok: false; cmd: string; detail: string } {
  const text = rawInput.trim()
  const space = text.search(/\s/)
  const cmd = space === -1 ? text : text.slice(0, space)
  const argText = space === -1 ? '' : text.slice(space).trim()
  let args: object = {}
  if (argText !== '') {
    let value: unknown
    try {
      value = JSON.parse(argText)
    } catch {
      return { ok: false, cmd, detail: `参数不是合法 JSON：${argText}` }
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return { ok: false, cmd, detail: '参数必须是 JSON 对象' }
    args = value
  }
  const parsed = memoryCommandSchema.safeParse({ ...args, cmd })
  if (!parsed.success) return { ok: false, cmd, detail: parsed.error.issues.map(i => `${i.path.join('.') || 'cmd'}: ${i.message}`).join('; ') }
  return { ok: true, command: parsed.data }
}

/** 命令错误码。 */
export const GUI_ERROR_CODES = [
  'invalid-args',       // 参数不符合 memoryCommandSchema
  'not-found',          // 条目或记忆不存在（可能已处理）
  'cross-workspace',    // 涉及其他项目且未带 allowCrossWorkspace，什么都没动
  'llm-unavailable',    // 体检、让模型改、「给出建议」、按要求生成拿不到模型
  'selection-unreadable', // 体检：设置里存的模型选择读不出，这次不调模型（同自动体检失败原因的 code）。什么都没动
  'llm-failed',         // 让模型改、按要求生成：模型报错，detail 带原话（已脱敏）
  'llm-invalid-output', // 让模型改、按要求生成：模型的输出不合要求的格式；整理计划：漏条、多条、承接或提问不合规则
  'subagent-readonly',  // 借的会话是子 agent，不可写
  'governance-disabled', // 体检已关闭：裁决、撤销、提升、移到项目、留在本项目、体检、忽略超限不可用
  'no-baseline',        // 「给出建议」、按要求生成垂直冲突：这条记忆对应的指令文件取不到或不存在。什么都没动
  'has-secret',         // forget 的目标含密钥（任一级），只能彻底删除：什么都没动，界面确认后改发 hard-delete；
                        // 直接改、直接合并、整理所选的应用的目标含密钥（界面上是遮盖后的正文）：什么都没动；让模型改、整理计划、「给出建议」、按要求生成的目标含密钥：不发给模型
  'not-editable',       // prepare-rule-edit：指令文件里那一句此刻不能改，或改后的一句不合格（原因见 notEditable）。什么都没动
  'lock-unavailable',   // apply-rule-edit、撤销改那一句：跨进程写锁此刻不可用，不改指令文件。什么都没动
  'write-failed',       // apply-rule-edit、撤销改那一句：替换那一行没写成（原因见 writeFailure），文件保持原样
  'stale',              // 直接改、直接合并、整理计划与应用：记忆在卡片加载后被改过；采纳建议：建议已换了一份，或两条在建议生成后被改过；按要求生成与应用：两条在卡片加载后或方案生成后被改过；任一类撤销（含等同撤销的恢复）：目标之后又被改过或已不在原处。什么都没动（合并撤销中途被第三方改过的停在第三方的版本）
  'secret-critical',    // 直接改、直接合并、整理所选的应用、按要求应用的新内容含高危密钥：什么都没动；让模型改、整理计划、按要求生成的要求、此前的要求、计划、上一稿或上一份方案含高危密钥：不发给模型
  'secret-suspected',   // 直接改、直接合并、整理所选的应用、按要求应用的新内容含疑似密钥：什么都没动，用户确认后带 allowSecret 重发
  'claimed',            // 待决项正被另一次操作（别的标签页、宿主进程或体检）认领：什么都没动
  'busy',               // 体检：范围正在体检（别的体检认领着、没过期；「全部」有一个范围认领不到也算），或体检中途认领被别的进程接手。
                        // 没认领到时什么都没动；中途被接手的这次不再提交。和待决项的 claimed 是两回事。
                        // 撤销整理索引、记忆梦境的批次：那个范围正在整理、体检或做梦，或这批的索引操作还没记完账，什么都没动
  'target-taken',       // 移到项目：目标项目已有同 id 的记忆；撤销移到项目、提升为全局：全局已有同 id 的记忆（含最近删除）。什么都没动
  'ledger-incomplete',  // raise-conflict：待处理记录（账本）没读全，不建卡。什么都没动
  'ledger-ambiguous',   // raise-conflict：这一对以前有几次处理记录，说不准接哪一条，不建卡。什么都没动
  'failed',             // 真失败：执行器或读写报错，detail 带原话。撤销遇到「之后又被改过」不走这里，回 stale；最近删除的普通恢复（不等同撤销）快照后被改过仍回它
  'pending',            // 经插件自己的通道发来的命令一小段时间内没做完：还在做，结果凭 jobId 用 await-job 取。不是失败，界面不显示
  'job-gone',           // await-job：查不到这个 jobId（结果过了有效期、插件重载过、或从来没有）
  'outcome-unknown',    // 只由页面给出：连接断了，命令可能已经在服务端做完，结果取不回来，以视图为准
] as const
export type GuiErrorCode = (typeof GUI_ERROR_CODES)[number]

/** 说明界面落后于磁盘的失败码（卡片版本对不上、要动的已经不在）：什么都没动，但服务端会重写一次视图，客户端随之重读。 */
export const VIEW_BEHIND_CODES: ReadonlySet<GuiErrorCode> = new Set(['stale', 'not-found'])

/** 改指令文件里一句的两步命令。 */
export const RULE_EDIT_COMMANDS: ReadonlySet<string> = new Set(['prepare-rule-edit', 'apply-rule-edit'])

/**
 * 任何失败之后都重写视图的命令：改指令文件里一句的两步，「这两条互相矛盾」，梦境运行的还原和它的继续、回到还原前
 * （中途停下时已经写回了一部分）。
 */
const REWRITE_ON_FAILURE_COMMANDS: ReadonlySet<string> = new Set([...RULE_EDIT_COMMANDS, 'raise-conflict', 'restore-dreams-run', 'resume-dreams-restore', 'undo-dreams-restore'])

/**
 * 失败之后服务端会重写一次视图、客户端随之重读：界面落后于磁盘的失败码；改指令文件里一句的两步命令、「这两条互相矛盾」的任何失败
 * （条目可能已被别的操作结清或刚建出来，界面不能留着旧样子）；还原的两条命令的任何失败（还原的预览只读，服务端不重写，客户端多读一次）。
 */
export function isViewRewrittenAfterFailure(cmd: string, code: GuiErrorCode): boolean {
  return VIEW_BEHIND_CODES.has(code) || REWRITE_ON_FAILURE_COMMANDS.has(cmd)
}

/** 换作用域时越界去掉的关联和前提，一条记忆一项（只有 id）。 */
export const droppedLinksSchema = linkIdsSchema.extend({ id: z.string() })
export type DroppedLinksEntry = z.infer<typeof droppedLinksSchema>

/** 命令结果的形状：成功一种、失败一种；外层的完成信封、原结果各加各的检查（见下面两份）。 */
const commandResultShapes = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    cmd: z.string(),
    decisionId: z.string().optional(),
    memoryIds: z.array(z.string()).optional(),
    snapshotId: z.string().optional(),
    /**
     * apply-edits：只应用了一部分（中途失败、已写的没能全部退回）。memoryIds 只列仍是这次写下、记进账本可撤销的；
     * 回退之前已被别处接着改过的停在别处的版本，不进账本、不可撤销，列在 unrecordedIds。两者之外的都已退回或没写。
     */
    isPartial: z.literal(true).optional(),
    unrecordedIds: z.array(z.string()).optional(),
    /** edit-memory / merge-memories：保留的那条写完后的文件（改了名称时文件名跟着变）；move-memory：移过去之后的文件。 */
    filePath: z.string().optional(),
    /**
     * resolve 两边都留：条目没有指纹（升级前导入的）、也现算不出（垂直冲突取不到这条记忆对应的指令文件），结论没记下、条目已移出账本，
     * 下次体检同一对还会报，也没有可撤销的条目。
     */
    isUnrecorded: z.literal(true).optional(),
    /** resolve、apply-proposal 删一方：败方含高危密钥，已物理删除、不可恢复，条目已移出账本，没有可撤销的条目。 */
    isHardDeleted: z.literal(true).optional(),
    /** resolve 带 keep：这次保留的身份，撤销时原样带回（undo 的 keepId）。 */
    keepId: z.string().optional(),
    /** draft-edit：模型给的改后稿。 */
    draft: memoryDraftSchema.optional(),
    /** draft-proposal：模型按要求给的处理方案（带依据版本，应用时原样带回）。 */
    proposal: requestedProposalSchema.optional(),
    /** draft-proposal：模型认为照这个要求做不到，只有一句说明（已遮疑似密钥），没有方案。 */
    infeasible: z.object({ reason: z.string() }).optional(),
    /** plan-edits：模型给的整理计划。 */
    plan: editPlanSchema.optional(),
    /** draft-plan：每个改写项一稿，按命令里 ops 的顺序。 */
    drafts: z.array(z.object({ memoryId: z.string(), draft: memoryDraftSchema })).optional(),
    /** model-info、draft-edit、plan-edits、draft-plan、suggest、draft-proposal：借来的会话用的模型名；拿不到名字时缺省（suggest 没调用模型时也缺省）。 */
    model: z.string().optional(),
    /** raise-conflict：这次的结果（见 RAISE_OUTCOMES），成功时都带 decisionId。 */
    raise: z.enum(RAISE_OUTCOMES).optional(),
    /** raise-conflict 的 created：卡上的建议此刻怎样（见 RAISE_SUGGESTIONS）。 */
    suggestion: z.enum(RAISE_SUGGESTIONS).optional(),
    /** scan：体检的说明码（如 baseline-truncated）。 */
    notes: z.array(z.enum(SCAN_NOTE_CODES)).optional(),
    /**
     * scan：本次新增的待处理项条数。新增 = 体检后有、体检前没有（按待处理项的身份比较，只看本次体检覆盖的作用域），
     * 不等于「体检查出来的」：体检期间别的会话写入引出的、时间推移刚越过「很久没确认」门槛的也算。
     * 用户忽略的建议不在待处理里，不算。pending = 严重 + 需处理，advice = 建议关注。
     * pendingLevel：新增的待处理都在同一档时给出那一档（界面的链接定位到它），分在两档或没有新增时缺省。
     * 收集视图出错时缺省（体检照常完成）。
     */
    added: z.object({
      pending: z.number().int().nonnegative(), advice: z.number().int().nonnegative(),
      pendingLevel: z.enum(['must-fix', 'your-call']).optional(),
    }).optional(),
    /** scan：本次体检覆盖各作用域的健康分（与健康视图同值，有密钥的作用域为 null），按健康视图的顺序；与 added 同时缺省。 */
    scores: z.array(z.object({ layer: scopeSchema, score: z.number().nullable() })).optional(),
    /** 本次检查中由梦境负责的范围；设置读不全时覆盖写 unreadable。 */
    dreamsScopes: z.array(z.object({ scope: scopeSchema, coverage: dreamsCoverageSchema })).optional(),
    /** scan：内容检查分了批时的批数，各作用域相加。 */
    semanticBatches: z.number().int().positive().optional(),
    /** scan：宿主流 usage 块报的实际用量合计（所有批次、重试、跨项目重复检查）；宿主一次都没报时缺省，不拿估算顶替。 */
    usageTokens: z.number().int().nonnegative().optional(),
    /**
     * organize-index：这次做成了几个索引操作（applied）、落盘时对不上而跳过的（skipped）。中途停下时带 isPartial，已做成的照样可撤。
     */
    organized: z.object({ applied: z.number().int().nonnegative(), skipped: z.number().int().nonnegative() }).optional(),
    /** run-dreams：这次运行的结果，取值同手动运行的结果（另有 sessions-running：有会话在跑、没运行）。 */
    dreams: z.object({
      kind: z.enum(DREAMS_RUN_KINDS),
      runId: z.string().optional(),
      usageTokens: z.number().int().nonnegative().optional(),
      modelFallback: modelFallbackSchema.optional(),
    }).optional(),
    /** list-review-sessions：本项目可回看的会话。 */
    reviewSessions: reviewSessionsSchema.optional(),
    /** mark-no-review：改成了的、没改成的会话。 */
    noReview: z.object({ changed: z.array(z.string()), failed: z.array(z.string()) }).optional(),
    /** confirm-memories：逐条对应请求中的位置，同 id 的不同副本也各有一项。 */
    confirmMemories: z.array(z.object({
      memoryId: z.string(), outcome: z.enum(['confirmed', 'not-found', 'cross-workspace']),
    })).optional(),
    /** review-drafts：逐份的结果，顺序同命令里的 items。 */
    reviewDrafts: z.array(z.object({
      decisionId: z.string(), itemId: z.string(), outcome: z.enum(REVIEW_DRAFT_OUTCOMES), memoryId: z.string().optional(), receiptOp: z.string().optional(),
    })).optional(),
    /**
     * restore-dreams-run：这次还原（或预览）的条数，和实际写回用同一套规划。restored 回到运行前（完整还原是之后改过、回到当时样子的），
     * created 移进最近删除（梦境新建的；完整还原是之后新存的），changedAfter 其中之后又改过（只有默认选项算），skipped 不会还原
     * （已彻底删除、换了位置或已被你删除）；skippedItems 是跳过的那几条和原因（开放取值）；laterRuns 是一并还原的之后几次运行，没有时不带。
     */
    dreamsRestore: restoreCountsSchema.optional(),
    /** restore-dreams-run 带 option: full 的预览：完整还原的条数，形状同 dreamsRestore。 */
    dreamsRestoreFull: restoreCountsSchema.optional(),
    /** undo-dreams-restore：放回还原前的条数（清单里此刻还在的）和其中还原之后又改过撤回会改回的部分的（只上锁、调注入档位的不算）；historyOnly 只放回历史版本的几条，没有时不带。 */
    dreamsRestoreUndo: z.object({ restored: z.number().int().nonnegative(), changedAfter: z.number().int().nonnegative(), historyOnly: z.number().int().positive().optional() }).optional(),
    /** dreams-report：运行报告。 */
    dreamsReport: dreamsReportSchema.optional(),
    /** prepare-rule-edit：凭据 id 和确认块要显示的内容（发现路径；真实路径和它不同时另给；改前改后整行；所在小节的标题路径）。 */
    ruleEditPrepared: z.object({
      credentialId: z.string(), fileName: z.string(), discoveredPath: z.string(), realPath: z.string().optional(),
      beforeLine: z.string(), afterLine: z.string(), headings: z.array(z.string()),
    }).optional(),
    /**
     * apply-rule-edit：applied 已改、条目已结清（operationId 交给撤销）；rolled-back 没记下、已把那一句改回原样，条目仍未决；
     * written-unrecorded 文件已改但没记下，卡上撤销不了（beforeLine 是原来那一句）。source 是改法的来源。
     * undo 撤销改那一句：reverted-unrecorded 那一句已改回，但条目没能回到未决。
     */
    ruleEdit: z.discriminatedUnion('outcome', [
      z.object({ outcome: z.literal('applied'), operationId: z.string(), fileName: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('rolled-back'), fileName: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('written-unrecorded'), fileName: z.string(), beforeLine: z.string(), source: z.enum(PROPOSAL_SOURCES) }),
      z.object({ outcome: z.literal('reverted-unrecorded'), fileName: z.string() }),
    ]).optional(),
    /** undo 撤销一次整理索引：之后又被改过、没撤的操作数；全部撤掉时缺省。 */
    undoSkipped: z.number().int().positive().optional(),
    /**
     * promote、promote-memory（提升为全局）、move-memory（全局移到项目）：换了作用域之后够不着、去掉的关联和前提；
     * undo（撤销提升、撤销移到项目）：放回原作用域后仍够不着、去掉的。没去掉的时候缺省。
     */
    droppedLinks: z.array(droppedLinksSchema).optional(),
    /** memory-detail：这条记忆的详情。 */
    detail: memoryDetailSchema.optional(),
    /** read-version：读到的那一版，或读不出、没找到。 */
    version: versionReadSchema.optional(),
    /** topic-groups：这个作用域的主题分组。 */
    topics: topicGroupsSchema.optional(),
    /** topic-graph：这个主题里成员之间的链接。 */
    topicGraph: topicGraphSchema.optional(),
    /** timeline：这个作用域各主题的泳道。 */
    timeline: timelineSchema.optional(),
    /** list-models：能选的模型，按提供方分组。 */
    providers: modelChoicesSchema.optional(),
    /** dialogue-records-state：对话记录库的状态（见 DialogueStoreState）；第一次在建时带已收进来的会话数。 */
    dialogueRecords: z.union([
      z.object({ status: z.enum(['none', 'ready', 'rebuilding']) }),
      z.object({ status: z.literal('building'), sessions: z.number().int().nonnegative() }),
    ]).optional(),
    /** semantic-test：连上了交回向量维度，没连上交回原因。 */
    semanticTest: semanticTestSchema.optional(),
    /** semantic-ollama：本机 Ollama 有没有、装了哪些模型。 */
    ollama: ollamaDetectionSchema.optional(),
    /** semantic-state：语义检索的进度和规模。 */
    semanticState: semanticStateSchema.optional(),
    /** search-output-state：检索输出上限的生效情况。 */
    searchOutput: searchOutputStateSchema.optional(),
    /** migrate-type：这次改了类型或移到最近删除的条数。 */
    migrated: z.number().int().nonnegative().optional(),
    /** migrate-type forget：含密钥、没有移动的条数。 */
    skippedSecrets: z.number().int().nonnegative().optional(),
    /** info：记忆根目录、视图目录与各视图文件的绝对路径（checkups 是体检视图，session 是发命令的这个会话的视图）、视图版本。 */
    info: z.object({
      memoryRoot: z.string(),
      viewDir: z.string(),
      views: z.object({ pending: z.string(), health: z.string(), library: z.string(), deleted: z.string(), checkups: z.string().optional(), session: z.string().optional() }),
      version: z.number(),
    }).optional(),
    /** await-job：原命令的结果，原样（成功或失败都在这里，外层的 ok 只说明这次取到了）。 */
    result: z.unknown().optional(),
  }),
  z.object({
    ok: z.literal(false),
    cmd: z.string().optional(),
    code: z.enum(GUI_ERROR_CODES),
    /** cross-workspace：被拒的记录。 */
    rejected: z.array(z.object({ id: z.string(), workspacePath: z.string() })).optional(),
    /** 宿主或执行器的原话，界面原样显示。 */
    detail: z.string().optional(),
    /** stale、not-found：对不上或找不到的那几条（整理所选的三条命令、让模型改），界面据此等视图换成最新内容、移出清单。 */
    memoryIds: z.array(z.string()).optional(),
    /**
     * undo 被挡住时挡在哪条记忆、为什么（所有撤销入口都带，界面按 reason 选说法）。changed 之后又改过，expired 改前版本过了保留期，
     * kept-third-party 逐条还原到它时被别处抢先改了，deleted 这条此刻在最近删除里（恢复后才能撤），member-deleted 记忆梦境的这一组
     * 有记忆已彻底删除（整批撤销时是剩下的组都这样，一组都撤不了），premise 有在用的记忆把它现在这一版记成了依据、撤销会让那些记忆的依据对不上
     * （dependents 点名前几条、dependentCount 是总数），unreadable 有记忆文件读不出、查不全有没有这样的记忆（path 是读不出的目录或文件）。
     * op 是挡住的那条回执，按回执撤的（记忆梦境、变更集）才有：记忆梦境的界面据此说明卡在哪一项、可以先逐项撤其余的。
     */
    undoBlock: z.object({
      op: z.string().optional(),
      memoryId: z.string(),
      reason: z.enum(['changed', 'expired', 'kept-third-party', 'member-deleted', 'deleted', 'premise', 'unreadable']),
      dependents: z.array(z.object({ id: z.string(), name: z.string() })).optional(),
      dependentCount: z.number().optional(),
      path: z.string().optional(),
    }).optional(),
    /** apply-rule-edit 的 stale：凭据不存在、过期或用过（含换了执行实例），界面可以重新准备；不带时是内容、来源或依据失效。 */
    isCredentialLost: z.literal(true).optional(),
    /** not-editable：那一句不能改的原因。 */
    notEditable: z.enum(RULE_EDIT_BLOCK_REASONS).optional(),
    /** write-failed：没写成的原因。 */
    writeFailure: z.enum(RULE_EDIT_WRITE_FAILURES).optional(),
    /** scan、organize-index 的 busy：不是别处在体检或整理，而是另有原因（见 BUSY_REASONS），界面按它换说法。 */
    busyReason: z.enum(BUSY_REASONS).optional(),
    /** pending：取结果的凭据，用 await-job 取。 */
    jobId: z.string().optional(),
  }),
])

/** 任务协议自己的码：只出现在 await-job 的这一层回应里，不是哪条命令的最终结果。 */
const JOB_PROTOCOL_CODES: ReadonlySet<GuiErrorCode> = new Set(['pending', 'job-gone', 'outcome-unknown'])

/**
 * await-job 取到的原结果：原命令的成功、失败（含不带 cmd 的兜底失败）。不是又一层完成信封，也不带任务协议的码。
 * 只看这一层（原结果里的 result 字段不往下校验），嵌套多深都在第一层就拒绝。
 */
const originalResultSchema = commandResultShapes.superRefine((r, ctx) => {
  if (r.ok ? r.cmd === 'await-job' : JOB_PROTOCOL_CODES.has(r.code)) ctx.addIssue({ code: 'custom', message: '不是原命令的最终结果' })
})

export const memoryCommandResultSchema = commandResultShapes.superRefine((r, ctx) => {
  // pending 没有凭据就取不了结果；await-job 取到的必须带一份原命令的最终结果：不然按回应不合契约处理
  if (!r.ok && r.code === 'pending' && (r.jobId ?? '') === '') ctx.addIssue({ code: 'custom', path: ['jobId'], message: 'pending 要带非空 jobId' })
  if (r.ok && r.cmd === 'await-job' && !originalResultSchema.safeParse(r.result).success) {
    ctx.addIssue({ code: 'custom', path: ['result'], message: 'await-job 要带原命令的结果' })
  }
})
export type MemoryCommandResult = z.infer<typeof memoryCommandResultSchema>
