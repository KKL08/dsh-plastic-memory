import type { DialogueHit } from '../storage/dialogue-records.ts'
import { words } from './dialogue-tokenizer.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { SearchTier } from './ranking.ts'
import { estimateTokens } from '../snapshot.ts'

/** 原话段的稳定身份；不能靠正文去重，相同的话可能说过多次。 */
export const segmentKey = (s: Pick<DialogueSegment, 'sessionId' | 'seq' | 'segment'>): string => JSON.stringify([s.sessionId, s.seq, s.segment])
/** 装填所需的原文及定位信息，不包含库查询分数。 */
export type DialogueSegment = Omit<DialogueHit, 'score' | 'cwd' | 'isSubagent'>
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
  const expressions = match?.all.split(' AND ') ?? []
  const terms = expressions.map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
  const phrases = new Map<string, { phrase: string; isSingleChar: boolean }>()
  const groups = expressions.map(group => [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => {
    const raw = match[2]!
    let normalized = phrases.get(raw)
    if (!normalized) {
      const tokens = words(raw)
      normalized = { phrase: ` ${tokens.join(' ')} `, isSingleChar: tokens.length === 1 && [...raw].length === 1 }
      phrases.set(raw, normalized)
    }
    return { column: match[1]!, ...normalized }
  }))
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
    const score = 'score' in segment && typeof segment.score === 'number' ? segment.score : -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort(compare).map(({ score: _score, ...row }) => row)
  return { match, terms, rank, termMatches }
}

/** 给一组原文段分档；库命中用 bm25，同档的独立段用覆盖词数及短段优先。 */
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
/** 消息中的命中段，记录该段的检索项和是否来自召回。 */
export interface DialogueMessageSegment extends DialogueSegment { matched: string[]; isCandidate: boolean }
/** 消息按所属查询判档，分数只来自候选段。 */
export interface DialogueMessageCandidate {
  sessionId: string
  seq: number
  turnSeq: number
  at: number | undefined
  speaker: DialogueSegment['speaker']
  tier: SearchTier
  matched: string[]
  matchedTermCount: number
  score: number
  segments: DialogueMessageSegment[]
  /** 当前补读到的全部段数，包含未命中的段。 */
  segmentCount: number
}
/** 补读只接收调用方已放行的消息，异常原样抛出。 */
export interface RankMessagesInput {
  candidates: readonly DialogueHit[]
  messageOf(segment: DialogueSegment): readonly DialogueSegment[]
  query: string
  tokenizer: DialogueTokenizer
  relaxedTerms?: readonly string[]
}
/** 各路先按自己的查询排序；记忆路的键仍是轮。 */
export interface FuseMessagesInput {
  original: readonly DialogueMessageCandidate[]
  expansions?: Array<{ name: string; order: DialogueMessageCandidate[] }>
  memory?: FusionLane
  expansionWeight: number
  pinnedCount: number
  originalQuery: string
  tokenizer: DialogueTokenizer
}
/** 融合保留归属路的判档，另列相对首轮查询的命中词。 */
export interface FusedDialogueMessage extends DialogueMessageCandidate { rank: number; via: string[]; originalMatched: string[] }
const messageKey = (message: Pick<DialogueMessageCandidate, 'sessionId' | 'seq'>) => JSON.stringify([message.sessionId, message.seq])
function tierOf(matches: readonly TermMatch[], degraded: boolean): SearchTier {
  return matches.length > 0 && matches.every(match => match !== 'none')
    ? degraded || matches.every(match => match === 'whole') ? 'all' : 'substring'
    : 'partial'
}

/** 单段逐项匹配；多段应共用同一个分档器。 */
export function termMatchesOf(text: string, query: string, tokenizer: DialogueTokenizer): TermMatch[] {
  return createSegmentRanker(query, tokenizer).termMatches(text)
}
/** 同一消息的各段合并判档，补读段不参与打分。 */
export function rankMessages(input: RankMessagesInput): DialogueMessageCandidate[] {
  const { candidates, messageOf, query, tokenizer, relaxedTerms } = input
  const ranker = createSegmentRanker(query, tokenizer)
  const terms = [...new Set(ranker.terms)]
  const messages = new Map<string, DialogueHit[]>()
  for (const candidate of candidates) {
    const key = messageKey(candidate)
    const rows = messages.get(key)
    if (rows) rows.push(candidate)
    else messages.set(key, [candidate])
  }
  const result: DialogueMessageCandidate[] = []
  for (const rows of messages.values()) {
    const segments = messageOf(rows[0]!)
    if (segments.length === 0) continue
    const bySegment = new Map(segments.map(segment => [segmentKey(segment), segment]))
    const presentCandidates = rows.filter(row => bySegment.has(segmentKey(row))).sort((a, b) => a.score - b.score)
    // 消失的候选不再参与本次结果，也不能让补读段单独引入消息。
    if (presentCandidates.length === 0) continue
    const candidateKeys = new Set(presentCandidates.map(segmentKey))
    const matches: TermMatch[] = terms.map(() => 'none')
    const hits = new Map<string, DialogueMessageSegment>()
    for (const segment of segments) {
      const current = ranker.termMatches(segment.text)
      const matched = terms.filter((_, i) => current[i] !== 'none')
      for (let i = 0; i < matches.length; i++) {
        if (current[i] === 'whole' || matches[i] === 'none') matches[i] = current[i]!
      }
      const isCandidate = candidateKeys.has(segmentKey(segment))
      // 召回与逐项匹配的归一不完全相同，在场候选即使命中词为空也要保留。
      if (isCandidate || matched.length > 0) hits.set(segmentKey(segment), { ...segment, matched, isCandidate })
    }
    const matched = terms.filter((_, i) => matches[i] !== 'none')
    const first = bySegment.get(segmentKey(presentCandidates[0]!))!
    result.push({
      sessionId: first.sessionId, seq: first.seq, turnSeq: first.turnSeq, at: first.at, speaker: first.speaker,
      tier: tierOf(matches, tokenizer.degraded), matched,
      matchedTermCount: relaxedTerms === undefined ? matched.length : relaxedTerms.filter(term => matched.includes(term)).length,
      score: Math.min(...presentCandidates.map(row => row.score)),
      segments: [...presentCandidates.map(row => hits.get(segmentKey(row))!), ...[...hits.values()].filter(row => !row.isCandidate).sort((a, b) => a.segment - b.segment)],
      segmentCount: segments.length,
    })
  }
  return result.sort(compareDialogueMessages)
}
/** 消息先比档位和缺词数，再比候选分数和原话顺序。 */
export function compareDialogueMessages(
  a: Pick<DialogueMessageCandidate, 'tier' | 'matchedTermCount' | 'score' | 'at' | 'sessionId' | 'seq'>,
  b: Pick<DialogueMessageCandidate, 'tier' | 'matchedTermCount' | 'score' | 'at' | 'sessionId' | 'seq'>,
): number {
  const tier = DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier]
  if (tier) return tier
  if (a.tier === 'partial' && a.matchedTermCount !== b.matchedTermCount) return b.matchedTermCount - a.matchedTermCount
  if (a.score !== b.score) return a.score - b.score
  if (a.at !== b.at) return a.at === undefined ? 1 : b.at === undefined ? -1 : b.at - a.at
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1
  return b.seq - a.seq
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
/** 先合原话各路，再投影记忆；有扩查时固定首轮头部。 */
export function fuseMessages(input: FuseMessagesInput): FusedDialogueMessage[] {
  const { original, expansions = [], memory, expansionWeight, pinnedCount, originalQuery, tokenizer } = input
  const ranker = createSegmentRanker(originalQuery, tokenizer)
  const terms = [...new Set(ranker.terms)]
  const originalKeys = new Set(original.map(messageKey))
  const merged = new Map<string, DialogueMessageCandidate>()
  for (const order of [original, ...expansions.map(expansion => expansion.order)]) {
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
          previous.isCandidate ||= segment.isCandidate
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
  const pinned = expansions.length > 0 ? { lane: 'original', count: pinnedCount } : undefined
  let fused = fuseLanes(lanes, pinned)
  if (memory) {
    const order = fused.map(entry => merged.get(entry.target)!)
    const projected = projectMemoryLane(memory, order)
    fused = fuseLanes([...lanes, { ...projected, weight: 1 }], pinned)
  }
  return fused.map((entry, rank) => {
    const message = merged.get(entry.target)!
    const present = new Set<string>()
    if (!originalKeys.has(entry.target)) {
      for (const segment of message.segments) {
        const matches = ranker.termMatches(segment.text)
        for (let i = 0; i < terms.length; i++) if (matches[i] !== 'none') present.add(terms[i]!)
      }
    }
    return { ...message, rank, via: [...new Set(entry.sources.map(source => source.lane))], originalMatched: originalKeys.has(entry.target) ? message.matched : terms.filter(term => present.has(term)) }
  })
}
