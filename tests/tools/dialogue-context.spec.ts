import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { onlyVisible } from '../../src/search/dialogue-candidates.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { HostSessionEntry } from '../../src/capabilities/session-logs.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { createContextFilter, retrieveDialogue, finishDialogue, searchDialogue } from '../../src/tools/dialogue-search.ts'
import { executeSearch, renderSearchResult, type SearchContext, type SearchToolDeps } from '../../src/tools/search.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { sourceHost, sessionLog } from '../helpers/source-host.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { evidenceReadOf } from '../helpers/dialogue-evidence.ts'

const LOG = { info() {}, warn() {}, error() {} }
const NOTE = '这次没查当前会话更早的内容'
const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-context-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
})
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

async function setup(handle: object = { surface: { nodes: [11, 21] } }, onRead = () => {}) {
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const entries: HostSessionEntry[] = []
  const add = (id: string, rows: Array<Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput>>, isSubagent = false) => {
    entries.push({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: isSubagent ? 1 : 0, isSubagent, isLive: false })
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent })!
    commitIndexedBatch(dir, db, { gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 1000,
      segments: rows.map(row => ({ segment: 0, speaker: 'user', ...row })),
      turns: [...new Set(rows.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })),
    })
  }
  add('cur', [
    { seq: 1, turnSeq: 0, text: 'alpha beta 旧消息' },
    { seq: 11, turnSeq: 10, text: 'alpha beta 当前提问' },
    { seq: 11, turnSeq: 10, segment: 1, text: 'alpha beta 提问第二段' },
    { seq: 12, turnSeq: 10, speaker: 'assistant', text: 'alpha beta 旧回答' },
    { seq: 21, turnSeq: 20, text: '当前背景' },
  ])
  add('other', [{ seq: 11, turnSeq: 10, text: 'alpha beta 别的会话' }])
  db.completeBuild(gen)
  const context: SearchContext = { workspacePath: '/proj', session: { id: 'cur', lastSeq: 1000, ...readsOf(handle) } }
  const host = { ...sourceHost({ cur: sessionLog([]), other: sessionLog([]) }), listSessions: vi.fn(async () => entries), contextOf: async () => context }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  catchups.push(catchup)
  const dialogue = { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer }
  class Table extends InMemoryTable {
    override async readScope(...args: Parameters<InMemoryTable['readScope']>) {
      onRead()
      return super.readScope(...args)
    }
  }
  const store = new MemoryStore(new Table(), undefined, new InMemoryBatchKvTable())
  const deps: SearchToolDeps = { store, host, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), now: () => 1000, searchSource: () => 'both', memoryQuotes: () => true, dialogue }
  return { context, host, dialogue, deps, store, add, gen, tokenizer, entries }
}

it('上下文里的同消息各段不当候选或背景，同会话旧消息和别会话同序号照常返回', async () => {
  const { context, dialogue } = await setup()
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  expect(retrieval.kind).toBe('ready')
  if (retrieval.kind !== 'ready') throw new Error('未检索')
  expect(retrieval.messages.map(hit => [hit.sessionId, hit.seq])).toEqual(expect.arrayContaining([['cur', 1], ['cur', 12], ['other', 11]]))
  expect(retrieval.messages.filter(hit => hit.sessionId === 'cur' && hit.seq === 11)).toEqual([])
  const result = await finishDialogue(retrieval, dialogue)
  expect(result.windows.flatMap(window => window.messages.map(message => [window.sessionId, message.seq])))
    .toEqual(expect.arrayContaining([['cur', 1], ['cur', 12], ['other', 11]]))
  expect(result.windows.find(group => group.sessionId === 'cur')!.messages.map(message => message.seq)).toEqual([1, 12])
})

it('一千零一条上下文命中在粗排截断前排除，另一会话的全词命中直接入选', async () => {
  const nodes = Array.from({ length: 1001 }, (_, i) => i + 1)
  const { context, dialogue, add } = await setup({ surface: { nodes } })
  dialogue.catchup.dropSession('cur'); dialogue.catchup.dropSession('other')
  add('cur', nodes.map(seq => ({ seq, turnSeq: 0, text: 'alpha beta' })))
  add('other', [{ seq: 11, turnSeq: 10, text: 'alpha beta 加长回答' }])
  const result = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('未检索')
  expect(result.contextFilter.excludeMessages).toEqual({ sessionId: 'cur', seqs: nodes })
  expect(result.excludedInContext).toBe(nodes.length)
  expect(result.isExcludedAtLeast).toBe(false)
  expect(result.relaxation.counts?.terms).toEqual([1002, 1002])
  expect(result.messages).toMatchObject([{ sessionId: 'other', seq: 11, tier: 'all' }])
  expect(result.messages).toHaveLength(1)
  expect(result.fillCount).toBe(0)
})

it.each([
  ['handle 缺失', undefined],
  ['序号是字符串', { surface: { nodes: ['1'] } }],
  ['序号清单缺失', { surface: { nodes: undefined } }],
  ['序号清单是对象', { surface: { nodes: {} } }],
] as const)('%s 时整段排除当前会话并说明，其他会话照常', async (_label, handle) => {
  const { context, dialogue } = await setup()
  Object.assign(context.session, readsOf(handle))
  const result = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('未检索')
  expect([...result.allowed]).toEqual(['other'])
  expect(result.messages.map(hit => hit.sessionId)).toEqual(['other'])
  expect(result.notes).toContain(NOTE)
})

it('当前会话不在放行范围时不加未查当前会话的说明', async () => {
  const { context, dialogue, entries } = await setup()
  Object.assign(context.session, readsOf(undefined))
  entries[0]!.cwd = '/other'
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(result.windows.map(group => group.sessionId)).toEqual(['other'])
  expect(result.notes).not.toContain(NOTE)
})

it('子 agent 能搜到父会话的消息，自己当前上下文里的照样排除', async () => {
  const { context, dialogue, entries } = await setup()
  context.delegation = { parentSessionId: 'other', agentName: 'helper', task: '查原话' }
  entries[0]!.isSubagent = true
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(result.windows.map(group => group.sessionId)).toEqual(['cur', 'other'])
  expect(result.windows[0]!.messages.map(message => message.seq)).toEqual([1, 12])
})

it.each(['both', 'memory'] as const)('%s 路径附原话时排除上下文，保留同轮已移出上下文的回答', async source => {
  const { deps, store } = await setup()
  await store.put(record({ id: 'mem_context', scope: 'workspace', workspacePath: '/proj', content: 'alpha beta 记忆', summary: 'alpha beta', source: { sessionId: 'cur', eventRange: [10, 12], sourceMode: 'user-explicit' } }))
  const result = await executeSearch({ query: 'alpha beta', source }, fakeExec(), deps)
  expect(result.hits).toHaveLength(1)
  expect([...result.hits[0]!.quote!.matchAll(/〔引用 ([^〕]+)〕/g)].map(match => match[1])).toEqual(['cur#12'])
  expect(result.hits[0]!.quote).not.toContain('当前提问')
})

it.each(['both', 'memory'] as const)('%s 路径的锚所在轮全在上下文里时，既不附原话也不加状态说明', async source => {
  const { deps, store } = await setup({ surface: { nodes: [11, 12] } })
  await store.put(record({ id: 'mem_context', scope: 'workspace', workspacePath: '/proj', content: 'alpha beta 记忆', summary: 'alpha beta', source: { sessionId: 'cur', eventRange: [10, 12], sourceMode: 'user-explicit' } }))
  const result = await executeSearch({ query: 'alpha beta', source }, fakeExec(), deps)
  expect(result.hits).toHaveLength(1)
  expect(result.hits[0]!.quote).toBeUndefined()
  expect(renderSearchResult(result)).not.toContain('这一轮暂无原话')
})

it('列会话期间上下文变化时仍按检索开始的序号过滤', async () => {
  const nodes = [11, 21]
  const { context, dialogue, host, entries } = await setup({ surface: { nodes } })
  host.listSessions.mockImplementation(async () => { nodes.push(12); return entries })
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(result.windows.find(group => group.sessionId === 'cur')!.messages.map(message => message.seq)).toEqual([1, 12])
})

it('只查记忆时读取记忆期间上下文变化，附原话仍使用请求开始的清单', async () => {
  const nodes = [11, 21]
  let active = false
  const { deps, store } = await setup({ surface: { nodes } }, () => { if (active) nodes.push(12) })
  await store.put(record({ id: 'mem_context', scope: 'workspace', workspacePath: '/proj', content: 'alpha beta 记忆', summary: 'alpha beta', source: { sessionId: 'cur', eventRange: [10, 12], sourceMode: 'user-explicit' } }))
  active = true
  const result = await executeSearch({ query: 'alpha beta', source: 'memory' }, fakeExec(), deps)
  expect(result.hits[0]!.quote).toContain('alpha beta 旧回答')
  expect(result.hits[0]!.quote).not.toContain('当前提问')
})

it.each(['both', 'memory'] as const)('%s 路径拿不到上下文时不附当前会话原话，整路说明只给一次', async source => {
  const { deps, store, context } = await setup()
  Object.assign(context.session, readsOf(undefined))
  await store.put(record({ id: 'mem_context', scope: 'workspace', workspacePath: '/proj', content: 'alpha beta 记忆', summary: 'alpha beta', source: { sessionId: 'cur', eventRange: [10, 12], sourceMode: 'user-explicit' } }))
  const result = await executeSearch({ query: 'alpha beta', source }, fakeExec(), deps)
  expect(result.hits[0]!.quote).toBeUndefined()
  expect(renderSearchResult(result).split(NOTE)).toHaveLength(2)
})

it.each([false, true])('上下文里的命中按消息去重计数，工具结果开关为 %s', async includeTools => {
  const { context, dialogue, add } = await setup({ surface: { nodes: [11, 12, 21] } })
  dialogue.catchup.dropSession('cur')
  add('cur', [
    { seq: 11, turnSeq: 10, text: 'alpha beta' },
    { seq: 11, turnSeq: 10, segment: 1, text: 'alpha beta' },
    { seq: 12, turnSeq: 10, speaker: 'assistant', text: 'alpha beta' },
    { seq: 21, turnSeq: 20, speaker: 'tool', text: 'alpha beta' },
  ])
  const reads = vi.spyOn(db, 'segmentsOf')
  const result = await searchDialogue({ query: 'alpha beta' }, context, { ...dialogue, includeTools: () => includeTools })
  expect(result.notes).toContain(`当前对话里还有 ${includeTools ? 3 : 2} 条消息也含这些词，它们还在上下文里，没有列出。`)
  expect(reads.mock.calls.filter(([, id]) => id === 'cur').map(([, , from, to]) => [from, to]))
    .toEqual(includeTools ? [[11, 11], [12, 12], [21, 21]] : [[11, 11], [12, 12]])
})

it('上下文没有匹配消息时不加排除说明，读不到上下文时不做排除计数', async () => {
  const { context, dialogue } = await setup({ surface: { nodes: [21] } })
  const stats = vi.spyOn(DialogueKeywordStore.prototype, 'stats')
  const empty = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(stats.mock.calls.map(([scope]) => scope.sessions.map(s => s.sessionId))).toEqual([['cur', 'other']])
  expect(empty.notes.join('')).not.toContain('条消息也含这些词')
  stats.mockClear()
  const unknown = await searchDialogue({ query: 'alpha beta' }, { ...context, session: { ...context.session, ...readsOf({}) } }, dialogue)
  expect(stats.mock.calls.map(([scope]) => scope.sessions.map(s => s.sessionId))).toEqual([['other']])
  expect(unknown.notes.join('')).not.toContain('条消息也含这些词')
  expect(unknown.notes.join('')).toContain(NOTE)
})

it('放宽后按保留词的并集数上下文消息，单独查候选也只核对一次', async () => {
  const { context, dialogue, add, gen } = await setup({ surface: { nodes: [11, 12] } })
  dialogue.catchup.dropSession('cur'); dialogue.catchup.dropSession('other')
  add('cur', [{ seq: 11, turnSeq: 10, text: 'alpha' }, { seq: 12, turnSeq: 10, text: 'beta' }])
  add('other', [{ seq: 1, turnSeq: 0, text: 'alpha' }, ...Array.from({ length: 20 }, (_, i) => ({ seq: i + 2, turnSeq: 0, text: 'unrelated' }))])
  const reads = vi.spyOn(db, 'segmentsOf')
  const filter = createContextFilter(context)
  const result = await retrieveDialogue({ query: 'alpha beta absentword' }, context, dialogue, filter)
  expect(result.notes).toContain('当前对话里还有 2 条消息也含这些词，它们还在上下文里，没有列出。')
  expect(result).toMatchObject({ kind: 'ready', excludedInContext: 2, relaxation: { isRelaxed: true, terms: ['alpha', 'beta'] } })
  expect(reads.mock.calls.filter(([, id]) => id === 'cur')).toEqual([[gen, 'cur', 11, 11], [gen, 'cur', 12, 12]])
  reads.mockClear()
  const lookup = await dialogue.candidates.prepare()
  const found = await lookup({ query: 'beta absentword', evidence: evidenceReadOf(db, gen), sessionIds: ['cur', 'other'], includeTools: false, contextFilter: filter })
  expect(found).toMatchObject({ excludedInContext: 1, messages: [] })
  expect(reads.mock.calls).toEqual([[gen, 'cur', 12, 12]])
})

it('当前会话不在放行范围时不计数，也不透露上下文命中条数', async () => {
  const { context, dialogue, host } = await setup()
  host.listSessions.mockResolvedValue([{ id: 'other', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const stats = vi.spyOn(DialogueKeywordStore.prototype, 'stats')
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(stats.mock.calls.map(([scope]) => scope.sessions.map(s => s.sessionId))).toEqual([['other']])
  expect(result.notes.join('')).not.toContain('条消息也含这些词')
})

it('读一条消息的段时去掉还在上下文里的，总段数照实给', async () => {
  const { context, gen } = await setup()
  const messageOf = onlyVisible(evidenceReadOf(db, gen).allSegments, false, createContextFilter(context).isInContext)
  expect(messageOf({ sessionId: 'cur', seq: 11 })).toEqual({ segments: [], segmentCount: 2 })
  expect(messageOf({ sessionId: 'cur', seq: 12 }).segments.map(segment => segment.text)).toEqual(['alpha beta 旧回答'])
  expect(messageOf({ sessionId: 'other', seq: 11 }).segments.map(segment => segment.text)).toEqual(['alpha beta 别的会话'])
})
