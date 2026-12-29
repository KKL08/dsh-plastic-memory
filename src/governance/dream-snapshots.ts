import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { MemoryStore } from '../store.ts'
import type { LocatedFile, MemoryLogger, UnreadPlace, WriteOp } from '../storage/table.ts'
import { ledgerLabel, scopeKey, scopeOfLedger, type Scope } from '../scope.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { errorLogLine, logLine, maskDiagnostic } from '../secrets.ts'
import type { HistoryLayer } from '../storage/history.ts'
import type { FileLocation } from '../storage/frontmatter.ts'
import type { DreamsRecord } from '../storage/schema.ts'
import { memberKey, readIndex, topicsNamed, UNSORTED_TITLE, withoutMemberKeys, type IndexFiles } from '../topic-index.ts'
import { isSameRecord } from '../commit-change.ts'
import { editedPages, undoTopicOps } from './restore-topics.ts'
import { conflictFingerprint, sameMembers, type CheckedLedger, type PendingDecisionsStore } from './decisions.ts'
import { memberScanFingerprints } from './checkup-plan.ts'
import type { SnapshotStore } from './snapshots.ts'
import { kindOf, TIER_FINDING_KINDS, type PendingDecision } from './schema.ts'
import { isUndoExpired } from './undo-rules.ts'
import { CONTENT_PATCH_FIELDS, fieldDigest, sha1, type ChangeReceipt } from './changeset.ts'

/**
 * 记忆梦境的运行前快照：一串运行（让路、出错之后的续跑算同一串）第一次可能写记忆之前，给运行所在的范围拍一份整份的包，
 * 还原时回到它。包里有什么、怎么拍见 storage/scope-pack.ts；这里管一串的说明、什么时候拍、留几份、什么时候删。
 *
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.tgz    运行前包
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.json   说明（dreamSnapshotNoteSchema）
 *   .state/dream-snapshots/<sha1(范围键)>/restore.json                还原记录（restoreRecordSchema），每个范围最多一份
 *   .state/dream-snapshots/<sha1(范围键)>/restore.tgz                 还原前包：还原动手前给现状拍的同样一份包，「回到还原前」和「撤回这次还原」用
 *   .state/dream-snapshots/<sha1(范围键)>/next-run-note.json          下次运行的注意事项（nextRunNoteSchema）：还原时用户写下的意见，每个范围最多一份
 *
 * 同一个目录里还会有别的文件（还原用的），只有文件名是运行 id 的才是运行前包和说明。
 *
 * 放在 .state/ 下：丢了补不回来的状态都在这里。不放进 .state/snapshots/：最近删除的恢复会在那里挑「最新一份含这条的快照」。
 * 0.2.0 不认识这个目录，写、维护、体检都不碰它。
 *
 * 目录里的文件改动（换上新包、删包、写和删说明、还原记录）一律在写入段里做：彻底删除之后的清包在段外读包、写临时文件，
 * 换上新包前在段内核对包没变；拍包、还原、清扫、清包各自的改动因此一段一段来，谁也不把谁刚写的盖掉、删掉的复活。
 */

/** 说明文件和还原记录的格式版本；读到更高的版本时拒绝还原、提示升级。 */
export const DREAM_SNAPSHOT_FORMAT_VERSION = 1
/** 每个范围最多留这么多份运行前包：自动运行的间隔可设成 1 天，份数上限这时先于保留天数生效，管住体积。 */
export const PRE_RUN_PACKS_MAX = 5

const isNewerFormat = (version: unknown) => typeof version === 'number' && version > DREAM_SNAPSHOT_FORMAT_VERSION
const NEWER_SNAPSHOT = '这份运行前快照由更新的版本写入，请升级插件后再还原。'

/** 新版说明连字段也变了，仍能按文件名认出这一串的第一个运行。 */
class NewerSnapshotNoteError extends Error {}

/**
 * 一串的说明：格式版本、原始范围键（读取时和目录名核对）、串的运行 id（第一个是包名，续跑开始时追加）、拍的时刻、条数（包里顶层加归档的记忆文件数）。
 * 开串时就写下（还没拍包，没有 takenAt、count），拍成之后补上：续跑据此知道这一串开关开着、包还没拍成。
 * 认不出的键原样留着（以后的版本加的字段，这一版改写说明时不丢）。
 */
export const dreamSnapshotNoteSchema = z.looseObject({
  formatVersion: z.number().int().positive(),
  scopeKey: z.string(),
  runIds: z.array(z.string()).min(1),
  takenAt: z.number().optional(),
  count: z.number().int().nonnegative().optional(),
  /** 还原完成的时刻：有它的串已还原，稿不能再采纳、不再出还原入口。 */
  restoredAt: z.number().optional(),
  /** 还原时用户写下的意见原文（所选那一串上），随 restoredAt 一起清掉。 */
  restoreNote: z.string().optional(),
  /** 连带还原到的、没有说明文件的之后各次运行（所选那一串上）：按已还原显示、稿不能采纳，随 restoredAt 一起清掉。 */
  cascadedRunIds: z.array(z.string()).optional(),
})
export type DreamSnapshotNote = z.infer<typeof dreamSnapshotNoteSchema>

/** 还原要用的存储：拍包、读包、读这个范围、带范围写回、软删、主题索引、历史版本、维护；快照目录里的文件改动进它的写入段。 */
export type RestoreStore = Pick<MemoryStore,
  'packScope' | 'clearAbandonedTmp' | 'readScopePack' | 'packEntries' | 'purgePack' | 'packHolds' | 'scopeDirs' | 'readRaw' | 'unreadPlaces' | 'locateChecked' | 'recordAt' | 'listWorkspaceDirs' | 'get' | 'newOp' | 'copiesOf' | 'update' | 'softDelete' | 'finishOp'
  | 'undoIndexPlan' | 'applyIndexOp' | 'removeEmptyTopicPages' | 'readIndex' | 'replaceIndex' | 'history' | 'maintain' | 'writeSection'>

export interface DreamSnapshotsOptions {
  /** 运行前快照的目录（`<记忆根>/.state/dream-snapshots`）。 */
  dir: string
  store: RestoreStore
  /** 账本：一串做完时看有没有回执，清扫时看说明里的运行还在不在撤销期。 */
  decisions: Pick<PendingDecisionsStore, 'listSettledChecked' | 'listAllChecked' | 'list' | 'dropResolvedFinding'>
  /** 原子写（存储层的 atomicWrite：临时文件按原子写的命名，崩溃留下的由清扫按遗弃判定清掉）。 */
  atomicWrite: (path: string, text: string) => Promise<void>
  /** 保留期（毫秒），每次用时现读（同 retention.days）。 */
  retentionMs: () => number
  /** 配置项 brewingDreams.restoreSnapshots：只在一串的第一次运行开始时看。 */
  isEnabled: () => boolean
  now: () => number
  log: Pick<MemoryLogger, 'warn'>
}

/** 运行前包和说明的文件名：串的第一个运行 id（genId 的格式：前缀_base36）加后缀。 */
const RUN_ID_PATTERN = '[a-z]+_[a-z0-9]+'
const PACK_NAME_RE = new RegExp(`^(${RUN_ID_PATTERN})\\.tgz$`)
const NOTE_NAME_RE = new RegExp(`^(${RUN_ID_PATTERN})\\.json$`)

/** 一个范围的快照目录名的样子（见 dirNameOf）；别的名字（系统自己放的文件）里没有快照包。 */
const SCOPE_DIR_RE = /^[0-9a-f]{40}$/

/** 还原记录和还原前包的文件名（在范围目录里，和各串的说明、包并列）。 */
export const RESTORE_FILE = 'restore.json'
export const RESTORE_PACK_FILE = 'restore.tgz'
const isPackName = (name: string) => name === RESTORE_PACK_FILE || PACK_NAME_RE.test(name)
/** 下次运行的注意事项的文件名（在范围目录里，和各串的说明、包并列；不是运行 id 的样子，清扫、清包都不当它是包或说明）。 */
export const NEXT_RUN_NOTE_FILE = 'next-run-note.json'

/**
 * 下次运行的注意事项：还原时用户写下的意见原文（text），来自哪次还原（所选那一串 chain、那次还原开始的时刻 restoreStartedAt，
 * 撤回、回到还原前按它认是不是自己写下的），写下的时刻（at）。下一串运行的每次运行都照带进提示词，这一串做完时删掉；
 * 同一范围再还原并写了新的，新的替换旧的。认不出的键原样留着。
 */
export const nextRunNoteSchema = z.looseObject({ text: z.string(), chain: z.string(), restoreStartedAt: z.number(), at: z.number() })
export type NextRunNote = z.infer<typeof nextRunNoteSchema>

/**
 * 还原跳过一条的原因：gone 哪里都找不到实体（已彻底删除、到期清掉）；moved 换了范围；user-deleted 之后被用户删进最近删除；
 * no-snapshot 运行之后新存、被梦境改过的，改前快照已不在（过了保留期被清掉），不知道它被改之前的样子；
 * moved-in 完整还原时包里没有、运行之前就有的（从别的范围移进来的），不动。
 */
export const RESTORE_SKIP_REASONS = ['gone', 'moved', 'user-deleted', 'no-snapshot', 'moved-in'] as const

/** 两种还原：default 保留之后新存的记忆（梦境动过的回到运行前）；full 完整还原（这个项目整个回到运行前，只在项目范围有）。 */
export const RESTORE_OPTIONS = ['default', 'full'] as const
/** 一种还原（见 RESTORE_OPTIONS）。 */
export type RestoreOption = (typeof RESTORE_OPTIONS)[number]

/** 一个范围的梦境记录里撤回要看的两次运行（还原之后梦境开始过新的一串没有）；这个范围还没有梦境记录时为空。 */
export type ScopeDreams = Pick<DreamsRecord, 'completed' | 'unfinished'> | undefined

/**
 * 还原清单里的一条记忆和它的目标（算清单那一刻定下，「继续还原」照它接着做）：
 * - pack：回到运行前包里的样子；isRecallKept 是注入档位保留现值（梦境之后又改过、或梦境没动过它）。完整还原时它的历史版本也整个换成包里的；
 *   place 是梦境软删、合并让它离开了主题、这次被拿回来时要放回的主题和那个主题在包里的成员顺序。
 * - before-op：运行之后新存、被梦境动过的，回到它第一次被梦境动之前（取那个操作的改前快照 snapshotId）。
 * - recently-deleted：梦境新建的，移进最近删除。
 * - skip：不动，原因见 RESTORE_SKIP_REASONS。
 * isChangedAfter：梦境动过之后又被改过（确认框的「其中 K 条在这之后又改过」）。
 */
export const restoreItemSchema = z.object({
  memoryId: z.string(),
  action: z.enum(['pack', 'before-op', 'recently-deleted', 'skip']),
  skip: z.enum(RESTORE_SKIP_REASONS).optional(),
  snapshotId: z.string().optional(),
  isRecallKept: z.literal(true).optional(),
  isChangedAfter: z.literal(true).optional(),
  place: z.object({ topic: z.string(), order: z.array(z.string()) }).optional(),
})
export type RestoreItem = z.infer<typeof restoreItemSchema>

/** 还原后要重新挂回待处理的一张卡：梦境处理掉的那张的种类、发现描述、成员（按原卡的顺序）。 */
export const restoreFindingSchema = z.object({ kind: z.enum(TIER_FINDING_KINDS), summary: z.string(), memoryIds: z.array(z.string()) })
export type RestoreFinding = z.infer<typeof restoreFindingSchema>

/**
 * 还原记录：第一笔写入之前写好，全部做完（写回、主题、历史、维护、各串的 restoredAt）才改成 completed，completedAt 是那一刻（同各串的 restoredAt）；
 * 撤回开始时改成 undoing（撤回中），undoStartedAt 是那一刻，undoCounts 是那一刻确认框给的条数（「继续撤回」做完照它报），撤回做完删掉整份记录。
 * 做到一半的还原选了「回到还原前」时记下 rollbackStartedAt（报告据此写正在回到还原前），之后选「继续还原」时去掉。
 * afterIndex 是还原做完那一刻的主题索引（范围没有索引时不带），afterRecalls、afterContents 是那一刻清单里各条记忆的注入档位摘要、撤回会改回的那部分的摘要（见 contentDigest）：
 * 撤回时据此判还原之后有没有人动过。
 * cascadedRunIds 是连带还原到的、没有说明文件的之后各次运行。
 * option 是选的哪种还原。chains 是被还原的各串：第一个是所选的那一串（按它的包还原），后面是一并还原的之后各串；dreamOps 是这几串梦境自动操作的 id（拿掉写回的记忆里这些操作留下的历史版本）；
 * indexUndo 是要按逆序撤的主题整理回执（批次条目 id 和操作 id，计划从条目上取）；recovered 是要拿掉的补回历史版本；
 * note 是用户这次写的意见原文（选填）；findings 是这几串梦境处理掉、还原时要重新挂回待处理的矛盾。认不出的键原样留着。
 */
export const restoreRecordSchema = z.looseObject({
  formatVersion: z.number().int().positive(),
  scopeKey: z.string(),
  option: z.enum(RESTORE_OPTIONS),
  chains: z.array(z.string()).min(1),
  startedAt: z.number(),
  state: z.enum(['running', 'completed', 'undoing']),
  completedAt: z.number().optional(),
  undoStartedAt: z.number().optional(),
  undoCounts: z.object({ restored: z.number(), changedAfter: z.number(), historyOnly: z.number().optional() }).optional(),
  rollbackStartedAt: z.number().optional(),
  afterIndex: z.object({ entry: z.string(), pages: z.record(z.string(), z.string()) }).optional(),
  afterRecalls: z.record(z.string(), z.string()).optional(),
  afterContents: z.record(z.string(), z.string()).optional(),
  cascadedRunIds: z.array(z.string()).optional(),
  note: z.string().optional(),
  items: z.array(restoreItemSchema),
  dreamOps: z.array(z.string()),
  indexUndo: z.array(z.object({ entryId: z.string(), op: z.string() })),
  recovered: z.array(z.object({ memoryId: z.string(), op: z.string() })),
  findings: z.array(restoreFindingSchema).optional(),
})
export type RestoreRecord = z.infer<typeof restoreRecordSchema>
/** 还原记录里动手前就定下的部分（确认框的预览就是它）；laterRuns 是一并还原的之后几次运行（一串算一次），只给确认框，不落盘。 */
export type RestorePlan = Pick<RestoreRecord, 'formatVersion' | 'scopeKey' | 'option' | 'chains' | 'cascadedRunIds' | 'items' | 'dreamOps' | 'indexUndo' | 'recovered' | 'findings'> & { laterRuns: number }

/** 「撤回这次还原」的入口：chain 是所选的那一串，restoredAt 是还原完成的时刻；isSuperseded 是还原之后这个范围的梦境又开始过新的一串，不能再撤回。 */
export interface RestoreUndo { chain: string; restoredAt: number; isSuperseded?: true }

/** 撤回的确认框和结果的条数：restored 放回还原前的（清单里此刻还在的），changedAfter 其中还原之后又改过撤回会改回的部分的（只上锁、调注入档位的不算）。 */
export interface RestoreUndoCounts { restored: number; changedAfter: number; historyOnly?: number | undefined }

/** 确认框的条数（和实际写回取自同一份清单）：restored 回到运行前的，created 移进最近删除的，changedAfter 其中之后又改过的，skipped 跳过的（从别的范围移进来的不算）；
 * historyOnly 只拿掉补回的历史版本、现在的内容不动的几条，没有时不带。 */
export interface RestoreCounts { restored: number; created: number; changedAfter: number; skipped: number; historyOnly?: number }

/** 还原、预览、继续、回到还原前要的账本（读批次条目、重新挂卡）和改前快照。 */
export interface RestoreDeps {
  decisions: Pick<PendingDecisionsStore, 'listSettledChecked' | 'upsert'>
  snapshots: Pick<SnapshotStore, 'capture' | 'getChecked'>
}

/** 还原、撤回途中有记忆或改前快照读不出时停在哪一步：接在读不出的是什么后面，写进报错。 */
const STOPPED = {
  plan: '这次不还原', apply: '还原先停下', undo: '撤回先停下', rollback: '没有全部回到还原前，先停下',
} as const
type Stopped = (typeof STOPPED)[keyof typeof STOPPED]

/** 有记忆读不出：不能当成已经没有。文件名里可能有密钥，只说在哪些目录；目录名里的遮掉。 */
const unreadError = (unread: ReadonlyArray<Pick<UnreadPlace, 'dir'>>, stopped: Stopped) =>
  new Error(`有记忆读不出（在 ${[...new Set(unread.map(u => maskDiagnostic(u.dir)))].join('、')}），${stopped}`)

/**
 * 去掉这几条原文之后的还原记录：还原做完那一刻的主题索引（afterIndex）各文件里没有它们的成员行，要挂回的卡（findings）里没有含它们的。
 * 没有可去的时为空。
 */
function withoutMemories(record: RestoreRecord, ids: ReadonlySet<string>): RestoreRecord | undefined {
  const keys = new Set([...ids].map(memberKey))
  const strip = (text: string) => withoutMemberKeys(text, keys)
  const { findings: oldFindings, afterIndex: oldIndex, ...rest } = record
  const afterIndex = oldIndex === undefined ? undefined : {
    entry: strip(oldIndex.entry),
    pages: Object.fromEntries(Object.entries(oldIndex.pages).map(([page, text]) => [page, strip(text)])),
  }
  const findings = (oldFindings ?? []).filter(f => !f.memoryIds.some(id => ids.has(id)))
  if (isDeepStrictEqual(afterIndex, oldIndex) && findings.length === (oldFindings ?? []).length) return undefined
  return { ...rest, ...(afterIndex !== undefined ? { afterIndex } : {}), ...(findings.length > 0 ? { findings } : {}) }
}

/** 一张批次条目上用户采纳稿产生的回执的操作 id：回看补记稿 draftState 是 adopted、下钻稿 state 是 adopted 的 receiptOp。 */
export function adoptedOpsOf(entry: Pick<PendingDecision, 'drillDown' | 'sessionReview'>): Set<string> {
  return new Set([
    ...(entry.drillDown?.proposals ?? []).filter(p => p.state === 'adopted'),
    ...(entry.sessionReview?.items ?? []).filter(i => i.draftState === 'adopted'),
  ].flatMap(x => (x.receiptOp === undefined ? [] : [x.receiptOp])))
}

/** 只补回过历史版本、内容没被改过的那几条记忆：不在写回清单里，还原时拿掉补回的那一版。 */
function historyOnlyOf({ items, recovered }: Pick<RestorePlan, 'items' | 'recovered'>): string[] {
  const listed = new Set(items.map(i => i.memoryId))
  return [...new Set(recovered.map(r => r.memoryId))].filter(id => !listed.has(id))
}

/** 确认框的条数：按清单数，只补回过历史版本的另算。 */
export function restoreCounts(plan: Pick<RestorePlan, 'items' | 'recovered'>): RestoreCounts {
  const { items } = plan
  const historyOnly = historyOnlyOf(plan).length
  return {
    restored: items.filter(i => i.action === 'pack' || i.action === 'before-op').length,
    created: items.filter(i => i.action === 'recently-deleted').length,
    changedAfter: items.filter(i => i.isChangedAfter === true).length,
    // 从别的范围移进来的不动、只在结果里列出，不算「不会还原」
    skipped: items.filter(i => i.action === 'skip' && i.skip !== 'moved-in').length,
    ...(historyOnly > 0 ? { historyOnly } : {}),
  }
}

/**
 * 写回的那一版：base（包里的、改前快照里的）整条，锁、锁的到期时间留现在的；注入档位按 isRecallKept 留现在的；
 * 召回统计不归记录管，留现在的，已经是这个样子时写路径什么都不写（继续还原跳过已到目标的）。
 */
function withKept(base: MemoryRecord, current: MemoryRecord, isRecallKept: boolean): MemoryRecord {
  const { locked: _locked, lockedUntil: _until, recall: _recall, recallCount: _count, lastRecalledAt: _last, ...rest } = base
  return {
    ...rest,
    ...(current.locked !== undefined ? { locked: current.locked } : {}),
    ...(current.lockedUntil !== undefined ? { lockedUntil: current.lockedUntil } : {}),
    ...((isRecallKept ? current.recall : base.recall) !== undefined ? { recall: isRecallKept ? current.recall : base.recall } : {}),
    recallCount: current.recallCount,
    lastRecalledAt: current.lastRecalledAt,
  } as MemoryRecord
}

/** 注入档位留不留现值：梦境没调过它的档位（mine 里没有改 recall 的回执），或梦境调过之后又被改过。mine 是梦境对这条的回执，按先后排。 */
function isRecallKeptOf(mine: readonly ChangeReceipt[], current: MemoryRecord): boolean {
  const lastRecall = mine.filter(c => c.fields.includes('recall')).at(-1)
  return lastRecall === undefined || fieldDigest(current, 'recall') !== lastRecall.after.recall
}

/**
 * 梦境动过之后内容又被改过、提交标记却还是梦境那一次的（用编辑器直接改文件不动 frontmatter 里的提交标记）：逐个内容字段，
 * 拿此刻的摘要和梦境做完时它该有的摘要比，梦境改过这个字段的取它对这个字段最后一条回执记下的，没改过的取改之前的那一版（base：运行前包里的、改前快照里的）。
 * mine 是梦境对这条的回执，按先后排。
 */
function isContentChangedAfter(mine: readonly ChangeReceipt[], base: MemoryRecord, current: MemoryRecord): boolean {
  return CONTENT_PATCH_FIELDS.some((field) => {
    const written = mine.filter(c => c.fields.includes(field)).at(-1)?.after[field]
    return fieldDigest(current, field) !== (written ?? fieldDigest(base, field))
  })
}

/** 撤回会改回的那部分（见 withKept：整条记录去掉锁、注入档位、召回统计，更新时刻也不算）的摘要，键按名字排序。 */
function contentDigest(record: MemoryRecord): string {
  const { locked: _locked, lockedUntil: _until, recall: _recall, recallCount: _count, lastRecalledAt: _last, updatedAt: _updated, ...rest } = record
  return sha1(Object.keys(rest).sort().map(key => [key, rest[key as keyof typeof rest]]))
}

/** 一个范围的快照目录名：范围键的 sha1（同梦境侧表的取法）。 */
function dirNameOf(key: string): string {
  return createHash('sha1').update(key).digest('hex')
}

/** 目录还没有：当成空的，别的错误照旧抛出。 */
function noDir(err: unknown): string[] {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  return []
}

/** 清包时列目录：目录不存在是空的；目录项还在、却是断掉的链接的，照列不出抛错。 */
async function namesIn(dir: string): Promise<string[]> {
  try {
    return await readdir(dir)
  } catch (err) {
    if (await lstat(dir).then(() => true, noFile)) throw err
    return noDir(err)
  }
}

/** 文件不在：当成没有，别的错误照旧抛出。 */
function noFile(err: unknown): undefined {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  return undefined
}

interface ChainNote { chainId: string; note: DreamSnapshotNote }
/** 读不出的说明：路径和读的时候抛的错。 */
interface BrokenNote { path: string; error: unknown }

/** 条目上有没有回执（记忆改动、索引操作、补回的历史版本）。 */
function hasReceipts(e: PendingDecision): boolean {
  return (e.changes?.length ?? 0) > 0 || (e.indexRun?.receipts.length ?? 0) > 0 || (e.recoveredVersions?.length ?? 0) > 0
}

/** 包里的主题索引里这条在哪个主题（「未整理」也算）和那一页的成员顺序。 */
function topicIn(index: ReturnType<typeof readIndex> | undefined, id: string): { topic: string; order: string[] } | undefined {
  if (index === undefined) return undefined
  const topic = index.topics.find(t => t.memberIds.includes(id))
  if (topic !== undefined) return { topic: topic.name, order: [...topic.memberIds] }
  return index.unsorted.includes(id) ? { topic: UNSORTED_TITLE, order: [...index.unsorted] } : undefined
}

/** 一个范围在文件里的位置：历史版本按它解析、写回。 */
function locOf(scope: Scope): FileLocation {
  return scope.kind === 'global' ? { scope: 'global' } : { scope: 'workspace', workspacePath: scope.workspacePath }
}

/** 一个历史版本在范围里的位置键：所在目录名和版本 id。按目录换历史版本时按它判哪些留下。 */
function placeKey(dirName: string, versionId: string): string {
  return `${dirName}\n${versionId}`
}

/**
 * 完整还原比历史版本时一批同时读几条记忆的版本文件：每条几个版本文件，一批一千多个读同时在途，够填满 libuv 的读线程；
 * 不一次全发，免得 1 万条、5 万个版本的字节同时攒在内存里。
 */
const HISTORY_READ_BATCH = 256

/** 两组比对键是不是同一组（不论先后）。 */
function sameKeys(a: string[], b: string[]): boolean {
  return a.sort().join('\n') === b.sort().join('\n')
}

/** 一个历史版本按原样字节的比对键：所在目录名、版本 id、版本文件字节的摘要。完整还原先按它判这条的历史版本和包里的是不是一样。 */
function bytesKey(dirName: string, versionId: string, data: Buffer): string {
  return `${placeKey(dirName, versionId)}\n${createHash('sha1').update(data).digest('hex')}`
}

/** 一个历史版本按解析结果的比对键：所在目录名、版本 id、整版内容的摘要。字节对不上时按它再比。 */
function versionKey(dirName: string, version: { versionId: string }): string {
  return `${placeKey(dirName, version.versionId)}\n${createHash('sha1').update(JSON.stringify(version)).digest('hex')}`
}

/** 账本里这个范围已结清的梦境运行。 */
function runsIn(scope: Scope, entries: readonly PendingDecision[]): PendingDecision[] {
  const label = ledgerLabel(scope)
  return entries.filter(e => kindOf(e) === 'brewing-dreams-run' && e.workspaces?.[0] === label && e.settled !== undefined)
}

/**
 * 还原之后这个范围的梦境又开始过新的一串：梦境记录里最近一次做完或没做完的运行在还原完成之后开始。还原时这个范围没有没做完的运行，
 * 所以这之后开始的运行都是新的一串。
 */
export function isRestoreSuperseded(dreams: ScopeDreams, completedAt: number): boolean {
  return Math.max(dreams?.completed?.startedAt ?? -Infinity, dreams?.unfinished?.startedAt ?? -Infinity) > completedAt
}

/** 记忆文件所在的那一层：历史版本跟着它放。 */
function layerOfFound(found: { dir: string; record: MemoryRecord }): HistoryLayer {
  const { scope, workspacePath } = found.record
  return { dir: found.dir, loc: scope === 'workspace' && workspacePath !== undefined ? { scope, workspacePath } : { scope: 'global' } }
}

export class DreamSnapshots {
  private readonly opts: DreamSnapshotsOptions

  constructor(opts: DreamSnapshotsOptions) {
    this.opts = opts
  }

  /** 一个范围的快照目录：目录名是范围键的 sha1（同梦境侧表的取法）。 */
  private dirOf(scope: Scope): string {
    return join(this.opts.dir, dirNameOf(scopeKey(scope)))
  }

  /**
   * 一次运行开始（在记开始的同一个写入段里调用）：返回这次运行所在那一串的 id（第一个运行 id），没有说明的串返回 undefined。
   * chainId 是梦境记录里这一串的 id（dreams-records 的 chainIdOf）：等于这次的运行 id 就是新的一串，开关开着时写下说明（还没拍包）；
   * 不等就是续跑，直接读 `<chainId>.json`，在里面追加这次的运行 id。这一串没有说明（开串时开关关着）、或上一版的记录没有串 id 时不补，
   * 这一串没有包。只有这一串的说明读不出才抛错（这次不跑），别的串的说明不读。
   */
  async begin(scope: Scope, chainId: string | undefined, runId: string): Promise<string | undefined> {
    if (chainId === undefined) return undefined
    if (chainId === runId) {
      if (!this.opts.isEnabled()) return undefined
      await this.writeNote(scope, runId, { formatVersion: DREAM_SNAPSHOT_FORMAT_VERSION, scopeKey: scopeKey(scope), runIds: [runId] })
      return runId
    }
    const note = await this.readNote(this.dirOf(scope), chainId)
    if (note === undefined) return undefined
    await this.writeNote(scope, chainId, { ...note, runIds: [...note.runIds, runId] })
    return chainId
  }

  /** 这一串还没拍过（说明里没有 takenAt：开串之后第一次拍时读不全停下了，或者还没走到拍包那一步）。拍过之后包被清掉不算没拍过。 */
  async needsPack(scope: Scope, chainId: string): Promise<boolean> {
    const note = await this.readNote(this.dirOf(scope), chainId)
    return note !== undefined && note.takenAt === undefined
  }

  /**
   * 给这一串拍包：先清这个范围过期的和超出份数的运行前包，再拍（锁外复制、锁内复核，写成后改名到位），说明里补上拍的时刻和条数。
   * 调用方先确认这个范围的记忆读得全；四样里有列得出、读不出的文件（失效的符号链接、没有权限），或进包的记忆文件解析不了时抛错，不留包。
   */
  async take(scope: Scope, chainId: string): Promise<void> {
    const dir = this.dirOf(scope)
    await mkdir(dir, { recursive: true })
    await this.inSection(async () => this.pruneDir(dir, (await this.notesIn(dir)).notes, this.opts.now(), PRE_RUN_PACKS_MAX - 1))
    const { count } = await this.opts.store.packScope(scope, join(dir, `${chainId}.tgz`))
    // 拍的时刻取包写成这一刻（锁内复核之后）
    const takenAt = this.opts.now()
    await this.inSection(async () => {
      const note = await this.readNote(dir, chainId)
      if (note === undefined) throw new Error(`运行前快照的说明不见了：${join(dir, `${chainId}.json`)}`)
      await this.writeNote(scope, chainId, { ...note, takenAt, count })
    })
  }

  /**
   * 一串做完：这一串的批次条目上没有任何回执（记忆改动、索引操作、补回的历史版本都没有）就删掉包，不占份数；说明留着（运行记录按它合成一项）。
   * 账本读不全时不删：读不出的那条可能正是带回执的。说明已经被清扫删掉（包早已过期）时什么都不做。
   */
  async finish(scope: Scope, chainId: string): Promise<void> {
    const note = await this.readNote(this.dirOf(scope), chainId)
    if (note === undefined) return
    const listing = await this.opts.decisions.listSettledChecked()
    if (!listing.isComplete) return
    const runIds = new Set(note.runIds)
    if (!listing.entries.some(e => runIds.has(e.id) && hasReceipts(e))) await this.removeFile(join(this.dirOf(scope), `${chainId}.tgz`))
  }

  /**
   * 会话冻结时的清扫，各个范围（含梦境关掉的）都做：清崩溃留下的临时文件（各范围目录在同一个写入段里，按遗弃判定）；过了保留期的运行前包删掉（只按天数，不按份数）；
   * 包已经不在、这一串每个运行的批次条目都已不在账本里或过了撤销期的说明删掉；做完的还原过了保留期（按开始的时刻算），还原前包和还原记录删掉；
   * 没有还原记录的还原前包，修改时刻过了保留期也删掉。
   * 读不出的说明跳过并告警，不删，别的照常清。
   */
  async sweep(now: number): Promise<void> {
    const names = await readdir(this.opts.dir).catch(noDir)
    if (names.length === 0) return
    await this.opts.store.clearAbandonedTmp(names.map(name => join(this.opts.dir, name)), now)
    const ledger = await this.opts.decisions.listAllChecked()
    // 一个范围目录的判定和删除在同一个写入段里：读到的说明、还原记录和删的时候是同一个样子，删不到刚拍上、刚写上的
    for (const name of names) await this.inSection(() => this.sweepDir(join(this.opts.dir, name), now, ledger))
  }

  /** 清扫一个范围目录（见 sweep），调用方在写入段里调用。 */
  private async sweepDir(dir: string, now: number, ledger: CheckedLedger): Promise<void> {
    const { notes, broken } = await this.notesIn(dir)
    this.warnBroken(broken)
    // 做到一半的还原引用的串包不删：「继续还原」还要按它写回。还原记录读不出时不知道引用了哪些，这个范围的包这次不清，别的范围照常
    let record: RestoreRecord | undefined
    try {
      record = await this.readRecordIn(dir)
    } catch (error) {
      this.opts.log.warn(`[plastic-memory] 还原记录读不出，这个范围的运行前包这次不清：${logLine(join(dir, RESTORE_FILE))}`, errorLogLine(error))
      return
    }
    if (record?.state === 'completed' && record.startedAt + this.opts.retentionMs() < now) {
      await rm(join(dir, RESTORE_FILE), { force: true })
      await rm(join(dir, RESTORE_PACK_FILE), { force: true })
    }
    // 没有还原记录的还原前包（拍完包、写记录之前进程没了）：修改时刻过了保留期就删
    if (record === undefined) {
      const packed = await stat(join(dir, RESTORE_PACK_FILE)).catch(noFile)
      if (packed !== undefined && packed.mtimeMs + this.opts.retentionMs() < now) await rm(join(dir, RESTORE_PACK_FILE), { force: true })
    }
    await this.pruneDir(dir, notes, now, Infinity, new Set(record?.state === 'running' ? record.chains : []))
    if (ledger.isComplete) await this.dropNotes(dir, notes, now, new Map(ledger.entries.map(e => [e.id, e])))
  }

  /**
   * 有快照目录的各个范围（彻底删除之后按它们找要清的包）。范围取自目录里的说明，没有说得出的说明时取还原记录：
   * 运行前包总和它那一串的说明在一起（说明在包删掉之后才清），还原前包总和还原记录在一起。读不出的说明跳过并告警，同 runChains；
   * 认不出范围的目录（列不出、还原记录读不出又没有说明）这次不清，告警，别的范围照常；里面有快照包、或看不到有没有的列在 unknown。
   * known 是调用方本来就要清的范围，它们的目录不列进 unknown。
   */
  async packScopes(known: readonly Scope[] = []): Promise<{ scopes: Scope[]; unknown: string[] }> {
    const scopes: Scope[] = []
    const unknown: string[] = []
    const knownNames = new Set(known.map(scope => dirNameOf(scopeKey(scope))))
    for (const name of await namesIn(this.opts.dir)) {
      const dir = join(this.opts.dir, name)
      const isUnknown = SCOPE_DIR_RE.test(name) && !knownNames.has(name)
      try {
        const key = (await this.notesOfDir(dir))[0]?.note.scopeKey ?? (await this.readRecordIn(dir))?.scopeKey
        if (key !== undefined) scopes.push(scopeOfLedger(key))
        else if (isUnknown && (await namesIn(dir)).some(isPackName)) unknown.push(dir)
      } catch (error) {
        if (isUnknown) unknown.push(dir)
        this.opts.log.warn(`[plastic-memory] 认不出这个快照目录属于哪个范围，里面的快照包这次不清：${logLine(dir)}`, errorLogLine(error))
      }
    }
    return { scopes, unknown }
  }

  /**
   * 彻底删除、密钥硬删之后，从这个范围的各份运行前包和还原前包里去掉这几条记忆的原文（记忆文件、历史版本、主题页里的成员行），
   * 一份一份串行流式重写（见 RestoreStore.purgePack）；格式坏了的包删掉。读包、写临时文件在段外：重写几份大包要好几秒，不拖住别的写入；
   * 换上新包、删包在写入段里，先核对包没变。正在读包的还原（继续还原、回到还原前、撤回）读的仍是改名之前的那份文件。
   * 每份包各自接住：一份清不成（没有权限、磁盘出错、写不进临时文件）告警，接着清下一份。
   * 各份包清完再清同一范围的还原记录（见 purgeRecord）：它存着还原做完那一刻的主题页（成员行里有名称和摘要）和要挂回的卡（发现描述可能引用它）。
   * 返回没清成的文件：包括留着分不清是不是这几条的条目的包，读得出的照常清掉。目录列不出时抛错。
   */
  async purge(scope: Scope, ids: ReadonlySet<string>): Promise<string[]> {
    const dir = this.dirOf(scope)
    const left: string[] = []
    for (const name of (await namesIn(dir)).filter(isPackName).sort()) {
      const path = join(dir, name)
      try {
        const { isComplete } = await this.opts.store.purgePack(scope, path, ids)
        if (isComplete) continue
        left.push(path)
        this.opts.log.warn(`[plastic-memory] 彻底删除已经做完，这份快照包里有解析不了的文件，分不清是不是要删的，原样留着：${logLine(path)}`)
      } catch (error) {
        left.push(path)
        this.opts.log.warn(`[plastic-memory] 彻底删除已经做完，这份快照包里的原文这次没清成：${logLine(path)}`, errorLogLine(error))
      }
    }
    try {
      await this.inSection(() => this.purgeRecord(dir, ids))
    } catch (error) {
      left.push(join(dir, RESTORE_FILE))
      this.opts.log.warn(`[plastic-memory] 彻底删除已经做完，还原记录里的原文这次没清成：${logLine(join(dir, RESTORE_FILE))}`, errorLogLine(error))
    }
    return left
  }

  /** 这个范围里还有这几条记忆原文的包和还原记录（口径同 purge 会清的），读不出、分不清的也算；只看不清。给分不清那里的同 id 是谁的、所以不清的范围用。 */
  async packsWith(scope: Scope, ids: ReadonlySet<string>): Promise<string[]> {
    const dir = this.dirOf(scope)
    const found: string[] = []
    for (const name of (await namesIn(dir)).filter(isPackName).sort()) {
      const path = join(dir, name)
      if (await this.opts.store.packHolds(scope, path, ids).catch(() => true)) found.push(path)
    }
    const isInRecord = await this.readRecordIn(dir).then(record => record !== undefined && withoutMemories(record, ids) !== undefined, () => true)
    if (isInRecord) found.push(join(dir, RESTORE_FILE))
    return found
  }

  /**
   * 从一个范围的还原记录里去掉这几条的原文（见 withoutMemories）。撤回时它们已经不在，三方比对和挂卡都不受影响。
   * 没有还原记录、没有可去的时什么都不写。调用方在写入段里调用。
   */
  private async purgeRecord(dir: string, ids: ReadonlySet<string>): Promise<void> {
    const record = await this.readRecordIn(dir)
    const next = record && withoutMemories(record, ids)
    if (next === undefined) return
    await this.opts.atomicWrite(join(dir, RESTORE_FILE), `${JSON.stringify(next)}\n`)
  }

  /**
   * 运行记录各次运行所在的串、那一串的还原时刻和还原时写下的意见原文：运行 id → { 串 id, restoredAt, restoreNote }。说明的范围键和目录名对不上的不认，读不出的跳过并告警。
   * 稿能不能采纳、报告的「已还原」都按它：还原完成后各串的说明上有 restoredAt。连带还原到的、没有说明的运行（所选那一串说明上的 cascadedRunIds）
   * 自成一串（串 id 就是运行 id），restoredAt 同所选那一串。
   */
  async runChains(): Promise<Map<string, { chain: string; restoredAt?: number; restoreNote?: string }>> {
    const out = new Map<string, { chain: string; restoredAt?: number; restoreNote?: string }>()
    for (const name of await readdir(this.opts.dir).catch(noDir)) {
      for (const { chainId, note } of await this.notesOfDir(join(this.opts.dir, name))) {
        for (const runId of note.runIds) {
          out.set(runId, {
            chain: chainId, ...(note.restoredAt !== undefined ? { restoredAt: note.restoredAt } : {}), ...(note.restoreNote !== undefined ? { restoreNote: note.restoreNote } : {}),
          })
        }
        if (note.restoredAt === undefined) continue
        for (const runId of note.cascadedRunIds ?? []) out.set(runId, { chain: runId, restoredAt: note.restoredAt })
      }
    }
    return out
  }

  /** 这次运行所在的那一串已还原：稿的采纳判定用它。 */
  async isRunRestored(runId: string): Promise<boolean> {
    return (await this.runChains()).get(runId)?.restoredAt !== undefined
  }

  /** 这个范围下次运行的注意事项（还原时用户写下的意见原文）；没有时为空。读不出、对不上格式的照旧抛出。不看开关。 */
  async nextRunNote(scope: Scope): Promise<string | undefined> {
    return (await this.readNextRunNote(this.dirOf(scope)))?.text
  }

  /** 这一串以做完收尾：注意事项用掉了，删掉。 */
  spendNextRunNote(scope: Scope): Promise<void> {
    return this.removeFile(join(this.dirOf(scope), NEXT_RUN_NOTE_FILE))
  }

  /**
   * 这个范围此刻能出还原入口的串（调用方另外确认范围里没有没做完的运行）。账本读不全时一串都没有：读不出的那条可能正是之后留下回执的运行。
   * 每一串单独按入口条件判：包在有效期内（按拍的时刻加保留期）且文件还在（份数超了、一并还原时被删掉的不算）、批次条目还在、没有 restoredAt、
   * 开关开着、这一串和要一并还原的之后各串的说明版本都认得（见 planRestore）。entries 是账本里已结清的条目。
   */
  async restorableChains(scope: Scope, listing: CheckedLedger): Promise<Set<string>> {
    const out = new Set<string>()
    if (!this.opts.isEnabled() || !listing.isComplete) return out
    const runs = runsIn(scope, listing.entries)
    const now = this.opts.now()
    const dir = this.dirOf(scope)
    const files = new Set(await readdir(dir).catch(noDir))
    const { notes, broken } = await this.notesIn(dir)
    this.warnBroken(broken)
    const newerRunIds = new Set(notes.filter(n => isNewerFormat(n.note.formatVersion)).flatMap(n => n.note.runIds))
    if (newerRunIds.size > 0) this.opts.log.warn(`[plastic-memory] ${NEWER_SNAPSHOT}（${logLine(dir)}）`)
    for (const b of broken) if (b.error instanceof NewerSnapshotNoteError) newerRunIds.add(basename(b.path, '.json'))
    for (const { chainId, note } of notes) {
      if (newerRunIds.has(chainId) || note.takenAt === undefined || note.restoredAt !== undefined) continue
      if (note.takenAt + this.opts.retentionMs() < now || !files.has(`${chainId}.tgz`)) continue
      if (!runs.some(e => note.runIds.includes(e.id))) continue
      // 还原较早的一串也会改写之后各串的说明、删掉它们的包。
      if (newerRunIds.size > 0 && this.cascadeOf(scope, notes, note, listing.entries).entries.some(e => newerRunIds.has(e.id))) continue
      out.add(chainId)
    }
    return out
  }

  /** 这个范围有没有做到一半的还原或撤回（还原记录是进行中或撤回中）：有就不能再还原，梦境也不运行。不看开关。 */
  async isRestoring(scope: Scope): Promise<boolean> {
    const state = (await this.readRecord(scope))?.state
    return state === 'running' || state === 'undoing'
  }

  /** 这个范围做到一半的撤回开始的时刻（界面的「上次撤回没做完」）；没有时为空。 */
  async interruptedUndo(scope: Scope): Promise<{ startedAt: number } | undefined> {
    const record = await this.readRecord(scope)
    return record?.state === 'undoing' && record.undoStartedAt !== undefined ? { startedAt: record.undoStartedAt } : undefined
  }

  /** 这个范围做到一半的还原开始的时刻（界面的「上次还原没做完」）和它是不是在回到还原前；没有时为空。 */
  async interruptedRestore(scope: Scope): Promise<{ startedAt: number; isRollingBack?: true } | undefined> {
    const record = await this.readRecord(scope)
    if (record?.state !== 'running') return undefined
    return { startedAt: record.startedAt, ...(record.rollbackStartedAt !== undefined ? { isRollingBack: true as const } : {}) }
  }

  /**
   * 这个范围此刻的「撤回这次还原」：还原做完了、还原前包还在、没过保留期（按还原开始的时刻算）时有，不看开关、不看批次条目还在不在。
   * dreams 是这个范围的梦境记录：还原之后梦境又开始过新的一串时 isSuperseded（入口换成一句说明，命令回 stale）。
   */
  async undoableRestore(scope: Scope, dreams: ScopeDreams): Promise<RestoreUndo | undefined> {
    const record = await this.readRecord(scope)
    if (record?.state !== 'completed' || record.completedAt === undefined) return undefined
    if (record.startedAt + this.opts.retentionMs() < this.opts.now()) return undefined
    if (!(await readdir(this.dirOf(scope)).catch(noDir)).includes(RESTORE_PACK_FILE)) return undefined
    return { chain: record.chains[0]!, restoredAt: record.completedAt, ...(isRestoreSuperseded(dreams, record.completedAt) ? { isSuperseded: true as const } : {}) }
  }

  /**
   * 还原一串的清单（确认框的预览和真正还原用同一套规划）。还原更早的一串时，之后各串（没还原过的）一并还原：它们的回执一并算进来，
   * 都按所选那一串的包定目标。这一串此刻不能还原时返回 undefined；有记忆或改前快照读不出时抛错，不当成已经没有。
   * - default：这几串梦境自动操作的回执（用户采纳稿的不算）涉及的记忆，每条按现在的样子和包定目标；主题整理回执、补回的历史版本、梦境操作的 id 一并记下。
   * - full：这个范围现在的和包里的全部记忆，见 planFull。
   */
  async planRestore(scope: Scope, chainId: string, deps: RestoreDeps, option: RestoreOption = 'default'): Promise<RestorePlan | undefined> {
    const listing = await deps.decisions.listSettledChecked()
    if (!listing.isComplete) throw new Error('待处理和运行记录读不全，这次不还原')
    if (!(await this.restorableChains(scope, listing)).has(chainId)) return undefined
    const notes = await this.notesOf(scope)
    const note = notes.find(n => n.chainId === chainId)!.note
    const { entries, chains, cascadedRunIds, laterRuns } = this.cascadeOf(scope, notes, note, listing.entries)
    const auto = entries.flatMap(e => { const adopted = adoptedOpsOf(e); return (e.changes ?? []).filter(c => !adopted.has(c.op)) })
    const recovered = entries.flatMap(e => { const adopted = adoptedOpsOf(e); return (e.recoveredVersions ?? []).filter(r => !adopted.has(r.op)) })
    // 处理矛盾的结果里记了发现描述和成员顺序的才挂得回去：升级前的运行没有这两样，不挂
    const findings = entries.flatMap(e => (e.dreamsResults ?? []).flatMap(r => (r.summary === undefined || r.memoryIds === undefined ? []
      : [{ kind: r.fromKind, summary: r.summary, memoryIds: r.memoryIds }])))
    const packPath = join(this.dirOf(scope), `${chainId}.tgz`)
    const items = option === 'full' ? await this.planFull(scope, note, packPath, auto) : await this.planDefault(scope, note, packPath, auto, deps)
    return {
      formatVersion: DREAM_SNAPSHOT_FORMAT_VERSION, scopeKey: scopeKey(scope), option, chains, ...(cascadedRunIds.length > 0 ? { cascadedRunIds } : {}), items,
      dreamOps: [...new Set(auto.map(c => c.op))],
      indexUndo: entries.flatMap(e => (e.indexRun?.receipts ?? []).map(r => ({ entryId: e.id, op: r.op }))),
      recovered: recovered.map(r => ({ memoryId: r.memoryId, op: r.op })),
      ...(findings.length > 0 ? { findings } : {}),
      laterRuns,
    }
  }

  /**
   * 还原一串时一并处理的运行：这一串的，和之后在这个范围结清的、所在的串没还原过的运行，按结清的先后排。chains 是所选那一串加上之后各串里有说明的串；
   * cascadedRunIds 是之后没有说明的那几次运行；laterRuns 是之后几次运行（同一串的算一次，没有说明的运行各算一次）。
   */
  private cascadeOf(scope: Scope, notes: readonly ChainNote[], note: DreamSnapshotNote, entries: readonly PendingDecision[]): { entries: PendingDecision[]; chains: string[]; cascadedRunIds: string[]; laterRuns: number } {
    const restored = new Set(notes.filter(n => n.note.restoredAt !== undefined).flatMap(n => [...n.note.runIds, ...n.note.cascadedRunIds ?? []]))
    const chainOf = new Map(notes.flatMap(n => n.note.runIds.map(id => [id, n.chainId] as const)))
    const runs = runsIn(scope, entries)
    const own = runs.filter(e => note.runIds.includes(e.id))
    const last = Math.max(...own.map(e => e.settled!.at))
    const later = runs.filter(e => !note.runIds.includes(e.id) && !restored.has(e.id) && e.settled!.at > last)
    const groups = [...new Set(later.sort((a, b) => a.settled!.at - b.settled!.at).map(e => chainOf.get(e.id) ?? e.id))]
    return {
      entries: [...own, ...later].sort((a, b) => a.settled!.at - b.settled!.at),
      chains: [note.runIds[0]!, ...groups.filter(g => notes.some(n => n.chainId === g))],
      cascadedRunIds: groups.filter(g => !notes.some(n => n.chainId === g)),
      laterRuns: groups.length,
    }
  }

  /** 默认还原的清单：auto（按先后排）涉及的记忆，每条按现在的样子和运行前包定目标。 */
  private async planDefault(scope: Scope, note: DreamSnapshotNote, packPath: string, auto: readonly ChangeReceipt[], deps: RestoreDeps): Promise<RestoreItem[]> {
    // 写回清单只按改动回执定；只补回了历史版本的记忆内容没被梦境改过，只按回执拿掉那一版（见 applyRestore）
    const ids = [...new Set(auto.map(c => c.memoryId))]
    const { store } = this.opts
    const pack = await store.readScopePack(scope, packPath, new Set(ids))
    this.checkPackFormat(pack, packPath)
    const packIndex = pack.index === undefined ? undefined : readIndex(pack.index)
    const items: RestoreItem[] = []
    for (const id of ids) {
      const mine = auto.filter(c => c.memoryId === id)
      const last = mine.at(-1)!
      const found = await this.find(scope, id, STOPPED.plan)
      if (found === undefined) {
        // 不凭包重建：这个范围里没有实体的一律跳过
        items.push({ memoryId: id, action: 'skip', skip: (await store.copiesOf(id)).length > 0 ? 'moved' : 'gone' })
        continue
      }
      const current = store.recordAt(found)
      const packed = pack.records.get(id)?.record
      if (packed === undefined && mine.some(c => c.kind === 'create')) {
        if (current.status === 'active') items.push({ memoryId: id, action: 'recently-deleted' })
        continue
      }
      // 包里没有、运行之前就有的：从别的范围移进来的，不动
      if (packed === undefined && current.createdAt <= note.takenAt!) continue
      // 梦境删的：梦境对它的最后一条回执是删除，现在的删除时刻就是那条写下的；其余已删的是之后被人删的
      const isDreamDeleted = last.kind === 'forget' && last.deletedAt === current.deletedAt
      if (current.status === 'deleted' && !isDreamDeleted) {
        items.push({ memoryId: id, action: 'skip', skip: 'user-deleted' })
        continue
      }
      const keptOf = (base: MemoryRecord) => ({
        ...(isRecallKeptOf(mine, current) ? { isRecallKept: true as const } : {}),
        ...(found.writeOp !== last.op || isContentChangedAfter(mine, base, current) ? { isChangedAfter: true as const } : {}),
      })
      if (packed !== undefined) {
        const topic = packed.status === 'active' && current.status === 'deleted' ? topicIn(packIndex, id) : undefined
        items.push({ memoryId: id, action: 'pack', ...keptOf(packed), ...(topic !== undefined ? { place: topic } : {}) })
        continue
      }
      // 运行之后新存、被梦境动过的：回到第一次被梦境动之前
      const first = mine[0]!
      const before = first.snapshotId === undefined ? undefined : await this.beforeOp(deps, first.snapshotId, id, STOPPED.plan)
      items.push(before === undefined ? { memoryId: id, action: 'skip', skip: 'no-snapshot' } : { memoryId: id, action: 'before-op', snapshotId: first.snapshotId!, ...keptOf(before) })
    }
    return items
  }

  /**
   * 完整还原的清单：流式读一遍包，和这个范围现在的全部记忆（含最近删除）逐条比。
   * - 包里有、现在在这个范围里：写回包里的样子之后和现在不一样（记录或历史版本）的才进清单（pack），一样的不动；
   * - 包里有、在用，现在这个范围里没有：跳过并列出（换了范围 moved，哪里都没有 gone）；包里就已删的不列；
   * - 包里没有、现在在用：梦境新建的、拍包之后新存的移进最近删除；拍包之前就有的（移进来的）不动，列出（moved-in）。
   * 写回的记录同默认还原：锁留现在的，注入档位在梦境之后又被改过时留现在的。
   * 历史版本先按版本文件原样的字节比（不解析），字节对不上的那几条再按解析结果比：只是格式不同、内容一样的不算改过。
   */
  private async planFull(scope: Scope, note: DreamSnapshotNote, packPath: string, auto: readonly ChangeReceipt[]): Promise<RestoreItem[]> {
    const { store } = this.opts
    const read = await store.readRaw(scope, { includeArchive: true })
    const unread = store.unreadPlaces(read)
    if (unread.length > 0) throw unreadError(unread, STOPPED.plan)
    const current = new Map(read.records.map(l => [l.record.id, l.record]))
    const created = new Set(auto.filter(c => c.kind === 'create').map(c => c.memoryId))
    // 包里的每条：在包里时在不在用、写回后和现在一样不一样（只有现在也在这个范围里的才比）、档位留不留现值
    const packed = new Map<string, { isActive: boolean; isSame?: boolean; isRecallKept?: true }>()
    const packHistory = new Map<string, string[]>()
    let memoryCount = 0
    let foreignCount = 0
    for await (const entry of store.packEntries(scope, packPath)) {
      if (entry.kind === 'foreign') foreignCount++
      else if (entry.kind === 'record') {
        memoryCount++
        const { record } = entry
        const now = current.get(record.id)
        if (now === undefined) {
          packed.set(record.id, { isActive: record.status === 'active' })
          continue
        }
        const isRecallKept = isRecallKeptOf(auto.filter(c => c.memoryId === record.id), now)
        packed.set(record.id, { isActive: record.status === 'active', isSame: isSameRecord(withKept(record, now, isRecallKept), now), ...(isRecallKept ? { isRecallKept: true as const } : {}) })
      } else if (entry.kind === 'history' && current.has(entry.memoryId)) {
        packHistory.set(entry.memoryId, [...(packHistory.get(entry.memoryId) ?? []), bytesKey(entry.dirName, entry.versionId, entry.data)])
      }
    }
    this.checkPackFormat({ memoryCount, foreignCount }, packPath)
    const dirs = await store.scopeDirs(scope)
    const loc = locOf(scope)
    const items: RestoreItem[] = []
    // 记录写回后和现在一样的，再比历史版本；字节对不上的之后解析了再比
    const same: Array<[string, { isRecallKept?: true }]> = []
    const unsure = new Map<string, { isRecallKept?: true }>()
    for (const [id, p] of packed) {
      if (!current.has(id)) {
        if (p.isActive) items.push({ memoryId: id, action: 'skip', skip: (await store.copiesOf(id)).length > 0 ? 'moved' : 'gone' })
        continue
      }
      const kept = p.isRecallKept === true ? { isRecallKept: true as const } : {}
      if (p.isSame !== true) {
        items.push({ memoryId: id, action: 'pack', ...kept })
        continue
      }
      same.push([id, kept])
    }
    // 历史版本先按原样的字节比：字节一样就是同一版；不一样的（如版本文件被手改过格式）再解析了比。一批几百条一起读，省等磁盘的时间
    for (let i = 0; i < same.length; i += HISTORY_READ_BATCH) {
      const batch = same.slice(i, i + HISTORY_READ_BATCH)
      const differs = await Promise.all(batch.map(async ([id]) => {
        const now = (await Promise.all(dirs.map(async dir => (await store.history.versionFiles({ dir }, id)).map(v => bytesKey(basename(dir), v.versionId, v.data))))).flat()
        return !sameKeys(now, [...(packHistory.get(id) ?? [])])
      }))
      batch.forEach(([id, kept], j) => { if (differs[j]) unsure.set(id, kept) })
    }
    if (unsure.size > 0) {
      const pack = await store.readScopePack(scope, packPath, new Set(unsure.keys()))
      for (const [id, kept] of unsure) {
        const now: string[] = []
        for (const dir of dirs) now.push(...(await store.history.list({ dir, loc }, id)).versions.map(v => versionKey(basename(dir), v)))
        const then = (pack.history.get(id) ?? []).map(v => versionKey(v.dirName, v.version))
        if (!sameKeys(now, then)) items.push({ memoryId: id, action: 'pack', ...kept })
      }
    }
    for (const [id, record] of current) {
      if (packed.has(id) || record.status !== 'active') continue
      items.push(created.has(id) || record.createdAt > note.takenAt! ? { memoryId: id, action: 'recently-deleted' } : { memoryId: id, action: 'skip', skip: 'moved-in' })
    }
    return items
  }

  /**
   * 包里一条记忆都认不出、又有路径认不出所在记忆目录的条目：包的格式对不上（不是这一版拍的），照它还原会把梦境改过的都当成「从别处移进来的」放着不动。
   * 一条记忆都没有、路径都认得出的不算：拍的时候范围里就没有记忆，或者包里的记忆在彻底删除时都清掉了。
   */
  private checkPackFormat(pack: { memoryCount: number; foreignCount: number }, packPath: string): void {
    if (pack.memoryCount === 0 && pack.foreignCount > 0) throw new Error(`运行前包里认不出记忆，格式对不上：${packPath}`)
  }

  /**
   * 还原一串：清单算好后先给现状拍还原前包、写好还原记录（进行中），再按清单做。调用方已认领这个范围、确认读得全、没有做到一半的还原、没有梦境在跑或没做完。
   * unavailable：这一串此刻不能还原。signal 断了（认领被接手）在下一笔写之前抛出，还原记录留在进行中；途中有记忆或改前快照读不出时
   * 也抛错停下，记录留在进行中、各份包都不删，读得出之后能继续，也能回到还原前。
   * 新的还原前包拍成之后，删掉上一次做完的还原记录和换上新包在同一个写入段里，最后写新的记录：拍包失败时上一次的记录和包原样留着
   * （照样能撤回）；拍成之后中途停下时没有记录（上一次不能再撤回），不会出现旧记录配新包、撤回拿错包。
   * note 是用户这次写的意见原文（调用方已去掉首尾空白，空的不传）：记进还原记录，做完时写进所选那一串的说明和下次运行的注意事项。
   */
  async restore(scope: Scope, chainId: string, deps: RestoreDeps, signal?: AbortSignal, option: RestoreOption = 'default', note?: string): Promise<{ kind: 'unavailable' } | { kind: 'done'; record: RestoreRecord; laterRuns: number }> {
    const plan = await this.planRestore(scope, chainId, deps, option)
    if (plan === undefined) return { kind: 'unavailable' }
    const dir = this.dirOf(scope)
    // 认领在拍包期间被接手：不换包、不删上一次的记录（接手的一方可能正要用它们）
    await this.opts.store.packScope(scope, join(dir, RESTORE_PACK_FILE), async () => {
      signal?.throwIfAborted()
      await rm(join(dir, RESTORE_FILE), { force: true })
    })
    const { laterRuns, ...rest } = plan
    const record: RestoreRecord = { ...rest, ...(note !== undefined ? { note } : {}), startedAt: this.opts.now(), state: 'running' }
    signal?.throwIfAborted()
    await this.writeJson(scope, RESTORE_FILE, record)
    await this.applyRestore(scope, record, deps, signal)
    return { kind: 'done', record, laterRuns }
  }

  /** 「继续还原」：按进行中的还原记录接着做，已经是目标样子的跳过。没有进行中的还原时返回 false。 */
  async continueRestore(scope: Scope, deps: RestoreDeps, signal?: AbortSignal): Promise<boolean> {
    const was = await this.readRecord(scope)
    if (was?.state !== 'running') return false
    const { rollbackStartedAt, ...record } = was
    if (rollbackStartedAt !== undefined) await this.writeJson(scope, RESTORE_FILE, record)
    // 完整还原边读包边写：中断期间包坏了的话，报错之前吐出的条目已经写进去了。先把包读到底只做校验，坏了在写之前报错
    // （默认还原在第一笔写之前本来就整包读一遍；第一次执行的完整还原在规划时读过）
    if (record.option === 'full') for await (const _entry of this.opts.store.packEntries(scope, this.packPathOf(scope, record))) { /* 只校验 */ }
    await this.applyRestore(scope, record, deps, signal)
    return true
  }

  /** 「回到还原前」：做到一半的还原按还原前包退回（见 revert）。没有进行中的还原时返回 false。signal 同 restore。 */
  async rollbackRestore(scope: Scope, signal?: AbortSignal): Promise<boolean> {
    const was = await this.readRecord(scope)
    if (was?.state !== 'running') return false
    const record: RestoreRecord = { ...was, rollbackStartedAt: this.opts.now() }
    await this.writeJson(scope, RESTORE_FILE, record)
    await this.revert(scope, record, 'rollback', signal)
    return true
  }

  /** 撤回的确认框和结果的条数（见 RestoreUndoCounts）：还原之后又改过的按更新时刻晚于还原完成判。没有能撤回的还原时返回 undefined。 */
  async undoCounts(scope: Scope, dreams: ScopeDreams): Promise<RestoreUndoCounts | undefined> {
    const undo = await this.undoableRestore(scope, dreams)
    if (undo === undefined || undo.isSuperseded === true) return undefined
    return this.countUndo(scope, (await this.readRecord(scope))!)
  }

  private async countUndo(scope: Scope, record: RestoreRecord): Promise<RestoreUndoCounts> {
    const counts: RestoreUndoCounts = { restored: 0, changedAfter: 0 }
    for (const item of record.items) {
      if (item.action === 'skip') continue
      const current = await this.opts.store.get(item.memoryId, scope)
      if (current === undefined) continue
      counts.restored++
      // 只算撤回会改回的：锁、注入档位以外的部分和还原做完那一刻不一样了
      if (contentDigest(current) !== record.afterContents?.[item.memoryId]) counts.changedAfter++
    }
    for (const id of historyOnlyOf(record)) if (await this.opts.store.get(id, scope)) counts.historyOnly = (counts.historyOnly ?? 0) + 1
    return counts
  }

  /**
   * 「撤回这次还原」：只处理还原清单里的记忆，让它们回到还原前包里的样子（见 revert），清单外的（还原之后新存、新改的）不动；
   * 清掉各串的 restoredAt 和意见原文，删掉还原记录和还原前包。没有能撤回的还原（含还原之后梦境开始过新的一串）时返回 undefined。signal 同 restore。
   * 开始时先把记录标成撤回中（梦境见到就停下）；撤回中途停下的，再调一次接着做（「继续撤回」），已经回到还原前的跳过，返回开始撤回时的条数。
   * restoredAt 是确认框看到的那次还原完成的时刻：给了却和记录里的不一样（期间又还原过一次），不是要撤的那一次，返回 undefined，撤回中的也一样。
   */
  async undoRestore(scope: Scope, dreams: ScopeDreams, signal?: AbortSignal, restoredAt?: number): Promise<RestoreUndoCounts | undefined> {
    const was = await this.readRecord(scope)
    if (restoredAt !== undefined && was?.completedAt !== restoredAt) return undefined
    if (was?.state === 'undoing') {
      await this.revert(scope, was, 'undo', signal)
      // 开始撤回时算好的：这时再数，已经撤回去的几条会算成之后又改过
      return was.undoCounts
    }
    const counts = await this.undoCounts(scope, dreams)
    if (counts === undefined) return undefined
    const record = await this.updateRecord(scope, current => ({ ...current, state: 'undoing', undoStartedAt: this.opts.now(), undoCounts: counts }))
    await this.revert(scope, record, 'undo', signal)
    return counts
  }

  /**
   * 按还原前包把一次还原退回去（「回到还原前」和「撤回这次还原」共用）：清单里的记忆按还原前包放回（锁和锁的到期时间留现在的；此刻哪里都找不到的不重建），
   * 它们在包里的历史版本按目录写回去（完整还原的整个换回，多出来的删掉），补回历史版本被拿掉的那几条也写回去。
   * - rollback（做到一半的还原）：注入档位回到包里的；主题索引换回包里的，包的索引里没有、此刻在索引里的记忆（还原之后新存的）换完后放回原来的主题，
   *   那个主题在包的索引里没有时留在「未整理」。
   * - undo（做完的还原）：注入档位在还原之后又改过的留现值；主题索引按三方比对（见 undoTopicOps），只改回还原之后没人动过的。
   * 途中有记忆读不出时抛错停下：还原记录和还原前包留着，读得出之后接着做。
   * 最后收掉还原时重新挂出的卡（见 dropReraised），清掉各串的 restoredAt、意见原文和连带的运行，删掉这次还原写下的下次运行的注意事项（还没被用掉时），删掉还原记录和还原前包。
   */
  private async revert(scope: Scope, record: RestoreRecord, mode: 'rollback' | 'undo', signal: AbortSignal | undefined): Promise<void> {
    const { store } = this.opts
    const dir = this.dirOf(scope)
    const ids = record.items.filter(i => i.action !== 'skip').map(i => i.memoryId)
    const historyIds = [...new Set([...ids, ...record.recovered.map(r => r.memoryId)])]
    const before = await store.readScopePack(scope, join(dir, RESTORE_PACK_FILE), new Set(historyIds))
    const dirs = await store.scopeDirs(scope)
    const dirByName = new Map(dirs.map(d => [basename(d), d]))
    const loc = locOf(scope)
    const isGone = async (id: string) => (await this.find(scope, id, STOPPED[mode])) === undefined
    for (const id of ids) {
      // 之后彻底删除的不重建；包里已经没有的（彻底删除时清掉了）同样按找不到的跳过
      const packed = before.records.get(id)?.record
      if (packed === undefined || await isGone(id)) continue
      const after = record.afterRecalls?.[id]
      signal?.throwIfAborted()
      await this.writeBack(scope, { id, workspacePath: packed.workspacePath }, current => withKept(packed, current, after !== undefined && fieldDigest(current, 'recall') !== after), STOPPED[mode])
    }
    const replaced = new Set(record.option === 'full' ? ids : [])
    for (const id of historyIds) {
      // 包里没有这条的（跳过了）不动它的历史版本：包里它的版本也清掉了，按包换就会全删
      if ((ids.includes(id) && !before.records.has(id)) || await isGone(id)) continue
      const keep = new Set<string>()
      for (const { version, dirName } of before.history.get(id) ?? []) {
        // 历史版本跟着它在包里的目录写回；那个目录此刻已不属于这个范围（改了名）就没处可写
        const at = dirByName.get(dirName)
        if (at === undefined) continue
        signal?.throwIfAborted()
        await store.history.write({ dir: at, loc }, version)
        keep.add(placeKey(dirName, version.versionId))
      }
      if (replaced.has(id)) await this.dropOtherVersions(id, dirs, loc, keep, () => signal?.throwIfAborted())
    }
    if (mode === 'undo') {
      signal?.throwIfAborted()
      // 先维护：回到在用的记忆进「未整理」、回到不在用的离开索引，再按此刻的索引比
      await store.maintain(scope)
      const now = await store.readIndex(scope)
      if (before.index !== undefined && record.afterIndex !== undefined && now !== undefined) {
        const { ops, removePages } = undoTopicOps(readIndex(before.index), readIndex(record.afterIndex), readIndex(now), editedPages(record.afterIndex, now))
        for (const op of ops) {
          signal?.throwIfAborted()
          await store.applyIndexOp(scope, op, { maxTopics: Infinity, allowUnsorted: true })
        }
        if (removePages.size > 0) {
          signal?.throwIfAborted()
          await store.removeEmptyTopicPages(scope, removePages)
        }
      }
    } else if (before.index !== undefined) {
      const kept = await this.topicsOutside(scope, readIndex(before.index))
      signal?.throwIfAborted()
      await store.replaceIndex(scope, before.index)
      await store.maintain(scope)
      // 换回之后这几条在「未整理」（维护把索引里没有的放进去）；原主题在换回的索引里还有就归回去
      const names = new Set(readIndex(before.index).topics.map(t => t.name))
      for (const [topic, memoryIds] of kept) {
        if (!names.has(topic)) continue
        signal?.throwIfAborted()
        await store.applyIndexOp(scope, { kind: 'assign', memoryIds, from: UNSORTED_TITLE, to: topic }, { maxTopics: Infinity })
      }
    }
    signal?.throwIfAborted()
    await store.maintain(scope)
    await this.dropReraised(scope, record)
    await this.markRestored(scope, record.chains, undefined, STOPPED[mode])
    await this.inSection(async () => {
      // 先前那次还原写下、这次没替换掉的注意事项不是这次的，留着
      const next = await this.readNextRunNote(dir)
      if (next?.chain === record.chains[0] && next.restoreStartedAt === record.startedAt) await rm(join(dir, NEXT_RUN_NOTE_FILE), { force: true })
      await rm(join(dir, RESTORE_FILE), { force: true })
      await rm(join(dir, RESTORE_PACK_FILE), { force: true })
    })
  }

  /** 按目录换历史版本时删掉多出来的：这条在这个范围各目录里、不在 keep（`目录名\n版本 id`）里的版本。 */
  private async dropOtherVersions(id: string, dirs: readonly string[], loc: FileLocation, keep: ReadonlySet<string>, guard: () => void): Promise<void> {
    for (const dir of dirs) {
      const layer = { dir, loc }
      for (const version of (await this.opts.store.history.list(layer, id)).versions) {
        if (keep.has(placeKey(basename(dir), version.versionId))) continue
        guard()
        await this.opts.store.history.remove(layer, id, version.versionId)
      }
    }
  }

  /** 此刻索引里、包的索引（packIndex）里没有的记忆，按所在主题分组（「未整理」里的不算）。 */
  private async topicsOutside(scope: Scope, packIndex: ReturnType<typeof readIndex>): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>()
    const files = await this.opts.store.readIndex(scope)
    if (files === undefined) return out
    const known = new Set([...packIndex.topics.flatMap(t => t.memberIds), ...packIndex.unsorted])
    for (const topic of readIndex(files).topics) {
      const ids = topic.memberIds.filter(id => !known.has(id))
      if (ids.length > 0) out.set(topic.name, ids)
    }
    return out
  }

  /**
   * 这个范围里的一条：确实没有时为空，读不出时抛错（stopped 见 STOPPED）。只找到归档里的那份、又有地方读不出，同样算读不出：
   * 在用的那份可能就在那里。根下缺标记的目录不归哪个项目，和这个范围无关，不算。
   */
  private async find(scope: Scope, id: string, stopped: Stopped): Promise<LocatedFile | undefined> {
    const { value, unread } = await this.opts.store.locateChecked(id, scope)
    let own = unread
    if (unread.some(u => u.reason === 'unidentified' && u.path === u.dir)) {
      const unmarked = new Set((await this.opts.store.listWorkspaceDirs()).directoryNotes.filter(n => n.code === 'marker-missing').map(n => n.path))
      own = unread.filter(u => !unmarked.has(u.path))
    }
    if (own.length > 0) throw unreadError(own, stopped)
    return value
  }

  /** 同 find，给这一条此刻的记录。 */
  private async read(scope: Scope, id: string, stopped: Stopped): Promise<MemoryRecord | undefined> {
    const found = await this.find(scope, id, stopped)
    return found && this.opts.store.recordAt(found)
  }

  /** 写回一条（同 store.update）：动手的那次定位读不出它时，说读不出。 */
  private async writeBack(scope: Scope, target: Pick<MemoryRecord, 'id' | 'workspacePath'>, fn: (current: MemoryRecord) => MemoryRecord, stopped: Stopped, op?: WriteOp): Promise<MemoryRecord> {
    const unread: UnreadPlace[] = []
    try {
      return await this.opts.store.update(target, fn, scope, op, unread)
    } catch (error) {
      throw unread.length > 0 ? unreadError(unread, stopped) : error
    }
  }

  /** 改前快照里这一条的样子：快照不在了、里面没有它或已经遮掉时为空，快照读不出时抛错。 */
  private async beforeOp(deps: RestoreDeps, snapshotId: string, id: string, stopped: Stopped): Promise<MemoryRecord | undefined> {
    const { value, isReadable } = await deps.snapshots.getChecked(snapshotId)
    if (!isReadable) throw new Error(`改前快照 ${snapshotId} 读不出，${stopped}`)
    return value?.data.find(r => r.id === id && r.redacted !== true)
  }

  /** 一次还原照着还原的运行前包：清单里最早那一串的。 */
  private packPathOf(scope: Scope, record: RestoreRecord): string {
    return join(this.dirOf(scope), `${record.chains[0]}.tgz`)
  }

  /**
   * 按还原记录做一遍（第一次和「继续还原」共用，能重复执行）：按选项写回和处理主题、历史版本，软删要移进最近删除的，维护一次；
   * 梦境处理掉的矛盾重新挂回待处理；各串写 restoredAt（所选那一串另写意见原文），有意见时写下次运行的注意事项，之后各串的包删掉
   * （它们拍的是已经不在的状态），记录改成已完成。途中有记忆或改前快照读不出时抛错停下，走不到删包和改记录；
   * 要写 restoredAt 的说明读不出时同样停下。
   */
  private async applyRestore(scope: Scope, record: RestoreRecord, deps: RestoreDeps, signal: AbortSignal | undefined): Promise<void> {
    const { store } = this.opts
    // 认领被接手：在下一笔写之前停下，记录留在进行中
    const guard = () => signal?.throwIfAborted()
    const packPath = this.packPathOf(scope, record)
    if (record.option === 'full') await this.applyFull(scope, record, packPath, guard)
    else await this.applyDefault(scope, record, packPath, deps, guard)
    for (const item of record.items.filter(i => i.action === 'recently-deleted')) {
      const current = await this.read(scope, item.memoryId, STOPPED.apply)
      // 能重复执行：「继续还原」时已经移进最近删除的不再拍、不再删
      if (current?.status !== 'active') continue
      guard()
      const now = this.opts.now()
      // 先拍删除前快照：之后从最近删除单独恢复拿到的是最后的内容
      await deps.snapshots.capture({ operation: 'pre-forget', description: '还原记忆梦境的运行，移到最近删除前', records: [current] }, now)
      const unread: UnreadPlace[] = []
      // 没移走又读得出，是这中间被彻底删掉了，不用再移
      if (!(await store.softDelete(current, { at: scope, now, unread })) && unread.length > 0) throw unreadError(unread, STOPPED.apply)
    }
    guard()
    await store.maintain(scope)
    // 撤回据此判还原之后有没有人动过：这一刻的主题索引、清单里各条的注入档位
    const afterIndex = await store.readIndex(scope)
    const afterRecalls: Record<string, string> = {}
    const afterContents: Record<string, string> = {}
    for (const item of record.items) {
      if (item.action === 'skip') continue
      const current = await this.read(scope, item.memoryId, STOPPED.apply)
      if (current === undefined) continue
      afterRecalls[item.memoryId] = fieldDigest(current, 'recall')
      afterContents[item.memoryId] = contentDigest(current)
    }
    await this.reraiseFindings(scope, record, deps, guard)
    const completedAt = this.opts.now()
    await this.markRestored(scope, record.chains, completedAt, STOPPED.apply, record.cascadedRunIds, record.note)
    if (record.note !== undefined) {
      const next: NextRunNote = { text: record.note, chain: record.chains[0]!, restoreStartedAt: record.startedAt, at: completedAt }
      await this.writeJson(scope, NEXT_RUN_NOTE_FILE, next)
    }
    for (const chain of record.chains.slice(1)) await this.removeFile(join(this.dirOf(scope), `${chain}.tgz`))
    await this.updateRecord(scope, current => ({ ...current, state: 'completed', completedAt, ...(afterIndex !== undefined ? { afterIndex } : {}), afterRecalls, afterContents }))
  }

  /** 默认还原的写回：先读包，再逆序撤主题整理，再写回、放回主题，拿掉梦境改动留下的和补回的历史版本。 */
  private async applyDefault(scope: Scope, record: RestoreRecord, packPath: string, deps: RestoreDeps, guard: () => void): Promise<void> {
    const { store } = this.opts
    const listing = await deps.decisions.listSettledChecked()
    // 读不出的那条可能正带着要撤的主题整理回执：不当成没有，停下，记录留在进行中
    if (!listing.isComplete) throw new Error('待处理和运行记录读不全，还原先停下')
    const plans = new Map(listing.entries.flatMap(e => (e.indexRun?.receipts ?? []).map(r => [`${e.id}\n${r.op}`, r.plan] as const)))
    // 此刻哪里都找不到的（中断之后被彻底删除）不重建。包在第一笔写之前读到底：「继续还原」时包坏了，在撤主题整理之前就报错
    const located = await this.locatable(scope, record.items.filter(i => i.action === 'pack' || i.action === 'before-op'))
    const pack = await store.readScopePack(scope, packPath, new Set(located.filter(i => i.action === 'pack').map(i => i.memoryId)))
    // 主题整理按回执逆序撤（之后又被改过、撤不动的由 undoIndexPlan 跳过）；条目上已没有这条回执的跳过
    for (const { entryId, op } of [...record.indexUndo].reverse()) {
      const plan = plans.get(`${entryId}\n${op}`)
      if (plan === undefined) continue
      guard()
      await store.undoIndexPlan(scope, plan)
    }
    const bases = new Map<string, MemoryRecord>()
    for (const item of located) {
      const base = item.action === 'pack'
        ? pack.records.get(item.memoryId)?.record
        : await this.beforeOp(deps, item.snapshotId!, item.memoryId, STOPPED.apply)
      // 运行前包、改前快照里已经没有的（彻底删除时清掉、遮掉了）同样按找不到的跳过：不写回，主题和历史版本也不动
      if (base !== undefined) bases.set(item.memoryId, base)
    }
    const writing = located.filter(i => bases.has(i.memoryId))
    const topics = await store.readIndex(scope)
    for (const item of writing) {
      const base = bases.get(item.memoryId)!
      // 被拿回来的放回包里的主题（那个主题此刻还在时）；不在就按缺省规则放
      const place = item.place !== undefined && item.place.topic !== UNSORTED_TITLE && topics !== undefined
        && topicsNamed(readIndex(topics).topics, item.place.topic).length > 0 ? item.place.topic : undefined
      const op = place === undefined ? undefined : store.newOp({ topic: { kind: 'choose', name: place, maxTopics: Infinity } })
      guard()
      const written = await this.writeBack(scope, { id: item.memoryId, workspacePath: base.workspacePath }, current => withKept(base, current, item.isRecallKept === true), STOPPED.apply, op)
      if (op !== undefined) await store.finishOp(op, written)
    }
    for (const item of writing) {
      if (item.place === undefined) continue
      guard()
      await this.placeBack(scope, item.memoryId, item.place)
    }
    const dreamOps = new Set(record.dreamOps)
    for (const item of writing) {
      const found = await this.find(scope, item.memoryId, STOPPED.apply)
      if (found === undefined) continue
      const layer = layerOfFound(found)
      for (const version of (await store.history.list(layer, item.memoryId)).versions) {
        // 能重复执行：已经拿掉、已经去掉梦境写入的版本不再动
        if (!version.writes.some(w => dreamOps.has(w.op))) continue
        guard()
        if (dreamOps.has(version.writes[0]!.op)) await store.history.remove(layer, item.memoryId, version.versionId)
        else await store.history.write(layer, { ...version, writes: version.writes.filter(w => !dreamOps.has(w.op)) })
      }
    }
    for (const { memoryId, op } of record.recovered) {
      const found = await this.find(scope, memoryId, STOPPED.apply)
      if (found === undefined) continue
      const layer = layerOfFound(found)
      for (const version of (await store.history.list(layer, memoryId)).versions) {
        if (!version.writes.some(w => w.op === op)) continue
        guard()
        await store.history.remove(layer, memoryId, version.versionId)
      }
    }
  }

  /**
   * 完整还原的写回：流式读一遍包，清单里的记忆整条写回包里的样子，它们的历史版本按目录写回包里的、再删掉多出来的；主题索引整个换成包里的
   * （包外多出来的主题页删掉）。历史版本只写回到此刻还属于这个范围的目录（改了名的目录没处可写）。
   */
  private async applyFull(scope: Scope, record: RestoreRecord, packPath: string, guard: () => void): Promise<void> {
    const { store } = this.opts
    // 此刻哪里都找不到的（中断之后被彻底删除）不重建
    const items = new Map((await this.locatable(scope, record.items.filter(i => i.action === 'pack'))).map(i => [i.memoryId, i]))
    const dirs = await store.scopeDirs(scope)
    const dirByName = new Map(dirs.map(d => [basename(d), d]))
    const loc = locOf(scope)
    const written = new Set<string>()
    const keep = new Map<string, Set<string>>()
    let index: IndexFiles | undefined
    for await (const entry of store.packEntries(scope, packPath)) {
      if (entry.kind === 'record') {
        const item = items.get(entry.record.id)
        if (item === undefined) continue
        const base = entry.record
        guard()
        await this.writeBack(scope, { id: base.id, workspacePath: base.workspacePath }, current => withKept(base, current, item.isRecallKept === true), STOPPED.apply)
        written.add(base.id)
      } else if (entry.kind === 'history') {
        const at = dirByName.get(entry.dirName)
        if (!items.has(entry.memoryId) || at === undefined) continue
        const version = entry.version()
        if (version === undefined) continue
        guard()
        await store.history.write({ dir: at, loc }, version)
        keep.set(entry.memoryId, (keep.get(entry.memoryId) ?? new Set()).add(placeKey(entry.dirName, version.versionId)))
      } else if (entry.kind === 'index') {
        index ??= { entry: '', pages: {} }
        if (entry.page === undefined) index.entry = entry.text
        else index.pages[entry.page] = entry.text
      }
    }
    // 清单里包中已经没有的（中断期间彻底删除、包随之重写）不写，也不动它的历史版本
    for (const id of written) await this.dropOtherVersions(id, dirs, loc, keep.get(id) ?? new Set(), guard)
    if (index !== undefined) {
      guard()
      await store.replaceIndex(scope, index)
    }
  }

  /** 清单里此刻在这个范围里找得到的那几条。 */
  private async locatable(scope: Scope, items: readonly RestoreItem[]): Promise<RestoreItem[]> {
    const out: RestoreItem[] = []
    for (const item of items) if ((await this.find(scope, item.memoryId, STOPPED.apply)) !== undefined) out.push(item)
    return out
  }

  /** 把拿回来的一条放回包里那个主题里的位置：排在包里它前面、现在也在这个主题里的最近一条之后，前面没有就排最前。 */
  private async placeBack(scope: Scope, memoryId: string, place: NonNullable<RestoreItem['place']>): Promise<void> {
    const files = await this.opts.store.readIndex(scope)
    if (files === undefined) return
    const { topics, unsorted } = readIndex(files)
    const isUnsorted = place.topic === UNSORTED_TITLE
    const topic = isUnsorted ? undefined : topicsNamed(topics, place.topic)[0]
    const members = isUnsorted ? unsorted : topic?.memberIds
    if (members === undefined || !members.includes(memoryId)) return
    const rest = members.filter(id => id !== memoryId)
    const before = place.order.slice(0, place.order.indexOf(memoryId)).filter(id => rest.includes(id)).at(-1)
    const at = before === undefined ? 0 : rest.indexOf(before) + 1
    const order = [...rest.slice(0, at), memoryId, ...rest.slice(at)]
    await this.opts.store.applyIndexOp(scope, { kind: 'order-members', topic: isUnsorted ? UNSORTED_TITLE : topic!.name, order }, { maxTopics: Infinity })
  }

  /**
   * 把这几串梦境处理掉的矛盾重新挂回待处理：两条此刻都在这个范围里、都在用的才挂，按原卡的种类、描述和成员顺序，指纹按此刻的两条算，
   * 不带处理建议（同一张新发现的卡）。同一对已经挂着（「继续还原」重做到这里）时按挂账的规则更新那一张，不多出一张。
   */
  private async reraiseFindings(scope: Scope, record: RestoreRecord, deps: RestoreDeps, guard: () => void): Promise<void> {
    const label = ledgerLabel(scope)
    for (const finding of record.findings ?? []) {
      const live = await Promise.all(finding.memoryIds.map(id => this.read(scope, id, STOPPED.apply)))
      if (live.some(r => r?.status !== 'active')) continue
      const records = live as MemoryRecord[]
      guard()
      await deps.decisions.upsert({
        ...(finding.kind !== 'conflict' ? { kind: finding.kind } : {}), memoryIds: [...finding.memoryIds], summary: finding.summary,
        workspaces: finding.memoryIds.map(() => label), fingerprint: conflictFingerprint(records), memberScanFingerprints: memberScanFingerprints(records),
      }, this.opts.now())
    }
  }

  /** 收掉还原时重新挂出的矛盾（见 reraiseFindings）：记忆又回到梦境处理过的样子。同一对在还原之前就挂着的、已经裁决的不动。 */
  private async dropReraised(scope: Scope, record: RestoreRecord): Promise<void> {
    const label = ledgerLabel(scope)
    const raised = (record.findings ?? []).map(f => ({ memoryIds: f.memoryIds, workspaces: f.memoryIds.map(() => label) }))
    if (raised.length === 0) return
    const kinds: readonly string[] = TIER_FINDING_KINDS
    for (const entry of await this.opts.decisions.list()) {
      if (kinds.includes(kindOf(entry)) && entry.firstSeenAt >= record.startedAt && raised.some(f => sameMembers(entry, f))) await this.opts.decisions.dropResolvedFinding(entry.id)
    }
  }

  /**
   * 给这几串的说明写上（at 为空时清掉）还原完成的时刻，所选那一串另写意见原文（给了时）；清掉时意见原文一起清掉。
   * 其中有读不出的，一份都不写，抛错停下（stopped 见 STOPPED）：漏标的那串会被当成没还原过，漏清的那串再也不能还原。别的串的坏说明不挡。
   */
  private async markRestored(scope: Scope, chains: readonly string[], at: number | undefined, stopped: Stopped, cascadedRunIds?: readonly string[], restoreNote?: string): Promise<void> {
    const dir = this.dirOf(scope)
    const { notes, broken } = await this.notesIn(dir)
    this.warnBroken(broken)
    const mine = new Set(chains.map(chainId => join(dir, `${chainId}.json`)))
    const lost = broken.find(b => mine.has(b.path))
    if (lost !== undefined) throw new Error(`运行前快照的说明文件读不出：${maskDiagnostic(lost.path)}，${stopped}`)
    for (const { chainId, note } of notes) {
      if (!chains.includes(chainId)) continue
      const { restoredAt: _was, restoreNote: _note, cascadedRunIds: _cascaded, ...rest } = note
      const isChosen = chainId === chains[0]
      const cascaded = isChosen && cascadedRunIds !== undefined && cascadedRunIds.length > 0 ? { cascadedRunIds: [...cascadedRunIds] } : {}
      const noted = isChosen && restoreNote !== undefined ? { restoreNote } : {}
      await this.writeNote(scope, chainId, at === undefined ? rest : { ...note, restoredAt: at, ...cascaded, ...noted })
    }
  }

  /** 这个范围的还原记录；没有时为空。读不出、对不上格式的照旧抛出。 */
  private readRecord(scope: Scope): Promise<RestoreRecord | undefined> {
    return this.readRecordIn(this.dirOf(scope))
  }

  /** 一个范围目录里的还原记录；没有时为空。版本更高时提示升级，其他读不出、对不上格式的报错里带上文件路径。 */
  private async readRecordIn(dir: string): Promise<RestoreRecord | undefined> {
    const path = join(dir, RESTORE_FILE)
    const raw = await readFile(path, 'utf8').catch(noFile)
    if (raw === undefined) return undefined
    try {
      // 新版的其余字段可能也变了，先看版本，免得把需要升级报成文件损坏。
      const value = JSON.parse(raw)
      if (!isNewerFormat(value?.formatVersion)) return restoreRecordSchema.parse(value)
    } catch (err) {
      throw new Error(`还原记录读不出：${path}`, { cause: err })
    }
    throw new Error('这份还原记录由更新的版本写入，请升级插件后再试。')
  }

  /**
   * 一个范围目录里的下次运行的注意事项；没有时为空。读不出、对不上格式的照旧抛出，报错里带上文件路径：
   * 这一份读不出时梦境每次都按出错收、撤回也做不下去，用户照着路径删掉这个文件就能恢复（失败原因里的原话就是这句）。
   */
  private async readNextRunNote(dir: string): Promise<NextRunNote | undefined> {
    const path = join(dir, NEXT_RUN_NOTE_FILE)
    const raw = await readFile(path, 'utf8').catch(noFile)
    if (raw === undefined) return undefined
    try {
      return nextRunNoteSchema.parse(JSON.parse(raw))
    } catch (err) {
      throw new Error(`下次运行的注意事项读不出：${path}`, { cause: err })
    }
  }

  /**
   * 清一个范围目录里的运行前包：过了保留期的删掉，剩下的按拍的时刻只留最新的 keep 份；pinned 里的串不删。说明留着。
   * 拍的时刻取说明里的 takenAt；说明没补上 takenAt（包改名到位之后、写说明之前停下）或读不出的，取包文件的修改时刻。调用方在写入段里调用。
   */
  private async pruneDir(dir: string, notes: readonly ChainNote[], now: number, keep: number, pinned: ReadonlySet<string> = new Set()): Promise<void> {
    const takenAt = new Map(notes.map(n => [n.chainId, n.note.takenAt]))
    const packs: Array<{ name: string; at: number }> = []
    for (const name of await readdir(dir).catch(noDir)) {
      const chainId = PACK_NAME_RE.exec(name)?.[1]
      if (chainId === undefined || pinned.has(chainId)) continue
      packs.push({ name, at: takenAt.get(chainId) ?? (await stat(join(dir, name))).mtimeMs })
    }
    packs.sort((a, b) => b.at - a.at)
    const retentionMs = this.opts.retentionMs()
    for (const [i, p] of packs.entries()) {
      if (i >= keep || p.at + retentionMs < now) await rm(join(dir, p.name), { force: true })
    }
  }

  /**
   * 删掉用完的说明：拍过（有 takenAt）、包已经不在，这一串每个运行的批次条目都已不在账本里或过了撤销期。
   * 没拍过的不删：开串到拍包之间、读不全停下等重试的串，批次条目还没建（第一次写时才建），删了说明这一串就再也拍不上包。调用方在写入段里调用。
   */
  private async dropNotes(dir: string, notes: readonly ChainNote[], now: number, ledger: ReadonlyMap<string, PendingDecision>): Promise<void> {
    const names = new Set(await readdir(dir).catch(noDir))
    const retentionMs = this.opts.retentionMs()
    for (const { chainId, note } of notes) {
      if (note.takenAt === undefined || names.has(`${chainId}.tgz`)) continue
      // 连带还原到的运行记在这份说明上：它们的条目也都过期了才删
      const isSpent = [...note.runIds, ...(note.cascadedRunIds ?? [])].every(id => {
        const entry = ledger.get(id)
        return entry === undefined || isUndoExpired(entry, now, retentionMs)
      })
      if (isSpent) await rm(join(dir, `${chainId}.json`), { force: true })
    }
  }

  /** 一个范围目录里的说明：读得出、范围键和目录名对得上的在 notes；读不出、对不上格式的在 broken（由调用方决定抛错还是跳过）。 */
  private async notesIn(dir: string): Promise<{ notes: ChainNote[]; broken: BrokenNote[] }> {
    const notes: ChainNote[] = []
    const broken: BrokenNote[] = []
    for (const name of (await readdir(dir).catch(noDir)).sort()) {
      const chainId = NOTE_NAME_RE.exec(name)?.[1]
      if (chainId === undefined) continue
      try {
        const note = await this.readNote(dir, chainId)
        if (note !== undefined) notes.push({ chainId, note })
      } catch (error) {
        broken.push({ path: join(dir, name), error })
      }
    }
    return { notes, broken }
  }

  /** 一串的说明：没有这个文件、范围键和目录名对不上、第一个运行 id 不是文件名的，返回 undefined；读不出、对不上格式的抛错。 */
  private async readNote(dir: string, chainId: string): Promise<DreamSnapshotNote | undefined> {
    let text: string
    try {
      text = await readFile(join(dir, `${chainId}.json`), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    const value = JSON.parse(text)
    const parsed = dreamSnapshotNoteSchema.safeParse(value)
    if (!parsed.success) {
      if (isNewerFormat(value?.formatVersion)) throw new NewerSnapshotNoteError(NEWER_SNAPSHOT)
      throw parsed.error
    }
    const note = parsed.data
    return dirNameOf(note.scopeKey) === basename(dir) && note.runIds[0] === chainId ? note : undefined
  }

  /** 一个范围的说明（读不出的跳过并告警：一份坏说明不让运行记录、稿的采纳判定整个失败）。 */
  private notesOf(scope: Scope): Promise<ChainNote[]> {
    return this.notesOfDir(this.dirOf(scope))
  }

  private async notesOfDir(dir: string): Promise<ChainNote[]> {
    const { notes, broken } = await this.notesIn(dir)
    this.warnBroken(broken)
    return notes
  }

  private warnBroken(broken: readonly BrokenNote[]): void {
    for (const b of broken) {
      if (b.error instanceof NewerSnapshotNoteError) this.opts.log.warn(`[plastic-memory] ${NEWER_SNAPSHOT}（${logLine(b.path)}）`)
      else this.opts.log.warn(`[plastic-memory] 运行前快照的说明文件读不出，跳过：${logLine(b.path)}`, errorLogLine(b.error))
    }
  }

  private writeNote(scope: Scope, chainId: string, note: DreamSnapshotNote): Promise<void> {
    return this.writeJson(scope, `${chainId}.json`, note)
  }

  /** 写说明、还原记录（原子写），在写入段里。 */
  private writeJson(scope: Scope, name: string, value: unknown): Promise<void> {
    const dir = this.dirOf(scope)
    return this.inSection(async () => {
      await mkdir(dir, { recursive: true })
      await this.opts.atomicWrite(join(dir, name), `${JSON.stringify(value)}\n`)
    })
  }

  /**
   * 改写还原记录：在写入段里重读此刻的记录，按 change 给出整份再写。手里那份记录读得早，期间彻底删除可能已经从记录上
   * 去掉了含那几条记忆的卡和主题页里的成员行（purgeRecord，同在写入段里），拿此刻的记录来改，去掉的不会被带回来。
   */
  private async updateRecord(scope: Scope, change: (current: RestoreRecord) => RestoreRecord): Promise<RestoreRecord> {
    const dir = this.dirOf(scope)
    return this.inSection(async () => {
      const current = await this.readRecordIn(dir)
      if (current === undefined) throw new Error(`还原记录不见了：${join(dir, RESTORE_FILE)}`)
      const next = change(current)
      await this.opts.atomicWrite(join(dir, RESTORE_FILE), `${JSON.stringify(next)}\n`)
      return next
    })
  }

  /** 快照目录里的文件改动（换上新包、删包、写和删说明、还原记录）在写入段里做，见文件开头。 */
  private inSection<T>(fn: () => Promise<T>): Promise<T> {
    return this.opts.store.writeSection(fn)
  }

  /** 在写入段里删掉快照目录里的一个文件（不在就算了）。 */
  private removeFile(path: string): Promise<void> {
    return this.inSection(() => rm(path, { force: true }))
  }
}
