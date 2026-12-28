import { dirname } from 'node:path'
import type { MemoryRecord } from '../record-schema.ts'
import type { CodedNote, DirectoryNoteCode } from '../contract-codes.ts'
import { scopeOfMemory, type Scope } from '../scope.ts'
import type { VersionHistory } from './history.ts'
import type { IndexFiles } from '../topic-index.ts'
import type { IndexOp, IndexPlan, IndexSkipCode } from '../topic-ops.ts'

/** 提交之后调用方要补做的一件事：kind 之外的内容由登记这一种的处理器解释，不含字段值和正文。 */
export type OpStep = { kind: string } & Record<string, unknown>

/**
 * 提交之后补做一步的处理器。record 是这次写下的那条（彻底删除、文件已不在时没有）；中断后补做时是文件此刻的内容，
 * isIntact 说它还是不是这次操作写下的原样：之后被手改、被旧版本改过的，按它算指纹会把别人的改动当成这次写的。要能重复执行。
 */
export type OpStepHandler = (step: OpStep, ctx: { op: string; record: MemoryRecord | undefined; isIntact: boolean }) => Promise<void>

/**
 * 一次写入的操作：id 写进记忆文件当提交标记（lastWriteOp），也是操作日志那一行的键。
 * 提交之后还有账要记的写入，调用方建一个带 steps 的传给写方法，写完调 finishOp 做掉这些步骤；
 * 中途被打断，下一个拿到写锁的人按日志补做（FileTable.recoverPending）。不传时表自己建一个、写完自己结。
 * 一个操作只对应一次文件写入。
 */
export interface WriteOp {
  readonly id: string
  /** 谁发起的（前台主会话、子 agent、界面……）。 */
  readonly initiator?: string
  /** 同一批操作共用的批次 id。 */
  readonly batch?: string
  /** 提交之后要补做的事，不含字段值和正文。 */
  readonly steps: readonly OpStep[]
  /** 这次写入之后这条记忆在主题索引里归到哪：随文件表自己的索引行步骤记进操作日志，补做时按那时的索引解析。不给按缺省规则放。 */
  readonly topic?: TopicIntent
}

/**
 * 写入时对主题归属的要求（文件表的索引行步骤按它放这条记忆的行）。
 *  - choose：模型保存时给的主题。name、about 是调用方遮过密钥的原文（about 只在新建主题时用）；maxTopics 是写入那一刻的主题数上限，
 *    补做时照用它。按当下的索引解析：现有主题（名字或曾用名，keyOf 判同）就插到那一页最前；没有就新建；到上限、名字不能用就按缺省规则放。
 *  - carry：换作用域时带上原来的主题：目标作用域里有同名主题（含曾用名）就放进去，没有按缺省规则放；不新建主题。
 * 缺省规则：已经有行的留在原处、同步行里的文字；还没有行的放进「未整理」最前。
 */
export type TopicIntent =
  | { kind: 'choose'; name: string; about?: string; maxTopics: number }
  | { kind: 'carry' }

export function newWriteOp(init: { initiator?: string; batch?: string; steps?: readonly OpStep[]; topic?: TopicIntent } = {}): WriteOp {
  return {
    id: `op_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`,
    ...(init.initiator !== undefined ? { initiator: init.initiator } : {}),
    ...(init.batch !== undefined ? { batch: init.batch } : {}),
    steps: init.steps ?? [],
    ...(init.topic !== undefined ? { topic: init.topic } : {}),
  }
}

/** 纯逻辑层的日志注入口：接线层（hosts/dsh/apply.ts）传入 ctx.logger，缺省回退 console，
 *  保证测试与独立使用场景仍有输出。file-table.ts / forget.ts 复用此形状，保持三层注入风格一致。 */
export interface MemoryLogger {
  info(message: string, detail?: unknown): void
  warn(message: string, detail?: unknown): void
  error(message: string, detail?: unknown): void
}

/** 隔离条目随读取结果返回。read 表示没读到内容，decode 表示读到了但解析失败。 */
export interface QuarantineEntry { path: string; stage: 'read' | 'decode'; error: string }

/** 目录级说明（info 级）：按文件或目录带路径返回，调用方按目录归层。 */
export interface DirectoryNote extends CodedNote<DirectoryNoteCode> {
  level: 'info'
  /** 涉及的文件或目录的绝对路径。 */
  path: string
  /** reserved-keys：被忽略的键。 */
  keys?: string[]
  /** duplicate-id：读取时用的那份（path 是没用上的副本）。 */
  keptPath?: string
}

/** 读得不全的目录说明：目录读不了、项目目录缺标记，里面的记忆没读到。 */
export function isIncompleteNote(note: DirectoryNote): boolean {
  return note.code === 'dir-unreadable' || note.code === 'marker-missing'
}

/**
 * 这次读取读全了：没有解析不了的文件，没有列得出、读不到的文件（失效符号链接这类），目录读得了、标记在。
 * 要拿「没读到」当「没有」用的地方（删文件、删历史、脱敏、判不存在、自动新建）都看它，读不全就留到下一轮。
 */
export function isCompleteRead(read: Pick<ScopeReadResult, 'quarantined' | 'directoryNotes' | 'listedUnread'>): boolean {
  return read.quarantined.length === 0 && (read.listedUnread?.length ?? 0) === 0 && !read.directoryNotes.some(isIncompleteNote)
}

/** 一次读取里没读到的地方（isCompleteRead 为假的原因）：文件带所在的那一层，目录就是它自己；同一处只算一次。 */
export function unreadPlacesOf(read: Pick<ScopeReadResult, 'quarantined' | 'directoryNotes' | 'listedUnread'>): Array<Pick<UnreadPlace, 'path' | 'dir'>> {
  const files = [...read.quarantined.map(q => q.path), ...read.listedUnread ?? []]
  return [...new Map([
    ...read.directoryNotes.filter(isIncompleteNote).map(n => [n.path, n.path] as const), ...files.map(path => [path, dirname(path)] as const),
  ])].map(([path, dir]) => ({ path, dir }))
}

/** 一次按范围读取里的一条记录：带实际文件路径与所在目录，索引行与注入尾注用它，不再从 name 重算。 */
export interface LocatedRecord { record: MemoryRecord; filePath: string; dir: string }
/** 定位结果：比 LocatedRecord 多带 extras（未知 frontmatter 键，写回时保留）。 */
export interface LocatedFile extends LocatedRecord {
  extras: Record<string, unknown>
  /** 文件里的提交标记（最近一次写它的操作 id）。记录里不带它：每次写入都变，不算内容。 */
  writeOp?: string
}

/** 位置即作用域（同 readRaw）：.archive/ 里 status 仍写着 active 的按 deleted 看。 */
export function byPosition(found: LocatedFile): MemoryRecord {
  return found.record.status === 'active' && dirname(found.filePath) !== found.dir ? { ...found.record, status: 'deleted' } : found.record
}

/** 记忆之间的三种显式链接：决定依据的前提（premises）、相关（related）、取代（supersedes）。派生库和反向查询共用这一份取值。 */
export const LINK_KINDS = ['premise', 'related', 'supersedes'] as const
export type LinkKind = (typeof LINK_KINDS)[number]

/** 一条记忆指出去的一条链接；前提带当时的内容摘要。 */
export interface OutgoingLink { kind: LinkKind; targetId: string; digest?: string }

/**
 * 指向某条记忆的一条链接：谁指过来、哪一种；前提带当时的内容摘要。sourceDir 是来源所在的记忆目录（作用域目录本身，归档里的也记它）：
 * 同 id 在几个作用域各有一份时，靠它认是哪一份指过来的。反向查询的几种实现都带上；只看引用在不在的调用方可以不看它。
 * isArchived：来源在归档里（已删、被取代），不在用。只在内存里，不落盘；只看在用依赖方的调用方（撤销的前提检查）据此滤掉。
 */
export interface LinkRef { sourceId: string; kind: LinkKind; digest?: string; sourceDir?: string; isArchived?: true }

/** 一条记忆指出去的全部链接，按前提、相关、取代的顺序，各自保持文件里的先后、去重。 */
export function outgoingLinks(record: Pick<MemoryRecord, 'premises' | 'related' | 'supersedes'>): OutgoingLink[] {
  const out: OutgoingLink[] = []
  const seen = new Set<string>()
  const add = (link: OutgoingLink) => {
    const key = `${link.kind}\u0000${link.targetId}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(link)
  }
  for (const p of record.premises ?? []) add({ kind: 'premise', targetId: p.id, digest: p.digest })
  for (const id of record.related ?? []) add({ kind: 'related', targetId: id })
  for (const id of record.supersedes ?? []) add({ kind: 'supersedes', targetId: id })
  return out
}

/**
 * 反向查询的结果：查到的链接，以及查得全不全。目录读不了、文件读不出、派生库没核对过某一层时 isComplete 为假，
 * refs 只是读到的那部分：据此做「没被引用」这类判断的调用方要按被引用处理。
 */
export interface LinkQuery { refs: LinkRef[]; isComplete: boolean }

/**
 * 反向查询的结果排好序、同一来源目录里的同一来源、同一种、同一摘要只留一条（一层和它的归档里各有一份、记的又是同一版时）。
 * 留的是在用那一层的（不带 isArchived）：只算在用依赖方的调用方不能因为留了归档那份就漏掉它。
 * 摘要不同的都留着：同 id 的两份决定各引了这条记忆的不同版本，两版都算被引用。来源目录不同的也都留着：那是同 id 在两个作用域的两份副本。
 */
export function sortLinkRefs(refs: readonly LinkRef[]): LinkRef[] {
  const byKey = new Map<string, LinkRef>()
  for (const ref of refs) {
    const key = `${ref.sourceId}\u0000${ref.kind}\u0000${ref.digest ?? ''}\u0000${ref.sourceDir ?? ''}`
    const kept = byKey.get(key)
    if (kept === undefined || (kept.isArchived === true && ref.isArchived !== true)) byKey.set(key, ref)
  }
  const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  return [...byKey.values()].sort((a, b) => byText(a.sourceId, b.sourceId) || LINK_KINDS.indexOf(a.kind) - LINK_KINDS.indexOf(b.kind)
    || byText(a.digest ?? '', b.digest ?? '') || byText(a.sourceDir ?? '', b.sourceDir ?? ''))
}

/** 多词关键词的匹配模式：all = 全部词项命中，any = 任一词项命中。 */
export type KeywordMatch = 'all' | 'any'

export interface ScopeReadOptions {
  /**
   * 原文预筛词项；预筛是超集，不改变匹配结果。内存实现不预筛。
   * 调用方约束：每个词项应是「命中记录的原文（小写）里必然以子串出现」的小写串，否则预筛会漏掉真命中；
   * 不应包含单个字母与纯数字——它们几乎在每个文件里出现，any 模式下一个就让预筛失效。
   * 实现不替调用方过滤这两类（只小写并去掉空串），由调用方不传入保证。
   */
  prefilterTerms?: string[]
  /** 预筛模式：all（缺省）= 全部词项命中才解析；any = 任一词项命中即解析。与关键词匹配模式一致。 */
  prefilterMatch?: KeywordMatch
  /** 只要这些 type 的记录（解析后过滤）。 */
  types?: string[]
  /** 连同各目录的 .archive/ 一起读。 */
  includeArchive?: boolean
}

export interface ScopeReadResult {
  /** 记录含非 active，同 id 多文件不取舍（resolveDuplicates 由调用方按需做）；由调用方按 status 过滤。 */
  records: LocatedRecord[]
  /**
   * 列出文件数：范围内各目录顶层列出的记忆文件数。FileTable 数 readdir 列出、文件名是记忆文件的条目，
   * 含被预筛跳过的、随后解析失败进 quarantined 的、随后被 types 过滤或调用方按 status / validTo 滤掉的；
   * 不含 .archive/ 里的（includeArchive 为真也只数顶层）。伴生文件形态的名字（paths.isCompanionLikeFileName）例外：不走预筛、
   * 一律解析，解析成合法记忆才数，解析不出的不数。测试用的内存表数范围内顶层条目，同样不受 types 影响。
   * 用途是检索排序 BM25 的 N：它必须与预筛开关、types、后端无关，同一份磁盘内容才得出同一个排序。
   */
  listedCount: number
  /**
   * 列出了、不是目录、却没读成记录的路径（顶层和归档都算）：失效符号链接、列出后消失的文件这类。解析失败的在 quarantined，
   * 伴生文件形态的名字不算。只是带出信息，读取行为不变；没有时缺省。要求作用域读全才下结论的地方据此判不完整。
   */
  listedUnread?: string[]
  quarantined: QuarantineEntry[]
  directoryNotes: DirectoryNote[]
}

/** 会话视角的定位：当前项目（没解析出项目时缺省）。先看全局与当前项目的目录，都没有才扫其他项目；取舍规则见 pickLiveFirst。 */
export interface SessionTarget {
  /** 不带 kind：带了就是 Scope。把作用域写法里可能为空的 workspacePath 挡在类型检查上，而不是在运行时当成会话视角。 */
  kind?: never
  workspacePath?: string | undefined
}

/**
 * 按 id 操作的目标。给 Scope 只认这一份：只看那一个作用域，写与删只清那一个作用域里的同 id 副本（GUI 按页面上那一份操作）。
 * 给 SessionTarget 按会话定位：写清全局加写入目标作用域里的副本，删清全局加定位到的那份所在作用域里的；其他项目的副本都不动。
 * 一个项目有几个目录时（见 MemoryTable.workspaceDirs），写只清写入的那个目录，删清这个项目的全部目录。
 */
export type LocateTarget = Scope | SessionTarget

export interface LocateOptions {
  /** 没找到时一律到写锁内再找一次才算没有（据此做不可逆决定的调用方用，也挡住别的进程正在挪的文件）。
   *  不给时只在锁外扫描期间本进程有写入在跑时才进锁确认，只读入口照旧不碰锁库。 */
  isMissRechecked?: boolean
}

export function isScopeTarget(target: LocateTarget): target is Scope {
  return target.kind !== undefined
}

/**
 * 按 id 找一条记忆时读不出的一处。
 *  - same-id：文件认得出就是这个 id（id 行写着它；没有 id 行的按路径派生），却读不成记录。只影响这一个 id。
 *  - unidentified：认不出是谁的，可能和这个 id 无关：文件的内容读不出，或根下有个目录分不出属于哪个项目。
 *  - unlisted：要看的目录列不出来（目录读不了、是断掉的链接、记忆根读不了）。
 * 清理类的动作（清账、删孤立数据）见到哪一种都停手；搬过来、写进去的动作只被 same-id 和 unlisted 挡住，unidentified 不挡。
 */
export interface UnreadPlace {
  readonly reason: 'same-id' | 'unidentified' | 'unlisted'
  /** 读不出的那个文件或目录。文件名由记忆名生成、可能带密钥，给人看的文字只用 dir。 */
  readonly path: string
  /** 所在目录：文件所在的那一层（顶层或 .archive/）；读不出的就是目录时是它自己。 */
  readonly dir: string
}

/** 操作日志里有没有等着补做的步骤：有、没有、此刻读不出（见 MemoryTable.hasPendingStepChecked）。 */
export type PendingStepState = 'pending' | 'none' | 'unreadable'

declare const checkedLocate: unique symbol

/** 三值定位结果的标记：只有定位的一方造得出，随手拼的、拿别种带完整性的结果拼的，传不进只收它的函数。 */
interface CheckedLocateMark {
  readonly [checkedLocate]: true
}

/**
 * 三值的按 id 定位（见 MemoryTable.locateChecked），写法同 CheckedGet：找到（value 有值）、确认没有（value 为空、isReadable 为真）、
 * 读不出（isReadable 为假，unread 至少一处）。找到的不在用（归档里的）时 unread 也可能有值：它在用的那一份可能就在读不出的地方。
 */
export type CheckedLocate<T> = CheckedLocateMark & { readonly unread: readonly UnreadPlace[] } & (
  | { readonly value: T; readonly isReadable: true }
  | { readonly value: undefined; readonly isReadable: true }
  | { readonly value: undefined; readonly isReadable: false }
)

/**
 * 彻底删除时没处理的一处，原样留着没动。
 *  - copy：可能有同 id 副本的文件或目录。
 *  - history：可能留着它历史版本的目录（path、dir 都是它）。目录核实不了，或里面有读不出的文件、分不出那里的历史是不是它的，原因见 reason。
 */
export interface UnprocessedPlace extends UnreadPlace {
  readonly what: 'copy' | 'history'
}

export interface WorkspaceDirEntry {
  workspacePath: string
  /** 绝对目录路径。 */
  dir: string
  /** 顶层至少一个记忆文件（只看文件名，不解析；伴生文件形态的名字解析成合法记忆才算）；体检清单取为真的，定位用全部。 */
  hasActiveTopLevel: boolean
}

export interface WorkspaceDirListing {
  entries: WorkspaceDirEntry[]
  /** 缺标记 / 不可读 / 空目录。 */
  directoryNotes: DirectoryNote[]
  /**
   * 标记读得到、记忆目录列不出文件的项目目录（同时有一条 dir-unreadable 说明）：顶层有没有记忆不知道，不进 entries；
   * 体检把它们算进清单、按没读全查（见 tools/scope-preread.ts checkupScanWorkspaces）。缺省没有。
   */
  unreadable?: Array<{ workspacePath: string; dir: string }>
  /**
   * 根下核实不了、可能就是项目目录的条目的路径：断掉的链接、打不开的、链接指向的文件夹缺标记。清单不收它们，也没有说明；
   * 要说清这一次漏没漏项目的调用方看它。指向普通文件的链接不算。缺省没有。
   */
  unverifiedDirs?: string[]
  /** 根下核实不了的条目里，之前认出过是哪个项目的：这个项目还在，只是这一次没列出来。进程起来之后还没认出过的不在其中。缺省没有。 */
  unverifiedProjects?: Array<{ workspacePath: string; dir: string }>
  /**
   * 列出这份清单的同一次分类把记忆根看全了：根目录列得出、没有核实不了的条目，没有缺标记、读不了的目录（点开头的没有标记、却放着记忆的也算）。
   * 要拿「清单里没有这个项目」当「项目不在了」、据此清东西的地方，清之前看它；只管清单全不全，不管之后按项目读文件读没读全。
   * 缺省（记忆根不在、不是真实目录的表）按没看全算。
   */
  isRootSeen?: boolean
}

/**
 * 记忆根的名单快照：引用可能出现的位置和历史版本本身的名字与签名，只列名字、取签名，不读内容（伴生文件形态的名字除外）。
 * 覆盖：根目录清单；每个记忆目录（global 和根下每个子目录）顶层和 .archive/ 的记忆文件；每个目录 `.history/` 下各条记忆的版本文件；
 * 侧表目录下的快照文件。核对之前取一份、删之前再取一份，两份 fingerprint 相等 = 期间这些名单和签名都没变。
 */
export interface RootCensus {
  fingerprint: string
  /**
   * 核实不了的路径：根目录读不了；根下核实不了的条目（断链、跟随出错、不是文件夹、链接指向的文件夹没有标记，见 storage/root-entries.ts）；
   * 没有标记却放着记忆文件或历史的目录（含点开头的）；层目录、历史目录读不了；取不到签名的条目；
   * 伴生文件形态的名字读不出内容的文件；解码不了的历史目录名；历史目录里不是版本 id 的 .md 文件。
   */
  unverified: string[]
  /** 伴生文件形态的名字、内容却以 frontmatter 开围栏起头的文件：可能是记忆，调用方要核对它确实被读成了记忆。 */
  fencedCompanions: string[]
  /**
   * 扫到的记忆文件（各目录顶层和 .archive/，不含伴生文件形态的名字）和历史版本（一条记忆的历史目录一项）。调用方另外列目录、读内容时，
   * 根下的一个项目可能有一次认不出来（链接的标记一时读不出），那一次不报错、只是少了它：要拿「没读到」当「没有」的，核对这里列的都读到了。
   */
  memoryFiles: string[]
  histories: Array<{ dir: string; memoryId: string; versionIds: string[] }>
  /** 侧表目录下的快照文件。放侧表的盘短暂断开时，读快照表可能答「没有快照、读全了」：同样要核对这里列的都读到了。 */
  snapshotFiles: string[]
}

/**
 * 记忆表：磁盘是唯一真相，进程里不常驻记忆表。读方法不写盘、不加锁（按 id 的定位没找到时、copiesOf 例外，见各自说明）；写方法在实现内串行。
 * `dirs` 用绝对目录路径标识（global 用 global 目录）；测试用的内存表用同一套目录名（storage/paths），语义是按 scope 过滤。
 * 执行器的读法只有三种：按范围 readScope、按 id locate、listWorkspaceDirs 枚举。
 */
export interface MemoryTable {
  /** global 目录的绝对路径。 */
  readonly globalDir: string
  /** 历史版本（状态变化前的整条记录）：和记忆文件放在同一层，不进记忆表。读写在调用方的写入段里做。 */
  readonly history: VersionHistory
  /** 某个 workspace 的目录：确定性目录名的标记匹配时它排第一，后面跟标着同一个项目的其他目录；否则经清单找（手工改名的目录）；还没有目录时为空。
   *  经清单找时，清单里读不出的目录（记忆根、标记读不出的目录）带回 dir-unreadable 说明：这个项目的记忆可能就在里面。
   *  标准目录匹配时只说和这个项目有关的：记忆根列不出、之前认出过是它的目录这一刻核实不了。 */
  workspaceDirs(workspacePath: string): Promise<{ dirs: string[]; directoryNotes: DirectoryNote[] }>
  readScope(dirs: string[], opts?: ScopeReadOptions): Promise<ScopeReadResult>
  /** 按 id 定位。别的写入正在挪这个文件时锁外扫描可能新旧两处都看不到：实现在这种情况下到写锁内再确认，见 LocateOptions。 */
  locate(id: string, target: LocateTarget, opts?: LocateOptions): Promise<LocatedFile | undefined>
  /**
   * 同 locate，但分开「确认没有」和「读不出」，给要拿「没有」去删、清、盖、放行的判断用（locate 把两种都答成 undefined）。在写锁内扫（理由同 locate）。
   * 只看和 target 有关的地方：id 行写着别的 id 的坏文件、标着别的项目的目录都不算读不出。根下核实不了的条目（见 RootCensus）不在内，要看它的另查。
   * 找到在用的一份就不再看别处，unread 为空。没找到、或只找到归档里的，要把范围里的文件逐个读一遍。
   */
  locateChecked(id: string, target: LocateTarget): Promise<CheckedLocate<LocatedFile>>
  listWorkspaceDirs(): Promise<WorkspaceDirListing>
  /** 给一个还没存过记忆的项目建好目录和 .workspace 标记；已经有目录就什么都不做。 */
  ensureWorkspaceDir(workspacePath: string): Promise<void>
  /** 新 id：不定位，排他占名落盘（撞名追加 id 片段，不覆盖别的记录）。 */
  create(record: MemoryRecord, op?: WriteOp): Promise<void>
  /** 锁内 locate（from 是现有那份所在的目标；跨 scope 搬家时调用方传原记录的作用域，定位到的才是要搬的那份；写到哪里由 value 自己的作用域决定）→ 写；
   *  scope / workspacePath 变化时搬家删旧；status 离开 active 时文件进 .archive/，回到 active 搬回顶层。清副本见 LocateTarget。
   *  skipIf：对锁内定位到的当前记录求值（按位置看，同 byPosition；定位不到时传 undefined），为真就不写、返回 undefined
   *  （调用方锁外预读过的条件在这里按最新内容再判一次）。返回实际写出的记录（召回统计取现有那份的，deleted 缺 deletedAt 时已补）。
   *  有没有变和定位到的当前那份按位置归一后比（同 update）：没变就不写、不补 deletedAt，返回 value。
   *  skipIf 不看 status 时，.archive/ 里写着 active、内容相同的那份会按 value 的 status 写回顶层；不想恢复它就在 skipIf 里判。 */
  put(value: MemoryRecord, from: LocateTarget, skipIf?: (current: MemoryRecord | undefined) => boolean, op?: WriteOp): Promise<MemoryRecord | undefined>
  /** 锁内 locate（同 id 多副本时与调用方读到的那份一致）→ fn(当前) → 写（同 put 的搬家、归档与清副本规则）；返回实际写出的记录（deleted 缺 deletedAt 时已补）。
   *  fn 拿到的当前记录按位置看（同 byPosition、MemoryStore.get）：.archive/ 里 status 仍写着 active 的交给 fn 时是 deleted。
   *  有没有变都和这一份比（put 同）：稳定字段、召回统计都相同就不写文件、不记操作日志、不补 deletedAt，返回 fn 的返回值；
   *  只有召回统计变了只写召回统计。op.topic 只在这一份在用时生效（内容没变也照样挪主题），归档的不挪。
   *  removedCopies：给了就记进这次写入连带物理删掉的同 id 其余副本所在的作用域（被写的那一份本身不算）。
   *  unread：给了、又没找到时，记进这次定位读不出的地方；还是空的才是确实没有。 */
  update(id: string, from: LocateTarget, fn: (current: MemoryRecord) => MemoryRecord, op?: WriteOp, removedCopies?: Scope[], unread?: UnreadPlace[]): Promise<MemoryRecord>
  /** 物理删除（含 .archive/ 里的文件）；at 同 update，清副本见 LocateTarget。
   *  召回统计行只在哪个作用域都没有这个 id 了才清。skipIf：对锁内定位到的当前文件求值，为真就不删、返回 false。 */
  delete(id: string, at: LocateTarget, skipIf?: (current: LocatedFile) => boolean, op?: WriteOp, opts?: {
    /** 带去向的记忆：并成版本的先把它那一版放到去向那条名下再删（最近删除里的彻底删除）。密钥硬删不给。 */
    isHistoryCarried?: boolean
    /** 给了就记进这次连带物理删掉的同 id 其余副本所在的作用域（同 update 的 removedCopies）。 */
    removedCopies?: Scope[]
    /** 给了就记进这次没处理的地方：要清副本的目录里读不出的，和可能留着它历史版本、却核实不了或分不出是不是它的目录。读得出的照删，不因它们拒绝。 */
    unprocessed?: UnprocessedPlace[]
    /** 给了、又没找到时（返回 false），记进这次定位读不出的地方；还是空的才是确实没有。 */
    unread?: UnreadPlace[]
  }): Promise<boolean>
  /** 这个 id 在哪些作用域有副本（任何状态，含只在 .archive/ 里的）：全局在前，项目按路径排序，同一作用域只算一次。在写锁内扫（理由同 locate）。 */
  copiesOf(id: string): Promise<Scope[]>
  /**
   * 同 copiesOf，一次回答一批 id（每个 id 都有一项，没有副本的为空），但只在读全时回答：全局和每个有标记的项目目录（含 .archive/）
   * 都列得出、列出的记忆文件都读成了记录，名单快照（census）也没有核实不了的路径、像记忆的伴生文件形态的名字都读成了记忆。
   * 有目录列不出、缺标记、是核实不了的符号链接，有文件解析失败或列出后没读成，返回 undefined（不知道别处还有没有这些 id）。
   * 要据「只有这几处有它」做决定的调用方用它（账本旧条目认归属、按 id 清账）。整个记忆库逐份读一遍，一批 id 只调一次。
   */
  completeCopiesOf(ids: readonly string[]): Promise<Map<string, Scope[]> | undefined>
  /**
   * 维护点（写路径末尾与快照冻结时调用）：只动给定目录，锁内、幂等。再生索引；顶层非 active 搬 .archive/（.archive/ 里 status 仍为 active
   * 的按位置归一成 deleted）；.archive/ 里 deletedAt 超保留期的物理删除；手建 / 手编文件回写；陈旧 tmp 清理。
   * 写路径末尾对被写的目录自动调用；快照冻结时由调用方对 global + 当前 workspace 调用。不删同 id 副本。
   */
  maintain(dirs: string[]): Promise<void>
  /**
   * 在写入段里执行 fn：一条记忆的一次改动（快照、记忆文件、账本）都在这一段里，段内的读写是再进、不另排队。
   * 没有写锁的实现（内存表）直接执行。
   */
  inSection?<T>(fn: () => Promise<T>): Promise<T>
  /** 写锁此刻是否跨进程互斥（在写入段里问才准）。为假：锁退回了进程内互斥，别的进程的写入拦不住。没有写锁的实现（内存表）可以不提供。 */
  isExclusive?(): boolean
  /** 记忆根的名单快照（见 RootCensus）：先核对、后删除的调用方删之前再取一份，比对核对途中有没有变化。不提供时调用方核对不了。 */
  census?(): Promise<RootCensus>
  /**
   * 调用方传进写方法的操作做完了：written 是那次写方法的返回值（彻底删除不传），提交后的步骤按它做，再结掉日志行。
   * 那次写方法没落盘（skipIf 判中、内容没变）时不用调。没有操作日志的实现（内存表）可以不提供。
   */
  finishOp?(op: WriteOp, written?: MemoryRecord): Promise<void>
  /** 这个作用域里由 opId 那次写入写下的那一份（看文件上的提交标记，含 .archive/ 里的）。软删写完新文件、旧文件还没删时，按 id 定位会挑到旧的那份。 */
  locateWrittenBy?(id: string, target: Scope, opId: string): Promise<LocatedFile | undefined>
  /** 登记提交后某一种步骤的处理器：正常写完和中断后补做走同一个。重复登记以后一次为准。 */
  registerStep?(kind: string, handler: OpStepHandler): void
  /** 一个记忆目录的主题索引文件，masked 为真时遮盖手写文字中的密钥；还没有索引时为空。没有主题索引的实现可以不提供下面三个。 */
  readIndex?(dir: string, masked?: boolean): Promise<IndexFiles | undefined>
  /** 对一个记忆目录的主题索引做一个操作：写入段里按当下的索引和记忆重新核对，对不上的跳过。 */
  applyIndexOp?(dir: string, op: IndexOp, opts: IndexOpOptions): Promise<IndexOpOutcome>
  /**
   * 主题数到了上限的九成（emptyTopicThreshold）时，在写入段里去掉这个记忆目录的空主题页和入口里它们的节。去掉了就返回
   * 去掉的页（文件名），调用方据此重写 MEMORY.md；没到线、没有空页时返回 undefined。失败只记日志不抛、返回 undefined，
   * 下次再判。不写操作日志，不写回执。
   */
  removeEmptyTopics?(dir: string, maxTopics: number): Promise<string[] | undefined>
  /** 撤回还原时只删指定页中仍为空的主题，写入失败向上抛。 */
  removeEmptyTopicPages?(dir: string, pages: ReadonlySet<string>): Promise<void>
  /** 在写入段里把一个记忆目录的主题索引整份换成 files：多出来的主题页删掉。还原梦境运行的「回到还原前」用。 */
  replaceIndex?(dir: string, files: IndexFiles): Promise<void>
  /** 撤销一个做过的索引操作：这一步写下的效果还在才撤，不在了返回 stale、什么都不动。 */
  undoIndexPlan?(dir: string, plan: IndexPlan, opts?: { steps?: (op: string) => readonly OpStep[] }): Promise<IndexUndoOutcome>
  /** 这个操作是不是提交了、还有步骤等着补做。收尾据它决定清不清没确认的回执：操作日志此刻读不出时答是，回执先留着。 */
  isOpPending?(op: string): boolean
  /** 操作日志里还等着补做的步骤有没有一个对得上 match。读不出时答没有，只给显示和预检用。 */
  hasPendingStep?(match: (step: OpStep) => boolean): boolean
  /** 同 hasPendingStep，分开「没有」和「操作日志此刻读不出」：收尾据「没有」关组、删条目。 */
  hasPendingStepChecked?(match: (step: OpStep) => boolean): PendingStepState
  /**
   * 带着 op 的那次写入里，文件表自己的 kind 那一步当场没做成（留给下一次进写入段补做）。按这一步自己的结果判，
   * 不看整条日志行；没有操作日志时同样记得。调用方在写入返回之后、finishOp 之前问；finishOp 之后不再记得。
   */
  hasUnfinishedOwnStep?(op: string, kind: string): boolean
  /**
   * 这几个记忆目录（各含 .archive/）里指向 id 的链接，按 sortLinkRefs 排好。有派生库的实现先按文件签名核对、以文件为准，
   * 手改了还没整份核对的也查得到；代价是逐层列目录、逐个文件取签名。不提供时由调用方逐个读目录算（结果相同）。
   */
  linksTo?(id: string, dirs: readonly string[]): Promise<LinkQuery>
  /**
   * 只按派生库的目标索引查：不列目录、不取文件签名，写锁内要快的判断用它。库里有的是插件自己写入时记下的和上次整份核对读到的，
   * 之后手改文件加的要到下次整份核对才算进来。哪一层没核对过、库这一次用不了时，退回 linksTo 或报不完整。不提供时调用方用 linksTo。
   */
  indexedLinksTo?(id: string, dirs: readonly string[]): Promise<LinkQuery>
}

export type IndexOpOutcome =
  /** 做了：op 是这次操作的 id，plan 是做下去的计划（带撤销要用的改前数据，手写的文字已经遮过密钥）。 */
  | { kind: 'applied'; op: string; plan: IndexPlan }
  /** 跳过：code 是原因码（见 IndexSkipCode），reason 是说明原因的整句（带主题名）。 */
  | { kind: 'skipped'; code: IndexSkipCode; reason: string }
export type IndexUndoOutcome = { kind: 'undone'; op: string } | { kind: 'stale'; reason: string }
export interface IndexOpOptions {
  /** 撤回还原时允许把成员放回「未整理」。 */
  allowUnsorted?: boolean
  /** 主题数上限。 */
  maxTopics: number
  /**
   * 写第一个文件之前调一次（在写入段里）：op 是这次操作的 id，plan 带着撤销要用的改前数据。调用方在这里把回执先记下，
   * 返回提交之后要做的步骤（确认回执之类）。步骤进操作日志，里面只放 id，不放 plan。索引文件正被别处改、要重来时会再调一次（换新的 id）。
   */
  prepare?: (op: string, plan: IndexPlan) => Promise<readonly OpStep[]>
}

/**
 * 同 id 多文件的取舍：updatedAt 新者 → 会话的当前项目目录 → global → 其他项目 → 文件路径字典序。
 * 只在内存取舍，不动磁盘。返回每个 id 一份，保持首次出现的顺序。
 */
export function resolveDuplicates<T extends LocatedRecord>(candidates: readonly T[], session?: SessionTarget): T[] {
  const rank = (r: MemoryRecord) =>
    r.scope === 'workspace' && session?.workspacePath !== undefined && r.workspacePath === session.workspacePath ? 0
      : r.scope === 'global' ? 1 : 2
  const better = (a: T, b: T) =>
    a.record.updatedAt !== b.record.updatedAt ? a.record.updatedAt > b.record.updatedAt
      : rank(a.record) !== rank(b.record) ? rank(a.record) < rank(b.record)
        : a.filePath < b.filePath
  const byId = new Map<string, T>()
  for (const c of candidates) {
    const cur = byId.get(c.record.id)
    if (cur === undefined || better(c, cur)) byId.set(c.record.id, c)
  }
  return [...byId.values()]
}

/**
 * 读路径的同 id 取舍：先在 active 副本里按 resolveDuplicates 取一份，没有 active 副本的 id 才从其余副本里取。
 * 已删、已取代的副本（比如同 id 在 global 与项目各一份、删了其中一份）不遮住别处仍在用的那份。返回顺序同 resolveDuplicates。
 */
export function resolveLiveFirst<T extends LocatedRecord>(candidates: readonly T[], session?: SessionTarget): T[] {
  const live = resolveDuplicates(candidates.filter(c => c.record.status === 'active'), session)
  const liveIds = new Set(live.map(c => c.record.id))
  const chosen = new Map([...live, ...resolveDuplicates(candidates.filter(c => !liveIds.has(c.record.id)), session)].map(c => [c.record.id, c]))
  return [...new Set(candidates.map(c => c.record.id))].map(id => chosen.get(id)!)
}

/**
 * 按 id 定位的同 id 取舍（copies 是同一个 id 的全部候选）：规则同 resolveLiveFirst，先在在用副本里取一份，没有才从其余副本里取。
 * 位置即作用域：.archive/ 里 status 仍写着 active 的不算在用。
 */
export function pickLiveFirst<T extends LocatedRecord>(copies: readonly T[], session?: SessionTarget): T | undefined {
  const live = copies.filter(c => c.record.status === 'active' && dirname(c.filePath) === c.dir)
  return resolveDuplicates(live.length > 0 ? live : copies, session)[0]
}

/** copiesOf 的共用收尾：同一个 id 的各份记录（作用域按位置）→ 去重后的作用域，全局在前、项目按路径排序。 */
export function scopesOf(copies: readonly MemoryRecord[]): Scope[] {
  let hasGlobal = false
  const workspaces = new Set<string>()
  for (const copy of copies) {
    const scope = scopeOfMemory(copy)
    if (scope?.kind === 'global') hasGlobal = true
    else if (scope !== undefined) workspaces.add(scope.workspacePath)
  }
  return [...(hasGlobal ? [{ kind: 'global' } as const] : []), ...[...workspaces].sort().map(workspacePath => ({ kind: 'workspace' as const, workspacePath }))]
}
