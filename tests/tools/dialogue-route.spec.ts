import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assembleCore } from '../../src/assembly/core.ts'
import type { DialogueRoute, SessionSearch, SessionsQuery, WithinSessionQuery } from '../../src/capabilities/session-search.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import { DIALOGUE_INCOMPLETE_NOTES, DIALOGUE_NO_HIT, dialogueNote } from '../../src/search/dialogue-format.ts'
import type { RawEvent } from '../../src/session-log.ts'
import { DIALOGUE_RECORDS_FILE } from '../../src/storage/paths.ts'
import { MEMORY_BRIDGE_DEADLINE_MS } from '../../src/tools/memory-bridge.ts'
import { executeSearch, renderSearchResult } from '../../src/tools/search.ts'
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
  source?: 'dialogue' | 'both'
  quotes?: boolean
  semantic?: boolean
  search?: (corpus: CorpusMessage[]) => SessionSearch
}

/** talks 是各会话从 11 号起的用户消息，宿主的索引里也是这些；当前会话是 cur，里面没有要查的内容。 */
function world(talks: Record<string, string[]>, { route, source = 'both', quotes = false, semantic = false, search = corpus => new CorpusSearch(corpus) }: WorldOptions = {}) {
  const all = { [CURRENT]: ['别的'], ...talks }
  const events = (texts: string[]): RawEvent[] => [event(10, 'turn/start'), ...texts.map((text, i) => user(i + 11, text))]
  const logs = Object.fromEntries(Object.entries(all).map(([id, texts]) => [id, { header: { id, isSeeded: false }, inheritedEventCount: 0, events: events(texts) }]))
  const inputs = coreInputs(dir)
  const { capabilities, settings } = inputs
  const context = async () => ({ workspacePath: '/proj', usesGlobal: true, delegationDepth: 0, session: { id: CURRENT, lastSeq: 100, turnStartSeq: undefined, ...readsOf({ surface: { nodes: [] }, header: { cwd: '/proj' } }) } })
  Object.assign(capabilities.host, sourceHost(logs), {
    contextOf: context, listSessions: async () => Object.keys(all).map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
  })
  capabilities.attribution.ofListed = ownDirectory
  settings.search.source = { get: () => source }
  settings.search.memoryQuotes = { get: () => quotes }
  Object.assign(settings.search.semantic, { enabled: { get: () => semantic }, baseUrl: { get: () => 'https://embed.test' }, model: { get: () => 'test' } })
  const corpus = search(Object.entries(all).flatMap(([sessionId, texts]) => texts.map((text, i) => ({ sessionId, seq: i + 11, text }))))
  const state = { route }
  if (route !== undefined) capabilities.hostSearch = { search: corpus, routing: { current: () => state.route! } }
  const core = assembleCore(inputs)
  cleanups.push(...core.cleanups)
  const run = async (query: string) => {
    const result = await executeSearch({ query }, fakeExec(), core.toolDeps.search)
    return { result, text: renderSearchResult(result) }
  }
  const backfill = async () => {
    await core.dialogueCatchup.beforeSearch({ sessionId: CURRENT, workspacePath: '/proj', isSubagent: false }, 60_000, 60_000)
    await new VectorBackfill(core.store, core.vectors, { store: core.dialogueStore, noReview: core.noReview, isEnabled: () => true }).advance()
  }
  return { core, run, state, backfill, stateDir: inputs.environment.localStateDir }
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

// 单条消息超过六千 token，自建索引只收开头
const LONG = `开头。${'无关背景。\n\n'.repeat(4000)}压轴的火山计划。`

describe('走哪条路', () => {
  it('没有宿主搜索：照旧写全文索引、查自建索引，长消息的后半段搜不到', async () => {
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'], long: [LONG] })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect((await run('火山计划')).text).toContain(DIALOGUE_NO_HIT)
    expect(rowsOf(stateDir).fullText).toBe(3)
  })

  it('判定答自建：一次都不问宿主搜索，照旧写全文索引', async () => {
    const asked = vi.fn()
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'self-built', search: corpus => Object.assign(new CorpusSearch(corpus), { beforeAnswer: asked }) })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect(asked).not.toHaveBeenCalled()
    expect(rowsOf(stateDir).fullText).toBe(2)
  })

  it('宿主可用：原话由宿主搜索找到，长消息的后半段也搜得到；收进库的消息不写全文索引', async () => {
    const { run, stateDir } = world({ a: ['部署脚本放在 ops 目录'], long: [LONG] }, { route: 'host' })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    expect((await run('火山计划')).text).toContain('压轴的火山计划')
    const rows = rowsOf(stateDir)
    expect(rows.segments).toBeGreaterThan(3)
    expect(rows.fullText).toBe(0)
  })

  it.each(['both', 'dialogue'] as const)('宿主不可用（来源 %s）：原话报不可用，不查自建索引，记忆照常返回；这时收进库的消息也不写全文索引', async source => {
    const { core, run, state, stateDir } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'self-built', source })
    await core.store.put(record({ id: 'mem_deploy', content: '部署前先跑测试' }))
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
    state.route = 'host-unavailable'
    const { result, text } = await run('部署')
    expect(text).toContain(dialogueNote('dialogue-unavailable'))
    expect(text).not.toContain('部署脚本放在 ops 目录')
    expect(result.hits.map(h => h.id)).toEqual(['mem_deploy'])
    core.dialogueStore.destroy()
    await run('部署')
    // 对账没到点，重建的这一次只收当前会话那一条
    expect(rowsOf(stateDir)).toEqual({ segments: 1, fullText: 0 })
  })

  it('检索前追库期间宿主的服务才就绪：这次就走宿主，刚收进来的消息搜得到', async () => {
    const { core, run, state } = world({ a: ['部署脚本放在 ops 目录'] }, { route: 'self-built' })
    const beforeSearch = core.dialogueCatchup.beforeSearch.bind(core.dialogueCatchup)
    vi.spyOn(core.dialogueCatchup, 'beforeSearch').mockImplementation((...args) => { state.route = 'host'; return beforeSearch(...args) })
    expect((await run('部署')).text).toContain('部署脚本放在 ops 目录')
  })

  it('宿主的索引还在后台建：说可能没查全，不说没有找到', async () => {
    const coverage = { isComplete: false, progress: { state: 'indexing', counts: { indexed: 2, total: 9 } } } as const
    const { run } = world({}, { route: 'host', search: corpus => Object.assign(new CorpusSearch(corpus), { coverage }) })
    const { text } = await run('部署')
    expect(text).toContain('宿主的会话索引还没建完，这次原话可能没查全。')
    expect(text).not.toContain(DIALOGUE_NO_HIT)
  })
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
