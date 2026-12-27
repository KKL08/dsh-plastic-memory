// GUI 契约的一部分：各视图共用的片段。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { memoryRecordSchema } from '../record-schema.ts'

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

export const viewVersion = z.literal(GUI_VIEW_VERSION)

/**
 * 视图生成时刻（毫秒，写入方进程的时钟）：这次收集开始、读记忆文件之前取，四个全局视图和体检视图都带，同一次收集写出的相同。
 * 在它之前写下的记忆一定反映在视图里（对话卡按全部记忆与最近删除两份视图的这个时刻判彻底删除）。写入器替换文件前读盘上那份，
 * 盘上的更晚就不写，几个进程同开时早收集、晚写完的旧视图不盖掉新的；盘上缺它、或它晚于当前时刻（时钟往回调过）按 0 算。
 * 可缺省：升级前写的视图文件、界面测试手搭的视图没有它。
 */
export const viewGeneratedAt = z.number().optional()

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
