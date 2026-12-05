import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore, type DialogueSegmentInput } from '../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../src/tools/dialogue-catchup.ts'
import { createContextFilter, finishDialogue, retrieveDialogue, renderDialogueSearch } from '../src/tools/dialogue-search.ts'
import type { DialogueFusionInput, DialogueSearchDeps } from '../src/tools/dialogue-search.ts'
import { renderSearchResult, type SearchContext } from '../src/tools/search.ts'
import { finalizeSearch } from '../src/tools/search-budget.ts'
import { DIALOGUE_AS_DATA_NOTE } from '../src/search/dialogue-format.ts'
import { sourceHost, sessionLog, user } from './helpers/source-host.ts'
import { quoteTurnKey } from '../src/search/memory-quotes.ts'
import { sqliteProbe, type SqliteProbe } from './helpers/sqlite-probe.ts'
const LOG = { info() {}, warn() {}, error() {} }
let dir: string
let db: DialogueRecordStore
let probe: SqliteProbe
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-fill-')); probe = sqliteProbe(); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => probe.module }) })
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })
type Row = Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput> & { sessionId?: string }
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
  const sessionIds = [...new Set(rows.map(row => row.sessionId ?? 's'))]
  for (const id of sessionIds) add(id, rows.filter(row => (row.sessionId ?? 's') === id))
  add('filler', Array.from({ length: 100 }, (_, i) => ({ seq: i, turnSeq: i, text: '无关内容' })))
  db.completeBuild(gen)
  const host = { ...sourceHost({ ...Object.fromEntries([...sessionIds, 'filler'].map(id => [id, sessionLog([user(1, '无关')])])) }), listSessions: async () => [...sessionIds, 'filler'].map(id => ({ id, cwd: '/proj', isSubagent: false, isLive: false })), sessionTitleOf: async (id: string) => '标题' + id }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspaceOf = async (cwd: string | undefined) => cwd
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspaceOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const deps: DialogueSearchDeps = { store: db, host, noReview, workspaceOf, catchup, tokenizer: async () => tokenizer, includeTools: () => includeTools, hasBackgroundTimer: () => true }
  const context: SearchContext = { workspacePath: '/proj', session: { id: 's', lastSeq: 10000, handle: { surface: { nodes } } } }
  const retrieval = await retrieveDialogue({ query }, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready' || !('candidates' in retrieval)) throw new Error('未就绪')
  const ordered = [...retrieval.candidates].sort((a, b) => a.turnSeq - b.turnSeq).map((turn, rank) => ({ ...turn, rank }))
  const finish = (budget = 1500, input: DialogueFusionInput = {}) => finishDialogue(retrieval, { ...deps, budget: () => budget }, { candidates: ordered, ...input })
  return { finish, retrieval, ordered, deps, tokenizer, context }
}
const row = (turnSeq: number, seq: number, text: string, extra: Partial<Row> = {}): Row => ({ turnSeq, seq, text, ...extra })

it('名次跨会话交替时按甲乙甲输出，只合并名次相邻的同会话标题', async () => {
  const { finish, ordered } = await setup([
    row(0, 1, 'alpha beta', { sessionId: 'a' }), row(10, 11, '隔开的背景', { sessionId: 'a', speaker: 'user' }), row(20, 21, 'alpha beta', { sessionId: 'a' }),
    row(10, 11, 'alpha beta', { sessionId: 'b' }), row(30, 31, 'alpha beta', { sessionId: 'a' }),
  ])
  const order = [['a', 0], ['b', 10], ['a', 20], ['a', 30]]
  const candidates = order.map(([id, seq], rank) => ({ ...ordered.find(t => t.sessionId === id && t.turnSeq === seq)!, rank }))
  const result = await finish(1500, { candidates })
  expect(result.groups.map(g => g.sessionId)).toEqual(['a', 'b', 'a'])
  const text = renderDialogueSearch(result)
  expect(text.match(/标题a/g)).toHaveLength(2)
  expect(text.indexOf('a#1')).toBeLessThan(text.indexOf('b#11'))
  expect(text.indexOf('b#11')).toBeLessThan(text.indexOf('a#21'))
  expect(text.indexOf('a#21')).toBeLessThan(text.indexOf('a#31'))
})

it('一轮内按序号显示背景和命中，只有命中消息在引用前列词', async () => {
  const { finish } = await setup([row(0, 1, '先问', { speaker: 'user' }), row(0, 2, 'beta alpha')])
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：先问〔引用 s#1〕')
  expect(text).toContain('助手：beta alpha 命中：alpha、beta〔引用 s#2〕')
  expect(text.indexOf('s#1')).toBeLessThan(text.indexOf('s#2'))
  expect(text.match(/命中：/g)).toHaveLength(1)
})

it('完整背景同时是后面轮的命中时仍标出命中词', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, 'alpha beta', { speaker: 'user' })])
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：alpha beta 命中：alpha、beta〔引用 s#11〕')
  expect(text.match(/s#11/g)).toHaveLength(1)
})

it('一小截及截断背景都带节选引用，提问行紧挨片段前且没有单独标注', async () => {
  const { finish } = await setup([row(0, 1, '背景'.repeat(300), { speaker: 'user' }), row(0, 2, 'alpha beta'), row(10, 11, '隔轮'), row(20, 21, '后面的提问', { speaker: 'user' }), row(20, 22, 'alpha ' + '答'.repeat(400))], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('可用 memory_source 带上引用 s#1 看更多内容）')
  expect(text).toContain('问：后面的提问\n助手：alpha ')
  expect(text).toContain('命中：alpha（节选，这条消息共 1 段，可用 memory_source 带上引用 s#22 看更多内容）')
  expect(text.split('\n').find(line => line.startsWith('问：'))).toBe('问：后面的提问')
})

it('没有助手命中的片段不加提问行，但仍标节选', async () => {
  const { finish } = await setup([row(0, 1, 'alpha', { speaker: 'user' }), row(0, 2, '没有命中的回答')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).not.toContain('问：')
  expect(text).toContain('命中：alpha（节选，这条消息共 1 段，可用 memory_source 带上引用 s#1 看更多内容）')
})

it('放宽计数来自范围内消息，候选之外的命中也计入并点名常见词', async () => {
  const { finish, retrieval } = await setup(Array.from({ length: 80 }, (_, i) => row(i * 10, i * 10 + 1, i === 0 ? 'alpha beta' : 'alpha')), 'alpha beta gamma')
  expect(retrieval.hits.length).toBeLessThan(80)
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('没有一条消息含全部关键词，以下按含词多少排。')
  expect(text).toContain('各关键词在范围内出现的消息条数：alpha 80 条、beta 1 条、gamma 0 条（含这次对话）。')
  expect(text).toContain('范围内一条都没命中的：gamma。')
  expect(text).toContain('太常见、没有用来放宽的：alpha。')
  expect(text).toContain('命中：alpha、beta')
})

it.each([5, 70])('首轮有 %s 个缺词轮时说明总数，候选截过则写至少', async count => {
  const { finish, retrieval } = await setup(Array.from({ length: count }, (_, i) => row(i * 10, i * 10 + 1, 'alpha')), 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain(count === 5 ? '共 5 轮只含部分关键词，下面只列前 3 轮。' : '至少 50 轮只含部分关键词，下面只列前 3 轮。')
  expect(retrieval.candidates).toHaveLength(count === 5 ? 5 : 50)
})

it('第一名跨段凑齐时用凑齐说明，命中词并集按原查询顺序显示', async () => {
  const { finish } = await setup([row(0, 1, 'beta'), row(0, 1, 'alpha', { segment: 1 })])
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('没有一段原话同时含全部关键词，排第一的那条消息在不同段里含全部关键词，其余按含词多少排。')
  expect(text).not.toContain('有的不是完整的词')
  expect(text).toContain('命中：alpha、beta')
})

it('放宽说明和消息条数在命中全附到记忆时仍然显示', async () => {
  const { finish, ordered } = await setup([row(0, 1, 'alpha'), row(0, 1, 'beta', { segment: 1 })])
  const result = await finish(1500, { attached: new Set(ordered.map(t => quoteTurnKey(t.sessionId, t.turnSeq))) })
  expect(result.groups).toEqual([])
  const text = renderDialogueSearch(result)
  expect(text).toContain('没有一条消息含全部关键词，以下按含词多少排。')
  expect(text).toContain('alpha 1 条、beta 1 条')
})

it.each([false, true])('当前会话上下文可读为 %s 时，只有参与范围统计才说明含这次对话', async readable => {
  const { deps, context } = await setup([row(0, 1, 'alpha')], 'alpha beta')
  context.session.handle = readable ? { surface: { nodes: [] } } : {}
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, deps, createContextFilter(context))
  if (!('candidates' in retrieval)) throw new Error('未就绪')
  const text = renderDialogueSearch(await finishDialogue(retrieval, deps))
  expect(text.includes('（含这次对话）')).toBe(readable)
  expect(text.includes('这次没查当前会话更早的内容')).toBe(!readable)
})

it.each(['missing', 'missing absent'])('追平后查询 %s 零命中时给没有找到和范围消息条数', async query => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], query)
  retrieval.isComplete = true
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('过往对话里没有找到。')
  expect(text).toContain('各关键词在范围内出现的消息条数：missing 0 条')
  expect(text).toContain('范围内一条都没命中的：')
})

it('没追平且零命中时保留覆盖说明而不说没有找到', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], 'missing')
  retrieval.isComplete = false
  retrieval.notes = ['对话记录库还没追完，覆盖时间暂不可用。']
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('对话记录库还没追完，覆盖时间暂不可用。')
  expect(text).not.toContain('过往对话里没有找到。')
})

it('开头按覆盖与分词及上下文说明、排序、条数、省略的顺序输出', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha'), row(0, 1, 'beta ' + '余'.repeat(600), { segment: 1 }), row(20, 21, 'alpha')], 'alpha beta')
  retrieval.notes = ['覆盖说明', '分词说明', '这次没查当前会话更早的内容']
  const result = await finish(300)
  const text = renderDialogueSearch(result)
  const lines = ['覆盖说明', '分词说明', '这次没查当前会话更早的内容', '没有一段原话同时含全部关键词', '各关键词在范围内出现的消息条数', '轮只放了一部分']
  for (let i = 1; i < lines.length; i++) expect(text.indexOf(lines[i - 1]!)).toBeLessThan(text.indexOf(lines[i]!))
})

it('被截的助手段命中词取整条消息并集，含未截到的另一段和常见词', async () => {
  const { finish } = await setup([row(0, 1, 'beta'), row(0, 1, 'alpha', { segment: 1 })], 'alpha beta gamma delta epsilon')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('命中：alpha、beta（节选')
})

it('只有独立原话时渲染层不写引用说明，由输出收尾写一次', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta')])
  const dialogue = await finish()
  expect(renderDialogueSearch(dialogue)).not.toContain(DIALOGUE_AS_DATA_NOTE)
  const text = renderSearchResult(finalizeSearch({ hits: [], dialogue, onlyDialogue: true }, undefined, renderSearchResult))
  expect(text.split(DIALOGUE_AS_DATA_NOTE)).toHaveLength(2)
  expect(text).toContain(DIALOGUE_AS_DATA_NOTE + '\n<past-dialogue>')
})

it('同轮背景虽也含检索词，但没有作为另一轮代表命中时不加命中标注', async () => {
  const { finish } = await setup([row(0, 1, 'alpha', { speaker: 'user' }), row(0, 2, 'alpha beta')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：alpha〔引用 s#1〕')
  expect(text).toContain('助手：alpha beta 命中：alpha、beta〔引用 s#2〕')
  expect(text.match(/命中：/g)).toHaveLength(1)
})

it('没有放宽的全词结果不加排序、条数或缺词轮数说明', async () => {
  const full = await setup([row(0, 1, 'alpha beta')])
  const text = renderDialogueSearch(await full.finish())
  expect(text).not.toContain('以下按')
  expect(text).not.toContain('各关键词')
  expect(text).not.toContain('下面只列前')
})

it('当前会话在范围内时，含这次对话的括注放在消息条数句号前', async () => {
  const { finish } = await setup([row(0, 1, 'alpha')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('各关键词在范围内出现的消息条数：alpha 1 条、beta 0 条、gamma 0 条（含这次对话）。范围内一条都没命中的：beta、gamma。')
  expect(text).not.toContain('。（含这次对话）')
})

it('没追平且两个检索项都未命中时只给覆盖说明，不断言零条或不存在', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], 'missing absent')
  retrieval.isComplete = false
  retrieval.notes = ['对话记录库还没追完，覆盖时间暂不可用。']
  expect(retrieval.relaxation.isRelaxed).toBe(true)
  expect(retrieval.hits).toEqual([])
  const text = renderDialogueSearch(await finish())
  expect(text).not.toContain('0 条')
  expect(text).not.toContain('一条都没命中')
  expect(text).not.toContain('没有找到')
  expect(text).toBe('对话记录库还没追完，覆盖时间暂不可用。')
})

it('没追平但放宽已有命中时仍列范围条数和零命中检索项', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], 'alpha absent')
  retrieval.isComplete = false
  retrieval.notes = ['对话记录库还没追完，覆盖时间暂不可用。']
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('对话记录库还没追完，覆盖时间暂不可用。')
  expect(text).toContain('alpha 1 条、absent 0 条')
  expect(text).toContain('范围内一条都没命中的：absent。')
  expect(text).toContain('〔引用 s#1〕')
})
