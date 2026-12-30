import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ANCHOR_TURN_MISMATCH_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, GUESSED_SOURCE_MARK } from '../../src/search/dialogue-format.ts'
import { keywordCandidates } from '../helpers/dialogue-batch.ts'
import { rankSegments } from '../../src/search/dialogue-rank.ts'
import { dialogueTokenizer, identifierCandidates, DIALOGUE_TOKENIZER_VERSION, IDENTIFIER_GROUP_SEPARATOR } from '../../src/search/dialogue-tokenizer.ts'
import type { DialogueTokenizer } from '../../src/search/dialogue-tokenizer.ts'
import { resetJieba } from '../../src/search/jieba-segmenter.ts'
import type { JiebaLoader } from '../../src/search/jieba-segmenter.ts'
import { bigramSet } from '../../src/search/memory-quotes.ts'
import { DialogueRecordStore } from '../../src/storage/dialogue-records.ts'
import { NoReviewList } from '../../src/storage/no-review.ts'
import { MemoryStore } from '../../src/store.ts'
import { DialogueCatchup } from '../../src/tools/dialogue-catchup.ts'
import { searchDialogue } from '../../src/tools/dialogue-search.ts'
import { executeSearch, type SearchContext, type SearchToolDeps } from '../../src/tools/search.ts'
import { buildTypeRegistry } from '../../src/type-registry.ts'
import { dialogueTokenizer as previousTokenizer } from '../fixtures/dialogue-tokenizer-v2.ts'
import { ownDirectory } from '../helpers/attribution.ts'
import { fakeExec } from '../helpers/exec.ts'
import { InMemoryBatchKvTable } from '../helpers/in-memory-kv.ts'
import { InMemoryTable } from '../helpers/in-memory-table.ts'
import { record } from '../helpers/record.ts'
import { SOURCE_TIME, assistant, event, user } from '../helpers/source-host.ts'
import type { MemoryRecord } from '../../src/record-schema.ts'
import type { RawEvent, SessionLog } from '../../src/session-log.ts'
import { createDialogueEvidence } from '../../src/search/dialogue-evidence.ts'

// 不含空格的一串代码里有好几个标识符时，每个标识符各自的拼合和拆开形式追加在 w、b 两列末尾，每组前面放一个分隔 token。

const main = Buffer.from('词典')
const fakeLoader: JiebaLoader = {
  async importJieba() {
    return { withDict: () => ({ loadDict() {}, cut: (text: string) => [text], cutForSearch: (text: string) => [text] }) }
  },
  readMainDictionary: () => main,
}
const missingLoader: JiebaLoader = {
  async importJieba() { throw Object.assign(new Error('未安装'), { code: 'MODULE_NOT_FOUND' }) },
  readMainDictionary: () => main,
}
const quiet = { log: { warn() {} } }
const modes = [{ mode: '有词典', loader: fakeLoader, isDegraded: false }, { mode: '缺 jieba', loader: missingLoader, isDegraded: true }] as const

const databases: DatabaseSync[] = []
beforeEach(() => { resetJieba(fakeLoader) })
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
  resetJieba()
})

/** 换词典加载器后建分词器，并核对这一档确实是（或不是）降级：期望值不靠实际的 degraded 推出来。 */
async function tokenizerOf(loader: JiebaLoader, isDegraded: boolean): Promise<DialogueTokenizer> {
  resetJieba(loader)
  const tokenizer = await dialogueTokenizer(quiet)
  expect(tokenizer.degraded).toBe(isDegraded)
  return tokenizer
}

/** 按三列建一张内存 FTS5 表（和正式库同样的 unicode61），返回「按表达式查出原文」的函数。 */
function index(tokenizer: DialogueTokenizer, raws: readonly string[]) {
  const db = new DatabaseSync(':memory:')
  databases.push(db)
  db.exec("CREATE VIRTUAL TABLE t USING fts5(w, b, c, raw UNINDEXED, tokenize = 'unicode61')")
  for (const raw of raws) {
    const { w, b, c } = tokenizer.columns(raw)
    db.prepare('INSERT INTO t VALUES (?, ?, ?, ?)').run(w, b, c, raw)
  }
  return (match: string) => db.prepare('SELECT raw FROM t WHERE t MATCH ? ORDER BY rowid').all(match).map(row => row.raw)
}

/** 例表里用 ⌁ 代表分隔 token，读着方便。 */
const sep = (text: string) => text.replaceAll('⌁', IDENTIFIER_GROUP_SEPARATOR)
const LEN_64 = `${'a'.repeat(31)}_${'b'.repeat(32)}`
const LEN_65 = `${'a'.repeat(32)}_${'b'.repeat(32)}`

/** [正文, 上一版的 w（= b）列, 追加在末尾的部分]；上一版的列取自版本 2 分词器的实际输出。 */
const EXAMPLES: ReadonlyArray<readonly [string, string, string]> = [
  ['getUserName', 'getusername getusername get user name', ''],
  ['apply_backoff_limit();', 'apply_backoff_limit(); applybackofflimit apply backoff limit', ''],
  ['src/search/jieba.ts', 'src/search/jieba.ts srcsearchjiebats src search jieba ts', ''],
  ['k=cache.get(id);apply_backoff_limit();', 'k=cache.get(id);apply_backoff_limit(); kcachegetidapplybackofflimit k cache get id apply backoff limit', '⌁ applybackofflimit apply backoff limit'],
  ['this.store.getUserName(userId,retryDelayMs)', 'this.store.getusername(userid,retrydelayms)', '⌁ getusername get user name ⌁ userid user id ⌁ retrydelayms retry delay ms'],
  [
    'remaining=total_timeout_ms-elapsed_ms',
    'remaining=total_timeout_ms-elapsed_ms remainingtotaltimeoutmselapsedms remaining total timeout ms elapsed ms',
    '⌁ totaltimeoutms total timeout ms ⌁ elapsedms elapsed ms ⌁ totaltimeoutmselapsedms total timeout ms elapsed ms',
  ],
  ['run(--dry-run)', 'run(--dry-run) rundryrun run dry run', '⌁ dryrun dry run'],
  ['x=load$Config();', 'x=load$config(); xloadconfig x load config', '⌁ loadconfig load config'],
  ['a.fooBar();a.fooBar(); fooBar', 'a.foobar();a.foobar(); afoobarafoobar a foo bar a foo bar foobar foobar foo bar', ''],
  // 同一个名字出现三次只追加一份；整串 12 段，没有整串形式
  ['x=getUserName();y=getUserName();z=getUserName();', 'x=getusername();y=getusername();z=getusername();', '⌁ getusername get user name'],
  // 候选自己的上限：64 码点追加、65 码点不追加；8 段追加、9 段不追加（整串都超限）
  [`x=${LEN_64};`, `x=${LEN_64};`, `⌁ ${'a'.repeat(31)}${'b'.repeat(32)} ${'a'.repeat(31)} ${'b'.repeat(32)}`],
  [`x=${LEN_65};`, `x=${LEN_65};`, ''],
  ['x=a_b_c_d_e_f_g_h;', 'x=a_b_c_d_e_f_g_h;', '⌁ abcdefgh a b c d e f g h'],
  ['x=a_b_c_d_e_f_g_h_i;', 'x=a_b_c_d_e_f_g_h_i;', ''],
  // 正文里本来就有私用区字符：照现有规则进原样，候选在它两边断开
  ['x=foo\uE000Bar();', 'x=foo\uE000bar(); xfoobar x foo bar', ''],
  // UUID 的五截不作候选，带前缀的也一样；不满五截的照常追加，整截的候选照旧
  ['id=3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f;', 'id=3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f;', ''],
  ['sessionId: session-242542c6-de64-43cc-ba6c-1085834f3dc1', 'sessionid: sessionid session id session-242542c6-de64-43cc-ba6c-1085834f3dc1', ''],
  ['x=e2e-a1b2;', 'x=e2e-a1b2; xe2ea1b2 x e 2 e a 1 b 2', '⌁ e2e e 2 e ⌁ a1b2 a 1 b 2 ⌁ e2ea1b2 e 2 e a 1 b 2'],
  ['x=deadbeef-cafe;', 'x=deadbeef-cafe; xdeadbeefcafe x deadbeef cafe', '⌁ deadbeefcafe deadbeef cafe'],
  ['.deadbeef-cafe-babe-face-decafbadcafe{}', '.deadbeef-cafe-babe-face-decafbadcafe{} deadbeefcafebabefacedecafbadcafe deadbeef cafe babe face decafbadcafe', ''],
]

describe('标识符候选和追加的列', () => {
  it('分词器版本是 4，分隔 token 是私用区的 \\uE000', () => {
    expect(DIALOGUE_TOKENIZER_VERSION).toBe(4)
    expect(IDENTIFIER_GROUP_SEPARATOR).toBe('\uE000')
  })

  it.each([
    ['k=cache.get(id);apply_backoff_limit();', ['k', 'cache', 'get', 'id', 'apply_backoff_limit']],
    ['remaining=total_timeout_ms-elapsed_ms', ['remaining', 'total_timeout_ms', 'elapsed_ms', 'total_timeout_ms-elapsed_ms']],
    ['run(--dry-run)', ['run', 'dry', 'run', 'dry-run']],
    ['.user-name:hover{color:red}', ['user', 'name', 'user-name', 'hover', 'color', 'red']],
    ['x=load$Config();', ['x', 'load$Config']],
    ['getUserName', []],
    ['get-user-name', ['get', 'user', 'name']],
  ] as const)('%s 的标识符候选按出现顺序取，连字符两边各算一个、整截排在后面，等于整串的不算', (run, expected) => {
    expect(identifierCandidates(run)).toEqual(expected)
  })

  for (const { mode, loader, isDegraded } of modes) {
    it.each(EXAMPLES)(`${mode}：%s 的旧列原样保留，追加的形式接在 w、b 两列末尾`, async (text, before, appended) => {
      const tokenizer = await tokenizerOf(loader, isDegraded)
      const column = appended === '' ? before : `${before} ${sep(appended)}`
      expect(tokenizer.columns(text)).toEqual({ w: tokenizer.degraded ? '' : column, b: column, c: '' })
    })
  }
})

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** 固定种子的线性同余随机数，夹具可复现。 */
function seeded(seed: number) {
  let state = seed
  return (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor(state / 4294967296 * max)
  }
}

/** 300 条混合文字：标识符、路径、标点连接的多标识符串、带连字符的表达式、哈希、base64、中英混排、多行。 */
function mixedTexts(seed: number, count: number): string[] {
  const random = seeded(seed)
  const pick = <T>(items: readonly T[]) => items[random(items.length)]!
  const letters = (n: number) => Array.from({ length: n }, () => String.fromCharCode(97 + random(26))).join('')
  const word = () => letters(2 + random(5))
  const camel = () => [word(), ...Array.from({ length: 1 + random(3) }, () => { const w = word(); return w[0]!.toUpperCase() + w.slice(1) })].join('')
  const snake = () => Array.from({ length: 2 + random(3) }, word).join('_')
  const ident = () => pick([camel, snake, word, () => `$${camel()}`, () => `${word()}$${camel()}`])()
  const kinds: ReadonlyArray<() => string> = [
    ident,
    () => Array.from({ length: 2 + random(5) }, word).join('/') + pick(['.ts', '.md', '/', '']),
    () => Array.from({ length: 2 + random(6) }, () => `${ident()}${pick(['(', ')', ';', '.', ',', '=', '();', '->', '::'])}`).join(''),
    () => `${ident()}-${ident()}${random(2) ? `-${ident()}` : ''}`,
    () => `run(--${word()}-${word()},--${word()})`,
    () => Array.from({ length: 64 }, () => '0123456789abcdef'[random(16)]).join(''),
    () => Array.from({ length: 24 + random(80) }, () => B64_CHARS[random(64)]).join('') + pick(['', '=', '==']),
    () => `${pick(['修改', '记得把', '原话里的'])}${ident()}${pick(['函数', '的写法', ''])} ${ident()}`,
    () => Array.from({ length: 2 + random(3) }, () => `${ident()}.${ident()}(${ident()});`).join('\n'),
    () => `{"${word()}":"${ident()}","${word()}":${random(1000)}}`,
  ]
  return Array.from({ length: count }, () => Array.from({ length: 1 + random(3) }, () => pick(kinds)()).join(pick([' ', '\n', '', '；'])))
}

const tokens = (column: string) => column.split(' ').filter(Boolean)

for (const { mode, loader, isDegraded } of modes) {
  describe(`${mode}：旧列是前缀`, () => {
    it('种子 15 的 300 条文字：w、b 以上一版输出为前缀，c 逐字节相同，查询表达式逐字节相同', async () => {
      resetJieba(loader)
      const before = await previousTokenizer(quiet)
      const after = await dialogueTokenizer(quiet)
      expect(before.degraded).toBe(isDegraded)
      expect(after.degraded).toBe(isDegraded)
      const texts = mixedTexts(15, 300)
      expect(texts).toHaveLength(300)
      let grown = 0
      for (const text of texts) {
        const old = before.columns(text)
        const next = after.columns(text)
        for (const column of ['w', 'b'] as const) expect(tokens(next[column]).slice(0, tokens(old[column]).length)).toEqual(tokens(old[column]))
        expect(next.c).toBe(old.c)
        // 旧版还多交一个整词式，现在没有用它的地方
        const { whole: _whole, ...match } = before.match(text) ?? {}
        expect(after.match(text) ?? {}).toEqual(match)
        if (next.b !== old.b) grown += 1
      }
      // 夹具确实覆盖到追加的情形，不是全都原样
      expect(grown).toBeGreaterThan(30)
    })

    it('种子 15 的 300 条文字：出处判断用的二元组集合和上一版逐项相同，追加的形式不算进去', async () => {
      resetJieba(loader)
      const before = await previousTokenizer(quiet)
      const after = await dialogueTokenizer(quiet)
      expect(before.degraded).toBe(isDegraded)
      expect(after.degraded).toBe(isDegraded)
      for (const text of mixedTexts(15, 300)) expect([...bigramSet(text, after)]).toEqual([...bigramSet(text, before)])
    })
  })
}

/** [正文, 查询, 期望命中]。 */
const SEARCHES: ReadonlyArray<readonly [string, string, boolean]> = [
  ['k=cache.get(id);apply_backoff_limit();', 'applybackofflimit', true],
  ['k=cache.get(id);apply_backoff_limit();', 'applyBackoffLimit', true],
  ['k=cache.get(id);apply_backoff_limit();', 'apply_backoff_limit', true],
  ['k=cache.get(id);apply_backoff_limit();', 'backoff limit', true],
  ['k=cache.get(id);apply_backoff_limit();', 'limit_backoff_apply', false],
  [`${'a+=1;'.repeat(20)}retryDelayMs();`, 'delay', true],
  [`${'a+=1;'.repeat(20)}retryDelayMs();`, 'retry_delay_ms', true],
  [`${'a+=1;'.repeat(20)}retryDelayMs();`, 'retrydelayms', true],
  ['remaining=total_timeout_ms-elapsed_ms', 'totaltimeoutms', true],
  ['remaining=total_timeout_ms-elapsed_ms', 'elapsedms', true],
  ['remaining=retryDelayMs-backoffLimitMs-maxAttempts-nextAttempt', 'delay', true],
  ['x=load$Config();', 'loadconfig', true],
  ['.user-name:hover{color:red}', 'username', true],
  ['run(--dry-run,--no-cache)', 'dryrun', true],
  ['packages/app/components/views/settings/getUserName/src/\nindex.ts', 'src/index.ts', true],
  ['x=getUserName();fooBar()', 'name_foobar', false],
  ['x=getUserName();fooBar()', 'bar_getusername', false],
  ['x=filepathHash();file_path()', 'hash_filepath', false],
  // 拼合相同、拆分不同的两个名字各留各的形式，谁先出现都一样
  ...['this.client.cache.get(parseHttpurl(),parseHttpUrl());', 'this.client.cache.get(parseHttpUrl(),parseHttpurl());', `${'a+=1;'.repeat(20)}parseHttpUrl(); parseHttpurl`]
    .flatMap(text => ['http', 'httpurl', 'parsehttpurl'].map(query => [text, query, true] as const)),
  ['.deadbeef-cafe-babe-face-decafbadcafe{}', 'deadbeefcafebabefacedecafbadcafe', true],
]

for (const { mode, loader, isDegraded } of modes) {
  describe(`${mode}：unicode61 表和挑段`, () => {
    it.each(SEARCHES)('正文 %j 查 %s：命中为 %s', async (text, query, isHit) => {
      const tokenizer = await tokenizerOf(loader, isDegraded)
      expect(index(tokenizer, [text])(tokenizer.match(query)!.all)).toEqual(isHit ? [text] : [])
    })

    it.each(SEARCHES)('正文 %j 查 %s：挑段算全中为 %s', async (text, query, isHit) => {
      const tokenizer = await tokenizerOf(loader, isDegraded)
      const [ranked] = rankSegments([{ text }], query, tokenizer)
      if (isHit) expect(ranked!.tier).toBe('all')
      else expect(ranked!.tier).not.toBe('all')
    })
  })
}

describe('长串不退化', () => {
  /** 本机参考线：防正则回溯一类的退化，不当性能验收。 */
  const LIMIT_MS = 5_000
  const random = seeded(7)
  const name = () => Array.from({ length: 2 + random(3) }, (_, i) => {
    const w = Array.from({ length: 2 + random(5) }, () => String.fromCharCode(97 + random(26))).join('')
    return i === 0 ? w : w[0]!.toUpperCase() + w.slice(1)
  }).join('')
  const SIZE = 2 * 1024 * 1024
  const repeated = 'fooBar();'.repeat(Math.ceil(SIZE / 9))
  const distinct: string[] = []
  for (let length = 0; length < SIZE;) {
    const chunk = `${name()}.${name()}(${name()},${random(100)});`
    distinct.push(chunk)
    length += chunk.length
  }
  const base64 = Array.from({ length: 500 * 1024 }, () => B64_CHARS[random(64)]).join('')

  it.each([
    ['2 MB 重复调用的压缩代码', repeated],
    ['2 MB 名字各不相同的压缩代码（种子 7）', distinct.join('')],
    ['500 KB 标准 base64（种子 7）', base64],
  ] as const)('%s：columns 不抛错，在参考线内返回', async (_, text) => {
    const tokenizer = await tokenizerOf(fakeLoader, false)
    const start = performance.now()
    const columns = tokenizer.columns(text)
    const elapsed = performance.now() - start
    expect(columns.b.length).toBeGreaterThan(0)
    expect(elapsed).toBeLessThan(LIMIT_MS)
  })

  it('2 MB 重复调用的压缩代码只追加一份 foobar', async () => {
    const tokenizer = await tokenizerOf(fakeLoader, false)
    expect(tokenizer.columns(repeated).b.endsWith(sep(' ⌁ foobar foo bar'))).toBe(true)
    expect(tokenizer.columns(repeated).b.split(IDENTIFIER_GROUP_SEPARATOR)).toHaveLength(2)
  })
})

// 从真实收录入口进、经检索工具出：长消息里几个标识符连写时，按其中一个名字的另一种写法查。
const LOG = { info() {}, warn() {}, error() {} }
const turn = (seq: number) => event(seq, 'turn/start')
const logOf = (id: string, events: RawEvent[]): SessionLog => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events })

const catchups: DialogueCatchup[] = []
let dir: string
let store: DialogueRecordStore

interface IntakeMode { loader: JiebaLoader | undefined; isDegraded: boolean }

/** 按给定的会话日志走真实追库建库，记忆放进内存表；source 是检索来源，只查记忆时带原话。 */
async function world({ loader, isDegraded }: IntakeMode, logs: Record<string, SessionLog>, records: readonly MemoryRecord[], source: 'dialogue' | 'memory') {
  if (loader !== undefined) resetJieba(loader)
  else resetJieba()
  const tokenizer = await dialogueTokenizer(quiet)
  expect(tokenizer.degraded).toBe(isDegraded)
  const host = {
    readSessionLog: vi.fn(async (id: string) => logs[id] ?? null),
    sessionTitleOf: vi.fn(async (id: string) => `会话${id}`),
    archivedSessionIds: async () => null,
    listSessions: vi.fn(async () => Object.keys(logs).map(id => ({ id, cwd: '/proj', parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false }))),
    contextOf: vi.fn(async (): Promise<SearchContext> => ({ workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } })),
  }
  const noReview = new NoReviewList(dir)
  const workspacesOf = ownDirectory
  const catchup = new DialogueCatchup({
    keywordDir: dir, store, host, noReview, workspacesOf, tokenizer: async () => tokenizer, knownWorkspaces: async () => ['/proj'],
    isEnabled: () => true, sessionStore: '/sessions', log: LOG, now: () => 1000,
  })
  catchups.push(catchup)
  await catchup.advance(60_000)
  const memories = new MemoryStore(new InMemoryTable(), undefined, new InMemoryBatchKvTable())
  for (const r of records) await memories.put(r)
  const deps: SearchToolDeps = {
    store: memories, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    host, now: () => 1000, searchSource: () => source, memoryQuotes: () => source === 'memory',
    dialogue: { candidates: keywordCandidates(catchup, tokenizer), evidence: createDialogueEvidence(store), catchup, host, noReview, workspacesOf, hasBackgroundTimer: () => true, tokenizer: async () => tokenizer },
  }
  return deps
}

/** 每条正文各在一个会话里作为助手消息收录，建完库后按原话检索。 */
async function intake(mode: IntakeMode, texts: Record<string, string>) {
  const logs = Object.fromEntries(Object.entries(texts).map(([id, text]) => [id, logOf(id, [turn(10), assistant(11, text)])]))
  const deps = await world(mode, logs, [], 'dialogue')
  const context: SearchContext = { workspacePath: '/proj', session: { id: 'cur', lastSeq: 0 } }
  /** 检索工具给出的原话里有哪些会话、有没有「不是完整的词」的说明；同一查询在原话检索里各命中消息的档位。 */
  return async (query: string) => {
    const { dialogueText = '' } = await executeSearch({ query, source: 'dialogue' }, fakeExec(), deps)
    const found = await searchDialogue({ query }, context, deps.dialogue!)
    return {
      given: [...dialogueText.matchAll(/^会话(\S+) ·/gm)].map(m => m[1]),
      isSubstringOnly: dialogueText.includes(DIALOGUE_SUBSTRING_FALLBACK_NOTE),
      tiers: found.windows.flatMap(window => window.messages).flatMap(message => message.isHit ? [{ sessionId: message.sessionId, tier: message.tier }] : []),
    }
  }
}

/** 一个会话：每轮一问一答，第 i 轮从序号 10(i+1) 开始。 */
const rounds = (id: string, said: readonly string[]) => logOf(id, said.flatMap((text, i) => [turn(10 * (i + 1)), user(10 * (i + 1) + 1, text), assistant(10 * (i + 1) + 2, '好的')]))
/** 锚在第 i 轮的记忆，名字带 zebra 好让检索命中它。 */
const memoryAt = (id: string, sessionId: string, i: number, content: string): MemoryRecord => {
  const eventRange: [number, number] = [10 * (i + 1), 10 * (i + 1) + 2]
  return record({
    id, name: `zebra ${id}`, content, scope: 'workspace', workspacePath: '/proj',
    source: { sessionId, eventRange, sourceMode: 'user-explicit' },
    sourceTrail: [{ sessionId, eventRange, sourceMode: 'user-explicit', at: SOURCE_TIME + eventRange[0], change: 'create' }],
  })
}
/** 记忆下面附的原话，按行拆开。 */
async function quoteLines(deps: SearchToolDeps, id: string): Promise<string[]> {
  const { hits } = await executeSearch({ query: 'zebra' }, fakeExec(), deps)
  return (hits.find(hit => hit.id === id)?.quote ?? '').split('\n')
}

const intakeModes = [{ mode: '真实词典', loader: undefined, isDegraded: false }, { mode: '词典加载失败', loader: missingLoader, isDegraded: true }] as const

for (const { mode, ...intakeMode } of intakeModes) {
  describe(`${mode}：真实收录后检索`, () => {
    // 词典不可用时没有整词列，长名字按子串命中。
    const given = (sessionId: string) => ({
      given: [sessionId], isSubstringOnly: intakeMode.isDegraded, tiers: [{ sessionId, tier: intakeMode.isDegraded ? 'substring' : 'all' }],
    })
    beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'dialogue-identifier-runs-')); store = new DialogueRecordStore({ path: join(dir, 'db'), log: LOG }) })
    afterEach(async () => { for (const item of catchups.splice(0)) item.stop(); store.close(); await rm(dir, { recursive: true, force: true }) })

    it('长消息里多个标识符连写的三个例子都给出，有词典时按整词命中', async () => {
      const search = await intake(intakeMode, {
        two: `${'z '.repeat(490)}let k=cache.get(id);apply_backoff_limit();`,
        camel: `${'a+=1;'.repeat(200)}retryDelayMs();`,
        snake: `${'a+=1;'.repeat(200)}backoff_limit_ms;`,
      })
      expect(await search('applybackofflimit')).toEqual(given('two'))
      expect(await search('delay')).toEqual(given('camel'))
      expect(await search('backofflimitms')).toEqual(given('snake'))
    })

    it('长消息尾部的标识符跨过旧索引上限时，残片和完整名字都能查到', async () => {
      const search = await intake(intakeMode, { cut: `${'a='.repeat(9995)}total_timeout_ms;` })
      expect(await search('totaltime')).toEqual({ given: ['cut'], isSubstringOnly: true, tiers: [{ sessionId: 'cut', tier: 'substring' }] })
      expect(await search('totaltimeoutms')).toEqual(given('cut'))
    })

    it('出处判断不看追加的形式：较早一轮的长代码里同样有 get，不当推测出处，锚所在轮标出处待确认', async () => {
      const deps = await world(intakeMode, { g: rounds('g', [`${'y();'.repeat(20)}getPassword();`, 'operations']) }, [memoryAt('mem_g', 'g', 1, `${'x();'.repeat(20)}getTemperature();`)], 'memory')
      const lines = await quoteLines(deps, 'mem_g')
      expect(lines.some(line => line.includes('用户：operations〔'))).toBe(true)
      expect(lines).toContain(ANCHOR_TURN_MISMATCH_NOTE)
      expect(lines).not.toContain(GUESSED_SOURCE_MARK)
      expect(lines.join('\n')).not.toContain('getPassword')
    })

    it('出处判断不看追加的形式：记忆里长代码追加的形式不摊薄覆盖率，锚所在轮照常对得上', async () => {
      const deps = await world(intakeMode, { t: rounds('t', ['timeout']) }, [memoryAt('mem_t', 't', 0, `timeout ${'a+=1;'.repeat(20)}flushCache();`)], 'memory')
      const lines = await quoteLines(deps, 'mem_t')
      expect(lines.some(line => line.includes('用户：timeout〔'))).toBe(true)
      expect(lines).not.toContain(ANCHOR_TURN_MISMATCH_NOTE)
      expect(lines).not.toContain(GUESSED_SOURCE_MARK)
    })
  })
}
