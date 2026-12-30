// GUI 契约的一部分：记忆梦境的总况、运行报告和回看补记。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { dreamsCauseSchema, dreamsSkipCountsSchema } from '../base/shapes.ts'
import { scopeSchema } from './contract-common.ts'
import { reportExcerptSchema } from './contract-pending.ts'

// —— 记忆梦境 ——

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

/** 模型回退：选的模型用不了，这次改用自动体检的模型（checkup）或宿主默认模型（default）。 */
export const modelFallbackSchema = z.object({ to: z.enum(['checkup', 'default']), reason: z.string() })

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
export const restoreCountsSchema = z.object({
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
  /** 归档和删除状态只在读报告时查询，查不到就不带。 */
  investigation: z.object({
    chainId: z.string().optional(),
    sessions: z.array(z.object({
      sessionId: z.string(), state: z.string(), reason: z.string().optional(), note: z.string().optional(),
      steps: z.number().optional(), usageTokens: z.number().optional(), at: z.number(),
      isArchived: z.boolean().optional(), isGone: z.boolean().optional(),
    })),
    fallback: z.string().optional(),
    kept: z.array(z.object({ memoryId: z.string().optional(), findingId: z.string().optional(), memoryIds: z.array(z.string()).optional(), reason: z.string() })),
    rejected: z.array(z.object({ action: z.string(), memoryId: z.string().optional(), reason: z.string() })),
  }).optional(),
  suggestions: z.array(z.object({
    kind: z.string(), memoryIds: z.array(z.string()), cause: z.string(),
    reason: z.string().optional(), missing: z.array(z.string()).optional(),
  })).optional(),
  changes: z.array(z.object({
    isImportant: z.literal(true).optional(),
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
    /** 按用户后来在别的对话里说的改了 older 这一条，newer 只是原来和它矛盾的另一条；依据节选里有那句原话。 */
    isLaterSaid: z.literal(true).optional(),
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
      isImportant: z.literal(true).optional(),
      memoryId: z.string(), kind: z.string(), opId: z.string(), excerpts: z.array(reportExcerptSchema), gap: z.string().optional(),
      receiptOp: z.string().optional(), isUndone: z.literal(true).optional(), blockReason: runBlockReasonSchema.optional(),
    })),
    /**
     * 交给用户的稿（已遮盖）：id 是采纳、不用时认它的键（上一个发布版写的稿没有，不能采纳）；state 是 open 等你定、adopted 采纳了、
     * dismissed 不用了（开放取值）；original、type 是目标这条现在的正文和类型；isAdoptable 是此刻能采纳（同服务端采纳时的判定）；
     * 采纳后 receiptOp 是能按 op 撤的回执，回执已不在时 isUndone，撤不了时带 blockReason（见 RUN_BLOCK_REASONS）。
     */
    proposals: z.array(z.object({
      isImportant: z.literal(true).optional(),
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
