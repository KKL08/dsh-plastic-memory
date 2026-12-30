import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { createContextFilter, finishDialogue, retrieveDialogue, renderDialogueSearch, runPath } from '../../src/tools/dialogue-search.ts'
import type { DialogueFusionInput, DialogueSearchDeps } from '../../src/tools/dialogue-search.ts'
import { renderSearchResult, type SearchContext } from '../../src/tools/search.ts'
import { finalizeSearch } from '../../src/tools/search-budget.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { sourceHost, sessionLog, user } from '../helpers/source-host.ts'
import { segmentKey } from '../../src/search/dialogue-rank.ts'
import { DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, SAME_AS_MEMORY_NOTE, omittedNote } from '../../src/search/dialogue-format.ts'
import { quoteTurnKey } from '../../src/search/memory-quotes.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import { sqliteProbe, type SqliteProbe } from '../helpers/sqlite-probe.ts'
import { DIALOGUE_MAX_WINDOWS } from '../../src/search/dialogue-windows.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
const LOG = { info() {}, warn() {}, error() {} }
const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
let probe: SqliteProbe
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-fill-')); probe = sqliteProbe(); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => probe.module }) })
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
type Row = Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput>
async function setup(rows: Row[], query = 'alpha beta', nodes: number[] = [], includeTools = false) {
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const add = (id: string, data: Row[]) => {
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
    commitIndexedBatch(dir, db, { gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 10000,
      segments: data.map(row => ({ segment: 0, speaker: 'assistant', ...row })), turns: [...new Set(data.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })) })
  }
  add('s', rows)
  add('filler', Array.from({ length: 100 }, (_, i) => ({ seq: i, turnSeq: i, text: '无关内容' })))
  db.completeBuild(gen)
  const host = { ...sourceHost({ s: sessionLog([user(1, '无关')]), filler: sessionLog([user(1, '无关')]) }), listSessions: async () => ['s', 'filler'].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })), sessionTitleOf: async (id: string) => id }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  catchups.push(catchup)
  const deps: DialogueSearchDeps = { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), host, noReview, workspacesOf, catchup, tokenizer: async () => tokenizer, includeTools: () => includeTools, hasBackgroundTimer: () => true }
  const context: SearchContext = { workspacePath: '/proj', session: { id: 's', lastSeq: 10000, ...readsOf({ surface: { nodes } }) } }
  const retrieve = (q = query) => retrieveDialogue({ query: q }, context, deps, createContextFilter(context))
  const retrieval = await retrieve()
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const finish = (budget = 1500, input: DialogueFusionInput = {}) => finishDialogue(retrieval, { ...deps, budget: () => budget }, input)
  return { finish, retrieval, retrieve, deps }
}
type Result = Awaited<ReturnType<typeof finishDialogue>>
const ids = (result: Result) => result.fill!.units.map(s => `${s.seq}:${s.segment}`)
const messages = (result: Result) => result.windows.flatMap(window => window.messages)
const row = (turnSeq: number, seq: number, text: string, extra: Partial<Row> = {}): Row => ({ turnSeq, seq, text, ...extra })

it('各名命中都给匹配段和相邻消息，同消息未匹配段不会自动补入', async () => {
  const { finish } = await setup([
    row(0, 1, '前问', { speaker: 'user' }), row(0, 2, '前答'),
    row(10, 11, '本轮问', { speaker: 'user' }), row(10, 12, 'alpha beta'), row(10, 12, '回答后半', { segment: 1 }), row(10, 13, '紧跟的回答'),
    row(20, 21, '后问', { speaker: 'user' }), row(20, 22, '后答'),
    row(30, 31, '第二问', { speaker: 'user' }), row(30, 32, 'alpha beta'), row(30, 32, '不要第二段', { segment: 1 }),
    row(40, 41, '第三问', { speaker: 'user' }), row(40, 42, 'alpha beta'), row(40, 43, '第三答后紧跟的消息'),
  ])
  const result = await finish()
  expect(ids(result).toSorted()).toEqual(['11:0', '12:0', '13:0', '31:0', '32:0', '41:0', '42:0', '43:0'])
  expect(messages(result).find(message => message.seq === 12)).toMatchObject({ isHit: true, matched: ['alpha', 'beta'], givenSegments: 1, segmentCount: 2 })
  expect(messages(result).find(message => message.seq === 11)).toMatchObject({ isHit: false })
})

it.each(['alpha beta gamma', 'alpha beta gamma delta epsilon'])('查询 %s 的缺词消息给全文，省略按窗口上限计', async query => {
  // 每组之间留四条对话，保证窗口上限不会被邻接合窗掩盖。
  const rows = Array.from({ length: 10 }, (_, i) => [
    row(i, i * 10 + 1, '前面的问话', { speaker: 'user' }),
    row(i, i * 10 + 2, 'alpha beta ' + '余'.repeat(40)),
    row(i, i * 10 + 2, '消息后半', { segment: 1 }),
    row(i, i * 10 + 3, '下一句话'), row(i, i * 10 + 4, '又一句'), row(i, i * 10 + 5, '再后一句'),
  ]).flat()
  const { finish } = await setup(rows, query)
  const result = await finish()
  expect(result.windows).toHaveLength(DIALOGUE_MAX_WINDOWS)
  expect(result.fill!.units.filter(segment => segment.isHit)).toHaveLength(DIALOGUE_MAX_WINDOWS)
  expect(result.fill!.units.filter(segment => !segment.isHit)).toHaveLength(2 * DIALOGUE_MAX_WINDOWS)
  expect(result.fill!.units.every(segment => segment.isFull)).toBe(true)
  expect(result.fill!.omitted).toBe(10 - DIALOGUE_MAX_WINDOWS)
})

it.each(['assistant', 'user', 'tool'])('命中 %s 时带紧邻的用户或助手消息', async speaker => {
  const { finish } = await setup([
    row(0, 1, '早用户', { speaker: 'user' }), row(0, 2, '晚用户', { speaker: 'user' }), row(0, 3, '早助手'),
    row(0, 4, '晚助手'), row(0, 5, 'alpha beta', { speaker }), row(0, 6, '下一条', { speaker: 'user' }),
  ], 'alpha beta', [], true)
  expect(ids(await finish())).toEqual(['5:0', '4:0', '6:0'])
})

it('跨过仅含工具的前一轮取邻居，不把命中重复加到邻居', async () => {
  const { finish } = await setup([row(0, 1, '远处用户', { speaker: 'user' }), row(10, 11, '工具', { speaker: 'tool' }), row(20, 21, 'alpha beta')], 'alpha beta', [], true)
  expect(ids(await finish())).toEqual(['21:0', '1:0'])
})

it('邻居只给第一段的前两百码点，省略号计入预算', async () => {
  const { finish } = await setup([row(0, 1, '😀'.repeat(220), { speaker: 'user' }), row(0, 1, '邻居第二段', { speaker: 'user', segment: 1 }), row(0, 2, 'alpha beta')])
  const result = await finish()
  expect(ids(result)).toEqual(['2:0', '1:0'])
  const neighbor = messages(result).find(message => message.seq === 1)!
  const text = '😀'.repeat(200) + '…'
  expect(neighbor).toMatchObject({ givenSegments: 1, segmentCount: 2, segments: [{ isClipped: true, text }] })
  expect(result.fill!.units[1]).toMatchObject({ isFull: false, costTokens: estimateTokens(text) })
})

it.each([false, true])('可能需截断的内容本身命中时只给命中一次（长正文 %s）', async long => {
  const text = 'alpha ' + (long ? '长'.repeat(250) : '较短正文')
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, text, { speaker: 'user' }), ...[20, 30, 40, 50].map(t => row(t, t + 1, 'alpha'))], 'alpha beta gamma')
  const result = await finish()
  expect(messages(result).filter(message => message.seq === 11)).toMatchObject([{ isHit: true, segments: [{ text, isClipped: false }] }])
  expect(result.fill!.units.filter(segment => segment.isHit).map(segment => segment.seq).toSorted((a, b) => a - b)).toEqual([1, 11, 21, 31, 41, 51])
})

it('上下文、关闭的工具和已附轮都不成为邻居', async () => {
  const { finish } = await setup([row(0, 1, '已附邻居', { speaker: 'user' }), row(10, 11, '上下文邻居', { speaker: 'user' }), row(10, 12, 'alpha beta'), row(10, 13, '工具', { speaker: 'tool' }), row(20, 21, '后轮', { speaker: 'tool' })], 'alpha beta', [11])
  expect(ids(await finish(1500, { attached: new Set([quoteTurnKey('s', 0)]) }))).toEqual(['12:0'])
})

it('后一名命中装不下便停止，更短的也不装', async () => {
  const { retrieval, deps } = await setup([row(0, 1, 'alpha beta'), row(10, 11, '工具', { speaker: 'tool' }), row(20, 21, 'alpha beta ' + '长'.repeat(500)), row(40, 41, 'alpha beta')])
  // 这里只验 finishDialogue 消费已排好顺序的消息。以上游真实返回的三条消息固定装填顺序。
  const order = [1, 21, 41].map(seq => retrieval.messages.find(message => message.seq === seq)!)
  const result = await finishDialogue({ ...retrieval, messages: order }, { ...deps, budget: () => 300 })
  expect(ids(result)).toEqual(['1:0'])
  expect(result.fill!.omitted).toBe(2)
})

it('邻居装不下时，后续命中已经装好', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta ' + '长'.repeat(370)), row(0, 2, '背'.repeat(200), { speaker: 'user' }), row(20, 21, 'alpha beta')])
  const result = await finish(300)
  expect(ids(result).toSorted()).toEqual(['1:0', '21:0'])
  expect(result.fill!.omitted).toBe(0)
})

it('长消息只给命中的段，段数仍包括未匹配的段', async () => {
  const { finish } = await setup([row(0, 1, '邻居', { speaker: 'user' }), ...Array.from({ length: 5 }, (_, i) => row(0, 2, (i === 2 ? 'alpha beta ' : '') + '长'.repeat(130), { segment: i })), row(20, 21, 'alpha beta')])
  const result = await finish(300)
  expect(result.fill!.units.filter(segment => segment.isHit).map(segment => `${segment.seq}:${segment.segment}`).toSorted()).toEqual(['21:0', '2:2'])
  expect(messages(result).find(message => message.seq === 2)).toMatchObject({ givenSegments: 1, segmentCount: 5 })
  expect(result.fill!.omitted).toBe(0)
})

it('已附全中消息合并所有新增命中段', async () => {
  const { finish } = await setup([row(0, 1, 'alpha '), row(0, 1, 'beta', { segment: 1 }), row(10, 11, 'alpha'), row(20, 21, 'alpha beta'), row(20, 21, '独立后半', { segment: 1 })])
  const result = await finish(1500, { attached: new Set([quoteTurnKey('s', 0), quoteTurnKey('s', 10)]) })
  expect(result.merged.map(s => `${s.seq}:${s.segment}`).toSorted()).toEqual(['1:0', '1:1'])
  expect(ids(result)).toEqual(['21:0'])
  expect(messages(result)[0]).toMatchObject({ isHit: true, givenSegments: 1, segmentCount: 2 })
})

it('放宽时已附缺词消息隐藏，未附的缺词消息照给', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha'), row(10, 11, 'alpha'), row(20, 21, 'alpha'), row(20, 21, '独立后半', { segment: 1 })])
  expect(retrieval.relaxation.isRelaxed).toBe(true)
  const result = await finish(1500, { attached: new Set([quoteTurnKey('s', 0), quoteTurnKey('s', 10)]) })
  expect(result.merged).toEqual([])
  expect(ids(result)).toEqual(['21:0'])
  expect(messages(result)[0]).toMatchObject({ isHit: true, givenSegments: 1, segmentCount: 2 })
})

it('批量读邻居抛错后保留所有命中，只读一次邻居', async () => {
  const { finish } = await setup([row(0, 1, '邻居', { speaker: 'user' }), row(0, 2, 'alpha beta'), row(20, 21, 'alpha beta')], 'alpha beta gamma')
  const neighbors = vi.spyOn(db, 'neighborsOf').mockImplementation(() => { throw new Error('邻居不可读') })
  const first = await finish()
  expect(ids(first).toSorted()).toEqual(['21:0', '2:0'])
  expect(neighbors).toHaveBeenCalledTimes(1)
  expect(neighbors.mock.calls[0]![1].toSorted((a, b) => a.seq - b.seq)).toEqual([{ sessionId: 's', seq: 2 }, { sessionId: 's', seq: 21 }])
})

it('补读整条消息抛错沿原话失败路径返回', async () => {
  const { retrieve } = await setup([row(0, 1, 'alpha beta')])
  let reads = 0
  probe.beforeExecute = ({ sql }) => {
    if (!sql.includes('seq >= ? AND seq <= ? ORDER BY seq, segment')) return
    reads++
    throw new Error('消息不可读')
  }
  expect(await runPath('dialogue', retrieve, 2000, () => 0)).toEqual({ ok: false, name: 'dialogue', timedOut: false })
  expect(reads).toBe(1)
})

it('收尾时还留一段的命中算节选，只有完全省掉的命中计入省略', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta '), row(0, 1, 'alpha beta', { segment: 1 }), row(20, 21, 'alpha beta', { at: 1 })])
  const result = await finish()
  const refit = result.refit!
  expect(result.fill!.units.map(segment => `${segment.seq}:${segment.segment}`)).toEqual(['1:0', '1:1', '21:0'])
  const partial = refit.reassemble(1, () => true, new Set(), false)
  expect(partial.windows.flatMap(window => window.messages).find(message => message.seq === 1)).toMatchObject({ givenSegments: 1, segmentCount: 2 })
  expect(partial.omitted).toBe(omittedNote(1, false))
  expect(refit.reassemble(0, () => true, new Set(), false).omitted).toBe(omittedNote(2, false))
})

it('消息命中并集供原查询说明使用，缺词时保留部分命中档', async () => {
  const { retrieval, finish } = await setup([row(0, 1, 'alpha '), row(0, 1, 'beta', { segment: 1 })], 'alpha beta gamma')
  expect(retrieval.messages[0]).toMatchObject({ tier: 'partial', matched: ['alpha', 'beta'] })
  expect(retrieval.messages.map(m => m.tier)).toEqual(['partial'])
  expect((await finish()).notes).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
})

it('改动说明文案不改变要给的命中段', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha beta'), row(0, 1, '后半', { segment: 1 })], 'alpha beta gamma')
  const before = await finish()
  retrieval.notes = [DIALOGUE_LOW_COVERAGE_NOTE]
  expect((await finish()).fill!.units).toEqual(before.fill!.units)
  expect(ids(before)).toEqual(['1:0'])
})

it('别处给过的完整段不再给也不计费，会给其余命中段', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha beta'), row(0, 1, 'alpha beta 后半', { segment: 1 })])
  const given = new Set([segmentKey(retrieval.messages[0]!.segments.find(segment => segment.segment === 0)!)])
  const result = await finish(1500, { given })
  expect(ids(result)).toEqual(['1:1'])
  expect(result.fill!.usedTokens).toBe(estimateTokens('alpha beta 后半'))
  expect(result.fill!.omitted).toBe(0)
})

const ANSWER_QUERY = 'alpha beta gamma delta epsilon zeta sigma theta iota kappa lambda'
const FIVE_WORDS = 'alpha beta gamma delta epsilon'

it('检索词出现在另一项内部时，两项都标在命中段上', async () => {
  const { finish } = await setup([row(0, 1, 'beta')], 'beta eta')
  expect(messages(await finish()).map(m => [m.seq, m.matched])).toEqual([[1, ['beta', 'eta']]])
})

it('同轮提问和回答都命中时各给一条，保持命中词、名次输入和正文费用', async () => {
  const answer = FIVE_WORDS + ' 回答'.repeat(80)
  const { finish, retrieval } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, answer)], ANSWER_QUERY)
  const original = structuredClone(retrieval.messages)
  const result = await finish()
  expect(messages(result).map(message => [message.seq, message.isHit, message.matched, message.segments[0]!.text])).toEqual([
    [1, true, FIVE_WORDS.split(' '), FIVE_WORDS], [2, true, FIVE_WORDS.split(' '), answer],
  ])
  expect(retrieval.messages).toEqual(original)
  expect(result.fill!.usedTokens).toBe(estimateTokens(FIVE_WORDS) + estimateTokens(answer))
})

it('回答两段各中四词和五词时两段都给，各自标出自己的词', async () => {
  const { finish } = await setup([row(0, 1, '问题', { speaker: 'user' }), row(0, 2, 'alpha beta gamma delta'), row(0, 2, FIVE_WORDS + ' 解释'.repeat(100), { segment: 1 })], ANSWER_QUERY)
  const answer = messages(await finish()).find(message => message.seq === 2)!
  expect(answer.segments.map(segment => segment.matched)).toEqual([['alpha', 'beta', 'gamma', 'delta'], FIVE_WORDS.split(' ')])
})

it('用户内容命中时，无关助手消息可作为邻居单独给出', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, '无关回答')], ANSWER_QUERY)
  expect(messages(await finish()).map(message => [message.seq, message.isHit, message.matched])).toEqual([[1, true, FIVE_WORDS.split(' ')], [2, false, []]])
})

it('前一用户消息在上下文中时可以给不在上下文的最近用户消息', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, '后来的提问', { speaker: 'user' }), row(0, 3, FIVE_WORDS)], ANSWER_QUERY, [1])
  expect(ids(await finish())).toEqual(['3:0', '2:0'])
})

it('助手在上下文且工具结果关闭时，这两条命中都不输出', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, FIVE_WORDS), row(0, 3, FIVE_WORDS, { speaker: 'tool' })], ANSWER_QUERY, [2], false)
  expect(ids(await finish())).toEqual(['1:0'])
})

it('被剔的常见词可显示，但只按参与放宽的词给消息计命中数', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'common alpha beta gamma', { speaker: 'user' }), row(0, 2, 'common alpha beta'), row(0, 3, 'alpha beta gamma'), ...Array.from({ length: 50 }, (_, i) => row(100, 101 + i, 'common'))], 'common alpha beta gamma delta epsilon zeta sigma theta iota')
  expect(retrieval.relaxation.commonTerms).toEqual(['common'])
  expect(retrieval.messages.map(message => [message.seq, message.matchedTermCount])).toEqual([[3, 3], [1, 3], [2, 2]])
  expect((await finish()).fill!.units.filter(segment => segment.isHit).map(segment => segment.seq)).toEqual([3, 1, 2])
})

it('助手只含被剔的常见词时只作为邻居，命中词只标在真正命中的消息上', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha beta gamma', { speaker: 'user' }), row(0, 2, 'common'), ...Array.from({ length: 50 }, (_, i) => row(100, 101 + i, 'common'))], 'common alpha beta gamma delta epsilon zeta sigma theta iota')
  expect(retrieval.relaxation.commonTerms).toEqual(['common'])
  const result = await finish()
  expect(messages(result).map(message => [message.seq, message.isHit, message.matched])).toEqual([[1, true, ['alpha', 'beta', 'gamma']], [2, false, []]])
  expect(renderDialogueSearch(result)).not.toContain('问：')
})

it('命中正文等于已显示记忆时从略且免计预算', async () => {
  const { finish } = await setup([row(0, 1, FIVE_WORDS, { speaker: 'user' }), row(0, 2, FIVE_WORDS)], ANSWER_QUERY)
  const result = await finish(1500, { related: new Map([[quoteTurnKey('s', 0), { label: '已有记忆', content: FIVE_WORDS }]]) })
  expect(ids(result).toSorted()).toEqual(['1:0', '2:0'])
  expect(messages(result).map(message => message.segments[0]!.text)).toEqual([SAME_AS_MEMORY_NOTE, SAME_AS_MEMORY_NOTE])
  expect(result.fill!.usedTokens).toBe(0)
})

it('放宽后命中段保留真实正文，两端空白和内部换行照原文计费', async () => {
  const text = ' \n alpha\n答 \t\n'
  const { finish } = await setup([row(0, 1, text, { speaker: 'user' })], 'alpha beta gamma')
  const result = await finish()
  expect(messages(result)[0]!.segments[0]!.text).toBe(text)
  expect(result.fill!.usedTokens).toBe(estimateTokens(text))
})

it.each([false, true])('助手命中数并列为 %s 时，装填阶段也不会再次查分', async tied => {
  const { finish } = await setup([row(0, 1, '提问', { speaker: 'user' }), row(0, 2, 'alpha beta'), row(0, 3, tied ? 'alpha beta ' + '长'.repeat(100) : 'alpha')], 'alpha beta gamma delta epsilon')
  const queries = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  const { result: pending, statements } = probe.record(() => finish())
  const result = await pending
  expect(result.fill!.units.filter(segment => segment.isHit).map(segment => segment.seq)).toEqual([2, 3])
  expect(statements.filter(s => s.sql.includes('bm25('))).toHaveLength(0)
  expect(queries).not.toHaveBeenCalled()
})

it('已附命中随附原话去留计省略，独立回收只删独立段', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, '工具占位', { speaker: 'tool' }), row(20, 21, 'alpha beta'), row(20, 21, 'alpha beta', { segment: 1 }), row(40, 41, 'alpha beta')])
  const result = await finish(1500, { attached: new Set([quoteTurnKey('s', 0)]) })
  expect(result.merged.map(s => s.seq)).toEqual([1])
  expect(result.fill!.units.filter(segment => segment.isHit).map(s => s.seq).toSorted()).toEqual([21, 21, 41])
  const attachedKeys = new Set(result.merged.map(segmentKey))
  const refit = result.refit!
  expect(refit.reassemble(1, () => true, attachedKeys, true).omitted).toBe(omittedNote(1, false))
  expect(refit.reassemble(0, () => true, attachedKeys, true).omitted).toBe(omittedNote(2, false))
  expect(refit.reassemble(0, () => true, new Set(), false).omitted).toBe(omittedNote(3, false))
})

describe('补位消息的装填', () => {
  type Retrieval = Awaited<ReturnType<typeof setup>>['retrieval']
  /** 同一次检索拿掉补位消息，就是补位前的输入。 */
  const withoutFill = (retrieval: Retrieval): Retrieval => ({ ...retrieval, messages: retrieval.messages.slice(0, retrieval.messages.length - retrieval.fillCount), fillCount: 0 })
  /** 补位前后各装一次，用同样的预算和融合输入。 */
  async function both(rows: Row[], budget: number, input: DialogueFusionInput = {}, query = 'alpha beta') {
    const { retrieval, deps } = await setup(rows, query)
    expect(retrieval.fillCount).toBeGreaterThan(0)
    const run = (r: Retrieval) => finishDialogue(r, { ...deps, budget: () => budget }, input)
    return { before: await run(withoutFill(retrieval)), after: await run(retrieval), retrieval }
  }
  /** 全中的回答前面那条提问只含 alpha，是补位候选；隔开很远还有一条只含 beta 的补位消息。 */
  const ANSWER_ROWS = [
    row(0, 1, 'alpha 该怎么配', { speaker: 'user' }), row(0, 2, 'alpha beta 这样配'), row(0, 3, '谢谢', { speaker: 'user' }),
    row(20, 21, '后来呢', { speaker: 'user' }), row(20, 22, 'beta 后来又改了'), row(20, 23, '好', { speaker: 'user' }),
  ]

  it('全中消息的前一条是补位候选时照旧作为前后轮给出，全中那批的窗口和说明补位前后逐字相同', async () => {
    const { before, after } = await both(ANSWER_ROWS, 1500)
    expect(before.windows[0]!.messages.map(message => [message.seq, message.isHit])).toEqual([[1, false], [2, true], [3, false]])
    expect(after.windows.slice(0, before.windows.length)).toEqual(before.windows)
    expect(after.windows.slice(before.windows.length).map(window => window.messages.map(message => [message.seq, message.isHit]))).toEqual([[[21, false], [22, true], [23, false]]])
    expect(after.notes).toEqual(before.notes)
    expect([after.omitted, after.givenBefore]).toEqual([before.omitted, before.givenBefore])
  })

  it('记忆把一条长补位消息抬到第一名时，它也只用全中那批装完后剩下的预算，装不下就不给', async () => {
    // 全中那批约一百 token，补位消息约两百四十 token，合起来超过三百的预算
    const rows = [ANSWER_ROWS[0]!, row(0, 2, 'alpha beta ' + '答'.repeat(150)), ANSWER_ROWS[2]!, row(20, 22, 'beta ' + '长'.repeat(400))]
    const memory = { name: 'memory', items: [{ id: 'm', target: quoteTurnKey('s', 20), rank: 1 }] }
    const { before, after, retrieval } = await both(rows, 300, { memory })
    expect(before.windows.flatMap(window => window.messages).map(message => message.seq)).toEqual([1, 2, 3])
    expect(renderDialogueSearch(after)).toBe(renderDialogueSearch(before))
    // 预算够时补位消息排在全中那批后面给出
    const { deps } = await setup(rows)
    const roomy = await finishDialogue(retrieval, { ...deps, budget: () => 1500 }, { memory })
    expect(roomy.windows.map(window => window.messages.filter(message => message.isHit).map(message => message.seq))).toEqual([[2], [22]])
    expect(roomy.windows.map(window => window.rank)).toEqual([1, 0])
  })

  it('全中那批有命中装不下时，更短的补位消息也不装', async () => {
    const rows = [...ANSWER_ROWS.slice(0, 3), ...[4, 5, 6, 7].map(seq => row(0, seq, '闲话', { speaker: 'user' })), row(10, 12, 'alpha beta ' + '长'.repeat(300)), row(10, 12, 'alpha beta ' + '长'.repeat(300), { segment: 1 }), ...[13, 14, 15, 16].map(seq => row(10, seq, '闲话', { speaker: 'user' })), ANSWER_ROWS[4]!]
    const { before, after } = await both(rows, 300)
    expect(before.fill!.usedTokens).toBeLessThan(250)
    expect(after.windows.flatMap(window => window.messages).some(message => message.seq === 22)).toBe(false)
    expect(renderDialogueSearch(after)).toBe(renderDialogueSearch(before))
  })

  const vectorHit = (gen: number, seq: number) => ({
    deadline: Infinity, hits: [{ sessionId: 's', revision: db.session(gen, 's')!.revision, seq, segment: 0 }],
  })

  it('向量也找到的补位消息仍和全中那批一起按名次装，装不下计入没有列出的条数', async () => {
    const rows = [ANSWER_ROWS[0]!, row(0, 2, 'alpha beta ' + '答'.repeat(150)), ANSWER_ROWS[2]!, row(20, 22, 'beta ' + '长'.repeat(400))]
    const { retrieval, deps } = await setup(rows)
    const semantic = vectorHit(retrieval.evidence.gen, 22)
    const run = (r: Retrieval) => finishDialogue(r, { ...deps, budget: () => 300 }, { semantic })
    const before = await run(withoutFill(retrieval))
    const after = await run(retrieval)
    expect(before.omitted).toBe(omittedNote(1, false))
    expect(renderDialogueSearch(after)).toBe(renderDialogueSearch(before))
  })

  it('向量也找到的补位消息不靠补位多拿原查询那一路的分数：全中五条都是仅子串命中时，名次不变，补位保留关键词证据', async () => {
    // 「写锁」在「抄写锁定」里只是跨词边界的子串，全中那批都是仅子串档；每处后面隔四条闲话，互不合窗
    const group = (turn: number, text: string) => [row(turn, turn + 1, text), ...[2, 3, 4, 5].map(k => row(turn, turn + k, '闲话', { speaker: 'user' }))]
    const rows = [...Array.from({ length: 5 }, (_, i) => group(i * 10, '抄写锁定 timeout 第' + i + '处')).flat(), ...group(100, 'timeout 另一回')]
    const { retrieval, deps } = await setup(rows, '写锁 timeout')
    expect(retrieval.fillCount).toBeGreaterThan(0)
    const semantic = vectorHit(retrieval.evidence.gen, 101)
    const run = (r: Retrieval) => finishDialogue(r, { ...deps, budget: () => 3000 }, { semantic })
    const before = await run(withoutFill(retrieval))
    const after = await run(retrieval)
    expect(after.windows.map(window => [window.rank, window.messages.filter(message => message.isHit).map(message => message.seq)]))
      .toEqual(before.windows.map(window => [window.rank, window.messages.filter(message => message.isHit).map(message => message.seq)]))
    const note = '这几条按意思相近（向量近似）找到，按查询词没有排进候选（s#101）。\n'
    expect(renderDialogueSearch(before)).toContain(note)
    expect(renderDialogueSearch(before)).toContain('timeout 另一回 命中：timeout〔引用 s#101〕')
    expect(renderDialogueSearch(after)).toBe(renderDialogueSearch(before).replace(note, ''))
  })

  it('记忆投到同一轮时先投补位那批以外的消息：向量找到的消息不因同轮多了补位消息而丢掉记忆那份分', async () => {
    const group = (turn: number, text: string) => [row(turn, turn + 1, text), ...[2, 3, 4, 5].map(k => row(turn, turn + k, '闲话', { speaker: 'user' }))]
    const rows = [...Array.from({ length: 5 }, (_, i) => group(i * 10, '抄写锁定 timeout 第' + i + '处')).flat(),
      row(500, 501, 'timeout 只有一项'), row(500, 502, 'gamma 向量找到的'), ...[503, 504, 505].map(seq => row(500, seq, '闲话', { speaker: 'user' }))]
    const { retrieval, deps } = await setup(rows, '写锁 timeout')
    expect(retrieval.messages.slice(retrieval.messages.length - retrieval.fillCount).map(message => message.seq)).toContain(501)
    const semantic = vectorHit(retrieval.evidence.gen, 502)
    const memory = { name: 'memory', items: [{ id: 'm', target: quoteTurnKey('s', 500), rank: 1 }] }
    const run = (r: Retrieval) => finishDialogue(r, { ...deps, budget: () => 3000 }, { semantic, memory })
    const before = await run(withoutFill(retrieval))
    const after = await run(retrieval)
    const hitsOf = (result: Result) => result.windows.map(window => window.messages.filter(message => message.isHit).map(message => message.seq))
    expect(hitsOf(before).flat()).toContain(502)
    expect(hitsOf(after).slice(0, hitsOf(before).length)).toEqual(hitsOf(before))
  })

  it('整次输出字数上限先减补位段：只减补位段就够时不出上限说明，全中那批一段不少', async () => {
    const { before, after } = await both(ANSWER_ROWS, 1500)
    expect(after.fill!.units.length).toBeGreaterThan(before.fill!.units.length)
    const finalize = (dialogue: Result, chars: number) => renderSearchResult(finalizeSearch({ hits: [], dialogue, onlyDialogue: true }, { chars, threshold: { kind: 'none' }, configuredChars: chars }, renderSearchResult))
    const unlimited = finalize(before, 1_000_000)
    // 上限正好等于补位前的输出：补位前不降级，补位后减掉补位段就回到补位前
    expect(finalize(before, [...unlimited].length)).toBe(unlimited)
    expect(finalize(after, [...unlimited].length)).toBe(unlimited)
    // 上限再紧一点、补位前也要减全中的段：补位后减完补位段再减同样的段，说明里的段数只计全中那批
    const tight = finalize(before, [...unlimited].length - 1)
    expect(tight).toMatch(/本次输出上限 \d+ 字：\d+ 段其他原话已省略/)
    expect(finalize(after, [...unlimited].length - 1)).toBe(tight)
  })

  it('全中那批占满窗口时补位消息一条不给，没有列出的条数只计全中那批', async () => {
    // 全中比窗口上限多两处、三处补位，每处后面隔四条闲话，互不合窗
    const group = (turn: number, text: string) => [row(turn, turn + 1, text), ...[2, 3, 4, 5].map(k => row(turn, turn + k, '闲话', { speaker: 'user' }))]
    const rows = [
      ...Array.from({ length: DIALOGUE_MAX_WINDOWS + 2 }, (_, i) => group(i * 10, 'alpha beta 第' + i + '处')).flat(),
      ...Array.from({ length: 3 }, (_, i) => group(200 + i * 10, 'alpha 只有一项 ' + i)).flat(),
    ]
    const { before, after } = await both(rows, 1500)
    expect(before.omitted).toBe(omittedNote(2, false))
    expect(after.windows).toEqual(before.windows)
    expect([after.omitted, after.notes]).toEqual([before.omitted, before.notes])
  })

  it('全中那批是仅子串命中时，记忆把补位消息抬到第一名也照旧给仅子串那句说明', async () => {
    // 「写锁」在「抄写锁定」里只是跨词边界的子串
    const rows = [row(0, 2, '抄写锁定 timeout'), ...[3, 4, 5, 6].map(seq => row(0, seq, '闲话', { speaker: 'user' })), row(20, 22, 'timeout 另一回')]
    const memory = { name: 'memory', items: [{ id: 'm', target: quoteTurnKey('s', 20), rank: 1 }] }
    const { before, after } = await both(rows, 1500, { memory }, '写锁 timeout')
    expect(before.notes).toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
    expect(after.windows.map(window => window.rank)).toEqual([1, 0])
    expect(after.notes).toEqual(before.notes)
  })

  it('整词全中的消息给过全文、只给出仅子串那条时照旧给仅子串那句说明', async () => {
    const { retrieval, deps } = await setup([row(0, 2, '写锁 timeout'), row(20, 22, '抄写锁定 timeout')], '写锁 timeout')
    const finish = (wasGiven?: (segment: { seq: number }) => boolean) => finishDialogue(retrieval, { ...deps, budget: () => 1500 }, wasGiven ? { wasGiven } : {})
    expect((await finish()).notes).not.toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
    expect((await finish(segment => segment.seq === 2)).notes).toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
  })

  it('本会话给过全文的补位消息不列进已给过的说明', async () => {
    const wasGiven = (segment: { seq: number }) => segment.seq === 22
    const { before, after } = await both(ANSWER_ROWS, 1500, { wasGiven })
    expect(after.windows).toEqual(before.windows)
    expect([after.givenBefore, after.omitted, after.notes]).toEqual([before.givenBefore, before.omitted, before.notes])
  })

  it('收尾缩减删掉的补位消息不计入没有列出的条数', async () => {
    const { after } = await both(ANSWER_ROWS, 1500)
    const refit = after.refit!
    const units = after.fill!.units.map(unit => [unit.seq, unit.isHit])
    expect(units).toEqual([[2, true], [1, false], [3, false], [22, true], [21, false], [23, false]])
    expect(refit.reassemble(3, () => true, new Set(), false).omitted).toBeUndefined()
    expect(refit.reassemble(0, () => true, new Set(), false).omitted).toBe(omittedNote(1, false))
  })
})
