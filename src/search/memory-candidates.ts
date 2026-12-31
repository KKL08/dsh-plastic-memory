import { isPendingDelegated, type MemoryRecord, type PriorStateEntry } from '../record-schema.ts'
import type { MemoryStore, QueryScope } from '../store.ts'
import { expandQueryTerms } from '../text.ts'
import { isCompleteRead, resolveLiveFirst, type LocatedRecord } from '../storage/table.ts'
import { isExpired, withinValidity } from '../record-freshness.ts'
import { tokenizerForQuery, type QueryTokenizerOptions } from './jieba-segmenter.ts'
import { CJK } from './tokenizer.ts'
import { anchorTerms, compareRanked, pendingLast, rankRecords, tokenHitsIn, type RankedRecord, type SearchTier } from './ranking.ts'
import { groupQueryTerms, termHitCounts, type TermGroup, type TermHitCount } from './coverage.ts'
import { hasTime, isInTime, memoryTimes, type TimeRange } from './search-conditions.ts'
import type { TopicContext } from './topic-context.ts'

/**
 * 记忆检索的取候选：范围读取、同 id 取舍、有效期过滤、分档打分、排序、id 直达置顶。
 * 只读，不记召回、不看会话快照、不遮盖、不截断；这些都在调用方拿到候选之后做。
 * 一次调用只读一次盘（填了类型而候选为空时为分辨原因再读一次），调用方全程用这一份，不再按 id 重读。
 */

/**
 * 纯语义命中（semantic）由检索融合补入，关键词召回只产生当前内容的三档（见 SearchTier）或旧状态命中（prior-state）：当前内容一个档都不在，
 * 变化记录里某一条「之前是什么」覆盖了查询的全部有效词项。旧状态命中只在查询带 includesPriorState 时出现，排在所有当前内容命中之后。
 */
export type CandidateTier = SearchTier | 'prior-state' | 'semantic'

/** 一条候选。record 是读盘原样，名称、摘要、正文都还没遮盖密钥，输出前由调用方遮。 */
export interface MemoryCandidate {
  record: MemoryRecord
  /** 记忆文件的绝对路径。文件名来自记忆名称，同样可能带密钥，输出前由调用方处理。 */
  filePath: string
  tier: CandidateTier
  /**
   * 与 diagnostics.tokens 逐项对应：这条记录的当前内容有没有命中该 token。节选位置、逐条命中说明、逐词命中条数都从它算。
   * 旧状态命中的当前内容没有命中，全为 false。
   */
  tokenHits: readonly boolean[]
  /** 只有旧状态命中才有：覆盖了全部词项的那一条变化记录（从新到旧找到的第一条）。 */
  priorState?: PriorStateEntry
}

/** 逐词命中条数，多带旧状态命中里完整出现这个词的条数（有旧状态命中时才有）。 */
export interface MemoryTermHitCount extends TermHitCount {
  priorCount?: number
}

/** 说明要用的查询侧信息，和候选出自同一次分词、同一次读盘。只描述记忆这一路的切词。 */
export interface MemorySearchDiagnostics {
  /** 范围内读盘列出的记录数，与排序使用的全库条数一致。 */
  listedCount: number
  /** 参与打分的查询 token（去重、去掉单字母和纯数字）。 */
  tokens: readonly string[]
  /** 旧的子串词项：只给第三档用，兜住 id 这类不打分字段的子串命中。 */
  legacyTerms: readonly string[]
  /** 查询分组：判弱、逐词命中条数、逐条命中说明共用。 */
  groups: readonly TermGroup[]
  /** 逐词命中条数，按全部候选算（不受调用方截断、过滤影响）；当前内容和旧状态分开计（见 candidateTermHits）。 */
  termHits: readonly MemoryTermHitCount[]
  /**
   * 填了类型而候选为空、并且这几类在范围内确实没有有效记忆时才有：范围内不限类型能查到的有效记忆按类型的条数。
   * 这几类有记忆（只是关键词没对上）时为 undefined。
   */
  missingTypeCounts?: ReadonlyArray<{ type: string; count: number }>
}

export interface MemoryCandidateSet {
  /** 排好序的全部候选，名次就是下标；没有按条数截断。 */
  candidates: readonly MemoryCandidate[]
  /** 查询恰等于某条可见记忆的 id：那一条在下标 0。 */
  isDirectHit: boolean
  /** 这次检索判有效期用的时刻：分词完成后、读盘前取的。调用方算陈旧提示、记召回都用它，不另取一次。 */
  at: number
  diagnostics: MemorySearchDiagnostics
  /** 查询限了时间才有：范围外同时含全部关键词的（口径同 match: all，含旧状态命中和 id 直达），只用来说明范围外有没有。 */
  outside?: MemoryOutside
  /** 主题信息：只有带主题的取候选（search/topic-context 的 findTopicCandidates）才有，findMemoryCandidates 不给。 */
  topics?: TopicContext
}

export interface MemoryOutside {
  records: readonly MemoryRecord[]
  /** 这次该读的记忆都读到了，可以下「没有」的结论。 */
  isComplete: boolean
}

export interface MemoryCandidateQuery {
  query: string
  /** 只要这段时间记下、更新或再次提到的记忆。 */
  time?: TimeRange
  /** 空数组当没填：模型传 [] 表达的是不筛，按字面过滤会把全部记忆滤掉。 */
  types?: readonly string[]
  scope: QueryScope
  /** 新建判重包含尚未生效的记忆，仍排除已过期的。 */
  includesNotYetInEffect?: boolean
  /**
   * 补旧状态命中（缺省不补）：只有 memory_search 的普通记忆检索传。当前内容的三档结果和顺序不变，
   * 只对它们之外的记忆看变化记录（见 CandidateTier）。新建判重、梦境回看、语义桥、子 agent 成组接受不传：它们比的是现在的内容。
   */
  includesPriorState?: boolean
}

export interface MemoryCandidateDeps {
  /** 只用到读取。 */
  store: Pick<MemoryStore, 'readRaw'>
  /** 分词器选项：用户词典路径（现读）与降级告警的日志器。 */
  tokenizer?: QueryTokenizerOptions
  /** 时钟，缺省取当前时间。 */
  now?: () => number
}

const CJK_CHAR = new RegExp(`[${CJK}]`, 'u')

/** 单个字母、纯数字几乎在每个文件里出现：既不作为打分 token，也不能进 any 模式预筛。单个 CJK 字是实词，保留。 */
function isNoiseTerm(term: string): boolean {
  return /^\p{N}+$/u.test(term) || ([...term].length === 1 && !CJK_CHAR.test(term))
}

/**
 * 填的类型在范围内有没有有效记忆：按同一范围再读一次原始记录（不带预筛、不带类型过滤），分两路算。
 * 存在性按搜索路径同序——先按请求类型过滤再取舍、过滤：同 id 跨作用域两份类型不同时，搜旧类型能搜到旧的那份，
 * 先取舍再看类型会把它漏掉。条数另算——不按类型过滤、直接取舍过滤后按类型计数，是「不限类型时能查到的有效记忆」视图，
 * 同 id 两份只计一份。类型存在时返回 undefined。
 */
async function missingTypeCounts(
  types: readonly string[],
  scope: QueryScope,
  liveOf: (records: readonly LocatedRecord[]) => LocatedRecord[],
  store: MemoryCandidateDeps['store'],
): Promise<Array<{ type: string; count: number }> | undefined> {
  const read = await store.readRaw(scope)
  if (liveOf(read.records.filter(l => types.includes(l.record.type))).length > 0) return undefined
  const counts = new Map<string, number>()
  for (const l of liveOf(read.records)) counts.set(l.record.type, (counts.get(l.record.type) ?? 0) + 1)
  return [...counts].map(([type, count]) => ({ type, count }))
}

export async function findMemoryCandidates(q: MemoryCandidateQuery, deps: MemoryCandidateDeps): Promise<MemoryCandidateSet> {
  const hint = q.scope.kind === 'global' ? undefined : q.scope.workspacePath
  // 查询与记录两侧共用这一个分词器：查询含汉字时是 jieba 档（首次搜索才加载），否则 bigram
  const tokenize = await tokenizerForQuery(q.query, deps.tokenizer)
  // 两套词项：新 token 定前两档并打分（分词命中计词频，字段子串命中只计命中）；旧词项（expandQueryTerms）给第三档，
  // 兜住 id 这类不打分字段的子串命中，保证今天靠子串能命中的查询仍命中
  const tokens = [...new Set(tokenize(q.query))].filter(t => !isNoiseTerm(t))
  const legacyTerms = expandQueryTerms(q.query)
  // 预筛词 = token ∪ 旧词项，any 模式；两侧同一分词器，记录侧 token 必是原文连续子串，字段子串命中按定义也是，所以预筛是超集。
  // 并集里出现噪声词项（单字母、纯数字）时不预筛：剔掉它会漏掉只靠它命中的记录，留着它预筛也几乎不跳过任何文件。
  const unionTerms = [...new Set([...tokens, ...legacyTerms])]
  const prefilter = unionTerms.length > 0 && !unionTerms.some(isNoiseTerm)
    ? { prefilterTerms: unionTerms, prefilterMatch: 'any' as const }
    : {}
  // 分词可能要等词典加载，时刻在它之后取：加载期间到期的记忆不进候选
  const now = deps.now?.() ?? Date.now()
  // 与快照预读同一条路：按范围读取 → 同 id 取舍 → active → 有效期过滤（新建判重还包含尚未生效的）
  const hasTypes = q.types !== undefined && q.types.length > 0
  const typeFilter = hasTypes ? { types: [...q.types!] } : {}
  const read = await deps.store.readRaw(q.scope, { ...typeFilter, ...prefilter })
  const liveOf = (records: readonly LocatedRecord[]) => resolveLiveFirst(records, { workspacePath: hint })
    .filter(l => l.record.status === 'active' && (q.includesNotYetInEffect ? !isExpired(l.record, now) : withinValidity(l.record, now)))
  const isWanted = (l: LocatedRecord) => !hasTime(q.time) || memoryTimes(l.record).some(at => isInTime(q.time!, at))
  const live = liveOf(read.records)
  const located = live.filter(isWanted)
  const records = located.map(l => l.record)
  // 类型缺失：填了 types 而候选为空，才按同一范围再读一次（不带预筛、不带类型过滤）分辨是这几类没有、还是关键词没对上。
  // 首次候选非空就证明这几类有记忆，二次读不推翻它：预筛改变参与取舍的副本，二次读可能选中另一份已过期的副本。
  const typeCounts = hasTypes && records.length === 0
    ? await missingTypeCounts(q.types!, q.scope, found => liveOf(found).filter(isWanted), deps.store)
    : undefined
  // 取舍后同 id 只留一份，命中按 id 取回它的文件绝对路径
  const filePathOf = new Map(live.map(l => [l.record.id, l.filePath]))

  const directId = q.query.trim()
  /** 给一组记录分档、排序、id 置顶，再补旧状态命中。 */
  const candidatesOf = (records: readonly MemoryRecord[]) => {
    let ranked: RankedRecord[]
    if (tokens.length === 0 && legacyTerms.length === 0) {
      // 零 token 查询：不做关键词过滤，范围内全部按 confidence、lastConfirmedAt 排
      ranked = records.map(record => ({ record, tier: 'all' as const, coverage: 0, anchorHits: 0, score: 0, tokenHits: [] }))
    } else {
      ranked = rankRecords({ tokens, legacyTerms, anchors: anchorTerms(q.query), records, listedCount: read.listedCount, tokenize })
    }
    // 主档在前、待确认在后（深度浅的在前）：主档命中不足时待确认才露出
    ranked = pendingLast(ranked.sort(compareRanked))
    // id 直达：查询恰等于某条可见记忆的 id，该条排第一
    const direct = ranked.findIndex(e => e.record.id === directId)
    if (direct > 0) ranked.unshift(...ranked.splice(direct, 1))

    const candidates: MemoryCandidate[] = ranked.map(e => ({ record: e.record, filePath: filePathOf.get(e.record.id)!, tier: e.tier, tokenHits: e.tokenHits }))
    if (q.includesPriorState && tokens.length > 0) {
      const current = new Set(ranked.map(e => e.record))
      // 旧状态命中的当前内容一个词项都没命中，各条共用这一份全为 false 的命中表（只读）
      const noCurrentHits = new Array<boolean>(tokens.length).fill(false)
      candidates.push(...records.filter(r => !current.has(r)).flatMap(record => {
        // 同一条「之前是什么」覆盖全部有效词项才算：任一词项命中会让「部署脚本」碰上「人事部署调整」
        const entry = record.changeTrail?.find((c): c is PriorStateEntry =>
          c.previous !== undefined && tokenHitsIn([c.previous], tokens, tokenize).every(Boolean))
        return entry === undefined ? [] : [{ record, filePath: filePathOf.get(record.id)!, tier: 'prior-state' as const, tokenHits: noCurrentHits, priorState: entry }]
      }).sort(comparePriorState))
    }
    return { candidates, isDirectHit: direct >= 0 }
  }

  const groups = groupQueryTerms(q.query, tokens, tokenize)
  const { candidates, isDirectHit } = candidatesOf(records)
  // 没有可打分的词项时没有「全部关键词」可言
  const outside = hasTime(q.time) && tokens.length > 0 ? {
    records: candidatesOf(live.filter(l => !isWanted(l)).map(l => l.record)).candidates
      .filter(c => c.tier === 'all' || c.tier === 'prior-state' || c.record.id === directId).map(c => c.record),
    isComplete: isCompleteRead(read),
  } : undefined
  return {
    candidates,
    isDirectHit,
    at: now,
    ...outside && { outside },
    diagnostics: {
      listedCount: read.listedCount,
      tokens,
      legacyTerms,
      groups,
      termHits: candidateTermHits(groups, tokens, candidates),
      ...(typeCounts !== undefined ? { missingTypeCounts: typeCounts } : {}),
    },
  }
}

/** 旧状态命中之间的先后：同当前内容同档时的末两级（confidence、lastConfirmedAt 降序），待确认的在后。 */
function comparePriorState(x: MemoryCandidate, y: MemoryCandidate): number {
  return Number(isPendingDelegated(x.record)) - Number(isPendingDelegated(y.record))
    || y.record.confidence - x.record.confidence
    || y.record.lastConfirmedAt - x.record.lastConfirmedAt
}

/**
 * 逐词命中条数：当前内容按各候选的 tokenHits 计；有旧状态命中时另计 priorCount（旧状态命中覆盖了全部词项，按全中算整组）。
 * 主题内检索按换过的候选重算时也用它，两处口径一致。
 */
export function candidateTermHits(groups: readonly TermGroup[], tokens: readonly string[], candidates: readonly MemoryCandidate[]): MemoryTermHitCount[] {
  const counts = termHitCounts(groups, tokens, candidates.map(c => c.tokenHits))
  const prior = candidates.filter(c => c.tier === 'prior-state')
  if (prior.length === 0) return counts
  const priorCounts = termHitCounts(groups, tokens, prior.map(() => tokens.map(() => true)))
  return counts.map((c, i) => ({ ...c, priorCount: priorCounts[i]!.count }))
}
