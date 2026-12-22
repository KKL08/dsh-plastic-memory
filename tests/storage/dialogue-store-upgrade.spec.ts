import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { DialogueRecordStore, DialogueStoreUnavailable, type DialogueRecordStoreOptions, type DialogueVersions } from '../../src/storage/dialogue-records.ts'
import { sqliteProbe } from '../helpers/sqlite-probe.ts'
import { signal, waitForSignal } from '../helpers/signal-files.ts'

// 结构版本不同的旧库：在原文件里用一个事务清空重建，事务里再核对一遍。真 node:sqlite、临时目录；几个进程同时开库用真实子进程。

let dir: string
const opened: DialogueRecordStore[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-store-upgrade-')) })
afterEach(async () => {
  for (const store of opened.splice(0)) store.close()
  await rm(dir, { recursive: true, force: true })
})

const storePath = () => join(dir, 'dialogue-records.sqlite')
const V1: DialogueVersions = { segmentRule: 1, tokenizer: 1, intake: 1 }
const HOME = '/sessions/home'
const WEIGHTS = [4, 2, 1] as const

function open(extra: Partial<DialogueRecordStoreOptions> = {}) {
  const store = new DialogueRecordStore({ path: storePath(), log: { info() {}, warn() {}, error() {} }, ...extra })
  opened.push(store)
  return store
}

describe('旧库在原文件里重建', () => {
  /** 上一个结构版本建的库：全文索引表叫 segments_fts、一段一行，结构版本 1；里面收着一段正文。 */
  function v1Library(path = storePath()) {
    const db = new DatabaseSync(path)
    db.exec('PRAGMA journal_mode = TRUNCATE')
    db.exec(`
      CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE generations(gen INTEGER PRIMARY KEY, segment_rule INTEGER NOT NULL, tokenizer INTEGER NOT NULL, intake INTEGER NOT NULL, dictionary TEXT NOT NULL, is_read INTEGER NOT NULL, is_complete INTEGER NOT NULL, w_rewrite_after INTEGER);
      CREATE TABLE sessions(gen INTEGER NOT NULL, session_id TEXT NOT NULL, watermark INTEGER NOT NULL, revision INTEGER NOT NULL, cwd TEXT, is_subagent INTEGER NOT NULL, log_size INTEGER, is_removed INTEGER NOT NULL, PRIMARY KEY(gen, session_id));
      CREATE TABLE segments(id INTEGER PRIMARY KEY AUTOINCREMENT, gen INTEGER NOT NULL, session_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, seq INTEGER NOT NULL, segment INTEGER NOT NULL, at REAL, speaker TEXT NOT NULL, text TEXT NOT NULL, UNIQUE(gen, session_id, seq, segment));
      CREATE VIRTUAL TABLE segments_fts USING fts5(w, b, c, tokenize = 'unicode61');
      CREATE TABLE turns(gen INTEGER NOT NULL, session_id TEXT NOT NULL, turn_seq INTEGER NOT NULL, at REAL, PRIMARY KEY(gen, session_id, turn_seq));
      CREATE TABLE queue(position INTEGER PRIMARY KEY, gen INTEGER NOT NULL, session_id TEXT NOT NULL, UNIQUE(gen, session_id));
      CREATE INDEX segments_gen_at ON segments(gen, at);
      INSERT INTO generations VALUES (1, 1, 1, 1, 'dict-1', 1, 1, NULL);
      INSERT INTO sessions VALUES (1, 'old', 1, 7, '/w/app', 0, NULL, 0);
      INSERT INTO segments VALUES (1, 1, 'old', 0, 1, 0, 1000, 'user', 'qzoldsecret 旧库里的正文');
      INSERT INTO segments_fts(rowid, w, b, c) VALUES (1, 'qzoldsecret', 'qzoldsecret 旧库里的正文', '');
      PRAGMA user_version = 1;
    `)
    db.close()
  }
  /** 库文件的结构：版本号，和全部表名。 */
  function schemaOf(path = storePath()) {
    const db = new DatabaseSync(path)
    try {
      return {
        version: (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
        tables: (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map(r => r.name),
      }
    } finally { db.close() }
  }
  /** 当前结构的空库长什么样：另建一个。 */
  function currentSchema() {
    const path = join(dir, 'current.sqlite')
    open({ path }).prepare(V1, 'dict-1', HOME)
    return schemaOf(path)
  }
  /** 用一个新连接写一条只有一段的消息。 */
  function writeOne(store: DialogueRecordStore, sessionId: string, text: string) {
    const state = store.prepare(V1, 'dict-1', HOME)
    if (state.status === 'none') throw new Error('准备之后应当有库')
    const started = store.startSession(state.write.gen, sessionId, { cwd: '/w/app', isSubagent: false })!
    const seq = started.watermark + 1
    expect(store.commitBatch({ gen: state.write.gen, sessionId, revision: started.revision, dictionary: 'dict-1', fromWatermark: started.watermark, watermark: seq, turns: [], segments: [{ turnSeq: 0, seq, segment: 0, at: 1000, speaker: 'user', text }], index: [{ seq, w: text, b: text, c: '' }] })).toBe(true)
  }
  const found = (store: DialogueRecordStore, word: string) => {
    const state = store.state()
    return state.status === 'none' ? [] : store.search(state.read.gen, `"${word}"`, { limit: 10, weights: WEIGHTS }).map(h => h.sessionId)
  }

  it('上一版建的库（旧的全文索引表）：打开后是当前结构，这次清掉的表里的正文不留在文件里', async () => {
    v1Library()
    const expected = currentSchema()
    const store = open()
    expect(store.state()).toEqual({ status: 'none' })
    store.close()
    expect(schemaOf()).toEqual(expected)
    // 安全删除在清表前就开着，这次删掉的表的内容不留在文件里。旧库更早在没开安全删除时删过的内容会留在空闲页里，这次重建不追溯
    expect((await readFile(storePath())).includes(Buffer.from('qzoldsecret'))).toBe(false)
  })

  it('别的连接已把同一个文件建成当前结构并写了记录，这边按「看到的是旧版本」走重建：记录还在，不重建', () => {
    v1Library()
    const probe = sqliteProbe()
    probe.beforeExec = sql => {
      if (!sql.startsWith('BEGIN IMMEDIATE')) return
      probe.beforeExec = undefined
      const other = open()
      writeOne(other, 'fresh', 'qzfresh')
      other.close()
    }
    const store = open({ loadSqlite: () => probe.module })
    expect(found(store, 'qzfresh')).toEqual(['fresh'])
    expect(schemaOf()).toEqual(currentSchema())
  })

  it('重建中途建表失败：整个回滚，旧表、旧版本号、旧正文都在；下次打开能建成', () => {
    v1Library()
    const before = schemaOf()
    const probe = sqliteProbe()
    probe.beforeExec = sql => { if (sql.includes('CREATE TABLE') && sql.includes('segments(')) throw new Error('建表失败') }
    expect(() => open({ loadSqlite: () => probe.module }).state()).toThrow(DialogueStoreUnavailable)
    expect(schemaOf()).toEqual(before)
    const raw = new DatabaseSync(storePath())
    expect((raw.prepare("SELECT COUNT(*) AS n FROM segments_fts WHERE segments_fts MATCH 'qzoldsecret'").get() as { n: number }).n).toBe(1)
    raw.close()
    const store = open()
    writeOne(store, 'after', 'qzafter')
    expect(found(store, 'qzafter')).toEqual(['after'])
    expect(schemaOf()).toEqual(currentSchema())
  })

  describe('旧库里有视图', () => {
    /** 库里某类对象的名字。 */
    function namesOf(type: 'view' | 'trigger', path = storePath()) {
      const db = new DatabaseSync(path)
      try {
        return (db.prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name').all(type) as Array<{ name: string }>).map(r => r.name)
      } finally { db.close() }
    }
    /** 结构版本 1、有一张别的表，和一个与当前结构里的表同名的视图。 */
    function viewNamedMeta() {
      const db = new DatabaseSync(storePath())
      db.exec(`
        CREATE TABLE legacy(text TEXT);
        INSERT INTO legacy VALUES ('qzlegacy');
        CREATE VIEW meta AS SELECT text AS key, text AS value FROM legacy;
        PRAGMA user_version = 1;
      `)
      db.close()
    }

    it('视图和当前结构里的表同名：打开后是当前结构，视图不在了，能收能搜', () => {
      viewNamedMeta()
      const store = open()
      writeOne(store, 'after', 'qzafter')
      expect(found(store, 'qzafter')).toEqual(['after'])
      expect(schemaOf()).toEqual(currentSchema())
      expect(namesOf('view')).toEqual([])
    })

    it('不和任何表同名的视图：重建后也不留在库里', () => {
      v1Library()
      const db = new DatabaseSync(storePath())
      db.exec('CREATE VIEW recent AS SELECT * FROM segments WHERE at > 0')
      db.close()
      open().state()
      expect(schemaOf()).toEqual(currentSchema())
      expect(namesOf('view')).toEqual([])
    })

    it('视图上带 INSTEAD OF 触发器：视图和触发器都清掉，打开后能收能搜', () => {
      viewNamedMeta()
      const db = new DatabaseSync(storePath())
      db.exec('CREATE TRIGGER meta_insert INSTEAD OF INSERT ON meta BEGIN INSERT INTO legacy VALUES (NEW.value); END')
      db.close()
      const store = open()
      writeOne(store, 'after', 'qzafter')
      expect(found(store, 'qzafter')).toEqual(['after'])
      expect(schemaOf()).toEqual(currentSchema())
      expect(namesOf('view')).toEqual([])
      expect(namesOf('trigger')).toEqual([])
    })

    it('删了视图、删表时失败：整个回滚，视图、旧表、版本号、数据都在', () => {
      viewNamedMeta()
      const before = { schema: schemaOf(), views: namesOf('view') }
      const probe = sqliteProbe()
      const dropped: string[] = []
      probe.beforeExec = sql => {
        if (sql.startsWith('DROP TABLE')) throw new Error('删表失败')
        if (sql.startsWith('DROP VIEW')) dropped.push(sql)
      }
      expect(() => open({ loadSqlite: () => probe.module }).state()).toThrow(DialogueStoreUnavailable)
      expect(dropped).toEqual(['DROP VIEW "meta"'])
      expect({ schema: schemaOf(), views: namesOf('view') }).toEqual(before)
      const raw = new DatabaseSync(storePath())
      expect(raw.prepare('SELECT key FROM meta').all()).toEqual([{ key: 'qzlegacy' }])
      raw.close()
    })
  })

  describe('几个进程同时打开同一个旧库', () => {
    const WORKER = fileURLToPath(new URL('../helpers/dialogue-store-worker.ts', import.meta.url))
    /** 起一个子进程，开着一条库连接；send 发一条命令、等它回一行。 */
    function worker(tag: string, mode: 'pause' | 'nopause' = 'nopause') {
      const child = spawn(process.execPath, [WORKER, storePath(), dir, tag, mode], { stdio: ['pipe', 'pipe', 'inherit'] })
      const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]()
      const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>
      const next = async () => {
        const { value, done } = await lines.next()
        if (done) throw new Error(`子进程 ${tag} 提前关了输出（退出码 ${(await exited)[0]}）`)
        return value as string
      }
      const send = async (cmd: object) => { child.stdin!.write(JSON.stringify(cmd) + '\n'); return JSON.parse(await next()) as { ok?: boolean; hits?: string[]; unavailable?: boolean; error?: string } }
      return { ready: next, send, end: async () => { child.stdin!.end(); return (await exited)[0] } }
    }
    const WORKERS = 4
    const ROUNDS = 5

    it(`${WORKERS} 个进程同时打开、各写一条（${ROUNDS} 轮）：最后是当前结构，打开成功的进程写的记录都在`, async () => {
      const expected = currentSchema()
      for (let round = 0; round < ROUNDS; round++) {
        await rm(storePath(), { force: true })
        await rm(storePath() + '-journal', { force: true })
        v1Library()
        const workers = Array.from({ length: WORKERS }, (_, i) => worker(`w${round}-${i}`))
        expect(await Promise.all(workers.map(w => w.ready()))).toEqual(Array(WORKERS).fill('ready'))
        const replies = await Promise.all(workers.map((w, i) => w.send({ op: 'write', sessionId: `p${i}`, text: `qzwriter${i}` })))
        expect(replies.filter(r => r.error !== undefined)).toEqual([])
        const written = replies.flatMap((r, i) => r.ok === true ? [i] : [])
        expect(written.length).toBeGreaterThan(0)
        expect(await Promise.all(workers.map(w => w.end()))).toEqual(Array(WORKERS).fill(0))
        const check = open()
        for (const i of written) expect(found(check, `qzwriter${i}`)).toEqual([`p${i}`])
        check.close()
        expect(schemaOf()).toEqual(expected)
      }
    }, 60_000)

    it('B 升级完一直开着，A 在升级前就看到了旧版本：之后 A 收录又移出一个会话，A、B、新连接三边看到的是同一个库', async () => {
      v1Library()
      const a = worker('a', 'pause')
      const b = worker('b')
      expect([await a.ready(), await b.ready()]).toEqual(['ready', 'ready'])
      // A 看到旧版本、停在开事务之前；B 在这时升级、收录
      const aWrite = a.send({ op: 'write', sessionId: 'shared', text: 'qzfreshcommit' })
      await waitForSignal(dir, 'a.begin')
      expect(await b.send({ op: 'write', sessionId: 'shared', text: 'qzfreshcommit' })).toEqual({ ok: true })
      expect(await b.send({ op: 'write', sessionId: 'keeper', text: 'qzkeeper' })).toEqual({ ok: true })
      await signal(dir, 'a.go')
      expect(await aWrite).toEqual({ ok: true })
      expect(await a.send({ op: 'remove', sessionId: 'shared' })).toEqual({ ok: true })
      const c = open()
      expect(await a.send({ op: 'search', query: 'qzfreshcommit' })).toEqual({ hits: [] })
      expect(await b.send({ op: 'search', query: 'qzfreshcommit' })).toEqual({ hits: [] })
      expect(found(c, 'qzfreshcommit')).toEqual([])
      expect(await a.send({ op: 'search', query: 'qzkeeper' })).toEqual({ hits: ['keeper'] })
      expect(await b.send({ op: 'search', query: 'qzkeeper' })).toEqual({ hits: ['keeper'] })
      expect(found(c, 'qzkeeper')).toEqual(['keeper'])
      expect([await a.end(), await b.end()]).toEqual([0, 0])
    }, 30_000)
  })

})
