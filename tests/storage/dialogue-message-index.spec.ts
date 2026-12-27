import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DialogueRecordStore, DialogueStoreUnavailable,
  type DialogueBatch, type DialogueRecordStoreOptions, type DialogueSegmentInput, type DialogueVersions,
} from '../../src/storage/dialogue-records.ts'
import { MESSAGE_INDEX_MAX_TOKENS, MESSAGE_INDEX_RULE, indexedSegmentCount, splitIntoSegments } from '../../src/search/segments.ts'
import { tokenTenths } from '../../src/snapshot.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { readsSegmentText, sqliteProbe } from '../helpers/sqlite-probe.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { dialogueTokenizer, type DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import {
  createContextFilter, finishDialogue, renderDialogueSearch, messageReader, queryAndRank, DIALOGUE_EVIDENCE_MAX_TOKENS,
  type DialogueFusionInput, type DialogueRetrieval, type DialogueSearchDeps,
  DIALOGUE_CANDIDATE_LIMIT,
} from '../../src/tools/dialogue-search.ts'
import { fuseMessages, termMatchesOf, type DialogueMessageCandidate } from '../../src/search/dialogue-rank.ts'
import { DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_NO_HIT, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_REREAD_EMPTY_NOTE, omittedNote } from '../../src/search/dialogue-format.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { queryTermsOf } from '../../src/search/dialogue-candidates.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { evidenceReadOf } from '../helpers/dialogue-evidence.ts'

// 全文索引一条消息一行：存储层用真 node:sqlite、临时目录，三列索引词手写（空格分开的词），分词器另测。

let dir: string
const opened: DialogueRecordStore[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-message-index-')) })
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

const seg = (seq: number, text: string, extra: Partial<DialogueSegmentInput> = {}): DialogueSegmentInput =>
  ({ turnSeq: 0, seq, segment: 0, at: 1000 + seq, speaker: 'user', text, ...extra })

/** 段和每条消息一行的索引列：w、b 都是这条消息各段正文用空格连起来的词，c 留空。 */
function rowsOf(segments: readonly DialogueSegmentInput[], opts: { withoutW?: boolean } = {}): Pick<DialogueBatch, 'segments' | 'index'> {
  const bySeq = new Map<number, string[]>()
  for (const s of segments) bySeq.set(s.seq, [...bySeq.get(s.seq) ?? [], s.text])
  return { segments, index: [...bySeq].map(([seq, texts]) => ({ seq, w: opts.withoutW ? '' : texts.join(' '), b: texts.join(' '), c: '' })) }
}

function begin(store: DialogueRecordStore, sessionId = 's1', cwd = '/w/app', isSubagent = false) {
  const state = store.prepare(V1, 'dict-1', HOME)
  if (state.status === 'none') throw new Error('准备之后应当有库')
  const gen = state.write.gen
  const started = store.startSession(gen, sessionId, { cwd, isSubagent })!
  let watermark = started.watermark
  const commit = (segments: DialogueSegmentInput[], to: number, extra: Partial<DialogueBatch> = {}) => {
    const ok = store.commitBatch({ gen, sessionId, revision: started.revision, dictionary: 'dict-1', fromWatermark: watermark, watermark: to, ...rowsOf(segments), turns: [], ...extra })
    if (ok) watermark = to
    return ok
  }
  return { gen, commit }
}

/** 直接读库文件：全文索引的行号，和各段的行号。 */
function raw() {
  const db = new DatabaseSync(storePath())
  try {
    return {
      fts: (db.prepare('SELECT rowid AS id FROM messages_fts ORDER BY rowid').all() as Array<{ id: number }>).map(r => r.id),
      segments: db.prepare('SELECT id, session_id AS sessionId, seq, segment FROM segments ORDER BY id').all() as Array<{ id: number; sessionId: string; seq: number; segment: number }>,
    }
  } finally { db.close() }
}

const ids = (hits: ReadonlyArray<{ sessionId: string; seq: number }>) => hits.map(h => `${h.sessionId}#${h.seq}`)

describe('写入', () => {
  it('收一条三段的消息：全文索引恰好一行，行号是第 0 段的行号；同批三条各一行；空批只推水位', () => {
    const store = open()
    const { gen, commit } = begin(store)
    expect(commit([seg(1, 'alpha'), seg(1, 'beta', { segment: 1 }), seg(1, 'gamma', { segment: 2 })], 1)).toBe(true)
    let db = raw()
    expect(db.segments).toHaveLength(3)
    expect(db.fts).toEqual([db.segments.find(s => s.seq === 1 && s.segment === 0)!.id])
    expect(commit([seg(2, 'one'), seg(3, 'two'), seg(3, 'two more', { segment: 1 }), seg(4, 'three')], 4)).toBe(true)
    db = raw()
    expect(db.fts).toEqual(db.segments.filter(s => s.segment === 0).map(s => s.id))
    expect(db.fts).toHaveLength(4)
    // 每条消息的索引内容在它自己的行上
    for (const [word, seq] of [['one', 2], ['more', 3], ['three', 4], ['gamma', 1]] as const) {
      expect(store.search(gen, `w : "${word}"`, { limit: 10, weights: WEIGHTS }).map(h => [h.seq, h.rowId])).toEqual([[seq, db.segments.find(s => s.seq === seq && s.segment === 0)!.id]])
    }
    expect(commit([], 9, { turns: [{ turnSeq: 8 }] })).toBe(true)
    expect(store.session(gen, 's1')!.watermark).toBe(9)
    expect(raw().fts).toHaveLength(4)
  })
})

describe('计数', () => {
  function seeded() {
    const store = open()
    const one = begin(store, 's1')
    one.commit([seg(1, 'alpha'), seg(1, 'beta', { segment: 1 }), seg(1, 'alpha', { segment: 2 }), seg(2, 'alpha', { speaker: 'assistant' }), seg(3, 'beta', { speaker: 'tool' })], 3)
    begin(store, 's2').commit([seg(1, 'alpha')], 1)
    return { store, gen: one.gen }
  }

  it('多段消息每项只数一次，总数是范围内的消息数，放行会话和说话人生效', () => {
    const { store, gen } = seeded()
    const both = { sessionIds: ['s1', 's2'], speakers: ['user', 'assistant'] }
    expect(store.countMessages(gen, ['alpha', 'beta', 'absent'], both)).toEqual({ total: 3, terms: [3, 1, 0] })
    expect(store.countMessages(gen, ['alpha', 'beta'], { ...both, sessionIds: ['s1'] })).toEqual({ total: 2, terms: [2, 1] })
    expect(store.countMessages(gen, ['alpha', 'beta'], { ...both, speakers: ['user'] })).toEqual({ total: 2, terms: [2, 1] })
    expect(store.countMessages(gen, ['beta'], { ...both, speakers: ['user', 'assistant', 'tool'] })).toEqual({ total: 4, terms: [2] })
  })

  it('排除计数直接数被上下文排除的消息，多段消息只算一条', () => {
    const { store, gen } = seeded()
    const scope = { speakers: ['user', 'assistant'], excludeMessages: { sessionId: 's1', seqs: [1, 2, 3] } }
    expect(store.countExcluded(gen, 'alpha', scope)).toBe(2)
    expect(store.countExcluded(gen, 'beta', scope)).toBe(1)
    expect(store.countExcluded(gen, 'beta', { ...scope, speakers: ['user', 'assistant', 'tool'] })).toBe(2)
  })
})

describe('检索的过滤项', () => {
  function seeded() {
    const store = open()
    const a = begin(store, 'a', '/w/app')
    a.commit([seg(1, 'needle'), seg(1, 'thread', { segment: 1 }), seg(2, 'needle', { speaker: 'assistant' }), seg(3, 'needle', { speaker: 'tool' }), seg(4, 'needle thread')], 4)
    begin(store, 'b', '/w/other').commit([seg(1, 'needle'), seg(2, 'needle thread', { speaker: 'assistant' })], 2)
    begin(store, 'c', '/w/app', true).commit([seg(1, 'needle thread')], 1)
    return { store, gen: a.gen }
  }
  const variants = [
    { name: '不带整词、命中项数', extra: {} },
    { name: '带整词', extra: { whole: 'w : "needle"' } },
    { name: '带命中项数', extra: { coverage: ['needle', 'thread'] } },
  ]
  for (const { name, extra } of variants) {
    it(`五项过滤各自生效，也能同时开（${name}）`, () => {
      const { store, gen } = seeded()
      const search = (opts: object) => ids(store.search(gen, 'needle', { limit: 20, weights: WEIGHTS, ...extra, ...opts })).sort()
      expect(search({})).toEqual(['a#1', 'a#2', 'a#3', 'a#4', 'b#1', 'b#2', 'c#1'])
      expect(search({ sessionIds: ['a', 'c'] })).toEqual(['a#1', 'a#2', 'a#3', 'a#4', 'c#1'])
      expect(search({ speakers: ['user', 'assistant'] })).toEqual(['a#1', 'a#2', 'a#4', 'b#1', 'b#2', 'c#1'])
      expect(search({ cwds: ['/w/other'] })).toEqual(['b#1', 'b#2'])
      expect(search({ excludeSessionIds: ['a'] })).toEqual(['b#1', 'b#2', 'c#1'])
      expect(search({ excludeMessages: { sessionId: 'a', seqs: [1, 3] } })).toEqual(['a#2', 'a#4', 'b#1', 'b#2', 'c#1'])
      expect(search({ sessionIds: ['a', 'b', 'c'], speakers: ['user', 'assistant'], cwds: ['/w/app'], excludeSessionIds: ['c'], excludeMessages: { sessionId: 'a', seqs: [2] } }))
        .toEqual(['a#1', 'a#4'])
      const hit = store.search(gen, 'needle', { limit: 20, weights: WEIGHTS, ...extra, sessionIds: ['c'] })[0]!
      expect(hit).toMatchObject({ sessionId: 'c', seq: 1, turnSeq: 0, at: 1001, speaker: 'user', cwd: '/w/app', isSubagent: true })
      expect(Object.hasOwn(hit, 'text')).toBe(false)
      expect(Object.hasOwn(hit, 'segment')).toBe(false)
    })
  }

  it('带整词时整词命中的排在前面，交回每行是否整词；带命中项数时交回各项是否命中，命中多的在前', () => {
    const { store, gen } = seeded()
    const whole = store.search(gen, 'needle', { limit: 20, weights: WEIGHTS, whole: 'w : "thread"' })
    expect(ids(whole.filter(h => h.isWhole))).toEqual(ids(whole.slice(0, 4)))
    expect(ids(whole.slice(0, 4)).sort()).toEqual(['a#1', 'a#4', 'b#2', 'c#1'])
    expect(whole.slice(4).every(h => h.isWhole === false)).toBe(true)
    const covered = store.search(gen, 'needle OR thread', { limit: 20, weights: WEIGHTS, coverage: ['needle', 'thread'] })
    expect(covered.slice(0, 4).every(h => h.coverage!.every(Boolean))).toBe(true)
    expect(covered.slice(4).map(h => h.coverage)).toEqual([[true, false], [true, false], [true, false]])
  })
})

describe('逐项补命中', () => {
  it('给定候选行号和检索项，交回每个行号命中了哪几项；只看给定的行号', () => {
    const store = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha'), seg(1, 'beta', { segment: 1 }), seg(2, 'beta'), seg(3, 'alpha beta')], 3)
    const rows = store.search(gen, 'alpha OR beta', { limit: 10, weights: WEIGHTS })
    const rowOf = (seq: number) => rows.find(r => r.seq === seq)!.rowId
    const hits = store.termHits(gen, ['alpha', 'beta', 'gamma'], [rowOf(1), rowOf(2)])
    expect(hits).toEqual(new Map([[rowOf(1), [true, true, false]], [rowOf(2), [false, true, false]]]))
  })
})

describe('删除', () => {
  it('移出会话、丢弃一代之后，全文索引的行号集合等于第 0 段的行号集合', () => {
    const store = open()
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha'), seg(1, 'beta', { segment: 1 }), seg(2, 'gamma')], 2)
    begin(store, 's2').commit([seg(1, 'delta'), seg(1, 'eps', { segment: 1 })], 1)
    store.removeSession('s1')
    let db = raw()
    expect(db.fts).toEqual(db.segments.filter(s => s.segment === 0).map(s => s.id))
    expect(db.fts).toHaveLength(1)
    store.completeBuild(gen)
    store.prepare({ ...V1, intake: 2 }, 'dict-1', HOME)
    store.completeBuild(gen + 1)
    db = raw()
    expect(db.fts).toEqual([])
    expect(db.segments).toEqual([])
  })

  for (const seed of [1, 2, 3, 4, 5]) {
    it(`随机收、移出、重收、换代、降级后补算（种子 ${seed}，200 组）：每一步之后索引行与第 0 段一一对应，独有词搜回的正是那条消息`, () => {
      let state = seed
      const random = (max: number) => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return Math.floor(state / 2 ** 32 * max)
      }
      const store = open()
      let versions = V1
      let gen = 0
      let word = 0
      // 模型：这一代里每个会话的修订号、水位和在库消息的独有词
      let sessions = new Map<string, { revision: number; watermark: number; messages: Map<number, string> }>()
      const prepare = () => {
        const prepared = store.prepare(versions, 'dict-1', HOME)
        if (prepared.status === 'none') throw new Error('unreachable')
        if (prepared.write.gen !== gen) store.completeBuild(prepared.write.gen)
        gen = prepared.write.gen
      }
      prepare()
      const startSession = (id: string) => {
        const started = store.startSession(gen, id, { cwd: '/w/app', isSubagent: false })!
        const entry = { revision: started.revision, watermark: started.watermark, messages: new Map<number, string>() }
        sessions.set(id, entry)
        return entry
      }
      for (let step = 0; step < 200; step++) {
        const op = random(10)
        const id = `s${random(4)}`
        if (op < 5 || op === 9) {
          const session = sessions.get(id) ?? startSession(id)
          const isWithoutWords = op === 9
          const segments: DialogueSegmentInput[] = []
          const count = 1 + random(3)
          for (let i = 0; i < count; i++) {
            const seq = session.watermark + 1 + i
            const unique = `u${word++}x`
            session.messages.set(seq, unique)
            const parts = 1 + random(3)
            for (let segment = 0; segment < parts; segment++) segments.push(seg(seq, segment === parts - 1 ? unique : `filler${random(5)}`, { segment }))
          }
          const to = session.watermark + count
          expect(store.commitBatch({ gen, sessionId: id, revision: session.revision, dictionary: isWithoutWords ? '' : 'dict-1', fromWatermark: session.watermark, watermark: to, ...rowsOf(segments, { withoutW: isWithoutWords }), turns: [] })).toBe(true)
          session.watermark = to
        } else if (op < 7) {
          store.removeSession(id)
          sessions.delete(id)
        } else if (op === 7) {
          versions = { ...versions, intake: versions.intake + 1 }
          prepare()
          sessions = new Map()
        } else {
          const after = (() => { const s = store.state(); return s.status === 'none' ? undefined : s.write.wRewriteAfter })()
          if (after !== undefined) {
            const rows = store.messagesAfter(gen, after, MESSAGE_INDEX_RULE, () => true)
            store.rewriteW(gen, 'dict-1', rows.map(r => ({ id: r.id, w: r.text })), rows.at(-1)?.id)
          }
        }
        const db = raw()
        expect(db.fts).toEqual(db.segments.filter(s => s.segment === 0).map(s => s.id))
        const present = [...sessions].flatMap(([sessionId, s]) => [...s.messages].map(([seq, unique]) => ({ sessionId, seq, unique })))
        if (present.length > 0) {
          const pick = present[random(present.length)]!
          expect(ids(store.search(gen, `"${pick.unique}"`, { limit: 10, weights: WEIGHTS }))).toEqual([`${pick.sessionId}#${pick.seq}`])
        }
      }
    })
  }
})

describe('中途失败', () => {
  /** 从一条新连接读：段、全文索引、各代的补算游标、会话标记。 */
  function snapshot() {
    const db = new DatabaseSync(storePath())
    try {
      return {
        segments: db.prepare('SELECT id, session_id, seq, segment, text FROM segments ORDER BY id').all(),
        fts: db.prepare('SELECT rowid, w, b, c FROM messages_fts ORDER BY rowid').all(),
        generations: db.prepare('SELECT gen, dictionary, w_rewrite_after FROM generations ORDER BY gen').all(),
        sessions: db.prepare('SELECT gen, session_id, watermark, revision, is_removed FROM sessions ORDER BY gen, session_id').all(),
      }
    } finally { db.close() }
  }
  /** 第 n 次执行以 prefix 开头的语句时抛错，只抛这一次。 */
  function failOn(probe: ReturnType<typeof sqliteProbe>, prefix: string, n = 1) {
    let seen = 0
    probe.beforeExecute = ({ sql }) => {
      if (!sql.startsWith(prefix) || ++seen < n) return
      probe.beforeExecute = undefined
      throw new Error('写到一半失败')
    }
  }

  it('移出会话在删完全文索引、删段之前失败：段、索引、游标、会话标记都和之前一样；再移出一次能成', () => {
    const probe = sqliteProbe()
    const store = open({ loadSqlite: () => probe.module })
    const { gen, commit } = begin(store)
    commit([seg(1, 'alpha one'), seg(1, 'alpha two', { segment: 1 }), seg(2, 'beta')], 2)
    const before = snapshot()
    failOn(probe, 'DELETE FROM segments WHERE session_id')
    expect(() => store.removeSession('s1')).toThrow(DialogueStoreUnavailable)
    expect(snapshot()).toEqual(before)
    store.removeSession('s1')
    const after = snapshot()
    expect([after.segments, after.fts]).toEqual([[], []])
    expect(after.sessions).toMatchObject([{ gen, session_id: 's1', watermark: -1, is_removed: 1 }])
  })

  it('整词列补算在第二行失败：第一行也没改，游标不动；重做一次补算到底', () => {
    const probe = sqliteProbe()
    const store = open({ loadSqlite: () => probe.module })
    const { gen, commit } = begin(store)
    const segments = [seg(1, 'alpha'), seg(2, 'beta'), seg(3, 'gamma')]
    commit(segments, 3, { dictionary: '', ...rowsOf(segments, { withoutW: true }) })
    const before = snapshot()
    expect(before.generations).toMatchObject([{ w_rewrite_after: (before.segments[0] as { id: number }).id - 1 }])
    const rows = (before.segments as Array<{ id: number; text: string }>).map(r => ({ id: r.id, w: r.text }))
    const upTo = rows.at(-1)!.id
    failOn(probe, 'UPDATE messages_fts SET w', 2)
    expect(() => store.rewriteW(gen, 'dict-1', rows, upTo)).toThrow(DialogueStoreUnavailable)
    expect(snapshot()).toEqual(before)
    expect(store.rewriteW(gen, 'dict-1', rows, upTo)).toBe(true)
    const after = snapshot()
    expect(after.fts.map(r => (r as { w: string }).w)).toEqual(['alpha', 'beta', 'gamma'])
    expect(after.generations).toMatchObject([{ w_rewrite_after: upTo }])
    expect(store.rewriteW(gen, 'dict-1', [])).toBe(true)
    expect(snapshot().generations).toMatchObject([{ w_rewrite_after: null }])
  })

  it('提交一批在写全文索引时失败：段、索引、水位都和之前一样；重交这一批能成', () => {
    const probe = sqliteProbe()
    const store = open({ loadSqlite: () => probe.module })
    const { commit } = begin(store)
    expect(commit([seg(1, 'alpha')], 1)).toBe(true)
    const before = snapshot()
    failOn(probe, 'INSERT INTO messages_fts', 2)
    const batch = [seg(2, 'beta one'), seg(2, 'beta two', { segment: 1 }), seg(3, 'gamma')]
    expect(() => commit(batch, 3)).toThrow(DialogueStoreUnavailable)
    expect(snapshot()).toEqual(before)
    expect(commit(batch, 3)).toBe(true)
    const after = snapshot()
    expect(after.fts).toHaveLength(3)
    expect(after.sessions).toMatchObject([{ session_id: 's1', watermark: 3 }])
  })
})

describe('旧库', () => {
  function oldStore() {
    const first = open()
    begin(first).commit([seg(1, 'alpha')], 1)
    first.close()
    const db = new DatabaseSync(storePath())
    db.exec('PRAGMA user_version = 1')
    db.close()
  }

  it('结构版本 1 的库打开后在原文件里重建', () => {
    oldStore()
    const store = open()
    expect(store.state()).toEqual({ status: 'none' })
    expect(store.prepare(V1, 'dict-1', HOME)).toMatchObject({ status: 'building' })
  })

  it('另一个连接持有写事务时不删，这一次用不了', () => {
    oldStore()
    const other = new DatabaseSync(storePath())
    other.exec('BEGIN IMMEDIATE')
    try {
      expect(() => open().state()).toThrow(DialogueStoreUnavailable)
    } finally { other.exec('ROLLBACK') }
    expect((other.prepare('SELECT COUNT(*) AS n FROM segments').get() as { n: number }).n).toBe(1)
    other.close()
  })
})

describe('进索引的段', () => {
  /** 正好 n 个 token 的汉字段（一个汉字 0.6 token）。 */
  const han = (tokens: number) => '汉'.repeat(tokens * 10 / 6)

  it('累计正好到上限的那一段进，再下一段不进；第 0 段一定进', () => {
    expect(tokenTenths(han(300))).toBe(3000)
    const full = Array.from({ length: 21 }, () => han(300))
    expect(MESSAGE_INDEX_MAX_TOKENS).toBe(6000)
    expect(indexedSegmentCount(full.slice(0, 20))).toBe(20)
    expect(indexedSegmentCount(full)).toBe(20)
    expect(indexedSegmentCount([han(300).repeat(30), 'x'])).toBe(1)
    expect(indexedSegmentCount([])).toBe(0)
    // 按 token 累计，不按段数：短段可以超过 20 段
    expect(indexedSegmentCount(Array.from({ length: 30 }, () => han(150)))).toBe(30)
  })

  it('补读只读开头有界的几段：5000 段的消息取回的正文行不超过 40，总段数是 5000；补算读它同样有界', () => {
    const probe = sqliteProbe()
    const store = open({ loadSqlite: () => probe.module })
    const { gen, commit } = begin(store)
    commit(Array.from({ length: 5000 }, (_, segment) => seg(1, `w${segment}`, { segment })), 1)
    const { result, statements } = probe.record(() => store.indexedSegmentsOf(gen, 's1', 1, MESSAGE_INDEX_RULE))
    expect(result.segmentCount).toBe(5000)
    expect(result.segments.map(s => s.segment)).toEqual(Array.from({ length: indexedSegmentCount(result.segments.map(s => s.text)) }, (_, i) => i))
    const textRows = statements.filter(readsSegmentText).reduce((n, s) => n + s.rows, 0)
    expect(textRows).toBeGreaterThan(0)
    expect(textRows).toBeLessThanOrEqual(40)
    store.beginDictionary(gen, 'dict-2')
    const rewrite = probe.record(() => store.messagesAfter(gen, 0, MESSAGE_INDEX_RULE, () => true))
    expect(rewrite.result).toHaveLength(1)
    expect(rewrite.statements.filter(readsSegmentText).reduce((n, s) => n + s.rows, 0)).toBeLessThanOrEqual(40)
  })

  it('补读一条长短段混合的消息：交回的段数和判定函数一致，读不到的消息交回空', () => {
    const store = open()
    const { gen, commit } = begin(store)
    const texts = [han(300), han(20), han(290), ...Array.from({ length: 30 }, (_, i) => han(i % 2 ? 290 : 30))]
    commit(texts.map((text, segment) => seg(1, text, { segment })), 1)
    const read = store.indexedSegmentsOf(gen, 's1', 1, MESSAGE_INDEX_RULE)
    expect(read.segments).toHaveLength(indexedSegmentCount(texts))
    expect(read.segments.map(s => s.text)).toEqual(texts.slice(0, indexedSegmentCount(texts)))
    expect(read.segmentCount).toBe(texts.length)
    expect(store.indexedSegmentsOf(gen, 's1', 2, MESSAGE_INDEX_RULE)).toEqual({ segments: [], segmentCount: 0 })
  })
})

// 走真实收录：会话日志 → 切段 → 算索引列 → 提交
const event = (seq: number, type: string, data: unknown = {}): RawEvent => ({ seq, type, time: 1_000 + seq * 10, data })
const user = (seq: number, value: string) => event(seq, 'user/message', { id: `u${seq}`, role: 'user', content: [{ type: 'text', text: value }], source: { kind: 'user' } })
/** 一轮只有一句用户的话，占三个序号。 */
const asks = (texts: readonly string[], from = 0) => texts.flatMap((text, i) => [event(from + i * 3, 'turn/start'), user(from + i * 3 + 1, text), event(from + i * 3 + 2, 'turn/end')])
const degradedOf = (t: DialogueTokenizer): DialogueTokenizer => ({ ...t, degraded: true, dictionaryVersion: undefined, columns: text => ({ ...t.columns(text), w: '' }) })

function rig(path: string, logs: Map<string, RawEvent[]>, use: { tokenizer: DialogueTokenizer }, hooks: { rewriteW?: (rows: number) => void } = {}) {
  class Watched extends DialogueRecordStore {
    override rewriteW(...args: Parameters<DialogueRecordStore['rewriteW']>): boolean {
      hooks.rewriteW?.(args[2].length)
      return super.rewriteW(...args)
    }
  }
  const store = new Watched({ path, log: { info() {}, warn() {}, error() {} } })
  opened.push(store)
  const catchup = new DialogueCatchup({
    store, log: { info() {}, warn() {}, error() {} },
    host: {
      listSessions: async () => [...logs.keys()].map(id => ({ id, cwd: '/w/app', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: true })),
      readSessionLog: async id => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: [...logs.get(id) ?? []] }),
    },
    noReview: { isMarkedNoReview: async () => false, sessionIds: async () => new Set() },
    tokenizer: async () => use.tokenizer, workspacesOf: ownDirectory, knownWorkspaces: async () => ['/w/app'],
    isEnabled: () => true, sessionStore: HOME, pause: async () => {},
  })
  return { store, catchup }
}
const current = { sessionId: 'cur', workspacePath: '/w/app', isSubagent: false }
/** 每条消息的行号和整词列。 */
const wColumns = (path: string) => {
  const db = new DatabaseSync(path)
  try {
    return (db.prepare('SELECT s.seq, f.w FROM messages_fts f JOIN segments s ON s.id = f.rowid ORDER BY s.session_id, s.seq').all() as Array<{ seq: number; w: string }>)
      .map(r => `${r.seq}:${r.w}`)
  } finally { db.close() }
}
const pending = (store: DialogueRecordStore) => { const s = store.state(); return s.status === 'none' ? 'none' : s.write.wRewriteAfter }

/** 没有当前会话参与的一次查询：查库、定档、挑段；默认不补位，fill 为 true 时按首轮原查询补位。 */
function rank(store: DialogueRecordStore, gen: number, t: DialogueTokenizer, sessionIds: string[], query: string, opts: { includeTools?: boolean; fill?: boolean } = {}) {
  const includeTools = opts.includeTools ?? false
  const filter = createContextFilter(ELSEWHERE)
  return queryAndRank(query, t, store, gen, sessionIds, includeTools, filter.excludeMessages, messageReader(evidenceReadOf(store, gen), includeTools, filter.isInContext), opts.fill ?? false)
}
const ELSEWHERE = { workspacePath: '/w/app', session: { id: 'elsewhere', lastSeq: 0, ...readsOf({ surface: { nodes: [] } }) } }

describe('整词列补算', () => {
  let tokenizer: DialogueTokenizer
  beforeEach(async () => { tokenizer = await dialogueTokenizer({ log: { warn() {} } }) })

  // 1300 个汉字没有标点，按 500 字切成三段；「数据库」正好跨在第一个切口上
  const acrossCut = '甲'.repeat(498) + '数据库' + '乙'.repeat(799)

  it('降级时收的三条消息（最后一条两段以上），词典可用后补算到底：整词列等于直接用词典收的结果，跨切口的词搜得到', async () => {
    const logs = new Map([['cur', asks(['部署脚本放在哪里', '端口定的是多少', acrossCut])]])
    const use = { tokenizer: degradedOf(tokenizer) }
    const { store, catchup } = rig(storePath(), logs, use)
    const first = await catchup.beforeSearch(current, 10_000, 10_000)
    if (first.kind !== 'ready') throw new Error('unreachable')
    expect(store.segmentsOf(first.gen, 'cur', 0, 99).filter(s => s.seq === 7).map(s => s.text.length)).toEqual([500, 500, 300])
    expect(wColumns(storePath()).every(row => row.endsWith(':'))).toBe(true)
    expect(store.search(first.gen, 'w : "数据库"', { limit: 10, weights: WEIGHTS })).toEqual([])
    // 查询用的是已恢复的分词器、整词列还没补算：这三条最多是仅子串
    const tiers = () => ['部署脚本', '端口', '数据库'].map(query => rank(store, first.gen, tokenizer, ['cur'], query).messages.map(m => `${m.seq}:${m.tier}`))
    expect(tiers()).toEqual([['1:substring'], ['4:substring'], ['7:substring']])
    use.tokenizer = tokenizer
    await catchup.advance(10_000)
    expect(pending(store)).toBeUndefined()
    expect(tiers()).toEqual([['1:all'], ['4:all'], ['7:all']])
    const direct = rig(join(dir, 'direct.sqlite'), logs, { tokenizer })
    await direct.catchup.beforeSearch(current, 10_000, 10_000)
    expect(wColumns(storePath())).toEqual(wColumns(join(dir, 'direct.sqlite')))
    expect(ids(store.search(first.gen, 'w : "数据库"', { limit: 10, weights: WEIGHTS }))).toEqual(['cur#7'])
  })

  it('补算进行中又降级收进一条、空批收尾前又收进一条：都不漏算', async () => {
    const logs = new Map([['cur', asks(['第一句话', '第二句话'])]])
    const use = { tokenizer: degradedOf(tokenizer) }
    const hooks: { rewriteW?: (rows: number) => void } = {}
    const { store, catchup } = rig(storePath(), logs, use, hooks)
    const first = await catchup.beforeSearch(current, 10_000, 10_000)
    if (first.kind !== 'ready') throw new Error('unreachable')
    // 另一个进程：分词器降级，直接收一条别的会话的消息（同步插在补算的两步之间）
    const other = open()
    const degraded = degradedOf(tokenizer)
    const injected: string[] = []
    const inject = (sessionId: string, text: string) => {
      injected.push(sessionId)
      const started = other.startSession(first.gen, sessionId, { cwd: '/w/app', isSubagent: false })!
      other.commitBatch({ gen: first.gen, sessionId, revision: started.revision, dictionary: '', fromWatermark: -1, watermark: 1, turns: [],
        segments: [seg(1, text)], index: [{ seq: 1, ...degraded.columns(text) }] })
    }
    hooks.rewriteW = rows => {
      if (rows > 0 && injected.length === 0) inject('late', '插进来的一句')
      else if (rows === 0 && injected.length === 1) inject('later', '收尾前的一句')
    }
    use.tokenizer = tokenizer
    await catchup.advance(10_000)
    expect(injected).toEqual(['late', 'later'])
    hooks.rewriteW = undefined
    await catchup.advance(10_000)
    expect(pending(store)).toBeUndefined()
    const rows = wColumns(storePath())
    expect(rows).toHaveLength(4)
    expect(rows.every(row => !row.endsWith(':'))).toBe(true)
  })

  it('超长消息从日志收录：上限前的词搜得到、上限后的词搜不到；降级收、补算后的整词列和直接收的一样；存下的段是全文', async () => {
    const long = `qzbefore ${'汉'.repeat(11_000)} qzafter`
    const logs = new Map([['cur', asks([long, '短的一句'])]])
    const use = { tokenizer: degradedOf(tokenizer) }
    const { store, catchup } = rig(storePath(), logs, use)
    const first = await catchup.beforeSearch(current, 10_000, 10_000)
    if (first.kind !== 'ready') throw new Error('unreachable')
    const texts = store.segmentsOf(first.gen, 'cur', 1, 1).map(s => s.text)
    expect(texts.join('')).toBe(long)
    expect(indexedSegmentCount(texts)).toBeLessThan(texts.length)
    expect(texts.slice(indexedSegmentCount(texts)).join('')).toContain('qzafter')
    use.tokenizer = tokenizer
    await catchup.advance(10_000)
    expect(pending(store)).toBeUndefined()
    expect(ids(rank(store, first.gen, tokenizer, ['cur'], 'qzbefore').messages)).toEqual(['cur#1'])
    expect(rank(store, first.gen, tokenizer, ['cur'], 'qzafter').messages).toEqual([])
    for (const column of ['w', 'b']) expect(store.search(first.gen, `${column} : "qzafter"`, { limit: 10, weights: WEIGHTS })).toEqual([])
    const direct = rig(join(dir, 'direct.sqlite'), logs, { tokenizer })
    await direct.catchup.beforeSearch(current, 10_000, 10_000)
    expect(wColumns(storePath())).toEqual(wColumns(join(dir, 'direct.sqlite')))
  })

  it('积压 1000 条短消息：分成不少于 5 批算完', async () => {
    const logs = new Map([['cur', asks(Array.from({ length: 1000 }, (_, i) => `短消息${i}`))]])
    const use = { tokenizer: degradedOf(tokenizer) }
    const batches: number[] = []
    const { store, catchup } = rig(storePath(), logs, use, { rewriteW: rows => { if (rows > 0) batches.push(rows) } })
    await catchup.beforeSearch(current, 60_000, 60_000)
    use.tokenizer = tokenizer
    await catchup.advance(60_000)
    expect(pending(store)).toBeUndefined()
    expect(batches.length).toBeGreaterThanOrEqual(5)
    expect(batches.reduce((a, b) => a + b, 0)).toBe(1000)
  })
})

describe('检索', () => {
  let tokenizer: DialogueTokenizer
  beforeEach(async () => { tokenizer = await dialogueTokenizer({ log: { warn() {} } }) })
  afterEach(() => resetJieba())

  type Message = string[] | { speaker: string; segments: string[] }
  /** 建一代库，按收录的做法写消息：每条消息的进索引的段原样相接后算一行索引列。 */
  function library(t = tokenizer) {
    const store = open()
    const dictionary = t.degraded ? '' : t.dictionaryVersion ?? ''
    const state = store.prepare(V1, dictionary, HOME)
    if (state.status === 'none') throw new Error('准备之后应当有库')
    const gen = state.write.gen
    const sessions: string[] = []
    const put = (sessionId: string, messages: readonly Message[]) => {
      sessions.push(sessionId)
      const started = store.startSession(gen, sessionId, { cwd: '/w/app', isSubagent: false })!
      const rows = messages.map((message, i) => ({ seq: i + 1, ...Array.isArray(message) ? { speaker: 'user', segments: message } : message }))
      const ok = store.commitBatch({
        gen, sessionId, revision: started.revision, dictionary, fromWatermark: started.watermark, watermark: rows.length, turns: rows.map(row => ({ turnSeq: row.seq })),
        segments: rows.flatMap(row => row.segments.map((text, segment) => seg(row.seq, text, { segment, turnSeq: row.seq, speaker: row.speaker }))),
        index: rows.map(row => ({ seq: row.seq, ...t.columns(row.segments.slice(0, indexedSegmentCount(row.segments)).join('')) })),
      })
      if (!ok) throw new Error('提交失败')
    }
    const run = (query: string, opts: { includeTools?: boolean; fill?: boolean } = {}) => rank(store, gen, t, sessions, query, opts)
    return { store, gen, sessions, put, run, finish: (ranked: ReturnType<typeof run>, input?: DialogueFusionInput) => finish(store, gen, t, sessions, ranked, input) }
  }
  const fillers = (n: number, text = '闲聊几句') => Array.from({ length: n }, (_, i) => [`${text} ${i}`])
  const keyOf = (m: { sessionId: string; seq: number }) => `${m.sessionId}#${m.seq}`

  it('两个检索项分在同一条消息的不同段：全中查询找到它、档位是全中、不放宽；另一条单段全中的消息也在', () => {
    const { store, put, run } = library()
    put('filler', fillers(5))
    put('split', [['alpha 在前一段。', 'beta 在后一段。']])
    put('single', [['alpha beta 在同一段。']])
    const search = vi.spyOn(store, 'search')
    const result = run('alpha beta')
    expect(search).toHaveBeenCalledTimes(1)
    expect(result.relaxation.isRelaxed).toBe(false)
    expect(result.messages.map(m => [keyOf(m), m.tier, m.matched]).sort()).toEqual([['single#1', 'all', ['alpha', 'beta']], ['split#1', 'all', ['alpha', 'beta']]])
  })

  it('每项都是整词的消息全中、有一项只是词的一部分的仅子串，全中排前；超过候选上限的仅子串消息分数更好也压不掉它', () => {
    // 用分词器实际分出的结果造：「加上写锁」里「写锁」成词，「抄写锁定」里只是跨词边界的子串
    expect(tokenizer.columns('加上写锁').w.split(' ')).toContain('写锁')
    expect(tokenizer.columns('抄写锁定').w.split(' ')).not.toContain('写锁')
    const { put, run } = library()
    put('filler', fillers(1000))
    put('whole', [[`加上写锁 timeout ${'padding '.repeat(1000)}`]])
    put('part', Array.from({ length: 320 }, () => ['抄写锁定 timeout']))
    const result = run('写锁 timeout')
    expect(result.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
    expect(result.messages[0]).toMatchObject({ sessionId: 'whole', tier: 'all' })
    expect(result.messages.slice(1).every(m => m.sessionId === 'part' && m.tier === 'substring')).toBe(true)
    expect(result.messages[0]!.score).toBeGreaterThan(result.messages[1]!.score)
  })

  it.each([
    { where: '展示段', segments: ['alpha beta 候选以外的长消息'], line: 'alpha beta 候选以外的长消息 命中：alpha、beta〔引用 v#1〕' },
    { where: '未展示段', segments: ['alpha beta 在前一段。', '只展示后一段'], line: '只展示后一段〔引用 v#1〕' },
  ])('全中取满一百条后，向量找回的消息在$where含全部查询词，说明按整条消息写，只列展示段命中的词', async ({ segments, line }) => {
    const { store, gen, put, run, finish } = library()
    put('full', Array.from({ length: 100 }, () => ['alpha beta']))
    put('v', [segments])
    const result = run('alpha alpha beta', { fill: true })
    expect(result.messages).toHaveLength(100)
    expect(result.messages.every(m => m.sessionId === 'full' && m.tier === 'all')).toBe(true)
    const hits = [{ sessionId: 'v', revision: store.session(gen, 'v')!.revision, seq: 1, segment: segments.length - 1 }]
    const finished = await finish(result, { semantic: { deadline: Infinity, hits } })
    expect(finished.windows.flatMap(w => w.messages).find(m => m.sessionId === 'v'))
      .toMatchObject({ tier: 'partial', rank: 1, via: ['semantic'], originalMatched: [] })
    const text = renderDialogueSearch(finished)
    expect(text).toContain('这几条按意思相近（向量近似）找到，按查询词没有排进候选（v#1）。')
    expect(text).not.toContain('没有命中查询词')
    expect(text).toContain(line)
    expect(text).not.toContain('在前一段。')
  })

  it('五十条向量消息各有四段，整批只多做一次查询分词', async () => {
    let calls = 0
    const { store, gen, put, run, finish } = library({ ...tokenizer, match(query) { calls++; return tokenizer.match(query) } })
    put('v', Array.from({ length: 50 }, () => ['第一段。', '第二段。', '第三段。', '第四段。']))
    const result = run('alpha beta')
    const revision = store.session(gen, 'v')!.revision
    const hits = Array.from({ length: 50 }, (_, i) => ({ sessionId: 'v', revision, seq: i + 1, segment: 0 }))
    calls = 0
    await finish(result)
    const baseline = calls
    calls = 0
    const finished = await finish(result, { semantic: { deadline: Infinity, hits } })
    expect(calls - baseline).toBe(1)
    expect(finished.windows.flatMap(w => w.messages).filter(m => m.isHit)).toHaveLength(5)
  })

  it('分词器降级时全中查询交回的都算全中', async () => {
    resetJieba({ importJieba: async () => { throw new Error('分词组件不可用') }, readMainDictionary: () => new Uint8Array() })
    const degraded = await dialogueTokenizer({ log: { warn() {} } })
    expect(degraded.degraded).toBe(true)
    const { put, run } = library(degraded)
    put('s', [['加上写锁'], ['抄写锁定']])
    expect(run('写锁').messages.map(m => [keyOf(m), m.tier]).sort()).toEqual([['s#1', 'all'], ['s#2', 'all']])
  })

  it('一条长消息 50 段都整词命中、另有 400 条只是子串命中：候选是上限条数的不同消息，长消息只占一条', () => {
    const { put, run } = library()
    put('long', [Array.from({ length: 50 }, (_, i) => `加上写锁 第${i}段。`)])
    put('part', Array.from({ length: 400 }, () => ['抄写锁定']))
    const result = run('写锁')
    expect(result.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
    expect(new Set(result.messages.map(keyOf)).size).toBe(DIALOGUE_CANDIDATE_LIMIT)
    expect(result.messages.filter(m => m.sessionId === 'long')).toHaveLength(1)
    expect(result.messages[0]).toMatchObject({ sessionId: 'long', tier: 'all', segmentCount: 50 })
  })

  describe('放宽', () => {
    it('四项里第四项全库没有，保留三项：三项分在三段的排第一，一段两项的第二，一项但分数最好的第三', () => {
      const { put, run } = library()
      put('filler', fillers(10))
      put('jia', [['alpha 一。', 'beta 二。', `gamma 三。${'padding '.repeat(400)}`]])
      put('yi', [[`alpha beta ${'padding '.repeat(200)}`]])
      put('bing', [['gamma gamma gamma']])
      const result = run('alpha beta gamma absentword')
      expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['alpha', 'beta', 'gamma'] })
      expect(result.messages.map(m => [m.sessionId, m.matched, m.matchedTermCount])).toEqual([
        ['jia', ['alpha', 'beta', 'gamma'], 3], ['yi', ['alpha', 'beta'], 2], ['bing', ['gamma'], 1],
      ])
      expect(result.messages[2]!.score).toBeLessThan(result.messages[0]!.score)
    })

    it('保留 9 项时先按分数取回、再按命中项数排，顺序规则相同', () => {
      const { store, put, run } = library()
      const extra = ['qzone', 'qztwo', 'qzthree', 'qzfour', 'qzfive', 'qzsix']
      put('filler', [...fillers(20), ...extra.map(word => [`${word} 单独一条`])])
      put('jia', [['alpha 一。', 'beta 二。', `gamma 三。${'padding '.repeat(40)}`]])
      put('yi', [[`alpha beta ${'padding '.repeat(20)}`]])
      put('bing', [['gamma']])
      const termHits = vi.spyOn(store, 'termHits')
      const result = run(['alpha', 'beta', 'gamma', 'absentword', ...extra].join(' '))
      expect(result.relaxation.terms).toHaveLength(9)
      expect(termHits).toHaveBeenCalledTimes(1)
      expect(result.messages.slice(0, 2).map(m => [m.sessionId, m.matched, m.matchedTermCount])).toEqual([['jia', ['alpha', 'beta', 'gamma'], 3], ['yi', ['alpha', 'beta'], 2]])
      expect(result.messages.find(m => m.sessionId === 'bing')).toMatchObject({ matched: ['gamma'], matchedTermCount: 1 })
    })

    it('保留 9 项、命中超过候选上限：只在取回的候选里按命中项数排（池外命中更多的不保证进来）', () => {
      const { put, run } = library()
      const terms = Array.from({ length: 9 }, (_, i) => `qzterm${String.fromCharCode(97 + i)}`)
      put('filler', fillers(400))
      put('many', Array.from({ length: 320 }, (_, i) => [`${terms[i % 9]} ${i % 3 === 0 ? terms[(i + 1) % 9] : ''}`]))
      const result = run(terms.join(' '))
      expect(result.relaxation).toMatchObject({ isRelaxed: true, isLimited: true })
      expect(result.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
      const counts = result.messages.map(m => m.matchedTermCount)
      expect(counts).toEqual(counts.toSorted((a, b) => b - a))
      expect(counts[0]).toBe(2)
    })

    describe.each([['带命中项数', 0], ['走逐项补命中', 8]] as const)('被剔的常见词仍算命中（%s）', (_, extraTerms) => {
      it('目标消息缺词档、命中项含被剔的常见词、命中项数只数保留项；给出的段两项都标，首轮归属两项都在', async () => {
        const { store, put, run, finish } = library()
        const extra = Array.from({ length: extraTerms }, (_, i) => `qzextra${String.fromCharCode(97 + i)}`)
        put('s', [['alpha beta'], ...Array.from({ length: 5 }, () => ['alpha 闲话']), ...fillers(4), ...extra.map(word => [word])])
        const termHits = vi.spyOn(store, 'termHits')
        const result = run(['alpha', 'beta', 'absent', ...extra].join(' '))
        expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['beta', ...extra], commonTerms: ['alpha'] })
        expect(result.relaxation.counts!.terms.slice(0, 3)).toEqual([6, 1, 0])
        // 带命中项数时只给被剔的常见词补命中，走逐项补命中时保留项一起补
        expect(termHits.mock.calls[0]![1]).toEqual(extraTerms === 0 ? [tokenizer.match('alpha')!.all] : [tokenizer.match('alpha')!.all, tokenizer.match('beta')!.all, ...extra.map(word => tokenizer.match(word)!.all)])
        const target = result.messages.find(m => m.seq === 1)!
        expect(target).toMatchObject({ tier: 'partial', matched: ['alpha', 'beta'], matchedTermCount: 1 })
        expect(target.segments.map(s => s.matched)).toEqual([['alpha', 'beta']])
        const fused = fuseMessages({ original: result.messages, promotedFillKeys: new Set() })
        expect(fused.find(m => m.seq === 1)!.originalMatched).toEqual(['alpha', 'beta'])
        if (extraTerms === 0) {
          const finished = await finish(result)
          expect(finished.windows[0]!.messages.find(m => m.isHit)).toMatchObject({ seq: 1, matched: ['alpha', 'beta'] })
          expect(finished.notes).toContain(DIALOGUE_OR_FALLBACK_NOTE)
          expect(finished.notes).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
        }
      })
    })

    it('保留 10 项、走逐项补命中：第一名命中全部保留项，最终说明是按含词多少排，不判弱', async () => {
      const { store, put, run, finish } = library()
      const terms = Array.from({ length: 10 }, (_, i) => `qzcover${String.fromCharCode(97 + i)}`)
      put('filler', fillers(40))
      put('top', [[terms.join(' ')]])
      put('single', terms.map(term => [term]))
      const termHits = vi.spyOn(store, 'termHits')
      const result = run([...terms, 'qzabsent'].join(' '))
      expect(result.relaxation).toMatchObject({ isRelaxed: true, terms })
      expect(termHits).toHaveBeenCalledTimes(1)
      expect(result.messages[0]).toMatchObject({ sessionId: 'top', matched: terms, matchedTermCount: 10 })
      const finished = await finish(result)
      expect(finished.windows[0]!.messages.find(m => m.isHit)).toMatchObject({ sessionId: 'top', matched: terms })
      expect(finished.notes).toContain(DIALOGUE_OR_FALLBACK_NOTE)
      expect(finished.notes).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
    })

    it('所有检索项都数出 0：不执行空的查询，库不被关掉，下一次查询照常', () => {
      const { store, put, run } = library()
      put('s', [['alpha 在这里']])
      const search = vi.spyOn(store, 'search')
      expect(run('qzabsentone qzabsenttwo').messages).toEqual([])
      expect(search).toHaveBeenCalledTimes(1)
      expect(run('alpha').messages.map(keyOf)).toEqual(['s#1'])
    })

    it('单个检索项没命中：也有逐项计数，不放宽', () => {
      const { put, run } = library()
      put('s', [['alpha 在这里']])
      expect(run('qzabsentone').relaxation).toMatchObject({ isRelaxed: false, counts: { total: 1, terms: [0] } })
    })

    it('查询含重复项和几个不同的标识符：计数、命中项数、逐项补命中的项都是去重后该项第一次出现的表达式', () => {
      const idents = ['getUserName', 'user_id', 'fooBar', 'bazQux', 'quux_corge', 'graultGarply', 'waldo_fred', 'plughXyzzy', 'thud_ident']
      const query = [...idents.slice(0, 5), idents[0], idents[1], ...idents.slice(5)].join(' ')
      const expected = idents.map(word => tokenizer.match(word)!.all)
      for (const n of [3, 9]) {
        const { store, put, run } = library()
        put(`s${n}`, [...idents.slice(0, n).map(word => [`${word} 单独一条`]), ...fillers(30)])
        const counts = vi.spyOn(store, 'countMessages')
        const search = vi.spyOn(store, 'search')
        const termHits = vi.spyOn(store, 'termHits')
        run(n === 3 ? [...idents.slice(0, 2), idents[0], idents[2]].join(' ') : query)
        expect(counts.mock.calls[0]![1]).toEqual(expected.slice(0, n))
        if (n === 3) expect(search.mock.calls[1]![2].coverage).toEqual(expected.slice(0, 3))
        else expect(termHits.mock.calls[0]![1]).toEqual(expected)
      }
    })
  })

  it.each([['全中查询', 'needle'], ['放宽查询', 'needle qzabsent']])('默认不含工具结果，打开后才有（%s）', (_, query) => {
    const { put, run } = library()
    put('s', [{ speaker: 'tool', segments: ['needle 工具输出'] }, ['needle 用户的话'], ...fillers(5)])
    expect(run(query).messages.map(keyOf)).toEqual(['s#2'])
    expect(run(query, { includeTools: true }).messages.map(keyOf).sort()).toEqual(['s#1', 's#2'])
  })

  it('上限：40 段装满的消息，只在第 30 段的词搜不到它，第 10 段的词搜得到；给出的段都在进索引的范围内，总段数 40，后面的段完整存着', () => {
    const { store, gen, put, run } = library()
    const texts = Array.from({ length: 40 }, (_, i) => `${'汉'.repeat(480)} ${i === 10 ? 'qzinten' : i === 30 ? 'qzinthirty' : ''} `)
    const indexed = indexedSegmentCount(texts)
    expect(indexed).toBeGreaterThan(10)
    expect(indexed).toBeLessThan(30)
    put('s', [texts])
    expect(run('qzinthirty').messages).toEqual([])
    const [hit] = run('qzinten').messages
    expect(hit).toMatchObject({ seq: 1, segmentCount: 40 })
    expect(hit!.segments.map(s => s.segment)).toEqual([10])
    expect(store.segmentsOf(gen, 's', 1, 1).find(s => s.segment === 30)!.text).toContain('qzinthirty')
  })

  it('硬切找得回：800 个汉字被切成两段，跨在切口上的词搜得到，消息的命中项里有它', async () => {
    const text = '甲'.repeat(499) + '写锁' + '乙'.repeat(299)
    expect(splitIntoSegments(text).map(part => part.at(-1))).toEqual(['写', '乙'])
    const { store, catchup } = rig(storePath(), new Map([['cur', asks([text, '无关的一句'])]]), { tokenizer })
    const ready = await catchup.beforeSearch(current, 10_000, 10_000)
    if (ready.kind !== 'ready') throw new Error('unreachable')
    const result = rank(store, ready.gen, tokenizer, ['cur'], '写锁')
    expect(result.messages.map(m => [m.seq, m.tier, m.matched, m.segmentCount])).toEqual([[1, 'all', ['写锁'], 2]])
    // 词被劈开，哪一段都对不上：给第 0 段，段的命中项为空
    expect(result.messages[0]!.segments.map(s => [s.segment, s.matched])).toEqual([[0, []]])
  })

  it('硬切不改档位：第 0 段单看是整词也按整条文字定档；硬切造出的半词不进消息、段、窗口任何一层的命中项', async () => {
    const cutAtWord = 'anchor ' + '甲'.repeat(495) + '中国' + '乙'.repeat(100)
    const cutInWord = ' '.repeat(997) + 'foobar anchor'
    const { store, catchup } = rig(storePath(), new Map([['cur', asks([cutAtWord, cutInWord, ...Array.from({ length: 10 }, (_, i) => `闲聊 ${i}`)])]]), { tokenizer })
    const ready = await catchup.beforeSearch(current, 10_000, 10_000)
    if (ready.kind !== 'ready') throw new Error('unreachable')
    const stored = (seq: number) => store.segmentsOf(ready.gen, 'cur', seq, seq).map(s => s.text)
    // 切口在「中｜国」之间、在「foo｜bar」之间
    expect(stored(1)[0]!.endsWith('中')).toBe(true)
    expect(stored(4)[0]!.endsWith('foo')).toBe(true)
    // 预期档位以整条文字过分词器为准：整条里「中」只是「中国」的一部分，单看第 0 段才是整词
    expect(termMatchesOf(cutAtWord, 'anchor 中', tokenizer)).toEqual(['whole', 'part'])
    expect(termMatchesOf(stored(1)[0]!, 'anchor 中', tokenizer)).toEqual(['whole', 'whole'])
    expect(termMatchesOf(cutInWord, 'foo anchor', tokenizer)).toEqual(['none', 'whole'])
    expect(rank(store, ready.gen, tokenizer, ['cur'], 'anchor 中').messages.map(m => [m.seq, m.tier])).toEqual([[1, 'substring']])

    const result = rank(store, ready.gen, tokenizer, ['cur'], 'foo anchor')
    expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['anchor'] })
    const message = result.messages.find(m => m.seq === 4)!
    expect(message).toMatchObject({ tier: 'partial', matched: ['anchor'], matchedTermCount: 1 })
    expect(message.segments.map(s => [s.segment, s.matched])).toEqual([[1, ['anchor']]])
    const finished = await finish(store, ready.gen, tokenizer, ['cur'], result)
    const window = finished.windows.flatMap(w => w.messages).find(m => m.seq === 4)!
    expect(window.matched).toEqual(['anchor'])
    expect(window.segments.filter(s => s.segment === 0 || s.matched.length === 0)).toEqual([])
  })

  it('向量选中硬切后以 foo 结尾的段，整条消息只有 foobar 时不列命中词', async () => {
    const { store, gen, put, run, finish } = library()
    const segments = splitIntoSegments(' '.repeat(997) + 'foobar')
    expect(segments[0].endsWith('foo')).toBe(true)
    put('v', [segments])
    const result = run('foo')
    expect(result.messages).toEqual([])
    const hits = [{ sessionId: 'v', revision: store.session(gen, 'v')!.revision, seq: 1, segment: 0 }]
    const text = renderDialogueSearch(await finish(result, { semantic: { deadline: Infinity, hits } }))
    expect(text).toContain('这几条按意思相近（向量近似）找到，没有命中查询词（v#1）。')
    expect(text).not.toContain('按查询词没有排进候选')
    expect(text).toContain('foo〔引用 v#1〕')
    expect(text).not.toContain('命中：')
  })

  it('一段都对不上（foo_q́bar 对 qbar）：消息在结果里、档位和命中项按索引给，给第 0 段、段和窗口的命中项为空，不抛错', async () => {
    const { put, run, finish } = library()
    put('s', [['foo_q́bar 的取值'], ...fillers(5)])
    expect(termMatchesOf('foo_q́bar 的取值', 'qbar', tokenizer)).toEqual(['none'])
    const result = run('qbar')
    expect(result.messages.map(m => [keyOf(m), m.tier, m.matched, m.matchedTermCount])).toEqual([['s#1', 'all', ['qbar'], 1]])
    expect(result.messages[0]!.segments.map(s => [s.segment, s.matched])).toEqual([[0, []]])
    const window = (await finish(result)).windows[0]!.messages.find(m => m.isHit)!
    expect(window).toMatchObject({ seq: 1, matched: [], tier: 'all' })
  })

  it('候选补读后全部消失（查询交回之后、补读之前移出会话）：结果为空，说明原话读取时有变动，没有「没有找到」的确定句', async () => {
    const { store, put, run, finish } = library()
    put('s', [['needle 在这里'], ...fillers(5)])
    expect((await finish(run('qzabsent'))).notes).toContain(DIALOGUE_NO_HIT)
    const search = store.search.bind(store)
    vi.spyOn(store, 'search').mockImplementationOnce((...args) => {
      const hits = search(...args)
      store.removeSession('s')
      return hits
    })
    const result = run('needle')
    expect(result).toMatchObject({ messages: [], isRereadEmpty: true })
    const finished = await finish(result)
    expect(finished.windows).toEqual([])
    expect(finished.notes).toContain(DIALOGUE_REREAD_EMPTY_NOTE)
    expect(finished.notes).not.toContain(DIALOGUE_NO_HIT)
  })

  describe('挑段的文字量上限', () => {
    /** 10 段约 2970 token 的消息：第 5 段带检索词，其余是 297 token 的汉字段。 */
    const long = (words: string) => Array.from({ length: 10 }, (_, i) => i === 5 ? `${words} ${'汉'.repeat(475)}` : '汉'.repeat(495))
    const picked = (m: DialogueMessageCandidate) => m.segments.map(s => [s.segment, s.matched])

    it('60 条约 3000 token 的候选：首轮前 34 条正常挑段，后 26 条给第 0 段、命中项为空，60 条都在、档位和命中项不变', () => {
      const texts = long('needle anchor')
      const tokens = texts.reduce((sum, text) => sum + tokenTenths(text), 0) / 10
      expect(tokens).toBeGreaterThan(DIALOGUE_EVIDENCE_MAX_TOKENS / 34)
      expect(tokens).toBeLessThan(Math.min(DIALOGUE_EVIDENCE_MAX_TOKENS / 33, MESSAGE_INDEX_MAX_TOKENS))
      const { put, run } = library()
      put('s', Array.from({ length: 60 }, () => texts))
      const result = run('needle anchor')
      expect(result.messages).toHaveLength(60)
      expect(result.messages.every(m => m.tier === 'all' && m.matched.join() === 'needle,anchor' && m.segmentCount === 10)).toBe(true)
      expect(result.messages.map(picked)).toEqual([
        ...Array.from({ length: 34 }, () => [[5, ['needle', 'anchor']]]),
        ...Array.from({ length: 26 }, () => [[0, []]]),
      ])
    })

    it('候选上限条数、每条约 300 token 的候选全部正常挑段', () => {
      const { put, run } = library()
      put('s', Array.from({ length: DIALOGUE_CANDIDATE_LIMIT }, () => ['汉'.repeat(250), `needle ${'汉'.repeat(230)}`]))
      const result = run('needle')
      expect(result.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
      expect(result.messages.every(m => picked(m).join() === [[1, ['needle']]].join())).toBe(true)
    })

    it('融合、装填和最终说明按实际给出的段算，「另有 N 条」等于没给出的消息数', async () => {
      const { put, run, finish } = library()
      put('orig', Array.from({ length: 50 }, () => long('needle anchor')))
      put('more', Array.from({ length: 50 }, () => long('needle anchor')))
      const original = run('needle anchor')
      const fused = fuseMessages({ original: original.messages, promotedFillKeys: new Set() })
      expect(fused).toHaveLength(100)
      const source = new Map(original.messages.map(m => [keyOf(m), m]))
      for (const message of fused) {
        const from = source.get(keyOf(message))!
        expect(message.originalMatched).toEqual(from.matched)
        expect([message.tier, message.matched, message.score]).toEqual([from.tier, from.matched, from.score])
      }
      const finished = await finish(original)
      const hits = finished.windows.flatMap(w => w.messages).filter(m => m.isHit)
      expect(hits.length).toBeGreaterThan(0)
      for (const hit of hits) expect(hit.matched).toEqual([...new Set(hit.segments.flatMap(s => s.matched))])
      expect(finished.omitted).toBe(omittedNote(100 - new Set(hits.map(keyOf)).size, false))
    })
  })

  describe('首轮补位', () => {
    /** 一条全中、两条各含一项的消息，首轮补位后是全中在前、两条补位在后。 */
    const filledLibrary = () => {
      const lib = library()
      lib.put('filler', fillers(20))
      lib.put('full', [['alpha beta 都在']])
      lib.put('pa', [['alpha 只说了一项']])
      lib.put('pb', [['beta 只说了一项']])
      const original = lib.run('alpha beta', { fill: true })
      expect(original.messages.map(m => [m.sessionId, m.tier])).toEqual([['full', 'all'], ...original.messages.slice(1).map(m => [m.sessionId, 'partial'])])
      expect(original.messages.slice(1).map(m => m.sessionId).toSorted()).toEqual(['pa', 'pb'])
      return { ...lib, original }
    }

    it('向量第一和关键词第一同分，排在补位消息前面', async () => {
      const { store, gen, put, original, finish } = filledLibrary()
      const [, firstFill, secondFill] = original.messages
      put('px', [['gamma 向量找到的']])
      const neighbors = vi.spyOn(store, 'neighborsOf')
      await finish(original, { semantic: { deadline: Infinity, hits: [{ sessionId: 'px', revision: store.session(gen, 'px')!.revision, seq: 1, segment: 0 }] } })
      expect(neighbors.mock.lastCall![1].map(keyOf)).toEqual(['full#1', 'px#1', keyOf(firstFill!), keyOf(secondFill!)])
    })

    it('向量也找到的补位消息只按向量给分，不靠补位多拿关键词分数', async () => {
      const { store, gen, original, finish } = filledLibrary()
      const [, firstFill, secondFill] = original.messages
      const neighbors = vi.spyOn(store, 'neighborsOf')
      await finish(original, { semantic: { deadline: Infinity, hits: [{ sessionId: secondFill.sessionId, revision: store.session(gen, secondFill.sessionId)!.revision, seq: secondFill.seq, segment: 0 }] } })
      expect(neighbors.mock.lastCall![1].map(keyOf)).toEqual(['full#1', keyOf(secondFill!), keyOf(firstFill!)])
    })

    it('补位消息的词跨段才凑齐，和向量重合时只按向量排名，保留消息证据且不占纯向量名额', async () => {
      const { store, gen, put, run, finish } = library()
      put('s', [['alpha beta'], ['al', 'pha'], ...fillers(10)])
      const result = run('alpha beta', { fill: true })
      expect(result.fillCount).toBe(1)
      expect(result.messages[1]).toMatchObject({ seq: 2, matched: ['alpha'], segments: [{ matched: [] }] })
      const revision = store.session(gen, 's')!.revision
      const hits = [2, 3, 4, 5, 6, 7].map(seq => ({ sessionId: 's', revision, seq, segment: 0 }))
      const finished = await finish(result, { semantic: { deadline: Infinity, hits } })
      const shown = finished.windows.flatMap(w => w.messages).filter(m => m.isHit)
      expect(shown.find(m => m.seq === 2)).toMatchObject({ rank: 1, via: ['semantic'], originalMatched: ['alpha'], matched: [] })
      expect(renderDialogueSearch(finished).split('\n').filter(line => line.includes('向量近似'))).toEqual([
        '这几条按意思相近（向量近似）找到，没有命中查询词（s#3、s#4、s#5、s#6、s#7）。',
      ])
    })

    it('全中那批补读后一条不剩、补位消息读到了：照旧说明原话读取时有变动，补位消息照常给出', async () => {
      const { store, put, run, finish } = library()
      put('filler', fillers(20))
      put('full', [['alpha beta 都在']])
      put('pa', [['alpha 只说了一项']])
      const search = store.search.bind(store)
      vi.spyOn(store, 'search').mockImplementationOnce((...args) => {
        const hits = search(...args)
        store.removeSession('full')
        return hits
      })
      const result = run('alpha beta', { fill: true })
      expect([result.messages.map(keyOf), result.fillCount, result.isRereadEmpty]).toEqual([['pa#1'], 1, true])
      const finished = await finish(result)
      expect(finished.notes).toContain(DIALOGUE_REREAD_EMPTY_NOTE)
      expect(finished.notes).not.toContain(DIALOGUE_NO_HIT)
      expect(finished.windows.flatMap(w => w.messages).filter(m => m.isHit).map(keyOf)).toEqual(['pa#1'])
    })

    it('关闭补位时只查全中消息', () => {
      const { store, run } = filledLibrary()
      const search = vi.spyOn(store, 'search')
      const counts = vi.spyOn(store, 'countMessages')
      const result = run('alpha beta')
      expect(search).toHaveBeenCalledTimes(1)
      expect(counts).not.toHaveBeenCalled()
      expect(result.messages.map(m => [m.sessionId, m.tier])).toEqual([['full', 'all']])
    })
  })
})

/** 把首轮查询的结果当作一次检索。 */
function retrievalOf(store: DialogueRecordStore, gen: number, t: DialogueTokenizer, sessionIds: string[], ranked: ReturnType<typeof rank>): DialogueRetrieval {
  const contextFilter = createContextFilter(ELSEWHERE)
  const evidence = evidenceReadOf(store, gen)
  return {
    kind: 'ready', route: 'self-built', query: ranked.query, ...queryTermsOf(ranked.query, t), isTokenizerDegraded: t.degraded, excludedInContext: 0, evidence, notes: [], isComplete: true, contextFilter, allowed: new Set(sessionIds),
    messages: ranked.messages, fillCount: ranked.fillCount, isRereadEmpty: ranked.isRereadEmpty, includesCurrent: false, relaxation: ranked.relaxation,
    messageOf: messageReader(evidence, false, contextFilter.isInContext),
  }
}

/** 拿首轮查询的结果走融合、装填和最终说明。 */
function finish(store: DialogueRecordStore, gen: number, t: DialogueTokenizer, sessionIds: string[], ranked: ReturnType<typeof rank>, input?: DialogueFusionInput) {
  const retrieval = retrievalOf(store, gen, t, sessionIds, ranked)
  const unused = async () => { throw new Error('融合和装填不该调到这里') }
  const deps: DialogueSearchDeps = {
    candidates: { prepare: unused }, evidence: createDialogueEvidence(store), catchup: { beforeSearch: unused, isOutOfScope: () => false }, host: { listSessions: unused, sessionTitleOf: async () => undefined, archivedSessionIds: async () => null },
    noReview: { sessionIds: unused }, workspacesOf: unused, tokenizer: async () => t, budget: () => 15000,
  }
  return finishDialogue(retrieval, deps, input)
}
