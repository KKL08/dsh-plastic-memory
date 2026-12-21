import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync, rmSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CheckupCache, readExceptionRows, type RuleExceptionRow } from '../src/storage/checkup-cache.ts'
import { CHECKUP_CACHE_FILE } from '../src/storage/paths.ts'
import type { SqliteModule } from '../src/storage/root-lock.ts'
import { removeTree } from './helpers/remove-tree.ts'

// 例外表：体检结果库里的派生表。真 node:sqlite、临时目录

let dir: string
const opened: Array<{ close(): void }> = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-rule-exceptions-')) })
afterEach(async () => {
  for (const db of opened.splice(0)) db.close()
  removeTree(dir)
})

const path = () => join(dir, CHECKUP_CACHE_FILE)
function open(loadSqlite?: () => SqliteModule | undefined) {
  const warnings: string[] = []
  const cache = new CheckupCache({ path: path(), log: { info() {}, warn: (m: string) => { warnings.push(m) }, error: (m: string) => { warnings.push(m) } }, ...(loadSqlite !== undefined ? { loadSqlite } : {}) })
  opened.push(cache)
  return { cache, warnings }
}
function raw(): DatabaseSync {
  const db = new DatabaseSync(path())
  opened.push(db)
  return db
}

const W = '/projects/w'
const V = '/projects/v'
const ruleRow = (memoryId = 'mem_g', ws = W): RuleExceptionRow => ({ workspace: ws, memoryId, memoryFingerprint: `fp-${memoryId}`, counterpart: { kind: 'rule', file: 'AGENTS.md', ruleId: 'r1' } })
const memoryRow = (memoryId = 'mem_g', ws = W): RuleExceptionRow => ({ workspace: ws, memoryId, memoryFingerprint: `fp-${memoryId}`, counterpart: { kind: 'memory', memoryId: 'mem_p', fingerprint: 'fp-p' } })
const sorted = (rows: RuleExceptionRow[]) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

describe('例外表的存取', () => {
  it('新库是第 2 版，带例外表；整体替换只动这一个项目的行，列举有行的项目', () => {
    const { cache } = open()
    expect(cache.replaceExceptions(W, [ruleRow(), memoryRow()])).toBe(true)
    expect(cache.replaceExceptions(V, [ruleRow('mem_h', V)])).toBe(true)
    expect(sorted(readExceptionRows(path(), W))).toEqual(sorted([ruleRow(), memoryRow()]))
    expect(cache.replaceExceptions(W, [memoryRow('mem_x')])).toBe(true)
    expect(readExceptionRows(path(), W)).toEqual([memoryRow('mem_x')])
    expect(readExceptionRows(path(), V)).toEqual([ruleRow('mem_h', V)])
    expect(cache.exceptionWorkspaces()!.sort()).toEqual([V, W])
    expect((raw().prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
  })

  it('单行写入按主键替换；规则行的对方指纹为空，能写能读', () => {
    const { cache } = open()
    expect(cache.putException(ruleRow())).toBe(true)
    expect(cache.putException({ ...ruleRow(), memoryFingerprint: 'fp-new' })).toBe(true)
    expect(readExceptionRows(path(), W)).toEqual([{ ...ruleRow(), memoryFingerprint: 'fp-new' }])
    const stored = raw().prepare('SELECT counterpart, counterpart_fp FROM rule_exceptions').all()
    expect(stored).toEqual([{ counterpart: `rule:${JSON.stringify(['AGENTS.md', 'r1'])}`, counterpart_fp: null }])
  })

  it('结构坏了的行读出时忽略，下一次替换之后消失', () => {
    const { cache } = open()
    cache.replaceExceptions(W, [ruleRow()])
    const db = raw()
    const insert = db.prepare('INSERT INTO rule_exceptions(workspace, memory_id, counterpart, memory_fp, counterpart_fp) VALUES (?, ?, ?, ?, ?)')
    insert.run(W, 'bad1', 'rule:不是 JSON', 'fp', null)
    insert.run(W, 'bad2', 'memory:mem_p', 'fp', null)
    insert.run(W, 'bad3', 'rule:["a","b"]', 'fp', 'fp-p')
    insert.run(W, 'bad4', 'other:x', 'fp', null)
    insert.run(W, 'bad5', 'memory:mem_p', null, 'fp')
    insert.run(W, 'bad6', 'rule:["a"]', 'fp', null)
    insert.run(W, 'bad7', 'memory:', 'fp', 'fp')
    expect(readExceptionRows(path(), W)).toEqual([ruleRow()])
    cache.replaceExceptions(W, [memoryRow()])
    expect(db.prepare('SELECT memory_id FROM rule_exceptions').all()).toEqual([{ memory_id: 'mem_g' }])
  })

  it('替换事务插入中途失败：这个项目的行整体回滚，记日志，返回失败', () => {
    let inserts = 0
    class Failing extends DatabaseSync {
      prepare(sql: string) {
        const stmt = super.prepare(sql)
        if (!sql.startsWith('INSERT INTO rule_exceptions')) return stmt
        return new Proxy(stmt, { get: (t, k) => k === 'run' ? (...args: never[]) => { if (++inserts === 3) throw new Error('磁盘满'); return t.run(...args) } : Reflect.get(t, k) })
      }
    }
    const { cache, warnings } = open(() => ({ DatabaseSync: Failing as typeof DatabaseSync }))
    expect(cache.replaceExceptions(W, [ruleRow()])).toBe(true)
    expect(cache.replaceExceptions(W, [ruleRow('mem_a'), ruleRow('mem_b')])).toBe(false)
    expect(readExceptionRows(path(), W)).toEqual([ruleRow()])
    expect(warnings).toHaveLength(1)
  })

  it('版本 1 的库被打开后重建成版本 2；版本 2 被上一版重建之后再被这一版打开，表是空的', () => {
    const old = new DatabaseSync(path())
    old.exec('PRAGMA user_version = 1; CREATE TABLE checks(round TEXT NOT NULL, key TEXT NOT NULL, checked_at INTEGER, members_json TEXT, result_json TEXT, PRIMARY KEY (round, key)); CREATE TABLE meta(round TEXT PRIMARY KEY, recheck_before INTEGER NOT NULL)')
    old.close()
    const first = open()
    expect(first.cache.replaceExceptions(W, [ruleRow()])).toBe(true)
    const check = new DatabaseSync(path())
    expect((check.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2)
    check.close()
    first.cache.close()
    // 上一版打开：版本对不上，删库重建成第 1 版
    for (const suffix of ['', '-wal', '-shm']) rmSync(path() + suffix, { force: true })
    const rebuilt = new DatabaseSync(path())
    rebuilt.exec('PRAGMA user_version = 1; CREATE TABLE checks(round TEXT NOT NULL, key TEXT NOT NULL, checked_at INTEGER, members_json TEXT, result_json TEXT, PRIMARY KEY (round, key)); CREATE TABLE meta(round TEXT PRIMARY KEY, recheck_before INTEGER NOT NULL)')
    rebuilt.close()
    expect(readExceptionRows(path(), W)).toEqual([])
    const again = open()
    expect(again.cache.exceptionWorkspaces()).toEqual([])
    expect(readExceptionRows(path(), W)).toEqual([])
  })

  it('node:sqlite 不可用：列举读不了，替换和单行写都返回失败', () => {
    const { cache } = open(() => undefined)
    expect(cache.exceptionWorkspaces()).toBeUndefined()
    expect(cache.replaceExceptions(W, [ruleRow()])).toBe(false)
    expect(cache.putException(ruleRow())).toBe(false)
  })
})


describe('冻结用的只读读表', () => {
  /** 记下发出的每一条语句和打开时的选项。 */
  function recording() {
    const statements: string[] = []
    const options: unknown[] = []
    class Recording extends DatabaseSync {
      constructor(file: string, opts?: ConstructorParameters<typeof DatabaseSync>[1]) {
        super(file, opts)
        options.push(opts)
      }
      prepare(sql: string) { statements.push(sql); return super.prepare(sql) }
      exec(sql: string) { statements.push(sql); return super.exec(sql) }
    }
    return { statements, options, load: () => ({ DatabaseSync: Recording as typeof DatabaseSync }) }
  }

  it('只发 SELECT：先读版本号再读这个项目的行；只读打开、不设忙等待、不开事务', () => {
    open().cache.replaceExceptions(W, [ruleRow()])
    const rec = recording()
    expect(readExceptionRows(path(), W, rec.load)).toEqual([ruleRow()])
    expect(rec.statements.length).toBe(2)
    for (const sql of rec.statements) expect(sql.trimStart().toUpperCase().startsWith('SELECT')).toBe(true)
    expect(rec.statements.join('\n')).not.toMatch(/busy_timeout|\bBEGIN\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bCREATE\b|\bPRAGMA\s/i)
    expect(rec.options).toEqual([{ readOnly: true }])
  })

  it('库文件不存在、版本不对、没有这张表、坏库、node:sqlite 不可用：都返回空，不建库、不改文件', async () => {
    expect(readExceptionRows(path(), W)).toEqual([])
    expect(existsSync(path())).toBe(false)

    const v1 = new DatabaseSync(path())
    v1.exec('PRAGMA user_version = 1; CREATE TABLE rule_exceptions(workspace TEXT, memory_id TEXT, counterpart TEXT, memory_fp TEXT, counterpart_fp TEXT)')
    v1.prepare('INSERT INTO rule_exceptions VALUES (?, ?, ?, ?, ?)').run(W, 'mem_g', 'rule:["AGENTS.md","r1"]', 'fp', null)
    v1.close()
    expect(readExceptionRows(path(), W)).toEqual([])
    await rm(path())

    const noTable = new DatabaseSync(path())
    noTable.exec('PRAGMA user_version = 2')
    noTable.close()
    const before = await readFile(path())
    expect(readExceptionRows(path(), W)).toEqual([])
    expect(await readFile(path())).toEqual(before)
    await rm(path())

    await writeFile(path(), 'not a sqlite database at all, just text padding '.repeat(200))
    const corrupt = await readFile(path())
    expect(readExceptionRows(path(), W)).toEqual([])
    expect(await readFile(path())).toEqual(corrupt)
    expect(readExceptionRows(path(), W, () => undefined)).toEqual([])
    expect(readExceptionRows(path(), W, () => { throw new Error('没有') })).toEqual([])
  })

  it('读表失败不动普通连接：普通连接之后照常读写', async () => {
    const { cache } = open()
    expect(cache.replaceExceptions(W, [ruleRow()])).toBe(true)
    expect(readExceptionRows(join(dir, 'missing.sqlite'), W)).toEqual([])
    expect(cache.putException(memoryRow())).toBe(true)
    expect(cache.exceptionWorkspaces()).toEqual([W])
  })

  it('WAL 模式下另一条连接持有写事务：读到已提交的行', () => {
    const { cache } = open()
    cache.replaceExceptions(W, [ruleRow()])
    const writer = raw()
    writer.exec('BEGIN IMMEDIATE')
    writer.prepare('DELETE FROM rule_exceptions').run()
    try {
      expect(readExceptionRows(path(), W)).toEqual([ruleRow()])
    } finally {
      writer.exec('ROLLBACK')
    }
  })

  it('回滚日志模式下另一条连接持有排他锁：立即返回空，不等', () => {
    const db = raw()
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA user_version = 2;
      CREATE TABLE rule_exceptions(workspace TEXT NOT NULL, memory_id TEXT NOT NULL, counterpart TEXT NOT NULL, memory_fp TEXT, counterpart_fp TEXT, PRIMARY KEY (workspace, memory_id, counterpart))`)
    db.prepare('INSERT INTO rule_exceptions VALUES (?, ?, ?, ?, ?)').run(W, 'mem_g', 'rule:["AGENTS.md","r1"]', 'fp', null)
    expect(readExceptionRows(path(), W)).toHaveLength(1)
    db.exec('BEGIN EXCLUSIVE')
    db.prepare('DELETE FROM rule_exceptions').run()
    try {
      const started = performance.now()
      expect(readExceptionRows(path(), W)).toEqual([])
      expect(performance.now() - started).toBeLessThan(300)
    } finally {
      db.exec('ROLLBACK')
    }
  })
})
