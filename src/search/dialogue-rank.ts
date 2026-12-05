import type { DialogueHit } from '../storage/dialogue-records.ts'
import type { DialogueTokenizer } from './dialogue-tokenizer.ts'
import type { SearchTier } from './ranking.ts'
import { estimateTokens } from '../snapshot.ts'
import { groupQueryTerms, judgeTopHit } from './coverage.ts'

/** 原话段的稳定身份；不能靠正文去重，相同的话可能说过多次。 */
export const segmentKey = (s: Pick<DialogueSegment, 'sessionId' | 'seq' | 'segment'>): string => JSON.stringify([s.sessionId, s.seq, s.segment])
/** 装填所需的原文及定位信息，不包含库查询分数。 */
export type DialogueSegment = Omit<DialogueHit, 'score' | 'cwd' | 'isSubagent'>
/** 候选段的档位与命中信息；放宽时 matched 是整条消息的并集。 */
export interface DialogueRankedHit extends DialogueHit {
  tier: SearchTier
  matched: string[]
  matchedTermCount: number
  isAssembled: boolean
}
/** 一轮只取最好段的分数，不因长消息段多而加分。 */
export interface DialogueTurnCandidate {
  sessionId: string
  turnSeq: number
  at: number | undefined
  tier: SearchTier
  score: number
  hits: DialogueRankedHit[]
  via: string[]
  /** 融合后的名次（0 起）：有它时排序按它，不再比档位和分数。 */
  rank?: number
}
/** 会话内按轮序号排列，best 用于会话分组排序。 */
export interface DialogueSessionGroup { sessionId: string; turns: DialogueTurnCandidate[]; best: DialogueTurnCandidate }
/** 装填读取器只交回已放行的消息和背景；背景读取失败由执行器终止后续背景。 */
export interface FillSource {
  messageOf(hit: DialogueSegment): readonly DialogueSegment[]
  snippetOf(turn: DialogueTurnCandidate): { hit: DialogueSegment & { matched: string[] }; question: string | undefined }
  background(turn: DialogueTurnCandidate, includeAdjacent: boolean): Iterable<DialogueSegment>
}
/** 输出段的原始身份保留，hitTurnSeq 指向它为哪一轮命中服务。 */
export interface FilledDialogueSegment extends DialogueSegment {
  hitTurnSeq: number
  isHit: boolean
  matched: string[]
  isClipped: boolean
  /** 与片段一起计费、一起去留，渲染时作为本轮提问行。 */
  questionLine?: string
}
/** 装填结果按实际文本计费；required 保留全词轮应给的命中段，供收尾重算省略数。 */
export interface DialogueFill {
  segments: FilledDialogueSegment[]
  usedTokens: number
  omittedTurns: number
  partialTurns: number
  required: string[][]
}
// 与记忆一路 TIER_ORDER 不同：原话的 substring 表示词都出现，只是未按整词命中，应优先于缺词。
const DIALOGUE_TIER_ORDER: Record<SearchTier, number> = { all: 0, substring: 1, partial: 2 }
const compare = (a: { tier: SearchTier; score: number }, b: { tier: SearchTier; score: number }) => DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier] || a.score - b.score
/** 含全部检索项：整词命中、子串命中及跨段凑齐都算。 */
export const hasAllTerms = (tier: SearchTier): boolean => tier === 'all' || tier === 'substring'

/** 原话候选先比档位，缺词档先比命中词数，再比库分数和消息新旧。 */
export function compareDialogueHits(
  a: Pick<DialogueRankedHit, 'tier' | 'matchedTermCount' | 'score' | 'at' | 'sessionId' | 'seq' | 'segment'>,
  b: Pick<DialogueRankedHit, 'tier' | 'matchedTermCount' | 'score' | 'at' | 'sessionId' | 'seq' | 'segment'>,
): number {
  const tier = DIALOGUE_TIER_ORDER[a.tier] - DIALOGUE_TIER_ORDER[b.tier]
  if (tier) return tier
  if (a.tier === 'partial' && a.matchedTermCount !== b.matchedTermCount) return b.matchedTermCount - a.matchedTermCount
  if (a.score !== b.score) return a.score - b.score
  if (a.at !== b.at) return a.at === undefined ? 1 : b.at === undefined ? -1 : b.at - a.at
  if (a.sessionId !== b.sessionId) return a.sessionId < b.sessionId ? -1 : 1
  return b.seq - a.seq || a.segment - b.segment
}
// unicode61 把下划线当分隔符，并折叠带单个变音符的拉丁字母。
const words = (text: string) => [...text].map(ch => {
  const decomposed = ch.normalize('NFD')
  return /^\p{Script=Latin}\p{M}$/u.test(decomposed) ? decomposed[0]! : ch
}).join('').match(/[\p{L}\p{N}\p{Co}]+/gu) ?? []
const phraseIn = (column: string, phrase: string) => ` ${words(column).join(' ')} `.includes(` ${words(phrase).join(' ')} `)

/** 查询词来自实际 FTS 表达式，保留分词器的停用词与降级口径。 */
export function dialogueTerms(query: string, tokenizer: DialogueTokenizer): string[] {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group => group.match(/"([^"]+)"/)?.[1] ?? '').filter(Boolean)
}
// 与 dialogueTerms 按同样的 AND 边界切组，保留短语所属列，避免把二元组短语当作整词命中。
function dialogueTermForms(query: string, tokenizer: DialogueTokenizer) {
  return (tokenizer.match(query)?.all.split(' AND ') ?? []).map(group =>
    [...group.matchAll(/([wbc]) : "([^"]+)"/g)].map(match => ({ column: match[1]!, phrase: match[2]! })))
}

/** 给一组原文段分档；库命中用 bm25，同档的独立段用覆盖词数及短段优先。 */
export function rankSegments<T extends { text: string }>(segments: readonly T[], query: string, tokenizer: DialogueTokenizer): Array<{ segment: T; tier: SearchTier; matched: string[] }> {
  const terms = dialogueTerms(query, tokenizer)
  const groups = dialogueTermForms(query, tokenizer)
  return segments.map(segment => {
    const columns = tokenizer.columns(segment.text)
    // 单字组只有 c 列一项，它在 w 列里单独成词同样算整词命中；b 列的二元组短语不拿来比 w 列
    const whole = groups.map(forms => forms.some(({ column, phrase }) => column !== 'b' && phraseIn(columns.w, phrase)))
    const present = groups.map((forms, i) => whole[i] || forms.some(({ column, phrase }) => (column === 'b' && phraseIn(columns.b, phrase)) || (column === 'c' && words(phrase).length === 1 && [...phrase].length === 1 && phraseIn(columns.c, phrase))))
    const tier: SearchTier = terms.length > 0 && present.every(Boolean) ? (tokenizer.degraded || whole.every(Boolean) ? 'all' : 'substring') : 'partial'
    const matched = terms.filter((_, i) => present[i])
    const score = 'score' in segment && typeof segment.score === 'number' ? segment.score : -matched.length + estimateTokens(segment.text) / (estimateTokens(segment.text) + 1)
    return { segment, tier, matched, score }
  }).sort(compare).map(({ score: _score, ...row }) => row)
}

/** 按会话和轮聚合，取最好段，不累加；调用方须先为每段分档。 */
export function groupHitsByTurn(hits: readonly DialogueRankedHit[]): DialogueTurnCandidate[] {
  const turns = new Map<string, DialogueTurnCandidate>()
  for (const hit of [...hits].sort(compareDialogueHits)) {
    const key = JSON.stringify([hit.sessionId, hit.turnSeq])
    const tier = hit.tier
    const previous = turns.get(key)
    if (!previous) turns.set(key, { sessionId: hit.sessionId, turnSeq: hit.turnSeq, at: hit.at, tier, score: hit.score, hits: [hit], via: ['dialogue-fts'] })
    else {
      if (!previous.hits.some(h => segmentKey(h) === segmentKey(hit))) previous.hits.push(hit)
    }
  }
  return [...turns.values()]
}
/** 轮序号反映原始对话顺序，避免缺失或倒退的时刻打乱上下文。 */
export const compareDialogueTurns = (a: { turnSeq: number }, b: { turnSeq: number }): number => a.turnSeq - b.turnSeq

/** 两轮谁在前：都有融合名次时按名次，否则按代表段的原话排序。 */
export const compareTurns = (a: DialogueTurnCandidate, b: DialogueTurnCandidate) => a.rank !== undefined && b.rank !== undefined ? a.rank - b.rank : compareDialogueHits(a.hits[0]!, b.hits[0]!)

/** 组间按最好轮，组内统一按轮序号；不做预算取舍。 */
export function orderCandidates(turns: readonly DialogueTurnCandidate[]): DialogueSessionGroup[] {
  const groups = new Map<string, DialogueSessionGroup>()
  for (const turn of turns) {
    const group = groups.get(turn.sessionId)
    if (!group) groups.set(turn.sessionId, { sessionId: turn.sessionId, turns: [turn], best: turn })
    else { group.turns.push(turn); if (compareTurns(turn, group.best) < 0) group.best = turn }
  }
  for (const group of groups.values()) group.turns.sort(compareDialogueTurns)
  return [...groups.values()].sort((a, b) => compareTurns(a.best, b.best))
}

/** 融合的参数 k：名次差在头部影响大、往后变平。 */
export const RRF_K = 60
/**
 * 融合的一路：每个候选给稳定身份、所属的轮、这一路里的名次（1 起，可以并列）。原始分数留在各路内部。
 * weight：这一路的 1/(k+名次) 乘的系数，缺省 1；扩查的各路比原查询低。
 */
export interface FusionLane { name: string; items: ReadonlyArray<{ id: string; turn: string; rank: number }>; weight?: number }
/** 融合结果的一轮：合并后的分数，和来自哪几路的哪些候选（按各自的名次）。 */
export interface FusedTurn { turn: string; score: number; sources: Array<{ lane: string; id: string }> }

/**
 * 多路按名次合并（RRF）：每一路里一轮取它最好的候选的名次，各路的 weight/(k+名次) 相加（weight 缺省 1），不比原始分数；名次用候选给的值，并列的同分。
 * pinned 指定一路的前几轮固定在最前、按那一路的顺序，其余按合并分数排；分数相同时先出现的在前。
 */
export function fuseLanes(lanes: readonly FusionLane[], pinned?: { lane: string; count: number }): FusedTurn[] {
  const fused = new Map<string, FusedTurn & { order: number }>()
  const laneOrders = new Map<string, string[]>()
  for (const lane of lanes) {
    const best = new Map<string, number>()
    for (const item of lane.items) if (!best.has(item.turn) || item.rank < best.get(item.turn)!) best.set(item.turn, item.rank)
    const order = [...best.entries()].sort((a, b) => a[1] - b[1])
    laneOrders.set(lane.name, order.map(([turn]) => turn))
    for (const [turn, rank] of order) {
      let entry = fused.get(turn)
      if (!entry) fused.set(turn, entry = { turn, score: 0, sources: [], order: fused.size })
      entry.score += (lane.weight ?? 1) / (RRF_K + rank)
    }
  }
  const ranked = [...fused.values()].sort((a, b) => b.score - a.score || a.order - b.order)
  for (const entry of ranked) {
    const items = lanes.flatMap(lane => lane.items.filter(item => item.turn === entry.turn).map(item => ({ lane: lane.name, id: item.id, rank: item.rank })))
    entry.sources = items.sort((a, b) => a.rank - b.rank).map(({ lane, id }) => ({ lane, id }))
  }
  const head = pinned === undefined ? [] : (laneOrders.get(pinned.lane) ?? []).slice(0, Math.max(0, pinned.count))
  const ordered = [...head.map(turn => fused.get(turn)!), ...ranked.filter(entry => !head.includes(entry.turn))]
  return ordered.map(({ turn, score, sources }) => ({ turn, score, sources }))
}

/** 缺词只保留前三轮，给最相关的结果留足内容。 */
export const MAX_PARTIAL_TURNS = 3
/** 片段保留命中前一百码点，补足句首语境。 */
export const SNIPPET_BEFORE = 100
/** 片段保留从命中位置起二百码点，让后文有解释空间。 */
export const SNIPPET_AFTER = 200
/** 每条背景只占一百 token，给命中正文保留预算。 */
export const BACKGROUND_MAX_TOKENS = 100
/** 提问只带开头六十码点，给回答片段留足预算。 */
export const QUESTION_LINE_MAX = 60
const ELLIPSIS = '…'

/** 原查询判弱；首轮用代表消息的命中并集，扩查新增轮只重新检查代表段。 */
export function isWeakTurn(turn: DialogueTurnCandidate, query: string, tokenizer: DialogueTokenizer, isFirstRound: boolean): boolean {
  const terms = [...new Set(dialogueTerms(query, tokenizer))]
  const matched = isFirstRound ? turn.hits[0]!.matched : rankSegments([turn.hits[0]!], query, tokenizer)[0]!.matched
  return judgeTopHit(groupQueryTerms(query, terms, text => dialogueTerms(text, tokenizer)), terms, terms.map(term => matched.includes(term))).weak
}

/** 装填时别处已给的内容和原查询的判弱口径。 */
export interface FillContext {
  /** 别处给过的完整段，不再给、不计费。 */
  given?: ReadonlySet<string>
  /** 已附在记忆下面的轮不占独立第一名或缺词名额。 */
  attached?: ReadonlySet<string>
  costOf?(segment: DialogueSegment): number
  isWeakTurn(turn: DialogueTurnCandidate): boolean
  /** 窗口定位的检索项顺序；放宽时先试范围内较少见的参与词。 */
  snippetTerms: readonly string[]
}

/** 省略只数全词轮应给的命中内容；完整背景和别处给过的段也算已给。 */
export function countOmittedTurns(required: readonly (readonly string[])[], selected: ReadonlySet<string>): Pick<DialogueFill, 'omittedTurns' | 'partialTurns'> {
  let omittedTurns = 0, partialTurns = 0
  for (const keys of required) {
    const count = keys.filter(key => selected.has(key)).length
    if (count === 0) omittedTurns++
    else if (count < keys.length) partialTurns++
  }
  return { omittedTurns, partialTurns }
}

function snippet(hit: Pick<DialogueRankedHit, 'text' | 'matched'>, terms: readonly string[]): string {
  let position = 0
  const lower = hit.text.toLowerCase()
  for (const term of hit.matched.toSorted((a, b) => terms.indexOf(a) - terms.indexOf(b))) {
    let index = lower.indexOf(term.toLowerCase())
    if (index < 0) index = lower.indexOf(term.replace(/\s/g, '').toLowerCase())
    if (index >= 0) { position = [...hit.text.slice(0, index)].length; break }
  }
  const points = [...hit.text]
  const start = Math.max(0, position - SNIPPET_BEFORE), end = position + SNIPPET_AFTER
  return (start > 0 ? ELLIPSIS : '') + points.slice(start, end).join('').trim() + (end < points.length ? ELLIPSIS : '')
}
function backgroundText(text: string): string {
  if (estimateTokens(text) <= BACKGROUND_MAX_TOKENS) return text
  const points = [...text]
  let end = 0
  while (end < points.length && estimateTokens(points.slice(0, end + 1).join('') + ELLIPSIS) <= BACKGROUND_MAX_TOKENS) end++
  return points.slice(0, end).join('') + ELLIPSIS
}
const turnKey = (turn: { sessionId: string; turnSeq: number }) => JSON.stringify([turn.sessionId, turn.turnSeq])

/** 按最终名次逐轮装命中和背景；任何应装内容放不下就停止。 */
export function fillBudget(turns: readonly DialogueTurnCandidate[], source: FillSource, budgetTokens: number, context: FillContext): DialogueFill {
  const attached = context.attached ?? new Set<string>()
  const first = turns.find(turn => !attached.has(turnKey(turn)))
  const fullFirst = first !== undefined && (hasAllTerms(first.tier) || !context.isWeakTurn(first))
  const whole = fullFirst ? source.messageOf(first!.hits[0]!) : []
  const required = turns.filter(turn => !attached.has(turnKey(turn)) && hasAllTerms(turn.tier)).map(turn => (turn === first && fullFirst ? whole : [turn.hits[0]!]).map(segmentKey))
  const result: DialogueFill = { segments: [], usedTokens: 0, omittedTurns: 0, partialTurns: 0, required }
  const selected = new Set(context.given)
  const backgroundTurns = new Set<string>()
  const costOf = (segment: DialogueSegment) => selected.has(segmentKey(segment)) ? 0 : context.costOf?.(segment) ?? estimateTokens(segment.text)
  const add = (segment: DialogueSegment & { questionLine?: string }, turn: DialogueTurnCandidate, isHit: boolean, isClipped: boolean, matched: string[]): boolean => {
    const key = segmentKey(segment)
    if (selected.has(key)) return true
    // 正文沿用与已展示记忆相同即免计的规则，提问行只增加合并文本的差额。
    const cost = costOf(segment) + (segment.questionLine === undefined ? 0 : estimateTokens(segment.questionLine + '\n' + segment.text) - estimateTokens(segment.text))
    if (result.usedTokens + cost > budgetTokens) return false
    result.segments.push({ ...segment, hitTurnSeq: turn.turnSeq, isHit, matched, isClipped })
    result.usedTokens += cost
    if (!isClipped) selected.add(key)
    if (!isHit) backgroundTurns.add(turnKey(segment))
    return true
  }
  let partial = 0
  for (const turn of turns) {
    const hit = turn.hits[0]!
    const isAttached = attached.has(turnKey(turn))
    const all = hasAllTerms(turn.tier)
    if (isAttached && !all) continue
    const occupiesPartial = !isAttached && !all && !backgroundTurns.has(turnKey(turn))
    if (occupiesPartial && partial === MAX_PARTIAL_TURNS) continue
    if (occupiesPartial) partial++
    const isWhole = turn === first && fullFirst
    if (isWhole && whole.reduce((sum, segment) => sum + costOf(segment), 0) > budgetTokens - result.usedTokens) {
      const index = whole.findIndex(segment => segmentKey(segment) === segmentKey(hit))
      const ordered = [whole[index]!, ...Array.from({ length: whole.length }, (_, i) => [whole[index + i + 1], whole[index - i - 1]]).flat().filter((segment): segment is DialogueSegment => segment !== undefined)]
      for (const segment of ordered) if (!add(segment, turn, true, false, hit.matched)) break
      break
    }
    const clipped = !isWhole && !all
    const picked = clipped ? source.snippetOf(turn) : { hit, question: undefined }
    const question = picked.question === undefined ? undefined : [...picked.question]
    const questionLine = question === undefined ? undefined : '问：' + question.slice(0, QUESTION_LINE_MAX).join('') + (question.length > QUESTION_LINE_MAX ? ELLIPSIS : '')
    const content = isWhole ? whole : [clipped ? { ...picked.hit, text: snippet(picked.hit, context.snippetTerms), ...(questionLine === undefined ? {} : { questionLine }) } : hit]
    let fits = true
    for (const segment of content) if (!add(segment, turn, true, clipped, picked.hit.matched)) { fits = false; break }
    if (!fits) break
    if (isAttached || clipped || result.usedTokens >= budgetTokens) continue
    for (const segment of source.background(turn, isWhole)) {
      const text = backgroundText(segment.text)
      if (!add({ ...segment, text }, turn, false, text !== segment.text, [])) { fits = false; break }
    }
    if (!fits) break
  }
  Object.assign(result, countOmittedTurns(required, selected))
  return result
}
