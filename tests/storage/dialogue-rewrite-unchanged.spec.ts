import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as sqlite from 'node:sqlite'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore, type DialogueVersions } from '../../src/storage/dialogue-records.ts'
import { MESSAGE_INDEX_RULE } from '../../src/search/segments.ts'
import type { SqliteModule } from '../../src/storage/root-lock.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { dialogueTokenizer, type DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { sqliteProbe, type ExecutedStatement } from '../helpers/sqlite-probe.ts'

// 换词典后补算整词列：整词列没变的行不写，补算期间调大连接的页缓存、停下时恢复。
// 存储层用真 node:sqlite、临时目录；「另一个进程」用同一路径上的第二个实例。三列索引词手写，分词器另测。

let dir: string
const opened: DialogueRecordStore[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-rewrite-unchanged-')) })
afterEach(async () => {
  for (const store of opened.splice(0)) store.close()
  await rm(dir, { recursive: true, force: true })
})

const V1: DialogueVersions = { segmentRule: 1, tokenizer: 1, intake: 1 }
const HOME = '/sessions/home'
const silent = { info() {}, warn() {}, error() {} }

function open(path: string, loadSqlite?: () => SqliteModule) {
  const store = new DialogueRecordStore({ path, log: silent, ...loadSqlite !== undefined ? { loadSqlite } : {} })
  opened.push(store)
  return store
}

/** 从一条新连接读写。 */
function onDb<T>(path: string, fn: (db: sqlite.DatabaseSync) => T): T {
  const db = new sqlite.DatabaseSync(path)
  try { return fn(db) } finally { db.close() }
}
/** 全文索引每一行的行号和三列。 */
const ftsRows = (path: string) => onDb(path, db => db.prepare('SELECT rowid, w, b, c FROM messages_fts ORDER BY rowid').all())
/** 全文索引的全部影子表：没写过全文索引时逐字节不变（同值改写也会在这里留下新的段）。 */
const shadow = (path: string) => onDb(path, db => ['data', 'idx', 'content', 'docsize', 'config']
  .map(t => db.prepare(`SELECT * FROM messages_fts_${t} ORDER BY 1, 2`).all()))
/**
 * 一次补算里对全文索引的读和写：reads 是读了整词列的语句合计取回几行（不管逐行读还是一次读一批），
 * writes 是写全文索引的语句执行了几次。读只该取到这一代里还在的行，写只该落在读到、而且变了的行上。
 */
const ftsAccess = (statements: readonly ExecutedStatement[]) => ({
  reads: statements.filter(x => x.reads.has('messages_fts.w')).reduce((n, x) => n + x.rows, 0),
  writes: statements.filter(x => x.sql.startsWith('UPDATE messages_fts')).length,
})
const rewriteAfter = (store: DialogueRecordStore) => { const s = store.state(); return s.status === 'none' ? 'none' : s.write.wRewriteAfter }

interface Message { w: string; b: string; c: string }

/** 建一代（没给 gen 时）、收一个会话：每条消息一段一行，正文是「会话-序号」。返回这一代和各消息的行号（按序号）。 */
function seed(store: DialogueRecordStore, messages: readonly Message[], opts: { sessionId?: string; dictionary?: string; gen?: number } = {}) {
  let gen = opts.gen
  if (gen === undefined) {
    const state = store.prepare(V1, 'dict-1', HOME)
    if (state.status === 'none') throw new Error('准备之后应当有库')
    gen = state.write.gen
  }
  const sessionId = opts.sessionId ?? 's1'
  const started = store.startSession(gen, sessionId, { cwd: '/w/app', isSubagent: false })!
  const ok = store.commitBatch({
    gen, sessionId, revision: started.revision, dictionary: opts.dictionary ?? 'dict-1', fromWatermark: started.watermark, watermark: messages.length, turns: [],
    segments: messages.map((_, i) => ({ turnSeq: 0, seq: i + 1, segment: 0, at: 1000 + i, speaker: 'user', text: `${sessionId}-${i + 1}` })),
    index: messages.map((m, i) => ({ seq: i + 1, ...m })),
  })
  if (!ok) throw new Error('提交失败')
  const byText = new Map(store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, () => true).map(r => [r.text, r.id]))
  return { gen, ids: messages.map((_, i) => byText.get(`${sessionId}-${i + 1}`)!) }
}

describe('整词列没变的行不写', () => {
  it('一批里每一行新旧整词列都相同：全文索引一个字节都没写，进度推进到这一批最后一个行号', () => {
    const path = join(dir, 'a.sqlite')
    const store = open(path)
    const messages = Array.from({ length: 5 }, (_, i) => ({ w: `alpha${i} beta`, b: `bee${i}`, c: '' }))
    const { gen, ids } = seed(store, messages)
    expect(store.beginDictionary(gen, 'dict-2')).toBe(true)
    const before = shadow(path)
    expect(store.rewriteW(gen, 'dict-2', ids.map((id, i) => ({ id, w: messages[i]!.w })), ids.at(-1))).toBe(true)
    expect(shadow(path)).toEqual(before)
    expect(rewriteAfter(store)).toBe(ids.at(-1))
  })

  for (const s of [1, 2, 3, 4, 5, 6, 7, 8]) {
    it(`部分行变了（种子 ${s}，200 行）：只写变了的行；补完后全文索引和每行都写的做法逐字节相同`, () => {
      let state = s
      const random = (max: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return Math.floor(state / 2 ** 32 * max)
      }
      // b、c 两列和整词列故意不同；变了的行有一部分新整词列正好等于这一行的 b 列
      const messages = Array.from({ length: 200 }, (_, i) => ({ w: `w${i} shared`, b: `b${i} shared`, c: random(2) === 0 ? '' : `c${i}` }))
      const changeRate = random(101)
      const fresh = messages.map((m, i) => random(100) < changeRate ? (random(3) === 0 ? m.b : `${m.w} n${i}`) : m.w)
      const changed = fresh.filter((w, i) => w !== messages[i]!.w).length

      const probe = sqliteProbe()
      const path = join(dir, 'skip.sqlite')
      const store = open(path, () => probe.module)
      const { gen, ids } = seed(store, messages)
      store.beginDictionary(gen, 'dict-2')
      const reference = join(dir, 'reference.sqlite')
      const other = open(reference)
      const ref = seed(other, messages)
      other.close()

      // 分成随机大小的几批补算，最后一批空的收尾
      let writes = 0
      let from = 0
      while (from < ids.length) {
        const to = Math.min(ids.length, from + 1 + random(80))
        const batch = ids.slice(from, to).map((id, k) => ({ id, w: fresh[from + k]! }))
        const { result, statements } = probe.record(() => store.rewriteW(gen, 'dict-2', batch, batch.at(-1)!.id))
        expect(result).toBe(true)
        expect(rewriteAfter(store)).toBe(batch.at(-1)!.id)
        writes += statements.filter(x => x.sql.startsWith('UPDATE messages_fts')).length
        from = to
      }
      expect(store.rewriteW(gen, 'dict-2', [])).toBe(true)
      expect(writes).toBe(changed)
      expect(rewriteAfter(store)).toBeUndefined()

      // 参照：每一行都写。放进一个事务：逐行提交每次都要落盘，落盘慢的机器上会超时
      onDb(reference, db => {
        db.exec('BEGIN')
        const update = db.prepare('UPDATE messages_fts SET w = ? WHERE rowid = ?')
        ref.ids.forEach((id, i) => update.run(fresh[i]!, id))
        db.exec('COMMIT')
      })
      expect(ftsRows(path)).toEqual(ftsRows(reference))
      onDb(path, db => db.exec("INSERT INTO messages_fts(messages_fts, rank) VALUES ('integrity-check', 1)"))
    })
  }

  it('库里的整词列是空串（分词器降级时收的）、新算的不是：照写', () => {
    const path = join(dir, 'empty.sqlite')
    const store = open(path)
    const { gen, ids } = seed(store, [{ w: '', b: 'plain one', c: '' }, { w: '', b: 'plain two', c: '' }], { dictionary: '' })
    expect(rewriteAfter(store)).toBe(ids[0]! - 1)
    expect(store.rewriteW(gen, 'dict-1', [{ id: ids[0]!, w: 'plain' }, { id: ids[1]!, w: '' }], ids[1])).toBe(true)
    expect(ftsRows(path)).toEqual([{ rowid: ids[0], w: 'plain', b: 'plain one', c: '' }, { rowid: ids[1], w: '', b: 'plain two', c: '' }])
  })

  it('一批里有的消息期间被另一个连接删了：跳过它们，其余照写，进度照常推进，不抛', () => {
    const path = join(dir, 'removed.sqlite')
    const probe = sqliteProbe()
    const store = open(path, () => probe.module)
    const one = seed(store, [{ w: 'old', b: 'x1', c: '' }, { w: 'old', b: 'x2', c: '' }], { sessionId: 's1' })
    const two = seed(store, [{ w: 'old', b: 'y1', c: '' }, { w: 'old', b: 'y2', c: '' }], { sessionId: 's2', gen: one.gen })
    const ids = [one.ids[0]!, two.ids[0]!, one.ids[1]!, two.ids[1]!].sort((a, b) => a - b)
    open(path).removeSession('s1')
    const { result, statements } = probe.record(() => store.rewriteW(one.gen, 'dict-1', ids.map(id => ({ id, w: 'new' })), ids.at(-1)))
    expect(result).toBe(true)
    // s1 的两行读不到，不写；s2 的两行读到、变了，各写一次
    expect(ftsAccess(statements)).toEqual({ reads: 2, writes: 2 })
    expect(ftsRows(path)).toEqual(two.ids.map((id, i) => ({ rowid: id, w: 'new', b: `y${i + 1}`, c: '' })))
    expect(rewriteAfter(store)).toBe(ids.at(-1))
  })

  it('行号属于别的一代：那一行不动，这一代的照写', () => {
    const path = join(dir, 'other-gen.sqlite')
    const probe = sqliteProbe()
    const store = open(path, () => probe.module)
    const old = seed(store, [{ w: 'old', b: 'x1', c: '' }])
    expect(store.completeBuild(old.gen)).toBe(true)
    const rebuilding = store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
    if (rebuilding.status !== 'rebuilding') throw new Error('应当在重建')
    const fresh = seed(store, [{ w: 'old', b: 'y1', c: '' }], { gen: rebuilding.write.gen })
    const { result, statements } = probe.record(() => store.rewriteW(fresh.gen, 'dict-1', [{ id: old.ids[0]!, w: 'new' }, { id: fresh.ids[0]!, w: 'new' }], fresh.ids[0]))
    expect(result).toBe(true)
    // 旧一代那行按这一代的条件读不到，不写；这一代那行读到、变了，写一次
    expect(ftsAccess(statements)).toEqual({ reads: 1, writes: 1 })
    expect(ftsRows(path)).toEqual([{ rowid: old.ids[0], w: 'old', b: 'x1', c: '' }, { rowid: fresh.ids[0], w: 'new', b: 'y1', c: '' }])
  })

  it('提交时词典又被换了：返回 false，全文索引一个字节都没写，进度不动', () => {
    const path = join(dir, 'redict.sqlite')
    const store = open(path)
    const { gen, ids } = seed(store, [{ w: 'old', b: 'x1', c: '' }, { w: 'old', b: 'x2', c: '' }])
    store.beginDictionary(gen, 'dict-2')
    open(path).beginDictionary(gen, 'dict-3')
    const before = shadow(path)
    expect(store.rewriteW(gen, 'dict-2', ids.map(id => ({ id, w: 'new' })), ids.at(-1))).toBe(false)
    expect(shadow(path)).toEqual(before)
    expect(rewriteAfter(store)).toBe(0)
  })
})

describe('补算期间的页缓存', () => {
  let tokenizer: DialogueTokenizer
  beforeEach(async () => { tokenizer = await dialogueTokenizer({ log: { warn() {} } }) })

  const event = (seq: number, type: string, data: unknown = {}): RawEvent => ({ seq, type, time: 1_000 + seq * 10, data })
  const user = (seq: number, value: string) => event(seq, 'user/message', { id: `u${seq}`, role: 'user', content: [{ type: 'text', text: value }], source: { kind: 'user' } })
  /** 一轮只有一句用户的话。 */
  const asks = (texts: readonly string[]) => texts.flatMap((text, i) => [event(i * 3, 'turn/start'), user(i * 3 + 1, text), event(i * 3 + 2, 'turn/end')])
  const degradedOf = (t: DialogueTokenizer): DialogueTokenizer => ({ ...t, degraded: true, dictionaryVersion: undefined, columns: text => ({ ...t.columns(text), w: '' }) })
  const cacheSize = (db: sqlite.DatabaseSync) => (db.prepare('PRAGMA cache_size').get() as { cache_size: number }).cache_size
  /** cache_size 的取值换成字节：负数是 KiB，正数是页数。 */
  const bytesOf = (db: sqlite.DatabaseSync, size: number) => size < 0 ? -size * 1024 : size * (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size

  type Ctx = { connection: () => sqlite.DatabaseSync; clock: { now: number } }
  interface RigOptions {
    /** 库文件名，同一个用例里搭两套时分开。 */
    name?: string
    /** 补算每算一条时调，第几条从 1 数。 */
    onColumns?: (n: number, ctx: Ctx) => void
    /** 每次让出时调；返回的 Promise 没有兑现前，让出的那一方停着。 */
    onPause?: () => void | Promise<void>
    /** 第 n 次设页缓存的语句（PRAGMA cache_size = …，从 1 数）要不要失败。 */
    failCacheSet?: (n: number) => boolean
  }
  const current = { sessionId: 'cur', workspacePath: '/w/app', isSubagent: false }

  /**
   * 降级时收进 450 条短消息（补算要三批，每批 200 条），之后换成能用的分词器。
   * 记下存储层开的每条连接（在加载 node:sqlite 这道边界上换进去），用来从同一条连接读回页缓存；
   * 记下每次补算写库（rewriteW）带了几行，和收到的警告。
   */
  async function rig(opts: RigOptions = {}) {
    const connections: sqlite.DatabaseSync[] = []
    let cacheSets = 0
    class Captured extends sqlite.DatabaseSync {
      constructor(...args: ConstructorParameters<typeof sqlite.DatabaseSync>) {
        super(...args)
        connections.push(this)
      }

      override exec(sql: string): void {
        if (sql.startsWith('PRAGMA cache_size =') && opts.failCacheSet?.(++cacheSets) === true) throw new Error('设不上页缓存')
        super.exec(sql)
      }
    }
    const rewrites: number[] = []
    class Watched extends DialogueRecordStore {
      override rewriteW(...args: Parameters<DialogueRecordStore['rewriteW']>): boolean {
        rewrites.push(args[2].length)
        return super.rewriteW(...args)
      }
    }
    const warnings: string[] = []
    const log = { ...silent, warn: (m: string) => { warnings.push(m) } }
    const store = new Watched({ path: join(dir, opts.name ?? 'catchup.sqlite'), log, loadSqlite: () => ({ DatabaseSync: Captured }) as unknown as SqliteModule })
    opened.push(store)
    const clock = { now: 0 }
    const ctx: Ctx = { connection: () => connections.at(-1)!, clock }
    let calls = 0
    const use = { tokenizer: degradedOf(tokenizer) }
    const logs = new Map([['cur', asks(Array.from({ length: 450 }, (_, i) => `短消息${i}`))]])
    const catchup = new DialogueCatchup({
      store, log,
      host: {
        listSessions: async () => [...logs.keys()].map(id => ({ id, cwd: '/w/app', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: true })),
        readSessionLog: async id => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: [...logs.get(id) ?? []] }),
      },
      noReview: { isMarkedNoReview: async () => false, sessionIds: async () => new Set() },
      tokenizer: async () => use.tokenizer, workspacesOf: ownDirectory, knownWorkspaces: async () => ['/w/app'],
      isEnabled: () => true, sessionStore: HOME, pause: async () => { await opts.onPause?.() }, now: () => clock.now,
    })
    const first = await catchup.beforeSearch(current, 60_000, 60_000)
    if (first.kind !== 'ready') throw new Error('unreachable')
    // 补算按行号走：第一批算到第 200 条消息
    const ids = store.messagesAfter(first.gen, 0, MESSAGE_INDEX_RULE, () => true).map(r => r.id)
    use.tokenizer = { ...tokenizer, columns: text => { opts.onColumns?.(++calls, ctx); return tokenizer.columns(text) } }
    rewrites.length = 0
    return { store, catchup, ctx, use, rewrites, warnings, firstBatchEnd: ids[199]! }
  }

  /** 让出事件循环直到 cond 成立，最多 1000 轮。 */
  async function until(cond: () => boolean) {
    for (let i = 0; i < 1000 && !cond(); i++) await new Promise(resolve => setImmediate(resolve))
    expect(cond()).toBe(true)
  }

  /** 进入补算前把连接的页缓存设成一个非默认值，补算中途和停下后各读一次。 */
  async function rewriteFromPresetCache(onColumns: (n: number, ctx: Ctx) => void) {
    const during: number[] = []
    const { store, catchup, ctx, firstBatchEnd } = await rig({
      onColumns: (n, c) => {
        if (n === 1) during.push(cacheSize(c.connection()))
        onColumns(n, c)
      },
    })
    const db = ctx.connection()
    db.exec('PRAGMA cache_size = -3000')
    const readiness = await catchup.advance(1_000)
    expect(ctx.connection()).toBe(db)
    expect(bytesOf(db, during[0]!)).toBeGreaterThan(bytesOf(db, -3000))
    return { store, readiness, after: cacheSize(db), firstBatchEnd }
  }

  it('补算到底：中途页缓存比进入前大，算完读回等于进入前的值', async () => {
    const { store, readiness, after } = await rewriteFromPresetCache(() => {})
    expect(readiness.kind).toBe('ready')
    expect(rewriteAfter(store)).toBeUndefined()
    expect(after).toBe(-3000)
  })

  it('第一批算完就到点：停下后读回等于进入前的值，进度停在第一批末尾', async () => {
    const { store, readiness, after, firstBatchEnd } = await rewriteFromPresetCache((n, c) => { if (n === 200) c.clock.now += 10_000 })
    expect(readiness.kind).toBe('ready')
    expect(rewriteAfter(store)).toBe(firstBatchEnd)
    expect(after).toBe(-3000)
  })

  it('第二批分词时抛错：停下后读回等于进入前的值，进度停在第一批末尾', async () => {
    const { store, readiness, after, firstBatchEnd } = await rewriteFromPresetCache(n => { if (n === 201) throw new Error('分词出错') })
    expect(readiness).toEqual({ kind: 'unavailable', isBusy: false })
    expect(rewriteAfter(store)).toBe(firstBatchEnd)
    expect(after).toBe(-3000)
  })

  it('补算中途库被删了：停下后不为恢复页缓存把库建回来', async () => {
    const path = join(dir, 'catchup.sqlite')
    // 补算第一批之后让出时删库（收录阶段的让出不算）
    let catchup: DialogueCatchup | undefined
    const rigged = await rig({ onPause: () => { if (catchup !== undefined) catchup.destroy() } })
    catchup = rigged.catchup
    expect(await catchup.advance(1_000)).toEqual({ kind: 'off' })
    expect(existsSync(path)).toBe(false)
  })

  it('页缓存设不上：照默认缓存补算到底，不中断', async () => {
    const { store, catchup, ctx } = await rig({ failCacheSet: () => true })
    const readiness = await catchup.advance(1_000)
    expect(readiness.kind).toBe('ready')
    expect(rewriteAfter(store)).toBeUndefined()
    expect(cacheSize(ctx.connection())).toBe(-2000)
  })

  it('同一个实例上两次检索前追赶在补算批间交错：后进的不补算、不碰页缓存；两次都结束后读回等于进入前的值，进度推进到底', async () => {
    const held: Array<() => void> = []
    let isHolding = false
    const { store, catchup, ctx, rewrites } = await rig({ onPause: () => isHolding ? new Promise<void>(resolve => { held.push(resolve) }) : undefined })
    const db = ctx.connection()
    db.exec('PRAGMA cache_size = -3000')
    isHolding = true
    const first = catchup.beforeSearch(current, 60_000, 60_000)
    await until(() => held.length === 1)
    // 先进的那次停在补算第一批之后
    expect(rewrites).toEqual([200])
    let second: Awaited<ReturnType<DialogueCatchup['beforeSearch']>> | undefined
    const secondDone = catchup.beforeSearch(current, 60_000, 60_000).then(r => { second = r })
    await until(() => second !== undefined || held.length === 2)
    // 后进的那次一行都没补算
    expect(rewrites).toEqual([200])
    isHolding = false
    for (const release of held.splice(0)) release()
    expect((await first).kind).toBe('ready')
    await secondDone
    expect(second?.kind).toBe('ready')
    expect(rewrites.filter(n => n > 0)).toEqual([200, 200, 50])
    expect(rewriteAfter(store)).toBeUndefined()
    expect(ctx.connection()).toBe(db)
    expect(cacheSize(db)).toBe(-3000)
  })

  it('补算到底之后又换了词典：下一次补算照常进入，算到底', async () => {
    const { store, catchup, use, rewrites } = await rig()
    expect((await catchup.advance(1_000)).kind).toBe('ready')
    expect(rewriteAfter(store)).toBeUndefined()
    rewrites.length = 0
    use.tokenizer = { ...use.tokenizer, dictionaryVersion: 'another-dictionary' }
    expect((await catchup.advance(1_000)).kind).toBe('ready')
    expect(rewrites.filter(n => n > 0)).toEqual([200, 200, 50])
    expect(rewriteAfter(store)).toBeUndefined()
  })

  for (const [exit, onColumns] of [
    ['到点', (n: number, c: Ctx) => { if (n === 200) c.clock.now += 10_000 }],
    ['抛错', (n: number) => { if (n === 201) throw new Error('分词出错') }],
  ] as const) {
    it(`先进的那次在第一批之后${exit}退出：下一次补算照常进入，算到底`, async () => {
      const { store, catchup, firstBatchEnd } = await rig({ onColumns })
      await catchup.advance(1_000)
      expect(rewriteAfter(store)).toBe(firstBatchEnd)
      expect((await catchup.advance(1_000)).kind).toBe('ready')
      expect(rewriteAfter(store)).toBeUndefined()
    })
  }

  it('恢复页缓存的语句失败、补算正常算完：这次推进的结果和恢复成功时相同', async () => {
    const fine = await rig({ name: 'fine.sqlite' })
    // 设页缓存的第 1 次是调大，第 2 次是恢复
    const failing = await rig({ name: 'failing.sqlite', failCacheSet: n => n === 2 })
    const expected = await fine.catchup.advance(1_000)
    expect(expected.kind).toBe('ready')
    expect(await failing.catchup.advance(1_000)).toEqual(expected)
    expect(rewriteAfter(failing.store)).toBeUndefined()
  })

  it('恢复页缓存的语句失败、第二批分词抛错：传出去的是分词的错，进度停在第一批末尾', async () => {
    const { store, catchup, warnings, firstBatchEnd } = await rig({
      failCacheSet: n => n === 2,
      onColumns: n => { if (n === 201) throw new Error('分词出错') },
    })
    expect(await catchup.advance(1_000)).toEqual({ kind: 'unavailable', isBusy: false })
    expect(warnings.some(w => w.includes('分词出错'))).toBe(true)
    expect(rewriteAfter(store)).toBe(firstBatchEnd)
  })
})
