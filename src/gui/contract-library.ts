// GUI 契约的一部分：全部记忆、主题、时间线和最近删除。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { DIRECTORY_NOTE_CODES, MODEL_CHANGE_KINDS } from '../contract-codes.ts'
import { memoryCardSchema, scopeSchema, viewGeneratedAt as generatedAt, viewVersion as version } from './contract-common.ts'
import { versionGapSchema, MEMORY_LINK_KINDS } from './contract-detail.ts'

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
