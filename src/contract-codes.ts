/**
 * 工具结果里稳定标识符的唯一权威清单（命名契约：进 wire 的标识符只在这一处定义）。
 * 文案可以改，code 不改；测试与程序化消费者按 code 分支，不按中文句子。
 */

/** memory_save 拒存原因（pipeline.ts）。 */
export type RejectCode =
  | 'unknown-type'      // 类型不在注册表
  | 'target-missing'    // update 目标不存在或已删除；已被取代（内部子码 target-superseded，原因指出取代它的那条）；或这次保存期间被别处删掉、改写（内部子码 changed-after-read，见 pipeline.ts）；或 supersedes 里的接替目标不存在（内部子码 supersede-target-missing，整条没写）
  | 'cross-workspace'   // update 指向其他 workspace 的记忆
  | 'no-workspace'      // 无工作目录的会话 create（无处归属）
  | 'global-update-unconfirmed' // 项目会话里 update 全局记忆没带或带错确认码：回引导（含这条的确认码）、不写入；内容对所有项目都成立再带码重发
  | 'schema-invalid'    // 字段校验失败
  | 'secret-critical'   // 明确厂商特征的密钥，拒存不落盘
  | 'secret-suspected'  // 疑似密钥（无厂商特征），未带 allowSecret 时拒存；用户确认后带 allowSecret: true 重发
  | 'validity-format'      // validFrom / validTo 格式不对；factTime 格式不对或日期不存在
  | 'validity-nonexistent' // validFrom / validTo 的日期或时刻不存在（2 月 30 日、25:00）
  | 'validity-past'        // validTo 不晚于当前时间，存下即过期
  | 'validity-reversed'    // validTo 不晚于 validFrom，有效期为空
  | 'edit-invalid'         // edits 用法不对：配了 create、和 content 同传、空数组、oldString 为空或与 newString 相同
  | 'edit-not-found'       // edits 某处的 oldString 在正文里找不到；原因带当前正文
  | 'edit-ambiguous'       // edits 某处的 oldString 命中多处又没带 replaceAll
  | 'change-kind-missing'  // update 改内容却没声明改动性质（change）或取值不认识：回引导（当前内容和判断问题）、不写入，每次都这样；只改关联、主题的不用声明
  | 'subagent-restricted'  // 子 agent 会话（delegationDepth ≥ 1）越过写入约束：依据、类型、替代、force、allowSecret、改写归属、新建配额，原因按条区分
  | 'link-invalid'         // related、premises 指向的记忆不存在、不在用、越过作用域（全局只能指向全局，项目只能指向本项目和全局）、指向自己，或追加后超过上限
  | 'not-user-initiated'   // 这一轮不是用户本人开的（定时任务、别的 agent，或宿主给不出发起方），sourceMode 只能填 environment-observed、agent-inferred
  | 'message-ref-invalid'      // messageRef 这条引用不能用：原话检索没开、格式不对、指向还不存在的消息、会话不在能引用的范围里、对不上对话记录库里的原话、
                               // 指向记忆工具自己或认不出来源的工具结果、那一轮没有时间记录；也包括 update 带了它却既不改内容也不是补证。改了再发或去掉它
  | 'message-ref-unavailable'  // messageRef 这次核对不了：会话信息、对话记录库或那个会话的日志这次读不全，或库还在整理那个会话。原样稍后重发

/** 本插件注册的工具名：它们的结果来自记忆本身，不算保存时的工具证据。 */
export const MEMORY_TOOL_NAMES = [
  'memory_confirm', 'memory_forget', 'memory_health', 'memory_load_tools', 'memory_promote',
  'memory_save', 'memory_scan', 'memory_search', 'memory_snapshot', 'memory_source',
] as const

/** 宿主官方会话工具包给模型的工具名（用户自己装了才有）：它们的结果是别的消息的原文或会话的目录信息。 */
export const HOST_SESSION_TOOL_NAMES = [
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
] as const

/**
 * 模型用 memory_save 改写已有记忆（rewrite）、把同作用域旧记忆标成已取代（supersede）时留的撤销记录种类：
 * 待决账本的条目种类（governance/schema.ts）与 GUI 视图（gui/contract.ts）同用。
 */
export const MODEL_CHANGE_KINDS = ['rewrite', 'supersede'] as const
export type ModelChangeKind = (typeof MODEL_CHANGE_KINDS)[number]

/** 治理工具（forget / confirm / promote / snapshot）按记录的拒绝原因（tools/workspace-gate.ts）。 */
export type GovernanceRejectCode =
  | 'cross-workspace'   // 目标不在可见集合（global + 当前 workspace），且未带 allowCrossWorkspace

/** memory_confirm 裁决待决项时什么都没动的原因（tools/confirm.ts）。 */
export type DecisionRejectCode =
  | 'claimed'           // 条目正被另一次裁决或体检认领
  | 'not-found'         // 条目不存在：已被裁决，或涉及的记忆已删除
  | 'stale'             // 落盘处理方案（只有 GUI 会带）：建议已被新的一份替换，或两条在方案生成后被改过；并成版本：两条在报出之后被改过、已不在用
  | 'invalid-args'      // 这种待决项不能用这个裁决（见 VERDICTS_BY_KIND），或并成版本没给、给错留作当前状态页的那一条；message 列出这种待决项能用的裁决。条目不动

/** memory_confirm accept-subagent 什么都没动的原因（tools/confirm.ts）。 */
export type AcceptRejectCode =
  | 'not-subagent-pending' // 目标不是在用的待确认记录：主档（主会话写的、手建的）、已接受、已删除、已取代
  | 'invalid-args'         // memoryId 和 memoryIds 同时传、memoryIds 为空、两个都没传；什么都没动

/** memory_confirm accept-subagent 带 memoryIds 成组接受时，一条没接受的原因（tools/confirm.ts）。其余几条照常接受。 */
export type GroupAcceptSkipCode =
  | 'not-subagent-pending' // 同单条：主档、已接受、已删除、已取代；写入段内按磁盘上的当前内容判
  | 'cross-workspace'      // 属于其他项目，没带 allowCrossWorkspace
  | 'not-found'            // 定位不到，且把全部记忆目录完整读了一遍也没有这个 id
  | 'unreadable'           // 定位时出错，或定位不到而记忆目录读不全：分不出有没有
  | 'missing-at-write'     // 读到了，进写入段时在原来的作用域里找不到了（被删除、挪走或读不出）
  | 'write-failed'         // 写入出错（核对之外的错误）：不确定接受上没有，可以单独重发

/** memory_save 成功但附带的警告（pipeline.ts）。 */
export type WarningCode =
  | 'facts-dropped'          // 更新后正文里消失的数字、日期、专名、路径（遮盖后列出），只提示不拦
  | 'refine-shrank'          // 声明细化却删掉了一大段原文，附改前快照
  | 'content-long'           // 正文超过 2000 字符，提示按状态或事件拆开
  | 'create-global-candidate' // 新建填 global：先存进当前项目，标记为提升候选
  | 'update-global-candidate' // update 填 global：scope 不变，标记为提升候选
  | 'update-scope-kept'       // update 填了与目标不同的 scope：保持原 scope
  | 'cross-bucket-supersede'  // supersedes 目标和本次写入的记忆不在同一作用域，跳过
  | 'auto-snapshot'           // 更新 global 记忆前已自动快照
  | 'secret-suspected'        // 疑似密钥（无厂商特征），带 allowSecret: true 放行落盘，仍建议改写
  | 'subagent-scope-local'    // 子 agent 填 global：落当前项目、不标提升候选
  | 'corroborate-fields-ignored' // 补证带了正文等内容参数：没有生效
  | 'previous-not-found'     // state-change 带的 previous 不在改前正文里（按两级遮盖密钥、并好空白后比）：照常保存，变化记录不带它
  | 'previous-ignored'       // refine、correct、replace 带了 previous：没有生效（补证、只挂关联的并进各自的忽略说明）
  | 'link-only-params-ignored' // 只挂关联、前提的 update 带了 scope、confidence、change 这类参数：没有生效
  | 'links-empty'             // 只挂关联、前提的 update 给的是空列表：没有要挂的，什么都没写
  | 'edit-rebased'            // 精确修改保存期间正文被别处改过：改在了最新正文上，附合并后的全文
  | 'topic-created'           // 给的主题还没有：新建了这个主题，附名字最相近的现有主题
  | 'topic-full'              // 主题数到上限：没有新建，这条放进「未整理」或留在原处，附最相近的现有主题
  | 'topic-invalid'           // 主题名不能用（空、太长、和「未整理」重名、带换行或顿号逗号、以 # 开头）：同上处理，附原因
  | 'topic-about-ignored'     // 给的是现有主题：topicAbout 没有生效，主题说明没改
  | 'topic-about-alone'       // 只给了 topicAbout 没给 topic：没有生效
  | 'topic-deferred-subagent' // 子 agent 带了 topic：不记，接受后再归主题
  | 'topic-pending'           // 记忆已保存，归主题这一步没做完（索引读不出或写入失败）：之后自动补做
  | 'topic-unreadable'        // 只改主题的 update：索引读不出，什么都没动
  | 'topic-not-indexed'       // 只改主题的 update：这条记忆还不在索引里，什么都没动
  | 'topic-only-params-ignored' // 只改主题的 update 带了 scope、confidence、change 这类参数：没有生效
  | 'topic-skipped'           // 只改主题的 update：索引操作没做成（目标页这时放不进这一行、一直被别处改着、或撤销用的回执记不上），什么都没动

/** memory_scan 的说明性 note（scan.ts）。 */
export const SCAN_NOTE_CODES = [
  'semantic-unavailable',    // layers=full 但拿不到 LLM，只返回规则层
  'no-layer-executed',       // layers=semantic 且拿不到 LLM，什么都没跑
  'semantic-batched',        // 记忆超出一次调用的 token 预算，语义层按相关性分批检查，没比完的相关组合下次体检接着比
  'semantic-failed',         // LLM 抛异常或两次输出无法解析，未更新语义缓存
  'model-unavailable',       // 模型用不了：宿主报未登录或缺凭据（base/shapes.ts MODEL_UNAVAILABLE_HOST_CODES），未更新语义缓存；不算失败
  'baseline-missing',        // 指令文件（AGENTS.md / CLAUDE.md）取不到，这个作用域的垂直冲突检测未执行
  'baseline-truncated',      // 指令文件超过长度上限被截断，垂直冲突只对照了其中一部分
  'cross-ws-failed',         // 跨项目重复分析失败，退用实体聚类保底
  'conflicts-settled',       // 有冲突此前裁决为两边都留、双方未改，本次不再列出
] as const
export type ScanNoteCode = (typeof SCAN_NOTE_CODES)[number]

/** 不再产生的说明码：旧版写进体检记录的，读的时候丢掉。 */
export const RETIRED_SCAN_NOTE_CODES = [
  'baseline-session-scoped', // 旧版的指令文件跟着会话取，查的不是会话所在项目时跳过垂直冲突检测
] as const

/**
 * 体检完成记录的发起方（体检记录表，storage/schema.ts）：manual = 界面手动（记忆页的 `/memory scan`），auto = 自动体检，
 * agent = agent 调 memory_scan。
 */
export const CHECKUP_INITIATORS = ['manual', 'auto', 'agent'] as const
export type CheckupInitiator = (typeof CHECKUP_INITIATORS)[number]

/**
 * 自动体检这次没做完、或模型用不了的原因（体检记录表与体检视图）：no-default-model = 宿主没有可用的默认模型选择，
 * model-error = 模型调用出错（宿主给了错误码时带上），unparseable = 模型输出两次都解析不了，error = 体检本身出错。
 */
export const CHECKUP_CAUSE_KINDS = ['no-default-model', 'model-error', 'unparseable', 'error'] as const

/**
 * 处理方案的结论（待决账本的处理建议 governance/schema.ts 与 GUI 视图 gui/contract.ts 同用，存盘、上 wire）。
 * 横向冲突：merge 融合成一条（保留方按合并规则选，另一条删除）、keep-a / keep-b 只留一条、keep-both 都保留（不算冲突）。
 * 垂直冲突（记忆和 AGENTS.md / CLAUDE.md）：rewrite 改写这条记忆、delete 以文件为准删除这条、keep-both 都保留、edit-rule 改指令文件里的那一句（记忆保留）。
 * 指令文件只在 edit-rule 时、用户在卡上确认后改那一句，其余结论都不碰它。
 */
export const PROPOSAL_ACTIONS = ['merge', 'keep-a', 'keep-b', 'keep-both', 'rewrite', 'delete', 'edit-rule'] as const
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number]
/** 横向冲突能用的结论（生成器按它解析模型输出）。 */
export const HORIZONTAL_PROPOSAL_ACTIONS = ['merge', 'keep-a', 'keep-b', 'keep-both'] as const satisfies readonly ProposalAction[]
/** 垂直冲突能用的结论（指令文件里那一句不能改时）。 */
export const VERTICAL_PROPOSAL_ACTIONS = ['rewrite', 'delete', 'keep-both'] as const satisfies readonly ProposalAction[]
/** 垂直冲突在指令文件里那一句能改时能用的结论。 */
const RULE_EDITABLE_ACTIONS = [...VERTICAL_PROPOSAL_ACTIONS, 'edit-rule'] as const satisfies readonly ProposalAction[]

/**
 * 指令文件里那一句不能改的原因（governance/rule-edit.ts 的定位和改后核对，确认命令的失败上 wire）：
 * source-unavailable 来源不在现读的清单里、发现路径和条目记下的不符、没读全或是被去重的那份；layer-incomplete 同一层有别的来源读不出；
 * file-unsupported 真实路径不是只有一个硬链接、属主是当前用户且可写的普通文件，超过上限，或不是合法 UTF-8；
 * rule-not-unique 文件里没有这条规则，或归一后相同的不止一处；structure-unsupported 不是只占一行的普通段落或列表项，或落在认不准结构的位置；
 * text-unsupported 这一行的文字不能原样交给模型；line-changed 这一行和生成建议时的整行或所在小节不一致；replacement-invalid 改后的一句不合格。
 */
export const RULE_EDIT_BLOCK_REASONS = [
  'source-unavailable', 'layer-incomplete', 'file-unsupported', 'rule-not-unique', 'structure-unsupported', 'text-unsupported', 'line-changed', 'replacement-invalid',
] as const
export type RuleEditBlockReason = (typeof RULE_EDIT_BLOCK_REASONS)[number]

/** 体检、整理主题回正忙时另带的原因：restore-unfinished 是这个范围有做到一半的记忆梦境还原或撤回（处理完之前不体检、不整理）。 */
export const BUSY_REASONS = ['restore-unfinished'] as const
export type BusyReason = (typeof BUSY_REASONS)[number]

/**
 * 范围认领的占用者（认领文件和体检视图）：organize = 整理主题索引，restore = 处理记忆梦境的还原（还原、继续还原、回到还原前、撤回）。
 * 体检和记忆梦境的认领不写：梦境从体检视图里的运行状态看出来，其余按体检说。
 */
export const CLAIM_HOLDERS = ['organize', 'restore'] as const
export type ClaimHolder = (typeof CLAIM_HOLDERS)[number]

/** 替换指令文件那一行没写成的原因：changed 写前重读发现文件变了，group 临时文件的组改不成原文件的，io 读写出错。都没写。 */
export const RULE_EDIT_WRITE_FAILURES = ['changed', 'group', 'io'] as const
export type RuleEditWriteFailure = (typeof RULE_EDIT_WRITE_FAILURES)[number]

/**
 * 采纳处理建议时结论对应的裁决：只留一条记现有的删一方裁决（keep-a = 留 memoryIds[0]；垂直 delete 是基线胜、记忆删除，同 keep-right），
 * 都保留记现有的都保留裁决，和用户直接点候选项是同一种记法。融合、改写不是这几种裁决之一，返回 undefined。服务端核对采纳和浏览器写结果卡同用这一份。
 */
export function verdictOfAction(action: ProposalAction): 'keep-left' | 'keep-right' | 'keep-both' | undefined {
  return action === 'keep-a' ? 'keep-left' : action === 'keep-b' || action === 'delete' ? 'keep-right' : action === 'keep-both' ? 'keep-both' : undefined
}

/**
 * 冲突类卡片（横向冲突、「重要、等你定」、垂直冲突）能交给模型的结论：横向冲突和原是冲突的「重要、等你定」是横向四种；
 * 原是漏记的变化的只有融合（两条可能是同一件事的新旧状态，保留一方、都保留不是这种发现的裁决）；垂直冲突是垂直三种，
 * 指令文件里那一句能改（isRuleEditable，按 governance/rule-edit.ts 的定位判）时多一个 edit-rule。
 * fromKind 是「重要、等你定」原来那种发现（账本 dreamsHold.fromKind），普通冲突不给；不认识的来源返回空集合。
 * 提示词、输出的结论集合、apply-proposal 的结论核对、界面的「两者融合」都按它。
 */
export function conflictModelActions(shape: 'horizontal' | 'vertical', fromKind?: string, isRuleEditable = false): readonly ProposalAction[] {
  if (shape === 'vertical') return isRuleEditable ? RULE_EDITABLE_ACTIONS : VERTICAL_PROPOSAL_ACTIONS
  if (fromKind === undefined || fromKind === 'conflict') return HORIZONTAL_PROPOSAL_ACTIONS
  return fromKind === 'missed-change' ? ['merge'] : []
}

/**
 * 冲突卡上不过模型、直接执行的裁决，按显示顺序：保留 A、保留 B、新的替换旧的（并成版本）、都保留不算冲突、记成例外。
 * 横向冲突用全部（记成例外只在一条全局、一条项目时）；「重要、等你定」的界面再和视图给的 verdicts 取交集。
 */
export const CONFLICT_DIRECT_VERDICTS = ['keep-left', 'keep-right', 'as-versions', 'not-conflict', 'exception'] as const
export type ConflictDirectVerdict = (typeof CONFLICT_DIRECT_VERDICTS)[number]

/**
 * 横向冲突卡的直接裁决集合：来源是冲突（普通冲突不给 fromKind）时是 CONFLICT_DIRECT_VERDICTS，记成例外只在 isGlobalProject 时有
 * （同一范围的两条记成例外不写例外表，和「都保留，不算冲突」效果一样）；原是漏记的变化的是新的替换旧的、都保留不算冲突。不认识的来源返回空集合。
 */
export function conflictDirectVerdicts(fromKind: string | undefined, isGlobalProject: boolean): readonly ConflictDirectVerdict[] {
  if (fromKind === undefined || fromKind === 'conflict') return CONFLICT_DIRECT_VERDICTS.filter(v => v !== 'exception' || isGlobalProject)
  return fromKind === 'missed-change' ? ['as-versions', 'not-conflict'] : []
}

/**
 * 两边恰好一边是全局（作用域标签 global）、另一边不是：记成例外只对这种组合写例外表。横向传两条记忆的作用域；
 * 垂直传记忆的作用域和这一格的归属（ruleOwner，全局记忆对项目指令文件时归那个项目，项目记忆时归记忆自己的项目）。
 */
export function isGlobalProjectPair(a: string, b: string): boolean {
  return (a === 'global') !== (b === 'global')
}

/**
 * 处理方案按什么落盘的（记在待决账本已结清条目上，存盘）：suggestion = 采纳了模型的处理建议，request = 按用户补充的要求生成的方案。
 * 用户直接点候选项处理的不记。
 */
export const PROPOSAL_SOURCES = ['suggestion', 'request'] as const
export type ProposalSource = (typeof PROPOSAL_SOURCES)[number]

/**
 * 处理建议没生成成的原因（账本与视图同用）：model-error = 模型调用出错（宿主给了错误码时带上；鉴权错误不留原话），
 * unparseable = 输出不合格式，secret-in-draft = 稿里出现高危密钥或原文没有的疑似密钥，整份丢弃，
 * undecided = 模型正常答了，但判断不了哪条对（带它说明的理由；视图里是单独的原因码，不算生成失败），
 * quota-exhausted = 自动体检这次的建议名额用完，没轮到它（没调用模型，不算尝试；视图里是单独的原因码，不算生成失败），
 * no-baseline = 垂直冲突缺基线：这条记忆对应的指令文件取不到或不存在（没调用模型，不算尝试；视图里是单独的原因码）。
 */
export const SUGGESTION_FAILURE_KINDS = ['model-error', 'unparseable', 'secret-in-draft', 'undecided', 'quota-exhausted', 'no-baseline'] as const

/**
 * 读不出（unparseable）卡在哪一步，只记枚举、不留回复原文：no-object = 回复里没有花括号；
 * syntax = 有花括号，但没有一段解析得了（回复被截断落在这里）；shape = 解析出了对象，但结论、理由不合要求，选了要带稿的结论却没给稿或稿的字段不合要求，
 * 或解析得了的对象不止一个、分不出哪个是答案。这一项之前写下的条目没有它，照常读。
 */
export const SUGGESTION_PARSE_STAGES = ['no-object', 'syntax', 'shape'] as const
export type SuggestionParseStage = (typeof SUGGESTION_PARSE_STAGES)[number]

/** memory_health 建议的分层并列结构（health.ts）：独占层单元素，行动项层多元素，无事为空数组。 */
export type HealthRecommendationKind =
  | 'secret'                  // 本层红线门：检出密钥（独占）
  | 'global-secret'           // workspace 视图下 global 层检出密钥（独占）
  | 'pending-overdue'         // 冲突挂起超期
  | 'semantic-never-scanned'  // 从未做过语义扫描
  | 'semantic-stale'          // 语义扫描过旧
  | 'freshness-stale'         // 有记忆超过衰退期未确认
  | 'score-below-threshold'   // 分数低于档位提示阈值
  | 'issues-below-threshold'  // 有问题但未达提示阈值
  | 'promote-candidates'      // 闲时事务：有全局提升候选待确认
  | 'budget-overflow'         // 本层会话带入的记忆超出上限（自动放宽进了档位 / 严格模式用到 95%），不扣分
  | 'checkup-incomplete'      // 上次体检的内容检查没覆盖全（有没查到的、范围没读全，或指令文件取不到、被截断）

/** 写入门的拒绝码（tool-defs/subagent-gate.ts）。 */
export type ToolGateCode = 'subagent-readonly' // 子 agent 会话（delegationDepth ≥ 1）不可写

/** memory_source 拒绝回查的原因（tools/source.ts）。 */
export type SourceRejectCode =
  | 'reference-not-found' // 引用对不上现有原话
  | 'invalid-args' // 下钻参数互斥或出处编号越界
  | Extract<RejectCode, 'subagent-restricted'> // 子 agent 会话只能回查出处是本会话的记录，码与写入门共用一处定义

/** memory_search 的说明性 note（search.ts）。 */
export type SearchNoteCode =
  | 'no-workspace'        // scope=workspace 但当前会话没有工作目录，或 scope=global 但当前会话不用全局记忆
  | 'or-fallback'         // 返回列表里没有同时命中全部查询 token（分词命中或字段子串命中）的记忆，排第一的部分命中记录覆盖过半（见 low-coverage），结果按相关性排序；首条缺了整组关键词时附逐词命中条数（各条对上了哪些词见逐条命中说明），不劝重搜
  | 'low-coverage'        // 同上没有全命中，且排第一的部分命中记录覆盖的查询内容不到一半（search/coverage.ts）：命中弱，建议换词再搜，附逐词命中条数
  | 'substring-fallback'  // 返回列表里没有任何 token 命中的记忆，只有旧子串匹配命中的（如 id 前缀）：命中弱，附逐词命中条数（没有可列的词时不附）；三者互斥、substring 优先；查询恰是某条记忆的 id 时三者都不出
  | 'prior-state-only'    // 返回列表里只有旧状态命中（当前内容不在三档里、变化记录里某一条「之前是什么」覆盖了全部词项）：说明命中的是旧状态，附逐词命中条数。
                          // 旧状态命中不参与上面三码的判定：列表里有当前内容命中时按它们出码，只有旧状态命中时出此码，和上面三码互斥
  | 'all-no-hit'          // match=all 且没有记忆同时含全部关键词（返回列表为空）：附逐词命中条数（按全部候选算）与改用 any 的提示。
                          // all 有结果时列表只剩全命中，上面三码不出；查询没有可打分 token 时 match 不起作用，不出此码；范围内没有任何命中时不出此码
  | 'types-no-records'    // 填了 types 且这几类在范围内一条有效记忆都没有（返回列表为空）：列缺的类型，接不限类型时范围内各类型的有效记忆条数
                          // （同 id 多副本取舍后只计一份）；这个视图也为空时直说不限类型也没有查到有效记忆。
                          // 首次搜索有候选（经类型过滤、副本取舍、状态与有效期过滤）就算类型存在，不出此码。
                          // 结果只带一个码，互斥、按此顺序取第一个成立的：no-workspace → types-no-records → all-no-hit → prior-state-only → or-fallback / low-coverage / substring-fallback；
                          // 不带码的空结果只在类型有记忆、关键词没对上时出现（all 一条都没滤掉时同样不带码）
  | 'invalid-args'        // 参数组合不合法：一个都没给（query、types、id）、互斥的两个同时给了、history 或 version 缺 id、id 没配 history 或 version、
                          // version 不合版本标识的写法。说明里写明是哪两个参数冲突或哪个参数不对；不读任何文件
  | 'memory-not-found'    // 按 id 列历史或读一版时，在范围里找不到这条记忆，或它在最近删除里（软删期间历史模式读不到）
  | 'no-history'          // 按 id 列历史：这条记忆的历史读全了，一版都没有
  | 'history-incomplete'  // 按 id 列历史：有读不出的部分（历史目录列不出、版本文件读不出或解析不了、找并进来的记忆时有记忆文件解析不了），
                          // 结果给出读到的几版，不说没有；按版本读时没找到这一版、而历史又读不全，也用这个码
  | 'version-not-found'   // 按版本读：历史读全了，没有这一版（含列出之后被疏化、撤销删掉的）
  | 'version-unreadable'  // 按版本读：这一版的文件在，但读不出或解析不了
  | 'topic-not-found'     // 给了 topic：范围内读到的主题索引里，没有主题名或曾用名对上它的主题（读不出索引的作用域不在范围里时）；附当下的主题目录（有组时）
  | 'topic-index-unreadable' // 给了 topic：读到的主题索引里没对上，而范围内有作用域的主题索引读不出：说读不到，不说没有这个主题

/** 表示命中弱的检索说明码：说明里带换词再搜的建议与逐词命中条数。 */
export const WEAK_SEARCH_NOTE_CODES = ['low-coverage', 'substring-fallback'] as const satisfies readonly SearchNoteCode[]

/** frontmatter 解析失败的原因（storage/frontmatter.ts）。 */
export type FrontmatterErrorCode =
  | 'missing-fence'     // 文件不以 --- 开头
  | 'unclosed-fence'    // 找不到闭合的 ---
  | 'yaml-parse'        // 围栏内不是合法 YAML
  | 'not-object'        // YAML 顶层不是对象
  | 'timestamp-format'  // 时间戳不是可接受的形态（日期、ISO 8601 日期时间、数字毫秒）
  | 'timestamp-parse'   // 时间戳无法解析
  | 'schema-invalid'    // 记录 schema 校验失败

/** 读取记忆目录时的目录级说明（info 级，按文件或目录列出；storage/frontmatter.ts、storage/file-table.ts、tools/scope-preread.ts）。 */
export const DIRECTORY_NOTE_CODES = [
  'reserved-keys',     // frontmatter 写了保留键（scope、workspacePath、召回统计、content），已忽略
  'marker-missing',    // workspace 目录缺 .workspace 标记（或标记为空），目录不进清单、文件不读
  'dir-unreadable',    // 目录不可读（权限等）：这次读取不完整，不当成空目录
  'dir-empty',         // workspace 目录顶层没有记忆文件（只剩归档或全空），不进体检清单
  'duplicate-id',      // 同一 id 有多个文件：读取时按取舍规则用一份，其余副本不自动删（health / scan 报出）
] as const
export type DirectoryNoteCode = (typeof DIRECTORY_NOTE_CODES)[number]

/** 带 code 的说明条目（scan notes / save warnings 共用形状）。 */
export interface CodedNote<C extends string> {
  code: C
  text: string
}

/** 配置 snapshotOverflow 的取值：带入量超过 snapshotTokenBudget 时 relax 自动放宽、strict 严格按上限。 */
export const OVERFLOW_MODES = ['relax', 'strict'] as const
export type OverflowMode = (typeof OVERFLOW_MODES)[number]

/** 档位：relax 的 tier ≥ 1，上限 × (1 + 0.25 × tier) 是放宽后的天花板；strict 只有一档（用到 95%），tier 恒为 0。
 *  快照组装算出档位、待决账本按档位记超限提醒，两边共用这个形状。 */
export type OverflowLevel = { mode: OverflowMode; tier: number }

/**
 * 用户能「忽略」的体检发现类型（GUI 建议整理里除「很久没确认」外的各类，与体检发现同名）。忽略记录存这个值，
 * 治理侧评分前据它剔除、GUI 命令按它校验；以后加类型往这里追加，旧版本读到不认识的值只是不匹配。
 */
export const IGNORABLE_ADVICE_TYPES = ['expired', 'bloat', 'redundancy', 'orphan', 'misplaced', 'unclear'] as const
export type IgnorableAdviceType = (typeof IGNORABLE_ADVICE_TYPES)[number]

/** 通用场景的 id。沿用旧模板值 custom（已在公开配置里，改名是破坏性变更），界面上叫「通用」，固定内置五类。 */
export const GENERAL_SCENE = 'custom'
/** 每个场景最多几类（含通用五类）。 */
export const SCENE_MAX_TYPES = 8
/** 通用以外最多几个场景（编码、办公也算）。 */
export const MAX_SCENES = 5
/** 通用类型确认周期的上限（天）：一年一确认已是最长的周期，再长等于不提醒。 */
export const DECAY_DAYS_MAX = 365

/** 检索来源：配置 search.source 和 memory_search 的 source 参数用同一组取值。memory 只查记忆，dialogue 只查过往对话原话，both 两者。 */
export const SEARCH_SOURCES = ['memory', 'dialogue', 'both'] as const
export type SearchSource = (typeof SEARCH_SOURCES)[number]

/** 原话段里的说话人。tool 只在原话检索包含工具结果时出现。 */
export const DIALOGUE_SPEAKERS = ['user', 'assistant', 'tool'] as const
export type DialogueSpeaker = (typeof DIALOGUE_SPEAKERS)[number]

/** 原话检索给结果附的说明（search/dialogue-format.ts 给文案）。 */
export const DIALOGUE_NOTE_CODES = [
  'dialogue-source-off',      // 设置是只查记忆，这次要了原话：照常查记忆，不读对话记录库
  'dialogue-unavailable',     // 原话这一路出了故障，这次只查了记忆
  'dialogue-timeout',         // 原话这一路没在时限内查完，这次只查了记忆
  'dialogue-index-building',  // 对话记录库还在建，结果只覆盖已建好的会话
  'dialogue-tokenizer-basic', // 分词组件缺失，原话按基础切法匹配
  'dialogue-search-limit',    // 连续检索次数已用完
] as const
export type DialogueNoteCode = (typeof DIALOGUE_NOTE_CODES)[number]

/**
 * memory_search 的 topic 传这个值（去首尾空白后）、不带 query 和 types 时列出范围内的全部主题，不列记忆；带了 query 或 types 时按没传 topic 检索。
 * 选一个符号：真实主题名几乎不会叫它，工具说明里写一次就够。它仍是合法的主题名，库里真有叫它的主题时也照样列目录（目录里看得到那个主题）。
 */
export const ALL_TOPICS = '*'
