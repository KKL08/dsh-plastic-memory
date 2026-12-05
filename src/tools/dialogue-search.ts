import type { DialogueRecordStore, DialogueSearchOptions } from '../storage/dialogue-records.ts'
import type { DialogueTokenizer } from '../search/dialogue-tokenizer.ts'
import { DIALOGUE_BM25_WEIGHTS } from '../search/dialogue-tokenizer.ts'
import { rankSegments, groupHitsByTurn, orderCandidates, fillBudget, fuseLanes, segmentKey, dialogueTerms, compareDialogueTurns } from '../search/dialogue-rank.ts'
import type { DialogueSegment, DialogueFill, DialogueTurnCandidate, FusionLane } from '../search/dialogue-rank.ts'
import { isSameAsMemory, quoteTurnKey } from '../search/memory-quotes.ts'
import { groupQueryTerms, judgeTopHit, termHitCounts, type TermHitCount } from '../search/coverage.ts'
import { dialogueBudgetOf, dialogueNote, coverageNote, omittedNote, droppedSegmentsNote, excerptNote, formatMessageRef, messageReferenceNote, renderDialogueLine, wrapDialogueQuote, dialogueSessionHeading, DIALOGUE_OR_FALLBACK_NOTE, DIALOGUE_LOW_COVERAGE_NOTE, DIALOGUE_SUBSTRING_FALLBACK_NOTE, dialogueTermHitNote, relatedMemoryNote, SAME_AS_MEMORY_NOTE, DIALOGUE_SEGMENT_GAP, DIALOGUE_SESSIONS_UNAVAILABLE, DIALOGUE_NO_HIT, DIALOGUE_COVERAGE_PENDING } from '../search/dialogue-format.ts'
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
  store: Pick<DialogueRecordStore, 'state' | 'search' | 'segmentsOf' | 'turnsOf' | 'session' | 'isQueued'>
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
export interface DialogueMessage { seq: number; speaker: DialogueSpeaker; at: number | undefined; text: string; segmentCount: number; givenSegments: number; ref: string }
/** 会话、轮、消息三级结构；说明与引用正文分开。 */
export interface DialogueSearchResult {
  kind: 'ready' | 'off' | 'unavailable'
  notes: string[]
  /** relatedMemory：这一轮是某条记忆的出处、记忆下面没附它时，那条记忆的名称。 */
  groups: Array<{ sessionId: string; title?: string; turns: Array<{ turnSeq: number; at: number | undefined; messages: DialogueMessage[]; relatedMemory?: string }> }>
  fill?: DialogueFill
  diagnostics?: { kind: 'or' | 'low' | 'substring'; counts: TermHitCount[]; isLimited: boolean }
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

/** 同一查询口径供首轮和扩查复用，所有读库同步完成。 */
export function queryAndRank(query: string, tokenizer: DialogueTokenizer, store: DialogueSearchDeps['store'], gen: number, sessionIds: string[], includeTools: boolean, excludeMessages: DialogueSearchOptions['excludeMessages']) {
  const match = tokenizer.match(query)
  const opts = { limit: 60, weights: DIALOGUE_BM25_WEIGHTS, sessionIds, speakers: includeTools ? ['user', 'assistant', 'tool'] : ['user', 'assistant'], excludeMessages }
  const all = match ? store.search(gen, match.all, opts) : []
  const any = match && match.all !== match.any && new Set(all.map(h => JSON.stringify([h.sessionId, h.turnSeq]))).size < 3 ? store.search(gen, match.any, opts) : []
  const seen = new Set<string>()
  const hits = [...all, ...any].filter(h => { const key = segmentKey(h); if (seen.has(key)) return false; seen.add(key); return true }).slice(0, 60)
  const ranked = rankSegments(hits, query, tokenizer)
  const terms = dialogueTerms(query, tokenizer)
  const termGroups = groupQueryTerms(query, terms, text => dialogueTerms(text, tokenizer))
  const tokenHits = ranked.map(row => terms.map(term => row.matched.includes(term)))
  let diagnostics: DialogueSearchResult['diagnostics']
  if (ranked.length > 0 && !ranked.some(r => r.tier === 'all')) {
    const verdict = judgeTopHit(termGroups, terms, tokenHits[0]!)
    diagnostics = { kind: ranked[0]!.tier === 'substring' ? 'substring' : verdict.weak ? 'low' : 'or', counts: verdict.missingKeywords.length > 0 ? termHitCounts(termGroups, terms, tokenHits) : [], isLimited: hits.length === 60 }
  }
  return { hits, ranked, diagnostics }
}

function assembleOutput(
  groups: ReturnType<typeof orderCandidates>, segments: readonly DialogueSegment[],
  turnTables: Map<string, ReturnType<DialogueSearchDeps['store']['turnsOf']>>,
  messageOf: (segment: DialogueSegment) => DialogueSegment[],
  related: ReadonlyMap<string, Pick<RelatedMemory, 'label' | 'content'>>,
): DialogueSearchResult['groups'] {
  const output: DialogueSearchResult['groups'] = []
  for (const group of groups) {
    const selected = segments.filter(s => s.sessionId === group.sessionId)
    if (selected.length === 0) continue
    const turns = [...new Set(selected.map(s => s.turnSeq))].map(turnSeq => {
      const memory = related.get(quoteTurnKey(group.sessionId, turnSeq))
      const rows = selected.filter(s => s.turnSeq === turnSeq).sort((a, b) => a.seq - b.seq || a.segment - b.segment)
      const outputMessages = [...new Set(rows.map(s => s.seq))].map(seq => {
        const parts = rows.filter(s => s.seq === seq)
        const first = parts[0]!
        // 和对应记忆的正文相同的段从略：记忆条目里已经有这段话
        const textOf = (s: DialogueSegment) => isSameAsRelated(s, related) ? SAME_AS_MEMORY_NOTE : s.text
        return { seq, speaker: first.speaker as DialogueSpeaker, at: first.at, text: parts.map((s, i) => (i > 0 && s.segment !== parts[i - 1]!.segment + 1 ? DIALOGUE_SEGMENT_GAP : '') + textOf(s)).join(''), segmentCount: messageOf(first).length, givenSegments: parts.length, ref: formatMessageRef(first) }
      })
      return { turnSeq, at: turnTables.get(group.sessionId)?.find(t => t.turnSeq === turnSeq)?.at, messages: outputMessages, ...(memory !== undefined ? { relatedMemory: memory.label } : {}) }
    }).sort(compareDialogueTurns)
    output.push({ sessionId: group.sessionId, turns })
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
  gen: number
  notes: string[]
  isComplete: boolean
  includeTools: boolean
  contextFilter: DialogueContextFilter
  /** 这次检索现查会话表放行的会话。 */
  allowed: ReadonlySet<string>
  hits: ReturnType<typeof queryAndRank>['hits']
  ranked: ReturnType<typeof queryAndRank>['ranked']
  diagnostics: DialogueSearchResult['diagnostics']
  candidates: DialogueTurnCandidate[]
  turnTables: Map<string, ReturnType<DialogueSearchDeps['store']['turnsOf']>>
  messageOf(segment: DialogueSegment): DialogueSegment[]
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
  const { hits, ranked, diagnostics } = queryAndRank(args.query, tokenizer, deps.store, gen, sessionIds, includeTools, contextFilter.excludeMessages)
  const turnTables = new Map<string, ReturnType<DialogueSearchDeps['store']['turnsOf']>>()
  for (const hit of hits) if (!turnTables.has(hit.sessionId)) turnTables.set(hit.sessionId, deps.store.turnsOf(gen, hit.sessionId))
  const candidates = groupHitsByTurn(ranked.map(r => ({ ...r.segment, tier: r.tier })))
  for (const turn of candidates) turn.at = turnTables.get(turn.sessionId)?.find(t => t.turnSeq === turn.turnSeq)?.at
  const messageOf = messageReader(deps.store, gen, includeTools, contextFilter.isInContext)
  return { kind: 'ready', gen, notes, isComplete, includeTools, contextFilter, allowed: new Set(sessionIds), hits, ranked, diagnostics, candidates, turnTables, messageOf }
}

/** 融合和装填时别的路带来的东西；只查原话时都没有。 */
export interface DialogueFusionInput {
  /** 原话之外参与排序的路，如记忆一路。不给就不融合：只查原话时按档位和分数排。 */
  lanes?: readonly FusionLane[]
  /** 扩查合并并排好序的候选；不给时沿用首轮融合。 */
  candidates?: DialogueTurnCandidate[]
  /** 已给出的头部轮先装，避免新会话占掉预算。 */
  pinned?: readonly DialogueTurnCandidate[]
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
  const { gen, turnTables, messageOf, includeTools } = retrieval
  const attached = input.attached ?? new Set<string>()
  const related = input.related ?? new Map()
  const notes = [...retrieval.notes]
  const candidates = input.candidates ?? (input.lanes === undefined ? retrieval.candidates : fusedCandidates(retrieval, input.lanes))
  const isOutside = (s: { sessionId: string; turnSeq: number }) => !attached.has(quoteTurnKey(s.sessionId, s.turnSeq))
  // 已附在记忆下面的轮不在原话段里输出：会话的先后和首轮名额只看要输出的轮
  const groups = orderCandidates(candidates.filter(isOutside))
  const fill = fillBudget(groups, {
    adjacent: s => messageOf(s).filter(row => Math.abs(row.segment - s.segment) === 1),
    turns: t => {
      if (attached.has(quoteTurnKey(t.sessionId, t.turnSeq))) return []
      const turns = turnTables.get(t.sessionId)!
      const index = turns.findIndex(row => row.turnSeq === t.turnSeq)
      if (index < 0) return []
      return [index - 1, index + 1].flatMap(i => {
        const turn = turns[i]
        return !turn ? [] : deps.store.segmentsOf(gen, t.sessionId, turn.turnSeq, (turns[i + 1]?.turnSeq ?? Number.MAX_SAFE_INTEGER) - 1).filter(s => isVisibleSegment(s, includeTools) && !retrieval.contextFilter.isInContext(s) && isOutside(s))
      })
    },
  }, dialogueBudgetOf(deps.budget?.() ?? NaN), {
    pinned: input.pinned, given: input.given, attached: candidates.filter(t => !isOutside(t)), costOf: s => isSameAsRelated(s, related) ? 0 : estimateTokens(s.text),
  })
  const omittedAt = notes.length
  const omitted = omittedNote(fill.omittedTurns, fill.partialTurns)
  if (omitted) notes.push(omitted)
  if (retrieval.hits.length === 0 && retrieval.isComplete) notes.push(DIALOGUE_NO_HIT)
  const outside = fill.segments.filter(isOutside)
  const output = assembleOutput(groups, outside, turnTables, messageOf, related)
  const merged = fill.segments.filter(s => !isOutside(s)).map(s => ({ ...s, segmentCount: messageOf(s).length }))
  await Promise.all(output.map(async group => { group.title = await deps.host.sessionTitleOf(group.sessionId) }))
  if (deps.isEnabled?.() === false) return { kind: 'off', notes: [], groups: [], merged: [] }
  const titles = new Map(output.map(g => [g.sessionId, g.title]))
  const reassemble: DialogueRefit['reassemble'] = (keep, isShownInFull) => {
    const kept = outside.slice(0, keep)
    const finalRelated = new Map([...related].map(([turn, r]) => [turn, r.memory === undefined ? r : { label: r.label, content: isShownInFull(r.memory) ? r.memory.content : undefined }]))
    const regrouped = assembleOutput(groups, kept, turnTables, messageOf, finalRelated)
    for (const group of regrouped) group.title = titles.get(group.sessionId)
    // 省略计数按最终留下的段重算，口径同装填：别处给过的段、并到记忆下面的段、留下的段都算放进来了
    const selected = new Set([...input.given ?? [], ...merged.map(segmentKey), ...kept.map(segmentKey)])
    let omittedTurns = 0
    let partialTurns = 0
    for (const turn of groups.flatMap(g => g.turns)) {
      const count = turn.hits.filter(h => selected.has(segmentKey(h))).length
      if (count === 0) omittedTurns++
      else if (count < turn.hits.length) partialTurns++
    }
    const lines = [omittedNote(omittedTurns, partialTurns), keep < outside.length ? droppedSegmentsNote(outside.length - keep) : undefined].filter(x => x !== undefined)
    return { groups: regrouped, ...(lines.length > 0 ? { omitted: lines.join('') } : {}) }
  }
  return { kind: 'ready', notes, groups: output, fill, diagnostics: retrieval.diagnostics, merged, refit: { segments: outside.length, omittedAt, hasOmitted: omitted !== undefined, reassemble } }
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
  // 排序提示和逐词计数说的是下面的原话：一段都没输出（都附在记忆下面了）就不出
  if (result.diagnostics && result.groups.length > 0) {
    const { kind, counts, isLimited } = result.diagnostics
    const hints = { or: DIALOGUE_OR_FALLBACK_NOTE, low: DIALOGUE_LOW_COVERAGE_NOTE, substring: DIALOGUE_SUBSTRING_FALLBACK_NOTE }
    notes.push(hints[kind])
    const termNote = dialogueTermHitNote(counts, isLimited)
    if (termNote) notes.push(termNote)
  }
  const renderMessage = (message: DialogueMessage) => renderDialogueLine(message) + (message.givenSegments < message.segmentCount ? excerptNote(message.segmentCount, message.ref) : messageReferenceNote(message.ref))
  const body = result.groups.map(group => {
    const turns = group.turns.map(turn => [...turn.relatedMemory !== undefined ? [relatedMemoryNote(turn.relatedMemory)] : [], ...turn.messages.map(renderMessage)].join('\n'))
    return [dialogueSessionHeading(group.title, group.turns[0]?.at), ...turns].filter(Boolean).join('\n\n')
  }).join('\n\n')
  return [...notes, ...(body ? [wrapDialogueQuote(body)] : [])].join('\n')
}
