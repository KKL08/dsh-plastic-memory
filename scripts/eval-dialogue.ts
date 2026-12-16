/**
 * 中文原话评估：自造日志经追库、收录、切段和分词进入临时 SQLite，记忆写入临时 FileTable。
 * 手动运行，不进 CI：
 *
 *   node scripts/eval-dialogue.ts
 *   node scripts/eval-dialogue.ts --rerank
 *   node scripts/eval-dialogue.ts --recall-only
 *   node scripts/eval-dialogue.ts --recall-only --all-only
 *
 * 先逐题校验生产权重下的对照路径与 executeSearch 完整输出同序，再按类别打印前五消息命中。
 * 权重对照只在 store.search 边界替换 weights，仍调用真实 SQLite 与生产排序、融合、装填。
 * 输出包含两种分词模式、两种来源、九组权重、预算复核、固定常量的跳过说明及逐题延迟。
 * 前五只取结构化消息中 matched 非空的独立命中；背景和记忆附带原话分别统计。
 * 普通题关闭工具结果，tool-result 题单独开启；--all-only 在数据库边界只放行原查询的全词表达式。
 * --recall-only 只运行同序自检和召回统计，不运行权重、预算与延迟对照。
 * 换说法只旁列；调参差异排除它。结果只打印到标准输出；只有 --record-expansions 把录下的扩查写回夹具。
 * 规则排序逐题计时五次；--rerank 留出重排比较入口，尚未接入模型。只有 --record-expansions 读 key、调模型。
 * 另报四项：答案消息进没进候选、答案所在轮的名次、最终文字里有没有答案句（不带和带已知裁剪阈值各一遍）、
 * 答案句出现在输出的哪一部分。形状样例另建一个库跑，单列一节。
 * 整句两类（before-anchor、paraphrase）的主读数来自录下的模型查询：每条不同的查询各成一题进主集合，
 * 另按次报一遍（一次调用里任一条查询给出答案就算给出）；手写整句只作对照，单列，不进任何合计。
 * 缺词题（missing-term）不进主集合，和对照题一样单列，行首标「缺词题（单列）」。
 * 召回读数（主结果、四项、按次、对照、缺词题、放宽两种读数、形状样例）不带和带扩查各报一遍，带扩查的行首标「带扩查」；
 * 权重、预算和延迟对照只跑不带扩查；--all-only 只放行原查询的全词表达式，扩查补搜查不到库，不跑带扩查那一遍。
 * 扩查的模型调用回放录下的文字，没有 key 也能跑；第一轮结果变了要补录：
 *
 *   node scripts/eval-dialogue.ts --recall-only --record-expansions
 *
 * --record-expansions 是补录：只给夹具里没有的请求调模型，已有的照旧回放；要重新采样某条，先删掉夹具里对应的条目。
 * 录制要两种分词都跑全才写回夹具，有一档跑不了（如词典不可用）就报错退出、不写回。
 * 扩查计时器在评测里永不到点：读数量的是扩查正常返回时的检索效果，不覆盖超时后退回第一轮的情形。
 * 带扩查时逐题的每条答案另记扩查去向（expansion.fate，定义见 expansionFateOf），每组补搜附候选数、答案名次和答案消息里出现的扩查词。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { FileTable } from '../src/storage/file-table.ts'
import { DialogueRecordStore } from '../src/storage/dialogue-records.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import type { RecallStats } from '../src/storage/schema.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { DialogueCatchup } from '../src/tools/dialogue-catchup.ts'
import { executeSearch, expandedRetrieval, renderSearchResult, type SearchToolDeps } from '../src/tools/search.ts'
import { executeSource, MESSAGE_REF_TEXT_CAP } from '../src/tools/source.ts'
import { searchDialogue, retrieveDialogue, createContextFilter, finishDialogue, listSessionTable, expansionPinnedCount, fusionInputOf, type DialogueFusionInput, type FinishedDialogue } from '../src/tools/dialogue-search.ts'
import { memoryBridgeCandidates, parseExpansionGroups, EXPANSION_LANE_WEIGHT, EXPANSION_FAILED_NOTE } from '../src/tools/query-expansion.ts'
import type { SemanticLlm } from '../src/governance/semantic-scan.ts'
import { findMemoryCandidates, type MemoryCandidate } from '../src/search/memory-candidates.ts'
import { memoryLane, quoteMemories, withDialogueSegments, type MemoryQuotes } from '../src/tools/memory-quotes.ts'
import { finalizeSearch } from '../src/tools/search-budget.ts'
import { segmentKey, fuseMessages, createSegmentRanker } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer, DIALOGUE_BM25_WEIGHTS } from '../src/search/dialogue-tokenizer.ts'
import { resetJieba } from '../src/search/jieba-segmenter.ts'
import { dialogueBudgetOf, dialogueNote, formatMessageRef } from '../src/search/dialogue-format.ts'
import { isSameAsMemory, memoryLabelOf, MEMORY_QUOTE_LIMIT, MEMORY_QUOTE_BUDGET_TOKENS } from '../src/search/memory-quotes.ts'
import { estimateTokens } from '../src/snapshot.ts'
import { messageText, type SessionLog } from '../src/session-log.ts'
import { DIALOGUE_EVAL_QUERIES as queries, DIALOGUE_EVAL_SESSIONS as sessions, DIALOGUE_EVAL_MEMORIES as memories, DIALOGUE_EVAL_CATEGORIES as categories, type DialogueEvalQuery, type EvalMemory, type EvalSession } from '../tests/fixtures/dialogue-eval.ts'
import { DIALOGUE_EVAL_RECORDED_CALLS as recordedCalls, isSentenceQuestion as isSentence, mainSetOf, perCallOf } from '../tests/fixtures/dialogue-eval-recorded.ts'
import { DIALOGUE_EVAL_EXPANSIONS as recordedExpansions, type RecordedExpansion } from '../tests/fixtures/dialogue-eval-expansions.ts'
import { DIALOGUE_SHAPE_QUERIES as shapeQueries, DIALOGUE_SHAPE_SESSIONS as shapeSessions, DIALOGUE_SHAPE_CATEGORIES as shapeCategories } from '../tests/fixtures/dialogue-eval-shapes.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../tests/helpers/in-memory-kv.ts'
import { record } from '../tests/helpers/record.ts'

type Source = 'dialogue' | 'both'
type Weights = readonly [number, number, number]
/** expansionGroups 和 answers[].expansion 只在这次检索扩查了时才有：模型给的几组关键词、这条答案的扩查去向。 */
type Row = { relaxed: boolean; partialThree: { tokens: number; given: number }; text: string; refs: string[]; backgroundRefs: string[]; attachedRefs: string[]; memoryIds: string[]; expansionGroups?: string[]; answers: Array<{ ref: string; candidateMessageRank: number; message?: { ref: string; text: string; tier: string }; matched: string[]; hitRank: number; background: boolean; attached: boolean; expansion?: AnswerExpansion }>; shape: AnswerShape[] }
/** 一组扩查词的补搜：候选几条、答案在其中的名次（不在为 0）、按产品分词这组里有哪些词出现在答案消息里。 */
type ExpansionRound = { group: string; candidates: number; rank: number; termsInAnswer: string[] }
type AnswerExpansion = { fate: ExpansionFate; rounds: ExpansionRound[] }
type Results = Map<string, Row>
/** 主题目和形状样例共用的题目外形。 */
type EvalQuery = Pick<DialogueEvalQuery, 'id' | 'query' | 'question' | 'answers' | 'distractors'> & { category: string; expectAbsent?: boolean }
/** 一条答案的四项读数；isGivenPruned 只在带裁剪阈值复跑后才有。 */
type AnswerShape = { ref: string; isCandidate: boolean; rank: number; position: AnswerPosition; isGiven: boolean; isGivenPruned?: boolean }

/** 评测用的已知裁剪阈值：取宿主缺省阈值 8192 的整数量级，检索按它算出的输出上限是 7600 字（不带阈值时是 8000 字）。 */
const EVAL_PRUNER_THRESHOLD_CHARS = 8000
/** 名次的单位：按融合后的消息名次统计。 */
const RANK_UNIT = 'message'
const RANK_TOP = 3
// 按引用展开的提示都以这半句引出（节选、省略、因长度省掉三种说明）。
const EXPAND_HINT = /memory_source 带上引用/u

const normalized = (text: string) => text.replace(/\n  /g, '\n').normalize('NFKC').replace(/\s/gu, '')
/**
 * 「答案给出来了」的唯一定义：渲染文字先还原消息折行的缩进，两边都做 NFKC 规范化、去掉全部空白，前者包含后者。
 * 只看工具的最终文字，不碰内部结构。
 */
export function isAnswerGiven(output: string, answerText: string): boolean {
  return normalized(output).includes(normalized(answerText))
}

export const EXPANSION_FATES = ['given', 'candidate-not-given', 'no-keywords', 'zero-candidates', 'terms-absent', 'not-candidate'] as const
export type ExpansionFate = (typeof EXPANSION_FATES)[number]
/**
 * 扩查了的检索里一条答案的去向，按 EXPANSION_FATES 的先后取第一个成立的：给出了；进了候选（第一轮或任一组补搜）但答案没给出，含消息已展示而答案所在的段没展示；
 * 模型没返回能解析的关键词；每组补搜都零候选；每组的词按产品分词都不出现在答案消息里；词出现了但答案不在任何一组的候选里。
 */
export function expansionFateOf(answer: { isGiven: boolean; isCandidate: boolean }, rounds: ReadonlyArray<Pick<ExpansionRound, 'candidates' | 'termsInAnswer'>>): ExpansionFate {
  if (answer.isGiven) return 'given'
  if (answer.isCandidate) return 'candidate-not-given'
  if (rounds.length === 0) return 'no-keywords'
  if (rounds.every(round => round.candidates === 0)) return 'zero-candidates'
  if (rounds.every(round => round.termsInAnswer.length === 0)) return 'terms-absent'
  return 'not-candidate'
}

export const ANSWER_POSITIONS = ['independent-hit', 'independent-neighbor', 'memory-quote', 'memory-body', 'none'] as const
export type AnswerPosition = (typeof ANSWER_POSITIONS)[number]
/**
 * 答案句出现在输出的哪一部分，按 ANSWER_POSITIONS 的先后取第一个成立的：独立原话里标了命中词的消息、
 * 独立原话里没标命中词的消息、附在记忆下面的原话、其余输出（记忆正文）、都没有。
 */
export function answerPosition(answerText: string, parts: { messages: ReadonlyArray<{ text: string; matched: readonly string[] }>; quoted: readonly string[]; output: string }): AnswerPosition {
  if (parts.messages.some(m => m.matched.length > 0 && isAnswerGiven(m.text, answerText))) return 'independent-hit'
  if (parts.messages.some(m => m.matched.length === 0 && isAnswerGiven(m.text, answerText))) return 'independent-neighbor'
  if (parts.quoted.some(text => isAnswerGiven(text, answerText))) return 'memory-quote'
  return isAnswerGiven(parts.output, answerText) ? 'memory-body' : 'none'
}
const exec = { signal: new AbortController().signal } as ToolRunContext
const log = { info() {}, warn() {}, error() {} }
let allOnly = false
const includesTools = (q: EvalQuery) => q.category === 'tool-result'
const key = (ref: { sessionId: string; seq: number }) => JSON.stringify([ref.sessionId, ref.seq])
const missingJieba = {
  async importJieba(): Promise<never> { throw Object.assign(new Error('分词包不可用'), { code: 'ERR_MODULE_NOT_FOUND' }) },
  readMainDictionary(): Uint8Array { throw new Error('回退模式不读词典') },
}

type ExpansionInput = { system: string; user: string }
/** 扩查请求的身份：系统提示和用户内容一起取 sha256，留前 16 位十六进制。 */
function expansionKeyOf(input: ExpansionInput): string {
  return createHash('sha256').update(JSON.stringify([input.system, input.user])).digest('hex').slice(0, 16)
}
/** 扩查模型的替身：本身就是一个模型调用，另外能取走这次检索里它回了什么。 */
export type ExpansionReplay = SemanticLlm & {
  /**
   * 取走上次 take 之后替身回过的文字，没被调用过为 undefined。其间有夹具里查不到、录制失败的，在这里抛出：
   * 产品里扩查出错会退回第一轮，评测不能让它悄悄退回。
   */
  take(): string | undefined
  /** 这次跑到过的请求，按首次出现的先后；录制时整份写回夹具。 */
  used(): RecordedExpansion[]
}
/** 按请求身份回放录下的文字；给了 record 时，夹具里没有的请求调它取一次并记下。 */
export function expansionReplay(entries: readonly RecordedExpansion[], record?: (input: ExpansionInput) => Promise<string>): ExpansionReplay {
  const known = new Map(entries.map(entry => [entry.request, entry]))
  const used = new Map<string, RecordedExpansion>()
  let pending: Array<{ text: string } | { error: unknown }> = []
  return {
    async complete(input) {
      try {
        const request = expansionKeyOf(input)
        let entry = known.get(request)
        if (entry === undefined) {
          if (record === undefined) throw new Error(`扩查夹具里没有这次请求（${request}）：第一轮检索的结果变了，用 --record-expansions 补录夹具里没有的请求（要重新采样某条，先删掉夹具里对应的条目）`)
          // 用户内容的第二行是这次检索的查询，记下来只为人读。
          entry = { request, query: input.user.split('\n')[1]!, text: await record(input) }
          known.set(request, entry)
        }
        used.set(request, entry)
        pending.push({ text: entry.text })
        return entry.text
      } catch (error) {
        pending.push({ error })
        throw error
      }
    },
    take() {
      const taken = pending
      pending = []
      for (const item of taken) if ('error' in item) throw item.error
      assert(taken.length <= 1, '一次检索最多扩查一次')
      const [item] = taken
      return item !== undefined && 'text' in item ? item.text : undefined
    },
    used: () => [...used.values()],
  }
}

/** 录制调的接口和模型：和产品里扩查默认用的一样是主对话那类对话模型，思考关掉，只要它直接给几行关键词。key 只从 RECORD_KEY_VAR 读，不落盘、不打印。 */
const RECORD_URL = 'https://api.deepseek.com/chat/completions'
const RECORD_MODEL = 'deepseek-flash'
const RECORD_KEY_VAR = 'DEEPSEEK_API_KEY'
/** 一次录制最多调几次模型（付费调用的硬上限）：现有题库约一百多个不同请求，留了余量；到顶就停。 */
const RECORD_CALL_CAP = 600
function recorder(key: string): (input: ExpansionInput) => Promise<string> {
  let calls = 0
  return async input => {
    if (++calls > RECORD_CALL_CAP) throw new Error(`录制已调 ${RECORD_CALL_CAP} 次模型，到上限停下`)
    const response = await fetch(RECORD_URL, { method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: RECORD_MODEL, thinking: { type: 'disabled' }, messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }] }) })
    if (!response.ok) throw new Error(`录制扩查失败：HTTP ${response.status}`)
    return ((await response.json()) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content
  }
}
/**
 * 有一档跑不了时：回放打印说明接着跑；录制报错退出。录制末尾按这次跑到的请求整份写回，少跑一档会把夹具写残。
 */
export function skipTier(note: string, isRecording: boolean): void {
  if (isRecording) throw new Error(`${note}：录制要两种分词都跑全，这次不写回夹具`)
  console.log(note)
}
/** 录下的请求整份写回夹具，文件头沿用现有的说明。 */
async function writeExpansions(entries: readonly RecordedExpansion[]) {
  const path = fileURLToPath(new URL('../tests/fixtures/dialogue-eval-expansions.ts', import.meta.url))
  const head = (await readFile(path, 'utf8')).split('export const DIALOGUE_EVAL_EXPANSIONS')[0]!
  const rows = entries.map(entry => `  { request: ${JSON.stringify(entry.request)}, query: ${JSON.stringify(entry.query)}, text: ${JSON.stringify(entry.text)} },\n`).join('')
  await writeFile(path, `${head}export const DIALOGUE_EVAL_EXPANSIONS: readonly RecordedExpansion[] = [\n${rows}]\n`)
}

/** 评测用的依赖：带扩查时另挂着它的模型替身，每次检索后取走替身回的文字。 */
type EvalDeps = SearchToolDeps & { replay?: ExpansionReplay }
/** 当前这一轮的用户消息在请求里的时间；只要固定，取在全部自造会话之后。 */
const QUESTION_AT = 3_000_000
/** 当前会话日志的替身：只有一轮，开头是用户问的原问题。 */
const questionLog = (id: string, question: string): SessionLog => ({ header: { id, isSeeded: false }, inheritedEventCount: 0, events: [
  { seq: 0, time: QUESTION_AT, type: 'turn/start', data: { turn: 0 } },
  { seq: 1, time: QUESTION_AT + 100, type: 'user/message', data: { id: 'question', role: 'user', content: [{ type: 'text', text: question }], source: { kind: 'user' } } },
] })
/**
 * 带上扩查（开着）：模型和当前会话的日志是进程边界，换成替身；没有另选扩查模型，计时永不到点（录制时模型慢也不超时）。
 * 请求怎么拼、关键词怎么解析、补搜、融合、收尾都走真实代码。日志替身按题在 queryDeps 里换上。
 */
export function withExpansion(deps: SearchToolDeps, replay: ExpansionReplay): EvalDeps {
  return { ...deps, replay, expansion: { isEnabled: () => true, selections: { getForCall: async () => undefined },
    host: { llmOf: () => replay, llmForRoute: () => null, modelCatalog: () => undefined, readSessionLog: async () => null },
    wait: () => new Promise(() => {}) } }
}

/**
 * 建评测环境：自造日志追进临时 SQLite，记忆写进临时 FileTable，返回不带扩查的检索依赖。调用方负责关库、删目录。
 */
export async function setup(root: string, fixture: { sessions: readonly EvalSession[]; memories: readonly EvalMemory[] } = { sessions, memories }) {
  const { sessions, memories } = fixture
  const tokenizer = await dialogueTokenizer({ log })
  const db = new DialogueRecordStore({ path: join(root, 'dialogue.sqlite'), log })
  const context = { workspacePath: root, session: { id: sessions[0]!.log.header.id!, lastSeq: sessions[0]!.log.events.at(-1)!.seq!, handle: { surface: { nodes: [] } } } }
  const host = {
    contextOf: async () => context,
    readSessionLog: async (id: string) => sessions.find(s => s.log.header.id === id)?.log ?? null,
    sessionTitleOf: async (id: string) => id,
    listSessions: async () => sessions.map(s => ({ id: s.log.header.id!, cwd: root, isSubagent: false, isLive: false })),
  }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspaceOf = async (cwd: string | undefined) => cwd
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspaceOf, tokenizer: async () => tokenizer,
    knownWorkspaces: async () => [root], isEnabled: () => true, sessionStore: join(root, 'sessions'), log })
  const ready = await catchup.beforeSearch({ sessionId: context.session.id, cwd: root, isSubagent: false }, 60_000, 60_000)
  assert(ready.kind === 'ready' && ready.coverage.queued === 0 && ready.isCaughtUp, '评测前必须收齐全部日志')
  const store = new MemoryStore(new FileTable({ root: join(root, 'memories'), stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable())
  for (const m of memories) await store.put(record({
    id: m.id, name: m.name, summary: m.summary, content: m.body, scope: 'workspace', workspacePath: root,
    source: { sessionId: m.sessionId, eventRange: m.eventRange, sourceMode: 'user-explicit' },
  }))
  const deps: SearchToolDeps = { store, host, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    tokenizer: { log }, searchSource: () => 'both', memoryQuotes: () => true,
    dialogue: { store: db, catchup, host, noReview, workspaceOf, tokenizer: async () => tokenizer, includeTools: () => false, hasBackgroundTimer: () => true } }
  return { db, deps, context, host, noReview, workspaceOf, tokenizer }
}

// 只替换真实数据库接受的参数；不复制召回或排序算法。
function variant(deps: EvalDeps, weights: Weights, budget = 1500): EvalDeps {
  const d = deps.dialogue!
  const store = d.store
  return { ...deps, dialogue: { ...d, budget: () => budget, store: {
    countMessages: store.countMessages.bind(store), countExcluded: store.countExcluded.bind(store), state: store.state.bind(store), session: store.session.bind(store), isQueued: store.isQueued.bind(store),
    segmentsOf: store.segmentsOf.bind(store), turnsOf: store.turnsOf.bind(store), neighborsOf: store.neighborsOf.bind(store),
    termHits: store.termHits.bind(store), indexedSegmentsOf: store.indexedSegmentsOf.bind(store),
    search: (gen, match, opts) => store.search(gen, match, { ...opts, weights }),
  } } }
}
// 全词对照只在查库边界屏蔽其他表达式；真实分词、计数、排序和装填照常调用。
async function queryDeps(q: EvalQuery, deps: EvalDeps): Promise<EvalDeps> {
  const d = deps.dialogue!
  const store = d.store
  const all = (await d.tokenizer()).match(q.query)?.all
  const { question } = q
  // 请求里「用户在当前这一轮说的话」：整句题给原问题，关键词题没有原问题，日志替身读不到这一轮，请求里就不出这部分。
  const expansion = deps.expansion && { ...deps.expansion, host: { ...deps.expansion.host, readSessionLog: async (id: string) => question === undefined ? null : questionLog(id, question) } }
  return { ...deps, ...(expansion ? { expansion } : {}), dialogue: { ...d, includeTools: () => includesTools(q), store: allOnly ? {
    countMessages: store.countMessages.bind(store), countExcluded: store.countExcluded.bind(store), state: store.state.bind(store), session: store.session.bind(store), isQueued: store.isQueued.bind(store),
    segmentsOf: store.segmentsOf.bind(store), turnsOf: store.turnsOf.bind(store), neighborsOf: store.neighborsOf.bind(store),
    termHits: store.termHits.bind(store), indexedSegmentsOf: store.indexedSegmentsOf.bind(store),
    search: (gen, match, opts) => match === all ? store.search(gen, match, opts) : [],
  } : store } }
}

/**
 * 跑一道题，再用同一批真实函数重建结构化路径，断言和工具的最终文字一致。扩查了的（替身被调用过），
 * 照产品的做法把模型回的关键词逐组补搜、和第一轮一起融合；关键词解析不出来时是第一轮加一句扩查没成。
 */
export async function runOne(q: EvalQuery, source: Source, base: EvalDeps): Promise<Row> {
  const deps = await queryDeps(q, base)
  const result = await executeSearch({ query: q.query, source, limit: 5 }, exec, deps)
  const expansionText = deps.replay?.take()
  const dialogueText = result.dialogueText
  assert(dialogueText !== undefined && !result.pathNote && !(['dialogue-unavailable', 'dialogue-timeout'] as const).some(code => dialogueText.includes(dialogueNote(code))), '原话路径必须成功')
  const text = renderSearchResult(result)
  const d = deps.dialogue!
  const context = await deps.host.contextOf(exec)
  const retrieval = await retrieveDialogue({ query: q.query }, context, d, createContextFilter(context))
  assert(retrieval.kind === 'ready', '结构化检索必须成功')
  const tokenizer = await d.tokenizer()
  let input: DialogueFusionInput = {}
  let quotes: MemoryQuotes = { quotes: [] }
  let shown: Array<{ record: MemoryRecord; isExcerpt: boolean }> = []
  let top: readonly MemoryCandidate[]
  if (source === 'dialogue') {
    top = await memoryBridgeCandidates({ query: q.query }, context.workspacePath, deps)
    const { lane } = memoryLane(top, q.query, { store: d.store, gen: retrieval.gen, tokenizer, allowed: retrieval.allowed })
    if (lane.items.length > 0) input = { memory: lane }
  } else {
    const found = await findMemoryCandidates({ query: q.query, scope: { kind: 'visible', workspacePath: context.workspacePath } }, deps)
    top = result.hits.map(hit => {
      const candidate = found.candidates.find(c => c.record.id === hit.id)
      assert(candidate, '展示的记忆应来自同一次候选口径')
      return candidate
    })
    const display = top.map((candidate, i) => ({ ...candidate, tier: found.isDirectHit && i === 0 ? 'all' as const : candidate.tier, isExcerpt: result.hits[i]!.isExcerpt === true }))
    shown = display
    quotes = await quoteMemories(display, q.query, context, {
      store: d.store, tokenizer: d.tokenizer, sessionTable: async () => (await listSessionTable(d)).table, isOutOfScope: id => d.catchup.isOutOfScope(id),
    }, retrieval.contextFilter, retrieval.gen)
    const blocks = quotes.quotes
    const { lane, related } = memoryLane(top, q.query, { store: d.store, gen: retrieval.gen, tokenizer, allowed: retrieval.allowed })
    for (const [i, block] of blocks.entries()) for (const turn of block?.turns ?? []) related.set(turn.key, top[i]!.record)
    input = {
      memory: lane, attached: new Set(blocks.flatMap(block => block?.turns.map(turn => turn.key) ?? [])),
      given: new Set(blocks.flatMap(block => block?.turns.flatMap(turn => turn.view.messages.map(message => segmentKey({ sessionId: turn.view.sessionId, seq: message.seq, segment: message.segment }))) ?? [])),
      related: new Map([...related].map(([turn, record]) => [turn, { label: memoryLabelOf(record), content: display.some(c => c.record === record && c.isExcerpt) ? undefined : record.content, memory: record }])),
    }
  }
  const groups = expansionText === undefined ? undefined : parseExpansionGroups(expansionText)
  // 补搜走产品的同一个函数；各路都没给出消息时它不带 expansions，每组的候选按空算。
  const expanded = groups?.length ? expandedRetrieval(groups, { retrieval, dialogue: d, ctx: context, tokenizer, input, top }) : undefined
  if (expanded) input = expanded.input
  const rounds = (groups ?? []).map((_, i) => ({ messages: input.expansions?.[i]?.order ?? [] }))
  let finished: FinishedDialogue = await finishDialogue(expanded?.retrieval ?? retrieval, d, input)
  if (groups?.length === 0) finished = { ...finished, notes: [...finished.notes, EXPANSION_FAILED_NOTE] }
  const blocks = quotes.quotes.map(block => block === undefined ? undefined : withDialogueSegments(block, finished.merged, undefined))
  const reconstructed = finalizeSearch({ ...result, dialogue: finished, hits: result.hits.map((hit, i) => {
    const { quote: _quote, ...plain } = hit
    const block = blocks[i]
    const record = shown[i]!.record
    return { ...plain, draft: { record, label: memoryLabelOf(record), form: shown[i]!.isExcerpt ? 'excerpt' as const : 'full' as const, full: hit.content, excerpt: hit.content, note: '', isPinned: false, ...(block === undefined ? {} : { quote: block }) } }
  }) }, undefined, renderSearchResult)
  assert.equal(renderSearchResult(reconstructed), text, `${q.id}/${source} 结构化路径必须与完整工具输出一致`)
  const messages = finished.windows.flatMap(window => window.messages.map(message => ({ ...message, text: message.segments.map(segment => segment.text).join('') })))
  const refs = [...new Set(messages.filter(message => message.matched.length > 0).map(key))]
  const backgroundRefs = [...new Set(messages.filter(message => message.matched.length === 0).map(key))]
  const attachedRefs = [...new Set(blocks.flatMap(block => block?.turns.flatMap(turn => turn.view.messages.map(message => key({ sessionId: turn.view.sessionId, seq: message.seq }))) ?? []))]
  const candidates = fuseMessages({ ...fusionInputOf(retrieval, input.expansions), expansions: input.expansions, memory: input.memory, originalQuery: retrieval.query, tokenizer, expansionWeight: EXPANSION_LANE_WEIGHT, pinnedCount: expansionPinnedCount(retrieval) })
  const quoted = blocks.flatMap(block => block?.turns.flatMap(turn => turn.view.messages.filter(message => !message.isSameAsMemory).map(message => message.text)) ?? [])
  // 每组补搜里答案的名次、按产品分词这组词有哪些出现在答案消息里（消息任一段命中就算）。
  const answerSegments = (answer: { sessionId: string; seq: number }) => d.store.segmentsOf(retrieval.gen, answer.sessionId, answer.seq, answer.seq)
  const roundsOf = (answer: { sessionId: string; seq: number }): ExpansionRound[] => (groups ?? []).map((group, i) => {
    const { terms, termMatches } = createSegmentRanker(group, tokenizer)
    const matches = answerSegments(answer).map(segment => termMatches(segment.text))
    return { group, candidates: rounds[i]!.messages.length, rank: rounds[i]!.messages.findIndex(message => key(message) === key(answer)) + 1,
      termsInAnswer: [...new Set(terms)].filter((_, t) => matches.some(match => match[t] !== 'none')) }
  })
  const shape = q.answers.map(answer => {
    const rank = candidates.findIndex(turn => turn.sessionId === answer.sessionId && turn.seq === answer.seq) + 1
    const isCandidate = [retrieval.messages, ...rounds.map(round => round.messages)].some(order => order.some(hit => key(hit) === key(answer)))
    assert(rank === 0 || isCandidate, `${q.id}/${source} 有名次的答案必须在候选里`)
    return { ref: key(answer), isCandidate, rank, position: answerPosition(answer.answerText, { messages, quoted, output: text }), isGiven: isAnswerGiven(text, answer.answerText) }
  })
  const capped = candidates.filter((message, index) => message.tier !== 'partial' || index < 3)
  // 记忆和扩查各路都已融进 candidates，只留三条后按一路原话装填。
  const cappedDialogue = await finishDialogue({ ...expanded?.retrieval ?? retrieval, messages: capped }, d, { ...input, memory: undefined, expansions: undefined })
  const cappedBlocks = quotes.quotes.map(block => block === undefined ? undefined : withDialogueSegments(block, cappedDialogue.merged, undefined))
  const cappedResult = finalizeSearch({ ...result, dialogue: cappedDialogue, hits: result.hits.map((hit, i) => ({ ...hit,
    draft: { record: shown[i]!.record, label: memoryLabelOf(shown[i]!.record), form: shown[i]!.isExcerpt ? 'excerpt' as const : 'full' as const,
      full: hit.content, excerpt: hit.content, note: '', isPinned: false, quote: cappedBlocks[i] },
  })) }, undefined, renderSearchResult)
  const cappedText = renderSearchResult(cappedResult)
  return { relaxed: retrieval.relaxation.isRelaxed, partialThree: { tokens: estimateTokens(cappedText), given: q.answers.filter(answer => isAnswerGiven(cappedText, answer.answerText)).length }, text, refs, backgroundRefs, attachedRefs, memoryIds: result.hits.map(hit => hit.id),
    ...(groups === undefined ? {} : { expansionGroups: groups }), shape, answers: q.answers.map(answer => {
    const index = candidates.findIndex(turn => turn.sessionId === answer.sessionId && turn.seq === answer.seq)
    const turn = candidates[index]
    const expansionRounds = groups === undefined ? undefined : roundsOf(answer)
    return {
      ref: key(answer), candidateMessageRank: index + 1,
      ...(turn === undefined ? {} : { message: { ref: key(turn), text: turn.segments.map(segment => segment.text).join(''), tier: turn.tier } }),
      matched: [...new Set(retrieval.messages.filter(row => key(row) === key(answer)).flatMap(row => row.matched))],
      hitRank: refs.indexOf(key(answer)) + 1, background: backgroundRefs.includes(key(answer)), attached: attachedRefs.includes(key(answer)),
      ...(expansionRounds === undefined ? {} : { expansion: { fate: expansionFateOf(shape.find(a => a.ref === key(answer))!, expansionRounds), rounds: expansionRounds } }),
    }
  }) }
}
async function run(deps: EvalDeps, source: Source, selected: readonly EvalQuery[]): Promise<Results> {
  const rows: Results = new Map()
  for (const q of selected) rows.set(q.id, await runOne(q, source, deps))
  return rows
}
const hit = (q: EvalQuery, row: Row) => q.answers.some(a => row.refs.slice(0, 5).includes(key(a)))
function metrics(rows: Results, selected: readonly EvalQuery[], baseline = rows) {
  const ids = (predicate: (q: EvalQuery, r: Row) => boolean) => selected.filter(q => predicate(q, rows.get(q.id)!)).map(q => q.id)
  return {
    n: selected.length, answerable: selected.filter(q => q.answers.length > 0).length, hit: ids(hit).length,
    backgroundAnswer: ids((q, r) => q.answers.some(a => r.backgroundRefs.includes(key(a)))),
    attachedAnswer: ids((q, r) => q.answers.some(a => r.attachedRefs.includes(key(a)))),
    added: ids((q, r) => hit(q, r) && !hit(q, baseline.get(q.id)!)),
    lost: ids((q, r) => !hit(q, r) && hit(q, baseline.get(q.id)!)),
    distractors: ids((q, r) => q.distractors?.some(a => r.refs.slice(0, 5).includes(key(a))) === true),
    falseReturn: ids((q, r) => q.answers.length === 0 && r.refs.length > 0),
    attachedFalseReturn: ids((q, r) => q.answers.length === 0 && r.attachedRefs.length > 0),
    memoryFalseReturn: ids((q, r) => q.answers.length === 0 && r.memoryIds.length > 0),
  }
}
/** 对照题：整句两类的手写整句，单独跑、单列，不进任何合计。 */
const controls = queries.filter(isSentence)
/** 缺词题：单列，不进主集合，主集合的构成和读数保持不变。 */
const missingTerms = queries.filter(q => q.category === 'missing-term')
/** 主集合：关键词题（不含缺词题）加录下的查询。 */
export const mainSet: readonly DialogueEvalQuery[] = mainSetOf(queries.filter(q => q.category !== 'missing-term'), recordedCalls)
const mainCategories = categories.filter(category => category !== 'missing-term')
const recordedIdOf = (questionId: string, query: string) => mainSet.find(q => q.id.startsWith(`${questionId}/r`) && q.query === query)!.id
const gated = mainSet.filter(q => q.category !== 'paraphrase')
const weightQueries = queries.filter(q => ['bigram', 'single-char', 'mixed', 'identifier', 'fullwidth'].includes(q.category))
const guards = queries.filter(q => ['cross-word', 'no-answer'].includes(q.category))

// 带已知裁剪阈值再跑一遍完整工具，只取最终文字判答案句还在不在；结构化读数沿用不带阈值那一遍。
async function withPruned(deps: EvalDeps, source: Source, selected: readonly EvalQuery[], rows: Results): Promise<Set<string>> {
  const pruned = { ...deps, host: { ...deps.host, toolResultPrunerOf: () => ({ config: { thresholdChars: EVAL_PRUNER_THRESHOLD_CHARS } }) } }
  const changed = new Set<string>()
  for (const q of selected) {
    const text = renderSearchResult(await executeSearch({ query: q.query, source, limit: 5 }, exec, await queryDeps(q, pruned)))
    pruned.replay?.take()
    const row = rows.get(q.id)!
    if (text !== row.text) changed.add(q.id)
    for (const [i, answer] of q.answers.entries()) row.shape[i]!.isGivenPruned = isAnswerGiven(text, answer.answerText)
  }
  return changed
}
/** 一组题的四项汇总，按答案计；changed 是带阈值时输出被收尾改过的题。 */
function shapeMetrics(rows: Results, selected: readonly EvalQuery[], changed: ReadonlySet<string>) {
  const answers = selected.flatMap(q => rows.get(q.id)!.shape.map(shape => ({ id: q.id, ...shape })))
  const ids = (predicate: (a: (typeof answers)[number]) => boolean) => [...new Set(answers.filter(predicate).map(a => a.id))]
  return {
    questions: selected.length, answers: answers.length,
    candidate: answers.filter(a => a.isCandidate).length, rankTop3: answers.filter(a => a.rank >= 1 && a.rank <= RANK_TOP).length,
    given: answers.filter(a => a.isGiven).length, givenPruned: answers.filter(a => a.isGivenPruned).length,
    positions: Object.fromEntries(ANSWER_POSITIONS.map(p => [p, answers.filter(a => a.position === p).length])),
    prunedChanged: selected.filter(q => changed.has(q.id)).length,
    notCandidate: ids(a => !a.isCandidate), notGiven: ids(a => !a.isGiven), notGivenPruned: ids(a => !a.isGivenPruned),
  }
}
/**
 * 四项读数：按类别汇总（预期给不出的另起一行）、合计、逐题，结构和最终文字对不上的逐题打印；
 * lead 印在每行行首，withTotals 为 false 时不打合计（对照题不进任何合计）。
 */
async function printShapes(label: string, deps: EvalDeps, source: Source, selected: readonly EvalQuery[], groups: readonly string[], rows: Results, { lead = [], withTotals = true }: { lead?: readonly string[]; withTotals?: boolean } = {}) {
  const changed = await withPruned(deps, source, selected, rows)
  const expected = selected.filter(q => q.expectAbsent !== true)
  const absent = selected.filter(q => q.expectAbsent === true)
  for (const category of groups) {
    console.log(...lead, '新增指标', label, category, JSON.stringify(shapeMetrics(rows, expected.filter(q => q.category === category), changed)))
    if (absent.some(q => q.category === category)) console.log(...lead, '新增指标（预期给不出）', label, category, JSON.stringify(shapeMetrics(rows, absent.filter(q => q.category === category), changed)))
  }
  if (withTotals) console.log(...lead, '新增指标', label, '合计', JSON.stringify(shapeMetrics(rows, expected, changed)))
  if (withTotals && absent.length > 0) console.log(...lead, '新增指标（预期给不出）', label, '合计', JSON.stringify(shapeMetrics(rows, absent, changed)))
  for (const q of selected) {
    const shape = rows.get(q.id)!.shape
    console.log(...lead, '逐题新增', JSON.stringify({ label, id: q.id, category: q.category, ...(q.expectAbsent ? { expectAbsent: true } : {}), rankUnit: RANK_UNIT, answers: shape }))
    for (const a of shape) {
      const isPlaced = a.position !== 'none'
      if (isPlaced !== a.isGiven || isPlaced !== a.isGivenPruned) console.log(...lead, '位置与最终文字对不上', JSON.stringify({ label, id: q.id, ...a }))
    }
  }
}

/**
 * 按次读数，逐题用 perCallOf 算：given 按现行输出判，givenPartialThree 换用缺词命中只留三条时的输出判。
 */
function perCall(rows: Results, selected: readonly DialogueEvalQuery[]) {
  const counts = selected.map(q => {
    const rowOf = (query: string) => rows.get(recordedIdOf(q.id, query))!
    const current = perCallOf(recordedCalls, q.id, query => rowOf(query).shape.some(a => a.isGiven))
    const partialThree = perCallOf(recordedCalls, q.id, query => rowOf(query).partialThree.given > 0)
    return { id: q.id, category: q.category, ...current, givenPartialThree: partialThree.given }
  })
  const sum = (items: typeof counts) => Object.fromEntries((['calls', 'noSearch', 'memoryOnly', 'denominator', 'given', 'givenPartialThree'] as const).map(k => [k, items.reduce((n, c) => n + c[k], 0)]))
  return { questions: counts, categories: [...new Set(selected.map(q => q.category))].map(category => ({ category, ...sum(counts.filter(c => c.category === category)) })) }
}

// 补找接入后替换此步骤，返回相同的逐题结果，再用同一指标出表。
type Supplement = (deps: SearchToolDeps, source: Source) => Promise<Results>
async function supplementTable(strategy: Supplement | undefined, deps: SearchToolDeps, baseline: Results) {
  if (!strategy) { console.log('补找未实现，跳过'); return }
  console.log('补找', metrics(await strategy(deps, 'both'), gated, baseline))
}

// 将来适配器在检索候选形成后接入排序，固定关键词头部，只接收候选编号。
// 凭据选择复用 scripts/host-contract/test-model.ts 的 resolveTestModel；客户端走宿主路由。
// 此处不探测环境变量；模型调用失败交回规则结果，失败耗时仍计入。
type SortStep = { name: string; run(q: DialogueEvalQuery): Promise<Row> }
async function latencyTable(steps: SortStep[]) {
  const samples: Array<{ id: string; step: string; repeat: number; ms: number; failed: boolean; hit: boolean }> = []
  for (const q of mainSet) for (let repeat = 0; repeat < 5; repeat++) {
    const ordered = [...steps.slice(repeat % steps.length), ...steps.slice(0, repeat % steps.length)]
    for (const step of ordered) {
      const start = performance.now()
      let failed = false
      let row: Row
      try { row = await step.run(q) }
      catch (error) {
        if (step === steps[0]) throw error
        failed = true; row = await steps[0]!.run(q)
      }
      samples.push({ id: q.id, step: step.name, repeat, ms: performance.now() - start, failed, hit: hit(q, row) })
    }
  }
  for (const q of mainSet) for (const step of steps) {
    const values = samples.filter(s => s.id === q.id && s.step === step.name)
    const times = values.map(s => s.ms).sort((a, b) => a - b)
    console.log('延迟', JSON.stringify({ id: q.id, step: step.name, medianMs: times[2], p95Ms: times[4], samples: values }))
  }
}

async function main() {
  const { values } = parseArgs({ options: { rerank: { type: 'boolean', default: false }, 'recall-only': { type: 'boolean', default: false }, 'all-only': { type: 'boolean', default: false }, 'record-expansions': { type: 'boolean', default: false } } })
  allOnly = values['all-only']
  // 请求里的原话带时间，按本地时区格式化；固定时区，录下的请求身份才在别的机器上对得上。
  process.env.TZ = 'UTC'
  const isRecording = values['record-expansions']
  const apiKey = process.env[RECORD_KEY_VAR]
  if (isRecording && !apiKey) throw new Error(`录制扩查要在环境变量 ${RECORD_KEY_VAR} 里给 key`)
  // 录制按这次跑到的请求整份写回；--all-only 不跑带扩查，一起用会把夹具写空。
  if (isRecording && allOnly) throw new Error('--record-expansions 不和 --all-only 一起用')
  const expansionModes = allOnly ? [false] : [false, true]
  const replay = expansionReplay(recordedExpansions, isRecording ? recorder(apiKey!) : undefined)
  console.log('统计口径', JSON.stringify({ allOnly, defaultTools: false, toolQuestions: mainSet.filter(includesTools).map(q => q.id), top: 5, hitIdentity: 'DialogueMessage.matched', attached: 'separate', background: 'excluded',
    mainSet: { total: mainSet.length, keyword: mainSet.filter(q => !isSentence(q)).length, recorded: mainSet.filter(isSentence).length, recordedCalls: recordedCalls.length }, controls: controls.length,
    missingTerms: missingTerms.length, expansion: { compared: expansionModes.map(isExpanded => isExpanded ? '带扩查' : '不带扩查'), replayed: recordedExpansions.length, isRecording, userMessage: '整句题给原问题，关键词题不带' } }))
  console.log('新增指标口径', JSON.stringify({ unit: 'answer', candidate: 'retrieval.messages 里有答案消息（带扩查时含扩查各组补搜的候选）', rankUnit: RANK_UNIT, rankTop: RANK_TOP,
    given: 'NFKC、去全部空白后最终文字包含 answerText', prunerThresholdChars: EVAL_PRUNER_THRESHOLD_CHARS, positions: ANSWER_POSITIONS, expectAbsent: 'separate' }))
  for (const mode of ['dictionary', 'fallback'] as const) {
    resetJieba(mode === 'fallback' ? missingJieba : undefined)
    const root = await mkdtemp(join(tmpdir(), 'dialogue-eval-'))
    let env: Awaited<ReturnType<typeof setup>> | undefined
    try {
      env = await setup(root)
      if (mode === 'dictionary' && env.tokenizer.degraded) { skipTier('词典不可用，跳过词典档', isRecording); continue }
      const { db, context, host, noReview, workspaceOf } = env
      const deps: EvalDeps = env.deps
      const byExpansion = new Map<boolean, Map<Source, Results>>()
      for (const isExpanded of expansionModes) {
        const runDeps = isExpanded ? withExpansion(deps, replay) : deps
        const lead = isExpanded ? ['带扩查'] : []
        const baselines = new Map<Source, Results>()
        byExpansion.set(isExpanded, baselines)
        for (const source of ['dialogue', 'both'] as const) {
          const baseline = await run(runDeps, source, [...mainSet, ...controls, ...missingTerms])
          const control = await run(variant(runDeps, DIALOGUE_BM25_WEIGHTS), source, [...mainSet, ...controls, ...missingTerms])
          for (const q of [...mainSet, ...controls, ...missingTerms]) assert.deepEqual(control.get(q.id), baseline.get(q.id), `${mode}/${source}/${q.id} 同序自检`)
          baselines.set(source, baseline)
        }
        console.log(...lead, `同序自检通过：${mode}，两来源各 ${mainSet.length} 题主集合加 ${controls.length} 题对照、${missingTerms.length} 道缺词题`)
        for (const [source, baseline] of baselines) {
          console.log(...lead, '主结果', mode, source)
          for (const category of mainCategories) console.log(...lead, category, JSON.stringify(metrics(baseline, mainSet.filter(q => q.category === category))))
          console.log(...lead, '工具结果题单列', mode, source, JSON.stringify(metrics(baseline, mainSet.filter(includesTools))))
          for (const q of mainSet) {
            const { shape: _shape, ...row } = baseline.get(q.id)!
            console.log(...lead, '逐题', JSON.stringify({ mode, source, id: q.id, category: q.category, query: q.query, includeTools: includesTools(q), ...row, hit: hit(q, baseline.get(q.id)!) }))
          }
          console.log(...lead, '两者相对只查原话', JSON.stringify(metrics(baseline, gated, baselines.get('dialogue')!)))
          await printShapes(`${mode} ${source}`, runDeps, source, mainSet, mainCategories, baseline, { lead })
          const calls = perCall(baseline, controls)
          for (const row of calls.questions) console.log(...lead, '按次', mode, source, JSON.stringify(row))
          for (const row of calls.categories) console.log(...lead, '按次', mode, source, JSON.stringify(row))
          const controlCategories = [...new Set(controls.map(q => q.category))]
          for (const category of controlCategories) console.log(...lead, '对照（手写整句）', '前五命中', mode, source, category, JSON.stringify(metrics(baseline, controls.filter(q => q.category === category))))
          await printShapes(`${mode} ${source}`, runDeps, source, controls, controlCategories, baseline, { lead: [...lead, '对照（手写整句）'], withTotals: false })
          const missingLead = [...lead, '缺词题（单列）']
          console.log(...missingLead, '前五命中', mode, source, JSON.stringify(metrics(baseline, missingTerms)))
          for (const q of missingTerms) {
            const { shape: _shape, ...row } = baseline.get(q.id)!
            console.log(...missingLead, '逐题', JSON.stringify({ mode, source, id: q.id, category: q.category, query: q.query, ...row, hit: hit(q, baseline.get(q.id)!) }))
          }
          await printShapes(`${mode} ${source}`, runDeps, source, missingTerms, ['missing-term'], baseline, { lead: missingLead, withTotals: false })
          const relaxed = mainSet.filter(q => baseline.get(q.id)!.relaxed)
          for (const rule of ['windows', 'partial-three']) console.log(...lead, '放宽两种读数', JSON.stringify({ mode, source, rule, relaxed: relaxed.length, total: mainSet.length,
            tokens: relaxed.reduce((n, q) => n + (rule === 'windows' ? estimateTokens(baseline.get(q.id)!.text) : baseline.get(q.id)!.partialThree.tokens), 0),
            answers: relaxed.reduce((n, q) => n + q.answers.length, 0), given: relaxed.reduce((n, q) => n + (rule === 'windows' ? baseline.get(q.id)!.shape.filter(a => a.isGiven).length : baseline.get(q.id)!.partialThree.given), 0) }))
          // 权重、预算对照量的是排序参数，只跑不带扩查。
          if (values['recall-only'] || isExpanded) continue
          for (const b of [1, 2, 3]) for (const c of [0.5, 1, 2]) {
            const rows = await run(variant(deps, [4, b, c]), source, [...weightQueries, ...guards])
            console.log('权重', mode, source, `4/${b}/${c}`, JSON.stringify({ score: metrics(rows, weightQueries, baseline), guards: metrics(rows, guards, baseline) }))
          }
          const small = await run(variant(deps, DIALOGUE_BM25_WEIGHTS, 1000), source, mainSet)
          console.log('预算', mode, source, JSON.stringify({ configured: 1000, effective: dialogueBudgetOf(1000), score: metrics(small, gated, baseline) }))
          console.log('预算', mode, source, JSON.stringify({ configured: 1500, effective: dialogueBudgetOf(1500), score: metrics(baseline, gated, small) }))
        }
      }
      if (values['recall-only']) continue
      for (const budget of [1000, 1500]) {
        let maxUsed = 0, evidence = 0, expanded = 0, maxChars = 0
        for (const q of mainSet) {
          const result = await searchDialogue({ query: q.query }, context, (await queryDeps(q, variant(deps, DIALOGUE_BM25_WEIGHTS, budget))).dialogue!)
          assert.equal(result.kind, 'ready')
          assert((result.fill?.usedTokens ?? 0) <= dialogueBudgetOf(budget))
          maxUsed = Math.max(maxUsed, result.fill?.usedTokens ?? 0)
          const messages = result.windows.flatMap(window => window.messages.map(message => ({ ...message, text: message.segments.map(segment => segment.text).join('') })))
          if (q.category !== 'paraphrase' && q.answers.some(a => messages.some(m => m.matched.length > 0 && key(a) === key(m) && m.text.includes(messageText(sessions.find(s => s.log.header.id === a.sessionId)!.log.events.find(e => e.seq === a.seq)!)!.text.split('\n').at(-1)!)))) evidence++
          for (const m of messages) {
            const out = await executeSource({ messageRef: formatMessageRef(m) }, context, { store: deps.store, host, noReview, workspaceOf, dialogueStore: db, isDialogueEnabled: () => true, dialogueToolResults: () => includesTools(q) })
            assert.equal(out.kind, 'ok')
            if (out.kind === 'ok') {
              const original = messageText(sessions.find(s => s.log.header.id === m.sessionId)!.log.events.find(e => e.seq === m.seq)!)!.text
              assert(out.lines.some(line => line.replace(/\n  /g, '\n').includes(original.slice(0, MESSAGE_REF_TEXT_CAP))), '展开应保留目标消息边界内的正文')
            }
            expanded++
          }
          for (const a of q.answers) {
            const text = messageText(sessions.find(s => s.log.header.id === a.sessionId)!.log.events.find(e => e.seq === a.seq)!)!.text
            maxChars = Math.max(maxChars, text.length)
          }
        }
        console.log('预算复核', JSON.stringify({ mode, configured: budget, effective: dialogueBudgetOf(budget), maxUsed, evidence, expanded, expansionCap: MESSAGE_REF_TEXT_CAP, maxAnswerChars: maxChars }))
      }
      for (const q of queries.filter(q => q.category === 'near-verbatim')) {
        const m = memories.find(m => m.id === q.anchorMemoryId)!
        const a = q.answers[0]!
        const text = messageText(sessions.find(s => s.log.header.id === a.sessionId)!.log.events.find(e => e.seq === a.seq)!)!.text
        console.log('去重现状', q.id, isSameAsMemory(text, m.body))
      }
      console.log(`带原话条数 2/3/4/5：固定 MEMORY_QUOTE_LIMIT=${MEMORY_QUOTE_LIMIT}，无参数入口，跳过对照；附原话预算固定 ${MEMORY_QUOTE_BUDGET_TOKENS}，不向下取整。`)
      console.log('相似度 0.90/0.95/0.98：生产只按 NFKC、小写、去空白后完全相等判断，阈值对照跳过。')
      await supplementTable(undefined, deps, byExpansion.get(false)!.get('both')!)
      console.log('未提供模型，跳过重排对比')
      console.log('重排开关', values.rerank ? '开启，等待模型适配器' : '关闭，仅规则排序')
      await latencyTable([{ name: '规则排序', run: q => runOne(q, 'both', deps) }])
    } finally {
      env?.db.close()
      resetJieba()
      await rm(root, { recursive: true, force: true })
    }
  }
  // 形状样例自带会话、没有记忆，另建一个库，不和六十八道题的库混在一起。
  for (const mode of ['dictionary', 'fallback'] as const) {
    resetJieba(mode === 'fallback' ? missingJieba : undefined)
    const root = await mkdtemp(join(tmpdir(), 'dialogue-eval-shapes-'))
    let env: Awaited<ReturnType<typeof setup>> | undefined
    try {
      env = await setup(root, { sessions: shapeSessions, memories: [] })
      if (mode === 'dictionary' && env.tokenizer.degraded) { skipTier('词典不可用，跳过形状样例词典档', isRecording); continue }
      for (const isExpanded of expansionModes) for (const source of ['dialogue', 'both'] as const) {
        const runDeps = isExpanded ? withExpansion(env.deps, replay) : env.deps
        const lead = isExpanded ? ['带扩查'] : []
        const rows = await run(runDeps, source, shapeQueries)
        // 答案给不出时，模型只能按引用去看后面那条长回答。
        for (const q of shapeQueries.filter(q => q.category === 'neighbor-far')) assert(EXPAND_HINT.test(rows.get(q.id)!.text), `${mode}/${source}/${q.id} 最终输出应有按引用展开的提示`)
        console.log(...lead, '形状样例', mode, source)
        for (const category of shapeCategories) console.log(...lead, '形状样例前五命中', mode, source, category, JSON.stringify(metrics(rows, shapeQueries.filter(q => q.category === category))))
        await printShapes(`形状 ${mode} ${source}`, runDeps, source, shapeQueries, shapeCategories, rows, { lead })
      }
    } finally {
      env?.db.close()
      resetJieba()
      await rm(root, { recursive: true, force: true })
    }
  }
  const used = replay.used()
  console.log('扩查回放', JSON.stringify({ requests: used.length, recorded: recordedExpansions.length, unused: recordedExpansions.filter(entry => !used.some(u => u.request === entry.request)).length }))
  if (isRecording) await writeExpansions(used)
}
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main()
