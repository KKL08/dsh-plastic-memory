/**
 * 保留期和历史保留规则（叶子模块 retention.ts）：RETENTION_MS 是缺省保留期。视图和运行报告里的 retentionMs 是配置的值：待处理视图、运行报告的 ready 分支必带；
 * 全部记忆视图、最近删除视图可缺省，没有时按 RETENTION_MS；
 * 设置页按同一套校验（resolveRetentionMs、resolveHistoryRetention、resolveDreamSessionRetention）写保留天数、历史版本清理开关的天数和说明、梦境会话留几场。
 */
export {
  DREAM_SESSION_RETENTIONS, DREAM_SESSIONS_KEPT_MAX, type DreamSessionRetention, HISTORY_RETENTION_DEFAULTS, RETENTION_MS, resolveDreamSessionRetention, resolveHistoryRetention,
  resolveRetentionMs, retentionDays,
} from '../retention.ts'

/** 存盘形状和两边共用的纯函数（叶子模块 base/shapes.ts），经这里转出给浏览器半侧。 */
export {
  OVERFLOW_STEP, relaxedTier, relaxedCap, COVERAGE_BASELINES, COVERAGE_STOPS, checkupCoverageSchema, type CheckupCoverage, isFullyCovered,
  isCoverageClear, latestCoverage, uncheckedCount, RECENT_ACTION_BLOCK_REASONS, type RecentActionBlockReason, SNAPSHOT_ORIGINS, type SnapshotOrigin,
  SCOPE_KEYS, scopeOrAllSchema, type ScopeOrAll, checkupKey, AUTO_CHECKUP_MAX_DAYS, autoCheckupFrequencySchema, type AutoCheckupFrequency,
  AUTO_CHECKUP_FOLLOW, resolveAutoCheckup, checkupCauseSchema, type CheckupCause, modelUnavailableCauseSchema, type ModelUnavailableCause,
  checkupAddedSchema, checkupResultSchema, type CheckupResult, MODEL_SELECTION_KEYS, type ModelSelectionKey, modelSelectionSchema,
  type ModelSelection, modelChoicesSchema, type ModelChoices, selectionReadSchema, type SelectionRead, dreamsCauseSchema, type DreamsCause,
  MODEL_UNAVAILABLE_HOST_CODES, isModelUnavailableCode, NETWORK_HOST_CODES, dreamsFailureClass, dreamsSkipCountsSchema, type RevisedDraft,
  parseEmbeddingUrl, isLoopbackHost, SEMANTIC_FAILURES, semanticFailureSchema, type SemanticFailure,
} from '../base/shapes.ts'

/** memory_search 的 topic 传它列出全部主题（与执行器同一个取值）：对话卡据此把这次调用写成「查看了主题目录」。 */
export { ALL_TOPICS } from '../contract-codes.ts'

/** 密钥遮盖（缺省与注入、视图同一套规则），浏览器半侧给对话卡里来自工具参数的文字用（带 severity: 'suspected'）。 */
export { maskSecrets, maskSecretSurface, type MaskOptions } from '../secrets.ts'

/** 精确修改的匹配与替换（与写入管线同一份）：对话卡按改前快照重算只传 edits 的改写改出来的样子。 */
export { applyEdits, type SaveEdit } from '../edits.ts'

/** 密钥检测（与写入管线同一套规则）：浏览器半侧发命令前预检，命令文本会进借用会话的日志，高危密钥不能先发出去。 */
export { detectSecrets } from '../secrets.ts'

export { MODEL_CHANGE_KINDS, type ModelChangeKind } from '../contract-codes.ts'

/** 场景：通用场景 id、每个场景的类型上限、通用以外的场景个数上限（设置页用）。 */
export { DECAY_DAYS_MAX, GENERAL_SCENE, MAX_SCENES, SCENE_MAX_TYPES, SEARCH_SOURCES } from '../contract-codes.ts'

/**
 * GUI 契约（命名契约：视图与命令的标识符定义在 contract*.ts 这几个文件里，都从这里转出，引用方只引这一个）。
 * 服务端 GUI 层与浏览器半侧共用，归 GUI 层：只 import zod、叶子和同层的 contract-*.ts，且必须能在浏览器里运行（不碰 node:*）。
 * 只有结构和稳定码，没有界面文案；时间一律是毫秒时间戳，「3 天前」「已过期」由客户端按当前时间算。
 * 记忆文字（名称、正文、摘要、标签）进视图前已遮盖密钥片段；文件路径保留原样，供「打开文件」。
 */

export {
  GUI_VIEW_VERSION, GUI_VIEW_DIR, GUI_VIEW_FILES, type GlobalViewName, sessionViewFile, viewVersion, viewGeneratedAt, sameScope, scopeKey,
  scopeOfMemory, scopeSchema, type Scope, ACCENTS, type Accent, MEMORY_PROMOTIONS, type MemoryPromotion, memoryCardSchema, type MemoryCard,
  mergeKeeperIndex,
} from './contract-common.ts'

export {
  PENDING_LEVELS, type PendingLevel, PENDING_ITEM_KINDS, type PendingItemKind, PENDING_LEVEL_OF_KIND, ADVICE_TYPES, type AdviceType,
  IGNORABLE_ADVICE_TYPES, type IgnorableAdviceType, MODEL_EDIT_ADVICE_TYPES, type ModelEditAdviceType, isAwaitingDecision,
  HORIZONTAL_PROPOSAL_ACTIONS, PROPOSAL_ACTIONS, VERTICAL_PROPOSAL_ACTIONS, verdictOfAction, type ProposalAction, CONFLICT_DIRECT_VERDICTS,
  conflictDirectVerdicts, conflictModelActions, isGlobalProjectPair, type ConflictDirectVerdict, proposalOpSchema, type ProposalOp,
  suggestionSchema, type Suggestion, PROPOSAL_SOURCES, type ProposalSource, BUSY_REASONS, type BusyReason, type ClaimHolder,
  proposalBasisSchema, requestedProposalSchema, type RequestedProposal, suggestionFailureCauseSchema, type SuggestionFailureCause,
  NO_SUGGESTION_CODES, type NoSuggestionCode, noSuggestionSchema, type NoSuggestion, SOURCE_CHECKS, type SourceCheck, RESOLVE_VERDICTS,
  type ResolveVerdict, dreamsProposalViewSchema, type DreamsProposalView, defaultProjectViewSchema, type DefaultProjectView,
  baselineLineSchema, type BaselineLine, BLOAT_LIMIT_CHARS, reportExcerptSchema, type ReportExcerpt, dreamDraftRefSchema,
  type DreamDraftRef, dreamDraftKey, DREAM_DRAFT_KINDS, type DreamDraftKind, pendingItemSchema, type PendingItem, pendingItemKey,
  pendingItemScopes, PENDING_SOURCES, type PendingSource, pendingItemSource, PENDING_DOTS, projectSwitchItemSchema, type ProjectSwitchItem,
  type ExtraPendingItem, extraPendingItems, pendingViewSchema, type PendingView, CONFLICT_ACTION_VERDICTS,
} from './contract-pending.ts'

export {
  GUI_PROJECTS_VIEW_FILE, projectNameSchema, type ProjectName, projectsViewSchema, type ProjectsView, withoutForkSuffix, switchTargetSchema,
  type SwitchTarget, unlinkedProjectSchema, type UnlinkedProject,
} from './contract-projects.ts'

export {
  sessionViewSchema, type SessionView, GUI_WORKSPACE_MAP_FILE, workspaceMapViewSchema, type WorkspaceMapView,
  GUI_SESSION_WORKSPACE_MAP_FILE, sessionWorkspaceMapViewSchema, type SessionWorkspaceMapView,
} from './contract-session.ts'

export { healthScopeSchema, healthViewSchema, type HealthView } from './contract-health.ts'

export {
  directoryIssueSchema, MODEL_CHANGE_STATES, type ModelChangeState, modelChangeSchema, type ModelChange, libraryViewSchema,
  type LibraryView, topicMemberSchema, type TopicMember, topicGroupSchema, type TopicGroup, topicGroupsSchema, type TopicGroups,
  topicGraphSchema, type TopicGraph, timelineSegmentSchema, type TimelineSegment, timelineLaneSchema, type TimelineLane,
  timelineTopicSchema, type TimelineTopic, timelineSchema, type Timeline, deletedItemSchema, deletedViewSchema, type DeletedView,
} from './contract-library.ts'

export {
  historyEntrySchema, type HistoryEntry, versionGapSchema, type VersionGap, versionAnchorSchema, type VersionAnchor, MEMORY_LINK_KINDS,
  LINK_NODE_STATES, type LinkNodeState, linkNodeSchema, type LinkNode, linkEdgeSchema, type LinkEdge, detailTopicSchema, type DetailTopic,
  RECENT_ACTION_KINDS, type RecentActionKind, LATER_CHANGE_BYS, recentActionSchema, type RecentAction, memoryDetailSchema,
  type MemoryDetail, versionReadSchema, type VersionDetail,
} from './contract-detail.ts'

export {
  dreamsOverviewSchema, type DreamsOverview, DREAMS_RUN_STATES, type DreamsRunState, scopeDreamsSchema, type ScopeDreams, RUN_BLOCK_REASONS,
  type RunBlockReason, dreamsRunReportSchema, type DreamsRunReport, dreamsReportSchema, type DreamsReport, reviewSessionsSchema,
  type ReviewSessions, REVIEW_DRAFT_OUTCOMES, type ReviewDraftOutcome, DREAMS_RUN_KINDS,
} from './contract-dreams.ts'

export { DREAM_SUBMIT_TOOL, type DreamSubmission, parseDreamSubmission } from '../base/dream-submission.ts'

export {
  checkupDutySchema, type CheckupDuty, isDreamsScope, dreamsCoverageSchema, type DreamsCoverage, type CheckupAdded, GUI_CHECKUP_VIEW_FILE,
  checkupViewSchema, type CheckupView, OLLAMA_BASE_URL, semanticStateSchema, type SemanticState, searchOutputStateSchema,
  semanticTestSchema, type SemanticTest, ollamaDetectionSchema, type OllamaDetection,
} from './contract-checkup.ts'

export {
  MAX_BATCH_EDIT, MAX_REVIEW_DRAFTS, memoryDraftSchema, type MemoryDraft, planNoteSchema, type PlanNote, PLAN_ACTIONS, type PlanAction,
  editPlanSchema, type EditPlan, type PlanOp, draftPlanOpSchema, type DraftPlanOp, applyEditOpSchema, type ApplyEditOp, MEMORY_COMMAND_NAME,
  MEMORY_RPC_CHANNEL, MEMORY_RPC_RUN, MEMORY_RPC_PING, MEMORY_RPC_ENVIRONMENT, hostEnvironmentSchema, type HostEnvironment, RAISE_NOTE_MAX, DREAMS_RESTORE_NOTE_MAX, RAISE_OUTCOMES, RAISE_SUGGESTIONS,
  memoryCommandSchema, type MemoryCommand, type CrossWorkspaceCommand, CROSS_WORKSPACE_COMMANDS, OPEN_ITEM_COMMANDS, encodeMemoryCommand,
  parseMemoryCommand, GUI_ERROR_CODES, type GuiErrorCode, VIEW_BEHIND_CODES, RULE_EDIT_COMMANDS, isViewRewrittenAfterFailure,
  droppedLinksSchema, type DroppedLinksEntry, memoryCommandResultSchema, type MemoryCommandResult,
} from './contract-commands.ts'
