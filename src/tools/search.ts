import type { DialogueSpeaker } from '../contract-codes.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveSelection } from '../governance/background-llm.ts'
import { turnOpenerOf, isRealUserMessage, messageText } from '../session-log.ts'
import { quoteTurnKey, isSameAsMemory } from '../search/memory-quotes.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { dirname } from 'node:path'
import { UNKNOWN_SESSION_ID } from '../session-id.ts'
import { VERSION_ID_PATTERN } from '../storage/history.ts'
import type { SearchSource } from '../contract-codes.ts'
import { createContextFilter, retrieveDialogue, finishDialogue, renderDialogueSearch, runPath, catchUpFor, listSessionTable, shareDialogueReads, DIALOGUE_PATH_BUDGET_MS, DIALOGUE_EXPANSION_EVIDENCE_MAX_TOKENS, type DialogueSearchDeps, type FinishedDialogue, type DialogueRetrieval, type DialogueFusionInput, queryAndRank, messageReader } from './dialogue-search.ts'
import { dialogueNote, renderSearchSections, DIALOGUE_QUERY_REQUIRED, MEMORY_QUOTES_UNAVAILABLE } from '../search/dialogue-format.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { MemoryStore, QueryScope } from '../store.ts'
import type { SearchNoteCode } from '../contract-codes.ts'
import type { QueryTokenizerOptions } from '../search/jieba-segmenter.ts'
import { QUERY_TIMEOUT_MS } from '../vector/embedding.ts'
import type { VectorLayer, VectorSearch } from '../vector/lifecycle.ts'
import { semanticMemoryCandidates } from './semantic-memory.ts'
import type { SearchTier } from '../search/ranking.ts'
import type { MemoryCandidate, MemoryTermHitCount } from '../search/memory-candidates.ts'
import { memoryLane, quoteMemories, withDialogueSegments, type MemoryQuotes } from './memory-quotes.ts'
import { segmentKey, isWeakOrder } from '../search/dialogue-rank.ts'
import { memoryLabelOf } from '../search/memory-quotes.ts'
import type { FullTextLedger, SegmentGiven } from '../search/full-text-ledger.ts'
import { matchWindows } from '../search/window.ts'
import { judgeTopHit, matchedTerms } from '../search/coverage.ts'
import type { TypeRegistry } from '../type-registry.ts'
import type { ContextHost } from './host-session.ts'
import type { DialogueCallCap } from './dialogue-call-cap.ts'
import { type ExpansionDeps, parseExpansionGroups, memoryBridgeCandidates, MEMORY_BRIDGE_DEADLINE_MS, EXPANSION_TIMEOUT_MS, EXPANSION_SELECTION_KEY, EXPANSION_SYSTEM_PROMPT, EXPANSION_QUERY_LEAD, EXPANSION_USER_MESSAGE_LEAD, EXPANSION_EXCERPTS_LEAD, EXPANSION_MEMORIES_LEAD, EXPANSION_MEMORY_HINTS, EXPANSION_EXCERPT_MESSAGES, EXPANSION_USER_MESSAGE_MAX_CHARS, EXPANSION_FAILED_NOTE, EXPANSION_MODEL_FALLBACK_NOTE } from './query-expansion.ts'
import { foldToLine, wrapDialogueQuote, renderDialogueLine, DIALOGUE_SEGMENT_GAP, SAME_AS_MEMORY_NOTE } from '../search/dialogue-format.ts'
import { sourceNote, formatIndexLine, injectionText, searchChangeNotes } from '../index-line.ts'
import { stalenessNote } from '../record-freshness.ts'
import { exposedPath, maskSecretSurface, maskSecrets } from '../secrets.ts'
import { executeHistorySearch, UNVERIFIED_VERSION_NOTE, type HistoryListing, type HistoryVersionInfo } from './search-history.ts'
import { findTopicCandidates, type TopicScope } from '../search/topic-context.ts'
import { usableMembers, topicDisplayName, topicDisplayAbout } from '../topic-members.ts'
import { ALL_TOPICS, WEAK_SEARCH_NOTE_CODES } from '../contract-codes.ts'
import { finalizeSearch, readPrunerThreshold, searchBudgetFor, type BrowseRowDraft, type HitDraft, type MemoryPage, type PrunerSource, type PrunerThreshold, type SearchDraft } from './search-budget.ts'

/** memory_search 运行时需要的会话上下文，由宿主会话适配器的 contextOf 提供。 */
export interface SearchContext {
  /** 宿主委派信息；子 agent 只读自己的会话。 */
  delegation?: object
  workspacePath: string | undefined
  /**
   * handle：宿主的 session 对象，快照缓存与召回去重按它分会话；拿不到 session 时缺省。
   * turnStartSeq：当轮 turn/start 的位置，扩查取这一轮的用户消息用；读不到时缺省（按会话里最后一个 turn/start 找）。
   */
  session: { id: string; lastSeq: number; turnStartSeq?: number; handle?: object }
}

/** 会话的快照与召回去重（SnapshotCache 满足它）。 */
export interface SessionRecall {
  /** 该会话当前冻结快照里带入全文的 core 记忆：id → 带入时的正文；没有冻结快照回 undefined。 */
  injectedCore(session: object): ReadonlyMap<string, string> | undefined
  /** 计召回：同一会话里每条记忆只计一次。 */
  markRecalled(session: object, ids: readonly string[]): Promise<void>
}

/** memory_search 工具的依赖，纯逻辑层与框架绑定层共用。 */
export interface SearchToolDeps {
  /** 没传时按只查记忆（配置的缺省是两者）；配置热更新每次现读。 */
  searchSource?: () => SearchSource
  vectors?: VectorLayer
  dialogue?: DialogueSearchDeps
  /** 记忆带原话：开着时带关键词的检索给排名靠前的记忆附出处那一轮的一问一答。没传时按关；每次现读。 */
  memoryQuotes?: () => boolean
  store: MemoryStore
  registry: TypeRegistry
  /** 带裁剪服务读取入口时按宿主阈值和配置的上限限制输出长度；不带（纯逻辑测试）时不限。 */
  host: ContextHost<SearchContext> & Partial<PrunerSource>
  /** 配置里检索输出上限的原值，每次检索开头现读一次；没传按默认 8000。 */
  outputBudget?: () => number
  /** 分词器选项：用户词典路径（现读）与降级告警的日志器。缺省只用主词典、告警走 console。 */
  tokenizer?: QueryTokenizerOptions
  /** 缺省（纯测试场景）或拿不到 session 时：正文照常给全文，每次检索都计召回。 */
  sessionRecall?: SessionRecall
  /** 当前版本全文按会话登记；不传时只保留注入快照去重。 */
  fullTextLedger?: FullTextLedger
  /** 有效期判定、计召回用的时钟，缺省取当前时间。 */
  now?: () => number
  /** 原话检索的连续调用上限，按 `exec.agent.session` 分会话；没传时不限次数。 */
  callCap?: DialogueCallCap
  /** 原话检索的扩查：第一轮命中弱时调一次模型补关键词。没传时不扩查。 */
  expansion?: ExpansionDeps
}

/**
 * 一次检索固定的裁剪阈值和会话身份，收尾登记与去重使用同一份。handle 和 wasGiven 在共享的取上下文处拿到上下文后才设：
 * 只查原话的路径不跑记忆检索，也要认得同一会话。wasGiven 是整次检索判「这一段原话给过全文」的唯一函数。
 */
interface SearchRun {
  threshold: PrunerThreshold
  handle?: object
  wasGiven?: SegmentGiven
  semantic?: { deadline: number; search?: Promise<VectorSearch | undefined> }
}

/**
 * 原话段「本会话给过全文」的判定，按这次检索开头读的阈值。没有账本、没有句柄、阈值未知时恒为假：
 * 阈值未知时也不登记（见 executeSearch），账本分不清那次输出后来有没有被宿主裁掉。
 */
function segmentGivenOf(ledger: FullTextLedger | undefined, handle: object | undefined, threshold: PrunerThreshold): SegmentGiven {
  if (ledger === undefined || handle === undefined || threshold.kind === 'unknown') return () => false
  const chars = threshold.kind === 'known' ? threshold.chars : Infinity
  return segment => ledger.hasSegment(handle, segment, chars)
}

/**
 * memory_search 的参数。query、types、id、topic 至少给一个；合法组合见 searchArgsError。
 * 「给了」的口径：query 不是 undefined（空串也算给了，空串加 types 是列出某几类的用法）；types 是非空数组；id、topic 不是 undefined。
 */
export interface SearchArgs {
  source?: SearchSource
  query?: string
  types?: string[]
  scope?: 'global' | 'workspace' | 'all-visible'
  /** 关键词检索时是返回条数上限；历史模式列版本时是版本条数上限。按版本读一版时不收。 */
  limit?: number
  /** 缺省 any：按档位排好的全部命中；all：只返回全命中档（同时含全部关键词）。历史模式不收。 */
  match?: 'any' | 'all'
  /** 记忆 id：配 history: true 列它的历史版本，或配 version 读其中一版。不和 query、types 一起用。 */
  id?: string
  /** 配 id：列出这条记忆的历史版本。false 和不传一样。 */
  history?: boolean
  /** 配 id：按版本标识读那一版的全文。只收合 VERSION_ID_PATTERN 整段的写法。 */
  version?: string
  /** 主题名（曾用名也算）：只给它时按索引顺序列出这个主题的成员行；配 query 时在这个主题的成员里按关键词查。只查记忆。 */
  topic?: string
  /** 翻页：跳过前面多少条，缺省 0。只收不小于 0 的整数；配 topic、关键词检索、只填 types 的列表都能用，原话不翻页。 */
  offset?: number
}

/** 命中依据：这条结果是怎么找到的。开放取值，读的一侧遇到不认识的值照常显示结果。 */
export const MATCH_BASIS = { keyword: 'keyword', topic: 'topic', semantic: 'semantic' } as const

/** 结果里主题前面的作用域标注。 */
export const TOPIC_SCOPE_LABEL = { workspace: '本项目', global: '全局' } as const satisfies Record<TopicScope, string>

/** 一条命中所属的主题。name 已遮盖密钥、折成一行（topicDisplayName）。 */
export interface HitTopic {
  scope: TopicScope
  name: string
  /** 同主题里除这条以外还有几条可用成员（口径同注入的主题条数，见 usableMembers）。 */
  others: number
}

/** 结果里提到的一个主题（匹配的主题、主题目录、按主题列出的分段标题）。name、about 已遮盖密钥、折成一行。 */
export interface TopicRef {
  scope: TopicScope
  name: string
  about: string
  /** 可用成员数，口径同注入的主题条数（usableMembers）。 */
  count: number
}

/** 按主题列出的一行：成员行的写法同注入（formatIndexLine）。 */
export interface TopicBrowseRow {
  id: string
  line: string
  /** 命中依据，按主题列出的恒为 MATCH_BASIS.topic。 */
  basis: string
  /** 输出收尾缩短这一行时用的原料，收尾时去掉。 */
  draft?: BrowseRowDraft
}

/** 只给主题时的结果：对上的每个主题一段（项目在前、全局在后），翻页按各段连起来的先后算。 */
export interface TopicBrowse {
  sections: Array<{ topic: TopicRef; rows: TopicBrowseRow[] }>
  /** 各段可列出的成员总数（按类型过滤之后）。 */
  total: number
  /** 这一页从第几条开始（0 起）。 */
  offset: number
}

export interface SearchHit {
  id: string
  type: string
  summary: string
  content: string
  sourceNote: string
  stalenessNote: string
  /** 命中说明（见 matchNoteOf），全命中为空串。 */
  matchNote: string
  /** 完整对上的查询词，只在部分命中档出现（可能为空）；口径同逐词命中条数。 */
  matchedTerms?: string[]
  /** 记忆文件的绝对路径（记忆根目录 + 目录名 + 文件名）；模型要全文或上下文时直接 Read。name 含明确密钥时不给（见 exposedPath）。 */
  path?: string
  /** 节选条目才有：content 装的是命中窗口加省略标记，不是完整正文。 */
  isExcerpt?: boolean
  /** 节选条目才有：遮盖密钥后的正文总字符数，头行据此标「正文共 N 字符」。 */
  contentChars?: number
  /** 记忆带原话开着时才有：接在正文后面的出处原话或说明（原话不遮盖）。 */
  quote?: string
  /**
   * 这条记忆自己的历史目录里有几个版本文件（只数文件名，不解析）；有至少一版、且目录列得出时才有。
   * 只给实际输出的命中数；软删窗口里并成这条的版本、还没放过来的那一版不计，按 id 列历史时可能多几版。
   */
  versionCount?: number
  /** 旧状态命中才有：命中的是哪段旧状态摘录（见 searchChangeNotes），命中的就是最近一次变化时和那一句合成一句。输出收尾不拿掉它。 */
  priorState?: string
  /** 最近一次变化的那一句（见 recentChangeNote）：给全文或节选、且有可展示的最近变化时才有，给说明句的不带；输出收尾缩短头行时和历史版本数同一级去掉。 */
  recentChange?: string
  /** 所属主题：范围内有主题信息、且这条在某个主题或「未整理」里时才有。 */
  topic?: HitTopic
  /** 命中依据（MATCH_BASIS 的取值，开放）：纯语义命中或范围内有主题信息时给出。 */
  basis?: string
  /** 输出长度到了上限、这条只给头行时才有：不带正文，渲染时头行后面不换行。 */
  isHeadOnly?: boolean
  /** 执行器交给输出收尾的降级状态，收尾时去掉，不进返回结果。 */
  draft?: HitDraft
}

/** 命中头行里标历史版本数的那一段，接在陈旧和命中说明之后、节选说明之前。 */
export function versionCountNote(count: number): string {
  return ` · 有 ${count} 个历史版本`
}

/**
 * 参数组合校验，纯函数：合法返回 undefined；不合法返回给模型看的一句说明，写明是哪两个参数冲突或哪个参数不对。
 * 不合法的组合：query、types、id 一个都没给；history 或 version 没带 id；history 和 version 同时给；id 和 query 或 types 同时给；
 * 只给 id 没配 history 或 version；id 配了 match，或 source 不是 memory；version 配了 limit 或 offset；version 不合版本标识的写法；id 为空串；
 * offset 不是不小于 0 的整数。
 */
export function searchArgsError(args: SearchArgs): string | undefined {
  if (args.id === '') return '请在 id 中填写记忆 id。'
  if (args.limit !== undefined && !(Number.isInteger(args.limit) && args.limit > 0)) return `limit 请填写正整数，最大 ${MAX_SEARCH_LIMIT}。`
  if (args.offset !== undefined && !(Number.isInteger(args.offset) && args.offset >= 0)) return 'offset 请填写不小于 0 的整数。'
  if (args.history === true && args.version !== undefined) return 'history 和 version 对应两种操作，请选择 history: true 列历史，或 version 读一版。'
  if (args.history === true && args.id === undefined) return '使用 history: true 时请同时填写 id。'
  if (args.version !== undefined && args.id === undefined) return '使用 version 时请同时填写 id。'
  if (args.version !== undefined && !new RegExp(`^(?:${VERSION_ID_PATTERN})$`).test(args.version)) return 'version 请填写列历史（history: true）返回的版本标识，由 ASCII 字母、数字或连字符组成，不含 .md 后缀。'
  if (args.id !== undefined) {
    if (args.query !== undefined) return 'id 和 query 对应历史与当前内容两种查询，请选择其中一种。'
    if (args.types?.length) return 'id 已指定记忆，请去掉 types 后查询历史。'
    if (args.topic !== undefined) return 'id 和 topic 对应历史与按主题浏览两种查询，请选择其中一种。'
    if (args.match !== undefined) return 'id 已指定记忆，请去掉 match 后查询历史。'
    if (args.source !== undefined && args.source !== 'memory') return '按 id 查历史时，source 请设为 memory 或不传。'
    if (args.version !== undefined && args.limit !== undefined) return 'version 每次读取一版全文，请去掉 limit；limit 用于 history 列表。'
    if (args.version !== undefined && args.offset !== undefined) return 'version 每次读取一版全文，请去掉 offset；offset 用于 history 列表翻页。'
    if (args.history !== true && args.version === undefined) return '给 id 后，列历史请配 history: true，读一版请配 version；要这条当前的内容，请把 id 填进 query。'
  } else {
    if (args.topic !== undefined && args.topic.trim() === '') return '请在 topic 中填写主题名。'
    if (args.offset !== undefined && args.source === 'dialogue') return '原话检索不翻页，请去掉 offset；要看更多原话，换更具体的关键词再搜。'
    if (args.topic !== undefined && args.source !== undefined && args.source !== 'memory') return 'topic 只查记忆，source 请设为 memory 或不传。'
    if (args.query === undefined && !args.types?.length && args.topic === undefined) return '请填写 query、非空 types 或 topic，或用 id 配 history: true 或 version 查历史。'
  }
  return undefined
}

// 结果分级的门槛（字符数按遮盖密钥后的正文取字符串长度）。一次检索往上下文里放的正文要有个可预期的上限：
// 排在前面的保底给全文，单条很长的、以及全文总量到了预算之后的条目，只给正文的一段。

/** 排名在这个数以内的条目保底给全文（单条超过节选门槛的除外）。 */
export const FULL_TEXT_GUARANTEED_HITS = 5
/** 单条正文超过这个长度就给节选，保底范围内的也一样。 */
export const EXCERPT_ABOVE_CHARS = 2000
/** 全文正文的累计预算：保底范围内的全文也计入，但只约束保底范围之后的条目；节选、头行、说明都不计入。 */
export const FULL_TEXT_BUDGET_CHARS = 8000
/** 命中窗口向两边扩展到这个长度为止。 */
export const WINDOW_TARGET_CHARS = 200
/** 命中窗口的硬上限；正文不超过它的条目落到节选位时直接给全文，节选不会比它更省。 */
export const WINDOW_MAX_CHARS = 300

/**
 * 结果里有节选条目时接在开头说明最后：讲清节选是什么、取全文的两条路，并提醒更新是整条替换。
 * 不带说明码，渲染时由命中里有没有节选条目推出。
 */
export const EXCERPT_NOTE = '下面头行标「节选」的条目只给出正文的一段（有命中词时取它附近）。要全文，用 memory_search 按 id 查，或读头行末尾路径指向的文件。整条 update（传 content）会替换全部正文，这样改之前先读全文；只改其中几处用 edits。'

/** 节选正文：窗口前后还有正文时各加一行省略标记；标记不以头行格式开头，对话卡片按头行计数不受影响。 */
function excerptOf(content: string, terms: readonly string[]): string {
  const windows = matchWindows(content, terms, WINDOW_TARGET_CHARS, WINDOW_MAX_CHARS)
  return [windows[0]!.hasBefore ? '[前文省略]' : undefined, windows.map(w => w.text).join('\n[中间省略]\n'), windows.at(-1)!.hasAfter ? '[后文省略]' : undefined]
    .filter((x): x is string => x !== undefined).join('\n')
}

/** 命中的 core 记忆全文已在本会话快照里时，正文换成这句：同一段全文不在上下文里贴两遍。 */
export const IN_SNAPSHOT_NOTE = '全文已在本会话带入的长期记忆里。'

/** 本会话已经给过且仍可安全复用的全文，按 id 可再次取回。 */
const IN_SESSION_NOTE = '本会话前面已给过全文，内容未变；要再看，query 填这条的 id。'

/** 命中弱时附在说明末尾：排第一的连一半都没对上，提示模型可以换词再搜，而不是把弱结果当定论。 */
export const RETRY_HINT = '命中弱，可以换同义词、换成另一种语言的写法、减少词数或换个角度再搜一次。'
/**
 * 说明文案（码在 contract-codes）：返回列表里没有全命中记录、首条覆盖过半 / 首条覆盖不到一半（见 search/coverage.ts）/
 * 只有旧子串匹配命中的记录（第三档）。覆盖过半的只如实说明，不劝重搜：首条缺个词往往只是换了说法，要不要再搜由模型看结果判断。
 */
export const OR_FALLBACK_NOTE = '没有记忆同时含全部关键词，以下按相关性排序。'
export const LOW_COVERAGE_NOTE = `没有记忆同时含全部关键词，排第一的对上的查询内容不到一半，以下按相关性排序。${RETRY_HINT}`
export const SUBSTRING_FALLBACK_NOTE = `没有记忆命中关键词，以下只是查询原文的片段字面对上的结果。${RETRY_HINT}`
/** 返回列表里只有旧状态命中时的说明（码 prior-state-only）：查询的关键词只在这些记忆以前的内容里，正文给的是现在的内容。 */
export const PRIOR_STATE_ONLY_NOTE = '查询的关键词只出现在以下记忆以前的状态里，各条头行写了命中的旧状态摘录；正文是现在的内容。'

/**
 * 逐条命中说明，接在头行陈旧说明之后：每条各对上了什么，扫头行就能比较各条的成色。全命中不加。
 * 部分命中但列不出完整词（只盖住了词的一部分，或对上的只是长句段）单独一种，不和子串命中混在一起。
 */
export function matchNoteOf(tier: SearchTier, terms: readonly string[]): string {
  if (tier === 'all') return ''
  if (tier === 'substring') return ' · 仅子串命中'
  return terms.length > 0 ? ` · 匹配：${terms.join('、')}` : ' · 部分命中，没有可列出的完整关键词'
}

/**
 * match: all 搜空时的说明（码 all-no-hit）：先说没有全命中，接逐词命中条数，再说换 any 能看到什么。
 * 不带码的「没有匹配的记忆」只在 any 下出现：all 搜空时部分命中的记忆可能就在范围里，要让模型知道还有这条路。
 */
export const ALL_NO_HIT_NOTE = '没有记忆同时含全部关键词。'
export const ANY_MATCH_HINT = '改用 match: "any" 可以看部分命中的结果。'

/** any 模式截断、且全部结果里有非全命中时接在截断说明末尾：all 会改变结果时才提。 */
export const MATCH_ALL_HINT = '用 match: "all" 可以只看同时含全部关键词的记忆。'

/** 类型缺失说明里条数表的一行：类型名、类型表给的标签（与名字相同时不带）、不限类型时能查到的有效记忆条数。 */
export interface TypeCount { type: string; label?: string; count: number }

/**
 * 填的类型在范围内没有有效记忆时的说明（码 types-no-records）：先列缺的类型，再给不限类型时范围内各类型几条，
 * 让模型分得清是这几类没有、还是关键词没对上。条数表为空只说不限类型也没有查到有效记忆：表是取舍过滤后的视图，
 * 不等于范围内没有记忆（取舍可能选中过期的新副本、丢掉有效的旧副本）。
 */
export function typesNoRecordsNote(missing: readonly string[], counts: readonly TypeCount[]): string {
  const head = `范围内没有 ${missing.join('、')} 类型的记忆`
  if (counts.length === 0) return `${head}，不限类型也没有查到有效记忆。`
  const rows = counts.map(c => `${c.type}${c.label !== undefined ? `（${c.label}）` : ' '}${c.count} 条`)
  return `${head}。不限类型时范围内的记忆：${rows.join('、')}。`
}

/** 逐词命中那行的开头。 */
export const TERM_HITS_LEAD = '各关键词命中的记忆条数：'

/** 逐词命中一行最多列几个词，多的写「等 N 个」。 */
export const TERM_NOTE_MAX = 8

/**
 * 命中弱、首条缺关键词或只有旧状态命中时接在说明后的一行：各关键词在范围内命中几条，一条都没命中的单独点名，让模型知道是哪个词没对上。
 * 有旧状态命中的词在条数后面标「命中在旧状态 N」，不算一条都没命中。
 * 没有可列的词（如纯数字查询）时返回 undefined，不出这一行。
 */
export function termHitNote(counts: readonly MemoryTermHitCount[]): string | undefined {
  if (counts.length === 0) return undefined
  const list = (items: readonly string[]) =>
    items.length > TERM_NOTE_MAX ? `${items.slice(0, TERM_NOTE_MAX).join('、')} 等 ${items.length} 个` : items.join('、')
  const head = `${TERM_HITS_LEAD}${list(counts.map(c => `${c.label} ${c.count}${c.priorCount ? `（命中在旧状态 ${c.priorCount}）` : ''}`))}。`
  const zero = counts.filter(c => c.count === 0 && !c.priorCount).map(c => c.label)
  return zero.length === 0 ? head : `${head}范围内一条都没命中的：${list(zero)}。`
}

/** 返回条数上限的缺省值与硬上限。 */
export const DEFAULT_SEARCH_LIMIT = 10
export const MAX_SEARCH_LIMIT = 50

/**
 * 关键词检索、只填 types 的列表的翻页说明：后面还有候选时给下一页的 offset，并提醒可以换更具体的词缩小范围；
 * 翻到最后一页只说这是第几条到第几条；offset 越过末尾时说后面没有了。第一页就全列完时没有这一句。
 */
export function truncationNote(total: number, offset: number, shown: number): string | undefined {
  if (offset === 0 && shown >= total) return undefined
  if (shown === 0) return `共命中 ${total} 条，offset ${offset} 之后没有了。`
  const range = `共命中 ${total} 条，这次列出第 ${offset + 1}${shown > 1 ? `–${offset + shown}` : ''} 条。`
  return offset + shown < total ? `${range}下一页用 offset: ${offset + shown}，想缩小范围可以换更具体的关键词。` : range
}

/** 两者都查、翻到第二页及以后时接在翻页说明后面：其他原话只在第一页给出。 */
const MEMORY_PAGE_ONLY_NOTE = '翻页只翻记忆条目，其他原话只在第一页给出。'

/** 记忆一路这一页的翻页说明：按本页实际给出的条数算，输出收尾截掉条数后重算。 */
export function memoryPageNote(page: MemoryPage, shown: number): string | undefined {
  const base = page.isTopic
    ? (page.total > 0 ? pageNote(page.total, page.offset, shown) : undefined)
    : truncationNote(page.total, page.offset, shown)
  const hint = !page.isTopic && page.offset + shown < page.total && page.hasAllHint ? MATCH_ALL_HINT : ''
  const tail = page.isMemoriesOnly ? MEMORY_PAGE_ONLY_NOTE : ''
  return base === undefined ? (tail === '' ? undefined : tail) : base + hint + tail
}

/**
 * 把命中结果渲染成给模型看的一段文本：有说明先写说明，再列命中（头行末尾带文件绝对路径）。纯函数。
 * 节选条目在头行路径前标字数，路径保持在行末；有节选条目时开头说明最后接节选说明。
 */
export function renderSearchResult(result: { hits: SearchHit[]; note?: string; moreNote?: string; budgetNote?: string; quoteNote?: string; dialogueText?: string; onlyDialogue?: boolean; pathNote?: string; history?: HistoryListing; version?: HistoryVersionInfo; matchedTopics?: TopicRef[]; catalog?: TopicRef[]; topicNote?: string; browse?: TopicBrowse; isTopicCatalog?: boolean }): string {
  if (result.history !== undefined) {
    const h = result.history
    return [
      `记忆 ${h.memoryId} 的历史：共读到 ${h.total} 版，给出 ${h.versions.length} 版。`,
      result.note, result.moreNote, result.budgetNote,
      ...h.versions.map(historyLine),
    ].filter((line): line is string => line !== undefined).join('\n')
  }
  if (result.version !== undefined) {
    const v = result.version
    return `记忆 ${v.memoryId} 的版本 ${v.versionId} · 起始 ${v.startedAt} · 结束 ${v.endedAt}${v.isUnverified ? ` · ${UNVERIFIED_VERSION_NOTE}` : ''}${v.reason !== '' ? ` · 原因：${v.reason}` : ''}${v.mergedFrom !== undefined ? ` · 并入自 ${v.mergedFrom}` : ''}\n\n${renderSearchResult({ hits: result.hits, budgetNote: result.budgetNote })}`
  }
  if (result.dialogueText !== undefined) {
    const memories = result.onlyDialogue ? undefined : renderSearchResult({ hits: result.hits, note: result.note, moreNote: result.moreNote, budgetNote: result.budgetNote, quoteNote: result.quoteNote, matchedTopics: result.matchedTopics, catalog: result.catalog, topicNote: result.topicNote })
    return result.onlyDialogue ? [result.budgetNote, result.dialogueText].filter(Boolean).join('\n') : renderSearchSections({ memories, dialogue: result.dialogueText })
  }
  if (result.pathNote) return result.pathNote + '\n' + renderSearchResult({ hits: result.hits, note: result.note, moreNote: result.moreNote, budgetNote: result.budgetNote, quoteNote: result.quoteNote, matchedTopics: result.matchedTopics, catalog: result.catalog, topicNote: result.topicNote })
  if (result.browse !== undefined) {
    const head = [result.note, result.topicNote, result.moreNote, result.budgetNote].filter(Boolean).join('\n')
    return [head, ...result.browse.sections.map(s => [topicRefLine(s.topic), ...s.rows.map(r => r.line)].join('\n'))].filter(Boolean).join('\n\n')
  }
  const blocks = result.hits.map(h => `[${h.id}] ${h.type}｜${h.summary}${h.sourceNote}${h.stalenessNote}${h.matchNote}${h.priorState !== undefined ? ` · ${h.priorState}` : ''}${h.recentChange !== undefined ? ` · ${h.recentChange}` : ''}${h.versionCount !== undefined ? versionCountNote(h.versionCount) : ''}${h.topic !== undefined ? ` · 主题：${TOPIC_SCOPE_LABEL[h.topic.scope]}「${h.topic.name}」，同主题还有 ${h.topic.others} 条` : ''}${h.isExcerpt ? ` · 节选，正文共 ${h.contentChars} 字符` : ''}${h.path !== undefined ? ` · ${h.path}` : ''}${h.isHeadOnly ? '' : `\n${h.content}`}${h.quote !== undefined ? `\n${h.quote}` : ''}`)
  const excerptNote = result.hits.some(h => h.isExcerpt) ? EXCERPT_NOTE : undefined
  const matched = result.matchedTopics?.length ? `匹配的主题：${result.matchedTopics.map(r => `${TOPIC_SCOPE_LABEL[r.scope]}「${r.name}」（${r.count} 条）`).join('、')}。` : undefined
  const head = [matched, result.note, result.moreNote, result.budgetNote, excerptNote, result.quoteNote, result.topicNote].filter(Boolean).join('\n')
  if (blocks.length === 0 && result.isTopicCatalog !== true && ![result.note, result.moreNote, excerptNote, result.quoteNote].some(Boolean)) blocks.push('没有匹配的记忆。')
  if (head !== '') blocks.unshift(head)
  if (result.catalog !== undefined) blocks.push(['当下的主题目录（用 topic 参数传主题名可以列出某个主题下的全部记忆）：', ...result.catalog.map(r => `- ${topicRefLine(r)}`)].join('\n'))
  return blocks.join('\n\n')
}

/** 主题目录、按主题列出的分段标题里一个主题的写法。 */
function topicRefLine(r: TopicRef): string {
  return `${TOPIC_SCOPE_LABEL[r.scope]}「${r.name}」（${r.count} 条）${r.about !== '' ? `：${r.about}` : ''}`
}

/** 历史列表的一行；原因为空串时不写原因段。「未核实」跟着版本标识走，只留版本标识的行也带。 */
function historyLine(v: HistoryListing['versions'][number]): string {
  const unverified = v.isUnverified ? ` · ${UNVERIFIED_VERSION_NOTE}` : ''
  if (v.isIdOnly) return `版本 ${v.versionId}${unverified}`
  return `版本 ${v.versionId} · 结束 ${v.endedAt}${unverified}${v.reason !== '' ? ` · 原因：${v.reason}` : ''}${v.mergedFrom !== undefined ? ` · 并入自 ${v.mergedFrom}` : ''}`
}

/** 类型缺失说明：条数降序，同数按类型名；类型名来自读盘，旧场景的类型也会出现，类型表给得出标签才附。只有条数，不带任何记录字段。 */
function missingTypesNote(types: readonly string[], counts: ReadonlyArray<{ type: string; count: number }>, registry: TypeRegistry): string {
  const table = counts.map(({ type, count }) => {
    const label = registry.get(type).label
    return { type, count, ...(label !== type ? { label } : {}) }
  }).sort((x, y) => y.count - x.count || (x.type < y.type ? -1 : x.type > y.type ? 1 : 0))
  return typesNoRecordsNote(types, table)
}

/** 主题浏览、主题内检索的翻页说明。 */
export function pageNote(total: number, offset: number, shown: number): string {
  if (total === 0) return '共 0 条。'
  const range = shown === 0 ? `offset ${offset} 之后没有了。` : shown === 1 ? `这次列出第 ${offset + 1} 条。` : `这次列出第 ${offset + 1}–${offset + shown} 条。`
  return `共 ${total} 条，${range}${offset + shown < total ? `下一页用 offset: ${offset + shown}。` : ''}`
}

/** 输出和版本数定好后再附目录，保持检索判定与导航互不影响。 */
function attachTopicCatalog(outcome: SearchOutcome, catalog: TopicRef[]): SearchOutcome {
  return catalog.length > 0 && (outcome.hits.length === 0 || (outcome.noteCode !== undefined && WEAK_SEARCH_NOTE_CODES.some(code => code === outcome.noteCode)))
    ? { ...outcome, catalog } : outcome
}

/**
 * memory_search 工具的真正执行逻辑：解析上下文和范围，取记忆候选（search/memory-candidates），再截断、把已带入快照的正文换成说明、
 * 定节选和说明码；结果定了以后才记召回。
 * 不依赖任何 dsh 框架包，测试直接调它。
 */
async function executeMemorySearch(
  args: SearchArgs,
  exec: ToolRunContext,
  deps: SearchToolDeps,
  run: SearchRun,
  onListed?: (listed: MemoryListing) => void,
): Promise<{ hits: SearchHit[]; note?: string; noteCode?: SearchNoteCode; moreNote?: string; matchedTopics?: TopicRef[]; catalog?: TopicRef[]; topicNote?: string; browse?: TopicBrowse; isTopicCatalog?: boolean } & SearchDraft> {
  const a = args
  const context = await deps.host.contextOf(exec)
  const { workspacePath, session } = context
  // 明确要"只看本项目"而当前会话没有工作目录：显式说明而非静默落回 global-only——
  // 用户要项目范围时给他全局结果是误导
  if (a.scope === 'workspace' && workspacePath === undefined) {
    return { hits: [], noteCode: 'no-workspace', note: '当前会话没有工作目录，无法限定项目范围；查全局记忆请用 scope: "global"。' }
  }
  const limit = Math.min(a.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT)
  const scopeFilter: QueryScope = a.scope === 'global'
    ? { kind: 'global' }
    : a.scope === 'workspace' && workspacePath
      ? { kind: 'workspace', workspacePath }
      : { kind: 'visible', workspacePath }
  const found = await findTopicCandidates({ query: a.query ?? '', types: a.types, scope: scopeFilter, topic: a.topic, includesPriorState: true }, deps)
  const now = found.at
  const { topics } = found
  // 主题信息按组算一次；关键词预筛与整范围读取可能选中同 id 的不同副本。
  const groupInfo = new Map(topics.groups.map(g => {
    const usable = usableMembers(g.members, now)
    const ref: TopicRef = { scope: g.scope, name: topicDisplayName(g), about: topicDisplayAbout(g.about), count: usable.length }
    return [g, { ref, usableIds: new Set(usable.map(r => r.id)) }] as const
  }))
  const memberInfo = new Map(topics.groups.flatMap(g => g.members.map(r => [`${g.scope}\0${r.id}`, groupInfo.get(g)!] as const)))
  const infoOf = (r: MemoryCandidate['record']) => memberInfo.get(`${r.scope === 'global' ? 'global' : 'workspace'}\0${r.id}`)
  const catalog = [...groupInfo.values()].map(info => info.ref)
  const hasTopics = topics.groups.length > 0 || topics.unreadable.length > 0
  const isTopic = a.topic !== undefined
  const offset = a.offset ?? 0
  const labels = topics.unreadable.map(scope => TOPIC_SCOPE_LABEL[scope]).join('、')
  const unreadableNote = labels === '' ? undefined : `这次读不到${labels}的主题索引，这部分记忆不带主题信息。`
  // 只传 * 列目录（带了 query 或 types 的 * 在 searchOutcome 里已经去掉）：不分页、不列记忆、不计召回
  if (isTopic && a.topic!.trim() === ALL_TOPICS) {
    return { hits: [], isTopicCatalog: true, ...(catalog.length > 0 ? { catalog } : {}), ...(unreadableNote !== undefined ? { topicNote: unreadableNote } : {}) }
  }
  if (isTopic && topics.browsed!.length === 0) {
    const name = injectionText(maskSecrets(a.topic!.trim()))
    return topics.unreadable.length > 0
      ? { hits: [], noteCode: 'topic-index-unreadable', note: `这次读不到${labels}的主题索引，没法确定有没有叫「${name}」的主题。可以改用关键词检索。` }
      : { hits: [], noteCode: 'topic-not-found', note: `范围内没有叫「${name}」的主题（主题名和曾用名都比过）。`, ...(topics.groups.length > 0 ? { catalog } : {}) }
  }
  const unreadableRows = isTopic ? topics.browsed!.reduce((n, g) => n + g.unreadableRows, 0) : 0
  const topicNote = [unreadableNote, unreadableRows > 0 ? `有 ${unreadableRows} 行读不到，已跳过。` : undefined].filter(Boolean).join('\n')
  if (isTopic && (a.query ?? '').trim() === '') {
    const page = found.candidates.slice(offset, offset + limit)
    return {
      hits: [],
      browse: {
        total: found.candidates.length, offset,
        sections: topics.browsed!.map(g => ({
          topic: groupInfo.get(g)!.ref,
          rows: page.filter(c => infoOf(c.record) === groupInfo.get(g)).map(({ record: r, filePath }) => {
            const masked = maskSecretSurface(r)
            const file = exposedPath(r, filePath)
            const note = stalenessNote(r, deps.registry.get(r.type).decayDays, now)
            return { id: r.id, basis: MATCH_BASIS.topic, line: formatIndexLine(masked, { passive: false, file, note }), draft: { record: masked, ...(file !== undefined ? { file } : {}), note } }
          }),
        })),
      },
      moreNote: pageNote(found.candidates.length, offset, page.length),
      ...(topicNote !== '' ? { topicNote } : {}),
    }
  }
  let ranked = found.candidates
  const isDirect = found.isDirectHit
  const { tokens, legacyTerms, groups } = found.diagnostics
  const vectors = deps.vectors
  const remainingMs = run.semantic === undefined ? QUERY_TIMEOUT_MS : run.semantic.deadline - Date.now()
  if (vectors?.isEnabled && remainingMs > 0 && a.match !== 'all' && !isDirect && (tokens.length > 0 || legacyTerms.length > 0)) {
    // 包括整范围读取和融合在内，向量一路超时或出错都不影响已经算完的关键词结果。
    const semantic = await runPath('semantic', async () => {
      const search = await (run.semantic?.search ?? vectors.prepareQuery(a.query!, exec.signal, Date.now() + remainingMs))
      return search ? semanticMemoryCandidates({ scope: scopeFilter, types: a.types }, found, deps.store, search) : ranked
    }, remainingMs, Date.now)
    if (semantic.ok) ranked = semantic.value
  }
  const typesNote = found.diagnostics.missingTypeCounts === undefined ? undefined : missingTypesNote(a.types!, found.diagnostics.missingTypeCounts, deps.registry)
  // 全命中档（置顶的 id 直达不滤），旧状态命中也是全部词项命中，一并留下。没有可打分 token 时 match 不起作用：留空时全在全命中档，
  // 只有噪声词项时记忆靠旧词项进子串档，没有东西可以「全部命中」，照滤会平白搜空
  const allOnly = tokens.length > 0 ? ranked.filter((e, i) => e.tier === 'all' || e.tier === 'prior-state' || (isDirect && i === 0)) : ranked
  const matchAll = a.match === 'all' && tokens.length > 0
  // 过滤放在排序之后：逐词命中条数仍按全部候选（ranked）算
  const listed = matchAll ? allOnly : ranked
  const firstPage = listed.slice(0, limit)
  const top = listed.slice(offset, offset + limit)
  const { sessionRecall } = deps
  const handle = session.handle
  // 快照带入时的正文与现在一致才省略：冻结后改过的、同 id 取到别层副本的，快照里那份不是这一版
  const injected = sessionRecall && handle ? sessionRecall.injectedCore(handle) : undefined

  // 说明码只看返回列表：没有全命中时，排第一的部分命中记录覆盖过半 → or-fallback，不到一半 → low-coverage；
  // 连部分命中也没有、只剩第三档 → substring-fallback（三者互斥、substring 优先）。判弱的两种、以及首条缺关键词的 or-fallback
  // 附逐词命中条数（范围内全部候选）；缺的是哪些词由逐条命中说明给出。
  // 查询恰是某条记忆的 id：它已置顶，就是要找的那条，不出说明码。
  // 旧状态命中不参与这三码的判定；返回列表里只有旧状态命中时出 prior-state-only，同样附逐词命中条数
  const keywordPage = firstPage.filter(e => e.tier !== 'semantic')
  const current = keywordPage.filter(e => e.tier !== 'prior-state')
  const hasTier = (tier: SearchTier) => current.some(e => e.tier === tier)
  // match: all 搜空 → all-no-hit（返回列表为空，与上面三码互斥）；all 有结果时列表只剩全命中档，三码自然不出。
  // 范围内没有任何命中时换 any 也是空，不出此码，和 any 一样是不带码的空结果
  const allNoHit = matchAll && listed.length === 0 && ranked.length > 0
  // 优先级（结果只带一个码）：no-workspace（上面已返回）→ types-no-records → all-no-hit → 三码；类型缺失时候选为空，后面几码本就不成立
  let note: { noteCode: SearchNoteCode; note: string } | undefined =
    typesNote === undefined ? undefined : { noteCode: 'types-no-records', note: typesNote }
  // 逐词命中那一行单独记下：输出超长时它是可省的说明
  let termLine: string | undefined
  if (note === undefined && (allNoHit || (keywordPage.length > 0 && !hasTier('all') && !isDirect))) {
    const withCounts = (text: string) => {
      termLine = termHitNote(found.diagnostics.termHits)
      return [text, termLine].filter(x => x !== undefined).join('\n')
    }
    // 说明码和计数跨页共用。混排时点明是哪类结果，避免把语义补入也说成字面命中。
    const hasSemantic = listed.some(e => e.tier === 'semantic')
    const first = current.find(e => e.tier === 'partial')
    const verdict = first === undefined ? undefined : judgeTopHit(groups, tokens, first.tokenHits)
    if (allNoHit) note = { noteCode: 'all-no-hit', note: [withCounts(ALL_NO_HIT_NOTE), ANY_MATCH_HINT].join('\n') }
    else if (current.length === 0) note = { noteCode: 'prior-state-only', note: withCounts(hasSemantic
      ? '带旧状态摘录的记忆只在以前的状态里命中了查询词，正文是现在的内容。' : PRIOR_STATE_ONLY_NOTE) }
    else if (verdict === undefined) note = { noteCode: 'substring-fallback', note: withCounts(hasSemantic
      ? `没有记忆命中关键词，标有「仅子串命中」的记忆只匹配了查询原文的片段。${RETRY_HINT}` : SUBSTRING_FALLBACK_NOTE) }
    else if (verdict.weak) note = { noteCode: 'low-coverage', note: withCounts(LOW_COVERAGE_NOTE) }
    else if (verdict.missingKeywords.length > 0) note = { noteCode: 'or-fallback', note: withCounts(OR_FALLBACK_NOTE) }
    else note = { noteCode: 'or-fallback', note: OR_FALLBACK_NOTE }
  }
  // 形态判定按排名逐条做，状态只有两个：已计入的全文字数、级联是否已开始（开始后不再结束）
  let fullChars = 0
  let cascading = false
  const page: MemoryPage = { total: listed.length, offset, isTopic, hasAllHint: listed.length > allOnly.length && allOnly.some(e => e.tier === 'all') }
  const moreNote = memoryPageNote(page, top.length)
  const result = {
    ...note,
    ...(hasTopics && !isTopic && tokens.length > 0 ? { matchedTopics: topics.matched.map(g => groupInfo.get(g)!.ref) } : {}),
    ...(topicNote !== '' ? { topicNote } : {}),
    ...(moreNote !== undefined ? { moreNote } : {}),
    page,
    ...(termLine !== undefined ? { termLine } : {}),
    // 与注入同口径：只遮明确密钥（疑似级写入时用户已确认）；文件路径同注入，name 被遮的不给，其余遮一遍
    hits: top.map(({ record: h, tier: rankedTier, tokenHits, filePath, priorState }, i): SearchHit => {
      const masked = maskSecretSurface(h)
      const path = exposedPath(h, filePath)
      // id 直达置顶的那条就是模型按 id 要的：不标命中情况（同它不出说明码），正文给全文、不受注入去重和输出上限影响
      const isPinned = isDirect && offset + i === 0
      const tier = isPinned ? 'all' : rankedTier
      const terms = tier === 'partial' ? matchedTerms(groups, tokens, tokenHits) : []
      // 命中词取这条命中的全部查询 token：分词会产出嵌套 token（「新鲜度」拆出「新鲜」），只取可按子串定位的会让
      // 只命中短 token 的记录窗口落到开头。记录已确定命中，这里只挑位置。只在子串档命中的用旧词项
      const words = rankedTier === 'substring' ? legacyTerms : tokens.filter((_, k) => tokenHits[k])
      const excerpt = excerptOf(masked.content, words)
      // 形态：按 id 要的那条全文；全文已在注入快照里的给说明句，计 0；单条超门槛的节选、不计入；
      // 保底范围内全文；之后按预算累计，某条放不下就开始级联，它和之后走到这一步的都给节选
      const chars = masked.content.length
      let form: HitDraft['form'] = 'full'
      if (isPinned) fullChars += chars
      else if (injected?.get(h.id) === h.content) form = 'note'
      else if (chars > EXCERPT_ABOVE_CHARS) form = 'excerpt'
      else if (i < FULL_TEXT_GUARANTEED_HITS) fullChars += chars
      else if (!cascading && fullChars + chars <= FULL_TEXT_BUDGET_CHARS) fullChars += chars
      // 节选不会比窗口硬上限更省，短条目直接给全文，不计入、也不开始级联
      else if (chars > WINDOW_MAX_CHARS) {
        cascading = true
        form = 'excerpt'
      }
      // 先按旧规则算全文累计和级联，再套账本：去重省下的空间不把后面的节选升级。
      const wasGiven = !isPinned && handle !== undefined && run.threshold.kind !== 'unknown'
        && deps.fullTextLedger?.has(handle, h, run.threshold.kind === 'known' ? run.threshold.chars : Infinity) === true
      const note = form === 'note' ? IN_SNAPSHOT_NOTE : IN_SESSION_NOTE
      if (wasGiven) form = 'note'
      const content = form === 'note' ? note : form === 'excerpt' ? excerpt : masked.content
      const isExcerpt = form === 'excerpt'
      const topic = infoOf(h)
      const changeNotes = searchChangeNotes(h, priorState)
      const recentChange = form === 'note' ? undefined : changeNotes.recent
      return {
        ...(tier === 'semantic' ? { basis: MATCH_BASIS.semantic } : hasTopics ? { basis: MATCH_BASIS.keyword } : {}),
        ...(topic !== undefined ? { topic: { scope: topic.ref.scope, name: topic.ref.name, others: topic.ref.count - Number(topic.usableIds.has(h.id)) } } : {}),
        id: h.id, type: h.type, summary: masked.summary,
        content,
        sourceNote: sourceNote(h),
        stalenessNote: stalenessNote(h, deps.registry.get(h.type).decayDays, now),
        matchNote: tier === 'semantic' ? ' · 按意思相近找到，没有命中查询词' : tier === 'prior-state' ? '' : matchNoteOf(tier, terms),
        ...(changeNotes.prior !== undefined ? { priorState: changeNotes.prior } : {}),
        ...(tier === 'partial' ? { matchedTerms: terms } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(isExcerpt ? { isExcerpt, contentChars: masked.content.length } : {}),
        ...(recentChange !== undefined ? { recentChange } : {}),
        draft: { form, full: masked.content, excerpt, note, isPinned, record: h, label: memoryLabelOf(h) },
      }
    }),
  }
  for (const [i, candidate] of top.entries()) {
    const count = await deps.store.history.countVersions(dirname(candidate.filePath), candidate.record.id)
    if (count !== undefined && count >= 1) result.hits[i]!.versionCount = count
  }
  const outcome = !isTopic && (a.query ?? '').trim() !== '' ? attachTopicCatalog(result, catalog) : result
  // 输出定了才记召回：拿得到会话时同一会话每条只计一次，拿不到时每次都计
  const topIds = top.map(e => e.record.id)
  if (sessionRecall && handle) await sessionRecall.markRecalled(handle, topIds)
  else await deps.store.markRecalled(topIds, now)
  if (isDirect && offset === 0 && top.length > 0 && session.id !== UNKNOWN_SESSION_ID) {
    deps.store.noteUsage(top[0]!.record, { kind: 'full-read', key: session.id, at: now })
  }
  onListed?.({ top, context })
  return outcome
}

/** 记忆一路这次返回的候选（和 hits 逐条对应）和会话上下文：记忆带原话从这里取锚，不再按 id 读记忆。 */
interface MemoryListing { top: readonly MemoryCandidate[]; context: SearchContext }

/**
 * usageTokens：这次检索里扩查调模型的实际用量（宿主报的 token 数，几次相加）；宿主一次都没报、或没扩查时没有。
 * 只在结构化结果里，不进给模型看的文字。
 */
type SearchOutcome = Awaited<ReturnType<typeof executeMemorySearch>> & { dialogueText?: string; onlyDialogue?: boolean; pathNote?: string; quoteNote?: string; budgetNote?: string; history?: HistoryListing; version?: HistoryVersionInfo; usageTokens?: number }

/**
 * 记忆带原话：先走和原话检索同一个追库入口，再给排名靠前的记忆接上出处原话。用检索开头定下的截止时间剩下的部分，
 * 库这次用不了、这一路超时或出故障都只说明一次，记忆照常返回。
 * 带原话开不开在检索开头读一次，整次检索照它给；追库回来说功能关了，就当没开过。只查记忆时走这里；两者都查时附原话和原话检索一起做。
 */
async function withMemoryQuotes(outcome: SearchOutcome, listing: MemoryListing, query: string, deps: SearchToolDeps & { dialogue: DialogueSearchDeps }, deadline: number, contextFilter: ReturnType<typeof createContextFilter>, wasGiven: SegmentGiven): Promise<SearchOutcome> {
  const now = deps.now ?? Date.now
  const { dialogue } = deps
  const remaining = deadline - now()
  const path = remaining <= 0 ? { ok: false as const } : await runPath('memory-quotes', async () => {
    const readiness = await catchUpFor(listing.context, dialogue)
    // 库这次用不了或功能关了：不查会话表、不加载分词器、不读库
    if (readiness.kind !== 'ready') return { kind: readiness.kind }
    return { kind: 'ready' as const, ...await quoteMemories(shownOf(listing.top, outcome.hits), query, listing.context, quoteDepsOf(dialogue, wasGiven), contextFilter) }
  }, remaining, now)
  if (!path.ok) return { ...outcome, quoteNote: MEMORY_QUOTES_UNAVAILABLE }
  if (path.value.kind !== 'ready') return path.value.kind === 'off' ? outcome : { ...outcome, quoteNote: MEMORY_QUOTES_UNAVAILABLE }
  return withQuoteBlocks(outcome, path.value, [])
}

/** 候选连同这次给出的形态：只给了节选的，判「和记忆正文相同」时不拿它的正文比。 */
function shownOf(top: readonly MemoryCandidate[], hits: readonly SearchHit[]): Array<MemoryCandidate & { isExcerpt: boolean }> {
  return top.map((c, i) => ({ ...c, tier: hits[i]?.draft?.isPinned ? 'all' : c.tier, isExcerpt: hits[i]?.isExcerpt === true }))
}

/** 取原话要用的边界：会话表和原话检索共用这次检索查到的那一份，「给过」的判定和原话检索同一个。 */
function quoteDepsOf(dialogue: DialogueSearchDeps, wasGiven: SegmentGiven) {
  const sessionTable = async () => (await (dialogue.sessions?.() ?? listSessionTable(dialogue))).table
  return { store: dialogue.store, tokenizer: dialogue.tokenizer, sessionTable, isOutOfScope: (id: string) => dialogue.catchup.isOutOfScope(id), wasGiven }
}

/**
 * 给记忆条目接上附的原话：原话检索装进来、落在已附那几轮里的段先并进去。渲染留到输出收尾：
 * 哪段和记忆正文相同、「出处同」指的那条还在不在，按最终形态判。
 */
function withQuoteBlocks(outcome: SearchOutcome, quotes: MemoryQuotes, merged: FinishedDialogue['merged']): SearchOutcome {
  return {
    ...outcome,
    hits: outcome.hits.map((hit, i) => {
      const block = quotes.quotes[i]
      return block === undefined ? hit : { ...hit, draft: { ...hit.draft!, quote: withDialogueSegments(block, merged, undefined) } }
    }),
    ...(quotes.note !== undefined ? { quoteNote: quotes.note } : {}),
  }
}

/**
 * 解析来源、分路检索。开头定一个截止时间，原话检索和附原话都用它剩下的部分；追库和会话表各路共用、各只做一次。
 */
export async function executeSearch(args: SearchArgs, exec: ToolRunContext, deps: SearchToolDeps): Promise<SearchOutcome> {
  // 阈值和配置的上限在检索开头读一次，整次检索照它；宿主没给读取入口（纯逻辑测试）时不限长度
  const readPruner = deps.host.toolResultPrunerOf
  const threshold = readPruner === undefined ? undefined : readPrunerThreshold(() => readPruner.call(deps.host, exec))
  const budget = threshold === undefined ? undefined : searchBudgetFor(threshold, deps.outputBudget?.())
  const run: SearchRun = { threshold: threshold ?? { kind: 'none' } }
  const outcome = await searchOutcome(args, exec, deps, run)
  const ledger = deps.fullTextLedger
  const handle = run.handle
  return finalizeSearch(outcome, budget, renderSearchResult,
    ledger === undefined || handle === undefined ? undefined : (records, outputChars, fullSegments) => {
      ledger.record(handle, records, outputChars)
      // 阈值未知时原话段不登记：只存了那次输出的长度，阈值之后变大会把当时被裁掉的内容当成给过
      if (run.threshold.kind !== 'unknown') ledger.recordSegments(handle, fullSegments, outputChars)
    })
}

async function searchOutcome(args: SearchArgs, exec: ToolRunContext, deps: SearchToolDeps, run: SearchRun): Promise<SearchOutcome> {
  // * 读作「全部主题」：配了 query 或 types 就是在全部主题里查，先去掉 topic 再校验，source 照没传 topic 的规则放行
  if (args.topic?.trim() === ALL_TOPICS && ((args.query ?? '').trim() !== '' || (args.types?.length ?? 0) > 0)) {
    const { topic: _topic, ...rest } = args
    args = rest
  }
  // 不合法的组合都落在这几种参数上：只给 query（以及 source、types、scope、match）的老用法不经校验
  if (args.query === undefined || args.id !== undefined || args.history !== undefined || args.version !== undefined || args.topic !== undefined || args.offset !== undefined || args.limit !== undefined) {
    const reason = searchArgsError(args)
    if (reason !== undefined) return { hits: [], noteCode: 'invalid-args', note: reason }
    if (args.id !== undefined) return executeHistorySearch({ ...args, id: args.id }, exec, deps)
  }
  const deadline = (deps.now ?? Date.now)() + DIALOGUE_PATH_BUDGET_MS
  return searchSources(args.topic === undefined ? args : { ...args, source: 'memory' }, exec, deps.dialogue === undefined ? deps : { ...deps, dialogue: shareDialogueReads(deps.dialogue) }, deadline, run)
}

/**
 * 只查记忆时保留记忆执行器的行为（带原话开着就在结果定了以后附原话）。含原话时原话这一路隔离故障：出任何故障、超时都退回只查记忆，
 * 记忆段和不开这些功能时一样，说明一次。两者都查时，记忆一路照常算；附原话、记忆按名次记到出处轮、和原话检索融合、按预算装填都在原话这一路里做。
 */
async function searchSources(args: SearchArgs, exec: ToolRunContext, deps: SearchToolDeps, deadline: number, run: SearchRun): Promise<SearchOutcome> {
  let context: Promise<SearchContext> | undefined
  let contextFilter!: ReturnType<typeof createContextFilter>
  const host = deps.host
  const ledger = deps.fullTextLedger
  // 上下文一到就保存序号；读记忆、追库和等待扩查都可能让宿主推进可见历史。会话句柄和原话段的判定也在这里定，各路共用
  const contextOf = () => context ??= host.contextOf(exec).then(ctx => {
    contextFilter = createContextFilter(ctx)
    run.handle = ctx.session.handle
    run.wasGiven = segmentGivenOf(ledger, run.handle, run.threshold)
    return ctx
  })
  deps = { ...deps, host: { ...host, contextOf } }
  const now = deps.now ?? Date.now
  const configured = deps.searchSource?.() ?? 'memory'
  const asked = args.source ?? configured
  const query = args.query ?? ''
  const hasQuery = query.trim() !== ''
  // 原话不翻页：两者都查翻到后面几页时只翻记忆，其他原话只在第一页给出。设置只查记忆、或没有关键词时第一页本来就不查原话
  const isLaterPage = (args.offset ?? 0) > 0 && asked === 'both' && configured !== 'memory' && hasQuery
  const source = isLaterPage ? 'memory' : asked
  if (asked === 'dialogue' && configured !== 'memory' && args.offset !== undefined) return { hits: [], noteCode: 'invalid-args', note: '原话检索不翻页，请去掉 offset；要看更多原话，换更具体的关键词再搜。' }
  // 带原话开不开只在开头读一次：检索中途改了设置，下次检索才生效
  const isQuoting = deps.memoryQuotes?.() === true && deps.dialogue !== undefined && hasQuery
  // 只查记忆也可能需要附原话。先预留装填时间，等排除直达和零词浏览后再发请求。
  if (isQuoting && deps.vectors?.isEnabled) run.semantic = { deadline: Date.now() + QUERY_TIMEOUT_MS }
  if (configured === 'memory' || source === 'memory') {
    let listing: MemoryListing | undefined
    const found = await executeMemorySearch(args, exec, deps, run, isQuoting ? listed => { listing = listed } : undefined)
    const laterPage = isLaterPage && found.page !== undefined ? { ...found.page, isMemoriesOnly: true } : undefined
    const memories = laterPage === undefined ? found : { ...found, page: laterPage, moreNote: memoryPageNote(laterPage, found.hits.length) }
    const outcome = configured === 'memory' && source !== 'memory' ? { ...memories, pathNote: dialogueNote('dialogue-source-off') } : memories
    // 记忆一条都没命中：没有要附原话的，结果照常（含「没有匹配的记忆。」）
    return listing === undefined || listing.top.length === 0 ? outcome : withMemoryQuotes(outcome, listing, query, deps as SearchToolDeps & { dialogue: DialogueSearchDeps }, deadline, contextFilter, run.wasGiven!)
  }
  if (!hasQuery) return source === 'dialogue' ? { hits: [], dialogueText: DIALOGUE_QUERY_REQUIRED, onlyDialogue: true } : executeMemorySearch(args, exec, deps, run)
  // 含原话的调用在任何异步读取之前占名额，失败也不退还。
  if (deps.callCap?.claim(exec.agent?.session) === false) {
    const dialogueText = dialogueNote('dialogue-search-limit')
    if (source === 'dialogue') return { hits: [], dialogueText, onlyDialogue: true }
    let listing: MemoryListing | undefined
    const memories = await executeMemorySearch(args, exec, deps, run, isQuoting ? listed => { listing = listed } : undefined)
    const outcome = listing === undefined || listing.top.length === 0 ? memories : await withMemoryQuotes(memories, listing, query, deps as SearchToolDeps & { dialogue: DialogueSearchDeps }, deadline, contextFilter, run.wasGiven!)
    return { ...outcome, dialogueText, onlyDialogue: false }
  }
  // 与追库和关键词召回并行。合查两路、原话不可用时退回的记忆检索都只等这一次请求。
  const vectors = deps.vectors
  if (vectors?.isEnabled) {
    const budget = Math.min(QUERY_TIMEOUT_MS, deadline - now())
    const until = Date.now() + budget
    const search = runPath('embedding', () => vectors.prepareQuery(query, exec.signal, until), budget, Date.now)
      .then(result => result.ok ? result.value : undefined)
    run.semantic = { deadline: until, search }
  }
  const sharedDeps = deps
  let listing: MemoryListing | undefined
  let memoryTask: ReturnType<typeof executeMemorySearch> | undefined
  const memories = () => memoryTask ??= executeMemorySearch(args, exec, sharedDeps, run, listed => { listing = listed })
  const wantsQuotes = source === 'both' && isQuoting
  const dialogueTask = runPath('dialogue', async () => {
    if (!deps.dialogue) throw new Error('缺少原话依赖')
    const dialogue = { ...deps.dialogue, isEnabled: () => deps.searchSource?.() !== 'memory' }
    const ctx = await contextOf()
    const retrieval = await retrieveDialogue({ query }, ctx, dialogue, contextFilter)
    if (retrieval.kind !== 'ready') return { result: retrieval }
    const semantic = run.semantic && semanticDialogue(run.semantic, retrieval, dialogue)
    const tokenizer = await dialogue.tokenizer()
    if (source === 'dialogue') {
      const remainingMs = deadline - (DIALOGUE_PATH_BUDGET_MS - MEMORY_BRIDGE_DEADLINE_MS) - now()
      const bridge = retrieval.allowed.size > 0 && remainingMs > 0
        ? await runPath('bridge', async () => {
          const top = await memoryBridgeCandidates({ query, types: args.types, scope: args.scope }, ctx.workspacePath, deps)
          // 取记忆时可能删库或切代，投影读库前先复核。
          const current = dialogue.store.state()
          if (current.status === 'none' || current.read.gen !== retrieval.gen) return undefined
          const { lane } = memoryLane(top, query, { store: dialogue.store, gen: retrieval.gen, tokenizer, allowed: retrieval.allowed })
          return { top, lane }
        }, remainingMs, now) : undefined
      const candidates = await semantic
      // 隔离单元返回也会让出；装填前复核，保持首轮库不可用的返回形状。
      const current = dialogue.store.state()
      if (current.status === 'none' || current.read.gen !== retrieval.gen) return { result: { kind: 'unavailable' as const, notes: [], windows: [] } }
      const top = bridge?.ok ? bridge.value?.top ?? [] : []
      const lane = bridge?.ok ? bridge.value?.lane : undefined
      const input: DialogueFusionInput = { semantic: candidates, ...lane !== undefined && lane.items.length > 0 ? { memory: lane } : {}, wasGiven: run.wasGiven! }
      return { result: await finishDialogue(retrieval, dialogue, input), expansionInput: { retrieval, dialogue, ctx, tokenizer, input, top } }
    }
    // 两路候选都出自这一次检索：记忆取自这次读盘，原话取自这次追到的库；融合时不再读记忆
    const memoryHits = (await memories()).hits
    const top = listing?.top ?? []
    const shown = shownOf(top, memoryHits)
    const quotes = wantsQuotes && top.length > 0 ? await quoteMemories(shown, query, ctx, quoteDepsOf(dialogue, run.wasGiven!), retrieval.contextFilter, retrieval.gen) : undefined
    if (quotes?.note !== undefined && retrieval.notes.includes(quotes.note)) delete quotes.note
    const blocks = quotes?.quotes ?? []
    const { lane, related } = memoryLane(top, query, { store: dialogue.store, gen: retrieval.gen, tokenizer, allowed: retrieval.allowed })
    // 已附在记忆下面的轮对应附它的那条记忆
    for (const [i, block] of blocks.entries()) for (const t of block?.turns ?? []) related.set(t.key, top[i]!.record)
    const input: DialogueFusionInput = {
      semantic: await semantic, memory: lane,
      attached: new Set(blocks.flatMap(b => b?.turns.map(t => t.key) ?? [])),
      given: new Set(blocks.flatMap(b => b?.turns.flatMap(t => t.view.messages.map(m => segmentKey({ sessionId: t.view.sessionId, seq: m.seq, segment: m.segment }))) ?? [])),
      related: new Map([...related].map(([turn, record]) => [turn, { label: memoryLabelOf(record), content: shown.some(c => c.record === record && c.isExcerpt) ? undefined : record.content, memory: record }])),
      wasGiven: run.wasGiven!,
    }
    const result = await finishDialogue(retrieval, dialogue, input)
    return { result, quotes, expansionInput: { retrieval, dialogue, ctx, tokenizer, input, top } }
  }, deadline - now(), now)
  // 只查原话时不提前召回记忆；两路同时查时也立即接住记忆的失败。
  const [path] = await Promise.all([dialogueTask, source === 'both' ? memories() : undefined])
  if (deps.searchSource?.() === 'memory') return { ...await memories(), pathNote: dialogueNote('dialogue-source-off') }
  if (!path.ok || path.value.result.kind !== 'ready') {
    const code = !path.ok && path.timedOut ? 'dialogue-timeout' : path.ok && path.value.result.kind === 'off' ? 'dialogue-source-off' : 'dialogue-unavailable'
    const note = path.ok && path.value.result.notes.length > 0 ? path.value.result.notes.join('\n') : dialogueNote(code)
    return { ...await memories(), ...(source === 'both' ? { dialogueText: note } : { pathNote: note }) }
  }
  let result = path.value.result
  let usageTokens: number | undefined
  const state = path.value.expansionInput
  if (state && deps.expansion?.isEnabled() && state.retrieval.allowed.size > 0) {
    const expanded = isWeakOrder(state.retrieval.messages) ? await expandDialogue(query, exec, deps.expansion, state, result) : { result }
    result = expanded.result
    usageTokens = expanded.usageTokens
    if (result.kind === 'off') return { ...await memories(), pathNote: dialogueNote('dialogue-source-off'), ...(usageTokens === undefined ? {} : { usageTokens }) }
  }
  const usage = usageTokens === undefined ? {} : { usageTokens }
  const dialogueText = renderDialogueSearch(result)
  if (source === 'dialogue') return { hits: [], dialogueText, dialogue: result, onlyDialogue: true, ...usage }
  const memoryOutcome = await memories()
  const { quotes } = path.value
  const withQuotes = quotes !== undefined ? withQuoteBlocks(memoryOutcome, quotes, result.merged) : memoryOutcome
  return { ...withQuotes, dialogueText, dialogue: result, onlyDialogue: false, ...usage }
}

// 按消息取前五十名，保证多段长消息只占一个位置。
const SEMANTIC_MESSAGE_LIMIT = 50

async function semanticDialogue(query: NonNullable<SearchRun['semantic']>, retrieval: DialogueRetrieval, dialogue: DialogueSearchDeps) {
  const remaining = query.deadline - Date.now()
  if (remaining <= 0) return
  const result = await runPath('semantic', async () => {
    const search = await query.search
    if (!search) return
    const { gen, allowed } = retrieval
    const sessions = [...allowed].flatMap(sessionId => {
      const session = dialogue.store.session(gen, sessionId)
      return session && !session.isRemoved ? [{ sessionId, revision: session.revision }] : []
    })
    const hits = await search({ dialogue: { gen, sessions, excludeMessages: retrieval.contextFilter.excludeMessages } }, SEMANTIC_MESSAGE_LIMIT)
    if (!hits?.messages.length) return
    const revisions = new Map(sessions.map(s => [s.sessionId, s.revision]))
    return { deadline: query.deadline, hits: hits.messages.map(hit => ({ ...hit, revision: revisions.get(hit.sessionId)! })) }
  }, remaining, Date.now)
  return result.ok ? result.value : undefined
}

interface ExpansionState {
  retrieval: DialogueRetrieval
  dialogue: DialogueSearchDeps
  ctx: SearchContext
  tokenizer: DialogueTokenizer
  input: DialogueFusionInput
  top: readonly MemoryCandidate[]
}
async function expansionRequest(query: string, state: ExpansionState, first: FinishedDialogue, deps: ExpansionDeps): Promise<string> {
  const parts = [EXPANSION_QUERY_LEAD + '\n' + foldToLine(query)]
  const { ctx, retrieval } = state
  if (retrieval.allowed.has(ctx.session.id)) {
    const log = await deps.host.readSessionLog(ctx.session.id)
    const opener = log && turnOpenerOf(log, ctx.session.turnStartSeq, ctx.session.lastSeq)
    if (log && opener && isRealUserMessage(log, opener)) {
      const chars = [...messageText(opener)!.text]
      const half = EXPANSION_USER_MESSAGE_MAX_CHARS / 2
      const text = chars.length > EXPANSION_USER_MESSAGE_MAX_CHARS ? chars.slice(0, half).join('') + DIALOGUE_SEGMENT_GAP + chars.slice(-half).join('') : chars.join('')
      parts.push(EXPANSION_USER_MESSAGE_LEAD + '\n' + wrapDialogueQuote(renderDialogueLine({ speaker: 'user', at: opener.time, text })))
    }
  }
  const messages: Array<{ sessionId: string; seq: number; speaker: string; at: number | undefined; rank: number; text: string }> = first.windows.flatMap(window => window.messages.filter(message => message.isHit).map(message => ({ ...message,
    text: message.segments.map(segment => (segment.gapBefore ? DIALOGUE_SEGMENT_GAP : '') + segment.text).join(''),
  })))
  const attached = first.fill!.attachedHits.toSorted((a, b) => a.sessionId.localeCompare(b.sessionId) || a.seq - b.seq || a.segment - b.segment)
  for (const [i, segment] of attached.entries()) {
    const content = state.input.related?.get(quoteTurnKey(segment.sessionId, segment.turnSeq))?.content
    const text = isSameAsMemory(segment.text, content) ? SAME_AS_MEMORY_NOTE : segment.text
    const previous = messages.find(message => message.sessionId === segment.sessionId && message.seq === segment.seq)
    if (previous) previous.text += (segment.segment !== attached[i - 1]!.segment + 1 ? DIALOGUE_SEGMENT_GAP : '') + text
    else messages.push({ ...segment, text })
  }
  const lines = messages.sort((a, b) => a.rank - b.rank).slice(0, EXPANSION_EXCERPT_MESSAGES).map(message => renderDialogueLine({ ...message, speaker: message.speaker as DialogueSpeaker }))
  if (lines.length) parts.push(EXPANSION_EXCERPTS_LEAD + '\n' + wrapDialogueQuote(lines.join('\n')))
  const hints = state.top.slice(0, EXPANSION_MEMORY_HINTS).map(c => {
    const record = maskSecretSurface(c.record)
    const tags = record.tags.map(foldToLine).filter(Boolean)
    return `- ${foldToLine(record.name)}${tags.length ? `（标签：${tags.join('、')}）` : ''}`
  })
  if (hints.length) parts.push(EXPANSION_MEMORIES_LEAD + '\n' + hints.join('\n'))
  return parts.join('\n\n')
}
export function expandedRetrieval(groups: string[], state: ExpansionState) {
  const { retrieval, dialogue, tokenizer, input } = state
  const rounds = groups.map(query => queryAndRank(query, tokenizer, dialogue.store, retrieval.gen, [...retrieval.allowed], retrieval.includeTools, retrieval.contextFilter.excludeMessages,
    messageReader(dialogue.store, retrieval.gen, retrieval.includeTools, retrieval.contextFilter.isInContext), DIALOGUE_EXPANSION_EVIDENCE_MAX_TOKENS, false))
  // 补读后一条不剩的状态各路取「或」带到最终收尾；各路都没给出消息时按首轮的输入重做，只多带这个状态
  const isRereadEmpty = retrieval.isRereadEmpty || rounds.some(round => round.isRereadEmpty)
  if (rounds.every(round => round.messages.length === 0)) return isRereadEmpty && !retrieval.isRereadEmpty ? { retrieval: { ...retrieval, isRereadEmpty }, input: { ...input, expansions: [] } } : undefined
  return { retrieval: { ...retrieval, isRereadEmpty }, input: { ...input, expansions: rounds.map((round, i) => ({ name: `expansion-${i}`, order: round.messages })) } }
}
async function expandDialogue(query: string, exec: ToolRunContext, deps: ExpansionDeps, state: ExpansionState, first: FinishedDialogue): Promise<{ result: FinishedDialogue; usageTokens?: number }> {
  exec.signal?.throwIfAborted()
  let result = first
  let usageTokens: number | undefined
  let fellBack = false
  let checked = false
  const timer = new AbortController()
  const elapsed = new AbortController()
  const signal = exec.signal ? AbortSignal.any([exec.signal, elapsed.signal]) : elapsed.signal
  const wait = deps.wait ?? ((ms, s) => delay(ms, undefined, { signal: s }))
  void wait(EXPANSION_TIMEOUT_MS, timer.signal).then(() => elapsed.abort()).catch(() => {})
  let onAbort: () => void = () => {}
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
  })
  const race = <T>(task: Promise<T>) => Promise.race([task, aborted])
  const off = (): FinishedDialogue => ({ kind: 'off', notes: [], windows: [], merged: [] })
  try {
    const selected = await race(resolveSelection([EXPANSION_SELECTION_KEY], { selections: deps.selections, catalog: () => deps.host.modelCatalog(), llmFor: s => deps.host.llmForRoute(s) }, () => deps.host.llmOf(exec)))
    signal.throwIfAborted()
    if (selected.llm !== null) {
      fellBack = selected.fellBack
      const user = await race(expansionRequest(query, state, first, deps))
      signal.throwIfAborted()
      const text = await selected.llm.complete({ system: EXPANSION_SYSTEM_PROMPT, user }, signal, t => { usageTokens = (usageTokens ?? 0) + t })
      timer.abort()
      exec.signal?.throwIfAborted()
      checked = true
      if (state.dialogue.isEnabled?.() === false) result = off()
      else {
        const groups = parseExpansionGroups(text)
        if (!groups.length) throw new Error('扩查没有关键词')
        const current = state.dialogue.store.state()
        if (current.status === 'none' || current.read.gen !== state.retrieval.gen) throw new Error('原话库已变更')
        const expanded = expandedRetrieval(groups, state)
        // 碰库前已复核；读标题之后不再增加第三次开关复核。
        if (expanded) result = await finishDialogue(expanded.retrieval, { ...state.dialogue, isEnabled: undefined }, expanded.input)
      }
    }
    if (fellBack && result.kind !== 'off') result = { ...result, notes: [...result.notes, EXPANSION_MODEL_FALLBACK_NOTE] }
  } catch {
    exec.signal?.throwIfAborted()
    result = !checked && state.dialogue.isEnabled?.() === false ? off() : { ...first, notes: [...first.notes, ...(fellBack ? [EXPANSION_MODEL_FALLBACK_NOTE] : []), EXPANSION_FAILED_NOTE] }
  } finally {
    timer.abort()
    signal.removeEventListener('abort', onAbort)
  }
  exec.signal?.throwIfAborted()
  return { result, ...(usageTokens === undefined ? {} : { usageTokens }) }
}
