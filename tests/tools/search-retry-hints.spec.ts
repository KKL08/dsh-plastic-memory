import { afterAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import type { SearchSource } from '../../src/contract-codes.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { SessionLog } from '../../src/session-log.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { FileTable } from '../../src/storage/file-table.ts'
import { layerOf, STATE_CHANGE_VERSION } from '../../src/storage/history.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { GLOBAL_DIR, HISTORY_DIR } from '../../src/storage/paths.ts'
import type { RecallStats } from '../../src/storage/schema.ts'
import { MemoryStore } from '../../src/store.ts'
import { CALL_CAP_NEUTRAL_TOOLS, DIALOGUE_CALL_LIMIT, DialogueCallCap } from '../../src/tools/dialogue-call-cap.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { DIALOGUE_PATH_BUDGET_MS } from '../../src/tools/dialogue-search.ts'
import { createSearchTool } from '../../src/tools/search-tool.ts'
import { executeSearch, renderSearchResult, type SearchArgs, type SearchContext, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { fakeExec, sessionOf } from '../helpers/exec.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { record } from '../helpers/record.ts'
import { event, user } from '../helpers/source-host.ts'
import { breakTopicIndex, writeTopicIndex } from '../helpers/topic-fixture.ts'
import { keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

// memory_search 讲「接下来怎么搜」的每一句（结果里的提示和报错），在它出现的情形下照做都走得通。
// 走真实的 executeSearch：对话记录库、追库、文件里的记忆都是真的，只在宿主边界（会话日志、会话清单、裁剪服务、时钟）替身。
// 两句话读起来有没有打架要靠人看下面的登记表和情形表，这里只保证每句单独照做的结果。

const LOG = { info() {}, warn() {}, error() {}, debug() {} }
const T0 = 1_700_000_000_000
const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
const Q = '写锁'
/** 四个词只有第一个对得上：记忆和原话都判命中弱。 */
const WEAK = '写锁 量子 香蕉 火箭'

// —— 夹具：对话库和记忆目录按内容各建一次、只读共用；会话状态（给过的全文、连搜计数）每次新建 ——

const cleanups: Array<() => Promise<void> | void> = []
afterAll(async () => { for (const undo of cleanups.reverse()) await undo() })
const tempDir = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'search-retry-hints-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}
/** 同一个名字只建一次。 */
function shared<K extends string, V>(build: Record<K, () => Promise<V>>): (name: K) => Promise<V> {
  const built = new Map<K, Promise<V>>()
  return name => {
    if (!built.has(name)) built.set(name, build[name]())
    return built.get(name)!
  }
}

const logOf = (texts: string[]): SessionLog => ({
  header: { id: 'past', isSeeded: false }, inheritedEventCount: 0,
  events: texts.flatMap((text, i) => [event(10 * (i + 1), 'turn/start'), user(10 * (i + 1) + 1, text)]),
})
const FILL = '甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉'
const place = (i: number, length: number) => `【第${i + 1}处】写锁${i % 3 === 0 ? ' 互斥' : ''} ${FILL[i % FILL.length]!.repeat(length)}`

async function library(texts: string[]) {
  const dir = await tempDir()
  const db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG })
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const log = logOf(texts)
  const host = {
    readSessionLog: async (id: string) => id === 'past' ? log : null,
    sessionTitleOf: async () => '以前的会话',
    archivedSessionIds: async () => null,
    listSessions: async () => [{ id: 'past', cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }],
    contextOf: async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } }),
  }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({
    keywordDir: dir, store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000,
  })
  cleanups.push(() => catchup.stop())
  await catchup.advance(60_000)
  return { host, tokenizer, dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true } }
}
const libraryOf = shared({
  // 四十四条消息各一段：一次给不完
  many: () => library(Array.from({ length: 44 }, (_, i) => place(i, 300))),
  // 一条消息九段：没有整条没列出的，只有因字数省掉的段
  long: () => library([Array.from({ length: 9 }, (_, i) => place(i, 900)).join('\n\n')]),
})

const mem = (id: string, partial: Partial<MemoryRecord> = {}) =>
  record({ id, name: `${id} 名称`, summary: `${id} 摘要`, createdAt: T0, updatedAt: T0, lastConfirmedAt: T0, ...partial })
/** n 条命中「写锁」的短记忆，每三条里有一条还含「互斥」。 */
const small = (n: number) => Array.from({ length: n }, (_, i) => mem(`mem_${String(i).padStart(2, '0')}`, { content: `写锁${i % 3 === 0 ? ' 互斥' : ''} 第 ${i} 条`, lastConfirmedAt: T0 - i }))

async function shelf(records: MemoryRecord[], arrange?: (dir: string, store: MemoryStore) => Promise<void>) {
  const root = await tempDir()
  const stats = new InMemoryBatchKvTable<RecallStats>()
  const store = new MemoryStore(new FileTable({ root, stats, log: LOG, now: () => T0 }), LOG, stats)
  for (const r of records) await store.create(r)
  await arrange?.(join(root, GLOBAL_DIR), store)
  return { store, contentOf: new Map(records.map(r => [r.id, r.content])) }
}
/** 给一条记忆写历史版本；broken 是目录里一个读不出来的版本文件。 */
async function addVersions(dir: string, store: MemoryStore, id: string, versionIds: string[], opts: { hasBroken?: boolean; reason?: string } = {}) {
  const found = (await store.locate(id, { kind: 'global' }))!
  for (const [i, versionId] of versionIds.entries()) {
    await store.history.write(layerOf(found), { versionId, record: mem(id, { content: `写法 ${versionId}` }), extras: {}, startedAt: T0 + i, endedAt: T0 + i + 1, kind: STATE_CHANGE_VERSION, writes: [{ op: 'update', at: T0 + i + 1, reason: opts.reason ?? '改了写法' }] })
  }
  if (opts.hasBroken) {
    await mkdir(join(dir, HISTORY_DIR, id), { recursive: true })
    await writeFile(join(dir, HISTORY_DIR, id, 'broken.md'), '不是版本文件')
  }
}
const shelfOf = shared({
  none: () => shelf([]),
  three: () => shelf(small(3)),
  fourteen: () => shelf(small(14)),
  // 两条一千七百字：上限 3,000 字时只放得下一条全文加一条节选
  big: () => shelf(Array.from({ length: 2 }, (_, i) => mem(`mem_big${i}`, { content: `写锁 互斥 ${FILL[i]!.repeat(1700)}`, lastConfirmedAt: T0 - i }))),
  // 二十条三百字：上限 3,000 字时只给头行也列不完
  lengthy: () => shelf(Array.from({ length: 20 }, (_, i) => mem(`mem_${String(i).padStart(2, '0')}`, { summary: `${FILL[i]!.repeat(150)}`, content: `写锁 ${FILL[i]!.repeat(300)}`, lastConfirmedAt: T0 - i }))),
  // 一条两千五百字：给节选
  excerpt: () => shelf([mem('mem_long', { content: `写锁 互斥 ${'正'.repeat(2500)}` })]),
  // 两词全中的三条，只中一个词的十二条
  mixed: () => shelf([...Array.from({ length: 3 }, (_, i) => mem(`mem_all${i}`, { content: `写锁 香蕉 第 ${i} 条` })), ...small(12)]),
  // 查询只出现在一条记忆的 id 里
  fragment: () => shelf([mem('mem_k7q2a1', { name: '部署', summary: '部署', content: '发版前先跑构建' }), ...small(3)]),
  history: () => shelf(['mem_kept', 'mem_plain', 'mem_partial', 'mem_lost', 'mem_talky'].map(id => mem(id, { content: `${id} 正文` })), async (dir, store) => {
    await writeTopicIndex(dir, [{ name: '锁', members: ['mem_kept', 'mem_plain'] }])
    await addVersions(dir, store, 'mem_kept', ['v1', 'v2', 'v3'])
    await addVersions(dir, store, 'mem_partial', ['v1'], { hasBroken: true })
    await addVersions(dir, store, 'mem_talky', ['v1', 'v2', 'v3', 'v4'], { reason: '因'.repeat(1000) })
    await addVersions(dir, store, 'mem_lost', [], { hasBroken: true })
  }),
  topics: () => shelf(small(14), dir => writeTopicIndex(dir, [{ name: '锁', members: small(14).map(r => r.id) }])),
  // 命中「写锁」的记忆、一个主题、一条有历史的记忆都有
  stocked: () => shelf([...small(3), mem('mem_kept', { content: 'mem_kept 正文' })], async (dir, store) => {
    await writeTopicIndex(dir, [{ name: '锁', members: ['mem_00', 'mem_01'] }])
    await addVersions(dir, store, 'mem_kept', ['v1', 'v2'])
  }),
  unreadableTopics: () => shelf(small(3), dir => breakTopicIndex(dir)),
})

interface WorldOptions {
  /** 设置里的检索来源，缺省两路都查。 */
  setting?: SearchSource
  library?: Parameters<typeof libraryOf>[0]
  shelf?: Parameters<typeof shelfOf>[0]
  /** 检索输出上限；不写按默认。 */
  chars?: number
  /** 宿主裁剪阈值读不出。 */
  isThresholdUnreadable?: boolean
  /** 对话库用不了。 */
  isLibraryBroken?: boolean
  /** 会话没见过清零事件：不计连搜次数。 */
  isUncounted?: boolean
  hasNoWorkspace?: boolean
}
type Outcome = Awaited<ReturnType<World['search']>>
type World = Awaited<ReturnType<typeof world>>

async function world(o: WorldOptions = {}) {
  const { host, tokenizer, dialogue } = await libraryOf(o.library ?? 'many')
  const { store, contentOf } = await shelfOf(o.shelf ?? 'fourteen')
  const session = {}
  const cap = new DialogueCallCap()
  if (!o.isUncounted) cap.observe(session, { type: 'turn/start' })
  const clock = { now: 1000 }
  const state = { isSlow: false }
  const handle = {}
  const deps: SearchToolDeps = {
    store, registry, now: () => clock.now, callCap: cap, fullTextLedger: new FullTextLedger(),
    host: {
      sessionOf,
      contextOf: async () => ({ workspacePath: o.hasNoWorkspace ? undefined : '/proj', session: { id: 'cur', lastSeq: 0, handle } }),
      toolResultPrunerOf: () => ({ config: o.isThresholdUnreadable ? {} : { thresholdChars: 8192 } }),
    },
    searchSource: () => o.setting ?? 'both', memoryQuotes: () => false,
    ...(o.chars === undefined ? {} : { outputBudget: () => o.chars! }),
    dialogue: {
      ...dialogue, host,
      ...(o.isLibraryBroken ? { catchup: { beforeSearch: async () => ({ kind: 'unavailable' as const, isBusy: false }), isOutOfScope: () => false } } : {}),
      // 慢的那次：时钟走过原话一路的时限，不真等
      tokenizer: async () => {
        if (state.isSlow) clock.now += DIALOGUE_PATH_BUDGET_MS + 1
        return tokenizer
      },
    },
  }
  const given = new Set<string>()
  const search = async (args: SearchArgs) => {
    const result = await executeSearch(args, fakeExec({ agent: { session } } as never), deps)
    const text = renderSearchResult(result)
    const places = [...new Set(text.match(/第\d+处/g) ?? [])]
    const isRepeated = places.some(p => given.has(p))
    for (const p of places) given.add(p)
    const ids = result.history?.versions.map(v => v.versionId) ?? result.browse?.sections.flatMap(s => s.rows.map(r => r.id)) ?? result.hits.map(h => h.id)
    return { result, text, places, isRepeated, ids }
  }
  return {
    search, state, contentOf,
    useUp: (n: number) => { for (let i = 0; i < n; i++) cap.claim(session) },
    callTool: (name: string) => cap.observe(session, { type: 'tool/call', data: { name } }),
    /** 跑一段程序，里面依次调这几个工具。 */
    runProgram: (...names: string[]) => {
      cap.observe(session, { type: 'tool/call', data: { name: 'run_code' } })
      for (const name of names) cap.observe(session, { type: 'tool/ptc-dispatch-start', data: { name } })
    },
  }
}

// —— 登记表：要模型接着做什么的每一句，和照它做的几条路 ——

/** 照做之后该得到什么。 */
type Gives = (after: Outcome, before: Outcome, w: World) => void
/** 参数收下了。说记忆的句子只看记忆有没有结果，两路都查时原话那边名额用完不算没走通。 */
const isAnswered = (after: Outcome) => expect(after.result.noteCode).not.toBe('invalid-args')
/** 给出原话。 */
const passages: Gives = after => { isAnswered(after); expect(after.text).not.toContain(LIMIT); expect(after.places.length).toBeGreaterThan(0) }
/** 查了原话：给出正文，或搜到的本会话都给过、列出引用。 */
const searched: Gives = after => { isAnswered(after); expect(after.text).not.toContain(LIMIT); expect(after.text).toMatch(/第\d+处|在本会话里已经给过全文/) }
/** 给出原话，而且都是这个会话里没给过的。 */
const newPassages: Gives = (after, before, w) => { passages(after, before, w); expect(after.isRepeated).toBe(false) }
/** 给出记忆（或版本、主题下的记忆）。 */
const listed: Gives = after => { isAnswered(after); expect(after.ids.length).toBeGreaterThan(0) }
/** 给出的都是上一次没列的。 */
const nextPage: Gives = (after, before) => { isAnswered(after); expect(after.ids.length).toBeGreaterThan(0); expect(after.ids.filter(id => before.ids.includes(id))).toEqual([]) }
/** 排第一的是全文。 */
const fullText: Gives = (after, _before, w) => { isAnswered(after); expect(after.result.hits[0]!.content).toBe(w.contentOf.get(after.result.hits[0]!.id)) }
const oneVersion: Gives = after => { isAnswered(after); expect(after.result.version).toBeDefined() }
/** 记忆或原话有一样就算（设置只查记忆时查到的是记忆）。 */
const something: Gives = after => { isAnswered(after); expect(after.ids.length + after.places.length).toBeGreaterThan(0) }

/** 照做时手上有的东西：这次的参数和结果文字、上一次检索的参数。 */
interface Followed { args: SearchArgs; text: string; earlier: SearchArgs | undefined; w: World }
interface Road { next: (f: Followed) => SearchArgs; gives: Gives }
interface Saying {
  /** 原文，变量处写「…」；扫源码时逐句比对。 */
  text: string
  /** 结果里认这句话用的写法，缺省按 text；同一句话出现在几处时用它分开。 */
  seen?: RegExp
  roads: Record<string, Road>
}

const without = (args: SearchArgs, ...keys: Array<keyof SearchArgs>): SearchArgs => Object.fromEntries(Object.entries(args).filter(([key]) => !keys.includes(key as keyof SearchArgs)))
/** 结果里给的下一页起点。 */
const nextOffset = (text: string) => Number(/下一页用 offset: (\d+)/.exec(text)![1])
const firstId = (text: string) => /^(?:- )?\[([^\]]+)\]/m.exec(text)![1]!
const go = (next: (f: Followed) => SearchArgs, gives: Gives): Road => ({ next, gives })
const to = (args: SearchArgs, gives: Gives): Road => ({ next: () => args, gives })
/** 先做别的（use），再搜原话。 */
const afterUsing = (use: (w: World) => void, gives: Gives): Road => ({ next: ({ args, w }) => { use(w); return { ...args, query: Q, source: 'dialogue' } }, gives })
const stillOut: Gives = after => expect(after.text).toBe(LIMIT)
const WEAK_WORDS = '命中弱，可以换同义词、换成另一种语言的写法、减少词数或换个角度再搜一次。'
const weakRoads = (gives: Gives): Record<string, Road> => ({
  换个词: go(({ args }) => ({ ...args, query: '互斥' }), gives),
  减少词数: go(({ args }) => ({ ...args, query: args.query!.split(' ')[0]! }), gives),
})
const REST = '原话不翻页，请去掉 offset 再搜：上次结果写着会接着给的，原样带上 query；没写的，换更具体的关键词。翻记忆的话，source 传 memory。'
const LIMIT = '原话的连续检索次数已用完，请根据已有结果回答；查记忆不受限，source 传 memory。要再搜原话，先用一次别的工具；memory_search、memory_source 不算，run_code 里要用到别的工具才算。'
const kept = (args: SearchArgs): SearchArgs => ({ id: 'mem_kept', ...args })

const SAYINGS = {
  // 结果里的提示
  more: { text: '另有 … 条命中没有列出；要看后面的，原样带上 query…不带 offset 再搜一次，会接着给。', roads: { 原样再搜: go(({ args }) => without(args, 'offset'), newPassages) } },
  moreCut: { text: '省略的原话，原样带上 query…不带 offset 再搜一次，会接着给。', roads: { 原样再搜: go(({ args }) => without(args, 'offset'), newPassages) } },
  weakDialogue: { text: WEAK_WORDS, seen: /这次给出的是含部分关键词的消息，[^\n]*命中弱/, roads: weakRoads(searched) },
  // 退回只查记忆时来源不换，再搜可能又查得了原话
  weakMemory: { text: WEAK_WORDS, seen: /没有记忆[^\n]*命中弱/, roads: weakRoads(something) },
  slow: { text: '过往对话的原话这次没在时限内查完，只查了记忆；需要原话时可以再搜一次。', roads: { 再搜一次: go(({ args }) => args, passages) } },
  limit: {
    text: LIMIT,
    roads: {
      改查记忆: go(({ args }) => ({ ...args, source: 'memory' }), listed),
      先用一次别的工具: afterUsing(w => w.callTool('read'), passages),
      '在 run_code 里用别的工具': afterUsing(w => w.runProgram('read'), passages),
      '在 run_code 里只查记忆': afterUsing(w => w.runProgram('memory_search', 'memory_source'), stillOut),
      // 点了名的几个单独用不算：用过之后照旧拿不到
      ...Object.fromEntries([...CALL_CAP_NEUTRAL_TOOLS].map(name => [`只用了 ${name}`, afterUsing(w => w.callTool(name), stillOut)])),
    },
  },
  page: {
    text: '下一页用 offset: …，想缩小范围可以换更具体的关键词。',
    roads: {
      // 同一行后面写了翻页要换来源的，一起照做
      翻到下一页: go(({ args, text }) => ({ ...args, offset: nextOffset(text), ...(text.includes('翻页时 source 传 memory。') ? { source: 'memory' } : {}) }), nextPage),
      换更具体的关键词: go(({ args }) => ({ ...args, query: '写锁 互斥' }), something),
    },
  },
  pageMemory: { text: '翻页时 source 传 memory。', roads: { 翻到下一页: go(({ args, text }) => ({ ...args, offset: nextOffset(text), source: 'memory' }), nextPage) } },
  pageOnlyMemory: { text: '翻页只翻记忆条目，其他原话只在不带 offset 时给出。', roads: { 去掉起点: go(({ args }) => without(args, 'offset'), passages) } },
  pageTopic: { text: '下一页用 offset: …。', seen: /共 \d+ 条，这次列出第[^\n]*下一页用 offset: \d+。/, roads: { 翻到下一页: go(({ args, text }) => ({ ...args, offset: nextOffset(text) }), nextPage) } },
  pageHistory: { text: '下一页用 offset: …。', seen: /版（新的在前），下一页用 offset: \d+。/, roads: { 翻到下一页: go(({ args, text }) => ({ ...args, offset: nextOffset(text) }), nextPage) } },
  matchAny: { text: '改用 match: "any" 可以看部分命中的结果。', roads: { 改成任一命中: go(({ args }) => ({ ...args, match: 'any' }), listed) } },
  matchAll: { text: '用 match: "all" 可以只看同时含全部关键词的记忆。', roads: { 改成全部命中: go(({ args }) => ({ ...args, match: 'all' }), listed) } },
  excerpt: { text: '要全文，query 填它的 id、source 传 memory，或读头行末尾路径指向的文件。', roads: { 取全文: go(({ args, text }) => ({ ...args, query: firstId(text), source: 'memory' }), fullText) } },
  shortened: { text: '要某条的全文，query 填它的 id、source 传 memory，或读头行末尾的路径。', roads: { 取全文: go(({ args, text }) => ({ ...args, query: firstId(text), source: 'memory' }), fullText) } },
  givenBefore: { text: '本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。', roads: { 取全文: go(({ args, text }) => ({ ...args, query: firstId(text), source: 'memory' }), fullText) } },
  reasons: { text: '… 个版本的原因已省略，要看原因用 id 配 version 读那一版', roads: { 读那一版: go(({ args, text }) => ({ id: args.id!, version: /^版本 (\S+)/m.exec(text)![1]! }), after => expect(after.text).toContain('原因：因因')) } },
  catalog: { text: '当下的主题目录（用 topic 参数传主题名可以列出某个主题下的全部记忆）：', roads: { 列一个主题: go(({ args, text }) => ({ ...without(args, 'query'), topic: /^- 全局「(.+?)」/m.exec(text)![1]! }), listed) } },
  noTopicIndex: { text: '可以改用关键词检索。', roads: { 改用关键词: to({ query: Q }, listed) } },
  noWorkspace: { text: '当前会话没有工作目录，无法限定项目范围；查全局记忆请用 scope: "global"。', roads: { 查全局: go(({ args }) => ({ ...args, scope: 'global' }), listed) } },

  // 参数报错
  dialogueOffset: {
    text: REST,
    roads: {
      '上次写着会接着给：去掉起点、原样再搜': go(({ args, earlier }) => ({ ...without(args, 'offset'), query: earlier!.query! }), newPassages),
      '上次没写：去掉起点、换更具体的关键词': go(({ args }) => ({ ...without(args, 'offset'), query: '写锁 互斥' }), passages),
      翻记忆: go(({ args }) => ({ ...args, source: 'memory' }), listed),
    },
  },
  noQuery: {
    text: '请填写 query、非空 types 或 topic，或用 id 配 history: true 或 version 查历史。接着上次的结果再搜，也要原样带上 query。',
    roads: {
      '填 query': go(({ args }) => ({ ...args, query: Q }), something),
      '填 types': go(({ args }) => ({ ...args, types: ['knowledge'] }), listed),
      '填 topic': go(({ args }) => ({ ...args, topic: '锁' }), listed),
      列历史: go(({ args }) => kept({ ...args, history: true }), listed),
      读一版: go(({ args }) => kept({ ...args, version: 'v1' }), oneVersion),
      接着上次再搜: go(({ args, earlier }) => ({ ...args, query: earlier!.query! }), newPassages),
    },
  },
  noDialogueQuery: {
    text: '搜原话要在 query 里给关键词，接着上次的结果再搜也要原样带上；只按类型列记忆，source 传 memory。',
    roads: {
      '填 query': go(({ args }) => ({ ...args, query: Q }), passages),
      接着上次再搜: go(({ args, earlier }) => ({ ...args, query: earlier!.query! }), newPassages),
      按类型列记忆: go(({ args }) => ({ ...args, types: ['knowledge'], source: 'memory' }), listed),
    },
  },
  conditionNoQuery: { text: '… 要配 query 用，请在 query 里填关键词。', roads: { '填 query': go(({ args }) => ({ ...args, query: Q }), passages) } },
  topicSource: { text: 'topic 只查记忆，source 请设为 memory 或不传。', roads: { '设为 memory': go(({ args }) => ({ ...args, source: 'memory' }), listed), 不传: go(({ args }) => without(args, 'source'), listed) } },
  topicBlank: { text: '请在 topic 中填写主题名。', roads: { 填主题名: to({ topic: '锁' }, listed) } },
  badLimit: { text: 'limit 请填写正整数，最大 …。', roads: { 填正整数: go(({ args }) => ({ ...args, limit: 50 }), listed) } },
  badOffset: { text: 'offset 请填写不小于 0 的整数。', roads: { '填 0': go(({ args }) => ({ ...args, offset: 0 }), something) } },

  // 按 id 查历史
  idBlank: { text: '请在 id 中填写记忆 id。', roads: { '填 id': to(kept({ history: true }), listed) } },
  historyOrVersion: { text: 'history 和 version 对应两种操作，请选择 history: true 列历史，或 version 读一版。', roads: { 列历史: go(({ args }) => without(args, 'version'), listed), 读一版: go(({ args }) => without(args, 'history'), oneVersion) } },
  historyNoId: { text: '使用 history: true 时请同时填写 id。', roads: { '填 id': go(({ args }) => kept(args), listed) } },
  versionNoId: { text: '使用 version 时请同时填写 id。', roads: { '填 id': go(({ args }) => kept(args), oneVersion) } },
  badVersion: { text: 'version 请填写列历史（history: true）返回的版本标识，由 ASCII 字母、数字或连字符组成，不含 .md 后缀。', roads: { 去掉后缀: go(({ args }) => ({ ...args, version: args.version!.replace('.md', '') }), oneVersion) } },
  idAndQuery: { text: 'id 和 query 对应历史与当前内容两种查询，请选择其中一种。', roads: { 查历史: go(({ args }) => without(args, 'query'), listed), 查当前内容: to({ query: 'mem_kept' }, fullText) } },
  idAndTypes: { text: 'id 已指定记忆，请去掉 types 后查询历史。', roads: { '去掉 types': go(({ args }) => without(args, 'types'), listed) } },
  idAndTopic: { text: 'id 和 topic 对应历史与按主题浏览两种查询，请选择其中一种。', roads: { 查历史: go(({ args }) => without(args, 'topic'), listed), 按主题浏览: go(({ args }) => without(args, 'id', 'history'), listed) } },
  idAndMatch: { text: 'id 已指定记忆，请去掉 match 后查询历史。', roads: { '去掉 match': go(({ args }) => without(args, 'match'), listed) } },
  idAndCondition: { text: '按 id 查历史时，请去掉 …。', roads: { 去掉条件: go(({ args }) => without(args, 'after', 'role'), listed) } },
  idAndSource: { text: '按 id 查历史时，source 请设为 memory 或不传。', roads: { '设为 memory': go(({ args }) => ({ ...args, source: 'memory' }), listed), 不传: go(({ args }) => without(args, 'source'), listed) } },
  versionLimit: { text: 'version 每次读取一版全文，请去掉 limit；limit 用于 history 列表。', roads: { '去掉 limit': go(({ args }) => without(args, 'limit'), oneVersion) } },
  versionOffset: { text: 'version 每次读取一版全文，请去掉 offset；offset 用于 history 列表翻页。', roads: { '去掉 offset': go(({ args }) => without(args, 'offset'), oneVersion), 翻历史列表: go(({ args }) => ({ ...without(args, 'version'), history: true }), listed) } },
  idAlone: { text: '给 id 后，列历史请配 history: true，读一版请配 version；要这条当前的内容，请把 id 填进 query。', roads: { 列历史: go(({ args }) => ({ ...args, history: true }), listed), 读一版: go(({ args }) => ({ ...args, version: 'v1' }), oneVersion), 查当前内容: go(({ args }) => ({ query: args.id! }), fullText) } },
  notFound: { text: '当前范围内找不到可读的这条记忆，请核对 id 和 scope；最近删除里的记忆可先恢复再查历史。', roads: { '换对的 id': go(({ args }) => ({ ...args, id: 'mem_kept' }), listed) } },
  partialHistory: { text: '可以用其中的版本标识配 version 读一版；需要完整历史时，可以请用户检查记忆目录。', roads: { 读一版: go(({ args, text }) => ({ id: args.id!, version: /^版本 (\S+)/m.exec(text)![1]! }), oneVersion) } },
  lostHistory: { text: '需要时可以请用户检查记忆目录；要读当前内容，把 id 填进 query。', roads: { 查当前内容: go(({ args }) => ({ query: args.id! }), fullText) } },
  noHistory: { text: '这条记忆没有历史版本；要读当前内容，请把 id 填进 query。', roads: { 查当前内容: go(({ args }) => ({ query: args.id! }), fullText) } },
  brokenVersion: { text: '可以用 id 配 history: true 看其他版本，或把 id 填进 query 读当前内容。', roads: { 看其他版本: go(({ args }) => ({ id: args.id!, history: true }), listed), 查当前内容: go(({ args }) => ({ query: args.id! }), fullText) } },
  noVersion: { text: '可以用 id 配 history: true 列出现有的版本。', roads: { 列历史: go(({ args }) => ({ id: args.id!, history: true }), listed) } },
  maybeVersion: { text: '可以用 id 配 history: true 看目前读得到的版本。', roads: { 列历史: go(({ args }) => ({ id: args.id!, history: true }), listed) } },
} satisfies Record<string, Saying>
type SayingName = keyof typeof SAYINGS
const sayingOf = (name: SayingName): Saying => SAYINGS[name]
const roadsOf = (name: SayingName) => Object.keys(sayingOf(name).roads)

/** 登记的原文变成在结果里找它的写法。 */
const seenIn = (text: string, saying: Saying) =>
  (saying.seen ?? new RegExp(saying.text.split('…').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^\\n]+?'))).test(text)

// —— 情形表：每个情形搜一次，写着结果里该有登记表的哪几句 ——

interface Scene extends WorldOptions {
  name: string
  /** 前面先搜过的几次。 */
  earlier?: SearchArgs[]
  /** 这次之前连搜已经用掉几个名额（earlier 之外）。 */
  used?: number
  /** 这次原话一路超时。 */
  isSlow?: boolean
  args: SearchArgs
  says: SayingName[]
  /** 只走一句的其中几条路（其余的在这个情形下不成立）；没写的全走。 */
  only?: Partial<Record<SayingName, string[]>>
  /** 已知走不通的几条路和原因。照样走一遍，确认还走不通：修好了这里会红，把它删掉。 */
  stuck?: Partial<Record<SayingName, Record<string, string>>>
}
const SOURCE_BLOCKS = 'topic 和按 id 查历史只收 source: memory，原来的来源没去掉；下一句报错会指明'
const OUT_OF_CALLS = '来源没换，去搜原话，名额正好用完；用完那句会指去查记忆'

/** 来源的四种给法。 */
const SOURCES = {
  两路都查: {},
  只查原话: { source: 'dialogue' },
  '设置只查原话、不传来源': { setting: 'dialogue' },
  '设置只查记忆、传只查原话': { setting: 'memory', source: 'dialogue' },
} as const satisfies Record<string, { setting?: SearchSource; source?: SearchSource }>
type SourceName = keyof typeof SOURCES
/** 每种来源下命中强、命中弱各该有哪几句。 */
type Row = Record<SourceName, [strong: SayingName[], weak: SayingName[]]>
const FALLBACK: Row[SourceName] = [['page', 'pageMemory'], ['page', 'pageMemory', 'weakMemory']]
const both = (says: Row[SourceName]) => ({ 只查原话: says, '设置只查原话、不传来源': says })
const CONDITIONS: Array<{ name: string; row: Row; stuckOf?: (isWeak: boolean, source?: SearchSource, setting?: SearchSource) => Scene['stuck'] } & Omit<Scene, 'args' | 'says' | 'name' | 'only' | 'stuck'>> = [
  { name: '还能接着给', row: { 两路都查: [['page', 'more'], ['page', 'more', 'weakMemory', 'weakDialogue']], ...both([['more'], ['more', 'weakDialogue']]), '设置只查记忆、传只查原话': FALLBACK } },
  { name: '会话不计次数', isUncounted: true, used: 9, row: { 两路都查: [['page', 'more'], ['page', 'more', 'weakMemory', 'weakDialogue']], ...both([['more'], ['more', 'weakDialogue']]), '设置只查记忆、传只查原话': FALLBACK } },
  { name: '宿主阈值读不出', isThresholdUnreadable: true, row: { 两路都查: [['page'], ['page', 'weakMemory', 'weakDialogue']], ...both([[], ['weakDialogue']]), '设置只查记忆、传只查原话': FALLBACK } },
  // 记忆占满，两路都查时一段原话都没给出
  { name: '上限 3,000 字', chars: 3000, shelf: 'big', row: { 两路都查: [['excerpt', 'shortened'], ['excerpt', 'shortened', 'weakMemory']], ...both([['more'], ['more', 'weakDialogue']]), '设置只查记忆、传只查原话': [['excerpt', 'shortened'], ['excerpt', 'shortened', 'weakMemory']] } },
  { name: '长消息只放下前几段', library: 'long', chars: 4000, shelf: 'three', row: { 两路都查: [['moreCut'], ['moreCut', 'weakMemory', 'weakDialogue']], ...both([['moreCut'], ['moreCut', 'weakDialogue']]), '设置只查记忆、传只查原话': [[], ['weakMemory']] } },
  { name: '还剩两个名额', used: DIALOGUE_CALL_LIMIT - 3, row: { 两路都查: [['page', 'more'], ['page', 'more', 'weakMemory', 'weakDialogue']], ...both([['more'], ['more', 'weakDialogue']]), '设置只查记忆、传只查原话': FALLBACK } },
  // 剩的名额不到两个：不再劝人搜原话。同一步里发的两条是一条跑完再跑下一条，只剩一个时可能马上被另一条用掉
  { name: '还剩一个名额', used: DIALOGUE_CALL_LIMIT - 2, row: { 两路都查: [['page'], ['page', 'weakMemory']], ...both([[], []]), '设置只查记忆、传只查原话': FALLBACK } },
  { name: '最后一个名额', used: DIALOGUE_CALL_LIMIT - 1, row: { 两路都查: [['page'], ['page', 'weakMemory']], ...both([[], []]), '设置只查记忆、传只查原话': FALLBACK } },
  { name: '最后一个名额，长消息只放下前几段', used: DIALOGUE_CALL_LIMIT - 1, library: 'long', chars: 4000, shelf: 'three', row: { 两路都查: [[], ['weakMemory']], ...both([[], []]), '设置只查记忆、传只查原话': [[], ['weakMemory']] } },
  { name: '名额用完', used: DIALOGUE_CALL_LIMIT, row: { 两路都查: [['page', 'limit'], ['page', 'limit', 'weakMemory']], ...both([['limit'], ['limit']]), '设置只查记忆、传只查原话': FALLBACK } },
  { name: '原话超时', isSlow: true, row: { 两路都查: [['page', 'slow'], ['page', 'slow', 'weakMemory']], ...both([['page', 'pageMemory', 'slow'], ['page', 'pageMemory', 'slow', 'weakMemory']]), '设置只查记忆、传只查原话': FALLBACK } },
  {
    name: '最后一个名额，原话超时', isSlow: true, used: DIALOGUE_CALL_LIMIT - 1,
    stuckOf: (isWeak, source, setting) => setting === 'dialogue' || (source === 'dialogue' && setting === undefined)
      ? { page: { 换更具体的关键词: OUT_OF_CALLS }, ...(isWeak ? { weakMemory: { 换个词: OUT_OF_CALLS, 减少词数: OUT_OF_CALLS } } : {}) } : undefined,
    row: { 两路都查: [['page'], ['page', 'weakMemory']], ...both(FALLBACK), '设置只查记忆、传只查原话': FALLBACK },
  },
  { name: '对话库用不了', isLibraryBroken: true, row: { 两路都查: [['page'], ['page', 'weakMemory']], ...both(FALLBACK), '设置只查记忆、传只查原话': FALLBACK } },
]
const MATRIX: Scene[] = CONDITIONS.flatMap(({ name, row, stuckOf, ...condition }) => (Object.keys(SOURCES) as SourceName[]).flatMap(sourceName => row[sourceName].map((says, i): Scene => {
  const { setting, source } = { setting: undefined, source: undefined, ...SOURCES[sourceName] }
  const stuck = stuckOf?.(i === 1, source, setting)
  return {
    ...condition, name: `${name}，${sourceName}，命中${i === 0 ? '强' : '弱'}`, ...(setting === undefined ? {} : { setting }),
    args: { query: i === 0 ? Q : WEAK, ...(source === undefined ? {} : { source }) }, says,
    ...(stuck === undefined ? {} : { stuck }),
  }
})))

const RESUME = '上次写着会接着给：去掉起点、原样再搜'
const NARROW = '上次没写：去掉起点、换更具体的关键词'
/** 前面没搜过时，漏 query 的报错给的几条路。 */
const FRESH = roadsOf('noQuery').filter(road => road !== '接着上次再搜')
/** 前面写了来源时，报错里只收 source: memory 的几条路。 */
const SOURCE_STUCK = { noQuery: { '填 topic': SOURCE_BLOCKS, 列历史: SOURCE_BLOCKS, 读一版: SOURCE_BLOCKS } }
const OTHER_SCENES: Scene[] = [
  { name: '两路都查翻到第二页', args: { query: Q, offset: 10 }, says: ['pageOnlyMemory'] },
  { name: '限了谁说的，还能接着给', args: { query: Q, source: 'dialogue', role: 'user' }, says: ['more'] },
  { name: '限了谁说的，漏了 query', args: { source: 'dialogue', role: 'user' }, says: ['conditionNoQuery'] },
  { name: '主题里的记忆不止一页', shelf: 'topics', args: { topic: '锁' }, says: ['pageTopic'] },
  { name: '主题里按关键词查，不止一页', shelf: 'topics', args: { topic: '锁', query: Q }, says: ['pageTopic'] },
  { name: '历史版本的原因放不下', shelf: 'history', chars: 3000, args: { id: 'mem_talky', history: true }, says: ['reasons'] },
  { name: '历史不止一页', shelf: 'history', args: kept({ history: true, limit: 2 }), says: ['pageHistory'] },
  { name: '全命中搜空', shelf: 'three', args: { query: '写锁 量子', match: 'all', source: 'memory' }, says: ['matchAny'] },
  { name: '有全命中也有部分命中，不止一页', shelf: 'mixed', args: { query: '写锁 香蕉', source: 'memory' }, says: ['page', 'matchAll'] },
  { name: '只有查询的片段字面对得上', shelf: 'fragment', args: { query: 'k7q2', source: 'memory' }, says: ['weakMemory'], only: { weakMemory: ['换个词'] } },
  { name: '一条很长的记忆', shelf: 'excerpt', args: { query: Q }, says: ['more', 'excerpt'] },
  { name: '同一条记忆第二次搜到', shelf: 'three', earlier: [{ query: Q, source: 'memory' }], args: { query: Q, source: 'memory' }, says: ['givenBefore'] },
  { name: '命中弱时附了主题目录', shelf: 'topics', args: { query: WEAK, source: 'memory' }, says: ['weakMemory', 'page', 'catalog'] },
  { name: '命中弱时附了主题目录，没传来源', shelf: 'topics', args: { query: WEAK }, says: ['weakMemory', 'page', 'catalog', 'more', 'weakDialogue'] },
  { name: '命中弱时附了主题目录，传了两路都查', shelf: 'topics', args: { query: WEAK, source: 'both' }, says: ['weakMemory', 'page', 'catalog', 'more', 'weakDialogue'], stuck: { catalog: { 列一个主题: SOURCE_BLOCKS } } },
  { name: '只查原话、超时退回记忆又给节选', shelf: 'excerpt', isSlow: true, args: { query: Q, source: 'dialogue' }, says: ['slow', 'excerpt'] },
  { name: '设置只查原话、超时退回记忆又给节选', setting: 'dialogue', shelf: 'excerpt', isSlow: true, args: { query: Q }, says: ['slow', 'excerpt'] },
  { name: '设置只查原话、改查记忆时给节选', setting: 'dialogue', shelf: 'excerpt', args: { query: Q, source: 'memory' }, says: ['excerpt'] },
  { name: '只查原话、超时退回记忆又因字数缩短', shelf: 'big', chars: 3000, isSlow: true, args: { query: Q, source: 'dialogue' }, says: ['slow', 'excerpt', 'shortened'] },
  { name: '只查原话、超时退回的记忆前面给过全文', shelf: 'three', isSlow: true, earlier: [{ query: Q, source: 'memory' }], args: { query: Q, source: 'dialogue' }, says: ['slow', 'givenBefore'] },
  { name: '主题索引读不出', shelf: 'unreadableTopics', args: { topic: '锁' }, says: ['noTopicIndex'] },
  { name: '没有工作目录却限定项目范围', hasNoWorkspace: true, args: { query: Q, scope: 'workspace', source: 'memory' }, says: ['noWorkspace'] },
  { name: '没有工作目录却限定项目范围查历史', shelf: 'history', hasNoWorkspace: true, args: kept({ history: true, scope: 'workspace' }), says: ['noWorkspace'] },

  // 上一次结果 → 出错的调用 → 照报错做
  { name: '写着会接着给之后，带起点再搜原话', earlier: [{ query: Q, source: 'dialogue' }], args: { query: Q, source: 'dialogue', offset: 8 }, says: ['dialogueOffset'], only: { dialogueOffset: [RESUME, '翻记忆'] } },
  { name: '写着会接着给之后，带起点再搜，设置只查原话', setting: 'dialogue', earlier: [{ query: Q }], args: { query: Q, offset: 8 }, says: ['dialogueOffset'], only: { dialogueOffset: [RESUME, '翻记忆'] } },
  { name: '写着不翻页之后，带起点再搜原话', isThresholdUnreadable: true, earlier: [{ query: Q, source: 'dialogue' }], args: { query: Q, source: 'dialogue', offset: 8 }, says: ['dialogueOffset'], only: { dialogueOffset: [NARROW, '翻记忆'] } },
  { name: '原话超时、退回记忆之后，来源没改就翻页', isLibraryBroken: true, earlier: [{ query: Q, source: 'dialogue' }], args: { query: Q, source: 'dialogue', offset: 10 }, says: ['dialogueOffset'], only: { dialogueOffset: ['翻记忆'] } },
  { name: '什么都没给', shelf: 'stocked', args: {}, says: ['noQuery'], only: { noQuery: FRESH } },
  {
    name: '写着会接着给之后，只给了条数和命中方式', shelf: 'stocked', earlier: [{ query: Q }], args: { limit: 30, match: 'any' }, says: ['noQuery'],
    stuck: { noQuery: { 列历史: '查历史不收 match，原来的没去掉；下一句报错会指明', 读一版: '读一版不收 match 和 limit，原来的没去掉；下一句报错会指明' } },
  },
  { name: '写着会接着给之后，传了两路都查、漏了 query', shelf: 'stocked', earlier: [{ query: Q, source: 'both' }], args: { source: 'both' }, says: ['noQuery'], stuck: SOURCE_STUCK },
  { name: '设置只查记忆、传只查原话，漏了 query', shelf: 'stocked', setting: 'memory', args: { source: 'dialogue' }, says: ['noQuery'], only: { noQuery: FRESH }, stuck: SOURCE_STUCK },
  { name: '写着会接着给之后，只查原话漏了 query', earlier: [{ query: Q, source: 'dialogue' }], args: { source: 'dialogue', limit: 30 }, says: ['noDialogueQuery'] },
  { name: '写着会接着给之后漏了 query，设置只查原话', setting: 'dialogue', earlier: [{ query: Q }], args: { limit: 30, match: 'any' }, says: ['noDialogueQuery'] },
  { name: '只查原话却只给了类型', earlier: [{ query: Q, source: 'dialogue' }], args: { source: 'dialogue', types: ['knowledge'] }, says: ['noDialogueQuery'] },
  { name: '设置只查原话、只给了类型', setting: 'dialogue', earlier: [{ query: Q }], args: { types: ['knowledge'] }, says: ['noDialogueQuery'] },
  { name: '只查原话、query 是空白', earlier: [{ query: Q, source: 'dialogue' }], args: { source: 'dialogue', query: ' ' }, says: ['noDialogueQuery'] },
  { name: '主题配了只查原话', shelf: 'topics', args: { topic: '锁', query: Q, source: 'dialogue' }, says: ['topicSource'] },
  { name: '主题名是空白', shelf: 'topics', args: { topic: ' ' }, says: ['topicBlank'] },
  { name: '条数是 0', args: { query: Q, limit: 0 }, says: ['badLimit'] },
  { name: '起点是负数', args: { query: Q, offset: -1 }, says: ['badOffset'] },
  { name: '只查原话、起点是负数', args: { query: Q, source: 'dialogue', offset: -1 }, says: ['badOffset'] },

  ...([
    [{ id: '', history: true }, 'idBlank'],
    [kept({ history: true, version: 'v1' }), 'historyOrVersion'],
    [{ history: true }, 'historyNoId'],
    [{ version: 'v1' }, 'versionNoId'],
    [kept({ version: 'v1.md' }), 'badVersion'],
    [kept({ history: true, query: Q }), 'idAndQuery'],
    [kept({ history: true, types: ['knowledge'] }), 'idAndTypes'],
    [kept({ history: true, topic: '锁' }), 'idAndTopic'],
    [kept({ history: true, match: 'any' }), 'idAndMatch'],
    [kept({ history: true, after: '7d', role: 'user' }), 'idAndCondition'],
    [kept({ history: true, source: 'dialogue' }), 'idAndSource'],
    [kept({ version: 'v1', limit: 5 }), 'versionLimit'],
    [kept({ version: 'v1', offset: 1 }), 'versionOffset'],
    [kept({}), 'idAlone'],
    [{ id: 'mem_nobody', history: true }, 'notFound'],
    [{ id: 'mem_partial', history: true }, 'partialHistory'],
    [{ id: 'mem_lost', history: true }, 'lostHistory'],
    [{ id: 'mem_plain', history: true }, 'noHistory'],
    [{ id: 'mem_partial', version: 'broken' }, 'brokenVersion'],
    [kept({ version: 'v9' }), 'noVersion'],
    [{ id: 'mem_partial', version: 'v9' }, 'maybeVersion'],
  ] satisfies Array<[SearchArgs, SayingName]>).map(([args, says]): Scene => ({ name: `按 id 查历史 ${JSON.stringify(args)}`, shelf: 'history', args, says: [says] })),
]
const SCENES = [...MATRIX, ...OTHER_SCENES]
const walkedRoads = (scene: Scene, name: SayingName) => scene.only?.[name] ?? roadsOf(name)
const stuckReason = (scene: Scene, name: SayingName, road: string) => scene.stuck?.[name]?.[road]

/** 走到情形里的这一次检索为止；每次都是新的会话状态。 */
async function play(scene: Scene) {
  const w = await world(scene)
  for (const args of scene.earlier ?? []) await w.search(args)
  w.useUp(scene.used ?? 0)
  w.state.isSlow = scene.isSlow ?? false
  const before = await w.search(scene.args)
  w.state.isSlow = false
  return { w, before }
}

describe('结果里要模型接着做的每一句，照做都走得通', () => {
  it.each(SCENES)('$name：只出现该有的几句，除了注明的例外，每条做法都有结果', async scene => {
    const { before } = await play(scene)
    const found = (Object.keys(SAYINGS) as SayingName[]).filter(name => seenIn(before.text, sayingOf(name)))
    expect(found.sort().join('、')).toBe([...scene.says].sort().join('、'))
    for (const name of scene.says) for (const label of walkedRoads(scene, name)) {
      const { w, before } = await play(scene)
      const road = sayingOf(name).roads[label]!
      const args = road.next({ args: scene.args, text: before.text, earlier: scene.earlier?.at(-1), w })
      const after = await w.search(args)
      if (stuckReason(scene, name, label) !== undefined) {
        expect(() => road.gives(after, before, w), `「${label}」走得通了，把这条例外删掉`).toThrow()
        continue
      }
      try {
        road.gives(after, before, w)
      } catch (error) {
        throw new Error(`「${sayingOf(name).text}」照「${label}」做，下一次传 ${JSON.stringify(args)}，没走通`, { cause: error })
      }
    }
  })

  it('登记的每一句、每条做法都至少在一个情形里走通过；例外写的都是情形里真有的', () => {
    const all = (Object.keys(SAYINGS) as SayingName[]).flatMap(name => roadsOf(name).map(road => `${name}：${road}`))
    const walked = new Set(SCENES.flatMap(scene => scene.says.flatMap(name => walkedRoads(scene, name).filter(road => stuckReason(scene, name, road) === undefined).map(road => `${name}：${road}`))))
    expect(all.filter(road => !walked.has(road))).toEqual([])
    const unused = SCENES.flatMap(scene => Object.entries(scene.stuck ?? {}).flatMap(([name, roads]) => Object.keys(roads)
      .filter(road => !scene.says.includes(name as SayingName) || !walkedRoads(scene, name as SayingName).includes(road)).map(road => `${scene.name}：${name}：${road}`)))
    expect(unused).toEqual([])
  })

  it('名额用完那句点了名的，就是单独用过也不清零的那几个工具', () => {
    for (const name of CALL_CAP_NEUTRAL_TOOLS) expect(LIMIT).toContain(name)
  })
})

describe('只查原话时带 offset', () => {
  const REFUSED = { hits: [], noteCode: 'invalid-args', note: SAYINGS.dialogueOffset.text }

  it.each([
    ['传 source: dialogue', {}, { source: 'dialogue' }],
    ['设置只查原话、不传 source', { setting: 'dialogue' }, {}],
  ] as const)('%s：offset 是 0 当作没传，接着给没给过的；大于 0 报错', async (_label, options, args) => {
    const w = await world(options)
    const first = await w.search({ query: Q, ...args })
    expect(first.text).toMatch(/会接着给。$/)
    const again = await w.search({ query: Q, ...args, offset: 0 })
    newPassages(again, first, w)
    expect((await w.search({ query: Q, ...args, offset: 8 })).result).toMatchObject(REFUSED)
  })
})

describe('两路都查，记忆和原话都没列完', () => {
  it('带结果给的 offset 只翻记忆、写明原话怎么拿；不带 offset 原样再搜，原话给的都是没给过的', async () => {
    const w = await world()
    const first = await w.search({ query: Q })
    expect(first.ids).toHaveLength(10)
    const second = await w.search({ query: Q, offset: nextOffset(first.text) })
    nextPage(second, first, w)
    expect(second.ids).toHaveLength(4)
    expect(second.places).toEqual([])
    expect(second.result.moreNote).toBe('共命中 14 条，这次列出第 11–14 条。翻页只翻记忆条目，其他原话只在不带 offset 时给出。')
    newPassages(await w.search({ query: Q }), first, w)
  })
})

describe('原话的连搜名额', () => {
  const LAST = DIALOGUE_CALL_LIMIT - 1
  const NO_PAGING = /^另有 [1-9]\d* 条命中没有列出，原话不翻页。$/

  it('用完后两路都查：末尾写明用完的是原话；照 offset 翻记忆、换词查记忆都有结果', async () => {
    const w = await world()
    w.useUp(DIALOGUE_CALL_LIMIT)
    const first = await w.search({ query: Q })
    expect(first.text.endsWith(`【其他原话】\n${LIMIT}`)).toBe(true)
    nextPage(await w.search({ query: Q, offset: 10 }), first, w)
    listed(await w.search({ query: '互斥', source: 'memory' }), first, w)
  })

  it('用完后查一次记忆，再搜原话仍拿不到；换一个不在例外里的工具用过之后又能搜', async () => {
    const w = await world()
    w.useUp(DIALOGUE_CALL_LIMIT)
    w.callTool('memory_search')
    listed(await w.search({ query: Q, source: 'memory' }), await w.search({ query: Q }), w)
    w.callTool('memory_search')
    expect((await w.search({ query: Q, source: 'dialogue' })).text).toBe(LIMIT)
    w.callTool('read')
    w.callTool('memory_search')
    passages(await w.search({ query: Q, source: 'dialogue' }), await w.search({ query: Q }), w)
  })

  it.each([1, 0])('用掉这次还剩 %i 个名额：没列出的只写条数，命中弱只说明不劝再搜，超时只说这次查不了；剩两个时照旧都写', async left => {
    const [used, usedBefore] = [DIALOGUE_CALL_LIMIT - 1 - left, DIALOGUE_CALL_LIMIT - 3]
    const textAfter = async (used: number, args: SearchArgs, options: WorldOptions = {}, isSlow = false) => {
      const w = await world(options)
      w.useUp(used)
      w.state.isSlow = isSlow
      return (await w.search({ source: 'dialogue', ...args })).text
    }
    const weak = await textAfter(used, { query: WEAK })
    expect(weak.split('\n').at(-1)).toMatch(NO_PAGING)
    expect(weak).toContain('这次给出的是含部分关键词的消息，排第一的对上的查询内容不到一半，以下按相关性排序。\n')
    expect(weak).not.toContain('再搜')
    const weakBefore = await textAfter(usedBefore, { query: WEAK })
    expect(weakBefore).toContain(`以下按相关性排序。${WEAK_WORDS}\n`)
    expect(weakBefore).toMatch(/会接着给。$/)

    const long: WorldOptions = { library: 'long', chars: 4000 }
    const cut = await textAfter(used, { query: Q }, long)
    expect(cut).toMatch(/\d+ 段其他原话已省略。\n/)
    expect(cut).not.toContain('再搜')
    expect(await textAfter(usedBefore, { query: Q }, long)).toContain(`段其他原话已省略。${SAYINGS.moreCut.text.replace('…', '、')}`)

    expect((await textAfter(used, { query: Q }, {}, true)).split('\n')[0]).toBe('过往对话的原话暂时查不了，这次只查了记忆。')
    expect((await textAfter(usedBefore, { query: Q }, {}, true)).split('\n')[0]).toBe(SAYINGS.slow.text)
  })

  it.each([0, 1, 2, 3, 4, 5])('前面用过 %i 次，同一步里一条接一条发两条：照两条结果里搜原话的话各做一次，都不被拦', async used => {
    const w = await world()
    w.useUp(used)
    const pair: Array<{ args: SearchArgs; text: string }> = []
    for (const query of [Q, WEAK]) {
      const args: SearchArgs = { query, source: 'dialogue' }
      pair.push({ args, text: (await w.search(args)).text })
    }
    for (const { args, text } of pair) {
      if (!seenIn(text, SAYINGS.more)) continue
      expect((await w.search(SAYINGS.more.roads.原样再搜.next({ args, text, earlier: undefined, w }))).text).not.toContain(LIMIT)
    }
    // 跑完后至少还剩两个名额的那条才劝：给同一步里的另一条留一个
    expect(pair.map(({ text }) => seenIn(text, SAYINGS.more))).toEqual([used <= 3, used <= 2])
  })

  it('名额剩不到两个时带 offset 翻记忆：只说翻的是记忆，不指去搜原话', async () => {
    const noteAfter = async (used: number) => {
      const w = await world()
      w.useUp(used)
      return (await w.search({ query: Q, offset: 10 })).result.moreNote
    }
    expect(await noteAfter(DIALOGUE_CALL_LIMIT)).toBe('共命中 14 条，这次列出第 11–14 条。翻页只翻记忆条目。')
    expect(await noteAfter(DIALOGUE_CALL_LIMIT - 1)).toBe('共命中 14 条，这次列出第 11–14 条。翻页只翻记忆条目。')
    expect(await noteAfter(DIALOGUE_CALL_LIMIT - 2)).toBe(`共命中 14 条，这次列出第 11–14 条。${SAYINGS.pageOnlyMemory.text}`)
  })

  it('最后一次还没查完时用了别的工具：写说明时名额已经回来，照旧写会接着给', async () => {
    const w = await world()
    w.useUp(LAST)
    const pending = w.search({ query: Q, source: 'dialogue' })
    w.callTool('read')
    expect((await pending).text).toMatch(/会接着给。$/)
  })
})

describe('要搜原话却退回只查记忆', () => {
  const TAIL = SAYINGS.pageMemory.text
  const CASES: Array<[string, WorldOptions, SearchArgs, boolean]> = [
    ['设置只查记忆', { setting: 'memory' }, { source: 'dialogue' }, false],
    ['超时', {}, { source: 'dialogue' }, true],
    ['超时，来源由设置定', { setting: 'dialogue' }, {}, true],
    ['对话库用不了', { isLibraryBroken: true }, { source: 'dialogue' }, false],
  ]

  it.each(CASES)('%s：还有下一页时说明以换来源结尾，照做拿到其余几条；一页列完时没有这句', async (_label, options, args, isSlow) => {
    const w = await world(options)
    w.state.isSlow = isSlow
    const first = await w.search({ query: Q, ...args })
    expect(first.result.moreNote).toBe(`共命中 14 条，这次列出第 1–10 条。下一页用 offset: 10，想缩小范围可以换更具体的关键词。${TAIL}`)
    w.state.isSlow = false
    const second = await w.search({ query: Q, ...args, offset: 10, source: 'memory' })
    nextPage(second, first, w)
    expect(second.ids).toHaveLength(4)
    expect(second.text).not.toContain(TAIL)

    const few = await world({ ...options, shelf: 'three' })
    few.state.isSlow = isSlow
    const all = await few.search({ query: Q, ...args })
    expect(all.ids).toHaveLength(3)
    expect(all.text).not.toContain(TAIL)
  })

  it('因字数把几条移到下一页：重算的翻页说明里也有这句', async () => {
    const w = await world({ setting: 'memory', chars: 3000, shelf: 'lengthy' })
    const { result, ids } = await w.search({ query: Q, source: 'dialogue', limit: 20 })
    expect(ids.length).toBeLessThan(20)
    expect(result.budgetNote).toContain('条移到下一页')
    expect(result.moreNote).toBe(`共命中 20 条，这次列出第 1–${ids.length} 条。下一页用 offset: ${ids.length}，想缩小范围可以换更具体的关键词。${TAIL}`)
  })

  it('没说要搜原话的（两路都查、只查记忆）：翻页说明里没有这句', async () => {
    const w = await world()
    for (const source of ['both', 'memory'] as const) expect((await w.search({ query: Q, source })).text).not.toContain(TAIL)
  })
})

describe('漏了 query', () => {
  it.each([
    ['什么都没给', {}, {}, 'noQuery'],
    ['只给了条数和命中方式', {}, { limit: 30, match: 'any' }, 'noQuery'],
    ['传了只查原话、设置只查记忆，实际查的是记忆', { setting: 'memory' }, { source: 'dialogue', limit: 30 }, 'noQuery'],
    ['传了只查原话', {}, { source: 'dialogue' }, 'noDialogueQuery'],
    ['设置只查原话', { setting: 'dialogue' }, { limit: 30, match: 'any' }, 'noDialogueQuery'],
  ] as const)('%s：参数错误，报错写着该怎么补', async (_label, options, args, name) => {
    expect((await (await world(options)).search(args)).result).toMatchObject({ hits: [], noteCode: 'invalid-args', note: SAYINGS[name].text })
  })

  it.each([
    ['传了只查原话', {}, { source: 'dialogue' }],
    ['设置只查原话', { setting: 'dialogue' }, {}],
  ] as const)('%s、只给了 types：说明搜原话要给关键词，列记忆换来源', async (_label, options, args) => {
    expect((await (await world(options)).search({ ...args, types: ['knowledge'] })).text).toBe(SAYINGS.noDialogueQuery.text)
  })
})

it('节选说明写的取全文方法和工具说明一样：query 填 id、source 传 memory', async () => {
  const { text } = await (await world({ shelf: 'excerpt' })).search({ query: Q, source: 'memory' })
  expect(text).toContain('（有命中词时取它附近）。要全文，query 填它的 id、source 传 memory，或读头行末尾路径指向的文件。整条 update')
  expect(text).not.toContain('按 id 查')
})

// —— 源码里的句子都登记过 ——

const SOURCES_SCANNED = ['tools/search.ts', 'tools/search-budget.ts', 'tools/search-tool.ts', 'tool-defs/search.ts', 'tools/search-history.ts', 'tools/dialogue-search.ts', 'tools/memory-quotes.ts', 'search/dialogue-format.ts', 'search/search-conditions.ts']
/** 讲接下来怎么做的句子里常见的词。 */
const GUIDING = /再搜|接着搜|继续搜|检索一次|重新|重试|source:|match:|填记忆 id|offset|翻页|接着给|换|再查|重搜|query 填|source 传|填进 query|请|改用|可以|配 (?:history|version)|次数/
/** 含上面这些词、但不在结果里要模型接着调 memory_search 的句子。 */
const STATEMENTS = [
  // 工具说明和参数说明：一直在，说的做法和结果里的句子一致
  '- 关键词：query 填关键词，按相关性返回。',
  '- 取一条的当前全文：query 填它的 id，source 传 memory。',
  '- 看历史：id 配 history: true 列出版本，id 配 version 读某一版。',
  '- 写要找的那段内容里会一起出现的几个词，空格分开；版本号、路径可以原样写。',
  '- 原话不翻页；结果里写着会接着给时，原样带上 query 再搜一次。',
  '连着搜原话有次数上限。',
  '跳过前面多少条，缺省 0，下一页的 offset 结果里会给。',
  '原话不翻页。',
  '记忆 id，配 history 或 version 用。',
  // 没写来源：只查原话时照它填 id 取不到全文，工具说明里那条写了 source 传 memory
  '填记忆 id 时取它的当前全文。',
  // 只陈述结果
  '翻页只翻记忆条目。',
  // 只说哪几样能改，不说怎么改
  '都可以调整。',
  '另有 … 条命中没有列出，原话不翻页。',
  '共命中 … 条，offset … 之后没有了。',
  'offset … 之后没有了。',
  'offset … 之后没有更早的版本了。',
  '未核实：这一版被替换时，没有核实它当时是否成立',
  '原话还在整理，稍后再查',
  // 讲的是别的工具
  '整条 update（传 content）会替换全部正文，这样改之前先读全文；只改其中几处用 edits。',
  '… 条记忆附的出处原话已省略，可用 memory_source 传记忆 id 回查',
  '（节选：这条消息共 … 段，这里只给了一部分，其余没有给出；memory_source 传记忆 id … 回查出处）',
  // 只写日志
  '换不了裁剪服务的配置：…',
  '换了裁剪服务的配置，读回来的阈值仍不够',
]

/** 一段文字拆成句子；开头接在变量后面的标点不算。 */
const sentencesOf = (text: string) => text.split(/(?<=。)|\n/).map(s => s.replace(/^[…，]+/, '')).filter(s => GUIDING.test(s))

/** 一份源码里字符串和模板的文字，模板里的变量写成「…」；注释不在内。 */
function literalsOf(file: string): string[] {
  const path = fileURLToPath(new URL(`../../src/${file}`, import.meta.url))
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const found: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) found.push(node.text)
    else if (ts.isTemplateExpression(node)) found.push(node.head.text + node.templateSpans.map(span => `…${span.literal.text}`).join(''))
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found.filter(text => /[\u4e00-\u9fff]/.test(text))
}

it('源码里讲接着怎么做的句子，都登记了做法或列为只陈述；登记的原文都还在源码里', () => {
  const written = new Set(SOURCES_SCANNED.flatMap(literalsOf).flatMap(sentencesOf))
  const registered = new Set([...Object.values(SAYINGS).flatMap(saying => sentencesOf(saying.text)), ...STATEMENTS.flatMap(sentencesOf)])
  expect([...written].filter(s => !registered.has(s))).toEqual([])
  expect([...registered].filter(s => !written.has(s))).toEqual([])
})

describe('工具说明里取一条全文的那条', () => {
  const { description } = createSearchTool({ registry } as unknown as SearchToolDeps)
  const line = description.split('\n').find(l => l.startsWith('- 取一条的当前全文：'))!

  it.each([
    ['设置只查原话、前面没传来源', { setting: 'dialogue' }, {}],
    ['前面自己传了只查原话', {}, { source: 'dialogue' }],
  ] as const)('%s：照说明写的参数取到全文', async (_label, options, args) => {
    const w = await world({ ...options, shelf: 'excerpt' })
    await w.search({ query: Q, ...args })
    // 来源按说明里写的传，没写就沿用前面的
    const source = /source 传 (memory|dialogue|both)/.exec(line)?.[1] as SearchSource | undefined
    const got = await w.search({ ...args, query: 'mem_long', ...(source === undefined ? {} : { source }) })
    expect(got.ids).toEqual(['mem_long'])
    fullText(got, got, w)
  })
})

it('工具说明里接着搜原话的那条：和结果里会接着给的句子一个做法', () => {
  const { description } = createSearchTool({ registry } as unknown as SearchToolDeps)
  expect(description.split('\n')).toContain('- 原话不翻页；结果里写着会接着给时，原样带上 query 再搜一次。连着搜原话有次数上限。')
})
