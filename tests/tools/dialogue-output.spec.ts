import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { createContextFilter, DIALOGUE_CANDIDATE_LIMIT, finishDialogue, retrieveDialogue, renderDialogueSearch } from '../../src/tools/dialogue-search.ts'
import type { DialogueFusionInput, DialogueSearchDeps } from '../../src/tools/dialogue-search.ts'
import { renderSearchResult, type SearchContext } from '../../src/tools/search.ts'
import { finalizeSearch } from '../../src/tools/search-budget.ts'
import { DIALOGUE_AS_DATA_NOTE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_SEGMENT_GAP, omittedNote } from '../../src/search/dialogue-format.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { sourceHost, sessionLog, user } from '../helpers/source-host.ts'
import { quoteTurnKey } from '../../src/search/memory-quotes.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
const LOG = { info() {}, warn() {}, error() {} }
const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-output-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
afterEach(async () => { for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
type Row = Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput> & { sessionId?: string }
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
  const sessionIds = [...new Set(rows.map(row => row.sessionId ?? 's'))]
  for (const id of sessionIds) add(id, rows.filter(row => (row.sessionId ?? 's') === id))
  add('filler', Array.from({ length: 100 }, (_, i) => ({ seq: i, turnSeq: i, text: '无关内容' })))
  db.completeBuild(gen)
  const host = { ...sourceHost({ ...Object.fromEntries([...sessionIds, 'filler'].map(id => [id, sessionLog([user(1, '无关')])])) }), listSessions: async () => [...sessionIds, 'filler'].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })), sessionTitleOf: async (id: string) => '标题' + id }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  catchups.push(catchup)
  const deps: DialogueSearchDeps = { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), host, noReview, workspacesOf, catchup, tokenizer: async () => tokenizer, includeTools: () => includeTools, hasBackgroundTimer: () => true }
  const context: SearchContext = { workspacePath: '/proj', session: { id: 's', lastSeq: 10000, ...readsOf({ surface: { nodes } }) } }
  const retrieval = await retrieveDialogue({ query }, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const finish = (budget = 1500, input: DialogueFusionInput = {}) => finishDialogue(retrieval, { ...deps, budget: () => budget }, input)
  return { finish, retrieval, deps, context }
}
const row = (turnSeq: number, seq: number, text: string, extra: Partial<Row> = {}): Row => ({ turnSeq, seq, text, ...extra })

it('不同会话的窗口按名次交替，只有连续的同会话窗口共用标题', async () => {
  const { finish } = await setup([
    row(0, 1, 'alpha beta', { sessionId: 'a', at: 400 }),
    row(10, 11, 'alpha beta', { sessionId: 'b', at: 300 }),
    row(20, 21, 'alpha beta', { sessionId: 'a', at: 200 }),
    row(30, 31, 'alpha beta', { sessionId: 'a', at: 100 }),
    ...[2, 3, 4, 5, 22, 23, 24, 25].map(seq => row(0, seq, '隔开的原话', { sessionId: 'a', speaker: 'user' })),
  ])
  const result = await finish()
  expect(result.windows.map(window => window.sessionId)).toEqual(['a', 'b', 'a', 'a'])
  const text = renderDialogueSearch(result)
  expect(text.match(/标题a/g)).toHaveLength(2)
  expect(text.indexOf('a#1〕')).toBeLessThan(text.indexOf('b#11'))
  expect(text.indexOf('b#11')).toBeLessThan(text.indexOf('a#21〕'))
  expect(text.indexOf('a#21〕')).toBeLessThan(text.indexOf('a#31〕'))
  expect(text.slice(text.indexOf('a#21〕'), text.indexOf('a#31〕'))).toContain(DIALOGUE_SEGMENT_GAP)
})

it('同窗按序号显示邻居和命中，只有命中消息在引用前列词', async () => {
  const { finish } = await setup([row(0, 1, '先问', { speaker: 'user' }), row(0, 2, 'beta alpha')])
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：先问〔引用 s#1〕')
  expect(text).toContain('助手：beta alpha 命中：alpha、beta〔引用 s#2〕')
  expect(text.indexOf('s#1')).toBeLessThan(text.indexOf('s#2'))
  expect(text.match(/命中：/g)).toHaveLength(1)
})

it('邻居本身同时命中时按命中标词且只出现一次', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta'), row(10, 11, 'alpha beta', { speaker: 'user' })])
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：alpha beta 命中：alpha、beta〔引用 s#11〕')
  expect(text.match(/s#11/g)).toHaveLength(1)
})

it('多段命中和截断邻居带自己的节选引用，邻近用户原话单独成行', async () => {
  const { finish } = await setup([
    row(0, 1, '背'.repeat(300), { speaker: 'user' }), row(0, 1, '邻居第二段', { speaker: 'user', segment: 1 }),
    row(0, 2, 'alpha beta'), row(10, 11, '隔轮'), row(20, 21, '后面的提问', { speaker: 'user' }),
    row(20, 22, 'alpha ' + '答'.repeat(400)), row(20, 22, '没有命中的后半', { segment: 1 }),
  ], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('背'.repeat(200) + '…〔引用 s#1〕（节选：这条消息共 2 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）')
  // 被节选的消息只在节选说明里带一次引用
  expect(text.match(/〔引用 s#1〕/g)).toHaveLength(1)
  expect(text).toContain('用户：后面的提问〔引用 s#21〕\n助手：alpha ' + '答'.repeat(400))
  expect(text).toContain('命中：alpha〔引用 s#22〕（节选：这条消息共 2 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）')
  expect(text.match(/〔引用 s#22〕/g)).toHaveLength(1)
  expect(text).not.toContain('问：')
})

it('单段用户命中给全文，无关助手消息作为邻居照常引用', async () => {
  const { finish } = await setup([row(0, 1, 'alpha', { speaker: 'user' }), row(0, 2, '没有命中的回答')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：alpha 命中：alpha〔引用 s#1〕')
  expect(text).toContain('助手：没有命中的回答〔引用 s#2〕')
  expect(text).not.toContain('问：')
  expect(text).not.toContain('节选')
})

it('放宽计数来自范围内消息，候选之外的命中也计入并点名常见词', async () => {
  const { finish, retrieval } = await setup(Array.from({ length: 80 }, (_, i) => row(i * 10, i * 10 + 1, i === 0 ? 'alpha beta' : 'alpha')), 'alpha beta gamma')
  expect(retrieval.messages).toHaveLength(1)
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('没有一条消息含全部关键词，已放宽成找含部分关键词的消息。')
  expect(text).toContain('各关键词在范围内出现的消息条数：alpha 80 条、beta 1 条、gamma 0 条（计数包含当前上下文里的消息）。')
  expect(text).toContain('范围内一条都没命中的：gamma。')
  expect(text).toContain('太常见、没有用来放宽的：alpha。')
  expect(text).toContain('命中：alpha、beta')
})

it.each([5, 70, DIALOGUE_CANDIDATE_LIMIT + 1])('首轮有 %s 条缺词消息时保留候选池上限，不加缺词条数说明', async count => {
  const { finish, retrieval } = await setup(Array.from({ length: count }, (_, i) => row(i * 10, i * 10 + 1, 'alpha')), 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).not.toContain('只含部分关键词')
  expect(text).not.toContain('下面只列前')
  expect(retrieval.messages).toHaveLength(Math.min(count, DIALOGUE_CANDIDATE_LIMIT))
  expect(retrieval.relaxation.partialMessages).toBe(Math.min(count, DIALOGUE_CANDIDATE_LIMIT))
  expect(retrieval.relaxation.isLimited).toBe(count > DIALOGUE_CANDIDATE_LIMIT)
})

it('第一名在不同段里含全部词时按全中给出、不加放宽说明，候选按查询顺序、展示按给出的段序合并命中词', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'beta '), row(0, 1, 'alpha', { segment: 1 })])
  expect(retrieval.messages[0]!.matched).toEqual(['alpha', 'beta'])
  const result = await finish()
  expect(result.windows[0]!.messages[0]!.matched).toEqual(['beta', 'alpha'])
  const text = renderDialogueSearch(result)
  expect(retrieval.relaxation.isRelaxed).toBe(false)
  expect(text).not.toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect(text).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
  expect(text).not.toContain('有的不是完整的词')
  expect(text).toContain('命中：beta、alpha〔引用 s#1〕')
})

it('放宽后命中全附到记忆时消息条数仍然显示，已附的缺词消息不触发放宽说明', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha'), row(0, 2, 'beta')])
  const result = await finish(1500, { attached: new Set(retrieval.messages.map(message => quoteTurnKey(message.sessionId, message.turnSeq))) })
  expect(result.windows).toEqual([])
  expect(result.merged).toEqual([])
  const text = renderDialogueSearch(result)
  expect(text).not.toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect(text).toContain('alpha 1 条、beta 1 条')
})

it.each([false, true])('当前会话上下文可读为 %s 时，只有参与范围统计才说明计数包含当前上下文里的消息', async readable => {
  const { deps, context } = await setup([row(0, 1, 'alpha')], 'alpha beta')
  Object.assign(context.session, readsOf(readable ? { surface: { nodes: [] } } : {}))
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const text = renderDialogueSearch(await finishDialogue(retrieval, deps))
  expect(text.includes('（计数包含当前上下文里的消息）')).toBe(readable)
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

it('窗口前按覆盖、分词、上下文、排序和条数说明，结尾单列完全省略的消息数', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha '), row(0, 1, 'beta ' + '余'.repeat(600), { segment: 1 }), row(20, 21, 'alpha')], 'alpha beta gamma')
  retrieval.notes = ['覆盖说明', '分词说明', '这次没查当前会话更早的内容']
  const result = await finish(300)
  const text = renderDialogueSearch(result)
  const lines = ['覆盖说明', '分词说明', '这次没查当前会话更早的内容', DIALOGUE_OR_FALLBACK_NOTE, '各关键词在范围内出现的消息条数', '<past-dialogue>', '</past-dialogue>', omittedNote(1, false)!]
  for (const line of lines) expect(text).toContain(line)
  for (let i = 1; i < lines.length; i++) expect(text.indexOf(lines[i - 1]!)).toBeLessThan(text.indexOf(lines[i]!))
})

it('一部分命中段因预算被收尾去掉时，命中词只来自留下的段', async () => {
  const { finish } = await setup([row(0, 1, 'beta '), row(0, 1, 'alpha', { segment: 1 })], 'alpha beta gamma delta epsilon')
  const result = await finish()
  expect(result.windows[0]!.messages[0]).toMatchObject({ isHit: true, givenSegments: 2, segmentCount: 2 })
  const refit = result.refit!.reassemble(1, () => true, new Set(), false)
  const words = result.fill!.units[0]!.segment === 0 ? 'beta' : 'alpha'
  const text = renderDialogueSearch({ ...result, ...refit })
  expect(text).toContain(`命中：${words}〔引用 s#1〕（节选：这条消息共 2 段`)
  expect(text).not.toContain('命中：alpha、beta')
  expect(text).not.toContain('命中：beta、alpha')
})

it('只有独立原话时渲染层不写引用说明，由输出收尾写一次', async () => {
  const { finish } = await setup([row(0, 1, 'alpha beta')])
  const dialogue = await finish()
  expect(renderDialogueSearch(dialogue)).not.toContain(DIALOGUE_AS_DATA_NOTE)
  const text = renderSearchResult(finalizeSearch({ hits: [], dialogue, onlyDialogue: true }, undefined, renderSearchResult))
  expect(text.split(DIALOGUE_AS_DATA_NOTE)).toHaveLength(2)
  expect(text).toContain(DIALOGUE_AS_DATA_NOTE + '\n<past-dialogue>')
})

it('同轮的两条消息都命中时分别按自己的命中词标注', async () => {
  const { finish } = await setup([row(0, 1, 'alpha', { speaker: 'user' }), row(0, 2, 'alpha beta')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('用户：alpha 命中：alpha〔引用 s#1〕')
  expect(text).toContain('助手：alpha beta 命中：alpha、beta〔引用 s#2〕')
  expect(text.match(/命中：/g)).toHaveLength(2)
})

it('没有放宽的全词结果不加排序、条数或缺词轮数说明', async () => {
  const full = await setup([row(0, 1, 'alpha beta')])
  const text = renderDialogueSearch(await full.finish())
  expect(text).not.toContain('以下按')
  expect(text).not.toContain('各关键词')
  expect(text).not.toContain('下面只列前')
})

it('当前会话在范围内时，计数范围的括注放在消息条数句号前', async () => {
  const { finish } = await setup([row(0, 1, 'alpha')], 'alpha beta gamma')
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('各关键词在范围内出现的消息条数：alpha 1 条、beta 0 条、gamma 0 条（计数包含当前上下文里的消息）。范围内一条都没命中的：beta、gamma。')
  expect(text).not.toContain('。（计数包含当前上下文里的消息）')
})

it('没追平且两个检索项都未命中时只对已查部分说没有找到', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], 'missing absent')
  retrieval.isComplete = false
  retrieval.notes = ['对话记录库还没追完，覆盖时间暂不可用。']
  expect(retrieval.relaxation.isRelaxed).toBe(true)
  expect(retrieval.messages).toEqual([])
  const text = renderDialogueSearch(await finish())
  expect(text).not.toContain('0 条')
  expect(text).not.toContain('一条都没命中')
  expect(text).not.toMatch(/过往对话里没有找到|没有一条消息|消息条数/)
  expect(text).toBe('对话记录库还没追完，覆盖时间暂不可用。\n已经查到的部分里没有找到。')
})

it('没追平但放宽已有命中时只说明部分命中，不列条数和零命中词', async () => {
  const { finish, retrieval } = await setup([row(0, 1, 'alpha')], 'alpha absent')
  retrieval.isComplete = false
  retrieval.notes = ['对话记录库还没追完，覆盖时间暂不可用。']
  const text = renderDialogueSearch(await finish())
  expect(text).toContain('对话记录库还没追完，覆盖时间暂不可用。')
  expect(text).toContain('这次给出的是含部分关键词的消息。')
  expect(text).not.toMatch(/没有找到|没有一条消息|消息条数|一条都没命中|alpha 1 条|absent 0 条/)
  expect(text).toContain('〔引用 s#1〕')
})
