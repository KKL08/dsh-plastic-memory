import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CheckupCache, readAllExceptionRows, type RuleExceptionRow } from '../src/storage/checkup-cache.ts'
import { CHECKUP_CACHE_FILE } from '../src/storage/paths.ts'
import type { SqliteModule } from '../src/storage/root-lock.ts'

// 体检收尾按全局记忆聚合项目时读整张例外表：读不全就整表不用，不给部分结果

let dir: string
const opened: Array<{ close(): void }> = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-all-exceptions-')) })
afterEach(async () => {
  for (const db of opened.splice(0)) db.close()
  await rm(dir, { recursive: true, force: true })
})

const path = () => join(dir, CHECKUP_CACHE_FILE)
function open(loadSqlite?: () => SqliteModule | undefined) {
  const cache = new CheckupCache({ path: path(), log: { info() {}, warn() {}, error() {} }, ...(loadSqlite !== undefined ? { loadSqlite } : {}) })
  opened.push(cache)
  return cache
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
const sorted = (rows: RuleExceptionRow[] | undefined) => rows === undefined ? rows : [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
const insertRaw = (workspace: unknown, memoryId: string, counterpart: string, fp: string | null, counterpartFp: string | null) =>
  raw().prepare('INSERT INTO rule_exceptions(workspace, memory_id, counterpart, memory_fp, counterpart_fp) VALUES (?, ?, ?, ?, ?)').run(workspace as string, memoryId, counterpart, fp, counterpartFp)

describe('读整张例外表', () => {
  it('读出所有项目的全部行；空表读成空数组', () => {
    const cache = open()
    cache.replaceExceptions(W, [])
    expect(readAllExceptionRows(path())).toEqual([])
    cache.replaceExceptions(W, [ruleRow(), memoryRow()])
    cache.replaceExceptions(V, [ruleRow('mem_h', V)])
    expect(sorted(readAllExceptionRows(path()))).toEqual(sorted([ruleRow(), memoryRow(), ruleRow('mem_h', V)]))
  })

  it('经体检结果库实例读：和直接读的结果一样', () => {
    const cache = open()
    cache.replaceExceptions(W, [ruleRow(), memoryRow()])
    expect(sorted(cache.readAllExceptions())).toEqual(sorted(readAllExceptionRows(path())))
    expect(cache.readAllExceptions()).toHaveLength(2)
  })

  it.each([
    ['对方编码坏了', () => insertRaw(W, 'bad', 'rule:不是 JSON', 'fp', null)],
    ['项目为空', () => insertRaw('', 'bad', 'rule:["a","b"]', 'fp', null)],
    ['项目不是绝对路径', () => insertRaw('projects/w', 'bad', 'rule:["a","b"]', 'fp', null)],
  ])('有一行%s：整表不用', (_name, corrupt) => {
    const cache = open()
    cache.replaceExceptions(W, [ruleRow()])
    corrupt()
    expect(readAllExceptionRows(path())).toBeUndefined()
  })

  it('库文件不存在、版本不对、没有这张表、坏库、node:sqlite 不可用：读不了，不建库、不改文件', async () => {
    expect(readAllExceptionRows(path())).toBeUndefined()
    expect(existsSync(path())).toBe(false)

    const v1 = new DatabaseSync(path())
    v1.exec('PRAGMA user_version = 1; CREATE TABLE rule_exceptions(workspace TEXT, memory_id TEXT, counterpart TEXT, memory_fp TEXT, counterpart_fp TEXT)')
    v1.close()
    expect(readAllExceptionRows(path())).toBeUndefined()
    await rm(path())

    const noTable = new DatabaseSync(path())
    noTable.exec('PRAGMA user_version = 2')
    noTable.close()
    const before = await readFile(path())
    expect(readAllExceptionRows(path())).toBeUndefined()
    expect(await readFile(path())).toEqual(before)
    await rm(path())

    await writeFile(path(), 'not a sqlite database at all, just text padding '.repeat(200))
    const corrupt = await readFile(path())
    expect(readAllExceptionRows(path())).toBeUndefined()
    expect(await readFile(path())).toEqual(corrupt)
    expect(readAllExceptionRows(path(), () => undefined)).toBeUndefined()
    expect(readAllExceptionRows(path(), () => { throw new Error('没有') })).toBeUndefined()
  })

  it('回滚日志模式下另一条连接持有排他锁：读不了，不等', () => {
    const db = raw()
    db.exec(`PRAGMA journal_mode = DELETE; PRAGMA user_version = 2;
      CREATE TABLE rule_exceptions(workspace TEXT NOT NULL, memory_id TEXT NOT NULL, counterpart TEXT NOT NULL, memory_fp TEXT, counterpart_fp TEXT, PRIMARY KEY (workspace, memory_id, counterpart))`)
    db.prepare('INSERT INTO rule_exceptions VALUES (?, ?, ?, ?, ?)').run(W, 'mem_g', 'rule:["AGENTS.md","r1"]', 'fp', null)
    expect(readAllExceptionRows(path())).toHaveLength(1)
    db.exec('BEGIN EXCLUSIVE')
    try {
      expect(readAllExceptionRows(path())).toBeUndefined()
    } finally {
      db.exec('ROLLBACK')
    }
  })

  it('只读：业务表内容不变，体检结果库实例的连接照常读写', () => {
    const cache = open()
    cache.replaceExceptions(W, [ruleRow()])
    cache.write('round', { key: 'k', checkedAt: 1, members: [], result: {} })
    const dump = () => ({
      exceptions: raw().prepare('SELECT * FROM rule_exceptions ORDER BY workspace, memory_id, counterpart').all(),
      checks: raw().prepare('SELECT * FROM checks').all(),
      tables: raw().prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all(),
    })
    const before = dump()
    expect(cache.readAllExceptions()).toEqual([ruleRow()])
    insertRaw(W, 'bad', 'other:x', 'fp', null)
    expect(cache.readAllExceptions()).toBeUndefined()
    raw().prepare("DELETE FROM rule_exceptions WHERE memory_id = 'bad'").run()
    expect(dump()).toEqual(before)
    expect(cache.putException(memoryRow())).toBe(true)
    expect(cache.exceptionWorkspaces()).toEqual([W])
  })
})
