import { afterEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { copyFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { exceptionWorld, ruleEntryOf, settledAs, worldModel, ws, type ExceptionWorld } from '../helpers/rule-exception-world.ts'
import { spawnWorker, type LineWorker } from '../helpers/spawn-worker.ts'
import { prereadSnapshot } from '../../src/runtime.ts'
import { scanContentFingerprint } from '../../src/governance/changeset.ts'
import { CheckupCache, type RuleExceptionRow } from '../../src/storage/checkup-cache.ts'
import { canReplaceOpenDatabase } from '../helpers/platform.ts'

// 同步的确定性屏障：锁外读完、进锁、取锁内证据、提交替换这几个点之间插入别的操作

const WORKER = fileURLToPath(new URL('../helpers/exception-sync-worker.ts', import.meta.url))
const worlds: ExceptionWorld[] = []
const workers: LineWorker[] = []
afterEach(async () => {
  for (const child of workers.splice(0)) await child.kill()
  for (const w of worlds.splice(0)) await w.close()
})

async function setup(opts: { hasOwnMemory?: boolean } = {}) {
  const w = await exceptionWorld()
  worlds.push(w)
  const W = await w.project('w')
  w.layers[W] = [w.file(W, '注释用英文')]
  const g = await w.put({ id: 'mem_g', content: '注释用中文' })
  if (opts.hasOwnMemory === true) await w.put({ id: 'mem_own', scope: 'workspace', workspacePath: W, content: '项目自己的一条' })
  return { w, W, g, target: w.target(W, '注释用英文') }
}

describe('同步的屏障', () => {
  it('锁外读完指令文件、进锁之前，用户把对规则的矛盾裁成例外：同步结果里有这一行', async () => {
    const { w, W, g, target } = await setup()
    const conflict = await w.entry(ruleEntryOf('rule-conflict', g, target))
    w.onRead = async (key) => {
      if (key !== W) return
      w.onRead = undefined
      expect(await w.e.decisions.settle(conflict.id, 'exception', w.e.clock.now)).toBe(true)
    }
    await w.scan(ws(W))
    expect(w.rows(W)).toEqual([{ workspace: W, memoryId: g.id, memoryFingerprint: scanContentFingerprint(g), counterpart: { kind: 'rule', file: 'AGENTS.md', ruleId: target.ruleId } }])
  })

  it('锁外读完指令文件、进锁之前全局记忆被改：按锁内证据算，没有行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    w.reads.clear()
    w.onRead = async (key) => {
      if (key !== W) return
      w.onRead = undefined
      await w.put({ ...g, content: '注释改用英文' })
    }
    await w.scan(ws(W))
    expect(w.reads.get(W)).toBe(1)
    expect(w.rows(W)).toEqual([])
  })

  it('规则在这一轮读到的文件里缺、读完之后恢复：这一次删行，下一次同步加回来', async () => {
    const { w, W, g, target } = await setup({ hasOwnMemory: true })
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    const m = worldModel()
    await w.scan(ws(W), m)
    expect(w.rows(W)).toHaveLength(1)
    w.layers[W] = [w.file(W, '提交前跑测试')]
    w.onRead = (key) => {
      if (key !== W) return
      w.onRead = undefined
      w.layers[W] = [w.file(W, '注释用英文')]
    }
    await w.scan(ws(W), m)
    expect(m.calls).toBeGreaterThan(0)
    expect(w.rows(W)).toEqual([])
    await w.scan(ws(W), m)
    expect(w.rows(W)).toHaveLength(1)
  })

  it('两个进程同步同一个项目：第二个在第一个放锁之前进不了锁；结果是后进锁的那一份，不会两份混在一起', async () => {
    for (const later of ['without-rule', 'with-rule'] as const) {
      const { w, W, g, target } = await setup()
      await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
      await w.entry(ruleEntryOf('rule-conflict', g, w.target(W, '提交前跑测试'), settledAs('exception')))
      // 先进锁的进程（测试进程）看到「注释用英文」或「提交前跑测试」之一，后进锁的（子进程）看到另一条
      const first = later === 'without-rule' ? '注释用英文' : '提交前跑测试'
      const second = later === 'without-rule' ? '提交前跑测试' : '注释用英文'
      w.layers[W] = [w.file(W, first)]
      const setupFile = join(w.e.root, 'worker-setup.json')
      await writeFile(setupFile, JSON.stringify({
        memoryRoot: w.e.memoryRoot, dbPath: w.dbPath, workspace: W, now: w.e.clock.now, entries: (await w.e.pending.list()).map(([, e]) => e), files: [w.file(W, second)],
      }))
      const child = spawnWorker(WORKER, [setupFile])
      workers.push(child)
      const next = async () => JSON.parse(await child.nextLine()) as { event: string; rows?: RuleExceptionRow[] }
      expect((await next()).event).toBe('ready')
      const writes: string[] = []
      const realReplace = w.e.db.replaceExceptions.bind(w.e.db)
      w.e.db.replaceExceptions = (ws_, rows) => { writes.push('first'); return realReplace(ws_, rows) }
      // 测试进程在写锁内列账本时，子进程开始体检：它撞上忙、挂上退避等待，还没进锁
      let whileHeld: string | undefined
      const realList = w.e.decisions.listAllChecked.bind(w.e.decisions)
      w.e.decisions.listAllChecked = async () => {
        w.e.decisions.listAllChecked = realList
        child.send('scan')
        whileHeld = (await next()).event
        return realList()
      }
      await w.scan(ws(W))
      expect(whileHeld).toBe('waiting')
      expect(writes).toEqual(['first'])
      child.send('release')
      const events: Array<{ event: string; rows?: RuleExceptionRow[] }> = []
      for (let e = await next(); ; e = await next()) {
        events.push(e)
        if (e.event === 'done' || e.event === 'error') break
      }
      expect(events[0]!.event).toBe('entered')
      expect(events.at(-1)!.event).toBe('done')
      const replaced = events.filter(e => e.event === 'replace')
      expect(replaced).toHaveLength(1)
      const expected = replaced[0]!.rows!
      expect(expected).toHaveLength(1)
      expect(expected[0]!.counterpart).toMatchObject({ kind: 'rule', ruleId: w.target(W, second).ruleId })
      expect(w.rows(W)).toEqual(expected)
      child.child.stdin!.end()
      expect((await child.exited)[0]).toBe(0)
    }
  }, 30_000)
})

describe('版本交替', () => {
  it('版本 2 被上一版重建之后再被这一版打开，表是空的，下一次同步补回', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    w.e.db.close()
    for (const suffix of ['', '-wal', '-shm']) await rm(w.dbPath + suffix, { force: true })
    const old = new DatabaseSync(w.dbPath)
    old.exec('PRAGMA user_version = 1; CREATE TABLE checks(round TEXT NOT NULL, key TEXT NOT NULL, checked_at INTEGER, members_json TEXT, result_json TEXT, PRIMARY KEY (round, key)); CREATE TABLE meta(round TEXT PRIMARY KEY, recheck_before INTEGER NOT NULL)')
    old.close()
    expect(w.rows(W)).toEqual([])
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
  })

  it.skipIf(!canReplaceOpenDatabase)('留着连接期间库被别处删掉重建、补回了行：之后规则删掉再同步，路径上的库没有这一行，冻结不再标', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    const rows = w.rows(W)
    expect(rows).toHaveLength(1)
    // 别的进程删库重建并补回这一行；这边的连接一直开着
    for (const suffix of ['', '-journal', '-wal', '-shm']) await rm(w.dbPath + suffix, { force: true })
    const other = w.e.openDb()
    expect(other.replaceExceptions(W, rows)).toBe(true)
    other.close()
    expect(w.rows(W)).toEqual(rows)
    w.layers[W] = [w.file(W, '提交前跑测试')]
    for (let round = 0; round < 2; round++) {
      await w.scan(ws(W))
      expect(w.rows(W)).toEqual([])
      expect(w.notes(W, (await prereadSnapshot(w.e.store, W)).records).size).toBe(0)
    }
  })

  it.skipIf(!canReplaceOpenDatabase)('打开连接、做完结构检查之后路径上的库被换成另一份：这一次按库不可用返回，下一次连到换上的那份；之后规则删掉再同步，路径上的库没有这一行', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    expect(w.rows(W)).toHaveLength(1)
    w.e.db.close()
    // 换上的那份：同样的行，再加一个只有它才有的项目
    const MARKER = '/projects/only-in-replacement'
    const replacement = `${w.dbPath}.replacement`
    copyFileSync(w.dbPath, replacement)
    const raw = new DatabaseSync(replacement)
    raw.prepare('INSERT INTO rule_exceptions(workspace, memory_id, counterpart, memory_fp, counterpart_fp) SELECT ?, memory_id, counterpart, memory_fp, counterpart_fp FROM rule_exceptions WHERE workspace = ?').run(MARKER, W)
    raw.close()
    const inodeBefore = statSync(w.dbPath).ino
    // 停点：打开流程里最后一条结构检查执行完，把路径上的库换掉（不同 inode）
    let swap: (() => void) | undefined = () => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(w.dbPath + suffix, { force: true })
      renameSync(replacement, w.dbPath)
    }
    class StopAfterStructureCheck extends DatabaseSync {
      override prepare(sql: string) {
        const statement = super.prepare(sql)
        if (swap === undefined || !sql.includes('FROM rule_exceptions LIMIT 1')) return statement
        const get = statement.get.bind(statement)
        return Object.assign(statement, {
          get: (...args: Parameters<typeof get>) => {
            const row = get(...args)
            swap?.()
            swap = undefined
            return row
          },
        })
      }
    }
    const hooked = new CheckupCache({ path: w.dbPath, log: { info() {}, warn() {}, error() {} }, loadSqlite: () => ({ DatabaseSync: StopAfterStructureCheck }) })
    try {
      expect(hooked.exceptionWorkspaces()).toBeUndefined()
      expect(swap).toBeUndefined()
      expect(statSync(w.dbPath).ino).not.toBe(inodeBefore)
      expect(hooked.exceptionWorkspaces()).toEqual(expect.arrayContaining([W, MARKER]))
      w.e.deps.checkupCache = hooked
      w.layers[W] = [w.file(W, '提交前跑测试')]
      await w.scan(ws(W))
      expect(w.rows(W)).toEqual([])
      expect(w.rows(MARKER)).toHaveLength(1)
      expect(w.notes(W, (await prereadSnapshot(w.e.store, W)).records).size).toBe(0)
    } finally {
      hooked.close()
    }
  })

  it.skipIf(!canReplaceOpenDatabase)('打开的是上一版的库、判出版本不符时路径上已换成一份好库：不删它，这一次按库不可用返回，下一次连到它', async () => {
    const { w, W, g, target } = await setup()
    await w.entry(ruleEntryOf('rule-conflict', g, target, settledAs('exception')))
    await w.scan(ws(W))
    w.e.db.close()
    const good = `${w.dbPath}.good`
    copyFileSync(w.dbPath, good)
    for (const suffix of ['', '-wal', '-shm']) rmSync(w.dbPath + suffix, { force: true })
    const old = new DatabaseSync(w.dbPath)
    old.exec('PRAGMA user_version = 1; CREATE TABLE checks(round TEXT NOT NULL, key TEXT NOT NULL, checked_at INTEGER, members_json TEXT, result_json TEXT, PRIMARY KEY (round, key)); CREATE TABLE meta(round TEXT PRIMARY KEY, recheck_before INTEGER NOT NULL)')
    old.close()
    // 停点：读完版本号（上一版的 1），把路径上的库换成那份好库
    let swap: (() => void) | undefined = () => {
      for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(w.dbPath + suffix, { force: true })
      renameSync(good, w.dbPath)
    }
    class StopAfterVersionRead extends DatabaseSync {
      override prepare(sql: string) {
        const statement = super.prepare(sql)
        if (swap === undefined || sql !== 'PRAGMA user_version') return statement
        const get = statement.get.bind(statement)
        return Object.assign(statement, {
          get: (...args: Parameters<typeof get>) => {
            const row = get(...args)
            swap?.()
            swap = undefined
            return row
          },
        })
      }
    }
    const hooked = new CheckupCache({ path: w.dbPath, log: { info() {}, warn() {}, error() {} }, loadSqlite: () => ({ DatabaseSync: StopAfterVersionRead }) })
    try {
      expect(hooked.exceptionWorkspaces()).toBeUndefined()
      expect(swap).toBeUndefined()
      expect(w.rows(W)).toHaveLength(1)
      expect(hooked.exceptionWorkspaces()).toEqual([W])
    } finally {
      hooked.close()
    }
  })
})
