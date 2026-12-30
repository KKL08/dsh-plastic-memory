import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, type SearchArgs, type SearchContext, type SearchToolDeps } from '../../src/tools/search.ts'
import { executeSource, renderSourceResult } from '../../src/tools/source.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import type { MemoryRecord, SourceAnchor } from '../../src/record-schema.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import {
  DIALOGUE_NO_HIT, DIALOGUE_QUOTE_TAG, DIALOGUE_REREAD_EMPTY_NOTE, GIVEN_BEFORE_MAX_REFS, GIVEN_BEFORE_NOTE, SAME_AS_MEMORY_NOTE, DIALOGUE_SESSIONS_UNAVAILABLE, givenBeforeNote,
} from '../../src/search/dialogue-format.ts'
import { DIALOGUE_MAX_WINDOWS } from '../../src/search/dialogue-windows.ts'
import { renderMemoryQuote } from '../../src/search/memory-quotes.ts'
import { segmentKey } from '../../src/search/dialogue-rank.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { SOURCE_TIME, assistant, event, user } from '../helpers/source-host.ts'
import { fakeExec } from '../helpers/exec.ts'
import { VectorBackfill } from '../../src/vector/backfill.ts'
import { VectorLayer } from '../../src/vector/lifecycle.ts'
import { equalEmbeddings, useVectorClock } from '../helpers/vector.ts'
import { record } from '../helpers/record.ts'
import { readsOf } from '../helpers/session-reads.ts'
import { keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

// 同一个会话里给过全文的原话段，下一次检索只留一句带引用的说明。走真实的 executeSearch 接线：
// 对话记录库、追库、会话表、记忆库都是真的，只在宿主边界（会话日志、会话清单、裁剪服务）替身。

const LOG = { info() {}, warn() {}, error() {} }
const at = (seq: number) => SOURCE_TIME + seq
const turn = (seq: number) => event(seq, 'turn/start')
const logOf = (id: string, events: RawEvent[]): SessionLog => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events })
const LONG = (ch: string, n = 400) => ch.repeat(n)
/** 八个会话各一条命中，比默认的窗口数多三个。 */
const MANY = Array.from({ length: DIALOGUE_MAX_WINDOWS + 3 }, (_, i) => `w${i + 1}`)
/** 三段的一条消息：每段都含检索词，每段约两百多 token。 */
const THREE_PARTS = ['甲', '乙', '丙'].map(ch => `写锁 ${LONG(ch, 400)}`).join('\n\n')
/** 五个会话各一条两段的长消息，独立原话合计超过输出上限。 */
const LADDER = ['l1', 'l2', 'l3', 'l4', 'l5']
const ladderParts = (i: number) => [`写锁 ${LONG('午未申酉戌'[i]!, 440)}`, `写锁 ${LONG('子丑寅卯辰'[i]!, 440)}`]
const TRI_PARTS = [`mem_alpha anchor ${LONG('甲')}`, LONG('乙'), `mem_alpha gamma ${LONG('丙')}`]

function logs(): Record<string, SessionLog> {
  return {
    a: logOf('a', [turn(10), user(11, '写锁要在提交前拿'), assistant(12, '好的，写锁放在提交前')]),
    b: logOf('b', [turn(10), user(11, '部署脚本放在 ops 目录')]),
    d: logOf('d', [turn(10), user(11, '限流阈值设成每秒五十次')]),
    cur: logOf('cur', [turn(90), user(91, '更早的一问'), turn(100), user(102, '帮我找找上次说的那件事')]),
    ...Object.fromEntries(MANY.map((id, i) => [id, logOf(id, [turn(10), user(11, `写锁 第${i + 1}处 ${LONG('子', 20)}`)])])),
    // 一条消息三段
    parts: logOf('parts', [turn(10), user(11, THREE_PARTS)]),
    // 预算用例：两条各两百多 token 的命中
    p1: logOf('p1', [turn(10), user(11, `写锁 ${LONG('卯')}`)]),
    p2: logOf('p2', [turn(10), user(11, `写锁 ${LONG('辰')}`)]),
    // 邻居：命中 12 的前一条很长（给出时被截）、后一条很短（整段给出）；查「部署」时命中 1 和 22
    n: logOf('n', [turn(0), user(1, '部署 最早一轮'), turn(10), user(11, `闲聊 ${LONG('巳', 300)}`), assistant(12, '写锁 中间一轮'), turn(20), user(21, '短的旁话'), assistant(22, '部署 最后一轮')]),
    // 附原话：一轮里提问和两条回答，回答甲和记忆正文最相关
    q: logOf('q', [turn(10), user(11, '写锁怎么配置'), assistant(12, '写锁要在提交前拿，拿锁顺序固定'), assistant(13, '写锁 另外补一句：超时三十秒')]),
    // 降级用例：五条两段的长消息
    ...Object.fromEntries(LADDER.map((id, i) => [id, logOf(id, [turn(10), user(11, ladderParts(i).join('\n\n'))])])),
    // 英文长段：每条一段、960 字
    ...Object.fromEntries(['e1', 'e2'].map(id => [id, logOf(id, [turn(10), user(11, `lock ${id} ${LONG('word ', 200)}`.slice(0, 960))])])),
    // 三段的一条消息：第 1 段和第 3 段各含记忆名和一个别的词
    tri: logOf('tri', [turn(10), user(11, TRI_PARTS.join('\n\n'))]),
  }
}

const anchored = (sessionId: string, range: [number, number], partial: Partial<MemoryRecord>): MemoryRecord => {
  const anchor: SourceAnchor = { sessionId, eventRange: range, sourceMode: 'user-explicit', at: at(range[0]), change: 'create' }
  return record({ scope: 'workspace', workspacePath: '/proj', ...partial, source: { sessionId, eventRange: range, sourceMode: 'user-explicit' }, sourceTrail: [anchor] })
}

interface SetupOptions {
  sessions: string[]
  source?: 'memory' | 'dialogue' | 'both'
  quotes?: boolean
  records?: MemoryRecord[]
  budget?: number
  /** 上下文晚一个事件循环才返回。 */
  isContextLate?: boolean
  isLedgerMissing?: boolean
}

const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-ledger-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
afterEach(async () => { vi.restoreAllMocks(); for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

async function setup(opts: SetupOptions) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const all = logs()
  const listed = [...opts.sessions, 'cur']
  /** 宿主侧可变的部分：会话句柄、裁剪服务（undefined 是没有这个服务）、会话清单读不出。 */
  const state: { handle: object | undefined; service: unknown; isListBroken: boolean } = { handle: { surface: { nodes: [] } }, service: undefined, isListBroken: false }
  const contextOf = async (): Promise<SearchContext> => {
    if (opts.isContextLate) await new Promise(resolve => setImmediate(resolve))
    return { workspacePath: '/proj', session: { id: 'cur', lastSeq: 102, ...readsOf(state.handle) } }
  }
  const host = {
    readSessionLog: vi.fn(async (id: string) => all[id] ?? null),
    sessionTitleOf: vi.fn(async (id: string) => `会话${id}`),
    archivedSessionIds: async () => null,
    listSessions: vi.fn(async () => {
      if (state.isListBroken) throw new Error('会话清单读不出')
      return listed.map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: id === 'cur' }))
    }),
    contextOf: vi.fn(contextOf),
    toolResultPrunerOf: () => state.service,
  }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({
    keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000,
  })
  catchups.push(catchup)
  await catchup.advance(60_000)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  for (const r of opts.records ?? []) await store.put(r)
  const ledger = new FullTextLedger()
  const deps: SearchToolDeps = {
    store, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }), host, now: () => 1000,
    searchSource: () => opts.source ?? 'both', memoryQuotes: () => opts.quotes ?? false,
    ...(opts.isLedgerMissing ? {} : { fullTextLedger: ledger }),
    dialogue: {
      candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer,
      ...(opts.budget === undefined ? {} : { budget: () => opts.budget! }),
    },
  }
  const exec = fakeExec({ agent: { session: { header: { id: 'cur' }, requestHeader: () => ({ config: { provider: 'p1', model: 'm1' } }) }, options: {} } as never })
  const search = async (query: string, args: Partial<SearchArgs> = {}, override: Partial<SearchToolDeps> = {}) => {
    const result = await executeSearch({ query, ...args }, exec, { ...deps, ...override })
    return { result, text: renderSearchResult(result), dialogueText: result.dialogueText ?? '' }
  }
  const sourceDeps = { store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true, dialogueToolResults: () => false }
  const source = async (messageRef: string) => renderSourceResult(await executeSource({ messageRef }, { workspacePath: '/proj', session: { id: 'cur' } }, sourceDeps))
  return { deps, state, ledger, search, source, all, noReview }
}

/** 一条消息正文在库里的样子：日志里这条消息的文字。 */
const textOf = (all: Record<string, SessionLog>, sessionId: string, seq: number) => {
  const data = all[sessionId]!.events.find(e => e.seq === seq)!.data as { content?: Array<{ text: string }>; message?: { content: Array<{ text: string }> } }
  return (data.content ?? data.message!.content)[0]!.text
}
const occurrences = (text: string, needle: string) => text.split(needle).length - 1
const omittedOf = (text: string) => Number(/另有 (\d+) 条命中没有列出/.exec(text)?.[1] ?? 0)
const givenBeforeLine = (text: string) => text.split('\n').find(line => line.includes('在本会话里已经给过全文'))
const segmentOf = (all: Record<string, SessionLog>, sessionId: string, seq: number) => ({ sessionId, seq, segment: 0, text: textOf(all, sessionId, seq) })

describe('检索开头调高宿主阈值之后', () => {
  it('第一次给出的超过原阈值，之后宿主换回原阈值的新实例：第二次仍认得给过，不重复给', async () => {
    const hostPruner = () => ({ config: Object.freeze({ thresholdChars: 8192, headChars: 4096, tailChars: 1024 }) })
    const records = ['甲', '乙', '丙', '丁'].map((ch, i) => anchored('a', [10, 11], { id: `mem_r${i}`, name: `写锁${i}`, content: `写锁 ${LONG(ch, 1800)}` }))
    // 各条同分同时刻，最后收录的排在前面。让要检查的 l1 两段都能装进第一次输出。
    const { search, state } = await setup({ sessions: [...LADDER].reverse(), records })
    const raised = { outputBudget: () => 12_000 }
    state.service = hostPruner()
    const first = await search('写锁', {}, raised)
    expect([...first.text].length).toBeGreaterThan(8192)
    for (const part of ladderParts(0)) expect(first.dialogueText).toContain(part)

    // 登记的那次输出有八千多字：先读阈值再调的话，这里会按 8192 判它已被宿主裁掉、再给一遍
    const reloaded = hostPruner()
    state.service = reloaded
    const second = await search('写锁', {}, raised)
    expect(reloaded.config.thresholdChars).toBe(12_632)
    for (const part of ladderParts(0)) expect(second.dialogueText).not.toContain(part)
    expect(givenBeforeLine(second.dialogueText)).toContain('l1#11')
  })
})

describe('只查原话，连续两次同样的检索', () => {
  it('第二次不再给第一次给过全文的消息，末尾一行说明带引用；预算腾出来给别的；按引用仍取得到全文', async () => {
    const { search, source, all } = await setup({ sessions: ['p1', 'p2'], source: 'dialogue', budget: 300 })
    const first = await search('写锁')
    // 预算只够一条：排第一的给全文，另一条没列出
    const [shown, other] = first.dialogueText.includes(LONG('卯')) ? ['p1', 'p2'] : ['p2', 'p1']
    const [shownText, otherText] = [textOf(all, shown!, 11), textOf(all, other!, 11)]
    expect(first.dialogueText).toContain(shownText)
    expect(first.dialogueText).not.toContain(otherText)
    expect(omittedOf(first.dialogueText)).toBe(1)
    expect(givenBeforeLine(first.dialogueText)).toBeUndefined()
    const second = await search('写锁')
    // 给过的那条不进窗口，空出的原话预算装下了上次没装下的那条
    expect(second.dialogueText).not.toContain(shownText)
    expect(second.dialogueText).toContain(otherText)
    expect(omittedOf(second.dialogueText)).toBe(0)
    expect(givenBeforeLine(second.dialogueText)).toBe(givenBeforeNote([`${shown}#11`]))
    expect(second.dialogueText).not.toContain(DIALOGUE_NO_HIT)
    // 说明行在原话标签之后
    expect(second.dialogueText.indexOf(givenBeforeNote([`${shown}#11`]))).toBeGreaterThan(second.dialogueText.indexOf(`</${DIALOGUE_QUOTE_TAG}>`))
    expect(await source(`${shown}#11`)).toContain(shownText)
    // 按引用读不登记、不查账本：之后的检索照旧只给说明，命中全部给过时只有这一行、没有「没有找到」
    const third = await search('写锁')
    expect(third.dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
    expect(givenBeforeLine(third.dialogueText)).toBe(givenBeforeNote([`${shown}#11`, `${other}#11`]))
    expect(third.dialogueText).not.toContain(DIALOGUE_NO_HIT)
    expect(third.dialogueText).not.toContain(DIALOGUE_REREAD_EMPTY_NOTE)
  })
})

describe('还有命中没列出时的说明', () => {
  const CONTINUE = /^另有 [1-9]\d* 条命中没有列出；要看后面的，原样带上 query、不带 offset 再搜一次，会接着给。$/
  const NO_PAGING = /^另有 [1-9]\d* 条命中没有列出，原话不翻页。$/
  const lastLine = (text: string) => text.split('\n').at(-1)
  const service = (config: unknown) => ({ config })

  it.each(['dialogue', 'both'] as const)('查 %s：说明再搜接着给；照做一次，给的都是上次没给过的', async source => {
    const { search, state } = await setup({ sessions: MANY, source })
    state.service = service({ thresholdChars: 8192 })
    const places = (text: string) => text.match(/第\d+处/g) ?? []
    const first = await search('写锁')
    expect(lastLine(first.dialogueText)).toMatch(CONTINUE)
    expect(places(first.dialogueText)).toHaveLength(DIALOGUE_MAX_WINDOWS)
    const second = await search('写锁')
    expect([...places(first.dialogueText), ...places(second.dialogueText)].sort()).toEqual(MANY.map((_, i) => `第${i + 1}处`).sort())
    expect(omittedOf(second.dialogueText)).toBe(0)
  })

  it('宿主没有裁剪服务：照样登记，说明再搜接着给', async () => {
    const { search } = await setup({ sessions: MANY, source: 'dialogue' })
    expect(lastLine((await search('写锁')).dialogueText)).toMatch(CONTINUE)
  })

  it('裁剪阈值读不出：不登记，再搜给的还是同一批，所以不说再搜', async () => {
    const { search, state } = await setup({ sessions: MANY, source: 'dialogue' })
    state.service = service({})
    const first = await search('写锁')
    expect(lastLine(first.dialogueText)).toMatch(NO_PAGING)
    expect((await search('写锁')).dialogueText).toBe(first.dialogueText)
  })

  it('没有账本：不说再搜', async () => {
    const { search, state } = await setup({ sessions: MANY, source: 'dialogue', isLedgerMissing: true })
    state.service = service({ thresholdChars: 8192 })
    expect(lastLine((await search('写锁')).dialogueText)).toMatch(NO_PAGING)
  })

  it('宿主没给读阈值的入口：不说再搜', async () => {
    const { search, deps } = await setup({ sessions: MANY, source: 'dialogue' })
    const { toolResultPrunerOf: _, ...host } = deps.host
    expect(lastLine((await search('写锁', {}, { host })).dialogueText)).toMatch(NO_PAGING)
  })

  it('上限三千字、英文长段一段都放不下：不说再搜', async () => {
    const records = [1, 2, 3].map(i => anchored('a', [10, 11], { id: `mem_e${i}`, name: `lock ${i}`, content: `lock ${LONG('note ', 120)}` }))
    const { search, state, all } = await setup({ sessions: ['e1', 'e2'], records })
    for (const id of ['e1', 'e2']) expect(textOf(all, id, 11).length).toBe(960)
    state.service = service({ thresholdChars: 8192 })
    const { dialogueText } = await search('lock', {}, { outputBudget: () => 3000 })
    expect(dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
    expect(lastLine(dialogueText)).toMatch(NO_PAGING)
  })
})

describe('附在记忆下面的原话', () => {
  /** 记忆的出处是 q 的那一轮，正文和回答甲最相关。 */
  const memory = () => anchored('q', [10, 13], { id: 'mem_lock', name: '写锁约定', content: '提交前拿写锁，拿锁顺序固定不变' })

  it('只查记忆带附原话，连续两次：第二次给过的段写已给过、从略，这一轮仍附在同一条记忆下面', async () => {
    const { search, all } = await setup({ sessions: ['q'], source: 'memory', quotes: true, records: [memory()] })
    const first = await search('写锁')
    const quote = first.result.hits[0]!.quote!
    for (const seq of [11, 12]) expect(quote).toContain(textOf(all, 'q', seq))
    expect(quote).not.toContain(GIVEN_BEFORE_NOTE)
    const second = await search('写锁')
    const again = second.result.hits[0]!.quote!
    expect(second.result.hits[0]!.id).toBe('mem_lock')
    for (const seq of [11, 12]) expect(again).not.toContain(textOf(all, 'q', seq))
    expect(occurrences(again, GIVEN_BEFORE_NOTE)).toBe(2)
    // 日期和引用照旧留着
    for (const seq of [11, 12]) expect(again).toContain(`〔引用 q#${seq}〕`)
  })

  it('两者都查，连续两次：给过的段从略；同轮另一条上次给过的命中只进说明行，不出正文，独立原话里不出现这一轮', async () => {
    const { search, all, ledger } = await setup({ sessions: ['q'], quotes: true, records: [memory()] })
    const recordSegments = vi.spyOn(ledger, 'recordSegments')
    const first = await search('写锁')
    const quote = first.result.hits[0]!.quote!
    // 第一次：提问和回答甲是附原话，回答乙是全词命中、并到同一轮下面
    for (const seq of [11, 12, 13]) expect(quote).toContain(textOf(all, 'q', seq))
    expect(first.dialogueText).not.toContain('q#')
    const second = await search('写锁')
    const again = second.result.hits[0]!.quote!
    expect(occurrences(again, GIVEN_BEFORE_NOTE)).toBe(2)
    for (const seq of [11, 12, 13]) {
      expect(again).not.toContain(textOf(all, 'q', seq))
      expect(second.text).not.toContain(textOf(all, 'q', seq))
    }
    expect(again).not.toContain('q#13')
    expect(givenBeforeLine(second.dialogueText)).toBe(givenBeforeNote(['q#13']))
    expect(second.dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
    // 从略的附原话段仍显示着：不算没列出
    expect(omittedOf(second.dialogueText)).toBe(0)
    // 从略的段这次没给正文，不重新登记
    expect(recordSegments.mock.calls[0]![1].map(s => s.key)).toEqual(expect.arrayContaining(['q', 'q', 'q'].map((id, i) => segmentKey({ sessionId: id, seq: 11 + i, segment: 0 }))))
    expect(recordSegments.mock.calls[1]![1]).toEqual([])
  })

  it('一段既和记忆正文相同又给过：写和记忆正文相同那句', () => {
    const message = { seq: 12, segment: 0, speaker: 'assistant' as const, at: at(12), text: '写锁要在提交前拿', segmentCount: 1 }
    const render = (flags: { isSameAsMemory: boolean; isGivenBefore: boolean }) =>
      renderMemoryQuote({ memoryId: 'mem_lock', turns: [{ sessionId: 'q', isInProject: true, messages: [{ ...message, ...flags }] }], sameSource: [] })!
    expect(render({ isSameAsMemory: true, isGivenBefore: true })).toContain(SAME_AS_MEMORY_NOTE)
    expect(render({ isSameAsMemory: true, isGivenBefore: true })).not.toContain(GIVEN_BEFORE_NOTE)
    expect(render({ isSameAsMemory: false, isGivenBefore: true })).toContain(`${GIVEN_BEFORE_NOTE}〔引用 q#12〕`)
    expect(render({ isSameAsMemory: false, isGivenBefore: false })).toContain('写锁要在提交前拿〔引用 q#12〕')
  })
})

describe('一部分命中段给过、另一部分这次附在记忆下面', () => {
  /** 锚定 tri 那一轮的记忆，正文和第 1 段最相关。按 id 查时整条给全文；两千七百多字时，阈值 3300 下附原话在收尾为预算去掉。 */
  const memory = (chars = 2700) => anchored('tri', [10, 11], { id: 'mem_alpha', name: 'alpha', content: `mem_alpha anchor ${LONG('戊', chars)}` })
  /** 先只查原话，只命中第 3 段。 */
  async function givenThirdPart() {
    const env = await setup({ sessions: ['tri'], quotes: true, records: [memory()] })
    const first = await env.search('gamma', { source: 'dialogue' }, { searchSource: () => 'dialogue' })
    expect(first.dialogueText).toContain(TRI_PARTS[2])
    expect(first.dialogueText).not.toContain(TRI_PARTS[0])
    return env
  }

  it('第 3 段上次给过、第 1 段这次附在记忆下面又在收尾去掉：不说已经给过全文，计入没有列出', async () => {
    const { search, state } = await givenThirdPart()
    state.service = { config: { thresholdChars: 3300 } }
    const second = await search('mem_alpha')
    expect(second.result.budgetNote).toContain('1 条记忆附的出处原话已省略')
    expect([...second.text].length).toBeLessThanOrEqual(3300)
    expect(second.text).not.toContain(TRI_PARTS[0])
    expect(second.text).not.toContain('在本会话里已经给过全文')
    expect(omittedOf(second.dialogueText)).toBe(1)
  })

  it('对照：附原话没被去掉时第 1 段附在记忆下面，这条消息不进说明行', async () => {
    const { search, state } = await givenThirdPart()
    state.service = { config: { thresholdChars: 8192 } }
    const second = await search('mem_alpha')
    expect(second.result.hits[0]!.quote).toContain(TRI_PARTS[0])
    expect(second.text).not.toContain('在本会话里已经给过全文')
    expect(omittedOf(second.dialogueText)).toBe(0)
  })

  describe('全部命中段上次都给过', () => {
    /** 先只查原话，第 1、3 段都给了全文。 */
    async function givenBothParts(chars?: number) {
      const env = await setup({ sessions: ['tri'], quotes: true, records: [memory(chars)] })
      const first = await env.search('mem_alpha', { source: 'dialogue' }, { searchSource: () => 'dialogue' })
      expect(first.dialogueText).toContain(TRI_PARTS[0])
      expect(first.dialogueText).toContain(TRI_PARTS[2])
      return env
    }

    it('这次没附在记忆下面：照旧进说明行', async () => {
      const { search } = await givenBothParts()
      const second = await search('mem_alpha', { source: 'dialogue' }, { searchSource: () => 'dialogue' })
      expect(second.dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
      expect(givenBeforeLine(second.dialogueText)).toBe(givenBeforeNote(['tri#11']))
    })

    it('这次第 1 段附在记忆下面：附原话写从略、不进说明行；附原话在收尾去掉时改列进说明行，不算没有列出', async () => {
      const kept = await givenBothParts()
      kept.state.service = { config: { thresholdChars: 8192 } }
      const shown = await kept.search('mem_alpha')
      expect(shown.result.hits[0]!.quote).toContain(`用户：${GIVEN_BEFORE_NOTE}〔引用 tri#11〕（节选：这条消息共 3 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）`)
      for (const part of [TRI_PARTS[0], TRI_PARTS[2]]) expect(shown.text).not.toContain(part)
      expect(givenBeforeLine(shown.dialogueText)).toBeUndefined()
      expect(omittedOf(shown.dialogueText)).toBe(0)
      // 记忆三千多字，附原话从略也放不下
      const trimmed = await givenBothParts(3000)
      trimmed.state.service = { config: { thresholdChars: 3300 } }
      const dropped = await trimmed.search('mem_alpha')
      expect(dropped.result.budgetNote).toContain('1 条记忆附的出处原话已省略')
      expect([...dropped.text].length).toBeLessThanOrEqual(3300)
      expect(dropped.text).not.toContain(GIVEN_BEFORE_NOTE)
      expect(givenBeforeLine(dropped.dialogueText)).toBe(givenBeforeNote(['tri#11']))
      expect(dropped.text).not.toContain('条命中没有列出')
    })
  })
})

describe('窗口和名额', () => {
  /** 结果里出现的会话（按会话头）。 */
  const sessionsIn = (text: string) => MANY.filter(id => text.includes(`会话${id} ·`))

  it('前几个窗口的命中都给过、后面还有新的命中：后面的补上来；说明行列出的引用有上限、多的写明几个没列', async () => {
    const { search } = await setup({ sessions: MANY, source: 'dialogue' })
    const first = await search('写锁')
    const firstShown = sessionsIn(first.dialogueText)
    expect(firstShown).toHaveLength(DIALOGUE_MAX_WINDOWS)
    expect(omittedOf(first.dialogueText)).toBe(MANY.length - DIALOGUE_MAX_WINDOWS)
    const second = await search('写锁')
    const secondShown = sessionsIn(second.dialogueText)
    expect(secondShown).toEqual(MANY.filter(id => !firstShown.includes(id)))
    expect(omittedOf(second.dialogueText)).toBe(0)
    const line = givenBeforeLine(second.dialogueText)!
    expect(line).toContain(`有 ${DIALOGUE_MAX_WINDOWS} 条消息命中的段在本会话里已经给过全文`)
    expect(firstShown.every(id => line.includes(`${id}#11`))).toBe(true)
    expect(line).not.toContain('没有列出')
    const third = await search('写锁')
    expect(sessionsIn(third.dialogueText)).toEqual([])
    const all = givenBeforeLine(third.dialogueText)!
    expect(all).toContain(`有 ${MANY.length} 条消息命中的段在本会话里已经给过全文`)
    expect(occurrences(all, '#11')).toBe(GIVEN_BEFORE_MAX_REFS)
    expect(all).toContain(`（只列前 ${GIVEN_BEFORE_MAX_REFS} 个，其余 ${MANY.length - GIVEN_BEFORE_MAX_REFS} 个没有列出）`)
    // 引用按名次：第一次排在前面的那几条
    expect(firstShown.every(id => all.includes(`${id}#11`))).toBe(true)
  })

  it('部分段给过的消息：没给过的段照常给，带节选提示，总段数写对', async () => {
    const { search } = await setup({ sessions: ['parts'], source: 'dialogue', budget: 300 })
    const runs = [await search('写锁'), await search('写锁'), await search('写锁')]
    for (const [i, { dialogueText }] of runs.entries()) {
      // 每次预算只够一段：依次给第一、二、三段，前面给过的不再给
      for (const k of [0, 1, 2]) expect(dialogueText.includes(LONG('甲乙丙'[k]!, 400))).toBe(k === i)
      expect(dialogueText).toContain('〔引用 parts#11〕（节选：这条消息共 3 段，这里只给了一部分，其余没有给出；memory_source 带上这个引用读整条）')
      expect(givenBeforeLine(dialogueText)).toBeUndefined()
    }
    const fourth = await search('写锁')
    expect(givenBeforeLine(fourth.dialogueText)).toBe(givenBeforeNote(['parts#11']))
  })
})

describe('哪些段算给过', () => {
  it('第一次被截的邻居第二次照常给，没被截的整段邻居第二次不再当邻居带', async () => {
    const { search, state, all } = await setup({ sessions: ['n'], source: 'dialogue' })
    const clipped = textOf(all, 'n', 11).slice(0, 200)
    const first = await search('写锁')
    expect(first.dialogueText).toContain(`${clipped}…`)
    expect(first.dialogueText).toContain('短的旁话')
    const second = await search('部署')
    expect(second.dialogueText).toContain('部署 最早一轮')
    expect(second.dialogueText).toContain('部署 最后一轮')
    expect(second.dialogueText).toContain(`${clipped}…`)
    expect(second.dialogueText).not.toContain('短的旁话')
    // 对照：没查过的会话里同一次检索带着这个邻居
    state.handle = { surface: { nodes: [] } }
    expect((await search('部署')).dialogueText).toContain('短的旁话')
  })

  it('收尾降级去掉的段不算给过，第二次照常给', async () => {
    const { search, state } = await setup({ sessions: LADDER, source: 'dialogue', budget: 3000 })
    state.service = { config: { thresholdChars: 3300 } }
    const parts = LADDER.flatMap((_, i) => ladderParts(i))
    const first = await search('写锁')
    expect(first.result.budgetNote).toContain('段其他原话已省略')
    const shown = parts.filter(part => first.dialogueText.includes(part))
    const dropped = parts.filter(part => !first.dialogueText.includes(part))
    expect(shown.length).toBeGreaterThan(0)
    expect(dropped.length).toBeGreaterThan(0)
    const second = await search('写锁')
    for (const part of shown) expect(second.dialogueText).not.toContain(part)
    expect(dropped.some(part => second.dialogueText.includes(part))).toBe(true)
  })

  it('第一次输出超过已知阈值：不登记，第二次阈值调高到容得下第一次的输出，仍给全文', async () => {
    const { search, state, all } = await setup({ sessions: ['p1'], source: 'dialogue' })
    state.service = { config: { thresholdChars: 300 } }
    const first = await search('写锁')
    expect([...first.text].length).toBeGreaterThan(300)
    expect(first.dialogueText).toContain(textOf(all, 'p1', 11))
    // 阈值调高到容得下第一次的输出：第一次若登记了，这次就会判成给过
    state.service = { config: { thresholdChars: 8192 } }
    expect([...first.text].length).toBeLessThan(8192)
    const second = await search('写锁')
    expect(second.dialogueText).toContain(textOf(all, 'p1', 11))
    expect(givenBeforeLine(second.dialogueText)).toBeUndefined()
  })

  it('阈值读不出：连续两次都给全文、原话段一次都不登记，记忆照旧登记；变成已知后第一次照常给全文，再下一次才换成说明；再变成读不出时照常给全文、不查账本', async () => {
    const lock = record({ id: 'mem_lock', name: '写锁', content: '写锁 记忆正文', scope: 'workspace', workspacePath: '/proj' })
    const { search, state, ledger, all } = await setup({ sessions: ['p1'], records: [lock] })
    const recordSegments = vi.spyOn(ledger, 'recordSegments')
    state.service = { config: { thresholdChars: 'x' } }
    for (let i = 0; i < 2; i++) {
      const { dialogueText } = await search('写锁')
      expect(dialogueText).toContain(textOf(all, 'p1', 11))
      expect(givenBeforeLine(dialogueText)).toBeUndefined()
    }
    expect(recordSegments).not.toHaveBeenCalled()
    expect(ledger.has(state.handle!, lock, Infinity)).toBe(true)
    state.service = { config: { thresholdChars: 8192 } }
    expect((await search('写锁')).dialogueText).toContain(textOf(all, 'p1', 11))
    expect(recordSegments).toHaveBeenCalledTimes(1)
    const fourth = await search('写锁')
    expect(fourth.dialogueText).not.toContain(textOf(all, 'p1', 11))
    expect(givenBeforeLine(fourth.dialogueText)).toBe(givenBeforeNote(['p1#11']))
    // 账本里已有记录，阈值又读不出：照常给全文，不查账本
    const hasSegment = vi.spyOn(ledger, 'hasSegment')
    state.service = { config: { thresholdChars: 'x' } }
    const fifth = await search('写锁')
    expect(fifth.dialogueText).toContain(textOf(all, 'p1', 11))
    expect(givenBeforeLine(fifth.dialogueText)).toBeUndefined()
    expect(hasSegment).not.toHaveBeenCalled()
  })
})

describe('句柄、入口和失败', () => {
  it('只查原话、上下文晚到：第二次认得第一次给过的段；第一次只查原话、第二次两者都查，同样认得', async () => {
    const { search, all } = await setup({ sessions: ['p1'], source: 'dialogue', isContextLate: true })
    await search('写锁')
    expect(givenBeforeLine((await search('写锁')).dialogueText)).toBe(givenBeforeNote(['p1#11']))
    const both = await search('写锁', { source: 'both' }, { searchSource: () => 'both' })
    expect(both.dialogueText).not.toContain(textOf(all, 'p1', 11))
    expect(givenBeforeLine(both.dialogueText)).toBe(givenBeforeNote(['p1#11']))
  })

  it('两者都查给过的，只查原话时也认得', async () => {
    const { search } = await setup({ sessions: ['p1'] })
    await search('写锁')
    expect(givenBeforeLine((await search('写锁', { source: 'dialogue' })).dialogueText)).toBe(givenBeforeNote(['p1#11']))
  })

  it('没有句柄或没有账本：两次都给全文，不报错', async () => {
    for (const opts of [{ isLedgerMissing: true }, {}]) {
      const { search, state, all } = await setup({ sessions: ['p1'], source: 'dialogue', ...opts })
      if (!opts.isLedgerMissing) state.handle = undefined
      for (let i = 0; i < 2; i++) {
        const { dialogueText } = await search('写锁')
        expect(dialogueText).toContain(textOf(all, 'p1', 11))
        expect(givenBeforeLine(dialogueText)).toBeUndefined()
      }
    }
  })

  it('原话检索失败退回只给记忆：账本里原有的原话段还在，没有新增', async () => {
    const lock = record({ id: 'mem_lock', name: '写锁', content: '写锁 记忆正文', scope: 'workspace', workspacePath: '/proj' })
    const { search, state, ledger, all } = await setup({ sessions: ['p1', 'p2'], source: 'dialogue', budget: 300, records: [lock] })
    const first = await search('写锁')
    const [shown, other] = first.dialogueText.includes(LONG('卯')) ? ['p1', 'p2'] : ['p2', 'p1']
    state.isListBroken = true
    const failed = await search('写锁', { source: 'both' }, { searchSource: () => 'both' })
    // 会话清单读不出：原话这一路这次查不了，退回只给记忆
    expect(failed.dialogueText).toBe(DIALOGUE_SESSIONS_UNAVAILABLE)
    expect(failed.result.hits[0]!.id).toBe('mem_lock')
    expect(ledger.hasSegment(state.handle!, segmentOf(all, shown!, 11), Infinity)).toBe(true)
    expect(ledger.hasSegment(state.handle!, segmentOf(all, other!, 11), Infinity)).toBe(false)
  })

  it('压缩成功清空账本后照常给全文', async () => {
    const { search, state, ledger, all } = await setup({ sessions: ['p1'], source: 'dialogue' })
    await search('写锁')
    expect((await search('写锁')).dialogueText).not.toContain(textOf(all, 'p1', 11))
    ledger.clear(state.handle!)
    expect((await search('写锁')).dialogueText).toContain(textOf(all, 'p1', 11))
  })

  it('输出预算裁掉的原话段不登记，只登记最终给出的段', async () => {
    const { search, state, ledger } = await setup({ sessions: LADDER, source: 'dialogue', budget: 3000 })
    state.service = { config: { thresholdChars: 8192 } }
    const base = await search('写锁')
    state.handle = { surface: { nodes: [] } }
    state.service = { config: { thresholdChars: 3300 } }
    const final = await search('写锁')
    const segments = LADDER.flatMap(sessionId => db.segmentsOf(1, sessionId, 11, 11))
    const shown = segments.filter(s => final.dialogueText.includes(s.text))
    const dropped = segments.filter(s => base.dialogueText.includes(s.text) && !shown.includes(s))
    expect(dropped.length).toBeGreaterThan(0)
    expect(shown.length).toBeGreaterThan(0)
    for (const segment of dropped) expect(ledger.hasSegment(state.handle!, segment, Infinity)).toBe(false)
    for (const segment of shown) expect(ledger.hasSegment(state.handle!, segment, Infinity)).toBe(true)
  })
})

describe('和补读为空的说明并存', () => {
  /** 已从索引取到命中，补读正文前移出指定会话。 */
  function removeBeforeRead(sessionId: string) {
    const prepare = DatabaseSync.prototype.prepare
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.includes('seq >= ? AND seq <= ? ORDER BY seq, segment')) {
        spy.mockRestore()
        db.removeSession(sessionId)
      }
      return prepare.call(this, sql)
    })
  }

  it('命中全部给过、没有窗口，同时补读为空：两句都出，不出没有找到', async () => {
    const { search, deps, noReview } = await setup({ sessions: ['b', 'd'], source: 'dialogue' })
    await search('限流 阈值')
    await noReview.mark('cur', 1000)
    useVectorClock(SOURCE_TIME)
    vi.stubGlobal('fetch', equalEmbeddings)
    const vectors = new VectorLayer(dir, async () => undefined)
    try {
      vectors.configure({ enabled: true, baseUrl: 'https://embed.test', model: 'test' })
      await new VectorBackfill(deps.store, vectors, { store: db, noReview, isEnabled: () => true }).advance()
      removeBeforeRead('b')
      const { dialogueText } = await search('写锁 部署', {}, { vectors })
      expect(dialogueText).toContain(DIALOGUE_REREAD_EMPTY_NOTE)
      expect(givenBeforeLine(dialogueText)).toBe(givenBeforeNote(['d#11']))
      expect(dialogueText).not.toContain(`<${DIALOGUE_QUOTE_TAG}>`)
      expect(dialogueText).not.toContain(DIALOGUE_NO_HIT)
    } finally {
      vectors.close()
      vi.unstubAllGlobals()
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  })

  it('附原话里唯一的段是给过的、同时补读为空：出补读那句', async () => {
    const memory = anchored('b', [10, 11], { id: 'mem_deploy', name: '写锁和部署目录', content: '写锁 部署目录的约定' })
    const { search, all } = await setup({ sessions: ['a', 'b'], quotes: true, records: [memory] })
    const first = await search('写锁')
    expect(first.result.hits[0]!.quote).toContain(textOf(all, 'b', 11))
    removeBeforeRead('a')
    const second = await search('写锁')
    expect(second.result.hits[0]!.quote).toContain(GIVEN_BEFORE_NOTE)
    expect(second.dialogueText).toContain(DIALOGUE_REREAD_EMPTY_NOTE)
    expect(second.dialogueText).not.toContain(DIALOGUE_NO_HIT)
  })
})
