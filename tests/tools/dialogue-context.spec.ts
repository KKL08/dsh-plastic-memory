import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DialogueRecordStore, type DialogueSegmentInput } from '../../src/storage/dialogue-records.ts'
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
import { messageBatch } from '../helpers/dialogue-batch.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { createIndexedCandidates } from '../../src/search/dialogue-candidates.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { evidenceReadOf } from '../helpers/dialogue-evidence.ts'

const LOG = { info() {}, warn() {}, error() {} }
const NOTE = '这次没查当前会话更早的内容'
let dir: string
let db: DialogueRecordStore
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-context-'))
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
})
afterEach(async () => { db.close(); await rm(dir, { recursive: true, force: true }) })

async function setup(handle: object = { surface: { nodes: [11, 21] } }, onRead = () => {}) {
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const entries: HostSessionEntry[] = []
  const add = (id: string, rows: Array<Pick<DialogueSegmentInput, 'seq' | 'turnSeq' | 'text'> & Partial<DialogueSegmentInput>>, isSubagent = false) => {
    entries.push({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: isSubagent ? 1 : 0, isSubagent, isLive: false })
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent })!
    db.commitBatch({ gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 1000,
      ...messageBatch(rows.map(row => ({ segment: 0, speaker: 'user', ...row })), tokenizer),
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
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const dialogue = { candidates: createIndexedCandidates({ store: db, tokenizer: async () => tokenizer }), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer }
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

it('七十段当前上下文命中在全词查询的 LIMIT 前排除，另一会话的全词段直接入选', async () => {
  const { context, dialogue, add, tokenizer, gen } = await setup({ surface: { nodes: Array.from({ length: 70 }, (_, i) => i + 1) } })
  db.removeSession('cur'); db.removeSession('other')
  add('cur', Array.from({ length: 70 }, (_, i) => ({ seq: i + 1, turnSeq: 0, text: 'alpha beta' })))
  add('other', [{ seq: 11, turnSeq: 10, text: 'alpha beta 加长回答' }])
  const query = vi.spyOn(db, 'search')
  const result = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  expect(query.mock.calls[0]!.slice(0, 2)).toEqual([gen, tokenizer.match('alpha beta')!.all])
  expect(query.mock.results[0]!.value).toMatchObject([{ sessionId: 'other', seq: 11 }])
  expect(result.kind).toBe('ready')
  if (result.kind !== 'ready') throw new Error('未检索')
  expect(result.messages).toMatchObject([{ sessionId: 'other', tier: 'all' }])
  expect(result.messages).toHaveLength(1)
  // 第二次是补位的放宽查询：同样在 LIMIT 前排除上下文，查到的只有已在全中里的那条
  expect(query).toHaveBeenCalledTimes(2)
  for (const call of query.mock.calls) expect(call[2].excludeMessages).toEqual({ sessionId: 'cur', seqs: Array.from({ length: 70 }, (_, i) => i + 1) })
  expect(query.mock.results[1]!.value).toMatchObject([{ sessionId: 'other', seq: 11 }])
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

it('子 agent 只搜自己的旧消息，当前上下文和父会话都不参与', async () => {
  const { context, dialogue, entries } = await setup()
  context.delegation = { parentSessionId: 'other', agentName: 'helper', task: '查原话' }
  entries[0]!.isSubagent = true
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(result.windows.map(group => group.sessionId)).toEqual(['cur'])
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
  db.removeSession('cur')
  add('cur', [
    { seq: 11, turnSeq: 10, text: 'alpha beta' },
    { seq: 11, turnSeq: 10, segment: 1, text: 'alpha beta' },
    { seq: 12, turnSeq: 10, speaker: 'assistant', text: 'alpha beta' },
    { seq: 21, turnSeq: 20, speaker: 'tool', text: 'alpha beta' },
  ])
  const count = vi.spyOn(db, 'countExcluded')
  const result = await searchDialogue({ query: 'alpha beta' }, context, { ...dialogue, includeTools: () => includeTools })
  expect(result.notes).toContain(`当前对话里还有 ${includeTools ? 3 : 2} 条消息也含这些词，它们还在上下文里，没有列出。`)
  expect(count).toHaveBeenCalledTimes(1)
})

it('上下文没有匹配消息时不加排除说明，读不到上下文时不做排除计数', async () => {
  const { context, dialogue } = await setup({ surface: { nodes: [21] } })
  const count = vi.spyOn(db, 'countExcluded')
  const empty = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(count).toHaveBeenCalledTimes(1)
  expect(empty.notes.join('')).not.toContain('条消息也含这些词')
  count.mockClear()
  const unknown = await searchDialogue({ query: 'alpha beta' }, { ...context, session: { ...context.session, ...readsOf({}) } }, dialogue)
  expect(count).not.toHaveBeenCalled()
  expect(unknown.notes.join('')).toContain(NOTE)
})

it('放宽后的排除计数只用保留词的 OR 查询，单独查候选不重复计数', async () => {
  const { context, dialogue, add, tokenizer, gen } = await setup({ surface: { nodes: [11, 12] } })
  db.removeSession('cur'); db.removeSession('other')
  add('cur', [{ seq: 11, turnSeq: 10, text: 'alpha' }, { seq: 12, turnSeq: 10, text: 'beta' }])
  add('other', [{ seq: 1, turnSeq: 0, text: 'alpha' }, ...Array.from({ length: 20 }, (_, i) => ({ seq: i + 2, turnSeq: 0, text: 'unrelated' }))])
  const count = vi.spyOn(db, 'countExcluded')
  const result = await searchDialogue({ query: 'alpha beta absentword' }, context, dialogue)
  expect(result.notes).toContain('当前对话里还有 2 条消息也含这些词，它们还在上下文里，没有列出。')
  expect(count.mock.calls[0]!.slice(0, 2)).toEqual([gen, ['alpha', 'beta'].map(term => tokenizer.match(term)!.all).join(' OR ')])
  const { queryAndRank, messageReader } = await import('../../src/tools/dialogue-search.ts')
  const filter = createContextFilter(context)
  queryAndRank('beta absentword', tokenizer, db, gen, ['cur', 'other'], false, filter.excludeMessages, messageReader(evidenceReadOf(db, gen), false, filter.isInContext), true)
  expect(count).toHaveBeenCalledTimes(1)
})

it('当前会话不在放行范围时不计数，也不透露上下文命中条数', async () => {
  const { context, dialogue, host } = await setup()
  host.listSessions.mockResolvedValue([{ id: 'other', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const count = vi.spyOn(db, 'countExcluded')
  const result = await searchDialogue({ query: 'alpha beta' }, context, dialogue)
  expect(count).not.toHaveBeenCalled()
  expect(result.notes.join('')).not.toContain('条消息也含这些词')
})

it('读一条消息的段时去掉还在上下文里的，总段数照实给', async () => {
  const { context, gen } = await setup()
  const { messageReader } = await import('../../src/tools/dialogue-search.ts')
  const messageOf = messageReader(evidenceReadOf(db, gen), false, createContextFilter(context).isInContext)
  expect(messageOf({ sessionId: 'cur', seq: 11 })).toEqual({ segments: [], segmentCount: 2 })
  expect(messageOf({ sessionId: 'cur', seq: 12 }).segments.map(segment => segment.text)).toEqual(['alpha beta 旧回答'])
  expect(messageOf({ sessionId: 'other', seq: 11 }).segments.map(segment => segment.text)).toEqual(['alpha beta 别的会话'])
})
