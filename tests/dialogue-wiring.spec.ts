import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import * as searchBudget from '../src/tools/search-budget.ts'
import { DialogueRecordStore, type DialogueSegmentInput } from '../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../src/search/dialogue-tokenizer.ts'
import { resetJieba } from '../src/search/jieba-segmenter.ts'
import { DialogueCatchup } from '../src/tools/dialogue-catchup.ts'
import { createContextFilter, retrieveDialogue, finishDialogue, searchDialogue, renderDialogueSearch, type DialogueSearchDeps } from '../src/tools/dialogue-search.ts'
import { executeSearch, renderSearchResult, type SearchContext, type SearchToolDeps } from '../src/tools/search.ts'
import type { DraftOutcome } from '../src/tools/search-budget.ts'
import { NoReviewList } from '../src/storage/no-review.ts'
import { MemoryStore } from '../src/store.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { InMemoryTable } from './helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from './helpers/in-memory-kv.ts'
import { sourceHost, sessionLog, user } from './helpers/source-host.ts'
import { fakeExec } from './helpers/exec.ts'
import { DIALOGUE_ASSEMBLED_NOTE, DIALOGUE_SEGMENT_GAP, SAME_AS_MEMORY_NOTE } from '../src/search/dialogue-format.ts'

const LOG = { info() {}, warn() {}, error() {} }
let dir: string
let db: DialogueRecordStore
let connection: DatabaseSync | undefined
let beforeSql: (sql: string) => void
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dialogue-wiring-'))
  await writeFile(join(dir, 'db'), '')
  beforeSql = () => {}
  class MemoryDatabase extends DatabaseSync {
    constructor() {
      super(':memory:')
      if (connection) { super.close(); return connection }
      connection = this
    }
    // 内存库在重开连接时保留数据，释放留给每例收尾。
    override close() {}
    override prepare(sql: string) {
      const statement = super.prepare(sql)
      for (const method of ['all', 'get', 'run'] as const) {
        const target = statement as unknown as Record<typeof method, (...args: unknown[]) => unknown>
        const original = target[method].bind(statement)
        target[method] = (...args: unknown[]) => { beforeSql(sql); return original(...args) }
      }
      return statement
    }
  }
  db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG, loadSqlite: () => ({ DatabaseSync: MemoryDatabase }) })
})
afterEach(async () => { vi.restoreAllMocks(); db.close(); if (connection) DatabaseSync.prototype.close.call(connection); connection = undefined; resetJieba(); await rm(dir, { recursive: true, force: true }) })

type Row = Pick<DialogueSegmentInput, 'seq' | 'text'> & Partial<DialogueSegmentInput> & { sessionId?: string }
async function setup(rows: Row[], degraded = false) {
  if (degraded) resetJieba({ importJieba: async () => { throw new Error('分词组件不可用') }, readMainDictionary: () => new Uint8Array() })
  const tokenizer = await dialogueTokenizer({ log: LOG })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const ids = [...new Set(['s', ...rows.map(row => row.sessionId ?? 's'), 'filler'])]
  for (const id of ids) {
    const session = db.startSession(gen, id, { cwd: '/proj', isSubagent: false })!
    const data = id === 'filler' ? Array.from({ length: 40 }, (_, seq) => ({ seq, text: '闲聊' })) : rows.filter(row => (row.sessionId ?? 's') === id)
    const segments = data.map(row => ({ speaker: 'assistant', turnSeq: 0, segment: 0, ...row, ...tokenizer.columns(row.text) }))
    db.commitBatch({ gen, sessionId: id, revision: session.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 10000, segments, turns: [...new Set(segments.map(row => row.turnSeq))].map(turnSeq => ({ turnSeq })) })
  }
  db.completeBuild(gen)
  const host = { ...sourceHost(Object.fromEntries(ids.map(id => [id, sessionLog([user(1, '闲聊')])]))),
    listSessions: async () => ids.map(id => ({ id, cwd: '/proj', isSubagent: false, isLive: false })),
    sessionTitleOf: async (id: string) => `会话 ${id}`,
  }
  const noReview = new NoReviewList(dir)
  const workspaceOf = async (cwd: string | undefined) => cwd
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspaceOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000 })
  const dialogue: DialogueSearchDeps = { store: db, host, noReview, workspaceOf, catchup, tokenizer: async () => tokenizer, hasBackgroundTimer: () => true, budget: () => 15000 }
  const context: SearchContext = { workspacePath: '/proj', session: { id: 's', lastSeq: 10000, handle: { surface: { nodes: [] } } } }
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const deps: SearchToolDeps = { store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host: { ...host, contextOf: async () => context }, dialogue, now: () => 1000, searchSource: () => 'both' }
  return { dialogue, context, deps, tokenizer, gen,
    search: (query: string) => searchDialogue({ query }, context, dialogue),
    execute: (query: string) => executeSearch({ query, source: 'dialogue' }, fakeExec(), deps),
  }
}

it.each([false, true])('同轮提问和回答分别标出自己的命中词，降级分词为 %s', async degraded => {
  const { search } = await setup([{ seq: 1, speaker: 'user', text: 'alpha 提问' }, { seq: 2, text: 'beta 回答' }], degraded)
  const text = renderDialogueSearch(await search('alpha beta'))
  expect(text).toContain('用户：alpha 提问 命中：alpha')
  expect(text).toContain('助手：beta 回答 命中：beta')
})
it.each([false, true])('命中带上跨过工具调用的两侧消息，降级分词为 %s', async degraded => {
  const { search } = await setup([
    { seq: 1, speaker: 'user', text: '较早提问' }, { seq: 2, text: '紧邻的前文' }, { seq: 3, speaker: 'tool', text: '工具之前' },
    { seq: 4, speaker: 'user', text: 'alpha' }, { seq: 5, speaker: 'tool', text: '工具之后' }, { seq: 6, text: '紧邻的后文' }, { seq: 7, text: '更远的后文' },
  ], degraded)
  const text = renderDialogueSearch(await search('alpha'))
  expect(text).toContain('紧邻的前文')
  expect(text).toContain('紧邻的后文')
  expect(text).not.toContain('工具之前')
  expect(text).not.toContain('更远的后文')
})
it('三段命中消息与三段邻居都按原始总段数提示节选', async () => {
  const { search } = await setup([
    { seq: 1, text: 'alpha' }, { seq: 1, segment: 1, text: '无关中段' }, { seq: 1, segment: 2, text: '无关末段' },
    { seq: 2, text: '邻居首段' }, { seq: 2, segment: 1, text: '邻居中段' }, { seq: 2, segment: 2, text: '邻居末段' },
  ])
  const text = renderDialogueSearch(await search('alpha'))
  expect(text.match(/节选，这条消息共 3 段/g) ?? []).toHaveLength(2)
  expect(text).not.toContain('无关中段')
  expect(text).not.toContain('邻居中段')
})
it('缺词的五条消息分在五个窗口时都给全文', async () => {
  const { search } = await setup(Array.from({ length: 5 }, (_, i) => ({ sessionId: `hit${i}`, seq: 1, text: `alpha 第${i}条的完整正文` })))
  const text = renderDialogueSearch(await search('alpha beta gamma'))
  for (let i = 0; i < 5; i++) expect(text).toContain(`alpha 第${i}条的完整正文`)
  expect(text).not.toContain('只列前 3')
})
it('消息的非连续命中段用间隔标记分开', async () => {
  const { search } = await setup([{ seq: 1, text: 'alpha 首段' }, { seq: 1, segment: 1, text: '无关中段' }, { seq: 1, segment: 2, text: 'alpha 末段' }])
  const text = renderDialogueSearch(await search('alpha'))
  expect(text).toContain(DIALOGUE_SEGMENT_GAP.replaceAll('\n', '\n  '))
  expect(text).not.toContain('无关中段')
})
it('取邻居失败只丢邻居，命中仍通过真实执行入口交付', async () => {
  const { execute } = await setup([{ seq: 1, text: '前文' }, { seq: 2, text: 'alpha' }, { seq: 3, text: '后文' }])
  let attempts = 0
  beforeSql = sql => { if (sql.includes('WITH targets AS')) { attempts++; throw new Error('邻居不可读') } }
  const text = renderSearchResult(await execute('alpha'))
  expect(text).toContain('alpha')
  expect(text).not.toContain('前文')
  expect(text).not.toContain('后文')
  expect(text).not.toContain('暂时查不了')
  expect(attempts).toBe(1)
})
it('跨段凑齐全部词时说明依据消息判档', async () => {
  const { search } = await setup([{ seq: 1, text: 'alpha' }, { seq: 1, segment: 1, text: 'beta' }])
  const result = await search('alpha beta')
  expect(result.notes).toContain(DIALOGUE_ASSEMBLED_NOTE)
  expect(renderDialogueSearch(result)).toContain('命中：alpha、beta')
})

it('全文清单包含完整命中和短邻居，排除截短邻居', async () => {
  const { search } = await setup([{ seq: 1, text: '前'.repeat(250) }, { seq: 2, text: 'alpha 原文' }, { seq: 3, text: '短邻居' }])
  const result = await search('alpha')
  const { finalizeSearch } = await import('../src/tools/search-budget.ts')
  let fullSegments: unknown
  finalizeSearch({ hits: [], dialogue: { ...result, merged: [] } }, undefined, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  expect(fullSegments).toEqual([
    { key: '["s",2,0]', text: 'alpha 原文' }, { key: '["s",3,0]', text: '短邻居' },
  ])
})
it('最终收尾先去邻居再去末位命中，省略条数按留下的命中重算', async () => {
  const { search } = await setup([
    { sessionId: 'a', seq: 1, text: 'alpha ' + '甲'.repeat(250) }, { sessionId: 'a', seq: 2, text: '邻居甲' },
    { sessionId: 'b', seq: 1, text: 'alpha ' + '乙'.repeat(300) }, { sessionId: 'b', seq: 2, text: '邻居乙' },
  ])
  const result = await search('alpha')
  const { finalizeSearch } = await import('../src/tools/search-budget.ts')
  let fullSegments: unknown
  const final = finalizeSearch({ hits: [], dialogue: { ...result, merged: [] } }, { chars: 650, threshold: { kind: 'known', chars: 1000 } }, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  const text = renderSearchResult(final)
  expect(text).toContain('另有 1 条命中没有列出')
  expect(text).not.toContain('邻居甲')
  expect(text).not.toContain('邻居乙')
  expect(fullSegments).toEqual([{ key: '["a",1,0]', text: 'alpha ' + '甲'.repeat(250) }])
})

it('扩查固定首轮原话前三条消息，记忆抬高的消息不占固定位置', async () => {
  const { search, deps } = await setup([
    ...Array.from({ length: 4 }, (_, i) => ({ sessionId: `hit${i}`, seq: 1, text: 'alpha ' + '字'.repeat(i * 20 + 1) })),
    { sessionId: 'extra', seq: 1, text: 'gamma delta' },
  ])
  const original = renderDialogueSearch(await search('alpha beta')).match(/〔引用 [^〕]+〕/g)!.slice(0, 3)
  const { record } = await import('./helpers/record.ts')
  await deps.store.put(record({ id: 'mem_bridge', content: 'alpha beta', name: 'alpha beta', scope: 'workspace', workspacePath: '/proj', source: { sessionId: 'hit3', eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  const { ModelSelectionStore } = await import('../src/governance/background-llm.ts')
  const { InMemoryKvTable } = await import('./helpers/in-memory-kv.ts')
  deps.expansion = { isEnabled: () => true, selections: new ModelSelectionStore(new InMemoryKvTable()), wait: () => new Promise(() => {}), host: {
    llmOf: () => ({ complete: async () => 'gamma delta' }), llmForRoute: () => null, modelCatalog: () => undefined, readSessionLog: async () => null,
  } }
  const result = renderSearchResult(await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps))
  expect(result.match(/〔引用 [^〕]+〕/g)!.slice(0, 3)).toEqual(original)
  expect(result).toContain('gamma delta')
})


it('已附的跨段全词命中保留第一条说明，移除附原话后重算省略数', async () => {
  const { deps } = await setup([{ seq: 1, text: 'alpha ' + '原'.repeat(4500) }, { seq: 1, segment: 1, text: 'beta' }])
  const { record } = await import('./helpers/record.ts')
  await deps.store.put(record({ id: 'mem_attached', name: 'alpha beta', content: 'alpha beta 记忆', scope: 'workspace', workspacePath: '/proj' }))
  deps.memoryQuotes = () => true
  const full = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(full.hits[0]!.quote).toContain('alpha')
  expect(full.dialogueText).toContain(DIALOGUE_ASSEMBLED_NOTE)
  expect(full.dialogueText).not.toContain('〔引用')
  deps.host.toolResultPrunerOf = () => ({ config: { thresholdChars: 3158 } })
  await deps.store.put(record({ id: 'mem_attached', name: 'alpha beta', content: 'alpha beta ' + '长'.repeat(10000), scope: 'workspace', workspacePath: '/proj' }))
  const trimmed = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(trimmed.hits[0]!.quote).toBeUndefined()
  expect(trimmed.dialogueText).toContain('另有 1 条命中没有列出')
  expect(trimmed.dialogueText).not.toContain(DIALOGUE_ASSEMBLED_NOTE)
})

it('已附命中和新增命中共同交回融合身份，从略免计费且全文清单只含实际正文', async () => {
  const { dialogue, context, search } = await setup([{ seq: 1, text: 'alpha beta' }, { seq: 1, segment: 1, text: 'alpha beta 新段' }])
  expect((await search('alpha beta')).windows).toHaveLength(1)
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const { quoteTurnKey } = await import('../src/search/memory-quotes.ts')
  const { record } = await import('./helpers/record.ts')
  const memory = record({ content: 'alpha beta 新段' })
  const result = await finishDialogue(retrieval, dialogue, { attached: new Set([quoteTurnKey('s', 0)]), given: new Set(['["s",1,0]']), related: new Map([[quoteTurnKey('s', 0), { label: '记忆', content: memory.content, memory }]]) })
  expect(result.windows).toEqual([])
  expect(result.merged.map(segment => segment.segment)).toEqual([1])
  expect(result.fill!.usedTokens).toBe(0)
  expect(result.fill).toHaveProperty('attachedHits')
  expect(result.fill!.attachedHits.map(segment => segment.segment)).toEqual([0, 1])
  const { withDialogueSegments } = await import('../src/tools/memory-quotes.ts')
  const quote = withDialogueSegments({ memoryId: memory.id, sameSource: [], turns: [{ key: quoteTurnKey('s', 0), view: { sessionId: 's', isInProject: true, messages: [{ seq: 1, segment: 0, speaker: 'assistant', at: undefined, text: 'alpha beta', segmentCount: 2, isSameAsMemory: false }] } }] }, result.merged, memory.content)
  const { finalizeSearch } = await import('../src/tools/search-budget.ts')
  let fullSegments: unknown
  const draft: DraftOutcome = { hits: [{ id: memory.id, type: memory.type, summary: memory.summary, content: memory.content, matchNote: '', sourceNote: '', stalenessNote: '', draft: { record: memory, label: '记忆', form: 'full' as const, full: memory.content, excerpt: '', note: '', isPinned: false, quote } }], dialogue: result }
  const finalized = finalizeSearch(draft, undefined, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  expect(renderSearchResult(finalized)).toContain(SAME_AS_MEMORY_NOTE)
  expect(fullSegments).toEqual([{ key: '["s",1,0]', text: 'alpha beta' }])
  const excerpted = { ...draft, hits: draft.hits.map(hit => ({ ...hit, draft: { ...hit.draft!, form: 'excerpt' as const, excerpt: '节选' } })) }
  const shown = finalizeSearch(excerpted, undefined, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  expect(shown.hits[0]!.quote).toContain('alpha beta 新段')
  expect(fullSegments).toEqual([{ key: '["s",1,0]', text: 'alpha beta' }, { key: '["s",1,1]', text: 'alpha beta 新段' }])

  const dropped = finalizeSearch(draft, { chars: 1, threshold: { kind: 'none' } }, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  expect(dropped.hits[0]!.quote).toBeUndefined()
  expect(fullSegments).toEqual([])
  expect(dropped.dialogueText).toContain('另有 1 条命中没有列出')
})

it('原本全已附的子串命中参与说明，附原话拿掉后只计一次省略', async () => {
  const { deps } = await setup([{ seq: 1, text: '抄写锁定 ' + 'x'.repeat(3300) }])
  const { record } = await import('./helpers/record.ts')
  const { DIALOGUE_SUBSTRING_FALLBACK_NOTE } = await import('../src/search/dialogue-format.ts')
  await deps.store.put(record({ id: 'mem_given', name: '写锁', content: '写锁 记忆', scope: 'workspace', workspacePath: '/proj' }))
  deps.memoryQuotes = () => true
  const full = await executeSearch({ query: '写锁', source: 'both' }, fakeExec(), deps)
  expect(full.hits[0]!.quote).toContain('抄写锁定')
  expect(full.dialogueText).toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
  deps.host.toolResultPrunerOf = () => ({ config: { thresholdChars: 3158 } })
  const final = await executeSearch({ query: '写锁', source: 'both' }, fakeExec(), deps)
  expect(final.hits[0]!.quote).toBeUndefined()
  expect(final.dialogueText).toContain('另有 1 条命中没有列出')
  expect(final.dialogueText).not.toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
})

async function expandWith(deps: SearchToolDeps, complete: NonNullable<SearchToolDeps['expansion']>['host']['llmOf']) {
  const { ModelSelectionStore } = await import('../src/governance/background-llm.ts')
  const { InMemoryKvTable } = await import('./helpers/in-memory-kv.ts')
  deps.expansion = { isEnabled: () => true, selections: new ModelSelectionStore(new InMemoryKvTable()), wait: () => new Promise(() => {}), host: {
    llmOf: complete, llmForRoute: () => null, modelCatalog: () => undefined, readSessionLog: async () => null,
  } }
}

it('记忆只抬高同轮排序最前的消息，未命中轮不进入独立原话', async () => {
  const { deps, search } = await setup([
    { sessionId: 'best', seq: 1, text: 'alpha beta' },
    { sessionId: 'linked', seq: 1, text: 'alpha beta ' + '字'.repeat(30) },
    { sessionId: 'linked', seq: 2, text: 'alpha beta ' + '字'.repeat(60) },
    { sessionId: 'absent', seq: 1, text: '无关的出处' },
  ])
  const first = await search('alpha beta')
  expect(first.fill!.units.filter(unit => unit.isHit).map(unit => [unit.sessionId, unit.seq])).toEqual([['best', 1], ['linked', 1], ['linked', 2]])
  const { record } = await import('./helpers/record.ts')
  for (const id of ['linked', 'absent']) await deps.store.put(record({ id: `mem_${id}`, name: `alpha beta ${id}`, content: 'alpha beta', scope: 'workspace', workspacePath: '/proj', source: { sessionId: id, eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  const text = renderSearchResult(await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps))
  // 窗内显示按序号，另查装填顺序确认记忆投给哪条消息。
  const { retrieveDialogue, createContextFilter, finishDialogue } = await import('../src/tools/dialogue-search.ts')
  const context = await deps.host.contextOf(fakeExec())
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, deps.dialogue!, createContextFilter(context))
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const { memoryLane } = await import('../src/tools/memory-quotes.ts')
  const { memoryBridgeCandidates } = await import('../src/tools/query-expansion.ts')
  const { lane } = memoryLane(await memoryBridgeCandidates({ query: 'alpha beta' }, '/proj', deps), 'alpha beta', { store: db, gen: retrieval.gen, tokenizer: retrieval.tokenizer, allowed: retrieval.allowed })
  expect(lane.items).toHaveLength(2)
  const fused = await finishDialogue(retrieval, deps.dialogue!, { memory: lane })
  expect(fused.fill!.units.filter(unit => unit.isHit)[0]).toMatchObject({ sessionId: 'linked', seq: 1 })
  expect(text).not.toContain('无关的出处')
})

it.each([
  ['alpha beta', 'alpha', 'DIALOGUE_OR_FALLBACK_NOTE'],
  ['alpha beta gamma delta', 'alpha', 'DIALOGUE_LOW_COVERAGE_NOTE'],
  ['写锁', '抄写锁定', 'DIALOGUE_SUBSTRING_FALLBACK_NOTE'],
] as const)('查询 %s 的最终首条说明使用原查询覆盖', async (query, text, note) => {
  const { search } = await setup([{ seq: 1, text }])
  const format = await import('../src/search/dialogue-format.ts')
  expect((await search(query)).notes).toContain(format[note])
})

it('扩查全中消息只含一个原检索项时按原查询判弱', async () => {
  const { deps } = await setup([{ seq: 1, text: 'alpha gamma delta' }])
  const query = 'alpha beta missing other'
  await expandWith(deps, () => ({ complete: async () => 'gamma delta' }))
  const text = renderSearchResult(await executeSearch({ query, source: 'dialogue' }, fakeExec(), deps))
  const { DIALOGUE_LOW_COVERAGE_NOTE } = await import('../src/search/dialogue-format.ts')
  expect(text).toContain('alpha gamma delta')
  expect(text).toContain(DIALOGUE_LOW_COVERAGE_NOTE)
  expect(text).not.toContain(DIALOGUE_ASSEMBLED_NOTE)
})

it('单词零命中后扩查得到子串消息，不写首轮子串说明', async () => {
  const { deps } = await setup([{ seq: 1, text: '抄写锁定' }])
  await expandWith(deps, () => ({ complete: async () => '写锁' }))
  const text = renderSearchResult(await executeSearch({ query: 'missing', source: 'dialogue' }, fakeExec(), deps))
  const { DIALOGUE_SUBSTRING_FALLBACK_NOTE } = await import('../src/search/dialogue-format.ts')
  expect(text).toContain('抄写锁定')
  expect(text).not.toContain(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
})

it('三千码点查询的说明和逐词条数只读前两千零四十八码点', async () => {
  const { search } = await setup([{ seq: 1, text: 'alpha' }])
  const query = 'alpha beta' + ' '.repeat(2048 - 10) + ' gamma'.repeat(159)
  const result = await search(query)
  const direct = await search(query.slice(0, 2048))
  expect(result.notes).toEqual(['检索词超过 2048 字符，原话只按前 2048 字符查。', ...direct.notes])
  expect(result.notes.join('\n')).not.toContain('gamma')
})

it('补读消息抛错走暂时查不了，补读后已删除的消息不出现', async () => {
  const { execute } = await setup([{ seq: 1, text: 'alpha' }])
  beforeSql = sql => { if (sql.includes('seq >= ? AND seq <= ?')) throw new Error('补段不可读') }
  expect(renderSearchResult(await execute('alpha'))).toContain('暂时查不了')
  beforeSql = sql => { if (sql.includes('seq >= ? AND seq <= ?')) { beforeSql = () => {}; db.removeSession('s') } }
  expect(renderSearchResult(await execute('alpha'))).not.toContain('〔引用 s#1〕')
})

it('邻居首轮读取失败后扩查不再读取，补搜命中仍给出', async () => {
  const { deps } = await setup([{ seq: 1, text: 'alpha' }, { sessionId: 'extra', seq: 1, text: 'gamma' }])
  let attempts = 0
  beforeSql = sql => { if (sql.includes('WITH targets AS')) { attempts++; throw new Error('邻居不可读') } }
  await expandWith(deps, () => ({ complete: async () => 'gamma' }))
  const text = renderSearchResult(await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps))
  expect(text).toContain('gamma')
  expect(text).not.toContain('暂时查不了')
  expect(attempts).toBe(1)
})

it('同会话分开的窗口共用标题，消息断点显示间隔', async () => {
  const { search } = await setup(Array.from({ length: 10 }, (_, i) => ({ seq: i, text: i === 1 || i === 8 ? 'alpha' : `闲聊${i}` })))
  const result = await search('alpha')
  expect(result.windows).toHaveLength(2)
  const text = renderDialogueSearch(result)
  expect(text.match(/会话 s/g)).toHaveLength(1)
  expect(text).toContain(DIALOGUE_SEGMENT_GAP)
})

it('扩查独有的第一条按原查询命中词写说明，已附缺词消息不挤占独立窗口', async () => {
  const { deps } = await setup([
    { seq: 1, text: 'beta' },
    { sessionId: 'extra', seq: 1, text: 'alpha gamma delta' },
    ...Array.from({ length: 40 }, (_, i) => ({ sessionId: 'common', seq: i + 1, text: 'alpha' })),
  ])
  const { record } = await import('./helpers/record.ts')
  await deps.store.put(record({ name: 'alpha beta', content: 'alpha beta', scope: 'workspace', workspacePath: '/proj', source: { sessionId: 's', eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  deps.memoryQuotes = () => true
  await expandWith(deps, () => ({ complete: async () => 'gamma delta' }))
  const result = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  const { DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE_NOTE } = await import('../src/search/dialogue-format.ts')
  expect(result.hits[0]!.quote).toContain('beta')
  expect(result.dialogueText).toContain('alpha gamma delta')
  expect(result.dialogueText).toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect(result.dialogueText).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
  expect(result.dialogueText).not.toContain(DIALOGUE_ASSEMBLED_NOTE)
})

it('扩查请求的已附命中沿用从略文字，不重新带入从略正文', async () => {
  const { deps } = await setup([{ seq: 1, text: '抄写锁定' }])
  const { record } = await import('./helpers/record.ts')
  await deps.store.put(record({ name: '写锁', content: '抄写锁定', scope: 'workspace', workspacePath: '/proj', source: { sessionId: 's', eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  deps.memoryQuotes = () => true
  let request = ''
  await expandWith(deps, () => ({ complete: async input => { request = input.user; return 'missing' } }))
  const result = await executeSearch({ query: '写锁', source: 'both' }, fakeExec(), deps)
  expect(result.hits[0]!.quote).toContain(SAME_AS_MEMORY_NOTE)
  expect(request).toContain(SAME_AS_MEMORY_NOTE)
  expect(request).not.toContain('抄写锁定')
})

it('首轮候选被上下文排除后，扩查第一条按原查询实际命中判覆盖', async () => {
  const { deps, context } = await setup([
    { seq: 1, text: 'beta' }, { sessionId: 'extra', seq: 1, text: 'alpha gamma delta' },
    ...Array.from({ length: 40 }, (_, i) => ({ sessionId: 'common', seq: i + 1, text: 'alpha' })),
  ])
  context.session.handle = { surface: { nodes: [1] } }
  await expandWith(deps, () => ({ complete: async () => 'gamma delta' }))
  const result = await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps)
  const { DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE_NOTE } = await import('../src/search/dialogue-format.ts')
  expect(result.dialogueText).toContain('alpha gamma delta')
  expect(result.dialogueText).toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect(result.dialogueText).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
  expect(result.dialogueText).not.toContain(DIALOGUE_ASSEMBLED_NOTE)
})

it('已附缺词命中不参与首条说明和扩查节选，拿掉附原话也不计省略', async () => {
  const { deps } = await setup([{ seq: 1, text: 'alpha 缺词原话 ' + 'x'.repeat(3300) }])
  const { record } = await import('./helpers/record.ts')
  const { DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_OR_FALLBACK_NOTE } = await import('../src/search/dialogue-format.ts')
  const memory = record({ id: 'mem_partial', name: 'alpha beta', content: 'alpha beta 记忆', scope: 'workspace', workspacePath: '/proj', source: { sessionId: 's', eventRange: [1, 1], sourceMode: 'user-explicit' } })
  await deps.store.put(memory)
  deps.memoryQuotes = () => true
  let request = ''
  await expandWith(deps, () => ({ complete: async input => { request = input.user; return 'missing' } }))
  const full = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(full.hits[0]!.quote).toContain('alpha 缺词原话')
  expect.soft(full.dialogueText).not.toContain(DIALOGUE_ASSEMBLED_NOTE)
  expect.soft(full.dialogueText).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
  expect.soft(full.dialogueText).not.toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect.soft(request).not.toContain('alpha 缺词原话')
  deps.host.toolResultPrunerOf = () => ({ config: { thresholdChars: 3158 } })
  await deps.store.put({ ...memory, content: 'alpha beta ' + '长'.repeat(10000) })
  const trimmed = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(trimmed.hits[0]!.quote).toBeUndefined()
  expect(trimmed.dialogueText).not.toContain('条命中没有列出')
})

it('同一已附消息的待装段超预算且附原话被拿掉时只计一次省略', async () => {
  const givenText = 'alpha beta 已附段 ' + 'x'.repeat(3300)
  const { deps, dialogue, context } = await setup([{ seq: 1, text: givenText }, { seq: 1, segment: 1, text: 'alpha beta ' + '长'.repeat(10000) }])
  dialogue.budget = () => 500
  const { record } = await import('./helpers/record.ts')
  await deps.store.put(record({ id: 'mem_omitted', name: 'alpha beta', content: 'alpha beta 记忆', scope: 'workspace', workspacePath: '/proj', source: { sessionId: 's', eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  deps.memoryQuotes = () => true
  const retrieval = await retrieveDialogue({ query: 'alpha beta' }, context, dialogue, createContextFilter(context))
  if (retrieval.kind !== 'ready') throw new Error('未就绪')
  const filled = await finishDialogue(retrieval, dialogue, { attached: new Set(['["s",0]']), given: new Set(['["s",1,0]']) })
  expect(filled.fill!.omitted).toBe(1)
  expect(filled.fill!.attachedHits.map(segment => segment.segment)).toEqual([0])
  expect(filled.merged).toEqual([])
  const full = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(full.hits[0]!.quote).toContain(givenText)
  deps.host.toolResultPrunerOf = () => ({ config: { thresholdChars: 3158 } })
  const final = await executeSearch({ query: 'alpha beta', source: 'both' }, fakeExec(), deps)
  expect(final.hits[0]!.quote).toBeUndefined()
  expect(final.dialogueText).toContain('另有 1 条命中没有列出')
  expect(final.dialogueText).not.toContain('另有 2 条命中没有列出')
})

it('超过两千零四十八码点的查询在扩查请求中保留原文', async () => {
  const { deps } = await setup([{ seq: 1, text: 'alpha' }])
  const query = 'alpha beta ' + '𠮷'.repeat(2040) + ' 查询尾部'
  let request = ''
  await expandWith(deps, () => ({ complete: async input => { request = input.user; return 'missing' } }))
  await executeSearch({ query, source: 'dialogue' }, fakeExec(), deps)
  const { EXPANSION_QUERY_LEAD } = await import('../src/tools/query-expansion.ts')
  expect(request.split('\n\n')[0]).toBe(EXPANSION_QUERY_LEAD + '\n' + query)
})

it('超出附原话名额的独立命中与记忆正文相同时免计费且不进全文清单', async () => {
  const { MEMORY_QUOTE_LIMIT } = await import('../src/search/memory-quotes.ts')
  const rows = Array.from({ length: MEMORY_QUOTE_LIMIT + 1 }, (_, i) => ({ sessionId: `quote${i}`, seq: 1, text: `alpha 正文${i}` }))
  const { deps } = await setup([...rows, { sessionId: 'independent', seq: 1, text: 'alpha 独立正文' }])
  const { record } = await import('./helpers/record.ts')
  for (const row of rows) await deps.store.put(record({ id: `mem_${row.sessionId}`, name: 'alpha', content: row.text, scope: 'workspace', workspacePath: '/proj', source: { sessionId: row.sessionId, eventRange: [1, 1], sourceMode: 'user-explicit' } }))
  deps.memoryQuotes = () => true
  // 只记录真实收尾调用的输入，不替换模块实现或返回值。
  const finalization = vi.spyOn(searchBudget, 'finalizeSearch')
  const final = await executeSearch({ query: 'alpha', source: 'both' }, fakeExec(), deps)
  expect(finalization).toHaveBeenCalledTimes(1)
  const draft = finalization.mock.calls[0]![0]
  finalization.mockRestore()
  expect(final.hits).toHaveLength(MEMORY_QUOTE_LIMIT + 1)
  expect(final.hits.slice(0, MEMORY_QUOTE_LIMIT).every(hit => hit.quote !== undefined)).toBe(true)
  const last = final.hits[MEMORY_QUOTE_LIMIT]!
  expect(last.quote).toBeUndefined()
  const sessionId = last.id.slice('mem_'.length)
  const unit = draft.dialogue!.fill!.units.find(unit => unit.sessionId === sessionId)!
  expect(unit).toMatchObject({ isHit: true, isFull: true, costTokens: 0, text: last.content })
  expect(final.dialogueText).toContain(SAME_AS_MEMORY_NOTE)
  expect(final.dialogueText).not.toContain(last.content)
  let fullSegments: unknown
  searchBudget.finalizeSearch(draft, undefined, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
  expect(fullSegments).toEqual([{ key: '["independent",1,0]', text: 'alpha 独立正文' }])
})

it('窗口先显示缺词消息时，第一条说明仍按融合名次最好的全词消息判', async () => {
  const { search } = await setup([{ seq: 1, text: 'alpha' }, { seq: 2, text: 'alpha' }, { seq: 2, segment: 1, text: 'beta' }])
  const result = await search('alpha beta')
  expect(result.relaxation!.isRelaxed).toBe(true)
  expect(result.windows).toHaveLength(1)
  expect(result.windows[0]!.messages).toMatchObject([
    { seq: 1, isHit: true, rank: 1, tier: 'partial' },
    { seq: 2, isHit: true, rank: 0, tier: 'all' },
  ])
  expect(result.notes).toContain(DIALOGUE_ASSEMBLED_NOTE)
  const { DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE_NOTE } = await import('../src/search/dialogue-format.ts')
  expect(result.notes).not.toContain(DIALOGUE_OR_FALLBACK_NOTE)
  expect(result.notes).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
})

it('首轮只有一条命中时扩查节选仍不带窗口两侧的邻居', async () => {
  const { deps } = await setup([{ seq: 1, text: '前邻居独有文字' }, { seq: 2, text: 'alpha 命中正文' }, { seq: 3, text: '后邻居独有文字' }])
  let request = ''
  await expandWith(deps, () => ({ complete: async input => { request = input.user; return 'missing' } }))
  const result = await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps)
  expect(result.dialogueText).toContain('前邻居独有文字')
  expect(result.dialogueText).toContain('后邻居独有文字')
  const { EXPANSION_EXCERPTS_LEAD } = await import('../src/tools/query-expansion.ts')
  const excerpts = request.split(EXPANSION_EXCERPTS_LEAD)[1]!
  expect(excerpts).toContain('alpha 命中正文')
  expect(excerpts).not.toContain('前邻居独有文字')
  expect(excerpts).not.toContain('后邻居独有文字')
})

it.each(['模型调用', '解析', '查库'] as const)('扩查%s失败退回首轮时，全文清单仍是首轮实际给出的段', async failure => {
  const { deps } = await setup([
    { seq: 1, text: '前'.repeat(250) }, { seq: 2, text: 'alpha 首段' }, { seq: 2, segment: 1, text: 'alpha 末段' },
    { seq: 3, text: '短邻居' }, { sessionId: 'extra', seq: 1, text: 'gamma 扩查正文' },
  ])
  const finalization = vi.spyOn(searchBudget, 'finalizeSearch')
  await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps)
  let calls = 0
  let failedReads = 0
  await expandWith(deps, () => ({ complete: async () => {
    calls++
    if (failure === '模型调用') throw new Error('模型不可用')
    if (failure === '解析') return ''
    beforeSql = sql => { if (sql.includes('segments_fts MATCH')) { failedReads++; throw new Error('扩查不可读') } }
    return 'gamma'
  } }))
  const final = await executeSearch({ query: 'alpha beta', source: 'dialogue' }, fakeExec(), deps)
  expect(calls).toBe(1)
  expect(failedReads).toBe(failure === '查库' ? 1 : 0)
  const { EXPANSION_FAILED_NOTE } = await import('../src/tools/query-expansion.ts')
  expect(final.dialogueText).toContain(EXPANSION_FAILED_NOTE)
  expect(finalization).toHaveBeenCalledTimes(2)
  const drafts = finalization.mock.calls.map(([draft]) => draft)
  finalization.mockRestore()
  const lists = drafts.map(draft => {
    let fullSegments: unknown
    searchBudget.finalizeSearch(draft, undefined, renderSearchResult, (_records, _chars, segments) => { fullSegments = segments })
    return fullSegments
  })
  const expected = [
    { key: '["s",2,0]', text: 'alpha 首段' }, { key: '["s",2,1]', text: 'alpha 末段' }, { key: '["s",3,0]', text: '短邻居' },
  ]
  expect(lists[0]).toEqual(expected)
  expect(lists[1]).toEqual(expected)
})
