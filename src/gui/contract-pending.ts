// GUI 契约的一部分：待处理视图。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { OVERFLOW_MODES, PROPOSAL_ACTIONS, SUGGESTION_FAILURE_KINDS } from '../contract-codes.ts'
import type { Scope } from './contract-common.ts'
import { memoryCardSchema, sameScope, scopeOfMemory, scopeSchema, viewGeneratedAt as generatedAt, viewVersion as version } from './contract-common.ts'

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
export const reportExcerptSchema = z.object({ sessionId: z.string(), seq: z.number(), speaker: z.string(), text: z.string() })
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
     * unchanged 梦境的调查看过这一对、这次没有改，原因在那次运行的报告里（见 dreamsRunId），依据没变同样不再看；
     * pending 两条同在一个梦境范围、条目记了两条的范围，梦境下一轮拿得起它。其余缺省；不认识的取值按缺省。只是说明，不影响分组、圆点和件数。
     */
    dreamsNote: z.enum(['reviewed', 'unchanged', 'pending']).optional().catch(undefined),
    /** dreamsNote 是 unchanged 时，看过这一对的那次梦境运行（运行报告的 entryId）；记录已过期清掉、或那个范围关了梦境时缺省。 */
    dreamsRunId: z.string().optional(),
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
   * 漏记的变化：两条说的是同一件事的新旧状态。current 是体检建议留作当前状态的那条（这一对里的一条），没有建议、或梦境看过这次没有改时缺省。
   * 一方定位不到时为 null。
   */
  z.object({
    kind: z.literal('missed-change'), level: levelOf('missed-change'), decisionId: z.string(), firstSeenAt: z.number(), summary: z.string(),
    left: memoryCardSchema.nullable(), right: memoryCardSchema.nullable(), current: z.string().optional(),
    /** 同横向冲突。 */
    isMemberUnlocated: z.literal(true).optional(),
    /** 同横向冲突的 reviewed、unchanged；unchanged 时不带 current。这种卡不写梦境下一轮会处理。 */
    dreamsNote: z.enum(['reviewed', 'unchanged']).optional().catch(undefined),
    /** 同横向冲突。 */
    dreamsRunId: z.string().optional(),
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
    /** 条目身份用的路径（落盘写法，见 storage/paths.ts persistedPathsOf）；和 filePath 一样时没有，旧视图也没有。 */
    persistedPath: z.string().optional(),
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
 * 待处理项的身份（判新增、「全部」里去重）：账本来的按条目 id；密钥按作用域 + 记忆 id；读不出的文件按路径的落盘写法（记忆根换了位置，已经记下的身份还对得上）；
 * 建议整理按类型 + 排序后的记忆 id；梦境稿按 dreamDraftKey（同一批次的几份稿批次 id 相同，不能只按条目 id）。服务端和客户端共用。
 */
export function pendingItemKey(item: PendingItem): string {
  switch (item.kind) {
    case 'secret': return `secret:${item.memory.scope}:${item.memory.workspacePath ?? ''}:${item.memory.id}`
    case 'unreadable-file': return `unreadable-file:${item.persistedPath ?? item.filePath}`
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

/** 工作区卡：这个工作区的文件夹以前留下了记忆，要不要换用。 */
export const projectSwitchItemSchema = z.object({
  kind: z.literal('project-switch'),
  level: z.literal('your-call'),
  workspaceId: z.string(),
  /** 工作区的标题。 */
  title: z.string(),
  /** 工作区现在用的项目，这张卡归在它的范围里。 */
  projectKey: z.string(),
  /** 现在用的项目里有几条记忆。 */
  memoryCount: z.number().int().nonnegative(),
  /** 现在用的项目还有别的工作区在用：换了之后那份不会变成没人用。 */
  isShared: z.boolean(),
  /** 以前留下的几份，最近更新过的在前。 */
  candidates: z.array(z.object({
    projectKey: z.string(),
    memoryCount: z.number().int().positive(),
    /** 最近一次更新记忆的时刻。 */
    updatedAt: z.number(),
    /** 最近更新的一两条记忆的名称，密钥已遮掉。 */
    latestNames: z.array(z.string()).min(1),
  })).min(1),
})
export type ProjectSwitchItem = z.infer<typeof projectSwitchItemSchema>

/** extraItems 里认得的卡，按 kind 分。新增种类加在这里。 */
const extraPendingItemSchema = z.discriminatedUnion('kind', [projectSwitchItemSchema])
export type ExtraPendingItem = z.infer<typeof extraPendingItemSchema>

/** 待处理视图的 extraItems 里认得的卡；认不出的（更新的版本写的）跳过，不影响其余的。 */
export function extraPendingItems(view: { extraItems?: readonly unknown[] | undefined }): ExtraPendingItem[] {
  return (view.extraItems ?? []).flatMap(item => extraPendingItemSchema.safeParse(item).data ?? [])
}

/** 待处理（全部作用域），按 PENDING_ITEM_KINDS 顺序（先按级别）、同类按 firstSeenAt 升序；建议整理按 ADVICE_TYPES、作用域（global 在前）、名称排。 */
export const pendingViewSchema = z.object({
  version,
  generatedAt,
  dot: z.enum(PENDING_DOTS),
  items: z.array(pendingItemSchema),
  /**
   * items 之外的卡，用 extraPendingItems 读。items 里多一种卡，0.2.2 的界面就读不出整份视图，新种类放这里它会忽略。
   * 没有时没有这个键；dot 不算它们。
   */
  extraItems: z.array(z.unknown()).optional(),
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
