import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { SessionSearchCoverage } from '../../src/capabilities/session-search.ts'
import { queryTermsOf, type DialogueCandidateProvider } from '../../src/search/dialogue-candidates.ts'
import { coverageNote, DIALOGUE_COVERAGE_PENDING, DIALOGUE_NO_HIT } from '../../src/search/dialogue-format.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { readHostMessages } from '../../src/search/host-dialogue-messages.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { searchDialogue, type DialogueSearchDeps } from '../../src/tools/dialogue-search.ts'
import { CorpusSearch, type CorpusMessage } from '../helpers/corpus-search.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { event, SOURCE_TIME, sourceHost, user } from '../helpers/source-host.ts'

// 用宿主搜索取候选时，没查全的几种原因各说各的：追库和对话记录库是真的，宿主搜索能力是假的

const LOG = { info() {}, warn() {}, error() {} }
const PARTIAL_EMPTY = '已经查到的部分里没有找到。'
const INDEX_NOTE = 'DeepSeek Harness 的会话索引还没建完，这次原话可能没查全。'
const SESSION_NOTE = '有会话这次没能查到，原话可能没查全。'
const TIMEOUT_NOTE = '这次原话检索没在时限内查完，结果可能不全。'
const COVERED = coverageNote(SOURCE_TIME + 1)
const tokenizer = await dialogueTokenizer()
let dir: string
let db: DialogueRecordStore
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pm-host-coverage-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
})
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })

/** 只交回没查全的原因和有没有漏搜工具输出，候选一律给空：这里只看说明。 */
const hostCandidates = (search: CorpusSearch, deadline: number): DialogueCandidateProvider => ({
  prepare: async () => async ({ query, sessionIds, includeTools, evidence }) => {
    const found = await readHostMessages({ query, sessionIds, current: { sessionId: 's', inContextSeqs: [] }, includeTools, deadline }, { search, tokenizer, evidence })
    if (found.kind !== 'ready') throw new Error('预期能用')
    return {
      messages: [], fillCount: 0, query, isRereadEmpty: false, excludedInContext: 0, isTokenizerDegraded: false,
      relaxation: { isRelaxed: false, terms: [], commonTerms: [], counts: undefined, isLimited: false, partialMessages: 0 },
      incomplete: found.incomplete, isToolOutputUnindexed: found.isToolOutputUnindexed, ...queryTermsOf(query, tokenizer),
    }
  },
})

/** 会话 s 的日志收进记录库之后检索一次，交回输出里的说明。 */
async function notesOf(search: CorpusSearch, { events = [event(0, 'turn/start'), user(1, '部署到测试环境')], deadline = Date.now() + 60_000, includeTools = false, sessions = ['s'] }: { events?: RawEvent[]; deadline?: number; includeTools?: boolean; sessions?: string[] } = {}) {
  const host = { ...sourceHost({ s: { header: { id: 's', isSeeded: false }, inheritedEventCount: 0, events } }), listSessions: async () => sessions.map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })) }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const deps: DialogueSearchDeps = { candidates: hostCandidates(search, deadline), evidence: catchup.evidence, catchup, host, noReview, workspacesOf, tokenizer: async () => tokenizer, includeTools: () => includeTools }
  const context = { workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] }, header: { cwd: '/proj' } }) } }
  return (await searchDialogue({ query: '部署' }, context, deps)).notes
}
const searchOf = (coverage: SessionSearchCoverage = { isComplete: true }, corpus: CorpusMessage[] = []) => Object.assign(new CorpusSearch(corpus), { coverage })

it('都查全了：没有找到就直说，没有别的说明', async () => {
  expect(await notesOf(searchOf())).toEqual([DIALOGUE_NO_HIT])
})

it('宿主只说正在建索引、没给建到多少：没结果时说可能没查全', async () => {
  expect(await notesOf(searchOf({ isComplete: false, progress: { state: 'indexing' } }))).toEqual([INDEX_NOTE, PARTIAL_EMPTY])
})

it.each([
  ['还没建完', { state: 'indexing', counts: { indexed: 2, total: 9 } }],
  ['读不出', { state: 'failed' }],
] as const)('宿主的索引%s：只说宿主的索引，不说对话记录库没追完，也不断言没有找到', async (_, progress) => {
  expect(await notesOf(searchOf({ isComplete: false, progress }))).toEqual([INDEX_NOTE, PARTIAL_EMPTY])
})

it('有会话没查成：说明原因并限定没找到的范围', async () => {
  const search = searchOf({ isComplete: true }, [{ sessionId: 's', seq: 0, text: '部署' }])
  search.partial.add('s')
  expect(await notesOf(search)).toEqual([SESSION_NOTE, PARTIAL_EMPTY])
})

it('到时限没查完：说明超时并限定没找到的范围', async () => {
  expect(await notesOf(searchOf(), { deadline: Date.now() - 1 })).toEqual([TIMEOUT_NOTE, PARTIAL_EMPTY])
})

it('有命中对话记录库还没收到：说记录库覆盖到哪；一条都没收过时说还没追完', async () => {
  const later: CorpusMessage[] = [{ sessionId: 's', seq: 9, text: '刚说的部署' }]
  expect(await notesOf(searchOf(undefined, later))).toEqual([COVERED, PARTIAL_EMPTY])
  db.destroy()
  expect(await notesOf(searchOf(undefined, later), { events: [event(0, 'turn/start')] })).toEqual([DIALOGUE_COVERAGE_PENDING, PARTIAL_EMPTY])
})

it('几种原因都有时各说一句，记录库自己也没追完时不重复说', async () => {
  const search = searchOf({ isComplete: false, progress: { state: 'failed' } }, [{ sessionId: 's', seq: 9, text: '刚说的部署' }])
  search.partial.add('s')
  expect(await notesOf(search)).toEqual([COVERED, INDEX_NOTE, SESSION_NOTE, PARTIAL_EMPTY])
  // 有个会话的日志读不到、一直排着队，记录库自己也算没追完
  const sessions = ['s', 'unreadable']
  expect(await notesOf(searchOf(), { sessions })).toEqual([COVERED, PARTIAL_EMPTY])
  expect(await notesOf(search, { sessions })).toEqual([COVERED, INDEX_NOTE, SESSION_NOTE, PARTIAL_EMPTY])
})

it('要搜工具输出而宿主没给它建索引：只说明这次没有搜工具输出；不搜工具输出时不说', async () => {
  const notes = await notesOf(searchOf(), { includeTools: true })
  expect(notes).toHaveLength(2)
  expect(notes[0]).toBe('这次没有搜工具输出。')
  expect(notes.join('')).not.toContain('indexToolResults')
  expect(notes[1]).toBe(DIALOGUE_NO_HIT)
  expect(await notesOf(searchOf())).toEqual([DIALOGUE_NO_HIT])
})
