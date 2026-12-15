import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { z } from 'zod'
import type { MemoryStore } from '../store.ts'
import type { MemoryLogger } from '../storage/table.ts'
import { scopeKey, type Scope } from '../scope.ts'
import type { PendingDecisionsStore } from './decisions.ts'
import type { PendingDecision } from './schema.ts'
import { isUndoExpired } from './undo-rules.ts'

/**
 * 记忆梦境的运行前快照：一串运行（让路、出错之后的续跑算同一串）第一次可能写记忆之前，给运行所在的范围拍一份整份的包，
 * 还原时回到它。包里有什么、怎么拍见 storage/scope-pack.ts；这里管一串的说明、什么时候拍、留几份、什么时候删。
 *
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.tgz    运行前包
 *   .state/dream-snapshots/<sha1(范围键)>/<串的第一个运行 id>.json   说明（dreamSnapshotNoteSchema）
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
})
export type DreamSnapshotNote = z.infer<typeof dreamSnapshotNoteSchema>

export interface DreamSnapshotsOptions {
  /** 运行前快照的目录（`<记忆根>/.state/dream-snapshots`）。 */
  dir: string
  store: Pick<MemoryStore, 'packScope' | 'clearAbandonedTmp'>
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
    const hasReceipts = listing.entries.some(e => runIds.has(e.id)
      && ((e.changes?.length ?? 0) > 0 || (e.indexRun?.receipts.length ?? 0) > 0 || (e.recoveredVersions?.length ?? 0) > 0))
    if (!hasReceipts) await rm(join(this.dirOf(scope), `${chainId}.tgz`), { force: true })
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
      await this.pruneDir(dir, notes, now, Infinity)
      if (ledger.isComplete) await this.dropNotes(dir, notes, now, new Map(ledger.entries.map(e => [e.id, e])))
    }
  }

  /** 运行记录合成一串用：各范围说明里的运行 id → 它那一串的 id（第一个运行 id）。说明的范围键和目录名对不上的不认，读不出的跳过并告警。 */
  async chains(): Promise<Map<string, string>> {
    const out = new Map<string, string>()
    for (const name of await readdir(this.opts.dir).catch(noDir)) {
      const { notes, broken } = await this.notesIn(join(this.opts.dir, name))
      this.warnBroken(broken)
      for (const { chainId, note } of notes) for (const runId of note.runIds) out.set(runId, chainId)
    }
    return out
  }

  /**
   * 清一个范围目录里的运行前包：过了保留期的删掉，剩下的按拍的时刻只留最新的 keep 份。说明留着。
   * 拍的时刻取说明里的 takenAt；说明没补上 takenAt（包改名到位之后、写说明之前停下）或读不出的，取包文件的修改时刻。
   */
  private async pruneDir(dir: string, notes: readonly ChainNote[], now: number, keep: number): Promise<void> {
    const takenAt = new Map(notes.map(n => [n.chainId, n.note.takenAt]))
    const packs: Array<{ name: string; at: number }> = []
    for (const name of await readdir(dir).catch(noDir)) {
      const chainId = PACK_NAME_RE.exec(name)?.[1]
      if (chainId === undefined) continue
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

  private warnBroken(broken: readonly BrokenNote[]): void {
    for (const b of broken) this.opts.log.warn(`[plastic-memory] 运行前快照的说明文件读不出，跳过：${b.path}`, b.error)
  }

  private async writeNote(scope: Scope, chainId: string, note: DreamSnapshotNote): Promise<void> {
    const dir = this.dirOf(scope)
    await mkdir(dir, { recursive: true })
    await this.opts.atomicWrite(join(dir, `${chainId}.json`), `${JSON.stringify(note)}\n`)
  }
}
