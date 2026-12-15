import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { MemoryStore } from '../store.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { ledgerLabel, scopeKey, type Scope } from '../scope.ts'
import type { MemoryRecord } from '../record-schema.ts'
import type { HistoryLayer } from '../storage/history.ts'
import { readIndex, topicsNamed, UNSORTED_TITLE } from '../topic-index.ts'
import type { PendingDecisionsStore } from './decisions.ts'
import type { SnapshotStore } from './snapshots.ts'
import { kindOf, type PendingDecision } from './schema.ts'
import { isUndoExpired } from './undo-rules.ts'
import { fieldDigest } from './changeset.ts'

/**
 * 记忆梦境的运行前快照：一串运行（让路、出错之后的续跑算同一串）第一次可能写记忆之前，给运行所在的范围拍一份整份的包，
 * 还原时回到它。包里有什么、怎么拍见 storage/scope-pack.ts；这里管一串的说明、什么时候拍、留几份、什么时候删。
 *
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.tgz    运行前包
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.json   说明（dreamSnapshotNoteSchema）
 *   .state/dream-snapshots/<sha1(范围键)>/restore.json                还原记录（restoreRecordSchema），每个范围最多一份
 *   .state/dream-snapshots/<sha1(范围键)>/restore.tgz                 还原前包：还原动手前给现状拍的同样一份包，「回到还原前」用
 *
 * 同一个目录里还会有别的文件（还原用的），只有文件名是运行 id 的才是运行前包和说明。
 *
 * 放在 .state/ 下：丢了补不回来的状态都在这里。不放进 .state/snapshots/：最近删除的恢复会在那里挑「最新一份含这条的快照」。
 * 0.2.0 不认识这个目录，写、维护、体检都不碰它。
 */

/** 说明文件的格式版本；读到更高的版本时还原拒绝、提示升级。 */
export const DREAM_SNAPSHOT_FORMAT_VERSION = 1
/** 每个范围最多留这么多份运行前包：自动运行的间隔可设成 1 天，份数上限这时先于保留天数生效，管住体积。 */
export const PRE_RUN_PACKS_MAX = 5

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
})
export type DreamSnapshotNote = z.infer<typeof dreamSnapshotNoteSchema>

/** 还原要用的存储：拍包、读包、带范围写回、软删、主题索引、历史版本、维护。 */
export type RestoreStore = Pick<MemoryStore,
  'packScope' | 'clearAbandonedTmp' | 'readScopePack' | 'locate' | 'get' | 'newOp' | 'copiesOf' | 'update' | 'softDelete' | 'finishOp' | 'undoIndexPlan' | 'applyIndexOp' | 'readIndex' | 'replaceIndex' | 'history' | 'maintain'>

export interface DreamSnapshotsOptions {
  /** 运行前快照的目录（`<记忆根>/.state/dream-snapshots`）。 */
  dir: string
  store: RestoreStore
  /** 账本：一串做完时看有没有回执，清扫时看说明里的运行还在不在撤销期。 */
  decisions: Pick<PendingDecisionsStore, 'listSettledChecked' | 'listAllChecked'>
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

/** 还原记录和还原前包的文件名（在范围目录里，和各串的说明、包并列）。 */
export const RESTORE_FILE = 'restore.json'
export const RESTORE_PACK_FILE = 'restore.tgz'

/**
 * 默认还原跳过一条的原因：gone 哪里都找不到实体（已彻底删除、到期清掉）；moved 换了范围；user-deleted 之后被用户删进最近删除；
 * no-snapshot 运行之后新存、被梦境改过的，改前快照已不在（过了保留期被清掉），不知道它被改之前的样子。
 */
export const RESTORE_SKIP_REASONS = ['gone', 'moved', 'user-deleted', 'no-snapshot'] as const

/**
 * 还原清单里的一条记忆和它的目标（算清单那一刻定下，「继续还原」照它接着做）：
 * - pack：回到运行前包里的样子；isRecallKept 是注入档位保留现值（梦境之后又改过、或梦境没动过它）；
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

/**
 * 还原记录：第一笔写入之前写好，全部做完（写回、主题、历史、维护、各串的 restoredAt）才改成 completed。
 * chains 是被还原的各串；dreamOps 是这几串梦境自动操作的 id（拿掉写回的记忆里这些操作留下的历史版本）；
 * indexUndo 是要按逆序撤的主题整理回执（批次条目 id 和操作 id，计划从条目上取）；recovered 是要拿掉的补回历史版本；
 * note 是用户这次写的意见原文（选填）。认不出的键原样留着。
 */
export const restoreRecordSchema = z.looseObject({
  formatVersion: z.number().int().positive(),
  scopeKey: z.string(),
  option: z.literal('default'),
  chains: z.array(z.string()).min(1),
  startedAt: z.number(),
  state: z.enum(['running', 'completed']),
  note: z.string().optional(),
  items: z.array(restoreItemSchema),
  dreamOps: z.array(z.string()),
  indexUndo: z.array(z.object({ entryId: z.string(), op: z.string() })),
  recovered: z.array(z.object({ memoryId: z.string(), op: z.string() })),
})
export type RestoreRecord = z.infer<typeof restoreRecordSchema>
/** 还原记录里动手前就定下的部分（确认框的预览就是它）。 */
export type RestorePlan = Pick<RestoreRecord, 'formatVersion' | 'scopeKey' | 'option' | 'chains' | 'items' | 'dreamOps' | 'indexUndo' | 'recovered'>

/** 确认框的条数（和实际写回取自同一份清单）：restored 回到运行前的，created 移进最近删除的，changedAfter 其中之后又改过的，skipped 跳过的。 */
export interface RestoreCounts { restored: number; created: number; changedAfter: number; skipped: number }

/** 还原、预览、继续、回到还原前要的账本和改前快照。 */
export interface RestoreDeps {
  decisions: Pick<PendingDecisionsStore, 'listSettledChecked'>
  snapshots: Pick<SnapshotStore, 'capture' | 'get'>
}

/** 一张批次条目上用户采纳稿产生的回执的操作 id：回看补记稿 draftState 是 adopted、下钻稿 state 是 adopted 的 receiptOp。 */
export function adoptedOpsOf(entry: Pick<PendingDecision, 'drillDown' | 'sessionReview'>): Set<string> {
  return new Set([
    ...(entry.drillDown?.proposals ?? []).filter(p => p.state === 'adopted'),
    ...(entry.sessionReview?.items ?? []).filter(i => i.draftState === 'adopted'),
  ].flatMap(x => (x.receiptOp === undefined ? [] : [x.receiptOp])))
}

/** 确认框的条数：按清单数。 */
export function restoreCounts(items: readonly RestoreItem[]): RestoreCounts {
  return {
    restored: items.filter(i => i.action === 'pack' || i.action === 'before-op').length,
    created: items.filter(i => i.action === 'recently-deleted').length,
    changedAfter: items.filter(i => i.isChangedAfter === true).length,
    skipped: items.filter(i => i.action === 'skip').length,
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

/** 一个范围的快照目录名：范围键的 sha1（同梦境侧表的取法）。 */
function dirNameOf(key: string): string {
  return createHash('sha1').update(key).digest('hex')
}

/** 目录还没有：当成空的，别的错误照旧抛出。 */
function noDir(err: unknown): string[] {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  return []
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
   * 调用方先确认这个范围的记忆读得全；四样里有列得出、读不出的文件（失效的符号链接、没有权限）时抛错，不留包。
   */
  async take(scope: Scope, chainId: string): Promise<void> {
    const dir = this.dirOf(scope)
    await mkdir(dir, { recursive: true })
    await this.pruneDir(dir, (await this.notesIn(dir)).notes, this.opts.now(), PRE_RUN_PACKS_MAX - 1)
    const { count } = await this.opts.store.packScope(scope, join(dir, `${chainId}.tgz`))
    // 拍的时刻取包写成这一刻（锁内复核之后）
    const takenAt = this.opts.now()
    const note = await this.readNote(dir, chainId)
    if (note === undefined) throw new Error(`运行前快照的说明不见了：${join(dir, `${chainId}.json`)}`)
    await this.writeNote(scope, chainId, { ...note, takenAt, count })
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
    if (!listing.entries.some(e => runIds.has(e.id) && hasReceipts(e))) await rm(join(this.dirOf(scope), `${chainId}.tgz`), { force: true })
  }

  /**
   * 会话冻结时的清扫，各个范围（含梦境关掉的）都做：清崩溃留下的临时文件（各范围目录在同一个写入段里，按遗弃判定）；过了保留期的运行前包删掉（只按天数，不按份数）；
   * 包已经不在、这一串每个运行的批次条目都已不在账本里或过了撤销期的说明删掉。读不出的说明跳过并告警，不删，别的照常清。
   */
  async sweep(now: number): Promise<void> {
    const names = await readdir(this.opts.dir).catch(noDir)
    if (names.length === 0) return
    await this.opts.store.clearAbandonedTmp(names.map(name => join(this.opts.dir, name)), now)
    const ledger = await this.opts.decisions.listAllChecked()
    for (const name of names) {
      const dir = join(this.opts.dir, name)
      const { notes, broken } = await this.notesIn(dir)
      this.warnBroken(broken)
      // 做到一半的还原引用的串包不删：「继续还原」还要按它写回。还原记录读不出时不知道引用了哪些，这个范围的包这次不清，别的范围照常
      let record: RestoreRecord | undefined
      try {
        record = await this.readRecordIn(dir)
      } catch (error) {
        this.opts.log.warn(`[plastic-memory] 还原记录读不出，这个范围的运行前包这次不清：${join(dir, RESTORE_FILE)}`, error)
        continue
      }
      await this.pruneDir(dir, notes, now, Infinity, new Set(record?.state === 'running' ? record.chains : []))
      if (ledger.isComplete) await this.dropNotes(dir, notes, now, new Map(ledger.entries.map(e => [e.id, e])))
    }
  }

  /**
   * 运行记录各次运行所在的串和那一串的还原时刻：运行 id → { 串 id, restoredAt }。说明的范围键和目录名对不上的不认，读不出的跳过并告警。
   * 稿能不能采纳、报告的「已还原」都按它：还原完成后各串的说明上有 restoredAt。
   */
  async runChains(): Promise<Map<string, { chain: string; restoredAt?: number }>> {
    const out = new Map<string, { chain: string; restoredAt?: number }>()
    for (const name of await readdir(this.opts.dir).catch(noDir)) {
      for (const { chainId, note } of await this.notesOfDir(join(this.opts.dir, name))) {
        for (const runId of note.runIds) out.set(runId, { chain: chainId, ...(note.restoredAt !== undefined ? { restoredAt: note.restoredAt } : {}) })
      }
    }
    return out
  }

  /** 这次运行所在的那一串已还原：稿的采纳判定用它。 */
  async isRunRestored(runId: string): Promise<boolean> {
    return (await this.runChains()).get(runId)?.restoredAt !== undefined
  }

  /**
   * 这个范围此刻能出还原入口的串（调用方另外确认范围里没有没做完的运行）。账本读不全时一串都没有：读不出的那条可能正是之后留下回执的运行。包在有效期内（按拍的时刻加保留期，不看文件在不在）、
   * 批次条目还在、没有 restoredAt、开关开着、说明的格式版本这一版认得；而且之后没有别的运行在这个范围留下回执
   * （已还原的串不算），也就是只有最近留下回执的那一串能还原。entries 是账本里已结清的条目。
   */
  async restorableChains(scope: Scope, listing: { entries: readonly PendingDecision[]; isComplete: boolean }): Promise<Set<string>> {
    const out = new Set<string>()
    if (!this.opts.isEnabled() || !listing.isComplete) return out
    const { entries } = listing
    const notes = await this.notesOf(scope)
    const restored = new Set(notes.filter(n => n.note.restoredAt !== undefined).flatMap(n => n.note.runIds))
    const label = ledgerLabel(scope)
    const runs = entries.filter(e => kindOf(e) === 'brewing-dreams-run' && e.workspaces?.[0] === label && e.settled !== undefined)
    const now = this.opts.now()
    for (const { chainId, note } of notes) {
      if (note.formatVersion > DREAM_SNAPSHOT_FORMAT_VERSION || note.takenAt === undefined || note.restoredAt !== undefined) continue
      if (note.takenAt + this.opts.retentionMs() < now) continue
      const own = runs.filter(e => note.runIds.includes(e.id))
      if (own.length === 0) continue
      const last = Math.max(...own.map(e => e.settled!.at))
      const isLatest = !runs.some(e => !note.runIds.includes(e.id) && !restored.has(e.id) && e.settled!.at > last && hasReceipts(e))
      if (isLatest) out.add(chainId)
    }
    return out
  }

  /** 这个范围有没有做到一半的还原（还原记录还是进行中）：有就不能再还原，梦境也不运行。不看开关。 */
  async isRestoring(scope: Scope): Promise<boolean> {
    return (await this.readRecord(scope))?.state === 'running'
  }

  /** 这个范围做到一半的还原开始的时刻（界面的「上次还原没做完」）；没有时为空。 */
  async interruptedRestore(scope: Scope): Promise<{ startedAt: number } | undefined> {
    const record = await this.readRecord(scope)
    return record?.state === 'running' ? { startedAt: record.startedAt } : undefined
  }

  /**
   * 默认还原一串的清单（确认框的预览和真正还原用同一份）：这一串梦境自动操作的回执（用户采纳稿的不算）涉及的记忆，
   * 每条按现在的样子和运行前包定目标；主题整理回执、补回的历史版本、梦境操作的 id 一并记下。这一串此刻不能还原时返回 undefined。
   */
  async planRestore(scope: Scope, chainId: string, deps: RestoreDeps): Promise<RestorePlan | undefined> {
    const listing = await deps.decisions.listSettledChecked()
    if (!listing.isComplete) throw new Error('待处理和运行记录读不全，这次不还原')
    if (!(await this.restorableChains(scope, listing)).has(chainId)) return undefined
    const note = (await this.notesOf(scope)).find(n => n.chainId === chainId)!.note
    const entries = listing.entries.filter(e => note.runIds.includes(e.id))
    const auto = entries.flatMap(e => { const adopted = adoptedOpsOf(e); return (e.changes ?? []).filter(c => !adopted.has(c.op)) })
    const recovered = entries.flatMap(e => { const adopted = adoptedOpsOf(e); return (e.recoveredVersions ?? []).filter(r => !adopted.has(r.op)) })
    // 写回清单只按改动回执定；只补回了历史版本的记忆内容没被梦境改过，只按回执拿掉那一版（见 applyRestore）
    const ids = [...new Set(auto.map(c => c.memoryId))]
    const { store } = this.opts
    const pack = await store.readScopePack(scope, join(this.dirOf(scope), `${chainId}.tgz`), new Set(ids))
    // 拍的时候有记忆、读出来一条都认不出：包的格式对不上（不是这一版拍的），照它还原会把梦境改过的都当成「从别处移进来的」放着不动
    if ((note.count ?? 0) > 0 && pack.memoryCount === 0) throw new Error(`运行前包里认不出记忆，格式对不上：${join(this.dirOf(scope), `${chainId}.tgz`)}`)
    const packIndex = pack.index === undefined ? undefined : readIndex(pack.index)
    const items: RestoreItem[] = []
    for (const id of ids) {
      const mine = auto.filter(c => c.memoryId === id)
      const last = mine.at(-1)!
      const found = await store.locate(id, scope)
      if (found === undefined) {
        // 不凭包重建：这个范围里没有实体的一律跳过
        items.push({ memoryId: id, action: 'skip', skip: (await store.copiesOf(id)).length > 0 ? 'moved' : 'gone' })
        continue
      }
      const current = (await store.get(id, scope))!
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
      const lastRecall = mine.filter(c => c.fields.includes('recall')).at(-1)
      const kept = {
        ...(lastRecall === undefined || fieldDigest(current, 'recall') !== lastRecall.after.recall ? { isRecallKept: true as const } : {}),
        ...(found.writeOp !== last.op ? { isChangedAfter: true as const } : {}),
      }
      if (packed !== undefined) {
        const topic = packed.status === 'active' && current.status === 'deleted' ? topicIn(packIndex, id) : undefined
        items.push({ memoryId: id, action: 'pack', ...kept, ...(topic !== undefined ? { place: topic } : {}) })
        continue
      }
      // 运行之后新存、被梦境动过的：回到第一次被梦境动之前
      const first = mine[0]!
      const before = first.snapshotId === undefined ? undefined : (await deps.snapshots.get(first.snapshotId))?.data.find(r => r.id === id && r.redacted !== true)
      items.push(before === undefined ? { memoryId: id, action: 'skip', skip: 'no-snapshot' } : { memoryId: id, action: 'before-op', snapshotId: first.snapshotId!, ...kept })
    }
    return {
      formatVersion: DREAM_SNAPSHOT_FORMAT_VERSION, scopeKey: scopeKey(scope), option: 'default', chains: [chainId], items,
      dreamOps: [...new Set(auto.map(c => c.op))],
      indexUndo: entries.flatMap(e => (e.indexRun?.receipts ?? []).map(r => ({ entryId: e.id, op: r.op }))),
      recovered: recovered.map(r => ({ memoryId: r.memoryId, op: r.op })),
    }
  }

  /**
   * 默认还原一串：清单算好后先给现状拍还原前包、写好还原记录（进行中），再按清单做。调用方已认领这个范围、确认读得全、没有做到一半的还原、没有梦境在跑或没做完。
   * unavailable：这一串此刻不能还原。signal 断了（认领被接手）在下一笔写之前抛出，还原记录留在进行中。
   */
  async restore(scope: Scope, chainId: string, deps: RestoreDeps, signal?: AbortSignal): Promise<{ kind: 'unavailable' } | { kind: 'done'; record: RestoreRecord }> {
    const plan = await this.planRestore(scope, chainId, deps)
    if (plan === undefined) return { kind: 'unavailable' }
    const dir = this.dirOf(scope)
    const pack = join(dir, RESTORE_PACK_FILE)
    await this.opts.store.packScope(scope, pack)
    const record: RestoreRecord = { ...plan, startedAt: this.opts.now(), state: 'running' }
    await this.writeJson(scope, RESTORE_FILE, record)
    await this.applyRestore(scope, record, deps, signal)
    return { kind: 'done', record }
  }

  /** 「继续还原」：按进行中的还原记录接着做，已经是目标样子的跳过。没有进行中的还原时返回 false。 */
  async continueRestore(scope: Scope, deps: RestoreDeps, signal?: AbortSignal): Promise<boolean> {
    const record = await this.readRecord(scope)
    if (record?.state !== 'running') return false
    await this.applyRestore(scope, record, deps, signal)
    return true
  }

  /**
   * 「回到还原前」：清单里的记忆按还原前包放回（锁和锁的到期时间留现在的），它们在包里的历史版本写回去，主题索引换回包里的，
   * 再清掉各串已写上的 restoredAt，删掉还原记录和还原前包。还原前包的索引里没有、此刻在索引里的记忆（中断之后新存的）换完后放回原来的主题，
   * 那个主题在包的索引里没有时留在「未整理」。没有进行中的还原时返回 false。signal 同 restore。
   */
  async rollbackRestore(scope: Scope, signal?: AbortSignal): Promise<boolean> {
    const record = await this.readRecord(scope)
    if (record?.state !== 'running') return false
    const { store } = this.opts
    const dir = this.dirOf(scope)
    const ids = record.items.filter(i => i.action !== 'skip').map(i => i.memoryId)
    const before = await store.readScopePack(scope, join(dir, RESTORE_PACK_FILE), new Set(ids))
    for (const id of ids) {
      // 清单里不跳过的，还原开始那一刻都在这个范围里，还原前包里都有
      const packed = before.records.get(id)!.record
      signal?.throwIfAborted()
      await store.update({ id, workspacePath: packed.workspacePath }, current => withKept(packed, current, false), scope)
      const found = await store.locate(id, scope)
      for (const version of before.history.get(id) ?? []) await store.history.write(layerOfFound(found!), version)
    }
    if (before.index !== undefined) {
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
    await this.markRestored(scope, record.chains, undefined)
    await rm(join(dir, RESTORE_FILE), { force: true })
    await rm(join(dir, RESTORE_PACK_FILE), { force: true })
    return true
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

  /** 按还原记录做一遍（第一次和「继续还原」共用，能重复执行）：先逆序撤主题整理，再写回、放回主题、软删梦境新建的、拿掉历史版本，维护一次，各串写 restoredAt，记录改成已完成。 */
  private async applyRestore(scope: Scope, record: RestoreRecord, deps: RestoreDeps, signal: AbortSignal | undefined): Promise<void> {
    const { store } = this.opts
    // 认领被接手：在下一笔写之前停下，记录留在进行中
    const guard = () => signal?.throwIfAborted()
    const listing = await deps.decisions.listSettledChecked()
    // 读不出的那条可能正带着要撤的主题整理回执：不当成没有，停下，记录留在进行中
    if (!listing.isComplete) throw new Error('待处理和运行记录读不全，还原先停下')
    const plans = new Map(listing.entries.flatMap(e => (e.indexRun?.receipts ?? []).map(r => [`${e.id}\n${r.op}`, r.plan] as const)))
    // 主题整理按回执逆序撤（之后又被改过、撤不动的由 undoIndexPlan 跳过）；条目上已没有这条回执的跳过
    for (const { entryId, op } of [...record.indexUndo].reverse()) {
      const plan = plans.get(`${entryId}\n${op}`)
      if (plan === undefined) continue
      guard()
      await store.undoIndexPlan(scope, plan)
    }
    const writing = record.items.filter(i => i.action === 'pack' || i.action === 'before-op')
    const pack = await store.readScopePack(scope, join(this.dirOf(scope), `${record.chains[0]}.tgz`), new Set(writing.filter(i => i.action === 'pack').map(i => i.memoryId)))
    const topics = await store.readIndex(scope)
    for (const item of writing) {
      const base = item.action === 'pack'
        ? pack.records.get(item.memoryId)?.record
        : (await deps.snapshots.get(item.snapshotId!))?.data.find(r => r.id === item.memoryId && r.redacted !== true)
      // 清单算的时候包里有它、改前快照在：此刻没有了（包或快照被换掉、清掉）就停下，记录留在进行中
      if (base === undefined) throw new Error(`还原要写回的 ${item.memoryId} 在运行前包或改前快照里找不到了`)
      // 被拿回来的放回包里的主题（那个主题此刻还在时）；不在就按缺省规则放
      const place = item.place !== undefined && item.place.topic !== UNSORTED_TITLE && topics !== undefined
        && topicsNamed(readIndex(topics).topics, item.place.topic).length > 0 ? item.place.topic : undefined
      const op = place === undefined ? undefined : store.newOp({ topic: { kind: 'choose', name: place, maxTopics: Infinity } })
      guard()
      const written = await store.update({ id: item.memoryId, workspacePath: base.workspacePath }, current => withKept(base, current, item.isRecallKept === true), scope, op)
      if (op !== undefined) await store.finishOp(op, written)
    }
    for (const item of writing) {
      if (item.place === undefined) continue
      guard()
      await this.placeBack(scope, item.memoryId, item.place)
    }
    for (const item of record.items.filter(i => i.action === 'recently-deleted')) {
      const current = await store.get(item.memoryId, scope)
      // 能重复执行：「继续还原」时已经移进最近删除的不再拍、不再删
      if (current?.status !== 'active') continue
      guard()
      const now = this.opts.now()
      // 先拍删除前快照：之后从最近删除单独恢复拿到的是最后的内容
      await deps.snapshots.capture({ operation: 'pre-forget', description: '还原记忆梦境的运行，移到最近删除前', records: [current] }, now)
      await store.softDelete(current, { at: scope, now })
    }
    const dreamOps = new Set(record.dreamOps)
    for (const item of writing) {
      const found = await store.locate(item.memoryId, scope)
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
      const found = await store.locate(memoryId, scope)
      if (found === undefined) continue
      const layer = layerOfFound(found)
      for (const version of (await store.history.list(layer, memoryId)).versions) {
        if (!version.writes.some(w => w.op === op)) continue
        guard()
        await store.history.remove(layer, memoryId, version.versionId)
      }
    }
    guard()
    await store.maintain(scope)
    await this.markRestored(scope, record.chains, this.opts.now())
    await this.writeJson(scope, RESTORE_FILE, { ...record, state: 'completed' })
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

  /** 给这几串的说明写上（at 为空时清掉）还原完成的时刻。 */
  private async markRestored(scope: Scope, chains: readonly string[], at: number | undefined): Promise<void> {
    for (const { chainId, note } of await this.notesOf(scope)) {
      if (!chains.includes(chainId)) continue
      const { restoredAt: _was, ...rest } = note
      await this.writeNote(scope, chainId, at === undefined ? rest : { ...rest, restoredAt: at })
    }
  }

  /** 这个范围的还原记录；没有时为空。读不出、对不上格式的照旧抛出。 */
  private readRecord(scope: Scope): Promise<RestoreRecord | undefined> {
    return this.readRecordIn(this.dirOf(scope))
  }

  private async readRecordIn(dir: string): Promise<RestoreRecord | undefined> {
    let raw: string
    try {
      raw = await readFile(join(dir, RESTORE_FILE), 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw err
    }
    return restoreRecordSchema.parse(JSON.parse(raw))
  }

  /**
   * 清一个范围目录里的运行前包：过了保留期的删掉，剩下的按拍的时刻只留最新的 keep 份；pinned 里的串不删。说明留着。
   * 拍的时刻取说明里的 takenAt；说明没补上 takenAt（包改名到位之后、写说明之前停下）或读不出的，取包文件的修改时刻。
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
   * 没拍过的不删：开串到拍包之间、读不全停下等重试的串，批次条目还没建（第一次写时才建），删了说明这一串就再也拍不上包。
   */
  private async dropNotes(dir: string, notes: readonly ChainNote[], now: number, ledger: ReadonlyMap<string, PendingDecision>): Promise<void> {
    const names = new Set(await readdir(dir).catch(noDir))
    const retentionMs = this.opts.retentionMs()
    for (const { chainId, note } of notes) {
      if (note.takenAt === undefined || names.has(`${chainId}.tgz`)) continue
      const isSpent = note.runIds.every(id => {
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
    const note = dreamSnapshotNoteSchema.parse(JSON.parse(text))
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
    for (const b of broken) this.opts.log.warn(`[plastic-memory] 运行前快照的说明文件读不出，跳过：${b.path}`, b.error)
  }

  private writeNote(scope: Scope, chainId: string, note: DreamSnapshotNote): Promise<void> {
    return this.writeJson(scope, `${chainId}.json`, note)
  }

  private async writeJson(scope: Scope, name: string, value: unknown): Promise<void> {
    const dir = this.dirOf(scope)
    await mkdir(dir, { recursive: true })
    await this.opts.atomicWrite(join(dir, name), `${JSON.stringify(value)}\n`)
  }
}
