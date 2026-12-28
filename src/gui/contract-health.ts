// GUI 契约的一部分：健康视图。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { checkupCoverageSchema } from '../base/shapes.ts'
import { scopeSchema, viewGeneratedAt as generatedAt, viewVersion as version } from './contract-common.ts'
import { IGNORABLE_ADVICE_TYPES } from './contract-pending.ts'
import { checkupDutySchema, dreamsCoverageSchema } from './contract-checkup.ts'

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
