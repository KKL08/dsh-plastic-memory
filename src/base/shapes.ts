import { z } from 'zod'
import { scopeKey, scopeSchema } from '../scope.ts'
import { CHECKUP_CAUSE_KINDS, CHECKUP_INITIATORS, OVERFLOW_MODES, RETIRED_SCAN_NOTE_CODES, SCAN_NOTE_CODES } from '../contract-codes.ts'

/**
 * 存盘形状和两边共用的纯函数。核心各层直接引这里，界面契约（gui/contract.ts）原名转出给浏览器半侧。
 * 是叶子：只 import zod 与其他叶子，且必须能在浏览器里运行（不碰 node:*）。
 */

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

// —— 体检覆盖 ——

/** 覆盖里指令文件的状态：没有指令文件、读到了、取不到、读到了但被截断。 */
export const COVERAGE_BASELINES = ['none', 'read', 'unavailable', 'truncated'] as const
/** 覆盖里这一轮停在哪：查完了、到了上限、有批失败、模型用不了、这次没轮到。 */
export const COVERAGE_STOPS = ['done', 'cap', 'batch-failed', 'model-unavailable', 'not-reached'] as const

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

// —— 撤销 ——

/**
 * 打开详情时算出的撤不了的原因：expired 改前快照已不在；changed 之后被动过（修改、合并两条、移到项目、提升这几种连关联和锁的改动也算在这里）；
 * relation-changed 之后关联或锁改过（只有按回执撤的融合、按方案改写、采纳梦境方案、整理所选）；deleted 涉及的一条此刻在最近删除里，恢复后才能撤。
 * 被当成依据、记忆目录读不出要进写锁才查得了，只在点下撤销时由 undo 的结果给出。
 */
export const RECENT_ACTION_BLOCK_REASONS = ['expired', 'changed', 'relation-changed', 'deleted'] as const
export type RecentActionBlockReason = (typeof RECENT_ACTION_BLOCK_REASONS)[number]

// —— 这次对话 ——

/**
 * 快照的来历：对话开始时首次带入 / 续上已有轮次的会话时重新带入（宿主重启后续上、插件重载）/ 成功压缩后重新带入 /
 * 对话中其他重建（配置热更新、失败的压缩）补发了新快照。其他重建文本没变（不补发）时沿用上一次的来历。
 */
export const SNAPSHOT_ORIGINS = ['start', 'resumed', 'compacted', 'refreshed'] as const
export type SnapshotOrigin = typeof SNAPSHOT_ORIGINS[number]

/** 一次冻结快照的内容：会话视图除 version、sessionId、savedIds 外的全部字段，字段先后就是会话视图文件里的先后。 */
export const frozenSnapshotSchema = z.object({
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
})
export type FrozenSnapshot = z.infer<typeof frozenSnapshotSchema>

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

// —— 记忆梦境 ——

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

/** 一次运行跳过的按（步骤，原因）计的处数：梦境记录里存的（storage/schema.ts）和运行报告给界面的是同一个形状。 */
export const dreamsSkipCountsSchema = z.array(z.object({ step: z.string(), reason: z.string(), n: z.number().int().positive() }))

// —— 改后稿 ——

/** 用户对照过的改后稿（draft-edit 改稿后「应用」）：采纳时替换稿的正文，带摘要时连摘要。 */
export const revisedDraftSchema = z.object({ content: z.string().min(1), summary: z.string().optional() })
export type RevisedDraft = z.infer<typeof revisedDraftSchema>

// —— 语义检索 ——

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

// —— 工作区对照 ——

const projectUsageSchema = z.object({ projectKey: z.string(), mainFolder: z.string() })

/** 每个工作区一条，id 是工作区 id。当前项目键和主文件夹可以变，使用记录和对话归属只追加。 */
export const workspaceBindingSchema = projectUsageSchema.extend({
  id: z.string(),
  usage: z.array(projectUsageSchema),
  sessions: z.array(z.object({ sessionId: z.string(), recordedAt: z.number() })),
  /** 没有提示时省略。已答时 projectKey 为 null 表示用户选择不接回。 */
  reconnect: z.discriminatedUnion('status', [
    z.object({ status: z.literal('pending') }),
    z.object({ status: z.literal('answered'), projectKey: z.string().nullable(), answeredAt: z.number() }),
  ]).optional(),
  updatedAt: z.number(),
})
/** 工作区对照的存盘内容，时间均为毫秒时间戳。 */
export type WorkspaceBinding = z.infer<typeof workspaceBindingSchema>
