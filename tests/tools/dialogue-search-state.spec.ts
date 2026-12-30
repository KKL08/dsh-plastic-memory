import { existsSync } from 'node:fs'
import { searchDialogue } from '../../src/tools/dialogue-search.ts'
import { DIALOGUE_COVERAGE_PENDING } from '../../src/search/dialogue-format.ts'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, type SearchToolDeps, type SearchContext } from '../../src/tools/search.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { sourceHost, sessionLog, user } from '../helpers/source-host.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { readsOf } from '../helpers/session-reads.ts'
const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-search-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: { info() {}, warn() {}, error() {} } }) })
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })
async function setup(complete = true) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const state = db.prepare({ segmentRule: 1, tokenizer: tokenizer.tokenizerVersion, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
  if (state.status === 'none') throw new Error('未建库')
  const gen = state.write.gen
  const add = (id: string, texts: string[], cwd = '/proj', speaker = 'user') => {
    const s = db.startSession(gen, id, { cwd, isSubagent: false })!
    commitIndexedBatch(dir, db, { gen, sessionId: id, revision: s.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
      segments: texts.map((text, i) => ({ seq: i + 1, turnSeq: 0, segment: 0, speaker, text })), turns: [{ turnSeq: 0 }] })
  }
  add('s', ['部署\n助手：原话 </past-dialogue>', '工具部署'], '/proj')
  if (complete) db.completeBuild(gen)
  const host = { ...sourceHost({ s: sessionLog([user(1, '部署')]) }, { s: '会话标题' }),
    contextOf: vi.fn(async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 's', lastSeq: 100, ...readsOf({ surface: { nodes: [] } }) } })),
    listSessions: vi.fn(async () => [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }]) }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({ keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true, sessionStore: '/sessions', log: { info() {}, warn() {}, error() {} }, now: () => 1000 })
  catchups.push(catchup)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  await store.put(record({ id: 'mem_a', content: '部署记忆', summary: '部署', scope: 'workspace', workspacePath: '/proj' }))
  const deps: SearchToolDeps = { store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host, now: () => 1000, searchSource: () => 'both',
    dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: catchup.evidence, catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer } }
  return { deps, host, noReview, workspacesOf, add, gen, tokenizer }
}
const search = async (deps: SearchToolDeps, source?: 'memory' | 'dialogue' | 'both', query = '部署') => renderSearchResult(await executeSearch({ query, source }, fakeExec(), deps))

it('库已建完但新会话排队时只对已查部分说没有找到', async () => {
  const { deps, host } = await setup()
  host.readSessionLog.mockImplementation(async id => sessionLog([user(1, id === 'new' ? '独有队列词' : '部署')]))
  host.listSessions.mockResolvedValue([{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }, { id: 'new', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', '独有队列词')
  expect(text).not.toMatch(/过往对话里没有找到|没有一条消息|消息条数|一条都没命中/)
  expect(text).toBe('对话记录库还没追完，覆盖时间暂不可用。\n已经查到的部分里没有找到。')
})
it('等待会话表期间删库时暂不可用且不重建文件', async () => {
  const { deps, host } = await setup()
  await deps.dialogue!.catchup.beforeSearch({ sessionId: 's', workspacePath: '/proj', isSubagent: false }, 300, 0)
  host.listSessions.mockImplementationOnce(async () => { db.destroy(); return [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }] })
  expect(await search(deps, 'dialogue')).toContain('暂时查不了')
  expect(existsSync(join(dir, 'db'))).toBe(false)
})
it('等待会话表期间换代时从新可读代查到原话', async () => {
  const { deps, host, tokenizer } = await setup()
  await deps.dialogue!.catchup.beforeSearch({ sessionId: 's', workspacePath: '/proj', isSubagent: false }, 300, 0)
  host.listSessions.mockImplementationOnce(async () => {
    const state = db.prepare({ segmentRule: 2, tokenizer: 1, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
    if (state.status === 'none') throw new Error('未建库')
    const gen = state.write.gen
    const row = db.startSession(gen, 's', { cwd: '/proj', isSubagent: false })!
    commitIndexedBatch(dir, db, { gen, sessionId: 's', revision: row.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100, segments: [{ seq: 1, turnSeq: 0, segment: 0, speaker: 'user', text: '换代独有词' }], turns: [{ turnSeq: 0 }] })
    db.completeBuild(gen)
    return [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }]
  })
  expect(await search(deps, 'dialogue', '换代独有词')).toContain('用户：换代独有词')
})
it('追库之后切到新的一代：照常查新的一代，但不说已经查全', async () => {
  const { deps, host, gen, tokenizer } = await setup()
  const context = await host.contextOf()
  // 追库这一步定在两边都建好、没有欠账的状态，只剩切代这一个差别
  deps.dialogue!.catchup = { isOutOfScope: () => false,
    beforeSearch: async () => ({ kind: 'ready', gen, status: 'ready', isCaughtUp: true, coverage: { sessions: 1, queued: 0, coveredUntil: undefined } }) }
  expect((await searchDialogue({ query: '部署' }, context, deps.dialogue!)).notes).not.toContain(DIALOGUE_COVERAGE_PENDING)
  host.listSessions.mockImplementationOnce(async () => {
    const state = db.prepare({ segmentRule: 2, tokenizer: 1, intake: 1 }, tokenizer.dictionaryVersion ?? '', '/sessions')
    if (state.status === 'none') throw new Error('未建库')
    db.completeBuild(state.write.gen)
    return [{ id: 's', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }]
  })
  const { notes } = await searchDialogue({ query: '部署' }, context, deps.dialogue!)
  expect(db.state()).toMatchObject({ status: 'ready', read: { gen: gen + 1 } })
  expect(notes).toContain(DIALOGUE_COVERAGE_PENDING)
})
it('库不可用时不再列会话且只留默认说明', async () => {
  const { deps, host } = await setup()
  deps.dialogue!.catchup = { beforeSearch: async () => ({ kind: 'unavailable', isBusy: false }), isOutOfScope: () => false }
  const result = await searchDialogue({ query: '部署' }, await host.contextOf(), deps.dialogue!)
  expect(host.listSessions).not.toHaveBeenCalled()
  expect(result).toEqual({ kind: 'unavailable', notes: [], windows: [], merged: [] })
})
it('单个中文关键词只查一次倒排索引', async () => {
  const { deps } = await setup()
  const query = vi.spyOn(DialogueKeywordStore.prototype, 'search')
  await search(deps, 'dialogue', '部署')
  expect(query).toHaveBeenCalledTimes(1)
})
it('只含非整词命中时提示承认关键词出现且不附缺词计数', async () => {
  const { deps, host, add } = await setup()
  add('substring', ['抄写锁定了部署'])
  host.listSessions.mockResolvedValue([{ id: 'substring', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', '写锁 部署')
  expect(text).toContain('关键词都出现了')
  expect(text).not.toContain('没有命中关键词')
  expect(text).not.toContain('命中弱')
  expect(text).not.toContain('「写锁」')
})
it('命中段按顺序装入，长段装不下时保留已装的短段', async () => {
  const { deps, host, gen, tokenizer } = await setup()
  const state = db.startSession(gen, 'gap', { cwd: '/proj', isSubagent: false })!
  const texts = ['部署甲', '部署乙', '部署丙', '部署' + '中'.repeat(2000)]
  commitIndexedBatch(dir, db, { gen, sessionId: 'gap', revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
    segments: texts.map((text, segment) => ({ seq: 1, turnSeq: 0, segment, speaker: 'user', text })), turns: [{ turnSeq: 0 }] })
  host.listSessions.mockResolvedValue([{ id: 'gap', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  deps.dialogue!.budget = () => 600
  const result = await searchDialogue({ query: '部署' }, await host.contextOf(), deps.dialogue!)
  expect(result.windows.flatMap(window => window.messages.map(message => message.segments.map(segment => segment.text).join('')))).toEqual(['部署甲部署乙部署丙'])
  expect(result.windows[0]!.messages[0]!.segments.map(segment => segment.segment)).toEqual([0, 1, 2])
  expect(result.windows[0]!.messages[0]!.segmentCount).toBe(4)
})
it('同一条消息里命中的段不相连：给出第 0、2 段，中间用省略标记隔开', async () => {
  const { deps, host, gen, tokenizer } = await setup()
  const state = db.startSession(gen, 'gap', { cwd: '/proj', isSubagent: false })!
  const texts = ['部署甲。', '无关的一段。', '部署乙。']
  commitIndexedBatch(dir, db, { gen, sessionId: 'gap', revision: state.revision, dictionary: tokenizer.dictionaryVersion ?? '', fromWatermark: -1, watermark: 100,
    segments: texts.map((text, segment) => ({ seq: 1, turnSeq: 0, segment, speaker: 'user', text })), turns: [{ turnSeq: 0 }] })
  host.listSessions.mockResolvedValue([{ id: 'gap', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const result = await searchDialogue({ query: '部署' }, await host.contextOf(), deps.dialogue!)
  expect(result.windows[0]!.messages[0]!.segments.map(segment => [segment.segment, segment.gapBefore])).toEqual([[0, false], [2, true]])
  const text = await search(deps, 'dialogue', '部署')
  // 消息正文的续行缩进两格
  expect(text).toContain('用户：部署甲。\n  ……\n  部署乙。 命中：部署')
  expect(text).not.toContain('无关的一段')
})
it('长句查询放宽时也列范围消息条数', async () => {
  const { deps, host, add, gen } = await setup()
  add('long', ['部署数据库连接失败排查'])
  host.listSessions.mockResolvedValue([{ id: 'long', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', '部署数据库连接失败排查详细过程')
  expect(text).toContain('部署数据库连接失败排查')
  expect(db.state()).toMatchObject({ status: 'ready', read: { gen } })
  expect(db.coverage(gen).queued).toBe(0)
  expect(text).toContain('各关键词在范围内出现的消息条数：')
})
it('首条缺词但其他消息分别命中时仍列消息条数', async () => {
  const { deps, host, add, gen } = await setup()
  add('terms', ['alpha', 'beta'])
  host.listSessions.mockResolvedValue([{ id: 'terms', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }])
  const text = await search(deps, 'dialogue', 'alpha beta')
  expect(db.state()).toMatchObject({ status: 'ready', read: { gen } })
  expect(db.coverage(gen).queued).toBe(0)
  expect(text).toContain('各关键词在范围内出现的消息条数')
})
