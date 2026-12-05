import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore, type DialogueSegmentInput } from '../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../src/tools/dialogue-catchup.ts'
import { createContextFilter, finishDialogue, retrieveDialogue, renderDialogueSearch, runPath } from '../src/tools/dialogue-search.ts'
import type { DialogueFusionInput, DialogueSearchDeps } from '../src/tools/dialogue-search.ts'
import type { SearchContext } from '../src/tools/search.ts'
import { sourceHost, sessionLog, user } from './helpers/source-host.ts'
import { quoteTurnKey } from '../src/search/memory-quotes.ts'
import { estimateTokens } from '../src/snapshot.ts'
import { sqliteProbe, type SqliteProbe } from './helpers/sqlite-probe.ts'
const LOG = { info() {}, warn() {}, error() {} }
let dir: string
let db: DialogueRecordStore
let probe: SqliteProbe
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-fill-')); probe = sqliteProbe(); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => probe.module }) })
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })
type Row = Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput>
async function setup(rows: Row[], query = 'alpha beta', nodes: number[] = [], includeTools = false) {
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const add = (id: string, data: Row[]) => {
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
    db.commitBatch({ gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 10000,
      segments: data.map(row => ({ segment: 0, speaker: 'assistant', ...row, ...tokenizer.columns(row.text) })), turns: [...new Set(data.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })) })
  }
  add('s', rows)
  add('filler', Array.from({ length: 100 }, (_, i) => ({ seq: i, turnSeq: i, text: '无关内容' })))
  db.completeBuild(gen)
  const host = { ...sourceHost({ s: sessionLog([user(1, '无关')]), filler: sessionLog([user(1, '无关')]) }), listSessions: async () => ['s', 'filler'].map(id => ({ id, cwd: '/proj', isSubagent: false, isLive: false })), sessionTitleOf: async (id: string) => id }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspaceOf = async (cwd: string | undefined) => cwd
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspaceOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const deps: DialogueSearchDeps = { store: db, host, noReview, workspaceOf, catchup, tokenizer: async () => tokenizer, includeTools: () => includeTools, hasBackgroundTimer: () => true }
  const context: SearchContext = { workspacePath: '/proj', session: { id: 's', lastSeq: 10000, handle: { surface: { nodes } } } }
  const retrieval = await retrieveDialogue({ query }, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready' || !('candidates' in retrieval)) throw new Error('未就绪')
  const ordered = [...retrieval.candidates].sort((a, b) => a.turnSeq - b.turnSeq).map((turn, rank) => ({ ...turn, rank }))
  const finish = (budget = 1500, input: DialogueFusionInput = {}) => finishDialogue(retrieval, { ...deps, budget: () => budget }, { candidates: ordered, ...input })
  return { finish, retrieval, ordered, deps, tokenizer }
}
const ids = (result: Awaited<ReturnType<typeof finishDialogue>>) => result.fill!.segments.map(s => `${s.seq}:${s.segment}`)
const row = (turnSeq: number, seq: number, text: string, extra: Partial<Row> = {}): Row => ({ turnSeq, seq, text, ...extra })

it('预算有余也只给第一名完整消息与背景，后续全词轮各给代表段和另一半', async () => {
  const { finish } = await setup([
    row(0, 1, '前问', { speaker: 'user' }), row(0, 2, '前答'),
    row(10, 11, '本轮问', { speaker: 'user' }), row(10, 12, 'alpha beta'), row(10, 12, '回答后半', { segment: 1 }), row(10, 13, '多余消息'),
    row(20, 21, '后问', { speaker: 'user' }), row(20, 22, '后答'),
    row(30, 31, '第二问', { speaker: 'user' }), row(30, 32, 'alpha beta'), row(30, 32, '不要第二段', { segment: 1 }),
    row(40, 41, '第三问', { speaker: 'user' }), row(40, 42, 'alpha beta'), row(40, 43, '不要同轮多余消息'),
  ])
  const result = await finish()
  expect(ids(result)).toEqual(['12:0', '12:1', '11:0', '1:0', '2:0', '21:0', '22:0', '32:0', '31:0', '42:0', '41:0'])
  expect(result.fill!.segments[0]).toMatchObject({ isClipped: false, isHit: true, matched: ['alpha', 'beta'], hitTurnSeq: 10 })
  expect(result.fill!.segments[2]).toMatchObject({ isHit: false, hitTurnSeq: 10 })
})

it.each([false, true])('十轮缺词且第一名弱为 %s 时最多给三轮，只有不弱的第一名给完整消息和背景', async weak => {
  const { finish } = await setup([...Array.from({ length: 10 }, (_, i) => [row(i * 20, i * 20 + 1, '背景问', { speaker: 'user' }), row(i * 20, i * 20 + 2, 'alpha beta ' + '余'.repeat(400)), row(i * 20, i * 20 + 2, '消息后半', { segment: 1 })]).flat(), row(10, 11, '相邻问', { speaker: 'user' }), row(10, 12, '相邻答')], weak ? 'alpha beta gamma delta epsilon' : 'alpha beta gamma')
  const result = await finish()
  expect(new Set(result.fill!.segments.filter(s => s.isHit).map(s => s.turnSeq)).size).toBe(3)
  expect(result.fill!.segments.filter(s => !s.isHit).length).toBe(weak ? 0 : 3)
  expect(result.fill!.segments.filter(s => s.isHit && s.isClipped)).toHaveLength(weak ? 3 : 2)
  expect(result.fill!.omittedTurns).toBe(0)
})

it.each(['assistant', 'user', 'tool'])('命中 %s 时同轮另一半取规定的最早用户或最晚助手', async speaker => {
  const { finish } = await setup([row(0, 1, '早用户', { speaker: 'user' }), row(0, 2, '晚用户', { speaker: 'user' }), row(0, 3, '早助手'), row(0, 4, '晚助手'), row(0, 5, 'alpha beta', { speaker })], 'alpha beta', [], true)
  expect(ids(await finish())).toEqual(['5:0', speaker === 'user' ? '4:0' : '1:0'])
})

it('前轮只有工具时不给也不往更远找，同轮没有另一半时不重复命中', async () => {
  const { finish } = await setup([row(0, 1, '远处用户', { speaker: 'user' }), row(10, 11, '工具', { speaker: 'tool' }), row(20, 21, 'alpha beta')], 'alpha beta', [], true)
  expect(ids(await finish())).toEqual(['21:0'])
})

it('背景只给第一段并把省略号计入一百 token，截断段带标记', async () => {
  const { finish } = await setup([row(0, 1, 'a'.repeat(600), { speaker: 'user' }), row(0, 1, '背景第二段', { speaker: 'user', segment: 1 }), row(0, 2, 'alpha beta')])
  const result = await finish()
  expect(ids(result)).toEqual(['2:0', '1:0'])
  const background = result.fill!.segments[1]!
  expect(background.isClipped).toBe(true)
  expect(background.text.endsWith('…')).toBe(true)
  expect(estimateTokens(background.text)).toBeLessThanOrEqual(100)
})

it.each([false, true])('背景也是后续缺词命中且截断为 %s 时，完整段去重、截断段再给，背景轮不占缺词名额', async clipped => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, 'alpha ' + (clipped ? '长'.repeat(400) : ''), { speaker: 'user' }), ...[20, 30, 40, 50].map(t => row(t, t + 1, 'alpha'))], 'alpha beta gamma')
  const result = await finish()
  expect(result.fill!.segments.filter(s => s.seq === 11)).toHaveLength(clipped ? 2 : 1)
  expect(result.fill!.segments.filter(s => s.seq >= 20).map(s => s.seq)).toEqual([21, 31])
})

it('上下文、关闭的工具和已附轮都不进入背景', async () => {
  const { finish } = await setup([row(0, 1, '已附背景', { speaker: 'user' }), row(10, 11, '上下文背景', { speaker: 'user' }), row(10, 12, 'alpha beta'), row(10, 13, '工具', { speaker: 'tool' }), row(20, 21, '后轮', { speaker: 'tool' })], 'alpha beta', [11])
  expect(ids(await finish(1500, { attached: new Set([quoteTurnKey('s', 0)]) }))).toEqual(['12:0'])
})

it('后一名命中装不下便停止，更短的也不装', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, '工具', { speaker: 'tool' }), row(20, 21, 'alpha beta ' + '长'.repeat(500)), row(40, 41, 'alpha beta')])
  const result = await finish(300)
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.omittedTurns).toBe(2)
})

it('背景装不下时保留命中和已装背景，然后停止后续命中', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta ' + '长'.repeat(370)), row(0, 2, '背'.repeat(200), { speaker: 'user' }), row(20, 21, 'alpha beta')])
  const result = await finish(300)
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.omittedTurns).toBe(1)
})

it('第一名整条超预算时从代表段先后再前交替装，加不下就停且不带背景', async () => {
  const { finish } = await setup([row(0, 1, '背景', { speaker: 'user' }), ...Array.from({ length: 5 }, (_, i) => row(0, 2, (i === 2 ? 'alpha beta ' : '') + '长'.repeat(130), { segment: i })), row(20, 21, 'alpha beta')])
  const result = await finish(300)
  expect(ids(result)).toEqual(['2:2', '2:3', '2:1'])
  expect(result.fill!.partialTurns).toBe(1)
  expect(result.fill!.omittedTurns).toBe(1)
})

it('已附全词轮只并代表段，已附缺词轮不装，第一条独立原话仍给整条', async () => {
  const { finish, ordered } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '已附后半', { segment: 1 }), row(10, 11, 'alpha'), row(20, 21, 'alpha beta'), row(20, 21, '独立后半', { segment: 1 })])
  const partial = { ...ordered[0]!, turnSeq: 10, tier: 'partial' as const, hits: [{ ...ordered[0]!.hits[0]!, seq: 11, turnSeq: 10, tier: 'partial' as const, text: 'alpha', matched: ['alpha'] }], rank: 1 }
  const result = await finish(1500, { candidates: [ordered[0]!, partial, ordered[1]!], attached: new Set([quoteTurnKey('s', 0), quoteTurnKey('s', 10)]) })
  expect(result.merged.map(s => `${s.seq}:${s.segment}`)).toEqual(['1:0'])
  expect(result.fill!.segments.filter(s => s.seq === 21)).toHaveLength(2)
})

it('固定前三轮按最终名次逐轮装，第一名整条优先于第二名代表段', async () => {
  const { finish, ordered } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '完整后半', { segment: 1 }), row(20, 21, 'alpha beta'), row(40, 41, 'alpha beta')])
  const result = await finish(1500, { candidates: ordered })
  expect(ids(result).slice(0, 2)).toEqual(['1:0', '1:1'])
})

it('首次读背景抛错后不再读背景，后续命中照常输出', async () => {
  const { finish } = await setup([row(0, 1, '背景', { speaker: 'user' }), row(0, 2, 'alpha beta'), row(20, 21, 'alpha beta')])
  let attempts = 0
  probe.beforeExecute = ({ sql }) => { if (sql.includes('seq >= ? AND seq <= ?')) { attempts++; if (attempts === 2) throw new Error('背景不可读') } }
  const result = await finish()
  expect(result.fill!.segments.filter(s => s.isHit).map(s => s.seq)).toEqual([2, 21])
  expect(attempts).toBe(3)
})

it('读第一名整条消息抛错沿原话失败路径返回', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta')])
  probe.beforeExecute = ({ sql }) => { if (sql.includes('seq >= ? AND seq <= ?')) throw new Error('消息不可读') }
  expect(await runPath('dialogue', finish, 2000, () => 0)).toEqual({ ok: false, name: 'dialogue' })
})

it.each(['alpha', 'foo bar', 'ALPHA', 'notfound'])('一小截按查询词 %s 定位，保留前一百和从命中起二百码点且不截坏 emoji', async term => {
  const text = '😀'.repeat(140) + (term === 'foo bar' ? 'foobar' : 'alpha') + '尾'.repeat(300)
  const { finish, ordered } = await setup([row(0, 1, 'alpha beta', { speaker: 'user' })], 'alpha beta gamma')
  const turn = { ...ordered[0]!, tier: 'partial' as const, hits: [{ ...ordered[0]!.hits[0]!, tier: 'partial' as const, text, matched: [term] }] }
  const result = await finish(1500, { candidates: [turn] })
  const position = term === 'notfound' ? 0 : 140
  expect(result.fill!.segments[0]!.text).toBe((position > 100 ? '…' : '') + [...text].slice(Math.max(0, position - 100), position + 200).join('') + '…')
  expect(result.fill!.segments[0]!.isClipped).toBe(true)
})

it('收尾只按全词轮该给的命中计省略，第一名少半条算部分', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '后半', { segment: 1 }), row(20, 21, 'alpha beta')])
  const result = await finish()
  expect(result.refit!.reassemble(1, () => true).omitted).toContain('只放了一部分')
  expect(result.refit!.reassemble(0, () => true).omitted).toContain('2 轮')
})

it('首轮用消息命中并集判弱，扩查新增轮用原查询重新检查代表段', async () => {
  const { isWeakTurn } = await import('../src/search/dialogue-rank.ts')
  const { ordered, tokenizer } = await setup([row(0, 1, 'alpha'), row(0, 1, 'beta', { segment: 1 })], 'alpha beta gamma')
  const turn = ordered[0]!
  expect(turn.hits[0]!.matched).toEqual(['alpha', 'beta'])
  expect(isWeakTurn(turn, 'alpha beta gamma', tokenizer, true)).toBe(false)
  expect(isWeakTurn(turn, 'alpha beta gamma', tokenizer, false)).toBe(true)
})

it('判弱不看说明文案，第一名不弱就仍给全条', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '后半', { segment: 1 })], 'alpha beta gamma')
  retrieval.notes = ['命中弱']
  expect(ids(await finish())).toEqual(['1:0', '1:1'])
})

it('缺词名额用满只跳过缺词轮，后面的全词轮仍装入', async () => {
  const { finish, ordered } = await setup([0, 10, 20, 30, 40].map(t => row(t, t + 1, 'alpha beta')))
  const candidates = ordered.map((turn, i) => i === 4 ? turn : { ...turn, tier: 'partial' as const, hits: turn.hits.map(hit => ({ ...hit, tier: 'partial' as const, matched: [] })) })
  const result = await finish(1500, { candidates })
  expect(result.fill!.segments.filter(s => s.isHit).map(s => s.turnSeq)).toEqual([0, 10, 20, 40])
  expect(result.fill!.omittedTurns).toBe(0)
})

it('别处给过的完整段不重复给也不计费，第一名剩余段仍给全', async () => {
  const { segmentKey } = await import('../src/search/dialogue-rank.ts')
  const { finish, ordered } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '后半', { segment: 1 })])
  const result = await finish(1500, { given: new Set([segmentKey(ordered[0]!.hits[0]!)]) })
  expect(ids(result)).toEqual(['1:1'])
  expect(result.fill!.usedTokens).toBe(estimateTokens('后半'))
  expect(result.fill!.partialTurns).toBe(0)
})

it('片段按 matched 的查询顺序定位，不按原文最先出现的词定位', async () => {
  const text = 'alpha' + '空'.repeat(400) + 'beta' + '尾'.repeat(400)
  const { finish, ordered } = await setup([row(0, 1, 'alpha beta', { speaker: 'user' })], 'beta alpha gamma delta epsilon')
  const candidates = [{ ...ordered[0]!, hits: [{ ...ordered[0]!.hits[0]!, text, matched: ['beta', 'alpha'] }] }]
  const result = await finish(1500, { candidates })
  expect(result.fill!.segments[0]!.text).toBe('…' + '空'.repeat(100) + 'beta' + '尾'.repeat(196) + '…')
})

const ANSWER_QUERY = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda'
const FIVE_WORDS = 'alpha beta gamma delta epsilon'

it('缺词轮的提问和回答都命中五词且提问分数更好时，截回答并带提问行', async () => {
  const { finish, ordered } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, FIVE_WORDS + ' 回答'.repeat(80))], ANSWER_QUERY)
  expect(ordered[0]!.hits[0]!.seq).toBe(1)
  const original = ordered.map(turn => ({ turnSeq: turn.turnSeq, hits: turn.hits.map(hit => [hit.seq, hit.segment, hit.score]) }))
  const result = await finish()
  expect(ids(result)).toEqual(['2:0'])
  expect(result.fill!.segments[0]).toMatchObject({ questionLine: '问：' + FIVE_WORDS, matched: FIVE_WORDS.split(' '), isHit: true, isClipped: true })
  expect(ordered.map(turn => ({ turnSeq: turn.turnSeq, hits: turn.hits.map(hit => [hit.seq, hit.segment, hit.score]) }))).toEqual(original)
  const segment = result.fill!.segments[0]!
  expect(result.fill!.usedTokens).toBe(estimateTokens(segment.questionLine + '\n' + segment.text))
})

it('回答两段各中四词和五词时选五词段，不沿用消息并集的词数', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, 'alpha beta gamma delta'), row(0, 2, FIVE_WORDS + ' 解释'.repeat(100), { segment: 1 })], ANSWER_QUERY)
  const result = await finish()
  expect(ids(result)).toEqual(['2:1'])
  expect(result.fill!.segments[0]!.matched).toEqual(FIVE_WORDS.split(' '))
})

it.each([
  ['分数', [{ seq: 2, segment: 0, at: 200, text: FIVE_WORDS + ' 补充'.repeat(100) }, { seq: 3, segment: 0, at: 100, text: FIVE_WORDS }], '3:0'],
  ['时间', [{ seq: 2, segment: 0, at: 200, text: FIVE_WORDS }, { seq: 3, segment: 0, at: 100, text: FIVE_WORDS }], '2:0'],
  ['序号', [{ seq: 2, segment: 0, at: 100, text: FIVE_WORDS }, { seq: 3, segment: 0, at: 100, text: FIVE_WORDS }], '3:0'],
  ['段序号', [{ seq: 2, segment: 1, at: 100, text: FIVE_WORDS }, { seq: 2, segment: 0, at: 100, text: FIVE_WORDS }], '2:0'],
] as const)('助手段命中词数相同，按%s选段', async (_name, answers, expected) => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS.repeat(3), { speaker: 'user' }), ...answers.map(answer => row(0, answer.seq, answer.text, { segment: answer.segment, at: answer.at }))], ANSWER_QUERY)
  const result = await finish()
  expect(ids(result)).toEqual([expected])
  expect(result.fill!.segments[0]!.questionLine).toBe('问：' + [...FIVE_WORDS.repeat(3)].slice(0, 60).join('') + '…')
})

it('助手没有任何原查询命中时截代表提问，不加提问行', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, '无关回答')], ANSWER_QUERY)
  const result = await finish()
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.segments[0]!.questionLine).toBeUndefined()
})

it('提问跨段超过六十码点时只取第一条用户消息的六十码点和省略号', async () => {
  const { finish } = await setup([row(0, 1, '😀'.repeat(30), { speaker: 'user' }), row(0, 1, '😀'.repeat(31) + FIVE_WORDS, { speaker: 'user', segment: 1 }), row(0, 2, '后来的提问', { speaker: 'user' }), row(0, 3, FIVE_WORDS)], ANSWER_QUERY)
  const result = await finish()
  expect(ids(result)).toEqual(['3:0'])
  expect(result.fill!.segments[0]!.questionLine).toBe('问：' + '😀'.repeat(60) + '…')
})

it('第一条用户消息在上下文时不给提问行，也不换成后来的用户消息', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, '后来的提问', { speaker: 'user' }), row(0, 3, FIVE_WORDS)], ANSWER_QUERY, [1])
  const result = await finish()
  expect(ids(result)).toEqual(['3:0'])
  expect(result.fill!.segments[0]!.questionLine).toBeUndefined()
})

it('助手段在上下文里时不被选中，工具命中也不能冒充助手回答', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, FIVE_WORDS), row(0, 3, FIVE_WORDS, { speaker: 'tool' })], ANSWER_QUERY, [2], false)
  expect(ids(await finish())).toEqual(['1:0'])
})

it('读取截取轮首次抛错后退回代表段且不加提问行，后面的轮不再读', async () => {
  const { finish, ordered } = await setup([0, 10].flatMap(t => [row(t, t + 1, FIVE_WORDS, { speaker: 'user' }), row(t, t + 2, FIVE_WORDS + ' 回答'.repeat(60))]), ANSWER_QUERY)
  let reads = 0
  probe.beforeExecute = ({ sql }) => { if (sql.includes('seq >= ? AND seq <= ?')) { reads++; throw new Error('这一轮读取失败') } }
  // 扩查组可把后续轮带成全词，仍须沿用本次装填的停止读背景状态。
  const result = await finish(1500, { candidates: ordered.map((turn, i) => i === 1 ? { ...turn, tier: 'all' as const } : turn) })
  expect(reads).toBe(1)
  expect(ids(result)).toEqual(['1:0', '11:0'])
  expect(result.fill!.segments.every(segment => segment.questionLine === undefined)).toBe(true)
})

it('剩余预算只够回答片段时，提问行和回答一起不装，后面的轮也不装', async () => {
  const first = FIVE_WORDS + ' ' + 'x'.repeat(800)
  const { finish } = await setup([row(0, 1, first), row(10, 11, '工具占位', { speaker: 'tool' }), row(20, 21, 'q'.repeat(100) + ' ' + FIVE_WORDS, { speaker: 'user' }), row(20, 22, FIVE_WORDS + ' ' + 'a'.repeat(100)), row(30, 31, 'alpha')], FIVE_WORDS + ' zeta')
  const result = await finish(300)
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.usedTokens).toBe(estimateTokens(first))
})

it('助手选段只按参与放宽的词计数，被剔的常见词不能给段加分', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'common alpha beta gamma', { speaker: 'user' }), row(0, 2, 'common alpha beta'), row(0, 3, 'alpha beta gamma'), ...Array.from({ length: 50 }, (_, i) => row(100, 101 + i, 'common'))], 'common alpha beta gamma delta epsilon zeta eta theta iota')
  expect(retrieval.relaxation.commonTerms).toEqual(['common'])
  expect(ids(await finish())).toEqual(['3:0'])
})

it('助手只含被剔的常见词时退回含参与词的提问，不带提问行', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha beta gamma', { speaker: 'user' }), row(0, 2, 'common'), ...Array.from({ length: 50 }, (_, i) => row(100, 101 + i, 'common'))], 'common alpha beta gamma delta epsilon zeta eta theta iota')
  expect(retrieval.relaxation.commonTerms).toEqual(['common'])
  const result = await finish()
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.segments[0]).toMatchObject({ text: 'alpha beta gamma', matched: ['alpha', 'beta', 'gamma'] })
  expect(result.fill!.segments[0]!.questionLine).toBeUndefined()
  expect(renderDialogueSearch(result)).not.toContain('问：')
})

it('读背景已经失败时，后续缺词轮也不再读取助手段而直接截代表段', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS), row(0, 2, '背景提问', { speaker: 'user' }), row(20, 21, 'alpha', { speaker: 'user' }), row(20, 22, 'alpha ' + '回答'.repeat(60))], FIVE_WORDS + ' zeta')
  let reads = 0
  probe.beforeExecute = ({ sql }) => { if (sql.includes('seq >= ? AND seq <= ?')) { reads++; throw new Error('背景读取失败') } }
  const result = await finish()
  expect(reads).toBe(1)
  expect(ids(result)).toEqual(['1:0', '21:0'])
  expect(result.fill!.segments[1]!.questionLine).toBeUndefined()
})

it('首轮背景读错后，扩查沿用读取失败状态，不重新读背景或助手片段', async () => {
  const { finish, retrieval, ordered, deps } = await setup([row(0, 1, FIVE_WORDS), row(0, 2, '背景提问', { speaker: 'user' }), row(20, 21, 'alpha', { speaker: 'user' }), row(20, 22, 'alpha ' + '回答'.repeat(60))], FIVE_WORDS + ' zeta')
  let reads = 0
  probe.beforeExecute = ({ sql }) => { if (sql.includes('seq >= ? AND seq <= ?')) { reads++; throw new Error('背景读取失败') } }
  const first = await finish()
  expect(reads).toBe(1)
  const expanded = await finishDialogue({ ...retrieval }, deps, { candidates: ordered })
  expect(ids(expanded)).toEqual(ids(first))
  expect(reads).toBe(1)
})

it('片段正文与已展示记忆相同时仍免计正文费用，只给提问行增加预算', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, FIVE_WORDS)], ANSWER_QUERY)
  const result = await finish(1500, { related: new Map([[quoteTurnKey('s', 0), { label: '已有记忆', content: FIVE_WORDS }]]) })
  expect(ids(result)).toEqual(['2:0'])
  expect(result.fill!.segments[0]!.questionLine).toBe('问：' + FIVE_WORDS)
  expect(result.fill!.usedTokens).toBe(11)
})

it('常见词先出现且与参与放宽的词相距超过三百码点时，窗口仍围绕参与词', async () => {
  const { finish, retrieval } = await setup([
    row(0, 1, 'common ' + '空'.repeat(400) + 'beta ' + '尾'.repeat(400), { speaker: 'user' }),
    ...Array.from({ length: 50 }, (_, i) => row(100, 101 + i, 'common')),
  ], 'common beta gamma delta epsilon')
  expect(retrieval.relaxation.commonTerms).toEqual(['common'])
  expect(retrieval.relaxation.terms).toEqual(['beta'])
  const segment = (await finish()).fill!.segments[0]!
  expect(segment.text).toBe('…' + '空'.repeat(100) + 'beta ' + '尾'.repeat(195) + '…')
  expect(segment.text).not.toContain('common')
})

it.each([3, 0])('参与词 alpha 多出 %s 条消息时，先选较少见词，条数相同按查询先后', async extra => {
  const { finish, retrieval } = await setup([
    row(0, 1, 'alpha ' + '空'.repeat(400) + 'beta ' + '尾'.repeat(400), { speaker: 'user' }),
    ...Array.from({ length: extra }, (_, i) => row(100, 101 + i, 'alpha', { speaker: 'user' })),
  ], 'alpha beta gamma delta epsilon')
  expect(retrieval.relaxation.counts!.terms).toEqual([1 + extra, 1, 0, 0, 0])
  expect(retrieval.relaxation.terms).toEqual(['alpha', 'beta'])
  const segment = (await finish()).fill!.segments[0]!
  expect(segment.text).toBe(extra === 0 ? 'alpha ' + '空'.repeat(194) + '…' : '…' + '空'.repeat(100) + 'beta ' + '尾'.repeat(195) + '…')
})

it('一小截先去两端空白再计费，保留内部换行和文字', async () => {
  const { finish } = await setup([row(0, 1, ' \n alpha\n答 \t\n', { speaker: 'user' })], 'alpha beta gamma')
  const result = await finish()
  expect(result.fill!.segments[0]!.text).toBe('alpha\n答')
  expect(result.fill!.usedTokens).toBe(estimateTokens('alpha\n答'))
})

it('截断窗口两端的空白先去掉再加两侧省略号', async () => {
  const text = '前'.repeat(110) + ' \n' + '中'.repeat(98) + 'alpha' + '尾'.repeat(191) + ' \n  ' + '后'.repeat(200)
  const { finish } = await setup([row(0, 1, text, { speaker: 'user' })], 'alpha beta gamma')
  const result = await finish()
  const expected = '…' + '中'.repeat(98) + 'alpha' + '尾'.repeat(191) + '…'
  expect(result.fill!.segments[0]!.text).toBe(expected)
  expect(result.fill!.usedTokens).toBe(estimateTokens(expected))
})

it('助手只有一段命中数最多时直接选它，装填没有轮内取分查询', async () => {
  const { finish } = await setup([row(0, 1, '提问', { speaker: 'user' }), row(0, 2, 'alpha beta'), row(0, 3, 'alpha')], 'alpha beta gamma delta epsilon')
  const { result: pending, statements } = probe.record(() => finish())
  const result = await pending
  expect(ids(result)).toEqual(['2:0'])
  expect(statements.filter(s => s.sql.includes('bm25('))).toHaveLength(0)
})

it('助手最高命中数有两段并列时只在这两段取分一次，仍选原先分数更好的段', async () => {
  const { finish } = await setup([row(0, 1, '提问', { speaker: 'user' }), row(0, 2, 'alpha beta ' + '长'.repeat(100)), row(0, 3, 'alpha beta'), row(0, 4, 'alpha')], 'alpha beta gamma delta epsilon')
  const { result: pending, statements } = probe.record(() => finish())
  const result = await pending
  expect(ids(result)).toEqual(['3:0'])
  const queries = statements.filter(s => s.sql.includes('bm25('))
  expect(queries).toHaveLength(1)
  expect(queries[0]!.rows).toBe(2)
})

it('已附轮不进入收尾必给集合，删独立段只重算独立全词轮的省略', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, '工具占位', { speaker: 'tool' }), row(20, 21, 'alpha beta'), row(20, 21, '后半', { segment: 1 }), row(40, 41, 'alpha beta')])
  const result = await finish(1500, { attached: new Set([quoteTurnKey('s', 0)]) })
  expect(result.merged.map(s => s.seq)).toEqual([1])
  expect(result.fill!.required).toEqual([[JSON.stringify(['s', 21, 0]), JSON.stringify(['s', 21, 1])], [JSON.stringify(['s', 41, 0])]])
  expect(result.refit!.reassemble(1, () => true).omitted).toContain('1 轮完全没放进来、1 轮只放了一部分')
  expect(result.refit!.reassemble(0, () => true).omitted).toContain('2 轮完全没放进来')
})
