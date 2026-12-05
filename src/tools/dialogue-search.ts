import type { DialogueRecordStore, DialogueSearchOptions, DialogueMessageCounts } from '../storage/dialogue-records.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { DIALOGUE_BM25_WEIGHTS } from '../search/dialogue-tokenizer.ts'
import { rankSegments, groupHitsByTurn, fillBudget, fuseLanes, MAX_PARTIAL_TURNS, segmentKey, dialogueTerms, hasAllTerms, compareDialogueHits, isWeakTurn, countOmittedTurns } from '../search/dialogue-rank.ts'
import type { DialogueSegment, FillSource, FilledDialogueSegment, DialogueRankedHit, DialogueFill, DialogueTurnCandidate, FusionLane } from '../search/dialogue-rank.ts'
import { isSameAsMemory, quoteTurnKey } from '../search/memory-quotes.ts'
import { dialogueBudgetOf, dialogueNote, coverageNote, omittedNote, droppedSegmentsNote, excerptNote, formatMessageRef, messageReferenceNote, renderDialogueLine, wrapDialogueQuote, dialogueSessionHeading, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_ASSEMBLED_NOTE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, dialogueTermHitNote, relatedMemoryNote, SAME_AS_MEMORY_NOTE, DIALOGUE_SEGMENT_GAP, DIALOGUE_SESSIONS_UNAVAILABLE, DIALOGUE_NO_HIT, DIALOGUE_COVERAGE_PENDING } from '../search/dialogue-format.ts'
import type { DialogueSpeaker } from '../contract-codes.ts'
import { estimateTokens } from '../snapshot.ts'
import type { SearchContext } from './search.ts'
import type { HostSession, HostSessionEntry } from './host-session.ts'
import { sessionTable, sessionReadPolicy, type SessionTable } from './session-access.ts'
import { CATCHUP_FOCUS_BUDGET_MS, CATCHUP_QUEUE_BUDGET_MS } from './dialogue-catchup.ts'
import type { DialogueCatchup, DialogueReadiness } from './dialogue-catchup.ts'

/** 原话检索和附原话合计最多占两秒，从检索开始算；到点丢弃结果，不拖累记忆一路。 */
export const DIALOGUE_PATH_BUDGET_MS = 2000
/** 原话执行器的边界，配置均在每次请求时读取。 */
export interface DialogueSearchDeps {
  store: Pick<DialogueRecordStore, 'state' | 'search' | 'countMessages' | 'segmentsOf' | 'turnsOf' | 'session' | 'isQueued'>
  catchup: Pick<DialogueCatchup, 'beforeSearch' | 'isOutOfScope'>
  host: Pick<HostSession, 'listSessions' | 'sessionTitleOf'>
  noReview: { sessionIds(): Promise<Set<string>> }
  workspaceOf(cwd: string | undefined): Promise<string | undefined>
  tokenizer(): Promise<DialogueTokenizer>
  hasBackgroundTimer?(): boolean
  budget?(): number
  includeTools?(): boolean
  /** 异步读取回来后复核开关，避免已关闭的原话仍被返回。 */
  isEnabled?(): boolean
  /** 同一次检索里共用的会话表；缺省每次现查。 */
  sessions?(): Promise<ListedSessions>
}
/** 现查的会话表，连同宿主列出的会话清单。 */
export interface ListedSessions { table: SessionTable; entries: HostSessionEntry[] }
/** 一条输出消息保留原文段数，渲染时判定完整还是节选。 */
export interface DialogueMessage { /** 消息实际所属轮，背景不随输出归组改变。 */ turnSeq: number; seq: number; speaker: DialogueSpeaker; at: number | undefined; text: string; segmentCount: number; givenSegments: number; ref: string; matched: string[]; isClipped: boolean; questionLine?: string }
/** 会话、轮、消息三级结构；说明与引用正文分开。 */
export interface DialogueSearchResult {
  kind: 'ready' | 'off' | 'unavailable'
  notes: string[]
  /** relatedMemory：这一轮是某条记忆的出处、记忆下面没附它时，那条记忆的名称。 */
  groups: Array<{ sessionId: string; title?: string; turns: Array<{ turnSeq: number; at: number | undefined; messages: DialogueMessage[]; relatedMemory?: string }> }>
  fill?: DialogueFill
  relaxation?: DialogueRelaxation
}
/** 一路失败不污染别路；既检查墙钟，也让未结束的异步读取在预算到期后让出。 */
export async function runPath<T>(name: string, fn: () => Promise<T>, budgetMs: number, now: () => number): Promise<{ ok: true; value: T } | { ok: false; name: string }> {
  const start = now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(name)), budgetMs) })
    const value = await Promise.race([fn(), timeout])
    return now() - start > budgetMs ? { ok: false, name } : { ok: true, value }
  } catch { return { ok: false, name } }
  finally { clearTimeout(timer) }
}
function isVisibleSegment(segment: DialogueSegment, includeTools: boolean): boolean {
  return includeTools || segment.speaker !== 'tool'
}

/** 读取不到上下文序号时，说明当前会话的旧消息也未参与。 */
export const DIALOGUE_CONTEXT_UNAVAILABLE = '这次没查当前会话更早的内容'

/** 一次检索的上下文快照；SQL 排除和内存过滤使用同一组消息身份。 */
export interface DialogueContextFilter {
  excludeMessages: DialogueSearchOptions['excludeMessages']
  isInContext(segment: Pick<DialogueSegment, 'sessionId' | 'seq'>): boolean
}

/** 在异步读库前记下宿主给的序号；清单不可用时，当前会话整段不参与。 */
export function createContextFilter(context: SearchContext): DialogueContextFilter {
  const nodes = (context.session.handle as { surface?: { nodes?: unknown } } | undefined)?.surface?.nodes
  const seqs = Array.isArray(nodes) && nodes.every(Number.isInteger) ? [...nodes] as number[] : undefined
  const inContext = new Set(seqs)
  const sessionId = context.session.id
  return {
    excludeMessages: seqs === undefined ? undefined : { sessionId, seqs },
    isInContext: segment => segment.sessionId === sessionId && (seqs === undefined || inContext.has(segment.seq)),
  }
}

/** 按会话和消息缓存可见段；每轮检索新建读取器，扩查不沿用首轮缓存。 */
export function messageReader(store: DialogueSearchDeps['store'], gen: number, includeTools: boolean, isInContext: DialogueContextFilter['isInContext']): (segment: DialogueSegment) => DialogueSegment[] {
  const messages = new Map<string, DialogueSegment[]>()
  return (s: DialogueSegment) => {
    const key = JSON.stringify([s.sessionId, s.seq])
    let rows = messages.get(key)
    if (!rows) { rows = store.segmentsOf(gen, s.sessionId, s.seq, s.seq).filter(s => isVisibleSegment(s, includeTools) && !isInContext(s)); messages.set(key, rows) }
    return rows
  }
}

/** 现查一次会话表，留下宿主列出的清单。 */
export async function listSessionTable(deps: Pick<DialogueSearchDeps, 'host' | 'noReview' | 'workspaceOf'>): Promise<ListedSessions> {
  let entries: HostSessionEntry[] = []
  const table = await sessionTable({ listSessions: async () => { const listed = await deps.host.listSessions(); entries = listed ?? []; return listed } }, deps.noReview, deps.workspaceOf)
  return { table, entries }
}

async function allowedSessions(context: SearchContext, deps: DialogueSearchDeps): Promise<string[] | undefined> {
  const { table, entries } = await (deps.sessions?.() ?? listSessionTable(deps))
  return table.isComplete ? entries.filter(e => sessionReadPolicy(table, e.id, context).ok).map(e => e.id) : undefined
}

/** 检索前追库：当前会话先追，没有后台计时器时顺带推进待建队列。原话检索和附原话走同一个入口。 */
export function catchUpFor(context: SearchContext, deps: Pick<DialogueSearchDeps, 'catchup' | 'hasBackgroundTimer'>): Promise<DialogueReadiness> {
  const handle = context.session.handle as { header?: { cwd?: string } } | undefined
  const cwd = handle?.header === undefined ? context.workspacePath : handle.header.cwd
  return deps.catchup.beforeSearch({ sessionId: context.session.id, cwd, isSubagent: context.delegation !== undefined }, CATCHUP_FOCUS_BUDGET_MS, deps.hasBackgroundTimer?.() ? 0 : CATCHUP_QUEUE_BUDGET_MS)
}

/**
 * 一次检索里原话检索和附原话共用追库和会话表：各只做一次，先到的那路发起。
 * 追库这次对过账的话，会话表用对账列到的那份清单，不再列一次。
 */
export function shareDialogueReads(deps: DialogueSearchDeps): DialogueSearchDeps {
  let readiness: Promise<DialogueReadiness> | undefined
  let sessions: Promise<ListedSessions> | undefined
  const tableOf = async () => {
    const ready = await readiness
    const listed = ready?.kind === 'ready' ? ready.listed : undefined
    return listed !== undefined ? listSessionTable({ ...deps, host: { ...deps.host, listSessions: async () => listed } }) : deps.sessions?.() ?? listSessionTable(deps)
  }
  return {
    ...deps,
    catchup: { beforeSearch: (...args) => readiness ??= deps.catchup.beforeSearch(...args), isOutOfScope: id => deps.catchup.isOutOfScope(id) },
    sessions: () => sessions ??= tableOf(),
  }
}

/** 放宽时剔除覆盖三成消息的常见词，避免常见单字占满候选。 */
export const COMMON_TERM_RATIO = 0.3
/** 每个保留词最多取五十段，给不同检索项各自的候选空间。 */
export const RELAX_TERM_LIMIT = 50

/** 首轮放宽信息供输出说明使用；全词命中或空查询不计数，counts 为 undefined。 */
export interface DialogueRelaxation {
  isRelaxed: boolean
  /** 实际参与放宽的检索项，按原查询顺序。 */
  terms: string[]
  /** 没有用于放宽的常见词，不含剔光后加回的那一项。 */
  commonTerms: string[]
  /** 条数顺序对应原查询去重后的检索项。 */
  counts: DialogueMessageCounts | undefined
  isLimited: boolean
  /** 首轮候选中的缺词轮数，扩查说明沿用这一数量。 */
  partialTurns: number
}

/** 同一查询口径供首轮和扩查复用，所有读库同步完成。 */
export function queryAndRank(
  query: string, tokenizer: DialogueTokenizer, store: DialogueSearchDeps['store'], gen: number, sessionIds: string[], includeTools: boolean,
  excludeMessages: DialogueSearchOptions['excludeMessages'], messageOf: (segment: DialogueSegment) => DialogueSegment[],
) {
  const match = tokenizer.match(query)
  const opts = { limit: 60, weights: DIALOGUE_BM25_WEIGHTS, sessionIds, speakers: includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'], excludeMessages }
  const all = match ? store.search(gen, match.all, opts) : []
  const initial = rankSegments(all, query, tokenizer)
  const originalTerms = dialogueTerms(query, tokenizer)
  const terms = [...new Set(originalTerms)]
  const expressions = terms.map(term => match!.all.split(' AND ')[originalTerms.indexOf(term)]!)
  const hasFullMatch = initial.some(row => hasAllTerms(row.tier))
  const counts = match && !hasFullMatch ? store.countMessages(gen, expressions, opts) : undefined
  const relaxation: DialogueRelaxation = {
    isRelaxed: terms.length >= 2 && !hasFullMatch,
    terms: [], commonTerms: [], counts, isLimited: false, partialTurns: 0,
  }
  let hits: DialogueRankedHit[]
  if (!relaxation.isRelaxed) {
    hits = initial.map(row => {
      const matched = terms.filter(term => row.matched.includes(term))
      return { ...row.segment, tier: row.tier, matched, matchedTermCount: matched.length, isAssembled: false }
    })
  } else {
    const threshold = Math.max(Math.ceil(counts!.total * COMMON_TERM_RATIO), 2)
    const common = terms.map((_, i) => i).filter(i => counts!.terms[i]! >= threshold)
    const kept = terms.map((_, i) => i).filter(i => counts!.terms[i]! > 0 && counts!.terms[i]! < threshold)
    if (kept.length === 0 && common.length > 0) kept.push(common.reduce((best, i) => counts!.terms[i]! < counts!.terms[best]! ? i : best))
    relaxation.terms = kept.map(i => terms[i]!)
    relaxation.commonTerms = common.filter(i => !kept.includes(i)).map(i => terms[i]!)
    const candidates = new Map(all.map(hit => [segmentKey(hit), hit]))
    for (const i of kept) {
      const rows = store.search(gen, expressions[i]!, { ...opts, limit: RELAX_TERM_LIMIT })
      relaxation.isLimited ||= rows.length === RELAX_TERM_LIMIT
      for (const hit of rows) candidates.set(segmentKey(hit), hit)
    }
    const rescored = candidates.size === 0 || kept.length === 0 ? [] : store.search(gen, kept.map(i => expressions[i]!).join(' OR '), {
      ...opts, limit: candidates.size, onlySegments: [...candidates.values()].map(({ sessionId, seq, segment }) => ({ sessionId, seq, segment })),
    })
    const messages = new Map<string, typeof rescored>()
    for (const hit of rescored) {
      const key = JSON.stringify([hit.sessionId, hit.seq])
      const rows = messages.get(key)
      if (rows) rows.push(hit)
      else messages.set(key, [hit])
    }
    hits = [...messages.values()].flatMap(rows => {
      const rankedMessage = rankSegments(messageOf(rows[0]!), query, tokenizer)
      const union = new Set(rankedMessage.flatMap(row => row.matched))
      const matched = terms.filter(term => union.has(term))
      const isAssembled = matched.length === terms.length
      const matchedTermCount = relaxation.terms.filter(term => union.has(term)).length
      return rankSegments(rows, query, tokenizer).map(row => ({
        ...row.segment, tier: isAssembled ? 'substring' as const : row.tier, matched, matchedTermCount, isAssembled,
      }))
    })
  }
  hits.sort(compareDialogueHits)
  const ranked = hits.map(segment => ({ segment, tier: segment.tier, matched: segment.matched }))
  const candidates = groupHitsByTurn(hits)
  relaxation.partialTurns = candidates.filter(turn => !hasAllTerms(turn.tier)).length
  return { hits, ranked, candidates, relaxation }
}

function assembleOutput(
  candidates: readonly DialogueTurnCandidate[], segments: readonly FilledDialogueSegment[],
  retrieval: DialogueRetrieval,
  related: ReadonlyMap<string, Pick<RelatedMemory, 'label' | 'content'>>,
): DialogueSearchResult['groups'] {
  const { turnTables, messageOf, query, tokenizer, relaxation } = retrieval
  const queryTerms = [...new Set(dialogueTerms(query, tokenizer))]
  const output: DialogueSearchResult['groups'] = []
  for (const candidate of candidates) {
    const { sessionId, turnSeq } = candidate
    const rows = segments.filter(s => s.sessionId === sessionId && s.hitTurnSeq === turnSeq).sort((a, b) => a.seq - b.seq || a.segment - b.segment)
    if (rows.length === 0) continue
    const memory = related.get(quoteTurnKey(sessionId, turnSeq))
    const messages = [...new Set(rows.map(s => s.seq))].map(seq => {
      const parts = rows.filter(s => s.seq === seq)
      const first = parts[0]!
      // 背景先给过的完整段不会再装一次，仍保留它在后续候选中的命中身份。
      const laterHit = candidates.map(t => t.hits[0]!).filter(h => h.sessionId === sessionId && h.seq === seq)
      const hitTerms = [...parts.filter(s => s.isHit).flatMap(s => s.matched), ...laterHit.flatMap(h => h.matched)]
      const union = relaxation.isRelaxed && hitTerms.length > 0 ? rankSegments(messageOf(first), query, tokenizer).flatMap(row => row.matched) : hitTerms
      const matched = queryTerms.filter(term => union.includes(term))
      const textOf = (s: DialogueSegment) => isSameAsRelated(s, related) ? SAME_AS_MEMORY_NOTE : s.text
      return { turnSeq: first.turnSeq, seq, speaker: first.speaker as DialogueSpeaker, at: first.at, text: parts.map((s, i) => (i > 0 && s.segment !== parts[i - 1]!.segment + 1 ? DIALOGUE_SEGMENT_GAP : '') + textOf(s)).join(''), segmentCount: messageOf(first).length, givenSegments: parts.length, ref: formatMessageRef(first), matched, isClipped: parts.some(s => s.isClipped), ...(first.questionLine === undefined ? {} : { questionLine: first.questionLine }) }
    })
    const turn = { turnSeq, at: turnTables.get(sessionId)?.find(t => t.turnSeq === turnSeq)?.at, messages, ...(memory !== undefined ? { relatedMemory: memory.label } : {}) }
    const last = output.at(-1)
    if (last?.sessionId === sessionId) last.turns.push(turn)
    else output.push({ sessionId, turns: [turn] })
  }
  return output
}

/** 这一段和它那一轮对应的记忆正文相同：输出时从略，不占预算。 */
function isSameAsRelated(s: DialogueSegment, related: ReadonlyMap<string, Pick<RelatedMemory, 'content'>>): boolean {
  const memory = related.get(quoteTurnKey(s.sessionId, s.turnSeq))
  return memory !== undefined && isSameAsMemory(s.text, memory.content)
}

/** 原话这一路这次用不了（功能关了、库或会话表读不到）。 */
export type DialogueUnready = DialogueSearchResult & { kind: 'off' | 'unavailable' }

/** 查库、排好分档的一次原话检索：融合和装填之前的那一半，都出自同一次读库。 */
export interface DialogueRetrieval {
  kind: 'ready'
  /** 首轮原查询和分词器，扩查选片段仍沿用它们。 */
  query: string
  tokenizer: DialogueTokenizer
  gen: number
  notes: string[]
  isComplete: boolean
  includeTools: boolean
  contextFilter: DialogueContextFilter
  /** 这次检索现查会话表放行的会话。 */
  allowed: ReadonlySet<string>
  hits: ReturnType<typeof queryAndRank>['hits']
  ranked: ReturnType<typeof queryAndRank>['ranked']
  /** 当前会话在统计范围内，含已在上下文中的消息。 */
  includesCurrent: boolean
  relaxation: DialogueRelaxation
  candidates: DialogueTurnCandidate[]
  turnTables: Map<string, ReturnType<DialogueSearchDeps['store']['turnsOf']>>
  messageOf(segment: DialogueSegment): DialogueSegment[]
  isWeakTurn(turn: DialogueTurnCandidate): boolean
  /** 首轮和扩查共用，首次背景读取失败后本次检索不再读背景。 */
  backgroundRead: { failed: boolean }
}

/** 追水位、放行、查库、排序；上下文快照由调用方在检索开始时读取，不从日志取正文。 */
export async function retrieveDialogue(args: { query: string }, context: SearchContext, deps: DialogueSearchDeps, contextFilter: DialogueContextFilter): Promise<DialogueRetrieval | DialogueUnready> {
  const readiness = await catchUpFor(context, deps)
  if (readiness.kind === 'off') return { kind: 'off', notes: [], groups: [] }
  if (readiness.kind === 'unavailable') return { kind: 'unavailable', notes: [], groups: [] }
  const tokenizer = await deps.tokenizer()
  let sessionIds = await allowedSessions(context, deps)
  if (!sessionIds) return { kind: 'unavailable', notes: [DIALOGUE_SESSIONS_UNAVAILABLE], groups: [] }
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], groups: [] }
  // 异步等待期间可能删库或切代；复核之后到全部取段结束都不让出。
  const current = deps.store.state()
  if (current.status === 'none') return { kind: 'unavailable', notes: [], groups: [] }
  const gen = current.read.gen
  const notes: string[] = []
  const isComplete = current.status === 'ready' && readiness.isCaughtUp && readiness.coverage.queued === 0 && gen === readiness.gen
  if (current.status !== 'ready') notes.push(dialogueNote('dialogue-index-building', readiness.coverage.sessions))
  if (!isComplete) notes.push(readiness.coverage.coveredUntil === undefined ? DIALOGUE_COVERAGE_PENDING : coverageNote(readiness.coverage.coveredUntil))
  if (tokenizer.degraded) notes.push(dialogueNote('dialogue-tokenizer-basic'))
  if (sessionIds.includes(context.session.id) && contextFilter.excludeMessages === undefined) {
    sessionIds = sessionIds.filter(id => id !== context.session.id)
    notes.push(DIALOGUE_CONTEXT_UNAVAILABLE)
  }
  const includeTools = deps.includeTools?.() ?? false
  const messageOf = messageReader(deps.store, gen, includeTools, contextFilter.isInContext)
  const { hits, ranked, candidates, relaxation } = queryAndRank(args.query, tokenizer, deps.store, gen, sessionIds, includeTools, contextFilter.excludeMessages, messageOf)
  const turnTables = new Map<string, ReturnType<DialogueSearchDeps['store']['turnsOf']>>()
  for (const hit of hits) if (!turnTables.has(hit.sessionId)) turnTables.set(hit.sessionId, deps.store.turnsOf(gen, hit.sessionId))
  for (const turn of candidates) turn.at = turnTables.get(turn.sessionId)?.find(t => t.turnSeq === turn.turnSeq)?.at
  return { kind: 'ready', query: args.query, tokenizer, gen, notes, isComplete, includeTools, contextFilter, allowed: new Set(sessionIds), hits, ranked, relaxation, includesCurrent: sessionIds.includes(context.session.id), candidates, turnTables, messageOf, backgroundRead: { failed: false }, isWeakTurn: turn => isWeakTurn(turn, args.query, tokenizer, candidates.some(first => first.sessionId === turn.sessionId && first.turnSeq === turn.turnSeq)) }
}

/** 融合和装填时别的路带来的东西；只查原话时都没有。 */
export interface DialogueFusionInput {
  /** 原话之外参与排序的路，如记忆一路。不给就不融合：只查原话时按档位和分数排。 */
  lanes?: readonly FusionLane[]
  /** 扩查合并并排好序的候选；不给时沿用首轮融合。 */
  candidates?: DialogueTurnCandidate[]
  /** 别处已经给出的段（附在记忆下面的原话）：不再给、不计费。 */
  given?: ReadonlySet<string>
  /** 已附在记忆下面的轮：这些轮里装进来的段并到记忆下面，不在原话段里出现，也不再带前后轮。 */
  attached?: ReadonlySet<string>
  /**
   * 一轮对应的记忆：名称（已遮盖、折成一行）和正文。原话段里写对应记忆用名称；和正文相同的段从略、不占预算。已附在记忆下面的轮对应附它的那条。
   * 记忆这次只给了节选时正文是 undefined，不判从略。
   */
  related?: ReadonlyMap<string, RelatedMemory>
}

/**
 * 一轮对应的记忆。memory 是这条记忆本身（检索里取的那份记录）：带了它时，最终组装按它这次是否给了全文重判从略，
 * content 只用于装填时估算费用；没带时按 content 判。
 */
export interface RelatedMemory { label: string; content: string | undefined; memory?: { content: string } }

/**
 * 输出收尾的降级要用的重组：独立原话按装填顺序只留前 keep 段，和记忆正文相同的段按最终给了全文的记忆判从略。
 * omitted 是按保留的段重算的省略说明，没有要说的为 undefined。
 */
export interface DialogueRefit {
  /** 装填进来、在独立原话里输出的段数。 */
  segments: number
  /** notes 里省略说明的位置；原来没有这一句时是它该插入的位置。 */
  omittedAt: number
  hasOmitted: boolean
  reassemble(keep: number, isShownInFull: (memory: { content: string }) => boolean): { groups: DialogueSearchResult['groups']; omitted?: string }
}

/** 原话一路和别的路按名次融合，给原话命中的轮标上融合后的名次；别的路单独带来的轮没有可给的段，不进来。 */
export function fusedCandidates(retrieval: DialogueRetrieval, lanes: readonly FusionLane[]): DialogueTurnCandidate[] {
  const dialogueLane: FusionLane = { name: DIALOGUE_LANE, items: retrieval.ranked.map((r, i) => ({ id: segmentKey(r.segment), turn: quoteTurnKey(r.segment.sessionId, r.segment.turnSeq), rank: i + 1 })) }
  const byTurn = new Map(retrieval.candidates.map(t => [quoteTurnKey(t.sessionId, t.turnSeq), t]))
  return fuseLanes([dialogueLane, ...lanes]).flatMap((f, rank) => {
    const turn = byTurn.get(f.turn)
    return turn === undefined ? [] : [{ ...turn, rank, via: [...new Set(f.sources.map(s => s.lane))] }]
  })
}

/** 原话检索的结果，加上装进来、要并到记忆下面的段。 */
export type FinishedDialogue = DialogueSearchResult & { merged: Array<DialogueSegment & { segmentCount: number }>; refit?: DialogueRefit }

/**
 * 先融合排序、再按预算装填，两步分开：融合交出排好的轮，装填只管按这个顺序装。
 * 融合只用各路名次（原话这一路按段的名次，其余路由调用方投影好）；装进来的段按所属的轮决定在哪里输出。
 */
export async function finishDialogue(retrieval: DialogueRetrieval, deps: DialogueSearchDeps, input: DialogueFusionInput = {}): Promise<FinishedDialogue> {
  const { gen, turnTables, messageOf } = retrieval
  const attached = input.attached ?? new Set<string>()
  const related = input.related ?? new Map()
  const notes = [...retrieval.notes]
  const candidates = input.candidates ?? (input.lanes === undefined ? retrieval.candidates : fusedCandidates(retrieval, input.lanes))
  const isOutside = (s: { sessionId: string; turnSeq: number }) => !attached.has(quoteTurnKey(s.sessionId, s.turnSeq))
  // 已附在记忆下面的轮不在原话段里输出：会话的先后和首轮名额只看要输出的轮
  const groups = candidates.filter(isOutside)
  const backgroundRead = retrieval.backgroundRead
  const snippetOf: FillSource['snippetOf'] = turn => {
    const fallback = { hit: turn.hits[0]!, question: undefined }
    if (backgroundRead.failed) return fallback
    const table = turnTables.get(turn.sessionId)!
    const index = table.findIndex(row => row.turnSeq === turn.turnSeq)
    if (index < 0) return fallback
    try {
      const rows = deps.store.segmentsOf(gen, turn.sessionId, turn.turnSeq, (table[index + 1]?.turnSeq ?? Number.MAX_SAFE_INTEGER) - 1)
      const ranked = rankSegments(rows.filter(row => row.speaker === 'assistant' && !retrieval.contextFilter.isInContext(row)), retrieval.query, retrieval.tokenizer).filter(row => row.matched.length > 0)
      if (ranked.length === 0) return fallback
      const terms = retrieval.relaxation.isRelaxed ? retrieval.relaxation.terms : [...new Set(dialogueTerms(retrieval.query, retrieval.tokenizer))]
      const counted = ranked.map(row => ({ ...row, matchedTermCount: terms.filter(term => row.matched.includes(term)).length }))
      const most = Math.max(...counted.map(row => row.matchedTermCount))
      if (most === 0) return fallback
      const tied = counted.filter(row => row.matchedTermCount === most)
      let selected = tied[0]!
      if (tied.length > 1) {
        const bySegment = new Map(tied.map(row => [segmentKey(row.segment), row]))
        // 命中数已分出胜负时无需取分；并列才用同一原查询的库分数比较。
        const scored = deps.store.search(gen, retrieval.tokenizer.match(retrieval.query)!.any, {
          sessionIds: [turn.sessionId], speakers: ['assistant'], weights: DIALOGUE_BM25_WEIGHTS, limit: tied.length,
          excludeMessages: retrieval.contextFilter.excludeMessages, onlySegments: tied.map(({ segment }) => ({ sessionId: segment.sessionId, seq: segment.seq, segment: segment.segment })),
        })
        const best = scored.map(segment => {
          const row = bySegment.get(segmentKey(segment))!
          return { ...segment, tier: row.tier, matchedTermCount: row.matchedTermCount }
        }).sort(compareDialogueHits)[0]!
        selected = bySegment.get(segmentKey(best))!
      }
      const user = rows.find(row => row.speaker === 'user')
      const question = user === undefined || retrieval.contextFilter.isInContext(user) ? undefined : rows.filter(row => row.seq === user.seq).map(row => row.text).join('')
      // 组装引用时共用读取器，避免在读背景失败后再为该片段补一次消息读取。
      messageOf(selected.segment)
      return { hit: { ...selected.segment, matched: selected.matched }, question }
    } catch { backgroundRead.failed = true; return fallback }
  }
  function* background(turn: DialogueTurnCandidate, includeAdjacent: boolean): Generator<DialogueSegment> {
    if (backgroundRead.failed) return
    const table = turnTables.get(turn.sessionId)!
    const index = table.findIndex(row => row.turnSeq === turn.turnSeq)
    if (index < 0) return
    const hit = turn.hits[0]!
    try {
      for (const i of [index, ...(includeAdjacent ? [index - 1, index + 1] : [])]) {
        const boundary = table[i]
        if (!boundary || attached.has(quoteTurnKey(turn.sessionId, boundary.turnSeq))) continue
        const rows = deps.store.segmentsOf(gen, turn.sessionId, boundary.turnSeq, (table[i + 1]?.turnSeq ?? Number.MAX_SAFE_INTEGER) - 1)
        const user = rows.find(s => s.speaker === 'user')
        const assistant = rows.findLast(s => s.speaker === 'assistant')
        const choices = i === index ? [hit.speaker === 'user' ? assistant : user] : [user, assistant]
        for (const chosen of choices) {
          if (!chosen || chosen.seq === hit.seq || retrieval.contextFilter.isInContext(chosen)) continue
          const first = rows.find(s => s.seq === chosen.seq)!
          if (input.given?.has(segmentKey(first))) continue
          // 复用消息读取器，收尾组装需要的段数不会再触发一次背景读取。
          const visible = messageOf(first)
          if (visible.length > 0) yield visible[0]!
        }
      }
    } catch { backgroundRead.failed = true }
  }
  const { relaxation } = retrieval
  const originalTerms = [...new Set(dialogueTerms(retrieval.query, retrieval.tokenizer))]
  const snippetTerms = relaxation.isRelaxed
    ? [...relaxation.terms.toSorted((a, b) => relaxation.counts!.terms[originalTerms.indexOf(a)]! - relaxation.counts!.terms[originalTerms.indexOf(b)]!), ...relaxation.commonTerms]
    : originalTerms
  const fill = fillBudget(candidates, { messageOf, background, snippetOf }, dialogueBudgetOf(deps.budget?.() ?? NaN), {
    given: input.given, attached, isWeakTurn: retrieval.isWeakTurn, snippetTerms, costOf: s => isSameAsRelated(s, related) ? 0 : estimateTokens(s.text),
  })
  const first = groups[0]
  if (!relaxation.isRelaxed && first?.tier === 'substring') notes.push(DIALOGUE_SUBSTRING_FALLBACK_NOTE)
  if (relaxation.isRelaxed && candidates.length > 0) {
    notes.push(first?.hits[0]!.isAssembled ? DIALOGUE_ASSEMBLED_NOTE : first && retrieval.isWeakTurn(first) ? DIALOGUE_LOW_COVERAGE_NOTE : DIALOGUE_OR_FALLBACK_NOTE)
    if (relaxation.partialTurns > MAX_PARTIAL_TURNS) notes.push(`${relaxation.isLimited ? '至少' : '共'} ${relaxation.partialTurns} 轮只含部分关键词，下面只列前 ${MAX_PARTIAL_TURNS} 轮。`)
  }
  if (retrieval.hits.length === 0 && retrieval.isComplete) notes.push(DIALOGUE_NO_HIT)
  if (relaxation.counts && (retrieval.isComplete || retrieval.hits.length > 0) && (relaxation.isRelaxed || retrieval.hits.length === 0)) {
    const terms = [...new Set(dialogueTerms(retrieval.query, retrieval.tokenizer))]
    const termNote = dialogueTermHitNote(terms.map((label, i) => ({ label, count: relaxation.counts!.terms[i]! })), relaxation.commonTerms, retrieval.includesCurrent)
    if (termNote) notes.push(termNote)
  }
  const omittedAt = notes.length
  const omitted = omittedNote(fill.omittedTurns, fill.partialTurns)
  if (omitted) notes.push(omitted)
  const outside = fill.segments.filter(isOutside)
  const output = assembleOutput(groups, outside, retrieval, related)
  const merged = fill.segments.filter(s => !isOutside(s)).map(s => ({ ...s, segmentCount: messageOf(s).length }))
  await Promise.all(output.map(async group => { group.title = await deps.host.sessionTitleOf(group.sessionId) }))
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], groups: [], merged: [] }
  const titles = new Map(output.map(g => [g.sessionId, g.title]))
  const reassemble: DialogueRefit['reassemble'] = (keep, isShownInFull) => {
    const kept = outside.slice(0, keep)
    const finalRelated = new Map([...related].map(([turn, r]) => [turn, r.memory === undefined ? r : { label: r.label, content: isShownInFull(r.memory) ? r.memory.content : undefined }]))
    const regrouped = assembleOutput(groups, kept, retrieval, finalRelated)
    for (const group of regrouped) group.title = titles.get(group.sessionId)
    // 省略计数按最终留下的段重算，口径同装填：别处给过的段和留下的完整段都算放进来了
    const selected = new Set([...input.given ?? [], ...kept.filter(s => !s.isClipped).map(segmentKey)])
    const { omittedTurns, partialTurns } = countOmittedTurns(fill.required, selected)
    const lines = [omittedNote(omittedTurns, partialTurns), keep < outside.length ? droppedSegmentsNote(outside.length - keep) : undefined].filter(x => x !== undefined)
    return { groups: regrouped, ...(lines.length > 0 ? { omitted: lines.join('') } : {}) }
  }
  return { kind: 'ready', notes, groups: output, fill, relaxation: retrieval.relaxation, merged, refit: { segments: outside.length, omittedAt, hasOmitted: omitted !== undefined, reassemble } }
}

/** 融合里原话这一路的名字。 */
export const DIALOGUE_LANE = 'dialogue'

/** 只查原话：检索、融合（只有原话这一路）、装填。 */
export async function searchDialogue(args: { query: string }, context: SearchContext, deps: DialogueSearchDeps): Promise<DialogueSearchResult> {
  const retrieval = await retrieveDialogue(args, context, deps, createContextFilter(context))
  if (retrieval.kind !== 'ready') return retrieval
  const { merged: _merged, ...result } = await finishDialogue(retrieval, deps)
  return result
}
/** 说明全部先出，原话只包一次；消息内只在缺段处添加省略标记。 */
export function renderDialogueSearch(result: DialogueSearchResult): string {
  const notes = [...result.notes]
  const renderMessage = (message: DialogueMessage) => (message.questionLine === undefined ? '' : message.questionLine + '\n') + renderDialogueLine(message) + (message.matched.length > 0 ? ` 命中：${message.matched.join('、')}` : '') + (message.isClipped || message.givenSegments < message.segmentCount ? excerptNote(message.segmentCount, message.ref) : messageReferenceNote(message.ref))
  const body = result.groups.map(group => {
    const turns = group.turns.map(turn => [...turn.relatedMemory !== undefined ? [relatedMemoryNote(turn.relatedMemory)] : [], ...turn.messages.map(renderMessage)].join('\n'))
    return [dialogueSessionHeading(group.title, group.turns[0]?.at), ...turns].filter(Boolean).join('\n\n')
  }).join('\n\n')
  return [...notes, ...(body ? [wrapDialogueQuote(body, '')] : [])].join('\n')
}
