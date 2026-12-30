import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import {
  DialogueRecordStore,
  type DialogueSegmentInput, type DialogueVersions,
} from '../../src/storage/dialogue-records.ts'
import { interleaveParams } from '../helpers/interleave.ts'
import { MESSAGE_INDEX_RULE } from '../../src/search/segments.ts'
import { DialogueKeywordStore, listKeywordFiles } from '../../src/storage/dialogue-keywords.ts'
import { findKeywords, indexBatch } from '../helpers/dialogue-batch.ts'
import type { DialogueMessageCandidate } from '../../src/search/dialogue-rank.ts'

let dir: string
const opened: Array<{ close(): void }> = []
const raws: DatabaseSync[] = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-top-n-')) })
afterEach(async () => {
  for (const store of opened.splice(0)) store.close()
  for (const raw of raws.splice(0)) raw.close()
  await rm(dir, { recursive: true, force: true })
})

const V1: DialogueVersions = { segmentRule: 1, tokenizer: 1, intake: 1 }
const V2: DialogueVersions = { segmentRule: 2, tokenizer: 1, intake: 1 }
const HOME = '/sessions/home'
const quiet = { info() {}, warn() {}, error() {} }

function open(path: string) {
  const store = new DialogueRecordStore({ path, log: quiet })
  opened.push(store)
  return store
}

function rawOf(path: string) {
  const raw = new DatabaseSync(path)
  raws.push(raw)
  return raw
}

function openIndex(path: string, gen: number) {
  const index = new DialogueKeywordStore(path + '.index', gen)
  opened.push(index)
  return index
}

interface Scope {
  sessionIds?: string[]
  includeTools: boolean
  cwds?: string[]
  excludeSessionIds?: string[]
}

interface Row { id: number; sessionId: string; turnSeq: number; seq: number; at: number | null; speaker: string; text: string; cwd: string | null }

// 夹具只有空格分隔的英文整词。另开连接通读单段消息，直接按原文计数、算分、排序，不使用全文表或生产打分函数。
function reference(raw: DatabaseSync, gen: number, terms: string[], options: Scope) {
  const all = raw.prepare(`SELECT s.id, s.session_id AS sessionId, s.turn_seq AS turnSeq, s.seq, s.at, s.speaker, s.text, se.cwd
    FROM segments s JOIN sessions se USING(gen,session_id) WHERE s.gen = ? ORDER BY s.id`).all(gen) as unknown as Row[]
  const rows = all.filter(r => (!options.sessionIds || options.sessionIds.includes(r.sessionId))
    && (options.includeTools || r.speaker !== 'tool')
    && (!options.cwds || (r.cwd !== null && options.cwds.includes(r.cwd)))
    && !options.excludeSessionIds?.includes(r.sessionId))
  const average = rows.reduce((sum, row) => sum + row.text.length, 0) / rows.length
  const words = [...new Set(terms)].map(term => ({
    term, count: rows.filter(row => row.text.split(' ').includes(term)).length,
  })).filter(word => word.count > 0)
  const kept = words.filter(word => word.count < Math.max(2, Math.ceil(rows.length * 0.3)))
  if (!kept.length && words.length) kept.push(words.toSorted((a, b) => a.count - b.count)[0]!)
  return rows.flatMap(row => {
    const tokens = row.text.split(' ')
    const matched = words.filter(word => tokens.includes(word.term))
    const full = matched.length === new Set(terms).size
    const scoring = full ? matched : matched.filter(word => kept.includes(word))
    if (!scoring.length) return []
    const score = scoring.reduce((sum, word) => {
      const frequency = tokens.filter(t => t === word.term).length
      return sum + Math.log(1 + rows.length / word.count) * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * row.text.length / average))
    }, 0)
    return [{ ...row, score, tier: full ? 'all' : 'partial', matched: matched.map(w => w.term), matchedTermCount: scoring.length }]
  }).sort((a, b) => Number(b.tier === 'all') - Number(a.tier === 'all') || b.matchedTermCount - a.matchedTermCount
    || b.score - a.score || (b.at ?? 0) - (a.at ?? 0) || b.id - a.id).slice(0, 100)
    .map(({ sessionId, seq, turnSeq, at, speaker, score, matched, matchedTermCount, tier }) =>
      ({ sessionId, seq, turnSeq, at: at ?? undefined, speaker, score, matched, matchedTermCount, tier }))
}

function compact(rows: DialogueMessageCandidate[]) {
  return rows.map(({ sessionId, seq, turnSeq, at, speaker, score, matched, matchedTermCount, tier }) =>
    ({ sessionId, seq, turnSeq, at, speaker, score, matched, matchedTermCount, tier }))
}

const seg = (seq: number, text: string, extra: Partial<DialogueSegmentInput> = {}): DialogueSegmentInput =>
  ({ turnSeq: Math.floor(seq / 2), seq, segment: 0, at: 1000 + seq, speaker: 'user', text, ...extra })

/** 在 gen 里收一个会话的全部段（一批）。 */
function addSession(store: DialogueRecordStore, index: DialogueKeywordStore, gen: number, sessionId: string, info: { cwd: string | undefined; isSubagent: boolean }, segments: DialogueSegmentInput[]) {
  const started = store.startSession(gen, sessionId, info)
  if (started === undefined) throw new Error('夹具：这一代不在')
  const turns = [...new Set(segments.map(s => s.turnSeq))].map(turnSeq => ({ turnSeq }))
  const batch = { gen, sessionId, revision: started.revision, dictionary: 'dict-1', fromWatermark: started.watermark, watermark: segments.length, segments, turns }
  if (!store.commitBatch(batch)) throw new Error('夹具：提交没进去')
  indexBatch(index, batch)
}

const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'omega'] as const
const SESSION_IDS = ['s0', 's1', 's2', 's3', 's4'] as const
const CWDS = ['/w/a', '/w/b'] as const

const segmentArb = fc.record({
  words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 5 }),
  speaker: fc.constantFrom('user', 'assistant', 'tool'),
  at: fc.option(fc.integer({ min: 0, max: 40 }), { nil: undefined }),
})
const sessionArb = fc.record({
  cwd: fc.option(fc.constantFrom(...CWDS), { nil: undefined }),
  isSubagent: fc.boolean(),
  segments: fc.array(segmentArb, { maxLength: 30 }),
})
const optionsArb = fc.record({
  sessionIds: fc.option(fc.subarray([...SESSION_IDS, 'unknown']), { nil: undefined }),
  includeTools: fc.boolean(),
  cwds: fc.option(fc.subarray([...CWDS, '/w/none']), { nil: undefined }),
  excludeSessionIds: fc.option(fc.subarray([...SESSION_IDS]), { nil: undefined }),
})
const queryArb = fc.array(fc.constantFrom(...WORDS, 'absent'), { minLength: 1, maxLength: 3 })

describe('查询和对照按同一排序规则逐项相同', () => {
  // 种子：缺省固定（helpers/interleave.ts），PM_INTERLEAVE_SEED 覆盖；轮数缺省 30，PM_INTERLEAVE_RUNS 覆盖。每轮一个库、六组查询和筛选
  it('随机生成的库和查询：全部词命中、任一词回退，各种筛选组合下返回的消息、分数和顺序都相同；重建前后各查各的', async () => {
    let nonEmpty = 0
    const tokenizer = await dialogueTokenizer()
    let filtered = 0
    let fromWriteGen = 0
    let round = 0
    await fc.assert(fc.asyncProperty(
      fc.array(sessionArb, { minLength: 1, maxLength: SESSION_IDS.length }),
      fc.option(fc.array(sessionArb, { minLength: 1, maxLength: 3 }), { nil: undefined }),
      fc.array(fc.tuple(queryArb, optionsArb, fc.boolean()), { minLength: 6, maxLength: 6 }),
      async (sessions, rebuilt, queries) => {
        const path = join(dir, `round-${round++}.sqlite`)
        const store = open(path)
        const state = store.prepare(V1, 'dict-1', HOME)
        if (state.status === 'none') throw new Error('夹具：准备之后应当有库')
        const readGen = state.write.gen
        const fill = (gen: number, index: DialogueKeywordStore, list: typeof sessions) => list.forEach((s, i) => {
          addSession(store, index, gen, SESSION_IDS[i]!, { cwd: s.cwd, isSubagent: s.isSubagent }, s.segments.map((x, seq) => seg(seq, x.words.join(' '), { speaker: x.speaker, at: x.at })))
        })
        const read = openIndex(path, readGen)
        fill(readGen, read, sessions)
        let write = read
        let writeGen = readGen
        if (rebuilt !== undefined) {
          store.completeBuild(readGen)
          const next = store.prepare(V2, 'dict-1', HOME)
          if (next.status !== 'rebuilding') throw new Error('夹具：规则变了应当在重建')
          writeGen = next.write.gen
          write = openIndex(path, writeGen)
          fill(writeGen, write, rebuilt)
          for (const [index, list] of [[read, sessions], [write, rebuilt]] as const) {
            const scope = { sessions: index.sessions(), speakers: ['user', 'assistant', 'tool'] as const }
            for (const match of WORDS) {
              const hits = index.search([{ table: 'shorts', match }], scope)
              const expected = list.flatMap((session, i) => session.segments.flatMap((row, seq) =>
                row.words.includes(match) ? [[SESSION_IDS[i], seq]] : []))
              expect(index.messages(hits.docIds).map(m => [m.sessionId, m.seq]).toSorted()).toEqual(expected.toSorted())
            }
          }
        }
        const raw = rawOf(path)
        // 两代并存时核对各自索引的命中，提供方只查读代，换代后再核对新一代的排名。
        for (const [query, options, useWriteGen] of queries.toSorted((a, b) => Number(a[2]) - Number(b[2]))) {
          const gen = useWriteGen ? writeGen : readGen
          const index = useWriteGen ? write : read
          const list = useWriteGen && rebuilt ? rebuilt : sessions
          const allowed = list.flatMap((s, i) => {
            const id = SESSION_IDS[i]!
            return (!options.sessionIds || options.sessionIds.includes(id)) && !options.excludeSessionIds?.includes(id)
              && (!options.cwds || (s.cwd !== undefined && options.cwds.includes(s.cwd))) ? [id] : []
          })
          const expected = reference(raw, gen, query, options)
          if (gen !== readGen && store.state().status === 'rebuilding') expect(store.completeBuild(gen)).toBe(true)
          const found = await findKeywords(index, store, gen, tokenizer, query.join(' '), allowed, options.includeTools)
          expect(compact(found.messages)).toEqual(expected)
          if (expected.length > 0) nonEmpty++
          if (expected.length > 0 && (options.cwds ?? options.excludeSessionIds ?? options.sessionIds) !== undefined) filtered++
          if (expected.length > 0 && gen !== readGen) fromWriteGen++
        }
        read.close()
        if (read !== write) write.close()
        raw.close()
        raws.splice(raws.indexOf(raw), 1)
        store.destroy()
      },
    ), interleaveParams(30))
    // 前提：比较的不全是空结果，带筛选还有结果的、切到新一代之后查的
    expect(nonEmpty).toBeGreaterThan(0)
    expect(filtered).toBeGreaterThan(0)
    expect(fromWriteGen).toBeGreaterThan(0)
  })

  it('分数相同时按新旧排，第一百名截在同一时刻的三个会话之间', async () => {
    const { store, gen, index, path } = prepared('ties')
    for (const id of ['s0', 's1', 's2']) {
      addSession(store, index, gen, id, { cwd: '/w/a', isSubagent: id === 's2' }, Array.from({ length: 40 }, (_, i) => seg(i, 'alpha beta')))
    }
    const expected = reference(rawOf(path), gen, ['alpha', 'beta'], { includeTools: true })
    expect(new Set(expected.map(h => h.score)).size).toBe(1)
    expect(expected.filter(h => h.sessionId === 's2')).toHaveLength(34)
    expect(expected.map(h => [h.sessionId, h.seq])).toEqual(Array.from({ length: 100 }, (_, i) => [`s${2 - i % 3}`, 39 - Math.floor(i / 3)]))
    const result = await findKeywords(index, store, gen, await dialogueTokenizer(), 'alpha beta', store.sessionIds(gen), true)
    expect(compact(result.messages)).toEqual(expected)
  })
})

function prepared(name: string) {
  const path = join(dir, name + '.sqlite')
  const store = open(path)
  const state = store.prepare(V1, 'dict-1', HOME)
  if (state.status === 'none') throw new Error('夹具：准备之后应当有库')
  const gen = state.write.gen
  return { store, gen, index: openIndex(path, gen), path }
}

it.each([
  ['全部词命中', ['alpha', 'beta'], ['s0', 's1', 's2'], true],
  ['任一词回退、带放行会话和说话人筛选', ['alpha', 'absent'], ['s0', 's1'], false],
] as const)('%s：从倒排取候选不读正文，核对后前一百条和对照相同', async (_, query, allowed, includeTools) => {
  const { store, gen, index, path } = prepared('probe')
  const filler = ' 记下的排查过程很长'.repeat(40)
  for (const [i, id] of ['s0', 's1', 's2'].entries()) {
    addSession(store, index, gen, id, { cwd: '/w/a', isSubagent: false }, Array.from({ length: 150 }, (_, seq) =>
      seg(seq, `alpha beta ${seq % 5 === 0 ? 'gamma' : 'other'}${filler}`, { speaker: (['user', 'assistant', 'tool'] as const)[(seq + i) % 3] })))
  }
  const expected = reference(rawOf(path), gen, [...query], { sessionIds: [...allowed], includeTools })
  expect(expected).toHaveLength(100)
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
  const statements: string[] = []
  try {
    const scope = { sessions: index.sessions(), speakers: ['user', 'assistant', 'tool'] as const }
    expect(index.search([{ table: 'grams', match: '"alp" AND "lph" AND "pha"' }], scope).count).toBe(450)
    statements.push(...prepare.mock.calls.map(([sql]) => sql))
  } finally { prepare.mockRestore() }
  const sql = statements.filter(s => s.includes('grams MATCH'))
  expect(sql).toHaveLength(1)
  expect(statements.some(s => /\bsegments\b/.test(s))).toBe(false)
  const file = listKeywordFiles(path + '.index').find(f => f.name.endsWith('.sqlite'))!
  const raw = rawOf(join(path + '.index', file.name))
  const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql[0]}`).all()
  expect(plan.find(p => p.parent === 0 && /^(SCAN|SEARCH) /.test(String(p.detail)))?.detail).toMatch(/^SCAN grams VIRTUAL TABLE/)
  const result = await findKeywords(index, store, gen, await dialogueTokenizer(), query.join(' '), [...allowed], includeTools)
  expect(compact(result.messages)).toEqual(expected)
})

function twoSessions(name: string) {
  const rig = prepared(name)
  const { store, index, gen } = rig
  addSession(store, index, gen, 's0', { cwd: '/w/a', isSubagent: false }, Array.from({ length: 30 }, (_, i) => seg(i, `alpha beta ${i}`)))
  addSession(store, index, gen, 's1', { cwd: '/w/b', isSubagent: false }, Array.from({ length: 30 }, (_, i) => seg(i, `alpha ${i}`)))
  const search = async () => (await findKeywords(index, store, gen, await dialogueTokenizer(), 'alpha', ['s0', 's1'])).messages
  return { ...rig, search }
}

it('别的连接拿着写锁、删了段还没提交时照常能查，和对照逐项相同，看不到没提交的删除', async () => {
  const { path, gen, search } = twoSessions('writer')
  const expected = reference(rawOf(path), gen, ['alpha'], { includeTools: false })
  expect(expected.some(h => h.sessionId === 's1')).toBe(true)
  const writer = rawOf(path)
  writer.exec('BEGIN IMMEDIATE')
  writer.prepare('DELETE FROM segments WHERE session_id = ?').run('s1')
  try {
    expect(compact(await search())).toEqual(expected)
  } finally {
    writer.exec('ROLLBACK')
  }
})

it('查询之后别的连接移出命中所在的会话：补读交回空段、总段数 0，再查就没有它了', async () => {
  const { path, store, gen, search } = twoSessions('snapshot')
  const hit = (await search()).find(h => h.sessionId === 's0')!
  expect(store.indexedSegmentsOf(gen, 's0', hit.seq, MESSAGE_INDEX_RULE)).toMatchObject({ segments: [{ text: `alpha beta ${hit.seq}` }], segmentCount: 1 })
  open(path).removeSession('s0')
  expect(store.indexedSegmentsOf(gen, 's0', hit.seq, MESSAGE_INDEX_RULE)).toEqual({ segments: [], segmentCount: 0 })
  const after = await search()
  expect(after.length).toBeGreaterThan(0)
  expect(after.some(h => h.sessionId === 's0')).toBe(false)
})
