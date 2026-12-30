import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCallCap, DIALOGUE_CALL_LIMIT } from '../../src/tools/dialogue-call-cap.ts'
import { DialogueCatchup, RECONCILE_INTERVAL_MS } from '../../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, type SearchContext, type SearchToolDeps } from '../../src/tools/search.ts'
import { Config } from '../../src/index.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { memberCopyKey } from '../../src/governance/checkup-plan.ts'
import { memoryText, QUERY_TIMEOUT_MS } from '../../src/vector/embedding.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { toToolOutput } from '../../src/output.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import type { MemoryRecord, SourceAnchor } from '../../src/record-schema.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import {
  DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_QUOTE_TAG, QUOTE_PENDING, SAME_AS_MEMORY_NOTE, DIALOGUE_SECTION_HEADING, MEMORY_SECTION_HEADING, dialogueNote, memoryQuoteStatus, omittedNote,
} from '../../src/search/dialogue-format.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { SOURCE_TIME, assistant, event, user } from '../helpers/source-host.ts'
import { fakeExec, sessionOf } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { useVectorClock } from '../helpers/vector.ts'
import { commitIndexedBatch, keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

// 检索来源是「两者」时记忆和原话在一次检索里融合：原话段按名次合并排序，同一轮只在一处输出，两份原话预算分开记账。

const LOG = { info() {}, warn() {}, error() {} }
const at = (seq: number) => SOURCE_TIME + seq
const turn = (seq: number) => event(seq, 'turn/start')
const logOf = (id: string, events: RawEvent[]): SessionLog => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events })
const anchor = (sessionId: string, range: [number, number]): SourceAnchor =>
  ({ sessionId, eventRange: range, sourceMode: 'user-explicit', at: at(range[0]), change: 'create' })
const anchored = (sessionId: string, range: [number, number], partial: Partial<MemoryRecord>): MemoryRecord => record({
  scope: 'workspace', workspacePath: '/proj', ...partial,
  source: { sessionId, eventRange: range, sourceMode: 'user-explicit' },
  sourceTrail: [anchor(sessionId, range)],
})

const PAD = '背景说明'.repeat(90)
/** 切成三段的长回答：甲段、乙段、丙段各约 220 token。 */
/** 只含一个关键词、比节选窗口长的记忆正文，尾句不在命中窗口里；会话 sd 里有一句和它一字不差。 */
const EXCERPTED_TEXT = `写锁 ${'未'.repeat(340)}关键尾句`
/** 和一条记忆的正文一字不差的提问。 */
const SAME_AS_NOTE_TEXT = `写锁 ${'卯'.repeat(440)}`
const LONG_ANSWER = [`甲段写锁${PAD}`, `乙段${PAD}`, `丙段写锁 提交前${PAD}`].join('\n\n')

function logs(): Record<string, SessionLog> {
  return {
    a: logOf('a', [
      turn(10), user(11, '写锁要在提交前拿'), assistant(12, '好的，写锁放在提交前'),
      turn(20), user(21, '讲讲写锁'), assistant(22, LONG_ANSWER),
      turn(30), user(31, '读锁也要处理'), assistant(32, '读锁照写锁的办法'),
      turn(40), user(41, '写锁的超时设多少'), assistant(42, '写锁超时设三十秒'),
    ]),
    b: logOf('b', [turn(10), user(11, '写锁 日志 写锁 日志 都要打'), assistant(12, '写锁日志已加')]),
    c: logOf('c', [turn(10), user(11, '收尾时写锁和日志一起看'), assistant(12, '收尾看过了')]),
    // 每轮一问一答合计约 400 token：三轮合起来超过附原话的预算
    big: logOf('big', [10, 20, 30].flatMap(n => [turn(n), user(n + 1, `写锁${'甲'.repeat(450)}`), assistant(n + 2, `写锁${'乙'.repeat(200)}`)])),
    // 八轮各约 270 token 的命中：合起来超过其他原话的预算
    many: logOf('many', [10, 20, 30, 40, 50, 60, 70, 80, 90, 100].flatMap(n => [turn(n), user(n + 1, `写锁${'丙'.repeat(450)}`)])),
    // 各约 270 token：第 10、20 轮两个词都有，第 40 轮只有「写锁」
    q: logOf('q', [turn(10), user(11, `写锁 事务 ${'丁'.repeat(440)}`), turn(20), user(21, `写锁 事务 ${'戊'.repeat(440)}`), turn(40), user(41, `写锁 ${'己'.repeat(440)}`)]),
    // 第 10 轮的回答切成两段、各含两个词，第 20 轮一段、两个词各一次，整条比第 10 轮弱；三段各约 250 token
    r: logOf('r', [
      turn(10), user(11, '说说'), assistant(12, [`写锁 事务 写锁 事务 写锁 事务 ${'子'.repeat(400)}`, `写锁 事务 ${'丑'.repeat(410)}`].join('\n\n')),
      turn(20), user(21, `写锁 事务 ${'寅'.repeat(405)}`),
    ]),
    // sa 的第 10 轮短、是记忆的出处，第 20 轮只提一次；sb 两轮都提两次。长的各约 270 token
    sa: logOf('sa', [turn(10), user(11, '写锁要拿'), assistant(12, '拿了'), turn(20), user(21, `写锁 ${'辛'.repeat(440)}`)]),
    sb: logOf('sb', [turn(10), user(11, `写锁 写锁 ${'壬'.repeat(440)}`), turn(20), user(21, `写锁 写锁 ${'癸'.repeat(440)}`)]),
    // 第 10 轮的提问和一条记忆的正文相同；三轮各约 270 token
    sd: logOf('sd', [turn(10), user(11, EXCERPTED_TEXT)]),
    se: logOf('se', [turn(10), user(11, '写锁要拿'), assistant(12, '拿了')]),
    sc: logOf('sc', [turn(10), user(11, SAME_AS_NOTE_TEXT), turn(20), user(21, `写锁 ${'辰'.repeat(440)}`), turn(30), user(31, `写锁 ${'巳'.repeat(440)}`)]),
  }
}

const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'search-fusion-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

interface SetupOptions { sessions?: string[]; quotes?: boolean; source?: 'memory' | 'dialogue' | 'both'; isBuilt?: boolean; isBroken?: boolean; budget?: number; logs?: Record<string, SessionLog> }

async function setup(records: MemoryRecord[], opts: SetupOptions = {}) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const all = { ...logs(), ...opts.logs }
  const listed = opts.sessions ?? ['a', 'b', 'c']
  const entry = (id: string) => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })
  const host = {
    readSessionLog: vi.fn(async (id: string) => all[id] ?? null),
    sessionTitleOf: vi.fn(async (id: string) => `会话${id}`),
    archivedSessionIds: async () => null,
    listSessions: vi.fn(async () => listed.map(entry)),
    contextOf: vi.fn(async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } })),
  }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const library = opts.isBroken ? new DialogueRecordStore({ path: join(dir, 'broken'), log: LOG, loadSqlite: () => undefined }) : db
  const catchup = new DialogueCatchup({
    keywordDir: dir, store: library, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000,
  })
  catchups.push(catchup)
  if (opts.isBuilt !== false && !opts.isBroken) await catchup.advance(60_000)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  for (const r of records) await store.put(r)
  const deps: SearchToolDeps = {
    store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host, now: () => 1000,
    searchSource: () => opts.source ?? 'both', memoryQuotes: () => opts.quotes ?? true,
    dialogue: {
      candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(library), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer,
      ...(opts.budget === undefined ? {} : { budget: () => opts.budget! }),
    },
  }
  host.readSessionLog.mockClear(); host.listSessions.mockClear()
  return { deps, host, catchup }
}

const run = async (deps: SearchToolDeps, query = '写锁') => {
  const result = await executeSearch({ query }, fakeExec(), deps)
  return { result, text: renderSearchResult(result) }
}
/** 关掉原话和带原话、也不给原话依赖时的结果：升级前的记忆检索。 */
const memoryOnly = (deps: SearchToolDeps, query = '写锁') =>
  executeSearch({ query }, fakeExec(), { ...deps, searchSource: () => 'memory', memoryQuotes: undefined, dialogue: undefined })
const occurrences = (text: string, needle: string) => text.split(needle).length - 1
/** 只统计对话记录库的写事务。独立关键词库检查是否需要整理时也会开事务。 */
async function writeTransactions(action: () => Promise<unknown>): Promise<number> {
  const exec = vi.spyOn(DatabaseSync.prototype, 'exec')
  try {
    await action()
    const connections = exec.mock.contexts as DatabaseSync[]
    return exec.mock.calls.filter(([sql], i) => sql === 'BEGIN IMMEDIATE' && basename(connections[i]!.location()!) === 'db').length
  } finally {
    exec.mockRestore()
  }
}

/** 一段渲染好的原话里每条消息的正文：去掉时间、说话人、引用和节选说明、续行缩进，缺段标记处拆开。 */
function bodiesOf(text: string | undefined): string[] {
  if (text === undefined) return []
  return [...text.matchAll(/^(?:\[[^\]]+\] )?(?:用户|助手|工具)：(.*(?:\n {2}.*)*)/gm)]
    .map(m => m[1]!.replace(/\n {2}/g, '\n').replace(/(?:〔引用 [^〕]+〕)?(?:（节选：[^）]+）)?$/, ''))
    .flatMap(body => body.split('\n……\n'))
}
const tokensOf = (bodies: readonly string[]) => bodies.reduce((n, body) => n + estimateTokens(body), 0)

describe('三个来源乘带原话开关', () => {
  const memory = () => anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })

  it('只查记忆、不带原话：和升级前逐字节一致，不建库、不查会话、不读会话日志', async () => {
    const { deps, host, catchup } = await setup([memory()], { source: 'memory', quotes: false, isBuilt: false })
    const beforeSearch = vi.spyOn(catchup, 'beforeSearch')
    const baseline = await memoryOnly(deps)
    const result = await executeSearch({ query: '写锁' }, fakeExec(), deps)
    expect(JSON.stringify(toToolOutput(result))).toBe(JSON.stringify(toToolOutput(baseline)))
    expect(renderSearchResult(result)).toBe(renderSearchResult(baseline))
    expect(beforeSearch).not.toHaveBeenCalled()
    expect(host.listSessions).not.toHaveBeenCalled(); expect(host.readSessionLog).not.toHaveBeenCalled()
    expect(existsSync(join(dir, 'db'))).toBe(false)
  })

  it('只查记忆、带原话：记忆附出处原话，没有其他原话段', async () => {
    const { deps } = await setup([memory()], { source: 'memory', quotes: true })
    const { result, text } = await run(deps)
    expect(result.hits[0]!.quote).toContain('用户：写锁要在提交前拿')
    expect(text).not.toContain(DIALOGUE_SECTION_HEADING)
  })

  it.each([false, true])('只查原话（带原话 %s）：只给原话，不给记忆条目', async quotes => {
    const { deps } = await setup([memory()], { source: 'dialogue', quotes })
    const { result, text } = await run(deps)
    expect(result.hits).toEqual([])
    expect(text).not.toContain(MEMORY_SECTION_HEADING); expect(text).not.toContain('写锁时机')
    expect(text).toContain('用户：写锁要在提交前拿')
    expect(text).not.toContain('对应记忆')
  })

  it('两者、不带原话：记忆条目不附原话；它的出处轮照常出现在其他原话里，带对应记忆', async () => {
    const { deps } = await setup([memory()], { source: 'both', quotes: false })
    const { result } = await run(deps)
    expect(result.hits[0]!.quote).toBeUndefined()
    expect(result.dialogueText).toContain('对应记忆：写锁时机')
    expect(result.dialogueText).toContain('用户：写锁要在提交前拿')
  })

  it('两者、带原话：出处轮附在记忆下面，其他原话里不再出现', async () => {
    const { deps } = await setup([memory()], { source: 'both', quotes: true })
    const { result, text } = await run(deps)
    expect(result.hits[0]!.quote).toContain('用户：写锁要在提交前拿')
    expect(result.dialogueText).not.toContain('写锁要在提交前拿')
    expect(occurrences(text, '写锁要在提交前拿')).toBe(1)
    expect(result.dialogueText).not.toContain('对应记忆')
  })
})

describe('默认设置', () => {
  it('配置文件没写这两个键：检索来源是两者、记忆带原话开', () => {
    const config = new Config({} as never)
    expect(config.search.source.get()).toBe('both')
    expect(config.search.memoryQuotes.get()).toBe(true)
  })

  it('记忆段和升级前一致：条目、顺序、说明都不变，只多出附在后面的原话', async () => {
    const records = [
      anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' }),
      anchored('b', [10, 12], { id: 'mem_b', name: '写锁日志', content: '写锁要打日志' }),
    ]
    const config = new Config({} as never)
    const { deps: built } = await setup(records)
    const deps = { ...built, searchSource: () => config.search.source.get(), memoryQuotes: () => config.search.memoryQuotes.get() }
    const baseline = await memoryOnly(deps)
    const { result, text } = await run(deps)
    expect(result.hits.map(({ quote: _quote, ...hit }) => hit)).toEqual(baseline.hits)
    expect([result.note, result.moreNote]).toEqual([baseline.note, baseline.moreNote])
    expect(result.hits.every(h => h.quote?.includes(DIALOGUE_QUOTE_TAG))).toBe(true)
    expect(text.startsWith(`${MEMORY_SECTION_HEADING}\n`)).toBe(true)
    expect(text.indexOf(MEMORY_SECTION_HEADING)).toBeLessThan(text.indexOf(DIALOGUE_SECTION_HEADING))
  })
})

describe('每次检索前的追库', () => {
  it('开着的会话这次没有新事件：不写库、不动待建队列', async () => {
    const { deps, host } = await setup([])
    host.listSessions.mockResolvedValue(['a', 'b', 'c'].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: id === 'a' })))
    await run(deps)
    const commits = vi.spyOn(db, 'commitBatch'); const dequeues = vi.spyOn(db, 'dequeue')
    host.readSessionLog.mockClear()
    await run(deps)
    expect(host.readSessionLog.mock.calls.map(c => c[0])).toContain('a')
    expect(commits).not.toHaveBeenCalled()
    expect(dequeues).not.toHaveBeenCalled()
  })

  it('当前会话已收录、日志没变：再检索一次不开写事务', async () => {
    const { deps, host } = await setup([])
    host.contextOf.mockResolvedValue({ workspacePath: '/proj', session: { id: 'a', lastSeq: 42 } })
    await run(deps)
    expect(await writeTransactions(() => run(deps))).toBe(0)
  })

  it('大小变了只记一次，大小不变时对账检索不写库、提交新消息不重记大小', async () => {
    const { deps, host } = await setup([])
    const state = db.state()
    if (state.status === 'none') throw new Error('应当已有库')
    let now = 1000
    const hostWithSizes = { ...host, sessionLogSizes: async () => new Map([['a', 100]]) }
    const tokenizer = await dialogueTokenizer({ log: LOG })
    const catchup = new DialogueCatchup({
      keywordDir: dir, store: db, host: hostWithSizes, noReview: new NoReviewList(dir), workspacesOf: ownDirectory,
      tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true,
      sessionStore: '/sessions', log: LOG, now: () => now,
    })
    catchups.push(catchup)
    host.contextOf.mockResolvedValue({ workspacePath: '/proj', session: { id: 'b', lastSeq: 12 } })
    deps.dialogue!.catchup = catchup
    expect(db.session(state.write.gen, 'a')!.logSize).toBeNull()
    const writes = vi.spyOn(db, 'recordLogSize')
    const observer = new DatabaseSync(join(dir, 'db'))
    const reads = () => host.readSessionLog.mock.calls.filter(([id]) => id === 'a').length
    try {
      await catchup.advance(1000)
      expect(reads()).toBe(1)
      expect(writes.mock.calls).toEqual([[state.write.gen, 'a', db.session(state.write.gen, 'a')!.revision, 100]])
      expect(db.session(state.write.gen, 'a')!.logSize).toBe(100)
      await run(deps)
      expect(reads()).toBe(1)
      const version = observer.prepare('PRAGMA data_version').get()
      now += RECONCILE_INTERVAL_MS + 1
      expect.soft(await writeTransactions(() => run(deps))).toBe(0)
      expect.soft(observer.prepare('PRAGMA data_version').get()).toEqual(version)
      now += RECONCILE_INTERVAL_MS + 1
      expect.soft(await writeTransactions(() => catchup.advance(1000))).toBe(0)
      expect.soft(observer.prepare('PRAGMA data_version').get()).toEqual(version)
      expect(reads()).toBe(1)
      expect(writes).toHaveBeenCalledTimes(1)

      // 内存里有新消息、落盘大小还没变时，提交新消息也不必重记大小。
      host.listSessions.mockResolvedValue(['a', 'b', 'c'].map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: id === 'a' })))
      const all = logs()
      all.a!.events.push(turn(50), user(51, '写锁新增消息'))
      host.readSessionLog.mockImplementation(async id => all[id] ?? null)
      now += RECONCILE_INTERVAL_MS + 1
      await catchup.advance(1000)
      expect(reads()).toBe(2)
      expect(db.session(state.write.gen, 'a')!.watermark).toBe(51)
      expect(db.segmentsOf(state.write.gen, 'a', 50, 51).map(row => row.text)).toEqual(['写锁新增消息'])
      expect(writes).toHaveBeenCalledTimes(1)
    } finally {
      observer.close()
      writes.mockRestore()
    }
  })

  it('当前会话大小由空变为已知时只记一次，后续检索和推进不开写事务', async () => {
    const { deps, host } = await setup([])
    const state = db.state()
    if (state.status === 'none') throw new Error('应当已有库')
    const hostWithSizes = { ...host, sessionLogSizes: async () => new Map([['a', 100]]) }
    const tokenizer = await dialogueTokenizer({ log: LOG })
    const catchup = new DialogueCatchup({
      keywordDir: dir, store: db, host: hostWithSizes, noReview: new NoReviewList(dir), workspacesOf: ownDirectory,
      tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'], isEnabled: () => true,
      sessionStore: '/sessions', log: LOG, now: () => 1000,
    })
    catchups.push(catchup)
    expect(db.session(state.write.gen, 'a')!.logSize).toBeNull()
    const writes = vi.spyOn(db, 'recordLogSize')
    await catchup.advance(1000)
    expect(writes.mock.calls).toEqual([[state.write.gen, 'a', db.session(state.write.gen, 'a')!.revision, 100]])
    expect(db.session(state.write.gen, 'a')!.logSize).toBe(100)
    host.contextOf.mockResolvedValue({ workspacePath: '/proj', session: { id: 'a', lastSeq: 42 } })
    deps.dialogue!.catchup = catchup
    await run(deps)
    expect(await writeTransactions(() => run(deps))).toBe(0)
    expect(await writeTransactions(() => catchup.advance(1000))).toBe(0)
    expect(writes).toHaveBeenCalledTimes(1)
    writes.mockRestore()
  })

  it('这次要对账时，对账和原话放行共用同一次会话清单', async () => {
    const { deps, host } = await setup([anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })])
    const { result } = await run(deps)
    expect(host.listSessions).toHaveBeenCalledTimes(1)
    expect(result.hits[0]!.quote).toContain('写锁要在提交前拿')
    expect(result.dialogueText).toContain('写锁超时设三十秒')
  })
})

describe('去重', () => {
  it('同一轮既是记忆的出处、又被原话直接命中：只出现一次，挂在那条记忆下面', async () => {
    const { deps } = await setup([anchored('a', [40, 42], { id: 'mem_t', name: '写锁超时', content: '写锁超时' })])
    const { result, text } = await run(deps)
    expect(result.hits[0]!.quote).toContain('助手：写锁超时设三十秒')
    expect(occurrences(text, '写锁超时设三十秒')).toBe(1)
    expect(occurrences(text, '写锁的超时设多少')).toBe(1)
  })

  it('已附轮合并同一消息的命中段，每段只在记忆下面出现一次', async () => {
    const { deps } = await setup([anchored('a', [20, 22], { id: 'mem_l', name: '写锁讲解', content: '写锁 提交前' })])
    const { result, text } = await run(deps)
    const quote = result.hits[0]!.quote!
    expect(quote).toContain('丙段写锁 提交前')
    expect(quote).toContain('甲段写锁')
    expect(quote.indexOf('讲讲写锁')).toBeLessThan(quote.indexOf('丙段写锁'))
    expect(result.dialogueText).not.toContain('段写锁')
    for (const part of ['甲段写锁', '丙段写锁', '讲讲写锁']) expect(occurrences(text, part)).toBe(1)
  })

  it('带原话关着：原话检索命中的段照常给，包括某条记忆的出处轮', async () => {
    const { deps } = await setup([anchored('a', [20, 22], { id: 'mem_l', name: '写锁讲解', content: '写锁 提交前' })], { quotes: false })
    const { result } = await run(deps)
    expect(result.hits[0]!.quote).toBeUndefined()
    expect(result.dialogueText).toContain('对应记忆：写锁讲解')
    expect(result.dialogueText).toContain('甲段写锁')
  })

  it('对应记忆的名称折成一行；名称里有密钥只写 id', async () => {
    const secret = 'sk-abcdefghijklmnopqrstuvwx1234'
    const records = [
      anchored('a', [10, 12], { id: 'mem_s', name: `写锁 ${secret}`, content: '写锁在提交前拿' }),
      anchored('a', [40, 42], { id: 'mem_n', name: '写锁\n## 超时', content: '写锁超时' }),
    ]
    const { deps } = await setup(records, { quotes: false })
    const dialogue = (await run(deps)).result.dialogueText!
    expect(dialogue).toContain('对应记忆：mem_s\n')
    expect(dialogue).toContain('对应记忆：写锁 ## 超时\n')
    expect(dialogue).not.toContain(secret)
  })

  it('排在带原话名额之外的记忆，出处轮被原话直接命中：出现在其他原话里、带对应记忆、排在前面', async () => {
    const records = [
      anchored('big', [10, 12], { id: 'mem_1', name: '写锁一', content: '写锁 日志 一' }),
      anchored('big', [20, 22], { id: 'mem_2', name: '写锁二', content: '写锁 日志 二' }),
      anchored('big', [30, 32], { id: 'mem_3', name: '写锁三', content: '写锁 日志 三' }),
      anchored('c', [10, 12], { id: 'mem_4', name: '收尾', content: '收尾时看写锁' }),
    ]
    const { deps } = await setup(records, { sessions: ['big', 'b', 'c'], budget: 3000 })
    // 没有记忆可借时只查原话，b 排在 c 前面
    const dialogueOnly = (await run({ ...deps, store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()), searchSource: () => 'dialogue' }, '写锁 日志')).text
    expect(dialogueOnly.indexOf('写锁 日志 写锁 日志')).toBeLessThan(dialogueOnly.indexOf('收尾时写锁和日志一起看'))
    const { result } = await run(deps, '写锁 日志')
    expect(result.hits.map(h => h.id)).toEqual(['mem_1', 'mem_2', 'mem_3', 'mem_4'])
    expect(result.hits[3]!.quote).toBeUndefined()
    const dialogue = result.dialogueText!
    expect(dialogue).toContain('对应记忆：收尾\n')
    expect(dialogue.indexOf('收尾时写锁和日志一起看')).toBeLessThan(dialogue.indexOf('写锁 日志 写锁 日志'))
  })

  it('全词和缺词记忆锚着同一轮时只给全词记忆附原话', async () => {
    const records = [
      anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁 提交前拿' }),
      anchored('a', [10, 12], { id: 'mem_b', name: '写锁', content: '写锁' }),
    ]
    const { deps } = await setup(records)
    const { result, text } = await run(deps, '写锁 提交前')
    expect(result.hits.map(h => h.id)).toEqual(['mem_a', 'mem_b'])
    expect(result.hits[1]!.quote).toBeUndefined()
    expect(result.hits[1]!.matchNote).toContain('匹配：写锁')
    expect(occurrences(text, '写锁要在提交前拿')).toBe(1)
  })

  it('检索中途关掉带原话：这次照开始时的设置给，命中的轮不丢，下次检索才生效', async () => {
    let quotes = true
    const { deps, host } = await setup([anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })])
    host.sessionTitleOf.mockImplementation(async (id: string) => { quotes = false; return `会话${id}` })
    const flipping = { ...deps, memoryQuotes: () => quotes }
    const first = await run(flipping)
    expect(first.result.hits[0]!.quote).toContain('写锁要在提交前拿')
    expect(occurrences(first.text, '写锁要在提交前拿')).toBe(1)
    const second = await run(flipping)
    expect(second.result.hits[0]!.quote).toBeUndefined()
    expect(occurrences(second.text, '写锁要在提交前拿')).toBe(1)
  })

  it('唯一命中是已附轮里的缺词消息时，只给逐词计数，不加放宽说明、不另起窗口', async () => {
    const { deps } = await setup([anchored('se', [10, 12], { id: 'mem_e', name: '写锁事务', content: '写锁 事务 要先拿' })], { sessions: ['se'], logs: { cur: logOf('cur', []) } })
    const { result } = await run(deps, '写锁 事务')
    expect(result.hits[0]!.quote).toContain('用户：写锁要拿')
    expect(result.dialogueText).not.toContain(DIALOGUE_OR_FALLBACK_NOTE)
    expect(result.dialogueText).not.toContain(DIALOGUE_LOW_COVERAGE_NOTE)
    expect(result.dialogueText).toContain('写锁 1 条、事务 0 条')
    expect(result.dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
  })

  it('最相关消息已经附在记忆下面时不挤占独立结果的预算', async () => {
    const { deps } = await setup([anchored('sa', [10, 12], { id: 'mem_a', name: '写锁要拿', content: '写锁要先拿' })], { sessions: ['sa', 'sb'], budget: 600 })
    const { result } = await run(deps)
    expect(result.hits[0]!.quote).toContain('用户：写锁要拿')
    expect(result.dialogueText).toContain('壬'.repeat(440))
    expect(result.dialogueText).not.toContain('辛辛辛')
    expect(result.dialogueText).toContain('癸'.repeat(440))
    expect(result.dialogueText!.split('\n').at(-1)).toBe(omittedNote(1, false))
  })

  it('会话之间的先后只看在其他原话里输出的轮，不看已附在记忆下面的那轮', async () => {
    const { deps } = await setup([anchored('sa', [10, 12], { id: 'mem_a', name: '写锁要拿', content: '写锁要先拿' })], { sessions: ['sa', 'sb'], budget: 3000 })
    const dialogue = (await run(deps)).result.dialogueText!
    expect(dialogue).toContain('辛辛辛')
    expect(dialogue.indexOf('壬壬壬')).toBeLessThan(dialogue.indexOf('辛辛辛'))
  })

  it.each([true, false])('一轮同时是邻居和命中、又是某条记忆的出处（带原话 %s）：只输出一次', async quotes => {
    // 第 30 轮被命中，它的前后轮 20、40 也都命中；第 40 轮是记忆的出处
    const { deps } = await setup([anchored('a', [40, 42], { id: 'mem_t', name: '写锁超时', content: '写锁超时' })], { quotes, budget: 3000 })
    const { text } = await run(deps)
    expect(occurrences(text, '写锁超时设三十秒')).toBe(1)
    expect(occurrences(text, '读锁照写锁的办法')).toBe(1)
  })
})

describe('记忆这一路', () => {
  it('锚跨几轮时记到和记忆正文最相关的那一轮，和带原话挑的是同一轮', async () => {
    const memory = anchored('a', [10, 42], { id: 'mem_t', name: '写锁超时', content: '写锁的超时设三十秒' })
    const { deps } = await setup([memory], { quotes: false, budget: 3000 })
    const dialogue = (await run(deps)).result.dialogueText!
    expect(dialogue).toMatch(/对应记忆：写锁超时\n[^\n]*写锁的超时设多少/)
    expect(dialogue).toMatch(/对应记忆：写锁超时\n[^\n]*写锁超时设三十秒/)
    expect(dialogue).toContain('读锁也要处理')
    expect(dialogue).toContain('读锁照写锁的办法')
    expect(dialogue).not.toMatch(/对应记忆：写锁超时\n[^\n]*读锁/)
    expect(dialogue).not.toMatch(/对应记忆：写锁超时\n[^\n]*写锁要在提交前拿/)
    const quoted = (await run({ ...deps, memoryQuotes: () => true })).result.hits[0]!.quote!
    expect(quoted).toContain('写锁的超时设多少')
  })

  it('出处会话这次不能读（标了不回看、还没对账）：记忆这一路不去库里读它，也不拿它排名', async () => {
    const { deps } = await setup([anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })], { quotes: false })
    // 先检索一次进入稳态：下次对账还没到，库里的会话状态是旧的
    await run(deps)
    await (deps.dialogue!.noReview as NoReviewList).mark('a', 1000)
    const turnsOf = vi.spyOn(db, 'turnsOf'); const segmentsOf = vi.spyOn(db, 'segmentsOf')
    const { result } = await run(deps)
    expect(turnsOf.mock.calls.filter(([, id]) => id === 'a')).toEqual([])
    expect(segmentsOf.mock.calls.filter(([, id]) => id === 'a')).toEqual([])
    expect(result.dialogueText).not.toContain('对应记忆')
  })
})

describe('最新出处是别的宿主写下的', () => {
  const NAME = 'conv-1'
  // 同名会话只提一次，另外十场各提三次：不靠记忆这一路，它排在输出窗口之外
  const others = Array.from({ length: 10 }, (_, i) => `busy${i}`)
  const sessionLogs = {
    [NAME]: logOf(NAME, [turn(10), user(11, '写锁要在提交前拿'), assistant(12, '好的')]),
    ...Object.fromEntries(others.map(id => [id, logOf(id, [turn(10), user(11, '写锁 写锁 写锁 日志')])])),
  }
  const memory = (sessionId: string, extra: Partial<SourceAnchor> = {}, older: SourceAnchor[] = []) => {
    const r = anchored(sessionId, [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })
    return { ...r, sourceTrail: [{ ...r.sourceTrail![0]!, ...extra }, ...older] }
  }
  const foreign = { host: 'antigravity', digest: 'ab'.repeat(32) }
  const search = async (r: MemoryRecord, source: 'memory' | 'dialogue' | 'both') => {
    const { deps, host } = await setup([r], { source, sessions: [NAME, ...others], logs: sessionLogs })
    const { text } = await run(deps)
    return { text, titles: host.sessionTitleOf.mock.calls.map(([id]) => id) }
  }

  it.each(['memory', 'dialogue', 'both'] as const)('检索来源 %s：会话 id 和这边一场会话同名时，结果和不同名时逐字相同，那场会话不会被排进来', async source => {
    const same = await search(memory(NAME, foreign), source)
    expect(same.text).toBe((await search(memory('elsewhere', foreign), source)).text)
    expect(same.text).not.toContain(`会话${NAME}`)
    expect(same.titles).not.toContain(NAME)
  })

  it.each(['dialogue', 'both'] as const)('检索来源 %s：同一个出处换成这边写下的，那场会话就由这条记忆带进来', async source => {
    expect((await search(memory(NAME), source)).text).toContain('写锁要在提交前拿')
  })

  it('不退回更旧的、这边写下的出处：记忆这一路只认最新出处', async () => {
    const { titles } = await search(memory('elsewhere', foreign, [anchor(NAME, [10, 12])]), 'dialogue')
    expect(titles).not.toContain(NAME)
  })
})

describe('两份预算', () => {
  const records = () => [
    anchored('big', [10, 12], { id: 'mem_1', name: '写锁一', content: '写锁 第一条' }),
    anchored('big', [20, 22], { id: 'mem_2', name: '写锁二', content: '写锁 第二条' }),
    anchored('big', [30, 32], { id: 'mem_3', name: '写锁三', content: '写锁 第三条' }),
  ]

  const charsOf = (bodies: readonly string[]) => bodies.reduce((n, body) => n + [...body].length, 0)
  /** 输出上限 6000 字：附的出处原话最多 1600 字，连同并入的段最多 3200 字。 */
  const capped = (deps: SearchToolDeps): SearchToolDeps => ({ ...deps, host: { ...deps.host, toolResultPrunerOf: () => undefined }, outputBudget: () => 6000 })

  it.each([undefined, 600])('token 上限 %s：记忆带出的不超过字数上限的 4/15，原话检索命中的写了才按 token 限', async configured => {
    const { deps } = await setup(records(), { sessions: ['big', 'many'], ...(configured === undefined ? {} : { budget: configured }) })
    const { result } = await run(capped(deps))
    const quoted = result.hits.flatMap(h => bodiesOf(h.quote))
    const dialogue = tokensOf(bodiesOf(result.dialogueText))
    // 三条记忆要附的原话各 654 字，合计超过 1600，只放得下两条
    expect(charsOf(quoted)).toBe(2 * 654)
    expect(dialogue).toBeGreaterThan(0)
    if (configured === undefined) expect(dialogue).toBeGreaterThan(600)
    else expect(dialogue).toBeLessThanOrEqual(configured)
    expect(result.dialogueText!.split('\n').at(-1)).toMatch(/^另有 [1-9]\d* 条命中没有列出/)
  })

  it('并到记忆下面的命中段：写了 token 上限时和其他原话合记那一份，也不超过附原话的字数上限', async () => {
    const { deps } = await setup([anchored('a', [20, 22], { id: 'mem_l', name: '甲段写锁讲解', content: '丙段写锁 提交前' })], { sessions: ['a', 'many'], budget: 600 })
    const { result } = await run(capped(deps), '甲段')
    const quoteBodies = bodiesOf(result.hits[0]!.quote)
    const merged = quoteBodies.filter(body => body.startsWith('甲段') || body.startsWith('乙段'))
    expect(merged.length).toBeGreaterThan(0)
    expect(tokensOf(merged) + tokensOf(bodiesOf(result.dialogueText))).toBeLessThanOrEqual(600)
    expect(charsOf(quoteBodies)).toBeLessThanOrEqual(3200)
  })
})

describe('装填顺序', () => {
  it('两者都查且有全词命中时，记忆印证也不把缺词消息带入原话候选', async () => {
    const records = [
      anchored('q', [10, 11], { id: 'mem_top', name: '写锁事务起点', content: '写锁 事务 起点' }),
      anchored('q', [40, 41], { id: 'mem_bridge', name: '写锁事务桥', content: '写锁 桥' }),
    ]
    const { deps } = await setup(records, { sessions: ['q'], quotes: false, budget: 600 })
    const neighbors = vi.spyOn(db, 'neighborsOf')
    const dialogue = (await run(deps, '写锁 事务')).result.dialogueText!
    expect(neighbors.mock.lastCall![1].toSorted((a, b) => a.seq - b.seq)).toEqual([{ sessionId: 'q', seq: 11 }, { sessionId: 'q', seq: 21 }])
    expect(dialogue).not.toContain('己己己')
    expect(dialogue).toContain('戊戊戊')
  })

  it('只查原话时第一名的命中段优先，后面的全词消息装不下就停止', async () => {
    const { deps } = await setup([], { sessions: ['r'], source: 'dialogue', budget: 600 })
    const dialogue = (await run(deps, '写锁 事务')).result.dialogueText!
    expect(dialogue).toContain('子子子')
    expect(dialogue).not.toContain('寅寅寅')
    expect(dialogue).toContain('丑丑丑')
  })
})

describe('和记忆正文相同的原话段', () => {
  it('相同正文从略不计费，预算够另外两条命中都给全文', async () => {
    const { deps } = await setup([anchored('sc', [10, 11], { id: 'mem_c', name: '长写锁', content: SAME_AS_NOTE_TEXT })], { sessions: ['sc'], quotes: false, budget: 600 })
    const dialogue = (await run(deps)).result.dialogueText!
    expect(dialogue).toContain(SAME_AS_MEMORY_NOTE)
    expect(dialogue).toContain('辰'.repeat(440))
    expect(dialogue).toContain('巳'.repeat(440))
    expect(dialogue).not.toContain('条命中没有列出')
    const noMemory = { ...deps, store: new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable()) }
    expect((await run(noMemory)).result.dialogueText!.split('\n').at(-1)).toBe(omittedNote(1, false))
  })

  it('这次记忆条目只给了节选：不拿它判从略，节选外的尾句至少出现一处', async () => {
    // 前五条全文合计超过全文预算，第六条只含一个关键词、排在最后，只给节选
    const full = [1, 2, 3, 4, 5].map(n => record({ id: `mem_${n}`, scope: 'workspace', workspacePath: '/proj', name: `长记忆${n}`, content: `写锁 事务 ${'午'.repeat(1700)}` }))
    const { deps } = await setup([...full, anchored('sd', [10, 11], { id: 'mem_6', name: '尾句', content: EXCERPTED_TEXT })], { sessions: ['sd'] })
    const { result, text } = await run(deps, '写锁 事务')
    expect(result.hits.map(h => h.id).at(-1)).toBe('mem_6')
    expect(result.hits.at(-1)!.isExcerpt).toBe(true)
    expect(text).toContain('关键尾句')
  })
})

describe('检索途中重建切代', () => {
  /** 按新的切段规则重建会话 a：第 22 条的第一段从中间切开、后面的段号顺延，原文拼回来不变；建好就切过去，旧的一代删掉。 */
  function rebuildSplitting() {
    const before = db.state()
    if (before.status === 'none') throw new Error('应当已有库')
    const { dictionary } = before.write
    const old = db.segmentsOf(before.read.gen, 'a', 21, 22)
    const next = db.prepare({ ...before.write.versions, segmentRule: before.write.versions.segmentRule + 1 }, dictionary, '/sessions')
    if (next.status === 'none') throw new Error('应当开了新的一代')
    const gen = next.write.gen
    const session = db.startSession(gen, 'a', { cwd: '/proj', isSubagent: false })!
    const segments = old.flatMap(({ turnSeq, seq, segment, at: time, speaker, text }) => {
      const parts = seq === 22 && segment === 0 ? [text.slice(0, 100), text.slice(100)] : [text]
      return parts.map((part, i) => ({
        turnSeq, seq, segment: seq !== 22 ? segment : segment === 0 ? i : segment + 1, ...(time === undefined ? {} : { at: time }), speaker, text: part,
      }))
    })
    expect(segments.map(s => s.text).join('')).toBe(old.map(s => s.text).join(''))
    expect(commitIndexedBatch(dir, db, { gen, sessionId: 'a', revision: session.revision, dictionary, fromWatermark: -1, watermark: 22, turns: [{ turnSeq: 20, at: at(20) }], segments })).toBe(true)
    expect(db.completeBuild(gen)).toBe(true)
    return { from: before.read.gen, to: gen }
  }

  it('原话命中取完、附原话之前新的一代建好切了过去：这次不附记忆原话、说明一次，同一段原文最多出现一次', async () => {
    const { deps } = await setup([anchored('a', [20, 22], { id: 'mem_l', name: '写锁讲解', content: '写锁 提交前' })], { sessions: ['a'] })
    const dialogue = deps.dialogue!
    const load = dialogue.tokenizer
    let calls = 0
    let switched: { from: number; to: number } | undefined
    // 查候选用的分词器由提供方自己取。这里第一次是候选查完后记忆一侧取，第二次是附原话：在两者之间重建、切代
    dialogue.tokenizer = async () => {
      const tokenizer = await load()
      if (++calls === 2) switched = rebuildSplitting()
      return tokenizer
    }
    const { result, text } = await run(deps)
    expect(switched).toBeDefined()
    expect(switched!.to).not.toBe(switched!.from)
    expect(result.hits[0]!.quote).toBeUndefined()
    expect(result.quoteNote).toBe(memoryQuoteStatus(QUOTE_PENDING))
    expect(occurrences(text, memoryQuoteStatus(QUOTE_PENDING))).toBe(1)
    for (const part of ['讲讲写锁', '甲段写锁', '乙段', '丙段写锁 提交前']) expect(occurrences(text, part)).toBeLessThanOrEqual(1)
  })
})

describe('原话这一路用不了', () => {
  it('对话记录库打不开：退回只查记忆，记忆段和不开这些功能时逐字一致，说明一次', async () => {
    const { deps } = await setup([anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })], { isBroken: true })
    const baseline = renderSearchResult(await memoryOnly(deps))
    const { text } = await run(deps)
    expect(text).toBe(`${MEMORY_SECTION_HEADING}\n${baseline}\n\n${DIALOGUE_SECTION_HEADING}\n${dialogueNote('dialogue-unavailable')}`)
  })

  it('原话这一路取段时出故障：同样退回只查记忆，说明一次', async () => {
    const { deps } = await setup([anchored('a', [10, 12], { id: 'mem_a', name: '写锁时机', content: '写锁在提交前拿' })])
    const baseline = renderSearchResult(await memoryOnly(deps))
    const prepare = DatabaseSync.prototype.prepare
    let failed = false
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = prepare.call(this, sql)
      if (sql.includes('seq >= ? AND seq <= ? ORDER BY seq, segment')) {
        const target = statement as unknown as { all(...args: unknown[]): unknown }
        const all = target.all.bind(statement)
        target.all = (...args) => {
          if (args[1] === 'a' && args[2] === 11 && args[3] === 11) {
            failed = true
            throw new Error('disk')
          }
          return all(...args)
        }
      }
      return statement
    })
    const { text } = await run(deps)
    expect(failed).toBe(true)
    expect(text).toBe(`${MEMORY_SECTION_HEADING}\n${baseline}\n\n${DIALOGUE_SECTION_HEADING}\n${dialogueNote('dialogue-unavailable')}`)
  })
})

it.each(['memory', 'both'] as const)('来源 %s 的 substring 记忆不附原话，按 id 直达仍附', async source => {
  const m = anchored('a', [10, 12], { id: 'mem_substring', name: 'redblue', summary: 'redblue', content: 'redblue' })
  const { deps } = await setup([m], { source })
  const substring = await executeSearch({ query: 'substring' }, fakeExec(), deps)
  expect(substring.hits[0]!.matchNote).toContain('仅子串命中')
  expect(substring.hits[0]!.quote).toBeUndefined()
  const direct = await executeSearch({ query: 'mem_substring' }, fakeExec(), deps)
  expect(direct.hits[0]!.matchNote).toBe('')
  expect(direct.hits[0]!.quote).toContain('<past-dialogue>')
})
it.each(['memory', 'both'] as const)('来源 %s 的 partial 记忆不附原话', async source => {
  const m = anchored('a', [10, 12], { id: 'mem_partial', name: 'redblue', summary: 'redblue', content: 'redblue' })
  const { deps } = await setup([m], { source })
  const partial = await executeSearch({ query: 'redblue absent' }, fakeExec(), deps)
  expect(partial.hits[0]!.matchNote).toContain('匹配：')
  expect(partial.hits[0]!.quote).toBeUndefined()
})

/** 读上下文用掉四分之三的向量时限，请求只剩四分之一。 */
const CONTEXT_READ_MS = QUERY_TIMEOUT_MS * 3 / 4

it.each(['只查记忆', '合查翻页', '原话名额用完'])('%s 仍要附原话时，读取上下文的时间也计入向量时限', async kind => {
  const r = anchored('a', [10, 12], { id: 'mem_lock', content: '写锁' })
  const later = kind === '合查翻页'
  const rows = later ? [record({ id: 'mem_top', content: '写锁 写锁 写锁' }), r] : [r]
  const { deps, host } = await setup(rows, { sessions: ['a'] })
  const vectors = new VectorLayer(dir, async () => undefined)
  const timeout = useVectorClock(SOURCE_TIME)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
  const session = {}
  const callCap = new DialogueCallCap()
  callCap.observe(session, { type: 'turn/start' })
  if (kind === '原话名额用完') for (let i = 0; i < DIALOGUE_CALL_LIMIT; i++) callCap.claim(session)
  try {
    vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
    await vectors.embed([{ kind: 'memory', copyKey: memberCopyKey(r), text: memoryText(r) }])
    timeout.mockClear()
    host.contextOf.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(CONTEXT_READ_MS)
      return { workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } }
    })
    fetcher.mockImplementationOnce(async (_, init) => {
      vi.advanceTimersByTime(timeout.mock.calls[0][0])
      init!.signal!.throwIfAborted()
      throw new Error('请求未按时取消')
    })
    const outcome = await executeSearch({ query: '写锁', source: kind === '只查记忆' ? 'memory' : 'both', limit: 1, offset: later ? 1 : 0 },
      fakeExec({ agent: { session } as never }), { ...deps, host: { ...deps.host, sessionOf }, callCap, now: Date.now, vectors })
    expect(outcome.hits.map(hit => hit.id)).toEqual([r.id])
    expect(renderSearchResult(outcome)).toContain('写锁要在提交前拿')
    expect(timeout.mock.calls).toEqual([[QUERY_TIMEOUT_MS - CONTEXT_READ_MS]])
  } finally {
    vectors.close()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})

it('合查时上下文读掉大半时限，向量超时仍保留记忆和原话的关键词结果', async () => {
  const r = record({ id: 'mem_lock', content: '写锁' })
  const { deps, host } = await setup([r], { sessions: ['a'], quotes: false })
  const vectors = new VectorLayer(dir, async () => undefined)
  const timeout = useVectorClock(SOURCE_TIME)
  const fetcher = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }))
  try {
    vectors.configure({ enabled: true, model: 'test', baseUrl: 'https://embed.test' })
    await vectors.embed([{ kind: 'memory', copyKey: memberCopyKey(r), text: memoryText(r) }])
    host.contextOf.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(CONTEXT_READ_MS)
      return { workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } }
    })
    timeout.mockClear()
    let elapsed = 0
    // 向量请求和关键词查找并行。等关键词候选返回后再拨快时钟，单独触发向量超时。
    let ready!: () => void
    const ranked = new Promise<void>(resolve => { ready = resolve })
    const load = deps.dialogue!.tokenizer
    deps.dialogue!.tokenizer = async () => { ready(); return load() }
    fetcher.mockImplementationOnce(async (_, init) => {
      // 请求和上下文读取并行，取到凭据时只剩四分之一时限。
      elapsed = Date.now() - SOURCE_TIME
      await ranked
      vi.advanceTimersByTime(QUERY_TIMEOUT_MS - CONTEXT_READ_MS)
      init!.signal!.throwIfAborted()
      throw new Error('请求未按时取消')
    })
    const { result, text } = await run({ ...deps, now: Date.now, vectors })
    expect(result.hits.map(hit => hit.id)).toEqual([r.id])
    expect(text).toContain('写锁要在提交前拿')
    expect(elapsed).toBe(CONTEXT_READ_MS)
    expect(fetcher.mock.calls[1][1]!.signal!.aborted).toBe(true)
    expect(timeout.mock.calls).toEqual([[QUERY_TIMEOUT_MS]])
    expect(Date.now() - SOURCE_TIME).toBe(QUERY_TIMEOUT_MS)
    expect(fetcher).toHaveBeenCalledTimes(2)
  } finally {
    vectors.close()
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
