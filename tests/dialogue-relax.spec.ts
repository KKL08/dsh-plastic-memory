import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../src/storage/dialogue-records.ts'
import { dialogueTokenizer, DIALOGUE_BM25_WEIGHTS, words } from '../src/search/dialogue-tokenizer.ts'
import { createContextFilter, messageReader, queryAndRank } from '../src/tools/dialogue-search.ts'
import { sqliteProbe, type SqliteProbe } from './helpers/sqlite-probe.ts'
import { splitIntoSegments } from '../src/search/segments.ts'
import { runPath } from '../src/tools/dialogue-search.ts'
import { resetJieba } from '../src/search/jieba-segmenter.ts'
import type { DialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import type { SearchTier } from '../src/search/ranking.ts'
import { estimateTokens } from '../src/snapshot.ts'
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
  expect(result.messages).toHaveLength(1)
  expect(result.relaxation.isRelaxed).toBe(false)
  expect(counts).not.toHaveBeenCalled()
  expect(result.relaxation.counts).toBeUndefined()
})

it('总数单独统计，各检索项跨段重复命中只计一条', async () => {
  const { add, gen, tokenizer, sessions } = await setup()
  add('s', [{ text: 'alpha', seq: 1, segment: 1 }, { text: 'alpha beta', seq: 1, segment: 2 }, { text: 'beta', speaker: 'tool' }])
  const { result, statements } = probe.record(() => db.countMessages(gen, ['alpha', 'beta', 'absentword'].map(term => tokenizer.match(term)!.all), { sessionIds: sessions, speakers: ['user'] }))
  expect(result).toEqual({ total: 1, terms: [1, 1, 0] })
  expect(statements.filter(row => row.sql.startsWith('SELECT COUNT'))).toHaveLength(4)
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

it('全词只有一条消息也不放宽，五条缺词消息不会进入候选', async () => {
  const { add, run, search } = await setup()
  add('all', [{ text: 'alpha beta' }])
  add('partial', Array.from({ length: 5 }, (_, i) => ({ text: i % 2 ? 'alpha' : 'beta' })))
  const result = run('alpha beta')
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.messages.map(message => message.sessionId)).toEqual(['all'])
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it('全词结果都是子串档时仍不放宽', async () => {
  const { add, run, search } = await setup()
  add('all', [{ text: '抄写锁定 alpha' }])
  add('partial', [{ text: 'alpha' }])
  const result = run('写锁 alpha')
  expect(result.messages.map(message => message.tier)).toEqual(['substring'])
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it.each([['alpha beta', true], ['absentword', false]] as const)('全词零命中时查询 %s 按检索项个数决定是否放宽', async (query, isRelaxed) => {
  const { add, run, search } = await setup()
  add('one', [{ text: 'alpha' }])
  const result = run(query)
  expect(result.relaxation).toMatchObject({ isRelaxed })
  expect(result.messages.flatMap(message => message.segments.map(segment => segment.text))).toEqual(isRelaxed ? ['alpha'] : [])
  expect(search).toHaveBeenCalledTimes(isRelaxed ? 2 : 1)
})

it('同消息两段整词凑齐全部检索项，按全中档排在所有缺词消息前', async () => {
  const { add, filler, run } = await setup()
  filler()
  add('split', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: 'beta', seq: 1, turnSeq: 0, segment: 1 }])
  add('partial', [{ text: 'alpha alpha alpha' }])
  const result = run('alpha beta')
  expect(result.messages.map(message => message.sessionId)).toEqual(['split', 'partial'])
  expect(result.messages[0]).toMatchObject({ tier: 'all', sessionId: 'split', matched: ['alpha', 'beta'], matchedTermCount: 2 })
  expect(result.messages[0]!.segments.toSorted((a, b) => a.segment - b.segment).map(segment => segment.matched)).toEqual([['alpha'], ['beta']])
})

it('缺少被剔掉的常见词时，即使保留词全在也不算凑齐', async () => {
  const { add, run } = await setup()
  add('common', Array.from({ length: 5 }, () => ({ text: 'common' })))
  add('answer', [{ text: 'alpha beta' }])
  const result = run('common alpha beta')
  expect(result.relaxation).toMatchObject({ terms: ['alpha', 'beta'], commonTerms: ['common'] })
  expect(result.messages[0]).toMatchObject({ tier: 'partial', matched: ['alpha', 'beta'], matchedTermCount: 2 })
})

it('候选池外的同消息段仍参与凑词和命中词计数', async () => {
  const { add, filler, run, search } = await setup()
  filler(1000)
  // 同消息的段共享两项命中数；三百段短 alpha 分数更好，唯一的 beta 长段落在池外。
  add('answer', [...Array.from({ length: 300 }, (_, segment) => ({ text: 'alpha', seq: 1, turnSeq: 0, segment })), { text: `beta ${'padding '.repeat(100)}`, seq: 1, turnSeq: 0, segment: 300 }])
  const result = run('alpha beta')
  expect(search).toHaveBeenCalledTimes(2)
  expect(search.mock.results[1]!.value).toHaveLength(300)
  expect(keys(search.mock.results[1]!.value)).not.toContain('answer:1:300')
  expect(search.mock.results[1]!.value.every((hit: { text: string }) => hit.text === 'alpha')).toBe(true)
  expect(result.messages[0]).toMatchObject({ tier: 'all', sessionId: 'answer', matched: ['alpha', 'beta'], matchedTermCount: 2 })
  expect(result.messages[0]!.segments.at(-1)).toMatchObject({ segment: 300, matched: ['beta'], isCandidate: false })
  expect(result.relaxation).toMatchObject({ isLimited: true })
})

it('缺词档先比命中词数，三个词排在 bm25 更好的两个词前', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('three', [{ text: `alpha beta gamma ${'padding '.repeat(100)}` }])
  add('two', [{ text: 'alpha beta' }])
  const result = run('alpha beta gamma absentword')
  expect(result.messages.map(message => message.sessionId)).toEqual(['three', 'two'])
  expect(result.messages[0]!.score).toBeGreaterThan(result.messages[1]!.score)
  expect(result.messages.map(message => message.matchedTermCount)).toEqual([3, 2])
})

it('放宽只发一条 OR 查询，同一段只保留一次并使用 OR 分数', async () => {
  const { add, filler, run, search, tokenizer, gen, sessions } = await setup()
  filler(30)
  add('answer', [{ text: 'alpha beta' }, { text: 'alpha' }, { text: 'alpha' }])
  const result = run('alpha beta absentword')
  expect(search).toHaveBeenCalledTimes(2)
  const relaxed = search.mock.calls[1]!
  expect(relaxed[1]).toBe([tokenizer.match('alpha')!.all, tokenizer.match('beta')!.all].join(' OR '))
  expect(relaxed[2].limit).toBe(300)
  expect(keys(result.messages.flatMap(message => message.segments)).toSorted()).toEqual(['answer:1:0', 'answer:2:0', 'answer:3:0'])
  const alpha = db.search(gen, tokenizer.match('alpha')!.all, { limit: 100, weights: DIALOGUE_BM25_WEIGHTS, sessionIds: sessions })
  const beta = db.search(gen, tokenizer.match('beta')!.all, { limit: 100, weights: DIALOGUE_BM25_WEIGHTS, sessionIds: sessions })
  expect(alpha.find(row => row.seq === 1)!.score).not.toBe(beta[0]!.score)
  const expected = db.search(gen, relaxed[1], { limit: 100, weights: DIALOGUE_BM25_WEIGHTS, sessionIds: sessions })
  for (const message of result.messages) expect(message.score).toBe(expected.find(row => row.sessionId === message.sessionId && row.seq === message.seq)!.score)
})

it('全中查询返回的缺词段并入候选后采用 OR 查询的分数', async () => {
  const { add, filler, run, search, tokenizer } = await setup()
  filler(10)
  add('common', Array.from({ length: 6 }, () => ({ text: 'common' })))
  // 超长词不展开标识符写法；unicode61 忽略组合重音，分档仍把重音两侧视为两个词。
  const term = `${'a'.repeat(64)}q́bar`
  add('answer', [{ text: `${'a'.repeat(64)}qbar alpha common` }])
  const query = `${term} alpha common`
  const result = run(query)
  expect(search).toHaveBeenCalledTimes(2)
  const all = search.mock.results[0]!.value
  const relaxed = search.mock.results[1]!.value
  expect(keys(all)).toEqual(['answer:1:0'])
  expect(ranking.rankSegments(all, query, tokenizer).map(row => row.tier)).toEqual(['partial'])
  expect(result.relaxation).toMatchObject({ isRelaxed: true, commonTerms: ['common'] })
  expect(keys(relaxed)).toEqual(['answer:1:0'])
  expect(all[0].score).not.toBe(relaxed[0].score)
  expect(keys(result.messages.flatMap(message => message.segments))).toEqual(['answer:1:0'])
  expect(result.messages[0]!.score).toBe(relaxed[0].score)
})

it('同档同分按时间、会话、序号和段号排序，SQL 与候选顺序一致', async () => {
  const { add, run, tokenizer, gen, sessions } = await setup()
  add('z', [{ text: 'alpha', at: 100 }, { text: 'alpha', at: 200 }, { text: 'alpha' }])
  add('a', [{ text: 'alpha', seq: 5, at: 100, segment: 1 }, { text: 'alpha', seq: 5, at: 100, segment: 0 }, { text: 'alpha', seq: 4, at: 100 }, { text: 'alpha', seq: 6 }])
  const expected = ['z:2:0', 'a:5:0', 'a:5:1', 'a:4:0', 'z:1:0', 'a:6:0', 'z:3:0']
  expect(keys(db.search(gen, tokenizer.match('alpha')!.all, { sessionIds: sessions, limit: 20, weights: DIALOGUE_BM25_WEIGHTS }))).toEqual(expected)
  const result = run('alpha')
  expect(result.messages.map(({ sessionId, seq }) => `${sessionId}:${seq}`)).toEqual(['z:2', 'a:5', 'a:4', 'z:1', 'a:6', 'z:3'])
  expect(result.messages.find(message => message.sessionId === 'a' && message.seq === 5)!.segments.map(segment => segment.segment).toSorted()).toEqual([0, 1])
})

it('同轮的两条消息分别排序，命中项不跨消息累加', async () => {
  const { add, filler, run, search } = await setup()
  filler(30)
  add('s', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: 'alpha beta', seq: 2, turnSeq: 0 }])
  const result = run('alpha beta absentword')
  expect(result.messages.map(({ seq, turnSeq, matchedTermCount }) => [seq, turnSeq, matchedTermCount])).toEqual([[2, 0, 2], [1, 0, 1]])
  expect(result.messages[0]!.score).toBe(search.mock.results[1]!.value.find((row: { seq: number }) => row.seq === 2).score)
})

it('计数按消息去重、按会话和说话人限定，但不扣当前上下文的消息', async () => {
  const { add, run } = await setup()
  add('cur', [{ text: 'alpha', seq: 1, segment: 0 }, { text: 'alpha', seq: 1, segment: 1 }, { text: 'beta', speaker: 'tool' }])
  add('other', [{ text: 'beta' }])
  add('forbidden', [{ text: 'alpha beta' }])
  const result = run('alpha beta', [1], false, ['cur', 'other'])
  expect(result.relaxation).toMatchObject({ counts: { total: 2, terms: [1, 1] } })
  expect(result.messages.map(message => message.sessionId)).toEqual(['other'])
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

it('零次词不参与放宽，剩一个检索项仍只发一条放宽查询', async () => {
  const { add, run, search } = await setup()
  add('s', [{ text: 'alpha' }])
  const result = run('alpha absentword')
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['alpha'], counts: { total: 1, terms: [1, 0] } })
  expect(search).toHaveBeenCalledTimes(2)
  expect(result.messages).toHaveLength(1)
})

it('所有检索项都零次时只做全词查询，不发放宽查询', async () => {
  const { add, run, search } = await setup()
  add('s', [{ text: 'unrelated' }])
  const result = run('alpha beta')
  expect(search).toHaveBeenCalledTimes(1)
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: [], counts: { total: 1, terms: [0, 0] } })
  expect(result.messages).toEqual([])
})

it('放宽词的命中全在当前上下文时不退回常见词再查', async () => {
  const { add, run, search } = await setup()
  add('cur', [{ text: 'rare' }])
  add('s', Array.from({ length: 5 }, () => ({ text: 'common' })))
  const result = run('common rare', [1])
  expect(result.relaxation).toMatchObject({ terms: ['rare'], commonTerms: ['common'] })
  expect(result.messages).toEqual([])
  expect(search).toHaveBeenCalledTimes(2)
})

it('放宽查询排除当前上下文，相同序号的其他会话仍可返回', async () => {
  const { add, filler, run, search, tokenizer } = await setup()
  filler()
  add('cur', [{ text: 'alpha' }, { text: 'beta' }])
  add('other', [{ text: 'alpha' }])
  const result = run('alpha beta', [1, 2])
  expect(result.messages.map(message => message.sessionId)).toEqual(['other'])
  expect(search.mock.calls[1]![1]).toBe(['alpha', 'beta'].map(term => tokenizer.match(term)!.all).join(' OR '))
  expect(search.mock.calls[1]![2].limit).toBe(300)
  for (const [, , opts] of search.mock.calls) expect(opts.excludeMessages).toEqual({ sessionId: 'cur', seqs: [1, 2] })
})

it('打开工具结果时同档同分仍按新旧排序，不给说话人额外优先', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha', speaker: 'assistant', at: 100 }, { text: 'alpha', speaker: 'tool', at: 300 }, { text: 'alpha', speaker: 'user', at: 200 }])
  expect(run('alpha', [], true).messages.map(message => message.speaker)).toEqual(['tool', 'user', 'assistant'])
})

it('比较函数的同档规则只用候选数据，不使用存档行号', () => {
  const base = { sessionId: 'a', seq: 1, tier: 'partial' as const, score: -1, at: 100, matchedTermCount: 2 }
  const compare = ranking.compareDialogueMessages
  expect(compare({ ...base, matchedTermCount: 3, score: 0 }, base)).toBeLessThan(0)
  expect(compare({ ...base, tier: 'all', matchedTermCount: 1 }, base)).toBeLessThan(0)
  expect(compare({ ...base, tier: 'substring', score: -2 }, { ...base, tier: 'substring', matchedTermCount: 3 })).toBeLessThan(0)
  expect(compare({ ...base, at: undefined }, base)).toBeGreaterThan(0)
  expect(compare({ ...base, at: undefined, seq: 2 }, { ...base, at: undefined })).toBeLessThan(0)
})

it.each(['总数', '逐词计数', '放宽查询', '全中查询', '整条消息'] as const)('%s 的 SQLite 读取抛错时走原话失败路径，不当成零命中', async stage => {
  const { add, filler, run } = await setup()
  filler()
  add('s', [{ text: 'alpha' }, { text: 'beta' }])
  let searches = 0
  let didInject = false
  probe.beforeExecute = ({ sql }) => {
    if (sql.includes('bm25(')) searches++
    const matches = stage === '总数' ? sql.startsWith('SELECT COUNT') && sql.includes('AS total')
      : stage === '逐词计数' ? sql.startsWith('SELECT COUNT') && sql.includes('segments_fts')
        : stage === '放宽查询' ? sql.includes('bm25(') && searches === 2
          : stage === '全中查询' ? sql.includes('bm25(') && searches === 1
            : sql.startsWith('SELECT session_id, turn_seq, seq, segment, at, speaker, CAST(text AS BLOB)')
    if (matches) { didInject = true; throw new Error('存档读取失败') }
  }
  const result = await runPath('dialogue', async () => run('alpha beta absentword'), 2000, () => 0)
  expect(didInject).toBe(true)
  expect(result).toEqual({ ok: false, name: 'dialogue' })
})

it('全中查询保留三百段候选，超过六十段的命中仍可返回', async () => {
  const { add, run, search } = await setup()
  add('s', Array.from({ length: 305 }, () => ({ text: 'alpha beta' })))
  const result = run('alpha beta')
  expect(result.messages).toHaveLength(300)
  expect(search.mock.results[0]!.value).toHaveLength(300)
  expect(search).toHaveBeenCalledTimes(1)
  expect(search.mock.calls[0]![2].limit).toBe(300)
})

it.each(['同一段', '不同段'])('两个词在长回答的%s时，消息命中项数让它进入候选并排在单词消息前', async placement => {
  const { add, filler, tokenizer, gen, sessions, run, search } = await setup()
  filler(1500)
  add('rare', Array.from({ length: 305 }, () => ({ text: 'qzrareident' })))
  for (const word of ['qztgtone', 'qztgttwo']) add(word, Array.from({ length: 100 }, () => ({ text: word })))
  const padding = 'padding '.repeat(150)
  const text = placement === '同一段' ? `qztgtone qztgttwo ${padding}\n\n${padding}` : `qztgtone ${padding}\n\n${padding}\n\nqztgttwo ${padding}`
  const parts = splitIntoSegments(text)
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.some(part => part.includes('qztgtone') && part.includes('qztgttwo'))).toBe(placement === '同一段')
  add('answer', parts.map((text, segment) => ({ text, seq: 1, turnSeq: 0, segment, speaker: 'assistant' })))
  const query = 'qzrareident qztgtone qztgttwo'
  const plain = db.search(gen, tokenizer.match(query)!.any, { sessionIds: sessions, speakers: ['user', 'assistant'], limit: 300, weights: DIALOGUE_BM25_WEIGHTS })
  expect(plain).toHaveLength(300)
  expect(plain.some(hit => hit.sessionId === 'answer')).toBe(false)
  search.mockClear()
  const result = run(query)
  expect(search).toHaveBeenCalledTimes(2)
  expect(search.mock.results[1]!.value[0].sessionId).toBe('answer')
  expect(result.messages[0]!.sessionId).toBe('answer')
  expect(result.messages[0]!.segments.map(segment => segment.segment).toSorted((a, b) => a - b)).toEqual(parts.flatMap((part, i) => /qztgtone|qztgttwo/.test(part) ? [i] : []))
  expect(result.relaxation.isLimited).toBe(true)
})

it.each([8, 9])('保留 %s 项时按八项边界决定是否使用消息命中项数排序', async n => {
  const { add, filler, run, search, tokenizer } = await setup()
  filler(100)
  const terms = Array.from({ length: n }, (_, i) => `word${String.fromCharCode(97 + i)}`)
  add('s', terms.map(text => ({ text })))
  const { statements } = probe.record(() => run(terms.join(' ')))
  expect(search).toHaveBeenCalledTimes(2)
  expect(search.mock.calls[1]![2].coverage).toEqual(n <= 8 ? terms.map(term => tokenizer.match(term)!.all) : undefined)
  const ranked = statements.filter(row => row.sql.includes('bm25('))
  expect(ranked[0]!.sql).not.toContain('OVER w')
  expect(ranked[1]!.sql.includes('OVER w')).toBe(n <= 8)
})

it('命中项数相同时，标识符不靠重复短语计分排到分数更好的消息前', async () => {
  const { add, filler, run, tokenizer, gen, sessions } = await setup()
  filler(20)
  // 固定段长让另一项的分数落在标识符去重前后的分数之间，排序才由去重决定。
  add('identifier', [{ text: `retry_delay_ms ${'padding '.repeat(40)}` }])
  add('answer', [{ text: '退避 padding padding padding' }])
  const result = run('retry_delay_ms 退避')
  expect(result.relaxation.isRelaxed).toBe(true)
  expect(result.messages.map(message => message.sessionId)).toEqual(['answer', 'identifier'])
  expect(result.messages.map(message => message.matchedTermCount)).toEqual([1, 1])
  const columns = tokenizer.degraded ? ['b'] : ['w', 'b']
  const score = (phrases: string[]) => db.search(gen, columns.flatMap(column => phrases.map(phrase => `${column} : "${phrase}"`)).join(' OR '), { sessionIds: sessions, limit: 10, weights: DIALOGUE_BM25_WEIGHTS })[0]!.score
  const identifierScore = score(['retry delay ms', 'retrydelayms'])
  const duplicatedScore = score(['retry delay ms', 'retrydelayms', 'retry_delay_ms'])
  expect(result.messages[1]!.score).toBe(identifierScore)
  expect(result.messages[0]!.score).toBeLessThan(identifierScore)
  expect(result.messages[0]!.score).toBeGreaterThan(duplicatedScore)
})

const DIALOGUE_TIER_ORDER: Record<SearchTier, number> = { all: 0, substring: 1, partial: 2 }
const compare = (a: { tier: SearchTier; score: number }, b: { tier: SearchTier; score: number }) => DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier] || a.score - b.score

// 保留独立参照，防止分档优化改变列语义、短语边界或同分顺序。
const phraseIn = (column: string, phrase: string) => ` ${words(column).join(' ')} `.includes(` ${words(phrase).join(' ')} `)

/** 查询词来自实际 FTS 表达式，保留分词器的停用词与降级口径。 */
function dialogueTerms(query: string, tokenizer: DialogueTokenizer): string[] {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
}
// 与 dialogueTerms 按同样的 AND 边界切组，保留短语所属列，避免把二元组短语当作整词命中。
function dialogueTermForms(query: string, tokenizer: DialogueTokenizer) {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group =>
    [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => ({ column: match[1]!, phrase: match[2]! })))
}

/** 给一组原文段分档；库命中用 bm25，同档的独立段用覆盖词数及短段优先。 */
function referenceRankSegments<T extends { text: string }>(segments: readonly T[], query: string, tokenizer: DialogueTokenizer): Array<{ segment: T; tier: SearchTier; matched: string[] }> {
  const terms = dialogueTerms(query, tokenizer)
  const groups = dialogueTermForms(query, tokenizer)
  return segments.map(segment => {
    const columns = tokenizer.columns(segment.text)
    // 单字组只有 c 列一项，它在 w 列里单独成词同样算整词命中；b 列的二元组短语不拿来比 w 列
    const whole = groups.map(forms => forms.some(({ column, phrase }) => column !== 'b' && phraseIn(columns.w, phrase)))
    const present = groups.map((forms, i) => whole[i] || forms.some(({ column, phrase }) => (column === 'b' && phraseIn(columns.b, phrase)) || (column === 'c' && words(phrase).length === 1 && [...phrase].length === 1 && phraseIn(columns.c, phrase))))
    const tier: SearchTier = terms.length > 0 && present.every(Boolean) ? (tokenizer.degraded || whole.every(Boolean) ? 'all' : 'substring') : 'partial'
    const matched = terms.filter((_, i) => present[i])
    const score = 'score' in segment && typeof segment.score === 'number' ? segment.score : -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort(compare).map(({ score: _score, ...row }) => row)
}


it.each([{ degraded: false, scored: false }, { degraded: false, scored: true }, { degraded: true, scored: false }, { degraded: true, scored: true }])('种子 5205 的 64 段和 40 条一至二十项查询分档逐项相同（降级 $degraded，库分数 $scored）', async ({ degraded, scored }) => {
  const vocabulary = ['alpha', 'beta', 'gamma', '写锁', '抄写锁定', '限流', '部署', '并发', '检索', '回忆', '长文本', '单', '字', 'retry_delay_ms', 'fooBar.baz', 'a.b', 'foo_q́bar', 'café_name', 'ＡＬＰＨＡ', '全角１２', 'q́bar', 'résumé', 'delta', 'absentword']
  let seed = 5205
  const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
  const segments = Array.from({ length: 64 }, (_, id) => ({ id, text: Array.from({ length: 1 + next(id % 4 === 0 ? 80 : 8) }, () => vocabulary[next(vocabulary.length)]!).join(' ') }))
  const queries = Array.from({ length: 40 }, (_, i) => Array.from({ length: i % 20 + 1 }, () => vocabulary[next(vocabulary.length)]!).join(' '))
  const rows = scored ? segments.map(segment => ({ ...segment, score: -(segment.id % 5) })) : segments
  try {
    resetJieba(degraded ? { async importJieba() { throw new Error('词典不可用') }, readMainDictionary() { return Buffer.from('') } } : undefined)
    const tokenizer = await dialogueTokenizer({ log: LOG })
    expect(tokenizer.degraded).toBe(degraded)
    for (const query of queries) {
      const expected = referenceRankSegments(rows, query, tokenizer)
      expect(ranking.rankSegments(rows, query, tokenizer), `${degraded}:${query}`).toEqual(expected)
      const ranker = ranking.createSegmentRanker(query, tokenizer)
      for (const batch of [rows.slice(0, 32), rows.slice(32)]) {
        expect(ranker.rank(batch)).toEqual(referenceRankSegments(batch, query, tokenizer))
      }
    }
  } finally { resetJieba() }
})

it('两次读取之间消息重收且原候选段全消失时，补读段不能单独引入消息', async () => {
  const { tokenizer, gen, sessions, add, filler, search } = await setup()
  filler()
  add('answer', [{ text: 'alpha', seq: 1, segment: 1 }])
  const result = queryAndRank('alpha beta', tokenizer, db, gen, sessions, false, undefined, hit => {
    db.removeSession('answer')
    add('answer', [{ text: 'beta', seq: 1, segment: 0 }])
    return db.segmentsOf(gen, hit.sessionId, hit.seq, hit.seq)
  })
  expect(search.mock.results[1]!.value).toMatchObject([{ sessionId: 'answer', seq: 1, segment: 1, text: 'alpha' }])
  expect(db.segmentsOf(gen, 'answer', 1, 1).map(row => [row.segment, row.text])).toEqual([[0, 'beta']])
  expect(result.messages).toEqual([])
})
