import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../src/storage/dialogue-records.ts'
import { dialogueTokenizer, DIALOGUE_BM25_WEIGHTS } from '../src/search/dialogue-tokenizer.ts'
import { createContextFilter, messageReader, queryAndRank } from '../src/tools/dialogue-search.ts'
import { sqliteProbe, type SqliteProbe } from './helpers/sqlite-probe.ts'
import { runPath } from '../src/tools/dialogue-search.ts'
import * as ranking from '../src/search/dialogue-rank.ts'

const LOG = { info() {}, warn() {}, error() {} }
let dir: string
let db: DialogueRecordStore
let probe: SqliteProbe
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-relax-'))
  probe = sqliteProbe()
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => probe.module })
})
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

type Row = Pick<DialogueSegmentInput, 'text'> & Partial<DialogueSegmentInput>
async function setup() {
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const sessions: string[] = []
  const add = (id: string, rows: Row[]) => {
    sessions.push(id)
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
    const segments = rows.map((row, i) => ({ seq: i + 1, turnSeq: i * 10, segment: 0, speaker: 'user', ...row, ...tokenizer.columns(row.text) }))
    db.commitBatch({ gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 10000, segments,
      turns: [...new Set(segments.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })),
    })
  }
  const filler = (n = 20) => add('filler', Array.from({ length: n }, () => ({ text: 'unrelated' })))
  const run = (query: string, nodes: number[] = [], includeTools = false, allowed = sessions) => {
    const filter = createContextFilter({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 10000, handle: { surface: { nodes } } } })
    return queryAndRank(query, tokenizer, db, gen, allowed, includeTools, filter.excludeMessages, messageReader(db, gen, includeTools, filter.isInContext))
  }
  const search = vi.spyOn(db, 'search')
  return { tokenizer, gen, sessions, add, filler, run, search }
}
const keys = (rows: Array<{ sessionId: string; seq: number; segment: number }>) => rows.map(row => `${row.sessionId}:${row.seq}:${row.segment}`)

it.each(['alpha beta', '写锁 alpha', 'alpha'])('查询 %s 全词命中时不计数，计数元数据为空', async query => {
  const { add, run } = await setup()
  add('all', [{ text: 'alpha beta 抄写锁定' }])
  const counts = vi.spyOn(db, 'countMessages')
  const result = run(query)
  expect(result.hits).toHaveLength(1)
  expect(result.relaxation.isRelaxed).toBe(false)
  expect(counts).not.toHaveBeenCalled()
  expect(result.relaxation.counts).toBeUndefined()
})

it('总数和逐词数在一次消息聚合中统计，跨段重复命中只计一条', async () => {
  const { add, gen, tokenizer, sessions } = await setup()
  add('s', [{ text: 'alpha', seq: 1, segment: 1 }, { text: 'alpha beta', seq: 1, segment: 2 }, { text: 'beta', speaker: 'tool' }])
  const { result, statements } = probe.record(() => db.countMessages(gen, ['alpha', 'beta', 'absentword'].map(term => tokenizer.match(term)!.all), { sessionIds: sessions, speakers: ['user'] }))
  expect(result).toEqual({ total: 1, terms: [1, 1, 0] })
  expect(statements.filter(row => row.sql.startsWith('SELECT COUNT'))).toHaveLength(1)
  expect(db.countMessages(gen, [tokenizer.match('alpha')!.all], { sessionIds: ['absent'], speakers: ['user'] })).toEqual({ total: 0, terms: [0] })
})

it('没有工作目录筛选时排名不重复读会话表，取正文仍返回会话信息', async () => {
  const { add, gen, tokenizer, sessions } = await setup()
  add('s', [{ text: 'alpha' }])
  const { result, statements } = probe.record(() => db.search(gen, tokenizer.match('alpha')!.all, { sessionIds: sessions, limit: 50, weights: DIALOGUE_BM25_WEIGHTS }))
  expect(result).toMatchObject([{ sessionId: 's', cwd: '/proj', isSubagent: false }])
  const ranked = statements.find(row => row.sql.includes('bm25('))!
  expect([...ranked.reads].some(column => column.startsWith('sessions.'))).toBe(false)
})

it('全词只有一轮也不放宽，五轮缺词不会进入候选', async () => {
  const { add, run, search } = await setup()
  add('all', [{ text: 'alpha beta' }])
  add('partial', Array.from({ length: 5 }, (_, i) => ({ text: i % 2 ? 'alpha' : 'beta' })))
  const result = run('alpha beta')
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.ranked.map(row => row.segment.sessionId)).toEqual(['all'])
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it('全词结果都是子串档时仍不放宽', async () => {
  const { add, run, search } = await setup()
  add('all', [{ text: '抄写锁定 alpha' }])
  add('partial', [{ text: 'alpha' }])
  const result = run('写锁 alpha')
  expect(result.ranked.map(row => row.tier)).toEqual(['substring'])
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it.each([['alpha beta', true], ['absentword', false]] as const)('全词零命中时查询 %s 按检索项个数决定是否放宽', async (query, isRelaxed) => {
  const { add, run, search } = await setup()
  add('one', [{ text: 'alpha' }])
  const result = run(query)
  expect(result.relaxation).toMatchObject({ isRelaxed })
  expect(result.hits.map(hit => hit.text)).toEqual(isRelaxed ? ['alpha'] : [])
  expect(search).toHaveBeenCalledTimes(isRelaxed ? 3 : 1)
})

it('同消息两段凑齐全部检索项，按子串档排在所有缺词轮前', async () => {
  const { add, filler, run } = await setup()
  filler()
  add('split', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: 'beta', seq: 1, turnSeq: 0, segment: 1 }])
  add('partial', [{ text: 'alpha alpha alpha' }])
  const result = run('alpha beta')
  expect(result.ranked[0]).toMatchObject({ tier: 'substring', segment: { sessionId: 'split', isAssembled: true, matched: ['alpha', 'beta'], matchedTermCount: 2 } })
  expect(result.candidates.map(turn => turn.sessionId)).toEqual(['split', 'partial'])
  expect(result.candidates[0]!.hits).toHaveLength(2)
})

it('缺少被剔掉的常见词时，即使保留词全在也不算凑齐', async () => {
  const { add, run } = await setup()
  add('common', Array.from({ length: 5 }, () => ({ text: 'common' })))
  add('answer', [{ text: 'alpha beta' }])
  const result = run('common alpha beta')
  expect(result.relaxation).toMatchObject({ terms: ['alpha', 'beta'], commonTerms: ['common'] })
  expect(result.ranked[0]).toMatchObject({ tier: 'partial', segment: { isAssembled: false, matched: ['alpha', 'beta'], matchedTermCount: 2 } })
})

it('被逐词五十段上限挤掉的同消息段仍参与凑词和命中词计数', async () => {
  const { add, filler, run, search, tokenizer } = await setup()
  filler(200)
  add('crowd', Array.from({ length: 50 }, () => ({ text: 'beta', at: 1000 })))
  add('answer', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: `beta ${'padding '.repeat(100)}`, seq: 1, turnSeq: 0, segment: 1 }])
  const result = run('alpha beta')
  const betaCall = search.mock.calls.findIndex(call => call[1] === tokenizer.match('beta')!.all)
  expect(betaCall).toBeGreaterThanOrEqual(0)
  expect(search.mock.results[betaCall]!.value).toHaveLength(50)
  expect(search.mock.results[betaCall]!.value.some((hit: { sessionId: string }) => hit.sessionId === 'answer')).toBe(false)
  expect(result.ranked[0]).toMatchObject({ tier: 'substring', segment: { sessionId: 'answer', matchedTermCount: 2, isAssembled: true } })
  expect(result.relaxation).toMatchObject({ isLimited: true })
})

it('缺词档先比命中词数，三个词排在 bm25 更好的两个词前', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('three', [{ text: `alpha beta gamma ${'padding '.repeat(100)}` }])
  add('two', [{ text: 'alpha beta' }])
  const result = run('alpha beta gamma absentword')
  expect(result.ranked.map(row => row.segment.sessionId)).toEqual(['three', 'two'])
  expect(result.ranked[0]!.segment.score).toBeGreaterThan(result.ranked[1]!.segment.score)
  expect(result.ranked.map(row => row.segment.matchedTermCount)).toEqual([3, 2])
})

it('逐词分数不同的同一段只保留一次，并使用保留词 OR 重算的分数', async () => {
  const { add, filler, run, search, tokenizer, gen, sessions } = await setup()
  filler(30)
  add('answer', [{ text: 'alpha beta' }, { text: 'alpha' }, { text: 'alpha' }])
  const result = run('alpha beta absentword')
  const alphaIndex = search.mock.calls.findIndex(call => call[1] === tokenizer.match('alpha')!.all)
  const betaIndex = search.mock.calls.findIndex(call => call[1] === tokenizer.match('beta')!.all)
  expect(alphaIndex).toBeGreaterThanOrEqual(0)
  expect(betaIndex).toBeGreaterThanOrEqual(0)
  const first = (index: number) => search.mock.results[index]!.value.find((hit: { seq: number }) => hit.seq === 1)
  expect(first(alphaIndex).score).not.toBe(first(betaIndex).score)
  const rescore = search.mock.calls.at(-1)!
  expect(rescore[1]).toBe([tokenizer.match('alpha')!.all, tokenizer.match('beta')!.all].join(' OR '))
  expect(rescore[2].onlySegments).toHaveLength(3)
  expect(new Set(keys(result.hits)).size).toBe(3)
  const expected = db.search(gen, rescore[1], { limit: 100, weights: DIALOGUE_BM25_WEIGHTS, sessionIds: sessions })
  for (const hit of result.hits) expect(hit.score).toBe(expected.find(row => keys([row])[0] === keys([hit])[0])!.score)
})

it('同档同分按时间、会话、序号和段号排序，SQL 与候选顺序一致', async () => {
  const { add, run, tokenizer, gen, sessions } = await setup()
  add('z', [{ text: 'alpha', at: 100 }, { text: 'alpha', at: 200 }, { text: 'alpha' }])
  add('a', [{ text: 'alpha', seq: 5, at: 100, segment: 1 }, { text: 'alpha', seq: 5, at: 100, segment: 0 }, { text: 'alpha', seq: 4, at: 100 }, { text: 'alpha', seq: 6 }])
  const expected = ['z:2:0', 'a:5:0', 'a:5:1', 'a:4:0', 'z:1:0', 'a:6:0', 'z:3:0']
  expect(keys(db.search(gen, tokenizer.match('alpha')!.all, { sessionIds: sessions, limit: 20, weights: DIALOGUE_BM25_WEIGHTS }))).toEqual(expected)
  expect(keys(run('alpha').ranked.map(row => row.segment))).toEqual(expected)
})

it('一轮按新比较选代表段，不累加段数或命中数', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('s', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: 'alpha beta', seq: 2, turnSeq: 0 }])
  const result = run('alpha beta absentword')
  expect(result.candidates).toHaveLength(1)
  const representative = result.ranked[0]!.segment
  expect(result.candidates[0]).toMatchObject({ tier: representative.tier, score: representative.score })
  expect(result.candidates[0]!.hits[0]).toMatchObject({ seq: 2, matchedTermCount: 2 })
})

it('计数按消息去重、按会话和说话人限定，但不扣当前上下文的消息', async () => {
  const { add, run } = await setup()
  add('cur', [{ text: 'alpha', seq: 1, segment: 0 }, { text: 'alpha', seq: 1, segment: 1 }, { text: 'beta', speaker: 'tool' }])
  add('other', [{ text: 'beta' }])
  add('forbidden', [{ text: 'alpha beta' }])
  const result = run('alpha beta', [1], false, ['cur', 'other'])
  expect(result.relaxation).toMatchObject({ counts: { total: 2, terms: [1, 1] } })
  expect(result.hits.map(hit => hit.sessionId)).toEqual(['other'])
  expect(run('alpha beta', [1], true, ['cur', 'other']).relaxation).toMatchObject({ counts: { total: 3, terms: [1, 2] } })
})

it('条数正好等于百分之三十门槛的词剔除，重复查询词只计一次', async () => {
  const { add, run } = await setup()
  add('s', [...Array.from({ length: 3 }, () => ({ text: 'common' })), { text: 'rare' }, ...Array.from({ length: 6 }, () => ({ text: 'unrelated' }))])
  expect(run('common rare common').relaxation).toMatchObject({ terms: ['rare'], commonTerms: ['common'], counts: { total: 10, terms: [3, 1] } })
})

it('小库门槛至少两条，出现一次的词仍用于放宽', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha' }, { text: 'beta' }])
  expect(run('alpha beta').relaxation).toMatchObject({ terms: ['alpha', 'beta'], commonTerms: [], counts: { total: 2, terms: [1, 1] } })
})

it.each([
  [['alpha', 'alpha', 'alpha', 'beta', 'beta'], 'alpha beta', 'beta'],
  [['alpha', 'alpha', 'beta', 'beta'], 'beta alpha', 'beta'],
] as const)('常见词剔光时加回条数最少的一项，并列按查询先后：%s', async (texts, query, kept) => {
  const { add, run } = await setup()
  add('s', texts.map(text => ({ text })))
  const result = run(query)
  expect(result.relaxation?.terms).toEqual([kept])
  expect(result.relaxation?.commonTerms).toEqual(['alpha'])
})

it('零次词不参与放宽，剩一个检索项仍逐词查询和重算分', async () => {
  const { add, run, search } = await setup()
  add('s', [{ text: 'alpha' }])
  const result = run('alpha absentword')
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['alpha'], counts: { total: 1, terms: [1, 0] } })
  expect(search).toHaveBeenCalledTimes(3)
  expect(result.hits).toHaveLength(1)
})

it('所有检索项都零次时只做全词查询，不发放宽查询', async () => {
  const { add, run, search } = await setup()
  add('s', [{ text: 'unrelated' }])
  const result = run('alpha beta')
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: [], counts: { total: 1, terms: [0, 0] } })
  expect(result.hits).toEqual([])
})

it('放宽词的命中全在当前上下文时不退回常见词再查', async () => {
  const { add, run, search } = await setup()
  add('cur', [{ text: 'rare' }])
  add('s', Array.from({ length: 5 }, () => ({ text: 'common' })))
  const result = run('common rare', [1])
  expect(result.relaxation).toMatchObject({ terms: ['rare'], commonTerms: ['common'] })
  expect(result.hits).toEqual([])
  expect(search).toHaveBeenCalledTimes(2)
})

it('逐词放宽查询都排除当前上下文，相同序号的其他会话仍可返回', async () => {
  const { add, filler, run, search, tokenizer } = await setup()
  filler()
  add('cur', [{ text: 'alpha' }, { text: 'beta' }])
  add('other', [{ text: 'alpha' }])
  const result = run('alpha beta', [1, 2])
  expect(result.hits.map(hit => hit.sessionId)).toEqual(['other'])
  for (const term of ['alpha', 'beta']) expect(search.mock.calls.some(call => call[1] === tokenizer.match(term)!.all && call[2].limit === 50)).toBe(true)
  for (const [, , opts] of search.mock.calls) expect(opts.excludeMessages).toEqual({ sessionId: 'cur', seqs: [1, 2] })
})

it('重算分只在指定的会话、消息和段内查询，空清单返回空', async () => {
  const { add, tokenizer, gen, sessions } = await setup()
  add('a', [{ text: 'alpha', seq: 1 }, { text: 'alpha', seq: 1, segment: 1 }, { text: 'alpha', seq: 2 }])
  add('b', [{ text: 'alpha', seq: 1 }])
  const opts = { sessionIds: sessions, weights: DIALOGUE_BM25_WEIGHTS, limit: 20, onlySegments: [{ sessionId: 'a', seq: 1, segment: 1 }] }
  expect(keys(db.search(gen, tokenizer.match('alpha')!.all, opts))).toEqual(['a:1:1'])
  expect(db.search(gen, tokenizer.match('alpha')!.all, { ...opts, onlySegments: [] })).toEqual([])
})

it('打开工具结果时同档同分仍按新旧排序，不给说话人额外优先', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha', speaker: 'assistant', at: 100 }, { text: 'alpha', speaker: 'tool', at: 300 }, { text: 'alpha', speaker: 'user', at: 200 }])
  expect(run('alpha', [], true).ranked.map(row => row.segment.speaker)).toEqual(['tool', 'user', 'assistant'])
})

it('比较函数的同档规则只用候选数据，不使用存档行号', () => {
  const base = { sessionId: 'a', seq: 1, segment: 0, tier: 'partial' as const, score: -1, at: 100, matchedTermCount: 2 }
  const compare = ranking.compareDialogueHits
  expect(compare({ ...base, matchedTermCount: 3, score: 0 }, base)).toBeLessThan(0)
  expect(compare({ ...base, tier: 'all', matchedTermCount: 1 }, base)).toBeLessThan(0)
  expect(compare({ ...base, tier: 'substring', score: -2 }, { ...base, tier: 'substring', matchedTermCount: 3 })).toBeLessThan(0)
  expect(compare({ ...base, at: undefined }, base)).toBeGreaterThan(0)
  expect(compare({ ...base, at: undefined, seq: 2 }, { ...base, at: undefined })).toBeLessThan(0)
})

it.each(['总数', '逐词计数', '逐词查询', '重算分', '整条消息'] as const)('%s 的 SQLite 读取抛错时走原话失败路径，不当成零命中', async stage => {
  const { add, filler, run } = await setup()
  filler()
  add('s', [{ text: 'alpha' }, { text: 'beta' }])
  let searches = 0
  let didInject = false
  probe.beforeExecute = ({ sql }) => {
    if (sql.includes('bm25(')) searches++
    const matches = stage === '总数' ? sql.startsWith('SELECT COUNT') && sql.includes('AS total')
      : stage === '逐词计数' ? sql.startsWith('SELECT COUNT') && sql.includes('segments_fts')
        : stage === '逐词查询' ? sql.includes('bm25(') && searches === 2
          : stage === '重算分' ? sql.includes('json_extract')
            : sql.startsWith('SELECT session_id, turn_seq, seq, segment, at, speaker, CAST(text AS BLOB)')
    if (matches) { didInject = true; throw new Error('存档读取失败') }
  }
  const result = await runPath('dialogue', async () => run('alpha beta absentword'), 2000, () => 0)
  expect(didInject).toBe(true)
  expect(result).toEqual({ ok: false, name: 'dialogue' })
})
