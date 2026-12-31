import type { CandidateTier } from '../search/memory-candidates.ts'
import { anchorHostOf, anchorsOf, isDshAnchor, type MemoryRecord, type SourceAnchor } from '../record-schema.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import type { DialogueSpeaker } from '../contract-codes.ts'
import { marksOf, messageKey, segmentKey, turnKey } from '../search/message-identity.ts'
import type { DialogueSegment, FusionLane } from '../search/dialogue-rank.ts'
import type { DialogueEvidence, DialogueEvidenceRead } from '../search/dialogue-evidence.ts'
import {
  MEMORY_QUOTE_LIMIT, QUOTE_ANNOTATION_CHARS, attachedQuoteCharsOf, fillMemoryQuotes, isLocatableRange, isSameAsMemory, judgeGuess, keywordRanker, lookbackTurns, memoryLabelOf, memoryQuoteCharsOf, orderTurnsByRelevance,
  pickTurnMessages, quoteCoverage, quoteTurnKey, renderMemoryQuote, resolveAnchorTurns, unlocatedTurns, type GuessTurn, type QuoteTurnView, type SegmentRanker,
} from '../search/memory-quotes.ts'
import {
  QUOTE_NOT_COLLECTED, QUOTE_NO_REVIEW, QUOTE_PENDING, QUOTE_SESSIONS_UNAVAILABLE, QUOTE_SESSION_GONE, QUOTE_UNLOCATED, TURN_NOT_INDEXED_NOTE,
  memoryQuoteStatus, otherHostSourceNote, writtenBodyChars,
} from '../search/dialogue-format.ts'
import type { SearchContext } from './search.ts'
import { checkAnchor, quoteReadPolicy, sessionReadPolicy, type SessionTable } from './session-access.ts'
import { DIALOGUE_CONTEXT_UNAVAILABLE, type DialogueContextFilter } from './dialogue-search.ts'
import type { MergeLimit } from '../search/dialogue-windows.ts'
import type { SegmentGiven } from '../search/full-text-ledger.ts'
import type { TimeRange } from '../search/search-conditions.ts'

/**
 * 记忆带原话的执行器：给 memory_search 排名靠前的记忆取出处那一轮的一问一答。
 * 只读对话记录库和这次检索的会话表，不读会话日志（追库在调用方，和原话检索共用）；锚取自同一次检索的候选，不再按 id 读记忆。
 */

/** 取原话要用的边界。 */
export interface MemoryQuoteDeps {
  evidence: DialogueEvidence
  /** 这次检索的会话表，和原话检索共用。 */
  sessionTable(): Promise<SessionTable>
  tokenizer(): Promise<DialogueTokenizer>
  /** 上次对账时这个会话在会话清单里、但不在收录范围。 */
  isOutOfScope(sessionId: string): boolean
  /** 这一段原话本会话里给过全文（内容没变）：附原话照附这一轮，这一段正文从略，只算标注的字数。没传时都算没给过。 */
  wasGiven?: SegmentGiven
  /** 这次检索的输出上限，附的出处原话按它的比例限字数；没传时不限。 */
  outputChars?: number
  /** 这次检索限的时间：附的出处不按它筛，全在范围外的轮渲染时写明。 */
  time?: TimeRange
}

/** 附在一条记忆下面的内容，渲染前还能并进原话检索命中的段。turns 里每轮带去重用的键（会话 + 这一轮的开始序号）。 */
export interface MemoryQuoteBlock {
  memoryId: string
  turns: Array<{ key: string; view: QuoteTurnView }>
  sameSource: string[]
  status?: string
  time?: TimeRange
}

const LAST_SEQ = Number.MAX_SAFE_INTEGER

/** quotes 和传进来的候选逐条对应（纯向量记忆保留位置，不占名额）；note 是整路的说明，只出一次。 */
export interface MemoryQuotes { quotes: Array<MemoryQuoteBlock | undefined>; note?: string }

/** 渲染一条记忆下面附的文字；没有可写的返回 undefined。 */
export function renderQuoteBlock(block: MemoryQuoteBlock | undefined): string | undefined {
  return block === undefined ? undefined : renderMemoryQuote({ memoryId: block.memoryId, turns: block.turns.map(t => t.view), sameSource: block.sameSource, ...(block.status !== undefined ? { status: block.status } : {}), ...(block.time !== undefined ? { time: block.time } : {}) })
}

/**
 * 原话检索命中、落在这条记忆已附的那几轮里的段，并到对应的轮下面：按原文顺序排，已经给过的段不重复。
 * memoryContent 用来判断哪段和记忆正文相同；记忆这次只给了节选时传 undefined。
 */
export function withDialogueSegments(block: MemoryQuoteBlock, segments: ReadonlyArray<DialogueSegment & { segmentCount: number }>, memoryContent: string | undefined): MemoryQuoteBlock {
  return {
    ...block,
    turns: block.turns.map(({ key, view }) => {
      const extra = segments.filter(s => turnKey(s) === key && !view.messages.some(m => m.seq === s.seq && m.segment === s.segment))
      if (extra.length === 0) return { key, view }
      const added = extra.map(s => ({ seq: s.seq, ...marksOf(s), segment: s.segment, speaker: s.speaker as DialogueSpeaker, at: s.at, text: s.text, segmentCount: s.segmentCount, isSameAsMemory: isSameAsMemory(s.text, memoryContent) }))
      return { key, view: { ...view, messages: [...view.messages, ...added].sort((a, b) => a.seq - b.seq || a.segment - b.segment) } }
    }),
  }
}

/**
 * 最终输出里一条记忆附的原话：哪段「和记忆正文相同、从略」按这条最终有没有给全文重判（memoryContent 只在给了全文时传），
 * 「出处同」只留指向的那条附原话还在输出里的（keptLabels 是那些记忆的名称）。
 */
export function finalQuoteBlock(block: MemoryQuoteBlock, memoryContent: string | undefined, keptLabels: ReadonlySet<string>): MemoryQuoteBlock {
  return {
    ...block,
    turns: block.turns.map(({ key, view }) => ({ key, view: { ...view, messages: view.messages.map(m => ({ ...m, isSameAsMemory: isSameAsMemory(m.text, memoryContent) })) } })),
    sameSource: block.sameSource.filter(label => keptLabels.has(label)),
  }
}

/** 从最终附原话结构读取段身份与原文，和记忆正文相同的从略状态由收尾判定；本会话已给过的在取原话时就定了。 */
export function quoteSegments(block: MemoryQuoteBlock): Array<{ key: string; text: string; isSameAsMemory: boolean; isGivenBefore: boolean }> {
  return block.turns.flatMap(({ view }) => view.messages.map(message => ({
    key: segmentKey({ ...message, sessionId: view.sessionId }), text: message.text, isSameAsMemory: message.isSameAsMemory,
    isGivenBefore: message.isGivenBefore === true,
  })))
}

/** 附出来的各条消息的正文，一条一项；只附了几段的只有那几段。 */
export function quoteMessageTexts(block: MemoryQuoteBlock): string[] {
  return block.turns.flatMap(({ view }) => {
    const texts = new Map<string, string>()
    for (const message of view.messages) {
      const key = messageKey({ ...message, sessionId: view.sessionId })
      texts.set(key, (texts.get(key) ?? '') + message.text)
    }
    return [...texts.values()]
  })
}

/**
 * 出处原话先放，剩下多少字给并进来的命中段。outputChars 是这次检索的输出上限。
 * 和记忆正文相同的段也按写出来算：要不要从略收尾时才定。
 */
export function mergeLimitOf(blocks: ReadonlyArray<MemoryQuoteBlock | undefined>, outputChars: number): MergeLimit {
  let chars = attachedQuoteCharsOf(outputChars)
  const annotated = new Set<string>()
  for (const { view } of blocks.flatMap(block => block?.turns ?? [])) for (const message of view.messages) {
    const key = messageKey({ ...message, sessionId: view.sessionId })
    if (!annotated.has(key)) chars -= QUOTE_ANNOTATION_CHARS
    annotated.add(key)
    if (message.isGivenBefore !== true) chars -= writtenBodyChars(message.text)
  }
  return { chars, annotated }
}

/** 融合里记忆这一路的名字。 */
export const MEMORY_LANE = 'memory'

/** 记忆一路读库要用的：这次检索开的那次读取、分词器，以及这次检索放行的会话（原话一路现查会话表得出的那一份）。 */
export interface MemoryLaneReader { evidence: Pick<DialogueEvidenceRead, 'session' | 'turns' | 'segmentsBetween'>; tokenizer: DialogueTokenizer; allowed: ReadonlySet<string> }

/**
 * 记忆一路投影到融合用的一路：每条记忆按名次记到它最新的锚所在的轮，锚跨几轮时取和记忆正文、查询最相关的那一轮（同带原话的挑法）。
 * 最新的锚是别的宿主写下的、这次检索不放行的会话、锚定位不到、库里还没收到的不记，也不读库；不退回更旧的锚。related：每轮排名最靠前的那条记忆。
 */
export function memoryLane(
  candidates: ReadonlyArray<{ record: MemoryRecord }>, query: string, reader: MemoryLaneReader,
): { lane: FusionLane; related: Map<string, MemoryRecord> } {
  const { evidence } = reader
  const items: Array<{ id: string; target: string; rank: number }> = []
  const related = new Map<string, MemoryRecord>()
  for (const [i, { record }] of candidates.entries()) {
    const anchor = anchorsOf(record)[0]
    if (anchor === undefined || !isDshAnchor(anchor) || !isLocatableRange(anchor.eventRange) || !reader.allowed.has(anchor.sessionId)) continue
    const session = evidence.session(anchor.sessionId)
    if (session === undefined || session.isRemoved || session.watermark < anchor.eventRange[1]) continue
    const { located, segmentsUntilNextTurn } = locateTurns(anchor, evidence)
    if (located.kind !== 'turns') continue
    const turn = quoteTurnKey(anchor.sessionId, relevantTurns(record, query, reader.tokenizer, located.turnSeqs, segmentsUntilNextTurn).turns[0]!.turnSeq)
    items.push({ id: JSON.stringify([record.scope, record.workspacePath ?? '', record.id]), target: turn, rank: i + 1 })
    if (!related.has(turn)) related.set(turn, record)
  }
  return { lane: { name: MEMORY_LANE, items }, related }
}

/** 锚换成轮：库里这一会话的轮次边界，带改动性质的锚再取锚区间里的时间点；同时给出按轮取段的读法。 */
function locateTurns(anchor: SourceAnchor, evidence: MemoryLaneReader['evidence']) {
  const [start, end] = anchor.eventRange
  const target = { sessionId: anchor.sessionId, seq: end }
  const turnRows = evidence.turns(target)
  const nextTurnAfter = (seq: number) => turnRows.find(t => t.turnSeq > seq)?.turnSeq
  const segmentsUntilNextTurn = (from: number, after: number) => evidence.segmentsBetween(target, from, (nextTurnAfter(after) ?? LAST_SEQ) - 1)
  // 判断时间对不对得上要用锚起点和锚区间之后的位置；只有带改动性质且起点能落在轮内的锚才判
  const points = anchor.change !== undefined && isLocatableRange(anchor.eventRange) && turnRows.length > 0 && start >= turnRows[0]!.turnSeq ? segmentsUntilNextTurn(start, end).map(s => ({ seq: s.seq, at: s.at })) : []
  return { located: resolveAnchorTurns(anchor, turnRows, points), segmentsUntilNextTurn, turnRows }
}

/** 锚定位到的几轮按和记忆正文、这次查询的相关程度排：带原话附哪几轮、记忆一路记到哪一轮都按这个顺序。 */
function relevantTurns(
  record: MemoryRecord, query: string, tokenizer: DialogueTokenizer, turnSeqs: readonly number[], segmentsUntilNextTurn: (from: number, after: number) => DialogueSegment[],
) {
  const rankers: SegmentRanker[] = [keywordRanker(`${record.content} ${query}`, tokenizer)]
  return { rankers, turns: orderTurnsByRelevance(turnSeqs.map(turnSeq => ({ turnSeq, segments: segmentsUntilNextTurn(turnSeq, turnSeq) })), rankers) }
}

/** 可以附的一轮：装填用的两个字数（见 MemoryQuotePlan）和渲染用的内容。 */
interface PlannedTurn { key: string; cost: number; written: number; view: QuoteTurnView }

/** 装填后按轮键核对：推测出处没给出时，在这组锚装填后仍留下的首轮补说明。 */
interface AnchorMismatch { anchorKeys: string[]; guessedKey?: string }

/** 一个锚取到的结果：几轮原话，或一句说明；skip 是不该给这条记忆附任何东西（不属于当前项目的记忆）。 */
type AnchorOutcome =
  | { kind: 'turns'; turns: PlannedTurn[]; mismatch?: AnchorMismatch }
  | { kind: 'status'; note: string }
  | { kind: 'skip' }

/**
 * 给候选里排名靠前的记忆取出处原话。query 是这次检索的查询，和记忆正文一起用来在一轮里挑段。
 * isExcerpt：这条记忆这次只给了节选，不拿它的正文判哪段原话和它相同。
 * contextFilter：调用方在检索开始时读取的上下文快照，候选和背景共用这份快照。
 * sameRead：原话要和别处已经取好的段对得上时传取那些段的那次读取（融合时是原话检索的那次）；库没了或已经切到别的一代，这次不附原话。
 */
export async function quoteMemories(
  candidates: ReadonlyArray<{ record: MemoryRecord; tier: CandidateTier; isExcerpt?: boolean }>, query: string, context: SearchContext, deps: MemoryQuoteDeps, contextFilter: DialogueContextFilter, sameRead?: Pick<DialogueEvidenceRead, 'gen'>,
): Promise<MemoryQuotes> {
  // 引用按下标接回检索结果，纯向量记忆要留在原位。
  let end = 0
  let count = 0
  while (end < candidates.length && count < MEMORY_QUOTE_LIMIT) {
    if (candidates[end++].tier !== 'semantic') count++
  }
  const top = candidates.slice(0, end)
  const anchors = top.map(c => c.tier === 'all' ? anchorsOf(c.record) : [])
  if (anchors.every(list => list.length === 0)) return { quotes: [] }
  const [table, tokenizer] = await Promise.all([deps.sessionTable(), deps.tokenizer()])
  if (!table.isComplete) return { quotes: [], note: memoryQuoteStatus(QUOTE_SESSIONS_UNAVAILABLE) }
  // 从读库状态到取完所有段都不让出：等待期间可能删库或切代，读到的状态要和取段对得上
  const evidence = deps.evidence.open()
  // 等待期间切了代：两代的段号对不上，按段去重会失效
  if (sameRead !== undefined && (evidence.status === 'none' || evidence.gen !== sameRead.gen)) return { quotes: [], note: memoryQuoteStatus(QUOTE_PENDING) }
  const reader: Reader = { table, evidence: evidence.status === 'none' ? undefined : evidence, tokenizer, contextFilter }
  const plans: Array<PlannedTurn[]> = []
  const statuses: Array<string | undefined> = []
  const mismatches: AnchorMismatch[][] = []
  for (const [i, { record, isExcerpt }] of top.entries()) {
    const turns: PlannedTurn[] = []
    const checks: AnchorMismatch[] = []
    let status: string | undefined
    for (const anchor of anchors[i]!) {
      const outcome = quoteAnchor(record, isExcerpt === true, anchor, query, context, deps, reader)
      if (outcome.kind === 'turns') {
        if (outcome.mismatch !== undefined) checks.push(outcome.mismatch)
        for (const t of outcome.turns) {
          const existing = turns.find(x => x.key === t.key)
          if (existing === undefined) turns.push(t)
          // 同一轮有实际记录的锚时，出处以实际记录为准，与锚的遍历顺序无关。
          else if (existing.view.provenance === 'guessed' && t.view.provenance === undefined) existing.view = t.view
        }
      } else if (outcome.kind === 'status') status ??= outcome.note
    }
    mismatches.push(checks)
    plans.push(turns)
    statuses.push(status)
  }
  const items = fillMemoryQuotes(plans.map(turns => ({ turns })), deps.outputChars === undefined
    ? { bodyChars: Infinity, writtenChars: Infinity }
    : { bodyChars: memoryQuoteCharsOf(deps.outputChars), writtenChars: attachedQuoteCharsOf(deps.outputChars) })
  return {
    ...(contextFilter.excludeMessages === undefined && sessionReadPolicy(table, context.session.id, context).ok ? { note: DIALOGUE_CONTEXT_UNAVAILABLE } : {}),
    quotes: items.map((list, i) => {
      const turns = list.flatMap(item => item.kind === 'quote' ? [{ key: plans[i]![item.turn]!.key, view: plans[i]![item.turn]!.view }] : [])
      for (const check of mismatches[i]!) {
        if (check.guessedKey !== undefined && turns.some(t => t.key === check.guessedKey)) continue
        const first = check.anchorKeys.map(key => turns.find(t => t.key === key)).find(t => t !== undefined)
        if (first !== undefined) first.view = { ...first.view, provenance: 'anchor-mismatch' }
      }
      return {
        memoryId: top[i]!.record.id,
        turns,
        sameSource: list.flatMap(item => item.kind === 'same-source' ? [memoryLabelOf(top[item.owner]!.record)] : []),
        ...(plans[i]!.length === 0 && statuses[i] !== undefined ? { status: statuses[i] } : {}),
        ...(deps.time !== undefined ? { time: deps.time } : {}),
      }
    }),
  }
}

interface Reader {
  table: SessionTable
  /** 还没有库时没有。 */
  evidence: DialogueEvidenceRead | undefined
  tokenizer: DialogueTokenizer
  contextFilter: DialogueContextFilter
}

/** 一个锚：放行 → 库里有没有 → 换成轮 → 每轮挑一问一答。 */
function quoteAnchor(record: MemoryRecord, isExcerpt: boolean, anchor: SourceAnchor, query: string, context: SearchContext, deps: MemoryQuoteDeps, reader: Reader): AnchorOutcome {
  const status = (note: string): AnchorOutcome => ({ kind: 'status', note })
  const checked = checkAnchor(record, anchor.sessionId, context)
  if (!checked.ok) return { kind: 'skip' }
  if (!isDshAnchor(anchor)) return status(otherHostSourceNote(anchorHostOf(anchor)))
  const policy = quoteReadPolicy(checked.anchor, reader.table)
  if (!policy.ok) return status(policy.kind === 'gone' ? QUOTE_SESSION_GONE : policy.kind === 'no-review' ? QUOTE_NO_REVIEW : QUOTE_SESSIONS_UNAVAILABLE)
  // 区间写坏：先回定位不到，不去判收录、不读段
  if (!isLocatableRange(anchor.eventRange) && unlocatedTurns(anchor.eventRange, []) === undefined) return status(QUOTE_UNLOCATED)
  const { evidence } = reader
  const sessionId = anchor.sessionId
  if (sessionId === context.session.id && reader.contextFilter.excludeMessages === undefined) return { kind: 'skip' }
  const end = anchor.eventRange[1]
  if (evidence === undefined) return status(QUOTE_PENDING)
  const coverage = quoteCoverage(evidence.session(sessionId), {
    isRebuilding: evidence.status === 'rebuilding', isQueued: evidence.isQueued(sessionId), isOutOfScope: deps.isOutOfScope(sessionId),
  }, end)
  if (coverage === 'pending') return status(QUOTE_PENDING)
  if (coverage === 'not-collected') return status(QUOTE_NOT_COLLECTED)
  const { located, segmentsUntilNextTurn: readSegments, turnRows } = locateTurns(anchor, evidence)
  let hasRows = false
  let hasVisibleRows = false
  const segmentsUntilNextTurn = (from: number, after: number) => {
    const rows = readSegments(from, after)
    const visible = rows.filter(segment => !reader.contextFilter.isInContext(segment))
    hasRows ||= rows.length > 0
    hasVisibleRows ||= visible.length > 0
    return visible
  }
  const isInProject = context.workspacePath !== undefined && reader.table.get(sessionId)?.workspacePath === context.workspacePath
  const readTurns = (seqs: readonly number[]) => seqs.map(turnSeq => ({ turnSeq, segments: segmentsUntilNextTurn(turnSeq, turnSeq) }))
  const ranked = located.kind === 'turns'
    ? relevantTurns(record, query, reader.tokenizer, located.turnSeqs, segmentsUntilNextTurn)
    : { rankers: [keywordRanker(`${record.content} ${query}`, reader.tokenizer)], turns: [] }
  const quote = (turn: GuessTurn, provenance?: 'guessed') => {
    const messages = pickTurnMessages(turn.segments, ranked.rankers).map(m => ({
      ...m, isSameAsMemory: isSameAsMemory(m.text, isExcerpt ? undefined : record.content),
      isGivenBefore: deps.wasGiven?.({ sessionId, seq: m.seq, ...marksOf(m), segment: m.segment, text: m.text }) === true,
    }))
    if (messages.length === 0) return []
    const shown = messages.filter(m => !m.isSameAsMemory && !m.isGivenBefore)
    const cost = shown.reduce((n, m) => n + [...m.text].length, 0)
    const written = new Set(messages.map(m => m.seq)).size * QUOTE_ANNOTATION_CHARS + shown.reduce((n, m) => n + writtenBodyChars(m.text), 0)
    return [{ key: quoteTurnKey(sessionId, turn.turnSeq), cost, written, view: { sessionId, isInProject, messages, ...(provenance === undefined ? {} : { provenance }) } }]
  }
  if (located.kind === 'unlocated') {
    const scope = unlocatedTurns(anchor.eventRange, turnRows)
    if (scope === undefined || scope.length === 0) return status(QUOTE_UNLOCATED)
    if (judgeGuess({ memory: record.content, anchorTurns: undefined, candidates: [], tokenizer: reader.tokenizer }).kind === 'keep') return status(QUOTE_UNLOCATED)
    const candidates = readTurns(scope)
    const verdict = judgeGuess({ memory: record.content, anchorTurns: undefined, candidates, tokenizer: reader.tokenizer })
    if (verdict.kind !== 'guessed') return status(QUOTE_UNLOCATED)
    const quoted = quote(candidates.find(t => t.turnSeq === verdict.turnSeq)!, 'guessed')
    return quoted.length === 0 ? status(QUOTE_UNLOCATED) : { kind: 'turns', turns: quoted }
  }
  const quoted = ranked.turns.flatMap(turn => quote(turn))
  // 锚所在的轮都还没有可展示的内容：如实说，不落到上一轮去
  if (quoted.length === 0) return hasRows && !hasVisibleRows ? { kind: 'skip' } : status(TURN_NOT_INDEXED_NOTE)
  if (judgeGuess({ memory: record.content, anchorTurns: ranked.turns, candidates: [], tokenizer: reader.tokenizer }).kind === 'keep') return { kind: 'turns', turns: quoted }
  const candidates = readTurns(lookbackTurns(turnRows, Math.min(...located.turnSeqs)))
  const verdict = judgeGuess({ memory: record.content, anchorTurns: ranked.turns, candidates, tokenizer: reader.tokenizer })
  const mismatch: AnchorMismatch = { anchorKeys: quoted.map(t => t.key) }
  if (verdict.kind === 'guessed') {
    mismatch.guessedKey = quoteTurnKey(sessionId, verdict.turnSeq)
    quoted.push(...quote(candidates.find(t => t.turnSeq === verdict.turnSeq)!, 'guessed'))
  }
  return { kind: 'turns', turns: quoted, mismatch }
}
