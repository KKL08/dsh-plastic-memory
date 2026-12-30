import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { dialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, IN_SNAPSHOT_NOTE, type SearchArgs, type SearchContext, type SearchHit, type SearchToolDeps } from '../../src/tools/search.ts'
import { mergeLimitOf } from '../../src/tools/memory-quotes.ts'
import { estimateTokens } from '../../src/snapshot.ts'
import { FullTextLedger } from '../../src/search/full-text-ledger.ts'
import { SnapshotCache } from '../../src/runtime.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import type { MemoryRecord, SourceAnchor } from '../../src/record-schema.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { ANCHOR_TURN_MISMATCH_NOTE, DIALOGUE_AS_DATA_NOTE, SAME_AS_MEMORY_NOTE } from '../../src/search/dialogue-format.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { SOURCE_TIME, assistant, event, user } from '../helpers/source-host.ts'
import { fakeExec } from '../helpers/exec.ts'
import { record } from '../helpers/record.ts'
import { keywordCandidates } from '../helpers/dialogue-batch.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

// 记忆和原话一起检索时的输出预算：先省其他原话段，再动记忆命中；附原话的「从略」「出处同」按最终给出的内容判。

const LOG = { info() {}, warn() {}, error() {} }
const points = (text: string) => [...text].length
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
const SAME_TEXT = `写锁 ${'卯'.repeat(440)}`

function logs(): Record<string, SessionLog> {
  return {
    // 八轮各约 450 字的命中，都不是记忆的出处
    many: logOf('many', [10, 20, 30, 40, 50, 60, 70, 80].flatMap(n => [turn(n), user(n + 1, `写锁${'丙'.repeat(450)}`)])),
    // 第 10 轮是两条记忆共同的出处，约 900 字
    src: logOf('src', [turn(10), user(11, `写锁要在提交前拿${'丁'.repeat(900)}`)]),
    // 八轮各三段命中、约 1400 字：合起来超过整次输出的缺省上限
    wide: logOf('wide', [10, 20, 30, 40, 50, 60, 70, 80].flatMap(n => [turn(n), user(n + 1, ['庚', '辛', '壬'].map(c => `写锁${c.repeat(450)}`).join('\n\n'))])),
    // 第 10 轮的提问和一条记忆的正文一字不差
    same: logOf('same', [turn(10), user(11, SAME_TEXT)]),
  }
}

const catchups: DialogueCatchup[] = []
let dir: string
let db: DialogueRecordStore
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'search-budget-dialogue-')); db = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
afterEach(async () => { for (const item of catchups.splice(0)) item.stop(); db.close(); await rm(dir, { recursive: true, force: true }) })

async function setup(records: MemoryRecord[], sessions: string[], opts: { threshold?: number; quotes?: boolean; ledger?: boolean; dialogueTokens?: number; logs?: Record<string, SessionLog> } = {}) {
  const tokenizer = await dialogueTokenizer({ log: { warn() {} } })
  const all = { ...logs(), ...opts.logs }
  const handle = {}
  const setting = { threshold: opts.threshold }
  const base = {
    readSessionLog: async (id: string) => all[id] ?? null,
    sessionTitleOf: async (id: string) => `会话${id}`,
    archivedSessionIds: async () => null,
    listSessions: async () => sessions.map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
    contextOf: async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 0, handle } }),
  }
  const host = { ...base, toolResultPrunerOf: () => setting.threshold === undefined ? undefined : { config: { thresholdChars: setting.threshold } } }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({
    keywordDir: dir, store: db, host: base, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000,
  })
  catchups.push(catchup)
  await catchup.advance(60_000)
  const store = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  for (const r of records) await store.put(r)
  const registry = buildTypeRegistry({ template: 'coding', customTypes: {} })
  const cache = new SnapshotCache({ store, registry, budget: 100_000 })
  const deps: SearchToolDeps = {
    store, registry, host, now: () => 1000, sessionRecall: cache,
    ...(opts.ledger ? { fullTextLedger: new FullTextLedger() } : {}),
    searchSource: () => 'both', memoryQuotes: () => opts.quotes ?? true,
    dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(db), catchup, host: base, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer,
      ...(opts.dialogueTokens === undefined ? {} : { budget: () => opts.dialogueTokens }) },
  }
  const search = async (args: SearchArgs) => {
    const result = await executeSearch(args, fakeExec(), deps)
    return { result, text: renderSearchResult(result) }
  }
  const inject = async () => { cache.setWorkspacePath(handle, '/proj'); await cache.assemble(handle) }
  return { search, setting, inject }
}

type Shape = 'full' | 'excerpt' | 'note' | 'head'
const shapeOf = (h: SearchHit): Shape => h.isHeadOnly ? 'head' : h.content === IN_SNAPSHOT_NOTE ? 'note' : h.isExcerpt ? 'excerpt' : 'full'
/** 一个命中的形态加上有没有附原话。 */
const formsOf = (hits: readonly SearchHit[]) => hits.map(h => `${shapeOf(h)}${h.quote === undefined ? '' : '+quote'}`)
const times = (n: number, shape: Shape): Shape[] => new Array<Shape>(n).fill(shape)
const dialogueRounds = (text: string | undefined) => (text?.match(/^(?:\[[^\]]+\] )?用户：/gm) ?? []).length

describe('记忆和原话一起检索', () => {
  it('其他原话段全部省完之前，记忆命中一条都没降级', async () => {
    const memories = [0, 1, 2].map(i => record({ id: `mem_w${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: `写锁 ${'正'.repeat(1200)}`, lastConfirmedAt: 100 - i }))
    const { search, setting } = await setup(memories, ['many'], { quotes: false })
    const plain = await search({ query: '写锁' })
    expect(dialogueRounds(plain.result.dialogueText)).toBeGreaterThan(1)
    const outcomes = []
    for (const threshold of [8192, 6000, 5000, 4000, 3500, 3000]) {
      setting.threshold = threshold
      const { result, text } = await search({ query: '写锁' })
      expect(points(text)).toBeLessThanOrEqual(Math.max(3000, Math.floor(threshold * 0.95)))
      const isMemoryTouched = formsOf(result.hits).join() !== formsOf(plain.result.hits).join()
      const rounds = dialogueRounds(result.dialogueText)
      if (isMemoryTouched) expect(rounds).toBe(0)
      outcomes.push(isMemoryTouched ? 'memory' : rounds < dialogueRounds(plain.result.dialogueText) ? 'dialogue' : 'none')
    }
    // 这组阈值既走到了只省原话、也走到了动记忆
    expect(outcomes).toContain('dialogue')
    expect(outcomes).toContain('memory')
  })

  it('省掉的命中按消息计数，写在结尾', async () => {
    const memories = [record({ id: 'mem_w', scope: 'workspace', workspacePath: '/proj', name: '写锁', content: `写锁 ${'正'.repeat(1500)}` })]
    const { search } = await setup(memories, ['many'], { threshold: 3000, quotes: false })
    const { result, text } = await search({ query: '写锁' })
    expect(points(text)).toBeLessThanOrEqual(3000)
    expect(result.dialogueText!.split('\n').at(-1)).toMatch(/^另有 [1-9]\d* 条命中没有列出，原话不翻页。$/)
  })

  it('offset > 0：这一页只翻记忆，不出其他原话，说明里写一句', async () => {
    const memories = [0, 1, 2].map(i => record({ id: `mem_w${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: '写锁 短', lastConfirmedAt: 100 - i }))
    const { search } = await setup(memories, ['many'], { threshold: 8192 })
    const { result, text } = await search({ query: '写锁', limit: 1, offset: 1 })
    expect(result.hits.map(h => h.id)).toEqual(['mem_w1'])
    expect(result.dialogueText).toBeUndefined()
    expect(text).toContain('翻页只翻记忆条目，其他原话只在不带 offset 时给出。')
    expect(text).not.toContain('丙丙丙')
  })
})

describe('其他原话的 token 上限只在写了时才限', () => {
  /** 其他原话里命中正文的 token 数：标注和说明里没有这三个字。 */
  const wideTokens = (text: string) => estimateTokens((text.match(/[庚辛壬]/g) ?? []).join(''))

  it('没写：其他原话装到整次输出的字数上限为止', async () => {
    const { search } = await setup([], ['wide'], { threshold: 8192 })
    const { text } = await search({ query: '写锁' })
    expect(points(text)).toBeLessThanOrEqual(7500)
    // 离上限不到一段（约 450 字加标注）
    expect(points(text)).toBeGreaterThan(6900)
    expect(wideTokens(text)).toBeGreaterThan(2400)
  })

  it('写了 600：仍按 600 token 限', async () => {
    const { search } = await setup([], ['wide'], { threshold: 8192, dialogueTokens: 600 })
    const { text } = await search({ query: '写锁' })
    expect(wideTokens(text)).toBeGreaterThan(0)
    expect(wideTokens(text)).toBeLessThanOrEqual(600)
  })
})

describe('出处那一轮很长时，附在记忆下面的原话有自己的字数上限', () => {
  // 会话 id 和真实的一样长，标注占的字数才接近真实输出
  const LONG = '0198c2f4-7d31-7a52-9c1e-5b8f0a6d2e47'
  const mark = (i: number) => `第${String(i).padStart(3, '0')}块`
  const marksOf = (text: string | undefined) => new Set(text?.match(/第\d{3}块/g) ?? [])
  const cn = (i: number, length: number) => `${mark(i)}写锁${String.fromCodePoint(0x5200 + i).repeat(length)}`
  const en = (i: number, length: number) => `${mark(i)} lock ${`word${i} `.repeat(300)}`.slice(0, length)
  /** 出处那一轮：用户、助手轮流说，每条一段。 */
  const spoken = (texts: string[]) => texts.map((text, i) => i % 2 === 0 ? user(11 + i, text) : assistant(11 + i, text))
  const numbers = (n: number) => Array.from({ length: n }, (_, i) => i)
  const CASES: Array<[string, string, RawEvent[], number?]> = [
    ['中文 12 条、每条约 500 字', '写锁', spoken(numbers(12).map(i => cn(i, 480)))],
    ['中文单条约 7,200 字', '写锁', [user(11, numbers(15).map(i => cn(i, 470)).join('\n\n'))]],
    ['英文 8 条、每条约 960 字', 'lock', spoken(numbers(8).map(i => en(i, 960)))],
    ['英文 8 条、每条约 960 字，配置里写了 2,400 token', 'lock', spoken(numbers(8).map(i => en(i, 960))), 2400],
    ['中文 60 条、每条约 60 字', '写锁', spoken(numbers(60).map(i => cn(i, 52)))],
  ]

  it.each(CASES)('%s：其他记忆仍给全文，出处原话不超过 2,000 字、连同并入的不超过 4,000 字，再搜接着给后面的', async (_label, query, events, dialogueTokens) => {
    const memories = [
      anchored(LONG, [10, 11], { id: 'mem_src', name: '写锁 lock 出处', content: '写锁 lock 要在提交前拿', lastConfirmedAt: 100 }),
      ...[1, 2, 3, 4].map(i => record({ id: `mem_o${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁 lock ${i}`, content: `写锁 lock ${'正'.repeat(200)}`, lastConfirmedAt: 50 - i })),
    ]
    const { search } = await setup(memories, [LONG, 'others'], { threshold: 8192, ledger: true, dialogueTokens, logs: {
      [LONG]: logOf(LONG, [turn(10), ...events]),
      others: logOf('others', [10, 20, 30, 40].flatMap(n => [turn(n), user(n + 1, `写锁 lock ${'丙'.repeat(300)}`)])),
    } })
    const quoteOf = (hits: readonly SearchHit[]) => hits.find(h => h.id === 'mem_src')!.quote
    /** 附原话里各条消息占的字数：正文连同标注，不含整块的标签和说明。 */
    const quotedChars = (hits: readonly SearchHit[]) =>
      points(quoteOf(hits)!.split('<past-dialogue>\n')[1]!.split('\n</past-dialogue>')[0]!.replace(`\n${ANCHOR_TURN_MISMATCH_NOTE}`, ''))

    const first = await search({ query })
    expect(first.result.hits).toHaveLength(5)
    expect(first.result.hits.map(shapeOf)).toEqual(['full', 'full', 'full', 'full', 'full'])
    expect(points(first.text)).toBeLessThanOrEqual(7500)
    expect(points(first.text)).toBeGreaterThanOrEqual(3750)
    expect(quotedChars(first.result.hits)).toBeLessThanOrEqual(4000)
    const given = marksOf(quoteOf(first.result.hits))

    const second = await search({ query })
    const more = [...marksOf(quoteOf(second.result.hits))]
    expect(more.length).toBeGreaterThan(0)
    expect(more.filter(m => given.has(m))).toEqual([])
    expect(quotedChars(second.result.hits)).toBeLessThanOrEqual(4000)
    expect([first, second].some(r => r.result.dialogueText?.includes('丙丙丙'))).toBe(true)

    // 只查记忆时没有并入的段，附的全是出处原话；和两路都查时附的是同样几段
    const alone = await setup(memories, [LONG, 'others'], { threshold: 8192, logs: { [LONG]: logOf(LONG, [turn(10), ...events]) } })
    const own = quoteOf((await alone.search({ query, source: 'memory' })).result.hits)!
    expect(marksOf(own).size).toBeGreaterThan(0)
    expect(marksOf(own).size).toBeLessThan(given.size)
    expect(points([...own.matchAll(/(?:用户|助手)：([\s\S]*?)〔引用/g)].map(m => m[1]!).join(''))).toBeLessThanOrEqual(2000)
  })
})

describe('没给完时的说明，命中都并在记忆下面', () => {
  const events = [turn(10), ...Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? user : assistant)(11 + i, `写锁${String.fromCodePoint(0x5200 + i).repeat(480)}`))]
  const source = anchored('long', [10, 11], { id: 'mem_src', name: '写锁出处', content: '写锁要在提交前拿', lastConfirmedAt: 1 })
  const lastLine = (text: string | undefined) => text!.split('\n').at(-1)

  it('独立原话一段没有，并进记忆下面的给了几段：说明原样带上 query 再搜', async () => {
    const { search } = await setup([source], ['long'], { threshold: 8192, ledger: true, logs: { long: logOf('long', events) } })
    const { result } = await search({ query: '写锁' })
    expect(result.hits[0]!.quote).toContain('刀'.repeat(480))
    expect(result.dialogueText).not.toContain('<past-dialogue>')
    expect(lastLine(result.dialogueText)).toMatch(/^另有 [1-9]\d* 条命中没有列出；要看后面的，原样带上 query、不带 offset 再搜一次，会接着给。$/)
  })

  it('并进去的连同出处原话因长度省掉，一段都没给出：不说再搜', async () => {
    const others = [1, 2, 3].map(i => record({ id: `mem_o${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: `写锁 ${'正'.repeat(1000)}`, lastConfirmedAt: 50 + i }))
    const { search } = await setup([source, ...others], ['long'], { threshold: 3000, ledger: true, logs: { long: logOf('long', events) } })
    const { result, text } = await search({ query: '写锁' })
    expect(text).not.toContain('<past-dialogue>')
    expect(lastLine(result.dialogueText)).toMatch(/^另有 [1-9]\d* 条命中没有列出，原话不翻页。$/)
  })
})

describe('因字数上限省掉的原话段，也说明可以再搜', () => {
  const HINT = '省略的原话，原样带上 query、不带 offset 再搜一次，会接着给。'
  // 两条消息各十二段命中，每段的字都不一样，合起来超过整次输出的上限：第二条只放得下前几段
  const distinct = logOf('distinct', [0, 1].flatMap(n => [turn(n * 10 + 10), user(n * 10 + 11, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(k => `写锁${String.fromCodePoint(0x5200 + n * 12 + k).repeat(450)}`).join('\n\n'))]))
  const segmentsIn = (text: string | undefined) => text!.match(/([\u5200-\u5217])\1{449}/g) ?? []

  it('一条长消息只放下前几段、没有整条没列出的：上限说明里写再搜能接着给，再搜给的是没给过的', async () => {
    const { search } = await setup([], ['distinct'], { threshold: 8192, ledger: true, logs: { distinct } })
    const first = await search({ query: '写锁' })
    expect(first.text).toMatch(/本次输出上限 7500 字：\d+ 段其他原话已省略。/)
    expect(first.text).not.toContain('条命中没有列出')
    expect(first.text).toContain(HINT)
    expect(first.text).toContain('节选：这条消息共 12 段')
    const given = new Set(segmentsIn(first.result.dialogueText))
    expect(given.size).toBeGreaterThan(0)
    const second = await search({ query: '写锁' })
    const again = segmentsIn(second.result.dialogueText)
    expect(again.length).toBeGreaterThan(0)
    expect(again.filter(text => given.has(text))).toEqual([])
  })

  it('命中段都给了、省掉的只是前后相邻的段：不写，再搜拿不回它们', async () => {
    // 七条单段命中各在一轮里，前后各有一条不含查询词的回复
    const events = [0, 1, 2, 3, 4, 5, 6].flatMap(n => [turn(n * 10 + 10), assistant(n * 10 + 11, String.fromCodePoint(0x5300 + n).repeat(180)),
      user(n * 10 + 12, `写锁${String.fromCodePoint(0x5200 + n).repeat(440)}`), assistant(n * 10 + 13, String.fromCodePoint(0x5400 + n).repeat(180))])
    const memories = [0, 1, 2].map(i => record({ id: `mem_n${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: `写锁 ${'正'.repeat(400)}`, lastConfirmedAt: 100 - i }))
    const { search } = await setup(memories, ['near'], { threshold: 8192, ledger: true, logs: { near: logOf('near', events) } })
    const first = await search({ query: '写锁' })
    expect(first.text).toMatch(/\d+ 段其他原话已省略。/)
    expect(first.result.dialogueText!.match(/([\u5200-\u5206])\1{439}/g)).toHaveLength(7)
    expect(first.text).not.toContain(HINT)
  })

  it('结尾已经写了再搜的那句：上限说明里不重复', async () => {
    const { search } = await setup([], ['wide', 'many'], { threshold: 8192, ledger: true })
    const { text } = await search({ query: '写锁' })
    expect(text).toContain('要看后面的，原样带上 query、不带 offset 再搜一次，会接着给。')
    expect(text).not.toContain(HINT)
  })

  it('再搜接不上（没有账本）：不写', async () => {
    const { search } = await setup([], ['wide'], { threshold: 8192 })
    const { text } = await search({ query: '写锁' })
    expect(text).toMatch(/段其他原话已省略。/)
    expect(text).not.toContain(HINT)
  })
})

describe('出处锚横跨很多轮时，附的出处原话连同标注也有上限', () => {
  const WIDE = '0198c2f4-7d31-7a52-9c1e-5b8f0a6d2e48'
  const mark = (i: number) => `第${String(i).padStart(3, '0')}轮`
  const marksOf = (text: string | undefined) => new Set(text?.match(/第\d{3}轮/g) ?? [])
  /** 一条记忆的出处锚横跨 count 轮，每轮用户 userChars 字、助手 assistantChars 字；另有四条各约 200 字的记忆。 */
  const wide = async (count: number, userChars: number, assistantChars: number) => {
    const glyph = (i: number, n: number) => String.fromCodePoint(0x5200 + i).repeat(n)
    const events = Array.from({ length: count }, (_, i) => i).flatMap(i => [
      turn(10 + i * 10), user(11 + i * 10, `写锁${mark(i)}${glyph(i, userChars)}`), assistant(12 + i * 10, `写锁${mark(i)}${glyph(i + 100, assistantChars)}`),
    ])
    const memories = [
      anchored(WIDE, [10, 12 + (count - 1) * 10], { id: 'mem_src', name: '写锁出处', content: '写锁要在提交前拿', lastConfirmedAt: 100 }),
      ...[1, 2, 3, 4].map(i => record({ id: `mem_o${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: `写锁 ${'正'.repeat(200)}`, lastConfirmedAt: 50 - i })),
    ]
    const { search } = await setup(memories, [WIDE], { threshold: 8192, ledger: true, logs: { [WIDE]: logOf(WIDE, events) } })
    return async (args: Partial<SearchArgs> = {}) => {
      const { result, text } = await search({ query: '写锁', ...args })
      const quote = result.hits.find(h => h.id === 'mem_src')!.quote
      const body = quote?.split('<past-dialogue>\n')[1]?.split('\n</past-dialogue>')[0]?.replace(`\n${ANCHOR_TURN_MISMATCH_NOTE}`, '') ?? ''
      return { shapes: result.hits.map(shapeOf), text, body }
    }
  }

  it('60 个短轮：连搜三次，记忆都不降级，附的原话连标注不超过 4,000 字，输出不塌', async () => {
    const search = await wide(60, 14, 54)
    const first = await search()
    expect(first.shapes).toEqual(times(5, 'full'))
    for (const round of [first, await search(), await search()]) {
      expect(round.shapes.filter(s => s === 'excerpt' || s === 'head')).toEqual([])
      expect(points(round.body)).toBeGreaterThan(0)
      expect(points(round.body)).toBeLessThanOrEqual(4000)
      expect(points(round.text)).toBeGreaterThanOrEqual(3000)
      expect(points(round.text)).toBeLessThanOrEqual(7500)
    }
  })

  it('给过全文的出处正文不再占字数：第二次附上第一次没放下的轮', async () => {
    const search = await wide(6, 380, 380)
    const given = marksOf((await search({ source: 'memory' })).body)
    expect(given.size).toBeGreaterThan(0)
    expect(given.size).toBeLessThan(6)
    const second = marksOf((await search({ source: 'memory' })).body)
    expect([...second].filter(m => !given.has(m)).length).toBeGreaterThan(0)
  })

  it('正文加标注刚好 4,000 字时放得下；给过的轮之后只算标注', async () => {
    // 每轮两条、各 100 字：写进结果按 2 × 150 + 200 = 500 字算，8 轮正好 4,000；正文才 1,600，不到它自己的 2,000
    const search = await wide(20, 93, 93)
    const first = marksOf((await search({ source: 'memory' })).body)
    expect(first.size).toBe(8)
    // 给过的 8 轮只剩标注 2,400 字，余下 1,600 字放得下 3 个新的轮；给过的轮正文从略，不带轮号
    const second = marksOf((await search({ source: 'memory' })).body)
    expect(second.size).toBe(3)
    expect([...second].filter(m => first.has(m))).toEqual([])
  })
})

describe('出处原话放完后，留给并入段的字数', () => {
  const message = (seq: number, segment: number, chars: number, isGivenBefore = false) =>
    ({ seq, segment, speaker: 'user' as const, at: at(seq), text: '字'.repeat(chars), segmentCount: 2, isSameAsMemory: false, isGivenBefore })
  const leftWith = (messages: Array<ReturnType<typeof message>>) =>
    mergeLimitOf([{ memoryId: 'm', turns: [{ key: 'k', view: { sessionId: 's', isInProject: true, messages } }], sameSource: [] }], 7500).chars

  it('每条消息的标注扣 150，同一条的几段只扣一次，正文照扣', () => {
    expect(leftWith([])).toBe(4000)
    expect(leftWith([message(1, 0, 400), message(1, 1, 300), message(2, 0, 100)])).toBe(4000 - 2 * 150 - 800)
  })

  it('本会话给过的段正文从略：只扣标注，不扣正文', () => {
    expect(leftWith([message(1, 0, 400, true), message(2, 0, 100)])).toBe(4000 - 2 * 150 - 100)
  })
})

describe('附原话和降级一致', () => {
  it('附原话省掉后：没有指向已省原话的「出处同」，有一句用 memory_source 回查的说明', async () => {
    const memories = [
      // 两条出处记忆短、同时含两个词，排在前面；十条撑长度的只含一个词、摘要长，排在后面，先被降级，只剩头行也放不下。
      // 出处记忆的正文要和出处轮逐段比对，写长了这一步很慢，所以写短
      anchored('src', [10, 11], { id: 'mem_a', name: '写锁时机', content: `写锁 提交前拿 ${'甲'.repeat(100)}`, lastConfirmedAt: 100 }),
      anchored('src', [10, 11], { id: 'mem_b', name: '写锁', content: `写锁 提交前 ${'乙'.repeat(100)}`, lastConfirmedAt: 99 }),
      ...Array.from({ length: 10 }, (_, i) => record({ id: `mem_p${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, summary: `摘要${'摘'.repeat(150)}`, content: `写锁 ${'丙'.repeat(300)}`, lastConfirmedAt: 50 - i })),
    ]
    const { search, setting } = await setup(memories, ['src'])
    const plain = await search({ query: '写锁 提交前', limit: 12 })
    // 两条锚着同一轮：排在后面的那条写「出处同」指向前一条
    const [first, second] = plain.result.hits.filter(h => h.id === 'mem_a' || h.id === 'mem_b')
    const sameSource = `出处同「${first!.id === 'mem_a' ? '写锁时机' : '写锁'}」`
    expect(second!.quote).toBe(sameSource)
    expect(first!.quote).toContain('写锁要在提交前拿')
    setting.threshold = 3000
    const { result, text } = await search({ query: '写锁 提交前', limit: 12 })
    expect(points(text)).toBeLessThanOrEqual(3000)
    // 原文和出处同都省了；读不到出处这类状态说明留着
    expect(result.hits.every(h => h.quote === undefined || h.quote.startsWith('出处原话：'))).toBe(true)
    expect(text).not.toContain('出处同')
    expect(text).not.toContain('写锁要在提交前拿')
    // 两条都看不到出处那一轮了：写「出处同」的那条也算一条
    expect(text).toContain('2 条记忆附的出处原话已省略，可用 memory_source 传记忆 id 回查')
  })

  it('附原话省掉后又移到下一页的那条：省略计数只算本页留下的', async () => {
    const memories = [
      anchored('src', [10, 11], { id: 'mem_q0', name: '写锁时机', summary: `摘要${'甲'.repeat(1600)}`, content: '写锁 提交前拿', lastConfirmedAt: 100 }),
      anchored('src', [10, 11], { id: 'mem_q1', name: '写锁', summary: `摘要${'乙'.repeat(1600)}`, content: '写锁 提交前', lastConfirmedAt: 99 }),
    ]
    const { search } = await setup(memories, ['src'], { threshold: 3000 })
    const { result, text } = await search({ query: '写锁 提交前' })
    expect(result.hits).toHaveLength(1)
    expect(text).toContain('1 条移到下一页')
    expect(text).toContain('1 条记忆附的出处原话已省略，可用 memory_source 传记忆 id 回查')
  })

  it('原话段省完仍超、记忆一路没有可省的说明：不说「部分说明已省略」', async () => {
    // 三条都同时含两个词：记忆一路没有逐词命中计数；原话只含一个词，原话一路有逐词计数
    const memories = [0, 1, 2].map(i => record({ id: `mem_f${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁 提交前 ${i}`, content: `写锁 提交前 ${'正'.repeat(1000)}`, lastConfirmedAt: 100 - i }))
    const { search } = await setup(memories, ['many'], { threshold: 3000, quotes: false })
    const { result, text } = await search({ query: '写锁 提交前' })
    expect(result.catalog).toBeUndefined()
    expect(result.matchedTopics).toBeUndefined()
    expect(text).toMatch(/本次输出上限 3000 字：\d+ 条改为节选.*\d+ 段其他原话已省略/)
    expect(text).not.toContain('部分说明已省略')
  })

  it('已注入的记忆按关键词命中只给说明句：附原话里和它正文相同的一段给原文，不写从略', async () => {
    const core = anchored('same', [10, 11], { id: 'mem_core', type: 'preference', name: '长写锁', content: SAME_TEXT })
    const { search, inject } = await setup([core], ['same'], { threshold: 8192 })
    await inject()
    const { result, text } = await search({ query: '写锁' })
    expect(result.hits[0]!.content).toBe(IN_SNAPSHOT_NOTE)
    expect(text).not.toContain(SAME_AS_MEMORY_NOTE)
    expect(text).toContain('卯'.repeat(440))
  })

  it('同一条按 id 直达：全文照给，附原话里那段照旧从略', async () => {
    const core = anchored('same', [10, 11], { id: 'mem_core', type: 'preference', name: '长写锁', content: SAME_TEXT })
    const { search, inject } = await setup([core], ['same'], { threshold: 8192 })
    await inject()
    const { result, text } = await search({ query: 'mem_core' })
    expect(result.hits[0]!.content).toBe(SAME_TEXT)
    expect(text).toContain(SAME_AS_MEMORY_NOTE)
  })
})


describe('会话说明句的原话', () => {
  it.each([true, false])('已给过全文后，附原话开关 %s 时同文段给原文，不从略', async quotes => {
    const m = anchored('same', [10, 11], { id: 'mem_seen', name: '长写锁', content: SAME_TEXT })
    const { search } = await setup([m], ['same'], { threshold: 8192, quotes, ledger: true })
    const first = await search({ query: '写锁' })
    expect(first.result.hits[0]!.content).toBe(SAME_TEXT)
    expect(first.text).toContain(SAME_AS_MEMORY_NOTE)
    const second = await search({ query: '写锁' })
    expect(second.result.hits[0]!.content).toBe('本会话前面已给过全文，内容未变；要再看，query 填这条的 id、source 传 memory。')
    const quote = quotes ? second.result.hits[0]!.quote : second.result.dialogueText
    expect(quote).toContain('卯'.repeat(440))
    expect(second.text).not.toContain(SAME_AS_MEMORY_NOTE)
  })
})


describe('最终形态中的引用说明', () => {
  it.each(['memory', 'both'] as const)('来源为 %s 时多条附原话只在第一条记忆写一次引用说明', async source => {
    const memories = [anchored('src', [10, 11], { id: 'mem_one', name: '写锁一', content: '写锁提交前' }), anchored('same', [10, 11], { id: 'mem_two', name: '写锁二', content: '写锁配置' })]
    const { search } = await setup(memories, ['src', 'same', 'many'])
    const { result, text } = await search({ query: '写锁', source })
    expect(result.hits.filter(h => h.quote?.includes('<past-dialogue>'))).toHaveLength(2)
    expect(text.split(DIALOGUE_AS_DATA_NOTE)).toHaveLength(2)
    const first = result.hits.find(h => h.quote?.includes('<past-dialogue>'))!
    expect(first.quote).toContain(DIALOGUE_AS_DATA_NOTE + '\n<past-dialogue>')
    expect(result.hits.filter(h => h !== first).every(h => !h.quote?.includes(DIALOGUE_AS_DATA_NOTE))).toBe(true)
    if (source === 'both') {
      expect(result.dialogueText).toContain('<past-dialogue>')
      expect(result.dialogueText).not.toContain(DIALOGUE_AS_DATA_NOTE)
    }
  })

  it('收尾删光独立原话后说明仍只在保留下来的附原话处出现', async () => {
    const m = anchored('src', [10, 11], { id: 'mem_long', name: '写锁', content: '写锁 ' + '文'.repeat(1800) })
    const { search, setting } = await setup([m], ['src', 'many'])
    const memory = await search({ query: '写锁', source: 'memory' })
    setting.threshold = Math.ceil((points(memory.text) + 150) / 0.95)
    const { result, text } = await search({ query: '写锁', source: 'both' })
    expect(result.dialogueText).not.toContain('<past-dialogue>')
    expect(result.hits[0]!.quote).toContain('<past-dialogue>')
    expect(text.split(DIALOGUE_AS_DATA_NOTE)).toHaveLength(2)
  })

  it('收尾删光所有原话标签后没有引用说明', async () => {
    const memories = [0, 1, 2].map(i => record({ id: `mem_drop${i}`, scope: 'workspace', workspacePath: '/proj', name: `写锁${i}`, content: '写锁 ' + '文'.repeat(1200) }))
    const { search } = await setup(memories, ['many'], { threshold: 3000, quotes: false })
    const { text } = await search({ query: '写锁' })
    expect(text).not.toContain('<past-dialogue>')
    expect(text).not.toContain(DIALOGUE_AS_DATA_NOTE)
  })
})
