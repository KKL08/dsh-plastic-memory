import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { onlyVisible, type DialogueCandidateInput, type DialogueContextFilter } from '../../src/search/dialogue-candidates.ts'
import { groupQueryTerms } from '../../src/search/coverage.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { createSegmentRanker, dialogueTerms } from '../../src/search/dialogue-rank.ts'
import { dialogueTokenizer, type DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { createKeywordCandidates } from '../../src/search/keyword-candidates.ts'
import { indexBatch } from '../helpers/dialogue-batch.ts'

const LOG = { info() {}, warn() {}, error() {} }
let tokenizer: DialogueTokenizer
let dir: string
let db: DialogueRecordStore
let gen: number
let index: DialogueKeywordStore

beforeAll(async () => { tokenizer = await dialogueTokenizer({ log: LOG }) })
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-dialogue-candidates-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: 1, intake: 1 }, '', '/sessions')
  if (state.status === 'none') throw new Error('没建成库')
  gen = state.write.gen
  index = new DialogueKeywordStore(dir, gen)
  write('cur', [row(1, 'alpha beta 当前会话旧消息'), row(3, 'alpha beta 还在上下文里')])
  write('other', [row(1, 'alpha beta 都有'), row(3, 'alpha 只有一项'), row(5, 'alpha beta 工具结果', 'tool'), ...Array.from({ length: 12 }, (_, i) => row(7 + 2 * i, '无关内容'))])
  write('hidden', [row(1, 'alpha beta 没放行')])
  db.completeBuild(gen)
})
afterEach(() => { vi.restoreAllMocks(); index.close(); db.close(); rmSync(dir, { recursive: true, force: true }) })

const row = (seq: number, text: string, speaker: DialogueSegmentInput['speaker'] = 'user'): DialogueSegmentInput => ({ seq, segment: 0, turnSeq: seq - 1, speaker, text })
function write(sessionId: string, rows: DialogueSegmentInput[]) {
  const session = db.startSession(gen, sessionId, { cwd: undefined, isSubagent: false })!
  const batch = { gen, sessionId, revision: session.revision, dictionary: '', fromWatermark: session.watermark, watermark: rows.at(-1)!.seq, turns: [], segments: rows }
  expect(db.commitBatch(batch)).toBe(true)
  indexBatch(index, batch)
}
const contextOf = (sessionId: string, seqs?: number[]): DialogueContextFilter => ({
  excludeMessages: seqs === undefined ? undefined : { sessionId, seqs },
  isInContext: message => message.sessionId === sessionId && (seqs === undefined || seqs.includes(message.seq)),
})
const inputOf = (query: string, rest: Partial<DialogueCandidateInput> = {}): DialogueCandidateInput => {
  const evidence = createDialogueEvidence(db).open()
  if (evidence.status === 'none') throw new Error('没有库')
  return { query, sessionIds: ['cur', 'other'], contextFilter: contextOf('cur', [3]), includeTools: false, evidence, ...rest }
}
const provider = (load = async () => tokenizer) => createKeywordCandidates({ store: () => index, tokenizer: load })
async function find(query: string, rest: Partial<DialogueCandidateInput> = {}) {
  const found = await (await provider().prepare())(inputOf(query, rest))
  if ('kind' in found) throw new Error('查询不可用')
  return found
}
const keyOf = (message: { sessionId: string; seq: number }) => `${message.sessionId}#${message.seq}`

it('全中和补位一起交回，每条带着身份、档位、挑好的段和本路分数', async () => {
  const found = await find('alpha beta')
  expect(found).toMatchObject({ relaxation: { isRelaxed: false, counts: { total: 16, terms: [4, 3] } }, query: 'alpha beta', isRereadEmpty: false, isTokenizerDegraded: tokenizer.degraded })
  expect(found.messages.map(m => [keyOf(m), m.tier])).toEqual(expect.arrayContaining([['cur#1', 'all'], ['other#1', 'all'], ['other#3', 'partial']]))
  expect(found.messages).toHaveLength(3)
  expect(found.fillCount).toBe(1)
  expect(found.messages[0]).toMatchObject({ turnSeq: 0, speaker: 'user', matched: ['alpha', 'beta'], matchedTermCount: 2, score: expect.any(Number), segmentCount: 1, segments: [{ matched: ['alpha', 'beta'] }] })
})

it('准备时只取一次分词器，同一查询入口可用它连续查两次', async () => {
  const load = vi.fn(async () => tokenizer)
  const lookup = await provider(load).prepare()
  expect(load).toHaveBeenCalledTimes(1)
  expect(await lookup(inputOf('alpha beta'))).toMatchObject({ fillCount: 1 })
  expect(await lookup(inputOf('alpha'))).toMatchObject({ fillCount: 0 })
  expect(load).toHaveBeenCalledTimes(1)
})

it('当前会话还在上下文里的命中不列出，另报条数；当前会话没放行、读不到上下文清单时不数', async () => {
  const found = await find('alpha beta')
  expect(found.messages.map(keyOf)).not.toContain('cur#3')
  expect(found.excludedInContext).toBe(1)
  expect((await find('alpha beta', { sessionIds: ['other'] })).excludedInContext).toBe(0)
  expect((await find('alpha beta', { sessionIds: ['other'], contextFilter: contextOf('cur') })).excludedInContext).toBe(0)
  expect((await find('，。')).excludedInContext).toBe(0)
})

it('放宽时按放宽后的匹配式数还在上下文里的命中', async () => {
  const found = await find('beta absentword')
  expect(found.relaxation).toMatchObject({ isRelaxed: true, terms: ['beta'] })
  expect(found.excludedInContext).toBe(1)
})

it('工具段只在带上时参与', async () => {
  expect((await find('alpha beta')).messages.map(keyOf)).not.toContain('other#5')
  expect((await find('alpha beta', { includeTools: true })).messages.map(keyOf)).toContain('other#5')
})

it('按消息取段时，不带工具段就去掉工具段，总段数照实', () => {
  const { evidence } = inputOf('')
  const tool = { sessionId: 'other', seq: 5 }
  expect(onlyVisible(evidence.allSegments, false, () => false)(tool)).toEqual({ segments: [], segmentCount: 1 })
  expect(onlyVisible(evidence.allSegments, true, () => false)(tool).segments.map(s => s.text)).toEqual(['alpha beta 工具结果'])
})

it('检索项去重、保持先后；算命中项和分组的结果与直接用分词器一致', async () => {
  const query = 'alpha beta alpha 写锁'
  const found = await find(query)
  const terms = [...new Set(dialogueTerms(query, tokenizer))]
  expect(found.terms).toEqual(terms)
  expect(found.matchedTerms('beta 在前 alpha 在后')).toEqual(['alpha', 'beta'])
  expect(found.matchedTerms('都没有')).toEqual([])
  const ranker = createSegmentRanker(query, tokenizer)
  const text = '加上写锁 beta'
  expect(found.matchedTerms(text)).toEqual(terms.filter((_, i) => ranker.termMatches(text)[i] !== 'none'))
  expect(found.termGroups()).toEqual(groupQueryTerms(query, terms, part => dialogueTerms(part, tokenizer)))
})

it('查询超过上限时交回截断后的查询，检索项按它算', async () => {
  const kept = `alpha ${'x'.repeat(2042)}`
  const found = await find(`${kept} beta`)
  expect(found.query).toBe(kept)
  expect(found.terms).not.toContain('beta')
})

it('分词器降级照实报；取分词器或读库失败照原样抛', async () => {
  const degraded = { ...tokenizer, degraded: true }
  expect(await (await provider(async () => degraded).prepare())(inputOf('alpha'))).toMatchObject({ isTokenizerDegraded: true })
  const broken = new Error('分词器坏了')
  await expect(provider(async () => { throw broken }).prepare()).rejects.toBe(broken)
  const lookup = await provider().prepare()
  const input = inputOf('alpha')
  const raw = new DatabaseSync(join(dir, 'dialogue-keywords-v1-g1.sqlite'))
  try { raw.exec('DROP TABLE grams') } finally { raw.close() }
  await expect(lookup(input)).rejects.toThrow(/grams/)
})
