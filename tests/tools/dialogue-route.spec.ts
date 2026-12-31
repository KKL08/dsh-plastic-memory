import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import type { DialogueRoute, SessionSearch, SessionSearchCoverage, SessionsQuery, WithinSessionQuery } from '../../src/capabilities/session-search.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DIALOGUE_INCOMPLETE_NOTES, DIALOGUE_NO_HIT, DIALOGUE_SECTION_HEADING, dialogueNote } from '../../src/search/dialogue-format.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { searchDialogue } from '../../src/tools/dialogue-search.ts'
import { MEMORY_BRIDGE_DEADLINE_MS } from '../../src/tools/memory-bridge.ts'
import { executeSearch, renderSearchResult, type SearchArgs } from '../../src/tools/search.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { QUERY_TIMEOUT_MS } from '../../src/vector/embedding.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { coreInputs } from '../helpers/core-inputs.ts'
import { CorpusSearch, type CorpusMessage } from '../helpers/corpus-search.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { removeTree } from '../helpers/remove-tree.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { event, SOURCE_TIME, sourceHost, user } from '../helpers/source-host.ts'
import { equalEmbeddings, useVectorClock } from '../helpers/vector.ts'

// 原话检索按路线选候选从哪来：装配、追库和对话记录库是真的，宿主搜索能力和路线判定是假的

const CURRENT = 'cur'
let dir: string
let cleanups: Array<{ run(): void | Promise<void> }> = []
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'pm-dialogue-route-')) })
afterEach(async () => {
  for (const { run } of cleanups.splice(0).reverse()) await run()
  removeTree(dir)
})

interface WorldOptions {
  /** 不给就是宿主没有这组能力。 */
  route?: DialogueRoute
  index?: 'open' | 'blocked' | 'partial'
  source?: 'dialogue' | 'both'
  quotes?: boolean
  semantic?: boolean
  /** 宿主登记为已归档的会话；null 是读不到，给函数就照它读。 */
  archived?: string[] | null | (() => Promise<ReadonlySet<string> | null>)
  titles?: Record<string, string>
  search?: (corpus: CorpusMessage[]) => SessionSearch
}

/** talks 是各会话从 11 号起的用户消息，宿主的索引里也是这些；当前会话是 cur，里面没有要查的内容。 */
function world(talks: Record<string, string[]>, { route, index = route === 'host' ? 'blocked' : 'open', source = 'both', quotes = false, semantic = false, archived = [], titles, search = corpus => new CorpusSearch(corpus) }: WorldOptions = {}) {
  const all = { [CURRENT]: ['别的'], ...talks }
  const events = (texts: string[]): RawEvent[] => [event(10, 'turn/start'), ...texts.map((text, i) => user(i + 11, text))]
  const logs = Object.fromEntries(Object.entries(all).map(([id, texts]) => [id, { header: { id, isSeeded: false }, inheritedEventCount: 0, events: events(texts) }]))
  const inputs = coreInputs(dir)
  const { capabilities, settings } = inputs
  const path = join(inputs.environment.localStateDir, 'dialogue-keywords-v1-g1.sqlite')
  // 用同名目录挡住索引文件，保证宿主路线的用例确实查了宿主。
  if (index === 'blocked') mkdirSync(path, { recursive: true })
  Object.assign(inputs.callbacks, { hasBackgroundTimer: () => index === 'partial' })
  const context = async () => ({ workspacePath: '/proj', usesGlobal: true, delegationDepth: 0, session: { id: CURRENT, lastSeq: 100, turnStartSeq: undefined, ...readsOf({ surface: { nodes: [] }, header: { cwd: '/proj' } }) } })
  const archivedSessionIds = vi.fn(typeof archived === 'function' ? archived : async () => archived && new Set(archived))
  Object.assign(capabilities.host, sourceHost(logs, titles), {
    archivedSessionIds,
    contextOf: context, listSessions: async () => Object.keys(all).map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
  })
  capabilities.attribution.ofListed = ownDirectory
  settings.search.source = { get: () => source }
  settings.search.memoryQuotes = { get: () => quotes }
  Object.assign(settings.search.semantic, { enabled: { get: () => semantic }, baseUrl: { get: () => 'https://embed.test' }, model: { get: () => 'test' } })
  const corpus = search(Object.entries(all).flatMap(([sessionId, texts]) => texts.map((text, i) => ({ sessionId, seq: i + 11, text }))))
  const state = { route }
  if (route !== undefined) capabilities.hostSearch = { search: corpus, routing: { isAvailable: () => state.route === 'host' } }
  const core = assembleCore(inputs)
  cleanups.push(...core.cleanups)
  const run = async (query: string, args: Partial<SearchArgs> = {}) => {
    const result = await executeSearch({ query, ...args }, fakeExec(), core.toolDeps.search)
    return { result, text: renderSearchResult(result) }
  }
  const collect = () => core.dialogueCatchup.beforeSearch({ sessionId: CURRENT, workspacePath: '/proj', isSubagent: false }, 60_000, 60_000)
  const backfill = async () => {
    await collect()
    await new VectorBackfill(core.store, core.vectors, { store: core.dialogueStore, noReview: core.noReview, isEnabled: () => true }).advance()
  }
  return { core, run, state, path, logs, backfill, collect, context, archivedSessionIds, stateDir: inputs.environment.localStateDir }
}

/** 记录库里存了几段正文、几行全文索引。 */
function rowsOf(stateDir: string) {
  const db = new DatabaseSync(join(stateDir, DIALOGUE_RECORDS_FILE), { readOnly: true })
  try {
    const count = (table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    return { segments: count('segments'), fullText: count('messages_fts') }
  } finally { db.close() }
}

/** 出处是 sessionId 第一轮的一条项目记忆。 */
const anchored = (sessionId: string, partial: Partial<MemoryRecord>): MemoryRecord => {
  const source = { sessionId, eventRange: [10, 11] as [number, number], sourceMode: 'user-explicit' as const }
  return record({ scope: 'workspace', workspacePath: '/proj', ...partial, source, sourceTrail: [{ ...source, at: SOURCE_TIME + 10, change: 'create' }] })
}

// 单条消息超过六千 token，命中在末段
const LONG = `开头。${'无关背景。\n\n'.repeat(4000)}压轴的火山计划。`

describe('走哪条路', () => {
  it('没有宿主搜索：只查自建索引，长消息的后半段也搜得到', async () => {
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'], long: [LONG] })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect((await run('火山计划')).text).toContain('压轴的火山计划')
    expect(rowsOf(stateDir).fullText).toBe(0)
  })

  it('判定答自建：一次都不问宿主搜索，旧表保持为空', async () => {
    const asked = vi.fn()
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'self-built', search: corpus => Object.assign(new CorpusSearch(corpus), { beforeAnswer: asked }) })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect(asked).not.toHaveBeenCalled()
    expect(rowsOf(stateDir)).toEqual({ segments: 2, fullText: 0 })
  })

  it('宿主可用：原话由宿主搜索找到，长消息的后半段也搜得到；收进库的消息不写全文索引', async () => {
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'], long: [LONG] }, { route: 'host' })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect((await run('火山计划')).text).toContain('压轴的火山计划')
    const rows = rowsOf(stateDir)
    expect(rows.segments).toBeGreaterThan(3)
    expect(rows.fullText).toBe(0)
  })

  it('追库时建完了索引，即使宿主可用也只查自己的索引', async () => {
    const asked = vi.fn()
    const { run, stateDir } = world({ a: ['部署脚本'] }, { route: 'host', index: 'open', search: () => Object.assign(new CorpusSearch([]), { beforeAnswer: asked }) })
    expect((await run('部署')).text).toContain('部署脚本')
    expect(asked).not.toHaveBeenCalled()
    expect(rowsOf(stateDir).fullText).toBe(0)
  })

  it('建完后放行的会话落后，仍查自己的索引并说明覆盖范围', async () => {
    const asked = vi.fn()
    const { run, collect, logs, path } = world({ a: ['部署脚本'] }, { route: 'host', index: 'open', search: () => Object.assign(new CorpusSearch([]), { beforeAnswer: asked }) })
    await collect()
    const db = new DatabaseSync(path)
    try {
      db.exec("CREATE TRIGGER full BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, '磁盘已满'); END")
      logs[CURRENT]!.events.push(user(12, '新增'))
      const { text } = await run('部署 回滚')
      expect(text).toContain('部署脚本')
      expect(text).toContain('原话的关键词索引还在建，已覆盖 1 个会话，这次可能没查全。')
      expect(text).toContain('这次给出的是含部分关键词的消息。')
      expect(text).not.toMatch(/没有一条消息|消息条数|一条都没命中/)
      expect(asked).not.toHaveBeenCalled()
    } finally { db.close() }
  })

  it('记录库只收了当前会话且已进索引，先走宿主，撤下服务后能查到这期间收的原话', async () => {
    const asked = vi.fn()
    const { run, state, stateDir, core } = world({ cur: ['部署脚本'], a: ['待收'] }, { route: 'host', index: 'partial', search: corpus => Object.assign(new CorpusSearch(corpus), { beforeAnswer: asked }) })
    expect((await run('部署')).text).toContain('部署脚本')
    expect(asked).toHaveBeenCalled()
    expect(rowsOf(stateDir)).toEqual({ segments: 1, fullText: 0 })
    expect(core.dialogueCatchup.keywordStatus(1, [CURRENT])).toMatchObject({ builtAt: undefined, lagging: false, coveredSessions: 1 })
    state.route = 'self-built'
    asked.mockClear()
    const { text } = await run('部署')
    expect(text).toContain('部署脚本')
    expect(text).toContain('原话的关键词索引还在建，已覆盖 1 个会话，这次可能没查全。')
    expect(asked).not.toHaveBeenCalled()
    const empty = (await run('回滚')).text
    expect(empty).toContain('已经查到的部分里没有找到。')
    expect(empty).not.toMatch(/过往对话里没有找到|消息条数|一条都没命中/)
  })

  it.each(['both', 'dialogue'] as const)('索引打不开且宿主不可用（来源 %s）：原话报不可用，记忆照常返回，旧表仍为空', async source => {
    const { core, run, state, stateDir } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'host', source })
    await core.store.put(record({ id: 'mem_deploy', content: '部署前先跑测试' }))
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    state.route = 'self-built'
    const { result, text } = await run('部署')
    expect(text).toContain(dialogueNote('dialogue-unavailable'))
    expect(text).not.toContain('部署脚本放在 ops 目录')
    expect(result.hits.map(h => h.id)).toEqual(['mem_deploy'])
    core.dialogueStore.destroy()
    await run('部署')
    expect(rowsOf(stateDir)).toEqual({ segments: 1, fullText: 0 })
  })

  it('追库期间宿主服务才就绪，索引打不开时这次就走宿主', async () => {
    const asked = vi.fn()
    const { logs, run, state } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'self-built', index: 'blocked', search: corpus => Object.assign(new CorpusSearch(corpus), { beforeAnswer: asked }) })
    const events = logs[CURRENT]!.events
    Object.defineProperty(logs[CURRENT], 'events', { get() { state.route = 'host'; return events } })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect(asked).toHaveBeenCalled()
  })

  it('自己的索引在查候选时出错，原话暂时查不了，不改查宿主', async () => {
    const asked = vi.fn()
    const { collect, path, run } = world({ a: ['deploy'] }, { route: 'host', index: 'open', search: corpus => Object.assign(new CorpusSearch(corpus), { beforeAnswer: asked }) })
    await collect()
    const db = new DatabaseSync(path)
    try { db.exec('DROP TABLE grams') } finally { db.close() }
    const { text } = await run('deploy')
    expect(text).toContain(dialogueNote('dialogue-unavailable'))
    expect(asked).not.toHaveBeenCalled()
  })

  it('核对关键词前已到时限，说明超时，不报零命中和条数', async () => {
    const { core, context } = world({ a: ['部署脚本'] })
    const result = await searchDialogue({ query: '部署', hostDeadline: 0 }, await context(), core.toolDeps.search.dialogue!)
    expect(result.notes).toEqual([DIALOGUE_INCOMPLETE_NOTES['timed-out'], '已经查到的部分里没有找到。'])
    expect(result.windows).toEqual([])
  })

  it('查全时给出子串说明、放宽后的条数和未核对完的上界', async () => {
    const { run, collect } = world({ a: ['superuser', 'python3', ...Array(2000).fill('python 2')] })
    await collect()
    expect((await run('user')).text).toContain('关键词都出现了，但有的不是完整的词，以下按相关性排序。')
    expect((await run('python3 zebra')).text).toContain('各关键词在范围内出现的消息条数：python 3 至多 2001 条、zebra 0 条')
    expect((await run('zebra')).text).toContain('各关键词在范围内出现的消息条数：zebra 0 条')
  })

  it('宿主的索引还在后台建：说可能没查全，不说没有找到', async () => {
    const coverage = { isComplete: false, progress: { state: 'indexing', counts: { indexed: 2, total: 9 } } } as const
    const { run } = world({}, { route: 'host', search: corpus => Object.assign(new CorpusSearch(corpus), { coverage }) })
    const { text } = await run('部署')
    expect(text).toContain('DeepSeek Harness 的会话索引还没建完，这次原话可能没查全。')
    expect(text).not.toContain(DIALOGUE_NO_HIT)
    expect(text).toContain('已经查到的部分里没有找到。')
    expect(text).not.toMatch(/消息条数|一条都没命中/)
  })
})

it('跨会话查询没给当前会话、单查它才找到压缩掉的旧消息：照样给出正文，不说没有找到', async () => {
  const { run } = world({ [CURRENT]: ['部署脚本放在 ops 目录'] }, { route: 'host', search: corpus => {
    const search = new CorpusSearch(corpus)
    search.searchSessions = async () => ({ kind: 'answered', hits: [], hasMore: false, coverage: { isComplete: false, progress: { state: 'indexing' } } })
    return search
  } })
  const { text } = await run('部署')
  expect(text).toContain('部署脚本放在 ops 目录')
  expect(text).not.toContain(DIALOGUE_NO_HIT)
  expect(text).not.toContain('一条都没命中')
  expect(text).not.toContain(DIALOGUE_INCOMPLETE_NOTES['index-incomplete'])
})

/** 逐个会话取多处命中时一直不返回，直到被取消；在这之前跨会话的命中已经拿到。 */
class StallingSearch extends CorpusSearch {
  readonly stalled: Promise<void>
  private markStalled!: () => void
  constructor(corpus: readonly CorpusMessage[]) {
    super(corpus)
    this.stalled = new Promise(resolve => { this.markStalled = resolve })
  }
  override async searchSessions(query: SessionsQuery) {
    return query.signal!.aborted ? { kind: 'aborted' as const } as never : super.searchSessions(query)
  }
  override searchWithin(query: WithinSessionQuery) {
    return new Promise<never>(resolve => {
      query.signal!.addEventListener('abort', () => resolve({ kind: 'aborted' } as never))
      this.markStalled()
    })
  }
}

describe('宿主的查询用满时限', () => {
  beforeEach(() => {
    useVectorClock(SOURCE_TIME)
    vi.stubGlobal('fetch', vi.fn(equalEmbeddings))
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  /** 宿主查询停住之后，时钟走到最近的那个时限，之后不再走：看各路在那一刻还剩不剩时间。 */
  async function stalledRun(talks: Record<string, string[]>, options: WorldOptions, memories: MemoryRecord[] = []) {
    let search!: StallingSearch
    const w = world(talks, { route: 'host', search: corpus => search = new StallingSearch(corpus), ...options })
    for (const memory of memories) await w.core.store.put(memory)
    if (options.semantic) await w.backfill()
    const start = Date.now()
    const pending = w.run('部署')
    await Promise.race([search.stalled, pending])
    await vi.advanceTimersToNextTimerAsync()
    const { result, text } = await pending
    return { result, text, elapsed: Date.now() - start }
  }
  const TALKS = { a: ['部署脚本放在 ops 目录'], b: ['部署 部署 部署'], far: ['限流阈值每秒五十次'] }

  it.each(['both', 'dialogue'] as const)('来源 %s：带着已有的候选返回，说没在时限内查完，不整路丢掉', async source => {
    const { text, elapsed } = await stalledRun(TALKS, { source })
    expect(text).toContain('部署脚本放在 ops 目录')
    expect(text).toContain(DIALOGUE_INCOMPLETE_NOTES['timed-out'])
    expect(text).not.toContain(dialogueNote('dialogue-timeout'))
    expect(elapsed).toBeGreaterThan(0)
  })

  it.each(['both', 'dialogue'] as const)('来源 %s、语义检索开着：向量一路的结果没有丢，和宿主的候选一起给出', async source => {
    const { text, elapsed } = await stalledRun(TALKS, { source, semantic: true })
    expect(text).toContain('部署脚本放在 ops 目录')
    expect(text).toContain('限流阈值每秒五十次')
    expect(text).toMatch(/这几条按意思相近（向量近似）找到，没有命中查询词（.*far#11.*）。/)
    expect(elapsed).toBeLessThan(QUERY_TIMEOUT_MS)
  })

  it('只查原话：记忆照样把它的出处抬到前面', async () => {
    const order = (text: string) => ['a#11', 'b#11'].sort((x, y) => text.indexOf(x) - text.indexOf(y))
    expect(order((await stalledRun(TALKS, { source: 'dialogue' })).text)).toEqual(['b#11', 'a#11'])
    await Promise.all(cleanups.splice(0).map(({ run }) => run()))
    const { text, elapsed } = await stalledRun(TALKS, { source: 'dialogue' }, [anchored('a', { id: 'mem_a', name: '部署', content: '部署' })])
    expect(order(text)).toEqual(['a#11', 'b#11'])
    expect(elapsed).toBeLessThan(MEMORY_BRIDGE_DEADLINE_MS)
  })

  it('两者都查、记忆带原话：记忆下面照样附出处原话', async () => {
    const { result } = await stalledRun(TALKS, { quotes: true, semantic: true }, [anchored('a', { id: 'mem_a', name: '部署约定', content: '部署约定' })])
    expect(result.hits[0]!.quote).toContain('部署脚本放在 ops 目录')
  })
})

it('宿主可用、语义检索开着：两路候选按名次融合', async () => {
  vi.stubGlobal('fetch', vi.fn(equalEmbeddings))
  try {
    const w = world({ a: ['部署脚本放在 ops 目录'], far: ['限流阈值每秒五十次'] }, { route: 'host', semantic: true })
    await w.backfill()
    const { text } = await w.run('部署')
    expect(text.indexOf('a#11')).toBeGreaterThan(-1)
    expect(text.lastIndexOf('〔引用 far#11〕')).toBeGreaterThan(text.lastIndexOf('〔引用 a#11〕'))
  } finally { vi.unstubAllGlobals() }
})

it('宿主可用、语义检索开着：宿主没给、向量找到的消息，含两个查询词的按两路都命中排，只含一个的仍只算向量', async () => {
  vi.stubGlobal('fetch', vi.fn(equalEmbeddings))
  try {
    const w = world({ a: ['回滚步骤'], one: ['部署脚本放在 ops 目录'], two: ['部署之前核对限流阈值'] },
      { route: 'host', semantic: true, search: corpus => new CorpusSearch(corpus.filter(({ sessionId }) => sessionId === 'a')) })
    await w.backfill()
    const { text } = await w.run('部署 限流 回滚')
    // 向量一路里各条相似度相同，按会话的先后排，two 在 one 之后；cur 是当前会话里无关的那条
    expect([...text.matchAll(/〔引用 (\S+)〕/g)].map(m => m[1])).toEqual(['a#11', 'two#11', `${CURRENT}#11`, 'one#11'])
    expect(text).toContain('按查询词没有排进候选（one#11）')
    // 宿主说「部署」「限流」一个会话都没命中，给出的正文里却有
    expect(text).not.toContain('一条都没命中')
    expect(text).toContain('没有一条消息')
  } finally { vi.unstubAllGlobals() }
})

it.each([
  ['在后面的段里', 300],
  ['在开头 6000 token 之后', 9000],
])('宿主没给、向量找到的消息，两个查询词%s：按关键词也命中算，给出含词的段、标上命中的词', async (_, paragraphs) => {
  vi.stubGlobal('fetch', vi.fn(equalEmbeddings))
  try {
    const long = `${'背景文字。\n\n'.repeat(paragraphs)}部署之前核对限流阈值`
    const w = world({ a: ['回滚步骤'], long: [long] }, { route: 'host', semantic: true, search: corpus => new CorpusSearch(corpus.filter(({ sessionId }) => sessionId === 'a')) })
    await w.backfill()
    const { text } = await w.run('部署 限流 回滚')
    expect(text).toMatch(/部署之前核对限流阈值 命中：部署、限流〔引用 long#11〕/)
    expect(text).not.toMatch(/按意思相近（向量近似）找到[^\n]*long#11/)
  } finally { vi.unstubAllGlobals() }
})

it.each(['host', 'self-built'] as const)('路线 %s：向量命中长消息 6000 token 之后的段，给出那一段的正文', async route => {
  // 查询和压轴那段同向，别的都垂直；查询词在正文里一个都没有
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_, init) => Response.json({
    data: (JSON.parse(String(init!.body)).input as string[]).map((text, index) => ({ index, embedding: /火山|岩浆/.test(text) ? [1, 0] : [0, 1] })),
  })))
  try {
    const w = world({ long: [LONG] }, { route, semantic: true })
    await w.backfill()
    const { text } = await w.run('岩浆')
    expect(text).toMatch(/压轴的火山计划。[^\n]*〔引用 long#11〕/)
  } finally { vi.unstubAllGlobals() }
})

describe('走宿主时，说明不和给出的原话矛盾', () => {
  beforeEach(() => { vi.stubGlobal('fetch', vi.fn(equalEmbeddings)) })
  afterEach(() => { vi.unstubAllGlobals() })
  /** 宿主只搜得到这几个会话里的消息。 */
  const only = (...sessionIds: string[]) => (corpus: CorpusMessage[]) => new CorpusSearch(corpus.filter(m => sessionIds.includes(m.sessionId)))

  it('宿主的索引没建完、只查到含一部分词的消息：不说哪些词一条都没命中，太常见的照说', async () => {
    const coverage = { isComplete: false, progress: { state: 'indexing', counts: { indexed: 2, total: 9 } } } as const
    const talks = { a: ['部署脚本'], b: ['部署'], c: ['部署'], d: ['缓存失效'] }
    const { run } = world(talks, { route: 'host', search: corpus => Object.assign(new CorpusSearch(corpus), { coverage }) })
    const { text } = await run('部署 缓存 限流')
    expect(text).toContain(DIALOGUE_INCOMPLETE_NOTES['index-incomplete'])
    expect(text).toContain('缓存失效')
    expect(text).not.toContain('一条都没命中')
    expect(text).toContain('太常见、没有用来放宽的：部署。')
    // 没查全就不说整个范围里没有全中的
    expect(text).toContain('这次给出的是含部分关键词的消息，排第一的对上的查询内容不到一半，以下按相关性排序。')
    expect(text).not.toContain('没有一条消息')
    const enough = (await run('部署 缓存')).text
    expect(enough).toContain('\n这次给出的是含部分关键词的消息。\n')
    expect(enough).not.toContain('没有一条消息')
  })

  it('自建路线没查全时，放宽只说给出的消息含部分关键词', async () => {
    const { run } = world({ cur: ['部署脚本', '缓存失效'], a: ['待收'] }, { index: 'partial' })
    const { text } = await run('部署 缓存')
    expect(text).toContain('这次给出的是含部分关键词的消息。')
    expect(text).not.toMatch(/没有一条消息|消息条数|一条都没命中/)
  })

  /** texts 各在一个会话里、各附在一条记忆下面，宿主都搜不到；宿主只搜得到「部署脚本」。 */
  const quoted = async (texts: string[], coverage: SessionSearchCoverage = { isComplete: true }) => {
    const talks = Object.fromEntries(texts.map((text, i) => [`q${i}`, [text]]))
    const w = world({ ...talks, b: ['部署脚本'] }, { route: 'host', quotes: true, search: corpus => Object.assign(only('b')(corpus), { coverage }) })
    for (const id of Object.keys(talks)) await w.core.store.put(anchored(id, { id: `mem_${id}`, name: `约定 ${id}`, content: `部署 限流 灰度 回滚 都要按规范执行 ${id}` }))
    return w
  }

  it.each([
    ['索引没建完', { state: 'indexing', counts: { indexed: 2, total: 3 } }],
    ['短暂地在补索引、不算没查全', { state: 'indexing' }],
  ] as const)('宿主%s、漏给的原话附在记忆下面并且含全部词：不说没有一条消息含全部关键词，也不说这些词没命中', async (_, progress) => {
    const { text, result } = await (await quoted(['部署之前核对限流阈值'], { isComplete: false, progress })).run('部署 限流')
    expect(result.hits[0]!.quote).toContain('部署之前核对限流阈值')
    expect(text).toContain('部署脚本')
    expect(text).not.toMatch(/没有一条消息|一条都没命中|这次给出的是含部分关键词/)
  })

  it('附在记忆下面的两条消息合起来才含全部词：照说没有一条全中，哪都没有的词照说没命中', async () => {
    const { run } = await quoted(['灰度从一成开始', '部署时限流阈值每秒五十次'])
    const { text, result } = await run('部署 限流 灰度')
    const quotes = result.hits.map(hit => hit.quote).join('\n')
    expect(quotes).toContain('灰度从一成开始')
    expect(quotes).toContain('部署时限流阈值每秒五十次')
    expect(text).toContain('没有一条消息')
    expect(text).not.toContain('一条都没命中')
    expect((await run('部署 限流 灰度 回滚')).text).toContain('范围内一条都没命中的：回滚。')
  })

  it('宿主一条都没搜到、附在记忆下面的原话含查询词：不说过往对话里没有找到，别处也没有的词照说没命中', async () => {
    const { run } = await quoted(['限流阈值每秒五十次'], { isComplete: false, progress: { state: 'indexing' } })
    const { text, result } = await run('限流')
    expect(result.hits[0]!.quote).toContain('限流阈值每秒五十次')
    expect(text).not.toContain(DIALOGUE_NO_HIT)
    expect(text).not.toContain(DIALOGUE_SECTION_HEADING)
    const partly = (await run('限流 回滚')).text
    expect(partly).not.toContain(DIALOGUE_NO_HIT)
    expect(partly).toContain('范围内一条都没命中的：回滚。')
  })

  it('宿主一条都没搜到、附在记忆下面的原话不含查询词：照说过往对话里没有找到', async () => {
    const { text, result } = await (await quoted(['阈值每秒五十次'])).run('限流')
    expect(result.hits[0]!.quote).toContain('阈值每秒五十次')
    expect(text).toContain(`${DIALOGUE_SECTION_HEADING}\n过往对话里没有找到。`)
  })

  it.each([
    ['含查询词：不说按查询词没有找到原话', '限流阈值每秒五十次', false],
    ['不含查询词：照说按查询词没有找到原话', '阈值每秒五十次', true],
  ])('宿主一条都没搜到、向量另外找到不含查询词的消息、附在记忆下面的原话%s', async (_, text, isSaid) => {
    const w = world({ q0: [text], v: ['别的话题'] }, { route: 'host', quotes: true, semantic: true, search: () => new CorpusSearch([]) })
    await w.core.store.put(anchored('q0', { id: 'mem_q0', name: '约定', content: '限流 要按规范执行' }))
    await w.backfill()
    const found = await w.run('限流')
    expect(found.result.hits[0]!.quote).toContain(text)
    expect(found.text.includes(`${DIALOGUE_SECTION_HEADING}\n按查询词没有找到原话。\n`)).toBe(isSaid)
    expect(found.text.includes('按查询词没有找到原话')).toBe(isSaid)
    expect(found.text).toMatch(/这几条按意思相近（向量近似）找到，没有命中查询词（[^）]*v#11/)
  })

  it.each([
    ['只有一个查询词、向量找到的消息含它：不说', '限流阈值每秒五十次', '限流', false],
    ['两个查询词、向量找到的消息只含一个：不说', '限流阈值每秒五十次', '限流 回滚', false],
    ['给出的消息都不含查询词：照说', '阈值每秒五十次', '限流', true],
  ])('宿主一条都没搜到，%s按查询词没有找到原话', async (_, said, query, isSaid) => {
    const w = world({ v: [said] }, { route: 'host', semantic: true, search: () => new CorpusSearch([]) })
    await w.backfill()
    const { text } = await w.run(query)
    expect(text).toContain(said)
    expect(text.includes(`${DIALOGUE_SECTION_HEADING}\n按查询词没有找到原话。\n`)).toBe(isSaid)
    expect(text.includes('按查询词没有找到原话')).toBe(isSaid)
  })

  it('宿主一条都没搜到，含查询词的是向量命中的前后消息：不说按查询词没有找到原话', async () => {
    // 向量一次最多取 50 条：「别的话题」最近，「限流阈值」最远、排在 60 条闲聊之后，只能作为前后消息给出
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: RequestInit) => {
      const input: string[] = JSON.parse(String(init!.body)).input
      return Response.json({ data: input.map((text, index) => ({ index, embedding: text.includes('限流阈值') ? [0, 1] : text.includes('闲聊') ? [0.8, 0.6] : [1, 0] })) })
    }))
    const w = world({ v: ['别的话题', '限流阈值每秒五十次'], many: Array.from({ length: 60 }, (_, i) => `闲聊 ${i}`) }, { route: 'host', semantic: true, search: () => new CorpusSearch([]) })
    await w.backfill()
    const { text } = await w.run('限流')
    expect(text).toMatch(/别的话题〔引用 v#11〕\n[^\n]*限流阈值每秒五十次〔引用 v#12〕/)
    expect(text).not.toMatch(/找到，[^\n]*v#12/)
    expect(text).not.toContain('按查询词没有找到原话')
  })

  it('宿主漏给、向量找到的消息含全部词：不说没有一条消息含全部关键词，也不说这些词没命中', async () => {
    const w = world({ a: ['部署之前核对限流阈值'] }, { route: 'host', semantic: true, search: only() })
    await w.backfill()
    const { text } = await w.run('部署 限流')
    expect(text).toContain('部署之前核对限流阈值 命中：部署、限流')
    expect(text).not.toMatch(/没有一条消息|一条都没命中/)
  })

  it('哪都没有的词照说一条都没命中，只去掉给出的原话里有的', async () => {
    const w = world({ a: ['回滚步骤'], two: ['部署之前核对限流阈值'] }, { route: 'host', semantic: true, search: only('a') })
    await w.backfill()
    expect((await w.run('部署 限流 回滚 灰度')).text).toContain('范围内一条都没命中的：灰度。')
  })

  it('词只在一起给出的前后消息里：也算给出的原话里有', async () => {
    const { run } = world({ a: ['回滚步骤', '部署之前先看这里'] }, { route: 'host', search: corpus => new CorpusSearch(corpus.filter(m => m.text === '回滚步骤')) })
    const { text } = await run('回滚 部署 灰度')
    expect(text).toContain('部署之前先看这里')
    expect(text).toContain('范围内一条都没命中的：灰度。')
  })
})

describe('已归档的会话', () => {
  /** 原话段里各条消息的引用，按输出的先后。 */
  const refsOf = (text: string) => [...text.matchAll(/〔引用 (\S+)〕/g)].map(m => m[1])
  const TALKS = { old1: ['部署脚本放在 ops 目录'], a: ['部署脚本换了位置'], old2: ['部署脚本要先评审'], b: ['部署脚本由值班的人跑'] }
  const ARCHIVED = ['old1', 'old2']

  it.each(['both', 'dialogue'] as const)('走宿主（来源 %s）：排在未归档的之后，两边各自保持原来的先后', async source => {
    const plain = refsOf((await world(TALKS, { route: 'host', source }).run('部署')).text)
    expect(plain).toHaveLength(4)
    const isOld = (ref: string | undefined) => ref!.startsWith('old')
    // 不排时已归档的混在前面，这条用例才看得出排序
    expect(plain.findIndex(isOld)).toBeLessThan(plain.findLastIndex(ref => !isOld(ref)))
    const { text } = await world(TALKS, { route: 'host', source, archived: ARCHIVED }).run('部署')
    expect(refsOf(text)).toEqual([...plain.filter(ref => !isOld(ref)), ...plain.filter(isOld)])
  })

  it('走宿主：标题后标「已归档」，没有标题时标在日期前；未归档的不标', async () => {
    const { text } = await world(TALKS, { route: 'host', archived: ARCHIVED, titles: { old1: '搬家计划', a: '值班' } }).run('部署')
    expect(text).toMatch(/^搬家计划 · 已归档 · \d{4}-\d{2}-\d{2}$/m)
    expect(text).toMatch(/^已归档 · \d{4}-\d{2}-\d{2}$/m)
    expect(text).toMatch(/^值班 · \d{4}-\d{2}-\d{2}$/m)
    expect(text.match(/已归档/g)).toHaveLength(2)
  })

  it('走宿主：已归档会话里全部词都中的，排在未归档会话里只中一部分的之前；只中一部分的那批也是未归档的在前', async () => {
    const talks = { oldPart: ['部署脚本换了位置'], livePart: ['部署脚本由值班的人跑'], oldFull: ['部署之后核对限流阈值'], liveFull: ['部署之前核对限流阈值'], ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`x${i}`, ['闲聊']])) }
    const run = async (archived: string[]) => refsOf((await world(talks, { route: 'host', source: 'dialogue', archived }).run('部署 限流')).text)
    expect(await run([])).toEqual(['oldFull#11', 'liveFull#11', 'oldPart#11', 'livePart#11'])
    expect(await run(['oldPart', 'oldFull'])).toEqual(['liveFull#11', 'oldFull#11', 'livePart#11', 'oldPart#11'])
  })

  it.each([['返回空值', null], ['抛错', async () => { throw new Error('读不出') }]] as const)('走宿主、归档状态%s：不排也不标', async (_, archived) => {
    const { text } = await world(TALKS, { route: 'host', archived }).run('部署')
    expect(text).toBe((await world(TALKS, { route: 'host' }).run('部署')).text)
  })

  it.each([undefined, 'self-built'] as const)('走自建（判定 %s）：按归档状态稳定排序并标出已归档会话', async route => {
    const w = world(TALKS, { route, archived: ARCHIVED })
    const { text } = await w.run('部署')
    expect(refsOf(text)).toHaveLength(4)
    const plain = refsOf((await world(TALKS, { route }).run('部署')).text)
    expect(refsOf(text)).toEqual([...plain.filter(ref => !ref.startsWith('old')), ...plain.filter(ref => ref.startsWith('old'))])
    expect(text.match(/已归档/g)).toHaveLength(2)
    expect(w.archivedSessionIds).toHaveBeenCalledOnce()
  })

  it('走宿主、两条记忆的出处分别在已归档和未归档会话、出处那一轮很长：记忆下面附的原话和不排时逐字相同，独立的原话照样排', async () => {
    const long = (name: string) => Array.from({ length: 8 }, (_, i) => `部署 ${name}${i} ${'字'.repeat(500)}`)
    const run = async (archived: string[]) => {
      const w = world({ old: long('旧'), live: long('新'), oldShort: ['部署脚本换了位置'], liveShort: ['部署脚本放在 ops 目录'] }, { route: 'host', quotes: true, archived })
      for (const id of ['old', 'live']) await w.core.store.put(anchored(id, { id: `mem_${id}`, name: `部署${id}`, content: `部署 ${id}`, lastConfirmedAt: id === 'old' ? 100 : 99 }))
      const { result, text } = await w.run('部署')
      return { quotes: result.hits.map(h => h.quote), others: refsOf(text.slice(text.indexOf('【其他原话】'))) }
    }
    const plain = await run([])
    expect(plain.quotes).toHaveLength(2)
    // 出处原话之外还并进了命中的段，而且没有全装下：给谁多少要看先后
    expect(plain.quotes.map(quote => quote!.match(/部署 [旧新]\d/g)!.length)).toEqual([5, 1])
    expect(plain.others).toEqual(['oldShort#11', 'liveShort#11'])
    const sorted = await run(['old', 'oldShort'])
    expect(sorted.quotes).toEqual(plain.quotes)
    expect(sorted.others).toEqual(['liveShort#11', 'oldShort#11'])
  })
})

it('走宿主搜索又带条件：说明可能没查全，不下没有全中的结论，也不说范围外', async () => {
  const { run } = world({ a: ['灰度'], b: ['灰度比例'] }, { route: 'host', source: 'dialogue' })
  const args = { before: new Date(SOURCE_TIME + 60_000).toISOString().slice(0, 16) + 'Z' }
  expect((await run('灰度 比例', args)).text).toContain('灰度比例')
  for (const text of [(await run('灰度 回滚', args)).text, (await run('回滚', args)).text]) {
    expect(text).toContain(DIALOGUE_INCOMPLETE_NOTES.conditioned)
    expect(text).not.toMatch(/没有一条消息|范围外|这个范围内没有找到/)
  }
})
