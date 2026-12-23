/**
 * 每道题一个检索库：haystack 写成会话日志，经插件的对话收录建成临时 SQLite，再照插件的后台回填给原话段取向量。
 * 检索调插件真实的 memory_search 工具（参数校验、关键词和向量两路、融合、收尾都在里面），模型看到的就是工具交回的文字。
 * 工具输出只含装进额度的消息，前 10 名这类读数要完整排名，所以用插件自己的检索和融合函数重算一遍，并核对和工具输出一致。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { setup } from '../../../eval-dialogue.ts'
import { fuseMessages, messageKey, type DialogueMessageCandidate } from '../../../../src/search/dialogue-rank.ts'
import { dialogueNote } from '../../../../src/search/dialogue-format.ts'
import { FullTextLedger, type SegmentGiven } from '../../../../src/search/full-text-ledger.ts'
import { MESSAGE_INDEX_RULE } from '../../../../src/search/segments.ts'
import { createContextFilter, finishDialogue, fusionInputOf, retrieveDialogue, type DialogueFusionInput, type DialogueRetrieval, type FinishedDialogue } from '../../../../src/tools/dialogue-search.ts'
import { memoryLane } from '../../../../src/tools/memory-quotes.ts'
import { createSearchTool } from '../../../../src/tools/search-tool.ts'
import { renderSearchResult, type executeSearch, type SearchToolDeps } from '../../../../src/tools/search.ts'
import { finalizeSearch, searchBudgetFor } from '../../../../src/tools/search-budget.ts'
import { VectorBackfill } from '../../../../src/vector/backfill.ts'
import { embeddingInput } from '../../../../src/vector/embedding.ts'
import { VectorLayer } from '../../../../src/vector/lifecycle.ts'
import { EMBEDDING_MODEL } from './clients.ts'
import { questionFixture, type LongMemEvalItem } from './dataset.ts'
import { serveFromCache, type VectorCache } from './vectors.ts'

const exec = { signal: new AbortController().signal } as ToolRunContext

/** 插件向量一路取前几条消息（src/tools/search.ts 的 SEMANTIC_MESSAGE_LIMIT）。 */
const SEMANTIC_MESSAGE_LIMIT = 50
/** 回填最多推进多少次；向量从本地缓存回包，一题推进几次就够。 */
const MAX_ADVANCES = 200

type Env = Awaited<ReturnType<typeof setup>>
export interface Library { env: Env; currentSessionId: string; vectors?: VectorLayer; misses?: () => number }

/**
 * 给一道题建库，用完关库、删临时目录。给了缓存时装上插件的向量层并回填完全部原话段，
 * 缓存里缺向量就报错（先跑 vectors 步骤）。
 */
export async function withLibrary<T>(item: LongMemEvalItem, cache: VectorCache | undefined, use: (library: Library) => Promise<T>): Promise<T> {
  const fixture = questionFixture(item)
  const root = await mkdtemp(join(tmpdir(), 'longmemeval-'))
  let env: Env | undefined
  let layer: VectorLayer | undefined
  const served = cache === undefined ? undefined : serveFromCache(cache)
  try {
    env = await setup(root, { sessions: fixture.sessions, memories: [] })
    // 宿主把当前这一轮的问题列在上下文里，检索据此把它排除
    const nodes: number[] = env.context.session.handle.surface.nodes
    nodes.push(fixture.questionSeq)
    if (served !== undefined) layer = await backfill(root, env, served.misses)
    return await use({ env, currentSessionId: fixture.currentSessionId, vectors: layer, misses: served?.misses })
  } finally {
    layer?.close()
    env?.db.close()
    served?.restore()
    await rm(root, { recursive: true, force: true })
  }
}

/** 库里每段原话插件实际发给嵌入接口的文字（遮盖密钥、截断之后），和应有的段数。 */
export function segmentTexts(env: Env): string[] {
  const { db } = env
  const state = db.state()
  assert(state.status !== 'none', '对话库没建好')
  const gen = state.read.gen
  const texts: string[] = []
  for (const sessionId of db.sessionIds(gen)) {
    const session = db.session(gen, sessionId)
    if (!session || session.isRemoved) continue
    for (let after = -1; ;) {
      const seqs = db.messageSeqsAfter(gen, sessionId, after, 512)
      if (seqs.length === 0) break
      for (const seq of seqs) for (const segment of db.indexedSegmentsOf(gen, sessionId, seq, MESSAGE_INDEX_RULE).segments) {
        if (segment.speaker === 'user' || segment.speaker === 'assistant') texts.push(embeddingInput(segment.text).text)
      }
      after = seqs.at(-1)!
    }
  }
  return texts
}

/** 照插件装一层向量层，用插件的后台回填给全部原话段取向量、落进它自己的向量库。 */
async function backfill(root: string, env: Env, misses: () => number): Promise<VectorLayer> {
  const { db } = env
  const state = db.state()
  assert(state.status !== 'none', '对话库没建好')
  const gen = state.read.gen
  const sessions = db.sessionIds(gen).flatMap(sessionId => {
    const session = db.session(gen, sessionId)
    return session && !session.isRemoved ? [{ sessionId, revision: session.revision }] : []
  })
  const expected = segmentTexts(env).length
  const layer = new VectorLayer(join(root, 'vectors'), async () => 'cache')
  layer.configure({ enabled: true, baseUrl: EMBEDDING_MODEL.baseUrl, model: EMBEDDING_MODEL.name })
  const noReview = { sessionIds: async () => new Set<string>(), isMarkedNoReview: async () => false }
  const backfiller = new VectorBackfill(env.deps.store, layer, { store: db, noReview: noReview as never, isEnabled: () => true })
  for (let i = 0; i < MAX_ADVANCES; i++) {
    await backfiller.advance()
    const status = layer.status([], { gen, sessions })!
    if (status.failure !== undefined || misses() > 0 || status.segments >= expected) break
  }
  const status = layer.status([], { gen, sessions })!
  if (misses() > 0 || status.failure !== undefined || status.segments < expected) {
    layer.close()
    throw new Error(misses() > 0 ? '缓存里缺原话段的向量，先跑 vectors 步骤' : `向量回填没走完：${status.segments}/${expected} 段`)
  }
  return layer
}

/**
 * 同一题里先后几次检索共用插件的全文账本：前面给过全文的原话段，后面不再给正文。
 * 一次检索的登记先攒着，重算排名核对完再入账，核对时看到的才是这次检索开始时的账。
 */
export class GivenSegments {
  private readonly ledger = new FullTextLedger()
  private readonly session = {}
  private pending: Array<() => void> = []
  readonly forTool = {
    has: (_: object, ...rest: Parameters<FullTextLedger['has']> extends [object, ...infer R] ? R : never) => this.ledger.has(this.session, ...rest),
    record: (_: object, ...rest: Parameters<FullTextLedger['record']> extends [object, ...infer R] ? R : never) => { this.pending.push(() => this.ledger.record(this.session, ...rest)) },
    hasSegment: (_: object, ...rest: Parameters<FullTextLedger['hasSegment']> extends [object, ...infer R] ? R : never) => this.ledger.hasSegment(this.session, ...rest),
    recordSegments: (_: object, ...rest: Parameters<FullTextLedger['recordSegments']> extends [object, ...infer R] ? R : never) => { this.pending.push(() => this.ledger.recordSegments(this.session, ...rest)) },
  } as unknown as FullTextLedger
  wasGiven(thresholdChars: number): SegmentGiven {
    return segment => this.ledger.hasSegment(this.session, segment, thresholdChars)
  }
  commit(): void {
    for (const write of this.pending.splice(0)) write()
  }
}

/** 一次检索的设置：原话额度（token）、宿主裁剪工具结果的阈值（字符）、本题共用的全文账本。 */
export interface SearchSettings { dialogueTokens: number; prunerChars: number; given: GivenSegments }

/** 一次检索的结果：工具交回模型的文字、会话排名、这次是否因插件时限没用上向量一路。 */
export interface Searched { text: string; sessions: string[]; isVectorDropped: boolean }

/**
 * 插件向量一路的候选：照 src/tools/search.ts 的 semanticDialogue 取前 50 条命中，再读成候选消息。
 * 查询向量由同一个缓存回包、打分是确定的，所以和工具里那次相同。
 */
async function semanticOf(vectors: VectorLayer, query: string, retrieval: DialogueRetrieval, store: NonNullable<SearchToolDeps['dialogue']>['store']) {
  const search = await vectors.prepareQuery(query, undefined, Date.now() + 60_000)
  if (!search) return undefined
  const { gen, allowed } = retrieval
  const sessions = [...allowed].flatMap(sessionId => {
    const session = store.session(gen, sessionId)
    return session && !session.isRemoved ? [{ sessionId, revision: session.revision }] : []
  })
  const hits = await search({ dialogue: { gen, sessions, excludeMessages: retrieval.contextFilter.excludeMessages } }, SEMANTIC_MESSAGE_LIMIT)
  if (!hits?.messages.length) return undefined
  const revisions = new Map(sessions.map(s => [s.sessionId, s.revision]))
  const input: NonNullable<DialogueFusionInput['semantic']> = { deadline: Infinity, hits: hits.messages.map(hit => ({ ...hit, revision: revisions.get(hit.sessionId)! })) }
  const candidates: DialogueMessageCandidate[] = input.hits.flatMap(hit => {
    const { segments, segmentCount } = retrieval.messageOf(hit)
    const segment = segments.find(s => s.segment === hit.segment)
    if (!segment) return []
    const { sessionId, seq, turnSeq, at, speaker } = segment
    return [{ sessionId, seq, turnSeq, at, speaker, tier: 'partial' as const, matched: [], matchedTermCount: 0, score: 0, segments: [{ ...segment, matched: [] }], segmentCount }]
  })
  return { input, candidates }
}

/** 在建好的库上执行一次 memory_search 调用。参数不合工具定义时抛宿主的参数错，由调用方把错误文字交回模型。 */
export async function searchIn(library: Library, args: Record<string, unknown>, settings: SearchSettings): Promise<Searched> {
  const { env, vectors, misses } = library
  const { dialogueTokens, prunerChars, given } = settings
  const query = String(args.query ?? '')
  // 一次检索的总长度上限跟着原话额度放开：每 token 按 6 个字符，另加说明文字
  const outputChars = dialogueTokens * 6 + 4000
  const deps: SearchToolDeps = {
    ...env.deps, host: { ...env.deps.host, toolResultPrunerOf: () => ({ config: { thresholdChars: prunerChars } }) }, ...(vectors === undefined ? {} : { vectors }),
    fullTextLedger: given.forTool, outputBudget: () => outputChars, dialogue: { ...env.deps.dialogue!, budget: () => dialogueTokens },
  }
  const missesBefore = misses?.() ?? 0
  const result = await createSearchTool(deps).execute(args as never, exec) as unknown as Awaited<ReturnType<typeof executeSearch>>
  const text = renderSearchResult(result)
  // 没给查询词、带 topic 或 id、只查记忆、参数组合不合法的调用，插件只查记忆；评测的库里没有记忆
  const isMemoryOnly = args.source === 'memory' || query.trim() === '' || 'topic' in args || 'id' in args || result.noteCode === 'invalid-args'
  if (!isMemoryOnly && (misses?.() ?? 0) > missesBefore) throw new Error('缓存里缺查询的向量，先跑 vectors 步骤')
  if (result.dialogueText === dialogueNote('dialogue-timeout')) throw new Error('原话检索超时')
  if (isMemoryOnly && result.dialogueText === undefined) {
    given.commit()
    return { text, sessions: [], isVectorDropped: false }
  }
  assert(result.dialogueText !== undefined && result.dialogueText !== dialogueNote('dialogue-unavailable') && result.pathNote === undefined, '原话检索没有成功')

  const dialogueDeps = deps.dialogue!
  const retrieval = await retrieveDialogue({ query }, env.context, dialogueDeps, createContextFilter(env.context))
  assert(retrieval.kind === 'ready', '重算排名时原话检索没有成功')
  // 照工具的融合输入：查两者时记忆一路照样传（库里没有记忆，是空的）；只查原话时没有记忆一路
  const { lane } = memoryLane([], query, { store: dialogueDeps.store, gen: retrieval.gen, tokenizer: retrieval.tokenizer, allowed: retrieval.allowed })
  const baseInput: DialogueFusionInput = { wasGiven: given.wasGiven(prunerChars),
    ...(args.source === 'dialogue' ? {} : { memory: lane, attached: new Set(), given: new Set(), related: new Map() }) }
  const semantic = vectors === undefined ? undefined : await semanticOf(vectors, query, retrieval, dialogueDeps.store)
  const budget = searchBudgetFor({ kind: 'known', chars: prunerChars }, outputChars)
  const matches = (finished: FinishedDialogue) => renderSearchResult(finalizeSearch({ ...result, dialogue: finished, hits: [] }, budget, renderSearchResult)) === text
  let finished = await finishDialogue(retrieval, dialogueDeps, { ...baseInput, ...(semantic === undefined ? {} : { semantic: semantic.input }) })
  // 插件的向量一路有时限，超时只用关键词一路：重算对不上时试一次不带向量的
  let isVectorDropped = false
  if (!matches(finished) && semantic !== undefined) {
    const without = await finishDialogue(retrieval, dialogueDeps, baseInput)
    if (matches(without)) {
      finished = without
      isVectorDropped = true
    }
  }
  assert(matches(finished), '重算的结果和工具输出不一致')
  const lanes = fusionInputOf(retrieval, isVectorDropped ? [] : semantic?.candidates ?? [])
  const candidates = fuseMessages({ ...lanes, memory: baseInput.memory })
  for (const window of finished.windows) for (const message of window.messages) {
    if (message.isHit) assert.deepEqual([candidates[message.rank]?.sessionId, candidates[message.rank]?.seq], [message.sessionId, message.seq], '重算的消息排名和工具输出不一致')
  }
  // 照插件装填的先后：只靠补位找到的消息排在主批后面
  const ranked = [...candidates.filter(message => !lanes.fillKeys.has(messageKey(message))), ...candidates.filter(message => lanes.fillKeys.has(messageKey(message)))]
  assert(ranked.every(message => message.sessionId !== library.currentSessionId), '当前会话不应进候选')
  given.commit()
  return { text, sessions: [...new Set(ranked.map(message => message.sessionId))], isVectorDropped }
}
