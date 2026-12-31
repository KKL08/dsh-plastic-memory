import { z } from 'zod'
import { isLosslessJson } from './output.ts'
import type { MemoryTypeDefinition } from './types.ts'

const sourceModeSchema = z.enum(['user-explicit', 'user-behavior', 'environment-observed', 'agent-inferred', 'agent-action-confirmed'])

/**
 * 新键里开放的部分（不认识的子字段、开放取值的键）只收无损 JSON 值。YAML 写得出 .nan、.inf、循环别名，
 * 这些值进了记录，快照和写回会出错或悄悄改值，所以在读文件时就把这条送进隔离。
 */
const openValue = z.unknown().refine(isLosslessJson, '取值不是无损 JSON（如 .nan、.inf、循环别名）')

/**
 * 出处锚：这条记忆当前版本的一次依据。时间、发起方、证据类别、改动性质、写下它的一方都放在锚上，不放进 source：
 * 0.2.0 会丢掉 source 里它不认识的子字段，顶层键则原样保留。
 * 新增的嵌套对象（锚、证据类别、最近一次内容改动、前提）都保留不认识的子字段，以后的版本给它们加字段时，这一版读写不会丢。
 */
export const sourceAnchorSchema = z.object({
  sessionId: z.string(),
  eventRange: z.tuple([z.number(), z.number()]),
  /** 开放取值：以后的版本可能加新的来源方式。读取用 anchorSourceMode */
  sourceMode: z.string(),
  /** 锚起点的事件时间 */
  at: z.number(),
  /**
   * 当轮起点那条用户消息的宿主来源标记，原样记下；开放取值，宿主给不出时缺省。
   * 0.2.3 以前的宿主把委派给子 agent 的任务也标成 user：by 是 subagent 时，是不是用户本人看 evidence.user。
   */
  initiator: z.string().optional(),
  /** user：锚范围内有用户本人发起的消息；tool：有工具结果（本插件的工具、读记忆根下文件的结果不算）。缺的一项按不知道处理 */
  evidence: z.object({ user: z.boolean().optional(), tool: z.boolean().optional() }).catchall(openValue).optional(),
  /** 这个锚对应哪种改动；开放取值 */
  change: z.string().optional(),
  /** 谁写下这个锚，取值同操作日志的发起方；开放取值 */
  by: z.string().optional(),
  /** 锚的种类：缺省是写入处；quote 是模型保存时引用的过往原话所在的那一轮。开放取值，不认识的按写入处读 */
  kind: z.string().optional(),
  /** 多句依据里最后一句的时间，定位出处仍用起点。排在已知键最后：旧版本把不认识的键写在后面，两边写出的字节一致。 */
  saidAt: z.number().optional(),
  /** 写下这个锚的宿主；DeepSeek Harness 不写，缺省就是它。开放取值，读取用 anchorHostOf，不看会话 id 的写法。和 digest 同样排在已知键最后 */
  host: z.string().optional(),
  /**
   * 事件范围终点那一行原文的 SHA-256 十六进制：对文件里的原始字节算，去掉行尾那一个换行符，由调用方算好传进来。
   * 有 host 没有它，是保存时读不到对话记录：这个出处不可回查，读的一侧不看 eventRange，也不按时间去猜。
   */
  digest: z.string().optional(),
}).catchall(openValue)
export type SourceAnchor = z.infer<typeof sourceAnchorSchema>

/** 事实时间按用户说的精度存：年、年月、日期，或带时刻的 ISO 8601。 */
const FACT_TIME_RE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):?(\d{2}))?)?)?)?$/
export function isFactTime(text: string): boolean {
  const m = FACT_TIME_RE.exec(text)
  if (!m) return false
  const month = m[2] === undefined ? 1 : Number(m[2])
  if (month < 1 || month > 12) return false
  if (m[3] === undefined) return true
  const day = Number(m[3])
  const date = new Date(0)
  date.setUTCFullYear(Number(m[1]), month - 1, day)   // Date.UTC 会把 0–99 年当成 1900 年代
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return false
  // 时刻和偏移只校验范围，原文照存（精度和时区都是用户说的）
  const inRange = (part: string | undefined, max: number) => part === undefined || Number(part) <= max
  return inRange(m[4], 23) && inRange(m[5], 59) && inRange(m[6], 59) && inRange(m[7], 23) && inRange(m[8], 59)
}

/**
 * 保存工具收到的 related、premises 每一项先过这道形状校验。存储接受手建文件里写的任意字符串 id（比如 mem_manual-1），
 * 这里只拦明显不是 id 的：空串、超过长度上限、带空白或控制字符。合形状的还要查得到记忆才挂；退回说明只报第几项、不回显原值。
 */
export const MEMORY_ID_MAX_LENGTH = 128

export function isMemoryIdShaped(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MEMORY_ID_MAX_LENGTH && !/[\s\p{Cc}]/u.test(value)
}

/**
 * 新建记忆的 id：`mem_` + 随机 6 位 + 写入时刻毫秒的 36 进制（现在起到 2059 年都是 8 位），共 18 位。
 * 随机段在前，邻近时间建的记忆开头各不相同，模型抄 id 时不容易漏字。
 * id 不表达先后，要按创建先后排就看 createdAt。手建文件的派生 id 是 15 位（storage/paths.ts），长度不同，不会撞形态。
 * 新建记忆一律从这里取 id，其他前缀的 id 仍用 genId。
 */
export function newMemoryId(now: number): string {
  // 随机数是 0.5 这类值时 toString(36) 只有一两位小数，补满 6 位让长度固定
  const random = Math.random().toString(36).slice(2, 8).padEnd(6, '0')
  return `mem_${random}${now.toString(36)}`
}

/** 一组关联和前提的 id：只挂关联的回执记新加的，换作用域时记越界去掉的，界面命令结果里列去掉的。 */
export const linkIdsSchema = z.object({ related: z.array(z.string()), premises: z.array(z.string()) })
export type LinkIds = z.infer<typeof linkIdsSchema>

/** 记忆之间的三种显式链接：决定依据的前提（premises）、相关（related）、取代（supersedes）。派生库和反向查询共用这一份取值。 */
export const LINK_KINDS = ['premise', 'related', 'supersedes'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

const asOfSchema = z.object({ from: z.number().optional(), to: z.number(), by: z.literal('gui').optional() }).catchall(openValue)
/** 改写时随内容带过去的时间段。起点不明时只记上限。 */
export type ContentAsOf = z.infer<typeof asOfSchema>

export const memoryRecordSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  type: z.string(),
  scope: z.enum(['global', 'workspace']),
  workspacePath: z.string().optional(),
  tags: z.array(z.string()),
  content: z.string(),
  summary: z.string(),
  /** 缺省 = 手编/无出处（手建文件）：不带「模型推断」标注，memory_source 回「无出处」。 */
  source: z.object({
    sessionId: z.string(),
    eventRange: z.tuple([z.number(), z.number()]),
    sourceMode: sourceModeSchema,
  }).optional(),
  /** 当前版本的历次锚，新的在前；写入方封顶 8 个。读取用 anchorsOf，它会把旧版本写下的 source 补进来。 */
  sourceTrail: z.array(sourceAnchorSchema).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastConfirmedAt: z.number(),
  lastRecalledAt: z.number().nullable(),
  recallCount: z.number(),
  validFrom: z.number().optional(),
  validTo: z.number().optional(),
  status: z.enum(['active', 'superseded', 'deleted']),
  confidence: z.number().min(0).max(1),
  supersedes: z.array(z.string()).optional(),
  /** 模型自主判断"该全局"但无权直写 global：落 workspace 时打此标记，治理时作为提升候选。 */
  globalCandidate: z.boolean().optional(),
  /**
   * 子 agent 写入的委派信息（宿主填）。缺省 = 主会话或手建。顶层键：旧版插件把它当未知键原样保留，嵌进 source 会在维护回写时丢掉。
   * 创建者四个字段写入后不再改，升档只加 reviewed。
   */
  delegation: z.object({
    /** 创建这条记录的子会话；主会话改写后 source.sessionId 变成主会话，这里不变 */
    sessionId: z.string(),
    depth: z.number().int().min(1),
    parentSessionId: z.string(),
    /** 解析不到根会话时缺省，不阻塞保存 */
    rootSessionId: z.string().optional(),
    /** 谁把它升成主档；缺省 = 待确认。用户在子 agent 对话里明说、存下即生效的记 main，时刻同 createdAt */
    reviewed: z.object({ by: z.enum(['user', 'main']), at: z.number() }).optional(),
  }).optional(),
  /** 软删时刻（清扫按它计窗口）。 */
  deletedAt: z.number().optional(),
  /** 当前这个状态从什么时候起成为当前版（记录时间，只由插件写）；留档时抄进历史版本。缺省时按上一版的结束时间或 createdAt 推。 */
  stateSince: z.number().optional(),
  /** 事实时间：事情什么时候发生、这个状态从什么时候起成立，按用户说的精度存。和有效期、记录时间都分开。 */
  factTime: z.string().refine(isFactTime, '事实时间的写法不认识（接受 YYYY、YYYY-MM、YYYY-MM-DD、带时刻的 ISO 8601）').optional(),
  /** 最近一次内容改动：性质（开放取值，读取用 readChangeKind）、时间、操作 id、发起方、原因。只改元数据的操作和补证不动它。 */
  lastChange: z.object({ kind: z.string(), at: z.number(), op: z.string(), by: z.string().optional(), reason: z.string().optional(), asOf: asOfSchema.optional() }).catchall(openValue).optional(),
  /** 提交标记：最近一次写这个文件的操作 id，每次写入都更新；只用来判断中断前那次写入落盘了没有。 */
  lastWriteOp: z.string().optional(),
  /** 相关记忆的 id；写入方去重追加、限条数、按作用域校验，读取不限。 */
  related: z.array(z.string()).optional(),
  /** 决定记录依赖的前提：被依据记忆的 id 和当时的内容摘要。 */
  premises: z.array(z.object({ id: z.string(), digest: z.string() }).catchall(openValue)).optional(),
  /** 单条注入档位；开放取值，读取用 recallOverride，不认识的跟随类型。 */
  recall: openValue.optional(),
  /** 锁：缺省或 false 算没锁，其余任何取值都算锁定（以后加档位时，旧读取方按最严处理）。读取用 isLocked。 */
  locked: openValue.optional(),
  /**
   * 锁到期时刻（毫秒），已过算没锁。写坏的（不是时间）原样保留、按不过期读，不进隔离：锁只管写，不能让记忆读不到。
   */
  lockedUntil: openValue.optional(),
  /**
   * 软删时记的去向：这条并进了哪条记忆（合并、并成版本）。开放取值，读取用 mergedIntoOf，形状不对的当没有。
   * 它物理删除时，并成版本的只把它自己这一版放到去向那条名下（含密钥的不放），它的历史随它删；恢复时去掉这个字段。
   */
  mergedInto: openValue.optional(),
  /**
   * 变化记录：最近几次状态变化和替换，新的在前，条数和每段文字的上限见 change.ts。只由插件写，细化、纠错、补证不读不写。
   * at 等于那次写入的时刻；previous（之前是什么，旧正文里的一段原文）和 factTime 只有状态变化带；previous、reason 存遮盖密钥、限长之后的文字。
   */
  changeTrail: z.array(z.object({
    at: z.number(), kind: z.string(), previous: z.string().optional(), reason: z.string().optional(), factTime: z.string().optional(),
  }).catchall(openValue)).optional(),
  /** 事实时间是不是沿用下来、说的不是现在这份内容。每次改内容时重算；缺省的按 hasStaleFactTime 的旧记录规则判。 */
  isFactTimeStale: z.boolean().optional(),
  /** 用户历次裁决保留这条、在界面确认仍然有效、手改文件的时间；撤销裁决只移除对应的一次，点确认的只留最近一次（见 confirm.ts 的 refresh）。 */
  ruledAt: z.array(z.number()).optional(),
})
export type MemoryRecord = z.infer<typeof memoryRecordSchema>

/**
 * 事实时间说的是不是以前的内容：界面修改和没有内容时间的旧梦境改写都不动 factTime，之后没有重新给日期就一直算旧的（标记随写入带下去）。
 * 没有标记的旧记录，看最近一次状态变化给没给日期。
 */
export function hasStaleFactTime(record: Pick<MemoryRecord, 'lastChange' | 'isFactTimeStale' | 'changeTrail'>): boolean {
  const { lastChange, isFactTimeStale, changeTrail } = record
  const author = lastChange?.asOf ? lastChange.asOf.by : lastChange?.by
  if (author === 'gui' || author === 'dreams') return true
  if (isFactTimeStale !== undefined) return isFactTimeStale
  const state = changeTrail?.find(c => c.kind === 'state-change')
  return state !== undefined && state.factTime === undefined
}
/** 待确认 = 子 agent 写入且还没有主会话或用户升档。只看这两个字段，状态（在用、已删除、过期）由调用处按各自口径过滤。 */
export function isPendingDelegated(record: Pick<MemoryRecord, 'delegation'>): boolean {
  return record.delegation !== undefined && record.delegation.reviewed === undefined
}
/** 记录不是待确认的两种原因：子 agent 自行改写（pipeline.ts）、主会话接受（tools/confirm.ts）的拒绝原因共用。 */
export const NOT_DELEGATED_REASON = '是主会话写的或用户手建的'
export const ALREADY_REVIEWED_REASON = '已经被接受了'
export type SourceMode = NonNullable<MemoryRecord['source']>['sourceMode']

export const CONFIDENCE_BY_SOURCE = {
  'user-explicit': 0.9,
  'agent-action-confirmed': 0.9,
  'user-behavior': 0.8,
  'environment-observed': 0.8,
  'agent-inferred': 0.5,
} as const satisfies Record<SourceMode, number>

/** 五种改动性质。replace：现在的结论明确，旧内容当时成不成立说不清；旧内容留成未核实的历史版本。 */
export const CHANGE_KINDS = ['corroborate', 'refine', 'correct', 'state-change', 'replace'] as const
export type ChangeKind = (typeof CHANGE_KINDS)[number]
/** 变化记录的一条。 */
export type ChangeTrailEntry = NonNullable<MemoryRecord['changeTrail']>[number]
/** 带「之前是什么」的一条变化记录：检索按旧状态命中时依据的就是它。 */
export type PriorStateEntry = ChangeTrailEntry & { previous: string }
/** 读最近一次内容改动的性质：缺省是没改过（undefined），不认识的取值按细化处理。 */
export function readChangeKind(kind: string | undefined): ChangeKind | undefined {
  if (kind === undefined) return undefined
  return (CHANGE_KINDS as readonly string[]).includes(kind) ? kind as ChangeKind : 'refine'
}

/** 单条注入档位：类型定义的三档，再加一档不列入（unlisted）：不进注入的索引区，只能搜到。 */
export type RecallTier = MemoryTypeDefinition['recall'] | 'unlisted'
export const RECALL_TIERS = ['core', 'search', 'passive', 'unlisted'] as const satisfies readonly RecallTier[]
/** 单条设过、认得的档位；没设或不认识时返回 undefined，由调用方取类型的档位。 */
export function recallOverride(record: Pick<MemoryRecord, 'recall'>): RecallTier | undefined {
  const v = record.recall
  return typeof v === 'string' && (RECALL_TIERS as readonly string[]).includes(v) ? v as RecallTier : undefined
}
/** 一条记忆实际生效的注入档位：单条设过、认得的优先，否则跟类型。注入、记忆梦境都按它判。 */
export function effectiveRecall(record: Pick<MemoryRecord, 'recall' | 'type'>, typeRecall: (type: string) => RecallTier): RecallTier {
  return recallOverride(record) ?? typeRecall(record.type)
}

/** 锚的来源方式。以后的版本加的、这一版不认识的，按模型推断读（最弱的一档）。 */
export function anchorSourceMode(anchor: Pick<SourceAnchor, 'sourceMode'>): SourceMode {
  return Object.hasOwn(CONFIDENCE_BY_SOURCE, anchor.sourceMode) ? anchor.sourceMode as SourceMode : 'agent-inferred'
}

/** DeepSeek Harness 在锚上的宿主取值：没写 host 的锚都算它的。 */
export const DSH_HOST = 'dsh'
const HOST_NAMES = new Map([[DSH_HOST, 'DeepSeek Harness'], ['antigravity', 'Antigravity']])

/** 锚是哪个宿主写下的。 */
export function anchorHostOf(anchor: Pick<SourceAnchor, 'host'>): string {
  return anchor.host ?? DSH_HOST
}

/** 是不是 DeepSeek Harness 写下的：只有它们能拿会话 id 去查它的会话。 */
export function isDshAnchor(anchor: Pick<SourceAnchor, 'host'>): boolean {
  return anchorHostOf(anchor) === DSH_HOST
}

/** 宿主的名称；不认识的照锚上写的给，和会话 id 一样可能是手改的：给模型看的同样折成一行、尖括号换成全角，界面另遮盖密钥。 */
export function hostNameOf(host: string): string {
  return HOST_NAMES.get(host) ?? host
}

/**
 * 出处去重的键里宿主和原文摘要那两项：同一场会话同一个步骤号，可能是回退前后两句不同的话。
 * DeepSeek Harness 的锚没有摘要，这里是空的，键和没有这两项时一样。各处去重都取这一份。
 */
export function anchorHostKey(anchor: Pick<SourceAnchor, 'host' | 'digest'>): readonly string[] {
  return isDshAnchor(anchor) && anchor.digest === undefined ? [] : [anchorHostOf(anchor), anchor.digest ?? '']
}

/** 可选的时刻（毫秒）：不是有限正数、构造不出有效日期的按缺省读，不让所在的整条解析失败。 */
export const optionalInstant = z.number().positive().refine(ms => !Number.isNaN(new Date(ms).getTime())).optional().catch(undefined)

/** Date 能表示的毫秒数（ECMAScript 规定 ±8.64e15 以内）。 */
export function isDateMs(v: unknown): v is number {
  return typeof v === 'number' && Math.abs(v) <= 8.64e15
}

/** 并进另一条的去向。as：merge 是内容融进了那条，version 是它成了那条的一个历史版本（endedAt 是它作为一版的结束时刻）。 */
export interface MergedInto { id: string; scopeKey: string; as: 'merge' | 'version'; endedAt?: number }

/** 读去向：形状不对的（手改坏的、以后版本的取值）当没有。 */
export function mergedIntoOf(record: Pick<MemoryRecord, 'mergedInto'>): MergedInto | undefined {
  const v = record.mergedInto
  if (typeof v !== 'object' || v === null) return undefined
  const { id, scopeKey, as, endedAt } = v as Record<string, unknown>
  if (typeof id !== 'string' || id === '' || typeof scopeKey !== 'string' || (as !== 'merge' && as !== 'version')) return undefined
  return { id, scopeKey, as, ...(isDateMs(endedAt) ? { endedAt } : {}) }
}

/** 这条记忆现在是否锁定。 */
export function isLocked(record: Pick<MemoryRecord, 'locked' | 'lockedUntil'>, now: number): boolean {
  if (record.locked === undefined || record.locked === false) return false
  // 到期时刻缺省或写坏（不是能表示的日期）都按不过期
  return !isDateMs(record.lockedUntil) || record.lockedUntil > now
}

/**
 * 旧版本的锚：没有 change（新版本写下的锚都带 change，见 change.ts 的 stampAnchor）。包括 anchorsOf 拿 source 合成的那个
 * （at 是记录的修改时间）、更早版本写进清单时没盖 change 的、手改清单漏了 change 的。它的 at 不一定是说那句话的时间：
 * 不按时间重定位出处、不按时间核对窗口，也不当旧的一方说话的时间。出处回看（tools/source.ts）和记忆梦境都只调这一处。
 */
export function isLegacyAnchor(_anchor: Pick<SourceAnchor, 'change'>): boolean {
  return _anchor.change === undefined
}

/** 原话出处锚的 kind 取值：写进用户的记忆文件，以后的版本都要认。 */
export const QUOTE_ANCHOR_KIND = 'quote'

/** 原话出处锚：模型保存时用 messageRef 引用的过往原话所在的那一轮。出处清单封顶、回查放行、时间线取锚都只调这一处。 */
export function isQuoteAnchor(anchor: Pick<SourceAnchor, 'kind'>): boolean {
  return anchor.kind === QUOTE_ANCHOR_KIND
}

/**
 * 出处锚清单。旧版本只认 source：没有 sourceTrail 时 source 就是唯一的锚；source 和清单头一个对不上，
 * 说明旧版本之后写过，把 source 当成一个没有发起方信息的新锚补在最前（时间取 updatedAt）。
 */
export function anchorsOf(record: Pick<MemoryRecord, 'source' | 'sourceTrail' | 'updatedAt'>): readonly SourceAnchor[] {
  const trail = record.sourceTrail ?? []
  const s = record.source
  if (s === undefined) return trail
  const head = trail[0]
  const same = head !== undefined && head.sessionId === s.sessionId && anchorSourceMode(head) === s.sourceMode
    && head.eventRange[0] === s.eventRange[0] && head.eventRange[1] === s.eventRange[1]
  if (same) return trail
  return [{ sessionId: s.sessionId, eventRange: s.eventRange, sourceMode: s.sourceMode, at: record.updatedAt }, ...trail]
}
