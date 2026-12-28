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
 * 换说法只旁列；调参差异排除它。结果只打印到标准输出。
 * 规则排序逐题计时五次；--rerank 留出重排比较入口，尚未接入模型。
 * 另报四项：答案消息进没进候选、答案所在轮的名次、最终文字里有没有答案句（不带和带已知裁剪阈值各一遍）、
 * 答案句出现在输出的哪一部分。形状样例另建一个库跑，单列一节。
 * 整句两类（before-anchor、paraphrase）的主读数来自录下的模型查询：每条不同的查询各成一题进主集合，
 * 另按次报一遍（一次调用里任一条查询给出答案就算给出）；手写整句只作对照，单列，不进任何合计。
 * 缺词题（missing-term）不进主集合，和对照题一样单列，行首标「缺词题（单列）」。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ProjectAttributor } from '../src/capabilities/project-attribution.ts'
import { FileTable } from '../src/storage/file-table.ts'
import { DialogueRecordStore } from '../src/storage/dialogue-records.ts'
import { MemoryStore } from '../src/store.ts'
import type { MemoryRecord } from '../src/record-schema.ts'
import type { RecallStats } from '../src/storage/schema.ts'
import { buildTypeRegistry } from '../src/type-registry.ts'
import { DialogueCatchup } from '../src/tools/dialogue-catchup.ts'
import { executeSearch, renderSearchResult, type SearchToolDeps } from '../src/tools/search.ts'
import { executeSource, MESSAGE_REF_TEXT_CAP } from '../src/tools/source.ts'
import { searchDialogue, retrieveDialogue, createContextFilter, finishDialogue, listSessionTable, fusionInputOf, type DialogueFusionInput, type DialogueSearchDeps, type FinishedDialogue } from '../src/tools/dialogue-search.ts'
import { memoryBridgeCandidates } from '../src/tools/memory-bridge.ts'
import { findMemoryCandidates, type MemoryCandidate } from '../src/search/memory-candidates.ts'
import { memoryLane, quoteMemories, withDialogueSegments, type MemoryQuotes } from '../src/tools/memory-quotes.ts'
import { finalizeSearch } from '../src/tools/search-budget.ts'
import { segmentKey, fuseMessages } from '../src/search/dialogue-rank.ts'
import { dialogueTokenizer, DIALOGUE_BM25_WEIGHTS } from '../src/search/dialogue-tokenizer.ts'
import { resetJieba } from '../src/search/jieba-segmenter.ts'
import { dialogueBudgetOf, dialogueNote, formatMessageRef } from '../src/search/dialogue-format.ts'
import { isSameAsMemory, memoryLabelOf, MEMORY_QUOTE_LIMIT } from '../src/search/memory-quotes.ts'
import { estimateTokens } from '../src/snapshot.ts'
import { messageText } from '../src/session-log.ts'
import { DIALOGUE_EVAL_QUERIES as queries, DIALOGUE_EVAL_SESSIONS as sessions, DIALOGUE_EVAL_MEMORIES as memories, DIALOGUE_EVAL_CATEGORIES as categories, type DialogueEvalQuery, type EvalMemory, type EvalSession } from '../tests/fixtures/dialogue-eval.ts'
import { DIALOGUE_EVAL_RECORDED_CALLS as recordedCalls, isSentenceQuestion as isSentence, mainSetOf, perCallOf } from '../tests/fixtures/dialogue-eval-recorded.ts'
import { DIALOGUE_SHAPE_QUERIES as shapeQueries, DIALOGUE_SHAPE_SESSIONS as shapeSessions, DIALOGUE_SHAPE_CATEGORIES as shapeCategories } from '../tests/fixtures/dialogue-eval-shapes.ts'
import { InMemoryKvTable, InMemoryBatchKvTable } from '../tests/helpers/in-memory-kv.ts'
import { record } from '../tests/helpers/record.ts'
import { readsOf } from '../tests/helpers/session-reads.ts'
import { createIndexedCandidates, type DialogueCandidateStore } from '../src/search/dialogue-candidates.ts'
import { createDialogueEvidence } from '../src/search/dialogue-evidence.ts'

type Source = 'dialogue' | 'both'
type Weights = readonly [number, number, number]
type Row = { relaxed: boolean; partialThree: { tokens: number; given: number }; text: string; refs: string[]; backgroundRefs: string[]; attachedRefs: string[]; memoryIds: string[]; answers: Array<{ ref: string; candidateMessageRank: number; message?: { ref: string; text: string; tier: string }; matched: string[]; hitRank: number; background: boolean; attached: boolean }>; shape: AnswerShape[] }
type Results = Map<string, Row>
/** 主题目和形状样例共用的题目外形。 */
type EvalQuery = Pick<DialogueEvalQuery, 'id' | 'query' | 'question' | 'answers' | 'distractors'> & { category: string; expectAbsent?: boolean }
/** 一条答案的四项读数；isGivenPruned 只在带裁剪阈值复跑后才有。 */
type AnswerShape = { ref: string; isCandidate: boolean; rank: number; position: AnswerPosition; isGiven: boolean; isGivenPruned?: boolean }

/** 评测用的已知裁剪阈值：取宿主缺省阈值 8192 的整数量级。按它留余量后是 7600 字，仍高过配置的默认上限，所以带不带阈值输出上限都是 7500 字。 */
const EVAL_PRUNER_THRESHOLD_CHARS = 8000
/** 名次的单位：按融合后的消息名次统计。 */
const RANK_UNIT = 'message'
const RANK_TOP = 3
const EXPAND_HINT = 'memory_source 带上这个引用读整条'

const normalized = (text: string) => text.replace(/\n  /g, '\n').normalize('NFKC').replace(/\s/gu, '')
/**
 * 「答案给出来了」的唯一定义：渲染文字先还原消息折行的缩进，两边都做 NFKC 规范化、去掉全部空白，前者包含后者。
 * 只看工具的最终文字，不碰内部结构。
 */
export function isAnswerGiven(output: string, answerText: string): boolean {
  return normalized(output).includes(normalized(answerText))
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
/** 评测的检索依赖：另带着查候选用的库，按题换掉查库方法后重建候选提供方。 */
interface EvalDeps extends SearchToolDeps { dialogue: DialogueSearchDeps & { store: DialogueCandidateStore } }
const withStore = <T extends DialogueSearchDeps>(dialogue: T, store: DialogueCandidateStore) => ({ ...dialogue, store, candidates: createIndexedCandidates({ store, tokenizer: dialogue.tokenizer }) })
let allOnly = false
const includesTools = (q: EvalQuery) => q.category === 'tool-result'
const key = (ref: { sessionId: string; seq: number }) => JSON.stringify([ref.sessionId, ref.seq])
const missingJieba = {
  async importJieba(): Promise<never> { throw Object.assign(new Error('分词包不可用'), { code: 'ERR_MODULE_NOT_FOUND' }) },
  readMainDictionary(): Uint8Array { throw new Error('回退模式不读词典') },
}

/**
 * 建评测环境：自造日志追进临时 SQLite，记忆写进临时 FileTable，返回检索依赖。调用方负责关库、删目录。
 */
export async function setup(root: string, fixture: { sessions: readonly EvalSession[]; memories: readonly EvalMemory[] } = { sessions, memories }) {
  const { sessions, memories } = fixture
  const tokenizer = await dialogueTokenizer({ log })
  const db = new DialogueRecordStore({ path: join(root, 'dialogue.sqlite'), log })
  const context = { workspacePath: root, session: { id: sessions[0]!.log.header.id!, lastSeq: sessions[0]!.log.events.at(-1)!.seq!, ...readsOf({ surface: { nodes: [] } }) } }
  const host = {
    contextOf: async () => context,
    readSessionLog: async (id: string) => sessions.find(s => s.log.header.id === id)?.log ?? null,
    sessionTitleOf: async (id: string) => id,
    archivedSessionIds: async () => null,
    listSessions: async () => sessions.map(s => ({ id: s.log.header.id!, cwd: root, parentSessionId: undefined, delegationDepth: 0, isSubagent: false, isLive: false })),
  }
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const workspacesOf: ProjectAttributor['ofListed'] = async sessions => sessions.map(s => s.cwd)
  const catchup = new DialogueCatchup({ store: db, host, noReview, workspacesOf, tokenizer: async () => tokenizer,
    knownWorkspaces: async () => [root], isEnabled: () => true, sessionStore: join(root, 'sessions'), log })
  const ready = await catchup.beforeSearch({ sessionId: context.session.id, workspacePath: root, isSubagent: false }, 60_000, 60_000)
  assert(ready.kind === 'ready' && ready.coverage.queued === 0 && ready.isCaughtUp, '评测前必须收齐全部日志')
  const store = new MemoryStore(new FileTable({ root: join(root, 'memories'), stats: new InMemoryKvTable<RecallStats>() }), undefined, new InMemoryBatchKvTable())
  for (const m of memories) await store.put(record({
    id: m.id, name: m.name, summary: m.summary, content: m.body, scope: 'workspace', workspacePath: root,
    source: { sessionId: m.sessionId, eventRange: m.eventRange, sourceMode: 'user-explicit' },
  }))
  const deps: EvalDeps = { store, host, registry: buildTypeRegistry({ template: 'coding', customTypes: {} }),
    tokenizer: { log }, searchSource: () => 'both', memoryQuotes: () => true,
    dialogue: { store: db, candidates: createIndexedCandidates({ store: db, tokenizer: async () => tokenizer }), evidence: createDialogueEvidence(db), catchup, host, noReview, workspacesOf, tokenizer: async () => tokenizer, includeTools: () => false, hasBackgroundTimer: () => true } }
  return { db, deps, context, host, noReview, workspacesOf, tokenizer }
}

// 只替换真实数据库接受的参数；不复制召回或排序算法。
// budget 缺省不传：和产品默认一样不单独按 token 限，自检才是拿两份相同配置互相比。
export function variant(deps: EvalDeps, weights: Weights, budget?: number): EvalDeps {
  const d = deps.dialogue
  const store = d.store
  return { ...deps, dialogue: withStore({ ...d, budget: () => budget }, {
    countMessages: store.countMessages.bind(store), countExcluded: store.countExcluded.bind(store), termHits: store.termHits.bind(store),
    search: (gen, match, opts) => store.search(gen, match, { ...opts, weights }),
  }) }
}
// 全词对照只在查库边界屏蔽其他表达式；真实分词、计数、排序和装填照常调用。
async function queryDeps(q: EvalQuery, deps: EvalDeps): Promise<EvalDeps> {
  const d = deps.dialogue
  const store = d.store
  const all = (await d.tokenizer()).match(q.query)?.all
  return { ...deps, dialogue: withStore({ ...d, includeTools: () => includesTools(q) }, allOnly ? {
    countMessages: store.countMessages.bind(store), countExcluded: store.countExcluded.bind(store), termHits: store.termHits.bind(store),
    search: (gen, match, opts) => match === all ? store.search(gen, match, opts) : [],
  } : store) }
}

/**
 * 跑一道题，再用同一批真实函数重建结构化路径，断言和工具的最终文字一致。
 */
export async function runOne(q: EvalQuery, source: Source, base: EvalDeps): Promise<Row> {
  const deps = await queryDeps(q, base)
  const result = await executeSearch({ query: q.query, source, limit: 5 }, exec, deps)
  const dialogueText = result.dialogueText
  assert(dialogueText !== undefined && !result.pathNote && !(['dialogue-unavailable', 'dialogue-timeout'] as const).some(code => dialogueText.includes(dialogueNote(code))), '原话路径必须成功')
  const text = renderSearchResult(result)
  const d = deps.dialogue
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
    const { lane } = memoryLane(top, q.query, { evidence: retrieval.evidence, tokenizer, allowed: retrieval.allowed })
    if (lane.items.length > 0) input = { memory: lane }
  } else {
    const found = await findMemoryCandidates({ query: q.query, scope: { kind: 'visible', workspacePath: context.workspacePath, usesGlobal: true } }, deps)
    top = result.hits.map(hit => {
      const candidate = found.candidates.find(c => c.record.id === hit.id)
      assert(candidate, '展示的记忆应来自同一次候选口径')
      return candidate
    })
    const display = top.map((candidate, i) => ({ ...candidate, tier: found.isDirectHit && i === 0 ? 'all' as const : candidate.tier, isExcerpt: result.hits[i]!.isExcerpt === true }))
    shown = display
    quotes = await quoteMemories(display, q.query, context, {
      evidence: d.evidence, tokenizer: d.tokenizer, sessionTable: async () => (await listSessionTable(d)).table, isOutOfScope: id => d.catchup.isOutOfScope(id),
    }, retrieval.contextFilter, retrieval.evidence)
    const blocks = quotes.quotes
    const { lane, related } = memoryLane(top, q.query, { evidence: retrieval.evidence, tokenizer, allowed: retrieval.allowed })
    for (const [i, block] of blocks.entries()) for (const turn of block?.turns ?? []) related.set(turn.key, top[i]!.record)
    input = {
      memory: lane, attached: new Set(blocks.flatMap(block => block?.turns.map(turn => turn.key) ?? [])),
      given: new Set(blocks.flatMap(block => block?.turns.flatMap(turn => turn.view.messages.map(message => segmentKey({ sessionId: turn.view.sessionId, seq: message.seq, segment: message.segment }))) ?? [])),
      related: new Map([...related].map(([turn, record]) => [turn, { label: memoryLabelOf(record), content: display.some(c => c.record === record && c.isExcerpt) ? undefined : record.content, memory: record }])),
    }
  }
  const finished: FinishedDialogue = await finishDialogue(retrieval, d, input)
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
  const candidates = fuseMessages({ ...fusionInputOf(retrieval), memory: input.memory })
  const quoted = blocks.flatMap(block => block?.turns.flatMap(turn => turn.view.messages.filter(message => !message.isSameAsMemory).map(message => message.text)) ?? [])
  const shape = q.answers.map(answer => {
    const rank = candidates.findIndex(turn => turn.sessionId === answer.sessionId && turn.seq === answer.seq) + 1
    const isCandidate = retrieval.messages.some(hit => key(hit) === key(answer))
    assert(rank === 0 || isCandidate, `${q.id}/${source} 有名次的答案必须在候选里`)
    return { ref: key(answer), isCandidate, rank, position: answerPosition(answer.answerText, { messages, quoted, output: text }), isGiven: isAnswerGiven(text, answer.answerText) }
  })
  const capped = candidates.filter((message, index) => message.tier !== 'partial' || index < 3)
  // 记忆名次都已融进 candidates，只留三条后按一路原话装填。
  const cappedDialogue = await finishDialogue({ ...retrieval, messages: capped }, d, { ...input, memory: undefined })
  const cappedBlocks = quotes.quotes.map(block => block === undefined ? undefined : withDialogueSegments(block, cappedDialogue.merged, undefined))
  const cappedResult = finalizeSearch({ ...result, dialogue: cappedDialogue, hits: result.hits.map((hit, i) => ({ ...hit,
    draft: { record: shown[i]!.record, label: memoryLabelOf(shown[i]!.record), form: shown[i]!.isExcerpt ? 'excerpt' as const : 'full' as const,
      full: hit.content, excerpt: hit.content, note: '', isPinned: false, quote: cappedBlocks[i] },
  })) }, undefined, renderSearchResult)
  const cappedText = renderSearchResult(cappedResult)
  return { relaxed: retrieval.relaxation.isRelaxed, partialThree: { tokens: estimateTokens(cappedText), given: q.answers.filter(answer => isAnswerGiven(cappedText, answer.answerText)).length }, text, refs, backgroundRefs, attachedRefs, memoryIds: result.hits.map(hit => hit.id),
    shape, answers: q.answers.map(answer => {
    const index = candidates.findIndex(turn => turn.sessionId === answer.sessionId && turn.seq === answer.seq)
    const turn = candidates[index]
    return {
      ref: key(answer), candidateMessageRank: index + 1,
      ...(turn === undefined ? {} : { message: { ref: key(turn), text: turn.segments.map(segment => segment.text).join(''), tier: turn.tier } }),
      matched: [...new Set(retrieval.messages.filter(row => key(row) === key(answer)).flatMap(row => row.matched))],
      hitRank: refs.indexOf(key(answer)) + 1, background: backgroundRefs.includes(key(answer)), attached: attachedRefs.includes(key(answer)),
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
type Supplement = (deps: EvalDeps, source: Source) => Promise<Results>
async function supplementTable(strategy: Supplement | undefined, deps: EvalDeps, baseline: Results) {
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
  const { values } = parseArgs({ options: { rerank: { type: 'boolean', default: false }, 'recall-only': { type: 'boolean', default: false }, 'all-only': { type: 'boolean', default: false } } })
  allOnly = values['all-only']
  // 固定时区，让原话中的时间在不同机器上显示一致。
  process.env.TZ = 'UTC'
  console.log('统计口径', JSON.stringify({ allOnly, defaultTools: false, toolQuestions: mainSet.filter(includesTools).map(q => q.id), top: 5, hitIdentity: 'DialogueMessage.matched', attached: 'separate', background: 'excluded',
    mainSet: { total: mainSet.length, keyword: mainSet.filter(q => !isSentence(q)).length, recorded: mainSet.filter(isSentence).length, recordedCalls: recordedCalls.length }, controls: controls.length,
    missingTerms: missingTerms.length }))
  console.log('新增指标口径', JSON.stringify({ unit: 'answer', candidate: 'retrieval.messages 里有答案消息', rankUnit: RANK_UNIT, rankTop: RANK_TOP,
    given: 'NFKC、去全部空白后最终文字包含 answerText', prunerThresholdChars: EVAL_PRUNER_THRESHOLD_CHARS, positions: ANSWER_POSITIONS, expectAbsent: 'separate' }))
  for (const mode of ['dictionary', 'fallback'] as const) {
    resetJieba(mode === 'fallback' ? missingJieba : undefined)
    const root = await mkdtemp(join(tmpdir(), 'dialogue-eval-'))
    let env: Awaited<ReturnType<typeof setup>> | undefined
    try {
      env = await setup(root)
      if (mode === 'dictionary' && env.tokenizer.degraded) { console.log('词典不可用，跳过词典档'); continue }
      const { db, context, host, noReview, workspacesOf } = env
      const deps: EvalDeps = env.deps
      const baselines = new Map<Source, Results>()
      for (const source of ['dialogue', 'both'] as const) {
        const baseline = await run(deps, source, [...mainSet, ...controls, ...missingTerms])
        const control = await run(variant(deps, DIALOGUE_BM25_WEIGHTS), source, [...mainSet, ...controls, ...missingTerms])
        for (const q of [...mainSet, ...controls, ...missingTerms]) assert.deepEqual(control.get(q.id), baseline.get(q.id), `${mode}/${source}/${q.id} 同序自检`)
        baselines.set(source, baseline)
      }
      console.log(`同序自检通过：${mode}，两来源各 ${mainSet.length} 题主集合加 ${controls.length} 题对照、${missingTerms.length} 道缺词题`)
      for (const [source, baseline] of baselines) {
        console.log('主结果', mode, source)
        for (const category of mainCategories) console.log(category, JSON.stringify(metrics(baseline, mainSet.filter(q => q.category === category))))
        console.log('工具结果题单列', mode, source, JSON.stringify(metrics(baseline, mainSet.filter(includesTools))))
        for (const q of mainSet) {
          const { shape: _shape, ...row } = baseline.get(q.id)!
          console.log('逐题', JSON.stringify({ mode, source, id: q.id, category: q.category, query: q.query, includeTools: includesTools(q), ...row, hit: hit(q, baseline.get(q.id)!) }))
        }
        console.log('两者相对只查原话', JSON.stringify(metrics(baseline, gated, baselines.get('dialogue')!)))
        await printShapes(`${mode} ${source}`, deps, source, mainSet, mainCategories, baseline)
        const calls = perCall(baseline, controls)
        for (const row of calls.questions) console.log('按次', mode, source, JSON.stringify(row))
        for (const row of calls.categories) console.log('按次', mode, source, JSON.stringify(row))
        const controlCategories = [...new Set(controls.map(q => q.category))]
        for (const category of controlCategories) console.log('对照（手写整句）', '前五命中', mode, source, category, JSON.stringify(metrics(baseline, controls.filter(q => q.category === category))))
        await printShapes(`${mode} ${source}`, deps, source, controls, controlCategories, baseline, { lead: ['对照（手写整句）'], withTotals: false })
        const missingLead = ['缺词题（单列）']
        console.log(...missingLead, '前五命中', mode, source, JSON.stringify(metrics(baseline, missingTerms)))
        for (const q of missingTerms) {
          const { shape: _shape, ...row } = baseline.get(q.id)!
          console.log(...missingLead, '逐题', JSON.stringify({ mode, source, id: q.id, category: q.category, query: q.query, ...row, hit: hit(q, baseline.get(q.id)!) }))
        }
        await printShapes(`${mode} ${source}`, deps, source, missingTerms, ['missing-term'], baseline, { lead: missingLead, withTotals: false })
        const relaxed = mainSet.filter(q => baseline.get(q.id)!.relaxed)
        for (const rule of ['windows', 'partial-three']) console.log('放宽两种读数', JSON.stringify({ mode, source, rule, relaxed: relaxed.length, total: mainSet.length,
          tokens: relaxed.reduce((n, q) => n + (rule === 'windows' ? estimateTokens(baseline.get(q.id)!.text) : baseline.get(q.id)!.partialThree.tokens), 0),
          answers: relaxed.reduce((n, q) => n + q.answers.length, 0), given: relaxed.reduce((n, q) => n + (rule === 'windows' ? baseline.get(q.id)!.shape.filter(a => a.isGiven).length : baseline.get(q.id)!.partialThree.given), 0) }))
        if (values['recall-only']) continue
        for (const b of [1, 2, 3]) for (const c of [0.5, 1, 2]) {
          const rows = await run(variant(deps, [4, b, c]), source, [...weightQueries, ...guards])
          console.log('权重', mode, source, `4/${b}/${c}`, JSON.stringify({ score: metrics(rows, weightQueries, baseline), guards: metrics(rows, guards, baseline) }))
        }
        const small = await run(variant(deps, DIALOGUE_BM25_WEIGHTS, 1000), source, mainSet)
        console.log('预算', mode, source, JSON.stringify({ configured: 1000, effective: dialogueBudgetOf(1000), score: metrics(small, gated, baseline) }))
        console.log('预算', mode, source, JSON.stringify({ configured: 1500, effective: dialogueBudgetOf(1500), score: metrics(baseline, gated, small) }))
      }
      if (values['recall-only']) continue
      for (const budget of [1000, 1500]) {
        let maxUsed = 0, evidence = 0, expanded = 0, maxChars = 0
        for (const q of mainSet) {
          const result = await searchDialogue({ query: q.query }, context, (await queryDeps(q, variant(deps, DIALOGUE_BM25_WEIGHTS, budget))).dialogue)
          assert.equal(result.kind, 'ready')
          assert((result.fill?.usedTokens ?? 0) <= dialogueBudgetOf(budget))
          maxUsed = Math.max(maxUsed, result.fill?.usedTokens ?? 0)
          const messages = result.windows.flatMap(window => window.messages.map(message => ({ ...message, text: message.segments.map(segment => segment.text).join('') })))
          if (q.category !== 'paraphrase' && q.answers.some(a => messages.some(m => m.matched.length > 0 && key(a) === key(m) && m.text.includes(messageText(sessions.find(s => s.log.header.id === a.sessionId)!.log.events.find(e => e.seq === a.seq)!)!.text.split('\n').at(-1)!)))) evidence++
          for (const m of messages) {
            const out = await executeSource({ messageRef: formatMessageRef(m) }, context, { store: deps.store, host, noReview, workspacesOf, dialogueEvidence: createDialogueEvidence(db), isDialogueEnabled: () => true, dialogueToolResults: () => includesTools(q) })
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
      console.log(`带原话条数 2/3/4/5：固定 MEMORY_QUOTE_LIMIT=${MEMORY_QUOTE_LIMIT}，无参数入口，跳过对照；附原话的字数上限跟着整次输出上限走，这里没有输出上限，不限。`)
      console.log('相似度 0.90/0.95/0.98：生产只按 NFKC、小写、去空白后完全相等判断，阈值对照跳过。')
      await supplementTable(undefined, deps, baselines.get('both')!)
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
      if (mode === 'dictionary' && env.tokenizer.degraded) { console.log('词典不可用，跳过形状样例词典档'); continue }
      for (const source of ['dialogue', 'both'] as const) {
        const rows = await run(env.deps, source, shapeQueries)
        // 答案给不出时，模型只能按引用去看后面那条长回答。
        for (const q of shapeQueries.filter(q => q.category === 'neighbor-far')) assert(rows.get(q.id)!.text.includes(EXPAND_HINT), `${mode}/${source}/${q.id} 最终输出应有按引用展开的提示`)
        console.log('形状样例', mode, source)
        for (const category of shapeCategories) console.log('形状样例前五命中', mode, source, category, JSON.stringify(metrics(rows, shapeQueries.filter(q => q.category === category))))
        await printShapes(`形状 ${mode} ${source}`, env.deps, source, shapeQueries, shapeCategories, rows)
      }
    } finally {
      env?.db.close()
      resetJieba()
      await rm(root, { recursive: true, force: true })
    }
  }
}
if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) await main()
