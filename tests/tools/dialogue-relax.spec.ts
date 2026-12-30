import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer, words } from '../../src/search/dialogue-tokenizer.ts'
import { createContextFilter, DIALOGUE_CANDIDATE_LIMIT, DIALOGUE_EVIDENCE_MAX_TOKENS } from '../../src/tools/dialogue-search.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { secondConnection } from '../helpers/second-connection.ts'
import { indexBatch, findKeywords } from '../helpers/dialogue-batch.ts'
import { sqliteProbe, type SqliteProbe } from '../helpers/sqlite-probe.ts'
import { splitIntoSegments } from '../../src/search/segments.ts'
import { runPath } from '../../src/tools/dialogue-search.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { SearchTier } from '../../src/search/ranking.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import * as ranking from '../../src/search/dialogue-rank.ts'
import { readsOf } from '../helpers/session-reads.ts'

const LOG = { info() {}, warn() {}, error() {} }
let dir: string
let db: DialogueRecordStore
let index: DialogueKeywordStore
let probe: SqliteProbe
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-relax-'))
  probe = sqliteProbe()
  index = new DialogueKeywordStore(dir, 1)
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => probe.module })
})
afterEach(async () => { index.close(); db.close(); await rm(dir, { recursive: true, force: true }) })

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
    const segments = rows.map((row, i) => ({ seq: i + 1, turnSeq: i * 10, segment: 0, speaker: 'user', ...row }))
    const batch = { gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 10000, segments,
      turns: [...new Set(segments.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })),
    }
    expect(db.commitBatch(batch)).toBe(true)
    indexBatch(index, batch)
  }
  const filler = (n = 20) => add('filler', Array.from({ length: n }, () => ({ text: 'unrelated' })))
  const run = (query: string, nodes: number[] = [], includeTools = false, allowed = sessions) => {
    const filter = createContextFilter({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 10000, ...readsOf({ surface: { nodes } }) } })
    return findKeywords(index, db, gen, tokenizer, query, allowed, includeTools, filter)
  }
  return { tokenizer, gen, add, filler, run }
}
const keys = (rows: Array<{ sessionId: string; seq: number; segment: number }>) => rows.map(row => `${row.sessionId}:${row.seq}:${row.segment}`)
const refs = (rows: ReadonlyArray<{ sessionId: string; seq: number }>) => rows.map(row => `${row.sessionId}:${row.seq}`)

describe('首轮补位', () => {
  it('有全中时补进只含部分词的消息，接在全中后面，全中那批按分数排序', async () => {
    const { add, filler, run } = await setup()
    filler()
    add('all', [{ text: 'alpha beta' }, { text: `alpha beta ${'padding '.repeat(50)}` }])
    add('part', [{ text: 'alpha' }, { text: 'beta gamma' }])
    const filled = await run('alpha beta')
    expect(refs(filled.messages.slice(0, 2))).toEqual(['all:1', 'all:2'])
    expect(filled.messages.slice(0, 2).map(m => m.tier)).toEqual(['all', 'all'])
    expect(refs(filled.messages.slice(2)).toSorted()).toEqual(['part:1', 'part:2'])
    expect(filled.messages.slice(2).map(message => message.tier)).toEqual(['partial', 'partial'])
    expect(filled.fillCount).toBe(2)
  })

  it.each(['alpha beta absentword', 'absentword'])('没有全中时（%s）放宽命中不算补位', async query => {
    const { add, filler, run } = await setup()
    filler()
    add('part', [{ text: 'alpha' }, { text: 'beta' }])
    const filled = await run(query)
    expect(filled.fillCount).toBe(0)
    expect(filled.relaxation.isRelaxed).toBe(query !== 'absentword')
    expect(refs(filled.messages).sort()).toEqual(query === 'absentword' ? [] : ['part:1', 'part:2'])
  })

  it('常见词照放宽的做法剔掉：只含常见词的消息不补进来，只补命中保留项的消息', async () => {
    const { add, run } = await setup()
    add('common', Array.from({ length: 5 }, () => ({ text: 'common' })))
    add('all', [{ text: 'common alpha beta' }])
    add('part', [{ text: 'alpha' }])
    const result = await run('common alpha beta')
    expect(refs(result.messages)).toEqual(['all:1', 'part:1'])
    expect(result.messages[1]).toMatchObject({ tier: 'partial', matched: ['alpha'], matchedTermCount: 1 })
  })

  it('放宽查询也查到全中消息：补进来的去掉重复，每条消息只出现一次', async () => {
    const { add, filler, run } = await setup()
    filler()
    add('all', [{ text: 'alpha beta' }, { text: 'alpha beta again' }])
    add('part', [{ text: 'alpha' }])
    const result = await run('alpha beta')
    expect(refs(result.messages).slice(0, 2).toSorted()).toEqual(['all:1', 'all:2'])
    expect(refs(result.messages).slice(2)).toEqual(['part:1'])
    expect(result.fillCount).toBe(1)
  })

  it('全中那批只有仅子串档时同样补位，首条仍是子串档', async () => {
    const { add, filler, run } = await setup()
    filler()
    add('all', [{ text: '抄写锁定 alpha' }])
    add('part', [{ text: 'alpha' }])
    const result = await run('写锁 alpha')
    expect(result.messages.map(message => [message.sessionId, message.tier])).toEqual([['all', 'substring'], ['part', 'partial']])
  })

  it('补位不触发放宽，查询和全中档位不变，各词仍给出条数', async () => {
    const { add, filler, run } = await setup()
    filler()
    add('all', [{ text: 'alpha beta' }])
    add('part', [{ text: 'alpha' }])
    const result = await run('alpha beta')
    expect(result.relaxation).toEqual({ isRelaxed: false, terms: [], commonTerms: [],
      counts: { total: 22, terms: [2, 1], upperBounds: [false, false] }, isLimited: false, partialMessages: 0 })
    expect(result.query).toBe('alpha beta')
    expect(result.messages.map(m => m.tier)).toEqual(['all', 'partial'])
  })

  it('补位消息按保留项给段排序，全中消息按全部检索项排序', async () => {
    const { add, run } = await setup()
    add('common', Array.from({ length: 5 }, () => ({ text: 'common' })))
    // 全中消息：第 1 段含两项（一项是常见词），第 0 段只含一项保留项；按全部检索项排第 1 段在前
    add('all', [{ text: 'alpha ', seq: 1, turnSeq: 0 }, { text: 'common beta', seq: 1, turnSeq: 0, segment: 1 }])
    // 补位消息：第 0 段只含常见词，第 1 段含保留项；按保留项排第 1 段在前
    add('part', [{ text: 'common ', seq: 1, turnSeq: 0 }, { text: 'alpha', seq: 1, turnSeq: 0, segment: 1 }])
    const result = await run('common alpha beta')
    expect(refs(result.messages)).toEqual(['all:1', 'part:1'])
    expect(result.messages.map(message => message.segments.map(segment => segment.segment))).toEqual([[1, 0], [1, 0]])
  })

  it('全中那批到了候选上限时不再补位，仍给出各词条数', async () => {
    const { add, filler, run } = await setup()
    // 填充消息够多，alpha、beta 都不到三成，不会因常见词被剔除。
    filler(1100)
    add('all', Array.from({ length: DIALOGUE_CANDIDATE_LIMIT }, (_, i) => ({ text: `alpha beta ${i}` })))
    add('part', [{ text: 'alpha' }])
    const filled = await run('alpha beta')
    expect(filled.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
    expect(filled.messages.every(m => m.tier === 'all' && m.sessionId === 'all')).toBe(true)
    expect(filled.fillCount).toBe(0)
    expect(filled.relaxation.counts?.terms).toEqual([DIALOGUE_CANDIDATE_LIMIT + 1, DIALOGUE_CANDIDATE_LIMIT])
  })

  it('全中那批比候选上限少一条时照旧补位', async () => {
    const { add, filler, run } = await setup()
    filler(1100)
    add('all', Array.from({ length: DIALOGUE_CANDIDATE_LIMIT - 1 }, (_, i) => ({ text: `alpha beta ${i}` })))
    add('part', [{ text: 'alpha' }])
    const filled = await run('alpha beta')
    expect(refs(filled.messages.slice(DIALOGUE_CANDIDATE_LIMIT - 1))).toEqual(['part:1'])
    expect(filled.fillCount).toBe(1)
  })

  it('两批共用挑段的文字量上限，全中那批先用：用完后补位消息给第 0 段、不丢', async () => {
    const { add, filler, run } = await setup()
    filler(100)
    const text = 'alpha beta ' + '汉'.repeat(4500)
    const n = Math.ceil(DIALOGUE_EVIDENCE_MAX_TOKENS / estimateTokens(text))
    add('all', Array.from({ length: n }, () => ({ text })))
    add('part', [{ text: 'gamma ', seq: 1, turnSeq: 0 }, { text: 'alpha', seq: 1, turnSeq: 0, segment: 1 }])
    const picked = (result: Awaited<ReturnType<typeof run>>) => result.messages.at(-1)!.segments.map(s => [s.segment, s.matched])
    expect(picked(await run('alpha beta', [], false, ['part', 'filler']))).toEqual([[1, ['alpha']]])
    const exhausted = await run('alpha beta')
    expect(exhausted.messages).toHaveLength(n + 1)
    expect(exhausted.messages.slice(0, n).every(m => m.segments[0]!.matched.length === 2)).toBe(true)
    expect(exhausted.messages.at(-1)!.sessionId).toBe('part')
    expect(picked(exhausted)).toEqual([[0, []]])
  })
})

it.each(['alpha beta', '写锁 alpha', 'alpha'])('查询 %s 全词命中时仍给出每项的条数', async query => {
  const { add, run } = await setup()
  add('all', [{ text: 'alpha beta 抄写锁定' }])
  const result = await run(query)
  expect(result.messages).toHaveLength(1)
  expect(result.relaxation.isRelaxed).toBe(false)
  expect(result.relaxation.counts?.terms).toEqual(query === 'alpha' ? [1] : [1, 1])
})

it('总数单独统计，各检索项跨段重复命中只计一条', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha ', seq: 1, segment: 0 }, { text: 'alpha beta', seq: 1, segment: 1 }, { text: 'beta', speaker: 'tool' }])
  expect((await run('alpha beta absentword')).relaxation.counts).toMatchObject({ total: 1, terms: [1, 1, 0] })
  expect((await run('alpha', [], false, ['absent'])).relaxation.counts).toMatchObject({ total: 0, terms: [0] })
})

it('全词只有一条消息也不放宽，五条缺词消息只参与补位', async () => {
  const { add, run } = await setup()
  add('all', [{ text: 'alpha beta' }])
  add('partial', Array.from({ length: 5 }, (_, i) => ({ text: i % 2 ? 'alpha' : 'beta' })))
  const result = await run('alpha beta')
  expect(result.messages.map(message => message.sessionId)).toEqual(['all', 'partial', 'partial'])
  expect(result.fillCount).toBe(2)
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it('全词结果都是子串档时仍不放宽', async () => {
  const { add, run } = await setup()
  add('all', [{ text: '抄写锁定 alpha' }])
  add('partial', [{ text: 'alpha' }])
  const result = await run('写锁 alpha')
  expect(result.messages.map(message => message.tier)).toEqual(['substring'])
  expect(result.fillCount).toBe(0)
  expect(result.relaxation).toMatchObject({ isRelaxed: false })
})

it.each([['alpha beta', true], ['absentword', false]] as const)('全词零命中时查询 %s 按检索项个数决定是否放宽', async (query, isRelaxed) => {
  const { add, run } = await setup()
  add('one', [{ text: 'alpha' }])
  const result = await run(query)
  expect(result.relaxation).toMatchObject({ isRelaxed })
  expect(result.messages.flatMap(message => message.segments.map(segment => segment.text))).toEqual(isRelaxed ? ['alpha'] : [])
})

it('同消息两段整词含全部检索项：全中查询找到它、不放宽，缺词消息只补位', async () => {
  const { add, filler, run } = await setup()
  filler()
  add('split', [{ text: 'alpha ', seq: 1, turnSeq: 0 }, { text: 'beta', seq: 1, turnSeq: 0, segment: 1 }])
  add('partial', [{ text: 'alpha alpha alpha' }])
  const result = await run('alpha beta')
  expect(result.relaxation.isRelaxed).toBe(false)
  expect(result.messages.map(message => message.sessionId)).toEqual(['split', 'partial'])
  expect(result.messages[0]).toMatchObject({ tier: 'all', sessionId: 'split', matched: ['alpha', 'beta'], matchedTermCount: 2 })
  expect(result.messages[0]!.segments.toSorted((a, b) => a.segment - b.segment).map(segment => segment.matched)).toEqual([['alpha'], ['beta']])
})

it('缺少被剔掉的常见词时，即使保留词全在也不算凑齐', async () => {
  const { add, run } = await setup()
  add('common', Array.from({ length: 5 }, () => ({ text: 'common' })))
  add('answer', [{ text: 'alpha beta' }])
  const result = await run('common alpha beta')
  expect(result.relaxation).toMatchObject({ terms: ['alpha', 'beta'], commonTerms: ['common'] })
  expect(result.messages[0]).toMatchObject({ tier: 'partial', matched: ['alpha', 'beta'], matchedTermCount: 2 })
})

it('三百多段的消息在候选池里只占一条，命中项按整条消息算', async () => {
  const { add, filler, run } = await setup()
  filler(1000)
  add('answer', [...Array.from({ length: 300 }, (_, segment) => ({ text: 'alpha ', seq: 1, turnSeq: 0, segment })), { text: `beta ${'padding '.repeat(100)}`, seq: 1, turnSeq: 0, segment: 300 }])
  const result = await run('alpha beta')
  expect(result.messages).toHaveLength(1)
  expect(result.messages[0]).toMatchObject({ tier: 'all', sessionId: 'answer', matched: ['alpha', 'beta'], matchedTermCount: 2, segmentCount: 301 })
  expect(result.relaxation).toMatchObject({ isRelaxed: false, isLimited: false })
})

it('缺词档先比命中词数，三个词排在分数更高的两个词前', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('three', [{ text: `alpha beta gamma ${'padding '.repeat(100)}` }])
  add('two', [{ text: 'alpha beta' }])
  const result = await run('alpha beta gamma absentword')
  expect(result.messages.map(message => message.sessionId)).toEqual(['three', 'two'])
  expect(result.messages[0]!.score).toBeLessThan(result.messages[1]!.score)
  expect(result.messages.map(message => message.matchedTermCount)).toEqual([3, 2])
})

it('放宽时同一段只保留一次，分数是各命中项的分数之和', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('answer', [{ text: 'alpha beta' }, { text: 'alpha' }, { text: 'alpha' }])
  const result = await run('alpha beta absentword')
  expect(keys(result.messages.flatMap(message => message.segments)).toSorted()).toEqual(['answer:1:0', 'answer:2:0', 'answer:3:0'])
  const alpha = (await run('alpha')).messages.find(m => m.seq === 1)!
  const beta = (await run('beta')).messages[0]!
  expect(alpha.score).not.toBe(beta.score)
  expect(result.messages[0]!.score).toBeCloseTo(alpha.score + beta.score, 10)
})

it('组合重音按规整后的正文匹配，段标出全部三项，整词判断仍按原文', async () => {
  const { add, filler, run, tokenizer } = await setup()
  filler(10)
  add('common', Array.from({ length: 6 }, () => ({ text: 'common' })))
  // 超长词不展开标识符写法，整词匹配仍把重音两侧视为两个词。
  const term = `${'a'.repeat(64)}q́bar`
  add('answer', [{ text: `${'a'.repeat(64)}qbar alpha common` }])
  const query = `${term} alpha common`
  const result = await run(query)
  expect(ranking.rankSegments([{ text: `${'a'.repeat(64)}qbar alpha common` }], query, tokenizer).map(row => row.tier)).toEqual(['partial'])
  expect(result.relaxation).toMatchObject({ isRelaxed: false, commonTerms: [] })
  expect(result.messages).toHaveLength(1)
  expect(result.messages[0]).toMatchObject({ tier: 'substring', matched: [term, 'alpha', 'common'], matchedTermCount: 3 })
  expect(keys(result.messages.flatMap(message => message.segments))).toEqual(['answer:1:0'])
  expect(result.messages[0]!.segments[0]!.matched).toEqual([term, 'alpha', 'common'])
})

it('同档同分按时刻从新到旧排，同一时刻按入库顺序倒排', async () => {
  const { add, run } = await setup()
  add('z', [{ text: 'alpha', at: 100 }, { text: 'alpha', at: 200 }, { text: 'alpha' }])
  add('a', [{ text: 'alpha', seq: 5, at: 100 }, { text: 'alpha', seq: 4, at: 100 }, { text: 'alpha', seq: 6 }])
  const expected = ['z:2', 'a:4', 'a:5', 'z:1', 'a:6', 'z:3']
  const result = await run('alpha')
  expect(result.messages.map(({ sessionId, seq }) => `${sessionId}:${seq}`)).toEqual(expected)
})

it('同档先比分数再比时间：分数好的旧消息排在分数差的新消息前', async () => {
  const { add, filler, run } = await setup()
  filler()
  add('s', [{ text: 'alpha', at: 100 }, { text: `alpha ${'padding '.repeat(200)}`, at: 200 }])
  const result = await run('alpha')
  expect(result.messages.map(({ seq, tier }) => [seq, tier])).toEqual([[1, 'all'], [2, 'all']])
  expect(result.messages[0]!.score).toBeGreaterThan(result.messages[1]!.score)
})

it('同轮的两条消息分别排序，命中项不跨消息累加', async () => {
  const { add, filler, run } = await setup()
  filler(30)
  add('s', [{ text: 'alpha', seq: 1, turnSeq: 0 }, { text: 'alpha beta', seq: 2, turnSeq: 0 }])
  const result = await run('alpha beta absentword')
  expect(result.messages.map(({ seq, turnSeq, matchedTermCount }) => [seq, turnSeq, matchedTermCount])).toEqual([[2, 0, 2], [1, 0, 1]])
})

it('计数按消息去重、按会话和说话人限定，但不扣当前上下文的消息', async () => {
  const { add, run } = await setup()
  add('cur', [{ text: 'alpha ', seq: 1, segment: 0 }, { text: 'alpha', seq: 1, segment: 1 }, { text: 'beta', speaker: 'tool' }])
  add('other', [{ text: 'beta' }])
  add('forbidden', [{ text: 'alpha beta' }])
  const result = await run('alpha beta', [1], false, ['cur', 'other'])
  expect(result.relaxation).toMatchObject({ counts: { total: 2, terms: [1, 1] } })
  expect(result.messages.map(message => message.sessionId)).toEqual(['other'])
  expect((await run('alpha beta', [1], true, ['cur', 'other'])).relaxation).toMatchObject({ counts: { total: 3, terms: [1, 2] } })
})

it('条数正好等于百分之三十门槛的词剔除，重复查询词只计一次', async () => {
  const { add, run } = await setup()
  add('s', [...Array.from({ length: 3 }, () => ({ text: 'common' })), { text: 'rare' }, ...Array.from({ length: 6 }, () => ({ text: 'unrelated' }))])
  expect((await run('common rare common')).relaxation).toMatchObject({ terms: ['rare'], commonTerms: ['common'], counts: { total: 10, terms: [3, 1] } })
})

it('小库门槛至少两条，出现一次的词仍用于放宽', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha' }, { text: 'beta' }])
  expect((await run('alpha beta')).relaxation).toMatchObject({ terms: ['alpha', 'beta'], commonTerms: [], counts: { total: 2, terms: [1, 1] } })
})

it.each([
  [['alpha', 'alpha', 'alpha', 'beta', 'beta'], 'alpha beta', 'beta'],
  [['alpha', 'alpha', 'beta', 'beta'], 'beta alpha', 'beta'],
] as const)('常见词剔光时加回条数最少的一项，并列按查询先后：%s', async (texts, query, kept) => {
  const { add, run } = await setup()
  add('s', texts.map(text => ({ text })))
  const result = await run(query)
  expect(result.relaxation?.terms).toEqual([kept])
  expect(result.relaxation?.commonTerms).toEqual(['alpha'])
})

it('零次词不参与放宽，剩一个检索项仍能查到', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha' }])
  const result = await run('alpha absentword')
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: ['alpha'], counts: { total: 1, terms: [1, 0] } })
  expect(result.messages).toHaveLength(1)
})

it('所有检索项都零次时没有放宽项和候选', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'unrelated' }])
  const result = await run('alpha beta')
  expect(result.relaxation).toMatchObject({ isRelaxed: true, terms: [], counts: { total: 1, terms: [0, 0] } })
  expect(result.messages).toEqual([])
})

it('放宽词的命中全在当前上下文时不退回常见词再查', async () => {
  const { add, run } = await setup()
  add('cur', [{ text: 'rare' }])
  add('s', Array.from({ length: 5 }, () => ({ text: 'common' })))
  const result = await run('common rare', [1])
  expect(result.relaxation).toMatchObject({ terms: ['rare'], commonTerms: ['common'] })
  expect(result.messages).toEqual([])
})

it('放宽查询排除当前上下文，相同序号的其他会话仍可返回', async () => {
  const { add, filler, run } = await setup()
  filler()
  add('cur', [{ text: 'alpha' }, { text: 'beta' }])
  add('other', [{ text: 'alpha' }])
  const result = await run('alpha beta', [1, 2])
  expect(result.messages.map(message => message.sessionId)).toEqual(['other'])
  expect(result.excludedInContext).toBe(2)
})

it('打开工具结果时同档同分仍按新旧排序，不给说话人额外优先', async () => {
  const { add, run } = await setup()
  add('s', [{ text: 'alpha', speaker: 'assistant', at: 100 }, { text: 'alpha', speaker: 'tool', at: 300 }, { text: 'alpha', speaker: 'user', at: 200 }])
  expect((await run('alpha', [], true)).messages.map(message => message.speaker)).toEqual(['tool', 'user', 'assistant'])
})

it.each(['总数', '逐词倒排', '候选身份', '整条消息'] as const)('%s 的 SQLite 读取抛错时走原话失败路径，不当成零命中', async stage => {
  const { add, filler, run } = await setup()
  filler()
  add('s', [{ text: 'alpha' }, { text: 'beta' }])
  let didInject = false
  if (stage === '整条消息') {
    probe.beforeExecute = ({ reads }) => {
      if (reads.has('segments.text')) { didInject = true; throw new Error('存档读取失败') }
    }
  } else {
    const raw = secondConnection(join(dir, 'dialogue-keywords-v1-g1.sqlite'))
    try {
      raw.exec(stage === '总数' ? 'ALTER TABLE sessions DROP COLUMN user_count'
        : stage === '逐词倒排' ? 'DROP TABLE grams' : 'ALTER TABLE messages DROP COLUMN length')
      didInject = true
    } finally { raw.close() }
  }
  const result = await runPath('dialogue', async () => run('alpha beta absentword'), 2000, () => 0)
  expect(didInject).toBe(true)
  expect(result).toEqual({ ok: false, name: 'dialogue', timedOut: false })
})

it('全中查询保留到候选上限，超过六十段的命中仍可返回', async () => {
  const { add, run } = await setup()
  add('s', Array.from({ length: 305 }, () => ({ text: 'alpha beta' })))
  const result = await run('alpha beta')
  expect(result.messages).toHaveLength(DIALOGUE_CANDIDATE_LIMIT)
})

it.each(['同一段', '不同段'])('两个词在长回答的%s时，消息命中项数让它进入候选并排在单词消息前', async placement => {
  const { add, filler, run } = await setup()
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
  const result = await run(query)
  expect(result.messages[0]!.sessionId).toBe('answer')
  expect(result.messages[0]!.segments.map(segment => segment.segment).toSorted((a, b) => a - b)).toEqual(parts.flatMap((part, i) => /qztgtone|qztgttwo/.test(part) ? [i] : []))
  expect(result.relaxation.isLimited).toBe(true)
})

it.each([8, 9])('保留 %s 项时按八项边界决定是否使用消息命中项数排序', async n => {
  const { add, filler, run } = await setup()
  filler(100)
  const terms = Array.from({ length: n }, (_, i) => `word${String.fromCharCode(97 + i)}`)
  add('s', terms.map(text => ({ text })))
  add('pair', [{ text: terms.slice(0, 2).join(' ') + ' padding'.repeat(200) }])
  const found = await run(terms.join(' '))
  expect(found.relaxation.terms).toEqual(terms)
  const pair = found.messages.find(m => m.sessionId === 'pair')!
  expect(pair.matchedTermCount).toBe(2)
  expect(pair.score).toBeLessThan(found.messages.find(m => m.sessionId === 's')!.score)
  expect(found.messages[0]!.sessionId).toBe(n <= 8 ? 'pair' : 's')
})

it('命中项数相同时，标识符不靠重复短语计分排到分数更好的消息前', async () => {
  const { add, filler, run } = await setup()
  filler(20)
  // 固定段长让另一项的分数落在标识符去重前后的分数之间，排序才由去重决定。
  add('identifier', [{ text: `retry_delay_ms ${'padding '.repeat(40)}` }])
  add('answer', [{ text: '退避 padding padding padding' }])
  const result = await run('retry_delay_ms 退避')
  expect(result.relaxation.isRelaxed).toBe(true)
  expect(result.messages.map(message => message.sessionId)).toEqual(['answer', 'identifier'])
  expect(result.messages.map(message => message.matchedTermCount)).toEqual([1, 1])
  expect(result.messages[1]!.score).toBeCloseTo((await run('retry_delay_ms')).messages[0]!.score, 10)
  expect(result.messages[0]!.score).toBeGreaterThan(result.messages[1]!.score)
})

const DIALOGUE_TIER_ORDER: Record<SearchTier, number> = { all: 0, substring: 1, partial: 2 }
const compare = (a: { tier: SearchTier; score: number }, b: { tier: SearchTier; score: number }) => DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier] || a.score - b.score

// 保留独立参照，防止分档优化改变列语义、短语边界或同分顺序。
const padded = (text: string) => ` ${words(text).join(' ')} `
type ReferenceColumns = { w: string; b: string; c: string }
/** 一段文字的三列各归一一次，供同一段在多条查询、多个批次里复用。 */
function referenceColumns(text: string, tokenizer: DialogueTokenizer): ReferenceColumns {
  const columns = tokenizer.columns(text)
  return { w: padded(columns.w), b: padded(columns.b), c: padded(columns.c) }
}

/** 查询词来自实际 FTS 表达式，保留分词器的停用词与降级口径。 */
function dialogueTerms(query: string, tokenizer: DialogueTokenizer): string[] {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
}
// 与 dialogueTerms 按同样的 AND 边界切组，保留短语所属列，避免把二元组短语当作整词命中。
function dialogueTermForms(query: string, tokenizer: DialogueTokenizer) {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group =>
    [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => ({ column: match[1]!, phrase: match[2]! })))
}

/** 给一组原文段分档；同档的段按覆盖词数、再按短段优先。columnsOf 给出段的归一列。 */
function referenceRankSegments<T extends { text: string }>(segments: readonly T[], query: string, tokenizer: DialogueTokenizer, columnsOf: (segment: T) => ReferenceColumns): Array<{ segment: T; tier: SearchTier; matched: string[] }> {
  const terms = dialogueTerms(query, tokenizer)
  const groups = dialogueTermForms(query, tokenizer).map(forms => forms.map(({ column, phrase }) => ({ column, needle: padded(phrase), isSingleChar: words(phrase).length === 1 && [...phrase].length === 1 })))
  return segments.map(segment => {
    const columns = columnsOf(segment)
    // 单字组只有 c 列一项，它在 w 列里单独成词同样算整词命中；b 列的二元组短语不拿来比 w 列
    const whole = groups.map(forms => forms.some(({ column, needle }) => column !== 'b' && columns.w.includes(needle)))
    const present = groups.map((forms, i) => whole[i] || forms.some(({ column, needle, isSingleChar }) => (column === 'b' && columns.b.includes(needle)) || (column === 'c' && isSingleChar && columns.c.includes(needle))))
    const tier: SearchTier = terms.length > 0 && present.every(Boolean) ? (tokenizer.degraded || whole.every(Boolean) ? 'all' : 'substring') : 'partial'
    const matched = terms.filter((_, i) => present[i])
    const score = -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort(compare).map(({ score: _score, ...row }) => row)
}


// 种子 5205 的 64 段和 40 条一至二十项查询由同一条随机序列一次生成；拆成每组五条查询只为控制单个用例耗时，不改数据。
const SEEDED = (() => {
  const vocabulary = ['alpha', 'beta', 'gamma', '写锁', '抄写锁定', '限流', '部署', '并发', '检索', '回忆', '长文本', '单', '字', 'retry_delay_ms', 'fooBar.baz', 'a.b', 'foo_q́bar', 'café_name', 'ＡＬＰＨＡ', '全角１２', 'q́bar', 'résumé', 'delta', 'absentword']
  let seed = 5205
  const next = (n: number) => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
  const segments = Array.from({ length: 64 }, (_, id) => ({ id, text: Array.from({ length: 1 + next(id % 4 === 0 ? 80 : 8) }, () => vocabulary[next(vocabulary.length)]!).join(' ') }))
  const queries = Array.from({ length: 40 }, (_, i) => Array.from({ length: i % 20 + 1 }, () => vocabulary[next(vocabulary.length)]!).join(' '))
  return { segments, queries }
})()
const SEEDED_GROUP_SIZE = 5
const seededCases = [false, true].flatMap(degraded => Array.from({ length: SEEDED.queries.length / SEEDED_GROUP_SIZE }, (_, group) => ({ degraded, from: group * SEEDED_GROUP_SIZE + 1, to: (group + 1) * SEEDED_GROUP_SIZE })))

it.each(seededCases)('种子 5205 的 64 段和第 $from 至 $to 条查询分档逐项相同（降级 $degraded）', async ({ degraded, from, to }) => {
  const rows = SEEDED.segments
  try {
    resetJieba(degraded ? { async importJieba() { throw new Error('词典不可用') }, readMainDictionary() { return Buffer.from('') } } : undefined)
    const tokenizer = await dialogueTokenizer({ log: LOG })
    expect(tokenizer.degraded).toBe(degraded)
    const columns = new Map(rows.map(row => [row, referenceColumns(row.text, tokenizer)]))
    const columnsOf = (row: (typeof rows)[number]) => columns.get(row)!
    for (const query of SEEDED.queries.slice(from - 1, to)) {
      const expected = referenceRankSegments(rows, query, tokenizer, columnsOf)
      expect(ranking.rankSegments(rows, query, tokenizer), `${degraded}:${query}`).toEqual(expected)
      const ranker = ranking.createSegmentRanker(query, tokenizer)
      for (const batch of [rows.slice(0, 32), rows.slice(32)]) {
        expect(ranker.rank(batch)).toEqual(referenceRankSegments(batch, query, tokenizer, columnsOf))
      }
    }
  } finally { resetJieba() }
})

it.each([true, false])('取候选后会话移出（重收 %s），旧修订命中不能带出新正文', async recollect => {
  const { add, run, gen } = await setup()
  add('answer', [{ text: 'alpha', seq: 1 }])
  let reads = 0
  probe.beforeExecute = ({ sql }) => {
    // 第一次读修订号给倒排限定范围，第二次在取正文前复核。
    if (!sql.startsWith('SELECT watermark, revision') || ++reads !== 2) return
    db.removeSession('answer')
    if (recollect) {
      index.dropSession('answer')
      add('answer', [{ text: 'beta', seq: 1 }])
    }
  }
  const result = await run('alpha')
  expect(reads).toBeGreaterThanOrEqual(2)
  expect(db.segmentsOf(gen, 'answer', 1, 1).map(row => row.text)).toEqual(recollect ? ['beta'] : [])
  expect(result.messages).toEqual([])
  expect(result.isRereadEmpty).toBe(true)
})
