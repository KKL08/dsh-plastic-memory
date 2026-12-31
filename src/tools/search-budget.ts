import type { CallHandle } from '../capabilities/call.ts'
import type { ToolResultLimit } from '../capabilities/tool-result-limit.ts'
import type { MemoryRecord } from '../record-schema.ts'
import { formatIndexLine } from '../index-line.ts'
import { DIALOGUE_AS_DATA_NOTE, DIALOGUE_QUOTE_TAG, memoryQuoteStatus } from '../search/dialogue-format.ts'
import { repeatedConditions } from '../search/search-conditions.ts'
import { finalQuoteBlock, quoteMessageTexts, quoteSegments, renderQuoteBlock, type MemoryQuoteBlock } from './memory-quotes.ts'
import { renderDialogueSearch, type FinishedDialogue, type FullDialogueSegment } from './dialogue-search.ts'
import { historyPageNote, type HistoryListing, type HistoryVersionInfo } from './search-history.ts'
import { MATCH_BASIS, memoryPageNote, pageNote, type SearchHit, type TopicBrowse, type TopicRef } from './search.ts'

/**
 * memory_search 的输出预算：宿主在上下文压力下会把超过阈值的旧工具结果裁成头尾两段，
 * 检索把自己的输出压在阈值以下，模型拿到的就是完整的结果。量长度按宿主的口径（文字的 Unicode 码点数）。
 */

/** 宿主工具结果裁剪服务的阈值：没有这个服务、阈值已知、读不出来（取服务抛错或值不合法）。 */
export type PrunerThreshold = { kind: 'none' } | { kind: 'known'; chars: number } | { kind: 'unknown' }

/** 预算下限：宿主阈值或配置的上限再低也不跟着降，低于它时一次检索连三四条节选都放不下。 */
export const SEARCH_BUDGET_FLOOR_CHARS = 3000
/** 预算比宿主阈值少留的比例，给说明行、换行这些量不准的部分留余地。 */
const SEARCH_BUDGET_MARGIN = 0.05
/**
 * 配置项 search.outputCharBudget 的默认值，也是它读到坏值时用的值、阈值读不出时的封顶值。
 * 低于宿主缺省阈值 8192 留余量后的 7782：用宿主自带预设时，不改配置也不会被裁。
 */
export const SEARCH_OUTPUT_DEFAULT_CHARS = 7500

/**
 * 读一次宿主裁剪服务的阈值。read 返回服务对象（没有时 undefined），可能抛错（配置重启的瞬间）；
 * 抛错和阈值不是正整数都按读不出，检索照常进行。
 */
export function readPrunerThreshold(read: () => unknown): PrunerThreshold {
  let service: unknown
  try {
    service = read()
  } catch {
    return { kind: 'unknown' }
  }
  if (service === undefined) return { kind: 'none' }
  const chars = (service as { config?: { thresholdChars?: unknown } } | null)?.config?.thresholdChars
  return typeof chars === 'number' && Number.isInteger(chars) && chars > 0 ? { kind: 'known', chars } : { kind: 'unknown' }
}

/** 这么长的输出超过已知阈值，会被宿主裁掉；没有裁剪服务、阈值读不出时为假。 */
const isOverPruner = (threshold: PrunerThreshold | undefined, outputChars: number) => threshold?.kind === 'known' && outputChars > threshold.chars

/**
 * 一次输出里给了全文的原话段登不登记进账本，memory_search 自己的输出和旁听到的宿主会话工具的结果都按它判。
 * 超过已知阈值的不登记：会被宿主裁掉，不能等阈值调高后再当成完整给过。阈值读不出的也不登记：
 * 账本只存了那次输出的长度，阈值之后变大会把当时被裁掉的内容当成给过。
 */
export const canRecordSegments = (threshold: PrunerThreshold, outputChars: number): boolean =>
  threshold.kind !== 'unknown' && !isOverPruner(threshold, outputChars)

/**
 * 配置里检索输出上限的规范值：不是有限数按默认 7500；有限数向下取整，低于下限按下限，高于默认照用。
 * 值来自用户可手改的配置文件，schema 收下 NaN、±Infinity，所以在这里规范化；设置页显示的也是这个值。
 */
export function outputCharBudgetOf(configured: unknown): number {
  if (typeof configured !== 'number' || !Number.isFinite(configured)) return SEARCH_OUTPUT_DEFAULT_CHARS
  return Math.max(SEARCH_BUDGET_FLOOR_CHARS, Math.floor(configured))
}

/**
 * 这次检索输出的上限（码点）。检索和健康报告共用这一个算法，见 searchBudgetFor。configured 传配置里的原值。
 */
export function searchBudgetOf(threshold: PrunerThreshold, configured: unknown): number {
  return searchBudgetFor(threshold, configured).chars
}

/** 预算低于它时，降级说明里提一句上限偏低：放不下三条 2000 字左右的全文。 */
const LOW_BUDGET_CHARS = 6000
/** 健康报告建议的阈值下限：预算按它算正好是低预算线。 */
export const SUGGESTED_THRESHOLD_CHARS = 6316
/** 宿主裁剪时换进中间的标记有多少码点；建议配置时头尾保留量加上它不能超过阈值。 */
export const PRUNE_MARKER_CHARS = 39
/** 宿主工具结果裁剪阈值，以及按它算出的检索输出上限（码点）：上限偏低、调阈值有用时给健康报告的那一条。 */
export interface LowSearchBudget { thresholdChars: number; budgetChars: number }
/**
 * 阈值已知、上限偏低并且调阈值有用时给健康报告的那一条：上限低于低预算线、是阈值压的（上限低于配置上限）。
 * 其余情况（含没有服务、读不出、上限就是用户自己设的配置上限）为 undefined。configured 传配置里的原值。
 */
export function lowSearchBudgetOf(threshold: PrunerThreshold, configured: unknown): LowSearchBudget | undefined {
  return thresholdLimitedLow(searchBudgetFor(threshold, configured))
}

/** 宿主阈值留出余量后，一次输出最多能有多少字。 */
const charsWithin = (thresholdChars: number) => Math.floor((1 - SEARCH_BUDGET_MARGIN) * thresholdChars)

/**
 * 组一次检索的预算：输出上限、读到的阈值、配置上限的规范值。configured 传配置里的原值，规范化在这里做。
 * 输出上限：阈值已知时取配置上限和阈值留余量后的较小值，不低于下限；确实没有裁剪服务时就是配置上限；
 * 有服务但阈值读不出时，配置上限再按 7500 封顶：真实阈值可能是宿主缺省的 8192，写大的配置会让输出长过它被裁掉。
 */
export function searchBudgetFor(threshold: PrunerThreshold, configured: unknown): SearchBudget {
  const limit = outputCharBudgetOf(configured)
  const chars = threshold.kind === 'known'
    ? Math.max(SEARCH_BUDGET_FLOOR_CHARS, Math.min(limit, charsWithin(threshold.chars)))
    : threshold.kind === 'unknown' ? Math.min(limit, SEARCH_OUTPUT_DEFAULT_CHARS) : limit
  return { chars, threshold, configuredChars: limit }
}

/** 放得下 limit 字所需的宿主阈值；除法有浮点误差，回算差一个字时加 1。 */
function thresholdFor(limit: number): number {
  const chars = Math.ceil(limit / (1 - SEARCH_BUDGET_MARGIN))
  return charsWithin(chars) < limit ? chars + 1 : chars
}

/** 调宿主阈值的结果：不需要调、调成了、没调成（reason 给日志用）。 */
export type ThresholdRaise = { result: 'unneeded' | 'ok' } | { result: 'failed'; reason: string }

/**
 * 用户把检索输出上限设到宿主阈值允许的量以上时，把宿主裁剪服务的阈值调到刚好够用。只调高，不调低，也不恢复。
 * configured 传配置里的原值；没有高过默认的一律不调，宿主阈值再低也由检索自己缩短输出。
 * 宿主的 config 是深冻结的，只能整份换掉；宿主没有承诺可以这样改，所以换完再读一次，读到够用的值才算成。
 */
export function raisePrunerThreshold(read: () => unknown, configured: unknown): ThresholdRaise {
  const limit = outputCharBudgetOf(configured)
  if (limit <= SEARCH_OUTPUT_DEFAULT_CHARS) return { result: 'unneeded' }
  const before = readPrunerThreshold(read)
  if (before.kind === 'unknown') return { result: 'failed', reason: '读不出裁剪服务现在的阈值' }
  if (before.kind === 'none' || charsWithin(before.chars) >= limit) return { result: 'unneeded' }
  const needed = thresholdFor(limit)
  try {
    const service = read() as { config: object }
    service.config = { ...service.config, thresholdChars: needed }
  } catch (error) {
    return { result: 'failed', reason: `换不了裁剪服务的配置：${String(error)}` }
  }
  const after = readPrunerThreshold(read)
  return after.kind === 'known' && after.chars >= needed ? { result: 'ok' } : { result: 'failed', reason: '换了裁剪服务的配置，读回来的阈值仍不够' }
}

/** 没调成时记日志的函数：同一种原因只记一次，每次检索都会试，不该刷屏。 */
export function thresholdRaiseWarner(log: { warn(message: string): void }): (reason: string) => void {
  const warned = new Set<string>()
  return (reason) => {
    if (warned.has(reason)) return
    warned.add(reason)
    log.warn(`[plastic-memory] 没能调高 DeepSeek Harness 的工具结果裁剪阈值，检索输出按它现在允许的量给：${reason}`)
  }
}

/**
 * 先调宿主阈值、再读阈值组预算：检索和设置页的查询都走这里，设置页显示的上限就是检索实际用的。
 * 宿主没给读取入口（纯逻辑测试）时为 undefined，不限长度。
 */
export function prepareSearchBudget(
  host: Partial<ToolResultLimit>, exec: CallHandle, configured: unknown, onRaiseFailed?: (reason: string) => void,
): { raise: ThresholdRaise; budget: SearchBudget } | undefined {
  if (host.toolResultPrunerOf === undefined) return undefined
  const read = () => host.toolResultPrunerOf!(exec)
  const raise = raisePrunerThreshold(read, configured)
  if (raise.result === 'failed') onRaiseFailed?.(raise.reason)
  return { raise, budget: searchBudgetFor(readPrunerThreshold(read), configured) }
}

/**
 * 「上限偏低、调阈值有用」的唯一判定：健康报告那一行和降级说明里「当前上限偏低」那句都按它。
 * 上限等于配置上限时是用户自己设的，调高阈值不会让它变大，不提示。
 */
function thresholdLimitedLow(budget: SearchBudget): LowSearchBudget | undefined {
  if (budget.threshold.kind !== 'known') return undefined
  const isLow = budget.chars < LOW_BUDGET_CHARS && budget.chars < budget.configuredChars
  return isLow
    ? { thresholdChars: budget.threshold.chars, budgetChars: budget.chars }
    : undefined
}

/** 头行里的摘要、主题浏览里的名称和摘要、无命中说明缩短到这么多码点。 */
const SHORTENED_TEXT_CHARS = 60
/** 零条结果时说明最多留这么多码点：外部可写的主题名、类型名可能很长。 */
const ZERO_RESULT_NOTE_CHARS = 300

/** 文字的长度，口径同宿主裁剪：Unicode 码点数。 */
function codePointLength(text: string): number {
  let n = 0
  for (const _ of text) n++
  return n
}

/** 超过 max 码点时截到 max 个、末尾加省略号。 */
function clipped(text: string, max: number): string {
  const points = Array.from(text)
  return points.length > max ? `${points.slice(0, max).join('')}…` : text
}

/** 一条命中正文的形态：全文、节选、说明句（全文已在上下文里）、只给头行。 */
export type BodyForm = 'full' | 'excerpt' | 'note' | 'head'

/** 执行器交给收尾的一条命中：几种形态的正文都备好，收尾只往下降。 */
export interface HitDraft {
  form: BodyForm
  /** 遮盖后的全文。 */
  full: string
  /** 遮盖后的节选（带省略标记）。 */
  excerpt: string
  /** 说明句形态的正文。 */
  note: string
  /** 按 id 直达的那条：正文给全文，不受输出上限影响。 */
  isPinned: boolean
  /** 检索取到的那份记录（未遮盖）：判附原话里哪段和正文相同、独立原话从略都按它。 */
  record: MemoryRecord
  /** 这条记忆在「出处同」里的名称。 */
  label: string
  /** 附的原话，渲染留到收尾。 */
  quote?: MemoryQuoteBlock
}

/** 主题浏览一行的原料：遮盖后的记录、文件路径、陈旧标注。 */
export interface BrowseRowDraft { record: MemoryRecord; file?: string; note: string }

/** 记忆一路这一页的位置：翻页说明按本页实际给出的条数重算。 */
export interface MemoryPage {
  total: number
  offset: number
  isTopic: boolean
  /** 结果里有非全命中、换 match: all 会少一些。 */
  hasAllHint: boolean
  /** 两者都查、翻到第二页及以后：只翻记忆。 */
  isMemoriesOnly?: boolean
  /** 同上，且原话的连搜名额不够再劝人搜原话。 */
  isShortOfDialogueCalls?: boolean
  /** 要搜的是原话、这次退回只查记忆：翻页要换来源。 */
  isDialogueFallback?: boolean
}

/** 执行器挂在结果上、只给收尾用的部分。 */
export interface SearchDraft {
  page?: MemoryPage
  /** note 里逐词命中计数那一行。 */
  termLine?: string
  /** 结构化的原话检索结果：收尾按保留的段重新组装。 */
  dialogue?: FinishedDialogue
}

/** 收尾处理的结果外形（memory_search 各入口共用）。 */
export type DraftOutcome = SearchDraft & {
  hits: SearchHit[]
  note?: string
  moreNote?: string
  budgetNote?: string
  quoteNote?: string
  dialogueText?: string
  onlyDialogue?: boolean
  matchedTopics?: TopicRef[]
  catalog?: TopicRef[]
  browse?: TopicBrowse
  history?: HistoryListing
  version?: HistoryVersionInfo
}

/** 这次检索的输出上限、读到的阈值，和配置上限的规范值（判上限偏低是不是阈值压的要用）。 */
export interface SearchBudget { chars: number; threshold: PrunerThreshold; configuredChars: number }

/** 降级走到哪一步：每一步只改这里的标记，最终文字按标记重新生成。 */
interface FitState {
  forms: BodyForm[]
  quoteDropped: boolean[]
  /** 本页留下的命中条数（从前往后）。 */
  shown: number
  /** 只剩一条时头行缩短到第几级。 */
  headLevel: number
  catalogKept: number
  isTermDropped: boolean
  isMatchedDropped: boolean
  dialogueKept: number
  isNoteClipped: boolean
  reasonDropped: Set<number>
  historyKept: number
  isHistoryIdOnly: boolean
  browseKept: number
  isAboutDropped: boolean
  isEmptySectionDropped: boolean
  rowLevel: number
  isTopicNameClipped: boolean
  isChanged: boolean
  /** 降级做完仍超上限：例外目标照给时说明里写明。 */
  isOver: boolean
  /** 降级做完仍长过宿主阈值（会被裁）。 */
  isOverThreshold: boolean
}

const isQuoteDroppable = (block: MemoryQuoteBlock | undefined) => block !== undefined && (block.turns.length > 0 || block.sameSource.length > 0)
/** 头行缩短的级数：匹配词、主题段、历史版本数和最近变化、摘要截短、路径、出处和陈旧标注、摘要。 */
const HEAD_LEVELS = 7
/** 浏览行缩短的级数：标签、摘要截短、路径、名称截短、摘要、名称和标注。 */
const ROW_LEVELS = 6

/**
 * 输出收尾：检索各入口都经这里。按最终结构渲染、量长度，超过上限时按规定的顺序一步步降级，每步后重量，够了就停；
 * 步数有限，一定终止。没有上限（纯逻辑测试）时只把形态和附原话落成文字。返回的结果不带收尾用的草稿字段；
 * onFullText 仅在定稿后、总输出未超过已知裁剪阈值时收到当前版本全文及整次输出的码点数。历史版本由调用方省去回调。
 */
export function finalizeSearch<T extends DraftOutcome>(outcome: T, budget: SearchBudget | undefined, render: (result: DraftOutcome) => string, onFullText?: (records: readonly MemoryRecord[], outputChars: number, fullSegments: readonly FullDialogueSegment[]) => void): Omit<T, keyof SearchDraft> {
  const state: FitState = {
    forms: outcome.hits.map(h => h.draft?.form ?? 'full'),
    quoteDropped: outcome.hits.map(() => false),
    shown: outcome.hits.length, headLevel: 0,
    catalogKept: outcome.catalog?.length ?? 0,
    isTermDropped: false, isMatchedDropped: false,
    dialogueKept: outcome.dialogue?.refit?.segments ?? 0,
    isNoteClipped: false,
    reasonDropped: new Set(), historyKept: outcome.history?.versions.length ?? 0, isHistoryIdOnly: false,
    browseKept: outcome.browse?.sections.reduce((n, s) => n + s.rows.length, 0) ?? 0,
    isAboutDropped: false, isEmptySectionDropped: false, rowLevel: 0, isTopicNameClipped: false,
    isChanged: false, isOver: false, isOverThreshold: false,
  }
  if (budget !== undefined) {
    const measure = () => codePointLength(render(materialize(outcome, state, budget).result))
    if (measure() > budget.chars) {
      for (const step of ladder(outcome, state)) {
        if (step !== 'fill') state.isChanged = true
        if (measure() <= budget.chars) break
      }
      state.isOver = measure() > budget.chars
      // 超出上限的说明这时才加进去：按带着它的最终文字判会不会被裁
      state.isOverThreshold = budget.threshold.kind === 'known' && measure() > budget.threshold.chars
    }
  }
  const { result, dialogue, quotes } = materialize(outcome, state, budget)
  if (onFullText !== undefined) {
    const outputChars = codePointLength(render(result))
    // 超过已知阈值的全文会被宿主裁掉；不能等阈值调高后再当成完整给过。
    if (!isOverPruner(budget?.threshold, outputChars)) {
      const full = outcome.hits.slice(0, state.shown).flatMap((h, i) => h.draft !== undefined && state.forms[i] === 'full' ? [h.draft.record] : [])
      // 从略的附原话段（和记忆正文相同、本会话已给过）这次没给正文，不算给了全文
      const fullSegments = [...dialogue?.fullSegments ?? [], ...quotes.flatMap(quoteSegments).filter(segment => !segment.isSameAsMemory && !segment.isGivenBefore).map(({ key, text }) => ({ key, text }))]
      onFullText(full, outputChars, fullSegments)
    }
  }
  return result
}

/**
 * 降级的各步，按这个顺序：独立原话 → 可省的说明 → 记忆命中降级 → 截条数 → 缩短头行。每 yield 一次是一步。
 * 独立原话先减末尾补位那批的段，这几步交回 'fill'：补位段本来就只用剩下的预算，减掉不算降级。
 */
function* ladder(o: DraftOutcome, st: FitState): Generator<'fill' | undefined> {
  const fullSegments = fullDialogueSegments(o)
  while (st.dialogueKept > 0) {
    st.dialogueKept--
    yield st.dialogueKept >= fullSegments ? 'fill' : undefined
  }
  while (st.catalogKept > 0) {
    st.catalogKept--
    yield
  }
  if (o.termLine !== undefined) {
    st.isTermDropped = true
    yield
  }
  if ((o.matchedTopics?.length ?? 0) > 0) {
    st.isMatchedDropped = true
    yield
  }
  const isZeroResult = o.hits.length === 0 && o.browse === undefined && o.history === undefined
  if (isZeroResult && o.note !== undefined && codePointLength(o.note) > ZERO_RESULT_NOTE_CHARS) {
    st.isNoteClipped = true
    yield
  }
  if (o.history !== undefined) {
    const versions = o.history.versions
    for (let i = versions.length - 1; i >= 0; i--) {
      if (versions[i]!.reason === '') continue
      st.reasonDropped.add(i)
      yield
    }
    while (st.historyKept > 1) {
      st.historyKept--
      yield
    }
    if (st.historyKept === 1) {
      st.isHistoryIdOnly = true
      yield
    }
  }
  // 记忆命中：从本页最后一条往前，一条降到只剩头行再动前一条，排在前面、保底给全文的几条最后才动
  for (const i of range(o.hits.length - 1, 0)) while (stepDown(o.hits[i]!, st, i)) yield
  while (st.shown > 1 && o.hits[st.shown - 1]!.draft?.isPinned !== true) {
    st.shown--
    yield
  }
  while (st.browseKept > 1) {
    st.browseKept--
    yield
  }
  if (st.shown === 1 && o.hits[0]!.draft !== undefined && !o.hits[0]!.draft.isPinned) {
    while (st.headLevel < HEAD_LEVELS) {
      st.headLevel++
      yield
    }
  }
  if (o.browse !== undefined) {
    st.isAboutDropped = true
    yield
    st.isEmptySectionDropped = true
    yield
    while (st.rowLevel < ROW_LEVELS) {
      st.rowLevel++
      yield
    }
    st.isTopicNameClipped = true
    yield
  }
}

/** from 到 to（含两端）逐个往下数；from < to 时为空。 */
function range(from: number, to: number): number[] {
  const out: number[] = []
  for (let i = from; i >= to; i--) out.push(i)
  return out
}

/** 一条命中降一级：有可省的附原话先省附原话，否则全文 → 节选（节选不更短时直接到头行）→ 头行，说明句 → 头行。降不动时返回 false。 */
function stepDown(hit: SearchHit, st: FitState, i: number): boolean {
  const d = hit.draft
  if (d === undefined) return false
  if (isQuoteDroppable(d.quote) && !st.quoteDropped[i]) {
    st.quoteDropped[i] = true
    return true
  }
  if (d.isPinned) return false
  const form = st.forms[i]!
  if (form === 'head') return false
  st.forms[i] = form === 'full' && codePointLength(d.excerpt) < codePointLength(d.full) ? 'excerpt' : 'head'
  return true
}

/** 按降级标记生成这一次的结果：附原话的从略、「出处同」、独立原话的从略都按这里的最终形态判。 */
function materialize<T extends DraftOutcome>(o: T, st: FitState, budget: SearchBudget | undefined): {
  result: Omit<T, keyof SearchDraft>; quotes: MemoryQuoteBlock[]; dialogue: ReturnType<NonNullable<FinishedDialogue['refit']>['reassemble']> | undefined
} {
  const { page, termLine, dialogue, ...rest } = o
  const kept = o.hits.slice(0, st.shown)
  const isShown = (i: number) => i < st.shown
  // 附原话还在输出里、带着原话轮的那些记忆：「出处同」只指向它们
  const keptLabels = new Set(kept.flatMap((h, i) => h.draft?.quote !== undefined && !st.quoteDropped[i] && h.draft.quote.turns.length > 0 ? [h.draft.label] : []))
  const quoteBlocks = kept.map((hit, i) => hit.draft?.quote === undefined || st.quoteDropped[i] ? undefined :
    finalQuoteBlock(hit.draft.quote, st.forms[i] === 'full' ? hit.draft.record.content : undefined, keptLabels))
  const quotes = quoteBlocks.filter(block => block !== undefined)
  const hits = kept.map((h, i) => hitOut(h, st, i, quoteBlocks[i]))
  // 被截掉的命中附的状态说明（读不到、读不全）带着 id 挪到说明区
  const moved = o.hits.flatMap((h, i) => !isShown(i) && h.draft?.quote?.status !== undefined ? [`${h.id} ${memoryQuoteStatus(h.draft.quote.status)}`] : [])
  const quoteNote = [o.quoteNote, ...moved].filter(x => x !== undefined).join('\n')
  const isFullShown = (memory: { content: string }) => kept.some((h, i) => h.draft?.record === memory && st.forms[i] === 'full')
  const shownQuotes = quotes.flatMap(quoteSegments)
  // 本会话已给过、从略的附原话段仍显示着（带引用），但没给正文：不算这次给出了原话
  const finalDialogue = dialogue?.refit?.reassemble(st.dialogueKept, isFullShown, new Set(shownQuotes.map(segment => segment.key)),
    shownQuotes.some(segment => !segment.isGivenBefore), quotes.flatMap(quoteMessageTexts))
  let note = o.note
  if (note !== undefined && st.isTermDropped && termLine !== undefined) note = note.split('\n').filter(line => line !== termLine).join('\n')
  if (note !== undefined && st.isNoteClipped) note = clipped(note, ZERO_RESULT_NOTE_CHARS)
  const result: DraftOutcome = {
    ...rest,
    hits,
    ...(note !== undefined ? { note } : {}),
    ...(page !== undefined && st.shown < o.hits.length ? optional('moreNote', memoryPageNote(page, st.shown)) : {}),
    ...(quoteNote !== '' ? { quoteNote } : {}),
    ...(st.isMatchedDropped ? { matchedTopics: undefined } : {}),
    ...(o.catalog !== undefined ? { catalog: st.catalogKept > 0 ? o.catalog.slice(0, st.catalogKept) : undefined } : {}),
    ...(dialogue !== undefined ? { dialogueText: renderDialogueSearch(finalDialogue === undefined ? dialogue : { ...dialogue, ...finalDialogue }) } : {}),
    ...(o.history !== undefined ? { history: historyOut(o.history, st) } : {}),
    // 因长度省掉了行：下一页的 offset 按本页起点加实际给出的版数重算，省掉的几版落到下一页，不漏不重
    ...(o.history !== undefined && st.historyKept < o.history.versions.length
      ? optional('moreNote', historyPageNote(o.history.total, o.history.offset, st.historyKept, o.history.isComplete)) : {}),
    ...(o.browse !== undefined ? browseOut(o.browse, st) : {}),
  }
  // 每次收尾都按留下的标签定位，说明随第一块原话一起参与预算。
  const tag = `<${DIALOGUE_QUOTE_TAG}>`
  const firstQuote = result.hits.find(hit => hit.quote?.includes(tag))
  if (firstQuote) firstQuote.quote = firstQuote.quote!.replace(tag, DIALOGUE_AS_DATA_NOTE + '\n' + tag)
  else if (result.dialogueText?.includes(tag)) result.dialogueText = result.dialogueText.replace(tag, DIALOGUE_AS_DATA_NOTE + '\n' + tag)
  // 结尾那句已经写了怎么再搜时不重复
  const line = budget === undefined ? undefined : budgetLine(o, st, budget, hits, finalDialogue?.canContinue === true && finalDialogue.hasCutHit && finalDialogue.omitted === undefined)
  if (line !== undefined) result.budgetNote = line
  // 删掉值为 undefined 的键：结果按 JSON 交给宿主，没有的字段不出现
  for (const key of Object.keys(result) as Array<keyof DraftOutcome>) if (result[key] === undefined) delete result[key]
  return { result: result as Omit<T, keyof SearchDraft>, quotes, dialogue: finalDialogue }
}

const optional = <K extends string>(key: K, value: string | undefined) => (value === undefined ? { [key]: undefined } : { [key]: value }) as Partial<Record<K, string>>

/** 一条命中按最终形态落成文字。 */
function hitOut(h: SearchHit, st: FitState, i: number, block: MemoryQuoteBlock | undefined): SearchHit {
  const { draft: d, ...base } = h
  if (d === undefined) return base
  const form = st.forms[i]!
  const { isExcerpt: _e, contentChars: _c, ...plain } = base
  const out: SearchHit = { ...plain, content: form === 'full' ? d.full : form === 'excerpt' ? d.excerpt : form === 'note' ? d.note : '' }
  if (form === 'excerpt') Object.assign(out, { isExcerpt: true, contentChars: d.full.length })
  if (form === 'head') out.isHeadOnly = true
  const quote = renderQuoteBlock(block)
  if (quote !== undefined) out.quote = quote
  else delete out.quote
  if (st.shown === 1 && i === 0) shortenHead(out, st.headLevel)
  return out
}

/**
 * 只剩一条仍超上限时依次去掉：匹配词 → 主题段 → 历史版本数和最近变化（同一级） → 摘要截短 → 路径 → 出处和陈旧标注 → 摘要。
 * `[id] 类型｜` 不动；旧状态和纯语义命中的说明也不动：它是这条出现在结果里的原因，去掉后正文和查询对不上。
 */
function shortenHead(hit: SearchHit, level: number): void {
  if (level >= 1 && hit.basis !== MATCH_BASIS.semantic) hit.matchNote = ''
  if (level >= 2) delete hit.topic
  if (level >= 3) {
    delete hit.versionCount
    delete hit.recentChange
  }
  if (level >= 4) hit.summary = clipped(hit.summary, SHORTENED_TEXT_CHARS)
  if (level >= 5) delete hit.path
  if (level >= 6) {
    hit.sourceNote = ''
    hit.stalenessNote = ''
  }
  if (level >= 7) hit.summary = ''
}

/** 历史列表：省掉原因的行、只留版本标识的最后一行、留下的行数。 */
function historyOut(history: HistoryListing, st: FitState): HistoryListing {
  const versions = history.versions.slice(0, st.historyKept).map((v, i) => {
    const entry = st.reasonDropped.has(i) ? { ...v, reason: '' } : v
    return st.isHistoryIdOnly && i === st.historyKept - 1 ? { ...entry, isIdOnly: true } : entry
  })
  return { ...history, versions }
}

/** 主题浏览：保留前几行、缩短行和主题段。 */
function browseOut(browse: TopicBrowse, st: FitState): { browse: TopicBrowse; moreNote?: string } {
  let left = st.browseKept
  const sections = browse.sections.map(s => {
    const rows = s.rows.slice(0, Math.max(0, left)).map(({ draft, ...row }) => draft === undefined || st.rowLevel === 0 ? row : { ...row, line: browseLine(row.id, draft, st.rowLevel) })
    left -= s.rows.length
    const topic = { ...s.topic, ...(st.isAboutDropped ? { about: '' } : {}), ...(st.isTopicNameClipped ? { name: clipped(s.topic.name, SHORTENED_TEXT_CHARS) } : {}) }
    return { topic, rows }
  }).filter(s => !st.isEmptySectionDropped || s.rows.length > 0)
  const total = browse.sections.reduce((n, s) => n + s.rows.length, 0)
  return { browse: { ...browse, sections }, ...(st.browseKept < total ? { moreNote: pageNote(browse.total, browse.offset, st.browseKept) } : {}) }
}

/** 缩短后的浏览行：标签 → 摘要截短 → 路径 → 名称截短 → 摘要 → 名称和标注，最后只剩 `- [id]`。 */
function browseLine(id: string, d: BrowseRowDraft, level: number): string {
  if (level >= 6) return `- [${id}]`
  const record = {
    ...d.record,
    ...(level >= 1 ? { tags: [] } : {}),
    ...(level >= 2 ? { summary: clipped(d.record.summary, SHORTENED_TEXT_CHARS) } : {}),
    ...(level >= 4 ? { name: clipped(d.record.name, SHORTENED_TEXT_CHARS) } : {}),
  }
  return formatIndexLine(record, { passive: level >= 5, ...(level < 3 && d.file !== undefined ? { file: d.file } : {}), note: d.note })
}

/** 独立原话里补位那批之外的段数：上限说明的「段其他原话已省略」只计这些。 */
const fullDialogueSegments = (o: DraftOutcome) => (o.dialogue?.refit?.segments ?? 0) - (o.dialogue?.refit?.fillSegments ?? 0)

/** 降级生效时开头说明区的一行：缩短、省略了什么，怎么取全文；例外目标照给时写明超出上限。 */
function budgetLine(o: DraftOutcome, st: FitState, budget: SearchBudget, hits: readonly SearchHit[], canResumeDialogue: boolean): string | undefined {
  const pinned = o.version !== undefined || o.hits.some(h => h.draft?.isPinned === true)
  if (!st.isChanged && !(st.isOver && pinned)) return undefined
  const initial = o.hits.map(h => h.draft?.form)
  const excerpted = hits.filter((h, i) => h.isExcerpt === true && initial[i] !== 'excerpt').length
  const headOnly = hits.filter((h, i) => h.isHeadOnly === true && initial[i] !== 'head').length
  // 移到下一页的那几条不算：本页看不到它们的 id
  const quotes = st.quoteDropped.slice(0, st.shown).filter(Boolean).length
  const moved = o.hits.length - st.shown
  const browseTotal = o.browse?.sections.reduce((n, s) => n + s.rows.length, 0) ?? 0
  const omittedVersions = (o.history?.versions.length ?? 0) - st.historyKept
  const isNotesDropped = st.isTermDropped || st.isMatchedDropped || st.catalogKept < (o.catalog?.length ?? 0) || st.isAboutDropped || st.isEmptySectionDropped
  const reasonsDropped = [...st.reasonDropped].filter(i => i < st.historyKept).length
  const parts = [
    excerpted > 0 ? `${excerpted} 条改为节选` : undefined,
    headOnly > 0 ? `${headOnly} 条只给头行` : undefined,
    st.headLevel > 0 || st.rowLevel > 0 ? '1 条头行已缩短' : undefined,
    moved > 0 ? `${moved} 条移到下一页` : undefined,
    browseTotal - st.browseKept > 0 ? `${browseTotal - st.browseKept} 条移到下一页` : undefined,
    quotes > 0 ? `${quotes} 条记忆附的出处原话已省略，可用 memory_source 传记忆 id 回查` : undefined,
    st.dialogueKept < fullDialogueSegments(o) ? `${fullDialogueSegments(o) - st.dialogueKept} 段其他原话已省略` : undefined,
    reasonsDropped > 0 ? `${reasonsDropped} 个版本的原因已省略，要看原因用 id 配 version 读那一版` : undefined,
    omittedVersions > 0 ? `${omittedVersions} 个版本移到下一页` : undefined,
    st.isHistoryIdOnly ? '1 个版本只留版本标识' : undefined,
    st.isTopicNameClipped ? '主题名已缩短' : undefined,
    isNotesDropped || st.isNoteClipped ? '部分说明已省略' : undefined,
  ].filter(x => x !== undefined)
  const sentences = [
    parts.length > 0 ? `${parts.join('，')}。` : undefined,
    canResumeDialogue && st.dialogueKept < fullDialogueSegments(o) ? `省略的原话，原样带上 query${repeatedConditions(o.dialogue?.conditions)}不带 offset 再搜一次，会接着给。` : undefined,
    excerpted + headOnly > 0 || st.headLevel > 0 ? '要某条的全文，query 填它的 id、source 传 memory，或读头行末尾的路径。' : undefined,
    st.isOver && pinned ? `按 id 查的这条全文照给，超出本次输出上限 ${budget.chars} 字${st.isOverThreshold ? '，DeepSeek Harness 压缩上下文时可能被裁掉中间部分' : ''}。` : undefined,
    st.isChanged && thresholdLimitedLow(budget) !== undefined ? '当前上限偏低，更多条目可能只给节选。' : undefined,
  ].filter(x => x !== undefined)
  return `本次输出上限 ${budget.chars} 字：${sentences.join('')}`
}
