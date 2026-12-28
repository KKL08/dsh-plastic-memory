// GUI 契约的一部分：体检覆盖、体检视图和语义检索状态。引用方一律从 contract.ts 引；这里和 contract.ts 一样要能在浏览器里运行，不碰 node:*。
import { z } from 'zod'
import { optionalInstant } from '../record-schema.ts'
import {
  autoCheckupFrequencySchema, checkupCauseSchema, modelUnavailableCauseSchema, checkupAddedSchema, checkupResultSchema,
  modelSelectionSchema, selectionReadSchema, semanticFailureSchema,
} from '../base/shapes.ts'
import { CHECKUP_INITIATORS, CLAIM_HOLDERS } from '../contract-codes.ts'
import { scopeSchema, viewGeneratedAt as generatedAt, viewVersion as version } from './contract-common.ts'
import { dreamsOverviewSchema, scopeDreamsSchema } from './contract-dreams.ts'

// —— 体检覆盖 ——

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

// —— 自动体检 ——

export type CheckupAdded = z.infer<typeof checkupAddedSchema>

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

// —— 语义检索 ——

/** 本机 Ollama 的默认地址：设置页「检测本机 Ollama」探它，采用建议时把它填进接口地址（服务端按回环地址补 /v1）。 */
export const OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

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
