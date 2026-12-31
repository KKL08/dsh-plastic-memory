import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { DIALOGUE_SPEAKERS } from '../contract-codes.ts'
import type { DialogueSpeaker } from '../contract-codes.ts'
import { DialogueStoreUnavailable } from './dialogue-records.ts'
import { hasTime, type TimeRange } from '../search/search-conditions.ts'
import { DIALOGUE_KEYWORDS_PREFIX } from './paths.ts'
import { inTransaction, isSqliteBusy, isSqliteCorrupt, loadSqliteQuietly } from './root-lock.ts'
import { describeError } from './state-files.ts'

/** 规整、分组、短词或标识符规则变化时升版，建完新文件再清理旧版。 */
const INDEX_VERSION = 1
const filePattern = new RegExp(`^${DIALOGUE_KEYWORDS_PREFIX}(\\d+)-g(\\d+)\\.sqlite(?:-journal|-wal|-shm)?$`)

/** 列出目录里各版、各代的索引和附属文件，含主文件已删的残留。 */
export function listKeywordFiles(dir: string) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap(name => {
    const match = filePattern.exec(name)
    return match ? [{ name, version: Number(match[1]), gen: Number(match[2]) }] : []
  })
}

function remove(path: string) {
  try { rmSync(path, { force: true }) } catch { /* 仍被占用的留到下次对账 */ }
}

/** 保留当前版本指定的代及其附属文件；传空数组清掉全部版本。调用前先关掉要删的连接。 */
export function removeKeywordFiles(dir: string, keep: readonly number[]): void {
  for (const file of listKeywordFiles(dir)) {
    if (file.version !== INDEX_VERSION || !keep.includes(file.gen)) remove(join(dir, file.name))
  }
}

/** 同一会话从 fromWatermark 到 watermark 的一批。文字由调用方规整，length 含补写形式。 */
export interface KeywordBatch {
  sessionId: string
  revision: number
  fromWatermark: number
  watermark: number
  messages: ReadonlyArray<{ seq: number; speaker: DialogueSpeaker; at?: number | undefined; text: string; words: string; length: number }>
}

/** 只查放行的会话及说话人，修订号不同的会话不计入命中和总数。 */
export interface KeywordScope {
  sessions: ReadonlyArray<{ sessionId: string; revision: number }>
  speakers: readonly DialogueSpeaker[]
  /** 只看这段时间里的消息，没有时刻的不算。 */
  time?: TimeRange
}

/** 一个检索项可以有多种写法，各自指定要查的表和绑定给 MATCH 的表达式。 */
export interface KeywordExpression {
  table: 'grams' | 'shorts'
  match: string
}

/** docId 只在本索引文件内有效。回读正文用会话、修订号和消息序号。 */
export interface KeywordMessage {
  docId: number
  sessionId: string
  revision: number
  seq: number
  speaker: DialogueSpeaker
  /** 首段的时刻，没有记 0。粗排同分时看新旧，不必为此回读正文。 */
  at: number
  length: number
}

// 会话可能很多，用一个参数传入。两处过滤用同一组会话，避免过期会话影响稀有度。
const allowed = `SELECT session_key FROM json_each(?) j JOIN sessions s
  ON s.session_id = json_extract(j.value, '$.sessionId') AND s.revision = json_extract(j.value, '$.revision')`

// 没有时刻的消息存成 0，给了时间条件就不要它们。
const timeSql = (time: TimeRange | undefined) => hasTime(time) ? ' AND at >= ? AND at < ?' : ''
const timeParams = (time: TimeRange | undefined) => hasTime(time) ? [Math.max(time.after ?? 1, 1), time.before ?? Number.MAX_SAFE_INTEGER] : []

/** 一代一个可重建的关键词索引。首次读写才开库，两张全文表只存倒排。 */
export class DialogueKeywordStore {
  private readonly path: string
  private db: DatabaseSync | undefined

  constructor(dir: string, gen: number) {
    this.path = join(dir, `${DIALOGUE_KEYWORDS_PREFIX}${INDEX_VERSION}-g${gen}.sqlite`)
  }

  /** 只有首次追到这一代的末尾才记，后续落后、追平都不覆盖。 */
  markBuilt(at: number): void {
    this.run(db => { write(db, "INSERT OR IGNORE INTO meta VALUES ('built_at', ?)").run(at) })
  }

  builtAt(): number | undefined {
    return this.run(db => db.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()?.value as number | undefined)
  }

  sessions(): Array<{ sessionId: string; revision: number; indexedThrough: number }> {
    return this.run(db => db.prepare('SELECT session_id AS sessionId, revision, indexed_through AS indexedThrough FROM sessions').all() as
      Array<{ sessionId: string; revision: number; indexedThrough: number }>)
  }

  /** 修订号或起始水位对不上时返回 false，连进度也不改。没有可收消息的批次照常推进。 */
  commitBatch(batch: KeywordBatch): boolean {
    return this.run(db => inTransaction(db, () => {
      const { sessionId, revision, fromWatermark, watermark } = batch
      if (fromWatermark === -1) {
        write(db, 'INSERT OR IGNORE INTO sessions(session_id, revision, indexed_through) VALUES (?, ?, -1)').run(sessionId, revision)
      }
      const session = db.prepare('SELECT session_key FROM sessions WHERE session_id = ? AND revision = ? AND indexed_through = ?')
        .get(sessionId, revision, fromWatermark)
      if (!session) return false
      const insert = write(db, 'INSERT INTO messages(session_key, seq, speaker, at, length) VALUES (?, ?, ?, ?, ?)')
      const grams = write(db, 'INSERT INTO grams(rowid, text) VALUES (?, ?)')
      const shorts = write(db, 'INSERT INTO shorts(rowid, words) VALUES (?, ?)')
      const counts = { user: 0, assistant: 0, tool: 0 }
      const lengths = { user: 0, assistant: 0, tool: 0 }
      for (const { seq, speaker, at, text, words, length } of batch.messages) {
        const { lastInsertRowid } = insert.run(session.session_key, seq, speaker, at ?? 0, length)
        grams.run(lastInsertRowid, text)
        shorts.run(lastInsertRowid, words)
        counts[speaker]++
        lengths[speaker] += length
      }
      write(db, `UPDATE sessions SET indexed_through = ?,
        user_count = user_count + ?, user_length = user_length + ?,
        assistant_count = assistant_count + ?, assistant_length = assistant_length + ?,
        tool_count = tool_count + ?, tool_length = tool_length + ? WHERE session_key = ?`)
        .run(watermark, counts.user, lengths.user, counts.assistant, lengths.assistant, counts.tool, lengths.tool, session.session_key)
      return true
    }))
  }

  /** 合并同一项的不同写法，每条消息只计一次。长词的组可能散落在正文各处，要回正文核对。 */
  search(expressions: readonly KeywordExpression[], scope: KeywordScope): { docIds: number[]; count: number } {
    return this.run(db => {
      const union = expressions.map(({ table }) => `SELECT rowid FROM ${table} WHERE ${table} MATCH ?`).join(' UNION ')
      // 固定从倒排命中按主键查消息，否则多种写法取并集时可能先遍历放行会话的所有消息。
      const rows = db.prepare(`SELECT doc_id FROM (${union}) hits CROSS JOIN messages ON doc_id = hits.rowid
        WHERE session_key IN (${allowed}) AND speaker IN (SELECT value FROM json_each(?))${timeSql(scope.time)}`)
        .all(...expressions.map(e => e.match), JSON.stringify(scope.sessions), JSON.stringify(scope.speakers), ...timeParams(scope.time))
      return { docIds: rows.map(r => r.doc_id as number), count: rows.length }
    })
  }

  /** 供粗排分批读取，按 docId 对应，不保证顺序。已删的消息不返回。 */
  messages(docIds: readonly number[]): KeywordMessage[] {
    return this.run(db => db.prepare(`SELECT doc_id AS docId, session_id AS sessionId, revision, seq, speaker, at, length
      FROM messages JOIN sessions USING (session_key) WHERE doc_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(docIds)) as unknown as KeywordMessage[])
  }

  /** 不限时间时只加会话上的小计，不扫描消息表。 */
  stats(scope: KeywordScope): { total: number; averageLength: number } {
    return this.run(db => {
      if (hasTime(scope.time)) {
        const { n, len } = db.prepare(`SELECT count(*) AS n, total(length) AS len FROM messages
          WHERE session_key IN (${allowed}) AND speaker IN (SELECT value FROM json_each(?))${timeSql(scope.time)}`)
          .get(JSON.stringify(scope.sessions), JSON.stringify(scope.speakers), ...timeParams(scope.time)) as { n: number; len: number }
        return { total: n, averageLength: n ? len / n : 0 }
      }
      const speakers = DIALOGUE_SPEAKERS.filter(s => scope.speakers.includes(s))
      const sum = (field: string) => speakers.map(s => `${s}_${field}`).join(' + ') || '0'
      const row = db.prepare(`SELECT total(${sum('count')}) AS n, total(${sum('length')}) AS len
        FROM sessions WHERE session_key IN (${allowed})`).get(JSON.stringify(scope.sessions)) as { n: number; len: number }
      return { total: row.n, averageLength: row.n ? row.len / row.n : 0 }
    })
  }

  /** 全文表的删除只让词查不到。和删除一起记下整理进度，等后台抹掉残词。 */
  dropSession(sessionId: string): void {
    this.run(db => inTransaction(db, () => {
      const session = db.prepare('SELECT session_key FROM sessions WHERE session_id = ?').get(sessionId)
      if (!session) return
      for (const table of ['grams', 'shorts']) {
        write(db, `DELETE FROM ${table} WHERE rowid IN (SELECT doc_id FROM messages WHERE session_key = ?)`).run(session.session_key)
      }
      const deleted = write(db, 'DELETE FROM messages WHERE session_key = ?').run(session.session_key)
      write(db, 'DELETE FROM sessions WHERE session_key = ?').run(session.session_key)
      if (deleted.changes) db.exec("INSERT OR REPLACE INTO meta VALUES ('needs_tidy', 1)")
    }))
  }

  /** 一次只合并一张表的一小步。返回 true 表示还有下一步，关库后也能接着做。 */
  tidyStep(): boolean {
    return this.run(db => inTransaction(db, () => {
      const step = db.prepare("SELECT value FROM meta WHERE key = 'needs_tidy'").get()?.value as number | undefined
      if (!step) return false
      // 1–4 整理长词，5–8 整理短词。奇数步开始一轮，偶数步续做。
      // 首轮可能接着已有的合并往下做，第二轮从头清掉已合并部分里后来才删的词。
      const table = step <= 4 ? 'grams' : 'shorts'
      const changes = () => db.prepare('SELECT total_changes() AS n').get()!.n as number
      const before = changes()
      write(db, `INSERT INTO ${table}(${table}, rank) VALUES ('merge', ?)`).run(step % 2 ? -64 : 64)
      // 命令本身也算一次改动，至少两次才说明实际合并了索引页。
      const more = changes() - before >= 2
      const continuation = step % 2 ? step + 1 : step
      const next = more ? continuation : continuation + 1
      if (next > 8) {
        db.exec("DELETE FROM meta WHERE key = 'needs_tidy'")
        return false
      }
      if (next !== step) write(db, "UPDATE meta SET value = ? WHERE key = 'needs_tidy'").run(next)
      return true
    }))
  }

  /** 对账发现整代作废时只删这一份，下次访问从空库开始。 */
  rebuild(): void {
    this.close()
    for (const suffix of ['', '-journal', '-wal', '-shm']) remove(this.path + suffix)
  }

  close(): void {
    this.db?.close()
    this.db = undefined
  }

  private run<T>(fn: (db: DatabaseSync) => T): T {
    try {
      if (!this.db) {
        mkdirSync(dirname(this.path), { recursive: true })
        try {
          this.db = openStore(this.path)
        } catch (err) {
          if (!isSqliteCorrupt(err)) throw err
          this.rebuild()
          this.db = openStore(this.path)
        }
      }
      return fn(this.db)
    } catch (err) {
      this.close()
      if (isSqliteCorrupt(err)) this.rebuild()
      if (isSqliteBusy(err)) throw new DialogueStoreUnavailable('正被别的连接占着', true)
      throw new DialogueStoreUnavailable(describeError(err))
    }
  }
}

// 全文表写删除标记后，连接上最后插入的内部行号可能超过安全整数，后续写语句也会带回这个行号。
function write(db: DatabaseSync, sql: string) {
  const statement = db.prepare(sql)
  statement.setReadBigInts(true)
  return statement
}

function openStore(path: string): DatabaseSync {
  const sqlite = loadSqliteQuietly()
  if (!sqlite) throw new Error('node:sqlite 不可用')
  const db = new sqlite.DatabaseSync(path)
  try {
    // 建表前定页大小。回滚日志提交后截空，不让删掉的词留在日志里。
    db.exec('PRAGMA busy_timeout = 200; PRAGMA page_size = 16384; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = OFF; PRAGMA secure_delete = ON')
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get()) {
      inTransaction(db, () => db.exec(`
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions(
          session_key INTEGER PRIMARY KEY, session_id TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL, indexed_through INTEGER NOT NULL,
          user_count INTEGER NOT NULL DEFAULT 0, user_length INTEGER NOT NULL DEFAULT 0,
          assistant_count INTEGER NOT NULL DEFAULT 0, assistant_length INTEGER NOT NULL DEFAULT 0,
          tool_count INTEGER NOT NULL DEFAULT 0, tool_length INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS messages(
          doc_id INTEGER PRIMARY KEY AUTOINCREMENT, session_key INTEGER NOT NULL, seq INTEGER NOT NULL,
          speaker TEXT NOT NULL, at REAL NOT NULL, length INTEGER NOT NULL, UNIQUE(session_key, seq));
        CREATE VIRTUAL TABLE IF NOT EXISTS grams USING fts5(text, content='', contentless_delete=1, detail='none', tokenize='trigram case_sensitive 1');
        CREATE VIRTUAL TABLE IF NOT EXISTS shorts USING fts5(words, content='', contentless_delete=1, detail='none', tokenize='unicode61 remove_diacritics 0');
        -- 删除标记积多时也留给后台分步整理，避免删一个会话就同步合并整个倒排段。
        INSERT INTO grams(grams, rank) VALUES ('deletemerge', 0);
        INSERT INTO shorts(shorts, rank) VALUES ('deletemerge', 0);
      `))
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

/** 检索只读索引。 */
export type KeywordReader = Pick<DialogueKeywordStore, 'search' | 'messages' | 'stats'>
