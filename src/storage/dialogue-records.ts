import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { inTransaction, isSqliteBusy, isSqliteCorrupt, loadSqliteQuietly, type SqliteModule } from './root-lock.ts'
import { describeError } from './state-files.ts'
import type { MemoryLogger } from './table.ts'

/**
 * 对话记录库：从会话日志算出来的原话段，供原话检索用。一个 SQLite 库，放在记忆根之外、每台机器一份，删了能从会话日志整份重建。
 * 这里只管库：收已经算好的行，记水位，查询。读会话、判断哪些消息该收、分词都在调用方。
 *
 * - 代（generation）：库里的行都属于某一代，一代对应一组规则版本（切段、分词、收录）。规则变了开新的一代从头建，
 *   建好之前查询继续读旧的一代，建好再切过去、删掉旧的。读的一代和写的一代是同一个时，就是普通的边建边用。
 * - 会话修订号：每个会话在每一代里有一个修订号。会话被移出库（会话没了、用户不让回看）时行删掉、换修订号、留下记号；
 *   手里拿着旧修订号的批次提交不进来，删掉的不会被写回。
 * - 正文按段存，写全文索引时一条消息一行，行号就是这条消息第 0 段的行号：会话、序号、说话人、时刻、代都从那一段取，不另建消息表。
 * - 批次：一批里的段、全文索引行、轮次边界和水位在同一个事务里；提交时核对这一代还在、修订号没变、水位就是这一批起算的那个，
 *   对不上整批不要。水位因此只往前走，两个进程同时追同一个会话也不会写出重复的段。
 * - 库里是对话原文：删掉的行当场抹掉（secure_delete），不用 WAL，免得删掉的对话留在日志文件里。
 * - 库打不开、被占着、坏了、盘满了，都抛 DialogueStoreUnavailable，调用方这一次只查记忆。坏了的库删掉，下次重建；
 *   结构不对的库在原文件里用一个事务清空重建（事务里再核对一遍，别的进程已经建好就不动）；被占着的不动。
 */

const SCHEMA_VERSION = 2

/** 库忙时最多等这么久：调用是同步的，等的时候整个进程都停着。调用方拿到「忙」自己隔一会儿再试。 */
const BUSY_TIMEOUT_MS = 200

/** 决定库里的行长什么样的三样规则版本：任何一样变了，已有的行都要重算。 */
export interface DialogueVersions {
  segmentRule: number
  tokenizer: number
  intake: number
}

/** 库的一代。dictionary 是建 w 列时用的词典内容标识，没有词典时为空串。 */
export interface DialogueGeneration {
  gen: number
  versions: DialogueVersions
  dictionary: string
  /** 待建的会话都建完过一次。之后新出现的会话照常补，不会变回 false。 */
  isComplete: boolean
  /** 有消息的整词列要按 dictionary 重算：第 0 段行号在它之后的还没算；没有要重算的为 undefined。 */
  wRewriteAfter: number | undefined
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

/** 一条消息的三列索引词：按这条消息进索引的段原样拼起来的文字算一次。 */
export interface DialogueMessageIndexInput {
  seq: number
  w: string
  b: string
  c: string
}

/** 一个会话的一批：从 fromWatermark 起算、算到 watermark 为止的全部段、每条消息的索引词和轮次边界。 */
export interface DialogueBatch {
  gen: number
  sessionId: string
  /** 开始追这个会话时拿到的修订号。 */
  revision: number
  /** 算这一批的整词列用的词典；分词器降级、整词列是空的时给空串。和这一代记的不一样（别人换了词典）整批不要。 */
  dictionary: string
  /** 这一批起算时的水位：库里的水位不是它，说明别人已经提交过，这一批不要。 */
  fromWatermark: number
  watermark: number
  segments: readonly DialogueSegmentInput[]
  /** 默认写全文行。关闭时仍核对词典、提交段和轮次并推进水位。 */
  writeFullTextIndex?: boolean
  /** 写全文行时每条消息一份，和 segments 里的消息一一对应；跳过时可传空数组。 */
  index: readonly DialogueMessageIndexInput[]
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

/** 全文检索命中的一条消息：只有身份和会话属性，正文另行按消息补读。 */
export interface DialogueMessageHit extends DialogueSessionInfo {
  /** 这条消息在全文索引里的行号（第 0 段的行号），只给同一次检索里的逐项补命中用。 */
  rowId: number
  sessionId: string
  turnSeq: number
  seq: number
  at: number | undefined
  speaker: string
  /** bm25 分，越小越相关。 */
  score: number
  /** 带 whole 时才有：这一行在整词匹配式的命中集合里。 */
  isWhole?: boolean
  /** 带 coverage 时才有：各项是否命中，和 coverage 逐项对齐。 */
  coverage?: boolean[]
}

export interface DialogueSearchOptions {
  /** 只搜放行的会话；空数组不打开库。 */
  sessionIds?: readonly string[]
  /** 整词匹配式：整词命中的消息排在前面，每行交回 isWhole。不和 coverage 同时给。 */
  whole?: string
  /** 各检索项的查询串：按命中项数从多到少排，每行交回各项是否命中。不和 whole 同时给。 */
  coverage?: readonly string[]
  /** 最多几条消息。 */
  limit: number
  /** w、b、c 三列的权重。 */
  weights: readonly [number, number, number]
  /** 只要这些说话人的段；不给就都要。 */
  speakers?: readonly string[]
  /** 只要工作目录在这里面的会话；不给就都要。 */
  cwds?: readonly string[]
  /** 不要这些会话的段。 */
  excludeSessionIds?: readonly string[]
  /** 当前会话中已在模型上下文里的消息，在 LIMIT 前排除。 */
  excludeMessages?: { sessionId: string; seqs: readonly number[] }
}

/** 邻居的第零段和它所属消息的总段数。 */
export type DialogueNeighbor = DialogueSegmentRecord & { segmentCount: number }

/**
 * 一条消息哪些段进全文索引：读开头 readSegments 段就判得出，count 给出其中进索引的段数。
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

/** 放行范围内的消息总数和逐检索项消息数；同消息多段只计一次。 */
export interface DialogueMessageCounts { total: number; terms: number[] }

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

interface GenRow { gen: number; segment_rule: number; tokenizer: number; intake: number; dictionary: string; is_read: number; is_complete: number; w_rewrite_after: number | null }

const toGeneration = (r: GenRow): DialogueGeneration => ({
  gen: r.gen, versions: { segmentRule: r.segment_rule, tokenizer: r.tokenizer, intake: r.intake }, dictionary: r.dictionary, isComplete: r.is_complete === 1,
  wRewriteAfter: r.w_rewrite_after ?? undefined,
})
const isSameVersions = (a: DialogueVersions, b: DialogueVersions) => a.segmentRule === b.segmentRule && a.tokenizer === b.tokenizer && a.intake === b.intake

/** 按代存行的几张表：删一代、删一个会话都照这个顺序走，全文索引行要在段还在的时候先删。 */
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
   * 换词典：记下新词典，这一代已有的消息从头重算整词列。之后只收按新词典算的批。
   * 已经是这个词典返回 true 不动；这一代不在了返回 false。
   */
  beginDictionary(gen: number, dictionary: string): boolean {
    return this.run(db => inTransaction(db, () => {
      const row = db.prepare('SELECT dictionary FROM generations WHERE gen = ?').get(gen) as { dictionary: string } | undefined
      if (row === undefined) return false
      if (row.dictionary !== dictionary) db.prepare('UPDATE generations SET dictionary = ?, w_rewrite_after = 0 WHERE gen = ?').run(dictionary, gen)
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
   * 把一个会话移出库（会话没了，或用户不让回看）：各代里它的段、全文索引行、轮次边界、排队记录都删掉，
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
      const generation = db.prepare('SELECT dictionary, w_rewrite_after FROM generations WHERE gen = ?').get(batch.gen) as { dictionary: string; w_rewrite_after: number | null } | undefined
      if (generation === undefined) return false
      const isWithoutWords = batch.dictionary === '' && generation.dictionary !== ''
      if (batch.dictionary !== generation.dictionary && !isWithoutWords) return false
      const session = sessionOf(db, batch.gen, batch.sessionId)
      if (session === undefined || session.isRemoved || session.revision !== batch.revision) return false
      if (session.watermark !== batch.fromWatermark || batch.watermark < batch.fromWatermark) return false
      const segment = db.prepare('INSERT INTO segments(gen, session_id, turn_seq, seq, segment, at, speaker, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      // 每条消息第 0 段的行号：它就是这条消息在全文索引里的行号
      const rowIds = new Map<number, number>()
      for (const s of batch.segments) {
        const { lastInsertRowid } = segment.run(batch.gen, batch.sessionId, s.turnSeq, s.seq, s.segment, s.at ?? null, s.speaker, s.text)
        if (s.segment === 0) rowIds.set(s.seq, Number(lastInsertRowid))
      }
      if (batch.writeFullTextIndex !== false) {
        const fts = db.prepare('INSERT INTO messages_fts(rowid, w, b, c) VALUES (?, ?, ?, ?)')
        for (const m of batch.index) fts.run(rowIds.get(m.seq)!, m.w, m.b, m.c)
      }
      const firstId = rowIds.values().next().value
      // 分词器降级时收的消息没有整词列：记下从哪条消息开始要补算，词典加载得起来的进程会接着补
      if (isWithoutWords && firstId !== undefined) {
        db.prepare('UPDATE generations SET w_rewrite_after = ? WHERE gen = ?').run(Math.min(generation.w_rewrite_after ?? firstId - 1, firstId - 1), batch.gen)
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
   * 全文检索，一行一条消息：match 是调用方用同一套分词拼好的查询式。按 bm25、时刻新的在前、会话、序号大的在前排，
   * 带 whole 时整词命中的先排，带 coverage 时命中项多的先排；过滤都在 LIMIT 之前。
   */
  search(gen: number, match: string, opts: DialogueSearchOptions): DialogueMessageHit[] {
    if (opts.sessionIds?.length === 0) return []
    return this.run(db => {
      const where: string[] = ['messages_fts MATCH ?', 's.gen = ?']
      const args: Array<string | number> = [match, gen]
      const among = (column: string, values: readonly string[], negate = false) => {
        where.push(`${column} ${negate ? 'NOT ' : ''}IN (${values.map(() => '?').join(', ')})`)
        args.push(...values)
      }
      // JSON 表值只占一个参数，允许会话数不受 SQLite 变量上限约束。
      if (opts.sessionIds !== undefined) {
        where.push('s.session_id IN (SELECT value FROM json_each(?))')
        args.push(JSON.stringify(opts.sessionIds))
      }
      if (opts.speakers !== undefined) among('s.speaker', opts.speakers)
      if (opts.cwds !== undefined) among('se.cwd', opts.cwds)
      if (opts.excludeSessionIds !== undefined && opts.excludeSessionIds.length > 0) among('s.session_id', opts.excludeSessionIds, true)
      if (opts.excludeMessages !== undefined) {
        where.push('NOT (s.session_id = ? AND s.seq IN (SELECT value FROM json_each(?)))')
        args.push(opts.excludeMessages.sessionId, JSON.stringify(opts.excludeMessages.seqs))
      }
      const { whole, coverage } = opts
      // 成员判断查整张全文表，落在外层同一行号上；过滤仍由外层在 LIMIT 前做
      const member = (alias: string) => `(messages_fts.rowid IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)) AS ${alias}`
      const flags = [...whole === undefined ? [] : [member('is_whole')], ...(coverage ?? []).map((_, i) => member(`m${i}`))]
      const order = [
        ...whole === undefined ? [] : ['is_whole DESC'],
        ...coverage === undefined ? [] : [`${coverage.map((_, i) => `m${i}`).join(' + ')} DESC`],
        'score', 's.at DESC NULLS LAST', 's.session_id', 's.seq DESC',
      ]
      const rows = db.prepare(`SELECT messages_fts.rowid AS row_id, s.session_id, s.turn_seq, s.seq, s.at, s.speaker, se.cwd, se.is_subagent,
          bm25(messages_fts, ?, ?, ?) AS score${flags.map(flag => `, ${flag}`).join('')}
        FROM messages_fts CROSS JOIN segments s ON s.id = messages_fts.rowid
        JOIN sessions se ON se.gen = s.gen AND se.session_id = s.session_id
        WHERE ${where.join(' AND ')}
        ORDER BY ${order.join(', ')} LIMIT ?`).all(...opts.weights, ...whole === undefined ? [] : [whole], ...coverage ?? [], ...args, opts.limit) as unknown as MessageHitRow[]
      return rows.map(r => ({
        rowId: r.row_id, sessionId: r.session_id, turnSeq: r.turn_seq, seq: r.seq, at: r.at ?? undefined, speaker: r.speaker,
        cwd: r.cwd ?? undefined, isSubagent: r.is_subagent === 1, score: r.score,
        ...whole === undefined ? {} : { isWhole: r.is_whole === 1 },
        ...coverage === undefined ? {} : { coverage: coverage.map((_, i) => r[`m${i}`] === 1) },
      }))
    })
  }

  /**
   * 给定同一代里的候选行号（search 交回的 rowId）和一组检索项查询串，交回每个行号各项是否命中，和 terms 逐项对齐。只读全文索引。
   * 每项先取这一项的命中集合再筛候选：行号前的 `+` 让 SQLite 不按行号逐个去全文索引里定位。
   */
  termHits(gen: number, terms: readonly string[], rowIds: readonly number[]): Map<number, boolean[]> {
    const result = new Map(rowIds.map(id => [id, terms.map(() => false)]))
    if (rowIds.length === 0) return result
    return this.run(db => {
      const hits = db.prepare(`SELECT messages_fts.rowid AS row_id FROM messages_fts CROSS JOIN segments s ON s.id = messages_fts.rowid
        WHERE messages_fts MATCH ? AND +messages_fts.rowid IN (SELECT value FROM json_each(?)) AND s.gen = ?`)
      const candidates = JSON.stringify(rowIds)
      terms.forEach((term, i) => {
        for (const { row_id } of hits.all(term, candidates, gen) as Array<{ row_id: number }>) result.get(row_id)![i] = true
      })
      return result
    })
  }

  /** 计数只按放行会话和说话人限定，包含当前上下文消息；与其他检索读取不承诺同一快照。 */
  countMessages(gen: number, matches: readonly string[], scope: { sessionIds: readonly string[]; speakers: readonly string[] }): DialogueMessageCounts {
    if (scope.sessionIds.length === 0) return { total: 0, terms: matches.map(() => 0) }
    return this.run(db => {
      const where = 's.gen = ? AND s.session_id IN (SELECT value FROM json_each(?)) AND s.speaker IN (SELECT value FROM json_each(?))'
      const args = [gen, JSON.stringify(scope.sessionIds), JSON.stringify(scope.speakers)]
      const total = (db.prepare(`SELECT COUNT(*) AS n FROM segments s WHERE s.segment = 0 AND ${where}`).get(...args) as { n: number }).n
      // 逐项各查一次，避免把检索项展开成结果列触及列数上限。
      const count = db.prepare(`SELECT COUNT(*) AS n FROM messages_fts CROSS JOIN segments s ON s.id = messages_fts.rowid WHERE messages_fts MATCH ? AND ${where}`)
      const terms = matches.map(match => (count.get(match, ...args) as { n: number }).n)
      return { total, terms }
    })
  }

  /** 当前会话仍在上下文里的匹配消息数，工具结果按说话人范围过滤。 */
  countExcluded(gen: number, match: string, scope: { speakers: readonly string[]; excludeMessages: NonNullable<DialogueSearchOptions['excludeMessages']> }): number {
    return this.run(db => (db.prepare(`SELECT COUNT(*) AS n FROM messages_fts CROSS JOIN segments s ON s.id = messages_fts.rowid
      WHERE messages_fts MATCH ? AND s.gen = ? AND s.session_id = ?
        AND s.seq IN (SELECT value FROM json_each(?)) AND s.speaker IN (SELECT value FROM json_each(?))`)
      .get(match, gen, scope.excludeMessages.sessionId, JSON.stringify(scope.excludeMessages.seqs), JSON.stringify(scope.speakers)) as { n: number }).n)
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
   * 一条消息进全文索引的段（按段序号）和它的总段数：正文只读开头 rule.readSegments 段，总段数数行得到，同一条语句里读。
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

  /**
   * 补算整词列用：这一代里第 0 段行号在 afterId 之后的消息，按行号排，各带进索引的文字（只读开头 rule.readSegments 段）。
   * 每读出一条问一次 take，返回 false 就停，这一条不交回。
   * `+gen` 让 SQLite 不走按代的索引：那样要取出整代再排序，每一批的代价随段数涨；沿行号范围扫，够一批就停。
   */
  messagesAfter(gen: number, afterId: number, rule: MessageIndexRule, take: (text: string) => boolean): Array<{ id: number; text: string }> {
    return this.run(db => {
      const head = db.prepare('SELECT CAST(text AS BLOB) AS text FROM segments WHERE gen = ? AND session_id = ? AND seq = ? ORDER BY segment LIMIT ?')
      const out: Array<{ id: number; text: string }> = []
      for (const row of db.prepare('SELECT id, session_id, seq FROM segments WHERE +gen = ? AND id > ? AND segment = 0 ORDER BY id').iterate(gen, afterId) as Iterable<{ id: number; session_id: string; seq: number }>) {
        const texts = (head.all(gen, row.session_id, row.seq, rule.readSegments) as Array<{ text: Uint8Array }>).map(r => textOf(r.text))
        const text = texts.slice(0, rule.count(texts)).join('')
        if (!take(text)) break
        out.push({ id: row.id, text })
      }
      return out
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

  /**
   * 换掉这些消息的整词列（id 是 messagesAfter 交回的行号），并记下算到了哪（upTo 是这一批最后一个行号）。不给 upTo 表示后面没有了：
   * 在同一个事务里再看一眼后面还有没有消息（只看第 0 段），确实没有才记成算完（别的进程可能刚好又收了没有整词列的消息）。
   * 这一代不在了、或提交时它记的词典已经不是 dictionary（别人又换了），什么都不做，返回 false。期间被删掉的、收的时候没写全文行的消息跳过。
   * 库里的整词列和新算的逐字相同就不写：全文索引改一行要在提交时到旧段里抹掉旧词条，同值改写也一样付这个代价。
   */
  rewriteW(gen: number, dictionary: string, rows: ReadonlyArray<{ id: number; w: string }>, upTo?: number): boolean {
    return this.run(db => inTransaction(db, () => {
      const row = db.prepare('SELECT dictionary FROM generations WHERE gen = ?').get(gen) as { dictionary: string } | undefined
      if (row === undefined || row.dictionary !== dictionary) return false
      // 读和写用同一个行号加代的条件：读不到（期间被删、不属于这一代、收的时候没写全文行）就不写
      const current = db.prepare('SELECT w FROM messages_fts WHERE rowid = (SELECT id FROM segments WHERE id = ? AND gen = ?)')
      const update = db.prepare('UPDATE messages_fts SET w = ? WHERE rowid = (SELECT id FROM segments WHERE id = ? AND gen = ?)')
      for (const r of rows) {
        const existing = current.get(r.id, gen) as { w: string } | undefined
        if (existing !== undefined && existing.w !== r.w) update.run(r.w, r.id, gen)
      }
      if (upTo !== undefined) db.prepare('UPDATE generations SET w_rewrite_after = ? WHERE gen = ?').run(upTo, gen)
      else db.prepare('UPDATE generations SET w_rewrite_after = NULL WHERE gen = ? AND NOT EXISTS (SELECT 1 FROM segments WHERE gen = ? AND segment = 0 AND id > w_rewrite_after)').run(gen, gen)
      return true
    }))
  }

  /**
   * 换掉这条连接的页缓存大小（PRAGMA cache_size 的取值：负数是 KiB，正数是页数），返回原来的值。只管这一条连接，
   * 别的进程、别的连接不受影响；连接关掉重开就回到默认。连接没开着时什么都不做、返回 undefined：库可能刚被删，不为改个设置把它建回来。
   */
  setCacheSize(size: number): number | undefined {
    if (this.db === undefined) return undefined
    return this.run(db => {
      const { cache_size: before } = db.prepare('PRAGMA cache_size').get() as { cache_size: number }
      db.exec(`PRAGMA cache_size = ${size}`)
      return before
    })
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
interface MessageHitRow { row_id: number; session_id: string; turn_seq: number; seq: number; at: number | null; speaker: string; cwd: string | null; is_subagent: number; score: number; is_whole?: number; [flag: `m${number}`]: number }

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
  return db.prepare('SELECT gen, segment_rule, tokenizer, intake, dictionary, is_read, is_complete, w_rewrite_after FROM generations ORDER BY gen').all() as unknown as GenRow[]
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
  return state.status !== 'none' && isSameVersions(state.write.versions, versions) ? state : undefined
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
  db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM segments WHERE session_id = ? AND segment = 0)').run(sessionId)
  db.prepare('DELETE FROM segments WHERE session_id = ?').run(sessionId)
  for (const table of SESSION_TABLES) db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
}

function dropGeneration(db: DatabaseSync, gen: number): void {
  db.prepare('DELETE FROM messages_fts WHERE rowid IN (SELECT id FROM segments WHERE gen = ? AND segment = 0)').run(gen)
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
    // 全文索引自己的删除也当场抹掉词。设不上（库忙、SQLite 太老）这一次就不用：不能在删掉的词还留在文件里的状态下收对话
    db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('secure-delete', 1)")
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
    db.prepare('SELECT rowid, w, b, c FROM messages_fts LIMIT 1').get()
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
  db.exec("CREATE VIRTUAL TABLE messages_fts USING fts5(w, b, c, tokenize = 'unicode61')")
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
