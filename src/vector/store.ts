import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { semanticFailureSchema, type SemanticFailure } from '../gui/contract.ts'
import { inTransaction, isSqliteBusy, isSqliteCorrupt, loadSqliteQuietly } from '../storage/root-lock.ts'
import { describeError } from '../storage/state-files.ts'
import { vectorPath } from './identity.ts'
import type { EmbeddingMode, VectorSource } from './identity.ts'

// 派生库可以从原文重建，表结构变动时换版本。
const SCHEMA_VERSION = 1
/** 跨进程报忙时等多久，照对话库。 */
const BUSY_TIMEOUT_MS = 200
const SCHEMA = `
  CREATE TABLE meta (version INTEGER, base_url TEXT, model TEXT, dimensions INTEGER, send_dimensions INTEGER);
  CREATE TABLE memory_vectors (copy_key TEXT PRIMARY KEY, fingerprint TEXT, vec BLOB);
  CREATE TABLE segment_vectors (text_hash TEXT PRIMARY KEY, vec BLOB);
  CREATE TABLE segment_sessions (gen INTEGER, session_id TEXT, revision INTEGER, max_seq INTEGER, is_scanned INTEGER,
    PRIMARY KEY (gen, session_id));
  CREATE TABLE segment_refs (gen INTEGER, session_id TEXT, seq INTEGER, segment INTEGER, text_hash TEXT,
    PRIMARY KEY (gen, session_id, seq, segment));
  CREATE TABLE skipped (kind TEXT, key TEXT, reason TEXT, PRIMARY KEY (kind, key));
  CREATE TABLE status (reason TEXT, failed_at INTEGER);
  PRAGMA user_version = ${SCHEMA_VERSION};
`

/** 同一个记忆在不同作用域有不同的副本键。指纹由本次读到的嵌入输入计算。 */
export interface MemoryCopy {
  copyKey: string
  fingerprint: string
}

/** 拒收的键跟内容走，原话段按原文哈希复用，记忆按实际发送的文本算指纹。 */
export type VectorKey = { kind: 'memory'; copyKey: string; key: string } | { kind: 'segment'; key: string }

function failureOf(reason: string): SemanticFailure {
  let value: unknown
  try {
    value = JSON.parse(reason)
  } catch {
    // 旧库只存了中文说明。
    return { kind: 'other' }
  }
  return semanticFailureSchema.safeParse(value).data ?? { kind: 'other' }
}

function vector(blob: Uint8Array) {
  return new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
}

/** 库忙或损坏只影响这次向量计算，调用方保留已有的关键词结果。 */
export class VectorStoreUnavailable extends Error {}

// 文件身份核对、删除坏库也可能遇到访问错误，和数据库读写共用同一个失败出口。
function accessStore<T>(operation: () => T): T {
  try {
    return operation()
  } catch (err) {
    if (err instanceof VectorStoreUnavailable) throw err
    throw new VectorStoreUnavailable(isSqliteBusy(err) ? '正被别的连接占着' : describeError(err))
  }
}

/** 一个来源一个派生库，首次读写才打开。卸载只关连接，关闭开关或换源才删文件。 */
export class VectorStore {
  private readonly path: string
  private readonly source: VectorSource
  private db?: DatabaseSync
  private file?: { dev: bigint; ino: bigint }
  private batch = 0
  private expiredThrough = 0

  constructor(dir: string, source: VectorSource) {
    this.path = vectorPath(dir, source)
    this.source = source
  }

  close() {
    this.expiredThrough = this.batch
    this.db?.close()
    this.db = undefined
  }

  remove() {
    this.close()
    accessStore(() => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(this.path + suffix, { force: true })
    })
  }

  mode(): EmbeddingMode | undefined {
    return this.run(db => {
      const row = db.prepare('SELECT dimensions, send_dimensions FROM meta').get()!
      if (row.dimensions === null) return
      return { dimensions: Number(row.dimensions), sendDimensions: row.send_dimensions === 1 }
    })
  }

  /** 允许同一身份并行查询。换文件或换维度才整批作废，后发查询不会挤掉先发的查询。 */
  begin() {
    const mode = this.mode()
    return { batch: ++this.batch, mode }
  }

  isCurrent(ticket: { batch: number; mode?: EmbeddingMode }) {
    return ticket.batch > this.expiredThrough && this.sameFile() && this.mode()?.dimensions === ticket.mode?.dimensions
  }

  private sameFile() {
    const stat = accessStore(() => statSync(this.path, { bigint: true, throwIfNoEntry: false }))
    return stat !== undefined && this.file?.dev === stat.dev && this.file.ino === stat.ino
  }

  setMode(mode: EmbeddingMode) {
    this.run(db => inTransaction(db, () => {
      const previous = db.prepare('SELECT dimensions FROM meta').get()!.dimensions
      if (previous !== null && previous !== mode.dimensions) {
        db.exec(`
          DELETE FROM memory_vectors; DELETE FROM segment_vectors; DELETE FROM segment_refs;
          DELETE FROM segment_sessions; DELETE FROM skipped; DELETE FROM status;
        `)
        this.expiredThrough = this.batch
      }
      db.prepare('UPDATE meta SET dimensions = ?, send_dimensions = ?').run(mode.dimensions, Number(mode.sendDimensions))
    }))
  }

  /** 对账只需要键和指纹，避免把整库向量读进内存。 */
  memoryFingerprints() {
    return this.run(db => db.prepare('SELECT copy_key AS copyKey, fingerprint FROM memory_vectors').all() as unknown as MemoryCopy[])
  }

  /** 调用方只传本次读全的作用域里已经移除的副本。 */
  removeMemories(keys: string[]) {
    if (!keys.length) return
    this.run(db => inTransaction(db, () => {
      const remove = db.prepare('DELETE FROM memory_vectors WHERE copy_key = ?')
      for (const key of keys) remove.run(key)
    }))
  }

  /** 对账以会话为单位。修订号跨重建仍能区分同代、同名的会话。 */
  segmentSessions() {
    return this.run(db => db.prepare('SELECT gen, session_id AS sessionId, revision, max_seq AS maxSeq, is_scanned AS scanned FROM segment_sessions').all() as
      Array<{ gen: number; sessionId: string; revision: number; maxSeq: number; scanned: number }>)
  }

  /** 撤权只删该会话的引用。别的会话和下一代都可能复用同一段向量。 */
  removeSegmentSession(gen: number, sessionId: string) {
    this.run(db => inTransaction(db, () => {
      db.prepare('DELETE FROM segment_refs WHERE gen = ? AND session_id = ?').run(gen, sessionId)
      db.prepare('DELETE FROM segment_sessions WHERE gen = ? AND session_id = ?').run(gen, sessionId)
    }))
  }

  /** 一条消息的全部引用和会话进度一起提交，重试从下一条消息开始。 */
  appendReferences(gen: number, sessionId: string, revision: number, maxSeq: number, scanned: boolean,
    refs: Array<{ seq: number; segment: number; hash: string }>) {
    this.run(db => inTransaction(db, () => {
      const add = db.prepare('INSERT OR REPLACE INTO segment_refs VALUES (?, ?, ?, ?, ?)')
      for (const ref of refs) add.run(gen, sessionId, ref.seq, ref.segment, ref.hash)
      db.prepare('INSERT OR REPLACE INTO segment_sessions VALUES (?, ?, ?, ?, ?)').run(gen, sessionId, revision, maxSeq, Number(scanned))
    }))
  }

  /** 用户删掉对话记录：原话这一侧全部清掉，记忆向量不动。 */
  removeDialogue() {
    this.run(db => inTransaction(db, () => {
      for (const table of ['segment_refs', 'segment_sessions', 'segment_vectors']) db.exec(`DELETE FROM ${table}`)
      db.prepare("DELETE FROM skipped WHERE kind = 'segment'").run()
    }))
  }

  /** 调用方已遍历当前可读代的全部会话，换代时尚未重建的引用不能算孤儿。 */
  removeOrphanSegments() {
    this.run(db => db.exec('DELETE FROM segment_vectors WHERE text_hash NOT IN (SELECT text_hash FROM segment_refs)'))
  }

  /** 引用就是待嵌入清单。只读一批缺向量的段，重启或发批失败后可以接着发。 */
  missingSegments(gen: number, limit: number) {
    return this.run(db => db.prepare(`
      SELECT r.session_id AS sessionId, s.revision, r.seq, r.segment, r.text_hash AS hash
      FROM segment_refs r JOIN segment_sessions s USING (gen, session_id)
      WHERE r.gen = ? AND NOT EXISTS (SELECT 1 FROM segment_vectors WHERE text_hash = r.text_hash)
        AND NOT EXISTS (SELECT 1 FROM skipped WHERE kind = 'segment' AND key = r.text_hash)
      ORDER BY r.session_id, r.seq, r.segment LIMIT ?
    `).all(gen, limit) as Array<{ sessionId: string; revision: number; seq: number; segment: number; hash: string }>)
  }

  pending<T extends VectorKey>(items: T[]) {
    return this.run(db => {
      const skipped = db.prepare('SELECT 1 FROM skipped WHERE kind = ? AND key = ?')
      // 上一拍可能只落了队首几批，接着推进时不重复发送。
      const memory = db.prepare('SELECT 1 FROM memory_vectors WHERE copy_key = ? AND fingerprint = ?')
      const embedded = db.prepare('SELECT 1 FROM segment_vectors WHERE text_hash = ?')
      const seen = new Set<string>()
      return items.filter(item => {
        if (skipped.get(item.kind, item.key)) return false
        if (item.kind === 'memory') return !memory.get(item.copyKey, item.key)
        if (seen.has(item.key) || embedded.get(item.key)) return false
        seen.add(item.key)
        return true
      })
    })
  }

  recordFailure({ kind, code }: SemanticFailure) {
    this.run(db => inTransaction(db, () => {
      db.exec('DELETE FROM status')
      db.prepare('INSERT INTO status VALUES (?, ?)').run(JSON.stringify({ kind, code }), Date.now())
    }))
  }

  /**
   * 恢复正常后，上次失败不再留着：请求成功只清请求类的，按时比完只清 scan-timeout。
   * 后台每几秒就写入一批，也清 scan-timeout 的话，用户打开设置页时已经看不到了。先看有没有记录，平时查询不占写锁。
   */
  clearFailure(recovered: 'request' | 'scan') {
    const failure = this.lastFailure()
    if (failure && (failure.kind === 'scan-timeout') === (recovered === 'scan')) this.run(db => db.exec('DELETE FROM status'))
  }

  skip({ kind, key }: VectorKey, status: number) {
    this.run(db => db.prepare('INSERT OR REPLACE INTO skipped VALUES (?, ?, ?)').run(kind, key, String(status)))
  }

  write(keys: VectorKey[], vectors: Float32Array[]) {
    this.run(db => inTransaction(db, () => {
      const memory = db.prepare('INSERT OR REPLACE INTO memory_vectors VALUES (?, ?, ?)')
      const segment = db.prepare('INSERT OR REPLACE INTO segment_vectors VALUES (?, ?)')
      for (const [i, item] of keys.entries()) {
        const bytes = new Uint8Array(vectors[i].buffer, vectors[i].byteOffset, vectors[i].byteLength)
        if (item.kind === 'memory') memory.run(item.copyKey, item.key, bytes)
        else segment.run(item.key, bytes)
      }
    }))
  }

  memories(copies: readonly MemoryCopy[]) {
    return this.run(db => {
      const select = db.prepare('SELECT vec FROM memory_vectors WHERE copy_key = ? AND fingerprint = ?')
      const found = new Map<string, Float32Array>()
      for (const { copyKey, fingerprint } of copies) {
        const row = select.get(copyKey, fingerprint)
        if (row) found.set(copyKey, vector(row.vec as Uint8Array))
      }
      return found
    })
  }

  /** 每份引用计一段。只算当前会话修订已经扫到的部分，同文复用向量也各算一段。 */
  embeddedSegments(gen: number, sessions: readonly { sessionId: string; revision: number }[]) {
    return this.run(db => {
      const count = db.prepare(`
        SELECT COUNT(*) AS n FROM segment_sessions s
        JOIN segment_refs r USING (gen, session_id) JOIN segment_vectors v USING (text_hash)
        WHERE s.gen = ? AND s.session_id = ? AND s.revision = ? AND r.seq <= s.max_seq
      `)
      return sessions.reduce((sum, s) => sum + Number(count.get(gen, s.sessionId, s.revision)!.n), 0)
    })
  }

  skippedCount() {
    return this.run(db => Number(db.prepare('SELECT COUNT(*) AS n FROM skipped').get()!.n))
  }

  lastFailure(): (SemanticFailure & { at: number }) | undefined {
    return this.run(db => {
      const row = db.prepare('SELECT reason, failed_at FROM status').get()
      return row && { ...failureOf(String(row.reason)), at: Number(row.failed_at) }
    })
  }

  /** 按消息、段号顺序取一页，不在让出事件循环时持有读锁。 */
  *segments(gen: number, sessionId: string, revision: number) {
    let seq = -1
    let segment = -1
    for (;;) {
      const rows = this.run(db => db.prepare(`
        SELECT r.seq, r.segment, v.vec FROM segment_sessions s
        JOIN segment_refs r USING (gen, session_id) JOIN segment_vectors v USING (text_hash)
        WHERE s.gen = ? AND s.session_id = ? AND s.revision = ? AND (r.seq, r.segment) > (?, ?)
        ORDER BY r.seq, r.segment LIMIT 512
      `).all(gen, sessionId, revision, seq, segment)) as { seq: number; segment: number; vec: Uint8Array }[]
      if (!rows.length) return
      for (const row of rows) {
        seq = row.seq
        segment = row.segment
        yield { seq, segment, vec: vector(row.vec) }
      }
    }
  }

  private run<T>(fn: (db: DatabaseSync) => T): T {
    return accessStore(() => {
      try {
        return fn(this.open())
      } catch (err) {
        this.close()
        if (isSqliteCorrupt(err)) this.remove()
        throw err
      }
    })
  }

  private open(): DatabaseSync {
    if (this.db && this.sameFile()) return this.db
    this.close()
    const sqlite = loadSqliteQuietly()
    if (!sqlite) throw new VectorStoreUnavailable('node:sqlite 不可用')
    mkdirSync(dirname(this.path), { recursive: true })
    const db = this.db = new sqlite.DatabaseSync(this.path)
    this.file = statSync(this.path, { bigint: true })
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA journal_mode = TRUNCATE; PRAGMA synchronous = OFF; PRAGMA secure_delete = ON`)
    const version = db.prepare('PRAGMA user_version').get()!.user_version
    if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
      inTransaction(db, () => {
        db.exec(SCHEMA)
        db.prepare('INSERT INTO meta VALUES (?, ?, ?, NULL, NULL)').run(SCHEMA_VERSION, this.source.baseUrl, this.source.model)
      })
    } else if (version !== SCHEMA_VERSION || db.prepare('SELECT version FROM meta').get()?.version !== SCHEMA_VERSION) {
      this.remove()
      return this.open()
    }
    return db
  }
}
