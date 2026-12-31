import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { initialProvenance } from '../../src/change.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'
import { DIALOGUE_LOW_COVERAGE, DIALOGUE_NO_HIT, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_PARTIAL_NOTE, DIALOGUE_RETRY_HINT } from '../../src/search/dialogue-format.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { DialogueKeywordStore } from '../../src/storage/dialogue-keywords.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { DialogueCallCap } from '../../src/tools/dialogue-call-cap.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, type SearchArgs, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { keywordCandidates } from '../helpers/dialogue-batch.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { assistant, event, user } from '../helpers/source-host.ts'

// 带时间、说话人条件查原话：收录、对话记录库、关键词索引都是真的，会话日志是测试数据

type Said = [when: string, by: 'user' | 'assistant', text: string]
const LOG = { info() {}, warn() {}, error() {} }
const at = (when: string) => new Date(when).getTime()
const NOW = at('2026-12-31T12:00')
const HINT = '额外小提示，可酌情分析：'
let dir: string
let db: DialogueRecordStore
const cleanups: Array<() => void> = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-conditions-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); for (const run of cleanups.splice(0)) run(); db.close(); removeTree(dir) })

/** 每个会话一轮，消息从 11 号起。other 在别的项目，hidden 标了不回看，cur 是当前会话。 */
async function setup(talks: Record<string, Said[]>, { inContext = [], ...over }: Partial<SearchToolDeps> & { inContext?: number[] } = {}) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const logs = Object.fromEntries(Object.entries<Said[]>({ cur: [], ...talks }).map(([id, said]): [string, SessionLog] => [id, {
    header: { id, isSeeded: false }, inheritedEventCount: 0,
    events: [{ ...event(10, 'turn/start'), time: at(said[0]?.[0] ?? '2026-12-01T00:00') }, ...said.map(([when, by, text], i): RawEvent => ({ ...(by === 'user' ? user : assistant)(i + 11, text), time: at(when) }))],
  }]))
  const host = {
    readSessionLog: async (id: string) => logs[id] ?? null, sessionTitleOf: async (id: string) => `会话${id}`, archivedSessionIds: async () => null,
    listSessions: async () => Object.keys(logs).map(id => ({ id, cwd: id === 'other' ? '/other' : '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
    contextOf: async () => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 100, handle: undefined, inContextSeqs: () => inContext } }),
  }
  const noReview = new NoReviewList(dir)
  await noReview.mark('hidden', 1000)
  const catchup = new DialogueCatchup({
    keywordDir: dir, store: db, host, noReview, workspacesOf: ownDirectory, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj', '/other'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => NOW,
  })
  cleanups.push(() => catchup.stop())
  await catchup.advance(60_000)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  const deps: SearchToolDeps = {
    store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host, now: () => NOW, searchSource: () => 'dialogue',
    dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf: ownDirectory, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer },
    ...over,
  }
  const run = async (args: SearchArgs, extra: Partial<SearchToolDeps> = {}) => {
    const result = await executeSearch(args, fakeExec(), { ...deps, ...extra })
    return { result, text: renderSearchResult(result) }
  }
  return { deps, run, store, noReview }
}

const LAST_WEEK = { after: '2026-12-24', before: '2026-12-31' }

describe('筛选', () => {
  it('起点含、终点不含，两头各自单用也成立', async () => {
    const { run } = await setup({ a: [['2026-12-23T23:59:59', 'user', '部署甲']], b: [['2026-12-24T00:00', 'user', '部署乙']], c: [['2026-12-30T23:59:59', 'user', '部署丙']], d: [['2026-12-31T00:00', 'user', '部署丁']] })
    const found = async (args: Partial<SearchArgs>) => [...(await run({ query: '部署', ...args })).text.matchAll(/部署([甲乙丙丁])/g)].map(m => m[1]).sort().join('')
    expect(await found(LAST_WEEK)).toBe('丙乙')
    expect(await found({ after: '2026-12-24' })).toBe('丁丙乙')
    expect(await found({ before: '2026-12-24' })).toBe('甲')
    expect(await found({ after: '24h' })).toBe('丁丙')
  })

  it('role 只管命中的是谁说的，前后相邻的另一方照常带出', async () => {
    const { run } = await setup({ a: [['2026-12-25T10:00', 'user', '限流阈值定多少'], ['2026-12-25T10:01', 'assistant', '限流阈值建议五十']] })
    for (const [role, hit, neighbor] of [['user', '定多少', '建议五十'], ['assistant', '建议五十', '定多少']] as const) {
      const { text } = await run({ query: '限流', role })
      expect(text).toMatch(new RegExp(`${hit} 命中：限流`))
      expect(text).toContain(neighbor)
      expect(text).not.toMatch(new RegExp(`${neighbor} 命中`))
      expect(text.split('\n')[0]).toBe(`原话只看${role === 'user' ? '用户' : '助手'}说的。`)
    }
  })

  it('范围外有两百条更相关的，范围内那一条仍找得到', async () => {
    const { run } = await setup({
      ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`x${i}`, [['2026-12-01T10:00', 'user', '灰度发布']] satisfies Said[]])),
      a: [['2026-12-25T10:00', 'user', `灰度这件事${'先放一放，'.repeat(80)}`]],
    })
    const { text } = await run({ query: '灰度 发布', ...LAST_WEEK })
    expect(text).toContain('灰度这件事')
    expect(text).not.toContain('灰度发布')
  })

  it('不回看的会话、别的项目、当前上下文里的消息，带条件也查不到', async () => {
    const said: Said[] = [['2026-12-25T10:00', 'user', '部署口令']]
    const { run } = await setup({ other: said, hidden: said, cur: said }, { inContext: [11] })
    const { text } = await run({ query: '部署 口令', ...LAST_WEEK, role: 'user' })
    expect(text).not.toContain('部署口令')
    expect(text).toContain('当前对话里还有 1 条消息也含这些词')
    expect(text).toContain('除了还在当前上下文里的，这个范围内没有找到。')
    expect(text).not.toContain(HINT)
  })

  it('读不出当前上下文里有哪些消息时，当前会话没查，不说范围外有没有', async () => {
    const { deps, run } = await setup({ cur: [['2026-12-18T10:00', 'user', '灰度比例']], a: [['2026-12-25T10:00', 'user', '话题']] })
    const host = { ...deps.host, contextOf: async () => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 100, inContextSeqs: () => undefined } }) }
    const { text } = await run({ query: '灰度 比例', ...LAST_WEEK }, { host })
    expect(text).toContain('这个范围内没有找到。')
    expect(text).not.toContain(HINT)
  })

  it('只查原话时，范围外的记忆不影响原话的先后', async () => {
    const ids = [...'abcdefghi']
    const { run, store } = await setup(Object.fromEntries(ids.map((id, i) => [id, [['2026-12-23T23:59', 'user', '请帮忙'], [`2026-12-24T00:0${i}`, 'assistant', '灰度比例']] satisfies Said[]])))
    const order = async (args: SearchArgs) => [...(await run({ query: '灰度比例', ...args })).text.matchAll(/会话([a-i]) ·/g)].map(m => m[1])
    const before = await order(LAST_WEEK)
    const when = at('2026-12-23T23:59:30')
    await store.put(record({ id: 'mem_a', name: '灰度比例', content: '灰度比例', createdAt: when, updatedAt: when, ...initialProvenance({ sessionId: 'a', eventRange: [10, 11], sourceMode: 'user-explicit', at: when - 30_000 }, 'main', when) }))
    expect((await order({}))[0]).toBe('a')
    expect(await order(LAST_WEEK)).toEqual(before)
  })

  it('向量在取前几名之前筛；没有符合条件的消息时一条都不给', async () => {
    const vectors = new VectorLayer(dir, async () => undefined)
    cleanups.push(() => vectors.close())
    // 范围外的和查询同向，范围内的偏一些
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => Response.json({
      data: (JSON.parse(String(init.body)).input as string[]).map((text, index) => ({ index, embedding: text.includes('核对清单') ? [0.6, 0.8] : [1, 0] })),
    }))
    const { run, store, noReview } = await setup({
      // 都在同一个会话里：只按会话筛挡不住前面这些
      a: [...Array.from({ length: 200 }, (_, i): Said => ['2026-12-01T10:00', 'user', `上线手册${i}`]), ['2026-12-25T10:00', 'user', '核对清单'],
        ...Array.from({ length: 60 }, (_, i): Said => ['2026-12-31T10:00', 'assistant', `上线手册乙${i}`])],
    })
    vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
    await new VectorBackfill(store, vectors, { store: db, noReview, isEnabled: () => true }).advance()
    const { text } = await run({ query: 'release', ...LAST_WEEK }, { vectors })
    // 命中的只有这一条，前后相邻的作为上下文带出
    expect(text).toContain('按意思相近（向量近似）找到，没有命中查询词（a#211）。')
    const byUser = await run({ query: 'release', after: '2026-12-24', role: 'user' }, { vectors })
    expect(byUser.text).toContain('没有命中查询词（a#211）。')
    expect((await run({ query: 'release', ...LAST_WEEK, role: 'assistant' }, { vectors })).text).toBe('只看 2026-12-24 00:00 起、2026-12-31 00:00 前的内容，原话只看助手说的。\n这个范围内没有找到。\n各关键词在范围内出现的消息条数：release 0 条（计数包含当前上下文里的消息）。范围内一条都没命中的：release。\n' + `${HINT}范围外也没有同时含全部关键词的原话。关键词、时间、role 都可以调整。`)
  })
})

describe('参数', () => {
  it('写错或搭配不对时报错，不占连着搜原话的次数', async () => {
    const callCap = new DialogueCallCap()
    const claim = vi.spyOn(callCap, 'claim')
    const { run } = await setup({}, { callCap })
    for (const args of [{ query: '部署', after: '上周' }, { query: '部署', after: '1d', before: '2d' }, { after: '7d' }, { query: ' ', role: 'user' }, { types: ['knowledge'], before: '7d' }, { id: 'mem_a', history: true, after: '7d' }] satisfies SearchArgs[]) {
      const { result } = await run(args)
      expect(result.noteCode).toBe('invalid-args')
      expect(result.conditionsNote).toBeUndefined()
    }
    expect(claim).not.toHaveBeenCalled()
  })

  it('次数用完时什么都没查，不写范围', async () => {
    const { run } = await setup({}, { callCap: { claim: () => false, hasCallsToSpare: () => false } as unknown as DialogueCallCap })
    expect((await run({ query: '部署', after: '7d' })).text).toMatch(/^原话的连续检索次数已用完/)
  })

  it('没列出的、因长度省略的命中，要接着看就连条件一起带', async () => {
    const fullTextLedger = { hasSegment: () => false, has: () => false, record() {}, recordSegments() {} } as unknown as SearchToolDeps['fullTextLedger']
    const { deps, run } = await setup(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`s${i}`, [['2026-12-25T10:00', 'user', `部署第${i}步。${'说明文字，'.repeat(100)}`]] satisfies Said[]])))
    const search = (args: Partial<SearchArgs>, chars: number) => run({ query: '部署', ...args }, { fullTextLedger, host: { ...deps.host, toolResultPrunerOf: () => undefined }, outputBudget: () => chars })
    const again = '原样带上 query、after、role，不带 offset 再搜一次，会接着给。'
    expect((await search({ after: '2026-12-24', role: 'user' }, 50_000)).text).toContain(`条命中没有列出；要看后面的，${again}`)
    expect((await search({ after: '2026-12-24', role: 'user' }, 3000)).text).toContain(again)
    expect((await search({}, 50_000)).text).toContain('原样带上 query、不带 offset 再搜一次，会接着给。')
  })

  it('给过全文的段换个条件再搜，列进已给过', async () => {
    const { deps, run } = await setup({ a: [['2026-12-25T10:00', 'user', '部署口令']] })
    const handle = {}
    const extra = { fullTextLedger: new FullTextLedger(), host: { ...deps.host, toolResultPrunerOf: () => undefined, contextOf: async (exec: Parameters<typeof deps.host.contextOf>[0]) => { const context = await deps.host.contextOf(exec); return { ...context, session: { ...context.session, handle } } } } }
    expect((await run({ query: '部署' }, extra)).text).toContain('部署口令')
    const { text } = await run({ query: '部署', ...LAST_WEEK }, extra)
    expect(text).not.toContain('部署口令')
    expect(text).toContain('已经给过全文，不再重复。可用 memory_source 带上引用再看：a#11')
  })
})

describe('没有全中时的小提示', () => {
  const hintOf = (text: string) => text.split('\n').find(line => line.startsWith(HINT))?.slice(HINT.length)
  const filler: Said = ['2026-12-25T09:00', 'user', '别的话题']

  it.each<[string, Said[], Partial<SearchArgs>, string | undefined]>([
    ['另一方在范围内说过', [['2026-12-25T10:00', 'assistant', '灰度比例'], ['2026-12-18T10:00', 'user', '灰度比例']], { ...LAST_WEEK, role: 'user' }, '助手说的里有同时含全部关键词的。关键词、时间、role 都可以调整。'],
    ['只给 role', [['2026-12-25T10:00', 'user', '灰度比例']], { role: 'assistant' }, '用户说的里有同时含全部关键词的。关键词、role 都可以调整。'],
    ['同一方在范围外说过', [['2026-12-18T10:00', 'user', '灰度比例'], ['2026-12-19T10:00', 'assistant', '灰度比例']], { ...LAST_WEEK, role: 'user' }, '范围外有同时含全部关键词的原话，离得最近的一条在 2026-12-18。关键词、时间、role 都可以调整。'],
    ['两样都不符合', [['2026-12-18T10:00', 'assistant', '灰度比例']], { ...LAST_WEEK, role: 'user' }, '范围外有同时含全部关键词的原话，是助手说的，离得最近的一条在 2026-12-18。关键词、时间、role 都可以调整。'],
    ['都没有，范围内也空', [['2026-12-18T10:00', 'user', '灰度']], LAST_WEEK, '范围外也没有同时含全部关键词的原话。关键词、时间都可以调整。'],
    ['都没有，范围内有部分命中', [['2026-12-25T10:00', 'user', '灰度'], ['2026-12-18T10:00', 'user', '灰度']], LAST_WEEK, undefined],
    ['最近的一条和边界同一天，写到时刻', [['2026-12-31T08:30', 'user', '灰度比例']], LAST_WEEK, '范围外有同时含全部关键词的原话，离得最近的一条在 2026-12-31 08:30。关键词、时间都可以调整。'],
    ['只有数字的查询照常反馈', [['2026-12-18T10:00', 'user', '端口 8080']], { query: '8080', ...LAST_WEEK }, '范围外有同时含全部关键词的原话，离得最近的一条在 2026-12-18。关键词、时间都可以调整。'],
    ['范围内有子串全中', [['2026-12-25T10:00', 'user', 'xmanage'], ['2026-12-18T10:00', 'user', 'age']], { query: 'age', ...LAST_WEEK }, undefined],
  ])('%s', async (_name, said, args, expected) => {
    const { run } = await setup({ ...Object.fromEntries(said.map((one, i) => [`s${i}`, [one]])), z: [filler] })
    const { text } = await run({ query: '灰度 比例', ...args })
    expect(hintOf(text)).toBe(expected)
    expect(text.includes('这个范围内没有找到。')).toBe(expected !== undefined)
    expect(text).not.toContain(DIALOGUE_NO_HIT)
  })

  it('范围内有部分命中、范围外有全中：照旧说命中弱，不劝换词，也不带出范围外的内容', async () => {
    const { run } = await setup({ a: [['2026-12-25T10:00', 'user', '灰度']], b: [['2026-12-18T10:00', 'user', '灰度比例和回滚口令改成百分之五']] })
    const { text } = await run({ query: '灰度 比例 回滚 口令', ...LAST_WEEK })
    expect(text).toContain(DIALOGUE_LOW_COVERAGE)
    expect(text).not.toContain(DIALOGUE_RETRY_HINT)
    expect(hintOf(text)).toBe('范围外有同时含全部关键词的原话，离得最近的一条在 2026-12-18。')
    expect(text).not.toContain('百分之五')
    expect((await run({ query: '灰度 比例 回滚 口令', after: '2026-12-24' })).text).toContain(DIALOGUE_LOW_COVERAGE)
  })

  it('全中的消息还在上下文里：不出小提示，也不说没有全中', async () => {
    const { run } = await setup({ cur: [['2026-12-25T10:00', 'user', '灰度比例']], a: [['2026-12-25T10:00', 'user', '灰度']], b: [['2026-12-18T10:00', 'user', '灰度比例']] }, { inContext: [11] })
    const { text } = await run({ query: '灰度 比例', ...LAST_WEEK })
    expect(text).toContain(DIALOGUE_PARTIAL_NOTE)
    expect(text).not.toMatch(/没有一条消息|额外小提示/)
    // 不带条件时照原有说法
    expect((await run({ query: '灰度 比例', source: 'dialogue' })).text).not.toContain(HINT)
  })

  it('不带条件时放宽的说明原样不变', async () => {
    const { run } = await setup({ cur: [['2026-12-25T10:00', 'user', '灰度比例']], a: [['2026-12-25T10:00', 'user', '灰度']], z: Array(10).fill(filler) }, { inContext: [11] })
    expect((await run({ query: '灰度 比例' })).text).toContain(DIALOGUE_OR_FALLBACK_NOTE)
  })

  it('唯一的全中在不回看的会话、别的项目或当前上下文里：不算范围外有', async () => {
    const said: Said[] = [['2026-12-18T10:00', 'user', '灰度比例']]
    const { run } = await setup({ hidden: said, other: said, cur: said }, { inContext: [11] })
    expect(hintOf((await run({ query: '灰度 比例', ...LAST_WEEK })).text)).toBe('范围外也没有同时含全部关键词的原话。关键词、时间都可以调整。')
  })

  it('最近的一条按离范围的距离算，不看会话和消息的先后；索引里有、正文对不上的不算', async () => {
    const { run } = await setup({
      a: [['2026-12-10T10:00', 'user', '灰度比例']], b: [['2027-01-02T10:00', 'user', '灰度比例']], c: [['2026-12-20T10:00', 'user', '灰度比例'], ['2026-12-15T10:00', 'user', '灰度比例']],
      d: [['2026-12-22T10:00', 'user', 'abc bcd']],
    })
    expect(hintOf((await run({ query: '灰度 比例', ...LAST_WEEK })).text)).toContain('2027-01-02')
    // abcd 的三字片段都在，连起来的词不在
    expect(hintOf((await run({ query: 'abcd', ...LAST_WEEK })).text)).toContain('范围外也没有')
  })

  it('连着搜原话的次数快用完时，不提可以调什么', async () => {
    const { run } = await setup({ a: [['2026-12-18T10:00', 'user', '灰度比例']] }, { callCap: { claim: () => true, hasCallsToSpare: () => false } as unknown as DialogueCallCap })
    expect(hintOf((await run({ query: '灰度 比例', ...LAST_WEEK })).text)).toBe('范围外有同时含全部关键词的原话，离得最近的一条在 2026-12-18。')
  })

  it('不带条件、或范围内已有全中时，不去看条件之外', async () => {
    const { run } = await setup({ a: [['2026-12-25T10:00', 'user', '灰度比例']], b: [['2026-12-18T10:00', 'user', '灰度']] })
    const search = vi.spyOn(DialogueKeywordStore.prototype, 'search')
    await run({ query: '灰度 比例', ...LAST_WEEK })
    expect(search.mock.calls.every(([, scope]) => scope.time !== undefined)).toBe(true)
    search.mockClear()
    const { text } = await run({ query: '灰度 没有的词' })
    expect(search.mock.calls.every(([, scope]) => scope.time === undefined)).toBe(true)
    expect(text).not.toContain(HINT)
  })
})

it('只查了记忆时说明 role 没有生效；两路都查时两段各说各的', async () => {
  const { run, store } = await setup({ a: [['2026-12-18T10:00', 'user', '灰度比例']] })
  await store.put(record({ id: 'mem_a', content: '灰度比例', createdAt: at('2026-12-25T10:00'), updatedAt: at('2026-12-25T10:00') }))
  for (const [args, configured] of [[{ source: 'memory' }, 'both'], [{}, 'memory'], [{ topic: '*' }, 'memory']] as const) {
    const { text } = await run({ query: '灰度 比例', role: 'user', ...args }, { searchSource: () => configured })
    expect(text.split('\n')[0]).toBe('这次只查了记忆，role 只管原话，没有生效。')
    expect(text).toContain('[mem_a]')
  }
  const { text } = await run({ query: '灰度 比例', source: 'both', ...LAST_WEEK })
  expect(text).toMatch(/^只看 2026-12-24 00:00 起、2026-12-31 00:00 前的内容。\n【记忆条目】\n/)
  expect(text).toContain('[mem_a]')
  expect(text.split('【其他原话】')[1]).toContain(`${HINT}范围外有同时含全部关键词的原话`)
})
