// GUI 契约的一部分：记忆详情，含历史版本、关联和最近的处理。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import type { LinkKind } from '../record-schema.ts'
import { memoryCardSchema, scopeSchema } from './contract-common.ts'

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
 * fromHost：别的宿主写下的才有，是那个宿主的名称；它的对话在这边看不到，标题也不去取。
 */
export const versionAnchorSchema = z.object({
  at: z.number(),
  session: z.string(),
  change: z.string().optional(),
  isDreams: z.boolean(),
  fromHost: z.string().optional(),
  versionId: z.string().optional(),
})
export type VersionAnchor = z.infer<typeof versionAnchorSchema>

/** 记忆之间的三种显式链接（同 record-schema 的 LINK_KINDS）：前提、相关、取代。 */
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
