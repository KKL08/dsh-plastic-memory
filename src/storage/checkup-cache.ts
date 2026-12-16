import { mkdirSync, rmSync, statSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { inTransaction, isSqliteBusy, isSqliteCorrupt, loadSqliteQuietly, type SqliteModule } from './root-lock.ts'
import { describeError } from './state-files.ts'
import type { MemoryLogger } from './table.ts'

/**
 * 体检结果库：增量体检按批存下的结论。一个 SQLite 库，放在记忆根之外、每台机器一份，和派生索引库分开（有自己的版本号）。
 *  - checks：一轮（一个范围，或跨项目比较）里一批的结论。键是批的键（成员和判断上下文的摘要），带检查时刻、成员（副本身份和扫描指纹）、结论原文。
 *  - meta：一轮的「全部重查」时刻：早于它查的结论不再直接用。
 *  - rule_exceptions：例外表（见 RuleExceptionRow）。体检收尾按账本和当时的证据整体重算各项目的行，用户裁成例外后单行写；
 *    冻结快照时经 readExceptionRows 只读。丢了、坏了、被别的版本重建了，等下一次覆盖到这个项目的同步重算。
 *
 * 这个库可丢：丢了、坏了、读不了只多花 token（例外表的行等下一次同步补回，期间注入少了标注）。
 * - 打不开、正忙、读不了：这一次按库里什么都没有处理（readRound 返回 undefined），不删库。打不开（不是忙）的，这次体检里不再试，
 *   下一次体检开始时（retryOpen）再试。
 * - 写不进去：write 返回 false，记一条日志；结论留在调用方的内存里照常用，下次重查。
 * - 结构版本和本插件的不一样、库文件损坏：只删这个库自己的文件，重建。
 * - 别的进程删库重建过（路径上换了一个文件）：下一次用库时关掉旧连接，按上面的流程重新打开。
 * 读出的行先过结构校验（成员是字符串对、检查时刻是合法时间、结论是合法 JSON），过不了的当没有这一行。
 * 行里不存记忆正文，只存副本身份、指纹和模型给的结论（已遮过密钥）。几个进程各开各的连接；同键的行后写的覆盖先写的。
 */

/**
 * 库的结构版本：只管表和列。结论的形状不算在内，由调用方按轮校验、对不上当没有这一行（普通轮见 governance/checkup-plan.ts findingsRows）。
 * 例外表和 checks 同库、共用这个版本号，版本一变冻结快照读例外表就读空，所以结论换形状不升它。
 */
const SCHEMA_VERSION = 2

/** 一批的结论（结构校验过的）。result 是结论原文解析出的值，形状由调用方按轮校验。 */
export interface CheckupCacheRow {
  key: string
  checkedAt: number
  members: Array<readonly [string, string]>
  result: unknown
}

/** 一轮读到的内容：结构校验过的行、全部重查的时刻（没有为 0）。 */
export interface CheckupRound {
  rows: CheckupCacheRow[]
  recheckBefore: number
}

/**
 * 例外行的对方：W 的一条规则（文件、规则号），或 W 的一条记忆（id 和它的扫描内容指纹）。
 * 落盘时规则写 `rule:` 加 JSON([文件, 规则号])，记忆写 `memory:` 加 id；规则行的对方指纹为空。
 */
export type RuleExceptionCounterpart = { kind: 'rule'; file: string; ruleId: string } | { kind: 'memory'; memoryId: string; fingerprint: string }

/**
 * 例外表的一行：项目 W 里，全局记忆 memoryId（全局副本，扫描内容指纹 memoryFingerprint）另有规定，对方见 counterpart。
 * 表是账本加当时证据算出的派生表，可以丢；主键是（W，全局记忆，对方）。
 */
export interface RuleExceptionRow {
  workspace: string
  memoryId: string
  memoryFingerprint: string
  counterpart: RuleExceptionCounterpart
}

export interface CheckupCacheOptions {
  /** 库文件的路径（接线层给 localStateDir 下的那个）。 */
  path: string
  log: MemoryLogger
  /** 只为测试注入：加载 node:sqlite。返回 undefined 或抛错按不可用处理。 */
  loadSqlite?: () => SqliteModule | undefined
}

export class CheckupCache {
  private readonly path: string
  private readonly log: MemoryLogger
  private readonly loadSqlite: () => SqliteModule | undefined
  private db: DatabaseSync | undefined
  /** db 打开时库文件的身份（设备号、inode）。别的进程删库重建过，路径上就换了一个文件，这条连接的读写落不到它上面。 */
  private dbFile: FileIdentity | undefined
  /** 这次体检里打开失败过（不是忙）：到下一次体检开始（retryOpen）之前不再试。 */
  private isBroken = false

  constructor(opts: CheckupCacheOptions) {
    // 懒打开：构造不做 I/O
    this.path = opts.path
    this.log = opts.log
    this.loadSqlite = opts.loadSqlite ?? loadSqliteQuietly
  }

  /** 读一轮：结构校验过的全部行和全部重查的时刻。库这次读不了为 undefined。 */
  readRound(round: string): CheckupRound | undefined {
    return this.exec('读', (db) => {
      const raw = db.prepare('SELECT key, checked_at, members_json, result_json FROM checks WHERE round = ?').all(round) as Array<Record<string, unknown>>
      const meta = db.prepare('SELECT recheck_before FROM meta WHERE round = ?').get(round) as { recheck_before: unknown } | undefined
      const recheckBefore = typeof meta?.recheck_before === 'number' && Number.isFinite(meta.recheck_before) ? meta.recheck_before : 0
      return { rows: raw.flatMap(row => parseRow(row) ?? []), recheckBefore }
    })
  }

  /** 写一批的结论（同轮同键的替换掉）。写不进去返回 false 并记日志。 */
  write(round: string, row: CheckupCacheRow): boolean {
    return this.exec('写', (db) => {
      db.prepare('INSERT OR REPLACE INTO checks(round, key, checked_at, members_json, result_json) VALUES (?, ?, ?, ?, ?)')
        .run(round, row.key, row.checkedAt, JSON.stringify(row.members), JSON.stringify(row.result))
      return true
    }) ?? false
  }

  /**
   * 全部重查：这几轮此刻之前查的结论不再直接用。记的时刻不早于 at，也晚于库里这一轮最晚查的那一行（同一毫秒里先查、再点全部重查，
   * 旧行也作废）；已经记了更晚的时刻的不往回改。写不进去返回 false 并记日志。
   */
  markRecheck(rounds: readonly string[], at: number): boolean {
    return this.exec('写', (db) => {
      inTransaction(db, () => {
        const latest = db.prepare('SELECT MAX(checked_at) AS latest FROM checks WHERE round = ?')
        const put = db.prepare('INSERT INTO meta(round, recheck_before) VALUES (?, ?) ON CONFLICT(round) DO UPDATE SET recheck_before = MAX(recheck_before, excluded.recheck_before)')
        for (const round of rounds) {
          const checked = (latest.get(round) as { latest: unknown } | undefined)?.latest
          put.run(round, typeof checked === 'number' && Number.isFinite(checked) ? Math.max(at, checked + 1) : at)
        }
      })
      return true
    }) ?? false
  }

  /**
   * 一轮查全了之后清理：删掉键不在 keep 里的行和早于 recheckBefore 查的行，再删掉不晚于 recheckBefore 的全部重查时刻
   * （这之后别处又点了全部重查的，留着它的）。删不掉记日志。
   * startedAt：清理的扫描开始的时刻。检查时刻是整数且晚于它的行不删：那是这次扫描开始之后别处写的，不在这次读到的范围里，
   * 按这次的键清会把别处刚写的新结论删掉。不给时不按时刻留行。
   */
  prune(round: string, keep: ReadonlySet<string>, recheckBefore: number, startedAt?: number): void {
    this.exec('清理', (db) => {
      inTransaction(db, () => {
        const rows = db.prepare('SELECT key, checked_at FROM checks WHERE round = ?').all(round) as Array<{ key: string; checked_at: unknown }>
        const drop = db.prepare('DELETE FROM checks WHERE round = ? AND key = ?')
        for (const row of rows) {
          if (startedAt !== undefined && Number.isSafeInteger(row.checked_at) && (row.checked_at as number) > startedAt) continue
          const isOld = typeof row.checked_at !== 'number' || row.checked_at < recheckBefore
          if (!keep.has(row.key) || isOld) drop.run(round, row.key)
        }
        db.prepare('DELETE FROM meta WHERE round = ? AND recheck_before <= ?').run(round, recheckBefore)
      })
    })
  }

  /** 删掉一轮的全部行和全部重查时刻（项目已经不在了）。删不掉记日志。 */
  dropRound(round: string): void {
    this.exec('清理', (db) => {
      inTransaction(db, () => {
        db.prepare('DELETE FROM checks WHERE round = ?').run(round)
        db.prepare('DELETE FROM meta WHERE round = ?').run(round)
      })
    })
  }

  /** 库里有记录的轮。读不了为 undefined。 */
  rounds(): string[] | undefined {
    return this.exec('读', db => (db.prepare('SELECT round FROM checks UNION SELECT round FROM meta').all() as Array<{ round: unknown }>)
      .flatMap(r => (typeof r.round === 'string' ? [r.round] : [])))
  }

  /** 例外表里有行的项目。读不了为 undefined。 */
  exceptionWorkspaces(): string[] | undefined {
    return this.exec('读', db => (db.prepare('SELECT DISTINCT workspace FROM rule_exceptions').all() as Array<{ workspace: unknown }>)
      .flatMap(r => (typeof r.workspace === 'string' ? [r.workspace] : [])))
  }

  /** 把项目 workspace 的例外行整体换成 rows（同一个事务里先删后插）。打不开、事务失败时回滚、记日志，返回 false。 */
  replaceExceptions(workspace: string, rows: readonly RuleExceptionRow[]): boolean {
    return this.exec('写', (db) => {
      inTransaction(db, () => {
        db.prepare('DELETE FROM rule_exceptions WHERE workspace = ?').run(workspace)
        const insert = db.prepare('INSERT INTO rule_exceptions(workspace, memory_id, counterpart, memory_fp, counterpart_fp) VALUES (?, ?, ?, ?, ?)')
        for (const row of rows) insert.run(...exceptionColumns(row))
      })
      return true
    }) ?? false
  }

  /** 写一行例外（同主键的替换掉）。打不开、写不进去时记日志，返回 false。 */
  putException(row: RuleExceptionRow): boolean {
    return this.exec('写', (db) => {
      db.prepare('INSERT OR REPLACE INTO rule_exceptions(workspace, memory_id, counterpart, memory_fp, counterpart_fp) VALUES (?, ?, ?, ?, ?)').run(...exceptionColumns(row))
      return true
    }) ?? false
  }

  /** 读整张例外表（见 readAllExceptionRows）：另开只读连接，不经本实例的连接，不改它的打开状态。读不全为 undefined。 */
  readAllExceptions(): RuleExceptionRow[] | undefined {
    return readAllExceptionRows(this.path, this.loadSqlite)
  }

  /** 一次体检开始时调：上一次体检里打不开（不是忙）的库再试一次。 */
  retryOpen(): void {
    this.isBroken = false
  }

  close(): void {
    const db = this.db
    this.db = undefined
    if (db !== undefined) closeQuietly(db)
  }

  /** 在库上执行；库不可用返回 undefined。执行中出错关掉连接，下次重新打开；是库坏了就删掉，下次重建。 */
  private exec<T>(what: string, fn: (db: DatabaseSync) => T): T | undefined {
    const db = this.open()
    if (db === undefined) return undefined
    try {
      return fn(db)
    } catch (err) {
      this.close()
      if (isSqliteCorrupt(err)) this.removeFiles()
      this.log.warn(`[plastic-memory] 体检结果库${what}失败，这一次不用它，下次体检重查：${this.path}（${describeError(err)}）`)
      return undefined
    }
  }

  /**
   * 拿连接：缓存的连接先核对它还是路径上的那个库文件（stat 失败按已被换掉算），不是就关掉，按下面的流程重新打开
   * （版本不符、损坏照旧重建，忙照旧这次不用）。
   * 打开前后各取一次路径上的文件身份：前后不一样，说明打开期间文件被换了，这条连接连的可能是旧文件，关掉，这一次按忙处理
   * （不置坏库标记，下次调用再试）。打开前文件不在、由这次打开新建的，以新建之后的身份为准。
   * 判出版本不符、损坏时，先确认路径上还是打开前那个文件才删：被换上的可能是一份好库，不删，同样按忙处理。
   */
  private open(): DatabaseSync | undefined {
    if (this.db !== undefined && !isSameFile(this.dbFile, fileIdentity(this.path))) this.close()
    if (this.db !== undefined || this.isBroken) return this.db
    let sqlite: SqliteModule | undefined
    try {
      sqlite = this.loadSqlite()
    } catch {
      sqlite = undefined
    }
    if (sqlite === undefined) return this.giveUp('node:sqlite 不可用')
    let before: FileIdentity | undefined
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      before = fileIdentity(this.path)
      try {
        this.db = openCache(sqlite, this.path)
      } catch (err) {
        if (isSqliteBusy(err)) return this.busy(err)
        // 结构版本不同、库文件损坏：库里的东西丢了只多花 token，换新库。别的原因（权限、磁盘）不删
        if (!(err instanceof SchemaMismatchError) && !isSqliteCorrupt(err)) throw err
        if (!isSameFile(before, fileIdentity(this.path))) return this.busy(new Error(REPLACED_WHILE_OPENING))
        this.removeFiles()
        before = fileIdentity(this.path)
        this.db = openCache(sqlite, this.path)
      }
    } catch (err) {
      if (isSqliteBusy(err)) return this.busy(err)
      return this.giveUp(describeError(err))
    }
    const after = fileIdentity(this.path)
    if (after === undefined || (before !== undefined && !isSameFile(before, after))) {
      this.close()
      return this.busy(new Error(REPLACED_WHILE_OPENING))
    }
    this.dbFile = after
    return this.db
  }

  private busy(err: unknown): undefined {
    this.log.warn(`[plastic-memory] 体检结果库正忙，这一次不用它：${this.path}（${describeError(err)}）`)
    return undefined
  }

  private removeFiles(): void {
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      try { rmSync(this.path + suffix, { force: true }) } catch { /* 删不掉：下次打开再试 */ }
    }
  }

  private giveUp(reason: string): undefined {
    this.isBroken = true
    this.log.warn(`[plastic-memory] 体检结果库不可用，这次体检整批重查，下次体检再试：${this.path}（${reason}）`)
    return undefined
  }
}

/** 一行的结构校验：成员是字符串对的数组、检查时刻是非负的有限整数、结论是合法 JSON。过不了为 undefined。 */
function parseRow(row: Record<string, unknown>): CheckupCacheRow | undefined {
  const { key, checked_at: checkedAt, members_json: membersJson, result_json: resultJson } = row
  if (typeof key !== 'string' || typeof checkedAt !== 'number' || !Number.isSafeInteger(checkedAt) || checkedAt < 0) return undefined
  if (typeof membersJson !== 'string' || typeof resultJson !== 'string') return undefined
  let members: unknown
  let result: unknown
  try {
    members = JSON.parse(membersJson)
    result = JSON.parse(resultJson)
  } catch {
    return undefined
  }
  const isPair = (m: unknown): m is [string, string] => Array.isArray(m) && m.length === 2 && typeof m[0] === 'string' && typeof m[1] === 'string'
  if (!Array.isArray(members) || !members.every(isPair)) return undefined
  return { key, checkedAt, members, result }
}

/** 例外行落盘的五列：项目、全局记忆、对方（编码见 RuleExceptionCounterpart）、全局记忆指纹、对方指纹（规则行为空）。 */
function exceptionColumns(row: RuleExceptionRow): [string, string, string, string, string | null] {
  const c = row.counterpart
  return c.kind === 'rule'
    ? [row.workspace, row.memoryId, `${RULE_PREFIX}${JSON.stringify([c.file, c.ruleId])}`, row.memoryFingerprint, null]
    : [row.workspace, row.memoryId, `${MEMORY_PREFIX}${c.memoryId}`, row.memoryFingerprint, c.fingerprint]
}

const RULE_PREFIX = 'rule:'
const MEMORY_PREFIX = 'memory:'

/**
 * 例外行的结构校验（例外表唯一的一处）：全局记忆和它的指纹是字符串；对方是规则（`rule:` 加两个字符串的 JSON 数组、对方指纹为空）
 * 或记忆（`memory:` 加非空 id、对方指纹是字符串）。过不了为 undefined，按没有这一行处理，下一次替换时覆盖掉。
 */
function parseExceptionRow(workspace: string, row: Record<string, unknown>): RuleExceptionRow | undefined {
  const { memory_id: memoryId, counterpart, memory_fp: memoryFingerprint, counterpart_fp: counterpartFingerprint } = row
  if (typeof memoryId !== 'string' || typeof memoryFingerprint !== 'string' || typeof counterpart !== 'string') return undefined
  if (counterpart.startsWith(RULE_PREFIX)) {
    if (counterpartFingerprint !== null) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(counterpart.slice(RULE_PREFIX.length))
    } catch {
      return undefined
    }
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string') return undefined
    return { workspace, memoryId, memoryFingerprint, counterpart: { kind: 'rule', file: parsed[0], ruleId: parsed[1] } }
  }
  const other = counterpart.slice(MEMORY_PREFIX.length)
  if (!counterpart.startsWith(MEMORY_PREFIX) || other === '' || typeof counterpartFingerprint !== 'string') return undefined
  return { workspace, memoryId, memoryFingerprint, counterpart: { kind: 'memory', memoryId: other, fingerprint: counterpartFingerprint } }
}

/**
 * 冻结快照读例外表：每次用只读方式开一条新连接、读完关掉，不经 CheckupCache（不建库、不迁移、不删文件、不改它的打开状态）。
 * 忙等待保持默认的 0、不重试，只发 SELECT：先读版本号，再读项目 workspace 的行（结构校验同 parseExceptionRow）。
 * 库文件不存在、版本不是本插件的、没有这张表、忙、坏、node:sqlite 不可用，一律返回空。只读连接可能建立或更新 -wal、-shm 协调文件。
 */
export function readExceptionRows(path: string, workspace: string, loadSqlite: () => SqliteModule | undefined = loadSqliteQuietly): RuleExceptionRow[] {
  let db: DatabaseSync | undefined
  try {
    const sqlite = loadSqlite()
    if (sqlite === undefined) return []
    db = new sqlite.DatabaseSync(path, { readOnly: true })
    const version = (db.prepare('SELECT user_version FROM pragma_user_version').get() as { user_version: unknown } | undefined)?.user_version
    if (version !== SCHEMA_VERSION) return []
    const rows = db.prepare('SELECT memory_id, counterpart, memory_fp, counterpart_fp FROM rule_exceptions WHERE workspace = ?').all(workspace) as Array<Record<string, unknown>>
    return rows.flatMap(row => parseExceptionRow(workspace, row) ?? [])
  } catch {
    return []
  } finally {
    if (db !== undefined) closeQuietly(db)
  }
}

/**
 * 读整张例外表（体检收尾按全局记忆聚合项目用）：做法同 readExceptionRows（独立只读连接、忙等待 0、只发 SELECT，不建库、不迁移、不删文件）。
 * 要的是「表里此刻有哪些行」的完整答案：库文件不存在、版本不是本插件的、没有这张表、忙、坏、node:sqlite 不可用、任何异常、
 * 有一行结构不合（parseExceptionRow 的各项，另加项目是非空的绝对路径），一律返回 undefined，不给部分结果。表是空的返回空数组。
 */
export function readAllExceptionRows(path: string, loadSqlite: () => SqliteModule | undefined = loadSqliteQuietly): RuleExceptionRow[] | undefined {
  let db: DatabaseSync | undefined
  try {
    const sqlite = loadSqlite()
    if (sqlite === undefined) return undefined
    db = new sqlite.DatabaseSync(path, { readOnly: true })
    const version = (db.prepare('SELECT user_version FROM pragma_user_version').get() as { user_version: unknown } | undefined)?.user_version
    if (version !== SCHEMA_VERSION) return undefined
    const rows: RuleExceptionRow[] = []
    for (const row of db.prepare('SELECT workspace, memory_id, counterpart, memory_fp, counterpart_fp FROM rule_exceptions').all() as Array<Record<string, unknown>>) {
      const { workspace } = row
      const parsed = typeof workspace === 'string' && isAbsolute(workspace) ? parseExceptionRow(workspace, row) : undefined
      if (parsed === undefined) return undefined
      rows.push(parsed)
    }
    return rows
  } catch {
    return undefined
  } finally {
    if (db !== undefined) closeQuietly(db)
  }
}

class SchemaMismatchError extends Error {
  constructor(version: number) {
    super(`库的结构版本是 ${version}，本插件用 ${SCHEMA_VERSION}`)
  }
}

function openCache(sqlite: SqliteModule, path: string): DatabaseSync {
  const db = new sqlite.DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout = 1000')
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    if (version !== 0 && version !== SCHEMA_VERSION) throw new SchemaMismatchError(version)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA synchronous = NORMAL')
    if (version === 0) {
      inTransaction(db, () => {
        db.exec('CREATE TABLE IF NOT EXISTS checks(round TEXT NOT NULL, key TEXT NOT NULL, checked_at INTEGER, members_json TEXT, result_json TEXT, PRIMARY KEY (round, key))')
        db.exec('CREATE TABLE IF NOT EXISTS meta(round TEXT PRIMARY KEY, recheck_before INTEGER NOT NULL)')
        db.exec('CREATE TABLE IF NOT EXISTS rule_exceptions(workspace TEXT NOT NULL, memory_id TEXT NOT NULL, counterpart TEXT NOT NULL, memory_fp TEXT, counterpart_fp TEXT, PRIMARY KEY (workspace, memory_id, counterpart))')
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      })
    }
    try {
      db.prepare('SELECT round, key, checked_at, members_json, result_json FROM checks LIMIT 1').get()
      db.prepare('SELECT round, recheck_before FROM meta LIMIT 1').get()
      db.prepare('SELECT workspace, memory_id, counterpart, memory_fp, counterpart_fp FROM rule_exceptions LIMIT 1').get()
    } catch (err) {
      // 版本号对、表的样子不对：同样换新库
      if (isSqliteBusy(err) || isSqliteCorrupt(err)) throw err
      throw new SchemaMismatchError(version)
    }
    return db
  } catch (err) {
    closeQuietly(db)
    throw err
  }
}

const REPLACED_WHILE_OPENING = '打开期间路径上的库文件被换掉了'

/** 文件身份：设备号加 inode（按 bigint 取，不丢精度）。 */
type FileIdentity = { dev: bigint; ino: bigint }

/** 路径上此刻那个文件的身份；stat 失败（多半是文件不在了）为 undefined。 */
function fileIdentity(path: string): FileIdentity | undefined {
  try {
    const s = statSync(path, { bigint: true })
    return { dev: s.dev, ino: s.ino }
  } catch {
    return undefined
  }
}

/** 两个身份是同一个文件；有一边不知道就不算。 */
function isSameFile(a: FileIdentity | undefined, b: FileIdentity | undefined): boolean {
  return a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino
}

function closeQuietly(db: DatabaseSync): void {
  try {
    db.close()
  } catch {
    // 已关闭
  }
}
