import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { inTransaction, isSqliteBusy, isSqliteCorrupt, loadSqliteQuietly, type SqliteModule } from './root-lock.ts'
import { describeError } from './state-files.ts'
import type { MemoryLogger } from './table.ts'
import type { SearchConditions } from '../search/search-conditions.ts'

/**
 * 对话记录库：从会话日志算出来的原话段，供原话检索用。一个 SQLite 库，放在记忆根之外、每台机器一份，删了能从会话日志整份重建。
 * 这里只管库：收已经算好的行，记水位，查询。读会话、判断哪些消息该收、分词都在调用方。
 *
 * - 代（generation）：库里的行都属于某一代，一代对应一组规则版本（切段、分词、收录）。规则变了开新的一代从头建，
 *   建好之前查询继续读旧的一代，建好再切过去、删掉旧的。读的一代和写的一代是同一个时，就是普通的边建边用。
 * - 会话修订号：每个会话在每一代里有一个修订号。会话被移出库（会话没了、用户不让回看）时行删掉、换修订号、留下记号；
 *   手里拿着旧修订号的批次提交不进来，删掉的不会被写回。
 * - 批次：一批里的段、轮次边界和水位在同一个事务里；提交时核对这一代还在、修订号没变、水位就是这一批起算的那个，
 *   对不上整批不要。水位因此只往前走，两个进程同时追同一个会话也不会写出重复的段。
 * - 库里是对话原文：删掉的行当场抹掉（secure_delete），不用 WAL，免得删掉的对话留在日志文件里。
 * - 库打不开、被占着、坏了、盘满了，都抛 DialogueStoreUnavailable，调用方这一次只查记忆。坏了的库删掉，下次重建；
 *   结构不对的库在原文件里用一个事务清空重建（事务里再核对一遍，别的进程已经建好就不动）；被占着的不动。
 */

const SCHEMA_VERSION = 2
/** 降级时旧版本会检查这张表的列，空表也要保留原结构。 */
const CREATE_FULL_TEXT = "CREATE VIRTUAL TABLE messages_fts USING fts5(w, b, c, tokenize = 'unicode61')"

/** 库忙时最多等这么久：调用是同步的，等的时候整个进程都停着。调用方拿到「忙」自己隔一会儿再试。 */
const BUSY_TIMEOUT_MS = 200

/** 决定库里的行长什么样的三样规则版本：打开库时按这组版本判断能否沿用正文。 */
export interface DialogueVersions {
  segmentRule: number
  tokenizer: number
  intake: number
}

/** 库的一代。dictionary 是提交批次时核对的词典内容标识，没有词典时为空串。 */
export interface DialogueGeneration {
  gen: number
  versions: DialogueVersions
  dictionary: string
  /** 待建的会话都建完过一次。之后新出现的会话照常补，不会变回 false。 */
  isComplete: boolean
}

/**
 * 库的状态：none 还没建；building 第一次在建，建好的部分可以查；ready 可用；rebuilding 规则变了在重建，查询读旧的一代。
 * read 是查询读的一代，write 是新行写进的一代；不在重建时两者是同一个。
 */
export type DialogueStoreState =
  | { status: 'none' }
  | { status: 'building' | 'ready' | 'rebuilding'; read: DialogueGeneration; write: DialogueGeneration }

/** 只读看一眼的结果：第一次在建时带上已建好的会话数。 */
export type DialogueStoreProbe =
  | { status: 'none' | 'ready' | 'rebuilding' }
  | { status: 'building'; sessions: number }

/** 一段原话。 */
export interface DialogueSegmentInput {
  turnSeq: number
  seq: number
  segment: number
  at?: number
  speaker: string
  text: string
}

/** 一个会话的一批：从 fromWatermark 起算、算到 watermark 为止的全部段和轮次边界。 */
export interface DialogueBatch {
  gen: number
  sessionId: string
  /** 开始追这个会话时拿到的修订号。 */
  revision: number
  /** 开始收这一批时的词典，分词器降级时给空串。和这一代记的不一样（别人换了词典）整批不要。 */
  dictionary: string
  /** 这一批起算时的水位：库里的水位不是它，说明别人已经提交过，这一批不要。 */
  fromWatermark: number
  watermark: number
  segments: readonly DialogueSegmentInput[]
  turns: ReadonlyArray<{ turnSeq: number; at?: number }>
}

/** 整个会话不收（分不清哪些消息是它自己的）时记下的水位，和「还一条没收到」的 -1 分开。 */
export const SKIPPED_WATERMARK = -2

/**
 * 会话在库里的进度。watermark：收到的最后一条事件的序号，还一条没收到是 -1，整个不收是 SKIPPED_WATERMARK。
 * isRemoved：已移出库（会话没了或不让回看），要重新收得先 startSession。
 */
export interface DialogueSessionState {
  watermark: number
  revision: number
  isRemoved: boolean
  /** 最近一次完整读取之前观察到的日志字节数；尚未记过为 null。 */
  logSize: number | null
}

/** 会话自己的两样属性，查询时用来筛。 */
export interface DialogueSessionInfo {
  cwd: string | undefined
  isSubagent: boolean
}

/** 库里的一段原话。 */
export interface DialogueSegmentRecord {
  sessionId: string
  turnSeq: number
  seq: number
  segment: number
  at: number | undefined
  speaker: string
  text: string
}

/** 取邻居时与候选共用的上下文排除条件。 */
export interface DialogueSearchOptions {
  /** 当前会话中已在模型上下文里的消息，在取邻居前排除。 */
  excludeMessages?: { sessionId: string; seqs: readonly number[] }
}

/** 邻居的第零段和它所属消息的总段数。 */
export type DialogueNeighbor = DialogueSegmentRecord & { segmentCount: number }

/**
 * 按消息有界读段：读开头 readSegments 段就判得出，count 给出其中要保留的段数。
 * 规则由检索层定（切段上限在那里），存储层只按它读有界的一截。
 */
export interface MessageIndexRule {
  readSegments: number
  count(texts: readonly string[]): number
}

/** 目标两侧最近的消息及再外一条的序号；查不到的项省略。 */
export interface DialogueNeighbors {
  before?: DialogueNeighbor
  beforeBeyond?: number
  after?: DialogueNeighbor
  afterBeyond?: number
}

/** 已收了多少：sessions 是收过且不在待建队列里的会话数，queued 是还在排队的，coveredUntil 是库里最晚一段的时刻。 */
export interface DialogueCoverage {
  sessions: number
  queued: number
  coveredUntil: number | undefined
}

/** 原话这一路这一次用不了。busy：库正被别的连接占着，过一会儿再试；其余：库打不开或读写失败。 */
export class DialogueStoreUnavailable extends Error {
  readonly isBusy: boolean
  constructor(reason: string, isBusy = false) {
    super(`对话记录库这一次用不了：${reason}`)
    this.name = 'DialogueStoreUnavailable'
    this.isBusy = isBusy
  }
}

export interface DialogueRecordStoreOptions {
  /** 库文件的路径（接线层给 localStateDir 下的那个）。 */
  path: string
  log: MemoryLogger
  /** 只为测试注入：加载 node:sqlite。返回 undefined 或抛错按不可用处理。 */
  loadSqlite?: () => SqliteModule | undefined
}

interface GenRow { gen: number; segment_rule: number; tokenizer: number; intake: number; dictionary: string; is_read: number; is_complete: number }

const toGeneration = (r: GenRow): DialogueGeneration => ({
  gen: r.gen, versions: { segmentRule: r.segment_rule, tokenizer: r.tokenizer, intake: r.intake }, dictionary: r.dictionary, isComplete: r.is_complete === 1,
})
const isSameVersions = (a: DialogueVersions, b: DialogueVersions) => a.segmentRule === b.segmentRule && a.tokenizer === b.tokenizer && a.intake === b.intake

/** 按代存行的几张表：删一代、删一个会话都照这个顺序走。 */
const SESSION_TABLES = ['turns', 'queue'] as const

export class DialogueRecordStore {
  private readonly path: string
  private readonly log: MemoryLogger
  private readonly loadSqlite: () => SqliteModule | undefined
  private db: DatabaseSync | undefined
  private warnedReason: number | string | undefined

  constructor(opts: DialogueRecordStoreOptions) {
    // 懒打开：构造不做 I/O
    this.path = opts.path
    this.log = opts.log
    this.loadSqlite = opts.loadSqlite ?? loadSqliteQuietly
  }

  /** 库现在的状态。库文件还不存在时不建它。 */
  state(): DialogueStoreState {
    if (this.db === undefined && !existsSync(this.path)) return { status: 'none' }
    return this.run(db => stateOf(db))
  }

  /**
   * 只读看一眼库的状态，给设置页显示用：另开一条只读连接，只查不写，用完就关，不用也不留共享连接。
   * 库文件不存在回 none；打不开、损坏、结构版本不同都不修不删，抛「这一次用不了」。
   */
  probe(): DialogueStoreProbe {
    if (!existsSync(this.path)) return { status: 'none' }
    let sqlite: SqliteModule | undefined
    try {
      sqlite = this.loadSqlite()
    } catch {
      sqlite = undefined
    }
    if (sqlite === undefined) throw new DialogueStoreUnavailable('node:sqlite 不可用')
    let db: DatabaseSync | undefined
    try {
      db = new sqlite.DatabaseSync(this.path, { readOnly: true })
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
      const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
      // 0：文件建了、表还没建成
      if (version === 0) return { status: 'none' }
      if (version !== SCHEMA_VERSION) throw new SchemaMismatchError(version)
      const state = stateOf(db)
      if (state.status !== 'building') return { status: state.status }
      return { status: 'building', sessions: coverageOf(db, state.read.gen).sessions }
    } catch (err) {
      throw isSqliteBusy(err) ? new DialogueStoreUnavailable('正被别的连接占着', true) : new DialogueStoreUnavailable(describeError(err))
    } finally {
      if (db !== undefined) closeQuietly(db)
    }
  }

  /**
   * 准备好按这组规则写：没有库就建，规则和正在写的那一代不一样就开新的一代。sessionStore 是会话日志所在的位置，
   * 和库里记的不一样说明这是别处的会话建的库，整库清掉从头来。返回准备好之后的状态。
   */
  prepare(versions: DialogueVersions, dictionary: string, sessionStore: string): DialogueStoreState {
    // 先只读看一眼：不用写就不拿写锁。要写时进事务再看一次，期间别人可能已经改了
    return this.run(db => preparedWithoutWrite(db, versions, sessionStore) ?? inTransaction(db, () => {
      const unchanged = preparedWithoutWrite(db, versions, sessionStore)
      if (unchanged !== undefined) return unchanged
      // 版本三写过旧全文行，见到就登记清理
      if (generations(db).some(g => g.tokenizer === 3)) db.exec("INSERT OR REPLACE INTO meta VALUES ('retire_fts', 'pending')")
      // 同一份正文可以直接沿用。必须在收下一批前改完读写两代，装回旧版本才会重建它依赖的全文行。
      if (versions.tokenizer === 4) {
        db.prepare('UPDATE generations SET tokenizer = 4 WHERE tokenizer = 3 AND segment_rule = ? AND intake = ?')
          .run(versions.segmentRule, versions.intake)
      }
      const recorded = (db.prepare("SELECT value FROM meta WHERE key = 'session_store'").get() as { value: string } | undefined)?.value
      if (recorded !== sessionStore) {
        if (recorded !== undefined) for (const g of generations(db)) dropGeneration(db, g.gen)
        db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('session_store', ?)").run(sessionStore)
      }
      const before = stateOf(db)
      if (before.status !== 'none' && isSameVersions(before.write.versions, versions)) return before
      const insert = db.prepare('INSERT INTO generations(gen, segment_rule, tokenizer, intake, dictionary, is_read, is_complete) VALUES (?, ?, ?, ?, ?, ?, 0)')
      // 代号不复用（清空换库之后也接着往上数）：手里还拿着旧代号的人提交不进来
      const last = Number((db.prepare("SELECT value FROM meta WHERE key = 'last_gen'").get() as { value: string } | undefined)?.value ?? 0)
      const nextGen = Math.max(last, ...generations(db).map(g => g.gen)) + 1
      db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES ('last_gen', ?)").run(String(nextGen))
      if (before.status === 'none') {
        insert.run(nextGen, versions.segmentRule, versions.tokenizer, versions.intake, dictionary, 1)
        return stateOf(db)
      }
      // 重建到一半规则又变了：那半代没用了
      if (before.status === 'rebuilding') dropGeneration(db, before.write.gen)
      // 第一次还没建完规则就变了：建好的那部分是旧规则算的，留着也要整份重算，直接换掉
      const isReplacingRead = !before.read.isComplete
      if (isReplacingRead) dropGeneration(db, before.read.gen)
      insert.run(nextGen, versions.segmentRule, versions.tokenizer, versions.intake, dictionary, isReplacingRead ? 1 : 0)
      return stateOf(db)
    }))
  }

  /**
   * 这一代待建的会话都建完了。它是重建出来的新一代时，查询从此读它，旧的一代连行一起删掉。
   * 队里还有 stillQueued 之外的会话（别人刚排进来的），或这一代已经不是正在写的那一代，什么都不做，返回 false。
   * 队列在同一个事务里看：看完到切换之间别人排不进来。
   */
  completeBuild(gen: number, stillQueued: readonly string[] = []): boolean {
    return this.run(db => inTransaction(db, () => {
      const state = stateOf(db)
      if (state.status === 'none' || state.write.gen !== gen) return false
      const allowed = new Set(stillQueued)
      const queued = db.prepare('SELECT session_id FROM queue WHERE gen = ?').all(gen) as Array<{ session_id: string }>
      if (queued.some(q => !allowed.has(q.session_id))) return false
      db.prepare('UPDATE generations SET is_complete = 1, is_read = 1 WHERE gen = ?').run(gen)
      for (const g of generations(db)) if (g.gen !== gen) dropGeneration(db, g.gen)
      return true
    }))
  }

  /**
   * 记下新词典，之后只收按新词典算的批。
   * 已经是这个词典返回 true 不动；这一代不在了返回 false。
   */
  beginDictionary(gen: number, dictionary: string): boolean {
    return this.run(db => inTransaction(db, () => {
      const row = db.prepare('SELECT dictionary FROM generations WHERE gen = ?').get(gen) as { dictionary: string } | undefined
      if (row === undefined) return false
      if (row.dictionary !== dictionary) db.prepare('UPDATE generations SET dictionary = ? WHERE gen = ?').run(dictionary, gen)
      return true
    }))
  }

  /** 会话在这一代里的进度；没收过返回 undefined。 */
  session(gen: number, sessionId: string): DialogueSessionState | undefined {
    return this.run(db => sessionOf(db, gen, sessionId))
  }

  /**
   * 开始（或接着）收一个会话，返回它的水位、修订号和日志大小。没收过的从 -1 起；移出过的换一个修订号从头收。
   * 这一代不在了返回 undefined。
   */
  startSession(gen: number, sessionId: string, info: DialogueSessionInfo): DialogueSessionState | undefined {
    // 先只读看一眼：不用写就不拿写锁。要写时进事务再看一次，期间别人可能已经改了
    return this.run(db => sessionWithoutWrite(db, gen, sessionId, info) ?? inTransaction(db, () => {
      if (!hasGeneration(db, gen)) return undefined
      const unchanged = sessionWithoutWrite(db, gen, sessionId, info)
      if (unchanged !== undefined) return unchanged
      const existing = sessionOf(db, gen, sessionId)
      const cwd = info.cwd ?? null
      const isSubagent = info.isSubagent ? 1 : 0
      if (existing !== undefined && !existing.isRemoved) {
        db.prepare('UPDATE sessions SET cwd = ?, is_subagent = ? WHERE gen = ? AND session_id = ?').run(cwd, isSubagent, gen, sessionId)
        return existing
      }
      const revision = newRevision()
      db.prepare('INSERT OR REPLACE INTO sessions(gen, session_id, watermark, revision, cwd, is_subagent, is_removed) VALUES (?, ?, -1, ?, ?, ?, 0)')
        .run(gen, sessionId, revision, cwd, isSubagent)
      return { watermark: -1, revision, isRemoved: false, logSize: null }
    }))
  }

  /**
   * 把一个会话移出库（会话没了，或用户不让回看）：各代里它的段、轮次边界、排队记录都删掉，
   * 换修订号并留下记号。正在追它的批次因此提交不进来。
   */
  removeSession(sessionId: string): void {
    this.run(db => inTransaction(db, () => {
      deleteSessionRows(db, sessionId)
      const mark = db.prepare('UPDATE sessions SET watermark = -1, revision = ?, is_removed = 1 WHERE gen = ? AND session_id = ?')
      for (const g of generations(db)) mark.run(newRevision(), g.gen, sessionId)
    }))
  }

  /**
   * 记下这个会话整个不收：只在还一条没收到时记，修订号对不上（期间被移出、重收过）就不记。
   * 记了之后照旧可以再收：起算水位是 SKIPPED_WATERMARK，之后的事件都算新的。
   */
  markSkipped(gen: number, sessionId: string, revision: number): void {
    this.run(db => {
      db.prepare('UPDATE sessions SET watermark = ? WHERE gen = ? AND session_id = ? AND revision = ? AND is_removed = 0 AND watermark = -1')
        .run(SKIPPED_WATERMARK, gen, sessionId, revision)
    })
  }

  /** 这一代里收过、没被移出的会话 id。对账时拿它和现有的会话比。 */
  sessionIds(gen: number): string[] {
    return this.run(db => (db.prepare('SELECT session_id FROM sessions WHERE gen = ? AND is_removed = 0 ORDER BY session_id').all(gen) as Array<{ session_id: string }>).map(r => r.session_id))
  }

  /** 符合时间和说话人的消息，按会话归好。没有时刻的消息不符合任何时间条件。 */
  messageSeqsIn(gen: number, { after, before, role }: SearchConditions): Map<string, Set<number>> {
    const wanted = [['at >= ?', after], ['at < ?', before], ['speaker = ?', role]].filter((pair): pair is [string, string | number] => pair[1] !== undefined)
    return this.run(db => {
      const found = new Map<string, Set<number>>()
      const rows = db.prepare(`SELECT session_id, seq FROM segments WHERE gen = ? AND segment = 0${wanted.map(([sql]) => ` AND ${sql}`).join('')}`)
        .all(gen, ...wanted.map(([, value]) => value)) as Array<{ session_id: string; seq: number }>
      for (const { session_id: id, seq } of rows) {
        if (!found.has(id)) found.set(id, new Set())
        found.get(id)!.add(seq)
      }
      return found
    })
  }

  /** 对账只取已收过事件的会话。空轮也有水位，不能从段表反推。 */
  keywordSessions(gen: number): Array<{ sessionId: string; revision: number; watermark: number }> {
    return this.run(db => db.prepare(`SELECT session_id AS sessionId, revision, watermark FROM sessions
      WHERE gen = ? AND is_removed = 0 AND watermark >= 0`).all(gen) as Array<{ sessionId: string; revision: number; watermark: number }>)
  }

  /** 只给待补的会话排序。按会话序号倒着找最后一条带时刻的消息，没有时刻的排在末尾。 */
  recentSessions(gen: number, sessionIds: readonly string[]): string[] {
    return this.run(db => db.prepare(`SELECT value FROM json_each(?) ids ORDER BY (
      SELECT at FROM segments WHERE gen = ? AND session_id = ids.value AND at IS NOT NULL
      ORDER BY seq DESC, segment DESC LIMIT 1
    ) DESC`).all(JSON.stringify(sessionIds), gen).map(row => row.value as string))
  }

  /**
   * 提交一批。这一代不在了、会话被移出过或换了修订号、库里的水位不是这一批起算的那个，都整批不要，返回 false。
   * 一条消息的全部段要在同一批里：水位推过去之后，这条消息不会再被处理。
   */
  commitBatch(batch: DialogueBatch): boolean {
    return this.run(db => inTransaction(db, () => {
      const generation = db.prepare('SELECT dictionary FROM generations WHERE gen = ?').get(batch.gen) as { dictionary: string } | undefined
      if (generation === undefined) return false
      if (batch.dictionary !== '' && batch.dictionary !== generation.dictionary) return false
      const session = sessionOf(db, batch.gen, batch.sessionId)
      if (session === undefined || session.isRemoved || session.revision !== batch.revision) return false
      if (session.watermark !== batch.fromWatermark || batch.watermark < batch.fromWatermark) return false
      const segment = db.prepare('INSERT INTO segments(gen, session_id, turn_seq, seq, segment, at, speaker, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      for (const s of batch.segments) {
        segment.run(batch.gen, batch.sessionId, s.turnSeq, s.seq, s.segment, s.at ?? null, s.speaker, s.text)
      }
      const turn = db.prepare('INSERT OR IGNORE INTO turns(gen, session_id, turn_seq, at) VALUES (?, ?, ?, ?)')
      for (const t of batch.turns) turn.run(batch.gen, batch.sessionId, t.turnSeq, t.at ?? null)
      db.prepare('UPDATE sessions SET watermark = ? WHERE gen = ? AND session_id = ?').run(batch.watermark, batch.gen, batch.sessionId)
      return true
    }))
  }

  /** 这一代未移出的会话及其日志大小；null 表示还没有完整读取的大小记录。 */
  sessionLogSizes(gen: number): Map<string, number | null> {
    return this.run(db => new Map((db.prepare('SELECT session_id, log_size FROM sessions WHERE gen = ? AND is_removed = 0 ORDER BY session_id').all(gen) as Array<{ session_id: string; log_size: number | null }>).map(r => [r.session_id, r.log_size])))
  }

  /** 完整读取后记下读前的大小；修订号变了或会话移出后不写。调用方先排除大小未变的情况，免拿写锁。 */
  recordLogSize(gen: number, sessionId: string, revision: number, size: number): void {
    this.run(db => {
      db.prepare('UPDATE sessions SET log_size = ? WHERE gen = ? AND session_id = ? AND revision = ? AND is_removed = 0')
        .run(size, gen, sessionId, revision)
    })
  }

  /** 把会话排进这一代的待建队列，已经在队里的不重复排。 */
  enqueue(gen: number, sessionIds: readonly string[]): void {
    this.run(db => inTransaction(db, () => {
      if (!hasGeneration(db, gen)) return
      const insert = db.prepare('INSERT OR IGNORE INTO queue(gen, session_id) VALUES (?, ?)')
      for (const id of sessionIds) insert.run(gen, id)
    }))
  }

  /** 待建队列最前面的几个会话，按排进来的先后。 */
  queued(gen: number, limit: number): string[] {
    return this.run(db => (db.prepare('SELECT session_id FROM queue WHERE gen = ? ORDER BY position LIMIT ?').all(gen, limit) as Array<{ session_id: string }>).map(r => r.session_id))
  }

  /** 待建队列里排在 afterPosition 之后的几个会话，带上各自的位置：一个个往后翻用。 */
  queuedAfter(gen: number, afterPosition: number, limit: number): Array<{ position: number; sessionId: string }> {
    return this.run(db => (db.prepare('SELECT position, session_id FROM queue WHERE gen = ? AND position > ? ORDER BY position LIMIT ?').all(gen, afterPosition, limit) as Array<{ position: number; session_id: string }>)
      .map(r => ({ position: r.position, sessionId: r.session_id })))
  }

  /** 这个会话在不在这一代的待建队列里。 */
  isQueued(gen: number, sessionId: string): boolean {
    return this.run(db => db.prepare('SELECT 1 FROM queue WHERE gen = ? AND session_id = ?').get(gen, sessionId) !== undefined)
  }

  /** 这个会话建完了（或不用建了），从待建队列里拿掉。 */
  dequeue(gen: number, sessionId: string): void {
    this.run(db => { db.prepare('DELETE FROM queue WHERE gen = ? AND session_id = ?').run(gen, sessionId) })
  }

  coverage(gen: number): DialogueCoverage {
    return this.run(db => coverageOf(db, gen))
  }

  /**
   * 关键词索引建完后每次清四十行，返回是否还有下一步。关掉旧表自己的逐词抹除后，一批通常只占几毫秒。
   * 最后一次删表才抹掉残留词，和重建空表、撤掉标记一起提交。旧版本缺这张表会清掉整个库。
   */
  retireFullTextStep(): boolean {
    return this.run(db => {
      const phase = db.prepare("SELECT value FROM meta WHERE key = 'retire_fts'").get()?.value
      if (phase === undefined) return false
      return inTransaction(db, () => {
        if (phase === 'pending') {
          db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('secure-delete', 0)")
          db.exec("UPDATE meta SET value = 'clearing' WHERE key = 'retire_fts'")
        }
        const deleted = db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages_fts LIMIT 40)').run()
        if (deleted.changes) return true
        db.exec('DROP TABLE messages_fts')
        db.exec(CREATE_FULL_TEXT)
        db.exec("DELETE FROM meta WHERE key = 'retire_fts'")
        return false
      })
    })
  }

  /** 一个会话里序号在 [fromSeq, toSeq] 的段，按序号、段序号排。拼前后文、按引用展开时用。 */
  segmentsOf(gen: number, sessionId: string, fromSeq: number, toSeq: number): DialogueSegmentRecord[] {
    return this.run(db => (db.prepare('SELECT session_id, turn_seq, seq, segment, at, speaker, CAST(text AS BLOB) AS text FROM segments WHERE gen = ? AND session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq, segment')
      .all(gen, sessionId, fromSeq, toSeq) as unknown as SegmentRow[]).map(toSegment))
  }

  /** 按会话消息序号向后读一批。第零段标记消息开头，换代或重建后行号会变。 */
  messageSeqsAfter(gen: number, sessionId: string, after: number, limit: number): number[] {
    return this.run(db => db.prepare('SELECT seq FROM segments WHERE gen = ? AND session_id = ? AND seq > ? AND segment = 0 ORDER BY seq LIMIT ?')
      .all(gen, sessionId, after, limit).map(row => Number(row.seq)))
  }

  /** 序号在 after 之后、到 maxSeq 为止、有第 segment 段的消息，按序号排。 */
  longMessageSeqs(gen: number, sessionId: string, after: number, maxSeq: number, segment: number): number[] {
    return this.run(db => db.prepare('SELECT seq FROM segments WHERE gen = ? AND session_id = ? AND seq > ? AND seq <= ? AND segment = ? ORDER BY seq')
      .all(gen, sessionId, after, maxSeq, segment).map(row => Number(row.seq)))
  }

  /**
   * 一条消息开头保留的段（按段序号）和它的总段数：正文只读开头 rule.readSegments 段，总段数数行得到，同一条语句里读。
   * 消息不在了交回空段、总段数 0。
   */
  indexedSegmentsOf(gen: number, sessionId: string, seq: number, rule: MessageIndexRule): { segments: DialogueSegmentRecord[]; segmentCount: number } {
    return this.run(db => {
      const rows = db.prepare(`SELECT session_id, turn_seq, seq, segment, at, speaker, CAST(text AS BLOB) AS text,
          (SELECT COUNT(*) FROM segments WHERE gen = ?1 AND session_id = ?2 AND seq = ?3) AS segment_count
        FROM segments WHERE gen = ?1 AND session_id = ?2 AND seq = ?3 ORDER BY segment LIMIT ?4`)
        .all(gen, sessionId, seq, rule.readSegments) as unknown as Array<SegmentRow & { segment_count: number }>
      const head = rows.map(toSegment)
      return { segments: head.slice(0, rule.count(head.map(s => s.text))), segmentCount: rows[0]?.segment_count ?? 0 }
    })
  }

  /** 按序号找目标两侧的用户或助手消息。键为 JSON.stringify([sessionId, seq])，没有邻居的目标对应空对象。 */
  neighborsOf(gen: number, targets: readonly { sessionId: string; seq: number }[], opts: Pick<DialogueSearchOptions, 'excludeMessages'>): Map<string, DialogueNeighbors> {
    const result = new Map<string, DialogueNeighbors>(targets.map(({ sessionId, seq }) => [JSON.stringify([sessionId, seq]), {}]))
    if (result.size === 0) return result
    return this.run(db => {
      const args: Record<string, number | string> = { $gen: gen, $targets: JSON.stringify(targets) }
      const { excludeMessages } = opts
      const exclude = excludeMessages === undefined ? '' : 'AND NOT (s.session_id = $excludeSession AND s.seq IN (SELECT value FROM json_each($excludeSeqs)))'
      if (excludeMessages !== undefined) {
        args.$excludeSession = excludeMessages.sessionId
        args.$excludeSeqs = JSON.stringify(excludeMessages.seqs)
      }
      // 每次沿会话内的序号范围取一两行，只读取最近邻居的正文和段数。
      const selectSide = (side: 'before' | 'after') => {
        const comparison = side === 'before' ? '<' : '>'
        const order = side === 'before' ? 'DESC' : 'ASC'
        const nearest = (column: 'id' | 'seq') => `SELECT s.${column} FROM segments s
          WHERE s.gen = $gen AND s.session_id = t.session_id AND s.seq ${comparison} t.seq
            AND s.segment = 0 AND s.speaker IN ('user', 'assistant') ${exclude}
          ORDER BY s.seq ${order} LIMIT 1`
        return `SELECT t.seq AS target_seq, '${side}' AS side,
          (${nearest('id')}) AS neighbor_id, (${nearest('seq')} OFFSET 1) AS beyond
          FROM targets t`
      }
      const rows = db.prepare(`WITH targets AS (
          SELECT json_extract(value, '$.sessionId') AS session_id, json_extract(value, '$.seq') AS seq FROM json_each($targets)
        ), neighbors AS (
          ${selectSide('before')} UNION ALL ${selectSide('after')}
        )
        SELECT n.target_seq, n.side, n.beyond, s.session_id, s.turn_seq, s.seq, s.segment, s.at, s.speaker,
          CAST(s.text AS BLOB) AS text,
          (SELECT COUNT(*) FROM segments WHERE gen = s.gen AND session_id = s.session_id AND seq = s.seq) AS segment_count
        FROM neighbors n JOIN segments s ON s.id = n.neighbor_id`).all(args) as unknown as Array<SegmentRow & {
          target_seq: number; side: 'before' | 'after'; beyond: number | null; segment_count: number
        }>
      for (const row of rows) {
        const neighbors = result.get(JSON.stringify([row.session_id, row.target_seq]))!
        neighbors[row.side] = { ...toSegment(row), segmentCount: row.segment_count }
        if (row.beyond !== null) neighbors[row.side === 'before' ? 'beforeBeyond' : 'afterBeyond'] = row.beyond
      }
      return result
    })
  }

  /** 一个会话的轮次边界，按先后；没有文本的空轮也在。 */
  turnsOf(gen: number, sessionId: string): Array<{ turnSeq: number; at: number | undefined }> {
    return this.run(db => (db.prepare('SELECT turn_seq, at FROM turns WHERE gen = ? AND session_id = ? ORDER BY turn_seq').all(gen, sessionId) as Array<{ turn_seq: number; at: number | null }>)
      .map(r => ({ turnSeq: r.turn_seq, at: r.at ?? undefined })))
  }

  /** 关连接、删库文件。之后再用会从空库开始。删不掉会抛：用户要删的东西不能悄悄留着。 */
  destroy(): void {
    this.close()
    for (const suffix of FILE_SUFFIXES) rmSync(this.path + suffix, { force: true })
  }

  close(): void {
    const db = this.db
    this.db = undefined
    if (db !== undefined) closeQuietly(db)
  }

  /** 在库上执行。出任何错都关掉连接、抛「这一次用不了」；是库坏了就删掉，下次从空库重建。 */
  private run<T>(fn: (db: DatabaseSync) => T): T {
    const db = this.open()
    try {
      // 盘满时仍可能读成功；只有本次操作写成了行才算恢复，不计开库时的配置写入。
      const before = this.warnedReason === undefined ? undefined : (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
      const result = fn(db)
      if (before !== undefined && (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n > before) this.warnedReason = undefined
      return result
    } catch (err) {
      this.close()
      if (isSqliteCorrupt(err)) this.removeFiles()
      throw this.unavailable(err)
    }
  }

  private open(): DatabaseSync {
    if (this.db !== undefined) return this.db
    let sqlite: SqliteModule | undefined
    try {
      sqlite = this.loadSqlite()
    } catch {
      sqlite = undefined
    }
    if (sqlite === undefined) throw new DialogueStoreUnavailable('node:sqlite 不可用')
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      try {
        this.db = openStore(sqlite, this.path)
      } catch (err) {
        // 库文件损坏：库里的东西都能从会话日志重算，换新库。被占着或别的原因（权限、磁盘）不删
        if (!isSqliteCorrupt(err)) throw err
        this.removeFiles()
        this.db = openStore(sqlite, this.path)
      }
    } catch (err) {
      throw this.unavailable(err)
    }
    return this.db
  }

  private unavailable(err: unknown): DialogueStoreUnavailable {
    if (err instanceof DialogueStoreUnavailable) return err
    if (isSqliteBusy(err)) return new DialogueStoreUnavailable('正被别的连接占着', true)
    const message = describeError(err)
    const e = err as { code?: unknown; errcode?: unknown } | null | undefined
    const reason = e?.code === 'ERR_SQLITE_ERROR' && typeof e.errcode === 'number' ? e.errcode & 0xff : message
    if (reason !== this.warnedReason) {
      this.log.warn(`[plastic-memory] 对话记录库读写失败，这一次只查记忆：${this.path}（${message}）`)
      this.warnedReason = reason
    }
    return new DialogueStoreUnavailable(message)
  }

  private removeFiles(): void {
    for (const suffix of FILE_SUFFIXES) {
      try { rmSync(this.path + suffix, { force: true }) } catch { /* 删不掉：下次打开再试 */ }
    }
  }
}

interface SegmentRow { session_id: string; turn_seq: number; seq: number; segment: number; at: number | null; speaker: string; text: Uint8Array }

/** 正文按字节取回再解码：按文本取的话，遇到正文里的 NUL 字符会被截断。 */
const textOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8')
const toSegment = (r: SegmentRow) => ({ sessionId: r.session_id, turnSeq: r.turn_seq, seq: r.seq, segment: r.segment, at: r.at ?? undefined, speaker: r.speaker, text: textOf(r.text) })

const FILE_SUFFIXES = ['', '-journal', '-wal', '-shm'] as const

/** 修订号每次换一个随机数：会话移出再收回来之后，不会和别人手里的旧修订号撞上。 */
const newRevision = () => Math.floor(Math.random() * 2 ** 52) + 1

class SchemaMismatchError extends Error {
  constructor(version: number) {
    super(`库的结构版本是 ${version}，本插件用 ${SCHEMA_VERSION}`)
  }
}

function generations(db: DatabaseSync): GenRow[] {
  return db.prepare('SELECT gen, segment_rule, tokenizer, intake, dictionary, is_read, is_complete FROM generations ORDER BY gen').all() as unknown as GenRow[]
}

function hasGeneration(db: DatabaseSync, gen: number): boolean {
  return db.prepare('SELECT 1 FROM generations WHERE gen = ?').get(gen) !== undefined
}

function coverageOf(db: DatabaseSync, gen: number): DialogueCoverage {
  const count = (sql: string) => (db.prepare(sql).get(gen) as { n: number }).n
  const sessions = count('SELECT COUNT(*) AS n FROM sessions s WHERE s.gen = ? AND s.is_removed = 0 AND NOT EXISTS (SELECT 1 FROM queue q WHERE q.gen = s.gen AND q.session_id = s.session_id)')
  const queued = count('SELECT COUNT(*) AS n FROM queue WHERE gen = ?')
  const until = (db.prepare('SELECT MAX(at) AS at FROM segments WHERE gen = ?').get(gen) as { at: number | null }).at
  return { sessions, queued, coveredUntil: until ?? undefined }
}

function stateOf(db: DatabaseSync): DialogueStoreState {
  const all = generations(db)
  const read = all.find(g => g.is_read === 1)
  const write = all.at(-1)
  if (read === undefined || write === undefined) return { status: 'none' }
  const status = read.gen !== write.gen ? 'rebuilding' : read.is_complete === 1 ? 'ready' : 'building'
  return { status, read: toGeneration(read), write: toGeneration(write) }
}

/** 准备这一步不用写：库里记的会话日志位置就是这一处，正在写的那一代规则也和这次相同。不用写时返回当前状态，要写返回 undefined。 */
function preparedWithoutWrite(db: DatabaseSync, versions: DialogueVersions, sessionStore: string): DialogueStoreState | undefined {
  const recorded = (db.prepare("SELECT value FROM meta WHERE key = 'session_store'").get() as { value: string } | undefined)?.value
  if (recorded !== sessionStore) return undefined
  const state = stateOf(db)
  return state.status === 'none' || !isSameVersions(state.write.versions, versions) ? undefined : state
}

/**
 * 开始收会话这一步不用写：这一代在，已有这个会话的行、没被移出，工作目录、是不是子代理都和这次相同。
 * 不用写时返回已有进度，要写返回 undefined。
 */
function sessionWithoutWrite(db: DatabaseSync, gen: number, sessionId: string, info: DialogueSessionInfo): DialogueSessionState | undefined {
  if (!hasGeneration(db, gen)) return undefined
  const row = db.prepare('SELECT watermark, revision, cwd, is_subagent, log_size, is_removed FROM sessions WHERE gen = ? AND session_id = ?').get(gen, sessionId) as
    { watermark: number; revision: number; cwd: string | null; is_subagent: number; log_size: number | null; is_removed: number } | undefined
  if (row === undefined || row.is_removed === 1) return undefined
  const isSame = row.cwd === (info.cwd ?? null) && row.is_subagent === (info.isSubagent ? 1 : 0)
  return isSame ? { watermark: row.watermark, revision: row.revision, isRemoved: false, logSize: row.log_size } : undefined
}

function sessionOf(db: DatabaseSync, gen: number, sessionId: string): DialogueSessionState | undefined {
  const row = db.prepare('SELECT watermark, revision, log_size, is_removed FROM sessions WHERE gen = ? AND session_id = ?').get(gen, sessionId) as
    { watermark: number; revision: number; log_size: number | null; is_removed: number } | undefined
  return row === undefined ? undefined : { watermark: row.watermark, revision: row.revision, isRemoved: row.is_removed === 1, logSize: row.log_size }
}

/** 删一个会话在各代里的行（会话表那一行留给调用方处理）。 */
function deleteSessionRows(db: DatabaseSync, sessionId: string): void {
  // 旧全文表存着分好词的原文，还没清到的也要当场删；行号来自段，要赶在删段之前
  db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM segments WHERE session_id = ? AND segment = 0)').run(sessionId)
  db.prepare('DELETE FROM segments WHERE session_id = ?').run(sessionId)
  for (const table of SESSION_TABLES) db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
}

function dropGeneration(db: DatabaseSync, gen: number): void {
  for (const table of ['segments', ...SESSION_TABLES, 'sessions', 'generations']) db.prepare(`DELETE FROM ${table} WHERE gen = ?`).run(gen)
}

function openStore(sqlite: SqliteModule, path: string): DatabaseSync {
  const db = new sqlite.DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    // 丢了能重算：不逐次刷盘。回滚日志提交后截成空文件，删掉的行当场抹掉（清旧表之前就要开着）
    db.exec('PRAGMA journal_mode = TRUNCATE')
    db.exec('PRAGMA synchronous = OFF')
    db.exec('PRAGMA secure_delete = ON')
    // 结构不对（新文件、版本号不同、表和列对不上）：拿写锁、在锁里再核对一遍，别的进程刚建好就不动，不然在原文件里清空重建。
    // 拿不到写锁抛「忙」，库不动；中途出错整个回滚，旧库原样，下次打开再试
    if (!isCurrentSchema(db)) inTransaction(db, () => { if (!isCurrentSchema(db)) rebuildSchema(db) })
    // 旧库也补索引，让最晚时刻按代定位。
    db.exec('CREATE INDEX IF NOT EXISTS segments_gen_at ON segments(gen, at)')
    return db
  } catch (err) {
    closeQuietly(db)
    throw err
  }
}

/** 版本号是当前的，各表各列都在。只认「没有这张表、这一列」是结构不对；读写出错、盘满这些照常抛，库不动。 */
function isCurrentSchema(db: DatabaseSync): boolean {
  if ((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version !== SCHEMA_VERSION) return false
  try {
    db.prepare('SELECT gen, segment_rule, tokenizer, intake, dictionary, is_read, is_complete, w_rewrite_after FROM generations LIMIT 1').get()
    db.prepare('SELECT gen, session_id, watermark, revision, cwd, is_subagent, log_size, is_removed FROM sessions LIMIT 1').get()
    db.prepare('SELECT id, gen, session_id, turn_seq, seq, segment, at, speaker, text FROM segments LIMIT 1').get()
    db.prepare('SELECT gen, session_id, turn_seq, at FROM turns LIMIT 1').get()
    db.prepare('SELECT position, gen, session_id FROM queue LIMIT 1').get()
    db.prepare('SELECT key, value FROM meta LIMIT 1').get()
    return true
  } catch (err) {
    if (!/no such (table|column)/i.test(describeError(err))) throw err
    return false
  }
}

/** 在调用方的事务里清掉库里现有的全部视图和表，建当前结构、写版本号。先删视图（连带它的触发器），再删虚表（连带它的影子表），最后删剩下的表。 */
function rebuildSchema(db: DatabaseSync): void {
  const names = (type: 'view' | 'table', where = '') => (db.prepare(`SELECT name FROM sqlite_master WHERE type = '${type}' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ${where}`).all() as Array<{ name: string }>).map(r => r.name)
  const drop = (type: 'VIEW' | 'TABLE', name: string) => db.exec(`DROP ${type} "${name.replaceAll('"', '""')}"`)
  for (const name of names('view')) drop('VIEW', name)
  for (const name of names('table', "AND sql LIKE 'CREATE VIRTUAL TABLE%'")) drop('TABLE', name)
  for (const name of names('table')) drop('TABLE', name)
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  db.exec('CREATE TABLE generations(gen INTEGER PRIMARY KEY, segment_rule INTEGER NOT NULL, tokenizer INTEGER NOT NULL, intake INTEGER NOT NULL, dictionary TEXT NOT NULL, is_read INTEGER NOT NULL, is_complete INTEGER NOT NULL, w_rewrite_after INTEGER)')
  db.exec('CREATE TABLE sessions(gen INTEGER NOT NULL, session_id TEXT NOT NULL, watermark INTEGER NOT NULL, revision INTEGER NOT NULL, cwd TEXT, is_subagent INTEGER NOT NULL, log_size INTEGER, is_removed INTEGER NOT NULL, PRIMARY KEY(gen, session_id))')
  db.exec('CREATE TABLE segments(id INTEGER PRIMARY KEY AUTOINCREMENT, gen INTEGER NOT NULL, session_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, seq INTEGER NOT NULL, segment INTEGER NOT NULL, at REAL, speaker TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(gen, session_id, seq, segment))')
  db.exec(CREATE_FULL_TEXT)
  db.exec('CREATE TABLE turns(gen INTEGER NOT NULL, session_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, at REAL, PRIMARY KEY(gen, session_id, turn_seq))')
  db.exec('CREATE TABLE queue(position INTEGER PRIMARY KEY, gen INTEGER NOT NULL, session_id TEXT NOT NULL, UNIQUE(gen, session_id))')
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // 已关闭
  }
}
