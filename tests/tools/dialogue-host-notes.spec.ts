import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { DialogueCandidateProvider } from '../../src/search/dialogue-candidates.ts'
import { DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_NO_HIT, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_REREAD_EMPTY_NOTE } from '../../src/search/dialogue-format.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { createHostCandidates } from '../../src/search/host-dialogue-candidates.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { DIALOGUE_CONTEXT_UNAVAILABLE, renderDialogueSearch, searchDialogue, type DialogueSearchDeps } from '../../src/tools/dialogue-search.ts'
import { CorpusSearch } from '../helpers/corpus-search.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { event, sourceHost, user } from '../helpers/source-host.ts'

// 用宿主搜索取候选时，检索一次输出里的说明：追库和对话记录库是真的，宿主搜索能力是假的

const LOG = { info() {}, warn() {}, error() {} }
const tokenizer = await dialogueTokenizer()
let dir: string
let db: DialogueRecordStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-host-notes-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
})
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

/** 候选那一路要截止时间，这里替调用方补上。 */
const withDeadline = (provider: DialogueCandidateProvider): DialogueCandidateProvider => ({
  prepare: async () => {
    const lookup = await provider.prepare()
    return input => lookup({ ...input, deadline: Date.now() + 60_000 })
  },
})

/** talks 是各会话从 1 号起的消息，indexed 是宿主索引里的，不给就和 talks 一样；当前会话是 s，inContextSeqs 是它仍在上下文里的，'unknown' 表示读不出。 */
async function search(query: string, talks: Record<string, string[]>, { inContextSeqs = [] as number[] | 'unknown', indexed = talks, prepare = (_: CorpusSearch) => {} } = {}) {
  const corpus = new CorpusSearch(Object.entries(indexed).flatMap(([sessionId, texts]) => texts.map((text, i) => ({ sessionId, seq: i + 1, text }))))
  prepare(corpus)
  const logs = Object.fromEntries(Object.entries(talks).map(([id, texts]) => [id, { header: { id, isSeeded: false }, inheritedEventCount: 0, events: [event(0, 'turn/start'), ...texts.map((text, i) => user(i + 1, text))] }]))
  const host = { ...sourceHost(logs), listSessions: async () => Object.keys(talks).map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })) }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const deps: DialogueSearchDeps = { candidates: withDeadline(createHostCandidates({ search: corpus, tokenizer: async () => tokenizer })), evidence: catchup.evidence, catchup, host, noReview, workspacesOf, tokenizer: async () => tokenizer }
  const context = { workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] }, header: { cwd: '/proj' } }), inContextSeqs: () => inContextSeqs === 'unknown' ? undefined : inContextSeqs } }
  return searchDialogue({ query }, context, deps)
}

it('放宽时不说各词的条数，照说一条都没命中的和太常见没用来放宽的', async () => {
  const found = await search('部署 缓存 回滚', { s: ['别的'], a: ['部署'], b: ['部署'], c: ['缓存失效'], d: ['部署'] })
  expect(found.notes).toEqual([DIALOGUE_LOW_COVERAGE_NOTE, '范围内一条都没命中的：回滚。太常见、没有用来放宽的：部署。'])
})

it('放宽时没有这两种词就不出这一行', async () => {
  const found = await search('部署 缓存', { s: ['别的'], a: ['部署'], b: ['缓存失效'] })
  expect(found.notes).toEqual([DIALOGUE_OR_FALLBACK_NOTE])
})

it('一个词都没命中：直说没有找到，再说哪些词没命中，不说条数', async () => {
  expect((await search('缓存', { s: ['别的'] })).notes).toEqual([DIALOGUE_NO_HIT, '范围内一条都没命中的：缓存。'])
})

it('词只出现在更长的词里也算全中，不说「不是完整的词」', async () => {
  const found = await search('deploy', { s: ['别的'], a: ['redeployed'] })
  expect(found.windows.flatMap(w => w.messages.filter(m => m.isHit))).toMatchObject([{ sessionId: 'a', matched: ['deploy'] }])
  expect(found.notes).toEqual([])
})

it('当前对话里还有命中在上下文里：说几条；宿主没给全时说至少几条；一条都没有时不说', async () => {
  const talks = { s: ['部署', '部署', '部署', '部署'] }
  expect((await search('部署', talks, { inContextSeqs: [3, 4] })).notes).toEqual(['当前对话里还有 2 条消息也含这些词，它们还在上下文里，没有列出。'])
  expect((await search('部署', talks, { inContextSeqs: [2, 3], prepare: s => { s.maxLimit = 3 } })).notes).toEqual(['当前对话里至少还有 2 条消息也含这些词，它们还在上下文里，没有列出。'])
  expect((await search('部署', talks, { inContextSeqs: [9], prepare: s => { s.maxLimit = 3 } })).notes).toEqual([])
})

it('读不出当前会话有哪些消息在上下文里：不查它，别的会话照常', async () => {
  const found = await search('部署', { s: ['部署'], a: ['部署'] }, { inContextSeqs: 'unknown' })
  expect(found.notes).toEqual([DIALOGUE_CONTEXT_UNAVAILABLE])
  expect(found.windows.map(w => w.sessionId)).toEqual(['a'])
})

it('等宿主查询时命中的会话被移出：说读取时有变动，不说没有找到', async () => {
  const prepare = (corpus: CorpusSearch) => { corpus.beforeAnswer = () => { if (corpus.askedFields.length === 2) db.removeSession('a') } }
  expect((await search('部署', { s: ['别的'], a: ['部署'] }, { prepare })).notes).toEqual([DIALOGUE_REREAD_EMPTY_NOTE])
})

it('等宿主查询时记录库被删：原话这一路按不可用返回，没有正文和说明', async () => {
  const found = await search('部署', { s: ['别的'], a: ['部署'] }, { prepare: corpus => { corpus.beforeAnswer = () => db.destroy() } })
  expect(found).toEqual({ kind: 'unavailable', notes: [], windows: [], merged: [] })
  expect(renderDialogueSearch(found)).toBe('')
})

it('宿主只说正在建，排除上下文和常见词后没有结果，只说明已查部分', async () => {
  const found = await search('common rare missing', { s: ['rare'], a: ['common'], b: ['common'] }, {
    inContextSeqs: [1],
    prepare: corpus => { corpus.coverage = { isComplete: false, progress: { state: 'indexing' } } },
  })
  expect(found.windows).toEqual([])
  expect(found.notes).toEqual(['DeepSeek Harness 的会话索引还没建完，这次原话可能没查全。', '已经查到的部分里没有找到。'])
})

it('宿主只说正在建，报的命中核对正文后不在，只说明已查部分', async () => {
  const found = await search('deploy', { s: ['别的'], a: ['other'] }, {
    indexed: { a: ['deploy'] },
    prepare: corpus => { corpus.coverage = { isComplete: false, progress: { state: 'indexing' } } },
  })
  expect(found.windows).toEqual([])
  expect(found.notes).toEqual(['DeepSeek Harness 的会话索引还没建完，这次原话可能没查全。', '已经查到的部分里没有找到。'])
})
