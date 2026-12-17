import type { DialogueSegmentRecord } from '../storage/dialogue-records.ts'
import { words } from './dialogue-tokenizer.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { SearchTier } from './ranking.ts'
import { estimateTokens, tokenTenths } from '../snapshot.ts'

/** 原话段的稳定身份；不能靠正文去重，相同的话可能说过多次。 */
export const segmentKey = (s: Pick<DialogueSegment, 'sessionId' | 'seq' | 'segment'>): string => JSON.stringify([s.sessionId, s.seq, s.segment])
/** 装填所需的原文及定位信息。 */
export type DialogueSegment = DialogueSegmentRecord
/** 输出段的原始身份保留，hitTurnSeq 指向它为哪一轮命中服务。 */
export interface FilledDialogueSegment extends DialogueSegment {
  hitTurnSeq: number
  isHit: boolean
  matched: string[]
  isClipped: boolean
}
// 与记忆一路 TIER_ORDER 不同：原话的 substring 表示词都出现，只是未按整词命中，应优先于缺词。
const DIALOGUE_TIER_ORDER: Record<SearchTier, number> = { all: 0, substring: 1, partial: 2 }
const compare = (a: { tier: SearchTier; score: number }, b: { tier: SearchTier; score: number }) => DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier] || a.score - b.score
/** 含全部检索项：整词命中、子串命中及跨段凑齐都算。 */
export const hasAllTerms = (tier: SearchTier): boolean => tier === 'all' || tier === 'substring'

/** 查询词来自实际 FTS 表达式，保留分词器的停用词与降级口径。 */
export function dialogueTerms(query: string, tokenizer: DialogueTokenizer): string[] {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
}
/**
 * 为同一查询预处理一次短语，rank 可分批接收原文段，各批独立分档和排序。
 * terms 保留查询里的重复项；termMatches 按去重项的首次出现顺序返回匹配类型。
 */
export function createSegmentRanker(query: string, tokenizer: DialogueTokenizer) {
  const match = tokenizer.match(query)
  const expressions = match?.terms ?? []
  const terms = expressions.map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
  const phrases = new Map<string, { phrase: string; isSingleChar: boolean }>()
  // 切词后为空的短语（部首补充区如 ⺀ 这类算汉字却不算字母的字符）在索引里一行都不中，这里也去掉：
  // 它规整后只剩两个空格，而切不出词的列规整后也是两个空格，留着会把这一项判成命中
  const groups = expressions.map(group => [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => {
    const raw = match[2]!
    let normalized = phrases.get(raw)
    if (!normalized) {
      const tokens = words(raw)
      normalized = { phrase: ` ${tokens.join(' ')} `, isSingleChar: tokens.length === 1 && [...raw].length === 1 }
      phrases.set(raw, normalized)
    }
    return { column: match[1]!, ...normalized }
  }).filter(({ phrase }) => phrase.trim() !== ''))
  const uniqueTerms = [...new Set(terms)]
  const termGroups = uniqueTerms.map(term => groups[terms.indexOf(term)]!)
  const termIndices = terms.map(term => uniqueTerms.indexOf(term))
  const termMatches = (text: string): TermMatch[] => {
    const columns = tokenizer.columns(text)
    const w = ` ${words(columns.w).join(' ')} `
    const b = ` ${words(columns.b).join(' ')} `
    const c = ` ${words(columns.c).join(' ')} `
    // 单字组可在 w 列独立成词；二元组短语只在 b 列判断。
    return termGroups.map(forms => {
      const whole = forms.some(({ column, phrase }) => column !== 'b' && w.includes(phrase))
      const present = whole || forms.some(({ column, phrase, isSingleChar }) => (column === 'b' && b.includes(phrase)) || (column === 'c' && isSingleChar && c.includes(phrase)))
      return whole ? 'whole' : present ? 'part' : 'none'
    })
  }
  const rank = <T extends { text: string }>(segments: readonly T[]): Array<{ segment: T; tier: SearchTier; matched: string[] }> => segments.map(segment => {
    const matches = termMatches(segment.text)
    const tier = tierOf(matches, tokenizer.degraded)
    // 段接口保留查询里的重复项，消息接口按去重后的项聚合。
    const matched = terms.filter((_, i) => matches[termIndices[i]!] !== 'none')
    const score = -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort(compare).map(({ score: _score, ...row }) => row)
  return { match, terms, rank, termMatches }
}

/** 给一组原文段分档；同档的段按覆盖词数、再按短段优先。 */
export function rankSegments<T extends { text: string }>(segments: readonly T[], query: string, tokenizer: DialogueTokenizer): Array<{ segment: T; tier: SearchTier; matched: string[] }> {
  return createSegmentRanker(query, tokenizer).rank(segments)
}

/** 融合的参数 k：名次差在头部影响大、往后变平。 */
export const RRF_K = 60
/**
 * 融合的一路：每个候选给稳定身份、融合目标、这一路里的名次（1 起，可以并列）。原始分数留在各路内部。
 * weight：这一路的 1/(k+名次) 乘的系数，缺省 1；扩查的各路比原查询低。
 */
export interface FusionLane { name: string; items: ReadonlyArray<{ id: string; target: string; rank: number }>; weight?: number }
/** 融合结果的一个目标：合并后的分数，和来自哪几路的哪些候选（按各自的名次）。 */
export interface FusedTarget { target: string; score: number; sources: Array<{ lane: string; id: string }> }

/**
 * 多路按名次合并（RRF）：每一路里每个目标取它最好的候选的名次，各路的 weight/(k+名次) 相加（weight 缺省 1），不比原始分数；名次用候选给的值，并列的同分。
 * pinned 指定一路的前几个目标固定在最前、按那一路的顺序，其余按合并分数排；分数相同时先出现的在前。
 */
export function fuseLanes(lanes: readonly FusionLane[], pinned?: { lane: string; count: number }): FusedTarget[] {
  const fused = new Map<string, FusedTarget & { order: number }>()
  const laneOrders = new Map<string, string[]>()
  for (const lane of lanes) {
    const best = new Map<string, number>()
    for (const item of lane.items) if (!best.has(item.target) || item.rank < best.get(item.target)!) best.set(item.target, item.rank)
    const order = [...best.entries()].sort((a, b) => a[1] - b[1])
    laneOrders.set(lane.name, order.map(([target]) => target))
    for (const [target, rank] of order) {
      let entry = fused.get(target)
      if (!entry) fused.set(target, entry = { target, score: 0, sources: [], order: fused.size })
      entry.score += (lane.weight ?? 1) / (RRF_K + rank)
    }
  }
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score || a.order - b.order)
  for (const entry of ranked) {
    const items = lanes.flatMap(lane => lane.items.filter(item => item.target === entry.target).map(item => ({ lane: lane.name, id: item.id, rank: item.rank })))
    entry.sources = items.sort((a, b) => a.rank - b.rank).map(({ lane, id }) => ({ lane, id }))
  }
  const head = pinned === undefined ? [] : (laneOrders.get(pinned.lane) ?? []).slice(0, Math.max(0, pinned.count))
  const ordered = [...head.map(target => fused.get(target)!), ...ranked.filter(entry => !head.includes(entry.target))]
  return ordered.map(({ target, score, sources }) => ({ target, score, sources }))
}

const turnKey = (turn: { sessionId: string; turnSeq: number }) => JSON.stringify([turn.sessionId, turn.turnSeq])

/** 一个去重检索项在段内的匹配强度，顺序与查询一致。 */
export type TermMatch = 'whole' | 'part' | 'none'
/** 给出的一段和它上面的命中项：逐项匹配对得上、且在这条消息命中项里的项，可以为空。 */
export interface DialogueMessageSegment extends DialogueSegment { matched: string[] }
/** 查询定好档的一条候选消息：档位、命中项、分数都来自全文索引，挑段不改它们。 */
export interface DialogueQueryCandidate {
  sessionId: string
  seq: number
  turnSeq: number
  at: number | undefined
  speaker: DialogueSegment['speaker']
  tier: SearchTier
  /** 原查询去重检索项里这条消息实际命中的，按查询先后。 */
  matched: string[]
  /** 缺词档里 matched 属于放宽保留项的个数；其余档是全部检索项数。 */
  matchedTermCount: number
  /** 这条消息在全文索引里的 bm25。 */
  score: number
}
/** 挑好段的候选消息。 */
export interface DialogueMessageCandidate extends DialogueQueryCandidate {
  segments: DialogueMessageSegment[]
  /** 这条消息的总段数，不是进索引的段数。 */
  segmentCount: number
}
/** 补读只接收调用方已放行的消息，异常原样抛出。 */
export interface RankMessagesInput {
  /** 已按查询排好序的候选，挑段保持这个顺序。 */
  candidates: readonly DialogueQueryCandidate[]
  /** 这条消息进索引的段（已按可见性和上下文过滤）和总段数；读不到时段为空。 */
  messageOf(message: Pick<DialogueQueryCandidate, 'sessionId' | 'seq'>): { segments: readonly DialogueSegment[]; segmentCount: number }
  query: string
  tokenizer: DialogueTokenizer
  relaxedTerms?: readonly string[]
  /** 挑段时重新分词的文字量上限（token）：累计到了就不再给下一条挑段，改给第 0 段。 */
  evidenceMaxTokens: number
}
/** 各路先按自己的查询排序；记忆路的键仍是轮。 */
export interface FuseMessagesInput {
  original: readonly DialogueMessageCandidate[]
  /** 已按最高段相似度排好的一路，每条消息只投一票。 */
  semantic?: readonly DialogueMessageCandidate[]
  expansions?: Array<{ name: string; order: DialogueMessageCandidate[] }>
  memory?: FusionLane
  /** 补位那批的消息键：记忆投到同一轮时先投这批以外的消息。 */
  fillKeys?: ReadonlySet<string>
  expansionWeight: number
  pinnedCount: number
  originalQuery: string
  tokenizer: DialogueTokenizer
}
/** 融合保留归属路的判档，另列相对首轮查询的命中词。 */
export interface FusedDialogueMessage extends DialogueMessageCandidate { rank: number; via: string[]; originalMatched: string[] }
/** 一条消息的身份键（会话、序号）：去重、融合、装填都按它认同一条消息。 */
export const messageKey = (message: Pick<DialogueMessageCandidate, 'sessionId' | 'seq'>) => JSON.stringify([message.sessionId, message.seq])
function tierOf(matches: readonly TermMatch[], degraded: boolean): SearchTier {
  return matches.length > 0 && matches.every(match => match !== 'none')
    ? degraded || matches.every(match => match === 'whole') ? 'all' : 'substring'
    : 'partial'
}

/** 单段逐项匹配；多段应共用同一个分档器。 */
export function termMatchesOf(text: string, query: string, tokenizer: DialogueTokenizer): TermMatch[] {
  return createSegmentRanker(query, tokenizer).termMatches(text)
}
/**
 * 给每条候选消息挑段，档位、命中项和分数原样保留，顺序也不变；补读不到的消息丢掉。
 * 每段先逐项匹配，再和消息的命中项取交集（硬切造出来、消息并不含的假词不算证据），只留交集非空的段：
 * 交集项数多的在前（放宽时只数保留项），再按段号。一段都对不上时给第 0 段，段的命中项为空。
 * 挑段要把文字重新分词：累计文字量到 evidenceMaxTokens 之后不再开始下一条的挑段，后面的直接给第 0 段，一条不丢。
 * 交回的 rank 可分批调用，各批按自己的 relaxedTerms 给段排序，文字量上限各批共用、按调用先后累计。
 */
export function createMessageRanker(input: Omit<RankMessagesInput, 'candidates' | 'relaxedTerms'>) {
  const { messageOf, query, tokenizer, evidenceMaxTokens } = input
  const ranker = createSegmentRanker(query, tokenizer)
  const terms = [...new Set(ranker.terms)]
  let usedTenths = 0
  const rank = (candidates: readonly DialogueQueryCandidate[], relaxedTerms?: readonly string[]): DialogueMessageCandidate[] => {
    const weightOf = (segment: DialogueMessageSegment) => relaxedTerms === undefined ? segment.matched.length : segment.matched.filter(term => relaxedTerms.includes(term)).length
    const result: DialogueMessageCandidate[] = []
    for (const candidate of candidates) {
      const { segments, segmentCount } = messageOf(candidate)
      if (segments.length === 0) continue
      const picked: DialogueMessageSegment[] = []
      if (usedTenths < evidenceMaxTokens * 10) {
        for (const segment of segments) {
          usedTenths += tokenTenths(segment.text)
          const matches = ranker.termMatches(segment.text)
          const matched = terms.filter((term, i) => matches[i] !== 'none' && candidate.matched.includes(term))
          if (matched.length > 0) picked.push({ ...segment, matched })
        }
        picked.sort((a, b) => weightOf(b) - weightOf(a) || a.segment - b.segment)
      }
      result.push({ ...candidate, segments: picked.length > 0 ? picked : [{ ...segments[0]!, matched: [] }], segmentCount })
    }
    return result
  }
  return { rank }
}
/** 一批候选挑段，规则见 createMessageRanker。 */
export function rankMessages(input: RankMessagesInput): DialogueMessageCandidate[] {
  return createMessageRanker(input).rank(input.candidates, input.relaxedTerms)
}
/** 没有整词全中消息时首轮为弱，空顺序也算弱。 */
export function isWeakOrder(messages: ReadonlyArray<Pick<DialogueMessageCandidate, 'tier'>>): boolean {
  return !messages.some(message => message.tier === 'all')
}
/** 原话顺序转换为消息名次，从一开始，不并列。 */
export function dialogueLaneOf(order: readonly DialogueMessageCandidate[], name: string, weight?: number): FusionLane {
  return { name, weight, items: order.map((message, i) => ({ id: messageKey(message), target: messageKey(message), rank: i + 1 })) }
}
/** 记忆投给同轮排序最前的消息，保留各项身份和名次。 */
export function projectMemoryLane(lane: FusionLane, order: readonly DialogueMessageCandidate[]): FusionLane {
  const firstByTurn = new Map<string, string>()
  for (const message of order) {
    const turn = turnKey(message)
    if (!firstByTurn.has(turn)) firstByTurn.set(turn, messageKey(message))
  }
  return { ...lane, items: lane.items.flatMap(item => {
    const turn = firstByTurn.get(item.target)
    return turn === undefined ? [] : [{ ...item, target: turn }]
  }) }
}
// 向量票只作补充，权重低于原查询和扩查。
const SEMANTIC_WEIGHT = 0.5
// 限制没有关键词证据的消息，避免它们占满输出窗口。
const SEMANTIC_LIMIT = 3

/** 先合原话各路，再投影记忆；有效扩查优先决定固定条数。 */
export function fuseMessages(input: FuseMessagesInput): FusedDialogueMessage[] {
  const { original, expansions = [], semantic = [], memory, fillKeys = new Set<string>(), expansionWeight, pinnedCount, originalQuery, tokenizer } = input
  const ranker = createSegmentRanker(originalQuery, tokenizer)
  const terms = [...new Set(ranker.terms)]
  const originalKeys = new Set(original.map(messageKey))
  const merged = new Map<string, DialogueMessageCandidate>()
  for (const order of [original, ...expansions.map(expansion => expansion.order), semantic]) {
    for (const message of order) {
      const key = messageKey(message)
      let owner = merged.get(key)
      if (!owner) {
        owner = { ...message, segments: [] }
        merged.set(key, owner)
      }
      const segments = new Map(owner.segments.map(segment => [segmentKey(segment), segment]))
      for (const segment of message.segments) {
        const previous = segments.get(segmentKey(segment))
        if (previous) {
          previous.matched = [...new Set([...previous.matched, ...segment.matched])]
        } else {
          const added = { ...segment, matched: [...segment.matched] }
          owner.segments.push(added)
          segments.set(segmentKey(segment), added)
        }
      }
    }
  }
  const lanes = [dialogueLaneOf(original, 'original'), ...expansions.map(expansion => dialogueLaneOf(expansion.order, expansion.name, expansionWeight))]
  if (semantic.length) lanes.push(dialogueLaneOf(semantic, 'semantic', SEMANTIC_WEIGHT))
  const count = expansions.length ? pinnedCount : semantic.length ? original.slice(0, pinnedCount).filter(m => hasAllTerms(m.tier)).length : 0
  const pinned = count ? { lane: 'original', count } : undefined
  let fused = fuseLanes(lanes, pinned)
  if (memory) {
    // 补位那批排到后面再投：这一轮只有补位消息时才投给补位消息，其余消息拿到的记忆分和补位前一样
    const order = fused.map(entry => merged.get(entry.target)!)
    const projected = projectMemoryLane(memory, [...order.filter(message => !fillKeys.has(messageKey(message))), ...order.filter(message => fillKeys.has(messageKey(message)))])
    fused = fuseLanes([...lanes, { ...projected, weight: 1 }], pinned)
  }
  const pure = new Set(semantic.filter(m => m.matched.length === 0).map(messageKey))
  for (const lane of expansions) for (const message of lane.order) pure.delete(messageKey(message))
  for (const key of originalKeys) pure.delete(key)
  let added = 0
  return fused.filter(entry => !pure.has(entry.target) || ++added <= SEMANTIC_LIMIT).map((entry, rank) => {
    const message = merged.get(entry.target)!
    const present = new Set<string>()
    if (!originalKeys.has(entry.target) && !pure.has(entry.target)) {
      for (const segment of message.segments) {
        const matches = ranker.termMatches(segment.text)
        for (let i = 0; i < terms.length; i++) if (matches[i] !== 'none') present.add(terms[i]!)
      }
    }
    return { ...message, rank, via: [...new Set(entry.sources.map(source => source.lane))], originalMatched: originalKeys.has(entry.target) ? message.matched : terms.filter(term => present.has(term)) }
  })
}
